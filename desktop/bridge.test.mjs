import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs, { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import vm from 'node:vm'
import { checkedOnboardingRoles, saveOnboardingRoles, boundSupervisorTarget, checkedCommand, cleanText, CloseMonitor, drainComplete, nativeThread, probeCliAuthReadOnly, projectClient, projectPath, RecentProjects, viewCommand, viewSnapshot } from './bridge.mjs'
import { openSupervisorRoute } from './intervention-main.mjs'

const fixtureAuthorization = ['Bearer', 'fixture-token'].join(' ')
const fixtureThread = id => 'codex://threads/' + id

test('预加载入口把看板复制的文本交给主进程', async () => {
  const source = await readFile(new URL('preload.cjs', import.meta.url), 'utf8')
  const invokes = []
  let exposed
  vm.runInNewContext(source, {
    require(name) {
      assert.equal(name, 'electron')
      return {
        contextBridge: {exposeInMainWorld(name, api) { exposed = {name, api} }},
        ipcRenderer: {invoke: async (...args) => { invokes.push(args); return 'copied' }},
      }
    },
  })
  assert.equal(exposed.name, 'board')
  assert.equal(await exposed.api.copyText('外部 AI 问题与材料'), 'copied')
  await exposed.api.openSupervisor({historyId:'bound:codex:archived'})
  await exposed.api.openSupervisor()
  assert.deepEqual(invokes, [
    ['board:copy-text', '外部 AI 问题与材料'],
    ['board:open-supervisor', {historyId:'bound:codex:archived'}],
    ['board:open-supervisor', undefined]
  ])
})

test('工单写操作透传冻结的 Run 和任务修订，过期响应保留给按钮', () => {
  const target = {id:'T',expectedRunId:'R1',expectedRevision:3}
  for (const [method,input] of [
    ['task.cancel',{}], ['task.steer',{text:'补充要求'}], ['task.changes',{message:'退回'}],
    ['task.pause',{}], ['task.dispatch',{}], ['task.resume',{fromRunId:'R0'}],
    ['task.verify',{revision:'head/tree',summary:'复核',passed:true}], ['task.accept',{revision:'head/tree',summary:'验收'}]
  ]) {
    assert.deepEqual(checkedCommand(method,{...input,...target,force:true}),{...input,...target})
    assert.throws(() => checkedCommand(method,{...input,...target,expectedRunId:false}))
    assert.throws(() => checkedCommand(method,{...input,...target,expectedRevision:'3'}))
    assert.deepEqual(viewCommand(method,{outcome:'stale',stale:true,reason:'目标变化',internal:'fixture'}),
      {outcome:'stale',stale:true,reason:'目标变化'})
  }
  assert.deepEqual(checkedCommand('task.cancel',{id:'T',expectedRunId:null}),{id:'T',expectedRunId:null})
})

test('桌面桥按原值传递合法验收见证，拒绝非法值并保留旧调用', () => {
  const input = {id:'T',revision:'head/tree',summary:'验收',expectedRunId:'R',expectedRevision:3}
  const approval = 'Ab09'.repeat(16)
  assert.deepEqual(checkedCommand('task.accept',input),input)
  assert.deepEqual(checkedCommand('task.accept',Object.assign(Object.create({approval}),input)),input)
  assert.deepEqual(checkedCommand('task.accept',{...input,approval,targetBranch:'other',force:true}),{...input,approval})
  for (const invalid of [undefined,null,false,42,{},[approval],'','z'.repeat(64),
    approval.slice(1),approval+'a',' '+approval,approval+' ','\n'+approval,approval+'\n',
    approval+'\r\n',approval+'\u2028',approval.slice(0,-1)+'\0']) {
    assert.throws(() => checkedCommand('task.accept',{...input,approval:invalid}),/approval/)
  }
})

test('桌面复核按字段投影验收见证，脱敏分支并维持旧目标隔离', () => {
  const original = {diff:'Bearer [已隐藏]',revision:'head/tree',runId:'R',taskRevision:3,truncated:true}
  const approval = 'aB'.repeat(32)
  const raw = {...original,diff:fixtureAuthorization,targetBranch:'fixture/token=display-fixture',
    targetHead:'f'.repeat(40),approval,sessionToken:'hidden-fixture',internal:'hidden-fixture'}
  assert.deepEqual(viewCommand('task.review',raw),{...original,targetBranch:'fixture/token=[已隐藏]',targetHead:raw.targetHead,approval})
  assert.deepEqual(viewCommand('task.review',{...raw,targetHead:'e'.repeat(64)}),
    {...original,targetBranch:'fixture/token=[已隐藏]',targetHead:'e'.repeat(64),approval})
  assert.deepEqual(viewCommand('task.review',{...raw,stale:true}),{stale:true})
  for (const [targetHead,invalidProof] of [['f'.repeat(39),false],['f'.repeat(65),{}],
    ['f'.repeat(40)+'\n',approval+'\n'],['f'.repeat(39)+'\0','g'.repeat(64)],[null,undefined]]) {
    assert.deepEqual(viewCommand('task.review',{...raw,targetBranch:{value:'fixture'},targetHead,approval:invalidProof}),original)
  }
})

test('总控路由保留空生命周期的修订号、严格校验版本并返回请求结果', () => {
  const state = {current:null,history:[],summary:{},bindingRevision:8,controlRevision:9}
  assert.deepEqual(viewCommand('supervisor.state',state),state)
  const snapshot = viewCommand('snapshot',{project:{supervisor:{revision:8},supervisorControlRevision:9},tasks:[]})
  assert.equal(snapshot.project.supervisor.revision,8)
  assert.equal(snapshot.project.supervisorControlRevision,9)
  for (const method of ['supervisor.start','supervisor.stop','supervisor.resume','project.bind']) {
    const fields = {requestId:'intent',expectedBindingRevision:0,expectedControlRevision:9,
      ...(method === 'project.bind' ? {threadId:'E2',harness:'codex'} : {expectedRunId:null,expectedSessionId:null,expectedTaskId:null})}
    assert.deepEqual(checkedCommand(method,{...fields,force:true}),fields)
    for (const revision of [false,'0',-1,0.5,Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => checkedCommand(method,{...fields,expectedBindingRevision:revision}))
      assert.throws(() => checkedCommand(method,{...fields,expectedControlRevision:revision}))
    }
    assert.throws(() => checkedCommand(method,{...fields,expectedControlRevision:null}))
    assert.equal(checkedCommand(method,{...fields,expectedBindingRevision:null}).expectedBindingRevision,null)
    for (const outcome of ['applied','busy','replay','stale']) {
      const result = {outcome,[outcome]:true,request:{requestId:'intent',reason:null}}
      assert.deepEqual(viewCommand(method,{...result,internal:'fixture'}),result)
    }
  }
})

test('总控入口按绑定或历史选择器打开，Run 无原生链接时返回记录目标', async () => {
  const fixtureId = field => 'sk-fixture-' + field
  const id = 'bound:codex:' + fixtureId('identifier')
  const native = {targetKey:fixtureId('target-key'),runId:fixtureId('run-id'),sessionId:fixtureId('session-id')}
  const state = viewCommand('supervisor.state',{current:{id,native},history:[{id,native,reason:fixtureAuthorization}],summary:{}})
  assert.equal(state.current.id,id)
  assert.deepEqual(state.current.native,native)
  assert.equal(state.history[0].id,id)
  assert.deepEqual(state.history[0].native,native)
  assert.equal(state.history[0].reason,'Bearer [已隐藏]')
  const raw = {project:{supervisor:{threadId:'current',harness:'codex',taskId:'T',runId:'R',source:'managed'}},
    tasks:[{id:'T',profileId:'edited'}],profiles:[{id:'edited',adapter:'codex'}],
    runs:[{id:'R',taskId:'T',sessionId:'current',adapter:'dsh',nativeLink:'codex://threads/current'}]}
  const projection = viewSnapshot(raw)
  assert.equal(projection.runs[0].nativeLink,null)
  assert.equal(projection.project.supervisor.nativeLink,null)
  assert.equal(projection.project.supervisor.canOpen,true)
  const calls = [], opened = [], copied = []
  let reply = {kind:'url',url:fixtureThread('archived'),sessionId:'archived'}
  const client = {async call(method,params) { calls.push([method,params]); return method === 'snapshot' ? raw : reply }}
  const open = selector => openSupervisorRoute(client,selector,
    {openExternal:async url => opened.push(url)},{writeText:text => copied.push(text)})
  assert.deepEqual(await open(undefined),{kind:'run',runId:'R'})
  assert.deepEqual(await open({historyId:id,url:'file:///forbidden'}),{kind:'url'})
  assert.deepEqual(calls,[['snapshot',{}],['supervisor.open',{historyId:id}]])
  assert.deepEqual(opened,[fixtureThread('archived')])
  reply = {kind:'copy',sessionId:'external-dsh'}
  assert.deepEqual(await open({}),{kind:'copy'})
  assert.deepEqual(copied,['external-dsh'])
  reply = {kind:'url',url:fixtureThread('current'),sessionId:'archived'}
  await assert.rejects(open({historyId:id}),/地址无效/)
  await assert.rejects(open({historyId:false}))
  assert.deepEqual(opened,[fixtureThread('archived')])
})

test('顶栏沿用核心归属冲突并拒绝过期窗口，历史选择器仍交核心解析', async () => {
  const conflict = '无法确认受管工单归属'
  const raw = {project:{supervisor:null,supervisorControlRevision:5},runs:[],tasks:[]}
  const opened = [], copied = []
  const client = {async call(method,selector) {
    if (method === 'snapshot') return raw
    assert.deepEqual(selector,{historyId:'verified'})
    return {kind:'url',url:fixtureThread('history-session'),sessionId:'history-session'}
  }}
  const open = selector => openSupervisorRoute(client,selector,{openExternal:url => opened.push(url)},
    {writeText:id => copied.push(id)})
  for (const field of ['supervisorConflict','supervisorMigrationConflict']) {
    raw.project[field] = conflict
    for (const binding of ['legacy-session',{threadId:'wrong-session',harness:'codex',revision:1}]) {
      raw.project.supervisor = binding
      const projected = viewSnapshot(raw)
      assert.equal(projected.project.supervisorConflict,conflict)
      assert.deepEqual([projected.project.supervisor.nativeLink,projected.project.supervisor.canOpen],[null,false])
      assert.equal(boundSupervisorTarget(raw),null)
      assert.equal(boundSupervisorTarget(projected),null)
      await assert.rejects(open(undefined),{message:conflict})
    }
    delete raw.project[field]
  }
  await assert.rejects(open({expectedBindingRevision:0,expectedControlRevision:4}),/目标已变化/)
  await assert.rejects(open({expectedBindingRevision:1,expectedControlRevision:4}),/目标已变化/)
  assert.deepEqual([opened,copied],[[],[]])
  raw.project.supervisorConflict = conflict
  await open({historyId:'verified'})
  assert.deepEqual(opened,[fixtureThread('history-session')])
})

test('项目路径以启动方的工作目录为准', () => {
  assert.equal(projectPath(['electron','main.cjs'], process.cwd()),process.cwd())
  assert.equal(projectPath(['--project=sub project'],process.cwd()),path.resolve('sub project'))
})

test('页面仅能调用看板操作，服务端管理和任意额外参数不可透传', () => {
  for (const cmd of ['shutdown','__proto__','constructor','shell.openExternal']) assert.throws(() => checkedCommand(cmd,{}))
  assert.deepEqual(checkedCommand('snapshot',{project:'another'}),{})
  assert.deepEqual(checkedCommand('task.create',{title:'单',prompt:'写',acceptance:'检',profileId:'p',dependencies:['a','a']}),
    {title:'单',prompt:'写',acceptance:'检',profileId:'p',dependencies:['a']})
  assert.throws(() => checkedCommand('task.create',{title:'单',prompt:'写',acceptance:'检',profileId:'p',dependencies:'a'}))
})

test('建单限制只透传显式布尔与合法暂缓原因，回执仅公开工单 ID',()=>{
  const base = {title:'单',prompt:'写',acceptance:'检'}
  const send = extra => checkedCommand('task.create',{...base,...extra})
  assert.deepEqual(send({}),base)
  for (const extra of [{manualAcceptance:false},{manualAcceptance:true},{mergeHold:false},
    {mergeHold:true},{manualAcceptance:true,mergeHold:true,reason:'等待复核'},
    {mergeHold:true,reason:'事'.repeat(500)}]) assert.deepEqual(send(extra),{...base,...extra})
  for (const key of ['manualAcceptance','mergeHold']) for (const value of [null,undefined,0,1,'true',{},[]])
    assert.throws(()=>send({[key]:value}),new RegExp(key))
  for (const bad of [{reason:'说明'},{mergeHold:false,reason:'说明'},...['','  ',null,undefined,0,'超'.repeat(501),
    '控制'+String.fromCharCode(0x85),'多行\n原因'].map(reason=>({mergeHold:true,reason}))])
    assert.throws(()=>send(bad),/暂缓合入原因/)
  assert.deepEqual(viewCommand('task.create',{id:'T-new',prompt:'not duplicated'}),{id:'T-new'})
  assert.throws(() => checkedCommand('task.changes',{id:'1',message:' '}))
  assert.throws(() => checkedCommand('task.steer',{id:'1'}))
  assert.deepEqual(checkedCommand('task.resume',{id:'T',fromRunId:'R-old'}),{id:'T',fromRunId:'R-old'})
  assert.deepEqual(checkedCommand('task.resume',{id:'T',fromRunId:'R-old',text:'只报告'}),
    {id:'T',fromRunId:'R-old',text:'只报告'})
  assert.deepEqual(checkedCommand('task.resume',{id:'T',fromRunId:'R-old',text:'  '}),{id:'T',fromRunId:'R-old'})
  assert.deepEqual(checkedCommand('task.dispatch',{id:'T'}),{id:'T'})
  assert.deepEqual(checkedCommand('task.dispatch',{id:'T',profileId:'backup'}),{id:'T',profileId:'backup'})
  assert.deepEqual(checkedCommand('task.dispatch',{id:'T',profileId:'backup',expectedRevision:7}),
    {id:'T',profileId:'backup',expectedRevision:7})
  assert.throws(() => checkedCommand('task.dispatch',{id:'T',profileId:' '}))
  assert.throws(() => checkedCommand('task.dispatch',{id:'T',profileId:'backup',expectedRevision:'7'}))
  assert.throws(() => checkedCommand('task.dispatch',{profileId:'backup'}))
  for (const params of [{id:'T'},{fromRunId:'R-old'},{id:' ',fromRunId:'R-old'},{id:'T',fromRunId:''}]) {
    assert.throws(() => checkedCommand('task.resume',params))
  }
  assert.throws(() => checkedCommand('task.accept',{id:'1',summary:'通过'}))
  assert.deepEqual(checkedCommand('task.accept',{id:'1',summary:'通过',revision:0}),{id:'1',summary:'通过',revision:0})
  assert.deepEqual(checkedCommand('run.answer',{id:'r',requestId:'42/0',value:'拒绝'}),{id:'r',requestId:'42/0',value:'拒绝'})
  const batch = {id:'r',requestId:'42/1'}
  assert.deepEqual(checkedCommand('run.answer',{...batch,cancel:true}),{...batch,cancel:true})
  assert.deepEqual(checkedCommand('run.answer',{...batch,value:'cancelled'}),{...batch,value:'cancelled'})
  assert.throws(()=>checkedCommand('run.answer',{...batch,value:'cancelled',cancel:'true'}))
  const projected = viewSnapshot({project:{},tasks:[],runs:[{id:'r',pendingRequests:[{hasStagedApproval:true},{hasStagedApproval:'yes'}]}]})
  assert.deepEqual(projected.runs[0].pendingRequests,[{hasStagedApproval:true},{}])
  assert.deepEqual(checkedCommand('plugins.set',{id:'opencodex',enabled:false}),{id:'opencodex',enabled:false})
  assert.throws(() => checkedCommand('plugins.set',{id:'opencodex',enabled:'false'}))
  assert.deepEqual(checkedCommand('policy.save',{maxRepairRounds:4}),{maxRepairRounds:4})
  assert.deepEqual(checkedCommand('policy.save',{autoQualityReview:true}),{autoQualityReview:true})
  assert.deepEqual(checkedCommand('policy.save',{isolation:'shared-readonly'}),{isolation:'shared-readonly'})
  assert.deepEqual(checkedCommand('profile.save',{id:'p',name:'配置',adapter:'dsh',isolation:'inherit'}),
    {id:'p',name:'配置',adapter:'dsh',isolation:'inherit'})
  assert.deepEqual(checkedCommand('profile.save',{id:'p',name:'配置',adapter:'codex',permissionMode:'workspace-write',
    approvalsReviewer:'auto_review'}),{id:'p',name:'配置',adapter:'codex',permissionMode:'workspace-write',approvalsReviewer:'auto_review'})
  assert.deepEqual(checkedCommand('profile.save',{id:'p',name:'配置',adapter:'dsh',workdir:'src',
    expectedRevision:2,apiKey:'secret'}),{id:'p',name:'配置',adapter:'dsh',workdir:'src',expectedRevision:2})
  assert.deepEqual(checkedCommand('profile.save',{id:'p',name:'配置',adapter:'dsh',workdir:'',expectedRevision:2}),
    {id:'p',name:'配置',adapter:'dsh',workdir:'',expectedRevision:2})
  const repairOverride={acknowledged:true,revision:'a'.repeat(40)+'/'+'b'.repeat(40),note:'只放行一次'}
  assert.deepEqual(checkedCommand('assurance.request',{id:'T',mode:'quality',requestId:'r',expectedRevision:2,repairOverride}),
    {id:'T',mode:'quality',requestId:'r',expectedRevision:2,repairOverride})
  assert.deepEqual(checkedCommand('assurance.retry',{id:'T',requestId:'r',repairOverride}),
    {id:'T',requestId:'r',repairOverride})
  assert.throws(() => checkedCommand('assurance.request',{id:'T',repairOverride:'once'}),/返工放行参数无效/)
})

test('M12-04d 仅送审允许原样传递 scopeNote，保留省略与显式清空的区别',()=>{
  const input={id:'T',mode:'quality',requestId:'scope',expectedRevision:2,operationContract:1}
  const extra={force:true,bypass:true,autoMerge:true,maxRepairRounds:50}
  const request=params=>checkedCommand('assurance.request',{...input,...extra,...params})
  assert.deepEqual(request({}),input)
  for(const scopeNote of ['核对边界','','   ']) assert.deepEqual(request({scopeNote}),{...input,scopeNote})
  for(const scopeNote of [undefined,null,1,true,[],{},'a\nb','a\x00','\x7f','\x85']) {
    assert.throws(()=>request({scopeNote}),/scopeNote/)
  }
  assert.throws(()=>request({scopeNote:'核对边界',repairOverride:true}),/返工放行/)
  assert.deepEqual(checkedCommand('assurance.retry',{id:'T',scopeNote:'核对边界',...extra}),{id:'T'})
})

test('B-07 长操作 ID 和状态回执保留明确白名单',()=>{
  for(const [method,input] of [
    ['task.review',{id:'T'}],['task.accept',{id:'T',revision:'h/t',summary:'验收'}],
    ['assurance.request',{id:'T',expectedRevision:1,mode:'quality'}]]) {
    const params={...input,requestId:'b07-id',operationContract:1}
    assert.deepEqual(checkedCommand(method,{...params,unsafe:'excluded'}),params)
    assert.throws(()=>checkedCommand(method,{...params,requestId:'bad\nvalue'}),/requestId/)
    assert.throws(()=>checkedCommand(method,{...params,operationContract:2}),/操作 ID/)
  }
  assert.deepEqual(checkedCommand('operation.status',{requestId:'b07-id'}),{requestId:'b07-id'})
  assert.throws(()=>checkedCommand('operation.status',{requestId:'b07-id',details:true}),/只读操作字段/)
  assert.deepEqual(viewCommand('operation.status',{requestId:'b07-id',taskId:'T',state:'running',secret:'hidden'}),
    {requestId:'b07-id',taskId:'T',state:'running'})
})

test('共享预设保存与选用只透传白名单字段', () => {
  assert.deepEqual(checkedCommand('presets.state',{}),{})
  assert.deepEqual(checkedCommand('presets.save',{sourceProfileId:'local',id:'shared',name:'共享',expectedRevision:2,extra:'x'}),
    {sourceProfileId:'local',id:'shared',name:'共享',expectedRevision:2})
  assert.throws(() => checkedCommand('presets.save',{sourceProfileId:'local',id:'shared',name:'共享',expectedRevision:'2'}))
  assert.deepEqual(checkedCommand('profile.adoptGlobal',{presetId:'shared',expectedRevision:2,id:'mine',name:'本地',extra:'x'}),
    {presetId:'shared',expectedRevision:2,id:'mine',name:'本地'})
  assert.throws(() => checkedCommand('profile.adoptGlobal',{presetId:'shared',expectedRevision:2.5,id:'mine',name:'本地'}))
})

test('同项目并发连接共用启动操作，失败后可重试，写操作仅发送一次', async () => {
  let starts = 0
  const calls = []
  const api = {bindProject(project) {
    assert.equal(project,'project')
    return {
      async ensureServer() {if (++starts === 1) throw Error('unavailable')},
      async call(...args) {calls.push([project,...args]); if (args[0] === 'task.create') throw Error('timeout'); return 'ok'}
    }
  }}
  const client = projectClient('project',async () => api)
  const first = await Promise.allSettled([client.call('snapshot',{}),client.call('snapshot',{})])
  assert.ok(first.every(r => r.status === 'rejected'))
  assert.deepEqual(await Promise.all([client.call('snapshot',{}),client.call('snapshot',{})]),['ok','ok'])
  await assert.rejects(client.call('task.create',{title:'一次'},90))
  assert.equal(starts,2)
  assert.equal(calls.length,3)
  assert.deepEqual(calls.at(-1),['project','task.create',{title:'一次'},90])
})

test('运行、待验收和未知状态均保持窗口，只有核心确认收尾完成才退出', async t => {
  let closed = 0
  const pending = {draining:true,active:0,pending:['T']}
  let status = pending
  const monitor = new CloseMonitor(async method => {
    if (method === 'shutdown') return {draining:true,active:1,pending:['T']}
    return status
  },() => {closed++})
  t.after(() => monitor.clear())
  await monitor.begin('drain')
  assert.equal(closed,0)
  assert.equal(drainComplete(pending),false)
  assert.equal(drainComplete({draining:true,active:0}),false)
  await new Promise(resolve => setTimeout(resolve,220))
  assert.equal(closed,0)
  status = {draining:true,active:0,pending:[]}
  await new Promise(resolve => setTimeout(resolve,220))
  assert.equal(closed,1)
})

test('用户取消收尾后丢弃途中返回的终态，显式停止仍可关闭', async t => {
  const calls = []
  let resolvePing, notifyPing
  const started = new Promise(r => {notifyPing = r})
  let closed = 0
  const monitor = new CloseMonitor(async (method,params) => {
    calls.push([method,params])
    if (method === 'shutdown') return {draining:true,active:params.mode === 'stop' ? 0 : 1,pending:[]}
    if (method === 'ping') {notifyPing();return new Promise(r => {resolvePing = r})}
    return {draining:false}
  }, () => {closed++})
  t.after(() => monitor.clear())
  await monitor.begin('drain')
  await started
  await monitor.cancel()
  resolvePing({draining:true,active:0,pending:[]})
  await Promise.resolve()
  assert.equal(closed,0)
  assert.equal(monitor.mode,null)
  assert.ok(calls.some(([method]) => method === 'shutdown.cancel'))
  await monitor.begin('stop')
  assert.equal(closed,1)
})

test('原生链接只接受与当前会话一致的已知地址', () => {
  assert.equal(nativeThread('codex://threads/run-123','run-123'),'codex://threads/run-123')
  assert.equal(nativeThread(undefined,'run-123','opencodex'),'codex://threads/run-123')
  assert.equal(nativeThread(undefined,'run-123','dsh'),null)
  for (const url of ['file:///C:/test','https://example.com','codex://threads/run-123?cmd=test','codex://threads/wrong']) {
    assert.equal(nativeThread(url,'run-123'),null)
  }
  assert.equal(nativeThread('codex://threads/../../file','../../file'),null)
})

test('投影仅保留所需的快照字段，清理诊断和差异中的凭据格式', () => {
  const marker = 'private-fixture-value'
  const result = viewSnapshot({project:{name:'项目',path:'project',secret:marker},tasks:[],
    runs:[{id:'r',result:'API_KEY='+marker,error:'Bearer '+marker,profile:{adapter:'dsh',env:{example:marker}}}],
    events:[{seq:1,data:{id:'question',decisions:['decline'],account:marker}}],profiles:[{id:'p',env:{example:marker}}],
    plugins:[{capabilities:{usage:true,password:marker}}],transport:marker,
    bridge:{balance:{amount:0,currency:'CNY',source:'dsh-cost-meter',fetchedAt:2000,accounts:marker}}})
  assert.doesNotMatch(JSON.stringify(result),new RegExp(marker))
  assert.equal(result.runs[0].profile.adapter,'dsh')
  assert.equal(result.events[0].data.id,'question')
  assert.equal(result.plugins[0].capabilities.usage,true)
  assert.deepEqual(result.bridge.balance,{amount:0,currency:'CNY',source:'dsh-cost-meter',fetchedAt:2000})
  assert.equal(cleanText('ACCESS_TOKEN="'+marker+'"'),'ACCESS_TOKEN=[已隐藏]')
  assert.throws(() => viewSnapshot({}))
})

test('接力入口所需的工单、执行和配置字段在投影中保留', () => {
  const result = viewSnapshot({project:{name:'项目',path:'project',defaultProfileId:'backup'},
    tasks:[{id:'T',title:'额度任务',prompt:'继续',acceptance:'验证',status:'blocked',profileId:'p',dependencies:[],revision:7}],
    runs:[{id:'R',taskId:'T',status:'quota_blocked',cwd:'worktree',workdir:'worktree/src',sessionId:'session',startedAt:1,
      profile:{id:'p',name:'原配置',adapter:'codex',model:'model-a',effort:'high',workdir:'src',approvalsReviewer:'auto_review'}}],
    profiles:[{id:'p',name:'原配置',adapter:'codex',workdir:'src',approvalsReviewer:'auto_review'},{id:'backup',name:'备用配置',adapter:'dsh'}],
    plugins:[{id:'codex',enabled:true},{id:'dsh',enabled:true}]})
  assert.equal(result.project.defaultProfileId,'backup')
  assert.equal(result.tasks[0].status,'blocked')
  assert.equal(result.tasks[0].revision,7)
  assert.equal(result.runs[0].status,'quota_blocked')
  assert.equal(result.runs[0].cwd,'worktree')
  assert.equal(result.runs[0].workdir,'worktree/src')
  assert.deepEqual(result.runs[0].profile,
    {id:'p',name:'原配置',adapter:'codex',model:'model-a',effort:'high',workdir:'src',approvalsReviewer:'auto_review'})
  assert.deepEqual(result.profiles.map(p => p.id),['p','backup'])
  assert.equal(result.profiles[0].workdir,'src')
  assert.equal(result.profiles[0].approvalsReviewer,'auto_review')
})

test('隔离策略、来源、降级原因和基准在运行与执行配置投影中保留', () => {
  const result = viewSnapshot({project:{name:'项目',path:'project',policy:{isolation:'shared-readonly',revision:4}},
    tasks:[{id:'T',title:'只读分析',prompt:'读取',acceptance:'核对',status:'review',profileId:'p',dependencies:[],revision:2}],
    runs:[{id:'R',taskId:'T',status:'succeeded',cwd:'project-root',workdir:'project-root',branch:'main',base:'abc123',target:'main',
      isolation:'shared-readonly',isolationSource:'执行配置',isolationReason:'项目根有未跟踪文件，已降级',isolationBase:'abc123',
      startedAt:1,profile:{id:'p',name:'只读配置',adapter:'dsh',permissionMode:'read-only',isolation:'shared-readonly'}}],
    profiles:[{id:'p',name:'只读配置',adapter:'dsh',permissionMode:'read-only',isolation:'shared-readonly',revision:3}],
    plugins:[{id:'dsh',enabled:true}]})
  assert.equal(result.project.policy.isolation,'shared-readonly')
  assert.equal(result.runs[0].isolation,'shared-readonly')
  assert.equal(result.runs[0].isolationSource,'执行配置')
  assert.equal(result.runs[0].isolationReason,'项目根有未跟踪文件，已降级')
  assert.equal(result.runs[0].isolationBase,'abc123')
  assert.equal(result.runs[0].base,'abc123')
  assert.equal(result.runs[0].target,'main')
  assert.equal(result.runs[0].profile.isolation,'shared-readonly')
  assert.equal(result.profiles[0].isolation,'shared-readonly')
})


async function recentRoot(t) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(path.join(base,'ao-recent-'))
  t.after(async () => {
    const actual = await realpath(root)
    assert.equal(path.dirname(actual), base)
    assert.match(path.basename(actual), /^ao-recent-/)
    await rm(actual,{recursive:true,force:true,maxRetries:4,retryDelay:25})
    await assert.rejects(lstat(actual),{code:'ENOENT'})
  })
  return root
}

function recentEntry(root, name) {
  return {path:path.join(root,name),name,lastOpened:new Date().toISOString(),branch:'main',hasAo:false}
}

async function recentChildren(t, root, file, count) {
  // IPC barrier ensures independent Node instances all contend for the same lock.
  const script = '\n' + [
    'import { RecentProjects } from ' + JSON.stringify(new URL('./bridge.mjs',import.meta.url).href),
    "import { join } from 'node:path'",
    "import { setTimeout as delay } from 'node:timers/promises'",
    'const [file, root, id] = process.argv.slice(1)',
    "await new Promise(resolve => { process.once('message',resolve); process.send('ready') })",
    'const recent = new RecentProjects(file)',
    "const entry = name => ({path:join(root,name),name,lastOpened:new Date().toISOString(),branch:'main',hasAo:false})",
    "await recent.remember(entry('remember-'+id), id==='0')",
    "await recent.update(async data => { await delay(15); data.projects.push(entry('update-'+id)) })",
    'process.disconnect()'
  ].join('\n')
  const workers = Array.from({length:count}, (_,i) => {
    const child = spawn(process.execPath,['--input-type=module','--eval',script,file,root,String(i)],{
      stdio:['ignore','ignore','pipe','ipc'],windowsHide:true
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    let ready
    const arrival = new Promise(resolve => { ready = resolve })
    const done = new Promise(resolve => {
      child.once('error', error => { stderr += error.message; ready(false); resolve({code:null,stderr}) })
      child.once('close',(code,signal) => { ready(false); resolve({code,signal,stderr}) })
    })
    child.once('message', message => ready(message === 'ready'))
    return {child,arrival,done}
  })
  try {
    assert.deepEqual(await Promise.all(workers.map(w=>w.arrival)),Array(count).fill(true))
    for (const {child} of workers) child.send('go')
    for (const result of await Promise.all(workers.map(w=>w.done))) {
      assert.equal(result.code,0,JSON.stringify(result))
    }
  } finally {
    for (const {child} of workers) if (child.exitCode === null && child.signalCode === null) child.kill()
    await Promise.all(workers.map(w=>w.done))
  }
}

test('多个真实进程在锁内重读 recent-projects，并发 remember/update 不丢记录',async t=>{
  const root = await recentRoot(t), file = path.join(root,'recent-projects.json')
  await recentChildren(t,root,file,5)
  const data = JSON.parse(await readFile(file,'utf8'))
  assert.equal(data.completed,true)
  assert.deepEqual(data.projects.map(row=>row.name).sort(), Array.from({length:5},(_,i)=>['remember-'+i,'update-'+i]).flat().sort())
  assert.deepEqual(await readdir(root),['recent-projects.json'])
})

test('最近项目损坏、非对象、超限以及非法 UTF-8 时拒绝覆写并保留原字节',async t=>{
  const root = await recentRoot(t), file = path.join(root,'recent-projects.json')
  const recent = new RecentProjects(file)
  const malformed = [
    Buffer.from('{broken'), Buffer.from('null'), Buffer.from('[]'), Buffer.from('false'),
    Buffer.from('{"projects":false}'), Buffer.alloc(131073,32),
    Buffer.concat([Buffer.from('{"x":"'),Buffer.from([255]),Buffer.from('"}')]),
  ]
  for (const bytes of malformed) {
    await writeFile(file,bytes)
    assert.deepEqual(await recent.read(),{completed:false,projects:[]})
    await assert.rejects(recent.remember(recentEntry(root,'first')),{code:'RECENT_PROJECTS_INVALID'})
    assert.deepEqual(await readFile(file),bytes)
    assert.deepEqual(await readdir(root),['recent-projects.json'])
  }
})

test('最近项目的只读降级不参与写入，只有 ENOENT 允许迁移或初始化',async t=>{
  const root = await recentRoot(t)
  const file = path.join(root,'recent-projects.json'), legacy = path.join(root,'legacy.json')
  const recent = new RecentProjects(file,legacy)
  assert.deepEqual(await recent.read(),{completed:false,projects:[]})
  const broken = Buffer.from('{not-a-document')
  await writeFile(legacy,broken)
  assert.deepEqual(await recent.read(),{completed:false,projects:[]})
  await assert.rejects(recent.remember(recentEntry(root,'shared')),{code:'RECENT_PROJECTS_INVALID'})
  await assert.rejects(lstat(file),{code:'ENOENT'})
  assert.deepEqual(await readFile(legacy),broken)
  await unlink(legacy)

  const old = new RecentProjects(legacy)
  await old.remember(recentEntry(root,'old'),true)
  const oldBytes = await readFile(legacy)
  assert.deepEqual(await recent.read(),await old.read())
  await recent.remember(recentEntry(root,'shared'))
  const state = await recent.read()
  assert.equal(state.completed,true)
  assert.deepEqual(state.projects.map(({name})=>name),['shared','old'])
  assert.deepEqual(await readFile(legacy),oldBytes)

  await writeFile(file,broken)
  assert.deepEqual(await recent.read(),{completed:false,projects:[]})
  await assert.rejects(recent.update(()=>assert.fail('must not use legacy if primary exists')),{code:'RECENT_PROJECTS_INVALID'})
  assert.deepEqual(await readFile(file),broken)
  assert.deepEqual((await readdir(root)).sort(),['legacy.json','recent-projects.json'])
})

test('最近项目不可读、目录或符号链接不覆盖，也不回退到旧记录',async t=>{
  const root = await recentRoot(t)
  const file = path.join(root,'recent-projects.json'), legacy = path.join(root,'legacy.json')
  const old = new RecentProjects(legacy)
  await old.remember(recentEntry(root,'old'),true)
  const oldBytes = await readFile(legacy)
  const recent = new RecentProjects(file,legacy)
  const regular = Buffer.from('{"completed":true,"projects":[]}')
  await writeFile(file,regular)
  const open = fs.open
  const mock = t.mock.method(fs,'open',async (name,...args)=>{
    if (name === file) throw Object.assign(new Error('fixture EACCES'),{code:'EACCES'})
    return open(name,...args)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await recent.read(),{completed:false,projects:[]})
    await assert.rejects(recent.update(()=>assert.fail('must not invoke the updater')),{code:'EACCES'})
    assert.deepEqual(await readFile(file),regular)
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
  await unlink(file)
  await mkdir(file)
  await assert.rejects(recent.update(()=>{}),{code:'RECENT_PROJECTS_INVALID'})
  assert.ok((await lstat(file)).isDirectory())
  await rmdir(file)
  const target = path.join(root,'target')
  await mkdir(target)
  await symlink(target,file,process.platform==='win32'?'junction':'dir')
  await assert.rejects(recent.update(()=>{}),{code:'RECENT_PROJECTS_INVALID'})
  assert.ok((await lstat(file)).isSymbolicLink())
  assert.deepEqual(await readdir(target),[])
  assert.deepEqual(await readFile(legacy),oldBytes)
  assert.deepEqual((await readdir(root)).sort(),['legacy.json','recent-projects.json','target'])
})

function recentLockFixture(pid, token = randomUUID()) {
  return {protocol:'baton-recent-projects-v1',token,pid,createdAt:Date.now()-60000}
}

async function writeOldRecentLock(lock, bytes) {
  await writeFile(lock,bytes)
  const time = new Date(Date.now()-60000)
  await utimes(lock,time,time)
}

test('未知锁、损坏锁、锁目录、符号链接与旧但仍活跃的协议锁超时且不改动',async t=>{
  const root = await recentRoot(t)
  const cases = [
    ['foreign',Buffer.from(JSON.stringify({...recentLockFixture(process.pid),protocol:'foreign'}))],
    ['corrupt',Buffer.from('{"token":')],
    ['live',Buffer.from(JSON.stringify(recentLockFixture(process.pid)))],
    ['directory',null], ['symlink',null],
  ]
  await Promise.all(cases.map(async ([name,bytes])=>{
    const dir = path.join(root,name), file = path.join(dir,'recent-projects.json'), lock = file+'.lock'
    const original = Buffer.from('{"completed":true,"projects":[]}')
    await mkdir(dir)
    await writeFile(file,original)
    if (bytes) await writeOldRecentLock(lock,bytes)
    else if (name === 'directory') await mkdir(lock)
    else {
      const target = path.join(dir,'target')
      await mkdir(target)
      await symlink(target,lock,process.platform==='win32'?'junction':'dir')
    }
    const saved = await lstat(lock,{bigint:true})
    await assert.rejects(new RecentProjects(file).update(()=>assert.fail('lock was not acquired')),
      {code:'RECENT_PROJECTS_LOCK_TIMEOUT'})
    assert.deepEqual(await readFile(file),original)
    const after = await lstat(lock,{bigint:true})
    assert.equal(after.ino,saved.ino)
    assert.equal(after.mtimeNs,saved.mtimeNs)
    if (bytes) assert.deepEqual(await readFile(lock),bytes)
    else if (name === 'directory') assert.ok(after.isDirectory())
    else {
      assert.ok(after.isSymbolicLink())
      assert.deepEqual(await readdir(path.join(dir,'target')),[])
    }
    assert.deepEqual((await readdir(dir)).sort(),
      ['recent-projects.json','recent-projects.json.lock',...(name==='symlink'?['target']:[])])
  }))
})

async function exitedRecentOwner() {
  const owner = spawn(process.execPath,['--eval',''],{windowsHide:true,stdio:'ignore'})
  await new Promise((resolve,reject)=>{
    owner.once('error',reject)
    owner.once('close',code=>code === 0 ? resolve() : reject(Error('fixture process failed')))
  })
  assert.ok(Number.isInteger(owner.pid))
  assert.throws(()=>process.kill(owner.pid,0),{code:'ESRCH'})
  return owner.pid
}

test('多个真实进程争抢已陈旧且 PID 已退出的主锁与回收守卫，可安全恢复',async t=>{
  const root = await recentRoot(t), pid = await exitedRecentOwner()
  for (const depth of [0,1,2]) {
    const dir = path.join(root,'depth-'+depth), file = path.join(dir,'recent-projects.json')
    const lock = file+'.lock', recoveryRoot = lock+'.reclaim'
    await mkdir(dir)
    await writeOldRecentLock(lock,JSON.stringify(recentLockFixture(pid)))
    let guard = recoveryRoot
    for (let i=0;i<depth;i++) {
      const earlier = recentLockFixture(pid)
      await writeOldRecentLock(guard,JSON.stringify(earlier))
      guard = recoveryRoot+'.'+earlier.token
    }
    await recentChildren(t,dir,file,4)
    assert.equal((await new RecentProjects(file).read()).projects.length,8)
    assert.deepEqual(await readdir(dir),['recent-projects.json'])
  }
})

test('陈旧主锁不能绕过未知或仍活跃的回收守卫',async t=>{
  const root = await recentRoot(t), pid = await exitedRecentOwner()
  for (const [name,bytes] of [
    ['unknown',Buffer.from(JSON.stringify({...recentLockFixture(pid),protocol:'foreign'}))],
    ['live',Buffer.from(JSON.stringify(recentLockFixture(process.pid)))],
  ]) {
    const dir = path.join(root,name)
    await mkdir(dir)
    const file = path.join(dir,'recent-projects.json'), lock = file+'.lock'
    const primary = Buffer.from(JSON.stringify(recentLockFixture(pid)))
    const saved = Buffer.from('{"completed":true,"projects":[]}')
    await writeFile(file,saved)
    await writeOldRecentLock(lock,primary)
    await writeOldRecentLock(lock+'.reclaim',bytes)
  }
  await Promise.all(['unknown','live'].map(async name=>{
    const dir = path.join(root,name), file = path.join(dir,'recent-projects.json'), lock = file+'.lock'
    const keep = await Promise.all([file,lock,lock+'.reclaim'].map(p=>readFile(p)))
    await assert.rejects(new RecentProjects(file).update(()=>assert.fail('must not bypass guard')),
      {code:'RECENT_PROJECTS_LOCK_TIMEOUT'})
    assert.deepEqual(await Promise.all([file,lock,lock+'.reclaim'].map(p=>readFile(p))),keep)
    assert.deepEqual((await readdir(dir)).sort(),
      ['recent-projects.json','recent-projects.json.lock','recent-projects.json.lock.reclaim'])
  }))
})

test('发现锁已换成其他 token 时取消替换且不释放新锁',async t=>{
  const root = await recentRoot(t), file = path.join(root,'recent-projects.json'), lock = file+'.lock'
  const recent = new RecentProjects(file)
  await recent.remember(recentEntry(root,'first'))
  const original = await readFile(file)
  const successor = JSON.stringify(recentLockFixture(process.pid))
  await assert.rejects(recent.update(async data=>{
    data.projects = []
    await writeFile(lock,successor)
  }),{code:'RECENT_PROJECTS_LOCK_LOST'})
  assert.deepEqual(await readFile(file),original)
  assert.equal(await readFile(lock,'utf8'),successor)
  assert.deepEqual((await readdir(root)).sort(),['recent-projects.json','recent-projects.json.lock'])
})

test('最近项目原子替换遇 Windows 瞬态拒绝可重试，持续拒绝保留数据并清理',async t=>{
  const root = await recentRoot(t), file = path.join(root,'recent-projects.json')
  const recent = new RecentProjects(file)
  await recent.remember(recentEntry(root,'first'))
  const atomicRename = fs.rename
  let attempts = 0, remaining = 2
  const mock = t.mock.method(fs,'rename',async (from,to)=>{
    if (to === file) {
      attempts++
      if (remaining-- > 0) throw Object.assign(new Error('fixture EPERM'),{code:'EPERM'})
    }
    return atomicRename(from,to)
  })
  syncBuiltinESMExports()
  try {
    if (process.platform === 'win32') {
      await recent.remember(recentEntry(root,'second'))
      assert.equal(attempts,3)
    }
    const original = await readFile(file)
    remaining = Infinity
    attempts = 0
    await assert.rejects(recent.remember(recentEntry(root,'third')),{code:'EPERM'})
    assert.equal(attempts,process.platform === 'win32' ? 5 : 1)
    assert.deepEqual(await readFile(file),original)
    assert.deepEqual(await readdir(root),['recent-projects.json'])
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})

test('最近项目写入先检查已存记录，损坏行不因只读过滤而丢失',async t=>{
  const root = await recentRoot(t)
  const file = path.join(root,'recent-projects.json'), legacy = path.join(root,'legacy.json')
  const recent = new RecentProjects(file,legacy), good = recentEntry(root,'good')
  for (const fileWithHistory of [file,legacy]) {
    for (const damaged of [null,{...good,path:'relative'},{...good,lastOpened:'not-a-date'},
        {...good,hasAo:'invalid'},{...good,branch:123}]) {
      const bytes = Buffer.from(JSON.stringify({completed:true,projects:[good,damaged]})+'\n')
      await writeFile(fileWithHistory,bytes)
      const view = await recent.read()
      assert.equal(view.completed,true)
      assert.equal(view.projects[0].path,good.path)
      await assert.rejects(recent.update(()=>assert.fail('must not filter rows before write')),
        {code:'RECENT_PROJECTS_INVALID'})
      assert.deepEqual(await readFile(fileWithHistory),bytes)
      if (fileWithHistory === legacy) await assert.rejects(lstat(file),{code:'ENOENT'})
      assert.deepEqual(await readdir(root),[path.basename(fileWithHistory)])
    }
    await unlink(fileWithHistory)
  }
})

test('独占创建锁遇 Windows delete-pending 瞬态拒绝可重试，持续拒绝不写入',async t=>{
  const root = await recentRoot(t), file = path.join(root,'recent-projects.json')
  const recent = new RecentProjects(file)
  await recent.remember(recentEntry(root,'first'))
  const realOpen = fs.open
  let attempts = 0, remaining = 2
  const mock = t.mock.method(fs,'open',async (name,flags,...args)=>{
    if (name === file+'.lock' && flags === 'wx') {
      attempts++
      if (remaining-- > 0) throw Object.assign(new Error('fixture EPERM'),{code:'EPERM'})
    }
    return realOpen(name,flags,...args)
  })
  syncBuiltinESMExports()
  try {
    if (process.platform === 'win32') {
      await recent.remember(recentEntry(root,'second'))
      assert.equal(attempts,3)
    }
    const original = await readFile(file)
    remaining = Infinity
    attempts = 0
    await assert.rejects(recent.remember(recentEntry(root,'third')),{code:'EPERM'})
    assert.equal(attempts,process.platform === 'win32' ? 5 : 1)
    assert.deepEqual(await readFile(file),original)
    assert.deepEqual(await readdir(root),['recent-projects.json'])
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})

test('完整快照保留版本分组和 canonical 阶段，不扩大里程碑其他投影', () => {
  const groups = [{id:'v1.1',stageIds:['M12'],counts:{accepted:1},verifiedCount:0,defaultCollapsed:false}]
  const stages = [{id:'M12',displayId:'M1',versionGroup:'v1.1'}]
  const projected = viewSnapshot({project:{path:'fixture'},tasks:[],runs:[],events:[],profiles:[],plugins:[],
    milestones:{groups,stages,currentId:'M12',unrelated:'omit',ownership:{status:'managed'}}})
  assert.deepEqual(projected.milestones.groups,groups)
  assert.deepEqual(projected.milestones.stages,stages)
  assert.equal(projected.milestones.unrelated,undefined)
})

test('引导配置仅接收可移植草稿，整批预检后先保存配置再绑定',async()=>{
  const draft={id:'dev',name:'开发',adapter:'codex',model:'org/model',provider:'openai',effort:'high',permissionMode:'workspace-write'}
  const edit={...draft,id:'old',name:'Codex · GPT-6.3 Astra / max（OpenAI）',permissionMode:'read-only'}
  const calls=[]
  const client={call:async (key,payload)=>{
    calls.push([key,payload])
    if(key==='profiles.state')return {profiles:[{id:'old',revision:7,adapter:'codex'}],
      plugins:[{id:'codex',enabled:true,available:false,message:'待检测'}],routing:{revision:3,rules:[]}}
    if(key==='plugins.refresh')return [{id:'codex',enabled:true,available:true},{id:'other',enabled:true,available:false}]
    if(key==='snapshot')return {modules:[{id:'review',revision:9}]}
  }}
  for (const invalid of [
    ...['bin','home','apiKey','token','cookie','constructor','__proto__','prototype'].map(k=>({...edit,[k]:'x'})),
    {...edit,model:'a\nb'},{...edit,provider:'C:\\local'},{...edit,name:'token: value'},
    {...edit,permissionMode:'unknown'},{...edit,effort:2},{...edit,adapter:'other'},null,[],draft,
  ]) {
    await assert.rejects(saveOnboardingRoles(client,{worker:'dev',profiles:[draft,invalid]}))
    assert.equal(calls.some(([key])=>key.endsWith('.save')),false)
  }
  assert.throws(()=>checkedOnboardingRoles({profiles:Array.from({length:17},(_,i)=>({...draft,id:'p'+i}))}))
  calls.length=0
  await saveOnboardingRoles(client,checkedOnboardingRoles({worker:'dev',review:'old',profiles:[draft,edit]}))
  assert.deepEqual(calls.map(([key])=>key),['profiles.state','plugins.refresh','snapshot','profile.save','profile.save','routing.save','module.save'])
  assert.deepEqual(calls[3][1],{...draft,expectedRevision:0})
  assert.deepEqual(calls[4][1],{...edit,expectedRevision:7})
  assert.equal(calls[5][1].defaultProfileId,'dev')
  assert.equal(calls[6][1].profileId,'old')
  calls.length=0
  await saveOnboardingRoles(client,{profiles:[draft]})
  assert.deepEqual(calls.map(([key])=>key),['profiles.state','plugins.refresh','profile.save'])
})

test('引导编辑只传调整字段；ID 上限与路由一致，超长整批拒绝',async()=>{
  const old={id:'codex',adapter:'codex',name:'个人原配置',model:'pinned',effort:'high',permissionMode:'read-only',revision:3}
  const calls=[]
  const client={call:async (key,payload)=>{
    calls.push([key,payload])
    if(key==='profiles.state')return {profiles:[old],plugins:[{id:'codex',available:true,enabled:true}]}
  }}
  const patch={id:'codex',adapter:'codex',effort:'medium'}
  await saveOnboardingRoles(client,{profiles:[patch]})
  assert.deepEqual(calls[1],['profile.save',{...patch,expectedRevision:3}])
  assert.equal({...old,...calls[1][1]}.model,'pinned')
  calls.length=0
  await saveOnboardingRoles(client,{profiles:[{...patch,model:''}]})
  assert.equal(calls[1][1].model,'')
  calls.length=0
  const max='p'.repeat(80),invalid=max+'x'
  assert.throws(()=>checkedOnboardingRoles({worker:invalid}))
  await assert.rejects(saveOnboardingRoles(client,{profiles:[patch,{id:invalid,name:'test',adapter:'codex'}]}))
  assert.deepEqual(calls,[])
  await saveOnboardingRoles(client,{worker:max,profiles:[{id:max,name:'test',adapter:'codex'}]})
  assert.equal(calls.at(-1)[1].defaultProfileId,max)
})

test('M12-05a 验收历史标志仅接受真布尔值，兼容旧快照及窄读增量',()=>{
  for(const historicalOnly of [true,false,'true',1,undefined]){
    const lastAcceptance={type:'task.accepted',taskId:'t',historicalOnly}
    const raw={project:{},tasks:[],lastAcceptance,events:[{type:'task.accepted',data:{historicalOnly}}]}
    const view=viewSnapshot(raw)
    const expected=historicalOnly===true?true:undefined
    assert.equal(view.lastAcceptance.historicalOnly,expected)
    assert.equal(view.events[0].data.historicalOnly,expected)
    assert.equal(viewCommand('snapshot.summary',raw).lastAcceptance.historicalOnly,expected)
    assert.equal(viewCommand('snapshot.delta',{meta:raw}).meta.lastAcceptance.historicalOnly,expected)
    assert.equal(viewCommand('snapshot.delta',{summary:raw}).summary.lastAcceptance.historicalOnly,expected)
    assert.equal(lastAcceptance.historicalOnly,historicalOnly)
  }
})


test('经典快照保留真实恢复归属，锁定计划正文不进入桌面',async t=>{
  const {loadMilestones} = await import('../src/milestones.ts')
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(path.join(parent,'m87b-'))
  t.after(async()=>{
    const checked = await realpath(root)
    assert.equal(checked,root)
    assert.equal(path.dirname(checked),parent)
    await rm(checked,{recursive:true,force:true})
    await assert.rejects(lstat(checked),{code:'ENOENT'})
  })
  const docs = path.join(root,'docs')
  await mkdir(docs)
  await writeFile(path.join(docs,'开发计划.md'),'SECRET_PLAN_WILL_NOT_BE_RENDERED')
  await writeFile(path.join(docs,'开发计划.md.ao.lock'),'')
  const model = loadMilestones(root)
  assert.equal(model.ownership.status,'recovery_required')
  const result = viewCommand('snapshot',{project:{path:'fixture'},tasks:[],milestones:model})
  assert.deepEqual(result.milestones,{ownership:model.ownership})
  assert.match(result.milestones.ownership.message,/发布未完成|原件备份/)
  assert.doesNotMatch(JSON.stringify(result.milestones),/SECRET_PLAN|stages|groups|currentId/)
})

test('经典里程碑快照只允许已知归属和安全文本，保护和部分投影不读取正文',()=>{
  const call = milestones => viewCommand('snapshot',{project:{path:'fixture'},tasks:[],milestones}).milestones
  const body = {path:'docs/开发计划.md',stages:[{id:'M16',displayId:'M4',planStatus:'待验收',
    acceptance:{source:'evidence',result:'manifest-change',commits:['a'.repeat(40)]}}],
    counts:{total:1},groups:[{id:'v1',stageIds:['M16']}],currentId:'M16',updatedAt:'fixture'}
  assert.deepEqual(call({...body,ownership:{status:'managed'}}),{...body,ownership:{status:'managed'}})
  assert.deepEqual(call(body),{ownership:{status:'unknown',message:'当前服务未提供计划归属核验，已隐藏计划正文；请关闭旧服务并升级后重试'}})
  for (const status of ['managed','readonly_display','copy_to_managed','managed_sections']) {
    assert.deepEqual(call({...body,ownership:{status}}),{...body,ownership:{status}})
    assert.deepEqual(call({ownership:{status},get groups(){assert.fail('unsafe partial projection read')}}),{ownership:{status}})
  }
  for (const status of ['absent','external_unapproved','reference_only','recovery_required']) {
    const input = {ownership:{status,message:'Authorization: fixture-secret',extras:{something:'private'}}}
    for (const field of Object.keys(body)) Object.defineProperty(input,field,{get(){assert.fail('protected read: '+field)}})
    assert.deepEqual(call(input),{ownership:{status,message:'Authorization: [已隐藏]'}})
  }
  for (const ownership of [null,undefined,[],{},'managed',{status:'future'},{status:['managed']},Object.create({status:'managed'})]) {
    assert.deepEqual(call({...body,ownership}),{ownership:{status:'unknown',message:'当前服务未提供计划归属核验，已隐藏计划正文；请关闭旧服务并升级后重试'}})
  }
  for (const message of [false,{},'a'.repeat(2049),'fixture\u202Ehidden','fixture\x00hidden']) {
    assert.deepEqual(call({...body,ownership:{status:'external_unapproved',message}}),{ownership:{status:'external_unapproved'}})
  }
})

test('清理桥仅接收分页与有界精确凭据，返回脱敏结构',()=>{
  const id='wt-'+'a'.repeat(64),fingerprint='b'.repeat(64),one={id,fingerprint}
  const plan=p=>checkedCommand('worktree.cleanup.plan',p),execute=p=>checkedCommand('worktree.cleanup.execute',p)
  assert.deepEqual(plan({offset:0,limit:200}),{offset:0,limit:200})
  for(const bad of [{limit:0},{limit:201},{offset:-1},{offset:0.5},{path:'x'}])assert.throws(()=>plan(bad))
  for(const bad of [{},{confirmations:[]},{confirmations:Array(201).fill(one)},{confirmations:[one,one]},
    {confirmations:[{...one,path:'x'}]},{confirmations:[{id}]},{confirmations:[{...one,id:' '}]},
    {confirmations:[one],dryRun:0},{confirmations:[one],force:true}])assert.throws(()=>execute(bad))
  for(const dryRun of [false,true])assert.deepEqual(execute({confirmations:[one],dryRun}),{confirmations:[one],dryRun})
  for(const method of ['worktree.cleanup.plan','worktree.cleanup.execute'])
    assert.deepEqual(viewCommand(method,{id,fingerprint,accessToken:'secret'}),one)
})

test('里程碑宽窄读缺失归属与未知归属时均不读取计划正文',()=>{
  for (const owner of [undefined,{status:'future'}]) {
    const plan = owner ? {ownership:owner} : {}
    for (const key of ['path','stages','groups','counts','currentId','updatedAt'])
      Object.defineProperty(plan,key,{enumerable:true,get(){assert.fail('unverified plan read: '+key)}})
    const full = {project:{path:'fixture'},tasks:[],milestones:plan}
    const hidden = {ownership:{status:'unknown',message:'当前服务未提供计划归属核验，已隐藏计划正文；请关闭旧服务并升级后重试'}}
    assert.deepEqual(viewCommand('snapshot',full).milestones,hidden)
    assert.deepEqual(viewCommand('snapshot.summary',full).milestones,hidden)
    assert.deepEqual(viewCommand('snapshot.delta',{mode:'changes',meta:full}).meta.milestones,hidden)
    assert.deepEqual(viewCommand('snapshot.delta',{mode:'full_rebuild',summary:full}).summary.milestones,hidden)
    assert.deepEqual(viewCommand('milestones.state',plan),hidden)
  }
  const readable = {ownership:{status:'managed'},stages:[{id:'M1',title:'获准阶段'}],counts:{total:1}}
  assert.deepEqual(viewCommand('milestones.state',readable),readable)
})

test('桥接遮盖带引号凭据与历史部分脱敏尾段，保留普通后续文本',()=>{
  const p = 'pass' + 'word=', k = 'API_' + 'KEY=', h = '[已隐藏]'
  const a = 'dummy ' + 'quoted', b = 'dummy,' + 'quoted', c = 'example_' + 'tail', d = 'beta' + 'XYZ'
  const input = [p+'"'+a+'"',k+"'"+b+"'",p+h+' '+c+'"',k+'[redacted],'+d+"'",'file: src/path.ts'].join('; ')
  const expected = [p+h,k+h,p+h,k+h,'file: src/path.ts'].join('; ')
  const snap = {project:{path:'fixture'},tasks:[],events:[{message:input}]}
  assert.equal(cleanText(input),expected)
  assert.equal(viewSnapshot(snap).events[0].message,expected)
  assert.equal(viewCommand('snapshot.summary',{recentEvents:[{message:input}]}).recentEvents[0].message,expected)
  assert.equal(cleanText(expected),expected)
  for (const copy of [p+h+' 已处理，查看 src/path.ts',k+'[redacted], see "src/path.ts"',p+h+' C:\\project\\src\\path.ts'])
    assert.equal(cleanText(copy),copy)
})

test('桥接只在显式截断时隐藏无结束引号的历史凭据尾段，并保留句末标点',()=>{
  const k='pass'+'word=', alt='API_'+'KEY=', mark='[已隐藏]', tail='cut_'+'tail'
  const cropped=k+mark+' '+tail
  const complete=alt+'[redacted],'+tail+"'。接着读 src/path.ts"
  const events=[{seq:1,messagePreview:cropped,messageLength:cropped.length+12},
    {seq:2,message:cropped,truncated:true},{seq:3,message:complete}]
  const check = items => {
    assert.equal(items[0].messagePreview,k+mark)
    assert.equal(items[1].message,k+mark)
    assert.equal(items[2].message,alt+mark+'。接着读 src/path.ts')
    assert.doesNotMatch(JSON.stringify(items),/cut_tail/)
  }
  check(viewCommand('snapshot',{project:{path:'fixture'},tasks:[],events}).events)
  check(viewCommand('snapshot.summary',{recentEvents:events}).recentEvents)
  check(viewCommand('snapshot.taskDetail',{events:{items:events}}).events.items)
  const ordinary = k+mark+' 查询 src/path.ts'
  assert.equal(cleanText(ordinary),ordinary)
  assert.deepEqual(viewCommand('snapshot.summary',{diagnostics:['普通前缀',ordinary]}).diagnostics,['普通前缀',ordinary])
})


test('M20-07 桥接保留完整脱敏标记后的合法后缀，并遮盖直接拼接的值',()=>{
  const key='pass'+'word=', mask='[已隐藏]', marker='direct'+'Fixture', tick=String.fromCharCode(96)
  const suffixes=['','&&ok','|ok','.',':',tick+'code'+tick,'；继续','。','<ok','>ok','(ok)',']','}',' 正常文本']
  const examples=['[已隐藏]','[redacted]'].flatMap(label=>suffixes.map(suffix=>key+label+suffix))
  const bad=[key+mask+marker,key+'[redacted]'+marker,key+'abc'+String.fromCharCode(39)+marker,key+'abc"'+marker,
    key+'"'+marker+' value"',key+"'"+marker+" value'"]
  const samples=[...examples,...bad], expected=[...examples,...bad.map(()=>key+mask)]
  for(const [i,input] of samples.entries()) assert.equal(cleanText(input),expected[i])
  const result=viewCommand('snapshot.taskDetail',{events:{items:samples.map(message=>({message}))}})
  assert.deepEqual(result.events.items.map(ev=>ev.message),expected)
})

test('桥接同步投影四条带连续 Base64 的事件，保留后文并遮盖凭据', t => {
  const base64 = 'QWIw'.repeat(4_750)
  const messages = [
    'output ' + base64,
    'ACCESS_TOKEN="fixture value"; output ' + base64,
    'request.API-KEY: [ReDaCtEd],fixture-tail" && echo ' + base64,
    'password=[已隐藏] && echo "' + base64 + '"'
  ]
  const input = {events:{items:messages.map((message,i) => ({seq:i+1,message}))}}
  const start = performance.now()
  const result = viewCommand('snapshot.taskDetail',input)
  const elapsed = performance.now() - start
  t.diagnostic(`viewCommand: ${elapsed.toFixed(2)} ms`)
  assert.ok(elapsed < 100, `viewCommand took ${elapsed.toFixed(2)} ms`)
  assert.deepEqual(result.events.items,[
    {seq:1,message:messages[0]},
    {seq:2,message:'ACCESS_TOKEN=[已隐藏]; output ' + base64},
    {seq:3,message:'request.API-KEY: [已隐藏] && echo ' + base64},
    {seq:4,message:messages[3]}
  ])
})

test('桥接线性扫描连续 Base64、反斜杠和长引号值', t => {
  const base64 = 'QWIw'.repeat(5_000)
  const backslashes = '\\'.repeat(20_000)
  const cases = [
    ['Base64',base64,base64],
    ['反斜杠',backslashes,backslashes],
    ['带引号赋值','password="' + backslashes + '" && echo ok','password=[已隐藏] && echo ok'],
    ['旧标记尾段','password=[已隐藏] ' + backslashes + '" && echo ok','password=[已隐藏] && echo ok']
  ]
  for (const [label,input,expected] of cases) {
    const start = performance.now()
    const actual = cleanText(input)
    const elapsed = performance.now() - start
    t.diagnostic(`${label}: ${elapsed.toFixed(2)} ms`)
    assert.ok(elapsed < 100, `${label} took ${elapsed.toFixed(2)} ms`)
    assert.equal(actual,expected)
  }
})

test('M20-07 桌面不静默丢失验收、幂等或未开放的交付模式字段',()=>{
  const base={title:'单',prompt:'写',acceptance:'检'}
  const save = fields=>checkedCommand('policy.save',{expectedRevision:2,...fields})
  assert.deepEqual(save({}),{expectedRevision:2})
  for(const manualAcceptance of [true,false]) assert.deepEqual(save({manualAcceptance}),{expectedRevision:2,manualAcceptance})
  for(const manualAcceptance of [null,undefined,'false',0,1,{},[]]) assert.throws(()=>save({manualAcceptance}),/manualAcceptance/)
  assert.deepEqual(checkedCommand('task.create',base),base)
  const send=fields=>checkedCommand('task.create',{...base,...fields})
  assert.deepEqual(send({requestId:'create-fixture:7'}),{...base,requestId:'create-fixture:7'})
  for(const requestId of ['',0,false,null,undefined,' ','bad\nvalue',{id:'x'},'a'.repeat(161)]) {
    assert.throws(()=>send({requestId}),/requestId|操作 ID/)
  }
  for(const deliveryMode of ['strict','fast',null,undefined,'',false]) assert.throws(()=>send({deliveryMode}),/deliveryMode/)
  assert.throws(()=>checkedCommand('task.mergeGate',{}),/无效操作/)
})
test('桌面快照和增量仅投影受信程序目录与安全主控入口', async () => {
  const {viewCommand} = await import('./bridge.mjs')
  const options = {appDir:'C:/AO'}
  const save = fields => checkedCommand('policy.save',{expectedRevision:2,autoDispatch:true,...fields})
  assert.deepEqual(save({}),{expectedRevision:2,autoDispatch:true})
  for (const strictSupervisorBinding of [true,false]) {
    assert.deepEqual(save({strictSupervisorBinding}),{expectedRevision:2,autoDispatch:true,strictSupervisorBinding})
  }
  for (const strictSupervisorBinding of [null,undefined,'true','false',0,1,{},[]]) {
    assert.throws(()=>save({strictSupervisorBinding}),/strictSupervisorBinding/)
  }

  // 已绑定 codex / opencodex 自动补齐安全 nativeLink；非 codex 或存在冲突时置空
  for (const [supervisor,expectedLink,extra] of [
    [{threadId:'bound-1',harness:'codex',revision:2},'codex://threads/bound-1',{}],
    [{threadId:'bound-2',harness:'opencodex',revision:3},'codex://threads/bound-2',{}],
    [{threadId:'bound-3',harness:'dsh',revision:1},null,{}],
    [{threadId:'bound-4',harness:'codex',revision:1},null,{supervisorConflict:'归属冲突'}],
    [{threadId:'bound-5',harness:'codex',revision:1},null,{supervisorMigrationConflict:'迁移冲突'}],
  ]) {
    const raw = {tasks:[],project:{policy:{strictSupervisorBinding:true},supervisor,...extra},supervisor}
    const delta = viewCommand('snapshot.delta',{meta:raw,summary:raw},options)
    for (const out of [viewCommand('snapshot',raw,options),viewCommand('snapshot.summary',raw,options),delta.meta,delta.summary]) {
      assert.equal(out.project.appDir,options.appDir)
      assert.equal(out.project.policy.strictSupervisorBinding,true)
      assert.equal(out.project.supervisor.nativeLink,expectedLink)
    }
  }

  // lastExternalSupervisor 仅接受 codex/opencodex 的 codex://threads/<threadId>，拒绝 dsh:// 与非法协议
  for (const [lastExternalSupervisor,expected] of [
    [{harness:'codex',threadId:'123',link:'codex://threads/123',updatedAt:'2026-12-26T00:00:00Z'},'codex://threads/123'],
    [{harness:'opencodex',threadId:'456',updatedAt:'2026-12-26T00:00:00Z'},'codex://threads/456'],
    [{harness:'codex',threadId:'123',link:'codex://threads/other'},null],
    [{harness:'dsh',threadId:'abc',link:'dsh://session/abc'},null],
    [{harness:'codex',threadId:'123',link:'dsh://session/123'},null],
    [{harness:'codex',threadId:'123',link:'file:///etc'},null],
    [{harness:'codex',threadId:'123',link:'http://host'},null],
    [{harness:'codex',threadId:'123',link:'javascript:bad'},null],
    [{harness:'codex',threadId:'123',link:'codex://a?x'},null],
  ]) {
    const supervisor = {lastExternalSupervisor,concurrentNotice:{at:'2026-12-26T00:00:00Z'}}
    const raw = {tasks:[],project:{policy:{strictSupervisorBinding:true},supervisor},supervisor}
    const delta = viewCommand('snapshot.delta',{meta:raw,summary:raw},options)
    for (const out of [viewCommand('snapshot',raw,options),viewCommand('snapshot.summary',raw,options),delta.meta,delta.summary]) {
      for (const info of [out.project.supervisor,out.supervisor]) {
        assert.equal(info.lastExternalSupervisor.link,expected)
        assert.equal(info.concurrentNotice.at,supervisor.concurrentNotice.at)
      }
    }
  }
})

test('主控跳转路由支持已绑定、未绑最近外部会话，并拦截目标变化或冲突', async () => {
  let raw = {
    project:{supervisor:{threadId:'bound-1',harness:'codex',revision:2},supervisorControlRevision:4},
    supervisor:{lastExternalSupervisor:null},
    runs:[],tasks:[]
  }
  const opened = [], copied = []
  const client = {async call(method) { assert.equal(method,'snapshot'); return raw }}
  const open = selector => openSupervisorRoute(client,selector,
    {openExternal:async url => opened.push(url)},{writeText:text => copied.push(text)})

  // 1. 已绑定 codex（无显式 nativeLink）直接补齐并打开
  assert.deepEqual(await open({expectedBindingRevision:2,expectedControlRevision:4}),{kind:'url'})
  assert.deepEqual(opened,['codex://threads/bound-1'])

  // 2. 未绑定但有合法最近外部 codex / opencodex 会话
  raw = {
    project:{supervisor:null,supervisorControlRevision:4},
    supervisor:{lastExternalSupervisor:{harness:'codex',threadId:'ext-1',updatedAt:'2026-12-26T00:00:00Z'}},
    runs:[],tasks:[]
  }
  assert.deepEqual(await open({expectedBindingRevision:0,expectedExternalThreadId:'ext-1',expectedControlRevision:4}),{kind:'url'})
  raw.supervisor.lastExternalSupervisor = {harness:'opencodex',threadId:'ext-2',link:'codex://threads/ext-2',updatedAt:'2026-12-26T00:00:00Z'}
  assert.deepEqual(await open({expectedBindingRevision:0,expectedExternalThreadId:'ext-2',expectedControlRevision:4}),{kind:'url'})
  assert.deepEqual(opened,['codex://threads/bound-1','codex://threads/ext-1','codex://threads/ext-2'])

  // 3. 目标变化、已绑定、非 codex 协议、修订漂移与冲突均拒绝且不打开
  await assert.rejects(open({expectedBindingRevision:0,expectedExternalThreadId:'ext-stale',expectedControlRevision:4}),/最近主控会话已变化/)
  await assert.rejects(open({expectedBindingRevision:0,expectedExternalThreadId:'ext-2',expectedControlRevision:3}),/总控入口目标已变化/)
  raw.supervisor.lastExternalSupervisor = {harness:'dsh',threadId:'ext-dsh',link:'dsh://threads/ext-dsh',updatedAt:'2026-12-26T00:00:00Z'}
  await assert.rejects(open({expectedBindingRevision:0,expectedExternalThreadId:'ext-dsh',expectedControlRevision:4}),/最近主控会话已变化/)
  raw.supervisor.lastExternalSupervisor = {harness:'codex',threadId:'ext-2',updatedAt:'2026-12-26T00:00:00Z'}
  raw.project.supervisor = {threadId:'bound-new',harness:'codex',revision:0}
  await assert.rejects(open({expectedBindingRevision:0,expectedExternalThreadId:'ext-2',expectedControlRevision:4}),/最近主控会话已变化/)
  raw.project.supervisor = null
  raw.project.supervisorConflict = '检测到总控冲突'
  await assert.rejects(open({expectedBindingRevision:0,expectedExternalThreadId:'ext-2',expectedControlRevision:4}),/检测到总控冲突/)
  assert.deepEqual(opened,['codex://threads/bound-1','codex://threads/ext-1','codex://threads/ext-2'])
  assert.deepEqual(copied,[])
})

test('M22-02 严格只读 CLI 三态探测区分 ready / installed_unauthenticated / missing，绝不读取或回显凭据明文且不写用户目录', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ao-auth-probe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const binDir = path.join(root, 'bin')
  await mkdir(path.join(home, '.codex'), { recursive: true })
  await mkdir(path.join(home, '.claude'), { recursive: true })
  await mkdir(binDir, { recursive: true })

  // Synthetic secret marker placed in credential file & env: must NEVER be read or echoed.
  const secretMarker = ['sk', 'synthetic', 'never', 'read', '0123456789abcdef'].join('-')
  const envMarker = ['sk', 'synthetic', 'env', 'never', 'echo', '9876543210'].join('-')
  const codexAuth = path.join(home, '.codex', 'auth.json')
  const claudeEmptyCred = path.join(home, '.claude', '.credentials.json')
  await writeFile(codexAuth, JSON.stringify({ token: secretMarker }))
  await writeFile(claudeEmptyCred, '') // 0-byte file must NOT count as authenticated
  const ext = process.platform === 'win32' ? '.cmd' : ''
  const claudeBin = path.join(binDir, 'claude' + ext)
  await writeFile(claudeBin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })

  const beforeCodex = await lstat(codexAuth)
  const beforeHomeEntries = (await readdir(home)).sort()

  const readFileCalls = []
  const origReadFile = fs.readFile
  fs.readFile = (...args) => { readFileCalls.push(args[0]); return origReadFile(...args) }
  syncBuiltinESMExports()
  t.after(() => { fs.readFile = origReadFile; syncBuiltinESMExports() })

  const probe = await probeCliAuthReadOnly(
    [
      { id: 'codex', title: 'Codex App Server', available: true, enabled: true },
      { id: 'dsh', title: 'DeepSeek Harness', available: false, version: '0.9.0', enabled: true },
      { id: 'acp', title: 'Antigravity ACP', available: false, enabled: true },
    ],
    {
      homeDir: home,
      env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    }
  )

  assert.equal(readFileCalls.length, 0, 'probeCliAuthReadOnly must never call fs.readFile')
  const serialized = JSON.stringify(probe)
  assert.equal(serialized.includes(secretMarker), false, 'must never echo credential file contents')
  assert.equal(serialized.includes(home), false, 'must never echo local home paths')
  assert.deepEqual((await readdir(home)).sort(), beforeHomeEntries, 'must never modify user home directory')
  assert.equal((await lstat(codexAuth)).mtimeMs, beforeCodex.mtimeMs, 'must never modify auth file')

  const byId = Object.fromEntries(probe.items.map(item => [item.id, item]))
  assert.deepEqual(byId.codex, { id: 'codex', title: 'Codex', authState: 'ready' })
  assert.deepEqual(byId.dsh, { id: 'dsh', title: 'DSH', authState: 'installed_unauthenticated', loginCommand: 'dsh login' })
  assert.deepEqual(byId.acp, { id: 'acp', title: 'Antigravity', authState: 'missing' })
  assert.deepEqual(byId.claude, { id: 'claude', title: 'Claude', authState: 'installed_unauthenticated', loginCommand: 'claude login' })
  assert.deepEqual(byId.gemini, { id: 'gemini', title: 'Gemini', authState: 'missing' })
  assert.equal(probe.allReady, false)
  assert.equal(probe.readyCount, 1)
  assert.equal(probe.unauthenticatedCount, 2)
  assert.equal(probe.missingCount, 2)

  // All-ready scenario + env presence check without echoing env secret value.
  await writeFile(claudeEmptyCred, '{"ok":true}')
  const allReady = await probeCliAuthReadOnly(
    [
      { id: 'codex', available: true, enabled: true },
      { id: 'dsh', available: true, enabled: true },
      { id: 'acp', available: true, enabled: true },
      { id: 'claude', available: true, enabled: true },
      { id: 'gemini', available: true, enabled: true },
    ],
    {
      homeDir: home,
      env: { PATH: binDir, GEMINI_API_KEY: envMarker },
    }
  )
  assert.equal(allReady.allReady, true)
  assert.equal(allReady.readyCount, 5)
  assert.equal(JSON.stringify(allReady).includes(envMarker), false, 'must never echo env key values')

  // Permission-denied stat safely degrades without throwing.
  const denied = await probeCliAuthReadOnly(
    [{ id: 'codex', available: true, enabled: true }, { id: 'acp', available: true, enabled: true }],
    {
      homeDir: home,
      env: { PATH: binDir },
      stat: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
    }
  )
  const deniedById = Object.fromEntries(denied.items.map(item => [item.id, item]))
  assert.equal(deniedById.codex.authState, 'installed_unauthenticated')
  assert.equal(deniedById.codex.loginCommand, 'codex login')
  assert.equal(deniedById.acp.authState, 'installed_unauthenticated')
  assert.equal(deniedById.acp.loginCommand, 'agy --login')
  assert.equal(deniedById.gemini.authState, 'missing')
})

test('P1-03: bridge 完整透传 ACP 审批标准决定值与脱敏后的 optionDetails，并允许双向回传', () => {
  const secret = ['sk-', 'bridge-acp-secret-1234567890'].join('')
  const raw = {
    project: { name: 'ACPBridge', path: 'C:\\Project', permissionMode: 'workspace-write' },
    tasks: [{ id: 'T-1', title: 'ACP 审批', status: 'running', revision: 1 }],
    runs: [{
      id: 'R-1',
      taskId: 'T-1',
      status: 'waiting_user',
      adapter: 'acp',
      live: true,
      pendingRequests: [{
        requestId: 'acp-perm-123456',
        question: 'ACP 权限审批：Write demo.ts',
        tool: 'edit',
        command: `edit demo.ts token=${secret}`,
        decisions: ['accept', 'acceptForSession', 'decline', 'cancelled'],
        options: ['accept', 'acceptForSession', 'decline', 'cancelled'],
        optionDetails: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once', extraSecret: secret },
          { optionId: 'allow-always', name: `Always token=${secret}`, kind: 'allow_always' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      }],
    }],
    events: [],
  }

  const snap = viewSnapshot(raw)
  const req = snap.runs[0].pendingRequests[0]
  assert.deepEqual(req.decisions, ['accept', 'acceptForSession', 'decline', 'cancelled'])
  assert.deepEqual(req.options, ['accept', 'acceptForSession', 'decline', 'cancelled'])
  assert.equal(req.tool, 'edit')
  assert.equal(req.command.includes(secret), false)
  assert.deepEqual(req.optionDetails, [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'allow-always', name: 'Always token=[已隐藏]', kind: 'allow_always' },
    { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
  ])
  assert.equal(JSON.stringify(req).includes(secret), false)

  for (const decision of ['accept', 'acceptForSession', 'decline', 'cancelled']) {
    assert.deepEqual(checkedCommand('run.answer', { id: 'R-1', requestId: 'acp-perm-123456', value: decision }), {
      id: 'R-1',
      requestId: 'acp-perm-123456',
      value: decision,
    })
  }
})
