import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CodexOutbox, SqliteOutboxStore, hashOutboxPayload } from '../../src/outbox.ts'
import type { OutboxAttempt, OutboxInput } from '../../src/outbox.ts'
import {
  CodexPreSendFencedError, createCodexNativeVerifier, createCodexOutboxSender,
  embedDispatchMarker, extractDispatchMarker, recoverCodexOutbox,
} from './outbox-bridge.ts'
import type { CodexVerifierDependencies } from './outbox-bridge.ts'

const payload = '继续处理 fixture.\r\n保留多字节与换行。'
const outboxId = 'fixture-outbox'
const starting: OutboxInput = {
  outboxId, projectId: 'fixture-project', taskId: 'fixture-task', runId: 'fixture-run',
  adapter: 'codex', sessionId: 'fixture-thread', kind: 'turn.start',
  dispatchToken: 'fixture-dispatch-token', payloadHash: hashOutboxPayload(payload),
  maxAttempts: 2, expectedNativeTurnId: 'old-turn',
}
const attempt: OutboxAttempt = { ...starting, attempt: 1, sentAt: 10_000 }
const steering = { ...starting, kind: 'turn.steer' as const, expectedNativeTurnId: 'live-turn' }
const steerAttempt: OutboxAttempt = { ...steering, attempt: 1, sentAt: 10_000 }
const forever = () => new Promise<never>(() => {})
const liveSignal = () => new AbortController().signal
const settledClock = () => 20_000

function textInput(text: string) {
  return { type: 'text', text, text_elements: [] }
}

function userMessage(text: string, id = 'test-user') {
  return { type: 'userMessage', id, content: [textInput(text)] }
}

function fullTurn(id: string, ...items: unknown[]) {
  return { id, itemsView: 'full', items }
}

interface RecordedThread {
  id: string
  cwd: string
  turns: ReturnType<typeof fullTurn>[]
}

function fixture(t: TestContext, input: OutboxInput = starting) {
  const root = mkdtempSync(join(tmpdir(), 'ao-outbox-bridge-'))
  const outboxPath = join(root, 'outbox.sqlite')
  const hostPath = join(root, 'mock-native-history.json')
  const stores = new Set<SqliteOutboxStore>()
  const methods: string[] = []
  let accepted = 0
  let loseNextReply = false
  const readHost = () => JSON.parse(readFileSync(hostPath, 'utf8')) as RecordedThread
  const writeHost = (history: RecordedThread) => writeFileSync(hostPath, JSON.stringify(history), 'utf8')
  writeHost({ id: input.sessionId, cwd: root, turns: [fullTurn(input.expectedNativeTurnId ?? 'old-turn',
    userMessage('initial message', 'initial-user'))] })
  t.after(() => {
    try {
      for (const store of stores) store.close()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
      assert.equal(existsSync(root), false)
    }
  })
  const request = async (method: 'turn/start' | 'turn/steer' | 'thread/read', params: Record<string, unknown>) => {
    methods.push(method)
    const thread = readHost()
    assert.equal(params.threadId, input.sessionId)
    if (method === 'thread/read') {
      assert.deepEqual(params, { threadId: input.sessionId, includeTurns: true })
      return { thread }
    }
    const outgoing = params.input as [ReturnType<typeof textInput>]
    assert.equal(outgoing.length, 1)
    assert.ok(extractDispatchMarker(outgoing[0].text))
    const item = userMessage(outgoing[0].text, 'host-item-' + (accepted + 1))
    let turnId: string
    if (method === 'turn/start') {
      turnId = 'new-turn-' + (accepted + 1)
      thread.turns.push(fullTurn(turnId, item))
    } else {
      const turn = thread.turns.find(turn => turn.id === params.expectedTurnId)
      assert.ok(turn)
      turnId = turn.id
      turn.items.push(item)
    }
    // Separate fixture storage models host acceptance before the client sees a reply.
    writeHost(thread)
    accepted++
    if (loseNextReply) {
      loseNextReply = false
      throw new Error('fixture connection lost after host persisted input')
    }
    return method === 'turn/start' ? { turn: { id: turnId } } : { turnId }
  }
  const sender = createCodexOutboxSender({ request, now: settledClock })
  const verifier = (options: Partial<CodexVerifierDependencies> = {}) => createCodexNativeVerifier({
    request, resolveWorkspace: a => a.projectId === input.projectId ? { projectRoot: root, cwd: root } : undefined,
    now: settledClock, ...options,
  })
  return {
    root, methods, sender, verifier, readHost, writeHost, loseNextReply: () => { loseNextReply = true },
    accepted: () => accepted,
    open: (verifyTimeoutMs = 2000) => {
      const store = new SqliteOutboxStore(outboxPath)
      stores.add(store)
      return {
        outbox: new CodexOutbox(store, { now: () => 10_000, verifyTimeoutMs }),
        close: () => { store.close(); stores.delete(store) },
      }
    },
  }
}

test('opaque marker binds the actual UTF-8 payload, identity and durable generation', () => {
  const marked = embedDispatchMarker(payload, attempt)
  const extracted = extractDispatchMarker(marked)
  assert.ok(extracted)
  assert.equal(extracted.payloadHash, attempt.payloadHash)
  assert.equal(marked.includes(attempt.dispatchToken), false)
  assert.equal(marked.includes(attempt.sessionId), false)
  assert.equal(extractDispatchMarker(marked + '\n'), undefined)
  assert.notEqual(extractDispatchMarker('different' + marked.slice(payload.length))?.payloadHash, attempt.payloadHash)
  for (const drift of [
    { projectId: 'other-project' }, { runId: 'other-run' }, { sessionId: 'other-session' },
    { taskId: 'other-task' }, { outboxId: 'other-outbox' }, { dispatchToken: 'other-token' },
    { attempt: 2 }, { sentAt: 10_001 }, { expectedNativeTurnId: 'other-turn' },
  ]) assert.notEqual(extractDispatchMarker(embedDispatchMarker(payload, { ...attempt, ...drift }))?.digest, extracted.digest)
  assert.equal(embedDispatchMarker(Buffer.from('\uFEFF' + payload), {
    ...attempt, payloadHash: hashOutboxPayload('\uFEFF' + payload),
  }).startsWith('\uFEFF' + payload), true)
  const invalid = Uint8Array.of(0xff)
  assert.throws(() => embedDispatchMarker(invalid, { ...attempt, payloadHash: hashOutboxPayload(invalid) }))
  assert.throws(() => embedDispatchMarker('wrong body', attempt), /does not match/)
})

test('host accepts turn/start, loses reply; SQLite reopens twice with exactly one native delivery', async t => {
  const f = fixture(t)
  const first = f.open()
  first.outbox.enqueue(starting)
  f.loseNextReply()
  assert.equal((await first.outbox.dispatch(outboxId, payload, f.sender)).status, 'unverified')
  assert.equal(f.readHost().turns.length, 2)
  assert.equal(f.accepted(), 1)
  first.close()

  const second = f.open()
  const summary = await recoverCodexOutbox(second.outbox, f.verifier())
  assert.deepEqual(summary.acked.map(row => [row.outboxId, row.nativeTurnId]), [[outboxId, 'new-turn-1']])
  const acked = second.outbox.read(outboxId)
  assert.equal(acked?.attempts, 1)
  assert.equal(acked?.status, 'acked')
  second.close()

  const third = f.open()
  const repeated = await recoverCodexOutbox(third.outbox, f.verifier(), { outboxIds: [outboxId, outboxId] })
  assert.deepEqual(repeated, summary)
  assert.deepEqual(await third.outbox.dispatch(outboxId, payload, f.sender), acked)
  assert.equal(f.accepted(), 1)
  assert.deepEqual(f.methods, ['turn/start', 'thread/read'])
})

test('steer needs the expected receipt turn and an appended matching user item', async t => {
  const f = fixture(t, steering)
  const first = f.open()
  first.outbox.enqueue(steering)
  f.loseNextReply()
  assert.equal((await first.outbox.dispatch(outboxId, payload, f.sender)).status, 'unverified')
  first.close()

  const restarted = f.open()
  const valid = f.readHost()
  const appended = valid.turns[0].items[1]
  f.writeHost({ ...valid, turns: [fullTurn('live-turn', valid.turns[0].items[0]),
    fullTurn('different-turn', userMessage('another prompt'), appended)] })
  assert.equal((await recoverCodexOutbox(restarted.outbox, f.verifier({ isFenced: () => true }))).unverified.length, 1)
  f.writeHost({ ...valid, turns: [fullTurn('live-turn', appended)] })
  assert.equal((await recoverCodexOutbox(restarted.outbox, f.verifier({ isFenced: () => true }))).unverified.length, 1)
  f.writeHost(valid)
  assert.equal((await recoverCodexOutbox(restarted.outbox, f.verifier())).acked[0]?.nativeTurnId, 'live-turn')
  assert.equal(f.accepted(), 1)
  const directSender = createCodexOutboxSender({ now: settledClock, request: async (method, params) => {
    assert.equal(method, 'turn/steer')
    assert.equal(params.expectedTurnId, 'live-turn')
    return { turnId: 'live-turn' }
  } })
  const direct = await directSender(steerAttempt, payload)
  assert.equal(direct.kind === 'received' && direct.nativeTurnId, 'live-turn')
  assert.equal(f.methods.every(method => ['thread/read', 'turn/steer'].includes(method)), true)
})

test('neighboring project, relative cwd, other thread and old/ambiguous messages cannot ack or authorize retry', async t => {
  const f = fixture(t)
  const prev = fullTurn('old-turn', userMessage('past'))
  const received = userMessage(embedDispatchMarker(payload, attempt))
  const current = fullTurn('new-turn', received)
  const base = { id: starting.sessionId, cwd: f.root, turns: [prev, current] }
  const trimmed = received.content[0].text.slice(payload.length)
  const cases = [
    { id: 'adjacent-thread' },
    { cwd: f.root + '-adjacent' },
    { cwd: join(dirname(f.root), 'sibling') },
    { cwd: 'relative-cwd' },
    { cwd: join(f.root, 'wrong-worktree') },
    { turns: [fullTurn('old-turn', received)] },
    { turns: [current, prev] },
    { turns: [current] },
    { turns: [prev, current, fullTurn('extra-turn', received)] },
    { turns: [prev, fullTurn('new-turn', userMessage('different' + trimmed))] },
    { turns: [prev, fullTurn('new-turn', userMessage(received.content[0].text + '\n'))] },
    { turns: [prev, fullTurn('new-turn', userMessage(payload))] },
    { turns: [prev, fullTurn('new-turn', userMessage('unrelated initial input'), received)] },
    { turns: [prev, { ...current, itemsView: 'summary' }] },
    { turns: [{ ...prev, itemsView: undefined }, current] },
    { itemsView: 'notLoaded' },
    { turns: [prev, { ...current, items: [{ id: 'bad-item', type: 'userMessage' }] }] },
  ]
  for (const patch of cases) {
    const verify = f.verifier({ request: async () => ({ thread: { ...base, ...patch } }), isFenced: () => true })
    assert.deepEqual(await verify(attempt, liveSignal()), { kind: 'unknown' }, JSON.stringify(Object.keys(patch)))
  }
  // Exact old identity or an assistant echo does not bind current delivery.
  for (const item of [
    userMessage(embedDispatchMarker(payload, { ...attempt, runId: 'other' })),
    userMessage(embedDispatchMarker(payload, { ...attempt, attempt: 2 })),
    { type: 'agentMessage', id: 'assistant', text: received.content[0].text },
  ]) {
    const verify = f.verifier({ request: async () => ({ thread: { ...base, turns: [prev, fullTurn('new-turn', item)] } }) })
    assert.deepEqual(await verify(attempt, liveSignal()), { kind: 'unknown' })
  }
  const good = f.verifier({ request: async () => ({ thread: {
    ...base, turns: [fullTurn('old-turn', userMessage(payload)), current],
  } }) })
  assert.equal((await good(attempt, liveSignal())).kind, 'received')
})

test('fence must precede complete history; proven absence permits only explicit bounded retry', async t => {
  const f = fixture(t)
  const { outbox } = f.open()
  outbox.enqueue(starting)
  await outbox.dispatch(outboxId, payload, createCodexOutboxSender({
    now: settledClock, request: async () => { throw Error('ambiguous closure') },
  }))
  assert.equal((await recoverCodexOutbox(outbox, f.verifier())).unverified.length, 1)
  const order: string[] = []
  const fenced = f.verifier({
    isFenced: async a => { assert.equal(a.attempt, 1); order.push('fenced'); return true },
    request: async (method, params) => {
      order.push(method)
      assert.deepEqual(params, { threadId: starting.sessionId, includeTurns: true })
      return { thread: f.readHost() }
    },
  })
  const summary = await recoverCodexOutbox(outbox, fenced)
  assert.deepEqual(order, ['fenced', 'thread/read'])
  assert.equal(summary.retriable[0]?.status, 'failed_not_sent')
  assert.match(summary.retriable[0].nextStep, /显式重试/)
  assert.equal(outbox.read(outboxId)?.attempts, 1)
  assert.equal(f.accepted(), 0)
  const retried = await outbox.dispatch(outboxId, payload, f.sender)
  assert.equal(retried.status, 'acked')
  assert.equal(retried.attempts, 2)
  assert.equal(f.accepted(), 1)
})

test('partial, missing, timed-out and disconnected history remain unverified without sending', async t => {
  const f = fixture(t)
  const { outbox } = f.open()
  outbox.enqueue(starting)
  await outbox.dispatch(outboxId, payload, async () => ({ kind: 'unknown' }))
  let timedOut: AbortSignal | undefined
  for (const request of [
    async () => ({ thread: { ...f.readHost(), turns: [ { id: 'old-turn', itemsView: 'summary', items: [] } ] } }),
    async () => ({ thread: null }),
    async () => ({ thread: { ...f.readHost(), turns: [] } }),
    async () => { throw Error('fixture disconnection') },
    async (_m: 'thread/read', _p: Record<string, unknown>, signal: AbortSignal) => {
      timedOut = signal
      return forever()
    },
  ]) {
    const summary = await recoverCodexOutbox(outbox, f.verifier({ request, isFenced: () => true, timeoutMs: 25 }))
    assert.equal(summary.unverified[0]?.status, 'unverified')
    assert.match(summary.unverified[0].reason, /原生回执/)
    assert.match(summary.unverified[0].nextStep, /不要重发/)
    assert.equal((await outbox.dispatch(outboxId, payload, f.sender)).attempts, 1)
  }
  assert.equal(timedOut?.aborted, true)
  assert.equal(f.accepted(), 0)
  assert.deepEqual(f.methods, [])
})

test('aborting while fence settles does not initiate a late read; sender timeout is never a negative', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  let publish!: (value: boolean) => void
  const verifying = f.verifier({
    isFenced: () => new Promise<boolean>(resolve => { publish = resolve }),
  })(attempt, controller.signal)
  controller.abort()
  assert.deepEqual(await verifying, { kind: 'unknown' })
  publish(true)
  await Promise.resolve()
  assert.deepEqual(f.methods, [])
  let sendSignal: AbortSignal | undefined
  const sender = createCodexOutboxSender({ timeoutMs: 25, request: async (_m, _p, signal) => {
    sendSignal = signal
    return forever()
  } })
  assert.deepEqual(await sender(attempt, payload), { kind: 'unknown' })
  assert.equal(sendSignal?.aborted, true)
})

test('authorization revocation and pre-abort never invoke RPC; only typed exact pre-write fence is negative', async () => {
  let invoked = 0
  const sender = createCodexOutboxSender({
    assertAuthorized: () => { throw new Error('revoked') },
    request: async () => { invoked++; return { turn: { id: 'unexpected' } } },
  })
  await assert.rejects(async () => sender(attempt, payload), /revoked/)
  const aborted = createCodexOutboxSender({ signal: AbortSignal.abort(), request: async () => { invoked++ } })
  assert.deepEqual(await aborted(attempt, payload), { kind: 'unknown' })
  assert.equal(invoked, 0)
  for (const [error, expected] of [
    [new CodexPreSendFencedError(attempt), 'definitely_not_received'],
    [new CodexPreSendFencedError({ ...attempt, attempt: 2 }), 'unknown'],
    [Object.assign(Error('fenced before send'), { fenced: true, code: 'NOT_SENT' }), 'unknown'],
  ] as const) {
    const reply = await createCodexOutboxSender({ request: async () => { throw error } })(attempt, payload)
    assert.equal(reply.kind, expected)
  }
  const old = createCodexOutboxSender({ request: async () => ({ turn: { id: 'old-turn' } }) })
  assert.deepEqual(await old(attempt, payload), { kind: 'unknown' })
  const wrongSteer = createCodexOutboxSender({ request: async () => ({ turnId: 'adjacent-turn' }) })
  assert.deepEqual(await wrongSteer(steerAttempt, payload), { kind: 'unknown' })
})

test('an acceptance that settles during fencing remains a positive, never a retry admission', async t => {
  const f = fixture(t)
  const { outbox } = f.open()
  outbox.enqueue(starting)
  let pending!: OutboxAttempt
  await outbox.dispatch(outboxId, payload, a => {
    pending = a
    return { kind: 'unknown' }
  })
  const summary = await recoverCodexOutbox(outbox, f.verifier({
    isFenced: async a => {
      assert.deepEqual(a, pending)
      const latest = f.readHost()
      latest.turns.push(fullTurn('settled-turn', userMessage(embedDispatchMarker(payload, pending))))
      f.writeHost(latest)
      return true
    },
  }))
  assert.equal(summary.acked[0]?.nativeTurnId, 'settled-turn')
  assert.equal(summary.retriable.length, 0)
  assert.deepEqual(f.methods, ['thread/read'])
})

function authorizationGate() {
  let resolve!: () => void
  let reject!: (reason: Error) => void
  const pending = new Promise<void>((granted, denied) => {
    resolve = granted
    reject = denied
  })
  return { pending, resolve, reject }
}

test('start and steer wait for asynchronous authorization before their only RPC', async () => {
  for (const a of [attempt, steerAttempt]) {
    const gate = authorizationGate()
    const methods: string[] = []
    let checks = 0
    const sender = createCodexOutboxSender({
      signal: liveSignal(), now: settledClock,
      assertAuthorized: exact => { assert.equal(exact, a); checks++; return gate.pending },
      request: async (method, params) => {
        methods.push(method)
        assert.equal(params.threadId, a.sessionId)
        if (method === 'turn/start') return { turn: { id: 'new-turn' } }
        assert.equal(params.expectedTurnId, a.expectedNativeTurnId)
        return { turnId: 'live-turn' }
      },
    })
    const sending = sender(a, payload)
    assert.equal(checks, 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(methods, [], a.kind)
    gate.resolve()
    assert.equal((await sending).kind, 'received')
    assert.deepEqual(methods, [a.kind === 'turn.start' ? 'turn/start' : 'turn/steer'])
  }
})

test('asynchronous authorization rejection is propagated, not inferred as a transport fence', async () => {
  for (const a of [attempt, steerAttempt]) {
    const gate = authorizationGate()
    const denied = new CodexPreSendFencedError(a)
    let calls = 0
    const sender = createCodexOutboxSender({
      assertAuthorized: () => gate.pending,
      request: async () => { calls++; return {} },
    })
    const rejected = assert.rejects(Promise.resolve(sender(a, payload)), error => error === denied)
    gate.reject(denied)
    await rejected
    assert.equal(calls, 0, a.kind)
  }
})

test('cancel returns while authorization is pending; a late grant or rejection cannot send', { timeout: 1_000 }, async () => {
  for (const a of [attempt, steerAttempt]) {
    for (const rejectLate of [false, true]) {
      const gate = authorizationGate()
      const controller = new AbortController()
      let authorizationCalls = 0
      let rpcCalls = 0
      const sender = createCodexOutboxSender({
        signal: controller.signal,
        assertAuthorized: () => { authorizationCalls++; return gate.pending },
        request: async () => { rpcCalls++; return {} },
      })
      const sending = sender(a, payload)
      assert.equal(authorizationCalls, 1)
      assert.equal(rpcCalls, 0)
      controller.abort()
      // Do not settle the gate before awaiting the canceled send.
      assert.deepEqual(await sending, { kind: 'unknown' })
      if (rejectLate) gate.reject(new Error('fixture denied after cancellation'))
      else gate.resolve()
      // Let Node detect an unhandled late rejection if the gate wasn't observed.
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(rpcCalls, 0, a.kind)
    }
  }
})

test('abort immediately after grant and authorization timeout both prevent a late RPC', async () => {
  let calls = 0
  const gate = authorizationGate()
  const controller = new AbortController()
  const sending = createCodexOutboxSender({
    signal: controller.signal, assertAuthorized: () => gate.pending,
    request: async () => { calls++; return {} },
  })(attempt, payload)
  gate.resolve()
  controller.abort()
  assert.deepEqual(await sending, { kind: 'unknown' })

  const slow = authorizationGate()
  const timedOut = createCodexOutboxSender({
    timeoutMs: 20, assertAuthorized: () => slow.pending,
    request: async () => { calls++; return {} },
  })
  assert.deepEqual(await timedOut(steerAttempt, payload), { kind: 'unknown' })
  slow.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls, 0)
})
