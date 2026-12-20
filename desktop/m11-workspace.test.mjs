import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { checkedCommand, viewCommand } from './bridge.mjs'

test('the five view reads accept only the declared shape and safe bounds', () => {
  const cursor = {epoch:'服务纪元',seq:Number.MAX_SAFE_INTEGER}
  const accepted = [
    ['snapshot.summary',{}],
    ['snapshot.summary',{recentEventLimit:1,previewLimit:16384}],
    ['snapshot.delta',{cursor,recentEventLimit:500,previewLimit:64}],
    ['snapshot.delta',{cursor:{epoch:'A',seq:3,taskRevisions:{'T-1':2},
      runFingerprints:{'R-1':'run-fingerprint'},taskFingerprints:{'T-1':'task-fingerprint'},
      recentEventFingerprints:{'1':'event-fingerprint'},taskOrder:['T-1'],runOrder:['R-1'],recentEventOrder:[1],
      metaFingerprint:'meta-fingerprint',countsFingerprint:'counts-fingerprint',requestsFingerprint:'requests-fingerprint'}}],
    ['snapshot.taskDetail',{id:'T-工单',beforeSeq:0,afterSeq:Number.MAX_SAFE_INTEGER,limit:200}],
    ['architecture.business',{forceRefresh:false}],
    ['milestones.state',{}],
  ]
  for (const [method,params] of accepted) {
    assert.deepEqual(checkedCommand(method,params),params)
    for (const bad of [null,[],true,'',new Date(),{...params,extra:true},
      {...params,constructor:{}},{...params,prototype:{}},
      {...params,...JSON.parse('{"__proto__":{"unsafe":true}}')},
      Object.create(params),{...params,[Symbol()]:false}]) {
      assert.throws(() => checkedCommand(method,bad),undefined,method)
    }
  }
  for (const cursor of [undefined,null,[],{}, {epoch:'x'}, {seq:0}, {epoch:'x',seq:-1},
    {epoch:'x',seq:0,taskOrder:['']}, {epoch:'x',seq:0,taskOrder:[1]},
    {epoch:'x',seq:0,taskOrder:new Array(1)},
    {epoch:'x',seq:0,taskRevisions:{a:1.5}}, {epoch:'x',seq:0,taskRevisions:[]},
    {epoch:'x',seq:0,runFingerprints:{a:1}}, {epoch:'x',seq:0,recentEventOrder:[-1]},
    {epoch:'x',seq:0,metaFingerprint:' '}, {epoch:'x',seq:0,unknownFingerprint:'x'},
    {epoch:'x',seq:0,taskRevisions:{get a() {return 1}}},
    JSON.parse('{"epoch":"x","seq":0,"taskRevisions":{"__proto__":1}}'),
    {epoch:'x',seq:1.5}, {epoch:'x',seq:2**53},
    {epoch:'x',seq:'0'}, {epoch:' ',seq:0}, {epoch:'x\n',seq:0},
    {epoch:'x',seq:0,constructor:0},{epoch:'x',seq:0,prototype:0},
    JSON.parse('{"epoch":"x","seq":0,"__proto__":null}')]) {
    assert.throws(() => checkedCommand('snapshot.delta',{cursor}))
  }
  for (const [method,cases] of [
    ['snapshot.summary',[{recentEventLimit:0},{recentEventLimit:501},{recentEventLimit:1.5},{previewLimit:63},{previewLimit:16385}]],
    ['snapshot.taskDetail',[{}, {id:''}, {id:12}, {id:'T\x7f'}, {id:'constructor'}, {id:'T',limit:0},
      {id:'T',limit:201},{id:'T',beforeSeq:-1},{id:'T',afterSeq:2**53},{id:'T',previewLimit:'64'}]],
    ['architecture.business',[{forceRefresh:'true'},{forceRefresh:1}]],
  ]) for (const params of cases) assert.throws(() => checkedCommand(method,params))
  assert.throws(() => checkedCommand('snapshot.summary',{get previewLimit() {assert.fail('read accessor')}}), /字段/)
  for (const write of ['architecture.publish','milestones.save','snapshot.update','watchdog.kill']) {
    assert.throws(() => checkedCommand(write,{}))
  }
})

test('all five view reads recursively redact credentials and preserve view fields', () => {
  const msg = 'https://user:fixture-url@example.test/path \x42earer fixture-bearer; apiKey="fixture-key" token=fixture-token secret=fixture-secret password=fixture-pass'
  const raw = {cursor:{epoch:'A',seq:9},epoch:'A',highWaterSeq:9,
    tasks:[{id:'T1',title:msg,token:'fixture-value'}],
    runs:[{id:'R1',privateKey:'fixture-value',accessTokenValue:'fixture-value',inputTokens:8}],
    recentEvents:[{seq:9,message:'\x2d----BEGIN OPENSSH PRIVATE KEY-----\nfixture-pem\n-----END OPENSSH PRIVATE KEY-----'}],
    pendingRequests:[{runId:'R1',requestId:'Q1',request:{options:['accept'],apiKey:'fixture-value'}}],
    graph:{modules:[JSON.parse('{"id":"M1","__proto__":{},"constructor":"fixture-value","authorization":"fixture-value"}')]},
    stages:[{id:'M1',title:'里程碑'}],counts:{tasks:1}}
  for (const method of ['snapshot.summary','snapshot.delta','snapshot.taskDetail','architecture.business','milestones.state']) {
    const view = viewCommand(method,raw)
    assert.doesNotMatch(JSON.stringify(view),/fixture-|__proto__|constructor|privateKey|authorization/)
    assert.deepEqual(view.cursor,raw.cursor)
    assert.equal(view.epoch,'A')
    assert.equal(view.highWaterSeq,9)
    assert.equal(view.tasks[0].id,'T1')
    assert.match(view.tasks[0].title,/https:\/\/\[已隐藏\]@example\.test\/path/)
    assert.deepEqual(view.runs,[{id:'R1',inputTokens:8}])
    assert.deepEqual(view.pendingRequests[0].request,{options:['accept']})
    assert.deepEqual(view.graph.modules,[{id:'M1'}])
    assert.deepEqual(view.stages,raw.stages)
    assert.deepEqual(view.counts,raw.counts)
  }
})

test('窄读 IPC 完全移除 OpenPGP 私钥装甲正文', () => {
  const marker = 'fixture-pgp-private-body'
  const armored = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'Version: GnuPG v2', '', marker, '=abcd',
    '-----END PGP PRIVATE KEY BLOCK-----'].join('\n')
  for (const method of ['snapshot.summary', 'snapshot.taskDetail']) {
    const view = viewCommand(method,{note:'before '+armored+' after',recentEvents:[{message:armored}]})
    const text = JSON.stringify(view)
    assert.doesNotMatch(text,/BEGIN PGP PRIVATE KEY BLOCK|END PGP PRIVATE KEY BLOCK|fixture-pgp-private-body/)
    assert.match(text,/before \[已隐藏\] after/)
  }
})

test('旧版主进程没有 window.projects 时引导页直接回到工作台且不读取列表', async () => {
  const code = await readFile(new URL('./onboarding.js',import.meta.url),'utf8')
  const elements = new Map()
  const events = []
  const makeNode = () => ({hidden:false,disabled:false,textContent:'',title:'',dataset:{},
    classList:{contains:()=>false,toggle(){},add(){},remove(){}},addEventListener(){},focus(){}})
  const element = id => {
    if (!elements.has(id)) elements.set(id,makeNode())
    return elements.get(id)
  }
  const context = {
    window:{matchMedia:()=>({matches:false,addEventListener(){}})},
    document:{getElementById:element,documentElement:{dataset:{},toggleAttribute(){}},
      dispatchEvent:event => {events.push(event);return true},addEventListener(){},createElement:makeNode},
    AOBatonIcons:{icon:makeNode,hydrateIcons(){}},
    CustomEvent,
    console,
  }
  vm.runInNewContext(code,context,{filename:'onboarding.js'})
  assert.equal(element('onboarding-window').hidden,true)
  assert.equal(element('workbench').hidden,false)
  assert.equal(element('baton-project-topbar').hidden,false)
  assert.equal(element('ob-skip-btn').disabled,true)
  assert.deepEqual(events.filter(event => event.type === 'ao:workbench').map(event => event.detail),[true])
})

test('真实 Core 的完整 SnapshotCursor 经窄读白名单往返后保持 unchanged', async t => {
  const { Core } = await import('../src/core.ts')
  const { Registry } = await import('../src/registry.ts')
  const root = await mkdtemp(join(tmpdir(),'ao-m11-core-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  execFileSync('git',['-c','core.fsmonitor=false','init','-q','-b','main',root],
    {env:{...env,GIT_CONFIG_NOSYSTEM:'1'},windowsHide:true})
  const core = new Core(root,new Registry())
  t.after(async () => {
    core.store.db.close()
    await rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  })
  const summary = await core.request('snapshot.summary',{})
  const view = viewCommand('snapshot.summary',summary)
  assert.ok(view.cursor && typeof view.cursor === 'object')
  const params = checkedCommand('snapshot.delta',{cursor:view.cursor})
  const delta = await core.request('snapshot.delta',params)
  assert.deepEqual({mode:delta.mode,unchanged:delta.unchanged},{mode:'delta',unchanged:true})
  assert.equal(delta.fromSeq,summary.highWaterSeq)
  assert.equal(delta.highWaterSeq,summary.highWaterSeq)
})

function fixture() {
  let project = 'A', epoch = 0
  let seq = 1
  let pending = true, external = false, questionVersion = 0
  let removed = false
  let moduleEnabled = true
  const calls = [], timers = []
  const timeout = window.setTimeout.bind(window)
  window.setTimeout = (fn,ms,...args) => {
    if (ms === 1500) timers.push(ms)
    return timeout(fn,ms,...args)
  }
  const target = id => ({id,name:'项目 '+id,path:'C:/synthetic/'+id,branch:'main',isGit:true})
  const question = {taskId:'T-A',runId:'R-A',requestId:'Q-A',kind:'user_input',question:'A 的问题',options:['继续']}
  const origin = {seq:3,type:'user_input',taskId:'T-A',runId:'R-A',data:{requestId:'Q-A'}}
  const tail = () => Array.from({length:50},(_,i) => {
    const n = seq - 49 + i
    if (n === 2) return {seq:n,type:'request.resolved',taskId:'T-CLI',runId:'R-old',data:{requestId:'old'}}
    if (n === 3) return origin
    if (n === window.fixture.terminalSeq) return {...origin,seq:n,type:'request.resolved'}
    return {seq:n,type:'usage',taskId:'T-CLI'}
  })
  const source = id => {
    const task = {id:'T-'+id,title:'工单 '+id,status:'running',revision:7}
    const run = {id:'R-'+id,taskId:task.id,status:'waiting_user',live:true,sessionId:'S-'+id,
      nativeTurnId:'turn-'+id,profile:{permissionMode:'workspace-write'}}
    const requests = id === 'A' && pending ? [{...question,question:questionVersion ? '同序号审批变化' : question.question}] : []
    const tasks = [task]
    if (id === 'A' && external) tasks.push({id:'T-CLI',title:'外部 CLI 自动推单',status:'queued',revision:1})
    return {version:1,epoch:'epoch-'+id+epoch,highWaterSeq:seq,cursor:{epoch:'epoch-'+id+epoch,seq,taskOrder:[task.id]},
      project:{...target(id),permissionMode:'workspace-write'},profiles:[],plugins:[],
      modules:[{id:'M1',title:'模块一',kind:'optional',enabled:moduleEnabled,revision:7,
        prompt:'升级验收：保留模块提示词',trigger:'manual',profileId:''}],
      tasks:id === 'A' && removed ? [] : tasks,runs:id === 'A' && removed ? [] : [run],
      pendingRequests:requests,recentEvents:id === 'A' && seq >= 51 ? tail() : [],counts:{pendingRequests:requests.length}}
  }
  window.fixture = {calls,timers,delayDelta:false,failDelta:false,failSnapshot:false,
    idle:true,
    restart() { epoch++; seq=51; this.idle=false },
    restoreA() { removed=false; pending=true; questionVersion=0 },
    resolveCurrent() { this.terminalSeq=seq=51 },
    unrelated() { seq++; this.idle=false },
    push() { external=true; seq++; this.idle=false },
    revise() { questionVersion++; this.idle=false },
    delaySnapshot:false,removeA() {removed = true;seq++}}
  window.projects = {
    list:async()=>({current:target(project),projects:[target('A'),target('B')],toolDir:'C:/synthetic/tool'}),
    switch:async id => {project=id;seq=1;return {reloaded:false}},
    probe:async()=>({plugins:[],profiles:[]}),
  }
  window.board = {async call(method,params = {}) {
    const id = project, data = structuredClone(source(id))
    calls.push({id,method,params})
    if (method === 'snapshot' && window.fixture.failSnapshot) throw Error('模拟完整快照读取失败')
    if (method === 'snapshot.summary') {
      if (params.recentEventLimit === 0 || params.previewLimit === 32) throw Error('越界复核')
      return {...data,modules:data.modules.map(module => {
        const {prompt, ...summaryModule} = module
        return summaryModule
      })}
    }
    if (method === 'snapshot.delta') {
      if (params.cursor.epoch !== data.epoch && epoch) return {mode:'full_rebuild',summary:data}
      if (!Number.isSafeInteger(params.cursor.seq) || params.cursor.epoch !== data.epoch ||
          params.cursor.seq > data.highWaterSeq) throw Error('游标跨项目或非法')
      if (window.fixture.outage) { window.fixture.outage=false; throw Error('离线') }
      if (window.fixture.idle) return {mode:'delta',epoch:data.epoch,fromSeq:params.cursor.seq,highWaterSeq:seq,unchanged:true}
      if (window.fixture.failDelta) {window.fixture.failDelta=false;throw Error('模拟增量中断')}
      if (window.fixture.delayDelta) {
        window.fixture.delayDelta = false
        await new Promise(resolve => {window.fixture.release = resolve})
      }
      return {mode:'delta',epoch:data.epoch,fromSeq:params.cursor.seq,highWaterSeq:data.highWaterSeq,
        changedTasks:data.tasks,changedRuns:data.runs,removedTaskIds:[],removedRunIds:[],
        taskOrder:data.tasks.map(task=>task.id),runOrder:data.runs.map(run=>run.id),
        recentEventOrder:data.recentEvents.map(e=>e.seq),newEvents:data.recentEvents.filter(e=>e.seq>params.cursor.seq),
        pendingRequests:data.pendingRequests,counts:data.counts,meta:{project:data.project},
        nextCursor:{epoch:data.epoch,seq:data.highWaterSeq,taskOrder:data.tasks.map(task=>task.id)}}
    }
    if (method === 'snapshot') {
      if (window.fixture.delaySnapshot) {
        window.fixture.delaySnapshot = false
        await new Promise(resolve => {window.fixture.releaseSnapshot = resolve})
      }
      return {...data,events:[]}
    }
    if (method === 'snapshot.taskDetail' && window.fixture.delayDetail) {
      window.fixture.delayDetail=false
      await new Promise(resolve=>{window.fixture.releaseDetail=resolve})
    }
    if (method === 'snapshot.taskDetail') return {task:data.tasks.find(t=>t.id===params.id),
      runs:data.runs.map(r=>({...r,pendingRequests:data.pendingRequests})),pendingRequests:data.pendingRequests,
      project:data.project,events:{items:seq>=51 ? [origin] : [],hasMore:false},highWaterSeq:seq}
    if (method === 'run.answer') {pending=false;seq++;return {applied:true}}
    if (method === 'architecture.business') return {configured:false,root:data.project.path}
    if (method === 'watchdog.state') return {readOnly:true,entries:[],counts:{longSilence:0,blocked:0,waitingUser:0}}
    if (method === 'milestones.state') return {currentId:'M11',stages:[{id:'M11',title:'里程碑验收夹具',
      status:'进行中',tasks:[{id:'T-'+id,title:'定位 '+id,status:'running'}]}],counts:{total:1,inProgress:1}}
    if (method === 'cost.budget.state') return {projectId:id}
    if (method === 'module.save') {
      moduleEnabled = params.enabled !== false
      return {id:params.id,title:'模块一',kind:'optional',enabled:moduleEnabled,revision:(params.expectedRevision ?? 0)+1,
        prompt:params.prompt,trigger:params.trigger,profileId:params.profileId}
    }
    if (method === 'task.create') {seq++;return true}
    throw Error('意外调用 '+method)
  },copyText:async()=>{}}
}

async function exercise() {
  const report = document.body.appendChild(document.createElement('output'))
  report.id = 'm11-result'
  const $ = id=>document.getElementById(id)
  const {calls,timers} = window.fixture
  const count = method => calls.filter(call => call.method===method).length
  const check = (value,message) => {if (!value) throw Error(message)}
  const delay = ms => new Promise(resolve=>setTimeout(resolve,ms))
  const wait = async (predicate,message) => {
    for(let tries=0;tries<100;tries++) {
      const value=predicate()
      if(value) return value
      await delay(30)
    }
    throw Error(message)
  }
  const stage = $('m11-stage')
  const nav = key=>$('nav-'+key)
  const inboxDrawer = $('ao-inbox-drawer')
  const pick = (text, root = stage) => [...root.querySelectorAll('button')].find(b=>b.textContent.trim()===text)
  const shows = (text, root = stage) => root.textContent.includes(text)
  const openNav = key => nav(key).click()
  const closeDrawer = () => stage.querySelector('dialog[open]')?.close()
  try {
    // 1. Default view is Opus 5.5 Workbench (Metrics + Queue + Inspector)
    await wait(()=>shows('工单 A') && stage.querySelector('.ao-wb-root') && stage.querySelector('.ao-inspector-head'),'默认工作台未挂载')
    check(!stage.hidden && $('m11-classic').hidden && nav('workbench').getAttribute('aria-current')==='page','默认工作台导航状态错误')
    check(!$('ao-sidebar').hidden && !$('ao-statusbar').hidden,'Opus 5.5 侧栏或状态栏不可见')
    check($('topbar-approval-count').textContent==='1' && !$('active-project-alert').hidden,'未同步顶栏审批')
    const inspector = stage.querySelector('.ao-inspector-head')
    const detailReads = count('snapshot.taskDetail'), watchdogReads = count('watchdog.state')
    await delay(3300)
    check(!count('snapshot') && !timers.length && count('snapshot.summary')===1 && count('snapshot.delta')===1,'空闲期应只有一次增量窄读')
    check(count('snapshot.taskDetail') === detailReads && count('watchdog.state') === watchdogReads &&
      stage.querySelector('.ao-inspector-head') === inspector,'空闲期重绘或重读详情')
    window.fixture.outage=true
    await wait(()=>$('create').disabled && $('topbar-open-supervisor').disabled,'断线没有停用入口')
    await delay(4200)
    check(!$('create').disabled && !$('topbar-open-supervisor').disabled && !$('bind').disabled &&
      stage.querySelector('.ao-inspector-head')===inspector,'连接恢复后按钮未恢复或重绘了详情')
    $('approvals').click()
    await wait(()=>shows('A 的问题', inboxDrawer),'局部刷新前缺少待办')
    window.fixture.push()
    const localRefresh = [...inboxDrawer.querySelectorAll('button')].find(b=>b.textContent.includes('刷新'))
    check(localRefresh,'未找到收件箱刷新')
    localRefresh.click()
    await wait(()=>shows('外部 CLI 自动推单'),'收件箱局部刷新吞掉了首页推单')
    check(calls.filter(c=>c.method==='snapshot.delta').slice(-2).every(c=>c.params.cursor.seq===1),'局部读取推进了共享游标')
    window.fixture.restart()
    const beforeRestart = count('snapshot.delta')
    await wait(()=>count('snapshot.delta')>beforeRestart,'未发生纪元重建')
    await delay(150)
    check(inboxDrawer.open && shows('A 的问题',inboxDrawer) && inboxDrawer.querySelector('input[type=radio]'),'重启后抽屉空白')
    $('ao-inbox-drawer-close').click()

    // 2. Sidebar collapse + Theme toggle
    $('sidebar-toggle').click()
    check($('workbench').dataset.sidebar==='collapsed','侧栏未折叠')
    $('sidebar-toggle').click()
    check($('workbench').dataset.sidebar==='expanded','侧栏未展开')
    $('theme-toggle').click()
    check(document.documentElement.dataset.theme==='dark','主题切换深色失败')
    $('theme-toggle').click()
    check(document.documentElement.dataset.theme==='light','主题切回浅色失败')

    // 3. Task Dependency Graph + Business Architecture direct Sidebar entries
    openNav('flow')
    await wait(()=>stage.querySelector('.ao-flow-nodes button') && shows('工单 A'),'任务依赖图未挂载')
    ;[...stage.querySelectorAll('.ao-flow-nodes button')].find(b=>b.textContent.includes('工单 A')).click()
    await wait(()=>stage.querySelector('dialog[open]') && shows('工单 ID'),'流程图抽屉未加载')
    closeDrawer()
    openNav('business')
    await wait(()=>count('architecture.business')===1,'业务架构未调用架构窄读')

    // 4. Topbar Bell opens Opus 5.5 right-side Approval Inbox Drawer
    $('approvals').click()
    await wait(()=>inboxDrawer.open && shows('A 的问题', inboxDrawer),'铃铛未打开右侧审批抽屉')
    window.fixture.revise()
    await wait(()=>shows('同序号审批变化',inboxDrawer),'已打开的收件箱未收到同序号变化')
    const answer = await wait(()=>[...inboxDrawer.querySelectorAll('input[type=radio]')].find(e=>e.value==='继续'),'审批与提问未提供选项')
    answer.focus()
    answer.click()
    const beforeEviction = count('snapshot.delta')
    window.fixture.unrelated()
    await wait(()=>count('snapshot.delta')>beforeEviction,'未触发 2…51 → 3…52 平移')
    await delay(80)
    check(answer.isConnected && answer.checked && document.activeElement===answer,'无关旧终态滑出时丢失选择或焦点')
    ;(await wait(()=>pick('发送回答', inboxDrawer),'未提供发送按钮')).click()
    const confirmed = await wait(()=>pick('确认发送回答', inboxDrawer),'未提供确认按钮')
    window.fixture.unrelated()
    const beforeUnrelated = count('snapshot.delta')
    await wait(()=>count('snapshot.delta')>beforeUnrelated,'没有读到无关工单变化')
    await delay(80)
    check(confirmed===pick('确认发送回答',inboxDrawer),'3…52 → 4…53 时当前问题起源滑出，不应丢失回答确认')
    confirmed.click()
    await wait(()=>count('run.answer')===1 && $('topbar-approval-count').hidden,'答复后未回读顶栏')
    check(calls.some(c=>c.method==='snapshot.summary' && c.params.recentEventLimit===1 && c.params.previewLimit===64),'复核未使用合法最小值')
    $('ao-inbox-drawer-close').click()
    check(!inboxDrawer.open,'审批抽屉未关闭')

    // 5. Watchdog, Milestones, Quota via Sidebar (all narrow reads, 0 full snapshots)
    openNav('watchdog')
    await wait(()=>shows('当前未观测到运行告警'),'Watchdog 未挂载')
    openNav('milestones')
    await wait(()=>shows('里程碑验收夹具') && shows('定位 A'),'里程碑未挂载')
    stage.querySelector('.gov-ms-task').click()
    await wait(()=>stage.querySelector('dialog[open]') && shows('工单 ID'),'里程碑关联工单未定位')
    closeDrawer()
    openNav('quota')
    await wait(()=>count('cost.budget.state') && stage.querySelector('.gov-mq-foot'),'额度费用未挂载')
    openNav('workbench')
    await wait(()=>!stage.hidden && stage.querySelector('.ao-wb-root') && shows('工单 A'),'未回到工作台')
    check(count('snapshot')===0,'所有视图切换触发了全量快照')
    const firstDelta = calls.find(call=>call.method==='snapshot.delta')
    check(firstDelta && Array.isArray(firstDelta.params.cursor.taskOrder),'增量请求丢失完整 SnapshotCursor')
    const narrowReads = count('snapshot.delta')+count('snapshot.summary')
    $('m11-refresh').click()
    await wait(()=>count('snapshot.delta')+count('snapshot.summary')>narrowReads,'工作台刷新未走窄读')
    check(count('snapshot')===0 && !timers.length,'主视图刷新触发了全量快照或 1.5s 轮询')

    // 6. Workbench "+ 新建任务" opens create dialog
    const wbCreate = [...stage.querySelectorAll('button')].find(b=>b.textContent.includes('新建任务'))
    check(wbCreate && wbCreate.checkVisibility(),'工作台新建任务按钮不可见')
    wbCreate.click()
    check($('dialog').open,'新建任务对话框未打开')
    $('dialog').close()

    // 7. Sidebar management dialog loads snapshot ONCE on demand without starting polling
    const modulePrompt = '升级验收：保留模块提示词'
    $('nav-architecture').click()
    await wait(()=>$('dialog').open && $('dialog-title').textContent==='项目架构','侧栏调度编排弹窗未打开')
    check(count('snapshot')===1,'打开调度编排未按需读取一次完整快照')
    check(!timers.length,'打开调度编排注册了 1.5s 轮询')
    ;(await wait(()=>$('fields').querySelector('.arch-node[data-node-id="M1"]'),'可选模块未出现')).click()
    let promptBox = await wait(()=>$('fields').querySelector('[data-arch-control="prompt"]'),'模块提示词控件未出现')
    check(promptBox.value===modulePrompt,'完整快照没有带回模块提示词')
    check($('fields').querySelector('[data-arch-control="enabled"]').checked,'模块初始启用状态错误')

    window.fixture.failSnapshot = true
    $('fields').querySelector('[data-arch-control="refresh"]').click()
    await wait(()=>$('fields').textContent.includes('刷新失败'),'完整快照失败没有提示刷新错误')
    check(count('snapshot')===2,'刷新失败没有尝试读取完整快照')
    promptBox = $('fields').querySelector('[data-arch-control="prompt"]')
    check(promptBox.value===modulePrompt,'完整快照失败后弹窗提示词被清空')
    const enabledBox = $('fields').querySelector('[data-arch-control="enabled"]')
    check(enabledBox.checked,'完整快照失败后模块开关被重置')
    enabledBox.click()
    check(!enabledBox.checked,'模块开关没有切换')
    $('fields').querySelector('[data-arch-control="save"]').click()
    await wait(()=>count('module.save')===1,'刷新失败后模块设置没有保存')
    const savedModule = calls.find(call=>call.method==='module.save')
    check(savedModule.params.prompt===modulePrompt,'完整快照失败后保存清空了提示词')
    check(savedModule.params.enabled===false,'模块开关值没有保存')
    await wait(()=>$('notice').textContent.includes('模块设置已保存'),'保存后没有回显')
    check(!timers.length,'模块保存注册了 1.5s 轮询')
    $('dialog').close()
    window.fixture.failSnapshot = false

    // 8. Delta fallback, entity removal, cross-project switch isolation, onboarding roundtrip
    const fullReads = count('snapshot')
    window.fixture.failDelta=true
    const summaries=count('snapshot.summary')
    $('m11-refresh').click()
    await wait(()=>count('snapshot.summary')===summaries+1,'增量失败未回退到窄读')
    await wait(()=>$('connection').classList.contains('online'),'回退后未恢复连接状态')
    check(count('snapshot')===fullReads,'增量回退触发了全量快照')
    window.fixture.removeA()
    const beforeVisible = count('snapshot.delta')
    document.dispatchEvent(new Event('visibilitychange'))
    await wait(()=>count('snapshot.delta')>beforeVisible && !shows('工单 A'),'增量未去掉已删除实体')
    window.fixture.delayDelta=true
    const beforeSwitch = count('snapshot')
    $('m11-refresh').click()
    await wait(()=>window.fixture.release,'未挂起旧项目增量')
    $('project-switcher-trigger').click()
    const switchB = await wait(()=>$('switcher-project-list').querySelector('button[aria-label="切换到 项目 B"]'),'未出现 B 切换入口')
    switchB.click()
    await wait(()=>shows('工单 B') && $('active-project-name').textContent==='项目 B','切换后未重新读取 B')
    window.fixture.release()
    await delay(100)
    check(shows('工单 B') && !shows('工单 A') && $('project-name').textContent==='项目 B','迟到 A 响应污染工作台')
    check(calls.find(c=>c.id==='B').method==='snapshot.summary','项目切换复用了 A 游标')
    $('project-switcher-trigger').click()
    await wait(()=>!$('project-switcher-popover').hidden,'切换器未打开')
    $('switcher-reopen-onboarding').click()
    check(!$('onboarding-window').hidden && !stage.querySelector('.ao-wb-root'),'引导页未销毁挂载视图')
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
    await wait(()=>shows('工单 B'),'关闭引导页未重建当前项目')
    check(count('snapshot')===beforeSwitch && !timers.length,'切换后启动了全量轮询')
    window.fixture.restoreA()
    window.fixture.delayDetail=true
    window.fixture.unrelated()
    $('m11-refresh').click()
    await wait(()=>window.fixture.releaseDetail,'未挂起 B 详情')
    $('project-switcher-trigger').click()
    ;(await wait(()=>$('switcher-project-list').querySelector('button[aria-label="切换到 项目 A"]'),'未找到项目 A')).click()
    await wait(()=>shows('工单 A') && $('active-project-name').textContent==='项目 A','未回到项目 A')
    $('approvals').click()
    await wait(()=>shows('A 的问题',inboxDrawer),'未读到 A 的问题')
    window.fixture.releaseDetail()
    await delay(150)
    check(shows('A 的问题',inboxDrawer) && inboxDrawer.querySelector('input[type=radio]'),'旧 B 详情污染 A 抽屉')
    window.fixture.resolveCurrent()
    await wait(()=>!inboxDrawer.querySelector('input[type=radio]') && shows('已解决',inboxDrawer),
      '新增的当前问题终态必须刷新抽屉，即便待办列表没变')
    report.textContent='通过'
  } catch (error) {
    report.textContent=[error.message,$('problem').textContent,$('connection').textContent].filter(Boolean).join(' | ')
  }
}

const browser = process.env.AO_TEST_BROWSER
test('Chromium mounts M11 under production CSP and exercises narrow reads, switching and idle mode', {
  skip:!browser,timeout:60000,
}, async t => {
  const assets = new Map()
  const desktop = new URL('./',import.meta.url)
  for (const dir of ['', 'views/']) {
    for (const name of await readdir(new URL(dir,desktop))) {
      if (/\.(js|css)$/.test(name)) assets.set('/'+dir+name,await readFile(new URL(dir+name,desktop),'utf8'))
    }
  }
  const index = await readFile(new URL('index.html',desktop),'utf8')
  assets.set('/index.html',index.replace('<script defer src="renderer.js"></script>',
    '<script defer src="fixture.js"></script><script defer src="renderer.js"></script>'))
  assets.set('/fixture.js','('+fixture.toString()+')();document.addEventListener("DOMContentLoaded",('+exercise.toString()+'));')
  const server = createServer((req,res)=>{
    const data=assets.get(req.url)
    if (!data) {res.writeHead(404).end();return}
    const type=req.url.endsWith('.js')?'text/javascript':req.url.endsWith('.css')?'text/css':'text/html'
    res.writeHead(200,{'Content-Type':type+'; charset=utf-8'}).end(data)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const profile = await mkdtemp(join(tmpdir(),'ao-m11-browser-'))
  const args = process.env.AO_TEST_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []
  const proc = spawn(browser,[...args,'--headless','--disable-gpu','--disable-extensions','--disable-background-networking',
    '--no-first-run','--user-data-dir='+profile,'--window-size=1340,850','--virtual-time-budget=45000','--dump-dom',
    'http://127.0.0.1:'+server.address().port+'/index.html'],{windowsHide:true})
  t.after(async()=>{
    if (proc.exitCode===null && proc.signalCode===null) proc.kill()
    await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  })
  let html='', diagnostics=''
  proc.stdout.setEncoding('utf8').on('data',chunk=>{html+=chunk})
  proc.stderr.setEncoding('utf8').on('data',chunk=>{diagnostics=(diagnostics+chunk).slice(-4000)})
  const [exitCode]=await once(proc,'close')
  assert.equal(exitCode,0,diagnostics)
  assert.equal(/<output id="m11-result">(.*?)<\/output>/.exec(html)?.[1],'通过',diagnostics)
})
