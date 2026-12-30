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
      if (method === 'snapshot.summary') return {project:{policy:calls.at(-2).params}}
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

test('交付策略不把旧 autoMerge 当成手工限制，也不通过旧桥覆盖新设置', async () => {
  for (const [policy, label, legacy] of [
    [{autoMerge:true},'关闭旧选项不会阻止其他验收路径写入',true],
    [{manualAcceptance:true,autoMerge:true},'项目要求手工验收',false],
    [{manualAcceptance:false,autoMerge:false},'项目默认自动合入本地目标',false],
    [{autoMerge:undefined},'交付方式未知',false]
  ]) {
    const {api,ctx,calls} = fixture(policy)
    api.openPolicy(ctx)
    assert.ok(ctx.dialog.fields.some(row => textOf(row).includes(label)))
    const box=ctx.dialog.fields.find(row=>textOf(row).includes('登记复核通过后按条件自动合入'))
    assert.equal(!!box,legacy)
    if (legacy) {const input=walk(box).find(n=>n.tagName==='input'); assert.equal(input.checked,true);input.checked=false}
    await ctx.dialog.action()
    assert.equal(Object.hasOwn(calls[0].params,'manualAcceptance'),false)
    assert.equal(Object.hasOwn(calls[0].params,'autoMerge'),legacy)
    if (legacy) assert.equal(calls[0].params.autoMerge,false)
  }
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
test('严格主控绑定仅在服务支持且用户更改后发送',async () => {
  for (const value of [undefined,false,true]) {
    const {api,ctx,calls} = fixture({strictSupervisorBinding:value})
    api.openPolicy(ctx)
    const input = inputAfter(ctx.dialog.fields,'严格主控绑定')
    assert.equal(input.disabled,value === undefined)
    assert.equal(input.checked,value === true)
    await ctx.dialog.action()
    assert.ok(!Object.hasOwn(calls[0].params,'strictSupervisorBinding'))
    input.checked = !value
    await ctx.dialog.action()
    assert.equal(calls[1].params.strictSupervisorBinding,value === undefined ? undefined : !value)
  }
})

test('IPC 未透传严格绑定时不能误报成功',async () => {
  const {api,ctx} = fixture({strictSupervisorBinding:false})
  ctx.call = async () => ctx.snapshot
  api.openPolicy(ctx)
  inputAfter(ctx.dialog.fields,'严格主控绑定').checked = true
  await assert.rejects(ctx.dialog.action(),/严格主控绑定未生效/)
})

test('严格主控绑定经真实 IPC 白名单校验、保存并回读核实',async () => {
  const {checkedCommand} = await import('./bridge.mjs')
  const {api,ctx} = fixture({strictSupervisorBinding:false})
  let persisted = false
  const sent = []
  ctx.call = async (method,params) => {
    const checked = checkedCommand(method,structuredClone(params))
    sent.push({method,params:checked})
    if (method === 'policy.save') {
      if (Object.hasOwn(checked,'strictSupervisorBinding')) persisted = checked.strictSupervisorBinding
      return true
    }
    if (method === 'snapshot.summary') return {project:{policy:{strictSupervisorBinding:persisted}}}
    throw Error('意外调用 '+method)
  }
  api.openPolicy(ctx)
  await ctx.dialog.action()
  assert.equal(Object.hasOwn(sent[0].params,'strictSupervisorBinding'),false)
  assert.equal(sent.length,1)

  inputAfter(ctx.dialog.fields,'严格主控绑定').checked = true
  await ctx.dialog.action()
  assert.equal(sent[1].method,'policy.save')
  assert.equal(sent[1].params.strictSupervisorBinding,true)
  assert.equal(sent[1].params.expectedRevision,3)
  assert.equal(sent[2].method,'snapshot.summary')
  assert.equal(persisted,true)
})
