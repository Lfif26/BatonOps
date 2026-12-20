import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('runtime-controls.js', import.meta.url), 'utf8')

class FakeNode {
  constructor(tag) {
    this.tagName = tag
    this.children = []
    this.textContent = ''
    this.className = ''
    this.value = ''
    this.type = ''
    this.checked = false
    this.disabled = false
    this.onclick = null
    this.min = ''
    this.max = ''
    this.step = ''
    this.required = false
  }
  append(...nodes) {
    this.children.push(...nodes)
  }
  setAttribute() {}
  get valueAsNumber() {
    return Number(this.value)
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

function inputAfter(fields, label) {
  const container = fields.find((field) => textOf(field).includes(label))
  return walk(container).find((node) => node.tagName === 'input')
}

function selectAfter(fields, label) {
  const container = fields.find((field) => textOf(field).includes(label))
  return walk(container).find((node) => node.tagName === 'select')
}

function fixture(policy) {
  const window = {open: false, close() { this.open = false }}
  const context = {
    document: {createElement: (tag) => new FakeNode(tag), getElementById: () => window},
    globalThis: null
  }
  context.globalThis = context
  vm.runInNewContext(source, context)
  const calls = []
  const ctx = {
    snapshot: {
      project: {
        policy: {
          revision: 3,
          autoDispatch: true,
          autoRetry: false,
          autoMerge: false,
          monitorQuota: true,
          lowQuotaPercent: 10,
          quotaIntervalMs: 60000,
          drainTimeoutMs: 900000,
          harnessLimits: {},
          ...policy
        }
      },
      plugins: [{id: 'codex', title: 'Codex'}]
    },
    openDialog(title, fields, submit, action) {
      this.dialog = {title, fields, submit, action}
      window.open = true
    },
    async call(method, params) {
      calls.push({method, params})
      return params
    }
  }
  return {api: context.boardRuntime, ctx, calls, window}
}

test('运行策略表单可保存连续退回上限，旧策略缺省显示三次', () => {
  const {api, ctx, calls} = fixture({})
  api.openPolicy(ctx)
  const field = inputAfter(ctx.dialog.fields, '连续退回上限')
  assert.ok(field)
  assert.equal(field.value, 3)
  field.value = '5'
  return ctx.dialog.action().then(() => {
    const call = calls.find((item) => item.method === 'policy.save')
    assert.ok(call)
    assert.equal(call.params.maxRepairRounds, 5)
    assert.equal(call.params.expectedRevision, 3)
    assert.deepEqual({...call.params.harnessLimits}, {codex: 8})
  })
})

test('运行策略表单保留项目已设置的连续退回上限', () => {
  const {api, ctx} = fixture({maxRepairRounds: 7})
  api.openPolicy(ctx)
  assert.equal(inputAfter(ctx.dialog.fields, '连续退回上限').value, 7)
})

test('运行策略可开关自动质量审查，旧项目默认关闭', () => {
  const {api, ctx, calls} = fixture({})
  api.openPolicy(ctx)
  const field = inputAfter(ctx.dialog.fields, '自动送质量审查')
  assert.ok(field)
  assert.equal(field.checked, false)
  field.checked = true
  return ctx.dialog.action().then(() => {
    const call = calls.find((item) => item.method === 'policy.save')
    assert.ok(call)
    assert.equal(call.params.autoQualityReview, true)
  })
})

test('运行策略可保存项目 Git 隔离策略，旧策略默认独立工作树', () => {
  const {api, ctx, calls} = fixture({})
  api.openPolicy(ctx)
  const field = selectAfter(ctx.dialog.fields, 'Git 隔离策略')
  assert.ok(field)
  assert.equal(field.value, 'worktree')
  field.value = 'shared-readonly'
  return ctx.dialog.action().then(() => {
    const call = calls.find((item) => item.method === 'policy.save')
    assert.ok(call)
    assert.equal(call.params.isolation, 'shared-readonly')
  })
})

test('运行策略保留项目已保存的共享只读策略', () => {
  const {api, ctx} = fixture({isolation: 'shared-readonly'})
  api.openPolicy(ctx)
  assert.equal(selectAfter(ctx.dialog.fields, 'Git 隔离策略').value, 'shared-readonly')
})

test('额度窗口收到过期暂停回执时刷新并保留窗口', async () => {
  const {api, ctx, window} = fixture({})
  const task = {id: 'T', title: '额度受限工单', revision: 3, status: 'blocked'}
  const current = {...task, revision: 4}
  const calls = []
  const notices = []
  ctx.snapshot.events = []
  ctx.snapshot.tasks = [task]
  ctx.call = async (method, params) => {
    calls.push([method, {...params}])
    return {outcome: 'stale', stale: true}
  }
  ctx.refresh = async () => {
    calls.push(['snapshot'])
    ctx.snapshot.tasks = [current]
  }
  ctx.notify = message => notices.push(message)

  api.openQuota(ctx, task, {id: 'R', profile: {id: 'p'}}, () => {})
  await ctx.dialog.fields.find(node => node.textContent === '暂停等待额度恢复').onclick()

  assert.deepEqual(calls, [['task.pause', {id: 'T', expectedRevision: 3, expectedRunId: 'R'}], ['snapshot']])
  assert.equal(ctx.snapshot.tasks[0].status, 'blocked')
  assert.equal(window.open, true)
  assert.equal(notices.includes('工单已暂停'), false)
  assert.match(ctx.dialog.fields.filter(node => !node.hidden).map(textOf).join(''), /未执行.*工单已变化/)
})
