import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { Store, now } from '../src/store.ts'
import type { RunContext } from '../src/contracts.ts'
import {
  SupervisorWake,
  SUPERVISOR_WAKE_CURSOR_KEY,
  readWakeSettings,
  saveWakeSettings
} from '../src/supervisor-wake.ts'

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-wake-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'baseline\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function registry(run: (ctx: RunContext) => Promise<{text: string; sessionId?: string}>) {
  const plugins = new Registry()
  plugins.modules.set('dsh', {id: 'dsh', title: 'Test DSH', probe: async () => ({available: true, capabilities: []}), run})
  return plugins
}

async function waitFor(check: () => boolean, message = '等待超时') {
  for (let index = 0; index < 200; index += 1) {
    if (check()) return
    await delay(15)
  }
  throw new Error(message)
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

async function stopCoreAndRemove(core: Core, root: string) {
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
      (async () => {
        for (let i = 0; i < 600; i += 1) {
          if (closed && core.live.size === 0) break
          await delay(25)
        }
        if (closed) await idle
      })(),
      delay(15_000)
    ])
    try { if (core.store.db.isOpen) core.store.db.close() } catch {}
  }
  await removeTempDir(root)
}

const create = (core: Core, title: string, extra: any = {}) => core.request('task.create', {
  title,
  prompt: title,
  acceptance: '复核',
  profileId: 'dsh',
  ...extra
})

function seedIdleSupervisor(store: Store, root: string) {
  const at = now()
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,requested,priority,updatedAt,kind,sourceTaskId)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'T-supervisor', '项目总控', '处理项目', '复核', 'dsh', '[]', 'review', 0, 0, at, 'supervisor', null
  )
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,requested,priority,updatedAt,kind,sourceTaskId)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'T-worker', '子工单', '完成子工单', '复核', 'dsh', '[]', 'review', 0, 0, at, 'worker', null
  )
  store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,?,?)')
    .run('A-supervisor', 'T-supervisor', null, at)
  store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,?,?)')
    .run('A-worker', 'T-worker', null, at)
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'R-supervisor', 'T-supervisor', 'A-supervisor', 'succeeded',
    JSON.stringify({id: 'dsh', adapter: 'dsh', name: 'DSH'}), 'native-supervisor', root,
    'ao/supervisor', 'base', 'main', '空闲', '', at, at
  )
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'R-worker', 'T-worker', 'A-worker', 'succeeded',
    JSON.stringify({id: 'dsh', adapter: 'dsh', name: 'DSH'}), 'native-worker', root,
    'ao/worker', 'base', 'main', '完成', '', at, at
  )
  store.set('supervisor.lifecycle', {
    version: 1,
    current: {id: 'S-supervisor', taskId: 'T-supervisor', runId: 'R-supervisor', managed: true,
      active: false, status: 'review', nativeSessionId: 'native-supervisor'},
    history: []
  })
}

test('唤醒设置默认关闭、范围校验并持久化', t => {
  const root = project()
  const store = new Store(root)
  t.after(async () => {
    store.db.close()
    await removeTempDir(root)
  })
  assert.deepEqual(readWakeSettings(store), {
    enabled: false, delayMs: 750, maxWaitMs: 3000, maxEvents: 20, minIntervalMs: 15000, revision: 0
  })
  assert.throws(() => saveWakeSettings(store, {enabled: true, delayMs: 0}), /合并延迟/)
  assert.throws(() => saveWakeSettings(store, {enabled: true, maxWaitMs: 50, delayMs: 100}), /最长等待/)
  const saved = saveWakeSettings(store, {enabled: true, delayMs: 120, maxWaitMs: 600, maxEvents: 5, minIntervalMs: 1000})
  assert.equal(saved.enabled, true)
  assert.equal(saved.revision, 1)
  assert.equal(readWakeSettings(store).maxEvents, 5)
  assert.throws(() => saveWakeSettings(store, {enabled: false, expectedRevision: 0}), /刷新/)
})

test('重复客户端只唤醒一次，进程重开不重放已处理事件', async t => {
  const root = project()
  const store = new Store(root)
  let first: SupervisorWake | undefined
  let second: SupervisorWake | undefined
  let restarted: SupervisorWake | undefined
  t.after(async () => {
    first?.dispose()
    second?.dispose()
    restarted?.dispose()
    store.db.close()
    await removeTempDir(root)
  })
  seedIdleSupervisor(store, root)
  saveWakeSettings(store, {enabled: true, delayMs: 15, maxWaitMs: 60, maxEvents: 5, minIntervalMs: 0})
  let calls = 0
  first = new SupervisorWake({store, resume: () => { calls += 1 }})
  second = new SupervisorWake({store, resume: () => { calls += 1 }})

  const seq = store.event('task.review', '子工单已完成', 'T-worker', 'R-worker')
  await waitFor(() => calls > 0, '重复客户端没有唤醒')
  await delay(80)
  assert.equal(calls, 1)
  const batches = store.db.prepare("SELECT result FROM operations WHERE id LIKE 'supervisor.wake.batch:%'").all()
    .map((row: any) => JSON.parse(String(row.result)))
  assert.equal(batches.length, 1)
  assert.deepEqual(batches[0].seqs, [seq])
  assert.equal(batches[0].status, 'done')
  assert.ok(store.get(SUPERVISOR_WAKE_CURSOR_KEY, 0) >= seq)

  first.dispose()
  second.dispose()
  restarted = new SupervisorWake({store, resume: () => { calls += 1 }})
  restarted.observe({seq, type: 'task.review', data: {}})
  await delay(80)
  assert.equal(calls, 1)
  assert.equal(restarted.status().pendingCount, 0)

  store.event('task.failed', '普通错误不应唤醒', 'T-worker', 'R-worker')
  await delay(60)
  assert.equal(calls, 1)
  const next = store.event('run.failed', '子工单失败', 'T-worker', 'R-worker', {code: 'E_TEST'})
  await waitFor(() => calls === 2, '重开后新关键事件没有唤醒')
  assert.ok(restarted.status().cursor >= next)
  store.db.prepare("UPDATE tasks SET status='paused' WHERE id='T-supervisor'").run()
  store.event('task.review', '暂停时不应唤醒', 'T-worker', 'R-worker')
  await delay(80)
  assert.equal(calls, 2)
})

test('同一短窗口内的关键事件有界合并，一批一个 requestId', async t => {
  const root = project()
  const store = new Store(root)
  let wake: SupervisorWake | undefined
  t.after(async () => {
    wake?.dispose()
    store.db.close()
    await removeTempDir(root)
  })
  seedIdleSupervisor(store, root)
  saveWakeSettings(store, {enabled: true, delayMs: 15, maxWaitMs: 50, maxEvents: 3, minIntervalMs: 0})
  let calls = 0
  wake = new SupervisorWake({store, resume: () => { calls += 1 }})
  const seqs: number[] = []
  for (let index = 0; index < 10; index += 1) {
    seqs.push(store.event('task.review', '批量子工单 ' + index, 'T-worker', 'R-worker'))
  }
  await waitFor(() => calls >= 4, '没有按上限分批唤醒')
  await delay(120)
  const batches = store.db.prepare("SELECT result FROM operations WHERE id LIKE 'supervisor.wake.batch:%' ORDER BY rowid").all()
    .map((row: any) => JSON.parse(String(row.result)))
  assert.equal(calls, batches.length)
  assert.ok(batches.length >= 4)
  for (const batch of batches) {
    assert.ok(batch.seqs.length > 0 && batch.seqs.length <= 3)
    assert.match(batch.requestId, /^wake-/)
  }
  assert.equal(new Set(batches.map((batch: any) => batch.requestId)).size, batches.length)
  assert.ok(wake.status().cursor >= seqs[seqs.length - 1])
})

test('Wake 丢弃换绑前事件，仅恢复持有当前令牌的同一 task/Run', async t => {
  const root = project()
  const store = new Store(root)
  seedIdleSupervisor(store, root)
  saveWakeSettings(store, {enabled: true, delayMs: 500, maxWaitMs: 600})
  let token: string | null = 'lifecycle:epoch-1'
  const calls: string[][] = []
  const wake = new SupervisorWake({
    store,
    supervisorGuard(taskId, runId, operation) {
      assert.deepEqual([taskId, runId, operation], ['T-supervisor', 'R-supervisor', 'wake'])
      return token
    },
    resume(taskId, text, runId) { calls.push([taskId, runId, text]) }
  })
  t.after(async () => {
    wake.dispose()
    store.db.close()
    await removeTempDir(root)
  })

  const old = store.event('task.review', '旧绑定事件', 'T-worker', 'R-worker')
  token = 'lifecycle:epoch-2'
  assert.equal((await wake.flush())?.reason, 'supervisor-target-changed')
  assert.equal(calls.length, 0)
  assert.ok(wake.status().cursor >= old)

  token = null
  store.event('task.review', '无恢复资格', 'T-worker', 'R-worker')
  assert.equal((await wake.flush())?.reason, 'supervisor-not-idle')
  assert.equal(calls.length, 0)

  token = 'lifecycle:epoch-3'
  const current = store.event('task.review', '当前绑定事件', 'T-worker', 'R-worker')
  const result = await wake.flush()
  assert.equal(result?.status, 'done')
  assert.deepEqual(result?.seqs, [current])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, 2), ['T-supervisor', 'R-supervisor'])
  assert.match(calls[0][2], /当前绑定事件/)
})

test('Wake 领取后再次核对目标，资格失效时记录跳过且不调用 resume', async t => {
  const root = project()
  const store = new Store(root)
  seedIdleSupervisor(store, root)
  saveWakeSettings(store, {enabled: true, delayMs: 500, maxWaitMs: 600})
  const wake = new SupervisorWake({
    store,
    supervisorGuard() {
      const claimed = store.get('supervisor.wake.last')?.status === 'claimed'
      return claimed ? null : 'lifecycle:epoch'
    },
    resume() { assert.fail('领取后失去控制权不能恢复总控') }
  })
  t.after(async () => {
    wake.dispose()
    store.db.close()
    await removeTempDir(root)
  })
  const seq = store.event('task.review', '待唤醒事件', 'T-worker', 'R-worker')
  const result = await wake.flush()
  assert.equal(result?.status, 'skipped')
  assert.equal(result?.reason, 'supervisor-target-changed')
  assert.deepEqual([result?.taskId, result?.runId], ['T-supervisor', 'R-supervisor'])
  assert.deepEqual(result?.seqs, [seq])
  assert.equal((await wake.flush()), null)
})

test('Wake 记录归属后仍要求适配器启用，并在领取后核对同一归属', async t => {
  const root = project()
  const store = new Store(root)
  const target = {taskId: 'T-supervisor', runId: 'R-supervisor', token: 'lifecycle:epoch'}
  const ownership = () => store.get('supervisor.wake.last')?.status === 'claimed'
    ? {...target, token: 'lifecycle:changed'} : target
  const wake = new SupervisorWake({
    store,
    supervisorOwnership: ownership,
    supervisorGuard: () => ownership().token,
    resume() { assert.fail('资格或归属变化后不能恢复总控') }
  })
  t.after(async () => {
    wake.dispose()
    store.db.close()
    await removeTempDir(root)
  })
  seedIdleSupervisor(store, root)
  wake.save({enabled: true, delayMs: 10_000, maxWaitMs: 10_000, minIntervalMs: 0})

  const disabled = store.event('task.review', '适配器关闭前交付', 'T-worker', 'R-worker')
  store.set('enabled', {dsh: false})
  assert.equal((await wake.flush())?.reason, 'supervisor-not-idle')
  assert.equal(wake.status().cursor, disabled)

  store.set('enabled', {dsh: true})
  const changed = store.event('task.review', '领取后归属变化', 'T-worker', 'R-worker')
  const result = await wake.flush()
  assert.equal(result?.status, 'skipped')
  assert.equal(result?.reason, 'supervisor-target-changed')
  assert.deepEqual(result?.seqs, [changed])
  assert.equal(wake.status().cursor, changed)
})

for (const change of ['自然收尾','空绑定首绑','外部接手首绑','继承后首绑','冲突入队','换绑','暂停','停止','重派'] as const) {
  test('真实 Core 的合批窗口内总控' + change, async t => {
    const { Core } = await import('../src/core.ts')
    const root = project()
    const sessions: Array<string | undefined | null> = []
    let release!: () => void
    const firstRunGate = new Promise<void>(resolve => { release = resolve })
    const inherited = change === '继承后首绑'
    const activeAttempt = inherited ? 2 : 1
    const lateConfirmation = ['空绑定首绑','外部接手首绑','继承后首绑','换绑'].includes(change)
    const natural = change === '自然收尾' || (lateConfirmation && change !== '换绑')
    const core = new Core(root, registry(async ctx => {
      if (ctx.profile?.role?.id !== 'supervisor') return {text: 'Worker 完成交付'}
      sessions.push(ctx.sessionId)
      const sessionId = 'native-supervisor-' + sessions.length
      const confirm = () => ctx.emit({type: 'session', sessionId, message: 'ready'})
      if (sessions.length !== activeAttempt || !lateConfirmation) confirm()
      if (sessions.length === activeAttempt) {
        await firstRunGate
        if (lateConfirmation) confirm()
        if (change === '暂停' || change === '重派') throw Object.assign(Error('quota'), {code: 'QUOTA'})
      }
      return {text: '总控收尾', sessionId}
    }))
    const wake = (core as unknown as {supervisorWake: SupervisorWake}).supervisorWake
    const closeWindow = Promise.withResolvers<void>(), flush = wake.flush.bind(wake)
    // Exercise event capture and the actual flush at opposite sides of the change, even under slow checkout.
    t.mock.method(wake,'flush',async () => { await closeWindow.promise; return flush() })
    t.after(async () => {
      release()
      closeWindow.resolve()
      wake.dispose()
      await stopCoreAndRemove(core, root)
    })
    await core.request('project.settings', {concurrency: 2})
    if (change === '外部接手首绑') await core.request('project.bind',{threadId:'external-pending',harness:'codex'})
    const start = await core.request('supervisor.start', {profileId: 'dsh', prompt: '处理项目', requestId: 'start'})
    const taskId = start.current.taskId
    if (inherited) {
      await waitFor(() => core.store.task(taskId).status === 'review')
      await core.request('task.resume',{id:taskId,fromRunId:core.store.latest(taskId).id})
    }
    await waitFor(() => sessions.length === activeAttempt, '总控未进入执行')
    const firstRun = core.store.latest(taskId)
    const before = await core.request('supervisor.state')
    assert.equal(firstRun.status, 'running')
    assert.equal(before.current.conflict, null)
    const originalBinding = core.store.get('supervisor')
    if (lateConfirmation) {
      assert.equal(firstRun.formalSessionId,null)
      assert.equal(firstRun.inheritedSessionId,inherited ? 'native-supervisor-1' : null)
    }
    if (change === '冲突入队') core.store.set('supervisor',{...originalBinding,threadId:'unverified-session'})

    await core.request('supervisor.wake.save', {
      enabled: true, delayMs: 10_000, maxWaitMs: 60_000, minIntervalMs: 0
    })
    const worker = await create(core, '合批窗口内交付的 Worker')
    await core.request('task.dispatch', {id: worker.id})
    await waitFor(() => core.store.task(worker.id).status === 'review')
    const [seq] = wake.status().pending
    assert.equal(wake.status().pendingCount, 1)
    assert.equal(core.store.events(0, worker.id).find(event => event.type === 'task.review')?.seq, seq)
    assert.equal(core.store.run(firstRun.id).status, 'running')
    if (change === '冲突入队') core.store.set('supervisor',originalBinding)

    if (change === '停止') {
      await core.request('supervisor.stop', {requestId: 'stop', expectedSessionId: before.current.id,
        expectedBindingRevision: before.bindingRevision, expectedControlRevision: before.controlRevision})
    }
    release()
    const settled = change === '停止' ? 'cancelled' : change === '暂停' || change === '重派' ? 'blocked' : 'review'
    await waitFor(() => core.store.task(taskId).status === settled)
    if (change === '暂停') {
      assert.equal((await core.request('task.pause', {id: taskId})).status, 'paused')
    } else if (change === '重派') {
      await core.request('task.dispatch', {id: taskId})
      await waitFor(() => sessions.length === 2 && core.store.task(taskId).status === 'review')
      assert.notEqual(core.store.latest(taskId).id, firstRun.id)
    } else if (change === '换绑') {
      const {bindingRevision} = await core.request('supervisor.state')
      await core.request('project.bind', {requestId: 'bind', harness: 'dsh', threadId: 'external-supervisor',
        expectedBindingRevision: bindingRevision})
      assert.ok((await core.request('supervisor.state')).bindingRevision > bindingRevision)
    } else if (natural) {
      const after = await core.request('supervisor.state')
      assert.deepEqual([after.current.id, after.current.runId, after.bindingRevision],
        [before.current.id, firstRun.id, lateConfirmation ? (before.bindingRevision ?? 0) + 1 : before.bindingRevision])
      assert.ok(after.controlRevision > before.controlRevision)
    }

    closeWindow.resolve()
    const result = await wake.flush()
    assert.deepEqual(result?.seqs, [seq])
    assert.ok(wake.status().cursor >= seq)
    if (natural) {
      assert.equal(result?.status, 'done')
      assert.equal(result?.runId, firstRun.id)
      assert.equal(result?.eventCount, 1)
      await waitFor(() => sessions.length === activeAttempt + 1 && core.store.task(taskId).status === 'review')
      assert.equal(sessions[activeAttempt], core.store.run(firstRun.id).sessionId)
      assert.equal(core.store.latest(taskId).resumedFrom, firstRun.id)
      assert.match(core.store.get('followup.' + taskId), new RegExp('#' + seq + ' · task.review · ' + worker.title))
    } else {
      assert.equal(result?.status, 'skipped')
      assert.equal(result?.reason, 'supervisor-target-changed')
      assert.equal(sessions.length, change === '重派' ? 2 : 1)
    }
    assert.equal(await wake.flush(), null)
  })
}

test('排队总控在首个 Run 预留前收到 Worker 交付，首绑收尾后唤醒一次', async t => {
  const { Core } = await import('../src/core.ts')
  const root = project(), gate = Promise.withResolvers<void>()
  const sessions: (string|undefined)[] = []
  const core = new Core(root,registry(async ctx => {
    if (ctx.profile?.role?.id !== 'supervisor') {
      await gate.promise
      return {text:'Worker 完成交付'}
    }
    sessions.push(ctx.sessionId)
    return {text:'总控完成',sessionId:'queued-native-session'}
  }))
  const wake = (core as unknown as {supervisorWake: SupervisorWake}).supervisorWake
  t.after(async () => {
    gate.resolve()
    wake.dispose()
    await stopCoreAndRemove(core, root)
  })
  await core.request('project.settings',{concurrency:1})
  await core.request('supervisor.wake.save',{enabled:true,delayMs:10_000,maxWaitMs:60_000,minIntervalMs:0})
  const worker = await create(core,'暂占唯一执行名额')
  await core.request('task.dispatch',{id:worker.id})
  await waitFor(() => core.store.runs().some(run => run.taskId === worker.id && run.status === 'running'))
  const {current} = await core.request('supervisor.start',{profileId:'dsh',prompt:'继续项目',requestId:'wake-queued'})
  assert.deepEqual([current.status,current.runId],['starting',null])
  gate.resolve()
  await waitFor(() => core.store.task(current.taskId).status === 'review')
  const run = core.store.latest(current.taskId)
  const delivered = core.store.events(0,worker.id).find(event => event.type === 'task.review')!
  const reserved = core.store.events(0,current.taskId).find(event => event.type === 'run.starting')!
  assert.ok(delivered.seq < reserved.seq)
  const batch = await wake.flush()
  assert.deepEqual([batch?.status,batch?.runId,batch?.seqs],['done',run.id,[delivered.seq]])
  await waitFor(() => sessions.length === 2 && core.store.task(current.taskId).status === 'review')
  assert.deepEqual(sessions,[undefined,'queued-native-session'])
  assert.equal(await wake.flush(),null)
})

test('真实 Core 用可计数执行器证明空闲总控唤醒及排除项', async t => {
  const { Core } = await import('../src/core.ts')
  const root = project()
  const counts: string[] = []
  let worker = 0
  let keyWorkersEntered = 0
  let releaseKeyWorkers = () => {}
  const keyWorkersReady = new Promise<void>(resolve => { releaseKeyWorkers = resolve })
  const core = new Core(root, registry(async ctx => {
    const supervisor = ctx.profile?.role?.id === 'supervisor'
    const slot = supervisor ? 'supervisor' : 'worker-' + (worker += 1)
    counts.push(slot)
    // 三张关键工单先全部完成异步检出，再一起返回，确保 task.review 落在同一个合并窗口内。
    if (!supervisor && ctx.prompt.includes('关键事件')) {
      keyWorkersEntered += 1
      if (keyWorkersEntered === 3) releaseKeyWorkers()
      const released = await Promise.race([
        keyWorkersReady.then(() => true),
        delay(10_000, undefined, {ref: false}).then(() => false)
      ])
      assert.ok(released, '关键事件 Worker 没有同时进入执行')
    }
    const sessionId = supervisor ? 'native-supervisor' : 'native-' + slot
    ctx.emit({type: 'session', sessionId, message: 'ready'})
    if (ctx.prompt.includes('配额阻塞')) throw Object.assign(Error('quota'), {code: 'QUOTA'})
    return {text: supervisor ? '项目总控空闲' : '完成 ' + slot, sessionId}
  }))
  const wake = (core as unknown as {supervisorWake: SupervisorWake}).supervisorWake
  t.after(async () => {
    wake.dispose()
    await stopCoreAndRemove(core, root)
  })
  const supervisorRuns = () => counts.filter(item => item === 'supervisor').length
  await core.request('policy.save', {manualAcceptance: true})

  // 3 个 Worker 需同时占用执行名额才能进入同一批；第 4 个名额留给空闲总控恢复。
  await core.request('project.settings', {concurrency: 4})

  const started = await core.request('supervisor.start', {profileId: 'dsh', prompt: '处理项目', requestId: 'wake-start'})
  const supervisorTaskId = started.current.taskId
  await waitFor(() => core.store.task(supervisorTaskId).status === 'review', '总控没有进入空闲待验收')
  const firstRun = core.store.latest(supervisorTaskId)
  assert.equal(supervisorRuns(), 1)

  const quiet = await create(core, '默认关闭事件')
  await core.request('task.dispatch', {id: quiet.id})
  await waitFor(() => core.store.task(quiet.id).status === 'review')
  await delay(150)
  assert.equal(supervisorRuns(), 1)

  for (let index = 0; index < 20; index += 1) core.snapshot()
  await delay(100)
  assert.equal(supervisorRuns(), 1)

  const saved = await core.request('supervisor.wake.save', {
    enabled: true, delayMs: 20, maxWaitMs: 80, maxEvents: 10, minIntervalMs: 0
  })
  assert.equal(saved.settings.enabled, true)
  assert.equal(core.snapshot().project.supervisorWake.settings.enabled, true)
  await delay(120)
  assert.equal(supervisorRuns(), 1)

  const keyTasks = []
  for (let index = 0; index < 3; index += 1) keyTasks.push(await create(core, '关键事件 ' + index))
  for (const task of keyTasks) await core.request('task.dispatch', {id: task.id})
  for (const task of keyTasks) await waitFor(() => core.store.task(task.id).status === 'review')
  await waitFor(() => supervisorRuns() === 2, '空闲总控没有按关键事件唤醒')
  await waitFor(() => core.store.task(supervisorTaskId).status === 'review', '唤醒后总控没有回到空闲')

  const secondRun = core.store.latest(supervisorTaskId)
  assert.equal(secondRun.resumedFrom, firstRun.id)
  assert.equal(secondRun.sessionId, 'native-supervisor')
  const wakeState = await core.request('supervisor.wake.state')
  assert.equal(wakeState.lastBatch.status, 'done')
  assert.equal(wakeState.lastBatch.eventCount, 3)
  assert.match(wakeState.lastBatch.requestId, /^wake-/)
  assert.ok(wakeState.cursor >= Math.max(...wakeState.lastBatch.seqs))
  const followup = core.store.get('followup.' + supervisorTaskId, '')
  assert.match(followup, /关键事件唤醒/)
  assert.match(followup, new RegExp(wakeState.lastBatch.requestId))

  await delay(220)
  assert.equal(supervisorRuns(), 2)
  for (let index = 0; index < 20; index += 1) core.snapshot()
  await delay(100)
  assert.equal(supervisorRuns(), 2)

  const blocked = await create(core, '配额阻塞', {prompt: '配额阻塞'})
  await core.request('task.dispatch', {id: blocked.id})
  await waitFor(() => core.store.task(blocked.id).status === 'blocked')
  await delay(120)
  assert.equal(supervisorRuns(), 2)

  const workerRun = core.store.latest(keyTasks[0].id)
  core.store.event('user.steer', '外部聊天补充', keyTasks[0].id, workerRun.id)
  core.store.event('approval', '外部审批', keyTasks[0].id, workerRun.id)
  await delay(120)
  assert.equal(supervisorRuns(), 2)

  await core.request('supervisor.wake.save', {delayMs: 10_000, maxWaitMs: 60_000, minIntervalMs: 300_000})
  const heldEvent = core.store.event('task.review', '恢复前事件', keyTasks[0].id, workerRun.id)
  const beforeResume = await core.request('supervisor.state')
  assert.equal(beforeResume.current.runId, secondRun.id)
  await core.request('task.resume', {id: supervisorTaskId, fromRunId: secondRun.id,
    expectedRunId: secondRun.id, text: '手动恢复总控'})
  await waitFor(() => supervisorRuns() === 3 && core.store.task(supervisorTaskId).status === 'review')
  const thirdRun = core.store.latest(supervisorTaskId)
  const afterResume = await core.request('supervisor.state')
  assert.equal(afterResume.current.runId, thirdRun.id)
  // Flush the real Core subscriber deterministically after the target changes.
  const skipped = await wake.flush()
  assert.equal(skipped?.reason, 'supervisor-target-changed')
  assert.deepEqual(skipped?.seqs, [heldEvent])
  assert.equal(supervisorRuns(), 3)

  await core.request('supervisor.wake.save', {delayMs: 20, maxWaitMs: 80, minIntervalMs: 0})
  await core.request('supervisor.stop', {requestId: 'wake-stop', expectedSessionId: afterResume.current.id,
    expectedBindingRevision: afterResume.bindingRevision, expectedControlRevision: afterResume.controlRevision})
  await waitFor(() => core.store.task(supervisorTaskId).status === 'cancelled')
  const afterStop = await create(core, '停止后事件')
  await core.request('task.dispatch', {id: afterStop.id})
  await waitFor(() => core.store.task(afterStop.id).status === 'review')
  await delay(150)
  assert.equal(supervisorRuns(), 3)
  assert.equal((await core.request('supervisor.wake.state')).lastBatch.status, 'skipped')
})
