import test from 'node:test'
import assert from 'node:assert/strict'
import {initializePublication} from '../src/repository-verification.ts'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { autoQualityReview } from '../src/quality-auto.ts'
import type { RunContext } from '../src/contracts.ts'

async function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-quality-auto-'))
  await initializePublication(root, {allowExistingEmptyDir: true})
  git(root, ['config', 'user.name', 'AO Quality Auto Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(path.join(root, 'README.md'), 'quality auto fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function adapter(run: (ctx: RunContext) => Promise<{text: string; sessionId?: string}>, extra: any = {}) {
  return {
    id: 'dsh',
    title: 'Quality Auto Test Adapter',
    probe: async () => ({available: true, capabilities: []}),
    run,
    ...extra
  }
}

function setup(run: (ctx: RunContext) => Promise<{text: string; sessionId?: string}>, root: string, extra: any = {}) {
  const plugins = new Registry()
  plugins.modules.set('dsh', adapter(run, extra))
  return {plugins, core: new Core(root, plugins)}
}

function roleOf(ctx: RunContext) {
  return ctx.profile.role?.id ?? 'worker'
}

function verdict(ctx: RunContext, decision: 'pass' | 'changes' | 'blocked', evidence: string[]) {
  const line = ctx.prompt.replaceAll('\r\n', '\n').trimEnd().split('\n')
    .map(item => item.trim()).findLast(item => item.startsWith('AO_VERDICT '))
  assert.ok(line, '角色指令必须包含 AO_VERDICT 模板')
  const template = JSON.parse(line.slice('AO_VERDICT '.length))
  assert.match(template.revision, /^[0-9a-f]{40}(?:[0-9a-f]{24})?\/[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
  return '复核真实工作树。\nAO_VERDICT ' + JSON.stringify({decision, revision: template.revision, evidence})
}

async function eventually<T>(read: () => T | null | undefined, label: string, timeoutMs = 90000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = read()
      if (value) return value
    } catch {
      // A database row may be between the writes that establish the expected state.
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
  await core.request('policy.save', {manualAcceptance: true})
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'dsh'})
  await core.request('module.save', {id: 'git', enabled: true, profileId: 'dsh'})
}

function childOf(core: Core, parentId: string, kind: string) {
  return core.store.tasks().find(task => task.parentId === parentId && task.kind === kind)
}

async function close(core: Core) {
  if (!core.store.db.isOpen) return
  let idle = false
  core.onIdleClose = () => { idle = true }
  await core.request('shutdown', {mode: 'stop'})
  await eventually(() => idle && core.live.size === 0, '测试 Core 完成收尾', 15000)
  core.store.db.close()
}

async function cleanup(cores: Core[], root: string) {
  for (const core of cores) await close(core)
  rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100})
}

test('显式关闭；启用后只送新交付，重开不重复，质量通过也不授予 Git 合并', async t => {
  const root = await project()
  const baseHead = git(root, ['rev-parse', 'HEAD'])
  let workerCalls = 0, reviewCalls = 0, gitCalls = 0
  const {plugins, core} = setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      workerCalls += 1
      writeFileSync(path.join(ctx.cwd, 'feature-' + workerCalls + '.txt'), 'worker ' + workerCalls + '\n')
      return {text: '已创建交付 ' + workerCalls, sessionId: 'worker-' + workerCalls}
    }
    if (role === 'review') {
      reviewCalls += 1
      return {text: verdict(ctx, 'pass', ['核对真实工作树与本次交付文件']), sessionId: 'review-' + reviewCalls}
    }
    if (role === 'git') {
      gitCalls += 1
      throw new Error('自动质量审查不应派发 Git 角色')
    }
    throw new Error('未预期的角色 ' + role)
  }, root)
  const cores: Core[] = [core]
  t.after(() => cleanup(cores, root))

  await prepare(core)
  assert.equal(core.snapshot().project.policy.autoQualityReview, true)
  await core.request('policy.save', {autoQualityReview: false})
  assert.equal(core.snapshot().project.policy.autoQualityReview, false)

  const oldTask = await core.request('task.create', {
    title: '启用前的交付', prompt: '创建 feature-1.txt', acceptance: '质量审查通过', profileId: 'dsh'
  })
  await core.request('task.dispatch', {id: oldTask.id})
  await waitTask(core, oldTask.id, 'review')
  assert.equal(childOf(core, oldTask.id, 'review'), undefined)
  assert.equal(reviewCalls, 0)

  const saved = await core.request('policy.save', {autoQualityReview: true})
  assert.equal(saved.autoQualityReview, true)
  assert.ok(Number(saved.autoQualityReviewSinceSeq) > 0)
  assert.ok(saved.autoQualityReviewSince)

  await close(core)
  const reopened = new Core(root, plugins)
  cores.push(reopened)
  reopened.schedule()
  await delay(400)
  assert.equal(childOf(reopened, oldTask.id, 'review'), undefined, '启用前已进入验收的交付不应被补送')
  assert.equal(reviewCalls, 0)

  const newTask = await reopened.request('task.create', {
    title: '启用后的普通子工单交付', prompt: '创建 feature-2.txt', acceptance: '质量审查通过', profileId: 'dsh'
  })
  await reopened.request('task.update', {id:newTask.id,expectedRevision:newTask.revision,parentId:oldTask.id})
  assert.equal(reopened.store.task(newTask.id).parentId, oldTask.id)
  await reopened.request('task.dispatch', {id: newTask.id})
  await waitTask(reopened, newTask.id, 'review')
  const quality = await eventually(() => childOf(reopened, newTask.id, 'review'), '自动质量角色工单')
  await eventually(() => {
    const child = childOf(reopened, newTask.id, 'review')
    return child?.status === 'done' ? child : null
  }, '自动质量角色通过并验收')

  const plan = reopened.store.get('assurance.plan.' + newTask.id)
  assert.equal(plan.integrate, false)
  assert.deepEqual(Object.keys(plan.steps), ['review'])
  assert.equal(reopened.store.task(newTask.id).status, 'review')
  assert.equal(git(root, ['rev-parse', 'HEAD']), baseHead)
  assert.equal(existsSync(path.join(root, 'feature-2.txt')), false)
  assert.equal(gitCalls, 0)
  assert.equal(childOf(reopened, quality.id, 'review'), undefined)

  const state = await reopened.request('assurance.state', {id: newTask.id})
  assert.equal(state.latest.review.decision, 'pass')
  assert.equal(state.plan.integrate, false)
  const requested = reopened.store.events(0, newTask.id, 1000)
    .filter(event => event.type === 'quality.auto.requested')
  assert.equal(requested.length, 1)
  assert.match(requested[0].message, /不授予 Git 合并/)

  const repeatedAdvance: string[] = []
  const repeated = autoQualityReview(reopened.store, newTask.id, 'recovery', {
    advance: id => { repeatedAdvance.push(id); return null }
  })
  assert.equal(repeated.status, 'requested')
  assert.equal(repeated.childTaskId, quality.id)
  assert.deepEqual(repeatedAdvance, [])

  const childRuns = reopened.store.runs().filter(run => run.taskId === quality.id).length
  await close(reopened)
  const final = new Core(root, plugins)
  cores.push(final)
  final.schedule()
  await delay(400)
  assert.equal(final.store.tasks().filter(task => task.parentId === newTask.id && task.kind === 'review').length, 1)
  assert.equal(final.store.runs().filter(run => run.taskId === quality.id).length, childRuns)
  assert.equal(final.store.events(0, newTask.id, 1000)
    .filter(event => event.type === 'quality.auto.requested').length, 1)
  assert.equal(reviewCalls, 1)
})

test('原生同步取回的交付也自动送质量审查', async t => {
  const root = await project()
  let reviewCalls = 0
  let workerCalls = 0
  const {core} = setup(async ctx => {
    const role = roleOf(ctx)
    if (role === 'worker') {
      workerCalls += 1
      ctx.emit({type: 'session', sessionId: 'native-worker', message: 'ready'})
      throw Object.assign(new Error('quota blocked'), {code: 'QUOTA'})
    }
    if (role === 'review') {
      reviewCalls += 1
      return {text: verdict(ctx, 'pass', ['核对原生同步后的真实工作树']), sessionId: 'native-review'}
    }
    throw new Error('未预期的角色 ' + role)
  }, root, {
    readCompletedNativeTurn: async () => ({turnId: 'native-turn', text: '原生会话中手动完成的交付'})
  })
  t.after(() => cleanup([core], root))

  await prepare(core)
  await core.request('policy.save', {autoQualityReview: true})
  const task = await core.request('task.create', {
    title: '原生交付自动审查', prompt: '原生会话完成交付', acceptance: '质量审查通过', profileId: 'dsh'
  })
  await core.request('task.dispatch', {id: task.id})
  await waitTask(core, task.id, 'blocked')
  const source = core.store.latest(task.id)
  await core.request('run.sync', {id: source.id})
  assert.equal(core.store.task(task.id).status, 'review')

  await eventually(() => childOf(core, task.id, 'review'), '原生交付的质量角色工单')
  await eventually(() => {
    const child = childOf(core, task.id, 'review')
    return child?.status === 'done' ? child : null
  }, '原生交付的质量角色通过')

  assert.equal(workerCalls, 1)
  assert.equal(reviewCalls, 1)
  const plan = core.store.get('assurance.plan.' + task.id)
  assert.equal(plan.integrate, false)
  assert.deepEqual(Object.keys(plan.steps), ['review'])
  assert.equal(core.store.task(task.id).status, 'review')
})

test('GA-UX 默认自动审查不借用 Worker；绑定配置后只处理新交付且不多次派单', async t => {
  const root = await project()
  let reviews = 0
  const {core} = setup(async ctx => {
    if (roleOf(ctx) === 'review') {
      reviews++
      return {text:verdict(ctx,'pass',['核对本次交付']),sessionId:'bound-review'}
    }
    assert.equal(roleOf(ctx),'worker')
    writeFileSync(path.join(ctx.cwd,'answer.txt'),'answer\n')
    return {text:'提交文件',sessionId:'worker-' + ctx.cwd.length}
  }, root)
  t.after(() => cleanup([core],root))
  await core.request('policy.save', {manualAcceptance: true})
  const deliver = async (title:string) => {
    const task = await core.request('task.create',{title,prompt:'写入 answer.txt',acceptance:'核对文件',profileId:'dsh'})
    await core.request('task.dispatch',{id:task.id})
    await waitTask(core,task.id,'review')
    return task.id
  }
  const prior = await deliver('未绑定审查配置')
  const recover = () => autoQualityReview(core.store,prior,'recovery',{advance:() => assert.fail('不能补派')})
  assert.equal(recover().status,'not-activated')
  assert.equal(reviews,0)
  await core.request('module.save',{id:'review',profileId:'dsh'})
  assert.equal(recover().status,'skipped')
  assert.equal(childOf(core,prior,'review'),undefined)
  const next = await deliver('绑定后新交付')
  await eventually(() => childOf(core,next,'review')?.status === 'done' ? true : null, '默认审查完成')
  assert.equal(reviews,1)
  assert.equal(childOf(core,next,'git'),undefined)
})
