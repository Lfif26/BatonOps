import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseWorktreePorcelainZ, worktreeInventory, worktreeKind } from '../src/worktree-inventory.ts'

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000,
    env: {...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0'}
  })
  assert.equal(result.status, 0, String(result.stderr || result.error || 'Git 命令失败'))
  return String(result.stdout ?? '').trimEnd()
}

function cleanup(root: string, own: string, externalBase: string) {
  if (root && existsSync(root)) {
    try { git(root, ['worktree', 'unlock', own]) } catch {}
    try { git(root, ['worktree', 'remove', '--force', own]) } catch {}
    try { git(root, ['worktree', 'prune']) } catch {}
  }
  for (const directory of [root, externalBase]) {
    if (!directory || !existsSync(directory)) continue
    try { rmSync(directory, {recursive: true, force: true, maxRetries: 20, retryDelay: 100}) } catch {}
  }
}

test('只读清单：主仓、A-* 工作树、外部 Unicode/空格路径、锁、脏树与关联运行', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-wt 清单 '))
  const externalBase = mkdtempSync(path.join(tmpdir(), 'ao-external 外部 '))
  const own = path.join(root, '.ao', 'worktrees', 'A-test-清单')
  const external = path.join(externalBase, '工作 树 space')
  t.after(() => cleanup(root, own, externalBase))

  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'ao@example.invalid'])
  git(root, ['config', 'user.name', 'AO Test'])
  writeFileSync(path.join(root, 'README.md'), 'base\n')
  writeFileSync(path.join(root, '.gitignore'), '/.ao/\n')
  git(root, ['add', 'README.md', '.gitignore'])
  git(root, ['commit', '-q', '-m', 'init'])
  mkdirSync(path.join(root, '.ao', 'worktrees'), {recursive: true})

  git(root, ['worktree', 'add', '-q', '-b', 'ao/a-test-unicode', own, 'HEAD'])
  git(root, ['worktree', 'add', '-q', '-b', 'ao/external-unicode', external, 'HEAD'])
  git(root, ['worktree', 'lock', '--reason', '保留 复核', own])
  appendFileSync(path.join(own, 'README.md'), 'dirty\n')
  writeFileSync(path.join(own, '未跟踪 文件.txt'), 'untracked\n')
  appendFileSync(path.join(external, 'README.md'), 'external dirty\n')

  const beforeList = git(root, ['worktree', 'list', '--porcelain'])
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  const beforeOwnStatus = git(own, ['status', '--porcelain'])
  const inventory = worktreeInventory({
    root,
    tasks: [{id: 'T-1', title: '关联 工单', status: 'running'}],
    runs: [{id: 'R-1', taskId: 'T-1', status: 'running', cwd: own, updatedAt: '2026-11-22T08:00:00.000Z'}],
    now: new Date('2026-11-22T08:30:00.000Z')
  })

  assert.equal(inventory.ok, true, inventory.error)
  assert.equal(inventory.generatedAt, '2026-11-22T08:30:00.000Z')
  assert.match(inventory.root, /清单/)
  assert.equal(inventory.entries.length, 3)

  const main = inventory.entries.find(entry => entry.kind === 'main')
  const ownEntry = inventory.entries.find(entry => entry.kind === 'own')
  const externalEntry = inventory.entries.find(entry => entry.kind === 'external')
  const seen = JSON.stringify(inventory.entries.map(entry => ({kind: entry.kind, path: entry.path, displayPath: entry.displayPath})))
  assert.ok(main, seen)
  assert.ok(ownEntry, seen)
  assert.ok(externalEntry, seen)

  assert.equal(main.displayPath, '.')
  assert.equal(main.managed, false)
  assert.equal(main.present, true)
  assert.equal(main.historical, false)

  assert.equal(ownEntry.managed, true)
  assert.equal(ownEntry.insideProject, true)
  assert.equal(ownEntry.present, true)
  assert.match(ownEntry.displayPath, /^\.ao\/worktrees\/A-test-清单$/)
  assert.equal(ownEntry.locked, true)
  assert.match(ownEntry.lockReason, /保留 复核/)
  assert.equal(ownEntry.dirty, 'dirty')
  assert.ok((ownEntry.changedFiles ?? 0) >= 2)
  assert.equal(ownEntry.task?.id, 'T-1')
  assert.equal(ownEntry.task?.title, '关联 工单')
  assert.equal(ownEntry.run?.id, 'R-1')
  assert.equal(ownEntry.run?.status, 'running')
  assert.equal(ownEntry.active, true)
  assert.equal(ownEntry.historical, false)
  assert.equal(ownEntry.reviewRequired, true)
  assert.ok(ownEntry.reviewReasons.some(reason => reason.includes('未提交')))

  assert.equal(externalEntry.insideProject, false)
  assert.match(externalEntry.path, /外部.*工作 树 space/)
  assert.equal(externalEntry.managed, false)
  assert.equal(externalEntry.present, true)
  assert.equal(externalEntry.dirty, 'unknown')
  assert.equal(externalEntry.changedFiles, null)
  assert.equal(externalEntry.task, null)
  assert.equal(externalEntry.run, null)
  assert.equal(externalEntry.historical, true)
  assert.equal(externalEntry.reviewRequired, true)
  assert.ok(externalEntry.reviewReasons.some(reason => reason.includes('只显示 Git 登记信息')))
  assert.match(externalEntry.note, /未执行 status/)

  assert.deepEqual(inventory.summary, {
    total: 3, main: 1, own: 1, external: 1, locked: 1, missing: 0,
    prunable: 0, dirty: 1, unscanned: 1, active: 1, historical: 1, reviewRequired: 2
  })

  assert.equal(git(root, ['worktree', 'list', '--porcelain']), beforeList)
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(git(own, ['status', '--porcelain']), beforeOwnStatus)
  assert.equal(existsSync(path.join(own, '未跟踪 文件.txt')), true)

  const unscanned = worktreeInventory({root, scanOwnStatus: false})
  assert.equal(unscanned.ok, true, unscanned.error)
  assert.equal(unscanned.entries.find(entry => entry.kind === 'own')?.dirty, 'unknown')

  rmSync(external, {recursive: true, force: true, maxRetries: 20, retryDelay: 100})
  const missing = worktreeInventory({root})
  assert.equal(missing.ok, true, missing.error)
  const gone = missing.entries.find(entry => entry.kind === 'external')
  assert.ok(gone)
  assert.equal(gone.present, false)
  assert.equal(gone.missing, true)
  assert.equal(gone.dirty, 'unknown')
  assert.equal(gone.run, null)
  assert.equal(gone.reviewRequired, true)
  assert.ok(gone.reviewReasons.some(reason => reason.includes('缺失')))
})

test('porcelain -z 解析：空字段分记录，保留空格/Unicode、分支、分离与锁定原因', () => {
  const raw = [
    'worktree C:/项目 空格/main',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree C:/外部 路径/工作树',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked 保留 现场',
    'prunable 目录缺失',
    ''
  ].join('\0') + '\0'
  const records = parseWorktreePorcelainZ(raw)
  assert.equal(records.length, 2)
  assert.equal(records[0].path, 'C:/项目 空格/main')
  assert.equal(records[0].branchName, 'main')
  assert.equal(records[1].path, 'C:/外部 路径/工作树')
  assert.equal(records[1].branch, null)
  assert.equal(records[1].detached, true)
  assert.equal(records[1].locked, true)
  assert.equal(records[1].lockReason, '保留 现场')
  assert.equal(records[1].prunable, true)
  assert.equal(records[1].pruneReason, '目录缺失')
})

test('非 Git 目录返回可显示错误，不抛出也不创建文件', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ao-not-git '))
  try {
    const inventory = worktreeInventory({root: directory})
    assert.equal(inventory.ok, false)
    assert.match(inventory.error, /不是 Git 工作树/)
    assert.deepEqual(inventory.entries, [])
    assert.equal(existsSync(path.join(directory, '.ao')), false)
  } finally {
    rmSync(directory, {recursive: true, force: true, maxRetries: 10, retryDelay: 100})
  }
})

test('路径分类只认根目录和 .ao/worktrees/A-*，其余都按外部处理', () => {
  const root = path.join(tmpdir(), 'ao-kind-root')
  assert.equal(worktreeKind(root, root), 'main')
  assert.equal(worktreeKind(root, path.join(root, '.ao', 'worktrees', 'A-one-1')), 'own')
  assert.equal(worktreeKind(root, path.join(root, '.ao', 'worktrees', 'integration-p0-core')), 'external')
  assert.equal(worktreeKind(root, path.join(tmpdir(), 'ao-kind-other', 'A-one-1')), 'external')
  assert.equal(worktreeKind(root, path.join(root, '.ao', 'worktrees', 'A-one', 'nested')), 'external')
})
