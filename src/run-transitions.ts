import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redact } from './store.ts'
import { inspectProjectRoot, isSharedReadonly } from './isolation-policy.ts'

/**
 * 工单交接数据规范（v1）
 *
 * handoffPackage(store, task, run, note) 只读取：
 *   - store.root
 *   - 传入的 task（或 store.task(id)）
 *   - 传入的 run（或 store.run(id)）
 * 不调用 store.tasks()/runs()/events()，因此不会把其他工单的数据带进交接包。
 *
 * 交接包固定字段：
 *   taskId, sourceRunId, title, goal, acceptance, profile, sessionId,
 *   worktree, gitStatus, changes, result, error, next, referencePaths,
 *   executions, roleIssues, failureEvidence
 *
 * 所有自由文本都会脱敏并截断；Git 只执行只读命令（--no-optional-locks），
 * 不写索引、不提交、不切换分支。路径只保留本工单工作树内的相对路径。
 * 历次执行、角色验收和失败证据只来自本工单的结构化记录，不扫描其他工单。
 */

export const HANDOFF_MODES = ['now', 'after', 'fork'] as const
export type HandoffMode = (typeof HANDOFF_MODES)[number]

export const HANDOFF_FIELDS = [
  'taskId',
  'sourceRunId',
  'title',
  'goal',
  'acceptance',
  'profile',
  'sessionId',
  'worktree',
  'gitStatus',
  'changes',
  'result',
  'error',
  'next',
  'referencePaths',
  'executions',
  'roleIssues',
  'failureEvidence'
] as const

export const HANDOFF_PROFILE_FIELDS = [
  'id',
  'name',
  'adapter',
  'provider',
  'model',
  'effort',
  'permissionMode',
  'isolation'
] as const

export const HANDOFF_LIMITS = Object.freeze({
  title: 500,
  goal: 8000,
  acceptance: 8000,
  sessionId: 300,
  result: 8000,
  error: 4000,
  next: 4000,
  note: 4000,
  path: 320,
  status: 4000,
  stat: 4000,
  diff: 12000,
  files: 100,
  referencePaths: 40,
  executions: 8,
  roleIssues: 4,
  rolePoints: 3,
  rolePoint: 500,
  failure: 1200,
  text: 30000
})

export interface HandoffProfile {
  id: string
  name?: string
  adapter?: string
  provider?: string
  model?: string
  effort?: string
  permissionMode?: string
}

export interface HandoffWorktree {
  sourceRunId: string
  path: string | null
  displayPath: string
  branch: string
  base: string
  target: string
  isolation?: string
  inheritedFrom: string
  inheritUncommittedChanges: boolean
  available: boolean
  reason: string
}

export interface HandoffGitStatus {
  branch: string
  head: string
  base: string
  target: string
  clean: boolean
  status: string
  changedFiles: number
  error: string
}

export interface HandoffChangeFile {
  path: string
  status: string
  additions: number | null
  deletions: number | null
}

export interface HandoffChanges {
  stat: string
  files: HandoffChangeFile[]
  diff: string
  truncated: boolean
  error: string
}

export interface HandoffExecution {
  runId: string
  status: string
  startedAt: string
  previousRunId: string | null
  sourceMissing: boolean
}

export interface HandoffExecutions {
  initialRunId: string
  latestRunId: string
  total: number
  omitted: number
  items: HandoffExecution[]
}

export interface HandoffRoleIssue {
  roleId: string
  decision: string
  runId: string
  childTaskId: string
  childRunId: string | null
  revision: string
  points: string[]
  eventSeq: number | null
}

export interface HandoffFailureEvidence {
  kind: string
  summary: string
  eventSeq: number
  at: string
  roleId: string
}

export interface HandoffPackage {
  taskId: string
  sourceRunId: string
  title: string
  goal: string
  acceptance: string
  profile: HandoffProfile | null
  sessionId: string
  worktree: HandoffWorktree
  gitStatus: HandoffGitStatus
  changes: HandoffChanges
  result: string
  error: string
  next: string
  referencePaths: string[]
  executions: HandoffExecutions
  roleIssues: HandoffRoleIssue[]
  failureEvidence: HandoffFailureEvidence | null
}

/** Store 的最小只读接口；可用真实 Store，也可以在测试里传入轻量实现。 */
export interface HandoffStore {
  root: string
  task?(taskId: string): any
  run?(runId: string): any
  latest?(taskId: string): any
  handoffEvidence?(taskId: string, runId?: string): any
}

interface GitResult {
  ok: boolean
  stdout: string
  error: string
}

interface InspectedWorktree {
  worktree: HandoffWorktree
  gitStatus: HandoffGitStatus
  changes: HandoffChanges
  files: HandoffChangeFile[]
  uncommitted: boolean
}

const EMPTY_PROFILE: HandoffProfile | null = null
const isObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function textOf(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 去掉常见凭据和本机路径。这里刻意不隐藏 worktree.path 本身：
 * 新 Worker 需要真实工作目录，但其他自由文本中的绝对路径会收敛为 ~ / <项目>。
 */
function scrubText(value: unknown, projectRoot?: string): string {
  let text = redact(textOf(value))
  text = text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, '[已隐藏]')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, '[已隐藏]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{15,}|github_pat_[A-Za-z0-9_]{15,})/g, '[已隐藏]')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|credential)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\]]+)/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/)([^/\s:@]+):([^@/\s]+)@/gi, '$1[已隐藏]@')
  if (projectRoot) {
    const root = path.resolve(projectRoot)
    if (root) text = text.replace(new RegExp(escapeRegExp(root), 'gi'), '<项目>')
  }
  const home = os.homedir()
  if (home && home.length > 2) text = text.replace(new RegExp(escapeRegExp(home), 'gi'), '~')
  text = text
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, '%USERPROFILE%')
    .replace(/(^|[\s("'`])\/(?:home|Users)\/[^/\s"']+/g, '$1~')
  return text
}

function bounded(value: unknown, max: number, label: string, projectRoot?: string): string {
  const text = scrubText(value, projectRoot).trim()
  if (text.length <= max) return text
  return text.slice(0, max) + `\n…（${label}过长，已截断，原长 ${text.length} 字）`
}

function plain(value: unknown): string {
  return value == null ? '' : typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}

function projectRoot(store: HandoffStore): string {
  const root = typeof store?.root === 'string' ? store.root.trim() : ''
  if (!root) throw new Error('需要项目根目录才能读取本工单的工作树')
  return path.resolve(root)
}

function resolveTask(store: HandoffStore, task: any): any {
  let value = task
  if (typeof value === 'string') {
    if (typeof store?.task !== 'function') throw new Error('无法读取工单')
    value = store.task(value)
  }
  if (!isObject(value)) throw new Error('需要有效的工单才能生成交接包')
  const id = plain(value.id).trim()
  if (!id) throw new Error('工单缺少 ID，无法生成交接包')
  return value
}

function resolveRun(store: HandoffStore, run: any, task: any): any {
  let value = run
  if (typeof value === 'string') {
    const id = value.trim()
    if (!id) throw new Error('需要填写来源执行 ID')
    if (typeof store?.run === 'function') value = store.run(id)
    else if (typeof store?.latest === 'function') {
      const latest = store.latest(task.id)
      if (plain(latest?.id) !== id) throw new Error('未找到对应的执行记录')
      value = latest
    } else throw new Error('无法读取执行记录')
  }
  if (!isObject(value)) throw new Error('需要有效的来源执行才能生成交接包')
  const id = plain(value.id).trim()
  if (!id) throw new Error('执行记录缺少 ID，无法生成交接包')
  const taskId = plain(value.taskId).trim()
  if (taskId && taskId !== plain(task.id).trim()) throw new Error('所选执行不属于该工单，不能生成交接包')
  return value
}

function within(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

function relativeDisplay(root: string, target: string): string {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  if (!rel) return '.'
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return ''
  return rel.split(path.sep).join('/')
}

function readGit(cwd: string, root: string, args: string[], maxBuffer = 2 * 1024 * 1024): GitResult {
  if (!within(root, cwd)) return {ok: false, stdout: '', error: '工作树不在项目目录内，未读取'}
  try {
    const command = args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args
    const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false', ...command], {
      cwd,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer,
      env: {...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'}
    })
    if (result.error) {
      return {ok: false, stdout: '', error: bounded(result.error.message, 800, 'Git 错误')}
    }
    const stdout = String(result.stdout ?? '')
    if (result.status !== 0) {
      const message = String(result.stderr || result.stdout || '').trim() || 'Git 读取失败'
      return {ok: false, stdout, error: bounded(message, 800, 'Git 错误')}
    }
    return {ok: true, stdout, error: ''}
  } catch (error) {
    return {ok: false, stdout: '', error: bounded((error as Error)?.message || String(error), 800, 'Git 错误')}
  }
}

function gitRelative(value: unknown): string {
  const raw = String(value ?? '').replace(/\\/g, '/').replace(/\0/g, '').trim()
  if (!raw) return ''
  const normalized = path.posix.normalize(raw)
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') ||
    normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return ''
  return bounded(normalized, HANDOFF_LIMITS.path, '路径')
}

interface StatusEntry {
  code: string
  path: string
}

function parseStatus(stdout: string): StatusEntry[] {
  const tokens = stdout.split('\0')
  const entries: StatusEntry[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token || token.length < 4) continue
    const code = token.slice(0, 2).trim() || '?'
    const file = gitRelative(token.slice(3))
    if (code[0] === 'R' || code[0] === 'C') index += 1 // -z 的重命名/复制记录会多带一个原路径
    if (file) entries.push({code, path: file})
  }
  return entries
}

function parseNameStatus(stdout: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const fields = line.split('\t')
    const status = (fields[0] || '').trim()
    if (!status) continue
    const file = status[0] === 'R' || status[0] === 'C' ? fields[2] || fields[1] : fields[1]
    const clean = gitRelative(file)
    if (clean) result.set(clean, status)
  }
  return result
}

function parseNumstat(stdout: string): Map<string, {additions: number | null; deletions: number | null}> {
  const result = new Map<string, {additions: number | null; deletions: number | null}>()
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const fields = line.split('\t')
    if (fields.length < 3) continue
    const file = gitRelative(fields.slice(2).join('\t'))
    if (!file) continue
    const parse = (value: string) => /^\d+$/.test(value) ? Number(value) : null
    result.set(file, {additions: parse(fields[0]), deletions: parse(fields[1])})
  }
  return result
}

function emptyGitStatus(source: any): HandoffGitStatus {
  return {
    branch: plain(source?.branch).trim(),
    head: '',
    base: plain(source?.base).trim(),
    target: plain(source?.target).trim(),
    clean: false,
    status: '',
    changedFiles: 0,
    error: ''
  }
}

function emptyChanges(): HandoffChanges {
  return {stat: '', files: [], diff: '', truncated: false, error: ''}
}

function inspectWorktree(root: string, source: any): InspectedWorktree {
  const sourceRunId = plain(source?.id).trim()
  const rawCwd = plain(source?.cwd).trim()
  const actual = rawCwd ? path.resolve(root, rawCwd) : ''
  const insideProject = Boolean(actual) && within(root, actual)
  const exists = insideProject && existsSync(actual)
  const worktree: HandoffWorktree = {
    sourceRunId,
    path: insideProject ? actual : null,
    displayPath: insideProject ? relativeDisplay(root, actual) : '',
    branch: plain(source?.branch).trim(),
    base: plain(source?.base).trim(),
    target: plain(source?.target).trim(),
    ...(isSharedReadonly(source)?{isolation:'shared-readonly'}:{}),
    inheritedFrom: sourceRunId,
    inheritUncommittedChanges: false,
    available: exists,
    reason: ''
  }
  const gitStatus = emptyGitStatus(source)
  const changes = emptyChanges()

  if (!rawCwd) {
    worktree.reason = '本次执行没有记录工作树'
    gitStatus.error = worktree.reason
    changes.error = worktree.reason
    return {worktree, gitStatus, changes, files: [], uncommitted: false}
  }
  if (!insideProject) {
    worktree.reason = '工作树不在项目目录内，未读取'
    gitStatus.error = worktree.reason
    changes.error = worktree.reason
    return {worktree, gitStatus, changes, files: [], uncommitted: false}
  }
  if (!exists) {
    worktree.reason = '来源工作树目录不存在'
    gitStatus.error = worktree.reason
    changes.error = worktree.reason
    return {worktree, gitStatus, changes, files: [], uncommitted: false}
  }

  if (isSharedReadonly(source)) {
    const state = inspectProjectRoot(root)
    worktree.available = state.available
    worktree.branch = state.branch || worktree.branch
    worktree.inheritUncommittedChanges = false
    gitStatus.branch = worktree.branch
    gitStatus.head = state.head
    gitStatus.base = worktree.base || state.head
    gitStatus.target = worktree.target
    gitStatus.clean = state.clean
    gitStatus.status = state.status
    gitStatus.changedFiles = 0
    gitStatus.error = state.error || (state.clean ? '' : '共享只读来源有未提交或未跟踪内容，未纳入交接')
    changes.stat = '共享只读项目根；不读取或交接未提交内容'
    changes.error = gitStatus.error
    worktree.reason = state.clean ? '共享只读项目根，不创建独立工作树' : gitStatus.error
    return {worktree, gitStatus, changes, files: [], uncommitted: false}
  }

  const errors: string[] = []
  const branchResult = readGit(actual, root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const headResult = readGit(actual, root, ['rev-parse', 'HEAD'])
  const statusResult = readGit(actual, root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])

  if (branchResult.ok) worktree.branch = branchResult.stdout.trim() || worktree.branch
  else errors.push(branchResult.error)
  if (headResult.ok) gitStatus.head = headResult.stdout.trim()
  else errors.push(headResult.error)

  const statusEntries = statusResult.ok ? parseStatus(statusResult.stdout) : []
  if (!statusResult.ok) errors.push(statusResult.error)

  let diffRef = worktree.base && /^[0-9a-f]{4,64}$/i.test(worktree.base) ? worktree.base : 'HEAD'
  let nameResult = readGit(actual, root, ['diff', '--name-status', diffRef, '--'])
  let numstatResult = readGit(actual, root, ['diff', '--numstat', diffRef, '--'])
  let statResult = readGit(actual, root, ['diff', '--stat', diffRef, '--'])
  let diffResult = readGit(actual, root, ['diff', '--no-color', diffRef, '--'], 4 * 1024 * 1024)
  if (!nameResult.ok && diffRef !== 'HEAD') {
    diffRef = 'HEAD'
    nameResult = readGit(actual, root, ['diff', '--name-status', diffRef, '--'])
    numstatResult = readGit(actual, root, ['diff', '--numstat', diffRef, '--'])
    statResult = readGit(actual, root, ['diff', '--stat', diffRef, '--'])
    diffResult = readGit(actual, root, ['diff', '--no-color', diffRef, '--'], 4 * 1024 * 1024)
  }
  if (!nameResult.ok) errors.push(nameResult.error)
  if (!numstatResult.ok) errors.push(numstatResult.error)
  if (!statResult.ok) errors.push(statResult.error)
  if (!diffResult.ok) errors.push(diffResult.error)

  const nameStatuses = nameResult.ok ? parseNameStatus(nameResult.stdout) : new Map<string, string>()
  const numstats = numstatResult.ok ? parseNumstat(numstatResult.stdout) : new Map<string, {additions: number | null; deletions: number | null}>()
  const byPath = new Map<string, HandoffChangeFile>()
  for (const entry of statusEntries) {
    byPath.set(entry.path, {path: entry.path, status: entry.code, additions: null, deletions: null})
  }
  for (const [file, status] of nameStatuses) {
    const current = byPath.get(file)
    if (!current) byPath.set(file, {path: file, status, additions: null, deletions: null})
    else if (current.status !== '??') current.status = status || current.status
  }
  for (const [file, numbers] of numstats) {
    const current = byPath.get(file) ?? {path: file, status: 'M', additions: null, deletions: null}
    current.additions = numbers.additions
    current.deletions = numbers.deletions
    if (!byPath.has(file)) byPath.set(file, current)
  }
  const allFiles = [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path))
  const files = allFiles.slice(0, HANDOFF_LIMITS.files)

  const statusRaw = statusEntries.map(entry => (entry.code + ' ' + entry.path).trim()).join('\n')
  const status = bounded(statusRaw, HANDOFF_LIMITS.status, 'Git 状态')
  const statRaw = statResult.ok ? statResult.stdout.trim() : ''
  let stat = bounded(statRaw, HANDOFF_LIMITS.stat, 'Git 差异统计')
  if (!stat && statusEntries.length) stat = '工作树有 ' + statusEntries.length + ' 个未提交或未跟踪条目'
  const diffRaw = diffResult.ok ? diffResult.stdout : ''
  const diff = bounded(diffRaw, HANDOFF_LIMITS.diff, 'Git 差异')
  const truncated = diffRaw.trim().length > HANDOFF_LIMITS.diff || statRaw.length > HANDOFF_LIMITS.stat ||
    statusRaw.length > HANDOFF_LIMITS.status || allFiles.length > HANDOFF_LIMITS.files

  worktree.inheritUncommittedChanges = statusEntries.length > 0
  worktree.available = true
  gitStatus.branch = worktree.branch
  gitStatus.base = worktree.base
  gitStatus.target = worktree.target
  gitStatus.clean = allFiles.length === 0 && statusEntries.length === 0
  gitStatus.status = status
  gitStatus.changedFiles = allFiles.length
  gitStatus.error = bounded([...new Set(errors.filter(Boolean))].join('\n'), 1200, 'Git 错误')
  changes.stat = stat
  changes.files = files
  changes.diff = diff
  changes.truncated = truncated
  changes.error = gitStatus.error
  return {worktree, gitStatus, changes, files, uncommitted: worktree.inheritUncommittedChanges}
}

function safeProfile(value: any): HandoffProfile | null {
  let profile = value
  if (typeof profile === 'string') {
    try {
      profile = JSON.parse(profile)
    } catch {
      profile = null
    }
  }
  if (!isObject(profile)) return EMPTY_PROFILE
  const result: any = {}
  for (const field of HANDOFF_PROFILE_FIELDS) {
    const value = profile[field]
    if (typeof value === 'string' && value.trim()) result[field] = bounded(value, 200, '执行配置字段')
    else if (field === 'id' && typeof value === 'number') result.id = String(value)
  }
  return result.id ? result as HandoffProfile : EMPTY_PROFILE
}

function countOf(value: unknown): number {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : 0
}

function executionOf(value: any, root: string): HandoffExecution | null {
  if (!isObject(value)) return null
  const runId = bounded(value.runId, 200, '执行 ID', root)
  if (!runId) return null
  return {
    runId,
    status: bounded(value.status, 120, '执行状态', root),
    startedAt: bounded(value.startedAt, 80, '执行时间', root),
    previousRunId: bounded(value.previousRunId, 200, '来源执行 ID', root) || null,
    sourceMissing: value.sourceMissing === true
  }
}

function safeExecutions(value: any, run: any, root: string): HandoffExecutions {
  const items: HandoffExecution[] = Array.isArray(value?.items)
    ? (value.items.map((item: any) => executionOf(item, root)).filter(Boolean)
      .slice(0, HANDOFF_LIMITS.executions) as HandoffExecution[])
    : []
  if (!items.length) {
    const current = executionOf({
      runId: run?.id,
      status: run?.status,
      startedAt: run?.startedAt,
      previousRunId: null,
      sourceMissing: false
    }, root)
    if (current) items.push(current)
  }
  return {
    initialRunId: bounded(value?.initialRunId, 200, '初始执行 ID', root) || items[0]?.runId || '',
    latestRunId: bounded(value?.latestRunId, 200, '最近执行 ID', root) || items[items.length - 1]?.runId || '',
    total: Math.max(countOf(value?.total), items.length),
    omitted: countOf(value?.omitted),
    items
  }
}

function safeRoleIssue(value: any, root: string): HandoffRoleIssue | null {
  if (!isObject(value)) return null
  const roleId = bounded(value.roleId, 80, '角色 ID', root)
  const decision = bounded(value.decision, 40, '角色结论', root)
  if (!roleId || (decision !== 'changes' && decision !== 'blocked')) return null
  const points = Array.isArray(value.points)
    ? value.points.map((point: any) => bounded(point, HANDOFF_LIMITS.rolePoint, '角色验收要点', root))
      .filter(Boolean).slice(0, HANDOFF_LIMITS.rolePoints)
    : []
  const eventSeq = Number(value.eventSeq)
  return {
    roleId,
    decision,
    runId: bounded(value.runId, 200, '执行 ID', root),
    childTaskId: bounded(value.childTaskId, 200, '角色工单 ID', root),
    childRunId: bounded(value.childRunId, 200, '角色执行 ID', root) || null,
    revision: bounded(value.revision, 200, '验收版本', root),
    points,
    eventSeq: Number.isSafeInteger(eventSeq) && eventSeq > 0 ? eventSeq : null
  }
}

function safeRoleIssues(value: any, root: string): HandoffRoleIssue[] {
  if (!Array.isArray(value)) return []
  return value.map((item: any) => safeRoleIssue(item, root)).filter(Boolean)
    .slice(0, HANDOFF_LIMITS.roleIssues) as HandoffRoleIssue[]
}

function safeFailure(value: any, root: string): HandoffFailureEvidence | null {
  if (!isObject(value)) return null
  const eventSeq = Number(value.eventSeq)
  if (!Number.isSafeInteger(eventSeq) || eventSeq <= 0) return null
  return {
    kind: bounded(value.kind, 40, '失败证据类型', root) || 'review',
    summary: bounded(value.summary, HANDOFF_LIMITS.failure, '失败证据摘要', root),
    eventSeq,
    at: bounded(value.at, 80, '失败证据时间', root),
    roleId: bounded(value.roleId, 80, '角色 ID', root)
  }
}

function handoffEvidence(store: HandoffStore, task: any, run: any, root: string): {
  executions: HandoffExecutions
  roleIssues: HandoffRoleIssue[]
  failureEvidence: HandoffFailureEvidence | null
} {
  let value: any = null
  try {
    if (typeof store?.handoffEvidence === 'function') {
      value = store.handoffEvidence(plain(task.id).trim(), plain(run.id).trim())
    }
  } catch {
    value = null
  }
  return {
    executions: safeExecutions(value?.executions, run, root),
    roleIssues: safeRoleIssues(value?.roleIssues, root),
    failureEvidence: safeFailure(value?.failureEvidence, root)
  }
}

function nextStep(note: unknown, source: any, inspected: InspectedWorktree, root: string): string {
  const cleanNote = bounded(note, HANDOFF_LIMITS.next, '交接说明', root)
  if (cleanNote) return cleanNote
  const status = plain(source?.status).trim()
  if (/failed|quota_blocked|lost|cancelled|interrupted|stopped/i.test(status)) {
    return '先核对上次执行的中止原因和 Git 变更，从现有工作树继续；不要重复已完成的工作。'
  }
  if (inspected.changes.files.length) return '检查现有工作树中的改动，补跑相关测试，再按验收条件继续。'
  if (plain(source?.result).trim()) return '基于上次结果继续，先核对验收条件与现有工作树。'
  return '先核对工单目标、验收条件和现有工作树，再继续执行。'
}

/**
 * 生成只来自本工单的结构化交接包。
 * task/run 可以是对象，也可以是 Store 中的 ID；传对象时不会触发任何全库扫描。
 */
export function handoffPackage(store: HandoffStore, taskInput: any, runInput: any, note: unknown = ''): HandoffPackage {
  const root = projectRoot(store)
  const task = resolveTask(store, taskInput)
  const run = resolveRun(store, runInput, task)
  const inspected = inspectWorktree(root, run)
  const evidence = handoffEvidence(store, task, run, root)
  const referencePaths = [...new Set(inspected.files.map(file => file.path).filter(Boolean))]
    .slice(0, HANDOFF_LIMITS.referencePaths)
  return {
    taskId: plain(task.id).trim(),
    sourceRunId: plain(run.id).trim(),
    title: bounded(task.title || task.id, HANDOFF_LIMITS.title, '工单标题', root),
    goal: bounded(task.prompt, HANDOFF_LIMITS.goal, '任务目标', root),
    acceptance: bounded(task.acceptance, HANDOFF_LIMITS.acceptance, '验收条件', root),
    profile: safeProfile(run.profile),
    sessionId: bounded(run.sessionId, HANDOFF_LIMITS.sessionId, '会话 ID', root),
    worktree: inspected.worktree,
    gitStatus: inspected.gitStatus,
    changes: inspected.changes,
    result: bounded(run.result, HANDOFF_LIMITS.result, '执行结果', root),
    error: bounded(run.error, HANDOFF_LIMITS.error, '执行错误', root),
    next: nextStep(note, run, inspected, root),
    referencePaths,
    executions: evidence.executions,
    roleIssues: evidence.roleIssues,
    failureEvidence: evidence.failureEvidence
  }
}

/** 供 task.handoffPreview 直接使用：返回结构化交接包和可注入 Worker 的中文文本。 */
export function handoffPreview(store: HandoffStore, params: any): {package: HandoffPackage; text: string} {
  if (!isObject(params)) throw new Error('交接预览参数无效')
  const taskId = plain(params.id).trim()
  if (!taskId) throw new Error('需要填写工单 ID')
  if (typeof store?.task !== 'function') throw new Error('无法读取工单')
  const task = store.task(taskId)
  const fromRunId = plain(params.fromRunId).trim()
  let run: any
  if (fromRunId) {
    if (typeof store.run !== 'function') throw new Error('无法读取执行记录')
    run = store.run(fromRunId)
  } else {
    if (typeof store.latest !== 'function') throw new Error('需要指定来源执行')
    run = store.latest(taskId)
  }
  const pkg = handoffPackage(store, task, run, params.note)
  return {package: pkg, text: formatHandoff(pkg)}
}

function appendWorktree(lines: string[], value: any): void {
  if (typeof value === 'string' && value.trim()) {
    lines.push('工作树：' + bounded(value, HANDOFF_LIMITS.path, '工作树路径'))
    return
  }
  if (!isObject(value)) return
  const sourceRunId = plain(value.inheritedFrom || value.sourceRunId).trim()
  if (sourceRunId) lines.push('工作树继承来源：执行 ' + sourceRunId)
  if (value.path) lines.push('来源工作树：' + bounded(value.path, HANDOFF_LIMITS.path, '工作树路径'))
  else if (value.displayPath) lines.push('来源工作树：' + bounded(value.displayPath, HANDOFF_LIMITS.path, '工作树路径'))
  if (value.isolation === 'shared-readonly') lines.push('隔离：共享只读项目根，不创建独立工作树')
  const git = [value.branch && '分支 ' + plain(value.branch), value.base && '基线 ' + plain(value.base),
    value.target && '目标分支 ' + plain(value.target)].filter(Boolean).join('；')
  if (git) lines.push('Git 位置：' + bounded(git, 800, 'Git 位置'))
  lines.push('未提交改动：' + (value.inheritUncommittedChanges ? '会带入新工作树' : '未发现或无法确认'))
  if (value.available === false && value.reason) lines.push('读取状态：' + bounded(value.reason, 800, '工作树状态'))
}

function appendGitStatus(lines: string[], value: any): void {
  if (typeof value === 'string' && value.trim()) {
    lines.push(bounded(value, HANDOFF_LIMITS.status, 'Git 状态'))
    return
  }
  if (!isObject(value)) return
  const position = [value.branch && '分支 ' + plain(value.branch), value.head && 'HEAD ' + plain(value.head),
    value.base && '基线 ' + plain(value.base), value.target && '目标分支 ' + plain(value.target)].filter(Boolean).join('；')
  if (position) lines.push(position)
  lines.push('工作树状态：' + (value.clean ? '干净，无未提交改动' : '有未提交改动或未跟踪文件'))
  if (value.changedFiles != null) lines.push('变更文件数：' + plain(value.changedFiles))
  if (value.status) lines.push('详细状态：\n' + bounded(value.status, HANDOFF_LIMITS.status, 'Git 状态'))
  if (value.error) lines.push('读取错误：' + bounded(value.error, 1200, 'Git 错误'))
}

function appendChanges(lines: string[], value: any): void {
  if (typeof value === 'string' && value.trim()) {
    lines.push(bounded(value, HANDOFF_LIMITS.diff, 'Git 变更'))
    return
  }
  if (!isObject(value)) return
  if (value.stat) lines.push('差异统计：\n' + bounded(value.stat, HANDOFF_LIMITS.stat, 'Git 差异统计'))
  if (Array.isArray(value.files) && value.files.length) {
    const items = value.files.slice(0, HANDOFF_LIMITS.files).map((file: any) => {
      if (typeof file === 'string') return '- ' + bounded(file, HANDOFF_LIMITS.path, '路径')
      if (!isObject(file)) return ''
      const counts = [file.additions != null && '+' + file.additions, file.deletions != null && '-' + file.deletions].filter(Boolean).join(' ')
      return '- ' + bounded(file.path, HANDOFF_LIMITS.path, '路径') + (file.status ? '（' + plain(file.status) + '）' : '') + (counts ? ' ' + counts : '')
    }).filter(Boolean)
    lines.push('变更文件：\n' + items.join('\n'))
  } else if (value.files !== undefined) {
    lines.push('变更文件：无')
  }
  if (value.diff) lines.push('差异预览：\n' + bounded(value.diff, HANDOFF_LIMITS.diff, 'Git 差异'))
  if (value.truncated) lines.push('注意：Git 变更过大，已按安全上限截断。')
  if (value.error) lines.push('读取错误：' + bounded(value.error, 1200, 'Git 错误'))
}

function roleLabel(value: unknown): string {
  const roleId = plain(value).trim()
  if (roleId === 'review') return '代码审查'
  if (roleId === 'git') return 'Git 集成'
  return roleId || '角色'
}

function failureLabel(value: unknown): string {
  const kind = plain(value).trim()
  if (kind === 'role-review') return '角色验收'
  if (kind === 'test') return '测试'
  return '复核'
}

function appendUnresolved(lines: string[], pkg: any): void {
  lines.push('## 未解决问题')
  const issues = Array.isArray(pkg.roleIssues) ? pkg.roleIssues.slice(0, HANDOFF_LIMITS.roleIssues) : []
  lines.push('### 未通过的角色验收')
  if (!issues.length) lines.push('（无）')
  for (const issue of issues) {
    if (!isObject(issue)) continue
    const roleId = plain(issue.roleId).trim()
    const decision = plain(issue.decision).trim()
    if (!roleId || (decision !== 'changes' && decision !== 'blocked')) continue
    const meta = [roleLabel(roleId) + '（' + roleId + '）', decision,
      issue.runId && '执行 ' + plain(issue.runId),
      issue.eventSeq != null && '事件 #' + plain(issue.eventSeq),
      issue.childTaskId && '角色工单 ' + plain(issue.childTaskId)].filter(Boolean).join(' · ')
    lines.push('- ' + bounded(meta, 600, '角色验收信息'))
    const points = Array.isArray(issue.points) ? issue.points.slice(0, HANDOFF_LIMITS.rolePoints) : []
    if (!points.length) lines.push('  - （未记录具体要点）')
    for (const point of points) {
      const value = bounded(point, HANDOFF_LIMITS.rolePoint, '角色验收要点')
      if (value) lines.push('  - ' + value.replace(/\r?\n/g, ' / '))
    }
  }
  lines.push('### 失败测试/复核证据')
  const failure = isObject(pkg.failureEvidence) ? pkg.failureEvidence : null
  if (!failure) lines.push('（无已登记的失败测试或复核证据）')
  else {
    const meta = ['事件 #' + plain(failure.eventSeq), failureLabel(failure.kind),
      failure.roleId && roleLabel(failure.roleId) + '（' + plain(failure.roleId) + '）'].filter(Boolean).join(' · ')
    lines.push('- ' + bounded(meta, 400, '失败证据信息'))
    const summary = bounded(failure.summary, HANDOFF_LIMITS.failure, '失败证据摘要')
    lines.push(summary ? summary : '（事件已登记，未记录摘要）')
  }
  lines.push('### 下一步')
  lines.push(pkg.next ? bounded(pkg.next, HANDOFF_LIMITS.next, '下一步') : '先核对目标、验收条件和现有工作树，再继续执行。')
}

function appendExecutions(lines: string[], pkg: any): void {
  lines.push('## 历次执行')
  const history = isObject(pkg.executions) ? pkg.executions : null
  const items = history && Array.isArray(history.items) ? history.items.filter(isObject).slice(0, HANDOFF_LIMITS.executions) : []
  if (!history || !items.length) {
    lines.push('（未记录历次执行）')
    return
  }
  const total = countOf(history.total)
  const omitted = countOf(history.omitted)
  const range = ['共 ' + (total || items.length) + ' 次',
    history.initialRunId && '初始 ' + plain(history.initialRunId),
    history.latestRunId && '最近 ' + plain(history.latestRunId),
    omitted > 0 && '省略 ' + omitted + ' 条'].filter(Boolean).join(' · ')
  lines.push(bounded(range, 600, '执行来源摘要'))
  for (const item of items) {
    const runId = bounded(item.runId, 200, '执行 ID')
    if (!runId) continue
    const details = [bounded(item.status, 120, '执行状态'), bounded(item.startedAt, 80, '执行时间'),
      item.previousRunId ? '来源 ' + bounded(item.previousRunId, 200, '来源执行 ID') : '来源（未记录）',
      item.sourceMissing ? '来源记录缺失或不在本工单' : ''].filter(Boolean).join(' · ')
    lines.push('- ' + runId + (details ? ' · ' + details : ''))
  }
}

/**
 * 生成可直接注入新 Worker 的中文交接文本。传入任意包时也会再次脱敏和截断。
 */
export function formatHandoff(pkg: HandoffPackage | any): string {
  if (!isObject(pkg)) throw new Error('交接包无效')
  const title = bounded(pkg.title || pkg.taskId, HANDOFF_LIMITS.title, '工单标题')
  const taskId = plain(pkg.taskId).trim()
  const sourceRunId = plain(pkg.sourceRunId).trim()
  const core: string[] = []
  core.push('# 工单交接 · ' + (title || taskId || '未命名工单'))
  core.push('')
  core.push('以下内容只来自本工单 `' + (taskId || '未知') + '` 和来源执行 `' + (sourceRunId || '未知') + '`。')
  core.push('')
  core.push('## 任务目标')
  core.push(bounded(pkg.goal, HANDOFF_LIMITS.goal, '任务目标') || '（未填写）')
  core.push('')
  core.push('## 验收条件')
  core.push(bounded(pkg.acceptance, HANDOFF_LIMITS.acceptance, '验收条件') || '（未填写）')
  core.push('')
  appendUnresolved(core, pkg)
  core.push('')
  appendExecutions(core, pkg)
  core.push('')
  const profile = isObject(pkg.profile)
    ? [pkg.profile.name || pkg.profile.id, pkg.profile.adapter, pkg.profile.provider, pkg.profile.model,
      pkg.profile.effort, pkg.profile.permissionMode && '权限 ' + pkg.profile.permissionMode].filter(Boolean).join(' · ')
    : plain(pkg.profile)
  core.push('## 执行配置')
  core.push(profile ? bounded(profile, 800, '执行配置') : '（未记录）')
  core.push('')
  core.push('## 原会话')
  core.push(pkg.sessionId ? bounded(pkg.sessionId, HANDOFF_LIMITS.sessionId, '会话 ID') : '（未记录）')
  core.push('原会话和执行记录会保留；新执行使用独立工作树。')
  core.push('')
  core.push('## 工作树继承')
  const worktreeLines: string[] = []
  appendWorktree(worktreeLines, pkg.worktree)
  core.push(...(worktreeLines.length ? worktreeLines : ['（未记录）']))
  core.push('')
  core.push('接手时请先核对来源工作树、Git 变更和验收条件；不要覆盖或关闭原会话。')

  const heavy: string[] = []
  heavy.push('## 上次执行结果')
  heavy.push(pkg.result ? bounded(pkg.result, HANDOFF_LIMITS.result, '执行结果') : '（无）')
  heavy.push('')
  heavy.push('## 上次执行错误')
  heavy.push(pkg.error ? bounded(pkg.error, HANDOFF_LIMITS.error, '执行错误') : '（无）')
  heavy.push('')
  heavy.push('## Git 状态')
  const statusLines: string[] = []
  appendGitStatus(statusLines, pkg.gitStatus)
  heavy.push(...(statusLines.length ? statusLines : ['（未记录）']))
  heavy.push('')
  heavy.push('## Git 变更')
  const changeLines: string[] = []
  appendChanges(changeLines, pkg.changes)
  heavy.push(...(changeLines.length ? changeLines : ['（无）']))
  heavy.push('')
  heavy.push('## 参考路径')
  const references = Array.isArray(pkg.referencePaths) ? pkg.referencePaths
    : typeof pkg.referencePaths === 'string' && pkg.referencePaths.trim() ? [pkg.referencePaths] : []
  const cleanedReferences = references.map((value: any) => bounded(value, HANDOFF_LIMITS.path, '参考路径'))
    .filter(Boolean).slice(0, HANDOFF_LIMITS.referencePaths)
  heavy.push(cleanedReferences.length ? cleanedReferences.map((value: string) => '- ' + value).join('\n') : '（无）')

  const coreText = core.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  const heavyText = heavy.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  const text = heavyText ? coreText + '\n\n' + heavyText : coreText
  if (text.length <= HANDOFF_LIMITS.text) return text
  const notice = `\n…（交接文本过长，已优先保留任务目标、验收条件和未解决问题，裁掉部分日志与差异；原长 ${text.length} 字）`
  const room = HANDOFF_LIMITS.text - coreText.length - notice.length - 2
  if (room > 200) return (coreText + '\n\n' + heavyText.slice(0, room)).trimEnd() + notice
  return (coreText.slice(0, Math.max(0, HANDOFF_LIMITS.text - notice.length)).trimEnd() + notice)
}
