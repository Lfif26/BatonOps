import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AdapterEvent, RunContext } from '../../src/contracts.ts'
import {
  codexArguments,
  codexPrefix,
  dsRouteFor,
  explicitDeepSeekModel,
  routeMode,
  selectedProvider,
  status,
  statusEnvelope,
  verifyRoute,
} from './adapter.ts'
import { runNative } from '../codex/adapter.ts'
import { rpcError } from '../codex/process.ts'

const profile = {
  id: 'opencodex',
  name: 'OpenCodex fixture',
  adapter: 'opencodex',
  permissionMode: 'workspace-write' as const,
}

const localEndpoint = 'http://127.0.0.1:10100/v1'

test('status fixture requires a local listener and accepts a banner', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orchestrator-opencodex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = join(root, 'opencodex-fixture.mjs')
  await writeFile(fixture, [
    "import { argv } from 'node:process'",
    'const args = argv.slice(2)',
    "if (args.includes('--version')) console.log('opencodex 2.88.0')",
    "else if (args[0] === 'status' && args.includes('--json')) {",
    "  console.log('\\u001b[32mOpenCodex banner with { text }\\u001b[0m')",
    '  console.log(JSON.stringify({',
    "    proxy: { running: true, health: { ok: true } },",
    "    listen: { port: 10100 },",
    "    startup: { routingKind: 'opencodex-local', shimInstalled: false },",
    '  }))',
    '} else process.exitCode = 2',
    '',
  ].join('\n'))

  const result = await status({ ...profile, opencodexBin: fixture })
  assert.deepEqual(result, {
    version: '2.88.0',
    running: true,
    healthy: true,
    port: 10100,
    kind: 'opencodex-local',
    shim: 'false',
  })
})

test('status envelope rejects a document without proxy state', () => {
  assert.throws(() => statusEnvelope('{"listen":{"port":10100}}'), /unrecognized/)
})

test('missing and non-DS models keep the original configured-provider path', () => {
  const models = [undefined, 'gpt-6.1-sol', 'deepseek-flash']
  for (const model of models) {
    const candidate = model === undefined ? profile : { ...profile, model }
    assert.equal(dsRouteFor(candidate), undefined)
    assert.deepEqual(codexPrefix(candidate, undefined, 10100), [])
  }

  const openai = { model_provider: 'openai', model: 'gpt-6.1-sol', openai_base_url: localEndpoint }
  assert.equal(selectedProvider(openai, undefined, 10100), 'openai')
  assert.equal(selectedProvider({
    model_provider: 'work',
    model_providers: { work: { base_url: localEndpoint } },
  }, undefined, 10100), 'work')
  assert.match(routeMode({ ...profile, model: 'gpt-6.1-sol' }), /^Configured provider mode: gpt-6\.1-sol$/)
})

test('an explicit DS model enables the call-level loopback route', () => {
  const route = dsRouteFor({ ...profile, model: 'dsh-account/deepseek-flash' })
  assert.deepEqual(route, {
    provider: 'openai',
    model: 'dsh-account/deepseek-flash',
    builtInProvider: true,
  })
  assert.deepEqual(codexArguments(route!, 10100), [
    '-c', 'model_provider="openai"',
    '-c', 'model="dsh-account/deepseek-flash"',
    '-c', 'openai_base_url="http://127.0.0.1:10100/v1"',
  ])
  assert.equal(verifyRoute({
    model_provider: 'openai',
    model: route!.model,
    openai_base_url: localEndpoint,
    model_providers: null,
  }, route!, 10100), 'openai')
  assert.match(routeMode({ ...profile, model: route!.model }), /^Explicit DS direct route: openai \//)
})

test('an explicit provider on a DS profile remains authoritative', () => {
  const route = dsRouteFor({ ...profile, provider: 'opencodex', model: 'dsh-account/deepseek-v4-pro' })
  assert.equal(route?.builtInProvider, false)
  assert.deepEqual(codexArguments(route!, 10100), [
    '-c', 'model_provider="opencodex"',
    '-c', 'model="dsh-account/deepseek-v4-pro"',
  ])
  const config = {
    model_provider: 'opencodex',
    model: route!.model,
    model_providers: { opencodex: { base_url: localEndpoint } },
  }
  assert.equal(selectedProvider(config, 'opencodex', 10100), 'opencodex')
  assert.equal(verifyRoute(config, route!, 10100), 'opencodex')
})

test('named Codex profiles retain their original launcher argument', () => {
  const named = { ...profile, codexConfigProfile: 'project' }
  assert.deepEqual(codexPrefix(named, undefined, 10100), ['--profile', 'project'])

  const route = dsRouteFor({ ...named, model: 'dsh-account/deepseek-flash' })
  assert.deepEqual(codexPrefix(named, route, 10100), [
    '--profile', 'project',
    '-c', 'model_provider="openai"',
    '-c', 'model="dsh-account/deepseek-flash"',
    '-c', 'openai_base_url="http://127.0.0.1:10100/v1"',
  ])
  assert.throws(() => codexPrefix({ ...profile, codexConfigProfile: '../bad' }, undefined, 10100),
    /Invalid Codex profile name/)
})

test('DS route verification rejects provider, model, or endpoint drift', () => {
  const route = dsRouteFor({ ...profile, model: 'dsh-account/deepseek-flash' })!
  assert.throws(() => verifyRoute({ model_provider: 'other', model: route.model, openai_base_url: localEndpoint },
    route, 10100), /did not select the explicit OpenCodex provider/)
  assert.throws(() => verifyRoute({ model_provider: 'openai', model: 'gpt-6.1-sol', openai_base_url: localEndpoint },
    route, 10100), /did not select the explicit DeepSeek model/)
  assert.throws(() => verifyRoute({ model_provider: 'openai', model: route.model,
    openai_base_url: 'http://127.0.0.1:9999/v1' }, route, 10100), /does not match the local OpenCodex listener/)

  const custom = dsRouteFor({ ...profile, provider: 'opencodex', model: route.model })!
  assert.throws(() => verifyRoute({ model_provider: 'opencodex', model: route.model }, custom, 10100),
    /has no verifiable proxy endpoint/)
  assert.throws(() => verifyRoute({
    model_provider: 'opencodex',
    model: route.model,
    model_providers: { opencodex: { base_url: 'https://example.invalid/v1' } },
  }, custom, 10100), /does not match the local OpenCodex listener/)
})

test('only a legal explicit DS selector opts in and diagnostics name the fallback mode', () => {
  assert.equal(explicitDeepSeekModel(' dsh-account/deepseek-flash '), 'dsh-account/deepseek-flash')
  for (const model of [undefined, 'gpt-6.1-sol', 'dsh-account', 'dsh-account/', 'dsh-account/a/b']) {
    assert.equal(explicitDeepSeekModel(model), undefined)
  }
  for (const model of ['dsh-account', 'dsh-account/', 'dsh-account/a/b']) {
    assert.throws(() => dsRouteFor({ ...profile, model }), /DS 模型名称无效/)
  }
  assert.match(routeMode({ ...profile, model: 'deepseek-flash' }), /^Configured provider mode: deepseek-flash$/)
  assert.throws(() => dsRouteFor({ ...profile, model: 'dsh-account/deepseek-flash', provider: 42 as any }),
    /Invalid Codex provider name/)
  assert.equal(dsRouteFor({ ...profile, model: 'gpt-6.1-sol', provider: 42 as any }), undefined)
  assert.throws(() => codexArguments(dsRouteFor({ ...profile, model: 'dsh-account/deepseek-flash' })!, 0),
    /Invalid OpenCodex listener port/)
})

test('DS 429 without explicit quota evidence keeps the original session and retry choice', () => {
  const route = dsRouteFor({ ...profile, model: 'dsh-account/deepseek-flash' })!
  const error = rpcError({
    message: 'exceeded retry limit, last status: 429 Too Many Requests',
    codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
  }) as any
  assert.equal(error.code, 'TEMPORARY')
  assert.equal(error.failureKind, 'rate_limit')
  assert.equal(error.retryable, true)
  assert.match(error.message, /可继续原会话，或按项目策略重试/)
  assert.doesNotMatch(error.message, /DeepSeek 账户耗尽/)
  assert.deepEqual(dsRouteFor({ ...profile, model: 'dsh-account/deepseek-flash' }), route,
    'the failed request keeps the selected harness and model route')
})

function fakeNativeContext(events: AdapterEvent[], adapter: string): RunContext {
  return {
    cwd: process.cwd(),
    profile: { id: adapter, name: adapter, adapter, bin: process.execPath, permissionMode: 'workspace-write' as const },
    prompt: 'fixture',
    signal: new AbortController().signal,
    emit: event => events.push(event),
    bind: () => {},
  }
}

test('OpenCodex ignores account rate limits while native Codex keeps quota and usage events', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orchestrator-opencodex-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = join(root, 'app-server-fixture.mjs')
  await writeFile(fixture, [
    "import { createInterface } from 'node:readline'",
    "const send = message => console.log(JSON.stringify(message))",
    "createInterface({ input: process.stdin }).on('line', line => {",
    "  if (!line.trim()) return",
    "  const message = JSON.parse(line)",
    "  if (message.method === 'initialize') send({ id: message.id, result: {} })",
    "  else if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'thread-fake' } } })",
    "  else if (message.method === 'turn/start') {",
    "    send({ id: message.id, result: { turn: { id: 'turn-fake' } } })",
    '    setTimeout(() => {',
    "      send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 95, resetsAt: 1700000000 } } } })",
    "      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-fake', turnId: 'turn-fake', tokenUsage: { last: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } })",
    "      send({ method: 'item/completed', params: { threadId: 'thread-fake', turnId: 'turn-fake', item: { type: 'agentMessage', phase: 'final_answer', text: 'ok' } } })",
    "      send({ method: 'turn/completed', params: { threadId: 'thread-fake', turnId: 'turn-fake', turn: { id: 'turn-fake', status: 'completed' } } })",
    '    }, 50)',
    '  }',
    '})',
    '',
  ].join('\n'))

  const nativeEvents: Parameters<RunContext['emit']>[0][] = []
  const native = await runNative(fakeNativeContext(nativeEvents, 'codex'), undefined, [fixture])
  assert.equal(native.text, 'ok')
  assert.deepEqual(nativeEvents.find(event => event.type === 'quota')?.data,
    { usedPercent: 95, resetsAt: 1700000000 })
  assert.equal(nativeEvents.find(event => event.type === 'usage')?.data?.totalTokens, 15)

  const openCodexEvents: Parameters<RunContext['emit']>[0][] = []
  const openCodex = await runNative(fakeNativeContext(openCodexEvents, 'opencodex'), undefined, [fixture],
    undefined, { accountRateLimits: false })
  assert.equal(openCodex.text, 'ok')
  assert.equal(openCodexEvents.some(event => event.type === 'quota'), false,
    'OpenCodex emitted the Codex account rate limit')
  assert.equal(openCodexEvents.find(event => event.type === 'usage')?.data?.totalTokens, 15)
})
