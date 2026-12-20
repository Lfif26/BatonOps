import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  CodexOutbox, SqliteOutboxStore, hashOutboxPayload,
  type OutboxAttempt, type OutboxEvidence, type OutboxInput,
} from '../src/outbox.ts'

const payload = 'start with a deterministic fixture'
const input: OutboxInput = {
  outboxId: 'outbox-1', projectId: 'project-1', taskId: 'task-1', runId: 'run-1', adapter: 'codex',
  sessionId: 'thread-1', kind: 'turn.start', payloadHash: hashOutboxPayload(payload), dispatchToken: 'dispatch-1',
  maxAttempts: 2, expectedNativeTurnId: 'old-turn',
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-codex-outbox-'))
  const stores = new Set<SqliteOutboxStore>()
  const file = path.join(dir, 'outbox.sqlite')
  t.after(() => {
    try {
      for (const store of stores) store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
  return {
    dir, file,
    open(options: { now?: () => number; verifyTimeoutMs?: number } = {}) {
      const store = new SqliteOutboxStore(file)
      stores.add(store)
      return {
        outbox: new CodexOutbox(store, { now: () => 10_000, ...options }),
        close() {
          store.close()
          stores.delete(store)
        },
      }
    },
  }
}

function received(attempt: Readonly<OutboxAttempt>, nativeTurnId = 'native-turn-1'): OutboxEvidence {
  return { kind: 'received', attempt: { ...attempt }, nativeTurnId, acceptedAt: attempt.sentAt }
}

function negative(attempt: Readonly<OutboxAttempt>): OutboxEvidence {
  return { kind: 'definitely_not_received', attempt: { ...attempt }, fenced: true }
}

const unknown = (): OutboxEvidence => ({ kind: 'unknown' })
const forbidden = () => assert.fail('must not send or verify again')

test('hard crash after host accepts, then reopen twice and dispatch stays exactly-once', async t => {
  const f = fixture(t)
  const hostLog = path.join(f.dir, 'mock-host.jsonl')
  const moduleUrl = new URL('../src/outbox.ts', import.meta.url).href
  const script = [
    'import { appendFileSync } from "node:fs";',
    `import { CodexOutbox, SqliteOutboxStore } from ${JSON.stringify(moduleUrl)};`,
    `const store = new SqliteOutboxStore(${JSON.stringify(f.file)});`,
    'const outbox = new CodexOutbox(store, { now: () => 10000 });',
    `outbox.enqueue(${JSON.stringify(input)});`,
    `await outbox.dispatch(${JSON.stringify(input.outboxId)}, ${JSON.stringify(payload)}, (attempt) => {`,
    '  if (outbox.read(attempt.outboxId).status !== "sent") throw Error("missing durable send marker");',
    `  appendFileSync(${JSON.stringify(hostLog)}, JSON.stringify({ kind: "received", attempt, nativeTurnId: "accepted-native-turn", acceptedAt: attempt.sentAt }) + "\\n", { flush: true });`,
    '  process.exit(73);', // abrupt exit without store.close() or a receipt being returned
    '});',
    'process.exit(74);',
  ].join('\n')
  const crashed = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--input-type=module', '--eval', script,
  ], { encoding: 'utf8', cwd: f.dir, timeout: 10_000 })
  assert.equal(crashed.error, undefined)
  assert.equal(crashed.status, 73, crashed.stderr)

  const first = f.open()
  assert.equal(first.outbox.read(input.outboxId)?.status, 'sent')
  assert.deepEqual(first.outbox.listUnresolved().map(row => row.outboxId), [input.outboxId])
  assert.equal((await first.outbox.dispatch(input.outboxId, payload, forbidden)).status, 'sent')
  const ack = await first.outbox.recover(input.outboxId, attempt => {
    const log = readFileSync(hostLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    return log.find(row => row.attempt.dispatchToken === attempt.dispatchToken) ?? unknown()
  })
  assert.equal(ack.status, 'acked')
  assert.equal(ack.nativeTurnId, 'accepted-native-turn')
  first.close()

  const second = f.open()
  assert.deepEqual(await second.outbox.recover(input.outboxId, forbidden), ack)
  assert.deepEqual(await second.outbox.dispatch(input.outboxId, payload, forbidden), ack)
  assert.deepEqual(second.outbox.listUnresolved(), [])
  assert.equal(readFileSync(hostLog, 'utf8').trim().split('\n').length, 1)
  second.close()
})

test('rejects cross-project/task/run/session/adapter proofs and old or foreign dispatch receipts', async t => {
  const { outbox } = fixture(t).open()
  outbox.enqueue(input)
  await outbox.dispatch(input.outboxId, payload, unknown)
  const counterfeit = [
    { projectId: 'other-project' },
    { taskId: 'other-task' },
    { runId: 'other-run' },
    { sessionId: 'adjacent-thread' },
    { adapter: 'opencodex' },
    { outboxId: 'other-outbox' },
    { kind: 'turn.steer' },
    { payloadHash: hashOutboxPayload('other payload') },
    { dispatchToken: 'old-token' },
    { attempt: 0 },
    { sentAt: 9_999 },
  ] as const
  for (const changed of counterfeit) {
    const result = await outbox.recover(input.outboxId, a => ({
      ...received(a), attempt: { ...a, ...changed },
    }) as OutboxEvidence)
    assert.equal(result.status, 'unverified', JSON.stringify(changed))
    assert.equal(result.nativeTurnId, null)
    assert.equal(result.lastError?.reason, 'receipt_mismatch')
  }
  for (const old of [
    (a: Readonly<OutboxAttempt>) => received(a, 'old-turn'),
    (a: Readonly<OutboxAttempt>) => ({ ...received(a), acceptedAt: a.sentAt - 1 }) as OutboxEvidence,
  ]) {
    const result = await outbox.recover(input.outboxId, old)
    assert.equal(result.status, 'unverified')
    assert.equal(result.nativeTurnId, null)
  }
  assert.equal((await outbox.recover(input.outboxId, a => received(a))).status, 'acked')
})

test('steer may only acknowledge its exact existing turn and a fresh steer receipt', async t => {
  const { outbox } = fixture(t).open()
  assert.throws(() => outbox.enqueue({ ...input, kind: 'turn.steer', expectedNativeTurnId: undefined }))
  outbox.enqueue({ ...input, kind: 'turn.steer', expectedNativeTurnId: 'live-turn' })
  await outbox.dispatch(input.outboxId, payload, unknown)
  let result = await outbox.recover(input.outboxId, a => received(a, 'adjacent-turn'))
  assert.equal(result.status, 'unverified')
  result = await outbox.recover(input.outboxId,
    a => ({ ...received(a, 'live-turn'), acceptedAt: a.sentAt - 1 }) as OutboxEvidence)
  assert.equal(result.status, 'unverified')
  result = await outbox.recover(input.outboxId, a => received(a, 'live-turn'))
  assert.equal(result.status, 'acked')
  assert.equal(result.nativeTurnId, 'live-turn')
})

test('only definitive fenced non-acceptance permits explicit bounded retries', async t => {
  const { outbox } = fixture(t).open()
  outbox.enqueue(input)
  const attempts: number[] = []
  await outbox.dispatch(input.outboxId, payload, a => {
    attempts.push(a.attempt)
    return unknown()
  })
  const unsafe = await outbox.recover(input.outboxId, a =>
    ({ ...negative(a), fenced: false }) as unknown as OutboxEvidence)
  assert.equal(unsafe.status, 'unverified')
  await outbox.dispatch(input.outboxId, payload, forbidden)
  const first = await outbox.recover(input.outboxId, negative)
  assert.equal(first.status, 'failed_not_sent')
  assert.equal(first.attempts, 1)
  assert.equal(first.lastError?.reason, 'definitely_not_sent')

  const second = await outbox.dispatch(input.outboxId, payload, a => {
    attempts.push(a.attempt)
    // The sender can conclusively detect a pre-I/O failure and fence its own attempt.
    return negative(a)
  })
  assert.equal(second.status, 'failed_not_sent')
  assert.equal(second.attempts, 2)
  assert.equal(second.lastError?.reason, 'retry_budget_exhausted')
  assert.deepEqual(await outbox.dispatch(input.outboxId, payload, forbidden), second)
  assert.deepEqual(await outbox.recover(input.outboxId, forbidden), second)
  assert.deepEqual(attempts, [1, 2])
})

test('offline, ambiguous or deadline-limited host verification remains visible without resend', async t => {
  const { outbox } = fixture(t).open({ verifyTimeoutMs: 25 })
  outbox.enqueue(input)
  const sent = await outbox.dispatch(input.outboxId, payload, () => { throw Error('lost connection') })
  assert.equal(sent.status, 'unverified')
  assert.equal(sent.lastError?.reason, 'ambiguous')
  for (const [verify, reason] of [
    [() => { throw Error('host offline') }, 'verification_failed'],
    [unknown, 'ambiguous'],
    [(_a: Readonly<OutboxAttempt>, signal: AbortSignal) =>
      new Promise<OutboxEvidence>(resolve => signal.addEventListener('abort', () => resolve(unknown()), { once: true })),
    'verification_timeout'],
  ] as const) {
    const result = await outbox.recover(input.outboxId, verify)
    assert.equal(result.status, 'unverified')
    assert.equal(result.lastError?.reason, reason)
    assert.ok(result.lastError?.nextStep)
    assert.equal(result.attempts, 1)
    await outbox.dispatch(input.outboxId, payload, forbidden)
  }
})

test('two SQLite connections claim once, idempotency is scoped, and late results cannot undo ack', async t => {
  const f = fixture(t)
  const first = f.open().outbox
  const second = f.open().outbox
  const seed = first.enqueue(input)
  assert.deepEqual(second.enqueue({ ...input }), seed)
  assert.throws(() => second.enqueue({ ...input, sessionId: 'other' }), /already bound/)
  assert.throws(() => second.enqueue({ ...input, maxAttempts: 9 }), /already bound/)
  await assert.rejects(second.dispatch(input.outboxId, 'different body', forbidden), /hash mismatch/)
  assert.equal(first.read(input.outboxId)?.attempts, 0)

  let finish!: (proof: OutboxEvidence) => void
  let observed!: Readonly<OutboxAttempt>
  const sending = first.dispatch(input.outboxId, payload, (a, bytes) => {
    observed = a
    assert.equal(bytes, payload)
    return new Promise(resolve => { finish = resolve })
  })
  assert.equal((await second.dispatch(input.outboxId, payload, forbidden)).status, 'sent')
  const ack = await second.recover(input.outboxId, a => received(a))
  assert.equal(ack.status, 'acked')
  assert.equal(ack.attempts, 1)
  finish(negative(observed))
  assert.deepEqual(await sending, ack)
  assert.deepEqual(first.cancel(input.outboxId), ack)
  assert.deepEqual(second.enqueue(input), ack)
})

test('late recovery cannot reverse cancel; an earlier attempt proof cannot ack a retry', async t => {
  const f = fixture(t)
  const first = f.open().outbox
  const second = f.open().outbox
  first.enqueue(input)
  let attemptOne!: Readonly<OutboxAttempt>
  await first.dispatch(input.outboxId, payload, a => {
    attemptOne = a
    return negative(a)
  })
  await first.dispatch(input.outboxId, payload, unknown)
  let result = await second.recover(input.outboxId, () => received(attemptOne))
  assert.equal(result.attempts, 2)
  assert.equal(result.status, 'unverified')
  assert.equal(result.lastError?.reason, 'receipt_mismatch')

  let finish!: (proof: OutboxEvidence) => void
  let signalReady!: () => void
  const checking = new Promise<void>(resolve => { signalReady = resolve })
  const recovering = first.recover(input.outboxId, a => new Promise(resolve => {
    finish = () => resolve(received(a))
    signalReady()
  }))
  await checking
  const cancelled = second.cancel(input.outboxId)
  assert.equal(cancelled.status, 'cancelled')
  finish(unknown())
  result = await recovering
  assert.deepEqual(result, cancelled)
  assert.deepEqual(await first.dispatch(input.outboxId, payload, forbidden), cancelled)
  assert.deepEqual(second.cancel(input.outboxId), cancelled)
})
