import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export type OutboxStatus = 'pending' | 'sent' | 'acked' | 'unverified' | 'failed_not_sent' | 'cancelled'
export type OutboxKind = 'turn.start' | 'turn.steer'

export interface OutboxIdentity {
  outboxId: string
  projectId: string
  taskId: string
  runId: string
  adapter: 'codex'
  sessionId: string
  kind: OutboxKind
  payloadHash: string
  dispatchToken: string
}

export interface OutboxInput extends OutboxIdentity {
  maxAttempts: number
  /** Required for steer; optional last known turn before start, so it can never ack that new start. */
  expectedNativeTurnId?: string
}

export type OutboxDiagnosticReason =
  | 'ambiguous' | 'verification_failed' | 'verification_timeout' | 'receipt_mismatch'
  | 'definitely_not_sent' | 'retry_budget_exhausted'

export interface OutboxDiagnostic {
  reason: OutboxDiagnosticReason
  nextStep: string
}

export interface OutboxRecord extends OutboxInput {
  nativeTurnId: string | null
  status: OutboxStatus
  attempts: number
  revision: number
  createdAt: number
  updatedAt: number
  sentAt: number | null
  lastError: OutboxDiagnostic | null
}

export interface OutboxAttempt extends OutboxIdentity {
  attempt: number
  sentAt: number
  expectedNativeTurnId?: string
}

export type OutboxEvidence =
  | { kind: 'received'; attempt: OutboxAttempt; nativeTurnId: string; acceptedAt: number }
  | { kind: 'definitely_not_received'; attempt: OutboxAttempt; fenced: true }
  | { kind: 'unknown' }

export type OutboxSender = (attempt: Readonly<OutboxAttempt>, payload: string | Uint8Array) =>
  OutboxEvidence | Promise<OutboxEvidence>

/**
 * Read-only host verification, e.g. correlated native thread/read evidence. The verifier must
 * bind actual host acceptance to this exact dispatch token, payload and generation. Do not
 * echo the request's identity onto an arbitrary/latest native turn. For steer, acceptedAt
 * refers to this steer, not the older turn's creation. A click/manual completion is not proof.
 *
 * A negative requires positive proof of non-acceptance and that the old sender cannot
 * deliver later (fenced or settled). Missing rows, timeouts and expired connections are
 * unknown, not negative evidence, even if a thread/read response itself succeeded.
 */
export type NativeAttemptVerifier = (attempt: Readonly<OutboxAttempt>, signal: AbortSignal) =>
  OutboxEvidence | Promise<OutboxEvidence>

export interface OutboxStore {
  get(outboxId: string): OutboxRecord | undefined
  insertIfAbsent(record: OutboxRecord): OutboxRecord
  /** Replace only if the revision for this outboxId is still expectedRevision. */
  compareAndSwap(expectedRevision: number, next: OutboxRecord): boolean
  listUnresolved(): OutboxRecord[]
}

/** Standalone durable store. No Core or native app-server lifecycle ownership. */
export class SqliteOutboxStore implements OutboxStore {
  readonly #db: DatabaseSync

  constructor(filename: string) {
    this.#db = new DatabaseSync(filename)
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS codex_outbox (
          id TEXT PRIMARY KEY NOT NULL,
          revision INTEGER NOT NULL,
          status TEXT NOT NULL,
          record TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS codex_outbox_status ON codex_outbox(status);
      `)
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  get(outboxId: string): OutboxRecord | undefined {
    const row = this.#db.prepare('SELECT record FROM codex_outbox WHERE id = ?').get(outboxId)
    return row ? JSON.parse(String(row.record)) as OutboxRecord : undefined
  }

  insertIfAbsent(record: OutboxRecord): OutboxRecord {
    this.#db.prepare(`
      INSERT INTO codex_outbox (id, revision, status, record) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(record.outboxId, record.revision, record.status, JSON.stringify(record))
    const current = this.get(record.outboxId)
    if (!current) throw new Error('Outbox record missing after enqueue')
    return current
  }

  compareAndSwap(expectedRevision: number, next: OutboxRecord): boolean {
    const result = this.#db.prepare(`
      UPDATE codex_outbox SET revision = ?, status = ?, record = ? WHERE id = ? AND revision = ?
    `).run(next.revision, next.status, JSON.stringify(next), next.outboxId, expectedRevision)
    return result.changes === 1
  }

  listUnresolved(): OutboxRecord[] {
    return this.#db.prepare(`
      SELECT record FROM codex_outbox WHERE status IN ('sent', 'unverified') ORDER BY id
    `).all().map(row => JSON.parse(String(row.record)) as OutboxRecord)
  }

  close(): void {
    this.#db.close()
  }
}

const transitions: Record<OutboxStatus, readonly OutboxStatus[]> = {
  pending: ['sent', 'cancelled'],
  sent: ['acked', 'unverified', 'failed_not_sent', 'cancelled'],
  unverified: ['acked', 'unverified', 'failed_not_sent', 'cancelled'],
  failed_not_sent: ['sent', 'cancelled'],
  acked: [],
  cancelled: [],
}

const nextSteps: Record<OutboxDiagnosticReason, string> = {
  ambiguous: 'Check the exact native session and dispatch before deciding whether to continue. Do not resend.',
  verification_failed: 'Restore read access to the native session and reconcile this attempt. Do not resend.',
  verification_timeout: 'Retry read-only native verification when the host responds. Do not resend.',
  receipt_mismatch: 'Confirm the project, run, session and native receipt correspond to this dispatch. Do not resend.',
  definitely_not_sent: 'An explicit retry may send a new attempt within the remaining budget.',
  retry_budget_exhausted: 'Stop retrying this outbox entry and inspect its native session before planning any new action.',
}

const identityKeys = [
  'outboxId', 'projectId', 'taskId', 'runId', 'adapter', 'sessionId', 'kind', 'payloadHash', 'dispatchToken',
] as const satisfies readonly (keyof OutboxIdentity)[]

function identity(record: OutboxIdentity): OutboxIdentity {
  const { outboxId, projectId, taskId, runId, adapter, sessionId, kind, payloadHash, dispatchToken } = record
  return { outboxId, projectId, taskId, runId, adapter, sessionId, kind, payloadHash, dispatchToken }
}

function textPresent(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function sameIdentity(a: OutboxIdentity, b: OutboxIdentity) {
  return identityKeys.every(key => a[key] === b[key])
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function unresolved(record: OutboxRecord) {
  return record.status === 'sent' || record.status === 'unverified'
}

function attemptFor(record: OutboxRecord): Readonly<OutboxAttempt> {
  if (record.sentAt === null) throw new Error('Unresolved outbox has no durable send marker')
  return Object.freeze({
    ...identity(record), attempt: record.attempts, sentAt: record.sentAt,
    expectedNativeTurnId: record.expectedNativeTurnId,
  })
}

function matches(record: OutboxRecord, proof: OutboxAttempt): boolean {
  return proof != null && sameIdentity(record, proof)
    && proof.attempt === record.attempts
    && proof.sentAt === record.sentAt
    && proof.expectedNativeTurnId === record.expectedNativeTurnId
}

function matchesNativeTurn(record: OutboxRecord, proof: Extract<OutboxEvidence, { kind: 'received' }>): boolean {
  if (!textPresent(proof.nativeTurnId) || record.sentAt === null
    || !validTime(proof.acceptedAt) || proof.acceptedAt < record.sentAt) return false
  return record.kind === 'turn.steer'
    ? proof.nativeTurnId === record.expectedNativeTurnId
    : proof.nativeTurnId !== record.expectedNativeTurnId
}

export function hashOutboxPayload(payload: string | Uint8Array): string {
  return createHash('sha256').update(payload).digest('hex')
}

type UnknownReason = Extract<
  OutboxDiagnosticReason, 'ambiguous' | 'verification_failed' | 'verification_timeout' | 'receipt_mismatch'
>

export class CodexOutbox {
  readonly #store: OutboxStore
  readonly #now: () => number
  readonly #verifyTimeoutMs: number
  readonly #sending = new Set<string>()

  constructor(store: OutboxStore, options: { now?: () => number; verifyTimeoutMs?: number } = {}) {
    this.#store = store
    this.#now = options.now ?? Date.now
    this.#verifyTimeoutMs = options.verifyTimeoutMs ?? 5_000
    if (!Number.isInteger(this.#verifyTimeoutMs) || this.#verifyTimeoutMs < 1
      || this.#verifyTimeoutMs > 2_147_483_647) throw new Error('Invalid verification timeout')
  }

  read(outboxId: string): OutboxRecord | undefined {
    return this.#store.get(outboxId)
  }

  listUnresolved(): OutboxRecord[] {
    return this.#store.listUnresolved()
  }

  enqueue(input: OutboxInput): OutboxRecord {
    if (identityKeys.some(key => !textPresent(input[key])) || input.adapter !== 'codex'
      || !(['turn.start', 'turn.steer'] as const).includes(input.kind) || !/^[0-9a-f]{64}$/.test(input.payloadHash)
      || !Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1
      || ((input.kind === 'turn.steer' || input.expectedNativeTurnId !== undefined)
        && !textPresent(input.expectedNativeTurnId))) throw new Error('Invalid outbox input')
    const at = this.#clock()
    const actual = this.#store.insertIfAbsent({
      ...identity(input), expectedNativeTurnId: input.expectedNativeTurnId, maxAttempts: input.maxAttempts,
      status: 'pending', attempts: 0, revision: 0, createdAt: at, updatedAt: at,
      sentAt: null, nativeTurnId: null, lastError: null,
    })
    if (!sameIdentity(input, actual) || input.maxAttempts !== actual.maxAttempts
      || input.expectedNativeTurnId !== actual.expectedNativeTurnId) {
      throw new Error('Outbox id is already bound to another request')
    }
    return actual
  }

  async dispatch(outboxId: string, payload: string | Uint8Array, send: OutboxSender): Promise<OutboxRecord> {
    const current = this.#require(outboxId)
    const snapshot = typeof payload === 'string' ? payload : Uint8Array.from(payload)
    if (hashOutboxPayload(snapshot) !== current.payloadHash) throw new Error('Outbox payload hash mismatch')
    if ((current.status !== 'pending' && current.status !== 'failed_not_sent')
      || current.attempts >= current.maxAttempts) return current

    // Only the writer of this SQLite CAS claim may invoke the host. A process crash before
    // or after the I/O leaves a durable sent row, so a restart cannot blindly send again.
    const claimed = this.#transition(current, 'sent', {
      attempts: current.attempts + 1, sentAt: Math.max(current.updatedAt, this.#clock()), lastError: null,
    })
    if (!claimed) return this.#require(outboxId)
    this.#sending.add(outboxId)
    try {
      let evidence: OutboxEvidence
      try {
        evidence = await send(attemptFor(claimed), snapshot)
      } catch {
        evidence = { kind: 'unknown' }
      }
      return this.#observe(claimed, evidence)
    } finally {
      this.#sending.delete(outboxId)
    }
  }

  /** Reconcile without sending. A separate explicit dispatch is needed after a proven negative. */
  async recover(outboxId: string, verify: NativeAttemptVerifier): Promise<OutboxRecord> {
    const current = this.#require(outboxId)
    if (!unresolved(current) || this.#sending.has(outboxId)) return current
    const controller = new AbortController()
    const elapsed = Symbol('outbox verification timeout')
    let timer: ReturnType<typeof setTimeout> | undefined
    let evidence: OutboxEvidence = { kind: 'unknown' }
    let reason: UnknownReason = 'ambiguous'
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => verify(attemptFor(current), controller.signal)),
        new Promise<typeof elapsed>(resolve => {
          timer = setTimeout(() => {
            resolve(elapsed)
            controller.abort()
          }, this.#verifyTimeoutMs)
        }),
      ])
      if (outcome === elapsed) reason = 'verification_timeout'
      else evidence = outcome
    } catch {
      reason = 'verification_failed'
    } finally {
      clearTimeout(timer)
    }
    return this.#observe(current, evidence, reason)
  }

  /** Cancel local handling only. It does not cancel a native turn already sent. */
  cancel(outboxId: string): OutboxRecord {
    for (let tries = 0; tries < 8; tries++) {
      const current = this.#require(outboxId)
      if (!transitions[current.status].includes('cancelled')) return current
      const next = this.#transition(current, 'cancelled')
      if (next) return next
    }
    return this.#require(outboxId)
  }

  #observe(observed: OutboxRecord, evidence: OutboxEvidence, reason: UnknownReason = 'ambiguous'): OutboxRecord {
    for (let tries = 0; tries < 8; tries++) {
      const current = this.#require(observed.outboxId)
      if (!unresolved(current) || current.attempts !== observed.attempts) return current
      if (evidence?.kind === 'received' || evidence?.kind === 'definitely_not_received') {
        if (!matches(current, evidence.attempt)
          || (evidence.kind === 'received' && !matchesNativeTurn(current, evidence))
          || (evidence.kind === 'definitely_not_received' && evidence.fenced !== true)) {
          reason = 'receipt_mismatch'
        } else {
          const next = evidence.kind === 'received'
            ? this.#transition(current, 'acked', { nativeTurnId: evidence.nativeTurnId, lastError: null })
            : this.#transition(current, 'failed_not_sent', {
              lastError: this.#diagnostic(current.attempts >= current.maxAttempts
                ? 'retry_budget_exhausted' : 'definitely_not_sent'),
            })
          if (next) return next
          continue
        }
      }
      if (current.status === 'unverified' && current.lastError?.reason === reason) return current
      const next = this.#transition(current, 'unverified', { lastError: this.#diagnostic(reason) })
      if (next) return next
    }
    return this.#require(observed.outboxId)
  }

  #diagnostic(reason: OutboxDiagnosticReason): OutboxDiagnostic {
    return { reason, nextStep: nextSteps[reason] }
  }

  #clock(): number {
    const now = this.#now()
    if (!validTime(now)) throw new Error('Invalid outbox clock')
    return now
  }

  #require(outboxId: string): OutboxRecord {
    const row = this.#store.get(outboxId)
    if (!row) throw new Error('Unknown outbox id')
    return row
  }

  #transition(current: OutboxRecord, status: OutboxStatus, patch: Partial<
    Pick<OutboxRecord, 'attempts' | 'sentAt' | 'nativeTurnId' | 'lastError'>
  > = {}): OutboxRecord | undefined {
    if (!transitions[current.status].includes(status)) throw new Error('Illegal outbox transition')
    const next = {
      ...current, ...patch, status, revision: current.revision + 1,
      updatedAt: Math.max(current.updatedAt, patch.sentAt ?? 0, this.#clock()),
    }
    return this.#store.compareAndSwap(current.revision, next) ? next : undefined
  }
}
