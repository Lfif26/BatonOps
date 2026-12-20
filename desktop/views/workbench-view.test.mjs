import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createWorkbenchView } from './workbench-view.js'

// Exercise the real inspector through its public refresh and evidence-tab click.
class Element {
  constructor(ownerDocument, tagName) {
    this.ownerDocument = ownerDocument
    this.tagName = tagName
    this.children = []
    this.dataset = {}
    this.handlers = {}
    this.attributes = {}
    this.scrollTop = 0
  }
  append(...items) { this.children.push(...items) }
  replaceChildren(...items) { this.children = items }
  set textContent(value) { this.replaceChildren(String(value)) }
  get textContent() { return this.children.map(item => typeof item === 'string' ? item : item.textContent).join('') }
  setAttribute(key, value) { this.attributes[key] = value }
  addEventListener(key, handler) { this.handlers[key] = handler }
  remove() {}
  get scrollHeight() { return 20 + this.all('ao-tl').length * 40 }
  getBoundingClientRect() { return { top: 100, bottom: 220 } }
  querySelectorAll(selector) {
    assert.equal(selector, '[data-seq]')
    return this.all('ao-tl').map((row, i) => {
      const top = 120 + i * 40 - this.scrollTop
      row.getBoundingClientRect = () => ({ top, bottom: top + 40 })
      return row
    })
  }
  all(cls) {
    return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all('*'))]
      .filter(el => cls === '*' || el.className === cls)
  }
}

async function inspector(roleReviews, { status = 'review', workflow = [] } = {}) {
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const container = doc.createElement('div')
  const task = { id: 'T-one', title: '测试', status, workflow }
  const view = createWorkbenchView({ container, call: async method => {
    if (method === 'snapshot.taskDetail') return { task, roleReviews, runs: [], events: { items: [] } }
    assert.equal(method, 'watchdog.state')
    return { entries: [] }
  } })
  await view.refresh({ tasks: [task], runs: [] })
  await new Promise(resolve => setImmediate(resolve))
  const steps = container.all('ao-pipeline__step').map(el => el.dataset.state)
  container.all('ao-tab').find(el => el.textContent === '交接与证据').handlers.click()
  const badges = container.all('ao-insp-run-row').map(row => {
    const tag = row.all('ao-tag')[0]
    return [tag.textContent, tag.dataset.tone]
  })
  view.destroy()
  return { steps: steps.slice(1, 3), badges }
}

const entry = (roleId, status) => ({
  roleId, status, decision: ['pass', 'changes', 'blocked'].includes(status) ? status : null,
})

test('旧快照按各自倒序历史第一条判定，显式 latest 优先于历史窗口', async () => {
  const history = [entry('git', 'pass'), entry('review', 'changes'), entry('git', 'changes'), entry('review', 'pass')]
  assert.deepEqual((await inspector({ history })).steps, ['rework', 'passed'])
  const latest = { review: entry('review', 'pass'), git: entry('git', 'changes') }
  assert.deepEqual((await inspector({ history, latest })).steps, ['passed', 'rework'])
  assert.deepEqual((await inspector({ history: [], latest })).steps, ['passed', 'rework'])
})

test('无裁定的尝试不沿用旧结论、父任务完成态或流程遗留状态', async () => {
  const workflow = [{ moduleId: 'review', status: 'accepted' }, { moduleId: 'git', status: 'changes_requested' }]
  for (const status of ['pending', 'superseded', 'failed', 'blocked']) {
    const history = [entry('review', status), entry('git', status), entry('review', 'pass'), entry('git', 'changes')]
    const { steps } = await inspector({ history }, { status: 'done', workflow })
    assert.deepEqual(steps, ['pending', 'pending'], status)
  }
  const { steps } = await inspector({ history: [entry('review', 'pending')] },
    { workflow: [{ moduleId: 'review', status: 'running' }, { moduleId: 'git', status: 'done' }] })
  assert.deepEqual(steps, ['active', 'passed'])
})

test('交接与证据展示六种准确徽章及其语义色', async () => {
  const history = ['pending', 'failed', 'superseded', 'blocked', 'changes', 'pass'].map(state => entry('review', state))
  assert.deepEqual((await inspector({ history })).badges, [
    ['等待结论', undefined], ['执行失败', 'red'], ['已替代', undefined],
    ['受阻', 'red'], ['要求返工', 'amber'], ['通过', 'green'],
  ])
})

const settle = () => new Promise(resolve => setImmediate(resolve))
const events = (...ids) => ids.map(seq => ({ seq, type: 'task.created', message: '事件' + seq }))

async function workbench(page, profile = { id: 'p' }) {
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const container = doc.createElement('div')
  const tasks = ['A', 'B'].map(id => ({ id, title: id, status: 'running', profileId: profile.id }))
  const runs = [{ id: 'r', taskId: 'A', status: 'running', profile }]
  const requests = []
  const view = createWorkbenchView({ container, call: async (method, args) => {
    if (method === 'watchdog.state') return { entries: [] }
    assert.equal(method, 'snapshot.taskDetail')
    requests.push(args)
    return { task: tasks.find(t => t.id === args.id), runs: runs.filter(r => r.taskId === args.id), events: await page(args) }
  } })
  const refresh = async highWaterSeq => {
    await view.refresh({ tasks, runs, profiles: [profile], highWaterSeq })
    await settle()
  }
  await refresh(1)
  const body = () => container.all('ao-panel__body').at(-1)
  const click = label => container.all('*').find(el => el.tagName === 'button' && el.textContent.startsWith(label)).handlers.click()
  const seqs = () => body().all('ao-tl').map(row => Number(row.dataset.seq))
  return { container, body, click, seqs, refresh, view, requests }
}

test('时间线区分可见、全量和未知总数，标记两种截断并过滤例行更新', async () => {
  let page = { totalCount: 99, visibleTotalCount: 82, hasMore: true, items: [
    { ...events(1)[0], truncated: true }, { ...events(2)[0], identityOmitted: true },
    { seq: 3, type: 'usage', message: 'Codex token usage' }, ...events(4),
  ] }
  const w = await workbench(() => page)
  w.click('时间线')
  const pager = w.body().all('ao-event-pages')[0]
  assert.equal(pager.attributes['aria-label'], '时间线分页')
  assert.match(pager.textContent, /已加载 3 .*加载更早事件/)
  assert.match(w.body().textContent, /已加载 3 \/ 共 82 条可见事件（总计 99 条）/)
  assert.deepEqual(w.seqs(), [4, 2, 1])
  assert.equal(w.body().all('ao-tag').filter(tag => tag.textContent === '已截断').length, 2)
  page = { ...page, totalCount: null, visibleTotalCount: null }
  await w.refresh(2)
  assert.match(w.body().textContent, /已加载 3 条事件，还有更早事件/)
  assert.doesNotMatch(w.body().textContent, /共|总计/)
  assert.equal(w.container.all('ao-tab')[1].textContent, '时间线')
  page = { items: [], visibleTotalCount: 0, totalCount: 0 }
  w.view.selectTask('B')
  await settle()
  assert.match(w.body().textContent, /已加载 0 \/ 共 0 条可见事件/)
  w.view.destroy()
})

test('翻页沿用服务游标，同单刷新保留历史及已耗尽状态，首个可见项偏移不变', async () => {
  let latest = [5, 6, 7, 8, 9]
  const w = await workbench(({ beforeSeq }) => beforeSeq
    ? { items: events(1, 2, 3, 5), hasMore: false }
    : { items: events(...latest), hasMore: true, nextBeforeSeq: 4 })
  w.click('时间线')
  w.body().scrollTop = 73
  w.click('加载更早事件')
  await settle()
  assert.equal(w.requests.at(-1).beforeSeq, 4)
  assert.equal(w.body().scrollTop, 73)
  latest = [7, 8, 9, 10, 11]
  await w.refresh(2)
  assert.equal(w.body().scrollTop, 153)
  assert.deepEqual(w.seqs(), [11, 10, 9, 8, 7, 6, 5, 3, 2, 1])
  assert.doesNotMatch(w.body().textContent, /加载更早事件/)
  w.body().scrollTop = 0
  latest.push(12)
  await w.refresh(3)
  assert.equal(w.body().scrollTop, 0)
  w.body().scrollTop = 77
  w.click('概览')
  w.click('时间线')
  assert.equal(w.body().scrollTop, 0)
  w.body().scrollTop = 77
  w.view.selectTask('B')
  await settle()
  assert.equal(w.body().scrollTop, 0)
  assert.equal(w.seqs().includes(1), false)
  w.view.destroy()
})

test('并发刷新与回翻不丢页；超过一页的突发增量先补缺口，不重复请求耗尽的历史', async () => {
  let resolve, latest = [4, 5, 6]
  const w = await workbench(({ beforeSeq }) => {
    if (beforeSeq === 4) return new Promise(done => { resolve = done })
    if (beforeSeq === 9) return { items: events(6, 7, 8), hasMore: true }
    return { items: events(...latest), hasMore: true }
  })
  w.click('时间线')
  w.click('加载更早事件')
  latest = [9, 10]
  await w.refresh(2)
  resolve({ items: events(1, 2, 3), hasMore: false })
  await settle()
  w.click('加载更早事件')
  await settle()
  assert.deepEqual(w.requests.map(r => r.beforeSeq), [undefined, 4, undefined, 9])
  assert.deepEqual(w.seqs(), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
  assert.doesNotMatch(w.body().textContent, /加载更早事件/)
  w.view.destroy()
})

test('任务卡、Worker 概览和运行历史仅呈现显式的配置强度与读写权限', async () => {
  for (const [permissionMode, expected] of [['read-only', '只读'], ['workspace-write', '可写']]) {
    const w = await workbench(() => ({ items: [] }), { id: 'p', name: '预设', adapter: 'codex', effort: 'high',
      permissionMode, bin: 'C:/private', home: '/private', token: 'secret', cookie: 'secret', apiKey: 'secret' })
    const label = '预设 · codex · high · ' + expected
    assert.ok(w.container.all('ao-task').every(card => card.textContent.includes('high · ' + expected) && card.all('ao-tag')[0].title === label))
    assert.ok(w.body().textContent.includes(label))
    w.click('运行历史')
    assert.ok(w.body().textContent.includes(label))
    assert.doesNotMatch(w.container.textContent, /private|secret|gpt-/)
    w.view.destroy()
  }
})

test('配置标签丢弃夹带本机路径或敏感赋值的分量，保留 provider/model、强度和权限', async () => {
  for (const name of ['本地（/Users/<demo>/.codex）', '本地 (/opt/demo)', '本地：/opt/demo', 'dir=/opt/demo',
    '本地 home=/opt/demo', 'cookie=DEMO_MARKER', 'API_KEY: DEMO_MARKER', 'bin=DEMO_MARKER',
    '本地 C:\\Demo\\bin', '本地 \\\\Demo\\share']) {
    const profile = { id: 'p', name, adapter: 'codex', model: 'provider/model', effort: 'high', permissionMode: 'read-only' }
    const w = await workbench(() => ({ items: [] }), profile)
    const label = 'codex · provider/model · high · 只读'
    const cards = w.container.all('ao-task')
    assert.equal(cards.length, 2)
    for (const card of cards) {
      assert.equal(card.all('ao-tag')[0].title, label)
      assert.deepEqual(card.title.split('\n'), [card.all('ao-task__title')[0].textContent, card.all('ao-task__id')[0].textContent, label])
      assert.ok(card.textContent.includes('high · 只读 · codex · provider/model'))
    }
    assert.ok(w.body().textContent.includes(label))
    assert.doesNotMatch(w.container.textContent, /demo|本地|cookie=|api_key:|bin=|dir=/i)
    w.click('运行历史')
    assert.ok(w.body().textContent.includes(label))
    assert.doesNotMatch(w.container.textContent, /demo|本地|cookie=|api_key:|bin=|dir=/i)
    assert.equal(profile.name, name)
    w.view.destroy()
  }
})

test('仅例行事件也可回翻，缺游标回退最旧 seq，重复页不再请求', async () => {
  const w = await workbench(() => ({ items: [{ seq: 7, type: 'usage', message: 'Codex token usage' }], hasMore: true }))
  w.click('时间线')
  assert.match(w.body().textContent, /已加载 0 条事件，还有更早事件/)
  w.click('加载更早事件')
  await settle()
  assert.equal(w.requests.at(-1).beforeSeq, 7)
  assert.doesNotMatch(w.body().textContent, /加载更早事件/)
  w.view.destroy()
})

test('R1：确认动作绑定原 Run 与修订；无关刷新保留差异说明，换目标即丢弃', async () => {
  const doc = { createElement:name=>new Element(doc,name), addEventListener(){},removeEventListener(){} }
  const container = doc.createElement('div')
  const writes = []
  let task = {id:'A',title:'甲',status:'running',revision:2}
  let run = {id:'R1',taskId:'A',status:'running',live:true}
  const view = createWorkbenchView({container,onAction:(...args)=>writes.push(args),call:async method => {
    if (method === 'task.review') return {revision:'tree-'+task.revision,runId:run.id,taskRevision:task.revision,diff:'test'}
    if (method === 'snapshot.taskDetail') return {task,runs:[run],events:{items:[]}}
    return {entries:[]}
  }})
  let seq = 0
  const draw = async () => {
    await view.refresh({tasks:[task],runs:[run],highWaterSeq:++seq})
    await settle()
  }
  const button = label=>container.all('*').find(e=>e.tagName==='button' && e.textContent===label)
  const input = () => container.all('*').find(e=>e.tagName==='textarea')
  await draw()
  button('终止').handlers.click()
  const old = button('确认终止')
  assert.ok(old)
  run = {...run,id:'R2'}
  await draw()
  assert.equal(button('确认终止'),undefined)
  old.handlers.click()
  button('补充指令').handlers.click()
  task = {...task,revision:3,status:'review'}
  await draw()
  assert.equal(button('发送补充指令'),undefined)
  button('要求修改').handlers.click()
  task = {...task,revision:4}
  await draw()
  assert.equal(button('确认退回修改'),undefined)
  assert.deepEqual(writes,[])
  button('查看差异并验收').handlers.click()
  await settle()
  input().value = '原始说明'
  input().handlers.input()
  await draw()
  assert.equal(input().value,'原始说明')
  task = {...task,revision:5}
  await draw()
  assert.equal(input().value,'')
  view.destroy()
})

test('同序号只重读选中任务的实体变化；Run、审批更新和新事件均保留时间线锚点', async () => {
  let ids = [1,2,3,4,5,6]
  const w = await workbench(() => ({ items: events(...ids), hasMore:false }))
  w.click('时间线')
  w.body().scrollTop = 74
  const task = {id:'A',title:'A',status:'running',profileId:'p'}
  const run = {id:'r',taskId:'A',status:'running',profile:{id:'p'}}
  const s = {tasks:[task],runs:[run],highWaterSeq:1,pendingRequests:[]}
  await w.view.refresh(s)
  assert.equal(w.requests.length,1)
  s.pendingRequests.push({taskId:'B',runId:'other',requestId:'q'})
  await w.view.refresh(s)
  assert.equal(w.requests.length,1)
  s.pendingRequests.push({runId:'r',requestId:'q',question:'核对'})
  await w.view.refresh(s)
  s.pendingRequests[1].question = '已变更'
  await w.view.refresh(s)
  run.live = false
  await w.view.refresh(s)
  task.revision = 2
  await w.view.refresh(s)
  assert.equal(w.requests.length,5)
  assert.equal(w.body().scrollTop,74)
  ids.push(7)
  await w.view.refresh({...s,highWaterSeq:2})
  assert.equal(w.body().scrollTop,114)
  assert.equal(w.requests.length,6)
  w.view.destroy()
})

test('工作台单飞增量：睡眠/恢复、手刷抢占、跨项目与纪元、退避停止和恢复，空闲不绘制', async t => {
  const { createM11Workspace } = await import('../m11-workspace.js')
  const handlers = {}, nodes = new Map(), timers = new Set(), calls = [], errors = [], published = []
  const doc = { hidden:false, createElement: name => new Element(doc,name),
    addEventListener(name,fn) { handlers[name] = fn }, removeEventListener(){}, querySelectorAll:()=>[],
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id,doc.createElement('div'))
      return nodes.get(id)
    } }
  const get = id => doc.getElementById(id)
  const scheduler = {
    setTimeout(fn,ms) { const timer = {fn,ms}; timers.add(timer); return timer },
    clearTimeout(timer) { timers.delete(timer) },
  }
  const tick = (ms = 20) => {
    assert.equal(timers.size,1)
    const [timer] = timers
    timers.delete(timer)
    assert.equal(timer.ms,ms)
    return timer.fn()
  }
  const old = globalThis.document
  globalThis.document = doc
  t.after(() => { if (old) globalThis.document = old; else delete globalThis.document })
  let state = {version:1,epoch:'a',project:{path:'A'},highWaterSeq:5,tasks:[{id:'T',title:'初始',status:'running'}],
    runs:[],pendingRequests:[],recentEvents:[]}
  const unchanged = ({epoch,seq}) => ({mode:'delta',epoch,fromSeq:seq,highWaterSeq:seq,unchanged:true})
  let delta = unchanged
  const workspace = createM11Workspace({ scheduler, intervalMs:20, onSummary:s=>published.push(s),
    onError:e=>errors.push(e.message),onLegacy:()=>calls.push('legacy'),
    call:async (method,params) => {
      calls.push(method)
      if (method === 'snapshot.summary') return state
      if (method === 'snapshot.delta') return delta(params.cursor)
      if (method === 'snapshot.taskDetail') return {task:state.tasks[0],events:{items:[]}}
      if (method === 'watchdog.state') return {entries:[]}
      throw Error(method)
    } })
  await workspace.start()
  assert.deepEqual(errors,[])
  const stage = get('m11-stage')
  const card = stage.all('ao-task')[0]
  assert.ok(card)
  calls.length = 0
  await tick(); await tick()
  assert.deepEqual(calls,['snapshot.delta','snapshot.delta'])
  assert.equal(stage.all('ao-task')[0],card)
  assert.equal(published.length,1)
  doc.hidden = true; handlers.visibilitychange()
  assert.equal(timers.size,0)
  doc.hidden = false; handlers.visibilitychange(); handlers.visibilitychange()
  await settle()
  assert.equal(calls.length,3)
  const changed = { ...unchanged({epoch:'a',seq:5}),unchanged:false,changedTasks:[{id:'N',title:'外部推单',status:'queued'}],
    removedTaskIds:[],changedRuns:[],removedRunIds:[],pendingRequests:[{taskId:'T',requestId:'q'}],counts:{} }
  delta = () => changed
  await tick()
  assert.match(stage.textContent,/外部推单/)
  assert.equal(get('nav-workbench-count').textContent,'1')
  assert.equal(calls.filter(x=>x==='snapshot.taskDetail').length,1)
  let release
  delta = () => new Promise(done => {release = done})
  const slow = tick()
  await settle()
  assert.equal(timers.size,0)
  const count = calls.length
  const manual = workspace.refresh()
  await settle()
  assert.equal(calls.length,count)
  delta = unchanged
  release({...changed,highWaterSeq:777})
  await Promise.all([slow,manual])
  assert.equal(published.at(-1).highWaterSeq,5)
  assert.equal(calls.length,count+1)
  delta = () => ({...changed,meta:{project:{path:'wrong'}}})
  await tick()
  assert.equal(published.length,2)
  assert.match(errors.pop(),/其他项目/)
  delta = () => ({...changed,fromSeq:0})
  state = {...state,epoch:'new',highWaterSeq:1}
  await tick(40)
  assert.equal(calls.at(-3),'snapshot.summary')
  assert.equal(published.at(-1).epoch,'new')
  delta = () => ({mode:'full_rebuild',summary:state})
  await tick(80); await tick(160)
  assert.match(errors.pop(),/暂停自动刷新/)
  assert.equal(timers.size,0)
  delta = unchanged
  await workspace.refresh()
  const summaries = calls.filter(m=>m==='snapshot.summary').length
  delta = () => { throw Error('offline') }
  for (const ms of [20,40,80,160]) await tick(ms)
  assert.equal(timers.size,0)
  assert.match(errors.pop(),/暂停自动刷新/)
  assert.equal(calls.filter(m=>m==='snapshot.summary').length,summaries)
  delta = unchanged
  handlers.visibilitychange(); await settle()
  delta = () => new Promise(done => {release = done})
  const oldProject = tick()
  await settle()
  workspace.reset()
  state = {...state,epoch:'B',project:{path:'B'}}
  await workspace.start()
  release(changed)
  await oldProject
  assert.equal(published.at(-1).project.path,'B')
  assert.equal(timers.size,1)
  workspace.reset()
  state = true
  await workspace.start()
  assert.equal(calls.at(-1),'legacy')
  assert.equal(timers.size,0)
  assert.ok(!calls.includes('snapshot'))
  workspace.reset()
})

test('失败、取消与受阻优先续跑最近有效工作树；另建需确认，修订变化撤销确认', async () => {
  const doc = {createElement:name=>new Element(doc,name),addEventListener(){},removeEventListener(){}}
  const container = doc.createElement('div'), writes = []
  const task = {id:'A',title:'甲',revision:1,profileId:'p'}
  const runs = [ {id:'lost',cwd:null},{id:'empty',sessionId:' '},{id:'live',status:'running'},
    {id:'recent'},{id:'older'} ].map(r=>({taskId:'A',status:'failed',cwd:'fixture',sessionId:'session',...r}))
  const view = createWorkbenchView({container,onAction:(...args)=>writes.push(args),call:async method =>
    method==='snapshot.taskDetail'?{task:{...task},runs,events:{items:[]}}:{entries:[]}})
  const button = label=>container.all('*').find(e=>e.tagName==='button' && e.textContent===label)
  const draw = async status=>{
    task.status=status;task.revision++
    await view.refresh({tasks:[{...task}],runs,profiles:[{id:'p',adapter:'codex'}],highWaterSeq:task.revision})
    await settle()
  }
  for(const status of ['failed','blocked','cancelled']) {
    await draw(status)
    assert.match(container.textContent,/未锁定型号/)
    const resume=button('续跑原会话（保留工作树）')
    assert.match(resume.className,/ao-btn--primary/)
    const alternative = button('全新派发（新会话）')
    assert.match(alternative.className,/ao-btn--fresh/)
    assert.doesNotMatch(alternative.className,/ao-btn--primary/)
    assert.equal(button('派发执行'),undefined)
    resume.handlers.click()
    await settle()
    assert.deepEqual(writes.pop(),['task.resume',{id:'A',expectedRunId:'lost',expectedRevision:task.revision,fromRunId:'recent'}])
  }
  const fresh=()=>button('全新派发（新会话）').handlers.click()
  fresh()
  assert.match(container.textContent,/将开启新会话，不在 recent 的原工作树继续。视接力策略可能带入既有改动/)
  assert.doesNotMatch(container.textContent,/空工作树/)
  const old=button('确认全新派发')
  button('取消').handlers.click()
  old.handlers.click()
  fresh()
  const stale=button('确认全新派发')
  await draw('failed')
  stale.handlers.click()
  assert.deepEqual(writes,[])
  fresh()
  const confirm=button('确认全新派发')
  confirm.handlers.click()
  confirm.handlers.click()
  await settle()
  assert.deepEqual(writes,[['task.dispatch',{id:'A',expectedRunId:'lost',expectedRevision:task.revision}]])
  await draw('queued')
  assert.match(button('派发执行').className,/ao-btn--primary/)
  runs.splice(3)
  await draw('failed')
  assert.match(button('派发执行').className,/ao-btn--primary/)
  view.destroy()
})

test('仅最新 Run 的摘要不能证实没有历史：读详情期间、失败与重试均不可误派',async()=>{
  for(const status of ['failed','blocked','cancelled']) {
    const doc={createElement:name=>new Element(doc,name),addEventListener(){},removeEventListener(){}}
    const container=doc.createElement('div'), writes=[]
    const task={id:'A',title:'甲',status,revision:2}
    const lost={id:'R2',taskId:'A',cwd:null,status:'lost'}
    const old={id:'R1',taskId:'A',cwd:'fixture',sessionId:'s1',status:'failed'}
    let rejectRead
    const first=new Promise((_,reject)=>{rejectRead=reject})
    let reading=first
    const view=createWorkbenchView({container,onAction:(...args)=>writes.push(args),
      call:async method=>method==='snapshot.taskDetail'?reading:{entries:[]}})
    const button=label=>container.all('*').find(e=>e.tagName==='button' && e.textContent===label)
    const pending=view.refresh({tasks:[task],runs:[lost],highWaterSeq:1})
    await settle()
    assert.ok(button('核实历史会话中…'))
    assert.equal(button('派发执行'),undefined)
    rejectRead(Error('fixture'))
    await pending
    await settle()
    assert.equal(button('派发执行'),undefined)
    reading={task,runs:[lost,old],events:{items:[]}}
    button('重新核实历史会话').handlers.click()
    await settle()
    assert.deepEqual(writes,[])
    button('续跑原会话（保留工作树）').handlers.click()
    await settle()
    assert.deepEqual(writes,[['task.resume',{id:'A',expectedRunId:'R2',expectedRevision:2,fromRunId:'R1'}]])
    view.destroy()
  }
})

test('M12-05a 时间线历史补记不使用验收绿标，普通验收不变',async()=>{
  const w=await workbench(()=>({items:[
    {seq:1,type:'task.accepted',message:'普通'},
    {seq:2,type:'task.accepted',message:'历史',data:{historicalOnly:true}},
  ]}))
  w.click('时间线')
  const [historical,current]=w.body().all('ao-tl')
  assert.match(historical.textContent,/历史补记 · 未验收当前工单/)
  assert.notEqual(historical.dataset.kind,'role')
  assert.equal(historical.all('ao-tag')[0].dataset.tone, 'amber')
  assert.equal(current.dataset.kind,'role')
  assert.doesNotMatch(current.textContent,/历史补记/)
  w.view.destroy()
})

function setupCopy(onCopyText) {
  const timers = new Map()
  const scheduler = {
    setTimeout(fn,ms) { timers.set(fn,ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  }
  const doc = { createElement:name=>new Element(doc,name), addEventListener(){}, removeEventListener(){} }
  const container = doc.createElement('div')
  const tasks = ['A','B'].map(id=>({id,title:id,status:'queued'}))
  const view = createWorkbenchView({container,onCopyText,scheduler,call:async (method,args)=>{
    if (method === 'watchdog.state') return {entries:[]}
    assert.equal(method,'snapshot.taskDetail')
    return {task:tasks.find(t=>t.id===args.id),runs:[],events:{items:[]}}
  }})
  const draw = (rows = tasks, project = {}, epoch = 'a') => view.refresh({tasks:rows,project,epoch,runs:[]})
  const byLabel = label => container.all('*').find(el=>el.attributes['aria-label']===label)
  const copy = () => byLabel('复制工单 ID').handlers.click()
  const close = () => byLabel('关闭提示')
  const prompt = () => container.all('*').find(el=>el.tagName==='button' && el.textContent==='复制外部主控提示词（推荐）')
  return {view,container,timers,tasks,draw,copy,close,prompt}
}

test('复制工单 ID：关闭、替换、4.5 秒自动收起，切换、自动改选、纪元变化及销毁均释放定时器',async()=>{
  const copied = []
  const w = setupCopy(value=>copied.push(value))
  await w.draw()
  await w.copy()
  assert.deepEqual(copied,['A'])
  assert.match(w.container.textContent,/已复制工单 ID：A/)
  assert.equal(w.close().tagName,'button')
  assert.equal(w.close().type,'button')
  assert.equal(w.close().disabled,false)
  const [first] = w.timers.keys()
  await w.copy()
  assert.equal(w.timers.has(first),false)
  first()
  assert.ok(w.close())
  assert.deepEqual([...w.timers.values()],[4500])
  w.close().handlers.click()
  assert.equal(w.timers.size,0)
  assert.equal(w.close(),undefined)
  await w.copy()
  const [expire] = w.timers.keys()
  expire()
  assert.equal(w.close(),undefined)
  assert.equal(w.timers.size,0)
  await w.copy()
  w.view.selectTask('B')
  assert.equal(w.timers.size,0)
  assert.equal(w.close(),undefined)
  await w.copy()
  await w.draw([w.tasks[0]])
  assert.equal(w.timers.size,0)
  await w.copy()
  await w.draw(w.tasks,{},'b')
  assert.equal(w.timers.size,0)
  await w.copy()
  w.view.destroy()
  assert.equal(w.timers.size,0)
})

test('复制乱序、拒绝及切换工单后迟到的结果不会误报成功或泄露错误',async()=>{
  let resolve
  const w = setupCopy(id=>id==='A' ? new Promise(done=>{resolve=done}) : Promise.reject(Error('PRIVATE_FIXTURE')))
  await w.draw()
  const pending = w.copy()
  w.view.selectTask('B')
  await w.copy()
  resolve()
  await pending
  assert.match(w.container.textContent,/复制工单 ID 失败/)
  assert.doesNotMatch(w.container.textContent,/已复制工单 ID|PRIVATE_FIXTURE/)
  w.view.selectTask('A')
  const late = w.copy()
  w.view.destroy()
  resolve()
  await late
  assert.equal(w.timers.size,0)
})

test('外部主控入口只复制当前项目路径和授权说明，缺失或非法路径使用占位，不派单',async()=>{
  const copied = []
  const w = setupCopy(value=>copied.push(value))
  const path = 'D:\\示例 项目\\alpha'
  for (const project of [{path,supervisor:{credential:'PRIVATE_FIXTURE'}},{path:'/sample/beta'},{},{path:'bad\ntext'}]) {
    await w.draw([],project)
    assert.match(w.container.textContent,/外部原生窗口.*ao\.cmd.*看板内受管主控.*不具备通用写权限/s)
    await w.prompt().handlers.click()
    const text = copied.at(-1)
    assert.ok(text.includes('项目根目录：'+(project.path && !project.path.includes('\n') ? project.path : '{{项目路径}}')))
    assert.equal(text,readFileSync(new URL('../../主控创建提示词.txt',import.meta.url),'utf8').trim().replaceAll('\r\n','\n')
      .replace('{{项目路径}}',()=>project.path && !project.path.includes('\n') ? project.path : '{{项目路径}}'))
    assert.match(text,/BatonOps路径.*ao\.cmd.*--project.*CODEX_THREAD_ID.*绑定.*本地合入.*dispatch.*推送远端.*必须停下等我确认/s)
    assert.doesNotMatch(text,/PRIVATE_FIXTURE|bad\ntext/)
    assert.match(w.container.textContent,/已复制/)
  }
  assert.equal(copied.length,4)
  await w.draw()
  assert.equal(w.prompt(),undefined)
  w.view.destroy()
  const unavailable = setupCopy()
  await unavailable.draw([])
  assert.equal(unavailable.prompt().disabled,true)
  unavailable.view.destroy()
  const failed = setupCopy(()=>{throw Error('PRIVATE_FIXTURE')})
  await failed.draw([])
  await failed.prompt().handlers.click()
  assert.match(failed.container.textContent,/复制失败/)
  assert.doesNotMatch(failed.container.textContent,/已复制|PRIVATE_FIXTURE/)
  failed.view.destroy()
})
