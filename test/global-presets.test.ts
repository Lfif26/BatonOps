import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { globalPresetState, saveGlobalPreset } from '../src/global-presets.ts'
import { runNative } from '../plugins/codex/adapter.ts'
import type { RunContext } from '../src/contracts.ts'

function project(prefix='ao-preset') {
  const dir=mkdtempSync(path.join(tmpdir(),prefix+'-'))
  git(dir,['init','-b','main'])
  git(dir,['config','user.name','AO Preset'])
  git(dir,['config','user.email','preset@localhost'])
  writeFileSync(path.join(dir,'README.md'),'preset\n')
  mkdirSync(path.join(dir,'packages','app'),{recursive:true})
  writeFileSync(path.join(dir,'packages','app','README.md'),'subdir\n')
  git(dir,['add','.']);git(dir,['commit','-m','baseline'])
  return dir
}

function registry(run:(ctx:RunContext)=>Promise<{text:string,sessionId?:string}> = async()=>({text:'ok'})) {
  const plugins=new Registry()
  plugins.modules.set('dsh',{id:'dsh',title:'Test',probe:async()=>({available:true,capabilities:[]}),run})
  return plugins
}

function globalFile(t:any) {
  const file=path.join(mkdtempSync(path.join(tmpdir(),'ao-shared-')),'presets.json')
  const previous=process.env.AO_GLOBAL_PRESETS
  process.env.AO_GLOBAL_PRESETS=file
  t.after(()=>{if(previous===undefined)delete process.env.AO_GLOBAL_PRESETS;else process.env.AO_GLOBAL_PRESETS=previous})
  return file
}

async function wait(core:Core,taskId:string,status:string) {
  for(let i=0;i<160;i++) {
    const task=core.store.task(taskId)
    if(task.status===status)return task
    if(task.status==='failed')throw new Error(core.store.latest(taskId).error)
    await delay(25)
  }
  throw new Error('等待 '+status+' 超时')
}

test('两个临时 Git 项目可保存、选用并独立编辑共享预设', async t => {
  const file=globalFile(t)
  assert.equal(existsSync(file),false)
  const coreA=new Core(project('ao-preset-a'),registry()), coreB=new Core(project('ao-preset-b'),registry())
  t.after(()=>{try{coreA.store.db.close()}catch{};try{coreB.store.db.close()}catch{}})

  const before=await coreA.request('presets.state',{})
  assert.deepEqual(before,{revision:0,presets:[]})
  assert.equal(existsSync(file),false)

  await coreA.request('profile.save',{id:'shared-source',name:'DS 共享源',adapter:'dsh',model:'deepseek-flash',effort:'max',
    permissionMode:'workspace-write',timeoutMs:120000,maxConcurrency:2,roleId:'worker',workdir:'packages/app',agentTeams:true,
    bin:'C:/Tools/dsh.exe',home:'C:/\x55sers/alice/.dsh',provider:'deepseek-official'})
  const saved=await coreA.request('presets.save',{sourceProfileId:'shared-source',id:'ds-shared',name:'DS 共享预设'})
  assert.equal(saved.id,'ds-shared')
  assert.equal(saved.revision,1)

  const stored=JSON.parse(readFileSync(file,'utf8'))
  assert.equal(stored.revision,1)
  const preset=stored.presets[0]
  assert.equal(preset.model,'deepseek-flash')
  assert.equal(preset.effort,'max')
  assert.equal(preset.permissionMode,'workspace-write')
  assert.equal(preset.timeoutMs,120000)
  assert.equal(preset.maxConcurrency,2)
  assert.equal(preset.roleId,'worker')
  assert.equal(preset.workdir,'packages/app')
  assert.equal(preset.adapterFields.agentTeams,true)
  assert.equal(preset.provider,'deepseek-official')
  for(const key of ['bin','home','apiKey','token','cookie','account']) assert.equal(preset[key],undefined,key)
  assert.ok(JSON.stringify(stored).includes('packages/app'))
  assert.ok(!JSON.stringify(stored).includes('C:/Tools'))
  assert.ok(!JSON.stringify(stored).includes('C:/Users'))

  const adopted=await coreB.request('profile.adoptGlobal',{presetId:'ds-shared',expectedRevision:1,id:'ds-local',name:'DS 本地'})
  assert.equal(adopted.id,'ds-local')
  assert.equal(adopted.model,'deepseek-flash')
  assert.equal(adopted.adoptedFrom.revision,1)
  const localB=coreB.store.profiles().find(profile=>profile.id==='ds-local')!
  assert.equal(localB.revision,1)
  assert.equal(localB.agentTeams,true)
  assert.equal(localB.workdir,'packages/app')
  assert.equal(localB.bin,undefined)
  assert.equal(localB.home,undefined)
  assert.equal(localB.provider,'deepseek-official')
  assert.equal(adopted.provider,'deepseek-official')

  const task=await coreA.request('task.create',{title:'快照',prompt:'记录配置',acceptance:'核对',profileId:'shared-source'})
  await coreA.request('task.dispatch',{id:task.id})
  await wait(coreA,task.id,'review')
  const run=coreA.store.latest(task.id)
  assert.equal(run.profile.model,'deepseek-flash')

  const globalBefore=readFileSync(file,'utf8')
  await coreA.request('profile.save',{id:'shared-source',model:'next-model',expectedRevision:1})
  await coreB.request('profile.save',{id:'ds-local',model:'other-model',effort:'low',expectedRevision:1})
  assert.equal(coreA.store.profiles().find(profile=>profile.id==='shared-source')!.model,'next-model')
  assert.equal(coreB.store.profiles().find(profile=>profile.id==='ds-local')!.model,'other-model')
  assert.equal(coreB.store.profiles().find(profile=>profile.id==='ds-local')!.effort,'low')
  assert.equal(readFileSync(file,'utf8'),globalBefore)
  assert.equal(coreA.store.run(run.id).profile.model,'deepseek-flash')
})

test('同名、旧修订与本地冲突可见，旧库可直接打开', async t => {
  globalFile(t)
  const rootA=project('ao-preset-c'), rootB=project('ao-preset-d')
  const coreA=new Core(rootA,registry()), coreB=new Core(rootB,registry())
  t.after(()=>{try{coreA.store.db.close()}catch{};try{coreB.store.db.close()}catch{}})
  await coreA.request('profile.save',{id:'source',name:'源配置',adapter:'dsh',model:'deepseek-flash',effort:'max'})
  await coreA.request('presets.save',{sourceProfileId:'source',id:'shared-one',name:'通用'})
  await assert.rejects(coreA.request('presets.save',{sourceProfileId:'source',id:'shared-two',name:'通用'}),/同名/)
  await assert.rejects(coreA.request('presets.save',{sourceProfileId:'source',id:'shared-one',name:'通用',expectedRevision:0}),/修订|版本/)
  const updated=await coreA.request('presets.save',{sourceProfileId:'source',id:'shared-one',name:'通用',expectedRevision:1})
  assert.equal(updated.revision,2)

  await assert.rejects(coreB.request('profile.adoptGlobal',{presetId:'shared-one',expectedRevision:1,id:'b-one',name:'通用'}),/更新|修订/)
  await coreB.request('profile.adoptGlobal',{presetId:'shared-one',expectedRevision:2,id:'b-one',name:'通用'})
  await coreB.request('profile.save',{id:'b-two',name:'另一个',adapter:'dsh',model:'deepseek-flash'})
  await assert.rejects(coreB.request('profile.adoptGlobal',{presetId:'shared-one',expectedRevision:2,id:'b-three',name:'另一个'}),/同名/)
  await assert.rejects(coreB.request('profile.adoptGlobal',{presetId:'shared-one',expectedRevision:2,id:'b-one',name:'B 一'}),/ID/)

  const localBefore=coreB.store.profiles().find(profile=>profile.id==='b-one')!
  const globalAgain=await coreA.request('presets.save',{sourceProfileId:'source',id:'shared-one',name:'通用',expectedRevision:2})
  assert.equal(globalAgain.revision,3)
  assert.equal(coreB.store.profiles().find(profile=>profile.id==='b-one')!.revision,localBefore.revision)
  assert.equal(coreB.store.profiles().find(profile=>profile.id==='b-one')!.model,'deepseek-flash')

  const profileIds=coreB.store.profiles().map(profile=>profile.id).sort()
  coreB.store.db.close()
  const reopened=new Core(rootB,registry())
  t.after(()=>{try{reopened.store.db.close()}catch{}})
  assert.deepEqual(reopened.store.profiles().map(profile=>profile.id).sort(),profileIds)
  assert.equal((await reopened.request('presets.state',{})).presets[0].revision,3)
})

test('只读上限、角色与适配器校验仍作用于选用', async t => {
  globalFile(t)
  const seen:string[]=[]
  const run=async(ctx:RunContext)=>{seen.push(ctx.profile.permissionMode!);return {text:'ok'}}
  const coreA=new Core(project('ao-preset-e'),registry(run)), coreB=new Core(project('ao-preset-f'),registry(run))
  t.after(()=>{try{coreA.store.db.close()}catch{};try{coreB.store.db.close()}catch{}})
  await coreA.request('role.save',{id:'custom-a',title:'自定义 A',prompt:'A 项目角色提示词'})
  await coreA.request('profile.save',{id:'role-source',name:'角色配置',adapter:'dsh',model:'deepseek-flash',effort:'max',permissionMode:'workspace-write',roleId:'custom-a'})
  await coreA.request('presets.save',{sourceProfileId:'role-source',id:'role-shared',name:'角色共享'})

  await assert.rejects(coreB.request('profile.adoptGlobal',{presetId:'role-shared',expectedRevision:1,id:'role-local',name:'角色本地'}),/未找到角色/)
  await coreB.request('role.save',{id:'custom-a',title:'自定义 B',prompt:'B 项目角色提示词'})
  await coreB.request('project.settings',{permissionMode:'read-only'})
  const adopted=await coreB.request('profile.adoptGlobal',{presetId:'role-shared',expectedRevision:1,id:'role-local',name:'角色本地'})
  assert.equal(adopted.roleId,'custom-a')
  assert.equal(coreB.store.profiles().find(profile=>profile.id==='role-local')!.permissionMode,'workspace-write')
  assert.equal(coreB.profile('role-local').permissionMode,'read-only')
  const task=await coreB.request('task.create',{title:'只读执行',prompt:'核对',acceptance:'核对',profileId:'role-local'})
  await coreB.request('task.dispatch',{id:task.id})
  await wait(coreB,task.id,'review')
  assert.deepEqual(seen,['read-only'])
  assert.equal(coreB.store.latest(task.id).profile.permissionMode,'read-only')

  await coreB.request('plugins.set',{id:'dsh',enabled:false})
  await assert.rejects(coreB.request('profile.adoptGlobal',{presetId:'role-shared',expectedRevision:1,id:'role-two',name:'角色二'}),/未安装|未启用|适配器/)
})

test('并发保存不丢修订，只读不会创建全局位置', async t => {
  const file=path.join(mkdtempSync(path.join(tmpdir(),'ao-shared-race-')),'nested','presets.json')
  const previous=process.env.AO_GLOBAL_PRESETS
  process.env.AO_GLOBAL_PRESETS=file
  t.after(()=>{if(previous===undefined)delete process.env.AO_GLOBAL_PRESETS;else process.env.AO_GLOBAL_PRESETS=previous})
  assert.deepEqual(globalPresetState(),{revision:0,presets:[]})
  assert.equal(existsSync(path.dirname(file)),false)

  const moduleUrl=pathToFileURL(path.resolve(import.meta.dirname,'../src/global-presets.ts')).href
  const runChild=(preset:any)=>new Promise<{ok:boolean,error:string}>((resolve,reject)=>{
    const code='import {saveGlobalPreset} from '+JSON.stringify(moduleUrl)+'; saveGlobalPreset('+JSON.stringify(preset)+')'
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',code],
      {env:{...process.env,AO_GLOBAL_PRESETS:file},stdio:['ignore','ignore','pipe'],windowsHide:true})
    let error=''
    child.stderr.on('data',chunk=>error+=chunk)
    child.once('error',reject)
    child.once('exit',code=>resolve({ok:code===0,error}))
  })

  const unique=Array.from({length:6},(_,index)=>({id:'p'+index,name:'预设 '+index,adapter:'dsh',model:'m'+index,effort:'max'}))
  const results=await Promise.all(unique.map(preset=>runChild(preset)))
  assert.deepEqual(results.map(item=>item.ok),[true,true,true,true,true,true])
  const state=globalPresetState()
  assert.equal(state.revision,6)
  assert.deepEqual(new Set(state.presets.map(preset=>preset.id)),new Set(unique.map(preset=>preset.id)))

  const same=await Promise.all([
    runChild({id:'same',name:'并发同名',adapter:'dsh'}),
    runChild({id:'same',name:'并发同名',adapter:'dsh'})
  ])
  assert.equal(same.filter(item=>item.ok).length,1)
  assert.equal(same.filter(item=>!item.ok).length,1)
  assert.match(same.find(item=>!item.ok)!.error,/已存在|修订/)
})

test('旧版数据库只需打开即可继续使用并读取共享预设', async t => {
  globalFile(t)
  const root=project('ao-preset-legacy')
  const state=path.join(root,'.ao')
  mkdirSync(state,{recursive:true})
  const old=new DatabaseSync(path.join(state,'state.sqlite'))
  old.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  old.prepare('INSERT INTO config VALUES(?,?)').run('profiles',JSON.stringify([
    {id:'legacy',name:'旧配置',adapter:'dsh',model:'deepseek-flash',effort:'max'}
  ]))
  old.prepare('INSERT INTO config VALUES(?,?)').run('defaultProfileId',JSON.stringify('legacy'))
  old.close()

  const core=new Core(root,registry())
  t.after(()=>{try{core.store.db.close()}catch{}})
  assert.equal(core.store.profiles().find(profile=>profile.id==='legacy')?.model,'deepseek-flash')
  assert.equal(core.defaultProfileId(),'legacy')
  assert.deepEqual(await core.request('presets.state',{}),{revision:0,presets:[]})
  assert.equal(core.store.tasks().length,0)
})

test('Codex 自动审批方式可保存到共享预设并在其他项目选用', async t => {
  const file = globalFile(t)
  const coreA = new Core(project('ao-preset-auto-a'), registry())
  const coreB = new Core(project('ao-preset-auto-b'), registry())
  t.after(() => {try{coreA.store.db.close()}catch{};try{coreB.store.db.close()}catch{}})

  await coreA.request('profile.save', {id: 'codex-auto-source', name: 'Codex 自动审批', adapter: 'codex',
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'})
  await coreA.request('presets.save', {sourceProfileId: 'codex-auto-source', id: 'codex-auto-shared', name: 'Codex 自动审批共享'})
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(stored.presets[0].approvalsReviewer, 'auto_review')

  const adopted = await coreB.request('profile.adoptGlobal', {presetId: 'codex-auto-shared', expectedRevision: 1,
    id: 'codex-auto-local', name: 'Codex 自动审批本地'})
  assert.equal(adopted.approvalsReviewer, 'auto_review')
  assert.equal(coreB.store.profiles().find(profile => profile.id === 'codex-auto-local')?.approvalsReviewer, 'auto_review')
})

test('旧共享文件无 provider 仍可采用；非法标识和私有字段不进入本地配置', async t => {
  const file=globalFile(t), core=new Core(project(),registry())
  t.after(()=>core.store.db.close())
  const legacy={id:'legacy-ds',name:'旧版共享',adapter:'dsh',model:'deepseek-flash',revision:2,updatedAt:''}
  const invalid=['C:\\fixture','/tmp/fixture','foo bar','abc\n123','openai\t','name=value','\x73k-fixture-only',false]
  for(const provider of invalid) assert.throws(()=>saveGlobalPreset({...legacy,provider}),/provider/)
  assert.equal(existsSync(file),false)
  const entries=invalid.map((provider,i)=>({...legacy,id:'invalid-'+i,name:'污染 '+i,provider,
    bin:'fixture-bin',home:'fixture-home',apiKey:'fixture-key',token:'fixture-token',cookie:'fixture-cookie',
    adapterFields:{agentTeams:true,provider:false,home:true,token:true,privateName:'private'}}))
  writeFileSync(file,JSON.stringify({version:1,revision:9,presets:[legacy,...entries]}))
  const before=readFileSync(file,'utf8')
  const state=await core.request('presets.state',{})
  assert.equal(state.revision,9)
  assert.deepEqual(state.presets[0],legacy)
  assert.equal(state.presets.length,entries.length+1)
  for(const preset of state.presets) {
    if(preset.id!==legacy.id) assert.deepEqual(preset.adapterFields,{agentTeams:true})
    const adopted=await core.request('profile.adoptGlobal',{presetId:preset.id,expectedRevision:2})
    const local=core.store.profiles().find(p=>p.id===preset.id)!
    assert.equal(local.model,legacy.model)
    for(const item of [preset,adopted,local]) {
      for(const key of ['provider','bin','home','apiKey','token','cookie','privateName']) assert.ok(!Object.hasOwn(item,key),key)
    }
  }
  assert.equal(readFileSync(file,'utf8'),before)
})

test('跨项目采用的官方 Codex 配置在实际派发时于 config/read 拒绝非官方线路', async t => {
  const file=globalFile(t), dir=path.dirname(file)
  const fixture=path.join(dir,'route.cjs'), log=path.join(dir,'methods.txt')
  writeFileSync(fixture,[
    "const fs=require('node:fs'),readline=require('node:readline')",
    "readline.createInterface({input:process.stdin}).on('line',line=>{",
    "  const {id,method}=JSON.parse(line)",
    "  fs.appendFileSync(process.argv[2],method+'\\n')",
    "  if(id===undefined)return",
    "  const result=method==='config/read'?{config:{openai_base_url:'https://fixture.invalid/v1'}}:{}",
    "  process.stdout.write(JSON.stringify({id,result})+'\\n')",
    "})"
  ].join('\n'))
  const plugins=registry(), seen:string[]=[]
  plugins.modules.set('codex',{id:'codex',title:'Fixture',probe:async()=>({available:true,capabilities:[]}),
    run:async ctx=>{
      seen.push(ctx.profile.provider!)
      return runNative({...ctx,profile:{...ctx.profile,isolatedEnvironment:true,bin:process.execPath}},undefined,[fixture,log])
    }})
  const a=new Core(project('ao-route-a'),registry()), b=new Core(project('ao-route-b'),plugins)
  t.after(()=>{a.store.db.close();b.store.db.close()})
  const source=await a.request('profile.save',{id:'route-source',name:'官方源',adapter:'codex',provider:' openai ',
    model:'gpt-6.3-astra',bin:'C:/fixture/cli',home:'C:/fixture/home',apiKey:'fixture-key',token:'fixture-token',cookie:'fixture-cookie'})
  const saved=await a.request('presets.save',{sourceProfileId:source.id,id:'route-shared'})
  const disk=JSON.parse(readFileSync(file,'utf8')).presets[0]
  const shared=(await b.request('presets.state',{})).presets[0]
  const adopted=await b.request('profile.adoptGlobal',{presetId:shared.id,expectedRevision:shared.revision,id:'route-local'})
  const view=(await b.request('profiles.state',{})).profiles.find((p:any)=>p.id===adopted.id)
  assert.equal(source.provider,'openai')
  for(const item of [saved,disk,shared,adopted,view,b.profile(adopted.id)]) {
    assert.equal(item.provider,'openai')
    assert.equal(item.model,'gpt-6.3-astra')
    for(const key of ['bin','home','apiKey','token','cookie']) assert.ok(!Object.hasOwn(item,key),key)
  }
  const task=await b.request('task.create',{title:'线路校验',prompt:'不应发送',acceptance:'拒绝',profileId:adopted.id})
  await b.request('task.dispatch',{id:task.id})
  await wait(b,task.id,'failed')
  const run=b.store.latest(task.id)
  assert.equal(run.profile.provider,'openai')
  assert.deepEqual(seen,['openai'])
  assert.match(run.error,/官方线路.*没有发送任务/)
  const methods=readFileSync(log,'utf8').trim().split('\n')
  assert.deepEqual(methods.filter(m=>m!=='initialized'),['initialize','config/read'])
})
