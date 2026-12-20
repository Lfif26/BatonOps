import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {buildSnapshotSummary,buildSnapshotDelta,selectTaskDetail,snapshotCursor} from '../../src/snapshot-summary.ts'
import {createApprovalInboxView} from './approval-inbox-view.js'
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
    this.own = ''
  }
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
