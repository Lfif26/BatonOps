import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, realpath, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { checkedCommand,viewSnapshot } from './bridge.mjs'
import { historyView,applyHistoryAction,verifyPending } from './intervention-main.mjs'

const interventionSource = await readFile(new URL('intervention.js', import.meta.url),'utf8')
const approvalBatchSource = await readFile(new URL('approval-batch.js', import.meta.url),'utf8')
function resumeApi() {
  const context = {window:{}}
  return vm.runInNewContext(interventionSource+'\n;({resumeState})',context)
}
function approvalBatchApi() {
  const context = {window:{}}
  vm.runInNewContext(approvalBatchSource,context)
  return context.window.boardApprovalBatch
}
function approvalItem(batch,requestId,options = ['allowed-once','rejected','cancelled'],overrides = {}) {
  const req = {requestId,approval:true,question:'确认 '+requestId,options,
    request:{tool:'pwsh',command:'npm test',path:'src/app.js',reason:'运行测试',cwd:'E:\\fixture'},...overrides}
  return {task:{id:'T-1',title:'构建测试',status:'running'},run:{id:'R-1',taskId:'T-1',status:'waiting_user',live:true,
    cwd:'E:\\fixture',profile:{name:'本地配置',permissionMode:'workspace-write'}},req,id:requestId,state:''}
}

test('审批只发往当前有效的执行和请求，终止任务与只读授权不能通过', () => {
  const req = {requestId:'42',request:{command:'git status',tool:'shell',secret:'fake-secret',path:'test.md'}}
  const snap = viewSnapshot({project:{},tasks:[{id:'t',status:'running'}],
    runs:[{id:'old',taskId:'t',status:'waiting_user',pendingRequests:[req],profile:{permissionMode:'read-only'}},
      {id:'latest',taskId:'t',status:'cancelled',pendingRequests:[req]}]})
  assert.deepEqual(snap.runs[0].pendingRequests[0].request,{tool:'shell',command:'git status',path:'test.md'})
  const payload = {id:'old',requestId:'42',value:'rejected'}
  verifyPending(snap,payload)
  for (const change of [{id:'latest'},{requestId:'gone'},{value:'allowed-once'}]) {
    assert.throws(() => verifyPending(snap,{...payload,...change}))
  }
  snap.tasks[0].status = 'cancelled'
  assert.throws(() => verifyPending(snap,payload))
  snap.runs[0].live = true
  verifyPending(snap,payload)
  snap.runs[0].live = false
  assert.throws(() => verifyPending(snap,payload))
})

test('历史操作仅传递标识和脱敏预览，只打开核心返回的有效本地文件或对应会话', async () => {
  assert.deepEqual(checkedCommand('run.historyAction',{id:'r',action:'export',path:'untrusted',url:'untrusted'}),{id:'r',action:'export'})
  const view = historyView({sessionId:'s',transcript:'API_KEY=fixture',actions:[{id:'export',label:'导出',path:'untrusted'}]})
  assert.equal(view.transcript,'API_KEY=[已隐藏]')
  assert.deepEqual(view.actions,[{id:'export',label:'导出'}])
  const opened = [], shell = {openPath:p => {opened.push(p);return ''},openExternal:u => opened.push(u)}
  const dir = await mkdtemp(path.join(tmpdir(),'ao-history-files-'))
  const file = path.join(dir,'transcript.md')
  const invalid = path.join(dir,'other.js')
  await writeFile(file,'temporary transcript')
  await writeFile(invalid,'// temporary')
  for (const result of [{kind:'file',path:file},{kind:'folder',path:dir},{kind:'url',url:'codex://threads/s'}]) {
    await applyHistoryAction(result,'s',shell)
  }
  for (const result of [{kind:'file',path:'record.md'},{kind:'file',path:dir},{kind:'folder',path:file},
    {kind:'file',path:invalid},{kind:'url',url:'codex://threads/other'},{kind:'url',url:'https://example.com'}]) {
    await assert.rejects(applyHistoryAction(result,'s',shell))
  }
  assert.deepEqual(opened,[await realpath(file),await realpath(dir),'codex://threads/s'])
})

test('只允许恢复可恢复工单里带会话的旧执行；取消记录和已验收工单只读', () => {
  const {resumeState} = resumeApi()
  const task = (status='cancelled') => ({id:'T',title:'原工单',status})
  const lost = {id:'R-old',taskId:'T',status:'lost',sessionId:'session-old',cwd:'fixture-worktree'}
  const cancelled = {id:'R-later',taskId:'T',status:'cancelled',sessionId:'session-later',cwd:'fixture-worktree'}
  const runs = [lost,cancelled]

  assert.equal(resumeState(task(),runs,lost).enabled,true)
  assert.match(resumeState(task(),runs,lost).reason,/新建一次执行/)
  assert.equal(resumeState(task('review'),runs,{...lost,status:'succeeded'}).enabled,true)
  assert.equal(resumeState(task(),runs,{...lost,cwd:''}).enabled,false)

  for (const [label,nextTask,nextRuns,nextRun,pattern] of [
    ['已验收',{...task(),status:'done'},runs,lost,/已验收/],
    ['活跃 Worker',task(),[...runs,{id:'R-live',taskId:'T',status:'running',live:true}],lost,/活跃 Worker/],
    ['缺会话',task(),runs,{...lost,sessionId:'  '},/会话 ID/],
    ['取消记录',task(),runs,cancelled,/已取消/],
    ['收尾',task(),runs,lost,/收尾/]
  ]) {
    const state = resumeState(nextTask,nextRuns,nextRun,label === '收尾')
    assert.equal(state.enabled,false,label)
    assert.match(state.reason,pattern,label)
  }
  assert.equal(resumeState(task(),runs,{...lost,status:'failed'}).enabled,true)
  assert.equal(resumeState({...task(),status:'running'},runs,lost).enabled,false)
})

test('批量选择固定 runId、requestId 和具体内容，只接受明确拒绝选项', async () => {
  const batch = approvalBatchApi()
  const first = approvalItem(batch,'Q-1')
  const second = approvalItem(batch,'Q-2',['allowed-once','decline','cancel'],{request:{tool:'shell',command:'git status',cwd:'E:\\fixture'}})
  const selected = [batch.capture(first,'reject'),batch.capture(second,'reject')]
  assert.deepEqual(selected.map(entry => [entry.runId,entry.requestId,entry.value]),
    [['R-1','Q-1','rejected'],['R-1','Q-2','decline']])
  assert.equal(batch.availability(approvalItem(batch,'Q-3',['allowed-once','cancelled']),'reject').enabled,false)
  assert.equal(batch.availability(approvalItem(batch,'Q-4',['allowed-once','rejected'],{request:{tool:'pwsh',command:'git status'}}),'reject').enabled,true)

  const answered = []
  const newlyArrived = approvalItem(batch,'Q-new')
  const results = await batch.executeRejections(selected,{
    current: async () => [first,second,newlyArrived],
    answer: async params => answered.push(params)
  })
  assert.deepEqual([...results].map(result => result.status),['answered','answered'])
  assert.deepEqual(JSON.parse(JSON.stringify(answered)),[
    {id:'R-1',requestId:'Q-1',value:'rejected'},
    {id:'R-1',requestId:'Q-2',value:'decline'}
  ])
  assert.equal(answered.some(params => params.requestId === 'Q-new'),false)
})

test('批量拒绝逐项报告已处理、失效、内容变化和部分失败', async () => {
  const batch = approvalBatchApi()
  const entries = ['ok','changed','gone','handled','expired','failed'].map(id => batch.capture(approvalItem(batch,id),'reject'))
  const changed = approvalItem(batch,'changed')
  changed.req.request.command = 'npm run build'
  const expired = approvalItem(batch,'expired')
  expired.state = '已失效 · 已取消'
  const live = new Map([
    ['ok',approvalItem(batch,'ok')],['changed',changed],['expired',expired],['handled',approvalItem(batch,'handled')],
    ['failed',approvalItem(batch,'failed')]
  ])
  const answered = []
  const results = await batch.executeRejections(entries,{
    current: async () => [...live.values()],
    answer: async params => {
      if (params.requestId === 'handled') throw Error('这条请求已处理或已失效，请刷新看板')
      if (params.requestId === 'failed') throw Error('连接中断')
      answered.push(params.requestId)
    }
  })
  assert.deepEqual([...results].map(result => [result.requestId,result.status]),[
    ['ok','answered'],['changed','changed'],['gone','handled'],['handled','handled'],['expired','expired'],['failed','failed']
  ])
  assert.deepEqual(answered,['ok'])
  assert.match(results[1].message,/已变化/)
  assert.match(results[4].message,/已失效/)
  assert.match(results[5].message,/连接中断/)
})

test('逐项一次性许可排除只读与永久授权，批量放行缺少宿主结构化证据时保持关闭', () => {
  const batch = approvalBatchApi()
  const once = approvalItem(batch,'Q-once')
  assert.equal(batch.availability(once,'allow').value,'allowed-once')
  const readOnly = approvalItem(batch,'Q-readonly')
  readOnly.run.profile.permissionMode = 'read-only'
  assert.equal(batch.availability(readOnly,'allow').enabled,false)
  const permanent = approvalItem(batch,'Q-permanent',['Always allow','allow-session','rejected'])
  assert.equal(batch.availability(permanent,'allow').enabled,false)
  assert.equal(batch.availability(permanent,'reject').enabled,true)

  const allow = batch.batchAllowState()
  assert.equal(allow.available,false)
  assert.match(allow.reason,/结构化/)
  const looksSafe = approvalItem(batch,'Q-text',['allowed-once','rejected'],{request:{tool:'shell',command:'git status --short',cwd:'E:\\fixture'}})
  assert.equal(batch.availability(looksSafe,'allow').enabled,true)
  assert.equal(batch.batchAllowState().available,false)
  assert.equal(batch.isApprovalRequest({question:'模型自述这是工作区内安全操作',options:['ok','reject']}),false)
})

test('verifyPending 对 DSH 原生审批在可写与只读态均强制标准决定集合', () => {
  const makeSnap = (permissionMode, options, rejectOption = 'rejected', kind = 'approval') => ({
    project: { permissionMode },
    tasks: [{ id: 't', status: 'running' }],
    runs: [{
      id: 'r', taskId: 't', status: 'waiting_user', live: true,
      profile: { adapter: 'dsh', permissionMode: 'workspace-write' },
      pendingRequests: [{ requestId: 'q1', kind, nativeRequestId: 'n1', options, rejectOption }],
    }],
  })
  const writable = makeSnap('workspace-write', ['allowed-once', 'acceptForSession', 'rejected', 'cancelled'])
  for (const ok of ['allowed-once', 'acceptForSession', 'rejected', 'cancelled']) {
    verifyPending(writable, { id: 'r', requestId: 'q1', value: ok })
  }
  for (const bad of ['decline', 'accept', 'Grant once', 'Keep application closed', 'unknown']) {
    assert.throws(() => verifyPending(writable, { id: 'r', requestId: 'q1', value: bad }))
  }
  const readOnly = makeSnap('read-only', ['allowed-once', 'acceptForSession', 'rejected', 'cancelled'])
  for (const ok of ['rejected', 'cancelled']) {
    verifyPending(readOnly, { id: 'r', requestId: 'q1', value: ok })
  }
  for (const bad of ['allowed-once', 'acceptForSession', 'accept', 'decline', 'Grant once', 'unknown']) {
    assert.throws(() => verifyPending(readOnly, { id: 'r', requestId: 'q1', value: bad }))
  }
  const ambiguousRo = makeSnap('read-only', ['cancelled'], undefined)
  verifyPending(ambiguousRo, { id: 'r', requestId: 'q1', value: 'cancelled' })
  assert.throws(() => verifyPending(ambiguousRo, { id: 'r', requestId: 'q1', value: 'rejected' }))
  const userInputRo = makeSnap('read-only', ['opt-a', 'opt-b'], undefined, 'user_input')
  verifyPending(userInputRo, { id: 'r', requestId: 'q1', value: 'opt-a' })
  const cancel = {id:'r',requestId:'q1',cancel:true}
  verifyPending(userInputRo,cancel)
  verifyPending(readOnly,cancel)
  assert.throws(()=>verifyPending(userInputRo,{...cancel,cancel:'true'}))
  const req = userInputRo.runs[0].pendingRequests[0]
  delete req.nativeRequestId
  assert.throws(()=>verifyPending(userInputRo,cancel))
  req.hasStagedApproval = true
  verifyPending(userInputRo,cancel)
  userInputRo.runs[0].profile.adapter = 'acp'
  assert.throws(()=>verifyPending(userInputRo,cancel))
})
