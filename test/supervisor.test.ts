import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedCommand, viewCommand } from '../desktop/bridge.mjs'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import type { RunContext } from '../src/contracts.ts'
import {
  SUPERVISOR_LIMITS, createSupervisor, installSupervisor, mainProjectPath, projectCheckpoint, supervisorCapabilities, supervisorHandoff,
  supervisorNativeEntry, supervisorProfiles, supervisorSummary, supervisorTask
} from '../src/supervisor.ts'

function project(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-supervisor-'))
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3, retryDelay: 50}))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'AO Fixture'])
  git(dir, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(dir, 'README.md'), 'test\n')
  git(dir, ['add', 'README.md'])
  const tree = git(dir, ['write-tree'])
  const commit = git(dir, ['commit-tree', tree, '-m', 'fixture baseline'])
  git(dir, ['update-ref', 'refs/heads/main', commit])
  return dir
}

function canSpawn() {
  try {
    // Match src/git.ts: it captures stdout through a pipe. A sandbox that
    // denies piped child stdio must skip the real-Core cases rather than
    // produce a false failure.
    const result = spawnSync(process.execPath, ['-e', ''], {encoding: 'utf8', windowsHide: true})
    return !result.error && result.status === 0
  } catch {
    return false
  }
}
const realCoreSkip = canSpawn() ? false : '当前沙箱禁止 Node 子进程管道 stdio；真实 Core 用例需在可派发环境运行'

function fakeRegistry(run: (ctx: RunContext) => Promise<{text: string, sessionId?: string}>) {
  const registry = new Registry()
  registry.modules.set('dsh', {id: 'dsh', title: 'Test DSH', probe: async () => ({available: true, capabilities: []}), run})
  return registry
}

async function waitFor(check: () => boolean, message = '等待超时') {
  const deadline = Date.now() + 15_000
  do {
    if (check()) return
    await delay(20)
  } while (Date.now() < deadline)
  throw new Error(message)
}

function summaryFixture() {
  const tasks = []
  const runs = []
  const events = []
  for (let index = 0; index < 20; index++) {
    const id = 'T-' + index
    const status = index < 8 ? 'queued' : index < 12 ? 'review' : index < 16 ? 'blocked' : 'done'
    tasks.push({id, title: '任务 ' + index, prompt: '内部提示不该出现在摘要', acceptance: '可复核',
      profileId: 'dsh', status, dependencies: [], revision: 1, updatedAt: new Date(2026, 10, 20, 10, index).toISOString()})
    const runStatus = status === 'review' ? 'succeeded' : status === 'blocked' ? 'quota_blocked' : status === 'done' ? 'succeeded' : 'running'
    runs.push({id: 'R-' + index, taskId: id, status: runStatus, sessionId: 'native-' + index,
      cwd: 'C:/repo/.ao/worktrees/A-' + index, profile: {id: 'dsh', name: 'DSH', adapter: 'dsh'},
      error: status === 'blocked' ? '额度不足 api_key=supersecret123' : null,
      commitHash: status === 'done' ? 'commit-' + index : null,
      updatedAt: new Date(2026, 10, 20, 10, index).toISOString(), startedAt: '2026-11-20T10:00:00.000Z'})
    if (index < 2) {
      runs[index].pendingRequests = [{requestId: 'req-' + index, question: '确认命令 token=supersecret123',
        decisions: ['accept', 'decline'], request: {tool: 'Shell', command: 'git status'}}]
    }
    if (status === 'done') {
      events.push({seq: 100 + index, taskId: id, runId: 'R-' + index, type: 'task.accepted',
        message: '验收依据 ' + index, at: '2026-11-20T11:00:00.000Z', data: {commit: 'commit-' + index}})
    }
    if (status === 'blocked') {
      events.push({seq: 200 + index, taskId: id, runId: 'R-' + index, type: 'quota.blocked',
        message: '额度不足', at: '2026-11-20T10:30:00.000Z', data: {code: 'QUOTA'}})
    }
    events.push({seq: 300 + index, taskId: id, runId: 'R-' + index, type: 'user.steer',
      message: '用户决定继续 api_key=supersecret123', at: '2026-11-20T10:20:00.000Z', data: {}})
  }
  return {
    project: {name: 'fixture', path: 'C:/repo/.ao/worktrees/A-00000000-001', draining: false,
      defaultProfileId: 'dsh', concurrency: 2, permissionMode: 'workspace-write'},
    tasks, runs, events,
    profiles: [{id: 'dsh', name: 'DSH', adapter: 'dsh', model: 'deepseek-flash', effort: 'max',
      permissionMode: 'workspace-write', bin: 'C:/secret/bin', home: 'C:/secret/home'}],
    plugins: [{id: 'dsh', enabled: true, available: true, message: '可用'}]
  }
}

test('摘要有界、从工作树还原主仓库，并给出带 --project 的 CLI 与来源', () => {
  const snapshot = summaryFixture()
  const summary = supervisorSummary(snapshot, '测试总控接力')
  assert.equal(mainProjectPath(snapshot), path.resolve('C:/repo'))
  assert.match(summary.note, /工作树/)
  assert.ok(summary.commands.every(item => item.command.includes('--project "' + path.resolve('C:/repo') + '"')))
  assert.ok(summary.commandLines.every(command => command.includes('--project "' + path.resolve('C:/repo') + '"')))
  assert.ok(summary.commands.every(item => !item.command.includes('.ao/worktrees')))
  assert.ok(summary.pending.tasks.length <= SUPERVISOR_LIMITS.pendingTasks)
  assert.ok(summary.pending.approvals.length <= SUPERVISOR_LIMITS.approvals)
  assert.ok(summary.pending.review.length <= SUPERVISOR_LIMITS.review)
  assert.ok(summary.accepted.length <= SUPERVISOR_LIMITS.accepted)
  assert.ok(summary.errors.length <= SUPERVISOR_LIMITS.errors)
  assert.ok(summary.decisions.length <= SUPERVISOR_LIMITS.decisions)
  assert.ok(summary.commands.length <= SUPERVISOR_LIMITS.commands)
  assert.ok(summary.pending.approvals[0].options.includes('accept'))
  assert.ok(summary.pending.approvals[0].command.includes('--project'))
  assert.ok(summary.accepted.length > 0 && summary.accepted[0].summary.includes('验收依据'))
  assert.ok(summary.errors.length > 0 && summary.errors[0].source.startsWith('event:') || summary.errors[0].source === 'run.status')
  assert.ok(summary.decisions.some(item => item.source === 'event:user.steer'))
  const json = JSON.stringify(summary)
  assert.ok(!json.includes('supersecret123'), '摘要泄露了凭据')
  assert.ok(json.includes('[已隐藏]'))
  assert.ok(!json.includes('内部提示不该出现在摘要'), '摘要复制了工单内部提示')
  assert.ok(!summary.commands.some(item => item.command.includes('native-')), 'CLI 不应依赖原生会话内部 ID')
})

test('总控工单参数包含有界摘要、实际执行配置与可复核 CLI', () => {
  const snapshot = {...summaryFixture(),milestones:{currentId:'M07',stages:[
    {id:'M01',status:'已验收'},{id:'M07',title:'质量与集成',status:'进行中',remaining:'补目标分支前移验证'}]}}
  const params = supervisorTask(snapshot, 'dsh', '请接手处理未办工单，不要复制 \x73k-supersecret123456789 到回复',
    '原总控额度受限，用户切换')
  assert.deepEqual(Object.keys(params).sort(), ['acceptance', 'profileId', 'prompt', 'title'])
  assert.equal(params.profileId, 'dsh')
  assert.match(params.title, /总控/)
  assert.match(params.prompt, /Role=supervisor/)
  assert.match(params.prompt, /原总控额度受限/)
  assert.match(params.prompt, /任务 15/)
  assert.match(params.prompt, /验收依据/)
  assert.match(params.prompt, /决策来源/)
  assert.match(params.prompt, /已验收里程碑 1\/2。当前优先 M07 质量与集成。剩余事项 补目标分支前移验证/)
  assert.match(params.prompt, /ao milestones/)
  assert.match(params.prompt, /--project "/)
  assert.ok(!params.prompt.includes('\x73k-supersecret123456789'), '总控提示词泄露了外部凭据')
  assert.ok(params.prompt.length <= SUPERVISOR_LIMITS.supervisorPrompt)
  assert.ok(params.title.length <= 100)
  assert.throws(() => supervisorTask(snapshot, 'missing', 'x'), /未找到执行配置/)
  assert.ok(!JSON.stringify(supervisorProfiles(snapshot)).includes('C:/secret'))
  const handoff = supervisorHandoff(supervisorSummary(snapshot, '恢复'), '恢复项目总控')
  assert.match(handoff, /不依赖旧模型隐藏上下文|不是旧模型隐藏上下文|项目总控交接/)
  assert.ok(handoff.length <= SUPERVISOR_LIMITS.handoff)
  const native = supervisorNativeEntry({id: 'R-1', sessionId: 'thread-1', profile: {adapter: 'codex'}}, {adapter: 'codex'})
  assert.equal(native?.link, '\x63odex://threads/thread-1')
})

test('启动与交接按原生适配器及项目、配置、恢复 Run 的共同权限提示工具', () => {
  for (const adapter of ['codex', 'dsh', 'opencodex']) {
    for (const ceiling of ['none', 'profile', 'project', 'run']) {
      const snapshot = summaryFixture()
      const profile = snapshot.profiles[0]
      profile.adapter = adapter
      if (ceiling === 'profile') profile.permissionMode = 'read-only'
      if (ceiling === 'project') snapshot.project.permissionMode = 'read-only'
      const run = {...profile, permissionMode: ceiling === 'run' ? 'read-only' : 'workspace-write'}
      const summary = supervisorSummary(snapshot, '恢复')
      const start = supervisorTask(snapshot, profile.id, '接手').prompt
      const resume = supervisorHandoff(summary, '恢复', undefined, supervisorCapabilities(snapshot, run))
      for (const [text, writable] of [[start, ceiling === 'none' || ceiling === 'run'], [resume, ceiling === 'none']] as const) {
        if (adapter === 'opencodex') {
          assert.match(text, /可用 CLI：/)
          assert.doesNotMatch(text, /baton_status|baton_create_draft/)
          continue
        }
        assert.match(text, /baton_status/)
        assert.equal(text.includes('baton_create_draft'), writable)
        assert.match(text, /工作台创建新主控；不要用 shell、脚本、REPL 或直读数据库替代/)
        assert.doesNotMatch(text, /可用 CLI：|核对上述状态和 CLI|所有 CLI 都要使用/)
        assert.match(text, /CLI 仅供用户在人工终端/)
      }
    }
  }
  const snapshot = summaryFixture()
  const summary = supervisorSummary(snapshot, '恢复')
  for (const text of [supervisorHandoff(summary, '恢复'), supervisorHandoff(summary, '恢复', projectCheckpoint(snapshot, null, 'dsh'))]) {
    assert.match(text, /核对上述状态和 CLI/)
    assert.doesNotMatch(text, /baton_status|baton_create_draft/)
  }
  // A profile may have been reassigned since the original Run.
  assert.equal(supervisorCapabilities(snapshot, {id:'dsh', adapter:'opencodex'}).managedTools, false)
  snapshot.profiles[0].adapter = 'opencodex'
  assert.equal(supervisorCapabilities(snapshot, {id:'dsh', adapter:'codex'}).managedTools, true)
})

function target(state: any) {
  return {
    expectedSessionId: state.current?.id ?? null,
    expectedTaskId: state.current?.taskId ?? null,
    expectedRunId: state.current?.runId ?? null,
    expectedBindingRevision: state.bindingRevision,
    expectedControlRevision: state.controlRevision
  }
}

function liveCore(t: TestContext) {
  const attempts: {ctx: RunContext, native: string, finish: () => void}[] = []
  const root = project(t)
  const core = new Core(root, fakeRegistry(async ctx => {
    const native = 'native-supervisor-test-' + (attempts.length + 1)
    const done = Promise.withResolvers<{text: string, sessionId: string}>()
    const abort = () => done.reject(Object.assign(Error('Fixture cancelled'), {code: 'CANCELLED'}))
    attempts.push({ctx, native, finish: () => done.resolve({text: 'Fixture completed', sessionId: native})})
    ctx.signal.addEventListener('abort', abort, {once: true})
    try {
      if (ctx.signal.aborted) abort()
      else ctx.emit({type: 'session', sessionId: native, message: 'Fixture session'})
      return await done.promise
    } finally {
      ctx.signal.removeEventListener('abort', abort)
    }
  }))
  // Drain active adapter runs before closing SQLite and removing the repository.
  return {core, root, attempts, async close() {
    try {
      for (const run of core.snapshot().runs.filter(run => run.live)) {
        await core.request('task.cancel', {id: run.taskId, expectedRunId: run.id})
      }
      await waitFor(() => !core.snapshot().runs.some(run => run.live), 'Fixture runs did not drain')
    } finally {
      core.store.db.close()
    }
  }}
}

test('真实 Core 原样重放启动、拒绝修改指纹，切换保留交接检查点及在途 Worker', {skip: realCoreSkip}, async t => {
  const {core, root, attempts, close} = liveCore(t)
  try {
    await core.request('project.settings', {defaultProfileId: 'dsh', concurrency: 2})
    const worker = await core.request('task.create', {
      title:'在途工单', prompt:'独立执行', acceptance:'完成独立执行', profileId:'dsh'
    })
    await core.request('task.dispatch', {id: worker.id})
    await waitFor(() => attempts.length === 1)
    const workerRun = core.store.latest(worker.id)
    const request = {profileId:'dsh', prompt:'先读取项目摘要', requestId:'start-one',
      ...target(await core.request('supervisor.state'))}
    assert.equal((await core.request('supervisor.start', request)).applied, true)
    await waitFor(() => attempts.length === 2)
    const first = await core.request('supervisor.state')
    assert.equal(first.current.status, 'running')
    assert.equal(core.store.task(first.current.taskId).kind, 'supervisor')
    assert.equal(first.current.nativeSessionId, attempts[1].native)
    assert.equal(core.snapshot().project.supervisor.runId, first.current.runId)
    assert.match(core.store.task(first.current.taskId).prompt, /项目检查点/)

    const compatible = createSupervisor(installSupervisor(core))
    const beforeReplay = {tasks:core.store.tasks().length, runs:core.store.runs().length}
    const replay = await compatible.start({...request})
    assert.equal(replay.replay, true)
    assert.deepEqual(target(replay), target(first))
    await assert.rejects(compatible.start({...request, prompt:'更改输入'}), /输入已变化/)
    assert.deepEqual({tasks:core.store.tasks().length,runs:core.store.runs().length}, beforeReplay)

    const secondRequest = {...target(first), profileId:'dsh', prompt:'接替原总控', requestId:'start-two'}
    assert.equal((await core.request('supervisor.start', secondRequest)).applied, true)
    await waitFor(() => attempts.length === 3)
    const second = await core.request('supervisor.state')
    assert.notEqual(second.current.taskId, first.current.taskId)
    assert.equal(core.store.run(first.current.runId).status, 'cancelled')
    assert.equal(core.store.latest(worker.id).id, workerRun.id)
    assert.equal(core.store.latest(worker.id).status, 'running')
    assert.equal(attempts[0].ctx.signal.aborted, false)
    assert.equal(core.snapshot().project.supervisor.threadId, attempts[2].native)
    assert.equal((await compatible.start(request)).stale, true)
    assert.equal((await compatible.stop({...target(first),requestId:'stale-stop'})).stale, true)
    assert.equal(attempts[2].ctx.signal.aborted, false)
    assert.equal(core.store.tasks().length, 3)
    assert.equal(core.store.runs().length, 3)

    const archived = second.history.find(item => item.id === first.current.id)
    assert.equal(archived.status, 'handoff')
    assert.equal(archived.handoffTo, second.current.id)
    assert.equal((await compatible.open({historyId: archived.id})).runId, first.current.runId)
    const switched = core.store.events(0, undefined, 500).filter(event => event.type === 'supervisor.switched')
    assert.equal(switched.length, 1)
    const {checkpoint} = switched[0].data
    assert.equal(checkpoint.repository.commit, git(root, ['rev-parse', 'HEAD']))
    assert.equal(checkpoint.supervisor.lifecycleSessionId, first.current.id)
    assert.equal(checkpoint.supervisor.run.runId, first.current.runId)
    assert.equal(checkpoint.supervisor.run.nativeSessionId, first.current.nativeSessionId)
    assert.equal(checkpoint.supervisor.run.worktreePath, core.store.run(first.current.runId).cwd)
    assert.ok(checkpoint.events.cursor < switched[0].seq)
    assert.match(core.store.task(second.current.taskId).prompt, /项目检查点[\s\S]*--project "/)
  } finally {
    await close()
  }
})

test('兼容入口通过真实 Core 停止并沿原生会话恢复，回执与交接目标一致', {skip: realCoreSkip}, async t => {
  const {core, root, attempts, close} = liveCore(t)
  try {
    assert.equal(installSupervisor(core), core)
    const service = createSupervisor(core)
    assert.equal((await service.state()).current, null)
    await assert.rejects(service.request('task.create', {}), /未知操作/)
    const initial = await service.start({profileId:'dsh',prompt:'处理项目',requestId:'resume-initial',
      ...target(await service.state())})
    assert.equal(initial.applied, true)
    await waitFor(() => attempts.length === 1)
    const running = await service.state()
    const before = running.current
    const stop = {...target(running),requestId:'stop-original'}
    assert.equal((await service.stop(stop)).applied, true)
    await waitFor(() => core.store.latest(before.taskId).status === 'cancelled')
    const stopped = await service.state()
    assert.equal(stopped.current.status, 'stopped')
    assert.equal(stopped.current.nativeSessionId, before.nativeSessionId)
    assert.equal(attempts[0].ctx.signal.aborted, true)
    assert.equal((await service.stop({...stop})).replay, true)

    const resume = {...target(stopped), requestId:'resume-original'}
    assert.equal((await service.resume(resume)).applied, true)
    await waitFor(() => attempts.length === 2)
    const resumed = await service.state()
    assert.equal(resumed.current.taskId, before.taskId)
    assert.notEqual(resumed.current.runId, before.runId)
    assert.equal(attempts[1].ctx.sessionId, before.nativeSessionId)
    assert.equal(resumed.current.nativeSessionId, attempts[1].native)
    assert.equal((await service.resume({...resume})).replay, true)
    assert.equal((await service.open()).runId, resumed.current.runId)
    assert.ok(resumed.history.some(item => item.status === 'handoff' && item.runId === before.runId &&
      item.nativeSessionId === before.nativeSessionId))
    assert.equal(core.store.tasks().length, 1)
    assert.equal(core.store.runs().length, 2)

    const events = core.store.events(0, undefined, 500)
    assert.equal(events.filter(event => event.type === 'supervisor.stopped').length, 1)
    const records = events.filter(event => event.type === 'supervisor.resumed')
    assert.equal(records.length, 1)
    const {checkpoint} = records[0].data
    assert.equal(checkpoint.supervisor.run.runId, before.runId)
    assert.equal(checkpoint.supervisor.run.status, 'cancelled')
    assert.ok(checkpoint.events.cursor < records[0].seq)
    const handoff = core.store.get('followup.' + before.taskId, '')
    assert.match(handoff, /项目总控交接[\s\S]*项目检查点/)
    assert.ok(handoff.includes(git(root, ['rev-parse', 'HEAD'])))
    assert.ok(handoff.includes(before.runId))
    assert.ok(attempts[1].ctx.prompt.includes(before.runId))
    attempts[1].finish()
    await waitFor(() => core.store.task(before.taskId).status === 'review')
  } finally {
    await close()
  }
})

test('Core 状态仅在显式请求时读取 Git，检查点采样主仓 HEAD 与实际设置', {skip: realCoreSkip}, async t => {
  const root = project(t)
  const commit = git(root, ['rev-parse', 'HEAD'])
  const core = new Core(root, fakeRegistry(async () => ({text: 'done'})))
  try {
    await core.request('project.settings', {defaultProfileId:'dsh',concurrency:3})
    await core.request('project.bind', {threadId:'outside-fixture',harness:'codex',
      expectedBindingRevision:null,requestId:'checkpoint-external'})
    const gitCalls = t.mock.method(childProcess, 'spawnSync')
    syncBuiltinESMExports()
    try {
      assert.equal((await core.request('supervisor.state')).checkpoint, undefined)
      assert.equal((await core.request('supervisor.state', {checkpoint:'true'})).checkpoint, undefined)
      assert.equal(gitCalls.mock.callCount(), 0)
      const {checkpoint} = await core.request('supervisor.state', {checkpoint:true})
      assert.ok(gitCalls.mock.callCount() > 0)
      assert.deepEqual(checkpoint.repository, {path:mainProjectPath(core.snapshot()),status:'attached',branch:'main',commit})
      assert.equal(checkpoint.supervisor.managed, false)
      assert.equal(checkpoint.supervisor.nativeSessionId, 'outside-fixture')
      assert.equal(checkpoint.supervisor.run, null)
      assert.equal(checkpoint.settings.projectDefaults.concurrency, 3)
      assert.match(checkpoint.settings.projectDefaultsFingerprint, /^sha256:[0-9a-f]{64}$/)
      assert.equal(checkpoint.settings.projectSettingsEventSeqInSnapshot,
        core.store.events(0, undefined, 100).find(event => event.type === 'project.settings').seq)
      git(root, ['checkout', '--detach', commit])
      assert.equal((await core.request('supervisor.state', {checkpoint:true})).checkpoint.repository.status, 'detached')
    } finally {
      gitCalls.mock.restore()
      syncBuiltinESMExports()
    }
  } finally {
    core.store.db.close()
  }
})

test('检查点投影报告活动执行截断和稀疏事件游标，保留设置修订且剔除输入凭据', {skip: realCoreSkip}, t => {
  const root = project(t)
  const fixture = summaryFixture()
  const snapshot = {
    ...fixture, project: {...fixture.project, path:root, policy:{revision:7}},
    profiles: fixture.profiles.map(profile => ({...profile,revision:3,apiKey:'\x50RIVATE_FIXTURE_PROFILE_FIELD'})),
    tasks: fixture.tasks.slice(0, 7), runs: fixture.runs.slice(0, 7),
    events: [{seq:20,type:'project.settings'}, {seq:8,type:'profile.saved',data:{token:'PRIVATE_FIXTURE_EVENT_PAYLOAD'}},
      {seq:22,type:'run.started'}]
  }
  const checkpoint = projectCheckpoint(snapshot, null)
  assert.deepEqual(checkpoint.events, {firstSeq:8,cursor:22,rowsRead:3,sequencedRows:3,contiguous:false})
  assert.match(checkpoint.sources.events, /ao events --after 7 --project/)
  assert.match(checkpoint.sources.nextEvents, /ao events --after 22 --project/)
  assert.equal(checkpoint.settings.policyRevision, 7)
  assert.deepEqual(checkpoint.settings.defaultProfile, {id:'dsh',revision:3})
  assert.equal(checkpoint.activeRuns.items.length, SUPERVISOR_LIMITS.checkpointRuns)
  assert.equal(checkpoint.activeRuns.total, 7)
  assert.equal(checkpoint.activeRuns.omitted, 2)
  assert.equal(checkpoint.activeRuns.items[0].nativeSessionId, snapshot.runs[0].sessionId)
  assert.doesNotMatch(JSON.stringify(checkpoint), /PRIVATE_FIXTURE_/)
})

// ---- panel fixture -------------------------------------------------------

class FakeText {
  constructor(text) {
    this.nodeType = 3
    this.textContent = String(text)
    this.parentNode = null
  }
}
class FakeElement {
  constructor(tag, document) {
    this.nodeType = 1
    this.tagName = String(tag).toUpperCase()
    this.ownerDocument = document
    this.parentNode = null
    this.children = []
    this._text = ''
    this.attributes = new Map()
    this.listeners = new Map()
    this.className = ''
    this.id = ''
    this.value = ''
    this.disabled = false
    this.title = ''
    this.type = ''
    this.placeholder = ''
    this.rows = 0
    this.tabIndex = 0
  }
  get textContent() {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text
  }
  set textContent(value) {
    this._text = String(value)
    this.children = []
  }
  get firstChild() { return this.children[0] || null }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue
      const child = typeof node === 'string' ? new FakeText(node) : node
      child.parentNode = this
      this.children.push(child)
    }
  }
  replaceChildren(...nodes) {
    this.children = []
    this._text = ''
    this.append(...nodes)
  }
  removeChild(node) {
    const index = this.children.indexOf(node)
    if (index >= 0) this.children.splice(index, 1)
    return node
  }
  setAttribute(name, value) {
    this.attributes.set(String(name), String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
  }
  addEventListener(type, handler) {
    const list = this.listeners.get(type) || []
    list.push(handler)
    this.listeners.set(type, list)
  }
  dispatch(type) {
    for (const handler of this.listeners.get(type) || []) handler({type, target: this, currentTarget: this})
  }
  click() { if (!this.disabled) this.dispatch('click') }
  focus() { this.ownerDocument.activeElement = this }
  querySelectorAll(selector) {
    const result = []
    const visit = node => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue
        if (child.tagName === String(selector).toUpperCase()) result.push(child)
        visit(child)
      }
    }
    visit(this)
    return result
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}
class FakeDocument {
  constructor() {
    this.activeElement = null
    this.body = new FakeElement('body', this)
  }
  createElement(tag) { return new FakeElement(tag, this) }
}

async function loadPanel() {
  const source = await readFile(new URL('../desktop/supervisor.js', import.meta.url), 'utf8')
  const window = {}
  vm.runInNewContext(source, {window, Date, Math, console})
  return window.boardSupervisor
}

function findByText(node, text) {
  if (node.nodeType === 1 && node.tagName === 'BUTTON' && node.textContent === text) return node
  for (const child of node.children || []) {
    const found = findByText(child, text)
    if (found) return found
  }
  return null
}
function findByTag(node, tag) {
  if (node.nodeType === 1 && node.tagName === String(tag).toUpperCase()) return node
  for (const child of node.children || []) {
    const found = findByTag(child, tag)
    if (found) return found
  }
  return null
}

function panelState(overrides: any = {}) {
  const base = supervisorSummary(summaryFixture(), '面板测试')
  return {
    bindingRevision: overrides.bindingRevision ?? 8,
    controlRevision: overrides.controlRevision ?? 12,
    current: {
      id: 'S-panel', taskId: 'T-panel', runId: 'R-panel', profileId: 'dsh', reason: '接替总控',
      status: 'running', managed: true, active: true, startedAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-20T10:01:00.000Z',
      nativeSessionId: 'native-panel', nativeLink: '\x63odex://threads/native-panel', taskStatus: 'running', runStatus: 'running',
      native: {link: '\x63odex://threads/native-panel', runId: 'R-panel', sessionId: 'native-panel', threadId: 'native-panel',
        method: 'url', targetKey:'fixture-current-selector'},
      actions: [
        {id: 'start', label: '启动新会话并交接', enabled: true, reason: ''},
        {id: 'stop', label: '停止总控', enabled: true, reason: ''},
        {id: 'resume', label: '恢复/接替总控', enabled: false, reason: '总控仍在运行，先停止或等待结束'},
        {id: 'open', label: '打开原生会话', enabled: true, reason: ''}
      ],
      ...overrides.current
    },
    history: overrides.history || [{id: 'S-old', taskId: 'T-old', runId: 'R-old', profileId: 'dsh', reason: '旧总控',
      status: 'handoff', nativeSessionId: 'native-old', nativeLink: '\x63odex://threads/native-old', startedAt: '2026-11-20T09:00:00.000Z',
      endedAt: '2026-11-20T10:00:00.000Z', handoffTo: 'S-panel'}],
    summary: base,
    profiles: [{id: 'dsh', name: 'DSH 测试', adapter: 'dsh', model: 'deepseek-flash', effort: 'max', available: true}],
    ...(overrides.summary ? {summary: overrides.summary} : {})
  }
}

test('面板通过桌面路由回读修订，忙碌和回读失败后重试原请求，按历史目标打开', async () => {
  const panel = await loadPanel()
  const doc = new FakeDocument()
  const calls = []
  let state = panelState()
  const initial = state
  let opened = null
  let startAttempts = 0
  let failReadback = false
  const call = async (method, params = {}) => {
    const input = checkedCommand(method, params)
    calls.push({method, params: input})
    const respond = () => {
      if (method === 'supervisor.state') {
        if (failReadback) {
          failReadback = false
          throw new Error('回读连接中断')
        }
        return structuredClone(state)
      }
      if (method === 'supervisor.start') {
        if (++startAttempts === 1) {
          state = panelState({bindingRevision:9,controlRevision:13})
          return {applied:false,busy:true}
        }
        if (startAttempts === 3) return {outcome:'replay',replay:true}
        failReadback = true
        state = panelState({bindingRevision:10,controlRevision:14,
          current: {id: 'S-new', taskId: 'T-new', runId: 'R-new', nativeSessionId: 'native-new',
            nativeLink: '\x63odex://threads/native-new'}})
        return {applied:true}
      }
      if (method === 'supervisor.stop') {
        state = panelState({bindingRevision:10,controlRevision:15,
          current: {...state.current, status: 'stopped', active: false, taskStatus: 'cancelled', runStatus: 'cancelled',
            actions: [{id: 'start', label: '启动新会话并交接', enabled: true}, {id: 'resume', label: '恢复/接替总控', enabled: true},
              {id: 'open', label: '打开原生会话', enabled: true}]}})
        return {applied:true}
      }
      if (method === 'supervisor.resume') {
        state = panelState({bindingRevision:11,controlRevision:16,
          current: {...state.current,id:'S-resumed',runId:'R-resumed',status:'running',active:true,
            nativeSessionId:'native-resumed', nativeLink:'\x63odex://threads/native-resumed', actions:initial.current.actions,
            native:{...state.current.native,targetKey:'fixture-resumed-selector'}}})
        return {applied:true}
      }
      if (method === 'supervisor.open') {
        const entry = input.historyId ? state.history.find(item => item.id === input.historyId) :
          [state.current,...state.history].find(item => item?.native?.targetKey === input.targetKey)
        return {kind:'url',url:entry.nativeLink}
      }
      throw new Error('未处理的方法 ' + method)
    }
    return viewCommand(method, respond())
  }
  const ctx = {
    document: doc,
    call,
    openDialog(title, nodes) {
      assert.equal(title, '项目总控')
      assert.equal(nodes.length, 1)
    },
    async openSupervisor(selector) { return opened = await call('supervisor.open', selector) },
    newRequestId: () => 'panel-request-' + calls.length,
    notify() {}
  }
  const root = panel.openSupervisor(ctx)
  await waitFor(() => root.textContent.includes('当前总控') && root.textContent.includes('DSH 测试'))
  assert.ok(calls.some(call => call.method === 'supervisor.state'))
  assert.equal(calls.filter(call => call.method !== 'supervisor.state').length, 0, '打开面板不应触发模型或写操作')

  const textarea = findByTag(root, 'textarea')
  textarea.value = '读取摘要并处理未办'
  findByText(root, '启动新会话并交接').click()
  await waitFor(() => root.textContent.includes('同一总控请求仍在处理'))
  const start = calls.find(call => call.method === 'supervisor.start')
  const startIndex = calls.indexOf(start)
  assert.deepEqual(start.params, {...target(initial),profileId:'dsh',prompt:'读取摘要并处理未办',
    requestId:start.params.requestId})
  assert.match(start.params.requestId, /^panel-request-\d+$/)
  assert.equal(calls[startIndex + 1].method, 'supervisor.state')
  assert.equal(findByTag(root, 'textarea').value, start.params.prompt)
  findByText(root, '重试原启动请求').click()
  await waitFor(() => root.textContent.includes('回读失败'))
  assert.equal(findByText(root, '停止总控').disabled, true)
  findByText(root, '重试原启动请求').click()
  await waitFor(() => root.textContent.includes('S-new') && !findByText(root, '重试原启动请求'))
  assert.deepEqual(calls.filter(call => call.method === 'supervisor.start').map(call => call.params),
    [start.params,start.params,start.params])

  await waitFor(() => findByText(root, '停止总控') && !findByText(root, '停止总控').disabled)
  findByText(root, '停止总控').click()
  await waitFor(() => calls.some(call => call.method === 'supervisor.stop'))
  const stop = calls.find(call => call.method === 'supervisor.stop')
  const stopIndex = calls.indexOf(stop)
  assert.deepEqual(stop.params, {expectedSessionId:'S-new',expectedTaskId:'T-new',expectedRunId:'R-new',
    expectedBindingRevision:10,expectedControlRevision:14,requestId:stop.params.requestId})
  assert.match(stop.params.requestId, /^panel-request-\d+$/)
  await waitFor(() => calls.slice(stopIndex + 1).some(call => call.method === 'supervisor.state'), 'stop 后没有回读')

  await waitFor(() => findByText(root, '恢复/接替总控') && !findByText(root, '恢复/接替总控').disabled)
  findByText(root, '恢复/接替总控').click()
  await waitFor(() => calls.some(call => call.method === 'supervisor.resume'))
  const resume = calls.find(call => call.method === 'supervisor.resume')
  const resumeIndex = calls.indexOf(resume)
  assert.deepEqual(resume.params, {expectedSessionId:'S-new',expectedTaskId:'T-new',expectedRunId:'R-new',
    expectedBindingRevision:10,expectedControlRevision:15,requestId:resume.params.requestId})
  assert.match(resume.params.requestId, /^panel-request-\d+$/)
  await waitFor(() => calls.slice(resumeIndex + 1).some(call => call.method === 'supervisor.state'), 'resume 后没有回读')

  await waitFor(() => findByText(root, '打开原生会话') && !findByText(root, '打开原生会话').disabled)
  findByText(root, '打开原生会话').click()
  await waitFor(() => opened != null)
  assert.equal(opened.url, '\x63odex://threads/native-resumed')
  await waitFor(() => !findByText(root, '打开旧原生会话').disabled)
  findByText(root, '打开旧原生会话').click()
  await waitFor(() => opened.url === '\x63odex://threads/native-old')
  assert.deepEqual(calls.filter(call => call.method === 'supervisor.open').map(call => call.params),
    [{targetKey:'fixture-resumed-selector'},{historyId:'S-old'}])
  assert.equal(calls.filter(call => call.method === 'supervisor.state').length, 6)
})

test('面板在核心未提供 supervisor.state 时明确报错而不是伪造状态', async () => {
  const panel = await loadPanel()
  const doc = new FakeDocument()
  const root = panel.openSupervisor({
    document: doc,
    call: async () => { throw new Error('未知操作 supervisor.state') },
    openDialog() {}
  })
  await waitFor(() => root.textContent.includes('未知操作 supervisor.state'))
  assert.ok(root.textContent.includes('读取总控状态失败') || root.textContent.includes('未知操作'))
  assert.ok(!root.textContent.includes('核心已连接'))
})

test('总控仅引用当前 Run 的有效验收',()=>{
  const snapshot={tasks:[{id:'T-a',status:'done'}],runs:[{id:'new',taskId:'T-a',status:'succeeded'}],
    events:[{seq:1,type:'task.accepted',taskId:'T-a',runId:'old',message:'旧交付'},
      {seq:2,type:'task.accepted',taskId:'T-a',runId:'new',message:'历史补记',data:{historicalOnly:true}}]}
  assert.deepEqual(supervisorSummary(snapshot).accepted,[])
  snapshot.events.push({seq:3,type:'task.accepted',taskId:'T-a',runId:'new',message:'本次'})
  assert.equal(supervisorSummary(snapshot).accepted[0].summary,'本次')
})

test('总控当前验收不随 180 条事件窗口滚出，排除历史补记',{skip:realCoreSkip},async t=>{
  const {core,close,attempts}=liveCore(t)
  try{
    const s=core.store
    const {id}=await core.request('task.create',{title:'持久凭据',prompt:'测试',acceptance:'完成',profileId:'dsh'})
    await core.request('task.dispatch',{id})
    await waitFor(()=>attempts.length===1)
    attempts[0].finish()
    await waitFor(()=>s.task(id).status==='review')
    const run=s.latest(id)
    s.markTask(id,'done')
    s.transaction(()=>{
      s.event('task.accepted','当前有效',id,run.id)
      for(let i=0;i<200;i++)s.event('routine','普通事件')
      s.event('task.accepted','历史补记',id,run.id,{historicalOnly:true})
    })
    assert.ok(!s.recent().some(e=>e.message==='当前有效'))
    const {summary}=await core.request('supervisor.state')
    assert.equal(summary.state.acceptedTasks,1)
    assert.equal(summary.accepted[0].summary,'当前有效')
  }finally{await close()}
})
