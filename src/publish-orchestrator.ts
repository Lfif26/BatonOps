import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { gitAsync, GitAsyncError } from './git-async.ts'
import { createGitPublishAdapter, resolveCanonicalRepoId, type GitPublishAdapterOptions, type PreparedGitCandidate } from './git-publish-adapter.ts'
import { documentPathsFromGitDiff, documentSettings, recordDocumentPaths } from './document-jobs.ts'
import { listModules } from './modules.ts'
import { PublishJournal, type GitPublisher, type PreGitFailure, type PublishGrant,
  type PublishOperation, type PublishResult, type SqlRecorder } from './publish-journal.ts'
import { clipEventText, now, redact, type Store } from './store.ts'
import { redactSupervisorCredential } from './supervisor-credential.ts'
import { decodeStoredText, maskLegacyStoredTail, redactUrlUserinfo } from './snapshot-summary.ts'
import { manualBasis, RepositoryVerificationRequired, withVerificationLibraries,
  type ManualVerificationBinding } from './repository-verification.ts'

export type PublishRequest = Omit<PublishGrant, 'canonicalRepoId' | 'projectId'> & {summary?: string}

type MergedTreeIdentity = Readonly<{
  taskId: string
  runId: string
  reviewedRevision: string
  targetRef: string
  targetHead: string
  mergedTree: string
}>

export interface MergedTreeObservation extends MergedTreeIdentity {
  readonly sourceTree: string
  readonly sourceHead: string
  readonly forkBase?: string
}

type MergedTreeVerification = {ok: false} | ({ok: true} & MergedTreeIdentity)

export class MergedTreeVerificationRequired extends Error {
  readonly code = 'merged_tree_verification_required'
  constructor() {
    super('合并后的内容不同于已审阅版本，缺少对该目标提交和合并树的独立验证。请先将目标分支的最新变更纳入交付，重新审查并验证后再验收')
  }
}

export class PublicationPolicyRefused extends Error {
  readonly code = 'publication_policy_refused'
  constructor() { super('登记前发布策略或审查证据已变化，拒绝发布') }
}

export interface PublishOrchestratorOptions {
  /** The one authoritative project Store for this repository. The caller owns it. */
  store: Store
  projectLease?: DatabaseSync
  projectId: string
  /** Read the current trusted grant/binding; never derive authority from the request itself. */
  readBinding(grant: Readonly<PublishGrant>): Promise<PublishBinding | null> | PublishBinding | null
  /** Synchronous read-only SQL recheck before the first journal insert; never runs on replay. */
  checkFreshAdmission?(grant: Readonly<PublishGrant>): boolean
  /** Trusted host-side semantic verification; neither a merge preview nor a caller's assertion is a receipt. */
  // Core policy checks every materialized candidate. Only the narrow
  // unchanged-delivery exception can substitute for exact merged-tree review.
  checkCandidate?(observation: MergedTreeObservation): Promise<boolean>
  verifyMergedTree?(observation: MergedTreeObservation): Promise<MergedTreeVerification> | MergedTreeVerification
  /** Optional synchronous SQL-only hook run inside the acceptance transaction when the task transitions to done. */
  onTaskAccepted?(taskId: string, runId: string): void
  gitTimeoutMs?: number
  lockTimeoutMs?: number
  /** Isolated crash-test checkpoints; insideAcceptance must be synchronous. */
  faults?: {
    beforeCas?: NonNullable<GitPublishAdapterOptions['hooks']>['beforeCas']
    duringFinalWorktreeCheck?(): Promise<void> | void
    afterCas?: NonNullable<GitPublishAdapterOptions['hooks']>['afterCas']
    insideAcceptance?(): void
    beforeReceiptClear?(): void
    beforeBarrierRelease?(): void
  }
}

export interface PublishBinding {
  revision: number
  authorized: boolean
  forkBase?: string
}

type CheckedSource = {cwd: string; branch: string; kind: string; sourceTaskId: string | null; forkBase?: string}
type Preflight = {source: CheckedSource; prepared: PreparedGitCandidate; mergeConfig: string; documentPaths: string[]}
type PublicationFlight = {grant: Readonly<PublishGrant>; summary?: string; preflight?: Preflight | PreGitFailure;
  checkVerification?: () => void; checkWorktrees?: (duringCheck?: () => Promise<void> | void) => Promise<void>}
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const pathKey = (value: string) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value)
const unplug = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH',
  'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT', 'GIT_REPLACE_REF_BASE']
const readEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(unplug.map(name => [name, undefined])), GIT_NO_REPLACE_OBJECTS: '1',
}
const failed = (reason: PreGitFailure) => ({kind: 'failed_before_git', reason} as const)
const gitExit = (error: unknown, status: number) =>
  error instanceof GitAsyncError && error.code === 'GIT_FAILED' && error.exitCode === status
const hasText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
const workerBranch = (value: unknown): value is string =>
  hasText(value) && !value.startsWith('refs/') && !value.startsWith('-') && value !== 'HEAD'

/** Origin validation for sourced workers is performed by the trusted Core binding. */
export function isProjectPublicationTask(task: {kind?: unknown; sourceTaskId?: unknown}, forkBase?: string) {
  return task.kind === 'docs' || (task.kind === 'supervisor' && task.sourceTaskId == null)
    || (task.kind === 'worker' && (task.sourceTaskId == null || forkBase !== undefined))
}

/**
 * Prepare and validate outside the business SQLite write transaction. Journal
 * owns duplicate admission and repository exclusion. Adapter owns branch
 * guards, CAS, proof and recovery. Recovery of proven Git work deliberately
 * does not re-authorize the old grant.
 */
export function createPublishOrchestrator(options: PublishOrchestratorOptions) {
  const {store, projectId, readBinding, verifyMergedTree, onTaskAccepted, faults, gitTimeoutMs, lockTimeoutMs} = options
  if (!hasText(projectId) || typeof readBinding !== 'function') throw new TypeError('Publication requires a trusted project and binding reader.')
  const db = store.db
  const repoRoot = path.resolve(store.root)
  const git = async (...args: string[]) =>
    (await gitAsync(repoRoot, args, {env: readEnv, timeoutMs: gitTimeoutMs})).stdout.replace(/\r?\n$/, '')
  const flights = new AsyncLocalStorage<PublicationFlight>()
  const latestRun = (op: Readonly<PublishGrant>) =>
    db.prepare('SELECT id,status,cwd,branch,base,commitHash,isolation FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(op.taskId)
  const getTask = (op: Readonly<PublishGrant>) =>
    db.prepare('SELECT status,revision,kind,title,sourceTaskId FROM tasks WHERE id=?').get(op.taskId)

  // Inside the authority boundary, before any native ref transaction. Keep a
  // compact durable snapshot for recovery rather than reading a reopened
  // task's current title/settings and passing them off as the old delivery.
  function snapshotAcceptance(op: Readonly<PublishOperation>, checked: Preflight): boolean {
    if (db.isTransaction) return false
    return store.transaction(() => {
      const task = getTask(op)
      if (task?.status !== 'review' || task.revision !== op.taskRevision ||
          task.kind !== checked.source.kind || task.sourceTaskId !== checked.source.sourceTaskId ||
          latestRun(op)?.id !== op.runId) return false
      db.prepare('INSERT INTO publish_acceptance_origins(operationId,kind,sourceTaskId,documentPaths) VALUES(?,?,?,?)')
        .run(op.operationId, checked.source.kind, checked.source.sourceTaskId, JSON.stringify(checked.documentPaths))
      const summary = flights.getStore()?.summary
      if (summary !== undefined) db.prepare('INSERT INTO publish_acceptance_notes(operationId,summary) VALUES(?,?) '
        + 'ON CONFLICT(operationId) DO NOTHING').run(op.operationId, summary)
      // Docs acceptance records its files, but is not the origin of another docs job.
      if (task.kind !== 'worker') return true
      const docs = listModules(store).find(module => module.id === 'docs')
      if (!docs?.enabled) return true
      const trigger = docs.trigger
      if (!(typeof trigger === 'object' ? trigger.events.includes('task.accepted')
        : trigger === 'auto' || trigger === 'milestone')) return true
      const payload = {module: docs, settings: documentSettings(store), source: {
        id: op.taskId, title: redact(String(task.title)), operationId: op.operationId,
        deliveryKey: op.deliveryKey, taskRevision: op.taskRevision, runId: op.runId,
      }}
      db.prepare('INSERT INTO publish_document_intents(operationId,milestoneOnly,payload) VALUES(?,?,?) '
        + 'ON CONFLICT(operationId) DO NOTHING').run(op.operationId, trigger === 'milestone' ? 1 : 0,
          redactSupervisorCredential(JSON.stringify(payload)))
      return true
    })
  }


  async function readTrustedSource(op: Readonly<PublishGrant>): Promise<CheckedSource | null> {
    if (op.projectId !== projectId || db.isTransaction) return null
    const binding = await readBinding(op)
    const task = getTask(op)
    const run = latestRun(op)
    if (!binding || binding.authorized !== true || binding.revision !== op.bindingRevision
        || task?.status !== 'review' || task.revision !== op.taskRevision
        || !isProjectPublicationTask(task, binding.forkBase) || store.get('workflow.source.' + op.taskId)
        || run?.id !== op.runId || run.status !== 'succeeded' || run.commitHash !== null || run.isolation === 'shared-readonly'
        || !hasText(run.cwd) || !path.isAbsolute(run.cwd) || !workerBranch(run.branch)
        || (binding.forkBase ?? run.base) !== op.base) return null
    return {cwd: run.cwd, branch: run.branch, forkBase: binding.forkBase, kind: String(task.kind),
      sourceTaskId: task.sourceTaskId === null ? null : String(task.sourceTaskId)}
  }

  async function readMergeConfig(): Promise<string | null> {
    // External merge drivers are outside this semantic evidence contract.
    let config = ''
    try { config = await git('config', '--null', '--get-regexp', '^(merge\\.|core\\.attributesfile$)') }
    catch (error) { if (!gitExit(error, 1)) throw error }
    return config.split('\0').some(record => /^merge\..+\.driver(?:\n|$)/.test(record)) ? null : config
  }

  const adapter = createGitPublishAdapter({
    repoRoot, gitTimeoutMs, lockTimeoutMs,
    async isAuthorized(op) {
      const flight = flights.getStore()
      const checked = flight?.preflight
      if (!checked || typeof checked === 'string' || db.isTransaction
          || await readMergeConfig() !== checked.mergeConfig) return false
      await flight!.checkWorktrees!(faults?.duringFinalWorktreeCheck)
      const source = await readTrustedSource(op)
      return !!(source && pathKey(source.cwd) === pathKey(checked.source.cwd)
        && source.branch === checked.source.branch && source.forkBase === checked.source.forkBase
        && source.kind === checked.source.kind && source.sourceTaskId === checked.source.sourceTaskId
        && snapshotAcceptance(op, checked))
    },
    hooks: {beforeCas: faults?.beforeCas, afterCas: faults?.afterCas},
  })

  async function hasExactVerification(observation: MergedTreeObservation) {
    try {
      const evidence = await verifyMergedTree?.(observation)
      return evidence?.ok === true && evidence.taskId === observation.taskId
        && evidence.runId === observation.runId && evidence.reviewedRevision === observation.reviewedRevision
        && evidence.targetRef === observation.targetRef && evidence.targetHead === observation.targetHead
        && evidence.mergedTree === observation.mergedTree
    } catch { return false }
  }

  async function preparePublication(grant: Readonly<PublishGrant>): Promise<Preflight | PreGitFailure> {
    const checked: {source?: CheckedSource; mergeConfig?: string} = {}
    const prepared = await adapter.prepareCandidate(grant, async () => {
      const source = await readTrustedSource(grant)
      if (!source) return null
      const mergeConfig = await readMergeConfig()
      if (mergeConfig === null) return null
      checked.source = source
      checked.mergeConfig = mergeConfig
      return source
    })
    if (prepared.kind === 'failed_before_git') return prepared.reason
    const {source, mergeConfig} = checked
    if (!source || mergeConfig === undefined) return 'authorization_stale'
    const {targetRef, oldRef, mergedTree} = prepared.candidate
    const observation = Object.freeze({
      taskId: grant.taskId, runId: grant.runId, reviewedRevision: grant.sourceHead + '/' + grant.sourceTree,
      targetRef, targetHead: oldRef, mergedTree, sourceHead: grant.sourceHead, sourceTree: grant.sourceTree,
      ...(source.forkBase ? {forkBase: source.forkBase} : {}),
    })
    const unchangedDelivery = await options.checkCandidate?.(observation)
    if (mergedTree !== grant.sourceTree && unchangedDelivery !== true && !await hasExactVerification(observation))
      throw new MergedTreeVerificationRequired()
    // Derive the old docs.list path association from the immutable review
    // trees before admission. No worktree read or Git call is needed in SQL.
    const documentPaths = source.kind === 'docs' ? documentPathsFromGitDiff((await gitAsync(repoRoot,
      ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', grant.base, grant.sourceTree, '--'],
      {env: readEnv, timeoutMs: gitTimeoutMs, maxBytes: 20 * 1024 * 1024})).stdout) : []
    return {source, prepared, mergeConfig, documentPaths}
  }

  function hasPriorAdmission(grant: Readonly<PublishGrant>) {
    // Let the journal resolve request/delivery replays and repository barriers
    // first. None of these can start fresh Git work under this same lease.
    return !!db.prepare('SELECT 1 FROM publish_requests WHERE requestId=? AND operationId IS NOT NULL '
      + 'UNION ALL SELECT 1 FROM publish_operations WHERE canonicalRepoId=? AND ('
      + "stage IN ('prepared','git_committed','sql_recorded','needs_manual_verification') OR ("
      + "stage<>'failed_before_git' AND projectId=? AND taskId=? AND runId=? AND sourceTree=? AND targetBranch=?)) LIMIT 1")
      .get(grant.requestId, grant.canonicalRepoId, grant.projectId, grant.taskId, grant.runId, grant.sourceTree, grant.targetBranch)
  }

  function withVerification<T>(work: Parameters<typeof withVerificationLibraries<T>>[3]) {
    return withVerificationLibraries(adapter, store.publicationEvidence, options.projectLease, work)
  }

  const publisher: GitPublisher = {
    withRepositoryLock(repoId, work) {
      return adapter.withRepositoryLock(repoId, async () => {
        const flight = flights.getStore()
        // Materialize and verify the exact publishable candidate before any
        // journal admission, under the same lease as the eventual CAS.
        if (flight?.grant.canonicalRepoId === repoId && !hasPriorAdmission(flight.grant) && !await adapter.repositoryBarrier()) {
          return withVerification(async (recheck, checkWorktrees) => {
            flight.checkVerification = recheck
            flight.checkWorktrees = checkWorktrees
            flight.preflight = await preparePublication(flight.grant)
            return work()
          })
        }
        return work()
      })
    },
    beforeFreshAdmission() {
      const flight = flights.getStore()
      if (!flight?.checkVerification) throw new RepositoryVerificationRequired('缺少本次登记的仓库核验结果')
      flight.checkVerification()
      if (options.checkFreshAdmission) {
        try { if (options.checkFreshAdmission(flight.grant) === true) return }
        catch { /* an unavailable policy cannot authorize admission */ }
        throw new PublicationPolicyRefused()
      }
    },
    async beforeAdmission() {
      // This runs outside SQLite, after asynchronous candidate verification.
      // Replays have no preflight and keep their existing recovery path.
      await flights.getStore()?.checkWorktrees?.()
    },
    repositoryBarrier: adapter.repositoryBarrier,
    protectBarrier: adapter.protectBarrier,
    async releaseBarrier(op) {
      faults?.beforeBarrierRelease?.()
      return adapter.releaseBarrier(op)
    },
    inspectReceipt: adapter.inspectReceipt,
    async clearReceipt(receiptId, proof) {
      faults?.beforeReceiptClear?.()
      return adapter.clearReceipt(receiptId, proof)
    },
    async publish(op) {
      const flight = flights.getStore(), checked = flight?.preflight
      if (!flight || !checked || flight.grant.requestId !== op.requestId) return failed('authorization_stale')
      if (typeof checked === 'string') return failed(checked)
      try { return await checked.prepared.publish(op) }
      catch (error) {
        if (error instanceof RepositoryVerificationRequired) return failed('repository_verification_required')
        throw error
      }
    },
  }

  const recorder: SqlRecorder = {
    recordAcceptance(op, proof, sql) {
      if (op.projectId !== projectId || !db.isTransaction) throw new Error('Wrong project acceptance transaction.')
      const run = sql.prepare('SELECT taskId,commitHash FROM runs WHERE id=?').get(op.runId)
      if (!run || run.taskId !== op.taskId || run.commitHash !== null) {
        throw new Error('Unable to reconcile the exact published run; no acceptance was recorded.')
      }
      const at = now()
      // Proof establishes a historical Git fact, not authority over a current
      // task revision or a replacement run. Complete the old run's ledger
      // regardless of whether the current task-state CAS may still win.
      if (sql.prepare('UPDATE runs SET commitHash=?,updatedAt=? WHERE id=? AND taskId=? AND commitHash IS NULL')
        .run(proof.sourceCommit, at, op.runId, op.taskId).changes !== 1) {
        throw new Error('Publication run changed during acceptance.')
      }
      // Operations created by an older host could only be ordinary workers.
      const origin = sql.prepare('SELECT kind,sourceTaskId,documentPaths FROM publish_acceptance_origins WHERE operationId=?')
        .get(op.operationId)
      const kind = String(origin?.kind ?? 'worker')
      const transitioned = sql.prepare("UPDATE tasks SET status='done',updatedAt=? WHERE id=? "
        + "AND revision=? AND status='review' AND kind=? AND sourceTaskId IS ? "
        + 'AND (SELECT id FROM runs WHERE taskId=tasks.id ORDER BY rowid DESC LIMIT 1)=?')
        .run(at, op.taskId, op.taskRevision, kind, origin?.sourceTaskId ?? null, op.runId).changes === 1
      if (transitioned) onTaskAccepted?.(op.taskId, op.runId)
      if (kind === 'docs' && origin) {
        // The frozen origin and proven source commit remain historical facts
        // even if a newer task/Run owns current acceptance. Fill only missing
        // links on that path; the old origin + journal proof retain the exact
        // receipt independently of any newer current mapping.
        recordDocumentPaths(sql, op.taskId, JSON.parse(String(origin.documentPaths)), proof.sourceCommit, !transitioned)
      }

      // Store.event would invoke registered listeners while the transaction is
      // open. Keep this recorder a SQL-only sink; Core can dispatch after return.
      const insert = sql.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
      const changed = proof.oldRef !== proof.newRef
      const publication = {operationId: op.operationId, deliveryKey: op.deliveryKey, taskRevision: op.taskRevision,
        runId: op.runId, targetRef: proof.targetRef, oldRef: proof.oldRef, newRef: proof.newRef}
      const note = sql.prepare('SELECT summary FROM publish_acceptance_notes WHERE operationId=?').get(op.operationId)
      const summary = note === undefined ? undefined : maskLegacyStoredTail(String(note.summary))
      const accepted = insert.run(at, op.taskId, op.runId, 'task.accepted',
        transitioned ? (summary === undefined ? '已验收程序化发布' : clipEventText(summary, 20000))
          : '已补记历史 Git 发布，未验收当前工单',
        JSON.stringify({...publication, commit: proof.sourceCommit, merged: proof.newRef,
          projectCommit: proof.newRef, changed, mergedTree: proof.mergedTree,
          reviewedRevision: op.sourceHead + '/' + op.sourceTree, historicalOnly: !transitioned}))
      if (!transitioned) {
        const current = getTask(op)
        const currentRun = latestRun(op)
        insert.run(at, op.taskId, op.runId, 'publish.reconciled_stale_task',
          '旧版 Git 发布已补记；当前工单或 Run 已变化，保持原状',
          JSON.stringify({...publication, currentTaskRevision: current?.revision ?? null,
            currentTaskStatus: current?.status ?? null, currentRunId: currentRun?.id ?? null}))
      }

      let docJobKey: string | null = null
      const doc = sql.prepare('SELECT milestoneOnly,payload FROM publish_document_intents WHERE operationId=?')
        .get(op.operationId)
      // Pre-snapshot operations can still be reconciled, but never reconstruct
      // their document intent from a newer title or newer module settings.
      if (kind === 'worker' && doc && (changed || doc.milestoneOnly === 0)) {
        docJobKey = 'docs:publish:' + op.operationId
        const payload = JSON.parse(String(doc.payload))
        payload.source.commit = proof.newRef
        if (transitioned && summary !== undefined) payload.source.result = decodeStoredText(summary).slice(0, 18000)
        const job = sql.prepare("INSERT INTO moduleJobs(id,moduleId,sourceTaskId,payload,state,createdAt) "
          + "VALUES(?,'docs',?,?,'pending',?) ON CONFLICT(id) DO NOTHING")
          .run(docJobKey, op.taskId, JSON.stringify(payload), at)
        if (job.changes === 1) insert.run(at, op.taskId, null, 'docs.queued', '已登记文档更新',
          JSON.stringify({requestId: docJobKey, sourceEvent: 'task.accepted', operationId: op.operationId,
            taskRevision: op.taskRevision, runId: op.runId}))
      }
      faults?.insideAcceptance?.()
      return {acceptedEventId: Number(accepted.lastInsertRowid), docJobKey}
    },
  }
  const journal = new PublishJournal(db, publisher, recorder)
  db.exec('CREATE TABLE IF NOT EXISTS publish_document_intents (operationId TEXT NOT NULL PRIMARY KEY '
    + 'REFERENCES publish_operations(operationId), milestoneOnly INTEGER NOT NULL CHECK(milestoneOnly IN (0,1)), '
    + 'payload TEXT NOT NULL)')
  db.exec('CREATE TABLE IF NOT EXISTS publish_acceptance_notes (operationId TEXT NOT NULL PRIMARY KEY '
    + 'REFERENCES publish_operations(operationId), summary TEXT NOT NULL)')

  db.exec('CREATE TABLE IF NOT EXISTS publish_acceptance_origins (operationId TEXT NOT NULL PRIMARY KEY '
    + 'REFERENCES publish_operations(operationId), kind TEXT NOT NULL, sourceTaskId TEXT, documentPaths TEXT NOT NULL)')

  async function freezeGrant(request: PublishRequest) {
    // Copy before awaiting repository resolution; the approved request cannot
    // be changed by a caller while waiting on Git or the repository lease.
    const {requestId, taskId, taskRevision, runId, sourceHead, sourceTree, base, targetBranch,
      expectedTargetHead, bindingRevision, summary} = request
    if (!workerBranch(targetBranch) || ![sourceHead, sourceTree, base, expectedTargetHead]
      .every(value => typeof value === 'string' && oid.test(value))) {
      throw new TypeError('Publication requires an explicit target branch and exact target/source Git IDs.')
    }
    const canonicalRepoId = await resolveCanonicalRepoId(repoRoot)
    const safeSummary = summary === undefined ? undefined : clipEventText(summary, 20000)
    const grant = Object.freeze({requestId, canonicalRepoId, projectId, taskId, taskRevision, runId, sourceHead,
      sourceTree, base, targetBranch, expectedTargetHead, bindingRevision})
    return {grant, summary: safeSummary}
  }

  return {
    canonicalRepoId: resolveCanonicalRepoId,
    async publish(request: PublishRequest): Promise<PublishResult> {
      const flight = await freezeGrant(request)
      return flights.run(flight, () => journal.publish(flight.grant))
    },
    async acceptEmptyFork<T>(request: PublishRequest, record: (commit: string) => T): Promise<T | null> {
      const {grant} = await freezeGrant(request)
      return adapter.withRepositoryLock(grant.canonicalRepoId, async () => {
        // Never turn a pending or replayed publication into a no-write acceptance.
        if (hasPriorAdmission(grant) || await adapter.repositoryBarrier()) return null
        return withVerification(async (_recheck, checkWorktrees) => {
          const commit = await adapter.inspectEmptyFork(grant, () => readTrustedSource(grant))
          if (commit === null) return null
          await checkWorktrees()
          return record(commit)
        })
      })
    },
    async recordAcceptance<T>(record: () => T): Promise<T> {
      const repoId = await resolveCanonicalRepoId(repoRoot)
      return adapter.withRepositoryLock(repoId, () => withVerification(async (_recheck, checkWorktrees) => {
        await adapter.assertVerificationIdle()
        if (db.prepare("SELECT 1 FROM publish_operations WHERE stage NOT IN ('cleaned','failed_before_git') LIMIT 1").get()) {
          throw new RepositoryVerificationRequired('当前库尚有待恢复发布')
        }
        await checkWorktrees()
        return record()
      }))
    },
    async resolveManual(input: ManualVerificationBinding) {
      const {operationId, fingerprint, targetRef, oldRef, newRef} = input
      if (!hasText(operationId) || !/^[a-f0-9]{64}$/.test(fingerprint) ||
        !hasText(targetRef) || !oid.test(oldRef) || !oid.test(newRef)) throw new Error('人工核验绑定字段无效')
      const basis = redactUrlUserinfo(redact(manualBasis(input)))
      const repoId = await resolveCanonicalRepoId(repoRoot)
      return journal.resolveManual(repoId, projectId, Object.freeze({operationId, fingerprint, targetRef, oldRef, newRef, basis}))
    },
    async recoverPending(): Promise<PublishOperation[]> {
      const repoId = await resolveCanonicalRepoId(repoRoot)
      return flights.exit(() => journal.recoverPendingOperations(repoId))
    },
    inspectOperation(operationId: string): PublishOperation | null { return journal.getOperation(operationId) },
  }
}
