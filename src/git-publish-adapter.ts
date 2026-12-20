import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdtemp, open, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { freezeWorktreeAsync, GitAsyncError, gitAsync } from './git-async.ts'
import type { GitInspection, GitProof, GitPublisher, GitPublishResult, PublishGrant, PublishOperation, RepositoryBarrierOwner } from './publish-journal.ts'

const windows = process.platform === 'win32'
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digest = /^[0-9a-f]{64}$/
const receiptNamespace = 'refs/ao/publish-receipts/'
const legacyPendingRef = 'refs/ao/delivery/pending'
const barrierRef = 'refs/ao/publish-barrier'
const identity = ['-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost',
  '-c', 'commit.gpgsign=false']
const emptyRedirects = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE',
  'GIT_PREFIX', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_REPLACE_REF_BASE']
const gitEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(emptyRedirects.map(key => [key, undefined])), GIT_NO_REPLACE_OBJECTS: '1',
}

// gitAsync does not accept stdin. Keep the one fixed stdin command local to
// this adapter, with the same repository/replace-object isolation and no shell.
// Diagnostics may contain paths or hook output, so do not capture them here.
function updatePublicationRefs(cwd: string, proof: Readonly<GitProof>, receiptObject: string, preparedBarrier: string,
  timeoutMs = 60_000): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid Git transaction timeout.')
  }
  if (!proof.targetRef.startsWith('refs/heads/') || /[\x00-\x20\x7f]/.test(proof.targetRef)
      || !digest.test(proof.receiptId) || ![proof.oldRef, proof.newRef, receiptObject, preparedBarrier].every(value => oid.test(value))) {
    throw new Error('Invalid publication ref transaction.')
  }
  const target = proof.newRef === proof.oldRef
    ? ['verify ' + proof.targetRef, proof.oldRef]
    : ['update ' + proof.targetRef, proof.newRef, proof.oldRef]
  const input = ['start', 'option no-deref', ...target, 'option no-deref',
    'create ' + receiptNamespace + proof.receiptId, receiptObject, 'option no-deref',
    'update ' + barrierRef, receiptObject, preparedBarrier, 'prepare', 'commit', ''].join('\0')
  const env: NodeJS.ProcessEnv = Object.create(null)
  for (const [key, value] of [...Object.entries(process.env), ...Object.entries(gitEnv)]) {
    const name = windows ? key.toUpperCase() : key
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-pager', '--no-optional-locks', 'update-ref', '--stdin', '-z',
      '--create-reflog', '-m', 'ao-publish ' + proof.receiptId],
    {cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore']})
    let timedOut = false
    let ioFailed = false
    const timer = setTimeout(() => {
      timedOut = true
      // Signal only this Git child, never a name, inherited PID, or shared
      // process group. Keep the lease until the Git process has closed.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, timeoutMs)
    child.on('error', () => { ioFailed = true })
    child.stdin.on('error', () => { ioFailed = true })
    child.once('close', exitCode => {
      clearTimeout(timer)
      if (timedOut) reject(new GitAsyncError('GIT_TIMEOUT', 'Git ref transaction timed out; outcome requires inspection.'))
      else if (ioFailed || exitCode !== 0) reject(new GitAsyncError('GIT_FAILED',
        'Git ref transaction did not confirm success; outcome requires inspection.', exitCode))
      else resolve()
    })
    child.stdin.end(input)
  })
}

type Awaitable<T> = T | Promise<T>
export interface GitPublishSource {
  cwd: string
  /** If supplied, verify the source's current symbolic branch as well as its frozen revision. */
  branch?: string
  /** For fork delivery this MUST equal the immutable base bound into the journal's grant. */
  forkBase?: string
}
export interface GitPublishAdapterOptions {
  repoRoot: string
  /** Trusted binding lookup for direct journal use; prepareCandidate supplies its own. */
  resolveSource?(operation: Readonly<PublishOperation>): Awaitable<GitPublishSource>
  /** Last live authorization, with the immutable candidate identity, immediately before the ref CAS. */
  isAuthorized?(operation: Readonly<PublishOperation>,
    candidate: Readonly<Pick<GitProof, 'targetRef' | 'oldRef' | 'mergedTree'>>): Awaitable<boolean>
  /** Fault-injection seams around the ref transaction, inside both guards. */
  hooks?: {
    beforeCas?(operation: Readonly<PublishOperation>): Awaitable<void>
    afterCas?(operation: Readonly<PublishOperation>, proof: Readonly<GitProof>): Awaitable<void>
  }
  /** In-process test seam for ref reads; transactions and other Git I/O are never injected. */
  queryRef?: typeof gitAsync
  gitTimeoutMs?: number
  lockTimeoutMs?: number
}

type CandidateIdentity = Readonly<Pick<GitProof, 'targetRef' | 'oldRef' | 'mergedTree'>>
type PreGitRefusal = Extract<GitPublishResult, {kind: 'failed_before_git'}>
export type PreparedGitCandidate = Readonly<{
  kind: 'prepared'
  candidate: CandidateIdentity
  publish(operation: Readonly<PublishOperation>): Promise<GitPublishResult>
}>
type GitPreparation = PreGitRefusal | PreparedGitCandidate
type GitPublishAdapter = GitPublisher & {
  repositoryBarrier(): Promise<RepositoryBarrierOwner | null>
  repositoryLocation(): Readonly<Repo>
  locateRepository(): Promise<Readonly<Repo>>
  assertVerificationIdle(repo?: Readonly<Repo>): Promise<void>
  verificationTarget(repo?: Readonly<Repo>): Promise<{targetRef: string; head: string}>
  verificationWorktrees(offline?: boolean, repo?: Readonly<Repo>): Promise<{root: string; branch: string}[]>
  protectBarrier(operation: Readonly<PublishOperation>): Promise<void>
  releaseBarrier(operation: Readonly<PublishOperation>): Promise<void>
  prepareCandidate(grant: Readonly<PublishGrant>,
    readSource: () => Awaitable<GitPublishSource | null>): Promise<GitPreparation>
  inspectEmptyFork(grant: Readonly<PublishGrant>,
    readSource: () => Awaitable<GitPublishSource | null>): Promise<string | null>
}
const grantKeys = ['requestId', 'canonicalRepoId', 'projectId', 'taskId', 'taskRevision', 'runId',
  'sourceHead', 'sourceTree', 'base', 'targetBranch', 'expectedTargetHead', 'bindingRevision'] as const

type Repo = { cwd: string; common: string; key: string; gitDir: string }
type Receipt = { version: 1; proof: GitProof; oldTree: string }
type PreparedBarrier = RepositoryBarrierOwner & { version: 1; kind: 'ao-publish-prepared'; targetRef: string; oldRef: string }
type Barrier = RepositoryBarrierOwner & { object: string; targetRef: string; oldRef: string; proof?: GitProof }
type Owner = { kind: 'ao-publish-head-v1'; pid: number; token: string }

function pathKey(value: string) {
  const normalized = path.normalize(value)
  return windows ? normalized.toLowerCase() : normalized
}
function id(value: string) {
  const result = value.trim()
  if (!oid.test(result)) throw new Error('Expected an exact Git object ID.')
  return result
}
function fail(reason: PreGitRefusal['reason']): PreGitRefusal {
  return {kind: 'failed_before_git', reason}
}
function targetRef(operation: Readonly<PublishGrant>) {
  return 'refs/heads/' + operation.targetBranch
}
function receiptId(operation: Readonly<PublishOperation>) {
  return createHash('sha256').update(JSON.stringify(['ao-publish-v1', operation.operationId, operation.fingerprint])).digest('hex')
}
function code(error: unknown, value: string) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === value
}
function status(error: unknown, value: number) {
  return error instanceof GitAsyncError && error.code === 'GIT_FAILED' && error.exitCode === value
}
function text(value: string) { return value.replace(/\r?\n$/, '') }

async function repoAt(repoRoot: string, timeoutMs?: number): Promise<Repo> {
  const cwd = await realpath(repoRoot)
  const git = async (...args: string[]) => text((await gitAsync(cwd, args, {env: gitEnv, timeoutMs})).stdout)
  const top = await realpath(await git('rev-parse', '--show-toplevel'))
  if (pathKey(cwd) !== pathKey(top)) throw new Error('Git publishing requires a worktree root.')
  const common = await realpath(await git('rev-parse', '--path-format=absolute', '--git-common-dir'))
  const gitDir = await realpath(await git('rev-parse', '--absolute-git-dir'))
  return {cwd, common, key: pathKey(common), gitDir}
}

export async function resolveCanonicalRepoId(repoRoot: string): Promise<string> {
  return (await repoAt(repoRoot)).key
}

async function stat(file: string) {
  try { return await lstat(file, {bigint: true}) }
  catch (error) { if (code(error, 'ENOENT')) return null; throw error }
}

function pidDead(pid: number): boolean {
  try { process.kill(pid, 0); return false }
  catch (error) { return code(error, 'ESRCH') }
}

type Lease = { repo: Repo; active: boolean; adapter: symbol }
const leases = new AsyncLocalStorage<Lease>()
const tails = new Map<string, Promise<void>>()

async function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = tails.get(key) ?? Promise.resolve()
  let done!: () => void
  const tail = new Promise<void>(resolve => { done = resolve })
  tails.set(key, tail)
  await before
  try { return await work() }
  finally {
    done()
    if (tails.get(key) === tail) tails.delete(key)
  }
}

function lockedByAnother(error: unknown) {
  return typeof error === 'object' && error !== null && 'errcode' in error
    && typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 0xff)
}

/**
 * A dedicated SQLite lock file in the real Git common directory supplies the
 * OS-backed cross-process advisory lock. A zero-busy-timeout BEGIN IMMEDIATE
 * reserves the single writer without blocking Node; retries yield to the loop.
 * Never delete/recreate the lock DB (a contender could then lock another inode).
 * SQLite releases the OS lock on exit, including hard process termination.
 */
async function repositoryLease<T>(repo: Repo, timeout: number, adapter: symbol, work: () => Promise<T>): Promise<T> {
  const file = path.join(repo.common, 'ao-publish.lock.sqlite')
  const current = await stat(file)
  if (current && (!current.isFile() || current.nlink !== 1n)) {
    throw new Error('Unexpected repository lock file type; no publish attempted.')
  }
  // Reserve the same durable file name across processes. Never remove it.
  if (!current) {
    try { await (await open(file, 'wx', 0o600)).close() }
    catch (error) { if (!code(error, 'EEXIST')) throw error }
  }
  const exact = await stat(file)
  if (!exact?.isFile() || exact.nlink !== 1n) throw new Error('Unsafe repository lock file.')
  const db = new DatabaseSync(file)
  const lease = {repo, active: false, adapter}
  try {
    db.exec('PRAGMA busy_timeout=0')
    const end = performance.now() + timeout
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break }
      catch (error) {
        if (!lockedByAnother(error) || performance.now() >= end) throw error
        await delay(Math.max(1, Math.min(20, end - performance.now())))
      }
    }
    lease.active = true
    return await leases.run(lease, work)
  } finally {
    lease.active = false
    db.close()
  }
}


function ownerFile(repo: Repo, token: string) { return path.join(repo.gitDir, 'ao-publish-head-owner-' + token) }
function nativeHeadLock(repo: Repo) { return path.join(repo.gitDir, 'HEAD.lock') }
function sameFile(a: Awaited<ReturnType<typeof stat>>, b: Awaited<ReturnType<typeof stat>>) {
  return !!a && !!b && a.isFile() && b.isFile() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

async function loadOwner(file: string): Promise<Owner | null> {
  const info = await stat(file)
  if (!info?.isFile() || info.size <= 0n || info.size > 256n) return null
  try {
    const owner = JSON.parse(await readFile(file, 'utf8')) as Partial<Owner> | null
    return owner?.kind === 'ao-publish-head-v1' && Number.isSafeInteger(owner.pid)
      && owner.pid! > 0 && typeof owner.token === 'string' && /^[a-f0-9-]{36}$/.test(owner.token)
      ? owner as Owner : null
  } catch { return null }
}

async function recoverOurHeadGuard(repo: Repo) {
  const lock = nativeHeadLock(repo)
  const lockStat = await stat(lock)
  if (!lockStat?.isFile() || lockStat.nlink !== 2n) return
  const owner = await loadOwner(lock)
  if (!owner || !pidDead(owner.pid)) return
  const witness = ownerFile(repo, owner.token)
  // A dead PID or plausible content alone does not establish ownership.
  if (!sameFile(lockStat, await stat(witness)) || !sameFile(lockStat, await stat(lock))) return
  await unlink(lock)
  await unlink(witness)
}

async function unknownNativeLock(repo: Repo) {
  const names = ['HEAD.lock', 'index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']
  for (const name of names) if (await stat(path.join(repo.gitDir, name))) return true
  return false
}

async function enterHeadGuard(repo: Repo): Promise<(() => Promise<void>) | null> {
  const lock = nativeHeadLock(repo)
  const owner: Owner = {kind: 'ao-publish-head-v1', pid: process.pid, token: randomUUID()}
  const witness = ownerFile(repo, owner.token)
  // Prepare a complete private proof before claiming the Git-native sentinel.
  // A crash before the link can leave an inert witness, never a blocker or a
  // half-written HEAD lock. The existing Git lock is never overwritten.
  const handle = await open(witness, 'wx', 0o600)
  let linked = false
  try {
    try {
      await handle.writeFile(JSON.stringify(owner))
      await handle.sync()
    } finally { await handle.close() }
    const original = await stat(witness)
    if (!original?.isFile()) throw new Error('Git HEAD guard proof could not be created.')
    try { await link(witness, lock); linked = true }
    catch (error) { if (code(error, 'EEXIST')) return null; throw error }
    if (!sameFile(original, await stat(lock))) throw new Error('Git HEAD guard could not be verified.')
    return async () => {
      const current = await stat(witness)
      if ((await loadOwner(witness))?.token !== owner.token || !sameFile(original, current)
          || !sameFile(current, await stat(lock))) {
        throw new Error('Git HEAD guard changed; leaving it intact for inspection.')
      }
      await unlink(lock)
      await unlink(witness)
    }
  } finally {
    if (!linked) await unlink(witness)
  }
}

function validReceipt(value: unknown): value is Receipt {
  if (typeof value !== 'object' || !value) return false
  const receipt = value as Receipt
  const p = receipt.proof
  return receipt.version === 1 && typeof receipt.oldTree === 'string' && oid.test(receipt.oldTree)
    && !!p && typeof p.operationId === 'string' && typeof p.targetRef === 'string'
    && p.targetRef.startsWith('refs/heads/') && typeof p.fingerprint === 'string' && digest.test(p.fingerprint)
    && typeof p.receiptId === 'string' && digest.test(p.receiptId)
    && [p.oldRef, p.newRef, p.mergedTree, p.sourceCommit].every(x => typeof x === 'string' && oid.test(x))
}
const proofKeys = ['operationId', 'fingerprint', 'targetRef', 'oldRef', 'newRef', 'mergedTree',
  'sourceCommit', 'receiptId'] as const
function equalProof(a: Readonly<GitProof>, b: Readonly<GitProof>) {
  return proofKeys.every(key => a[key] === b[key])
}

class UnverifiedRefError extends Error {
  constructor() { super('An exact Git ref lookup failed and the ref was not proven absent.') }
}

type ReadReceipt =
  | { kind: 'absent' | 'invalid' }
  | { kind: 'found'; object: string; receipt: Receipt }

export function createGitPublishAdapter(options: GitPublishAdapterOptions): GitPublishAdapter {
  const {repoRoot, resolveSource, isAuthorized, hooks, gitTimeoutMs} = options
  const adapter = Symbol('git-publish-adapter')
  const queryRef = options.queryRef ?? gitAsync
  let legacyRefQuery = false
  const query = (repo: Repo, ...args: string[]) => queryRef(repo.cwd, args, {env: gitEnv, timeoutMs: gitTimeoutMs})
  const lockTimeoutMs = options.lockTimeoutMs ?? 10_000
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) throw new TypeError('Invalid lock timeout.')
  const git = async (cwd: string, ...args: string[]) => (await gitAsync(cwd, args,
    {env: gitEnv, timeoutMs: gitTimeoutMs})).stdout
  const treeOf = async (cwd: string, commit: string) => id(await git(cwd, 'rev-parse',
    '--verify', '--end-of-options', commit + '^{tree}'))
  const commitOf = async (cwd: string, commit: string) => id(await git(cwd, 'rev-parse',
    '--verify', '--end-of-options', commit + '^{commit}'))
  const commitTree = async (cwd: string, tree: string, message: string, parents: string[]) =>
    id(await git(cwd, ...identity, 'commit-tree', tree, ...[...new Set(parents)].flatMap(p => ['-p', p]), '-m', message))

  function currentRepo(key?: string) {
    const lease = leases.getStore()
    if (!lease?.active || lease.adapter !== adapter || (key !== undefined && lease.repo.key !== key)) {
      throw new Error('Git publication operation requires the active repository lease.')
    }
    return lease.repo
  }
  async function ancestor(cwd: string, base: string, head: string) {
    try { await git(cwd, 'merge-base', '--is-ancestor', base, head); return true }
    catch (error) { if (status(error, 1)) return false; throw error }
  }
  async function refValue(repo: Repo, ref: string): Promise<string | null> {
    if (!legacyRefQuery) {
      try { await query(repo, 'show-ref', '--exists', ref) }
      catch (error) {
        if (status(error, 2)) return null
        // Older Git rejects this option with a command-usage exit. Never
        // infer absence from that exit, or fall back for a lookup/I/O error.
        if (!status(error, 129)) throw error
        legacyRefQuery = true
      }
    }
    try { return id((await query(repo, 'show-ref', '--verify', '--hash', ref)).stdout) }
    catch (error) { if (!legacyRefQuery || !status(error, 128)) throw error }

    // Legacy --verify conflates missing and broken refs. Look for the exact
    // loose entry (including dangling links) and an exact packed ref name.
    const located = text((await query(repo, 'rev-parse', '--git-path', ref)).stdout)
    const loose = path.resolve(repo.cwd, located)
    if (!located || pathKey(loose) !== pathKey(path.resolve(repo.common, ref)) || await stat(loose)) {
      throw new UnverifiedRefError()
    }
    const packed = await query(repo, 'for-each-ref', '--format=%(refname)', '--', ref)
    // for-each-ref may succeed while warning that it skipped a broken ref.
    if (packed.stderr.trim() || packed.stdout.split(/\r?\n/).includes(ref) || await stat(loose)) {
      throw new UnverifiedRefError()
    }
    return null
  }
  async function assertNoLegacyPending(repo: Repo) {
    let active: boolean
    try {
      active = await symbolic(repo.cwd, legacyPendingRef) !== null || await refValue(repo, legacyPendingRef) !== null
    } catch {
      throw new Error('无法核实旧版交付回执，请保留现场并检查 ' + legacyPendingRef)
    }
    if (active) throw new Error('存在未完成的旧版交付回执，请保留现场并人工核验 ' + legacyPendingRef)
  }
  async function symbolic(cwd: string, ref: string): Promise<string | null> {
    try { return text(await git(cwd, 'symbolic-ref', '--no-recurse', '-q', ref)) }
    catch (error) { if (status(error, 1)) return null; throw error }
  }
  async function exactTarget(repo: Repo, ref: string, head: string) {
    if (await symbolic(repo.cwd, 'HEAD') !== ref || await symbolic(repo.cwd, ref) !== null) return 'branch_changed'
    return await refValue(repo, ref) === head ? null : 'target_drift'
  }
  async function workingMatches(repo: Repo, tree: string) {
    // Skip-worktree and assume-unchanged can hide user changes from diff. An
    // index using either is outside the automatic publishing contract.
    if ((await git(repo.cwd, 'ls-files', '-v', '-z')).split('\0').some(file => /^[a-zS] /.test(file))) {
      return false
    }
    try {
      await git(repo.cwd, 'diff-index', '--cached', '--quiet', '--no-ext-diff', '--ignore-submodules=none', tree, '--')
      await git(repo.cwd, 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none', '--')
      return true
    } catch (error) { if (status(error, 1)) return false; throw error }
  }
  async function frozenMatches(source: Repo, expected: Readonly<PublishGrant>, branch?: string) {
    if (branch !== undefined && await symbolic(source.cwd, 'HEAD') !== 'refs/heads/' + branch) return false
    const frozen = await freezeWorktreeAsync({cwd: source.cwd, maxFiles: 0, timeoutMs: gitTimeoutMs})
    return frozen.head === expected.sourceHead && frozen.tree === expected.sourceTree
      && (branch === undefined || await symbolic(source.cwd, 'HEAD') === 'refs/heads/' + branch)
  }
  async function patch<T>(repo: Repo, oldTree: string, newTree: string, run: (patchFile: string) => Promise<T>) {
    const dir = await mkdtemp(path.join(tmpdir(), 'ap-'))
    try {
      const file = path.join(dir, 'd.patch')
      await git(repo.cwd, 'diff', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv',
        '--src-prefix=a/', '--dst-prefix=b/', '--output=' + file, oldTree, newTree, '--')
      return await run(file)
    } finally { await rm(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 40}) }
  }
  async function checkPatch(repo: Repo, file: string) {
    try {
      await git(repo.cwd, 'apply', '--check', '--index', '--whitespace=nowarn', '--', file)
      return true
    } catch (error) { if (status(error, 1)) return false; throw error }
  }
  async function syncPatch(repo: Repo, file: string) {
    await git(repo.cwd, 'apply', '--index', '--whitespace=nowarn', '--', file)
  }
  async function readReceipt(repo: Repo, key: string): Promise<ReadReceipt> {
    if (!digest.test(key)) return {kind: 'invalid'}
    const ref = receiptNamespace + key
    try {
      if (await symbolic(repo.cwd, ref) !== null) return {kind: 'invalid'}
    } catch (error) {
      // Some malformed refs make symbolic-ref reject the lookup. An exact
      // ref query still has to prove absence; do not infer it from exit 128.
      if (!status(error, 128)) throw error
    }
    let object: string | null
    try { object = await refValue(repo, ref) }
    catch (error) {
      if (error instanceof UnverifiedRefError) return {kind: 'invalid'}
      throw error
    }
    if (!object) return {kind: 'absent'}
    try {
      const value: unknown = JSON.parse(await git(repo.cwd, 'show', '-s', '--format=%B', object, '--'))
      if (!validReceipt(value) || value.proof.receiptId !== key ||
          await commitOf(repo.cwd, object) !== object || await treeOf(repo.cwd, object) !== value.proof.mergedTree) {
        return {kind: 'invalid'}
      }
      const parents = new Set((await git(repo.cwd, 'show', '-s', '--format=%P', object, '--')).trim().split(' '))
      return [value.proof.oldRef, value.proof.newRef, value.proof.sourceCommit].every(x => parents.has(x))
        ? {kind: 'found', object, receipt: value} : {kind: 'invalid'}
    } catch { return {kind: 'invalid'} }
  }

  function ownsBarrier(barrier: Barrier, operation: Readonly<PublishOperation>) {
    return barrier.operationId === operation.operationId && barrier.fingerprint === operation.fingerprint &&
      barrier.targetRef === targetRef(operation) && barrier.oldRef === operation.expectedTargetHead
  }

  async function readBarrier(repo: Repo): Promise<Barrier | null> {
    try {
      if (await symbolic(repo.cwd, barrierRef) !== null) throw new Error()
      const object = await refValue(repo, barrierRef)
      if (object === null) return null
      const kind = text(await git(repo.cwd, 'cat-file', '-t', object))
      if (kind === 'blob') {
        const marker = JSON.parse(await git(repo.cwd, 'cat-file', 'blob', object)) as Partial<PreparedBarrier>
        if (marker?.version === 1 && marker.kind === 'ao-publish-prepared'
            && typeof marker.operationId === 'string' && /^[a-z0-9-]{36}$/.test(marker.operationId)
            && typeof marker.fingerprint === 'string' && digest.test(marker.fingerprint)
            && typeof marker.targetRef === 'string' && marker.targetRef.startsWith('refs/heads/')
            && typeof marker.oldRef === 'string' && oid.test(marker.oldRef)) {
          const {operationId, fingerprint, targetRef, oldRef} = marker
          return {object, operationId, fingerprint, targetRef, oldRef}
        }
      } else if (kind === 'commit') {
        const value: unknown = JSON.parse(await git(repo.cwd, 'show', '-s', '--format=%B', object, '--'))
        if (validReceipt(value)) {
          const {operationId, fingerprint, targetRef, oldRef} = value.proof
          return {object, operationId, fingerprint, targetRef, oldRef, proof: value.proof}
        }
      }
    } catch { /* An uncertain/corrupt ref is never an absent ref. */ }
    throw new Error('无法核实仓库发布屏障，请保留现场并核对 ' + barrierRef)
  }

  async function protectBarrier(operation: Readonly<PublishOperation>) {
    const repo = currentRepo(operation.canonicalRepoId)
    const pending = await readBarrier(repo)
    if (pending) {
      if (ownsBarrier(pending, operation)) return
      throw new Error('仓库尚有待核验的发布（' + pending.operationId + '）')
    }
    // The project journal already owns this operation. Reserve the shared
    // ref before any change to Git's project or receipt refs is attempted.
    const marker: PreparedBarrier = {version: 1, kind: 'ao-publish-prepared', operationId: operation.operationId,
      fingerprint: operation.fingerprint, targetRef: targetRef(operation), oldRef: operation.expectedTargetHead}
    const dir = await mkdtemp(path.join(tmpdir(), 'ab-'))
    try {
      const file = path.join(dir, 'owner')
      await writeFile(file, JSON.stringify(marker), {flag: 'wx', mode: 0o600})
      const object = id(await git(repo.cwd, 'hash-object', '-w', '--no-filters', '--', file))
      await git(repo.cwd, 'update-ref', '--no-deref', barrierRef, object, '0'.repeat(object.length))
    } finally { await rm(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 40}) }
  }

  async function releaseBarrier(operation: Readonly<PublishOperation>) {
    const repo = currentRepo(operation.canonicalRepoId)
    const pending = await readBarrier(repo)
    if (!pending) return
    if (!ownsBarrier(pending, operation) ||
      (operation.stage === 'cleaned'
        ? !operation.sqlResult || !operation.gitProof || (pending.proof && !equalProof(pending.proof, operation.gitProof))
        : operation.stage !== 'failed_before_git' || !!pending.proof) ||
      (await readReceipt(repo, receiptId(operation))).kind !== 'absent') {
      throw new Error('仓库发布屏障与已核验的操作不匹配，请勿手工移除')
    }
    await git(repo.cwd, 'update-ref', '--no-deref', '-d', barrierRef, pending.object)
  }

  // Write only the inert object before publishing. The proof ref itself must
  // not become reachable before the associated target CAS can commit.
  async function buildReceiptObject(source: Repo, proof: GitProof, oldTree: string) {
    return commitTree(source.cwd, proof.mergedTree,
      JSON.stringify({version: 1, proof, oldTree} satisfies Receipt),
      [proof.oldRef, proof.newRef, proof.sourceCommit])
  }
  function logMessage(key: string) { return 'ao-publish ' + key }
  async function hasTargetReflog(repo: Repo, proof: GitProof) {
    // The transaction's target CAS records this marker. Keep this separate
    // evidence, including for old on-disk receipts; an absent/expired reflog
    // remains conservatively unknown.
    const log = await git(repo.cwd, 'reflog', 'show', '-n', '64', '--format=%H%x09%gs', proof.targetRef, '--')
    return log.split(/\r?\n/).includes(proof.newRef + '\t' + logMessage(proof.receiptId))
  }

  // A truly empty fork has nothing to project. Verify both immutable input
  // trees and their live worktree ownership under the same lease, without a
  // target write, receipt write, or publishing without B-05 evidence.
  async function inspectEmptyFork(grant: Readonly<PublishGrant>, readSource: () => Awaitable<GitPublishSource | null>) {
    const repo = currentRepo(grant.canonicalRepoId), ref = targetRef(grant)
    await assertNoLegacyPending(repo)
    if (await unknownNativeLock(repo) || await exactTarget(repo, ref, grant.expectedTargetHead)) return null
    if (await treeOf(repo.cwd, grant.base) !== grant.sourceTree) return null
    const binding = await readSource()
    if (!binding || binding.forkBase !== grant.base || !binding.branch) return null
    const source = await repoAt(binding.cwd, gitTimeoutMs)
    if (source.key !== repo.key || pathKey(source.gitDir) === pathKey(repo.gitDir) ||
        pathKey(source.cwd) === pathKey(repo.cwd) || !await ancestor(repo.cwd, grant.base, grant.sourceHead) ||
        !await frozenMatches(source, grant, binding.branch)) return null
    // Both commits have the approved contents if this selects sourceHead;
    // otherwise record the immutable fork base, not a different source tree.
    const commit = await treeOf(repo.cwd, grant.sourceHead) === grant.sourceTree ? grant.sourceHead : grant.base
    if (await unknownNativeLock(repo) || !await workingMatches(repo, await treeOf(repo.cwd, grant.expectedTargetHead)) ||
        await exactTarget(repo, ref, grant.expectedTargetHead)) return null
    return commit
  }

  // Materialize the exact immutable candidate before the caller admits a
  // journal operation. These are ordinary unreferenced Git objects: no
  // target ref, receipt ref, or business ledger has changed at this point.
  async function prepareCandidate(input: Readonly<PublishGrant>,
    readSource: () => Awaitable<GitPublishSource | null>): Promise<GitPreparation> {
    const grant = Object.freeze({...input})
    const repo = currentRepo(grant.canonicalRepoId)
    const lease = leases.getStore()
    const ref = targetRef(grant)
    await assertNoLegacyPending(repo)
    await recoverOurHeadGuard(repo)
    if (await unknownNativeLock(repo)) return fail('unknown_lock')
    const initial = await exactTarget(repo, ref, grant.expectedTargetHead)
    if (initial) return fail(initial)
    const oldTree = await treeOf(repo.cwd, grant.expectedTargetHead)
    if (!await workingMatches(repo, oldTree)) return fail('dirty_worktree')
    const binding = await readSource()
    if (!binding || (binding.forkBase !== undefined && binding.forkBase !== grant.base)) {
      return fail('authorization_stale')
    }
    const {branch, forkBase} = binding
    const source = await repoAt(binding.cwd, gitTimeoutMs)
    if (source.key !== repo.key || pathKey(source.gitDir) === pathKey(repo.gitDir)
        || pathKey(source.cwd) === pathKey(repo.cwd)) return fail('authorization_stale')
    if (!await ancestor(repo.cwd, grant.base, grant.sourceHead)
        || (forkBase === undefined && !await ancestor(repo.cwd, grant.base, grant.expectedTargetHead))
        || !await frozenMatches(source, grant, branch)) return fail('authorization_stale')
    const sourceCommit = await treeOf(repo.cwd, grant.sourceHead) === grant.sourceTree
      ? grant.sourceHead : await commitTree(source.cwd, grant.sourceTree, 'AO reviewed source', [grant.sourceHead])
    let mergedTree: string
    try {
      mergedTree = id(await git(repo.cwd, 'merge-tree', '--write-tree', '--no-messages',
        ...(forkBase === undefined ? [] : ['--merge-base=' + forkBase]), grant.expectedTargetHead, sourceCommit))
    } catch (error) { if (status(error, 1)) return fail('conflict'); throw error }
    const candidate = Object.freeze({targetRef: ref, oldRef: grant.expectedTargetHead, mergedTree})
    let used = false
    return Object.freeze({kind: 'prepared', candidate, publish})

    async function publish(operation: Readonly<PublishOperation>): Promise<GitPublishResult> {
      currentRepo(grant.canonicalRepoId)
      if (lease !== leases.getStore() || used || !grantKeys.every(key => operation[key] === grant[key])) {
        return fail('authorization_stale')
      }
      used = true
      // Never recompute the merge after admission. Both the applied patch
      // and the target/receipt CAS use the same already checked object IDs.
      const newRef = mergedTree === oldTree ? candidate.oldRef :
        await commitTree(source.cwd, mergedTree, 'AO publish ' + receiptId(operation),
          [candidate.oldRef, ...(forkBase === undefined ? [sourceCommit] : [])])
      const proof: GitProof = {operationId: operation.operationId, fingerprint: operation.fingerprint,
        ...candidate, newRef, sourceCommit, receiptId: receiptId(operation)}
      const receiptObject = await buildReceiptObject(source, proof, oldTree)
      const barrier = await readBarrier(repo)
      if (!barrier || !ownsBarrier(barrier, operation) || barrier.proof) {
        throw new Error('缺少当前待发布操作的确切屏障，保留已登记状态')
      }

      const publishChecked = async (file?: string): Promise<GitPublishResult> => {
        // The trusted verifier may have waited before journal admission.
        // Recheck all original Git operation markers, not just HEAD/index.
        await assertNoLegacyPending(repo)
        if (await unknownNativeLock(repo)) return fail('unknown_lock')
        const release = await enterHeadGuard(repo)
        if (!release) return fail('unknown_lock')
        try {
          if (await stat(path.join(repo.gitDir, 'index.lock'))) return fail('unknown_lock')
          const current = await exactTarget(repo, ref, proof.oldRef)
          if (current) return fail(current)
          if (!await workingMatches(repo, oldTree) || (file && !await checkPatch(repo, file))) return fail('dirty_worktree')
          if (!await frozenMatches(source, operation, branch)) return fail('authorization_stale')
          const latest = await exactTarget(repo, ref, proof.oldRef)
          if (latest) return fail(latest)
          if (await stat(path.join(repo.gitDir, 'index.lock'))) return fail('unknown_lock')
          if (!await workingMatches(repo, oldTree) || (file && !await checkPatch(repo, file))) return fail('dirty_worktree')
          await hooks?.beforeCas?.(operation)
          if (isAuthorized && !await isAuthorized(operation, candidate)) {
            return fail('authorization_stale')
          }
          // The native transaction binds target, receipt, and promotion of
          // this exact repository owner. An isolated missing receipt cannot
          // turn a committed owner into an unattempted publication.
          await updatePublicationRefs(source.cwd, proof, receiptObject, barrier.object, gitTimeoutMs)
          await hooks?.afterCas?.(operation, Object.freeze({...proof}))
          if (file) await syncPatch(repo, file)
          if (await exactTarget(repo, ref, newRef) || !await workingMatches(repo, mergedTree)) {
            throw new Error('Git reference moved but worktree synchronization is unverified. Retaining receipt.')
          }
          return {kind: 'committed', proof}
        } finally { await release() }
      }
      return mergedTree === oldTree ? publishChecked() : patch(repo, oldTree, mergedTree, publishChecked)
    }
  }

  return {
    async withRepositoryLock<T>(key: string, work: () => Promise<T>) {
      if (leases.getStore()?.active && leases.getStore()?.repo.key === key) {
        throw new Error('Repository publication lock is not reentrant.')
      }
      const repo = await repoAt(repoRoot, gitTimeoutMs)
      if (repo.key !== key) throw new Error('Repository identity changed before publication.')
      return serialize(repo.key, async () => {
        const checked = await repoAt(repoRoot, gitTimeoutMs)
        if (checked.key !== repo.key || pathKey(repo.gitDir) !== pathKey(checked.gitDir)
            || pathKey(repo.cwd) !== pathKey(checked.cwd)) throw new Error('Repository worktree identity changed.')
        return repositoryLease(checked, lockTimeoutMs, adapter, work)
      })
    },
    prepareCandidate,
    inspectEmptyFork,
    repositoryLocation() { return Object.freeze({...currentRepo()}) },
    async locateRepository(root = repoRoot) { return Object.freeze(await repoAt(root, gitTimeoutMs)) },
    async verificationWorktrees(offline = false, repo = currentRepo()) {
      const output = await git(repo.cwd, 'worktree', 'list', '--porcelain', '-z')
      const result = []
      for (const record of output.split('\0\0').filter(Boolean)) {
        const fields = record.split('\0')
        if (fields.includes('bare')) continue
        const root = fields[0].startsWith('worktree ') ? fields[0].slice(9) : ''
        if (!path.isAbsolute(root) || fields.some(field => field === 'prunable' || field.startsWith('prunable '))) {
          throw new Error('存在悬空 Git 工作树，请恢复并核对归属 · ' + root)
        }
        const disk = await realpath(root)
        if (offline) {
          const linked = await repoAt(disk, gitTimeoutMs)
          if (linked.key !== repo.key || await unknownNativeLock(linked)) {
            throw new Error('工作树身份不同或仍有 Git 锁或未完成操作 · ' + root)
          }
        }
        result.push({root: disk, branch: fields.find(field => field.startsWith('branch '))?.slice(7) ?? ''})
      }
      if (!result.some(entry => pathKey(entry.root) === pathKey(repo.cwd))) throw new Error('当前工作树未被 Git 登记')
      return result
    },
    async assertVerificationIdle(repo = currentRepo()) {
      await assertNoLegacyPending(repo)
      if (await unknownNativeLock(repo)) throw new Error('目标工作树仍有 Git 锁或未完成操作')
      const branch = await symbolic(repo.cwd, 'HEAD')
      for (const ref of ['packed-refs', barrierRef, legacyPendingRef, ...(branch?.startsWith('refs/heads/') ? [branch] : [])]) {
        if (await stat(path.join(repo.common, ref + '.lock'))) throw new Error('仓库仍有 Git 引用锁 · ' + ref)
      }
      if (await readBarrier(repo)) throw new Error('仓库尚有待核验的发布，请先恢复原库')
      const receipts = await query(repo, 'for-each-ref', '--format=%(refname)', receiptNamespace)
      if (receipts.stdout.trim() || receipts.stderr.trim()) throw new Error('仓库仍有未归档发布回执')
    },
    async verificationTarget(repo = currentRepo()) {
      const ref = await symbolic(repo.cwd, 'HEAD')
      if (!ref?.startsWith('refs/heads/') || await symbolic(repo.cwd, ref) !== null) {
        throw new Error('请切换到要核验的目标分支')
      }
      const head = await refValue(repo, ref)
      if (!head || await commitOf(repo.cwd, head) !== head) throw new Error('缺少精确的目标提交')
      return {targetRef: ref, head}
    },
    async repositoryBarrier() {
      const owner = await readBarrier(currentRepo())
      return owner ? {operationId: owner.operationId, fingerprint: owner.fingerprint} : null
    },
    protectBarrier,
    releaseBarrier,
    async publish(operation: Readonly<PublishOperation>): Promise<GitPublishResult> {
      const prepared = await prepareCandidate(operation, () => resolveSource?.(operation) ?? null)
      return prepared.kind === 'prepared' ? prepared.publish(operation) : prepared
    },
    async inspectReceipt(operation: Readonly<PublishOperation>, expectedNewRef?: string): Promise<GitInspection> {
      const repo = currentRepo(operation.canonicalRepoId)
      const ref = targetRef(operation)
      const unknown = {kind: 'unknown'} as const
      const barrier = await readBarrier(repo)
      if (!barrier || !ownsBarrier(barrier, operation)) return unknown
      // A legacy operation may have changed the checked-out target. Preserve
      // both witnesses until an operator can establish their relationship.
      try { await assertNoLegacyPending(repo) } catch { return unknown }
      await recoverOurHeadGuard(repo)
      if (await unknownNativeLock(repo)) return unknown
      const release = await enterHeadGuard(repo)
      if (!release) return unknown
      try {
        if (await stat(path.join(repo.gitDir, 'index.lock')) || await symbolic(repo.cwd, 'HEAD') !== ref
            || await symbolic(repo.cwd, ref) !== null) return unknown
        const head = await refValue(repo, ref)
        const result = await readReceipt(repo, receiptId(operation))
        if (result.kind === 'absent') {
          return !barrier.proof && head === operation.expectedTargetHead && await workingMatches(repo, await treeOf(repo.cwd, head))
            ? {kind: 'not_committed', targetRef: ref, targetHead: head} : unknown
        }
        if (result.kind !== 'found') return unknown
        const {proof, oldTree} = result.receipt
        if ((expectedNewRef !== undefined && proof.newRef !== expectedNewRef)
             || (operation.gitProof && !equalProof(operation.gitProof, proof))
             || (barrier.proof && (!equalProof(barrier.proof, proof) || barrier.object !== result.object))
             || proof.operationId !== operation.operationId || proof.fingerprint !== operation.fingerprint
            || proof.targetRef !== ref || proof.oldRef !== operation.expectedTargetHead || head !== proof.newRef
            || await treeOf(repo.cwd, proof.oldRef) !== oldTree
            || await treeOf(repo.cwd, proof.newRef) !== proof.mergedTree
            || await treeOf(repo.cwd, proof.sourceCommit) !== operation.sourceTree
            || (proof.sourceCommit !== operation.sourceHead && id(await git(repo.cwd, 'rev-parse',
              '--verify', proof.sourceCommit + '^1')) !== operation.sourceHead)
            || (proof.oldRef !== proof.newRef && !await hasTargetReflog(repo, proof))) return unknown
        if (!await workingMatches(repo, proof.mergedTree)) {
          if (!await workingMatches(repo, oldTree) || proof.oldRef === proof.newRef) return unknown
          const synced = await patch(repo, oldTree, proof.mergedTree, async file => {
            if (!await checkPatch(repo, file) || await exactTarget(repo, ref, proof.newRef)) return false
            try { await syncPatch(repo, file); return true }
            catch (error) { if (status(error, 1)) return false; throw error }
          })
          if (!synced || !await workingMatches(repo, proof.mergedTree)) return unknown
        }
        return await exactTarget(repo, ref, proof.newRef) ? unknown : {kind: 'committed', proof}
      } finally { await release() }
    },
    async clearReceipt(key, proof) {
      const repo = currentRepo()
      if (key !== proof.receiptId || !digest.test(key) ||
          key !== createHash('sha256').update(JSON.stringify(['ao-publish-v1', proof.operationId, proof.fingerprint])).digest('hex')) {
        return 'mismatch'
      }
      const result = await readReceipt(repo, key)
      if (result.kind === 'absent') return 'absent'
      if (result.kind !== 'found' || !equalProof(result.receipt.proof, proof)) return 'mismatch'
      const owner = await readBarrier(repo)
      if (!owner || owner.operationId !== proof.operationId || owner.fingerprint !== proof.fingerprint ||
        owner.targetRef !== proof.targetRef || owner.oldRef !== proof.oldRef ||
        (owner.proof && (owner.object !== result.object || !equalProof(owner.proof, proof)))) return 'mismatch'
      // A fork or zero-delta delivery need not carry the source commit in the
      // published branch's graph. Retain its immutable audit object separately
      // before clearing the transient recovery receipt.
      if (!await ancestor(repo.cwd, proof.sourceCommit, proof.newRef)) {
        const pin = 'refs/ao/published-sources/' + proof.sourceCommit
        const existing = await refValue(repo, pin)
        if (existing === null) await git(repo.cwd, 'update-ref', '--no-deref', pin,
          proof.sourceCommit, '0'.repeat(proof.sourceCommit.length))
        else if (existing !== proof.sourceCommit || await symbolic(repo.cwd, pin) !== null) return 'mismatch'
      }
      await git(repo.cwd, 'update-ref', '--no-deref', '-d', receiptNamespace + key, result.object)
      return 'cleared'
    },
  }
}
