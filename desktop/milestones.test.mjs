import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMilestones } from '../src/milestones.ts'
import { viewCommand } from './bridge.mjs'
import vm from 'node:vm'

const source = await readFile(new URL('milestones.js', import.meta.url), 'utf8')

function load() {
  const window = {}
  vm.runInNewContext(source, {window})
  return window.boardMilestones
}

const milestones = load()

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
    this.title = ''
    this.type = ''
    this.disabled = false
    this.hidden = false
    this.open = false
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

  appendChild(node) {
    this.append(node)
    return node
  }

  replaceChildren(...nodes) {
    this.children = []
    this._text = ''
    this.append(...nodes)
  }

  remove() { this.parentNode?.removeChild(this) }

  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) this.children.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'type') this.type = String(value)
    if (name === 'open') this.open = true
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
      ...extra,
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

  showModal() {
    this.open = true
  }

  close() {
    this.open = false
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

  querySelectorAll(selector) {
    const selectors = String(selector).split(',').map(item => item.trim()).filter(Boolean)
    const result = []
    const visit = node => {
      for (const child of node.children || []) {
        if (child.nodeType !== 1) continue
        if (selectors.some(item => child.matches(item))) result.push(child)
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
    this.body = new FakeElement('body', this)
  }

  createElement(tag) {
    return new FakeElement(tag, this)
  }

  createTextNode(text) {
    return new FakeText(text)
  }
}

function makeModel() {
  const stages = Array.from({length: 9}, (_, index) => {
    const number = String(index + 1).padStart(2, '0')
    const status = index < 4 ? '已验收' : index < 8 ? '进行中' : '待验收'
    const taskId = index === 6 ? 'T-live-1' : 'T-missing-' + number
    const tasks = index === 6
      ? [
          {id: 'T-live-1', title: '运行中交接', status: 'done'},
          {id: 'T-old-1', title: '', status: ''},
        ]
      : [{id: taskId, title: '', status: ''}]
    return {
      id: 'M' + number,
      title: '里程碑 ' + number,
      status,
      evidence: '验收证据 ' + number,
      remaining: index < 4 ? '无' : '剩余事项 ' + number,
      taskIds: index === 6 ? ['T-live-1', 'T-old-1'] : [taskId],
      tasks,
    }
  })
  stages[5].tasks = [{id: 'T-done-6', title: '已完成的关联工单', status: 'done'}]
  stages[5].taskIds = ['T-done-6']
  return {
    path: 'docs/开发计划.md',
    ownership:{status:'managed'},
    stages,
    currentId: 'M07',
    counts: {total: 9, accepted: 4, inProgress: 4, pendingAcceptance: 1, notStarted: 0, remaining: 5},
    updatedAt: '2026-11-21T10:00:00.000Z',
  }
}

const liveTasks = [
  {id: 'T-live-1', title: '运行中交接', status: 'done'},
  {id: 'T-done-6', title: '已完成的关联工单', status: 'done'},
]

test('看板摘要紧凑显示已验收数、当前优先项和剩余数，展开后给出证据与下一步', () => {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  const opened = []
  const onOpen = id => opened.push(id)
  const view = milestones.renderSummary(container, makeModel(), onOpen)

  assert.ok(view)
  assert.match(container.textContent, /已验收 4\/9/)
  assert.match(container.textContent, /剩余 5/)
  assert.match(container.textContent, /当前优先 M07 · 里程碑 07/)
  assert.match(container.textContent, /验收证据 07/)
  assert.match(container.textContent, /下一步/)
  assert.match(container.textContent, /剩余事项 07/)

  const details = container.querySelector('details')
  assert.ok(details)
  assert.equal(details.open, false)
  details.open = true
  assert.equal(container.querySelectorAll('.milestone-stage').length, 9)

  container.querySelector('.milestones-open').click()
  assert.deepEqual(opened, [undefined])

  const live = container.querySelectorAll('.milestone-task').find(node => node.dataset.taskId === 'T-live-1')
  assert.equal(live.tagName, 'BUTTON')
  assert.match(live.textContent, /已完成/)
  live.click()
  assert.equal(opened.at(-1), 'T-live-1')

  const old = container.querySelectorAll('.milestone-task').find(node => node.dataset.taskId === 'T-old-1')
  assert.equal(old.tagName, 'SPAN')
  assert.match(old.textContent, /T-old-1/)
  assert.match(old.textContent, /当前任务库未找到/)

  // 计划写进行中时，即使关联工单已完成，徽标也不变成已验收。
  const pending = container.querySelectorAll('.milestone-stage').find(node => node.dataset.id === 'M06')
  assert.equal(pending.dataset.status, '进行中')
  assert.match(pending.textContent, /进行中/)

  const again = milestones.renderSummary(container, makeModel(), onOpen)
  assert.equal(again, view)
  assert.equal(container.querySelector('details'), details)
  assert.equal(details.open, true)
})

test('摘要和完整面板都只写 textContent，标题与证据中的标记不会变成元素', () => {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  const model = makeModel()
  model.stages[0].title = '<img src=x onerror="alert(1)">'
  model.stages[0].evidence = '<script>alert(2)</script>'
  milestones.renderSummary(container, model, () => {})

  assert.equal(container.querySelectorAll('img').length, 0)
  assert.equal(container.querySelectorAll('script').length, 0)
  assert.match(container.textContent, /<img src=x onerror="alert\(1\)">/)
  assert.match(container.textContent, /<script>alert\(2\)<\/script>/)
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
})

test('空计划显示空态，非法容器返回 null，重复渲染可重复', async () => {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  const view = milestones.renderSummary(container,{ownership:{status:'managed'},stages:[]},null)
  assert.ok(view)
  assert.match(container.textContent, /已验收 0\/0/)
  assert.match(container.textContent, /获准范围内暂无可展示的里程碑/)
  const copied = []
  const empty = milestones.openMilestones({document:doc,snapshot:{milestones:{ownership:{status:'absent'}}},openDialog(){},
    copyText:value=>copied.push(value)})
  assert.match(empty.root.textContent, /暂无里程碑计划/)
  await empty.root.querySelectorAll('button').find(button=>button.textContent==='一键复制里程碑 Markdown 模板').click()
  assert.equal(copied.length,1)
  assert.match(empty.root.textContent, /docs\/开发计划\.md/)
  empty.destroy()
  assert.equal(milestones.renderSummary(null, null), null)
  assert.equal(milestones.normaliseStatus('搁置'), '待开始')
  assert.equal(milestones.normaliseId('m7'), 'M07')
  assert.equal(milestones.taskStatusLabel('done'), '已完成')
})

test('正式状态只接受四种计划值，关联工单全部完成不会增加已验收数', () => {
  for (const status of milestones.statuses) {
    assert.equal(milestones.normaliseStatus(status), status)
    assert.equal(milestones.normaliseStatus(' ' + status + ' '), status)
    assert.equal(milestones.normaliseStatus('**' + status + '**'), status)
    assert.equal(milestones.normaliseStatus('`' + status + '`'), status)
  }
  assert.equal(milestones.normaliseStatus('已 验收'), '已验收')
  for (const value of ['已完成', '完成', '已通过', '验收通过', '实施中', '待复核',
    '未标记为已验收', '不是已验收', '已验收待复核']) {
    assert.equal(milestones.normaliseStatus(value), '待开始', value)
  }
  assert.equal(milestones.normaliseStage({id: 'M10', title: '返工', status: '未标记为已验收'}).status, '待开始')

  const base = makeModel()
  const allDone = base.stages.flatMap(stage =>
    stage.taskIds.map(id => ({id, title: '完成 ' + id, status: 'done'})))
  for (const stage of base.stages) {
    stage.tasks = stage.taskIds.map(id => ({id, title: '完成 ' + id, status: 'done'}))
  }
  const model = milestones.normaliseModel(base, allDone)
  assert.deepEqual({...model.counts}, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.equal(model.stages.find(stage => stage.id === 'M06').status, '进行中')
  assert.equal(model.stages.find(stage => stage.id === 'M09').status, '待验收')
  assert.ok(model.stages.every(stage => stage.tasks.every(task => task.status === 'done')))

  const doc = new FakeDocument()
  const container = doc.createElement('div')
  milestones.renderSummary(container, model, null)
  assert.match(container.textContent, /已验收 4\/9/)
  const m06 = container.querySelectorAll('.milestone-stage').find(node => node.dataset.id === 'M06')
  assert.equal(m06.dataset.status, '进行中')
  assert.match(m06.textContent, /已完成/)
})

test('完整里程碑面板通过 ctx.openDialog 打开，并可用 ctx.selectTask 定位真实工单', () => {
  const doc = new FakeDocument()
  const calls = []
  let selected = null
  const ctx = {
    document: doc,
    snapshot: {milestones: makeModel(), tasks: liveTasks},
    openDialog(title, nodes) { calls.push({title, nodes}) },
    selectTask(id) { selected = id },
  }
  const controller = milestones.openMilestones(ctx)

  assert.ok(controller)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].title, '里程碑进度')
  const root = calls[0].nodes[0]
  assert.equal(root.className, 'milestones-panel')
  assert.equal(root.querySelectorAll('.milestone-stage').length, 9)
  assert.match(root.textContent, /当前优先 M07 · 里程碑 07/)
  assert.match(root.textContent, /验收证据 06/)
  assert.match(root.textContent, /下一步/)
  assert.match(root.textContent, /里程碑状态来自开发计划；工单状态来自当前项目任务，两者分开显示。/)
  assert.match(root.textContent, /4\/9/)

  const live = root.querySelectorAll('.milestone-task').find(node => node.dataset.taskId === 'T-live-1')
  live.click()
  assert.equal(selected, 'T-live-1')
  const old = root.querySelectorAll('.milestone-task').find(node => node.dataset.taskId === 'T-old-1')
  assert.equal(old.tagName, 'SPAN')
  assert.match(old.textContent, /T-old-1/)

  controller.destroy()
  assert.equal(root.parentNode, null)
})

test('没有 ctx.openDialog 时创建独立对话框，关闭后清理 DOM 和当前实例', () => {
  const doc = new FakeDocument()
  const ctx = {document: doc, snapshot: {milestones: makeModel()}, selectTask() {}}
  const controller = milestones.openMilestones(ctx)
  assert.ok(controller)
  assert.equal(doc.body.children.length, 1)
  const dialog = doc.body.children[0]
  assert.equal(dialog.tagName, 'DIALOG')
  assert.equal(dialog.open, true)
  assert.match(dialog.textContent, /里程碑进度/)
  assert.match(dialog.textContent, /M09/)

  dialog.querySelector('.milestones-dialog-close').click()
  assert.equal(doc.body.children.length, 0)

  const emptyDoc = new FakeDocument()
  const empty = milestones.openMilestones({
    document: emptyDoc,
    snapshot: {milestones: {ownership:{status:'absent'}}},
  })
  assert.ok(empty)
  const emptyDialog = emptyDoc.body.children[0]
  assert.match(emptyDialog.textContent, /暂无里程碑计划/)
  empty.destroy()
})

test('ctx.snapshot 可以是取值函数，刷新后重新读取里程碑', () => {
  const doc = new FakeDocument()
  let model = makeModel()
  const ctx = {
    document: doc,
    get snapshot() { return {milestones: model} },
    openDialog() {},
  }
  const controller = milestones.openMilestones(ctx)
  assert.equal(controller.root.querySelectorAll('.milestone-stage').length, 9)
  model = {...makeModel(), stages: makeModel().stages.slice(0, 2)}
  controller.reload()
  assert.equal(controller.root.querySelectorAll('.milestone-stage').length, 2)
  assert.match(controller.root.textContent, /已验收 2\/2/)
  controller.destroy()
})

test('旧面板和摘要按版本展开，显示编号与 canonical 分离且保留计划、证据和真实状态', () => {
  const doc = new FakeDocument()
  const model = {ownership:{status:'managed'},currentId:'M12',groups:[
    {id:'v1',stageIds:['M01','M11'],counts:{accepted:1},verifiedCount:0,defaultCollapsed:true},
    {id:'v1.1',stageIds:['M12'],counts:{accepted:0},verifiedCount:1,defaultCollapsed:false},
  ],stages:[
    {id:'M01',title:'旧阶段',status:'已验收'},
    {id:'M11',title:'未完成',status:'进行中',versionGroup:'v1'},
    {id:'M12',title:'新阶段',status:'已验收',planStatus:'待验收',versionGroup:'v1.1',displayId:'M1',
      acceptance:{source:'evidence',result:'verified',commits:['b'.repeat(40)]}},
  ]}
  const panel = milestones.openMilestones({document:doc,snapshot:{milestones:model},openDialog(){}})
  const summary = doc.createElement('div')
  milestones.renderSummary(summary,model)
  for (const root of [panel.root,summary]) {
    const toggle = root.querySelector('[data-version="v1"]')
    assert.equal(toggle.getAttribute('aria-expanded'),'false')
    assert.match(toggle.textContent,/计划已验收 1\/2 · 证据已核验 0\/2/)
    assert.equal(root.querySelectorAll('.milestone-stage').length,1)
    assert.match(root.querySelector('[data-id="M12"]').textContent,/M1（M12）.*计划状态 · 待验收.*已核对关联工单与目标分支提交/s)
    assert.match(root.textContent,/当前优先 v1\.1 · M1（M12）/)
    toggle.click()
    assert.equal(root.querySelector('[data-id="M11"]').dataset.status,'进行中')
    assert.equal(root.querySelectorAll('.milestone-stage').length,3)
  }
  panel.refresh()
  assert.equal(panel.root.querySelectorAll('.milestone-stage').length,3)
  panel.destroy()
})

test('混合计划中未分组旧阶段的证据待核验，不改写旧弹窗和摘要的计划已验收总数', async t => {
  const root = await mkdtemp(join(tmpdir(),'ms-mixed-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  await mkdir(join(root,'docs'))
  const table = (start,end) => [
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|---|---|---|---|---|---|',
    ...Array.from({length:end-start+1},(_,i) => {
      const n = start+i
      return '| M' + String(n).padStart(2,'0') + ' | 阶段 | ' + (n<=10 ? '已验收' : '进行中') + ' | — | — | T-' + n + ' |'
    }),
  ].join('\n')
  await writeFile(join(root,'docs','开发计划.md'),
    ['## 里程碑进度','当前优先：M12',table(1,11),'### v1.1',table(12,16)].join('\n\n'))
  const records = Object.fromEntries(Array.from({length:9},(_,i) =>
    ['M0'+(i+1),{taskIds:['T-'+(i+1)],commits:['a'.repeat(40)]}]))
  const model = {...loadMilestones(root,[],{evidence:{version:1,targetBranch:'main',milestones:records}}),ownership:{status:'managed'}}
  assert.equal(model.groups.length,1)
  assert.equal(model.stages[0].versionGroup,undefined)
  assert.equal(model.stages[0].acceptance.result,'tasks-not-done')
  assert.equal(model.stages[0].status,'待验收')
  assert.equal(model.stages[0].planStatus,'已验收')
  assert.equal(model.counts.accepted,1)
  const doc = new FakeDocument()
  const panel = milestones.openMilestones({document:doc,snapshot:{milestones:model},openDialog(){}})
  const summary = doc.createElement('div')
  milestones.renderSummary(summary,model)
  for (const view of [panel.root,summary]) {
    assert.match(view.textContent,/计划已验收 10\/16 · 证据已核验 0\/16/)
    assert.match(view.querySelector('[data-id="M01"]').textContent,/计划状态 · 已验收.*关联工单尚待验收/s)
  }
  panel.destroy()
})

test('新项目可一键复制六列 Markdown 模板，实际解析为待开始阶段且不产生验收记录',async t=>{
  const {createMilestonesView} = await import('./views/milestones-view.js')
  const root = await mkdtemp(join(tmpdir(),'ms-guide-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const host = new FakeDocument().createElement('div')
  const copies = []
  const view = createMilestonesView({container:host,call:async method=>{
    assert.equal(method,'milestones.state')
    const model = loadMilestones(root)
    return {...model,ownership:{status:model.stages.length ? 'managed' : 'absent'}}
  },onCopyText:text=>copies.push(text)})
  await view.ready
  const button = () => host.querySelectorAll('button').find(node=>node.textContent==='一键复制里程碑 Markdown 模板')
  assert.match(host.textContent,/docs\/开发计划\.md.*## 里程碑进度.*六列/s)
  assert.equal(button().disabled,false)
  await button().click()
  assert.match(host.textContent,/模板已复制/)
  assert.equal(copies.length,1)
  assert.ok(copies[0].includes('| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'))
  assert.equal(loadMilestones(root).stages.length,0)
  await mkdir(join(root,'docs'))
  await writeFile(join(root,'docs','开发计划.md'),copies[0])
  const model = loadMilestones(root)
  assert.deepEqual(model.stages.map(row=>[row.id,row.status,row.taskIds]),[['M01','待开始',[]]])
  assert.equal(model.counts.accepted,0)
  await view.refresh()
  assert.equal(button(),undefined)
  view.destroy()
})

test('里程碑复制拒绝与不可用都不误报成功；读取失败不误导用户覆盖旧计划',async()=>{
  const {createMilestonesView} = await import('./views/milestones-view.js')
  for (const mode of ['missing','denied','offline']) {
    const host = new FakeDocument().createElement('div')
    const view = createMilestonesView({container:host,
      call:()=>{if(mode==='offline')throw Error('PRIVATE_FIXTURE');return {ownership:{status:'absent'},stages:[]}},
      onCopyText:mode==='missing' ? undefined : async()=>{throw Error('PRIVATE_FIXTURE')}})
    await view.ready
    const copy = host.querySelectorAll('button').find(node=>node.textContent.includes('复制里程碑'))
    if (mode==='missing') assert.equal(copy.disabled,true)
    if (mode==='offline') assert.equal(copy,undefined)
    if (mode==='denied') {
      await copy.click()
      assert.match(host.textContent,/复制失败/)
    }
    assert.doesNotMatch(host.textContent,/模板已复制|PRIVATE_FIXTURE/)
    view.destroy()
  }
})


test('旧摘要及弹窗：先检查归属，再读取正文；权限撤回需清空已展开的阶段', () => {
  const doc = new FakeDocument(), summary = doc.createElement('div')
  let state = makeModel()
  const panel = milestones.openMilestones({document:doc,snapshot:()=>({milestones:state}),openDialog(){}})
  for (const [status, expected] of [
    ['managed',/调度自建.*维护调度自建条目/], ['readonly_display',/只读展示.*不可改写原文/],
    ['copy_to_managed',/调度自管副本.*不改写外部原文/], ['managed_sections',/指定条目授权维护.*其他部分不可改写/],
    ['external_unapproved',/等待用途确认.*仅参考.*只读展示.*复制指定内容.*授权维护指定内容.*下一步/],
    ['recovery_required',/恢复隔离.*暂停维护和新建.*原件备份/], ['reference_only',/仅参考.*不自动解析展示.*不改写/],
    ['absent',/暂无里程碑计划.*主控可自动创建/], ['future',/归属未知.*已隐藏计划/],
  ]) {
    const allowed = ['managed','readonly_display','copy_to_managed','managed_sections'].includes(status)
    state = {...makeModel(),ownership:{status,message:'<img src=x>归属回执'}}
    if (!allowed) for (const key of ['stages','groups','currentId','path','updatedAt']) {
      Object.defineProperty(state,key,{get(){ throw Error('不得读取 '+key) }})
    }
    milestones.renderSummary(summary,state)
    panel.reload()
    for (const root of [summary,panel.root]) {
      assert.match(root.textContent,expected)
      assert.equal(root.querySelectorAll('img').length,0)
      assert.equal(root.querySelectorAll('.milestone-stage').length,allowed ? 9 : 0)
      if (!allowed) assert.doesNotMatch(root.textContent,/当前优先|已验收|证据已核验|无剩余事项|里程碑 07/)
      if (['external_unapproved','recovery_required'].includes(status)) assert.match(root.textContent,/<img src=x>归属回执/)
      if (status === 'recovery_required') assert.equal(root.querySelector('[role="alert"]').dataset.ownership,status)
    }
  }
  panel.destroy()
})

test('旧无分组表：清单自证、坏回执及纯计划均不着绿；canonical ID 和显示 ID 分离', () => {
  const doc = new FakeDocument(), host = doc.createElement('div')
  const model = {ownership:{status:'managed'},stages:[
    {id:'M16',displayId:'M4',title:'拒绝',status:'已验收',planStatus:'已验收',acceptance:{source:'evidence',result:'manifest-change',commits:['a'.repeat(40)]}},
    {id:'M01',status:'已验收',acceptance:{source:'evidence',result:'verified',commits:['not-a-sha']}},
    {id:'M02',status:'已验收',acceptance:{source:'plan'}},
  ]}
  const panel = milestones.openMilestones({document:doc,snapshot:{milestones:model},openDialog(){}})
  milestones.renderSummary(host,model)
  for (const root of [host,panel.root]) {
    assert.match(root.textContent,/计划已验收 2\/3 · 证据已核验 0\/3.*1 项计划状态未上报/)
    assert.equal(root.querySelectorAll('.accepted').length,0)
    assert.equal(root.querySelectorAll('[data-status="已验收"]').length,0)
    assert.match(root.querySelector('[data-id="M16"]').textContent,/M4（M16）.*计划状态 · 已验收.*修改了验收清单/)
    assert.match(root.querySelector('[data-id="M01"]').textContent,/计划状态 · 未知.*验收记录格式有误/)
    assert.doesNotMatch(root.textContent,/已核对关联工单与目标分支提交|无剩余事项/)
  }
  panel.destroy()
})


test('真实归属投影：未建计划与未授权同名六列表不会在新旧入口混淆',async t=>{
  const {createMilestonesView} = await import('./views/milestones-view.js')
  const root = await mkdtemp(join(tmpdir(),'ms-own-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await mkdir(join(root,'docs'))
  const read = () => loadMilestones(root,[],{enforceOwnership:true})
  const doc = new FakeDocument(), modern = doc.createElement('div'), summary = doc.createElement('div')
  const view = createMilestonesView({container:modern,call:read})
  const panel = milestones.openMilestones({document:doc,snapshot:()=>({milestones:read()}),openDialog(){}})
  try {
    for (const mode of ['absent','external_unapproved']) {
      if (mode === 'external_unapproved') await writeFile(join(root,'docs','开发计划.md'),[
        '## 里程碑进度','| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
        '|---|---|---|---|---|---|','| M16 | DO_NOT_DISPLAY | 已验收 | DO_NOT_DISPLAY | — | — |',
      ].join('\n'))
      const state = read()
      assert.equal(state.ownership.status,mode)
      await view.refresh()
      milestones.renderSummary(summary,state)
      panel.refresh()
      for (const surface of [modern,summary,panel.root]) {
        assert.ok(surface.querySelector('[data-ownership="'+mode+'"]'))
        assert.doesNotMatch(surface.textContent,/DO_NOT_DISPLAY|已验收 1|证据已核验 1/)
        if (mode==='external_unapproved') assert.match(surface.textContent,/发现已有开发计划，需要我如何使用？/)
      }
    }
  } finally {view.destroy();panel.destroy()}
})


test('正常摘要刷新同步打开的旧弹窗，保留折叠并立即移除被撤销的计划',()=>{
  const doc = new FakeDocument(), summary = doc.createElement('div')
  const original = {...makeModel(),groups:[{id:'v1',stageIds:['M01','M02'],defaultCollapsed:true}],
    ownership:{status:'managed'}}
  const parent = {project:{path:'fixture-p1'},milestones:original}
  let snapshot = parent
  const panel = milestones.openMilestones({document:doc,snapshot:()=>snapshot,openDialog(){}})
  const render = model => milestones.renderSummary(summary,model)
  render(original)
  const toggle = panel.root.querySelector('[data-version="v1"]')
  assert.equal(toggle.getAttribute('aria-expanded'),'false')
  toggle.click()
  render(original)
  assert.equal(panel.root.querySelector('[data-version="v1"]'),toggle)
  render({...original,updatedAt:'2026-12-20T00:00:00Z'})
  assert.equal(panel.root.querySelector('[data-version="v1"]').getAttribute('aria-expanded'),'true')
  render({ownership:{status:'readonly_display'}})
  assert.match(panel.root.textContent,/未收到获准范围的阶段数据/)
  assert.equal(panel.root.querySelectorAll('.milestone-stage').length,0)
  render({ownership:{status:'recovery_required',message:'核对原件后继续'}})
  assert.match(panel.root.textContent,/恢复隔离.*核对原件后继续/)
  assert.equal(panel.root.querySelectorAll('.milestone-stage').length,0)
  assert.doesNotMatch(panel.root.textContent,/里程碑 07|证据已核验|模板/)
  // The dialog's full snapshot getter still targets the old snapshot.
  panel.refresh()
  assert.match(panel.root.textContent,/恢复隔离/)
  snapshot = {project:{path:'fixture-p2'},milestones:original}
  render(original)
  assert.match(panel.root.textContent,/计划归属未知/)
  assert.equal(panel.root.querySelectorAll('.milestone-stage').length,0)
  panel.destroy()
})

test('旧弹窗仅显式 absent 提供六列模板，归属变化后不接受旧按钮或异步回执',async()=>{
  const doc = new FakeDocument(), summary = doc.createElement('div'), copies = []
  let settle
  const state = {project:{path:'fixture'},milestones:{ownership:{status:'absent'}}}
  const panel = milestones.openMilestones({document:doc,snapshot:state,openDialog(){},
    copyText:value=>{copies.push(value);return new Promise(resolve=>{settle=resolve})}})
  const button = panel.root.querySelector('.ao-btn--primary')
  const pending = button.click()
  assert.equal(copies.length,1)
  assert.match(copies[0],/## 里程碑进度.*编号.*里程碑.*状态.*验收证据.*剩余事项.*关联工单/s)
  milestones.renderSummary(summary,{ownership:{status:'external_unapproved'}})
  assert.equal(panel.root.querySelector('.ao-btn--primary'),null)
  settle()
  await pending
  await button.click()
  assert.equal(copies.length,1)
  assert.doesNotMatch(panel.root.textContent,/模板已复制/)
  panel.destroy()
})


test('正常经典快照刷新：部分归属投影不是空表，摘要及已打开弹窗不猜路径或进度',()=>{
  const doc = new FakeDocument(), summary = doc.createElement('div')
  const classic = milestones => viewCommand('snapshot',{project:{path:'fixture'},tasks:[],milestones})
  let snapshot = classic({...makeModel(),ownership:{status:'managed'}})
  let panel
  const open = () => {panel = milestones.openMilestones({document:doc,snapshot:()=>snapshot,openDialog(){}})}
  const render = () => milestones.renderSummary(summary,snapshot.milestones,open)
  render()
  summary.querySelector('.milestones-open').click()
  try {
    assert.equal(panel.root.querySelectorAll('.milestone-stage').length,9)
    for (const status of ['copy_to_managed','readonly_display']) {
      const ownership = {status}
      snapshot = classic({ownership,get path(){assert.fail('partial projection must not read a path')}})
      assert.deepEqual(snapshot.milestones,{ownership})
      render()
      for (const surface of [summary,panel.root]) {
        assert.ok(surface.querySelector('[data-ownership="'+status+'"]'))
        assert.match(surface.textContent,/未收到获准范围的阶段数据，不展示此前结果/)
        assert.doesNotMatch(surface.textContent,/0\/0|计划剩余|已验收|证据已核验|当前优先|docs\/开发计划\.md|里程碑 07|暂无可展示|模板/)
        assert.equal(surface.querySelectorAll('.milestone-stage').length,0)
      }
      snapshot = classic({ownership,stages:[],path:'docs/已知范围.md'})
      render()
      for (const surface of [summary,panel.root]) {
        assert.match(surface.textContent,/获准范围内暂无可展示的里程碑/)
        assert.match(surface.textContent,/计划已验收 0\/0 · 证据已核验 0\/0/)
        assert.doesNotMatch(surface.textContent,/未收到获准范围|模板/)
      }
      assert.match(panel.root.textContent,/docs\/已知范围\.md/)
    }
    snapshot = classic({ownership:{status:'absent'}})
    render()
    assert.match(panel.root.textContent,/暂无里程碑计划.*一键复制里程碑 Markdown 模板/)
    assert.doesNotMatch(panel.root.textContent,/未收到获准范围|0\/0/)
  } finally { panel.destroy() }
})

test('经典里程碑旧服务未给归属时摘要与已打开详情均清空计划正文',()=>{
  const doc = new FakeDocument(), summary = doc.createElement('div')
  const snapshot = {milestones:makeModel()}
  const panel = milestones.openMilestones({document:doc,snapshot,openDialog(){}})
  milestones.renderSummary(summary,snapshot.milestones)
  assert.ok(panel.root.querySelectorAll('.milestone-stage').length)
  const legacy = {...snapshot.milestones,path:'HIDDEN_FIXTURE_PATH',stages:[{id:'M88',title:'HIDDEN_FIXTURE_TITLE'}]}
  delete legacy.ownership
  snapshot.milestones = legacy
  milestones.renderSummary(summary,legacy)
  panel.refresh()
  for (const host of [summary,panel.root]) {
    assert.equal(host.querySelectorAll('.milestone-stage').length,0)
    assert.match(host.textContent,/已隐藏计划正文.*升级/)
    assert.doesNotMatch(host.textContent,/HIDDEN_FIXTURE|里程碑 07|0\/0|六列/)
  }
  panel.destroy()
})
