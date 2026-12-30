import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFile, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import fs, { mkdirSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import type { Controls } from '../src/contracts.ts'
import { git } from '../src/git.ts'
import { Store } from '../src/store.ts'
import { call } from '../src/transport.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const registry = new URL('../src/registry.ts', import.meta.url).href
const A = 'native-codex-chat-a'
const B = 'native-codex-chat-b'
const native = (id: string, credential?: string) => ({CODEX_THREAD_ID:id, AO_SUPERVISOR_CREDENTIAL:credential})
const bearer = (credential: string) => ({AO_SUPERVISOR_CREDENTIAL:credential})
const denied = /项目总控授权无效或已过期/
const task = (title: string, prompt = 'Project work') => ({title, prompt, acceptance:'Fixture result'})

async function localCore(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(),'ao-authorization-barrier-'))
  let core: Core | undefined
  t.after(async ()=>{
    core?.store.db.close()
    await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100})
  })
  git(root,['init','-b','main'])
  const plugins = new Registry()
  const current = core = new Core(root,plugins)
  const bind = async (threadId: string) => {
    const {bindingRevision:expectedBindingRevision} = await current.request('supervisor.state')
    return current.request('project.bind',{threadId,harness:'codex',expectedBindingRevision})
  }
  const changes = () => current.store.db.prepare('SELECT total_changes() AS count').get()?.count
  await current.request('policy.save',{strictSupervisorBinding:true})
  await bind(A)
  return {root,plugins,core:current,bind,changes}
}

async function seedRun(core: Core, profile = core.profile('codex'), status = 'failed') {
  const taskRow = await core.request('task.create',{...task('Authorization fixture'),profileId:profile.id})
  const at = new Date().toISOString(), db = core.store.db
  db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt',taskRow.id,at)
  db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('run',taskRow.id,'attempt',status,JSON.stringify(profile),'session-fixture',core.store.root,at,at)
  core.store.markTask(taskRow.id,status==='succeeded'?'review':status)
  return {runId:'run',taskId:taskRow.id}
}

function preparationBarrier() {
  const entered = Promise.withResolvers<void>(), released = Promise.withResolvers<void>()
  return {entered:entered.promise,release:()=>released.resolve(),async wait() {entered.resolve(); await released.promise}}
}

for (const action of ['desktop-import','native-web']) test('DSH 历史操作在准备期间换绑 · '+action,
  {timeout:15000,skip:action==='native-web' && process.platform!=='win32'}, async t => {
    const {root,core,bind,changes} = await localCore(t)
    const home = path.join(root,'dsh-home'), bin = path.join(root,'DeepSeek Harness.exe')
    const {runId} = await seedRun(core,{...core.profile('dsh'),home,bin},'succeeded')
    const key = root.replace(/[\\/:]+/g,'-').replace(/[^A-Za-z0-9._-]/g,
      ch=>'~'+ch.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')).replace(/^-+/,'')
    const directory = path.join(home,'sessions','--'+key.slice(0,251)+'--','session-fixture')
    mkdirSync(directory,{recursive:true})
    mkdirSync(path.join(root,'resources'))
    await writeFile(bin,'')
    await writeFile(path.join(root,'resources','app.asar'),'')
    await writeFile(path.join(directory,'session.v4.jsonl.zstd'),zstdCompressSync([
      {type:'session',version:4,id:'session-fixture',cwd:root,createdAt:5},
      {type:'user/message',time:6,data:{source:{kind:'user'},content:[{type:'text',text:'History fixture'}]}}
    ].map(row=>JSON.stringify(row)).join('\n')+'\n'))

    const barrier = preparationBarrier()
    let imports = 0, launches = 0
    const ioReached = Error('Reached the fixture side effect')
    const open = fsPromises.open, spawnProcess = childProcess.spawn
    const mkdtempSync = fs.mkdtempSync, mkdtempAsync = fsPromises.mkdtemp, connect = net.createConnection
    if(action==='desktop-import') t.mock.method(fsPromises,'open',async (file,...args)=>{
      if(file===path.join(directory,'session.v4.jsonl.zstd')) await barrier.wait()
      return open(file,...args)
    })
    else t.mock.method(net,'createConnection',(name,...args)=>{
      if(typeof name!=='string' || !name.includes('orchestrator-dsh-')) return connect(name,...args)
      const socket = Object.assign(new EventEmitter(),{setTimeout(){},destroy(){}})
      void barrier.wait().then(()=>socket.emit('error',Object.assign(Error('Fixture lease is free'),{code:'ENOENT'})))
      return socket
    })
    t.mock.method(fs,'mkdtempSync',(prefix,...args)=>{
      if (String(prefix).endsWith('DSH-import-')) { imports++; throw ioReached }
      return mkdtempSync(prefix,...args)
    })
    t.mock.method(fsPromises,'mkdtemp',async (prefix,...args)=>{
      if (String(prefix).endsWith('DSH-import-')) { imports++; throw ioReached }
      return mkdtempAsync(prefix,...args)
    })
    t.mock.method(childProcess,'spawn',(file,...args)=>{
      if(file===bin) { launches++; throw ioReached }
      return spawnProcess(file,...args)
    })
    syncBuiltinESMExports()
    t.after(()=>{t.mock.restoreAll(); syncBuiltinESMExports()})

    const args = {id:runId,action}
    const result = core.request('run.historyAction',args,{codexThreadId:A})
    void result.catch(()=>{})
    await Promise.race([barrier.entered,result.then(()=>{throw Error('Expected asynchronous preparation')})])
    let before: unknown
    try { await bind(B); before = changes() }
    finally { barrier.release() }
    await assert.rejects(result,denied)
    assert.deepEqual([imports,launches,changes()],[0,0,before])

    // The current authorization reaches the same I/O boundary, with the actual write/spawn replaced.
    await assert.rejects(core.request('run.historyAction',args,{codexThreadId:B}),ioReached)
    assert.deepEqual([imports,launches],action==='desktop-import'?[1,0]:[0,1])
  })

for (const method of ['run.answer','task.steer']) for (const phase of ['prepare','ack']) {
  test('Worker RPC '+method+' · '+(phase==='prepare'?'发送前换绑':'发送后回执前换绑'), {timeout:15000}, async t => {
    const {core,bind,changes} = await localCore(t)
    const {runId,taskId} = await seedRun(core,undefined,'waiting_user')
    const isAnswer = method==='run.answer'
    const beforeSend = phase==='prepare'
    const barrier = preparationBarrier()
    const sent: string[] = []
    const deliver = async (value: string, authorize?: () => void) => {
      if(beforeSend) await barrier.wait()
      authorize?.()
      sent.push(value)
      if(!beforeSend) await barrier.wait()
    }
    const controls: Controls = {send:deliver,answer:(_id,value,authorize)=>deliver(value,authorize)}
    core.live.set(runId,{taskId,runId,controls,controller:new AbortController(),stopping:false,
      answering:new Set(),supervisorLifecycleId:null,managedSupervisor:false})
    core.store.db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)').run(runId,'question','{}')
    const beforeRequest = changes()
    const result = core.request(method,
      isAnswer?{id:runId,value:phase,requestId:'question'}:{id:taskId,text:phase},{codexThreadId:A})
    await Promise.race([barrier.entered,result.then(()=>{throw Error('Expected the delivery barrier')})])
    const expectedSent = beforeSend ? [] : [phase]
    let afterBind: unknown
    try {
      assert.deepEqual(sent,expectedSent)
      assert.equal(changes(),beforeRequest)
      assert.equal((await bind(B)).threadId,B)
      afterBind = changes()
    } finally { barrier.release() }

    if(beforeSend) {
      await assert.rejects(result,denied)
      assert.equal(changes(),afterBind)
    } else {
      assert.deepEqual(await result,isAnswer?{answered:true}:{queued:true})
    }
    assert.deepEqual(sent,expectedSent)
    const events = core.store.events(0,taskId).filter(e=>e.type==='user.steer' || e.type==='user.answered')
    assert.deepEqual(events.map(e=>[e.runId,e.type]),beforeSend?[]:[[runId,isAnswer?'user.answered':'user.steer']])
    const answered = isAnswer && !beforeSend
    const pending = core.store.db.prepare('SELECT 1 FROM requests WHERE runId=? AND id=?').get(runId,'question')
    assert.equal(!!pending,!answered)
    assert.equal(core.store.run(runId).status,answered?'running':'waiting_user')
  })
}

for (const method of ['plugins.refresh','run.followNative','run.sync']) test('加载适配器期间换绑 · '+method,
  {timeout:15000}, async t => {
    const {core,plugins,bind,changes} = await localCore(t)
    const {taskId,runId} = await seedRun(core)
    core.store.set('enabled',{codex:true,dsh:false,opencodex:false})
    const barrier = preparationBarrier()
    let calls = 0
    t.mock.method(plugins,'load',async () => {
      await barrier.wait()
      return {
        async probe() { calls++; return {available:true,capabilities:[]} },
        async readCompletedNativeTurn() { calls++; return {turnId:'turn',text:'Native result'} }
      }
    })
    const result = core.request(method,{id:runId,expectedRevision:core.store.task(taskId).revision},{codexThreadId:A})
    void result.catch(()=>{})
    await Promise.race([barrier.entered,result.then(()=>{throw Error('Expected adapter loading')})])
    let before: unknown
    try { await bind(B); before = changes() } finally { barrier.release() }
    await assert.rejects(result,denied)
    assert.deepEqual([calls,changes(),plugins.health.size],[0,before,0])
  })

test('读取原生回合后换绑，run.sync 不写入交付或回执',{timeout:15000},async t => {
  const {core,plugins,bind,changes} = await localCore(t)
  const {runId} = await seedRun(core)
  const barrier = preparationBarrier()
  t.mock.method(plugins,'load',async () => ({async readCompletedNativeTurn() {
    await barrier.wait()
    return {turnId:'turn',text:'Native result'}
  }}))
  const result = core.request('run.sync',{id:runId},{codexThreadId:A})
  void result.catch(()=>{})
  await Promise.race([barrier.entered,result.then(()=>{throw Error('Expected native result preparation')})])
  let before: unknown
  try { await bind(B); before = changes() } finally { barrier.release() }
  await assert.rejects(result,denied)
  assert.equal(changes(),before)
  assert.equal((await core.request('run.sync',{id:runId},{codexThreadId:B})).resumedFrom,runId)
})

async function until<T>(get: () => Promise<T>, message: string) {
  const deadline = Date.now() + 30_000
  do {
    const value = await get()
    if (value) return value
    await delay(100)
  } while (Date.now() < deadline)
  throw Error(message)
}

async function fixture(t: TestContext) {
  const parent = await mkdtemp(path.join(tmpdir(),'ao-supervisor-authorization-'))
  const env = {...process.env}
  delete env.CODEX_THREAD_ID
  delete env.AO_SUPERVISOR_CREDENTIAL
  const stopServices: (()=>Promise<void>)[] = []
  t.after(async () => {
    try {
      for (const stop of stopServices.reverse()) await stop()
    } finally {
      await rm(parent,{recursive:true,force:true,maxRetries:20,retryDelay:100})
    }
  })
  const preload = path.join(parent,'fixture-adapter.mjs')
  // The production service and CLI run as separate processes. Only the remote adapter is substituted.
  await writeFile(preload,'import { Registry } from '+JSON.stringify(registry)+'\n'+`
import { readFile } from 'node:fs/promises'
let sequence = 0
Registry.prototype.load = async function(id) {
  return {
    id,
    probe: async () => ({available:true,capabilities:[]}),
    async run(ctx) {
      if (process.env.CODEX_THREAD_ID || process.env.AO_SUPERVISOR_CREDENTIAL)
        throw Error('The adapter inherited the service launcher identity')
      const sessionId = ctx.sessionId ?? 'fixture-native-session-' + (++sequence)
      ctx.emit({type:'session',sessionId,message:'Fixture session'})
      if (ctx.prompt.includes('HOLD-WORKER')) {
        await new Promise((resolve,reject) => {
          ctx.bind({send:async text=>{if(text==='COMPLETE')resolve()}})
          ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason),{once:true})
        })
      }
      if (ctx.prompt.includes('REPORT-FIXTURE-RESULT')) {
        const text = await readFile(new URL('./fixture-result.txt',import.meta.url),'utf8')
        ctx.emit({type:'activity',message:text,data:{phase:'fixture'}})
        ctx.emit({type:'diagnostic',message:text,data:{detail:text,bridge:{message:text}}})
        return {text,sessionId}
      }
      return {text:'Fixture completed',sessionId}
    }
  }
}
`)
  function project(name: string, legacyBinding?: string) {
    const root = path.join(parent,name)
    mkdirSync(root)
    git(root,['init','-b','main'])
    git(root,['config','user.name','AO Fixture'])
    git(root,['config','user.email','fixture@localhost'])
    const tree = git(root,['write-tree'])
    const initial = git(root,['commit-tree',tree,'-m','fixture baseline'])
    git(root,['update-ref','refs/heads/main',initial])
    const store = new Store(root)
    try {
      store.set('plugins',{codex:true,dsh:false,opencodex:false})
      if (legacyBinding) store.set('supervisor',legacyBinding)
    } finally {store.db.close()}

    const logs: string[] = []
    let active: {stop():Promise<void>} | undefined
    async function start() {
      assert.equal(active,undefined)
      const child = spawn(process.execPath,['--disable-warning=ExperimentalWarning','--import',pathToFileURL(preload).href,
        cli,'server','--project',root],{env:{...env,...native('launcher-native-session','launcher-credential')},
        cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']})
      const closed = once(child,'close')
      void closed.catch(()=>{})
      for (const stream of [child.stdout,child.stderr])
        stream.on('data',chunk=>logs.push(String(chunk)))
      const stop = async () => {
        if (child.exitCode===null && child.signalCode===null) {
          await call(root,'shutdown',{mode:'stop'},3000).catch(()=>{})
          const forceClose = setTimeout(()=>child.kill(),6000)
          try {await closed} finally {clearTimeout(forceClose)}
        }
        active = undefined
      }
      active = {stop}
      stopServices.push(stop)
      const ping = await until(async () => {
        if (child.exitCode!==null) throw Error('Fixture service exited: '+logs.join(''))
        return call(root,'ping',{},500).catch(()=>null)
      },'Fixture service did not start')
      assert.equal(ping.pid,child.pid)
      return ping.pid
    }
    const command = (context: NodeJS.ProcessEnv, ...args: string[]) =>
      exec(process.execPath,['--disable-warning=ExperimentalWarning',cli,...args,'--project',root],
        {env:{...env,...context},cwd:root,windowsHide:true,timeout:30000})
    const json = async (context: NodeJS.ProcessEnv, ...args: string[]) => JSON.parse((await command(context,...args)).stdout)
    const rpc = (method: string, params: any = {}, context: NodeJS.ProcessEnv = {}) =>
      json(context,'rpc',method,'--json',JSON.stringify(params))
    const status = () => json({},'status')
    const bind = (id: string, harness = 'codex') => json({},'bind',id,'--harness',harness)
    const create = (title: string, context: NodeJS.ProcessEnv = {}, prompt = 'Project work') =>
      json(context,'create','--title',title,'--prompt',prompt,'--accept','Fixture result')
    const dispatch = (id: string, context: NodeJS.ProcessEnv = {}) => json(context,'dispatch',id)
    const issue = async (rev: number) => {
      const issued = await rpc('supervisor.credential',{expectedBindingRevision:rev})
      assert.equal(issued.bindingRevision,rev)
      assert.match(issued.credential,/^ao_sup_[0-9a-f]{64}$/)
      return issued.credential as string
    }
    const database = path.join(root,'.ao','state.sqlite')
    const rows = () => {
      const db = new DatabaseSync(database,{readOnly:true})
      try {
        return ['tasks','runs','attempts','operations','events','config','sqlite_master'].map(table=>
          db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all())
      } finally {db.close()}
    }
    const running = (id: string) => until(async () => {
      const run = (await status()).runs.find((r: any)=>r.taskId===id && r.live && r.sessionId)
      return run?.status==='running' && run
    },'Worker did not enter the adapter')
    return {start,stop:()=>active?.stop(),command,json,rpc,status,bind,create,dispatch,issue,rows,running,logs,database}
  }
  return {project,writeResult:(text:string)=>writeFile(path.join(parent,'fixture-result.txt'),text)}
}

test('真实 CLI 的外部绑定授权隔离项目和代次，换绑不取消在途 Worker', {timeout:180_000}, async t => {
  const {project} = await fixture(t)
  const main = project('main')
  const firstPid = await main.start()
  await main.rpc('policy.save',{strictSupervisorBinding:true})
  assert.ok((await main.create('Manual CLI with no binding')).id)
  assert.equal((await main.status()).project.supervisor,null)

  const boundA = await main.bind(A)
  assert.equal(boundA.threadId,A)
  const oldA = await main.issue(boundA.bindingRevision)
  await assert.rejects(main.create('Invalid explicit credential cannot fall back to the Codex ID',native(A,'invalid')),denied)
  await assert.rejects(main.rpc('supervisor.credential',{expectedBindingRevision:boundA.bindingRevision},native(A)),
    /请从人工终端签发/)
  const worker = await main.create('A dispatched Worker',native(A),'HOLD-WORKER')
  await main.dispatch(worker.id,native(A))
  const liveA = await main.running(worker.id)
  await main.rpc('task.create',task('A uses first credential'),native(A,oldA))

  const boundB = await main.bind(B)
  assert.ok(boundB.bindingRevision>boundA.bindingRevision)
  const child = await main.create('B is authorized',native(B))
  const idle = await main.create('Manual terminal while bound to B')
  // Seed an accepted child while the parent still records the last observed review state.
  const fixtureDb = new DatabaseSync(main.database)
  try {
    fixtureDb.prepare("UPDATE tasks SET status='done' WHERE id=?").run(child.id)
    fixtureDb.prepare("UPDATE tasks SET status='review',workflow=? WHERE id=?")
      .run(JSON.stringify([{id:'review-step',moduleId:'review',status:'review',childTaskId:child.id}]),idle.id)
  } finally {fixtureDb.close()}
  const unchanged = main.rows()
  const staleA = native(A,oldA)
  const view = await main.rpc('workflow.view',{id:idle.id},staleA)
  assert.equal(view.steps[0].status,'accepted')
  assert.equal(view.canAccept,true)
  assert.deepEqual(main.rows(),unchanged)
  assert.equal((await main.rpc('task.details',{id:idle.id},staleA)).workflow[0].status,'review')
  assert.equal((await main.rpc('snapshot',{},staleA)).project.supervisor.threadId,B)
  await main.rpc('events.wait',{taskId:idle.id,timeoutMs:0},staleA)
  assert.deepEqual((await main.rpc('advisor.state',{},staleA)).pending,[])
  await assert.rejects(main.rpc('assurance.state',{id:worker.id},staleA),denied)
  await main.rpc('task.handoffPreview',{id:worker.id,fromRunId:liveA.id},staleA)
  await assert.rejects(main.rpc('task.review',{id:worker.id},staleA),denied)
  await assert.rejects(main.rpc('quality.preflight',{id:worker.id},staleA),denied)
  assert.deepEqual(main.rows(),unchanged)
  await assert.rejects(main.create('Rejected A',native(A)),denied)
  await assert.rejects(main.dispatch(idle.id,native(A)),denied)
  await assert.rejects(main.rpc('task.create',task('Rejected A via rpc'),native(A,oldA)),denied)
  await assert.rejects(main.rpc('task.dispatch',{id:idle.id},native(A)),denied)
  await assert.rejects(main.json(native(A),'bind',A),denied)
  assert.deepEqual(main.rows(),unchanged)

  const backToA = await main.bind(A)
  assert.ok(backToA.bindingRevision>boundB.bindingRevision)
  const newA = await main.issue(backToA.bindingRevision)
  const afterABA = main.rows()
  await assert.rejects(main.create('A without renewed credential',native(A)),denied)
  await assert.rejects(main.rpc('task.create',task('A with old credential'),native(A,oldA)),denied)
  await assert.rejects(main.dispatch(idle.id,bearer(oldA)),denied)
  await assert.rejects(main.dispatch(idle.id,native(B,newA)),denied)
  assert.deepEqual(main.rows(),afterABA)
  const authorized = await main.create('A with renewed credential',native(A,newA))
  await main.dispatch(authorized.id,native(A,newA))
  const stillLive = (await main.status()).runs.find((r: any)=>r.id===liveA.id)
  assert.deepEqual([stillLive.id,stillLive.sessionId,stillLive.status,stillLive.live],
    [liveA.id,liveA.sessionId,'running',true])
  await main.json({},'steer',worker.id,'--text','COMPLETE')
  await until(async ()=>(await main.status()).runs.some((r: any)=>r.id===liveA.id && r.status==='succeeded' && !r.live),
    'Original worker did not complete normally')

  await main.stop()
  assert.notEqual(await main.start(),firstPid)
  await main.create('Current authorization survives service restart',native(A,newA))
  await assert.rejects(main.create('Old authorization is still revoked',native(A,oldA)),denied)

  const other = project('other','legacy-external-chat')
  await other.start()
  assert.equal((await other.status()).project.supervisor,'legacy-external-chat')
  assert.ok((await other.create('Manual CLI with legacy binding')).id)
  await other.bind(A)
  await other.bind(B)
  const otherA = await other.bind(A)
  assert.equal(otherA.bindingRevision,backToA.bindingRevision)
  const otherCredential = await other.issue(otherA.bindingRevision)
  const otherBefore = other.rows()
  await assert.rejects(other.create('Credential from another project',native(A,newA)),denied)
  assert.deepEqual(other.rows(),otherBefore)
  await other.create('Explicit credential with no native env',bearer(otherCredential))
  const external = await other.bind('native-dsh-chat','dsh')
  const dshCredential = await other.issue(external.bindingRevision)
  await other.create('Explicit credential for DSH binding',bearer(dshCredential))

  const publicOutput = [
    await main.status(), await main.rpc('supervisor.state',{checkpoint:true}), await main.rpc('events',{limit:2000}),
    (await main.command(native(A,newA),'brief',authorized.id,'--json')).stdout, main.rows()
  ]
  // The CLI must keep diagnostics clean even when a credential is supplied in the wrong field.
  await assert.rejects(main.rpc('task.create',task('Accidentally supplied a credential',newA)),err=>{
    const stderr = (err as {stderr?: string})?.stderr ?? ''
    assert.match(stderr,/总控凭据须通过专用授权通道传入/)
    assert.ok(!stderr.includes(newA),'Credential escaped into CLI stderr')
    return true
  })
  for (const secret of [oldA,newA,otherCredential,dshCredential]) {
    assert.ok(!JSON.stringify(publicOutput).includes(secret),'Credential escaped into public output, events or database')
    for (const io of [main,other]) {
      for (const suffix of ['', '-wal']) {
        const data = await readFile(io.database+suffix).catch((e: NodeJS.ErrnoException)=>{
          if(e.code==='ENOENT' && suffix) return Buffer.alloc(0)
          throw e
        })
        assert.ok(!data.includes(Buffer.from(secret)),'Reusable credential was written to SQLite')
      }
      assert.ok(!io.logs.join('').includes(secret),'Reusable credential was logged by the service')
    }
  }
})

test('真实 CLI 的 OpenCodex 接手需匹配原生线程及当前显式凭据', {timeout:180_000}, async t => {
  const {project} = await fixture(t)
  const io = project('opencodex')
  await io.start()
  const threadId = 'native-opencodex-chat-a'
  const binding = await io.bind(threadId,'opencodex')
  assert.equal(binding.threadId,threadId)
  const credential = await io.issue(binding.bindingRevision)
  const context = native(threadId,credential)
  const worker = await io.create('OpenCodex creates a Worker',context,'HOLD-WORKER')
  await io.dispatch(worker.id,context)
  const live = await io.running(worker.id)

  const idle = await io.create('Manual task for dispatch authorization checks')
  const assertReadOnlyDenial = async (context: NodeJS.ProcessEnv) => {
    const before = io.rows()
    await assert.rejects(io.create('Unauthorized OpenCodex task',context),denied)
    await assert.rejects(io.dispatch(idle.id,context),denied)
    assert.deepEqual(io.rows(),before)
  }
  await assertReadOnlyDenial(native('native-opencodex-chat-b',credential))
  await assertReadOnlyDenial(native(threadId))

  const renewed = await io.issue(binding.bindingRevision)
  await assertReadOnlyDenial(context)
  await io.dispatch(idle.id,native(threadId,renewed))
  await io.json({},'steer',worker.id,'--text','COMPLETE')
  await until(async () => {
    const {runs} = await io.status()
    return runs.some((r: any)=>r.id===live.id && r.status==='succeeded' && !r.live) &&
      runs.some((r: any)=>r.taskId===idle.id && r.status==='succeeded' && !r.live)
  },'OpenCodex-authorized tasks did not complete')
})

test('Worker 结果脱敏后进入文档队列、派生工单和公开查询', {timeout:180_000}, async t => {
  const {project,writeResult} = await fixture(t)
  const main = project('document-trigger')
  await main.start()
  const binding = await main.bind(A)
  const secret = await main.issue(binding.bindingRevision)
  await writeResult('Fixture result AO_SUPERVISOR_CREDENTIAL='+secret)
  await main.rpc('module.save',{id:'docs',enabled:true,trigger:{mode:'custom',events:['task.review']}})
  const worker = await main.create('Worker produces document source',bearer(secret),'REPORT-FIXTURE-RESULT')
  await main.dispatch(worker.id,bearer(secret))

  const snapshot = await until(async () => {
    const value = await main.status()
    return value.tasks.some((item:any)=>item.kind==='docs' && item.sourceTaskId===worker.id) && value
  },'Document task was not delivered')
  const derived = snapshot.tasks.find((item:any)=>item.kind==='docs' && item.sourceTaskId===worker.id)
  const db = new DatabaseSync(main.database,{readOnly:true})
  let payload: any, prompt: string, result: string
  try {
    const job = db.prepare('SELECT taskId,payload FROM moduleJobs WHERE sourceTaskId=?').get(worker.id)
    assert.equal(job?.taskId,derived.id)
    payload = JSON.parse(String(job?.payload))
    prompt = String(db.prepare('SELECT prompt FROM tasks WHERE id=?').get(derived.id)?.prompt)
    result = String(db.prepare('SELECT result FROM runs WHERE taskId=?').get(worker.id)?.result)
  } finally {db.close()}
  const outputs = [JSON.stringify(payload),prompt,result,JSON.stringify(snapshot)]
  for (const output of outputs) {
    assert.ok(!output.includes(secret),'Reusable credential escaped into a result or public snapshot')
    assert.match(output,/AO_SUPERVISOR_CREDENTIAL=\[已隐藏\]/)
  }
  const masked = /AO_SUPERVISOR_CREDENTIAL=(\[已隐藏\])/.exec(result)![1]
  await assert.rejects(main.create('Masked output has no authorization',bearer(masked)),denied)
  const run = snapshot.runs.find((item:any)=>item.taskId===worker.id)
  const preview = await main.rpc('task.handoffPreview',{id:worker.id,fromRunId:run.id})
  assert.ok(!JSON.stringify(preview).includes(secret),'Reusable credential escaped into handoff preview')
  assert.ok(!(await main.command({},'brief',worker.id,'--json')).stdout.includes(secret),'Reusable credential escaped into brief')
  for (const suffix of ['', '-wal']) {
    const bytes = await readFile(main.database+suffix).catch((error:NodeJS.ErrnoException)=>{
      if (suffix && error.code==='ENOENT') return Buffer.alloc(0)
      throw error
    })
    assert.ok(!bytes.includes(Buffer.from(secret)),'Reusable credential was written to SQLite')
  }
  assert.ok(!main.logs.join('').includes(secret),'Reusable credential escaped into service logs')
})

test('真实 supervisor.start 和 supervisor.resume 按 Run 绑定代次生效，同一原生会话续跑需新凭据',
  {timeout:120_000},async t => {
    const {project} = await fixture(t)
    const io = project('managed')
    await io.start()
    await io.json({},'doctor')
    const start = await io.rpc('supervisor.start',{requestId:'fixture-start',profileId:'codex',prompt:'Start supervisor'})
    assert.equal(start.applied,true)
    const first = await until(async ()=>{
      const view = await io.rpc('supervisor.state')
      return view.current?.status==='review' && view.current?.nativeSessionId && view
    },'Managed start did not bind')
    const id = first.current.nativeSessionId
    const firstCredential = await io.issue(first.bindingRevision)
    await assert.rejects(io.create('Implicit managed binding cannot use general CLI writes',native(id)),denied)
    const firstTask = await io.create('Native session from supervisor.start with explicit credential',native(id,firstCredential))
    await io.dispatch(firstTask.id,native(id,firstCredential))
    const resume = await io.rpc('supervisor.resume',{requestId:'fixture-resume',expectedBindingRevision:first.bindingRevision})
    assert.equal(resume.applied,true)
    const second = await until(async ()=>{
      const view = await io.rpc('supervisor.state')
      return view.current?.status==='review' && view.bindingRevision>first.bindingRevision && view
    },'Managed resume did not publish the new binding')
    assert.equal(second.current.nativeSessionId,id)
    assert.notEqual(second.current.runId,first.current.runId)
    await assert.rejects(io.create('Previous managed binding',native(id,firstCredential)),denied)
    await assert.rejects(io.create('Previous implicit managed binding',native(id)),denied)
    const renewed = await io.issue(second.bindingRevision)
    const nextTask = await io.create('Native session from supervisor.resume',native(id,renewed))
    await io.dispatch(nextTask.id,native(id,renewed))
    await until(async ()=>(await io.status()).runs.some((r: any)=>r.taskId===nextTask.id && r.status==='succeeded'),
      'A task from the resumed authorization did not run')
  })
