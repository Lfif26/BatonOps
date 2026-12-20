import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtemp, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {StringDecoder} from 'node:string_decoder'

export type GitAsyncErrorCode = 'GIT_ABORTED' | 'GIT_TIMEOUT' | 'GIT_OUTPUT_LIMIT' | 'GIT_FAILED'

export class GitAsyncError extends Error {
  readonly code: GitAsyncErrorCode
  readonly exitCode: number | null

  constructor(code: GitAsyncErrorCode, message: string, exitCode: number | null = null) {
    super(message)
    this.name = 'GitAsyncError'
    this.code = code
    this.exitCode = exitCode
  }
}

export interface GitAsyncOptions {
  /** Overrides for trusted in-process callers; arguments are never shell-evaluated by this runner. */
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}

export interface GitAsyncResult {
  stdout: string
  stderr: string
  exitCode: number
}

type RunOptions = GitAsyncOptions & {
  allowedExitCodes?: readonly number[]
  consumeStdout?: (bytes: Buffer) => void
  truncateStdout?: boolean
}
type RunResult = GitAsyncResult & {truncated: boolean}

const WIN = process.platform === 'win32'
const DEFAULT_TIMEOUT = 60_000
const DEFAULT_LIMIT = 8 * 1024 * 1024
const DEFAULT_DIFF_LIMIT = 120_000
const MAX_TIMER = 2_147_483_647
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const fail = (message: string) => new GitAsyncError('GIT_FAILED', message)
const cancelled = () => new GitAsyncError('GIT_ABORTED', 'Git operation was cancelled.')
const timedOut = () => new GitAsyncError('GIT_TIMEOUT', 'Git operation exceeded its time limit.')
const outputLimit = () => new GitAsyncError('GIT_OUTPUT_LIMIT', 'Git output exceeded its byte limit.')

function boundedInteger(value: number, min: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fail('Invalid ' + label + '.')
  return value
}

function envKey(key: string) {
  return WIN ? key.toUpperCase() : key
}

function commandEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.create(null)
  for (const [key, value] of [...Object.entries(process.env), ...Object.entries(overrides)]) {
    if (value === undefined) delete env[envKey(key)]
    else env[envKey(key)] = value
  }
  return {...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C'}
}

function isolatedEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // Remove inherited Git repository redirections before binding the scratch index/object store.
  const keys = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE', 'GIT_PREFIX',
    'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_REPLACE_REF_BASE']
  return {...Object.fromEntries(keys.map(key => [key, undefined])), GIT_NO_REPLACE_OBJECTS: '1', ...overrides}
}

function stopWindowsTree(pid: number): Promise<boolean> {
  // Use the system executable and a single numeric PID, never a process name or shell command.
  const taskkill = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe')
  return new Promise(resolve => {
    let killer
    try {
      killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'})
    } catch {
      resolve(false)
      return
    }
    const timer = setTimeout(() => { killer.kill(); resolve(false) }, 5_000)
    killer.once('error', () => { clearTimeout(timer); resolve(false) })
    killer.once('close', code => { clearTimeout(timer); resolve(code === 0) })
  })
}

async function runGit(cwd: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const signal = options.signal
  if (signal?.aborted) throw cancelled()
  const timeout = boundedInteger(options.timeoutMs ?? DEFAULT_TIMEOUT, 1, MAX_TIMER, 'Git timeout')
  const limit = boundedInteger(options.maxBytes ?? DEFAULT_LIMIT, 1, MAX_TIMER, 'Git output limit')
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('git', ['--no-pager', '--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
        cwd, env: commandEnv(options.env), detached: !WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      reject(fail('Unable to start Git.'))
      return
    }

    let stdoutBytes = 0, stderrBytes = 0
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let finished = false, rootExited = false, stopFinished = false, treeStopUnverified = false
    let stopping: GitAsyncError | 'truncated' | undefined
    const cleanUp = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (result: RunResult | GitAsyncError) => {
      if (finished) return
      finished = true
      cleanUp()
      if (result instanceof GitAsyncError) reject(result)
      else resolve(result)
    }
    const finishStop = () => {
      if (!stopping || !rootExited || !stopFinished) return
      child.stdout.destroy()
      child.stderr.destroy()
      if (treeStopUnverified) {
        const code = stopping instanceof GitAsyncError ? stopping.code : 'GIT_OUTPUT_LIMIT'
        finish(new GitAsyncError(code, 'Git exited; Windows process-tree cleanup could not be verified.'))
      } else if (stopping instanceof GitAsyncError) finish(stopping)
      else {
        // Don't emit a partial UTF-8 codepoint when the byte cap falls inside one.
        finish({stdout: new StringDecoder('utf8').write(Buffer.concat(stdout, stdoutBytes)),
          stderr: Buffer.concat(stderr, stderrBytes).toString('utf8'), exitCode: 0, truncated: true})
      }
    }
    const stop = (reason: GitAsyncError | 'truncated') => {
      if (finished || stopping) return
      stopping = reason
      cleanUp()
      const complete = () => { stopFinished = true; finishStop() }
      const pid = child.pid
      if (!pid) { complete(); return }
      if (!WIN) {
        try { process.kill(-pid, 'SIGKILL') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
        }
        complete()
      } else if (!rootExited) {
        void stopWindowsTree(pid).then(killed => {
          if (!killed && !rootExited) { treeStopUnverified = true; child.kill('SIGKILL') }
          complete()
        })
      } else {
        // Don't signal a recycled PID. An already-exited root cannot anchor taskkill /T.
        // A buffered output-limit is distinct: all the bytes needed were already written.
        if (reason !== 'truncated' && child.exitCode !== 0) treeStopUnverified = true
        complete()
      }
    }
    const onAbort = () => stop(cancelled())
    const timer = setTimeout(() => stop(timedOut()), timeout)
    child.on('error', () => {
      rootExited = true
      if (stopping) finishStop()
      else finish(fail('Unable to start Git.'))
    })
    child.on('exit', () => { rootExited = true; finishStop() })
    child.stdout.on('data', (bytes: Buffer) => {
      if (finished || stopping) return
      if (options.consumeStdout) {
        try { options.consumeStdout(bytes) } catch {
          stop(fail('Git produced an invalid structured change list.'))
        }
        return
      }
      const remaining = limit - stdoutBytes - stderrBytes
      if (bytes.length > remaining) {
        if (!options.truncateStdout) { stop(outputLimit()); return }
        // Copy the slice so a large source chunk isn't retained past the limit.
        if (remaining) { stdout.push(Buffer.from(bytes.subarray(0, remaining))); stdoutBytes += remaining }
        stop('truncated')
        return
      }
      stdout.push(bytes)
      stdoutBytes += bytes.length
    })
    child.stderr.on('data', (bytes: Buffer) => {
      if (finished || stopping) return
      if (stderrBytes + stdoutBytes + bytes.length > limit) { stop(outputLimit()); return }
      stderr.push(bytes)
      stderrBytes += bytes.length
    })
    child.on('close', code => {
      rootExited = true
      if (stopping) { finishStop(); return }
      if (code === null || !(options.allowedExitCodes ?? [0]).includes(code)) {
        // Do not surface args, environment, or diagnostics which could echo credentials.
        finish(new GitAsyncError('GIT_FAILED', code === null ? 'Git terminated unexpectedly.' :
          'Git exited with code ' + code + '.', code))
        return
      }
      finish({stdout: Buffer.concat(stdout, stdoutBytes).toString('utf8'),
        stderr: Buffer.concat(stderr, stderrBytes).toString('utf8'), exitCode: code, truncated: false})
    })
    signal?.addEventListener('abort', onAbort, {once: true})
    if (signal?.aborted) onAbort()
  })
}

/** Execute an explicitly chosen Git operation asynchronously, without a shell. */
export async function gitAsync(cwd: string, args: readonly string[],
  options: GitAsyncOptions = {}): Promise<GitAsyncResult> {
  const {stdout, stderr, exitCode} = await runGit(cwd, args, options)
  return {stdout, stderr, exitCode}
}

function deadline(options: Pick<GitAsyncOptions, 'signal' | 'timeoutMs'>) {
  const end = performance.now() + boundedInteger(options.timeoutMs ?? DEFAULT_TIMEOUT, 1, MAX_TIMER, 'Git timeout')
  return (env: NodeJS.ProcessEnv): GitAsyncOptions => {
    if (options.signal?.aborted) throw cancelled()
    const timeoutMs = Math.min(MAX_TIMER, Math.ceil(end - performance.now()))
    if (timeoutMs <= 0) throw timedOut()
    return {env, timeoutMs, signal: options.signal}
  }
}

async function scratch(prefix: string) {
  try { return await mkdtemp(path.join(tmpdir(), prefix)) }
  catch { throw fail('Unable to allocate Git scratch storage.') }
}

async function cleanup(dir: string) {
  // Only removes a unique directory created by scratch(), never a repo path.
  try { await rm(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 40}) }
  catch { throw fail('Unable to clean up Git scratch storage.') }
}

async function verifiedId(cwd: string, expression: string, options: GitAsyncOptions) {
  const result = await gitAsync(cwd, ['rev-parse', '--verify', '--end-of-options', expression], options)
  return objectId(result.stdout)
}

function objectId(output: string): string {
  const id = output.trim()
  if (!OBJECT_ID.test(id)) throw fail('Git returned an invalid object ID.')
  return id
}

async function readHead(cwd: string, options: GitAsyncOptions) {
  const branch = await runGit(cwd, ['symbolic-ref', '-q', 'HEAD'], {...options, allowedExitCodes: [0, 1]})
  const revision = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    {...options, allowedExitCodes: [0, 1]})
  const ref = branch.exitCode === 0 ? branch.stdout.trim() : null
  if (revision.exitCode === 0) return {ref, head: objectId(revision.stdout)}
  // Only a genuinely absent symbolic ref represents an unborn HEAD (not corrupt/detached HEAD).
  if (ref && (await runGit(cwd, ['show-ref', '--exists', ref], {...options, allowedExitCodes: [0, 2]})).exitCode === 2) {
    return {ref, head: null}
  }
  throw fail('Git HEAD is invalid.')
}

function samePath(a: string, b: string) {
  return WIN ? a.toUpperCase() === b.toUpperCase() : a === b
}

export interface FrozenGitFile {
  /** Raw diff status letter: A, D, M, R, T, etc. */
  status: string
  path: string
  previousPath?: string
}

function rawChanges(maxFiles: number) {
  const files: FrozenGitFile[] = []
  let totalFiles = 0, pieces: Buffer[] = [], pendingBytes = 0
  let status: string | undefined, previousPath: string | undefined
  const decode = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
  const field = (bytes: Buffer) => {
    if (!status) {
      const m = /^:[0-7]{6} [0-7]{6} [0-9a-f]+ [0-9a-f]+ ([A-Z])[0-9]*$/.exec(bytes.toString('ascii'))
      if (!m) throw fail('Invalid raw diff header.')
      status = m[1]
      return
    }
    const name = decode.decode(bytes)
    if (!name) throw fail('Invalid raw diff path.')
    if ((status === 'R' || status === 'C') && previousPath === undefined) { previousPath = name; return }
    if (totalFiles < maxFiles) files.push({status, path: name, ...(previousPath === undefined ? {} : {previousPath})})
    totalFiles++
    status = previousPath = undefined
  }
  return {
    consume(bytes: Buffer) {
      for (let start = 0; start < bytes.length;) {
        const zero = bytes.indexOf(0, start)
        const piece = bytes.subarray(start, zero < 0 ? bytes.length : zero)
        pendingBytes += piece.length
        if (pendingBytes > 64 * 1024) throw fail('Raw diff field is too large.')
        if (zero === -1) { pieces.push(Buffer.from(piece)); break }
        field(pieces.length ? Buffer.concat([...pieces, piece], pendingBytes) : piece)
        pieces = []
        pendingBytes = 0
        start = zero + 1
      }
    },
    result() {
      if (pendingBytes || status) throw fail('Incomplete raw diff stream.')
      return {files, totalFiles, filesTruncated: totalFiles > files.length}
    }
  }
}

export interface FreezeWorktreeOptions {
  cwd: string
  /** Diff baseline; defaults to HEAD's tree, or the empty tree for an unborn HEAD. */
  base?: string
  includeStat?: boolean
  /** If supplied, HEAD must be on this exact short branch throughout freeze. */
  expectedBranch?: string
  maxFiles?: number
  createSnapshotCommit?: {message: string; ref?: string}
  signal?: AbortSignal
  timeoutMs?: number
}

export interface FrozenWorktree {
  head: string | null
  tree: string
  revision: string
  stat?: string
  files: FrozenGitFile[]
  filesTruncated: boolean
  totalFiles: number
  /** True when the frozen tree has no differences against the selected baseline. */
  clean: boolean
  snapshotCommit?: string
  snapshotRef?: string
}

const identity = ['-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost', '-c', 'commit.gpgsign=false']
const diffSafe = ['--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none']
const GIT_PREVIEW_DETAIL = 'Preview writes no branch, index or worktree; the returned tree ID is not pinned.'

/**
 * Worktree-to-tree snapshot, not an atomic filesystem snapshot. Does not capture the staging
 * area; the real index is never opened. Consumers still need to revalidate at publication.
 */
export async function freezeWorktreeAsync(options: FreezeWorktreeOptions): Promise<FrozenWorktree> {
  const budget = deadline(options)
  const maxFiles = boundedInteger(options.maxFiles ?? 1_000, 0, 100_000, 'maxFiles')
  const snapshot = options.createSnapshotCommit
  const requestedRef = snapshot?.ref
  // This is a reachability ref, not a branch publish API. Never replace an existing ref.
  if (requestedRef !== undefined && !requestedRef.startsWith('refs/ao/')) throw fail('Snapshot ref must be under refs/ao/.')
  const repoEnv = isolatedEnv()
  const cwd = options.cwd
  const repoCommand = (args: string[]) => gitAsync(cwd, args, budget(repoEnv))
  const top = (await repoCommand(['rev-parse', '--show-toplevel'])).stdout.replace(/\r?\n$/, '')
  if (!samePath(await realpath(cwd), await realpath(top))) throw fail('Freeze requires the worktree root.')
  const dir = await scratch('aof-')
  const env = isolatedEnv({GIT_INDEX_FILE: path.join(dir, 'index')})
  const command = (args: string[]) => gitAsync(cwd, args, budget(env))
  try {
    const initial = await readHead(cwd, budget(env))
    const {head} = initial
    if (options.expectedBranch !== undefined && initial.ref !== 'refs/heads/' + options.expectedBranch)
      throw fail('执行工作树已切换分支，请核对后再验收')
    await command(head ? ['read-tree', head] : ['read-tree', '--empty'])
    const base = options.base !== undefined
      ? await verifiedId(cwd, options.base + '^{tree}', budget(env))
      : head ? await verifiedId(cwd, head + '^{tree}', budget(env))
        : objectId((await command(['write-tree'])).stdout)
    await command(['add', '-A', '--', '.'])
    const tree = objectId((await command(['write-tree'])).stdout)
    const parser = rawChanges(maxFiles)
    await runGit(cwd, ['diff-tree', '-r', '--no-commit-id', '--raw', '-z', '-M', '-l0', ...diffSafe, base, tree, '--'],
      {...budget(env), consumeStdout: parser.consume})
    const changes = parser.result()
    const stat = options.includeStat ?
      (await command(['diff', ...diffSafe, '--stat', base, tree, '--'])).stdout.trimEnd() : undefined
    const current = await readHead(cwd, budget(env))
    if (head !== current.head || initial.ref !== current.ref) throw fail('Worktree HEAD or branch changed during freeze.')
    const result: FrozenWorktree = {head, tree, revision: (head ?? '') + '/' + tree,
      clean: changes.totalFiles === 0, ...changes, ...(stat === undefined ? {} : {stat})}
    if (snapshot) {
      const ref = requestedRef ?? 'refs/ao/git-async/' + randomUUID()
      if (ref === initial.ref) throw fail('Snapshot ref cannot be the current branch.')
      await command(['check-ref-format', ref])
      // Reject even a dangling symbolic ref. Namespace already excludes canonical HEAD/branches.
      const symbolic = await runGit(cwd, ['symbolic-ref', '-q', ref], {...budget(env), allowedExitCodes: [0, 1, 128]})
      if (symbolic.exitCode === 0) throw fail('Snapshot ref cannot be symbolic.')
      const commit = objectId((await command([...identity, 'commit-tree', tree,
        ...(head ? ['-p', head] : []), '-m', snapshot.message])).stdout)
      const final = await readHead(cwd, budget(env))
      if (head !== final.head || initial.ref !== final.ref) throw fail('Worktree HEAD or branch changed during freeze.')
      // Creating (expected all-zero old SHA) cannot overwrite a competing writer or existing snapshot.
      await command(['update-ref', '--no-deref', ref, commit, '0'.repeat(commit.length)])
      result.snapshotCommit = commit
      result.snapshotRef = ref
    }
    return result
  } finally {
    await cleanup(dir)
  }
}

export async function verifyReviewHeadAsync(cwd: string, branch: string, head: string, signal: AbortSignal,
  {requireClean = false, timeoutMs}: {requireClean?: boolean; timeoutMs?: number} = {}) {
  const budget = deadline({signal, timeoutMs}), env = isolatedEnv()
  const command = (args: string[]) => gitAsync(cwd, args, budget(env))
  const checked = async () => {
    const binding = await readHead(cwd, budget(env))
    if (!binding.head || !binding.ref || (branch && binding.ref !== 'refs/heads/' + branch) || (head && binding.head !== head))
      throw fail('执行工作树分支或提交已变化，请重新查看差异')
    return binding
  }
  const first = await checked()
  const tree = await verifiedId(cwd, first.head + '^{tree}', budget(env))
  if (requireClean && (await command(['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z',
    '--untracked-files=all'])).stdout)
    throw fail('共享只读运行期间项目根出现未提交或未跟踪内容，已保留现场，不能按零代码变更验收')
  const last = await checked()
  if (first.ref !== last.ref || first.head !== last.head) throw fail('读取差异期间提交已变化，请重新核对')
  return {head:first.head,tree}
}

export interface ReadDiffOptions {
  cwd: string
  base: string
  treeOrCommit: string
  maxBytes?: number
  signal?: AbortSignal
  timeoutMs?: number
}

export async function readDiffAsync(options: ReadDiffOptions): Promise<{diff: string; truncated: boolean}> {
  const budget = deadline(options)
  const env = isolatedEnv()
  const base = await verifiedId(options.cwd, options.base + '^{tree}', budget(env))
  const tree = await verifiedId(options.cwd, options.treeOrCommit + '^{tree}', budget(env))
  const result = await runGit(options.cwd, ['diff', ...diffSafe, base, tree, '--'],
    {...budget(env), maxBytes: options.maxBytes ?? DEFAULT_DIFF_LIMIT, truncateStdout: true})
  return {diff: result.stdout, truncated: result.truncated}
}

export interface PreviewMergeOptions {
  repoDir: string
  /** Optional explicit merge base for a commit; required when the source is a bare tree. */
  base?: string
  sourceTreeOrCommit: string
  targetRefOrCommit: string
  signal?: AbortSignal
  timeoutMs?: number
}

export interface MergePreview {
  /** True if Git computed a preview, including an ordinary conflict. */
  ok: boolean
  clean: boolean
  mergedTree: string | null
  conflictFiles: string[]
  detail: string
}

/**
 * Uses a disposable object store (repo objects as a read-only alternate). The result is an
 * identity for checking, not permission to publish or a guarantee of object reachability.
 */
export async function previewMergeAsync(options: PreviewMergeOptions): Promise<MergePreview> {
  const budget = deadline(options)
  const cwd = options.repoDir
  const repoEnv = isolatedEnv()
  let dir: string | undefined
  try {
    const objects = (await gitAsync(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
      budget(repoEnv))).stdout.replace(/\r?\n$/, '')
    const objectsPath = await realpath(objects)
    dir = await scratch('aom-')
    const env = isolatedEnv({GIT_OBJECT_DIRECTORY: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(WIN ? objectsPath.replaceAll('\\', '/') : objectsPath)})
    const command = (args: string[]) => gitAsync(cwd, args, budget(env))
    const target = await verifiedId(cwd, options.targetRefOrCommit + '^{commit}', budget(env))
    const base = options.base === undefined ? undefined : await verifiedId(cwd, options.base + '^{commit}', budget(env))
    const sourceObject = await verifiedId(cwd, options.sourceTreeOrCommit + '^{}', budget(env))
    const sourceType = (await command(['cat-file', '-t', sourceObject])).stdout.trim()
    let source = sourceObject
    if (sourceType === 'tree') {
      if (!base) throw fail('A bare source tree needs an explicit merge base.')
      source = objectId((await command([...identity, 'commit-tree', source, '-p', base,
        '-m', 'Temporary Git merge preview'])).stdout)
    } else if (sourceType !== 'commit') throw fail('Source must identify a commit or tree.')
    const merged = await runGit(cwd, ['merge-tree', '--write-tree', '--no-messages', '-z',
      ...(base ? ['--merge-base=' + base] : []), target, source], {...budget(env), allowedExitCodes: [0, 1]})
    const [id, ...stages] = merged.stdout.split('\0')
    const tree = objectId(id)
    const paths = new Set<string>()
    for (const stage of stages) {
      if (!stage) continue
      const match = /^[0-7]{6} [0-9a-f]+ [123]\t([\s\S]+)$/.exec(stage)
      if (!match) throw fail('Invalid merge preview conflict entry.')
      paths.add(match[1])
    }
    return {ok: true, clean: merged.exitCode === 0, mergedTree: tree, conflictFiles: [...paths],
      detail: merged.exitCode === 0 ? GIT_PREVIEW_DETAIL : 'Git reported conflicts. ' + GIT_PREVIEW_DETAIL}
  } catch (error) {
    if (error instanceof GitAsyncError && error.code !== 'GIT_FAILED') throw error
    return {ok: false, clean: false, mergedTree: null, conflictFiles: [],
      detail: error instanceof GitAsyncError ? error.message : 'Unable to prepare the read-only merge preview.'}
  } finally {
    if (dir) await cleanup(dir)
  }
}
