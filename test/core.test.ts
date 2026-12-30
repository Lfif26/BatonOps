import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { initializePublication } from '../src/repository-verification.ts'
import type { RunContext } from '../src/contracts.ts'

async function project(){
  const dir=mkdtempSync(path.join(tmpdir(),'ao-core-'))
  rmdirSync(dir)
  await initializePublication(dir)
  git(dir,['config','user.name','AO Fixture'])
  git(dir,['config','user.email','fixture@localhost'])
  writeFileSync(path.join(dir,'README.md'),'test\n')
  git(dir,['add','README.md']);git(dir,['commit','-m','baseline'])
  return dir
}
async function setup(run:(ctx:RunContext)=>Promise<{text:string,sessionId?:string}>,root?:string){
  root = root ?? await project()
  const plugins=new Registry()
  plugins.modules.set('dsh',{id:'dsh',title:'Test',probe:async()=>({available:true,capabilities:[]}),run})
  return {core:new Core(root,plugins),root}
}
// 首轮要运行到配置时限才释放名额，次轮还要检出工作树；按实际时间等待，避免固定轮询次数先超时。
async function wait(core:Core,taskId:string,status:string,timeoutMs=15000){
  const until=Date.now()+timeoutMs
  while(Date.now()<until){
    const t=core.store.task(taskId)
    if(t.status===status)return t
    if(t.status==='failed')throw new Error(core.store.latest(taskId).error)
    await delay(25)
  }
  throw Error('等待 '+status+' 超时，当前 '+core.store.task(taskId).status)
}
const create=(core:Core,title:string,extra:any={})=>core.request('task.create',{title,prompt:title,acceptance:'review',profileId:'dsh',...extra})

async function closeCore(core:Core){
  if(!core.store.db.isOpen)return
  const idle=new Promise<void>(resolve=>{core.onIdleClose=resolve})
  await core.request('shutdown',{mode:'stop'})
  await idle
  core.store.db.close()
}

test('同一执行配置到期释放名额，排队工单在自己的工作树接续执行',{timeout:90000},async t=>{
  let entered=()=>{},running=0,peak=0
  const firstStarted=new Promise<void>(resolve=>{entered=resolve})
  const {core}=await setup(async ctx=>{
    peak=Math.max(peak,++running)
    try {
      if(ctx.prompt.includes('等待超时用例')) {
        entered()
        await new Promise<void>((_,reject)=>{
          if(ctx.signal.aborted)reject(ctx.signal.reason)
          else ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason),{once:true})
        })
      }
      return {text:'已接续'}
    } finally {running--}
  })
  t.after(()=>closeCore(core),{timeout:10000})
  await core.request('policy.save',{manualAcceptance:true})
  await core.request('project.settings',{concurrency:2})
  // 配置时限包含检出工作树及核对其仓库身份，给适配器留出启动时间。
  await core.request('profile.save',{id:'dsh',timeoutMs:15000,maxConcurrency:1})
  const first=await create(core,'等待超时用例'),next=await create(core,'等待同配置名额')
  await core.request('task.dispatch',{id:first.id});await firstStarted
  await core.request('task.dispatch',{id:next.id})
  assert.equal(core.store.task(next.id).status,'queued')
  await wait(core,next.id,'review',45000)
  await t.waitFor(()=>assert.equal(core.live.size,0),{timeout:10000})
  const expired=core.store.latest(first.id),success=core.store.latest(next.id)
  assert.equal(expired.status,'failed')
  assert.match(expired.error,/执行配置时限/)
  assert.equal(success.status,'succeeded')
  assert.notEqual(success.cwd,expired.cwd)
  assert.equal(peak,1)
  assert.equal(core.live.size,0)
})

test('项目默认配置仅影响新工单，可持久切换并由单张工单覆盖',async t=>{
  const {core,root}=await setup(async()=>({text:'ok'}))
  const spec={title:'test',prompt:'检查配置',acceptance:'核对记录'}
  const first=await core.request('task.create',spec)
  assert.equal(first.profileId,'codex')
  await core.request('project.settings',{defaultProfileId:'dsh',concurrency:3})
  assert.equal((await core.request('task.create',spec)).profileId,'dsh')
  assert.equal((await core.request('task.create',{...spec,profileId:'codex'})).profileId,'codex')
  await assert.rejects(core.request('project.settings',{defaultProfileId:'opencodex',concurrency:1}),/启用/)
  assert.equal(core.snapshot().project.concurrency,3)
  assert.equal(core.store.task(first.id).profileId,'codex')
  core.store.db.close()
  const second=new Core(root)
  t.after(()=>second.store.db.close())
  assert.equal(second.snapshot().project.defaultProfileId,'dsh')
})

test('取回同一原生交付只建立一次运行并保留额度事件，取消后不能复活',async t=>{
  const {core}=await setup(async ctx=>{
    ctx.emit({type:'session',sessionId:'test-native',message:'ready'})
    throw Object.assign(Error('quota'),{code:'QUOTA'})
  })
  t.after(()=>core.store.db.close())
  const adapter=await core.registry.load('dsh')
  let entered=()=>{}, release=()=>{}
  adapter.readCompletedNativeTurn=async run=>{
    assert.equal(run.sessionId,'test-native')
    entered()
    await new Promise<void>(done=>{release=done})
    return {turnId:'later',text:'已完成'}
  }
  const task=await create(core,'同步已完成回合')
  await core.request('task.dispatch',{id:task.id})
  await wait(core,task.id,'blocked')
  const source=core.store.latest(task.id)
  const reading=new Promise<void>(done=>{entered=done})
  const first=core.request('run.sync',{id:source.id})
  await reading
  await core.request('task.cancel',{id:task.id})
  release()
  await assert.rejects(first,/变化/)
  assert.equal(core.store.task(task.id).status,'cancelled')
  assert.equal(core.store.runs().length,1)
  await assert.rejects(core.request('run.followNative',{id:source.id,expectedRevision:0}),/版本/)
  const followed=await core.request('run.followNative',{id:source.id,expectedRevision:core.store.task(task.id).revision})
  assert.equal(followed.status,'external')
  assert.equal(core.snapshot().tasks.find(t=>t.id===task.id).followRunId,source.id)
  await core.request('task.cancel',{id:task.id})
  await assert.rejects(core.request('run.sync',{id:source.id}),/受阻|失联/)
  const next=await create(core,'可验收交付')
  await core.request('task.dispatch',{id:next.id})
  await wait(core,next.id,'blocked')
  const failed=core.store.latest(next.id)
  adapter.readCompletedNativeTurn=async()=>({turnId:'finished',text:'可验收'})
  const records=await Promise.all([1,2].map(()=>core.request('run.sync',{id:failed.id})))
  assert.equal(records[0].id,records[1].id)
  assert.equal(core.store.task(next.id).status,'review')
  assert.equal(core.store.run(failed.id).status,'quota_blocked')
  assert.equal(core.store.latest(next.id).resumedFrom,failed.id)
  assert.equal(core.store.latest(next.id).cwd,failed.cwd)
})

test('Codex 常规额度与用量只更新状态不写时间线，OpenCodex 忽略账户限流',async t=>{
  const {core}=await setup(async()=>({text:'unused'}))
  t.after(()=>core.store.db.close())
  const run=async(ctx:RunContext)=>{
    ctx.emit({type:'quota',message:'Codex rate limit update',data:{usedPercent:95,resetsAt:1700000000}})
    ctx.emit({type:'usage',message:'Codex token usage',data:{totalTokens:15}})
    return {text:'完成',sessionId:ctx.profile.adapter+'-session'}
  }
  core.registry.modules.set('codex',{id:'codex',title:'Codex fixture',probe:async()=>({available:true,capabilities:[]}),run})
  core.registry.modules.set('opencodex',{id:'opencodex',title:'OpenCodex fixture',probe:async()=>({available:true,capabilities:[]}),run})
  await core.request('plugins.set',{id:'opencodex',enabled:true})

  const native=await create(core,'原生额度',{profileId:'codex'})
  await core.request('task.dispatch',{id:native.id})
  await wait(core,native.id,'review')
  const nativeSnapshot=core.snapshot()
  assert.equal(nativeSnapshot.quota.codex.usedPercent,95)
  assert.equal(nativeSnapshot.usage.codex.totalTokens,15)
  assert.equal(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type='quota.warning'").get()?.n,1)
  assert.equal(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type IN ('quota','usage')").get()?.n,0)

  const openCodex=await create(core,'DS 账户限流',{profileId:'opencodex'})
  await core.request('task.dispatch',{id:openCodex.id})
  await wait(core,openCodex.id,'review')
  const openCodexSnapshot=core.snapshot()
  assert.equal(openCodexSnapshot.quota.opencodex,undefined)
  assert.equal(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type='quota.warning'").get()?.n,1)
  assert.equal(openCodexSnapshot.usage.opencodex.totalTokens,15)
})

test('新增 Harness 经同一工单入口派发、读取会话，关闭后仍可查执行记录',async t=>{
  const plugins=mkdtempSync(path.join(tmpdir(),'ao-adapters-'))
  const dir=path.join(plugins,'sample')
  mkdirSync(dir)
  writeFileSync(path.join(dir,'adapter.json'),JSON.stringify({id:'sample',title:'测试 Harness',profileFields:{edition:'string'}}))
  writeFileSync(path.join(dir,'adapter.mjs'),`
    export default {
      id:'sample',title:'测试 Harness',probe:async()=>({available:true,capabilities:[]}),
      run:async({profile,emit})=>{emit({type:'session',sessionId:'sample-session',message:'ready',data:{model:'sample-model'}});return {text:profile.edition,sessionId:'sample-session'}},
      getSessionAccess:async()=>({mode:'sample',description:'测试记录',actions:[{id:'record',label:'复制记录'}]}),
      performSessionAction:async(run,action)=>{if(action!=='record')throw Error('未知操作');return {kind:'copy',text:run.sessionId}}
    }`)
  const core=new Core(await project(),new Registry(plugins))
  t.after(()=>core.store.db.close())
  await core.request('profile.save',{id:'sample-p',name:'本地样例',adapter:'sample',edition:'ok'})
  await core.request('plugins.set',{id:'sample',enabled:true})
  await core.request('project.settings',{defaultProfileId:'sample-p'})
  const task=await core.request('task.create',{title:'验证',prompt:'运行',acceptance:'记录'})
  await core.request('task.dispatch',{id:task.id})
  await wait(core,task.id,'review')
  const run=core.store.latest(task.id)
  assert.equal(run.result,'ok')
  assert.equal(core.snapshot().runs.find((item:any)=>item.id===run.id)?.reportedModel,'sample-model')
  assert.equal((await core.request('run.history',{id:run.id})).mode,'sample')
  assert.deepEqual(await core.request('run.historyAction',{id:run.id,action:'record'}),{kind:'copy',text:'sample-session'})
  await core.request('plugins.set',{id:'sample',enabled:false})
  assert.deepEqual((await core.request('run.history',{id:run.id})).actions.map((a:any)=>a.id),['copy'])
  await assert.rejects(core.request('run.historyAction',{id:run.id,action:'record'}))
})
test('独立工作树、依赖、重复派发、原生任务版本、差异验收与重启',async t=>{
  let calls=0
  const {core,root}=await setup(async ctx=>{
    calls++
    const file='feature-'+calls+'.txt'
    writeFileSync(path.join(ctx.cwd,file),'ok')
    for(const revision of [2,1])ctx.emit({type:'activity',message:'共享任务',data:{nativeTeamTask:{id:'task-1',revision,status:revision===2?'completed':'pending'}}})
    ctx.emit({type:'usage',message:'账本',data:{amount:0.12,currency:'CNY',source:'fixture'}})
    return {text:'已完成 '+file,sessionId:'session-fixture-'+calls}
  })
  t.after(()=>closeCore(core),{timeout:10000})
  await core.request('policy.save',{manualAcceptance:true})
  const first=await create(core,'first',{requestId:'stable-create'})
  await core.request('module.save',{id:'docs',enabled:false,expectedRevision:1})
  await core.request('profile.save',{id:'dsh-team',name:'DSH 共享任务',adapter:'dsh',agentTeams:true})
  assert.equal(core.store.profiles().find(p=>p.id==='dsh-team')?.agentTeams,true)
  await assert.rejects(core.request('profile.save',{id:'dsh-team',agentTeams:'false'}),/agentTeams/)
  assert.equal((await core.request('profile.save',{id:'dsh-team',adapter:'codex'})).agentTeams,undefined)
  assert.equal((await create(core,'first',{requestId:'stable-create'})).id,first.id)
  const next=await create(core,'next',{dependencies:[first.id]})
  await assert.rejects(core.request('task.edit',{id:first.id,dependencies:[next.id]}),/循环/)
  await assert.rejects(core.request('task.edit',{id:first.id,expectedRevision:0}),/版本/)
  await core.request('task.dispatch',{id:next.id})
  await Promise.all([core.request('task.dispatch',{id:first.id}),core.request('task.dispatch',{id:first.id})])
  await wait(core,first.id,'review')
  await t.waitFor(()=>assert.equal(core.live.size,0),{timeout:10000})
  assert.equal(calls,1);assert.equal(core.store.task(next.id).status,'waiting')
  const run=core.store.latest(first.id)
  const snapshot=core.snapshot()
  assert.equal(snapshot.runs[0].nativeTeamTasks[0].revision,2)
  assert.equal(snapshot.usage.dsh.amount,0.12)
  const inspected=await core.request('task.review',{id:first.id})
  assert.match(inspected.diff,/feature-1.txt/)
  writeFileSync(path.join(run.cwd,'feature-1.txt'),'reviewed')
  await assert.rejects(core.request('task.accept',{id:first.id,revision:inspected.revision,approval:inspected.approval,summary:'ok'}),/重新查看/)
  const newer=await core.request('task.review',{id:first.id})
  writeFileSync(path.join(root,'unrelated-local-note.txt'),'user note')
  const final=await core.request('task.accept',{id:first.id,revision:newer.revision,approval:newer.approval,summary:'verified'})
  assert.equal(readFileSync(path.join(root,'unrelated-local-note.txt'),'utf8'),'user note')
  assert.ok(final.commit);assert.equal(readFileSync(path.join(root,'feature-1.txt'),'utf8'),'reviewed')
  await wait(core,next.id,'review')
  await t.waitFor(()=>assert.equal(core.live.size,0),{timeout:10000})
  assert.equal(calls,2)
  const drained=await core.request('shutdown',{mode:'drain'})
  assert.deepEqual(drained.pendingReviews,[next.id])
  assert.deepEqual(core.snapshot().project.pendingDrain,[])
  await core.request('shutdown.cancel')
  await closeCore(core)
  const restored=new Core(root)
  t.after(()=>closeCore(restored),{timeout:10000})
  assert.equal(restored.store.task(first.id).status,'done')
  assert.equal(restored.store.task(next.id).status,'review')
  assert.equal(restored.store.runs().length,2)
})
test('权限上限、审批答复、取消与丢失终态均不会误报成功',async()=>{
  let active=false
  const {core,root}=await setup(async ctx=>{
    assert.equal(ctx.profile.permissionMode,'read-only')
    ctx.bind({answer:async(id,value)=>{assert.equal(id,'q');assert.equal(value,'rejected')}})
    ctx.emit({type:'approval',message:'review',data:{requestId:'q'}})
    active=true
    return new Promise((_,reject)=>ctx.signal.addEventListener('abort',()=>reject(Error('stopped')),{once:true}))
  })
  const t=await create(core,'cancel')
  await core.request('project.settings',{permissionMode:'read-only'})
  await core.request('task.dispatch',{id:t.id})
  for(let i=0;i<100&&!active;i++) await delay(20)
  const run=core.store.latest(t.id)
  assert.equal(core.snapshot().runs[0].pendingRequests.length,1)
  await core.request('run.answer',{id:run.id,requestId:'q',value:'rejected'})
  assert.equal(core.snapshot().runs[0].pendingRequests.length,0)
  await core.request('task.cancel',{id:t.id});await wait(core,t.id,'cancelled')
  core.store.markRun(run.id,'running');core.store.markTask(t.id,'running')
  core.store.db.close()
  const restored=new Core(root)
  assert.equal(restored.store.latest(t.id).status,'lost')
  assert.equal(restored.store.task(t.id).status,'blocked')
  assert.equal(restored.store.runs().length,1)
  restored.store.db.close()
})
test('两个窗口同时回答同一请求只发送一次，延迟确认保留原生运行终态',async()=>{
  const requestsReady=Promise.withResolvers<void>()
  const finishTurn=Promise.withResolvers<void>()
  const confirmAnswer=Promise.withResolvers<void>()
  const sent:string[]=[]
  let failFirst=true
  const {core}=await setup(async ctx=>{
    ctx.bind({async answer(id,value){
      if(id==='other' && failFirst){failFirst=false;throw Error('尚未送达')}
      sent.push(id+' '+value)
      if(id==='slow') await confirmAnswer.promise
    }})
    for(const requestId of ['slow','other']) ctx.emit({type:'approval',message:'test',data:{requestId}})
    requestsReady.resolve()
    await finishTurn.promise
    return {text:'原生回合已结束'}
  })
  try {
    const task=await create(core,'并发审批')
    await core.request('task.dispatch',{id:task.id})
    await requestsReady.promise
    const run=core.store.latest(task.id)
    const answer=(requestId:string,value:string)=>core.request('run.answer',{id:run.id,requestId,value})
    const answers=Promise.allSettled([answer('slow','允许一次'),answer('slow','拒绝')])
    await assert.rejects(answer('other','拒绝'),/尚未送达/)
    await answer('other','拒绝')
    finishTurn.resolve()
    await wait(core,task.id,'review')
    confirmAnswer.resolve()
    const [first,duplicate]=await answers
    assert.equal(first.status,'fulfilled')
    assert.equal(duplicate.status,'rejected')
    assert.deepEqual(sent,['slow 允许一次','other 拒绝'])
    assert.equal(core.store.run(run.id).status,'succeeded')
    assert.equal(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE runId=? AND type='user.answered'").get(run.id)?.n,2)
  } finally {
    finishTurn.resolve()
    confirmAnswer.resolve()
    core.store.db.close()
  }
})

test('额度受阻后接力，保留前一次工作树的改动',async()=>{
  let n=0
  const {core}=await setup(async ctx=>{
    n++
    if(n===1){writeFileSync(path.join(ctx.cwd,'partial.txt'),'progress');throw Object.assign(Error('quota'),{code:'QUOTA'})}
    assert.equal(readFileSync(path.join(ctx.cwd,'partial.txt'),'utf8'),'progress')
    return {text:'finished'}
  })
  const t=await create(core,'handoff')
  await core.request('task.dispatch',{id:t.id});await wait(core,t.id,'blocked')
  await core.request('task.changes',{id:t.id,message:'continue',profileId:'dsh-api'})
  await wait(core,t.id,'review')
  assert.equal(core.store.runs().length,2)
  assert.match((await core.request('task.review',{id:t.id})).diff,/partial.txt/)
  core.store.db.close()
})

test('里程碑派出一次文档 Agent，验收文档不会递归，手工更新可重试',async t=>{
  const {core,root}=await setup(async ctx=>{
    if(ctx.profile.role?.id==='worker'){
      writeFileSync(path.join(ctx.cwd,'feature.txt'),'ok')
      return {text:'已实现功能'}
    }
    writeFileSync(path.join(ctx.cwd,'README.md'),'# 已验收的功能\n')
    return {text:'已更新说明'}
  })
  t.after(()=>core.store.db.close())
  await core.request('project.settings',{defaultProfileId:'dsh'})
  await core.request('module.save',{id:'docs',enabled:true,trigger:'milestone'})
  await core.request('docs.settings',{style:'microsoft',template:''})
  const src=await create(core,'功能测试专用')
  await core.request('task.dispatch',{id:src.id})
  await wait(core,src.id,'review')
  const accept=async(id:string)=>{
    const rev=await core.request('task.review',{id})
    return core.request('task.accept',{id,revision:rev.revision,summary:'已检查差异'})
  }
  await accept(src.id)
  await accept(src.id)
  let doc
  for(let i=0;i<150 && !doc;i++){doc=core.store.tasks().find(t=>t.sourceTaskId===src.id);if(!doc)await delay(30)}
  assert.equal(doc?.kind,'docs')
  await wait(core,doc.id,'review')
  const published=await accept(doc.id)
  assert.ok(published.operationId,'documentation must share the B3 publisher')
  assert.equal(core.store.db.prepare('SELECT stage FROM publish_operations WHERE operationId=?').get(published.operationId)?.stage,'cleaned')
  const state=await core.request('docs.list')
  assert.equal(state.jobs.filter((j:any)=>j.sourceTaskId===src.id).length,1)
  const linked=state.links.find((l:any)=>l.path==='README.md')?.tasks
  assert.ok(linked.some((t:any)=>t.id===src.id))
  assert.equal(linked.find((t:any)=>t.id===doc.id)?.commit,published.commit)
  assert.equal(core.store.tasks().filter(x=>x.kind==='docs').length,1)
  const contents=readFileSync(path.join(root,'README.md'),'utf8')
  assert.equal(contents.replaceAll('\r\n','\n'),'# 已验收的功能\n')
  assert.equal((await core.request('docs.read',{path:'README.md'})).text,contents)
  const manual=await core.request('docs.request',{requestId:'recorded-click'})
  const repeated=await core.request('docs.request',{requestId:'recorded-click'})
  assert.equal(manual.id,repeated.id)
  await wait(core,manual.id,'review')
})

test('另一个窗口取消受阻工单后，旧接力表单不能再次派出 Worker',async t=>{
  const {viewSnapshot,checkedCommand}=await import('../desktop/bridge.mjs')
  const {core}=await setup(async()=>{throw Object.assign(Error('quota'),{code:'QUOTA'})})
  t.after(()=>core.store.db.close())
  const task=await create(core,'取消旧接力')
  await core.request('task.dispatch',{id:task.id})
  await wait(core,task.id,'blocked')
  const before=viewSnapshot(core.snapshot()).tasks.find((item:any)=>item.id===task.id)
  assert.ok(Number.isSafeInteger(before.revision))
  const request=checkedCommand('task.dispatch',{id:task.id,profileId:'dsh-api',expectedRevision:before.revision})
  await core.request('task.cancel',{id:task.id})
  await assert.rejects(core.request('task.dispatch',request),/任务版本已变化/)
  assert.equal(core.store.task(task.id).status,'cancelled')
  assert.equal(core.store.runs().length,1)
  assert.equal(core.store.runs()[0].status,'quota_blocked')
})

test('看板保存的角色步骤在隔离工作树真实执行，最后由父工单验收',async t=>{
  const {core,root}=await setup(async ctx=>{
    if(ctx.profile.role?.id==='review') {
      assert.equal(readFileSync(path.join(ctx.cwd,'feature.txt'),'utf8'),'feature')
      writeFileSync(path.join(ctx.cwd,'review.txt'),'review')
    } else writeFileSync(path.join(ctx.cwd,'feature.txt'),'feature')
    return {text:'完成当前步骤'}
  })
  t.after(()=>core.store.db.close())
  await core.request('module.save',{id:'docs',enabled:false})
  await core.request('module.save',{id:'review',enabled:true})
  const initial=git(root,['rev-parse','HEAD'])
  const task=await create(core,'功能开发')
  await core.request('task.update',{id:task.id,expectedRevision:task.revision,workflow:[{id:'r1',moduleId:'review'}]})
  await core.request('task.dispatch',{id:task.id})
  await wait(core,task.id,'review')
  const findChild=()=>core.store.tasks().find(t=>t.parentId===task.id)
  const childDeadline=Date.now()+90000
  let child=findChild()
  while(!child && Date.now()<childDeadline){
    await delay(25)
    child=findChild()
  }
  assert.ok(child)
  await wait(core,child.id,'review')
  const accept=async(id:string)=>{
    const result=await core.request('task.review',{id})
    return core.request('task.accept',{id,revision:result.revision,summary:'逐项复核'})
  }
  await assert.rejects(accept(task.id),/流程尚未完成/)
  const feature=path.join(core.store.latest(task.id).cwd,'feature.txt')
  writeFileSync(feature,'审查期间另行修改')
  await assert.rejects(accept(child.id),/质量审查期间父工作树已变化/)
  writeFileSync(feature,'feature')
  await accept(child.id)
  assert.equal(git(root,['rev-parse','HEAD']),initial)
  assert.equal(readFileSync(path.join(core.store.latest(task.id).cwd,'review.txt'),'utf8'),'review')
  assert.equal((await core.request('workflow.view',{id:task.id})).canAccept,true)
  writeFileSync(feature,'审查通过后另行修改')
  await assert.rejects(accept(task.id),/超出了质量角色已审的版本/)
  assert.equal(git(root,['rev-parse','HEAD']),initial)
  writeFileSync(feature,'feature')
  await accept(task.id)
  assert.equal(readFileSync(path.join(root,'review.txt'),'utf8'),'review')
  assert.equal(readFileSync(path.join(root,'feature.txt'),'utf8'),'feature')
})

test('真实派生等待并发名额并继承申请时的文件，原工单保留自己的后续更改',async t=>{
  let ready=()=>{},finish=()=>{}
  const sourceReady=new Promise<void>(r=>{ready=r}),continueSource=new Promise<void>(r=>{finish=r})
  const {core}=await setup(async ctx=>{
    if(ctx.prompt.includes('交接包') || ctx.prompt.includes('总控补充')) {
      assert.equal(readFileSync(path.join(ctx.cwd,'draft.txt'),'utf8'),'before')
      return {text:'派生独立完成'}
    }
    writeFileSync(path.join(ctx.cwd,'draft.txt'),'before');ready()
    await continueSource
    writeFileSync(path.join(ctx.cwd,'draft.txt'),'after');return {text:'来源独立完成'}
  })
  t.after(()=>core.store.db.close())
  await core.request('project.settings',{concurrency:1})
  const source=await create(core,'原始工单')
  await core.request('module.save',{id:'docs',enabled:false})
  await core.request('task.dispatch',{id:source.id});await sourceReady
  const r=core.store.latest(source.id),payload={id:source.id,fromRunId:r.id,profileId:'dsh',mode:'fork',note:'保存当前文件',expectedRevision:core.store.task(source.id).revision,requestId:'fork-once'}
  const preview=await core.request('task.handoffPreview',payload)
  assert.ok(preview.text.includes('保存当前文件'))
  const fork=await core.request('task.handoff',payload)
  assert.ok(fork.targetTaskId && fork.targetTaskId!==source.id)
  assert.equal(fork.status,'ready')
  assert.equal((await core.request('task.handoff',payload)).id,fork.id)
  finish()
  await wait(core,source.id,'review');await wait(core,fork.targetTaskId,'review')
  const next=core.store.latest(fork.targetTaskId)
  assert.notEqual(next.cwd,r.cwd)
  assert.equal(readFileSync(path.join(r.cwd,'draft.txt'),'utf8'),'after')
  assert.equal(core.snapshot().tasks.find(t=>t.id===source.id).handoff.targetRunId,next.id)
  // 旧库可能把原项目提交保存在 run.base；派生增量的起点仍应取交接时的记录。
  core.store.db.prepare('UPDATE runs SET base=? WHERE id=?').run(r.base,next.id)
  const forkView=await core.request('task.review',{id:fork.targetTaskId})
  assert.equal(forkView.stat,'')
  const forkAccept={id:fork.targetTaskId,revision:forkView.revision,summary:'验证派生实际增量'}
  await assert.rejects(core.request('task.accept',forkAccept),/先验收来源工单/)
  const original=await core.request('task.review',{id:source.id})
  await core.request('task.accept',{id:source.id,revision:original.revision,summary:'通过来源的新内容'})
  const accepted=await core.request('task.accept',forkAccept)
  assert.equal(accepted.changed,false)
  assert.equal(accepted.operationId,undefined,'an empty fork must not trigger any Git publication')
  assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM publish_operations WHERE taskId=?').get(fork.targetTaskId)?.n,0)
  assert.equal(readFileSync(path.join(core.store.root,'draft.txt'),'utf8'),'after')
})
