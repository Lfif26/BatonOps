import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { Store, id, nonempty, now, redact } from './store.ts'
import { git } from './git.ts'
import { assertSharedReadonlyBaseline, isSharedReadonly } from './isolation-policy.ts'
import type { Profile } from './contracts.ts'

export const TRANSITION_MODES = ['now', 'after', 'fork'] as const
export type TransitionMode = (typeof TRANSITION_MODES)[number]
export type TransitionStatus = 'waiting' | 'stopping' | 'ready' | 'creating_fork' | 'starting' | 'completed' | 'failed' | 'cancelled'

export const TRANSITION_FINAL_STATES = new Set<TransitionStatus>(['completed', 'failed', 'cancelled'])
const ACTIVE_RUN_STATES = new Set(['starting', 'running', 'waiting_user', 'waiting_input', 'stopping'])
const ACTIVE_TRANSITION_STATES = ['waiting', 'stopping', 'ready', 'creating_fork', 'starting']
const MAX_NOTE = 4000
const MAX_REQUEST_ID = 240
const SNAPSHOT_ATTEMPTS = 4

export interface TransitionRequest {
  id: string
  fromRunId: string
  profileId: string
  mode: TransitionMode
  note?: string
  expectedRevision: number
  requestId: string
}

export interface TransitionPreviewRequest {
  id: string
  fromRunId: string
  note?: string
}

export interface TransitionSnapshotPlugin {
  id: string
  enabled?: boolean
  available?: boolean
  message?: string
}

/** Core.snapshot() 中交接控制器实际读取的字段。 */
export interface TransitionSnapshot {
  project?: {draining?: boolean; [key: string]: any}
  tasks?: Array<any>
  runs?: Array<any>
  profiles?: Array<Profile>
  plugins?: Array<TransitionSnapshotPlugin>
}

export interface TransitionGitSnapshot {
  sourceTaskId: string
  sourceRunId: string
  cwd: string
  branch: string
  target: string
  base: string
  head: string
  tree: string
  commit: string
  ref: string
  capturedAt: string
}

export interface TransitionStartInput {
  requestId: string
  transitionId: string
  mode: TransitionMode
  taskId: string
  sourceTaskId: string
  sourceRunId: string
  profileId: string
  expectedRevision: number
  note: string
  handoffPackage: unknown
  handoffText: string
  git: TransitionGitSnapshot
  fork: boolean
}

export interface TransitionStarted {
  taskId?: string
  runId: string
}

export interface TransitionStopInput {
  transitionId: string
  requestId: string
  taskId: string
  runId: string
}

export interface TransitionForkTask {
  title: string
  prompt: string
  acceptance: string
  profileId: string
  dependencies: string[]
  priority: number
  kind: 'worker'
  sourceTaskId: string
  requestId: string
  autoDispatch: false
}

export interface TransitionCreateForkInput {
  requestId: string
  transitionId: string
  sourceTask: any
  sourceRun: any
  profile: Profile
  git: TransitionGitSnapshot
  handoffPackage: unknown
  handoffText: string
  task: TransitionForkTask
}

/**
 * 主控回调。
 *
 * snapshot 必须是 Core.snapshot() 的当前结果；request 在开始时读取一次，
 * 正式派发前再读取一次，用来拒绝已关闭的配置和收尾中的项目。
 * start 必须以 requestId 为幂等键，并在目标 run 已存在时返回同一条记录。
 * stop 只终止来源 run，不撤销本交接；用户显式取消通过 onTaskCancelled 进入。
 * createFork 必须创建一张未自动派发的新工单，requestId 用于崩溃后重试去重。
 */
export interface TransitionPorts {
  snapshot(): TransitionSnapshot | Promise<TransitionSnapshot>
  handoffPackage(store: Store, task: any, run: any, note: string): unknown | Promise<unknown>
  formatHandoff(handoffPackage: unknown): string | Promise<string>
  start(input: TransitionStartInput): TransitionStarted | Promise<TransitionStarted>
  stop(input: TransitionStopInput): void | Promise<void>
  createFork(input: TransitionCreateForkInput): any | Promise<any>
  findStarted?(input: TransitionStartInput): TransitionStarted | null | Promise<TransitionStarted | null>
  cancelTask?(taskId: string, reason: string): void | Promise<void>
  /** 同一控制主体在正常停止、结束及重启恢复时应保留相同令牌。 */
  supervisorGuard?(taskId: string, runId: string): string | null
}

export interface TransitionPreview {
  package: unknown
  text: string
}

export interface TransitionView {
  id: string
  requestId: string
  sourceTaskId: string
  fromRunId: string
  profileId: string
  mode: TransitionMode
  note: string
  expectedRevision: number
  status: TransitionStatus
  targetTaskId: string | null
  targetRunId: string | null
  diagnostic: string
  git: TransitionGitSnapshot
  createdAt: string
  updatedAt: string
}

interface TransitionRow extends TransitionView {
  fingerprint: string
  supervisorToken: string | null
  packageData: string
  handoffText: string
  active: number
}

interface SourceContext {
  task: any
  run: any
  snapshotTask: any
  snapshotRun: any
  snapshot: TransitionSnapshot
}

function messageOf(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 8000)
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && typeof (error as any).code === 'string'
    ? (error as any).code
    : undefined
}

function cleanRequestId(value: unknown): string {
  const requestId = nonempty(value, '请求 ID')
  if (requestId.length > MAX_REQUEST_ID || /[\u0000-\u001f\u007f]/.test(requestId)) throw new Error('请求 ID 无效')
  return requestId
}

function cleanNote(value: unknown): string {
  if (value == null) return ''
  if (typeof value !== 'string') throw new Error('交接说明必须是文本')
  return redact(value.trim()).slice(0, MAX_NOTE)
}

function assertMode(value: unknown): TransitionMode {
  if (!TRANSITION_MODES.includes(value as TransitionMode)) throw new Error('交接方式必须是 now、after 或 fork')
  return value as TransitionMode
}

function fingerprint(input: TransitionRequest, note: string): string {
  return createHash('sha256').update(JSON.stringify([
    input.id, input.fromRunId, input.profileId, input.mode, note, input.expectedRevision
  ])).digest('hex')
}

function persistedJson(value: unknown, label: string): string {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch (error) {
    throw new Error(label + '无法持久化：' + messageOf(error))
  }
  if (text === undefined) throw new Error(label + '为空，无法持久化')
  return text
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

function present(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function rowFromDb(value: any): TransitionRow | null {
  if (!value) return null
  return {
    id: String(value.id),
    requestId: String(value.requestId),
    fingerprint: String(value.fingerprint),
    supervisorToken: value.supervisorToken == null ? null : String(value.supervisorToken),
    sourceTaskId: String(value.sourceTaskId),
    fromRunId: String(value.sourceRunId),
    profileId: String(value.profileId),
    mode: value.mode as TransitionMode,
    note: String(value.note ?? ''),
    expectedRevision: Number(value.sourceRevision),
    status: value.status as TransitionStatus,
    targetTaskId: value.targetTaskId == null ? null : String(value.targetTaskId),
    targetRunId: value.targetRunId == null ? null : String(value.targetRunId),
    diagnostic: String(value.diagnostic ?? ''),
    git: JSON.parse(String(value.git)),
    packageData: String(value.packageData),
    handoffText: String(value.handoffText ?? ''),
    active: Number(value.active) === 1 ? 1 : 0,
    createdAt: String(value.createdAt),
    updatedAt: String(value.updatedAt)
  }
}

function view(row: TransitionRow): TransitionView {
  return {
    id: row.id,
    requestId: row.requestId,
    sourceTaskId: row.sourceTaskId,
    fromRunId: row.fromRunId,
    profileId: row.profileId,
    mode: row.mode,
    note: row.note,
    expectedRevision: row.expectedRevision,
    status: row.status,
    targetTaskId: row.targetTaskId,
    targetRunId: row.targetRunId,
    diagnostic: row.diagnostic,
    git: {...row.git},
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/**
 * 持久、幂等的工单交接控制器。
 *
 * 控制器只负责状态机、来源校验、Git 快照和去重。Core 的启动、停止、创建工单
 * 以及结构化交接包都通过 TransitionPorts 注入，避免在此复制 Core 生命周期。
 */
export class TransitionControl {
  readonly store: Store
  readonly ports: TransitionPorts
  private stoppingInternally = new Set<string>()
  private startingInternally = new Set<string>()

  constructor(store: Store, ports: TransitionPorts) {
    this.store = store
    this.ports = ports
    this.ensureSchema()
  }

  /** 只读预览；不写数据库、不创建 run、不停止来源 Worker。 */
  async preview(input: TransitionPreviewRequest): Promise<TransitionPreview> {
    const context = await this.sourceContext(input.id, input.fromRunId)
    const note = cleanNote(input.note)
    const handoffPackage = await this.ports.handoffPackage(this.store, context.task, context.run, note)
    const text = await this.ports.formatHandoff(handoffPackage)
    if (typeof text !== 'string' || !text.trim()) throw new Error('交接包格式化结果为空')
    return {package: handoffPackage, text: redact(text).slice(0, 60000)}
  }

  /** task.handoff 的持久入口。同一个 requestId 永远返回第一次申请的状态。 */
  async request(input: TransitionRequest, authorize?: () => void): Promise<TransitionView> {
    const requestId = cleanRequestId(input?.requestId)
    const note = cleanNote(input?.note)
    const mode = assertMode(input?.mode)
    const normalized: TransitionRequest = {
      id: nonempty(input?.id, '工单 ID'),
      fromRunId: nonempty(input?.fromRunId, '来源执行 ID'),
      profileId: nonempty(input?.profileId, '执行配置'),
      mode,
      note,
      expectedRevision: input?.expectedRevision,
      requestId
    }
    if (!Number.isSafeInteger(normalized.expectedRevision)) throw new Error('需要工单版本，请刷新后重试')
    const wanted = fingerprint(normalized, note)

    const duplicate = this.byRequest(requestId)
    if (duplicate) {
      if (duplicate.fingerprint !== wanted) throw new Error('同一请求 ID 的参数已变化，请刷新交接预览后重试')
      return view(duplicate)
    }

    const supervisorToken = this.supervisorToken(normalized.id, normalized.fromRunId)
    const context = await this.sourceContext(normalized.id, normalized.fromRunId)
    if (context.task.revision !== normalized.expectedRevision) throw new Error('任务版本已变化，请刷新后重试')
    if (context.snapshot.project?.draining === true) throw new Error('项目正在收尾，暂不能交接')
    this.assertTargetProfile(context.snapshot, normalized.profileId)
    if (context.task.status === 'done' && mode !== 'fork') throw new Error('工单已验收，可派生独立工单')
    if (mode === 'fork' && typeof this.ports.createFork !== 'function') throw new Error('主控未配置派生工单入口')
    if (mode === 'now' && context.run.status === 'stopping') throw new Error('当前执行正在停止，请稍后')
    if (mode === 'after' && context.run.status === 'stopping') throw new Error('当前执行正在停止，请稍后')

    const active = this.activeForTask(normalized.id)
    if (active) throw new Error(active.requestId === requestId ? '重复的交接申请' : '已有交接申请在处理，请等待结果')

    authorize?.()
    const captured = await this.captureSourceSnapshot(context.task, context.run, id('H'))
    const handoffPackage = await this.ports.handoffPackage(this.store, context.task, context.run, note)
    const formatted = await this.ports.formatHandoff(handoffPackage)
    if (typeof formatted !== 'string' || !formatted.trim()) throw new Error('交接包格式化结果为空')
    const handoffText = redact(formatted).slice(0, 60000)

    const transitionId = id('H')
    captured.ref = 'refs/ao/handoffs/' + transitionId
    const at = now()
    const isLive = this.runIsLive(context.snapshot, context.run)
    const initialStatus: TransitionStatus = mode === 'fork' ? 'creating_fork'
      : isLive ? (mode === 'now' ? 'stopping' : 'waiting') : 'ready'

    const inserted = this.store.transaction(() => {
      authorize?.()
      const previous = this.byRequest(requestId)
      if (previous) return {exists: true, row: previous}
      if (this.supervisorToken(normalized.id, normalized.fromRunId) !== supervisorToken) {
        throw new Error('来源总控控制权已变化，未登记交接')
      }
      const busy = this.activeForTask(normalized.id)
      if (busy) throw new Error('已有交接申请在处理，请等待结果')
      this.store.db.prepare(`INSERT INTO transitions(
        id,requestId,fingerprint,sourceTaskId,sourceRunId,sourceRevision,mode,profileId,note,status,
        targetTaskId,targetRunId,git,packageData,handoffText,diagnostic,active,createdAt,updatedAt,supervisorToken
      ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,'',1,?,?,?)`).run(
        transitionId, requestId, wanted, normalized.id, normalized.fromRunId, normalized.expectedRevision,
        mode, normalized.profileId, note, initialStatus, JSON.stringify(captured),
        persistedJson(handoffPackage, '交接包'), handoffText, at, at, supervisorToken
      )
      this.store.event('handoff.requested', '已登记工单交接', normalized.id, normalized.fromRunId, {
        transitionId, requestId, mode, profileId: normalized.profileId, status: initialStatus
      })
      return {exists: false, row: this.byRequest(requestId)!}
    })

    if (inserted.exists) {
      if (inserted.row.fingerprint !== wanted) throw new Error('同一请求 ID 的参数已变化，请刷新交接预览后重试')
      return view(inserted.row)
    }

    try { this.pinSnapshot(captured) }
    catch (error) {
      this.fail(transitionId, messageOf(error))
      throw error
    }
    const currentTask = this.store.task(normalized.id)
    const currentRun = this.store.run(normalized.fromRunId)
    const cancelledByUser = (currentTask.status === 'cancelled' && context.task.status !== 'cancelled') ||
      (currentRun.status === 'stopping' && context.run.status !== 'stopping')
    if (cancelledByUser) {
      const row = this.byId(transitionId)!
      await this.revokeRow(row, '来源工单已取消，未派发交接')
      return this.view(transitionId)!
    }
    if (currentTask.status === 'done') {
      this.fail(transitionId, '工单在交接申请期间已验收，未派发')
      return this.view(transitionId)!
    }
    if (initialStatus === 'creating_fork') await this.createAndStartFork(transitionId)
    else if (initialStatus === 'stopping') {
      await this.stopForHandoff(transitionId)
      await this.continueWhenEnded(transitionId)
    }
    else if (initialStatus === 'ready') await this.dispatchReady(transitionId)
    else {
      this.store.event('handoff.queued', '交接将在来源执行终止后继续', normalized.id, normalized.fromRunId, {
        transitionId, mode
      })
      await this.continueWhenEnded(transitionId)
    }

    return this.view(transitionId)!
  }

  /** 在 Core.execute 的 finally 中、Worker 已写入终态且 live 已移除后调用。 */
  async onRunFinished(runId: string): Promise<void> {
    const rows = this.store.db.prepare(`SELECT * FROM transitions
      WHERE sourceRunId=? AND active=1 AND status IN (${ACTIVE_TRANSITION_STATES.map(() => '?').join(',')})`)
      .all(runId, ...ACTIVE_TRANSITION_STATES)
      .map(rowFromDb)
      .filter((row): row is TransitionRow => Boolean(row))
    for (const row of rows) await this.continueWhenEnded(row.id)
  }

  /**
   * 用户取消来源工单时调用。普通 task.cancel 必须进入这里；控制器为 now 主动停止
   * 来源时传入 transitionId，由控制器自己保留该交接。
   */
  async onTaskCancelled(taskId: string, transitionId?: string): Promise<void> {
    const rows = this.store.db.prepare(`SELECT * FROM transitions
      WHERE active=1 AND (sourceTaskId=? OR targetTaskId=?) ORDER BY rowid`)
      .all(taskId, taskId)
      .map(rowFromDb)
      .filter((row): row is TransitionRow => Boolean(row))
    for (const row of rows) {
      if (transitionId && row.id === transitionId && row.mode === 'now' && row.status === 'stopping') continue
      if (this.stoppingInternally.has(row.id) && row.mode === 'now' && row.status === 'stopping') continue
      await this.revokeRow(row, '来源工单已取消，未派发交接')
    }
  }

  /** 显式撤销单个交接，接受控制器 ID 或 UI requestId。 */
  async cancel(transitionOrRequestId: string, reason = '交接已取消'): Promise<TransitionView | null> {
    const row = this.byEither(nonempty(transitionOrRequestId, '交接 ID'))
    if (!row) return null
    if (row.active) await this.revokeRow(row, reason)
    return this.view(row.id)
  }

  /** 调度启动时调用；不调用 Store.recover()，那一步仍由 Core 构造器负责。 */
  async recover(): Promise<void> {
    const rows = this.store.db.prepare('SELECT * FROM transitions WHERE active=1 ORDER BY rowid')
      .all().map(rowFromDb).filter((row): row is TransitionRow => Boolean(row))
    for (const row of rows) {
      const current = this.byId(row.id)
      if (!current?.active) continue
      if (current.mode === 'fork') {
        if (current.status === 'creating_fork' || current.status === 'ready') await this.createAndStartFork(current.id)
        else if (current.status === 'starting') await this.resumeStarting(current.id)
        else await this.continueWhenEnded(current.id)
        continue
      }
      if (current.status === 'ready') await this.dispatchReady(current.id)
      else if (current.status === 'starting') await this.resumeStarting(current.id)
      else await this.continueWhenEnded(current.id)
    }
  }

  /** UI snapshot 使用；保留每张来源工单最近一次交接。 */
  taskViews(): Record<string, TransitionView> {
    const result: Record<string, TransitionView> = {}
    for (const row of this.store.db.prepare('SELECT * FROM transitions ORDER BY rowid').all().map(rowFromDb)) {
      if (row) result[row.sourceTaskId] = view(row)
    }
    return result
  }

  forTask(taskId: string): TransitionView | null {
    const row = this.store.db.prepare('SELECT * FROM transitions WHERE sourceTaskId=? ORDER BY rowid DESC LIMIT 1').get(taskId)
    return row ? view(rowFromDb(row)!) : null
  }

  view(transitionId: string): TransitionView | null {
    const row = this.byId(transitionId)
    return row ? view(row) : null
  }

  private ensureSchema() {
    this.store.db.exec([
      `CREATE TABLE IF NOT EXISTS transitions (
        id TEXT PRIMARY KEY,
        requestId TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        sourceTaskId TEXT NOT NULL,
        sourceRunId TEXT NOT NULL,
        sourceRevision INTEGER NOT NULL,
        mode TEXT NOT NULL,
        profileId TEXT NOT NULL,
        note TEXT NOT NULL,
        status TEXT NOT NULL,
        targetTaskId TEXT,
        targetRunId TEXT,
        git TEXT NOT NULL,
        packageData TEXT NOT NULL,
        handoffText TEXT NOT NULL,
        diagnostic TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        supervisorToken TEXT
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS transitions_active_source ON transitions(sourceTaskId) WHERE active=1',
      'CREATE INDEX IF NOT EXISTS transitions_source_run ON transitions(sourceRunId,status)'
    ].join(';'))
    this.store.transaction(() => {
      if (!this.store.db.prepare('PRAGMA table_info(transitions)').all().some(column => column.name === 'supervisorToken')) {
        this.store.db.exec('ALTER TABLE transitions ADD COLUMN supervisorToken TEXT')
      }
    })
  }

  private supervisorToken(taskId: string, runId: string): string | null {
    return this.ports.supervisorGuard?.(taskId, runId) ?? null
  }

  private verifySourceControl(row: TransitionRow): boolean {
    try {
      this.assertSourceControl(row)
      return true
    } catch (error) {
      this.fail(row.id, '未派发交接：' + messageOf(error))
      return false
    }
  }

  private assertSourceControl(row: TransitionRow) {
    let token: string | null
    try { token = this.supervisorToken(row.sourceTaskId, row.fromRunId) }
    catch (error) { throw new Error('来源总控控制权校验失败：' + messageOf(error)) }
    if (token === row.supervisorToken) return
    // Existing five-field receipts used the current binding revision in the fourth slot.
    // The lifecycle, task, Run and handoffRevision already identify their owner.
    if (token && row.supervisorToken) {
      let saved
      try { saved = JSON.parse(row.supervisorToken) } catch { /* opaque tokens require an exact match */ }
      if (Array.isArray(saved) && saved.length === 5 && (saved[3] === null || Number.isSafeInteger(saved[3])) &&
          Number.isSafeInteger(saved[4]) && token === JSON.stringify([saved[0],saved[1],saved[2],'handoff',saved[4]])) return
    }
    throw new Error('来源总控控制权已变化')
  }

  private byId(transitionId: string): TransitionRow | null {
    return rowFromDb(this.store.db.prepare('SELECT * FROM transitions WHERE id=?').get(transitionId))
  }

  private byRequest(requestId: string): TransitionRow | null {
    return rowFromDb(this.store.db.prepare('SELECT * FROM transitions WHERE requestId=?').get(requestId))
  }

  private byEither(value: string): TransitionRow | null {
    return rowFromDb(this.store.db.prepare('SELECT * FROM transitions WHERE id=? OR requestId=? ORDER BY rowid DESC LIMIT 1').get(value, value))
  }

  private activeForTask(taskId: string): TransitionRow | null {
    return rowFromDb(this.store.db.prepare('SELECT * FROM transitions WHERE sourceTaskId=? AND active=1 ORDER BY rowid DESC LIMIT 1').get(taskId))
  }

  private async sourceContext(taskId: string, runId: string): Promise<SourceContext> {
    const task = this.store.task(taskId)
    const run = this.store.run(runId)
    if (run.taskId !== task.id) throw new Error('所选执行不属于该工单')
    if (this.store.latest(task.id).id !== run.id) throw new Error('请选择该工单最新的执行')

    const snapshot = await this.ports.snapshot()
    const snapshotTask = Array.isArray(snapshot.tasks)
      ? snapshot.tasks.find((item: any) => String(item?.id) === String(task.id))
      : null
    if (!snapshotTask) throw new Error('任务不在最新看板中，请刷新后重试')
    const snapshotRun = Array.isArray(snapshot.runs)
      ? snapshot.runs.find((item: any) => String(item?.id) === String(run.id) && String(item?.taskId) === String(task.id))
      : null
    if (!snapshotRun) throw new Error('来源执行不在最新看板中，请刷新后重试')

    this.assertWorktree(this.store.root, run)
    return {task, run, snapshotTask, snapshotRun, snapshot}
  }

  private profileFrom(snapshot: TransitionSnapshot, profileId: string): Profile | null {
    return Array.isArray(snapshot.profiles)
      ? snapshot.profiles.find(item => String(item?.id) === String(profileId)) ?? null
      : null
  }

  private assertTargetProfile(snapshot: TransitionSnapshot, profileId: string): Profile {
    const profile = this.profileFrom(snapshot, profileId)
    if (!profile || !present(profile.adapter)) throw new Error('所选执行配置无效')
    const plugin = Array.isArray(snapshot.plugins)
      ? snapshot.plugins.find(item => String(item?.id) === String(profile.adapter))
      : null
    if (!plugin) throw new Error('执行插件未安装或未启用')
    if (plugin.enabled !== true) throw new Error('执行插件已关闭')
    if (plugin.available === false && plugin.message !== '待检测') throw new Error('执行插件不可用')
    if (profile.permissionMode != null && !['read-only', 'workspace-write'].includes(profile.permissionMode)) {
      throw new Error('执行权限无效')
    }
    return profile
  }

  private assertWorktree(root: string, run: any) {
    const cwd = present(run.cwd)
    if (!cwd) throw new Error('来源执行没有关联工作树，不能交接')
    const absolute = path.resolve(root, cwd)
    if (!within(root, absolute)) throw new Error('来源工作树不在项目目录内')
    if (!existsSync(absolute) || !statSync(absolute).isDirectory()) throw new Error('来源工作树目录不存在')
    if (git(absolute, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error('来源目录不是 Git 工作树')
    const common = path.resolve(absolute, git(absolute, ['rev-parse', '--git-common-dir']))
    const projectCommon = path.resolve(root, git(root, ['rev-parse', '--git-common-dir']))
    if (!samePath(common, projectCommon)) throw new Error('来源工作树不属于当前项目')
    if (present(run.target) && git(root, ['symbolic-ref', '--short', 'HEAD']) !== run.target) {
      throw new Error('项目当前分支已改变，请切回 ' + run.target)
    }
    const branch = git(absolute, ['symbolic-ref', '--short', 'HEAD'])
    if (run.branch && branch !== run.branch) throw new Error('来源工作树已切换分支，请核验后再交接')
  }

  private async captureSourceSnapshot(task: any, run: any, transitionId: string): Promise<TransitionGitSnapshot> {
    const root = this.store.root
    this.assertWorktree(root, run)
    const cwd = path.resolve(root, run.cwd)
    if (isSharedReadonly(run)) {
      // 共享只读只交接已提交的基线；项目根的暂存、未暂存和未跟踪内容不进入新工作树。
      const baseline = assertSharedReadonlyBaseline(root, run)
      const branch = git(cwd, ['symbolic-ref', '--short', 'HEAD'])
      if (run.branch && branch !== run.branch) throw new Error('来源工作树已切换分支')
      const head = git(cwd, ['rev-parse', 'HEAD'])
      if (head !== baseline.head) throw new Error('共享只读基线在交接读取时已变化')
      return {
        sourceTaskId: String(task.id), sourceRunId: String(run.id), cwd, branch,
        target: present(run.target), base: present(run.base) || head, head,
        tree: git(cwd, ['rev-parse', 'HEAD^{tree}']), commit: head, ref: '', capturedAt: now()
      }
    }
    let lastError: unknown
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
      const indexFile = path.join(root, '.ao', 'indexes', `handoff-${transitionId}-${attempt}-${Date.now()}.idx`)
      mkdirSync(path.dirname(indexFile), {recursive: true})
      const env = {...process.env, GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'}
      try {
        const branch = git(cwd, ['symbolic-ref', '--short', 'HEAD'])
        if (run.branch && branch !== run.branch) throw new Error('来源工作树已切换分支')
        const headBefore = git(cwd, ['rev-parse', 'HEAD'])
        git(cwd, ['--no-optional-locks', 'read-tree', 'HEAD'], env)
        git(cwd, ['--no-optional-locks', 'add', '-A', '--', '.'], env)
        const tree = git(cwd, ['--no-optional-locks', 'write-tree'], env)
        const head = git(cwd, ['rev-parse', 'HEAD'])
        if (head !== headBefore) throw new Error('来源执行在读取工作树时移动了 HEAD')
        const headTree = git(cwd, ['rev-parse', 'HEAD^{tree}'])
        const commit = tree === headTree ? head : git(cwd, [
          '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost',
          'commit-tree', tree, '-p', head, '-m', `保存交接工作树 ${task.id} / ${run.id}`
        ])
        return {
          sourceTaskId: String(task.id),
          sourceRunId: String(run.id),
          cwd,
          branch,
          target: present(run.target),
          base: present(run.base) || head,
          head,
          tree,
          commit,
          ref: '',
          capturedAt: now()
        }
      } catch (error) {
        lastError = error
      } finally {
        try { rmSync(indexFile, {force: true}) } catch { /* 临时索引清理失败不影响已取得的 tree。 */ }
      }
    }
    throw new Error('无法取得一致的工作树快照：' + messageOf(lastError))
  }

  private pinSnapshot(snapshot: TransitionGitSnapshot) {
    if (!snapshot.ref) return
    try { git(this.store.root, ['update-ref', snapshot.ref, snapshot.commit]) }
    catch (error) { throw new Error('无法保存交接快照引用：' + messageOf(error)) }
  }

  private runIsLive(snapshot: TransitionSnapshot, run: any): boolean {
    const current = Array.isArray(snapshot.runs)
      ? snapshot.runs.find((item: any) => String(item?.id) === String(run?.id))
      : null
    return current?.live === true || ACTIVE_RUN_STATES.has(String(run?.status))
  }

  private async stopForHandoff(transitionId: string) {
    const row = this.byId(transitionId)
    if (!row || !row.active || row.status !== 'stopping') return
    if (!this.verifySourceControl(row)) return
    this.stoppingInternally.add(row.id)
    try {
      await this.ports.stop({transitionId: row.id, requestId: row.requestId, taskId: row.sourceTaskId, runId: row.fromRunId})
      this.store.event('handoff.stopping', '已请求停止来源 Worker，待其真正结束后继续', row.sourceTaskId, row.fromRunId, {
        transitionId: row.id
      })
    } catch (error) {
      const current = this.store.run(row.fromRunId)
      if (!ACTIVE_RUN_STATES.has(String(current.status))) await this.continueWhenEnded(row.id)
      else this.fail(row.id, '停止来源执行失败：' + messageOf(error))
    } finally {
      this.stoppingInternally.delete(row.id)
    }
  }

  private async continueWhenEnded(transitionId: string) {
    const row = this.byId(transitionId)
    if (!row || !row.active || !['waiting', 'stopping'].includes(row.status)) {
      if (row?.active && row.status === 'ready') await this.dispatchReady(row.id)
      return
    }
    let snapshot: TransitionSnapshot
    try { snapshot = await this.ports.snapshot() }
    catch (error) { this.fail(row.id, '读取项目快照失败：' + messageOf(error)); return }
    if (!this.isWaitingForSource(row)) return
    const run = this.store.run(row.fromRunId)
    const snapshotRun = Array.isArray(snapshot.runs)
      ? snapshot.runs.find((item: any) => String(item?.id) === String(row.fromRunId))
      : null
    if (snapshotRun?.live === true || ACTIVE_RUN_STATES.has(String(run.status))) return

    try {
      const task = this.store.task(row.sourceTaskId)
      const captured = await this.captureSourceSnapshot(task, run, row.id)
      captured.ref = row.git.ref || ('refs/ao/handoffs/' + row.id)
      const handoffPackage = await this.ports.handoffPackage(this.store, task, run, row.note)
      const formatted = await this.ports.formatHandoff(handoffPackage)
      if (typeof formatted !== 'string' || !formatted.trim()) throw new Error('交接包格式化结果为空')
      const handoffText = redact(formatted).slice(0, 60000)
      const at = now()
      if (!this.isWaitingForSource(row)) return
      const changed = this.store.db.prepare(`UPDATE transitions
        SET status='ready',git=?,packageData=?,handoffText=?,diagnostic='',updatedAt=?
        WHERE id=? AND active=1 AND status IN ('waiting','stopping')`)
        .run(JSON.stringify(captured), persistedJson(handoffPackage, '交接包'), handoffText, at, row.id)
      if (changed.changes !== 1) return
      this.pinSnapshot(captured)
      this.store.event('handoff.ready', '来源执行已终止，交接可以继续', row.sourceTaskId, row.fromRunId, {
        transitionId: row.id, commit: captured.commit
      })
      await this.dispatchReady(row.id)
    } catch (error) {
      this.fail(row.id, '准备交接失败：' + messageOf(error))
    }
  }

  private isWaitingForSource(row: TransitionRow): boolean {
    const current = this.byId(row.id)
    return Boolean(current?.active && ['waiting', 'stopping'].includes(current.status) && this.verifySourceControl(current))
  }

  private startInput(row: TransitionRow, targetTaskId: string): TransitionStartInput {
    return {
      requestId: row.requestId,
      transitionId: row.id,
      mode: row.mode,
      taskId: targetTaskId,
      sourceTaskId: row.sourceTaskId,
      sourceRunId: row.fromRunId,
      profileId: row.profileId,
      expectedRevision: row.expectedRevision,
      note: row.note,
      handoffPackage: JSON.parse(row.packageData),
      handoffText: row.handoffText,
      git: {...row.git},
      fork: row.targetTaskId != null && row.targetTaskId !== row.sourceTaskId
    }
  }

  private async dispatchReady(transitionId: string) {
    const current = this.byId(transitionId)
    if (!current || !current.active || current.status !== 'ready') return
    const claimed = this.store.db.prepare(`UPDATE transitions SET status='starting',updatedAt=?
      WHERE id=? AND active=1 AND status='ready'`).run(now(), transitionId)
    if (claimed.changes !== 1) return
    const row = this.byId(transitionId)!
    let snapshot: TransitionSnapshot
    try { snapshot = await this.ports.snapshot() }
    catch (error) { this.fail(row.id, '派发前读取项目快照失败：' + messageOf(error)); return }
    if (snapshot.project?.draining === true) {
      this.store.db.prepare(`UPDATE transitions SET status='ready',diagnostic=?,updatedAt=?
        WHERE id=? AND active=1 AND status='starting'`).run('项目正在收尾，等待重启后继续交接', now(), row.id)
      this.store.event('handoff.waiting_project', '项目正在收尾，交接暂缓派发', row.sourceTaskId, row.fromRunId, {transitionId: row.id})
      return
    }
    if (row.git.target && git(this.store.root, ['symbolic-ref', '--short', 'HEAD']) !== row.git.target) {
      this.fail(row.id, '项目当前分支已改变，未派发交接')
      return
    }
    try { this.assertTargetProfile(snapshot, row.profileId) }
    catch (error) { this.fail(row.id, '所选执行配置不可用：' + messageOf(error)); return }
    await this.runStart(row)
  }

  private async resumeStarting(transitionId: string) {
    const row = this.byId(transitionId)
    if (!row || !row.active || row.status !== 'starting') return
    if (row.targetRunId) {
      const existing = this.store.db.prepare('SELECT 1 FROM runs WHERE id=?').get(row.targetRunId)
      if (existing) {
        this.complete(row, row.targetTaskId ?? row.sourceTaskId, row.targetRunId)
        return
      }
    }
    let snapshot: TransitionSnapshot
    try { snapshot = await this.ports.snapshot() }
    catch (error) { this.fail(row.id, '恢复交接时读取项目快照失败：' + messageOf(error)); return }
    if (snapshot.project?.draining === true) return
    if (row.git.target && git(this.store.root, ['symbolic-ref', '--short', 'HEAD']) !== row.git.target) {
      this.fail(row.id, '项目当前分支已改变，未恢复交接')
      return
    }
    try { this.assertTargetProfile(snapshot, row.profileId) }
    catch (error) { this.fail(row.id, '恢复交接时执行配置不可用：' + messageOf(error)); return }
    await this.runStart(row)
  }

  /** Core also checks this inside the transaction that reserves the target Run. */
  assertCanStart(transitionId: string) {
    const row = this.byId(transitionId)
    if (!row?.active || row.status !== 'starting') throw new Error('交接已结束或已撤销')
    this.assertSourceControl(row)
    if (row.mode === 'fork') return
    const task = this.store.task(row.sourceTaskId), run = this.store.latest(task.id)
    if (run.id !== row.fromRunId) throw new Error('来源工单已有更新的执行')
    if (row.mode !== 'after') return
    if (task.status === 'paused') throw new Error('来源工单已暂停')
    if (!['review', 'failed', 'blocked'].includes(task.status) ||
        !['succeeded', 'failed', 'quota_blocked', 'lost'].includes(run.status)) {
      throw new Error('来源工单已离开本轮自然收尾阶段')
    }
  }

  private async runStart(row: TransitionRow) {
    if (this.startingInternally.has(row.id)) return
    const targetTaskId = row.targetTaskId ?? row.sourceTaskId
    const input = this.startInput(row, targetTaskId)
    this.startingInternally.add(row.id)
    try {
      let result: TransitionStarted | null | undefined
      if (typeof this.ports.findStarted === 'function') result = await this.ports.findStarted(input)
      if (!result) {
        const current = this.byId(row.id)
        if (!current?.active || current.status !== 'starting') return
        this.assertCanStart(current.id)
        result = await this.ports.start(input)
      }
      await this.finishStart(row, targetTaskId, result)
    } catch (error) {
      if (errorCode(error) === 'AO_WAIT_CAPACITY') {
        this.deferForCapacity(row.id, error)
        return
      }
      try {
        if (typeof this.ports.findStarted === 'function') {
          const existing = await this.ports.findStarted(input)
          if (existing) {
            await this.finishStart(row, targetTaskId, existing)
            return
          }
        }
      } catch { /* 使用原始派发错误作为诊断。 */ }
      this.fail(row.id, '派发交接失败：' + messageOf(error))
    } finally {
      this.startingInternally.delete(row.id)
    }
  }

  /** Core 在并发名额释放或 pump 时调用；只处理持久化为 ready 的交接。 */
  async retryReady(): Promise<void> {
    const rows = this.store.db.prepare("SELECT id FROM transitions WHERE active=1 AND status='ready' ORDER BY rowid").all()
    for (const row of rows) await this.dispatchReady(String(row.id))
  }

  private deferForCapacity(transitionId: string, error: unknown) {
    const changed = this.store.db.prepare(`UPDATE transitions
      SET status='ready',diagnostic=?,updatedAt=?
      WHERE id=? AND active=1 AND status='starting'`).run(
      '并发名额已满，等待释放后继续：' + messageOf(error), now(), transitionId
    )
    if (changed.changes !== 1) return
    const row = this.byId(transitionId)
    if (!row) return
    this.store.event('handoff.capacity_wait', '并发名额已满，交接等待名额释放', row.sourceTaskId, row.fromRunId, {
      transitionId: row.id
    })
  }

  private async finishStart(row: TransitionRow, targetTaskId: string, result: TransitionStarted | null | undefined) {
    const runId = nonempty(result?.runId, '新执行 ID')
    const actualTaskId = result?.taskId ? String(result.taskId) : targetTaskId
    if (actualTaskId !== targetTaskId) throw new Error('新执行返回了错误的工单 ID')
    const completed = this.complete(row, actualTaskId, runId)
    if (completed || typeof this.ports.cancelTask !== 'function') return
    const latest = this.byId(row.id)
    if (latest && !latest.active && latest.status === 'cancelled' && this.store.latest(actualTaskId).id === runId) {
      try { await this.ports.cancelTask(actualTaskId, '交接在派发期间已取消') }
      catch { /* 交接撤销已经落盘。 */ }
    }
  }

  private complete(row: TransitionRow, targetTaskId: string, targetRunId: string): boolean {
    const at = now()
    const changed = this.store.db.prepare(`UPDATE transitions
      SET status='completed',targetTaskId=?,targetRunId=?,diagnostic='',active=0,updatedAt=?
      WHERE id=? AND active=1 AND status IN ('starting','creating_fork')`)
      .run(targetTaskId, targetRunId, at, row.id)
    if (changed.changes !== 1) return false
    this.store.event('handoff.started', '交接已创建独立执行', row.sourceTaskId, row.fromRunId, {
      transitionId: row.id, targetTaskId, targetRunId, mode: row.mode
    })
    return true
  }

  private async createAndStartFork(transitionId: string) {
    const row = this.byId(transitionId)
    if (!row || !row.active || !['creating_fork', 'ready'].includes(row.status)) return
    if (row.status === 'ready') {
      if (row.targetTaskId) await this.dispatchReady(row.id)
      return
    }
    try {
      const snapshot = await this.ports.snapshot()
      if (snapshot.project?.draining === true) {
        this.store.db.prepare(`UPDATE transitions SET diagnostic=?,updatedAt=?
          WHERE id=? AND active=1`).run('项目正在收尾，等待重启后继续派生', now(), row.id)
        return
      }
      const profile = this.assertTargetProfile(snapshot, row.profileId)
      const sourceTask = this.store.task(row.sourceTaskId)
      const sourceRun = this.store.run(row.fromRunId)
      let targetTaskId = row.targetTaskId
      if (!targetTaskId) {
        const current = this.byId(row.id)
        if (!current?.active || current.status !== 'creating_fork' || !this.verifySourceControl(current)) return
        const derived = await this.ports.createFork({
          requestId: 'handoff-fork:' + row.requestId,
          transitionId: row.id,
          sourceTask,
          sourceRun,
          profile,
          git: {...row.git},
          handoffPackage: JSON.parse(row.packageData),
          handoffText: row.handoffText,
          task: {
            title: String(sourceTask.title || sourceTask.id) + '（派生）',
            prompt: String(sourceTask.prompt ?? ''),
            acceptance: String(sourceTask.acceptance ?? ''),
            profileId: row.profileId,
            dependencies: [],
            priority: Number(sourceTask.priority) || 0,
            kind: 'worker',
            sourceTaskId: row.sourceTaskId,
            requestId: 'handoff-fork:' + row.requestId,
            autoDispatch: false
          }
        })
        targetTaskId = String(derived?.task?.id ?? derived?.id ?? '')
        if (!targetTaskId) throw new Error('派生工单入口没有返回工单 ID')
        const changed = this.store.db.prepare(`UPDATE transitions SET targetTaskId=?,status='ready',updatedAt=?
          WHERE id=? AND active=1 AND status IN ('creating_fork','ready')`).run(targetTaskId, now(), row.id)
        if (changed.changes !== 1) {
          const latest = this.byId(row.id)
          if (latest && !latest.active && latest.status === 'cancelled' && typeof this.ports.cancelTask === 'function') {
            try { await this.ports.cancelTask(targetTaskId, '交接已取消，派生工单未派发') }
            catch { /* 交接撤销已经落盘。 */ }
          }
          return
        }
        this.store.event('handoff.forked', '已创建独立派生工单', row.sourceTaskId, row.fromRunId, {
          transitionId: row.id, targetTaskId
        })
      } else {
        const changed = this.store.db.prepare(`UPDATE transitions SET status='ready',updatedAt=?
          WHERE id=? AND active=1 AND status='creating_fork'`).run(now(), row.id)
        if (changed.changes !== 1) return
      }
      await this.dispatchReady(row.id)
    } catch (error) {
      this.fail(row.id, '派生工单失败：' + messageOf(error))
    }
  }

  private async revokeRow(row: TransitionRow, reason: string) {
    const diagnostic = redact(reason).slice(0, 8000)
    const changed = this.store.db.prepare(`UPDATE transitions SET status='cancelled',diagnostic=?,active=0,updatedAt=?
      WHERE id=? AND active=1`).run(diagnostic, now(), row.id)
    if (changed.changes !== 1) return
    this.store.event('handoff.cancelled', diagnostic, row.sourceTaskId, row.fromRunId, {
      transitionId: row.id, targetTaskId: row.targetTaskId
    })
    if (row.mode === 'fork' && row.targetTaskId && !row.targetRunId && typeof this.ports.cancelTask === 'function') {
      try { await this.ports.cancelTask(row.targetTaskId, diagnostic) }
      catch { /* 取消交接必须先落盘；清理派生工单失败留在原任务状态中。 */ }
    }
  }

  private fail(transitionId: string, diagnostic: string) {
    const row = this.byId(transitionId)
    if (!row || !row.active) return
    const message = redact(diagnostic).slice(0, 8000)
    const changed = this.store.db.prepare(`UPDATE transitions SET status='failed',diagnostic=?,active=0,updatedAt=?
      WHERE id=? AND active=1`).run(message, now(), row.id)
    if (changed.changes !== 1) return
    this.store.event('handoff.failed', message, row.sourceTaskId, row.fromRunId, {transitionId: row.id})
  }
}
