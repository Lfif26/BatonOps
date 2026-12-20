import test from 'node:test'
import assert from 'node:assert/strict'
import {initializePublication} from '../src/repository-verification.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { RepairLimitReachedError } from '../src/repair-limits.ts'
import type { RunContext } from '../src/contracts.ts'

async function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-repair-flow-'))
  await initializePublication(root, {allowExistingEmptyDir: true})
  git(root, ['config', 'user.name', 'AO Repair Flow Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(path.join(root, 'README.md'), 'repair flow fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function setup(run: (ctx: RunContext) => Promise<{text: string; sessionId?: string}>, root: string) {
  const plugins = new Registry()
  plugins.modules.set('dsh', {
    id: 'dsh',
    title: 'Repair Limit Test Adapter',
    probe: async () => ({available: true, capabilities: []}),
    run
  })
  return {core: new Core(root, plugins), root}
}

async function eventually<T>(read: () => T | Promise<T>, label: string, timeoutMs = 90000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (value) return value
    } catch {
      // A task or run may be between the persistent writes that establish the expected state.
    }
    await delay(20)
  }
  throw new Error('等待 ' + label + ' 超时')
}

async function waitTask(core: Core, taskId: string, status: string) {
  return eventually(() => {
    const task = core.store.task(taskId)
    if (task.status === 'failed' || task.status === 'cancelled') {
      throw new Error('工单在到达 ' + status + ' 前变为 ' + task.status)
    }
    return task.status === status ? task : null
  }, '工单 ' + taskId + ' 进入 ' + status)
}

async function prepare(core: Core) {
  await core.request('policy.save', {autoQualityReview: false})
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'dsh'})
  await core.request('module.save', {id: 'git', enabled: true, profileId: 'dsh'})
}

async function deliver(core: Core, title: string) {
  const task = await core.request('task.create', {
    title,
    prompt: '在真实工作树创建 feature.txt',
    acceptance: 'feature.txt 由真实 Git 合入',
    profileId: 'dsh'
  })
  await core.request('task.dispatch', {id: task.id})
  return waitTask(core, task.id, 'review')
}

function roleOf(ctx: RunContext) {
  return ctx.profile.role?.id ?? 'worker'
}

function verdict(ctx: RunContext, decision: 'pass' | 'changes' | 'blocked', evidence: string[]) {
  const line = ctx.prompt.replaceAll('\r\n', '\n').trimEnd().split('\n')
    .map(item => item.trim()).findLast(item => item.startsWith('AO_VERDICT '))
  assert.ok(line, '角色指令必须包含 AO_VERDICT 模板')
  const template = JSON.parse(line.slice('AO_VERDICT '.length))
  return '复核真实工作树。\nAO_VERDICT ' + JSON.stringify({decision, revision: template.revision, evidence})
}

function read(cwd: string, file: string) {
  return readFileSync(path.join(cwd, file), 'utf8').replaceAll('\r\n', '\n')
}

function runCount(core: Core, taskId: string) {
  return core.store.runs().filter(run => run.taskId === taskId).length
}

async function removeTempDir(root: string) {
  let lastError: unknown
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      rmSync(root, {recursive: true, force: true, maxRetries: 4, retryDelay: 50})
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error
      lastError = error
      await delay(Math.min(250, 50 * (attempt + 1)))
    }
  }
  throw lastError
}

async function cleanup(core: Core, root: string) {
  if (core.store.db.isOpen) {
    let closed = false
    let finishIdle = () => {}
    const idle = new Promise<void>(resolve => { finishIdle = resolve })
    core.onIdleClose = () => {
      closed = true
      try { if (core.store.db.isOpen) core.store.db.close() } catch {}
      finishIdle()
    }
    try { await core.request('shutdown', {mode: 'stop'}) } catch {}
    await Promise.race([
      eventually(() => closed && core.live.size === 0, '测试 Core 收尾', 15000).then(() => idle),
      delay(15000)
    ])
    try { if (core.store.db.isOpen) core.store.db.close() } catch {}
  }
  await removeTempDir(root)
}

async function stateWith(core: Core, parentId: string, expected: (state: any) => boolean, label: string) {
  return eventually(async () => {
    const state = await core.request('assurance.state', {id: parentId})
    return expected(state) ? state : null
  }, label)
}

async function acceptRepair(core: Core, parentId: string) {
  const changed = await stateWith(core, parentId,
    (state) => state.latest.review?.decision === 'changes' && state.repairs?.length,
    '质量退回并生成返工单')
  const repair = changed.repairs[0]
  await core.request('task.dispatch', {id: repair.id})
  await waitTask(core, repair.id, 'review')
  const inspected = await core.request('task.review', {id: repair.id})
  await core.request('task.accept', {
    id: repair.id,
    revision: inspected.revision,
    summary: '返工只合并回父工单工作树'
  })
  await waitTask(core, repair.id, 'done')
  return changed
}

test('真实 Core.request：三次连续退回阻断新复核和同版重试，单次放行只落盘一次', async t => {
  const root = await project()
  let workerCalls = 0, reviewCalls = 0
  const {core} = setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      workerCalls += 1
      if (ctx.prompt.includes('修复来源工单')) {
        const current = read(ctx.cwd, 'feature.txt')
        writeFileSync(path.join(ctx.cwd, 'feature.txt'), current + 'repair ' + workerCalls + '\n')
        return {text: '返工已写入真实工作树', sessionId: 'repair-' + workerCalls}
      }
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      return {
        text: verdict(ctx, 'changes', ['第 ' + reviewCalls + ' 次复核仍缺少边界测试']),
        sessionId: 'review-' + reviewCalls
      }
    }
    throw new Error('未预期的角色 ' + role)
  }, root)
  t.after(() => cleanup(core, root))

  await prepare(core)
  const parent = await deliver(core, '真实熔断闭环')
  const parentRun = core.store.latest(parent.id)
  for (let round = 1; round <= 2; round += 1) {
    const before = await core.request('assurance.state', {id: parent.id})
    assert.equal(before.repairLimit.count, round - 1)
    await core.request('assurance.request', {
      id: parent.id,
      expectedRevision: core.store.task(parent.id).revision,
      mode: 'quality',
      requestId: 'quality-' + round
    })
    const changed = await acceptRepair(core, parent.id)
    assert.equal(changed.repairLimit.count, round)
    assert.equal(reviewCalls, round)
  }

  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'quality',
    requestId: 'quality-3'
  })
  const blocked = await stateWith(core, parent.id,
    (state) => state.latest.review?.decision === 'changes' && state.repairLimit.count === 3,
    '第三次质量退回')
  assert.equal(blocked.repairLimit.blocked, true)
  assert.equal(blocked.repairLimit.needsConfirmation, true)
  assert.equal(blocked.repairLimit.limit, 3)
  const latestReview = blocked.latest.review
  assert.equal(latestReview.decision, 'changes')
  assert.ok(blocked.repairs.length)
  await assert.rejects(core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'quality',
    requestId: 'quality-blocked'
  }), (error: any) => error instanceof RepairLimitReachedError)
  assert.equal(reviewCalls, 3)
  assert.equal(runCount(core, latestReview.childTaskId), 1)

  await assert.rejects(core.request('assurance.retry', {
    id: latestReview.childTaskId,
    expectedRevision: core.store.task(latestReview.childTaskId).revision,
    requestId: 'retry-blocked'
  }), (error: any) => error instanceof RepairLimitReachedError)
  assert.equal(runCount(core, latestReview.childTaskId), 1)

  const seen = await core.request('assurance.state', {id: parent.id})
  await core.request('assurance.retry', {
    id: latestReview.childTaskId,
    expectedRevision: core.store.task(latestReview.childTaskId).revision,
    requestId: 'retry-once',
    repairOverride: {acknowledged: true, revision: seen.repairLimit.revision, note: '确认重试一次'}
  })
  await eventually(() => reviewCalls === 4, '同版重试真实执行')
  await eventually(() => core.store.task(latestReview.childTaskId).status === 'changes_requested',
    '同版重试返回退回结论')
  assert.equal(runCount(core, latestReview.childTaskId), 2)
  assert.equal(core.store.events().filter((event: any) =>
    event.type === 'repair.limit.override' && event.data.requestId === 'retry-once').length, 1)
  assert.equal(core.store.events().filter((event: any) =>
    event.type === 'repair.limit.overrideUsed' && event.data.requestId === 'retry-once').length, 1)

  const replay = await core.request('assurance.retry', {
    id: latestReview.childTaskId,
    expectedRevision: core.store.task(latestReview.childTaskId).revision,
    requestId: 'retry-once',
    repairOverride: {acknowledged: true, revision: seen.repairLimit.revision, note: '重复请求'}
  })
  assert.equal(replay.id, latestReview.childTaskId)
  assert.equal(runCount(core, latestReview.childTaskId), 2)
  assert.equal(core.store.events().filter((event: any) =>
    event.type === 'repair.limit.override' && event.data.requestId === 'retry-once').length, 1)

  await acceptRepair(core, parent.id)
  writeFileSync(path.join(parentRun.cwd, 'manual-review-note.txt'), 'seen version\n')
  await assert.rejects(core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'quality',
    requestId: 'quality-stale',
    repairOverride: {acknowledged: true, revision: seen.repairLimit.revision, note: '旧版'}
  }), /交付版本已变化/)
  assert.equal(reviewCalls, 4)
})

test('真实 Core.request：项目调高上限后恢复，质量转 Git 不重复执行质量角色', async t => {
  const root = await project()
  let workerCalls = 0, reviewCalls = 0, gitCalls = 0
  let passQuality = false
  const {core} = setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      workerCalls += 1
      if (ctx.prompt.includes('修复来源工单')) {
        const current = read(ctx.cwd, 'feature.txt')
        writeFileSync(path.join(ctx.cwd, 'feature.txt'), current + 'repair ' + workerCalls + '\n')
        return {text: '返工已写入真实工作树', sessionId: 'repair-' + workerCalls}
      }
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      return {
        text: verdict(ctx, passQuality ? 'pass' : 'changes',
          [passQuality ? '边界测试和真实工作树已核对' : '第 ' + reviewCalls + ' 次复核仍缺少边界测试']),
        sessionId: 'review-' + reviewCalls
      }
    }
    if (role === 'git') {
      gitCalls += 1
      return {text: verdict(ctx, 'pass', ['核对目标 head 和冲突']), sessionId: 'git-' + gitCalls}
    }
    throw new Error('未预期的角色 ' + role)
  }, root)
  t.after(() => cleanup(core, root))

  await prepare(core)
  const parent = await deliver(core, '调高上限后合并')
  for (let round = 1; round <= 3; round += 1) {
    await core.request('assurance.request', {
      id: parent.id,
      expectedRevision: core.store.task(parent.id).revision,
      mode: 'quality',
      requestId: 'relax-quality-' + round
    })
    await acceptRepair(core, parent.id)
  }
  const snapshot = await core.request('snapshot')
  await core.request('policy.save', {
    expectedRevision: snapshot.project.policy.revision,
    maxRepairRounds: 4
  })
  assert.equal((await core.request('snapshot')).project.policy.maxRepairRounds, 4)

  passQuality = true
  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'quality',
    requestId: 'relax-quality-4'
  })
  const passed = await stateWith(core, parent.id,
    (state) => state.latest.review?.decision === 'pass', '第四次质量复核通过')
  await eventually(() => {
    const child = core.store.task(passed.latest.review.childTaskId)
    const steps = JSON.parse(String(core.store.task(parent.id).workflow ?? '[]'))
    return child.status === 'done' && steps.some((step: any) =>
      step.childTaskId === child.id && ['done', 'accepted', 'passed', 'completed'].includes(step.status))
  }, '第四次质量子工单完成并同步流程')
  assert.equal(passed.repairLimit.count, 0)
  assert.equal(passed.repairLimit.passed, true)
  assert.equal(reviewCalls, 4)
  assert.equal(gitCalls, 0)

  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'relax-integrate'
  })
  await waitTask(core, parent.id, 'done')
  assert.equal(reviewCalls, 4)
  assert.equal(gitCalls, 1)
  assert.equal(existsSync(path.join(root, 'feature.txt')), true)
})
