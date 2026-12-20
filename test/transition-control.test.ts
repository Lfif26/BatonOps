import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { Store, now } from '../src/store.ts'
import { checkout, git } from '../src/git.ts'
import { TransitionControl, type TransitionPorts, type TransitionSnapshot } from '../src/transition-control.ts'

let sequence = 0

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-handoff-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Handoff Test'])
  git(root, ['config', 'user.email', 'handoff@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'baseline\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function addTask(store: Store, extra: any = {}) {
  const taskId = extra.id ?? 'T-handoff-' + (++sequence)
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    taskId,
    extra.title ?? '交接测试',
    extra.prompt ?? '完成交接测试',
    extra.acceptance ?? '测试通过',
    extra.profileId ?? 'source',
    JSON.stringify(extra.dependencies ?? []),
    extra.status ?? 'running',
    Number(extra.priority) || 0,
    now()
  )
  return store.task(taskId)
}

function addRun(store: Store, root: string, task: any, options: any = {}) {
  const attemptId = options.attemptId ?? 'A-source-' + (++sequence)
  const worktree = checkout(root, attemptId)
  const runId = options.id ?? 'R-source-' + (++sequence)
  const profile = {id: options.profileId ?? 'source', name: '来源配置', adapter: 'dsh', permissionMode: 'workspace-write'}
  store.db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run(attemptId, task.id, null, now())
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,base,branch,target,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    runId, task.id, attemptId, options.status ?? 'running', JSON.stringify(profile), options.sessionId ?? 'session-source',
    worktree.cwd, worktree.base, worktree.branch, worktree.target, now(), now()
  )
  return {run: store.run(runId), worktree}
}

function finish(store: Store, runId: string, status: string, result = '') {
  const run = store.run(runId)
  store.db.prepare('UPDATE runs SET status=?,result=?,error=?,updatedAt=? WHERE id=?').run(
    status, result, status === 'succeeded' ? null : result, now(), runId
  )
  store.markTask(run.taskId, status === 'succeeded' ? 'review' : 'cancelled')
}

function packageFor(task: any, run: any, note: string) {
  const status = git(run.cwd, ['status', '--porcelain', '--untracked-files=all'])
  return {
    taskId: task.id,
    sourceRunId: run.id,
    goal: task.prompt,
    acceptance: task.acceptance,
    result: run.result || '',
    error: run.error || '',
    next: note,
    gitStatus: status
  }
}

function portsFor(store: Store, options: any = {}) {
  const calls = {start: [] as any[], stop: [] as any[], fork: [] as any[], package: 0, preview: 0, cancelTask: [] as any[]}
  const started = new Map<string, any>()
  const forks = new Map<string, any>()
  const state = {
    live: options.live ?? true,
    draining: false,
    enabled: options.enabled ?? true,
    available: options.available ?? true,
    message: options.message ?? '',
    startErrorCode: options.startErrorCode ?? ''
  }
  const snapshot = (): TransitionSnapshot => ({
    project: {draining: state.draining},
    tasks: store.tasks(),
    runs: store.runs().map((run: any) => ({...run, live: state.live && run.id === options.sourceRunId})),
    profiles: [
      {id: 'source', name: '来源配置', adapter: 'dsh', permissionMode: 'workspace-write'},
      {id: 'target', name: '接手配置', adapter: 'dsh', permissionMode: 'workspace-write'}
    ],
    plugins: [{id: 'dsh', enabled: state.enabled, available: state.available, message: state.message}]
  })

  const ports: TransitionPorts = {
    snapshot,
    handoffPackage(_store, task, run, note) {
      calls.package += 1
      if (options.packageError) throw new Error(options.packageError)
      return packageFor(task, run, note)
    },
    formatHandoff(value) {
      calls.preview += 1
      const pkg = value as any
      return `交接 ${pkg.taskId} / ${pkg.sourceRunId}\n结果：${pkg.result}\n下一步：${pkg.next}`
    },
    async start(input) {
      if (started.has(input.requestId)) return started.get(input.requestId)
      calls.start.push(input)
      if (state.startErrorCode) {
        const code = state.startErrorCode
        state.startErrorCode = ''
        throw Object.assign(new Error('当前并发名额已满'), {code})
      }
      if (options.startError) throw new Error(options.startError)
      const task = store.task(input.taskId)
      store.db.prepare('UPDATE tasks SET status=?,profileId=?,requested=0,updatedAt=? WHERE id=?').run(
        'running', input.profileId, now(), task.id
      )
      const attemptId = 'A-handoff-' + (++sequence)
      const worktree = checkout(store.root, attemptId, {start: input.git.commit, base: input.git.base})
      const runId = 'R-handoff-' + (++sequence)
      const profile = {id: input.profileId, name: '接手配置', adapter: 'dsh', permissionMode: 'workspace-write'}
      store.db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run(attemptId, task.id, input.sourceRunId, now())
      store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,base,branch,target,startedAt,updatedAt,resumedFrom)
        VALUES(?,?,?,?,?,NULL,?,?,?,?,?,?,?)`).run(
        runId, task.id, attemptId, 'running', JSON.stringify(profile), worktree.cwd, worktree.base,
        worktree.branch, worktree.target, now(), now(), input.sourceRunId
      )
      const value = {taskId: task.id, runId, worktree}
      started.set(input.requestId, value)
      return value
    },
    async stop(input) {
      calls.stop.push(input)
      if (options.stopError) throw new Error(options.stopError)
    },
    async createFork(input) {
      if (forks.has(input.task.requestId)) return forks.get(input.task.requestId)
      calls.fork.push(input)
      if (options.forkError) throw new Error(options.forkError)
      const task = addTask(store, {
        title: input.task.title,
        prompt: input.task.prompt,
        acceptance: input.task.acceptance,
        profileId: input.task.profileId,
        status: 'queued'
      })
      store.db.prepare('UPDATE tasks SET sourceTaskId=?,priority=? WHERE id=?').run(
        input.task.sourceTaskId, input.task.priority, task.id
      )
      const value = {id: task.id, task: store.task(task.id)}
      forks.set(input.task.requestId, value)
      return value
    },
    async cancelTask(taskId, reason) {
      calls.cancelTask.push({taskId, reason})
      store.markTask(taskId, 'cancelled')
    }
  }
  return {ports, calls, state, started, forks, snapshot}
}

function input(task: any, run: any, mode: any, requestId: string, extra: any = {}) {
  return {
    id: task.id,
    fromRunId: run.id,
    profileId: 'target',
    mode,
    note: '继续检查现有改动',
    expectedRevision: storeRevision(task),
    requestId,
    ...extra
  }
}

function storeRevision(task: any) {
  return task.revision
}

async function waitFor<T>(read: () => T | Promise<T>, message: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 30_000
  do {
    const result = await read()
    if (result) return result
    await delay(20)
  } while (Date.now() < deadline)
  throw new Error(message)
}

test('Core 总控立即接力、容量等待和重启续派沿用确切控制目标', async t => {
  const root = project()
  const registry = new Registry()
  const attempts: Array<{nativeId: string; finish: () => void; signal: AbortSignal}> = []
  const cleanup = new AbortController()
  registry.modules.set('dsh', {
    id: 'dsh', title: '交接测试 Harness', probe: async () => ({available: true, capabilities: []}),
    run(ctx) {
      const nativeId = 'native-handoff-' + (attempts.length + 1)
      ctx.emit({type: 'session', sessionId: nativeId, message: '会话已确认'})
      return new Promise((resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('Fixture cancelled'), {code: 'CANCELLED'}))
        const finish = () => resolve({text: '本轮完成', sessionId: nativeId})
        attempts.push({nativeId, finish, signal: ctx.signal})
        if (ctx.signal.aborted) abort()
        else if (cleanup.signal.aborted) finish()
        else {
          ctx.signal.addEventListener('abort', abort, {once: true})
          cleanup.signal.addEventListener('abort', finish, {once: true})
        }
      })
    }
  })
  let core = new Core(root, registry)
  t.after(async () => {
    try {
      await core.request('shutdown', {mode: 'drain'})
      cleanup.abort()
      await waitFor(async () => (await core.request('ping')).active === 0, '测试执行未收尾')
    } finally { core.store.db.close() }
  })
  const supervisor = () => core.request('supervisor.state')
  const settings = (concurrency: number) => core.request('project.settings', {defaultProfileId: 'dsh', concurrency})
  await settings(2)
  const initial = await supervisor()
  const started = await core.request('supervisor.start', {profileId: 'dsh', prompt: '继续项目', requestId: 'handoff-start',
    expectedSessionId: initial.current?.id ?? null, expectedControlRevision: initial.controlRevision,
    expectedBindingRevision: initial.bindingRevision})
  const taskId = started.current.taskId
  const first = await waitFor(() => attempts[0], '首轮总控未启动')
  const firstRun = core.store.latest(taskId)
  const immediate = input(core.store.task(taskId), firstRun, 'now', 'core-now', {profileId: 'dsh'})
  const handoff = await core.request('task.handoff', immediate)
  assert.ok(first.signal.aborted)
  const second = await waitFor(() => attempts[1], '立即接力没有启动')
  const secondRun = core.store.latest(taskId)
  assert.notEqual(secondRun.id, firstRun.id)
  assert.equal(core.store.run(firstRun.id).status, 'cancelled')
  assert.equal((await supervisor()).current.runId, secondRun.id)
  assert.equal(core.snapshot().project.supervisor.threadId, second.nativeId)
  const completed = await core.request('task.handoff', immediate)
  assert.equal(completed.id, handoff.id)
  assert.equal(completed.status, 'completed')
  assert.equal(completed.targetRunId, secondRun.id)

  const worker = await core.request('task.create', {title: '占用并发名额', prompt: '普通 Worker', acceptance: '测试', profileId: 'dsh'})
  await core.request('task.dispatch', {id: worker.id})
  const runningWorker = await waitFor(() => attempts[2], '普通 Worker 未启动')
  const workerRun = core.store.latest(worker.id)
  await settings(1)
  const delayed = input(core.store.task(taskId), secondRun, 'after', 'core-after', {profileId: 'dsh'})
  const pending = await core.request('task.handoff', delayed)
  assert.equal(pending.status, 'waiting')
  assert.equal(second.signal.aborted, false)
  second.finish()
  await waitFor(() => core.store.events(0, taskId, 200).some(event => event.type === 'handoff.capacity_wait'), '交接没有进入容量等待')
  assert.equal((await core.request('task.handoff', delayed)).status, 'ready')
  assert.equal((await supervisor()).current.runId, secondRun.id)
  assert.equal(core.store.run(workerRun.id).status, 'running')
  assert.equal(runningWorker.signal.aborted, false)
  assert.equal(attempts.length, 3)

  await core.request('shutdown', {mode: 'drain'})
  runningWorker.finish()
  await waitFor(async () => (await core.request('ping')).active === 0, '普通 Worker 未正常收尾')
  assert.equal((await core.request('task.handoff', delayed)).status, 'ready')
  core.store.db.close()
  core = new Core(root, registry)
  core.schedule()
  const third = await waitFor(() => attempts[3], '重启未续派交接')
  const afterRestart = await core.request('task.handoff', delayed)
  assert.equal(afterRestart.id, pending.id)
  assert.equal(afterRestart.status, 'completed')
  assert.equal(afterRestart.targetRunId, (await supervisor()).current.runId)
  assert.equal(core.snapshot().project.supervisor.threadId, third.nativeId)
  assert.equal(core.store.latest(worker.id).id, workerRun.id)
  assert.equal(core.store.run(workerRun.id).status, 'succeeded')
  assert.equal(attempts.length, 4)

  third.finish()
  await waitFor(async () => (await core.request('ping')).active === 0, '重启后的接力未收尾')
  const thirdRun = core.store.latest(taskId)
  const frozen = input(core.store.task(taskId), thirdRun, 'now', 'core-stale', {profileId: 'dsh'})
  const {transitions} = core as unknown as {transitions: TransitionControl}
  const findStarted = transitions.ports.findStarted!
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const barrier = new Promise<void>(resolve => { release = resolve })
  transitions.ports.findStarted = async request => {
    if (request.requestId === frozen.requestId) { enter(); await barrier }
    return findStarted(request)
  }
  const stale = core.request('task.handoff', frozen)
  // The first dispatch has no receipt and is paused before the final guard.
  let atBarrier = false
  void entered.then(() => { atBarrier = true })
  try {
    await waitFor(() => atBarrier, '交接没有进入派发屏障')
    assert.equal((await core.request('snapshot')).runs.find(run => run.id === workerRun.id).status, 'succeeded')
    await core.request('task.resume', {id: taskId, fromRunId: thirdRun.id, expectedRunId: thirdRun.id, text: '手动恢复'})
    await waitFor(() => attempts[4], '手动恢复未启动')
  } finally {
    release()
    transitions.ports.findStarted = findStarted
  }
  const refused = await stale
  assert.equal(refused.status, 'failed')
  assert.match(refused.diagnostic, /来源总控控制权/)
  assert.equal(refused.targetRunId, null)
  assert.equal((await supervisor()).current.runId, core.store.latest(taskId).id)
  assert.equal(attempts[4].signal.aborted, false)
  assert.equal(attempts.length, 5)
})

test('交接预览只读，申请先校验快照、版本、最新执行和启用的目标配置，并按 requestId 幂等', async t => {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store, {id: 'T-validate'})
  const {run} = addRun(store, root, task, {id: 'R-validate'})
  writeFileSync(path.join(run.cwd, 'work.txt'), 'working\n')
  const harness = portsFor(store, {sourceRunId: run.id})
  const control = new TransitionControl(store, harness.ports)

  const preview = await control.preview({id: task.id, fromRunId: run.id, note: '预览'})
  assert.equal((preview.package as any).sourceRunId, run.id)
  assert.match(preview.text, /下一步：预览/)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM transitions').get()?.n, 0)

  const stale = input(store.task(task.id), run, 'now', 'stale-revision', {expectedRevision: 99})
  await assert.rejects(control.request(stale), /版本已变化/)
  harness.state.draining = true
  await assert.rejects(control.request(input(store.task(task.id), run, 'after', 'draining')), /收尾/)
  harness.state.draining = false
  harness.state.enabled = false
  await assert.rejects(control.request(input(store.task(task.id), run, 'after', 'disabled', {profileId: 'source'})), /插件已关闭/)
  harness.state.enabled = true
  harness.state.available = false
  harness.state.message = '待检测'
  harness.state.live = true

  const first = await control.request(input(store.task(task.id), run, 'now', 'request-one'))
  assert.equal(first.status, 'stopping')
  assert.equal(harness.calls.stop.length, 1)
  assert.equal(harness.calls.start.length, 0)
  const packageCalls = harness.calls.package
  const repeated = await control.request(input(store.task(task.id), run, 'now', 'request-one'))
  assert.equal(repeated.id, first.id)
  assert.equal(harness.calls.package, packageCalls)
  assert.equal(harness.calls.stop.length, 1)
  await assert.rejects(control.request(input(store.task(task.id), run, 'now', 'request-one', {note: '改主意'})), /请求 ID/)
  await assert.rejects(control.request(input(store.task(task.id), run, 'after', 'request-two')), /已有交接/)
})

test('旧四字段绑定修订与新接力修订同值、旧五字段接力修订过期均拒绝派发', async t => {
  const root = project(), store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store), {run} = addRun(store,root,task)
  const harness = portsFor(store,{sourceRunId:run.id})
  const target = ['S-legacy',task.id,run.id]
  let token: string
  harness.ports.supervisorGuard = () => token
  const control = new TransitionControl(store,harness.ports)
  for (const suffix of [[7],[7,6]]) {
    token = JSON.stringify([...target,...suffix])
    harness.state.live = true
    store.markRun(run.id,'running')
    store.markTask(task.id,'running')
    const pending = await control.request(input(store.task(task.id),run,'after','old-' + suffix.length))
    assert.equal(pending.status,'waiting')
    token = JSON.stringify([...target,'handoff',7])
    harness.state.live = false
    finish(store,run.id,'succeeded')
    await control.onRunFinished(run.id)
    const refused = control.view(pending.id)!
    assert.equal(refused.status,'failed')
    assert.match(refused.diagnostic,/来源总控控制权已变化/)
    assert.equal(harness.calls.start.length,0)
  }
})

test('真实并发名额满时保留 ready，retryReady 只续派已持久化的交接', async t => {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store, {id: 'T-capacity'})
  const {run} = addRun(store, root, task, {id: 'R-capacity'})
  finish(store, run.id, 'succeeded', '来源完成')
  const harness = portsFor(store, {sourceRunId: run.id, live: false, startErrorCode: 'AO_WAIT_CAPACITY'})
  const control = new TransitionControl(store, harness.ports)

  const waiting = await control.request(input(store.task(task.id), run, 'after', 'capacity-one'))
  assert.equal(waiting.status, 'ready')
  assert.match(waiting.diagnostic, /并发名额/)
  assert.equal(harness.calls.start.length, 1)
  assert.ok(store.events(0, task.id, 50).some((event: any) => event.type === 'handoff.capacity_wait'))

  await control.retryReady()
  assert.equal(control.view(waiting.id)?.status, 'completed')
  assert.equal(harness.calls.start.length, 2)
})

test('立即接力先停止来源，在 finally 钩子确认终态后再从一致快照建立独立工作树', async t => {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store, {id: 'T-now'})
  const {run, worktree: source} = addRun(store, root, task, {id: 'R-now'})
  writeFileSync(path.join(source.cwd, 'draft.txt'), 'source draft\n')
  const harness = portsFor(store, {sourceRunId: run.id})
  const control = new TransitionControl(store, harness.ports)

  const queued = await control.request(input(task, run, 'now', 'now-one'))
  assert.equal(queued.status, 'stopping')
  assert.equal(harness.calls.start.length, 0, '来源未结束前不能派发')
  assert.equal(git(root, ['show', queued.git.commit + ':draft.txt']), 'source draft')
  const sourceBranch = git(source.cwd, ['symbolic-ref', '--short', 'HEAD'])

  finish(store, run.id, 'cancelled', '用户要求立即接力')
  harness.state.live = false
  await control.onRunFinished(run.id)
  await control.onRunFinished(run.id)
  assert.equal(harness.calls.stop.length, 1)
  assert.equal(harness.calls.start.length, 1)
  const start = harness.calls.start[0]
  assert.equal(start.sourceRunId, run.id)
  assert.equal(start.fork, false)
  const completed = control.view(queued.id)!
  const target = store.run(completed.targetRunId!)
  assert.equal(readFileSync(path.join(target.cwd, 'draft.txt'), 'utf8').replace(/\r\n/g, '\n'), 'source draft\n')
  assert.notEqual(target.cwd, source.cwd)
  assert.equal(git(source.cwd, ['symbolic-ref', '--short', 'HEAD']), sourceBranch)
  assert.equal(control.view(queued.id)?.status, 'completed')
  assert.ok(control.view(queued.id)?.targetRunId)
})

test('本轮结束后接力不打断来源，在终态重新读取最终工作树与结果', async t => {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store, {id: 'T-after'})
  const {run, worktree: source} = addRun(store, root, task, {id: 'R-after'})
  writeFileSync(path.join(source.cwd, 'first.txt'), 'first\n')
  const harness = portsFor(store, {sourceRunId: run.id})
  const control = new TransitionControl(store, harness.ports)

  const queued = await control.request(input(task, run, 'after', 'after-one'))
  assert.equal(queued.status, 'waiting')
  assert.equal(harness.calls.stop.length, 0)
  assert.equal(harness.calls.start.length, 0)

  writeFileSync(path.join(source.cwd, 'second.txt'), 'second\n')
  finish(store, run.id, 'succeeded', '来源完成')
  harness.state.live = false
  await control.onRunFinished(run.id)
  assert.equal(harness.calls.start.length, 1)
  const start = harness.calls.start[0]
  assert.match(start.handoffText, /结果：来源完成/)
  assert.equal(git(root, ['show', start.git.commit + ':first.txt']), 'first')
  assert.equal(git(root, ['show', start.git.commit + ':second.txt']), 'second')
  assert.equal(control.view(queued.id)?.status, 'completed')
})

test('派生创建新工单并从运行中的来源快照建立独立分支，来源工单与工作树保持原样', async t => {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store, {id: 'T-fork', title: '来源工单'})
  const {run, worktree: source} = addRun(store, root, task, {id: 'R-fork'})
  writeFileSync(path.join(source.cwd, 'fork-draft.txt'), 'fork draft\n')
  const sourceRevision = store.task(task.id).revision
  const sourceBranch = git(source.cwd, ['symbolic-ref', '--short', 'HEAD'])
  const harness = portsFor(store, {sourceRunId: run.id})
  const control = new TransitionControl(store, harness.ports)

  const made = await control.request(input(task, run, 'fork', 'fork-one'))
  assert.equal(harness.calls.stop.length, 0)
  assert.equal(harness.calls.fork.length, 1)
  assert.equal(harness.calls.start.length, 1)
  assert.equal(made.status, 'completed')
  assert.notEqual(made.targetTaskId, task.id)
  assert.equal(store.task(made.targetTaskId!).sourceTaskId, task.id)
  assert.equal(store.task(task.id).revision, sourceRevision)
  assert.equal(git(source.cwd, ['symbolic-ref', '--short', 'HEAD']), sourceBranch)
  const start = harness.calls.start[0]
  assert.equal(start.fork, true)
  assert.equal(git(root, ['show', start.git.commit + ':fork-draft.txt']), 'fork draft')
  assert.equal(start.git.cwd, source.cwd)
  const target = store.run(made.targetRunId!)
  assert.equal(readFileSync(path.join(target.cwd, 'fork-draft.txt'), 'utf8').replace(/\r\n/g, '\n'), 'fork draft\n')
  assert.notEqual(target.cwd, source.cwd)

  const repeated = await control.request(input(store.task(task.id), run, 'fork', 'fork-one'))
  assert.equal(repeated.id, made.id)
  assert.equal(harness.calls.fork.length, 1)
  assert.equal(harness.calls.start.length, 1)
})

test('取消撤销挂起交接且 finally 不误派；重启后从持久快照继续一次', async t => {
  const root = project()
  const store = new Store(root)
  const task = addTask(store, {id: 'T-recover'})
  const {run, worktree: source} = addRun(store, root, task, {id: 'R-recover'})
  writeFileSync(path.join(source.cwd, 'persisted.txt'), 'persisted\n')
  const firstHarness = portsFor(store, {sourceRunId: run.id})
  const first = new TransitionControl(store, firstHarness.ports)
  const queued = await first.request(input(task, run, 'after', 'recover-one'))
  assert.equal(queued.status, 'waiting')

  store.db.prepare("UPDATE runs SET status='lost',updatedAt=? WHERE id=?").run(now(), run.id)
  store.markTask(task.id, 'blocked')
  store.db.close()

  const restoredStore = new Store(root)
  t.after(() => restoredStore.db.close())
  const restoredHarness = portsFor(restoredStore, {sourceRunId: run.id, live: false})
  const restored = new TransitionControl(restoredStore, restoredHarness.ports)
  await restored.recover()
  await restored.recover()
  assert.equal(restoredHarness.calls.start.length, 1)
  assert.equal(restored.view(queued.id)?.status, 'completed')
  assert.equal(restoredHarness.calls.start[0].git.tree, queued.git.tree)

  const second = addTask(restoredStore, {id: 'T-cancel'})
  const secondRun = addRun(restoredStore, root, second, {id: 'R-cancel'})
  const secondHarness = portsFor(restoredStore, {sourceRunId: secondRun.run.id})
  const control = new TransitionControl(restoredStore, secondHarness.ports)
  const waiting = await control.request(input(second, secondRun.run, 'after', 'cancel-one'))
  await control.onTaskCancelled(second.id)
  finish(restoredStore, secondRun.run.id, 'cancelled', '取消来源')
  secondHarness.state.live = false
  await control.onRunFinished(secondRun.run.id)
  assert.equal(control.view(waiting.id)?.status, 'cancelled')
  assert.equal(secondHarness.calls.start.length, 0)
})

test('工作树或派发失败会留下诊断，终态钩子不会重复误派', async t => {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  const task = addTask(store, {id: 'T-failure'})
  const {run, worktree: source} = addRun(store, root, task, {id: 'R-failure'})
  writeFileSync(path.join(source.cwd, 'failure.txt'), 'failure\n')
  const harness = portsFor(store, {sourceRunId: run.id, startError: '测试启动失败'})
  const control = new TransitionControl(store, harness.ports)
  const queued = await control.request(input(task, run, 'after', 'failure-one'))
  finish(store, run.id, 'succeeded', '来源完成')
  harness.state.live = false
  await control.onRunFinished(run.id)
  const failed = control.view(queued.id)
  assert.equal(failed?.status, 'failed')
  assert.match(failed?.diagnostic ?? '', /测试启动失败/)
  assert.ok(store.events(0, task.id, 50).some((event: any) => event.type === 'handoff.failed'))
  await control.onRunFinished(run.id)
  assert.equal(harness.calls.start.length, 1)

  const branchTask = addTask(store, {id: 'T-branch'})
  const branchRun = addRun(store, root, branchTask, {id: 'R-branch'})
  git(branchRun.worktree.cwd, ['checkout', '-b', 'unexpected'])
  const branchHarness = portsFor(store, {sourceRunId: branchRun.run.id})
  const branchControl = new TransitionControl(store, branchHarness.ports)
  await assert.rejects(branchControl.preview({id: branchTask.id, fromRunId: branchRun.run.id}), /切换分支/)
})

test('starting 状态重开：目标分支漂移拒绝未启动交接，已落盘目标 Run 仍可吸收', async t => {
  const root = project()
  const store = new Store(root)
  const task = addTask(store, {id: 'T-starting-drift'})
  const {run, worktree: source} = addRun(store, root, task, {id: 'R-starting-drift'})
  writeFileSync(path.join(source.cwd, 'drift.txt'), 'drift\n')
  const firstHarness = portsFor(store, {sourceRunId: run.id})
  const first = new TransitionControl(store, firstHarness.ports)
  const queued = await first.request(input(task, run, 'after', 'starting-drift-unstarted'))
  store.db.prepare("UPDATE runs SET status='succeeded',updatedAt=? WHERE id=?").run(now(), run.id)
  store.markTask(task.id, 'review')
  store.db.prepare("UPDATE transitions SET status='starting',updatedAt=? WHERE id=?").run(now(), queued.id)
  store.db.close()

  git(root, ['checkout', '-b', 'other-branch'])
  const reopened = new Store(root)
  t.after(() => reopened.db.close())
  const driftHarness = portsFor(reopened, {sourceRunId: run.id, live: false})
  const driftControl = new TransitionControl(reopened, driftHarness.ports)
  await driftControl.recover()
  assert.equal(driftHarness.calls.start.length, 0)
  assert.equal(driftControl.view(queued.id)?.status, 'failed')
  assert.match(driftControl.view(queued.id)?.diagnostic ?? '', /项目当前分支已改变/)

  // 已有目标 Run 时应直接吸收，不受关停期间切分支影响。
  git(root, ['checkout', 'main'])
  const absorbedTask = addTask(reopened, {id: 'T-starting-absorbed'})
  const {run: absorbedSource} = addRun(reopened, root, absorbedTask, {id: 'R-starting-absorbed'})
  const absorbedHarness = portsFor(reopened, {sourceRunId: absorbedSource.id})
  const absorbedControl = new TransitionControl(reopened, absorbedHarness.ports)
  const absorbedQueued = await absorbedControl.request(input(absorbedTask, absorbedSource, 'after', 'starting-drift-absorbed'))
  const existingTargetRun = addRun(reopened, root, absorbedTask, {id: 'R-starting-target'}).run
  reopened.db.prepare("UPDATE transitions SET status='starting',targetRunId=?,updatedAt=? WHERE id=?")
    .run(existingTargetRun.id, now(), absorbedQueued.id)
  git(root, ['checkout', 'other-branch'])
  await absorbedControl.recover()
  assert.equal(absorbedHarness.calls.start.length, 0)
  assert.equal(absorbedControl.view(absorbedQueued.id)?.status, 'completed')
  assert.equal(absorbedControl.view(absorbedQueued.id)?.targetRunId, existingTargetRun.id)
})
