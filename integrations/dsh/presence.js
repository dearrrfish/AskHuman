import { EventEmitter, once } from 'node:events'
import { setTimeout } from 'node:timers/promises'
import { runPresence } from './bridge.js'

const VERSION = 1
const MAX_SESSIONS = 64
const MAX_SESSION_BYTES = 48 * 1024
const PRIORITY = { waiting: 0, running: 1, idle: 2 }

export function registerPresence(ctx, { getExecutable, profileDir, routingEnabled, sessionOf, editTakeover }) {
  const changes = new EventEmitter()
  const waiting = new WeakMap()
  const updates = {
    revision: 0,
    wait: signal => once(changes, 'change', { signal }),
  }
  const changed = () => {
    updates.revision++
    changes.emit('change')
  }
  for (const event of ['agent/created', 'agent/disposed', 'agent/status']) {
    ctx.on(event, () => { changed() }, { global: true })
  }
  function snapshot() {
    const visible = []
    for (const agent of ctx.agents.list()) {
      if (sessionOf(agent) === undefined || !['idle', 'running'].includes(agent.status)) {
        continue
      }
      visible.push({ sessionId: agent.id, state: waiting.has(agent) ? 'waiting' : agent.status })
    }
    visible.sort((a, b) => PRIORITY[a.state] - PRIORITY[b.state] || a.sessionId.localeCompare(b.sessionId))
    const sessions = []
    let remaining = MAX_SESSION_BYTES
    for (const session of visible) {
      remaining -= Buffer.byteLength(JSON.stringify(session)) + 1
      if (remaining < 0 || sessions.length === MAX_SESSIONS) {
        break
      }
      sessions.push(session)
    }
    return { routingEnabled: routingEnabled(), sessions }
  }
  async function connected(executable, signal) {
    let delay = 1000
    while (!signal.aborted) {
      try {
        const result = await runPresence({ subprocess: ctx.subprocess, executable, profileDir,
          snapshot, updates, signal, version: VERSION, editTakeover })
        if (result === 'superseded') {
          return
        }
      } catch {
        // The watch link never changes question routing or starts a stopped daemon.
      }
      try {
        await setTimeout(delay, undefined, { signal, ref: false })
      } catch {
        return
      }
      delay = Math.min(delay * 2, 5000)
    }
  }
  ctx.effect(() => {
    let connection
    let done = Promise.resolve()
    const reconnect = () => {
      connection?.abort()
      connection = new AbortController()
      const { signal } = connection
      const executable = getExecutable()
      // Release the previous Watch link before registering a new one.
      done = done.then(() => connected(executable, signal))
    }
    const off = ctx.on('loader/volatile-update', paths => {
      if (paths.some(([field]) => field === 'executable')) {
        reconnect()
      } else {
        changed()
      }
    })
    reconnect()
    return async () => {
      off()
      connection.abort()
      await done
    }
  }, 'AskHuman status connection')
  return async (agent, operation) => {
    waiting.set(agent, (waiting.get(agent) ?? 0) + 1)
    changed()
    try {
      return await operation()
    } finally {
      const count = waiting.get(agent)
      if (count === 1) {
        waiting.delete(agent)
      } else {
        waiting.set(agent, count - 1)
      }
      changed()
    }
  }
}
