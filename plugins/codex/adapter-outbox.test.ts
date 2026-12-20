import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteOutboxStore, type OutboxStore } from '../../src/outbox.ts'
import type { AdapterEvent, RunContext } from '../../src/contracts.ts'
import { reconcileCodexOutboxAttempt, runNative, type CodexRunNativeOptions } from './adapter.ts'
import { extractDispatchMarker } from './outbox-bridge.ts'

const server = [
  "import { appendFileSync, writeFileSync } from 'node:fs'",
  "import { basename } from 'node:path'",
  "import { createInterface } from 'node:readline'",
  "const mode = process.argv[2], cwd = process.cwd(), threadId = basename(cwd), turnId = 'turn-1'",
  "const answer = { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'durable answer' }",
  "const items = []",
  "const turn = { id: turnId, status: 'completed', itemsView: 'full', items }",
  "const snapshot = () => ({ id: threadId, cwd, itemsView: 'full', turns: [turn] })",
  "const write = packet => process.stdout.write(JSON.stringify(packet) + '\\n')",
  "const note = (method, params) => write({ method, params: { threadId, turnId, ...params } })",
  "const reply = (id, result) => write({ id, result })",
  "function record(input) {",
  "  items.push({ type: 'userMessage', id: 'u' + items.length, content: input })",
  "  writeFileSync('host-history.json', JSON.stringify({ thread: snapshot() }))",
  "}",
  "createInterface({ input: process.stdin }).on('line', line => {",
  "  const { id, method, params } = JSON.parse(line)",
  "  appendFileSync('rpc.jsonl', JSON.stringify({ method, params }) + '\\n')",
  "  if (method === 'initialize') return reply(id, {})",
  "  if (method === 'thread/start' || method === 'thread/resume') return reply(id, { thread: { id: threadId, cwd } })",
  "  if (method === 'turn/start') {",
  "    if (mode.startsWith('quota-')) {",
  "      const usedPercent = mode === 'quota-full' ? 100 : 50",
  "      write({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent, resetsAt: Math.floor(Date.now()/1000) + 3600 } } } })",
  "      write({ id, error: { message: 'HTTP 429' } })",
  "      return",
  "    }",
  "    record(params.input)",
  "    if (mode === 'lost') process.exit(0)",
  "    reply(id, { turn: { id: turnId } })",
  "    if (mode === 'grace') { items.push(answer); note('item/completed', { item: answer }) }",
  "    if (mode === 'plain') { note('item/completed', { item: answer }); note('turn/completed', { turn }) }",
  "  }",
  "  if (method === 'turn/steer') {",
  "    record(params.input)",
  "    reply(id, { turnId })",
  "    note('item/completed', { item: answer })",
  "    note('turn/completed', { turn })",
  "  }",
  "  if (method === 'turn/interrupt') { reply(id, {}); note('turn/completed', { turn: { ...turn, status: 'interrupted' } }) }",
  "  if (method === 'thread/read') reply(id, { thread: mode.startsWith('quota-') ? { id: threadId, cwd, turns: [] } : snapshot() })",
  "})",
].join('\n')

async function readIfExists(path: string) {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

async function fixture(t: TestContext, mode: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'b5-'))
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const file = join(cwd, 'host.mjs'), db = join(cwd, 'outbox.sqlite')
  await writeFile(file, server)
  const abort = new AbortController()
  const events: AdapterEvent[] = []
  const bound = Promise.withResolvers<NonNullable<Parameters<RunContext['bind']>[0]['send']>>()
  const final = Promise.withResolvers<void>()
  const scope = { projectId: 'project', taskId: 'task', runId: 'run', projectRoot: cwd }
  const signal = AbortSignal.any([AbortSignal.timeout(15_000), abort.signal])
  const ctx: RunContext = {
    cwd, profile: { id: 'mock-codex', name: 'Mock Codex', adapter: 'codex', bin: process.execPath,
      isolatedEnvironment: true, effort: 'medium' },
    prompt: 'initial text', signal,
    emit(event) { events.push(event); if (event.type === 'assistant') final.resolve() },
    bind(controls) { if (controls.send) bound.resolve(controls.send) },
  }
  const run = (store?: OutboxStore, options: Partial<NonNullable<CodexRunNativeOptions['outbox']>> = {}) =>
    runNative(ctx, undefined, [file, mode], undefined, {
      finalAnswerGraceMs: 250, outbox: store && { ...scope, store, timeoutMs: 2_000, ...options },
    })
  async function requests(): Promise<{ method: string, params: any }[]> {
    const log = await readIfExists(join(cwd, 'rpc.jsonl'))
    return log.trim() ? log.trim().split('\n').map(line => JSON.parse(line)) : []
  }
  return { abort, ctx, scope, db, events, bound: bound.promise, final: final.promise, run, requests,
    history: async () => JSON.parse(await readFile(join(cwd, 'host-history.json'), 'utf8')),
    sessionId: basename(cwd) }
}

/** Observe the actual SQLite rows without depending on ID generation internals. */
function track(store: SqliteOutboxStore) {
  const ids = new Set<string>()
  const tracking: OutboxStore = {
    get: id => store.get(id),
    insertIfAbsent: row => { ids.add(row.outboxId); return store.insertIfAbsent(row) },
    compareAndSwap: (rev, row) => store.compareAndSwap(rev, row),
    listUnresolved: () => store.listUnresolved(),
  }
  return { tracking, rows: () => [...ids].map(id => store.get(id)!) }
}

test('outbox starts and steers with opaque correlation and durable receipts', async t => {
  const f = await fixture(t, 'success')
  const store = new SqliteOutboxStore(f.db)
  try {
    const records = track(store)
    const completed = f.run(records.tracking)
    completed.catch(() => {})
    const send = await Promise.race([f.bound, completed.then(() => { throw new Error('run completed before binding') })])
    await send('steer text', async () => {})
    assert.deepEqual(await completed, { text: 'durable answer', sessionId: f.sessionId })
    const rows = records.rows()
    assert.deepEqual(rows.map(r => [r.kind, r.status, r.nativeTurnId, r.attempts]),
      [['turn.start', 'acked', 'turn-1', 1], ['turn.steer', 'acked', 'turn-1', 1]])
    const wire = (await f.requests()).filter(r => ['turn/start', 'turn/steer'].includes(r.method))
    assert.deepEqual(wire.map(r => r.method), ['turn/start', 'turn/steer'])
    assert.equal(wire[0].params.effort, 'medium')
    assert.equal(wire[1].params.expectedTurnId, 'turn-1')
    for (const [index, r] of wire.entries()) {
      assert.ok(extractDispatchMarker(r.params.input[0].text))
      assert.equal(r.params.input[0].text.includes(rows[index].dispatchToken), false)
      assert.equal(extractDispatchMarker(r.params.input[0].text)?.payloadHash, rows[index].payloadHash)
    }
    await assert.rejects(f.run(store), { code: 'CODEX_OUTBOX_RECONCILE', retryable: false })
    assert.equal((await f.requests()).filter(r => r.method === 'turn/start').length, 1)
  } finally { f.abort.abort(); store.close() }
})

test('lost turn/start receipt survives two SQLite reopens without resending', async t => {
  const f = await fixture(t, 'lost')
  let store = new SqliteOutboxStore(f.db)
  let id = ''
  try {
    await assert.rejects(f.run(store), { code: 'CODEX_OUTBOX_RECONCILE', retryable: false })
    const [row] = store.listUnresolved()
    id = row.outboxId
    assert.equal(row.status, 'unverified')
    assert.equal(row.attempts, 1)
  } finally { store.close() }

  const history = await f.history()
  let reads = 0
  for (const reopening of [1, 2]) {
    store = new SqliteOutboxStore(f.db)
    try {
      await assert.rejects(f.run(store), { code: 'CODEX_OUTBOX_RECONCILE' })
      const options = { ...f.scope, cwd: f.ctx.cwd, sessionId: f.sessionId, outboxId: id, store,
        request: async (method: 'thread/read', params: Record<string, unknown>) => {
          assert.equal(method, 'thread/read')
          assert.deepEqual(params, { threadId: f.sessionId, includeTurns: true })
          reads++
          return history
        } }
      if (reopening === 1) {
        await assert.rejects(reconcileCodexOutboxAttempt({ ...options, runId: 'wrong-run' }), /identity mismatch/)
        assert.equal(reads, 0)
        const mismatched = await reconcileCodexOutboxAttempt({ ...options,
          request: async () => ({ thread: { ...history.thread, cwd: join(f.ctx.cwd, 'sibling') } }) })
        assert.equal(mismatched.unverified.length, 1)
        const absent = await reconcileCodexOutboxAttempt({ ...options,
          request: async () => ({ thread: { ...history.thread, turns: [] } }) })
        assert.equal(absent.unverified.length, 1)
      }
      const result = await reconcileCodexOutboxAttempt(options)
      assert.equal(result.acked[0]?.nativeTurnId, 'turn-1')
      assert.equal(result.retriable.length, 0)
      assert.equal(store.get(id)?.attempts, 1)
    } finally { store.close() }
  }
  assert.equal(reads, 1, 'already acknowledged row was not queried again')
  assert.equal((await f.requests()).filter(r => r.method === 'turn/start').length, 1)
})

test('authorization gates steering ahead of RPC and final grace invalidation', async t => {
  for (const mode of ['sync', 'async', 'late'] as const) {
    await t.test(mode, async s => {
      const f = await fixture(s, 'grace')
      const store = new SqliteOutboxStore(f.db)
      try {
        const completed = f.run(store)
        completed.catch(() => {})
        await Promise.race([f.final, completed.then(() => { throw new Error('fixture never emitted final') })])
        const send = await f.bound
        const failure = new Error('grant revoked')
        const gate = Promise.withResolvers<void>()
        const entered = Promise.withResolvers<void>()
        const steered = send('do not send', () => {
          entered.resolve()
          if (mode === 'sync') throw failure
          if (mode === 'async') return Promise.reject(failure)
          return gate.promise
        })
        const denied = assert.rejects(steered, failure)
        await entered.promise
        if (mode !== 'late') await denied
        try {
          assert.equal((await completed).text, 'durable answer', 'untouched grace must finish without turn/completed')
          assert.ok(f.events.some(event => event.type === 'diagnostic' && event.data?.nativeTurnId === 'turn-1'))
        } finally { if (mode === 'late') gate.reject(failure) }
        await denied
        const requests = await f.requests()
        assert.equal(requests.filter(r => r.method === 'turn/steer').length, 0)
        assert.equal(requests.filter(r => r.method === 'thread/read').length, 1)
        assert.equal(store.listUnresolved().length, 0)
      } finally { f.abort.abort(); store.close() }
    })
  }
})

test('abort during pending steer authorization causes zero steer calls even after late settlement', async t => {
  for (const lateReject of [false, true]) {
    await t.test(lateReject ? 'reject' : 'resolve', async s => {
      const f = await fixture(s, 'success')
      const store = new SqliteOutboxStore(f.db)
      try {
        const completed = assert.rejects(f.run(store), { code: 'CANCELLED' })
        const send = await f.bound
        const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
        const denied = assert.rejects(send('do not write', () => { entered.resolve(); return gate.promise }),
          { code: 'CANCELLED' })
        await entered.promise
        assert.equal((await f.requests()).filter(r => r.method === 'turn/steer').length, 0)
        f.abort.abort()
        await denied
        if (lateReject) gate.reject(new Error('late authorization failure')); else gate.resolve()
        await completed
        assert.equal((await f.requests()).filter(r => r.method === 'turn/steer').length, 0)
      } finally { f.abort.abort(); store.close() }
    })
  }
})

test('outbox-level authorization rejects even before opening native RPC', async t => {
  const f = await fixture(t, 'plain')
  const store = new SqliteOutboxStore(f.db)
  try {
    await assert.rejects(f.run(store, { assertAuthorized: async () => { throw new Error('run authorization denied') } }),
      /run authorization denied/)
    assert.deepEqual(await f.requests(), [])
    assert.deepEqual(store.listUnresolved(), [])
  } finally { store.close() }
})

test('omitting outbox preserves original payload and RPC shape', async t => {
  const f = await fixture(t, 'plain')
  assert.equal((await f.run()).text, 'durable answer')
  const start = (await f.requests()).filter(r => r.method === 'turn/start')
  assert.equal(start.length, 1)
  assert.deepEqual(start[0].params.input, [{ type: 'text', text: 'initial text', text_elements: [] }])
})

test('optional delivery preserves 429 classification without retrying ambiguous RPC', async t => {
  for (const [mode, code, failureKind] of [
    ['quota-full', 'RATE_LIMIT', 'provider_quota'], ['quota-healthy', 'TEMPORARY', 'rate_limit'],
  ]) {
    await t.test(mode, async s => {
      const f = await fixture(s, mode)
      const store = new SqliteOutboxStore(f.db)
      try {
        await assert.rejects(f.run(store), { code: 'CODEX_OUTBOX_RECONCILE', retryable: false })
        assert.ok(f.events.some(e => e.type === 'diagnostic' && e.data?.code === code &&
          e.data?.failureKind === failureKind && e.data?.deliveryUnconfirmed === true))
        assert.equal(store.listUnresolved()[0]?.attempts, 1)
        assert.equal((await f.requests()).filter(r => r.method === 'turn/start').length, 1)
      } finally { store.close() }
    })
  }
})
