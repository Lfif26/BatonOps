import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createServer } from 'node:http'
import * as bridge from './bridge.mjs'
import { inspectProjectGit, projectRoot, resolveProjectRoot } from '../src/transport.mjs'
import { statusKey,statusLabel } from './status-map.js'

const desktop = fileURLToPath(new URL('./',import.meta.url))
async function rootFor(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'m34-'))
  t.after(async ()=>{
    await rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
    assert.equal(existsSync(root),false)
  })
  return root
}
async function repo(root,name) {
  const folder = path.join(root,name)
  await mkdir(folder)
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_')))
  execFileSync('git',['-c','core.fsmonitor=false','init','-q','-b','main',folder],{env:{...env,GIT_CONFIG_NOSYSTEM:'1'},windowsHide:true})
  return folder
}

test('read-only Git preflight fails closed and distinguishes non-Git, new, existing and normalized directories',async t=>{
  const root=await rootFor(t)
  const safe=await repo(root,'selected')
  const ordinary=await mkdir(path.join(root,'ordinary')).then(()=>path.join(root,'ordinary'))
  const none=await bridge.projectPreflight(ordinary,root)
  assert.equal(none.status,'non-git')
  assert.equal(none.isGit,false)
  assert.equal(none.canInitEmpty,true)
  assert.deepEqual(await readdir(ordinary),[])
  const nonEmpty=await mkdir(path.join(root,'non-empty')).then(()=>path.join(root,'non-empty'))
  await writeFile(path.join(nonEmpty,'notes.txt'),'keep')
  const busyDir=await bridge.projectPreflight(nonEmpty,root)
  assert.equal(busyDir.status,'non-git')
  assert.equal(busyDir.canInitEmpty,false)
  const fresh=await bridge.projectPreflight(safe,root)
  assert.equal(fresh.isGit,true)
  assert.equal(fresh.hasAo,false)
  assert.equal(fresh.branch,'main')
  assert.deepEqual(await readdir(safe),['.git'])
  await mkdir(path.join(safe,'.ao'))
  await mkdir(path.join(safe,'nested'))
  const nested=await bridge.projectPreflight(path.join(safe,'nested'),safe)
  assert.equal(nested.path,realpathSync(safe))
  assert.equal(nested.path,projectRoot(path.join(safe,'nested')))
  assert.equal(nested.path,await resolveProjectRoot(path.join(safe,'nested')))
  assert.notEqual(bridge.recentProjectId(nested.path),bridge.recentProjectId(nested.path.toUpperCase()))
  assert.equal(nested.sameAsTool,true)
  assert.equal(nested.hasAo,true)
  assert.deepEqual(await readdir(path.join(safe,'.ao')),[])
  await assert.rejects(bridge.projectPreflight('relative',root),/无效/)
  const unsafe=await repo(root,'unsafe')
  await writeFile(path.join(unsafe,'.ao'),'not a directory')
  const failed=await bridge.projectPreflight(unsafe,root)
  assert.equal(failed.status,'unsafe-ao')
  assert.equal(failed.isGit,false)
})

test('五类仓态分别报告读取、派发和发布，预检不改 HEAD、不暂存、不建 .ao',async t=>{
  const root=await rootFor(t)
  const folder=await repo(root,'states')
  const git=(...args)=>execFileSync('git',['-C',folder,'-c','core.fsmonitor=false','-c','commit.gpgSign=false',
    '-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{
    windowsHide:true,encoding:'utf8',env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))})
  const check=async(dir,state,canRead,canDispatch,canPublish)=>{
    const head=path.join(dir,'.git','HEAD')
    const before=existsSync(head)?await readFile(head,'utf8'):null
    const info=await bridge.projectPreflight(dir,root)
    assert.equal(info.repoState,state)
    assert.equal(info.isGit,canRead)
    assert.deepEqual(info.capabilities,{canRead,canDispatch,canPublish})
    assert.equal(existsSync(path.join(dir,'.ao')),false)
    if(before!==null)assert.equal(await readFile(head,'utf8'),before)
  }
  await check(root,'non-git',false,false,false)
  await writeFile(path.join(folder,'notes'),'not tracked')
  await check(folder,'unborn-head',true,false,false)
  git('commit','--allow-empty','-qm','fixture')
  assert.equal(git('ls-files'),'')
  await check(folder,'ready',true,true,true)
  git('checkout','-q','--orphan','fresh')
  await check(folder,'unborn-head',true,false,false)
  git('checkout','-q','--detach','main')
  await check(folder,'detached-head',true,false,false)
  await writeFile(path.join(folder,'.git','HEAD'),'bad ref\n')
  await check(folder,'corrupt-ref',false,false,false)
  const broken=await repo(root,'broken')
  await writeFile(path.join(broken,'.git','refs','heads','main'),'1'.repeat(40)+'\n')
  await check(broken,'corrupt-ref',false,false,false)
})

test('旧 Git 不支持新开关时仅允许普通本地仓回退，部分克隆未知时不解析对象',async t=>{
  const root=await rootFor(t),dir=await repo(root,'legacy')
  const {lstat,realpath,stat}=await import('node:fs/promises')
  const calls=[]
  let partial=false
  // Simulate only the unavailable options, leaving all ref probes to real Git.
  const preflight=vm.runInNewContext('('+bridge.projectPreflight.toString()+')',{
    ...path,realpath,stat,resolveProjectRoot,projectKey:x=>x,
    readOptional:async file=>lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e}),
    inspectProjectGit:async (cwd,args)=>{
      calls.push(args)
      if(args.includes('--no-lazy-fetch') || args.includes('--exists'))throw Object.assign(Error('unsupported'),{code:129})
      if(args.includes('config') && partial)return 'extensions.partialclone'
      return inspectProjectGit(cwd,args)
    }
  })
  assert.equal((await preflight(dir,root)).repoState,'unborn-head')
  execFileSync('git',['-C',dir,'-c','core.fsmonitor=false','-c','commit.gpgSign=false',
    '-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','initial'],
    {windowsHide:true,env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))})
  assert.equal((await preflight(dir,root)).repoState,'ready')
  calls.length=0
  partial=true
  const unknown=await preflight(dir,root)
  assert.equal(unknown.status,'unknown-git')
  assert.equal(unknown.isGit,false)
  assert.equal(calls.some(args=>args[0]==='rev-parse' && args.includes('HEAD^{commit}')),false)
  assert.equal(existsSync(path.join(dir,'.ao')),false)
})

test('recent projects uses only the profile, preserves bad JSON, serializes changes and restores list entry without deleting repo',async t=>{
  const root=await rootFor(t), profile=path.join(root,'profile')
  await mkdir(profile)
  const a=await repo(root,'first'), b=await repo(root,'second')
  const file=path.join(profile,'recent-projects.json')
  const log=new bridge.RecentProjects(file)
  const damaged=Buffer.from('{broken')
  await writeFile(file,damaged)
  assert.deepEqual(await log.read(),{completed:false,projects:[]})
  const first=await bridge.projectPreflight(a,root)
  await assert.rejects(log.remember(first,true),{code:'RECENT_PROJECTS_INVALID'})
  assert.deepEqual(await readFile(file),damaged)
  // Only the test removes its damaged fixture to exercise first creation.
  await rm(file)
  await Promise.all([log.remember(first,true), log.remember(await bridge.projectPreflight(b,root))])
  assert.equal((await log.read()).completed,true)
  assert.equal((await log.read()).projects.length,2)
  const removed=await log.remove(bridge.recentProjectId(a))
  assert.equal((await log.read()).projects.length,1)
  assert.deepEqual(await readdir(a),['.git'])
  await log.restore(removed)
  await log.restore(removed)
  assert.equal((await log.read()).projects.length,2)
  assert.deepEqual(await readdir(profile),['recent-projects.json'])

  // One-way legacy fallback: reads legacy file only when shared file is absent, and persists to shared file on write.
  const legacyDir=path.join(root,'legacy-profile'), sharedFile=path.join(root,'shared-recent.json')
  await mkdir(legacyDir)
  const legacyFile=path.join(legacyDir,'recent-projects.json')
  const legacyLog=new bridge.RecentProjects(legacyFile)
  await legacyLog.remember(await bridge.projectPreflight(a,root),true)
  const migrated=new bridge.RecentProjects(sharedFile,legacyFile)
  assert.equal(existsSync(sharedFile),false)
  const fromLegacy=await migrated.read()
  assert.equal(fromLegacy.completed,true)
  assert.equal(fromLegacy.projects.length,1)
  assert.equal(fromLegacy.projects[0].path,realpathSync(a))
  await migrated.remember(await bridge.projectPreflight(b,root))
  assert.equal(existsSync(sharedFile),true)
  assert.equal((await migrated.read()).projects.length,2)
  // Corrupt shared file fails closed and never silently falls back to legacy.
  await writeFile(sharedFile,'{corrupt')
  assert.deepEqual(await migrated.read(),{completed:false,projects:[]})
  // Non-file legacy path fails closed when shared file is absent.
  const badLegacy=path.join(root,'legacy-is-dir')
  await mkdir(badLegacy)
  const failClosed=new bridge.RecentProjects(path.join(root,'absent-shared.json'),badLegacy)
  assert.deepEqual(await failClosed.read(),{completed:false,projects:[]})
})

test('role selections validate the target before writes, preserve existing options, and route actual supervisor default',async()=>{
  const config={routing:{revision:7,defaultProfileId:'a',rules:[]},
    profiles:[{id:'a',adapter:'codex'},{id:'b',adapter:'dsh'},{id:'c',adapter:'opencodex'}],
    plugins:[{id:'codex',enabled:true},{id:'dsh',enabled:true},{id:'opencodex',enabled:false}]}
  const calls=[]
  const client={call:async (m,p)=>{
    calls.push([m,p])
    if(m==='profiles.state')return config
    if(m==='snapshot')return {modules:[{id:'review',revision:3,enabled:false,trigger:'manual'}]}
  }}
  await assert.rejects(bridge.saveOnboardingRoles(client,{worker:'c'}),/没有启用/)
  await assert.rejects(bridge.saveOnboardingRoles(client,{unrelated:'a'}),/无效/)
  assert.deepEqual(calls.map(x=>x[0]),['profiles.state'])
  calls.length=0
  await bridge.saveOnboardingRoles(client,{supervisor:'b',worker:'b',review:'a'})
  assert.deepEqual(calls.map(x=>x[0]),['profiles.state','snapshot','routing.save','module.save'])
  assert.equal(calls[2][1].defaultProfileId,'b')
  assert.equal(calls[2][1].expectedRevision,7)
  assert.deepEqual(calls[3][1],{id:'review',profileId:'a',expectedRevision:3})
  assert.equal(bridge.preferredSupervisor({profiles:[{id:'a'},{id:'b'}]},{rules:calls[2][1].rules}).profiles[0].id,'b')
  assert.equal(statusKey({status:'blocked'},{status:'quota_blocked'}),'quota')
  assert.equal(statusKey({status:'running'},{status:'waiting_input'}),'approval')
  assert.equal(statusLabel(statusKey('changes_requested')),'已要求返工')
  assert.equal(statusLabel(statusKey('constructor')),'未知')
})

test('onboarding docsEnabled toggle validates fail-closed and saves docs module via a single snapshot',async()=>{
  assert.deepEqual(bridge.checkedOnboardingRoles({docsEnabled:true}),{docsEnabled:true})
  assert.deepEqual(bridge.checkedOnboardingRoles({docsEnabled:false}),{docsEnabled:false})
  assert.deepEqual(bridge.checkedOnboardingRoles({supervisor:'a',docsEnabled:undefined}),{supervisor:'a'})
  assert.equal('docsEnabled' in bridge.checkedOnboardingRoles({supervisor:'a'}),false)
  for(const bad of ['true','false',1,0,null,'',{}]) {
    assert.throws(()=>bridge.checkedOnboardingRoles({docsEnabled:bad}),/默认角色配置无效/)
  }
  assert.throws(()=>bridge.checkedOnboardingRoles({docsEnabled:true,extra:'x'}),/默认角色配置无效/)

  const config={routing:{revision:7,defaultProfileId:'a',rules:[]},
    profiles:[{id:'a',adapter:'codex'},{id:'b',adapter:'dsh'}],
    plugins:[{id:'codex',enabled:true},{id:'dsh',enabled:true}]}
  let docsEnabledState=false
  const calls=[]
  const client={call:async(m,p)=>{
    calls.push([m,p])
    if(m==='profiles.state')return config
    if(m==='snapshot')return {modules:[
      {id:'review',revision:3,profileId:'b',enabled:true},
      {id:'docs',revision:4,enabled:docsEnabledState}
    ]}
    return {ok:true}
  }}

  // Omitting docsEnabled never touches docs or fetches snapshot when review is absent.
  await bridge.saveOnboardingRoles(client,{worker:'b'})
  assert.deepEqual(calls.map(x=>x[0]),['profiles.state','routing.save'])
  calls.length=0

  // Passing docsEnabled matching current state (false === false) skips module.save and skips profiles.state.
  await bridge.saveOnboardingRoles(client,{docsEnabled:false})
  assert.deepEqual(calls.map(x=>x[0]),['snapshot'])
  calls.length=0

  // Passing both review and docsEnabled fetches snapshot once and saves both with expectedRevision.
  await bridge.saveOnboardingRoles(client,{review:'a',docsEnabled:true})
  assert.deepEqual(calls.map(x=>x[0]),['profiles.state','snapshot','module.save','module.save'])
  assert.equal(calls.filter(x=>x[0]==='snapshot').length,1)
  assert.deepEqual(calls[2][1],{id:'review',profileId:'a',expectedRevision:3})
  assert.deepEqual(calls[3][1],{id:'docs',enabled:true,expectedRevision:4})
  calls.length=0

  // Disabling an enabled docs module sends enabled:false with expectedRevision.
  docsEnabledState=true
  await bridge.saveOnboardingRoles(client,{docsEnabled:false})
  assert.deepEqual(calls,[['snapshot',{}],['module.save',{id:'docs',enabled:false,expectedRevision:4}]])
  calls.length=0

  // Missing docs module or invalid revision fails closed before any routing/review write.
  const noDocsClient={call:async(m,p)=>{
    calls.push([m,p])
    if(m==='profiles.state')return config
    if(m==='snapshot')return {modules:[{id:'review',revision:3,profileId:'b'}]}
  }}
  await assert.rejects(bridge.saveOnboardingRoles(noDocsClient,{worker:'b',review:'a',docsEnabled:true}),/未提供文档角色配置/)
  assert.deepEqual(calls.map(x=>x[0]),['profiles.state','snapshot'])
})

async function shellFixture(root, argv = [], options = {}) {
  let userData=root
  const setPaths=[]
  const app = Object.assign(new EventEmitter(),{
    getPath:name=>name==='userData'?userData:root,
    setPath(name,value){setPaths.push([name,value]);if(name==='userData')userData=value},
    setName(){},requestSingleInstanceLock:()=>true,
    whenReady:async()=>{},quit(){},exit(code){ throw Error('app exited '+code) }
  })
  const handlers=new Map(), views=[], calls=[], closed=[], dialogs=[]
  const statuses=new Map(), choices=[], draining=new Set()
  const ui=new EventEmitter()
  let selected=null, beforeLoad
  const windowsByContents=new Map()
  class Win extends EventEmitter {
    constructor(options) {
      super()
      this.options=options
      this.webContents=Object.assign(new EventEmitter(),{setWindowOpenHandler(){}})
      windowsByContents.set(this.webContents,this)
      views.push(this)
    }
    removeMenu(){}
    setTitle(title){this.title=title}
    show(){this.shown=(this.shown||0)+1}
    focus(){this.focused=(this.focused||0)+1}
    isMinimized(){return !!this.minimized}
    restore(){this.minimized=false;this.restored=(this.restored||0)+1}
    isDestroyed(){return closed.includes(this)}
    async loadURL(url) {
      if(beforeLoad)await beforeLoad(this)
      this.webContents.mainFrame={url}
      ui.emit('load')
    }
    close(){
      let prevented=false
      this.emit('close',{preventDefault(){prevented=true}})
      if(!prevented){closed.push(this);this.emit('closed')}
    }
    static fromWebContents(web){return windowsByContents.get(web)}
  }
  const fakeTransport={bindProject:p=>({
    ensureServer:async()=>{calls.push(['ensure',p])},
    call:async(m,params)=>{
      calls.push([m,p,params])
      if(m==='shutdown') {draining.add(p);return {draining:true,active:1,pending:['R1']}}
      if(m==='shutdown.cancel') {draining.delete(p);return true}
      const status=statuses.get(p) ?? {active:1,pending:['R1']}
      if(m==='ping') {
        if(status instanceof Error)throw status
        return {draining:draining.has(p),pending:[],...status}
      }
      if(m==='snapshot.summary' && options.summary) return options.summary(p)
      if(m==='snapshot.summary')return {project:{draining:draining.has(p)},
        runs:status.active>0?[{live:true}]:[],pendingRequests:status.inbox ?? []}
      if(m==='snapshot')return {project:{name:path.basename(p),path:p},tasks:[],
        modules:options.modules ?? [{id:'review',revision:1,enabled:true},{id:'docs',revision:2,enabled:false}]}
      if(m==='module.save'||m==='policy.save')return options.save ? options.save(m,params) : {ok:true}
      if(m==='profiles.state')return {profiles:[],plugins:[]}
      throw Error(m)
    }
  })}
  const electron={app,BrowserWindow:Win,clipboard:{writeText(){}},shell:{},
    dialog:{showOpenDialog:async()=>({canceled:!selected,filePaths:[selected]}),showMessageBox:async(win,options)=>{
      dialogs.push({win,options})
      return {response:choices.shift() ?? (options.title==='关闭项目'?0:options.cancelId)}
    }},
    ipcMain:{handle:(k,fn)=>handlers.set(k,fn)},
    session:{defaultSession:{setPermissionRequestHandler(){},setPermissionCheckHandler(){}}}
  }
  const code=(await readFile(path.join(desktop,'main.cjs'),'utf8')).replace(/\bimport\(/g,'load(')
  const cwd=path.dirname(desktop)
  const binary={
    electron,'node:path':path,'node:crypto':crypto,'node:fs':{mkdirSync,realpathSync},'node:child_process':{execFile:options.execFile ?? (()=>{throw Error('probe not expected')})},
    'node:util':await import('node:util'),'node:url':{pathToFileURL},'../package.json':{version:options.version ?? 'fixture'}
  }
  const first=once(ui,'load')
  vm.runInNewContext(code,{
    require:n=>binary[n],__dirname:desktop,
    process:{argv:['electron','main.cjs',...argv],cwd:()=>cwd,platform:process.platform,env:{}},
    load:async n=>n.endsWith('bridge.mjs')?bridge:n.endsWith('transport.mjs')?fakeTransport:{}
  },{filename:'main.cjs'})
  await first
  const invoke=(view,k,...args)=>handlers.get(k)({sender:view.webContents,senderFrame:view.webContents.mainFrame},...args)
  const untrusted=(view,k)=>handlers.get(k)({sender:view.webContents,senderFrame:{url:view.webContents.mainFrame.url}})
  return {app,views,calls,closed,dialogs,setPaths,userData:()=>userData,invoke,untrusted,pick:value=>{selected=value},onLoad:fn=>{beforeLoad=fn},
    status:(project,value)=>statuses.set(realpathSync(project),value),choose:response=>choices.push(response)}
}

test('trusted main-frame only: no-target startup never touches a project; selected projects use independent windows and same-window reload',async t=>{
  const root=await rootFor(t), a=await repo(root,'project-A'), b=await repo(root,'project-B')
  const sh=await shellFixture(root)
  const w=sh.views[0]
  assert.equal(w.options.minWidth,1024)
  assert.equal(w.options.minHeight,640)
  assert.equal(w.title,'BatonOps · 调度')
  assert.equal((await sh.invoke(w,'projects:list')).current,null)
  await assert.rejects(sh.invoke(w,'board:call','snapshot'),/先选择/)
  await assert.rejects(sh.untrusted(w,'projects:list'),/来源无效/)
  await assert.rejects(sh.invoke(w,'projects:switch',bridge.recentProjectId(a)),/请先/)
  assert.deepEqual(sh.calls,[])
  sh.pick(a)
  const aPick=await sh.invoke(w,'projects:pick-folder')
  assert.equal(aPick.isGit,true)
  assert.deepEqual(await readdir(a),['.git'])
  assert.deepEqual(sh.calls,[])
  sh.onLoad(async view=>await assert.rejects(sh.invoke(view,'board:call','snapshot'),/选择项目/))
  await sh.invoke(w,'projects:switch',aPick.id,{})
  sh.onLoad(null)
  assert.equal(sh.views.length,1)
  assert.equal(w.title,'BatonOps · 调度 — project-A')
  await sh.invoke(w,'board:call','snapshot')
  assert.equal(sh.calls.at(-1)[1],realpathSync(a))
  sh.pick(b)
  const bPick=await sh.invoke(w,'projects:pick-folder')
  await sh.invoke(w,'projects:open',bPick.id)
  const w2=sh.views[1]
  await sh.invoke(w2,'board:call','snapshot')
  assert.equal(sh.calls.at(-1)[1],realpathSync(b))
  sh.status(a,{active:0,pending:[]})
  await sh.invoke(w,'projects:switch',bPick.id)
  assert.equal(sh.views.length,2)
  assert.equal((await sh.invoke(w2,'projects:list')).current.windowCount,2)
  w.close()
  assert.ok(sh.closed.includes(w))
  assert.equal((await sh.invoke(w2,'projects:list')).current.windowCount,1)
  const remove=await sh.invoke(w2,'projects:remove-recent',bridge.recentProjectId(a))
  assert.ok(remove)
  assert.deepEqual(await readdir(a),['.git'])
  await sh.invoke(w2,'projects:restore-recent',remove)
  w2.close()
  for(let attempt=0; attempt<40&&!sh.calls.some(c=>c[0]==='shutdown'); attempt++) await new Promise(r=>setImmediate(r))
  await assert.rejects(sh.invoke(w2,'projects:switch',bridge.recentProjectId(a)),/关闭或收尾/)
  await sh.invoke(w2,'board:call','shutdown.cancel')
  assert.ok(sh.calls.some(c=>c[0]==='shutdown.cancel'&&c[1]===realpathSync(b)))
})

function projectConfig(p,options={}) {
  const {mode='standard',old=true,revision=old?3:1,readOnly=false} = options
  return {epoch:'epoch-1',runs:[],pendingRequests:[],project:{path:p,draining:false,permissionMode:readOnly?'read-only':'workspace-write',
    policy:{deliveryMode:mode,autoQualityReview:false,revision:old?2:0}},
    profiles:[{adapter:'codex',model:'gpt-example',token:'private-fixture'},{adapter:'codex',model:'/private/local'}],
    modules:['review','watchdog','git','docs','routing'].map(id=>({id,enabled:id==='git',revision}))}
}

test('governance IPC: passive read, new defaults, per-project patches and stale/readonly refusal',async t=>{
  const root=await rootFor(t), a=await repo(root,'one'), b=await repo(root,'two')
  await mkdir(path.join(b,'.ao'))
  let opts={}
  const sh=await shellFixture(root,[],{summary:p=>projectConfig(p,{...opts,old:p===realpathSync(b)})})
  const w=sh.views[0]
  const pick=async p=>{sh.pick(p);return sh.invoke(w,'projects:pick-folder')}
  const enter=(target,patch)=>sh.invoke(w,'projects:switch',target.id,{governance:{token:target.governance.token,patch}})
  const writes=()=>sh.calls.filter(([m])=>m.endsWith('.save'))
  const saved=await pick(b)
  assert.deepEqual(sh.calls.map(([m])=>m),['snapshot.summary'])
  assert.equal(saved.governance.values.git,true)
  assert.equal(saved.governance.values.review,false)
  assert.deepEqual(JSON.parse(JSON.stringify(saved.governance.models)),[{adapter:'codex',model:'gpt-example'}])
  await assert.rejects(enter(saved,{review:1}),/无法核实/)
  await assert.rejects(enter(saved,{extra:true}),/无法核实/)
  opts={revision:8}
  await assert.rejects(enter(saved,{review:true}),/无法核实/)
  opts={readOnly:true}
  const locked=await pick(b)
  assert.equal(locked.governance.readOnly,true)
  await assert.rejects(enter(locked,{review:true}),/无法核实/)
  await assert.rejects(sh.invoke(w,'projects:switch',locked.id,{docsEnabled:true}),/无法核实/)
  opts={mode:'strict'}
  const strict=await pick(b)
  opts={mode:'standard'}
  await assert.rejects(enter(strict,{review:true}),/无法核实/)
  assert.equal(writes().length,0)
  const old=await pick(b)
  await enter(old,{watchdog:true,autoQualityReview:true})
  assert.deepEqual(JSON.parse(JSON.stringify(writes())),[
    ['module.save',realpathSync(b),{id:'watchdog',enabled:true,expectedRevision:3}],
    ['policy.save',realpathSync(b),{autoQualityReview:true,expectedRevision:2}]])
  const fresh=await pick(a)
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.governance.values)),{
    review:true,watchdog:true,autoQualityReview:true,git:false,docs:false,routing:false})
  sh.status(b,{active:0,pending:[]})
  await enter(fresh,{watchdog:false,docs:true})
  assert.deepEqual(JSON.parse(JSON.stringify(writes().slice(2))),[
    ['module.save',realpathSync(a),{id:'review',enabled:true,expectedRevision:1}],
    ['module.save',realpathSync(a),{id:'git',enabled:false,expectedRevision:1}],
    ['module.save',realpathSync(a),{id:'docs',enabled:true,expectedRevision:1}],
    ['policy.save',realpathSync(a),{autoQualityReview:true,expectedRevision:0}]])
})

test('governance IPC: partial failure reports acknowledged writes, rejects replay and reads the changed project',async t=>{
  const root=await rootFor(t), p=await repo(root,'partial')
  await mkdir(path.join(p,'.ao'))
  const snap=projectConfig(realpathSync(p))
  const review=snap.modules.find(m=>m.id==='review')
  const policy=snap.project.policy
  review.enabled=policy.autoQualityReview=true
  const writes=[]
  const sh=await shellFixture(root,[],{summary:()=>snap,save:(method,params)=>{
    writes.push(method)
    if (method==='module.save') {
      assert.equal(params.id,'review')
      assert.equal(params.expectedRevision,review.revision)
      review.enabled=params.enabled
      review.revision++
      policy.revision++ // a different window edited the policy before our next CAS
      return {ok:true}
    }
    if (params.expectedRevision!==policy.revision) throw Error('并发修订冲突')
    policy.autoQualityReview=params.autoQualityReview
    return {ok:true}
  }})
  const w=sh.views[0]
  sh.pick(p)
  const selected=await sh.invoke(w,'projects:pick-folder')
  const recheck=()=>sh.invoke(w,'projects:preflight',selected.id)
  const enter=target=>sh.invoke(w,'projects:switch',selected.id,{
    governance:{token:target.governance.token,patch:{review:false,autoQualityReview:false}}})
  const latest=await recheck()
  assert.equal(latest.governance.baseline,selected.governance.baseline)
  assert.notEqual(latest.governance.token,selected.governance.token)
  await assert.rejects(enter(selected),/无法核实/)
  assert.deepEqual(writes,[])
  await assert.rejects(enter(latest),/已保存：代码审查.*尚未核实：自动送质量审查.*重新预检/)
  assert.match((await sh.invoke(w,'projects:list')).error,/已保存：代码审查.*尚未核实：自动送质量审查/)
  const reads=sh.calls.filter(([m])=>m==='snapshot.summary').length
  await assert.rejects(enter(latest),/无法核实/)
  assert.equal(sh.calls.filter(([m])=>m==='snapshot.summary').length,reads,'invalidated token must fail before reading or writing')
  const fresh=await recheck()
  assert.notEqual(fresh.governance.baseline,latest.governance.baseline)
  assert.equal(fresh.governance.values.review,false)
  assert.equal(fresh.governance.values.autoQualityReview,true)
  assert.deepEqual(writes,['module.save','policy.save'])
  policy.revision++
  const revised=await recheck()
  assert.notEqual(revised.governance.baseline,fresh.governance.baseline)
  snap.project.permissionMode='read-only'
  const locked=await recheck()
  assert.notEqual(locked.governance.baseline,revised.governance.baseline)
  assert.equal(locked.governance.readOnly,true)
  assert.deepEqual(writes,['module.save','policy.save'])
})

test('projects:init-empty initializes a picked empty folder with initial commit and refuses non-empty or unpicked folders',async t=>{
  const root=await rootFor(t)
  const emptyDir=path.join(root,'fresh-empty')
  const nonEmptyDir=path.join(root,'has-file')
  await mkdir(emptyDir)
  await mkdir(nonEmptyDir)
  await writeFile(path.join(nonEmptyDir,'readme.txt'),'existing')
  const sh=await shellFixture(root,[],{execFile}), w=sh.views[0]
  await assert.rejects(sh.invoke(w,'projects:init-empty',crypto.randomUUID()),/请先通过文件夹选择器/)
  sh.pick(nonEmptyDir)
  const busyPick=await sh.invoke(w,'projects:pick-folder')
  assert.equal(busyPick.status,'non-git')
  assert.equal(busyPick.canInitEmpty,false)
  await assert.rejects(sh.invoke(w,'projects:init-empty',busyPick.id),/严格为空/)
  assert.deepEqual(await readdir(nonEmptyDir),['readme.txt'])
  sh.pick(emptyDir)
  const emptyPick=await sh.invoke(w,'projects:pick-folder')
  assert.equal(emptyPick.status,'non-git')
  assert.equal(emptyPick.canInitEmpty,true)
  assert.deepEqual(await readdir(emptyDir),[])
  assert.equal((await sh.invoke(w,'projects:preflight',emptyPick.id)).canInitEmpty,true)
  const ready=await sh.invoke(w,'projects:init-empty',emptyPick.id)
  await assert.rejects(sh.invoke(w,'projects:init-empty',emptyPick.id),/严格为空/)
  assert.equal(ready.isGit,true)
  assert.equal(ready.repoState,'ready')
  assert.deepEqual(ready.capabilities,{canRead:true,canDispatch:true,canPublish:true})
  assert.equal(ready.governance?.values?.review,true)
  assert.equal(ready.governance?.values?.watchdog,true)
  assert.equal(ready.governance?.values?.autoQualityReview,true)
  assert.equal(ready.governance?.values?.git,false)
})

test('projects:init-empty grants only explicit real empty picks; suggestions, links and changed identities stay denied',async t=>{
  const root=await rootFor(t)
  const suggested=path.join(root,'suggested'),target=path.join(root,'target'),alias=path.join(root,'link')
  await mkdir(suggested)
  await mkdir(target)
  await symlink(target,alias,process.platform==='win32'?'junction':'dir')
  const sh=await shellFixture(root,['--project='+suggested]), w=sh.views[0]
  const pick=dir=>{sh.pick(dir);return sh.invoke(w,'projects:pick-folder')}
  const recheck=id=>sh.invoke(w,'projects:preflight',id)
  const denied=id=>assert.rejects(sh.invoke(w,'projects:init-empty',id),/严格为空/)
  const hint=(await sh.invoke(w,'projects:list')).suggested
  assert.equal(hint.canInitEmpty,false)
  assert.equal((await recheck(hint.id)).canInitEmpty,false)
  await denied(hint.id)
  const link=await pick(alias)
  assert.equal(link.canInitEmpty,false)
  assert.equal((await recheck(link.id)).canInitEmpty,false)
  await denied(link.id)
  assert.deepEqual(await readdir(suggested),[])
  for(const mode of ['nonempty','link','identity','revoked','parent-git']) {
    const parent=path.join(root,'case-'+mode), dir=path.join(parent,'empty')
    await mkdir(dir,{recursive:true})
    const {id,canInitEmpty}=await pick(dir)
    assert.equal(canInitEmpty,true,mode)
    if(mode==='nonempty') await writeFile(path.join(dir,'keep'),'data')
    else if(mode==='revoked') {
      await writeFile(path.join(dir,'marker'),'x')
      assert.equal((await recheck(id)).canInitEmpty,false)
      await rm(path.join(dir,'marker'))
    } else if(mode==='parent-git') {
      await mkdir(path.join(parent,'.git'))
      assert.equal((await recheck(id)).canInitEmpty,false)
    } else {
      await rename(dir,dir+'-old')
      if(mode==='link') await symlink(target,dir,process.platform==='win32'?'junction':'dir')
      else await mkdir(dir)
    }
    await denied(id)
    assert.equal((await recheck(id)).canInitEmpty,false)
    assert.deepEqual(await readdir(dir),mode==='nonempty'?['keep']:[])
  }
  assert.deepEqual(await readdir(target),[])
})

test('projects:init-empty consumes a pick once, including concurrent requests and launch failure',async t=>{
  const root=await rootFor(t),dir=path.join(root,'empty')
  await mkdir(dir)
  let calls=0
  const sh=await shellFixture(root,[],{execFile:(_exe,args,_options,callback)=>{
    calls++
    const grant=bridge.emptyInitIdentity(dir)
    assert.equal(args.at(-2),'--expected-empty-id')
    assert.equal(args.at(-1),grant.dev+':'+grant.ino)
    callback(Error('fixture launcher failed'))
  }}),w=sh.views[0]
  sh.pick(dir)
  const {id}=await sh.invoke(w,'projects:pick-folder')
  const init=()=>sh.invoke(w,'projects:init-empty',id)
  const errors=await Promise.all([init().catch(e=>e.message),init().catch(e=>e.message)])
  assert.equal(calls,1)
  assert.equal(errors.filter(e=>e.includes('fixture launcher failed')).length,1)
  assert.equal(errors.filter(e=>e.includes('严格为空')).length,1)
  assert.equal((await sh.invoke(w,'projects:preflight',id)).canInitEmpty,false)
  assert.deepEqual(await readdir(dir),[])
})

test('governance IPC: late cancellation and a formerly new project never write switches',async t=>{
  const {sh,w,a,b,id}=await switchFixture(t)
  const selected=await sh.invoke(w,'projects:preflight',id)
  const enter=()=>sh.invoke(w,'projects:switch',id,{governance:{token:selected.governance.token,patch:{docs:true}}})
  sh.status(a,{active:0,pending:[]})
  sh.onLoad(()=>sh.status(a,{active:1}))
  assert.equal((await enter()).canceled,true)
  sh.onLoad(null)
  sh.status(a,{active:0,pending:[]})
  await mkdir(path.join(b,'.ao'))
  await assert.rejects(enter(),/无法核实/)
  assert.ok(!sh.calls.some(([m])=>m.endsWith('.save')))
})

async function switchFixture(t) {
  const root=await rootFor(t), a=await repo(root,'project-A'), b=await repo(root,'project-B')
  await mkdir(path.join(a,'.ao'))
  const sh=await shellFixture(root,['--project='+a]), w=sh.views[0]
  sh.pick(b)
  const {id}=await sh.invoke(w,'projects:pick-folder')
  return {sh,w,a,b,id}
}

test('last window with an active Run may cancel or open a new window without detaching A',async t=>{
  const {sh,w,a,b,id}=await switchFixture(t)
  sh.status(a,{active:1,pending:[]})
  assert.equal((await sh.invoke(w,'projects:switch',id)).canceled,true)
  assert.equal(sh.views.length,1)
  assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(a))
  assert.equal(sh.dialogs[0].options.cancelId,1)
  assert.match(sh.dialogs[0].options.buttons[0],/在新窗口打开/)
  assert.deepEqual(sh.calls.map(([method])=>method),['ping'])
  sh.choose(0)
  assert.equal((await sh.invoke(w,'projects:switch',id)).openedInNewWindow,true)
  assert.equal(sh.views.length,2)
  assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(a))
  assert.equal((await sh.invoke(sh.views[1],'projects:list')).current.path,realpathSync(b))
  assert.deepEqual(sh.closed,[])
  assert.deepEqual(sh.calls.map(([method])=>method),['ping','ping'])
  // Closing A after B opened must still use A's existing close protection.
  w.close()
  assert.ok(!sh.closed.includes(w))
  for(let attempt=0;attempt<40&&!sh.calls.some(c=>c[0]==='shutdown');attempt++) await new Promise(r=>setImmediate(r))
  assert.equal(sh.calls.find(c=>c[0]==='shutdown')?.[1],realpathSync(a))
  await sh.invoke(w,'board:call','shutdown.cancel')
  assert.equal(sh.calls.at(-1)[1],realpathSync(a))
})

test('last window with no live Run must still protect a pending reply missing from ping.pending',async t=>{
  const {sh,w,a,id}=await switchFixture(t)
  sh.status(a,{active:0,pending:[],inbox:[{id:'question-A'}]})
  assert.equal((await sh.invoke(w,'projects:switch',id)).canceled,true)
  assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(a))
  assert.deepEqual(sh.calls.map(([method])=>method),['ping','snapshot.summary'])
  assert.match(sh.dialogs[0].options.detail,/等待答复/)
})

test('confirmed idle last window switches in place without probing a different project or starting a service',async t=>{
  const {sh,w,a,b,id}=await switchFixture(t)
  sh.status(a,{active:0,pending:[]})
  assert.equal((await sh.invoke(w,'projects:switch',id)).reloaded,true)
  assert.equal(sh.views.length,1)
  assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(b))
  assert.deepEqual(sh.dialogs,[])
  assert.deepEqual(sh.calls.map(([method,project])=>[method,project]),[
    ['ping',realpathSync(a)],['snapshot.summary',realpathSync(a)],
    ['ping',realpathSync(a)],['snapshot.summary',realpathSync(a)]
  ])
})

test('non-last window switch preserves A when a sibling closes or switches during reload',async t=>{
  const {sh,w,a,b,id}=await switchFixture(t)
  sh.status(a,{active:1,pending:['R1']})
  await sh.invoke(w,'board:new-window')
  const sibling=sh.views[1]
  sh.pick(b)
  const other=await sh.invoke(sibling,'projects:pick-folder')
  sh.onLoad(async view=>{
    if(view!==w)return
    sibling.close()
    assert.ok(!sh.closed.includes(sibling))
    await assert.rejects(sh.invoke(sibling,'projects:switch',other.id),/关闭、收尾或切换/)
  })
  assert.equal((await sh.invoke(w,'projects:switch',id)).reloaded,true)
  assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(b))
  assert.equal((await sh.invoke(sibling,'projects:list')).current.path,realpathSync(a))
  assert.deepEqual(sh.dialogs,[])
  assert.deepEqual(sh.calls,[])
  sibling.close()
  for(let attempt=0;attempt<40&&!sh.calls.some(c=>c[0]==='shutdown');attempt++)await new Promise(r=>setImmediate(r))
  assert.equal(sh.calls.find(c=>c[0]==='shutdown')?.[1],realpathSync(a))
  await sh.invoke(sibling,'board:call','shutdown.cancel')
  assert.ok(!sh.closed.includes(w))
})

test('unreachable or incomplete ping is never treated as idle',async t=>{
  const {sh,w,a,id}=await switchFixture(t)
  for(const status of [Object.assign(Error('unreachable'),{code:'ENOENT'}),{active:0,pending:null}]) {
    sh.status(a,status)
    assert.equal((await sh.invoke(w,'projects:switch',id)).canceled,true)
    assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(a))
    assert.match(sh.dialogs.at(-1).options.detail,/无法确认/)
  }
  assert.deepEqual(sh.calls.map(([method])=>method),['ping','ping'])
})

test('a Run arriving during idle last-window reload reopens the protection instead of detaching A',async t=>{
  const {sh,w,a,id}=await switchFixture(t)
  sh.status(a,{active:0,pending:[]})
  sh.onLoad(()=>sh.status(a,{active:1,pending:[]}))
  assert.equal((await sh.invoke(w,'projects:switch',id)).canceled,true)
  assert.equal((await sh.invoke(w,'projects:list')).current.path,realpathSync(a))
  assert.match(sh.dialogs[0].options.detail,/仍在运行/)
  assert.deepEqual(sh.calls.map(([method])=>method),['ping','snapshot.summary','ping'])
})

test('explicit initialized project bypasses the wizard without prompting or applying role settings',async t=>{
  const root=await rootFor(t), a=await repo(root,'existing')
  await mkdir(path.join(a,'.ao'))
  const sh=await shellFixture(root,['--project='+a])
  assert.equal((await sh.invoke(sh.views[0],'projects:list')).current.name,'existing')
  assert.deepEqual(sh.calls,[])
  assert.deepEqual(await readdir(path.join(a,'.ao')),[])
})

test('first launch shows window without Windows SW_HIDE; second-instance restores existing same-project window',async t=>{
  const cli=await readFile(path.join(path.dirname(desktop),'src','cli.ts'),'utf8')
  const uiBlock=cli.slice(cli.indexOf("if(command==='ui')"),cli.indexOf("if(command==='brief')"))
  assert.match(uiBlock,/windowsHide:\s*false/)
  assert.doesNotMatch(uiBlock,/windowsHide:\s*true/)
  const root=await rootFor(t), a=await repo(root,'project-A'), b=await repo(root,'project-B')
  await mkdir(path.join(a,'.ao'))
  await mkdir(path.join(b,'.ao'))
  const sh=await shellFixture(root,['--project='+a])
  await new Promise(r=>setImmediate(r))
  const w=sh.views[0]
  assert.equal(w.shown,1)
  assert.equal(w.focused,1)
  w.minimized=true
  sh.app.emit('second-instance',{},[],root,{project:a})
  for(let i=0;i<50&&!w.restored;i++) await new Promise(r=>setTimeout(r,20))
  assert.equal(sh.views.length,1)
  assert.equal(w.restored,1)
  assert.equal(w.shown,2)
  assert.equal(w.focused,2)
  sh.app.emit('second-instance',{},[],root,{project:b})
  for(let i=0;i<50&&sh.views.length<2;i++) await new Promise(r=>setTimeout(r,20))
  assert.equal(sh.views.length,2)
  assert.equal((await sh.invoke(sh.views[1],'projects:list')).current.name,'project-B')
})

test('recent-projects.json is persisted in shared userData across version upgrades while Electron userData stays version-isolated',async t=>{
  const root=await rootFor(t), a=await repo(root,'project-upgrade')
  const v1=await shellFixture(root,[],{version:'1.0.0'})
  const profileV1=v1.userData()
  const instancesDir=path.join(root,'instances')
  assert.equal(path.dirname(profileV1),instancesDir)
  assert.match(path.basename(profileV1),/^[a-f0-9]{12}-1\.0\.0$/)
  assert.deepEqual(v1.setPaths,[['userData',profileV1]])

  v1.pick(a)
  const picked=await v1.invoke(v1.views[0],'projects:pick-folder')
  await assert.rejects(v1.invoke(v1.views[0],'projects:switch',picked.id,{docsEnabled:'true'}),/默认角色配置无效/)
  assert.deepEqual(v1.calls,[])
  await v1.invoke(v1.views[0],'projects:switch',picked.id,{docsEnabled:true})
  assert.ok(v1.calls.some(([m,,params])=>m==='module.save'&&params?.id==='docs'&&params?.enabled===true&&params?.expectedRevision===2))

  const sharedRecent=path.join(root,'recent-projects.json')
  assert.equal(existsSync(sharedRecent),true)
  assert.equal(existsSync(path.join(profileV1,'recent-projects.json')),false)

  // Upgrade to v1.1.0: Electron userData moves to a new instances/<hash>-1.1.0 dir, yet recent-projects.json is preserved.
  const v11=await shellFixture(root,[],{version:'1.1.0'})
  const profileV11=v11.userData()
  assert.equal(path.dirname(profileV11),instancesDir)
  assert.match(path.basename(profileV11),/^[a-f0-9]{12}-1\.1\.0$/)
  assert.notEqual(profileV11,profileV1)
  const listed=await v11.invoke(v11.views[0],'projects:list')
  assert.equal(listed.completed,true)
  assert.equal(listed.projects.length,1)
  assert.equal(listed.projects[0].path,realpathSync(a))
})

test('real desktop HTML preserves CSP, reference controls and the existing renderer hooks',async()=>{
  const html=await readFile(path.join(desktop,'index.html'),'utf8')
  assert.match(html,/default-src 'none'; script-src 'self'; style-src 'self'/)
  assert.doesNotMatch(html,/\s(?:style|on[a-z]+)=["']/i)
  assert.doesNotMatch(html,new RegExp('<script(?![^>]*src=)[^>]*>','i'))
  assert.equal([...html.matchAll(new RegExp('<link rel="stylesheet"','g'))].length,1)
  assert.match(html,new RegExp('<link rel="stylesheet" href="app\\.css">'))
  for(const id of ['connection','approvals','new-window','project-name','problem','dialog','notice','project-switcher-trigger','project-switcher-popover','ob-tab-1','ob-tab-2','ob-tab-3','toggle-module-docs','preflight-tool-dir','preflight-target-dir','enter-workbench-btn']) {
    assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1,id)
  }
  const panel2Start=html.indexOf('id="ob-panel-2"')
  const panel3Start=html.indexOf('id="ob-panel-3"')
  assert.ok(panel2Start>0 && panel3Start>panel2Start)
  const panel2=html.slice(panel2Start,panel3Start)
  const roleGridEnd=panel2.indexOf('class="ob-role-grid"')
  const docsInputMatch=panel2.match(new RegExp('<input\\b[^>]*\\bid="toggle-module-docs"[^>]*>','i'))
  const pledgeStart=panel2.indexOf('class="ob-pledge-banner"')
  assert.ok(docsInputMatch,'missing #toggle-module-docs checkbox in #ob-panel-2')
  assert.match(docsInputMatch[0],/\btype="checkbox"/i)
  assert.doesNotMatch(docsInputMatch[0],/\bchecked\b/i,'#toggle-module-docs must be unchecked by default')
  assert.ok(roleGridEnd>0 && docsInputMatch.index>roleGridEnd && pledgeStart>docsInputMatch.index,
    '#toggle-module-docs must appear between .ob-role-grid and .ob-pledge-banner')
  const js=await readFile(path.join(desktop,'onboarding.js'),'utf8')
  assert.doesNotMatch(js,/\binnerHTML\b|\.style\s*\./)
  for (const id of ['ob-probe-strip','ob-probe-items','ob-toggle-advanced-btn','ob-advanced-drawer']) {
    assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1,id)
  }
  const obCss = await readFile(path.join(desktop,'onboarding.css'),'utf8')
  const m11Css = await readFile(path.join(desktop,'m11-workspace.css'),'utf8')
  const m22ObCss = obCss.slice(obCss.indexOf('M22-02'))
  const m22M11Css = m11Css.slice(m11Css.indexOf('M22-02'))
  assert.ok(m22ObCss.length > 100 && m22M11Css.length > 100, 'missing M22-02 CSS sections')
  for (const [name, css] of [['onboarding.css (M22-02)', m22ObCss], ['m11-workspace.css (M22-02)', m22M11Css]]) {
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, name + ' must not use bare hex colors')
    assert.doesNotMatch(css, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i, name + ' must not use raw rgb/hsl colors')
    assert.doesNotMatch(css, /--ao-p-/i, name + ' must use semantic tokens, not primitive --ao-p-*')
  }
})

test('projects:probe IPC attaches read-only three-state authState without exposing secrets', async t => {
  const root = await rootFor(t)
  const sh = await shellFixture(root, [], {
    execFile: (_exe, _args, _opts, cb) => {
      cb(null, {
        stdout: JSON.stringify({
          plugins: [
            { id: 'codex', title: 'Codex App Server', available: true, enabled: true, message: 'ok', version: '1.2.3', capabilities: ['approval'], models: [] },
            { id: 'dsh', title: 'DeepSeek Harness', available: false, enabled: true, message: 'not configured', capabilities: [], models: [] },
          ],
          profiles: [{ id: 'codex', name: 'Codex', adapter: 'codex' }],
        }),
        stderr: '',
      })
    },
  })
  const result = await sh.invoke(sh.views[0], 'projects:probe')
  assert.ok(result.authState && Array.isArray(result.authState.items))
  assert.ok(['ready', 'installed_unauthenticated', 'missing'].includes(result.plugins[0].authState))
  assert.ok(['ready', 'installed_unauthenticated', 'missing'].includes(result.plugins[1].authState))
  for (const item of result.authState.items) {
    assert.ok(['ready', 'installed_unauthenticated', 'missing'].includes(item.authState))
    assert.deepEqual(Object.keys(item).filter(k => !['id', 'title', 'authState', 'loginCommand'].includes(k)), [])
  }
})

function uiFixtures() {
  const logs=[]
  const items=[
    {id:'alpha',name:'Alpha <example>',path:'C:\\test\\alpha',branch:'main',hasAo:false,lastOpened:'2026-01-01T00:00:00Z'},
    {id:'beta',name:'Beta',path:'C:\\test\\beta',branch:'main',hasAo:true,lastOpened:'2026-01-01T00:00:00Z'}
  ]
  let actual=null, saved=items.slice(), removed
  window.uiErrors=[]
  window.addEventListener('error',e=>window.uiErrors.push(e.message))
  window.addEventListener('unhandledrejection',e=>window.uiErrors.push(String(e.reason)))
  const profiles=[{id:'demo',name:'demo',revision:1,adapter:'codex',model:'demo-custom'}]
  const plugins=[{id:'codex',title:'Codex',enabled:true,available:true},{id:'dsh',title:'DSH',enabled:true,available:true}]
  window.board={call:async method=>{
    if(method==='profiles.state')return {profiles,plugins}
    if(method==='snapshot.delta')return {mode:'delta',epoch:'fixture',fromSeq:0,highWaterSeq:0,unchanged:true}
    if(method==='snapshot'||method==='snapshot.summary')return {
      version:1,epoch:'fixture',highWaterSeq:0,tasks:[],runs:[],events:[],recentEvents:[],pendingRequests:[],plugins,profiles,
      project:{...actual,appDir:'C:\\tool',defaultProfileId:'demo',permissionMode:'workspace-write',
        policy:{autoQualityReview:true,harnessLimits:{},quotaIntervalMs:60000,drainTimeoutMs:900000}}}
    throw Error('synthetic only '+method)
  },copyText:async text=>{window.lastCopy=text}}
  window.projects={
    list:async()=>({current:actual,toolDir:'C:\\tool',projects:saved}),
    probe:async()=>({
      plugins:[
        {id:'codex',title:'Codex',available:true,authState:'ready',version:'1.2.3',capabilities:['approval']},
        {id:'dsh',title:'DSH',available:false,authState:'missing',message:'未发现'}
      ],
      profiles:[
        {id:'codex',name:'Codex 原生配置',adapter:'codex'},
        {id:'astra',name:'Astra',adapter:'codex',model:'gpt-6.3-astra',effort:'max'}
      ],
      authState:{
        allReady:false,readyCount:1,unauthenticatedCount:1,missingCount:1,
        items:[
          {id:'codex',title:'Codex',authState:'ready'},
          {id:'claude',title:'Claude',authState:'installed_unauthenticated',loginCommand:'claude login'},
          {id:'gemini',title:'Gemini',authState:'missing'}
        ]
      }
    }),
    pickFolder:async()=>window.lastCopy ? window.projects.preflight('beta') : ({id:'scratch',name:'Scratch',path:'C:\\test\\scratch',validDir:true,isGit:false,status:'non-git',canInitEmpty:true}),
    preflight:async id=>({...items.find(x=>x.id===id),id,validDir:true,isGit:id!=='scratch',status:'ready',
      governance:{token:'key-'+id,baseline:'version-'+id,mode:'standard',readOnly:false,values:{review:id==='alpha',watchdog:id==='alpha',
        autoQualityReview:id==='alpha',git:id==='beta',docs:false,routing:false},models:[{adapter:'codex',model:'project-model'}]},
      repoState:'detached-head',capabilities:{canRead:true,canDispatch:false,canPublish:false}}),
    switch:async(id,roles)=>{logs.push({id,roles});actual=items.find(x=>x.id===id);return {reloaded:false}},
    open:async id=>{logs.push({opened:id});return true},
    removeRecent:async id=>{removed=saved.find(x=>x.id===id);saved=saved.filter(x=>x.id!==id);return 'token'},
    restoreRecent:async token=>{if(token==='token')saved.push(removed)}
  }
  window.fixtureLogs=logs
}

async function exerciseOnboarding() {
  const $=id=>document.getElementById(id)
  const wait=async test=>{
    for(let n=0;n<200;n++) {
      if(test()) return
      await new Promise(r=>setTimeout(r,20))
    }
    throw Error('timed out: '+String(test)+' · '+window.uiErrors.join('; ')+' · '+$('notice').textContent+' · '+$('problem').textContent)
  }
  const check=(ok,message)=>{if(!ok)throw Error(message)}
  const key=(target,key,opts={})=>target.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...opts}))
  const result=document.createElement('output');result.id='baton-test-result';document.body.append(result)
  try {
    await wait(()=>!$('onboarding-window').hidden && $('probe-ready-count').textContent==='1')
    check(getComputedStyle($('onboarding-window')).display==='grid','onboarding CSS missing')
    check(getComputedStyle(document.documentElement).getPropertyValue('--ao-bg-surface-3').trim()!=='','theme tokens missing')
    check($('baton-project-topbar').hidden,'no-project startup showed board')
    check($('ob-skip-btn').disabled,'no-project skip opened empty board')
    check(document.querySelector('#harness-card-list svg').getAttribute('aria-hidden')==='true','glyph exposed')
    check(!document.querySelector('[style]'),'new onboarding wrote style attributes')
    // M22-02: Single-screen default launch shows folder picker immediately, advanced drawer collapsed by default.
    check(!$('ob-panel-3').hidden,'single-screen onboarding must show folder picker directly on launch')
    check($('ob-advanced-drawer').hidden && $('ob-toggle-advanced-btn').getAttribute('aria-expanded')==='false',
      'advanced drawer must be collapsed by default')
    const strip=$('ob-probe-strip')
    check(!strip.hidden && strip.dataset.compact==='false','3-state probe strip missing')
    check(strip.querySelector('[data-cli-id="codex"][data-auth-state="ready"]'),'missing ready CLI chip')
    const claudeChip=strip.querySelector('[data-cli-id="claude"][data-auth-state="installed_unauthenticated"]')
    check(claudeChip && claudeChip.textContent.includes('claude login'),'missing installed_unauthenticated CLI chip')
    check(strip.querySelector('[data-cli-id="gemini"][data-auth-state="missing"]'),'missing missing CLI chip')
    claudeChip.querySelector('button').click()
    await wait(()=>window.lastCopy==='claude login')
    window.lastCopy=''
    // Verify all-ready collapses strip to compact green-dot summary on re-probe, then restore 3-state mock.
    const origProbe=window.projects.probe
    window.projects.probe=async()=>({
      plugins:[{id:'codex',title:'Codex',available:true,authState:'ready',version:'1.2.3',capabilities:['approval']}],
      profiles:[{id:'codex',name:'Codex 原生配置',adapter:'codex'}],
      authState:{allReady:true,readyCount:2,unauthenticatedCount:0,missingCount:0,items:[
        {id:'codex',title:'Codex',authState:'ready'},{id:'dsh',title:'DSH',authState:'ready'}
      ]}
    })
    $('reprobe-btn').click()
    await wait(()=>strip.dataset.compact==='true' && strip.textContent.includes('全部就绪'))
    window.projects.probe=origProbe
    $('reprobe-btn').click()
    await wait(()=>strip.dataset.compact==='false' && $('probe-ready-count').textContent==='1')
    const noOverflow = elem => elem.clientWidth>0 && elem.scrollWidth<=elem.clientWidth+1
    check(noOverflow(document.documentElement) && noOverflow($('onboarding-window')) && noOverflow(strip),
      'single-screen onboarding overflow at '+innerWidth+'×'+innerHeight)
    // Governance must stay hidden before any target project is selected.
    check(document.querySelector('.ob-governance').hidden && document.querySelector('.ob-project-governance-summary').hidden,
      'governance appeared before target selection')
    // Expand collapsible advanced drawer to tweak probe/roles/governance.
    $('ob-toggle-advanced-btn').click()
    check(!$('ob-advanced-drawer').hidden && !$('ob-panel-2').hidden && $('ob-panel-3').hidden &&
      $('ob-toggle-advanced-btn').getAttribute('aria-expanded')==='true','advanced drawer did not expand')
    $('ob-tab-1').click()
    check(!$('ob-panel-1').hidden && $('ob-panel-2').hidden,'drawer tab 1 did not activate')
    $('ob-tab-1').focus();key($('ob-tab-1'),'ArrowDown')
    check(!$('ob-panel-2').hidden && document.activeElement.id==='ob-tab-2','step arrow did not return focus')
    check($('toggle-module-docs')?.checked===false,'docs toggle must be unchecked by default')
    check(document.querySelector('.ob-governance').hidden && document.querySelector('.ob-project-governance-summary').hidden,
      'governance appeared before target selection')
    $('reset-roles-btn').click()
    check($('select-role-supervisor').value==='codex','recommended choice is not a usable profile')
    check($('toggle-module-docs')?.checked===false,'reset should keep docs toggle unchecked')
    document.querySelector('[data-focus-role=worker]').click()
    check(document.activeElement.id==='select-role-worker','role linkage lost')
    check(document.querySelectorAll('[data-role-card] .ob-model-warning').length===3,'missing CLI model warning')
    $('select-role-worker').value='codex'
    $('select-role-worker').dispatchEvent(new Event('change'))
    document.querySelector('[data-role-card=worker] .ob-profile-summary button').click()
    check($('ob-id').readOnly && $('ob-id').value==='codex','wrong profile selected')
    $('ob-model').value='model-test'
    $('ob-effort').value='medium'
    $('ob-permissionMode').value='workspace-write'
    $('ob-profile-editor').requestSubmit()
    check(!document.querySelector('[data-role-card] .ob-model-warning'),'model warning remained after edit')
    $('ob-new-profile').click()
    check($('ob-adapter').options.length===1,'unavailable adapter offered')
    check([...$('ob-model').list.options].some(v=>v.value==='gpt-6.2-sol') && $('ob-effort').list.options.length===5,'missing free input hints')
    const editor=$('ob-profile-editor')
    check(editor.getAttribute('aria-labelledby')==='ob-edit-title' && $('ob-edit-title').textContent,'unnamed profile editor')
    check([...editor.querySelectorAll(':required')].every(control=>control.closest('label').querySelector('.ob-required[aria-hidden=true]')),'required marker missing')
    check(editor.clientWidth>0 && editor.scrollWidth<=editor.clientWidth,'profile editor overflows')
    $('ob-id').value='review-test'
    $('ob-name').value='审查'
    $('ob-model').value='model-two'
    $('ob-effort').value='high'
    $('ob-provider').value='openai'
    $('ob-profile-editor').requestSubmit()
    $('select-role-review').value='review-test'
    $('select-role-review').dispatchEvent(new Event('change'))
    const summary=document.querySelector('[data-role-card=review] .ob-profile-summary')
    check(/model-two.*high.*只读/.test(summary.textContent),'draft not selectable or incomplete')
    const fields=[...summary.querySelectorAll('.ob-model-fields__item')].map(row=>[row.querySelector('dt').textContent,row.querySelector('dd').textContent])
    check(fields.map(row=>row[0]).join('|')==='配置所选模型|继承 CLI 默认|实际报告的模型|权限','model/permission not distinct')
    check(fields[0][1].includes('model-two') && fields[1][1].startsWith('否') && fields[2][1].startsWith('未知') && fields[3][1]==='只读',
      'selected model was confused with CLI default or actual report')
    check(summary.querySelector('.ob-read-only-note').textContent.includes('只读不代表零命令'),'missing read-only explanation')
    summary.querySelector('button').click()
    $('ob-effort').value='xhigh'
    $('ob-profile-editor').requestSubmit()
    check($('ob-id').maxLength===80,'profile id limit')
    $('select-role-supervisor').value='astra'
    $('select-role-supervisor').dispatchEvent(new Event('change'))
    const supervisor=document.querySelector('[data-role-card=supervisor] .ob-profile-summary')
    check(/配置所选模型未知（模板模型：gpt-6.3-astra）/.test(supervisor.textContent) &&
      /继承 CLI 默认未知.*实际报告的模型未知/.test(supervisor.textContent),'template treated as actual model')
    supervisor.querySelector('button').click()
    $('ob-effort').value='medium'
    $('ob-profile-editor').requestSubmit()
    check(supervisor.querySelector('.ob-model-warning'),'effort-only edit overwrote template model')
    check(window.fixtureLogs.length===0,'draft saved before entering workbench')
    key($('ob-tab-2'),'3',{altKey:true})
    check(!$('ob-panel-3').hidden && $('ob-advanced-drawer').hidden,'Alt+3 did not collapse drawer and open directory step')
    // Verify ≤ 3 clicks direct entry readiness: 1 click on recent repo immediately enables enter button while drawer stays collapsed.
    document.querySelector('[data-recent-id=alpha]').click()
    await wait(()=>!$('enter-workbench-btn').disabled && $('ob-advanced-drawer').hidden)
    let initCalls=0,rechecked=false,rejectInit
    const originalPreflight=window.projects.preflight
    window.projects.initEmpty=async id=>{
      check(id==='scratch','wrong initialization target')
      initCalls++
      return new Promise((_resolve,reject)=>{rejectInit=reject})
    }
    window.projects.preflight=async id=>{
      check(id==='scratch','wrong empty-folder recheck')
      const target=await window.projects.pickFolder()
      rechecked=true
      return target
    }
    $('step3-browse-btn').click()
    await wait(()=>$('preflight-target-dir').textContent.endsWith('scratch'))
    const init=$('init-empty-dir-btn')
    check(!init.hidden && !init.disabled,'empty pick not actionable')
    const rect=init.getBoundingClientRect(), panel=$('ob-panel-3').querySelector('.ob-panel__scroll').getBoundingClientRect()
    check(rect.top>=panel.top && rect.left>=0 && rect.bottom<=Math.min(panel.bottom,innerHeight) && rect.right<=innerWidth,
      'empty-folder CTA outside first screen at '+innerWidth+'×'+innerHeight)
    check(document.activeElement===init,'empty folder should focus the primary action')
    $('recheck-folder-btn').click()
    await wait(()=>rechecked && !init.hidden && !init.disabled)
    init.click()
    await wait(()=>initCalls===1 && init.disabled && !$('ob-init-status').parentElement.hidden)
    check(/正在初始化 Git/.test($('ob-init-status').textContent) && $('ob-init-status').getAttribute('role')==='status',
      'initialization stage not visible/announced')
    let cancelledPickerCalls=0
    const pickBeforeInit=window.projects.pickFolder
    window.projects.pickFolder=async()=>{cancelledPickerCalls++;return null}
    check($('step3-browse-btn').disabled,'browse should be unavailable during initialization')
    $('step3-browse-btn').dispatchEvent(new MouseEvent('click',{bubbles:true}))
    key(document.activeElement,'o',{ctrlKey:true})
    await new Promise(r=>setTimeout(r,0))
    check(cancelledPickerCalls===0 && $('enter-workbench-btn').disabled &&
      /正在初始化 Git/.test($('ob-init-status').textContent),'cancelled browse attempt invalidated pending init')
    window.projects.pickFolder=pickBeforeInit
    rejectInit(Error('fixture init failure'))
    await wait(()=>init.hidden && /未能确认.*先重新预检/.test($('ob-init-status').textContent))
    init.click()
    check(initCalls===1,'failed initialization reused the pick')
    window.projects.preflight=originalPreflight
    check(!$('preflight-nongit-guide').hidden&&$('enter-workbench-btn').disabled,'non-Git directory was not blocked')
    check(window.fixtureLogs.length===0,'read-only wizard wrote prematurely')
    $('copy-nongit-cmd-btn').click()
    check(window.lastCopy.includes('cd /d "C:\\test\\scratch"') && window.lastCopy.includes('git init -b main') &&
      window.lastCopy.includes('git commit --allow-empty'),'missing init commands')
    const pick=window.projects.pickFolder
    window.projects.pickFolder=async()=>({id:'scratch',name:'Scratch',path:'C:\\test\\scratch',validDir:true,isGit:false,status:'non-git',canInitEmpty:true})

    const readyScratch={...await originalPreflight('alpha'),id:'scratch',name:'Scratch',path:'C:\\test\\scratch',repoState:'ready'}
    let completeInit, pendingRechecks=0, writes=0
    window.projects.initEmpty=async id=>{
      check(id==='scratch','wrong successful init target')
      writes++
      return new Promise(resolve=>{completeInit=()=>resolve(readyScratch)})
    }
    window.projects.preflight=async id=>{pendingRechecks++;return {...readyScratch,id}}
    $('step3-browse-btn').click()
    await wait(()=>!init.hidden && !init.disabled)
    init.click()
    await wait(()=>typeof completeInit==='function')
    check($('recheck-folder-btn').disabled,'read-only recheck should be unavailable during initialization')
    $('recheck-folder-btn').dispatchEvent(new MouseEvent('click',{bubbles:true}))
    init.dispatchEvent(new MouseEvent('click',{bubbles:true}))
    await new Promise(r=>setTimeout(r,0))
    check(pendingRechecks===0 && writes===1 && $('enter-workbench-btn').disabled &&
      /正在初始化 Git/.test($('ob-init-status').textContent),'same-folder preflight or duplicate click displaced pending init')
    completeInit()
    await wait(()=>/Git 初始化完成/.test($('ob-init-status').textContent))
    check(!$('enter-workbench-btn').disabled && !$('step3-browse-btn').disabled,'successful initialization did not unlock folder controls')
    window.projects.preflight=originalPreflight
    const preview=document.querySelector('.ob-project-governance-summary')
    check(!preview.hidden && /新项目默认治理.*审查.*运行守护.*自动送审/.test(preview.textContent),'eligible folder not showing governance defaults')
    window.projects.pickFolder=pick
    $('ob-toggle-advanced-btn').click()
    $('ob-pick-project').click()
    await wait(()=>$('ob-project-state').textContent.includes('beta'))
    const toggle = k=>$('toggle-module-'+k)
    check(toggle('git').checked && !toggle('watchdog').checked,'old project ignored')
    toggle('docs').click()
    const preflight=window.projects.preflight
    window.projects.preflight=async id=>{
      const data=await preflight(id)
      data.governance.baseline='changed-version'
      return data
    }
    $('ob-tab-3').click()
    document.querySelector('[data-recent-id=beta]').click()
    await wait(()=>!$('ob-panel-2').hidden)
    check(!toggle('docs').checked && !$('ob-error').hidden,'drift must require a fresh choice')
    $('ob-tab-3').click()
    $('enter-workbench-btn').click()
    check($('enter-workbench-btn').disabled && !window.fixtureLogs.length,'bypassed drift confirmation')
    $('ob-toggle-advanced-btn').click()
    $('step2-next-btn').click()
    check(!$('enter-workbench-btn').disabled,'confirmation did not restore entry')
    $('ob-toggle-advanced-btn').click()
    toggle('docs').click()
    $('ob-new-profile').click()
    check([...$('ob-model').list.options].some(v=>v.value==='project-model'),'missing project models')
    $('ob-cancel-edit').click()
    $('ob-tab-3').click()
    document.querySelector('[data-recent-id=alpha]').click()
    await wait(()=>$('preflight-target-dir').textContent.endsWith('alpha'))
    check($('step3-picked-name').textContent==='Alpha <example>'&&!document.querySelector('example'),'project name was not rendered as text')
    check($('preflight-check-list').textContent.includes('普通派发与发布需先切回命名分支'),'missing branch guidance')
    check(/可读取：是可派发：否可发布：否/.test($('ob-capabilities').textContent),'wrong capabilities')
    $('ob-toggle-advanced-btn').click()
    check(noOverflow(document.querySelector('.ob-governance')) && noOverflow($('ob-panel-2').firstElementChild),'governance overflow')
    check(toggle('review').checked && toggle('watchdog').checked && toggle('autoQualityReview').checked &&
      !toggle('git').checked && !toggle('docs').checked && !toggle('routing').checked,'wrong new project defaults or leaked draft')
    window.projects.preflight=async id=>{
      const next=await preflight(id)
      next.repoState=window.firstCommit?'ready':'unborn-head'
      next.governance.baseline='changed-version'
      next.governance.token=window.firstCommit?'key-new':'key-unborn'
      return next
    }
    $('ob-tab-3').click()
    document.querySelector('[data-recent-id=alpha]').click()
    await wait(()=>!$('preflight-nongit-guide').hidden && !$('enter-workbench-btn').disabled)
    $('ob-toggle-advanced-btn').click()
    toggle('routing').click()
    toggle('review').click()
    toggle('autoQualityReview').click()
    $('step2-next-btn').click()
    window.firstCommit=true
    $('recheck-folder-btn').click()
    await wait(()=>$('preflight-nongit-guide').hidden && !$('enter-workbench-btn').disabled)
    check(!toggle('review').checked && !toggle('autoQualityReview').checked && toggle('routing').checked,'first commit discarded settings')
    $('enter-workbench-btn').click()
    await wait(()=>!$('baton-project-topbar').hidden)
    await wait(()=>document.querySelector('.ao-empty--workbench .ao-empty-flow'))
    // M22-02: Verify 0-task workbench empty state, + 手动建单 ghost downgrade, 4-step diagram, sole solid primary CTA, and 3-step onboarding card.
    const manualBtn=document.querySelector('.ao-wb-manual-create')
    check(manualBtn && manualBtn.textContent.trim()==='+ 手动建单' && manualBtn.classList.contains('ao-btn--ghost') &&
      !manualBtn.classList.contains('ao-btn--primary'),'queue create button not downgraded to + 手动建单 ghost')
    const queueEmpty=document.querySelector('.ao-empty--queue')
    check(queueEmpty && queueEmpty.textContent.includes('暂无任务') && queueEmpty.textContent.includes('把启动指令发给 AI 后任务会自动出现在这里'),
      'left queue 0-task empty copy mismatch')
    const wbEmpty=document.querySelector('.ao-empty--workbench')
    const flow=wbEmpty.querySelector('.ao-empty-flow')
    const flowSteps=[...flow.querySelectorAll('.ao-empty-flow__step')]
    check(flowSteps.length===4,'expected 4 static workflow steps')
    if (innerWidth<=1024) {
      const cols=getComputedStyle(flow).gridTemplateColumns.trim().split(/\s+/).length
      check(cols===2,'4-step diagram must switch to 2x2 grid below 760px container width, got '+cols)
    }
    check(noOverflow(wbEmpty) && noOverflow(wbEmpty.parentElement) && noOverflow(document.documentElement) && noOverflow($('baton-project-topbar')),
      'workbench overflow at '+innerWidth+'×'+innerHeight)
    const copyBtn=wbEmpty.querySelector('.ao-empty-copy-btn')
    check(copyBtn && copyBtn.classList.contains('ao-btn--primary'),'empty stage primary CTA missing')
    check(!$('topbar-open-supervisor').classList.contains('ao-btn--primary'),'topbar copy button should demote to outline during 0-task empty state')
    const guideCard=wbEmpty.querySelector('.ao-empty-guide-card')
    check(guideCard && guideCard.textContent.includes('① 已选项目') && guideCard.textContent.includes('② 复制指令发给 AI') && guideCard.textContent.includes('③ 观察进度与合入'),
      '3-step onboarding card missing')
    copyBtn.click()
    await wait(()=>window.lastCopy.includes('C:\\test\\alpha') && window.lastCopy.includes('C:\\tool') && window.lastCopy.split('\n').length===6)
    await wait(()=>document.querySelector('.ao-empty-copy-btn__label')?.textContent==='✓ 已复制 6 行')
    const step2=document.querySelectorAll('.ao-empty-step')[1]
    check(step2?.dataset.stepState==='done' && step2.textContent.includes('✓'),'step 2 did not mark done after copy')
    document.querySelector('.ao-empty-guide-card__close').click()
    check(!document.querySelector('.ao-empty-guide-card'),'3-step card did not close')
    $('nav-settings').click()
    const dialog = $('dialog')
    const action = name=>[...dialog.querySelectorAll('button')].find(b=>b.textContent===name)
    await wait(()=>dialog.open && dialog.textContent.includes('普通工单待验收时自动送质量审查'))
    $('nav-profiles').click()
    await wait(()=>action('新建执行配置'))
    action('新建执行配置').click()
    const model = dialog.querySelector('input[list="profile-models"]')
    const effort = dialog.querySelector('input[list="profile-efforts"]')
    const adapter=[...dialog.querySelectorAll('select')].find(s=>[...s.options].some(o=>o.value==='dsh'))
    check(model?.list && effort?.list && adapter,'profile editor did not render: '+window.uiErrors.join('; '))
    check([...model.list.options].some(o=>o.value==='demo-custom') && effort.list.options.length===5,'dialog options missing')
    adapter.value='dsh'
    adapter.dispatchEvent(new Event('change'))
    check([...model.list.options].some(o=>o.value==='deepseek-chat') && effort.list.options.length===4,'DSH adapter options stale')
    model.value='deepseel-custom';model.dispatchEvent(new Event('input'))
    check(dialog.textContent.includes('是否想输入') && model.value==='deepseel-custom','warning overwrote model')
    dialog.close()
    $('nav-settings').click()
    await wait(()=>dialog.open && dialog.textContent.includes('普通工单待验收时自动送质量审查'))
    const auto=[...dialog.querySelectorAll('label')].find(n=>n.textContent.includes('普通工单待验收')).querySelector('input')
    check(auto.checked && !auto.disabled,'policy switch unavailable')
    auto.click()
    check(!auto.checked,'policy switch locked')
    dialog.close()
    const payload=window.fixtureLogs[0].roles
    const switches=payload.governance.patch
    check(payload.governance.token==='key-new' && Object.keys(switches).length===3 && switches.routing===true &&
      switches.review===false && switches.autoQualityReview===false,'governance payload mismatch')
    check(payload.profiles[2].effort==='medium' && !('model' in payload.profiles[2]) && !('name' in payload.profiles[2]),'untouched model or name submitted')
    check(payload.review==='review-test' && payload.profiles.length===3 && payload.profiles[1].effort==='xhigh' &&
      payload.profiles[1].provider==='openai' && !('provider' in payload.profiles[0]),'draft payload mismatch')
    check(window.fixtureLogs[0].roles.worker==='codex'&&window.fixtureLogs[0].id==='alpha'&&!('docsEnabled' in window.fixtureLogs[0].roles),'wrong project or roles sent to IPC')
    $('project-switcher-trigger').click()
    await wait(()=>!$('project-switcher-popover').hidden)
    const focus=document.activeElement
    key(focus,'ArrowDown')
    check(focus!==document.activeElement,'popover arrow navigation stayed put')
    key(document.activeElement,'Escape')
    check($('project-switcher-popover').hidden && document.activeElement.id==='project-switcher-trigger','Escape focus did not return to pill')
    $('project-switcher-trigger').click()
    await wait(()=>!$('project-switcher-popover').hidden)
    const remove=[...$('switcher-project-list').querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='仅从列表移出 Beta')
    remove.click()
    await wait(()=>$('project-notices').textContent.includes('撤销'))
    ;[...$('project-notices').querySelectorAll('button')].find(b=>b.textContent==='撤销').click()
    await wait(()=>$('switcher-project-list').textContent.includes('Beta'))
    key(document.activeElement,'Escape')
    await wait(()=>$('project-switcher-popover').hidden && $('onboarding-window').hidden)
    let ctrlOPicks=0
    const origCtrlOPick=window.projects.pickFolder
    window.projects.pickFolder=async()=>{ctrlOPicks++;return null}
    key(document.body,'o',{ctrlKey:true})
    await wait(()=>!$('onboarding-window').hidden && ctrlOPicks===1)
    window.projects.pickFolder=origCtrlOPick
    key(document.body,'Escape')
    await wait(()=>$('onboarding-window').hidden)
    check(window.uiErrors.length===0,window.uiErrors.join('; '))
    result.textContent='PASS'
  } catch(e){result.textContent='FAIL '+e.message}
}

test('Chromium exercises reference onboarding and switcher with synthetic IPC (light and dark)',{
  skip:!process.env.AO_TEST_BROWSER,timeout:60000
},async t=>{
  const root=await rootFor(t)
  const content=new Map()
  const html=(await readFile(path.join(desktop,'index.html'),'utf8')).replace('<script defer src="renderer.js"></script>',
    '<script defer src="fixture.js"></script><script defer src="renderer.js"></script>')
    .replace('<script defer src="onboarding.js"></script>', '<script defer src="onboarding.js"></script><script defer src="actions.js"></script>')
  content.set('index.html',html)
  for(const [,asset] of html.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)) {
    if(!['fixture.js','actions.js'].includes(asset))content.set(asset,await readFile(path.join(desktop,asset),'utf8'))
  }
  for(const [,asset] of content.get('app.css').matchAll(/url\("([\w-]+\.css)"\)/g)) {
    content.set(asset,await readFile(path.join(desktop,asset),'utf8'))
  }
  for (const asset of ['m11-workspace.js','status-map.js','views/workbench-view.js','views/task-detail-drawer.js',
    'views/flow-views.css','views/inbox-watchdog.css','views/milestones-quota.css']) {
    content.set(asset,await readFile(path.join(desktop,asset),'utf8'))
  }
  content.set('fixture.js','('+uiFixtures.toString()+')()')
  content.set('actions.js','('+exerciseOnboarding.toString()+')()')
  const server=createServer((req,res)=>{
    const key=req.url.slice(1), value=content.get(key)
    if(!value){res.writeHead(404).end();return}
    const mime=key.endsWith('.css')?'text/css':key.endsWith('.js')?'text/javascript':'text/html'
    res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'}).end(value)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  for(const theme of ['light','dark']) for(const [width,height] of [[1024,640],[1340,850]]) {
    const profile=path.join(root,theme+width)
    const proc=spawn(process.env.AO_TEST_BROWSER,[
      '--headless','--disable-gpu','--disable-extensions','--disable-background-networking',
      '--no-first-run','--disable-sync','--force-device-scale-factor=1','--user-data-dir='+profile,'--window-size='+width+','+height,
      ...(theme==='dark'?['--force-dark-mode']:[]),'--virtual-time-budget=15000','--dump-dom',
      'http://127.0.0.1:'+server.address().port+'/index.html'
    ],{stdio:['ignore','pipe','pipe'],windowsHide:true,env:{...process.env,TEMP:root,TMP:root}})
    t.after(()=>{if(proc.exitCode==null&&proc.signalCode==null)proc.kill()})
    let dom='', diagnostics=''
    proc.stdout.setEncoding('utf8').on('data',c=>{dom+=c})
    proc.stderr.setEncoding('utf8').on('data',c=>{diagnostics=(diagnostics+c).slice(-2000)})
    const [status]=await once(proc,'close')
    assert.equal(status,0,diagnostics)
    assert.match(dom,new RegExp('data-theme="'+theme+'"'),theme)
    const outputPattern = new RegExp('<output id="baton-test-result">[^<]*<\\/output>')
    assert.equal(dom.match(outputPattern)?.[0] ?? diagnostics,
      '<output id="baton-test-result">PASS</output>',theme+' '+width)
  }
})
