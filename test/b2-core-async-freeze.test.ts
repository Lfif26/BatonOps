import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test, {type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {Core} from '../src/core.ts'
import {git} from '../src/git.ts'
import {Registry} from '../src/registry.ts'
import {initializePublication, recordManagedWorktreeBirth} from '../src/repository-verification.ts'
import type {RunContext} from '../src/contracts.ts'

const budget=90_000
function deferred(){
  let resolve!:()=>void
  const promise=new Promise<void>(done=>{resolve=done})
  return {promise,resolve}
}
async function until<T>(read:()=>T|null|undefined|false,label:string):Promise<T>{
  const deadline=Date.now()+budget
  while(Date.now()<deadline){
    const value=read()
    if(value)return value
    await delay(25)
  }
  throw Error('等待 '+label+' 超时')
}
const quote=(value:string)=>"'"+value.replaceAll('\\','/').replaceAll("'","'\\''")+"'"
function workflowIndexes(root:string):string[]{
  const index=path.join(root,'.ao','indexes')
  return existsSync(index)?readdirSync(index).filter(item=>item.startsWith('workflow-')):[]
}
function beginStop(core:Core,mode:'stop'|'drain'='stop'){
  const done=deferred()
  if(!core.store.db.isOpen){done.resolve();return {done:done.promise,request:Promise.resolve()}}
  core.onIdleClose=()=>{
    if(core.store.db.isOpen)core.store.db.close()
    done.resolve()
  }
  return {done:done.promise,request:core.request('shutdown',{mode})}
}
async function fixture(t:TestContext,run:(ctx:RunContext)=>Promise<{text:string;sessionId?:string}>=async()=>({text:'stub'})){
  const owner=realpathSync(tmpdir()),temp=mkdtempSync(path.join(owner,'b2c-')),root=path.join(temp,'r')
  const cleanups:(()=>void)[]=[]
  let core:Core|undefined
  t.after(async()=>{
    for(const release of cleanups)release()
    if(core?.store.db.isOpen){
      const stop=beginStop(core)
      await stop.request
      await until(()=>!core!.store.db.isOpen,'fixture close')
      await stop.done
    }
    assert.deepEqual(workflowIndexes(root),[])
    const resolved=realpathSync(temp)
    assert.equal(path.dirname(resolved),owner)
    assert.ok(path.basename(resolved).startsWith('b2c-'))
    rmSync(resolved,{recursive:true,force:true,maxRetries:12,retryDelay:60})
    assert.equal(existsSync(resolved),false)
  })
  await initializePublication(root)
  git(root,['config','user.name','B2 Core Fixture'])
  git(root,['config','user.email','fixture@localhost'])
  git(root,['config','commit.gpgsign','false'])
  writeFileSync(path.join(root,'.gitattributes'),'slow.txt filter=fixture\n')
  git(root,['add','.gitattributes'])
  git(root,['commit','-m','seed'])
  const base=git(root,['rev-parse','HEAD'])
  const registry=new Registry()
  registry.modules.set('dsh',{id:'dsh',title:'B2 Core Fixture',probe:async()=>({available:true}),run})
  core=new Core(root,registry)
  await core.request('module.save',{id:'docs',enabled:false})
  await core.request('module.save',{id:'review',enabled:true,profileId:'dsh'})
  await core.request('policy.save',{autoQualityReview:false})
  await core.request('ping')
  const gate=({armed=true,fail=false}:{armed?:boolean;fail?:boolean}={})=>{
    const filter=path.join(temp,'filter.cjs'),marker=path.join(temp,'entered'),release=path.join(temp,'release'),left=path.join(temp,'left')
    const trigger=path.join(temp,'filter-armed'),arm=()=>writeFileSync(trigger,'fixture armed')
    if(armed)arm()
    writeFileSync(filter,[
      "const fs=require('node:fs');const input=fs.readFileSync(0)",
      "const [marker,release,left,trigger,fail]=process.argv.slice(2);const started=Date.now()",
      "if(!fs.existsSync(trigger)){process.stdout.write(input);return}",
      "fs.appendFileSync(marker,'1\\n')",
      "const poll=setInterval(()=>{if(fs.existsSync(release)||Date.now()-started>20000){clearInterval(poll);fs.appendFileSync(left,'1\\n');if(fail==='true')process.exitCode=1;else process.stdout.write(input)}},20)"
    ].join('\n'))
    git(root,['config','filter.fixture.clean',[process.execPath,filter,marker,release,left,trigger,String(fail)].map(quote).join(' ')])
    git(root,['config','filter.fixture.required','true'])
    if(!armed){
      const smudge=path.join(temp,'filter-smudge.cjs')
      writeFileSync(smudge,'process.stdin.pipe(process.stdout)')
      git(root,['config','filter.fixture.smudge',[process.execPath,smudge].map(quote).join(' ')])
    }
    const open=()=>writeFileSync(release,'fixture released')
    cleanups.push(open)
    const readCount=(file:string)=>existsSync(file)?readFileSync(file,'utf8').trim().split(/\n/).length:0
    return {open,arm,release,count:()=>readCount(marker),held:()=>readCount(marker)>readCount(left)}
  }
  const reopen=async()=>{
    const closing=beginStop(core!)
    await closing.request
    await closing.done
    core=new Core(root,registry)
    return core
  }
  return {root,temp,get core(){return core!},base,cleanups,gate,reopen}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function task(f:Fixture){
  return f.core.request('task.create',{title:'B2 Core stub',prompt:'Develop a local fixture',acceptance:'Validate fixture',profileId:'dsh'})
}
function insertRun(f:Fixture,taskId:string,id:string,cwd:string,branch:string){
  const at=new Date().toISOString(),attempt='A-'+id,s=f.core.store
  s.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run(attempt,taskId,at)
  s.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt,cwd,branch,base,target,result) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,taskId,attempt,'succeeded',JSON.stringify({id:'dsh',adapter:'dsh',name:'Fixture',permissionMode:'workspace-write'}),
      at,at,cwd,branch,f.base,'main','Fixture completed')
  return s.run(id)
}
async function source(f:Fixture,suffix=''){
  const t=await task(f),cwd=path.join(f.temp,'w'+suffix),branch='fixture-work'+suffix
  git(f.root,['worktree','add','-b',branch,cwd,f.base])
  await recordManagedWorktreeBirth(f.root,cwd)
  const run=insertRun(f,t.id,'R-source'+suffix,cwd,branch)
  f.core.store.markTask(t.id,'review')
  writeFileSync(path.join(cwd,'slow.txt'),'source fixture\n')
  const input={id:t.id,requestId:'manual-fixture'+suffix,expectedRevision:f.core.store.task(t.id).revision,mode:'quality'}
  return {t,run,input}
}
async function pingWhileHeld(core:Core,gate:ReturnType<Fixture['gate']>){
  await until(()=>gate.count()>0,'过滤器进入慢 Git')
  assert.ok(gate.held(),'must observe an active filter, not merely an old marker')
  assert.equal(existsSync(gate.release),false)
  assert.equal(core.store.db.isTransaction,false,'冻结必须位于 SQLite 事务之外')
  const start=performance.now()
  const timer=new AbortController()
  const both=Promise.all([core.request('ping'),core.request('snapshot.summary')])
  try{
    const values=await Promise.race([
      both,
      delay(1000,undefined,{signal:timer.signal}).then(()=>assert.fail('慢 Git 未释放时 IPC 不应等待'))
    ])
    assert.equal(values[0].version,1)
    assert.ok(values[1].cursor)
    assert.ok(performance.now()-start<1000,'只读 IPC 需明显早于慢 Git 的保底释放')
    assert.equal(existsSync(gate.release),false)
    assert.ok(gate.held(),'both IPC responses must precede actual Git filter exit')
  } finally {timer.abort()}
}

test('Core assurance.request is nonblocking at initial registration and deduplicates replay',async t=>{
  const review=deferred()
  const f=await fixture(t,async()=>{await review.promise;return {text:'fixture review',sessionId:'review-session'}})
  f.cleanups.push(review.resolve)
  const {t:parent,input}=await source(f),gate=f.gate()
  const first=f.core.request('assurance.request',input)
  void first.catch(()=>{})
  try{
    await pingWhileHeld(f.core,gate)
    const replay=f.core.request('assurance.request',{...input})
    void replay.catch(()=>{})
    await delay(100)
    assert.equal(gate.count(),1)
    gate.open()
    const [x,y]=await Promise.all([first,replay])
    assert.equal(x.latest.review.childTaskId,y.latest.review.childTaskId)
    assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,1)
    assert.equal(f.core.store.events(0,parent.id,300).filter(e=>e.type==='assurance.requested').length,1)
    assert.deepEqual(workflowIndexes(f.root),[])
  } finally {gate.open()}
})

test('Core worker onReview advances an explicit workflow without blocking read IPC',async t=>{
  const review=deferred()
  const f=await fixture(t,async ctx=>{
    if(ctx.profile.role?.id==='review'){await review.promise;return {text:'fixture review',sessionId:'review-session'}}
    writeFileSync(path.join(ctx.cwd,'slow.txt'),'worker change\n')
    return {text:'worker delivered',sessionId:'source-session'}
  })
  f.cleanups.push(review.resolve)
  const parent=await task(f)
  f.core.store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run(JSON.stringify([{id:'s1',moduleId:'review',status:'pending'}]),parent.id)
  const gate=f.gate()
  await f.core.request('task.dispatch',{id:parent.id})
  try{
    await pingWhileHeld(f.core,gate)
    assert.equal(f.core.store.task(parent.id).status,'review')
    assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,0)
  } finally {gate.open()}
  await until(()=>f.core.store.tasks().find(c=>c.sourceTaskId===parent.id && c.kind==='review'),'explicit review child')
  assert.deepEqual(workflowIndexes(f.root),[])
})


test('automatic quality worker registration yields to IPC and records only the matching delivery',async t=>{
  const review=deferred()
  const f=await fixture(t,async ctx=>{
    if(ctx.profile.role?.id==='review'){await review.promise;return {text:'fixture review',sessionId:'review-session'}}
    writeFileSync(path.join(ctx.cwd,'slow.txt'),'auto-quality worker change\n')
    return {text:'worker delivered',sessionId:'auto-source-session'}
  })
  f.cleanups.push(review.resolve)
  await f.core.request('policy.save',{autoQualityReview:true})
  const parent=await task(f),gate=f.gate()
  await f.core.request('task.dispatch',{id:parent.id})
  try{
    await pingWhileHeld(f.core,gate)
    assert.equal(f.core.store.get('quality.auto.decision.'+parent.id),null)
    assert.equal(f.core.store.get('assurance.plan.'+parent.id),null)
  } finally {gate.open()}
  const result=await until(()=>f.core.store.get('quality.auto.decision.'+parent.id),'auto-quality decision')
  assert.equal(result.status,'requested')
  assert.equal(result.runId,f.core.store.latest(parent.id).id)
  assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===parent.id && c.kind==='review').length,1)
  assert.equal(f.core.store.events(0,parent.id,300).filter(e=>e.type==='quality.auto.requested').length,1)
  assert.deepEqual(workflowIndexes(f.root),[])
})

test('Core repairDraft freezes outside the write transaction and atomically exposes a changes receipt and one draft',async t=>{
  const verdict=deferred()
  let reviewStarted=false
  const f=await fixture(t,async ctx=>{
    reviewStarted=true
    await verdict.promise
    const line=ctx.prompt.split(/\r?\n/).findLast(line=>line.startsWith('AO_VERDICT '))
    assert.ok(line)
    const {revision}=JSON.parse(line.slice('AO_VERDICT '.length))
    return {text:'AO_VERDICT '+JSON.stringify({decision:'changes',revision,evidence:['fixture requires change']}),
      sessionId:'review-session'}
  })
  f.cleanups.push(verdict.resolve)
  const {t:parent,input}=await source(f)
  const sent=await f.core.request('assurance.request',input)
  const childId:string=sent.latest.review.childTaskId
  // The worker may do checkout/brief Git before it enters the adapter. Arm
  // the filter only once that unrelated startup work has completed.
  await until(()=>reviewStarted,'isolated review adapter started')
  const gate=f.gate()
  verdict.resolve()
  try{
    await pingWhileHeld(f.core,gate)
    assert.equal(f.core.store.events(0,parent.id,300).some(e=>e.type==='role.review.finished'),false)
    assert.equal(f.core.store.get('assurance.repairs.'+parent.id),null)
  } finally {gate.open()}
  const repairs=await until(()=>f.core.store.get('assurance.repairs.'+parent.id),'repair draft')
  assert.equal(repairs.length,1)
  assert.equal(f.core.store.task(childId).status,'changes_requested')
  assert.equal(f.core.store.events(0,parent.id,300).filter(e=>e.type==='role.review.finished').length,1)
  assert.deepEqual(workflowIndexes(f.root),[])
})

test('Core repairDraft survives benign parent workflow-status revision bump during async freeze',async t=>{
  const verdict=deferred()
  let reviewStarted=false
  const f=await fixture(t,async ctx=>{
    reviewStarted=true
    await verdict.promise
    const line=ctx.prompt.split(/\r?\n/).findLast(line=>line.startsWith('AO_VERDICT '))
    assert.ok(line)
    const {revision}=JSON.parse(line.slice('AO_VERDICT '.length))
    return {text:'AO_VERDICT '+JSON.stringify({decision:'changes',revision,evidence:['fixture requires change']}),
      sessionId:'review-session'}
  })
  f.cleanups.push(verdict.resolve)
  const {t:parent,input}=await source(f)
  const sent=await f.core.request('assurance.request',input)
  const childId:string=sent.latest.review.childTaskId
  await until(()=>reviewStarted,'isolated review adapter started')
  const childRunId=await until(()=>f.core.store.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(childId)?.id as string|undefined,'review run started')
  const gate=f.gate()
  verdict.resolve()
  try{
    await pingWhileHeld(f.core,gate)
    const beforeRev=f.core.store.task(parent.id).revision
    // Simulate parent finally/onReviewAsync synchronizing workflow step status while repairDraft freezes.
    ;(f.core as any).workflow.synchronize(parent.id)
    assert.ok(f.core.store.task(parent.id).revision>beforeRev,'workflow.synchronize should bump parent.revision')
  } finally {gate.open()}
  await until(()=>!f.core.live.has(childRunId),'review run finished')
  const repairs=f.core.store.get('assurance.repairs.'+parent.id)
  assert.equal(Array.isArray(repairs)?repairs.length:0,1)
  assert.equal(f.core.store.task(childId).status,'changes_requested')
  assert.equal(f.core.store.events(0,parent.id,300).filter(e=>e.type==='role.review.finished').length,1)
  assert.deepEqual(workflowIndexes(f.root),[])
})

test('Core rejects a captured approval after the latest Run identity changes without creating a child',async t=>{
  const f=await fixture(t),{t:parent,run,input}=await source(f),gate=f.gate()
  const pending=f.core.request('assurance.request',input)
  void pending.catch(()=>{})
  try {
    await pingWhileHeld(f.core,gate)
    insertRun(f,parent.id,'R-replacement',run.cwd,run.branch)
  } finally {gate.open()}
  await assert.rejects(pending,/工单已变化|执行已变化/)
  assert.equal(f.core.store.latest(parent.id).id,'R-replacement')
  assert.equal(f.core.store.get('assurance.plan.'+parent.id),null)
  assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,0)
  assert.deepEqual(workflowIndexes(f.root),[])
})

for(const mode of ['stop','drain'] as const){
  test('Core shutdown '+mode+' aborts the held freeze before closing SQLite',async t=>{
    const f=await fixture(t),{t:parent,input}=await source(f),gate=f.gate()
    const pending=f.core.request('assurance.request',input)
    void pending.catch(()=>{})
    try{
      await pingWhileHeld(f.core,gate)
      const stopping=beginStop(f.core,mode)
      await stopping.request
      gate.open()
      await assert.rejects(pending,/收尾|取消|cancel/i)
      await until(()=>!f.core.store.db.isOpen,'close after workflow')
      await stopping.done
      const db=new DatabaseSync(path.join(f.root,'.ao','state.sqlite'),{readOnly:true})
      try{
        assert.equal(Number(db.prepare('SELECT count(*) AS n FROM tasks WHERE sourceTaskId=?').get(parent.id)?.n),0)
        assert.equal(db.prepare('SELECT value FROM config WHERE key=?').get('assurance.plan.'+parent.id),undefined)
      } finally {db.close()}
      assert.deepEqual(workflowIndexes(f.root),[])
    } finally {gate.open()}
  })
}

for(const reopen of [false,true]){
  test('B2-AUTO-1 rejects a held automatic approval after policy '+(reopen?'close and reopen':'close'),async t=>{
    const f=await fixture(t,async ctx=>{
      if(ctx.profile.role?.id==='review')return {text:'unexpected review',sessionId:'unexpected'}
      writeFileSync(path.join(ctx.cwd,'slow.txt'),'epoch fixture\n')
      return {text:'fixture worker completed',sessionId:'epoch-worker'}
    })
    const initial=await f.core.request('policy.save',{autoQualityReview:true,manualAcceptance:true})
    const parent=await task(f),gate=f.gate()
    await f.core.request('task.dispatch',{id:parent.id})
    try{
      await pingWhileHeld(f.core,gate)
      await f.core.request('policy.save',{autoQualityReview:false,manualAcceptance:true})
      if(reopen){
        const policy=await f.core.request('policy.save',{autoQualityReview:true})
        assert.ok(policy.autoQualityReviewSinceSeq>initial.autoQualityReviewSinceSeq)
      }
      assert.equal(f.core.store.get('assurance.plan.'+parent.id),null)
      assert.ok(gate.held())
    } finally {gate.open()}
    await until(()=>f.core.live.size===0 && workflowIndexes(f.root).length===0,'old automatic flight settled')
    const run=f.core.store.latest(parent.id)
    assert.equal(run.status,'succeeded')
    assert.equal(f.core.store.get('assurance.plan.'+parent.id),null)
    assert.equal(f.core.store.get('assurance.request.auto-quality:'+parent.id+':'+run.id),null)
    assert.equal(f.core.store.get('quality.auto.decision.'+parent.id),null)
    assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,0)
    assert.equal(f.core.store.events(0,parent.id,300).filter(e=>e.type==='assurance.requested' ||
      e.type==='quality.auto.requested' || e.type==='quality.auto.blocked').length,0)
  })
}

test('B2-RECOVER-1 resumes the pending startup row after drain cancellation exactly once',async t=>{
  const review=deferred()
  const f=await fixture(t,async()=>{await review.promise;return {text:'fixture review',sessionId:'startup-review'}})
  f.cleanups.push(review.resolve)
  const {t:parent}=await source(f)
  f.core.store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run(JSON.stringify([
    {id:'startup-review',moduleId:'review',status:'pending'}
  ]),parent.id)
  const gate=f.gate(),core=await f.reopen()
  const transitions=(core as any).transitions
  const recover=transitions.recover.bind(transitions)
  let recoveries=0
  transitions.recover=()=>{recoveries++;return recover()}
  core.schedule()
  try {
    await pingWhileHeld(core,gate)
    assert.equal(gate.count(),1)
    await core.request('shutdown',{mode:'drain'})
    await core.request('shutdown.cancel')
    await core.request('shutdown.cancel') // Does not start another recovery epoch.
    await until(()=>gate.count()>=2,'resumed startup freeze')
    assert.equal(gate.count(),2)
    assert.equal(core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,0)
    assert.equal(recoveries,1)
  } finally {gate.open()}
  await until(()=>core.store.tasks().find(c=>c.sourceTaskId===parent.id),'startup child')
  assert.equal(core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,1)
  assert.equal(recoveries,1)
  assert.equal(core.store.db.isOpen,true)
  assert.deepEqual(workflowIndexes(f.root),[])
})

test('B2-RETRY-1 claims one in-flight retry requestId and rejects the other role child',async t=>{
  const f=await fixture(t,async ctx=>{
    const line=ctx.prompt.split(/\r?\n/).findLast(s=>s.startsWith('AO_VERDICT '))
    assert.ok(line)
    const {revision}=JSON.parse(line.slice('AO_VERDICT '.length))
    return {text:'AO_VERDICT '+JSON.stringify({decision:'blocked',revision,evidence:['fixture role blocked']}),
      sessionId:'retry-review'}
  })
  const first=await source(f,'-one'),second=await source(f,'-two')
  const children:string[]=[]
  for(const parent of [first,second]){
    const opened=await f.core.request('assurance.request',parent.input)
    children.push(opened.latest.review.childTaskId)
    await until(()=>f.core.live.size===0 && f.core.store.events(0,parent.t.id,300)
      .some(e=>e.type==='role.review.finished'),'settled initial review')
  }
  const gate=f.gate(),requestId='same-retry-id'
  const specs=children.map(id=>({id,requestId,expectedRevision:f.core.store.task(id).revision}))
  const requests=specs.map(p=>f.core.request('assurance.retry',p))
  const settled=Promise.allSettled(requests)
  try{
    await until(()=>gate.count()>=2,'both retries passed the initial check and entered Git')
    assert.equal(gate.count(),2)
    assert.equal(f.core.store.get('assurance.retry.'+requestId),null)
  } finally {gate.open()}
  const results=await settled
  const winner=results.findIndex(r=>r.status==='fulfilled')
  assert.notEqual(winner,-1)
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const loser=winner===0?1:0
  const rejected=results[loser]
  assert.equal(rejected.status,'rejected')
  assert.match(String(rejected.reason),/不能共用一个重试请求 ID/)
  assert.equal(f.core.store.get('assurance.retry.'+requestId),children[winner])
  assert.equal((await f.core.request('assurance.retry',specs[winner])).id,children[winner])
  await assert.rejects(f.core.request('assurance.retry',specs[loser]),/不能共用一个重试请求 ID/)
  const retried=f.core.store.events(0,undefined,500).filter(e=>e.type==='assurance.retried')
  assert.equal(retried.length,1)
  assert.equal(retried[0].data.childTaskId,children[winner])
})

for(const outcome of ['released','drain-recover','failed'] as const){
  test('B2-F12 completed quality review releases its Run while tracked Git advancement is '+outcome,async t=>{
    const verdict=deferred()
    let reviewStarted=false
    const f=await fixture(t,async ctx=>{
      const line=ctx.prompt.split(/\r?\n/).findLast(s=>s.startsWith('AO_VERDICT '))
      assert.ok(line)
      const {revision}=JSON.parse(line.slice('AO_VERDICT '.length))
      if(ctx.profile.role?.id==='review'){reviewStarted=true;await verdict.promise}
      const decision=ctx.profile.role?.id==='review'?'pass':'blocked'
      return {text:'AO_VERDICT '+JSON.stringify({decision,revision,evidence:['isolated proof']}),
        sessionId:'fixture-'+ctx.profile.role?.id}
    })
    f.cleanups.push(verdict.resolve)
    await f.core.request('module.save',{id:'git',enabled:true,profileId:'dsh'})
    const {t:parent,input}=await source(f)
    const sent=await f.core.request('assurance.request',{...input,mode:'integrate'})
    const reviewId:string=sent.latest.review.childTaskId
    await until(()=>reviewStarted,'review checkout and adapter entry')
    const core=f.core,gate=f.gate({armed:false,fail:outcome==='failed'})
    const event=core.store.event.bind(core.store)
    core.store.event=(...args:Parameters<typeof event>)=>{
      const seq=event(...args)
      // The earlier parent and child validation must not be bypassed or held.
      // Arm only after this particular review's acceptance receipt is written.
      if(args[0]==='task.accepted' && args[2]===reviewId)gate.arm()
      return seq
    }
    verdict.resolve()
    const children=(c:Core)=>c.store.tasks().filter(row=>row.sourceTaskId===parent.id && row.kind==='git')
    try {
      await pingWhileHeld(core,gate)
      const reviewRun=core.store.latest(reviewId)
      assert.equal(reviewRun.status,'succeeded')
      assert.equal(core.store.task(reviewId).status,'done')
      assert.equal(core.live.has(reviewRun.id),false,'completed review is not kept live by the next Git freeze')
      assert.equal(core.store.get('workflow.quality.'+parent.id)?.childTaskId,reviewId)
      assert.equal(core.store.events(0,parent.id,300).filter(e=>e.type==='role.review.finished').length,1)
      assert.equal(core.store.events(0,reviewId,300).filter(e=>e.type==='task.accepted').length,1)
      assert.equal(children(core).length,0)
      if(outcome==='drain-recover'){
        const stop=beginStop(core,'drain')
        await stop.request
        gate.open()
        await stop.done
        assert.equal(core.store.db.isOpen,false)
        assert.deepEqual(workflowIndexes(f.root),[])
        const restarted=await f.reopen()
        assert.equal(children(restarted).length,0,'aborted capture must not commit before restart')
        restarted.schedule()
        await until(()=>children(restarted).length===1,'recovered Git role child')
        assert.equal(restarted.store.events(0,parent.id,300).filter(e=>
          e.type==='workflow.step.created' && e.data?.childTaskId===children(restarted)[0].id).length,1)
      }else if(outcome==='released'){
        gate.open()
        const gitChild=await until(()=>children(core)[0],'Git role started after release')
        await until(()=>core.store.events(0,gitChild.id,300).find(e=>e.type==='run.starting'),'Git role Run')
        assert.equal(children(core).length,1)
        assert.equal(core.store.events(0,gitChild.id,300).filter(e=>e.type==='run.starting').length,1)
        assert.equal(core.store.events(0,parent.id,300).filter(e=>
          e.type==='workflow.step.created' && e.data?.childTaskId===gitChild.id).length,1)
      }else{
        gate.open()
        await until(()=>core.store.events(0,parent.id,300).find(e=>e.type==='workflow.step.failed'),
          'durable downstream failure')
        assert.equal(core.store.task(reviewId).status,'done')
        assert.equal(children(core).length,0)
        assert.deepEqual(workflowIndexes(f.root),[])
      }
    } finally {gate.open()}
  })
}

test('B-07 assurance rejoin and status lookup do not register a second approval',async t=>{
  const worker=deferred()
  const f=await fixture(t,async()=>{await worker.promise;return {text:'fixture review'}})
  f.cleanups.push(worker.resolve)
  const {t:parent,input}=await source(f),gate=f.gate()
  const tracked={...input,operationContract:1}
  const pending=f.core.request('assurance.request',tracked)
  void pending.catch(()=>{})
  try{
    await pingWhileHeld(f.core,gate)
    const status={requestId:input.requestId}
    assert.equal((await f.core.request('operation.status',status)).state,'running')
    const repeat=f.core.request('assurance.request',{...tracked})
    void repeat.catch(()=>{})
    gate.open()
    assert.deepEqual(await pending,await repeat)
    assert.equal((await f.core.request('operation.status',status)).state,'succeeded')
    assert.equal(f.core.store.events(0,parent.id,300).filter(item=>item.type==='assurance.requested').length,1)
    worker.resolve()
    const reopened=await f.reopen()
    assert.equal((await reopened.request('operation.status',status)).state,'succeeded')
    assert.deepEqual(await reopened.request('assurance.request',tracked),
      {replay:true,applied:true,requestId:input.requestId})
    assert.equal(reopened.store.events(0,parent.id,300).filter(item=>item.type==='assurance.requested').length,1)
  } finally {gate.open();worker.resolve()}
})

test('B-07 async review leaves ping, snapshot, answering and cancellation responsive',async t=>{
  let answered=false, interactive=false
  const f=await fixture(t,async ctx=>{
    ctx.bind({answer:async(id,value)=>{assert.deepEqual([id,value],['fixture-q','deny']);answered=true}})
    ctx.emit({type:'approval',message:'fixture approval',data:{requestId:'fixture-q'}})
    interactive=true
    return new Promise((_,reject)=>ctx.signal.addEventListener('abort',()=>reject(Error('fixture stopped')),{once:true}))
  })
  const other=await task(f)
  await f.core.request('task.dispatch',{id:other.id})
  await until(()=>interactive,'independent worker prompt')
  const live=f.core.store.latest(other.id)
  const {t:parent,run}=await source(f)
  const scratch=()=>readdirSync(tmpdir()).filter(name=>name.startsWith('aof-')).sort()
  const before=scratch(), gate=f.gate()
  const request={id:parent.id,expectedRunId:run.id,operationContract:1,requestId:'b07-async-review'}
  const reviewed=f.core.request('task.review',request)
  const replay=f.core.request('task.review',{...request})
  void reviewed.catch(()=>{});void replay.catch(()=>{})
  try{
    await pingWhileHeld(f.core,gate)
    assert.equal((await f.core.request('operation.status',{requestId:request.requestId})).state,'running')
    assert.equal(gate.count(),1)
    assert.deepEqual(await f.core.request('run.answer',{id:live.id,requestId:'fixture-q',value:'deny'}),{answered:true})
    assert.equal(answered,true)
    await f.core.request('task.cancel',{id:other.id})
    assert.ok(gate.held(),'independent controls finish before the clean filter returns')
    gate.open()
    const [first,second]=await Promise.all([reviewed,replay])
    assert.deepEqual(first,second)
    assert.equal(first.runId,run.id)
    assert.match(first.diff,/source fixture/)
    assert.equal((await f.core.request('operation.status',{requestId:request.requestId})).state,'succeeded')
    assert.deepEqual(scratch(),before)
  } finally {gate.open()}
})

for(const mode of ['stop','drain'] as const){
  test('B-07 async review '+mode+' aborts a held clean filter and removes scratch',async t=>{
    const f=await fixture(t), {t:parent}=await source(f), gate=f.gate()
    const scratch=()=>readdirSync(tmpdir()).filter(name=>name.startsWith('aof-')).sort()
    const before=scratch()
    const pending=f.core.request('task.review',{id:parent.id,operationContract:1,requestId:'b07-'+mode})
    void pending.catch(()=>{})
    try{
      await pingWhileHeld(f.core,gate)
      const stopped=beginStop(f.core,mode)
      await stopped.request
      await assert.rejects(pending,/收尾|cancel|取消/i)
      await stopped.done
      assert.equal(existsSync(gate.release),false,'shutdown must release without a caller opening the test gate')
      assert.deepEqual(scratch(),before)
    } finally {gate.open()}
  })
}

test('B-07 async review rejects work completed for a stale task revision',async t=>{
  const f=await fixture(t),{t:parent}=await source(f),gate=f.gate()
  const pending=f.core.request('task.review',{id:parent.id})
  void pending.catch(()=>{})
  try{
    await pingWhileHeld(f.core,gate)
    f.core.store.markTask(parent.id,'cancelled')
    gate.open()
    await assert.rejects(pending,/工单或执行已变化/)
  } finally {gate.open()}
})

test('Core assurance.state resolves live worktree revision asynchronously without blocking read IPC',async t=>{
  const f=await fixture(t)
  const {t:parent}=await source(f),gate=f.gate()
  const reading=f.core.request('assurance.state',{id:parent.id})
  void reading.catch(()=>{})
  try{
    await pingWhileHeld(f.core,gate)
    gate.open()
    const state=await reading
    assert.match(String(state.repairLimit?.revision||''),/^[0-9a-f]{40}\/[0-9a-f]{40}$/)
    const checked=await f.core.request('task.review',{id:parent.id})
    assert.equal(state.repairLimit.revision,checked.revision)
  } finally {gate.open()}
})

test('B2-AUTO-1 unbinding a reviewer during freeze retires the old delivery before rebind',async t=>{
  const review=deferred()
  const f=await fixture(t,async ctx=>{
    if(ctx.profile.role?.id==='review'){await review.promise;return {text:'fixture review',sessionId:'review-session'}}
    writeFileSync(path.join(ctx.cwd,'slow.txt'),'profile epoch fixture\n')
    return {text:'worker delivered',sessionId:'epoch-worker'}
  })
  f.cleanups.push(review.resolve)
  const initial=await f.core.request('policy.save',{autoQualityReview:true})
  const parent=await task(f),gate=f.gate()
  await f.core.request('task.dispatch',{id:parent.id})
  let unbound=0
  try{
    await pingWhileHeld(f.core,gate)
    await f.core.request('module.save',{id:'review',profileId:''})
    unbound=f.core.snapshot().project.policy.autoQualityReviewSinceSeq
    assert.ok(unbound>initial.autoQualityReviewSinceSeq)
    assert.ok(gate.held())
  } finally {gate.open()}
  await until(()=>f.core.live.size===0 && workflowIndexes(f.root).length===0,'retired profile flight settled')
  const oldRun=f.core.store.latest(parent.id)
  assert.equal(oldRun.status,'succeeded')
  const assertRetired=()=>{
    assert.equal(f.core.store.get('assurance.plan.'+parent.id),null)
    assert.equal(f.core.store.get('assurance.request.auto-quality:'+parent.id+':'+oldRun.id),null)
    assert.equal(f.core.store.get('quality.auto.decision.'+parent.id),null)
    assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===parent.id).length,0)
  }
  assertRetired()
  await f.core.request('module.save',{id:'review',profileId:'dsh'})
  assert.ok(f.core.snapshot().project.policy.autoQualityReviewSinceSeq>unbound)
  const next=await task(f)
  await f.core.request('task.dispatch',{id:next.id})
  const result=await until(()=>f.core.store.get('quality.auto.decision.'+next.id),'new profile delivery')
  assert.equal(result.status,'requested')
  assert.equal(result.runId,f.core.store.latest(next.id).id)
  assert.equal(f.core.store.tasks().filter(c=>c.sourceTaskId===next.id && c.kind==='review').length,1)
  assertRetired()
})
