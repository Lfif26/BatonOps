import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { execFileSync } from 'node:child_process'
import { Core } from '../src/core.ts'
import { buildProjectBrief, buildWorkerPrompt } from '../src/project-brief.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { buildSnapshotSummary } from '../src/snapshot-summary.ts'

const marker=randomUUID()
const old=['## 里程碑进度','',
  '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| M01 | 一 | 已验收 | 原文 |  | T-a |',
  '| M02 | '+marker+' | 待开始 |  |  | T-b |',''].join('\n')

async function fixture(t:TestContext,external=true) {
  const root=fs.mkdtempSync(path.join(tmpdir(),'ao-m19-'))
  fs.rmdirSync(root)
  await initializePublication(root)
  let core=new Core(root)
  const file=path.join(root,'docs/开发计划.md')
  if(external) {
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,old)
  }
  t.after(()=>{
    core.store.db.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  return {root,file,core,read:()=>fs.readFileSync(file,'utf8'),
    reopen(){core.store.db.close();return core=new Core(root)},
    rpc:(action:string,p:any={}):Promise<any>=>core.request('milestones.'+action,p)}
}

test('review 只冻结计划写入，展示和引用登记不改工作树',async t=>{
  const {core,rpc,file,read}=await fixture(t)
  const s=core.store
  s.db.prepare("INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('T-review','历史','p','a','codex','[]','review',0,new Date().toISOString(),'worker')
  const snapshot=()=>[read(),fs.statSync(file,{bigint:true}).mtimeNs,fs.readdirSync(path.dirname(file)),fs.statSync(path.dirname(file),{bigint:true}).mtimeNs]
  const before=snapshot()
  await assert.rejects(rpc('init'),/冻结/)
  for(const mode of ['copy_to_managed','managed_sections'])
    await assert.rejects(rpc('adopt',{mode,ids:['M01']}),/冻结/)
  for(const mode of ['readonly_display','reference_only']){
    s.set('frozen',true)
    await assert.rejects(rpc('adopt',{mode}),/冻结/)
    s.set('frozen',false)
    await assert.rejects(rpc('adopt',{mode,permissionMode:'read-only'}),/只读/)
    await assert.rejects(rpc('adopt',{mode,expectedRevision:99}),/版本/)
    await rpc('adopt',{mode})
    assert.equal((await rpc('state')).ownership.status,mode)
    assert.deepEqual(snapshot(),before)
  }
})

test('受限态在快照、摘要、增量、项目导览和模型输入中不打开计划',async t=>{
  const {core,file,root,rpc}=await fixture(t)
  const open=fs.openSync, read=fs.readFileSync
  let hits=0
  const watch=(name:unknown)=>{if(typeof name==='string'&&path.resolve(name)===file) hits++}
  fs.openSync=(name,...args)=>{watch(name);return open(name,...args)}
  fs.readFileSync=((name:any,options:any)=>{watch(name);return read(name,options)}) as typeof read
  syncBuiltinESMExports()
  try {
    await assert.rejects(rpc('init'))
    for(const status of ['external_unapproved','reference_only','recovery_required','absent']) {
      if(status==='reference_only') await rpc('adopt',{mode:status})
      if(status==='recovery_required') fs.writeFileSync(file+'.ao.lock','')
      if(status==='absent'){fs.unlinkSync(file+'.ao.lock');fs.unlinkSync(file)}
      const full=core.snapshot(), summary:any=await core.request('snapshot.summary')
      const delta:any=await core.request('snapshot.delta')
      for(const model of [full.milestones,summary.milestones,delta.summary.milestones,await rpc('state')]) {
        assert.equal(model.ownership.status,status)
        assert.deepEqual(Object.keys(model),['ownership'])
      }
      const brief=buildProjectBrief({cwd:root,planOwnership:full.milestones.ownership})
      if(status==='external_unapproved') assert.equal(buildProjectBrief({cwd:root}).milestones?.ownership.status,status)
      const prompt=buildWorkerPrompt({cwd:root,brief,mode:'new',task:{id:'T-a',title:'test',prompt:'p',acceptance:'a'}})
      const projected=buildSnapshotSummary({tasks:[],runs:[],milestones:{...full.milestones,stages:[marker],groups:[marker]}})
      assert.ok(!JSON.stringify({full,summary,delta,brief,prompt,projected}).includes(marker))
    }
    assert.equal(hits,0)
  } finally {fs.openSync=open;fs.readFileSync=read;syncBuiltinESMExports()}
})

for(const mode of ['reference_only','readonly_display','managed_sections','copy_to_managed']) {
  test('采纳范围 '+mode,async t=>{
    const {rpc,read,reopen}=await fixture(t)
    await rpc('adopt',{mode,ids:mode==='reference_only'?undefined:['M01']})
    reopen()
    const model=await rpc('state')
    assert.equal(model.ownership.status,mode)
    assert.ok(!JSON.stringify(model).includes(marker))
    if(mode!=='reference_only') assert.equal(model.stages.length,1)
    const update=()=>rpc('update',{id:'M01',remaining:'下一步'})
    if(mode==='reference_only'||mode==='readonly_display') await assert.rejects(update())
    else {
      await update()
      assert.equal((await rpc('state')).stages[0].remaining,'下一步')
      if(mode==='managed_sections') await assert.rejects(rpc('update',{id:'M02',remaining:'禁止'}))
    }
    if(mode!=='managed_sections') assert.equal(read(),old)
    else assert.ok(read().includes(marker))
  })
}

test('自建、重开、人工段落、幂等、版本与人工冲突',async t=>{
  const {rpc,read,file,reopen,core}=await fixture(t,false)
  await core.request('policy.save',{strictSupervisorBinding:true,expectedRevision:0})
  await assert.rejects(core.request('milestones.init',{}, {codexThreadId:'unbound'}))
  assert.ok(!fs.existsSync(file))
  await core.request('policy.save',{strictSupervisorBinding:false,expectedRevision:1})
  await assert.rejects(rpc('init',{stages:[{id:'bad'}]}))
  assert.ok(!fs.existsSync(file))
  await rpc('init',{version:'v1.0',stages:[{id:'M01',title:'第一项'}]})
  reopen()
  fs.appendFileSync(file,'\n手写段落\r\n')
  const change={id:'M01',current:true,taskIds:['T-a'],status:'进行中',remaining:'复核'}
  const result=await rpc('update',{...change,expectedRevision:1})
  const before=read()
  assert.equal((await rpc('update',change)).revision,result.revision)
  assert.equal(read(),before)
  assert.ok(before.endsWith('手写段落\r\n'))
  assert.equal((await rpc('state')).currentId,'M01')
  await assert.rejects(rpc('update',{...change,expectedRevision:1}))
  fs.writeFileSync(file,before.replace('第一项','人工改写'))
  assert.equal((await rpc('state')).ownership.status,'external_unapproved')
  await assert.rejects(rpc('update',change))
  assert.ok(read().includes('人工改写'))
})

test('冻结批量补写跨重启，项目和用户只读都阻止写入',async t=>{
  const {core,rpc,read,reopen,file}=await fixture(t,false)
  core.store.set('permissionMode','read-only')
  for(const action of ['init','adopt','update','flush']) await assert.rejects(rpc(action),/只读/)
  core.store.set('permissionMode','workspace-write')
  await assert.rejects(rpc('init',{readOnly:true}),/只读/)
  await rpc('init')
  const before=read()
  core.draining=true
  for(const id of ['M01','M02']) assert.equal((await rpc('update',{id,title:id})).deferred,true)
  assert.equal(read(),before)
  const next=reopen()
  next.store.set('permissionMode','read-only')
  await assert.rejects(rpc('flush'),/只读/)
  next.store.set('permissionMode','workspace-write')
  assert.equal((await rpc('flush')).revision,2)
  assert.equal((await rpc('state')).stages.length,2)
  next.draining=true
  await rpc('update',{id:'M01',title:'不要部分写入'})
  await rpc('update',{id:'M02',title:'冲突'})
  next.draining=false
  const edited=read().replace('|M02|M02|','|M02|手工|')
  fs.writeFileSync(file,edited)
  await assert.rejects(rpc('flush'))
  assert.equal(read(),edited)
  assert.equal(next.store.milestoneState().pending?.changes.length,2)
})

test('已跟踪的两种计划均先核验归属，文档预览不返回受限正文或历史差异',async t=>{
  const {root,file,core,rpc}=await fixture(t)
  const source='docs/开发计划.md', copy='docs/BatonOps-里程碑.md'
  fs.writeFileSync(path.join(root,copy),old)
  execFileSync('git',['add','--',source,copy],{cwd:root,windowsHide:true})
  const open=fs.openSync,read=fs.readFileSync
  const hits:string[]=[]
  function watch(name:unknown) {
    if(typeof name==='string'&&[file,path.join(root,copy)].includes(path.resolve(name))) hits.push(name)
  }
  const preview=(path:string):Promise<any>=>core.request('docs.read',{path})
  try {
    fs.openSync=(name,...args)=>{watch(name);return open(name,...args)}
    fs.readFileSync=((name:any,options:any)=>{watch(name);return read(name,options)}) as typeof read
    syncBuiltinESMExports()
    const list:any=await core.request('docs.list')
    assert.ok(list.files.some((entry:any)=>entry.path===source))
    assert.ok(!JSON.stringify(list).includes(marker))
    for(const path of [source,copy,'./docs\\开发计划.md','DOCS/BATONOPS-里程碑.md'])
      await assert.rejects(preview(path),/未获准/)
    await rpc('adopt',{mode:'reference_only'})
    await assert.rejects(preview(source),/未获准/)
    assert.deepEqual(hits,[])
  } finally {fs.openSync=open;fs.readFileSync=read;syncBuiltinESMExports()}
  await rpc('adopt',{mode:'readonly_display',ids:['M01']})
  await assert.rejects(preview(source),/未获准/)
  await rpc('adopt',{mode:'readonly_display'})
  const view=await preview(source)
  assert.equal(view.text,old)
  assert.equal(view.diff,'')
  assert.equal(view.tracked,true)
  await assert.rejects(preview(copy),/未获准/)
  fs.writeFileSync(file+'.ao.lock','')
  await assert.rejects(preview(source),/未获准/)
})

for(const interrupted of [false,true]) test('冻结撤销不改文件，重开后重新授权 '+(interrupted?'发布后事务中断':'外部原子保存'),async t=>{
  const {core,rpc,file,read,reopen}=await fixture(t,false)
  await rpc('init',{stages:[{id:'M01',title:'原文'}]})
  core.draining=true
  await rpc('update',{id:'M01',title:'排队'})
  const prior=await rpc('pending')
  await rpc('update',{id:'M01',remaining:'补写'})
  core.draining=false
  if(interrupted) {
    const save=core.store.saveMilestones.bind(core.store)
    core.store.saveMilestones=(record,changes)=>{save(record,changes);throw Error('模拟提交前中断')}
    await assert.rejects(rpc('flush'),/模拟提交前中断/)
    assert.match(read(),/补写/)
  } else {
    fs.writeFileSync(file+'.new',read().replace('原文','人工保存'))
    fs.renameSync(file+'.new',file)
  }
  const before=read()
  const next=reopen()
  assert.equal((await rpc('state')).ownership.status,'external_unapproved')
  await assert.rejects(rpc('flush'))
  const {revision,queueId,pending}=await rpc('pending')
  assert.equal(pending,2)
  await assert.rejects(rpc('discard',{expectedRevision:revision,queueId:prior.queueId}))
  await assert.rejects(rpc('discard',{expectedRevision:revision+1,queueId}))
  next.store.set('permissionMode','read-only')
  await assert.rejects(rpc('discard',{expectedRevision:revision,queueId}),/只读/)
  next.store.set('permissionMode','workspace-write')
  assert.equal((await rpc('discard',{expectedRevision:revision,queueId})).discarded,2)
  assert.equal((await rpc('pending')).pending,0)
  await rpc('adopt',{mode:'managed_sections',ids:['M01']})
  assert.equal(read(),before)
  await rpc('update',{id:'M01',remaining:'恢复成功'})
  assert.match(read(),/恢复成功/)
})

test('同树授权后保留计划路径增量，受限文件与其他工作树不继承授权',async t=>{
  const {root,rpc}=await fixture(t)
  const other=await fixture(t)
  const plan='docs/开发计划.md'
  execFileSync('git',['add','--',plan],{cwd:root,windowsHide:true})
  execFileSync('git',['add','--',plan],{cwd:other.root,windowsHide:true})
  const changes=async(cwd:string)=>buildProjectBrief({cwd,projectRoot:root,plan:await rpc('brief')}).changes.changes
  assert.ok(!(await changes(root)).some(c=>c.path===plan))
  await rpc('adopt',{mode:'managed_sections',ids:['M01']})
  await rpc('update',{id:'M01',title:'已授权'})
  assert.ok((await changes(root)).some(c=>c.path===plan))
  assert.ok(!(await changes(other.root)).some(c=>c.path===plan))
})

test('归属核验后原子替换，通用 status 不再打开计划，路径增量只比较核验快照和 HEAD',async t=>{
  const {root,file,rpc}=await fixture(t)
  const git=(args:string[],input='')=>execFileSync('git',args,{cwd:root,input,encoding:'utf8',windowsHide:true}).trim()
  const planPath='docs/开发计划.md'
  git(['-c','core.autocrlf=false','add','--',planPath])
  const tree=git(['write-tree'])
  const head=git(['hash-object','-w','-t','commit','--stdin'],'tree '+tree+'\n'+
    'author Test <t@example.org> 1700000000 +0000\ncommitter Test <t@example.org> 1700000000 +0000\n\nfixture\n')
  git(['update-ref','HEAD',head])
  await rpc('adopt',{mode:'managed_sections',ids:['M01']})
  const plan=await rpc('brief')
  assert.equal(plan.ownership.status,'managed_sections')
  assert.equal(plan.change,undefined)
  await rpc('update',{id:'M01',title:'二'})
  const modified=await rpc('brief')
  assert.deepEqual(modified.change,{path:planPath,status:'M',source:'working-tree'})
  assert.ok(!JSON.stringify(modified).includes(marker))
  git(['config','filter.m19probe.clean','echo opened >> .git/m19-opened && cat'])
  fs.writeFileSync(path.join(root,'.gitattributes'),'docs/*.md filter=m19probe\n')
  const replacement=randomUUID()
  fs.writeFileSync(file+'.new',old.replace(marker,replacement))
  fs.renameSync(file+'.new',file)
  const fresh=await rpc('brief')
  assert.equal(fresh.ownership.status,'external_unapproved')
  for(const snapshot of [plan,modified,fresh]){
    const brief=buildProjectBrief({cwd:root,plan:snapshot})
    assert.equal(brief.changes.changes.some(c=>c.path===planPath),snapshot===modified)
    assert.ok(!JSON.stringify(brief).includes(replacement))
  }
  const probe=path.join(root,'.git/m19-opened')
  assert.ok(!fs.existsSync(probe))
  // 对照组使用公开的原始样本验证探针有效，不读取替换文件。
  git(['hash-object','--path='+planPath,'--stdin'],old)
  assert.ok(fs.existsSync(probe))
})

test('无变化 flush 后重建相同队列，旧回执不能撤销新意图',async t=>{
  const {core,rpc,reopen}=await fixture(t,false)
  const change={id:'M01',title:'相同'}
  await rpc('init',{stages:[change]})
  core.draining=true
  await rpc('update',change)
  const prior=await rpc('pending')
  assert.match(prior.queueId,/^[0-9a-f-]{36}$/)
  core.draining=false
  assert.equal((await rpc('flush')).revision,prior.revision)
  core.draining=true
  await rpc('update',change)
  const current=await rpc('pending')
  assert.notEqual(current.queueId,prior.queueId)
  reopen()
  assert.deepEqual(await rpc('pending'),current)
  await assert.rejects(rpc('discard',{expectedRevision:prior.revision,queueId:prior.queueId}))
  assert.equal((await rpc('pending')).pending,1)
})

test('非 main 旧表无分组，分支切换、推进、回退、清单丢失与增量立即同步',async t=>{
  const {rpc,root,core,reopen}=await fixture(t)
  const git=(args:string[],input='')=>execFileSync('git',args,{cwd:root,input,encoding:'utf8',windowsHide:true}).trim()
  const tree=git(['mktree'])
  const object=(parent='')=>git(['hash-object','-w','-t','commit','--stdin'],
    'tree '+tree+'\n'+(parent?'parent '+parent+'\n':'')+
    'author Test <t@example.org> 1700000000 +0000\ncommitter Test <t@example.org> 1700000000 +0000\n\nfixture\n')
  const base=object(), delivered=object(base)
  const move=(to:string)=>git(['update-ref','refs/heads/release',to])
  git(['symbolic-ref','HEAD','refs/heads/release'])
  move(base)
  core.store.db.exec("INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES('T-a','A','','','codex','[]','done','now')")
  await rpc('adopt',{mode:'readonly_display'})
  const manifest=path.join(root,'docs/milestone-acceptance.json')
  fs.writeFileSync(manifest,JSON.stringify({version:1,targetBranch:'release',milestones:{M01:{taskIds:['T-a'],commits:[delivered]}}}))
  assert.deepEqual((await rpc('state')).groups,[])
  assert.equal((await rpc('state')).stages[0].status,'待验收')
  move(delivered)
  const summary:any=await core.request('snapshot.summary')
  assert.equal(summary.milestones.stages[0].status,'已验收')
  git(['symbolic-ref','HEAD','refs/heads/main'])
  assert.equal((await rpc('state')).stages[0].status,'待验收')
  git(['symbolic-ref','HEAD','refs/heads/release'])
  assert.equal((await rpc('state')).stages[0].status,'已验收')
  move(base)
  const delta:any=await core.request('snapshot.delta',{cursor:summary.cursor})
  assert.equal(delta.meta.milestones.stages[0].status,'待验收')
  move(delivered)
  assert.equal((await rpc('state')).stages[0].status,'已验收')
  const original=fs.readFileSync(manifest)
  fs.writeFileSync(manifest,'{}')
  assert.equal((await rpc('state')).stages[0].status,'待验收')
  fs.writeFileSync(manifest,original)
  assert.equal((await rpc('state')).stages[0].status,'已验收')
  const other=await fixture(t)
  assert.equal((await other.rpc('state')).ownership.status,'external_unapproved')
  const epoch=summary.epoch
  const rebuilt:any=await reopen().request('snapshot.delta',{cursor:summary.cursor})
  assert.equal(rebuilt.mode,'full_rebuild')
  assert.notEqual(rebuilt.epoch,epoch)
  assert.equal(rebuilt.summary.milestones.stages[0].status,'已验收')
  fs.unlinkSync(manifest)
  assert.equal((await rpc('state')).stages[0].status,'待验收')
})
