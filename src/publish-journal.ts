import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ManualVerificationBinding } from './repository-verification.ts'

export interface PublishGrant {
  requestId: string
  // The caller must resolve the real Git common dir (including aliases/case) before admission.
  canonicalRepoId: string
  projectId: string
  taskId: string
  taskRevision: number
  runId: string
  sourceHead: string
  sourceTree: string
  base: string
  targetBranch: string
  expectedTargetHead: string
  bindingRevision: number
}

export type PublishStage = 'prepared' | 'git_committed' | 'sql_recorded' | 'cleaned'
  | 'failed_before_git' | 'needs_manual_verification'

export type PreGitFailure = 'target_drift' | 'branch_changed' | 'dirty_worktree'
  | 'conflict' | 'unknown_lock' | 'authorization_stale' | 'no_commit_verified' | 'repository_verification_required'

export interface GitProof {
  operationId: string
  fingerprint: string
  targetRef: string
  oldRef: string
  newRef: string
  mergedTree: string
  sourceCommit: string
  receiptId: string
}

export interface AcceptanceResult {
  acceptedEventId: string | number
  docJobKey: string | null
}

export interface PublishProblem {
  code: PreGitFailure | 'receipt_mismatch' | 'git_commit_uncertain' | 'receipt_cleanup_uncertain'
  nextStep: string
}

export interface PublishOperation extends PublishGrant {
  operationId: string
  deliveryKey: string
  fingerprint: string
  stage: PublishStage
  gitProof: GitProof | null
  sqlResult: AcceptanceResult | null
  lastError: PublishProblem | null
  createdAt: string
  updatedAt: string
}

type Awaitable<T> = T | Promise<T>
export type GitPublishResult = { kind: 'committed'; proof: GitProof }
  // Only return this when the ref definitely was not changed by this operation.
  | { kind: 'failed_before_git'; reason: PreGitFailure }

export type GitInspection = { kind: 'committed'; proof: GitProof }
  // This is an affirmative check, not an inference from an absent receipt. An
  // unknown lock or unfinished worktree update may require kind: 'unknown'.
  | { kind: 'not_committed'; targetRef: string; targetHead: string }
  | { kind: 'unknown' }

export type RepositoryBarrierOwner = Pick<PublishOperation, 'operationId' | 'fingerprint'>

export interface GitPublisher {
  beforeAdmission?(): Awaitable<void>
  beforeFreshAdmission?(): void
  // The real adapter persists an exact owner in the Git common directory.
  // Simple/single-Store fixtures can omit the repository-level mechanism.
  repositoryBarrier?(): Awaitable<RepositoryBarrierOwner | null>
  protectBarrier?(operation: Readonly<PublishOperation>): Awaitable<void>
  releaseBarrier?(operation: Readonly<PublishOperation>): Awaitable<void>
  /**
   * Use the same crash-releasing repository lock for publication AND recovery,
   * including other processes with access to this common dir. Invoke work once
   * while exclusively held, and release it on return/error. Never break an
   * unknown Git lock. A provably single-owner host may be process-local.
   * publish/inspect/clear below run inside this scope, not under a second copy
   * of the same non-reentrant lock.
   */
  withRepositoryLock<T>(canonicalRepoId: string, work: () => Promise<T>): Promise<T>
  /**
   * Revalidate the grant and source/target identities (including symbolic
   * target branch) before the old-SHA CAS. Return committed only with a durable,
   * recoverable proof of this operation and after Git-side completion. If a CAS
   * may have succeeded, do not return failed_before_git, even if later I/O fails.
   */
  publish(operation: Readonly<PublishOperation>): Awaitable<GitPublishResult>
  inspectReceipt(operation: Readonly<PublishOperation>, expectedNewRef?: string): Awaitable<GitInspection>
  /**
   * Compare before deleting, by the exact receipt and operation. 'absent' must
   * be positively verified and is safe on a replay after successful removal;
   * 'mismatch' must not remove anything.
   */
  clearReceipt(receiptId: string, proof: Readonly<GitProof>): Awaitable<'cleared' | 'absent' | 'mismatch'>
}

export interface SqlRecorder {
  /**
   * Synchronous DB writes only: write run.commit, acceptance and eligible
   * document job on the supplied connection in the journal's open transaction.
   * Do not commit/rollback, start async work or perform external side effects.
   * Use operation.deliveryKey for business identity.
   */
  recordAcceptance(operation: Readonly<PublishOperation>, proof: Readonly<GitProof>,
    db: Pick<DatabaseSync, 'prepare'>): AcceptanceResult
}

export type PublishResult = { outcome: 'operation'; operation: PublishOperation }
  | { outcome: 'request_mismatch' | 'delivery_mismatch' }
  | { outcome: 'repository_blocked'; operationId: string }

const pendingStages = new Set<PublishStage>(['prepared', 'git_committed', 'sql_recorded'])
const preGitFailures = new Set<PreGitFailure>(['target_drift', 'branch_changed', 'dirty_worktree',
  'conflict', 'unknown_lock', 'authorization_stale', 'no_commit_verified', 'repository_verification_required'])
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const targetRef = (grant: PublishGrant) => 'refs/heads/' + grant.targetBranch
const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const hasText = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0')

function validated(grant: PublishGrant): PublishGrant {
  // Copy a fixed shape before starting asynchronous work. Never hash a caller's
  // arbitrary property order or let it mutate the grant while waiting for a lock.
  const { requestId, canonicalRepoId, projectId, taskId, taskRevision, runId, sourceHead,
    sourceTree, base, targetBranch, expectedTargetHead, bindingRevision } = grant
  if (![requestId, canonicalRepoId, projectId, taskId, runId].every(hasText)
      || ![sourceHead, sourceTree, base, expectedTargetHead].every(s => typeof s === 'string' && oid.test(s))
      || ![taskRevision, bindingRevision].every(n => Number.isSafeInteger(n) && n >= 0)
      || !hasText(targetBranch) || targetBranch === 'HEAD' || targetBranch.startsWith('-')
      || targetBranch.startsWith('refs/') || targetBranch.includes('..') || targetBranch.includes('@{')
      || targetBranch.endsWith('.') || /[\x00-\x20\x7f~^:?*\[\\]/.test(targetBranch)
      || targetBranch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new TypeError('Invalid publish grant')
  }
  return { requestId, canonicalRepoId, projectId, taskId, taskRevision, runId, sourceHead, sourceTree,
    base, targetBranch, expectedTargetHead, bindingRevision }
}

function keys(g: PublishGrant) {
  const delivery = [g.canonicalRepoId, g.projectId, g.taskId, g.runId, g.sourceTree, g.targetBranch]
  return {
    deliveryKey: hash(delivery),
    fingerprint: hash([...delivery, g.taskRevision, g.sourceHead, g.base, g.expectedTargetHead, g.bindingRevision]),
  }
}

function exactProof(op: PublishOperation, proof: GitProof | undefined): proof is GitProof {
  return !!proof && proof.operationId === op.operationId && proof.fingerprint === op.fingerprint
    && proof.targetRef === targetRef(op) && proof.oldRef === op.expectedTargetHead
    && [proof.newRef, proof.mergedTree, proof.sourceCommit].every(s => typeof s === 'string' && oid.test(s))
    && hasText(proof.receiptId)
}

function problem(code: PublishProblem['code']): PublishProblem {
  if (code === 'repository_verification_required') {
    return {code, nextStep: '仓库核验条件在 Git 写入前变化；请运行 ao publication-status 核对原库与凭证。'}
  }
  if (code === 'receipt_cleanup_uncertain') {
    return { code, nextStep: '验收已落账；核对持久回执 identity 后重试清理，不要重发 Git 或清除其他锁。' }
  }
  if (code === 'receipt_mismatch' || code === 'git_commit_uncertain') {
    return { code, nextStep: '核对操作 ID、完整指纹、预期旧 SHA、目标分支与 Git 持久回执；勿猜测补账、重发或清理未知锁。' }
  }
  return { code, nextStep: '确认当前授权、分支与目标 SHA，重新验证后使用新的请求 ID。' }
}

const localTails = new Map<string, Promise<void>>()
async function locallySerialized<T>(repo: string, work: () => Promise<T>): Promise<T> {
  const before = localTails.get(repo) ?? Promise.resolve()
  let release!: () => void
  const tail = new Promise<void>(resolve => { release = resolve })
  localTails.set(repo, tail)
  await before
  try { return await work() }
  finally {
    release()
    if (localTails.get(repo) === tail) localTails.delete(repo)
  }
}

type Row = Record<string, string | number | bigint | Uint8Array | null>
function unpack(row: Row): PublishOperation {
  const { gitProof, sqlResult, lastError, ...rest } = row
  return { ...rest,
    gitProof: gitProof === null ? null : JSON.parse(String(gitProof)),
    sqlResult: sqlResult === null ? null : JSON.parse(String(sqlResult)),
    lastError: lastError === null ? null : JSON.parse(String(lastError)),
  } as PublishOperation
}

/**
 * Store the journal in the same physical SQLite DB as acceptance data. Caller
 * owns the open connection and must not wrap these entry points in a transaction.
 * The repository adapter owns Git-specific CAS, receipts and cross-process lock.
 */
export class PublishJournal {
  private readonly db: DatabaseSync
  private readonly git: GitPublisher
  private readonly sql: SqlRecorder

  constructor(db: DatabaseSync, gitPublisher: GitPublisher, sqlRecorder: SqlRecorder) {
    this.db = db
    this.git = gitPublisher
    this.sql = sqlRecorder
    this.outsideTransaction()
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
    const backingFile = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file
    if (backingFile && (journalMode === 'off' || journalMode === 'memory')) {
      throw new Error('Publish journal requires crash-safe SQLite journaling')
    }
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS publish_operations (
        operationId TEXT NOT NULL PRIMARY KEY,
        requestId TEXT NOT NULL UNIQUE,
        deliveryKey TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        canonicalRepoId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        taskId TEXT NOT NULL,
        taskRevision INTEGER NOT NULL,
        runId TEXT NOT NULL,
        sourceHead TEXT NOT NULL,
        sourceTree TEXT NOT NULL,
        base TEXT NOT NULL,
        targetBranch TEXT NOT NULL,
        expectedTargetHead TEXT NOT NULL,
        bindingRevision INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('prepared','git_committed','sql_recorded','cleaned',
          'failed_before_git','needs_manual_verification')),
        gitProof TEXT,
        sqlResult TEXT,
        lastError TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS publish_unique_delivery ON publish_operations(deliveryKey)
        WHERE stage <> 'failed_before_git';
      CREATE UNIQUE INDEX IF NOT EXISTS publish_one_pending_repo ON publish_operations(canonicalRepoId)
        WHERE stage IN ('prepared','git_committed','sql_recorded','needs_manual_verification');
      CREATE TABLE IF NOT EXISTS publish_requests (
        requestId TEXT NOT NULL PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        operationId TEXT REFERENCES publish_operations(operationId)
      );
    `)
  }

  getOperation(operationId: string): PublishOperation | null {
    const row = this.db.prepare('SELECT * FROM publish_operations WHERE operationId = ?').get(operationId)
    return row ? unpack(row) : null
  }

  async publish(grant: PublishGrant): Promise<PublishResult> {
    this.outsideTransaction()
    const input = validated(grant)
    return this.withRepository(input.canonicalRepoId, async () => {
      const owner = await this.git.repositoryBarrier?.()
      if (owner) {
        const operation = this.getOperation(owner.operationId)
        const request = this.db.prepare('SELECT fingerprint,operationId FROM publish_requests WHERE requestId=?').get(input.requestId)
        if (request && request.fingerprint !== keys(input).fingerprint) return { outcome: 'request_mismatch' }
        if (operation?.fingerprint === owner.fingerprint && operation.fingerprint === keys(input).fingerprint &&
            (!request?.operationId || request.operationId === owner.operationId) && operation.stage !== 'failed_before_git') {
          return { outcome: 'operation', operation }
        }
        return { outcome: 'repository_blocked', operationId: owner.operationId }
      }
      await this.git.beforeAdmission?.()
      const admission = this.transaction(() => this.admit(input))
      if (admission.outcome !== 'operation') return admission
      const { operation, fresh } = admission
      // Never re-enter Git for a replay, especially for an ambiguous prepared row.
      if (!fresh) return { outcome: 'operation', operation }
      // The project row exists before the repository witness; no Git CAS is
      // allowed until that witness is durable under the same lease.
      await this.git.protectBarrier?.(Object.freeze({...operation}))
      return { outcome: 'operation', operation: await this.startGit(operation) }
    })
  }

  async recoverPendingOperations(canonicalRepoId?: string): Promise<PublishOperation[]> {
    this.outsideTransaction()
    // Reconcile a narrow crash window after terminal SQL but before the owner
    // witness was removed. Never inspect a sibling project's Store.
    if (canonicalRepoId && this.git.repositoryBarrier) {
      await this.withRepository(canonicalRepoId, async () => {
        const owner = await this.git.repositoryBarrier!()
        const op = owner ? this.getOperation(owner.operationId) : null
        if (op && op.fingerprint === owner?.fingerprint && op.canonicalRepoId === canonicalRepoId &&
            (op.stage === 'cleaned' || op.stage === 'failed_before_git')) {
          await this.git.releaseBarrier?.(Object.freeze({...op}))
        }
      })
    }
    const rows = this.db.prepare("SELECT operationId, canonicalRepoId FROM publish_operations "
      + "WHERE stage IN ('prepared','git_committed','sql_recorded','needs_manual_verification') ORDER BY createdAt, operationId").all()
    const recovered: PublishOperation[] = []
    for (const row of rows) {
      const operation = await this.withRepository(String(row.canonicalRepoId), async () => {
        // A live publish or another recovery may have finished while waiting.
        const current = this.getOperation(String(row.operationId))
        if (!current || (!pendingStages.has(current.stage) && current.stage !== 'needs_manual_verification')) return null
        this.outsideTransaction()
        const owner = await this.git.repositoryBarrier?.()
        if (owner && (owner.operationId !== current.operationId || owner.fingerprint !== current.fingerprint)) return null
        // Adopt an old pending journal row only from this Store. Old manual
        // rows are advertised, never automatically inspected or cleared.
        if (!owner) await this.git.protectBarrier?.(Object.freeze({...current}))
        if (current.stage === 'needs_manual_verification') return null
        return current.stage === 'prepared' ? this.recoverPrepared(current) : this.finish(current)
      })
      if (operation) recovered.push(operation)
    }
    return recovered
  }

  async resolveManual(repoId: string, projectId: string, binding: Readonly<ManualVerificationBinding>) {
    this.outsideTransaction()
    return this.withRepository(repoId, async () => {
      const op = this.getOperation(binding.operationId)
      if (!op || op.stage !== 'needs_manual_verification' || op.canonicalRepoId !== repoId ||
        op.projectId !== projectId || op.fingerprint !== binding.fingerprint ||
        targetRef(op) !== binding.targetRef || op.expectedTargetHead !== binding.oldRef) {
        throw new Error('人工核验与原发布操作的绑定不匹配')
      }
      const owner = await this.git.repositoryBarrier?.()
      if (owner?.operationId !== op.operationId || owner.fingerprint !== op.fingerprint) {
        throw new Error('无法证明仓库屏障属于该发布，请保留现场')
      }
      const evidence = await this.git.inspectReceipt(Object.freeze({...op}), binding.newRef)
      const proof = evidence.kind === 'committed' ? evidence.proof : undefined
      const committed = exactProof(op, proof) && proof.newRef === binding.newRef &&
        (!op.gitProof || Object.entries(proof).every(([field, value]) => op.gitProof![field as keyof GitProof] === value))
      const uncommitted = evidence.kind === 'not_committed' && !op.gitProof && !op.sqlResult &&
        evidence.targetRef === binding.targetRef && evidence.targetHead === binding.oldRef && binding.newRef === binding.oldRef
      if (!committed && !uncommitted) throw new Error('缺少与人工确认一致的持久 Git 回执或未提交证明')
      const next = this.transaction(() => {
        this.db.exec('CREATE TABLE IF NOT EXISTS publish_manual_verifications (seq INTEGER PRIMARY KEY, '
          + 'operationId TEXT NOT NULL REFERENCES publish_operations(operationId), at TEXT NOT NULL, '
          + 'binding TEXT NOT NULL, result TEXT NOT NULL)')
        const stage = uncommitted ? 'failed_before_git' : op.sqlResult ? 'sql_recorded' : 'git_committed'
        this.db.prepare('INSERT INTO publish_manual_verifications(operationId,at,binding,result) VALUES(?,?,?,?)')
          .run(op.operationId, new Date().toISOString(), JSON.stringify(binding), stage)
        return this.transition(op, stage, committed ? proof : null, op.sqlResult,
          uncommitted ? problem('no_commit_verified') : null)
      })
      return uncommitted ? this.releaseTerminal(next) : this.finish(next)
    })
  }

  private withRepository<T>(repo: string, work: () => Promise<T>) {
    return locallySerialized(repo, () => this.git.withRepositoryLock(repo, work))
  }

  private outsideTransaction() {
    if (this.db.isTransaction) throw new Error('Publish journal requires its own SQLite transaction')
  }

  private transaction<T>(work: () => T): T {
    this.outsideTransaction()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  private admit(grant: PublishGrant): Exclude<PublishResult, { outcome: 'operation' }>
    | { outcome: 'operation'; operation: PublishOperation; fresh: boolean } {
    const { fingerprint, deliveryKey } = keys(grant)
    const request = this.db.prepare('SELECT fingerprint, operationId FROM publish_requests WHERE requestId=?').get(grant.requestId)
    if (request && request.fingerprint !== fingerprint) return { outcome: 'request_mismatch' }
    if (request?.operationId) {
      const operation = this.getOperation(String(request.operationId))
      if (!operation) throw new Error('Publish request references a missing operation')
      return { outcome: 'operation', operation, fresh: false }
    }
    const sameDelivery = this.db.prepare("SELECT * FROM publish_operations WHERE deliveryKey=? AND stage<>'failed_before_git'").get(deliveryKey)
    const pending = this.db.prepare("SELECT operationId,stage FROM publish_operations "
      + "WHERE canonicalRepoId=? AND stage IN ('prepared','git_committed','sql_recorded','needs_manual_verification')").get(grant.canonicalRepoId)
    // A refused fresh request must not leave a half-bound admission behind.
    // Keep existing request replays and non-manual same-delivery deduplication.
    if (pending && (!sameDelivery || pending.stage === 'needs_manual_verification')) {
      return { outcome: 'repository_blocked', operationId: String(pending.operationId) }
    }
    if (!sameDelivery) this.git.beforeFreshAdmission?.()
    if (!request) {
      this.db.prepare('INSERT INTO publish_requests(requestId,fingerprint) VALUES(?,?)').run(grant.requestId, fingerprint)
    }
    if (sameDelivery) {
      const operation = unpack(sameDelivery)
      if (operation.fingerprint !== fingerprint) return { outcome: 'delivery_mismatch' }
      this.bind(grant.requestId, operation.operationId)
      return { outcome: 'operation', operation, fresh: false }
    }

    const operationId = randomUUID()
    const time = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO publish_operations (operationId,requestId,deliveryKey,fingerprint,canonicalRepoId,
        projectId,taskId,taskRevision,runId,sourceHead,sourceTree,base,targetBranch,
        expectedTargetHead,bindingRevision,stage,createdAt,updatedAt)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)
    `).run(operationId, grant.requestId, deliveryKey, fingerprint, grant.canonicalRepoId, grant.projectId,
      grant.taskId, grant.taskRevision, grant.runId, grant.sourceHead, grant.sourceTree, grant.base,
      grant.targetBranch, grant.expectedTargetHead, grant.bindingRevision, time, time)
    this.bind(grant.requestId, operationId)
    return { outcome: 'operation', operation: this.getOperation(operationId)!, fresh: true }
  }

  private bind(requestId: string, operationId: string) {
    this.db.prepare('UPDATE publish_requests SET operationId=? WHERE requestId=?').run(operationId, requestId)
  }

  // Expected stage is a defensive SQL CAS; repository exclusion is still
  // necessary to stop simultaneous Git operations and inspection of live work.
  private transition(op: PublishOperation, stage: PublishStage, proof = op.gitProof,
    result = op.sqlResult, error: PublishProblem | null = null) {
    const changed = this.db.prepare('UPDATE publish_operations SET stage=?,gitProof=?,sqlResult=?,'
      + 'lastError=?,updatedAt=? WHERE operationId=? AND stage=?').run(
      stage, proof ? JSON.stringify(proof) : null, result ? JSON.stringify(result) : null,
      error ? JSON.stringify(error) : null, new Date().toISOString(), op.operationId, op.stage)
    if (changed.changes !== 1) throw new Error('Publish operation stage drift')
    return this.getOperation(op.operationId)!
  }

  private mark(op: PublishOperation, stage: PublishStage, code: PublishProblem['code']) {
    return this.transaction(() => this.transition(op, stage, op.gitProof, op.sqlResult, problem(code)))
  }

  private storeProof(op: PublishOperation, proof: GitProof | undefined) {
    if (!exactProof(op, proof)) return this.mark(op, 'needs_manual_verification', 'receipt_mismatch')
    const { operationId, fingerprint, targetRef, oldRef, newRef, mergedTree, sourceCommit, receiptId } = proof
    return this.transaction(() => this.transition(op, 'git_committed',
      { operationId, fingerprint, targetRef, oldRef, newRef, mergedTree, sourceCommit, receiptId }))
  }

  private async releaseTerminal(op: PublishOperation) {
    await this.git.releaseBarrier?.(Object.freeze({...op}))
    return op
  }

  private async startGit(op: PublishOperation) {
    // Exceptions intentionally leave 'prepared': only inspection can disambiguate
    // a crash or unknown outcome. Do not retry the Git CAS blindly.
    const outcome = await this.git.publish(Object.freeze({ ...op }))
    if (outcome?.kind === 'failed_before_git' && preGitFailures.has(outcome.reason)) {
      return this.releaseTerminal(this.mark(op, 'failed_before_git', outcome.reason))
    }
    if (outcome?.kind !== 'committed') return this.mark(op, 'needs_manual_verification', 'git_commit_uncertain')
    return this.finish(this.storeProof(op, outcome.proof))
  }

  private async recoverPrepared(op: PublishOperation) {
    const evidence = await this.git.inspectReceipt(Object.freeze({ ...op }))
    if (evidence?.kind === 'committed') return this.finish(this.storeProof(op, evidence.proof))
    if (evidence?.kind === 'not_committed' && evidence.targetRef === targetRef(op)
        && evidence.targetHead === op.expectedTargetHead) return this.releaseTerminal(this.mark(op, 'failed_before_git', 'no_commit_verified'))
    return this.mark(op, 'needs_manual_verification', 'git_commit_uncertain')
  }

  private async finish(op: PublishOperation): Promise<PublishOperation> {
    if (op.stage === 'git_committed') {
      if (!exactProof(op, op.gitProof ?? undefined)) return this.mark(op, 'needs_manual_verification', 'receipt_mismatch')
      const proof = Object.freeze({ ...op.gitProof! })
      op = this.transaction(() => {
        const sql = { prepare: this.db.prepare.bind(this.db) }
        const business = this.sql.recordAcceptance(Object.freeze({ ...op, gitProof: proof }), proof, sql)
        if (!this.db.isTransaction || !business ||
            !(hasText(business.acceptedEventId) || Number.isSafeInteger(business.acceptedEventId))
            || !(business.docJobKey === null || hasText(business.docJobKey))) {
          throw new Error('Invalid transactional acceptance receipt')
        }
        return this.transition(op, 'sql_recorded', proof,
          { acceptedEventId: business.acceptedEventId, docJobKey: business.docJobKey })
      })
    }

    if (op.stage !== 'sql_recorded') return op
    if (!exactProof(op, op.gitProof ?? undefined)) {
      return this.mark(op, 'needs_manual_verification', 'receipt_cleanup_uncertain')
    }
    const proof = Object.freeze({ ...op.gitProof! })
    const status = await this.git.clearReceipt(proof.receiptId, proof)
    if (status !== 'cleared' && status !== 'absent') {
      return this.mark(op, 'needs_manual_verification', 'receipt_cleanup_uncertain')
    }
    return this.releaseTerminal(this.transaction(() => this.transition(op, 'cleaned')))
  }
}
