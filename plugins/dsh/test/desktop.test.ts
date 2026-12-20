import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import adapter from '../adapter.ts'
import { model } from './model.ts'
import type { Answer } from './model.ts'
import type { AdapterEvent, Controls } from '../../../src/contracts.ts'

test('desktop SDK · native permission, file tools, two processes and durable history',
  {skip:process.platform!=='win32',timeout:100000}, async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'ao-dsh-test-'))
  t.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:3}))
  const cwd=join(tmp,'work tree'), home=join(tmp,'home')
  const repo=join(tmp,'repository')
  execFileSync('git',['init','--quiet',repo])
  execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','Fixture'])
  execFileSync('git',['-C',repo,'worktree','add','--quiet','--detach',cwd,'HEAD'])
  await mkdir(home)
  const calls:any[]=[]
  const answers:Answer[]=[
    {type:'tool_use',id:'call_w',name:'write',input:{file_path:'result.txt',content:'LOCAL_WRITTEN'}},
    {type:'tool_use',id:'call_r',name:'read',input:{file_path:'result.txt'}},
    'FIRST_OK',
    {type:'tool_use',id:'call_readonly',name:'write',input:{file_path:'denied.txt',content:'NO'}},
    'SECOND_OK',
  ]
  const server=await model(body=>{calls.push(body);return answers.shift() ?? 400})
  t.after(()=>server.close())
  const saved={...process.env}
  process.env.DEEPSEEK_BASE_URL=server.url
  process.env.DEEPSEEK_API_KEY='local-test-only'
  t.after(()=>{
    for(const k of ['DEEPSEEK_BASE_URL','DEEPSEEK_API_KEY']) {
      if (saved[k]===undefined) delete process.env[k]; else process.env[k]=saved[k]
    }
  })
  const events:AdapterEvent[]=[]
  let controls:Controls={}
  const ctx={cwd,prompt:'FIRST_TURN_FIXTURE',profile:{id:'dsh',adapter:'dsh',name:'test',home,provider:'deepseek-official',permissionMode:'workspace-write' as const},
    signal:AbortSignal.timeout(75000),bind(c:Controls){controls=c},emit(e:AdapterEvent){
      events.push(e)
      if (e.type==='approval') void controls.answer!(e.data!.requestId,'rejected')
    }}
  const first=await adapter.run(ctx).catch(e=>{
    t.diagnostic('本地模型请求数 '+calls.length+'；末尾事件 '+events.slice(-8).map(e=>e.type==='activity'?e.message:e.type).join(', '))
    throw e
  })
  assert.equal(first.text,'FIRST_OK')
  assert.equal(await readFile(join(cwd,'result.txt'),'utf8'),'LOCAL_WRITTEN')
  assert.ok(JSON.stringify(calls[2].messages).includes('LOCAL_WRITTEN'))
  const second=await adapter.run({...ctx,sessionId:first.sessionId,prompt:'SECOND_TURN_FIXTURE',profile:{...ctx.profile,permissionMode:'read-only'}})
  assert.equal(second.sessionId,first.sessionId)
  assert.equal(second.text,'SECOND_OK')
  await assert.rejects(readFile(join(cwd,'denied.txt')), {code:'ENOENT'})
  assert.ok(JSON.stringify(calls[3].messages).includes('FIRST_TURN_FIXTURE'))
  assert.ok(JSON.stringify(calls[3].messages).includes('SECOND_TURN_FIXTURE'))
  assert.ok(events.some(e=>e.data?.phase==='tool/call' && e.message==='正在调用工具 · write'))
  assert.ok(events.some(e=>e.data?.phase==='step/start' && e.message==='模型处理中'))
  assert.ok(!JSON.stringify(events).includes('local-test-only'))
})

function findTaskView(value:any):any {
  if (typeof value==='string') {
    try { return findTaskView(JSON.parse(value)) } catch { return }
  }
  if (value===null || typeof value!=='object') return
  if (typeof value.id==='string' && /^task-\d+$/.test(value.id) &&
    Number.isSafeInteger(value.revision) && typeof value.subject==='string') return value
  for (const child of Object.values(value)) {
    const found=findTaskView(child)
    if (found) return found
  }
}

test('desktop SDK · official Agent Teams create and revision update reach native task events',
  {skip:process.platform!=='win32',timeout:100000}, async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'ao-dsh-team-'))
  t.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:3}))
  const cwd=join(tmp,'project'), home=join(tmp,'home')
  await mkdir(cwd)
  await mkdir(home)
  execFileSync('git',['init','--quiet',cwd])
  execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    'commit','--allow-empty','-qm','Fixture'])

  const calls:any[]=[]
  let created:any
  let updateInput:any
  const server=await model(body=>{
    calls.push(body)
    if (calls.length===1) {
      return {type:'tool_use',id:'call_team_create',name:'team_task_create',input:{
        subject:'共享任务回归创建',description:'验证官方共享任务创建事件',write_scopes:['notes.txt'],
      }}
    }
    if (calls.length===2) {
      created=findTaskView(body.messages)
      if (!created) return 400
      updateInput={
        task_id:created.id,expected_revision:created.revision,action:'edit',subject:'共享任务回归更新',
      }
      return {type:'tool_use',id:'call_team_update',name:'team_task_update',input:updateInput}
    }
    return 'TEAM_OK'
  })
  t.after(()=>server.close())

  const saved={...process.env}
  process.env.DEEPSEEK_BASE_URL=server.url
  process.env.DEEPSEEK_API_KEY='local-team-test-only'
  t.after(()=>{
    for(const k of ['DEEPSEEK_BASE_URL','DEEPSEEK_API_KEY']) {
      if (saved[k]===undefined) delete process.env[k]; else process.env[k]=saved[k]
    }
  })

  const events:AdapterEvent[]=[]
  const result=await adapter.run({
    cwd,prompt:'TEAM_TASK_FIXTURE',
    profile:{id:'dsh-team',adapter:'dsh',name:'test',home,provider:'deepseek-official',
      permissionMode:'workspace-write' as const,agentTeams:true},
    signal:AbortSignal.timeout(80000),
    bind(){},
    emit(event:AdapterEvent){ events.push(event) },
  }).catch(error=>{
    t.diagnostic('本地模型请求数 '+calls.length+'；末尾事件 '+
      events.slice(-10).map(e=>e.type==='activity'?e.message:e.type).join(', '))
    t.diagnostic('create 返回 '+JSON.stringify(created)+'；update 参数 '+JSON.stringify(updateInput))
    throw error
  })

  assert.equal(result.text,'TEAM_OK')
  assert.ok(created,'官方 create 工具的返回值没有回到本地模型')
  assert.equal(created.id,'task-1')
  assert.equal(created.revision,1)
  assert.equal(created.subject,'共享任务回归创建')
  const declared=(calls[0].tools??[]).map((tool:any)=>tool.name??tool.function?.name)
  for (const name of ['team_task_create','team_task_list','team_task_get','team_task_update']) {
    assert.ok(declared.includes(name),'本地模型未收到工具 '+name)
  }
  assert.ok(JSON.stringify(calls[0]).includes('Agent Teams is available in this session'))

  const mode=events.find(e=>e.data?.source==='team/mode')
  assert.equal(mode?.data?.nativeTeamMode?.enabled,true)
  const tasks=events.filter(e=>e.data?.source==='team/task').map(e=>e.data!.nativeTeamTask)
  assert.deepEqual(tasks.map(task=>({id:task.id,revision:task.revision,title:task.title,status:task.status})),[
    {id:'task-1',revision:1,title:'共享任务回归创建',status:'pending'},
    {id:'task-1',revision:2,title:'共享任务回归更新',status:'pending'},
  ])
  assert.ok(tasks.every(task=>task.id===created.id))
  assert.ok(!JSON.stringify(events).includes('local-team-test-only'))
})

