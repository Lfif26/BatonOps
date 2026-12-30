import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadMilestones } from '../../src/milestones.ts'
import { buildSnapshotSummary } from '../../src/snapshot-summary.ts'
import { createMilestonesView } from './milestones-view.js'
import { createQuotaView } from './quota-view.js'
import { viewCommand } from '../bridge.mjs'

class Element {
  constructor(doc,tag) {
    this.ownerDocument = doc
    this.tagName = tag
    this.childNodes = []
    this.attributes = new Map()
    this.dataset = {}
    this.events = new Map()
    this.ownText = ''
  }
  get textContent() { return [this.ownText,...this.childNodes.map(node => typeof node === 'string' ? node : node.textContent)].join(' ') }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value) }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node !== 'string') { node.remove(); node.parent = this }
      this.childNodes.push(node)
    }
  }
  replaceChildren(...nodes) {
    for (const old of this.childNodes) if (typeof old !== 'string') old.parent = null
    this.ownText = ''
    this.childNodes = []
    this.append(...nodes)
  }
  remove() {
    if (this.parent) {
      this.parent.childNodes.splice(this.parent.childNodes.indexOf(this),1)
      this.parent = null
    }
  }
  setAttribute(key,value) {
    assert.notEqual(key,'style')
    this.attributes.set(key,String(value))
  }
  getAttribute(key) { return this.attributes.get(key) ?? null }
  get style() { assert.fail('Do not write inline styles') }
  addEventListener(key,fn) { this.events.set(key,[...(this.events.get(key) ?? []),fn]) }
  focus() { this.ownerDocument.activeElement = this }
  async fire(type,key) {
    if (this.disabled) return
    const event = {key,preventDefault() { this.defaultPrevented = true }}
    await Promise.all((this.events.get(type) ?? []).map(fn => fn(event)))
    return event
  }
}
function mount() {
  const doc = {createElement:tag => new Element(doc,tag)}
  return doc.createElement('div')
}
const tagName = (host,name) => find(host,el => el.tagName === name)
function find(host,selector) {
  const nodes = []
  function walk(el) {
    if (typeof el === 'string') return
    if (selector(el)) nodes.push(el)
    el.childNodes.forEach(walk)
  }
  walk(host)
  return nodes
}
function byClass(host,name) {
  return find(host,el => el.className?.split(/\s+/).includes(name))
}
function one(nodes) {
  assert.equal(nodes.length,1)
  return nodes[0]
}
const tab = (host,id) => one(find(host,el => el.dataset.msId === id))
const selected = host => one(find(host,el => el.getAttribute('aria-selected') === 'true'))
const fullSha = 'a'.repeat(40)
const future = '2099-12-30T01:30:11.000Z'
const unixReset = Date.parse(future)/1000
const flush = async () => { for (let i=0;i<12;i++) await Promise.resolve() }

function milestones() {
  const stages = Array.from({length:11},(_,i) => {
    const id = 'M' + String(i+1).padStart(2,'0')
    return {id,title:'阶段 '+id,status:i<9?'已验收':i===9?'进行中':'待开始',
      evidence:i===8?'计划登记了专项实测回执':'',remaining:i===9?'目标核验尚未结束':'',
      taskIds:i===8?['T-verified']:[],tasks:i===8?[{id:'T-verified',title:'核验工单',status:'done'}]:[],
      acceptance:i<9?{source:'evidence',result:'verified',commits:[fullSha]}:{source:'plan'}}
  })
  return {ownership:{status:'managed'},path:'docs/开发计划.md',currentId:'M10',stages,
    counts:{total:11,accepted:9,inProgress:1,pendingAcceptance:0,notStarted:1,remaining:2},updatedAt:future}
}

function milestoneProject(t, stages) {
  const parent = realpathSync(tmpdir())
  const root = mkdtempSync(join(parent,'ms-'))
  t.after(() => {
    const target = realpathSync(root)
    assert.equal(dirname(target),parent)
    assert.equal(target,root)
    rmSync(target,{recursive:true,force:true})
    assert.equal(existsSync(target),false)
  })
  mkdirSync(join(root,'docs'))
  writeFileSync(join(root,'docs','开发计划.md'),[
    '## 里程碑进度',
    '',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...stages.map(([id,status]) => '| '+id+' | 阶段 '+id+' | '+status+' | | | |'),
  ].join('\n'),'utf8')
  return root
}

function fixtureGit(root,...args) {
  return execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:5000}).trim()
}

function summary(details = {}) {
  const {quota,blocked=false,legacyRun=false,epoch='epoch-a',project='p1',seq=0} = details
  return buildSnapshotSummary({
    project:{id:project,path:'E:/synthetic/'+project},
    epoch,highWaterSeq:seq,events:[],
    tasks:[{id:'T-cost',status:blocked?'blocked':'running',cost:{spent:24,limit:30,remaining:6,
      currency:'CNY',reached:false,spendByCurrency:{CNY:24},measuredRuns:2,unreportedRuns:0,unmeasuredRuns:0}}],
    runs:legacyRun ? [{id:'R-live',taskId:'T-cost',status:'running',profileId:'profile-codex'},
      {id:'R-old',taskId:'T-cost',status:'quota_blocked',profileId:'profile-codex'}] :
      blocked ? [{id:'R-blocked',taskId:'T-cost',status:'quota_blocked',profileId:'profile-codex',adapter:'codex'}] : [],
    profiles:[{id:'profile-codex',name:'DO_NOT_RENDER_RAW_PROFILE_NAME',adapter:'codex'},
      {id:'profile-dsh',adapter:'dsh'},{id:'profile-gemini',adapter:'gemini'}],
    quota:quota ?? {'profile-codex':{usedPercent:24,resetsAt:unixReset,message:'Codex rate limit update',at:'2026-12-06T00:00:00Z'},
      'profile-dsh':{balance:80,currency:'CNY'}},
    milestones:milestones(),
  })
}

function report(options = {}) {
  const {amount=99,reached=false,unreported=1,project='p1',taskId,corrupt=false,currency='CNY'} = options
  return {version:1,projectId:project,revision:1,enabled:true,currency,
    settings:{taskLimit:30,dailyLimit:120,currency,timezone:'Asia/Shanghai'},
    day:{day:'2026-12-06',timezone:'Asia/Shanghai',currency,spent:amount,limit:120,
      remaining:Math.max(0,120-amount),reached,spendByCurrency:{[currency]:amount}},
    task:taskId ? {taskId,currency,spent:30,limit:30,remaining:0,reached:true,spendByCurrency:{[currency]:30}} : null,
    coverage:{runs:12,measuredRuns:10,unreportedRuns:unreported,unmeasuredRuns:1,activeUnmeasuredRuns:1},
    accounts:[{key:'SECRET_KEY',source:'dsh-cost-meter',scope:'native-session',sessionId:'RAW_SESSION',
      runId:'RAW_RUN',currency,cumulative:78.9,reportCount:51,duplicateReports:3,taskIds:['T-cost']},
      {key:'OTHER_SECRET',source:'https://secret:password@example.invalid',scope:'run',currency,cumulative:20,
        reportCount:3,duplicateReports:0,sessionId:'OTHER_RAW_SESSION'}],
    issues:unreported ? [{code:'unreported_usage',message:'PRIVATE_PROVIDER_STRING'}] : [],
    enforcement:{checkpoint:'before-dispatch'},corrupt}
}


test('费用桥只补充本轮读数说明，不改原有的预算、额度及告警，并跟随最新项目快照',async () => {
  const host = mount(), base = summary()
  const view = createQuotaView({container:host,call:method=>method==='snapshot.summary'?base:report({amount:12})})
  await view.ready
  const notes = () => byClass(host,'gov-issue-note').map(node=>node.textContent).filter(copy=>copy.includes('不影响任务执行'))
  const levels = () => byClass(host,'gov-meter-card').map(node=>node.dataset.level)
  const initial = levels(), alerts = () => find(host,node=>node.getAttribute('role')==='alert').length
  let seq = base.highWaterSeq
  for (const [health,expected] of [['missing_service','未配置费用服务'],...['timeout','service_unavailable','unavailable',
    'read_failed','unsupported_method','invalid_response','busy'].map(h=>[h,'费用桥暂不可用']),
    ['constructor','状态未识别'],['<img src=x>opaque-private','状态未识别']]) {
    view.setSummary({...base,highWaterSeq:++seq,bridge:{health,message:'opaque-private'}})
    const note=one(notes())
    assert.ok(note.includes(expected) && note.includes('费用与余额为未知'))
    assert.deepEqual(levels(),initial); assert.equal(alerts(),0)
    assert.doesNotMatch(host.textContent,/opaque-private|\x3cimg|预算硬截断/)
    assert.equal(tagName(host,'img').length,0)
  }
  for(const bridge of [null,{},[],{health:[]},'broken',{health:'ok'},{health:'no_record'}]) {
    view.setSummary({...base,highWaterSeq:++seq,bridge})
    assert.deepEqual(notes(),[]); assert.deepEqual(levels(),initial)
  }
  view.setSummary({...base,highWaterSeq:++seq,bridge:{health:'timeout'}})
  view.setSummary({...base,highWaterSeq:seq-1})
  assert.equal(notes().length,1,'较旧序号不能清除已知说明')
  view.setSummary(summary({project:'p2',seq:0}))
  assert.deepEqual(notes(),[],'切换项目不能沿用上一项目的费用诊断')
  view.destroy()
})

test('milestones uses actual state shape and accepted/current/pending hierarchy',async () => {
  const host = mount(), calls = []
  const view = createMilestonesView({container:host,call:(...args) => {calls.push(args); return milestones()}})
  await view.ready
  assert.deepEqual(calls,[['milestones.state',{}]])
  assert.match(host.textContent,/9 \/ 11 已验收/)
  assert.equal(find(host,el => el.getAttribute('role') === 'tab').length,11)
  assert.equal(selected(host).dataset.msId,'M10')
  assert.equal(tab(host,'M09').dataset.msState,'accepted')
  assert.equal(tab(host,'M10').dataset.msState,'active')
  assert.equal(tab(host,'M11').dataset.msState,'pending')
  assert.match(host.textContent,/缺少结构化验收证据/)
  assert.match(host.textContent,/未知/)
  view.destroy()
})
test('milestone keyboard activation, roving focus, full SHA copy and linked task dispatch',async () => {
  const host = mount(), copies = [], tasks = []
  const view = createMilestonesView({container:host,call:()=>milestones(),
    onCopyText:value => copies.push(value),onSelectTask:id => tasks.push(id)})
  await view.ready
  for (const [key,id] of [['ArrowLeft','M09'],['Home','M01'],['ArrowLeft','M11'],['ArrowRight','M01'],['End','M11']]) {
    assert.equal((await selected(host).fire('keydown',key)).defaultPrevented,true)
    assert.equal(selected(host).dataset.msId,id)
    assert.equal(host.ownerDocument.activeElement,selected(host))
    assert.deepEqual(find(host,el => el.getAttribute('role') === 'tab' && el.tabIndex === 0),[selected(host)])
  }
  await tab(host,'M09').fire('click')
  assert.match(host.textContent,/1 \/ 1 可达/)
  assert.match(host.textContent,/目标分支名未上报/)
  assert.match(host.textContent,/计划登记了专项实测回执/)
  await one(byClass(host,'gov-sha-chip')).fire('click')
  await one(find(host,row => row.dataset.taskId==='T-verified')).fire('click')
  assert.deepEqual(copies,[fullSha])
  assert.deepEqual(tasks,['T-verified'])
  view.destroy()
})
test('invalid proof is Unknown and delayed milestones.state cannot overwrite newer summary',async () => {
  const host = mount()
  let finish
  const view = createMilestonesView({container:host,call:()=>new Promise(resolve => {finish=resolve})})
  await flush()
  const next = milestones()
  next.stages[8].acceptance = {source:'evidence',result:'commits-unreachable',commits:[fullSha]}
  view.setSummary({...summary({seq:8}),milestones:next})
  await tab(host,'M09').fire('click')
  finish(milestones())
  await view.ready
  assert.equal(tab(host,'M09').dataset.msState,'unknown')
  assert.match(host.textContent,/登记提交未通过可达性核验/)
  assert.doesNotMatch(host.textContent,/1 \/ 1 可达|已登记的可达提交/)
  view.setSummary(summary({seq:2}))
  assert.equal(tab(host,'M09').dataset.msState,'unknown')
  view.destroy()
})
test('repository without structured evidence keeps plan distinctions, does not invent baseline/counts',async () => {
  const host = mount(), state = milestones()
  state.stages[8].acceptance = {source:'plan'}
  delete state.stages[8].evidence
  const view = createMilestonesView({container:host,call:()=>state})
  await view.ready
  await tab(host,'M09').fire('click')
  assert.match(host.textContent,/缺少结构化验收证据|未登记独立实测或审计依据/)
  assert.equal(byClass(host,'gov-sha-chip').length,0)
  view.setSummary({project:{id:'old'},epoch:'old',highWaterSeq:0})
  assert.match(host.textContent,/计划归属未知/)
  assert.doesNotMatch(host.textContent,/0 \/ 0/)
  view.destroy()
})
test('plan-only loadMilestones acceptance remains unknown and is excluded from the verified numerator',async t => {
  const root = milestoneProject(t,[['M01','已验收']])
  assert.equal(existsSync(join(root,'docs','milestone-acceptance.json')),false)
  const model = {...loadMilestones(root),ownership:{status:'managed'}}
  assert.equal(model.counts.accepted,1,'legacy backend count still reflects the plan claim')
  assert.deepEqual(model.stages[0].acceptance,{source:'plan'})
  const host = mount()
  const view = createMilestonesView({container:host,call:()=>model})
  await view.ready
  const header = one(byClass(host,'gov-mq-head'))
  const panel = one(find(host,el => el.getAttribute('role') === 'tabpanel'))
  assert.match(header.textContent,/0 \/ 1 已验收（已核验）.*1 项待核验/)
  assert.equal(one(byClass(header,'ao-status')).dataset.status,'unknown')
  assert.equal(tab(host,'M01').dataset.msState,'unknown')
  assert.match(tab(host,'M01').textContent,/未知/)
  assert.match(panel.textContent,/未知.*缺少结构化验收证据/)
  assert.match(panel.textContent,/计划标示：已验收 · 待结构化回执核验/)
  assert.doesNotMatch(panel.textContent,/目标分支提交已核验/)
  assert.equal(byClass(panel,'gov-sha-chip').length,0)
  view.destroy()
})

test('real structured receipts keep 9/11 formally accepted and leave other plan progress intact',async t => {
  const stages = Array.from({length:11},(_,i) =>
    ['M'+String(i+1).padStart(2,'0'),i<9?'待验收':i===9?'进行中':'待开始'])
  const root = milestoneProject(t,stages)
  fixtureGit(root,'init','--template=','-b','main')
  fixtureGit(root,'-c','user.name=M11 Test','-c','user.email=m11@example.test','-c','commit.gpgSign=false',
    'commit','--allow-empty','-m','Synthetic acceptance evidence')
  const sha = fixtureGit(root,'rev-parse','HEAD')
  const tasks = stages.slice(0,9).map(([id]) => ({id:'T-'+id,status:'done'}))
  const receipts = Object.fromEntries(stages.slice(0,9).map(([id],i) => [id,{taskIds:[tasks[i].id],commits:[sha]}]))
  writeFileSync(join(root,'docs','milestone-acceptance.json'),
    JSON.stringify({version:1,targetBranch:'main',milestones:receipts}),'utf8')
  const model = {...loadMilestones(root,tasks),ownership:{status:'managed'}}
  assert.equal(model.counts.accepted,9)
  assert.deepEqual(model.stages.slice(0,9).map(stage => stage.acceptance),
    Array(9).fill({source:'evidence',result:'verified',commits:[sha]}))
  const host = mount()
  const view = createMilestonesView({container:host,call:()=>model})
  await view.ready
  assert.match(one(byClass(host,'gov-mq-head')).textContent,/9 \/ 11 已验收（已核验）/)
  assert.equal(find(host,el => el.dataset.msId && el.dataset.msState === 'accepted').length,9)
  assert.equal(tab(host,'M10').dataset.msState,'active')
  assert.equal(tab(host,'M11').dataset.msState,'pending')
  assert.match(one(find(host,el => el.getAttribute('role') === 'tabpanel')).textContent,/目标分支提交已核验/)
  const plan = join(root,'docs','开发计划.md')
  writeFileSync(plan,readFileSync(plan,'utf8').replace('## 里程碑进度','## 里程碑进度\n\n### v1'))
  const grouped = {...loadMilestones(root,tasks),ownership:{status:'managed'}}
  assert.equal(grouped.groups[0].counts.accepted,0)
  assert.equal(grouped.groups[0].verifiedCount,9)
  view.setSummary({...summary(),milestones:grouped})
  assert.match(one(byClass(host,'gov-ms-version')).textContent,/计划已验收 0\/11 · 证据已核验 9\/11/)
  view.destroy()
})

test('receipt claiming verification without a valid commit is not rendered as verified',async () => {
  for (const commits of [[],[fullSha,'HEAD']]) {
    const host = mount(), state = milestones()
    state.stages = [state.stages[8]]
    state.stages[0].acceptance = {source:'evidence',result:'verified',commits}
    const view = createMilestonesView({container:host,call:()=>state})
    await view.ready
    assert.equal(tab(host,'M09').dataset.msState,'unknown')
    assert.match(host.textContent,/0 \/ 1 已验收（已核验）/)
    assert.match(host.textContent,/验收记录缺失或无效/)
    assert.doesNotMatch(host.textContent,/目标分支提交已核验|可达提交/)
    view.destroy()
  }
})

test('snapshot-backed subscription progress shows primary reset exactly; unreported secondary and Harness unknown',async () => {
  const host=mount(), calls=[]
  const view=createQuotaView({container:host,call:(method,params) => {
    calls.push([method,params]); return method==='snapshot.summary' ? summary() : report()
  }})
  await view.ready
  const sub = one(find(host,el => el.getAttribute('aria-label')==='订阅窗口额度'))
  const primary = one(tagName(sub,'progress'))
  assert.equal(primary.value,24)
  assert.equal(primary.max,100)
  assert.equal(primary.dataset.level,'safe')
  assert.match(sub.textContent,/周窗口.*未知/)
  assert.match(sub.textContent,/DSH \/ DeepSeek.*未知/)
  assert.match(sub.textContent,/Gemini CLI.*未知/)
  assert.equal(one(tagName(sub,'time')).getAttribute('datetime'),future)
  assert.match(sub.textContent,/2099-12-30 01:30:11 UTC.*剩余/)
  assert.deepEqual(calls,[['snapshot.summary',{}],['cost.budget.state',{}]])
  assert.doesNotMatch(host.textContent,/DO_NOT_RENDER_RAW_PROFILE_NAME/)
  view.destroy()
})
test('stronger and explicit Codex window payloads render 80% marker and available secondary telemetry',async () => {
  const host=mount()
  const view=createQuotaView({container:host,call:method=>method==='snapshot.summary'?summary({quota:{
    'profile-codex':{limitId:'codex',primary:{usedPercent:80,resetsAt:unixReset},secondary:{usedPercent:32,resetsAt:unixReset}},
  }}):report({amount:60,unreported:0})})
  await view.ready
  const sub = one(find(host,el => el.getAttribute('aria-label')==='订阅窗口额度'))
  assert.deepEqual(tagName(sub,'progress').map(el => [el.value,el.dataset.level]),[[80,'warn'],[32,'safe']])
  assert.equal(find(sub,el => el.dataset.threshold==='80').length,2)
  view.destroy()
})
test('quota_blocked is from current execution only; no conversion from unrelated amounts or duration',async () => {
  const host=mount()
  const view=createQuotaView({container:host,call:method=>method==='snapshot.summary'?summary({blocked:true,quota:{
    'profile-codex':{usedPercent:100,resetsAt:unixReset,message:'Codex account quota exhausted'},
    'profile-dsh':{balance:0,elapsedMs:14400000},
  }}):report()})
  await view.ready
  const sub = one(find(host,el => el.getAttribute('aria-label')==='订阅窗口额度'))
  assert.match(sub.textContent,/受阻运行：T-cost \/ R-blocked.*quota_blocked/)
  assert.match(sub.textContent,/换配置接力/)
  assert.equal(tagName(sub,'button').length,0)
  assert.equal(tagName(sub,'progress').length,0,'flat decisive meter must not be assigned to an arbitrary window')
  view.setSummary(summary({legacyRun:true,seq:2}))
  assert.doesNotMatch(host.textContent,/R-old|受阻运行/)
  view.destroy()
})
test('cost shows soft warning, coverage, missing usage and only privacy-safe source/amount/scope',async () => {
  const host=mount()
  const view=createQuotaView({container:host,call:method=>method==='snapshot.summary'?summary():report()})
  await view.ready
  const panel = one(find(host,el => el.getAttribute('aria-label')==='按量成本预算'))
  assert.equal(one(tagName(panel,'progress')).dataset.level,'warn')
  assert.match(panel.textContent,/软告警.*至少 80%/)
  assert.match(panel.textContent,/单工单限额.*未知/)
  assert.match(panel.textContent,/执行 12 次|执行 12/)
  assert.match(panel.textContent,/已有费用证据 10/)
  assert.match(panel.textContent,/未报告 1/)
  assert.match(panel.textContent,/unreported_usage.*未知/)
  assert.match(panel.textContent,/dsh-cost-meter.*原生会话.*78\.90 CNY.*51 \/ 3/)
  assert.doesNotMatch(panel.textContent,/SECRET_KEY|RAW_SESSION|RAW_RUN|example\.invalid|PRIVATE_PROVIDER_STRING/)
  view.destroy()
})
test('project and task limits have independent meters; enforcement is new dispatch only',async () => {
  const host=mount(), calls=[]
  const view=createQuotaView({container:host,call:(method,params)=>{
    calls.push([method,params])
    return method==='snapshot.summary' ? summary() : report({amount:125,reached:true,taskId:params.taskId})
  }})
  await view.ready
  await view.setTask('T-cost')
  const panel = one(find(host,el => el.getAttribute('aria-label')==='按量成本预算'))
  assert.deepEqual(tagName(panel,'progress').map(el=>el.value),[100,100])
  assert.match(panel.textContent,/硬截断.*daily_limit · task_limit/)
  assert.match(panel.textContent,/不会终止在途 Run/)
  assert.deepEqual(calls.at(-1),['cost.budget.state',{taskId:'T-cost'}])
  assert.ok(calls.every(([method])=>['snapshot.summary','cost.budget.state'].includes(method)))
  view.destroy()
})
test('budget task fallback is the selected summary cost, never an arbitrary task',async () => {
  const host=mount()
  const view=createQuotaView({container:host,call:(method,args) => {
    if (method === 'snapshot.summary') return summary()
    if (args.taskId) throw Error('not exposed')
    return report()
  }})
  await view.ready
  assert.doesNotMatch(host.textContent,/单工单限额（T-cost）/)
  await view.setTask('T-cost')
  const task = one(find(host,row=>row.getAttribute('aria-label')==='单工单限额（T-cost）'))
  assert.equal(task.value,80)
  assert.equal(task.dataset.level,'warn')
  view.destroy()
})
test('expired reset, corrupt budget and unmeasured zero do not masquerade as fresh telemetry',async () => {
  const host=mount()
  let data=report({amount:0,corrupt:true})
  const view=createQuotaView({container:host,call:method=>method==='snapshot.summary'?summary({
    quota:{'profile-codex':{usedPercent:100,resetsAt:1,message:'Codex rate limit update'}}
  }):data})
  await view.ready
  assert.equal(tagName(host,'progress').length,0)
  assert.match(host.textContent,/上次窗口已到重置时间/)
  assert.match(host.textContent,/费用台账无法核验/)
  data=report({amount:0})
  await view.refresh()
  assert.equal(tagName(host,'progress').length,0)
  assert.match(host.textContent,/缺少完整计量证据/)
  view.destroy()
})
test('cross-project stale budget reply cannot leak into the newly injected summary',async () => {
  const host=mount()
  let next = summary(), release
  const view=createQuotaView({container:host,call:method=>method==='snapshot.summary' ? next : new Promise(resolve=>{release=resolve})})
  await flush()
  next=summary({epoch:'epoch-b',project:'p2'})
  view.setSummary(next)
  release(report())
  await view.ready
  assert.doesNotMatch(host.textContent,/78\.90 CNY/)
  const current=view.refresh()
  await flush()
  release(report({project:'p2'}))
  await current
  assert.match(host.textContent,/78\.90 CNY/)
  view.destroy()
})
test('explicit refresh notifies host, and mounted views remain CSP-safe without autonomous polling',async () => {
  const host=mount(), calls=[]
  let refreshes=0
  const view=createQuotaView({container:host,onRefresh:()=>{refreshes++},
    call:method=>{calls.push(method);return method==='snapshot.summary'?summary():report()}})
  await view.ready
  await one(tagName(host,'button')).fire('click')
  assert.equal(refreshes,1)
  assert.deepEqual(calls,['snapshot.summary','cost.budget.state','snapshot.summary','cost.budget.state'])
  view.destroy()
  assert.equal(host.childNodes.length,0)
  for (const name of ['milestones-view.js','quota-view.js']) {
    const source=readFileSync(new URL(name,import.meta.url),'utf8')
    assert.doesNotMatch(source,/\b(?:innerHTML|outerHTML|insertAdjacentHTML|setInterval|setTimeout)\b|\.style\b|https?:\/\//)
  }
  const css=readFileSync(new URL('milestones-quota.css',import.meta.url),'utf8')
  assert.match(css,/@container ao-mq/)
  assert.match(css,/repeating-linear-gradient/)
  assert.doesNotMatch(css,/@import|url\(/)
})

test('multiple profiles sharing one Harness adapter deduplicate into a single subscription card',async () => {
  const host=mount()
  const base=buildSnapshotSummary({
    project:{id:'p-dedupe',path:'E:/synthetic/dedupe'},
    epoch:'ep-1',highWaterSeq:1,events:[],tasks:[],runs:[],
    profiles:[
      {id:'codex-worker',name:'DO_NOT_SHOW_1',adapter:'codex'},
      {id:'codex-review',name:'DO_NOT_SHOW_2',adapter:'codex'},
      {id:'codex-git',name:'DO_NOT_SHOW_3',adapter:'codex'},
      {id:'dsh-main',name:'DO_NOT_SHOW_4',adapter:'dsh'},
      {id:'dsh-api',name:'DO_NOT_SHOW_5',adapter:'dsh'},
      {id:'agy-helium-high',name:'DO_NOT_SHOW_6',adapter:'acp'},
      {id:'agy-neon-high',name:'DO_NOT_SHOW_7',adapter:'acp'},
    ],
    quota:{
      'codex-review':{limitId:'codex',primary:{usedPercent:35,resetsAt:unixReset},secondary:{usedPercent:18,resetsAt:unixReset}},
    },
    usage:{'codex-worker':{inputTokens:1000,cachedInputTokens:750}},
  })
  const view=createQuotaView({container:host,call:method=>method==='snapshot.summary'?base:report()})
  await view.ready
  const sub=one(find(host,el=>el.getAttribute('aria-label')==='订阅窗口额度'))
  assert.equal(byClass(sub,'gov-meter-card').length,3)
  assert.match(sub.textContent,/Codex CLI.*覆盖 3 个配置/)
  assert.match(sub.textContent,/DSH \/ DeepSeek.*覆盖 2 个配置/)
  assert.match(sub.textContent,/Antigravity \/ ACP.*覆盖 2 个配置/)
  assert.match(sub.textContent,/缓存命中率：75%/)
  assert.doesNotMatch(sub.textContent,/DO_NOT_SHOW_/)
  view.destroy()
})

test('版本首屏折叠历史，跨组键盘只走可见 canonical 阶段，计划与结构化核验分列',async () => {
  const host = mount()
  const model = {ownership:{status:'managed'},currentId:'M12',groups:[
    {id:'v1',stageIds:['M01','M11'],defaultCollapsed:true,counts:{accepted:1},verifiedCount:0},
    {id:'v1.1',stageIds:['M12','M13'],defaultCollapsed:false,hasCurrent:true,counts:{accepted:0},verifiedCount:1},
  ],stages:[
    {id:'M01',status:'已验收',acceptance:{source:'plan'}},
    {id:'M11',status:'进行中',versionGroup:'v1'},
    {id:'M12',displayId:'M1',versionGroup:'v1.1',acceptance:{source:'evidence',result:'verified',commits:[fullSha]}},
    {id:'M13',displayId:'M2',versionGroup:'v1.1',status:'待开始'},
  ]}
  const narrow = buildSnapshotSummary({...summary(),events:[],milestones:model})
  assert.deepEqual(narrow.milestones.groups,model.groups)
  const view = createMilestonesView({container:host,call:()=>model})
  await view.ready
  const toggle = key => one(find(host,el => el.dataset.msVersion === key))
  assert.equal(toggle('v1').getAttribute('aria-expanded'),'false')
  assert.match(toggle('v1').textContent,/计划已验收 1\/2 · 证据已核验 0\/2/)
  assert.match(toggle('v1.1').textContent,/M1–M2/)
  assert.match(toggle('v1.1').textContent,/计划已验收 0\/2 · 证据已核验 1\/2/)
  assert.equal(selected(host).dataset.msId,'M12')
  assert.match(selected(host).textContent,/M1（M12）/)
  assert.match(one(byClass(host,'gov-ms-detail')).textContent,/v1\.1 · M1（M12）/)
  await selected(host).fire('keydown','ArrowLeft')
  assert.equal(selected(host).dataset.msId,'M13')
  await toggle('v1').fire('click')
  assert.equal(tab(host,'M11').dataset.msState,'active')
  await tab(host,'M11').fire('click')
  await selected(host).fire('keydown','ArrowRight')
  assert.equal(host.ownerDocument.activeElement,tab(host,'M12'))
  await tab(host,'M01').fire('click')
  assert.match(host.textContent,/计划标示：已验收/)
  await toggle('v1').fire('click')
  assert.equal(selected(host).dataset.msId,'M12')
  assert.equal(host.ownerDocument.activeElement,toggle('v1'))
  await toggle('v1.1').fire('click')
  assert.equal(find(host,el => el.dataset.msId).length,0)
  assert.match(host.textContent,/所有版本均已折叠/)
  view.setSummary(narrow)
  view.setSummary({...narrow,project:{path:'other'}})
  assert.equal(selected(host).dataset.msId,'M12')
  view.destroy()
})


test('ownership controls refresh and snapshot before stage/group access; revoked access drops detail, not a new-plan guide',async () => {
  const host = mount(), view = createMilestonesView({container:host,call:()=>milestones()})
  await view.ready
  await tab(host,'M09').fire('click')
  for (const [status, expected] of [
    ['external_unapproved',/等待用途确认.*仅参考.*只读展示.*复制指定内容.*授权维护指定内容.*下一步/],
    ['recovery_required',/恢复隔离.*暂停维护和新建.*原件备份/], ['reference_only',/仅参考.*不自动解析展示.*不改写/],
    ['absent',/暂无里程碑计划.*主控可自动创建/], ['future',/归属未知.*已隐藏计划/],
  ]) {
    const model = {ownership:{status,message:'<img src=x>诊断回执'}}
    for (const key of ['stages','groups','currentId','path']) Object.defineProperty(model,key,{get(){throw Error('blocked '+key)}})
    view.setSummary({milestones:model})
    assert.match(host.textContent,expected)
    assert.equal(tagName(host,'img').length,0)
    assert.equal(find(host,el => el.dataset.msId || el.getAttribute('role') === 'tabpanel').length,0)
    assert.doesNotMatch(host.textContent,/已验收|已核验|T-verified|阶段 M09/)
    assert.equal(tagName(host,'button').some(el=>el.textContent.includes('复制里程碑')),status==='absent')
    if (['external_unapproved','recovery_required'].includes(status)) assert.match(host.textContent,/\x3cimg src=x>诊断回执/)
    if (status==='recovery_required') assert.equal(one(find(host,el=>el.getAttribute('role')==='alert')).dataset.ownership,status)
    const fresh = mount(), freshView = createMilestonesView({container:fresh,call:()=>model})
    await freshView.ready
    assert.match(fresh.textContent,expected)
    freshView.destroy()
  }
  view.destroy()
})

test('四种展示授权不扩展写权；空授权范围不建议向原文粘贴模板，清单变更不产生绿灯',async () => {
  const host=mount(), model={stages:[{id:'M16',displayId:'M4',planStatus:'已验收',status:'待验收',
    acceptance:{source:'evidence',result:'manifest-change',commits:[fullSha]}}]}
  const view = createMilestonesView({container:host,call:()=>model})
  await view.ready
  for (const [status,expected] of [
    ['managed',/调度自建.*维护调度自建条目/], ['readonly_display',/只读展示.*不可改写原文/],
    ['copy_to_managed',/调度自管副本.*不改写外部原文/], ['managed_sections',/指定条目授权维护.*其他部分不可改写/],
  ]) {
    view.setSummary({milestones:{...model,ownership:{status}}})
    assert.match(host.textContent,expected)
    assert.match(host.textContent,/计划已验收 1\/1/)
    assert.match(tab(host,'M16').textContent,/M4（M16）/)
    assert.notEqual(tab(host,'M16').dataset.msState,'accepted')
    const detail = one(byClass(host,'gov-ms-detail'))
    assert.match(detail.textContent,/计划状态 · 已验收.*登记提交修改了验收清单/)
    assert.equal(find(host,el=>el.dataset.evidenceState==='verified' || el.dataset.status==='done').length,0)
    assert.doesNotMatch(detail.textContent,/目标分支提交已核验|登记的可达提交/)
    view.setSummary({milestones:{ownership:{status},stages:[]}})
    assert.match(host.textContent,/获准范围内暂无可展示/)
    assert.equal(tagName(host,'button').some(el=>el.textContent.includes('模板')),false)
  }
  view.destroy()
})


test('modern keeps stale results only for ordinary transport failure, not explicit partial ownership or delayed wider reply',async()=>{
  const host=mount()
  let result = {...milestones(),ownership:{status:'managed'}}
  let release
  const view=createMilestonesView({container:host,call:()=>typeof result==='function' ? result() : result})
  await view.ready
  result=()=>{throw Error('temporary connection outage')}
  await view.refresh()
  assert.match(host.textContent,/保留上次结果/)
  assert.equal(tab(host,'M09').dataset.msState,'accepted')
  result={ownership:{status:'readonly_display'},get groups(){assert.fail('must not inspect stage groups')}}
  await view.refresh()
  assert.match(host.textContent,/只读展示.*未收到获准范围的阶段数据/)
  assert.equal(find(host,el=>el.dataset.msId).length,0)
  result=()=>new Promise(resolve=>{release=resolve})
  const pending=view.refresh()
  await flush()
  view.setSummary({milestones:{ownership:{status:'recovery_required'}}})
  release(milestones())
  await pending
  assert.match(host.textContent,/恢复隔离/)
  assert.doesNotMatch(host.textContent,/阶段 M09|已核验/)
  view.destroy()
})

test('M19-04：四区按明确计划条目、真实关联工单拆分，普通工单进度不等于机器核验',async()=>{
  const host=mount(), chosen=[]
  const stage={id:'M12',status:'进行中',title:'首阶段',evidence:'条件 A；条件 B\n条件 C',
    remaining:'修订下一项;[x] 显式完成；剩余二；剩余三；剩余四',taskIds:['A','B','missing','A'],
    tasks:[{id:'A',status:'done',title:'完工记录'},{id:'missing',title:'',status:''}]}
  const model={ownership:{status:'managed'},stages:[stage],currentId:'M12'}
  const view=createMilestonesView({container:host,call:()=>model,onSelectTask:id=>chosen.push(id)})
  await view.ready
  view.setSummary({milestones:model,tasks:[{id:'B',status:'review',title:'等待验收'},{id:'unrelated',status:'done',title:'无关工单'}]})
  const grid=one(byClass(host,'gov-ms-business')), [goals,remaining,done,active]=grid.childNodes
  assert.equal(tagName(goals,'li').length,3)
  assert.match(one(byClass(host,'gov-ms-work-summary')).textContent,/1\/2 已完成.*未经核验.*1 待验收.*1 个登记 ID/)
  assert.doesNotMatch(grid.textContent,/无关工单/)
  assert.match(done.textContent,/完工记录.*显式完成/);assert.doesNotMatch(remaining.textContent,/显式完成/)
  await one(find(active,n=>n.dataset.taskId==='B')).fire('click');assert.deepEqual(chosen,['B'])
  const more=one(tagName(remaining,'button'))
  assert.equal(tagName(remaining,'li')[3].hidden,true);await more.fire('click')
  assert.equal(more.getAttribute('aria-expanded'),'true');assert.equal(tagName(remaining,'li')[3].hidden,false)
  const body=one(byClass(host,'gov-ms-verification__body')), toggle=one(tagName(one(byClass(host,'gov-ms-verification__bar')),'button'))
  assert.equal(body.hidden,true);await toggle.fire('click');assert.equal(body.hidden,false)
  assert.match(body.textContent,/目标分支提交核验/)
  view.setSummary({milestones:{...model,stages:[{...stage,taskIds:[],tasks:[],status:'已验收'}]}})
  assert.match(one(byClass(host,'gov-ms-work-summary')).textContent,/尚未关联工单（不估算进度）/)
  assert.equal(tagName(host,'progress').length,0)
  assert.equal(one(byClass(host,'gov-ms-verification__body')).hidden,false)
  assert.match(one(byClass(host,'gov-ms-verification__bar')).textContent,/计划已标完成，但尚无通过的机器核验/)
  view.destroy()
})

test('M19-04 真实 Chrome 双主题：业务四区优先、披露按钮可用、文本无遮挡', {skip:!process.env.AO_TEST_BROWSER,timeout:60000},async t=>{
  const {createServer}=await import('node:http'), {execFile}=await import('node:child_process')
  const {promisify}=await import('node:util')
  async function check() {
    const {createM11Workspace}=await import('/m11-workspace.js')
    const q=s=>document.querySelector(s)
    const stage={id:'M12',displayId:'M1',versionGroup:'v1.1',status:'进行中',title:'里程碑布局',
      evidence:'可读性；兼容性',remaining:'补充说明；检查集成；测量对比度；确认导出；[x] 完成首版',
      tasks:[{id:'T-A',title:'待办工单',status:'review'},{id:'T-B',title:'已交付',status:'done'}]}
    const history=Array.from({length:11},(_,i)=>({id:'M'+String(i+1).padStart(2,'0'),status:'已验收'}))
    const upcoming=Array.from({length:4},(_,i)=>({id:'M'+(13+i),displayId:'M'+(2+i),status:'待开始'}))
    const approved={currentId:stage.id,stages:[...history,stage,...upcoming],ownership:{status:'managed'},
      groups:[{id:'v1',defaultCollapsed:true,stageIds:history.map(r=>r.id)},
        {id:'v1.1',hasCurrent:true,stageIds:[stage.id,...upcoming.map(r=>r.id)]}]}
    let model=approved, seq=0, deltas=0, milestoneReads=0, project='fixture-project', epoch='fixture:e1'
    const errors=[]
    const host=createM11Workspace({onSummary:()=>{},onError:e=>errors.push(e.message),onLegacy:()=>{},
      scheduler:{setTimeout:()=>1,clearTimeout:()=>{}},call:async(method,params)=>{
        if(method==='snapshot.summary')return {version:1,epoch,highWaterSeq:0,project:{path:project},
          tasks:[],runs:[],recentEvents:[],pendingRequests:[],counts:{}}
        if(method==='snapshot.delta'){
          if(params.cursor.seq!==seq || params.cursor.epoch!==epoch)throw Error('fixture cursor mismatch')
          deltas++;seq++
          return {mode:'delta',epoch,fromSeq:seq-1,highWaterSeq:seq,counts:{},
            changedTasks:[],removedTaskIds:[],changedRuns:[],removedRunIds:[],pendingRequests:[],
            newEvents:[{seq,type:'usage',data:{outputTokens:1}}],recentEventOrder:[seq]}
        }
        if(method==='milestones.state'){milestoneReads++;return model}
        throw Error('意外调用 '+method)
      }})
    q('#workbench').hidden=false
    q('#baton-project-topbar').hidden=false
    await host.start()
    await host.select('milestones')
    q('#m11-stage').scrollTop=0
    const sections=[...document.querySelectorAll('.gov-ms-business > section')].map(e=>e.getBoundingClientRect())
    const bar=q('.gov-ms-verification__bar')
    const grid=q('.gov-ms-business').getBoundingClientRect()
    const cols=sections[0].top===sections[1].top && sections[2].top===sections[3].top && sections[0].right<=sections[1].left && sections[0].bottom<=sections[2].top
    const ahead=grid.bottom<=bar.getBoundingClientRect().top
    const scrollport=q('#m11-stage').getBoundingClientRect()
    const visible=r=>r.top>=scrollport.top && r.bottom<=scrollport.bottom
    const firstItems=[...document.querySelectorAll('.gov-ms-business > section:nth-child(-n+2) li:first-child')]
    const firstFold=firstItems.length===2 && firstItems.every(n=>visible(n.getBoundingClientRect()))
    const openTabs=[...document.querySelectorAll('#m11-stage [role="tab"]')]
    const versioned=openTabs.length===5 && openTabs[0].dataset.msId==='M12' && openTabs[0].tabIndex===0 &&
      q('.gov-ms-version[data-ms-version="v1"]').getAttribute('aria-expanded')==='false'
    const toggle=bar.querySelector('button'), closed=toggle.getAttribute('aria-expanded')==='false'
    toggle.click();const open=toggle.getAttribute('aria-expanded')==='true' && !q('.gov-ms-verification__body').hidden
    const samples=[]
    function sample(){
      for(const node of document.querySelectorAll('.gov-ms-business *, .gov-ms-work-summary *, .gov-ms-verification__bar *')){
        if(![...node.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))continue
        const rect=node.getBoundingClientRect();if(!rect.width || !rect.height)continue
        const rgba=css=>css.match(/[\d.]+/g).map(Number)
        const blend=(fg,bg)=>fg.slice(0,3).map((v,i)=>v*(fg[3]??1)+bg[i]*(1-(fg[3]??1)))
        const luminance=rgb=>{const [r,g,b]=rgb.map(x=>{const v=x/255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4});return .2126*r+.7152*g+.0722*b}
        const layers=[]
        for(let cur=node;cur;cur=cur.parentElement)layers.push(rgba(getComputedStyle(cur).backgroundColor))
        const bg=layers.reduceRight((back,layer)=>blend(layer,back),[255,255,255])
        const a=luminance(blend(rgba(getComputedStyle(node).color),bg)),b=luminance(bg)
        samples.push([(Math.max(a,b)+.05)/(Math.min(a,b)+.05),node.textContent.slice(0,30)])
      }
    }
    sample()
    const verify=()=>q('.gov-ms-verification__bar button')
    const remaining=()=>q('.gov-ms-business section:nth-child(2) button')
    remaining().click()
    verify().focus()
    const before=milestoneReads, from=deltas
    await host.refresh({automatic:true})
    const deltaKeeps=milestoneReads===before+1 && deltas===from+1 && document.activeElement===verify() &&
      verify().getAttribute('aria-expanded')==='true' && remaining().getAttribute('aria-expanded')==='true' &&
      !q('.gov-ms-business section:nth-child(2) li:nth-child(4)').hidden
    remaining().focus()
    await host.refresh({automatic:true})
    const remainingFocus=document.activeElement===remaining()
    model={...approved,ownership:{status:'reference_only'}}
    await host.refresh({automatic:true})
    const revoked=!q('.gov-ms-detail') && !q('.gov-ms-business') && !q('.gov-ms-verification__body')
    model=approved
    await host.refresh({automatic:true})
    const restoredDefaults=verify().getAttribute('aria-expanded')==='false' &&
      remaining().getAttribute('aria-expanded')==='false'
    model={...approved,stages:[...history,{...stage,status:'已验收'},...upcoming]}
    await host.refresh({automatic:true})
    const warning=q('.gov-ms-verification__bar[data-warning]') && verify().getAttribute('aria-expanded')==='true'
    sample()
    const stageOverflow=q('#m11-stage').scrollWidth-q('#m11-stage').clientWidth
    remaining().click()
    host.reset()
    project='another-project';epoch='fixture:e2';seq=0
    const nextStage={...stage,title:'第二项目阶段',evidence:'仅第二项目的目标'}
    model={...approved,stages:[...history,nextStage,...upcoming]}
    await host.start()
    await host.select('milestones')
    const switched=verify().getAttribute('aria-expanded')==='false' &&
      remaining().getAttribute('aria-expanded')==='false' && q('.gov-ms-business').textContent.includes('仅第二项目的目标') &&
      !q('.gov-ms-business').textContent.includes('可读性')
    if(errors.length)throw Error(errors.join('; '))
    host.reset()
    return {viewport:[innerWidth,innerHeight],cols,ahead,closed,open,firstFold,versioned,deltaKeeps,remainingFocus,
      revoked,restoredDefaults,switched,warning:Boolean(warning),deltas,milestoneReads,count:samples.length,
      min:Math.min(...samples.map(x=>x[0])),weak:samples.filter(x=>x[0]<4.5),
      overflow:Math.max(stageOverflow,document.documentElement.scrollWidth-innerWidth),
      bounds:[grid.left,grid.right,innerWidth],scrollport:[scrollport.top,scrollport.bottom],firstRow:[sections[0].top,sections[0].bottom]}
  }
  const server=createServer((req,res)=>{try{
    const url=new URL(req.url,'http://localhost')
    if(url.pathname==='/'){
      // Size the document viewport rather than the OS-specific browser frame.
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end('<!doctype html><meta charset="utf-8"><iframe width="1024" height="640" style="border:0" src="/scene'+(url.search==='?dark'?'?dark':'?light')+'"></iframe>');return
    }
    if(url.pathname==='/scene'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      const html=readFileSync(new URL('../index.html',import.meta.url),'utf8')
        .replace(/\x3cscript[^>]+>\x3c\/script>/g,'')
        .replace('data-theme="light"','data-theme="'+(url.search==='?dark'?'dark':'light')+'"')
        .replace('</head>','<script type="module" src="/scene-run.js"></script></head>')
      res.end(html);return
    }
    if(url.pathname==='/scene-run.js'){
      res.setHeader('Content-Type','text/javascript; charset=utf-8')
      res.end('try{parent.document.title=JSON.stringify(await ('+check.toString()+')())}catch(e){parent.document.title=e.message}')
      return
    }
    if(!/^\/(?:views\/)?[\w-]+\.(?:js|css)$/.test(url.pathname)){res.writeHead(404).end();return}
    const bytes=readFileSync(new URL('..'+url.pathname,import.meta.url))
    res.setHeader('Content-Type',url.pathname.endsWith('.css')?'text/css':'application/javascript');res.end(bytes)
  }catch{res.writeHead(404).end()}})
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  try{for(const theme of ['light','dark']){
    const parent=realpathSync(tmpdir()),profile=mkdtempSync(join(parent,'m90-'))
    try{
      const {stdout}=await promisify(execFile)(process.env.AO_TEST_BROWSER,['--headless','--disable-gpu','--disable-extensions','--disable-background-networking','--no-first-run','--disable-sync','--window-size=1280,900','--force-device-scale-factor=1','--user-data-dir='+profile,'--virtual-time-budget=2000','--dump-dom','http://127.0.0.1:'+server.address().port+'/?'+theme],{windowsHide:true,timeout:22000,maxBuffer:4*1024*1024})
      const title=stdout.match(/<title>(.*?)<\/title>/)?.[1];assert.ok(title?.startsWith('{'),title)
      const r=JSON.parse(title);t.diagnostic(theme+' '+JSON.stringify(r))
      assert.deepEqual(r.viewport,[1024,640]);assert.ok(r.cols && r.ahead && r.closed && r.open && r.firstFold && r.versioned && r.deltaKeeps && r.remainingFocus && r.revoked && r.restoredDefaults && r.switched && r.warning && r.min>=4.5 && r.count>10 && r.overflow<=1 && r.bounds[0]>=0 && r.bounds[1]<=r.bounds[2],JSON.stringify(r))
    }finally{assert.equal(dirname(realpathSync(profile)),parent);rmSync(profile,{recursive:true,force:true,maxRetries:8,retryDelay:100});assert.equal(existsSync(profile),false)}
  }}finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

test('旧服务窄快照与直接读取都撤下已显示计划且不附带旧正文',async()=>{
  const host = mount()
  const {ownership:_,...old} = milestones()
  old.stages = [{id:'M99',title:'HIDDEN_TITLE_FIXTURE',evidence:'HIDDEN_EVIDENCE_FIXTURE'}]
  old.path = 'HIDDEN_PATH_FIXTURE'
  let response = milestones()
  const view = createMilestonesView({container:host,call:method=>viewCommand(method,response)})
  await view.ready
  assert.ok(tab(host,'M10'))
  const check = () => {
    assert.equal(find(host,el=>el.getAttribute('role')==='tab').length,0)
    assert.match(host.textContent,/已隐藏计划正文.*升级/)
    assert.doesNotMatch(host.textContent,/HIDDEN_|阶段 M10|0 \/ 0|六列/)
  }
  view.setSummary(viewCommand('snapshot.summary',{...summary({seq:2}),milestones:old}))
  check()
  view.setSummary(summary({seq:3}))
  assert.ok(tab(host,'M10'))
  response = old
  await view.refresh()
  check()
  view.setSummary({...summary({seq:4}),milestones:old})
  check()
  view.destroy()
})
