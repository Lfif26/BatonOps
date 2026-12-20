import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { WatchdogMonitor, WATCHDOG_ATTENTION_EVENT, buildWatchdogState } from '../src/watchdog.ts'
import { SUPERVISOR_WAKE_EVENT_TYPES } from '../src/supervisor-wake.ts'
import { projectCommand } from '../desktop/project-commands.mjs'

const NOW = Date.parse('2026-11-23T12:00:00.000Z')
const at = (beforeMs: number) => new Date(NOW - beforeMs).toISOString()

function task(overrides: Record<string, any> = {}) {
  return {
    id: 'T-watchdog',
    title: '检查执行健康',
    status: 'running',
    kind: 'worker',
    ...overrides,
  }
}

function run(overrides: Record<string, any> = {}) {
  return {
    id: 'R-watchdog',
    taskId: 'T-watchdog',
    status: 'running',
    startedAt: at(10 * 60_000),
    updatedAt: at(5 * 60_000),
    profile: {id:'dsh', name:'DSH 测试配置', adapter:'dsh', timeoutMs:60_000},
    pendingRequests: [],
    ...overrides,
  }
}

function fixtureCore(t: TestContext) {
  const parent = tmpdir()
  const root = mkdtempSync(path.join(parent, 'wd-'))
  assert.equal(path.dirname(path.resolve(root)), path.resolve(parent))
  let core: Core | undefined
  t.after(() => {
    try {
      if (core) {
        const local = (core as any).localWatchdog as WatchdogMonitor
        local.stop()
        core.store.db.close()
      }
    } finally {
      rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:80})
    }
  })
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  core = new Core(root)
  return core
}

class FakeNode {
  tagName: string
  children: any[] = []
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  className = ''
  disabled = false
  title = ''
  type = ''
  onclick: (() => void) | null = null
  private value = ''

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this.value
  }

  set textContent(value: any) {
    this.value = value == null ? '' : String(value)
    this.children = []
  }

  get childNodes() {
    return this.children
  }

  append(...nodes: any[]) {
    for (const node of nodes) if (node != null) this.children.push(node)
  }

  replaceChildren(...nodes: any[]) {
    this.children = []
    this.value = ''
    this.append(...nodes)
  }

  setAttribute(name: string, value: any) {
    this.attributes.set(String(name), String(value))
  }
}

function descendants(node: FakeNode): FakeNode[] {
  const result: FakeNode[] = []
  for (const child of node.children) {
    if (!(child instanceof FakeNode)) continue
    result.push(child, ...descendants(child))
  }
  return result
}

test('待审批优先归为等待人，超过配置时限也不改成长静默', () => {
  const pending = {
    requestId: 'Q-approval',
    question: '允许运行测试吗？',
    options: ['allowed-once', 'rejected', 'cancelled'],
    interactionType: 'approval',
    eventAt: at(4 * 60_000),
  }
  const state = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run({status:'waiting_user', pendingRequests:[pending], updatedAt:at(4 * 60_000)})],
    events: [
      {seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'},
      {seq:2, at:at(6 * 60_000), type:'assistant', runId:'R-watchdog', message:'准备测试'},
      {seq:3, at:at(4 * 60_000), type:'approval', runId:'R-watchdog', message:'允许运行测试吗？', data:{requestId:'Q-approval'}},
    ],
  })
  const entry = state.entries[0]
  assert.equal(entry.category, 'waiting_user')
  assert.equal(entry.executionState, 'waiting_human')
  assert.equal(entry.liveness, 'unknown')
  assert.equal(entry.diagnostic.code, 'WAITING_APPROVAL')
  assert.equal(entry.pendingRequests.length, 1)
  assert.equal(entry.pendingRequests[0].requestId, 'Q-approval')
  assert.equal(entry.pendingRequests[0].approval, true)
  assert.deepEqual(state.counts, {total:1, active:0, waitingUser:1, longSilence:0, blocked:0, terminal:0, attention:1})
  assert.equal(state.capabilities.autoWake, false)
  assert.equal(state.capabilities.autoKill, false)
  assert.equal(state.capabilities.autoRetry, false)
  assert.ok(entry.safeActions.every(action => action.mutates === false))
  assert.deepEqual([...new Set(entry.safeActions.map(action => action.id))], ['view_task','view_run','view_request'])
})

test('无进展按最新进度事件计时，用量事件不刷新进展，达到静默阈值后只报警不推测死亡', () => {
  const state = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run()],
    events: [
      {seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'},
      {seq:2, at:at(5 * 60_000), type:'activity', runId:'R-watchdog', message:'正在运行测试'},
      {seq:3, at:at(10_000), type:'usage', runId:'R-watchdog', message:'费用更新', data:{amount:1}},
    ],
  })
  const entry = state.entries[0]
  assert.equal(entry.category, 'long_silence')
  assert.equal(entry.executionState, 'active')
  assert.equal(entry.diagnostic.code, 'NO_PROGRESS_OVER_THRESHOLD')
  assert.equal(entry.noProgressMs, 5 * 60_000)
  assert.equal(entry.timeoutMs, 60_000)
  assert.equal(entry.thresholdMs, 30_000)
  assert.equal(entry.thresholdSource, 'profile-half')
  assert.equal(entry.lastEventAt, at(10_000))
  assert.match(entry.diagnostic.summary, /不能判断模型或进程已终止/)
  assert.equal(entry.diagnostic.liveness, 'not_inferred')
  assert.equal(entry.diagnostic.modelHealth, 'unknown')
  assert.equal(entry.diagnostic.processHealth, 'unknown')
  assert.ok(entry.safeActions.every(action => ['view_task','view_run','view_request'].includes(action.id)))
})

test('静默阈值取短时限一半，按 10 分钟封顶，未设置或 timeout=0 仍可报告长静默', () => {
  const recent = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run()],
    events: [
      {seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'},
      {seq:2, at:at(10_000), type:'activity', runId:'R-watchdog', message:'刚产生进展'},
    ],
  })
  assert.equal(recent.entries[0].category, 'active')
  assert.equal(recent.entries[0].diagnostic.code, 'ACTIVE')

  const short = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run({startedAt:at(4 * 60_000), profile:{id:'short', name:'短时限', adapter:'dsh', timeoutMs:6 * 60_000}})],
    events: [{seq:1, at:at(4 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  assert.equal(short.entries[0].thresholdMs, 3 * 60_000)
  assert.equal(short.entries[0].thresholdSource, 'profile-half')

  const capped = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run({startedAt:at(11 * 60_000), profile:{id:'long', name:'长时限', adapter:'dsh', timeoutMs:30 * 60_000}})],
    events: [{seq:1, at:at(11 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  assert.equal(capped.entries[0].thresholdMs, 10 * 60_000)
  assert.equal(capped.entries[0].thresholdSource, 'profile-half-capped')

  const unbounded = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run({startedAt:at(11 * 60_000), profile:{id:'dsh', name:'未设时限', adapter:'dsh'}})],
    events: [{seq:1, at:at(11 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  assert.equal(unbounded.entries[0].category, 'long_silence')
  assert.equal(unbounded.entries[0].timeoutMs, null)
  assert.equal(unbounded.entries[0].thresholdMs, 10 * 60_000)
  assert.equal(unbounded.entries[0].thresholdSource, 'default')

  const zero = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run({startedAt:at(11 * 60_000), profile:{id:'zero', name:'零时限', adapter:'dsh', timeoutMs:0}})],
    events: [{seq:1, at:at(11 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  assert.equal(zero.entries[0].category, 'long_silence')
  assert.equal(zero.entries[0].timeoutMs, 0)
  assert.equal(zero.entries[0].thresholdMs, 10 * 60_000)
  assert.equal(zero.entries[0].safeActions.every(action => action.mutates === false), true)
})

test('终态冻结无进展计时，失败终态保留在可见诊断里', () => {
  const first = buildWatchdogState({
    now: NOW,
    tasks: [task({status:'done'})],
    runs: [run({status:'succeeded', updatedAt:at(4 * 60_000)})],
    events: [
      {seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'},
      {seq:2, at:at(5 * 60_000), type:'assistant', runId:'R-watchdog', message:'完成'},
      {seq:3, at:at(4 * 60_000), type:'run.succeeded', runId:'R-watchdog', message:'执行成功'},
    ],
  })
  const later = buildWatchdogState({
    now: NOW + 60 * 60_000,
    tasks: [task({status:'done'})],
    runs: [run({status:'succeeded', updatedAt:at(4 * 60_000)})],
    events: [
      {seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'},
      {seq:2, at:at(5 * 60_000), type:'assistant', runId:'R-watchdog', message:'完成'},
      {seq:3, at:at(4 * 60_000), type:'run.succeeded', runId:'R-watchdog', message:'执行成功'},
    ],
  })
  assert.equal(first.entries[0].category, 'terminal')
  assert.equal(first.entries[0].executionState, 'exited')
  assert.equal(first.entries[0].liveness, 'unknown')
  assert.equal(first.entries[0].diagnostic.code, 'EXITED')
  assert.equal(first.entries[0].noProgressMs, 60_000)
  assert.equal(later.entries[0].noProgressMs, first.entries[0].noProgressMs)

  const failed = buildWatchdogState({
    now: NOW,
    tasks: [task({status:'blocked'})],
    runs: [run({status:'failed'})],
    events: [{seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  assert.equal(failed.entries[0].category, 'terminal')
  assert.equal(failed.entries[0].severity, 'warning')
})

test('Core watchdog.state 读取任务、运行和事件，不修改持久记录', async t => {
  const core = fixtureCore(t)
  const keptAt = new Date(Date.now() - 5 * 60_000).toISOString()
  core.store.transaction(() => {
    core.store.db.prepare(`INSERT INTO tasks
      (id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId)
      VALUES (?,?,?,?,?,?,'running',0,?,'worker',NULL)`)
      .run('T-core-watchdog', 'Core 只读诊断', '检查状态', '不写入', 'dsh', '[]', keptAt)
    core.store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,NULL,?)')
      .run('A-core-watchdog', 'T-core-watchdog', keptAt)
    core.store.db.prepare(`INSERT INTO runs
      (id,taskId,attemptId,status,profile,startedAt,updatedAt)
      VALUES(?,?,?,?,?,?,?)`)
      .run('R-core-watchdog', 'T-core-watchdog', 'A-core-watchdog', 'waiting_input',
        JSON.stringify({id:'dsh', name:'DSH 测试配置', adapter:'dsh', timeoutMs:60_000}), keptAt, keptAt)
    core.store.db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
      .run(keptAt, 'T-core-watchdog', 'R-core-watchdog', 'run.started', '开始', '{}')
    core.store.db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)')
      .run('R-core-watchdog', 'Q-core-input', JSON.stringify({requestId:'Q-core-input', question:'请输入补充说明', options:['确认','取消']}))
  })
  const countRows = () => Object.fromEntries(['tasks','attempts','runs','events','requests'].map(name => [
    name,
    Number((core.store.db.prepare('SELECT COUNT(*) AS count FROM ' + name).get() as any).count),
  ]))
  const before = countRows()
  const state = await core.request('watchdog.state', {taskId:'T-core-watchdog'}) as any
  const after = countRows()
  assert.deepEqual(after, before)
  assert.equal(state.readOnly, true)
  assert.equal(state.entries.length, 1)
  assert.equal(state.entries[0].taskId, 'T-core-watchdog')
  assert.equal(state.entries[0].runId, 'R-core-watchdog')
  assert.equal(state.entries[0].category, 'waiting_user')
  assert.equal(state.entries[0].pendingRequests[0].requestId, 'Q-core-input')
  assert.equal(state.entries[0].diagnostic.code, 'WAITING_INPUT')
  assert.equal(state.entries[0].timeoutMs, 60_000)
  assert.equal(state.entries[0].thresholdMs, 30_000)
  assert.equal(state.entries[0].thresholdSource, 'profile-half')
  assert.equal(state.entries[0].structuredStatus.pendingApproval.waiting, true)
  assert.equal(state.entries[0].structuredStatus.pendingApproval.inputCount, 1)
  assert.equal(state.entries[0].structuredStatus.pendingApproval.oldestRequestedAt, null)

  const appendEvent = core.store.db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
  appendEvent.run(at(4000), 'T-core-watchdog', 'R-core-watchdog', 'quota', '额度更新',
    JSON.stringify({usedPercent:100, resetsAt:at(-60_000), scope:'account'}))
  appendEvent.run(at(3000), 'T-core-watchdog', 'R-core-watchdog', 'quota.blocked', '额度不足',
    JSON.stringify({code:'RATE_LIMIT', reason:'账户额度不足'}))
  appendEvent.run(at(1000), 'T-core-watchdog', 'R-core-watchdog', 'usage', '收尾用量', '{}')
  core.store.db.prepare("UPDATE runs SET status='quota_blocked' WHERE id=?").run('R-core-watchdog')
  const changes = () => Number(core.store.db.prepare('SELECT total_changes() AS n').get()?.n)
  const beforeState = changes()
  const blocked = await core.request('watchdog.state', {taskId:'T-core-watchdog', now:NOW}) as any
  assert.equal(changes(), beforeState)
  assert.equal(blocked.entries[0].structuredStatus.pendingApproval.waiting, false)
  assert.deepEqual(blocked.entries[0].structuredStatus.quotaBlocked, {
    blocked:true, reason:'账户额度不足', resetsAt:at(-60_000), remainingMs:60_000, scope:'account', usedPercent:100,
  })
})

test('本地观察器用短阈值和受控时钟按静默阶段去重，重启与恢复后可继续', async t => {
  const core = fixtureCore(t)
  const base = NOW
  const firstProgress = new Date(base - 1_000).toISOString()
  core.store.transaction(() => {
    core.store.db.prepare(`INSERT INTO tasks
      (id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId)
      VALUES (?,?,?,?,?,?,'running',0,?,'worker',NULL)`)
      .run('T-local-watchdog', '本地静默观察', '检查', '提醒', 'dsh', '[]', firstProgress)
    core.store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,NULL,?)')
      .run('A-local-watchdog', 'T-local-watchdog', firstProgress)
    core.store.db.prepare(`INSERT INTO runs
      (id,taskId,attemptId,status,profile,startedAt,updatedAt)
      VALUES(?,?,?,?,?,?,?)`)
      .run('R-local-watchdog', 'T-local-watchdog', 'A-local-watchdog', 'running',
        JSON.stringify({id:'short', name:'短时限', adapter:'dsh', timeoutMs:1_000}), firstProgress, firstProgress)
    core.store.db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
      .run(firstProgress, 'T-local-watchdog', 'R-local-watchdog', 'run.started', '开始', '{}')
  })

  const defaultState = await core.request('watchdog.state', {taskId:'T-local-watchdog'}) as any
  assert.equal(defaultState.monitor.enabled, true)
  await core.request('module.save', {id:'watchdog', enabled:true, expectedRevision:1})
  const enabledState = await core.request('watchdog.state', {taskId:'T-local-watchdog'}) as any
  assert.equal(enabledState.monitor.enabled, true)
  assert.equal(enabledState.monitor.timerActive, true)
  const coreMonitor = (core as any).localWatchdog as WatchdogMonitor
  coreMonitor.stop()

  let clock = base
  const monitor = new WatchdogMonitor({
    store:core.store,
    isEnabled:() => true,
    intervalMs:60_000,
    now:() => clock,
  })
  t.after(() => monitor.stop())
  assert.equal(monitor.sync().timerActive, true)
  assert.equal(monitor.tick(), 1)
  const attentionCount = () => Number((core.store.db.prepare(
    'SELECT COUNT(*) AS count FROM events WHERE type=?').get(WATCHDOG_ATTENTION_EVENT) as any).count)
  assert.equal(attentionCount(), 1)
  assert.equal(monitor.tick(), 0)

  const restarted = new WatchdogMonitor({store:core.store, isEnabled:() => true, intervalMs:60_000, now:() => clock})
  t.after(() => restarted.stop())
  assert.equal(restarted.tick(), 0)
  assert.equal(attentionCount(), 1)

  clock = base + 3_000
  const resumed = new Date(clock - 700).toISOString()
  core.store.db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    .run(resumed, 'T-local-watchdog', 'R-local-watchdog', 'activity', '继续执行', '{}')
  assert.equal(monitor.tick(), 1)
  assert.equal(attentionCount(), 2)
  assert.equal(restarted.tick(), 0)
  assert.equal(attentionCount(), 2)

  const alerts = core.store.db.prepare('SELECT data FROM events WHERE type=? ORDER BY seq').all(WATCHDOG_ATTENTION_EVENT) as any[]
  const payloads = alerts.map(row => JSON.parse(String(row.data)))
  assert.notEqual(payloads[0].phaseId, payloads[1].phaseId)
  assert.equal(payloads[1].autoWake, false)
  assert.equal(payloads[1].autoKill, false)
  assert.equal(payloads[1].liveness, 'unknown')
  assert.equal(SUPERVISOR_WAKE_EVENT_TYPES.includes(WATCHDOG_ATTENTION_EVENT as any), false)
  assert.equal((await core.request('watchdog.state', {taskId:'T-local-watchdog'}) as any).recentAttention.length, 2)

  core.store.db.prepare("UPDATE runs SET status='succeeded',updatedAt=? WHERE id=?").run(new Date(clock).toISOString(), 'R-local-watchdog')
  assert.equal(monitor.sync().timerActive, false)
  monitor.stop()
  restarted.stop()
  await core.request('module.save', {id:'watchdog', enabled:false, expectedRevision:2})
  const disabledState = await core.request('watchdog.state', {taskId:'T-local-watchdog'}) as any
  assert.equal(disabledState.monitor.enabled, false)
  assert.equal(disabledState.monitor.timerActive, false)
})

test('桌面 Watchdog 组件提供诊断摘要和只读定位入口', async () => {
  await import(new URL('../desktop/watchdog.js', import.meta.url).href)
  const ui = (globalThis as any).boardWatchdog
  assert.ok(ui)
  assert.equal(ui.STATE_METHOD, 'watchdog.state')
  assert.equal(typeof ui.openWatchdog, 'function')
  assert.equal(ui.durationText(125_000), '2 分 5 秒')
  assert.equal(ui.EXECUTION_STATE_LABELS.waiting_human, '人工等待')
  assert.equal(ui.EXECUTION_STATE_LABELS.exited, '已退出')
  const state = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run()],
    events: [{seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  const view = ui.normaliseState(state)
  assert.equal(view.status, 'attention')
  assert.match(ui.summaryText(view), /长静默 1/)
  assert.equal(view.entries[0].executionState, 'active')
  assert.equal(view.entries[0].liveness, 'unknown')
  assert.match(ui.thresholdText(view.entries[0]), /执行时限的一半/)
  assert.equal(view.capabilities.autoKill, false)
  assert.ok(view.entries[0].safeActions.every((action: any) => action.mutates === false))

  const waitingState = buildWatchdogState({
    now: NOW,
    tasks: [task()],
    runs: [run({status:'waiting_user', pendingRequests:[{requestId:'Q-ui', question:'允许操作？', approval:true}]})],
    events: [{seq:1, at:at(10 * 60_000), type:'run.started', runId:'R-watchdog'}],
  })
  const calls: string[] = []
  let openedTitle = ''
  let shell: FakeNode | null = null
  const doc = {createElement:(tag: string) => new FakeNode(tag)}
  const control = await ui.openWatchdog({
    doc,
    openDialog:(title: string, nodes: FakeNode[]) => { openedTitle = title; shell = nodes[0] },
    call:async (method: string) => { assert.equal(method, 'watchdog.state'); return waitingState },
    selectTask:(taskId: string) => calls.push('task:' + taskId),
    selectRun:(taskId: string, runId: string) => calls.push('run:' + taskId + ':' + runId),
    openApprovals:() => calls.push('approvals'),
    notify:() => {},
  }, {doc, taskId:'T-watchdog'})
  assert.equal(openedTitle, 'Watchdog 运行诊断')
  assert.equal(control.params.taskId, 'T-watchdog')
  const buttons = descendants(shell as FakeNode).filter(node => node.tagName === 'BUTTON')
  buttons.find(node => node.textContent === '定位工单')?.onclick?.()
  buttons.find(node => node.textContent === '定位执行记录')?.onclick?.()
  buttons.find(node => node.textContent === '查看待审批请求')?.onclick?.()
  await Promise.resolve()
  assert.deepEqual(calls, ['task:T-watchdog', 'run:T-watchdog:R-watchdog', 'approvals'])
  assert.deepEqual(projectCommand('watchdog.state', {
    taskId:'T-watchdog', runId:'R-watchdog', limit:20, includeTerminal:false, ignored:'value',
  }), {taskId:'T-watchdog', runId:'R-watchdog', limit:20, includeTerminal:false})
  assert.throws(() => projectCommand('watchdog.state', {limit:1.5}), /条目上限/)
  assert.throws(() => projectCommand('watchdog.state', {includeTerminal:'false'}), /终态过滤/)
})

test('四维状态只把运行及交互记录算作联系，保留最近实际进展', () => {
  const state = buildWatchdogState({
    now:NOW, tasks:[task()], runs:[run()],
    events:[
      {seq:1, at:at(20_000), type:'assistant', runId:'R-watchdog', message:'正在准备测试'},
      {seq:2, at:at(12_000), type:'user_input', runId:'R-watchdog', message:'请补充信息'},
      {seq:3, at:at(1000), type:'usage', runId:'R-watchdog', message:'计量刷新'},
    ],
  })
  const entry = state.entries[0], view = entry.structuredStatus
  assert.deepEqual(view.lastContact, {at:at(12_000), ageMs:12_000, eventType:'user_input', label:'12 秒前 · user_input'})
  assert.deepEqual(view.progress, {phase:'running', summary:'正在准备测试', silenceMs:20_000, overThreshold:false})
  assert.equal(view.pendingApproval.waiting, false)
  assert.equal(view.quotaBlocked.blocked, false)
  assert.equal(entry.lastProgressAt, at(20_000))
  assert.equal(entry.lastEventAt, at(1000))
  const unknown = buildWatchdogState({now:NOW, tasks:[task()], runs:[run({startedAt:null, updatedAt:null})]}).entries[0]
  assert.equal(unknown.structuredStatus.lastContact.at, null)
  assert.equal(unknown.structuredStatus.lastContact.ageMs, null)
})

test('待处理汇总包含全部真实请求，不受旧预览上限或更新时间污染', () => {
  const inputs = Array.from({length:10}, (_, i) => ({
    requestId:'Q-input-' + i, interactionType:'user_input', createdAt:at(3000 + i), options:['confirm', 'cancel'],
  }))
  const entry = buildWatchdogState({
    now:NOW, tasks:[task()], runs:[run({status:'waiting_user', pendingRequests:[
      ...inputs, {requestId:'Q-approval', approval:true, requestedAt:at(25_000)}, {requestId:'Q-undated', approval:false},
    ]})],
  }).entries[0]
  assert.equal(entry.pendingRequests.length, 10)
  assert.deepEqual(entry.structuredStatus.pendingApproval, {
    waiting:true, count:12, approvalCount:1, inputCount:11,
    oldestRequestedAt:at(25_000), waitingMs:25_000, summary:'12 项待处理（1 项审批 / 11 项输入）',
  })
  assert.equal(entry.structuredStatus.progress.phase, 'waiting_approval')
})

test('明确阻塞显示重置时间，未知与已过期分开，普通失败不继承额度噪声', () => {
  const event = {seq:1, at:at(4000), type:'quota', runId:'R-watchdog', data:{
    usedPercent:100, scope:'account', resetsAt:(NOW + 60_000) / 1000,
  }}
  const block = {seq:2, at:at(3000), type:'quota.blocked', runId:'R-watchdog', data:{code:'QUOTA'}, message:'额度不足'}
  const read = (status: string, events: Record<string, any>[], error?: unknown) => buildWatchdogState({
    now:NOW, tasks:[task()], runs:[run({status, error})], events,
  })
  const state = read('quota_blocked', [event, block])
  assert.deepEqual(state.entries[0].structuredStatus.quotaBlocked, {
    blocked:true, reason:'额度不足', resetsAt:new Date(NOW + 60_000).toISOString(),
    remainingMs:60_000, scope:'account', usedPercent:100,
  })
  assert.equal(state.entries[0].structuredStatus.progress.phase, 'quota_blocked')
  assert.equal(state.counts.quotaBlocked, 1)
  assert.match(state.summary, /额度阻塞 1/)
  const expired = read('quota_blocked', [{...block, data:{code:'QUOTA', resetsAt:at(1000)}}])
  assert.equal(expired.entries[0].structuredStatus.quotaBlocked.remainingMs, 0)
  const unknown = read('quota_blocked', []).entries[0].structuredStatus.quotaBlocked
  assert.equal(unknown.blocked, true)
  assert.equal(unknown.remainingMs, null)
  assert.equal(unknown.resetsAt, null)
  assert.equal(unknown.scope, null)
  assert.equal(unknown.usedPercent, null)
  assert.equal(read('failed', [event], '测试断言失败').entries[0].structuredStatus.quotaBlocked.blocked, false)
  assert.equal(read('failed', [], 'HTTP 429: temporary rate limit').entries[0].structuredStatus.quotaBlocked.blocked, false)
  assert.equal(read('failed', [{...block, type:'run.failed'}]).entries[0].structuredStatus.quotaBlocked.blocked, true)
  assert.equal(read('failed', [], {code:'QUOTA', message:'账户额度已用尽', resetsAt:at(1)}).entries[0].structuredStatus.quotaBlocked.remainingMs, 0)
})

test('同一运行的较新进展与配额重置消除旧遥测推断，低额度不等于阻塞', () => {
  const quota = {seq:2, at:at(15_000), type:'quota', runId:'R-watchdog', data:{usedPercent:100, resetsAt:NOW + 1000}}
  const read = (...events: Record<string, any>[]) => buildWatchdogState({
    now:NOW, tasks:[task()], runs:[run()], events,
  }).entries[0].structuredStatus
  assert.equal(read(quota).quotaBlocked.blocked, true)
  assert.equal(read({...quota, data:{usedPercent:95}}).quotaBlocked.blocked, false)
  assert.equal(read({...quota, data:{usedPercent:100, resetsAt:at(1000)}}).quotaBlocked.blocked, false)
  assert.equal(read(quota, {...quota, seq:3, at:at(10_000), data:{usedPercent:0}}).quotaBlocked.blocked, false)
  assert.equal(read(quota, {seq:3, at:at(10_000), type:'assistant', runId:'R-watchdog'}).quotaBlocked.blocked, false)
  assert.equal(read({...quota, type:'quota', message:'DSH 额度不足。', data:{}}).quotaBlocked.blocked, true)
  assert.equal(read({...quota, type:'diagnostic', data:{failureKind:'provider_quota'}}).quotaBlocked.blocked, true)
  assert.equal(read({...quota, type:'rate_limit', data:{code:'RATE_LIMIT', retryable:true}}).quotaBlocked.blocked, false)
})

test('结构化摘要先脱敏再截断，长静默不触发写入或推断死亡', () => {
  const secret = 'a multiword test secret'
  const token = 'fake_watchdog_token_value'
  const message = '正常进展 secret="' + secret + '" TOKEN=' + token + ' ' + '后'.repeat(300)
  const input = {
    now:NOW, tasks:[task()], runs:[run()], events:[
      {seq:1, at:at(12_000), type:'activity', runId:'R-watchdog', message},
    ],
  }
  const saved = structuredClone(input)
  const recent = buildWatchdogState(input).entries[0].structuredStatus.progress
  assert.match(recent.summary, /\[已隐藏\]/)
  assert.ok(recent.summary.length <= 181)
  const silent = buildWatchdogState({...input, now: NOW + 20_000}).entries[0]
  assert.equal(silent.structuredStatus.progress.phase, 'long_silence')
  assert.equal(silent.structuredStatus.progress.overThreshold, true)
  assert.equal(silent.liveness, 'unknown')
  assert.ok(silent.safeActions.every(action => !action.mutates))
  const quotaView = buildWatchdogState({
    now: NOW, tasks:[task()], runs:[run({status:'quota_blocked', error:message})],
  }).entries[0].structuredStatus
  assert.match(quotaView.quotaBlocked.reason ?? '', /\[已隐藏\]/)
  for (const preview of [recent.summary, quotaView.quotaBlocked.reason ?? '']) {
    assert.equal(preview.includes(secret), false)
    assert.equal(preview.includes(token), false)
  }
  assert.deepEqual(input, saved)
})
