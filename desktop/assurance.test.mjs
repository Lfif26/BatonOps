import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { viewSnapshot } from './bridge.mjs'

const source = await readFile(new URL('assurance.js', import.meta.url), 'utf8')
const commit = 'c'.repeat(40)
const prior = 'd'.repeat(40)
const revision = 'a'.repeat(40) + '/' + 'b'.repeat(40)

class FakeOption {
  constructor(text, value) {
    this.option = true
    this.text = text
    this.value = value
    this.disabled = false
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = tag
    this.children = []
    this.options = []
    this.textContent = ''
    this.className = ''
    this.value = ''
    this.type = ''
    this.placeholder = ''
    this.disabled = false
    this.onclick = null
    this.isConnected = true
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue
      this.children.push(node)
      if (this.tagName === 'select' && node.option === true) this.options.push(node)
    }
  }
  replaceChildren(...nodes) {
    this.children = []
    if (this.tagName === 'select') this.options = []
    this.append(...nodes)
  }
  closest() {
    return {open: true}
  }
}

function textOf(node) {
  return String(node.textContent ?? '') + (node.children || []).map(textOf).join('')
}

function walk(node, result = []) {
  result.push(node)
  for (const child of node.children || []) walk(child, result)
  return result
}

function findButton(root, text) {
  return walk(root).find((node) => node.tagName === 'button' && textOf(node) === text)
}

function findInput(root) {
  return walk(root).find((node) => node.tagName === 'input')
}

function loadApi() {
  const context = {
    document: {createElement: (tag) => new FakeNode(tag)},
    Option: FakeOption,
    crypto: {randomUUID: () => 'request-' + (++context.requestId)},
    requestId: 0
  }
  vm.runInNewContext(source, context)
  return context.boardAssurance
}

function fixture(options = {}) {
  const task = {id: 'T-source', title: '来源工单', revision: 7, status: 'review', kind: 'worker'}
  const child = options.child || null
  const state = {
    roles: [
      {id: 'review', enabled: true, profileId: 'p'},
      {id: 'git', enabled: true, profileId: 'p'}
    ],
    plan: options.plan ?? null,
    repairs: [],
    latest: options.latest ?? {},
    history: options.history ?? [],
    repairLimit: options.repairLimit ?? {
      count: 3, limit: 3, blocked: true, queued: false, passed: false,
      revision, runId: 'R-source'
    }
  }
  const calls = []
  const run = {id:'R-source',taskId:task.id,target:'main',commitHash:commit,status:'succeeded',updatedAt:'2026-12-20T11:00:00Z'}
  const ctx = {
    snapshot: {
      tasks: [task, ...(child ? [child] : [])],
      project: options.project,
      runs: [run,...(options.runs??[])],
      profiles: [{id: 'p', name: '测试配置', model: 'fixture'}],
      modules: [],
      lastAcceptance: null
    },
    openDialog(title, nodes) {
      this.dialog = {title, nodes}
    },
    async call(method, params) {
      calls.push({method, params})
      if (method === 'assurance.state') return options.read ? options.read(params, state) : structuredClone(state)
      if (method === 'snapshot.taskDetail') return structuredClone({task:{...task,...options.detailTask}, runs:[{...run,...options.detailRun}], acceptancePlan:options.detailPlan??null, events:{items:options.events??[]}})
      if (method === 'task.review') return {runId:run.id,taskRevision:task.revision,revision}
      return {}
    },
    async refresh() {},
    notify(text) {
      this.notified.push(text)
    },
    selectTask(id) {
      this.selected = id
    },
    notified: [],
    dialog: null
  }
  return {task, child, ctx, calls, state, run}
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function open(api, item) {
  api.openAssurance(item.ctx, item.task)
  await flush()
  return item.ctx.dialog.nodes[0]
}

test('连续退回视图只在达到上限且当前版本没有排队或通过时要求确认', () => {
  const api = loadApi()
  const blocked = api.repairLimitView({repairLimit: {
    count: 3, limit: 3, blocked: true, queued: false, passed: false, revision, runId: 'R-source'
  }})
  assert.equal(blocked.needsConfirmation, true)
  assert.match(blocked.headline, /连续退回 3 \/ 3 次/)
  assert.match(blocked.guidance, /只对当前版本生效一次/)
  const queued = api.repairLimitView({repairLimit: {
    count: 3, limit: 3, blocked: true, queued: true, passed: false, revision
  }})
  assert.equal(queued.needsConfirmation, false)
  assert.match(queued.detail, /排队中的质量复核/)
  const passed = api.repairLimitView({repairLimit: {
    count: 3, limit: 3, blocked: true, queued: false, passed: true, revision
  }})
  assert.equal(passed.needsConfirmation, false)
  assert.match(passed.detail, /已通过质量复核/)
  assert.equal(api.repairLimitView({}), null)
})

test('达到上限点击质量验收先显示主动确认，确认请求绑定当前版本和请求 ID', async () => {
  const item = fixture()
  const root = await open(loadApi(), item)
  assert.match(textOf(root), /连续退回 3 \/ 3 次/)
  assert.match(textOf(root), /已达到项目上限/)
  findButton(root, '交给质量验收').onclick()
  assert.equal(item.calls.filter((call) => call.method === 'assurance.request').length, 0)
  assert.match(textOf(root), /确认只放行本次质量复核/)
  assert.match(textOf(root), /授权只绑定当前版本/)
  findInput(root).value = '桌面确认'
  findButton(root, '确认并继续本次复核').onclick()
  await flush()
  const call = item.calls.find((entry) => entry.method === 'assurance.request')
  assert.ok(call)
  assert.equal(call.params.mode, 'quality')
  assert.equal(call.params.expectedRevision, 7)
  assert.deepEqual({...call.params.repairOverride}, {acknowledged: true, revision, note: '桌面确认'})
  assert.match(call.params.requestId, /^request-/)
  assert.ok(item.ctx.notified.includes('已请求质量验收'))
})

test('未达上限和同版已排队时直接请求，不附加放行参数', async () => {
  for (const options of [
    {repairLimit: {count: 1, limit: 3, blocked: false, queued: false, passed: false, revision, runId: 'R-source'}},
    {repairLimit: {count: 3, limit: 3, blocked: true, queued: true, passed: false, revision, runId: 'R-source'}}
  ]) {
    const item = fixture(options)
    const root = await open(loadApi(), item)
    findButton(root, '交给质量验收').onclick()
    await flush()
    const call = item.calls.find((entry) => entry.method === 'assurance.request')
    assert.ok(call)
    assert.equal(call.params.repairOverride, undefined)
    assert.equal(textOf(root).includes('确认只放行本次质量复核'), false)
  }
})

test('达到上限重试质量角色同样要求确认，放行绑定被重试的源修订', async () => {
  const record = {
    id: 'RR-review', taskId: 'T-source', runId: 'R-source', childTaskId: 'T-review',
    childRunId: 'R-review', roleId: 'review', revision, decision: 'changes', status: 'changes',
    evidence: ['缺少边界测试'], lastError: ''
  }
  const child = {id: 'T-review', title: '质量验收', revision: 4, status: 'failed', kind: 'review'}
  const item = fixture({child, history: [record], latest: {review: record}})
  const root = await open(loadApi(), item)
  findButton(root, '重新运行这项验收').onclick()
  assert.equal(item.calls.filter((call) => call.method === 'assurance.retry').length, 0)
  assert.match(textOf(root), /确认在同一版本再复核一次/)
  findInput(root).value = '同版确认'
  findButton(root, '确认并继续本次复核').onclick()
  await flush()
  const call = item.calls.find((entry) => entry.method === 'assurance.retry')
  assert.ok(call)
  assert.equal(call.params.id, 'T-review')
  assert.equal(call.params.expectedRevision, 4)
  assert.deepEqual({...call.params.repairOverride}, {acknowledged: true, revision, note: '同版确认'})
})


test('验收首屏先给事实与后果，非历史且精确绑定的已合入凭证可复制', async () => {
  const row = {taskId:'T-source',runId:'R-source',roleId:'review',revision,head:revision.split('/')[0],tree:revision.split('/')[1],status:'pass',decision:'pass',
    childTaskId:'T-review',childRunId:'R-review',evidence:['原始审查证据']}
  const child={id:'T-review',kind:'review',status:'done',sourceTaskId:row.taskId}
  const runs=[{id:'R-review',taskId:'T-review',status:'succeeded'}]
  const event = {seq:2,taskId:row.taskId,runId:row.runId,type:'task.accepted',at:'2026-12-20T11:00:00Z',
    data:{taskRevision:6,runId:row.runId,targetRef:'refs/heads/main',commit,reviewedRevision:revision,
      projectCommit:commit,newRef:commit,oldRef:prior,changed:true,historicalOnly:false,merged:commit,
      operationId:'P-publication',deliveryKey:'D-delivery',mergedTree:prior}}
  const item = fixture({child,runs,latest:{review:row},history:[row],events:[event]})
  item.task.status='done'
  item.task.updatedAt=event.at
  const copied=[]
  item.ctx.copyText=async value=>copied.push(value)
  const root = await open(loadApi(),item)
  const text = textOf(root)
  const order = ['本次交付 · 质量通过','来源工单 · 已完成','目标与实际结果','下一步','原始证据与角色记录']
  for(const section of order)assert.ok(text.includes(section),text)
  for(let i=1;i<order.length;i++)assert.ok(text.indexOf(order[i])>text.indexOf(order[i-1]),text)
  assert.match(text,/已合入本地 main/)
  assert.match(text,/ccccccccccc…ccccccccccc/)
  assert.equal(text.includes(commit),false)
  assert.equal(walk(root).find(n=>n.tagName==='details').open,false)
  await findButton(root,'复制合入 SHA').onclick()
  assert.deepEqual(copied,[commit])
  for (const data of [
    {...event.data,historicalOnly:true}, {...event.data,targetRef:'refs/heads/other'},
    {...event.data,taskRevision:5}, {...event.data,changed:undefined}, {...event.data,newRef:prior},
    {...event.data,operationId:undefined}, {...event.data,deliveryKey:''}, {...event.data,mergedTree:'missing'},
    {...event.data,merged:prior}
  ]) {
    const invalid=fixture({latest:{review:row},events:[{...event,data}]})
    invalid.task.status='done'
    invalid.task.updatedAt=event.at
    const body=textOf(await open(loadApi(),invalid))
    assert.match(body,/合入状态待核实/)
    assert.doesNotMatch(body,/质量通过|已合入本地/)
  }
})

test('保持来源工单选择，刷新选项、正文、按钮和时间并拒绝迟到的旧状态',async()=>{
  let release
  const item=fixture({read(params,state){
    if(!release)return new Promise(resolve=>release=()=>resolve({...state,mergeStatus:'verifying_publish'}))
    return {...structuredClone(state),manualAcceptance:true,mergeHold:{active:true,reason:'用户要求停住'},mergeStatus:'pending_manual'}
  }})
  const api=loadApi()
  api.openAssurance(item.ctx,item.task)
  const root=item.ctx.dialog.nodes[0], picker=walk(root).find(n=>n.tagName==='select')
  assert.equal(picker.value,item.task.id)
  item.task.title='更新后的工单'
  item.task.updatedAt='2026-12-20 11:03'
  item.task.revision++
  item.ctx.snapshot.tasks.push({id:'T-added',title:'新工单',status:'queued'})
  api.refreshOpen()
  await flush()
  assert.equal(picker.value,item.task.id)
  assert.ok(picker.options.some(o=>o.text==='更新后的工单 · 待验收'))
  assert.ok(picker.options.some(o=>o.value==='T-added'))
  assert.match(textOf(root),/尚未合入 · 待手工验收/)
  assert.match(textOf(root),/用户要求停住/)
  assert.match(textOf(root),/11:03/)
  assert.equal(findButton(root,'质量通过后交给 Git 合并').disabled,true)
  release()
  await flush()
  assert.doesNotMatch(textOf(root),/正在核对合入结果/)
})

test('旧服务已有集成计划时禁用可能沿用合入授权的质量请求', async()=>{
  const item=fixture({plan:{integrate:true}})
  const root=await open(loadApi(),item)
  assert.equal(findButton(root,'交给质量验收').disabled,true)
  assert.match(textOf(root),/已有集成计划/)
  assert.match(textOf(root),/正在核对合入结果/)
})

test('人工登记与程序实测只显示同一版本、同一执行的独立来源',async()=>{
  const event={seq:3,taskId:'T-source',runId:'R-source',type:'review.recorded',data:{revision,passed:true}}
  const machine={...event,seq:4,type:'preflight.verification',data:{revision,measured:true}}
  const item=fixture({events:[event,machine],latest:{review:{taskId:'T-source',runId:'R-old',revision,decision:'pass'}}})
  const body=textOf(await open(loadApi(),item))
  assert.match(body,/人工登记复核：通过/)
  assert.match(body,/程序实测：有同版记录/)
  assert.match(body,/质量结论待核实/)
  const wrong=fixture({events:[{...event,runId:'R-old'},{...machine,data:{revision:'other'}}]})
  assert.doesNotMatch(textOf(await open(loadApi(),wrong)),/人工登记复核：通过|程序实测：有同版记录/)
})

test('断连及面板重开时旧按钮失效，恢复连接后可重新读取',async()=>{
  const item=fixture()
  const api=loadApi()
  const root=await open(api,item)
  const old= findButton(root,'交给质量验收')
  item.ctx.connected=false
  api.refreshOpen()
  old.onclick()
  assert.match(textOf(root),/连接中断，版本与合入状态待核实/)
  item.ctx.connected=true
  api.refreshOpen()
  await flush()
  const reopened=fixture()
  await open(api,reopened)
  findButton(root,'交给质量验收').onclick()
  assert.equal(findButton(root,'确认并继续本次复核'),undefined)
  assert.equal(item.calls.filter(call=>call.method==='assurance.request').length,0)
})

test('旧字段、冲突状态、紧急撤销和已合入都不能授予集成权限',async()=>{
  const clear={manualAcceptance:false,mergeHold:{active:false}}
  for(const [project,source,detail] of [
    [undefined,clear,undefined],
    [{policy:{manualAcceptance:false}},{},undefined],
    [{policy:{manualAcceptance:'false'}},clear,undefined],
    [{policy:{manualAcceptance:false},manualAcceptance:true},clear,undefined],
    [{policy:{manualAcceptance:false,emergencyRevocation:true}},clear,undefined],
    [{policy:{manualAcceptance:false}},{...clear,mergeStatus:'merged'},undefined],
    [{policy:{manualAcceptance:false}},{...clear,mergeStatus:'no_changes'},undefined],
    [{policy:{manualAcceptance:false}},{...clear,mergeStatus:'unverified'},undefined],
    [{policy:{manualAcceptance:false}},{...clear,mergeStatus:'unexpected'},undefined],
    [{policy:{manualAcceptance:false}},clear,{manualAcceptance:true,mergeHold:{active:true}}]
  ]) {
    const item=fixture({project,detailTask:detail,plan:{integrate:true},read:(_params,state)=>({...state,...source})})
    const root=await open(loadApi(),item)
    const integrate=findButton(root,'质量通过后交给 Git 合并')
    assert.equal(integrate.disabled,true)
    integrate.onclick()
    findButton(root,'交给质量验收').onclick()
    assert.equal(item.calls.some(call=>call.method==='assurance.request'),false)
    assert.equal(findButton(root,'确认并继续本次复核'),undefined)
  }
  const explicit=fixture({project:{policy:{manualAcceptance:false}},read:(_p,state)=>({...state,...clear})})
  assert.equal(findButton(await open(loadApi(),explicit),'质量通过后交给 Git 合并').disabled,true)
})

test('多个、截断、去身份、未绑定当前运行的验收记录不作为当前凭证',async()=>{
  const event={seq:1,taskId:'T-source',runId:'R-source',type:'task.accepted',at:'2026-12-20T11:00:00Z',
    data:{taskRevision:6,runId:'R-source',targetRef:'refs/heads/main',commit,reviewedRevision:revision,
      projectCommit:commit,newRef:commit,oldRef:prior,changed:true,historicalOnly:false,merged:commit,
      operationId:'P-publication',deliveryKey:'D-delivery',mergedTree:prior}}
  for(const [events,detailRun,missingRevision] of [
    [[event,{...event,seq:2}],undefined,false],
    [[event,{...event,seq:2,runId:undefined}],undefined,false],
    [[event],{commitHash:prior},false],
    [[event],{updatedAt:'2026-12-20T11:00:00.010Z'},false],
    [[{...event,seq:0}],undefined,false],
    [[{...event,truncated:true}],undefined,false],
    [[{...event,identityOmitted:true}],undefined,false],
    [[event],{id:'R-other'},false],
    [[{...event,data:undefined}],undefined,true]
  ]) {
    const item=fixture({events,detailRun})
    item.task.status='done'
    item.task.updatedAt=event.at
    if(missingRevision)delete item.task.revision
    const body=textOf(await open(loadApi(),item))
    assert.match(body,/合入状态待核实/)
    assert.doesNotMatch(body,/读取失败|已合入本地/)
  }
})

test('旧运行、历史标记、已有合入计划的质量或 Git 角色不得重试',async()=>{
  const record={id:'RR',taskId:'T-source',runId:'R-source',childTaskId:'T-review',
    roleId:'review',revision,decision:'changes',evidence:[]}
  const child={id:'T-review',kind:'review',revision:2,status:'failed'}
  for(const [row,plan] of [
    [{...record,runId:'R-old'},null],
    [{...record,historicalOnly:true},null],
    [record,{integrate:true}],
    [{...record,roleId:'git'},null],
  ]) {
    const item=fixture({child,plan,history:[row],latest:{[row.roleId]:row}})
    const root=await open(loadApi(),item)
    assert.equal(findButton(root,'重新运行这项验收'),undefined)
  }
})

test('旧版真实共享只读和空派生收据只宣告无改动，不宣告合入',async()=>{
  const at='2026-12-20T11:00:00.001Z'
  const event={seq:1,at,taskId:'T-source',runId:'R-source',type:'task.accepted'}
  const base=revision.split('/')[0]
  for(const [data,run,sourceTaskId] of [
    [{changed:false,sharedReadonly:true,isolation:'shared-readonly',isolationBase:base,reviewedRevision:revision},
      {isolation:'shared-readonly',isolationBase:base,commitHash:null},undefined],
    [{changed:false,emptyFork:true,commit,merged:prior,projectCommit:prior,reviewedRevision:revision},{commitHash:commit},'T-parent'],
  ]) {
    const item=fixture({events:[{...event,data}]})
    Object.assign(item.run,run)
    Object.assign(item.task,{status:'done',updatedAt:'2026-12-20T11:00:00.000Z',sourceTaskId})
    const root=await open(loadApi(),item)
    assert.match(textOf(root),/无改动 · 未写入目标分支/)
    assert.doesNotMatch(textOf(root),/已合入本地/)
    item.task.updatedAt='2026-12-20T11:01:00Z'
    assert.match(textOf(await open(loadApi(),item)),/合入状态待核实/)
  }
})

test('已有集成授权即使其余状态清楚也不可请求或重试；共享只读不走角色',async()=>{
  for(const options of [{plan:{integrate:true}},{}]){
    const item=fixture({...options,project:{policy:{manualAcceptance:false}},read:(_p,state)=>
      ({...state,manualAcceptance:false,mergeHold:{active:false}})})
    if(!options.plan)item.run.isolation='shared-readonly'
    const root=await open(loadApi(),item)
    assert.equal(findButton(root,'交给质量验收').disabled,true)
    assert.equal(findButton(root,'质量通过后交给 Git 合并').disabled,true)
    assert.match(textOf(root),options.plan?/正在核对合入结果/:/共享只读执行不运行验收角色/)
  }
})

test('仅当前子 Run 的终态明确结论可显示为本次质量结果',async()=>{
  const row={roleId:'review',taskId:'T-source',runId:'R-source',childTaskId:'T-review',
    childRunId:'R-review',revision,head:revision.split('/')[0],tree:revision.split('/')[1],status:'pass',decision:'pass'}
  const child={id:'T-review',status:'done',sourceTaskId:row.taskId}
  const childRun={id:'R-review',taskId:child.id,status:'succeeded'}
  for(const candidate of [row,{...row,status:'pending'},{...row,status:'superseded'},{...row,data:{historicalOnly:true}},
    {...row,meta:{incomplete:true}},{...row,childRunId:'R-old'},{...row,head:prior},{...row,tree:prior}]){
    const item=fixture({child,runs:[childRun],latest:{review:candidate}})
    const body=textOf(await open(loadApi(),item))
    assert.match(body,candidate===row?/质量通过/:/质量结论待核实/)
  }
  for(const sourceTaskId of ['T-source','T-unrelated']) {
    const item=fixture({child:{...child,sourceTaskId},runs:[childRun],latest:{review:row}})
    const body=textOf(await open(loadApi(),item))
    assert.match(body,sourceTaskId==='T-source'?/质量通过/:/质量结论待核实/)
  }
})

test('真实经典投影中的两个子单归属及角色必须同时相容',async()=>{
  const row={roleId:'review',taskId:'T-source',runId:'R-source',childTaskId:'T-review',
    childRunId:'R-review',revision,head:revision.split('/')[0],tree:revision.split('/')[1],status:'pass',decision:'pass'}
  for (const [fields, valid] of [
    [{parentId:'T-source',kind:'review'},true],
    [{sourceTaskId:null,parentId:'T-source',kind:'review'},true],
    [{sourceTaskId:'  ',parentId:'T-source',kind:'review'},true],
    [{sourceTaskId:'T-source',parentId:null,kind:'review'},true],
    [{sourceTaskId:'T-source',parentId:'',kind:'review'},true],
    [{sourceTaskId:' T-source ',parentId:'T-source',kind:'review'},true],
    [{parentId:'T-source'},true],
    [{sourceTaskId:'T-source',parentId:'T-unrelated',kind:'review'},false],
    [{sourceTaskId:'T-unrelated',parentId:'T-source',kind:'review'},false],
    [{parentId:'T-unrelated',kind:'review'},false],
    [{sourceTaskId:null,parentId:' ',kind:'review'},false],
    [{kind:'review'},false],
    [{sourceTaskId:'T-source',parentId:'T-source',kind:'git'},false],
    [{sourceTaskId:'T-source',parentId:'T-source',kind:'worker'},false]
  ]) {
    const child={id:row.childTaskId,status:'done',...fields}
    const item=fixture({child,runs:[{id:row.childRunId,taskId:child.id,status:'succeeded'}],latest:{review:row}})
    item.ctx.snapshot=viewSnapshot({...item.ctx.snapshot,project:{}})
    const text=textOf(await open(loadApi(),item))
    assert.match(text,valid?/本次交付 · 质量通过/:/本次交付 · 质量结论待核实/,JSON.stringify(fields))
  }
})

test('计划投影缺失、两份计划矛盾或无法绑定当前 Run 均禁止质量复核',async()=>{
  const plan={integrate:false,taskId:'T-source',runId:'R-source',revision,targetHead:prior}
  const mirror={runId:'R-source',revision,targetHead:prior}
  for(const [statePlan,detailPlan] of [[undefined,null],[null,mirror],[plan,null],[plan,{...mirror,runId:'R-old'}]]){
    const item=fixture({detailPlan,read:(_p,state)=>({...state,plan:statePlan})})
    const root=await open(loadApi(),item)
    assert.equal(findButton(root,'交给质量验收').disabled,true)
    assert.match(textOf(root),/没有读到明确的集成计划状态/)
  }
  const item=fixture({detailPlan:mirror,read:(_p,state)=>({...state,plan})})
  assert.equal(findButton(await open(loadApi(),item),'交给质量验收').disabled,false)
})

test('真实 classic 投影省略 run.commitHash 时仍以完整明细为准，显式不同不作为凭证',async()=>{
  const at='2026-12-20T11:00:00Z'
  for(const data of [
    {taskRevision:6,runId:'R-source',targetRef:'refs/heads/main',commit,reviewedRevision:revision,
      projectCommit:commit,newRef:commit,oldRef:prior,changed:true,historicalOnly:false,merged:commit,
      operationId:'P-publication',deliveryKey:'D-delivery',mergedTree:prior},
    {taskRevision:6,runId:'R-source',targetRef:'refs/heads/main',commit,reviewedRevision:revision,
      projectCommit:commit,newRef:commit,oldRef:commit,changed:false,historicalOnly:false,merged:commit,
      operationId:'P-no-change',deliveryKey:'D-no-change',mergedTree:prior},
    {changed:false,emptyFork:true,commit,projectCommit:prior,merged:prior,reviewedRevision:revision},
  ]) {
    for(const override of [undefined,prior,null]){
      const item=fixture({events:[{seq:2,taskId:'T-source',runId:'R-source',type:'task.accepted',at,data}]})
      Object.assign(item.task,{status:'done',updatedAt:at,sourceTaskId:data.emptyFork?'T-parent':undefined})
      item.ctx.snapshot=viewSnapshot({...item.ctx.snapshot,project:{}})
      assert.equal(Object.hasOwn(item.ctx.snapshot.runs[0],'commitHash'),false)
      if(override!==undefined)item.ctx.snapshot.runs[0].commitHash=override
      const body=textOf(await open(loadApi(),item))
      if(override!==undefined) {
        assert.match(body,/合入状态待核实/)
        assert.doesNotMatch(body,/已合入本地|无改动 · 未写入/)
      } else assert.match(body,data.changed===false?/无改动 · 未写入目标分支/:/已合入本地 main/)
    }
  }
})
