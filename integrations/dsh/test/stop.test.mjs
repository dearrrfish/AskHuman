import assert from 'node:assert/strict'
import { realpath } from 'node:fs/promises'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { applyBridge } from '../router.js'
import { encodeFrame, readFrames } from '../protocol.js'

const resolvedExecutable = await realpath(process.execPath)
const profileDir = '/profiles/askhuman-stop'
const sessionId = 'stop-session'
const sessionCwd = '/projects/example'
const cwd = '/projects/example/src'
const excerpt = '## 摘要\n\n- **完成** 桥接改动\n- `cargo test` 通过'

class FakeSubprocess {
  constructor(capabilities) {
    this.capabilities = capabilities
    this.spawns = []
    this.asks = []
  }

  async resolveExecutable() {
    return resolvedExecutable
  }

  spawn(spec) {
    this.spawns.push(spec)
    if (spec.argv[1] === '--recovery-capabilities') {
      return {
        stdout: Readable.from([encodeFrame(this.capabilities)]),
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        async waitForExit() { return true },
      }
    }
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames = readFrames(stdin)
    const done = (async () => {
      assert.equal((await frames.next()).value.type, 'check')
      stdout.write(encodeFrame({ type: 'ready', version: 1, bindingId: '171bddf1-37bf-495e-9d23-76eef354b776' }))
      const ask = (await frames.next()).value
      this.asks.push(ask)
      stdout.write(encodeFrame({ type: 'accepted', operationId: ask.operationId, requestId: '5ac7b83f-2cd2-452e-8414-241ebe53e01c' }))
      stdout.write(encodeFrame({
        type: 'final', operationId: ask.operationId, status: 'answer',
        answers: [{ questionIndex: 0, selectedIndices: [0] }],
      }))
      await frames.next()
    })().finally(() => stdout.end())
    return {
      stdin, stdout, done,
      terminate() { stdin.end(); stdout.end() },
      async waitForExit() { await done; return true },
    }
  }
}

function stopHost(capabilities) {
  const subprocess = new FakeSubprocess(capabilities)
  const hooks = new Map()
  const steered = []
  const session = { id: sessionId, header: { cwd: sessionCwd } }
  const agent = {
    id: sessionId,
    session,
    inbox: { nextStep: [], nextTurn: [] },
    steer: message => steered.push(message),
  }
  const ctx = {
    get: key => key === 'profileContext' ? { dir: profileDir } : undefined,
    agents: { get: id => id === sessionId ? agent : undefined },
    fs: { processPathFromHostPath: path => path },
    workingDirectory: { get: () => cwd },
    subprocess,
    logger: { debug() {} },
    on: (event, callback) => hooks.set(event, callback),
    effect: () => {},
  }
  applyBridge(ctx, { getExecutable: () => '/installed tools/AskHuman', getTakeover: () => ({ enabled: true, sessionIds: null, confirmStop: true }) })
  const emit = (type, data) => hooks.get('session/event')(session, { type, data })
  emit('turn/start', { turn: 1 })
  emit('assistant/message', {
    turn: 1, step: 'step-1',
    message: { content: [{ type: 'text', text: excerpt }] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  })
  emit('step/end', { turn: 1, step: 'step-1' })
  const stop = () => hooks.get('agent/turn-stopping')({ agent, turn: 1, signal: new AbortController().signal })
  return { subprocess, steered, stop }
}

test('the stop card copy follows the AskHuman language', async t => {
  await t.test('Chinese AskHuman gets Chinese copy and steering text', async () => {
    const host = stopHost({ dshBridgeVersion: 1, lang: 'zh' })
    await host.stop()
    const [ask] = host.subprocess.asks
    assert.equal(ask.questions.length, 1)
    assert.equal(ask.questions[0].id, 'confirm-stop')
    assert.equal(ask.questions[0].question, 'Agent 准备结束本轮。请选择继续、结束或填写后续指令。跳过会结束本轮。')
    assert.deepEqual(ask.questions[0].options.map(option => option.label), ['继续对话', '结束对话'])
    assert.equal(ask.questions[0].detail, excerpt)
    assert.deepEqual(host.steered.map(message => message.content[0].text),
      ['请继续处理当前任务中尚未完成的部分，完成后汇报结果。'])
  })

  await t.test('English AskHuman gets English copy', async () => {
    const host = stopHost({ dshBridgeVersion: 1, lang: 'en' })
    await host.stop()
    const [ask] = host.subprocess.asks
    assert.equal(ask.questions[0].question,
      'The agent is ready to end this turn. Choose an action or enter a follow-up instruction. Skipping ends the turn.')
    assert.deepEqual(ask.questions[0].options.map(option => option.label), ['Continue conversation', 'End conversation'])
    assert.deepEqual(host.steered.map(message => message.content[0].text),
      ['Please continue any unfinished parts of the current task and report the result.'])
  })

  await t.test('an older AskHuman keeps the Host locale', async () => {
    const host = stopHost({ dshBridgeVersion: 1 })
    await host.stop()
    const [ask] = host.subprocess.asks
    const zh = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh')
    assert.equal(ask.questions[0].question, zh
      ? 'Agent 准备结束本轮。请选择继续、结束或填写后续指令。跳过会结束本轮。'
      : 'The agent is ready to end this turn. Choose an action or enter a follow-up instruction. Skipping ends the turn.')
  })
})
