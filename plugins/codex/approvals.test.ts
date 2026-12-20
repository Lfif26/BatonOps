import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AdapterEvent, Controls, RunContext } from '../../src/contracts.ts'
import { runNative } from './adapter.ts'
import { appServerArgs } from './process.ts'
import opencodex from '../opencodex/adapter.ts'

const appServer = String.raw`const readline=require('node:readline')
const fs=require('node:fs')
const path=require('node:path')
const log=path.join(process.cwd(),'requests.jsonl')
let threadId='thread-'+path.basename(process.cwd())
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity})
function send(packet){process.stdout.write(JSON.stringify(packet)+'\n')}
let interact
rl.on('line',line=>{
  let packet
  try{packet=JSON.parse(line)}catch{return}
  if(packet.method) fs.appendFileSync(log,JSON.stringify({method:packet.method,params:packet.params??null})+'\n')
  if(packet.id===undefined) return
  const {id,method,params={}}=packet
  if(!method && interact){
    fs.appendFileSync(log,JSON.stringify({reply:packet})+'\n')
    return interact()
  }
  if(method==='initialize') return send({id,result:{userAgent:'approval fixture'}})
  if(method==='config/read') return send({id,result:{config:{model_provider:'openai',openai_base_url:'http://127.0.0.1:10100/v1'}}})
  if(method==='thread/start'||method==='thread/resume'){
    if(method==='thread/resume') threadId=params.threadId||threadId
    return send({id,result:{thread:{id:threadId},model:'fixture-model',modelProvider:params.modelProvider||'openai'}})
  }
  if(method==='turn/start'){
    const turnId='turn-'+Date.now()
    send({id,result:{turn:{id:turnId}}})
    if(fs.existsSync('interactive')){
      const queue=[
        [701,'item/commandExecution/requestApproval',{command:'private-command'}],
        ['file','item/fileChange/requestApproval',{reason:'private-reason'}],
        [703,'item/tool/requestUserInput',{questions:[{id:'next',question:'继续吗？'}]}],
        [704,'item/tool/requestUserInput',{questions:[{id:'secret',question:'private-question',isSecret:true}]}]
      ]
      // 服务端必须收到每一条真实回复后才继续，不能靠计时器提前结束回合。
      interact=()=>{
        const next=queue.shift()
        if(next) return send({id:next[0],method:next[1],params:{threadId,turnId,...next[2]}})
        send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',phase:'final_answer',text:'answered'}}})
        send({method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:'completed'}}})
      }
      return interact()
    }
    setTimeout(()=>{
      send({method:'item/autoApprovalReview/started',params:{threadId,turnId}})
      send({method:'item/autoApprovalReview/completed',params:{threadId,turnId,review:{decision:'approved'}}})
      send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',phase:'final_answer',text:'fixture answer'}}})
      send({method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:'completed'}}})
    },20)
    return
  }
  send({id,result:{}})
})
`

const statusFixture = [
  "import { argv } from 'node:process'",
  "if (argv.includes('--version')) console.log('opencodex 2.88.0')",
  "else if (argv.includes('status')) console.log(JSON.stringify({proxy:{running:true,health:{ok:true}},listen:{port:10100},startup:{routingKind:'opencodex-local',shimInstalled:false}}))",
  'else process.exitCode = 2',
  ''
].join('\n')

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ao-approvals-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'work')
  await mkdir(cwd)
  const codex = join(root, process.platform === 'win32' ? 'codex-fixture.exe' : 'codex-fixture')
  await copyFile(process.execPath, codex)
  await chmod(codex, 0o755)
  await writeFile(join(cwd, 'app-server'), appServer)
  const opencodexFixture = join(root, 'opencodex-fixture.mjs')
  await writeFile(opencodexFixture, statusFixture)
  return { cwd, codex, opencodexFixture }
}

async function requests(cwd: string) {
  const raw = await readFile(join(cwd, 'requests.jsonl'), 'utf8').catch(() => '')
  return raw.trim() ? raw.trim().split(/\r?\n/).map(line => JSON.parse(line)) : []
}

function context(cwd: string, profile: RunContext['profile'], events: Parameters<RunContext['emit']>[0][]) {
  const controller = new AbortController()
  const ctx: RunContext = {cwd, profile, prompt: 'approval fixture', signal: controller.signal,
    emit: event => events.push(event), bind: () => {}}
  return {ctx, controller}
}

async function interactive(t: TestContext, writable: boolean, role?: string, adapter = 'codex') {
  const f = await fixture(t)
  await writeFile(join(f.cwd, 'interactive'), '')
  const events: AdapterEvent[] = []
  const {ctx, controller} = context(f.cwd, {id: 'fixture', name: '协议测试', adapter, bin: f.codex,
    opencodexBin: f.opencodexFixture, permissionMode: writable ? 'workspace-write' : 'read-only',
    approvalsReviewer: writable ? 'user' : 'auto_review', ...(role ? {role: {id: role}} : {})}, events)
  let controls: Controls = {}
  ctx.bind = value => { controls = value }
  const responses: Promise<void>[] = []
  async function answer(event: AdapterEvent) {
    if (event.type === 'approval') {
      if (!writable) return controller.abort()
      await assert.rejects(controls.answer!(event.data!.requestId, 'invalid'), /Invalid decision/)
      await controls.answer!(event.data!.requestId, event.data!.requestId === '701' ? 'accept' : 'decline')
    } else if (event.type === 'user_input') {
      await controls.answer!(event.data!.id, '继续')
    }
  }
  ctx.emit = event => {
    events.push(event)
    const response = answer(event)
    response.catch(() => controller.abort())
    responses.push(response)
  }
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const result = await (adapter === 'codex' ? runNative(ctx) : opencodex.run(ctx))
    assert.equal(result.text, 'answered')
  } finally {
    clearTimeout(timer)
    await Promise.all(responses)
  }
  const packets = await requests(f.cwd)
  const start = packets.find(p => p.method === 'thread/start').params
  assert.equal(start.sandbox, ctx.profile.permissionMode)
  assert.equal(start.approvalsReviewer, 'user')
  assert.equal(packets.find(p => p.method === 'turn/start').params.approvalsReviewer, 'user')
  assert.deepEqual(packets.filter(p => p.reply).map(p => p.reply), [
    {id: 701, result: {decision: writable ? 'accept' : 'decline'}},
    {id: 'file', result: {decision: 'decline'}},
    {id: 703, result: {answers: {next: {answers: ['继续']}}}},
    {id: 704, error: {code: -32601, message: 'Unsupported interactive request'}}
  ])
  assert.deepEqual(events.filter(e => e.type === 'user_input').map(e => e.message), ['继续吗？'])
  return events
}

for (const role of [undefined, 'worker', 'review', 'git', 'other']) {
  test('只读 Codex 自动退回两类提权，保留普通提问：' + (role ?? '省略角色'), async t => {
    const events = await interactive(t, false, role)
    assert.equal(events.some(e => e.type === 'approval'), false)
    const diagnostics = events.filter(e => e.type === 'diagnostic' && e.data?.requestId)
    assert.deepEqual(diagnostics.map(e => e.data), [{requestId: '701'}, {requestId: 'file'}])
    const label = role === 'review' || role === 'git' ? '只读验收角色' : '只读执行配置'
    for (const event of diagnostics) assert.equal(event.message, label + '已自动退回提权请求，可继续只读核查。')
    assert.doesNotMatch(JSON.stringify(events), /private-/)
  })
}

test('OpenCodex 只读 Worker 同样自动退回提权并保留提问', async t => {
  const events = await interactive(t, false, 'worker', 'opencodex')
  assert.equal(events.some(e => e.type === 'approval'), false)
})

test('可写配置保留两类审批、非法决定校验和人工接受或拒绝', async t => {
  const events = await interactive(t, true)
  const approvals = events.filter(e => e.type === 'approval')
  assert.deepEqual(approvals.map(e => e.data?.requestId), ['701', 'file'])
  for (const event of approvals) assert.deepEqual(event.data?.decisions, ['accept', 'decline', 'cancel'])
})

test('原生 Codex 工作区配置在 thread/start、thread/resume 和 turn/start 传入自动审批', async t => {
  const f = await fixture(t)
  const events: Parameters<RunContext['emit']>[0][] = []
  const {ctx} = context(f.cwd, {id: 'codex-auto', name: '自动审批', adapter: 'codex', bin: f.codex,
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}, events)

  const first = await runNative(ctx)
  assert.equal(first.text, 'fixture answer')
  let packets = await requests(f.cwd)
  const start = packets.find(packet => packet.method === 'thread/start')
  assert.equal(start?.params.approvalPolicy, 'on-request')
  assert.equal(start?.params.approvalsReviewer, 'auto_review')
  assert.equal(packets.find(packet => packet.method === 'turn/start')?.params.approvalsReviewer, 'auto_review')
  assert.ok(events.some(event => event.type === 'activity' && event.data?.autoApprovalReview === 'started'))
  assert.ok(events.some(event => event.type === 'activity' && event.data?.autoApprovalReview === 'completed'))

  await runNative({...ctx, sessionId: first.sessionId})
  packets = await requests(f.cwd)
  assert.equal(packets.find(packet => packet.method === 'thread/resume')?.params.approvalsReviewer, 'auto_review')
  assert.equal(packets.filter(packet => packet.method === 'turn/start').at(-1)?.params.approvalsReviewer, 'auto_review')
})

test('旧配置、只读配置与只读审查角色保持调度审批', async t => {
  const f = await fixture(t)
  const events: Parameters<RunContext['emit']>[0][] = []
  const {ctx} = context(f.cwd, {id: 'codex-legacy', name: '旧配置', adapter: 'codex', bin: f.codex,
    permissionMode: 'workspace-write'}, events)
  await runNative(ctx)
  let packets = await requests(f.cwd)
  assert.equal(packets.find(packet => packet.method === 'thread/start')?.params.approvalsReviewer, 'user')
  assert.equal(packets.find(packet => packet.method === 'turn/start')?.params.approvalsReviewer, 'user')

  const readOnly = await fixture(t)
  const readOnlyEvents: Parameters<RunContext['emit']>[0][] = []
  const readOnlyCtx = context(readOnly.cwd, {id: 'codex-readonly', name: '只读', adapter: 'codex', bin: readOnly.codex,
    permissionMode: 'read-only', approvalsReviewer: 'auto_review'}, readOnlyEvents).ctx
  await runNative(readOnlyCtx)
  packets = await requests(readOnly.cwd)
  assert.equal(packets.find(packet => packet.method === 'thread/start')?.params.approvalsReviewer, 'user')
  assert.equal(packets.find(packet => packet.method === 'turn/start')?.params.approvalsReviewer, 'user')

  const reviewer = await fixture(t)
  const reviewerCtx = context(reviewer.cwd, {id: 'codex-review', name: '只读审查', adapter: 'codex', bin: reviewer.codex,
    permissionMode: 'read-only', approvalsReviewer: 'auto_review', role: {id: 'review'}}, []).ctx
  await runNative(reviewerCtx)
  packets = await requests(reviewer.cwd)
  const reviewStart = packets.find(packet => packet.method === 'thread/start')
  assert.equal(reviewStart?.params.approvalPolicy, 'never')
  assert.equal(reviewStart?.params.approvalsReviewer, 'user')
  assert.equal(packets.find(packet => packet.method === 'turn/start')?.params.approvalsReviewer, 'user')
})

test('禁用自动审批的调用方即使配置了 auto_review 也只发送调度审批', async t => {
  const f = await fixture(t)
  const {ctx} = context(f.cwd, {id: 'codex-blocked-auto', name: '被迫人工审批', adapter: 'codex', bin: f.codex,
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}, [])
  await runNative(ctx, undefined, [], undefined, {allowAutoReview: false})
  const packets = await requests(f.cwd)
  assert.equal(packets.find(packet => packet.method === 'thread/start')?.params.approvalsReviewer, 'user')
  assert.equal(packets.find(packet => packet.method === 'turn/start')?.params.approvalsReviewer, 'user')
})

test('OpenCodex 实际适配器强制关闭自动审批', async t => {
  const f = await fixture(t)
  const {ctx} = context(f.cwd, {id: 'opencodex-auto', name: 'OpenCodex 误配自动审批', adapter: 'opencodex', bin: f.codex,
    opencodexBin: f.opencodexFixture, permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}, [])
  const result = await opencodex.run(ctx)
  assert.equal(result.text, 'fixture answer')
  const packets = await requests(f.cwd)
  assert.equal(packets.find(packet => packet.method === 'thread/start')?.params.approvalsReviewer, 'user')
  assert.equal(packets.find(packet => packet.method === 'turn/start')?.params.approvalsReviewer, 'user')
})

test('Windows 下为真实 Codex 与 OpenCodex 默认注入 unelevated 沙箱参数，避免隔离工作树反复弹 UAC', () => {
  assert.deepEqual(
    appServerArgs('E:\\WindowsApps\\OpenAI.Codex\\app\\resources\\codex.exe', [], 'win32', 'E:\\Nodejs\\node.exe'),
    ['app-server', '--stdio', '-c', 'windows.sandbox="unelevated"']
  )
  assert.deepEqual(
    appServerArgs('E:\\WindowsApps\\OpenAI.Codex\\app\\resources\\codex.exe', ['-c', 'model_provider="ocx"'], 'win32', 'E:\\Nodejs\\node.exe'),
    ['-c', 'model_provider="ocx"', 'app-server', '--stdio', '-c', 'windows.sandbox="unelevated"']
  )
  assert.deepEqual(
    appServerArgs('E:\\WindowsApps\\OpenAI.Codex\\app\\resources\\codex.exe', ['-c', 'windows.sandbox="elevated"'], 'win32', 'E:\\Nodejs\\node.exe'),
    ['-c', 'windows.sandbox="elevated"', 'app-server', '--stdio']
  )
  assert.deepEqual(
    appServerArgs('E:\\Nodejs\\node.exe', ['fixture.mjs'], 'win32', 'E:\\Nodejs\\node.exe'),
    ['fixture.mjs', 'app-server', '--stdio']
  )
  assert.deepEqual(
    appServerArgs('/usr/local/bin/codex', [], 'linux', '/usr/bin/node'),
    ['app-server', '--stdio']
  )
})
