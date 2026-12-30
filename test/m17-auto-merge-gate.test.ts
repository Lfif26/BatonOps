import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { runDirectedVerification } from '../src/verification-runner.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Adapter } from '../src/contracts.ts'
import { Core } from '../src/core.ts'
import { acceptancePlan, requestAcceptance } from '../src/acceptance-plan.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'

function fixture(run: Adapter['run'], root:string) {
  const registry = new Registry()
  registry.modules.set('codex', {
    id: 'codex', title: 'Policy fixture',
    probe: async () => ({available: true}),
    run
  })
  const core = new Core(root, registry)
  const executions = new Map<string, Promise<void>>()
  const execution = core as any
  const execute = execution.execute.bind(core)
  execution.execute = async (task: any, worker: any, ...args: any[]) => {
    const completion = execute(task, worker, ...args)
    executions.set(worker.runId, completion)
    return completion
  }
  return {core, root, store: core.store, executions}
}

function create(core: Core, params = {}) {
  return core.request('task.create', {
    title: '策略接线', prompt: '执行工单', acceptance: '验证策略快照', profileId: 'codex', ...params
  })
}

async function dispatch(core: Core, taskId: string) {
  await core.request('task.dispatch', {id: taskId})
  return core.store.latest(taskId)
}

async function setup(t:TestContext,quality=false,empty=false,delayReview?:()=>Promise<void>,defaults=false,fast=false) {
  const area = mkdtempSync(path.join(tmpdir(), 'gate-'))
  const repo = path.join(area, 'r')
  let owner: Core | undefined
  let pending: Map<string, Promise<void>> | undefined
  t.after(async () => {
    if (pending) for(const execution of pending.values())await execution
    if (owner?.store.db.isOpen) owner.store.db.close()
    rmSync(area, {recursive: true, force: true, maxRetries: 10})
  })
  await initializePublication(repo)
  const {core, store, root, executions} = fixture(async ctx => {
    if (ctx.profile.role?.id === 'review') {
      await delayReview?.()
      const template = ctx.prompt.split(/\r?\n/).map(line => line.trim()).findLast(line => line.startsWith('AO_VERDICT '))
      assert.ok(template)
      const {revision} = JSON.parse(template.slice('AO_VERDICT '.length))
      return {sessionId: 'review-session', text: 'AO_VERDICT ' + JSON.stringify({decision: 'pass', revision, evidence: ['已核对更改']})}
    }
    if(fast){
      mkdirSync(path.join(ctx.cwd,'docs'),{recursive:true})
      writeFileSync(path.join(ctx.cwd,'docs','feature.md'),'policy fixture\n')
    }else if(!empty)writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'policy fixture\n')
    return {text: '执行完成'}
  }, repo)
  owner = core
  pending = executions
  git(root, ['config', 'user.name', 'Policy fixture'])
  git(root, ['config', 'user.email', 'fixture@example.invalid'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  git(root, ['commit', '--allow-empty', '-m', 'baseline'])
  const base = git(root, ['rev-parse', 'HEAD'])
  if(!defaults||quality)for (const id of ['docs', 'review', 'git']) await core.request('module.save', {id, enabled: false})

  if(quality)await core.request('module.save',{id:'review',enabled:true,profileId:'codex'})
  if(!defaults)await core.request('policy.save',{autoQualityReview:quality})
  const head=()=>git(root,['rev-parse','refs/heads/main'])
  async function start(options={}) {
    const {id}=await create(core,options)
    const run=await dispatch(core,id)
    await executions.get(run.id)
    return {id,run}
  }
  return {core,store,head,root,base,start,executions}
}

for(const quality of [false,true])test('默认自动合入一次，无 Git 角色，独审 '+quality,async t=>{
  const {start,core,store,base,head,root}=await setup(t,quality,false,undefined,true)
  const {id}=await start()
  const until=Date.now()+90000
  while(quality&&store.task(id).status==='review'&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(store.task(id).status,'done',JSON.stringify(store.db.prepare("SELECT type,message FROM events").all()))
  if(quality)assert.equal(acceptancePlan(store,id).integrate,false)
  assert.notEqual(head(),base)
  assert.equal(git(root,['show','main:feature.txt']),'policy fixture')
  await (core as any).tryAutoQuality(id,'recovery')
  while((core as any).workflowPending.size||(core as any).publishPending.size)await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(git(root,['rev-list','--first-parent','--count',base+'..main']),'1')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM publish_operations WHERE taskId=?').get(id)?.n,1)
})

test('只禁用 review，不预设策略时自动本地合入',async t=>{
  const {core,start,store,base,head}=await setup(t,false,false,undefined,true)
  await core.request('module.save',{id:'review',enabled:false})
  assert.equal(store.get('runtimePolicy'),null)
  const {id}=await start()
  assert.equal(store.task(id).status,'done')
  assert.notEqual(head(),base)
})

test('显式开启自动独审后关闭 review 模块仍阻断无计划合入',async t=>{
  const {core,start,store,base,head}=await setup(t,true)
  await core.request('module.save',{id:'review',enabled:false})
  assert.equal(store.get('runtimePolicy').autoQualityReview,true)
  const {id,run}=await start()
  await (core as any).autoAccept(id,run.id,true)
  assert.ok(!acceptancePlan(store,id))
  assert.equal(store.task(id).status,'review')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM publish_operations').get()?.n,0)
  assert.equal(head(),base)
})

test('零改动不造空提交',async t=>{
  const {start,base,head}=await setup(t,false,true)
  await start()
  assert.equal(head(),base)
})

for(const mode of ['hold','manual','project','legacy','both'])test('拦截与单次放行 '+mode,async t=>{
  const {start,core,store,base,head}=await setup(t)
  if(mode==='legacy')store.set('runtimePolicy',{autoMerge:false,autoQualityReview:false})
  if(mode==='project')await core.request('policy.save',{manualAcceptance:true})
  const {id,run}=await start({mergeHold:['hold','both'].includes(mode),manualAcceptance:['manual','both'].includes(mode)})
  const gate=(params={})=>core.request('task.mergeGate',{id,...params})
  const review=()=>core.request('task.review',{id})
  const {revision,approval}=await review()
  const accept=(token?:string)=>core.request('task.accept',{id,revision,approval:token,summary:'已核对'})
  assert.equal(head(),base)
  assert.equal(store.task(id).status,'review')
  if(mode==='both'){
    await gate({manualAcceptance:false})
    await assert.rejects(accept(approval),/禁止合入/)
    await gate({manualAcceptance:true,mergeHold:false})
    await assert.rejects(accept(approval),/已变化/)
  }
  await assert.rejects(accept(),/禁止合入|手工验收/)
  await (core as any).autoAccept(id,run.id,true)
  assert.equal(head(),base)
  if(mode==='hold')await gate({mergeHold:false})
  await core.request('task.verify',{id,revision,passed:true,summary:'仅登记'})
  assert.equal(head(),base)
  await accept((await review()).approval)
  assert.equal((await gate({mergeHold:true})).operation.newRef,head())
  assert.notEqual(head(),base)
})

test('同版本重新送审不沿用旧 integrate，重开后禁止合入仍有效',async t=>{
  const {core,root,store,start,base,head}=await setup(t)
  const {id,run}=await start({mergeHold:true})
  for(const role of ['review','git'])await core.request('module.save',{id:role,enabled:true,profileId:'codex'})
  const gate=(mergeHold:boolean)=>core.request('task.mergeGate',{id,mergeHold})
  await gate(false)
  const plan=(mode:string)=>requestAcceptance(store,{id,mode,expectedRevision:store.task(id).revision,requestId:mode})
  assert.equal(plan('integrate').integrate,true)
  await gate(true)
  const renewed=plan('quality')
  assert.equal(renewed.integrate,false)
  assert.equal(renewed.steps.git,undefined)
  const reopened=new Core(root,new Registry())
  try{
    assert.equal((await reopened.request('task.mergeGate',{id})).mergeHold,true)
    await (reopened as any).tryAutoQuality(id,'recovery')
    await (reopened as any).autoAccept(id,run.id)
    assert.equal(head(),base)
  }finally{reopened.store.db.close()}
})

test('核验途中收到禁止合入，在写入前撤销授权',async t=>{
  const {core,start,store,base,head}=await setup(t)
  const {id}=await start({manualAcceptance:true})
  const {approval,revision}=await core.request('task.review',{id})
  const internal=core as any,probe=internal.gitPublication.bind(core)
  internal.gitPublication=async (args:string[])=>{
    const result=await probe(args)
    await core.request('task.mergeGate',{id,mergeHold:true})
    return result
  }
  await assert.rejects(core.request('task.accept',{id,revision,approval,summary:'复核'}),/限制已变化/)
  assert.equal(store.task(id).status,'review')
  assert.equal(head(),base)
})

test('质量通过回调晚于禁止指令，恢复也不能合入',async t=>{
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
  const {core,store,start,head,base,executions}=await setup(t,true,false,async()=>{
    entered.resolve()
    await resume.promise
  })
  const {id}=await start()
  try{
    await entered.promise
    await core.request('task.mergeGate',{id,mergeHold:true,reason:'先别合'})
  }finally{resume.resolve()}
  const child=store.tasks().find(task=>task.parentId===id&&task.kind==='review')
  await executions.get(store.latest(child.id).id)
  while((core as any).workflowPending.size)await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(store.task(child.id).status,'done')
  await (core as any).tryAutoQuality(id,'recovery')
  assert.equal(store.task(id).status,'review')
  assert.equal(head(),base)
})

test('交付版本漂移后不能复用手工放行',async t=>{
  const {core,store,start,head,base}=await setup(t)
  const {id}=await start({manualAcceptance:true})
  const {approval,revision}=await core.request('task.review',{id})
  writeFileSync(path.join(store.latest(id).cwd,'feature.txt'),'changed')
  const next=await core.request('task.review',{id})
  assert.notEqual(next.revision,revision)
  await assert.rejects(core.request('task.accept',{id,revision:next.revision,approval,summary:'旧确认'}),/已变化/)
  assert.equal(head(),base)
})

for(const evidence of ['passed','missing','stale'])test('快速自动路径核对机器实测 '+evidence,async t=>{
  const {core,store,base,head,start,root}=await setup(t,false,false,undefined,false,true)
  await core.request('policy.save',{deliveryMode:'fast'})
  const {id,run}=await start({deliveryMode:'fast',mergeHold:true})
  assert.equal(run.deliveryPolicy.mode,'fast')
  const {revision}=await core.request('task.review',{id})
  const task=store.task(id)
  if(evidence!=='missing'){
    const receipt=await runDirectedVerification({store:store.db,cwd:store.latest(id).cwd,acceptance:task.acceptance,
      identity:{projectId:path.resolve(root),taskId:id,runId:run.id,taskRevision:task.revision},
      revision:{head:revision.split('/')[0],tree:evidence==='stale'?base:revision.split('/')[1],base},
      command:{executable:'node',args:['-e',"require('node:assert').match(require('node:fs').readFileSync('docs/feature.md','utf8'),/fixture/)"]}})
    assert.equal(receipt.outcome,'passed')
  }
  await core.request('task.mergeGate',{id,mergeHold:false})
  await (core as any).tryAutoQuality(id,'worker')
  const events=store.db.prepare("SELECT type,message FROM events WHERE taskId=?").all(id)
  if(evidence==='passed'){
    assert.equal(store.task(id).status,'done',JSON.stringify(events))
    assert.notEqual(head(),base)
  }else{
    assert.equal(store.task(id).status,'review')
    assert.equal(head(),base)
    assert.ok(events.some(e=>String(e.message).includes('evidence_'+evidence)),JSON.stringify(events))
  }
})

for(const late of [false,true])test('最终授权事务与禁止指令排序，已登记来源 '+late,async t=>{
  const {core,store,base,head,start}=await setup(t)
  const {id}=await start({manualAcceptance:true})
  const {revision,approval}=await core.request('task.review',{id})
  const internal=core as any,read=internal.readPublicationBinding.bind(core)
  const tx=store.transaction.bind(store)
  let response:Promise<any>|undefined
  const hold=()=>response=core.request('task.mergeGate',{id,mergeHold:true})
  if(!late)internal.readPublicationBinding=(op:any)=>{
    const result=read(op)
    if(result&&!response&&store.db.prepare("SELECT 1 FROM publish_operations WHERE stage='prepared'").get())
      queueMicrotask(hold)
    return result
  }
  else store.transaction=(fn:any)=>{
    const result=tx(fn)
    if(!response&&!store.db.isTransaction&&store.db.prepare("SELECT 1 FROM publish_acceptance_origins").get()){
      store.transaction=tx
      hold()
    }
    return result
  }
  const pending=core.request('task.accept',{id,revision,approval,summary:'核对'})
  if(late)await pending
  else await assert.rejects(pending,/授权、工作树或交付版本已变化/)
  const gate=await response
  assert.equal(gate?.publishInFlight,true)
  assert.equal(gate.mergeStatus,'verifying_publish')
  const current=await core.request('task.mergeGate',{id})
  assert.equal(current.mergeHold,true)
  if(late){
    assert.equal(current.operation.newRef,head())
    assert.notEqual(head(),base)
  }else{
    assert.equal(head(),base)
    assert.equal(current.operation.stage,'failed_before_git')
    assert.equal(current.publishInFlight,false)
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM publish_operations WHERE stage='prepared'").get()?.n,0)
    assert.equal(git(store.root,['for-each-ref','--format=%(objectname)','refs/ao/publish-barrier']),'')
    await core.request('task.mergeGate',{id,mergeHold:false})
    const fresh=await core.request('task.review',{id})
    await core.request('task.accept',{id,revision:fresh.revision,approval:fresh.approval,summary:'解除后重新核对'})
    assert.equal(store.task(id).status,'done')
    assert.notEqual(head(),base)
    assert.equal((await core.request('task.mergeGate',{id})).operation.newRef,head())
  }
})

test('待人工核验的发布读回明确提示，不显示为仍在自动核对',async t=>{
  const {core,store,start,base,head}=await setup(t)
  const {id,run}=await start({mergeHold:true})
  const stamp=new Date().toISOString()
  store.db.prepare(`INSERT INTO publish_operations(operationId,requestId,deliveryKey,fingerprint,canonicalRepoId,
    projectId,taskId,taskRevision,runId,sourceHead,sourceTree,base,targetBranch,expectedTargetHead,
    bindingRevision,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'needs_manual_verification',?,?)`)
    .run('manual','request','delivery','fingerprint','repo',store.root,id,1,run.id,base,base,base,'main',base,1,stamp,stamp)
  const gate=await core.request('task.mergeGate',{id})
  assert.equal(gate.mergeStatus,'needs_manual_verification')
  assert.equal(gate.publishInFlight,false)
  assert.match(gate.result,/人工核对/)
  assert.equal(head(),base)
})

test('快速证据缺失时自动送独审，通过前目标不动',async t=>{
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
  const {core,store,base,head,start,executions}=await setup(t,true,false,async()=>{
    entered.resolve()
    await resume.promise
  },false,true)
  await core.request('policy.save',{deliveryMode:'fast',autoQualityReview:false})
  const {id}=await start()
  try{
    assert.ok(acceptancePlan(store,id)?.steps.review)
    await entered.promise
    assert.equal(head(),base)
    assert.equal(store.task(id).status,'review')
    await core.request('task.mergeGate',{id,mergeHold:true})
  }finally{resume.resolve()}
  const child=store.tasks().find(task=>task.parentId===id&&task.kind==='review')
  await executions.get(store.latest(child.id).id)
  assert.equal(store.task(child.id).status,'done')
  assert.equal(head(),base)
})
