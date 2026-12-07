'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('..')
const diagnostic = require('../lib/hook-order-table')

const {
  TABLE_HEADER,
  createHookOrderTable,
  renderHookOrderTableTsv,
  createHookOrderTracer,
  summarizeRoute
} = diagnostic

const FLUSH_MS = 20

async function flush (ms = FLUSH_MS) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function parseTsv (text) {
  const lines = text.trim().split('\n')
  const header = lines[0].split('\t')
  const rows = lines.slice(1).map((line) => line.split('\t'))
  return { header, rows }
}

function chainSignature (table, key) {
  const route = table.routes.find((candidate) => candidate.key === key)
  assert.ok(route, `missing route ${key}`)
  return route.rows.map((row) => [row.position, row.phase, row.hook])
}

// One business group: three cross-cutting onRequest hooks (auth, tenant
// filtering, rate limiting), its own list route and two routes that share the
// same handler function. `reversed` registers tenant before auth to prove the
// table projects the real chain instead of a hardcoded role order.
function createGroupPlugin (groupName, options = {}) {
  const { calls = [], reversed = false } = options

  return async function businessGroup (app) {
    const auth = async function auth (request, reply) {
      calls.push(`${groupName}:auth`)
      if (request.headers.authorization !== 'Bearer good-token') {
        reply.code(401).send({ error: 'unauthorized', group: groupName })
      }
    }

    const tenantFilter = async function tenantFilter (request) {
      calls.push(`${groupName}:tenant`)
      request.tenantId = request.headers['x-tenant-id'] || 'default-tenant'
    }

    const rateLimit = async function rateLimit () {
      calls.push(`${groupName}:rate`)
    }

    const accessLog = async function accessLog () {
      calls.push(`${groupName}:onResponse`)
    }

    const sharedHandler = async function sharedHandler () {
      calls.push(`${groupName}:sharedHandler`)
      return { group: groupName, shared: true }
    }

    const listItems = async function listItems (request) {
      calls.push(`${groupName}:handler`)
      return { group: groupName, tenant: request.tenantId, items: [1, 2] }
    }

    app.addHook('onResponse', accessLog)
    const requestHooks = reversed
      ? [tenantFilter, auth, rateLimit]
      : [auth, tenantFilter, rateLimit]
    for (const hook of requestHooks) {
      app.addHook('onRequest', hook)
    }

    app.get('/items', listItems)
    app.get('/shared-a', sharedHandler)
    app.get('/shared-b', sharedHandler)
  }
}

async function buildScenario (options = {}) {
  const { withDiagnostic = true, diagnosticOptions = {}, groups } = options
  const calls = []
  const app = Fastify({ exposeHeadRoutes: false, logger: false })
  if (withDiagnostic) {
    await app.register(diagnostic, { enabled: true, trace: false, ...diagnosticOptions })
  }
  const groupSpecs = groups || [
    { name: 'orders', prefix: '/orders' },
    { name: 'users', prefix: '/users' }
  ]
  for (const spec of groupSpecs) {
    await app.register(createGroupPlugin(spec.name, { calls, reversed: spec.reversed }), {
      prefix: spec.prefix
    })
  }
  await app.ready()
  return { app, calls }
}

test('table order matches the real execution order and reports role positions', async (t) => {
  const { app, calls } = await buildScenario()
  t.after(() => app.close())

  const table = createHookOrderTable(app)

  assert.equal(table.schema, 'fastify-hook-order-table/v1')
  assert.deepEqual(table.columns, TABLE_HEADER.split('\t'))

  const ordersChain = chainSignature(table, 'GET /orders/items')
  assert.deepEqual(ordersChain, [
    [1, 'onRequest', 'auth'],
    [2, 'onRequest', 'tenantFilter'],
    [3, 'onRequest', 'rateLimit'],
    [4, 'handler', 'listItems'],
    [5, 'onResponse', 'accessLog']
  ])

  const ordersRoute = table.routes.find((route) => route.key === 'GET /orders/items')
  assert.equal(ordersRoute.origin, '/orders')
  assert.deepEqual(ordersRoute.rows.map((row) => row.slot), [1, 2, 3, 1, 1])

  const usersChain = chainSignature(table, 'GET /users/items')
  assert.deepEqual(usersChain.map((entry) => entry[2]), [
    'auth', 'tenantFilter', 'rateLimit', 'listItems', 'accessLog'
  ])

  const response = await app.inject({
    method: 'GET',
    url: '/orders/items',
    headers: { authorization: 'Bearer good-token', 'x-tenant-id': 'tenant-42' }
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(JSON.parse(response.body), {
    group: 'orders',
    tenant: 'tenant-42',
    items: [1, 2]
  })
  await flush()

  // The request log order is exactly the table order for the reached chain.
  assert.deepEqual(calls, [
    'orders:auth',
    'orders:tenant',
    'orders:rate',
    'orders:handler',
    'orders:onResponse'
  ])

  // Downstream row parsing: the published TSV keeps the fixed field shape.
  const tsv = renderHookOrderTableTsv(table)
  const parsed = parseTsv(tsv)
  assert.equal(parsed.header.join('\t'), TABLE_HEADER)
  assert.ok(parsed.rows.every((row) => row.length === TABLE_HEADER.split('\t').length))
  const ordersRows = parsed.rows.filter((row) => row[1] === '/orders/items')
  assert.deepEqual(ordersRows.map((row) => [row[2], row[3], row[5]]), [
    ['1', 'onRequest', 'auth'],
    ['2', 'onRequest', 'tenantFilter'],
    ['3', 'onRequest', 'rateLimit'],
    ['4', 'handler', 'listItems'],
    ['5', 'onResponse', 'accessLog']
  ])
})

test('short-circuit 401 leaves the later segments unrun and the report stays truthful', async (t) => {
  const calls = []
  const app = Fastify({ exposeHeadRoutes: false, logger: false })
  await app.register(createGroupPlugin('orders', { calls }), { prefix: '/orders' })
  await app.ready()
  t.after(() => app.close())

  const table = createHookOrderTable(app)
  const tracer = createHookOrderTracer()
  tracer.install(app)

  const response = await app.inject({
    method: 'GET',
    url: '/orders/items',
    headers: { authorization: 'Bearer wrong-token' }
  })
  assert.equal(response.statusCode, 401)
  assert.equal(JSON.parse(response.body).error, 'unauthorized')
  await flush()

  // Only the auth hook and the response finalization entered; tenant, rate
  // limit and the handler never ran.
  assert.deepEqual(calls, ['orders:auth', 'orders:onResponse'])

  const trace = tracer.getLastTrace('GET /orders/items')
  assert.ok(trace)
  assert.deepEqual(trace.calls.map((call) => call.position), [1, 5])

  const report = summarizeRoute(table.routes.find((route) => route.key === 'GET /orders/items'), trace)
  assert.equal(report.shortCircuit.position, 1)
  assert.equal(report.shortCircuit.hook, 'auth')
  assert.equal(report.unrunCount, 3)
  assert.deepEqual(report.unrun.map((entry) => entry.hook), [
    'tenantFilter',
    'rateLimit',
    'listItems'
  ])
  assert.deepEqual(report.finalizationRan, ['accessLog'])
  assert.deepEqual(
    report.rows.filter((row) => row.ran).map((row) => row.hook),
    ['auth', 'accessLog']
  )

  // The readiness table still describes the full registered chain with stable
  // positions; it never rewrites later rows as executed.
  const staticRoute = table.routes.find((route) => route.key === 'GET /orders/items')
  assert.equal(staticRoute.rows.length, 5)
  assert.deepEqual(staticRoute.rows.map((row) => row.position), [1, 2, 3, 4, 5])
})

test('reversed registration order is projected faithfully and moves the short-circuit point', async (t) => {
  const calls = []
  const app = Fastify({ exposeHeadRoutes: false, logger: false })
  await app.register(createGroupPlugin('rev', { calls, reversed: true }), { prefix: '/rev' })
  await app.ready()
  t.after(() => app.close())

  const table = createHookOrderTable(app)
  assert.deepEqual(chainSignature(table, 'GET /rev/items').slice(0, 3), [
    [1, 'onRequest', 'tenantFilter'],
    [2, 'onRequest', 'auth'],
    [3, 'onRequest', 'rateLimit']
  ])

  const tracer = createHookOrderTracer()
  tracer.install(app)

  const bad = await app.inject({
    method: 'GET',
    url: '/rev/items',
    headers: { authorization: 'Bearer wrong' }
  })
  assert.equal(bad.statusCode, 401)
  await flush()
  assert.deepEqual(calls, ['rev:tenant', 'rev:auth', 'rev:onResponse'])

  const report = summarizeRoute(table.routes.find((route) => route.key === 'GET /rev/items'), tracer.getLastTrace('GET /rev/items'))
  assert.equal(report.shortCircuit.position, 2)
  assert.equal(report.shortCircuit.hook, 'auth')
  assert.equal(report.unrunCount, 2)
  assert.deepEqual(report.unrun.map((entry) => entry.hook), ['rateLimit', 'listItems'])

  const good = await app.inject({
    method: 'GET',
    url: '/rev/items',
    headers: { authorization: 'Bearer good-token' }
  })
  assert.equal(good.statusCode, 200)
  await flush()
  assert.deepEqual(calls.slice(3), [
    'rev:tenant',
    'rev:auth',
    'rev:rate',
    'rev:handler',
    'rev:onResponse'
  ])
})

test('no route or row is duplicated and shared-handler routes have identical chains', async (t) => {
  const { app } = await buildScenario()
  t.after(() => app.close())
  const table = createHookOrderTable(app)

  const keys = table.routes.map((route) => route.key)
  assert.equal(new Set(keys).size, keys.length)

  for (const route of table.routes) {
    const ids = route.rows.map((row) => row.id)
    assert.equal(new Set(ids).size, ids.length, `duplicate rows for ${route.key}`)
  }

  assert.ok(keys.includes('GET /orders/items'))
  assert.ok(keys.includes('GET /orders/shared-a'))
  assert.ok(keys.includes('GET /orders/shared-b'))
  assert.ok(keys.includes('GET /users/items'))
  assert.ok(keys.includes('GET /users/shared-a'))
  assert.ok(keys.includes('GET /users/shared-b'))
  assert.ok(keys.includes('GET /__diagnostics/hook-order'))
  assert.equal(keys.length, 7)

  const chainA = chainSignature(table, 'GET /orders/shared-a')
  const chainB = chainSignature(table, 'GET /orders/shared-b')
  assert.deepEqual(chainA, chainB)
  assert.deepEqual(chainA.map((entry) => entry[2]), [
    'auth', 'tenantFilter', 'rateLimit', 'sharedHandler', 'accessLog'
  ])

  // Rebuilding the table repeatedly must not accumulate rows or change order.
  const second = createHookOrderTable(app)
  const third = createHookOrderTable(app)
  assert.deepEqual(second.routes, table.routes)
  assert.deepEqual(third.routes, table.routes)
  assert.equal(second.rowCount, table.rowCount)
})

test('order stays stable across prefix remounts and after module hot reload', async (t) => {
  async function buildMount (prefix) {
    const calls = []
    const app = Fastify({ exposeHeadRoutes: false, logger: false })
    await app.register(createGroupPlugin('group', { calls }), { prefix })
    await app.ready()
    return { app, table: createHookOrderTable(app) }
  }

  const firstMount = await buildMount('/alpha')
  const secondMount = await buildMount('/beta')
  t.after(async () => {
    await firstMount.app.close()
    await secondMount.app.close()
  })

  const normalize = (table, key) => chainSignature(table, key).map((entry) => entry.slice(1))
  assert.deepEqual(
    normalize(firstMount.table, 'GET /alpha/items'),
    normalize(secondMount.table, 'GET /beta/items')
  )
  assert.deepEqual(
    normalize(firstMount.table, 'GET /alpha/shared-a'),
    normalize(firstMount.table, 'GET /alpha/shared-b')
  )
  assert.deepEqual(
    normalize(secondMount.table, 'GET /beta/shared-a'),
    normalize(secondMount.table, 'GET /beta/shared-b')
  )

  const rebuilt = createHookOrderTable(firstMount.app)
  assert.deepEqual(
    rebuilt.routes.map((route) => route.rows.map((row) => [row.position, row.phase, row.hook])),
    firstMount.table.routes.map((route) => route.rows.map((row) => [row.position, row.phase, row.hook]))
  )

  // Simulate a dev hot reload: drop the diagnostic module from the require
  // cache and re-require it, then rebuild against the same live instance.
  const modulePath = require.resolve('../lib/hook-order-table')
  delete require.cache[modulePath]
  const reloaded = require('../lib/hook-order-table')
  const reloadedTable = reloaded.createHookOrderTable(firstMount.app)
  assert.deepEqual(
    reloadedTable.routes.map((route) => route.rows.map((row) => [row.position, row.phase, row.hook])),
    firstMount.table.routes.map((route) => route.rows.map((row) => [row.position, row.phase, row.hook]))
  )
})

test('diagnostic endpoint serves the fixed TSV shape and a JSON model', async (t) => {
  const { app } = await buildScenario({ diagnosticOptions: { routePath: '/diag/hooks', trace: false } })
  t.after(() => app.close())

  const tsvResponse = await app.inject({ method: 'GET', url: '/diag/hooks' })
  assert.equal(tsvResponse.statusCode, 200)
  assert.match(tsvResponse.headers['content-type'], /text\/tab-separated-values/)
  const parsed = parseTsv(tsvResponse.body)
  assert.equal(parsed.header.join('\t'), TABLE_HEADER)
  assert.ok(parsed.rows.some((row) => row[1] === '/orders/items' && row[5] === 'auth'))
  assert.ok(parsed.rows.some((row) => row[1] === '/users/shared-b' && row[5] === 'sharedHandler'))

  const jsonResponse = await app.inject({ method: 'GET', url: '/diag/hooks?format=json' })
  assert.equal(jsonResponse.statusCode, 200)
  assert.match(jsonResponse.headers['content-type'], /application\/json/)
  const payload = JSON.parse(jsonResponse.body)
  assert.equal(payload.table.schema, 'fastify-hook-order-table/v1')
  assert.ok(payload.table.routes.some((route) => route.key === 'GET /orders/items'))
})

test('trace TSV view marks ran and skipped segments after a short circuit', async (t) => {
  const calls = []
  const app = Fastify({ exposeHeadRoutes: false, logger: false })
  await app.register(diagnostic, { enabled: true })
  await app.register(createGroupPlugin('orders', { calls }), { prefix: '/orders' })
  await app.ready()
  t.after(() => app.close())

  const bad = await app.inject({
    method: 'GET',
    url: '/orders/items',
    headers: { authorization: 'Bearer nope' }
  })
  assert.equal(bad.statusCode, 401)
  await flush()

  const view = await app.inject({ method: 'GET', url: '/__diagnostics/hook-order?trace=last' })
  assert.equal(view.statusCode, 200)
  const parsed = parseTsv(view.body)
  assert.equal(parsed.header.length, TABLE_HEADER.split('\t').length + 1)
  const orderRows = parsed.rows.filter((row) => row[1] === '/orders/items')
  assert.deepEqual(
    orderRows.map((row) => [row[5], row[7]]),
    [
      ['auth', 'ran'],
      ['tenantFilter', 'skipped'],
      ['rateLimit', 'skipped'],
      ['listItems', 'skipped'],
      ['accessLog', 'ran']
    ]
  )
})

test('diagnostic plugin stays dev-only and can be forced on explicitly', async (t) => {
  const previousNodeEnv = process.env.NODE_ENV
  const previousSwitch = process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC

  try {
    process.env.NODE_ENV = 'production'
    delete process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC

    const productionApp = Fastify({ exposeHeadRoutes: false, logger: false })
    await productionApp.register(diagnostic)
    await productionApp.ready()
    t.after(() => productionApp.close())
    const hidden = await productionApp.inject({ method: 'GET', url: '/__diagnostics/hook-order' })
    assert.equal(hidden.statusCode, 404)

    const forcedApp = Fastify({ exposeHeadRoutes: false, logger: false })
    await forcedApp.register(diagnostic, { enabled: true })
    await forcedApp.ready()
    t.after(() => forcedApp.close())
    const forced = await forcedApp.inject({ method: 'GET', url: '/__diagnostics/hook-order' })
    assert.equal(forced.statusCode, 200)
    assert.equal(parseTsv(forced.body).header.join('\t'), TABLE_HEADER)

    process.env.NODE_ENV = 'development'
    process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC = '0'
    const switchedOffApp = Fastify({ exposeHeadRoutes: false, logger: false })
    await switchedOffApp.register(diagnostic)
    await switchedOffApp.ready()
    t.after(() => switchedOffApp.close())
    const switchedOff = await switchedOffApp.inject({ method: 'GET', url: '/__diagnostics/hook-order' })
    assert.equal(switchedOff.statusCode, 404)
  } finally {
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = previousNodeEnv
    }
    if (previousSwitch === undefined) {
      delete process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC
    } else {
      process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC = previousSwitch
    }
  }
})
