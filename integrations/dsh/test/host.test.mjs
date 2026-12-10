import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { delimiter, dirname } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { applyBridge } from '../router.js'
import { encodeFrame, mapAnswers, MAX_FRAME_BYTES, readFrames, snapshotQuestions } from '../protocol.js'

const fixture = JSON.parse(await readFile(new URL('../../../scripts/fixtures/dsh-bridge-v1.json', import.meta.url), 'utf8'))
const executable = '/installed tools/AskHuman'
const resolvedExecutable = await realpath(process.execPath)
const nativeAnswer = { answers: [{ id: 'native', selected: [] }] }

class ManagedSubprocess {
  constructor(helper, { missing, capabilities = { dshBridgeVersion: 1 } }) {
    this.helper = helper
    this.missing = missing
    this.lookups = []
    this.capabilities = capabilities
    this.spawns = []
    this.frames = []
    this.terminations = 0
  }

  async resolveExecutable(command, env) {
    this.lookups.push({ command, env })
    if (this.missing) {
      throw new Error('missing executable')
    }
    return resolvedExecutable
  }

  spawn(spec) {
    this.spawns.push(spec)
    if (spec.argv[1] === '--recovery-capabilities') {
      assert.equal(spec.stdio.stdin, 'ignore')
      return { stdout: Readable.from([encodeFrame(this.capabilities)]),
        done: Promise.resolve({ exitCode: 0 }), terminate() {}, async waitForExit() { return true } }
    }
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const lines = readFrames(stdin)
    const read = async () => {
      const { value } = await lines.next()
      this.frames.push(value)
      return value
    }
    const emit = value => stdout.write(encodeFrame(value))
    const done = this.helper({ read, emit, stdout }).finally(() => stdout.end())
    return { stdin, stdout, done,
      terminate: () => {
        this.terminations++
        stdin.end()
        stdout.end()
      },
      waitForExit: async () => {
        await done
        return true
      },
    }
  }
}

function host(helper, config = {}, patch = {}) {
  const { ask, check } = fixture
  const hooks = new Map()
  const effects = []
  const agent = { id: ask.sessionId, session: { id: ask.sessionId, header: { cwd: ask.sessionCwd } } }
  const workdir = { get: session => {
    assert.equal(session, agent.session)
    return ask.cwd
  } }
  const subprocess = new ManagedSubprocess(helper, patch)
  let nativeCount = 0
  const ctx = {
    get: key => key === 'profileContext' ? { dir: check.profileDir } : undefined,
    agents: { get: id => id === agent.id ? agent : undefined },
    fs: { processPathFromHostPath: path => path },
    workingDirectory: workdir,
    subprocess,
    logger: { debug() {} },
    on: (event, callback, options) => hooks.set(event, { callback, options }),
    effect: register => effects.push(register()),
    ...patch.ctx,
  }
  const options = { executable, enabled: true, confirmStop: false, ...config }
  applyBridge(ctx, { getExecutable: () => options.executable, getTakeover: options.getTakeover ?? (() => options) })
  const next = () => {
    nativeCount++
    return Promise.resolve(nativeAnswer)
  }
  return {
    agent, subprocess, hooks,
    request: (request = {}) => hooks.get('user-questions/request')?.callback({ agent, questions: ask.questions, ...request }, next) ?? next(),
    unload: () => Promise.all(effects.map(close => close())),
    get nativeCount() { return nativeCount },
  }
}

function withOperation(frame, operationId) {
  return { ...frame, operationId }
}

async function ready(read, emit) {
  assert.deepEqual(await read(), fixture.check)
  emit(fixture.ready)
  const ask = await read()
  assert.match(ask.operationId, /^[\da-f-]{36}$/)
  assert.deepEqual({ ...ask, operationId: fixture.ask.operationId }, fixture.ask)
  return ask.operationId
}

test('automatic discovery only searches absolute Host PATH entries', async () => {
  const original = process.env.PATH
  const otherCase = process.env.Path
  const directory = dirname(resolvedExecutable)
  try {
    if (process.platform !== 'win32') {
      // Unix can have both keys. Set the differently cased one first.
      delete process.env.PATH
      process.env.Path = directory
    }
    process.env.PATH = ['', '.', 'relative-bin', directory].join(delimiter)
    const auto = host(async ({ read, emit }) => {
      assert.deepEqual(await read(), fixture.check)
      emit(fixture.rejected)
    }, { executable: '' })
    assert.deepEqual(await auto.request(), nativeAnswer)
    assert.equal(auto.subprocess.lookups[0].command, 'AskHuman')
    assert.equal(auto.subprocess.lookups[0].env.PATH, directory)
    assert.deepEqual(auto.subprocess.frames, [fixture.check])

    process.env.PATH = ['', '.', 'relative-bin'].join(delimiter)
    const missing = host(undefined, { executable: undefined })
    assert.deepEqual(await missing.request(), nativeAnswer)
    assert.equal(missing.nativeCount, 1)
    assert.deepEqual(missing.subprocess.lookups, [])
    assert.deepEqual(missing.subprocess.spawns, [])
  } finally {
    if (original === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = original
    }
    if (process.platform !== 'win32') {
      if (otherCase === undefined) {
        delete process.env.Path
      } else {
        process.env.Path = otherCase
      }
    }
  }
})

test('AskHuman children inherit the resolved target and scrub unlisted environment variables', async t => {
  const target = JSON.stringify({
    version: 1, kind: 'isolated', binary: resolvedExecutable, home: fixture.check.profileDir,
    worktree: null, reason: 'plugin fixture', noKeychain: true,
  })
  const variables = {
    ASKHUMAN_RESOLVED_TARGET_V1: target,
    DSH_HELPER_TEST_UNLISTED: 'private-host-value',
    HOME: fixture.check.profileDir,
  }
  const previous = Object.fromEntries(Object.keys(variables).map(name => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })
  Object.assign(process.env, variables)
  const harness = host(async ({ read, emit }) => {
    assert.deepEqual(await read(), fixture.check)
    emit(fixture.rejected)
  })
  assert.deepEqual(await harness.request(), nativeAnswer)
  assert.deepEqual(harness.subprocess.spawns.map(spec => spec.argv[1]), ['--recovery-capabilities', '__dsh-bridge'])
  for (const { env } of harness.subprocess.spawns) {
    assert.equal(env.ASKHUMAN_RESOLVED_TARGET_V1, target)
    assert.equal(env.HOME, variables.HOME)
    assert.equal(env.DSH_HELPER_TEST_UNLISTED, undefined)
  }
})

test('changing takeover scope affects new requests without withdrawing an accepted question', async () => {
  let config = { enabled: true, sessionIds: [fixture.ask.sessionId] }
  const { promise: accepted, resolve: markAccepted } = Promise.withResolvers()
  const { promise: answered, resolve: answer } = Promise.withResolvers()
  const harness = host(async ({ read, emit }) => {
    const id = await ready(read, emit)
    emit(withOperation(fixture.accepted, id))
    markAccepted()
    await answered
    emit(withOperation(fixture.answer, id))
    await read()
  }, { getTakeover: () => config })
  const pending = harness.request()
  await accepted
  config = { enabled: false, sessionIds: config.sessionIds }
  assert.deepEqual(await harness.request(), nativeAnswer)
  config = { enabled: true, sessionIds: [] }
  assert.deepEqual(await harness.request(), nativeAnswer)
  answer()
  assert.notDeepEqual(await pending, nativeAnswer)
  assert.equal(harness.nativeCount, 2)
  assert.equal(harness.subprocess.lookups.length, 1)
})

test('preflight rejection, legacy executable and missing program delegate exactly once', async t => {
  await t.test('explicit rejection', async () => {
    const harness = host(async ({ read, emit }) => {
      assert.deepEqual(await read(), fixture.check)
      emit(fixture.rejected)
    })
    assert.deepEqual(await harness.request(), nativeAnswer)
    assert.equal(harness.nativeCount, 1)
    assert.deepEqual(harness.subprocess.frames, [fixture.check])
  })
  await t.test('legacy AskHuman lacks the bridge capability', async () => {
    const harness = host(undefined, {}, { capabilities: { recoveryVersion: 1 } })
    assert.deepEqual(await harness.request(), nativeAnswer)
    assert.equal(harness.nativeCount, 1)
    assert.deepEqual(harness.subprocess.spawns.map(spec => spec.argv), [[resolvedExecutable, '--recovery-capabilities']])
    assert.deepEqual(harness.subprocess.frames, [])
  })
  await t.test('helper advertises capability but writes ordinary text', async () => {
    const harness = host(async ({ read, stdout }) => {
      await read()
      stdout.write('unknown command\n')
    })
    assert.deepEqual(await harness.request(), nativeAnswer)
    assert.equal(harness.nativeCount, 1)
  })
  await t.test('missing executable', async () => {
    const harness = host(undefined, {}, { missing: true })
    assert.deepEqual(await harness.request(), nativeAnswer)
    assert.equal(harness.nativeCount, 1)
    assert.deepEqual(harness.subprocess.lookups.map(({ command }) => command), [executable])
    assert.equal(harness.subprocess.spawns.length, 0)
  })
})

test('an explicit pre-submit rejection after the ask is the only post-write fallback', async t => {
  const cases = [
    ['explicit rejection', [fixture.rejected], null],
    ['ambiguous rejection', [{ ...fixture.rejected, submitted: true }], 'ASKHUMAN_UNKNOWN'],
    ['loss before accepted', [], 'ASKHUMAN_UNKNOWN'],
    ['loss after accepted', [fixture.accepted], 'ASKHUMAN_UNKNOWN'],
    ['known unknown before accepted', [fixture.unknown], 'ASKHUMAN_UNKNOWN'],
    ['invalid answer after accepted', [fixture.accepted, { ...fixture.answer,
      answers: [{ questionIndex: 0, selectedIndices: [9] }] }], 'ASKHUMAN_INVALID_ANSWER'],
    ['contradictory rejection after accepted', [fixture.accepted, fixture.rejected], 'ASKHUMAN_UNKNOWN'],
    ['wrong final ID after accepted', [fixture.accepted, { ...fixture.answer, operationId: 'other' }], 'ASKHUMAN_UNKNOWN'],
  ]
  for (const [name, replies, code] of cases) {
    await t.test(name, async () => {
      const harness = host(async ({ read, emit }) => {
        const operationId = await ready(read, emit)
        for (const reply of replies) {
          emit(reply.operationId === fixture.ask.operationId ? withOperation(reply, operationId) : reply)
        }
      })
      if (code) {
        await assert.rejects(harness.request(), { code })
        assert.equal(harness.nativeCount, 0)
      } else {
        assert.deepEqual(await harness.request(), nativeAnswer)
        assert.equal(harness.nativeCount, 1)
      }
      assert.equal(harness.subprocess.frames.filter(frame => frame.type === 'ask').length, 1)
      assert.equal(harness.subprocess.frames.filter(frame => frame.type === 'delivered').length, 0)
    })
  }
})

test('route an allowed live session and preserve original text, labels and skipped IDs', async () => {
  const harness = host(async ({ read, emit }) => {
    const operationId = await ready(read, emit)
    emit(withOperation(fixture.accepted, operationId))
    emit(withOperation(fixture.answer, operationId))
    assert.deepEqual(await read(), withOperation(fixture.delivered, operationId))
  }, { sessionIds: [fixture.ask.sessionId] })
  harness.agent.session.header.parentSession = 'ordinary-fork-parent'
  const questions = structuredClone(fixture.ask.questions)
  const result = harness.request({ questions })
  questions[0].options[1].label = 'mutated after dispatch'
  assert.deepEqual(await result, { answers: [
    { id: 'first', selected: ['截图'], custom: '补充文字' },
    { id: 'last', selected: [] },
  ] })
  assert.equal(harness.nativeCount, 0)
  assert.deepEqual(harness.subprocess.spawns.map(spec => spec.argv), [
    [resolvedExecutable, '--recovery-capabilities'], [resolvedExecutable, '__dsh-bridge'],
  ])
  assert.ok(harness.subprocess.spawns.every(spec => spec.cwd === fixture.check.profileDir))
  assert.deepEqual(harness.hooks.get('user-questions/request').options, { prepend: true, global: true })
})

test('out-of-scope requests never start the bridge', async t => {
  const cases = [
    ['disabled', { enabled: false }],
    ['empty allowlist', { sessionIds: [] }],
    ['different session', { sessionIds: ['another-session'] }],
    ['existing wait', {}, { wait: { callId: 'timed' } }],
    ['intent', {}, { questions: [{ ...fixture.ask.questions[0], intent: { kind: 'plan-review' } }] }],
    ['delegated', {}, {}, h => { h.agent.session.header.origin = 'subagent' }],
    ['forged agent', {}, {}, (_h, req) => { req.agent = { id: fixture.ask.sessionId } }],
    ['missing original directory', {}, {}, h => { delete h.agent.session.header.cwd }],
    ['relative profile directory', {}, {}, undefined, { get: () => ({ dir: 'relative' }) }],
    ['remote filesystem', {}, {}, undefined, { fs: { processPathFromHostPath: () => undefined } }],
    ['different subprocess world', {}, {}, undefined, { subprocess: {} }],
    ['oversized UTF-8 frame', {}, { questions: [{ id: 'big', question: '汉'.repeat(MAX_FRAME_BYTES / 2) }] }],
  ]
  for (const [name, config, request = {}, alter, ctx] of cases) {
    await t.test(name, async () => {
      const harness = host(undefined, config, { ctx })
      const pending = { ...request }
      alter?.(harness, pending)
      assert.deepEqual(await harness.request(pending), nativeAnswer)
      assert.equal(harness.nativeCount, 1)
      assert.equal(harness.subprocess.spawns.length, 0)
    })
  }
})

test('human cancel, automatic replies and unavailable channels are terminal responses', async t => {
  for (const [frame, code] of [[fixture.humanCancel, 'ASK_CANCELLED'], [fixture.autoReply, 'ASKHUMAN_AUTO_REPLY'],
    [{ ...fixture.unknown, status: 'unavailable', reason: 'noAnswerChannel' }, 'ASKHUMAN_UNAVAILABLE']]) {
    await t.test(frame.status, async () => {
      const harness = host(async ({ read, emit }) => {
        const operationId = await ready(read, emit)
        emit(withOperation(fixture.accepted, operationId))
        emit(withOperation(frame, operationId))
        assert.deepEqual(await read(), withOperation(fixture.delivered, operationId))
      })
      await assert.rejects(harness.request(), { code })
      assert.equal(harness.nativeCount, 0)
      assert.deepEqual(harness.subprocess.frames.map(frame => frame.type), ['check', 'ask', 'delivered'])
    })
  }
})

test('pre-abort and mid-bridge cancellation never start a second card', async t => {
  await t.test('pre-aborted request', async () => {
    const harness = host()
    await assert.rejects(harness.request({ signal: AbortSignal.abort() }), { code: 'ASK_ABORTED' })
    assert.equal(harness.nativeCount, 0)
    assert.equal(harness.subprocess.spawns.length, 0)
  })
  await t.test('abort racing a preflight rejection', async () => {
    const controller = new AbortController()
    const harness = host(async ({ read, emit }) => {
      assert.deepEqual(await read(), fixture.check)
      controller.abort()
      emit(fixture.rejected)
    })
    await assert.rejects(harness.request({ signal: controller.signal }), { code: 'ASK_ABORTED' })
    assert.equal(harness.nativeCount, 0)
    assert.deepEqual(harness.subprocess.frames, [fixture.check])
  })
  for (const name of ['turn stop', 'plugin unload', 'agent disposed']) {
    await t.test(name, async () => {
      const visible = Promise.withResolvers()
      const controller = new AbortController()
      const harness = host(async ({ read, emit }) => {
        const operationId = await ready(read, emit)
        emit(withOperation(fixture.accepted, operationId))
        visible.resolve()
        assert.deepEqual(await read(), withOperation(fixture.cancel, operationId))
        emit(withOperation(fixture.answer, operationId))
        emit(withOperation(fixture.aborted, operationId))
      })
      const result = assert.rejects(harness.request({ signal: controller.signal }), { code: 'ASK_ABORTED' })
      await visible.promise
      if (name === 'turn stop') {
        controller.abort()
      } else if (name === 'plugin unload') {
        await harness.unload()
        assert.equal(harness.subprocess.frames.at(-1).type, 'cancel')
      } else {
        harness.hooks.get('agent/disposed').callback({ agent: harness.agent })
      }
      await result
      assert.equal(harness.nativeCount, 0)
      assert.deepEqual(harness.subprocess.frames.map(frame => frame.type), ['check', 'ask', 'cancel'])
    })
  }
})

test('question batches preserve safe Unicode and reject shapes that cannot round-trip', () => {
  const [first, second] = fixture.ask.questions
  assert.deepEqual(snapshotQuestions(fixture.ask.questions), fixture.ask.questions)
  assert.equal(snapshotQuestions([first, { ...second, options: [{ label: 'one' }] }]), undefined)
  assert.equal(snapshotQuestions([first, first]), undefined)
  for (const label of [' 截图', '日志', 'bad\x07', '\u0085']) {
    assert.equal(snapshotQuestions([{ ...first, options: [first.options[0], { label }] }]), undefined)
  }
  for (const id of ['bad\x00', 'has space', '汉'.repeat(342)]) {
    assert.equal(snapshotQuestions([{ ...first, id }]), undefined)
  }
  assert.equal(snapshotQuestions([{ ...first, question: 'bad\x00' }]), undefined)
  assert.equal(snapshotQuestions(Array.from({ length: 13 }, (_, i) => ({ ...first, id: String(i) }))), undefined)
  assert.equal(snapshotQuestions([{ ...first, options: Array.from({ length: 13 }, (_, i) => ({ label: String(i) })) }]), undefined)
  assert.deepEqual(snapshotQuestions([{ ...first, multiSelect: false }, { ...second, multiSelect: true }]),
    [{ ...first, multiSelect: false }, { ...second, multiSelect: true }])
})

test('single-select and free-form results reject illegal indices and combinations', () => {
  const [first, second] = fixture.ask.questions
  const questions = [{ ...first, multiSelect: false }, second]
  assert.deepEqual(mapAnswers(questions, [{ questionIndex: 0, selectedIndices: [], custom: '自己输入' }]),
    { answers: [{ id: first.id, selected: [], custom: '自己输入' }, { id: second.id, selected: [] }] })
  assert.deepEqual(mapAnswers(questions, []), { answers: questions.map(({ id }) => ({ id, selected: [] })) })
  assert.equal(mapAnswers(questions, [{ questionIndex: 0, selectedIndices: [0], custom: 'conflict' }]), undefined)
  assert.equal(mapAnswers(questions, [{ questionIndex: 1, selectedIndices: [0] }]), undefined)
  assert.equal(mapAnswers(questions, [{ questionIndex: 1, selectedIndices: [], custom: '' }]), undefined)
  const duplicate = { questionIndex: 0, selectedIndices: [0] }
  assert.equal(mapAnswers(questions, [duplicate, duplicate]), undefined)
  assert.equal(mapAnswers(fixture.ask.questions, [{ ...duplicate, selectedIndices: [0, 0] }]), undefined)
})

test('NDJSON enforces UTF-8 bytes including newline across stream chunks', async () => {
  const line = Buffer.from(encodeFrame(fixture.ask))
  const lead = line.indexOf(Buffer.from('需'))
  const stream = Readable.from([line.subarray(0, lead + 1), line.subarray(lead + 1), encodeFrame(fixture.ready)])
  const collected = await Array.fromAsync(readFrames(stream))
  assert.deepEqual(collected, [fixture.ask, fixture.ready])
  const padded = Buffer.from(`${JSON.stringify(fixture.ready).padEnd(MAX_FRAME_BYTES - 1)}\n`)
  assert.deepEqual(await Array.fromAsync(readFrames(Readable.from([padded]))), [fixture.ready])
  await assert.rejects(Array.fromAsync(readFrames(Readable.from([Buffer.from(' '), padded]))), /exceeds/)
  await assert.rejects(Array.fromAsync(readFrames(Readable.from([line.subarray(0, -1)]))), /newline/)
  await assert.rejects(Array.fromAsync(readFrames(Readable.from([Buffer.from([0xff, 0x0a])]))), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' })
})
