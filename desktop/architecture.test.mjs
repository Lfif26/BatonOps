import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { CUSTOM_TRIGGER_EVENTS, listModules, saveModule } from '../src/modules.ts'

const source = await readFile(new URL('architecture.js', import.meta.url), 'utf8')

function load() {
  const window = {}
  vm.runInNewContext(source, {window})
  return window.boardArchitecture
}

const architecture = load()
const plain = value => JSON.parse(JSON.stringify(value))

class FakeText {
  constructor(text) {
    this.nodeType = 3
    this.textContent = String(text)
    this.parentNode = null
  }
}

function dataProperty(name) {
  return name.startsWith('data-') ? name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()) : null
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
    this.dataset = {}
    this.listeners = new Map()
    this.className = ''
    this.id = ''
    this.value = ''
    this.checked = false
    this.disabled = false
    this.type = ''
    this.title = ''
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

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'type') this.type = String(value)
    if (name === 'disabled') this.disabled = true
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null
  }

  removeAttribute(name) {
    this.attributes.delete(String(name))
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || []
    list.push(handler)
    this.listeners.set(type, list)
  }

  dispatch(type, extra = {}) {
    const event = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() {},
      ...extra
    }
    let result
    for (const handler of this.listeners.get(type) || []) {
      const value = handler(event)
      if (value !== undefined) result = value
    }
    return result
  }

  click() {
    return this.dispatch('click')
  }

  focus(options) {
    this.ownerDocument.activeElement = this
    this.ownerDocument.focusHistory.push(this)
    this.focusedWith = options
  }

  matches(selector) {
    const value = String(selector).trim()
    if (value.startsWith('.')) return this.className.split(/\s+/).includes(value.slice(1))
    if (value.startsWith('#')) return this.id === value.slice(1)
    const attribute = value.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/)
    if (attribute) {
      const name = attribute[1]
      const expected = attribute[2]
      const property = dataProperty(name)
      const actual = (property && Object.prototype.hasOwnProperty.call(this.dataset, property))
        ? this.dataset[property]
        : this.attributes.get(name)
      return expected === undefined ? actual !== undefined : String(actual) === expected
    }
    return this.tagName === value.toUpperCase()
  }

  closest(selector) {
    let node = this
    while (node) {
      if (node.nodeType === 1 && node.matches(selector)) return node
      node = node.parentNode
    }
    return null
  }

  querySelectorAll(selector) {
    const result = []
    const visit = node => {
      for (const child of node.children || []) {
        if (child.nodeType !== 1) continue
        if (child.matches(selector)) result.push(child)
        visit(child)
      }
    }
    visit(this)
    return result
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null
  }
}

class FakeDocument {
  constructor() {
    this.activeElement = null
    this.focusHistory = []
  }

  createElement(tag) {
    return new FakeElement(tag, this)
  }

  createTextNode(text) {
    return new FakeText(text)
  }
}

function fakeStore() {
  let config
  return {
    get(key, fallback) { return key === 'modules' ? (config ?? fallback) : fallback },
    set(key, value) { if (key === 'modules') config = value },
    transaction(fn) { return fn() },
    profiles() { return [] },
    event() {}
  }
}

function makeSnapshot(modules) {
  return {
    project: {name: 'fixture', path: 'E:/fixture', defaultProfileId: 'codex', permissionMode: 'workspace-write', concurrency: 2, draining: false},
    profiles: [
      {id: 'codex', name: 'Codex 原生配置', adapter: 'codex'},
      {id: 'dsh', name: 'DSH 桌面账号', adapter: 'dsh'}
    ],
    plugins: [
      {id: 'codex', title: 'Codex 原生', enabled: true, available: true, message: '可用', capabilities: ['approval']},
      {id: 'dsh', title: 'DSH 桌面', enabled: true, available: false, message: '执行入口缺失', capabilities: []},
      {id: 'opencodex', title: 'OpenCodex', enabled: false, available: false, message: '已关闭', capabilities: []}
    ],
    runs: [
      {id: 'R-running', taskId: 'T-1', status: 'running', live: true, profile: {id: 'codex', name: 'Codex 原生配置', adapter: 'codex'},
        cwd: 'E:/fixture/.ao/worktrees/R-running', sessionId: 's1', startedAt: '2026-11-21T10:00:00.000Z'},
      {id: 'R-review', taskId: 'T-2', status: 'review', live: false, profile: {id: 'dsh', name: 'DSH 桌面账号', adapter: 'dsh'},
        cwd: 'E:/fixture/.ao/worktrees/R-review', sessionId: 's2', startedAt: '2026-11-21T09:00:00.000Z'},
      {id: 'R-waiting', taskId: 'T-3', status: 'waiting_user', live: true, profile: {id: 'codex', name: 'Codex 原生配置', adapter: 'codex'},
        cwd: 'E:/fixture/.ao/worktrees/R-waiting', sessionId: 's3', startedAt: '2026-11-21T10:10:00.000Z'}
    ],
    tasks: [
      {id: 'T-1', title: '实现模块注册'},
      {id: 'T-2', title: '依赖图收尾'},
      {id: 'T-3', title: '等待审批'}
    ],
    quota: {dsh: {balance: 12, currency: 'CNY', usedPercent: 35, remaining: 65, unit: '%', source: 'DSH 账本', at: '2026-11-21T09:00:00.000Z'}},
    usage: {codex: {amount: 0.12, currency: 'CNY', source: 'fixture', totalTokens: 1234, at: '2026-11-21T09:30:00.000Z'}},
    bridge: {
      health: 'ok',
      cost: {amount: 0.5, currency: 'CNY', source: 'bridge', sessionId: 's1'},
      balance: {amount: 88, currency: 'CNY', source: 'gateway'},
      observedAt: '2026-11-21T10:00:00.000Z'
    },
    modules
  }
}

test('架构模型把核心、适配器和活动 Worker 分层，任务只作为 Worker 的标题来源', () => {
  const modules = listModules(fakeStore())
  const model = architecture.buildArchitecture(makeSnapshot(modules))
  assert.deepEqual(model.core.map(service => service.id),
    ['core.store', 'core.schedule', 'core.dispatcher', 'core.adapter'])
  assert.ok(model.core.every(service => service.state === 'fixed' && service.enabled === true))

  const adapter = id => model.adapters.find(item => item.id === id)
  assert.equal(adapter('codex').state, 'running')
  assert.equal(adapter('codex').workers.length, 2)
  assert.equal(adapter('dsh').state, 'fault')
  assert.match(adapter('dsh').message, /执行入口缺失/)
  assert.equal(adapter('opencodex').state, 'disabled')
  assert.deepEqual(model.workers.map(worker => worker.id).sort(), ['R-running', 'R-waiting'])
  assert.ok(!model.workers.some(worker => worker.id === 'R-review'))
  assert.equal(model.workers.find(worker => worker.id === 'R-running').title, '实现模块注册')

  const docs = model.modules.find(module => module.id === 'docs')
  assert.equal(docs.state, 'disabled')
  assert.equal(docs.status, '已关闭')
  const gitModule = model.modules.find(module => module.id === 'git')
  assert.equal(gitModule.state, 'disabled')
  assert.equal(gitModule.status, '已关闭')
  const reviewModule = model.modules.find(module => module.id === 'review')
  assert.equal(reviewModule.state, 'unwired')
  assert.equal(reviewModule.status, '已启用 · 按触发运行')
  assert.ok(!model.modules.some(module => /运行成功|运行中/.test(module.status)))
  assert.ok(model.edges.every(edge => edge.fromKind !== 'task' && edge.toKind !== 'task'))
  assert.equal(model.edges.filter(edge => edge.kind === 'adapter').length, 3)
  assert.equal(model.edges.filter(edge => edge.kind === 'worker').length, 2)
  assert.equal(model.quota.entries.find(entry => entry.id === 'dsh').source, 'DSH 账本')
  assert.equal(model.stats.faults, 1)
  assert.match(model.notes.map(note => note.text).join(' '), /任务依赖图/)
})

test('模块状态在没有真实 runtime 时不冒充运行中，触发器文案和后端事件目录一致', () => {
  assert.deepEqual(Array.from(architecture.CUSTOM_TRIGGER_EVENTS, event => event.id),
    CUSTOM_TRIGGER_EVENTS.map(event => event.id))
  assert.equal(architecture.triggerMode({mode: 'auto'}), 'auto')
  assert.equal(architecture.triggerMode('milestone'), 'milestone')
  assert.equal(architecture.formatTrigger('milestone'), '里程碑（验收 / 阶段结束）')
  assert.equal(architecture.formatTrigger({mode: 'custom', events: ['task.review', 'task.accepted']}),
    '自定义 · 执行进入待验收、任务验收并合并')
  assert.equal(architecture.formatTrigger({mode: 'custom', events: []}), '自定义 · 尚未选择事件')
  assert.equal(architecture.moduleState({id: 'docs', enabled: true, state: 'running'}).status, '已启用 · 按触发运行')
  assert.equal(architecture.moduleState({id: 'docs', enabled: true, runtime: {status: 'running'}}).status, '运行中')
  assert.equal(architecture.moduleState({id: 'docs', enabled: false}).status, '已关闭')
})

test('普通脚本入口可打开架构、聚焦节点，并经 module.save 保存和读回设置', async () => {
  const doc = new FakeDocument()
  const store = fakeStore()
  let current = makeSnapshot(listModules(store))
  const calls = []
  const notices = []
  let refreshes = 0
  let dialog = null
  const ctx = {
    document: doc,
    get snapshot() { return current },
    openDialog(title, nodes) { dialog = {title, nodes} },
    async call(method, params) {
      calls.push({method, params})
      if (method === 'module.save') {
        const saved = saveModule(store, params, id => ['codex', 'dsh'].includes(id))
        current = {...current, modules: listModules(store)}
        return saved
      }
      if (method === 'snapshot') return current
      throw new Error('未知调用 ' + method)
    },
    async refresh() { refreshes += 1; return current },
    notify(message) { notices.push(message) }
  }

  const container = architecture.openArchitecture(ctx)
  assert.ok(container)
  assert.equal(dialog.title, '项目架构')
  assert.equal(dialog.nodes[0], container)
  assert.equal(doc.activeElement?.dataset.kind, 'core')
  const nodes = container.querySelectorAll('.arch-node')
  assert.ok(nodes.length > 0)
  assert.ok(nodes.every(node => node.tagName === 'BUTTON' && node.type === 'button' && node.disabled === false))
  assert.doesNotMatch(container.textContent, /运行成功/)

  const docsNode = nodes.find(node => node.dataset.nodeId === 'docs')
  assert.ok(docsNode)
  assert.match(docsNode.textContent, /文档 Agent/)
  assert.match(docsNode.textContent, /已关闭/)
  docsNode.click()

  let detail = container.querySelector('.arch-detail')
  assert.match(detail.textContent, /文档 Agent/)
  assert.match(detail.textContent, /角色提示词/)
  const enabled = detail.querySelector('[data-arch-control="enabled"]')
  assert.equal(enabled.checked, false)
  enabled.checked = true
  enabled.dispatch('change')
  const trigger = detail.querySelector('[data-arch-control="trigger"]')
  assert.equal(trigger.value, 'milestone')
  trigger.value = 'custom'
  trigger.dispatch('change')

  detail = container.querySelector('.arch-detail')
  const event = detail.querySelector('[data-arch-event="task.accepted"]')
  assert.ok(event)
  event.checked = true
  event.dispatch('change')
  const prompt = detail.querySelector('[data-arch-control="prompt"]')
  prompt.value = '架构视图里保存的角色提示'
  prompt.dispatch('input')
  const profile = detail.querySelector('[data-arch-control="profile"]')
  profile.value = 'dsh'
  profile.dispatch('change')
  const save = detail.querySelector('[data-arch-control="save"]')
  assert.ok(save)
  await save.dispatch('click')

  const savedCall = calls.find(call => call.method === 'module.save')
  assert.ok(savedCall)
  assert.deepEqual(plain(savedCall.params), {
    id: 'docs',
    expectedRevision: 1,
    enabled: true,
    profileId: 'dsh',
    prompt: '架构视图里保存的角色提示',
    trigger: {mode: 'custom', events: ['task.accepted']}
  })
  assert.ok(refreshes >= 1)
  assert.ok(calls.some(call => call.method === 'snapshot'))
  assert.match(notices.join(' '), /模块设置已保存/)
  const docs = current.modules.find(module => module.id === 'docs')
  assert.equal(docs.revision, 2)
  assert.equal(docs.enabled, true)
  assert.equal(docs.profileId, 'dsh')
  assert.deepEqual(docs.trigger, {mode: 'custom', events: ['task.accepted']})

  const redrawn = container.querySelectorAll('.arch-node').find(node => node.dataset.nodeId === 'docs')
  assert.match(redrawn.textContent, /按触发运行/)
  assert.match(redrawn.textContent, /修订 2/)
  assert.ok(container.querySelectorAll('.arch-badge').every(badge => !badge.textContent.includes('运行成功')))
})

test('核心不能从架构详情编辑，适配器和 Worker 只显示真实快照字段', () => {
  const doc = new FakeDocument()
  const modules = listModules(fakeStore())
  const container = architecture.openArchitecture({
    document: doc,
    snapshot: makeSnapshot(modules),
    openDialog() {},
    async call() {}, async refresh() {}
  })
  const core = container.querySelectorAll('.arch-node').find(node => node.dataset.nodeId === 'core.store')
  core.click()
  let detail = container.querySelector('.arch-detail')
  assert.match(detail.textContent, /不可关闭/)
  assert.equal(detail.querySelector('[data-arch-control="save"]'), null)

  const adapter = container.querySelectorAll('.arch-node').find(node => node.dataset.nodeId === 'dsh')
  adapter.click()
  detail = container.querySelector('.arch-detail')
  assert.match(detail.textContent, /执行入口缺失/)
  assert.match(detail.textContent, /插件与费用/)
  assert.equal(detail.querySelector('[data-arch-control="save"]'), null)

  const worker = container.querySelectorAll('.arch-node').find(node => node.dataset.nodeId === 'R-running')
  worker.click()
  detail = container.querySelector('.arch-detail')
  assert.match(detail.textContent, /实现模块注册/)
  assert.match(detail.textContent, /R-running/)
  assert.equal(detail.querySelector('[data-arch-control="save"]'), null)
})
