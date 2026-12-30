import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { git, review } from './git.ts'
import type { Profile } from './contracts.ts'
import { redactSupervisorCredential } from './supervisor-credential.ts'

export const PROJECT_ISOLATIONS = ['worktree', 'shared-readonly'] as const
export type ProjectIsolation = (typeof PROJECT_ISOLATIONS)[number]
export const PROFILE_ISOLATIONS = ['inherit', 'worktree', 'shared-readonly'] as const
export type ProfileIsolation = (typeof PROFILE_ISOLATIONS)[number]
export const DEFAULT_PROJECT_ISOLATION: ProjectIsolation = 'worktree'
export const DEFAULT_PROFILE_ISOLATION: ProfileIsolation = 'inherit'

export interface RequestedIsolation {
  mode: 'worktree' | 'shared-readonly'
  source: '项目策略' | '执行配置'
}

export interface ProjectRootStatus {
  available: boolean
  branch: string
  head: string
  clean: boolean
  staged: number
  unstaged: number
  untracked: number
  status: string
  error: string
}

export type SharedReadonlyCheck =
  | {ok: true; baseline: ProjectRootStatus}
  | {ok: false; reason: string}

function normalizeMode(value: unknown, allowed: readonly string[], label: string): string {
  if (value === undefined || value === null || value === '') return allowed[0]
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(label + '必须是 ' + allowed.join('、'))
  }
  return value
}

/** 项目策略只允许两种实际隔离方式；旧项目没有该字段时沿用独立工作树。 */
export function normalizeProjectIsolation(value: unknown): ProjectIsolation {
  if (value === undefined || value === null || value === '') return DEFAULT_PROJECT_ISOLATION
  return normalizeMode(value, PROJECT_ISOLATIONS, '项目 Git 隔离策略') as ProjectIsolation
}

/** 执行配置的 inherit 表示沿用项目策略；旧配置没有该字段时同样按 inherit 处理。 */
export function normalizeProfileIsolation(value: unknown): ProfileIsolation {
  if (value === undefined || value === null || value === '') return DEFAULT_PROFILE_ISOLATION
  return normalizeMode(value, PROFILE_ISOLATIONS, '执行配置 Git 隔离策略') as ProfileIsolation
}

export function projectIsolation(policy: any): ProjectIsolation {
  try { return normalizeProjectIsolation(policy?.isolation) }
  catch { return DEFAULT_PROJECT_ISOLATION }
}

export function profileIsolation(profile: any): ProfileIsolation {
  try { return normalizeProfileIsolation(profile?.isolation) }
  catch { return DEFAULT_PROFILE_ISOLATION }
}

/** 执行配置优先于项目策略；inherit 才读取项目值。 */
export function requestedIsolation(policy: any, profile: any): RequestedIsolation {
  const selected = profileIsolation(profile)
  if (selected !== 'inherit') return {mode: selected, source: '执行配置'}
  return {mode: projectIsolation(policy), source: '项目策略'}
}

function emptyRoot(error: string): ProjectRootStatus {
  return {available: false, branch: '', head: '', clean: false, staged: 0, unstaged: 0, untracked: 0, status: '', error}
}

/**
 * 只读取项目根的当前分支、HEAD 和工作区状态，不写索引、不提交、不切分支。
 * 暂存、未暂存和未跟踪分别计数，作为共享只读开始与验收时的基线。
 * 状态读取前后各核对一次分支和 HEAD，避免并发切分支或提交被当成同一基线。
 */
export function inspectProjectRoot(root: string): ProjectRootStatus {
  let branch = ''
  let head = ''
  try {
    branch = git(root, ['symbolic-ref', '--short', 'HEAD']).trim()
  } catch {
    return emptyRoot('项目根没有可核对的分支（可能处于游离 HEAD）')
  }
  try {
    head = git(root, ['rev-parse', '--verify', 'HEAD']).trim()
  } catch {
    return emptyRoot('项目根没有已提交的基线')
  }

  const raw = spawnSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024
  })
  if (raw.error || raw.status !== 0) {
    return emptyRoot(redactSupervisorCredential(raw.stderr || raw.error?.message || 'Git 工作区状态读取失败').trim().slice(-1200))
  }

  let staged = 0, unstaged = 0, untracked = 0
  const records = String(raw.stdout || '').split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const entry = records[index]
    if (!entry || entry.length < 3) continue
    const code = entry.slice(0, 2)
    // -z 的重命名/复制记录后面紧跟原路径，不能把原路径当成一条独立变更。
    if (/[RC]/.test(code)) index += 1
    if (code === '??') { untracked += 1; continue }
    if (code[0] !== ' ' && code[0] !== '?') staged += 1
    if (code[1] !== ' ' && code[1] !== '?') unstaged += 1
  }

  // git status 读取期间可能发生同提交切分支或提交移动；状态与前后的引用不一致时
  // 不能返回一份混合快照，否则复核会把旧分支的结果当成当前版本。
  let branchAfter = ''
  let headAfter = ''
  try {
    branchAfter = git(root, ['symbolic-ref', '--short', 'HEAD']).trim()
    headAfter = git(root, ['rev-parse', '--verify', 'HEAD']).trim()
  } catch {
    return emptyRoot('项目根在读取工作区状态期间无法核对分支或 HEAD，已保留现场，请重试')
  }
  if (branchAfter !== branch || headAfter !== head) {
    return emptyRoot('项目根在读取工作区状态期间分支或 HEAD 已变化（' + branch + ' → ' + branchAfter +
      '，HEAD ' + head.slice(0, 12) + ' → ' + headAfter.slice(0, 12) + '），已保留现场，请重试')
  }

  const total = staged + unstaged + untracked
  return {
    available: true, branch, head, clean: total === 0, staged, unstaged, untracked,
    status: total === 0 ? '干净' : '已暂存 ' + staged + '；未暂存 ' + unstaged + '；未跟踪 ' + untracked,
    error: ''
  }
}

export function isSharedReadonly(run: any): boolean {
  return run?.isolation === 'shared-readonly'
}

function sameDirectory(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

/**
 * 共享只读的接续、验收和交接都要求仍是同一分支、同一 HEAD，且没有新增
 * 暂存、未暂存或未跟踪内容。检查失败只报告并保留现场，不清理用户文件。
 */
export function assertSharedReadonlyBaseline(root: string, run: any): ProjectRootStatus {
  if (run?.cwd && !sameDirectory(root, run.cwd)) throw new Error('共享只读执行必须指向项目根')
  const current = inspectProjectRoot(root)
  if (!current.available) throw new Error('共享只读基线无法核对：' + current.error)
  const branch = typeof run?.branch === 'string' ? run.branch.trim() : ''
  const head = typeof run?.isolationBase === 'string' && run.isolationBase.trim()
    ? run.isolationBase.trim()
    : (typeof run?.base === 'string' ? run.base.trim() : '')
  if (branch && current.branch !== branch) {
    throw new Error('共享只读基线已切换分支（记录 ' + branch + '，当前 ' + current.branch + '），已保留现场')
  }
  if (head && current.head !== head) {
    throw new Error('共享只读基线已移动（记录 ' + head + '，当前 ' + current.head + '），已保留现场')
  }
  if (!current.clean) {
    throw new Error('共享只读运行期间项目根出现未提交或未跟踪内容（' + current.status + '），已保留现场，不能按零代码变更验收')
  }
  return current
}

/** 共享只读验收：分支、HEAD 和全部工作区状态一致时返回零改动版本。 */
export function reviewSharedReadonly(root: string, run: any) {
  const current = assertSharedReadonlyBaseline(root, run)
  const head = current.head
  const tree = git(root, ['rev-parse', 'HEAD^{tree}'])
  // 读取文件树后再核对一次，覆盖状态快照与树读取之间切换分支或移动 HEAD 的窗口。
  const after = assertSharedReadonlyBaseline(root, run)
  if (after.branch !== current.branch || after.head !== current.head) {
    throw new Error('共享只读基线在读取差异时已变化（' + current.branch + '/' + current.head +
      ' → ' + after.branch + '/' + after.head + '），已保留现场，请重新复核')
  }
  return {revision: head + '/' + tree, stat: '', diff: '', tree, head}
}

export function reviewRun(root: string, run: any) {
  return isSharedReadonly(run) ? reviewSharedReadonly(root, run) : review(root, run)
}

export interface SharedReadonlyInput {
  root: string
  taskKind: string
  profile: Profile
  capabilities: string[]
  inherited?: boolean
  derived?: boolean
  /** 工单已配置的显式流程步骤数；有步骤时不能跳过角色交付和验收。 */
  steps?: number
  old?: any
}

const SHARED_READONLY_DISALLOWED_ADAPTERS = new Set(['acp'])

/**
 * 适配器是否具备可核验的 OS 级只读沙箱隔离，从而有资格直接使用共享项目根。
 * ACP 仅靠协议回调软拦截，无法向 Core 证明底层进程处于 OS 级只读沙箱，必须强制使用独立工作树。
 */
export function adapterAllowsSharedReadonly(adapter: unknown): boolean {
  if (typeof adapter !== 'string') return true
  return !SHARED_READONLY_DISALLOWED_ADAPTERS.has(adapter.trim().toLowerCase())
}

/**
 * 共享只读只适用于普通、只读、适配器明确支持 read-only 且具备可靠隔离的首次或再次分析。
 * 可写、ACP、角色、文档、流程派生、显式流程步骤、工作树继承和项目根有本地改动时都保留独立工作树。
 */
export function checkSharedReadonly(input: SharedReadonlyInput): SharedReadonlyCheck {
  if (input.inherited) return {ok: false, reason: '从其它工作树继承的执行保留独立工作树'}
  if (input.derived) return {ok: false, reason: '角色、文档或流程派生的执行保留独立工作树'}
  if ((input.taskKind || 'worker') !== 'worker') return {ok: false, reason: '非普通开发工单保留独立工作树'}
  if (input.profile?.permissionMode !== 'read-only') return {ok: false, reason: '执行配置不是只读，需要独立工作树'}
  if (!adapterAllowsSharedReadonly(input.profile?.adapter)) {
    return {ok: false, reason: 'ACP 适配器不提供 OS 级可验证只读沙箱隔离，强制使用独立工作树'}
  }
  if (!Array.isArray(input.capabilities) || !input.capabilities.includes('read-only')) {
    return {ok: false, reason: '适配器未明确声明 read-only 能力'}
  }
  if (Number(input.steps) > 0) {
    return {ok: false, reason: '工单配置了角色流程步骤，保留独立工作树逐级交付和验收'}
  }
  const old = input.old
  if (old?.cwd && !sameDirectory(input.root, old.cwd)) {
    return {ok: false, reason: '从已有独立工作树继续，保留原工作树'}
  }
  if (old?.cwd && !isSharedReadonly(old)) {
    return {ok: false, reason: '从已有独立工作树继续，保留原工作树'}
  }
  const baseline = inspectProjectRoot(input.root)
  if (!baseline.available) return {ok: false, reason: '项目根不可直接读取：' + baseline.error}
  if (!baseline.clean) {
    return {ok: false, reason: '项目根有已暂存、未暂存或未跟踪文件，保留用户内容并改用独立工作树'}
  }
  return {ok: true, baseline}
}
