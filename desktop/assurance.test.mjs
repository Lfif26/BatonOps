import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('assurance.js', import.meta.url), 'utf8')
const revision = 'a'.repeat(40) + '/' + 'b'.repeat(40)

class FakeOption {
  constructor(text, value) {
    this.option = true
    this.text = text
    this.value = value
    this.disabled = false
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = tag
    this.children = []
    this.options = []
    this.textContent = ''
    this.className = ''
    this.value = ''
    this.type = ''
    this.placeholder = ''
    this.disabled = false
    this.onclick = null
    this.isConnected = true
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue
      this.children.push(node)
      if (this.tagName === 'select' && node.option === true) this.options.push(node)
    }
  }
  replaceChildren(...nodes) {
    this.children = []
    if (this.tagName === 'select') this.options = []
    this.append(...nodes)
  }
  closest() {
    return {open: true}
  }
}

function textOf(node) {
  return String(node.textContent ?? '') + (node.children || []).map(textOf).join('')
}

function walk(node, result = []) {
  result.push(node)
  for (const child of node.children || []) walk(child, result)
  return result
}

function findButton(root, text) {
  return walk(root).find((node) => node.tagName === 'button' && textOf(node) === text)
}

function findInput(root) {
  return walk(root).find((node) => node.tagName === 'input')
}

function loadApi() {
  const context = {
    document: {createElement: (tag) => new FakeNode(tag)},
    Option: FakeOption,
    crypto: {randomUUID: () => 'request-' + (++context.requestId)},
    requestId: 0
  }
  vm.runInNewContext(source, context)
  return context.boardAssurance
}

function fixture(options = {}) {
  const task = {id: 'T-source', title: '来源工单', revision: 7, status: 'review', kind: 'worker'}
  const child = options.child || null
  const state = {
    roles: [
      {id: 'review', enabled: true, profileId: 'p'},
      {id: 'git', enabled: true, profileId: 'p'}
    ],
    plan: options.plan ?? null,
    repairs: [],
    latest: options.latest ?? {},
    history: options.history ?? [],
    repairLimit: options.repairLimit ?? {
      count: 3, limit: 3, blocked: true, queued: false, passed: false,
      revision, runId: 'R-source'
    }
  }
  const calls = []
  const ctx = {
    snapshot: {
      tasks: [task, ...(child ? [child] : [])],
      profiles: [{id: 'p', name: '测试配置', model: 'fixture'}],
      modules: [],
      lastAcceptance: null
    },
    openDialog(title, nodes) {
      this.dialog = {title, nodes}
    },
    async call(method, params) {
      calls.push({method, params})
      if (method === 'assurance.state') return structuredClone(state)
      return {}
    },
    async refresh() {},
    notify(text) {
      this.notified.push(text)
    },
    selectTask(id) {
      this.selected = id
    },
    notified: [],
    dialog: null
  }
  return {task, child, ctx, calls, state}
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function open(api, item) {
  api.openAssurance(item.ctx, item.task)
  await flush()
  return item.ctx.dialog.nodes[0]
}

test('连续退回视图只在达到上限且当前版本没有排队或通过时要求确认', () => {
  const api = loadApi()
  const blocked = api.repairLimitView({repairLimit: {
    count: 3, limit: 3, blocked: true, queued: false, passed: false, revision, runId: 'R-source'
  }})
  assert.equal(blocked.needsConfirmation, true)
  assert.match(blocked.headline, /连续退回 3 \/ 3 次/)
  assert.match(blocked.guidance, /只对当前版本生效一次/)
  const queued = api.repairLimitView({repairLimit: {
    count: 3, limit: 3, blocked: true, queued: true, passed: false, revision
  }})
  assert.equal(queued.needsConfirmation, false)
  assert.match(queued.detail, /排队中的质量复核/)
  const passed = api.repairLimitView({repairLimit: {
    count: 3, limit: 3, blocked: true, queued: false, passed: true, revision
  }})
  assert.equal(passed.needsConfirmation, false)
  assert.match(passed.detail, /已通过质量复核/)
  assert.equal(api.repairLimitView({}), null)
})

test('达到上限点击质量验收先显示主动确认，确认请求绑定当前版本和请求 ID', async () => {
  const item = fixture()
  const root = await open(loadApi(), item)
  assert.match(textOf(root), /连续退回 3 \/ 3 次/)
  assert.match(textOf(root), /已达到项目上限/)
  findButton(root, '交给质量验收').onclick()
  assert.equal(item.calls.filter((call) => call.method === 'assurance.request').length, 0)
  assert.match(textOf(root), /确认只放行本次质量复核/)
  assert.match(textOf(root), /授权只绑定当前版本/)
  findInput(root).value = '桌面确认'
  findButton(root, '确认并继续本次复核').onclick()
  await flush()
  const call = item.calls.find((entry) => entry.method === 'assurance.request')
  assert.ok(call)
  assert.equal(call.params.mode, 'quality')
  assert.equal(call.params.expectedRevision, 7)
  assert.deepEqual({...call.params.repairOverride}, {acknowledged: true, revision, note: '桌面确认'})
  assert.match(call.params.requestId, /^request-/)
  assert.ok(item.ctx.notified.includes('已请求质量验收'))
})

test('未达上限和同版已排队时直接请求，不附加放行参数', async () => {
  for (const options of [
    {repairLimit: {count: 1, limit: 3, blocked: false, queued: false, passed: false, revision, runId: 'R-source'}},
    {repairLimit: {count: 3, limit: 3, blocked: true, queued: true, passed: false, revision, runId: 'R-source'}}
  ]) {
    const item = fixture(options)
    const root = await open(loadApi(), item)
    findButton(root, '交给质量验收').onclick()
    await flush()
    const call = item.calls.find((entry) => entry.method === 'assurance.request')
    assert.ok(call)
    assert.equal(call.params.repairOverride, undefined)
    assert.equal(textOf(root).includes('确认只放行本次质量复核'), false)
  }
})

test('达到上限重试质量角色同样要求确认，放行绑定被重试的源修订', async () => {
  const record = {
    id: 'RR-review', taskId: 'T-source', runId: 'R-source', childTaskId: 'T-review',
    childRunId: 'R-review', roleId: 'review', revision, decision: 'changes', status: 'changes',
    evidence: ['缺少边界测试'], lastError: ''
  }
  const child = {id: 'T-review', title: '质量验收', revision: 4, status: 'failed', kind: 'review'}
  const item = fixture({child, history: [record], latest: {review: record}})
  const root = await open(loadApi(), item)
  findButton(root, '重新运行这项验收').onclick()
  assert.equal(item.calls.filter((call) => call.method === 'assurance.retry').length, 0)
  assert.match(textOf(root), /确认在同一版本再复核一次/)
  findInput(root).value = '同版确认'
  findButton(root, '确认并继续本次复核').onclick()
  await flush()
  const call = item.calls.find((entry) => entry.method === 'assurance.retry')
  assert.ok(call)
  assert.equal(call.params.id, 'T-review')
  assert.equal(call.params.expectedRevision, 4)
  assert.deepEqual({...call.params.repairOverride}, {acknowledged: true, revision, note: '同版确认'})
})
