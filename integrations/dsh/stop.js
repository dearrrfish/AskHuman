import { randomUUID } from 'node:crypto'

const STOP_WAIT_MS = 24 * 60 * 60 * 1000
const MAX_PREVIEW_LENGTH = 1800
const copy = {
  en: {
    question: 'The agent is ready to end this turn. Choose an action or enter a follow-up instruction. Skipping ends the turn.',
    resume: 'Continue conversation',
    end: 'End conversation',
    resumeText: 'Please continue any unfinished parts of the current task and report the result.',
  },
  zh: {
    question: 'Agent 准备结束本轮。请选择继续、结束或填写后续指令。跳过会结束本轮。',
    resume: '继续对话',
    end: '结束对话',
    resumeText: '请继续处理当前任务中尚未完成的部分，完成后汇报结果。',
  },
}

// AskHuman renders this card, so its own language wins. An older AskHuman does not report one,
// and the Host locale keeps the card readable there.
function copyFor(lang) {
  return copy[lang] ?? copy[Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh') ? 'zh' : 'en']
}

function preview(content) {
  const text = content.filter(block => block.type === 'text').map(block => block.text).join('\n\n')
    .replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim()
  return text.length <= MAX_PREVIEW_LENGTH ? text.toWellFormed()
    : `${text.slice(0, MAX_PREVIEW_LENGTH).trimEnd().toWellFormed()}…`
}

function hasQueuedInput(agent) {
  return agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0
}

function isArmedGoal(goal) {
  return goal?.phase === 'active' && goal.activation === 'armed'
}

export function registerStopConfirmation(ctx, requestFor, stopped) {
  const turns = new WeakMap()
  const waiting = new WeakMap()

  // Follow live commits only. A reload mid-turn skips that turn, with no replay of old stops.
  ctx.on('session/event', (session, { type, data }) => {
    if (type === 'turn/start') {
      turns.set(session, { turn: data.turn, maxTokens: false })
      return
    }
    const state = turns.get(session)
    if (state === undefined || data?.turn !== state.turn) {
      return
    }
    if (type === 'assistant/message') {
      const finish = data.stream.findLast(record => record.type === 'chunk' && record.chunk.type === 'finish')
        ?.chunk.reason.kind ?? 'stop'
      state.maxTokens ||= finish === 'max-tokens'
      state.assistant = finish === 'stop' ? data : undefined
    } else if (type === 'step/end') {
      state.lastStep = data.step
    } else if (type === 'turn/end') {
      turns.delete(session)
    }
  }, { global: true })

  ctx.on('agent/inbox/inserted', ({ agent }) => {
    waiting.get(agent)?.abort()
  }, { global: true })
  ctx.on('goal/changed', ({ agent, change }) => {
    if (isArmedGoal(change.goal)) {
      waiting.get(agent)?.abort()
    }
  }, { global: true })

  // Run after the regular listeners, so earlier Stop hooks can queue their own work.
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const session = agent.session
    const state = turns.get(session)
    const assistant = state?.assistant
    if (stopped.aborted || signal.aborted || state?.turn !== turn || state.maxTokens || !assistant
      || assistant.step !== state.lastStep || assistant.step === state.askedStep || assistant.interrupted
      || assistant.message.content.some(block => block.type === 'tool-call')) {
      return
    }
    const canConfirm = () => !hasQueuedInput(agent) && !isArmedGoal(ctx.get('goals')?.get(agent))
    const superseded = new AbortController()
    try {
      const request = requestFor(agent)
      if (request === undefined || !canConfirm()) {
        return
      }
      state.askedStep = assistant.step
      waiting.set(agent, superseded)
      const waitSignal = AbortSignal.any([signal, stopped, superseded.signal, AbortSignal.timeout(STOP_WAIT_MS)])
      const detail = preview(assistant.message.content)
      let words
      const outcome = await request(lang => {
        words = copyFor(lang)
        return [{ id: 'confirm-stop', question: words.question,
          ...(detail === '' ? {} : { detail }), options: [{ label: words.resume }, { label: words.end }],
          multiSelect: false }]
      }, waitSignal)
      if (waitSignal.aborted || outcome.status !== 'answer' || agent.session !== session
        || ctx.agents.get(agent.id) !== agent || turns.get(session) !== state || !canConfirm()) {
        return
      }
      const [answer] = outcome.answer.answers
      const text = answer?.custom?.trim() || (answer?.selected[0] === words?.resume ? words.resumeText : '')
      if (text) {
        // A validated human answer becomes ordinary user steering in the active turn.
        agent.steer({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
      }
    } catch {
      // AskHuman availability must not turn the agent's completed step into an error.
      ctx.logger.debug('AskHuman Stop confirmation could not complete')
    } finally {
      waiting.delete(agent)
    }
  }, { global: true })
}
