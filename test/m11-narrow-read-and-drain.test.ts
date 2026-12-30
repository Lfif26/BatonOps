import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {test, type TestContext} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as wait} from 'node:timers/promises'
import {Core} from '../src/core.ts'
import type {RunContext} from '../src/contracts.ts'
import {Registry} from '../src/registry.ts'
import {git} from '../src/git.ts'
import {applySnapshotDelta, buildSnapshotSummary} from '../src/snapshot-summary.ts'

type Run=(ctx:RunContext)=>Promise<{text:string}>
const observer={credential:'invalid-readonly-fixture'}
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify({ok:true,value})+'\n')
const wire=(value:any)=>JSON.parse(JSON.stringify(value))
const view=({cursor,earliestAvailableSeq,...value}:any)=>wire(value)
const addTask=(core:Core,title:string,prompt=title)=>core.request('task.create',{title,prompt,acceptance:'Inspect the fixture',profileId:'dsh'})

async function until<T>(ready:()=>T,message:string) {
  const deadline=Date.now()+15000
  do {const value=ready();if(value)return value;await wait(20)} while(Date.now()<deadline)
  assert.fail(message)
}

function fixture(t:TestContext, run:Run=async()=>({text:'deterministic fixture'})) {
  const root=mkdtempSync(path.join(tmpdir(),'r35-'))
  let core:Core|undefined
  t.after(async()=>{
    if(core) {
      if(core.live.size) await core.request('shutdown',{mode:'stop'})
      await until(()=>!core?.live.size,'fixture Run failed to stop')
      core.store.db.close()
    }
    await rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
    assert.equal(existsSync(root),false)
  })
  git(root,['init','-q','-b','main'])
  git(root,['config','user.name','AO Fixture'])
  git(root,['config','user.email','fixture@example.invalid'])
  git(root,['config','commit.gpgSign','false'])
  mkdirSync(path.join(root,'src','app'),{recursive:true})
  mkdirSync(path.join(root,'src','lib'),{recursive:true})
  mkdirSync(path.join(root,'docs'))
  writeFileSync(path.join(root,'src','app','main.ts'),"import {v} from '../lib/value.ts'\nexport const app=v\n")
  writeFileSync(path.join(root,'src','lib','value.ts'),'export const v=1\n')
  git(root,['add','--','src'])
  git(root,['commit','-qm','first fixture commit'])
  const registry=new Registry()
  registry.modules.set('dsh',{id:'dsh',title:'Fixture',probe:async()=>({available:true,capabilities:[]}),run})
  core=new Core(root,registry)
  return {root,core}
}

test('summary and delta bypass the full Store readers, preserve the task preview contract and detail keeps old Runs',async t=>{
  const {core}=fixture(t)
  const s=core.store
  const prompt='a'.repeat(31)+'😀\nAuthorization: \x42earer m11-fixture-secret\n'+'工作内容😀'.repeat(900)
  const task=await addTask(core,'Task title',prompt)
  const at='2026-01-01T00:00:00.000Z'
  const profile=JSON.stringify({id:'dsh',name:'Fixture',adapter:'dsh',permissionMode:'workspace-write'})
  for(const id of ['old','new']) {
    s.db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run('A-'+id,task.id,null,at)
    s.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt,result) VALUES(?,?,?,?,?,?,?,?)')
      .run('R-'+id,task.id,'A-'+id,'succeeded',profile,at,at,prompt+id)
  }
  const legacy=await core.request('snapshot',{},observer)
  const expected=(previewLimit:number)=>buildSnapshotSummary({...legacy,events:[]},{recentEventLimit:0,previewLimit})
  const summary=(previewLimit:number)=>core.request('snapshot.summary',{recentEventLimit:0,previewLimit},observer)
  const since=(cursor:any,previewLimit:number)=>core.request('snapshot.delta',{cursor,recentEventLimit:0,previewLimit},observer)
  const matches=(actual:any,previewLimit:number)=>{
    const legacySummary=expected(previewLimit)
    assert.deepEqual(wire(actual.tasks),wire(legacySummary.tasks))
    assert.deepEqual(wire(actual.runs),[wire(legacySummary.runs[0])])
    assert.equal(actual.counts.runs,2)
    assert.equal(actual.tasks[0].promptLength,prompt.length)
    assert.equal(actual.runs[0].errorLength,null)
    assert.equal(actual.runs[0].errorPreview,null)
  }
  assert.equal(legacy.tasks[0].prompt,prompt)
  assert.equal(legacy.runs.length,2)
  const fullTasks=s.tasks,fullRuns=s.runs,prepare=s.db.prepare.bind(s.db)
  s.tasks=()=>{throw Error('full task loader must stay outside the hot path')}
  s.runs=()=>{throw Error('full Run loader must stay outside the hot path')}
  const bodyReads:string[]=[]
  s.db.prepare=((sql:string)=>{
    if(/SELECT (?:prompt,acceptance|result,error) FROM/.test(sql)) {
      const stmt=prepare(sql), get=stmt.get.bind(stmt)
      stmt.get=(((...args:Parameters<typeof get>)=>{bodyReads.push(String(args[0]));return get(...args)}) as typeof stmt.get)
      return stmt
    }
    return prepare(sql)
  }) as typeof s.db.prepare
  try {
    const checkReads=(...ids:string[])=>assert.deepEqual(bodyReads.splice(0),ids)
    const before=await summary(32)
    matches(before,32)
    assert.equal(before.tasks[0].promptPreview,'a'.repeat(31),'clip before a split surrogate pair')
    checkReads(task.id,'R-new')
    const unchanged=await since(before.cursor,32)
    assert.equal(unchanged.unchanged,true)
    checkReads()
    const longer=await since(unchanged.nextCursor,128)
    assert.equal(longer.mode,'delta')
    const longView=applySnapshotDelta(view(before),longer)
    matches(longView,128)
    assert.match(longView.tasks[0].promptPreview,/Authorization: \[已隐藏\]/)
    assert.ok(!JSON.stringify(longView).includes('m11-fixture-secret'))
    checkReads(task.id,'R-new')
    const shorter=await since(longer.nextCursor,32)
    assert.equal(shorter.mode,'delta')
    const shortView=applySnapshotDelta(longView,shorter)
    assert.deepEqual(wire(shortView),view(before))
    checkReads()
    assert.deepEqual(view(await summary(128)),wire(longView))
    checkReads()

    s.db.prepare('UPDATE tasks SET prompt=? WHERE id=?').run('修改后正文',task.id)
    const delta=await since(shorter.nextCursor,32)
    assert.equal(delta.mode,'delta')
    assert.equal(delta.changedTasks[0].promptPreview,'修改后正文')
    assert.deepEqual(delta.changedRuns,[])
    checkReads(task.id)
    const edited=applySnapshotDelta(shortView,delta)
    assert.deepEqual(wire(edited),view(await summary(32)))
    checkReads()

    s.db.prepare('UPDATE runs SET result=?,updatedAt=? WHERE id=?').run('','2026-01-01T00:00:00.001Z','R-new')
    const runDelta=await since(delta.nextCursor,32)
    assert.equal(runDelta.mode,'delta')
    assert.deepEqual(runDelta.changedTasks,[])
    assert.equal(runDelta.changedRuns[0].resultPreview,'')
    assert.equal(runDelta.changedRuns[0].resultLength,0)
    assert.equal(runDelta.changedRuns[0].errorPreview,null)
    checkReads('R-new')
    assert.deepEqual(wire(applySnapshotDelta(edited,runDelta)),view(await summary(32)))
    checkReads()
  } finally {s.tasks=fullTasks;s.runs=fullRuns;s.db.prepare=prepare}
  const detail=await core.request('snapshot.taskDetail',{id:task.id},observer)
  assert.deepEqual(detail.runs.map((r:any)=>r.id),['R-new','R-old'])
  assert.equal(detail.task.prompt,'修改后正文')
})

test('bounded rebuild is under the wire cap, preserves unresolved approval, and old events remain paged',async t=>{
  const gate=Promise.withResolvers<void>()
  let ctx:RunContext|undefined
  const {core}=fixture(t,async worker=>{
    ctx=worker
    worker.bind({answer:async()=>{}})
    await Promise.race([gate.promise,new Promise<never>((_ok,reject)=>
      worker.signal.addEventListener('abort',()=>reject(worker.signal.reason),{once:true}))])
    return {text:'done'}
  })
  t.after(()=>gate.resolve())
  const task=await addTask(core,'Bounded window')
  await core.request('task.dispatch',{id:task.id})
  const worker=await until(()=>ctx,'fixture did not start')
  const runId=core.store.latest(task.id).id
  const before=await core.request('snapshot.summary',{recentEventLimit:20},observer)
  worker.emit({type:'approval',message:'pending fixture approval',data:{requestId:'fixture-approval'}})
  const approval=core.store.eventBounds().highWaterSeq
  core.store.transaction(()=>{
    for(let i=0;i<510;i++) core.store.event('fixture.noise','测'.repeat(1700),task.id,runId)
  })
  assert.equal(core.store.eventsInRange(before.highWaterSeq,approval+510,1000).length,500)
  const history=core.store.eventsInRange(before.highWaterSeq,approval+510)
  assert.ok(history.length>500)
  const original=core.store.eventsInRange
  core.store.eventsInRange=()=>{assert.fail('stale cursor triggered an unbounded query')}
  let delta
  try {
    delta=await core.request('snapshot.delta',{cursor:before.cursor,recentEventLimit:20},observer)
  } finally {core.store.eventsInRange=original}
  assert.equal(delta.mode,'full_rebuild')
  assert.equal(delta.reason,'event_window_bounded')
  assert.ok(bytes(delta)<1024*1024)
  assert.equal(delta.nextCursor.seq,delta.highWaterSeq)
  assert.deepEqual(delta.summary.pendingRequests.map((r:any)=>[r.runId,r.requestId]),[[runId,'fixture-approval']])
  const older=await core.request('snapshot.taskDetail',{id:task.id,afterSeq:approval-1,limit:1},observer)
  assert.equal(older.events.items[0].type,'approval')
  await core.request('run.answer',{id:runId,requestId:'fixture-approval',value:'accepted'})
  const following=await core.request('snapshot.delta',{cursor:delta.nextCursor,recentEventLimit:20},observer)
  assert.equal(following.mode,'delta')
  assert.equal(following.pendingRequests.length,0)
  assert.ok(following.newEvents.some((e:any)=>e.type==='user.answered'))
  gate.resolve()
})

test('taskDetail adds read-only kinds from exact pending request identities, independent of page boundaries',async t=>{
  const {core}=fixture(t)
  const s=core.store,task=await addTask(core,'Pending request details')
  const other=await addTask(core,'Other task')
  const at='2026-01-01T00:00:00.000Z'
  const profile=JSON.stringify({id:'dsh',name:'Fixture',adapter:'dsh'})
  const makeRun=(runId:string,taskId:string)=>{
    s.db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run('A-'+runId,taskId,null,at)
    s.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
      .run(runId,taskId,'A-'+runId,'waiting_user',profile,at,at)
  }
  makeRun('R-old',task.id);makeRun('R-now',task.id);makeRun('R-other',other.id)
  const pending=(runId:string,id:string,requestId:string|number=id)=>s.db.prepare('INSERT INTO requests VALUES(?,?,?)')
    .run(runId,id,JSON.stringify({requestId,question:'请选一项',options:['批准','拒绝'],kind:'approval'}))
  pending('R-now','same')
  pending('R-old','same')
  pending('R-now','7',7)
  pending('R-now','unproven')
  pending('R-now','overridden')
  pending('R-now','misbound','same')
  pending('R-now','expired')
  pending('R-now','resolved')
  s.db.prepare('INSERT INTO requests VALUES(?,?,?)').run('R-now','legacy-null','null')
  s.event('user_input','ordinary question',task.id,'R-now',{id:'same'})
  s.event('approval','approval with same id',task.id,'R-old',{requestId:'same'})
  s.event('user_input','legacy run-only event',null,'R-now',{id:7})
  s.event('approval','different task cannot prove kind',other.id,'R-now',{requestId:'unproven'})
  s.event('approval','different Run cannot prove kind',other.id,'R-other',{requestId:'unproven'})
  s.event('approval','nonmatching explicit id is authoritative',task.id,'R-now',{requestId:'another',id:'overridden'})
  s.event('approval','expired request origin',task.id,'R-now',{requestId:'expired'})
  s.event('request.expired','terminal event',task.id,'R-now',{requestId:'expired'})
  s.event('user_input','resolved request origin',task.id,'R-now',{requestId:'resolved'})
  s.event('activity','adapter resolved',task.id,'R-now',{resolvedRequestId:'resolved'})
  for(let i=0;i<60;i++) s.event('fixture.noise','fill the recent page',task.id,'R-now')
  const before=s.db.prepare('SELECT total_changes() AS count').get()?.count
  const detail=await core.request('snapshot.taskDetail',{id:task.id,limit:3},observer)
  assert.equal(s.db.prepare('SELECT total_changes() AS count').get()?.count,before)
  assert.ok(detail.events.items.every((e:any)=>e.type==='fixture.noise'))
  const byRun=Object.fromEntries(detail.runs.map((run:any)=>[run.id,run.pendingRequests]))
  const known=(req:any)=>req===null?null:[req.requestId,req.kind]
  assert.deepEqual(byRun['R-old'].map(known),[['same','approval']])
  assert.deepEqual(byRun['R-now'].map(known),[
    ['same','user_input'],[7,'user_input'],['unproven','unknown'],['overridden','unknown'],
    ['same','unknown'],['expired','unknown'],['resolved','unknown'],null
  ])
  assert.deepEqual(byRun['R-now'][0],{requestId:'same',question:'请选一项',options:['批准','拒绝'],kind:'user_input'})
  assert.equal(s.runs(task.id)[0].pendingRequests[0].kind,'approval','must not mutate the legacy stored shape')
})

test('narrow event RPCs count all 55 related rows before paging and apply the workbench visibility rule',async t=>{
  const {core}=fixture(t)
  const s=core.store,task=await addTask(core,'Timeline counts'),other=await addTask(core,'Unrelated timeline')
  const at='2026-01-01T00:00:00.000Z',runId='R-legacy'
  s.db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run('A-legacy',task.id,null,at)
  s.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
    .run(runId,task.id,'A-legacy','succeeded','{"id":"dsh"}',at,at)
  const ordinary=s.db.prepare('SELECT seq FROM events WHERE taskId=? ORDER BY seq').all(task.id).map(row=>Number(row.seq))
  for(let i=ordinary.length;i<50;i++) ordinary.push(s.event('fixture.event','ordinary event',task.id))
  const legacy=s.event('fixture.event','legacy Run-only event',null,runId)
  const quota=s.event('quota','Codex rate limit update',task.id,runId)
  const usage=s.event('usage','Codex token usage',null,runId)
  const activity=s.event('activity','adapter action',task.id,runId)
  const custom=s.event('usage','different adapter reported usage',task.id,runId)
  s.event('fixture.event','explicit unrelated task',other.id,runId)
  s.event('fixture.event','orphan Run',null,'R-orphan')

  const detail=(options={})=>core.request('snapshot.taskDetail',{id:task.id,...options},observer)
  const events=(options={})=>core.request('snapshot.events',{taskId:task.id,...options},observer)
  const expected=[...ordinary,legacy,quota,usage,activity,custom]
  const latest=(await detail({limit:50})).events
  assert.deepEqual(latest,await events({limit:50}))
  assert.equal(latest.totalCount,55)
  assert.equal(latest.visibleTotalCount,53)
  assert.equal(latest.hasMore,true)
  assert.deepEqual(latest.items.map((row:any)=>row.seq),expected.slice(-50))
  assert.equal(latest.nextBeforeSeq,expected.at(-50))
  assert.equal(latest.nextAfterSeq,custom)
  const older=(await detail({beforeSeq:latest.nextBeforeSeq,limit:50})).events
  assert.equal(older.totalCount,55)
  assert.equal(older.visibleTotalCount,53)
  assert.equal(older.hasMore,false)
  assert.deepEqual(older.items.map((row:any)=>row.seq),expected.slice(0,5))
  const byRun=await events({runId,afterSeq:usage,beforeSeq:custom})
  assert.equal(byRun.totalCount,5)
  assert.equal(byRun.visibleTotalCount,3)
  assert.deepEqual(byRun.items.map((row:any)=>row.seq),[activity])
  const empty=await events({afterSeq:custom})
  assert.deepEqual(empty,{
    items:[],hasMore:false,nextBeforeSeq:null,nextAfterSeq:null,totalCount:55,visibleTotalCount:53
  })
  const absent=await events({taskId:'T-absent'})
  assert.equal(absent.totalCount,0)
  assert.equal(absent.visibleTotalCount,0)
  const global=await core.request('snapshot.events',{limit:1},observer)
  assert.equal(global.totalCount,Number(s.db.prepare('SELECT count(*) AS n FROM events').get()?.n))
  assert.equal(global.visibleTotalCount,global.totalCount-2)
  assert.equal(global.hasMore,true)
  assert.ok(Array.isArray(await core.request('events',{taskId:task.id},observer)))
})

test('narrow event totals and page rows stay on one SQLite snapshot across a concurrent commit',async t=>{
  const {core,root}=fixture(t)
  const s=core.store,task=await addTask(core,'SQLite snapshot consistency')
  const dbPath=String(s.db.prepare('PRAGMA database_list').get()!.file)
  assert.ok(dbPath.startsWith(root))
  const writer=new DatabaseSync(dbPath)
  try {
    const insert=writer.prepare('INSERT INTO events(at,taskId,type,message,data) VALUES(?,?,?,?,?)')
    const prepare=s.db.prepare.bind(s.db)

    for(const method of ['snapshot.taskDetail','snapshot.events']) {
      const params=method==='snapshot.taskDetail'?{id:task.id}:{taskId:task.id}
      const readPage=async()=>{
        const result=await core.request(method,params,observer)
        return method==='snapshot.taskDetail'?result.events:result
      }
      const before=await readPage()
      let inserted:number|undefined
      s.db.prepare=((sql:string)=>{
        // Counts have run. Commit from an independent WAL connection before the page reads.
        if(sql.startsWith('SELECT seq FROM events WHERE taskId=?')&&inserted===undefined) {
          inserted=Number(insert.run('2026-01-01T00:00:00.000Z',task.id,'fixture.concurrent','new event','{}').lastInsertRowid)
        }
        return prepare(sql)
      }) as typeof s.db.prepare
      try {
        const concurrent=await readPage()
        assert.ok(inserted)
        assert.deepEqual(concurrent,before)
      } finally {s.db.prepare=prepare}
      const fresh=await readPage()
      assert.equal(fresh.totalCount,before.totalCount+1)
      assert.equal(fresh.visibleTotalCount,before.visibleTotalCount+1)
      assert.equal(fresh.items.at(-1).seq,inserted)
    }
  } finally {writer.close()}
})

test('narrow event RPCs enforce the UTF-8 wire cap, advancing both cursors past long and oversized events',async t=>{
  const {core}=fixture(t)
  const s=core.store,task=await addTask(core,'Byte bounded timeline','详情正文😀'.repeat(5500))
  const after=s.eventBounds().highWaterSeq
  const wireLimit=1024*1024
  const long='工作😀"\n'.repeat(2600)
  const seqs=Array.from({length:50},()=>s.event('fixture.long',long,task.id))
  const oversized=s.db.prepare('INSERT INTO events(at,taskId,type,message,data) VALUES(?,?,?,?,?)')
  const secret='ao_sup_'+'a'.repeat(64)
  const hugeSeq=Number(oversized.run('2026-01-01T00:00:00.000Z',task.id,'approval',
    'Authorization: '+secret+'\n'+long,
    JSON.stringify({requestId:'kept-id',details:'长内容😀'.repeat(90_000),credentials:'protected-value'})).lastInsertRowid)
  const end=s.event('fixture.last','last event',task.id)
  const expected=[...seqs,hugeSeq,end]

  for(const method of ['snapshot.taskDetail','snapshot.events']) {
    for(const direction of ['backward','forward']) {
      const params=method==='snapshot.taskDetail'?{id:task.id}:{taskId:task.id}
      const events:any[]=[]
      let cursor:number|null=direction==='forward'?after:null
      for(let pageIndex=0;pageIndex<=expected.length;pageIndex++) {
        const bounds=direction==='forward'?{afterSeq:cursor}:{beforeSeq:cursor??undefined}
        const reply=await core.request(method,{...params,...bounds,limit:50},observer)
        const page=method==='snapshot.taskDetail'?reply.events:reply
        assert.ok(bytes(reply)<=wireLimit)
        assert.equal(page.totalCount,expected.length+1)
        assert.equal(page.visibleTotalCount,expected.length+1)
        assert.ok(page.items.length>0)
        assert.equal(page.nextBeforeSeq,page.items[0].seq)
        assert.equal(page.nextAfterSeq,page.items.at(-1).seq)
        if(pageIndex===0) {
          assert.equal(page.hasMore,true)
          assert.ok(page.items.length<50)
        }
        if(direction==='forward') {
          assert.ok(page.nextAfterSeq>cursor!)
          events.push(...page.items)
          cursor=page.nextAfterSeq
        } else {
          assert.ok(cursor===null||page.nextBeforeSeq<cursor)
          events.unshift(...page.items)
          cursor=page.nextBeforeSeq
        }
        if(!page.hasMore) break
        if(pageIndex===expected.length) assert.fail('event cursor did not terminate')
      }
      const expectedRows=direction==='forward'?expected:[after,...expected]
      assert.deepEqual(events.map(row=>row.seq),expectedRows)
      const huge=events.find(row=>row.seq===hugeSeq)
      assert.equal(huge.truncated,true)
      assert.equal(huge.type,'approval')
      assert.equal(huge.data.requestId,'kept-id')
      assert.match(huge.message,/Authorization: \[已隐藏\]/)
      assert.equal(events.find(row=>row.seq===seqs[0]).message,long)
      const serialized=JSON.stringify(events)
      for(const hidden of [secret,'protected-value']) assert.ok(!serialized.includes(hidden))
    }
  }

  s.db.prepare('UPDATE tasks SET prompt=? WHERE id=?').run('😀'.repeat(300_000),task.id)
  await assert.rejects(core.request('snapshot.taskDetail',{id:task.id},observer),/单次响应大小限制/)
  assert.ok(bytes(await core.request('snapshot.events',{taskId:task.id},observer))<=wireLimit)
})

test('narrow event RPC summaries preserve distinct long request identities or explicitly omit them',async t=>{
  const {core}=fixture(t)
  const s=core.store,task=await addTask(core,'Oversized approval history')
  const after=s.eventBounds().highWaterSeq
  const insert=s.db.prepare('INSERT INTO events(at,taskId,type,message,data) VALUES(?,?,?,?,?)')
  const requestIds=['0','1'].map(suffix=>'x'.repeat(128)+'/'+suffix)
  const details='界'.repeat(350_000)
  const append=(data:Record<string,string>)=>Number(insert.run(
    '2026-01-01T00:00:00.000Z',task.id,'user_input','Question',JSON.stringify(data)
  ).lastInsertRowid)
  const sequences=requestIds.map(id=>append({id,requestId:id,resolvedRequestId:id,details}))
  const omittedSeq=append({requestId:details,id:'fallback-must-not-match'})
  const secret='ao_sup_'+'a'.repeat(64)
  const redactedSeq=append({requestId:secret,details})

  for(const method of ['snapshot.taskDetail','snapshot.events']) {
    const scope=method==='snapshot.taskDetail'?{id:task.id}:{taskId:task.id}
    let cursor=after
    for(const [index,seq] of [...sequences,omittedSeq,redactedSeq].entries()) {
      const reply=await core.request(method,{...scope,afterSeq:cursor,limit:1},observer)
      const page=method==='snapshot.taskDetail'?reply.events:reply
      assert.ok(bytes(reply)<=1024*1024,method)
      assert.equal(page.items.length,1,method)
      assert.equal(page.hasMore,seq!==redactedSeq,method)
      assert.equal(page.nextAfterSeq,seq,method)
      const [item]=page.items
      assert.equal(item.truncated,true,method)
      if(index<requestIds.length) {
        const id=requestIds[index]
        assert.deepEqual(item.data,{id,requestId:id,resolvedRequestId:id},method)
        assert.equal(item.identityOmitted,undefined,method)
      } else {
        assert.deepEqual(item.data,{},method)
        assert.equal(item.identityOmitted,true,method)
      }
      assert.ok(!JSON.stringify(item).includes(secret),method)
      cursor=page.nextAfterSeq
    }
  }
})

test('business RPC uses fixed project root, reports unknown, stays read-only and invalidates on config, acceptance and HEAD',async t=>{
  const {core,root}=fixture(t)
  const s=core.store
  const ask=(params:Record<string,unknown>={})=>core.request('architecture.business',params,observer)
  const before=()=>s.db.prepare('SELECT total_changes() AS count').get()?.count
  const changeCount=before()
  const absent=await ask({root:path.join(root,'ignored'),configPath:path.join(root,'ignored.json')})
  assert.equal(absent.root,root)
  assert.equal(absent.configStatus,'missing')
  assert.equal(absent.graph.summary.evidenceStatus,'unknown')
  assert.equal(before(),changeCount)
  const config=path.join(root,'docs','business-architecture.json')
  const modules=[
    {id:'app',name:'应用',paths:['src/app'],declaredDependencies:['lib']},
    {id:'lib',name:'基础库',paths:['src/lib']},
    {id:'unknown',name:'缺证据',paths:['src/unknown']}
  ]
  writeFileSync(config,JSON.stringify({version:1,modules}))
  const task=await addTask(core,'Proof task')
  s.markTask(task.id,'done')
  const accepted=git(root,['rev-parse','HEAD'])
  const noAcceptance=await ask()
  assert.equal(noAcceptance.sources.storedAcceptedCommits,0)
  const at='2026-01-01T00:00:00.000Z'
  const attemptId='A-business-acceptance'
  const runId='R-business-acceptance'
  const profile=JSON.stringify({id:'dsh',name:'Fixture',adapter:'dsh',permissionMode:'workspace-write'})
  s.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run(attemptId,task.id,at)
  s.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
    .run(runId,task.id,attemptId,'succeeded',profile,at,at)
  s.event('task.accepted','fixture acceptance',task.id,runId,{changed:true,projectCommit:accepted})
  const acceptedCount=before()
  const loaded=await ask()
  assert.equal(loaded.configStatus,'loaded')
  const app=loaded.graph.modules.find((m:any)=>m.id==='app')
  assert.deepEqual(app.sourcePaths,['src/app/main.ts'])
  assert.ok(app.observedDependencies.some((d:any)=>d.moduleId==='lib'))
  assert.ok(app.tasks.some((d:any)=>d.id===task.id))
  assert.ok(app.acceptedCommits.some((d:any)=>d.sha===accepted))
  assert.equal(loaded.graph.modules.find((m:any)=>m.id==='unknown').evidenceStatus,'unknown')
  assert.equal(before(),acceptedCount)
  assert.equal(await ask(),loaded,'same evidence should reuse short cache')
  assert.notEqual(await ask({forceRefresh:true}),loaded)
  writeFileSync(path.join(root,'src','app','extra.ts'),'export const added=1\n')
  git(root,['add','--','src/app/extra.ts'])
  git(root,['commit','-qm','changed HEAD'])
  const afterHead=await ask()
  assert.ok(afterHead.graph.modules.find((m:any)=>m.id==='app').sourcePaths.includes('src/app/extra.ts'))
  assert.equal(before(),acceptedCount)
  writeFileSync(config,JSON.stringify({version:1,modules:modules.map(v=>({...v,name:v.name+' updated'}))}))
  const afterConfig=await ask()
  assert.match(afterConfig.graph.modules.find((m:any)=>m.id==='app').name,/updated/)
  assert.equal(before(),acceptedCount)
  const evidence=path.join(root,'docs','milestone-acceptance.json')
  writeFileSync(evidence,JSON.stringify({version:1,targetBranch:'main',milestones:{M01:{taskIds:[task.id],commits:[accepted]}}}))
  assert.equal((await ask()).sources.milestoneCommits,1)
  rmSync(evidence)
  assert.equal((await ask()).sources.milestoneCommits,0)
  assert.equal(before(),acceptedCount)
})

test('zero active Runs drains once and preserves frozen reviews across a real DB reopen',async t=>{
  const {core,root}=fixture(t)
  const item=await addTask(core,'Historical frozen review')
  core.store.markTask(item.id,'review')
  const frozen=core.store.task(item.id)
  let closed=0
  core.onIdleClose=()=>{closed++}
  const ping=await core.request('ping',{},observer)
  assert.equal(ping.active,0)
  assert.deepEqual(ping.pendingReviews,[item.id])
  assert.ok(ping.enabledFeatures.includes('architecture.business'))
  assert.ok(ping.buildSha===null||/^[0-9a-f]{7,64}$/i.test(ping.buildSha))
  const drain=await core.request('shutdown',{mode:'drain'})
  assert.equal(drain.active,0)
  assert.deepEqual(drain.pending,[])
  assert.deepEqual(drain.pendingReviews,[item.id])
  await core.request('shutdown',{mode:'drain'})
  await until(()=>closed,'drain did not close')
  assert.equal(closed,1)
  const reopened=new Core(root,new Registry())
  try {assert.deepEqual(reopened.store.task(item.id),frozen)}
  finally {reopened.store.db.close()}
})

test('drain waits for a real owned approval-waiting Run then closes without auto-accepting it',async t=>{
  const gate=Promise.withResolvers<void>()
  let ctx:RunContext|undefined
  const {core}=fixture(t,async worker=>{
    ctx=worker
    worker.bind({answer:async()=>{}})
    await Promise.race([gate.promise,new Promise<never>((_ok,reject)=>
      worker.signal.addEventListener('abort',()=>reject(worker.signal.reason),{once:true}))])
    return {text:'ready for explicit review'}
  })
  t.after(()=>gate.resolve())
  const historical=await addTask(core,'Historical review')
  core.store.markTask(historical.id,'review')
  const current=await addTask(core,'Owned Run')
  await core.request('task.dispatch',{id:current.id})
  const worker=await until(()=>ctx,'fixture did not start')
  worker.emit({type:'approval',message:'approval awaits its human',data:{requestId:'drain-approval'}})
  const runId=core.store.latest(current.id).id
  let closed=0
  core.onIdleClose=()=>{closed++}
  const result=await core.request('shutdown',{mode:'drain'})
  assert.deepEqual(result.activeRuns,[{taskId:current.id,runId}])
  assert.deepEqual(result.pending,[current.id])
  assert.deepEqual(result.pendingReviews,[historical.id])
  await wait(425)
  assert.equal(closed,0)
  assert.equal(worker.signal.aborted,false)
  assert.equal(core.store.run(runId).status,'waiting_user')
  await core.request('run.answer',{id:runId,requestId:'drain-approval',value:'accepted'})
  gate.resolve()
  await until(()=>closed,'drain did not wait for Run cleanup')
  assert.equal(core.store.task(current.id).status,'review')
  assert.equal(core.store.task(historical.id).status,'review')
})

test('M12-05a: full and narrow acceptance projections separate historical receipts from ordinary and legacy events',async t=>{
  const {core}=fixture(t)
  const task=await addTask(core,'Historical acceptance')
  for(const mark of [true,undefined,'true',false,1,0]){
    core.store.event('task.accepted','receipt',task.id,undefined,{historicalOnly:mark})
    const expected=mark===true||mark==='true'||mark===1?true:undefined
    const snapshot=await core.request('snapshot',{},observer)
    const summary=await core.request('snapshot.summary',{},observer)
    for(const latest of [snapshot.lastAcceptance,summary.lastAcceptance]){
      assert.equal(latest.taskId,task.id)
      assert.equal(latest.historicalOnly,expected)
    }
    if(mark===true){
      assert.equal(summary.recentEvents.at(-1).data.historicalOnly,true)
      const detail=await core.request('snapshot.taskDetail',{id:task.id},observer)
      assert.equal(detail.events.items.at(-1).data.historicalOnly,true)
    }
  }
})
