import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { boundSupervisorTarget, viewSnapshot } from '../desktop/bridge.mjs'
import { openSupervisorRoute } from '../desktop/intervention-main.mjs'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'
import { Store } from '../src/store.ts'
import { SUPERVISOR_CONTROL_OWNED_KEY, SUPERVISOR_LIFECYCLE_KEY } from '../src/supervisor-control.ts'
import { call } from '../src/transport.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const sourceRoot = path.resolve(here, '..')

function canSpawn() {
  try {
    const result = spawnSync(process.execPath, ['-e', ''], {encoding: 'utf8', windowsHide: true})
    return !result.error && result.status === 0
  } catch {
    return false
  }
}

const spawnSkip = canSpawn()
  ? false
  : '当前环境禁止 Node 子进程；M06 IPC 端到端用例需要启动临时服务与临时 Git 仓'

type AdapterCall = {
  source: string
  sequence: number
  behavior: string
  sessionId: string
  model: string
  tokens: number
  cwd: string
  prompt: string
}

type Fixture = {
  root: string
  support: string
  runner: string
  log: string
}

function initFixtureRepo(root: string) {
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO M06 Fixture'])
  git(root, ['config', 'user.email', 'm06-fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'M06 deterministic IPC fixture\n')
  git(root, ['add', 'README.md'])
  const tree = git(root, ['write-tree'])
  const commit = git(root, ['commit-tree', tree, '-m', 'fixture baseline'])
  git(root, ['update-ref', 'refs/heads/main', commit])
}

function fixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m06-ipc-repo-'))
  const support = mkdtempSync(path.join(tmpdir(), 'ao-m06-ipc-fixture-'))
  initFixtureRepo(root)
  const log = path.join(support, 'adapter-calls.jsonl')
  const runner = path.join(support, 'server-runner.mjs')
  const registryUrl = pathToFileURL(path.join(sourceRoot, 'src/registry.ts')).href
  const serverUrl = pathToFileURL(path.join(sourceRoot, 'src/server.ts')).href
  // This runner injects a deterministic adapter into the real server entrypoint.
  // No external provider, credential, account, or model is reachable from it.
  writeFileSync(runner, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Registry } from ${JSON.stringify(registryUrl)}

const log = ${JSON.stringify(log)}
const calls = () => {
  if (!existsSync(log)) return 0
  return readFileSync(log, 'utf8').split(/\\r?\\n/).filter(Boolean).length
}
const adapter = {
  id: 'fixture',
  title: 'M06 deterministic IPC adapter',
  probe: async () => ({
    available: true,
    version: 'fixture-1',
    message: 'Deterministic test adapter. It never calls a real model.',
    capabilities: ['deterministic-session', 'abort']
  }),
  run: async ctx => {
    const sequence = calls() + 1
    const sessionId = 'fixture-session-' + sequence
    const behavior = String(ctx.profile.fixtureBehavior || 'complete')
    appendFileSync(log, JSON.stringify({
      sequence,
      behavior,
      sessionId,
      model: 'deterministic-fixture/no-model',
      provider: 'deterministic-fixture',
      tokens: 0,
      cwd: ctx.cwd,
      prompt: ctx.prompt,
      source: 'deterministic-test-adapter'
    }) + '\\n')
    ctx.emit({type: 'session', sessionId, message: 'deterministic fixture ready',
      data: {model: 'deterministic-fixture/no-model', provider: 'deterministic-fixture'}})
    if (behavior === 'hang') {
      return await new Promise((_resolve, reject) => {
        const cancelled = () => reject(Object.assign(new Error('deterministic fixture cancelled'), {code: 'CANCELLED'}))
        if (ctx.signal.aborted) return cancelled()
        ctx.signal.addEventListener('abort', cancelled, {once: true})
      })
    }
    writeFileSync(join(ctx.cwd, 'fixture-critical-event.txt'), 'deterministic fixture output\\n')
    return {text: 'deterministic fixture completed without a model call', sessionId}
  }
}

const methods = {
  has: key => key === 'fixture',
  defaults: () => ({fixture: true}),
  profileFields: key => key === 'fixture' ? {fixtureBehavior: 'string'} : {},
  load: async key => {
    if (key !== 'fixture') throw new Error('fixture adapter unavailable')
    return adapter
  },
  list: (enabled = {}) => [{
    id: 'fixture',
    title: 'M06 deterministic IPC adapter',
    available: enabled.fixture !== false,
    enabled: enabled.fixture !== false,
    message: 'Deterministic test adapter; no real model access.',
    capabilities: ['deterministic-session', 'abort']
  }],
  refresh: async (_profiles, enabled = {}) => methods.list(enabled)
}
for (const [name, value] of Object.entries(methods)) Registry.prototype[name] = value

process.argv = [process.execPath, 'server', ${JSON.stringify(root)}]
await import(${JSON.stringify(serverUrl)})
`)
  return {root, support, runner, log}
}

type Server = {child: ChildProcess, stderr: () => string}

async function startServer(item: Fixture, errors: string[]): Promise<Server> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', item.runner], {
    cwd: item.root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const output: string[] = []
  child.stdout?.on('data', chunk => output.push(String(chunk)))
  child.stderr?.on('data', chunk => {
    const text = String(chunk)
    output.push(text)
    errors.push(text)
  })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('临时 IPC 服务提前退出：' + output.join('').trim().slice(-2000))
    }
    try {
      await call(item.root, 'ping', {}, 800)
      return {child, stderr: () => output.join('')}
    } catch {
      await delay(50)
    }
  }
  await stopServer({child, stderr: () => output.join('')})
  throw new Error('临时 IPC 服务启动超时：' + output.join('').trim().slice(-2000))
}

async function stopServer(server: Server | null) {
  const child = server?.child
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await Promise.race([exited, delay(5000, undefined, {ref: false})])
}

function adapterCalls(item: Fixture): AdapterCall[] {
  if (!existsSync(item.log)) return []
  return readFileSync(item.log, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  message: string,
  timeoutMs = 60_000
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(40)
  }
  throw new Error(message)
}

test('M06 经真实服务 IPC、临时 Git 仓与确定性 adapter 验证空闲重开、关键事件取回和总控接力', {
  skip: spawnSkip,
  timeout: 300_000
}, async t => {
  const item = fixture()
  const errors: string[] = []
  let server: Server | null = null
  const ipc = async (method: string, params: any = {}, timeout = 60_000) => {
    try {
      return await call(item.root, method, params, timeout)
    } catch (error) {
      const status = server?.child.exitCode ?? server?.child.signalCode ?? 'running'
      throw new Error(method + ' failed (server ' + status + '): ' + String(error) +
        '\n' + (server?.stderr().trim() || errors.join('').trim()), {cause:error})
    }
  }
  const window = () => ({call: ipc})

  t.after(async () => {
    await stopServer(server)
    for (const directory of [item.root, item.support]) {
      try { rmSync(directory, {recursive: true, force: true, maxRetries: 3, retryDelay: 50}) } catch { /* retain path in the failure output */ }
    }
  })

  server = await startServer(item, errors)
  const firstWindow = window()
  const secondWindow = window()

  await firstWindow.call('profile.save', {
    id: 'fixture-supervisor',
    name: '确定性总控（测试专用）',
    adapter: 'fixture',
    fixtureBehavior: 'hang',
    model: 'deterministic-fixture/no-model',
    permissionMode: 'workspace-write'
  })
  await firstWindow.call('profile.save', {
    id: 'fixture-worker',
    name: '确定性 Worker（测试专用）',
    adapter: 'fixture',
    fixtureBehavior: 'complete',
    model: 'deterministic-fixture/no-model',
    permissionMode: 'workspace-write'
  })
  await firstWindow.call('project.settings', {defaultProfileId: 'fixture-supervisor', concurrency: 2})

  // Opening and polling two independent views must not start the supervisor.
  for (let index = 0; index < 4; index += 1) {
    const [left, right, leftSnapshot, rightSnapshot] = await Promise.all([
      firstWindow.call('supervisor.state', {reason: '窗口一空闲'}),
      secondWindow.call('supervisor.state', {reason: '窗口二空闲'}),
      firstWindow.call('snapshot', {}),
      secondWindow.call('snapshot', {})
    ])
    assert.equal(left.current, null)
    assert.equal(right.current, null)
    assert.equal(leftSnapshot.tasks.length, 0)
    assert.equal(rightSnapshot.tasks.length, 0)
  }
  assert.equal(adapterCalls(item).length, 0,
    '普通快照/总控状态轮询启动了确定性 adapter；验收证据必须明确这是零模型调用检查')

  const criticalTask = await firstWindow.call('task.create', {
    title: '关键事件 · 确定性待验收',
    prompt: '只写确定性 fixture 文件',
    acceptance: 'task.review 可从 IPC 取回并进入总控接力',
    profileId: 'fixture-worker',
    requestId: 'm06-critical-task'
  })
  await firstWindow.call('task.dispatch', {id: criticalTask.id})
  await waitFor(async () => {
    const snapshot = await secondWindow.call('snapshot', {})
    return snapshot.tasks.find((task: any) => task.id === criticalTask.id)?.status === 'review'
  }, '确定性 Worker 没有进入待验收')

  const workerCalls = adapterCalls(item)
  assert.equal(workerCalls.length, 1)
  assert.equal(workerCalls[0].source, 'deterministic-test-adapter')
  assert.equal(workerCalls[0].tokens, 0)
  assert.equal(workerCalls[0].model, 'deterministic-fixture/no-model')
  assert.ok(workerCalls[0].cwd.includes(path.join('.ao', 'worktrees')), 'Worker 未在临时 Git 仓的独立工作树运行')
  assert.equal(readFileSync(path.join(workerCalls[0].cwd, 'fixture-critical-event.txt'), 'utf8').trim(),
    'deterministic fixture output')

  const criticalEvents = await secondWindow.call('events.wait', {
    taskId: criticalTask.id,
    after: 0,
    timeoutMs: 1500,
    all: false
  })
  const firstCritical = criticalEvents.events.find((event: any) => event.type === 'task.review')
  assert.ok(firstCritical, '关键 task.review 事件无法经正常 IPC 取回')
  const workerRun = (await secondWindow.call('snapshot', {})).runs
    .find((run: any) => run.taskId === criticalTask.id)
  assert.equal(firstCritical.runId, workerRun.id)

  // A fresh window still shares the same backend and persists the event.
  const reopenedWindow = window()
  const reopenedSnapshot = await reopenedWindow.call('snapshot', {})
  const reopenedState = await reopenedWindow.call('supervisor.state', {reason: '重新打开窗口'})
  assert.equal(reopenedSnapshot.tasks.find((task: any) => task.id === criticalTask.id)?.status, 'review')
  assert.equal(reopenedState.current, null)
  assert.equal(adapterCalls(item).length, 1, '重新打开窗口不应启动总控或 Worker')

  // The same user action from two windows is one supervisor task and one run.
  const startParams = {
    profileId: 'fixture-supervisor',
    prompt: '读取关键事件并接手项目',
    reason: 'M06 关键事件接力',
    requestId: 'm06-start-after-critical-event',
    expectedSessionId: null,
    expectedBindingRevision: reopenedState.bindingRevision,
    expectedControlRevision: reopenedState.controlRevision
  }
  const started = await Promise.all([
    firstWindow.call('supervisor.start', startParams),
    reopenedWindow.call('supervisor.start', startParams)
  ])
  const supervisorTaskId = started.find(result => result.current?.taskId)?.current.taskId
  assert.ok(supervisorTaskId)
  assert.equal(started.filter(result => result.current?.taskId === supervisorTaskId).length, 2,
    '两个窗口应读到同一个总控会话')
  await waitFor(async () => {
    const snapshot = await secondWindow.call('snapshot', {})
    const supervisor = snapshot.tasks.find((task: any) => task.kind === 'supervisor')
    const run = snapshot.runs.find((item: any) => item.taskId === supervisorTaskId)
    return supervisor?.status === 'running' && !!run?.sessionId &&
      snapshot.project.supervisor?.threadId === run.sessionId
  }, '总控没有进入运行状态并确认原生绑定')

  let snapshot = await secondWindow.call('snapshot', {})
  const supervisorTasks = snapshot.tasks.filter((task: any) => task.kind === 'supervisor')
  assert.equal(supervisorTasks.length, 1, '双窗口同一启动请求创建了多张总控工单')
  const supervisorRun = snapshot.runs.find((run: any) => run.taskId === supervisorTaskId)
  assert.ok(supervisorRun?.sessionId?.startsWith('fixture-session-'))
  assert.match(supervisorTasks[0].prompt, /关键事件 · 确定性待验收/, '总控接手摘要没有关键事件关联的待验收工单')
  assert.match(supervisorTasks[0].prompt, /项目状态摘要/, '总控没有取得可接力项目摘要')
  assert.equal(snapshot.project.supervisor.threadId, supervisorRun.sessionId, '总控原生入口未绑定')
  assert.equal(adapterCalls(item).length, 2, '总控启动应只产生一个确定性执行')
  const beforeRestart = await firstWindow.call('supervisor.state', {})
  assert.equal((await firstWindow.call('supervisor.start', {...startParams})).replay, true)

  // Polling the running supervisor and reopening a view remains read-only.
  for (let index = 0; index < 3; index += 1) {
    await Promise.all([
      secondWindow.call('supervisor.state', {reason: '运行中视图一'}),
      reopenedWindow.call('supervisor.state', {reason: '运行中视图二'})
    ])
  }
  assert.equal(adapterCalls(item).length, 2)

  const criticalEventSeq = firstCritical.seq
  await stopServer(server)
  server = null

  // A backend reopen must recover persisted state without launching either role.
  server = await startServer(item, errors)
  const afterRestartA = window()
  const afterRestartB = window()
  assert.equal(adapterCalls(item).length, 2, '服务重新打开时自动启动了确定性 adapter')

  const [restartState, secondRestartState] = await Promise.all([
    afterRestartA.call('supervisor.state', {reason: '服务重开窗口一'}),
    afterRestartB.call('supervisor.state', {reason: '服务重开窗口二'})
  ])
  assert.equal(adapterCalls(item).length, 2, '重开后读取总控状态产生了模型/适配器调用')
  assert.equal(restartState.current.taskId, supervisorTaskId)
  assert.equal(secondRestartState.current.taskId, supervisorTaskId)
  assert.equal(restartState.current.status, 'lost', '失联总控没有进入可恢复的 lost 状态')
  assert.equal(restartState.current.taskStatus, 'blocked')
  assert.equal(restartState.current.active, false)
  assert.equal(restartState.current.nativeSessionId, supervisorRun.sessionId, '重开后旧原生会话入口丢失')
  assert.equal(restartState.bindingRevision, beforeRestart.bindingRevision)
  assert.ok(restartState.controlRevision > beforeRestart.controlRevision)
  assert.equal(secondRestartState.controlRevision, restartState.controlRevision)
  assert.equal((await afterRestartA.call('supervisor.start', {...startParams})).replay, true)
  const oldWindowStop = await afterRestartB.call('supervisor.stop', {
    requestId: 'm06-old-stop', expectedSessionId: beforeRestart.current.id,
    expectedBindingRevision: beforeRestart.bindingRevision, expectedControlRevision: beforeRestart.controlRevision
  })
  assert.equal(oldWindowStop.stale, true)

  const recoveredCritical = await afterRestartB.call('events', {
    after: 0,
    taskId: criticalTask.id,
    limit: 500
  })
  assert.ok(recoveredCritical.some((event: any) => event.seq === criticalEventSeq && event.type === 'task.review'),
    '关键事件在服务重开后不可取回')

  const resumeParams = {
    requestId: 'm06-resume-after-reopen', expectedTaskId: supervisorTaskId,
    expectedSessionId: restartState.current.id, expectedRunId: supervisorRun.id,
    expectedBindingRevision: restartState.bindingRevision, expectedControlRevision: restartState.controlRevision
  }
  const resumed = await Promise.all([
    afterRestartA.call('supervisor.resume', resumeParams),
    afterRestartB.call('supervisor.resume', resumeParams)
  ])
  assert.equal(resumed.filter(result => result.current?.taskId === supervisorTaskId).length, 2)
  await waitFor(async () => {
    const state = await afterRestartA.call('supervisor.state', {reason: '等待恢复执行'})
    return state.current?.status === 'running' && state.current?.runId !== supervisorRun.id &&
      state.current?.nativeSessionId === 'fixture-session-3'
  }, '重启后的总控没有恢复执行')

  const allCalls = adapterCalls(item)
  assert.equal(allCalls.length, 3, '双窗口并发恢复应只新建一个确定性执行')
  const resumedCall = allCalls[2]
  assert.match(resumedCall.prompt, /关键事件 · 确定性待验收/, '恢复执行没有取得待验收关键事件')
  assert.match(resumedCall.prompt, /项目总控交接/, '恢复执行没有取得持久化交接摘要')
  assert.equal(resumedCall.tokens, 0)
  assert.equal(resumedCall.model, 'deterministic-fixture/no-model')

  snapshot = await afterRestartA.call('snapshot', {})
  const resumedRun = snapshot.runs.find((run: any) => run.taskId === supervisorTaskId && run.status === 'running')
  assert.ok(resumedRun)
  assert.notEqual(resumedRun.id, supervisorRun.id)
  assert.equal(snapshot.project.supervisor.threadId, resumedRun.sessionId)
  assert.equal((await afterRestartB.call('supervisor.resume', {...resumeParams})).replay, true)
  assert.equal((await afterRestartB.call('supervisor.start', {...startParams})).stale, true)
  assert.ok(snapshot.events.some((event: any) => event.type === 'supervisor.resumed' &&
    event.taskId === supervisorTaskId && event.runId === resumedRun.id),
  '恢复路径没有留下可复核的总控恢复事件')
  assert.deepEqual(snapshot.usage, {}, '确定性 fixture 不应产生真实模型费用记录')

  t.diagnostic(JSON.stringify({
    evidence: 'deterministic-test-adapter, not a real model or account',
    adapterCalls: allCalls.map(item => ({sequence: item.sequence, behavior: item.behavior, tokens: item.tokens})),
    supervisorTaskId,
    criticalEventSeq,
    recoveredRunId: resumedRun.id,
    stderr: errors.join('').trim() || null
  }))
})

const legacyThread = 'legacy-native-thread'
const legacyAt = '2026-11-20T10:00:00.000Z'
const legacyTaskId = 'T-legacy-supervisor'
const legacyRunId = 'R-legacy-supervisor'

function seedLegacyRun(store: Store, {
  taskId = legacyTaskId, runId = legacyRunId, kind = 'supervisor', adapter = 'dsh',
  taskStatus = 'review', runStatus = 'succeeded', threadId = legacyThread
} = {}) {
  const attemptId = 'A-' + runId
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(taskId, 'Legacy task', 'Continue', 'Review', 'dsh', '[]', taskStatus, legacyAt, kind)
  store.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run(attemptId, taskId, legacyAt)
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?)`).run(runId, taskId, attemptId, runStatus,
    JSON.stringify({id:'dsh', name:'Recorded profile', adapter, permissionMode:'workspace-write'}),
    threadId, legacyAt, legacyAt)
}

const phases = [
  {id:'empty', task:'review', run:'succeeded'},
  {id:'starting', task:'queued', run:null},
  {id:'running', task:'running', run:'running'},
  {id:'review', task:'review', run:'succeeded'},
  {id:'stopping', task:'running', run:'stopping'},
  {id:'stopped', task:'cancelled', run:'cancelled'},
  {id:'failed', task:'failed', run:'failed'},
  {id:'lost', task:'blocked', run:'lost'},
  {id:'handoff', task:'review', run:'succeeded'}
] as const
const legacyObject = {threadId:legacyThread,harness:'dsh',boundAt:legacyAt}
const formats = [
  {id:'absent', binding:null, revision:null},
  {id:'string', binding:legacyThread, revision:0},
  {id:'legacy-object', binding:legacyObject, revision:0},
  {id:'revision-only', binding:{revision:8}, revision:8},
  {id:'external', binding:{...legacyObject,source:'external',revision:8}, revision:8},
  ...['managed','migration'].map(source => ({
    id:source, binding:{...legacyObject,source,revision:8,taskId:legacyTaskId,runId:legacyRunId}, revision:8
  }))
]

test('旧库排队总控重开后经 Core 派发并正式接管绑定', {skip:spawnSkip}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m06-queued-binding-'))
  t.after(() => rmSync(root, {recursive:true,force:true,maxRetries:3,retryDelay:50}))
  const external = {...legacyObject,source:'external',revision:8}
  const handoffFrom = 'bound:' + legacyThread
  const cases = [
    {name:'legacy-object / startup schedule',binding:legacyObject,revision:0,claim:{expectedBindingRevision:0,handoffFrom},startup:true},
    {name:'external',binding:external,revision:8,claim:{expectedBindingRevision:8}},
    {name:'legacy-object without revision',binding:legacyObject,revision:0,claim:{handoffFrom}},
    {name:'external without revision',binding:external,revision:8,claim:{handoffFrom}},
    {name:'stale revision',binding:external,revision:8,claim:{expectedBindingRevision:7,handoffFrom},conflict:true},
    {name:'stale binding proof',binding:external,revision:8,
      claim:{expectedBindingRevision:8,handoffBinding:['external',null,null,'dsh','older-thread']},conflict:true},
    {name:'no handoff evidence',binding:legacyObject,revision:0,claim:{},conflict:true},
    {name:'different external target',binding:external,revision:8,claim:{handoffFrom:'bound:older-thread'},conflict:true},
    {name:'different legacy target with the same revision',binding:legacyObject,revision:0,
      claim:{expectedBindingRevision:0,handoffFrom:'bound:older-thread'},conflict:true},
    {name:'already managed',binding:{...external,source:'managed',taskId:'T-other',runId:'R-other'},
      revision:8,claim:{expectedBindingRevision:8,handoffFrom},conflict:true}
  ]
  for (const item of cases) {
    await t.test(item.name, async () => {
      const cwd = mkdtempSync(path.join(root, 'repo-'))
      initFixtureRepo(cwd)
      const store = new Store(cwd)
      try {
        store.transaction(() => {
          store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind,requested)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(legacyTaskId,'Queued supervisor','Continue','Review','dsh','[]',
            'queued',legacyAt,'supervisor',1)
          store.set('supervisor',item.binding)
          store.set(SUPERVISOR_CONTROL_OWNED_KEY,[legacyTaskId])
          store.set(SUPERVISOR_LIFECYCLE_KEY,{version:1,history:[],current:{
            id:'S-legacy',taskId:legacyTaskId,runId:null,managed:true,status:'starting',profileId:'dsh',
            nativeSessionId:null,...item.claim
          }})
        })
      } finally { store.db.close() }

      const sessionId = 'queued-takeover-session'
      let launches = 0
      const registry = new Registry()
      registry.modules.set('dsh', {
        id:'dsh', title:'Queued binding fixture', probe:async () => ({available:true,capabilities:[]}),
        run:async ctx => {
          launches += 1
          ctx.emit({type:'session',sessionId,message:'Fixture confirmed the session'})
          return {text:'Fixture completed'}
        }
      })
      const core = new Core(cwd,registry)
      let managedBinding: unknown
      try {
        const {view,binding} = await readMigratedProject(core,'supervisor.state')
        assert.equal(view.current.id,'S-legacy')
        assert.equal(view.current.status,'starting')
        assert.equal(view.current.runId,null)
        assert.equal(view.bindingRevision,item.revision)
        assert.deepEqual(binding,item.binding)
        assert.equal(core.store.task(legacyTaskId).requested,1)
        assert.equal(core.store.runs().length,0)
        assert.equal(view.current.awaitingBinding,!item.conflict)
        assert.equal(view.current.handoffPending,!item.conflict)

        const profileId = item.startup || item.conflict ? 'dsh' : 'queued-takeover'
        const dispatch = {id:legacyTaskId,profileId,expectedRunId:null}
        if (item.conflict) {
          assert.ok(view.current.conflict)
          await assert.rejects(core.request('task.dispatch',dispatch), /项目原生绑定与当前受管执行不一致/)
          assert.equal(core.store.task(legacyTaskId).requested,1)
          assert.equal(core.store.runs().length,0)
          assert.equal(launches,0)
          return
        }

        assert.equal(view.current.conflict,null)
        const pendingKey = view.current.native.targetKey
        assert.equal((await core.request('supervisor.open',{targetKey:pendingKey})).sessionId,item.binding.threadId)
        assert.deepEqual(boundSupervisorTarget(core.snapshot()),{kind:'copy',sessionId:item.binding.threadId})
        assert.equal(view.current.expectedBindingRevision,item.revision)
        if (!item.startup) await core.request('profile.save',{id:profileId,name:'Queued takeover fixture',adapter:'dsh'})
        const requested = await core.request('task.dispatch',dispatch)
        assert.equal(requested.requested,1)
        if (item.startup) {
          // The unchanged request is idempotent. The service schedules the recovered queue at startup.
          assert.equal(core.store.runs().length,0)
          core.schedule()
        }
        await waitFor(() => core.store.task(legacyTaskId).status === 'review', 'Queued supervisor did not finish')
        const [run] = core.store.runs()
        assert.equal(core.store.runs().length,1)
        assert.equal(launches,1)
        assert.equal(run.taskId,legacyTaskId)
        assert.equal(run.profile.id,profileId)
        assert.equal(run.status,'succeeded')
        assert.equal(run.formalSessionId,sessionId)
        const completed = await readMigratedProject(core,'snapshot')
        assert.equal(completed.view.current.id,'S-legacy')
        assert.equal(completed.view.current.conflict,null)
        assert.equal(completed.view.current.awaitingBinding,false)
        assert.equal(completed.view.bindingRevision,item.revision + 1)
        assert.equal(completed.binding.source,'managed')
        assert.equal(completed.binding.confirmation,'formal')
        assert.equal(completed.binding.threadId,sessionId)
        assert.equal(completed.binding.taskId,legacyTaskId)
        assert.equal(completed.binding.runId,run.id)
        managedBinding = completed.binding
      } finally {
        try {
          await waitFor(async () => (await core.request('ping')).active === 0, 'Queued fixture did not drain')
        } finally { core.store.db.close() }
      }

      const reopened = new Core(cwd,migrationRegistry())
      try {
        const {view,binding} = await readMigratedProject(reopened,'supervisor.open')
        assert.equal(view.current.conflict,null)
        assert.equal(view.bindingRevision,item.revision + 1)
        assert.deepEqual(binding,managedBinding)
        assert.equal(reopened.store.runs().length,1)
        assert.equal(reopened.store.events(0,legacyTaskId,100).filter(event => event.type === 'supervisor.bound').length,1)
      } finally { reopened.store.db.close() }
    })
  }
})

function migrationRegistry() {
  const registry = new Registry()
  registry.modules.set('dsh', {
    id:'dsh', title:'Migration fixture', probe:async () => ({available:true,capabilities:[]}),
    run:async () => assert.fail('A read or process recovery started a Harness')
  })
  return registry
}

async function readMigratedProject(core: Core, first: 'snapshot'|'supervisor.state'|'supervisor.open') {
  const methods = [...new Set([first, 'snapshot', 'supervisor.state', 'supervisor.open'])]
  const reads: Record<string, any> = {}
  let openError: unknown
  for (const method of methods) {
    reads[method] = method === 'supervisor.open'
      ? await core.request(method, {}).catch(error => {
        openError = error
        return null
      })
      : await core.request(method, {})
  }
  const view = reads['supervisor.state']
  const top = reads.snapshot.project
  const open = reads['supervisor.open']
  if (view.current?.conflict) {
    assert.equal((openError as Error)?.message,view.current.conflict)
    assert.equal(top.supervisorConflict,view.current.conflict)
    assert.equal(top.supervisorMigrationConflict,view.current.conflict)
    assert.equal(boundSupervisorTarget(reads.snapshot),null)
    assert.equal(view.current.native,null)
    assert.equal(view.current.nativeLink,null)
    const action = view.current.actions.find((entry: any) => entry.id === 'open')
    assert.deepEqual([action?.enabled,action?.reason],[false,view.current.conflict])
  } else if (openError) assert.match(String(openError), /找不到指定|没有保存可用/)
  assert.equal(top.supervisorControlRevision, view.controlRevision)
  assert.equal(top.supervisor?.revision ?? (typeof top.supervisor === 'string' || top.supervisor?.threadId ? 0 : null),
    view.bindingRevision)
  assert.equal(open?.runId ?? null, view.current?.native?.runId ?? null)
  assert.equal(open?.sessionId ?? null, view.current?.native?.sessionId ?? null)
  if (view.current?.managed && !view.current.conflict && top.supervisor?.source !== 'external' &&
      !view.current.handoffPending && view.current.nativeSessionId) {
    assert.equal(top.supervisor.threadId, view.current.nativeSessionId)
    assert.equal(top.supervisor.runId, view.current.runId)
    assert.equal(top.supervisor.harness, view.current.native.adapter)
  }
  if (view.current?.conflict) {
    assert.equal(view.current.actions.find((action: any) => action.id === 'start')?.enabled, false)
    assert.equal(view.current.actions.find((action: any) => action.id === 'resume')?.enabled, false)
  }
  return {view, binding:top.supervisor,open,snapshot:reads.snapshot}
}

test('SQLite 迁移矩阵覆盖 7 种绑定 × 9 种阶段，读取顺序和连续重开不推进修订', {skip:spawnSkip}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m06-migration-matrix-'))
  t.after(() => rmSync(root, {recursive:true,force:true,maxRetries:3,retryDelay:50}))
  git(root, ['init', '-b', 'main'])
  writeFileSync(path.join(root,'.git','info','exclude'), '.ao/\n')
  const registry = migrationRegistry()
  const entryPoints = ['snapshot','supervisor.state','supervisor.open'] as const
  for (const [formatIndex, format] of formats.entries()) {
    for (const [phaseIndex, phase] of phases.entries()) {
      await t.test(format.id + ' / ' + phase.id, () => checkCell(format,phase,formatIndex + phaseIndex))
    }
  }

  async function checkCell(format: typeof formats[number], phase: typeof phases[number], index: number) {
    const cwd = path.join(root, format.id + '-' + phase.id)
    mkdirSync(cwd)
    const store = new Store(cwd)
    try {
      store.transaction(() => {
        if (format.binding !== null) store.set('supervisor', format.binding)
        store.set(SUPERVISOR_CONTROL_OWNED_KEY, [legacyTaskId])
        seedLegacyRun(store, {taskStatus:phase.task,runStatus:phase.run ?? 'succeeded'})
        if (phase.id === 'starting') store.db.prepare('UPDATE tasks SET requested=1 WHERE id=?').run(legacyTaskId)
        if (phase.id !== 'empty') store.set(SUPERVISOR_LIFECYCLE_KEY, {version:1,history:[],current:{
          id:'S-legacy',taskId:legacyTaskId,runId:phase.run ? legacyRunId : null,managed:true,
          status:phase.id,harness:'dsh',profileId:'dsh',nativeSessionId:phase.run ? legacyThread : null
        }})
      })
    } finally { store.db.close() }

    const oldBinding = ['string','legacy-object'].includes(format.id)
    const migrates = (oldBinding && !['starting','handoff'].includes(phase.id)) ||
      (format.id === 'absent' && !['empty','starting','handoff'].includes(phase.id))
    let persisted: unknown
    let projection: unknown
    for (let reopen = 0; reopen < 3; reopen += 1) {
      const core = new Core(cwd,registry)
      try {
        const beforeRead = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
        const result = await readMigratedProject(core, entryPoints[(index + reopen) % entryPoints.length])
        assert.deepEqual(core.store.get(SUPERVISOR_LIFECYCLE_KEY), beforeRead, '读取入口不得落盘')
        assert.equal(result.view.bindingRevision, migrates ? (format.revision ?? 0) + 1 : format.revision)
        if (migrates) {
          assert.equal(result.binding.source, 'migration')
          assert.equal(result.binding.taskId, legacyTaskId)
          assert.equal(result.binding.runId, legacyRunId)
        }
        if (format.id === 'external') {
          assert.deepEqual(result.binding, format.binding)
          assert.equal(result.view.current.managed, phase.id === 'starting')
        }
        if (phase.id === 'empty' && ['managed','migration'].includes(format.id)) {
          assert.equal(result.view.current.managed, true)
          assert.equal(result.view.current.runId, legacyRunId)
          assert.equal(result.view.current.conflict, null)
        }
        if (phase.id === 'handoff') {
          assert.ok(result.view.history.some((item: any) => item.id === 'S-legacy'))
          assert.ok(result.view.current?.runId !== legacyRunId || result.view.current.conflict,
            '已经交接的 Run 不能重新取得总控操作资格')
        }
        const events = core.store.events(0, undefined, 1000)
        assert.equal(events.filter(event => event.type === 'supervisor.bound').length, migrates ? 1 : 0)
        assert.equal(events.filter(event => event.type === 'run.lost').length,
          ['running','stopping'].includes(phase.id) ? 1 : 0)
        if (reopen === 0) {
          persisted = beforeRead
          projection = {current:result.view.current,history:result.view.history,open:result.open}
        } else {
          assert.deepEqual(beforeRead, persisted)
          assert.deepEqual({current:result.view.current,history:result.view.history,open:result.open},projection)
        }
      } finally { core.store.db.close() }
    }
  }
})

test('迁移核对工单种类、owned 登记、Run 归属、会话和 Harness，等待输入的在途 Run 重开为 lost', {
  skip:spawnSkip
}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m06-migration-evidence-'))
  t.after(() => rmSync(root, {recursive:true,force:true,maxRetries:3,retryDelay:50}))
  git(root, ['init', '-b', 'main'])
  writeFileSync(path.join(root,'.git','info','exclude'), '.ao/\n')
  const registry = migrationRegistry()
  const cases = [
    {name:'worker-in-owned', kind:'worker'},
    {name:'missing-owned', owned:false},
    {name:'wrong-harness', adapter:'codex'},
    {name:'wrong-session', threadId:'different-native-thread'},
    {name:'ambiguous-harness', ambiguous:true},
    {name:'wrong-run-owner', wrongOwner:true},
    {name:'missing-run', missingRun:true},
    {name:'waiting-input', waitingInput:true}
  ]
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const cwd = path.join(root, fixture.name)
      mkdirSync(cwd)
      const store = new Store(cwd)
      try {
        store.transaction(() => {
          const runTaskId = fixture.wrongOwner ? 'T-other-supervisor' : legacyTaskId
          if (!fixture.missingRun) seedLegacyRun(store, {
            taskId:runTaskId,kind:fixture.kind,adapter:fixture.adapter,threadId:fixture.threadId,
            ...(fixture.waitingInput ? {taskStatus:'running',runStatus:'waiting_input'} : {})
          })
          if (fixture.ambiguous) seedLegacyRun(store, {taskId:'T-other-supervisor',runId:'R-other-supervisor',adapter:'codex'})
          if (fixture.owned !== false)
            store.set(SUPERVISOR_CONTROL_OWNED_KEY, [legacyTaskId, 'T-other-supervisor'])
          store.set('supervisor', fixture.ambiguous ? legacyThread : legacyObject)
          if (fixture.wrongOwner || fixture.missingRun || fixture.waitingInput) {
            store.set(SUPERVISOR_LIFECYCLE_KEY, {version:1,history:[],current:{
              id:'S-legacy',status:'running',managed:true,taskId:legacyTaskId,runId:legacyRunId,
              nativeSessionId:legacyThread,harness:'dsh'
            }})
          }
        })
      } finally { store.db.close() }
      const core = new Core(cwd,registry)
      try {
        const result = await readMigratedProject(core, 'supervisor.open')
        if (fixture.waitingInput) {
          assert.equal(result.binding.source, 'migration')
          assert.equal(result.view.current.status, 'lost')
          assert.equal(result.view.current.taskStatus, 'blocked')
          assert.equal(result.view.current.active, false)
          assert.equal(core.store.run(legacyRunId).status, 'lost')
          assert.ok(core.store.events(0, legacyTaskId, 100).some(event => event.type === 'run.lost'))
        } else {
          assert.equal(result.view.bindingRevision, 0)
          assert.equal(result.view.current.managed, false)
          if (fixture.ambiguous) assert.ok(result.view.current.conflict)
          assert.equal(result.binding?.source, undefined)
          assert.equal(core.store.events(0, undefined, 100).some(event => event.type === 'supervisor.bound'), false)
        }
      } finally { core.store.db.close() }
    })
  }
})

test('冲突的当前总控在两次重开中拒绝打开和派发，历史入口单独核对', {skip:spawnSkip}, async t => {
  const root = mkdtempSync(path.join(tmpdir(),'ao-m06-conflict-'))
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  for (const kind of ['managed 会话矛盾','多个候选','运行期换绑','运行期旧三字段换绑','缺少 Harness','非法会话','v2 跟进回执残缺']) {
    await t.test(kind,async () => {
      const cwd = mkdtempSync(path.join(root,'project-'))
      initFixtureRepo(cwd)
      const store = new Store(cwd)
      const other = 'T-other-candidate'
      const thread = kind === '非法会话' ? 'invalid session' : legacyThread
      const original = {threadId:thread,harness:'codex',taskId:legacyTaskId,runId:legacyRunId,source:'managed',revision:4}
      const verified = {id:'bound:codex:verified-history',managed:false,nativeSessionId:'verified-history',harness:'codex'}
      try {
        seedLegacyRun(store,{adapter:'codex',threadId:thread,taskStatus:'blocked',runStatus:'lost'})
        if (kind === '多个候选') seedLegacyRun(store,{taskId:other,runId:'R-other-candidate',adapter:'codex'})
        if (kind === '缺少 Harness')
          store.db.prepare("UPDATE runs SET profile=json_remove(profile,'$.adapter') WHERE id=?").run(legacyRunId)
        store.set(SUPERVISOR_CONTROL_OWNED_KEY,[legacyTaskId,other])
        const history = [verified,{...verified,id:'S-unverified',unverified:true}]
        const v2 = kind.startsWith('运行期') || kind === 'v2 跟进回执残缺'
        if (kind === 'v2 跟进回执残缺') store.markTask(legacyTaskId,'external')
        store.set(SUPERVISOR_LIFECYCLE_KEY,{version:v2 ? 2 : 1,history,current:v2 ?
          {id:'S-current',taskId:legacyTaskId,runId:legacyRunId,managed:true,harness:'codex',
            nativeSessionId:thread,status:kind.startsWith('运行期') ? 'lost' : 'external'} : null})
        store.set('supervisor',kind === '多个候选' || kind === '缺少 Harness' ? thread :
          kind === '运行期旧三字段换绑' ? {harness:'codex',threadId:'wrong-thread',boundAt:legacyAt} :
          kind === 'managed 会话矛盾' || kind === '运行期换绑' ? {...original,threadId:'wrong-thread'} : original)
      } finally { store.db.close() }

      let firstLife: any, firstBinding: any
      for (let pass = 0; pass < 2; pass++) {
        const core = new Core(cwd,migrationRegistry())
        try {
          const {view,binding,snapshot} = await readMigratedProject(core,'supervisor.open')
          const {current} = view, conflict = current.conflict
          assert.ok(conflict)
          const life = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
          if (!pass) { firstLife = life; firstBinding = binding }
          else { assert.deepEqual(life,firstLife); assert.deepEqual(binding,firstBinding) }
          const top = viewSnapshot(snapshot).project.supervisor
          assert.deepEqual([top.canOpen,top.nativeLink],[false,null])
          const opened: string[] = [], copied: string[] = []
          const route = (selector?: any) => openSupervisorRoute({call:(method: string,p: any) => core.request(method,p)},
            selector,{openExternal:(url: string) => opened.push(url)},{writeText:(value: string) => copied.push(value)})
          assert.equal(current.native,null)
          for (const selector of [undefined,{}])
            await assert.rejects(route(selector),{message:conflict})
          for (const method of ['supervisor.start','supervisor.resume'])
            await assert.rejects(core.request(method,{requestId:method,profileId:'dsh',prompt:'continue'}),{message:conflict})
          const params = {id:legacyTaskId,expectedRevision:core.store.task(legacyTaskId).revision}
          await assert.rejects(core.request('task.dispatch',params),{message:conflict})
          await assert.rejects(core.request('task.handoff',{...params,fromRunId:legacyRunId,profileId:'dsh',mode:'after',
            requestId:'conflict-handoff'}),{message:conflict})
          for (const method of ['run.followNative','run.sync'])
            await assert.rejects(core.request(method,{...params,id:legacyRunId}),{message:conflict})
          assert.deepEqual([opened,copied],[[],[]])
          const verifiedKey = view.history.find((row: any) => row.id === verified.id).native.targetKey
          assert.equal(typeof verifiedKey,'string')
          for (const selector of [{historyId:verified.id},{targetKey:verifiedKey}])
            assert.deepEqual(await route(selector),{kind:'url'})
          assert.deepEqual(opened,['\x63odex://threads/verified-history','\x63odex://threads/verified-history'])
          const bad = view.history.find((row: any) => row.id === 'S-unverified')
          assert.equal(bad.native,null)
          await assert.rejects(route({historyId:bad.id}),/无法确认历史总控会话归属/)
          if (pass === 1 && (kind.startsWith('运行期') || ['managed 会话矛盾','多个候选'].includes(kind))) {
            await core.request('project.bind',{threadId:'replacement',harness:'codex',expectedBindingRevision:view.bindingRevision})
            const archived = (await core.request('supervisor.state')).history.find((row: any) => row.id === current.id)
            // A historical Run's actual saved session remains verifiable after a conflicting project binding is replaced.
            if (kind.startsWith('运行期')) assert.equal((await core.request('supervisor.open',{historyId:archived.id})).sessionId,thread)
            else {
              assert.equal(archived.unverified,true)
              await assert.rejects(route({historyId:archived.id}),/无法确认历史总控会话归属/)
            }
            if (kind === '运行期旧三字段换绑') await assert.rejects(route({historyId:'bound:codex:wrong-thread'}),/无法确认历史总控会话归属/)
          }
        } finally { core.store.db.close() }
      }
    })
  }
})

test('旧库迁移按最新 Run 和原生同步回执对齐总控，冲突时只开放历史入口', {
  skip:spawnSkip
}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m06-migration-newer-run-'))
  t.after(() => rmSync(root, {recursive:true,force:true,maxRetries:3,retryDelay:50}))
  git(root, ['init', '-b', 'main'])
  git(root, ['-c','user.name=Fixture','-c','user.email=fixture@example.test',
    'commit','--allow-empty','-m','Fixture baseline'])
  const base = git(root, ['rev-parse','HEAD'])
  writeFileSync(path.join(root,'.git','info','exclude'), '.ao/\n')

  const newerId = 'R-newer-supervisor', newerThread = 'newer-native-thread'
  const syncSource = 'R-native-sync-source', otherTask = 'T-other-supervisor'
  const oldBinding = {...legacyObject,source:'managed',taskId:legacyTaskId,runId:legacyRunId,revision:8}
  const externalBinding = {...legacyObject,threadId:'explicit-external-thread',source:'external',revision:8}
  const cases = [
    {name:'sync-same-session', session:legacyThread, syncFrom:legacyRunId},
    {name:'sync-different-session', session:newerThread, syncFrom:syncSource},
    {name:'later-execution', session:newerThread},
    {name:'missing-session', session:null, conflict:true},
    {name:'missing-adapter', session:newerThread, missingAdapter:true, conflict:true},
    {name:'missing-sync-receipt', session:newerThread, syncFrom:syncSource, missingReceipt:true, conflict:true},
    {name:'contradictory-sync-receipts', session:newerThread, syncFrom:syncSource, extraReceipt:true, conflict:true},
    {name:'competing-owned-run', session:newerThread, competingOwner:true, conflict:true},
    {name:'explicit-external-binding', session:newerThread, external:true}
  ]
  for (const item of cases) {
    await t.test(item.name, async () => {
      const cwd = path.join(root,item.name)
      mkdirSync(cwd)
      const store = new Store(cwd)
      try {
        store.transaction(() => {
          seedLegacyRun(store, {runStatus:'lost'})
          store.db.prepare("UPDATE runs SET cwd=?,base=?,branch='main',target='main' WHERE id=?")
            .run(root,base,legacyRunId)
          const insertNewRun = store.db.prepare(`INSERT INTO runs
            (id,taskId,attemptId,status,profile,sessionId,cwd,base,branch,target,startedAt,updatedAt,resumedFrom,nativeTurnId)
            SELECT ?,taskId,attemptId,?,profile,?,cwd,base,branch,target,startedAt,updatedAt,?,? FROM runs WHERE id=?`)
          if (item.syncFrom === syncSource) insertNewRun.run(syncSource,'lost',newerThread,null,null,legacyRunId)
          insertNewRun.run(newerId,'succeeded',item.session,item.syncFrom ?? null,'turn-newer',legacyRunId)
          if (item.missingAdapter)
            store.db.prepare("UPDATE runs SET profile=json_remove(profile,'$.adapter') WHERE id=?").run(newerId)
          if (item.syncFrom) {
            if (!item.missingReceipt)
              store.db.prepare('INSERT INTO operations VALUES(?,?)').run('native-sync:' + item.syncFrom,newerId)
            if (item.extraReceipt) store.db.prepare('INSERT INTO operations VALUES(?,?)').run('native-sync:' + legacyRunId,newerId)
            store.event('run.synced','Legacy native delivery',legacyTaskId,newerId,{sourceRunId:item.syncFrom,turnId:'turn-newer'})
          }
          if (item.competingOwner) seedLegacyRun(store,{taskId:otherTask,runId:'R-other-supervisor',threadId:newerThread})
          // Sync leaves this record behind but changes the task from external to review.
          if (item.syncFrom) store.set('nativeFollow.' + legacyTaskId,{
            sourceRunId:item.syncFrom,latestRunId:item.syncFrom
          })
          store.set(SUPERVISOR_CONTROL_OWNED_KEY,item.competingOwner ? [legacyTaskId,otherTask] : [legacyTaskId])
          store.set('supervisor',item.external ? externalBinding : oldBinding)
          store.set(SUPERVISOR_LIFECYCLE_KEY,{version:1,controlRevision:4,history:[],current:{
            id:'S-legacy',taskId:legacyTaskId,runId:legacyRunId,managed:true,status:'review',
            nativeSessionId:legacyThread,harness:'dsh'
          }})
        })
      } finally { store.db.close() }

      const sessions: (string | undefined)[] = []
      const registry = migrationRegistry()
      registry.modules.get('dsh')!.run = async ctx => {
        sessions.push(ctx.sessionId)
        return {text:'Resumed from the selected native session'}
      }
      const read = async (core: Core) => {
        const {view:{current,history,controlRevision,bindingRevision},binding,open} = await readMigratedProject(core,'supervisor.open')
        return {current,history,controlRevision,bindingRevision,binding,open,life:core.store.get(SUPERVISOR_LIFECYCLE_KEY)}
      }
      const first = new Core(cwd,registry)
      const migrated = await read(first).finally(() => first.store.db.close())
      const core = new Core(cwd,registry)
      try {
        const result = await read(core)
        assert.deepEqual(result,migrated)
        assert.equal(result.controlRevision,5)
        const {current,history} = result
        assert.equal(history.length,1)
        assert.equal(history[0].runId,legacyRunId)
        assert.equal(history[0].handoffTo,current.id)
        assert.equal((await core.request('supervisor.open',{historyId:history[0].id})).sessionId,legacyThread)
        if (item.external) {
          assert.deepEqual(result.binding,externalBinding)
          assert.equal(current.managed,false)
          assert.equal(current.runId,null)
          assert.equal(result.open.sessionId,externalBinding.threadId)
          return
        }
        const resume = {requestId:'migration-resume',expectedRunId:current.runId,expectedControlRevision:result.controlRevision}
        if (item.conflict) {
          assert.deepEqual(result.binding,oldBinding)
          assert.ok(result.life.migrationConflict)
          assert.equal(current.conflict,result.life.migrationConflict)
          assert.equal(current.runId,null)
          assert.equal(result.open,null)
          await assert.rejects(core.request('supervisor.resume',resume), /无法确认后续总控执行/)
          assert.deepEqual(sessions,[])
          return
        }
        assert.equal(current.runId,newerId)
        assert.equal(current.nativeSessionId,item.session)
        assert.equal(current.status,'review')
        assert.equal(current.conflict,null)
        assert.equal(result.open.runId,newerId)
        assert.equal(result.open.sessionId,item.session)
        assert.deepEqual(result.binding,{...result.binding,source:'migration',taskId:legacyTaskId,
          runId:newerId,threadId:item.session,revision:9})
        assert.equal(core.store.events(0,legacyTaskId,100).filter(event => event.type === 'supervisor.bound').length,1)
        const resumed = await core.request('supervisor.resume',resume)
        assert.equal(resumed.outcome,'applied')
        await waitFor(() => core.live.size === 0,'Migrated fixture did not finish')
        assert.deepEqual(sessions,[item.session])
        assert.equal(core.store.latest(legacyTaskId).resumedFrom,newerId)
      } finally { core.store.db.close() }
    })
  }
})

test('旧库显式跟进迁移按选择对齐全部入口，畸形证据进入冲突', {skip:spawnSkip}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m06-migration-follow-'))
  t.after(() => rmSync(root, {recursive:true,force:true,maxRetries:3,retryDelay:50}))
  git(root, ['init', '-b', 'main'])
  writeFileSync(path.join(root,'.git','info','exclude'), '.ao/\n')

  const r1 = {id:legacyRunId,sessionId:legacyThread}
  const r2 = {id:'R-newer-supervisor',sessionId:'newer-native-thread'}
  const otherTask = 'T-other-supervisor', otherRun = 'R-other-supervisor'
  const followKey = 'nativeFollow.' + legacyTaskId
  const followR1 = {sourceRunId:r1.id,latestRunId:r2.id}
  const followR2 = {sourceRunId:r2.id,latestRunId:r2.id}
  const bindingFor = (run: typeof r1) => ({...legacyObject,threadId:run.sessionId,source:'managed',
    taskId:legacyTaskId,runId:run.id,revision:8})
  const nativeReads: {id:string,sessionId:string|null}[] = []
  const registry = migrationRegistry()
  registry.modules.get('dsh')!.readCompletedNativeTurn = async run => {
    nativeReads.push({id:run.id,sessionId:run.sessionId})
    return {text:'Completed in the selected native session',turnId:'turn-followed'}
  }

  type FollowFixture = {
    bound?: typeof r1
    receipt?: Partial<typeof followR1>|null
    followRunId?: string
    version?: 1|2
    legacyString?: boolean
    amend?: (store: Store) => void
  }

  function seedFollowCase(name: string, {
    bound = r2, receipt = followR1, followRunId, version = 1, legacyString, amend
  }: FollowFixture = {}) {
    const cwd = path.join(root,name)
    mkdirSync(cwd)
    const store = new Store(cwd)
    try {
      store.transaction(() => {
        seedLegacyRun(store, {taskStatus:'external',runStatus:'lost'})
        store.db.prepare('UPDATE runs SET cwd=? WHERE id=?').run(cwd,r1.id)
        store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,startedAt,updatedAt)
          SELECT ?,taskId,attemptId,status,profile,?,cwd,startedAt,updatedAt FROM runs WHERE id=?`)
          .run(r2.id,r2.sessionId,r1.id)
        if (followRunId !== undefined) {
          store.db.exec('ALTER TABLE tasks ADD COLUMN followRunId TEXT')
          store.db.prepare('UPDATE tasks SET followRunId=? WHERE id=?').run(followRunId,legacyTaskId)
        }
        if (receipt !== null) store.set(followKey,receipt)
        store.set(SUPERVISOR_CONTROL_OWNED_KEY,[legacyTaskId])
        store.set('supervisor',legacyString ? bound.sessionId : bindingFor(bound))
        store.set(SUPERVISOR_LIFECYCLE_KEY,{version,controlRevision:4,history:[],current:{
          id:'S-legacy',taskId:legacyTaskId,runId:bound.id,managed:true,status:'external',taskStatus:'external',
          runStatus:'lost',nativeSessionId:bound.sessionId,harness:'dsh',expectedBindingRevision:legacyString ? 0 : 8
        }})
        amend?.(store)
      })
    } finally { store.db.close() }
    return cwd
  }

  async function assertSelected(core: Core, run: typeof r1, first: 'snapshot'|'supervisor.state'|'supervisor.open') {
    const {view:{current,history,bindingRevision,controlRevision},binding,open,snapshot} = await readMigratedProject(core,first)
    assert.deepEqual(boundSupervisorTarget(snapshot),{kind:'run',runId:run.id},'顶栏目标')
    const task = snapshot.tasks.find((item: any) => item.id === legacyTaskId)
    assert.equal(task?.status,'external')
    assert.equal(task.followRunId,run.id)
    assert.equal(current.conflict,null)
    assert.equal(current.runId,run.id)
    assert.equal(current.native.sessionId,run.sessionId)
    assert.deepEqual(open,{kind:'run',runId:run.id,sessionId:run.sessionId})
    const targetKey = current.native.targetKey
    assert.deepEqual(await core.request('supervisor.open',{targetKey}),open)
    return {current,history,binding,bindingRevision,controlRevision}
  }

  for (const [boundLabel,bound] of [['R1',r1],['R2',r2]] as const) {
    for (const [followLabel,selected,receipt] of [['R1',r1,followR1],['R2',r2,followR2]] as const) {
      await t.test(`${boundLabel} → ${followLabel}`, async () => {
        const changesBinding = bound.id !== selected.id
        const syncOlder = bound.id === r2.id && selected.id === r1.id
        const cwd = seedFollowCase(`${boundLabel}-${followLabel}`, {bound,receipt,followRunId:syncOlder ? r1.id : undefined})
        const first = new Core(cwd,registry)
        const migrated = await assertSelected(first,selected,'snapshot').finally(() => first.store.db.close())
        assert.equal(migrated.bindingRevision,changesBinding ? 9 : 8)
        assert.equal(migrated.controlRevision,5)
        assert.equal(migrated.binding.source,changesBinding ? 'migration' : 'managed')
        assert.equal(migrated.binding.taskId,legacyTaskId)
        assert.deepEqual(migrated.history.map((item: any) => item.runId),changesBinding ? [bound.id] : [])

        const reopened = new Core(cwd,registry)
        try {
          assert.deepEqual(await assertSelected(reopened,selected,'supervisor.open'),migrated)
          if (changesBinding) {
            const [archived] = migrated.history
            assert.equal(archived.handoffTo,migrated.current.id)
            assert.deepEqual(await reopened.request('supervisor.open',{historyId:archived.id}),
              {kind:'run',runId:bound.id,sessionId:bound.sessionId})
          }
          const followed = await reopened.request('run.followNative',{id:selected.id})
          assert.equal(followed.status,'external')
          assert.deepEqual(await assertSelected(reopened,selected,'supervisor.state'),migrated)

          // A real sync writes a new Run. Check the unchanged migration first.
          if (syncOlder) {
            await assert.rejects(reopened.request('run.sync',{id:r2.id}),/请选择工单最近一次受阻或失联/)
            const synced = await reopened.request('run.sync',{id:r1.id})
            assert.deepEqual(nativeReads,[r1])
            assert.notEqual(synced.id,r1.id)
            assert.equal(synced.resumedFrom,r1.id)
            assert.equal(synced.sessionId,r1.sessionId)
            assert.equal(synced.nativeTurnId,'turn-followed')
          }
        } finally { reopened.store.db.close() }
      })
    }
  }

  function removeSourceSession(store: Store) {
    store.db.prepare('UPDATE runs SET sessionId=NULL WHERE id=?').run(r1.id)
  }

  const malformed: [string, FollowFixture][] = [
    ['missing-receipt',{receipt:null,followRunId:r1.id}],
    ['missing-source',{receipt:{latestRunId:r2.id}}],
    ['missing-latest',{receipt:{sourceRunId:r1.id}}],
    ['stale-latest',{receipt:{...followR1,latestRunId:r1.id}}],
    ['contradictory-task-follow',{followRunId:r2.id}],
    ['unknown-source',{receipt:{...followR1,sourceRunId:'R-does-not-exist'}}],
    ['source-on-other-task',{receipt:{...followR1,sourceRunId:otherRun},amend:store => {
      seedLegacyRun(store,{taskId:otherTask,runId:otherRun,threadId:'other-native-thread'})
      store.set(SUPERVISOR_CONTROL_OWNED_KEY,[legacyTaskId,otherTask])
    }}],
    ['missing-source-session',{amend:removeSourceSession}],
    ['string-binding-no-matching-run',{bound:r1,legacyString:true,amend:removeSourceSession}],
    ['invalid-source-session',{amend:store => {
      store.db.prepare('UPDATE runs SET sessionId=? WHERE id=?').run('invalid session',r1.id)
    }}],
    ['missing-source-harness',{amend:store => {
      store.db.prepare("UPDATE runs SET profile=json_remove(profile,'$.adapter') WHERE id=?").run(r1.id)
    }}],
    ['cross-task-session-collision',{amend:store => {
      seedLegacyRun(store,{taskId:otherTask,runId:otherRun,threadId:r1.sessionId})
      store.set(SUPERVISOR_CONTROL_OWNED_KEY,[legacyTaskId,otherTask])
    }}],
    ['archived-source',{amend:store => {
      const life = store.get(SUPERVISOR_LIFECYCLE_KEY)
      life.history = [{...life.current,id:'S-archived',runId:r1.id,nativeSessionId:r1.sessionId,status:'handoff'}]
      store.set(SUPERVISOR_LIFECYCLE_KEY,life)
    }}]
  ]
  for (const [name,options] of malformed) {
    await t.test(name,async () => {
      const bound = options.bound ?? r2
      const core = new Core(seedFollowCase(name,options),registry)
      try {
        const {view,binding,open,snapshot} = await readMigratedProject(core,'supervisor.state')
        const life = core.store.get(SUPERVISOR_LIFECYCLE_KEY)
        assert.ok(life.migrationConflict)
        assert.equal(life.current.unverified,true)
        assert.equal(view.current.conflict,life.migrationConflict)
        assert.deepEqual(binding,options.legacyString ? bound.sessionId : bindingFor(bound))
        assert.equal(view.bindingRevision,options.legacyString ? 0 : 8)
        assert.equal(view.history.filter((item: any) => item.runId === bound.id).length,1)
        assert.equal(boundSupervisorTarget(snapshot),null)
        assert.equal(viewSnapshot(snapshot).project.supervisor.canOpen,false)
        assert.equal(open,null)
        await assert.rejects(core.request('supervisor.open',{}),{message:life.migrationConflict})
        const {revision} = core.store.task(legacyTaskId)
        await assert.rejects(core.request('run.followNative',{id:r1.id,expectedRevision:revision}),
          {message:life.migrationConflict})
        assert.deepEqual(core.store.get(SUPERVISOR_LIFECYCLE_KEY),life)
      } finally { core.store.db.close() }
    })
  }

  await t.test('v2-split-reselect',async () => {
    const core = new Core(seedFollowCase('v2-split-reselect',{version:2}),registry)
    try {
      const before = await readMigratedProject(core,'snapshot')
      assert.equal(before.view.current.conflict,null)
      assert.equal(before.view.current.runId,r2.id)
      const task = before.snapshot.tasks.find((item: any) => item.id === legacyTaskId)
      assert.equal(task?.followRunId,r1.id)
      await assert.rejects(core.request('run.followNative',{id:r1.id}),/请刷新工单/)
      const afterRejection = await readMigratedProject(core,'supervisor.state')
      assert.deepEqual(afterRejection.binding,before.binding)
      assert.equal(afterRejection.view.controlRevision,before.view.controlRevision)

      await core.request('run.followNative',{id:r1.id,expectedRevision:task.revision})
      const repaired = await assertSelected(core,r1,'supervisor.open')
      assert.equal(repaired.bindingRevision,before.view.bindingRevision + 1)
      assert.equal(repaired.controlRevision,before.view.controlRevision + 1)
      await core.request('run.followNative',{id:r1.id})
      assert.deepEqual(await assertSelected(core,r1,'snapshot'),repaired)
    } finally { core.store.db.close() }
  })
})
