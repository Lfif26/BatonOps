import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {buildSnapshotDelta, buildSnapshotSummary, selectTaskDetail, snapshotCursor} from '../../src/snapshot-summary.ts'
import {createProjectFlowView} from './project-flow-view.js'
import {createTaskDetailDrawer} from './task-detail-drawer.js'

const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve() }

class Element {
  constructor(doc,tag) {
    this.ownerDocument = doc
    this.tagName = tag
    this.children = []
    this.dataset = {}
    this.attributes = new Map()
    this.handlers = new Map()
    this.style = {setProperty:(key,value) => {
      assert.match(key,/^--_(?:x|y|w|h|zoom|share)$/)
      assert.ok(Number.isFinite(Number(value)))
    }}
    this.clientWidth = 900
    this.clientHeight = 500
    this.value = ''
    this.own = ''
  }
  set innerHTML(_value) { assert.fail('must not access HTML parser') }
  get innerHTML() { assert.fail('must not access HTML parser') }
  get textContent() { return this.own + this.children.map(child => child.textContent).join(' ') }
  set textContent(value) { this.replaceChildren(); this.own = String(value) }
  get isConnected() { return this.parent !== undefined }
  append(...values) { for (const value of values) { value.remove(); value.parent = this; this.children.push(value) } }
  replaceChildren(...values) { for (const child of [...this.children]) child.remove(); this.own = ''; this.append(...values) }
  remove() { if (this.parent) { const p = this.parent; p.children.splice(p.children.indexOf(this),1); this.parent = undefined } }
  setAttribute(key,value) {
    this.attributes.set(key,String(value))
    if (key === 'class') this.className = value
    if (key.startsWith('data-')) this.dataset[key.slice(5)] = String(value)
  }
  getAttribute(key) { return this.attributes.get(key) ?? null }
  hasAttribute(key) { return this.attributes.has(key) }
  toggleAttribute(key,enable = !this.hasAttribute(key)) {
    if (enable) this.attributes.set(key,'')
    else this.attributes.delete(key)
  }
  addEventListener(type,fn) {
    if (!this.handlers.has(type)) this.handlers.set(type,[])
    this.handlers.get(type).push(fn)
  }
  async fire(type,params = {}) {
    const event = {target:this,currentTarget:this,preventDefault() { event.defaultPrevented = true },...params}
    if (type === 'click' && this.disabled) return
    await Promise.all((this.handlers.get(type) ?? []).map(fn => fn(event)))
    // Native buttons use Enter/Space for activation.
    if (type === 'keydown' && event.key === 'Enter' && this.tagName === 'button' && !event.defaultPrevented) await this.fire('click')
    await flush()
  }
  focus() {
    this.ownerDocument.activeElement = this
    for (const handler of this.handlers.get('focus') ?? []) handler({currentTarget:this})
  }
  showModal() { this.open = true }
  close() {
    this.open = false
    for (const handler of this.handlers.get('close') ?? []) handler({currentTarget:this})
  }
  querySelectorAll(selector) {
    if (selector === 'th button') return findAll(this,row => row.tagName === 'button' && row.parent?.tagName === 'th')
    throw Error('Unexpected selector ' + selector)
  }
}
function mount() {
  const doc = {createElement:(tag) => new Element(doc,tag), createElementNS:(_ns,tag) => new Element(doc,tag)}
  return new Element(doc,'div')
}
function findAll(host,testFn) {
  const result = []
  function walk(el) {
    if (testFn(el)) result.push(el)
    for (const child of el.children) walk(child)
  }
  walk(host)
  return result
}
const one = (host,fn) => {
  const found = findAll(host,fn)
  assert.equal(found.length,1,'Expected exactly one visible matching element')
  return found[0]
}
const btn = (host,title) => one(host,el => el.tagName === 'button' && el.textContent === title && !el.hidden)
const hasClass = (el,cls) => String(el.className).split(' ').includes(cls)
const graphNode = (host,id) => one(host,el => el.dataset.taskId === id)
const stamp = '2026-12-04T10:00:00Z'
const sha1 = 'a'.repeat(40), sha2 = 'b'.repeat(40), sha3 = 'c'.repeat(40)
const rev1 = sha1 + '/' + sha2, rev2 = sha2 + '/' + sha3
const reqA = {requestId:'req-1',question:'核对操作范围',decisions:['accept','decline'],answerable:true}
const reqB = {requestId:'req-2',question:'选择颜色',options:['选项 A','选项 B'],answerable:true}
const title = '惰性文字 <任务> & 变更'
const task = (id,title,status,revision,dependencies = [],f = {}) => ({id,title,status,revision,dependencies,...f})
const run = (id,taskId,status,live,f = {}) => ({id,taskId,status,live,profile:{id:'P',name:'Windows Worker',adapter:'codex',model:'gpt-6.2'},...f})
const event = (seq,taskId,runId,type,message,data) => ({seq,taskId,runId,type,message,data,at:stamp})
function source() {
  return {
    epoch:'P-a', highWaterSeq:5, earliestAvailableSeq:1, project:{path:'C:\\Fixture', name:'Fixture'},
    tasks:[task('T-build','前置工单','done',1),task('T-run','活跃工单','running',4,['T-build']),
      task('T-approval','需审批工单','running',5,['T-build']),task('T-block','额度阻塞','blocked',2,['T-run']),
      task('T-review',title,'review',7,['T-build']),task('T-stopped','取消工单','cancelled',3)],
    runs:[run('R2','T-review','succeeded',false),run('R1','T-review','succeeded',false),
      run('R-a','T-approval','waiting_user',true,{pendingRequests:[reqA,reqB]}),
      run('R-b','T-block','quota_blocked',false,{cwd:'isolated',sessionId:'local'}),
      run('R-c','T-run','running',true)],
    events:[event(1,'T-review','R1','role.review.finished','审查完成',
      {roleId:'review',revision:rev1,childRunId:'review-1',targetHead:sha1,decision:'pass',evidence:['旧证据 R1']}),
    event(2,'T-review','R2','role.review.finished','审查完成',
      {roleId:'review',revision:rev2,childRunId:'review-2',targetHead:sha3,decision:'pass',evidence:['新证据 R2'],suggestions:['保持观察']}),
    event(3,'T-approval','R-a','approval','审批',{requestId:'req-1'}),
    event(4,'T-approval','R-a','user_input','问题',{requestId:'req-2'}),
    event(5,'T-block','R-b','quota.blocked','五小时窗口已用完',{resetAt:stamp})]
  }
}
const architecture = {
  version:1, root:'C:/Fixture', configured:true, configStatus:'loaded', unknownReasons:['夹具未核实部分源码'],
  graph:{version:1,head:sha3,source:'config',summary:{evidenceStatus:'partial',unknownReasons:['夹具未核实部分源码']},
    modules:[{id:'ui',name:'看板模块',description:'项目任务页',paths:['desktop/'],sourcePaths:['desktop/renderer.js'],
      declaredDependencies:['core'], observedDependencies:[{moduleId:'core',evidence:[{path:'desktop/renderer.js',line:2,targetPath:'src/core.ts'}]}],
      tasks:[{id:'T-review',title,status:'review'},{id:'T-block',title:'额度阻塞',status:'blocked'}],
      acceptedCommits:[{sha:sha1,taskIds:['T-build'],paths:['desktop/renderer.js'],declaredModule:false}],evidenceStatus:'verified',unknownReasons:[]},
    {id:'core',name:'服务模块',description:'Authorization: \x42earer SAMPLE-PRIVATE',paths:['src/'],sourcePaths:[],
      declaredDependencies:[],observedDependencies:[],tasks:[],acceptedCommits:[],evidenceStatus:'unknown',unknownReasons:['没有源码证据']}],
    edges:[{from:'ui',to:'core',kind:'observed',evidence:[{path:'desktop/renderer.js',line:2,targetPath:'src/core.ts'}],
      undeclared:false,cyclic:false}]}
}

function harness() {
  let input = source(), arch = architecture, mode = '', newest = rev2, answers = 0
  const calls = [], actions = []
  function detail({id, beforeSeq, limit}) {
    const res = selectTaskDetail(input,id,{beforeSeq,limit:limit ?? (mode === 'small_event_page' ? 2 : undefined)})
    return id === 'T-review' ? {...res,acceptancePlan:{runId:'R2',revision:rev2,targetHead:sha3},roleReviews:{history:[
      {roleId:'git',runId:'R2',childRunId:'git-2',revision:rev2,targetHead:sha3,decision:'pass',evidence:['独立 Git 证据']},
      {roleId:'git',runId:'R2',childRunId:'git-stale',revision:rev2,targetHead:sha1,decision:'pass',evidence:['旧目标证据']},
      {roleId:'git',runId:'R-b',childRunId:'git-unrelated',revision:rev2,targetHead:sha3,decision:'pass',evidence:['非本工单证据']}
    ]}} : res
  }
  const call = async (method,params) => {
    calls.push([method,params])
    if (method === 'snapshot.summary') {
      const summary = buildSnapshotSummary(input)
      return {...summary,cursor:snapshotCursor(summary)}
    }
    if (method === 'snapshot.delta') {
      if (mode === 'bad_delta') return {mode:'delta', epoch:'unusable'}
      const delta = buildSnapshotDelta(input,params.cursor)
      if (mode === 'bounded_delta' && delta.mode === 'full_rebuild') delta.reason = 'event_window_bounded'
      return {...delta,nextCursor:snapshotCursor(buildSnapshotSummary(input))}
    }
    if (method === 'architecture.business') return arch
    if (method === 'snapshot.taskDetail') {
      const data = detail(params)
      if (mode === 'changing_request' && ++answers === 2) data.runs[0].pendingRequests[0].question = '请求内容已改变'
      return data
    }
    if (method === 'watchdog.state') return {entries:params.taskId === 'T-block' ? [{
      taskId:'T-block',runId:'R-b',runStatus:'quota_blocked',live:false,
      structuredStatus:{quotaBlocked:{blocked:true,reason:'五小时窗口已用完',resetsAt:stamp}}
    }] : []}
    if (method === 'task.review') return {runId:mode === 'stale_review' ? 'R1' : 'R2',taskRevision:7,revision:newest,diff:'合成差异内容'}
    throw Error('Unexpected RPC ' + method)
  }
  return {call,calls,actions,
    onAction:async (method,params) => { actions.push([method,params]); return {applied:true} },
    mutate(fn) { input = fn(input) }, setArch(value) { arch = value }, setMode(value) { mode = value },
    setRevision(value) { newest = value }}
}

test('按需业务图与工单依赖：源码证据、关联工单、阻塞筛选和键盘打开真实详情', async () => {
  const h = harness(), host = mount()
  const original = globalThis.setInterval
  globalThis.setInterval = () => assert.fail('unexpected polling')
  try {
    const view = createProjectFlowView({container:host,call:h.call})
    await view.ready
    assert.deepEqual(h.calls.map(([key]) => key),['snapshot.summary'])
    assert.equal(graphNode(host,'T-run').dataset.status,'running')
    assert.equal(graphNode(host,'T-approval').dataset.status,'approval')
    assert.equal(graphNode(host,'T-block').dataset.status,'quota')
    await btn(host,'业务模块图').fire('click')
    assert.deepEqual(h.calls.map(([key]) => key),['snapshot.summary','architecture.business'])
    const module = one(host,el => hasClass(el,'ao-flow-module') && el.textContent.includes('看板模块'))
    const other = one(host,el => hasClass(el,'ao-flow-module') && el.textContent.includes('服务模块'))
    assert.equal(other.dataset.status,'unknown')
    await module.fire('click')
    assert.match(host.textContent,/桌面|看板模块/)
    assert.ok(host.textContent.includes(sha1))
    assert.ok(host.textContent.includes('额度阻塞'))
    await other.fire('click')
    assert.ok(host.textContent.includes('没有源码证据'))
    assert.doesNotMatch(host.textContent,/SAMPLE-PRIVATE/)
    await btn(host,'工单依赖图').fire('click')
    const first = graphNode(host,'T-run')
    first.focus()
    await first.fire('keydown',{key:'ArrowRight'})
    assert.equal(host.ownerDocument.activeElement,graphNode(host,'T-block'))
    const focus = one(host,el => el.tagName === 'label' && el.own === '关注')
    focus.children[0].value = 'blocked'
    await focus.children[0].fire('change')
    assert.equal(findAll(host,el => hasClass(el,'dep-node')).length,1)
    await graphNode(host,'T-block').fire('keydown',{key:'Enter'})
    assert.deepEqual(h.calls.slice(-2),[['snapshot.taskDetail',{id:'T-block'}],['watchdog.state',{taskId:'T-block'}]])
    assert.match(host.textContent,/五小时窗口已用完/)
    assert.match(host.textContent,/重置时间/)
    await btn(host,'关闭').fire('click')
    assert.equal(host.ownerDocument.activeElement,graphNode(host,'T-block'))
    await btn(host,'列表视图').fire('click')
    assert.match(host.textContent,/工单依赖列表/)
    view.destroy()
    assert.equal(host.children.length,0)
  } finally { globalThis.setInterval = original }
})

test('增量沿用服务游标；用量事件不重建节点和 SVG 线；epoch 变化诚实重建', async () => {
  const host = mount(), h = harness()
  const view = createProjectFlowView({container:host,call:h.call})
  await view.ready
  const taskButton = graphNode(host,'T-run')
  const edge = one(host,el => hasClass(el,'dep-edge') && el.dataset.from === 'T-run')
  h.mutate(current => ({...current,highWaterSeq:6,events:[...current.events,event(6,'T-run','R-c','usage','用量',{totalTokens:40})]}))
  await view.refresh()
  assert.equal(h.calls.at(-1)[0],'snapshot.delta')
  assert.equal(h.calls.at(-1)[1].cursor.seq,5)
  assert.equal(graphNode(host,'T-run'),taskButton)
  assert.equal(one(host,el => hasClass(el,'dep-edge') && el.dataset.from === 'T-run'),edge)
  h.mutate(current => ({...current,tasks:current.tasks.map(row => row.id === 'T-run' ? {...row,title:'活动改名工单'} : row)}))
  await view.refresh()
  assert.equal(h.calls.at(-1)[1].cursor.seq,6)
  assert.equal(graphNode(host,'T-run'),taskButton)
  assert.match(taskButton.textContent,/活动改名工单/)
  h.mutate(current => ({...current,epoch:'P-next',tasks:current.tasks.filter(row => row.id !== 'T-block')}))
  await view.refresh()
  assert.equal(findAll(host,el => el.dataset.taskId === 'T-block').length,0)
  await view.refresh()
  assert.equal(h.calls.at(-1)[1].cursor.epoch,'P-next')
  view.destroy()
})

test('大项目默认按当前里程碑聚焦，业务模块列表与边去重并按 4 泳道排序', async () => {
  const h = harness(), host = mount()
  const doneTasks = Array.from({length:30},(_,i) => task('T-old-'+i,'M05 · 历史工单 '+i,'done',1))
  h.mutate(cur => ({
    ...cur,
    milestones:{currentId:'M10',stages:[
      {id:'M05',title:'历史阶段',status:'已验收',taskIds:doneTasks.map(t => t.id)},
      {id:'M10',title:'当前阶段',status:'进行中',taskIds:['T-run','T-block']},
    ]},
    tasks:[...doneTasks, task('T-run','M10 · 进行中工单','running',4), task('T-block','M10 · 阻塞工单','blocked',2,['T-run'])],
  }))
  h.setArch({
    ...architecture,
    graph:{
      ...architecture.graph,
      modules:[
        {...architecture.graph.modules[1], lane:'infrastructure', category:8, icon:'cpu'},
        {...architecture.graph.modules[0], lane:'presentation', category:1, icon:'layout'},
      ],
      edges:[
        {from:'ui',to:'core',kind:'declared',evidence:'declared',undeclared:null,cyclic:false},
        {from:'ui',to:'core',kind:'observed',evidence:[{path:'desktop/renderer.js',line:2,targetPath:'src/core.ts'}],undeclared:false,cyclic:false},
      ]
    }
  })
  const view = createProjectFlowView({container:host,call:h.call})
  await view.ready
  assert.equal(findAll(host,el => hasClass(el,'dep-node')).length,2,'默认应只显示当前聚焦节点而非 32 个全堆第 0 层')
  await btn(host,'业务模块图').fire('click')
  assert.equal(findAll(host,el => hasClass(el,'ao-flow-edge-group')).length,1,'同对模块的 declared+observed 边应合并为 1 条')
  const lanes = findAll(host,el => hasClass(el,'ao-flow-lane')).map(el => el.textContent.trim())
  assert.deepEqual(lanes,['表现层','基础设施'])
  await btn(host,'列表视图').fire('click')
  const uiRow = findAll(host,el => el.tagName === 'tr').find(tr => tr.textContent.includes('看板模块'))
  assert.equal(uiRow.textContent.split('服务模块').length - 1,1,'列表视图下游模块名不得重复')
  view.destroy()
})

test('同 epoch 全重建立即或延迟刷新业务图；摘要回退也失效，但普通 usage 不重绘', async () => {
  const h = harness(), host = mount(), view = createProjectFlowView({container:host,call:h.call})
  const businessCalls = () => h.calls.filter(([method]) => method === 'architecture.business')
  const updateModule = (name, sha) => h.setArch({...architecture, graph:{...architecture.graph, modules:
    architecture.graph.modules.map(mod => mod.id !== 'ui' ? mod : {...mod,name,
      acceptedCommits:[{sha,taskIds:['T-build'],paths:['desktop/renderer.js']}]})}})
  const ageCursor = (after, stage) => {
    h.mutate(current => ({...current,earliestAvailableSeq:after,highWaterSeq:after + 1,events:[
      event(after,'T-build',null,'task.accepted',stage),
      event(after + 1,'T-run','R-c','usage','用量',{totalTokens:22})
    ]}))
  }
  const module = name => one(host,el => hasClass(el,'ao-flow-module') && el.textContent.includes(name))
  await view.ready
  await view.setView('business')
  assert.deepEqual(businessCalls(),[['architecture.business',{}]])
  h.setMode('bounded_delta')
  updateModule('看板 R2',sha2)
  ageCursor(8,'已验收 R2')
  await view.refresh()
  assert.deepEqual(businessCalls().at(-1),['architecture.business',{forceRefresh:true}])
  assert.equal(businessCalls().length,2)
  const r2 = module('看板 R2')
  await r2.fire('click')
  assert.ok(host.textContent.includes(sha2))
  const edge = one(host,el => hasClass(el,'dep-edge'))
  h.mutate(current => ({...current,highWaterSeq:10,
    events:[...current.events,event(10,'T-run','R-c','usage','用量',{totalTokens:31})]}))
  await view.refresh()
  assert.equal(businessCalls().length,2)
  assert.equal(module('看板 R2'),r2)
  assert.equal(one(host,el => hasClass(el,'dep-edge')),edge)

  await view.setView('tasks')
  updateModule('看板 R3',sha3)
  ageCursor(13,'已验收 R3')
  await view.refresh()
  assert.equal(businessCalls().length,2)
  await view.setView('business')
  assert.equal(businessCalls().length,3)
  await module('看板 R3').fire('click')
  assert.ok(host.textContent.includes(sha3))

  h.setMode('bad_delta')
  updateModule('摘要回退后的模块',sha1)
  await view.refresh()
  assert.deepEqual(h.calls.slice(-3).map(([method]) => method),['snapshot.delta','snapshot.summary','architecture.business'])
  assert.ok(module('摘要回退后的模块'))
  view.destroy()
})

test('重建时在途旧架构答复不得覆盖刚刷新的证据', async () => {
  const h = harness(), host = mount()
  let release, calls = 0
  const call = (method, params) => method === 'architecture.business' && ++calls === 1
    ? new Promise(resolve => { release = resolve }) : h.call(method,params)
  const view = createProjectFlowView({container:host,call})
  await view.ready
  const prior = view.setView('business')
  await flush()
  h.setArch({...architecture,graph:{...architecture.graph,modules:[
    {...architecture.graph.modules[0],name:'重建后的业务图'},architecture.graph.modules[1]
  ]}})
  h.mutate(current => ({...current,earliestAvailableSeq:10,highWaterSeq:10,
    events:[event(10,'T-build',null,'task.accepted','最新验收')]}))
  await view.refresh()
  assert.equal(calls,2)
  release(architecture)
  await prior
  assert.match(host.textContent,/重建后的业务图/)
  assert.doesNotMatch(host.textContent,/看板模块/)
  view.destroy()
})

test('无架构配置时明确留下未知原因和工单图、列表回退', async () => {
  const h = harness(), host = mount()
  h.setArch({...architecture,configured:false,configStatus:'missing',unknownReasons:['未配置业务模块']})
  const view = createProjectFlowView({container:host,call:h.call})
  await view.ready
  await view.setView('business')
  assert.match(host.textContent,/业务架构未知.*未配置业务模块/)
  assert.equal(findAll(host,el => hasClass(el,'ao-flow-module')).length,0)
  await btn(host,'工单依赖图').fire('click')
  assert.ok(graphNode(host,'T-build'))
  view.destroy()
})

test('抽屉区分审批与普通提问；回应重验请求，取消有显式确认和版本绑定', async () => {
  const h = harness(), host = mount(), drawer = createTaskDetailDrawer({container:host,call:h.call,onAction:h.onAction})
  await drawer.open('T-approval')
  assert.match(host.textContent,/审批 · 核对操作范围/)
  assert.match(host.textContent,/普通提问 · 选择颜色/)
  await btn(host,'拒绝').fire('click')
  assert.deepEqual(h.actions,[['run.answer',{id:'R-a',requestId:'req-1',value:'decline'}]])
  const select = one(host,el => el.tagName === 'select')
  select.value = '选项 B'
  await btn(host,'发送回答').fire('click')
  assert.deepEqual(h.actions.at(-1),['run.answer',{id:'R-a',requestId:'req-2',value:'选项 B'}])
  await btn(host,'取消 / 停止').fire('click')
  assert.equal(h.actions.length,2)
  await btn(host,'确认终止任务').fire('click')
  assert.deepEqual(h.actions.at(-1),['task.cancel',{id:'T-approval',expectedRunId:'R-a',expectedRevision:5}])
  drawer.destroy()
})

test('优先采信可信 kind；旧版只靠有界历史精确核实，绝不猜选项', async () => {
  const host = mount(), h = harness()
  h.setMode('small_event_page')
  h.mutate(input => {
    const taskId = 'T-approval', runId = 'R-a'
    const rows = [
      {requestId:'trusted',kind:'user_input',question:'可信提问',options:['可信回答']},
      {requestId:'old',kind:'unknown',question:'较早提问',options:['旧问题答案']},
      {requestId:'fake',question:'伪造选项',options:['accept','decline'],approval:true,type:'approval'},
      {requestId:'expired',kind:'approval',question:'过期审批',decisions:['accept'],expired:true},
      {requestId:'answered',kind:'approval',question:'已答复',decisions:['accept']}
    ]
    return {...input,runs:input.runs.map(item => item.id === runId ? {...item,pendingRequests:rows} : item),
      events:[
        event(2,taskId,runId,'user_input','旧问题原始事件',{id:'old'}),
        event(3,taskId,runId,'approval','已答复的原始事件',{requestId:'answered'}),
        event(4,taskId,'R-other','approval','错误 Run',{requestId:'fake'}),
        event(5,'T-other',runId,'approval','错误工单',{requestId:'fake'}),
        event(6,taskId,runId,'user.answered','已处理',{requestId:'answered'}),
        event(7,taskId,runId,'activity','最新活动')
      ]}
  })
  const drawer = createTaskDetailDrawer({container:host,call:h.call,onAction:h.onAction})
  await drawer.open('T-approval')
  assert.deepEqual(h.calls.filter(([method]) => method === 'snapshot.taskDetail').map(([,p]) => p.beforeSeq),[undefined,6])
  assert.match(host.textContent,/普通提问 · 可信提问/)
  assert.match(host.textContent,/普通提问 · 较早提问/)
  assert.match(host.textContent,/请求类型未知 · 伪造选项/)
  assert.doesNotMatch(host.textContent,/过期审批|已答复|允许一次/)
  const [trusted, old] = findAll(host,el => el.tagName === 'button' && el.textContent === '发送回答')
  assert.ok(trusted && old)
  one(old.parent,el => el.tagName === 'select').value = '旧问题答案'
  await old.fire('click')
  assert.deepEqual(h.actions,[['run.answer',{id:'R-a',requestId:'old',value:'旧问题答案'}]])

  // Reuse the same request ID and body on a new native turn after the user saw it.
  const current = findAll(host,el => el.tagName === 'button' && el.textContent === '发送回答').at(-1)
  one(current.parent,el => el.tagName === 'select').value = '旧问题答案'
  h.mutate(input => ({...input,runs:input.runs.map(item => item.id === 'R-a' ? {...item,nativeTurnId:'new-turn'} : item)}))
  await current.fire('click')
  assert.equal(h.actions.length,1)
  assert.match(host.textContent,/已变化或失效/)
  drawer.destroy()
})

function legacyQuestionFixture() {
  const h = harness(), host = mount()
  const taskId = 'T-approval', runId = 'R-a', requestId = 'old-question'
  const origin = event(2,taskId,runId,'user_input','旧普通问题',{requestId})
  const activity = seq => event(seq,taskId,runId,'activity','无关活动')
  const cursorCalls = () => h.calls.filter(([method]) => method === 'snapshot.taskDetail').map(([,params]) => params)
  h.setMode('small_event_page')
  function history(older = [origin]) {
    h.mutate(input => ({...input,runs:input.runs.map(run => run.id === runId ? {...run,pendingRequests:[
      {requestId,kind:'unknown',question:'旧普通问题',options:['旧问题答案'],answerable:true}
    ]} : run),events:[...older,activity(4),activity(5)]}))
  }
  function answerControls() {
    return findAll(host,el => el.tagName === 'button' &&
      ['发送回答','允许一次','拒绝','取消'].includes(el.textContent))
  }
  const drawer = createTaskDetailDrawer({container:host,call:h.call,onAction:h.onAction})
  return {h,host,drawer,taskId,runId,requestId,origin,history,cursorCalls,answerControls}
}

for (const type of ['user.answered','request.expired','request.cancelled','request.resolved']) {
  test(type + ' 在回翻页使残留旧普通问题不可答，提交前复核也拒绝', async () => {
    for (const idField of ['requestId','resolvedRequestId']) {
      const {h,host,drawer,taskId,runId,requestId,origin,history,cursorCalls,answerControls} = legacyQuestionFixture()
      try {
        const twoPages = [{id:taskId},{id:taskId,beforeSeq:4,limit:50}]
        history()
        await drawer.open(taskId)
        assert.deepEqual(cursorCalls(),twoPages)
        const stale = btn(host,'发送回答')
        one(stale.parent,el => el.tagName === 'select').value = '旧问题答案'

        history([origin,event(3,taskId,runId,type,'请求已终结',{[idField]:requestId})])
        await stale.fire('click')
        const label = type + '/' + idField
        assert.deepEqual(cursorCalls().slice(2),twoPages,label)
        assert.deepEqual(h.actions,[],label)
        assert.match(host.textContent,/已变化或失效/,label)

        await drawer.open(taskId)
        assert.deepEqual(cursorCalls().slice(4),twoPages,label)
        assert.equal(answerControls().length,0,label)
      } finally { drawer.destroy() }
    }
  })
}

test('回翻页中，早于起源的终态、其他请求或其他工单与 Run 不拦截当前旧问题', async () => {
  const {h,host,drawer,taskId,runId,requestId,origin,history,cursorCalls,answerControls} = legacyQuestionFixture()
  try {
    history([
      event(1,taskId,runId,'request.expired','早于起源',{requestId}),
      origin,
      event(3,taskId,runId,'request.cancelled','另一请求',{requestId:'other-request'}),
      event(3,taskId,'other-run','request.resolved','另一 Run',{requestId}),
      event(3,'other-task',runId,'user.answered','另一工单',{requestId})
    ])
    await drawer.open(taskId)
    assert.deepEqual(cursorCalls(),[{id:taskId},{id:taskId,beforeSeq:4,limit:50}])
    assert.equal(answerControls().length,1)
    const answer = btn(host,'发送回答')
    one(answer.parent,el => el.tagName === 'select').value = '旧问题答案'
    await answer.fire('click')
    assert.deepEqual(h.actions,[['run.answer',{id:runId,requestId,value:'旧问题答案'}]])
  } finally { drawer.destroy() }
})

test('与起源 seq 相同的同一请求终态优先，和回翻页内顺序无关', async () => {
  const {drawer,taskId,runId,requestId,origin,history,answerControls} = legacyQuestionFixture()
  try {
    const ended = event(origin.seq,taskId,runId,'request.expired','同 seq 终态',{requestId})
    for (const older of [[ended,origin],[origin,ended]]) {
      history(older)
      await drawer.open(taskId)
      assert.equal(answerControls().length,0)
    }
  } finally { drawer.destroy() }
})

test('旧历史最多追加三页；错误或重复游标及分页期间失效均无答复控件', async () => {
  for (const scenario of ['bounded','cursor','expired']) {
    const h = harness(), host = mount()
    const call = async (method, params) => {
      if (method !== 'snapshot.taskDetail') return h.call(method,params)
      const {id,beforeSeq} = params
      const detail = await h.call(method,params)
      const seq = (beforeSeq ?? 302) - 1
      const pending = {requestId:'unproven',question:'无可信证据',options:['accept','decline']}
      return {...detail,runs:detail.runs.map(item => ({...item,pendingRequests:[{
        ...pending, ...(scenario === 'expired' && beforeSeq ? {expired:true} : {})
      }]})),events:{items:[event(seq,id,'R-a','activity','普通运行')],
        hasMore:true,nextBeforeSeq:scenario === 'cursor' && beforeSeq ? beforeSeq : seq}}
    }
    const drawer = createTaskDetailDrawer({container:host,call,onAction:h.onAction})
    await drawer.open('T-approval')
    const detailCalls = h.calls.filter(([method]) => method === 'snapshot.taskDetail')
    assert.equal(detailCalls.length,scenario === 'bounded' ? 4 : 2,scenario)
    assert.ok(detailCalls.slice(1).every(([,params]) => params.limit === 50))
    assert.doesNotMatch(host.textContent,/允许一次|发送回答/)
    assert.deepEqual(h.actions,[])
    drawer.destroy()
  }
})

test('独立动作使用当前工单与 Run；历史 R1 不混作 R2，人工验收使用 task.review 返回的差异修订', async () => {
  const h = harness(), host = mount(), drawer = createTaskDetailDrawer({container:host,call:h.call,onAction:h.onAction})
  await drawer.open('T-review')
  assert.match(host.textContent,/当前版本证据.*新证据 R2.*历史或未核实版本.*旧证据 R1/)
  assert.match(host.textContent,/当前版本证据.*独立 Git 证据.*历史或未核实版本.*旧目标证据/)
  assert.doesNotMatch(host.textContent,/非本工单证据/)
  assert.match(host.textContent,/建议：保持观察/)
  assert.ok(host.textContent.includes(title))
  assert.equal(findAll(host,el => el.tagName === '任务').length,0)
  assert.equal(h.calls.some(([method]) => method === 'task.review'),false)
  await btn(host,'查看差异并验收').fire('click')
  assert.equal(h.actions.length,0)
  assert.match(host.textContent,/合成差异内容/)
  one(host,el => el.tagName === 'textarea').value = '已核实 R2'
  await btn(host,'通过验收').fire('click')
  assert.deepEqual(h.actions,[['task.accept',{id:'T-review',expectedRunId:'R2',expectedRevision:7,
    revision:rev2,summary:'已核实 R2'}]])
  await drawer.open('T-block')
  await btn(host,'恢复会话').fire('click')
  assert.deepEqual(h.actions.at(-1),['task.resume',{id:'T-block',expectedRunId:'R-b',expectedRevision:2,fromRunId:'R-b'}])
  await btn(host,'派发').fire('click')
  assert.deepEqual(h.actions.at(-1),['task.dispatch',{id:'T-block',expectedRunId:'R-b',expectedRevision:2}])
  drawer.destroy()
})

test('过期审批与错 Run 验收都不外发；异步旧工单响应不污染新抽屉', async () => {
  const h = harness(), host = mount()
  let held
  const call = (method,params) => method === 'snapshot.taskDetail' && params.id === 'T-stopped'
    ? new Promise(resolve => { held = resolve }) : h.call(method,params)
  const drawer = createTaskDetailDrawer({container:host,call,onAction:h.onAction})
  h.setMode('changing_request')
  await drawer.open('T-approval')
  await btn(host,'拒绝').fire('click')
  assert.match(host.textContent,/已变化或失效/)
  h.setMode('stale_review')
  const older = drawer.open('T-stopped')
  await drawer.open('T-review')
  held({task:{id:'T-stopped',title:'不应出现的旧响应'},runs:[],events:{items:[]}})
  await older
  assert.doesNotMatch(host.textContent,/不应出现的旧响应/)
  await btn(host,'查看差异并验收').fire('click')
  assert.match(host.textContent,/版本已变化/)
  assert.deepEqual(h.actions,[])
  drawer.destroy()
})

test('源文件没有动态 HTML 解析或浏览器定时轮询', () => {
  for (const file of ['project-flow-view.js','task-detail-drawer.js']) {
    const js = readFileSync(new URL(file,import.meta.url),'utf8')
    assert.doesNotMatch(js,/\b(?:innerHTML|outerHTML|insertAdjacentHTML|setInterval)\b/)
  }
})

test('跨阶段去重，版本收起仍保留 canonical 选择；搜索、状态、关注严格交集并能清空', async () => {
  const h = harness(), host = mount()
  h.mutate(cur => ({...cur,runs:[],events:[],tasks:[
    task('T-both','共用目标','blocked',1), task('T-only','独立目标','running',1),
    task('T-out','外组目标','blocked',1), task('T-other','独立条目','blocked',1),
  ],milestones:{currentId:'M12',groups:[
    {id:'v1',stageIds:['M10','M11'],defaultCollapsed:true},
    {id:'v1.1',stageIds:['M12'],defaultCollapsed:false},
  ],stages:[
    {id:'M10',status:'已验收',taskIds:['T-both'],tasks:[{id:'T-both'}]},
    {id:'M11',status:'进行中',taskIds:['T-only','T-other'],tasks:[{id:'T-both'}]},
    {id:'M12',status:'进行中',displayId:'M1',taskIds:['T-out']},
  ]}}))
  const view = createProjectFlowView({container:host,call:h.call})
  await view.ready
  const chip = key => one(host,el => el.dataset.msKey === key)
  const ids = () => findAll(host,el => hasClass(el,'dep-node')).map(el => el.dataset.taskId).sort()
  const input = label => one(host,el => el.tagName === 'label' && el.own === label).children[0]
  assert.match(chip('version:v1').textContent,/M10–M11 \(3\)/)
  assert.equal(chip('version:v1').getAttribute('aria-expanded'),'false')
  assert.match(chip('ms:M12').textContent,/M1（M12）/)
  await chip('ms:M12').fire('click')
  assert.deepEqual(ids(),['T-out'])
  chip('version:v1').focus()
  await chip('version:v1').fire('keydown',{key:'Enter'})
  assert.equal(host.ownerDocument.activeElement,chip('version:v1'))
  await chip('ms:M10').fire('click')
  assert.deepEqual(ids(),['T-both'])
  await chip('ms:M11').fire('click')
  assert.deepEqual(ids(),['T-both','T-only','T-other'])
  input('关键词').value = '目标'
  await input('关键词').fire('input')
  assert.deepEqual(ids(),['T-both','T-only'])
  input('状态').value = 'blocked'
  await input('状态').fire('change')
  assert.deepEqual(ids(),['T-both'])
  input('关注').value = 'attention'
  await input('关注').fire('change')
  assert.deepEqual(ids(),[])
  input('关注').value = 'blocked'
  await input('关注').fire('change')
  await chip('version:v1').fire('click')
  assert.match(chip('version:v1').textContent,/已选 M11/)
  assert.deepEqual(ids(),['T-both'])
  await chip('version:v1').fire('click')
  assert.equal(chip('ms:M11').getAttribute('aria-pressed'),'true')
  await btn(host,'清空筛选').fire('click')
  assert.deepEqual(ids(),['T-both','T-only','T-other','T-out'])
  for (const label of ['关键词','状态','关注']) assert.equal(input(label).value,'')
  view.destroy()
})

test('工单图、业务图连续 telemetry 只前移游标；混入审批、状态或依赖变化仍重绘', async () => {
  for (const mode of ['tasks','business']) {
    const h = harness(), host = mount()
    const view = createProjectFlowView({container:host,call:h.call,initialMode:mode})
    await view.ready
    const screen = one(host,el => el.dataset.graph === mode)
    let renders = 0
    const set = screen.setAttribute.bind(screen)
    screen.setAttribute = (name,value) => {
      if (name === 'aria-label') renders++
      set(name,value)
    }
    const tick = async change => {
      h.mutate(s => {
        const seq = ++s.highWaterSeq
        s.events.push(event(seq,'T-run','R-c',seq % 2 ? 'quota':'usage',seq % 2 ? 'Codex rate limit update':'Codex token usage'))
        s.runs.at(-1).updatedAt = String(seq)
        change?.(s)
        return s
      })
      await view.refresh()
    }
    await tick(); await tick(); await tick()
    assert.equal(renders,0)
    assert.deepEqual(h.calls.filter(([m])=>m==='snapshot.delta').map(([,p])=>p.cursor.seq),[5,6,7])
    await tick(s => {s.runs.at(-1).pendingRequests = [reqA]})
    assert.equal(renders,1)
    await tick(s => {s.runs.at(-1).status = 'failed'})
    assert.equal(renders,2)
    await tick(s => {s.tasks[1].dependencies = []})
    assert.equal(renders,3)
    view.destroy()
  }
})

test('M12-05a 抽屉分开展示历史发布补记与旧版普通验收',async()=>{
  const h=harness(),host=mount(),drawer=createTaskDetailDrawer({container:host,call:h.call,onAction:h.onAction})
  h.mutate(input=>({...input,events:[
    event(1,'T-review','R1','task.accepted','历史提交',{historicalOnly:true,projectCommit:sha1}),
    event(2,'T-review','R2','task.accepted','普通提交',{projectCommit:sha3})
  ]}))
  await drawer.open('T-review')
  assert.match(host.textContent,/历史发布补记（未验收当前工单） · 历史提交.*历史发布提交 SHA/)
  assert.doesNotMatch(host.textContent,/已记录验收 · 历史提交/)
  assert.match(host.textContent,/已记录验收 · 普通提交/)
})
