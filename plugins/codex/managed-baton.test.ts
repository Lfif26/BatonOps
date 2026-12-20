import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runNative, assertOfficialRoute } from './adapter.ts'
import { defaults, Store } from '../../src/store.ts'
import { git } from '../../src/git.ts'

const fixture = `
const {createInterface}=require('node:readline'),fs=require('node:fs'),path=require('node:path')
const sid=path.basename(process.cwd()),tid='t-native',model=process.argv[2],bad=process.argv[3]==='bad'
const send=p=>process.stdout.write(JSON.stringify(p)+'\\n'),ack=(id,result)=>send({id,result})
const call=(id,tool,args,extra={})=>send({id,method:'item/tool/call',params:{threadId:sid,turnId:tid,callId:'native-'+id,namespace:null,tool,arguments:args,...extra}})
createInterface({input:process.stdin}).on('line',line=>{
 const p=JSON.parse(line)
 fs.appendFileSync('frames',JSON.stringify(p)+'\\n')
 if(p.method==='initialize')return ack(p.id,{})
 if(p.method==='config/read')return ack(p.id,{config:{model_provider:'local',openai_base_url:bad?'http://localhost:9999/v1':null}})
 if(p.method==='thread/start')return ack(p.id,{model,modelProvider:'openai',thread:{id:sid,cwd:process.cwd()}})
 if(p.method==='turn/start') {
   ack(p.id,{turn:{id:tid}})
   call(701,'baton_status',{});call(702,'baton_create_draft',{title:'new',prompt:'work',acceptance:'check'})
   call(703,'baton_status',{}, {threadId:'another-thread'});call(704,'baton_create_draft',{project:'foreign'})
   call(705,'baton_status',{}, {turnId:'stale'})
 }
 if(p.id===705 && !p.method) {
   send({method:'item/completed',params:{threadId:sid,turnId:tid,item:{id:'a',type:'agentMessage',text:'done',phase:'final_answer'}}})
   send({method:'turn/completed',params:{threadId:sid,turn:{id:tid,status:'completed'}}})
 }
})
`
for(const model of ['gpt-6.2-sol','gpt-6.3-astra'])test('native Codex supervisor sends '+model+' / max, two bounded tools and rejects wrong thread/turn',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cb-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}))
  await writeFile(join(dir,'fake.cjs'),fixture)
  const calls:string[]=[]
  const ctx={cwd:dir,prompt:'fixture',profile:{...defaults.find(p=>p.model===model)!,isolatedEnvironment:true,bin:process.execPath},
    signal:new AbortController().signal,emit(){},bind(){},managedBaton:(_sid:string,_id:string,name:string)=>{calls.push(name);return {ok:name}}}
  const r=await runNative(ctx,undefined,[join(dir,'fake.cjs'),model,'ok'])
  assert.equal(r.text,'done')
  const frames=(await readFile(join(dir,'frames'),'utf8')).trim().split('\n').map(x=>JSON.parse(x))
  const req=(m:string)=>frames.find(p=>p.method===m).params
  assert.equal(req('initialize').capabilities.experimentalApi,true)
  assert.equal(req('thread/start').model,model);assert.equal(req('thread/start').modelProvider,'openai')
  assert.equal(req('thread/start').sandbox,'workspace-write');assert.equal(req('thread/start').approvalPolicy,'on-request')
  assert.deepEqual(req('thread/start').dynamicTools.map((x:any)=>[x.type,x.name]),[['function','baton_status'],['function','baton_create_draft']])
  assert.equal(req('turn/start').effort,'max')
  assert.deepEqual(calls,['baton_status','baton_create_draft'])
  const result=(id:number)=>frames.find(p=>p.id===id&&!p.method)
  assert.equal(result(702).result.contentItems[0].type,'inputText')
  assert.equal(result(702).result.success,true);assert.ok(result(703).error)
  assert.equal(result(704).result.success,false);assert.ok(result(705).error)
})
test('explicit official profile fails before any model turn on nonofficial route',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cb-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}))
  await writeFile(join(dir,'fake.cjs'),fixture)
  const profile={...defaults.find(p=>p.model==='gpt-6.2-sol')!,isolatedEnvironment:true,bin:process.execPath}
  await assert.rejects(runNative({cwd:dir,prompt:'unused',profile,signal:new AbortController().signal,emit(){},bind(){}},
    undefined,[join(dir,'fake.cjs'),profile.model,'bad']),/没有发送任务/)
  assert.ok(!(await readFile(join(dir,'frames'),'utf8')).includes('thread/start'))
  for(const badEnv of [
    {OPENAI_BASE_URL:'https://somewhere.invalid/v1'},
    {openai_base_url:'http://127.0.0.1:10100/v1'},
    {OpenAI_Api_Base:'https://proxy.invalid/v1'},
    {chatgpt_base_url:'https://mirror.invalid/backend-api'}
  ]) assert.throws(()=>assertOfficialRoute({},badEnv),/没有发送任务/)
  assert.throws(()=>assertOfficialRoute([],{}),/无法确认/)
  for(const badConfig of [
    {model_providers:'bad'},
    {model_providers:{openai:'bad'}},
    {model_providers:{openai:{query_params:{x:'1'}}}},
    {model_providers:{openai:{requires_openai_auth:false}}},
    {model_providers:{openai:{env_key:'CUSTOM_KEY'}}}
  ]) assert.throws(()=>assertOfficialRoute(badConfig,{}),/没有发送任务/)
  // Legacy gpt-6.2-astra profiles still enforce official route checks.
  const legacyAstra={id:'codex-62-astra-max',name:'legacy',adapter:'codex',provider:'openai',model:'gpt-6.2-astra',
    effort:'max',permissionMode:'workspace-write',isolatedEnvironment:true,bin:process.execPath}
  await assert.rejects(runNative({cwd:dir,prompt:'unused',profile:legacyAstra,signal:new AbortController().signal,emit(){},bind(){}},
    undefined,[join(dir,'fake.cjs'),legacyAstra.model,'bad']),/没有发送任务/)
  // P1-03: padded provider/model values still enforce official route checks on both start and resume.
  const paddedAstra={id:'codex-63-astra-max',name:'padded',adapter:'codex',provider:' openai ',model:' gpt-6.3-astra ',
    effort:'max',permissionMode:'workspace-write',isolatedEnvironment:true,bin:process.execPath}
  await assert.rejects(runNative({cwd:dir,prompt:'unused',profile:paddedAstra,signal:new AbortController().signal,emit(){},bind(){}},
    undefined,[join(dir,'fake.cjs'),'gpt-6.3-astra','bad']),/没有发送任务/)
  await assert.rejects(runNative({cwd:dir,prompt:'unused',profile:paddedAstra,sessionId:'t1',signal:new AbortController().signal,emit(){},bind(){}},
    undefined,[join(dir,'fake.cjs'),'gpt-6.3-astra','bad']),/没有发送任务/)
  const framesAfterPadded=await readFile(join(dir,'frames'),'utf8')
  assert.ok(!framesAfterPadded.includes('thread/start') && !framesAfterPadded.includes('thread/resume'))
})
test('Codex presets seed both fresh and previously saved lists without overwriting or resurrecting edits',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cp-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}))
  git(dir,['init','-b','main'])
  let s=new Store(dir)
  try{
    const names=s.profiles().map(p=>p.id)
    assert.equal(names[0],'codex');assert.ok(names.includes('codex-62-sol-max')&&names.includes('codex-63-astra-max'))
    assert.equal(s.profiles().find(p=>p.id==='codex-63-astra-max')?.model,'gpt-6.3-astra')
    s.set('profiles',[{id:'custom',name:'me'},{id:'codex-62-sol-max',name:'my own',model:'other'}])
    s.set('defaultProfileId','custom')
    s.db.prepare('DELETE FROM config WHERE key=?').run('migration.codexOfficialPresets.v2')
  } finally {s.db.close()}
  s=new Store(dir)
  try{assert.deepEqual(s.profiles().map(p=>p.id),['custom','codex-62-sol-max','codex-63-astra-max'])
    assert.equal(s.profiles()[1].model,'other');assert.equal(s.get('defaultProfileId'),'custom')
    s.set('profiles',s.profiles().filter(p=>p.id!=='codex-63-astra-max'))
  }finally{s.db.close()}
  s=new Store(dir);try{assert.equal(s.profiles().length,2)}finally{s.db.close()}
})
