'use strict'

const decisionLabels = new Map([
  ['accept','允许一次'], ['allowed-once','允许一次'], ['decline','拒绝'], ['rejected','拒绝'],
  ['cancel','取消'], ['cancelled','取消']
])
const resumableTaskStatuses = new Set(['failed','blocked','review','cancelled','paused'])
const resumableRunStatuses = new Set(['lost','failed','quota_blocked','succeeded'])
const activeRunStatuses = new Set(['running','starting','stopping','waiting_user','waiting_input'])
const approvalBatch = window.boardApprovalBatch
let interventions = []
let inboxKey
const approvalSelection = new Map()
const approvalResults = new Map()

function taskHasActiveWorker(task, runs) {
  return activeRunStatuses.has(task.status) || runs.some(run => run.live === true || activeRunStatuses.has(run.status))
}

// 只有可恢复工单中的旧执行才能恢复；取消记录和已验收工单只读。
function resumeState(task, runs, run, draining = false) {
  if (!task || !run) return {enabled:false, reason:'没有可恢复的执行记录'}
  if (task.status === 'done') return {enabled:false, reason:'工单已验收，执行记录仅可查看'}
  if (draining) return {enabled:false, reason:'调度正在收尾，暂不可恢复执行'}
  if (taskHasActiveWorker(task, runs)) return {enabled:false, reason:'工单仍有活跃 Worker，暂不可恢复执行'}
  if (!resumableTaskStatuses.has(task.status)) return {enabled:false, reason:'当前工单状态不可恢复'}
  if (run.status === 'cancelled') return {enabled:false, reason:'这次执行已取消，可在上方选择其他记录'}
  if (!resumableRunStatuses.has(run.status)) return {enabled:false, reason:'这次执行尚不可恢复'}
  if (typeof run.sessionId !== 'string' || !run.sessionId.trim()) {
    return {enabled:false, reason:'缺少会话 ID，无法恢复这次执行'}
  }
  if (!run.cwd) return {enabled:false, reason:'缺少原工作目录'}
  return {enabled:true, reason:'沿用原会话和工作目录，新建一次执行'}
}

function collectInterventions(view = snapshot) {
  const byRun = new Map()
  for (const event of [...view.events].sort((a,b) => a.seq - b.seq)) {
    const id = event.data?.resolvedRequestId ?? event.data?.requestId ?? event.data?.id
    if (id == null || !event.runId) continue
    if (!byRun.has(event.runId)) byRun.set(event.runId,new Map())
    const requests = byRun.get(event.runId)
    if (['approval','run.approval','user_input','run.user_input'].includes(event.type)) {
      requests.set(String(id),{...event.data, requestId:id, approval:event.type.endsWith('approval'),question:event.data.question || event.message})
    } else if (event.type === 'request.expired') {
      const old = requests.get(String(id)) || {requestId:id,question:event.message}
      requests.set(String(id),{...old,expired:true})
    } else if (event.data?.resolvedRequestId != null || ['user.answered','request.cancelled','request.resolved'].includes(event.type)) requests.delete(String(id))
  }
  const items = []
  for (const run of view.runs) {
    const task = view.tasks.find(task => task.id === run.taskId)
    if (!task) continue
    const active = ['running','waiting_user','waiting_input'].includes(run.status) &&
      (run.live === true || ['running','blocked'].includes(task.status))
    const events = byRun.get(run.id) ?? new Map()
    const current = new Map((run.pendingRequests || []).map(req => [String(req.requestId ?? req.id),req]))
    // The snapshot is authoritative. Terminal runs may only have an old event left.
    const records = active && Array.isArray(run.pendingRequests) ? current : new Map([...events,...current])
    for (const [key,record] of records) {
      const req = {...events.get(key),...record}
      const id = req.requestId ?? req.id
      if (id == null) continue
      let state = ''
      if (!active || req.expired === true) state = run.status === 'lost' ? 'Worker 离线 · 审批已失效' : '已失效 · ' + label(run.status)
      else if (run.live === false || req.answerable === false) state = 'Worker 离线'
      else if (!current.has(key)) state = '历史请求 · 当前状态未确认'
      else if (!connected) state = '离线 · 等待核心重新连接'
      items.push({task,run,req,id,state})
    }
  }
  return items
}

function requestDetails(req, run) {
  const preview = req.request || {}
  return [['工具','tool'],['命令','command'],['路径','path'],['原因','reason'],['工作目录','cwd'],['预览','preview']]
    .map(([name,key]) => [name,preview[key] ?? req[key] ?? (key === 'cwd' ? run.cwd : null)])
    .filter(([,value]) => typeof value === 'string' && value)
}

function currentIntervention(runId, requestId) {
  return interventions.find(item => item.run.id === runId && String(item.id) === String(requestId))
}

function answerPinned(item, value) {
  if (!approvalBatch) throw Error('审批组件未加载，请重新打开看板')
  const pinned = approvalBatch.capture(item)
  const live = currentIntervention(item.run.id, item.id)
  if (!live || !approvalBatch.sameRequest(pinned,live) || live.state) {
    throw Error('请求内容或状态已变化，请刷新后重新核对')
  }
  return api.call('run.answer',{id:item.run.id,requestId:item.id,value})
}

function requestCard(item) {
  const {run,req,id,state} = item
  const card = el('article',null,'intervention')
  card.append(el('strong', req.question || 'Worker 请求确认'),el('p','执行记录 · ' + run.id,'subtle mono'))
  if (state) card.append(el('strong',state,'intervention-status'))
  const details = requestDetails(req,run)
  if (details.length) card.append(facts(details))
  const choices = (req.decisions?.length ? req.decisions : req.options || []).filter(v => typeof v === 'string')
  if (choices.length) card.append(el('p','原生选项 · ' + choices.join(' / '),'subtle'))
  const actions = el('div',null,'actions')
  const send = value => answerPinned(item,value)
  const approval = choices.length && (req.approval || choices.every(v => decisionLabels.has(v)) || choices.includes('cancelled'))
  if (approval) {
    for (const value of choices) {
      const b = button(decisionLabels.get(value) || value,() => perform(() => send(value),'已发送审批决定'))
      b.disabled = busy || !!state || (decisionLabels.get(value) === '允许一次' && run.profile?.permissionMode === 'read-only')
      actions.append(b)
    }
  } else {
    const b = button('回答',() => {
      const input = field(req.question || '回答 Worker', choices.length ? 'select' : 'textarea')
      if (choices.length) {
        input.control.add(new Option('请选择',''))
        for (const value of choices) input.control.add(new Option(value,value))
      }
      openDialog('回答 Worker',[input.wrap],'发送回答',() => send(input.control.value.trim()))
    })
    b.disabled = busy || !!state
    actions.append(b)
  }
  card.append(actions)
  return card
}

function interventionSection(task) {
  const items = interventions.filter(item => item.task.id === task.id)
  if (!items.length) return null
  const box = section('待你审批')
  box.id = 'task-interventions'
  box.tabIndex = -1
  box.append(...items.map(requestCard))
  return box
}

function locateIntervention(task, run) {
  $('dialog').close()
  selected = task.id
  selectedRun = run.id
  render()
  $('task-interventions')?.focus()
}

function resultText(result) {
  const labels = {answered:'已拒绝',handled:'已处理或失效',expired:'已过期/失效',changed:'内容已变化，未答复',
    unavailable:'当前不可答复',failed:'失败'}
  const label = labels[result.status] || result.status
  if (result.status === 'answered') return label
  if (['handled','expired','changed'].includes(result.status)) return result.message || label
  return result.message ? label + ' · ' + result.message : label
}

function inboxRow(item) {
  const {task,run,req,id,state} = item
  const approval = approvalBatch.isApprovalRequest(req)
  const key = approvalBatch.keyFor(run.id,id)
  const rejection = approvalBatch.availability(item,'reject')
  const oneTime = approvalBatch.availability(item,'allow')
  const row = el('article',null,'approval-inbox-row')
  const heading = el('div',null,'approval-head')
  if (approval) {
    const pick = el('label',null,'approval-check')
    const checkbox = el('input')
    checkbox.type = 'checkbox'
    checkbox.checked = approvalSelection.has(key)
    checkbox.disabled = busy || !connected || !rejection.enabled
    checkbox.setAttribute('aria-label','选择 '+task.title+' 的执行 '+run.id+' 请求 '+id+' 进行批量拒绝')
    checkbox.onchange = () => {
      if (checkbox.checked) {
        try { approvalSelection.set(key,approvalBatch.capture(item,'reject')) }
        catch (error) { checkbox.checked = false; notify(error.message) }
      } else approvalSelection.delete(key)
      updateBatchSelection()
    }
    pick.append(checkbox,el('strong',task.title))
    heading.append(pick)
  } else {
    heading.append(el('strong',task.title))
  }
  heading.append(el('span','执行记录 '+run.id+' · 请求 '+id,'mono subtle'))
  row.append(heading,el('p',req.question || 'Worker 请求确认'))
  row.append(el('p','归属 '+task.title+'（'+label(task.status)+'） · 执行 '+run.id+' · 配置 '+
    (run.profile?.name || run.profile?.id || '未记录'),'subtle'))
  if (state) row.append(el('strong',state,'intervention-status'))
  const result = approvalResults.get(key)
  if (result && result.fingerprint === approvalBatch.fingerprint(req,run.cwd)) {
    const outcome = el('p',resultText(result),'approval-result '+result.status)
    row.append(outcome)
  }
  const details = requestDetails(req,run)
  if (details.length) row.append(facts(details))
  const choices = approvalBatch.choices(req)
  if (choices.length) row.append(el('p','原生选项 · '+choices.join(' / '),'subtle'))
  const actions = el('div',null,'actions')
  if (approval) {
    const reject = button('仅此项 · 拒绝',() => perform(() => answerPinned(item,rejection.value),'已发送拒绝决定'))
    reject.disabled = busy || !connected || !rejection.enabled
    reject.title = rejection.reason || ''
    actions.append(reject)
    if (oneTime.value) {
      const allow = button('仅此项 · 允许一次',() => perform(() => answerPinned(item,oneTime.value),'已发送一次性许可'))
      allow.disabled = busy || !connected || !oneTime.enabled
      allow.title = oneTime.reason || ''
      actions.append(allow)
    }
  }
  const locate = button('定位到工单详情',() => locateIntervention(task,run),'inbox-entry')
  locate.disabled = busy || !connected
  actions.append(locate)
  row.append(actions)
  return row
}

function batchReport() {
  if (!approvalResults.size) return null
  const box = section('本次操作结果')
  const list = el('div',null,'approval-results')
  for (const result of [...approvalResults.values()].sort((a,b) => (a.at || 0) - (b.at || 0))) {
    const row = el('div',null,'approval-result-row')
    row.append(el('strong',(result.taskTitle || result.taskId || '工单')+' · '+result.runId),
      el('span','请求 '+result.requestId,'mono subtle'),
      el('p',result.question || '工具审批请求'),
      el('p',resultText(result),'approval-result '+result.status))
    list.append(row)
  }
  box.append(list)
  return box
}

async function rejectSelected() {
  if (!approvalBatch || busy || !connected) return
  const entries = [...approvalSelection.values()]
  if (!entries.length) return
  approvalResults.clear()
  busy = true
  render()
  let results = []
  try {
    results = await approvalBatch.executeRejections(entries,{
      current: async () => {
        const fresh = await api.call('snapshot')
        connected = true
        return collectInterventions(fresh)
      },
      answer: params => api.call('run.answer',params),
      onResult: result => {
        approvalResults.set(result.key,result)
        if (result.status !== 'failed') approvalSelection.delete(result.key)
      }
    })
    const rejected = results.filter(result => result.status === 'answered').length
    notify('已逐项处理 '+results.length+' 项 · 拒绝 '+rejected+' · 未完成 '+(results.length-rejected))
  } catch (error) {
    notify(error.message)
  } finally {
    busy = false
    await freshAfterWrite()
    render()
  }
}

function batchControls() {
  const box = section('手动批量拒绝')
  const selected = approvalSelection.size
  const reject = button('拒绝所选 · '+selected+' 项',rejectSelected,'danger')
  reject.id = 'approval-batch-reject'
  reject.disabled = busy || !connected || selected === 0
  reject.title = selected ? '只处理已勾选且编号、请求内容未变化的项目' : '先在下方勾选可答复的工具请求'
  const allow = approvalBatch.batchAllowState()
  const summary = el('p','已选 '+selected+' 项。勾选后会固定当时的 runId、requestId 和命令/路径/选项，执行前会重新核对内容；新到请求不会自动加入。','subtle')
  summary.id = 'approval-batch-selection'
  summary.setAttribute('aria-live','polite')
  box.append(summary,
    reject,el('p','批量一次性放行不可用 · '+allow.reason+'。需要放行时请逐项允许一次。','subtle approval-boundary'))
  return box
}

function updateBatchSelection() {
  const reject = $('approval-batch-reject')
  const summary = $('approval-batch-selection')
  const selected = approvalSelection.size
  if (reject) {
    reject.textContent = '拒绝所选 · '+selected+' 项'
    reject.disabled = busy || !connected || selected === 0
    reject.title = selected ? '只处理已勾选且编号、请求内容未变化的项目' : '先在下方勾选可答复的工具请求'
  }
  if (summary) summary.textContent = '已选 '+selected+' 项。勾选后会固定当时的 runId、requestId 和命令/路径/选项，执行前会重新核对内容；新到请求不会自动加入。'
}

function openInbox() {
  const rows = interventions.map(inboxRow)
  const nodes = [batchControls(),...(rows.length ? rows : [el('p',connected ? '当前没有待处理请求。' : '核心离线，待处理状态未知。')])]
  const report = batchReport()
  if (report) nodes.push(report)
  const body = el('div',null,'approval-inbox')
  body.append(...nodes)
  openDialog('待你审批',[body])
}

function refreshInterventions() {
  interventions = collectInterventions()
  const top = $('approvals')
  top.onclick = () => {
    approvalSelection.clear()
    approvalResults.clear()
    openInbox()
  }
  top.disabled = busy
  const count = interventions.filter(i => !i.state).length
  top.textContent = connected ? '待你审批 · ' + count : '待你审批 · 离线'
  top.classList.toggle('attention',count > 0)
  const key = JSON.stringify([connected,interventions.map(i => [i.task.title,i.run.id,i.id,i.req.question,i.state,
    approvalBatch.fingerprint(i.req,i.run.cwd)]),[...approvalResults.values()].map(r => [r.key,r.status,r.at])])
  if (key !== inboxKey && $('dialog').open && activeModal === '待你审批') openInbox()
  inboxKey = key
}

function resumeControl(task, runs, run) {
  if (!task || !run) return null
  const state = resumeState(task, runs, run, !!snapshot?.project?.draining)
  const actions = el('div', null, 'actions')
  const action = button('恢复所选执行', () => openResumeDialog(task, run), 'resume-run')
  action.id = 'resume-run'
  action.dataset.runId = run.id
  action.title = state.reason
  action.disabled = busy || !connected || !state.enabled
  action.setAttribute('aria-describedby', 'resume-run-hint')
  const hint = el('span', state.reason, 'subtle')
  hint.id = 'resume-run-hint'
  actions.append(action, hint)
  if (((task.status === 'external' && task.followRunId===run.id) || (run.id === runs[0]?.id && ['blocked','failed'].includes(task.status))) &&
      ['quota_blocked','lost','failed'].includes(run.status) && run.sessionId &&
      ['codex','opencodex'].includes(run.profile?.adapter)) {
    const sync = button('同步原生交付',() => perform(() => api.call('run.sync',{id:run.id}),'已取回交付，可查看差异并验收'))
    sync.disabled = busy || !connected
    actions.append(sync)
  }
  if (['blocked','failed','paused','cancelled'].includes(task.status) && ['lost','quota_blocked','failed'].includes(run.status)
      && ['codex','opencodex'].includes(run.profile?.adapter) && run.sessionId) {
    const follow=button('跟进此原生会话',()=>openDialog('跟进原生会话',[
      el('p','在看板跟进已手动继续的会话 '+run.sessionId+'。完成后可同步交付。')
    ],'确认跟进',()=>api.call('run.followNative',{id:run.id,expectedRevision:task.revision})))
    follow.disabled=busy || !connected
    actions.append(follow)
  }
  return actions
}

function openResumeDialog(task, run) {
  const taskId = task.id, runId = run.id
  const write = taskWriteTarget(task)
  const note = field('补充说明（可选）', 'textarea')
  note.control.required = false
  const nodes = [
    el('p', '工单 · ' + (task.title || taskId), 'text'),
    el('p', '所选执行 · ' + run.id + '（' + label(run.status) + '）', 'mono subtle'),
    el('p', '沿用原会话和工作目录，新建一次执行。', 'text'),
    el('p', '原会话 · ' + (run.sessionId || '未记录'), 'mono subtle'),
    note.wrap
  ]
  openDialog('恢复原执行', nodes, '确认恢复', async () => {
    const currentTask = taskById(taskId)
    const currentRuns = snapshot.runs.filter(r => r.taskId === taskId)
    const currentRun = currentRuns.find(r => r.id === runId)
    const state = resumeState(currentTask, currentRuns, currentRun, !!snapshot.project?.draining)
    if (!state.enabled) throw Error(state.reason)
    const text = note.control.value.trim()
    const params = {...write, fromRunId:runId}
    if (text) params.text = text
    await writeTarget('task.resume', params)
  })
}

function historyControls(run) {
  const actions = el('div',null,'actions')
  const open = button('打开会话/记录',() => {
    if (!run.nativeLink) return showHistory(run)
    return perform(() => api.openRun(run.id),'已请求打开会话')
  },'primary')
  open.disabled = busy || !connected || !run.sessionId
  const copy = button('复制会话 ID',() => perform(() => api.copySession(run.id),'已复制会话 ID'))
  copy.disabled = busy || !connected || !run.sessionId
  actions.append(open,copy)
  return actions
}

async function showHistory(run) {
  let history
  if (!await perform(async () => { history = await api.call('run.history',{id:run.id}) })) return
  const nodes = [el('strong',history.sessionId || run.sessionId,'mono'),el('p',history.description,'text')]
  if (history.transcript) nodes.push(el('pre',history.transcript))
  const actions = el('div',null,'actions')
  const exports = []
  for (const action of history.actions) {
    const b = button(action.label,async () => {
      if (busy) return
      for (const b of actions.children) b.disabled = true
      const ok = await perform(() => api.call('run.historyAction',{id:run.id,action:action.id}))
      for (const b of actions.children) b.disabled = false
      $('form-error').hidden = ok
      if (!ok) $('form-error').textContent = $('notice').textContent
    })
    actions.append(b)
    if (/导出|export|share/i.test(action.label+' '+action.id)) {
      const context = /上下文|context/i.test(action.label+' '+action.id) && !/不含|不包含|无上下文|without.context|no.context/i.test(action.label+' '+action.id)
      exports.push({b,context})
    }
  }
  if (exports.some(a => a.context) && exports.some(a => !a.context)) {
    const option = el('label')
    const checkbox = el('input')
    checkbox.type = 'checkbox'
    option.append(checkbox,document.createTextNode(' 导出时包含上下文'))
    const sync = () => { for (const entry of exports) entry.b.hidden = entry.context !== checkbox.checked }
    checkbox.onchange = sync
    sync()
    nodes.push(option)
  }
  nodes.push(actions)
  openDialog('会话记录',nodes)
}
