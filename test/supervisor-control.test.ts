import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedCommand, viewCommand } from '../desktop/bridge.mjs'
import { openSupervisorRoute } from '../desktop/intervention-main.mjs'
import type { Adapter, RunContext } from '../src/contracts.ts'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { Registry } from '../src/registry.ts'
import { Store } from '../src/store.ts'
import type { TransitionControl } from '../src/transition-control.ts'
import {
  SUPERVISOR_CONTROL_OPERATION_PREFIX,
  SUPERVISOR_CONTROL_OWNED_KEY,
  SUPERVISOR_LIFECYCLE_KEY
} from '../src/supervisor-control.ts'

const bindingKey = 'supervisor'
const at = '2026-11-20T10:00:00.000Z'

async function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-supervisor-control-'))
  rmdirSync(root)
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'Supervisor fixture\n')
  git(root, ['add', 'README.md'])
  const tree = git(root, ['write-tree'])
  const commit = git(root, ['commit-tree', tree, '-m', 'fixture baseline'])
  git(root, ['update-ref', 'refs/heads/main', commit])
  return root
}

type Result = Awaited<ReturnType<Adapter['run']>>

function harness(confirmOnStart = true, abortBarrier?: Promise<void>) {
  const attempts: {
    ctx: RunContext
    sessionId: string
    sent: string[]
    finish(sessionId?: string): void
    fail(error: Error): void
    emit(sessionId: string, type?: 'session' | 'activity'): void
  }[] = []
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh',
    title: 'Fixture DSH',
    probe: async () => ({available: true, capabilities: []}),
    readCompletedNativeTurn: async () => ({text: 'Recovered fixture result', turnId: 'fixture-turn'}),
    run: async ctx => {
      const done = Promise.withResolvers<Result>()
      const sessionId = 'native-fixture-' + (attempts.length + 1)
      const sent: string[] = []
      const attempt = {
        ctx, sessionId, sent,
        finish: (id?: string) => done.resolve({text: 'Fixture completed', ...(id ? {sessionId: id} : {})}),
        fail: done.reject,
        emit: (id: string, type: 'session' | 'activity' = 'session') =>
          ctx.emit({type, sessionId: id, message: 'Fixture ' + type})
      }
      attempts.push(attempt)
      ctx.bind({send: async text => { sent.push(text) }})
      const abort = async () => {
        if (abortBarrier) await abortBarrier
        done.reject(Object.assign(Error('Fixture cancelled'), {code: 'CANCELLED'}))
      }
      if (ctx.signal.aborted) abort()
      else ctx.signal.addEventListener('abort', abort, {once: true})
      if (confirmOnStart && !ctx.signal.aborted) attempt.emit(sessionId)
      return done.promise.finally(() => ctx.signal.removeEventListener('abort', abort))
    }
  })
  return {registry, attempts}
}

async function waitFor<T>(read: () => T | Promise<T>, message: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 60_000
  do {
    const value = await read()
    if (value) return value
    await delay(20)
  } while (Date.now() < deadline)
  throw Error(message)
}

async function setup(t: TestContext, confirmOnStart = true, root?: string, abortBarrier?: Promise<void>) {
  root = root ?? await project()
  const fixture = harness(confirmOnStart, abortBarrier)
  const core = new Core(root, fixture.registry)
  t.after(async () => {
    try {
      // Cancel through the real RPC so pending checkout and adapter runs both drain.
      for (const run of (await snapshot(core)).runs) {
        if (run.live) await core.request('task.cancel', {id: run.taskId, expectedRunId: run.id})
      }
      await waitFor(async () => (await core.request('ping', {})).active === 0, 'Fixture runs did not drain')
    } finally {
      core.store.db.close()
      await rm(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100})
    }
  })
  await core.request('project.settings', {defaultProfileId: 'dsh', concurrency: 2})
  return {core, ...fixture}
}

function seed(root: string, write: (store: Store) => void) {
  const store = new Store(root)
  try { store.transaction(() => write(store)) } finally { store.db.close() }
}

const state = (core: Core) => core.request('supervisor.state', {})
const snapshot = (core: Core) => core.request('snapshot', {})

function expected(view: any) {
  return {
    expectedSessionId: view.current?.id ?? null,
    expectedBindingRevision: view.bindingRevision,
    expectedControlRevision: view.controlRevision
  }
}

const startInput = (view: any, requestId: string) => ({
  profileId: 'dsh', prompt: 'Continue the project', requestId, ...expected(view)
})

async function desktop(core: Core, method: string, params = {}) {
  const checked = checkedCommand(method, params)
  assert.deepEqual(checked, params, method + ' must preserve the frozen target in the desktop whitelist')
  return viewCommand(method, await core.request(method, checked))
}

function supervisorRuns(core: Core) {
  return core.store.runs().filter(run => core.store.task(run.taskId).kind === 'supervisor')
}

function eventCount(core: Core, type: string, taskId?: string) {
  return core.store.events(0, taskId, 1000).filter(event => event.type === type).length
}

async function boundState(core: Core, threadId: string) {
  return waitFor(async () => {
    const view = await state(core)
    const top = (await snapshot(core)).project.supervisor
    return view.current?.nativeSessionId === threadId && top?.threadId === threadId && view
  }, 'Panel and project binding did not converge on ' + threadId)
}

async function waitTask(core: Core, id: string, status: string) {
  return waitFor(async () => {
    const task = core.store.task(id)
    return task.status === status && !(await snapshot(core)).runs.some((run: any) => run.taskId === id && run.live) && task
  }, 'Task did not settle as ' + status)
}

async function startManaged(core: Core, requestId: string) {
  const input = startInput(await state(core), requestId)
  const result = await core.request('supervisor.start', input)
  assert.ok(result.current?.taskId)
  assert.notEqual(result.stale, true)
  return {input, result, taskId: result.current.taskId as string}
}

async function staleAction(call: () => Promise<any>) {
  let value: any
  try { value = await call() } catch (error) {
    assert.match(String(error), /过期|变化|刷新|stale|run.*changed/i)
    return
  }
  assert.equal(value?.stale, true)
}

for (const readOnlyRun of [false, true]) {
  test('matching managed Codex rejects explicit writes: ' + (readOnlyRun ? 'read-only Run after completion' : 'active Run'), async t => {
    const {core, registry, attempts} = await setup(t)
    registry.modules.set('codex', {...registry.modules.get('dsh')!, id:'codex', title:'Fixture Codex'})
    if (readOnlyRun) core.store.set('permissionMode', 'read-only')
    await desktop(core, 'supervisor.start', {...startInput(await state(core), 'codex-managed'), profileId:'codex'})
    const owner = await waitFor(() => attempts[0], 'no Codex supervisor')
    const active = await boundState(core, owner.sessionId)
    const binding = core.store.get(bindingKey)
    assert.equal(binding.harness, 'codex')
    assert.equal(binding.source, 'managed')
    assert.equal(binding.threadId, owner.sessionId)
    assert.equal(core.store.run(binding.runId).status, 'running')
    assert.equal(owner.ctx.profile.permissionMode, readOnlyRun ? 'read-only' : 'workspace-write')
    assert.equal(typeof owner.ctx.managedBaton, 'function')
    const {credential} = await core.request('supervisor.credential', {expectedBindingRevision:active.bindingRevision})
    assert.ok(credential)
    const write = () => core.request('task.create', {title:'Fixture', prompt:'Fixture', acceptance:'Fixture'},
      {codexThreadId:owner.sessionId, credential})
    await assert.rejects(write(), /授权无效/)
    assert.equal(core.store.tasks().length, 1)
    owner.finish(owner.sessionId)
    await waitTask(core, binding.taskId, 'review')
    core.store.set('permissionMode', 'workspace-write')
    const idle = await state(core)
    assert.equal(idle.bindingRevision, active.bindingRevision)
    assert.equal(core.profile('codex').permissionMode, 'workspace-write')
    if (readOnlyRun) {
      // The original Run is now the only read-only ceiling.
      await assert.rejects(write(), /授权无效/)
      assert.equal(core.store.tasks().length, 1)
    } else {
      // Same binding, thread and credential now succeed: the prior denial was the active Run.
      assert.ok((await write()).id)
      core.store.set('profiles', core.store.profiles().map(p => p.id === 'codex' ? {...p, permissionMode:'read-only'} : p))
    }
    await desktop(core, 'supervisor.resume', {...expected(idle), requestId:'codex-resume'})
    const resumed = await waitFor(() => attempts[1], 'no resumed Codex supervisor')
    assert.equal(resumed.ctx.sessionId, owner.sessionId)
    assert.match(resumed.ctx.prompt, /项目总控交接[\s\S]*baton_status/)
    assert.match(resumed.ctx.prompt, /工作台创建新主控/)
    assert.doesNotMatch(resumed.ctx.prompt, /baton_create_draft|核对上述状态和 CLI/)
  })
}

test('managed Baton tools belong to the live root only and always create an unscheduled draft',async t=>{
  const {core,attempts}=await setup(t,false)
  await desktop(core,'supervisor.start',startInput(await state(core),'baton-tools-1'))
  const owner=await waitFor(()=>attempts[0],'no supervisor')
  const call=owner.ctx.managedBaton!
  assert.equal(typeof call,'function')
  const prompt={title:'整理 README',prompt:'列出入口',acceptance:'提供摘要'}
  assert.throws(()=>call(owner.sessionId,'c','baton_status',{}))
  owner.emit(owner.sessionId)
  await boundState(core,owner.sessionId)
  assert.deepEqual(Object.keys(call(owner.sessionId,'s','baton_status',{})).sort(),
    ['asOf','awaitingReview','running','total','unscheduled'])
  assert.throws(()=>call('other','c','baton_create_draft',prompt))
  assert.throws(()=>call(owner.sessionId,'c','baton_create_draft',{...prompt,project:'other'}))
  assert.throws(()=>call(owner.sessionId,'c','task.dispatch',prompt))
  core.store.set('permissionMode','read-only')
  assert.throws(()=>call(owner.sessionId,'c','baton_create_draft',prompt))
  await core.request('policy.save',{autoDispatch:true})
  await assert.rejects(core.request('task.create',{...prompt},{codexThreadId:owner.sessionId}),/授权无效/)
  core.store.set('permissionMode','workspace-write')
  await assert.rejects(core.request('task.create',{...prompt},{codexThreadId:owner.sessionId}),/授权无效/)
  const first=call(owner.sessionId,'c','baton_create_draft',prompt)
  assert.equal(core.store.task(String(first.taskId)).requested,0)
  assert.equal(core.store.task(String(first.taskId)).kind,'worker')
  await assert.rejects(core.request('task.dispatch',{id:first.taskId},{codexThreadId:owner.sessionId}),/授权无效/)
  assert.equal(call(owner.sessionId,'c','baton_create_draft',prompt).taskId,first.taskId)
  assert.throws(()=>call(owner.sessionId,'c','baton_create_draft',{...prompt,title:'different'}))
  assert.throws(()=>call(owner.sessionId,'c-nl','baton_create_draft',{...prompt,title:'line1\nline2'}))
  for(let i=2;i<=12;i++) assert.ok(call(owner.sessionId,'c-'+i,'baton_create_draft',{...prompt,title:'草稿 '+i}).taskId)
  assert.equal(call(owner.sessionId,'c','baton_create_draft',prompt).taskId,first.taskId)
  assert.throws(()=>call(owner.sessionId,'c-13','baton_create_draft',{...prompt,title:'草稿 13'}),/上限/)
  assert.equal(core.store.tasks().length,13)
  // P1-02: resuming the exact same native session preserves the 12-draft cap across Runs.
  const firstSupervisorTaskId=(await state(core)).current.taskId
  owner.finish(owner.sessionId)
  await waitTask(core,firstSupervisorTaskId,'review')
  const idleAfterFirst=await state(core)
  // P1-01: even after finishing, a read-only ceiling denies general CLI writes with an explicit credential.
  const issued=await core.request('supervisor.credential',{expectedBindingRevision:idleAfterFirst.bindingRevision})
  core.store.set('permissionMode','read-only')
  await assert.rejects(core.request('task.create',{...prompt},{codexThreadId:owner.sessionId,credential:issued.credential}),/授权无效/)
  core.store.set('permissionMode','workspace-write')
  await desktop(core,'supervisor.resume',{...expected(idleAfterFirst),requestId:'baton-tools-resume'})
  const resumed=await waitFor(()=>attempts[1],'no resumed supervisor')
  assert.equal(resumed.ctx.sessionId,owner.sessionId)
  assert.match(resumed.ctx.prompt,/baton_status[\s\S]*baton_create_draft/)
  assert.doesNotMatch(resumed.ctx.prompt,/核对上述状态和 CLI/)
  const resumedCall=resumed.ctx.managedBaton!
  resumed.emit(owner.sessionId)
  await waitFor(async ()=>(await state(core)).bindingRevision>idleAfterFirst.bindingRevision,'resumed supervisor did not bind')
  assert.throws(()=>resumedCall(owner.sessionId,'c-resume-13','baton_create_draft',{...prompt,title:'跨恢复草稿 13'}),/上限/)
  assert.equal(core.store.tasks().length,13)
  assert.equal(core.store.task(String(first.taskId)).requested,0)
  const after=await state(core)
  await desktop(core,'supervisor.stop',{...expected(after),requestId:'baton-tools-stop'})
  assert.throws(()=>resumedCall(owner.sessionId,'late','baton_status',{}))
  // A worker started via the regular app path never gets the private callback.
  await core.request('task.dispatch',{id:first.taskId,profileId:'dsh'})
  const worker=await waitFor(()=>attempts[2],'no regular worker')
  assert.equal(worker.ctx.managedBaton,undefined)
  worker.finish(worker.sessionId)
})

test('旧库外部 Codex 经桌面路由接手，顶部、面板与历史打开目标一致', async t => {
  const root = await project()
  const externalId = 'external-e1-' + 'x'.repeat(109)
  assert.equal(externalId.length, 121)
  seed(root, store => {
    store.set(bindingKey, {threadId: externalId, harness: 'codex', boundAt: at})
    store.set('permissionMode', 'read-only')
  })
  const {core, attempts} = await setup(t, true, root)
  const before = await desktop(core, 'supervisor.state')
  assert.equal(before.bindingRevision, 0)
  assert.ok(Number.isSafeInteger(before.controlRevision))
  assert.equal(before.current.managed, false)
  assert.equal(before.current.nativeSessionId, externalId)
  const opened = await core.request('supervisor.open', {})
  assert.equal(opened.kind, 'url')
  assert.equal(opened.url, 'codex://threads/' + externalId)

  await desktop(core, 'supervisor.start', startInput(before, 'take-over-e1'))
  const after = await boundState(core, 'native-fixture-1')
  const panel = await desktop(core, 'supervisor.state')
  const top = (await desktop(core, 'snapshot')).project.supervisor
  const [run] = supervisorRuns(core)
  assert.equal(core.store.tasks().length, 1)
  assert.equal(core.store.runs().length, 1)
  assert.equal(attempts.length, 1)
  assert.equal(run.profile.permissionMode, 'read-only')
  assert.equal(run.isolation, 'worktree')
  assert.equal(top.threadId, panel.current.nativeSessionId)
  assert.equal(top.revision, panel.bindingRevision)
  assert.equal(panel.current.runId, run.id)
  assert.equal(panel.controlRevision, after.controlRevision)
  assert.equal(eventCount(core, 'supervisor.bound', run.taskId), 1)
  const history = panel.history.find((item: any) => item.nativeSessionId === externalId)
  assert.equal(history?.id, 'bound:codex:' + externalId)
  const target = await desktop(core, 'supervisor.open', {historyId: history.id})
  assert.equal(target.kind, 'url')
  assert.equal(target.url, 'codex://threads/' + externalId)
})

test('交接正式绑定前失败，冻结的外部入口不会打开失败的受管 Run', async t => {
  const {core, attempts} = await setup(t, false)
  const sessionId = 'external-before-failure'
  const url = 'codex://threads/' + sessionId
  await core.request('project.bind', {threadId:sessionId,harness:'codex'})
  const {taskId} = await startManaged(core, 'take-over-before-failure')
  const attempt = await waitFor(() => attempts[0], 'Managed Run did not start')
  const pending = await desktop(core, 'supervisor.state')
  assert.equal(pending.current.handoffPending, true)
  assert.equal(pending.current.nativeSessionId, null)
  assert.equal(pending.current.native.sessionId, sessionId)
  const runId = pending.current.runId
  assert.ok(runId)
  const frozen = {targetKey:pending.current.native.targetKey}
  assert.equal(typeof frozen.targetKey, 'string')

  const opened: string[] = []
  const route = (selector: {targetKey: string}) =>
    openSupervisorRoute({call:(method: string, params: any) => core.request(method, params)}, selector,
      {openExternal:async (url: string) => opened.push(url)}, null)
  assert.deepEqual(await core.request('supervisor.open', frozen), {kind:'url',url,sessionId,runId:null})
  assert.deepEqual(await route(frozen), {kind:'url'})

  attempt.fail(Error('Fixture failed before confirming a native session'))
  await waitTask(core, taskId, 'failed')
  const failed = await desktop(core, 'supervisor.state')
  assert.equal(failed.current.handoffPending, false)
  assert.equal(failed.current.id, pending.current.id)
  assert.equal(failed.current.runId, runId)
  assert.equal(failed.current.runStatus, 'failed')
  assert.equal(failed.current.nativeSessionId, null)
  const refreshed = {targetKey:failed.current.native.targetKey}
  assert.equal(typeof refreshed.targetKey, 'string')
  assert.notEqual(refreshed.targetKey, frozen.targetKey)
  const stale = {message:'总控入口目标已变化，请刷新面板'}
  await assert.rejects(core.request('supervisor.open', frozen), stale)
  await assert.rejects(route(frozen), stale)
  assert.deepEqual(await core.request('supervisor.open', refreshed), {kind:'run',runId,sessionId:null})
  assert.deepEqual(await route(refreshed), {kind:'run',runId})
  assert.deepEqual(opened, [url])

  const lifecycle = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
  core.store.set(SUPERVISOR_LIFECYCLE_KEY, {...lifecycle,migrationConflict:'Fixture ownership conflict'})
  assert.equal((await state(core)).current.native, null)
  await assert.rejects(route(refreshed), stale)
})

test('纯版本记录和双窗口 ABA：绑定回执先于旧版本检查，历史按 Harness 区分', async t => {
  const root = await project()
  seed(root, store => store.set(bindingKey, {revision: 8}))
  const {core, attempts} = await setup(t, true, root)
  const [left, right] = await Promise.all([desktop(core, 'supervisor.state'), desktop(core, 'supervisor.state')])
  assert.equal(left.current, null)
  assert.equal(right.current, null)
  assert.equal(left.bindingRevision, 8)
  assert.equal(left.controlRevision, right.controlRevision)

  const a = {threadId: 'same-native-name', harness: 'codex', requestId: 'bind-a', expectedBindingRevision: left.bindingRevision}
  await desktop(core, 'project.bind', a)
  const atA = await state(core)
  assert.equal(atA.bindingRevision, 9)
  const replay = await core.request('project.bind', {...a})
  assert.equal(replay.replay, true)
  assert.notEqual(replay.stale, true)
  assert.equal(eventCount(core, 'supervisor.bound'), 1)
  await assert.rejects(core.request('project.bind', {...a, threadId: 'changed-input'}))
  await staleAction(() => core.request('project.bind', {...a, requestId: 'second-window', threadId: 'different-thread'}))

  await desktop(core, 'project.bind', {...a, harness: 'dsh', requestId: 'bind-b', expectedBindingRevision: atA.bindingRevision})
  const atB = await state(core)
  assert.ok(atB.bindingRevision > atA.bindingRevision)
  await desktop(core, 'project.bind', {...a, requestId: 'bind-a-again', expectedBindingRevision: atB.bindingRevision})
  const again = await state(core)
  assert.equal(again.current.id, atA.current.id)
  assert.ok(again.controlRevision > atA.controlRevision)
  assert.ok(again.bindingRevision > atB.bindingRevision)
  assert.equal((await core.request('project.bind', {...a})).stale, true)

  for (const method of ['supervisor.start', 'supervisor.stop', 'supervisor.resume']) {
    const params = method === 'supervisor.start' ? startInput(atA, method) : {...expected(atA), requestId: method}
    await staleAction(() => desktop(core, method, params))
  }
  assert.equal((await state(core)).controlRevision, again.controlRevision)
  assert.equal(eventCount(core, 'supervisor.bound'), 3)
  assert.equal(attempts.length, 0)
  assert.equal(core.store.tasks().length, 0)
  assert.ok(again.history.some((item: any) => item.id === 'bound:codex:' + a.threadId))
  assert.ok(again.history.some((item: any) => item.id === 'bound:dsh:' + a.threadId))
})

test('旧绑定版本 0 不接受布尔值', async t => {
  const root = await project()
  seed(root, store => store.set(bindingKey, 'legacy-native'))
  const {core} = await setup(t, true, root)
  const before = await state(core)
  assert.equal(before.bindingRevision, 0)
  const bind = {threadId: 'replacement-native', harness: 'codex', requestId: 'bad-bind', expectedBindingRevision: false}
  const start = {...startInput(before, 'bad-start'), expectedBindingRevision: false}
  assert.throws(() => checkedCommand('project.bind', bind))
  assert.throws(() => checkedCommand('supervisor.start', start))
  await assert.rejects(core.request('project.bind', bind))
  await assert.rejects(core.request('supervisor.start', start))
  assert.equal(core.store.get(bindingKey), 'legacy-native')
  assert.equal(core.store.tasks().length, 0)
})

test('启动、停止、恢复按原输入重放，旧工单窗口无法停止或指挥新 Run', async t => {
  const {core, attempts} = await setup(t)
  const input = startInput(await state(core), 'start-replay')
  const concurrent = await Promise.all([
    core.request('supervisor.start', input),
    core.request('supervisor.start', {...input})
  ])
  assert.ok(concurrent.some(result => result.current?.taskId && !result.stale))
  const first = await boundState(core, 'native-fixture-1')
  const taskId = first.current.taskId
  const runId = first.current.runId
  const exactReplay = await core.request('supervisor.start', {...input})
  assert.equal(exactReplay.replay, true)
  assert.notEqual(exactReplay.stale, true)
  assert.equal(supervisorRuns(core).length, 1)
  assert.equal(core.store.tasks().length, 1)
  assert.equal(core.store.task(taskId).sourceTaskId, null)
  assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM moduleJobs WHERE sourceTaskId=?').get(taskId)?.n, 0)
  assert.equal(eventCount(core, 'supervisor.bound', taskId), 1)

  const oldForm = {id: taskId, expectedRunId: runId, expectedRevision: core.store.task(taskId).revision}
  const stop = {...expected(first), requestId: 'stop-replay'}
  await desktop(core, 'supervisor.stop', stop)
  await waitTask(core, taskId, 'cancelled')
  assert.equal((await core.request('supervisor.stop', {...stop})).replay, true)
  assert.equal(eventCount(core, 'supervisor.stopped', taskId), 1)

  const stopped = await state(core)
  const resume = {...expected(stopped), requestId: 'resume-replay'}
  await desktop(core, 'supervisor.resume', resume)
  const second = await boundState(core, 'native-fixture-2')
  assert.equal(second.current.taskId, taskId)
  assert.notEqual(second.current.runId, runId)
  assert.equal(core.store.run(second.current.runId).resumedFrom, runId)
  assert.equal(attempts[1].ctx.sessionId, attempts[0].sessionId)
  assert.equal((await core.request('supervisor.resume', {...resume})).replay, true)
  assert.equal(supervisorRuns(core).length, 2)

  await staleAction(() => desktop(core, 'task.cancel', oldForm))
  await staleAction(() => desktop(core, 'task.steer', {...oldForm, text: 'Old R1 instructions'}))
  // Test the Run predicate independently of the task revision predicate.
  await staleAction(() => desktop(core, 'task.cancel', {...oldForm, expectedRevision: core.store.task(taskId).revision}))
  const freshForm = {id: taskId, expectedRunId: second.current.runId, expectedRevision: core.store.task(taskId).revision}
  await staleAction(() => desktop(core, 'task.steer', {...freshForm, expectedRevision: oldForm.expectedRevision, text: 'Old revision'}))
  assert.equal(attempts[1].ctx.signal.aborted, false)
  assert.deepEqual(attempts[1].sent, [])
  assert.equal(eventCount(core, 'user.steer', taskId), 0)

  await desktop(core, 'task.steer', {...freshForm, text: 'R2 instructions'})
  assert.deepEqual(attempts[1].sent, ['R2 instructions'])
  attempts[0].emit('late-r1-session')
  assert.equal((await state(core)).current.runId, second.current.runId)
  assert.equal((await snapshot(core)).project.supervisor.threadId, attempts[1].sessionId)
})

for (const scenario of ['candidate-only', 'result-only', 'first-session-wins'] as const) {
  test('Adapter 会话证据：' + scenario, async t => {
    const {core, attempts} = await setup(t, false)
    const launch = core.request('supervisor.start', startInput(await state(core), scenario))
    // Attach the rejection handler before waiting for the adapter barrier.
    void launch.catch(() => undefined)
    const attempt = await waitFor(() => attempts[0], 'Supervisor adapter did not reach its barrier')
    const run = supervisorRuns(core)[0]
    const before = await state(core)
    const lifecycle = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
    attempt.emit('native-candidate', 'activity')
    const pending = await state(core)
    assert.equal(pending.current.runId, run.id)
    assert.equal(pending.current.nativeSessionId, null)
    assert.equal(pending.bindingRevision, before.bindingRevision)
    assert.equal(pending.controlRevision, before.controlRevision)
    assert.deepEqual(core.store.get(SUPERVISOR_LIFECYCLE_KEY), lifecycle)
    assert.equal(eventCount(core, 'supervisor.bound', run.taskId), 0)

    if (scenario === 'first-session-wins') {
      attempt.emit('native-confirmed')
      const first = await boundState(core, 'native-confirmed')
      attempt.emit('native-confirmed')
      attempt.emit('native-conflicting')
      attempt.emit('another-candidate', 'activity')
      assert.equal((await state(core)).bindingRevision, first.bindingRevision)
      assert.equal(eventCount(core, 'supervisor.bound', run.taskId), 1)
    }
    attempt.finish(scenario === 'result-only' ? 'native-confirmed' : undefined)
    await launch
    await waitTask(core, run.taskId, 'review')
    const formal = scenario === 'candidate-only' ? null : 'native-confirmed'
    const final = await state(core)
    assert.equal(final.current.nativeSessionId ?? null, formal)
    assert.equal(core.store.run(run.id).sessionId ?? null, formal)
    assert.equal((await snapshot(core)).project.supervisor?.threadId ?? null, formal)
    assert.equal(eventCount(core, 'supervisor.bound', run.taskId), formal ? 1 : 0)
  })
}

test('同 ID 同 Harness 显式外部换绑后，历史受管 Run 的正式回调不夺回控制权，普通 Worker 继续', async t => {
  const {core, attempts} = await setup(t)
  const {taskId} = await startManaged(core, 'historical-owner')
  const managed = await boundState(core, 'native-fixture-1')
  await core.request('task.cancel', {id: taskId, expectedRunId: managed.current.runId})
  await waitTask(core, taskId, 'cancelled')
  const worker = await core.request('task.create', {
    title: 'Unrelated worker', prompt: 'Keep running', acceptance: 'Complete', profileId: 'dsh'
  })
  await core.request('task.dispatch', {id: worker.id})
  const workerAttempt = await waitFor(() => attempts[1], 'Ordinary worker did not start')
  const workerRun = core.store.latest(worker.id)

  await core.request('project.bind', {
    threadId: attempts[0].sessionId, harness: 'dsh', requestId: 'explicit-external',
    expectedBindingRevision: (await state(core)).bindingRevision
  })
  const external = await state(core)
  assert.equal(external.current.managed, false)
  assert.equal(core.store.get(bindingKey).source, 'external')
  const boundEvents = eventCount(core, 'supervisor.bound')
  const workerBefore = core.store.run(workerRun.id)

  await core.request('task.resume', {id: taskId, fromRunId: managed.current.runId, text: 'Run historical task'})
  const historical = await waitFor(() => attempts[2], 'Historical execution did not start')
  historical.emit(attempts[0].sessionId)
  attempts[0].emit('late-old-run')
  historical.finish(attempts[0].sessionId)
  await waitTask(core, taskId, 'review')
  const after = await state(core)
  assert.equal(after.current.id, external.current.id)
  assert.equal(after.bindingRevision, external.bindingRevision)
  assert.equal(after.controlRevision, external.controlRevision)
  assert.equal(core.store.get(bindingKey).source, 'external')
  assert.equal(eventCount(core, 'supervisor.bound'), boundEvents)
  assert.equal(workerAttempt.ctx.signal.aborted, false)
  assert.deepEqual(core.store.run(workerRun.id), workerBefore)
  await core.request('task.steer', {id: worker.id, text: 'Continue independently', expectedRunId: workerRun.id})
  assert.deepEqual(workerAttempt.sent, ['Continue independently'])
  workerAttempt.finish(workerAttempt.sessionId)
  await waitTask(core, worker.id, 'review')
})


test('待验收、验收和原生同步使用同一控制目标与修订', async t => {
  const {core, attempts} = await setup(t)
  const {taskId} = await startManaged(core, 'native-sync-start')
  const active = await boundState(core, 'native-fixture-1')
  attempts[0].fail(Error('Fixture failed after confirming its session'))
  const failedTask = await waitTask(core, taskId, 'failed')
  const failed = await state(core)
  assert.equal(failed.current.runId, active.current.runId)
  assert.ok(failed.controlRevision > active.controlRevision)
  await core.request('task.pause', {id: taskId, expectedRevision: failedTask.revision})
  const paused = await state(core)
  assert.ok(paused.controlRevision > failed.controlRevision)
  await core.request('run.followNative', {
    id: active.current.runId, expectedRevision: core.store.task(taskId).revision
  })
  const following = await state(core)
  assert.ok(following.controlRevision > paused.controlRevision)
  assert.equal(following.current.runId, active.current.runId)
  const syncedRun = await core.request('run.sync', {id: active.current.runId})
  const review = await boundState(core, 'native-fixture-1')
  assert.notEqual(syncedRun.id, active.current.runId)
  assert.equal(review.current.runId, syncedRun.id)
  assert.equal((await snapshot(core)).project.supervisor.runId, syncedRun.id)
  assert.ok(review.controlRevision > following.controlRevision)
  assert.equal((await core.request('run.sync', {id: active.current.runId})).id, syncedRun.id)
  assert.equal(eventCount(core, 'run.synced', taskId), 1)
  assert.equal((await state(core)).controlRevision, review.controlRevision)

  const diff = await core.request('task.review', {id: taskId})
  await assert.rejects(core.request('task.accept', {id: taskId, summary: 'Fixture', revision: 'wrong-revision'}))
  assert.equal((await state(core)).controlRevision, review.controlRevision)
  await core.request('task.accept', {id: taskId, summary: 'Fixture', revision: diff.revision})
  const accepted = await state(core)
  assert.ok(accepted.controlRevision > review.controlRevision)
  await staleAction(() => core.request('supervisor.resume', {
    ...expected(review), expectedBindingRevision: accepted.bindingRevision, requestId: 'accept-old-review'
  }))
  assert.equal(core.store.task(taskId).status, 'done')
  assert.equal(core.store.tasks().length, 1)
  assert.equal(supervisorRuns(core).length, 2)
  assert.equal(attempts.length, 1)
})

for (const inherit of [false, true]) {
  test('真实自动重试保留总控归属并确认下一 Run，继承会话=' + inherit, async t => {
    const {core, attempts} = await setup(t, inherit)
    await core.request('policy.save', {autoRetry: true})
    const start = core.request('supervisor.start', startInput(await state(core), 'start-before-retry'))
    void start.catch(() => undefined)
    const first = await waitFor(() => attempts[0], 'First attempt did not start')
    const [firstRun] = supervisorRuns(core)
    const before = await state(core)
    first.fail(Object.assign(Error('Fixture transient error'), {code: 'TEMPORARY'}))
    await start
    const second = await waitFor(() => attempts[1], 'Automatic retry did not launch')
    const retryScheduled = core.store.events(0, firstRun.taskId, 1000).find(event => event.type === 'retry.scheduled')
    assert.equal(retryScheduled?.data.mode, inherit ? 'resume' : 'dispatch')
    assert.equal(second.ctx.sessionId ?? null, inherit ? first.sessionId : null)
    second.emit(second.sessionId)
    const after = await boundState(core, second.sessionId)
    assert.equal(after.current.taskId, firstRun.taskId)
    assert.notEqual(after.current.runId, firstRun.id)
    assert.ok(after.controlRevision > before.controlRevision)
    assert.equal(core.store.tasks().length, 1)
    assert.equal(supervisorRuns(core).length, 2)
    const bindings = core.store.events(0, firstRun.taskId, 1000).filter(event => event.type === 'supervisor.bound')
    const formal = bindings.filter(event => event.data.source === 'formal')
    assert.equal(formal.filter(event => event.runId === after.current.runId).length, 1)
    assert.equal(formal.length, inherit ? 2 : 1)
    assert.equal(bindings.length, formal.length)
    const inherited = core.store.events(0, firstRun.taskId, 1000)
      .filter(event => event.type === 'supervisor.inherited')
    assert.equal(inherited.length, inherit ? 1 : 0)
    if (inherit) {
      assert.equal(inherited[0].runId, after.current.runId)
      assert.equal(inherited[0].data.threadId, first.sessionId)
      assert.ok(inherited[0].seq < formal.find(event => event.runId === after.current.runId)!.seq)
    }
  })
}

test('总控切换等待旧 Run 停止时轮换凭据，旧启动被拒绝并释放切换占用', async t => {
  const release = Promise.withResolvers<void>()
  const {core,attempts} = await setup(t,true,undefined,release.promise)
  await core.request('supervisor.start',startInput(await state(core),'initial-supervisor'))
  const initial = await waitFor(() => attempts[0], 'Initial supervisor did not enter adapter')
  const before = await boundState(core, initial.sessionId)
  const {credential} = await core.request('supervisor.credential',{expectedBindingRevision:before.bindingRevision})
  const key = 'revoked-supervisor-switch'
  const pending = core.request('supervisor.start',startInput(before,key),{credential})
  void pending.catch(()=>{})
  let renewed: string
  try {
    assert.equal(core.store.get(SUPERVISOR_LIFECYCLE_KEY).current.switchRequest,key)
    assert.equal(attempts[0].ctx.signal.aborted,true)
    const issued = await core.request('supervisor.credential',{expectedBindingRevision:before.bindingRevision})
    renewed = issued.credential
  } finally { release.resolve() }
  await assert.rejects(pending,/项目总控授权无效或已过期/)
  assert.equal(supervisorRuns(core).length,1)
  assert.equal(core.store.get(SUPERVISOR_LIFECYCLE_KEY).current.switchRequest,null)
  assert.equal(core.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(SUPERVISOR_CONTROL_OPERATION_PREFIX+key),undefined)
  const retry = await core.request('supervisor.start',startInput(await state(core),key),{credential:renewed!})
  assert.equal(retry.applied,true)
  assert.equal(supervisorRuns(core).length,2)
})

test('启动等待 adapter 加载时另一个入口可取消、换绑，释放屏障后旧启动不能覆盖外部绑定', async t => {
  const {core, registry, attempts} = await setup(t)
  const worker = await core.request('task.create', {
    title: 'Worker through barrier', prompt: 'Wait for guidance', acceptance: 'Complete', profileId: 'dsh'
  })
  await core.request('task.dispatch', {id: worker.id})
  const ordinary = await waitFor(() => attempts[0], 'Worker did not enter adapter')

  // Hold adapter loading before checkout. No lifecycle or callback handler is replaced.
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const load = registry.load.bind(registry)
  t.mock.method(registry, 'load', async (id: string) => {
    entered.resolve()
    await release.promise
    return load(id)
  })
  const params = startInput(await state(core), 'delayed-start')
  const launch = core.request('supervisor.start', params)
  void launch.catch(() => undefined)
  try {
    await waitFor(() => supervisorRuns(core)[0], 'Managed Run was not reserved')
    await Promise.race([entered.promise, delay(60_000, undefined, {ref: false}).then(() => {
      throw Error('Managed adapter load did not reach the barrier')
    })])
    const [run] = supervisorRuns(core)
    const receipt = core.store.db.prepare('SELECT result FROM operations WHERE id=?')
      .get(SUPERVISOR_CONTROL_OPERATION_PREFIX + params.requestId)
    assert.equal(JSON.parse(String(receipt?.result)).state, 'done')
    const beforeRead = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
    const view = await state(core)
    assert.equal(view.current.runId, run.id)
    assert.deepEqual(core.store.get(SUPERVISOR_LIFECYCLE_KEY), beforeRead)
    assert.equal((await core.request('task.details', {id: worker.id})).status, 'running')
    await core.request('task.steer', {id: worker.id, text: 'While the supervisor waits'})
    assert.deepEqual(ordinary.sent, ['While the supervisor waits'])
    await core.request('task.cancel', {id: run.taskId, expectedRunId: run.id})

    // A stopping Run may still own control until it acknowledges cancellation.
    const stopping = await state(core)
    assert.ok(stopping.controlRevision > view.controlRevision)
    assert.equal(stopping.current.runId, run.id)
    assert.ok(['stopping', 'stopped', 'cancelled'].includes(stopping.current.status))
    const first = await launch
    assert.equal(first.stale, false)
    assert.equal(first.applied, true)
    assert.equal(first.supersededAfterCommit, true)
    assert.equal(first.current.runId, run.id)
    assert.equal(viewCommand('supervisor.start', first).supersededAfterCommit, true)
    const replay = await desktop(core, 'supervisor.start', params)
    assert.equal(replay.stale, true)
    assert.equal(replay.request.reason, 'result-target-changed')
    assert.equal(supervisorRuns(core).length, 1)
    assert.equal(core.store.tasks().filter(task => task.kind === 'supervisor').length, 1)
    release.resolve()
    await waitTask(core, run.taskId, 'cancelled')
    const cancelled = await state(core)
    await core.request('project.bind', {
      threadId: 'replacement-after-cancel', harness: 'codex', requestId: 'bind-after-cancel',
      expectedBindingRevision: cancelled.bindingRevision
    })
    assert.equal((await desktop(core, 'supervisor.start', params)).stale, true)
    const external = await boundState(core, 'replacement-after-cancel')
    assert.equal(external.current.managed, false)
    assert.equal(eventCount(core, 'supervisor.bound', run.taskId), 0)
    assert.equal(ordinary.ctx.signal.aborted, false)
    assert.equal(attempts.length, 1, 'Cancellation before checkout must prevent supervisor adapter.run')
  } finally {
    release.resolve()
    await launch.catch(() => undefined)
  }
})

test('读取原生交付期间出现同修订归属冲突，提交事务拒绝整个同步', async t => {
  const {core,attempts,registry} = await setup(t)
  const {taskId} = await startManaged(core,'sync-race')
  const run = core.store.latest(taskId)
  const source = await waitFor(() => attempts[0],'原生来源未启动')
  source.fail(Error('Fixture failed'))
  await waitTask(core,taskId,'failed')
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  registry.modules.get('dsh')!.readCompletedNativeTurn = async () => {
    entered.resolve()
    await release.promise
    return {text:'Delivery',turnId:'race-turn'}
  }
  const sync = core.request('run.sync',{id:run.id})
  try {
    await entered.promise
    const binding = core.store.get(bindingKey)
    core.store.set(bindingKey,{...binding,threadId:'unexpected-session'})
  } finally { release.resolve() }
  await assert.rejects(sync,{message:(await state(core)).current.conflict})
  assert.equal(core.store.task(taskId).status,'failed')
  assert.deepEqual(supervisorRuns(core).map(item => item.id),[run.id])
  assert.equal(core.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get('native-sync:' + run.id),undefined)
  assert.equal(eventCount(core,'run.synced'),0)
})

for (const origin of ['empty','external','legacy-four','previous-five'] as const) {
  test('先登记 after，再由同一 Run 确认首个正式会话并接力一次 · ' + origin, async t => {
    const root = await project()
    if (origin === 'external')
      seed(root,store => store.set(bindingKey,{threadId:'outside-thread',harness:'codex',boundAt:at}))
    const {core,attempts} = await setup(t,false,root)
    const {taskId} = await startManaged(core,'pending-after')
    const source = await waitFor(() => attempts[0],'来源执行未启动')
    const before = await state(core), runId = before.current.runId
    assert.equal(before.bindingRevision,origin === 'external' ? 0 : null)
    assert.equal(before.current.nativeSessionId,null)
    if (origin === 'external') assert.equal((await core.request('supervisor.open')).url,'\x63odex://threads/outside-thread')
    const life = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
    if (origin === 'legacy-four') {
      delete life.handoffRevision
      core.store.set(SUPERVISOR_LIFECYCLE_KEY,life)
    }
    const params = {id:taskId,fromRunId:runId,profileId:'dsh',mode:'after',requestId:'after-before-formal',
      expectedRevision:core.store.task(taskId).revision}
    const pending = await core.request('task.handoff',params)
    assert.equal(pending.status,'waiting')
    const key = [before.current.id,taskId,runId]
    if (origin === 'legacy-four') {
      const row = core.store.db.prepare('SELECT supervisorToken FROM transitions WHERE id=?').get(pending.id)
      assert.deepEqual(JSON.parse(String(row?.supervisorToken)),[...key,null])
    } else if (origin === 'previous-five') {
      core.store.db.prepare('UPDATE transitions SET supervisorToken=? WHERE id=?')
        .run(JSON.stringify([...key,before.bindingRevision,life.handoffRevision]),pending.id)
    }
    source.emit('first-formal-thread')
    const confirmed = await boundState(core,'first-formal-thread')
    assert.deepEqual([confirmed.current.id,confirmed.current.runId,confirmed.bindingRevision],[key[0],runId,1])
    assert.equal(core.store.get(SUPERVISOR_LIFECYCLE_KEY).handoffRevision ?? null,life.handoffRevision ?? null)
    source.finish()
    const successor = await waitFor(() => attempts[1],'首绑后没有派发接力')
    const done = await core.request('task.handoff',params)
    assert.equal(done.status,'completed',done.diagnostic)
    assert.equal(done.targetRunId,core.store.latest(taskId).id)
    assert.notEqual(done.targetRunId,runId)
    successor.finish()
    await waitTask(core,taskId,'review')
    assert.equal(supervisorRuns(core).length,2)
    assert.equal(attempts.length,2)
  })
}

for (const phase of ['stopping','ready'] as const) {
  test('立即接力在 ' + phase + ' 收到显式 supervisor.stop 后撤销', async t => {
    const release = Promise.withResolvers<void>()
    const {core,attempts} = await setup(t,true,undefined,release.promise)
    try {
      const {taskId} = await startManaged(core,'now-source')
      await waitFor(() => attempts[0],'来源总控尚未检出工作树')
      const runId = core.store.latest(taskId).id
      if (phase === 'ready') {
        const worker = await core.request('task.create',{title:'占用容量',prompt:'保持运行',acceptance:'完成',profileId:'dsh'})
        await core.request('task.dispatch',{id:worker.id})
        await waitFor(() => attempts[1],'普通 Worker 未占用容量')
        await core.request('project.settings',{concurrency:1})
      }
      const params = {id:taskId,fromRunId:runId,expectedRevision:core.store.task(taskId).revision,profileId:'dsh',
        mode:'now',requestId:'now-stop'}
      const pending = await core.request('task.handoff',params)
      assert.equal(pending.status,'stopping')
      if (phase === 'ready') {
        release.resolve()
        await waitFor(() => eventCount(core,'handoff.capacity_wait',taskId),'交接未等待容量')
        assert.equal((await core.request('task.handoff',params)).status,'ready')
      }
      const before = await state(core)
      const handoffRevision = core.store.get(SUPERVISOR_LIFECYCLE_KEY).handoffRevision
      assert.equal(before.current.status,phase === 'ready' ? 'stopped' : 'stopping')
      const cancelledBefore = eventCount(core,'task.cancelled',taskId)
      assert.equal((await core.request('supervisor.stop',{...expected(before),requestId:'stop-now'})).outcome,'applied')
      assert.ok(core.store.get(SUPERVISOR_LIFECYCLE_KEY).handoffRevision > handoffRevision)
      release.resolve()
      if (phase === 'ready') attempts[1].finish()
      await waitFor(async () => (await core.request('ping')).active === 0,'执行未收尾')
      assert.equal((await core.request('task.handoff',params)).status,'cancelled')
      assert.equal(eventCount(core,'task.cancelled',taskId),cancelledBefore)
      assert.deepEqual(supervisorRuns(core).map(item => item.id),[runId])
    } finally { release.resolve() }
  })
}

test('启动接替总控等待旧 Run 停止时出现归属冲突，最终事务拒绝创建接替工单', async t => {
  const release = Promise.withResolvers<void>()
  const {core,attempts} = await setup(t,true,undefined,release.promise)
  const {taskId} = await startManaged(core,'start-source')
  const before = await boundState(core,'native-fixture-1')
  const replacing = core.request('supervisor.start',startInput(before,'switch-wait'))
  const rejected = assert.rejects(replacing,/项目原生绑定与当前受管执行不一致/)
  try {
    assert.equal(attempts[0].ctx.signal.aborted,true)
    assert.equal(core.store.run(before.current.runId).status,'stopping')
    const binding = core.store.get(bindingKey)
    core.store.set(bindingKey,{...binding,threadId:'changed-during-stop'})
  } finally { release.resolve() }
  await rejected
  assert.equal(core.store.tasks().length,1)
  assert.equal(core.store.latest(taskId).id,before.current.runId)
  assert.equal(attempts.length,1)
})

for (const change of ['pause','cancel','dispatch','ABA','conflict'] as const) test(
  '延迟交接已到派发屏障时改变控制权，最终事务拒绝派发 · ' + change, async t => {
  const {core, attempts} = await setup(t)
  const started = await core.request('supervisor.start', startInput(await state(core), 'pause-handoff-start'))
  const taskId = started.current.taskId, runId = started.current.runId
  const source = await waitFor(() => attempts[0], '来源总控没有启动')
  const {transitions} = core as unknown as {transitions: TransitionControl}
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const start = transitions.ports.start
  t.mock.method(transitions.ports, 'start', async input => {
    entered.resolve()
    await release.promise
    return start(input)
  })
  const request = {id:taskId, fromRunId:runId, expectedRevision:core.store.task(taskId).revision,
    profileId:'dsh', mode:'after', requestId:'pause-handoff'}
  assert.equal((await core.request('task.handoff', request)).status, 'waiting')
  try {
    source.fail(Object.assign(Error('Fixture quota reached'), {code:'QUOTA'}))
    await Promise.race([entered.promise, delay(60_000, undefined, {ref:false}).then(() => {
      throw Error('交接未到达最终派发屏障')
    })])
    const blocked = await state(core)
    assert.equal(blocked.current.taskStatus, 'blocked')
    if (change === 'ABA') {
      for (const threadId of ['external-B',source.sessionId]) {
        await core.request('project.bind',{threadId,harness:'dsh',expectedBindingRevision:(await state(core)).bindingRevision})
      }
      assert.equal((await state(core)).current.managed,false)
      assert.equal((await state(core)).current.nativeSessionId,source.sessionId)
    } else if (change === 'conflict') {
      core.store.set(bindingKey,{...core.store.get(bindingKey),threadId:'another-native-session'})
      assert.ok((await state(core)).current.conflict)
    } else {
      await core.request('task.' + change,{id:taskId,expectedRunId:runId})
      if (change === 'dispatch') await waitFor(() => attempts[1],'显式重派未启动')
    }
    if (change !== 'conflict') assert.ok((await state(core)).controlRevision > blocked.controlRevision)
  } finally {
    release.resolve()
  }
  const refused = await waitFor(async () => {
    const view = await core.request('task.handoff', request)
    return ['failed', 'cancelled'].includes(view.status) && view
  }, '交接未拒绝派发')
  assert.match(refused.diagnostic, /控制权|已暂停|已取消|已撤销/)
  assert.equal(refused.targetRunId, null)
  if (change === 'pause') assert.equal(core.store.task(taskId).status,'paused')
  assert.equal(supervisorRuns(core).length,change === 'dispatch' ? 2 : 1)
  assert.equal(attempts.length,change === 'dispatch' ? 2 : 1)
})

test('未确认停止期间原请求返回 busy，过期领取者不能创建接替工单', async t => {
  const unblockAbort = Promise.withResolvers<void>()
  const {core, attempts} = await setup(t, true, undefined, unblockAbort.promise)
  await startManaged(core, 'claim-source')
  const before = await boundState(core, 'native-fixture-1')
  const input = startInput(before, 'claim-once')
  const switchRequest = core.request('supervisor.start', input)
  void switchRequest.catch(() => undefined)
  try {
    await waitFor(() => attempts[0].ctx.signal.aborted, 'Handoff did not request cancellation')
    assert.equal((await core.request('supervisor.start', {...input})).busy, true)
    await assert.rejects(core.request('supervisor.start', {...input,prompt:'Different request body'}))
    await staleAction(() => core.request('supervisor.start', {...input,requestId:'old-other-window'}))
    assert.equal(core.store.tasks().length, 1)
    assert.equal(supervisorRuns(core).length, 1)
    assert.equal((await state(core)).current.status, 'stopping')

    // Simulate an expired claim being replaced while the first claimant awaits the Harness.
    const key = SUPERVISOR_CONTROL_OPERATION_PREFIX + input.requestId
    const row = core.store.db.prepare('SELECT result FROM operations WHERE id=?').get(key)
    const claimed = JSON.parse(String(row?.result))
    assert.equal(claimed.state, 'pending')
    core.store.db.prepare('UPDATE operations SET result=? WHERE id=?')
      .run(JSON.stringify({...claimed,token:'replacement-claim',at:0}),key)
    unblockAbort.resolve()
    assert.equal((await switchRequest).stale, true)
    await waitTask(core, before.current.taskId, 'cancelled')
    assert.equal(core.store.tasks().length, 1)
    assert.equal(supervisorRuns(core).length, 1)
    const replacement = await core.request('supervisor.start', {...input})
    assert.equal(replacement.applied, true)
    await boundState(core, 'native-fixture-2')
    assert.equal((await core.request('supervisor.start', {...input})).replay, true)
    assert.equal(core.store.tasks().length, 2)
    assert.equal(supervisorRuns(core).length, 2)
    assert.equal(eventCount(core, 'supervisor.handoff'), 1)
  } finally {
    unblockAbort.resolve()
    await switchRequest.catch(() => undefined)
  }
})

test('启动前拒绝和 adapter 加载失败后可恢复，原 Run 与失败诊断保留', async t => {
  const {core, registry, attempts} = await setup(t)
  const original = await state(core)
  const invalid = {...startInput(original, 'unknown-profile'),profileId:'missing-fixture-profile'}
  await assert.rejects(core.request('supervisor.start', invalid), /执行配置/)
  assert.deepEqual(expected(await state(core)), expected(original))
  assert.equal(core.store.tasks().length, 0)
  assert.equal(supervisorRuns(core).length, 0)
  const open = startInput(original, 'start-before-load-failure')
  const key = SUPERVISOR_CONTROL_OPERATION_PREFIX + open.requestId
  core.store.db.exec(`
    CREATE TEMP TRIGGER fixture_fail_supervisor_started BEFORE INSERT ON events
    WHEN NEW.type='supervisor.started'
    BEGIN SELECT RAISE(ABORT, 'fixture transaction failed before supervisor.start receipt'); END
  `)
  try {
    await assert.rejects(core.request('supervisor.start', open), /fixture transaction failed/)
    assert.deepEqual(expected(await state(core)), expected(original))
    assert.equal(core.store.tasks().length, 0)
    assert.equal(supervisorRuns(core).length, 0)
    assert.deepEqual(core.store.get(SUPERVISOR_CONTROL_OWNED_KEY, []), [])
    assert.equal(core.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(key), undefined)
    assert.equal(eventCount(core, 'task.queued'), 0)
    assert.equal(attempts.length, 0)
  } finally {
    core.store.db.exec('DROP TRIGGER fixture_fail_supervisor_started')
  }
  const load = registry.load.bind(registry)
  let failBeforeCheckout = true
  t.mock.method(registry, 'load', async (id: string) => {
    if (failBeforeCheckout) throw Error('Fixture adapter load failure')
    return load(id)
  })
  await core.request('supervisor.start', open)
  const [failedRun] = supervisorRuns(core)
  await waitTask(core, failedRun.taskId, 'failed')
  const failed = await state(core)
  assert.equal(failed.current.runId, failedRun.id)
  assert.equal(failed.current.nativeSessionId, null)
  assert.equal(failed.current.cwd, null)
  assert.equal(eventCount(core, 'run.failed', failedRun.taskId), 1)
  assert.equal((await core.request('supervisor.start', {...open})).replay, true)
  failBeforeCheckout = false
  const resume = {...expected(failed), requestId:'recover-without-session'}
  await core.request('supervisor.resume', resume)
  const current = await boundState(core, 'native-fixture-1')
  assert.notEqual(current.current.taskId, failedRun.taskId)
  assert.equal(attempts[0].ctx.sessionId ?? null, null)
  assert.ok(current.history.some((entry: any) => entry.runId === failedRun.id))
  assert.equal(core.store.run(failedRun.id).status, 'failed')
  assert.equal((await core.request('supervisor.resume', {...resume})).replay, true)
})

test('旧格式受管绑定经排队派发、返工和历史 Run 续跑保持同一工单归属', async t => {
  const root = await project()
  const taskId = 'T-legacy-owner'
  const oldRunId = 'R-legacy-owner'
  const oldThread = 'native-old-owner'
  seed(root, store => {
    store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(taskId,'Legacy supervisor','Continue','Review','dsh','[]','failed',at,'supervisor')
    store.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('A-legacy-owner',taskId,at)
    store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,startedAt,updatedAt)
      VALUES(?,?,?,?,?,?,?,?)`).run(oldRunId,taskId,'A-legacy-owner','failed',
      JSON.stringify({id:'dsh',adapter:'dsh',permissionMode:'workspace-write'}),oldThread,at,at)
    store.set(SUPERVISOR_CONTROL_OWNED_KEY,[taskId])
    store.set(bindingKey,{threadId:oldThread,harness:'dsh',boundAt:at})
  })
  const {core, attempts} = await setup(t,true,root)
  await core.request('project.settings',{concurrency:1})
  const migrated = await boundState(core,oldThread)
  assert.equal(migrated.current.runId,oldRunId)
  assert.equal(core.store.get(bindingKey).source,'migration')
  const worker = await core.request('task.create',{
    title:'Worker occupies slot',prompt:'Continue independently',acceptance:'Review',profileId:'dsh'
  })
  await core.request('task.dispatch',{id:worker.id})
  const workerAttempt = await waitFor(() => attempts[0],'Worker never occupied the capacity slot')
  const dispatch = {id:taskId,expectedRunId:oldRunId,expectedRevision:core.store.task(taskId).revision}
  await desktop(core,'task.dispatch',dispatch)
  const queued = await state(core)
  assert.equal(queued.current.taskStatus,'queued')
  assert.equal(queued.current.runId,oldRunId)
  assert.ok(queued.controlRevision > migrated.controlRevision)
  assert.equal(supervisorRuns(core).length,1)
  await staleAction(() => desktop(core,'supervisor.stop',{...expected(migrated),requestId:'old-dispatch-stop'}))
  assert.equal(workerAttempt.ctx.signal.aborted,false)
  workerAttempt.finish(workerAttempt.sessionId)

  const run2 = await boundState(core,'native-fixture-2')
  assert.notEqual(run2.current.runId,oldRunId)
  attempts[1].finish(attempts[1].sessionId)
  const reviewTask = await waitTask(core,taskId,'review')
  const review = await state(core)
  const change = {id:taskId,message:'Implement fixture review feedback',
    expectedRunId:run2.current.runId,expectedRevision:reviewTask.revision}
  await assert.rejects(core.request('task.changes',{...change,profileId:'missing-fixture-profile'}))
  assert.equal((await state(core)).controlRevision,review.controlRevision)
  assert.equal(core.store.task(taskId).status,'review')
  assert.equal(eventCount(core,'task.changes',taskId),0)
  await desktop(core,'task.changes',change)
  const run3 = await boundState(core,'native-fixture-3')
  assert.notEqual(run3.current.runId,run2.current.runId)
  assert.match(attempts[2].ctx.prompt,/Implement fixture review feedback/)
  attempts[2].fail(Error('Fixture failed after review feedback'))
  await waitTask(core,taskId,'failed')
  await core.request('task.resume',{id:taskId,fromRunId:run2.current.runId,text:'Continue the earlier native session'})
  const run4 = await boundState(core,'native-fixture-4')
  assert.equal(run4.current.taskId,taskId)
  assert.equal(attempts[3].ctx.sessionId,'native-fixture-2')
  assert.equal(core.store.run(run4.current.runId).resumedFrom,run2.current.runId)
  assert.equal(supervisorRuns(core).length,4)
  assert.equal(core.store.runs().filter(run => run.taskId === worker.id).length,1)
  assert.equal(core.store.run(oldRunId).sessionId,oldThread)
  assert.ok(run4.history.some((entry: any) => entry.runId === oldRunId))
  assert.equal((await snapshot(core)).project.supervisor.runId,run4.current.runId)
})

test('真实 Git 检出阻塞时可以读取普通 Worker 并停止总控', async t => {
  const {core, attempts} = await setup(t)
  const worker = await core.request('task.create', {
    title:'Worker retained during checkout',prompt:'Continue independently',acceptance:'Review',profileId:'dsh'
  })
  await core.request('task.dispatch', {id:worker.id})
  const workerAttempt = await waitFor(() => attempts[0], 'Worker adapter never started')
  const workerRun = core.store.latest(worker.id)

  const hook = path.join(core.store.root,'.git','hooks','post-checkout')
  const entered = path.join(core.store.root,'.git','m06-checkout-entered')
  const release = path.join(core.store.root,'.git','m06-checkout-release')
  const shellPath = (file: string) => "'" + file.replaceAll('\\','/').replaceAll("'","'\\''") + "'"
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, [
    '#!/bin/sh',
    'echo ready > ' + shellPath(entered),
    'i=0',
    'while [ ! -f ' + shellPath(release) + ' ] && [ "$i" -lt 90 ]; do',
    '  sleep 1',
    '  i=$((i+1))',
    'done',
    ''
  ].join('\n'))
  chmodSync(hook,0o755)
  const launch = core.request('supervisor.start',startInput(await state(core),'slow-checkout-supervisor'))
  void launch.catch(() => undefined)
  try {
    await waitFor(() => existsSync(entered),'post-checkout did not reach its barrier')
    const held = await state(core)
    assert.equal(held.current.status,'starting')
    assert.equal(core.store.run(held.current.runId).status,'starting')
    assert.equal((await core.request('task.details',{id:worker.id})).status,'running')
    await core.request('task.steer',{id:worker.id,expectedRunId:workerRun.id,text:'Continue while checkout is blocked'})
    assert.deepEqual(workerAttempt.sent,['Continue while checkout is blocked'])
    assert.equal(existsSync(release),false)
    assert.equal(attempts.length,1)
    const stop = core.request('supervisor.stop',{...expected(held),requestId:'stop-slow-checkout'})
    await waitFor(() => core.store.run(held.current.runId).status !== 'starting','Stop did not reach the reserved Run')
    assert.equal(existsSync(release),false)
    writeFileSync(release,'go')
    await stop
    await waitTask(core,held.current.taskId,'cancelled')
    assert.equal((await state(core)).current.runId,held.current.runId)
    assert.equal(eventCount(core,'supervisor.bound',held.current.taskId),0)
    assert.equal(eventCount(core,'run.checkout.failed',held.current.taskId),1)
    assert.equal(workerAttempt.ctx.signal.aborted,false)
    assert.equal(core.store.run(workerRun.id).status,'running')
    assert.equal(attempts.length,1)
  } finally {
    writeFileSync(release,'go')
    await launch.catch(() => undefined)
  }
})
