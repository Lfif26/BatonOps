import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import {lstat, mkdir, mkdtemp, realpath, rm} from 'node:fs/promises'
import path from 'node:path'
import {GitAsyncError, gitAsync, type GitAsyncOptions} from './git-async.ts'
import { git, review, type GitRun } from './git.ts'

type WorktreeView = ReturnType<typeof review>

export interface WorkflowGitBase {
  snapshot: GitRun & Pick<WorktreeView, 'head' | 'tree' | 'revision' | 'stat'> & {
    commit: string
    ref: string
  }
  inherited: {start: string; base: string}
}

export interface WorkflowGitIntegration {
  /** Snapshot of the reviewed child, suitable for diffing against childRun.base. */
  commit: string
  /** Snapshot of the resulting parent worktree. The parent branch has its original HEAD. */
  merged: string
  changed: boolean
}

function key(...values: string[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

function workflowRef(run: GitRun) {
  return 'refs/ao/workflow/' + key(run.attemptId, run.branch)
}

function worktreeRun(root: string, run: GitRun): GitRun {
  if (!run.cwd || !run.branch || !run.base || !run.attemptId) throw new Error('工单执行缺少 Git 工作树信息')
  const cwd = realpathSync(path.resolve(root, run.cwd))
  const top = realpathSync(git(cwd, ['rev-parse', '--show-toplevel']))
  const commonDir = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const projectDir = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (cwd === root || cwd !== top || realpathSync(commonDir) !== realpathSync(projectDir)) {
    throw new Error('工单必须使用当前项目的独立 Git 工作树')
  }
  return {cwd, attemptId: run.attemptId, branch: run.branch, base: run.base, target: run.target}
}

function withIndex<T>(root: string, action: (index: string, patch: string) => T): T {
  const indexes = path.join(root, '.ao', 'indexes')
  mkdirSync(indexes, {recursive: true})
  const scratch = mkdtempSync(path.join(indexes, 'workflow-'))
  const index = path.join(path.basename(scratch), 'index')
  const patch = path.join(scratch, 'changes.patch')
  try {
    return action(index, patch)
  } finally {
    rmSync(path.join(indexes, index), {force: true})
    rmSync(path.join(indexes, index + '.lock'), {force: true})
    rmSync(patch, {force: true})
    rmdirSync(scratch)
  }
}

function assertHead(run: GitRun, head: string) {
  if (git(run.cwd, ['symbolic-ref', '--short', 'HEAD']) !== run.branch ||
      git(run.cwd, ['rev-parse', 'HEAD']) !== head) {
    throw new Error('工单工作树的分支或 HEAD 已变化，请重新检查')
  }
}

function inspect(root: string, run: GitRun, index: string) {
  const head = git(run.cwd, ['rev-parse', 'HEAD'])
  const checked = review(root, {...run, attemptId: index})
  assertHead(run, head)
  return checked
}

function treeOf(root: string, commit: string) {
  return git(root, ['rev-parse', '--verify', commit + '^{tree}'])
}

function commitTree(root: string, tree: string, title: string, ...parents: string[]) {
  return git(root, [
    '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost', '-c', 'commit.gpgsign=false',
    'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', title
  ])
}

function readRef(root: string, ref: string) {
  return git(root, ['for-each-ref', '--format=%(objectname)', ref])
}

function claimParentWriter(root: string, parent: GitRun) {
  const ref = workflowRef(parent) + '/writer'
  const previous = readRef(root, ref)
  if (previous) {
    const owner = Number(git(root, ['show', '-s', '--format=%s', previous]))
    if (!Number.isInteger(owner) || owner <= 0) throw new Error('父工单的验收锁记录无效')
    // A dead process relinquishes its claim. The pending ref still preserves its plan.
    let alive = true
    try {
      process.kill(owner, 0)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ESRCH' && code !== 'EPERM') throw error
      alive = code === 'EPERM'
    }
    if (alive) throw new Error('已有进程正在更新父工单工作树，请稍后重试')
  }
  const token = commitTree(root, treeOf(root, parent.base), String(process.pid), parent.base)
  git(root, ['update-ref', ref, token, previous])
  return () => git(root, ['update-ref', '-d', ref, token])
}

export function captureWorkflowBase(root: string, parentRun: GitRun, title = '保存父工单工作树快照'): WorkflowGitBase {
  root = realpathSync(root)
  const parent = worktreeRun(root, parentRun)
  return withIndex(root, index => {
    const {head, tree, revision, stat} = inspect(root, parent, index)
    const commit = commitTree(root, tree, title, head)
    const ref = workflowRef(parent) + '/snapshots/' + commit
    git(root, ['update-ref', ref, commit])
    return {
      snapshot: {...parent, head, tree, revision, stat, commit, ref},
      inherited: {start: commit, base: commit}
    }
  })
}

export interface CaptureWorkflowBaseAsyncOptions {
  title?: string
  /** Shared deadline across Git commands, including snapshot creation. */
  timeoutMs?: number
  signal?: AbortSignal
}

const samePath = (a: string, b: string) => process.platform === 'win32'
  ? a.toLowerCase() === b.toLowerCase() : a === b
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

async function workflowIndexDirectory(directory: string) {
  try { await mkdir(directory) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  if (!(await lstat(directory)).isDirectory() || !samePath(await realpath(directory), directory)) {
    throw new Error('工作流临时索引必须位于项目目录内')
  }
}

/** Freeze the actual working files without opening the user's index or blocking the event loop. */
export async function captureWorkflowBaseAsync(root: string, run: GitRun,
  options: CaptureWorkflowBaseAsyncOptions = {}): Promise<WorkflowGitBase> {
  if (!run.cwd || !run.branch || !run.base || !run.attemptId) throw new Error('工单执行缺少 Git 工作树信息')
  const {signal, timeoutMs = 60_000, title = '保存父工单工作树快照'} = options
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new GitAsyncError('GIT_FAILED', 'Invalid Git timeout.')
  }
  const deadline = performance.now() + timeoutMs
  // Never inherit a repository/index override when checking identity or writing the immutable ref.
  const cleanEnv: NodeJS.ProcessEnv = {...Object.fromEntries([
    'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE', 'GIT_PREFIX',
    'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_REPLACE_REF_BASE'
  ].map(name => [name, undefined])), GIT_NO_REPLACE_OBJECTS: '1'}
  const execute = async (cwd: string, args: string[], env: GitAsyncOptions['env'] = cleanEnv) => {
    const remaining = Math.ceil(deadline - performance.now())
    if (signal?.aborted) throw new GitAsyncError('GIT_ABORTED', 'Git operation was cancelled.')
    if (remaining <= 0) throw new GitAsyncError('GIT_TIMEOUT', 'Git operation exceeded its time limit.')
    return (await gitAsync(cwd, args, {signal, timeoutMs: remaining, env})).stdout.trimEnd()
  }
  const oid = (value: string) => {
    if (!objectId.test(value)) throw new Error('工单工作树缺少有效 Git 对象')
    return value
  }
  root = await realpath(root)
  const cwd = await realpath(path.resolve(root, run.cwd))
  if (samePath(cwd, root)) throw new Error('工单必须使用当前项目的独立 Git 工作树')
  const [top, commonDir, projectDir, worktreeDir] = await Promise.all([
    execute(cwd, ['rev-parse', '--show-toplevel']),
    execute(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    execute(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    execute(cwd, ['rev-parse', '--absolute-git-dir'])
  ].map(async output => realpath(await output)))
  if (!samePath(cwd, top) || !samePath(commonDir, projectDir) || samePath(commonDir, worktreeDir)) {
    throw new Error('工单必须使用当前项目的独立 Git 工作树')
  }

  const parent = {cwd, attemptId: run.attemptId, branch: run.branch, base: run.base, target: run.target}
  const expectedRef = 'refs/heads/' + parent.branch
  const refAt = () => execute(cwd, ['symbolic-ref', 'HEAD'])
  const headAt = async () => oid(await execute(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']))
  if (await refAt() !== expectedRef) throw new Error('执行工作树已切换分支，请核对后再验收')
  const head = await headAt()
  const assertUnchanged = async () => {
    if (await refAt() !== expectedRef || await headAt() !== head || await refAt() !== expectedRef) {
      throw new Error('工单工作树的分支或 HEAD 已变化，请重新检查')
    }
  }

  const ao = path.join(root, '.ao')
  const indexes = path.join(ao, 'indexes')
  await workflowIndexDirectory(ao)
  await workflowIndexDirectory(indexes)
  const scratch = await mkdtemp(path.join(indexes, 'workflow-'))
  const env = {...cleanEnv, GIT_INDEX_FILE: path.join(scratch, 'index')}
  try {
    await assertUnchanged()
    const baseTree = oid(await execute(cwd, ['rev-parse', '--verify', '--end-of-options', parent.base + '^{tree}']))
    await execute(cwd, ['read-tree', head], env)
    await execute(cwd, ['add', '-A', '--', '.'], env)
    const tree = oid(await execute(cwd, ['write-tree'], env))
    const stat = await execute(cwd, ['diff', '--stat', baseTree, tree, '--'])
    await assertUnchanged()
    const commit = oid(await execute(cwd, [
      '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost', '-c', 'commit.gpgsign=false',
      'commit-tree', tree, '-p', head, '-m', title
    ]))
    const ref = workflowRef(parent) + '/snapshots/' + commit
    await assertUnchanged()
    try {
      await execute(cwd, ['update-ref', '--no-deref', ref, commit, '0'.repeat(commit.length)])
    } catch (error) {
      // The same snapshot can be captured twice within a Git timestamp tick. Accept only
      // the existing exact direct ref; never repair or overwrite it.
      if (!(error instanceof GitAsyncError) || error.code !== 'GIT_FAILED' ||
          await execute(cwd, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]) !== ref + ' ' + commit) {
        throw error
      }
    }
    await assertUnchanged()
    return {
      snapshot: {...parent, head, tree, revision: head + '/' + tree, stat, commit, ref},
      inherited: {start: commit, base: commit}
    }
  } finally {
    await rm(scratch, {recursive: true, force: true, maxRetries: 8, retryDelay: 40})
  }
}

function mergeTree(root: string, base: string, parent: string, child: string) {
  try {
    return git(root, ['merge-tree', '--write-tree', '--merge-base=' + base, '--no-messages', parent, child])
  } catch (error) {
    throw new Error('父工单与辅助工单的改动无法合并（可能存在冲突）：' + (error as Error).message, {cause: error})
  }
}

function integrationResult(root: string, plan: string, base: string, expectedRevision: string): WorkflowGitIntegration {
  const commit = git(root, ['rev-parse', plan + '^2'])
  const head = git(root, ['rev-parse', commit + '^'])
  const tree = treeOf(root, commit)
  if (head + '/' + tree !== expectedRevision) throw new Error('辅助工单的验收版本已变化，请核对原验收版本')
  return {commit, merged: plan, changed: tree !== treeOf(root, base)}
}

function publish(root: string, pendingRef: string, acceptedRef: string, plan: string) {
  const result = spawnSync('git', ['update-ref', '--stdin'], {
    cwd: root, windowsHide: true, encoding: 'utf8',
    input: `create ${acceptedRef} ${plan}\ndelete ${pendingRef} ${plan}\n`
  })
  if (result.error || result.status !== 0) {
    throw new Error('无法写入辅助工单验收记录：' + (result.stderr || result.error?.message || '').trim())
  }
}

export function integrateWorkflowChild(
  root: string, parentRun: GitRun, childRun: GitRun, expectedRevision: string, title: string
): WorkflowGitIntegration {
  root = realpathSync(root)
  const parent = worktreeRun(root, parentRun)
  const child = worktreeRun(root, childRun)
  const scope = workflowRef(parent)
  if (parent.cwd === child.cwd || parent.branch === child.branch) throw new Error('父工单与辅助工单必须使用不同的工作树')
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(child.base) ||
      readRef(root, scope + '/snapshots/' + child.base) !== child.base) {
    throw new Error('辅助工单底版不是此父工单发起时的快照')
  }

  const childKey = key(child.attemptId, child.branch, child.base)
  const acceptedRef = scope + '/accepted/' + childKey
  const pendingRef = scope + '/pending'
  const accepted = readRef(root, acceptedRef)
  if (accepted) return integrationResult(root, accepted, child.base, expectedRevision)
  const release = claimParentWriter(root, parent)
  try {
    const completed = readRef(root, acceptedRef)
    if (completed) return integrationResult(root, completed, child.base, expectedRevision)
    return applyWorkflowChild(root, parent, child, expectedRevision, title, pendingRef, acceptedRef, childKey)
  } finally {
    release()
  }
}

function applyWorkflowChild(
  root: string, parent: GitRun, child: GitRun, expectedRevision: string, title: string,
  pendingRef: string, acceptedRef: string, childKey: string
) {
  return withIndex(root, (index, patch) => {
    const pending = readRef(root, pendingRef)
    const current = inspect(root, parent, index)
    const before = commitTree(root, current.tree, '保存验收前父工单工作树', current.head)
    let childCommit: string
    let mergedTree: string
    if (pending) {
      if (git(root, ['show', '-s', '--format=%s', pending]) !== childKey) {
        throw new Error('父工单有另一项未完成的辅助验收，请先恢复该验收')
      }
      childCommit = integrationResult(root, pending, child.base, expectedRevision).commit
      const plannedTree = treeOf(root, pending)
      const prior = git(root, ['rev-parse', pending + '^1'])
      // Recovery recognizes the worktree on either side of the write. If the user made
      // more changes, reconcile them against the saved pre-write tree.
      mergedTree = current.tree === plannedTree || current.tree === treeOf(root, prior)
        ? plannedTree
        : mergeTree(root, prior, before, pending)
    } else {
      const checked = withIndex(root, childIndex => inspect(root, child, childIndex))
      if (expectedRevision !== checked.revision) throw new Error('辅助工单的改动或提交已变化，请重新查看差异')
      try {
        git(root, ['merge-base', '--is-ancestor', child.base, checked.head])
      } catch (error) {
        throw new Error('辅助工单的当前提交已脱离发起时的底版', {cause: error})
      }
      childCommit = commitTree(root, checked.tree, title, checked.head)
      mergedTree = checked.tree === treeOf(root, child.base) ? current.tree : mergeTree(root, child.base, before, childCommit)
    }

    const env = {...process.env, GIT_INDEX_FILE: path.join(root, '.ao', 'indexes', index)}
    const apply = ['apply', '--index', '--whitespace=nowarn']
    if (current.tree !== mergedTree) {
      git(root, [
        'diff', '--binary', '--full-index', '--find-renames', '--no-color', '--no-ext-diff', '--no-textconv',
        '--src-prefix=a/', '--dst-prefix=b/', '--output=' + patch, current.tree, mergedTree
      ])
      // The private index contains the actual files being merged. apply checks for collisions
      // with files outside it (including ignored files) before writing to the parent worktree.
      git(parent.cwd, [...apply, '--check', patch], env)
    }
    const plan = pending && mergedTree === treeOf(root, pending)
      ? pending
      : commitTree(root, mergedTree, childKey, before, childCommit)
    // Pin both inputs and the intended tree before publishing any files.
    if (plan !== pending) git(root, ['update-ref', pendingRef, plan, pending])
    assertHead(parent, current.head)
    if (current.tree !== mergedTree) git(parent.cwd, [...apply, patch], env)
    const after = inspect(root, parent, index)
    if (after.head !== current.head || after.tree !== mergedTree) {
      throw new Error('父工作树与验收计划不一致，验收记录待恢复，请检查工作树')
    }
    publish(root, pendingRef, acceptedRef, plan)
    return integrationResult(root, plan, child.base, expectedRevision)
  })
}
