import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

export const MILESTONE_EVIDENCE_PATH = 'docs/milestone-acceptance.json'

export interface MilestoneEvidenceRecord {
  taskIds: string[]
  commits: string[]
}

export interface MilestoneEvidenceV1 {
  version: 1
  targetBranch: string
  milestones: Record<string, MilestoneEvidenceRecord>
}

export interface MilestoneEvidenceOptions {
  /** 省略时读取项目验收文件。 */
  evidence?: unknown
  /** 严格加载由项目配置指定，不能从验收清单自授权。 */
  targetBranch?: string
  /** 测试或调用方可以提供已确认的目标提交，覆盖本地分支查询。 */
  targetCommit?: string
}

type CommitResult = 'verified' | 'target-unavailable' | 'git-unavailable' | 'commits-unreachable' | 'manifest-change'

export type MilestoneAcceptance =
  | {source: 'plan'}
  | {source: 'evidence'; result: 'invalid-record'}
  | {source: 'evidence'; result: CommitResult | 'tasks-not-done'; commits: string[]}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const TASK_ID = /^T-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*$/
const MAX_RECORD_COMMITS = 64
const MAX_CACHE_ENTRIES = 128
const GIT_BUDGET_MS = 2_000
const GIT_RETRY_MS = 5_000

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validLocalBranch(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('-') ||
      value === 'HEAD' || value === '@' || value.startsWith('refs/') ||
      value.includes('..') || value.includes('@{') || value.endsWith('.') ||
      /[\x00-\x20\x7f~^:?*\[\\]/.test(value)) return false
  return value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
}

export function evidenceManifest(value: unknown): {targetBranch: string; milestones: Record<string, unknown>} | null {
  if (!object(value) || value.version !== 1 || !validLocalBranch(value.targetBranch) || !object(value.milestones)) {
    return null
  }
  if (!Object.keys(value.milestones).every(id => /^M\d{2,4}$/.test(id))) return null
  return {targetBranch: value.targetBranch, milestones: value.milestones}
}

function validIds(value: unknown, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.length > 0 &&
    Array.from(value).every(id => typeof id === 'string' && pattern.test(id))
}

export function evidenceRecord(value: unknown): MilestoneEvidenceRecord | null {
  if (!object(value) || !validIds(value.taskIds, TASK_ID) || !Array.isArray(value.commits) ||
      value.commits.length > MAX_RECORD_COMMITS || !validIds(value.commits, OBJECT_ID)) return null
  return {
    taskIds: [...new Set(value.taskIds)],
    commits: [...new Set(value.commits.map(commit => commit.toLowerCase()))],
  }
}

/** 单项登记前校验，调用方在写入事务中提供可信任务和目标分支，不生成历史记录。 */
export function validateMilestoneEvidence(root: string, branch: string, tasks: readonly {id: string; status: string}[],
                                          candidate: unknown): MilestoneEvidenceRecord {
  const record = evidenceRecord(candidate)
  if (!record || !validLocalBranch(branch) || !record.taskIds.every(id => {
    const matches = tasks.filter(task => task.id === id)
    return matches.length === 1 && matches[0].status === 'done'
  })) throw new Error('验收记录无效或关联工单未完成')
  const result = verifyEvidenceCommits(root, [record.commits], branch).get(record.commits)
  if (result !== 'verified') throw new Error('无法核验交付提交：' + result)
  return record
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function gitCommonDir(root: string): string | undefined {
  const dotGit = path.join(root, '.git')
  const metadata = statSync(dotGit, {throwIfNoEntry: false})
  let directory = dotGit
  if (!metadata?.isDirectory()) {
    if (!metadata?.isFile()) return undefined
    const gitdir = /^gitdir: (.+)$/.exec(readFileSync(dotGit, 'utf8').trim())?.[1]
    if (!gitdir) return undefined
    directory = path.resolve(root, gitdir)
  }
  const common = readOptional(path.join(directory, 'commondir'))?.trim()
  return common ? path.resolve(directory, common) : directory
}

function looseRefPath(common: string, ref: string): string | undefined {
  if (process.platform !== 'win32') return path.join(common, ref)
  // Windows 的文件名别名可能命中拼写不同的分支。按目录项的实际名称查找。
  let directory = common
  for (const part of ref.split('/')) {
    try {
      if (!readdirSync(directory).includes(part)) return undefined
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      throw error
    }
    directory = path.join(directory, part)
  }
  return directory
}

function readTargetCommit(root: string, branch: string | undefined): string | undefined {
  if (!branch) return undefined
  try {
    const common = gitCommonDir(root)
    if (!common) return undefined
    const ref = 'refs/heads/' + branch
    // 每次检查分支当前值。loose ref 优先，分支删除后再看 packed-refs。
    const loosePath = looseRefPath(common, ref)
    const loose = loosePath ? readOptional(loosePath) : undefined
    if (loose !== undefined) return loose.trim()
    const suffix = ' ' + ref
    const packed = readOptional(path.join(common, 'packed-refs'))
    return packed?.split(/\r?\n/).find(line => !line.startsWith('#') && line.endsWith(suffix))?.slice(0, -suffix.length)
  } catch {
    return undefined
  }
}

const results = new Map<string, {result: CommitResult; retryAt: number}>()

function gitQuery(root: string, deadline: number, args: string[], input?: string): string | undefined {
  const timeout = deadline - Date.now()
  if (timeout <= 0) return undefined
  const result = spawnSync('git', ['--no-replace-objects', '--no-lazy-fetch', ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    input,
    timeout,
    maxBuffer: 16 * 1024,
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0'},
  })
  return result.status === 0 && !result.error ? result.stdout.trim() : undefined
}

function checkCommits(root: string, deadline: number, target: string, commits: string[]): CommitResult {
  const ids = [...new Set([target, ...commits])]
  const types = gitQuery(root, deadline, ['cat-file', '--batch-check=%(objecttype)'], ids.join('\n') + '\n')
  if (types === undefined) return 'git-unavailable'
  const lines = types.split(/\r?\n/)
  if (lines[0] !== 'commit' || lines.length !== ids.length) return 'git-unavailable'
  if (lines.some(line => line !== 'commit')) return 'commits-unreachable'
  if (ids.length === 1) return 'verified'

  // 独立提交集合若只剩目标，目标就包含所有提交。输出随证据数增长。
  const independent = gitQuery(root, deadline, ['merge-base', '--independent', ...ids])
  if (!independent) return 'git-unavailable'
  return independent === target ? 'verified' : 'commits-unreachable'
}

function remember(key: string, result: CommitResult) {
  results.delete(key)
  results.set(key, {result, retryAt: Date.now() + GIT_RETRY_MS})
  const oldest = results.keys().next().value
  if (results.size > MAX_CACHE_ENTRIES && oldest !== undefined) results.delete(oldest)
}

export function verifyEvidenceCommits(root: string, groups: string[][], branch?: string, targetOverride?: string, strict = true) {
  const checked = new Map<string[], CommitResult>()
  if (!groups.length) return checked
  const rawTarget = targetOverride ?? readTargetCommit(root, branch)
  if (typeof rawTarget !== 'string' || !OBJECT_ID.test(rawTarget)) {
    for (const group of groups) checked.set(group, 'target-unavailable')
    return checked
  }
  const target = rawTarget.toLowerCase()
  const deadline = Date.now() + GIT_BUDGET_MS
  const cacheKey = (commits: string[]) => JSON.stringify([root, target, strict, [...commits].sort()])
  function query(commits: string[]): CommitResult {
    const key = cacheKey(commits)
    const cached = results.get(key)
    if (cached && Date.now() < cached.retryAt) return cached.result
    if (Date.now() >= deadline) return 'git-unavailable'
    let result = checkCommits(root, deadline, target, commits)
    if (strict && result === 'verified') {
      // 仅检查被引用的提交，不把分支上后来登记清单的提交误判为交付。
      const changes = gitQuery(root, deadline, ['diff-tree', '--stdin', '--root', '-m', '-r',
        '--no-commit-id', '--name-only', '--', MILESTONE_EVIDENCE_PATH], commits.join('\n') + '\n')
      if (changes === undefined) result = 'git-unavailable'
      else if (changes) result = 'manifest-change'
    }
    remember(key, result)
    return result
  }

  let batch: string[][] = []
  let count = 0
  function flush() {
    if (!batch.length) return
    const combined = [...new Set(batch.flat())]
    const result = query(combined)
    for (const group of batch) {
      // 集合全部可达时，每一组都可复用证明。有未合入的提交时再查各组。
      if (result === 'verified') remember(cacheKey(group), result)
      checked.set(group, (result === 'commits-unreachable' || result === 'manifest-change') &&
        batch.length > 1 ? query(group) : result)
    }
    batch = []
    count = 0
  }
  for (const group of groups) {
    const cached = results.get(cacheKey(group))
    if (cached && Date.now() < cached.retryAt) {
      checked.set(group, cached.result)
      continue
    }
    if (count + group.length > MAX_RECORD_COMMITS) flush()
    batch.push(group)
    count += group.length
  }
  flush()
  return checked
}
