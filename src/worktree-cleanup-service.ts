import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { createGitPublishAdapter } from './git-publish-adapter.ts'
import { ownsProjectLease, projectLease } from './ownership.ts'
import { publicationStatus, withVerificationLibraries } from './repository-verification.ts'
import type { Store } from './store.ts'
import path from 'node:path'
import {
  executeWorktreeCleanup,
  planWorktreeCleanup,
  validCleanupConfirmations,
  sharedPublicationPending,
  type CleanupRun,
  type CleanupTask,
  type WorktreeCleanupConfirmation,
  type WorktreeCleanupOutcome,
  type WorktreeCleanupPlan,
  type WorktreeCleanupState
} from './worktree-cleanup.ts'

const ACTIVE_RUN_STATUSES = new Set(['starting', 'running', 'waiting_user', 'waiting_input', 'stopping'])
const TERMINAL_TASK_STATUSES = new Set(['done', 'cancelled', 'superseded'])
// 与 Core.resume() 的可恢复条件保持一致：这些终态任务下的会话仍可续跑。
const RESUMABLE_TASK_STATUSES = new Set(['failed', 'blocked', 'review', 'cancelled', 'paused'])
const RESUMABLE_RUN_STATUSES = new Set(['lost', 'failed', 'cancelled', 'succeeded', 'quota_blocked'])
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

/** 只读取调度状态的 Store 子集，便于 Core/CLI 复用同一项目存储。 */
export interface WorktreeCleanupStore {
  root: string
  tasks(): any[]
  runs(): any[]
  db?: any
  publicationEvidence?: Store['publicationEvidence']
}

export interface ProjectWorktreeCleanupOptions {
  /** 默认使用 Store 的项目根目录。 */
  root?: string
  limit?: number
  offset?: number
  signal?: AbortSignal
  timeoutMs?: number
  /** Core 可注入当前真实存活 Run；不注入时按 Store 中的活动状态判断。 */
  liveRunIds?: Iterable<string> | (() => Iterable<string>)
  protectedPaths?: readonly {path: string; reason: string}[]
}

export interface ProjectWorktreeCleanupExecutionOptions extends ProjectWorktreeCleanupOptions {
  dryRun?: boolean
  lease?: DatabaseSync
  authorize?: () => void
}

function pathKey(file: string): string {
  const absolute = path.resolve(file)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right)
}

function resolveRoot(store: WorktreeCleanupStore, override?: string): string {
  const value = override ?? store?.root
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要项目存储根目录')
  if (!path.isAbsolute(value) || !samePath(value, store.root)) throw new Error('清理只能使用当前项目根目录')
  return path.resolve(value)
}

/** 静态可迭代对象固定为可重复读取的快照；函数保持每次现算。 */
function repeatableLiveRunSource(
  source: ProjectWorktreeCleanupOptions['liveRunIds']
): (() => Iterable<string>) | undefined {
  if (source === undefined) return undefined
  if (typeof source === 'function') return () => source()
  // 一次性 Generator/Iterator 只能读取一次，必须先物化，供逐项复核重复使用。
  const snapshot = new Set([...source].map(value => String(value)))
  return () => snapshot
}

function liveRunSet(source: ProjectWorktreeCleanupOptions['liveRunIds']): Set<string> {
  const values = typeof source === 'function' ? source() : source
  return new Set([...(values ?? [])].map(value => String(value)))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tableExists(store: WorktreeCleanupStore, table: string): boolean {
  const db = store.db
  if (!db || typeof db.prepare !== 'function') throw new Error('Store 未提供可读数据库')
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))
}

/**
 * 只有可选表且确认旧库没有该表时才把读取失败视为空。
 * 表存在但查询失败、库损坏、锁表或权限错误都必须抛出，交给调用方 fail-closed。
 */
function queryRows(store: WorktreeCleanupStore, table: string, sql: string, allowMissing = true): any[] {
  try {
    const db = store.db
    if (!db || typeof db.prepare !== 'function') throw new Error('Store 未提供可读数据库')
    return db.prepare(sql).all() ?? []
  } catch (error) {
    if (allowMissing && !tableExists(store, table)) return []
    throw new Error(`无法核实${table}状态：${errorText(error)}`)
  }
}

function pendingWorkflowSourceTasks(
  store: WorktreeCleanupStore,
  taskById: Map<string, any>,
  runs: readonly CleanupRun[]
): Set<string> {
  const sourcePrefix = 'workflow.source.'
  const basePrefix = 'workflow.base.'
  const taskIdByRunId = new Map(runs.map(run => [run.id, run.taskId]))
  const sources = new Set<string>()
  const linkedChildren = new Set<string>()
  const inheritedChildren = new Set<string>()
  const link = (childId: string, sourceId: unknown) => {
    if (typeof sourceId !== 'string' || !sourceId.trim()) return
    linkedChildren.add(childId)
    sources.add(sourceId.trim())
  }

  for (const [childId, task] of taskById) {
    if (TERMINAL_TASK_STATUSES.has(task.status)) continue
    link(childId, task.parentId)
    link(childId, task.sourceTaskId)
  }

  const rows = queryRows(store, 'config',
    "SELECT key, value FROM config WHERE key GLOB 'workflow.source.*' OR key GLOB 'workflow.base.*'", false)
  for (const {key, value} of rows) {
    const isSource = key.startsWith(sourcePrefix)
    const childId = key.slice(isSource ? sourcePrefix.length : basePrefix.length)
    const child = taskById.get(childId)
    if (!child || TERMINAL_TASK_STATUSES.has(child.status)) continue
    if (!isSource) {
      inheritedChildren.add(childId)
      continue
    }
    let source: {taskId?: unknown; runId?: unknown} | null
    try {
      source = JSON.parse(String(value))
    } catch (cause) {
      throw new Error('无法核实流程来源工单：' + key, {cause})
    }
    // 显式来源和来源 Run 的实际工单都可能关联到历史工作树。
    link(childId, source?.taskId)
    if (typeof source?.runId === 'string') link(childId, taskIdByRunId.get(source.runId.trim()))
    if (!linkedChildren.has(childId)) throw new Error('无法核实流程来源工单：' + key)
  }
  // workflow.base 只存 Git 快照，须通过子单字段或 workflow.source 定位工作树。
  for (const childId of inheritedChildren) {
    if (!linkedChildren.has(childId)) throw new Error('无法核实继承快照来源：' + basePrefix + childId)
  }
  return sources
}

function managedPath(root: string, file: string): boolean {
  return path.isAbsolute(file) && samePath(path.dirname(path.resolve(file)), path.join(root, '.ao', 'worktrees'))
}

function addArchive(
  target: {taskId: string; runId: string; head: string}[],
  seen: Set<string>,
  value: {taskId?: unknown; runId?: unknown; head?: unknown}
) {
  const taskId = typeof value.taskId === 'string' ? value.taskId.trim() : ''
  const runId = typeof value.runId === 'string' ? value.runId.trim() : ''
  const head = typeof value.head === 'string' ? value.head.trim().toLowerCase() : ''
  if (!taskId || !runId || !OBJECT_ID.test(head)) return
  const key = `${taskId}|${runId}|${head}`
  if (seen.has(key)) return
  seen.add(key)
  target.push({taskId, runId, head})
}

/** 每次调用都重新读取 Store 与工作树目录，供 plan 和逐项移除前的复核共用。 */
export function readProjectWorktreeState(
  store: WorktreeCleanupStore,
  options: ProjectWorktreeCleanupOptions = {}
): WorktreeCleanupState {
  const root = resolveRoot(store, options.root)
  const rawTasks = store.tasks()
  const rawRuns = store.runs()
  const live = liveRunSet(options.liveRunIds)

  const tasks: CleanupTask[] = rawTasks.map(task => ({
    id: String(task.id),
    status: String(task.status ?? ''),
    revision: task.revision,
    updatedAt: task.updatedAt,
    ...(task.reviewRequired === true ? {reviewRequired: true} : {}),
    ...(task.manual === true ? {manual: true} : {}),
    ...(task.frozen === true ? {frozen: true} : {})
  }))
  const taskById = new Map(rawTasks.map(task => [String(task.id), task]))

  const runs: CleanupRun[] = rawRuns.map(run => ({
    id: String(run.id),
    taskId: String(run.taskId),
    cwd: typeof run.cwd === 'string' ? run.cwd : undefined,
    status: String(run.status ?? ''),
    updatedAt: typeof run.updatedAt === 'string' ? run.updatedAt : undefined,
    sessionId: run.sessionId == null ? null : String(run.sessionId),
    active: ACTIVE_RUN_STATUSES.has(String(run.status)) || live.has(String(run.id)),
    ...(run.reviewRequired === true ? {reviewRequired: true} : {}),
    ...(run.manual === true ? {manual: true} : {}),
    ...(run.frozen === true ? {frozen: true} : {})
  }))

  const protections = new Map<string, {path: string; reasons: Set<string>}>()
  const protect = (file: unknown, reason: string) => {
    if (typeof file !== 'string' || !file.trim()) return
    const resolved = path.isAbsolute(file) ? file : path.resolve(root, file)
    const key = pathKey(resolved)
    const current = protections.get(key)
    if (current) current.reasons.add(reason)
    else protections.set(key, {path: path.resolve(resolved), reasons: new Set([reason])})
  }

  for (const item of options.protectedPaths ?? []) protect(item.path, item.reason)

  // 冻结树和人工树即使没有 Run 关联，也必须出现在计划保护清单中。
  try {
    const managed = path.join(root, '.ao', 'worktrees')
    for (const entry of readdirSync(managed, {withFileTypes: true})) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (/^A-/i.test(entry.name)) continue
      protect(path.join(managed, entry.name), 'frozen-or-manual-worktree')
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }

  const pendingApprovalRuns = new Set(
    queryRows(store, 'requests', 'SELECT DISTINCT runId FROM requests').map(row => String(row.runId))
  )
  const handoffTasks = new Set<string>()
  for (const row of queryRows(store, 'transitions', 'SELECT sourceTaskId,targetTaskId FROM transitions WHERE active=1')) {
    if (row.sourceTaskId != null) handoffTasks.add(String(row.sourceTaskId))
    if (row.targetTaskId != null) handoffTasks.add(String(row.targetTaskId))
  }
  const workflowSourceTasks = pendingWorkflowSourceTasks(store, taskById, runs)

  for (const run of rawRuns) {
    if (workflowSourceTasks.has(String(run.taskId))) protect(run.cwd, 'pending-workflow-source')
    if (typeof run.cwd !== 'string' || !path.isAbsolute(run.cwd)) continue
    const task = taskById.get(String(run.taskId))
    const status = String(task?.status ?? '')
    if (managedPath(root, run.cwd) &&
        (run.attemptId !== path.basename(run.cwd) || run.branch !== 'ao/' + path.basename(run.cwd).toLowerCase())) {
      protect(run.cwd, 'attempt-or-branch-mismatch')
    }
    if (managedPath(root, run.cwd) && !/^A-/.test(path.basename(run.cwd))) {
      protect(run.cwd, 'non-managed-worktree')
    }
    if (task?.requested) protect(run.cwd, 'dispatch-requested')
    if (!TERMINAL_TASK_STATUSES.has(status)) {
      protect(run.cwd, 'pending-task:' + (status || 'unknown'))
    }
    if (ACTIVE_RUN_STATUSES.has(String(run.status)) || live.has(String(run.id))) {
      protect(run.cwd, 'active-run')
    }
    // Core.resume() 仍允许恢复带非空 sessionId 的终态会话；清理计划与逐项复核都必须保护该工作树。
    if (RESUMABLE_TASK_STATUSES.has(status) && RESUMABLE_RUN_STATUSES.has(String(run.status)) &&
        run.sessionId && run.cwd) {
      protect(run.cwd, 'resumable-session')
    }
    if (pendingApprovalRuns.has(String(run.id))) protect(run.cwd, 'pending-approval')
    if (handoffTasks.has(String(run.taskId))) protect(run.cwd, 'pending-handoff')
  }

  const archivedDeliveries: {taskId: string; runId: string; head: string}[] = []
  const seenArchives = new Set<string>()
  for (const row of queryRows(store, 'events', "SELECT taskId,runId,data FROM events WHERE type='task.accepted'")) {
    let data: any
    try {
      data = JSON.parse(String(row.data ?? '{}'))
    } catch {
      continue
    }
    // 终态、分支名或普通合并都不构成归档；只接受明确的已改动验收记录。
    if (data?.changed !== true || data.historicalOnly === true ||
        ('historicalOnly' in data && data.historicalOnly !== false)) continue
    const head = [data.commit, data.projectCommit, data.merged]
      .find(value => typeof value === 'string' && OBJECT_ID.test(value))
    if (!head) continue
    addArchive(archivedDeliveries, seenArchives, {taskId: row.taskId, runId: row.runId, head})
  }

  return {
    tasks,
    runs,
    archivedDeliveries,
    repositoryBlock: pendingPublication(store),
    protectedPaths: [...protections.values()].map(item => ({path: item.path, reason: [...item.reasons].join('; ')}))
  }
}

// Unbound requests have no reliable task association. Never guess which tree
// they might recover. Completed request bindings persist as replay receipts.
function pendingPublication(store: WorktreeCleanupStore): string | undefined {
  const operations = tableExists(store, 'publish_operations')
  const requests = tableExists(store, 'publish_requests')
  if (!operations && !requests) return // Pre-journal Store, with GA-01 still mandatory.
  if (!operations || !requests) return 'publish-journal-incomplete'
  if (queryRows(store, 'publish_operations', "SELECT 1 FROM publish_operations WHERE stage IS NULL OR " +
      "stage NOT IN ('cleaned','failed_before_git') LIMIT 1", false).length) return 'pending-publish-operation'
  if (queryRows(store, 'publish_requests', 'SELECT 1 FROM publish_requests r LEFT JOIN publish_operations o ' +
      'ON r.operationId=o.operationId WHERE o.operationId IS NULL OR r.fingerprint IS NOT o.fingerprint LIMIT 1',
      false).length) return 'pending-publish-request'
}

// This is only an additional exclusion list, never an admission authority.
// publicationStatus (preview) / withVerificationLibraries (apply) verify the
// ledger, identities, generation and worktree births with GA-01 itself.
function credential(root: string) {
  const file = path.join(root, '.git', 'ao-verification.json')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2_000_000) throw Error('needs_manual_verification')
  const raw = readFileSync(file, 'utf8')
  const {generation, cleanWorktrees, libraries} = JSON.parse(raw)
  const protectedPaths = [
    ...cleanWorktrees.map((file: string) => ({path: file, reason: 'GA-01:credential-worktree'})),
    ...libraries.map(({directory}: {directory: string}) => ({path: path.dirname(directory), reason: 'GA-01:legacy-library'}))
  ]
  return {generation, protectedPaths, digest: createHash('sha256').update(raw).digest('hex')}
}

function bindCredential(state: WorktreeCleanupState, receipt: ReturnType<typeof credential>): WorktreeCleanupState {
  return {...state, verificationDigest: receipt.digest,
    protectedPaths: [...receipt.protectedPaths, ...(state.protectedPaths ?? [])]}
}

type Preview = {
  root: string; snapshot: WorktreeCleanupState; offset?: number; limit?: number; timeoutMs?: number
  selected?: WorktreeCleanupConfirmation[]
}

async function preview({root, snapshot, selected, ...page}: Preview) {
  // These gates are independent. A credential failure must not hide a
  // simultaneous journal hold or a repository-wide recovery barrier.
  const blocks = snapshot.repositoryBlock ? [snapshot.repositoryBlock] : []
  if (sharedPublicationPending(root)) blocks.push('shared-publish-barrier-or-receipt')
  let diagnostic = ''
  try {
    const receipt = credential(root)
    let status = await publicationStatus(root)
    // A short-lived Windows handle can delay disposal of GA-01's own WAL
    // copy. Only that cleanup error gets one new, independent verification.
    if (process.platform === 'win32' && status.phase === 'needs_manual_verification' &&
        /^(?:EPERM|ENOTEMPTY|EBUSY):.*(?:rmdir|unlink) /.test(status.reason ?? '') &&
        status.reason?.includes(path.join(tmpdir(), 'ao-wal-'))) {
      await new Promise(resolve => setTimeout(resolve, 100))
      status = await publicationStatus(root)
    }
    if (status.phase !== 'credential_checked') {
      diagnostic = /^(?:EPERM|ENOTEMPTY|EBUSY|ENOENT|EACCES):/.exec(status.reason ?? '')?.[0] ?? ''
      throw Error('needs_manual_verification')
    }
    if (status.generation !== receipt.generation || receipt.digest !== credential(root).digest) {
      throw Error('needs_manual_verification')
    }
    snapshot = bindCredential(snapshot, receipt)
  } catch { blocks.push('GA-01:' + diagnostic + 'needs_manual_verification') }
  snapshot.repositoryBlock = blocks.join('; ') || undefined
  const options = {root, readState: () => snapshot, ...page}
  return selected ? executeWorktreeCleanup(options, selected) : planWorktreeCleanup(options)
}

// Only a snapshot of the fields needed for ownership is transferred. No Store,
// writable capability, callback or deletion mode ever crosses this boundary.
if (!isMainThread && workerData?.operation === 'cleanup-preview') {
  preview(workerData.input).then(value => parentPort!.postMessage(value))
}

async function background<T>(input: Preview, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const parent = realpathSync.native(tmpdir())
  const scratch = await mkdtemp(path.join(parent, 'ao-preview-'))
  const identity = lstatSync(scratch, {bigint: true})
  if (!identity.isDirectory() || !identity.ino || path.dirname(scratch) !== parent ||
      realpathSync.native(scratch) !== scratch) throw Error('无法确认清理预检临时目录')
  try {
    signal?.throwIfAborted()
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {operation: 'cleanup-preview', input},
      env: {...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch}
    })
    const abort = () => { void worker.terminate() }
    signal?.addEventListener('abort', abort, {once: true})
    try {
      // Wait for exit even on cancellation: GA-01 can be copying a WAL in the
      // worker. Never remove scratch while it is still owned by that thread.
      return await new Promise<T>((resolve, reject) => {
        let result: T | undefined, failure: unknown
        worker.once('message', value => { result = value })
        worker.once('error', error => { failure = error })
        worker.once('exit', code => {
          if (signal?.aborted) reject(signal.reason)
          else if (code !== 0 || result === undefined) reject(failure ?? Error('工作树预检提前退出'))
          else resolve(result)
        })
      })
    } finally { signal?.removeEventListener('abort', abort) }
  } finally {
    const current = lstatSync(scratch, {bigint: true})
    if (!current.isDirectory() || current.ino !== identity.ino || current.dev !== identity.dev ||
        realpathSync.native(scratch) !== scratch) throw Error('清理预检临时目录身份已变化')
    await rm(scratch, {recursive: true, maxRetries: 12, retryDelay: 80})
  }
}

export async function planProjectWorktreeCleanup(
  store: WorktreeCleanupStore,
  options: ProjectWorktreeCleanupOptions = {}
): Promise<WorktreeCleanupPlan> {
  const {limit, offset, timeoutMs, signal} = options
  signal?.throwIfAborted()
  const root = resolveRoot(store, options.root)
  try {
    const snapshot = readProjectWorktreeState(store, options)
    const plan = await background<WorktreeCleanupPlan>({root, snapshot, limit, offset, timeoutMs}, signal)
    return {...plan, publicationLease: 'unknown-until-execute'}
  } catch (error) {
    signal?.throwIfAborted()
    return {version: 1, root, ok: false, error: errorText(error), candidates: [], protected: []}
  }
}

// A held publication/verification lease must reject, not queue a destructive
// request that could unexpectedly run when the owner eventually goes away.
// Probe only the existing dedicated lock DB; the adapter owns the actual lease.
function assertNotPublishing(root: string) {
  const file = path.join(root, '.git', 'ao-publish.lock.sqlite')
  const stat = lstatSync(file, {throwIfNoEntry: false})
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1) throw Error('unsafe publication lock')
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK') }
  finally { db.close() }
}

export async function executeProjectWorktreeCleanup(
  store: WorktreeCleanupStore,
  confirmations: readonly WorktreeCleanupConfirmation[],
  options: ProjectWorktreeCleanupExecutionOptions = {}
): Promise<WorktreeCleanupOutcome[]> {
  if (!validCleanupConfirmations(confirmations)) throw Error('需要来自清理计划的非空精确确认列表，不得重复')
  const selected = confirmations.map(({id, fingerprint}) => ({id, fingerprint}))
  const root = resolveRoot(store, options.root)
  const {timeoutMs, protectedPaths, signal, authorize, lease} = options
  const liveRunIds = repeatableLiveRunSource(options.liveRunIds)
  const read = () => readProjectWorktreeState(store, {root, liveRunIds, protectedPaths})
  const rejectAll = (reason: string): WorktreeCleanupOutcome[] => selected.map(({id}) => ({
    id, status: 'skipped', reasons: ['recheck_rejected', reason]
  }))
  signal?.throwIfAborted()
  let snapshot: WorktreeCleanupState
  try { snapshot = read() } catch { return rejectAll('verification-unavailable') }
  if (options.dryRun !== false) return background<WorktreeCleanupOutcome[]>({root, snapshot, selected, timeoutMs}, signal)
  authorize?.()
  const evidence = store.publicationEvidence
  if (!evidence || evidence.db !== store.db || !samePath(evidence.directory, path.join(root, '.ao')) ||
      store.db.isTransaction) return rejectAll('verification-unavailable')
  if (snapshot.repositoryBlock) return rejectAll(snapshot.repositoryBlock)
  const adapter = createGitPublishAdapter({repoRoot: root, lockTimeoutMs: 1})
  let guard: DatabaseSync | undefined
  let reason = 'repository-or-dispatcher-busy'
  try {
    const dispatcher = lease ?? (guard = projectLease(evidence.directory))
    if (!ownsProjectLease(dispatcher, evidence.directory)) return rejectAll(reason)
    const repo = await adapter.locateRepository()
    if (!samePath(repo.common, path.join(root, '.git')) || !samePath(repo.cwd, root)) return rejectAll('root-mismatch')
    if (sharedPublicationPending(root)) return rejectAll('shared-publish-barrier-or-receipt')
    assertNotPublishing(root)
    return await adapter.withRepositoryLock(repo.key, async () => {
      reason = 'shared-publish-barrier-or-receipt'
      await adapter.assertVerificationIdle()
      reason = 'GA-01:needs_manual_verification'
      return withVerificationLibraries(adapter, evidence, dispatcher, async recheck => {
        const receipt = credential(root)
        // The dispatcher lease excludes other Core instances. The last live
        // ownership read through git removal is synchronous on this Core, so
        // resume/dispatch/accept cannot interleave. B3 recovery and GA-01
        // share the enclosing repository lease. No Store write transaction.
        reason = 'verification-unavailable'
        const beforeRemove = () => {
          signal?.throwIfAborted()
          authorize?.()
          if (!ownsProjectLease(dispatcher, evidence.directory)) throw Error('dispatcher ownership changed')
          recheck()
          if (sharedPublicationPending(root)) throw Error('shared-publish-barrier-or-receipt')
        }
        return executeWorktreeCleanup({root, timeoutMs, beforeRemove,
          readState: () => bindCredential(read(), receipt)}, selected, {dryRun: false})
      })
    })
  } catch { return rejectAll(reason) }
  finally { guard?.close() }
}
