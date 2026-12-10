// End-to-end bridge smoke: real installed Cordis, the repository's integrations/dsh module, the
// native ask_user_question tool, the local subprocess provider, and the candidate AskHuman daemon.
// Telegram is a loopback Bot API fixture; every state directory, HOME, profile, and project is
// private under TMPDIR. No real bot, credentials, remote profile, or production daemon is used.
// Cases cover native fallback, reply fidelity, withdrawal and lost admission receipts, profile
// isolation, automatic replies, same-turn continuation, private daemon handoff, and cross-version calls.
// Usage: node --expose-internals scripts/dsh-bridge-smoke.mjs --askhuman <path> --dsh-install <apps/cli path>
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, appendFile, chmod, copyFile, cp, mkdir, mkdtemp, open, readFile, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { encodeFrame, readFrames } from '../integrations/dsh/protocol.js'
import { basename, delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const { values: flags } = parseArgs({ options: {
  askhuman: { type: 'string' },
  'dsh-install': { type: 'string' },
  'legacy-askhuman': { type: 'string' },
  'handoff-askhuman': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} })
const usage = 'Usage: node --expose-internals scripts/dsh-bridge-smoke.mjs --askhuman <path> --dsh-install <apps/cli path> [--legacy-askhuman <path>] [--handoff-askhuman <path>]'
if (flags.help) {
  console.log(usage)
  process.exit(0)
}
assert.ok(flags.askhuman && flags['dsh-install'], usage)
assert.ok(process.execArgv.includes('--expose-internals'), usage)
assert.notEqual(process.platform, 'win32', 'This fixture uses a Unix daemon socket.')
for (const key of ['askhuman', 'legacy-askhuman', 'handoff-askhuman']) {
  if (flags[key]) {
    flags[key] = resolve(flags[key])
  }
}

const bundle = fileURLToPath(new URL('../integrations/dsh', import.meta.url))
const install = await realpath(flags['dsh-install'])
const anchor = join(install, 'package.json')
const cliPackage = JSON.parse(await readFile(anchor, 'utf8'))
assert.equal(cliPackage.name, '@deepseek-ai/dsh')
assert.equal(cliPackage.version, '0.2.2-rc.5')
const root = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'ahd-')))
const home = join(root, 'home')
const state = join(root, 'ah')
const dshHome = join(root, 'dsh')
const runtime = join(root, 'runtime')
const entry = join(root, 'AskHuman')
const legacy = join(root, 'legacy-AskHuman')
const nextEntry = join(root, 'next-AskHuman')
const socketPath = join(state, 'daemon.sock')
const contexts = []
const children = new Set()
const fixtureImages = []
const targetEnv = 'ASKHUMAN_RESOLVED_TARGET_V1'
const targets = new Map()
const stop = new AbortController()
const evidence = { dshVersion: cliPackage.version, cases: [], operations: [], cleanup: [] }
const ownSignal = signal => stop.abort(new Error(`Received ${signal}`))
const onInterrupt = () => ownSignal('SIGINT')
const onTerminate = () => ownSignal('SIGTERM')
process.once('SIGINT', onInterrupt)
process.once('SIGTERM', onTerminate)

function bounded(promise, description, milliseconds = 8000, signal = stop.signal) {
  let timer, abort
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), milliseconds)
    abort = () => reject(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) {
      abort()
    }
    Promise.resolve(promise).then(resolve, reject)
  }).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  })
}

async function until(probe, description, milliseconds = 8000, signal = stop.signal) {
  return bounded((async () => {
    const end = performance.now() + milliseconds
    while (performance.now() < end) {
      signal?.throwIfAborted()
      const value = await probe()
      if (value) {
        return value
      }
      await delay(30, undefined, { signal: signal ?? undefined })
    }
    throw new Error(`Timed out waiting for ${description}`)
  })(), description, milliseconds, signal)
}

// Preserve only the local runtime essentials. The loopback server also rejects any outbound proxy requests.
const env = {
  PATH: [root, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter), HOME: home, TMPDIR: root, LANG: 'C.UTF-8',
  XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
  XDG_STATE_HOME: join(home, '.local/state'), XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: runtime,
  DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const networkEnv = { NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }
for (const name of Object.keys(process.env)) {
  delete process.env[name]
}
Object.assign(process.env, env)
process.chdir(root)
console.log(`Private evidence directory: ${root}`)

async function copyImage(source, target) {
  const given = await realpath(source)
  // Nix's public ELF wrapper invokes the real image in the store. Copy the image so the daemon
  // has a private stable launch path and can never follow a daily Nix profile during handoff.
  let image = given
  if (given.startsWith('/nix/store/') && basename(given) === 'AskHuman') {
    const wrapped = join(dirname(given), '.AskHuman-wrapped')
    if (await access(wrapped, constants.X_OK).then(() => true, () => false)) {
      image = await realpath(wrapped)
    }
  }
  await access(image, constants.X_OK)
  await copyFile(image, target, constants.COPYFILE_EXCL)
  fixtureImages.push(target)
  await chmod(target, 0o700)
  return { given, image }
}

function start(program, args, stdio = ['ignore', 'pipe', 'pipe'], envOverrides = {}) {
  const childEnv = { ...env, ...envOverrides }
  const target = targets.get(program)
  if (target) {
    childEnv[targetEnv] = JSON.stringify(target)
  }
  const child = spawn(program, args, { cwd: root, env: childEnv, stdio })
  let error
  child.once('error', cause => { error = cause })
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    children.delete(child)
    resolve({ code, signal, error })
  }))
  children.add(child)
  return { child, closed }
}

function kill(child, signal) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill(signal)
  }
}
process.once('exit', () => {
  for (const child of children) {
    kill(child, 'SIGKILL')
  }
})

async function command(program, args, milliseconds) {
  const { child, closed } = start(program, args)
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-65536) })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536) })
  try {
    const result = await bounded(closed, args.join(' '), milliseconds)
    if (result.error) {
      throw result.error
    }
    return { ...result, stdout, stderr }
  } catch (error) {
    kill(child, 'SIGKILL')
    throw error
  }
}

async function jsonCommand(program, args, milliseconds) {
  const result = await command(program, args, milliseconds)
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

function assertPrivateTarget(target, program) {
  assert.equal(target.version, 1)
  assert.equal(target.kind, 'isolated')
  assert.equal(target.binary, program)
  assert.equal(target.home, state)
  assert.equal(target.noKeychain, true)
  assert.equal(target.worktree, null)
}

async function pinIsolatedTarget(program) {
  const target = await jsonCommand(program, ['--instance', 'isolated', '--home', state, 'dev', 'target'])
  assertPrivateTarget(target, program)
  targets.set(program, target)
  return target
}

function exchange(message) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let text = ''
    const timer = setTimeout(() => socket.destroy(), 600)
    socket.once('connect', () => socket.write(`${JSON.stringify(message)}\n`))
    socket.once('error', error => {
      if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) {
        reject(error)
      }
    })
    socket.once('close', () => {
      clearTimeout(timer)
      resolve(undefined)
    })
    socket.setEncoding('utf8').on('data', part => {
      text += part
      const newline = text.indexOf('\n')
      if (newline >= 0) {
        try {
          resolve(JSON.parse(text.slice(0, newline)))
        } catch (error) {
          reject(error)
        }
        socket.destroy()
      }
    })
  })
}

async function status() {
  const reply = await exchange({ type: 'status' })
  if (reply) {
    assert.equal(reply.type, 'status')
    const info = reply.info ?? reply
    assert.equal(info.socket, socketPath)
    return info
  }
}

async function launchDaemon(program, label, envOverrides) {
  const log = await open(join(root, `${label}.log`), 'a', 0o600)
  let daemon
  try {
    daemon = start(program, ['daemon', 'run'], ['ignore', log.fd, log.fd], envOverrides)
  } finally {
    await log.close()
  }
  const initial = await bounded(Promise.race([
    until(async () => {
      const info = await status()
      if (info) {
        assert.equal(info.pid, daemon.child.pid, 'The private daemon must be our foreground child')
      }
      return info?.imConnections.includes('telegram') && info
    }, `${label} and loopback Telegram`),
    daemon.closed.then(result => { throw new Error(`${label} exited during startup: ${JSON.stringify(result)}`) }),
  ]), `${label} startup`)
  return { ...daemon, initial }
}

async function stopDaemon(daemon) {
  if (children.has(daemon.child)) {
    const info = await status()
    if (info?.pid === daemon.child.pid) {
      await exchange({ type: 'stop', force: true })
    } else {
      kill(daemon.child, 'SIGTERM')
    }
  }
  const result = await bounded(daemon.closed, 'owned daemon exit', 6000, null)
  assert.equal(result.code, 0, JSON.stringify(result))
  assert.equal(await status(), undefined)
  evidence.cleanup.push({ daemonPid: daemon.child.pid, exitCode: result.code })
}

function telegram() {
  const cards = [], edits = [], acknowledgements = new Set()
  let updates = []
  let messageId = 0, updateId = 0, blockedProxyRequests = 0, failure
  const server = createServer(async (request, response) => {
    if (/^https?:\/\//.test(request.url)) {
      blockedProxyRequests++
      response.writeHead(403).end()
      return
    }
    try {
      const match = /^\/bot123:fixture\/([A-Za-z]+)$/.exec(request.url)
      assert.ok(match, `Unexpected loopback route ${request.url}`)
      let raw = ''
      for await (const part of request) {
        raw += part
        assert.ok(raw.length < 65536)
      }
      const body = raw ? JSON.parse(raw) : {}
      let result = true
      switch (match[1]) {
        case 'getUpdates': {
          const offset = body.offset ?? 0
          assert.ok(Number.isSafeInteger(offset) && offset >= 0, 'Invalid Telegram update offset')
          // Telegram confirms an update only when a later poll advances past its ID. A poll
          // abandoned during daemon handoff must leave unconfirmed updates for the successor.
          updates = updates.filter(update => update.update_id >= offset)
          await delay(35)
          if (response.destroyed) {
            return
          }
          result = updates
          break
        }
        case 'sendMessage':
          result = { message_id: ++messageId, chat: { id: 1 }, text: body.text }
          if (body.reply_markup?.inline_keyboard?.flat().some(button => button.callback_data === 'submit')) {
            cards.push({ id: messageId, text: body.text, keyboard: body.reply_markup.inline_keyboard })
          }
          break
        case 'editMessageText':
          edits.push({ id: Number(body.message_id), text: body.text, keyboard: body.reply_markup })
          break
        case 'answerCallbackQuery':
          acknowledgements.add(body.callback_query_id)
          break
        case 'getMe':
          result = { id: 123, is_bot: true, first_name: 'Smoke fixture', username: 'smoke_fixture_bot' }
          break
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, result }))
    } catch (error) {
      failure ??= error
      response.writeHead(400).end()
    }
  })
  server.on('connect', (_request, socket) => {
    blockedProxyRequests++
    socket.destroy()
  })
  function click(card, data) {
    assert.ok(card.keyboard.flat().some(button => button.callback_data === data), `Card ${card.id} has no ${data} button`)
    const id = String(++updateId)
    updates.push({ update_id: updateId, callback_query: {
      id, data, from: { id: 1 }, message: { message_id: card.id, chat: { id: 1 } },
    } })
    return id
  }
  function text(card, text) {
    updates.push({ update_id: ++updateId, message: {
      message_id: ++messageId, from: { id: 1 }, chat: { id: 1 }, text,
      reply_to_message: { message_id: card.id },
    } })
  }
  return { server, cards, edits, acknowledgements, click, text,
    get failure() { return failure }, get blockedProxyRequests() { return blockedProxyRequests },
  }
}

const tg = telegram()
const idle = () => until(async () => (await status())?.activeRequests === 0, 'daemon to have no active requests')
async function visible(index, pending) {
  const card = await Promise.race([
    until(() => tg.cards[index], `Telegram card ${index + 1}`),
    pending.then(result => {
      throw new Error(`DSH tool settled before Telegram card ${index + 1}: ${JSON.stringify(result)}`)
    }),
  ])
  // sendMessage returns before the card route is registered. Let the next getUpdates
  // poll observe the route so a click in the same tick is not acknowledged as an orphan.
  await delay(150, undefined, { signal: stop.signal })
  return card
}
const historyPath = join(state, 'history.jsonl')
const history = () => readFile(historyPath, 'utf8').then(text => text.trim().split('\n').filter(Boolean).map(JSON.parse), error => {
  if (error.code !== 'ENOENT') {
    throw error
  }
  return []
})
function answerChoice(card, choice) {
  tg.click(card, `toggle:${choice}`)
  tg.click(card, 'submit')
}
function pass(name, details = {}) {
  evidence.cases.push({ name, ...details })
  console.log(`PASS ${name}`)
}

async function prepareProfile(name) {
  const dir = join(dshHome, 'profiles', name)
  const scopeDir = join(dir, 'node_modules', '@askhuman')
  await mkdir(scopeDir, { recursive: true, mode: 0o700 })
  // Model a private package install so the bundle resolves its dependency from this profile.
  const installedBundle = join(scopeDir, 'dsh')
  const require = createRequire(anchor)
  const schemaName = '@deepseek-ai/schemastery'
  const schemaDir = dirname(require.resolve(`${schemaName}/package.json`))
  await cp(bundle, installedBundle, {
    recursive: true,
    filter: path => path !== join(bundle, 'node_modules'),
  })
  await mkdir(join(dir, 'node_modules', '@deepseek-ai'), { mode: 0o700 })
  await symlink(schemaDir, join(dir, 'node_modules', schemaName), 'dir')
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: `dsh-smoke-${name}`, private: true,
    dependencies: { '@askhuman/dsh': `file:${bundle}` }, dsh: { profile: { bundles: ['@askhuman/dsh'] } },
  }), { mode: 0o600 })
  return dir
}

async function installedHarness(profileDir) {
  const require = createRequire(anchor)
  const load = filename => import(pathToFileURL(filename).href)
  const { Context } = await load(require.resolve('@deepseek-ai/cordis'))
  const boot = await load(require.resolve('@deepseek-ai/dsh-app-boot'))
  const loader = new Context()
  contexts.push(loader)
  const profile = boot.loadProfileDirectory('dsh-bridge-smoke', profileDir, anchor)
  assert.deepEqual(profile.skippedBundles, [])
  assert.deepEqual(profile.layers.map(layer => layer.packageName), ['@askhuman/dsh'])
  const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile, home: dshHome })
  await loader.plugin(boot.PluginPackages, { resolution })
  const from = pathToFileURL(join(profileDir, 'package.json')).href
  const lookup = specifier => boot.resolvePluginResource(specifier, from)
  const packages = [
    'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native',
    'dsh-user-questions', 'dsh-tool-ask-user', 'dsh-fs-local', 'dsh-subprocess-local', 'dsh-working-directory', 'dsh-session',
    'dsh-llm', 'dsh-agent-loop',
  ]
  const paths = Object.fromEntries(packages.map(name => [name, lookup(`@deepseek-ai/${name}`)]))
  const rootDir = await realpath(join(install, '../..'))
  assert.ok(Object.values(paths).every(path => path.startsWith(`${rootDir}${sep}`)), 'Dependencies must come from the supplied DSH installation')
  const bridgePath = lookup('@askhuman/dsh')
  assert.equal(bridgePath, join(profileDir, 'node_modules', '@askhuman', 'dsh', 'index.js'))
  evidence.modules = { bridge: bridgePath, ...paths,
    schemaFromBridge: boot.resolvePluginResource('@deepseek-ai/schemastery', pathToFileURL(bridgePath).href),
  }
  assert.ok(evidence.modules.schemaFromBridge.startsWith(`${rootDir}${sep}`))
  const [projections, agents, systemPrompt, tools, native, questions, ask, fs, subprocess, cwd, session, llm, loop, bridge] =
    await Promise.all([...Object.values(paths), bridgePath].map(load))

  return async function composition(profileDir, project, executable, options = {}) {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('profileContext', { dir: profileDir })
    ctx.logger.exporter({ levels: { default: 4 }, export: ({ args }) => {
      if (args[0] === 'AskHuman operation %s %s') {
        evidence.operations.push({ profile: basename(profileDir), operationId: args[1], status: args[2] })
      }
    } })
    for (const plugin of [projections.default, agents.default, systemPrompt.default, tools.default,
      native, questions.default, fs.default, subprocess.default, cwd.default]) {
      await ctx.plugin(plugin)
    }
    await ctx.plugin(ask, { mode: 'legacy' })
    assert.ok(ctx.subprocess instanceof subprocess.LocalSubprocessRuntime)
    assert.equal(await ctx.subprocess.resolveExecutable(executable ?? 'AskHuman'), executable ?? entry)
    // Keep the fixture's outbound deny proxy after the bridge scrubs the Host environment.
    const spawnLocal = ctx.subprocess.spawn.bind(ctx.subprocess)
    const target = targets.get(executable ?? entry)
    assert.ok(target, 'A private target must be verified before loading the bridge')
    // Only the legacy and rollback compositions use a different executable on the same socket.
    const alternate = target.binary === entry ? {} : { [targetEnv]: JSON.stringify(target) }
    ctx.subprocess.spawn = spec => {
      assert.equal(spec.env[targetEnv], process.env[targetEnv], 'The bridge must forward the Host target')
      return spawnLocal({ ...spec, env: { ...spec.env, ...networkEnv, ...alternate } })
    }
    const nativeCalls = []
    ctx.on('user-questions/request', async ({ questions }) => {
      nativeCalls.push(questions.map(question => question.id))
      return nativeAnswer(questions)
    }, { global: true })
    const adapter = await ctx.plugin(bridge, { enabled: true, executable, ...options })

    async function runAgent(id, responses) {
      await ctx.plugin(llm.default)
      await ctx.plugin(session.default)
      await ctx.plugin(loop.default, { agents: [] })
      class FixtureAdapter extends llm.LlmAdapter {
        async resolveModel(provider, model) {
          return { provider, id: model, name: model }
        }

        async *stream() {
          const response = responses.shift()
          assert.ok(response, 'Unexpected additional model step')
          const { text, finish = 'stop', gate } = response
          await gate
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: finish } }
        }
      }
      ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
      const agent = await ctx.agentLoop.create(id, { provider: 'fixture', model: 'fixture' }, { cwd: project })
      const events = []
      ctx.on('session/event', (session, event) => {
        if (session === agent.session) {
          events.push(event)
        }
      }, { global: true })
      const followup = text => agent.followup(llm.createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }))
      return { agent, events, followup }
    }

    function agent(id, origin) {
      const entry = { id, ctx, options: {}, status: 'idle', inject() {}, session: session.Session.create(id, [], {
        version: session.SESSION_FORMAT_VERSION, id, cwd: project, createdAt: 0, isSeeded: false,
        ...(origin === undefined ? {} : { origin }),
      }) }
      ctx.agents.enter(entry)
      return entry
    }
    function execute(agent, callId, questions, signal = stop.signal) {
      const pending = bounded(ctx.tools.execute({ agent, signal: AbortSignal.any([signal, stop.signal]), calls: [{
        type: 'tool-call', id: callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }),
      }] }).then(batch => {
        assert.deepEqual(batch.results.map(item => item.callId), [callId])
        return batch.results[0].result
      }), callId, 45000)
      // Cases first wait for a card. Observe early failures even while that wait is pending.
      void pending.catch(() => {})
      return pending
    }
    return { ctx, agent, execute, adapter, runAgent, nativeCalls }
  }
}

const question = text => [{ id: 'original-choice', question: text, options: [{ label: 'First' }, { label: 'Second' }] }]
const nativeAnswer = questions => ({ answers: questions.map(({ id }) => ({ id, selected: [], custom: 'native fixture' })) })
function parsedAnswer(result) {
  assert.equal(result.isError, false, JSON.stringify(result))
  return JSON.parse(result.content[0].text)
}
async function watchProfile(bindingId, predicate, description) {
  return until(async () => (await status())?.dshProfiles?.find(profile =>
    profile.bindingId === bindingId && predicate(profile)), description, 15000)
}

async function checkStopConfirmation(host, bindingId) {
  const watch = (state) => watchProfile(bindingId, profile => profile.connected &&
    profile.sessions.some(session => session.sessionId === 'stop-confirmation' && session.state === state),
  `real DSH agent to report ${state}`)
  const instruction = '用本轮上下文继续验证最后一个场景。'
  const { promise: gate, resolve: finishStep } = Promise.withResolvers()
  const responses = [
    { text: 'First natural stop', gate }, { text: 'Second natural stop' }, { text: 'Third natural stop' },
    { text: 'Stop waiting for a follow-up' }, { text: 'Processed the queued follow-up' },
    { text: 'Stop waiting for cancellation' }, { text: 'Truncated output', finish: 'max-tokens' },
  ]
  const { agent, events, followup } = await host.runAgent('stop-confirmation', responses)
  const turnEnds = () => events.filter(event => event.type === 'turn/end').map(event => event.data)
  const userInputs = () => events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
    .map(event => event.data.content[0].text)
  const start = tg.cards.length
  followup('Start the task')
  let pending = agent.whenIdle()
  try {
    await watch('running')
  } finally {
    finishStep()
  }
  const first = await visible(start, pending)
  await watch('waiting')
  assert.ok(first.text.includes('First natural stop'))
  assert.deepEqual(turnEnds(), [])
  assert.equal(events.some(event => event.type === 'tool/call'), false)
  answerChoice(first, 0)
  const second = await visible(start + 1, pending)
  assert.ok(second.text.includes('Second natural stop'))
  assert.deepEqual(turnEnds(), [])
  tg.text(second, instruction)
  tg.click(second, 'submit')
  const third = await visible(start + 2, pending)
  assert.ok(third.text.includes('Third natural stop'))
  assert.deepEqual(turnEnds(), [])
  answerChoice(third, 1)
  await bounded(pending, 'original turn to end')
  await watch('idle')
  pass('Read-only Watch reports running, waiting and idle for a real DSH agent')
  assert.deepEqual(turnEnds(), [{ turn: 1, reason: { kind: 'completed' } }])
  assert.equal(userInputs().length, 3)
  assert.equal(userInputs().at(-1), instruction)
  assert.deepEqual(events.filter(event => event.type === 'assistant/message').map(event => event.data.turn), [1, 1, 1])
  pass('Real DSH natural Stop routes to Telegram, continues the same turn by button and text, then ends')

  followup('Start a task with a later follow-up')
  pending = agent.whenIdle()
  const superseded = await visible(start + 3, pending)
  followup('Follow-up from DSH itself')
  const replacement = await visible(start + 4, pending)
  assert.ok(replacement.text.includes('Processed the queued follow-up'))
  await until(() => tg.edits.find(edit => edit.id === superseded.id && /cancel/i.test(edit.text)), 'superseded Stop card to withdraw')
  answerChoice(replacement, 1)
  await bounded(pending, 'queued follow-up to end')
  assert.equal(turnEnds().length, 3)
  assert.deepEqual(userInputs().slice(-2), ['Start a task with a later follow-up', 'Follow-up from DSH itself'])
  pass('A DSH follow-up withdraws the old Stop card and proceeds in its own turn')

  followup('Start a task to cancel')
  pending = agent.whenIdle()
  const cancelled = await visible(start + 5, pending)
  agent.cancel({ kind: 'user' })
  await bounded(pending, 'cancelled Stop confirmation to settle')
  await until(() => tg.edits.find(edit => edit.id === cancelled.id && /cancel/i.test(edit.text)), 'cancelled Stop card to withdraw')
  assert.deepEqual(turnEnds().at(-1)?.reason, { kind: 'aborted', reason: { kind: 'user' } })
  pass('DSH Stop cancels a pending natural Stop confirmation')

  followup('Start a task with a truncated response')
  await bounded(agent.whenIdle(), 'max-token turn to end without confirmation')
  assert.deepEqual(turnEnds().at(-1)?.reason, { kind: 'max-tokens' })
  assert.equal(tg.cards.length, start + 6)
  assert.equal(responses.length, 0)
  assert.deepEqual(host.nativeCalls, [])
  await idle()
  pass('DSH max-token truncation closes without a Stop card')
}

async function checkFallback(host, agent, label, questions, reason) {
  const before = { cards: tg.cards.length, calls: host.nativeCalls.length, operations: evidence.operations.length }
  assert.deepEqual(parsedAnswer(await host.execute(agent, label, questions)), nativeAnswer(questions))
  assert.deepEqual(host.nativeCalls.slice(before.calls), [questions.map(({ id }) => id)])
  assert.equal(tg.cards.length, before.cards)
  const operations = evidence.operations.slice(before.operations)
  if (reason) {
    assert.ok(operations.some(operation => operation.status === reason), JSON.stringify(operations))
  } else {
    assert.deepEqual(operations, [])
  }
  pass(label, { nativeCalls: 1, telegramCards: 0, ...(reason ? { reason } : {}) })
}

async function askViaMcp(program, text) {
  const { child, closed } = start(program, ['mcp'], ['pipe', 'pipe', 'ignore'])
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const output = lines[Symbol.asyncIterator]()
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  async function request(id, method, params) {
    send({ id, method, params })
    for (;;) {
      const line = await bounded(output.next(), `MCP ${method}`)
      assert.equal(line.done, false, `MCP closed before ${method}`)
      const reply = JSON.parse(line.value)
      if (reply.id === id) {
        assert.equal(reply.error, undefined, JSON.stringify(reply.error))
        return reply.result
      }
    }
  }
  try {
    const initialized = await request(1, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'askhuman-bridge-smoke', version: '1' },
    })
    assert.equal(initialized.protocolVersion, '2025-06-18')
    send({ method: 'notifications/initialized' })
    const result = await request(2, 'tools/call', {
      name: 'ask', arguments: { questions: [{ question: text, options: [{ text: 'First' }, { text: 'Second' }] }] },
    })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    return result.content[0].text
  } finally {
    child.stdin.end()
    lines.close()
    try {
      assert.equal((await bounded(closed, 'MCP process exit', 5000, null)).code, 0)
    } catch (error) {
      kill(child, 'SIGKILL')
      throw error
    }
  }
}

async function checkOrdinaryClients(program, daemon, label) {
  for (const frontend of ['CLI', 'MCP']) {
    const questionText = `${label} ${frontend} compatibility question`
    const cardStart = tg.cards.length
    const beforeHistory = await history()
    const pending = frontend === 'CLI'
      ? jsonCommand(program, ['-q', questionText, '-o', 'First', '-o', 'Second', '--single', '--output', 'json'])
      : askViaMcp(program, questionText)
    const card = await visible(cardStart, pending)
    assert.ok(card.text.includes(questionText))
    assert.equal((await status()).pid, daemon.child.pid)
    answerChoice(card, 1)
    const result = await pending
    if (frontend === 'CLI') {
      assert.equal(result.action, 'answer')
      assert.equal(result.channel, 'telegram')
      assert.deepEqual(result.answers[0].selected_options, ['Second'])
      assert.deepEqual(result.answers[0].selected_indices, [1])
    } else {
      assert.match(result, /\[selected_options\]\s+Second\b/)
    }
    await idle()
    const records = await history()
    assert.deepEqual(records.slice(0, -1), beforeHistory)
    assert.equal(records.at(-1).channel, 'telegram')
    assert.deepEqual(records.at(-1).answers[0].selectedOptions, ['Second'])
    assert.equal((await status()).pid, daemon.child.pid)
    pass(`${label} via ordinary ${frontend}`, { requestId: records.at(-1).id, telegramCard: card.id })
  }
}

async function main() {
  for (const dir of [home, state, dshHome, runtime]) {
    await mkdir(dir, { mode: 0o700 })
  }
  await bounded(new Promise((resolve, reject) => {
    tg.server.once('error', reject)
    tg.server.listen(0, '127.0.0.1', resolve)
  }), 'Telegram loopback listener')
  const loopback = `http://127.0.0.1:${tg.server.address().port}`
  // Every child, including the legacy daemon and its background update check, sees only this
  // loopback proxy for outbound HTTP(S). The fixture rejects CONNECT and absolute-form requests.
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    networkEnv[name] = loopback
  }
  Object.assign(env, networkEnv)
  Object.assign(process.env, networkEnv)
  const profileA = await prepareProfile('a')
  const profileB = await prepareProfile('b')
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  // The repository can contain TMPDIR. Give each project its own marker so the enclosing repo
  // cannot hide a project mix-up. A nested repository represents the effective chdir target.
  for (const dir of [projectA, projectB, join(projectA, 'src')]) {
    await mkdir(join(dir, '.git'), { recursive: true, mode: 0o700 })
  }
  await writeFile(join(state, 'config.json'), JSON.stringify({
    general: { language: 'en', popupPrewarm: false, menuBarIcon: 'off', away: { capsule: false, welcomeBack: false } },
    channels: {
      autoActivation: false, popup: { enabled: false }, ios: { enabled: false },
      dingding: { enabled: false }, feishu: { enabled: false }, slack: { enabled: false },
      telegram: { enabled: true, botToken: '123:fixture', chatId: '1', apiBaseUrl: loopback },
    },
  }), { mode: 0o600 })

  evidence.candidate = await copyImage(flags.askhuman, entry)
  evidence.target = await pinIsolatedTarget(entry)
  process.env[targetEnv] = JSON.stringify(evidence.target)
  evidence.capabilities = await jsonCommand(entry, ['--recovery-capabilities'])
  assert.equal(evidence.capabilities.dshBridgeVersion, 1, 'The candidate must include the DSH bridge')
  assert.equal(evidence.capabilities.dshWatchVersion, 1, 'The candidate must include read-only DSH Watch')

  const compose = await installedHarness(profileA)
  const ordinary = question('Fixture choice')
  let oldDaemon
  if (flags['legacy-askhuman']) {
    evidence.legacy = await copyImage(flags['legacy-askhuman'], legacy)
    const capabilities = await jsonCommand(legacy, ['--development-capabilities'])
    assert.equal(capabilities.developmentVerification, 2, 'Legacy fixture must support inherited private targets')
    // This build may predate the explicit isolated CLI entry. Reuse the validated v1 target
    // with the legacy fixture executable, and confirm the old build resolves it before use.
    targets.set(legacy, { ...evidence.target, binary: legacy })
    const legacyTarget = await jsonCommand(legacy, ['dev', 'target'])
    assertPrivateTarget(legacyTarget, legacy)
    const version = await command(legacy, ['--version'])
    assert.equal(version.code, 0, version.stderr)
    evidence.legacy.executableVersion = version.stdout.trim()
    const old = await compose(profileA, projectA, legacy)
    await checkFallback(old, old.agent('shared-session'), 'Legacy executable falls back to native DSH', ordinary, 'unsupportedExecutable')
    assert.equal(await status(), undefined, 'Legacy capability probe must not start a daemon')
    oldDaemon = await launchDaemon(legacy, 'legacy-daemon')
    evidence.legacy.daemonVersion = oldDaemon.initial.version
    assert.equal(oldDaemon.initial.dshBridgeVersion ?? 0, 0)
    pass('Private legacy daemon connects to loopback Telegram without advertising the bridge', { pid: oldDaemon.child.pid })
  }

  // Keep the profile's real provider stack, with a deterministic answerer at the end of the waterfall.
  const a = await compose(profileA, projectA, entry, { sessionIds: ['shared-session'] })
  const b = await compose(profileB, projectB)
  const agentA = a.agent('shared-session')
  const agentB = b.agent('shared-session')
  const profileCommand = (action, path) => jsonCommand(entry, ['dsh', action, '--profile-dir', path])
  assert.equal((await profileCommand('status', profileA)).enabled, false)
  await checkFallback(a, agentA, 'Unauthorized profile falls back to native DSH', ordinary, 'preflightRejected profileDisabled')
  assert.equal((await status())?.pid, oldDaemon?.child.pid, 'Unauthorized preflight must not start or replace a daemon')
  const bindings = [await profileCommand('enable', profileA), await profileCommand('enable', profileB)]
  assert.ok(bindings.every(binding => binding.enabled && /^[0-9a-f-]{36}$/i.test(binding.bindingId)))
  assert.notEqual(bindings[0].bindingId, bindings[1].bindingId)

  if (oldDaemon) {
    await checkFallback(a, agentA, 'Legacy daemon falls back to native DSH', ordinary, 'preflightRejected unsupportedDaemon')
    assert.equal((await status()).pid, oldDaemon.child.pid, 'A candidate helper must leave a live legacy daemon in place')
    await stopDaemon(oldDaemon)
  } else {
    console.log('SKIP legacy executable and daemon cases. Pass --legacy-askhuman to exercise both.')
  }

  const daemon = await launchDaemon(entry, 'candidate-daemon')
  evidence.daemon = { pid: daemon.initial.pid, version: daemon.initial.version,
    dshBridgeVersion: daemon.initial.dshBridgeVersion, recoveryVersion: daemon.initial.recoveryVersion }
  assert.equal(daemon.initial.dshBridgeVersion, 1)
  assert.ok(daemon.initial.recoveryVersion > 0)

  await checkFallback(a, a.agent('outside-allowlist'), 'Unlisted session falls back to native DSH', ordinary)
  await checkFallback(a, agentA, 'Mixed selection batch falls back to native DSH', [ordinary[0], {
    ...ordinary[0], id: 'mixed-choice', multi_select: true,
  }])
  const rejected = await b.execute(b.agent('delegated-session', 'subagent'), 'delegated', ordinary)
  assert.equal(rejected.isError, true)
  assert.equal(rejected.error.info.code, 'DELEGATED_CALLER')
  assert.equal(tg.cards.length, 0)
  pass('Native DSH rejects a delegated session before routing')

  assert.equal(daemon.initial.dshWatchVersion, 1)
  for (const binding of bindings) {
    const profile = await watchProfile(binding.bindingId, profile => profile.connected && profile.routingEnabled,
      'authorized profile to connect with routing enabled')
    assert.deepEqual(profile.sessions, [{ sessionId: 'shared-session', state: 'idle' }])
  }
  const tray = await exchange({ type: 'traySubscribe' })
  assert.equal(tray.type, 'trayState')
  assert.deepEqual(tray.agents, [])
  assert.deepEqual(tray.dsh_profiles.map(profile => profile.bindingId).sort(), bindings.map(binding => binding.bindingId).sort())
  const consoleFrame = await exchange({ type: 'agentsSubscribe' })
  assert.equal(consoleFrame.type, 'agentsState')
  assert.deepEqual(consoleFrame.agents, [])
  assert.deepEqual(consoleFrame.dsh_profiles, tray.dsh_profiles)
  pass('Watch filters by profile and session and reaches Tray and Console without a native Agent')

  assert.equal(await a.ctx.workingDirectory.set(agentA, join(projectA, 'src')), join(projectA, 'src'))
  const questionText = '请选择需要附带的材料？'
  const custom = '补充文字 & literal <tag>'
  const beforeAnswer = evidence.operations.length
  const answer = a.execute(agentA, 'original-tool-call', [{
    id: 'original-multi', header: '材料标题', question: questionText, multi_select: true,
    options: [{ label: '日志', description: '包含运行状态' }, { label: '截图' }],
  }, { id: 'original-skipped', header: '可跳过的标题', question: questionText }])
  const first = await visible(0, answer)
  for (const value of ['DeepSeek Harness', '材料标题', questionText, '日志', '包含运行状态', '截图']) {
    assert.ok(first.text.includes(value), `First card missing ${value}`)
  }
  assert.ok(first.text.indexOf('日志') < first.text.indexOf('截图'))
  tg.click(first, 'toggle:1')
  tg.text(first, custom)
  tg.click(first, 'submit')
  const second = await visible(1, answer)
  assert.ok(second.text.includes(questionText) && second.text.includes('可跳过的标题'))
  tg.click(second, 'dsh_skip')
  assert.deepEqual(parsedAnswer(await answer), { answers: [
    { id: 'original-multi', selected: ['截图'], custom }, { id: 'original-skipped', selected: [] },
  ] })
  await idle()
  const replied = await history()
  assert.equal(replied.length, 1)
  assert.equal(replied[0].project, projectA)
  assert.equal(replied[0].channel, 'telegram')
  const accepted = evidence.operations.slice(beforeAnswer).filter(operation => operation.status.startsWith('accepted '))
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].status, `accepted ${replied[0].id}`)
  pass('Native DSH result preserves call ID, question IDs, option label, custom text and skip', {
    requestId: replied[0].id, telegramCards: [first.id, second.id],
  })

  async function checkWithdrawal(label, trigger) {
    const start = tg.cards.length
    const edits = tg.edits.length
    const nativeCalls = a.nativeCalls.length
    const before = await history()
    const controller = new AbortController()
    const pending = a.execute(agentA, label, question(label), controller.signal)
    const card = await visible(start, pending)
    await trigger(controller)
    const result = await pending
    assert.equal(result.isError, true)
    const errorCode = result.error?.info?.code
    assert.equal(errorCode, 'ASK_ABORTED', JSON.stringify(result))
    const terminal = await until(() => tg.edits.slice(edits).find(edit => edit.id === card.id && /cancel/i.test(edit.text)), 'withdrawn Telegram card')
    assert.ok(!terminal.keyboard?.inline_keyboard?.flat().length, 'Withdrawn card still has answer buttons')
    await idle()
    // Caller abandonment is a recorded terminal cancellation; it must never become an answer.
    const withdrawn = await history()
    assert.equal(withdrawn.length, before.length + 1)
    const cancellation = withdrawn.at(-1)
    assert.equal(cancellation.action, 'cancel')
    assert.equal(cancellation.channel, 'caller')
    assert.deepEqual(cancellation.answers, [])
    assert.deepEqual(withdrawn.slice(0, before.length), before)
    const beforeLate = tg.edits.length
    const late = tg.click(card, 'submit')
    await until(() => tg.acknowledgements.has(late), 'daemon to acknowledge the late callback')
    assert.ok(tg.edits.slice(beforeLate).every(edit => edit.id !== card.id), 'Late callback changed the withdrawn card')
    assert.deepEqual(await history(), withdrawn)
    await idle()
    assert.equal(tg.cards.length, start + 1)
    assert.equal(a.nativeCalls.length, nativeCalls)
    pass(label, { telegramCard: card.id, lateCallback: late, errorCode, cancellationId: cancellation.id })
  }
  await checkWithdrawal('Turn abort withdraws the card and ignores a late callback', controller => controller.abort())

  const spawnLocal = a.ctx.subprocess.spawn.bind(a.ctx.subprocess)
  for (const dropReceipt of [false, true]) {
    const label = dropReceipt ? 'Lost admission receipt after helper termination' : 'Accepted helper terminated externally'
    const cardStart = tg.cards.length
    const editStart = tg.edits.length
    const operationStart = evidence.operations.length
    const beforeHistory = await history()
    const nativeCount = a.nativeCalls.length
    let helper, droppedRequestId
    a.ctx.subprocess.spawn = spec => {
      const handle = spawnLocal(spec)
      if (spec.argv[1] !== '__dsh-bridge') {
        return handle
      }
      helper = handle
      if (!dropReceipt) {
        return handle
      }
      const stdout = Readable.from((async function* () {
        for await (const frame of readFrames(handle.stdout)) {
          if (frame.type === 'accepted') {
            droppedRequestId = frame.requestId
          } else {
            yield encodeFrame(frame)
          }
        }
      })())
      return {
        stdin: handle.stdin, stdout, stderr: handle.stderr, control: handle.control,
        collected: handle.collected, done: handle.done,
        terminate: () => handle.terminate(), waitForExit: signal => handle.waitForExit(signal),
      }
    }
    try {
      const pending = a.execute(agentA, label, question(label))
      const card = await visible(cardStart, pending)
      const acceptedByDsh = () => evidence.operations.slice(operationStart)
        .find(operation => operation.status.startsWith('accepted '))
      const requestId = await until(() => dropReceipt ? droppedRequestId : acceptedByDsh()?.status.slice(9),
        'helper admission receipt')
      assert.ok(helper)
      assert.equal((await status()).activeRequests, 1)
      helper.terminate()
      const result = await pending
      assert.equal(result.isError, true)
      assert.equal(result.error?.info?.code, 'ASKHUMAN_UNKNOWN')
      assert.equal(await helper.waitForExit(AbortSignal.timeout(5000)), true)
      const terminal = await until(() => tg.edits.slice(editStart).find(edit => edit.id === card.id && /cancel/i.test(edit.text)),
        'withdrawn card after helper exit')
      assert.ok(!terminal.keyboard?.inline_keyboard?.flat().length)
      await idle()
      const records = await history()
      assert.deepEqual(records.slice(0, -1), beforeHistory)
      assert.equal(records.at(-1).id, requestId)
      assert.equal(records.at(-1).action, 'cancel')
      assert.deepEqual(records.at(-1).answers, [])
      assert.equal(tg.cards.length, cardStart + 1)
      assert.equal(a.nativeCalls.length, nativeCount)
      assert.equal(Boolean(acceptedByDsh()), !dropReceipt)
      pass(label, { requestId, telegramCard: card.id, errorCode: result.error.info.code })
    } finally {
      a.ctx.subprocess.spawn = spawnLocal
    }
  }

  const sameQuestion = question('Identical question in both profiles')
  const beforeIsolation = tg.cards.length
  const beforeIsolationHistory = (await history()).length
  const askA = a.execute(agentA, 'isolation-a', sameQuestion)
  const cardA = await visible(beforeIsolation, askA)
  const askB = b.execute(agentB, 'isolation-b', sameQuestion)
  const cardB = await visible(beforeIsolation + 1, askB)
  assert.equal((await status()).activeRequests, 2)
  answerChoice(cardB, 1)
  assert.deepEqual(parsedAnswer(await askB), { answers: [{ id: 'original-choice', selected: ['Second'] }] })
  await until(async () => (await status())?.activeRequests === 1, 'only profile A to remain pending')
  const replacementText = 'Profile A custom reply'
  tg.click(cardA, 'toggle:0')
  tg.text(cardA, replacementText)
  tg.click(cardA, 'submit')
  assert.deepEqual(parsedAnswer(await askA), { answers: [{ id: 'original-choice', selected: [], custom: replacementText }] })
  await idle()
  const identityHistory = (await history()).slice(beforeIsolationHistory)
  assert.equal(identityHistory.length, 2)
  const encodedSession = Buffer.from(agentA.id).toString('base64url')
  for (const [index, project] of [projectA, projectB].entries()) {
    const item = identityHistory.find(item => item.project === project)
    assert.equal(item?.agentKind, 'dsh')
    assert.equal(item.agentSessionId, `dsh:${bindings[index].bindingId}:${encodedSession}`)
  }
  assert.notEqual(identityHistory[0].id, identityHistory[1].id)
  pass('Identical session IDs and questions remain isolated by profile and project', {
    requestIds: identityHistory.map(item => item.id), telegramCards: [cardA.id, cardB.id],
  })

  if (process.platform === 'linux' || flags['handoff-askhuman']) {
    const successor = flags['handoff-askhuman'] ? await realpath(flags['handoff-askhuman']) : evidence.candidate.image
    await copyImage(successor, nextEntry)
    if (!flags['handoff-askhuman']) {
      // ELF ignores trailing bytes. Change only the private copy's fingerprint to exercise a real
      // exec handoff with the same build, without editing either input binary.
      const image = await open(nextEntry, 'r')
      try {
        const magic = Buffer.alloc(4)
        await image.read(magic)
        assert.equal(magic.toString('hex'), '7f454c46', 'Provide --handoff-askhuman for non-ELF candidates')
      } finally {
        await image.close()
      }
      await appendFile(nextEntry, '\nAskHuman DSH smoke successor\n')
    }
    await pinIsolatedTarget(nextEntry)
    const nextCapabilities = await jsonCommand(nextEntry, ['--recovery-capabilities'])
    assert.equal(nextCapabilities.dshBridgeVersion, evidence.capabilities.dshBridgeVersion)
    assert.equal(nextCapabilities.recovery, evidence.capabilities.recovery)
    const start = tg.cards.length
    const operations = evidence.operations.length
    const beforeHandoffHistory = (await history()).length
    const pending = b.execute(agentB, 'compatible-handoff', question('Keep this question across daemon exec'))
    const card = await visible(start, pending)
    const toggled = tg.click(card, 'toggle:1')
    await until(() => tg.acknowledgements.has(toggled), 'persisted selection before daemon handoff')
    const cliQuestion = 'Keep this ordinary CLI question across daemon exec'
    const cliPending = jsonCommand(entry,
      ['-q', cliQuestion, '-o', 'First', '-o', 'Second', '--single', '--output', 'json'], 45000)
    const cliCard = await visible(start + 1, cliPending)
    assert.ok(cliCard.text.includes(cliQuestion))
    const before = await status()
    assert.equal(before.activeRequests, 2)
    const initialRequest = evidence.operations.slice(operations).find(operation => operation.status.startsWith('accepted '))
    assert.ok(initialRequest)
    await rename(nextEntry, entry)
    const after = await until(async () => {
      const info = await status()
      return info?.pid === before.pid && info.dshBridgeVersion === 1 && info.activeRequests === 2
        && info.imConnections.includes('telegram') && JSON.stringify(info.fingerprint) !== JSON.stringify(before.fingerprint) && info
    }, 'compatible private daemon exec with both recovered requests', 30000)
    assert.equal(after.pid, daemon.child.pid)
    await watchProfile(bindings[1].bindingId, profile => profile.connected &&
      profile.sessions.some(session => session.sessionId === 'shared-session' && session.state === 'waiting'),
    'Host to republish the waiting session after daemon exec')
    pass('The authorized Host reconnects and republishes the current state after daemon exec')
    assert.equal(tg.cards.length, start + 2, 'Daemon handoff created a duplicate card')
    tg.click(card, 'submit')
    assert.deepEqual(parsedAnswer(await pending), { answers: [{ id: 'original-choice', selected: ['Second'] }] })
    answerChoice(cliCard, 0)
    const cliAnswer = await cliPending
    assert.equal(cliAnswer.action, 'answer')
    assert.deepEqual(cliAnswer.answers[0].selected_options, ['First'])
    await idle()
    const saved = (await history()).slice(beforeHandoffHistory)
    assert.equal(saved.length, 2)
    assert.ok(saved.every(item => item.action === 'send' && item.channel === 'telegram'))
    const savedDsh = saved.find(item => item.agentKind === 'dsh')
    const savedCli = saved.find(item => item.questions.some(question => question.message === cliQuestion))
    assert.equal(initialRequest.status, `accepted ${savedDsh?.id}`)
    assert.notEqual(savedDsh?.id, savedCli?.id)
    assert.deepEqual(savedCli?.answers[0].selectedOptions, ['First'])
    assert.equal(tg.cards.length, start + 2)
    pass('Compatible daemon exec preserves the DSH and ordinary CLI cards and records', {
      telegramCard: card.id, requestId: savedDsh.id, cliCard: cliCard.id, cliRequestId: savedCli.id, pid: after.pid,
      before: before.fingerprint, after: after.fingerprint,
      successor: flags['handoff-askhuman'] ? 'separate executable' : 'same build with changed fixture fingerprint',
    })

    await copyImage(evidence.candidate.image, nextEntry)
    const updateMarker = 'binary on disk changed; marking update pending'
    const logPath = join(root, 'candidate-daemon.log')
    await checkWithdrawal('DSH Stop withdraws the original card during a compatible daemon update', async controller => {
      const logStart = (await readFile(logPath, 'utf8')).length
      await rename(nextEntry, entry)
      await until(async () => (await readFile(logPath, 'utf8')).slice(logStart).includes(updateMarker),
        'daemon to detect the new image', 15000)
      assert.deepEqual((await status())?.fingerprint, after.fingerprint,
        'Stop must be sent before the successor takes over')
      controller.abort()
    })
    const restarted = await until(async () => {
      const info = await status()
      return info?.pid === after.pid && info.activeRequests === 0 && !info.draining
        && info.imConnections.includes('telegram') && JSON.stringify(info.fingerprint) === JSON.stringify(before.fingerprint) && info
    }, 'compatible daemon exec after cancellation', 30000)
    Object.assign(evidence.cases.at(-1), { pid: restarted.pid, cancelDuringUpdate: true })
  } else {
    console.log('SKIP compatible handoff. Pass a compatible, different --handoff-askhuman executable.')
  }

  const repeated = question('Same question in separate calls')
  const repeatedStart = tg.cards.length
  const repeatedHistoryStart = (await history()).length
  for (const [index, label] of ['First', 'Second'].entries()) {
    const pending = a.execute(agentA, `repeated-${index}`, repeated)
    const card = await visible(repeatedStart + index, pending)
    answerChoice(card, index)
    assert.deepEqual(parsedAnswer(await pending), { answers: [{ id: 'original-choice', selected: [label] }] })
    await idle()
  }
  const repeatedHistory = (await history()).slice(repeatedHistoryStart)
  assert.equal(tg.cards.length, repeatedStart + 2)
  assert.equal(repeatedHistory.length, 2)
  assert.notEqual(repeatedHistory[0].id, repeatedHistory[1].id)
  pass('Separate calls with the same question in one session each require a fresh answer')

  const automaticReplyNote = 'Private automatic reply fixture'
  const sessionKey = `sid:dsh:${bindings[1].bindingId}:${encodedSession}`
  const setSessionMode = async (setting, note) => {
    const reply = await exchange({ type: 'away', op: { op: 'session', sessionKey, setting, note } })
    assert.equal(reply?.type, 'away')
  }
  for (const [setting, expected] of [['away', /user is away/], ['mute', /session is muted/]]) {
    const cardStart = tg.cards.length
    const beforeHistory = await history()
    const operationStart = evidence.operations.length
    await setSessionMode(setting, automaticReplyNote)
    const result = await b.execute(agentB, `automatic-${setting}`, question(`Automatic reply in ${setting} mode`))
    assert.equal(result.isError, true)
    assert.equal(result.error?.info?.code, 'ASKHUMAN_AUTO_REPLY')
    assert.match(result.content[0].text, expected)
    assert.ok(!result.content[0].text.includes(automaticReplyNote))
    assert.equal(tg.cards.length, cardStart)
    await idle()
    const records = await history()
    assert.deepEqual(records.slice(0, -1), beforeHistory)
    const automatic = records.at(-1)
    assert.equal(automatic.channel, setting)
    assert.deepEqual(automatic.answers[0].selectedOptions, [])
    assert.ok(evidence.operations.slice(operationStart).some(operation => operation.status === `accepted ${automatic.id}`))
    pass(`Private daemon ${setting} returns a terminal automatic reply without a card`, { requestId: automatic.id })
  }
  await setSessionMode('follow')

  assert.equal(b.nativeCalls.length, 0, 'Claimed questions must not reach the native answerer')
  assert.equal((await profileCommand('disable', profileB)).enabled, false)
  assert.ok(!(await status()).dshProfiles.some(profile => profile.bindingId === bindings[1].bindingId))
  pass('Revoking local authorization immediately hides the Host and its sessions')
  const beforeRevoked = await history()
  const currentPid = (await status()).pid
  await checkFallback(b, agentB, 'Revoked profile falls back to native DSH without replacing the daemon',
    ordinary, 'preflightRejected profileDisabled')
  assert.deepEqual(await history(), beforeRevoked)
  assert.equal((await status()).pid, currentPid)

  await checkWithdrawal('Plugin unload withdraws the card and ignores a late callback', () => a.adapter.dispose())
  await watchProfile(bindings[0].bindingId, profile => !profile.connected && !profile.routingEnabled,
    'unloaded plugin to disconnect and lose takeover')
  const disabledHost = await compose(profileA, projectA, entry, { enabled: false, sessionIds: [] })
  const disabled = await watchProfile(bindings[0].bindingId, profile => profile.connected && !profile.routingEnabled,
    'disabled routing to remain distinct from a disconnected Host')
  assert.deepEqual(disabled.sessions, [])
  pass('Plugin unload disconnects Watch, while an enabled plugin with empty scope reports zero sessions')
  await disabledHost.adapter.dispose()
  await checkStopConfirmation(await compose(profileA, projectA, entry, { confirmStop: true }), bindings[0].bindingId)
  if (oldDaemon) {
    await checkOrdinaryClients(legacy, daemon, 'Legacy client on candidate daemon')
  }
  // An ordinary Agent lifecycle request keeps its own card while a DSH card is waiting.
  const nativeAgent = {
    id: 'native-agent', kind: 'claude', title: 'Coexisting native Agent', cwd: projectB, state: 'working',
  }
  const lifecycle = await exchange({ type: 'agentEvent', agent: 'claude', event: 'turn-start',
    session_id: nativeAgent.id, pid: process.pid, cwd: projectB, ts: Math.floor(Date.now() / 1000) })
  assert.equal(lifecycle, undefined)
  const coexistHost = await compose(profileA, projectA, entry, { sessionIds: ['shared-session'] })
  const coexistAgent = coexistHost.agent('shared-session')
  const coexistStart = tg.cards.length
  const dshPending = coexistHost.execute(coexistAgent, 'coexisting-dsh', question('DSH card beside an ordinary Agent'))
  const dshCard = await visible(coexistStart, dshPending)
  const cliPending = jsonCommand(entry,
    ['-q', 'Ordinary Agent card beside DSH', '-o', 'First', '-o', 'Second', '--single', '--output', 'json'])
  const cliCard = await visible(coexistStart + 1, cliPending)
  const snapshot = await until(async () => {
    const frame = await exchange({ type: 'agentsSubscribe' })
    return frame.agents?.some(agent => agent.sessionId === nativeAgent.id) ? frame : undefined
  }, 'ordinary Agent beside the DSH profile', 10000)
  assert.equal(snapshot.agents.some(agent => agent.sessionId === nativeAgent.id), true)
  assert.ok(snapshot.dsh_profiles.some(profile => profile.bindingId === bindings[0].bindingId && profile.connected))
  answerChoice(cliCard, 0)
  assert.equal((await cliPending).action, 'answer')
  answerChoice(dshCard, 1)
  assert.deepEqual(parsedAnswer(await dshPending), { answers: [{ id: 'original-choice', selected: ['Second'] }] })
  await exchange({ type: 'agentEvent', agent: 'claude', event: 'session-end', session_id: nativeAgent.id, pid: process.pid,
    cwd: projectB, ts: Math.floor(Date.now() / 1000) })
  await coexistHost.adapter.dispose()
  pass('A DSH profile and an ordinary Agent coexist with independent cards and one Console snapshot')
  await stopDaemon(daemon)
  const daemonLog = await readFile(join(root, 'candidate-daemon.log'), 'utf8')
  assert.ok(!daemonLog.includes(automaticReplyNote), 'Daemon logs must omit operator-authored away notes')
  if (oldDaemon) {
    // Pin the private legacy daemon to exercise protocol compatibility rather than automatic upgrade.
    const pinnedLegacy = await launchDaemon(legacy, 'pinned-legacy-daemon', { ASKHUMAN_DAEMON_AUTORESTART: '0' })
    await checkOrdinaryClients(entry, pinnedLegacy, 'Candidate client on pinned legacy daemon')
    await stopDaemon(pinnedLegacy)

    if (process.platform === 'linux') {
      const stableCapabilities = await jsonCommand(legacy, ['--recovery-capabilities'])
      assert.equal(stableCapabilities.recovery, evidence.capabilities.recovery)
      assert.equal(stableCapabilities.maxSchema, evidence.capabilities.maxSchema)
      assert.equal(stableCapabilities.dshBridgeVersion ?? 0, 0)
      const candidateImage = join(root, 'retained-candidate-AskHuman')
      await copyImage(entry, candidateImage)
      await pinIsolatedTarget(candidateImage)
      const retiring = await launchDaemon(entry, 'downgrade-daemon')
      await profileCommand('enable', profileB)
      const rollbackHost = await compose(profileB, projectB, candidateImage)
      const rollbackAgent = rollbackHost.agent('rollback-session')
      const before = await history()
      const operationStart = evidence.operations.length
      const cardStart = tg.cards.length
      const pending = rollbackHost.execute(rollbackAgent, 'pending-at-downgrade', question('Drain this DSH question before downgrade'))
      const card = await visible(cardStart, pending)
      const request = await until(() => evidence.operations.slice(operationStart)
        .find(operation => operation.status.startsWith('accepted ')), 'accepted downgrade test request')
      await copyImage(legacy, nextEntry)
      await rename(nextEntry, entry)
      await until(async () => (await readFile(join(root, 'downgrade-daemon.log'), 'utf8'))
        .includes('waiting for active DSH requests before replacing the daemon'), 'DSH drain before downgrade', 15000)
      await checkFallback(rollbackHost, rollbackAgent, 'New DSH calls fall back while the candidate drains',
        ordinary, 'submissionRejected daemonUpdating')
      assert.equal((await status()).activeRequests, 1)
      assert.equal(tg.cards.length, cardStart + 1)
      assert.equal((await status()).pid, retiring.child.pid)
      assert.equal((await status()).dshBridgeVersion, 1)
      answerChoice(card, 1)
      assert.deepEqual(parsedAnswer(await pending), { answers: [{ id: 'original-choice', selected: ['Second'] }] })
      const downgraded = await until(async () => {
        const info = await status()
        return info?.pid === retiring.child.pid && !info.dshBridgeVersion && info.imConnections.includes('telegram') && info
      }, 'stable daemon exec after DSH drains', 30000)
      const saved = (await history()).slice(before.length).filter(record => request.status === `accepted ${record.id}`)
      assert.equal(saved.length, 1)
      assert.deepEqual(saved[0].answers[0].selectedOptions, ['Second'])
      await checkFallback(rollbackHost, rollbackAgent, 'Downgraded daemon sends new DSH calls to the native answerer',
        ordinary, 'preflightRejected unsupportedDaemon')
      pass('Stable daemon takes over only after the accepted DSH card is answered', { requestId: saved[0].id, pid: downgraded.pid })
      await stopDaemon(retiring)
    }
  }
  assert.equal(tg.failure, undefined)
}

let failure
try {
  await bounded(main(), 'complete smoke', 120000)
} catch (error) {
  failure = error
  stop.abort(error)
} finally {
  for (const ctx of contexts.reverse()) {
    try {
      await bounded(ctx.fiber.dispose(), 'Cordis disposal', 6000, null)
    } catch (error) {
      evidence.cleanup.push(String(error))
      failure ??= error
    }
  }
  const owned = [...children]
  for (const child of owned) {
    kill(child, 'SIGTERM')
  }
  if (owned.length) {
    await delay(300)
    for (const child of owned) {
      kill(child, 'SIGKILL')
    }
    const deadline = performance.now() + 3000
    while (children.size && performance.now() < deadline) {
      await delay(30)
    }
    if (children.size) {
      failure ??= new Error('Owned AskHuman child did not exit after SIGKILL')
    }
  }
  if (tg.server.listening) {
    const closed = new Promise((resolve, reject) => tg.server.close(error => error ? reject(error) : resolve()))
    tg.server.closeAllConnections()
    try {
      await bounded(closed, 'Telegram loopback listener close', 2000, null)
    } catch (error) {
      failure ??= error
    }
  }
  try {
    const leftover = await status()
    if (leftover) {
      // A preflight could have started a private successor if the foreground daemon crashed.
      // Only stop it through the private socket after verifying the fixture executable.
      assert.equal(leftover.exePath, entry, 'Unexpected daemon on the private fixture socket')
      await exchange({ type: 'stop', force: true })
      await until(async () => !await status(), 'private successor to stop', 6000, null)
      evidence.cleanup.push({ detachedDaemonPid: leftover.pid, stopped: true })
      failure ??= new Error('The smoke lost ownership of the foreground daemon')
    }
  } catch (error) {
    failure ??= error
  }
  for (const path of fixtureImages) {
    try {
      assert.equal(dirname(path), root)
      await unlink(path)
    } catch (error) {
      if (error.code !== 'ENOENT') {
        failure ??= error
      }
    }
  }
  evidence.cleanup.push({ childrenRemaining: children.size, telegramListening: tg.server.listening })
  evidence.telegram = { cards: tg.cards, edits: tg.edits, blockedProxyRequests: tg.blockedProxyRequests }
  if (failure) {
    evidence.failure = failure.stack ?? String(failure)
  }
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
  process.removeListener('SIGINT', onInterrupt)
  process.removeListener('SIGTERM', onTerminate)
}
if (failure) {
  console.error(failure)
  process.exit(1)
}
console.log(`PASS DSH bridge smoke (${evidence.cases.length} cases). Evidence: ${join(root, 'evidence.json')}`)
