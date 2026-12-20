import { spawnSync } from 'node:child_process'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

/**
 * 只读工作树清单。
 *
 * 数据来源只有 `git worktree list --porcelain -z`。主仓和本项目 `.ao/worktrees/A-*`
 * 目录可以额外读取 `git status` 的已登记改动；外部工作树只保留 Git 登记信息，
 * 不读取目录内容，不扫描依赖，不执行 prune/remove，也不主动写入项目文件。
 * Git 读取命令统一使用 --no-optional-locks，避免可选索引刷新。
 */

export type WorktreeKind = 'main' | 'own' | 'external'
export type WorktreeDirty = 'clean' | 'dirty' | 'unknown'

export interface WorktreeTaskRef {
  id: string
  title?: string
  status?: string
}

export interface WorktreeRunRef {
  id: string
  taskId: string
  status: string
  cwd?: string
  updatedAt?: string
}

export interface WorktreeRecord {
  path: string
  head: string | null
  branch: string | null
  branchName: string | null
  detached: boolean
  bare: boolean
  locked: boolean
  lockReason: string
  prunable: boolean
  pruneReason: string
}

export interface WorktreeTaskSummary {
  id: string
  title: string
  status: string
}

export interface WorktreeRunSummary {
  id: string
  taskId: string
  status: string
  updatedAt: string
}

export interface WorktreeEntry extends WorktreeRecord {
  id: string
  kind: WorktreeKind
  insideProject: boolean
  displayPath: string
  present: boolean
  missing: boolean
  managed: boolean
  dirty: WorktreeDirty
  changedFiles: number | null
  task: WorktreeTaskSummary | null
  run: WorktreeRunSummary | null
  active: boolean
  historical: boolean
  protected: boolean
  reviewRequired: boolean
  reviewReasons: string[]
  note: string
  error: string
}

export interface WorktreeInventorySummary {
  total: number
  main: number
  own: number
  external: number
  locked: number
  missing: number
  prunable: number
  dirty: number
  unscanned: number
  active: number
  historical: number
  reviewRequired: number
}

export interface WorktreeInventory {
  version: 1
  ok: boolean
  error: string
  root: string
  generatedAt: string
  entries: WorktreeEntry[]
  summary: WorktreeInventorySummary
}

export interface WorktreeInventoryInput {
  root: string
  tasks?: WorktreeTaskRef[]
  runs?: WorktreeRunRef[]
  /** 只控制主仓和自有 A-* 工作树的 status；外部工作树永远不扫描。 */
  scanOwnStatus?: boolean
  timeoutMs?: number
  now?: Date
}

const ACTIVE_RUN_STATUSES = new Set(['starting', 'running', 'waiting_user', 'waiting_input', 'stopping'])
const OWN_PATTERN = /^A-.+$/i
const EMPTY_SUMMARY: WorktreeInventorySummary = {
  total: 0, main: 0, own: 0, external: 0, locked: 0, missing: 0, prunable: 0,
  dirty: 0, unscanned: 0, active: 0, historical: 0, reviewRequired: 0
}

function clip(value: unknown, max = 300): string {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  return text.length <= max ? text : text.slice(0, max) + '…'
}

function canonical(value: string): string {
  const absolute = path.resolve(value)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

function pathKey(value: string): string {
  const resolved = canonical(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right)
}

function relativeInside(root: string, target: string): string | null {
  const left = process.platform === 'win32' ? root.toLowerCase() : root
  const right = process.platform === 'win32' ? target.toLowerCase() : target
  const relative = path.relative(left, right)
  if (relative === '') return ''
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null
  return relative
}

function displayPath(root: string, target: string): string {
  const relative = path.relative(root, target)
  if (relative === '.') return '.'
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return relative === '' ? '.' : target
  }
  return relative.split(path.sep).join('/')
}

function gitError(result: ReturnType<typeof spawnSync>): string {
  const stderr = String(result.stderr ?? '').trim()
  const stdout = String(result.stdout ?? '').trim()
  const message = stderr || stdout || (result.error ? String((result.error as Error).message) : 'Git 读取失败')
  return clip(message.slice(-1600), 1600)
}

function runGit(cwd: string, args: string[], timeoutMs: number): {ok: boolean; stdout: string; error: string} {
  const result = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'}
  })
  if (result.error) return {ok: false, stdout: String(result.stdout ?? ''), error: gitError(result)}
  if (result.status !== 0) return {ok: false, stdout: String(result.stdout ?? ''), error: gitError(result)}
  return {ok: true, stdout: String(result.stdout ?? ''), error: ''}
}

/** 解析 NUL 分隔的 `git worktree list --porcelain -z`。空字段是记录分隔符。 */
export function parseWorktreePorcelainZ(raw: string): WorktreeRecord[] {
  const records: WorktreeRecord[] = []
  let current: WorktreeRecord | null = null

  const finish = () => {
    if (current?.path) records.push(current)
    current = null
  }

  for (const field of String(raw ?? '').split('\0')) {
    if (field === '') {
      finish()
      continue
    }
    if (field.startsWith('worktree ')) {
      finish()
      current = {
        path: field.slice('worktree '.length),
        head: null,
        branch: null,
        branchName: null,
        detached: false,
        bare: false,
        locked: false,
        lockReason: '',
        prunable: false,
        pruneReason: ''
      }
      continue
    }
    if (!current) continue
    if (field.startsWith('HEAD ')) {
      current.head = field.slice('HEAD '.length).trim() || null
    } else if (field.startsWith('branch ')) {
      current.branch = field.slice('branch '.length).trim() || null
      current.branchName = current.branch?.replace(/^refs\/heads\//, '') ?? null
    } else if (field === 'detached') {
      current.detached = true
    } else if (field === 'bare') {
      current.bare = true
    } else if (field === 'locked' || field.startsWith('locked ')) {
      current.locked = true
      current.lockReason = field.slice('locked'.length).trim()
    } else if (field === 'prunable' || field.startsWith('prunable ')) {
      current.prunable = true
      current.pruneReason = field.slice('prunable'.length).trim()
    }
  }
  finish()
  return records
}

function classify(root: string, worktreePath: string): {kind: WorktreeKind; insideProject: boolean} {
  if (samePath(root, worktreePath)) return {kind: 'main', insideProject: true}
  const relative = relativeInside(root, worktreePath)
  if (relative === null) return {kind: 'external', insideProject: false}
  const segments = relative.split(path.sep)
  if (segments.length === 3 && segments[0].toLowerCase() === '.ao' &&
      segments[1].toLowerCase() === 'worktrees' && OWN_PATTERN.test(segments[2])) {
    return {kind: 'own', insideProject: true}
  }
  return {kind: 'external', insideProject: true}
}

function countStatusEntries(raw: string): number {
  const fields = String(raw ?? '').split('\0')
  let count = 0
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (!field || field.length < 4) continue
    const code = field.slice(0, 2)
    if (!/^[ MADRCUT?!]{2}$/.test(code)) continue
    count += 1
    if (code[0] === 'R' || code[0] === 'C') index += 1
  }
  return count
}

function statusOf(worktreePath: string, timeoutMs: number): {dirty: WorktreeDirty; changedFiles: number | null; error: string} {
  const result = runGit(worktreePath, [
    '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=normal'
  ], timeoutMs)
  if (!result.ok) return {dirty: 'unknown', changedFiles: null, error: result.error}
  const changedFiles = countStatusEntries(result.stdout)
  return {dirty: changedFiles ? 'dirty' : 'clean', changedFiles, error: ''}
}

function timeOf(value: unknown): number {
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function taskSummary(value: any): WorktreeTaskSummary | null {
  if (!value || typeof value.id !== 'string' || !value.id) return null
  return {
    id: value.id,
    title: clip(value.title ?? value.id, 300),
    status: clip(value.status ?? 'unknown', 80)
  }
}

function runSummary(value: any): WorktreeRunSummary | null {
  if (!value || typeof value.id !== 'string' || !value.id) return null
  return {
    id: value.id,
    taskId: clip(value.taskId ?? '', 120),
    status: clip(value.status ?? 'unknown', 80),
    updatedAt: clip(value.updatedAt ?? value.startedAt ?? '', 80)
  }
}

function emptyInventory(root: string, error: string, now: Date): WorktreeInventory {
  return {
    version: 1,
    ok: false,
    error,
    root,
    generatedAt: now.toISOString(),
    entries: [],
    summary: {...EMPTY_SUMMARY}
  }
}

function summarize(entries: WorktreeEntry[]): WorktreeInventorySummary {
  const summary = {...EMPTY_SUMMARY}
  summary.total = entries.length
  for (const entry of entries) {
    summary[entry.kind] += 1
    if (entry.locked) summary.locked += 1
    if (entry.missing) summary.missing += 1
    if (entry.prunable) summary.prunable += 1
    if (entry.dirty === 'dirty') summary.dirty += 1
    if (entry.dirty === 'unknown') summary.unscanned += 1
    if (entry.active) summary.active += 1
    if (entry.historical) summary.historical += 1
    if (entry.reviewRequired) summary.reviewRequired += 1
  }
  return summary
}

/** 只读快照。任何 Git 失败都通过 ok/error 返回，不抛出，也不改动工作树。 */
export function worktreeInventory(input: WorktreeInventoryInput): WorktreeInventory {
  const now = input?.now instanceof Date && !Number.isNaN(input.now.valueOf()) ? input.now : new Date()
  const timeoutMs = Number.isSafeInteger(input?.timeoutMs) ? Math.min(60000, Math.max(1000, Number(input.timeoutMs))) : 12000
  if (!input || typeof input.root !== 'string' || !input.root.trim()) {
    return emptyInventory('', '需要项目根目录', now)
  }
  const requestedRoot = canonical(input.root)
  if (!existsSync(requestedRoot) || !statSync(requestedRoot).isDirectory()) {
    return emptyInventory(requestedRoot, '项目目录不存在或不可读取', now)
  }

  const top = runGit(requestedRoot, ['rev-parse', '--show-toplevel'], timeoutMs)
  if (!top.ok) return emptyInventory(requestedRoot, '不是 Git 工作树：' + top.error, now)
  const root = canonical(top.stdout.trim())
  const listed = runGit(root, ['-c', 'core.quotepath=false', 'worktree', 'list', '--porcelain', '-z'], timeoutMs)
  if (!listed.ok) return emptyInventory(root, '无法读取 Git 工作树：' + listed.error, now)

  const tasks = new Map<string, any>()
  for (const task of Array.isArray(input.tasks) ? input.tasks : []) {
    if (task && typeof task.id === 'string') tasks.set(task.id, task)
  }
  const runsByPath = new Map<string, any>()
  for (const run of Array.isArray(input.runs) ? input.runs : []) {
    if (!run || typeof run.cwd !== 'string' || !run.cwd.trim()) continue
    const key = pathKey(run.cwd)
    const previous = runsByPath.get(key)
    if (!previous || timeOf(run.updatedAt) > timeOf(previous.updatedAt)) runsByPath.set(key, run)
  }

  const scanOwnStatus = input.scanOwnStatus !== false
  const entries = parseWorktreePorcelainZ(listed.stdout).map((record): WorktreeEntry => {
    const worktreePath = canonical(record.path)
    const {kind, insideProject} = classify(root, worktreePath)
    let present = false, missing = false, error = ''
    try {
      present = statSync(worktreePath, {throwIfNoEntry:false})?.isDirectory() === true
      missing = !present
    } catch (cause) {
      error = '目录状态未测 · '+clip((cause as Error).message, 200)
    }
    const run = runsByPath.get(pathKey(worktreePath)) ?? null
    const task = run ? tasks.get(String(run.taskId)) ?? null : null
    const active = Boolean(run && ACTIVE_RUN_STATUSES.has(String(run.status)))
    const historical = kind !== 'main' && !active
    let dirty: WorktreeDirty = 'unknown'
    let changedFiles: number | null = null
    if (present && !record.bare && scanOwnStatus && (kind === 'main' || kind === 'own')) {
      const status = statusOf(worktreePath, timeoutMs)
      dirty = status.dirty
      changedFiles = status.changedFiles
      error = status.error
    }

    const reviewReasons: string[] = []
    if (record.locked) reviewReasons.push('Git 已锁定' + (record.lockReason ? '：' + clip(record.lockReason, 200) : ''))
    if (missing) reviewReasons.push('工作树目录缺失')
    if (record.prunable) reviewReasons.push('Git 标记可清理（未执行 prune）' + (record.pruneReason ? '：' + clip(record.pruneReason, 200) : ''))
    if (dirty === 'dirty') reviewReasons.push('有未提交改动，清理前需人工复核')
    if (dirty === 'unknown' && (kind === 'main' || kind === 'own')) reviewReasons.push('未提交状态未扫描')
    if (kind === 'external') reviewReasons.push('外部或未归类工作树，只显示 Git 登记信息')
    if (historical) reviewReasons.push(run ? '关联执行已结束，属于历史项' : '没有关联的当前执行，属于历史项')
    if (error) reviewReasons.push('未提交状态读取失败：' + clip(error, 200))

    const protectedEntry = kind === 'external' || record.locked || missing || record.prunable || dirty === 'dirty'
    const reviewRequired = kind === 'main' ? protectedEntry : protectedEntry || historical
    const note = kind === 'main'
      ? '主仓不纳入工作树回收。'
      : kind === 'own'
        ? '本项目 A-* 工单工作树；仅只读核对，不删除、不 prune。'
        : '外部或未归类工作树；未执行 status，未读取目录内容。'

    return {
      ...record,
      path: worktreePath,
      id: 'wt-' + createHash('sha256').update(pathKey(worktreePath)).digest('hex').slice(0, 12),
      kind,
      insideProject,
      displayPath: displayPath(root, worktreePath),
      present,
      missing,
      managed: kind === 'own',
      dirty,
      changedFiles,
      task: taskSummary(task),
      run: runSummary(run),
      active,
      historical,
      protected: protectedEntry,
      reviewRequired,
      reviewReasons: [...new Set(reviewReasons)],
      note,
      error
    }
  })

  const order: Record<WorktreeKind, number> = {main: 0, own: 1, external: 2}
  entries.sort((left, right) => order[left.kind] - order[right.kind] || left.displayPath.localeCompare(right.displayPath))
  return {
    version: 1,
    ok: true,
    error: '',
    root,
    generatedAt: now.toISOString(),
    entries,
    summary: summarize(entries)
  }
}

/** 只判断路径分类，供 UI 或接线方复用；不访问磁盘。 */
export function worktreeKind(root: string, worktreePath: string): WorktreeKind {
  return classify(path.resolve(root), path.resolve(worktreePath)).kind
}

// Historical worktrees can take seconds per Git status on Windows. Keep live IPC responsive.
export function readWorktreeInventory(input: WorktreeInventoryInput): Promise<WorktreeInventory> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {workerData: {operation: 'inventory', input}})
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error('工作树清单读取进程已退出 · '+code)))
  })
}

if (!isMainThread && workerData?.operation === 'inventory') {
  parentPort?.postMessage(worktreeInventory(workerData.input))
}
