import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { setImmediate as settle } from 'node:timers/promises'
import { Registry } from '../src/registry.ts'
import { Core } from '../src/core.ts'
import { prepareState,git } from '../src/git.ts'
import { projectLease } from '../src/ownership.ts'

const makeRoot=()=>mkdtempSync(path.join(tmpdir(),'ao-recovery-'))
test('第二个服务和独立进程都不能持有同一项目；释放后可重新打开',()=>{
  const root=makeRoot()
  const first=projectLease(root)
  try{
    assert.throws(()=>projectLease(root),/已有调度实例/)
    const module=new URL('../src/ownership.ts',import.meta.url).href
    const script="import {projectLease} from "+JSON.stringify(module)+";try{projectLease(process.argv[1]).close();process.exitCode=2}catch{process.exitCode=0}"
    const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',script,root],{windowsHide:true})
    assert.equal(child.status,0)
  } finally{first.close()}
  projectLease(root).close()
})
test('过期审批与后一次取消独立；显式选择原执行时沿用原会话和工作树',async()=>{
  const root=makeRoot()
  git(root,['init','-b','main']);git(root,['config','user.name','AO Test']);git(root,['config','user.email','fixture@localhost'])
  writeFileSync(path.join(root,'README.md'),'test');git(root,['add','README.md']);git(root,['commit','-m','base'])
  const a=new Core(root);const t=await a.request('task.create',{title:'task',prompt:'original instructions',acceptance:'check'})
  const cwd=path.join(prepareState(root),'worktrees','A-first')
  git(root,['worktree','add','-b','ao/a-first',cwd,'HEAD'])
  const base=git(root,['rev-parse','HEAD']), profile=a.profile('dsh')
  for(const [attempt,run,status] of [['A-first','R-first','waiting_user'],['A-second','R-second','cancelled']]){
    a.store.db.prepare('INSERT INTO attempts VALUES(?,?,NULL,?)').run(attempt,t.id,new Date().toISOString())
    a.store.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,base,branch,target,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(run,t.id,attempt,status,JSON.stringify(profile),'session-'+run,cwd,base,'ao/a-first','main','1','1')
  }
  a.store.db.prepare('INSERT INTO requests VALUES(?,?,?)').run('R-first','old','{}')
  a.store.event('approval','请求运行测试',t.id,'R-first',{requestId:'old',command:'npm test'})
  a.store.markTask(t.id,'cancelled');a.store.db.close()
  const registry=new Registry()
  registry.modules.set('dsh',{id:'dsh',title:'Fixture',probe:async()=>({available:true,capabilities:[]}),async run(ctx){
    assert.equal(ctx.sessionId,'session-R-first');assert.equal(ctx.cwd,cwd)
    assert.equal(ctx.prompt.split('\n\n',1)[0],'report only')
    assert.match(ctx.prompt,/^同树恢复 · 增量上下文$/m)
    return {sessionId:ctx.sessionId,text:'delivered'}
  }})
  const b=new Core(root,registry)
  assert.equal(b.store.task(t.id).status,'cancelled')
  assert.equal(b.store.run('R-second').status,'cancelled');assert.equal(b.store.run('R-first').status,'lost')
  assert.equal(b.store.db.prepare('SELECT count(*) AS n FROM requests').get()?.n,0)
  b.store.transaction(()=>{ for(let i=0;i<200;i++) b.store.event('activity','step/start',t.id,'R-second') })
  const history=b.snapshot().events
  assert.ok(history.some(e=>e.type==='approval' && e.data.command==='npm test'))
  assert.ok(history.some(e=>e.type==='request.expired' && e.data.requestId==='old'))
  assert.equal(new Set(history.map(e=>e.seq)).size,history.length)
  await assert.rejects(b.request('run.answer',{id:'R-first',requestId:'old',value:'allowed-once'}))
  await b.request('task.resume',{id:t.id,fromRunId:'R-first',text:'report only'})
  await settle()
  const resumed=b.store.latest(t.id)
  assert.equal(resumed.resumedFrom,'R-first');assert.equal(resumed.attemptId,'A-first')
  assert.equal(resumed.status,'succeeded',resumed.error??undefined);assert.equal(b.store.run('R-second').status,'cancelled')
  b.store.db.close()
})
