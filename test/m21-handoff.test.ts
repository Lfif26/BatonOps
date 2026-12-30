import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { git } from '../src/git.ts'
import { call } from '../src/transport.mjs'
import { buildExternalHandoffPacket, formatExternalHandoffLaunchPrompt } from '../src/supervisor.ts'

const exec=promisify(execFile)
const app=fileURLToPath(new URL('../',import.meta.url))
const env={...process.env}
delete env.CODEX_THREAD_ID
delete env.AO_SUPERVISOR_CREDENTIAL
const cli=(...args:string[])=>exec(process.execPath,['--disable-warning=ExperimentalWarning',
  path.join(app,'src/cli.ts'),...args],{env,windowsHide:true,timeout:30000}).then(r=>r.stdout)

test('主控规则原文输出、短指南独立且拒绝未知参数',async()=>{
  assert.equal(await cli('guide','--supervisor'),readFileSync(path.join(app,'主控操作规则.md'),'utf8').replace(/^\uFEFF+/,''))
  const short=await cli('guide')
  assert.match(short,/^ao status --brief/)
  assert.doesNotMatch(short,/主控操作规则|ao handoff/)
  await assert.rejects(cli('guide','--supervisor','--extra'),/未知/)
})

const pat=['github','pat','LeakFixture'.repeat(4)].join('_')
const embedded=['foo_'+pat,...['ghp','gho','sk'].map(k=>'foo_'+k+(k==='sk'?'-':'_')+'LeakFixture'.repeat(3))]
const secrets=['password="LeakFixture quoted tail"','Bearer '+'LeakFixture12345678','Cookie: sid=LeakFixture; other=LeakFixture',
  'AO_SUPERVISOR_CREDENTIAL=LeakFixture','API_KEY=LeakFixture','Authorization: Basic LeakFixture',pat,
  ...embedded,'Cookie: first=one\r\nsid=LeakFixture;','Set-Cookie: first=two;\n  second=LeakFixture',
  'Authorization: Basic\r\n\tLeakFixture',
  ['-----BEGIN '+'PRIVATE KEY-----','LeakFixture','-----END '+'PRIVATE KEY-----'].join('\n')].join('\n')
const clean=(text:string)=>assert.doesNotMatch(text,/LeakFixture|quoted tail|BEGIN PRIVATE|github_pat_/)

test('组装时对路径、事件、任务与请求逐字段脱敏，路径换行不会增加启动词行数',()=>{
  const prompt=formatExternalHandoffLaunchPrompt(secrets,pat,secrets)
  assert.equal(prompt.split('\n').length,5)
  clean(prompt)
  const local=String.raw`C:\Team Basic Docs\Basic Project`
  const paths=formatExternalHandoffLaunchPrompt(local,local,local+'\\task-12345678\\'+embedded.join('\\')+'\\API_KEY=LeakFixture')
  assert.equal(paths.split(local).length,4)
  assert.ok(paths.includes('task-12345678'))
  clean(paths)
  clean(formatExternalHandoffLaunchPrompt('https://user:LeakFixture@example.com','Basic LeakFixture','Bearer LeakFixture'))
  const {markdown,summary}=buildExternalHandoffPacket({
    root:secrets,createdAt:'now',branch:pat,head:'abc',dirty:'干净',ping:{buildSha:pat},notes:{goal:secrets},
    state:{checkpoint:{},summary:{state:{byStatus:{review:1}}}},
    snapshot:{project:{name:secrets},tasks:[{id:'T1',title:secrets,status:'review'}],
      runs:[{id:'R1',taskId:'T1',profileId:'profile1',status:'waiting_user'}],
      pendingRequests:[{runId:'R1',requestId:'Q1',question:secrets}],
      recentEvents:[{seq:1,type:'event1',messagePreview:secrets}],
      supervisor:{lastExternalSupervisor:{threadId:'thread1'},concurrentNotice:{active:true,message:secrets}}}
  })
  clean(markdown+summary)
  for(const key of ['T1','R1','profile1','waiting_user','Q1','event1','thread1','（待主控补充）'])assert.ok(markdown.includes(key),key)

  const nestedDouble=JSON.stringify({payload:JSON.stringify({password:'LeakFixture',apiKey:'LeakFixture',Authorization:'Bearer LeakFixture',Cookie:'a=1; b=LeakFixture',ok:true})})
  const nestedTriple=JSON.stringify({outer:JSON.stringify({payload:JSON.stringify({token:'LeakFixture',secret:'LeakFixture'})})})
  const nestedSingle=JSON.stringify({payload:JSON.stringify({message:"password='alpha\\' LeakFixture' 保留单引号后文",ok:true})})
  const legacyEscapedSpace='\\"password\\":\\"[已隐藏]\\" LeakFixture\\"'
  const escapedSpace='password=alpha\\ LeakFixture\nAPI_KEY=p1\\ p2\\ LeakFixture\ntoken=foo\\\\ LeakFixture'
  const unclosedEscaped='\\"password\\":\\"alpha LeakFixture'
  const innerEscaped='\\"password\\":\\"alpha\\\\\\"LeakFixture tail\\"'
  const nestedPacket=buildExternalHandoffPacket({
    root:'C:\\Basic Docs\\project',createdAt:'now',branch:'main',head:'abc',dirty:'干净',ping:{buildSha:'abc'},
    notes:{goal:nestedDouble+'\n'+nestedSingle,decisions:nestedTriple,constraints:escapedSpace+'\n'+legacyEscapedSpace,risks:unclosedEscaped,nextSteps:innerEscaped},
    state:{checkpoint:{},summary:{state:{byStatus:{review:1}}}},
    snapshot:{project:{name:'proj'},tasks:[],runs:[],pendingRequests:[],
      recentEvents:[
        {seq:1,type:'activity',messagePreview:nestedDouble},
        {seq:2,type:'activity',messagePreview:nestedTriple},
        {seq:3,type:'activity',messagePreview:escapedSpace},
        {seq:4,type:'activity',messagePreview:unclosedEscaped},
        {seq:5,type:'activity',messagePreview:innerEscaped},
        {seq:6,type:'activity',messagePreview:nestedSingle},
        {seq:7,type:'activity',messagePreview:legacyEscapedSpace},
      ]}
  })
  clean(nestedPacket.markdown+nestedPacket.summary)
  assert.doesNotMatch(nestedPacket.markdown,/\[\[已隐藏\]\]/)
  assert.ok(nestedPacket.markdown.includes('C:\\Basic Docs\\project'))
  assert.ok(nestedPacket.markdown.includes('保留单引号后文'))
})

test('真实服务交接、轻提示、Git 隔离及拒绝链接逃逸',{timeout:90000},async t=>{
  const temp=await mkdtemp(path.join(tmpdir(),'ao-m21-'))
  const root=path.join(temp,'Basic Docs','Basic Project')
  await mkdir(root,{recursive:true})
  git(root,['init','-b','main'])
  await writeFile(path.join(root,'.gitignore'),'.ao/\n')
  git(root,['add','.gitignore'])
  git(root,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','baseline'])
  const head=git(root,['rev-parse','HEAD'])
  const run=(...args:string[])=>cli(...args,'--project',root)
  const ao=path.join(root,'.ao'),dir=path.join(ao,'handoffs')
  await assert.rejects(run('handoff'),/离线.*先启动服务/)
  assert.equal(existsSync(ao),false)
  await assert.rejects(call(root,'ping',{},500))
  const child=spawn(process.execPath,[path.join(app,'src/server.ts'),root],{cwd:root,env,windowsHide:true,stdio:'ignore'})
  const closed=once(child,'close')
  t.after(async()=>{
    await call(root,'shutdown',{mode:'stop'},3000).catch(()=>child.kill())
    const timer=setTimeout(()=>child.kill(),5000)
    try{await closed}finally{clearTimeout(timer)}
    await rm(temp,{recursive:true,force:true,maxRetries:10})
  })
  for(let i=0;i<100;i++){
    if(await call(root,'ping',{},500).catch(()=>null))break
    await delay(100)
  }
  const brief=async()=>JSON.parse(await run('status','--brief','--json')).handoff
  assert.deepEqual(await brief(),{latestFile:null,latestAt:null,suggested:false})
  assert.equal(existsSync(dir),false)
  await run('create','--title','任务 '+embedded[0],'--prompt','fixture','--accept','fixture')
  const notes=path.join(ao,'notes.json')
  await writeFile(notes,'{附记}')
  await assert.rejects(run('handoff','--notes-file',notes),/JSON 格式无效/)
  const fields=['goal','decisions','constraints','risks','nextSteps']
  await writeFile(notes,JSON.stringify(Object.fromEntries(fields.map(k=>[k,k+'说明\n'+secrets]))))
  const raw=await run('handoff','--notes-file',notes,'--goal','目标覆盖\n'+secrets,'--json')
  const {filePath,createdAt,launchPrompt,summary}=JSON.parse(raw)
  assert.equal(path.dirname(filePath),dir)
  assert.match(path.basename(filePath),/^handoff-\d{8}-\d{6}-[a-f0-9]+\.md$/)
  assert.equal(launchPrompt.split('\n').length,5)
  assert.ok(launchPrompt.includes(filePath))
  const body=readFileSync(filePath,'utf8')
  clean(raw)
  clean(body)
  for(const key of [head,root,'main','干净','buildSha','serviceVersion','里程碑',createdAt,summary,'目标覆盖',
    ...fields.slice(1).map(k=>k+'说明'),'已隐藏'])assert.ok(body.includes(key),key)
  const md=path.join(ao,'notes.md')
  await writeFile(md,'{附记}\n'+secrets)
  const output=await run('handoff','--notes-file',md,'--next-steps','下一步说明')
  const hint=await brief()
  assert.ok(hint.suggested&&Date.parse(hint.latestAt))
  assert.notEqual(hint.latestFile,path.basename(filePath))
  assert.ok((await run('status','--brief')).includes(hint.latestFile))
  const second=readFileSync(path.join(dir,hint.latestFile),'utf8')
  clean(output)
  clean(second)
  assert.ok(output.includes(path.join(dir,hint.latestFile)))
  assert.match(second,/\{附记\}/)
  assert.match(second,/下一步说明/)
  assert.equal(output.trimEnd().split('新窗启动词\n')[1].split('\n').length,5)
  assert.equal(git(root,['status','--short']),'')
  await t.test('排他打开时替换同路径普通目录，拒绝写入并清理空文件',async()=>{
    const hook=[
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "import {syncBuiltinESMExports} from 'node:module'",
      "const open=fs.openSync",
      "fs.openSync=(file,flags,...rest)=>{",
      "  if(flags==='wx'&&path.basename(file).startsWith('handoff-')){",
      "    const dir=path.dirname(file)",
      "    fs.renameSync(dir,dir+'.original')",
      "    fs.mkdirSync(dir)",
      "  }",
      "  return open(file,flags,...rest)",
      "}",
      "syncBuiltinESMExports()"
    ].join('\n')
    await assert.rejects(exec(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(hook),
      path.join(app,'src/cli.ts'),'handoff','--project',root],{env,windowsHide:true,timeout:30000}),/交接目录身份变化/)
    assert.deepEqual(await readdir(dir),[])
    assert.equal((await readdir(dir+'.original')).length,2)
  })
  await rm(dir,{recursive:true})
  await writeFile(path.join(root,'.gitignore'),'')
  await assert.rejects(run('handoff'),/未被 Git 忽略/)
  assert.equal(existsSync(dir),false)
  await writeFile(path.join(root,'.gitignore'),'.ao/\n')
  const outside=path.join(root,'outside')
  await mkdir(outside)
  await symlink(outside,dir,process.platform==='win32'?'junction':'dir')
  await assert.rejects(run('handoff'),/交接目录不安全/)
  assert.deepEqual(await readdir(outside),[])
  assert.equal((await brief()).latestFile,null)
})
