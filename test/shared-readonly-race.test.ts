import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const childProcess = require('node:child_process') as typeof import('node:child_process')
const originalSpawnSync = childProcess.spawnSync
let pendingSwitch = false
let statusAttempts = 0
let switches = 0
let statusEvidence: {
  args: string[]
  cwd: string
  branchBefore: string
  branchAtStatusEnd: string
  statusStdout: string
} | null = null

// 必须在加载 isolation-policy 之前替换 spawnSync。注入发生在 inspectProjectRoot
// 唯一一次 git status 调用内部：真实 status 先在 main 上产出干净快照，随后在
// 该调用返回前执行同提交 checkout -b，模拟外部 checkout 与状态读取竞争。
// 默认的多进程测试运行器会为本文件单独加载模块；若运行器改为同进程预加载，
// 下面的检查会检测到注入未生效并跳过，避免把“无法注入”误判成“已修复”。
childProcess.spawnSync = function patchedSpawnSync(command: any, args: any, options: any) {
  if (pendingSwitch && command === 'git' && Array.isArray(args) && args.includes('status')) {
    pendingSwitch = false
    const cwd = String(options?.cwd ?? '')
    const branch = () => String(originalSpawnSync('git', ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'],
      {windowsHide: true, encoding: 'utf8'}).stdout ?? '').trim()
    const branchBefore = branch()
    const result = originalSpawnSync(command, args, options)
    const branchAtStatusEnd = branch()
    statusAttempts += 1
    const switched = originalSpawnSync('git', ['-C', cwd, 'checkout', '-b', 'feature'],
      {windowsHide: true, encoding: 'utf8'})
    assert.equal(switched.status, 0, '测试准备：同提交切分支应成功')
    switches += 1
    statusEvidence = {
      args: [...args], cwd, branchBefore, branchAtStatusEnd,
      statusStdout: String(result.stdout ?? '')
    }
    return result
  }
  return originalSpawnSync(command, args, options)
} as typeof childProcess.spawnSync

const { inspectProjectRoot, reviewSharedReadonly } = await import('../src/isolation-policy.ts')
const { git } = await import('../src/git.ts')

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-shared-race-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Shared Race'])
  git(root, ['config', 'user.email', 'race@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'race\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

test('git status 读取期间同提交切分支时，复核不能返回旧分支的零差异结果', async t => {
  const root = project()
  try {
    const head = git(root, ['rev-parse', 'HEAD'])
    const tree = git(root, ['rev-parse', 'HEAD^{tree}'])
    const run = {isolation: 'shared-readonly', cwd: root, branch: 'main', base: head, isolationBase: head}
    const first = reviewSharedReadonly(root, run)
    assert.equal(first.revision, head + '/' + tree)
    assert.equal(first.stat, '')
    assert.equal(first.diff, '')

    let error: unknown
    pendingSwitch = true
    try {
      reviewSharedReadonly(root, run)
    } catch (caught) {
      error = caught
    } finally {
      pendingSwitch = false
    }
    if (statusAttempts === 0) {
      t.skip('当前运行器在同进程内预加载了隔离策略模块，无法在状态读取期间注入切分支；请使用默认多进程测试模式')
      return
    }
    assert.equal(statusAttempts, 1)
    assert.equal(switches, 1)
    // 证明注入确实落在 inspectProjectRoot 的 git status 调用窗口内：
    // 状态内容由旧分支 main 产出，调用返回前已切换，旧代码会沿用切换前的分支快照。
    const evidence = statusEvidence
    assert.ok(evidence)
    assert.ok(evidence.args.includes('status'))
    assert.ok(evidence.args.includes('--porcelain=v1'))
    assert.equal(path.resolve(evidence.cwd), path.resolve(root))
    assert.equal(evidence.branchBefore, 'main')
    assert.equal(evidence.branchAtStatusEnd, 'main')
    assert.equal(evidence.statusStdout, '', 'git status 应在旧分支上返回干净快照')

    assert.ok(error, '同提交切分支发生在状态读取期间时，复核必须发现变化而不是返回旧版本')
    assert.match((error as Error).message, /切换分支|分支或 HEAD 已变化|读取差异时已变化|无法核对/)
    assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'feature')

    // 切分支后的独立读取仍应给出当前真实分支；用户文件内容不受影响。
    const inspected = inspectProjectRoot(root)
    assert.equal(inspected.available, true)
    assert.equal(inspected.branch, 'feature')
    assert.equal(inspected.head, head)
    assert.equal(inspected.clean, true)
  } finally {
    childProcess.spawnSync = originalSpawnSync
    rmSync(root, {recursive: true, force: true, maxRetries: 20})
  }
})
