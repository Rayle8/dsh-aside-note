/**
 * Host-side store contract: the operations the browser route exposes.
 *
 * A fake storage domain stands in for `ctx.storageDomain`, so these tests
 * exercise the exact read-modify-write and migration logic without touching a
 * real profile or file.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { createStore, StoreError } from '../host/store.js'
import { LOCATION_PATH, REVEAL_PATH, registerStoreRoutes, revealCommand, resolveStoreFile, STORE_PATH } from '../host/store-route.js'
import { createSpec, sessionSchema, workspaceSchema } from '../host/store-spec.js'
import { fakeCtx, fakeDomain } from './fake-store.mjs'

function fakeServer() {
  const routes = new Map()
  return {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    route(path) {
      return routes.get(path)
    },
  }
}

function response() {
  return {
    status: 0,
    body: undefined,
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.body = JSON.parse(payload)
    },
  }
}

function request(method, headers = {}, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers: { host: '127.0.0.1:53272', ...headers },
    async *[Symbol.asyncIterator]() {
      yield* chunks
    },
  }
}

async function storeWith(domain) {
  return createStore(fakeCtx(domain))
}

test('empty snapshot reports empty and a stable revision', async () => {
  const store = await storeWith(fakeDomain())
  const snapshot = await store.snapshot()
  assert.equal(snapshot.empty, true)
  assert.equal(snapshot.rev, 0)
  assert.deepEqual(snapshot.data.sessions, {})
  assert.deepEqual(snapshot.data.prefs, { version: 1 })
})

test('list.patch creates, orders and deletes notes', async () => {
  const store = await storeWith(fakeDomain())
  const a = { id: 'a', text: 'A', done: false, createdAt: 1, updatedAt: 1 }
  const b = { id: 'b', text: 'B', done: false, createdAt: 2, updatedAt: 2 }

  let result = await store.apply({ op: 'list.patch', kind: 'session', listKey: 's1', order: ['a'], upserts: [a] })
  assert.equal(result.record.items.length, 1)
  assert.equal(result.rev, 1)

  result = await store.apply({ op: 'list.patch', kind: 'session', listKey: 's1', order: ['b', 'a'], upserts: [b] })
  assert.deepEqual(result.record.items.map(item => item.id), ['b', 'a'])

  result = await store.apply({ op: 'list.patch', kind: 'session', listKey: 's1', order: ['b'], deletes: ['a'] })
  assert.deepEqual(result.record.items.map(item => item.id), ['b'])

  const snapshot = await store.snapshot()
  assert.equal(snapshot.data.sessions.s1.items.length, 1)
  assert.equal(snapshot.empty, false)
})

test('STORE-023 宿主合并另一标签页新增的条目', async () => {
  const store = await storeWith(fakeDomain())
  const a = { id: 'a', text: 'A', done: false, createdAt: 1, updatedAt: 1 }
  const b = { id: 'b', text: 'B', done: false, createdAt: 2, updatedAt: 2 }
  const c = { id: 'c', text: 'C', done: false, createdAt: 3, updatedAt: 3 }

  await store.apply({ op: 'list.patch', kind: 'workspace', listKey: 'w1', order: ['a'], upserts: [a] })
  // Tab 2 still sees only [a] and adds b.
  await store.apply({ op: 'list.patch', kind: 'workspace', listKey: 'w1', order: ['b', 'a'], upserts: [b] })
  // Tab 1 writes a stale order [a] plus c; b must survive.
  const result = await store.apply({ op: 'list.patch', kind: 'workspace', listKey: 'w1', order: ['c', 'a'], upserts: [c] })
  assert.deepEqual(result.record.items.map(item => item.id), ['c', 'a', 'b'])
})

test('list.ensure folds member sessions in exactly once', async () => {
  const store = await storeWith(fakeDomain())
  const note = { id: 'n1', text: 'from s1', done: false, createdAt: 1, updatedAt: 1 }
  await store.apply({ op: 'list.patch', kind: 'session', listKey: 's1', order: ['n1'], upserts: [note] })

  let result = await store.apply({ op: 'list.ensure', workspaceId: 'w1', sessionIds: ['s1'] })
  assert.deepEqual(result.record.items.map(item => item.id), ['n1'])
  assert.deepEqual(result.record.seededSessionIds, ['s1'])

  // Deleting the workspace note must not resurrect it on the next ensure.
  await store.apply({ op: 'list.patch', kind: 'workspace', listKey: 'w1', order: [], deletes: ['n1'] })
  result = await store.apply({ op: 'list.ensure', workspaceId: 'w1', sessionIds: ['s1'] })
  assert.deepEqual(result.record.items, [])
  assert.equal(result.rev, 3)
})

test('STORE-026 宿主模式转发标记持久化', async () => {
  const store = await storeWith(fakeDomain())
  await store.apply({ op: 'forward.set', listKey: 'ws:w1', itemId: 'n1', on: true })
  let snapshot = await store.snapshot()
  assert.deepEqual(snapshot.data.forwarded['ws:w1'], { n1: true })

  await store.apply({ op: 'forward.set', listKey: 'ws:w1', itemId: 'n1', on: false })
  snapshot = await store.snapshot()
  assert.equal(snapshot.data.forwarded['ws:w1'], undefined)
})

test('STORE-026 宿主模式偏好持久化', async () => {
  const store = await storeWith(fakeDomain())
  await store.apply({ op: 'prefs.set', patch: { scopeMode: 'session', forwardPrefix: '请处理' } })
  let snapshot = await store.snapshot()
  assert.equal(snapshot.data.prefs.scopeMode, 'session')
  assert.equal(snapshot.data.prefs.forwardPrefix, '请处理')

  await store.apply({ op: 'prefs.set', patch: { forwardPrefix: null, sendShortcut: 'ctrl-enter' } })
  snapshot = await store.snapshot()
  assert.equal(snapshot.data.prefs.forwardPrefix, undefined)
  assert.equal(snapshot.data.prefs.sendShortcut, 'ctrl-enter')
})

test('migrate is two-phase and idempotent', async () => {
  const store = await storeWith(fakeDomain())
  const snapshot = {
    sessions: { s1: { updatedAt: 1, items: [{ id: 'n1', text: 'old', done: false, createdAt: 1, updatedAt: 1 }] } },
    workspaces: { w1: { updatedAt: 2, items: [], seededSessionIds: ['s1'] } },
    forwarded: { 'ws:w1': { n1: true } },
    prefs: { scopeMode: 'workspace', forwardPrefix: '前缀' },
  }
  const first = await store.apply({ op: 'migrate', snapshot, source: 'localStorage' })
  assert.equal(first.migrated, 3)
  const data = (await store.snapshot()).data
  assert.equal(data.sessions.s1.items[0].text, 'old')
  assert.equal(data.workspaces.w1.seededSessionIds[0], 's1')
  assert.equal(data.prefs.migration.complete, true)
  assert.equal(data.prefs.forwardPrefix, '前缀')

  const second = await store.apply({ op: 'migrate', snapshot, source: 'localStorage' })
  assert.equal(second.alreadyComplete, true)
  assert.equal(second.migrated, 0)
})

test('STORE-024 迁移中断后重启补完且不重复', async () => {
  const domain = fakeDomain()
  const store = await storeWith(domain)
  await store.apply({ op: 'migrate', snapshot: { sessions: {}, prefs: {} }, source: 'localStorage' })
  // Simulate a crash after the marker was written but before the records were.
  await domain.global.set({ version: 1, migration: { complete: false, at: 1, source: 'localStorage' } })

  const result = await store.apply({
    op: 'migrate',
    snapshot: { sessions: { s9: { updatedAt: 1, items: [] } }, prefs: {} },
    source: 'localStorage',
  })
  assert.equal(result.migrated, 1)
  const data = (await store.snapshot()).data
  assert.equal(data.prefs.migration.complete, true)
  assert.ok(data.sessions.s9)
})

test('STORE-025 宿主文件打不开时报告存储错误', async () => {
  const noStorage = createStore({ get: () => undefined })
  await assert.rejects(noStorage.snapshot(), error => error instanceof StoreError && error.code === 'STORE_UNAVAILABLE' && error.status === 503)

  const broken = createStore(fakeCtx(undefined))
  await assert.rejects(broken.snapshot(), error => error instanceof StoreError && error.code === 'STORE_OPEN_FAILED')
})

test('the spec is valid and rejects malformed records', () => {
  const spec = createSpec()
  assert.equal(spec.name, 'aside_note')
  assert.equal(spec.version, 1)
  assert.equal(spec.layout, 'single')
  assert.deepEqual(Object.keys(spec.tables).sort(), ['forwarded', 'sessions', 'workspaces'])
  assert.equal(sessionSchema.safeParse({ updatedAt: 1, items: [{ id: 'a', text: '', done: false, createdAt: 1, updatedAt: 1 }] }).success, false)
  assert.equal(workspaceSchema.safeParse({ updatedAt: 1, items: [], seededSessionIds: [] }).success, true)
})

test('store routes enforce method, origin, content type and JSON body', async () => {
  const server = fakeServer()
  const store = await storeWith(fakeDomain())
  const dispose = registerStoreRoutes(server, { ctx: { get: () => undefined }, store })
  const route = server.route(STORE_PATH)
  assert.equal(route.kind, 'exact')

  let res = response()
  await route.handler(request('GET'), res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.empty, true)

  res = response()
  await route.handler(request('GET', { 'sec-fetch-site': 'cross-site' }), res)
  assert.equal(res.status, 403)

  res = response()
  await route.handler(request('PUT'), res)
  assert.equal(res.status, 405)

  res = response()
  await route.handler(request('POST', { 'content-type': 'text/plain' }, {}), res)
  assert.equal(res.status, 400)

  res = response()
  await route.handler(request('POST', { 'content-type': 'application/json' }, { op: 'list.patch', kind: 'session', listKey: 's1', order: [], upserts: [] }), res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)

  res = response()
  await route.handler(request('POST', { 'content-type': 'application/json' }, { op: 'nope' }), res)
  assert.equal(res.status, 400)
  assert.equal(res.body.code, 'STORE_BAD_REQUEST')

  if (typeof dispose === 'function') dispose()
})

test('store routes honor the shared browser-session check when available', async () => {
  const server = fakeServer()
  const store = await storeWith(fakeDomain())
  const ctx = {
    get(name) {
      if (name === 'connection') return { requestRejection: () => 401 }
      return undefined
    },
  }
  registerStoreRoutes(server, { ctx, store })
  const res = response()
  await server.route(STORE_PATH).handler(request('GET'), res)
  assert.equal(res.status, 403)
})

function connectionCtx(connection) {
  return {
    get(name) {
      return name === 'connection' ? connection : undefined
    },
  }
}

async function storeStatus(connection, headers = {}) {
  const server = fakeServer()
  const store = await storeWith(fakeDomain())
  registerStoreRoutes(server, { ctx: connectionCtx(connection), store })
  const res = response()
  await server.route(STORE_PATH).handler(request('GET', headers), res)
  return res
}

test('store routes honor DSH 0.3+ connection.admit rejections', async () => {
  for (const rejection of [401, 403, 503]) {
    const res = await storeStatus({ admit: () => ({ rejection }) })
    assert.equal(res.status, 403, `a ${rejection} rejection must surface as 403`)
    assert.equal(res.body.code, 'STORE_FORBIDDEN')
  }
})

test('store routes admit a DSH 0.3+ session with a peer', async () => {
  const res = await storeStatus({ admit: () => ({ peer: { id: 'browser' } }) })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
})

test('store routes refuse malformed connection.admit outcomes', async () => {
  for (const outcome of [{ peer: undefined }, { peer: null }, {}, null, undefined]) {
    const res = await storeStatus({ admit: () => outcome })
    assert.equal(res.status, 403, `outcome ${JSON.stringify(outcome)} must not admit a request`)
    assert.equal(res.body.code, 'STORE_FORBIDDEN')
  }
})

test('store routes fail closed when connection.admit throws', async () => {
  const throwingAdmit = () => {
    throw new Error('admit unavailable')
  }

  let res = await storeStatus({ admit: throwingAdmit })
  assert.equal(res.status, 403, 'a throwing admit refuses even when Origin and Sec-Fetch-Site are absent')
  assert.equal(res.body.code, 'STORE_FORBIDDEN')

  res = await storeStatus({
    admit: throwingAdmit,
    requestRejection: () => undefined,
  })
  assert.equal(res.status, 403, 'a throwing admit refuses even when requestRejection would allow')

  res = await storeStatus(
    { admit: throwingAdmit },
    { origin: 'http://127.0.0.1:53272', 'sec-fetch-site': 'same-origin' },
  )
  assert.equal(res.status, 403, 'a throwing admit refuses even for same-origin headers')

  res = await storeStatus({ admit: throwingAdmit }, { 'sec-fetch-site': 'cross-site' })
  assert.equal(res.status, 403, 'a throwing admit refuses cross-site requests too')

  res = await storeStatus({
    admit: throwingAdmit,
    requestRejection: () => {
      throw new Error('legacy check unavailable')
    },
  })
  assert.equal(res.status, 403, 'a throwing admit refuses even when the legacy check also throws')
})

test('store routes fall back to requestRejection and sameOrigin when connection.admit is absent', async () => {
  let res = await storeStatus({ requestRejection: () => undefined })
  assert.equal(res.status, 200, 'without admit, an allowing requestRejection admits the request')

  res = await storeStatus({ requestRejection: () => 401 })
  assert.equal(res.status, 403, 'without admit, a denying requestRejection refuses the request')

  res = await storeStatus({
    requestRejection: () => {
      throw new Error('legacy check unavailable')
    },
  })
  assert.equal(res.status, 200, 'a throwing requestRejection falls back to sameOrigin')

  res = await storeStatus(
    {
      requestRejection: () => {
        throw new Error('legacy check unavailable')
      },
    },
    { origin: 'http://127.0.0.1:53272', 'sec-fetch-site': 'same-origin' },
  )
  assert.equal(res.status, 200, 'a same-origin request still passes the Origin fence')

  res = await storeStatus({}, { 'sec-fetch-site': 'cross-site' })
  assert.equal(res.status, 403, 'without any connection check, cross-site is refused')

  res = await storeStatus({}, { origin: 'http://evil.example' })
  assert.equal(res.status, 403, 'without any connection check, a foreign Origin is refused')
})

test('connection.admit takes precedence over requestRejection', async () => {
  let res = await storeStatus({
    admit: () => ({ rejection: 401 }),
    requestRejection: () => undefined,
  })
  assert.equal(res.status, 403, 'an admit rejection wins even when requestRejection allows')

  res = await storeStatus({
    admit: () => ({ peer: { id: 'browser' } }),
    requestRejection: () => 403,
  })
  assert.equal(res.status, 200, 'an admitted session wins even when requestRejection denies')
})

const missingInjectAdmit = () => {
  throw new Error('cannot get property "connection.authentication" without inject')
}

async function endpointStatuses(connection, peer) {
  const server = fakeServer()
  const store = await storeWith(fakeDomain())
  registerStoreRoutes(server, { ctx: connectionCtx(connection), store })
  const requests = [
    [STORE_PATH, 'GET'],
    [LOCATION_PATH, 'GET'],
    [REVEAL_PATH, 'POST'],
  ]
  const statuses = []
  for (const [pathName, method] of requests) {
    const res = response()
    await server.route(pathName).handler(request(method), res, peer)
    statuses.push(res)
  }
  return statuses
}

test('store routes honor the WebServer admission peer without calling connection.admit', async () => {
  for (const peer of [{}, { id: 'browser', signal: { aborted: false } }]) {
    const [storeRes, locationRes, revealRes] = await endpointStatuses({ admit: missingInjectAdmit }, peer)
    assert.equal(storeRes.status, 200, `STORE_PATH must admit peer ${JSON.stringify(peer)}`)
    assert.equal(storeRes.body.ok, true)
    assert.equal(locationRes.status, 200, `LOCATION_PATH must admit peer ${JSON.stringify(peer)}`)
    assert.equal(locationRes.body.ok, true)
    assert.notEqual(revealRes.status, 403, `REVEAL_PATH must not forbid peer ${JSON.stringify(peer)}`)
  }
})

test('store routes refuse a missing, malformed or aborted WebServer admission peer', async () => {
  for (const peer of [{ signal: { aborted: true } }, null, false, 'bad']) {
    const statuses = await endpointStatuses({ admit: missingInjectAdmit }, peer)
    for (const res of statuses) {
      assert.equal(res.status, 403, `peer ${JSON.stringify(peer)} must be refused`)
      assert.equal(res.body.code, 'STORE_FORBIDDEN')
    }
  }
})

test('store routes fail closed without a WebServer peer when connection.admit throws', async () => {
  const statuses = await endpointStatuses({ admit: missingInjectAdmit }, undefined)
  for (const res of statuses) {
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'STORE_FORBIDDEN')
  }
})

test('STORE-027 宿主模式 400 条仍可新增', async () => {
  const store = await storeWith(fakeDomain())
  const notes = Array.from({ length: 400 }, (_, index) => ({
    id: `n${index}`,
    text: `条目 ${index}`,
    done: false,
    createdAt: index,
    updatedAt: index,
  }))
  const first = await store.apply({
    op: 'list.patch',
    kind: 'session',
    listKey: 'big',
    order: notes.map(note => note.id),
    upserts: notes,
  })
  assert.equal(first.record.items.length, 400)

  const extra = { id: 'n400', text: '第 401 条', done: false, createdAt: 400, updatedAt: 400 }
  const second = await store.apply({
    op: 'list.patch',
    kind: 'session',
    listKey: 'big',
    order: [...notes.map(note => note.id), extra.id],
    upserts: [extra],
  })
  assert.equal(second.record.items.length, 401)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.data.sessions.big.items.length, 401)
})

test('STORE-028 存储文件路径可查看', async () => {
  const root = '/tmp/aside-note-location-test'
  const backend = { root }
  const ctx = {
    get(name) {
      if (name === 'storage') return { backend: { names: () => ['json'], get: () => backend } }
      if (name === 'storageDomain') return { config: { routes: { aside_note: 'json' } } }
      return undefined
    },
  }
  const file = path.join(root, 'aside_note.json')
  assert.deepEqual(resolveStoreFile(ctx), { path: file, backend: 'json' })

  const server = fakeServer()
  registerStoreRoutes(server, { ctx, store: {} })
  const location = response()
  await server.route(LOCATION_PATH).handler(request('GET'), location)
  assert.equal(location.status, 200)
  assert.equal(location.body.path, file)
  assert.equal(location.body.exists, false)
  assert.equal(location.body.backend, 'json')

  assert.deepEqual(revealCommand(file, 'darwin', true), { command: 'open', args: ['-R', file] })
  assert.deepEqual(revealCommand(file, 'win32', true), { command: 'explorer.exe', args: [`/select,${file}`] })
  assert.deepEqual(revealCommand(file, 'linux', false), { command: 'xdg-open', args: [root] })

  // A backend without a file path is reported, never guessed.
  const emptyServer = fakeServer()
  registerStoreRoutes(emptyServer, { ctx: { get: () => undefined }, store: {} })
  const missing = response()
  await emptyServer.route(REVEAL_PATH).handler(request('POST'), missing)
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'STORE_PATH_UNAVAILABLE')
})
