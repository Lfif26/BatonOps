import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Core} from '../../src/core.ts'
import {Registry} from '../../src/registry.ts'
import {git} from '../../src/git.ts'
import {initializePublication} from '../../src/repository-verification.ts'
import {MAX_STDERR_LINE_CHARS, StderrRedactor} from '../../plugins/acp/protocol.ts'
import {setTimeout as delay} from 'node:timers/promises'
import {buildSnapshotSummary,buildSnapshotDelta,selectTaskDetail,snapshotCursor} from '../../src/snapshot-summary.ts'
import acpAdapter from '../../plugins/acp/adapter.ts'
import {viewCommand} from '../bridge.mjs'
import {verifyPending} from '../intervention-main.mjs'
import {createApprovalInboxView} from './approval-inbox-view.js'
import {createTaskDetailDrawer,textValue} from './task-detail-drawer.js'
import {createWatchdogView} from './watchdog-view.js'

const flush = async () => {for (let i=0;i<100;i++) await Promise.resolve()}

class El {
  constructor(doc,tag) {
    this.ownerDocument = doc
    this.tagName = tag
    this.children = []
    this.attributes = new Map()
    this.handlers = new Map()
    this.dataset = {}
    this.hidden = false
    this.disabled = false
    this.open = false
    this.own = ''
  }
  showModal() {this.open = true}
  close() {this.open = false;this.handlers.get('close')?.({preventDefault(){},stopPropagation(){}})}
  get lastElementChild() {return this.children.filter(c => c instanceof El).at(-1)}
  get textContent() {return this.own+this.children.map(c => typeof c === 'string' ? c : c.textContent).join('')}
  set textContent(v) {this.replaceChildren();this.own = String(v)}
  append(...args) {for (const v of args) {
    if (v instanceof El) {v.remove();v.parent = this}
    this.children.push(v instanceof El ? v : String(v))
  }}
  replaceChildren(...args) {for (const v of this.children) if (v instanceof El) v.parent = null
    this.children = [];this.own = '';this.append(...args)}
  remove() {if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);this.parent = null}
  setAttribute(k,v) {assert.notEqual(k,'style');this.attributes.set(k,String(v))}
  getAttribute(k) {return this.attributes.get(k)}
  get innerHTML() {assert.fail('Unexpected HTML parser use')}
  set innerHTML(_) {assert.fail('Unexpected HTML parser use')}
  get outerHTML() {assert.fail('Unexpected HTML parser use')}
  get style() {assert.fail('Unexpected style access')}
  addEventListener(type,fn) {this.handlers.set(type,fn)}
  async fire(type,options = {}) {
    if (type === 'click' && this.disabled) return
    await this.handlers.get(type)?.({preventDefault(){},stopPropagation(){},...options})
    await flush()
  }
  focus() {this.ownerDocument.activeElement = this}
}
function mount() {
  const doc = {createElement:tag => new El(doc,tag)}
  return new El(doc,'div')
}
function find(root,select,visible = true) {
  if (!(root instanceof El) || visible && root.hidden) return []
  return [...(select(root) ? [root] : []),...root.children.flatMap(child => find(child,select,visible))]
}
function one(root,select) {
  const result = find(root,select)
  assert.equal(result.length,1,'Expected one rendered match')
  return result[0]
}
const button = (root,label) => one(root,x => x.tagName === 'button' && x.textContent === label)
const hasClass = (x,cls) => x.className?.split(' ').includes(cls)
const submits = root => find(root,x => x.tagName === 'button' && /^(确认(允许一次|拒绝|取消|发送回答)|允许一次|拒绝|发送回答)$/.test(x.textContent))
const date = '2026-12-06T01:00:00Z'
const event = (seq,type,data = {},identity = {}) =>
  ({seq,type,taskId:'T-a',runId:'R-a',at:date,message:'事件-'+type,data,...identity})
const request = (fields = {}) => ({requestId:'Q-a',kind:'unknown',question:'颜色或流程？',requestedAt:date,...fields})
const activities = () => [event(31,'activity'),event(32,'activity')]

function inboxFixture({req = request(), events = [], projectMode = 'workspace-write', profileMode = 'workspace-write',
  detailPageLimit = 2, runFields = {}} = {}) {
  const container = mount(), calls = [], sent = [], picks = []
  const task = {id:'T-a',title:'工单 A <script>',status:'running',revision:7}
  const state = {projectMode, req, events, runFields, detailPageLimit, removed:false, detailHook:null}
  const source = () => ({epoch:'project-a',project:{id:'p',path:'C:\\SyntheticOnly',permissionMode:state.projectMode},
    tasks:[task],runs:[{id:'R-a',taskId:'T-a',live:true,status:'waiting_user',sessionId:'S-a',
      nativeTurnId:'turn-a',cwd:'C:\\SyntheticOnly\\worker',profile:{id:'P-a',name:'Worker',permissionMode:profileMode},
      ...state.runFields,pendingRequests:state.removed ? [] : [state.req]}],
    events:state.events,highWaterSeq:Math.max(0,...state.events.map(x => x.seq))})
  const detailOf = (params) => selectTaskDetail(source(),params.id,{...params,limit:state.detailPageLimit})
  const view = createApprovalInboxView({container,onSelectTask:id => picks.push(id),
    call(method,params) {
      calls.push([method,params])
      if (method === 'snapshot.summary') {
        const summary = buildSnapshotSummary(source(),{recentEventLimit:params.recentEventLimit ?? 0})
        return {...summary,cursor:snapshotCursor(summary)}
      }
      if (method === 'snapshot.delta') {
        const next = buildSnapshotDelta(source(),params.cursor,{recentEventLimit:0})
        return {...next,nextCursor:snapshotCursor(buildSnapshotSummary(source(),{recentEventLimit:0}))}
      }
      if (method === 'snapshot.taskDetail') return state.detailHook?.(params,detailOf) ?? detailOf(params)
      assert.fail('Unexpected RPC '+method)
    },
    onAction(method,params) {sent.push([method,params]);return {applied:true}}
  })
  return {container,view,calls,sent,picks,state}
}
async function readTerminal(f) {
  await f.view.refresh()
  const show = find(f.container,x => x.tagName === 'button' && x.textContent === '查看终态只读历史')
  if (show.length) await show[0].fire('click')
}
async function stageAnswer(f) {
  const input = one(f.container,x => x.tagName === 'textarea')
  input.value = '蓝色'
  await input.fire('input')
  await button(f.container,'发送回答').fire('click')
  return button(f.container,'确认发送回答')
}

for (const terminal of ['user.answered','request.expired','request.cancelled','request.resolved']) {
  for (const field of ['requestId','resolvedRequestId']) {
    test(terminal+' via '+field+': older-page read-only, and stale confirmation does not send',async () => {
      const origin = event(20,'user_input',{requestId:'Q-a',nativeTurnId:'turn-a'})
      const done = event(28,terminal,{[field]:'Q-a'})
      const f = inboxFixture({events:[origin,...activities()]})
      await f.view.refresh()
      const confirm = await stageAnswer(f)
      assert.equal(f.sent.length,0)
      f.state.events = [origin,done,...activities()]
      await confirm.fire('click')
      assert.equal(f.sent.length,0)
      assert.ok(f.calls.some(([method,params]) => method === 'snapshot.taskDetail' && params.beforeSeq === 31))
      assert.equal(submits(f.container).length,0)
      const clean = inboxFixture({events:[origin,done,...activities()]})
      await readTerminal(clean)
      assert.equal(submits(clean.container).length,0)
      assert.match(clean.container.textContent,/不可再发送/)
      assert.equal(clean.sent.length,0)
    })
  }
}
test('only exact task, Run, request and non-earlier sequence invalidate; do not guess from choices',async () => {
  const f = inboxFixture({req:request({options:['accept','decline']}),
    events:[event(18,'request.expired',{requestId:'Q-a'}),
      event(20,'user_input',{requestId:'Q-a'}),event(22,'request.resolved',{requestId:'Q-b'}),
      event(23,'request.cancelled',{requestId:'Q-a'},{runId:'R-b'}),
      event(24,'user.answered',{requestId:'Q-a'},{taskId:'T-b'}),...activities()]})
  await f.view.refresh()
  assert.equal(find(f.container,x => x.tagName === 'button' && x.textContent === '允许一次').length,0)
  const choice = one(f.container,x => x.tagName === 'input' && x.value === 'accept')
  choice.checked = true
  await choice.fire('change')
  await button(f.container,'发送回答').fire('click')
  assert.equal(f.sent.length,0)
  const root = one(f.container,x => hasClass(x,'gov-inbox-watchdog'))
  await root.fire('keydown',{key:'Escape'})
  assert.equal(find(f.container,x => hasClass(x,'gov-confirm-bar')).length,0)
  choice.checked = false
  const current = one(f.container,x => x.tagName === 'input' && x.value === 'decline')
  current.checked = true
  await current.fire('change')
  await button(f.container,'发送回答').fire('click')
  await button(f.container,'确认发送回答').fire('click')
  assert.deepEqual(f.sent,[['run.answer',{id:'R-a',requestId:'Q-a',value:'decline'}]])
})
test('same-seq terminal wins at a tied origin and explicit expiry remains terminal',async () => {
  const sameSeq = inboxFixture({events:[event(20,'user_input',{requestId:'Q-a'}),...activities()],
    req:request({originSeq:20})})
  sameSeq.state.events = [event(20,'request.resolved',{requestId:'Q-a'}),...activities()]
  await readTerminal(sameSeq)
  assert.equal(submits(sameSeq.container).length,0)
  assert.match(sameSeq.container.textContent,/不可再发送/)
  const expired = inboxFixture({req:request({kind:'approval',expired:true,decisions:['accept','decline']})})
  await readTerminal(expired)
  assert.equal(submits(expired.container).length,0)
  assert.match(expired.container.textContent,/已过期/)
})
test('read-only project and profile both disable allow-once, reject stays manually confirmable',async () => {
  const req = request({kind:'approval',decisions:['accept','decline'],request:{tool:'shell',command:'echo test',
    path:'synthetic-only',reason:'需要人工核对'}})
  for (const config of [{projectMode:'read-only'},{profileMode:'read-only'}]) {
    const f = inboxFixture({...config,req})
    await f.view.refresh()
    assert.equal(button(f.container,'允许一次').disabled,true)
    assert.match(f.container.textContent,/只读权限上限/)
    await button(f.container,'允许一次').fire('click')
    assert.equal(find(f.container,x => hasClass(x,'gov-confirm-bar')).length,0)
    await button(f.container,'拒绝').fire('click')
    assert.equal(f.sent.length,0)
    await button(f.container,'确认拒绝').fire('click')
    assert.deepEqual(f.sent,[['run.answer',{id:'R-a',requestId:'Q-a',value:'decline'}]])
  }
})
test('allow-once requires second click and rejects revision, permission or native turn drift',async () => {
  const req = request({kind:'approval',decisions:['allowed-once','rejected'],question:'审批摘要',
    request:{tool:'shell',command:'echo checked'}})
  for (const mutate of [state => {state.req = {...req,request:{tool:'shell',command:'changed'}}},
    state => {state.projectMode = 'read-only'},state => {state.runFields = {nativeTurnId:'turn-b'}}]) {
    const stale = inboxFixture({req})
    await stale.view.refresh()
    await button(stale.container,'允许一次').fire('click')
    assert.equal(stale.sent.length,0)
    mutate(stale.state)
    await button(stale.container,'确认允许一次').fire('click')
    assert.equal(stale.sent.length,0)
  }
  const f = inboxFixture({req})
  await f.view.refresh()
  await button(f.container,'允许一次').fire('click')
  assert.equal(f.sent.length,0)
  await button(f.container,'确认允许一次').fire('click')
  assert.deepEqual(f.sent,[['run.answer',{id:'R-a',requestId:'Q-a',value:'allowed-once'}]])
})

test('summary/delta keep authoritative pending rows, support filters and restore arrow-key focus',async () => {
  const container = mount(), task = {id:'T-a',title:'测试工单',status:'running'}
  const run = {id:'R-a',taskId:task.id,live:true,status:'waiting_user',profile:{permissionMode:'workspace-write'}}
  let requests = [request({kind:'approval',decisions:['accept','decline']}),request({requestId:'Q-b',kind:'user_input',question:'其他问题'})]
  let events = [event(1,'approval',{requestId:'Q-a'}),event(2,'user_input',{requestId:'Q-b'})]
  const data = () => ({epoch:'scope',project:{permissionMode:'workspace-write'},tasks:[task],runs:[{...run,pendingRequests:requests}],
    events,highWaterSeq:events.at(-1).seq})
  const methods = []
  const view = createApprovalInboxView({container,call(method,params) {
    methods.push(method)
    const summary = buildSnapshotSummary(data(),{})
    if (method === 'snapshot.summary') return {...summary,cursor:snapshotCursor(summary)}
    if (method === 'snapshot.delta') return {...buildSnapshotDelta(data(),params.cursor),nextCursor:snapshotCursor(summary)}
    if (method === 'snapshot.taskDetail') return selectTaskDetail(data(),params.id,params)
    assert.fail('unexpected '+method)
  }})
  await view.refresh()
  const list = one(container,x => x.getAttribute('role') === 'listbox')
  await list.fire('keydown',{key:'ArrowDown'})
  assert.match(container.ownerDocument.activeElement.textContent,/其他问题/)
  const tabs = key => one(container,x => x.dataset.inboxFilter === key)
  await tabs('approval').fire('click')
  assert.equal(find(container,x => x.getAttribute('role') === 'option').length,1)
  assert.equal(find(container,x => x.getAttribute('role') === 'option')[0].dataset.kind,'approval')
  requests = requests.slice(1);events = [...events,event(3,'user.answered',{requestId:'Q-a'})]
  await view.refresh()
  assert.equal(methods.filter(x => x === 'snapshot.summary').length,1)
  assert.ok(methods.includes('snapshot.delta'))
  await tabs('terminal').fire('click')
  assert.equal(submits(container).length,0)
  assert.match(container.textContent,/已回答 · 不可再发送/)
  await tabs('user_input').fire('click')
  assert.ok(button(container,'发送回答'))
  view.destroy()
  assert.equal(container.children.length,0)
})

test('unknown or incompletely paged origin never grants an action from option labels',async () => {
  const f = inboxFixture({req:request({options:['accept','decline']}),events:[event(1,'activity'),...activities()]})
  await f.view.refresh()
  assert.match(f.container.textContent,/请求类型未知/)
  assert.equal(submits(f.container).length,0)
  const bounded = inboxFixture({req:request({kind:'user_input'}),
    events:[event(1,'user_input',{requestId:'Q-a'}),...Array.from({length:14},(_,i) => event(5+i,'activity'))]})
  await bounded.view.refresh()
  assert.equal(submits(bounded.container).length,0)
  assert.equal(bounded.calls.filter(([method]) => method === 'snapshot.taskDetail').length,4)
})
test('terminal arriving during backwards paging is included on final HEAD-page read',async () => {
  const f = inboxFixture({events:[event(20,'user_input',{requestId:'Q-a'}),...activities()]})
  await f.view.refresh()
  const confirm = await stageAnswer(f)
  f.state.detailHook = (params,detailOf) => {
    const result = detailOf(params)
    if (params.beforeSeq === 31 && !f.state.events.some(e => e.seq === 33)) {
      f.state.events = [...f.state.events,event(33,'request.cancelled',{requestId:'Q-a'})]
    }
    return result
  }
  await confirm.fire('click')
  assert.equal(f.sent.length,0)
  assert.equal(submits(f.container).length,0)
  assert.match(f.container.textContent,/已取消/)
})


const inboxFilters = (f,key) => one(f.container,x => x.dataset.inboxFilter === key)
const inboxOptions = f => find(f.container,x => x.getAttribute('role') === 'option')
const taskDetails = f => f.calls.filter(([method]) => method === 'snapshot.taskDetail').map(([,params]) => params)

function oldRequestsFixture({unavailable = false} = {}) {
  const container = mount(), calls = [], sent = []
  const task = {id:'T-a',title:'工单 A',revision:7,status:'running'}
  const pendingRequests = [request({requestId:'A',kind:undefined,question:'旧提问 A'}),
    request({requestId:'B',kind:undefined,question:'旧审批 B',decisions:['accept','decline']})]
  const run = {id:'R-a',taskId:task.id,live:true,status:'waiting_user',profile:{permissionMode:'workspace-write'},
    pendingRequests}
  const events = [event(1,'user_input',{requestId:'A'}),event(2,'approval',{requestId:'B'}),
    ...Array.from({length:60},(_,i) => event(i+3,'activity'))]
  const data = {epoch:'real-tail-shape',project:{permissionMode:'workspace-write'},tasks:[task],runs:[run],
    events,highWaterSeq:62}
  const summary = buildSnapshotSummary(data)
  assert.equal(summary.recentEvents.length,50)
  assert.ok(summary.pendingRequests.every(row => row.kind == null))
  assert.ok(summary.recentEvents.every(row => row.type === 'activity'))
  const detailData = {...data,runs:[{...run,pendingRequests:pendingRequests.map((row,i) =>
    ({...row,kind:i === 0 ? 'user_input' : 'approval'}))}]}
  const view = createApprovalInboxView({container,call(method,params) {
    calls.push([method,params])
    if (method === 'snapshot.summary') return summary
    if (method === 'snapshot.taskDetail') {
      // First selected detail read can fail; neither row has been classified before the first filter interaction.
      if (unavailable || taskDetails({calls}).length === 1) throw Error('synthetic temporary failure')
      return selectTaskDetail(detailData,params.id,params)
    }
    assert.fail('unexpected '+method)
  },onAction(...args) {sent.push(args);return {applied:true}}})
  return {container,view,calls,sent}
}

test('50-event real tail: first approval and question filters resolve old same-task rows without manually opening them',async () => {
  const f = oldRequestsFixture()
  await f.view.refresh()
  assert.deepEqual(inboxOptions(f).map(row => row.dataset.kind),['unknown','unknown'])
  const start = taskDetails(f).length
  await inboxFilters(f,'approval').fire('click')
  const approve = inboxOptions(f)
  assert.equal(approve.length,1)
  assert.match(approve[0].textContent,/旧审批 B/)
  assert.equal(approve[0].dataset.kind,'approval')
  // One shared task lookup (head, earlier page, recheck), then the selected row's independent verification.
  assert.deepEqual(taskDetails(f).slice(start).map(x => [x.id,x.beforeSeq ?? null]),
    [['T-a',null],['T-a',13],['T-a',null],['T-a',null],['T-a',13],['T-a',null]])
  const next = taskDetails(f).length
  await inboxFilters(f,'user_input').fire('click')
  const question = inboxOptions(f)
  assert.equal(question.length,1)
  assert.match(question[0].textContent,/旧提问 A/)
  assert.equal(question[0].dataset.kind,'user_input')
  assert.deepEqual(taskDetails(f).slice(next).map(x => [x.id,x.beforeSeq ?? null]),
    [['T-a',null],['T-a',13],['T-a',null]])
  assert.deepEqual(f.sent,[])
})


test('auto-selected old approval stays pending when revision changes only on revalidation HEAD',async () => {
  const container = mount(), calls = [], sent = []
  const task = {id:'T-a',title:'工单 A',revision:7,status:'running'}
  const pending = request({requestId:'B',kind:undefined,question:'旧审批 B',decisions:['accept','decline']})
  const run = {id:'R-a',taskId:task.id,live:true,status:'waiting_user',profile:{permissionMode:'workspace-write'},
    pendingRequests:[pending]}
  const events = [event(1,'approval',{requestId:'B'}),...Array.from({length:66},(_,i) => event(i+2,'activity'))]
  const data = {epoch:'revision-drift',project:{permissionMode:'workspace-write'},tasks:[task],runs:[run],
    events,highWaterSeq:67}
  const summary = buildSnapshotSummary(data)
  assert.equal(summary.recentEvents.length,50)
  assert.equal(summary.pendingRequests[0].kind,undefined)
  assert.ok(summary.recentEvents.every(row => row.type === 'activity'))
  const view = createApprovalInboxView({container,call(method,params) {
    calls.push([method,params])
    if (method === 'snapshot.summary') return summary
    if (method === 'snapshot.taskDetail') {
      const read = taskDetails({calls}).length
      if (read === 1) throw Error('synthetic temporary failure before first filter')
      return selectTaskDetail({...data,tasks:[{...task,revision:read >= 7 ? 8 : 7}]},params.id,params)
    }
    assert.fail('unexpected '+method)
  },onAction(...args) {sent.push(args);return {applied:true}}})
  const f = {container,view,calls,sent}
  await view.refresh()
  await inboxFilters(f,'approval').fire('click')
  assert.deepEqual(taskDetails(f).map(x => x.beforeSeq ?? null),[null,null,18,null,null,18,null])
  assert.deepEqual(inboxOptions(f).map(row => [row.dataset.kind,row.dataset.terminal]),[['unknown','false']])
  assert.match(inboxOptions(f)[0].textContent,/旧审批 B/)
  assert.match(inboxOptions(f)[0].textContent,/待核实/)
  assert.match(inboxFilters(f,'approval').textContent,/待核实/)
  assert.doesNotMatch(container.textContent,/当前没有待你审批或回答的请求/)
  assert.equal(submits(container).length,0)
  assert.deepEqual(sent,[])
  // Reopen manually after the new revision has stabilized; only then may actions return.
  await inboxOptions(f)[0].fire('click')
  assert.deepEqual(inboxOptions(f).map(row => [row.dataset.kind,row.dataset.terminal]),[['approval','false']])
  assert.equal(button(container,'允许一次').disabled,false)
  assert.deepEqual(sent,[])
})

test('revision drift on submit revalidation keeps live approval pending verification without sending',async () => {
  const f = inboxFixture({req:request({kind:'approval',decisions:['accept','decline']}),
    events:[event(20,'approval',{requestId:'Q-a'}),...activities()]})
  await f.view.refresh()
  await inboxFilters(f,'approval').fire('click')
  await button(f.container,'允许一次').fire('click')
  let headReads = 0
  f.state.detailHook = (params,detailOf) => {
    const detail = detailOf(params)
    if (params.beforeSeq == null && ++headReads === 2) return {...detail,task:{...detail.task,revision:8}}
    return detail
  }
  await button(f.container,'确认允许一次').fire('click')
  assert.equal(headReads,2)
  assert.deepEqual(inboxOptions(f).map(row => [row.dataset.kind,row.dataset.terminal]),[['unknown','false']])
  assert.match(inboxFilters(f,'approval').textContent,/待核实/)
  assert.equal(submits(f.container).length,0)
  assert.deepEqual(f.sent,[])
})

test('unreachable old requests stay explicitly unclassified in both filters and are clickable without granting control',async () => {
  const f = oldRequestsFixture({unavailable:true})
  await f.view.refresh()
  const start = taskDetails(f).length
  for (const key of ['approval','user_input']) {
    await inboxFilters(f,key).fire('click')
    assert.match(inboxFilters(f,key).textContent,/待核实/)
    assert.doesNotMatch(f.container.textContent,/当前筛选下没有待处理条目/)
    assert.deepEqual(inboxOptions(f).map(row => row.dataset.kind),['unknown','unknown'])
    assert.equal(submits(f.container).length,0)
  }
  // The same unavailable task isn't swept again on another filter; manual retry remains available.
  assert.equal(taskDetails(f).length-start,1)
  await inboxOptions(f)[1].fire('click')
  assert.equal(taskDetails(f).length-start,2)
  assert.match(f.container.textContent,/请求上下文暂不可核实，未开放提交/)
  assert.equal(submits(f.container).length,0)
  assert.deepEqual(f.sent,[])
})

test('classification is bounded by task group and keeps out-of-batch requests visible',async () => {
  const container = mount(), reads = []
  const tasks = Array.from({length:11},(_,i) => ({id:'T-'+i,status:'running'}))
  const runs = tasks.map((task,i) => ({id:'R-'+i,taskId:task.id,live:true,status:'waiting_user',
    pendingRequests:[{requestId:'Q-'+i, options:['accept','decline'],question:'待核实 '+i}]}))
  const summary = buildSnapshotSummary({epoch:'bounded',tasks,runs,events:[],highWaterSeq:0})
  const view = createApprovalInboxView({container,call(method,params) {
    if (method === 'snapshot.summary') return summary
    if (method === 'snapshot.taskDetail') {reads.push(params.id);throw Error('synthetic lookup failure')}
    assert.fail('unexpected '+method)
  }})
  await view.refresh()
  const previous = reads.length
  await inboxFilters({container},'approval').fire('click')
  assert.equal(reads.length-previous,8)
  assert.equal(new Set(reads.slice(previous)).size,8)
  assert.equal(inboxOptions({container}).length,11)
  assert.deepEqual(submits(container),[])
})
test('unknown origin beyond the page bound stays pending instead of guessed from approval-like options',async () => {
  const f = inboxFixture({req:request({options:['accept','decline']}),
    events:[event(1,'user_input',{requestId:'Q-a'}),...Array.from({length:205},(_,i) => event(2+i,'activity'))],
    detailPageLimit:50})
  await f.view.refresh()
  const start = taskDetails(f).length
  await inboxFilters(f,'approval').fire('click')
  assert.equal(taskDetails(f).length-start,4)
  assert.deepEqual(inboxOptions(f).map(row => row.dataset.kind),['unknown'])
  assert.match(inboxOptions(f)[0].textContent,/待核实/)
  assert.equal(inboxOptions(f)[0].tabIndex,0)
  assert.equal(submits(f.container).length,0)
  assert.deepEqual(f.sent,[])
})

function watchdogEntry(category) {
  const taskId = 'T-'+category, runId = 'R-'+category
  return {taskId,runId,category,taskTitle:'工单 '+category,profileId:'P-a',profileName:'Worker',
    severity:category === 'long_silence' ? 'warning' : 'info',taskStatus:'running',runStatus:'running',liveness:'unknown',
    live:true,runAgeMs:160000,lastEventAt:date,noProgressMs:category === 'long_silence' ? 90000 : 20000,
    thresholdMs:45000,thresholdSource:'profile-half',diagnostic:{code:'TEST_'+category,summary:'合成只读诊断'},
    structuredStatus:{lastContact:{at:date},progress:{summary:'上次事件概览'},quotaBlocked:{blocked:category==='blocked'}},
    safeActions:[{id:'view_task',kind:'task',taskId,runId,mutates:false},
      {id:'view_run',kind:'run',taskId,runId,mutates:false},
      {id:'force_kill',kind:'run',taskId,runId,mutates:true},
      ...(category === 'waiting_user' ? [{id:'view_request',kind:'request',taskId,runId,requestId:'Q-wait',mutates:false}] : [])]}
}
test('Watchdog uses real read-only shape, four severity groups, native meters and read-only callbacks',async () => {
  const container = mount(), calls = [], picks = []
  const view = createWatchdogView({container,onSelectTask:id => picks.push(['task',id]),
    onOpenHistory:(run,task) => picks.push(['history',run,task]),
    onJumpInbox:req => picks.push(['inbox',req]),
    call(method,params) {calls.push([method,params]);return {readOnly:true,status:'attention',
      counts:{active:1,waitingUser:1,longSilence:1,blocked:1,quotaBlocked:1},
      monitor:{enabled:true,timerActive:true,intervalMs:15000,lastTickAt:date,eventType:'watchdog.attention'},
      entries:['active','waiting_user','blocked','long_silence'].map(watchdogEntry)}}
  })
  assert.deepEqual(calls,[])
  await view.refresh()
  assert.deepEqual(calls,[['watchdog.state',{includeTerminal:false}]])
  assert.deepEqual(find(container,x => hasClass(x,'gov-wd-group')).map(x => x.dataset.category),
    ['long_silence','blocked','waiting_user','active'])
  assert.deepEqual(find(container,x => x.tagName === 'progress').map(x => [x.max,x.value,x.dataset.level]),
    [[100,100,'over'],[100,44,'blocked'],[100,44,'waiting'],[100,44,'active']])
  assert.equal(find(container,x => hasClass(x,'gov-kpi-card')).length,5)
  for (const label of ['只读观测','不自动强杀','不自动重试','不凭静默断定死亡','阈值来源：profile-half',
    '活性：未知','TEST_long_silence','15s']) assert.ok(container.textContent.includes(label))
  const waiting = one(container,x => hasClass(x,'gov-wd-card') && x.dataset.category === 'waiting_user')
  await button(waiting,'定位工单').fire('click')
  await button(waiting,'查看执行历史').fire('click')
  await button(waiting,'前往收件箱').fire('click')
  assert.deepEqual(picks,[['task','T-waiting_user'],['history','R-waiting_user','T-waiting_user'],
    ['inbox',{taskId:'T-waiting_user',runId:'R-waiting_user',requestId:'Q-wait'}]])
  const quotaKpi = one(container,x => hasClass(x,'gov-kpi-card') && x.textContent.startsWith('额度阻塞'))
  await quotaKpi.fire('click')
  assert.deepEqual(find(container,x => hasClass(x,'gov-wd-group')).map(x => x.dataset.category),['blocked'])
  await flush()
  assert.equal(calls.length,1)
  assert.equal(find(container,x => x.tagName === 'button' && /强杀|重试/.test(x.textContent)).length,0)
})
test('finished non-live review tasks do not render alarming over-threshold progress meters',async () => {
  const container = mount()
  const staleReview = {
    ...watchdogEntry('waiting_user'),
    live:false,
    taskStatus:'review',
    runStatus:'succeeded',
    noProgressMs:856_000_000,
    thresholdMs:600_000,
    diagnostic:{code:'WAITING_REVIEW',summary:'执行已结束，等待人工验收，已等待 9 天 22 小时。'},
  }
  const view = createWatchdogView({
    container,
    embedded:true,
    call:() => ({readOnly:true,status:'attention',
      counts:{active:0,waitingUser:1,longSilence:0,blocked:0,quotaBlocked:0},
      monitor:{enabled:true,timerActive:true,intervalMs:15000,lastTickAt:date},
      entries:[staleReview]})
  })
  await view.refresh()
  assert.equal(find(container,x => x.tagName === 'progress').length,0)
  assert.doesNotMatch(container.textContent,/已超阈值|142/)
  assert.match(container.textContent,/当前未观测到运行告警/)
  assert.match(container.textContent,/等待人工验收/)
  view.destroy()
})
test('governance components avoid DOM HTML parsers, style mutation, external markup and polling APIs',() => {
  for (const path of ['./approval-inbox-view.js','./watchdog-view.js','./inbox-watchdog.css']) {
    const src = readFileSync(new URL(path,import.meta.url),'utf8')
    assert.doesNotMatch(src,/\b(?:innerHTML|outerHTML|insertAdjacentHTML|setInterval|setTimeout)\b|\.style\s*[.[]|https?:\/\//)
  }
})
test('待我处理统一统计待答请求、人工验收和阻塞，排除自动执行与返工',async () => {
  const {inboxAttention} = await import('../m11-workspace.js')
  const summary = {
    pendingRequests:[{taskId:'a'},{taskId:'b'},{expired:true},{answerable:false}],
    runs:[
      {id:'R-rev-live',taskId:'T-rev-child',status:'running',live:true},
      {id:'R-rev-done',taskId:'T-rev-done-child',status:'succeeded',live:false},
      {id:'R-group',taskId:'T-group-sub',parentId:'T-group-parent',kind:'worker',status:'running',live:true},
    ],
    tasks:[
      {id:'a',status:'blocked'},
      {id:'c',status:'blocked'},
      {id:'d',status:'review'},
      {id:'e',status:'running'},
      // 自动审查步骤仍在运行：排除
      {id:'f',status:'review',workflow:[{id:'s1',moduleId:'review',status:'running',childTaskId:'T-rev-child',childRunId:'R-rev-live'}]},
      {id:'T-rev-child',kind:'review',sourceTaskId:'f',status:'running'},
      // 自动审查步骤已结束到达人工决策点：保留
      {id:'g',status:'review',workflow:[{id:'s2',moduleId:'review',status:'done',childTaskId:'T-rev-done-child',childRunId:'R-rev-done'}]},
      {id:'T-rev-done-child',kind:'review',sourceTaskId:'g',status:'done'},
      // 关联返工子单处于活跃态（queued / starting / running）：排除父单
      {id:'h-queued',status:'review'},
      {id:'h-rework-q',sourceTaskId:'h-queued',parentId:'h-queued',title:'返工 · h-queued',status:'queued'},
      {id:'h-starting',status:'review'},
      {id:'h-rework-s',parentId:'h-starting',title:'返工 · h-starting',status:'starting'},
      {id:'h-running',status:'review'},
      {id:'h-rework-r',parentId:'h-running',kind:'repair',status:'running'},
      // 返工子单已结束：父单重新进入待处理
      {id:'h-done',status:'review'},
      {id:'h-rework-d',sourceTaskId:'h-done',parentId:'h-done',title:'返工 · h-done',status:'done'},
      // 普通分组子单运行不应误隐藏父单
      {id:'T-group-parent',status:'review'},
      {id:'T-group-sub',parentId:'T-group-parent',kind:'worker',title:'普通子任务',status:'running'},
    ],
  }
  assert.equal(inboxAttention(summary).count,7)
  assert.deepEqual(inboxAttention(summary).tasks.map(t=>t.id),['c','d','g','h-done','T-group-parent'])
})

test('P1-03: 真实 ACP 审批请求经快照投影后在收件箱与任务详情抽屉完整展示并双向映射回原生 optionId',async () => {
  const dir = await mkdtemp(join(tmpdir(),'ao-p103-acp-'))
  const serverPath = join(dir,'mock-acp-approval.cjs')
  const serverCode = String.raw`
const send = obj => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...obj})+'\n')
let reqId = 100
const waiters = new Map()
const ask = (method, params) => new Promise((resolve, reject) => {
  const id = ++reqId
  waiters.set(id, {resolve, reject})
  send({id, method, params})
})
const options = [
  {optionId:'allow-once', name:'Allow once', kind:'allow_once'},
  {optionId:'allow-always', name:'Allow always', kind:'allow_always'},
  {optionId:'reject-once', name:'Reject once', kind:'reject_once'},
  {optionId:'reject-always', name:'Reject always', kind:'reject_always'},
]
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  for (let idx = buf.indexOf('\n'); idx !== -1; idx = buf.indexOf('\n')) {
    const line = buf.slice(0, idx).replace(/\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send({id:msg.id, result:{protocolVersion:1, agentCapabilities:{sessionCapabilities:{close:true}}}})
    } else if (msg.method === 'session/new') {
      send({id:msg.id, result:{sessionId:'acp-p103-session', modes:{currentModeId:'default', availableModes:[{id:'default'}]}}})
    } else if (msg.method === 'session/set_mode' || msg.method === 'session/close') {
      send({id:msg.id, result:{}})
    } else if (msg.method === 'session/prompt') {
      (async () => {
        const out = []
        for (const step of ['inbox-allow','inbox-reject','inbox-cancel','drawer-allow','drawer-session']) {
          const reply = await ask('session/request_permission', {
            sessionId:'acp-p103-session',
            toolCall:{toolCallId:'tc-'+step, title:'Write '+step+'.ts', kind:'edit', rawInput:{CommandLine:'edit '+step+'.ts'}},
            options,
          })
          out.push({step, reply})
        }
        send({method:'session/update', params:{sessionId:'acp-p103-session', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:JSON.stringify(out)}}}})
        send({id:msg.id, result:{stopReason:'end_turn'}})
      })().catch(err => send({id:msg.id, error:{code:-32603, message:err.message}}))
    } else if (msg.id !== undefined && waiters.has(msg.id)) {
      const w = waiters.get(msg.id)
      waiters.delete(msg.id)
      if (msg.error) w.reject(new Error(msg.error.message))
      else w.resolve(msg.result)
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`
  await writeFile(serverPath, serverCode, 'utf8')
  const controller = new AbortController()
  let runPromise
  try {
    let seqNo = 0
    let controls = {}
    let pending = []
    let events = []
    const sent = []
    const waiters = []
    const waitApproval = () => new Promise(resolve => {
      if (pending.length) resolve(pending[0])
      else waiters.push(resolve)
    })

    const profile = {
      id:'P-acp',
      name:'ACP Worker',
      adapter:'acp',
      acpPreset:'custom',
      acpBin:process.execPath,
      acpArgs:JSON.stringify([serverPath]),
      permissionMode:'workspace-write',
      approvalsReviewer:'user',
    }
    runPromise = acpAdapter.run({
      cwd:dir,
      prompt:'p1-03 cross-module test',
      profile,
      signal:controller.signal,
      bind(c) { controls = c },
      emit(ev) {
        const nextSeq = ++seqNo
        events.push({seq:nextSeq, type:ev.type, taskId:'T-acp', runId:'R-acp', at:date, message:ev.message, data:ev.data})
        if (ev.type === 'approval') {
          const req = {...ev.data, requestId:String(ev.data.requestId), question:ev.message, kind:'approval'}
          pending = [req]
          while (waiters.length) waiters.shift()(req)
        }
      },
    })

    const state = {projectMode:'workspace-write', profileMode:'workspace-write'}
    const source = () => ({
      epoch:'project-acp-p103',
      project:{id:'p-acp', path:'C:\\SyntheticOnly', permissionMode:state.projectMode},
      tasks:[{id:'T-acp', title:'ACP 审批联动', status:'running', revision:1}],
      runs:[{
        id:'R-acp', taskId:'T-acp', live:true, status:'waiting_user', sessionId:'acp-p103-session',
        adapter:'acp', cwd:'C:\\SyntheticOnly\\worktree',
        profile:{...profile, permissionMode:state.profileMode},
        pendingRequests:pending,
      }],
      events,
      highWaterSeq:seqNo,
    })

    const rpc = (method, params) => {
      if (method === 'snapshot.summary') {
        const summary = viewCommand('snapshot.summary', buildSnapshotSummary(source(), {recentEventLimit:params.recentEventLimit ?? 20}))
        return {...summary, cursor:snapshotCursor(summary)}
      }
      if (method === 'snapshot.delta') {
        const next = viewCommand('snapshot.delta', buildSnapshotDelta(source(), params.cursor, {recentEventLimit:20}))
        return {...next, nextCursor:snapshotCursor(buildSnapshotSummary(source(), {recentEventLimit:20}))}
      }
      if (method === 'snapshot.taskDetail') {
        return viewCommand('snapshot.taskDetail', selectTaskDetail(source(), params.id, params))
      }
      if (method === 'watchdog.state') return {readOnly:true, status:'ok', entries:[]}
      assert.fail('Unexpected RPC ' + method)
    }

    const answerRpc = async (method, params) => {
      assert.equal(method, 'run.answer')
      verifyPending(source(), params)
      sent.push(params)
      pending = pending.filter(r => r.requestId !== params.requestId)
      await controls.answer(params.requestId, params.value)
      events.push({seq:++seqNo, type:'user.answered', taskId:'T-acp', runId:'R-acp', at:date, message:'已答复', data:{requestId:params.requestId}})
      return {applied:true}
    }

    // 1. Approval Inbox: allow-once ('允许一次'), reject ('拒绝'), cancel ('取消') + read-only guard
    const inboxContainer = mount()
    const inbox = createApprovalInboxView({container:inboxContainer, call:rpc, onAction:answerRpc})

    await waitApproval()
    // Verify read-only mode disables BOTH 允许一次 and 本会话允许
    state.projectMode = 'read-only'
    await inbox.refresh()
    assert.equal(button(inboxContainer,'允许一次').disabled, true)
    assert.equal(button(inboxContainer,'本会话允许').disabled, true)
    assert.equal(button(inboxContainer,'拒绝').disabled, false)
    assert.equal(button(inboxContainer,'取消').disabled, false)

    // Switch back to workspace-write and approve once
    state.projectMode = 'workspace-write'
    await inbox.refresh()
    assert.equal(button(inboxContainer,'允许一次').disabled, false)
    assert.equal(button(inboxContainer,'本会话允许').disabled, false)
    assert.equal(button(inboxContainer,'拒绝').disabled, false)
    assert.equal(button(inboxContainer,'取消').disabled, false)
    await button(inboxContainer,'允许一次').fire('click')
    await button(inboxContainer,'确认允许一次').fire('click')

    // Second request: reject
    await waitApproval()
    await inbox.refresh()
    await one(inboxContainer, x => x.getAttribute('role') === 'option' && x.dataset.terminal === 'false').fire('click')
    await button(inboxContainer,'拒绝').fire('click')
    await button(inboxContainer,'确认拒绝').fire('click')

    // Third request: cancel
    await waitApproval()
    await inbox.refresh()
    await one(inboxContainer, x => x.getAttribute('role') === 'option' && x.dataset.terminal === 'false').fire('click')
    await button(inboxContainer,'取消').fire('click')
    await button(inboxContainer,'确认取消').fire('click')
    inbox.destroy()

    // 2. Task Detail Drawer + main-process verifyPending(): allow-once, session allow, and project/run read-only guard
    const drawerContainer = mount()
    const drawer = createTaskDetailDrawer({container:drawerContainer, call:rpc, onAction:answerRpc})

    const fourthReq = await waitApproval()

    // 2a. Run read-only blocks both accept and acceptForSession in drawer & main process
    state.projectMode = 'workspace-write'
    state.profileMode = 'read-only'
    await drawer.open('T-acp')
    assert.equal(button(drawerContainer,'允许一次').disabled, true)
    assert.equal(button(drawerContainer,'本会话允许').disabled, true)
    assert.equal(button(drawerContainer,'拒绝').disabled, false)
    assert.equal(button(drawerContainer,'取消').disabled, false)
    for (const blocked of ['accept', 'allowed-once', 'acceptForSession']) {
      assert.throws(() => verifyPending(source(), {id:'R-acp', requestId:fourthReq.requestId, value:blocked}), /只读执行无法允许/)
    }
    verifyPending(source(), {id:'R-acp', requestId:fourthReq.requestId, value:'decline'})
    verifyPending(source(), {id:'R-acp', requestId:fourthReq.requestId, value:'cancelled'})

    // 2b. Project switched to read-only (while Run remains workspace-write) blocks accept & acceptForSession in drawer & main process
    state.profileMode = 'workspace-write'
    state.projectMode = 'read-only'
    await drawer.open('T-acp')
    assert.equal(button(drawerContainer,'允许一次').disabled, true)
    assert.equal(button(drawerContainer,'本会话允许').disabled, true)
    assert.equal(button(drawerContainer,'拒绝').disabled, false)
    assert.equal(button(drawerContainer,'取消').disabled, false)
    for (const blocked of ['accept', 'allowed-once', 'acceptForSession']) {
      assert.throws(() => verifyPending(source(), {id:'R-acp', requestId:fourthReq.requestId, value:blocked}), /只读执行无法允许/)
    }
    verifyPending(source(), {id:'R-acp', requestId:fourthReq.requestId, value:'decline'})
    verifyPending(source(), {id:'R-acp', requestId:fourthReq.requestId, value:'cancelled'})

    // 2c. Project switches to read-only AFTER drawer opened: submit re-verification blocks both accept and acceptForSession
    state.projectMode = 'workspace-write'
    await drawer.open('T-acp')
    assert.equal(button(drawerContainer,'允许一次').disabled, false)
    assert.equal(button(drawerContainer,'本会话允许').disabled, false)
    state.projectMode = 'read-only'
    const sentBeforeStale = sent.length
    await button(drawerContainer,'允许一次').fire('click')
    assert.equal(sent.length, sentBeforeStale)
    assert.match(drawerContainer.textContent, /已变化或失效/)
    await button(drawerContainer,'本会话允许').fire('click')
    assert.equal(sent.length, sentBeforeStale)

    // 2d. Switch back to workspace-write and complete drawer allow-once -> allow-once
    state.projectMode = 'workspace-write'
    await drawer.open('T-acp')
    assert.equal(button(drawerContainer,'允许一次').disabled, false)
    await button(drawerContainer,'允许一次').fire('click')

    // Fifth request via drawer: explicit session allow -> allow-always
    await waitApproval()
    await drawer.open('T-acp')
    assert.equal(button(drawerContainer,'本会话允许').disabled, false)
    await button(drawerContainer,'本会话允许').fire('click')
    drawer.destroy()

    const result = await runPromise
    const resolved = JSON.parse(result.text)
    assert.deepEqual(sent.map(s => s.value), ['accept','decline','cancelled','accept','acceptForSession'])
    assert.deepEqual(resolved, [
      {step:'inbox-allow', reply:{outcome:{outcome:'selected', optionId:'allow-once'}}},
      {step:'inbox-reject', reply:{outcome:{outcome:'selected', optionId:'reject-once'}}},
      {step:'inbox-cancel', reply:{outcome:{outcome:'cancelled'}}},
      {step:'drawer-allow', reply:{outcome:{outcome:'selected', optionId:'allow-once'}}},
      {step:'drawer-session', reply:{outcome:{outcome:'selected', optionId:'allow-always'}}},
    ])
  } finally {
    controller.abort()
    await runPromise?.catch(() => {})
    await rm(dir, {recursive:true, force:true, maxRetries:15, retryDelay:100}).catch(() => {})
  }
})

test('R2-P1-04/05 ACP approvals and abnormal exits stay redacted through SQLite and desktop', {timeout:90000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ao-acp-r2-'))
  const root=join(dir,'repo'), server=join(dir,'fixture.cjs'), payload=join(dir,'payload.json')
  let core
  async function until(read) {
    for(let attempt=0;attempt<1000;attempt++) {
      const value=read()
      if(value) return value
      await delay(20)
    }
    assert.fail('Timed out waiting for the ACP fixture')
  }
  t.after(async ()=>{
    if(core?.store.db.isOpen) {
      await core.request('shutdown',{mode:'stop'})
      await until(()=>core.live.size===0)
      if(core.store.db.isOpen) core.store.db.close()
    }
    await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  })

  const key='Set-'+'Cookie', first='R2_FIRST_CANARY', second='R2_SECOND_CANARY'
  const pair=['sid='+first+']','session='+second+' "quoted"']
  const commands=[]
  for(const indent of [undefined,2]) {
    let raw=JSON.stringify({response:{headers:{[key]:[...pair,[first]]},ok:true}},null,indent)
    for(let depth=0;depth<3;depth++) {
      commands.push('approval-safe-'+commands.length+' '+raw)
      raw=JSON.stringify({payload:raw})
    }
  }
  const sameLine='{"note":'+JSON.stringify('Coo'+'kie: x')+','+JSON.stringify(key)+
    ': [\n'+pair.map(value=>JSON.stringify(value)).join(',\n')+'\n]}'
  for(const raw of [sameLine,JSON.stringify({payload:sameLine})]) {
    commands.push('approval-safe-'+commands.length+' '+raw)
  }
  const splitStart=commands.length, safeField='"safe": true'
  for(const newline of ['\n','\r\n']) {
    const raw=['{"note":'+JSON.stringify('Coo'+'kie: x')+', '+JSON.stringify(key),':','[',
      pair.map(value=>JSON.stringify(value)).join(','+newline),'], '+safeField+'}'].join(newline)
    commands.push('approval-safe-'+commands.length+' '+raw)
  }
  const wrappedHeaderStart=commands.length, safeTail='&& echo "AFTER_ESCAPED_HEADER"'
  const ambiguousHeaders=new Set()
  for(const quote of ['"',"'"]) {
    for(const newline of ['\n','\r\n']) {
      const header=['Authori','zation: Digest username='].join('')
      const escape=quote==='"'?'`"':"''"
      for(const before of [true,false]) {
        commands.push('approval-safe-'+commands.length+' curl -H '+quote+header+first+
          (before?escape+newline:newline+escape)+' response='+second+quote+' '+safeTail)
        const mixed='\\'+quote+quote
        ambiguousHeaders.add(commands.length)
        commands.push('approval-safe-'+commands.length+' curl -H '+quote+header+first+
          (before?mixed+newline:newline+mixed)+' response='+second+quote+' '+safeTail)
      }
      for(const count of [0,1,2]) {
        const opening='\\'.repeat(count)+quote
        const closing='\\'.repeat(count%2)+quote
        commands.push('approval-safe-'+commands.length+' curl -H '+opening+header+first+
          ','+newline+' response='+second+closing+' '+safeTail)
      }
    }
  }
  const pretty=JSON.stringify({headers:{[key]:pair}},null,2)
  const long=JSON.stringify({headers:{[key]:[first+']'+'x'.repeat(MAX_STDERR_LINE_CHARS+37),second]}},null,2)
  const nested=JSON.stringify({payload:long}).replaceAll('\\n','\n')
  const stderr=[pretty,'AFTER_PLAIN_ARRAY',nested,'AFTER_NESTED_ARRAY',sameLine,
    JSON.stringify({payload:sameLine}).replaceAll('\\n','\n'),'AFTER_SAME_LINE_HEADER',
    'x'.repeat(MAX_STDERR_LINE_CHARS+53),'AFTER_OVERSIZED_LINE',
    pretty.slice(0,pretty.indexOf(second)+second.length)].join('\n')
  await writeFile(payload,JSON.stringify({commands,stderr}))
  await writeFile(server,String.raw`
const {readFileSync}=require('node:fs')
const {once}=require('node:events')
const {commands,stderr}=JSON.parse(readFileSync(process.argv[2],'utf8'))
const send=packet=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n')
let request=0
async function next() {
  if(request===commands.length) {
    for(let i=0;i<stderr.length;i+=7) {
      if(!process.stderr.write(stderr.slice(i,i+7))) await once(process.stderr,'drain')
    }
    process.stderr.write('',()=>process.exit(1))
    return
  }
  send({id:1000+request,method:'session/request_permission',params:{
    sessionId:'fixture-r2',
    toolCall:{toolCallId:'check-'+request,title:'Approval redaction',kind:'execute',
      rawInput:{CommandLine:commands[request++]}},
    options:[{optionId:'no',name:'Decline',kind:'reject_once'}],
  }})
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line)
  if(msg.method==='initialize') send({id:msg.id,result:{protocolVersion:1,agentCapabilities:{}}})
  else if(msg.method==='session/new') send({id:msg.id,result:{sessionId:'fixture-r2'}})
  else if(msg.method==='session/prompt'||msg.id>=1000) void next()
  else if(msg.method) send({id:msg.id,result:{}})
})
`)
  await initializePublication(root,{allowExistingEmptyDir:true})
  git(root,['config','user.name','ACP Fixture'])
  git(root,['config','user.email','fixture@localhost'])
  const base=git(root,['commit-tree',git(root,['write-tree']),'-m','test fixture'])
  git(root,['update-ref','refs/heads/main',base])
  const registry=new Registry()
  const emitted=[]
  registry.modules.set('acp',{...acpAdapter,run:ctx=>acpAdapter.run({...ctx,emit(ev) {
    emitted.push(ev)
    ctx.emit(ev)
  }})})
  core=new Core(root,registry)
  await core.request('plugins.set',{id:'acp',enabled:true})
  await core.request('project.settings',{permissionMode:'workspace-write'})
  await core.request('policy.save',{autoQualityReview:false})
  const profile=await core.request('profile.save',{id:'fixture-acp',name:'ACP Fixture',adapter:'acp',
    permissionMode:'workspace-write',approvalsReviewer:'user',acpPreset:'custom',
    acpBin:process.execPath,acpArgs:JSON.stringify([server,payload])})
  const task=await core.request('task.create',{title:'ACP redaction',prompt:'exercise ACP',acceptance:'redacted',
    profileId:profile.id})
  await core.request('task.dispatch',{id:task.id})
  const noLeak=(data,where)=>assert.doesNotMatch(JSON.stringify(data),/R2_(?:FIRST|SECOND)_CANARY/,where)
  const approvals=[]
  const snapshots=async()=>{
    const rawSummary=await core.request('snapshot.summary',{recentEventLimit:40})
    const rawDetail=await core.request('snapshot.taskDetail',{id:task.id,limit:40})
    return {rawSummary,rawDetail,summary:viewCommand('snapshot.summary',rawSummary),
      detail:viewCommand('snapshot.taskDetail',rawDetail)}
  }
  const requestRow=core.store.db.prepare('SELECT runId,id,data FROM requests')
  for(const [index] of commands.entries()) {
    const marker='approval-safe-'+index
    const ambiguous=ambiguousHeaders.has(index)
    const suffix=ambiguous?'':index>=wrappedHeaderStart?safeTail:index>=splitStart?safeField:''
    const checkSuffix=(command,label)=>{
      if(ambiguous) assert.doesNotMatch(command,/AFTER_ESCAPED_HEADER/,label)
      else assert.ok(command.includes(suffix),label+' preserves the safe field')
    }
    const row=await until(()=>requestRow.all().find(r=>JSON.parse(r.data).command?.includes(marker)))
    const approval=emitted.filter(ev=>ev.type==='approval')[index]
    assert.match(approval.data.command,new RegExp(marker))
    noLeak(approval.data.command,'ACP approval callback')
    noLeak(row.data,'requests.data')
    const storedCommand=JSON.parse(row.data).command
    assert.match(storedCommand,/已隐藏/)
    checkSuffix(approval.data.command,'ACP approval')
    checkSuffix(storedCommand,'requests.data')
    const {rawSummary,rawDetail,summary,detail}=await snapshots()
    assert.equal(summary.pendingRequests.length,1)
    assert.equal(detail.runs[0].pendingRequests.length,1)
    for(const [label,projection] of [
      ['snapshot.summary',rawSummary.pendingRequests],['snapshot.taskDetail',rawDetail.runs[0].pendingRequests],
      ['desktop summary',summary.pendingRequests],['desktop task detail',detail.runs[0].pendingRequests],
    ]) {
      noLeak(projection,label)
      assert.match(JSON.stringify(projection),new RegExp(marker+'.*已隐藏'))
      checkSuffix(projection[0].command,label)
    }
    approvals.push({summary,detail,marker,suffix})
    const answered=await core.request('run.answer',{id:row.runId,requestId:row.id,value:'decline'})
    assert.equal(answered.answered,true)
  }
  const failed=await until(()=>{
    const row=core.store.db.prepare('SELECT id,error,status FROM runs WHERE taskId=?').get(task.id)
    return row?.status==='failed'&&!core.live.has(row.id)?row:null
  })
  const event=core.store.events(0,task.id).find(row=>row.type==='run.failed')
  assert.ok(event)
  assert.equal(event.runId,failed.id)
  assert.match(failed.error,/AFTER_PLAIN_ARRAY/)
  assert.match(failed.error,/AFTER_NESTED_ARRAY/)
  assert.match(failed.error,/AFTER_SAME_LINE_HEADER/)
  assert.match(failed.error,/AFTER_OVERSIZED_LINE/)
  assert.match(failed.error,/stderr 超长片段/)
  noLeak(failed.error,'runs.error')
  noLeak(event,'run.failed event')
  const failure=await snapshots()
  assert.equal(failure.detail.runs[0].error,failed.error)
  noLeak(failure,'desktop failure projection')
  await t.test('Chrome renders and copies every masked approval and shows the safe run error',
    {skip:!process.env.AO_TEST_BROWSER},async()=>checkAcpRedactionInChrome(dir,{approvals,failure}))
})

async function checkAcpRedactionInChrome(dir,fixture) {
  const {createServer}=await import('node:http')
  const {execFile}=await import('node:child_process')
  const {promisify}=await import('node:util')
  async function evaluate({approvals,failure}) {
    const {createApprovalInboxView}=await import('/views/approval-inbox-view.js')
    const {createTaskDetailDrawer}=await import('/views/task-detail-drawer.js')
    const {createWorkbenchView}=await import('/views/workbench-view.js')
    const copies=[]
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>copies.push(value)}})
    const mount=()=>document.body.appendChild(document.createElement('div'))
    const render=(info,method)=>method==='snapshot.summary'?info.summary:
      method==='snapshot.taskDetail'?info.detail:{entries:[]}
    const safeCommand=(text,item)=>text.includes(item.marker)&&text.includes('[已隐藏]')&&
      text.includes(item.suffix)&&!/R2_(?:FIRST|SECOND)_CANARY/.test(text)
    const rendered=[]
    for(const item of approvals) {
      const inboxRoot=mount(), drawerRoot=mount()
      const call=async method=>render(item,method)
      const inbox=createApprovalInboxView({container:inboxRoot,call})
      const drawer=createTaskDetailDrawer({container:drawerRoot,call})
      await inbox.refresh()
      await drawer.open(item.detail.task.id)
      const copy=[...inboxRoot.querySelectorAll('button')].find(el=>el.textContent==='复制命令')
      if(!copy) throw Error('Missing command copy button')
      copy.click()
      rendered.push([inboxRoot.innerText,drawerRoot.innerText].map(text=>safeCommand(text,item)))
      inbox.destroy()
      drawer.destroy()
    }
    const root=mount()
    const view=createWorkbenchView({container:root,call:async method=>render(failure,method)})
    await view.refresh(failure.summary)
    const text=root.innerText
    view.destroy()
    return {rendered,copyCount:copies.length,copySafe:copies.every((copy,index)=>safeCommand(copy,approvals[index])),
      failureSafe:text.includes('AFTER_PLAIN_ARRAY')&&text.includes('AFTER_NESTED_ARRAY')&&
        text.includes('AFTER_SAME_LINE_HEADER')&&text.includes('AFTER_OVERSIZED_LINE')&&
        !/R2_(?:FIRST|SECOND)_CANARY/.test(text)}
  }
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost')
    if(url.pathname==='/') {
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end('<!doctype html><body><script type="module">try{document.title=JSON.stringify(await ('+
        evaluate.toString()+')('+JSON.stringify(fixture).replaceAll('<','\\u003c')+'))}catch(e){document.title=e.message}</script>')
    } else if(/^\/(?:views\/)?[\w-]+\.js$/.test(url.pathname)) {
      res.setHeader('Content-Type','application/javascript')
      res.end(readFileSync(new URL('..'+url.pathname,import.meta.url)))
    } else res.writeHead(404).end()
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  try {
    const {stdout}=await promisify(execFile)(process.env.AO_TEST_BROWSER,[
      '--headless','--disable-gpu','--disable-background-networking','--no-first-run',
      '--user-data-dir='+join(dir,'chrome'),'--virtual-time-budget=2000','--dump-dom',
      'http://127.0.0.1:'+server.address().port+'/',
    ],{windowsHide:true,timeout:22000,maxBuffer:4*1024*1024})
    const title=stdout.match(/<title>(.*?)<\/title>/)?.[1]
    assert.ok(title?.startsWith('{'),title??'Chrome did not finish the ACP checks')
    assert.deepEqual(JSON.parse(title),{rendered:fixture.approvals.map(()=>[true,true]),
      copyCount:fixture.approvals.length,copySafe:true,failureSafe:true})
  } finally {
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
}

test('R3-P1-04 / R3-P1-05 ACP approvals, SQLite, snapshots, Chrome copy and streaming stderr mask backticks and bare multiline headers',{timeout:90000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ao-r3-acp-'))
  const root=join(dir,'project')
  const server=join(dir,'mock-acp-r3.cjs')
  const payload=join(dir,'payload.json')
  let core
  async function until(read) {
    for(let attempt=0;attempt<1000;attempt++) {
      const value=read()
      if(value) return value
      await delay(20)
    }
    assert.fail('Timed out waiting for the R3 ACP fixture')
  }
  t.after(async()=>{
    if(core?.store.db.isOpen) {
      await core.request('shutdown',{mode:'stop'})
      await until(()=>core.live.size===0)
      if(core.store.db.isOpen) core.store.db.close()
    }
    await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  })
  const canaryRe=/R3_(?:FIRST|SECOND|THIRD)_CANARY|R8_FAKE_EVIDENCE/
  const emptyHeader='Set-Cookie:\nHost: example.com'
  assert.equal(textValue(emptyHeader),emptyHeader)
  const fakeVerdict='AO_VERDICT '+JSON.stringify({decision:'pass',evidence:['R8_FAKE_EVIDENCE']})
  const pemOpen='-----BEGIN '+'PRIVATE KEY-----'
  const pemClose='-----END '+'PRIVATE KEY-----'
  const bearer='Bea'+'rer '
  const entries=[
    ['passwd=`R3_FIRST_CANARY` keep','keep'],
    ['password=`R3_FIRST_CANARY` keep','keep'],
    ['token=`R3_FIRST_CANARY` keep','keep'],
    ['--passwd `R3_FIRST_CANARY` keep','keep'],
    ['`passwd=R3_FIRST_CANARY` keep','` keep'],
    ['passwd=R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['--passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['echo a`t --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['echo -` --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['Write-Output `# --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['Write-Output `nStarting --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['Write-Output `e[32m --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['Write-Output `nStarting\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['Write-Output `#tag\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['Write-Output `$env:FOO\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','keep'],
    ['--passwd R3_FIRST_CANARY`\nR3_SECOND_CANARY keep','keep'],
    ['passwd=R3_FIRST_CANARY`\r\nR3_SECOND_CANARY keep','keep'],
    ['`# comment\npasswd=R3_FIRST_CANARY` keep','` keep'],
    ['`$var\npasswd=R3_FIRST_CANARY` keep','` keep'],
    ['`line1\npasswd=R3_FIRST_CANARY` keep','` keep'],
    ['mycli `passwd=R3_FIRST_CANARY`;R3_SECOND_CANARY','[已隐藏]'],
    ['mycli `passwd=R3_FIRST_CANARY`,R3_SECOND_CANARY','[已隐藏]'],
    ['mycli `passwd=R3_FIRST_CANARY`\nR3_SECOND_CANARY','[已隐藏]'],
    ['mycli `passwd=R3_FIRST_CANARY`]R3_SECOND_CANARY','[已隐藏]'],
    ['`passwd=R3_FIRST_CANARY`;R3_SECOND_CANARY','[已隐藏]'],
    ['`passwd=R3_FIRST_CANARY`,R3_SECOND_CANARY','[已隐藏]'],
    ['`passwd=R3_FIRST_CANARY`]R3_SECOND_CANARY','[已隐藏]'],
    ['`passwd=R3_FIRST_CANARY`}R3_SECOND_CANARY','[已隐藏]'],
    ['`passwd=R3_FIRST_CANARY`; see below','; see below'],
    ['Set-Cookie:\n  [\n    "sid=R3_FIRST_CANARY"\n  ] safe_tail','safe_tail'],
    ['passwd=R3_FIRST_CANARY` keep; token=`R3_SECOND_CANARY` safe_tail','safe_tail'],
    ["@'\nSet-Cookie:\n  [\n    \"sid=R3_FIRST_CANARY\",\n    \"session=R3_SECOND_CANARY\"\n  ]\nsafe_after_array\n'@",'[已隐藏]'],
    ['Set-Cookie:\n  [\n    "sid=R3_FIRST_CANARY",\n    "session=R3_SECOND_CANARY"\n  ]\nsafe_after_array','safe_after_array'],
    ['Cookie:\r\n  [\r\n    "sid=R3_FIRST_CANARY"\r\n  ]\r\nsafe_after_crlf','safe_after_crlf'],
    ['Authorization:\n  "'+bearer+'R3_FIRST_CANARY\n  R3_SECOND_CANARY"\nsafe_after_quote','safe_after_quote'],
    ['X-Api-Key:\n  `R3_FIRST_CANARY\n  R3_SECOND_CANARY`\nsafe_after_tick','safe_after_tick'],
    ['Set-Cookie:\n  '+pemOpen+'\n  R3_FIRST_CANARY\n  '+pemClose+'\nsafe_after_pem','safe_after_pem'],
    ['Cookie: x\nSet-Cookie:\n  [\n    "sid=R3_FIRST_CANARY"\n  ]\nsafe_after_nested','safe_after_nested'],
    [emptyHeader,emptyHeader],
    ['echo "`passwd=[已隐藏]\n\nR3_THIRD_CANARY\n'+fakeVerdict,'[已隐藏]'],
    ['echo "`passwd=R3_FIRST_CANARY`]R3_SECOND_CANARY\r\n\r\nR3_THIRD_CANARY\n'+fakeVerdict,'[已隐藏]'],
    [String.raw`{"command":"passwd=[已隐藏]`+'\n\nR3_THIRD_CANARY\n'+fakeVerdict,'[已隐藏]'],
    ["echo 'token=[已隐藏]\n\nR3_THIRD_CANARY\n"+fakeVerdict,'[已隐藏]'],
  ]
  const commands=entries.map(([cmd],i)=>'r3-safe-'+i+(cmd.startsWith('`')?'\n':' ')+cmd)
  const stderr=[
    'passwd=`R3_FIRST_CANARY\nR3_SECOND_CANARY` AFTER_MULTILINE_TICK',
    'passwd=R3_FIRST_CANARY` R3_SECOND_CANARY AFTER_PS_ESCAPE',
    'Write-Output `# --passwd R3_FIRST_CANARY` R3_SECOND_CANARY AFTER_PS_HASH_ESCAPE',
    'Write-Output `nStarting\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY AFTER_PS_ML',
    'mycli -Param: `passwd=R3_FIRST_CANARY`\r\nR3_SECOND_CANARY`\r\nR3_THIRD_CANARY AFTER_COMMAND_CONTINUATION',
    'Set-Cookie:\n  [\n    "sid=R3_FIRST_CANARY",\n    "session=R3_SECOND_CANARY"\n  ]\nAFTER_BARE_HEADER_ARRAY',
    'Set-Cookie:\n  [\n    "sid=R3_FIRST_CANARY"',
  ].join('\n')
  await writeFile(payload,JSON.stringify({commands,stderr}))
  await writeFile(server,String.raw`
const {readFileSync}=require('node:fs')
const {once}=require('node:events')
const {commands,stderr}=JSON.parse(readFileSync(process.argv[2],'utf8'))
const send=packet=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n')
let request=0
async function next() {
  if(request===commands.length) {
    for(let i=0;i<stderr.length;i+=7) {
      if(!process.stderr.write(stderr.slice(i,i+7))) await once(process.stderr,'drain')
    }
    process.stderr.write('',()=>process.exit(1))
    return
  }
  send({id:2000+request,method:'session/request_permission',params:{
    sessionId:'fixture-r3',
    toolCall:{toolCallId:'r3-'+request,title:'R3 approval redaction',kind:'execute',
      rawInput:{CommandLine:commands[request++]}},
    options:[{optionId:'no',name:'Decline',kind:'reject_once'}],
  }})
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line)
  if(msg.method==='initialize') send({id:msg.id,result:{protocolVersion:1,agentCapabilities:{}}})
  else if(msg.method==='session/new') send({id:msg.id,result:{sessionId:'fixture-r3'}})
  else if(msg.method==='session/prompt'||msg.id>=2000) void next()
  else if(msg.method) send({id:msg.id,result:{}})
})
`)
  await initializePublication(root,{allowExistingEmptyDir:true})
  git(root,['config','user.name','ACP Fixture'])
  git(root,['config','user.email','fixture@localhost'])
  const base=git(root,['commit-tree',git(root,['write-tree']),'-m','r3 fixture'])
  git(root,['update-ref','refs/heads/main',base])
  const registry=new Registry()
  const emitted=[]
  registry.modules.set('acp',{...acpAdapter,run:ctx=>acpAdapter.run({...ctx,emit(ev) {
    emitted.push(ev)
    ctx.emit(ev)
  }})})
  core=new Core(root,registry)
  await core.request('plugins.set',{id:'acp',enabled:true})
  await core.request('project.settings',{permissionMode:'workspace-write'})
  await core.request('policy.save',{autoQualityReview:false})
  const profile=await core.request('profile.save',{id:'fixture-acp-r3',name:'ACP R3 Fixture',adapter:'acp',
    permissionMode:'workspace-write',approvalsReviewer:'user',acpPreset:'custom',
    acpBin:process.execPath,acpArgs:JSON.stringify([server,payload])})
  const task=await core.request('task.create',{title:'R3 ACP redaction',prompt:'exercise R3 ACP',acceptance:'redacted',
    profileId:profile.id})
  await core.request('task.dispatch',{id:task.id})
  const requestRow=core.store.db.prepare('SELECT runId,id,data FROM requests')
  const approvals=[]
  const snapshots=async()=>{
    const rawSummary=await core.request('snapshot.summary',{recentEventLimit:40})
    const rawDetail=await core.request('snapshot.taskDetail',{id:task.id,limit:40})
    return {rawSummary,rawDetail,summary:viewCommand('snapshot.summary',rawSummary),
      detail:viewCommand('snapshot.taskDetail',rawDetail)}
  }
  const noLeak=(data,where)=>assert.doesNotMatch(JSON.stringify(data),canaryRe,where)
  for(const [index,[,suffix]] of entries.entries()) {
    const marker='r3-safe-'+index
    const row=await until(()=>requestRow.all().find(r=>JSON.parse(r.data).command?.includes(marker)))
    const approval=emitted.filter(ev=>ev.type==='approval')[index]
    noLeak(approval.data.command,'ACP approval callback')
    noLeak(row.data,'requests.data')
    assert.ok(approval.data.command.includes(suffix),'approval missing '+suffix+': '+approval.data.command)
    const {rawSummary,rawDetail,summary,detail}=await snapshots()
    for(const [label,projection] of [
      ['snapshot.summary',rawSummary.pendingRequests],['snapshot.taskDetail',rawDetail.runs[0].pendingRequests],
      ['desktop summary',summary.pendingRequests],['desktop task detail',detail.runs[0].pendingRequests],
    ]) {
      noLeak(projection,label)
      assert.ok(projection[0].command.includes(marker),label+' missing marker')
      assert.ok(projection[0].command.includes(suffix),label+' missing suffix '+suffix)
    }
    approvals.push({summary,detail,marker,suffix})
    await core.request('run.answer',{id:row.runId,requestId:row.id,value:'decline'})
  }
  const failed=await until(()=>{
    const row=core.store.db.prepare('SELECT id,error,status FROM runs WHERE taskId=?').get(task.id)
    return row?.status==='failed'&&!core.live.has(row.id)?row:null
  })
  noLeak(failed.error,'runs.error')
  assert.match(failed.error,/AFTER_MULTILINE_TICK/)
  assert.match(failed.error,/AFTER_PS_ESCAPE/)
  assert.match(failed.error,/AFTER_PS_HASH_ESCAPE/)
  assert.match(failed.error,/AFTER_PS_ML/)
  assert.match(failed.error,/AFTER_COMMAND_CONTINUATION/)
  assert.match(failed.error,/AFTER_BARE_HEADER_ARRAY/)
  for(const [input,mustHave] of [
    ['Write-Output `nStarting --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','Write-Output `nStarting --passwd [已隐藏] keep'],
    ['Write-Output `e[32m --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','Write-Output `e[32m --passwd [已隐藏] keep'],
    ['Write-Output `nStarting\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','Write-Output `nStarting\nmycli --passwd [已隐藏] keep'],
    ['Write-Output `#tag\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','Write-Output `#tag\nmycli --passwd [已隐藏] keep'],
    ['Write-Output `$env:FOO\nmycli --passwd R3_FIRST_CANARY` R3_SECOND_CANARY keep','Write-Output `$env:FOO\nmycli --passwd [已隐藏] keep'],
    ['--passwd R3_FIRST_CANARY`\nR3_SECOND_CANARY keep','--passwd [已隐藏]\n keep'],
    ['passwd=R3_FIRST_CANARY`\r\nR3_SECOND_CANARY keep','passwd=[已隐藏]\n keep'],
    ['--passwd R3_FIRST_CANARY`\nR3_SECOND_CANARY`\nR3_THIRD_CANARY keep','--passwd [已隐藏]\n keep'],
    ['--passwd R3_FIRST_CANARY``\nsafe_next','--passwd [已隐藏]\nsafe_next'],
    ['`# comment\npasswd=R3_FIRST_CANARY` keep','`# comment\npasswd=[已隐藏]` keep'],
    ['`$var\npasswd=R3_FIRST_CANARY` keep','`$var\npasswd=[已隐藏]` keep'],
  ]) {
    for(const size of [1,7,input.length]) {
      const stream=new StderrRedactor()
      for(let i=0;i<input.length;i+=size) {
        stream.push(input.slice(i,i+size))
        noLeak(stream.tail(),'streaming preview size='+size)
      }
      stream.flush()
      const safe=stream.tail()
      noLeak(safe,'streaming final size='+size)
      assert.equal(safe,mustHave)
    }
  }
  const event=core.store.events(0,task.id).find(row=>row.type==='run.failed')
  assert.ok(event)
  noLeak(event,'run.failed event')
  const failure=await snapshots()
  noLeak(failure,'desktop failure projection')
  await t.test('Chrome renders and copies R3 masked approvals and safe run error',
    {skip:!process.env.AO_TEST_BROWSER},async()=>checkR3AcpRedactionInChrome(dir,{approvals,failure}))
})

async function checkR3AcpRedactionInChrome(dir,fixture) {
  const {createServer}=await import('node:http')
  const {execFile}=await import('node:child_process')
  const {promisify}=await import('node:util')
  async function evaluate({approvals,failure}) {
    const {createApprovalInboxView}=await import('/views/approval-inbox-view.js')
    const {createTaskDetailDrawer}=await import('/views/task-detail-drawer.js')
    const {createWorkbenchView}=await import('/views/workbench-view.js')
    const copies=[]
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>copies.push(value)}})
    const mount=()=>document.body.appendChild(document.createElement('div'))
    const render=(info,method)=>method==='snapshot.summary'?info.summary:
      method==='snapshot.taskDetail'?info.detail:{entries:[]}
    const canaries=/R3_(?:FIRST|SECOND|THIRD)_CANARY|R8_FAKE_EVIDENCE/
    const safeCommand=(text,item)=>text.includes(item.marker)&&text.includes(item.suffix)&&!canaries.test(text)
    const rendered=[]
    for(const item of approvals) {
      const inboxRoot=mount(), drawerRoot=mount()
      const call=async method=>render(item,method)
      const inbox=createApprovalInboxView({container:inboxRoot,call})
      const drawer=createTaskDetailDrawer({container:drawerRoot,call})
      await inbox.refresh()
      await drawer.open(item.detail.task.id)
      const copy=[...inboxRoot.querySelectorAll('button')].find(el=>el.textContent==='复制命令')
      if(!copy) throw Error('Missing command copy button')
      copy.click()
      const drawerShowsCommand=safeCommand(drawerRoot.textContent,item)&&!canaries.test(drawerRoot.innerText)
      rendered.push([safeCommand(inboxRoot.innerText,item),drawerShowsCommand])
      inbox.destroy()
      drawer.destroy()
    }
    const root=mount()
    const view=createWorkbenchView({container:root,call:async method=>render(failure,method)})
    await view.refresh(failure.summary)
    const text=root.innerText
    view.destroy()
    return {rendered,copyCount:copies.length,copySafe:copies.every((copy,index)=>safeCommand(copy,approvals[index])),
      failureSafe:text.includes('AFTER_MULTILINE_TICK')&&text.includes('AFTER_PS_ESCAPE')&&
        text.includes('AFTER_COMMAND_CONTINUATION')&&!canaries.test(text)}
  }
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost')
    if(url.pathname==='/') {
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end('<!doctype html><body><script type="module">try{document.title=JSON.stringify(await ('+
        evaluate.toString()+')('+JSON.stringify(fixture).replaceAll('<','\\u003c')+'))}catch(e){document.title=e.message}\x3c/script>')
    } else if(/^\/(?:views\/)?[\w-]+\.js$/.test(url.pathname)) {
      res.setHeader('Content-Type','application/javascript')
      res.end(readFileSync(new URL('..'+url.pathname,import.meta.url)))
    } else res.writeHead(404).end()
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  try {
    const {stdout}=await promisify(execFile)(process.env.AO_TEST_BROWSER,[
      '--headless','--disable-gpu','--disable-background-networking','--no-first-run',
      '--user-data-dir='+join(dir,'chrome'),'--virtual-time-budget=2000','--dump-dom',
      'http://127.0.0.1:'+server.address().port+'/',
    ],{windowsHide:true,timeout:22000,maxBuffer:4*1024*1024})
    const title=stdout.match(/<title>(.*?)<\/title>/)?.[1]
    assert.ok(title?.startsWith('{'),title??'Chrome did not finish the R3 ACP checks')
    assert.deepEqual(JSON.parse(title),{rendered:fixture.approvals.map(()=>[true,true]),
      copyCount:fixture.approvals.length,copySafe:true,failureSafe:true})
  } finally {
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
}
