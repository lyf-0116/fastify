'use strict'

const { kRouteRecords, kRoutePrefix } = require('./symbols')

// The row shape is a published contract: downstream tooling parses the TSV
// line by line, so the default columns and header must stay stable.
const TABLE_COLUMNS = ['method', 'path', 'position', 'phase', 'slot', 'hook', 'origin']
const TABLE_HEADER = TABLE_COLUMNS.join('\t')
const TRACE_COLUMNS = TABLE_COLUMNS.concat(['run_state'])
const TRACE_HEADER = TRACE_COLUMNS.join('\t')

// Order mirrors the real request pipeline: inbound hooks run in array order,
// then the route handler, then reply finalization hooks. onError belongs to
// the error path and is listed last.
const CHAIN_STEPS = [
  { phase: 'onRequest', lane: 'request' },
  { phase: 'preParsing', lane: 'request' },
  { phase: 'preValidation', lane: 'request' },
  { phase: 'preHandler', lane: 'request' },
  { phase: 'handler', lane: 'handler' },
  { phase: 'preSerialization', lane: 'reply' },
  { phase: 'onSend', lane: 'reply' },
  { phase: 'onResponse', lane: 'reply' },
  { phase: 'onError', lane: 'error' }
]

function getRouteRecords (app) {
  if (app && typeof app[kRouteRecords] === 'function') {
    const records = app[kRouteRecords]()
    return Array.isArray(records) ? records : []
  }
  return []
}

function recordMethods (record) {
  return Array.isArray(record.method) ? record.method : [record.method]
}

function displayHookName (fn, phase, slot) {
  if (typeof fn !== 'function') {
    return fn === null || fn === undefined ? '' : String(fn)
  }
  let name = fn.name || ''
  if (name.startsWith('bound ')) {
    name = name.slice('bound '.length)
  }
  if (name && name !== 'anonymous') {
    return name
  }
  // Anonymous hooks get a deterministic id so repeated rebuilds never rename
  // them based on map iteration or object key order.
  return `anonymous:${phase}#${slot}`
}

function routeOrigin (context, record) {
  const prefix = context && context.server ? context.server[kRoutePrefix] : undefined
  if (typeof prefix === 'string' && prefix.length > 0) {
    return prefix
  }
  const optionPrefix = record && record.opts ? record.opts.prefix : undefined
  return typeof optionPrefix === 'string' ? optionPrefix : ''
}

// Describe the resolved chain of one route context. The arrays on the context
// are the exact arrays the request runners iterate, so the table order built
// here is the execution order.
function describeRouteChain ({ method, path, record, context }) {
  const origin = routeOrigin(context, record)
  const segments = []
  let position = 0

  for (const step of CHAIN_STEPS) {
    if (step.phase === 'handler') {
      const fn = context ? context.handler : null
      if (typeof fn === 'function') {
        position += 1
        segments.push({
          position,
          phase: step.phase,
          lane: step.lane,
          slot: 1,
          fn,
          hook: displayHookName(fn, step.phase, 1)
        })
      }
      continue
    }

    const hooks = context ? context[step.phase] : null
    if (Array.isArray(hooks)) {
      hooks.forEach((fn, index) => {
        position += 1
        segments.push({
          position,
          phase: step.phase,
          lane: step.lane,
          slot: index + 1,
          fn,
          hook: displayHookName(fn, step.phase, index + 1)
        })
      })
    }
  }

  return { method, path, origin, segments }
}

function createHookOrderTable (app) {
  const records = getRouteRecords(app)
  const routes = []
  const seenKeys = new Set()

  for (const record of records) {
    for (const rawMethod of recordMethods(record)) {
      const method = String(rawMethod || 'GET').toUpperCase()
      const path = record.path || record.pattern || ''
      const key = `${method} ${path}`
      // The router already stores one record per declared route; this guard
      // keeps the table free of duplicate rows if a caller merges sources.
      if (seenKeys.has(key)) {
        continue
      }
      seenKeys.add(key)

      const context = record.store || null
      const described = describeRouteChain({ method, path, record, context })
      const rows = described.segments.map((segment) => ({
        id: `${key}#${segment.position}`,
        method,
        path,
        position: segment.position,
        phase: segment.phase,
        lane: segment.lane,
        slot: segment.slot,
        hook: segment.hook,
        origin: described.origin
      }))

      routes.push({ key, method, path, origin: described.origin, rows })
    }
  }

  // Deterministic ordering independent of plugin registration traversal, prefix
  // strings or Map/Set iteration order.
  routes.sort((a, b) => {
    if (a.path !== b.path) {
      return a.path < b.path ? -1 : 1
    }
    if (a.method !== b.method) {
      return a.method < b.method ? -1 : 1
    }
    return 0
  })

  return {
    schema: 'fastify-hook-order-table/v1',
    columns: TABLE_COLUMNS.slice(),
    header: TABLE_HEADER,
    routeCount: routes.length,
    rowCount: routes.reduce((total, route) => total + route.rows.length, 0),
    routes
  }
}

function tsvCell (value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function tableRowCells (row) {
  return [row.method, row.path, row.position, row.phase, row.slot, row.hook, row.origin]
}

function renderHookOrderTableTsv (table, options = {}) {
  const includeRunState = options.includeRunState === true
  const runStates = options.runStates instanceof Map ? options.runStates : null
  const lines = [includeRunState ? TRACE_HEADER : (table.header || TABLE_HEADER)]

  for (const route of table.routes) {
    for (const row of route.rows) {
      const cells = tableRowCells(row)
      if (includeRunState) {
        cells.push(runStates && runStates.has(row.id) ? runStates.get(row.id) : 'registered')
      }
      lines.push(cells.map(tsvCell).join('\t'))
    }
  }

  return `${lines.join('\n')}\n`
}

function renderHookOrderTableJson (table) {
  return JSON.stringify(table, null, 2)
}

function elapsedMs (started) {
  return Number(process.hrtime.bigint() - started) / 1e6
}

function createHookOrderTracer (options = {}) {
  const maxTraces = Number.isInteger(options.maxTraces) ? options.maxTraces : 200
  const traces = new Map()
  const lastByRoute = new Map()
  let installed = false

  function ensureTrace (meta, request) {
    const requestId = request && request.id ? String(request.id) : 'unknown'
    let trace = traces.get(requestId)
    if (trace === undefined) {
      trace = { requestId, routeKey: meta.routeKey, startedAt: new Date().toISOString(), calls: [] }
      traces.set(requestId, trace)
      if (traces.size > maxTraces) {
        const oldestRequestId = traces.keys().next().value
        traces.delete(oldestRequestId)
      }
    }
    lastByRoute.set(meta.routeKey, trace)
    return trace
  }

  function finishCall (call, outcome, started, error) {
    call.outcome = outcome
    call.durationMs = Math.round(elapsedMs(started) * 1000) / 1000
    if (error !== undefined && error !== null) {
      call.error = error && error.message ? error.message : String(error)
    }
  }

  function startCall (meta, request) {
    const trace = ensureTrace(meta, request)
    const call = {
      position: meta.position,
      phase: meta.phase,
      slot: meta.slot,
      hook: meta.hook,
      outcome: 'started',
      durationMs: 0
    }
    trace.calls.push(call)
    return { call, started: process.hrtime.bigint() }
  }

  function wrapSegment (fn, meta) {
    const wrapped = function tracedHook (...args) {
      const request = args[0]
      const { call, started } = startCall(meta, request)
      let result
      try {
        result = fn.apply(this, args)
      } catch (error) {
        finishCall(call, 'threw', started, error)
        throw error
      }

      if (result && typeof result.then === 'function') {
        return result.then(
          (value) => {
            finishCall(call, 'fulfilled', started)
            return value
          },
          (error) => {
            finishCall(call, 'rejected', started, error)
            throw error
          }
        )
      }

      finishCall(call, 'returned', started)
      return result
    }
    Object.defineProperty(wrapped, 'name', { value: meta.hook, configurable: true })
    return wrapped
  }

  function install (app) {
    if (installed) {
      return tracer
    }
    installed = true

    const records = getRouteRecords(app)
    const instrumentedContexts = new WeakSet()

    for (const record of records) {
      const context = record.store
      if (!context || instrumentedContexts.has(context)) {
        continue
      }
      instrumentedContexts.add(context)

      const method = String(recordMethods(record)[0] || 'GET').toUpperCase()
      const path = record.path || record.pattern || ''
      const routeKey = `${method} ${path}`
      const described = describeRouteChain({ method, path, record, context })

      for (const segment of described.segments) {
        const meta = {
          routeKey,
          position: segment.position,
          phase: segment.phase,
          slot: segment.slot,
          hook: segment.hook
        }
        if (segment.phase === 'handler') {
          if (typeof context.handler === 'function' && context.handler === segment.fn) {
            context.handler = wrapSegment(segment.fn, meta)
          }
          continue
        }

        const hooks = context[segment.phase]
        if (Array.isArray(hooks) && hooks[segment.slot - 1] === segment.fn) {
          hooks[segment.slot - 1] = wrapSegment(segment.fn, meta)
        }
      }
    }

    return tracer
  }

  function getTrace (requestId) {
    return traces.get(String(requestId)) || null
  }

  function getLastTrace (routeKey) {
    return lastByRoute.get(routeKey) || null
  }

  function snapshot () {
    return {
      traces: Array.from(traces.values()).map((trace) => ({
        requestId: trace.requestId,
        routeKey: trace.routeKey,
        startedAt: trace.startedAt,
        calls: trace.calls.slice()
      })),
      lastByRoute: Object.fromEntries(lastByRoute)
    }
  }

  const tracer = { install, getTrace, getLastTrace, snapshot }
  return tracer
}

// Compare the static chain with the segments actually invoked in one trace.
// A hook that never entered the runner has no call record, which is how a
// short-circuit stays visible instead of being reported as executed.
function summarizeRoute (route, trace) {
  const calledPositions = new Set((trace && Array.isArray(trace.calls) ? trace.calls : []).map((call) => call.position))
  const rows = route.rows.map((row) => ({ ...row, ran: calledPositions.has(row.position) }))
  const inboundRows = rows.filter((row) => row.lane === 'request' || row.lane === 'handler')

  let shortCircuit = null
  for (let index = 0; index < inboundRows.length; index += 1) {
    if (!inboundRows[index].ran) {
      const previous = inboundRows[index - 1]
      if (previous && previous.ran) {
        shortCircuit = { position: previous.position, phase: previous.phase, hook: previous.hook }
      }
      break
    }
  }

  return {
    key: route.key,
    method: route.method,
    path: route.path,
    requestId: trace ? trace.requestId : null,
    rows,
    executedCount: rows.filter((row) => row.ran).length,
    unrunCount: rows.filter((row) => !row.ran).length,
    unrun: rows
      .filter((row) => !row.ran)
      .map((row) => ({ position: row.position, phase: row.phase, hook: row.hook, lane: row.lane })),
    shortCircuit,
    finalizationRan: rows
      .filter((row) => (row.lane === 'reply' || row.lane === 'error') && row.ran)
      .map((row) => row.hook)
  }
}

function buildLatestReports (table, tracer) {
  return table.routes.map((route) => summarizeRoute(route, tracer.getLastTrace(route.key)))
}

function resolveDiagnosticEnabled (options = {}) {
  if (typeof options.enabled === 'boolean') {
    return options.enabled
  }
  if (process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC === '0') {
    return false
  }
  if (process.env.FASTIFY_HOOK_ORDER_DIAGNOSTIC === '1') {
    return true
  }
  // The diagnostic surface exists only in development and test environments;
  // production installs no route and no instrumentation.
  return process.env.NODE_ENV !== 'production'
}

async function hookOrderDiagnosticPlugin (app, options = {}) {
  if (!resolveDiagnosticEnabled(options)) {
    if (app.log && typeof app.log.debug === 'function') {
      app.log.debug('hook-order diagnostic plugin disabled: production environment')
    }
    return
  }

  const routePath = typeof options.routePath === 'string' && options.routePath.length > 0
    ? options.routePath
    : '/__diagnostics/hook-order'
  const tracingEnabled = options.trace !== false
  const tracer = tracingEnabled ? createHookOrderTracer(options.tracerOptions || {}) : null
  const state = { table: null, tracer }

  app.get(routePath, async function hookOrderTableRoute (request, reply) {
    if (state.table === null) {
      state.table = createHookOrderTable(app)
    }

    if (request.query && request.query.format === 'json') {
      const payload = { table: state.table }
      if (tracer !== null) {
        payload.traces = tracer.snapshot()
        payload.reports = buildLatestReports(state.table, tracer)
      }
      reply.type('application/json; charset=utf-8')
      return reply.send(payload)
    }

    const wantsTrace = request.query &&
      (request.query.trace === 'last' || request.query.trace === '1' || request.query.trace === 'true')
    if (wantsTrace && tracer !== null) {
      const reports = buildLatestReports(state.table, tracer)
      const runStates = new Map()
      for (const report of reports) {
        for (const row of report.rows) {
          if (report.requestId === null) {
            runStates.set(row.id, 'registered')
          } else {
            runStates.set(row.id, row.ran ? 'ran' : 'skipped')
          }
        }
      }
      reply.type('text/tab-separated-values; charset=utf-8')
      return reply.send(renderHookOrderTableTsv(state.table, { includeRunState: true, runStates }))
    }

    reply.type('text/tab-separated-values; charset=utf-8')
    return reply.send(renderHookOrderTableTsv(state.table))
  })

  app.addHook('onReady', async function hookOrderDiagnosticReady () {
    state.table = createHookOrderTable(app)
    if (tracer !== null) {
      tracer.install(app)
    }
  })
}

hookOrderDiagnosticPlugin.TABLE_HEADER = TABLE_HEADER
hookOrderDiagnosticPlugin.TRACE_HEADER = TRACE_HEADER
hookOrderDiagnosticPlugin.TABLE_COLUMNS = TABLE_COLUMNS
hookOrderDiagnosticPlugin.createHookOrderTable = createHookOrderTable
hookOrderDiagnosticPlugin.renderHookOrderTableTsv = renderHookOrderTableTsv
hookOrderDiagnosticPlugin.renderHookOrderTableJson = renderHookOrderTableJson
hookOrderDiagnosticPlugin.createHookOrderTracer = createHookOrderTracer
hookOrderDiagnosticPlugin.summarizeRoute = summarizeRoute
hookOrderDiagnosticPlugin.buildLatestReports = buildLatestReports
hookOrderDiagnosticPlugin.resolveDiagnosticEnabled = resolveDiagnosticEnabled

module.exports = hookOrderDiagnosticPlugin
