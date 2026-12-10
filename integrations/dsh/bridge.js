import { addAbortListener } from 'node:events'
import { realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute } from 'node:path'
import { encodeFrame, hasFields, isIdentity, mapAnswers, readFrames, VERSION } from './protocol.js'
import { SETTINGS_CATALOG_VERSION, SETTINGS_VERSION } from './takeover.js'

const HANDSHAKE_MS = 5000
const CAPABILITY_MS = 3000
// The helper bounds initial admission, identity reconciliation, and cancellation
// before emitting an unaccepted final. Allow those steps to finish first.
const ADMISSION_MS = 20_000
const SHUTDOWN_MS = 5000
const TERMINATE_GRACE_MS = 250
const TERMINATE_WAIT_MS = 1000
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const knownRejections = new Set([
  'invalidCheck', 'unsupportedVersion', 'profileDisabled', 'invalidProfile', 'profileUnavailable',
  'daemonUnavailable', 'daemonUpdating', 'unsupportedDaemon', 'invalidAsk', 'invalidCall',
])
const envNames = new Set([
  'ASKHUMAN_RESOLVED_TARGET_V1', 'HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LANGUAGE', 'TZ',
  'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME',
  'TMP', 'TEMP', 'TMPDIR', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'PATHEXT',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE',
])

function helperEnvironment() {
  // The provider merges overrides onto its own scrubbed environment. Explicitly
  // remove other ambient entries before starting this fixed-purpose helper.
  return Object.fromEntries(Object.entries(process.env).map(([name, value]) => {
    const allowed = envNames.has(name.toUpperCase())
    return [name, allowed ? value : undefined]
  }))
}

function beforeAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason))
    promise.then(resolve, reject).finally(() => listener[Symbol.dispose]())
  })
}

function writeLine(stream, line, signal) {
  signal.throwIfAborted()
  return beforeAbort(new Promise((resolve, reject) => {
    stream.write(line, error => error ? reject(error) : resolve())
  }), signal)
}

function bridgeReader(stdout) {
  const frames = readFrames(stdout)
  let pending
  return async signal => {
    signal.throwIfAborted()
    // Cancellation can take over a read that was already waiting for the helper.
    pending ??= frames.next()
    const item = await beforeAbort(pending, signal)
    pending = undefined
    if (item.done) {
      throw new Error('AskHuman closed its output.')
    }
    return item.value
  }
}

function isRejection(frame) {
  return hasFields(frame, ['type', 'reason', 'submitted']) && frame.type === 'rejected'
    && frame.submitted === false && isIdentity(frame.reason)
}

function isFinal(frame, operationId) {
  return hasFields(frame, ['type', 'operationId', 'status', 'reason', 'answers'])
    && frame.type === 'final' && frame.operationId === operationId
    && (frame.reason === undefined || isIdentity(frame.reason))
    && (frame.status === 'answer' || frame.answers === undefined)
}

async function closeHelper({ handle, stdin, stdout, read, operationId, cancel, graceful }) {
  const deadline = AbortSignal.timeout(SHUTDOWN_MS)
  if (cancel) {
    try {
      await writeLine(stdin, encodeFrame({ type: 'cancel', operationId }), deadline)
      // The pipe may already contain accepted and final before the cancel reply.
      for (let count = 0; count < 3; count++) {
        const frame = await read(deadline)
        if (isFinal(frame, operationId) && frame.status === 'aborted') {
          break
        }
      }
    } catch {
      // Closing the owner pipe also lets the helper withdraw the question.
    }
  }
  stdin?.end()
  try {
    if ((cancel || graceful) && await handle.waitForExit(deadline)) {
      return
    }
    handle.terminate()
    await handle.waitForExit(AbortSignal.timeout(TERMINATE_WAIT_MS))
  } catch {
    handle.terminate()
  } finally {
    stdout?.destroy()
  }
}

function spawnHelper(subprocess, command, argument, profileDir, env, stdin) {
  const handle = subprocess.spawn({
    argv: [command, argument],
    cwd: profileDir,
    stdio: { stdin, stdout: 'pipe', stderr: { maxBytes: 4096 } },
    graceMs: TERMINATE_GRACE_MS,
    env,
  })
  void handle.done.catch(() => {})
  return handle
}

async function checkExecutable(subprocess, executable, profileDir, env, signal, capability = 'dshBridgeVersion', version = VERSION) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(CAPABILITY_MS)])
  let lookupEnv = env
  if (!executable) {
    // The provider resolves empty and relative PATH entries against the Host cwd.
    // Skip entries that implicitly search the current workspace.
    const path = env.PATH ?? (process.platform === 'win32'
      ? Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1]
      : undefined)
    const directories = path?.split(delimiter).filter(isAbsolute)
    if (!directories?.length) {
      return undefined
    }
    lookupEnv = { ...env, PATH: directories.join(delimiter) }
  }
  const command = await beforeAbort(subprocess.resolveExecutable(executable || 'AskHuman', lookupEnv, deadline), deadline)
  const canonical = await beforeAbort(realpath(command), deadline)
  const initial = await beforeAbort(stat(canonical, { bigint: true }), deadline)
  deadline.throwIfAborted()
  // An old AskHuman may treat an unknown positional subcommand as a question.
  // Its option parser can safely reject the dash-prefixed capability probe.
  const handle = spawnHelper(subprocess, canonical, '--recovery-capabilities', profileDir, env, 'ignore')
  const stdout = handle.stdout
  let finished = false
  try {
    if (!stdout) {
      return undefined
    }
    const frames = readFrames(stdout)
    const frame = await beforeAbort(frames.next(), deadline)
    if (frame.done || frame.value?.[capability] !== version) {
      return undefined
    }
    const tail = await beforeAbort(frames.next(), deadline)
    const result = await beforeAbort(handle.done, deadline)
    finished = tail.done && result.exitCode === 0 && await beforeAbort(handle.waitForExit(deadline), deadline)
    if (!finished) {
      return undefined
    }
    const current = await beforeAbort(stat(canonical, { bigint: true }), deadline)
    if (!current.isFile() || current.dev !== initial.dev || current.ino !== initial.ino
      || current.size !== initial.size || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs) {
      return undefined
    }
    return { command: canonical, capabilities: frame.value }
  } finally {
    if (!finished) {
      await closeHelper({ handle, stdout })
    }
  }
}

async function runTakeover({ subprocess, command, profileDir, env, signal, version, editTakeover, disconnected }) {
  const handle = spawnHelper(subprocess, command, '__dsh-bridge', profileDir, env, 'pipe')
  const { stdin, stdout } = handle
  let ready = false
  try {
    stdin?.on('error', () => {})
    if (!stdin || !stdout) {
      return
    }
    const read = bridgeReader(stdout)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(HANDSHAKE_MS)])
    await writeLine(stdin, encodeFrame({ type: 'settings', version, profileDir }), deadline)
    ready = (await read(deadline))?.type === 'settingsReady'
    if (!ready) {
      return
    }
    while (!signal.aborted) {
      const frame = await read(signal)
      if (!hasFields(frame, ['type', 'requestId', 'change', 'catalog']) || frame.type !== 'settingsRequest'
        || (frame.catalog !== undefined && version !== SETTINGS_CATALOG_VERSION)
        || typeof frame.requestId !== 'string' || !uuid.test(frame.requestId)) {
        return
      }
      let result
      try {
        result = await beforeAbort(editTakeover(frame.change, signal, frame.catalog), signal)
      } catch {
        signal.throwIfAborted()
        result = { error: 'hostUnavailable' }
      }
      await writeLine(stdin, encodeFrame({ type: 'settingsResult', requestId: frame.requestId, ...result }),
        AbortSignal.any([signal, AbortSignal.timeout(HANDSHAKE_MS)]))
    }
  } finally {
    await closeHelper({ handle, stdin, stdout, graceful: true })
    if (ready && !signal.aborted) {
      disconnected()
    }
  }
}

export async function runPresence({ subprocess, executable, profileDir, updates, snapshot, signal, version, editTakeover }) {
  const env = helperEnvironment()
  const verified = await checkExecutable(subprocess, executable, profileDir, env, signal, 'dshWatchVersion', version)
  if (verified === undefined) {
    return 'disconnected'
  }
  signal.throwIfAborted()
  const { command, capabilities } = verified
  const handle = spawnHelper(subprocess, command, '__dsh-bridge', profileDir, env, 'pipe')
  const { stdin, stdout } = handle
  const disconnected = new AbortController()
  const connection = AbortSignal.any([signal, disconnected.signal])
  let settingsTask
  let result = 'disconnected'
  try {
    stdin?.on('error', () => {})
    if (!stdin || !stdout) {
      return result
    }
    const read = bridgeReader(stdout)
    const deadline = AbortSignal.any([connection, AbortSignal.timeout(HANDSHAKE_MS)])
    let current = snapshot()
    await writeLine(stdin, encodeFrame({ type: 'watch', version, profileDir, snapshot: current }), deadline)
    const ready = await read(deadline)
    if (ready?.type !== 'watching') {
      return result
    }
    if (editTakeover !== undefined && capabilities.dshSettingsVersion === SETTINGS_VERSION) {
      settingsTask = runTakeover({
        subprocess, command, profileDir, env, signal: connection, editTakeover,
        version: capabilities.dshSettingsCatalogVersion === 1 ? SETTINGS_CATALOG_VERSION : SETTINGS_VERSION,
        disconnected: () => disconnected.abort(),
      }).catch(() => {})
    }
    void read(connection).then(frame => {
      if (frame?.type === 'superseded') {
        result = 'superseded'
      }
    }).catch(() => {}).finally(() => disconnected.abort())
    while (!connection.aborted) {
      const revision = updates.revision
      const next = snapshot()
      if (JSON.stringify(current) !== JSON.stringify(next)) {
        await writeLine(stdin, encodeFrame({ type: 'watchSnapshot', ...next }),
          AbortSignal.any([connection, AbortSignal.timeout(HANDSHAKE_MS)]))
        current = next
      }
      // Observe another change that arrived while writing before sleeping for future events.
      if (revision === updates.revision) {
        await updates.wait(connection)
      }
    }
  } catch (error) {
    if (!connection.aborted) {
      throw error
    }
  } finally {
    disconnected.abort()
    await Promise.all([closeHelper({ handle, stdin, stdout, graceful: true }), settingsTask])
  }
  return result
}

export async function askhumanLanguage({ subprocess, executable, profileDir, signal }) {
  const env = helperEnvironment()
  const verified = await checkExecutable(subprocess, executable, profileDir, env, signal)
  const lang = verified?.capabilities?.lang
  return lang === 'en' || lang === 'zh' ? lang : undefined
}

export async function runBridge({ subprocess, executable, profileDir, ask, signal, isLive, log }) {
  const { operationId } = ask
  let handle, stdin, stdout, read
  let submissionStarted = false
  let cancel = false
  let graceful = false
  try {
    const checkLine = encodeFrame({ type: 'check', version: VERSION, profileDir })
    const askLine = encodeFrame(ask)
    const env = helperEnvironment()
    const verified = await checkExecutable(subprocess, executable, profileDir, env, signal)
    if (verified === undefined) {
      log('unsupportedExecutable')
      return { status: 'fallback' }
    }
    signal.throwIfAborted()
    if (!isLive()) {
      return { status: 'aborted' }
    }
    const preflight = AbortSignal.any([signal, AbortSignal.timeout(HANDSHAKE_MS)])
    handle = spawnHelper(subprocess, verified.command, '__dsh-bridge', profileDir, env, 'pipe')
    stdin = handle.stdin
    stdout = handle.stdout
    stdin?.on('error', () => {})
    if (!stdin || !stdout) {
      return { status: 'fallback' }
    }
    read = bridgeReader(stdout)
    await writeLine(stdin, checkLine, preflight)
    const ready = await read(preflight)
    if (!hasFields(ready, ['type', 'version', 'bindingId']) || ready.type !== 'ready'
      || ready.version !== VERSION || typeof ready.bindingId !== 'string' || !uuid.test(ready.bindingId)) {
      log('preflightRejected', isRejection(ready) && knownRejections.has(ready.reason) ? ready.reason : undefined)
      return { status: 'fallback' }
    }
    signal.throwIfAborted()
    if (!isLive()) {
      return { status: 'aborted' }
    }
    const accepting = AbortSignal.any([signal, AbortSignal.timeout(ADMISSION_MS)])
    // Starting the write crosses the boundary even when its callback fails.
    submissionStarted = true
    cancel = true
    await writeLine(stdin, askLine, accepting)
    let frame = await read(accepting)
    if (isRejection(frame)) {
      cancel = false
      log('submissionRejected', knownRejections.has(frame.reason) ? frame.reason : undefined)
      return { status: 'fallback' }
    }
    const accepted = hasFields(frame, ['type', 'operationId', 'requestId']) && frame.type === 'accepted'
      && frame.operationId === operationId && isIdentity(frame.requestId)
    if (accepted) {
      log('accepted', uuid.test(frame.requestId) ? frame.requestId : undefined)
      frame = await read(signal)
    }
    signal.throwIfAborted()
    if (!isLive()) {
      return { status: 'aborted' }
    }
    if (!isFinal(frame, operationId)) {
      return { status: 'unknown' }
    }
    let answer
    switch (frame.status) {
      case 'answer':
        if (!accepted) {
          return { status: 'unknown' }
        }
        answer = mapAnswers(ask.questions, frame.answers)
        if (answer === undefined) {
          return { status: 'invalid' }
        }
        break
      case 'cancel':
      case 'autoReply':
        if (!accepted) {
          return { status: 'unknown' }
        }
        break
      case 'aborted':
      case 'unavailable':
      case 'unknown':
        break
      default:
        return { status: 'unknown' }
    }
    if (accepted) {
      await writeLine(stdin, encodeFrame({ type: 'delivered', operationId }),
        AbortSignal.any([signal, AbortSignal.timeout(SHUTDOWN_MS)]))
    }
    cancel = false
    graceful = true
    return { status: frame.status, reason: frame.reason, answer }
  } catch {
    if (signal.aborted) {
      return { status: 'aborted' }
    }
    return { status: submissionStarted ? 'unknown' : 'fallback' }
  } finally {
    if (handle !== undefined) {
      await closeHelper({ handle, stdin, stdout, read, operationId, cancel, graceful })
    }
  }
}
