'use strict'

// Dev-only diagnostic walkthrough:
//   node examples/hook-order-table.js
//
// Two business groups are registered as independent plugins under their own
// prefixes. The hook-order diagnostic plugin (lib/hook-order-table.js) is the
// outer, development-only surface that emits one deterministic row per reachable
// hook segment, in the exact order the request runners execute them.

const Fastify = require('..')
const hookOrderDiagnostic = require('../lib/hook-order-table')

function createBusinessGroup (groupName) {
  return async function businessGroup (app) {
    const auth = async function auth (request, reply) {
      if (request.headers.authorization !== 'Bearer good-token') {
        reply.code(401).send({ error: 'unauthorized', group: groupName })
      }
    }

    const tenantFilter = async function tenantFilter (request) {
      request.tenantId = request.headers['x-tenant-id'] || 'default-tenant'
    }

    const rateLimit = async function rateLimit () {
      // The example only shows ordering; a real limiter would reject here.
    }

    const accessLog = async function accessLog () {
      // Response finalization hook; it still runs for a short-circuited 401.
    }

    const sharedHandler = async function sharedHandler () {
      return { group: groupName, shared: true }
    }

    app.addHook('onResponse', accessLog)
    app.addHook('onRequest', auth)
    app.addHook('onRequest', tenantFilter)
    app.addHook('onRequest', rateLimit)

    app.get('/items', async function listItems (request) {
      return { group: groupName, tenant: request.tenantId, items: [1, 2, 3] }
    })
    app.get('/shared-a', sharedHandler)
    app.get('/shared-b', sharedHandler)
  }
}

async function main () {
  const app = Fastify({ logger: false })

  // The diagnostic plugin is active by default outside production; pass
  // { enabled: false } or run with NODE_ENV=production to switch it off.
  await app.register(hookOrderDiagnostic, { enabled: true })
  await app.register(createBusinessGroup('orders'), { prefix: '/orders' })
  await app.register(createBusinessGroup('users'), { prefix: '/users' })

  await app.ready()

  const tableResponse = await app.inject({ method: 'GET', url: '/__diagnostics/hook-order' })
  console.log('=== hook order table (TSV, fixed row shape) ===')
  console.log(tableResponse.body.trimEnd())

  const badRequest = await app.inject({
    method: 'GET',
    url: '/orders/items',
    headers: { authorization: 'Bearer bad-token' }
  })
  console.log('\n=== bad token request ===')
  console.log('status:', badRequest.statusCode, 'body:', badRequest.body)

  await new Promise((resolve) => setTimeout(resolve, 20))

  const traceResponse = await app.inject({
    method: 'GET',
    url: '/__diagnostics/hook-order?trace=last'
  })
  console.log('\n=== table with last-run state (ran / skipped) ===')
  console.log(traceResponse.body.trimEnd())

  const jsonResponse = await app.inject({
    method: 'GET',
    url: '/__diagnostics/hook-order?format=json'
  })
  const payload = JSON.parse(jsonResponse.body)
  const ordersReport = payload.reports.find((report) => report.key === 'GET /orders/items')
  console.log('\n=== short-circuit accounting for GET /orders/items ===')
  console.log('short-circuit at:', ordersReport.shortCircuit)
  console.log('segments not run:', ordersReport.unrunCount, ordersReport.unrun.map((row) => row.hook))
  console.log('finalization ran:', ordersReport.finalizationRan)

  const goodRequest = await app.inject({
    method: 'GET',
    url: '/orders/items',
    headers: { authorization: 'Bearer good-token', 'x-tenant-id': 'tenant-7' }
  })
  console.log('\n=== valid token request ===')
  console.log('status:', goodRequest.statusCode, 'body:', goodRequest.body)

  await app.close()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
