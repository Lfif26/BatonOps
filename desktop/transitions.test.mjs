import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('transitions.js', import.meta.url), 'utf8')

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.listeners = new Map()
    this.attributes = {}
    this.dataset = {}
    this._text = ''
    this.className = ''
    this.id = ''
    this.type = ''
    this.name = ''
    this.value = ''
    this.checked = false
    this.disabled = false
    this.required = false
    this.hidden = false
    this.options = []
    this.parentNode = null
  }
  get textContent() {
    return this._text + this.children.map(child => child.textContent).join('')
  }
  set textContent(value) {
    this._text = value == null ? '' : String(value)
    this.children = []
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue
      this.children.push(node)
      node.parentNode = this
    }
  }
  replaceChildren(...nodes) {
    this.children = []
    this._text = ''
    this.append(...nodes)
  }
  addEventListener(type, listener) {
    const list = this.listeners.get(type) || []
    list.push(listener)
    this.listeners.set(type, list)
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value)
  }
  getAttribute(name) {
    return this.attributes[name]
  }
  add(node) {
    this.options.push(node)
    this.children.push(node)
    node.parentNode = this
  }
  focus() {}
  scrollIntoView() {}
  querySelectorAll() { return [] }
}

function fakeDocument() {
  return {createElement: tag => new FakeNode(tag)}
}

function walk(node, result = []) {
  result.push(node)
  for (const child of node.children || []) walk(child, result)
  return result
}

function nodesOf(root, tag) {
  return walk(root).filter(node => node.tagName === tag)
}

function radio(root, mode) {
  return nodesOf(root, 'INPUT').find(node => node.type === 'radio' && node.value === mode)
}

function textarea(root) {
  return nodesOf(root, 'TEXTAREA')[0]
}

function buttonByText(root, text) {
  return nodesOf(root, 'BUTTON').find(node => node.textContent === text)
}

function emit(node, type) {
  for (const listener of node.listeners.get(type) || []) listener({target: node})
}

function fixture(options = {}) {
  const task = {
    id: 'T-1',
    title: '交接测试',
    prompt: '完成交接模块',
    acceptance: '测试通过',
    status: 'running',
    profileId: 'dsh',
    revision: 7,
    ...options.task
  }
  const run = {
    id: 'R-1',
    taskId: task.id,
    status: 'running',
    live: true,
    sessionId: 'session-1',
    cwd: 'E:\\project\\.ao\\worktrees\\A-1',
    branch: 'ao/a-1',
    base: 'abc1234',
    target: 'main',
    profile: {id: 'dsh', name: 'DSH 桌面', adapter: 'dsh'},
    ...options.run
  }
  const snapshot = {
    project: {draining: false, defaultProfileId: 'dsh', ...options.project},
    profiles: options.profiles ?? [
      {id: 'dsh', name: 'DSH 桌面', adapter: 'dsh'},
      {id: 'codex', name: 'Codex', adapter: 'codex'},
      {id: 'off', name: 'Off', adapter: 'off'},
      {id: 'bad', name: 'Bad', adapter: 'dsh', permissionMode: 'root'}
    ],
    plugins: options.plugins ?? [
      {id: 'dsh', enabled: true, available: true},
      {id: 'codex', enabled: false, available: true},
      {id: 'off', enabled: true, available: false}
    ],
    tasks: [task],
    runs: [run],
    events: []
  }
  return {snapshot, task, run}
}

function packageFixture(overrides = {}) {
  return {
    taskId: 'T-1',
    sourceRunId: 'R-1',
    title: '交接测试',
    goal: '完成交接模块',
    acceptance: '测试通过',
    profile: {id: 'dsh', name: 'DSH 桌面', adapter: 'dsh'},
    sessionId: 'session-1',
    worktree: {
      sourceRunId: 'R-1',
      path: 'E:\\project\\.ao\\worktrees\\A-1',
      displayPath: '.ao/worktrees/A-1',
      branch: 'ao/a-1',
      base: 'abc1234',
      target: 'main',
      inheritedFrom: 'R-1',
      inheritUncommittedChanges: true,
      available: true,
      reason: ''
    },
    gitStatus: {
      branch: 'ao/a-1', head: 'def5678', base: 'abc1234', target: 'main',
      clean: false, status: 'M  feature.txt\n?? new.txt', changedFiles: 2, error: ''
    },
    changes: {
      stat: ' feature.txt | 2 ++\n 1 file changed',
      files: [
        {path: 'feature.txt', status: 'M', additions: 2, deletions: 0},
        {path: 'new.txt', status: '??', additions: null, deletions: null}
      ],
      diff: 'diff --git a/feature.txt b/feature.txt\n+line',
      truncated: false,
      error: ''
    },
    result: '已完成第一步',
    error: '',
    next: '继续完成测试',
    referencePaths: ['feature.txt', 'new.txt'],
    ...overrides
  }
}

function loadBoard() {
  const window = {}
  vm.runInNewContext(source, {window, setTimeout, clearTimeout})
  return window.boardTransitions
}

const board = loadBoard()

function setup(options = {}) {
  const {snapshot, task, run} = options.snapshot
    ? {snapshot: options.snapshot, task: options.task ?? options.snapshot.tasks[0], run: options.run ?? options.snapshot.runs[0]}
    : fixture(options)
  const calls = []
  const dialogs = []
  const notifications = []
  let refreshes = 0
  const ctx = {
    snapshot,
    async call(method, params) {
      calls.push({method, params})
      if (method === 'task.handoffPreview') {
        if (options.previewError) throw new Error(options.previewError)
        return options.previewResult ?? {package: packageFixture(options.package), text: '# 工单交接\n完整交接文本'}
      }
      if (method === 'task.handoff') {
        if (options.handoffError) throw new Error(options.handoffError)
        return options.handoffResult ?? {ok: true}
      }
      throw new Error('未预期的调用 ' + method)
    },
    openDialog(title, nodes, submit, action) {
      dialogs.push({title, nodes, submit, action})
    },
    notify(text) {
      notifications.push(text)
    },
    async refresh() {
      refreshes += 1
      return options.refreshSnapshot ?? snapshot
    },
    document: fakeDocument()
  }
  const container = board.openTransitions(ctx, task, run)
  return {
    ctx, container, calls, dialogs, notifications, snapshot, task, run, options,
    get refreshes() { return refreshes }
  }
}

function handoffCalls(env) {
  return env.calls.filter(call => call.method === 'task.handoff')
}

test('打开交接弹窗只读取预览，不提交；显示原会话、工作树继承来源和 Git 变更', async () => {
  const env = setup()
  await env.container.handoffReady
  assert.equal(env.dialogs.length, 1)
  assert.equal(env.dialogs[0].title, '工单交接')
  assert.equal(env.dialogs[0].submit, '确认交接')
  assert.deepEqual(env.calls.map(call => call.method), ['task.handoffPreview'])
  assert.deepEqual(JSON.parse(JSON.stringify(env.calls[0].params)), {id: 'T-1', fromRunId: 'R-1', note: ''})
  assert.equal(handoffCalls(env).length, 0)
  assert.match(env.container.textContent, /原会话 · session-1/)
  assert.match(env.container.textContent, /新工作树继承来源：执行 R-1/)
  assert.match(env.container.textContent, /Git 状态/)
  assert.match(env.container.textContent, /Git 变更/)
  assert.match(env.container.textContent, /feature\.txt/)
  assert.match(env.container.textContent, /完整交接文本/)
  assert.match(env.container.textContent, /原会话 · session-1（保留，仅新增执行）/)
  assert.match(env.container.textContent, /原会话与历史保留/)
})

test('运行中默认选择本轮结束后接力，立即与派生均可用', async () => {
  const env = setup()
  await env.container.handoffReady
  const now = radio(env.container, 'now')
  const after = radio(env.container, 'after')
  const fork = radio(env.container, 'fork')
  assert.equal(now.disabled, false)
  assert.equal(after.disabled, false)
  assert.equal(fork.disabled, false)
  assert.equal(after.checked, true)
  assert.match(env.container.textContent, /当前回合结束后由调度排队创建一次独立执行/)
})

test('待验收只可立即接力或派生；已验收只可派生；收尾时全部不可用', () => {
  const review = fixture({task: {status: 'review'}, run: {status: 'succeeded', live: false}})
  const reviewState = board.handoffState(review.snapshot, review.task, review.run)
  assert.equal(reviewState.now.enabled, true)
  assert.equal(reviewState.after.enabled, false)
  assert.match(reviewState.after.reason, /没有进行中的回合/)
  assert.equal(reviewState.fork.enabled, true)

  const done = fixture({task: {status: 'done'}, run: {status: 'succeeded', live: false}})
  const doneState = board.handoffState(done.snapshot, done.task, done.run)
  assert.equal(doneState.now.enabled, false)
  assert.equal(doneState.after.enabled, false)
  assert.match(doneState.now.reason, /已验收/)
  assert.equal(doneState.fork.enabled, true)

  const draining = fixture({project: {draining: true}})
  const drainingState = board.handoffState(draining.snapshot, draining.task, draining.run)
  assert.equal(drainingState.now.enabled, false)
  assert.equal(drainingState.after.enabled, false)
  assert.equal(drainingState.fork.enabled, false)
  assert.match(drainingState.now.reason, /收尾/)
})

test('只列出已启用、可用且权限有效的执行配置', () => {
  const {snapshot} = fixture()
  assert.deepEqual([...board.handoffCandidates(snapshot).map(profile => profile.id)], ['dsh'])
  assert.equal(board.profileState(snapshot, {id: 'codex', adapter: 'codex'}).enabled, false)
  assert.equal(board.profileState(snapshot, {id: 'off', adapter: 'off'}).enabled, false)
  assert.equal(board.profileState(snapshot, {id: 'missing', adapter: 'missing'}).enabled, false)
  assert.equal(board.profileState(snapshot, {id: 'bad', adapter: 'dsh', permissionMode: 'root'}).enabled, false)
})

test('立即接力提交精确参数，复用预览，并在成功后刷新和提示', async () => {
  const env = setup()
  await env.container.handoffReady
  const now = radio(env.container, 'now')
  now.checked = true
  emit(now, 'change')
  const note = textarea(env.container)
  note.value = '继续完成测试'
  emit(note, 'input')
  await env.dialogs[0].action()
  const call = handoffCalls(env)[0]
  const {requestId, ...params} = call.params
  assert.deepEqual(params, {
    id: 'T-1', fromRunId: 'R-1', profileId: 'dsh', mode: 'now',
    note: '继续完成测试', expectedRevision: 7
  })
  assert.match(requestId, /^handoff-/)
  assert.equal(env.refreshes, 1)
  assert.equal(env.notifications.length, 1)
  assert.match(env.notifications[0], /立即接力/)
  assert.equal(JSON.stringify(call.params).includes('sessionId'), false)
})

test('派生独立工单使用 fork 模式，并说明原工单与原会话不变', async () => {
  const env = setup()
  await env.container.handoffReady
  const fork = radio(env.container, 'fork')
  fork.checked = true
  emit(fork, 'change')
  assert.match(env.container.textContent, /创建一张独立工单/)
  await env.dialogs[0].action()
  assert.equal(handoffCalls(env)[0].params.mode, 'fork')
  assert.equal(handoffCalls(env)[0].params.profileId, 'dsh')
  assert.match(env.notifications[0], /派生独立工单/)
})

test('重复点击确认只提交一次，取消操作不派单', async () => {
  const env = setup()
  await env.container.handoffReady
  assert.equal(handoffCalls(env).length, 0)
  await Promise.all([env.dialogs[0].action(), env.dialogs[0].action()])
  assert.equal(handoffCalls(env).length, 1)
  assert.equal(env.refreshes, 1)
})

test('工单版本过期时拒绝提交，不调用交接接口', async () => {
  const env = setup()
  await env.container.handoffReady
  env.snapshot.tasks[0].revision = 8
  await assert.rejects(env.dialogs[0].action(), /任务版本已变化/)
  assert.equal(handoffCalls(env).length, 0)
})

test('提交失败后保留同一 requestId 供幂等重试', async () => {
  const env = setup({handoffError: '网络中断'})
  await env.container.handoffReady
  await assert.rejects(env.dialogs[0].action(), /网络中断/)
  const first = handoffCalls(env)[0]
  assert.equal(env.refreshes, 0)
  env.options.handoffError = null
  await env.dialogs[0].action()
  const second = handoffCalls(env)[1]
  assert.equal(second.params.requestId, first.params.requestId)
  assert.equal(env.refreshes, 1)
  assert.match(env.notifications[0], /本轮结束后接力/)
})

test('预览失败时显示错误并阻止提交', async () => {
  const env = setup({previewError: '核心离线'})
  await env.container.handoffReady
  assert.match(env.container.textContent, /读取交接包失败：核心离线/)
  await assert.rejects(env.dialogs[0].action(), /交接包/)
  assert.equal(handoffCalls(env).length, 0)
})

test('没有已启用配置时显示原因并拒绝提交', async () => {
  const env = setup({
    profiles: [{id: 'codex', name: 'Codex', adapter: 'codex'}],
    plugins: [{id: 'codex', enabled: false, available: true}]
  })
  await env.container.handoffReady
  assert.match(env.container.textContent, /没有已启用并可用的执行配置/)
  await assert.rejects(env.dialogs[0].action(), /没有已启用/)
  assert.equal(handoffCalls(env).length, 0)
})

test('修改备注后可只读刷新预览，不提交交接', async () => {
  const env = setup()
  await env.container.handoffReady
  const note = textarea(env.container)
  note.value = '补充说明'
  emit(note, 'input')
  const refresh = buttonByText(env.container, '更新预览')
  emit(refresh, 'click')
  await new Promise(resolve => setTimeout(resolve, 0))
  const previews = env.calls.filter(call => call.method === 'task.handoffPreview')
  assert.equal(previews.length, 2)
  assert.equal(previews[1].params.note, '补充说明')
  assert.equal(handoffCalls(env).length, 0)
})
