import assert from 'node:assert/strict'
import { isAbsolute, resolve } from 'node:path'
import test from 'node:test'
import { createTakeoverHandler } from '../takeover.js'

const directory = resolve('project')
const namespace = 'askhuman-dsh'

function fixture() {
  const calls = []
  const descriptor = { ns: namespace, revision: 0, value: { enabled: true, sessionIds: ['first'], confirmStop: false } }
  const records = [
    { header: { id: 'first', cwd: directory, createdAt: 1 } },
    { header: { id: 'other', cwd: directory, createdAt: 2 } },
    { header: { id: 'delegated', cwd: directory, origin: 'subagent', createdAt: 3 } },
    { header: { id: 'bad-path', cwd: 'relative', createdAt: 4 } },
  ]
  const services = {
    settings: {
      describe: () => [descriptor],
      mutate: async (ns, ops, revision) => {
        calls.push({ ns, ops, revision })
        for (const op of ops) {
          const [key] = op.path
          if (op.op === 'unset') {
            delete descriptor.value[key]
          } else {
            descriptor.value[key] = op.value
          }
        }
        descriptor.revision++
      },
    },
    sessionQuery: { listSessions: async () => records },
    sessionProjectionCache: { cachedSnapshot: header => ({ values: { title: `Title ${header.id}` } }) },
  }
  const ctx = { get: key => services[key], fiber: { entry: { options: { id: namespace } } } }
  const handler = createTakeoverHandler(ctx, isAbsolute)
  return { change: (change, catalog) => handler(change, new AbortController().signal, catalog), calls, services }
}

test('desktop reads unfiltered candidate sessions and writes only changed takeover settings', async () => {
  const { change, calls } = fixture()
  const { snapshot } = await change(null)
  assert.deepEqual(snapshot.sessions, [
    { sessionId: 'other', title: 'Title other', workspace: 'project' },
    { sessionId: 'first', title: 'Title first', workspace: 'project' },
  ])
  const updated = await change({ revision: snapshot.revision, config: { ...snapshot.config, enabled: false } })
  assert.deepEqual(calls, [{ ns: namespace, revision: 0, ops: [{ op: 'set', path: ['enabled'], value: false }] }])
  assert.deepEqual(updated.snapshot.config.sessionIds, ['first'])
  assert.deepEqual(await change({ revision: snapshot.revision, config: snapshot.config }), { error: 'conflict' })
  assert.equal(calls.length, 1)

  const all = await change({ revision: updated.snapshot.revision, config: { ...updated.snapshot.config, sessionIds: null } })
  assert.deepEqual(calls[1].ops, [{ op: 'unset', path: ['sessionIds'] }])
  assert.equal(all.snapshot.config.sessionIds, null)
  const empty = await change({ revision: all.snapshot.revision, config: { ...all.snapshot.config, sessionIds: [] } })
  assert.deepEqual(empty.snapshot.config.sessionIds, [])
})

test('desktop writes reject a foreign revision, invalid session IDs and concurrent Host edits', async () => {
  const { change, calls, services } = fixture()
  const { snapshot } = await change(null)
  const foreign = await fixture().change(null)
  assert.deepEqual(await change({ revision: foreign.snapshot.revision, config: snapshot.config }), { error: 'conflict' })
  assert.deepEqual(await change({ revision: snapshot.revision, config: { ...snapshot.config, sessionIds: ['ok', 'bad id'] } }),
    { error: 'invalidConfig' })
  assert.equal(calls.length, 0)

  services.settings.mutate = async () => { throw Object.assign(new Error('stale revision'), { code: 'SETTINGS_CONFLICT' }) }
  assert.deepEqual(await change({ revision: snapshot.revision, config: { ...snapshot.config, confirmStop: true } }),
    { error: 'conflict' })
})

test('the workspace catalog pages past the legacy cap and searches metadata and titles on the Host', async () => {
  const { change, services, calls } = fixture()
  const alpha = resolve('alpha', 'project')
  const beta = resolve('beta', 'project')
  const records = Array.from({ length: 174 }, (_, i) => ({ header: {
    id: `session-${i}`, cwd: i % 2 ? alpha : beta, createdAt: Math.floor(i / 3),
  } }))
  services.sessionQuery.listSessions = async () => records
  services.workspaceRegistry = { list: () => [
    { id: 'ws-alpha', title: 'Design', path: alpha, sessionIds: records.filter(r => r.header.cwd === alpha).map(r => r.header.id) },
    { id: 'ws-beta', title: 'Design', path: beta, sessionIds: records.filter(r => r.header.cwd === beta).map(r => r.header.id) },
  ] }
  const { snapshot: legacy } = await change(null)
  assert.equal(legacy.sessions.length, 128)
  assert.equal(Object.hasOwn(legacy, 'nextCursor'), false)
  assert.equal(legacy.sessions.some(row => 'workspaceId' in row), false)
  assert.equal(legacy.sessions.some(row => row.sessionId === 'session-0'), false)

  const seen = []
  let cursor
  do {
    const { snapshot } = await change(null, { query: 'DESIGN', cursor })
    assert.ok(snapshot.sessions.length <= 40)
    seen.push(...snapshot.sessions)
    cursor = snapshot.nextCursor
  } while (cursor && seen.length <= records.length)
  assert.equal(seen.length, records.length)
  assert.equal(new Set(seen.map(row => row.sessionId)).size, records.length)
  assert.deepEqual(new Set(seen.map(row => row.workspaceId)), new Set(['ws-alpha', 'ws-beta']))

  const { snapshot: old } = await change(null, { query: 'Title session-0 beta' })
  assert.deepEqual(old.sessions, [{ sessionId: 'session-0', title: 'Title session-0',
    workspace: 'Design', workspaceId: 'ws-beta', workspacePath: beta }])
  const { snapshot: selected } = await change(null, { query: 'alpha', sessionIds: ['session-1', 'session-0'] })
  assert.deepEqual(selected.sessions.map(row => row.sessionId), ['session-1'])
  assert.deepEqual((await change(null, { query: '', sessionIds: [] })).snapshot.sessions, [])
  assert.deepEqual(await change(null, { query: '', cursor: 'bad-cursor' }), { error: 'invalidConfig' })
  assert.deepEqual(await change({ revision: old.revision, config: old.config }, { query: '' }), { error: 'invalidConfig' })
  assert.equal(calls.length, 0)
})
