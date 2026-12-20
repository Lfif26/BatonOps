import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, existsSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { integrateReviewed, type IntegrateReviewedOptions } from './git-delivery.ts'
import { redactSupervisorCredential } from './supervisor-credential.ts'
import { freezeWorktreeAsync, readDiffAsync, verifyReviewHeadAsync } from './git-async.ts'
import { recordManagedWorktreeBirth } from './repository-verification.ts'

const diagnosticTail = (message: string) => redactSupervisorCredential(message).trim().slice(-1600)

export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, windowsHide: true, encoding: 'utf8', env, maxBuffer: 20 * 1024 * 1024
  })
  if (r.error || r.status !== 0) {
    throw new Error(diagnosticTail(r.stderr || r.stdout || r.error?.message || 'Git 执行失败'))
  }
  return r.stdout.trimEnd()
}

export function repository(directory: string): string {
  return path.resolve(git(path.resolve(directory), ['rev-parse', '--show-toplevel']))
}

export function prepareState(root: string) {
  const dir = path.join(root, '.ao')
  const exclude = path.resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']))
  if (spawnSync('git', ['check-ignore', '-q', '.ao/_'], {cwd: root, windowsHide: true}).status !== 0) {
    mkdirSync(path.dirname(exclude), {recursive: true})
    const old = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
    if (!old.split(/\r?\n/).includes('/.ao/')) appendFileSync(exclude, '\n/.ao/\n')
  }
  for (const sub of ['worktrees', 'indexes']) mkdirSync(path.join(dir, sub), {recursive: true})
  return dir
}

type InheritedCheckout = {start:string,base:string}

export interface CheckoutResult {cwd:string; base:string; branch:string; target:string}

interface CheckoutPlan extends CheckoutResult {start:string}

export interface CheckoutFailureDetails {
  cwd: string
  branch: string
  start: string
  base: string
  elapsedMs: number
  aborted: boolean
  stderr: string
}

export class CheckoutError extends Error {
  details: CheckoutFailureDetails
  constructor(message: string, details: CheckoutFailureDetails) {
    super(message)
    this.name = 'CheckoutError'
    this.details = details
  }
}

class GitCommandError extends Error {
  stderr: string
  exitCode: number | null
  aborted: boolean
  elapsedMs: number
  constructor(message: string, stderr: string, exitCode: number | null, aborted: boolean, elapsedMs: number) {
    super(message)
    this.name = 'GitCommandError'
    this.stderr = stderr
    this.exitCode = exitCode
    this.aborted = aborted
    this.elapsedMs = elapsedMs
  }
}

function abortMessage(signal?: AbortSignal) {
  const reason = signal?.reason
  if (reason instanceof Error && reason.message.trim()) return redactSupervisorCredential(reason.message.trim())
  if (typeof reason === 'string' && reason.trim()) return redactSupervisorCredential(reason.trim())
  return '已请求停止'
}

function checkoutBase(root: string): string {
  const head = ['rev-parse', '--verify', 'HEAD^{commit}']
  try {
    return git(root, head)
  } catch (error) {
    const ref = git(root, ['symbolic-ref', 'HEAD'])
    // Git 2.43 之前没有 show-ref --exists，改用全版本可用的引用来源判断。
    const loose = path.resolve(root, git(root, ['rev-parse', '--git-path', ref]))
    // 只有分支引用确实不存在时才建立空基线，已有但损坏的引用仍应报错。
    if (existsSync(loose)) throw error
    const packed = git(root, ['for-each-ref', '--format=%(refname)', ref])
    if (packed.split(/\r?\n/).includes(ref)) throw error
  }
  // 空基线只由本次 Worker 分支引用，项目分支和暂存区保持原样。
  const tree = git(root, ['mktree'])
  return git(root, [
    '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost', '-c', 'commit.gpgsign=false',
    'commit-tree', tree, '-m', 'Agent Orchestrator: empty worker baseline'
  ])
}

/** 新建 Worker 工作树的固定入参；同步与异步检出共用这一份规划逻辑。 */
function checkoutPlan(root: string, attempt: string, inherited?: InheritedCheckout): CheckoutPlan {
  const target = git(root, ['symbolic-ref', '--short', 'HEAD'])
  const base = inherited?.base ?? checkoutBase(root)
  const branch = 'ao/' + attempt.toLowerCase()
  const cwd = path.join(root, '.ao', 'worktrees', attempt)
  return {cwd, base, branch, target, start: inherited?.start ?? base}
}

function checkoutResult(plan: CheckoutPlan): CheckoutResult {
  return {cwd: plan.cwd, base: plan.base, branch: plan.branch, target: plan.target}
}

function worktreeArgs(plan: CheckoutPlan) {
  return ['worktree', 'add', '-b', plan.branch, plan.cwd, plan.start]
}

export function checkout(root: string, attempt: string, inherited?: InheritedCheckout): CheckoutResult {
  const plan = checkoutPlan(root, attempt, inherited)
  git(root, worktreeArgs(plan))
  return checkoutResult(plan)
}

/**
 * 只把新建工作树的 `git worktree add` 放到子进程等待；其他 Git 操作仍走同步封装。
 * 取消只终止本次 spawn 的 Git 子进程，不按进程名或进程树清理其他 Git 进程。
 */
function gitAsync(cwd: string, args: string[], options: {signal?: AbortSignal, env?: NodeJS.ProcessEnv} = {}) {
  const started = Date.now(), signal = options.signal
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GitCommandError('Git 检出已停止：' + abortMessage(signal), '', null, true, 0))
      return
    }
    let child
    try {
      child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
        cwd, windowsHide: true, env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      reject(new GitCommandError((error as Error).message || 'Git 执行失败', '', null, false, Date.now() - started))
      return
    }
    let stdout = '', stderr = '', settled = false, aborted = false
    let spawnError: Error | undefined
    const append = (current: string, chunk: string) => (current + chunk).slice(-65536)
    const finish = (error?: GitCommandError, value?: string) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (error) {
        if (error.aborted) {
          // 钩子或 Git 的后代可能继承管道；停止后主动释放读端，避免等待无关进程退出。
          child.stdout?.destroy()
          child.stderr?.destroy()
        }
        reject(error)
      } else resolve(value ?? '')
    }
    const finishAborted = (code: number | null) => {
      finish(new GitCommandError('Git 检出已停止：' + abortMessage(signal), diagnosticTail(stderr), code,
        true, Date.now() - started))
    }
    const onAbort = () => {
      if (settled || aborted) return
      aborted = true
      // Git 已退出时不会再触发 exit，close 可能仍在等后代释放管道。
      if (child.exitCode !== null || child.signalCode !== null) finishAborted(child.exitCode)
      else child.kill()
    }
    signal?.addEventListener('abort', onAbort, {once: true})
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout = append(stdout, chunk) })
    child.stderr?.on('data', (chunk: string) => { stderr = append(stderr, chunk) })
    child.on('error', error => {
      spawnError = error
      finish(new GitCommandError(diagnosticTail(error.message || 'Git 执行失败'), diagnosticTail(stderr),
        null, aborted || Boolean(signal?.aborted), Date.now() - started))
    })
    child.on('exit', code => {
      // 取消后立即结束等待；后代进程可能仍持有 stdout/stderr，不能等 close。
      if (aborted || signal?.aborted) finishAborted(code)
    })
    child.on('close', code => {
      if (aborted || signal?.aborted) {
        finishAborted(code)
        return
      }
      if (code !== 0 || spawnError) {
        const message = diagnosticTail(stderr || stdout || spawnError?.message || 'Git 执行失败')
        finish(new GitCommandError(message, diagnosticTail(stderr), code, false, Date.now() - started))
        return
      }
      finish(undefined, stdout.trimEnd())
    })
  })
}

export async function checkoutAsync(root: string, attempt: string, inherited?: InheritedCheckout,
  options: {signal?: AbortSignal, env?: NodeJS.ProcessEnv} = {}): Promise<CheckoutResult> {
  const plan = checkoutPlan(root, attempt, inherited)
  try {
    await gitAsync(root, worktreeArgs(plan), options)
    await recordManagedWorktreeBirth(root, plan.cwd)
  } catch (error) {
    const failure = error instanceof GitCommandError ? error
      : new GitCommandError((error as Error).message || 'Git 执行失败', '', null, Boolean(options.signal?.aborted), 0)
    throw new CheckoutError(failure.message, {cwd: plan.cwd, branch: plan.branch, start: plan.start, base: plan.base,
      elapsedMs: failure.elapsedMs, aborted: failure.aborted, stderr: failure.stderr})
  }
  return checkoutResult(plan)
}

export interface GitRun {cwd: string; branch: string; base: string; target: string; attemptId: string}

export function review(root: string, run: GitRun) {
  if (git(run.cwd, ['symbolic-ref', '--short', 'HEAD']) !== run.branch) throw new Error('执行工作树已切换分支，请核对后再验收')
  const env = {...process.env, GIT_INDEX_FILE: path.join(root, '.ao', 'indexes', run.attemptId)}
  const head = git(run.cwd, ['rev-parse', 'HEAD'])
  git(run.cwd, ['read-tree', head], env)
  git(run.cwd, ['add', '-A', '--', '.'], env)
  const tree = git(run.cwd, ['write-tree'], env)
  if (git(run.cwd, ['rev-parse', 'HEAD']) !== head) throw new Error('检查期间提交已变化，请重新查看差异')
  const stat = git(run.cwd, ['diff', '--stat', run.base, tree])
  let diff = ''
  try { diff = redactSupervisorCredential(git(run.cwd, ['diff', '--no-ext-diff', '--no-color', run.base, tree])).slice(0, 120000) }
  catch { diff = '完整差异较大，请在执行工作目录中查看。' }
  return {revision: head + '/' + tree, stat, diff, tree, head}
}

const reviewBudgetMs = 60_000
const diffLimitBytes = 120_000

export async function reviewAsync(root: string, run: GitRun, signal: AbortSignal,
  shared?: {isolationBase?: string}) {
  const end = performance.now() + reviewBudgetMs
  const remaining = () => {
    signal.throwIfAborted()
    const ms = Math.ceil(end - performance.now())
    if (ms <= 0) throw Error('读取差异超时，请稍后重试')
    return ms
  }
  if (shared) {
    const expected = shared.isolationBase?.trim() || run.base
    if (path.resolve(root).toLowerCase() !== path.resolve(run.cwd).toLowerCase())
      throw Error('共享只读执行必须指向项目根')
    // Read the actual staged/unstaged/untracked status rather than a temporary
    // index, because a shared execution must not create any Git objects.
    const {head,tree} = await verifyReviewHeadAsync(root, run.branch, expected, signal,
      {requireClean:true,timeoutMs:remaining()})
    return {revision:head+'/'+tree,stat:'',diff:'',tree,head}
  }
  if (typeof run.branch !== 'string' || !run.branch) throw Error('执行工作树没有可核对的分支')
  const frozen = await freezeWorktreeAsync({cwd:run.cwd,base:run.base,expectedBranch:run.branch,
    includeStat:true,maxFiles:0,signal,timeoutMs:remaining()})
  if (!frozen.head) throw Error('执行工作树没有已提交的基线')
  const result = await readDiffAsync({cwd:run.cwd,base:run.base,treeOrCommit:frozen.tree,
    signal,timeoutMs:remaining(),maxBytes:diffLimitBytes+128})
  // Recheck after the last diff read, then truncate after redaction too (the
  // replacement text can be longer). A trailing incomplete code point is lost.
  await verifyReviewHeadAsync(run.cwd,run.branch,frozen.head,signal,{timeoutMs:remaining()})
  // Read a small lookahead so the complete supervisor credential can be
  // recognized even if one straddles the final 120k UTF-8 output boundary.
  const content = Buffer.from(redactSupervisorCredential(result.diff.trimEnd()))
  let bytes = Math.min(content.length,diffLimitBytes)
  while (bytes < content.length && (content[bytes] & 0xc0) === 0x80) bytes--
  return {revision:frozen.revision,stat:redactSupervisorCredential(frozen.stat??''),diff:content.subarray(0,bytes).toString('utf8'),
    tree:frozen.tree,head:frozen.head,...(result.truncated||bytes<content.length?{truncated:true}:{})}
}

export function integrate(root: string, run: GitRun, expected: string, title: string, options?: IntegrateReviewedOptions) {
  return integrateReviewed(root,run,expected,title,options)
}
