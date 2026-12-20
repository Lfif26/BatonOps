import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { matches, route, sign, validPort, validSession, validToken } from './protocol.mjs'
import { bootWarnings, packageName, warning } from './health.mjs'

export type BridgeConnection = { port: number; token: string }
export type BridgeWarning = { plugin: string; code: 'plugin_failed' | 'read_failed'; message: string }
export type BridgeHealth = 'ok' | 'no_record' | 'missing_service' | 'unsupported_method' |
  'service_unavailable' | 'timeout' | 'busy' | 'invalid_response' | 'read_failed'
export type BridgeBalance = {
  amount: number
  currency: string
  fetchedAt: number
  source: 'dsh-cost-meter'
}
export type BridgeSnapshot = {
  version: 1
  observedAt: string
  capabilities: { sessionCost: boolean; balance: boolean; pluginHealth: boolean }
  health: BridgeHealth
  cost: null | { sessionId: string; amount: number; currency: 'CNY' | 'USD'; source: 'dsh-cost-meter' }
  balance: null | BridgeBalance
  warnings: BridgeWarning[]
}

export const bridgePluginUrl = new URL('./host.mjs', import.meta.url).href

/** Can be used after DSH aborts startup and its live health endpoint goes away. */
export function inspectBridgeBootFailure(stderr: string): BridgeWarning[] {
  return bootWarnings(stderr)
}

/** Allocates a per-launch identity. The caller owns the overlay file and DSH child. */
export async function createBridgeLaunch() {
  const probe = createServer()
  const port = await new Promise<number>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(error => {
        if (error || !address || typeof address === 'string') reject(new Error('无法分配桥接端口'))
        else resolve(address.port)
      })
    })
  }).catch(() => { throw new Error('无法分配桥接端口') })
  const token = randomBytes(32).toString('base64url')
  return {
    overlay: JSON.stringify([{ insert: [{ id: 'orchestrator-dsh-bridge-v1', name: bridgePluginUrl }] }]) + '\n',
    env: { ORCHESTRATOR_DSH_BRIDGE_PORT: String(port), ORCHESTRATOR_DSH_BRIDGE_TOKEN: token },
    connection: { port, token },
  }
}

const healthStates = new Set<BridgeHealth>(['ok', 'no_record', 'missing_service', 'unsupported_method',
  'service_unavailable', 'timeout', 'busy', 'invalid_response', 'read_failed'])
const balanceCurrency = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Z]{3,8}$/u.test(value)
const balanceTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 &&
  !Number.isNaN(new Date(value).valueOf())

// A malformed balance only loses the balance capability; the session cost stays readable.
function decodeBalance(value: unknown): BridgeBalance | null {
  const balance = value as Record<string, unknown> | null
  if (!balance || typeof balance !== 'object' || balance.source !== 'dsh-cost-meter' ||
      typeof balance.amount !== 'number' || !Number.isFinite(balance.amount) || !balanceCurrency(balance.currency) ||
      !balanceTime(balance.fetchedAt)) return null
  return { amount: balance.amount, currency: balance.currency,
    fetchedAt: balance.fetchedAt, source: 'dsh-cost-meter' }
}

function decode(body: string, sessionId?: string): BridgeSnapshot {
  const { version, observedAt, capabilities, health, cost, balance: rawBalance, warnings } = JSON.parse(body)
  if (version !== 1 || typeof observedAt !== 'string' || new Date(observedAt).toISOString() !== observedAt ||
      typeof capabilities?.sessionCost !== 'boolean' || typeof capabilities?.balance !== 'boolean' ||
      typeof capabilities?.pluginHealth !== 'boolean' ||
      !healthStates.has(health) || !Array.isArray(warnings)) throw Error()
  if (cost !== null && (!sessionId || cost.sessionId !== sessionId || health !== 'ok' ||
      !Number.isFinite(cost.amount) || cost.amount < 0 || !['CNY','USD'].includes(cost.currency) ||
      cost.source !== 'dsh-cost-meter')) throw Error()
  return { version, observedAt, health, capabilities: {
    sessionCost: capabilities.sessionCost, balance: capabilities.balance, pluginHealth: capabilities.pluginHealth,
  }, cost: cost && { sessionId: cost.sessionId, amount: cost.amount, currency: cost.currency, source: cost.source },
  balance: capabilities.balance === true ? decodeBalance(rawBalance) : null,
  warnings: warnings.map(({ plugin, code }) => {
    if (!packageName(plugin) || !['plugin_failed','read_failed'].includes(code)) throw Error()
    return warning(plugin, code)
  }) }
}

/** Reads only this launch's IPv4 loopback endpoint, without proxy, redirects or credential logging. */
export async function inspectBridge(options: BridgeConnection & { sessionId?: string; timeoutMs?: number }): Promise<BridgeSnapshot> {
  const { port, token, sessionId, timeoutMs = 3500 } = options
  if (!validPort(port) || !validToken(token) || (sessionId !== undefined && !validSession(sessionId)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('无效的桥接读取参数')
  const query = new URLSearchParams({include:'balance'})
  if (sessionId !== undefined) query.set('sessionId',sessionId)
  const path = `${route}?${query}`
  const nonce = randomBytes(16).toString('hex')
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('DSH 费用桥未连接或未通过本次启动的身份校验'))
    const req = request({ hostname: '127.0.0.1', port, path, agent: false,
      headers: { 'X-Bridge-Nonce': nonce, 'X-Bridge-Mac': sign(token, 'request', nonce, path) } }, res => {
      if (res.statusCode !== 200) { res.destroy(); fail(); return }
      const chunks: Buffer[] = []
      let bytes = 0
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 128 * 1024) { res.destroy(); fail(); return }
        chunks.push(chunk)
      })
      res.once('error', fail)
      res.once('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        try {
          if (!matches(res.headers['x-bridge-mac'], sign(token, 'response', nonce, body))) throw Error()
          resolve(decode(body, sessionId))
        } catch { fail() }
      })
    })
    const timer = setTimeout(() => { req.destroy(); fail() }, timeoutMs)
    req.once('error', fail)
    req.once('close', () => clearTimeout(timer))
    req.end()
  })
}
