import { loadMilestones, MILESTONE_PLAN_PATH } from './milestones.ts'
import { guardedPlan, MANAGED_COPY_PATH, type OwnershipView, type PlanOwnership } from './milestone-ownership.ts'
import { realpathSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { git } from './git.ts'
import { redactSupervisorCredential, supervisorCredentialInText } from './supervisor-credential.ts'

/**
 * 项目导览只读取 Git 基线和路径，不读取文件内容。派单上下文只比较两个真实
 * 工作树基线并补充本单相关工单；完整入口索引留给显式查询按需生成。
 */

export const PROJECT_BRIEF_LIMITS = Object.freeze({
  entries: 120,
  entryScan: 1200,
  changes: 80,
  relatedTasks: 8,
  promptChars: 9000,
  resumePromptChars: 5200,
  pathChars: 220,
  textChars: 180,
})

export const WORKER_TEST_POLICY = '测试边界：按本单实际影响只运行能验证验收条件的最小测试；已有同版本实测时注明来源，分别记录运行命令和结论；只有跨模块影响才扩大范围；全量测试交发布总控统一安排。'
export const WORKER_SUBAGENT_POLICY = '子代理分级：仅在需要时派生；按复杂度选模型与思考强度，代码检索、路径定位和单点核对优先用轻量模型或低/中思考强度，避免无差别并发多个高倍率或 max 子代理。'
export const WORKER_WINDOWS_SERIAL_POLICY = 'Windows 运行约定：请串行逐条调用工具与命令，严禁使用 Promise.allSettled 并行执行多个 exec_command 或 shell 命令，避免 Windows 原生主机死锁。'

const WORKER_COMMIT_POLICY = '交付边界：不要在工作树内手工执行 git commit。改动保持未提交状态，由项目服务统一复核与合入。'

export interface GitBaseline {
  available: boolean
  root: string
  head: string | null
  short: string | null
  reason: string
}

export interface ProjectEntryIndex {
  baseline: string | null
  entries: string[]
  total: number
  truncated: boolean
  reused: boolean
  reason: string
}

export interface ProjectChange {
  status: string
  path: string
  source: 'baseline' | 'working-tree'
}

export interface ProjectChangeSet {
  available: boolean
  from: string | null
  to: string | null
  reason: string
  changes: ProjectChange[]
  total: number
  truncated: boolean
}

export interface RelatedTaskBrief {
  id: string
  title: string
  status: string
  relation: '依赖' | '父工单' | '来源工单' | '派生工单'
}

export interface ProjectBrief {
  milestones?: {ownership: OwnershipView}
  version: 1
  generatedAt: string
  projectName: string
  projectRoot: string
  worktree: string
  baseline: GitBaseline
  index?: ProjectEntryIndex
  changes: ProjectChangeSet
  relatedTasks: RelatedTaskBrief[]
  limits: typeof PROJECT_BRIEF_LIMITS
}

export interface BuildProjectBriefInput {
  plan?: ReturnType<typeof milestoneBrief>
  planOwnership?: OwnershipView
  cwd: string
  projectRoot?: string
  previousCwd?: string
  previousRef?: string | null
  relatedTasks?: RelatedTaskBrief[]
  maxEntries?: number
  maxChanges?: number
  /** 派单默认跳过入口索引；显式查询保留原有有界索引。 */
  includeIndex?: boolean
}

export interface WorkerPromptInput {
  mode: 'new' | 'resume'
  rolePrompt?: string
  task: {
    id: string
    title: string
    prompt: string
    acceptance: string
  }
  cwd: string
  /** 独立 Git 工作树根；与 cwd（Harness 实际执行目录）同时展示，便于分别追溯。 */
  worktree?: string
  /** 共享只读时 cwd 为项目根，不创建独立工作树或 ao 尝试分支。 */
  isolation?: 'worktree' | 'shared-readonly'
  brief: ProjectBrief
  extra?: string
  previousResult?: string
  hasResumableSession?: boolean
  /** 可选原生路由元数据；仅在明确识别 DeepSeek 时免除子代理分级指引。 */
  adapter?: string
  profileId?: string
  model?: string
  platform?: NodeJS.Platform
}

const EXCLUDED_SEGMENTS = new Set([
  '.git', '.ao', '.agents', '.codex', '.aws', '.azure', '.docker', '.gnupg',
  '.kube', '.ssh', 'node_modules', 'vendor', 'coverage', 'dist', 'build',
  '.cache', '.next', '.nuxt', '.svelte-kit', '__pycache__', '.venv', 'venv',
])
const CREDENTIAL_SEGMENTS = new Set(['credentials', 'secrets'])
const CREDENTIAL_FILES = new Set([
  '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.htpasswd',
  '.dockercfg', '.envrc', '.yarnrc', '.yarnrc.yml', 'auth.json',
  'credentials.json', 'credentials.yaml', 'credentials.yml',
])
const CREDENTIAL_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk', '.kdbx', '.ovpn'])

type CacheEntry = {index: ProjectEntryIndex, at: number}
const indexCache = new Map<string, CacheEntry>()
const INDEX_CACHE_SIZE = 8

function bounded(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  const clean = redactSupervisorCredential(text).replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
  return clean.length > max ? clean.slice(0, Math.max(1, max - 1)) + '…' : clean
}

function oneLine(value: unknown, max = PROJECT_BRIEF_LIMITS.textChars): string {
  return bounded(value, max).replace(/\s+/g, ' ')
}

function attempt(cwd: string, args: string[]): {value: string | null, error: string} {
  try {
    return {value: git(cwd, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args]), error: ''}
  } catch (error) {
    return {value: null, error: oneLine((error as Error)?.message ?? error, 300)}
  }
}

function canonical(directory: string): string {
  const resolved = path.resolve(directory)
  try { return realpathSync(resolved) } catch { return resolved }
}

function normalizeRelative(value: unknown): string {
  let file = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : ''
  file = file.replace(/^\.\/+/, '')
  if (!file || file.startsWith('/') || /^[A-Za-z]:/.test(file)) return ''
  const segments = file.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return ''
  if (file.length > PROJECT_BRIEF_LIMITS.pathChars) return ''
  return file
}

function credentialPath(file: string): boolean {
  const segments = file.split('/')
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (CREDENTIAL_SEGMENTS.has(lower)) return true
  }
  const base = segments[segments.length - 1].toLowerCase()
  const extension = path.posix.extname(base)
  const stem = extension ? base.slice(0, -extension.length) : base
  if (/^\.env(?:\.|$)/.test(base) || CREDENTIAL_FILES.has(base) || CREDENTIAL_EXTENSIONS.has(extension)) return true
  return /(?:^|[-_.])(?:token|secret|password|passwd|api[-_]?key|credential|private[-_]?key)(?:[-_.]|$)/.test(stem)
}

function safeEntry(value: unknown): string {
  const file = normalizeRelative(value)
  if (!file) return ''
  const segments = file.split('/')
  if (segments.some(segment => EXCLUDED_SEGMENTS.has(segment.toLowerCase()))) return ''
  const hidden = segments.some((segment, index) => segment.startsWith('.') &&
    !(index === 0 && segment === '.github') && !['.gitignore', '.gitattributes', '.editorconfig'].includes(segment))
  if (hidden || credentialPath(file) || supervisorCredentialInText.test(file)) return ''
  return file
}

function entryScore(file: string): number {
  const lower = file.toLowerCase()
  const base = path.posix.basename(lower)
  if (base === 'agents.md' || /^readme(?:\.[^.]+)?$/.test(base)) return 0
  if (/(?:需求|开发计划|project[-_ ]?plan|architecture|设计)/i.test(file)) return 1
  if (['package.json', 'pyproject.toml', 'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle',
    'tsconfig.json', 'vite.config.ts', 'vitest.config.ts', 'jest.config.js', 'deno.json',
    'makefile', 'cmakelists.txt'].includes(base)) return 2
  if (/^(src|app|lib|desktop|plugins)\//.test(lower) &&
    /(?:^|\/)(?:index|main|cli|core|server|app|adapter)\.[a-z0-9]+$/.test(lower)) return 3
  if (/^(src|app|lib|desktop|plugins)\//.test(lower)) return 4
  if (/^(test|tests|spec)\//.test(lower)) return 5
  if (/^docs\//.test(lower)) return 6
  return 7
}

function scanFallback(directory: string): {files: string[], reason: string} {
  const files: string[] = []
  let examined = 0
  const walk = (current: string, depth: number) => {
    if (examined >= PROJECT_BRIEF_LIMITS.entryScan || depth > 5) return
    let entries
    try { entries = readdirSync(current, {withFileTypes: true}) } catch { return }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
    for (const item of entries) {
      if (examined >= PROJECT_BRIEF_LIMITS.entryScan) return
      examined += 1
      const absolute = path.join(current, item.name)
      if (item.isSymbolicLink()) continue
      if (item.isDirectory()) {
        const relative = path.relative(directory, absolute).replace(/\\/g, '/')
        if (!safeEntry(relative + '/placeholder')) continue
        walk(absolute, depth + 1)
      } else if (item.isFile()) {
        const relative = path.relative(directory, absolute).replace(/\\/g, '/')
        const safe = safeEntry(relative)
        if (safe) files.push(safe)
      }
    }
  }
  walk(directory, 0)
  return {files, reason: '当前 Git 没有可用提交，入口索引已降级为受控目录扫描。'}
}

function trimIndexCache() {
  if (indexCache.size <= INDEX_CACHE_SIZE) return
  const oldest = [...indexCache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
  if (oldest) indexCache.delete(oldest[0])
}

function cacheRepository(cwd: string, fallbackRoot: string): string {
  const common = attempt(cwd, ['rev-parse', '--git-common-dir'])
  if (!common.value) return canonical(fallbackRoot || cwd)
  return canonical(path.isAbsolute(common.value) ? common.value : path.resolve(cwd, common.value))
}

function buildEntryIndex(cwd: string, baseline: GitBaseline, maxEntries: number): ProjectEntryIndex {
  const limit = Math.max(10, Math.min(200, Math.trunc(maxEntries) || PROJECT_BRIEF_LIMITS.entries))
  const key = cacheRepository(cwd, baseline.root) + '\0' + (baseline.head ?? 'no-head') + '\0' + limit
  const cached = baseline.head ? indexCache.get(key) : undefined
  if (cached) {
    cached.at = Date.now()
    return {...cached.index, entries: [...cached.index.entries], reused: true}
  }

  let source: string[] = []
  let reason = ''
  if (baseline.head) {
    const listed = attempt(cwd, ['ls-tree', '-r', '-z', '--name-only', baseline.head])
    if (listed.value != null) source = listed.value.split('\0')
    else reason = '入口索引读取失败，已降级为受控目录扫描。' + (listed.error ? ' ' + listed.error : '')
  }
  if (!source.length) {
    const fallback = scanFallback(path.resolve(cwd))
    source = fallback.files
    reason = reason || fallback.reason
  }

  const unique = new Set<string>()
  for (const value of source) {
    const entry = safeEntry(value)
    if (entry) unique.add(entry)
  }
  const ordered = [...unique].sort((left, right) =>
    entryScore(left) - entryScore(right) || left.localeCompare(right, 'zh-CN'))
  const index: ProjectEntryIndex = {
    baseline: baseline.head,
    entries: ordered.slice(0, limit),
    total: ordered.length,
    truncated: ordered.length > limit,
    reused: false,
    reason,
  }
  if (baseline.head) {
    indexCache.set(key, {index: {...index, entries: [...index.entries]}, at: Date.now()})
    trimIndexCache()
  }
  return index
}

export function inspectGitBaseline(cwd: string): GitBaseline {
  const resolved = path.resolve(cwd)
  const top = attempt(resolved, ['rev-parse', '--show-toplevel'])
  if (top.value == null) {
    return {available: false, root: canonical(resolved), head: null, short: null,
      reason: '工作目录不在可读取的 Git 工作树中。' + (top.error ? ' ' + top.error : '')}
  }
  const root = canonical(top.value)
  const head = attempt(resolved, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (head.value == null) {
    return {available: false, root, head: null, short: null,
      reason: '当前仓库尚无 Git 提交，已使用受控目录扫描。'}
  }
  const value = head.value.trim()
  return {available: true, root, head: value, short: value.slice(0, 12), reason: ''}
}

function verifyCommit(cwd: string, value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const checked = attempt(cwd, ['rev-parse', '--verify', value.trim() + '^{commit}'])
  return checked.value?.trim() || null
}

function parseNameStatus(raw: string, source: 'baseline' | 'working-tree'): ProjectChange[] {
  const tokens = raw.split('\0').filter(Boolean)
  const result: ProjectChange[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index].trim()
    const file = tokens[index + 1]
    if (!file) continue
    index += 1
    const safe = safeEntry(file)
    if (safe) result.push({status: status.slice(0, 8) || '?', path: safe, source})
  }
  return result
}

function parseStatus(raw: string): ProjectChange[] {
  const tokens = raw.split('\0').filter(Boolean)
  const result: ProjectChange[] = []
  for (const token of tokens) {
    const status = token.slice(0, 2).trim() || '?'
    const file = token.slice(3)
    const safe = safeEntry(file)
    if (safe) result.push({status, path: safe, source: 'working-tree'})
  }
  return result
}

// 服务端仅交付已核验的路径增量。用同一次受控读取的 blob ID 比较固定提交，
// 不把正文、哈希或可信归属记录传给 CLI，也不让 Git 重新打开工作树计划。
export function milestoneBrief(root: string, record?: PlanOwnership): {
  ownership: OwnershipView; head?: string | null; change?: ProjectChange
} {
  const head = record ? inspectGitBaseline(root).head : null
  const {ownership, blobId} = guardedPlan(root, record, false, head?.length === 64 ? 'sha256' : 'sha1')
  if (!record || !blobId) return {ownership}
  const file = record.path
  const entry = head ? attempt(root, ['ls-tree', '-z', head, '--', file]).value : ''
  if (entry === null) return {ownership}
  const original = /^\d+ blob ([0-9a-f]+)\t/.exec(entry)?.[1]
  if (original === blobId) return {ownership}
  return {ownership, head, change: {path: file, status: entry ? 'M' : '??', source: 'working-tree'}}
}

function compareBaselines(cwd: string, current: GitBaseline, previousCwd: string | undefined,
  previousRef: string | null | undefined, maxChanges: number, planChange?: ProjectChange): ProjectChangeSet {
  const limit = Math.max(5, Math.min(200, Math.trunc(maxChanges) || PROJECT_BRIEF_LIMITS.changes))
  const previousFromCwd = previousCwd ? inspectGitBaseline(previousCwd) : null
  const from = (previousFromCwd?.available && previousFromCwd.head
    ? verifyCommit(cwd, previousFromCwd.head)
    : null) || verifyCommit(cwd, previousRef)
  const changes: ProjectChange[] = []
  let reason = ''

  if (from && current.head && from !== current.head) {
    const diff = attempt(cwd, ['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', from, current.head])
    if (diff.value != null) changes.push(...parseNameStatus(diff.value, 'baseline'))
    else reason = '两个 Git 基线之间的差异不可读取，已降级为当前工作树状态。' + (diff.error ? ' ' + diff.error : '')
  } else if (previousRef && !from) {
    reason = '旧基线提交已失效或不在当前工作树中，已降级为当前工作树状态。'
  } else if (!from && (previousCwd || previousRef)) {
    reason = '上一执行没有可用的 Git 基线，已降级为当前工作树状态。'
  } else if (!from) {
    reason = '首轮没有上一 Git 基线，增量只列当前工作树的未提交变化。'
  }

  // 显式入口索引只列路径。工作树状态检查可能为比较内容而打开文件。
  const exclusions = [MILESTONE_PLAN_PATH, MANAGED_COPY_PATH]
  if (planChange) changes.push(planChange)
  const status = attempt(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal',
    '--no-renames', '--', ...exclusions.map(file => ':(top,exclude,icase)' + file)])
  if (status.value != null) {
    for (const item of parseStatus(status.value)) {
      if (!changes.some(existing => existing.path === item.path)) changes.push(item)
    }
  } else if (!reason) {
    reason = '当前工作树状态不可读取。' + (status.error ? ' ' + status.error : '')
  }

  const unique = new Map<string, ProjectChange>()
  for (const change of changes) if (!unique.has(change.path)) unique.set(change.path, change)
  const ordered = [...unique.values()]
  return {
    available: Boolean(from || current.head || status.value != null),
    from,
    to: current.head,
    reason,
    changes: ordered.slice(0, limit),
    total: ordered.length,
    truncated: ordered.length > limit,
  }
}

export function buildProjectBrief(input: BuildProjectBriefInput): ProjectBrief {
  const cwd = path.resolve(input.cwd)
  const baseline = inspectGitBaseline(cwd)
  const projectRoot = canonical(input.projectRoot || baseline.root || cwd)
  const ownership = input.plan?.ownership ?? input.planOwnership ?? loadMilestones(projectRoot, [], {enforceOwnership:true}).ownership!
  const planChange = !path.relative(projectRoot, baseline.root) && input.plan?.head === baseline.head
    ? input.plan.change : undefined
  return {
    version: 1,
    milestones: {ownership},
    generatedAt: new Date().toISOString(),
    projectName: path.basename(projectRoot) || '项目',
    projectRoot,
    worktree: canonical(cwd),
    baseline,
    ...(input.includeIndex === false ? {} : {
      index: buildEntryIndex(cwd, baseline, input.maxEntries ?? PROJECT_BRIEF_LIMITS.entries),
    }),
    changes: compareBaselines(cwd, baseline, input.previousCwd, input.previousRef,
      input.maxChanges ?? PROJECT_BRIEF_LIMITS.changes, planChange),
    relatedTasks: (input.relatedTasks ?? []).slice(0, PROJECT_BRIEF_LIMITS.relatedTasks),
    limits: PROJECT_BRIEF_LIMITS,
  }
}

export function relatedTaskBriefs(tasks: any[], taskId: string): RelatedTaskBrief[] {
  const source = tasks.find(task => String(task?.id ?? '') === taskId)
  if (!source) return []
  const dependencies = new Set(Array.isArray(source.dependencies) ? source.dependencies.map(String) : [])
  const result: RelatedTaskBrief[] = []
  const seen = new Set<string>([taskId])
  const add = (task: any, relation: RelatedTaskBrief['relation']) => {
    const id = String(task?.id ?? '').trim()
    if (!id || seen.has(id) || result.length >= PROJECT_BRIEF_LIMITS.relatedTasks) return
    seen.add(id)
    result.push({
      id: bounded(id, 80),
      title: oneLine(task.title || id, PROJECT_BRIEF_LIMITS.textChars) || id,
      status: oneLine(task.status || 'unknown', 40),
      relation,
    })
  }
  for (const task of tasks) {
    if (String(task?.id ?? '') === taskId) continue
    if (String(task?.id ?? '') === String(source.parentId ?? '')) add(task, '父工单')
    else if (String(task?.id ?? '') === String(source.sourceTaskId ?? '')) add(task, '来源工单')
  }
  for (const task of tasks) {
    if (dependencies.has(String(task?.id ?? ''))) add(task, '依赖')
  }
  for (const task of tasks) {
    if (String(task?.parentId ?? '') === taskId || String(task?.sourceTaskId ?? '') === taskId) add(task, '派生工单')
  }
  return result
}

function baselineLine(brief: ProjectBrief): string {
  const baseline = brief.baseline
  if (!baseline.available) return 'Git 基线  暂无可用提交' + (baseline.reason ? '。' + baseline.reason : '')
  return 'Git 基线  ' + (baseline.short || baseline.head) + (baseline.reason ? '。' + baseline.reason : '')
}

function indexLines(brief: ProjectBrief): string[] {
  const index = brief.index
  if (!index) return [queryLine(brief)]
  const lines = ['入口索引  ' + index.entries.length + '/' + index.total +
    (index.truncated ? '（已截断，可按路径继续查询）' : '') +
    (index.reused ? '（复用同基线索引）' : '')]
  for (const entry of index.entries) lines.push('- ' + entry)
  if (index.reason) lines.push('索引说明  ' + index.reason)
  return lines
}

interface BriefBlock {
  summary: string
  entries: string[]
  total: number
}

function changeBlock(brief: ProjectBrief): BriefBlock {
  const changes = brief.changes
  if (!changes.available) return {summary: '增量  不可用。' + changes.reason, entries: [], total: 0}
  if (!changes.changes.length) {
    return {summary: '增量  没有新变化。' + (changes.reason ? ' ' + changes.reason : ''), entries: [], total: 0}
  }
  return {
    summary: '增量  ' + changes.changes.length + '/' + changes.total +
      (changes.truncated ? '（已截断）' : '') + (changes.reason ? '。' + changes.reason : ''),
    entries: changes.changes.map(change => '- ' + change.status + ' ' + change.path +
      (change.source === 'working-tree' ? '（当前工作树）' : '')),
    total: changes.changes.length,
  }
}

function relatedBlock(brief: ProjectBrief): BriefBlock {
  return {
    summary: brief.relatedTasks.length ? '相关工单  只列出本单依赖或层级关系' : '相关工单  无',
    entries: brief.relatedTasks.map(task => '- ' + task.id + ' ' + task.title +
      ' [' + task.status + ']（' + task.relation + '）'),
    total: brief.relatedTasks.length,
  }
}

function renderBlock(block: BriefBlock): string[] {
  const omitted = Math.max(0, block.total - block.entries.length)
  const summary = omitted
    ? block.summary + '（其余 ' + omitted + ' 条已省略，可按需查询）'
    : block.summary
  return [summary, ...block.entries]
}

function changeLines(brief: ProjectBrief): string[] {
  return renderBlock(changeBlock(brief))
}

function relatedLines(brief: ProjectBrief): string[] {
  return renderBlock(relatedBlock(brief))
}

/**
 * 查询命令放在尾部且必须完整保留。超出预算时只从后往前裁剪增量/关联条目，
 * 避免 80 条长路径把两条查询命令截断。
 */
function composeBudgetedSection(header: string[], blocks: BriefBlock[], footer: string[], max: number): string {
  const kept = blocks.map(block => ({...block, entries: [...block.entries]}))
  const render = () => [
    ...header,
    ...kept.flatMap(renderBlock),
    ...footer,
  ].join('\n')

  for (let index = kept.length - 1; index >= 0 && render().length > max; index -= 1) {
    while (kept[index].entries.length && render().length > max) kept[index].entries.pop()
  }

  const body = render()
  if (body.length <= max) return body

  const tail = footer.join('\n')
  const headerBudget = Math.max(1, max - tail.length - 3)
  return bounded(header.join('\n'), headerBudget) + '\n…\n' + tail
}

export const ENGINEERING_BRIEF='遵循项目规则和用户指示，核对目标、位置、已有改动和验收条件。从正常入口验证最小结果，先在授权内查证，只问影响做法的问题。局部核对行为，跨接口验证成功和失败，高风险写入先核对象、权限和恢复条件。保留首错，超时先查结果再重试。BatonOps 正常流程通过后默认由调度自动本地提交并合入。保留已有手动限制，用户要求手工验收或禁止合入时在合入前停下。分别报告验证、合入和发布结果。'

export function formatProjectBrief(brief: ProjectBrief): string {
  return [
    '项目导览 · ' + brief.projectName,
    '工作树  ' + brief.worktree,
    baselineLine(brief),
    ...(brief.milestones ? ['里程碑  ' + brief.milestones.ownership.status] : []),
    ...indexLines(brief),
    ...changeLines(brief),
    ...relatedLines(brief),
    ENGINEERING_BRIEF,
  ].join('\n')
}

const CLI_ENTRY = fileURLToPath(new URL('./cli.ts', import.meta.url))

function powershellQuote(value: string): string {
  // PowerShell 把 ASCII 单引号和四种弯单引号都当定界符，单引号内需双写转义。
  return "'" + value.replace(/['‘’‚‛]/g, character => character + character) + "'"
}

function posixQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

export function briefCommand(projectRoot: string, json = false, platform = process.platform): string {
  // 两个平台都直接调用 node 执行调度入口，不依赖交付树之外未安装的全局 ao 命令；
  // Windows 走 PowerShell 单引号，POSIX 走 sh 单引号。--project 固定项目根以连到
  // 主项目服务，空工作树、外部仓库和子目录可直接执行，空格、$release 和 %TEMP% 不会被展开。
  const command = platform === 'win32'
    ? 'node --disable-warning=ExperimentalWarning ' + powershellQuote(CLI_ENTRY) +
      ' brief --project ' + powershellQuote(projectRoot)
    : 'node --disable-warning=ExperimentalWarning ' + posixQuote(CLI_ENTRY) +
      ' brief --project ' + posixQuote(projectRoot)
  return json ? command + ' --json' : command
}

function queryLine(brief: ProjectBrief): string {
  return '按需查询  需要时运行 ' + briefCommand(brief.projectRoot) +
    ' 查询（' + briefCommand(brief.projectRoot, true) + ' 输出结构化结果）'
}

function locationText(input: WorkerPromptInput, concise = false): string {
  const worktree = input.worktree ? path.resolve(input.worktree) : ''
  const cwd = path.resolve(input.cwd)
  if (input.isolation === 'shared-readonly') {
    return '工作目录\n' + cwd + '\n共享只读：使用项目根当前提交读取，不创建独立工作树，也不要修改、暂存、提交、切换分支或写回项目。'
  }
  const location = '工作目录\n' + cwd + (worktree && worktree.toLowerCase() !== cwd.toLowerCase()
    ? '\nGit 工作树\n' + worktree
    : '')
  return location + (concise ? '' : '\n请在此工作树完成任务。报告改动、测试命令和实际结果，交由总控验收。')
}

function workerBriefSection(brief: ProjectBrief, mode: 'new' | 'resume', hasResumableSession = false): string {
  if (mode === 'resume') {
    const {from, to, total} = brief.changes
    const previous = from && to && from !== to ? from : null
    const blocks = hasResumableSession
      ? (previous || total > 0 ? [changeBlock(brief)] : [])
      : [changeBlock(brief), relatedBlock(brief)]
    return composeBudgetedSection([
      '同树恢复 · 增量上下文',
      hasResumableSession
        ? '沿用当前原生会话和工作树。'
        : '沿用当前工作树继续办理，并保留已有的执行记录。',
      ...(hasResumableSession && previous ? ['上一基线  ' + previous.slice(0, 12)] : []),
      baselineLine(brief).replace('Git 基线', '当前基线'),
    ], blocks, [queryLine(brief)], PROJECT_BRIEF_LIMITS.resumePromptChars)
  }
  return composeBudgetedSection([
    '项目导览（按本单真实工作树的 Git 基线生成）',
    '项目  ' + brief.projectName,
    baselineLine(brief),
  ], [changeBlock(brief), relatedBlock(brief)], [queryLine(brief)],
  PROJECT_BRIEF_LIMITS.promptChars)
}

export function buildWorkerPrompt(input: WorkerPromptInput): string {
  const task = input.task
  const extra = bounded(input.extra, 8000)
  if (input.mode === 'resume' && input.hasResumableSession === true) {
    return [
      extra || '请继续办理当前工单。',
      '沿用工单  ' + oneLine(task.id, 80) + '  ' + oneLine(task.title),
      workerBriefSection(input.brief, 'resume', true),
      locationText(input, true),
    ].join('\n\n')
  }

  // 没有路由元数据的旧调用沿用默认护栏。只有明确的 DeepSeek 路由才豁免省额指引。
  const deepseek = input.adapter?.trim().toLowerCase() === 'dsh' ||
    [input.model, input.profileId].some(value => value && /deepseek|codex-ds/i.test(value))
  const policies = [
    ENGINEERING_BRIEF,
    WORKER_TEST_POLICY,
    input.isolation === 'shared-readonly' ? '' : WORKER_COMMIT_POLICY,
    deepseek ? '' : WORKER_SUBAGENT_POLICY,
    (input.platform ?? process.platform) === 'win32' ? WORKER_WINDOWS_SERIAL_POLICY : '',
  ]

  if (input.mode === 'resume') {
    const taskOriginal = [
      '任务原文',
      task.id + '  ' + task.title,
      task.prompt,
      '验收条件',
      task.acceptance,
    ].filter(Boolean).join('\n')
    return [
      extra || '请沿用当前工作树，报告上次执行的结果、已验证和仍待处理的事项。',
      taskOriginal,
      workerBriefSection(input.brief, 'resume'),
      locationText(input),
      ...policies,
    ].filter(Boolean).join('\n\n')
  }

  const previous = bounded(input.previousResult, 8000)
  return [
    input.rolePrompt,
    task.prompt,
    '验收条件\n' + task.acceptance,
    extra ? '总控补充\n' + extra : '',
    previous ? '上次执行交接\n' + previous : '',
    workerBriefSection(input.brief, 'new'),
    locationText(input),
    ...policies,
  ].filter(Boolean).join('\n\n')
}
