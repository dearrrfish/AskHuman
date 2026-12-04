import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { hasFields, isStableId, MAX_FRAME_BYTES } from './protocol.js'

export const SETTINGS_VERSION = 1
export const SETTINGS_CATALOG_VERSION = 2
const MAX_CANDIDATES = 128
const CATALOG_PAGE_SIZE = 40
const MAX_CURSOR_BYTES = 2048
const MAX_CANDIDATE_BYTES = 40 * 1024
const MAX_CONFIG_BYTES = MAX_FRAME_BYTES - 256
const CONFIG_FIELDS = ['enabled', 'sessionIds', 'confirmStop']
const TITLE_KEY = new Set(['title'])

function configOf(descriptor) {
  const { enabled, confirmStop, sessionIds } = descriptor.value
  return { enabled, confirmStop, sessionIds: sessionIds ?? null }
}

function displayLabel(value) {
  if (typeof value === 'string') {
    const text = value.toWellFormed().replace(/\p{Cc}/gu, ' ').trim()
    return [...text].slice(0, 120).join('') || undefined
  }
}

function titleOf(ctx, header) {
  try {
    const session = ctx.get('sessions')?.get(header.id)
    const cache = ctx.get('sessionProjectionCache')
    const snapshot = session
      ? ctx.get('sessionProjections')?.snapshot(session, TITLE_KEY)
      : cache?.cachedSnapshot(header, TITLE_KEY) ?? cache?.cachedPredecessorTitle?.(header)
    const title = snapshot?.values?.title
    return typeof title === 'string' ? title : undefined
  } catch {
    // A catalog row remains selectable by ID when its title projection is unavailable.
  }
}

function comparePosition(a, b) {
  return b[0] - a[0] || Number(a[1] > b[1]) - Number(a[1] < b[1])
}

function parseCatalog(value) {
  if (!hasFields(value, ['query', 'cursor', 'sessionIds']) || typeof value.query !== 'string'
    || !value.query.isWellFormed() || Buffer.byteLength(value.query) > 2048
    || (value.sessionIds !== undefined && (!Array.isArray(value.sessionIds) || !value.sessionIds.every(isStableId)))) {
    return undefined
  }
  let after
  if (value.cursor !== undefined) {
    if (typeof value.cursor !== 'string' || value.cursor.length > MAX_CURSOR_BYTES || !/^[\w-]+$/u.test(value.cursor)) {
      return undefined
    }
    try {
      after = JSON.parse(Buffer.from(value.cursor, 'base64url').toString('utf8'))
    } catch {
      return undefined
    }
    if (!Array.isArray(after) || after.length !== 2 || !Number.isFinite(after[0]) || !isStableId(after[1])) {
      return undefined
    }
  }
  return { terms: value.query.toLowerCase().trim().split(/\s+/u).filter(Boolean), after,
    only: value.sessionIds && new Set(value.sessionIds) }
}

function workspaceMembership(ctx, isLocalPath) {
  const bySession = new Map()
  for (const { id, title, path, sessionIds } of ctx.get('workspaceRegistry')?.list() ?? []) {
    if (!isStableId(id) || !isLocalPath(path)) {
      continue
    }
    const workspace = { id, title, path }
    for (const sessionId of sessionIds) {
      if (!bySession.has(sessionId)) {
        bySession.set(sessionId, workspace)
      }
    }
  }
  return bySession
}

async function candidates(ctx, isLocalPath, signal, budget, catalog) {
  const live = () => ctx.agents.list().flatMap(agent => agent.session?.header ? [{ header: agent.session.header }] : [])
  let records
  try {
    records = await ctx.get('sessionQuery')?.listSessions(signal) ?? live()
  } catch (error) {
    signal.throwIfAborted()
    if (catalog) {
      throw error
    }
    records = live()
  }
  const workspaces = catalog && workspaceMembership(ctx, isLocalPath)
  const seen = new Set()
  const sessions = []
  const limit = catalog ? CATALOG_PAGE_SIZE : MAX_CANDIDATES
  const sorted = records.map(record => ({ record, position: [record.header.createdAt, record.header.id] }))
    .sort((a, b) => comparePosition(a.position, b.position))
  let remaining = budget
  let last
  for (const { record: { header, formatStatus }, position } of sorted) {
    signal.throwIfAborted()
    const { id, cwd } = header
    if (formatStatus === 'migration-required' || header.origin === 'subagent' || !isLocalPath(cwd)
      || !isStableId(id) || seen.has(id) || (catalog?.only && !catalog.only.has(id))
      || (catalog?.after && comparePosition(position, catalog.after) <= 0)) {
      continue
    }
    seen.add(id)
    const title = titleOf(ctx, header)
    const workspace = workspaces?.get(id)
    const workspaceTitle = workspace?.title || basename(cwd)
    if (catalog?.terms.length) {
      const fields = [id, title, workspaceTitle, workspace?.path, cwd].map(text => text?.toLowerCase())
      if (!catalog.terms.every(term => fields.some(text => text?.includes(term)))) {
        continue
      }
    }
    const row = { sessionId: id, title: displayLabel(title), workspace: displayLabel(workspaceTitle) }
    if (catalog) {
      row.workspaceId = workspace?.id
      row.workspacePath = workspace?.path ?? cwd
    }
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1
    if (remaining < 0 || sessions.length === limit) {
      if (catalog && !last) {
        return undefined
      }
      return { sessions, ...(catalog && { nextCursor: Buffer.from(JSON.stringify(last)).toString('base64url') }) }
    }
    sessions.push(row)
    last = position
  }
  return { sessions }
}

export function createTakeoverHandler(ctx, isLocalPath) {
  const namespace = ctx.fiber?.entry?.options.id
  if (namespace === undefined) {
    return undefined
  }
  const generation = randomUUID()
  const revisionOf = descriptor => `${generation}:${descriptor.revision}`
  return async (change, signal, request) => {
    const catalog = request === undefined ? undefined : parseCatalog(request)
    if (request !== undefined && (!catalog || change !== null)) {
      return { error: 'invalidConfig' }
    }
    const settings = ctx.get('settings')
    const describe = () => settings?.describe().find(row => row.ns === namespace)
    const original = describe()
    if (original === undefined) {
      return { error: 'hostUnavailable' }
    }
    if (change !== null) {
      const config = change?.config
      if (!hasFields(change, ['revision', 'config']) || typeof change.revision !== 'string'
        || !hasFields(config, CONFIG_FIELDS) || typeof config.enabled !== 'boolean'
        || typeof config.confirmStop !== 'boolean' || (config.sessionIds !== null
          && (!Array.isArray(config.sessionIds) || !config.sessionIds.every(isStableId)
            || new Set(config.sessionIds).size !== config.sessionIds.length))
        || Buffer.byteLength(JSON.stringify(config)) > MAX_CONFIG_BYTES) {
        return { error: 'invalidConfig' }
      }
      if (change.revision !== revisionOf(original)) {
        return { error: 'conflict' }
      }
      signal.throwIfAborted()
      try {
        const previous = configOf(original)
        const ops = CONFIG_FIELDS.filter(key => JSON.stringify(config[key]) !== JSON.stringify(previous[key])).map(key => {
          if (key === 'sessionIds' && config.sessionIds === null && original.base?.sessionIds == null) {
            return { op: 'unset', path: [key] }
          }
          return { op: 'set', path: [key], value: config[key] }
        })
        if (ops.length > 0) {
          await settings.mutate(namespace, ops, original.revision)
        }
      } catch (error) {
        return { error: error?.code === 'SETTINGS_CONFLICT' ? 'conflict' : 'saveFailed' }
      }
    }
    const current = describe()
    if (current === undefined) {
      return { error: 'hostUnavailable' }
    }
    const config = configOf(current)
    const budget = Math.min(MAX_CANDIDATE_BYTES,
      MAX_CONFIG_BYTES - (catalog ? MAX_CURSOR_BYTES : 0) - Buffer.byteLength(JSON.stringify(config)))
    if (budget < 0) {
      return { error: 'invalidConfig' }
    }
    const page = await candidates(ctx, isLocalPath, signal, budget, catalog)
    return page
      ? { snapshot: { revision: revisionOf(current), config, ...page } }
      : { error: 'invalidConfig' }
  }
}
