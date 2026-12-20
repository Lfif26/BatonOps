import { createServer } from 'node:http'
import { failedPlugins, warning } from './health.mjs'
import { matches, route, sign, validPort, validSession, validToken } from './protocol.mjs'

export const name = 'orchestrator-dsh-bridge'
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const currency = value => typeof value === 'string' && /^[A-Z]{3,8}$/u.test(value)
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value > 0 &&
  !Number.isNaN(new Date(value).valueOf())

function costResult(rows, id) {
  const row = Array.isArray(rows) && rows.length === 1 && rows[0]
  if (!row || row.id !== id || typeof row.found !== 'boolean') return { health: 'invalid_response', cost: null }
  if (!row.found) return { health: 'no_record', cost: null }
  const cny = amount(row.costCny)
  if (!cny && !amount(row.cost)) return { health: 'invalid_response', cost: null }
  return { health: 'ok', cost: { sessionId: id, source: 'dsh-cost-meter',
    amount: cny ? row.costCny : row.cost, currency: cny ? 'CNY' : 'USD' } }
}

// state.balance is account-wide. Keep only the fields the dashboard needs, never
// the rest of the upstream state (config, account labels, credentials, messages).
export function balanceResult(state) {
  const balance = state?.balance
  if (!balance || typeof balance !== 'object' || balance.status !== 'ok') return null
  if (!timestamp(balance.fetchedAt) || !Number.isFinite(balance.totalBalance) || !currency(balance.currency)) return null
  return { amount: balance.totalBalance, currency: balance.currency,
    fetchedAt: balance.fetchedAt, source: 'dsh-cost-meter' }
}

export function createInspector(ctx, timeoutMs = 2000) {
  // A hung provider cannot create an unbounded queue. A reloaded provider gets a fresh slot.
  const active = new WeakMap()
  const balances = new WeakMap()
  async function read(meter, id) {
    let job = active.get(meter)
    if (job && job.id !== id) return { health: 'busy', cost: null }
    if (!job) {
      const promise = Promise.resolve().then(() => meter.getSessionListCosts({ sessionIds: [id], period: 'total' }))
        .then(rows => costResult(rows, id)).catch(() => ({ health: 'read_failed', cost: null }))
        .finally(() => active.delete(meter))
      job = { id, promise }
      active.set(meter, job)
    }
    let timer
    try {
      return await Promise.race([job.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve({ health: 'timeout', cost: null }), timeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }

  async function readBalance(meter) {
    let job = balances.get(meter)
    if (!job) {
      // getLocalState is the immediate public snapshot method on dsh-cost-meter 1.9.77.
      // Older versions only expose getState(), which may wait for network work; bound it
      // with the same timeout and never fall through after a present method fails.
      const method = typeof meter.getLocalState === 'function' ? 'getLocalState' : 'getState'
      const promise = Promise.resolve().then(() => meter[method]()).then(balanceResult).catch(() => null)
        .finally(() => { if (balances.get(meter) === job) balances.delete(meter) })
      job = { promise }
      balances.set(meter, job)
    }
    let timer
    try {
      return await Promise.race([job.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }

  return async function inspect({ sessionId, includeBalance = true } = {}) {
    if (sessionId !== undefined && !validSession(sessionId)) throw new Error('Invalid session ID')
    let plugins = { observed: false, warnings: [] }
    try { plugins = failedPlugins(ctx) } catch { /* loader diagnostics are optional */ }
    let result = { health: 'missing_service', cost: null }
    let balance = null
    let supported = false
    let supportsBalance = false
    try {
      const meter = ctx.get('costMeter')
      if (meter) {
        supported = typeof meter.getSessionListCosts === 'function'
        supportsBalance = includeBalance && (typeof meter.getLocalState === 'function' || typeof meter.getState === 'function')
        const cost = supported
          ? sessionId === undefined ? Promise.resolve({ health: 'ok', cost: null }) : read(meter, sessionId)
          : Promise.resolve({ health: 'unsupported_method', cost: null })
        const account = supportsBalance ? readBalance(meter) : Promise.resolve(null)
        ;[result, balance] = await Promise.all([cost, account])
      }
    } catch { result = { health: 'service_unavailable', cost: null }; balance = null }
    if (result.health === 'read_failed') plugins.warnings.push(warning('dsh-cost-meter', 'read_failed'))
    return { version: 1, observedAt: new Date().toISOString(),
      capabilities: { sessionCost: supported, balance: supportsBalance, pluginHealth: plugins.observed },
      ...result, balance, warnings: plugins.warnings }
  }
}

export async function apply(ctx) {
  const inspect = createInspector(ctx)
  ctx.provide('orchestratorBridgeV1', { inspect: (query = {}) =>
    inspect({sessionId:query.sessionId, includeBalance:query.includeBalance === true}) })
  const rawPort = process.env.ORCHESTRATOR_DSH_BRIDGE_PORT
  const token = process.env.ORCHESTRATOR_DSH_BRIDGE_TOKEN
  if (!rawPort && !token) return
  const port = Number(rawPort)
  if (!validToken(token) || !validPort(port)) return
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const nonce = req.headers['x-bridge-nonce']
    if (req.method !== 'GET' || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/u.test(nonce) ||
        !matches(req.headers['x-bridge-mac'], sign(token, 'request', nonce, req.url))) {
      res.writeHead(403).end()
      return
    }
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname !== route) { res.writeHead(404).end(); return }
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const body = JSON.stringify(await inspect({ sessionId, includeBalance:url.searchParams.get('include') === 'balance' }))
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Bridge-Mac': sign(token, 'response', nonce, body) }).end(body)
    } catch { res.writeHead(400).end() }
  })
  // Keep the host and in-process service usable when the optional transport cannot bind.
  server.on('error', () => {})
  await new Promise(resolve => {
    server.once('error', resolve)
    server.listen(port, '127.0.0.1', resolve)
  })
  if (server.listening) {
    server.unref()
    ctx.effect(() => () => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    }))
  }
}
