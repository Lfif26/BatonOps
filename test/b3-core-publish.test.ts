import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {access,mkdir,mkdtemp,readFile,readdir,rename,rm,rmdir,stat,symlink,unlink,writeFile} from 'node:fs/promises'
import {DatabaseSync} from 'node:sqlite'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test,{type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {Core} from '../src/core.ts'
import {gitAsync} from '../src/git-async.ts'
import {checkoutAsync} from '../src/git.ts'
import {createGitPublishAdapter,resolveCanonicalRepoId} from '../src/git-publish-adapter.ts'
import {createPublishOrchestrator,type PublishOrchestratorOptions} from '../src/publish-orchestrator.ts'
import {SupervisorWake} from '../src/supervisor-wake.ts'
import {call,repositoryVerificationFeature} from '../src/transport.mjs'
import {initializePublication,publicationStatus,verifyLegacyLibraries} from '../src/repository-verification.ts'
import {projectLease} from '../src/ownership.ts'
import {Store} from '../src/store.ts'

const exec=promisify(execFile)
const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
const stamp='2026-01-01T00:00:00.000Z'
const budget=120_000
const checkpoints=['beforeCas','afterCas','insideAcceptance','beforeReceiptClear'] as const
type Checkpoint=typeof checkpoints[number]|'beforeBarrierRelease'
const mode='--b3-core-checkpoint'
const receiptRefs='refs/ao/publish-receipts/'
const barrierRef='refs/ao/publish-barrier'
const taskId='b3-worker',runId='fixture-run',branch='ao/a-fixture-worker'
const docsParent='b06-docs-parent',docsJob='b06-docs-origin',docsReadme='# Revised documentation'
const summary='独立验收已核对，PASSWORD=fake-password; https://a:fake-userinfo@example.invalid/path'
const safeSummary='独立验收已核对，PASSWORD=[已隐藏]; https://[已隐藏]@example.invalid/path'
const git=async(cwd:string,...args:string[])=>(await gitAsync(cwd,args)).stdout.trimEnd()
const fileExists=async(file:string)=>access(file).then(()=>true,err=>{if(err?.code==='ENOENT')return false;throw err})
async function until<T>(probe:()=>Promise<T>|T,label:string){
  const end=Date.now()+35_000
  do { const value=await probe();if(value)return value;await delay(20) } while(Date.now()<end)
  throw Error('fixture timed out: '+label)
}

function connect(root:string){
  const core=new Core(root)
  // This direct-Core fixture focuses on publication; keep the rest of the
  // scheduler from dispatching real worker/doc plugins. B8 covers stock IPC.
  const called={schedule:0}
  core.schedule=()=>{called.schedule++}
  return {core,called}
}
async function fixture(t:TestContext,kind:'worker'|'docs'='worker',legacy=false){
  const parent=tmpdir(),area=await mkdtemp(path.join(parent,'b3c-'))
  const root=path.join(area,'r'), scratch=path.join(area,'x')
  const instances=new Set<Core>()
  const releases:(()=>Promise<unknown>)[]=[]
  t.after(async()=>{
    for(const release of releases)await release()
    for(const core of instances) {
      if(!core.store.db.isOpen)continue
      const done=Promise.withResolvers<void>()
      core.onIdleClose=()=>{core.store.db.close();done.resolve()}
      await core.request('shutdown',{mode:'stop'})
      await done.promise
    }
    assert.equal(path.dirname(area),parent)
    for(const item of await readdir(area))await rm(path.join(area,item),{recursive:true,force:true,maxRetries:15,retryDelay:75})
    assert.deepEqual(await readdir(area),[])
    await rmdir(area)
    assert.equal(await fileExists(area),false)
  })
  await mkdir(scratch)
  if(legacy){
    await mkdir(root)
    await git(root,'init','-qb','main')
  } else await initializePublication(root)
  await git(root,'config','user.name','B3 Core fixture')
  await git(root,'config','user.email','fixture@example.invalid')
  await git(root,'config','core.hooksPath',path.join(area,'hooks-disabled'))
  await git(root,'config','core.autocrlf','false')
  await git(root,'config','commit.gpgsign','false')
  await writeFile(path.join(root,'seed'),'isolated\n')
  if(kind==='docs')await writeFile(path.join(root,'README.md'),'# Baseline documentation\n')
  await writeFile(path.join(root,'.gitattributes'),'delivery.txt filter=b3\n')
  await git(root,'add','--','.')
  await git(root,'commit','-qm','isolated baseline')
  const base=await git(root,'rev-parse','HEAD')
  const source=legacy?path.join(area,'s'):(await checkoutAsync(root,'A-fixture-worker')).cwd
  if(legacy){
    await git(root,'worktree','add','-qb',branch,source,'main')
    await mkdir(path.join(root,'.ao'))
    const old=new DatabaseSync(path.join(root,'.ao','state.sqlite'))
    old.exec('CREATE TABLE config (key TEXT PRIMARY KEY,value TEXT NOT NULL)')
    old.close()
  }
  const openAt=(directory:string)=>{const connected=connect(directory);instances.add(connected.core);return connected}
  const open=()=>openAt(root)
  const close=(core:Core)=>{instances.delete(core);core.store.db.close()}
  const {core,called}=open()
  const db=core.store.db
  const seedTask=db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind,sourceTaskId) '
    + "VALUES(?,?,?,?,?,'[]',?,?,?,?)")
  if(kind==='docs')seedTask.run(docsParent,'source milestone','fixture prompt','fixture tests','codex', 'done',stamp,'worker',null)
  seedTask.run(taskId,'fixture delivery','fixture prompt','fixture tests','codex','review',stamp,kind,kind==='docs'?docsParent:null)
  if(kind==='docs')db.prepare('INSERT INTO moduleJobs(id,moduleId,sourceTaskId,payload,state,taskId,createdAt) VALUES(?,?,?,?,?,?,?)')
    .run(docsJob,'docs',docsParent,'{}','created',taskId,stamp)
  db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt',taskId,stamp)
  const seedRun=(key:string)=>db.prepare("INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt) "+
    "VALUES(?,?,?,'succeeded','{}',?,?,?,'main',?,?)").run(key,taskId,'attempt',source,branch,base,stamp,stamp)
  seedRun(runId)
  await core.request('module.save',{id:'docs',enabled:true,trigger:kind==='docs'?'auto':'milestone'})
  if(kind==='docs')await writeFile(path.join(source,'README.md'),docsReadme+'\n')
  else await writeFile(path.join(source,'delivery.txt'),'approved bytes\n')
  const checked=await core.request('task.review',{id:taskId})
  const params={id:taskId,revision:checked.revision,summary}
  const refs=async()=>git(root,'for-each-ref','--format=%(refname)',receiptRefs)
  const accepted=(host:Core)=>host.store.events(0,taskId).filter(event=>event.type==='task.accepted')
  const reflog=async()=> (await git(root,'reflog','show','--format=%gs','refs/heads/main')).split(/\r?\n/).filter(entry=>entry.startsWith('ao-publish ')).length
  const installHold=async()=>{
    const filter=path.join(area,'gate.cjs'),entered=path.join(area,'gate.in'),release=path.join(area,'gate.out')
    const script=[
      'const fs=require("node:fs"), input=fs.readFileSync(0),[entered,release,direction]=process.argv.slice(2)',
      'if(direction==="smudge"){process.stdout.write(input);return}',
      'try {fs.writeFileSync(entered,"1",{flag:"wx"})} catch(e) { if(e.code!=="EEXIST")throw e; process.stdout.write(input); return }',
      'const expires=Date.now()+45000;const poll=setInterval(()=>{',
      'if(fs.existsSync(release)||Date.now()>=expires){clearInterval(poll);process.stdout.write(input)}},10)'
    ].join('\n')
    await writeFile(filter,script)
    const quote=(s:string)=>"'"+s.replaceAll('\\','/').replaceAll("'","'\\''")+"'"
    await git(root,'config','filter.b3.clean',[process.execPath,filter,entered,release].map(quote).join(' '))
    await git(root,'config','filter.b3.smudge',[process.execPath,filter,entered,release,'smudge'].map(quote).join(' '))
    await git(root,'config','filter.b3.required','true')
    const resume=()=>writeFile(release,'1')
    releases.push(resume)
    return {entered:()=>until(()=>fileExists(entered),'a real clean filter'),resume}
  }
  async function crash(at:Checkpoint,input:object=params){
    const env={...process.env,TEMP:scratch,TMP:scratch,TMPDIR:scratch}
    delete env.NODE_TEST_CONTEXT
    const spec=path.join(area,'crash.json')
    await writeFile(spec,JSON.stringify({root,params:input,at}))
    await assert.rejects(exec(process.execPath,['--disable-warning=ExperimentalWarning',fileURLToPath(import.meta.url),mode,spec],
      {env,timeout:budget}), (error:unknown)=>{
      assert.equal((error as {code?:number}).code,79,String(error))
      return true
    })
  }
  const disableDocs=()=>core.request('module.save',{id:'docs',enabled:false})
  async function startIpc(){
    const env={...process.env}
    delete env.NODE_TEST_CONTEXT
    const server=fileURLToPath(new URL('../src/server.ts',import.meta.url))
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',server,root],
      {cwd:root,env,stdio:['ignore','ignore','pipe'],windowsHide:true})
    let stderr='', spawnError:Error|undefined
    child.stderr.setEncoding('utf8').on('data',(chunk:string)=>{stderr=(stderr+chunk).slice(-4000)})
    child.once('error',error=>{spawnError=error})
    const exited=new Promise<void>(resolve=>child.once('close',()=>resolve()))
    const request=(method:string,p:object={},timeout=4000)=>call(root,method,p,timeout)
    const stop=async()=>{
      if(child.exitCode!==null||child.signalCode!==null||spawnError){await exited;return}
      await request('shutdown',{mode:'stop'}).catch(()=>{})
      const graceful=await Promise.race([exited.then(()=>true),delay(5500,false,{ref:false})])
      if(!graceful){child.kill();await exited}
      assert.equal(graceful,true,'disposable IPC server failed to stop: '+stderr)
    }
    releases.push(stop)
    await until(async()=>{
      if(spawnError)throw spawnError
      if(child.exitCode!==null)throw Error('disposable IPC server exited: '+stderr)
      return request('ping',{},1500).then(()=>true,()=>false)
    },'disposable stock IPC startup')
    return {request,stop}
  }
  async function siblingDocs() {
    const siblingCheckout=legacy?{cwd:path.join(area,'p'),branch:'sibling-main'}:
      await checkoutAsync(root,'A-sibling-main',{start:base,base})
    const {cwd:project,branch:target}=siblingCheckout
    const worker=legacy?{cwd:path.join(area,'q'),branch:'sibling-docs'}:
      await checkoutAsync(project,'A-sibling-docs')
    const {cwd:work,branch}=worker
    if(legacy){
      await git(root,'worktree','add','-qb',target,project,base)
      await git(root,'worktree','add','-qb',branch,work,base)
    }
    const sibling=openAt(project).core
    const db=sibling.store.db
    db.prepare("INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind) "
      + "VALUES(?,?,?,?,?,'[]','review',?,'docs')").run(taskId,'sibling fixture','document delivery','approved','codex',stamp)
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt',taskId,stamp)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt) '
      + "VALUES(?,?,?,'succeeded','{}',?,?,?,?,?,?)").run(runId,taskId,'attempt',work,branch,base,target,stamp,stamp)
    await writeFile(path.join(work,'README.md'),'# Sibling document\n')
    const checked=await sibling.request('task.review',{id:taskId})
    const input={id:taskId,revision:checked.revision,summary:'approved sibling document',requestId:'sibling-docs-click'}
    return {sibling,db,project,target,input,work}
  }
  const barrier=()=>git(root,'for-each-ref','--format=%(objectname)',barrierRef)
  return {core,called,open,close,db,seedRun,root,source,base,params,refs,accepted,reflog,installHold,crash,disableDocs,startIpc,
    siblingDocs,barrier}
}

function watch(t:TestContext,core:Core){
  const events:any[]=[]
  const host=core as any
  const changed:string[]=[], transactions:boolean[]=[]
  t.mock.method(host.supervisor,'taskChanged',(id:string,run:string)=>{
    assert.equal(core.store.db.isTransaction,true,'taskChanged must run inside the acceptance transaction')
    changed.push(id+'/'+run)
  })
  const observer=host.supervisorWake as SupervisorWake
  t.mock.method(observer,'observe',(event:any)=>{
    transactions.push(core.store.db.isTransaction)
    events.push(event)
  })
  return {events,changed,transactions}
}

if(process.argv[2]===mode) {
  const {root,params,at}=JSON.parse(await readFile(process.argv[3],'utf8')) as {root:string;params:any;at:Checkpoint}
  assert.ok(at==='beforeBarrierRelease'||checkpoints.includes(at))
  const {core}=connect(root)
  // Inject only the orchestrator fault hook. Admission, binding, preview, IPC
  // method dispatch and SQL recorder are all the same Core path as production.
  const host=core as any
  const faults:PublishOrchestratorOptions['faults']={[at]:()=>process.exit(79)}
  host.publisher=createPublishOrchestrator({store:core.store,projectId:path.resolve(root),faults,
    readBinding:op=>host.readPublicationBinding(op),
    onTaskAccepted:(id,run)=>host.supervisor.taskChanged(id,run)})
  await core.request('task.accept',params)
  throw Error('fixture missed crash checkpoint')
} else {

for(const at of ['afterCas','insideAcceptance','beforeReceiptClear','beforeBarrierRelease'] as const) {
  test('B-06 docs: preserves receipt and completes acceptance after '+at,{timeout:budget*2},async t=>{
    const x=await fixture(t,'docs')
    x.close(x.core)
    await x.crash(at)
    const {core}=x.open()
    const db=core.store.db
    const operation=db.prepare('SELECT operationId,stage FROM publish_operations').get()!
    const onlyBarrier=at==='beforeBarrierRelease',recorded=onlyBarrier||at==='beforeReceiptClear'
    assert.equal(operation.stage,onlyBarrier?'cleaned':at==='afterCas'?'prepared':recorded?'sql_recorded':'git_committed')
    assert.equal(core.store.task(taskId).status,recorded?'done':'review')
    assert.equal(x.accepted(core).length,recorded?1:0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM documentPaths WHERE taskId=?').get(taskId)?.n,recorded?1:0)
    if(onlyBarrier)assert.equal(await x.refs(),'')
    else assert.match(await x.refs(),/^refs\/ao\/publish-receipts\/[0-9a-f]+$/)
    assert.match(await x.barrier(),/^[0-9a-f]{40}$/)
    assert.equal(await git(x.root,'show','main:README.md'),docsReadme)
    if(at==='beforeReceiptClear')await assert.rejects(core.request('task.accept',x.params),/发布回执待核验/)

    const recovered=await core.recoverPendingPublications()
    if(onlyBarrier)assert.deepEqual(recovered,[])
    const result=onlyBarrier?(core as any).publisher.inspectOperation(String(operation.operationId)):recovered[0]
    assert.equal(result.operationId,operation.operationId)
    assert.equal(result.stage,'cleaned')
    assert.equal(result.sqlResult?.docJobKey,null)
    assert.equal(core.store.task(taskId).status,'done')
    assert.equal(core.store.latest(taskId).commitHash,result.gitProof?.sourceCommit)
    assert.equal(x.accepted(core).length,1)
    assert.equal(x.accepted(core)[0].message,safeSummary)
    assert.equal(x.accepted(core)[0].data.historicalOnly,false)
    assert.equal((await readFile(path.join(x.root,'README.md'),'utf8')).trimEnd(),docsReadme)
    assert.equal(await git(x.root,'status','--porcelain'),'')
    assert.equal(await x.reflog(),1)
    assert.equal(await x.refs(),'')
    assert.equal(await x.barrier(),'')
    const docs=await core.request('docs.list')
    const linked=docs.links.find((link:any)=>link.path==='README.md').tasks
    assert.deepEqual(linked.map((task:any)=>task.id),[taskId,docsParent])
    assert.equal(linked[0].commit,result.gitProof?.sourceCommit)
    assert.deepEqual(docs.jobs.map((job:any)=>job.id),[docsJob])
    assert.equal((await core.request('task.accept',x.params)).operationId,result.operationId)

    x.close(core)
    const reopened=x.open().core
    assert.deepEqual(await reopened.recoverPendingPublications(),[])
    assert.equal(x.accepted(reopened).length,1)
    assert.equal((await reopened.request('docs.list')).links[0].tasks[0].commit,result.gitProof?.sourceCommit)
    assert.equal((await reopened.request('docs.list')).jobs.length,1)
    assert.equal(await x.refs(),'')
  })
}

test('B-06 docs: canonical manual barrier refuses without admitting a request or moving a ref',{timeout:budget},async t=>{
  const x=await fixture(t,'docs')
  const repo=await resolveCanonicalRepoId(x.root)
  const op='fixture-manual-barrier'
  // A different projectId models a second view of the same canonical repository
  // and exercises the journal's repository barrier, not Core's fast guard.
  x.db.prepare("INSERT INTO publish_operations(operationId,requestId,deliveryKey,fingerprint,canonicalRepoId,"
    + "projectId,taskId,taskRevision,runId,sourceHead,sourceTree,base,targetBranch,expectedTargetHead,"
    + "bindingRevision,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'needs_manual_verification',?,?)")
    .run(op,'earlier-request','earlier-delivery','earlier-fingerprint',repo,'earlier-project',
      'earlier-task',1,'earlier-run',x.base,x.params.revision.split('/')[1],x.base,'main',x.base,1,stamp,stamp)
  await assert.rejects(x.core.request('task.accept',{...x.params,requestId:'fresh-docs-attempt'}),/待核验.*fixture-manual-barrier/)
  assert.deepEqual(x.db.prepare('SELECT operationId FROM publish_operations').all().map(row=>row.operationId),[op])
  assert.deepEqual(x.db.prepare('SELECT requestId FROM publish_requests').all(),[])
  assert.equal(await git(x.root,'rev-parse','HEAD'),x.base)
  assert.equal(await x.reflog(),0)
  assert.equal(await x.refs(),'')
  assert.equal(x.core.store.task(taskId).status,'review')
  assert.equal(x.core.store.latest(taskId).commitHash,null)
  assert.equal(x.accepted(x.core).length,0)
})

test('B-06 docs: B-05 changed merge tree is refused before admission',{timeout:budget},async t=>{
  const x=await fixture(t,'docs')
  await writeFile(path.join(x.root,'other.txt'),'independent target update\n')
  await git(x.root,'add','other.txt')
  await git(x.root,'commit','-qm','independent target update')
  const target=await git(x.root,'rev-parse','HEAD')
  await assert.rejects(x.core.request('task.accept',x.params),/缺少对该目标提交和合并树的独立验证/)
  assert.deepEqual(x.db.prepare('SELECT operationId FROM publish_operations').all(),[])
  assert.deepEqual(x.db.prepare('SELECT requestId FROM publish_requests').all(),[])
  assert.equal(await git(x.root,'rev-parse','HEAD'),target)
  assert.equal(await x.refs(),'')
  assert.equal(x.accepted(x.core).length,0)
})

test('B-06 docs: old pending delivery is preserved and not admitted to B3',{timeout:budget},async t=>{
  const x=await fixture(t,'docs')
  const oldReceipt='refs/ao/delivery/pending'
  await git(x.root,'update-ref',oldReceipt,x.base)
  await assert.rejects(x.core.request('task.accept',x.params),/存在未完成的旧版交付回执/)
  assert.deepEqual(x.db.prepare('SELECT operationId FROM publish_operations').all(),[])
  assert.deepEqual(x.db.prepare('SELECT requestId FROM publish_requests').all(),[])
  assert.equal(await git(x.root,'rev-parse','--verify',oldReceipt),x.base)
  assert.equal(await git(x.root,'rev-parse','HEAD'),x.base)
  assert.equal(await x.refs(),'')
  assert.equal(x.accepted(x.core).length,0)
})

test('B-06 R1: independent Stores share a pending owner through restart, and only its recovery releases the repository',
  {timeout:budget*2},async t=>{
    const x=await fixture(t,'docs')
    const p=await x.siblingDocs()
    assert.equal(await resolveCanonicalRepoId(p.project),await resolveCanonicalRepoId(x.root))
    assert.notEqual(p.sibling.store.root,x.root)
    x.close(x.core)
    await x.crash('afterCas')
    const {core}=x.open(), db=core.store.db
    const owner=db.prepare('SELECT operationId, stage FROM publish_operations').get()!
    assert.equal(owner.stage,'prepared')
    const barrier=await x.barrier()
    assert.match(barrier,/^[0-9a-f]{40}$/)
    assert.match(await x.refs(),/^refs\/ao\/publish-receipts\//)

    assert.deepEqual(await p.sibling.recoverPendingPublications(),[])
    await assert.rejects(p.sibling.request('task.accept',p.input),error=>{
      assert.match((error as Error).message,/仓库尚有待核验的发布/)
      assert.ok((error as Error).message.includes(String(owner.operationId)))
      return true
    })
    assert.equal(await x.barrier(),barrier)
    assert.equal(await git(p.project,'rev-parse','HEAD'),x.base)
    assert.deepEqual(p.db.prepare('SELECT operationId FROM publish_operations').all(),[])
    assert.deepEqual(p.db.prepare('SELECT requestId FROM publish_requests').all(),[])

    const [recovered]=await core.recoverPendingPublications()
    assert.equal(recovered.operationId,owner.operationId)
    assert.equal(recovered.stage,'cleaned')
    assert.equal(await x.barrier(),'')
    const accepted=await p.sibling.request('task.accept',p.input)
    assert.ok(accepted.operationId)
    assert.notEqual(accepted.operationId,owner.operationId)
    assert.equal(await git(p.project,'show',p.target+':README.md'),'# Sibling document')
    assert.equal(await git(x.root,'show','main:README.md'),docsReadme)
    assert.equal(await x.barrier(),'')
    assert.equal(await x.refs(),'')
  })

test('B-06 R1: a persisted manual decision without a receipt remains a shared repository blocker',
  {timeout:budget*2},async t=>{
    const x=await fixture(t,'docs')
    const p=await x.siblingDocs(),repo=await resolveCanonicalRepoId(x.root)
    const operationId='00000000-0000-4000-8000-000000000055'
    // A pre-upgrade owner's outstanding operator decision is not a request to
    // inspect, infer, or retry Git. Seed an ordinary manual state without writes.
    const [sourceHead,sourceTree]=x.params.revision.split('/')
    x.db.prepare("INSERT INTO publish_operations(operationId,requestId,deliveryKey,fingerprint,canonicalRepoId,"
      + "projectId,taskId,taskRevision,runId,sourceHead,sourceTree,base,targetBranch,expectedTargetHead,"
      + "bindingRevision,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'needs_manual_verification',?,?)")
      .run(operationId,'old-manual','old-delivery','7'.repeat(64),repo,path.resolve(x.root),
        taskId,1,runId,sourceHead,sourceTree,x.base,'main',x.base,1,stamp,stamp)
    assert.deepEqual(await x.core.recoverPendingPublications(),[])
    const barrier=await x.barrier()
    assert.match(barrier,/^[0-9a-f]{40}$/)
    assert.equal(await x.refs(),'')
    x.close(x.core)
    assert.deepEqual(await x.open().core.recoverPendingPublications(),[])
    await assert.rejects(p.sibling.request('task.accept',p.input),/仓库尚有待核验的发布.*000000000055/)
    assert.equal(await x.barrier(),barrier)
    assert.equal(await x.refs(),'')
    assert.equal(await git(x.root,'rev-parse','HEAD'),x.base)
    assert.equal(await git(p.project,'rev-parse','HEAD'),x.base)
    assert.equal(p.db.prepare('SELECT count(*) AS n FROM publish_operations').get()?.n,0)
    assert.equal(p.db.prepare('SELECT count(*) AS n FROM publish_requests').get()?.n,0)
  })

for(const drift of ['revision','new-run'] as const) {
  test('B-06 R1: historical docs survive a published '+drift+' without replacing live linkage',
    {timeout:budget*2},async t=>{
      const x=await fixture(t,'docs')
      if(drift==='new-run') {
        await writeFile(path.join(x.source,'Guide.md'),'# Verified companion\n')
        x.params.revision=(await x.core.request('task.review',{id:taskId})).revision
      }
      x.close(x.core)
      await x.crash('insideAcceptance')
      const {core}=x.open(), db=core.store.db
      let newerCommit:string|undefined
      if(drift==='revision')db.prepare('UPDATE tasks SET title=? WHERE id=?').run('new task revision',taskId)
      else {
        await writeFile(path.join(x.source,'README.md'),'# Newer draft\n')
        await git(x.source,'add','--','README.md')
        await git(x.source,'commit','-qm','newer fixture association')
        newerCommit=await git(x.source,'rev-parse','HEAD')
        db.prepare('INSERT INTO documentPaths VALUES(?,?,?)').run(taskId,'README.md',newerCommit)
        db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt) '
          + "SELECT 'replacement-docs-run',taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt FROM runs WHERE id=?")
          .run(runId)
      }
      const before=core.store.task(taskId)
      const [result]=await core.recoverPendingPublications()
      assert.equal(result.stage,'cleaned')
      assert.equal(result.sqlResult?.docJobKey,null)
      assert.deepEqual(core.store.task(taskId),before)
      assert.equal(core.store.run(runId).commitHash,result.gitProof?.sourceCommit)
      assert.equal(x.accepted(core).length,1)
      assert.equal(x.accepted(core)[0].data.historicalOnly,true)
      if(drift==='new-run')assert.equal(core.store.latest(taskId).commitHash,null)
      const docs=await core.request('docs.list')
      const links=(name:string)=>docs.links.find((link:any)=>link.path===name).tasks
      assert.deepEqual(links('README.md').map((task:any)=>task.id),[taskId,docsParent])
      assert.equal(links('README.md')[0].commit,newerCommit??result.gitProof?.sourceCommit)
      if(drift==='new-run')assert.equal(links('Guide.md')[0].commit,result.gitProof?.sourceCommit)
      assert.deepEqual(docs.jobs.map((job:any)=>job.id),[docsJob])
      assert.equal(await x.reflog(),1)
      assert.equal(await x.refs(),'')
      assert.equal(await x.barrier(),'')
      x.close(core)
      const reopened=x.open().core
      assert.deepEqual(await reopened.recoverPendingPublications(),[])
      assert.equal(x.accepted(reopened).length,1)
      assert.deepEqual((await reopened.request('docs.list')).links,docs.links)
    })
}

test('B3 Core: two windows share one publication, exact note and post-commit notifications', {timeout:budget}, async t=>{
  const x=await fixture(t)
  const observed=watch(t,x.core)
  const hold=await x.installHold()
  const a=x.core.request('task.accept',x.params)
  void a.catch(()=>{})
  await hold.entered()
  const b=x.core.request('task.accept',{...x.params,summary:'并发重复的验收请求'})
  void b.catch(()=>{})
  await hold.resume()
  const [first,second]=await Promise.all([a,b])
  assert.deepEqual(first,second)
  assert.equal(first.changed,true)
  assert.equal(first.task.status,'done')
  assert.ok(first.operationId)
  assert.deepEqual(await x.core.request('task.accept',x.params),first)
  assert.deepEqual(observed.changed,[taskId+'/'+runId])
  assert.deepEqual(observed.transactions,[false,false])
  assert.deepEqual(observed.events.map(event=>event.type),['task.accepted','docs.queued'])
  assert.ok(x.called.schedule>0)
  assert.equal(x.accepted(x.core)[0].message,safeSummary)
  const docs=x.db.prepare('SELECT payload FROM moduleJobs WHERE sourceTaskId=?').all(taskId)
  assert.equal(docs.length,1)
  assert.equal(JSON.parse(String(docs[0].payload)).source.result,safeSummary)
  assert.equal(await x.reflog(),1)
  assert.equal(await x.refs(),'')
  assert.equal(await git(x.root,'show','main:delivery.txt'),'approved bytes')
  assert.equal(await git(x.root,'status','--porcelain'),'')
})

test('B-07 stable accept ID shares one in-flight outcome and remains queryable after restart',{timeout:budget},async t=>{
  const x=await fixture(t),hold=await x.installHold()
  const input={...x.params,requestId:'b07-accept-reply-lost',operationContract:1}
  const status=()=>x.core.request('operation.status',{requestId:input.requestId})
  const a=x.core.request('task.accept',input)
  void a.catch(()=>{})
  try{
    await hold.entered()
    assert.equal((await status()).state,'running')
    const retry=x.core.request('task.accept',{...input})
    void retry.catch(()=>{})
    await assert.rejects(x.core.request('task.accept',{...input,summary:'different intent'}),/操作 ID/)
    await assert.rejects(x.core.request('task.accept',{...input,expectedRunId:null}),/操作 ID/)
    await assert.rejects(x.core.request('task.accept',{...input,requestId:'other-click'}),/已有写操作/)
    await hold.resume()
    const [first,second]=await Promise.all([a,retry])
    assert.deepEqual(first,second)
    assert.equal((await status()).state,'succeeded')
    assert.equal(x.accepted(x.core).length,1)
    assert.equal(await x.reflog(),1)
    x.close(x.core)
    const {core}=x.open()
    assert.equal((await core.request('operation.status',{requestId:input.requestId})).state,'succeeded')
    assert.deepEqual(await core.request('task.accept',input),{replay:true,applied:true,requestId:input.requestId})
    assert.equal(x.accepted(core).length,1)
    assert.equal(await x.reflog(),1)
  } finally {await hold.resume()}
})

test('B3 Core: detached target, malformed input and target drift never publish', {timeout:budget},async t=>{
  const x=await fixture(t)
  await assert.rejects(x.core.request('task.accept',{...x.params,revision:x.base}),/重新查看/)
  await git(x.root,'checkout','--detach',x.base)
  await assert.rejects(x.core.request('task.accept',x.params),/切回集成分支/)
  await git(x.root,'checkout','main')
  const hold=await x.installHold()
  const inFlight=x.core.request('task.accept',x.params)
  void inFlight.catch(()=>{})
  await hold.entered()
  await git(x.root,'commit','--allow-empty','-qm','separate writer moved main')
  const moved=await git(x.root,'rev-parse','HEAD')
  await hold.resume()
  await assert.rejects(inFlight,/目标分支已前移/)
  assert.equal(await git(x.root,'rev-parse','HEAD'),moved)
  assert.equal(x.core.store.task(taskId).status,'review')
  assert.equal(x.accepted(x.core).length,0)
  assert.equal(await x.refs(),'')
})

test('B3 Core: legacy repeat after a confirmed pre-Git failure can use a fresh operation only', {timeout:budget}, async t=>{
  const x=await fixture(t)
  await writeFile(path.join(x.root,'seed'),'uncommitted user content\n')
  await assert.rejects(x.core.request('task.accept',x.params),/未提交改动/)
  const prior=x.db.prepare('SELECT operationId,stage FROM publish_operations').get()
  assert.equal(prior?.stage,'failed_before_git')
  assert.equal(await x.reflog(),0)
  assert.equal(await readFile(path.join(x.root,'seed'),'utf8'),'uncommitted user content\n')
  await writeFile(path.join(x.root,'seed'),'isolated\n')
  const accepted=await x.core.request('task.accept',x.params)
  assert.notEqual(accepted.operationId,prior?.operationId)
  assert.equal(await x.reflog(),1)
})

test('B3 Core: a clean but changed merge tree needs independent evidence before publication admission', {timeout:budget},async t=>{
  const x=await fixture(t)
  await writeFile(path.join(x.root,'adjacent.txt'),'commit independently\n')
  await git(x.root,'add','--','adjacent.txt')
  await git(x.root,'commit','-qm','diverge from approved source')
  const target=await git(x.root,'rev-parse','main')

  // This is a normal out-of-date approval: Git can combine the two disjoint
  // files, but the result contains content absent from the reviewed revision.
  const refused={...x.params,requestId:'unverified-merge',operationContract:1}
  await assert.rejects(x.core.request('task.accept',refused),
    /缺少对该目标提交和合并树的独立验证.*重新审查并验证/)
  const status=await x.core.request('operation.status',{requestId:refused.requestId})
  assert.equal(status.state,'rejected')
  assert.match(status.reason,/缺少对该目标提交和合并树的独立验证/)
  assert.deepEqual(await x.core.request('task.accept',refused),
    {replay:true,applied:false,stale:true,requestId:refused.requestId})
  assert.equal(await git(x.root,'rev-parse','main'),target)
  assert.equal(await git(x.root,'show','main:adjacent.txt'),'commit independently')
  assert.equal(await fileExists(path.join(x.root,'delivery.txt')),false)
  assert.equal(await x.reflog(),0)
  assert.equal(await x.refs(),'')
  assert.equal(x.core.store.task(taskId).status,'review')
  assert.equal(x.core.store.run(runId).commitHash,null)
  assert.equal(x.accepted(x.core).length,0)
  for(const table of ['publish_operations','publish_requests','publish_acceptance_notes','publish_document_intents','moduleJobs']) {
    assert.equal(x.db.prepare('SELECT count(*) AS n FROM '+table).get()?.n,0,table)
  }
  assert.ok(x.core.store.events(0,taskId).some(event=>event.type==='integration.blocked'
    && event.data?.reason==='merged_tree_verification_required'))

  // Follow the recovery advice in the same fixture: incorporate the moved
  // target in the delivery and review the entire resulting tree.
  await git(x.source,'add','--','delivery.txt')
  await git(x.source,'commit','-qm','review candidate delivery')
  await git(x.source,'merge','--no-edit',target)
  const recheck=await x.core.request('task.review',{id:taskId})
  assert.notEqual(recheck.revision,x.params.revision)
  const corrected={...refused,revision:recheck.revision,requestId:'rereviewed-merge'}
  const accept=await x.core.request('task.accept',corrected)
  assert.equal(accept.task.status,'done')
  assert.equal((await x.core.request('operation.status',{requestId:corrected.requestId})).state,'succeeded')
  assert.equal(await git(x.root,'rev-parse','main^{tree}'),recheck.revision.split('/')[1])
  assert.equal(await git(x.root,'show','main:adjacent.txt'),'commit independently')
  assert.equal(await git(x.root,'show','main:delivery.txt'),'approved bytes')
  assert.equal(await x.reflog(),1)
  assert.equal(await x.refs(),'')
  assert.equal(x.accepted(x.core).length,1)
  x.close(x.core)
  const {core}=x.open()
  assert.deepEqual(await core.request('operation.status',{requestId:refused.requestId}),status)
})

test('B3 Core: drain keeps in-flight Git and SQLite open without blocking controls', {timeout:budget},async t=>{
  const x=await fixture(t),hold=await x.installHold()
  const inFlight=x.core.request('task.accept',x.params)
  void inFlight.catch(()=>{})
  await hold.entered()
  const closed=Promise.withResolvers<void>()
  x.core.onIdleClose=()=>{x.core.store.db.close();closed.resolve()}
  assert.equal((await x.core.request('shutdown',{mode:'drain'})).draining,true)
  await delay(450)
  assert.equal(x.db.isOpen,true)
  assert.equal((await x.core.request('ping')).draining,true)
  assert.equal((await x.core.request('snapshot.summary')).tasks.find((row:any)=>row.id===taskId).status,'review')
  await assert.rejects(x.core.request('task.accept',x.params),/正在收尾/)
  await hold.resume()
  assert.equal((await inFlight).task.status,'done')
  await closed.promise
  assert.equal(x.db.isOpen,false)
})

for(const at of checkpoints) test('B3 Core: hard-exit recovery at '+at,{timeout:budget*2},async t=>{
  const x=await fixture(t)
  const input={...x.params,requestId:'b07-recovery-'+at,operationContract:1}
  x.close(x.core)
  await x.crash(at,input)
  if(at==='afterCas') {
    const credential=path.join(await resolveCanonicalRepoId(x.root),'ao-verification.json')
    await rename(credential,credential+'.offline')
    assert.equal((await publicationStatus(x.root)).phase,'needs_manual_verification')
  }
  const {core,called}=x.open()
  const query={requestId:input.requestId}
  assert.equal((await core.request('operation.status',query)).state,'interrupted')
  const watched=watch(t,core)
  const [op]=await core.recoverPendingPublications()
  assert.ok(op)
  assert.deepEqual(await core.recoverPendingPublications(),[])
  const before=at==='beforeCas'
  assert.equal(op.stage,before?'failed_before_git':'cleaned')
  assert.equal(core.store.task(taskId).status,before?'review':'done')
  assert.equal(x.accepted(core).length,before?0:1)
  assert.equal(await x.reflog(),before?0:1)
  assert.equal(await x.refs(),'')
  if(!before){
    assert.equal(x.accepted(core)[0].message,safeSummary)
    assert.deepEqual(watched.events.map(event=>event.type),['task.accepted','docs.queued'])
    assert.deepEqual(watched.changed,at==='beforeReceiptClear'?[]:[taskId+'/'+runId])
    assert.equal(await git(x.root,'show','main:delivery.txt'),'approved bytes')
    assert.equal(await git(x.root,'status','--porcelain'),'')
  }
  assert.ok(called.schedule>0)
  x.close(core)
  const reopened=x.open().core
  assert.deepEqual(await reopened.recoverPendingPublications(),[])
  assert.equal(x.accepted(reopened).length,before?0:1)
  if(!before){
    // A later task revision cannot erase a positively proved old acceptance.
    reopened.store.db.prepare('UPDATE tasks SET title=? WHERE id=?').run('later title',taskId)
    assert.ok(reopened.store.task(taskId).revision>op.taskRevision+1)
  }
  assert.equal((await reopened.request('operation.status',query)).state,before?'rejected':'succeeded')
  assert.deepEqual(await reopened.request('task.accept',input),before
    ?{replay:true,applied:false,stale:true,requestId:input.requestId}
    :{replay:true,applied:true,requestId:input.requestId})
})

for(const altered of [false,true]) test('B3 IPC: recorded replay is pending until recovery '+(altered?'detects a bad receipt':'cleans the receipt'),
  {timeout:budget*2},async t=>{
    const x=await fixture(t)
    await x.disableDocs()
    x.close(x.core)
    await x.crash('beforeReceiptClear')
    const inspector=x.open().core
    const row=inspector.store.db.prepare('SELECT operationId,stage FROM publish_operations').get()!
    x.close(inspector)
    assert.equal(row.stage,'sql_recorded')
    const ref=await x.refs()
    assert.match(ref,/^refs\/ao\/publish-receipts\/[0-9a-f]+$/)
    if(altered)await git(x.root,'update-ref',ref,x.base,await git(x.root,'rev-parse',ref))
    const canonical=await resolveCanonicalRepoId(x.root)
    const guard=createGitPublishAdapter({repoRoot:x.root,resolveSource:()=>{throw Error('recovery must not resolve a new source')}})
    const repeated={...x.params,requestId:'during-recovery'}
    const ipc=await guard.withRepositoryLock(canonical,async()=>{
      const host=await x.startIpc()
      await assert.rejects(host.request('task.accept',repeated),error=>{
        assert.match((error as Error).message,/验收已落账.*发布回执待核验.*勿重发 Git/)
        assert.ok((error as Error).message.includes(String(row.operationId)))
        return true
      })
      assert.equal(await x.reflog(),1)
      return host
    })
    if(altered){
      const error=await until(async()=>ipc.request('task.accept',repeated).then(
        ()=>{throw Error('recorded replay reported success despite a mismatched receipt')},
        (err:Error)=>err.message.includes('发布需人工核验')?err:null),'durable manual verification')
      assert.match(error.message,/核对持久回执 identity.*不要重发 Git/)
      assert.ok(error.message.includes(String(row.operationId)))
      assert.equal(await x.refs(),ref)
    } else {
      const result=await until(async()=>ipc.request('task.accept',repeated).catch((error:Error)=>{
        if(!error.message.includes('发布回执待核验'))throw error
        return null
      }),'cleaned receipt')
      assert.equal(result.operationId,row.operationId)
      assert.equal(result.task.status,'done')
      assert.deepEqual(await ipc.request('task.accept',repeated),result)
      assert.equal(await x.refs(),'')
    }
    assert.equal(await x.reflog(),1)
    await ipc.stop()
    const persisted=x.open().core.store.db
    const final=persisted.prepare('SELECT stage,lastError FROM publish_operations WHERE operationId=?').get(row.operationId)!
    assert.equal(final.stage,altered?'needs_manual_verification':'cleaned')
    if(altered)assert.match(JSON.parse(String(final.lastError)).nextStep,/不要重发 Git/)
  })

test('B3 IPC: a late request ID stays bound to its original cleaned delivery across restart',{timeout:budget*2},async t=>{
  const x=await fixture(t)
  await x.disableDocs()
  const id2='b3-second',run2='second-run'
  const {cwd:source2,branch:br2}=await checkoutAsync(x.root,'A-second-worker')
  await writeFile(path.join(source2,'second.txt'),'second independent fixture delivery\n')
  x.db.prepare("INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES(?,?,?,?,?,'[]','review',?)")
    .run(id2,'second','fixture prompt','fixture tests','codex',stamp)
  x.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('second-attempt',id2,stamp)
  x.db.prepare("INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt) "+
    "VALUES(?,?,?,'succeeded','{}',?,?,?,'main',?,?)").run(run2,id2,'second-attempt',source2,br2,x.base,stamp,stamp)
  x.close(x.core)
  const first=await x.startIpc()
  assert.ok((await first.request('ping')).enabledFeatures.includes(repositoryVerificationFeature))
  const original=await first.request('task.accept',{...x.params,requestId:'original-explicit'},budget)
  const replay={...x.params,requestId:'late-explicit'}
  assert.equal(original.task.status,'done')
  assert.notEqual((await git(x.root,'rev-parse','main')),x.base)
  assert.deepEqual(await first.request('task.accept',replay),original)
  await first.stop()

  const reread=x.open().core
  const alias=reread.store.db.prepare('SELECT operationId,fingerprint FROM publish_requests WHERE requestId=?').get(replay.requestId)
  const fingerprint=reread.store.db.prepare('SELECT fingerprint FROM publish_operations WHERE operationId=?').get(original.operationId)?.fingerprint
  assert.ok(fingerprint)
  assert.equal(alias?.fingerprint,fingerprint)
  assert.equal(alias?.operationId,original.operationId)
  x.close(reread)

  const restarted=await x.startIpc()
  assert.deepEqual(await restarted.request('task.accept',replay),original)
  const other=await restarted.request('task.review',{id:id2},35_000)
  await assert.rejects(restarted.request('task.accept',{id:id2,summary:'second fixture approval',
    revision:other.revision,requestId:replay.requestId},budget),/操作 ID/)
  assert.equal(await x.reflog(),1)
  assert.equal(await x.refs(),'')
  await restarted.stop()
  const state=x.open().core
  assert.equal(state.store.task(id2).status,'review')
  assert.equal(state.store.db.prepare('SELECT count(*) AS n FROM publish_operations WHERE taskId=?').get(id2)?.n,0)
})

test('B3 Core: missing proof after CAS blocks startup recovery and any fresh publication', {timeout:budget*2}, async t=>{
  const x=await fixture(t)
  x.close(x.core)
  await x.crash('afterCas')
  const receipt=await x.refs()
  assert.match(receipt,/^refs\/ao\/publish-receipts\/[0-9a-f]+$/)
  const receiptObject=await git(x.root,'rev-parse',receipt)
  await git(x.root,'update-ref','--no-deref','-d',receipt)
  const {core}=x.open()
  const [operation]=await core.recoverPendingPublications()
  assert.equal(operation.stage,'needs_manual_verification')
  assert.ok(core.store.events(0,taskId).some(event=>event.type==='integration.blocked' &&
    event.data.operationId===operation.operationId && event.message.includes(operation.lastError?.nextStep??'unmatchable')))
  assert.equal(core.store.task(taskId).status,'review')
  assert.equal(core.store.latest(taskId).commitHash,null)
  await assert.rejects(core.request('task.accept',x.params),/核验/)
  assert.equal(x.accepted(core).length,0)
  assert.equal(await x.reflog(),1)
  assert.equal(await x.refs(),'')
  const binding={operationId:operation.operationId,fingerprint:operation.fingerprint,
    targetRef:'refs/heads/main',oldRef:x.base,newRef:await git(x.root,'rev-parse','main'),basis:'原事务回执已核验'}
  await assert.rejects(core.request('publication.resolve',binding),/持久 Git 回执/)
  await git(x.root,'update-ref',receipt,receiptObject)
  for(const [field,wrong] of Object.entries({operationId:'wrong',fingerprint:'0'.repeat(64),
    targetRef:'refs/heads/other',oldRef:'0'.repeat(40),newRef:'0'.repeat(40),basis:''})){
    await assert.rejects(core.request('publication.resolve',{...binding,[field]:wrong}),/人工核验|持久 Git 回执/)
  }
  assert.equal(x.accepted(core).length,0)
  assert.equal((await core.request('publication.resolve',binding)).stage,'cleaned')
  const audit=core.store.db.prepare('SELECT binding FROM publish_manual_verifications').all()
  assert.deepEqual(audit.map(row=>JSON.parse(String(row.binding))),[binding])
  assert.equal(x.accepted(core).length,1)
  assert.equal(await x.reflog(),1)
  assert.equal(await x.barrier(),'')
  const sibling=await x.siblingDocs()
  assert.equal((await sibling.sibling.request('task.accept',sibling.input)).task.status,'done')
})

test('GA-01 B02: sibling starts before the original old library; no shared barrier is not a birth witness',
  {timeout:budget},async t=>{
    const x=await fixture(t,'worker',true)
    const [sourceHead,sourceTree]=x.params.revision.split('/')
    x.db.prepare("INSERT INTO publish_operations(operationId,requestId,deliveryKey,fingerprint,canonicalRepoId,"
      + "projectId,taskId,taskRevision,runId,sourceHead,sourceTree,base,targetBranch,expectedTargetHead,"
      + "bindingRevision,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)")
      .run('00000000-0000-4000-8000-000000000056','beta-request','beta-delivery','6'.repeat(64),
        await resolveCanonicalRepoId(x.root),x.root,taskId,1,runId,sourceHead,sourceTree,x.base,'main',x.base,1,stamp,stamp)
    x.close(x.core)
    const p=await x.siblingDocs()
    assert.equal(await x.barrier(),'')
    assert.deepEqual(await p.sibling.recoverPendingPublications(),[])
    await assert.rejects(p.sibling.request('task.accept',p.input),/needs_manual_verification/)
    assert.equal(p.sibling.store.task(taskId).status,'review')
    assert.equal(await git(p.project,'rev-parse','HEAD'),x.base)
    assert.deepEqual(p.db.prepare('SELECT * FROM publish_requests').all(),[])
    assert.deepEqual(p.db.prepare('SELECT * FROM publish_operations').all(),[])
    x.close(p.sibling)
    await assert.rejects(verifyLegacyLibraries(x.root,{libraries:[path.join(p.project,'.ao')],
      cleanWorktrees:[x.root,x.source,p.work]}),/旧调度痕迹/)
    await assert.rejects(verifyLegacyLibraries(x.root,{libraries:[path.join(x.root,'.ao'),path.join(p.project,'.ao')],
      cleanWorktrees:[x.source,p.work]}),/待恢复发布/)
  })

test('GA-01 B03: an empty fork cannot register acceptance without the repository credential',
  {timeout:budget},async t=>{
    const x=await fixture(t)
    const origin='already-accepted-origin'
    const common=await resolveCanonicalRepoId(x.root)
    const receipt=path.join(common,'ao-verification.json')
    await unlink(path.join(x.source,'delivery.txt'))
    x.db.prepare("INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES(?,?,?,?,?,'[]','done',?)")
      .run(origin,'accepted origin','fixture','fixture','codex',stamp)
    x.db.prepare('UPDATE tasks SET sourceTaskId=? WHERE id=?').run(origin,taskId)
    x.db.prepare("INSERT INTO transitions(id,requestId,fingerprint,mode,sourceTaskId,sourceRunId,sourceRevision,"
      +"profileId,note,status,targetTaskId,git,packageData,handoffText,createdAt,updatedAt) "
      +"VALUES('fork-id','fork-request','fork-fingerprint','fork',?,?,1,'codex','','done',?,?,'{}','',?,?)")
      .run(origin,runId,taskId,JSON.stringify({commit:x.base}),stamp,stamp)
    const {revision}=await x.core.request('task.review',{id:taskId})
    const request={...x.params,revision}
    await rename(receipt,receipt+'.saved')
    await assert.rejects(x.core.request('task.accept',request),/needs_manual_verification/)
    assert.equal(x.accepted(x.core).length,0)
    assert.equal(x.core.store.latest(taskId).commitHash,null)
    assert.deepEqual(x.db.prepare('SELECT * FROM publish_operations').all(),[])
    await rename(receipt+'.saved',receipt)
    assert.equal((await x.core.request('task.accept',request)).changed,false)
    assert.equal(x.accepted(x.core)[0].data.emptyFork,true)
    assert.deepEqual(x.db.prepare('SELECT * FROM publish_operations').all(),[])
  })

test('GA-01 B02: explicit migration, stopped writers, WAL, offline archive, replacement and receipt integrity',
  {timeout:budget*2},async t=>{
    const x=await fixture(t,'worker',true)
    const local=path.join(x.root,'.ao'), archive=path.join(path.dirname(x.root),'archive')
    const archiveDb=path.join(archive,'state.sqlite')
    await mkdir(archive)
    const old=new DatabaseSync(archiveDb)
    const plan={libraries:[local,archive],cleanWorktrees:[x.source]}
    try {
      old.exec('PRAGMA journal_mode=WAL; CREATE TABLE runs (id TEXT,status TEXT,cwd TEXT); CREATE TABLE events(seq INTEGER)')
      x.close(x.core)
      await assert.rejects(verifyLegacyLibraries(x.root,plan),/WAL/)
    } finally {old.close()}
    const owner=spawn(process.execPath,['--disable-warning=ExperimentalWarning','-e',[
      'const db=new (require("node:sqlite").DatabaseSync)(process.argv[1])',
      'db.exec("BEGIN EXCLUSIVE")',
      'console.log("locked")',
      'process.stdin.resume()',
    ].join('\n'),path.join(archive,'dispatcher.sqlite')],{stdio:['pipe','pipe','pipe'],windowsHide:true})
    const exited=new Promise<number|null>(resolve=>owner.once('close',resolve))
    try {
      await new Promise<void>((resolve,reject)=>{
        owner.stdout.once('data',data=>String(data).includes('locked')?resolve():reject(Error('no dispatcher lock marker')))
        owner.once('error',reject)
        owner.once('exit',code=>reject(Error('old dispatcher exit '+code)))
      })
      await assert.rejects(verifyLegacyLibraries(x.root,plan),/已有调度实例/)
    } finally {owner.stdin.end();await exited}
    const prior=await verifyLegacyLibraries(x.root,plan)
    assert.equal(prior.state,'needs_manual_verification')
    assert.ok('binding' in prior)
    const authorization={...prior.binding,basis:'已停止旧版调度，已核对全部原库、归档库和工作树'}
    await assert.rejects(verifyLegacyLibraries(x.root,{...plan,authorization:{...authorization,newRef:'0'.repeat(40)}}),/快照不匹配/)
    const verified=await verifyLegacyLibraries(x.root,{...plan,authorization})
    assert.equal(verified.kind,'migrated')
    const status=await publicationStatus(x.root)
    assert.equal(status.state,'migrated')
    const common=await resolveCanonicalRepoId(x.root),receipt=path.join(common,'ao-verification.json')
    const firstReceipt=await readFile(receipt)
    const next=await verifyLegacyLibraries(x.root,plan)
    assert.ok('binding' in next)
    const reverified=await verifyLegacyLibraries(x.root,{...plan,authorization:{...next.binding,basis:authorization.basis}})
    assert.equal(reverified.generation,2)
    const core=x.open().core
    const reject=()=>assert.rejects(core.request('task.accept',x.params),/needs_manual_verification/)
    await rename(archive,archive+'.offline')
    await reject()
    await rename(archive+'.offline',archive)
    await rename(archiveDb,archiveDb+'.original')
    await reject()
    await writeFile(archiveDb,'corrupt or replaced')
    await reject()
    await unlink(archiveDb)
    await rename(archiveDb+'.original',archiveDb)
    const originalArchive=await readFile(archiveDb)
    await writeFile(archiveDb,'corrupt in place')
    await reject()
    await writeFile(archiveDb,originalArchive)
    const live=projectLease(archive)
    try {await reject()} finally {live.close()}
    const original=await readFile(receipt)
    await writeFile(receipt,firstReceipt)
    await reject()
    await writeFile(receipt,'{}')
    await reject()
    await writeFile(receipt,original)
    await rename(receipt,receipt+'.original')
    await reject()
    await writeFile(receipt,original)
    await reject()
    const other=path.join(path.dirname(x.root),'unrelated')
    await initializePublication(other)
    await writeFile(receipt,await readFile(path.join(other,'.git','ao-verification.json')))
    await reject()
    await unlink(receipt)
    await rename(receipt+'.original',receipt)
    assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM publish_operations').get()?.n,0)
    assert.equal(await x.reflog(),0)
    assert.equal((await core.request('task.accept',x.params)).task.status,'done')
    assert.equal(await x.reflog(),1)
  })

test('GA-01: a missing registered worktree and a supervisor with an unknown credential both refuse acceptance',
  {timeout:budget},async t=>{
    const x=await fixture(t)
    x.db.prepare("UPDATE tasks SET kind='supervisor' WHERE id=?").run(taskId)
    const common=await resolveCanonicalRepoId(x.root)
    const receipt=path.join(common,'ao-verification.json')
    await rename(receipt,receipt+'.saved')
    await assert.rejects(x.core.request('task.accept',x.params),/needs_manual_verification/)
    await rename(receipt+'.saved',receipt)
    const orphan=path.join(path.dirname(x.root),'orphan')
    await git(x.root,'worktree','add','-qb','orphan',orphan,x.base)
    await rename(orphan,orphan+'.offline')
    await assert.rejects(x.core.request('task.accept',x.params),/needs_manual_verification/)
    assert.equal(x.core.store.task(taskId).status,'review')
    assert.deepEqual(x.db.prepare('SELECT * FROM publish_operations').all(),[])
    assert.equal(await x.reflog(),0)
  })

test('GA-01 R1: a reconnected legacy worktree is refused while new managed checkouts can publish',
  {timeout:budget*2},async t=>{
    const x=await fixture(t,'worker',true)
    const area=path.dirname(x.root), offline=path.join(area,'offline-state')
    // The legacy checkout and its library were offline when the available worktrees were inventoried.
    await mkdir(offline)
    const old=new DatabaseSync(path.join(offline,'state.sqlite'))
    try {old.exec('CREATE TABLE runs(id TEXT,status TEXT,cwd TEXT); CREATE TABLE events(seq INTEGER)')}
    finally {old.close()}
    x.close(x.core)
    const plan={libraries:[path.join(x.root,'.ao')],cleanWorktrees:[x.source]}
    const inspection=await verifyLegacyLibraries(x.root,plan)
    assert.ok('binding' in inspection)
    await verifyLegacyLibraries(x.root,{...plan,authorization:{...inspection.binding,basis:'核对了当前库和工作树'}})

    const core=x.open().core
    const fresh=await checkoutAsync(x.root,'A-fresh-worker')
    const reconnected=path.join(area,'reconnected')
    await git(x.root,'worktree','add','-qb','reconnected',reconnected,x.base)
    await rename(offline,path.join(reconnected,'.ao'))
    await assert.rejects(core.request('task.accept',x.params),/needs_manual_verification.*工作树不在仓库核验清单内/)
    assert.equal((await publicationStatus(x.root)).phase,'needs_manual_verification')
    await rename(path.join(reconnected,'.ao'),offline)
    await git(x.root,'worktree','remove',reconnected)

    // A valid marker must also reject an old library introduced at the marked path.
    await rename(offline,path.join(fresh.cwd,'.ao'))
    await assert.rejects(core.request('task.accept',x.params),/needs_manual_verification.*未核验的 AO 库/)
    await rename(path.join(fresh.cwd,'.ao'),offline)
    for(const table of ['publish_requests','publish_operations'])
      assert.deepEqual(core.store.db.prepare('SELECT * FROM '+table).all(),[])
    assert.equal(await x.barrier(),'')
    assert.equal((await publicationStatus(x.root)).state,'migrated')
    assert.equal((await core.request('task.accept',x.params)).task.status,'done')
  })

test('GA-01 R2: an in-place legacy SQLite restore invalidates a managed store birth marker',
  {timeout:budget},async t=>{
    const x=await fixture(t)
    const fresh=await checkoutAsync(x.root,'A-fresh-worker')
    const state=path.join(fresh.cwd,'.ao'), file=path.join(state,'state.sqlite')
    const marker=path.join(state,'ga-state-origin.json')
    new Store(fresh.cwd).db.close()
    assert.equal((await publicationStatus(x.root)).state,'new')
    const origin=await readFile(marker,'utf8')
    const fileIdentity=async()=>{
      const {dev,ino,birthtimeNs}=await stat(file,{bigint:true})
      return {dev,ino,birthtimeNs}
    }
    const before=await fileIdentity()
    const backup=path.join(path.dirname(x.root),'legacy.sqlite')
    const old=new DatabaseSync(backup)
    try {old.exec('CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL);'
      +'CREATE TABLE runs(id TEXT,status TEXT,cwd TEXT); CREATE TABLE events(seq INTEGER)')}
    finally {old.close()}

    // Truncate and rewrite the existing file while keeping the marker and filesystem identity.
    await writeFile(file,await readFile(backup))
    assert.deepEqual(await fileIdentity(),before)
    assert.equal(await readFile(marker,'utf8'),origin)
    assert.equal((await publicationStatus(x.root)).phase,'needs_manual_verification')
    await assert.rejects(x.core.request('task.accept',x.params),/needs_manual_verification.*未核验的 AO 库/)
    for(const table of ['publish_requests','publish_operations'])
      assert.deepEqual(x.db.prepare('SELECT * FROM '+table).all(),[])
    assert.equal(await x.barrier(),'')
    assert.equal(await x.reflog(),0)
  })

test('GA-01 R3: an uncheckpointed legacy restore invalidates a managed store birth marker',
  {timeout:budget},async t=>{
    const x=await fixture(t)
    const fresh=await checkoutAsync(x.root,'A-fresh-worker')
    const state=path.join(fresh.cwd,'.ao'), file=path.join(state,'state.sqlite')
    const marker=path.join(state,'ga-state-origin.json')
    const worker=new Store(fresh.cwd).db
    try {
      worker.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
      const before=await readFile(file)
      const origin=await readFile(marker,'utf8')
      const fileIdentity=async()=>{
        const {dev,ino,birthtimeNs}=await stat(file,{bigint:true})
        return {dev,ino,birthtimeNs}
      }
      const identity=await fileIdentity()
      worker.prepare('INSERT INTO config VALUES (?,?)').run('ga-wal-fixture','1')
      assert.ok((await stat(file+'-wal')).size>32)
      assert.equal((await publicationStatus(x.root)).state,'new')

      // Commit the old config into WAL while leaving the birth ID in the main file.
      const backup=path.join(path.dirname(x.root),'legacy-wal.sqlite')
      const old=new DatabaseSync(backup)
      try {old.exec("CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO config VALUES('legacy','1')")}
      finally {old.close()}
      worker.prepare('ATTACH DATABASE ? AS legacy').run(backup)
      worker.exec('BEGIN IMMEDIATE; DELETE FROM config; INSERT INTO config SELECT * FROM legacy.config; COMMIT; DETACH legacy')
      assert.equal(worker.prepare("SELECT value FROM config WHERE key='publication.storeInstance'").get(),undefined)
      assert.deepEqual(await readFile(file),before)
      assert.deepEqual(await fileIdentity(),identity)
      assert.equal(await readFile(marker,'utf8'),origin)
      const wal=await readFile(file+'-wal')
      const shm=await readFile(file+'-shm')
      assert.equal((await publicationStatus(x.root)).phase,'needs_manual_verification')
      await assert.rejects(x.core.request('task.accept',x.params),/needs_manual_verification.*未核验的 AO 库/)
      for(const table of ['publish_requests','publish_operations'])
        assert.deepEqual(x.db.prepare('SELECT * FROM '+table).all(),[])
      assert.equal(await x.barrier(),'')
      assert.equal(await git(x.root,'rev-parse','refs/heads/main'),x.base)
      assert.equal(await x.reflog(),0)
      assert.deepEqual(await readFile(file),before)
      assert.deepEqual(await readFile(file+'-wal'),wal)
      assert.deepEqual(await readFile(file+'-shm'),shm)

      // A normal committed WAL in the active Store must still admit a publication.
      worker.exec("BEGIN IMMEDIATE; DELETE FROM config WHERE key='legacy'")
      worker.prepare('INSERT INTO config VALUES (?,?)').run('publication.storeInstance',JSON.stringify(JSON.parse(origin).instance))
      worker.exec('COMMIT')
      assert.equal(x.db.prepare('PRAGMA journal_mode').get()?.journal_mode,'wal')
      x.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
      const currentFile=path.join(x.root,'.ao','state.sqlite')
      const currentBefore=await readFile(currentFile)
      x.db.prepare('INSERT INTO config VALUES (?,?)').run('ga-wal-fixture','1')
      assert.ok((await stat(currentFile+'-wal')).size>32)
      assert.deepEqual(await readFile(currentFile),currentBefore)
      assert.equal((await x.core.request('task.accept',x.params)).task.status,'done')
      assert.equal(await x.reflog(),1)
    } finally {worker.close()}
  })

test('GA-01 offline recovery validates all WAL frames before touching either source',{timeout:budget},async t=>{
  const x=await fixture(t,'worker',true)
  const local=path.join(x.root,'.ao'),archive=path.join(path.dirname(x.root),'wal-archive')
  const original=path.join(local,'state.sqlite')
  await mkdir(archive)
  x.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  const database=await readFile(original)
  x.db.prepare('INSERT INTO config VALUES (?,?)').run('ga-offline-wal','1')
  const wal=await readFile(original+'-wal')
  assert.ok(wal.length>32)
  const corrupt=Buffer.from(wal)
  // Preserve the header, salts and frame count but break the last frame's checksum.
  corrupt[corrupt.length-1]^=1
  x.close(x.core)
  const recover=(...args:string[])=>exec(process.execPath,
    ['--disable-warning=ExperimentalWarning',cli,'publication-recover','--project',x.root,...args],
    {cwd:x.root,timeout:budget,windowsHide:true})
  for(const directory of [local,archive]) {
    const file=path.join(directory,'state.sqlite')
    await writeFile(file,database)
    await writeFile(file+'-wal',corrupt)
    await assert.rejects(recover(...(directory===archive?['--state',archive]:[])), error=>{
      assert.match(String((error as {stderr?:string}).stderr),/needs_manual_verification.*WAL/)
      return true
    })
    assert.deepEqual(await readFile(file),database)
    assert.deepEqual(await readFile(file+'-wal'),corrupt)
    await assert.rejects(access(file+'-shm'),{code:'ENOENT'})
  }
  assert.throws(()=>new Store(x.root),/needs_manual_verification.*WAL/)
  assert.deepEqual(await readFile(original),database)
  assert.deepEqual(await readFile(original+'-wal'),corrupt)

  const file=path.join(archive,'state.sqlite')
  await writeFile(file+'-wal',wal)
  const {stdout}=await recover('--state',archive)
  const {checkpoint,evidence}=JSON.parse(stdout)
  assert.equal(checkpoint.busy,0)
  assert.equal((await fileExists(file+'-wal'))?(await stat(file+'-wal')).size:0,0)
  assert.deepEqual(await readFile(path.join(evidence,'state.sqlite')),database)
  assert.deepEqual(await readFile(path.join(evidence,'state.sqlite-wal')),wal)
  const restored=new DatabaseSync(file,{readOnly:true})
  try {assert.equal(restored.prepare("SELECT value FROM config WHERE key='ga-offline-wal'").get()?.value,'1')}
  finally {restored.close()}
})

test('GA-01 offline publication recovery preserves unrelated runs, tasks and approvals',{timeout:budget},async t=>{
  const x=await fixture(t,'worker',true)
  x.db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(taskId)
  x.db.prepare("UPDATE runs SET status='waiting_user' WHERE id=?").run(runId)
  x.db.prepare("INSERT INTO requests(runId,id,data) VALUES(?, 'pending-approval', '{}')").run(runId)
  const readState=(db:DatabaseSync)=>['tasks','runs','requests','events'].map(table=>db.prepare('SELECT * FROM '+table).all())
  const before=readState(x.db)
  x.close(x.core)
  const {stdout}=await exec(process.execPath,['--disable-warning=ExperimentalWarning',cli,
    'publication-recover','--project',x.root],{cwd:x.root,timeout:budget,windowsHide:true})
  assert.deepEqual(JSON.parse(stdout).result,[])
  const reopened=new DatabaseSync(path.join(x.root,'.ao','state.sqlite'),{readOnly:true})
  try {assert.deepEqual(readState(reopened),before)}
  finally {reopened.close()}
})

test('GA-01 offline publication recovery reconciles proven Git facts without a repository credential',{timeout:budget*2},async t=>{
  const x=await fixture(t,'docs')
  x.close(x.core)
  await x.crash('afterCas')
  const target=await git(x.root,'rev-parse','refs/heads/main')
  await unlink(path.join(await resolveCanonicalRepoId(x.root),'ao-verification.json'))
  const {stdout}=await exec(process.execPath,['--disable-warning=ExperimentalWarning',cli,
    'publication-recover','--project',x.root],{cwd:x.root,timeout:budget,windowsHide:true})
  const {result}=JSON.parse(stdout)
  assert.equal(result.length,1)
  assert.equal(result[0].stage,'cleaned')
  assert.equal(result[0].gitProof.newRef,target)
  assert.equal(await git(x.root,'rev-parse','refs/heads/main'),target)
  assert.equal(await x.reflog(),1)
  assert.equal(await x.barrier(),'')
  const db=new DatabaseSync(path.join(x.root,'.ao','state.sqlite'),{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId)?.status,'done')
    assert.equal(db.prepare('SELECT commitHash FROM documentPaths WHERE taskId=? AND path=?')
      .get(taskId,'README.md')?.commitHash,result[0].gitProof.sourceCommit)
  } finally {db.close()}
})

for(const drift of ['revision','new-run'] as const) test('B3 Core: recovering a proven old publication never accepts '+drift,{timeout:budget*2},async t=>{
  const x=await fixture(t)
  const input={...x.params,requestId:'b07-historical-'+drift,operationContract:1}
  x.close(x.core)
  await x.crash('afterCas',input)
  const {core}=x.open(), db=core.store.db
  const query={requestId:input.requestId}
  assert.equal((await core.request('operation.status',query)).state,'interrupted')
  if(drift==='revision')db.prepare('UPDATE tasks SET title=? WHERE id=?').run('new revision',taskId)
  else db.prepare("INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt) "+
    "SELECT 'replacement-run',taskId,attemptId,status,profile,cwd,branch,base,target,startedAt,updatedAt FROM runs WHERE id=?").run(runId)
  const observed=watch(t,core)
  const [operation]=await core.recoverPendingPublications()
  assert.equal(operation.stage,'cleaned')
  assert.equal(core.store.task(taskId).status,'review')
  if(drift==='new-run')assert.equal(core.store.latest(taskId).commitHash,null)
  assert.equal(core.store.run(runId).commitHash,operation.gitProof?.sourceCommit)
  assert.equal(x.accepted(core)[0].data.historicalOnly,true)
  assert.equal(x.accepted(core)[0].message,'已补记历史 Git 发布，未验收当前工单')
  assert.deepEqual(observed.changed,[])
  assert.ok(observed.events.some(event=>event.type==='publish.reconciled_stale_task'))
  const status=await core.request('operation.status',query)
  assert.deepEqual(status,{...query,method:'task.accept',taskId,state:'rejected',historicalOnly:true,
    reason:'已补记历史 Git 发布，未验收当前工单'})
  // The same delivery can be refreshed for a newer task revision without
  // changing the original Git fact. A fresh ID is reserved but never admitted.
  const fresh=drift==='revision'?{
    ...input,requestId:'b07-historical-rereviewed',
    revision:(await core.request('task.review',{id:taskId})).revision,
    summary:'验收当前修订',expectedRevision:core.store.task(taskId).revision,expectedRunId:runId
  }:null
  const mismatch=/操作 ID 或交付版本对应的发布授权不同/
  if(fresh){
    await assert.rejects(core.request('task.accept',fresh),mismatch)
    assert.equal(db.prepare('SELECT operationId FROM publish_requests WHERE requestId=?').get(fresh.requestId)?.operationId,null)
    assert.equal((await core.request('operation.status',{requestId:fresh.requestId})).state,'rejected')
    assert.equal(db.prepare('SELECT count(*) AS n FROM publish_operations').get()?.n,1)
  }
  x.close(core)
  const reopened=x.open().core
  assert.deepEqual(await reopened.request('operation.status',query),status)
  assert.deepEqual(await reopened.request('task.accept',input),
    {replay:true,applied:false,historicalOnly:true,reason:status.reason,...query})
  if(fresh){
    const refused=await reopened.request('operation.status',{requestId:fresh.requestId})
    assert.equal(refused.state,'rejected')
    assert.match(refused.reason,mismatch)
    assert.deepEqual(await reopened.request('task.accept',fresh),
      {replay:true,applied:false,stale:true,requestId:fresh.requestId})
    await assert.rejects(reopened.request('task.accept',{...fresh,summary:'另一个请求的验收依据'}),/ID 已用于不同请求/)
    const db=reopened.store.db
    assert.equal(db.prepare('SELECT operationId FROM publish_requests WHERE requestId=?').get(fresh.requestId)?.operationId,null)
    assert.equal(db.prepare('SELECT count(*) AS n FROM publish_operations').get()?.n,1)
    assert.equal(await git(x.root,'rev-parse','main'),operation.gitProof?.newRef)
  }
  assert.equal(reopened.store.task(taskId).status,'review')
  assert.equal(x.accepted(reopened).length,1)
  assert.equal(await x.reflog(),1)
  assert.equal(await x.refs(),'')
})
}

test('GA-01 explicit empty initialization reserves a new repository and never adopts existing content', {timeout:budget}, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'ga-empty-'))
  t.after(() => rm(area, {recursive:true, force:true, maxRetries:12, retryDelay:100}))
  const options = {allowExistingEmptyDir:true, createInitialCommit:true}
  const root = path.join(area, 'empty')
  await mkdir(root)
  await assert.rejects(initializePublication(root), /已存在/)
  await assert.rejects(initializePublication(root, {createInitialCommit:true}), /已存在/)
  assert.deepEqual(await readdir(root), [])
  const receipt = await initializePublication(root, options)
  assert.equal(receipt.kind, 'new')
  assert.equal((await publicationStatus(root)).state, 'new')
  assert.equal(await git(root,'branch','--show-current'),'main')
  assert.equal(await git(root,'log','--format=%s'),'chore: initial baseline')
  assert.equal(await git(root,'ls-tree','--name-only','HEAD'),'')
  await assert.rejects(initializePublication(root, options), /已存在/)
  for (const name of ['.git','.ao','.hidden','ordinary']) {
    const target = path.join(area, 'with-' + name)
    await mkdir(target)
    if (name === '.git' || name === '.ao') await mkdir(path.join(target, name))
    else await writeFile(path.join(target, name), 'unchanged')
    await assert.rejects(initializePublication(target, options), /已存在/)
    assert.deepEqual(await readdir(target), [name])
  }
  const nested = path.join(root, 'sub')
  await mkdir(nested)
  await assert.rejects(initializePublication(nested, options), /仓库内/)
  await assert.rejects(initializePublication(path.join(nested, 'new')), /仓库内/)
  assert.deepEqual(await readdir(nested), [])
  const target = path.join(area, 'target'), alias = path.join(area, 'alias')
  await mkdir(target)
  await symlink(target, alias, process.platform==='win32'?'junction':'dir')
  await assert.rejects(initializePublication(alias, options), /已存在/)
  assert.deepEqual(await readdir(target), [])
  await git(target, 'init','-qb','main','--template=')
  const unknown = await publicationStatus(target)
  assert.equal(unknown.phase, 'needs_manual_verification')
  assert.match(unknown.guidance!, /工作树 1 .*状态库 0 .*停止.*ao publication-verify/)
  assert.ok(!unknown.guidance!.includes(area))
  assert.equal(await fileExists(path.join(target,'.git','ao-verification.json')),false)
})
