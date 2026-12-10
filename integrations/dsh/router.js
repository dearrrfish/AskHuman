import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { askhumanLanguage, runBridge } from './bridge.js'
import { registerPresence } from './presence.js'
import { isStableId, snapshotQuestions } from './protocol.js'
import { registerStopConfirmation } from './stop.js'
import { createTakeoverHandler } from './takeover.js'

function isLocalPath(value) {
  return typeof value === 'string' && value.isWellFormed() && !/\p{Cc}/u.test(value) && isAbsolute(value)
}

function isLocalSubprocess(runtime) {
  return runtime !== null && typeof runtime === 'object'
    && typeof runtime.spawn === 'function' && typeof runtime.resolveExecutable === 'function'
}

function questionError(code, message) {
  // UserQuestionService restores named, coded errors to its own UserQuestionError.
  const error = new Error(message)
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

function aborted() {
  return questionError('ASK_ABORTED', 'The AskHuman question was aborted.')
}

function finish(outcome) {
  switch (outcome.status) {
    case 'answer':
      return outcome.answer
    case 'cancel':
      throw questionError('ASK_CANCELLED', 'The user cancelled the question in AskHuman.')
    case 'aborted':
      throw aborted()
    case 'autoReply': {
      if (outcome.reason === 'mute') {
        throw questionError('ASKHUMAN_AUTO_REPLY', 'AskHuman paused the question because the session is muted.')
      }
      if (outcome.reason === 'away') {
        throw questionError('ASKHUMAN_AUTO_REPLY', 'AskHuman paused the question because the user is away.')
      }
      throw questionError('ASKHUMAN_AUTO_REPLY', 'AskHuman paused the question and sent an automatic reply.')
    }
    case 'unavailable':
      if (outcome.reason === 'answerTooLarge') {
        throw questionError('ASKHUMAN_UNAVAILABLE', 'The AskHuman answer exceeded the bridge size limit.')
      }
      throw questionError('ASKHUMAN_UNAVAILABLE', 'AskHuman could not deliver the question.')
    case 'invalid':
      throw questionError('ASKHUMAN_INVALID_ANSWER', 'AskHuman returned an invalid answer.')
    default:
      throw questionError('ASKHUMAN_UNKNOWN', 'AskHuman delivery status is unknown.')
  }
}

function localProfile(ctx) {
  try {
    const directory = ctx.get('profileContext')?.dir
    if (isLocalPath(directory) && ctx.fs.processPathFromHostPath(directory) === resolve(directory)
      && isLocalSubprocess(ctx.subprocess)) {
      return directory
    }
  } catch {
    // A runtime without a local process path cannot use the bridge.
  }
}

export function applyBridge(ctx, { getExecutable, getTakeover }) {
  const profileDir = localProfile(ctx)
  if (profileDir === undefined) {
    return
  }
  const routingEnabled = ({ enabled, sessionIds }) => enabled && sessionIds?.length !== 0
  function sessionOf(agent, { sessionIds } = getTakeover()) {
    if (!agent || !isStableId(agent.id) || (sessionIds != null && !sessionIds.includes(agent.id))
      || ctx.agents.get(agent.id) !== agent) {
      return undefined
    }
    const session = agent.session
    // Native forks may also have a parentSession. Only origin marks a delegated child.
    return session?.id === agent.id && session.header?.origin !== 'subagent' && isLocalPath(session.header?.cwd)
      ? session
      : undefined
  }
  const waiting = typeof ctx.agents.list === 'function'
    ? registerPresence(ctx, { getExecutable, profileDir, routingEnabled: () => routingEnabled(getTakeover()), sessionOf,
      editTakeover: createTakeoverHandler(ctx, isLocalPath) })
    : (_agent, operation) => operation()
  const stopped = new AbortController()
  const active = new Set()
  ctx.effect(() => async () => {
    stopped.abort()
    await Promise.allSettled([...active].map(call => call.done))
  }, 'AskHuman bridge requests')
  ctx.on('agent/disposed', ({ agent }) => {
    for (const call of active) {
      if (call.agent === agent) {
        call.disposed.abort()
      }
    }
  }, { global: true })
  async function request(agent, questions, requestSignal, takeover) {
    const disposed = new AbortController()
    const sources = [stopped.signal, disposed.signal]
    if (requestSignal !== undefined) {
      sources.push(requestSignal)
    }
    const signal = AbortSignal.any(sources)
    if (signal.aborted) {
      return { status: 'aborted' }
    }
    let session, items, cwd
    try {
      session = sessionOf(agent, takeover)
      if (session !== undefined) {
        items = snapshotQuestions(questions)
        cwd = ctx.workingDirectory.get(session)
      }
    } catch {
      // Missing runtime facts do not block the turn.
    }
    if (signal.aborted) {
      return { status: 'aborted' }
    }
    if (session === undefined || items === undefined || !isLocalPath(cwd)) {
      return { status: 'fallback' }
    }
    const ask = { type: 'ask', operationId: randomUUID(), sessionId: agent.id,
      sessionCwd: session.header.cwd, cwd, questions: items }
    const isLive = () => ctx.agents.get(agent.id) === agent && agent.session === session
    const log = (state, detail) => ctx.logger.debug('AskHuman operation %s %s', ask.operationId,
      detail === undefined ? state : `${state} ${detail}`)
    const executable = getExecutable()
    const done = waiting(agent, () => runBridge({ subprocess: ctx.subprocess, executable, profileDir, ask, signal, log, isLive }))
    const call = { agent, disposed, done }
    active.add(call)
    try {
      const outcome = await done
      if (signal.aborted || !isLive()) {
        return { status: 'aborted' }
      }
      log(outcome.status)
      return outcome
    } finally {
      active.delete(call)
    }
  }

  ctx.on('user-questions/request', async (req, next) => {
    const takeover = getTakeover()
    if (!routingEnabled(takeover)) {
      return next()
    }
    if (stopped.signal.aborted || req.signal?.aborted) {
      throw aborted()
    }
    if (req.wait !== undefined) {
      return next()
    }
    const outcome = await request(req.agent, req.questions, req.signal, takeover)
    if (outcome.status === 'fallback') {
      return sessionOf(req.agent, takeover) === undefined ? next() : waiting(req.agent, next)
    }
    return finish(outcome)
  }, { prepend: true, global: true })

  registerStopConfirmation(ctx, agent => {
    const takeover = getTakeover()
    if (routingEnabled(takeover) && takeover.confirmStop && sessionOf(agent, takeover) !== undefined) {
      // The card copy follows the AskHuman language, so read it before building the question.
      return async (build, signal) => {
        let lang
        try {
          lang = await askhumanLanguage({ subprocess: ctx.subprocess, executable: getExecutable(), profileDir, signal })
        } catch {
          lang = undefined
        }
        return request(agent, build(lang), signal, takeover)
      }
    }
  }, stopped.signal)
}
