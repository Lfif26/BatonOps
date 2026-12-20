import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { git, review, type GitRun } from './git.ts'

export interface IntegrateReviewedOptions {
  /** 质量/Git 角色验收时绑定的目标分支 head；变化后不再合并。 */
  expectedTarget?: string
  /** 派生工单的不可变起点；只合并它到已审树的增量。 */
  forkBase?: string
}

export interface ReviewedIntegration {
  /** 绑定已审 tree 与 head 的源提交，可作为执行记录中的交付提交。 */
  commit: string
  /** 合并后的项目 head；零增量时保持原目标 head。 */
  merged: string
  /** 本次交付是否实际改变了目标树。 */
  changed: boolean
}

type CheckedWorktree = ReturnType<typeof review>

const pendingRef = 'refs/ao/delivery/pending'

function real(value: string) {
  return realpathSync(path.resolve(value))
}

function commitOf(root: string, value: string, label: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label + '不是有效的提交')
  try {
    return git(root, ['rev-parse', '--verify', value.trim() + '^{commit}'])
  } catch (error) {
    throw new Error(label + '不是有效的提交：' + (error as Error).message, {cause: error})
  }
}

function treeOf(root: string, commit: string) {
  return git(root, ['rev-parse', '--verify', commit + '^{tree}'])
}

function ancestor(root: string, base: string, head: string) {
  try {
    git(root, ['merge-base', '--is-ancestor', base, head])
    return true
  } catch {
    return false
  }
}

function commitTree(root: string, tree: string, title: string, ...parents: string[]) {
  return git(root, [
    '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost', '-c', 'commit.gpgsign=false',
    'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', title
  ])
}

function worktreeOf(root: string, run: GitRun) {
  if (!run || typeof run.cwd !== 'string' || !run.cwd ||
      typeof run.branch !== 'string' || !run.branch ||
      typeof run.target !== 'string' || !run.target ||
      typeof run.base !== 'string' || !run.base ||
      typeof run.attemptId !== 'string' || !run.attemptId) {
    throw new Error('工单执行缺少 Git 工作树信息')
  }
  let cwd: string, project: string
  try {
    cwd = real(run.cwd)
    project = real(root)
  } catch (error) {
    throw new Error('工单工作树或项目目录不存在', {cause: error})
  }
  if (cwd === project) throw new Error('工单必须使用当前项目的独立 Git 工作树')
  let top: string, common: string, projectCommon: string
  try {
    top = real(git(cwd, ['rev-parse', '--show-toplevel']))
    common = real(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
    projectCommon = real(git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  } catch (error) {
    throw new Error('工单必须使用当前项目的独立 Git 工作树', {cause: error})
  }
  if (top !== cwd || common !== projectCommon) throw new Error('工单必须使用当前项目的独立 Git 工作树')
  if (git(cwd, ['symbolic-ref', '--short', 'HEAD']) !== run.branch) {
    throw new Error('工单工作树的分支或 HEAD 已变化，请重新检查')
  }
  return {project, run: {...run, cwd}}
}

function targetBranch(project: string, run: GitRun) {
  if (git(project, ['symbolic-ref', '--short', 'HEAD']) !== run.target) {
    throw new Error('项目当前分支已改变，请切回 ' + run.target)
  }
}

function targetHead(project: string, expected: string | undefined, moved: string) {
  const head = git(project, ['rev-parse', 'HEAD'])
  if (expected && head !== expected) throw new Error(moved)
  return head
}

function targetClean(project: string) {
  // 未跟踪文件不会被普通合并且应当保留；只拦截会与索引、目标树混用的已跟踪改动。
  if (git(project, ['status', '--porcelain', '--untracked-files=no'])) {
    throw new Error('项目主工作树有未提交的已跟踪改动，请先保存，再合并')
  }
}

function inspect(project: string, run: GitRun): CheckedWorktree {
  const checked = review(project, run)
  if (git(run.cwd, ['rev-parse', 'HEAD']) !== checked.head) {
    throw new Error('工单工作树的分支或 HEAD 已变化，请重新检查')
  }
  return checked
}

function conflictText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function preflight(project: string, base: string | undefined, target: string, source: string) {
  let merged: string
  try {
    // 普通交付必须让 Git 自己找出真实的 merge-base。工单底版只说明工作树
    // 从哪里派生；如果目标曾接收并撤回同一个源提交，把底版硬编码成
    // merge-base 会把已撤回的内容重新合并回来。派生交付的 forkBase 则
    // 是父工单交下来的显式不可变起点，仍需固定为 merge-base。
    merged = git(project, [
      'merge-tree', '--write-tree',
      ...(base === undefined ? [] : ['--merge-base=' + base]),
      target, source
    ])
  } catch (error) {
    throw new Error('预检发现目标分支与已审交付冲突，未合并：' + conflictText(error), {cause: error})
  }
  const tree = merged.split(/\s+/)[0]
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(tree)) {
    throw new Error('预检没有返回有效的合并树，未合并')
  }
  return tree
}

function publishSource(project: string, run: GitRun, checked: CheckedWorktree, commit: string) {
  if (commit === checked.head) return
  const currentRef = 'refs/heads/' + run.branch
  const index = git(run.cwd, ['rev-parse','--path-format=absolute','--git-path','index'])
  const lockedIndex = index + '.lock'
  const env = {...process.env, GIT_INDEX_FILE: lockedIndex}
  const release = holdHead(run.cwd, {...run, target:run.branch}, checked.head)
  let ownsIndex = false
  try {
    const descriptor = openSync(lockedIndex, 'wx')
    ownsIndex = true
    try {
      // 其他 Git 进程在取得锁前完成的暂存也必须进入核对。
      writeFileSync(descriptor, readFileSync(index))
    } finally {
      closeSync(descriptor)
    }
    // Git 的双树合并保留已有暂存项。先在锁文件检查合并结果，再发布分支与索引。
    try {
      git(run.cwd, ['read-tree','-i','-m',checked.head,commit], env)
    } catch (error) {
      throw new Error('工单有与已审版本不一致的暂存内容，请先核对索引', {cause:error})
    }
    if (git(run.cwd, ['write-tree'], env) !== checked.tree) {
      throw new Error('工单有已审版本之外的暂存内容，请先核对索引')
    }
    git(project, ['update-ref', currentRef, commit, checked.head])
    try {
      renameSync(lockedIndex,index)
      ownsIndex = false
    } catch (error) {
      git(project, ['update-ref',currentRef,checked.head,commit])
      throw error
    }
  } finally {
    try { if (ownsIndex) rmSync(lockedIndex, {force:true}) }
    finally { release() }
  }
}

function headLockPath(project: string) {
  return git(project, ['rev-parse', '--path-format=absolute', '--git-path', 'HEAD.lock'])
}

function requireIdleGit(gitDirectory: string) {
  const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']
  const ongoing = operations.find(marker => existsSync(path.join(gitDirectory, marker)))
  if (ongoing) throw new Error('目标工作树有未完成的 Git 操作 '+ongoing+'，请在原工作树完成或中止该操作后再集成')
}

/**
 * 用 Git 自己识别的 HEAD.lock 固定目标工作树当前分支的符号引用。
 * 持锁期间 checkout/switch 无法换分支；目标 ref 则从源工作树按确切
 * refs/heads/<target> 做 CAS，避免“同 SHA 切支后快进写进另一分支”。
 */
function holdHead(project: string, run: GitRun, expected: string | readonly string[]) {
  const allowed = new Set(typeof expected === 'string' ? [expected] : expected)
  const lock = headLockPath(project)
  // 保守独占锁：不识别、不回收未知 HEAD.lock，只删除内容仍等于本次 token 的文件。
  const token = process.pid + '/' + Date.now() + '/' + Math.random().toString(36).slice(2)
  try {
    writeFileSync(lock, token, {flag: 'wx'})
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('项目工作树的 HEAD.lock 已存在；可能有 Git 操作正在进行，' +
        '或上次发布中断。请确认后手动删除：' + lock)
    }
    throw new Error('无法锁定项目工作树的 HEAD：' + conflictText(error), {cause: error})
  }
  try {
    requireIdleGit(path.dirname(lock))
    if (git(project, ['symbolic-ref', '--short', 'HEAD']) !== run.target) {
      throw new Error('项目当前分支已改变，请切回 ' + run.target)
    }
    const head = git(project, ['rev-parse', 'HEAD'])
    if (!allowed.has(head)) {
      throw new Error('目标分支在验收过程中已变化，请重新复核')
    }
    if (readRef(project, 'refs/heads/' + run.target) !== head) {
      throw new Error('目标分支引用与 HEAD 不一致，请重新检查目标分支')
    }
  } catch (error) {
    if (readFileSync(lock, 'utf8').trim() === token) rmSync(lock, {force: true})
    throw error
  }
  let released = false
  return () => {
    if (released) return
    released = true
    let current = ''
    try {
      current = readFileSync(lock, 'utf8').trim()
    } catch {}
    if (current === token) rmSync(lock, {force: true})
  }
}

interface PublishPatch {
  file: string
  cleanup: () => void
}

function publishPatch(project: string, fromTree: string, toTree: string): PublishPatch {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-delivery-'))
  const file = path.join(dir, 'publish.patch')
  try {
    git(project, [
      'diff', '--binary', '--full-index', '--find-renames', '--no-color', '--no-ext-diff', '--no-textconv',
      '--src-prefix=a/', '--dst-prefix=b/', '--output=' + file, fromTree, toTree
    ])
  } catch (error) {
    rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
    throw new Error('无法生成目标工作树更新，未合并：' + conflictText(error), {cause: error})
  }
  return {
    file,
    cleanup: () => rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
  }
}

function checkPatch(project: string, file: string) {
  try {
    // --index 会同时核对索引与工作树；未跟踪或被忽略的同名文件不会被覆盖。
    git(project, ['apply', '--check', '--index', '--whitespace=nowarn', file])
  } catch (error) {
    throw new Error('目标工作树有未跟踪文件或本地改动会阻止合并，未合并：' +
      conflictText(error), {cause: error})
  }
}

function readRef(root: string, ref: string) {
  return git(root, ['for-each-ref', '--format=%(objectname)', ref])
}

function worktreeMatches(project: string, tree: string) {
  try {
    git(project, ['diff', '--quiet', tree, '--'])
    return true
  } catch {
    return false
  }
}

interface PendingReceipt {
  version: 1
  target: string
  targetRef: string
  attemptId: string
  sourceBranch: string
  sourceRef: string
  sourceBase: string
  forkBase: string | null
  expectedTarget: string
  /** 初次验收是否显式指定了 expectedTarget；隐式目标只按回执的旧/新目标恢复。 */
  expectedTargetExplicit: boolean
  expectedRevision: string
  sourceHead: string
  sourceTree: string
  sourceCommit: string
  oldTarget: string
  oldTree: string
  newTarget: string
  newTree: string
}

interface PendingRequest {
  checked: CheckedWorktree
  base: string
  forkBase: string | undefined
  expectedRevision: string
  expectedTarget: string | undefined
}

type PendingRecovery = {completed: false} | {completed: true, commit: string, merged: string}

const receiptFields = [
  'target', 'targetRef', 'attemptId', 'sourceBranch', 'sourceRef', 'sourceBase',
  'expectedTarget', 'expectedRevision', 'sourceHead', 'sourceTree', 'sourceCommit',
  'oldTarget', 'oldTree', 'newTarget', 'newTree'
] as const

function clearPending(project: string, receipt: string) {
  try {
    // 只删除仍指向本次回执的引用；其他工单或已被替换的回执保持原样。
    git(project, ['update-ref', '-d', pendingRef, receipt])
  } catch (error) {
    throw new Error('无法清除交付回执，请保留现场并检查 ' + pendingRef + '：' +
      conflictText(error), {cause: error})
  }
}

function readPending(project: string): {id: string, receipt: PendingReceipt} | null {
  const id = readRef(project, pendingRef)
  if (!id) return null
  let message: string
  try {
    const raw = git(project, ['cat-file', '-p', id])
    const split = raw.indexOf('\n\n')
    if (split < 0) throw new Error('回执提交没有消息')
    message = raw.slice(split + 2).trim()
  } catch (error) {
    throw new Error('存在未完成的交付回执，但无法读取：' + conflictText(error), {cause: error})
  }
  let parsed: Partial<PendingReceipt>
  try {
    parsed = JSON.parse(message) as Partial<PendingReceipt>
  } catch (error) {
    throw new Error('存在未完成的交付回执，但内容无法识别：' + conflictText(error), {cause: error})
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
    throw new Error('存在未完成的交付回执，但版本无法识别；请保留现场并检查 ' + pendingRef)
  }
  for (const field of receiptFields) {
    if (typeof parsed[field] !== 'string' || !parsed[field]) {
      throw new Error('存在未完成的交付回执，但字段不完整；请保留现场并检查 ' + pendingRef)
    }
  }
  if (parsed.forkBase !== null && (typeof parsed.forkBase !== 'string' || !parsed.forkBase)) {
    throw new Error('存在未完成的交付回执，但派生起点字段无效；请保留现场并检查 ' + pendingRef)
  }
  if (typeof parsed.expectedTargetExplicit !== 'boolean') {
    throw new Error('存在未完成的交付回执，但目标验收方式无法识别；请保留现场并检查 ' + pendingRef)
  }
  return {id, receipt: parsed as PendingReceipt}
}

/** 回执内的提交与树必须是完整、可达且相互对应的版本。 */
function verifyPending(project: string, pending: {id: string, receipt: PendingReceipt}) {
  const receipt = pending.receipt
  const invalid = (detail: string, cause?: unknown) => new Error(
    '存在未完成的交付回执，但无法核实' + detail + '；请保留现场并检查 ' + pendingRef, {cause})
  let oldTarget: string, newTarget: string, sourceHead: string, sourceCommit: string
  try {
    oldTarget = commitOf(project, receipt.oldTarget, '回执旧目标')
    newTarget = commitOf(project, receipt.newTarget, '回执新目标')
    sourceHead = commitOf(project, receipt.sourceHead, '回执源起点')
    sourceCommit = commitOf(project, receipt.sourceCommit, '回执源提交')
  } catch (error) {
    throw invalid('其提交', error)
  }
  if (oldTarget !== receipt.oldTarget || newTarget !== receipt.newTarget ||
      sourceHead !== receipt.sourceHead || sourceCommit !== receipt.sourceCommit) {
    throw invalid('其完整提交版本')
  }
  try {
    if (treeOf(project, oldTarget) !== receipt.oldTree ||
        treeOf(project, newTarget) !== receipt.newTree ||
        treeOf(project, sourceCommit) !== receipt.sourceTree) {
      throw new Error('树不同')
    }
    if (git(project, ['rev-parse', newTarget + '^1']) !== oldTarget) {
      throw new Error('计划父提交不同')
    }
    if (sourceCommit !== sourceHead &&
        git(project, ['rev-parse', sourceCommit + '^1']) !== sourceHead) {
      throw new Error('源提交父提交不同')
    }
    if (git(project, ['rev-parse', pending.id + '^1']) !== oldTarget ||
        git(project, ['rev-parse', pending.id + '^2']) !== newTarget) {
      throw new Error('回执父提交不同')
    }
  } catch (error) {
    throw invalid('其版本关系', error)
  }
  if (receipt.targetRef !== 'refs/heads/' + receipt.target ||
      receipt.sourceRef !== 'refs/heads/' + receipt.sourceBranch) {
    throw invalid('其引用')
  }
  if (receipt.expectedTarget !== receipt.oldTarget) {
    throw invalid('其目标验收绑定')
  }
}

/**
 * 只有当前工单、目标分支、底版、已审内容与期望版本都和回执一致时，
 * 才允许继续恢复。初次显式绑定过 expectedTarget 的请求，重试不能省略；
 * 初次未提供（如普通人工验收的四参调用）时，四参重试可按回执的旧/新
 * 目标恢复。检查和清理都在目标 HEAD 锁内完成。
 */
function verifyPendingRequest(
  source: GitRun, pending: {id: string, receipt: PendingReceipt}, request: PendingRequest
) {
  const receipt = pending.receipt
  const mismatch = (reason: string) => {
    throw new Error('存在未完成的交付回执，但当前请求与回执不一致（' + reason + '）；' +
      '未改动目标索引和工作树，请按回执核对 ' + pendingRef)
  }
  if (receipt.target !== source.target || receipt.targetRef !== 'refs/heads/' + source.target) {
    mismatch('目标分支')
  }
  if (receipt.attemptId !== source.attemptId) mismatch('工单')
  if (receipt.sourceBranch !== source.branch || receipt.sourceRef !== 'refs/heads/' + source.branch) {
    mismatch('工单分支')
  }
  if (receipt.sourceBase !== request.base) mismatch('工单底版')
  if (receipt.forkBase !== (request.forkBase ?? null)) mismatch('派生起点')
  if (receipt.expectedTargetExplicit) {
    // 初次验收显式绑定过目标版本，重试省略或换成别的版本都必须拒绝。
    if (request.expectedTarget === undefined) mismatch('初次验收指定了目标版本，重试不能省略')
    if (request.expectedTarget !== receipt.oldTarget) mismatch('目标验收版本')
  } else if (request.expectedTarget !== undefined && request.expectedTarget !== receipt.oldTarget) {
    // 初次验收没有显式目标；重试主动补充时必须补充同一个旧目标。
    mismatch('目标验收版本')
  }
  if (request.checked.head !== receipt.sourceHead && request.checked.head !== receipt.sourceCommit) {
    mismatch('源提交')
  }
  if (request.checked.tree !== receipt.sourceTree) mismatch('已审内容')
  const revisions = [
    receipt.expectedRevision,
    receipt.sourceHead + '/' + receipt.sourceTree,
    receipt.sourceCommit + '/' + receipt.sourceTree
  ]
  if (!revisions.includes(request.expectedRevision)) mismatch('已审阅版本')
}

/**
 * CAS 与工作树更新之间的回执。只有目标 ref、索引和工作树都能对应到回执
 * 的旧树或新树时才继续；出现额外改动时保留现场并停下。旧目标状态下的
 * 撤销也必须先持有发布锁，避免清掉另一笔正在使用的回执。
 */
function recoverPending(
  project: string, source: GitRun, request: PendingRequest
): PendingRecovery | null {
  const pending = readPending(project)
  if (!pending) return null
  verifyPending(project, pending)
  verifyPendingRequest(source, pending, request)

  const release = holdHead(project, source, [pending.receipt.oldTarget, pending.receipt.newTarget])
  try {
    // 持锁后重新读取并复核，防止检查与恢复之间回执被替换或清除。
    const current = readPending(project)
    if (!current || current.id !== pending.id) {
      throw new Error('交付回执在核对过程中已变化，未改动目标；请重新检查 ' + pendingRef)
    }
    verifyPending(project, current)
    const fresh = inspect(project, source)
    if (fresh.revision !== request.checked.revision) {
      throw new Error('验收过程中工作树发生变化，未改动目标；请重新检查')
    }
    verifyPendingRequest(source, current, {...request, checked: fresh})

    const receipt = current.receipt
    if (git(project, ['symbolic-ref', '--short', 'HEAD']) !== source.target) {
      throw new Error('项目当前分支已改变，请切回 ' + source.target)
    }
    const target = git(project, ['rev-parse', 'HEAD'])
    if (readRef(project, 'refs/heads/' + source.target) !== target) {
      throw new Error('目标分支引用与 HEAD 不一致，请重新检查目标分支')
    }
    const index = git(project, ['write-tree'])

    if (target === receipt.newTarget) {
      if (index === receipt.newTree && worktreeMatches(project, receipt.newTree)) {
        clearPending(project, current.id)
        return {completed: true, commit: receipt.sourceCommit, merged: receipt.newTarget}
      }
      if (index === receipt.oldTree && worktreeMatches(project, receipt.oldTree)) {
        const patch = publishPatch(project, receipt.oldTree, receipt.newTree)
        try {
          checkPatch(project, patch.file)
          git(project, ['apply', '--index', '--whitespace=nowarn', patch.file])
        } finally {
          patch.cleanup()
        }
        if (git(project, ['write-tree']) !== receipt.newTree ||
            !worktreeMatches(project, receipt.newTree)) {
          throw new Error('回执恢复后工作树仍不一致，请保留现场并检查 ' + pendingRef)
        }
        clearPending(project, current.id)
        return {completed: true, commit: receipt.sourceCommit, merged: receipt.newTarget}
      }
      throw new Error('存在未完成的交付回执；目标提交已写入但索引或工作树与回执的旧/新树不一致，' +
        '未自动覆盖。请保留现场并检查 ' + pendingRef)
    }
    if (target === receipt.oldTarget) {
      if (index === receipt.oldTree && worktreeMatches(project, receipt.oldTree)) {
        clearPending(project, current.id)
        return {completed: false}
      }
      throw new Error('存在未完成的交付回执；目标仍是旧提交但索引或工作树有额外改动，' +
        '未自动覆盖。请保留现场并检查 ' + pendingRef)
    }
    throw new Error('存在未完成的交付回执；目标分支已移动到回执之外，' +
      '未自动覆盖。请保留现场并检查 ' + pendingRef)
  } finally {
    release()
  }
}

function updateTargetRef(source: GitRun, ref: string, next: string, previous: string, message: string) {
  try {
    // 从另一个工作树写入目标 ref，避免目标工作树自身 HEAD 与目标 ref
    // 在同一 update-ref 事务里被 Git 视为同一把锁。
    git(source.cwd, ['update-ref', ref, next, previous])
  } catch (error) {
    throw new Error(message + '：' + conflictText(error), {cause: error})
  }
}

/**
 * 回执本身是提交：旧目标、新目标与源提交都是它的父提交，因此强制中断
 * 后即使目标 ref 尚未写入，计划提交也不会因为只存在于 JSON 字符串里而
 * 被回收。引用创建使用“旧值为空”的 CAS，绝不覆盖另一笔回执。
 */
function writePending(project: string, receipt: PendingReceipt) {
  const parents = [receipt.oldTarget, receipt.newTarget]
  if (receipt.sourceCommit !== receipt.oldTarget && receipt.sourceCommit !== receipt.newTarget) {
    parents.push(receipt.sourceCommit)
  }
  if (treeOf(project, receipt.newTarget) !== receipt.newTree ||
      git(project, ['rev-parse', receipt.newTarget + '^1']) !== receipt.oldTarget) {
    throw new Error('交付回执与预检计划不一致，未合并')
  }
  const id = commitTree(project, receipt.newTree, JSON.stringify(receipt), ...parents)
  try {
    git(project, ['update-ref', pendingRef, id, ''])
  } catch (error) {
    throw new Error('无法记录交付回执，未合并：' + conflictText(error), {cause: error})
  }
  return id
}

function publishTarget(
  project: string, source: GitRun, receipt: PendingReceipt, patch: PublishPatch
) {
  const ref = 'refs/heads/' + source.target
  const release = holdHead(project, source, receipt.oldTarget)
  let receiptId: string | undefined
  let published = false
  let applied = false
  let done = false
  try {
    if (readPending(project)) {
      throw new Error('存在未完成的交付回执，请先按回执核对目标工作树')
    }
    receiptId = writePending(project, receipt)
    updateTargetRef(source, ref, receipt.newTarget, receipt.oldTarget,
      '目标分支在验收过程中已变化，请重新复核')
    published = true
    try {
      git(project, ['apply', '--index', '--whitespace=nowarn', patch.file])
      applied = true
    } catch (error) {
      throw new Error('目标工作树无法安全更新，未合并：' + conflictText(error), {cause: error})
    }
    if (git(project, ['status', '--porcelain', '--untracked-files=no'])) {
      throw new Error('目标工作树与合并树不一致，已停止发布')
    }
    const merged = git(project, ['rev-parse', 'HEAD'])
    if (merged !== receipt.newTarget || treeOf(project, merged) !== receipt.newTree) {
      throw new Error('发布结果与预检不一致，请检查目标分支后重新复核')
    }
    if (git(project, ['symbolic-ref', '--short', 'HEAD']) !== source.target) {
      throw new Error('项目当前分支在发布过程中已变化')
    }
    done = true
    clearPending(project, receiptId)
    return merged
  } catch (error) {
    if (done) {
      throw new Error(conflictText(error) +
        '；目标已发布但回执未能清除，请按同一请求重试以完成清理', {cause: error})
    }
    if (published) {
      let reverted = !applied
      if (applied) {
        try {
          git(project, ['apply', '-R', '--index', '--whitespace=nowarn', patch.file])
          reverted = true
        } catch {}
      }
      if (reverted) {
        try {
          updateTargetRef(source, ref, receipt.oldTarget, receipt.newTarget,
            '目标分支发布失败且无法回退')
        } catch (rollback) {
          throw new Error(conflictText(error) + '；且无法回退目标分支：' +
            conflictText(rollback), {cause: error})
        }
        if (receiptId) {
          try {
            clearPending(project, receiptId)
          } catch (clearError) {
            throw new Error(conflictText(error) + '；且无法清除交付回执：' +
              conflictText(clearError), {cause: error})
          }
        }
      } else {
        throw new Error(conflictText(error) +
          '；目标提交已发布但工作树未能恢复，请保留现场并检查目标分支', {cause: error})
      }
    } else if (receiptId) {
      // CAS 没有发生，目标与工作树仍是旧版本；回执按确切对象撤销。
      try {
        clearPending(project, receiptId)
      } catch (clearError) {
        throw new Error(conflictText(error) + '；且无法清除交付回执：' +
          conflictText(clearError), {cause: error})
      }
    }
    throw error
  } finally {
    release()
  }
}

/**
 * 只集成已复核过的不可变 HEAD/tree。
 *
 * 普通工作树会先把已复核内容写成源分支上的确定性提交；派生工作树使用
 * forkBase 作为三方合并的固定起点，因此继承自父工单但未交付的内容不会
 * 进入目标分支。目标分支、已跟踪的未提交改动、预检冲突或目标前移都会
 * 在写入目标之前停止。
 */
export function integrateReviewed(
  root: string, run: GitRun, expectedRevision: string, title: string,
  options: IntegrateReviewedOptions = {}
): ReviewedIntegration {
  if (typeof expectedRevision !== 'string' || !expectedRevision.trim()) {
    throw new Error('需要填写已审阅的差异版本')
  }
  const {project, run: source} = worktreeOf(root, run)
  targetBranch(project, source)
  const expectedTarget = options.expectedTarget === undefined
    ? undefined
    : commitOf(project, options.expectedTarget, '目标分支验收版本')
  const expectedTargetExplicit = options.expectedTarget !== undefined
  const base = commitOf(project, source.base, '工单底版')
  const forkBase = options.forkBase === undefined ? undefined : commitOf(project, options.forkBase, '派生起点')

  let checked = inspect(project, source)
  if (forkBase) {
    if (!ancestor(project, forkBase, checked.head)) {
      throw new Error('派生起点不是当前交付的祖先，请重新派生')
    }
  } else if (!ancestor(project, base, checked.head)) {
    throw new Error('工单底版不是当前交付的祖先，请重新检查执行工作树')
  }

  // 恢复会写目标索引和工作树，必须先用本次请求核对回执身份、源版本与
  // CAS 旧/新目标；不匹配的过期或他工单请求不得在这里做任何清理。
  const recovery = recoverPending(project, source, {
    checked, base, forkBase, expectedRevision, expectedTarget
  })
  if (recovery?.completed) {
    return {commit: recovery.commit, merged: recovery.merged, changed: true}
  }
  const acceptedRevision = recovery ? checked.revision : expectedRevision
  if (!recovery && checked.revision !== expectedRevision) {
    throw new Error('改动或提交已变化，请重新查看差异')
  }

  requireIdleGit(path.dirname(headLockPath(project)))
  const originalTarget = targetHead(project, expectedTarget, '目标分支已前移，需要 Git 角色重新复核')
  targetClean(project)
  if (!forkBase && !ancestor(project, base, originalTarget)) {
    throw new Error('目标分支已偏离工单底版，请重新检查目标分支')
  }

  const targetTree = treeOf(project, originalTarget)
  let sourceCommit = checked.head
  if (treeOf(project, checked.head) !== checked.tree) {
    sourceCommit = commitTree(project, checked.tree, title, checked.head)
  }
  if (treeOf(project, sourceCommit) !== checked.tree ||
      (sourceCommit !== checked.head && git(project, ['rev-parse', sourceCommit + '^']) !== checked.head)) {
    throw new Error('无法把已审树绑定到已审 HEAD，请重新检查执行工作树')
  }

  const mergeBase = forkBase
  const mergedTree = preflight(project, mergeBase, originalTarget, sourceCommit)

  // 预检期间任何一边变化都不能再沿用刚才确认的目标；源分支也只在复核
  // 版本仍一致时才回写，避免把新出现的未审改动当作已审内容。
  checked = inspect(project, source)
  targetBranch(project, source)
  if (targetHead(project, expectedTarget, '目标分支在验收过程中已变化，请重新复核') !== originalTarget) {
    throw new Error('目标分支在验收过程中已变化，请重新复核')
  }
  if (checked.revision !== acceptedRevision) {
    throw new Error('验收过程中工作树发生变化，请重新检查')
  }
  if (sourceCommit === checked.head) {
    if (treeOf(project, checked.head) !== checked.tree) {
      throw new Error('无法把已审树绑定到已审 HEAD，请重新检查执行工作树')
    }
  } else if (treeOf(project, sourceCommit) !== checked.tree ||
             git(project, ['rev-parse', sourceCommit + '^']) !== checked.head) {
    throw new Error('无法把已审树绑定到已审 HEAD，请重新检查执行工作树')
  }
  publishSource(project, source, checked, sourceCommit)
  // 回写后源工作树应与已审提交一致；若回写期间又出现改动，不再带入目标。
  // 未产生新提交时本来就只以工作树内容核对，保留既有的仅索引状态约定。
  if (sourceCommit !== checked.head &&
      git(source.cwd, ['status', '--porcelain', '--untracked-files=no'])) {
    throw new Error('验收过程中工作树发生变化，请重新检查')
  }

  if (mergedTree === targetTree) {
    targetBranch(project, source)
    if (targetHead(project, expectedTarget, '目标分支在验收过程中已变化，请重新复核') !== originalTarget) {
      throw new Error('目标分支在验收过程中已变化，请重新复核')
    }
    targetClean(project)
    return {commit: sourceCommit, merged: originalTarget, changed: false}
  }

  targetClean(project)
  targetBranch(project, source)
  if (targetHead(project, expectedTarget, '目标分支在验收过程中已变化，请重新复核') !== originalTarget) {
    throw new Error('目标分支在验收过程中已变化，请重新复核')
  }
  // 派生交付不能用 sourceCommit 作为第二父：target 历史一旦能走到
  // sourceCommit，git log/show 就会读到父工单已撤回的继承内容。
  // 只发布以目标 head 为唯一父的投影提交；sourceCommit 留在源分支供审计。
  const plan = forkBase
    ? commitTree(project, mergedTree, title, originalTarget)
    : commitTree(project, mergedTree, title, originalTarget, sourceCommit)
  const patch = publishPatch(project, targetTree, mergedTree)
  const receipt: PendingReceipt = {
    version: 1,
    target: source.target,
    targetRef: 'refs/heads/' + source.target,
    attemptId: source.attemptId,
    sourceBranch: source.branch,
    sourceRef: 'refs/heads/' + source.branch,
    sourceBase: base,
    forkBase: forkBase ?? null,
    expectedTarget: originalTarget,
    expectedTargetExplicit,
    expectedRevision: acceptedRevision,
    sourceHead: checked.head,
    sourceTree: checked.tree,
    sourceCommit,
    oldTarget: originalTarget,
    oldTree: targetTree,
    newTarget: plan,
    newTree: mergedTree
  }
  try {
    checkPatch(project, patch.file)
    const merged = publishTarget(project, source, receipt, patch)
    return {commit: sourceCommit, merged, changed: true}
  } finally {
    patch.cleanup()
  }
}
