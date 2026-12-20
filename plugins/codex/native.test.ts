import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RunContext } from '../../src/contracts.ts'
import adapter from './adapter.ts'
import { connect, rpcError } from './process.ts'
import { selectedProvider } from '../opencodex/adapter.ts'

test('route and error classification', () => {
  const local = 'http://127.0.0.1:10100/v1'
  assert.equal(selectedProvider({ openai_base_url: local }, undefined, 10100), 'openai')
  assert.equal(selectedProvider({ model_providers: { opencodex: { base_url: local } } }, 'opencodex', 10100), 'opencodex')
  for (const value of [undefined, 'http://example.org/v1', local + '?key=example', local.replace('10100', '9999')])
    assert.throws(() => selectedProvider({ openai_base_url: value }, undefined, 10100))
})

test('temporary request and transport failures remain distinct from explicit quota', () => {
  const temporary = rpcError({
    message: 'exceeded retry limit, last status: 429 Too Many Requests',
    codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
  }) as any
  assert.equal(temporary.code, 'TEMPORARY')
  assert.equal(temporary.failureKind, 'rate_limit')
  assert.equal(temporary.retryable, true)
  assert.match(temporary.message, /请求暂时受限（HTTP 429）/)
  assert.match(temporary.message, /可继续原会话，或按项目策略重试/)
  assert.match(temporary.message, /未发现明确的余额耗尽证据/)
  assert.doesNotMatch(temporary.message, /DeepSeek 账户耗尽/)

  const explicit = rpcError({
    message: 'Quota exceeded. Check your plan and billing details.',
    codexErrorInfo: 'usageLimitExceeded',
  }) as any
  assert.equal(explicit.code, 'QUOTA')
  assert.equal(explicit.failureKind, 'provider_quota')
  assert.equal(explicit.retryable, false)
  assert.match(explicit.message, /^提供方明确报告额度已用尽。/)
  assert.match(explicit.message, /更换 Harness 只由用户或项目总控决定/)

  for (const value of [
    { message: 'stream disconnected before completion', codexErrorInfo: 'responseStreamDisconnected' },
    { message: 'connection reset', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
  ]) {
    const transport = rpcError(value) as any
    assert.equal(transport.code, 'TEMPORARY')
    assert.equal(transport.failureKind, 'transport')
    assert.match(transport.message, /传输连接暂时失败/)
  }

  const rateLimit = rpcError({ message: 'Too many requests', codexErrorInfo: 'rateLimitExceeded' }) as any
  assert.equal(rateLimit.code, 'TEMPORARY')
  assert.equal(rateLimit.failureKind, 'rate_limit')
  for (const value of [
    { message: 'exceeded retry limit, last status: 429 Too Many Requests', codexErrorInfo: 'usageLimitExceeded' },
    { message: 'The usage limit has been reached' },
  ]) {
    const ambiguous = rpcError(value) as any
    assert.equal(ambiguous.code, 'TEMPORARY')
    assert.equal(ambiguous.failureKind, 'rate_limit')
  }
  const overloaded = rpcError({ message: 'model at capacity', codexErrorInfo: 'serverOverloaded' }) as any
  assert.equal(overloaded.code, 'TEMPORARY')
  assert.equal(overloaded.failureKind, 'overload')
  const budget = rpcError({ message: 'session budget exhausted', codexErrorInfo: 'sessionBudgetExceeded' }) as any
  assert.equal(budget.code, 'QUOTA')
  assert.equal(budget.failureKind, 'session_budget')
})

test('native app-server separates a bare 429 from explicit quota', {
  skip: process.env.CODEX_NATIVE_TEST !== '1', timeout: 120000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orchestrator-codex-errors-'))
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  await Promise.all([mkdir(cwd), mkdir(home)])
  const profile = { id: 'local-errors', name: 'Local errors', adapter: 'codex', home, provider: 'fixture',
    model: 'gpt-5.1-codex', isolatedEnvironment: true, permissionMode: 'workspace-write' as const }
  let scenario: 'rate-limit' | 'quota-429' | 'usage-limit-429' = 'rate-limit'
  const http = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return }
    for await (const _chunk of req) { /* Consume the request without contacting a model provider. */ }
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' })
    res.end(JSON.stringify(scenario === 'quota-429'
      ? { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'Insufficient Balance' } }
      : scenario === 'usage-limit-429'
        ? { error: { type: 'rate_limit_error', code: 'usage_limit_exceeded', message: 'The usage limit has been reached' } }
        : { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'Rate limit reached for requests' } }))
  })
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done))
  t.after(() => { http.closeAllConnections(); http.close() })
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "fixture"', 'model = "gpt-5.1-codex"', 'web_search = "disabled"',
    '[windows]', 'sandbox = "unelevated"', '[features]', 'plugins = false', 'shell_snapshot = false',
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Loopback Fixture"', 'wire_api = "responses"', 'requires_openai_auth = false',
    'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false',
    'base_url = "http://127.0.0.1:' + address.port + '/v1"'
  ].join('\n'))
  const controller = new AbortController()
  t.after(() => controller.abort())
  const makeContext = (events: Parameters<RunContext['emit']>[0][]): RunContext => ({
    cwd, profile, prompt: 'Loopback error fixture', signal: controller.signal,
    bind: () => {}, emit: event => events.push(event),
  })

  const temporaryEvents: Parameters<RunContext['emit']>[0][] = []
  await assert.rejects(adapter.run(makeContext(temporaryEvents)), (error: any) => {
    assert.equal(error.code, 'TEMPORARY')
    assert.equal(error.failureKind, 'rate_limit')
    assert.equal(error.retryable, true)
    assert.match(error.message, /可继续原会话，或按项目策略重试/)
    return true
  })
  assert.ok(temporaryEvents.find(event => event.type === 'session')?.sessionId,
    'the failed turn keeps the native session needed for a continuation')
  assert.equal(temporaryEvents.find(event => event.type === 'diagnostic')?.data?.failureKind, 'rate_limit')

  scenario = 'quota-429'
  const quotaEvents: Parameters<RunContext['emit']>[0][] = []
  await assert.rejects(adapter.run(makeContext(quotaEvents)), (error: any) => {
    assert.equal(error.code, 'QUOTA')
    assert.equal(error.failureKind, 'provider_quota')
    assert.equal(error.retryable, false)
    assert.doesNotMatch(error.message, /DeepSeek 账户耗尽/)
    return true
  })
  assert.equal(quotaEvents.find(event => event.type === 'diagnostic')?.data?.failureKind, 'provider_quota')

  scenario = 'usage-limit-429'
  const ambiguousEvents: Parameters<RunContext['emit']>[0][] = []
  await assert.rejects(adapter.run(makeContext(ambiguousEvents)), (error: any) => {
    assert.equal(error.code, 'TEMPORARY')
    assert.equal(error.failureKind, 'rate_limit')
    assert.match(error.message, /未发现明确的余额耗尽证据/)
    return true
  })
  assert.ok(ambiguousEvents.find(event => event.type === 'session')?.sessionId)
})

test('native stdio, persisted thread, tools, steer and interrupt using loopback Responses', {
  skip: process.env.CODEX_NATIVE_TEST !== '1', timeout: 120000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orchestrator-codex-native-'))
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  await Promise.all([mkdir(cwd), mkdir(home)])
  const profile = { id: 'local', name: 'Local', adapter: 'codex', home, provider: 'fixture', model: 'gpt-5.1-codex',
    isolatedEnvironment: true, permissionMode: 'workspace-write' as const }
  let scenario = 'tool'
  let toolOutput = false
  let reviewerAsked = false
  let reviewerToolResult = ''
  let requests = 0
  let holding!: () => void
  const held = new Promise<void>(done => { holding = done })
  const http = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return }
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body)
    assert.equal(req.socket.localPort, (http.address() as { port: number }).port)
    assert.equal(req.headers.authorization, undefined)
    assert.equal(payload.model, profile.model)
    requests++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const id = 'resp_' + randomUUID()
    const send = (type: string, data: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    send('response.created', { response: { id, status: 'in_progress', output: [] } })
    if (scenario === 'hold') { holding(); return }
    let item: any
    if ((scenario === 'tool' && requests === 1) || (scenario === 'readonly-review' && !reviewerAsked)) {
      const shell = payload.tools.find((x: any) => ['shell_command', 'exec_command', 'shell'].includes(x.name))
      if (!shell) { t.diagnostic('No shell function in advertised tools: ' + payload.tools.map((x: any) => x.name ?? x.type).join(', ')); res.end(); return }
      const command = 'echo ORCHESTRATOR_TOOL_OK'
      const args = shell.name === 'exec_command' ? { cmd: command } : shell.name === 'shell_command' ? { command } :
        { command: process.platform === 'win32' ? ['cmd.exe', '/d', '/c', command] : ['sh', '-c', command] }
      if(scenario==='readonly-review') {
        reviewerAsked=true
        Object.assign(args,{sandbox_permissions:'require_escalated',justification:'Local approval fixture'})
      }
      item = { type: 'function_call', id: 'fc_' + randomUUID(), call_id: 'call_fixture', name: shell.name, arguments: JSON.stringify(args) }
    } else {
      if(scenario==='readonly-review') {
        const result=payload.input.findLast((v:any)=>v.type==='function_call_output')
        reviewerToolResult=JSON.stringify(result?.output??'')
      }
      if (scenario === 'tool') {
        const output = payload.input.find((x: any) => x.type === 'function_call_output' && x.call_id === 'call_fixture')
        toolOutput = !!output && JSON.stringify(output.output).includes('ORCHESTRATOR_TOOL_OK')
      }
      item = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
        content: [{ type: 'output_text', text: 'fixture-' + scenario, annotations: [] }] }
    }
    send('response.output_item.added', { output_index: 0, item: { ...item, ...(item.type === 'message' ? { content: [] } : {}) } })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { id, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } })
    res.end()
  })
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done))
  t.after(() => { http.closeAllConnections(); http.close() })
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "fixture"', 'model = "gpt-5.1-codex"', 'web_search = "disabled"',
    '[windows]', 'sandbox = "unelevated"', '[features]', 'plugins = false', 'shell_snapshot = false',
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Loopback Fixture"', 'wire_api = "responses"', 'requires_openai_auth = false',
    'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false',
    'base_url = "http://127.0.0.1:' + address.port + '/v1"'
  ].join('\n'))
  const controller = new AbortController()
  t.after(() => controller.abort())
  const timer = setTimeout(() => controller.abort(), 95000)
  t.after(() => clearTimeout(timer))
  const events: Parameters<RunContext['emit']>[0][] = []
  let controls: Parameters<RunContext['bind']>[0] = {}
  const ctx: RunContext = { cwd, profile, prompt: 'Local fixture only', signal: controller.signal,
    bind: value => { controls = value }, emit: event => {
      events.push(event)
      if (process.env.CODEX_FIXTURE_TRACE) console.log('fixture', scenario, event.type, event.data?.itemType ?? '')
      if (event.type === 'approval') {
        // The fixture generates exactly one hard-coded echo. Decline all other requests.
        const expected = /(?:^|\s)echo ORCHESTRATOR_TOOL_OK["']?$/i.test(event.message)
        void controls.answer!(event.data!.requestId, expected ? 'accept' : 'decline')
      }
    } }
  const health = await adapter.probe(profile)
  assert.equal(health.available, true)
  t.diagnostic('Native CLI ' + health.version)
  const first = await adapter.run(ctx)
  assert.equal(first.text, 'fixture-tool')
  assert.ok(first.sessionId)
  assert.ok(events.some(e => e.type === 'activity' && e.data?.itemType === 'commandExecution' && e.data?.exitCode === 0), 'shell exit status')
  assert.ok(toolOutput, 'fixture received command output')
  scenario = 'resume'
  const resumed = await adapter.run({ ...ctx, sessionId: first.sessionId })
  assert.equal(resumed.sessionId, first.sessionId)
  assert.equal(resumed.text, 'fixture-resume')
  async function readHistory() {
    const rpc = await connect(profile, cwd, () => {})
    try {
      await rpc.initialize()
      return (await rpc.request('thread/read', { threadId: first.sessionId, includeTurns: true })).thread.turns as any[]
    } finally { await rpc.close() }
  }
  const turns = await readHistory()
  assert.deepEqual(turns.flatMap(x => x.items.filter((i: any) => i.type === 'agentMessage').map((i: any) => i.text)), ['fixture-tool', 'fixture-resume'])
  scenario='readonly-review'
  const reviewEvents:typeof events=[]
  const reviewed=await adapter.run({...ctx,profile:{...profile,permissionMode:'read-only',role:{id:'review'}},
    emit:event=>reviewEvents.push(event)})
  assert.equal(reviewed.text,'fixture-readonly-review')
  assert.equal(reviewEvents.filter(e=>e.type==='approval').length,0)
  assert.match(reviewerToolResult,/reject|never|not allowed|approval|permission|不可|拒绝/i)
  scenario = 'hold'
  const running = adapter.run({ ...ctx, sessionId: first.sessionId })
  running.catch(() => {})
  await Promise.race([held, running])
  await assert.rejects(adapter.run({ ...ctx, sessionId: first.sessionId }), /exclusive/)
  assert.ok(controls.send)
  await controls.send('extra fixture input')
  controller.abort()
  await assert.rejects(running, { code: 'CANCELLED' })
  assert.equal((await readHistory()).at(-1)?.status, 'interrupted')
  t.diagnostic('Local Responses calls: ' + requests + '; tool output, resumed history, lease, steer and persisted interrupt verified')
})

