import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { git } from '../../src/git.ts'
import { selectEventPage } from '../../src/snapshot-summary.ts'
import { Store } from '../../src/store.ts'
import { viewCommand, viewSnapshot } from '../bridge.mjs'
import { textValue } from './task-detail-drawer.js'
import { createWorkbenchView, createExternalSupervisorGuide, deliveryConstraints, reviewCandidate } from './workbench-view.js'

// Exercise the real inspector through its public refresh and evidence-tab click.
class Element {
  constructor(ownerDocument, tagName) {
    this.ownerDocument = ownerDocument
    this.tagName = tagName
    this.children = []
    this.dataset = {}
    this.handlers = {}
    this.attributes = {}
    this.scrollTop = 0
    this.open = false
  }
  get firstChild() { return this.children[0] }
  append(...items) { this.children.push(...items) }
  replaceChildren(...items) { this.children = items }
  set textContent(value) { this.replaceChildren(String(value)) }
  get textContent() { return this.children.map(item => typeof item === 'string' ? item : item.textContent).join('') }
  setAttribute(key, value) { this.attributes[key] = value }
  addEventListener(key, handler) { this.handlers[key] = handler }
  remove() {}
  get scrollHeight() { return 20 + this.all('ao-tl').length * 40 }
  getBoundingClientRect() { return { top: 100, bottom: 220 } }
  querySelectorAll(selector) {
    if (selector==='[data-disclosure]') return this.all('*').filter(el=>el.dataset.disclosure)
    assert.equal(selector, '[data-timeline-anchor]')
    const visible = element => element.tagName === 'details' && !element.open
      ? [element,element.firstChild]
      : [element,...element.children.filter(child => child instanceof Element).flatMap(visible)]
    return visible(this).filter(el => el.dataset.timelineAnchor != null).map((row, i) => {
      const top = 120 + i * 40 - this.scrollTop
      row.getBoundingClientRect = () => ({ top, bottom: top + 40, height:40 })
      return row
    })
  }
  all(cls) {
    return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all('*'))]
      .filter(el => cls === '*' || el.className === cls)
  }
}

async function inspector(roleReviews, { status = 'review', workflow = [], runs = [], acceptancePlan = null, items = [], mergeStatus, revision = 7, taskPatch = {}, summaryTaskPatch = {}, summaryRuns = runs, childStatus = 'review', childRunStatus = 'succeeded', projectedChild } = {}) {
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const container = doc.createElement('div')
  const task = { id: 'T-one', title: '测试', status, workflow, mergeStatus, revision, kind:'worker', updatedAt:acceptedAt, ...taskPatch }
  const view = createWorkbenchView({ container, call: async method => {
    if (method === 'snapshot.taskDetail') return { task, roleReviews, runs, acceptancePlan, events: { items } }
    assert.equal(method, 'watchdog.state')
    return { entries: [] }
  } })
  const child=projectedChild??{id:'child',title:'角色工单',sourceTaskId:task.id,status:childStatus,latestRunId:'child-run'}
  await view.refresh({tasks:[{...task,...summaryTaskPatch},...(childStatus?[child]:[])],
    runs:[...summaryRuns,...(childRunStatus?[{id:'child-run',taskId:child.id,status:childRunStatus}]:[])]})
  view.selectTask(task.id)
  await new Promise(resolve => setImmediate(resolve))
  const pipeline = container.all('ao-pipeline__step')
  const steps = pipeline.map(el => el.dataset.state)
  const pipelineLabels = pipeline.map(el => el.textContent)
  container.all('ao-tab').find(el => el.textContent === '交接与证据').handlers.click()
  const badges = container.all('ao-insp-run-row').map(row => {
    const tag = row.all('ao-tag')[0]
    return [tag.textContent, tag.dataset.tone]
  })
  view.destroy()
  return { steps: steps.slice(1, 3), badges, allSteps: steps, pipelineLabels, evidence: container.textContent }
}

const entry = (roleId, status) => ({
  roleId, status, decision: ['pass', 'changes', 'blocked'].includes(status) ? status : null,
})

const oid = c => c.repeat(40)
const version = oid('a') + '/' + oid('b')
const acceptedAt = '2026-12-20T10:30:00.002Z'
const runAt = '2026-12-20T10:30:00.001Z'
const run = { id: 'current', taskId: 'T-one', status: 'succeeded', target: 'main', commitHash: oid('e'), updatedAt: acceptedAt }
const acceptancePlan = { runId: run.id, revision: version, targetHead: oid('c') }
const current = { runs: [run], acceptancePlan }
const verdict = (roleId, status, extra) => ({ ...entry(roleId,status), runId:run.id, revision:version,
  head:oid('a'), targetHead:acceptancePlan.targetHead, childTaskId:'child', childRunId:'child-run',
  evidence:[], updatedAt:runAt, ...extra })

test('当前运行和冻结版本匹配才显示角色结论，且 latest 优先于历史窗口', async () => {
  const history = [verdict('git', 'pass'), verdict('review', 'changes'), verdict('git', 'changes'), verdict('review', 'pass')]
  assert.deepEqual((await inspector({ history }, current)).steps, ['rework', 'concluded'])
  const latest = { review: verdict('review', 'pass'), git: verdict('git', 'changes') }
  assert.deepEqual((await inspector({ history, latest }, current)).steps, ['concluded', 'rework'])
  assert.deepEqual((await inspector({ history, latest })).steps, ['unknown', 'unknown'])
  const actuallyRegistered = {moduleId:'review',status:'accepted',sourceRunId:run.id,
    childTaskId:'child',childRunId:'child-run',snapshot:{revision:version}}
  const result = await inspector({ latest }, { ...current, workflow:[actuallyRegistered] })
  assert.equal(result.allSteps[1],'registered')
  assert.match(result.pipelineLabels[1],/子单已登记/)
  for (const stale of [{sourceRunId:'obsolete'}, {childRunId:'obsolete'}, {historicalOnly:true}, {snapshot:{revision:'other'}}])
    assert.equal((await inspector({ latest }, {...current, workflow:[{...actuallyRegistered,...stale}]})).allSteps[1],
      stale.historicalOnly ? 'unknown' : 'concluded')
})

test('真实经典投影中的子单归属与实际角色约束同时用于工作台流程和证据',async()=>{
  const review=verdict('review','pass')
  const git=verdict('git','pass')
  for (const [fields, valid] of [
    [{parentId:'T-one',kind:'review'},true],
    [{sourceTaskId:null,parentId:'T-one',kind:'review'},true],
    [{sourceTaskId:'  ',parentId:'T-one',kind:'review'},true],
    [{sourceTaskId:'T-one',parentId:null,kind:'review'},true],
    [{sourceTaskId:'T-one',parentId:'',kind:'review'},true],
    [{sourceTaskId:' T-one ',parentId:'T-one',kind:'review'},true],
    [{parentId:'T-one'},true],
    [{sourceTaskId:'T-one',parentId:'T-unrelated',kind:'review'},false],
    [{sourceTaskId:'T-unrelated',parentId:'T-one',kind:'review'},false],
    [{parentId:'T-unrelated',kind:'review'},false],
    [{sourceTaskId:null,parentId:' ',kind:'review'},false],
    [{kind:'review'},false],
    [{sourceTaskId:'T-one',parentId:'T-one',kind:'git'},false],
    [{sourceTaskId:'T-one',parentId:'T-one',kind:'worker'},false]
  ]) {
    const child = {id:review.childTaskId,title:'角色工单',status:'review',...fields}
    const [projectedChild]=viewSnapshot({project:{},tasks:[child]}).tasks
    const history=[review]
    const result=await inspector({history,latest:{review}},{...current,projectedChild})
    assert.equal(result.allSteps[1],valid?'concluded':'unknown',JSON.stringify(fields))
    assert.equal(result.evidence.includes('命中当前验收版本'),valid,JSON.stringify(fields))
  }
  const [projectedChild]=viewSnapshot({project:{},tasks:[{id:git.childTaskId,status:'review',parentId:run.taskId,kind:'git'}]}).tasks
  const result=await inspector({history:[git],latest:{git}},{...current,projectedChild})
  assert.equal(result.allSteps[2],'concluded')
  assert.match(result.evidence,/命中当前验收版本/)
})

test('真实任务详情仅用已核对的外层工单与 Run 绑定角色记录，拒绝显式篡改工单', async () => {
  const row = verdict('review','pass')
  assert.equal(Object.hasOwn(row,'taskId'),false)
  const actual = await inspector({history:[row],latest:{review:{...row}}},current)
  assert.equal(actual.allSteps[1],'concluded')
  assert.match(actual.evidence,/命中当前验收版本/)
  for (const taskId of ['another',null]) {
    const tampered = await inspector({history:[row],latest:{review:{...row,taskId}}},current)
    assert.equal(tampered.allSteps[1],'unknown')
    assert.doesNotMatch(tampered.evidence,/命中当前验收版本/)
    const badHistory = {...row,taskId}
    const historyOnly = await inspector({history:[badHistory]},current)
    assert.equal(historyOnly.allSteps[1],'unknown')
    assert.doesNotMatch(historyOnly.evidence,/命中当前验收版本/)
  }
})

test('缺证据、旧运行、遗留步骤、历史补记不能成为绿勾或当前同版证据', async () => {
  const workflow = [{ moduleId: 'review', status: 'accepted' }, { moduleId: 'git', status: 'done' }]
  const empty = await inspector(null, { status:'done', workflow })
  assert.deepEqual(empty.allSteps, ['unknown','unknown','unknown','unknown','unknown'])
  for (const status of ['pending', 'superseded', 'failed', 'blocked']) {
    const history = [verdict('review', status), verdict('git', status), verdict('review', 'pass'), verdict('git', 'changes')]
    assert.deepEqual((await inspector({ history }, { ...current, status:'done', workflow })).steps, ['unknown','unknown'],status)
  }
  for (const stale of [
    {historicalOnly:true},{data:{historicalOnly:true}},{runId:'obsolete'}, {head:oid('d')},
    {childRunId:null}, {childTaskId:null}, {revision:'incomplete'}, {status:'cancelled'},
  ]) {
    const result = await inspector({ history:[verdict('review','pass',stale)] }, {...current,status:'done'})
    assert.equal(result.allSteps[1],'unknown')
    assert.doesNotMatch(result.evidence,/命中当前验收版本/)
  }
  const proof = verdict('review','pass')
  for (const drift of [
    {summaryTaskPatch:{status:'running'}}, {summaryTaskPatch:{updatedAt:runAt}},
    {childStatus:null}, {childRunStatus:null}, {childStatus:'cancelled'}, {childRunStatus:'lost'},
    {summaryRuns:[{...run,status:'running'}]}, {summaryRuns:[{...run,id:'replacement'}]},
    {workflow:[{moduleId:'review',sourceRunId:run.id,status:'superseded'}]},
    {workflow:[{moduleId:'review',sourceRunId:run.id,status:'accepted',data:{historicalOnly:true}}]},
  ]) {
    const result = await inspector({ history:[proof] }, {...current,...drift})
    assert.equal(result.allSteps[1],'unknown')
    assert.doesNotMatch(result.evidence,/命中当前验收版本/)
  }
  const replaced = await inspector({history:[proof],latest:{review:verdict('review','pending',{childRunId:'next'})}},current)
  assert.equal(replaced.allSteps[1],'unknown')
  assert.doesNotMatch(replaced.evidence,/命中当前验收版本/)
  const {pipelineLabels} = await inspector({}, {...current, workflow:[
    {moduleId:'review',status:'disabled'}, {moduleId:'git',status:'skipped',sourceRunId:run.id},
    {moduleId:'docs',status:'running',sourceRunId:run.id},
  ]})
  assert.deepEqual(pipelineLabels, ['开发 · 结论已出','质量审查 · 未启用','Git 集成 · 跳过','文档更新 · 进行中','合入结果 · 未知'])
})

test('合入需同工单同 Run 同版本和目标的实际凭证；无改动与待人工验收不是合入', async () => {
  const data = {changed:true,taskRevision:6,runId:run.id,reviewedRevision:version,historicalOnly:false,deliveryKey:'delivery-1',
    operationId:'publish-1',commit:run.commitHash,mergedTree:oid('f'),merged:oid('d'),
    targetRef:'refs/heads/main',oldRef:oid('c'),newRef:oid('d'),projectCommit:oid('d')}
  const receipt = {seq:1,taskId:run.taskId,runId:run.id,type:'task.accepted',at:acceptedAt,data}
  const present = (...items) => ({...current,status:'done',items})
  const actual = await inspector({},present(receipt))
  assert.equal(actual.allSteps.at(-1),'passed')
  assert.equal(actual.pipelineLabels.at(-1),'合入结果 · 已合入 main @ddddddd')
  for (const malformed of [
    {...receipt,runId:'old'}, {...receipt,truncated:true}, {...receipt,historicalOnly:true},
    {...receipt,at:runAt}, {...receipt,seq:undefined}, {...receipt,at:'invalid'},
    ...[{historicalOnly:true},{reviewedRevision:'old'},{targetRef:'refs/heads/other'},
      {taskRevision:8},{taskRevision:7},{projectCommit:'unknown'},{commit:oid('c')},{oldRef:'invalid'},{deliveryKey:null}].map(update=>({...receipt,data:{...data,...update}})),
  ]) assert.equal((await inspector({},present(malformed))).allSteps.at(-1),'unknown')
  assert.equal((await inspector({}, {...present(),mergeStatus:'merged'})).allSteps.at(-1),'unknown')
  assert.equal((await inspector({}, {...present(receipt),mergeStatus:'unverified'})).allSteps.at(-1),'unknown')
  for (const [detailOutcome,summaryOutcome,expected] of [
    ['merged','unverified','unknown'], ['unverified','merged','unknown'],
    ['merged',undefined,'passed'], [undefined,'merged','passed'],
    [undefined,'unverified','unknown'], ['merged','merged','passed'],
    ['merged','no_changes','unknown'], ['merged',null,'unknown'], [null,undefined,'unknown'],
  ]) assert.equal((await inspector({}, {...present(receipt),mergeStatus:detailOutcome,
    summaryTaskPatch:{mergeStatus:summaryOutcome}})).allSteps.at(-1),expected)
  assert.equal((await inspector({}, {...present(),mergeStatus:'pending_manual'})).allSteps.at(-1),'manual')
  assert.equal((await inspector({}, {...present(),mergeStatus:'verifying_publish'})).allSteps.at(-1),'verifying')
  assert.equal((await inspector({},present(receipt,{...receipt,seq:2}))).allSteps.at(-1),'unknown')
  assert.equal((await inspector({},present({...receipt,data:{changed:false,reviewedRevision:version}}))).allSteps.at(-1),'unknown')
  const malformedNewer = {...receipt,seq:2,taskId:undefined,runId:undefined,truncated:true}
  assert.equal((await inspector({},present(malformedNewer,receipt))).allSteps.at(-1),'unknown')
  assert.equal((await inspector({},present({...receipt,seq:2,data:{...data,historicalOnly:true}},receipt))).allSteps.at(-1),'unknown')
  for (const drift of [
    {revision:8},{taskPatch:{updatedAt:runAt}}, {summaryTaskPatch:{updatedAt:runAt}},
    {summaryRuns:[{...run,target:'other'}]}, {summaryRuns:[{...run,commitHash:oid('c')}]},
    {summaryRuns:[{...run,updatedAt:runAt}]}, {runs:[{...run,status:'running'}],summaryRuns:[{...run,status:'running'}]},
  ]) assert.equal((await inspector({}, {...present(receipt),...drift})).allSteps.at(-1),'unknown')
  const noop = await inspector({},present({...receipt,data:{...data,changed:false,oldRef:data.newRef}}))
  assert.equal(noop.pipelineLabels.at(-1),'合入结果 · 无改动')
})

test('真实共享只读和空派生交付保留无改动语义，既不当合入也不接受伪造的无写入标志', async () => {
  const receipt = {seq:1,type:'task.accepted',taskId:run.taskId,runId:run.id,at:acceptedAt}
  const readonlyRun = {...run,commitHash:null,isolation:'shared-readonly',isolationBase:oid('a'),updatedAt:runAt}
  const readonly = {changed:false,sharedReadonly:true,reviewedRevision:version,isolation:'shared-readonly',isolationBase:oid('a')}
  assert.equal((await inspector({}, {status:'done',runs:[readonlyRun],items:[{...receipt,data:readonly}]})).allSteps.at(-1),'no-changes')
  for (const update of [{isolationBase:oid('d')},{commit:oid('a')},{emptyFork:true}])
    assert.equal((await inspector({}, {status:'done',runs:[readonlyRun],items:[{...receipt,data:{...readonly,...update}}]})).allSteps.at(-1),'unknown')
  const fork = {changed:false,emptyFork:true,reviewedRevision:version,commit:run.commitHash,merged:oid('c'),projectCommit:oid('c')}
  const opts = {status:'done',runs:[run],items:[{...receipt,data:fork}]}
  assert.equal((await inspector({}, opts)).allSteps.at(-1),'unknown')
  assert.equal((await inspector({}, {...opts,taskPatch:{sourceTaskId:'origin'}})).allSteps.at(-1),'no-changes')
})

test('交付写入需新服务及当次限制证据，旧 autoMerge 值只用于兼容说明', () => {
  const project = {policy:{manualAcceptance:false}}
  const task = {manualAcceptance:false}
  assert.equal(deliveryConstraints(project).canMerge,true)
  assert.equal(deliveryConstraints(project,task).canMerge,false)
  assert.equal(deliveryConstraints(project,{mergeHold:{active:false}}).canMerge,false)
  for (const policy of [undefined,{autoMerge:true},{autoMerge:false},{manualAcceptance:null},
    {manualAcceptance:true},{manualAcceptance:false,emergencyRevocation:true},{manualAcceptance:false,emergencyRevocation:'false'}])
    assert.equal(deliveryConstraints({policy},task).canMerge,false)
  for (const source of [{},{manualAcceptance:true},{manualAcceptance:'false'},
    {manualAcceptance:false,mergeHold:{active:true}},{manualAcceptance:false,mergeHold:{}},
    ...['pending_manual','verifying_publish','unverified','merged','no_changes','future'].map(mergeStatus=>({...task,mergeStatus}))])
    assert.equal(deliveryConstraints(project,source).canMerge,false)
})

test('交接与证据展示六种准确徽章及其语义色', async () => {
  const history = ['pending', 'failed', 'superseded', 'blocked', 'changes', 'pass'].map(state => entry('review', state))
  assert.deepEqual((await inspector({ history })).badges, [
    ['等待结论', undefined], ['执行失败', 'red'], ['已替代', undefined],
    ['受阻', 'red'], ['要求返工', 'amber'], ['通过', 'green'],
  ])
})

const settle = () => new Promise(resolve => setImmediate(resolve))
const events = (...ids) => ids.map(seq => ({ seq, type: 'task.created', message: '事件' + seq }))

async function workbench(page, profile = { id: 'p' }, onCopyText) {
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const container = doc.createElement('div')
  const tasks = ['A', 'B'].map(id => ({ id, title: id, status: 'running', profileId: profile.id }))
  const runs = [{ id: 'r', taskId: 'A', status: 'running', profile }]
  const requests = []
  const view = createWorkbenchView({ container, onCopyText, call: async (method, args) => {
    if (method === 'watchdog.state') return { entries: [] }
    assert.equal(method, 'snapshot.taskDetail')
    requests.push(args)
    return { task: tasks.find(t => t.id === args.id), runs: runs.filter(r => r.taskId === args.id), events: await page(args) }
  } })
  const refresh = async highWaterSeq => {
    await view.refresh({ tasks, runs, profiles: [profile], highWaterSeq })
    await settle()
  }
  await refresh(1)
  const body = () => container.all('ao-panel__body').at(-1)
  const click = label => container.all('*').find(el => el.tagName === 'button' && el.textContent.startsWith(label)).handlers.click()
  const seqs = () => body().all('ao-tl').map(row => Number(row.dataset.seq))
  return { container, body, click, seqs, refresh, view, requests }
}

test('时间线按原始保留量计数：历史用量和额度单列，只有旧可见计数时保持未知，标记两种截断', async () => {
  let page = { totalCount: 99, visibleTotalCount: 82, hasMore: true, items: [
    { ...events(1)[0], truncated: true }, { ...events(2)[0], identityOmitted: true },
    { seq: 3, type: 'usage', message: 'Codex token usage' }, ...events(4),
    { seq: 5, type: 'quota', message:'Codex rate limit update', data:{usedPercent:100} },
  ] }
  const w = await workbench(() => page)
  w.click('时间线')
  const pager = w.body().all('ao-event-pages')[0]
  assert.equal(pager.attributes['aria-label'], '时间线分页')
  assert.equal(pager.textContent,'已加载 5 / 可见总数 99')
  assert.equal(w.container.all('ao-tab')[1].textContent, '时间线99')
  assert.equal(pager.all('*').some(el=>el.tagName==='button'),false)
  assert.equal(w.body().all('ao-insp-body')[0].children.at(-1).textContent,'加载更早事件')
  assert.deepEqual(w.seqs(), [5, 4, 2, 1])
  w.click('系统'); assert.deepEqual(w.seqs(), [5, 4, 3, 2, 1])
  assert.match(w.body().textContent,/已用 100%（已耗尽）.*Codex 历史用量记录/)
  assert.equal(w.body().all('ao-tag').filter(tag => tag.textContent === '已截断').length, 2)
  page = { ...page, totalCount: null }
  await w.refresh(2)
  assert.match(w.body().textContent, /已加载 5 \/ 可见总数 未知/)
  assert.match(w.body().all('ao-timeline-footer')[0].textContent, /加载更早事件/)
  assert.doesNotMatch(w.body().textContent, /总计/)
  assert.equal(w.container.all('ao-tab')[1].textContent, '时间线')
  page = { items: [], visibleTotalCount: 0, totalCount: 0 }
  w.view.selectTask('B')
  await settle()
  assert.match(w.body().textContent, /已加载 0 \/ 可见总数 0/)
  w.view.destroy()
})

test('翻页沿用服务游标，同单刷新保留历史及已耗尽状态，首个可见项偏移不变', async () => {
  let latest = [5, 6, 7, 8, 9]
  const w = await workbench(({ beforeSeq }) => beforeSeq
    ? { items: events(1, 2, 3, 5), hasMore: false }
    : { items: events(...latest), hasMore: true, nextBeforeSeq: 4 })
  w.click('时间线')
  w.body().scrollTop = 73
  w.click('加载更早事件')
  await settle()
  assert.equal(w.requests.at(-1).beforeSeq, 4)
  assert.equal(w.body().scrollTop, 73)
  latest = [7, 8, 9, 10, 11]
  await w.refresh(2)
  assert.equal(w.body().scrollTop, 153)
  assert.match(w.body().all('ao-timeline-sticky')[0].textContent,/↑ 2 条新事件/)
  assert.deepEqual(w.seqs(), [11, 10, 9, 8, 7, 6, 5, 3, 2, 1])
  assert.doesNotMatch(w.body().textContent, /加载更早事件/)
  w.body().scrollTop = 0
  latest.push(12)
  await w.refresh(3)
  assert.equal(w.body().scrollTop, 0)
  w.body().scrollTop = 77
  w.click('概览')
  w.click('时间线')
  assert.equal(w.body().scrollTop, 0)
  w.body().scrollTop = 77
  w.view.selectTask('B')
  await settle()
  assert.equal(w.body().scrollTop, 0)
  assert.equal(w.seqs().includes(1), false)
  w.view.destroy()
})

test('并发刷新与回翻不丢页；超过一页的突发增量先补缺口，不重复请求耗尽的历史', async () => {
  let resolve, latest = [4, 5, 6]
  const w = await workbench(({ beforeSeq }) => {
    if (beforeSeq === 4) return new Promise(done => { resolve = done })
    if (beforeSeq === 9) return { items: events(6, 7, 8), hasMore: true }
    return { items: events(...latest), hasMore: true }
  })
  w.click('时间线')
  w.click('加载更早事件')
  latest = [9, 10]
  await w.refresh(2)
  resolve({ items: events(1, 2, 3), hasMore: false })
  await settle()
  w.click('加载更早事件')
  await settle()
  assert.deepEqual(w.requests.map(r => r.beforeSeq), [undefined, 4, undefined, 9])
  assert.deepEqual(w.seqs(), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
  assert.doesNotMatch(w.body().textContent, /加载更早事件/)
  w.view.destroy()
})

test('任务卡、Worker 概览和运行历史仅呈现显式的配置强度与读写权限', async () => {
  for (const [permissionMode, expected] of [['read-only', '只读'], ['workspace-write', '可写']]) {
    const w = await workbench(() => ({ items: [] }), { id: 'p', name: '预设', adapter: 'codex', effort: 'high',
      permissionMode, bin: 'C:/private', home: '/private', token: 'secret', cookie: 'secret', apiKey: 'secret' })
    const label = '预设 · codex · high · ' + expected
    assert.ok(w.container.all('ao-task').every(card => card.textContent.includes('high · ' + expected) && card.all('ao-tag')[0].title === label))
    assert.ok(w.body().textContent.includes(label))
    w.click('运行历史')
    assert.ok(w.body().textContent.includes(label))
    assert.doesNotMatch(w.container.textContent, /private|secret|gpt-/)
    w.view.destroy()
  }
})

test('配置标签丢弃夹带本机路径或敏感赋值的分量，保留 provider/model、强度和权限', async () => {
  for (const name of ['本地（/Users/<demo>/.codex）', '本地 (/opt/demo)', '本地：/opt/demo', 'dir=/opt/demo',
    '本地 home=/opt/demo', 'cookie=DEMO_MARKER', 'API_KEY: DEMO_MARKER', 'bin=DEMO_MARKER',
    '本地 C:\\Demo\\bin', '本地 \\\\Demo\\share']) {
    const profile = { id: 'p', name, adapter: 'codex', model: 'provider/model', effort: 'high', permissionMode: 'read-only' }
    const w = await workbench(() => ({ items: [] }), profile)
    const label = 'codex · provider/model · high · 只读'
    const cards = w.container.all('ao-task')
    assert.equal(cards.length, 2)
    for (const card of cards) {
      assert.equal(card.all('ao-tag')[0].title, label)
      assert.deepEqual(card.title.split('\n'), [card.all('ao-task__title')[0].textContent, card.all('ao-task__id')[0].textContent, label])
      assert.ok(card.textContent.includes('high · 只读 · codex · provider/model'))
    }
    assert.ok(w.body().textContent.includes(label))
    assert.doesNotMatch(w.container.textContent, /demo|本地|cookie=|api_key:|bin=|dir=/i)
    w.click('运行历史')
    assert.ok(w.body().textContent.includes(label))
    assert.doesNotMatch(w.container.textContent, /demo|本地|cookie=|api_key:|bin=|dir=/i)
    assert.equal(profile.name, name)
    w.view.destroy()
  }
})

test('只有历史用量也可回翻，缺游标回退最旧 seq，重复页不再请求', async () => {
  const w = await workbench(() => ({ items: [{ seq: 7, type: 'usage', message: 'Codex token usage' }], hasMore: true }))
  w.click('时间线')
  assert.match(w.body().all('ao-event-pages')[0].textContent, /已加载 1 \/ 可见总数 未知/)
  assert.match(w.body().all('ao-timeline-footer')[0].textContent, /加载更早事件/)
  w.click('加载更早事件')
  await settle()
  assert.equal(w.requests.at(-1).beforeSeq, 7)
  assert.doesNotMatch(w.body().textContent, /加载更早事件/)
  w.view.destroy()
})

test('R1：确认动作绑定原 Run 与修订；无关刷新保留差异说明，换目标即丢弃', async () => {
  const doc = { createElement:name=>new Element(doc,name), addEventListener(){},removeEventListener(){} }
  const container = doc.createElement('div')
  const writes = []
  let task = {id:'A',title:'甲',status:'running',revision:2}
  let run = {id:'R1',taskId:'A',status:'running',live:true}
  const view = createWorkbenchView({container,onAction:(...args)=>writes.push(args),call:async method => {
    if (method === 'task.review') return {revision:'tree-'+task.revision,runId:run.id,taskRevision:task.revision,diff:'test'}
    if (method === 'snapshot.taskDetail') return {task,runs:[run],events:{items:[]}}
    return {entries:[]}
  }})
  let seq = 0
  const draw = async () => {
    await view.refresh({tasks:[task],runs:[run],highWaterSeq:++seq})
    await settle()
  }
  const button = label=>container.all('*').find(e=>e.tagName==='button' && e.textContent===label)
  const input = () => container.all('*').find(e=>e.tagName==='textarea')
  await draw()
  button('终止').handlers.click()
  const old = button('确认终止')
  assert.ok(old)
  run = {...run,id:'R2'}
  await draw()
  assert.equal(button('确认终止'),undefined)
  old.handlers.click()
  button('补充指令').handlers.click()
  task = {...task,revision:3,status:'review'}
  await draw()
  assert.equal(button('发送补充指令'),undefined)
  button('要求修改').handlers.click()
  task = {...task,revision:4}
  await draw()
  assert.equal(button('确认退回修改'),undefined)
  assert.deepEqual(writes,[])
  button('查看差异并验收').handlers.click()
  await settle()
  input().value = '原始说明'
  input().handlers.input()
  await draw()
  assert.equal(input().value,'原始说明')
  task = {...task,revision:5}
  await draw()
  assert.equal(input().value,'')
  view.destroy()
})

test('差异页只展示候选；假通过、冲突限制、未核实及换 Run 时拒绝迟到点击', async () => {
  const doc = { createElement:name=>new Element(doc,name), addEventListener(){},removeEventListener(){} }
  const container = doc.createElement('div')
  const writes = []
  let task = {id:'A',title:'甲',status:'review',revision:4,manualAcceptance:false}
  let run = {id:'R1',taskId:task.id,status:'succeeded'}
  let policy = {autoMerge:true}
  let detailOverride = {}
  let seq = 0
  const view = createWorkbenchView({container,onAction:(...args)=>writes.push(args),call:async method => {
    if (method === 'task.review') return {revision:version,runId:run.id,taskRevision:task.revision,diff:''}
    if (method === 'snapshot.taskDetail') return {task:{...task,...detailOverride},runs:[run],events:{items:[]}}
    if (method === 'assurance.state') return {taskId:'A',runId:run.id,taskRevision:task.revision,revision:version,
      mergeHold:{active:false},plan:null}
    assert.equal(method,'watchdog.state')
    return {entries:[]}
  }})
  const draw = async () => { await view.refresh({project:{policy},tasks:[task],runs:[run],highWaterSeq:++seq}); await settle() }
  const button = label => container.all('*').find(e=>e.tagName==='button'&&e.textContent===label)
  const label = '验收并合入本地目标'
  await draw()
  button('查看差异并验收').handlers.click()
  await settle()
  assert.equal(button(label).disabled,true)
  button(label).handlers.click()
  assert.deepEqual(writes,[])
  assert.match(container.textContent,/兼容选项：自动合入开启/)

  policy = {manualAcceptance:false}
  await draw()
  const old = button(label)
  assert.equal(old.disabled,true)
  const verify = button('仅登记复核通过')
  assert.equal(verify.disabled,true)
  assert.match(container.textContent,/当前未提供只登记、不合入的复核接口/)
  verify.handlers.click()
  assert.deepEqual(writes,[])
  detailOverride = {mergeHold:{active:false}}
  task = {...task,mergeHold:{active:true,reason:'先别合入'}}
  await draw()
  assert.equal(button(label).disabled,true)
  assert.match(container.textContent,/本工单限制合入：先别合入/)
  old.handlers.click()
  assert.deepEqual(writes,[])
  task = {...task,mergeHold:{active:false},mergeStatus:'unverified'}
  await draw()
  const priorRun = button(label)
  assert.equal(priorRun.disabled,true)
  assert.match(container.textContent,/合入状态待核实/)
  run = {...run,id:'R2'}
  await draw()
  priorRun.handlers.click()
  assert.deepEqual(writes,[])
  await settle()
  button(label).handlers.click()
  assert.deepEqual(writes,[])
  view.destroy()
})

test('同序号只重读选中任务的实体变化；Run、审批更新和新事件均保留时间线锚点', async () => {
  let ids = [1,2,3,4,5,6]
  const w = await workbench(() => ({ items: events(...ids), hasMore:false }))
  w.click('时间线')
  w.body().scrollTop = 74
  const task = {id:'A',title:'A',status:'running',profileId:'p'}
  const run = {id:'r',taskId:'A',status:'running',profile:{id:'p'}}
  const s = {tasks:[task],runs:[run],highWaterSeq:1,pendingRequests:[]}
  await w.view.refresh(s)
  assert.equal(w.requests.length,1)
  s.pendingRequests.push({taskId:'B',runId:'other',requestId:'q'})
  await w.view.refresh(s)
  assert.equal(w.requests.length,1)
  s.pendingRequests.push({runId:'r',requestId:'q',question:'核对'})
  await w.view.refresh(s)
  s.pendingRequests[1].question = '已变更'
  await w.view.refresh(s)
  run.live = false
  await w.view.refresh(s)
  task.revision = 2
  await w.view.refresh(s)
  assert.equal(w.requests.length,5)
  assert.equal(w.body().scrollTop,74)
  ids.push(7)
  await w.view.refresh({...s,highWaterSeq:2})
  assert.equal(w.body().scrollTop,114)
  assert.equal(w.requests.length,6)
  w.view.destroy()
})

test('工作台单飞增量：睡眠/恢复、手刷抢占、跨项目与纪元、退避停止和恢复，空闲不绘制', async t => {
  const { createM11Workspace } = await import('../m11-workspace.js')
  const handlers = {}, nodes = new Map(), timers = new Set(), calls = [], errors = [], published = [], attentionCounts = []
  const doc = { hidden:false, createElement: name => new Element(doc,name),
    addEventListener(name,fn) { handlers[name] = fn }, removeEventListener(){}, querySelectorAll:()=>[],
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id,doc.createElement('div'))
      return nodes.get(id)
    } }
  const get = id => doc.getElementById(id)
  const scheduler = {
    setTimeout(fn,ms) { const timer = {fn,ms}; timers.add(timer); return timer },
    clearTimeout(timer) { timers.delete(timer) },
  }
  const tick = (ms = 20) => {
    assert.equal(timers.size,1)
    const [timer] = timers
    timers.delete(timer)
    assert.equal(timer.ms,ms)
    return timer.fn()
  }
  const old = globalThis.document
  globalThis.document = doc
  t.after(() => { if (old) globalThis.document = old; else delete globalThis.document })
  let state = {version:1,epoch:'a',project:{path:'A'},highWaterSeq:5,tasks:[{id:'T',title:'初始',status:'running'}],
    runs:[],pendingRequests:[],recentEvents:[]}
  const unchanged = ({epoch,seq}) => ({mode:'delta',epoch,fromSeq:seq,highWaterSeq:seq,unchanged:true})
  let delta = unchanged
  const workspace = createM11Workspace({ scheduler, intervalMs:20, onSummary:(s,attention)=>{published.push(s);attentionCounts.push(attention)},
    onError:e=>errors.push(e.message),onLegacy:()=>calls.push('legacy'),
    call:async (method,params) => {
      calls.push(method)
      if (method === 'snapshot.summary') return state
      if (method === 'snapshot.delta') return delta(params.cursor)
      if (method === 'snapshot.taskDetail') return {task:state.tasks[0],events:{items:[]}}
      if (method === 'watchdog.state') return {entries:[]}
      throw Error(method)
    } })
  await workspace.start()
  assert.deepEqual(errors,[])
  const stage = get('m11-stage')
  const card = stage.all('ao-task')[0]
  assert.ok(card)
  calls.length = 0
  await tick(); await tick()
  assert.deepEqual(calls,['snapshot.delta','snapshot.delta'])
  assert.equal(stage.all('ao-task')[0],card)
  assert.equal(published.length,1)
  doc.hidden = true; handlers.visibilitychange()
  assert.equal(timers.size,0)
  doc.hidden = false; handlers.visibilitychange(); handlers.visibilitychange()
  await settle()
  assert.equal(calls.length,3)
  const changed = { ...unchanged({epoch:'a',seq:5}),unchanged:false,changedTasks:[{id:'N',title:'外部推单',status:'queued'}],
    removedTaskIds:[],changedRuns:[],removedRunIds:[],pendingRequests:[{taskId:'T',requestId:'q'}],counts:{} }
  delta = () => changed
  await tick()
  assert.match(stage.textContent,/外部推单/)
  assert.equal(attentionCounts.at(-1),1)
  assert.equal(calls.filter(x=>x==='snapshot.taskDetail').length,1)
  let release
  delta = () => new Promise(done => {release = done})
  const slow = tick()
  await settle()
  assert.equal(timers.size,0)
  const count = calls.length
  const manual = workspace.refresh()
  await settle()
  assert.equal(calls.length,count)
  delta = unchanged
  release({...changed,highWaterSeq:777})
  await Promise.all([slow,manual])
  assert.equal(published.at(-1).highWaterSeq,5)
  assert.equal(calls.length,count+1)
  delta = () => ({...changed,meta:{project:{path:'wrong'}}})
  await tick()
  assert.equal(published.length,2)
  assert.match(errors.pop(),/其他项目/)
  delta = () => ({...changed,fromSeq:0})
  state = {...state,epoch:'new',highWaterSeq:1}
  await tick(40)
  assert.equal(calls.at(-3),'snapshot.summary')
  assert.equal(published.at(-1).epoch,'new')
  delta = () => ({mode:'full_rebuild',summary:state})
  await tick(80); await tick(160)
  assert.match(errors.pop(),/暂停自动刷新/)
  assert.equal(timers.size,0)
  delta = unchanged
  await workspace.refresh()
  const summaries = calls.filter(m=>m==='snapshot.summary').length
  delta = () => { throw Error('offline') }
  for (const ms of [20,40,80,160]) await tick(ms)
  assert.equal(timers.size,0)
  assert.match(errors.pop(),/暂停自动刷新/)
  assert.equal(calls.filter(m=>m==='snapshot.summary').length,summaries)
  delta = unchanged
  handlers.visibilitychange(); await settle()
  delta = () => new Promise(done => {release = done})
  const oldProject = tick()
  await settle()
  workspace.reset()
  state = {...state,epoch:'B',project:{path:'B'}}
  await workspace.start()
  release(changed)
  await oldProject
  assert.equal(published.at(-1).project.path,'B')
  assert.equal(timers.size,1)
  workspace.reset()
  state = true
  await workspace.start()
  assert.equal(calls.at(-1),'legacy')
  assert.equal(timers.size,0)
  assert.ok(!calls.includes('snapshot'))
  workspace.reset()
})

test('失败、取消与受阻优先续跑最近有效工作树；另建需确认，修订变化撤销确认', async () => {
  const doc = {createElement:name=>new Element(doc,name),addEventListener(){},removeEventListener(){}}
  const container = doc.createElement('div'), writes = []
  const task = {id:'A',title:'甲',revision:1,profileId:'p'}
  const runs = [ {id:'lost',cwd:null},{id:'empty',sessionId:' '},{id:'live',status:'running'},
    {id:'recent'},{id:'older'} ].map(r=>({taskId:'A',status:'failed',cwd:'fixture',sessionId:'session',...r}))
  const view = createWorkbenchView({container,onAction:(...args)=>writes.push(args),call:async method =>
    method==='snapshot.taskDetail'?{task:{...task},runs,events:{items:[]}}:{entries:[]}})
  const button = label=>container.all('*').find(e=>e.tagName==='button' && e.textContent===label)
  const draw = async status=>{
    task.status=status;task.revision++
    await view.refresh({tasks:[{...task}],runs,profiles:[{id:'p',adapter:'codex'}],highWaterSeq:task.revision})
    await settle()
  }
  for(const status of ['failed','blocked','cancelled']) {
    await draw(status)
    assert.match(container.textContent,/未锁定型号/)
    const resume=button('续跑原会话（保留工作树）')
    assert.match(resume.className,/ao-btn--primary/)
    const alternative = button('全新派发（新会话）')
    assert.match(alternative.className,/ao-btn--fresh/)
    assert.doesNotMatch(alternative.className,/ao-btn--primary/)
    assert.equal(button('派发执行'),undefined)
    resume.handlers.click()
    await settle()
    assert.deepEqual(writes.pop(),['task.resume',{id:'A',expectedRunId:'lost',expectedRevision:task.revision,fromRunId:'recent'}])
  }
  const fresh=()=>button('全新派发（新会话）').handlers.click()
  fresh()
  assert.match(container.textContent,/将开启新会话，不在 recent 的原工作树继续。视接力策略可能带入既有改动/)
  assert.doesNotMatch(container.textContent,/空工作树/)
  const old=button('确认全新派发')
  button('取消').handlers.click()
  old.handlers.click()
  fresh()
  const stale=button('确认全新派发')
  await draw('failed')
  stale.handlers.click()
  assert.deepEqual(writes,[])
  fresh()
  const confirm=button('确认全新派发')
  confirm.handlers.click()
  confirm.handlers.click()
  await settle()
  assert.deepEqual(writes,[['task.dispatch',{id:'A',expectedRunId:'lost',expectedRevision:task.revision}]])
  await draw('queued')
  assert.match(button('派发执行').className,/ao-btn--primary/)
  runs.splice(3)
  await draw('failed')
  assert.match(button('派发执行').className,/ao-btn--primary/)
  view.destroy()
})

test('仅最新 Run 的摘要不能证实没有历史：读详情期间、失败与重试均不可误派',async()=>{
  for(const status of ['failed','blocked','cancelled']) {
    const doc={createElement:name=>new Element(doc,name),addEventListener(){},removeEventListener(){}}
    const container=doc.createElement('div'), writes=[]
    const task={id:'A',title:'甲',status,revision:2}
    const lost={id:'R2',taskId:'A',cwd:null,status:'lost'}
    const old={id:'R1',taskId:'A',cwd:'fixture',sessionId:'s1',status:'failed'}
    let rejectRead
    const first=new Promise((_,reject)=>{rejectRead=reject})
    let reading=first
    const view=createWorkbenchView({container,onAction:(...args)=>writes.push(args),
      call:async method=>method==='snapshot.taskDetail'?reading:{entries:[]}})
    const button=label=>container.all('*').find(e=>e.tagName==='button' && e.textContent===label)
    const pending=view.refresh({tasks:[task],runs:[lost],highWaterSeq:1})
    await settle()
    assert.ok(button('核实历史会话中…'))
    assert.equal(button('派发执行'),undefined)
    rejectRead(Error('fixture'))
    await pending
    await settle()
    assert.equal(button('派发执行'),undefined)
    reading={task,runs:[lost,old],events:{items:[]}}
    button('重新核实历史会话').handlers.click()
    await settle()
    assert.deepEqual(writes,[])
    button('续跑原会话（保留工作树）').handlers.click()
    await settle()
    assert.deepEqual(writes,[['task.resume',{id:'A',expectedRunId:'R2',expectedRevision:2,fromRunId:'R1'}]])
    view.destroy()
  }
})

test('M12-05a 时间线历史补记不使用验收绿标，普通验收不变',async()=>{
  const w=await workbench(()=>({items:[
    {seq:1,type:'task.accepted',message:'普通'},
    {seq:2,type:'task.accepted',message:'历史',data:{historicalOnly:true}},
  ]}))
  w.click('时间线')
  const [historical,current]=w.body().all('ao-tl')
  assert.match(historical.textContent,/历史补记 · 未验收当前工单/)
  assert.notEqual(historical.dataset.kind,'role')
  assert.equal(historical.all('ao-tag')[0].dataset.tone, 'amber')
  assert.equal(current.dataset.kind,'role')
  assert.doesNotMatch(current.textContent,/历史补记/)
  w.view.destroy()
})

function setupCopy(onCopyText) {
  const timers = new Map()
  const scheduler = {
    setTimeout(fn,ms) { timers.set(fn,ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  }
  const doc = { createElement:name=>new Element(doc,name), addEventListener(){}, removeEventListener(){} }
  const container = doc.createElement('div')
  const tasks = ['A','B'].map(id=>({id,title:id,status:'queued'}))
  const view = createWorkbenchView({container,onCopyText,scheduler,call:async (method,args)=>{
    if (method === 'watchdog.state') return {entries:[]}
    assert.equal(method,'snapshot.taskDetail')
    return {task:tasks.find(t=>t.id===args.id),runs:[],events:{items:[]}}
  }})
  const draw = (rows = tasks, project = {}, epoch = 'a') => view.refresh({tasks:rows,project,epoch,runs:[]})
  const byLabel = label => container.all('*').find(el=>el.attributes['aria-label']===label)
  const copy = () => byLabel('复制工单 ID').handlers.click()
  const close = () => byLabel('关闭提示')
  const prompt = () => container.all('*').find(el=>el.tagName==='button' && el.textContent==='复制外部主控提示词（推荐）')
  return {view,container,timers,tasks,draw,copy,close,prompt}
}

test('复制工单 ID：关闭、替换、4.5 秒自动收起，切换、自动改选、纪元变化及销毁均释放定时器',async()=>{
  const copied = []
  const w = setupCopy(value=>copied.push(value))
  await w.draw()
  await w.copy()
  assert.deepEqual(copied,['A'])
  assert.match(w.container.textContent,/已复制工单 ID：A/)
  assert.equal(w.close().tagName,'button')
  assert.equal(w.close().type,'button')
  assert.equal(w.close().disabled,false)
  const [first] = w.timers.keys()
  await w.copy()
  assert.equal(w.timers.has(first),false)
  first()
  assert.ok(w.close())
  assert.deepEqual([...w.timers.values()],[4500])
  w.close().handlers.click()
  assert.equal(w.timers.size,0)
  assert.equal(w.close(),undefined)
  await w.copy()
  const [expire] = w.timers.keys()
  expire()
  assert.equal(w.close(),undefined)
  assert.equal(w.timers.size,0)
  await w.copy()
  w.view.selectTask('B')
  assert.equal(w.timers.size,0)
  assert.equal(w.close(),undefined)
  await w.copy()
  await w.draw([w.tasks[0]])
  assert.equal(w.timers.size,0)
  await w.copy()
  await w.draw(w.tasks,{},'b')
  assert.equal(w.timers.size,0)
  await w.copy()
  w.view.destroy()
  assert.equal(w.timers.size,0)
})

test('复制乱序、拒绝及切换工单后迟到的结果不会误报成功或泄露错误',async()=>{
  let resolve
  const w = setupCopy(id=>id==='A' ? new Promise(done=>{resolve=done}) : Promise.reject(Error('PRIVATE_FIXTURE')))
  await w.draw()
  const pending = w.copy()
  w.view.selectTask('B')
  await w.copy()
  resolve()
  await pending
  assert.match(w.container.textContent,/复制工单 ID 失败/)
  assert.doesNotMatch(w.container.textContent,/已复制工单 ID|PRIVATE_FIXTURE/)
  w.view.selectTask('A')
  const late = w.copy()
  w.view.destroy()
  resolve()
  await late
  assert.equal(w.timers.size,0)
})

test('外部主控入口只复制当前项目路径和授权说明，缺失或非法路径使用占位，不派单',async()=>{
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const copied = []
  const path = 'D:\\示例 项目\\alpha'
  for (const project of [{path,targetBranch:'main',policy:{manualAcceptance:false},supervisor:{credential:'PRIVATE_FIXTURE'}},{path:'/sample/beta',policy:{autoMerge:true}},{},{path:'bad\ntext'}]) {
    const guide = createExternalSupervisorGuide(doc, project.path, value => copied.push(value), { project })
    const btn = guide.all('*').find(el => el.tagName === 'button')
    assert.match(guide.textContent,/外部原生窗口.*ao\.cmd.*看板内受管主控.*不具备通用写权限/s)
    assert.match(guide.textContent,/当前项目：.*目标分支：.*有效交付方式：.*复制外部主控提示词/s)
    assert.ok(guide.textContent.includes('目标分支：'+(project.targetBranch ?? '待核实')))
    assert.match(guide.textContent,project.policy?.manualAcceptance === false ? /正常流程/ : /仅查看候选/)
    await btn.handlers.click()
    const text = copied.at(-1)
    assert.doesNotMatch(text,/留待 v1.1\+/)
    const expectedPath = project.path && !project.path.includes('\n') ? project.path : '{{项目路径}}'
    assert.ok(text.includes('项目根目录：'+expectedPath))
    assert.equal(text,readFileSync(new URL('../../主控创建提示词.txt',import.meta.url),'utf8').trim().replaceAll('\r\n','\n')
      .replaceAll('{{项目路径}}',()=>expectedPath))
    assert.match(text,/BatonOps路径.*ao\.cmd.*--project.*自动本地合入.*推远端.*问我/s)
    assert.doesNotMatch(text,/PRIVATE_FIXTURE|bad\ntext/)
    assert.match(guide.textContent,/已复制/)
  }
  assert.equal(copied.length,4)
  const unavailable = createExternalSupervisorGuide(doc, path, undefined, { project: { path } })
  assert.equal(unavailable.all('*').find(el => el.tagName === 'button').disabled,true)
  const failed = createExternalSupervisorGuide(doc, path, ()=>{throw Error('PRIVATE_FIXTURE')}, { project: { path } })
  await failed.all('*').find(el => el.tagName === 'button').handlers.click()
  assert.match(failed.textContent,/复制失败/)
  assert.doesNotMatch(failed.textContent,/已复制|PRIVATE_FIXTURE/)
})

test('外部总控预览检测同项目交付变更，拒绝复制过时预览',async()=>{
  const doc={createElement:name=>new Element(doc,name),addEventListener(){},removeEventListener(){}}
  let live={path:'/sample',targetBranch:'main',policy:{revision:1,manualAcceptance:false}}
  const copied=[]
  const guide=createExternalSupervisorGuide(doc,live.path,text=>copied.push(text),{project:live,getProject:()=>live})
  const copy=guide.all('*').find(el=>el.tagName==='button')
  assert.equal(copy.disabled,false)
  live={...live,policy:{revision:2,manualAcceptance:true}}
  await copy.handlers.click()
  assert.equal(copy.disabled,true)
  assert.match(guide.textContent,/请关闭后重新打开/)
  assert.deepEqual(copied,[])
  const reopened=createExternalSupervisorGuide(doc,live.path,text=>copied.push(text),{project:live,getProject:()=>live})
  await reopened.all('*').find(el=>el.tagName==='button').handlers.click()
  assert.equal(copied.length,1)
  assert.match(reopened.textContent,/项目要求手工验收/)
})

test('候选状态只用同任务/Run/版本的验收状态，旧集成计划回执未核实提示核对',()=>{
  const project={policy:{manualAcceptance:false}}
  const task={id:'A',revision:4,status:'review',mergeHold:{active:false}}
  const run={taskId:'A',id:'R1',status:'succeeded'}
  const detail={task:{...task},runs:[run]}
  const review={runId:'R1',taskRevision:4,revision:version}
  const state={taskId:'A',runId:'R1',taskRevision:4,revision:version,mergeHold:{active:true,reason:'稍后合'}}

  assert.match(reviewCandidate(project,task,run,detail,state,review).reason,/稍后合/)
  assert.doesNotMatch(reviewCandidate(project,task,run,detail,{...state,runId:'R2'},review).reason,/稍后合/)
  assert.match(reviewCandidate(project,task,run,{...detail,acceptancePlan:{integrate:true}},null,review).reason,/正在核对合入结果/)
  assert.equal(reviewCandidate(project,task,run,detail,{...state,mergeHold:{active:false}},review).canMerge,false)
})

const command = (seq, fields={}) => ({
  seq, type:'activity', runId:'R1', message:'curl C:\\fixtures\\private\\secret-unit.txt --opaque-fixture-value',
  ...fields, data:{itemType:'commandExecution',phase:seq%2 ? 'item/started' : 'item/completed',...fields.data},
})

test('仅连续同 Run 的结构化命令活动折叠；关键节点、保留额度和用量、截断及未知状态均单列断组', async () => {
  const barriers = [
    {type:'error'}, {type:'approval'}, {type:'role.review.finished'},
    {type:'quota',message:'Codex rate limit update'}, {type:'usage',message:'Codex token usage'},
    {type:'quota.blocked'}, {type:'run.interrupted'},
    {type:'run.cancelled'}, {type:'unknown.future'}, {historicalOnly:true}, {data:{historicalOnly:true}},
    {truncated:true}, {identityOmitted:true}, {messagePreview:'长度不足',messageLength:900,message:undefined},
    {data:{status:'declined'}}, {data:{exitCode:1}}, {data:{phase:'unknown'}}, {runId:'R2'}, {runId:null},
    {data:{roleId:'review'}}, {data:{requestId:'REQ'}},
  ]
  for (const barrier of barriers) {
    const batch = [1,2,3,5,6,7].map(seq=>command(seq)).concat(command(4,barrier))
    const w = await workbench(() => ({items:batch,totalCount:7,visibleTotalCount:barrier.type==='quota'?6:7}))
    w.click('时间线')
    const groups = w.body().all('ao-timeline-group')
    assert.equal(groups.length,2,JSON.stringify(barrier))
    assert.deepEqual(groups.map(g=>g.all('ao-tl').map(x=>x.dataset.seq)),[['7','6','5'],['3','2','1']])
    if (['quota','usage'].includes(barrier.type)) {
      assert.equal(w.seqs().includes(4),false); w.click('系统')
    }
    assert.equal(w.seqs().includes(4),true)
    assert.doesNotMatch(w.body().textContent,/private|secret-unit|opaque-fixture/)
    w.view.destroy()
  }
})

test('并发点击底部仅一页；换项目纪元后迟到的回复不能串包，超时保留原游标可重试', async () => {
  let resolveOld, pendingOlder=0, next='A'
  const w = await workbench(({beforeSeq}) => {
    if (!beforeSeq) return {items:events(...(next==='A'?[8,9,10]:[40,41])),hasMore:true}
    pendingOlder++
    if (next==='A') return new Promise(r=>{resolveOld=r})
    if (pendingOlder===2) throw Error('请求超时 C:\\fixtures\\private')
    return {items:events(39),hasMore:false}
  })
  w.click('时间线')
  w.click('加载更早事件');w.click('加载中')
  assert.equal(pendingOlder,1)
  next='B'
  await w.view.refresh({epoch:'new-project', project:{path:'X:/B'},tasks:[{id:'A',status:'running'}],runs:[],highWaterSeq:41})
  resolveOld({items:events(7),hasMore:false})
  await settle()
  assert.deepEqual(w.seqs(),[41,40])
  w.click('加载更早事件')
  await settle()
  assert.match(w.body().textContent,/读取更早事件超时/)
  assert.doesNotMatch(w.body().textContent,/private/)
  w.click('加载更早事件')
  await settle()
  assert.deepEqual(w.seqs(),[41,40,39])
  assert.deepEqual(w.requests.map(r=>r.beforeSeq),[undefined,8,undefined,40,40])
  w.view.destroy()
})

test('展开组在新增、乱序与重复事件下保留；只计未读可见事件，不强行跳顶', async () => {
  let items = [command(7),...events(1,2,3,4),command(6),command(8),...events(9)]
  const w = await workbench(() => ({items,visibleTotalCount:new Set(items.map(ev=>ev.seq)).size}))
  w.click('时间线')
  const disclosure = () => w.body().all('ao-timeline-group')[0].firstChild
  disclosure().open = true
  disclosure().handlers.toggle()
  w.body().scrollTop = 75
  items = [{seq:10,type:'quota',message:'Codex rate limit update'},
    {seq:11,type:'usage',message:'Codex token usage'},...items,command(8)]
  await w.refresh(2)
  assert.equal(disclosure().open,true)
  assert.equal(w.body().scrollTop,75)
  assert.match(w.body().textContent,/↑ 2 条新事件/)
  w.click('↑ 2 条新事件')
  assert.equal(w.body().scrollTop,0)
  assert.equal(disclosure().open,true)
  w.view.destroy()
})

test('M18-04 普通路径/词可读，秘密在内容及复制前遮盖；筛选保留数据，无额外请求', async()=>{
  const copied=[]
  const w=await workbench(()=>({items:[
    {seq:7,type:'assistant',runId:'r',message:'src/main.ts token 成本 secret word password=opaqueFixtureZ; 在此结束'},
    {seq:6,type:'activity',runId:'r',message:'反例通过 [已隐藏]'},
    {seq:5,type:'activity',runId:'r',message:'模型思考已结束'},
    {seq:4,type:'activity',runId:'r',message:'正在模型思考'},
    command(3,{data:{command:'git status\n不要显示后行',exitCode:0}}),
    {seq:2,type:'quota',message:'Codex rate limit update',data:{usedPercent:8}},
    {seq:1,type:'error',message:'请求失败'}],totalCount:7}),undefined,text=>copied.push(text))
  w.click('时间线')
  assert.deepEqual(w.seqs(),[7,6,5,3,1])
  assert.match(w.body().textContent,/src\/main.ts token 成本 secret word password=\[已隐藏\]/)
  assert.doesNotMatch(w.body().textContent,/opaqueFixtureZ|不要显示后行/)
  assert.match(w.body().textContent,/思考中 ×2/)
  assert.match(w.body().textContent,/git status/)
  assert.equal(w.body().all('ao-text-meta').filter(el=>el.textContent==='含 1 处已隐藏凭据').length,2)
  await w.body().all('ao-tl-copy')[0].handlers.click()
  assert.equal(copied.length,1);assert.ok(copied[0].includes("password=[已隐藏]"));assert.doesNotMatch(copied[0],/opaqueFixtureZ/)
  const requests=w.requests.length
  w.click('进展'); assert.deepEqual(w.seqs(),[7,6,5])
  w.click('命令'); assert.deepEqual(w.seqs(),[3])
  w.click('系统'); assert.deepEqual(w.seqs(),[2,1])
  assert.equal(w.body().all('ao-tl-filter').at(-1).attributes['aria-pressed'],'true')
  assert.equal(w.requests.length,requests)
  w.view.destroy()
})

async function checkWorkbenchInChrome(t, evaluatePage, themes, check, fixture = null) {
  const {createServer}=await import('node:http')
  const {readFile,mkdtemp,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {execFile}=await import('node:child_process')
  const {promisify}=await import('node:util')
  const server=createServer(async(req,res)=>{try{
    const url=new URL(req.url,'http://localhost');if(url.pathname==='/'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end('<!doctype html><html data-theme="'+(url.search==='?dark'?'dark':'light')+'"><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><body><main id="stage" style="display:flex;flex-direction:column;width:100%;height:640px;background:var(--ao-bg-surface-1)"></main><script type="module">try{const r=await ('+evaluatePage.toString()+')('+JSON.stringify(fixture).replaceAll('<','\\u003c')+');document.title=JSON.stringify(r)}catch(e){document.title=e.message}</script></body></html>');return
    }
    if(!/^\/(?:views\/)?[\w-]+\.(?:css|js)$/.test(url.pathname)){res.writeHead(404).end();return}
    const bytes=await readFile(new URL('..'+url.pathname,import.meta.url));res.setHeader('Content-Type',url.pathname.endsWith('.css')?'text/css':'application/javascript');res.end(bytes)
  }catch{res.writeHead(404).end()}})
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  try{for(const theme of themes){
    const dir=await mkdtemp(join(tmpdir(),'workbench-'))
    try{const {stdout}=await promisify(execFile)(process.env.AO_TEST_BROWSER,['--headless','--disable-gpu','--disable-extensions','--disable-background-networking','--no-first-run','--disable-sync','--window-size=1024,640','--force-device-scale-factor=1','--user-data-dir='+dir,'--virtual-time-budget=2000','--dump-dom','http://127.0.0.1:'+server.address().port+'/?'+theme],{windowsHide:true,timeout:22000,maxBuffer:4*1024*1024})
      const title=stdout.match(/<title>(.*?)<\/title>/)?.[1];assert.ok(title?.startsWith('{'),title ?? 'Chrome fixture did not reach its completion marker')
      const result=JSON.parse(title);t.diagnostic(theme+' '+JSON.stringify(result))
      check(result)
    }finally{await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
  }}finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
}

test('M18-04 新控件在真实 Chrome 双主题可读且 1024 视口无横向溢出', {skip:!process.env.AO_TEST_BROWSER,timeout:60000},async t=>{
  const evaluatePage=async ()=>{
    const {createWorkbenchView}=await import('/views/workbench-view.js')
    const task={id:'T',status:'review',title:'fixture',latestRunId:'r',revision:1}
    const run={id:'r',taskId:'T',status:'succeeded'}
    const events={totalCount:24,items:[
      {seq:24,type:'assistant',runId:'r',message:'交付完成 src/demo token 成本'},
      ...[21,22,23].map(seq=>({seq,type:'activity',runId:'r',data:{itemType:'commandExecution',phase:'item/completed',exitCode:0}})),
      ...Array.from({length:17},(_,i)=>({seq:i+4,type:'task.created',message:'锚点校验：保留可见内容。'.repeat(5)})),
      {seq:3,type:'error',message:'test'},
      {seq:2,type:'activity',message:'测试已通过'},
      {seq:1,type:'quota',message:'Codex rate limit update',data:{usedPercent:15}}]}
    const view=createWorkbenchView({container:document.querySelector('#stage'),onCopyText:async()=>{},
      call:async m=>m==='watchdog.state'?{entries:[]}:{task,runs:[run],events}})
    const snapshot={tasks:[task],runs:[run],modules:[{id:'docs',enabled:false}]}
    await view.refresh({...snapshot,highWaterSeq:24})
    document.querySelector('[data-timeline-focus="tab:timeline"]').click()
    const lum=c=>{const v=c.match(/\d+(\.\d+)?/g).slice(0,3).map(n=>{n=Number(n)/255;return n<=.04045?n/12.92:((n+.055)/1.055)**2.4});return v[0]*.2126+v[1]*.7152+v[2]*.0722}
    const els=[...document.querySelectorAll('.ao-stage-link,.ao-stage-off,.ao-tl-filter,.ao-tl-copy,.ao-tl__summary,.ao-tl__title,.ao-tl__time,.ao-tl-meter')].filter(e=>e.getBoundingClientRect().width>0)
    if(!document.querySelector('[data-delivery]')||!document.querySelector('.ao-stage-off')?.getBoundingClientRect().width)throw Error('界面缺少交付摘要或折叠步骤')
    const ratios=els.map(el=>{let bg='';for(let p=el;p;p=p.parentElement){bg=getComputedStyle(p).backgroundColor;if(bg!=='rgba(0, 0, 0, 0)' && bg!=='transparent')break}
      const a=lum(getComputedStyle(el).color),b=lum(bg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)})
    const pipeline=document.querySelector('.ao-pipeline')
    const tops=[...pipeline.children].filter(el=>el.getBoundingClientRect().width).map(el=>el.getBoundingClientRect().y)
    const middle=[...pipeline.children].filter(el=>el.getBoundingClientRect().width).map(el=>{const r=el.getBoundingClientRect();return r.y+r.height/2})
    const q=s=>document.querySelector(s)
    const disclosure=q('.ao-timeline-group details')
    disclosure.open=true
    const frame=()=>new Promise(r=>setTimeout(r,20))
    const row=()=>q('.ao-timeline-group [data-seq="23"]').getBoundingClientRect()
    const sticky=()=>q('.ao-timeline-sticky').getBoundingClientRect()
    const body=q('.ao-panel__body--timeline')
    await frame()
    body.scrollTop+=row().top-sticky().bottom+2
    await frame()
    body.scrollTop+=row().top-sticky().bottom+2
    await frame()
    const before={top:row().top,bottom:row().bottom,edge:sticky().bottom}
    Object.assign(events,{totalCount:26,items:[...events.items,{seq:25,type:'quota',message:'Codex rate limit update',data:{usedPercent:18}},{seq:26,type:'usage',message:'Codex token usage'}]})
    await view.refresh({...snapshot,highWaterSeq:26})
    await frame()
    const after={top:row().top,bottom:row().bottom,edge:sticky().bottom}
    const unread=q('[data-timeline-focus="new"]')?.textContent ?? ''
    if (!q('.ao-tl-meter')?.textContent.includes('历史用量记录')) throw Error('汇总未显示')
    return {before,after,unread,min:Math.min(...ratios),weak:els.filter((e,i)=>ratios[i]<4.5).map(e=>[e.className,getComputedStyle(e).color,e.textContent.slice(0,24)]),count:els.length,overflow:pipeline.scrollWidth-pipeline.clientWidth,extent:Math.max(...middle)-Math.min(...middle),visible:tops.length}
  }
  await checkWorkbenchInChrome(t,evaluatePage,['light','dark'],result=>{
    assert.ok(result.count>10 && result.min>=4.5 && result.overflow<=1 && result.extent<=2,JSON.stringify(result))
    assert.equal(result.unread,'↑ 2 条新事件')
    const {before,after}=result
    const clipped=({top,bottom,edge})=>Math.min(bottom-top,Math.max(0,edge-top))
    assert.ok(clipped(before)>=1 && clipped(before)<=3,JSON.stringify(before))
    assert.ok(Math.abs(after.top-before.top)<=2 && Math.abs(clipped(after)-clipped(before))<=1,JSON.stringify({before,after}))
  })
})

test('M20-06 真实 Chrome：同单刷新保留非时间线页滚动，切页、换任务和移除选中项归零', {skip:!process.env.AO_TEST_BROWSER,timeout:60000},async t=>{
  const evaluatePage=async()=>{
    const {createWorkbenchView}=await import('/views/workbench-view.js')
    const q=s=>document.querySelector(s)
    const body=()=>q('[aria-label="任务与 Worker 详情"] > .ao-panel__body')
    const diffScroll=()=>q('.ao-diff__scroll')
    const tab=key=>q('[data-timeline-focus="tab:'+key+'"]').click()
    const longText='阅读时收到新事件，检查器不应弹回顶部。'.repeat(130)
    const makeTask=id=>({id,title:id,status:'review',revision:1,latestRunId:'run-'+id,prompt:longText,acceptance:longText})
    let a=makeTask('A')
    const b=makeTask('B')
    const runs=Array.from({length:20},(_,i)=>({id:i===0?a.latestRunId:'old-'+i,taskId:'A',status:'succeeded'}))
    runs.push({id:b.latestRunId,taskId:'B',status:'succeeded'})
    const diff=['diff --git a/fixture.txt b/fixture.txt','--- a/fixture.txt','+++ b/fixture.txt','@@ -0,0 +1,120 @@',
      ...Array.from({length:120},(_,i)=>'+fixture line '+i)].join('\n')
    const event=seq=>({seq,type:'task.created',message:'新事件 '+seq})
    const items=Array.from({length:24},(_,i)=>event(i+1))
    let highWaterSeq=items.length
    const view=createWorkbenchView({container:q('#stage'),call:async(m,args)=>{
      if(m==='watchdog.state') return {entries:[]}
      if(m==='assurance.state') return null
      if(m==='task.review') return {revision:'candidate',diff}
      if(m==='snapshot.taskDetail') return {task:args.id==='A'?a:b,runs:runs.filter(r=>r.taskId===args.id),events:{items}}
      throw Error('意外请求 '+m)
    }})
    const results={}
    const frame=()=>new Promise(r=>setTimeout(r,20))
    const draw=tasks=>view.refresh({tasks,runs,epoch:'M20-06',highWaterSeq})
    const refresh=async()=>{
      items.push(event(++highWaterSeq))
      await draw([a,b])
      await frame()
    }
    const setScroll=(el,top,name)=>{
      el.scrollTop=top
      if(el.scrollTop!==top) throw Error('夹具不可滚动 '+name+' '+el.scrollTop+'/'+top)
    }
    const read=(name,el)=>{results[name]=el.scrollTop}
    const waitDiff=async()=>{
      for(let i=0;i<25&&!diffScroll();i++) await frame()
      if(!diffScroll()) throw Error('未渲染差异')
    }
    try {
      await draw([a,b])
      await frame()
      setScroll(body(),96,'概览')
      await refresh()
      read('overview',body())

      tab('timeline')
      read('timelineEntry',body())
      setScroll(body(),70,'时间线')
      tab('overview')
      read('overviewReturn',body())
      tab('timeline')
      read('timelineReturn',body())

      tab('runs')
      setScroll(body(),124,'运行历史')
      await refresh()
      read('runs',body())
      view.selectTask('B')
      read('otherTask',body())
      view.selectTask('A')
      read('originalTask',body())

      tab('diff')
      await waitDiff()
      setScroll(body(),64,'差异外层')
      setScroll(diffScroll(),175,'差异内层')
      await refresh()
      read('diffBody',body())
      read('diffInner',diffScroll())

      // A new revision invalidates the cached diff and goes through the loading view.
      a={...a,revision:a.revision+1}
      await refresh()
      await waitDiff()
      read('newRevisionBody',body())
      read('newRevisionInner',diffScroll())
      tab('runs')
      tab('diff')
      await waitDiff()
      read('diffReturnBody',body())
      read('diffReturnInner',diffScroll())

      tab('overview')
      setScroll(body(),96,'清空选中项前')
      await draw([])
      if(body()) throw Error('移除任务后仍显示详情')
      await draw([a,b])
      read('reappearedTask',body())
      return results
    } finally {
      view.destroy()
    }
  }
  await checkWorkbenchInChrome(t,evaluatePage,['light'],result=>{
    assert.deepEqual(result,{
      overview:96,timelineEntry:0,overviewReturn:0,timelineReturn:0,runs:124,otherTask:0,originalTask:0,
      diffBody:64,diffInner:175,newRevisionBody:64,newRevisionInner:175,diffReturnBody:0,diffReturnInner:0,reappearedTask:0,
    })
  })
})

test('M18-04 同单重拉保留绑定步骤，换工单不复用，项目禁用不依赖详情到达',async()=>{
  const doc={createElement:t=>new Element(doc,t),addEventListener(){},removeEventListener(){}}
  const container=doc.createElement('div')
  const a={id:'A',title:'A',status:'running',revision:1,workflow:[{moduleId:'review',sourceRunId:'r',status:'running'}]}
  const b={id:'B',title:'B',status:'queued',revision:1}
  const run={id:'r',taskId:'A',status:'running'}
  let blocked=false, complete
  const current=()=>container.all('ao-pipeline__step').map(x=>x.dataset.state)
  const view=createWorkbenchView({container,call: async(method,args)=>{
    if(method==='watchdog.state')return {}
    if(blocked)await new Promise(r=>{complete=r})
    return {task:args.id==='A'?a:b,runs:args.id==='A'?[run]:[],events:{items:[]}}}})
  const snap={tasks:[a,b],runs:[run],modules:[{id:'docs',enabled:false}]}
  await view.refresh({...snap,highWaterSeq:1});assert.equal(current()[1],'active');assert.equal(current()[3],'disabled')
  blocked=true; const reload=view.refresh({...snap,highWaterSeq:2})
  assert.equal(current()[1],'active');assert.equal(current()[3],'disabled')
  complete();await reload;view.selectTask('B')
  assert.equal(current()[1],'unknown');assert.equal(current()[3],'disabled')
  complete();await settle();view.destroy()
})
test('M18-04 只有同 Run 最新交付默认展开，普通长回复可展开；路径保留，凭据值逐项遮盖',async()=>{
  const message='看 src/ui.ts；token 成本。'+ '功能说明'.repeat(125)
  const secretValues=['sampleHidden1','sampleHidden2','sampleHidden3','sampleHidden4','sampleHidden5','sampleHidden6']
  const w=await workbench(()=>({items:[
    {seq:8,type:'assistant',runId:'old',data:{phase:'final_answer'},message},
    {seq:7,type:'assistant',runId:'r',data:{phase:'final_answer'},message},
    {seq:6,type:'assistant',runId:'r',message:'第一行\n第二行\n三\n四\n五\n六\n七'},
    {seq:5,type:'activity',message:['https://u:',secretValues[0],'@example.invalid/path\nAuthorization',': Bearer ',secretValues[1],'\nCookie',': a=',secretValues[2],'\nprivate_key','="',secretValues[3],'"\n--token ',secretValues[4],'\n-----BEGIN ','PRIVATE KEY-----\n',secretValues[5],'\n-----END ','PRIVATE KEY-----'].join('')}],totalCount:4}))
  w.click('时间线')
  const [old,latest,long,masked]=w.body().all('ao-tl')
  assert.equal(old.dataset.delivery,undefined);assert.equal(old.all('ao-timeline-disclosure').length,1)
  assert.equal(latest.dataset.delivery,'true');assert.match(latest.textContent,/交付总结/);assert.equal(latest.all('ao-timeline-disclosure').length,0)
  assert.equal(long.all('ao-timeline-disclosure')[0].firstChild.textContent,'展开全文')
  assert.match(masked.textContent,/含 6 处已隐藏凭据/)
  for(const needle of secretValues)assert.ok(!w.body().textContent.includes(needle))
  w.view.destroy()
})

test('M18-04 长进度可直接读，截断只标记；命令仍不显示原始消息',async()=>{
  const start='进度：src/main.ts token 成本';const end='本轮验证结束';const message=start+'验证阶段已经完成。'.repeat(40)+' token=opaqueProgressFixture '+end
  assert.ok(message.length>300)
  const w=await workbench(()=>({items:[{seq:2,type:'activity',message,truncated:true},command(1)]}))
  w.click('时间线')
  const [progress,cmd]=w.body().all('ao-tl')
  assert.equal(progress.all('ao-timeline-disclosure').length,0)
  assert.ok(progress.all('ao-tl__summary')[0].textContent.startsWith(start))
  assert.ok(progress.all('ao-tl__summary')[0].textContent.endsWith(end))
  assert.match(progress.textContent,/已截断/);assert.ok(progress.textContent.includes('token=[已隐藏]'))
  assert.doesNotMatch(progress.textContent,/opaqueProgressFixture/)
  assert.doesNotMatch(cmd.textContent,/opaque-fixture/)
  w.view.destroy()
})

test('时间线渲染及复制遮盖原始引号凭据和历史部分脱敏尾段',async()=>{
  const p='pass'+'word=',k='API_'+'KEY=',h='[已隐藏]',fixture=['dummy '+'quoted','dummy,'+'quoted','example_'+'tail','beta'+'XYZ']
  const input=[p+'"'+fixture[0]+'"',k+"'"+fixture[1]+"'",p+h+' '+fixture[2]+'"',k+'[redacted],'+fixture[3]+"'",
    p+h+' 已处理，查看 src/path.ts'].join('; ')
  const copies=[]
  const w=await workbench(()=>({items:[{seq:1,type:'assistant',runId:'r',message:input}],totalCount:1}),undefined,txt=>copies.push(txt))
  w.click('时间线')
  await w.body().all('ao-tl-copy')[0].handlers.click()
  assert.equal(copies.length,1)
  for(const output of [w.body().textContent,copies[0]]) {
    for(const token of fixture) assert.equal(output.includes(token),false,token)
    assert.ok(output.includes([p+h,k+h,p+h,k+h,p+h+' 已处理，查看 src/path.ts'].join('; ')))
  }
  w.view.destroy()
})

test('截断的时间线预览和压缩事件不显示或复制未闭合历史尾段，保留普通代码路径与标点',async()=>{
  const p='pass'+'word=', h='[已隐藏]', sample='cut_'+'fixture'
  const cropped=p+h+' '+sample, ordinary=p+h+' 查询 src/normal.ts'
  const basic='Basic '+('dummy'+'-basic')+'; 继续查询'
  const uppercase='SK-'+'A'.repeat(15), provider='gh'+'p_'+'_'+'B'.repeat(16), wide=p+'part]&other'
  const rows=[
    {seq:7,type:'assistant',message:p+'[[已隐藏]] '+sample,truncated:true},
    {seq:4,type:'assistant',messagePreview:cropped,messageLength:cropped.length+22},
    {seq:3,type:'assistant',message:cropped,truncated:true},
    {seq:2,type:'assistant',message:p+'[redacted],'+sample+'"。结尾 src/end.ts'},
    {seq:1,type:'assistant',message:ordinary},
    {seq:5,type:'assistant',message:[basic,uppercase,provider,wide].join('; ')},
    {seq:6,type:'usage',message:cropped,truncated:true},
  ]
  const copies=[]
  const w=await workbench(()=>({items:rows,totalCount:rows.length}),undefined,txt=>copies.push(txt))
  w.click('时间线')
  assert.equal(w.body().textContent.includes(sample),false)
  assert.ok(w.body().textContent.includes('。结尾 src/end.ts'))
  assert.ok(w.body().textContent.includes(ordinary))
  for(const button of w.body().all('ao-tl-copy')) await button.handlers.click()
  assert.doesNotMatch(w.body().textContent,/dummy-basic|SK-A|BBBB|&other/)
  assert.ok(w.body().all('ao-tl-meter')[0].textContent.endsWith(p+h))
  assert.deepEqual(copies,[p+h,['Basic '+h+'; 继续查询',h,h,p+h].join('; '),p+h,p+h,p+h+'。结尾 src/end.ts',ordinary])
  w.view.destroy()
})


test('M20-07 工作台展示和复制保持同一安全文本，保留已脱敏后的合法后缀',async()=>{
  const key='pass'+'word=', mask='[已隐藏]', marker='inline'+'Fixture', tick=String.fromCharCode(96)
  const good=['&&ok','|ok','.',':',tick+'code'+tick].flatMap(suffix=>[key+mask+suffix,key+'[redacted]'+suffix])
  const bad=[key+mask+marker,key+'[redacted]'+marker,key+'abc'+String.fromCharCode(39)+marker,key+'abc"'+marker,
    key+'"'+marker+' value"',key+"'"+marker+" value'"]
  for(const message of good) assert.equal(textValue(message),message)
  for(const message of bad) assert.equal(textValue(message),key+mask)
  const rows=[...good,...bad].map((message,ix)=>({seq:ix+1,runId:'r',type:'assistant',message}))
  const expected=[...good,...bad.map(()=>key+mask)].reverse()
  const copies=[]
  const w=await workbench(()=>viewCommand('snapshot.taskDetail',{events:{items:rows,totalCount:rows.length}}).events,
    undefined,txt=>copies.push(txt))
  w.click('时间线')
  const text=w.body().all('ao-tl__summary').map(el=>el.textContent)
  for(const button of w.body().all('ao-tl-copy')) await button.handlers.click()
  assert.deepEqual(text,expected)
  assert.deepEqual(copies,text)
  w.view.destroy()
})

test('M23 P1-04 工作台时间线渲染与复制遮盖嵌套转义 JSON、转义空格与残缺转义引号凭据', async () => {
  const doubleNested = JSON.stringify({
    payload: JSON.stringify({
      password: 'FULL_CANARY',
      apiKey: 'KEY_CANARY',
      token: 'TOK_CANARY',
      secret: 'SEC_CANARY',
      Authorization: 'Bearer AUTH_CANARY',
      Cookie: 'a=1; b=COOKIE_CANARY',
      ok: true,
    }),
  })
  const tripleNested = JSON.stringify({
    outer: JSON.stringify({
      payload: JSON.stringify({
        password: 'TRIPLE_CANARY "INNER_CANARY"',
        token: 'TOK_CANARY',
        ok: 1,
      }),
    }),
  })
  const nestedSingle = JSON.stringify({
    payload: JSON.stringify({
      message: "password='alpha\\' SINGLE_TAIL_CANARY' 保留双层后文",
      ok: true,
    }),
  })
  const legacyEscapedSpace = '\\"password\\":\\"[已隐藏]\\" LEGACY_SPACE_CANARY\\"'
  const escapedSpaces = 'password=alpha\\ TAIL_CANARY; API_KEY=part1\\ KEY_CANARY\\ part3; token=foo\\\\ TOK_CANARY,操作成功。'
  const unclosedEscaped = '\\"password\\":\\"alpha UNCLOSED_CANARY'
  const innerEscaped = '\\"password\\":\\"alpha\\\\\\"INNER_CANARY tail\\",操作成功。'
  const rows = [
    { seq: 7, runId: 'r', type: 'assistant', message: doubleNested },
    { seq: 6, runId: 'r', type: 'assistant', message: tripleNested },
    { seq: 5, runId: 'r', type: 'assistant', message: nestedSingle },
    { seq: 4, runId: 'r', type: 'assistant', message: legacyEscapedSpace },
    { seq: 3, runId: 'r', type: 'assistant', message: escapedSpaces },
    { seq: 2, runId: 'r', type: 'activity', message: unclosedEscaped },
    { seq: 1, runId: 'r', type: 'activity', message: innerEscaped },
  ]
  const copies = []
  const w = await workbench(() => ({ items: rows, totalCount: rows.length, hasMore: false }), undefined, txt => copies.push(txt))
  w.click('时间线')
  const rendered = w.body().textContent
  for (const button of w.body().all('ao-tl-copy')) await button.handlers.click()
  assert.equal(copies.length, 7)
  const canaryRe = /FULL_CANARY|KEY_CANARY|TOK_CANARY|SEC_CANARY|AUTH_CANARY|COOKIE_CANARY|TRIPLE_CANARY|INNER_CANARY|TAIL_CANARY|UNCLOSED_CANARY|SINGLE_TAIL_CANARY|LEGACY_SPACE_CANARY|\[\[已隐藏\]\]/
  assert.doesNotMatch(rendered, canaryRe)
  for (const copied of copies) assert.doesNotMatch(copied, canaryRe)
  assert.ok(copies[0].includes('\\"ok\\":true'))
  assert.ok(copies[1].includes('\\\\\\"ok\\\\\\":1'))
  assert.ok(copies[2].includes('保留双层后文') && copies[2].includes('\\"ok\\":true'))
  assert.equal(copies[3], '\\"password\\":[已隐藏]')
  assert.ok(copies[4].endsWith(',操作成功。'))
  assert.ok(copies[6].endsWith(',操作成功。'))
  w.view.destroy()

  // Full SQLite Store write -> 4 read paths -> real workbench-view render & copy callback.
  const root = mkdtempSync(join(tmpdir(), 'ao-m23-wb-'))
  git(root, ['init', '-q', '-b', 'main'])
  const store = new Store(root)
  try {
    store.db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES(?,?,?,?,?,?,?,?)')
      .run('A', 'A', 'p', 'a', 'p', '[]', 'running', '2026-12-26T00:00:00.000Z')
    for (const row of rows) store.event(row.type, row.message, 'A', 'r', { code: row.message })
    const { highWaterSeq } = store.eventBounds()
    const paths = [
      store.events(0, 'A', 50),
      store.eventTail(highWaterSeq, 50),
      store.eventsInRange(0, highWaterSeq, 50),
      store.eventPage({ taskId: 'A', limit: 50 }).items,
    ]
    for (const items of paths) {
      const storeCopies = []
      const view = await workbench(() => ({ items, totalCount: items.length, hasMore: false }), undefined, txt => storeCopies.push(txt))
      view.click('时间线')
      assert.doesNotMatch(view.body().textContent, canaryRe)
      assert.ok(view.body().textContent.includes('保留双层后文'))
      for (const btn of view.body().all('ao-tl-copy')) await btn.handlers.click()
      assert.equal(storeCopies.length, rows.length)
      for (const copied of storeCopies) assert.doesNotMatch(copied, canaryRe)
      assert.ok(storeCopies.some(c => c.includes('保留双层后文')))
      view.view.destroy()
    }
  } finally {
    store.db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('M23 P1-04 渲染器线性反斜杠扫描与基线恢复（PGP 私钥块遮盖、--token 紧邻 &&ok 后缀保留）', async () => {
  const pgpRaw = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'PGP_SECRET_CANARY_LINE', '-----END PGP PRIVATE KEY BLOCK-----', '保留PGP后文'].join('\n')
  const tokenCmd = 'cmd --token TOK_AND_CANARY&&ok && echo done'
  const slashes18k = '\\'.repeat(18000)
  const slashesWithMarker = slashes18k + ' password=[已隐藏] LEGACY_TAIL_CANARY"'
  const slashesAfterMarker = 'password=[已隐藏] ' + slashes18k + '"x'
  const rows = [
    { seq: 5, runId: 'r', type: 'assistant', message: pgpRaw },
    { seq: 4, runId: 'r', type: 'assistant', message: tokenCmd },
    { seq: 3, runId: 'r', type: 'activity', message: slashes18k },
    { seq: 2, runId: 'r', type: 'activity', message: slashesWithMarker },
    { seq: 1, runId: 'r', type: 'activity', message: slashesAfterMarker },
  ]
  const copies = []
  const started = performance.now()
  const w = await workbench(() => ({ items: rows, totalCount: rows.length, hasMore: false }), undefined, txt => copies.push(txt))
  w.click('时间线')
  for (const button of w.body().all('ao-tl-copy')) await button.handlers.click()
  const elapsedMs = performance.now() - started
  assert.ok(elapsedMs < 1500, '18000 consecutive backslashes must stay linear-time, got ' + elapsedMs.toFixed(1) + 'ms')
  assert.equal(copies.length, 5)
  assert.doesNotMatch(w.body().textContent, /PGP_SECRET_CANARY_LINE|TOK_AND_CANARY|LEGACY_TAIL_CANARY/)
  assert.equal(copies[0], '[已隐藏]\n保留PGP后文')
  assert.equal(copies[1], 'cmd --token [已隐藏]&&ok && echo done')
  assert.equal(copies[2], slashes18k)
  assert.equal(copies[3], slashes18k + ' password=[已隐藏]')
  assert.equal(copies[4], 'password=[已隐藏]')
  w.view.destroy()
})

test('M23 P1-04 R2–R6 工作台渲染与复制逐条核对字段路径头、凭据数组、残缺标记及合法引号对', async () => {
  const canaryRe = /AUTH_HDR_CANARY|AUTH_HDR_TAIL|BASIC_HDR_CANARY|BASIC_HDR_TAIL|COOKIE_PAIR1_CANARY|COOKIE_PAIR2_CANARY|PROXY_HDR_CANARY|PROXY_TAIL|XKEY_HDR_CANARY|LEGACY_COMMA_CANARY|LEGACY_SEMI_CANARY|LEGACY_BRACE_CANARY|LEGACY_APOS_CANARY|LEGACY_INNER_CANARY|LEGACY_SPACE_CANARY|LEGACY_MIXED_CANARY|PATH_HEADER_CANARY|LEGACY_PIPE_CANARY|LEGACY_LINE_CANARY|COMMAND_VALUE_CANARY|ARRAY_CANARY|ARRAY_SECOND_CANARY|TAIL_CANARY|\[\[已隐藏\]\]/
  const authBearer = ['Bea', 'rer '].join('')
  const pwdEq = ['pass', 'word='].join('')
  const redactCases = [
    ['"Authorization: ' + authBearer + 'AUTH_HDR_CANARY AUTH_HDR_TAIL"', '"Authorization: [已隐藏]'],
    ["'Authorization: " + authBearer + "AUTH_HDR_CANARY AUTH_HDR_TAIL'", "'Authorization: [已隐藏]"],
    ['"Authorization: Basic BASIC_HDR_CANARY BASIC_HDR_TAIL"', '"Authorization: [已隐藏]'],
    ['"Cookie: a=1; b=COOKIE_PAIR1_CANARY; c=COOKIE_PAIR2_CANARY"', '"Cookie: [已隐藏]'],
    ["'Cookie: a=1; b=COOKIE_PAIR1_CANARY; c=COOKIE_PAIR2_CANARY'", "'Cookie: [已隐藏]"],
    ['"Set-Cookie: sid=COOKIE_PAIR1_CANARY; token=COOKIE_PAIR2_CANARY; HttpOnly"', '"Set-Cookie: [已隐藏]'],
    ['"Proxy-Authorization: ' + authBearer + 'PROXY_HDR_CANARY PROXY_TAIL"', '"Proxy-Authorization: [已隐藏]'],
    ['"X-Api-Key: part1 XKEY_HDR_CANARY"', '"X-Api-Key: [已隐藏]'],
    [JSON.stringify({ line: 'Authorization: ' + authBearer + 'AUTH_HDR_CANARY AUTH_HDR_TAIL', ok: true }), '{"line":"Authorization: [已隐藏]'],
    [JSON.stringify({ line: 'Cookie: a=1; b=COOKIE_PAIR1_CANARY; c=COOKIE_PAIR2_CANARY', ok: true }), '{"line":"Cookie: [已隐藏]'],
    [JSON.stringify({ payload: JSON.stringify({ line: 'Authorization: ' + authBearer + 'AUTH_HDR_CANARY AUTH_HDR_TAIL', ok: true }) }), '{"payload":"{\\"line\\":\\"Authorization: [已隐藏]'],
    [JSON.stringify({ payload: JSON.stringify({ line: 'Cookie: a=1; b=COOKIE_PAIR1_CANARY; c=COOKIE_PAIR2_CANARY', ok: true }) }), '{"payload":"{\\"line\\":\\"Cookie: [已隐藏]'],
    [JSON.stringify({ outer: JSON.stringify({ payload: JSON.stringify({ line: 'Authorization: ' + authBearer + 'AUTH_HDR_CANARY AUTH_HDR_TAIL' }) }) }), '{"outer":"{\\"payload\\":\\"{\\\\\\"line\\\\\\":\\\\\\"Authorization: [已隐藏]'],
    [JSON.stringify({ outer: JSON.stringify({ payload: JSON.stringify({ line: 'Cookie: a=1; b=COOKIE_PAIR1_CANARY; c=COOKIE_PAIR2_CANARY' }) }) }), '{"outer":"{\\"payload\\":\\"{\\\\\\"line\\\\\\":\\\\\\"Cookie: [已隐藏]'],
    [JSON.stringify({ Authorization: authBearer + 'AUTH_HDR_CANARY', Cookie: 'a=1; b=COOKIE_PAIR1_CANARY', ok: true }), '{"Authorization":[已隐藏],"Cookie":[已隐藏],"ok":true}'],
    ["API_KEY=[已隐藏],LEGACY_COMMA_CANARY'", 'API_KEY=[已隐藏]'],
    ["API_KEY=[redacted],LEGACY_COMMA_CANARY'", 'API_KEY=[已隐藏]'],
    ['\\"password\\":[已隐藏],LEGACY_COMMA_CANARY\\"', '\\"password\\":[已隐藏]'],
    ['password=[已隐藏];LEGACY_SEMI_CANARY"; completed', 'password=[已隐藏]; completed'],
    ['password=[redacted];LEGACY_SEMI_CANARY"; completed', 'password=[已隐藏]; completed'],
    ['\\"password\\":[已隐藏];LEGACY_SEMI_CANARY\\"', '\\"password\\":[已隐藏]'],
    ["ACCESS_TOKEN=[已隐藏]}LEGACY_BRACE_CANARY' && completed", 'ACCESS_TOKEN=[已隐藏] && completed'],
    ["ACCESS_TOKEN=[redacted]}LEGACY_BRACE_CANARY' && completed", 'ACCESS_TOKEN=[已隐藏] && completed'],
    ['\\"password\\":[已隐藏]}LEGACY_BRACE_CANARY\\"', '\\"password\\":[已隐藏]'],
    ['password=[已隐藏] can\'t LEGACY_APOS_CANARY"', 'password=[已隐藏]'],
    ["password=[redacted] don't LEGACY_APOS_CANARY'", 'password=[已隐藏]'],
    ['\\"password\\":[已隐藏] it\'s LEGACY_APOS_CANARY\\"', '\\"password\\":[已隐藏]'],
    ['password=[已隐藏] \\"inner\\" LEGACY_INNER_CANARY" && ok', 'password=[已隐藏] && ok'],
    ['password=[redacted] \\"inner\\" LEGACY_INNER_CANARY"', 'password=[已隐藏]'],
    ['\\"password\\":[已隐藏] \\\\\\"inner\\\\\\" LEGACY_INNER_CANARY\\"', '\\"password\\":[已隐藏]'],
    ['{"payload":"{\\"password\\":[已隐藏] \\\\\\"inner\\\\\\" LEGACY_INNER_CANARY\\"}"}', '{"payload":"{\\"password\\":[已隐藏]}"}'],
    ['\\"password\\":[已隐藏] LEGACY_SPACE_CANARY\\"', '\\"password\\":[已隐藏]'],
    ['legacy password=[已隐藏] LEGACY_SPACE_CANARY"', 'legacy password=[已隐藏]'],
    ['legacy API_KEY=[已隐藏],b" LEGACY_MIXED_CANARY\'', 'legacy API_KEY=[已隐藏]'],
    ['password=[已隐藏]|LEGACY_PIPE_CANARY"', 'password=[已隐藏]'],
    ["password=[redacted]|LEGACY_PIPE_CANARY' && ok", 'password=[已隐藏] && ok'],
    ['password=[已隐藏]\nLEGACY_LINE_CANARY"', 'password=[已隐藏]'],
    ['password=[redacted]\r\n"status details"\r\nLEGACY_LINE_CANARY"', 'password=[已隐藏]'],
    ['"password":"[已隐藏]\nLEGACY_LINE_CANARY"', '"password":[已隐藏]'],
    ['\\"password\\":[redacted]\\nLEGACY_LINE_CANARY\\"', '\\"password\\":[已隐藏]'],
    ['password=[已隐藏]\nLEGACY_LINE_CANARY"\n"status details"', 'password=[已隐藏]\n"status details"'],
    ['password=[已隐藏]|LEGACY_PIPE_CANARY"; token=[redacted]|LEGACY_LINE_CANARY"', 'password=[已隐藏]; token=[已隐藏]'],
    ["password=[已隐藏]|b\"; LEGACY_PIPE_CANARY'", 'password=[已隐藏]'],
    ['"password":"[已隐藏]" | LEGACY_PIPE_CANARY"', '"password":[已隐藏]'],
    ['"password":"[已隐藏]"\nLEGACY_LINE_CANARY"', '"password":[已隐藏]'],
    [String.raw`\"password\":\"[redacted]\" | LEGACY_PIPE_CANARY\"`, String.raw`\"password\":[已隐藏]`],
  ]
  for (const separator of [' && ', '|', '; ', ', ', '\n']) {
    const suffix = separator + 'printf "ok"'
    redactCases.push(['password=[已隐藏] LEGACY_SPACE_CANARY"' + suffix, 'password=[已隐藏]' + suffix])
  }
  for (const command of [String.raw`echo \"x`, String.raw`echo literal\"x`]) {
    redactCases.push([
      String.raw`\"password\":[已隐藏] LEGACY_SPACE_CANARY\" && ` + command,
      String.raw`\"password\":[已隐藏]`,
    ])
  }
  const pathHeaders = [
    ['request.headers.Cookie', 'a=1; b=PATH_HEADER_CANARY'],
    ['request.headers.Authorization', 'Bearer alpha PATH_HEADER_CANARY'],
    ['req.headers.Set-Cookie', 'sid=alpha; name=PATH_HEADER_CANARY'],
    ['x.Proxy-Authorization', 'Basic alpha PATH_HEADER_CANARY'],
    ['cfg.X-Api-Key', 'alpha PATH_HEADER_CANARY'],
  ]
  for (const [key, value] of pathHeaders) {
    let wrapped = key + ': ' + value
    for (let depth = 0; depth <= 3; depth++) {
      redactCases.push([wrapped, wrapped.slice(0, wrapped.indexOf(value)) + '[已隐藏]'])
      wrapped = JSON.stringify(depth === 0 ? {msg: wrapped} : {payload: wrapped})
    }
  }
  redactCases.push([
    JSON.stringify({payload:JSON.stringify({'request.headers.Cookie':'a=1; b=PATH_HEADER_CANARY',
      'request.headers.Authorization':'Bearer alpha PATH_HEADER_CANARY',ok:true})}),
    '{"payload":"{\\"request.headers.Cookie\\":[已隐藏],\\"request.headers.Authorization\\":[已隐藏],\\"ok\\":true}"}',
  ])
  const response = { response: { headers: { 'Set-Cookie': ['a=ARRAY_CANARY]', 'b=ARRAY_SECOND_CANARY "quoted"', ['c=ARRAY_CANARY']], ok: true } } }
  for (const indent of [undefined, 2]) {
    let raw = JSON.stringify(response, null, indent)
    let expected = JSON.stringify({ response: { headers: { 'Set-Cookie': 'masked', ok: true } } }, null, indent)
      .replace('"masked"', '[已隐藏]')
    for (let depth = 0; depth < 3; depth++) {
      redactCases.push([raw, expected])
      raw = JSON.stringify({ payload: raw })
      expected = JSON.stringify({ payload: expected })
    }
  }
  const cookieArray = '[\n "a=ARRAY_CANARY",\n "b=ARRAY_SECOND_CANARY"\n]'
  const cookieSuffix = ',"ok":true}}}'
  for (const [whitespace, wrap] of [
    ['\n:\n', payload => JSON.stringify({ payload })],
    ['\t:\t', payload => JSON.stringify({ outer: JSON.stringify({ payload }) })],
  ]) {
    const prefix = '{"response":{"headers":{"Set-Cookie"' + whitespace
    redactCases.push([wrap(prefix + cookieArray + cookieSuffix), wrap(prefix + '[已隐藏]' + cookieSuffix)])
  }
  for (const suffix of [' && echo \\"', ' && printf \\"', ' || grep \\"', ' && printf "ok" \\"']) {
    const masked = 'password=[已隐藏]'
    redactCases.push([masked + ' LEGACY_SPACE_CANARY\\"' + suffix, masked],
      [pwdEq + 'COMMAND_VALUE_CANARY' + suffix, masked], [masked + suffix, masked],
      ['password=[[已隐藏]]' + suffix, masked])
  }
  redactCases.push(
    ['password=[已隐藏] && TAIL_CANARY\\"', 'password=[已隐藏]'],
    ['password=[已隐藏] && TAIL_CANARY \\"', 'password=[已隐藏]'],
    ['password=[已隐藏] && TAIL_CANARY \\"unclosed', 'password=[已隐藏]'],
    ['password=[已隐藏]|| TAIL_CANARY \\"', 'password=[已隐藏]'],
    ['password=[已隐藏] LEGACY_SPACE_CANARY\\" && TAIL_CANARY\\"', 'password=[已隐藏]'],
    ['password=[已隐藏] LEGACY_SPACE_CANARY \\" && TAIL_CANARY \\"', 'password=[已隐藏]'],
    ['password=[已隐藏] && TAIL_CANARY\\" printf \\"', 'password=[已隐藏]'],
    ['password=[已隐藏] | TAIL_CANARY\\"', 'password=[已隐藏]'],
    ['password=[已隐藏] && printf\nTAIL_CANARY \\"', 'password=[已隐藏]'],
    ["password=[已隐藏] && TAIL_CANARY' printf \\\"", 'password=[已隐藏]'],
    ['response.headers.Set-Cookie: ["a=ARRAY_CANARY]",\n "b=ARRAY_SECOND_CANARY"],"ok":true',
      'response.headers.Set-Cookie: [已隐藏],"ok":true'],
    ['Set-Cookie: ["a=ARRAY_CANARY",\n "b=ARRAY_SECOND_CANARY"]', 'Set-Cookie: [已隐藏]'],
    ['"Set-Cookie":["a=ARRAY_CANARY]","b=ARRAY_SECOND_CANARY"', '"Set-Cookie":[已隐藏]'],
    [JSON.stringify({ payload: '{"Set-Cookie":["a=ARRAY_CANARY" ', after: '] ARRAY_SECOND_CANARY' }),
      '{"payload":"{\\"Set-Cookie\\":[已隐藏]'],
  )
  const safeCases = [
    ['new password=[已隐藏] 完成', 'new password=[已隐藏] 完成', 'new password=[已隐藏]'],
    ['{"cookie": [已隐藏], "ok": 1}', '{"cookie": [已隐藏], "ok": 1}', '{"cookie": [已隐藏]'],
    ['{"cookie": "[已隐藏]", "ok": 1}', '{"cookie": [已隐藏], "ok": 1}'],
    ['{"cookie": [[已隐藏]], "ok": 1}', '{"cookie": [已隐藏], "ok": 1}'],
    ['{"payload":"{\\"cookie\\":[已隐藏],\\"ok\\":true}"}', '{"payload":"{\\"cookie\\":[已隐藏],\\"ok\\":true}"}', '{"payload":"{\\"cookie\\":[已隐藏]'],
    ['{"payload":"{\\"cookie\\":[已隐藏],\\"msg\\":\\"a\\\\\\"b\\",\\"ok\\":true}"}', '{"payload":"{\\"cookie\\":[已隐藏],\\"msg\\":\\"a\\\\\\"b\\",\\"ok\\":true}"}', '{"payload":"{\\"cookie\\":[已隐藏]'],
    ["password=[已隐藏] it's ok", "password=[已隐藏] it's ok", 'password=[已隐藏]'],
    ["password=[已隐藏] don't retry", "password=[已隐藏] don't retry", 'password=[已隐藏]'],
    ['password=[已隐藏]&&ok', 'password=[已隐藏]&&ok', 'password=[已隐藏]'],
    ['password=[redacted]&&ok', 'password=[redacted]&&ok', 'password=[已隐藏]'],
    ['password=[已隐藏]|ok', 'password=[已隐藏]|ok', 'password=[已隐藏]'],
    ['password=[已隐藏]; status="ok"', 'password=[已隐藏]; status="ok"', 'password=[已隐藏]'],
    [pwdEq + 'COMMAND_VALUE_CANARY && printf " foo"', 'password=[已隐藏] && printf " foo"'],
    ['password=[redacted] && printf " foo"', 'password=[redacted] && printf " foo"', 'password=[已隐藏]'],
    ['password=[已隐藏] && printf "foo", "bar"', 'password=[已隐藏] && printf "foo", "bar"', 'password=[已隐藏]'],
    [pwdEq + 'COMMAND_VALUE_CANARY|ok', 'password=[已隐藏]|ok'],
    [pwdEq + 'COMMAND_VALUE_CANARY\n"status details"', 'password=[已隐藏]\n"status details"'],
    ['password=\\t retryLater', 'password=[已隐藏] retryLater'],
  ]

  // Direct renderer check: every case is rendered in its own independent timeline event and asserted individually.
  const allDirect = [...redactCases, ...safeCases]
  const rows = allDirect.map(([raw], idx) => ({ seq: idx + 1, runId: 'r', type: 'activity', message: raw }))
  const copies = []
  const w = await workbench(() => ({ items: rows, totalCount: rows.length, hasMore: false }), undefined, txt => copies.push(txt))
  w.click('时间线')
  const summaries = w.body().all('ao-tl__summary').map(el => el.textContent)
  for (const button of w.body().all('ao-tl-copy')) await button.handlers.click()
  assert.equal(summaries.length, allDirect.length)
  assert.equal(copies.length, allDirect.length)
  assert.doesNotMatch(w.body().textContent, canaryRe)
  const expectedNewestFirst = allDirect.map(([, expected]) => expected).reverse()
  for (let i = 0; i < expectedNewestFirst.length; i++) {
    assert.doesNotMatch(summaries[i], canaryRe)
    assert.doesNotMatch(copies[i], canaryRe)
    assert.equal(summaries[i], expectedNewestFirst[i], 'summary[' + i + ']')
    assert.equal(copies[i], expectedNewestFirst[i], 'copy[' + i + ']')
  }
  w.view.destroy()

  // Four Store reads and the production IPC projection must all render and copy the same text.
  const root = mkdtempSync(join(tmpdir(), 'ao-m23-wb-r2-'))
  git(root, ['init', '-q', '-b', 'main'])
  const store = new Store(root)
  try {
    store.db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES(?,?,?,?,?,?,?,?)')
      .run('A', 'A', 'p', 'a', 'p', '[]', 'running', '2026-12-26T00:00:00.000Z')
    for (const [raw] of allDirect) store.event('activity', raw, 'A', 'r', { code: raw })
    const { highWaterSeq } = store.eventBounds()
    const limit = allDirect.length
    const page = store.eventPage({ taskId: 'A', limit })
    const reads = [store.events(0, 'A', limit), store.eventTail(highWaterSeq, limit),
      store.eventsInRange(0, highWaterSeq, limit)]
    const paths = [
      ...reads.map(items => selectEventPage(items, { limit }).items),
      page.items,
      viewCommand('snapshot.taskDetail', { events: page }).events.items,
    ]
    const normalizedRead = allDirect.map(([, displayed, afterWrite = displayed]) =>
      afterWrite.replaceAll('[redacted]', '[已隐藏]')).reverse()
    for (const items of reads) {
      assert.doesNotMatch(JSON.stringify(items), canaryRe)
      assert.deepEqual(items.map(event => event.message).reverse(), normalizedRead)
    }
    for (const items of paths) {
      assert.equal(items.length, limit)
      assert.doesNotMatch(JSON.stringify(items), canaryRe)
      const storeCopies = []
      const view = await workbench(() => ({ items, totalCount: items.length, hasMore: false }), undefined, txt => storeCopies.push(txt))
      view.click('时间线')
      assert.doesNotMatch(view.body().textContent, canaryRe)
      assert.deepEqual(view.body().all('ao-tl__summary').map(el => el.textContent), normalizedRead)
      for (const btn of view.body().all('ao-tl-copy')) await btn.handlers.click()
      assert.deepEqual(storeCopies, normalizedRead)
      view.view.destroy()
    }
  } finally {
    store.db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})


test('M23 R9 工作台快速重组并复制 4 条含 19000 字符 Base64 后文的分页事件', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ao-m23-wb-r9-'))
  git(root, ['init', '-q', '-b', 'main'])
  const store = new Store(root)
  let view
  try {
    const expected = []
    for (let i = 0; i < 4; i++) {
      const suffix = ' && printf " foo" ' + Buffer.alloc(14250, 65 + i).toString('base64') + ',操作成功。'
      store.event('activity', 'password="R9_PERF_CANARY"' + suffix, null, null)
      expected.push('password=[已隐藏]' + suffix)
    }
    const events = store.eventPage({ limit: 4 })
    const page = viewCommand('snapshot.taskDetail', JSON.parse(JSON.stringify({ events }))).events
    assert.equal(page.items.length, expected.length)
    for (const [i, row] of page.items.entries()) {
      assert.ok(row.messageParts?.join('') === expected[i], `IPC row ${i + 1} lost its suffix`)
    }
    assert.ok(page.items.every(row => row.messageParts.length > 1 && row.message !== row.messageParts.join('')))
    expected.reverse()
    const copies = []
    view = await workbench(() => page, undefined, text => copies.push(text))
    const started = performance.now()
    view.click('时间线')
    const elapsed = performance.now() - started
    t.diagnostic(`4 rows: ${elapsed.toFixed(2)} ms`)
    const summaries = view.body().all('ao-tl__summary')
    assert.equal(summaries.length, expected.length)
    for (const [i, summary] of summaries.entries()) {
      assert.ok(summary.textContent === expected[i], `timeline row ${i + 1} lost its suffix`)
    }
    for (const button of view.body().all('ao-tl-copy')) await button.handlers.click()
    assert.equal(copies.length, expected.length)
    for (const [i, copy] of copies.entries()) {
      assert.ok(copy === expected[i], `copy for row ${i + 1} lost its suffix`)
    }
    assert.ok(elapsed < 200, `timeline render took ${elapsed.toFixed(2)} ms`)
  } finally {
    view?.view.destroy()
    store.db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('M20-07 / M23 P1-04 真实 Chrome：显示与复制保留合法后缀，遮盖残缺标记和数组', {skip:!process.env.AO_TEST_BROWSER,timeout:60000}, async t=>{
  const root = mkdtempSync(join(tmpdir(), 'ao-m23-wb-chrome-'))
  git(root, ['init', '-q', '-b', 'main'])
  const store = new Store(root)
  let ipcRows
  const wrap = payload => JSON.stringify({ payload })
  const projectedCases = [
    ['Set-Cookie:\nHost: example.com', 'Set-Cookie:\nHost: example.com'],
    ['password=[已隐藏] && IPC_TAIL_CANARY \\"', 'password=[已隐藏]'],
    ['password=[已隐藏] IPC_TAIL_CANARY \\" && IPC_TAIL_CANARY \\"', 'password=[已隐藏]'],
    ['password=[已隐藏]`IPC_TAIL_CANARY\\"', 'password=[已隐藏]'],
    ['password=[已隐藏] IPC_TAIL_CANARY\\" && echo \\"', 'password=[已隐藏]'],
    ['password=[已隐藏] IPC_TAIL_CANARY\\" && printf \\"', 'password=[已隐藏]'],
    ['password=IPC_TAIL_CANARY && grep \\"', 'password=[已隐藏]'],
    ['password="IPC_TAIL_CANARY"} && echo \\"', 'password=[已隐藏]'],
    ['password="IPC_TAIL_CANARY"。操作成功 && echo \\"', 'password=[已隐藏]'],
    ['password=IPC_TAIL_CANARY && printf " foo"', 'password=[已隐藏] && printf " foo"'],
    ['password=IPC_TAIL_CANARY && printf "foo", "bar"', 'password=[已隐藏] && printf "foo", "bar"'],
    ['password=IPC_TAIL_CANARY && echo "ok"', 'password=[已隐藏] && echo "ok"'],
    [String.raw`password=[[已隐藏]] IPC_TAIL_CANARY\" && printf " foo"`, 'password=[已隐藏] && printf " foo"'],
    [wrap(JSON.stringify({ password: 'IPC_TAIL_CANARY with spaces', ok: true })),
      wrap('{"password":[已隐藏],"ok":true}')],
    [wrap(wrap(JSON.stringify({ Authorization: 'Basic IPC_TAIL_CANARY', Cookie: 'a=1; b=IPC_TAIL_CANARY', ok: true }))),
      wrap(wrap('{"Authorization":[已隐藏],"Cookie":[已隐藏],"ok":true}'))],
    [String.raw`password=alpha\ IPC_TAIL_CANARY,操作成功。`, 'password=[已隐藏],操作成功。'],
    [String.raw`\"password\":\"alpha IPC_TAIL_CANARY`, String.raw`\"password\":[已隐藏]`],
  ]
  const alias='pass'+'wd'
  for(const value of ['IPC_FIRST_CANARY\\ IPC_TAIL_CANARY','"IPC_FIRST_CANARY\nIPC_TAIL_CANARY"']) {
    projectedCases.push([alias+'='+value+' keep',alias+'=[已隐藏] keep'])
  }
  // These are the literal stored rows produced by the 6a16a135 redactor.
  const legacyRows = [
    String.raw`password=[[已隐藏]] IPC_TAIL_CANARY\"`,
    String.raw`password=[[已隐藏]] IPC_TAIL_CANARY \"`,
    String.raw`password=[[已隐藏]] IPC_TAIL_CANARY\" && IPC_TAIL_CANARY \"`,
    String.raw`password=[[已隐藏]] IPC_TAIL_CANARY\" || IPC_TAIL_CANARY \"`,
  ]
  try {
    for (const [raw] of projectedCases) store.event('activity', raw, null, null)
    const insert = store.db.prepare('INSERT INTO events(at,type,message,data) VALUES(?,?,?,?)')
    for (const raw of legacyRows) {
      store.event('activity', raw, null, null, { code: raw })
      insert.run('2026-12-26T00:00:00.000Z', 'activity', raw, JSON.stringify({ code: raw }))
      projectedCases.push([raw, 'password=[已隐藏]'], [raw, 'password=[已隐藏]'])
    }
    for (const operator of ['&&', '||']) {
      const legacy = `password=[已隐藏] ${operator} IPC_TAIL_CANARY ${'x'.repeat(20000)}"`
      const raw = legacy.slice(0, 20000)
      const code = legacy.slice(0, 18000)
      insert.run('2026-12-26T00:00:00.000Z', 'activity', raw, JSON.stringify({ code }))
      store.event('activity', raw, null, null, { code })
      projectedCases.push([raw, 'password=[已隐藏]'], [raw, 'password=[已隐藏]'])
    }
    const events = store.eventPage({ limit: projectedCases.length })
    ipcRows = viewCommand('snapshot.taskDetail', JSON.parse(JSON.stringify({ events }))).events.items
    assert.doesNotMatch(JSON.stringify(ipcRows), /IPC_TAIL_CANARY|\[\[已隐藏\]\]/)
    const balanced = 'password=[已隐藏] && printf " foo"'
    const transported = ipcRows.find(row => row.messageParts?.join('') === balanced)
    assert.ok(transported)
    assert.notEqual(transported.message, balanced)
  } finally {
    store.db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  const evaluatePage=async({ipcRows, projectedText})=>{
    const {textValue}=await import('/views/task-detail-drawer.js')
    const {createWorkbenchView}=await import('/views/workbench-view.js')
    const key='pass'+'word=', h='[已隐藏]', tick=String.fromCharCode(96), dummy='synthetic'+'Tail'
    const good=['&&ok','|ok','.',':',tick+'code'+tick].map(suffix=>key+h+suffix)
    const bad=[key+h+dummy,key+'[redacted]'+dummy,key+'abc'+String.fromCharCode(39)+dummy,key+'abc"'+dummy]
    const nested=payload=>JSON.stringify({payload:JSON.stringify({payload})})
    const cases=[
      [key+h+' '+dummy+'" && printf "ok"',key+h+' && printf "ok"'],
      ['"password":"'+h+'" | '+dummy+'"','"password":'+h],
      [nested('{"Set-Cookie":'+JSON.stringify(['first]','second='+dummy])+',"ok":true}'),
        nested('{"Set-Cookie":'+h+',"ok":true}')],
      [key+h+' && '+dummy+'\\"',key+h],
      [key+h+tick+dummy+'\\"',key+h],
      [key+h+'。'+dummy+'\\"',key+h],
    ]
    for(const suffix of [' && echo \\"',' && printf \\"',' || grep \\"']) {
      const clean=key+h+suffix
      cases.push([key+h+' '+dummy+'\\"'+suffix,key+h],[clean,key+h])
    }
    cases.push([key+'[[已隐藏]] '+dummy+'\\" || '+dummy+' \\"',key+h],
      [key+'[[已隐藏]] '+dummy+'\\" && printf " foo"',key+h+' && printf " foo"'])
    for(const [whitespace,wrap] of [
      ['\n:\n',payload=>JSON.stringify({payload})],
      ['\t:\t',nested],
    ]) {
      const prefix='{"response":{"headers":{"Set-Cookie"'+whitespace
      const suffix=',"ok":true}}}'
      cases.push([wrap(prefix+'[\n "a=1",\n "b='+dummy+'"\n]'+suffix),wrap(prefix+h+suffix)])
    }
    const note='{"note":'+JSON.stringify('Coo'+'kie: x').slice(0,-1)
    const sameLine=note+'",'+JSON.stringify('Set-'+'Cookie')+': [\n'+
      JSON.stringify(dummy)+',\n'+JSON.stringify(dummy)+'\n],\n"ok":true}'
    const masked=note.slice(0,-1)+h+'"\n,\n"ok":true}'
    cases.push([sameLine,masked],[JSON.stringify({payload:sameLine}),'{"payload":"{\\"note\\":\\"'+
      'Coo'+'kie: '+h])
    for(const newline of ['\n','\r\n']) {
      const suffix=', "safe": true}'
      const split=[note+'", '+JSON.stringify('Set-'+'Cookie'),':','[',
        JSON.stringify('sid='+dummy)+',',JSON.stringify('session='+dummy),']'+suffix].join(newline)
      cases.push([split,note.slice(0,-1)+h+'"'+newline+suffix])
    }
    const passwd='pass'+'wd'
    for(const value of [dummy+'\\ '+dummy,'"'+dummy+'\n'+dummy+'"']) {
      cases.push([passwd+'='+value+' keep',passwd+'='+h+' keep'])
      cases.push(['--'+passwd+' '+value+' keep','--'+passwd+' '+h+' keep'])
    }
    const expected=[...good,...bad.map(()=>key+h),...cases.map(([,safe])=>safe),...projectedText,key+h].reverse()
    const task={id:'T',title:'fixture',status:'running',revision:1}, run={id:'R',taskId:'T',status:'running'}
    const copies=[]
    const messages=[...[...good,...bad].map(message=>textValue(message)),...cases.map(([raw])=>raw)]
    const items=messages.map((message,idx)=>({seq:idx+1,type:'activity',runId:'R',message}))
    ipcRows.forEach((row, idx)=>items.push({...row,seq:messages.length+idx+1,runId:'R'}))
    items.push({seq:items.length+1,type:'activity',runId:'R',message:key+h,
      messageParts:[key+h,' '+dummy+'\\" && '+dummy+' \\"']})
    const view=createWorkbenchView({container:document.querySelector('#stage'),onCopyText:value=>copies.push(value),
      call:async method=>method==='watchdog.state'?{entries:[]}:{task,runs:[run],events:{items,totalCount:items.length}}})
    await view.refresh({tasks:[task],runs:[run],highWaterSeq:items.length})
    document.querySelector('[data-timeline-focus="tab:timeline"]').click()
    const text=[...document.querySelectorAll('.ao-tl__summary')].map(el=>el.textContent)
    for(const button of document.querySelectorAll('.ao-tl-copy')) button.click()
    view.destroy()
    const mismatches=expected.flatMap((safe,index)=>text[index]===safe?[]:
      [{index,expected:safe.slice(0,160),visible:text[index]?.slice(0,160)}])
    return {visible:text.length,copied:copies.length,mismatches,
      shared:JSON.stringify(copies)===JSON.stringify(text)}
  }
  await checkWorkbenchInChrome(t,evaluatePage,['light','dark'],result=>
    assert.deepEqual(result,{visible:65,copied:65,mismatches:[],shared:true}),
    {ipcRows,projectedText:projectedCases.map(([,safe])=>safe)})
})

test('M22-02 队列头 + 手动建单幽灵降级与 0 任务空态（4 步图、6 行复制反馈、可关闭 3 步卡）', async () => {
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const container = doc.createElement('div')
  let created = 0
  const copied = []
  let failCopy = false
  let scheduledFn = null
  const scheduler = {
    setTimeout(fn) { scheduledFn = fn; return 1 },
    clearTimeout() { scheduledFn = null },
  }
  const view = createWorkbenchView({
    container,
    call: async () => ({ entries: [] }),
    onCreateTask: () => { created++ },
    onCopyText: async text => {
      if (failCopy) throw Error('clipboard blocked')
      copied.push(text)
    },
    scheduler,
  })
  const projectA = { path: 'C:\\proj\\alpha', appDir: 'C:\\baton' }
  const projectB = { path: 'C:\\proj\\beta', appDir: 'C:\\baton' }
  await view.refresh({ epoch: 'e1', highWaterSeq: 0, project: projectA, tasks: [], runs: [] })

  // Queue header button downgraded to ghost "+ 手动建单" and still triggers onCreateTask.
  const manualBtn = container.all('*').find(el => typeof el.className === 'string' && el.className.includes('ao-wb-manual-create'))
  assert.ok(manualBtn)
  assert.equal(manualBtn.textContent, '+ 手动建单')
  assert.ok(manualBtn.className.includes('ao-btn--ghost'))
  assert.equal(manualBtn.className.includes('ao-btn--primary'), false)
  manualBtn.handlers.click()
  assert.equal(created, 1)

  // Left queue 0-task empty hint.
  const queueEmpty = container.all('*').find(el => typeof el.className === 'string' && el.className.includes('ao-empty--queue'))
  assert.ok(queueEmpty)
  assert.match(queueEmpty.textContent, /暂无任务/)
  assert.match(queueEmpty.textContent, /把启动指令发给 AI 后任务会自动出现在这里/)

  // Right empty stage: 4 static steps + primary copy button + 3-step card.
  const steps = container.all('ao-empty-flow__step')
  assert.equal(steps.length, 4)
  assert.deepEqual(
    steps.map(s => s.all('ao-empty-flow__title')[0].textContent),
    ['你在 AI 窗口聊需求', '分身隔离写代码', '自动质检纠错', '安全合入本地项目']
  )
  const guideSteps = () => container.all('ao-empty-step')
  assert.equal(guideSteps().length, 3)
  assert.equal(guideSteps()[0].dataset.stepState, 'done')
  assert.equal(guideSteps()[1].dataset.stepState, 'active')
  assert.equal(guideSteps()[2].dataset.stepState, 'pending')

  // Clipboard failure shows readonly fallback textarea and does NOT mark step 2 done.
  failCopy = true
  const copyBtn = () => container.all('*').find(el => typeof el.className === 'string' && el.className.includes('ao-empty-copy-btn'))
  await copyBtn().handlers.click()
  assert.equal(guideSteps()[1].dataset.stepState, 'active')
  const fallbackArea = container.all('*').find(el => typeof el.className === 'string' && el.className.includes('ao-empty-fallback__text'))
  assert.ok(fallbackArea && fallbackArea.readOnly === true && fallbackArea.value.split('\n').length === 6)

  // Clipboard success copies 6-line dual-path command, shows "✓ 已复制 6 行", updates step 2 to done, and resets after 1.5s.
  failCopy = false
  await copyBtn().handlers.click()
  assert.equal(copied.length, 1)
  assert.equal(copied[0].split('\n').length, 6)
  assert.ok(copied[0].includes('C:\\proj\\alpha') && copied[0].includes('C:\\baton'))
  assert.equal(container.all('ao-empty-copy-btn__label')[0].textContent, '✓ 已复制 6 行')
  assert.equal(guideSteps()[1].dataset.stepState, 'done')
  assert.ok(scheduledFn)
  scheduledFn()
  assert.equal(container.all('ao-empty-copy-btn__label')[0].textContent, '复制主控启动指令')
  assert.equal(guideSteps()[1].dataset.stepState, 'done')

  // Closing 3-step card persists per project path.
  const closeBtn = container.all('*').find(el => typeof el.className === 'string' && el.className.includes('ao-empty-guide-card__close'))
  closeBtn.handlers.click()
  assert.equal(container.all('ao-empty-guide-card').length, 0)

  // Switching to project B shows the card again; returning to project A keeps it closed.
  await view.refresh({ epoch: 'e2', highWaterSeq: 0, project: projectB, tasks: [], runs: [] })
  assert.equal(container.all('ao-empty-guide-card').length, 1)
  assert.equal(guideSteps()[1].dataset.stepState, 'active')
  await view.refresh({ epoch: 'e1', highWaterSeq: 0, project: projectA, tasks: [], runs: [] })
  assert.equal(container.all('ao-empty-guide-card').length, 0)
  view.destroy()
})

test('M22-02 真实 Chrome：1024×640 浅/深色 0 任务空态 4 步图 2×2 无溢出、复制反馈与关闭 3 步卡', { skip: !process.env.AO_TEST_BROWSER, timeout: 60000 }, async t => {
  const evaluatePage = async () => {
    const { createWorkbenchView } = await import('/views/workbench-view.js')
    const copied = []
    const view = createWorkbenchView({
      container: document.querySelector('#stage'),
      call: async () => ({ entries: [] }),
      onCopyText: async text => { copied.push(text) },
    })
    await view.refresh({
      epoch: 'm22-02',
      highWaterSeq: 0,
      project: { path: 'C:\\demo\\repo', appDir: 'C:\\demo\\baton' },
      tasks: [],
      runs: [],
    })
    const empty = document.querySelector('.ao-empty--workbench')
    const flow = document.querySelector('.ao-empty-flow')
    const manual = document.querySelector('.ao-wb-manual-create')
    const cols = getComputedStyle(flow).gridTemplateColumns.trim().split(/\s+/).length
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const emptyOverflow = empty.scrollWidth - empty.clientWidth
    document.querySelector('.ao-empty-copy-btn').click()
    await new Promise(r => setTimeout(r, 30))
    const labelAfterCopy = document.querySelector('.ao-empty-copy-btn__label')?.textContent
    const step2State = document.querySelectorAll('.ao-empty-step')[1]?.dataset.stepState
    document.querySelector('.ao-empty-guide-card__close').click()
    const cardAfterClose = document.querySelectorAll('.ao-empty-guide-card').length
    view.destroy()
    return {
      cols,
      steps: flow.querySelectorAll('.ao-empty-flow__step').length,
      docOverflow,
      emptyOverflow,
      manualText: manual?.textContent?.trim(),
      manualGhost: manual?.classList.contains('ao-btn--ghost') && !manual?.classList.contains('ao-btn--primary'),
      copiedLines: copied[0]?.split('\n').length ?? 0,
      labelAfterCopy,
      step2State,
      cardAfterClose,
    }
  }
  await checkWorkbenchInChrome(t, evaluatePage, ['light', 'dark'], result => {
    assert.equal(result.cols, 2, 'must switch to 2x2 grid when inspector < 760px')
    assert.equal(result.steps, 4)
    assert.ok(result.docOverflow <= 1 && result.emptyOverflow <= 1, JSON.stringify(result))
    assert.equal(result.manualText, '+ 手动建单')
    assert.equal(result.manualGhost, true)
    assert.equal(result.copiedLines, 6)
    assert.equal(result.labelAfterCopy, '✓ 已复制 6 行')
    assert.equal(result.step2State, 'done')
    assert.equal(result.cardAfterClose, 0)
  })
})

function setupM2203({ tasks, runs = [], pendingRequests = [], eventsByTask = {}, onOpenInbox } = {}) {
  const doc = { createElement: name => new Element(doc, name), addEventListener() {}, removeEventListener() {} }
  const container = doc.createElement('div')
  const detailCalls = []
  let state = { epoch: 'm22-03', highWaterSeq: 1, tasks, runs, pendingRequests }
  const view = createWorkbenchView({
    container,
    onOpenInbox,
    call: async (method, args) => {
      if (method === 'watchdog.state') return { entries: [] }
      assert.equal(method, 'snapshot.taskDetail')
      detailCalls.push(args.id)
      const task = state.tasks.find(t => t.id === args.id)
      const taskRuns = state.runs.filter(r => r.taskId === args.id)
      const evs = eventsByTask[args.id] ?? []
      return { task, runs: taskRuns, events: { items: evs, totalCount: evs.length, hasMore: false } }
    },
  })
  const refresh = async (patch = {}) => {
    state = { ...state, ...patch, highWaterSeq: (patch.highWaterSeq ?? state.highWaterSeq) }
    await view.refresh(state)
    await settle()
  }
  const search = value => {
    const input = container.all('ao-search__input')[0]
    input.value = value
    input.handlers.input()
  }
  const clickButton = predicate => {
    const btn = container.all('*').find(el => el.tagName === 'button' && predicate(el))
    assert.ok(btn, 'expected button not found')
    btn.handlers.click()
    return btn
  }
  const groupTasks = label => {
    const list = container.all('ao-tasklist')[0]
    const out = []
    let active = false
    for (const child of list.children) {
      if (child.className === 'ao-group-head') {
        active = child.textContent.includes(label)
        continue
      }
      if (!active) continue
      if (child.className === 'ao-task-group') {
        out.push(child.dataset.parentId)
      } else if (typeof child.className === 'string' && child.className.includes('ao-task')) {
        out.push(child.dataset.taskId)
      }
    }
    return out
  }
  return { container, view, refresh, search, clickButton, groupTasks, detailCalls }
}

test('M22-03(1) 正常父单 + kind=role 审查/集成子单聚合为步骤微条，详情步骤切换器无缝切换且 selectTask(childId) 兼容', async () => {
  const startedAt = new Date(Date.now() - 192_000).toISOString()
  const w = setupM2203({
    tasks: [
      { id: 'T-sup', title: '内部主控', kind: 'supervisor', status: 'running' },
      { id: 'T-main', title: '实现聚合工作台', kind: 'worker', status: 'review', latestRunId: 'r-main' },
      { id: 'T-rev', title: '代码审查子单', kind: 'role', roleId: 'review', sourceTaskId: 'T-main', status: 'done', latestRunId: 'r-rev' },
      { id: 'T-git', title: 'Git 集成子单', kind: 'role', roleId: 'git', sourceTaskId: 'T-main', status: 'running', latestRunId: 'r-git' },
    ],
    runs: [
      { id: 'r-main', taskId: 'T-main', status: 'succeeded' },
      { id: 'r-rev', taskId: 'T-rev', status: 'succeeded' },
      { id: 'r-git', taskId: 'T-git', status: 'running', live: true, startedAt },
    ],
  })
  await w.refresh()

  // Supervisor hidden; only 1 aggregated parent card shown.
  assert.equal(w.container.all('ao-task-group').length, 1)
  assert.equal(w.container.all('ao-tasklist')[0].all('*').some(el => el.dataset?.taskId === 'T-sup'), false)

  // Compact step bar: ✓开发 › ✓审查 › 合入 <duration> (no green check on running git step).
  const steps = w.container.all('ao-step-item')
  assert.deepEqual(steps.map(s => [s.dataset.stepKey, s.dataset.stepState]), [
    ['dev', 'done'],
    ['review', 'done'],
    ['git', 'active'],
  ])
  assert.ok(steps[0].textContent.includes('✓') && steps[0].textContent.includes('开发'))
  assert.ok(steps[1].textContent.includes('✓') && steps[1].textContent.includes('审查'))
  assert.equal(steps[2].textContent.includes('✓'), false)
  assert.match(steps[2].textContent, /合入.*\dm/)

  // Child expand toggle starts collapsed, expands 2 indented child rows, then collapses.
  const toggle = () => w.container.all('ao-task-children-toggle')[0]
  assert.match(toggle().textContent, /└ 2 个角色子单/)
  assert.equal(w.container.all('ao-task-children').length, 0)
  toggle().handlers.click()
  assert.equal(w.container.all('ao-task-children').length, 1)
  assert.deepEqual(
    w.container.all('ao-task-children')[0].all('*').filter(el => el.dataset?.taskId).map(el => el.dataset.taskId),
    ['T-rev', 'T-git']
  )
  toggle().handlers.click()
  assert.equal(w.container.all('ao-task-children').length, 0)

  // Inspector step switcher switches between parent and role children seamlessly.
  const switcherBtns = () => w.container.all('ao-step-switcher__btn')
  assert.equal(switcherBtns().length, 3)
  assert.equal(switcherBtns()[0].attributes['aria-current'], 'page')
  assert.match(switcherBtns()[1].textContent, /代码审查.*通过/)
  assert.match(switcherBtns()[2].textContent, /Git 集成.*进行中/)
  switcherBtns()[1].handlers.click()
  await settle()
  assert.equal(switcherBtns()[1].attributes['aria-current'], 'page')
  assert.equal(w.detailCalls.at(-1), 'T-rev')

  // External selectTask(childId) auto-expands parent group and selects child detail.
  toggle().handlers.click()
  assert.equal(w.container.all('ao-task-children').length, 0)
  w.view.selectTask('T-git')
  await settle()
  assert.equal(w.container.all('ao-task-children').length, 1)
  assert.equal(switcherBtns()[2].attributes['aria-current'], 'page')
  assert.equal(w.detailCalls.at(-1), 'T-git')
  w.view.destroy()
})

test('M22-03(2) 审批冒泡：角色子单有待审批或 waiting_user 时，父卡 100% 冒泡至需你处理且不漏批', async () => {
  const openedInbox = []
  const w = setupM2203({
    onOpenInbox: id => openedInbox.push(id),
    tasks: [
      { id: 'T-p1', title: '开发已完但审查待审批', kind: 'worker', status: 'done', latestRunId: 'r-p1' },
      { id: 'T-c1', title: '审查审批子单', kind: 'review', sourceTaskId: 'T-p1', status: 'running', latestRunId: 'r-c1' },
      { id: 'T-p2', title: '开发已完但角色 waiting_user', kind: 'worker', status: 'done', latestRunId: 'r-p2' },
      { id: 'T-c2', title: '角色提问子单', kind: 'role', roleId: 'review', parentId: 'T-p2', status: 'waiting_user' },
    ],
    runs: [
      { id: 'r-p1', taskId: 'T-p1', status: 'succeeded' },
      { id: 'r-c1', taskId: 'T-c1', status: 'running', live: true },
      { id: 'r-p2', taskId: 'T-p2', status: 'succeeded' },
    ],
    pendingRequests: [
      { requestId: 'req-1', runId: 'r-c1', taskId: 'T-c1', kind: 'approval', question: '允许执行只读检查？' },
    ],
  })
  await w.refresh()

  // Both done parents MUST bubble up into 「需你处理」.
  assert.deepEqual(w.groupTasks('需你处理'), ['T-p1', 'T-p2'])
  assert.deepEqual(w.groupTasks('已完成与历史'), [])

  // Red dot + bubble alert + warning step shown on both cards.
  assert.equal(w.container.all('ao-task__attention').length, 2)
  assert.equal(w.container.all('ao-task__bubble-alert').length, 2)
  assert.match(w.container.all('ao-task__bubble-alert')[0].textContent, /代码审查 · 待审批/)

  // Metrics approval count is deduplicated (1 pendingRequest, not doubled).
  const approvalMetric = w.container.all('ao-metric').find(el => el.textContent.includes('待审批'))
  assert.equal(approvalMetric.all('ao-metric__value')[0].textContent, '1')

  // Clicking approval filter includes both bubbled parent cards.
  w.clickButton(el => el.className === 'ao-chip-btn' && el.textContent.startsWith('待审批'))
  assert.deepEqual(w.groupTasks('需你处理'), ['T-p1', 'T-p2'])

  // Parent overview alert routes directly to child inbox.
  w.clickButton(el => el.textContent === '在审批收件箱中处理')
  assert.deepEqual(openedInbox, ['T-c1'])
  w.view.destroy()
})

test('M22-03(3) 失败/阻塞冒泡：角色子单失败/阻塞时父卡冒泡且步骤条告警，严禁推断绿勾', async () => {
  const w = setupM2203({
    tasks: [
      { id: 'T-fail-p', title: '审查失败父单', kind: 'worker', status: 'review', latestRunId: 'r-fp' },
      { id: 'T-fail-c', title: '审查失败子单', kind: 'role', roleId: 'review', sourceTaskId: 'T-fail-p', status: 'failed', latestRunId: 'r-fc' },
      { id: 'T-blk-p', title: '集成受阻父单', kind: 'worker', status: 'done', latestRunId: 'r-bp' },
      { id: 'T-blk-c', title: 'Git 额度受限子单', kind: 'git', parentId: 'T-blk-p', status: 'blocked', latestRunId: 'r-bc' },
      { id: 'T-unv-p', title: '未核验父单', kind: 'worker', status: 'review' },
      { id: 'T-unv-c', title: '未完成审查子单', kind: 'review', sourceTaskId: 'T-unv-p', status: 'review' },
    ],
    runs: [
      { id: 'r-fp', taskId: 'T-fail-p', status: 'succeeded' },
      { id: 'r-fc', taskId: 'T-fail-c', status: 'failed', error: '单测未通过' },
      { id: 'r-bp', taskId: 'T-blk-p', status: 'succeeded' },
      { id: 'r-bc', taskId: 'T-blk-c', status: 'quota_blocked', error: '额度窗口已耗尽' },
    ],
  })
  await w.refresh()

  // Failed and quota-blocked parents bubble to 「需你处理」.
  const needIds = w.groupTasks('需你处理')
  assert.ok(needIds.includes('T-fail-p') && needIds.includes('T-blk-p'))

  const groupByParent = id => w.container.all('ao-task-group').find(g => g.dataset.parentId === id)
  const failSteps = groupByParent('T-fail-p').all('ao-step-item')
  assert.deepEqual(failSteps.map(s => s.dataset.stepState), ['done', 'danger', 'pending'])
  assert.match(failSteps[1].textContent, /⚠.*审查.*失败/)
  assert.equal(failSteps[1].textContent.includes('✓'), false)
  assert.equal(failSteps[2].textContent.includes('✓'), false)
  assert.equal(groupByParent('T-fail-p').all('ao-task__attention')[0].dataset.tone, 'danger')

  const blkSteps = groupByParent('T-blk-p').all('ao-step-item')
  assert.deepEqual(blkSteps.map(s => s.dataset.stepState), ['done', 'pending', 'danger'])
  assert.match(blkSteps[2].textContent, /⚠.*合入.*额度受限/)
  assert.equal(blkSteps[1].textContent.includes('✓'), false)

  // Strict no inferred green check: parent without succeeded run and child in review MUST NOT get ✓.
  const unvSteps = groupByParent('T-unv-p').all('ao-step-item')
  assert.deepEqual(unvSteps.map(s => s.dataset.stepState), ['pending', 'pending', 'pending'])
  for (const s of unvSteps) assert.equal(s.textContent.includes('✓'), false)
  w.view.destroy()
})

test('M22-03(4) 孤儿角色子单 100% 独立兜底不丢单', async () => {
  const w = setupM2203({
    tasks: [
      { id: 'T-sup', title: '隐藏主控', kind: 'supervisor', status: 'running' },
      { id: 'T-orphan-1', title: '父单已删的审查单', kind: 'role', roleId: 'review', sourceTaskId: 'T-missing', status: 'running' },
      { id: 'T-orphan-2', title: '无来源的审查单', kind: 'review', parentId: '', status: 'failed' },
      { id: 'T-orphan-3', title: '挂在隐藏主控下的集成单', kind: 'git', sourceTaskId: 'T-sup', status: 'queued' },
    ],
  })
  await w.refresh()

  const cards = w.container.all('ao-task')
  assert.deepEqual(cards.map(c => c.dataset.taskId).sort(), ['T-orphan-1', 'T-orphan-2', 'T-orphan-3'])
  assert.equal(w.container.all('ao-task-group').length, 0)
  w.view.destroy()
})

test('M22-03(5) 普通业务父子单绝不误折：worker/docs/无 kind 子单保持独立顶层展示', async () => {
  const w = setupM2203({
    tasks: [
      { id: 'T-epic', title: '主业务单', kind: 'worker', status: 'running' },
      { id: 'T-sub-w', title: '业务子任务 worker', kind: 'worker', parentId: 'T-epic', sourceTaskId: 'T-epic', status: 'queued' },
      { id: 'T-sub-d', title: '文档子任务 docs', kind: 'docs', sourceTaskId: 'T-epic', status: 'queued' },
      { id: 'T-sub-n', title: '未设 kind 业务子单', parentId: 'T-epic', status: 'queued' },
    ],
  })
  await w.refresh()

  const cards = w.container.all('ao-task')
  assert.deepEqual(cards.map(c => c.dataset.taskId).sort(), ['T-epic', 'T-sub-d', 'T-sub-n', 'T-sub-w'])
  assert.equal(w.container.all('ao-task-group').length, 0)
  assert.equal(w.container.all('ao-step-switcher').length, 0)
  w.view.destroy()
})

test('M22-03(6) 排障开关平铺展示与 ID/关键词搜索自动穿透展开定位', async () => {
  const w = setupM2203({
    tasks: [
      { id: 'T-sup-9', title: '受管主控任务', kind: 'supervisor', status: 'running' },
      { id: 'T-parent', title: '核心调度改造', kind: 'worker', status: 'review', latestRunId: 'r-p' },
      { id: 'T-rev-42', title: '安全审计角色子单', kind: 'role', roleId: 'review', sourceTaskId: 'T-parent', status: 'running' },
    ],
    runs: [{ id: 'r-p', taskId: 'T-parent', status: 'succeeded' }],
  })
  await w.refresh()

  // Default: 1 top-level card, collapsed.
  assert.equal(w.container.all('ao-task-group').length, 1)
  assert.equal(w.container.all('ao-task-children').length, 0)

  // Search folded child ID -> never 0 results, auto-expands parent and marks child search-hit.
  w.search('T-rev-42')
  assert.equal(w.container.all('ao-task-group').length, 1)
  assert.equal(w.container.all('ao-task-children').length, 1)
  const hitCard = w.container.all('ao-task-children')[0].all('*').find(el => el.dataset?.taskId === 'T-rev-42')
  assert.equal(hitCard.dataset.searchHit, 'true')

  // Search folded child keyword -> also penetrates and highlights.
  w.search('安全审计')
  assert.equal(w.container.all('ao-task-children').length, 1)
  assert.equal(w.container.all('ao-task-children')[0].all('*').find(el => el.dataset?.taskId === 'T-rev-42').dataset.searchHit, 'true')

  // Exact ID search penetrates hidden supervisor task.
  w.search('T-sup-9')
  assert.deepEqual(w.container.all('ao-task').map(c => c.dataset.taskId), ['T-sup-9'])

  // Clear search and enable troubleshooting toggle -> flat list + banner with close action.
  w.search('')
  w.clickButton(el => el.dataset?.toggle === 'internal-children')
  const banner = w.container.all('ao-queue-flat-banner')[0]
  assert.ok(banner)
  assert.equal(banner.textContent, '正在显示内部与角色子单 · 关闭')
  assert.deepEqual(w.container.all('ao-task').map(c => c.dataset.taskId).sort(), ['T-parent', 'T-rev-42', 'T-sup-9'])

  // Clicking "关闭" on banner returns to aggregated mode.
  w.clickButton(el => typeof el.className === 'string' && el.className.includes('ao-queue-flat-banner__close'))
  assert.equal(w.container.all('ao-queue-flat-banner').length, 0)
  assert.equal(w.container.all('ao-task-group').length, 1)
  w.view.destroy()
})

test('M22-03(7) 时间线思考块默认折叠：单行摘要、完整展开无截断、增量刷新保留展开态、切任务重置', async () => {
  const fullThought = '思考中：第一步检查前端聚合规则\n第二步核对所有不变量：' + '保留完整上下文与换行内容。'.repeat(25)
  const legacyThought = '思考中：历史长思考记录没有 phase 字段，用于验证向后兼容折叠。' + '追加推理片段。'.repeat(10)
  const shortThought = '思考中：短状态'
  let items = [
    { seq: 10, type: 'activity', runId: 'r', message: fullThought, data: { phase: 'agent_thought' } },
    { seq: 9, type: 'activity', runId: 'r', message: legacyThought },
    { seq: 8, type: 'activity', runId: 'r', message: shortThought },
  ]
  const w = await workbench(() => ({ items, totalCount: items.length, hasMore: false }))
  w.click('时间线')

  const folds = () => w.body().all('ao-thought-fold')
  assert.equal(folds().length, 2, 'only agent_thought and long 思考中： should fold')
  const [fold10, fold9] = folds()
  assert.equal(fold10.open, false)
  assert.equal(fold9.open, false)
  assert.match(fold10.firstChild.textContent, /思考过程 · 第一步检查前端聚合规则.*字.*展开/)
  assert.ok(fold10.all('ao-thought-fold__preview')[0].textContent.length <= 76)
  assert.equal(fold10.all('ao-thought-fold__body ao-tl__summary')[0].textContent, fullThought)
  assert.equal(fold9.all('ao-thought-fold__body ao-tl__summary')[0].textContent, legacyThought)
  // Short thinking text stays inline (not folded).
  assert.ok(w.body().textContent.includes(shortThought))

  // Expand seq 10 and verify cue updates + survives incremental refresh.
  fold10.open = true
  fold10.handlers.toggle()
  assert.equal(fold10.all('ao-thought-fold__cue')[0].textContent, '收起')
  items = [{ seq: 11, type: 'activity', runId: 'r', message: '新增普通进展事件' }, ...items]
  await w.refresh(2)
  const [after10, after9] = folds()
  assert.equal(after10.open, true, 'expanded thought fold must stay open across refresh')
  assert.equal(after9.open, false, 'collapsed thought fold must stay closed across refresh')

  // Switching task clears expandedThoughts state.
  w.view.selectTask('B')
  await settle()
  w.view.selectTask('A')
  await settle()
  assert.equal(folds()[0].open, false)
  w.view.destroy()
})

test('M22-03 真实 Chrome：1024×640 浅/深色聚合任务卡、步骤切换器、排障平铺与时间线思考块折叠', { skip: !process.env.AO_TEST_BROWSER, timeout: 60000 }, async t => {
  const evaluatePage = async () => {
    const { createWorkbenchView } = await import('/views/workbench-view.js')
    const fullThought = '思考中：首行分析聚合边界\n次行验证深浅色对比度：' + '完整思考内容不可截断。'.repeat(18)
    const tasks = [
      { id: 'T-sup', title: '受管主控', kind: 'supervisor', status: 'running' },
      { id: 'T-p', title: '聚合主单展示测试', kind: 'worker', status: 'review', latestRunId: 'r-p' },
      { id: 'T-rev', title: '代码审查子单', kind: 'role', roleId: 'review', sourceTaskId: 'T-p', status: 'failed', latestRunId: 'r-rev' },
      { id: 'T-git', title: 'Git 集成子单', kind: 'role', roleId: 'git', sourceTaskId: 'T-p', status: 'queued' },
    ]
    const runs = [
      { id: 'r-p', taskId: 'T-p', status: 'succeeded' },
      { id: 'r-rev', taskId: 'T-rev', status: 'failed', error: '单测未通过' },
    ]
    let events = [
      { seq: 2, type: 'activity', runId: 'r-p', message: fullThought, data: { phase: 'agent_thought' } },
      { seq: 1, type: 'activity', runId: 'r-p', message: '初始化完成' },
    ]
    const view = createWorkbenchView({
      container: document.querySelector('#stage'),
      onCopyText: async () => {},
      call: async (m, args) => {
        if (m === 'watchdog.state') return { entries: [] }
        const task = tasks.find(t => t.id === args.id)
        return { task, runs: runs.filter(r => r.taskId === args.id), events: { items: events, totalCount: events.length, hasMore: false } }
      },
    })
    await view.refresh({ epoch: 'm22-03-chrome', highWaterSeq: 2, tasks, runs })
    const frame = () => new Promise(r => setTimeout(r, 20))
    await frame()

    // Expand children in queue, then check timeline thought fold.
    document.querySelector('.ao-task-children-toggle').click()
    await frame()
    const expandedChildren = document.querySelectorAll('.ao-task--child').length
    const switcherCount = document.querySelectorAll('.ao-step-switcher__btn').length

    // Switch to timeline tab and check thought <details> default collapsed, then click open, then refresh.
    document.querySelector('[data-timeline-focus="tab:timeline"]').click()
    await frame()
    const fold = () => document.querySelector('.ao-thought-fold')
    const defaultClosed = fold().open === false
    fold().querySelector('summary').click()
    await frame()
    const openedByClick = fold().open === true
    const bodyFull = fold().querySelector('.ao-thought-fold__body').textContent === fullThought
    events = [{ seq: 3, type: 'activity', runId: 'r-p', message: '增量进展' }, ...events]
    await view.refresh({ epoch: 'm22-03-chrome', highWaterSeq: 3, tasks, runs })
    await frame()
    const keptOpenAfterRefresh = fold().open === true

    // Toggle flat mode to verify banner & readability.
    document.querySelector('[data-toggle="internal-children"]').click()
    await frame()
    const flatBannerText = document.querySelector('.ao-queue-flat-banner')?.textContent ?? ''

    // Check real composited WCAG AA contrast & zero horizontal overflow at 1024x640.
    const parseColor = c => {
      const m = c.match(/\d+(\.\d+)?/g)?.map(Number) ?? [0, 0, 0, 1]
      return [m[0], m[1], m[2], m.length >= 4 ? m[3] : 1]
    }
    const compositeBg = el => {
      const layers = []
      for (let p = el; p; p = p.parentElement) {
        const rgba = parseColor(getComputedStyle(p).backgroundColor)
        if (rgba[3] > 0) layers.push(rgba)
        if (rgba[3] >= 1) break
      }
      let out = [255, 255, 255]
      for (let i = layers.length - 1; i >= 0; i--) {
        const [r, g, b, a] = layers[i]
        out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)]
      }
      return out
    }
    const lum = rgb => {
      const v = rgb.slice(0, 3).map(n => { n = n / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4 })
      return v[0] * .2126 + v[1] * .7152 + v[2] * .0722
    }
    const els = [...document.querySelectorAll('.ao-step-item,.ao-task__bubble-alert,.ao-step-switcher__btn,.ao-queue-flat-banner,.ao-thought-fold__label,.ao-thought-fold__body,.ao-thought-fold__cue')].filter(e => e.getBoundingClientRect().width > 0)
    const ratios = els.map(el => {
      const a = lum(parseColor(getComputedStyle(el).color))
      const b = lum(compositeBg(el))
      return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
    })
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth
    view.destroy()
    return {
      expandedChildren,
      switcherCount,
      defaultClosed,
      openedByClick,
      bodyFull,
      keptOpenAfterRefresh,
      flatBannerText,
      minContrast: Math.min(...ratios),
      docOverflow,
    }
  }
  await checkWorkbenchInChrome(t, evaluatePage, ['light', 'dark'], result => {
    assert.equal(result.expandedChildren, 2)
    assert.equal(result.switcherCount, 3)
    assert.equal(result.defaultClosed, true)
    assert.equal(result.openedByClick, true)
    assert.equal(result.bodyFull, true)
    assert.equal(result.keptOpenAfterRefresh, true)
    assert.equal(result.flatBannerText, '正在显示内部与角色子单 · 关闭')
    assert.ok(result.minContrast >= 4.5, JSON.stringify(result))
    assert.ok(result.docOverflow <= 1, JSON.stringify(result))
  })
})

test('R3-P1-04 / R3-P1-05 工作台镜像扫描器与 Store 四路读取/IPC 投影完全对齐', async () => {
  const canaries = /ONE_CANARY|TWO_CANARY|THREE_CANARY|LEGACY_CANARY/
  const pemOpen = '-----BEGIN ' + 'PRIVATE KEY-----'
  const pemClose = '-----END ' + 'PRIVATE KEY-----'
  const cases = [
    ['passwd=`ONE_CANARY` keep', 'passwd=[已隐藏] keep'],
    ['password=`ONE_CANARY` keep', 'password=[已隐藏] keep'],
    ['token=`ONE_CANARY` keep', 'token=[已隐藏] keep'],
    ['--passwd `ONE_CANARY` keep', '--passwd [已隐藏] keep'],
    ['token=`ONE_CANARY\nTWO_CANARY` keep', 'token=[已隐藏] keep'],
    ['passwd=`ONE_CANARY keep', 'passwd=[已隐藏]'],
    ['passwd=`` keep', 'passwd=[已隐藏] keep'],
    ['`token=ONE_CANARY` keep', '`token=[已隐藏]` keep'],
    ['`passwd=ONE_CANARY` keep', '`passwd=[已隐藏]` keep'],
    ['``passwd=ONE_CANARY`` keep', '``passwd=[已隐藏]`` keep'],
    ['``passwd=ONE_CANARY` TWO_CANARY`` keep', '``passwd=[已隐藏]`` keep'],
    ['"`passwd=ONE_CANARY`" keep', '"`passwd=[已隐藏]`" keep'],
    ['`cmd "arg" passwd=ONE_CANARY` keep', '`cmd "arg" passwd=[已隐藏]` keep'],
    ['`passwd=ONE_CANARY` `token=TWO_CANARY` keep', '`passwd=[已隐藏]` `token=[已隐藏]` keep'],
    ['passwd=ONE_CANARY` TWO_CANARY keep', 'passwd=[已隐藏] keep'],
    ['--passwd ONE_CANARY` TWO_CANARY keep', '--passwd [已隐藏] keep'],
    ['passwd=A` B` C keep', 'passwd=[已隐藏] keep'],
    ['passwd=ONE_CANARY`` safe_arg keep', 'passwd=[已隐藏] safe_arg keep'],
    ['passwd=ONE_CANARY``` TWO_CANARY keep', 'passwd=[已隐藏] keep'],
    ['echo a`t --passwd ONE_CANARY` TWO_CANARY keep', 'echo a`t --passwd [已隐藏] keep'],
    ['echo a`n --passwd ONE_CANARY` TWO_CANARY keep', 'echo a`n --passwd [已隐藏] keep'],
    ['echo -` --passwd ONE_CANARY` TWO_CANARY keep', 'echo -` --passwd [已隐藏] keep'],
    ['Write-Output `# --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `# --passwd [已隐藏] keep'],
    ['Write-Output `a --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `a --passwd [已隐藏] keep'],
    ['Write-Output `$env:FOO --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `$env:FOO --passwd [已隐藏] keep'],
    ['Write-Output `nStarting --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `nStarting --passwd [已隐藏] keep'],
    ['Write-Output `e[32m --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `e[32m --passwd [已隐藏] keep'],
    ['Write-Output `foo --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `foo --passwd [已隐藏] keep'],
    ['Write-Output `nStarting\nmycli --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `nStarting\nmycli --passwd [已隐藏] keep'],
    ['Write-Output `#tag\nmycli --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `#tag\nmycli --passwd [已隐藏] keep'],
    ['Write-Output `$env:FOO\nmycli --passwd ONE_CANARY` TWO_CANARY keep', 'Write-Output `$env:FOO\nmycli --passwd [已隐藏] keep'],
    ['--passwd ONE_CANARY`\nTWO_CANARY keep', '--passwd [已隐藏] keep'],
    ['passwd=ONE_CANARY`\r\nTWO_CANARY keep', 'passwd=[已隐藏] keep'],
    ['--passwd ONE_CANARY``\nsafe_next', '--passwd [已隐藏]\nsafe_next'],
    ['`# comment\npasswd=ONE_CANARY` keep', '`# comment\npasswd=[已隐藏]` keep'],
    ['`$var\npasswd=ONE_CANARY` keep', '`$var\npasswd=[已隐藏]` keep'],
    ['`line1\npasswd=ONE_CANARY` keep', '`line1\npasswd=[已隐藏]` keep'],
    ['`line1\r\npasswd=ONE_CANARY` keep', '`line1\r\npasswd=[已隐藏]` keep'],
    ['mycli `passwd=ONE_CANARY`;TWO_CANARY', 'mycli `passwd=[已隐藏]'],
    ['mycli `passwd=ONE_CANARY`,TWO_CANARY', 'mycli `passwd=[已隐藏]'],
    ['mycli `passwd=ONE_CANARY`\nTWO_CANARY', 'mycli `passwd=[已隐藏]'],
    ['mycli -Param: `passwd=ONE_CANARY`\nTWO_CANARY', 'mycli -Param: `passwd=[已隐藏]'],
    ['mycli `passwd=ONE_CANARY`]TWO_CANARY', 'mycli `passwd=[已隐藏]'],
    ['`passwd=ONE_CANARY`;TWO_CANARY', '`passwd=[已隐藏]'],
    ['`passwd=ONE_CANARY`,TWO_CANARY', '`passwd=[已隐藏]'],
    ['`passwd=ONE_CANARY`]TWO_CANARY', '`passwd=[已隐藏]'],
    ['`passwd=ONE_CANARY`}TWO_CANARY', '`passwd=[已隐藏]'],
    ['`passwd=ONE_CANARY`]', '`passwd=[已隐藏]`]'],
    ['`passwd=ONE_CANARY`, keep', '`passwd=[已隐藏]`, keep'],
    ['`passwd=ONE_CANARY`; see below', '`passwd=[已隐藏]`; see below'],
    ['`passwd=ONE_CANARY`\n独立正文', '`passwd=[已隐藏]`\n独立正文'],
    ['Example: `passwd=ONE_CANARY`\n独立正文', 'Example: `passwd=[已隐藏]`\n独立正文'],
    ['示例：`passwd=ONE_CANARY`\n独立正文', '示例：`passwd=[已隐藏]`\n独立正文'],
    ['echo a` b passwd=ONE_CANARY` TWO_CANARY keep', 'echo a` b passwd=[已隐藏] keep'],
    ['echo "`t" passwd=ONE_CANARY` TWO_CANARY keep', 'echo "`t" passwd=[已隐藏] keep'],
    ['Write-Host "a`nb"; passwd=ONE_CANARY` TWO_CANARY keep', 'Write-Host "a`nb"; passwd=[已隐藏] keep'],
    ['{"cmd":"echo \\"`t\\" passwd=ONE_CANARY` TWO_CANARY keep"}', '{"cmd":"echo \\"`t\\" passwd=[已隐藏] keep"}'],
    ['{"cmd":"passwd=`ONE_CANARY` keep"}', '{"cmd":"passwd=[已隐藏] keep"}'],
    ['{"cmd":"passwd=`ONE_CANARY"}', '{"cmd":"passwd=[已隐藏]'],
    ['`unclosed\npasswd=ONE_CANARY` TWO_CANARY keep', '`unclosed\npasswd=[已隐藏]'],
    ['```powershell\npasswd=ONE_CANARY` TWO_CANARY keep\n```', '```powershell\npasswd=[已隐藏] keep\n```'],
    ['passwd=`ONE_CANARY` keep; passwd=TWO_CANARY` THREE_CANARY keep', 'passwd=[已隐藏] keep; passwd=[已隐藏] keep'],
    ['passwd=[[已隐藏]] keep', 'passwd=[已隐藏] keep'],
    ['passwd=[已隐藏] LEGACY_CANARY"', 'passwd=[已隐藏]'],
    ['Set-Cookie:\n  [\n    "sid=ONE_CANARY",\n    "session=TWO_CANARY"\n  ]\nsafe_after_array',
      'Set-Cookie:[已隐藏]\nsafe_after_array'],
    ['Cookie:\r\n  [\r\n    "sid=ONE_CANARY"\r\n  ]\r\nsafe_after_array',
      'Cookie:[已隐藏]\r\nsafe_after_array'],
    ['Set-Cookie:   \n  [\n    "sid=ONE_CANARY"\n  ] safe_after_array',
      'Set-Cookie:   [已隐藏]\n safe_after_array'],
    ['Set-Cookie:\r\n  [\r\n    "sid=ONE_CANARY]"\r\n  ] safe_after_array',
      'Set-Cookie:[已隐藏]\r\n safe_after_array'],
    ['Set-Cookie:\n  [\n    "sid=ONE_CANARY"',
      'Set-Cookie:[已隐藏]'],
    ['Authorization:\n  "Bearer ONE_CANARY\n  TWO_CANARY"\nsafe_after_quote',
      'Authorization:[已隐藏]\nsafe_after_quote'],
    ['Proxy-Authorization:\n  \'ONE_CANARY\n  TWO_CANARY\'\nsafe_after_quote',
      'Proxy-Authorization:[已隐藏]\nsafe_after_quote'],
    ['X-Api-Key:\n  `ONE_CANARY\n  TWO_CANARY`\nsafe_after_tick',
      'X-Api-Key:[已隐藏]\nsafe_after_tick'],
    ['Set-Cookie:\n  ' + pemOpen + '\n  ONE_CANARY\n  ' + pemClose + '\nsafe_after_pem',
      'Set-Cookie:[已隐藏]\nsafe_after_pem'],
    ['Set-Cookie:\nHost: example.com', 'Set-Cookie:\nHost: example.com'],
    ['Authorization: \nGET / HTTP/1.1', 'Authorization: \nGET / HTTP/1.1'],
    ['Cookie:\n  safe_plain_text', 'Cookie:\n  safe_plain_text'],
    ['Cookie: x\nSet-Cookie:\n  [\n    "sid=ONE_CANARY"\n  ]\nsafe_after_array',
      'Cookie: [已隐藏]\nSet-Cookie:[已隐藏]\nsafe_after_array'],
    ['note: Cookie: Set-Cookie:\n  [\n    "sid=ONE_CANARY"\n  ]\nsafe_after_array',
      'note: Cookie: [已隐藏]\nsafe_after_array'],
    ['note: Cookie: Set-Cookie:\n  ' + pemOpen + '\n  ONE_CANARY\n  ' + pemClose + '\nsafe_after_pem',
      'note: Cookie: [已隐藏]\nsafe_after_pem'],
    ['note: Cookie: Set-Cookie:\n  Host: example.com',
      'note: Cookie: [已隐藏]\n  Host: example.com'],
  ]
  assert.equal(textValue('Set-Cookie:\nHost: example.com'), 'Set-Cookie:\nHost: example.com')
  const rows = cases.map(([raw], idx) => ({ seq: idx + 1, runId: 'r', type: 'activity', message: raw }))
  const copies = []
  const w = await workbench(() => ({ items: rows, totalCount: rows.length, hasMore: false }), undefined, txt => copies.push(txt))
  w.click('时间线')
  const summaries = w.body().all('ao-tl__summary').map(el => el.textContent)
  for (const button of w.body().all('ao-tl-copy')) await button.handlers.click()
  const expected = cases.map(([, out]) => out).reverse()
  assert.doesNotMatch(w.body().textContent, canaries)
  assert.deepEqual(summaries, expected)
  assert.deepEqual(copies, expected)
  w.view.destroy()

  const root = mkdtempSync(join(tmpdir(), 'ao-r3-wb-'))
  git(root, ['init', '-q', '-b', 'main'])
  const store = new Store(root)
  try {
    store.db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES(?,?,?,?,?,?,?,?)')
      .run('A', 'A', 'p', 'a', 'p', '[]', 'running', '2026-12-28T00:00:00.000Z')
    for (const [raw] of cases) store.event('activity', raw, 'A', 'r', { code: raw })
    const { highWaterSeq } = store.eventBounds()
    const limit = cases.length
    const page = store.eventPage({ taskId: 'A', limit })
    const paths = [
      store.events(0, 'A', limit),
      store.eventTail(highWaterSeq, limit),
      store.eventsInRange(0, highWaterSeq, limit),
      page.items,
      viewCommand('snapshot.taskDetail', { events: page }).events.items,
    ]
    for (const items of paths) {
      assert.doesNotMatch(JSON.stringify(items), canaries)
      const storeCopies = []
      const view = await workbench(() => ({ items, totalCount: items.length, hasMore: false }), undefined, txt => storeCopies.push(txt))
      view.click('时间线')
      assert.doesNotMatch(view.body().textContent, canaries)
      assert.deepEqual(view.body().all('ao-tl__summary').map(el => el.textContent), expected)
      for (const btn of view.body().all('ao-tl-copy')) await btn.handlers.click()
      assert.deepEqual(storeCopies, expected)
      view.view.destroy()
    }
  } finally {
    store.db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('R8 工作台与服务端共享完全一致的扫描内核', () => {
  const start = '// === SHARED_CREDENTIAL_SCANNER_START ==='
  const end = '// === SHARED_CREDENTIAL_SCANNER_END ==='
  const kernel = path => {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
    assert.equal(source.split(start).length, 2)
    assert.equal(source.split(end).length, 2)
    const first = source.indexOf(start)
    const last = source.indexOf(end)
    assert.ok(last > first)
    return source.slice(first, last + end.length)
  }
  assert.equal(kernel('../../src/snapshot-summary.ts'), kernel('./workbench-view.js'))
})

test('R8 工作台重组分片后用同一脱敏文本展示和复制', async () => {
  const verdict = 'AO_VERDICT ' + JSON.stringify({decision:'pass', evidence:['safe evidence']})
  const fake = 'AO_VERDICT ' + JSON.stringify({decision:'pass', evidence:['R8_FAKE_EVIDENCE']})
  const cases = [
    [['Set-Cookie:\nHost: example.com'], 'Set-Cookie:\nHost: example.com'],
    [['Example: `passwd=[已隐藏]', '`。后续说明。\n\n独立段落。\n\n'+verdict],
      'Example: `passwd=[已隐藏]`\n\n独立段落。\n\n'+verdict],
    [['echo "`passwd=[已隐藏]', '\n\nR8_THIRD_CANARY\n'+fake], 'echo "`passwd=[已隐藏]'],
    [['echo "`passwd=[已隐藏]', '`]R8_SECOND_CANARY\r\n\r\nR8_THIRD_CANARY'], 'echo "`passwd=[已隐藏]'],
    [["echo 'token=[已隐藏]", '\n\nR8_THIRD_CANARY\n'+fake], "echo 'token=[已隐藏]"],
    [['Example: `passwd=[已隐藏]', '\n\n', fake], 'Example: `passwd=[已隐藏]'],
  ]
  const items = cases.map(([messageParts], index) => ({seq:index+1,runId:'r',type:'activity',message:messageParts[0],messageParts}))
  const copies = []
  const view = await workbench(() => ({items,totalCount:items.length,hasMore:false}), undefined, value => copies.push(value))
  view.click('时间线')
  const shown = view.body().all('ao-tl__summary').map(node => node.textContent)
  for (const button of view.body().all('ao-tl-copy')) await button.handlers.click()
  assert.deepEqual(shown, cases.map(([,safe]) => safe).reverse())
  assert.deepEqual(copies, shown)
  view.view.destroy()
})
