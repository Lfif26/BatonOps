import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import {
  buildBusinessArchitecture,
  type BusinessArchitectureAcceptance,
  type BusinessArchitectureGraph,
  type BusinessArchitectureTask,
  type BusinessModuleDefinition
} from './business-architecture.ts'
import { MILESTONE_EVIDENCE_PATH, evidenceManifest, evidenceRecord } from './milestone-evidence.ts'

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const TASK_ID = /T-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*/g
const GIT_TIMEOUT_MS = 15_000

/** 仅读取工单摘要和验收事件的 Store 子集。 */
export interface BusinessArchitectureStore {
  root: string
  tasks(): any[]
  db?: any
}

export interface ProjectBusinessArchitectureOptions {
  root?: string
  configPath?: string
  milestonePath?: string
  tasks?: readonly BusinessArchitectureTask[]
  acceptedCommits?: readonly BusinessArchitectureAcceptance[]
  gitTimeoutMs?: number
}

export type BusinessArchitectureConfigStatus = 'loaded' | 'missing' | 'invalid'

export interface ProjectBusinessArchitectureResult {
  version: 1
  root: string
  configPath: string
  milestonePath: string
  configured: boolean
  configStatus: BusinessArchitectureConfigStatus
  configError: string | null
  unknownReasons: string[]
  sources: {
    taskCount: number
    configAcceptedCommits: number
    milestoneCommits: number
    storedAcceptedCommits: number
  }
  historicalAttributions: HistoricalAttribution[]
  graph: BusinessArchitectureGraph
}

interface CommitInfo {
  subject: string
  parents: string[]
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function repositoryPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const result = value.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!result || result.startsWith('/') || /^[a-z]:/i.test(result) || result.includes('\0') ||
      result.split('/').includes('..')) return null
  return result
}

function declarationMatchesFile(declaration: string, file: string): boolean {
  if (/[*?\[\]{}()]/.test(declaration)) return path.posix.matchesGlob(file, declaration)
  return declaration === file || file.startsWith(declaration + '/')
}

interface WorktreeFiles {
  files: string[]
  unreadable: string[]
}

function worktreeFiles(root: string, timeoutMs: number): Promise<WorktreeFiles | null> {
  return new Promise(resolve => {
    const args = ['--no-optional-locks', 'ls-files', '-z', '--cached', '--others', '--exclude-standard',
      '--deduplicate', '--', ':(top,exclude).ao/worktrees']
    execFile('git', args, {cwd: root, encoding: 'utf8', windowsHide: true, timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024}, (error, stdout) => {
      if (error) return resolve(null)
      let realRoot: string
      try {
        realRoot = realpathSync.native(root)
      } catch {
        return resolve(null)
      }
      const files: string[] = []
      const unreadable: string[] = []
      for (const file of stdout.split('\0').filter(Boolean)) {
        const absolute = path.join(realRoot, file)
        try {
          // 索引可能仍列出已删除的路径，也可能指向后来被替换为链接的目录。
          if (lstatSync(absolute).isFile() && !path.relative(absolute, realpathSync.native(absolute))) files.push(file)
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable.push(file)
        }
      }
      resolve({files, unreadable})
    })
  })
}

function declarationUnknowns(
  module: BusinessArchitectureGraph['modules'][number],
  worktree: WorktreeFiles | null
): string[] {
  const reasons: string[] = []
  for (const declaration of module.paths) {
    const matches = (file: string) => declarationMatchesFile(declaration, file)
    const present = worktree?.files.some(matches)
    if (!worktree || (!present && worktree.unreadable.some(matches))) {
      reasons.push(`模块 ${module.id} 的声明路径无法在工作树中核实：${declaration}`)
    } else if (!present) {
      reasons.push(`模块 ${module.id} 的声明路径未匹配工作树中的文件：${declaration}`)
    } else if (!module.sourcePaths.some(file => matches(file) && worktree.files.includes(file))) {
      reasons.push(`模块 ${module.id} 的声明路径缺少与工作树文件对应的 HEAD 源码证据：${declaration}`)
    }
  }
  return reasons
}

function readJson(file: string): {value?: unknown; missing?: boolean; error?: string} {
  try {
    return {value: JSON.parse(readFileSync(file, 'utf8'))}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {missing: true}
    return {error: (error as Error).message}
  }
}

interface ParsedConfig {
  config: {version: 1; modules: BusinessModuleDefinition[]} | null
  acceptedCommits: BusinessArchitectureAcceptance[]
  error: string
  unknownReasons: string[]
}

function parseConfigFile(value: unknown): ParsedConfig {
  const unknownReasons: string[] = []
  if (!isObject(value)) return {config: null, acceptedCommits: [], error: '业务架构配置必须是 JSON 对象', unknownReasons}
  const raw = isObject(value.config) ? value.config : value
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.modules)) {
    return {config: null, acceptedCommits: [], error: '业务架构配置需要 version:1 和 modules 数组', unknownReasons}
  }
  const ids = new Set<string>()
  const modules: BusinessModuleDefinition[] = []
  for (const [index, item] of raw.modules.entries()) {
    if (!isObject(item)) return {config: null, acceptedCommits: [], error: `第 ${index + 1} 个模块不是对象`, unknownReasons}
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || ids.has(id)) return {config: null, acceptedCommits: [], error: `第 ${index + 1} 个模块缺少唯一 ID`, unknownReasons}
    ids.add(id)
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!name) return {config: null, acceptedCommits: [], error: `模块 ${id} 缺少名称`, unknownReasons}
    if (!Array.isArray(item.paths) || item.paths.length === 0) {
      return {config: null, acceptedCommits: [], error: `模块 ${id} 需要至少一个源码路径`, unknownReasons}
    }
    const paths: string[] = []
    for (const candidate of item.paths) {
      const normalized = repositoryPath(candidate)
      if (!normalized) return {config: null, acceptedCommits: [], error: `模块 ${id} 的路径无效：${String(candidate)}`, unknownReasons}
      paths.push(normalized)
    }
    let declaredDependencies: string[] | undefined
    if (item.declaredDependencies !== undefined) {
      if (!Array.isArray(item.declaredDependencies) ||
          !item.declaredDependencies.every(entry => typeof entry === 'string' && entry.trim())) {
        return {config: null, acceptedCommits: [], error: `模块 ${id} 的依赖声明无效`, unknownReasons}
      }
      declaredDependencies = [...new Set(item.declaredDependencies.map((entry: string) => entry.trim()))]
    }
    const validLanes = new Set(['presentation', 'application', 'domain', 'infrastructure'])
    const lane = typeof item.lane === 'string' && validLanes.has(item.lane.trim()) ? item.lane.trim() as BusinessModuleDefinition['lane'] : undefined
    const category = Number.isInteger(item.category) && item.category >= 1 && item.category <= 8 ? item.category : undefined
    const icon = typeof item.icon === 'string' && /^[a-z0-9-]+$/.test(item.icon.trim()) ? item.icon.trim() : undefined
    modules.push({
      id,
      name,
      ...(typeof item.description === 'string' ? {description: item.description} : {}),
      ...(lane ? {lane} : {}),
      ...(category ? {category} : {}),
      ...(icon ? {icon} : {}),
      paths,
      declaredDependencies
    })
  }

  const acceptedCommits: BusinessArchitectureAcceptance[] = []
  const rawAccepted = value.acceptedCommits
  if (rawAccepted !== undefined) {
    if (!Array.isArray(rawAccepted)) {
      unknownReasons.push('业务架构配置中的 acceptedCommits 不是数组，已忽略')
    } else {
      for (const record of rawAccepted) {
        if (!isObject(record) || typeof record.sha !== 'string' || !OBJECT_ID.test(record.sha)) {
          unknownReasons.push('业务架构配置中存在缺少有效提交 SHA 的验收记录')
          continue
        }
        const taskIds = Array.isArray(record.taskIds)
          ? [...new Set(record.taskIds.filter((id: unknown) => typeof id === 'string' && id.trim()).map((id: string) => id.trim()))]
          : []
        acceptedCommits.push({sha: record.sha.toLowerCase(), taskIds})
      }
    }
  }
  return {config: {version: 1, modules}, acceptedCommits, error: '', unknownReasons}
}

function storeTasks(store: BusinessArchitectureStore, unknownReasons: string[]): BusinessArchitectureTask[] {
  let rows: any[]
  try {
    rows = store.tasks()
  } catch {
    unknownReasons.push('无法从 Store 读取工单摘要')
    return []
  }
  const tasks: BusinessArchitectureTask[] = []
  for (const row of rows) {
    const id = typeof row?.id === 'string' ? row.id.trim() : ''
    if (!id) continue
    tasks.push({
      id,
      ...(typeof row.title === 'string' ? {title: row.title} : {}),
      ...(typeof row.status === 'string' ? {status: row.status} : {})
    })
  }
  return tasks
}

function taskIdsFromSubject(subject: string, allowed: readonly string[]): string[] {
  // 仓库用 [T-...] 标记提交归属；验收清单的 taskIds 只用于合并提交的父提交回退。
  const bracketed = [...subject.matchAll(/\[(T-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*)\]/g)].map(match => match[1])
  if (bracketed.length) return [...new Set(bracketed)]
  const found = [...subject.matchAll(TASK_ID)].map(match => match[0])
  const filtered = allowed.length ? found.filter(id => allowed.includes(id)) : found
  return [...new Set(filtered.length ? filtered : found)]
}

function gitCommitInfoBatch(
  root: string,
  shas: readonly string[],
  timeoutMs: number
): Promise<{info: Map<string, CommitInfo>; error: string}> {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', 'show', '-s', '--format=%H%x1f%P%x1f%s%x1e', ...shas], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024
    }, (error, stdout, stderr) => {
      // 即使整批失败也保留已输出的提交信息，供调用方判断缺失项。
      const info = new Map<string, CommitInfo>()
      for (const chunk of String(stdout ?? '').split('\x1e')) {
        const line = chunk.replace(/^\s+/, '')
        if (!line) continue
        const [sha, parents = '', subject = ''] = line.split('\x1f')
        if (!OBJECT_ID.test(sha)) continue
        info.set(sha.toLowerCase(), {
          subject,
          parents: parents.split(' ').filter(value => OBJECT_ID.test(value)).map(value => value.toLowerCase())
        })
      }
      resolve({info, error: error ? String(stderr || error.message || '') : ''})
    })
  })
}

async function gitCommitInfo(root: string, shas: readonly string[], timeoutMs: number): Promise<Map<string, CommitInfo>> {
  const valid = [...new Set(shas.filter(sha => OBJECT_ID.test(sha)))].map(sha => sha.toLowerCase())
  if (!valid.length) return new Map()
  const batch = await gitCommitInfoBatch(root, valid, timeoutMs)
  if (!batch.error) return batch.info
  // 一个格式合法但不存在的 SHA 会让整批 git show 失败；逐条降级读取，
  // 保证同批真实可达提交仍保留自己的工单归属与元数据。
  if (!/bad object|unknown revision|invalid object name/i.test(batch.error)) return batch.info
  const info = new Map(batch.info)
  for (const sha of valid) {
    if (info.has(sha)) continue
    const single = await gitCommitInfoBatch(root, [sha], timeoutMs)
    if (!single.error) for (const [key, value] of single.info) info.set(key, value)
  }
  return info
}

interface MilestoneCommit {
  sha: string
  allowedTaskIds: string[]
}

function readMilestone(file: string, unknownReasons: string[]): MilestoneCommit[] {
  const parsed = readJson(file)
  if (parsed.missing) {
    unknownReasons.push('未找到验收证据文件 ' + MILESTONE_EVIDENCE_PATH)
    return []
  }
  if (parsed.error) {
    unknownReasons.push('无法读取验收证据文件：' + parsed.error)
    return []
  }
  const manifest = evidenceManifest(parsed.value)
  if (!manifest) {
    unknownReasons.push('验收证据文件格式无效')
    return []
  }
  const commits: MilestoneCommit[] = []
  for (const [milestone, value] of Object.entries(manifest.milestones)) {
    const record = evidenceRecord(value)
    if (!record) {
      unknownReasons.push(`里程碑 ${milestone} 的验收记录无效`)
      continue
    }
    for (const sha of record.commits) commits.push({sha, allowedTaskIds: record.taskIds})
  }
  return commits
}

async function resolveMilestoneCommits(
  root: string,
  commits: readonly MilestoneCommit[],
  timeoutMs: number,
  unknownReasons: string[]
): Promise<BusinessArchitectureAcceptance[]> {
  if (!commits.length) return []
  const first = await gitCommitInfo(root, commits.map(commit => commit.sha), timeoutMs)
  const parentShas = [...new Set([...first.values()].flatMap(info => info.parents).filter(sha => !first.has(sha)))]
  const parents = parentShas.length
    ? await gitCommitInfo(root, parentShas, timeoutMs)
    : new Map<string, CommitInfo>()
  const acceptances: BusinessArchitectureAcceptance[] = []
  for (const commit of commits) {
    const info = first.get(commit.sha)
    if (!info) {
      unknownReasons.push(`无法读取验收提交 ${commit.sha.slice(0, 12)} 的提交信息`)
      acceptances.push({sha: commit.sha, taskIds: []})
      continue
    }
    let taskIds = taskIdsFromSubject(info.subject, commit.allowedTaskIds)
    if (!taskIds.length && info.parents.length > 1) {
      // 绘图使用相对第一父的差异，合并带入的改动来自其余父提交。
      // 只从被合入侧继承工单，既不会把反向合并带入的 main 改动记给分支工单，
      // 也不会让普通单父提交继承父提交的工单。
      const mergedSideIds = info.parents.slice(1).flatMap(sha => {
        const parent = parents.get(sha) ?? first.get(sha)
        return parent ? taskIdsFromSubject(parent.subject, commit.allowedTaskIds) : []
      })
      const allowedParents = mergedSideIds.filter(id => commit.allowedTaskIds.includes(id))
      if (allowedParents.length) taskIds = [...new Set(allowedParents)]
    }
    if (!taskIds.length) {
      unknownReasons.push(`验收提交 ${commit.sha.slice(0, 12)} 没有可核实的工单记录`)
    }
    acceptances.push({sha: commit.sha, taskIds})
  }
  return acceptances
}

type HistoricalAttribution={sha:string;taskId:string;runId:string|null}
function storedAcceptances(store: BusinessArchitectureStore, unknownReasons: string[], history:HistoricalAttribution[]): BusinessArchitectureAcceptance[] {
  let rows: any[]
  try {
    rows = store.db?.prepare("SELECT taskId,runId,data,(SELECT id FROM runs WHERE taskId=e.taskId ORDER BY rowid DESC LIMIT 1) AS currentRunId FROM events e WHERE type='task.accepted' ORDER BY seq").all() ?? []
  } catch {
    unknownReasons.push('无法读取 Store 中的 task.accepted 验收事件')
    return []
  }
  const acceptances: BusinessArchitectureAcceptance[] = []
  for (const row of rows) {
    let data: any
    try {
      data = JSON.parse(String(row.data ?? '{}'))
    } catch {
      continue
    }
    if (!isObject(data) || (data.changed !== true && data.changed !== undefined)) continue
    // 旧版仅记录 merged / commit，图谱仍逐个核对 HEAD 可达性和第一父差异。
    const candidates = data.changed === true
      ? [data.projectCommit, data.merged, data.commit]
      : [data.merged, data.commit]
    const sha = candidates
      .find(value => typeof value === 'string' && OBJECT_ID.test(value))
    const taskId = typeof row.taskId === 'string' ? row.taskId.trim() : ''
    if (!sha || !taskId) {
      unknownReasons.push('Store 中存在缺少提交 SHA 或工单的已验收事件')
      continue
    }
    // Preserve reachable historical commits without assigning a current task pass.
    const historical=('historicalOnly' in data&&data.historicalOnly!==false)||
      !row.runId||row.runId!==row.currentRunId
    if(historical)history.push({sha:String(sha).toLowerCase(),taskId,runId:row.runId??null})
    acceptances.push({sha: String(sha).toLowerCase(), taskIds: historical?[]:[taskId]})
  }
  return acceptances
}

function mergeAcceptances(records: readonly BusinessArchitectureAcceptance[]): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>()
  for (const record of records) {
    if (typeof record.sha !== 'string' || !OBJECT_ID.test(record.sha)) continue
    const sha = record.sha.toLowerCase()
    const taskIds = merged.get(sha) ?? new Set<string>()
    for (const taskId of record.taskIds ?? []) {
      if (typeof taskId === 'string' && taskId.trim()) taskIds.add(taskId.trim())
    }
    merged.set(sha, taskIds)
  }
  return merged
}

/**
 * 独立读取 docs/business-architecture.json，不读取或改写现有 modules 配置。
 * 缺失配置或证据时返回显式 unknown，不猜测仓库拓扑。
 */
export async function loadProjectBusinessArchitecture(
  store: BusinessArchitectureStore,
  options: ProjectBusinessArchitectureOptions = {}
): Promise<ProjectBusinessArchitectureResult> {
  const root = path.resolve(options.root ?? store.root)
  const configPath = path.resolve(options.configPath ?? path.join(root, 'docs', 'business-architecture.json'))
  const milestonePath = path.resolve(options.milestonePath ?? path.join(root, MILESTONE_EVIDENCE_PATH))
  const timeoutMs = Number.isSafeInteger(options.gitTimeoutMs)
    ? Math.min(60_000, Math.max(100, options.gitTimeoutMs!))
    : GIT_TIMEOUT_MS
  const unknownReasons: string[] = []

  const file = readJson(configPath)
  let configStatus: BusinessArchitectureConfigStatus = 'loaded'
  let config: {version: 1; modules: BusinessModuleDefinition[]} | undefined
  let configError: string | null = null
  let configAccepted: BusinessArchitectureAcceptance[] = []
  if (file.missing) {
    configStatus = 'missing'
    unknownReasons.push('未配置 docs/business-architecture.json，业务模块拓扑未知')
  } else if (file.error) {
    configStatus = 'invalid'
    configError = file.error
    unknownReasons.push('无法读取业务架构配置：' + file.error)
  } else {
    const parsed = parseConfigFile(file.value)
    unknownReasons.push(...parsed.unknownReasons)
    if (!parsed.config) {
      configStatus = 'invalid'
      configError = parsed.error
      unknownReasons.push('业务架构配置无效：' + parsed.error)
    } else {
      config = parsed.config
      configAccepted = parsed.acceptedCommits
      if (!config.modules.length) unknownReasons.push('业务架构配置没有声明任何模块')
    }
  }
  const configured = configStatus === 'loaded' && Boolean(config?.modules.length)

  const tasks = storeTasks(store, unknownReasons)
  const mergedTasks = new Map<string, BusinessArchitectureTask>()
  for (const task of tasks) mergedTasks.set(task.id, task)
  for (const task of options.tasks ?? []) {
    if (typeof task?.id !== 'string' || !task.id.trim()) continue
    mergedTasks.set(task.id, {...mergedTasks.get(task.id), ...task})
  }

  const milestone = readMilestone(milestonePath, unknownReasons)
  const milestoneAccepted = await resolveMilestoneCommits(root, milestone, timeoutMs, unknownReasons)
  const history:HistoricalAttribution[]=[]
  const storeAccepted = storedAcceptances(store, unknownReasons, history)
  const mergedAccepted = mergeAcceptances([
    ...configAccepted,
    ...milestoneAccepted,
    ...storeAccepted,
    ...(options.acceptedCommits ?? [])
  ])
  const acceptedCommits = [...mergedAccepted].map(([sha, taskIds]) => ({sha, taskIds: [...taskIds].sort()}))

  const [graph, worktree] = await Promise.all([
    buildBusinessArchitecture({
      root,
      ...(configured ? {config} : {}),
      tasks: [...mergedTasks.values()],
      acceptedCommits
    }),
    configured ? worktreeFiles(root, timeoutMs) : null
  ])
  const reachable=new Set(graph.modules.flatMap(module=>module.acceptedCommits.map(commit=>commit.sha)))
  const pathUnknowns: string[] = []
  for (const module of graph.modules) {
    const reasons = declarationUnknowns(module, worktree)
    if (!reasons.length) continue
    module.unknownReasons = [...new Set([...module.unknownReasons, ...reasons])]
    if (module.evidenceStatus === 'verified') module.evidenceStatus = 'partial'
    pathUnknowns.push(...reasons)
  }
  if (pathUnknowns.length) {
    unknownReasons.push(...pathUnknowns)
    graph.summary.unknownReasons = [...new Set([...graph.summary.unknownReasons, ...pathUnknowns])]
    if (graph.summary.evidenceStatus === 'verified') graph.summary.evidenceStatus = 'partial'
  }

  return {
    version: 1,
    root,
    configPath,
    milestonePath,
    configured,
    configStatus,
    configError,
    unknownReasons: [...new Set(unknownReasons)],
    historicalAttributions:history.filter(item=>reachable.has(item.sha)),
    sources: {
      taskCount: mergedTasks.size,
      configAcceptedCommits: configAccepted.length,
      milestoneCommits: milestone.length,
      storedAcceptedCommits: storeAccepted.length
    },
    graph
  }
}
