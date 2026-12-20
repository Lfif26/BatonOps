import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createInspector } from './host.mjs'
import { bridgePluginUrl, createBridgeLaunch, inspectBridge, inspectBridgeBootFailure } from './index.ts'
import { sign } from './protocol.mjs'
import { bridgeEvents } from '../dsh/bridge.ts'

function context(meter?: unknown, entries: unknown[] = []) {
  return { get(name: string) { return name === 'costMeter' ? meter : { entries: () => entries } } }
}

const sessionCost = (id = 'test & 会话') => ({
  getSessionListCosts(query: unknown) {
    assert.deepEqual(query, { sessionIds: [id], period: 'total' })
    return [{ id, found: true, cost: 2 }]
  },
})

test('只查询 total，零、缺账、币种与不合法响应分别处理', async () => {
  let row: any
  const sessionId = 'test & 会话'
  const inspect = createInspector(context({ getSessionListCosts(query: unknown) {
    assert.deepEqual(query, { sessionIds: [sessionId], period: 'total' })
    return [row]
  } }))
  row = { id: sessionId, found: true, cost: 2, costCny: 14, ignored: 'private' }
  const first = await inspect({ sessionId })
  assert.deepEqual(first.cost, { sessionId, source: 'dsh-cost-meter', amount: 14, currency: 'CNY' })
  assert.equal(first.capabilities.balance, false)
  assert.equal(first.balance, null)
  row = { id: sessionId, found: true, cost: 0 }
  assert.equal((await inspect({ sessionId })).cost.amount, 0)
  assert.equal((await inspect({ sessionId })).cost.currency, 'USD')
  row = { id: sessionId, found: false, cost: 0 }
  assert.equal((await inspect({ sessionId })).health, 'no_record')
  assert.equal((await inspect({ sessionId })).cost, null)
  for (row of [{ id: 'other', found: true, cost: 1 }, { id: sessionId, found: true, cost: -1 }, {}]) {
    const result = await inspect({ sessionId })
    assert.equal(result.health, 'invalid_response')
    assert.deepEqual(result.warnings, [])
  }
})

test('账户余额只输出金额、币种、采集时间和来源，真实零有效', async () => {
  const sessionId = 'balance'
  const fetchedAt = 1760000000123
  let state: any
  const meter = {
    ...sessionCost(sessionId),
    async getLocalState() { return state },
  }
  const inspect = createInspector(context(meter))
  state = {
    balance: { status: 'ok', fetchedAt, totalBalance: 0, currency: 'CNY',
      grantedBalance: 0, toppedUpBalance: 0, message: 'private diagnostic', keySource: 'private' },
    config: { token: 'private-token', balance: { display: 'sidebar' } },
    account: { label: 'private account' },
  }
  const zero = await inspect({ sessionId })
  assert.deepEqual(zero.balance, { amount: 0, currency: 'CNY', fetchedAt, source: 'dsh-cost-meter' })
  assert.deepEqual(zero.cost, { sessionId, amount: 2, currency: 'USD', source: 'dsh-cost-meter' })
  assert.equal(zero.capabilities.balance, true)
  assert.equal(zero.health, 'ok')
  assert.doesNotMatch(JSON.stringify(zero), /private/)

  state = { balance: { status: 'ok', fetchedAt: fetchedAt + 1, totalBalance: 12.5, currency: 'USD',
    grantedBalance: 2.5, toppedUpBalance: 10 } }
  const nonzero = await inspect({ sessionId })
  assert.deepEqual(nonzero.balance, { amount: 12.5, currency: 'USD', fetchedAt: fetchedAt + 1, source: 'dsh-cost-meter' })
  state.balance.totalBalance = -1
  assert.equal((await inspect({sessionId})).balance.amount, -1)
  const legacy = await inspect({sessionId,includeBalance:false})
  assert.equal(legacy.capabilities.balance,false)
  assert.equal(legacy.balance,null)
  assert.deepEqual(legacy.cost,zero.cost)
})

test('余额缺失、状态异常或字段异常只降级余额，费用仍可读取', async () => {
  const sessionId = 'partial'
  const fetchedAt = 1760000000123
  let balance: any
  const meter = { ...sessionCost(sessionId), async getLocalState() { return { balance } } }
  const inspect = createInspector(context(meter))
  const cases: any[] = [
    { status: 'off', fetchedAt, totalBalance: 1, currency: 'CNY' },
    { status: 'error', fetchedAt, totalBalance: 1, currency: 'CNY' },
    { status: 'ok', fetchedAt: 0, totalBalance: 1, currency: 'CNY' },
    { status: 'ok', fetchedAt: -1, totalBalance: 1, currency: 'CNY' },
    { status: 'ok', fetchedAt: NaN, totalBalance: 1, currency: 'CNY' },
    { status: 'ok', fetchedAt: '1760000000123', totalBalance: 1, currency: 'CNY' },
    { status: 'ok', fetchedAt, totalBalance: NaN, currency: 'CNY' },
    { status: 'ok', fetchedAt, totalBalance: Infinity, currency: 'CNY' },
    { status: 'ok', fetchedAt, totalBalance: 1, currency: '' },
    { status: 'ok', fetchedAt, totalBalance: 1 },
    {},
    null,
  ]
  for (const value of cases) {
    balance = value
    const result = await inspect({ sessionId })
    assert.equal(result.balance, null)
    assert.deepEqual(result.cost, { sessionId, amount: 2, currency: 'USD', source: 'dsh-cost-meter' })
    assert.equal(result.health, 'ok')
    assert.equal(result.capabilities.balance, true)
  }
})

test('旧版仅暴露 getState 时按超时回退，缺方法时不调用', async () => {
  const sessionId = 'fallback'
  const fetchedAt = 1760000000123
  let calls = 0
  const fallback = createInspector(context({
    ...sessionCost(sessionId),
    async getState() {
      calls++
      return { balance: { status: 'ok', fetchedAt, totalBalance: 0, currency: 'CNY' } }
    },
  }))
  const result = await fallback({ sessionId })
  assert.equal(calls, 1)
  assert.deepEqual(result.balance, { amount: 0, currency: 'CNY', fetchedAt, source: 'dsh-cost-meter' })
  assert.equal(result.capabilities.balance, true)

  const missing = await createInspector(context(sessionCost(sessionId)))({ sessionId })
  assert.equal(missing.capabilities.balance, false)
  assert.equal(missing.balance, null)
  assert.deepEqual(missing.cost, { sessionId, amount: 2, currency: 'USD', source: 'dsh-cost-meter' })
})

test('余额超时或报错只降级余额，费用仍返回且不误用回退', async () => {
  const sessionId = 'slow'
  const fetchedAt = 1760000000123
  let mode: 'hang' | 'throw' = 'hang'
  let settle!: (value: unknown) => void
  let fallback = 0
  const meter = {
    ...sessionCost(sessionId),
    getLocalState() {
      if (mode === 'throw') throw Error('private balance failure')
      return new Promise(resolve => { settle = resolve })
    },
    async getState() { fallback++; return { balance: { status: 'ok', fetchedAt, totalBalance: 9, currency: 'CNY' } } },
  }
  const inspect = createInspector(context(meter), 15)
  let result = await inspect({ sessionId })
  assert.deepEqual(result.cost, { sessionId, amount: 2, currency: 'USD', source: 'dsh-cost-meter' })
  assert.equal(result.health, 'ok')
  assert.equal(result.balance, null)
  assert.equal(result.capabilities.balance, true)
  assert.equal(fallback, 0)
  assert.doesNotMatch(JSON.stringify(result), /private balance failure/)

  settle({ balance: { status: 'ok', fetchedAt, totalBalance: 3, currency: 'CNY' } })
  await new Promise(resolve => setImmediate(resolve))
  mode = 'throw'
  result = await inspect({ sessionId })
  assert.equal(result.balance, null)
  assert.equal(result.cost.amount, 2)
  assert.equal(fallback, 0)
})

test('缺服务、旧接口、等待依赖和关闭的插件不会触发故障提醒', async () => {
  const entries = [{ disabled: true, fiber: { state: 3 } }, { fiber: { state: 0 } }, {}]
  const missing = await createInspector(context(undefined, entries))()
  assert.deepEqual(missing.capabilities, { sessionCost: false, pluginHealth: true, balance: false })
  assert.equal(missing.health, 'missing_service')
  assert.equal(missing.balance, null)
  assert.deepEqual(missing.warnings, [])
  assert.equal((await createInspector(context({}))()).health, 'unsupported_method')
})

test('只输出实际失败的插件名和固定提示，错误详情不穿透', async () => {
  const entries = [{ options: { name: '@fixture/broken' }, fiber: { state: 3 } }]
  const read = createInspector(context({ getSessionListCosts() { throw Error('private diagnostic') } }, entries))
  const result = await read({ sessionId: 'example' })
  assert.equal(result.health, 'read_failed')
  assert.deepEqual(result.warnings.map((w: {plugin: string}) => w.plugin), ['@fixture/broken','dsh-cost-meter'])
  for (const w of result.warnings) assert.match(w.message, /更新或手动关闭/)
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/)
  assert.deepEqual(inspectBridgeBootFailure('unrelated Error: package-a'), [])
  assert.equal(inspectBridgeBootFailure('dsh: plugin(s) failed to load: foo; Cordis startup failed')[0].plugin, 'foo')
})

test('慢费用服务有界等待、合并并发、恢复后允许重新读取', async () => {
  let resolve!: (value: unknown) => void
  let calls = 0
  let pending = true
  const read = createInspector(context({ getSessionListCosts() {
    calls++
    return pending ? new Promise(r => { resolve = r }) : [{ id: 'x', found: false }]
  } }), 15)
  const result = await Promise.all([read({ sessionId: 'x' }), read({ sessionId: 'x' }), read({ sessionId: 'y' })])
  assert.deepEqual(result.map(r => r.health), ['timeout','timeout','busy'])
  assert.equal(calls, 1)
  assert.deepEqual(result[0].warnings, [])
  pending = false
  resolve([{ id: 'x', found: false }])
  await new Promise(r => setImmediate(r))
  assert.equal((await read({ sessionId: 'x' })).health, 'no_record')
})

test('临时启动参数不含明文令牌，客户端拒绝错误宿主和无效参数', async t => {
  const launch = await createBridgeLaunch()
  assert.equal(JSON.parse(launch.overlay)[0].insert[0].name, bridgePluginUrl)
  assert.equal(launch.overlay.includes(launch.connection.token), false)
  const server = createServer((req, res) => {
    assert.equal(Object.values(req.headers).includes(launch.connection.token), false)
    res.end('untrusted')
  })
  server.listen(launch.connection.port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(r => server.close(() => r())))
  await assert.rejects(inspectBridge(launch.connection), /身份校验/)
  await assert.rejects(inspectBridge({ ...launch.connection, sessionId: '' }), /无效/)
})

test('桥接响应只保留余额允许字段，异常余额不影响费用', async t => {
  const launch = await createBridgeLaunch()
  let payload: any
  const server = createServer((req, res) => {
    const nonce = String(req.headers['x-bridge-nonce'])
    const body = JSON.stringify(payload)
    res.writeHead(200, { 'Content-Type': 'application/json',
      'X-Bridge-Mac': sign(launch.connection.token, 'response', nonce, body) }).end(body)
  })
  server.listen(launch.connection.port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(r => server.close(() => r())))
  const observedAt = new Date().toISOString()
  const fetchedAt = 1760000000123
  const cost = { sessionId: 's', amount: 1.5, currency: 'USD', source: 'dsh-cost-meter' }
  const base = { version: 1, observedAt, capabilities: { sessionCost: true, balance: true, pluginHealth: true },
    health: 'ok', warnings: [] }

  payload = { ...base, cost, balance: { amount: 0, currency: 'CNY', fetchedAt, source: 'dsh-cost-meter',
    message: 'private message', config: { token: 'private token' }, account: { label: 'private account' } } }
  const result = await inspectBridge({ ...launch.connection, sessionId: 's' })
  assert.deepEqual(result.balance, { amount: 0, currency: 'CNY', fetchedAt, source: 'dsh-cost-meter' })
  assert.deepEqual(result.cost, cost)
  assert.doesNotMatch(JSON.stringify(result), /private/)

  payload = { ...base, cost, balance: { amount: '1', currency: 'CNY', fetchedAt, source: 'dsh-cost-meter' } }
  const malformed = await inspectBridge({ ...launch.connection, sessionId: 's' })
  assert.equal(malformed.balance, null)
  assert.deepEqual(malformed.cost, cost)

  payload = { ...base, capabilities: { ...base.capabilities, balance: false }, cost, balance: null }
  const legacy = await inspectBridge({ ...launch.connection, sessionId: 's' })
  assert.equal(legacy.balance, null)
  assert.deepEqual(legacy.cost, cost)
})

test('会话花费与可用余额分别发送 usage 和 quota 事件', () => {
  const balance = { amount: 0, currency: 'CNY', fetchedAt: 1760000000123, source: 'dsh-cost-meter' as const }
  const cost = { sessionId: 's', amount: 2, currency: 'USD' as const, source: 'dsh-cost-meter' as const }
  const events = bridgeEvents('s', { cost, balance })
  assert.deepEqual(events.map(event => event.type), ['usage', 'quota'])
  assert.deepEqual(events[0], { type: 'usage', message: 'DSH 会话费用', sessionId: 's',
    data: { amount: 2, currency: 'USD', source: 'dsh-cost-meter' } })
  assert.deepEqual(events[1], { type: 'quota', message: 'DSH 账户可用余额', sessionId: 's',
    data: { balance: 0, currency: 'CNY', source: 'dsh-cost-meter', fetchedAt: 1760000000123 } })
  assert.equal('balance' in events[0].data!, false)
  assert.equal('amount' in events[1].data!, false)
  assert.deepEqual(bridgeEvents('s', { cost: null, balance }), [events[1]])
  assert.deepEqual(bridgeEvents('s', { cost, balance: null }), [events[0]])
})
