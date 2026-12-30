import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { snapshotFailure } from './m11-workspace.js'
import { checkedCommand, viewCommand, cleanText } from './bridge.mjs'
import { buildSnapshotSummary, snapshotWireViews } from '../src/snapshot-summary.ts'

test('快照业务错误保留摘要并识别 Electron 丢失错误码的超限消息', () => {
  const message = '摘要工单或待处理请求过多，无法生成安全大小的快照'
  assert.equal(snapshotFailure(Error('Error invoking remote method: ' + message)), message)
  assert.equal(snapshotFailure({code:'AO_SERVER_RESPONSE', message:'读取失败\nstack'}), '读取失败')
  assert.doesNotMatch(snapshotFailure({code:'AO_SERVER_RESPONSE',message:'拒绝 token=private-value'}),/private-value/)
  assert.equal(snapshotFailure(Error('ECONNRESET')), '')
})

test('主进程快照错误经过 Electron 消息包装后区分服务拒绝与传输中断', async () => {
  const source = await readFile(new URL('./main.cjs',import.meta.url),'utf8')
  const start = source.indexOf('  function handle(name,fn)')
  const end = source.indexOf('  function board(',start)
  assert.ok(start >= 0 && end > start)
  let invoke
  const handle = vm.runInNewContext(source.slice(start,end)+'\nhandle',{
    ipcMain:{handle(name,fn){assert.equal(name,'board:call');invoke=fn}},
    trusted:()=>({}), cleanText,
  })
  handle('board:call',async (_,method,code)=>{
    throw Object.assign(Error('计划读取失败 token=private-value Authorization: Bearer classified\n    at internal (private-file:1)'),{code})
  })
  for (const method of ['snapshot.summary','snapshot.delta']) {
    for (const code of ['AO_SERVER_RESPONSE','ECONNRESET']) {
      await assert.rejects(invoke({},method,code),error=>{
        assert.doesNotMatch(error.message,/private-value|classified|internal|private-file|[\r\n]/)
        const remote = Error("Error invoking remote method 'board:call': "+String(error))
        if (code === 'AO_SERVER_RESPONSE') assert.match(snapshotFailure(remote),/^计划读取失败 token=\[已隐藏\]/)
        else assert.equal(snapshotFailure(remote),'')
        return true
      })
    }
  }
})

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

test('narrow view reads redact credentials and preserve only the appropriate view fields', () => {
  const msg = 'https://user:fixture-url@example.test/path \x42earer fixture-bearer; apiKey="fixture-key" token=fixture-token secret=fixture-secret password=fixture-pass'
  const raw = {cursor:{epoch:'A',seq:9},epoch:'A',highWaterSeq:9,
    tasks:[{id:'T1',title:msg,token:'fixture-value'}],
    runs:[{id:'R1',privateKey:'fixture-value',accessTokenValue:'fixture-value',inputTokens:8}],
    recentEvents:[{seq:9,message:'\x2d----BEGIN OPENSSH PRIVATE KEY-----\nfixture-pem\n-----END OPENSSH PRIVATE KEY-----'}],
    pendingRequests:[{runId:'R1',requestId:'Q1',request:{options:['accept'],apiKey:'fixture-value'}}],
    graph:{modules:[JSON.parse('{"id":"M1","__proto__":{},"constructor":"fixture-value","authorization":"fixture-value"}')]},
    stages:[{id:'M1',title:'里程碑'}],counts:{tasks:1}}
  for (const method of ['snapshot.summary','snapshot.delta','snapshot.taskDetail','architecture.business']) {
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
  const stages = [{id:'M1',title:msg,token:'fixture-value'}], counts = {total:1}
  const ownership = {status:'managed'}
  const plan = viewCommand('milestones.state',{...raw,ownership,stages,counts})
  assert.deepEqual(Object.keys(plan).sort(),['counts','ownership','stages'])
  assert.deepEqual(plan.ownership,ownership)
  assert.deepEqual(plan.counts,counts)
  assert.equal(plan.stages[0].id,'M1')
  assert.match(plan.stages[0].title,/https:\/\/\[已隐藏\]@example\.test\/path/)
  assert.doesNotMatch(JSON.stringify(plan),/fixture-|__proto__|constructor|privateKey|authorization/)
  const old = viewCommand('milestones.state',{...raw,stages,counts})
  assert.deepEqual(Object.keys(old),['ownership'])
  assert.equal(old.ownership.status,'unknown')
  assert.doesNotMatch(JSON.stringify(old),/fixture-|stages|counts|里程碑/)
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
  const makeNode = () => ({hidden:false,disabled:false,textContent:'',title:'',dataset:{},setAttribute(){},append(){},after(){},
    closest:makeNode,querySelector:makeNode,querySelectorAll:()=>[],
    classList:{contains:()=>false,toggle(){},add(){},remove(){}},addEventListener(){},focus(){}})
  const element = id => {
    if (!elements.has(id)) elements.set(id,makeNode())
    return elements.get(id)
  }
  const context = {
    window:{matchMedia:()=>({matches:false,addEventListener(){}})},
    document:{getElementById:element,querySelector:element,querySelectorAll:()=>[],documentElement:{dataset:{},toggleAttribute(){}},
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
  let rolePrompt = '初始角色提示词', roleRevision = 1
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
    const tasks = [task], runs = [run]
    if (window.fixture.review) tasks.push({id:'T-review',title:'人工验收夹具',status:'review',revision:1})
    if (window.fixture.autoAdvancing) {
      tasks.push(
        {id:'T-auto-rev',title:'自动审查中夹具',status:'review',revision:1,workflow:[{id:'s1',moduleId:'review',status:'running'}]},
        {id:'T-rework-parent',title:'返工推进中夹具',status:'review',revision:1},
        {id:'T-rework-child',title:'返工 · 返工推进中夹具',sourceTaskId:'T-rework-parent',parentId:'T-rework-parent',status:'running',revision:1}
      )
    }
    if (id === 'A' && external) runs.push({id:'R-CLI',taskId:'T-CLI',profileId:'shared',status:'succeeded'})
    if (id === 'A' && external) tasks.push({id:'T-CLI',title:'外部 CLI 自动推单',status:'done',latestRunId:'R-CLI',revision:1})
    const bound = id === 'A' && !window.fixture.unboundExternal
    const externalMeta = id === 'A' && window.fixture.unboundExternal
      ? {harness:'codex',threadId:'ext-9',link:'codex://threads/ext-9',updatedAt:'2026-12-26T00:00:00Z'} : null
    const projectSupervisor = bound
      ? {threadId:'abc',harness:'codex',revision:2,nativeLink:'codex://threads/abc',concurrentNotice:window.fixture.notice}
      : (id === 'A' ? null : {nativeLink:null,concurrentNotice:window.fixture.notice})
    return {version:1,epoch:'epoch-'+id+epoch,highWaterSeq:seq,cursor:{epoch:'epoch-'+id+epoch,seq,taskOrder:[task.id]},
      supervisor:{lastExternalSupervisor:externalMeta,concurrentNotice:window.fixture.notice},
      project:{...target(id),permissionMode:'workspace-write',appDir:'C:/AO',supervisorControlRevision:4,
        policy:{strictSupervisorBinding:window.fixture.strict ?? false,
        lowQuotaPercent:10,quotaIntervalMs:60000,drainTimeoutMs:900000,harnessLimits:{}},
        supervisor:projectSupervisor},
      profiles:[{id:'shared',model:'compact-model',permissionMode:'workspace-write'}],plugins:[],
      modules:[{id:'M1',title:'模块一',kind:'optional',enabled:moduleEnabled,revision:7,
        prompt:'升级验收：保留模块提示词',trigger:'manual',profileId:''}],
      tasks:id === 'A' && removed ? [] : tasks,runs:id === 'A' && removed ? [] : runs,
      pendingRequests:requests,recentEvents:id === 'A' && seq >= 51 ? tail() : [],counts:{pendingRequests:requests.length}}
  }
  window.fixture = {calls,timers,delayDelta:false,failDelta:false,failSnapshot:false,
    notice:{at:new Date().toISOString(),windowMs:600000},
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
  window.board = {async copyText(text) { window.fixture.copied = text },
    async openSupervisor(selector) { window.fixture.jumped = selector },
    async call(method,params = {}) {
    const id = project, data = structuredClone(source(id))
    calls.push({id,method,params})
    if (method === 'policy.save') { window.fixture.strict=params.strictSupervisorBinding; return true }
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
      if (window.fixture.businessError) { window.fixture.businessError=false; throw Error("Error invoking remote method 'board:call': Error: [AO_SERVER_RESPONSE] 测试快照业务错误") }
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
        pendingRequests:data.pendingRequests,counts:data.counts,meta:{project:data.project,supervisor:data.supervisor},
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
    if (method === 'milestones.state') return {ownership:{status:'managed'},currentId:'M11',stages:[{id:'M11',title:'里程碑验收夹具',
      status:'进行中',tasks:[{id:'T-'+id,title:'定位 '+id,status:'running'}]}],counts:{total:1,inProgress:1}}
    if (method === 'cost.budget.state') return {projectId:id}
    if (method === 'module.save') {
      moduleEnabled = params.enabled !== false
      return {id:params.id,title:'模块一',kind:'optional',enabled:moduleEnabled,revision:(params.expectedRevision ?? 0)+1,
        prompt:params.prompt,trigger:params.trigger,profileId:params.profileId}
    }
    if (method === 'profiles.state') return {
      profiles:data.profiles,plugins:[],presets:[],rules:[],history:[],defaultProfileId:'shared',
      roles:[{id:'review',title:'代码审查',prompt:rolePrompt,revision:roleRevision,source:'默认'}]
    }
    if (method === 'role.save') {
      if (window.fixture.failRoleSave) throw Error('模拟角色保存失败')
      rolePrompt = params.prompt
      roleRevision++
      return true
    }
    if (method === 'task.create') {seq++;return true}
    throw Error('意外调用 '+method)
  }}
}

function compactEvidence() {
  const at = '2026-12-20T10:30:00.002Z'
  const task = {id:'T-proof',title:'已验收工单',kind:'worker',revision:7,status:'done',updatedAt:at}
  const run = {id:'R-proof',taskId:task.id,status:'succeeded',target:'main',commitHash:'e'.repeat(40),updatedAt:at}
  const data = {changed:true,taskRevision:6,runId:run.id,reviewedRevision:'a'.repeat(40)+'/'+'b'.repeat(40),
    historicalOnly:false,deliveryKey:'delivery',operationId:'publish',commit:run.commitHash,mergedTree:'f'.repeat(40),
    merged:'d'.repeat(40),targetRef:'refs/heads/main',oldRef:'c'.repeat(40),newRef:'d'.repeat(40),projectCommit:'d'.repeat(40)}
  const receipt = {seq:1,taskId:task.id,runId:run.id,type:'task.accepted',at,data}
  const base = buildSnapshotSummary({tasks:[task],runs:[run]})
  return {views:[...snapshotWireViews(base)].slice(-2),detail:{task,runs:[run],events:{items:[receipt]}}}
}

async function exercise(evidence) {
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
    check(nav('inbox-count').textContent==='1' && $('more-tools').hidden,'待办数或折叠初态异常')
    check(nav('supervisor').hidden && $('topbar-supervisor').hidden && $('supervisor-panel').hidden,'受管入口未隐藏')
    check(!$('topbar-jump-supervisor').hidden,'合法会话未显示')
    $('topbar-jump-supervisor').click()
    check(window.fixture.jumped?.expectedBindingRevision===2 && window.fixture.jumped?.expectedControlRevision===4 &&
      !Object.hasOwn(window.fixture.jumped,'expectedExternalThreadId'),'已绑定跳转参数错误')
    check(!$('concurrent-supervisor-notice').hidden,'并发提示未出现')
    $('dismiss-concurrent').click()
    check($('concurrent-supervisor-notice').hidden,'并发提示未关闭')
    $('more-toggle').click()
    check(!$('more-tools').hidden,'无法展开更多工具')
    $('more-toggle').click()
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
    window.fixture.businessError=true
    $('m11-refresh').click()
    await wait(()=>shows('测试快照业务错误',$('problem')),'没有显示快照业务错误')
    $('m11-refresh').click()
    await wait(()=>$('problem').hidden,'业务错误没有恢复')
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
    if (innerWidth < 1180) {
      check($('workbench').dataset.sidebar==='collapsed','小屏未默认折叠')
      $('sidebar-toggle').click()
    }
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
    check(!$('more-tools').hidden && nav('flow').getAttribute('aria-current')==='page','工具未自动展开')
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

    // 6. Workbench "+ 手动建单" opens create dialog
    const wbCreate = [...stage.querySelectorAll('button')].find(b=>b.textContent.includes('手动建单'))
    check(wbCreate && wbCreate.checkVisibility(),'工作台手动建单按钮不可见')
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
    check($('topbar-jump-supervisor').hidden,'无链接占位')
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
    const {createWorkbenchView} = await import('./views/workbench-view.js')
    for (const summary of evidence.views) {
      const container = document.createElement('div')
      const view = createWorkbenchView({container,call:async method =>
        method === 'snapshot.taskDetail' ? evidence.detail : {entries:[]}})
      try {
        await view.refresh(summary)
        view.selectTask(evidence.detail.task.id)
        await wait(()=>container.querySelector('.ao-pipeline__step:last-child')?.dataset.state === 'passed',
          '紧凑摘要丢失已合入凭证 compactHistory='+summary.compactHistory)
        check(container.querySelector('.ao-pipeline__step:last-child').textContent.includes('已合入 main @ddddddd'),
          '合入目标或提交显示错误')
      } finally { view.destroy() }
    }
    inboxDrawer.close()
    check($('concurrent-supervisor-notice').hidden,'同一项目忽略的提示再次出现')
    window.fixture.review=true
    window.fixture.autoAdvancing=true
    window.fixture.unboundExternal=true
    window.fixture.notice={at:new Date().toISOString(),windowMs:600000}
    window.fixture.unrelated()
    $('m11-refresh').click()
    await wait(()=>!$('concurrent-supervisor-notice').hidden,'新并发提示未出现')
    check(nav('inbox-count').textContent==='2' && $('topbar-approval-count').textContent==='2','自动推进工单未从待办排除或计数不同步')
    check(!$('topbar-jump-supervisor').hidden,'未绑定最近外部会话未显示跳转图标')
    window.fixture.jumped=null
    $('topbar-jump-supervisor').click()
    check(window.fixture.jumped?.expectedBindingRevision===0 && window.fixture.jumped?.expectedExternalThreadId==='ext-9' &&
      window.fixture.jumped?.expectedControlRevision===4,'未绑定外部会话跳转参数错误')
    openNav('inbox')
    await wait(()=>shows('人工验收夹具',stage) && stage.querySelector('.inbox-attention'),'一级待办缺少验收项')
    $('approvals').click()
    await wait(()=>shows('人工验收夹具',inboxDrawer),'铃铛缺少验收项')
    $('ao-inbox-drawer-close').click()
    window.fixture.notice={at:new Date(Date.now()-700000).toISOString(),windowMs:600000}
    window.fixture.unrelated()
    $('m11-refresh').click()
    await wait(()=>$('concurrent-supervisor-notice').hidden,'过期并发提示仍显示')
    $('topbar-open-supervisor').click()
    await wait(()=>$('topbar-open-supervisor-label').textContent==='✓ 已复制 6 行','无复制反馈')
    check(window.fixture.copied.split('\n').length===6,'复制行数错误')
    await delay(1550)
    check($('topbar-open-supervisor-label').textContent==='复制主控启动指令','复制反馈未复原')
    window.board.copyText=async()=>{throw Error('拒绝访问')}
    $('topbar-open-supervisor').click()
    await wait(()=>$('dialog').open && $('fields').querySelector('textarea[readonly]')?.value===window.fixture.copied,'降级失败')
    $('dialog').close()
    openNav('settings')
    await wait(()=>$('dialog').open && !$('settings-tabs').hidden && shows('严格主控绑定',$('fields')),'设置窗未挂载')
    function contrast(node) {
      const rgba = color => color.match(/[\d.]+/g).map(Number)
      const luminance = rgb => rgb.slice(0,3).reduce((sum,n,i) => {
        const v = n/255
        return sum + [0.2126,0.7152,0.0722][i]*(v<=0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4)
      },0)
      const foreground = luminance(rgba(getComputedStyle(node).color))
      let background = [0,0,0], remaining=1
      for (let el=node; el && remaining>0; el=el.parentElement) {
        const color=rgba(getComputedStyle(el).backgroundColor), alpha=color[3] ?? 1
        background=background.map((v,i)=>v+remaining*color[i]*alpha)
        remaining*=1-alpha
      }
      const back=luminance(background)
      return (Math.max(foreground,back)+0.05)/(Math.min(foreground,back)+0.05)
    }
    for (const theme of ['light','dark']) {
      if (document.documentElement.dataset.theme!==theme) $('theme-toggle').click()
      check(document.documentElement.dataset.theme===theme,'主题切换失败')
      // Measure the final palette while the application's theme transition guard is active.
      void document.documentElement.offsetWidth
      for (const node of [$('settings-project'),nav('profiles'),$('topbar-open-supervisor'),$('fields').querySelector('label'),$('dialog-actions').querySelector('.primary'),nav('inbox-count')])
        check(contrast(node)>=4.5,theme+' 对比度不足 '+node.id+' '+contrast(node))
      for (const node of [document.documentElement,$('baton-project-topbar'),$('workbench'),$('dialog'),$('fields')])
        check(node.scrollWidth<=node.clientWidth+1,theme+' 横向溢出 '+node.id+' '+node.scrollWidth+'/'+node.clientWidth)
    }
    openNav('profiles')
    await wait(()=>$('fields').querySelector('.profiles-manager') && pick('编辑提示词',$('fields')),'角色未挂载')
    let confirmCalls = 0
    window.confirm = () => { confirmCalls++; return false }
    pick('编辑提示词',$('fields')).click()
    const roleArea = await wait(()=>$('fields').querySelector('textarea'),'角色编辑框未出现')
    roleArea.value = '修改后的角色提示词'
    roleArea.dispatchEvent(new Event('input',{bubbles:true}))
    // 1. 保存失败保留脏标记：关闭仍弹出确认
    window.fixture.failRoleSave = true
    pick('保存提示词',$('fields')).click()
    await wait(()=>shows('模拟角色保存失败',$('fields')),'角色保存失败提示未出现')
    confirmCalls = 0
    const failedCancel = new Event('cancel',{cancelable:true})
    $('dialog').dispatchEvent(failedCancel)
    check(failedCancel.defaultPrevented && confirmCalls===1,'角色保存失败后关闭未保留脏标记确认')
    // 2. 保存成功后清除脏标记：直接切标签无误弹确认
    window.fixture.failRoleSave = false
    const retryArea = $('fields').querySelector('textarea')
    retryArea.value = '已保存的角色提示词'
    retryArea.dispatchEvent(new Event('input',{bubbles:true}))
    pick('保存提示词',$('fields')).click()
    await wait(()=>pick('编辑提示词',$('fields')) && shows('已保存的角色提示词',$('fields')),'角色保存后未返回列表')
    confirmCalls = 0
    $('settings-project').click()
    await wait(()=>shows('严格主控绑定',$('fields')),'角色保存后未能直接切标签')
    check(confirmCalls===0,'角色保存后切标签误弹未保存确认')
    // 3. 取消编辑返回列表后清除脏标记：直接切标签无误弹确认
    openNav('profiles')
    await wait(()=>pick('编辑提示词',$('fields')),'未切回角色标签')
    pick('编辑提示词',$('fields')).click()
    const cancelArea = await wait(()=>$('fields').querySelector('textarea'),'角色二次编辑框未出现')
    cancelArea.value = '取消前的临时修改'
    cancelArea.dispatchEvent(new Event('input',{bubbles:true}))
    pick('取消',$('fields')).click()
    await wait(()=>pick('编辑提示词',$('fields')),'取消编辑后未返回列表')
    confirmCalls = 0
    openNav('plugins')
    await wait(()=>shows('重新检测插件',$('fields')),'插件未挂载')
    check(confirmCalls===0,'角色取消编辑后切标签误弹未保存确认')
    $('settings-project').click()
    check(shows('严格主控绑定',$('fields')),'未返回项目与安全')
    $('dialog').dispatchEvent(new MouseEvent('click'))
    check(!$('dialog').open,'遮罩未关闭')
    openNav('settings')
    await wait(()=>$('dialog').open,'设置未重开')
    const strict=$('fields').querySelector('details input[type=checkbox]')
    strict.closest('details').open=true
    strict.click()
    window.confirm=()=>false
    const cancel=new Event('cancel',{cancelable:true})
    $('dialog').dispatchEvent(cancel)
    check(cancel.defaultPrevented,'未保存时 Esc 缺少确认')
    $('dialog-actions').querySelector('.primary').click()
    await wait(()=>window.fixture.strict===true && !$('dialog').open,'绑定策略未保存或未核实 '+$('form-error').textContent)
    report.textContent='通过'
  } catch (error) {
    report.textContent=[error.message,$('problem').textContent,$('connection').textContent].filter(Boolean).join(' | ')
  }
}

const browser = process.env.AO_TEST_BROWSER
for (const size of ['1024,640','1340,850']) test('Chromium mounts M11 under production CSP and exercises narrow reads, switching and idle mode '+size, {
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
  assets.set('/fixture.js','('+fixture.toString()+')();document.addEventListener("DOMContentLoaded",('+exercise.toString()+').bind(null,'+JSON.stringify(compactEvidence())+'));')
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
    '--no-first-run','--user-data-dir='+profile,'--window-size='+size,'--virtual-time-budget=45000','--dump-dom',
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
test('启动指令严格六行、清除路径控制字符并拒绝冲突或非法跳转',async () => {
  const {supervisorGuide,supervisorLink} = await import('./m11-workspace.js')
  const rawPath = "C:\r\n/$Budget/Bob's `n’repo\0"
  const lines = supervisorGuide({path:rawPath,appDir:'D:\t/ao\u2028'}).split('\n')
  assert.equal(lines.length,6)
  assert.equal(lines[1],"项目根目录：C:/$Budget/Bob's `n’repo")
  assert.equal(lines[2],'BatonOps 程序目录（含 ao.cmd）：D:/ao')
  assert.ok(lines[3].includes(".\\ao.cmd status --brief --project 'C:/$Budget/Bob''s `n’’repo'"))
  for (const nativeLink of ['file:///a','http://a','javascript:1','codex://a\nb','codex://a?b','dsh://a#b'])
    assert.equal(supervisorLink({project:{supervisor:{threadId:'a',harness:'codex',nativeLink}}}),null)
  const bound = {supervisor:{threadId:'abc',harness:'codex',nativeLink:'codex://threads/abc'}}
  assert.equal(supervisorLink({project:bound}),'codex://threads/abc')
  assert.equal(supervisorLink({project:{supervisor:{threadId:'abc',harness:'opencodex',nativeLink:'codex://threads/abc'}}}),'codex://threads/abc')
  assert.equal(supervisorLink({project:{supervisor:{threadId:'abc',harness:'dsh',nativeLink:'codex://threads/abc'}}}),null)
  assert.equal(supervisorLink({project:{supervisor:'legacy-abc'}}),null)
  assert.equal(supervisorLink({project:{supervisor:null},supervisor:{lastExternalSupervisor:{harness:'codex',threadId:'ext-1',link:'codex://threads/ext-1'}}}),'codex://threads/ext-1')
  assert.equal(supervisorLink({project:{supervisor:null},supervisor:{lastExternalSupervisor:{harness:'dsh',threadId:'a',link:'dsh://a'}}}),null)
  assert.equal(supervisorLink({project:{...bound,supervisorConflict:true}}),null)
  assert.equal(supervisorLink({project:{...bound,supervisorMigrationConflict:'迁移冲突'}}),null)
})
