import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AdapterEvent, RunContext } from '../../src/contracts.ts'
import { runNative } from './adapter.ts'

const server = [
  "import { appendFileSync } from 'node:fs'",
  "import { createInterface } from 'node:readline'",
  "import { basename } from 'node:path'",
  "const mode = process.argv[2], threadId = basename(process.cwd()), turnId = 'test-turn'",
  "const raw = mode === 'different-raw' ? 'answer sk-fixture-one' : 'initial answer'",
  "const wire = (...packets) => process.stdout.write(packets.map(packet => JSON.stringify(packet)).join('\\n') + '\\n')",
  "const active = (method, params = {}) => ({ method, params: { threadId, turnId, ...params } })",
  "const response = (id, result) => ({ id, result })",
  "const message = (text = raw, phase = 'final_answer', id = 'test-answer') => ({ type: 'agentMessage', id, text, phase })",
  "const final = (text = raw) => active('item/completed', { item: message(text) })",
  "const commentary = () => active('item/completed', { item: message('still working', 'commentary', 'commentary') })",
  "const complete = () => active('turn/completed', { turn: { id: turnId, status: 'completed' } })",
  "const fault = { message: 'HTTP 429', codexErrorInfo: { usageLimitExceeded: { httpStatusCode: 429 } } }",
  "const quota = rateLimits => ({ method: 'account/rateLimits/updated', params: { rateLimits } })",
  "const future = Math.floor(Date.now() / 1000) + 3600",
  "const tool = { id: 'fixture-tool', type: 'commandExecution' }",
  "createInterface({ input: process.stdin }).on('line', line => {",
  "  const { id, method } = JSON.parse(line)",
  "  appendFileSync('fixture-requests', method + '\\n')",
  "  if (method === 'initialize') return wire(response(id, {}))",
  "  if (method === 'thread/start' || method === 'thread/resume') return wire(response(id, { thread: { id: threadId } }))",
  "  if (method === 'turn/start') {",
  "    if (mode === 'quota-rpc-error') return wire(quota({ primary: { usedPercent: 100, resetsAt: future } }), { id, error: fault })",
  "    wire(response(id, { turn: { id: turnId } }))",
  "    if (mode.startsWith('quota-')) {",
  "      const primary = { usedPercent: mode === 'quota-healthy' ? 99 : 100, resetsAt: mode === 'quota-expired' ? future - 7200 : future }",
  "      if (mode === 'quota-secondary') {",
  "        wire(quota({ limitId: 'codex', primary: { ...primary, usedPercent: 96 }, secondary: { usedPercent: 103, resetsAt: future + 600 } }))",
  "        wire(quota({ limitId: 'model-bucket', primary: { usedPercent: 10, resetsAt: future } }))",
  "      } else if (mode !== 'quota-missing') wire(quota({ primary }))",
  "      if (mode === 'quota-cleared') wire(quota({ primary: { usedPercent: 7, resetsAt: future } }))",
  "      if (mode === 'quota-old-model-only') {",
  "        wire(quota({ primary: { usedPercent: 5, resetsAt: future } }), quota({ limitId: 'model-bucket', primary }))",
  "      }",
  "      return wire(active('error', { error: fault, willRetry: false }), active('turn/completed', { turn: { id: turnId, status: 'failed', error: fault } }))",
  "    }",
  "    if (mode === 'normal') return wire(final(), complete())",
  "    if (mode === 'disabled') { wire(final()); return setTimeout(() => wire(complete()), 150) }",
  "    if (mode === 'commentary') { wire(final(), commentary()); return setTimeout(() => wire(final('real final'), complete()), 150) }",
  "    if (mode === 'turn-activity') { wire(final(), active('turn/plan/updated')); return setTimeout(() => wire(final('real final'), complete()), 150) }",
  "    if (mode === 'tool-outstanding') { wire(active('item/started', { item: tool }), final()); return setTimeout(() => wire(active('item/completed', { item: tool }), final('real final'), complete()), 150) }",
  "    if (mode === 'tool') { wire(final(), active('item/started', { item: tool })); return setTimeout(() => wire(active('item/completed', { item: tool }), final('real final'), complete()), 150) }",
  "    if (mode === 'unknown-phase-no-identity') { const item = message(); delete item.id; return wire(active('item/completed', { item })) }",
  "    return wire(final())",
  "  }",
  "  if (method === 'thread/read') {",
  "    const snapshot = { id: mode === 'wrong-thread' ? 'other-thread' : threadId, turns: [",
  "      { id: 'previous-turn', status: 'completed', items: [message()] },",
  "      { id: mode === 'wrong-turn' ? 'other-turn' : turnId, status: mode === 'still-running' ? 'inProgress' : 'completed',",
  "        itemsView: mode === 'partial-items' ? 'summary' : 'full',",
  "        items: mode === 'later-commentary' ? [message(), message('later', 'commentary', 'later')] :",
  "          [message(mode === 'different-raw' ? 'answer sk-fixture-two' : raw, mode.includes('phase') ? null : 'final_answer', mode === 'wrong-item' ? 'other-item' : 'test-answer')] }",
  "    ] }",
  "    if (mode === 'activity-during-read') wire(active('item/started', { item: tool }))",
  "    wire(response(id, { thread: snapshot }))",
  "    if (mode !== 'recover' && mode !== 'recover-unknown-phase') setTimeout(() => wire(final('real final'), complete()), 20)",
  "  }",
  "})",
].join('\n')

async function fixture(t: TestContext, mode: string, options: { accountRateLimits?: boolean, finalAnswerGraceMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ao-codex-resilience-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const path = join(root, 'app-server-fixture.mjs')
  await writeFile(path, server)
  const events: AdapterEvent[] = []
  let controls: Parameters<RunContext['bind']>[0] = {}
  const ctx: RunContext = {
    cwd: root,
    profile: { id: 'mock-codex', name: 'Mock Codex', adapter: options.accountRateLimits === false ? 'opencodex' : 'codex',
      bin: process.execPath, isolatedEnvironment: true },
    prompt: 'deterministic protocol fixture', signal: AbortSignal.timeout(10_000),
    emit: event => events.push(event), bind: binding => { controls = binding },
  }
  return {
    events, controls: () => controls,
    run: (selectedMode = mode, sessionId?: string) => runNative({ ...ctx, sessionId }, undefined, [path, selectedMode], undefined,
      { finalAnswerGraceMs: 30, ...options }),
    requests: async () => (await readFile(join(root, 'fixture-requests'), 'utf8')).trim().split('\n'),
  }
}

test('fresh 5-hour or weekly exhaustion plus a turn 429 blocks rather than retrying temporarily', async t => {
  for (const mode of ['quota-full', 'quota-secondary', 'quota-rpc-error']) {
    await t.test(mode, async s => {
      const f = await fixture(s, mode)
      await assert.rejects(f.run(), { code: 'RATE_LIMIT', retryable: false, failureKind: 'provider_quota' })
      const quota = f.events.filter(e => e.type === 'quota').at(-1)?.data
      assert.equal(quota?.usedPercent, mode === 'quota-secondary' ? 103 : 100)
      assert.ok(Number.isSafeInteger(quota?.resetsAt) && quota!.resetsAt * 1000 > Date.now())
    })
  }
})

test('a 429 without current Codex account exhaustion stays temporary and retryable', async t => {
  for (const mode of ['quota-healthy', 'quota-missing', 'quota-expired', 'quota-cleared', 'quota-old-model-only']) {
    await t.test(mode, async s => {
      const f = await fixture(s, mode)
      await assert.rejects(f.run(), { code: 'TEMPORARY', retryable: true, failureKind: 'rate_limit' })
      assert.ok(f.events.some(e => e.type === 'diagnostic' && e.data?.code === 'TEMPORARY'))
    })
  }
})

test('OpenCodex ignores a genuinely exhausted native Codex account snapshot', async t => {
  const f = await fixture(t, 'quota-full', { accountRateLimits: false })
  await assert.rejects(f.run(), { code: 'TEMPORARY', retryable: true, failureKind: 'rate_limit' })
  assert.equal(f.events.some(e => e.type === 'quota'), false)
})

test('recovers an exact completed host turn over the same connection and releases its lease', async t => {
  const f = await fixture(t, 'recover')
  const first = await f.run()
  assert.equal(first.text, 'initial answer')
  assert.deepEqual(f.controls(), {})
  assert.ok(f.events.some(e => e.type === 'diagnostic' && e.data?.nativeTurnId === 'test-turn'))
  assert.equal((await f.requests()).filter(m => m === 'thread/read').length, 1)
  const resumed = await f.run('normal', first.sessionId)
  assert.equal(resumed.sessionId, first.sessionId)
  assert.equal((await f.requests()).filter(m => m === 'thread/read').length, 1)
})

test('an unphased host item is confirmed only by its already observed final_answer identity', async t => {
  const f = await fixture(t, 'recover-unknown-phase')
  assert.equal((await f.run()).text, 'initial answer')
  assert.ok(f.events.some(e => e.type === 'diagnostic' && e.data?.nativeTurnId === 'test-turn'))
})

test('normal completion, disabled recovery, or fresh activity do not start an extra read', async t => {
  for (const mode of ['normal', 'disabled', 'commentary', 'turn-activity', 'tool', 'tool-outstanding']) {
    await t.test(mode, async s => {
      const f = await fixture(s, mode, mode === 'disabled' ? { finalAnswerGraceMs: 0 } : {})
      assert.equal((await f.run()).text,
        mode === 'normal' || mode === 'disabled' ? 'initial answer' : 'real final')
      assert.equal((await f.requests()).filter(m => m === 'thread/read').length, 0)
    })
  }
})

test('rejects unconfirmed host output and waits for the real turn completion', async t => {
  for (const mode of ['still-running', 'wrong-thread', 'wrong-turn', 'partial-items', 'different-raw',
    'wrong-item', 'unknown-phase-no-identity', 'later-commentary', 'activity-during-read']) {
    await t.test(mode, async s => {
      const f = await fixture(s, mode)
      assert.equal((await f.run()).text, 'real final')
      assert.ok((await f.requests()).includes('thread/read'))
      assert.equal(f.events.some(e => e.type === 'diagnostic' && e.data?.nativeTurnId === 'test-turn'), false)
    })
  }
})
