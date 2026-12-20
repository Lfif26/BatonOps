import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { initializePublication } from '../src/repository-verification.ts'
import type { RunContext } from '../src/contracts.ts'

type AdapterRun = (ctx: RunContext) => Promise<{text: string; sessionId?: string}>
type Gate = {promise: Promise<void>; open: () => void}

function gate(): Gate {
  let release = () => {}
  let opened = false
  const promise = new Promise<void>(resolve => { release = resolve })
  return {
    promise,
    open() {
      if (opened) return
      opened = true
      release()
    }
  }
}

async function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-role-flow-'))
  rmdirSync(root)
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Role Flow Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(path.join(root, 'README.md'), 'role flow fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

async function setup(run: AdapterRun, root?: string) {
  root = root ?? await project()
  const plugins = new Registry()
  plugins.modules.set('dsh', {
    id: 'dsh',
    title: 'Role Flow Test Adapter',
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
  }, '工单 ' + taskId + ' 进入 ' + status, status === 'done' ? 240_000 : 90_000)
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
    acceptance: 'feature.txt 内容为 worker feature，且由真实 Git 合入',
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
  assert.match(template.revision, /^[0-9a-f]{40}(?:[0-9a-f]{24})?\/[0-9a-f]{40}(?:[0-9a-f]{24})?$/,
    'AO_VERDICT 必须照录实际的 HEAD/TREE')
  return '复核真实工作树。\nAO_VERDICT ' + JSON.stringify({
    decision,
    revision: template.revision,
    evidence
  })
}

function childOf(core: Core, parentId: string, kind: string) {
  return core.store.tasks().find(task => task.parentId === parentId && task.kind === kind)
}

function runCount(core: Core, taskId: string) {
  return core.store.runs().filter(run => run.taskId === taskId).length
}

function read(cwd: string, file: string) {
  return readFileSync(path.join(cwd, file), 'utf8').replaceAll('\r\n', '\n')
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

async function cleanup(core: Core, root: string, gates: Gate[]) {
  for (const item of gates) item.open()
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

test('integrate：质量通过后 Git 通过，自动合入真实工作树且重复请求不重复执行角色', async t => {
  const root = await project()
  const reviewStarted = gate(), releaseReview = gate(), gitStarted = gate(), releaseGit = gate()
  const permissions: Record<string, string[]> = {worker: [], review: [], git: []}
  let workerCalls = 0, reviewCalls = 0, gitCalls = 0
  const {core} = await setup(async ctx => {
    const role = roleOf(ctx)
    permissions[role].push(String(ctx.profile.permissionMode))
    if (role === 'worker') {
      workerCalls += 1
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      assert.equal(read(ctx.cwd, 'feature.txt'), 'worker feature\n')
      reviewStarted.open()
      await releaseReview.promise
      return {
        text: verdict(ctx, 'pass', ['读取真实工作树 feature.txt', '检查质量角色以只读权限执行']),
        sessionId: 'review-session'
      }
    }
    if (role === 'git') {
      gitCalls += 1
      assert.equal(read(ctx.cwd, 'feature.txt'), 'worker feature\n')
      gitStarted.open()
      await releaseGit.promise
      return {
        text: verdict(ctx, 'pass', ['核对 main 目标 head 与授权版本', '检查 Git 角色工作树无改动']),
        sessionId: 'git-session'
      }
    }
    throw new Error('未预期的角色 ' + role)
  }, root)
  t.after(() => cleanup(core, root, [releaseReview, releaseGit]))

  await prepare(core)
  const initial = await core.request('assurance.state', {})
  assert.equal(initial.plan, null)
  assert.equal(initial.roles.find((role: any) => role.id === 'review')?.enabled, true)
  assert.equal(initial.roles.find((role: any) => role.id === 'git')?.enabled, true)

  const parent = await deliver(core, '角色验收自动合入')
  const parentRun = core.store.latest(parent.id)
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  const inspected = await core.request('task.review', {id: parent.id})
  assert.match(inspected.diff, /feature\.txt/)
  assert.match(inspected.revision, /^[0-9a-f]{40}(?:[0-9a-f]{24})?\/[0-9a-f]{40}(?:[0-9a-f]{24})?$/)

  const request = {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'integrate-real-worktree'
  }
  const first = await core.request('assurance.request', request)
  assert.equal(first.plan.integrate, true)
  assert.equal(first.plan.revision, inspected.revision)
  assert.equal(first.plan.targetHead, beforeHead)
  assert.deepEqual(Object.keys(first.plan.steps).sort(), ['git', 'review'])
  assert.equal(first.history.length, 1)
  assert.equal(first.history[0].roleId, 'review')
  assert.equal(first.history[0].status, 'pending')

  await eventually(() => reviewCalls === 1, '质量角色开始执行')
  const repeated = await core.request('assurance.request', request)
  assert.deepEqual(repeated.plan, first.plan)
  const refreshedRevision = core.store.task(parent.id).revision
  const repeatedAsNewAction = await core.request('assurance.request', {
    ...request,
    expectedRevision: refreshedRevision,
    requestId: 'integrate-real-worktree-again'
  })
  assert.equal(repeatedAsNewAction.plan.steps.review, first.plan.steps.review)
  assert.equal(repeatedAsNewAction.plan.steps.git, first.plan.steps.git)
  const quality = childOf(core, parent.id, 'review')
  assert.ok(quality)
  assert.equal(reviewCalls, 1)
  assert.equal(runCount(core, quality.id), 1)
  assert.equal(childOf(core, parent.id, 'git'), undefined)
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)

  releaseReview.open()
  try {
    await eventually(() => gitCalls === 1, '质量通过后 Git 角色开始执行')
  } catch (error) {
    const state = await core.request('assurance.state', {id: parent.id})
    const view = await core.request('workflow.view', {id: parent.id})
    const events = core.store.events().slice(-16).map(event => ({
      type: event.type,
      message: event.message,
      taskId: event.taskId,
      runId: event.runId
    }))
    throw new Error(String(error) + '\n' + JSON.stringify({state, view, events}, null, 2))
  }
  const gitChild = childOf(core, parent.id, 'git')
  assert.ok(gitChild)
  assert.equal(core.store.task(quality.id).status, 'done')
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  const qualityState = await core.request('assurance.state', {id: parent.id})
  assert.equal(qualityState.latest.review.decision, 'pass')
  assert.equal(qualityState.latest.git.status, 'pending')
  assert.equal(qualityState.latest.git.decision, null)

  const repeatedWhileGitRuns = await core.request('assurance.request', request)
  assert.equal(repeatedWhileGitRuns.plan.steps.git, first.plan.steps.git)
  assert.equal(reviewCalls, 1)
  assert.equal(gitCalls, 1)
  assert.equal(runCount(core, quality.id), 1)
  assert.equal(runCount(core, gitChild.id), 1)

  releaseGit.open()
  await waitTask(core, parent.id, 'done')
  const afterHead = git(root, ['rev-parse', 'HEAD'])
  assert.notEqual(afterHead, beforeHead)
  assert.equal(read(root, 'feature.txt'), 'worker feature\n')
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  const finalState = await core.request('assurance.state', {id: parent.id})
  assert.equal(finalState.plan.integrate, true)
  assert.equal(finalState.plan.runId, parentRun.id)
  assert.equal(finalState.plan.revision, inspected.revision)
  assert.equal(finalState.latest.review.decision, 'pass')
  assert.equal(finalState.latest.review.revision, inspected.revision)
  assert.equal(finalState.latest.git.decision, 'pass')
  assert.equal(finalState.latest.git.revision, inspected.revision)
  assert.equal(finalState.latest.git.targetHead, beforeHead)
  assert.equal(finalState.history.length, 2)
  assert.ok(finalState.latest.review.evidence.some((item: string) => /feature\.txt/.test(item)))
  assert.ok(finalState.latest.git.evidence.some((item: string) => /目标 head/.test(item)))
  assert.equal(core.store.task(quality.id).status, 'done')
  assert.equal(core.store.task(gitChild.id).status, 'done')
  assert.equal(workerCalls, 1)
  assert.equal(reviewCalls, 1)
  assert.equal(gitCalls, 1)
  assert.equal(runCount(core, quality.id), 1)
  assert.equal(runCount(core, gitChild.id), 1)
  assert.deepEqual(permissions.worker, ['workspace-write'])
  assert.deepEqual(permissions.review, ['read-only'])
  assert.deepEqual(permissions.git, ['read-only'])
  assert.equal(core.store.latest(quality.id).profile.permissionMode, 'read-only')
  assert.equal(core.store.latest(gitChild.id).profile.permissionMode, 'read-only')

  const afterCompletion = await core.request('assurance.request', request)
  assert.equal(afterCompletion.plan.steps.git, first.plan.steps.git)
  assert.equal(reviewCalls, 1)
  assert.equal(gitCalls, 1)
  assert.equal(core.store.tasks().filter(task => task.parentId === parent.id && task.kind === 'review').length, 1)
  assert.equal(core.store.tasks().filter(task => task.parentId === parent.id && task.kind === 'git').length, 1)
})

test('quality：质量退回时保留父工单与主分支，不自动执行 Git 或合入', async t => {
  const root = await project()
  let reviewCalls = 0, gitCalls = 0
  const {core} = await setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      return {
        text: verdict(ctx, 'changes', ['feature.txt 缺少验收所需的边界用例']),
        sessionId: 'review-changes'
      }
    }
    if (role === 'git') gitCalls += 1
    return {text: '不应执行 Git 角色', sessionId: 'unexpected-git'}
  }, root)
  t.after(() => cleanup(core, root, []))

  await prepare(core)
  const parent = await deliver(core, '质量退回')
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  const inspected = await core.request('task.review', {id: parent.id})
  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'quality-changes'
  })
  const state = await eventually(async () => {
    const value = await core.request('assurance.state', {id: parent.id})
    return value.latest.review?.decision === 'changes' && value.repairs?.length === 1 ? value : null
  }, '质量退回结论')

  assert.equal(state.plan.integrate, true)
  assert.equal(state.latest.review.revision, inspected.revision)
  assert.deepEqual(state.latest.review.evidence, ['feature.txt 缺少验收所需的边界用例'])
  assert.equal(core.store.task(state.latest.review.childTaskId).status, 'changes_requested')
  const repair = state.repairs[0]
  assert.equal(repair.runId, core.store.latest(parent.id).id)
  assert.equal(repair.revision, inspected.revision)
  assert.equal(repair.origin, state.latest.review.childTaskId)
  assert.match(repair.evidence, /feature\.txt 缺少验收所需的边界用例/)
  const repairTask = core.store.task(repair.id)
  assert.equal(repairTask.sourceTaskId, parent.id)
  assert.equal(repairTask.parentId, parent.id)
  assert.equal(repairTask.status, 'queued')
  assert.equal(repairTask.requested, 0)
  assert.match(repairTask.prompt, /feature\.txt 缺少验收所需的边界用例/)
  assert.match(repairTask.acceptance, /复现并修复问题/)
  assert.equal(runCount(core, repair.id), 0)
  assert.throws(() => core.store.latest(repair.id), /还没有执行记录/)
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  assert.equal(childOf(core, parent.id, 'git'), undefined)
  const repairEvents = core.store.events().filter(event =>
    event.type === 'assurance.repair' && event.data.childTaskId === repair.id)
  assert.equal(repairEvents.length, 1)
  assert.match(repairEvents[0].message, /待派发/)
  assert.equal(reviewCalls, 1)
  assert.equal(gitCalls, 0)
})

test('revision：授权后父工作树改版时，质量结论不能放行旧版本', async t => {
  const root = await project()
  const reviewStarted = gate(), releaseReview = gate()
  let reviewCalls = 0, gitCalls = 0
  const {core} = await setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      reviewStarted.open()
      await releaseReview.promise
      return {
        text: verdict(ctx, 'pass', ['复核授权时的父工单真实工作树']),
        sessionId: 'review-stale'
      }
    }
    if (role === 'git') gitCalls += 1
    return {text: '不应执行 Git 角色', sessionId: 'unexpected-git'}
  }, root)
  t.after(() => cleanup(core, root, [releaseReview]))

  await prepare(core)
  const parent = await deliver(core, '授权后改版')
  const parentRun = core.store.latest(parent.id)
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  const inspected = await core.request('task.review', {id: parent.id})
  const authorized = await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'revision-moves'
  })
  await eventually(() => reviewCalls === 1, '质量角色开始执行')

  writeFileSync(path.join(parentRun.cwd, 'feature.txt'), 'changed after authorization\n')
  releaseReview.open()
  const failed = await eventually(() => core.store.events().find(event =>
    event.type === 'workflow.failed' && /父工单已经变化/.test(event.message)), '改版拦截事件')
  assert.match(failed.message, /父工单已经变化/)

  const state = await core.request('assurance.state', {id: parent.id})
  const current = await core.request('task.review', {id: parent.id})
  assert.equal(state.latest.review.decision, 'pass')
  assert.equal(state.plan.revision, inspected.revision)
  assert.notEqual(current.revision, authorized.plan.revision)
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  assert.equal(childOf(core, parent.id, 'git'), undefined)
  assert.equal(gitCalls, 0)
})

test('target：授权后目标分支前移时，不把旧 head 的 Git 通过当成合并许可', async t => {
  const root = await project()
  const reviewStarted = gate(), releaseReview = gate()
  let reviewCalls = 0, gitCalls = 0
  const {core} = await setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      reviewStarted.open()
      await releaseReview.promise
      return {
        text: verdict(ctx, 'pass', ['复核授权时的父工单真实工作树']),
        sessionId: 'review-target'
      }
    }
    if (role === 'git') {
      gitCalls += 1
      return {
        text: verdict(ctx, 'pass', ['核对授权时的目标 head 与 Git 工作树']),
        sessionId: 'git-target'
      }
    }
    throw new Error('未预期的角色 ' + role)
  }, root)
  t.after(() => cleanup(core, root, [releaseReview]))

  await prepare(core)
  const parent = await deliver(core, '目标分支前移')
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'target-moves'
  })
  await eventually(() => reviewCalls === 1, '质量角色开始执行')

  writeFileSync(path.join(root, 'main-only.txt'), 'main advanced\n')
  git(root, ['add', 'main-only.txt'])
  git(root, ['commit', '-m', 'advance target while roles run'])
  const movedHead = git(root, ['rev-parse', 'HEAD'])
  assert.notEqual(movedHead, beforeHead)
  releaseReview.open()

  let failed
  try {
    failed = await eventually(() => core.store.events().find(event =>
      event.type === 'integration.blocked' && event.taskId === parent.id &&
      /目标分支已前移/.test(event.message)), '目标前移拦截事件')
  } catch (error) {
    const state = await core.request('assurance.state', {id: parent.id})
    const view = await core.request('workflow.view', {id: parent.id})
    const events = core.store.events().slice(-20).map(event => ({
      type: event.type,
      message: event.message,
      taskId: event.taskId,
      runId: event.runId
    }))
    throw new Error(String(error) + '\n' + JSON.stringify({
      task: core.store.task(parent.id),
      head: git(root, ['rev-parse', 'HEAD']),
      feature: existsSync(path.join(root, 'feature.txt')),
      state,
      view,
      events
    }, null, 2))
  }
  assert.match(failed.message, /目标分支已前移/)
  const state = await core.request('assurance.state', {id: parent.id})
  assert.equal(state.latest.review.decision, 'pass')
  assert.equal(state.latest.git.decision, 'pass')
  assert.notEqual(state.plan.targetHead, movedHead)
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), movedHead)
  assert.equal(read(root, 'main-only.txt'), 'main advanced\n')
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  assert.equal(reviewCalls, 1)
  assert.equal(gitCalls, 1)
})

test('quality mode：只请求质量验收，通过后也不自动合入', async t => {
  const root = await project()
  let reviewCalls = 0, gitCalls = 0
  const {core} = await setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      return {
        text: verdict(ctx, 'pass', ['检查真实工作树中的 feature.txt']),
        sessionId: 'review-quality-only'
      }
    }
    if (role === 'git') gitCalls += 1
    return {text: '不应执行 Git 角色', sessionId: 'unexpected-git'}
  }, root)
  t.after(() => cleanup(core, root, []))

  await prepare(core)
  const parent = await deliver(core, '仅质量验收')
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  const verified = await core.request('task.review', {id: parent.id})
  await core.request('task.verify', {id: parent.id, revision: verified.revision, passed: true, summary: '在同一来源版本核对 feature.txt'})
  const requested = await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'quality',
    requestId: 'quality-only'
  })
  assert.equal(requested.plan.integrate, false)
  assert.deepEqual(Object.keys(requested.plan.steps), ['review'])

  const state = await eventually(async () => {
    const value = await core.request('assurance.state', {id: parent.id})
    return value.latest.review?.decision === 'pass' ? value : null
  }, '仅质量验收通过')
  const quality = childOf(core, parent.id, 'review')
  assert.ok(quality)
  await eventually(() => core.store.task(quality.id).status === 'done', '质量子工单自动完成')
  assert.ok(core.store.task(quality.id).prompt.includes('在同一来源版本核对 feature.txt'))
  await core.request('policy.save', {autoMerge: true})
  await core.request('task.verify', {id: parent.id, revision: verified.revision, passed: true, summary: '重复登记该版本的测试'})

  assert.equal(state.plan.integrate, false)
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  assert.equal(childOf(core, parent.id, 'git'), undefined)
  assert.equal(reviewCalls, 1)
  assert.equal(gitCalls, 0)
  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'quality',
    requestId: 'quality-only'
  })
  assert.equal(reviewCalls, 1)
  assert.equal(runCount(core, quality.id), 1)
})

test('repair：退回后派发返工并只更新父工作树，新版本复核通过后由 Git 合入', async t => {
  const root = await project()
  const releaseGit = gate()
  let workerCalls = 0, reviewCalls = 0, gitCalls = 0
  const {core} = await setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      workerCalls += 1
      if (ctx.prompt.includes('修复来源工单')) {
        assert.equal(read(ctx.cwd, 'feature.txt'), 'worker feature\n',
          '返工必须从父工单的未提交快照开始')
        writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\nrepair verified\n')
        return {text: '已在继承的父工单快照中完成返工', sessionId: 'repair-session'}
      }
      assert.equal(workerCalls, 1)
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'worker-session'}
    }
    if (role === 'review') {
      reviewCalls += 1
      if (reviewCalls === 1) {
        assert.equal(read(ctx.cwd, 'feature.txt'), 'worker feature\n')
        return {
          text: verdict(ctx, 'changes', ['feature.txt 缺少返工后才具备的验证记录']),
          sessionId: 'review-changes'
        }
      }
      assert.equal(reviewCalls, 2)
      assert.equal(read(ctx.cwd, 'feature.txt'), 'worker feature\nrepair verified\n')
      return {
        text: verdict(ctx, 'pass', ['新 revision 已包含 repair verified 验证记录']),
        sessionId: 'review-recheck-pass'
      }
    }
    if (role === 'git') {
      gitCalls += 1
      assert.equal(gitCalls, 1)
      assert.equal(read(ctx.cwd, 'feature.txt'), 'worker feature\nrepair verified\n')
      await releaseGit.promise
      return {
        text: verdict(ctx, 'pass', ['核对新 revision 与未前移的 main 目标 head']),
        sessionId: 'git-repair-pass'
      }
    }
    throw new Error('未预期的角色 ' + role)
  }, root)
  t.after(() => cleanup(core, root, [releaseGit]))

  await prepare(core)
  const parent = await deliver(core, '返工闭环')
  const parentRun = core.store.latest(parent.id)
  const beforeHead = git(root, ['rev-parse', 'HEAD'])
  const inspected = await core.request('task.review', {id: parent.id})
  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'repair-first-review'
  })

  const changed = await eventually(async () => {
    const value = await core.request('assurance.state', {id: parent.id})
    return value.latest.review?.decision === 'changes' && value.repairs?.length === 1 ? value : null
  }, '首次质量退回并生成返工单')
  const firstChanges = changed.latest.review
  const repair = changed.repairs[0]
  const repairTask = core.store.task(repair.id)
  assert.equal(firstChanges.revision, inspected.revision)
  assert.deepEqual(firstChanges.evidence, ['feature.txt 缺少返工后才具备的验证记录'])
  assert.equal(repairTask.status, 'queued')
  assert.equal(repairTask.requested, 0)
  assert.equal(runCount(core, repair.id), 0)
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)

  const inherited = core.store.get('workflow.base.' + repair.id)
  assert.ok(inherited)
  assert.equal(inherited.start, inherited.base)
  assert.equal(git(root, ['rev-parse', inherited.start + '^{tree}']), inspected.tree)
  assert.equal(git(root, ['rev-parse', inherited.start + '^']), beforeHead)

  await core.request('task.dispatch', {id: repair.id})
  await waitTask(core, repair.id, 'review')
  const repairRun = core.store.latest(repair.id)
  assert.notEqual(repairRun.cwd, parentRun.cwd)
  assert.equal(repairRun.base, inherited.start)
  assert.equal(git(root, ['rev-parse', repairRun.base + '^{tree}']), inspected.tree)
  assert.equal(read(repairRun.cwd, 'feature.txt'), 'worker feature\nrepair verified\n')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)

  const repairReview = await core.request('task.review', {id: repair.id})
  await core.request('task.accept', {
    id: repair.id,
    revision: repairReview.revision,
    summary: '返工结果只合并回父工单工作树'
  })
  assert.equal(core.store.task(repair.id).status, 'done')
  assert.equal(core.store.task(parent.id).status, 'review')
  assert.equal(read(parentRun.cwd, 'feature.txt'), 'worker feature\nrepair verified\n')
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  const rechecked = await core.request('task.review', {id: parent.id})
  assert.notEqual(rechecked.revision, inspected.revision)
  await core.request('assurance.request', {
    id: parent.id,
    expectedRevision: core.store.task(parent.id).revision,
    mode: 'integrate',
    requestId: 'repair-recheck'
  })
  const qualified = await eventually(async () => {
    const value = await core.request('assurance.state', {id: parent.id})
    return value.latest.review?.decision === 'pass' && value.latest.review.revision === rechecked.revision
      ? value : null
  }, '新 revision 质量复核通过')
  assert.equal(qualified.plan.revision, rechecked.revision)
  const qualityPrompt = core.store.task(qualified.latest.review.childTaskId).prompt
  assert.ok(qualityPrompt.includes('同一文件树上的返工验收 ' + repair.id))
  assert.ok(qualityPrompt.includes('文件树 ' + rechecked.tree))
  assert.ok(qualityPrompt.includes('返工结果只合并回父工单工作树'))
  assert.equal(qualified.repairs.length, 1)
  assert.equal(core.store.task(repair.id).status, 'done')
  assert.ok(qualified.history.some((item: any) => item.id === firstChanges.id &&
    item.decision === 'changes' && item.revision === inspected.revision))
  assert.equal(qualified.history.filter((item: any) => item.roleId === 'review').length, 2)
  assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)

  await eventually(() => gitCalls === 1, '新版本 Git 角色开始执行')
  releaseGit.open()
  await waitTask(core, parent.id, 'done')
  const afterHead = git(root, ['rev-parse', 'HEAD'])
  assert.notEqual(afterHead, beforeHead)
  assert.equal(read(root, 'feature.txt'), 'worker feature\nrepair verified\n')
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '')

  const finalState = await core.request('assurance.state', {id: parent.id})
  assert.equal(finalState.plan.revision, rechecked.revision)
  assert.equal(finalState.latest.review.decision, 'pass')
  assert.equal(finalState.latest.git.decision, 'pass')
  assert.equal(finalState.latest.git.targetHead, beforeHead)
  assert.ok(finalState.history.some((item: any) => item.id === firstChanges.id && item.decision === 'changes'))
  assert.equal(core.store.task(firstChanges.childTaskId).status,'superseded')
  await core.request('task.dispatch',{id:firstChanges.childTaskId})
  assert.equal(runCount(core,firstChanges.childTaskId),1)
  assert.equal(workerCalls, 2)
  assert.equal(reviewCalls, 2)
  assert.equal(gitCalls, 1)
})
