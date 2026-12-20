import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { parseWorktreePorcelainZ, type WorktreeRecord } from './worktree-inventory.ts'

export interface CleanupTask {
  id: string
  status: string
  revision?: number
  updatedAt?: string
  reviewRequired?: boolean
  manual?: boolean
  frozen?: boolean
}

export interface CleanupRun {
  id: string
  taskId: string
  cwd?: string
  status: string
  updatedAt?: string
  sessionId?: string | null
  active?: boolean
  reviewRequired?: boolean
  manual?: boolean
  frozen?: boolean
}

export interface WorktreeCleanupState {
  tasks: readonly CleanupTask[]
  runs: readonly CleanupRun[]
  /** Already verified archives; never infer an archive from a terminal task or branch name. */
  archivedDeliveries?: readonly {taskId: string; runId: string; head: string}[]
  repositoryBlock?: string
  verificationDigest?: string
  protectedPaths?: readonly {path: string; reason: string}[]
}

export interface WorktreeCleanupOptions {
  root: string
  /** Authoritative current scheduler state, read again before each removal. */
  readState: () => WorktreeCleanupState
  integrationRef?: string
  timeoutMs?: number
  offset?: number
  limit?: number
  signal?: AbortSignal
  /** Last synchronous project lease and authorization check; never supplied by RPC input. */
  beforeRemove?: () => void
}

export interface WorktreeCleanupCandidate {
  id: string
  path: string
  branch: string
  head: string
  taskId: string
  runId: string
  delivery: 'merged' | 'archived'
  fingerprint: string
}

export interface WorktreeCleanupPlan {
  version: 1
  ok: boolean
  root: string
  error: string
  page?: {offset: number; limit: number; total: number; nextOffset: number | null}
  /** A read-only plan cannot reserve the GA-01 / publication lock. */
  publicationLease?: 'unknown-until-execute'
  candidates: WorktreeCleanupCandidate[]
  protected: {id: string; path: string; reasons: string[]}[]
}

export type WorktreeCleanupConfirmation = Pick<WorktreeCleanupCandidate, 'id' | 'fingerprint'>
export interface WorktreeCleanupOutcome {
  id: string
  path?: string
  status: 'would_remove' | 'removed' | 'skipped' | 'error'
  reasons: string[]
}

type Repo = {root: string; main: WorktreeRecord; records: WorktreeRecord[]}
type Decision = {candidate: WorktreeCleanupCandidate; ownerFingerprint: string} | {reasons: string[]}
const terminalTasks = new Set(['done', 'cancelled', 'superseded'])
const activeRuns = new Set(['starting', 'running', 'waiting_user', 'waiting_input', 'stopping'])
const potentiallyResumable = new Set(['lost', 'quota_blocked', 'failed', 'cancelled', 'blocked'])
const inactiveRuns = new Set(['succeeded', 'cancelled', ...potentiallyResumable])
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function pathKey(file: string): string {
  const absolute = path.resolve(file)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right)
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function idFor(file: string): string { return 'wt-' + hash(pathKey(file)) }

function dir(file: string): string {
  const info = lstatSync(file)
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(realpathSync.native(file), file)) {
    throw new Error('Unsafe directory identity')
  }
  return `${info.dev}:${info.ino}:${info.birthtimeMs}`
}

function safeSmallFile(file: string): string {
  const info = lstatSync(file)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error('Unsafe Git pointer')
  return readFileSync(file, 'utf8').trim()
}

function git(root: string, args: string[], options: Pick<WorktreeCleanupOptions, 'timeoutMs'>) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const timeout = Number.isSafeInteger(options.timeoutMs)
    ? Math.min(60_000, Math.max(100, options.timeoutMs!))
    : 12_000
  return spawnSync('git', ['--no-optional-locks', '-C', root, ...args], {
    encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024,
    env: {...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'}
  })
}

function ok(result: ReturnType<typeof git>): boolean {
  return !result.error && result.status === 0 && !result.signal
}

function gitText(root: string, args: string[], options: WorktreeCleanupOptions): string {
  const result = git(root, args, options)
  if (!ok(result)) throw new Error(String(result.error?.message || result.stderr || 'Git read failed').trim().slice(0, 1000))
  return String(result.stdout)
}

export function sharedPublicationPending(root: string): boolean {
  const result = git(root, ['for-each-ref', '--format=%(refname)', 'refs/ao/publish',
    'refs/ao/publish-barrier', 'refs/ao/publish-receipts', 'refs/ao/delivery/pending'], {})
  return !ok(result) || !!result.stdout.trim() || !!result.stderr.trim()
}

function readRepo(options: WorktreeCleanupOptions): Repo {
  if (!path.isAbsolute(options.root)) throw new Error('An explicit absolute primary-worktree root is required')
  const root = path.resolve(options.root)
  dir(root)
  dir(path.join(root, '.git'))
  const top = gitText(root, ['rev-parse', '--show-toplevel'], options).trim()
  if (!samePath(root, top)) throw new Error('The requested directory is not the repository root')
  const records = parseWorktreePorcelainZ(gitText(root, ['worktree', 'list', '--porcelain', '-z'], options))
  const main = records[0]
  if (!main || main.bare || !samePath(root, main.path)) throw new Error('The requested directory is not the primary worktree')
  return {root, main, records}
}

function state(options: WorktreeCleanupOptions): WorktreeCleanupState {
  const snapshot = options.readState()
  if (!snapshot || !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.runs)) {
    throw new Error('Authoritative scheduler state is unavailable')
  }
  return snapshot
}

function managedName(root: string, file: string): string | undefined {
  const managed = path.join(root, '.ao', 'worktrees')
  const name = path.basename(file)
  if (!path.isAbsolute(file) || !samePath(path.dirname(file), managed) || !/^A-.+$/.test(name)) return undefined
  return name
}

function physicalIdentity(root: string, file: string): string {
  dir(path.join(root, '.ao'))
  dir(path.join(root, '.ao', 'worktrees'))
  const worktree = dir(file)
  const common = path.join(root, '.git')
  const metadataRoot = path.join(common, 'worktrees')
  dir(metadataRoot)
  const pointer = /^gitdir: (.+)$/i.exec(safeSmallFile(path.join(file, '.git')))
  if (!pointer) throw new Error('Unrecognized Git worktree pointer')
  const metadata = path.resolve(file, pointer[1])
  if (!samePath(path.dirname(metadata), metadataRoot)) throw new Error('Worktree Git pointer is outside this repository')
  const gitDirectory = dir(metadata)
  for (const marker of ['HEAD.lock', 'index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']) {
    if (lstatSync(path.join(metadata, marker), {throwIfNoEntry: false})) throw new Error('Git operation in progress')
  }
  if (lstatSync(path.join(file, '.ao'), {throwIfNoEntry: false})) throw new Error('Nested AO state')
  const commonPointer = safeSmallFile(path.join(metadata, 'commondir'))
  if (!samePath(path.resolve(metadata, commonPointer), common)) throw new Error('Unexpected Git common directory')
  const worktreePointer = safeSmallFile(path.join(metadata, 'gitdir'))
  if (!samePath(path.resolve(metadata, worktreePointer), path.join(file, '.git'))) {
    throw new Error('Git worktree pointers disagree')
  }
  return `${worktree}:${gitDirectory}`
}

function sameRunPath(run: CleanupRun, file: string): boolean {
  return typeof run.cwd === 'string' && path.isAbsolute(run.cwd) && samePath(run.cwd, file)
}

function recoverable(run: CleanupRun): boolean {
  // A missing session field is unknown, not evidence that the session cannot be recovered.
  return potentiallyResumable.has(run.status) && run.sessionId !== null && run.sessionId !== ''
}

function ownership(snapshot: WorktreeCleanupState, file: string) {
  if (snapshot.repositoryBlock) return {reason: snapshot.repositoryBlock} as const
  const runs = snapshot.runs.filter(run => sameRunPath(run, file))
  if (runs.length !== 1 || !runs[0].id || !runs[0].taskId) return {reason: 'owner-unknown-or-ambiguous'} as const
  const run = runs[0]
  const tasks = snapshot.tasks.filter(task => task.id === run.taskId)
  if (tasks.length !== 1) return {reason: 'owner-task-unknown-or-ambiguous'} as const
  const task = tasks[0]
  const protection = snapshot.protectedPaths?.find(item => path.isAbsolute(item.path) && samePath(file, item.path))
  if (protection) return {reason: 'protected-path: ' + String(protection.reason || 'unspecified')} as const
  if (task.manual || task.frozen || run.manual || run.frozen) return {reason: 'manual-or-frozen'} as const
  if (task.reviewRequired || run.reviewRequired) return {reason: 'review-required-or-protected'} as const
  const siblings = snapshot.runs.filter(item => item.taskId === task.id)
  if (siblings.some(item => item.active || activeRuns.has(item.status))) return {reason: 'active-run'} as const
  if (!terminalTasks.has(task.status)) return {reason: 'task-not-terminal'} as const
  if (!inactiveRuns.has(run.status)) return {reason: 'unknown-run-status'} as const

  // Protect the owning run, and the task's current/latest execution even if it runs elsewhere.
  // Ambiguous or missing timestamps for recoverable siblings are conservatively considered current.
  const times = siblings.map(item => ({item, time: Date.parse(item.updatedAt ?? '')}))
  const latest = Math.max(...times.map(({time}) => Number.isFinite(time) ? time : -Infinity))
  if (recoverable(run) || times.some(({item, time}) => recoverable(item) && (!Number.isFinite(time) || time === latest))) {
    return {reason: 'recoverable-run'} as const
  }
  const identity = hash([snapshot.verificationDigest, task.id, task.status, task.revision, task.updatedAt,
    run.id, run.status, run.updatedAt ?? null,
    run.sessionId ?? null, ...times.filter(({time}) => time === latest || !Number.isFinite(time))
      .map(({item}) => [item.id, item.status, item.updatedAt ?? null, item.sessionId ?? null])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))])
  return {task, run, identity} as const
}

function fail(reason: string): Decision { return {reasons: [reason]} }

function assess(repo: Repo, record: WorktreeRecord, snapshot: WorktreeCleanupState, options: WorktreeCleanupOptions): Decision {
  const {root} = repo
  if (samePath(record.path, root)) return fail('primary-worktree')
  const name = managedName(root, record.path)
  if (!name) return fail('outside-owned-A-worktrees')
  if (record.bare || record.detached || !record.branch || !record.head || !objectId.test(record.head)) {
    return fail('git-identity-unknown-or-not-a-branch')
  }
  if (record.branch !== 'refs/heads/ao/' + name.toLowerCase()) return fail('branch-not-managed')
  if (record.locked || record.prunable) return fail('locked-or-prunable')

  const file = path.resolve(record.path)
  const owned = ownership(snapshot, file)
  if ('reason' in owned) return fail(owned.reason)
  try {
    const physical = physicalIdentity(root, file)
    const [top, head, branch, extra] = gitText(file, ['rev-parse', '--show-toplevel', 'HEAD',
      '--symbolic-full-name', 'HEAD'], options).trimEnd().split(/\r?\n/)
    if (!top || !samePath(top, file)) return fail('worktree-root-mismatch')
    if (head !== record.head || branch !== record.branch || extra !== undefined) return fail('git-identity-drift')
    // Git status can hide local changes in skip-worktree or assume-unchanged paths.
    const indexed = gitText(file, ['ls-files', '-v', '-z'], options)
    if (indexed.split('\0').some(field => /^[Sa-z] /.test(field))) return fail('hidden-index-state')
    const status = gitText(file, [
      '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'
    ], options)
    if (status) return fail('dirty-untracked-or-ignored')
    const integration = options.integrationRef ?? 'refs/heads/main'
    if (integration !== 'refs/heads/main' && (!integration.startsWith('refs/heads/') ||
        !ok(git(root, ['check-ref-format', integration], options)))) {
      return fail('integration-ref-invalid')
    }
    const base = gitText(root, ['rev-parse', '--verify', integration + '^{commit}'], options).trim()
    if (!objectId.test(base)) return fail('integration-head-unknown')
    const merged = record.head === base ? null : git(root, ['merge-base', '--is-ancestor', record.head, base], options)
    if (merged && !ok(merged) && (merged.error || merged.signal || merged.status !== 1)) return fail('merge-evidence-unknown')
    const archived = snapshot.archivedDeliveries?.some(e => e.taskId === owned.task.id &&
      e.runId === owned.run.id && e.head === record.head)
    if (merged && !ok(merged) && !archived) return fail('unmerged-and-unarchived')
    const delivery = !merged || ok(merged) ? 'merged' : 'archived'
    const candidate: WorktreeCleanupCandidate = {
      id: idFor(file), path: file, branch: record.branch, head: record.head,
      taskId: owned.task.id, runId: owned.run.id, delivery,
      fingerprint: hash([pathKey(root), pathKey(file), physical, record.branch, record.head,
        owned.identity, delivery, integration])
    }
    return {candidate, ownerFingerprint: owned.identity}
  } catch {
    return fail('filesystem-or-git-state-unknown')
  }
}

export function planWorktreeCleanup(options: WorktreeCleanupOptions): WorktreeCleanupPlan {
  options.signal?.throwIfAborted()
  const result: WorktreeCleanupPlan = {
    version: 1, root: options.root, ok: false, error: '', candidates: [], protected: []
  }
  try {
    const {offset = 0, limit = 50} = options
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error('offset 须为非负整数，limit 须为 1–200 的整数')
    }
    const repo = readRepo(options)
    const snapshot = state(options)
    result.root = repo.root
    const total = repo.records.length
    result.page = {offset, limit, total, nextOffset: offset + limit < total ? offset + limit : null}
    for (const record of repo.records.slice(offset, offset + limit)) {
      options.signal?.throwIfAborted()
      const decision = assess(repo, record, snapshot, options)
      if ('candidate' in decision) result.candidates.push(decision.candidate)
      else result.protected.push({id: idFor(record.path), path: record.path, reasons: decision.reasons})
    }
    result.ok = true
  } catch (error) {
    options.signal?.throwIfAborted()
    result.error = (error as Error).message
    result.candidates = []
  }
  return result
}

export function validCleanupConfirmations(selected: readonly WorktreeCleanupConfirmation[]): boolean {
  const seen = new Set<string>()
  if (!Array.isArray(selected) || !selected.length || selected.length > 200) return false
  for (const target of selected) {
    if (typeof target?.id !== 'string' || !/^wt-[0-9a-f]{64}$/.test(target.id) ||
        typeof target.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(target.fingerprint) || seen.has(target.id)) return false
    seen.add(target.id)
  }
  return true
}

/** Only explicit confirmed targets; dry-run unless false. Never removes a ref or uses force. */
export function executeWorktreeCleanup(
  options: WorktreeCleanupOptions,
  selected: readonly WorktreeCleanupConfirmation[],
  {dryRun = true}: {dryRun?: boolean} = {}
): WorktreeCleanupOutcome[] {
  if (!validCleanupConfirmations(selected)) {
    if (!Array.isArray(selected) || !selected.length) throw new Error('需要来自清理计划的非空精确确认列表')
    return selected.map(target => ({id: target?.id ?? '', status: 'skipped', reasons: ['invalid-or-duplicate-confirmation']}))
  }
  return selected.map((target): WorktreeCleanupOutcome => {
    const id = target.id
    const skip = (reasons: string[], worktree?: string): WorktreeCleanupOutcome =>
      ({id, path: worktree, status: 'skipped', reasons})
    try {
      const repo = readRepo(options)
      const record = repo.records.find(item => idFor(item.path) === id)
      if (!record) return skip(['missing-or-already-removed'])
      const decision = assess(repo, record, state(options), options)
      if ('reasons' in decision) return skip(decision.reasons, record.path)
      const candidate = decision.candidate
      if (candidate.fingerprint !== target.fingerprint) return skip(['confirmation-drift'], candidate.path)
      if (dryRun !== false) return {id, path: candidate.path, status: 'would_remove', reasons: []}

      // Recheck the live registration and clean state after delivery lookup, then re-read
      // scheduler ownership before calling non-force removal. Git also rejects a locked or
      // newly dirty worktree. The caller must serialize against scheduler mutations when wiring
      // this standalone operation into the live Core so they cannot race the final snapshot.
      const fresh = readRepo(options)
      const current = fresh.records.find(item => idFor(item.path) === id)
      if (!current || current.locked || current.prunable || current.branch !== candidate.branch || current.head !== candidate.head) {
        return skip(['git-identity-drift'], candidate.path)
      }
      const final = assess(fresh, current, state(options), options)
      if ('reasons' in final) return skip(final.reasons, candidate.path)
      if (final.candidate.fingerprint !== target.fingerprint) return skip(['confirmation-drift'], candidate.path)
      options.beforeRemove?.()
      const latest = state(options)
      const owner = ownership(latest, candidate.path)
      if ('reason' in owner) return skip([owner.reason], candidate.path)
      if (owner.identity !== final.ownerFingerprint
        || (candidate.delivery === 'archived' && !latest.archivedDeliveries?.some(a => a.taskId === candidate.taskId &&
          a.runId === candidate.runId && a.head === candidate.head))) {
        return skip(['scheduler-or-archive-drift'], candidate.path)
      }
      const removed = git(fresh.root, ['worktree', 'remove', '--', candidate.path], options)
      return ok(removed)
        ? {id, path: candidate.path, status: 'removed', reasons: []}
        : {id, path: candidate.path, status: 'error', reasons: [
          'git-refused-removal'
        ]}
    } catch {
      return skip(['verification-unavailable'])
    }
  })
}
