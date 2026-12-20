import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkout, git, prepareState, review, type GitRun } from '../src/git.ts'
import { integrateReviewed } from '../src/git-delivery.ts'

const baseline = 'top\nline 2\nline 3\nline 4\nbottom\n'

function project(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-git-delivery-'))
  t.after(async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
        return
      } catch (error) {
        // Windows 上 Git 工作树目录偶尔仍被句柄占用，稍后重试整个临时目录。
        const code = (error as NodeJS.ErrnoException).code
        if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) throw error
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
  })
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'Delivery Test'])
  git(root, ['config', 'user.email', 'delivery-test@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  prepareState(root)
  write(root, '.gitignore', '*.local\n')
  write(root, 'feature.txt', baseline)
  write(root, 'legacy.txt', 'legacy document\n')
  write(root, 'shared.txt', 'shared baseline\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'Project baseline'])
  return root
}

function write(cwd: string, file: string, content: string | Buffer) {
  writeFileSync(path.join(cwd, file), content)
}

function read(cwd: string, file: string) {
  return readFileSync(path.join(cwd, file), 'utf8').replaceAll('\r\n', '\n')
}

function head(cwd: string) {
  return git(cwd, ['rev-parse', 'HEAD'])
}

function isAncestor(cwd: string, base: string, head: string) {
  try {
    git(cwd, ['merge-base', '--is-ancestor', base, head])
    return true
  } catch {
    return false
  }
}

function run(root: string, attemptId: string): GitRun {
  return {...checkout(root, attemptId), attemptId}
}

function snapshot(root: string, source: GitRun, message = '父工单工作树快照') {
  const checked = review(root, source)
  return git(root, ['commit-tree', checked.tree, '-p', checked.head, '-m', message])
}

function fork(root: string, attemptId: string, start: string, base = start): GitRun {
  return {...checkout(root, attemptId, {start, base}), attemptId}
}

const deliveryRef = 'refs/ao/delivery/pending'

function tree(cwd: string, commit: string) {
  return git(cwd, ['rev-parse', '--verify', commit + '^{tree}'])
}

function pendingCommit(root: string) {
  return git(root, ['for-each-ref', '--format=%(objectname)', deliveryRef])
}

function worktreeMatchesTree(root: string, expected: string) {
  try {
    git(root, ['diff', '--quiet', expected, '--'])
    return true
  } catch {
    return false
  }
}

function commitObject(root: string, treeId: string, message: string, parents: string[]) {
  return git(root, [
    '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=ao@localhost', '-c', 'commit.gpgsign=false',
    'commit-tree', treeId, ...parents.flatMap(parent => ['-p', parent]), '-m', message
  ])
}

interface PendingFixture {
  id: string
  oldTarget: string
  oldTree: string
  newTarget: string
  newTree: string
  sourceCommit: string
}

/**
 * 按正式回执格式预置一份中断现场：回执提交、旧/新目标、源起点与源提交
 * 都能被 Git 核实。测试用它复现“发布已开始但尚未完成”的各个阶段。
 */
function seedPending(
  root: string, source: GitRun, checked: {head: string, tree: string},
  options: {explicitTarget?: boolean} = {}
): PendingFixture {
  const expectedTargetExplicit = options.explicitTarget ?? true
  const oldTarget = head(root)
  const oldTree = tree(root, oldTarget)
  const sourceHead = checked.head
  const sourceTree = checked.tree
  const sourceCommit = tree(root, sourceHead) === sourceTree
    ? sourceHead
    : commitObject(root, sourceTree, '[T] 已审交付提交', [sourceHead])
  const newTree = git(root, ['merge-tree', '--write-tree', oldTarget, sourceCommit]).split(/\s+/)[0]
  const newTarget = commitObject(root, newTree, '[T] 待恢复交付', [oldTarget, sourceCommit])
  const receipt = {
    version: 1,
    target: source.target,
    targetRef: 'refs/heads/' + source.target,
    attemptId: source.attemptId,
    sourceBranch: source.branch,
    sourceRef: 'refs/heads/' + source.branch,
    sourceBase: source.base,
    forkBase: null,
    expectedTarget: oldTarget,
    expectedTargetExplicit,
    expectedRevision: sourceHead + '/' + sourceTree,
    sourceHead,
    sourceTree,
    sourceCommit,
    oldTarget,
    oldTree,
    newTarget,
    newTree
  }
  const parents = [oldTarget, newTarget]
  if (sourceCommit !== oldTarget && sourceCommit !== newTarget) parents.push(sourceCommit)
  const id = commitObject(root, newTree, JSON.stringify(receipt), parents)
  git(root, ['update-ref', deliveryRef, id, ''])
  return {id, oldTarget, oldTree, newTarget, newTree, sourceCommit}
}

/**
 * 发布窗口内的真实重入：目标 ref 事务进入 prepared 阶段时，另起一个
 * Node 进程按同一请求再次调用 integrateReviewed。该进程自己把 git 的
 * 子进程输出改写到临时文件，避免受限环境禁止管道时无法执行断言。
 * 回执是否仍存在、重入为何失败都写入 .ao/reentry.json 供测试核对。
 */
const reentryHook = `const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const cp = require('node:child_process')
const {pathToFileURL} = require('node:url')
const record = path.join(process.env.AO_REENTRY_ROOT, '.ao', 'reentry.json')
function fail(error) {
  try { fs.writeFileSync(record, JSON.stringify({fatal: String((error && error.message) || error)})) } catch {}
  process.exit(0)
}
const original = cp.spawnSync
cp.spawnSync = function (file, args, options) {
  if (!Array.isArray(args)) { options = args; args = [] }
  const opts = options ? {...options} : {}
  if ('stdio' in opts) return original(file, args, opts)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-reentry-'))
  const out = path.join(dir, 'out')
  const err = path.join(dir, 'err')
  const of = fs.openSync(out, 'w')
  const ef = fs.openSync(err, 'w')
  let result
  try { result = original(file, args, {...opts, stdio: ['ignore', of, ef]}) }
  finally { fs.closeSync(of); fs.closeSync(ef) }
  const encoding = typeof opts.encoding === 'string' ? opts.encoding : undefined
  result.stdout = fs.readFileSync(out, encoding)
  result.stderr = fs.readFileSync(err, encoding)
  fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
  return result
}
async function main() {
  if (process.argv[2] !== 'prepared') return
  // Git 给 hook 注入了被更新工作树的 GIT_DIR 等变量；重入必须按项目根目录重新发现仓库。
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) {
    delete process.env[key]
  }
  const input = fs.readFileSync(0, 'utf8')
  const touchesTarget = input.split(/\\r?\\n/).some(line => {
    const fields = line.trim().split(/\\s+/)
    return fields.length >= 3 && fields[2] === 'refs/heads/main'
  })
  if (!touchesTarget) return
  const marker = path.join(process.env.AO_REENTRY_ROOT, '.ao', 'reentry.marker')
  if (fs.existsSync(marker)) return
  fs.writeFileSync(marker, '1')
  let error = ''
  try {
    const {integrateReviewed} = await import(pathToFileURL(process.env.AO_REENTRY_MODULE).href)
    const run = JSON.parse(process.env.AO_REENTRY_RUN)
    integrateReviewed(process.env.AO_REENTRY_ROOT, run, process.env.AO_REENTRY_REVISION, '[T] 并发重入')
  } catch (caught) {
    error = (caught && caught.message) || String(caught)
  }
  const pending = cp.spawnSync('git', ['for-each-ref', '--format=%(objectname)', 'refs/ao/delivery/pending'], {
    cwd: process.env.AO_REENTRY_ROOT, encoding: 'utf8'
  })
  const pendingId = pending.stdout.trim()
  let expectedTargetExplicit
  if (pendingId) {
    const raw = cp.spawnSync('git', ['cat-file', '-p', pendingId], {
      cwd: process.env.AO_REENTRY_ROOT, encoding: 'utf8'
    }).stdout
    const split = raw.indexOf('\\n\\n')
    if (split >= 0) {
      try { expectedTargetExplicit = JSON.parse(raw.slice(split + 2).trim()).expectedTargetExplicit } catch {}
    }
  }
  fs.writeFileSync(record, JSON.stringify({error, pending: pendingId, expectedTargetExplicit}))
}
main().then(() => process.exit(0), error => fail(error))
`

test('普通工作树只合并已审 HEAD/tree，并回写源分支', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  const targetBefore = head(root)
  write(source.cwd, 'feature.txt', baseline.replace('top', 'worker version'))
  write(source.cwd, '新文件.txt', 'worker new file\n')
  // 未跟踪文件不会被合并，也不应阻止验收或丢失（沿用现有项目约定）。
  write(root, 'unrelated-local-note.txt', 'user note\n')

  const checked = review(root, source)
  const result = integrateReviewed(root, source, checked.revision, '[T] 普通交付', {
    expectedTarget: targetBefore
  })

  assert.equal(result.changed, true)
  assert.notEqual(result.commit, checked.head)
  assert.equal(head(source.cwd), result.commit)
  assert.equal(git(source.cwd, ['rev-parse', 'HEAD^{tree}']), checked.tree)
  assert.equal(git(root, ['rev-parse', result.commit + '^']), checked.head)
  assert.equal(head(root), result.merged)
  assert.equal(git(root, ['rev-parse', result.merged + '^1']), targetBefore)
  assert.equal(git(root, ['rev-parse', result.merged + '^2']), result.commit)
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'worker version'))
  assert.equal(read(root, '新文件.txt'), 'worker new file\n')
  assert.equal(read(root, 'unrelated-local-note.txt'), 'user note\n')
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')
  assert.equal(git(source.cwd, ['status', '--porcelain', '--untracked-files=no']), '')
})

test('普通零增量不改变目标分支和源分支', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  const targetBefore = head(root)
  const checked = review(root, source)

  const result = integrateReviewed(root, source, checked.revision, '[T] 零增量')

  assert.deepEqual(result, {commit: checked.head, merged: targetBefore, changed: false})
  assert.equal(head(root), targetBefore)
  assert.equal(head(source.cwd), checked.head)
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')
})

test('过期版本或复核后移动的 HEAD 都不能沿用到合并', t => {
  const first = project(t)
  const firstSource = run(first, 'Worker')
  const firstTarget = head(first)
  const checked = review(first, firstSource)
  write(firstSource.cwd, 'feature.txt', 'changed after review\n')

  assert.throws(() => integrateReviewed(first, firstSource, checked.revision, '[T] 过期版本'), /改动或提交已变化/)
  assert.equal(head(first), firstTarget)
  assert.equal(head(firstSource.cwd), checked.head)
  assert.equal(read(first, 'feature.txt'), baseline)
  assert.equal(read(firstSource.cwd, 'feature.txt'), 'changed after review\n')

  const secondRoot = project(t)
  const secondSource = run(secondRoot, 'Worker')
  const secondTarget = head(secondRoot)
  const secondChecked = review(secondRoot, secondSource)
  git(secondSource.cwd, ['commit', '--allow-empty', '-m', '只移动 HEAD，不改树'])
  const moved = head(secondSource.cwd)

  assert.throws(() => integrateReviewed(secondRoot, secondSource, secondChecked.revision, '[T] 移动 HEAD'), /改动或提交已变化/)
  assert.equal(head(secondRoot), secondTarget)
  assert.equal(head(secondSource.cwd), moved)
})

test('目标分支、已跟踪的未提交改动与过期目标版本都会在合并前停下', t => {
  const dirtyRoot = project(t)
  const dirtySource = run(dirtyRoot, 'Worker')
  write(dirtySource.cwd, 'feature.txt', 'worker version\n')
  const dirtyChecked = review(dirtyRoot, dirtySource)
  const dirtyTarget = head(dirtyRoot)
  write(dirtyRoot, 'legacy.txt', 'local tracked edit\n')

  assert.throws(() => integrateReviewed(dirtyRoot, dirtySource, dirtyChecked.revision, '[T] 脏工作树'), /未提交的已跟踪改动/)
  assert.equal(head(dirtyRoot), dirtyTarget)
  assert.equal(read(dirtyRoot, 'legacy.txt'), 'local tracked edit\n')

  const branchRoot = project(t)
  const branchSource = run(branchRoot, 'Worker')
  write(branchSource.cwd, 'feature.txt', 'worker version\n')
  const branchChecked = review(branchRoot, branchSource)
  const branchTarget = head(branchRoot)
  git(branchRoot, ['checkout', '-b', 'release'])

  assert.throws(() => integrateReviewed(branchRoot, branchSource, branchChecked.revision, '[T] 错误分支'), /项目当前分支已改变/)
  assert.equal(git(branchRoot, ['symbolic-ref', '--short', 'HEAD']), 'release')
  assert.equal(head(branchRoot), branchTarget)

  const staleRoot = project(t)
  const staleSource = run(staleRoot, 'Worker')
  write(staleSource.cwd, 'feature.txt', 'worker version\n')
  const staleChecked = review(staleRoot, staleSource)
  const staleTarget = head(staleRoot)
  write(staleRoot, 'main-only.txt', 'main advanced\n')
  git(staleRoot, ['add', 'main-only.txt'])
  git(staleRoot, ['commit', '-m', 'Independent main change'])
  const advanced = head(staleRoot)

  assert.throws(() => integrateReviewed(staleRoot, staleSource, staleChecked.revision, '[T] 目标前移', {
    expectedTarget: staleTarget
  }), /目标分支已前移/)
  assert.equal(head(staleRoot), advanced)
  assert.equal(read(staleRoot, 'main-only.txt'), 'main advanced\n')
  assert.equal(head(staleSource.cwd), staleChecked.head)
})

test('目标分支独立前移时保留双方改动而不强制回退', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  write(source.cwd, 'feature.txt', baseline.replace('top', 'worker version'))
  const checked = review(root, source)
  write(root, 'main-only.txt', 'main advanced\n')
  git(root, ['add', 'main-only.txt'])
  git(root, ['commit', '-m', 'Independent main change'])
  const advanced = head(root)

  const result = integrateReviewed(root, source, checked.revision, '[T] 目标前移后合并', {
    expectedTarget: advanced
  })

  assert.equal(result.changed, true)
  assert.equal(head(root), result.merged)
  assert.equal(git(root, ['rev-parse', result.merged + '^1']), advanced)
  assert.equal(read(root, 'main-only.txt'), 'main advanced\n')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'worker version'))
})

test('预检冲突时停下并保留目标与来源各自的版本', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  write(source.cwd, 'feature.txt', baseline.replace('top', 'source version'))
  const checked = review(root, source)
  write(root, 'feature.txt', baseline.replace('top', 'target version'))
  git(root, ['add', 'feature.txt'])
  git(root, ['commit', '-m', 'Target edit'])
  const targetBefore = head(root)

  assert.throws(() => integrateReviewed(root, source, checked.revision, '[T] 冲突'), /预检发现目标分支与已审交付冲突/)
  assert.equal(head(root), targetBefore)
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'target version'))
  assert.equal(read(source.cwd, 'feature.txt'), baseline.replace('top', 'source version'))
  assert.equal(head(source.cwd), checked.head)
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')
})

test('派生零增量不会带入父工单继承的未交付内容', t => {
  const root = project(t)
  const projectBase = head(root)
  const parent = run(root, 'Parent')
  write(parent.cwd, 'shared.txt', 'parent pending\n')
  write(parent.cwd, 'parent-only.txt', 'parent pending file\n')
  // 父工单曾删除 legacy.txt，派生继承了这个删除；父工单随后又丢弃删除。
  rmSync(path.join(parent.cwd, 'legacy.txt'))
  const forkBase = snapshot(root, parent)
  const child = fork(root, 'Fork', forkBase, projectBase)
  const targetBefore = head(root)

  // 父工单随后丢弃自己的未交付改动，不应在派生的零增量里“复活”或反向删除。
  write(parent.cwd, 'shared.txt', 'shared baseline\n')
  write(parent.cwd, 'legacy.txt', 'legacy document\n')
  rmSync(path.join(parent.cwd, 'parent-only.txt'))

  const checked = review(root, child)
  const result = integrateReviewed(root, child, checked.revision, '[T] 派生零增量', {
    expectedTarget: targetBefore,
    forkBase
  })

  assert.deepEqual(result, {commit: checked.head, merged: targetBefore, changed: false})
  assert.equal(head(root), targetBefore)
  assert.equal(head(child.cwd), forkBase)
  assert.equal(existsSync(path.join(root, 'parent-only.txt')), false)
  assert.equal(read(root, 'shared.txt'), 'shared baseline\n')
  assert.equal(read(root, 'legacy.txt'), 'legacy document\n')
})

test('派生只合并增量，目标投影提交不挂源提交且保留独立修改', t => {
  const root = project(t)
  const projectBase = head(root)
  const parent = run(root, 'Parent')
  write(parent.cwd, 'shared.txt', 'parent pending\n')
  write(parent.cwd, 'parent-only.txt', 'parent pending file\n')
  const forkBase = snapshot(root, parent)
  const child = fork(root, 'Fork', forkBase, projectBase)

  write(root, 'shared.txt', 'main independent\n')
  git(root, ['add', 'shared.txt'])
  git(root, ['commit', '-m', 'Independent shared edit'])
  const targetBefore = head(root)
  // 该派生起点位于父工单分支，main 上不应能走回它。
  assert.equal(isAncestor(root, forkBase, targetBefore), false)

  write(child.cwd, 'feature.txt', baseline.replace('top', 'fork feature'))
  write(child.cwd, 'fork.txt', 'fork own file\n')
  write(parent.cwd, 'shared.txt', 'shared baseline\n')
  rmSync(path.join(parent.cwd, 'parent-only.txt'))

  const checked = review(root, child)
  const result = integrateReviewed(root, child, checked.revision, '[T] 派生增量', {
    expectedTarget: targetBefore,
    forkBase
  })

  assert.equal(result.changed, true)
  assert.equal(head(root), result.merged)
  // target 投影提交只有 originalTarget 一个父；sourceCommit 留在独立源分支。
  assert.deepEqual(git(root, ['rev-list', '--parents', '-n', '1', result.merged]).split(/\s+/), [result.merged, targetBefore])
  assert.equal(git(root, ['rev-parse', result.merged + '^']), targetBefore)
  assert.equal(isAncestor(root, result.commit, result.merged), false)
  assert.equal(git(root, ['rev-parse', result.commit + '^']), checked.head)
  assert.equal(git(root, ['rev-parse', result.commit + '^{tree}']), checked.tree)
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'fork feature'))
  assert.equal(read(root, 'fork.txt'), 'fork own file\n')
  assert.equal(read(root, 'shared.txt'), 'main independent\n')
  assert.equal(read(root, 'legacy.txt'), 'legacy document\n')
  assert.equal(existsSync(path.join(root, 'parent-only.txt')), false)
  assert.equal(head(child.cwd), result.commit)
})

test('派生改动与目标独立修改冲突时保留双方', t => {
  const root = project(t)
  const projectBase = head(root)
  const parent = run(root, 'Parent')
  write(parent.cwd, 'shared.txt', 'parent pending\n')
  const forkBase = snapshot(root, parent)
  const child = fork(root, 'Fork', forkBase, projectBase)

  write(root, 'shared.txt', 'main independent\n')
  git(root, ['add', 'shared.txt'])
  git(root, ['commit', '-m', 'Independent shared edit'])
  const targetBefore = head(root)
  write(child.cwd, 'shared.txt', 'fork change\n')
  const checked = review(root, child)

  assert.throws(() => integrateReviewed(root, child, checked.revision, '[T] 派生冲突', {
    expectedTarget: targetBefore,
    forkBase
  }), /预检发现目标分支与已审交付冲突/)
  assert.equal(head(root), targetBefore)
  assert.equal(read(root, 'shared.txt'), 'main independent\n')
  assert.equal(read(child.cwd, 'shared.txt'), 'fork change\n')
  assert.equal(head(child.cwd), checked.head)
})

test('无效或不属于交付祖先的派生起点会被拒绝', t => {
  const root = project(t)
  const projectBase = head(root)
  const parent = run(root, 'Parent')
  write(parent.cwd, 'parent-only.txt', 'parent pending file\n')
  const forkBase = snapshot(root, parent)
  const child = fork(root, 'Fork', forkBase, projectBase)
  const other = run(root, 'Other')
  write(other.cwd, 'other.txt', 'other branch\n')
  git(other.cwd, ['add', 'other.txt'])
  git(other.cwd, ['commit', '-m', 'Other branch commit'])
  const unrelated = head(other.cwd)
  const targetBefore = head(root)
  const checked = review(root, child)

  assert.throws(() => integrateReviewed(root, child, checked.revision, '[T] 错误派生起点', {
    forkBase: 'f'.repeat(40)
  }), /派生起点/)
  assert.throws(() => integrateReviewed(root, child, checked.revision, '[T] 非祖先派生起点', {
    forkBase: unrelated
  }), /派生起点不是当前交付的祖先/)
  assert.equal(head(root), targetBefore)
  assert.equal(head(child.cwd), checked.head)
})

test('普通交付使用真实合并基，目标撤回后不得复活源提交内容', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  const targetBefore = head(root)
  write(source.cwd, 'feature.txt', baseline.replace('top', 'accepted then reverted'))

  const firstChecked = review(root, source)
  const first = integrateReviewed(root, source, firstChecked.revision, '[T] 首次接收', {
    expectedTarget: targetBefore
  })
  assert.equal(first.changed, true)
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'accepted then reverted'))

  // 目标接收后撤回同一内容，随后源工作树继续做新的增量。
  write(root, 'feature.txt', baseline)
  git(root, ['add', 'feature.txt'])
  git(root, ['commit', '-m', 'Revert accepted source change'])
  const reverted = head(root)
  write(source.cwd, 'after-revert.txt', 'source continued after revert\n')
  git(source.cwd, ['add', 'after-revert.txt'])
  git(source.cwd, ['commit', '-m', 'Source continues after revert'])

  const checked = review(root, source)
  const result = integrateReviewed(root, source, checked.revision, '[T] 撤回后继续交付', {
    expectedTarget: reverted
  })

  assert.equal(result.changed, true)
  assert.equal(head(root), result.merged)
  assert.equal(git(root, ['rev-parse', result.merged + '^1']), reverted)
  assert.equal(git(root, ['rev-parse', result.merged + '^2']), checked.head)
  // 真实 merge-base 是首次交付的源提交，而不是工单最初底版。
  assert.equal(
    git(root, ['merge-base', result.merged + '^1', result.merged + '^2']),
    first.commit
  )
  assert.equal(read(root, 'feature.txt'), baseline)
  assert.equal(read(root, 'after-revert.txt'), 'source continued after revert\n')
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  // 再次验收是零增量，目标头与撤回结果都不再变化。
  const retryChecked = review(root, source)
  const retry = integrateReviewed(root, source, retryChecked.revision, '[T] 撤回后幂等重试', {
    expectedTarget: result.merged
  })
  assert.deepEqual(retry, {commit: checked.head, merged: result.merged, changed: false})
  assert.equal(head(root), result.merged)
  assert.equal(read(root, 'feature.txt'), baseline)
  assert.equal(read(root, 'after-revert.txt'), 'source continued after revert\n')
})

test('同 SHA 切支竞态不能写错分支，失败后重试安全', t => {
  const root = project(t)
  const targetBefore = head(root)
  const source = run(root, 'Worker')
  write(source.cwd, 'feature.txt', baseline.replace('top', 'race-safe version'))
  const checked = review(root, source)

  // other 与 main 指向同一提交；竞态恰好切到它时，不能把发布写进 other。
  git(root, ['branch', 'other', targetBefore])
  const raceDir = mkdtempSync(path.join(tmpdir(), 'ao-delivery-race-'))
  const hook = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'])
  mkdirSync(path.dirname(hook), {recursive: true})
  writeFileSync(hook, [
    '#!/bin/sh',
    '[ "$AO_IN_HOOK" = 1 ] && exit 0',
    'if [ "$1" = prepared ]; then',
    '  while read old new ref; do',
    '    if [ "$ref" = refs/heads/main ]; then',
    '      echo x >>"$AO_RACE_DIR/attempts"',
    '      AO_IN_HOOK=1 env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR -u GIT_PREFIX ' +
      'git -C "$AO_RACE_ROOT" symbolic-ref HEAD refs/heads/other ' +
      '>"$AO_RACE_DIR/switch.out" 2>"$AO_RACE_DIR/switch.err"',
    '      echo $? >"$AO_RACE_DIR/switch.status"',
    '      if [ -f "$AO_RACE_DIR/fail" ]; then',
    '        exit 1',
    '      fi',
    '    fi',
    '  done',
    'fi',
    'exit 0',
    ''
  ].join('\n'))
  chmodSync(hook, 0o755)

  const previous = {
    root: process.env.AO_RACE_ROOT,
    dir: process.env.AO_RACE_DIR
  }
  process.env.AO_RACE_ROOT = root
  process.env.AO_RACE_DIR = raceDir
  t.after(() => {
    if (previous.root === undefined) delete process.env.AO_RACE_ROOT
    else process.env.AO_RACE_ROOT = previous.root
    if (previous.dir === undefined) delete process.env.AO_RACE_DIR
    else process.env.AO_RACE_DIR = previous.dir
    rmSync(hook, {force: true})
    rmSync(raceDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
  })

  // 第一次让 ref 事务在 prepared 阶段失败，验证 HEAD 身份随事务一起回退。
  writeFileSync(path.join(raceDir, 'fail'), '1')
  assert.throws(
    () => integrateReviewed(root, source, checked.revision, '[T] 竞态失败', {expectedTarget: targetBefore}),
    /目标分支在验收过程中已变化/
  )
  assert.equal(head(root), targetBefore)
  assert.equal(git(root, ['rev-parse', 'other']), targetBefore)
  assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(read(root, 'feature.txt'), baseline)
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')
  assert.equal(head(source.cwd) !== checked.head, true)
  assert.equal(git(source.cwd, ['rev-parse', 'HEAD^{tree}']), checked.tree)
  assert.equal(git(root, ['for-each-ref', '--format=%(refname)', 'refs/ao/delivery/pending']), '')

  // 第一次竞态确实尝试换支，但被发布窗口里的 HEAD.lock 拒绝。
  assert.equal(readFileSync(path.join(raceDir, 'switch.status'), 'utf8').trim(), '1')
  assert.match(readFileSync(path.join(raceDir, 'switch.err'), 'utf8'), /HEAD\.lock/)

  // 去掉一次性失败后重试：目标正确前移，other 保持原值。
  rmSync(path.join(raceDir, 'fail'), {force: true})
  const retryChecked = review(root, source)
  const result = integrateReviewed(root, source, retryChecked.revision, '[T] 竞态重试', {
    expectedTarget: targetBefore
  })
  assert.equal(result.changed, true)
  assert.equal(head(root), result.merged)
  assert.equal(git(root, ['rev-parse', 'other']), targetBefore)
  assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'race-safe version'))
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')
  assert.equal(git(root, ['for-each-ref', '--format=%(refname)', 'refs/ao/delivery/pending']), '')
  assert.equal(readFileSync(path.join(raceDir, 'attempts'), 'utf8').trim().split(/\r?\n/).length, 2)
  assert.equal(readFileSync(path.join(raceDir, 'switch.status'), 'utf8').trim(), '1')

  // 成功后的再次验收是零增量，不会重复写 ref 或工作树。
  const finalChecked = review(root, source)
  const again = integrateReviewed(root, source, finalChecked.revision, '[T] 竞态幂等重试', {
    expectedTarget: result.merged
  })
  assert.deepEqual(again, {commit: retryChecked.head, merged: result.merged, changed: false})
  assert.equal(head(root), result.merged)
  assert.equal(git(root, ['rev-parse', 'other']), targetBefore)
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')
})

test('过期、他单或目标不符的恢复请求不会先改动目标索引和工作树', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  const base = head(root)
  const baseTree = tree(root, base)
  write(source.cwd, 'feature.txt', baseline.replace('top', 'reviewed recovery version'))
  git(source.cwd, ['add', 'feature.txt'])
  git(source.cwd, ['commit', '-m', 'Reviewed recovery change'])
  const checked = review(root, source)
  const fixture = seedPending(root, source, checked)
  // 发布已写入目标 ref，但索引与工作树仍是旧树；恢复必须先核对请求身份。
  git(root, ['update-ref', 'refs/heads/main', fixture.newTarget, fixture.oldTarget])
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['write-tree']), fixture.oldTree)

  // 与来源同一 SHA 的其他工单：内容和提交都相同，只有工单身份不同。
  const other = fork(root, 'Other', checked.head, base)
  write(root, 'local-note.txt', 'local note\n')

  const attempts: Array<[string, () => unknown]> = [
    ['过期源版本', () => integrateReviewed(root, source, base + '/' + baseTree, '[T] 过期恢复', {
      expectedTarget: fixture.oldTarget
    })],
    ['同一 SHA 的其他工单', () => integrateReviewed(root, other, checked.revision, '[T] 他单恢复', {
      expectedTarget: fixture.oldTarget
    })],
    ['过期目标版本', () => integrateReviewed(root, source, checked.revision, '[T] 目标不符恢复', {
      expectedTarget: fixture.newTarget
    })]
  ]
  for (const [label, attempt] of attempts) {
    assert.throws(attempt, /当前请求与回执不一致/, label)
    assert.equal(head(root), fixture.newTarget, label)
    assert.equal(git(root, ['write-tree']), fixture.oldTree, label)
    assert.equal(worktreeMatchesTree(root, fixture.oldTree), true, label)
    assert.equal(pendingCommit(root), fixture.id, label)
    assert.equal(read(root, 'feature.txt'), baseline, label)
    assert.equal(read(root, 'local-note.txt'), 'local note\n', label)
  }

  // 只有同一请求才能按回执恢复：应用旧/新树差异并清除这一份回执。
  const recovered = integrateReviewed(root, source, checked.revision, '[T] 合法恢复', {
    expectedTarget: fixture.oldTarget
  })
  assert.deepEqual(recovered, {commit: checked.head, merged: fixture.newTarget, changed: true})
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['write-tree']), fixture.newTree)
  assert.equal(worktreeMatchesTree(root, fixture.newTree), true)
  assert.equal(pendingCommit(root), '')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'reviewed recovery version'))
  assert.equal(read(root, 'local-note.txt'), 'local note\n')
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  // 恢复后再按同一请求执行是零增量，不会重复写目标。
  const count = git(root, ['rev-list', '--count', 'HEAD'])
  const again = integrateReviewed(root, source, checked.revision, '[T] 恢复后再次执行', {
    expectedTarget: fixture.newTarget
  })
  assert.deepEqual(again, {commit: checked.head, merged: fixture.newTarget, changed: false})
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), count)
  assert.equal(pendingCommit(root), '')
})

test('发布窗口内另一查询不会清除正在使用的回执或本地内容', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  write(source.cwd, 'feature.txt', baseline.replace('top', 'publish window version'))
  git(source.cwd, ['add', 'feature.txt'])
  git(source.cwd, ['commit', '-m', 'Publish window change'])
  const checked = review(root, source)
  const fixture = seedPending(root, source, checked)
  const other = fork(root, 'Other', checked.head, source.base)

  // 旧目标阶段（目标 ref 尚未 CAS）的另一工单即使 SHA 相同，也不能清掉回执。
  assert.throws(
    () => integrateReviewed(root, other, checked.revision, '[T] 旧目标阶段他单', {
      expectedTarget: fixture.oldTarget
    }),
    /当前请求与回执不一致/
  )
  assert.equal(pendingCommit(root), fixture.id)
  assert.equal(head(root), fixture.oldTarget)
  assert.equal(git(root, ['write-tree']), fixture.oldTree)

  const lock = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'HEAD.lock'])
  writeFileSync(lock, 'foreign-token\n')
  write(root, 'local-note.txt', 'local note\n')

  // 发布锁被持有期间，恢复请求必须失败，不能先清掉另一笔正在使用的回执。
  assert.throws(
    () => integrateReviewed(root, source, checked.revision, '[T] 发布窗口重试', {
      expectedTarget: fixture.oldTarget
    }),
    /HEAD\.lock 已存在/
  )
  assert.equal(readFileSync(lock, 'utf8'), 'foreign-token\n')
  assert.equal(pendingCommit(root), fixture.id)
  assert.equal(head(root), fixture.oldTarget)
  assert.equal(git(root, ['write-tree']), fixture.oldTree)
  assert.equal(worktreeMatchesTree(root, fixture.oldTree), true)
  assert.equal(read(root, 'local-note.txt'), 'local note\n')

  // 锁释放后才允许恢复并继续普通发布；本地未跟踪内容保持原样。
  rmSync(lock, {force: true})
  const result = integrateReviewed(root, source, checked.revision, '[T] 发布窗口恢复', {
    expectedTarget: fixture.oldTarget
  })
  assert.equal(result.changed, true)
  assert.equal(result.commit, checked.head)
  assert.equal(head(root), result.merged)
  assert.equal(pendingCommit(root), '')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'publish window version'))
  assert.equal(read(root, 'local-note.txt'), 'local note\n')
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  const count = git(root, ['rev-list', '--count', 'HEAD'])
  const again = integrateReviewed(root, source, checked.revision, '[T] 发布窗口再次执行', {
    expectedTarget: result.merged
  })
  assert.deepEqual(again, {commit: checked.head, merged: result.merged, changed: false})
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), count)
  assert.equal(pendingCommit(root), '')
})

test('强制中断后源提交已发布时只按回执恢复一次', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  const base = head(root)
  write(source.cwd, 'feature.txt', baseline.replace('top', 'recovered after interruption'))
  const checked = review(root, source)
  // 初次验收走普通四参调用，回执记录的是隐式目标。
  const fixture = seedPending(root, source, checked, {explicitTarget: false})
  assert.notEqual(fixture.sourceCommit, checked.head)

  // 模拟发布在源分支回写、目标 ref CAS 之后中断：源提交已经发布，
  // 目标索引和工作树仍停在旧树，回执保留了完整的旧/新目标。
  git(source.cwd, ['update-ref', 'refs/heads/' + source.branch, fixture.sourceCommit, checked.head])
  git(source.cwd, ['read-tree', 'HEAD'])
  const published = review(root, source)
  assert.equal(published.head, fixture.sourceCommit)
  assert.equal(published.tree, checked.tree)
  git(root, ['update-ref', 'refs/heads/main', fixture.newTarget, fixture.oldTarget])

  // 隐式目标不是漏洞：重试主动传入错误目标仍要拒绝，回执必须保留。
  assert.throws(
    () => integrateReviewed(root, source, published.revision, '[T] 中断后错目标', {
      expectedTarget: fixture.newTarget
    }),
    /当前请求与回执不一致/
  )
  assert.equal(pendingCommit(root), fixture.id)
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['write-tree']), fixture.oldTree)

  // 原本未提供 expectedTarget 的四参调用，仍可按回执的旧/新目标合法恢复。
  const result = integrateReviewed(root, source, published.revision, '[T] 中断后恢复')
  assert.deepEqual(result, {commit: fixture.sourceCommit, merged: fixture.newTarget, changed: true})
  assert.equal(git(root, ['rev-parse', 'refs/heads/' + source.branch]), fixture.sourceCommit)
  assert.equal(git(source.cwd, ['rev-parse', 'HEAD^{tree}']), checked.tree)
  assert.equal(git(root, ['write-tree']), fixture.newTree)
  assert.equal(worktreeMatchesTree(root, fixture.newTree), true)
  assert.equal(pendingCommit(root), '')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'recovered after interruption'))

  const count = git(root, ['rev-list', '--count', 'HEAD'])
  const again = integrateReviewed(root, source, published.revision, '[T] 中断后再次执行')
  assert.deepEqual(again, {commit: fixture.sourceCommit, merged: fixture.newTarget, changed: false})
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), count)
  assert.equal(pendingCommit(root), '')
})

test('目标索引和工作树已发布但回执未清除时，重试只清理一次', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  write(source.cwd, 'feature.txt', baseline.replace('top', 'already published'))
  git(source.cwd, ['add', 'feature.txt'])
  git(source.cwd, ['commit', '-m', 'Already published change'])
  const checked = review(root, source)
  const fixture = seedPending(root, source, checked)
  // 发布已经写完目标 ref、索引和工作树，只剩回执未清除。
  git(root, ['update-ref', 'refs/heads/main', fixture.newTarget, fixture.oldTarget])
  git(root, ['read-tree', '--reset', '-u', fixture.newTarget])
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['write-tree']), fixture.newTree)
  assert.equal(worktreeMatchesTree(root, fixture.newTree), true)
  assert.equal(pendingCommit(root), fixture.id)

  // 初次显式绑定过目标版本；重试省略或传错都必须拒绝并保留回执。
  assert.throws(
    () => integrateReviewed(root, source, checked.revision, '[T] 省略显式目标'),
    /初次验收指定了目标版本/
  )
  assert.equal(pendingCommit(root), fixture.id)
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['write-tree']), fixture.newTree)
  assert.throws(
    () => integrateReviewed(root, source, checked.revision, '[T] 显式目标错误', {
      expectedTarget: fixture.newTarget
    }),
    /当前请求与回执不一致/
  )
  assert.equal(pendingCommit(root), fixture.id)
  assert.equal(head(root), fixture.newTarget)
  assert.equal(git(root, ['write-tree']), fixture.newTree)

  const result = integrateReviewed(root, source, checked.revision, '[T] 清理未完成回执', {
    expectedTarget: fixture.oldTarget
  })
  assert.deepEqual(result, {commit: checked.head, merged: fixture.newTarget, changed: true})
  assert.equal(head(root), fixture.newTarget)
  assert.equal(pendingCommit(root), '')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'already published'))
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  const count = git(root, ['rev-list', '--count', 'HEAD'])
  const again = integrateReviewed(root, source, checked.revision, '[T] 清理后再次执行', {
    expectedTarget: fixture.newTarget
  })
  assert.deepEqual(again, {commit: checked.head, merged: fixture.newTarget, changed: false})
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), count)
  assert.equal(pendingCommit(root), '')
})

test('源工作树暂存的独有改动不会随交付丢失，已审的暂存内容可以发布', t => {
  const root = project(t)
  const source = run(root, 'staged-work')
  const initial = head(root)
  write(source.cwd,'legacy.txt','staged only\n')
  git(source.cwd,['add','legacy.txt'])
  git(source.cwd,['restore','--source=HEAD','--worktree','legacy.txt'])
  write(source.cwd,'feature.txt','reviewed change\n')
  const checked = review(root,source)
  const priorIndex = git(source.cwd,['write-tree'])
  assert.throws(()=>integrateReviewed(root,source,checked.revision,'Staged change'), /暂存内容/)
  assert.equal(head(root), initial)
  assert.equal(head(source.cwd), initial)
  assert.equal(git(source.cwd,['write-tree']), priorIndex)
  assert.equal(git(source.cwd,['show',':legacy.txt']), 'staged only')
  assert.equal(read(source.cwd,'feature.txt'), 'reviewed change\n')
  git(source.cwd,['restore','--staged','legacy.txt'])
  git(source.cwd,['add','feature.txt'])
  const published=integrateReviewed(root,source,checked.revision,'Reviewed staged change')
  assert.equal(head(source.cwd),published.commit)
  assert.equal(head(root),published.merged)
  assert.equal(read(root,'feature.txt'), 'reviewed change\n')
})

test('取得源索引锁时纳入刚完成的并发暂存，读索引期间其他 Git 写入会被拒绝', t => {
  const root = project(t)
  const source = run(root, 'stage-during-publication')
  write(source.cwd, 'feature.txt', 'reviewed change\n')
  const checked = review(root, source)
  const index = path.resolve(git(source.cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']))
  const blob = git(source.cwd, ['rev-parse', 'HEAD:feature.txt'])
  const stage = () => git(source.cwd, ['update-index', '--cacheinfo', '100644', blob, 'legacy.txt'])
  const open = fs.openSync
  const readIndex = fs.readFileSync
  let staged = false
  let observedLock = false
  // 固定两个进程交错的次序。实际索引由另一个 Git 进程写入。
  const opening = t.mock.method(fs, 'openSync', (file, flags, mode) => {
    if (typeof file === 'string' && path.resolve(file) === index + '.lock' && flags === 'wx') {
      stage()
      staged = true
    }
    return open(file, flags, mode)
  })
  const reading = t.mock.method(fs, 'readFileSync', (file, options) => {
    if (staged && typeof file === 'string' && path.resolve(file) === index) {
      assert.throws(stage, /index\.lock/i)
      observedLock = true
    }
    return readIndex(file, options)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => integrateReviewed(root, source, checked.revision, 'Reviewed change'), /暂存/)
  } finally {
    opening.mock.restore()
    reading.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(observedLock, true)
  assert.equal(git(source.cwd, ['rev-parse', ':legacy.txt']), blob)
  assert.equal(head(source.cwd), checked.head)
  assert.equal(head(root), source.base)
  assert.equal(read(source.cwd, 'legacy.txt'), 'legacy document\n')
  assert.equal(existsSync(index + '.lock'), false)
})

test('保留正在合并的目标工作树及其待恢复回执', t => {
  const root = project(t)
  const source = run(root, 'merge-state')
  write(source.cwd, 'feature.txt', 'reviewed change\n')
  git(source.cwd, ['add','feature.txt'])
  git(source.cwd, ['commit','-m','Worker change'])
  const checked = review(root, source)
  const initial = head(root)
  const index = git(root, ['write-tree'])
  const side = commitObject(root, index, 'Side branch with same tree', [initial])
  git(root, ['merge','--no-commit','--no-ff','-s','ours',side])
  assert.equal(git(root, ['status','--porcelain']), '')
  const guard = () => {
    assert.throws(() => integrateReviewed(root, source, checked.revision, 'Review', {expectedTarget: initial}), /未完成的 Git 操作 MERGE_HEAD/)
    assert.equal(head(root), initial)
    assert.equal(git(root, ['write-tree']), index)
    assert.equal(git(root, ['rev-parse','MERGE_HEAD']), side)
    assert.equal(read(root, 'feature.txt'), baseline)
  }
  guard()
  const pending = seedPending(root, source, checked)
  guard()
  assert.equal(pendingCommit(root), pending.id)
})

test('发布窗口内真实重入请求被 HEAD 锁拒绝且不清理回执', t => {
  const root = project(t)
  const source = run(root, 'Worker')
  write(source.cwd, 'feature.txt', baseline.replace('top', 'concurrent reentry version'))
  git(source.cwd, ['add', 'feature.txt'])
  git(source.cwd, ['commit', '-m', 'Concurrent reentry change'])
  const checked = review(root, source)

  const hook = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'])
  mkdirSync(path.dirname(hook), {recursive: true})
  const nodePath = process.execPath.replaceAll('\\', '/')
  const script = path.join(root, '.ao', 'reentry.cjs')
  if (/\s/.test(nodePath)) {
    // Git 的 shebang 解释器不能含空格；此时用 sh 转交给同一个 Node。
    writeFileSync(script, reentryHook)
    writeFileSync(hook, '#!/bin/sh\nexec "$AO_REENTRY_NODE" "$AO_REENTRY_SCRIPT" "$@"\n')
  } else {
    writeFileSync(hook, '#!' + nodePath + '\n' + reentryHook)
  }
  chmodSync(hook, 0o755)

  const keys = [
    'AO_REENTRY_ROOT', 'AO_REENTRY_RUN', 'AO_REENTRY_REVISION',
    'AO_REENTRY_MODULE', 'AO_REENTRY_NODE', 'AO_REENTRY_SCRIPT'
  ] as const
  const previous = new Map(keys.map(key => [key, process.env[key]]))
  process.env.AO_REENTRY_ROOT = root
  process.env.AO_REENTRY_RUN = JSON.stringify(source)
  process.env.AO_REENTRY_REVISION = checked.revision
  process.env.AO_REENTRY_MODULE = fileURLToPath(new URL('../src/git-delivery.ts', import.meta.url))
  if (/\s/.test(nodePath)) {
    process.env.AO_REENTRY_NODE = process.execPath
    process.env.AO_REENTRY_SCRIPT = script
  }
  t.after(() => {
    for (const key of keys) {
      const value = previous.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(hook, {force: true})
    rmSync(script, {force: true})
  })

  // 普通四参验收（隐式目标）真实发布；发布窗口内的重入也走四参调用。
  const result = integrateReviewed(root, source, checked.revision, '[T] 真实并发重入')

  const recordFile = path.join(root, '.ao', 'reentry.json')
  assert.equal(existsSync(recordFile), true, '发布窗口内的重入 hook 没有执行')
  const record = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    fatal?: string, error?: string, pending?: string, expectedTargetExplicit?: boolean
  }
  assert.equal(record.fatal, undefined)
  assert.match(record.error ?? '', /HEAD\.lock/, '重入请求必须被发布锁拒绝')
  assert.match(record.pending ?? '', /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/,
    '正在使用的回执在重入失败后必须仍然存在')
  assert.equal(record.expectedTargetExplicit, false, '四参验收写入的回执必须标记为隐式目标')

  assert.equal(result.changed, true)
  assert.equal(head(root), result.merged)
  assert.equal(pendingCommit(root), '')
  assert.equal(read(root, 'feature.txt'), baseline.replace('top', 'concurrent reentry version'))
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  const count = git(root, ['rev-list', '--count', 'HEAD'])
  const again = integrateReviewed(root, source, checked.revision, '[T] 真实并发重入后重试')
  assert.deepEqual(again, {commit: checked.head, merged: result.merged, changed: false})
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), count)
  assert.equal(pendingCommit(root), '')
})
