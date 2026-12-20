import { hashOutboxPayload } from '../../src/outbox.ts'
import type {
  CodexOutbox, NativeAttemptVerifier, OutboxAttempt, OutboxEvidence, OutboxRecord, OutboxSender,
} from '../../src/outbox.ts'
import { directoryKey, directoryWithin } from './native-result.ts'

type JsonObject = Record<string, unknown>
type SendMethod = 'turn/start' | 'turn/steer'
type ReadMethod = 'thread/read'
type Rpc<M extends string> =
  (method: M, params: JsonObject, signal: AbortSignal) => Promise<unknown>

interface RuntimeOptions {
  timeoutMs?: number
  signal?: AbortSignal
  now?: () => number
}

export interface CodexSenderDependencies extends RuntimeOptions {
  /** An already initialized, project-bound connection. Do not queue a later write after abort. */
  request: Rpc<SendMethod>
  /** Control/revocation check awaited before sending, within the sender timeout. */
  assertAuthorized?: (attempt: Readonly<OutboxAttempt>) => void | Promise<void>
}

interface WorkspaceBinding {
  projectRoot: string
  /** Supply the recorded run cwd if it is known; this additionally checks exact directory identity. */
  cwd?: string
}

export interface CodexVerifierDependencies extends RuntimeOptions {
  request: Rpc<ReadMethod>
  /** Resolve a trusted project/run binding, never derive it from the returned thread. */
  resolveWorkspace: (attempt: Readonly<OutboxAttempt>) => WorkspaceBinding | undefined
  /**
   * Optional trusted transport proof scoped to this exact attempt. True must mean the old
   * dispatcher cannot still submit it AND any accepted input has settled into durable
   * thread/read history. A dead socket, expiry, or an unflushed host queue is not a fence.
   * This check is done BEFORE taking the negative-evidence snapshot.
   */
  isFenced?: (attempt: Readonly<OutboxAttempt>, signal: AbortSignal) => boolean | Promise<boolean>
}

const markerPrefix = '\n\n[ao-outbox-v1:'
const digestLength = 64
const digestPattern = /^[0-9a-f]{64}$/
const stop = Symbol('codex outbox RPC interrupted')
const unknown = (): OutboxEvidence => ({ kind: 'unknown' })

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

/** Include the durable send claim's generation and time; outbox token alone survives a retry. */
function markerDigest(a: Readonly<OutboxAttempt>) {
  return hashOutboxPayload(JSON.stringify([
    'ao-outbox-v1', a.outboxId, a.projectId, a.taskId, a.runId, a.adapter, a.sessionId,
    a.kind, a.payloadHash, a.dispatchToken, a.attempt, a.sentAt, a.expectedNativeTurnId ?? null,
  ]))
}

function validAttempt(a: Readonly<OutboxAttempt>) {
  return a.adapter === 'codex' && id(a.outboxId) && id(a.projectId) && id(a.taskId)
    && id(a.runId) && id(a.sessionId) && id(a.dispatchToken)
    && typeof a.payloadHash === 'string' && digestPattern.test(a.payloadHash)
    && Number.isSafeInteger(a.attempt) && a.attempt > 0
    && Number.isSafeInteger(a.sentAt) && a.sentAt >= 0
    && (a.kind === 'turn.start' && (a.expectedNativeTurnId === undefined || id(a.expectedNativeTurnId))
      || a.kind === 'turn.steer' && id(a.expectedNativeTurnId))
}

/** Use only for a proven pre-write failure by the trusted RPC transport, after fencing it. */
export class CodexPreSendFencedError extends Error {
  readonly #attemptDigest: string

  constructor(attempt: Readonly<OutboxAttempt>) {
    super('Codex connection fenced before this request was sent')
    this.name = 'CodexPreSendFencedError'
    this.#attemptDigest = markerDigest(attempt)
  }

  matches(attempt: Readonly<OutboxAttempt>): boolean {
    return this.#attemptDigest === markerDigest(attempt)
  }
}

/** Opaque correlation footer: does not expose the dispatch token or other raw metadata. */
export function embedDispatchMarker(payload: string | Uint8Array, attempt: Readonly<OutboxAttempt>): string {
  if (!validAttempt(attempt) || hashOutboxPayload(payload) !== attempt.payloadHash) {
    throw new Error('Codex outbox payload does not match its durable attempt')
  }
  const text = typeof payload === 'string' ? payload
    : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload)
  if (hashOutboxPayload(text) !== attempt.payloadHash) throw new Error('Invalid Codex outbox UTF-8 payload')
  return text + markerPrefix + markerDigest(attempt) + ']'
}

/** Return only the opaque digest and recomputed hash of the actual body, never the prompt. */
export function extractDispatchMarker(text: string): { digest: string; payloadHash: string } | undefined {
  const start = text.length - markerPrefix.length - digestLength - 1
  if (start < 0 || !text.startsWith(markerPrefix, start) || !text.endsWith(']')) return undefined
  const digest = text.slice(start + markerPrefix.length, -1)
  if (!digestPattern.test(digest)) return undefined
  return { digest, payloadHash: hashOutboxPayload(text.slice(0, start)) }
}

function timeout(ms = 5_000) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new Error('Invalid Codex RPC timeout')
  return ms
}

async function bounded<T>(
  ms: number, sources: readonly (AbortSignal | undefined)[],
  work: (signal: AbortSignal) => T | Promise<T>,
): Promise<T | typeof stop> {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, ...sources.filter(s => s !== undefined)])
  if (signal.aborted) return stop
  let onAbort!: () => void
  const aborted = new Promise<typeof stop>(resolve => {
    onAbort = () => resolve(stop)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    const value = await Promise.race([aborted, Promise.resolve(work(signal))])
    return signal.aborted ? stop : value
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

function timeAtLeast(now: () => number, sentAt: number) {
  const value = now()
  return Number.isSafeInteger(value) && value >= sentAt ? value : undefined
}

export function createCodexOutboxSender(deps: CodexSenderDependencies): OutboxSender {
  const ms = timeout(deps.timeoutMs)
  const now = deps.now ?? Date.now
  return async (attempt, payload) => {
    if (!validAttempt(attempt) || deps.signal?.aborted) return unknown()
    const text = embedDispatchMarker(payload, attempt)
    const params: JsonObject = { threadId: attempt.sessionId, input: [{ type: 'text', text, text_elements: [] }] }
    const start = attempt.kind === 'turn.start'
    if (!start) params.expectedTurnId = attempt.expectedNativeTurnId

    const evidence = await bounded<OutboxEvidence>(ms, [deps.signal], async signal => {
      if (signal.aborted) return unknown()
      // Keep authorization errors outside the transport catch; they are not evidence
      // that a request was fenced. The outer race observes even a late rejection.
      await deps.assertAuthorized?.(attempt)
      if (signal.aborted) return unknown()
      try {
        const response = await deps.request(start ? 'turn/start' : 'turn/steer', params, signal)
        if (signal.aborted) return unknown()
        const result = object(response)
        const nativeTurnId = start ? object(result?.turn)?.id : result?.turnId
        if (!id(nativeTurnId) || (start
          ? nativeTurnId === attempt.expectedNativeTurnId
          : nativeTurnId !== attempt.expectedNativeTurnId)) return unknown()
        const acceptedAt = timeAtLeast(now, attempt.sentAt)
        return acceptedAt === undefined ? unknown() : { kind: 'received', attempt, nativeTurnId, acceptedAt }
      } catch (error) {
        if (!signal.aborted && error instanceof CodexPreSendFencedError && error.matches(attempt)) {
          return { kind: 'definitely_not_received', attempt, fenced: true }
        }
        // Generic RPC failure may be after acceptance. Never derive a fence from error text.
        return unknown()
      }
    })
    return evidence === stop ? unknown() : evidence
  }
}

function absoluteDirectory(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.includes('\0')) return false
  const key = directoryKey(value)
  // Unlike win32.isAbsolute, do not accept a bare drive-relative "\foo".
  return process.platform === 'win32' || /^[a-z]:|^\\\\/i.test(value)
    ? /^[a-z]:\\/i.test(key) || /^\\\\[^.\\?][^\\]*\\[^\\]+(?:\\|$)/.test(key)
    : key.startsWith('/')
}

interface FullTurn {
  turnId: string
  items: JsonObject[]
}

function fullTurns(thread: JsonObject): FullTurn[] | undefined {
  const turns = thread.turns
  if (!Array.isArray(turns) || thread.itemsView !== undefined && thread.itemsView !== 'full') return undefined
  // The protocol's "full" is at turn level. Without any turns, require explicit proof that
  // this is an empty full history rather than an older server that did not load its turns.
  if (!turns.length && thread.itemsView !== 'full') return undefined
  const output: FullTurn[] = []
  const seen = new Set<string>()
  for (const raw of turns) {
    const turn = object(raw)
    if (!turn || !id(turn.id) || turn.itemsView !== 'full' || !Array.isArray(turn.items) || seen.has(turn.id)) {
      return undefined
    }
    seen.add(turn.id)
    const items: JsonObject[] = []
    for (const rawItem of turn.items) {
      const item = object(rawItem)
      if (!item || !id(item.type)) return undefined
      items.push(item)
    }
    output.push({ turnId: turn.id, items })
  }
  return output
}

type Match = { kind: 'exact'; turnId: string } | { kind: 'absent' | 'ambiguous' }

function findAttempt(turns: readonly FullTurn[], attempt: Readonly<OutboxAttempt>): Match {
  const anchor = attempt.expectedNativeTurnId
  const anchorIndex = anchor === undefined ? -1 : turns.findIndex(turn => turn.turnId === anchor)
  if (anchor !== undefined && anchorIndex < 0) return { kind: 'ambiguous' }
  const start = attempt.kind === 'turn.start'
  const digest = markerDigest(attempt)
  const expectedSuffix = markerPrefix + digest + ']'
  let found: string | undefined
  let ambiguousAbsence = false
  for (const [index, turn] of turns.entries()) {
    let userMessages = 0
    for (const item of turn.items) {
      // Agent echoes and tool text are never evidence; require the host's actual user item.
      if (item.type !== 'userMessage') continue
      userMessages++
      if (!id(item.id) || !Array.isArray(item.content) || !item.content.length) return { kind: 'ambiguous' }
      for (const raw of item.content) {
        const input = object(raw)
        if (!input || !id(input.type)) return { kind: 'ambiguous' }
        if (input.type !== 'text') continue
        if (typeof input.text !== 'string') return { kind: 'ambiguous' }
        const text = input.text
        const marker = extractDispatchMarker(text)
        const rightItem = start ? index > anchorIndex && userMessages === 1
          : index === anchorIndex && userMessages > 1
        if (marker?.digest !== digest) {
          // A damaged copy of our marker is neither acceptance nor proof of absence.
          if (text.includes(expectedSuffix)) return { kind: 'ambiguous' }
          // A potentially reshaped plain body should stop retry, but does not invalidate
          // another independently exact match (e.g. repeated text like "continue").
          if (rightItem && hashOutboxPayload(text) === attempt.payloadHash) ambiguousAbsence = true
          continue
        }
        if (!rightItem || item.content.length !== 1 || marker.payloadHash !== attempt.payloadHash || found) {
          return { kind: 'ambiguous' }
        }
        found = turn.turnId
      }
    }
  }
  return found === undefined ? { kind: ambiguousAbsence ? 'ambiguous' : 'absent' }
    : { kind: 'exact', turnId: found }
}

export function createCodexNativeVerifier(deps: CodexVerifierDependencies): NativeAttemptVerifier {
  const ms = timeout(deps.timeoutMs)
  const now = deps.now ?? Date.now
  return async (attempt, outerSignal) => {
    if (!validAttempt(attempt)) return unknown()
    try {
      const result = await bounded<OutboxEvidence>(ms, [outerSignal, deps.signal], async signal => {
        const workspace = deps.resolveWorkspace(attempt)
        if (!workspace || !absoluteDirectory(workspace.projectRoot)) return unknown()
        const cwd = workspace.cwd
        if (cwd !== undefined && (!absoluteDirectory(cwd) || !directoryWithin(workspace.projectRoot, cwd))) {
          return unknown()
        }
        // Fence before reading; a snapshot taken before the fence is not proof of absence.
        let fenced = false
        try {
          fenced = await deps.isFenced?.(attempt, signal) === true
        } catch {
          // Unavailable fencing can still allow a positive read, never a negative one.
        }
        if (signal.aborted) return unknown()
        const response = await deps.request('thread/read', { threadId: attempt.sessionId, includeTurns: true }, signal)
        if (signal.aborted) return unknown()
        const thread = object(object(response)?.thread)
        if (!thread || thread.id !== attempt.sessionId || !absoluteDirectory(thread.cwd)
          || !directoryWithin(workspace.projectRoot, thread.cwd)
          || cwd !== undefined && directoryKey(cwd) !== directoryKey(thread.cwd)) return unknown()
        const turns = fullTurns(thread)
        if (!turns) return unknown()
        const match = findAttempt(turns, attempt)
        if (match.kind === 'exact') {
          // A matching durable marker binds the send claim; observation time is the upper
          // bound for its acceptance, not the original turn's creation time for steer.
          const acceptedAt = timeAtLeast(now, attempt.sentAt)
          return acceptedAt === undefined ? unknown()
            : { kind: 'received', attempt, nativeTurnId: match.turnId, acceptedAt }
        }
        return fenced && match.kind === 'absent'
          ? { kind: 'definitely_not_received', attempt, fenced: true }
          : unknown()
      })
      return result === stop ? unknown() : result
    } catch {
      return unknown()
    }
  }
}

interface RecoveryStep {
  outboxId: string
  status: OutboxRecord['status']
  reason: string
  nextStep: string
  nativeTurnId?: string
}

export interface CodexRecoverySummary {
  acked: RecoveryStep[]
  retriable: RecoveryStep[]
  unverified: RecoveryStep[]
  exhausted: RecoveryStep[]
}

const unknownSteps = {
  ambiguous: ['没有查到可确认本次投递结果的完整原生回执。', '核对项目、原生会话和该次投递后，仅重试只读查证；不要重发。'],
  verification_failed: ['读取原生会话失败。', '恢复对原生会话的读取后重新查证；不要重发。'],
  verification_timeout: ['只读核实原生会话超时。', '待宿主恢复响应后重新查证；不要重发。'],
  receipt_mismatch: ['原生回执与本次投递不一致。', '核对项目、运行和原生回合标识；不要重发。'],
} as const

/** Recovery only reads/settles the outbox. Any retry remains a separate explicit dispatch. */
export async function recoverCodexOutbox(
  outbox: Pick<CodexOutbox, 'read' | 'listUnresolved' | 'recover'>, verifier: NativeAttemptVerifier,
  options: { outboxIds?: readonly string[]; signal?: AbortSignal } = {},
): Promise<CodexRecoverySummary> {
  const summary: CodexRecoverySummary = { acked: [], retriable: [], unverified: [], exhausted: [] }
  // Supplying known IDs also includes their settled status in summaries after another restart.
  const ids = options.outboxIds ?? outbox.listUnresolved().map(row => row.outboxId)
  for (const outboxId of new Set(ids)) {
    if (options.signal?.aborted) break
    let row = outbox.read(outboxId)
    if (!row) continue
    if (row.status === 'sent' || row.status === 'unverified') {
      const external = options.signal
      row = await outbox.recover(outboxId, (attempt, signal) =>
        verifier(attempt, external ? AbortSignal.any([external, signal]) : signal))
    }
    const base = { outboxId, status: row.status }
    switch (row.status) {
      case 'acked':
        summary.acked.push({ ...base, ...(row.nativeTurnId ? { nativeTurnId: row.nativeTurnId } : {}),
          reason: '已确认原生回合收到本次投递。', nextStep: '继续处理原生回合，不要重发。' })
        break
      case 'failed_not_sent':
        if (row.attempts < row.maxAttempts) {
          summary.retriable.push({ ...base, reason: '已确认旧投递未送达且无法再写入。',
            nextStep: '按剩余预算和当前授权显式重试；不会自动重发。' })
        } else {
          summary.exhausted.push({ ...base, reason: '已确认未送达，但重试预算已经耗尽。',
            nextStep: '人工核对原生会话并决定下一步；不要重发此投递。' })
        }
        break
      case 'sent':
      case 'unverified': {
        const failure = row.lastError?.reason
        const [reason, nextStep] = failure === 'verification_failed' || failure === 'verification_timeout'
          || failure === 'receipt_mismatch' ? unknownSteps[failure] : unknownSteps.ambiguous
        summary.unverified.push({ ...base, reason, nextStep })
      }
    }
  }
  return summary
}
