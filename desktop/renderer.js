'use strict'

const api = window.board
const taskFilter = boardFilter.createTaskFilter()
const $ = id => document.getElementById(id)
const labels = {queued:'待派单', waiting:'等待依赖', running:'运行中', external:'原生会话跟进中', review:'待验收', done:'已完成',
  failed:'失败', blocked:'受阻', quota_blocked:'额度受限', cancelled:'已取消', starting:'启动中', succeeded:'成功', completed:'已完成',
  waiting_input:'等待回答', waiting_user:'等待用户', stopping:'正在停止', lost:'已失联',
  interrupted:'已中断', stopped:'已停止', paused:'已暂停', pending:'待处理', in_progress:'进行中', accepted:'已验收', changes_requested:'已要求返工', superseded:'已由新版接替', deleted:'已删除'}
const label = status => Object.hasOwn(labels, status) ? labels[status] : status || '未知'
const isolationText = value => value === 'shared-readonly' ? '共享只读项目根'
  : value === 'worktree' ? '独立 Git 工作树' : '独立 Git 工作树（旧记录）'
const show = value => value == null || value === '' ? '—' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)
const clock = value => {
  if (value == null || value === '') return '—'
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString('zh-CN', {hour12:false})
}
let snapshot, selected, selectedRun, connected = false, inFlight, busy = false
let detailKey, queueKey, pluginKey, dependencyKey, modalAction, modalSuccessMessage, activeModal, noticeTimer
let modalRequiresReadback = false
let workspace, workspaceActive = false, projectGeneration = 0, legacyTimer
let snapshotFull = false
let refreshReviewControls
let fullSnapshot
const inClassic = () => !workspace || workspace.classic || !workspace.modern

function el(tag, text, cls) {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (cls) node.className = cls
  return node
}
function button(text, action, cls) {
  const b = el('button', text, cls)
  b.type = 'button'
  b.addEventListener('click', action)
  return b
}
function badge(status) { return el('span', label(status), 'badge ' + status) }
function notify(text) {
  $('notice').textContent = text
  $('notice').hidden = false
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { $('notice').hidden = true }, 4500)
}
function section(title) {
  const box = el('section', null, 'section')
  if (title) box.append(el('h3', title))
  return box
}
function facts(entries) {
  const dl = el('dl', null, 'fields-grid')
  for (const [name,value] of entries) dl.append(el('dt', name), el('dd', show(value)))
  return dl
}
function money(value,currency) {
  return Number.isFinite(value)&&currency ? String(Number(value.toFixed(8)))+' '+currency : null
}
function costText(cost) {
  if (!cost) return null
  const parts = [], byCurrency = Object.entries(cost.spendByCurrency || {})
  const known = byCurrency.map(([currency,amount]) => money(amount,currency))
  parts.push(known.length ? known.join('、') : '未报告')
  if ((cost.sources || []).length) parts.push('来源 '+cost.sources.join('、'))
  else if ((cost.reasons || []).length) parts.push(cost.reasons[0])
  if (cost.unreportedRuns) parts.push(cost.unreportedRuns+' 次执行未报告')
  if (cost.unmeasuredRuns) parts.push(cost.unmeasuredRuns+' 次执行无法计量')
  if (cost.limit != null) parts.push('单工单上限 '+money(cost.limit,cost.currency)+(cost.reached?' · 已达上限':''))
  if (cost.coverageFrom) parts.push('台账自 '+String(cost.coverageFrom).slice(0,10)+' 起')
  return parts.join(' · ')
}
function expandable(title, content) {
  const node = el('details')
  node.append(el('summary', title), el('pre', show(content)))
  return node
}
function taskById(id) { return snapshot?.tasks.find(t => t.id === id) }
function taskRuns(id) {
  return snapshot.runs.filter(r => r.taskId === id).sort((a,b) => new Date(b.startedAt) - new Date(a.startedAt))
}
function taskWriteTarget(task) {
  return {id:task.id,expectedRunId:snapshot.runs.find(run => run.taskId === task.id)?.id ?? null,
    ...(Number.isSafeInteger(task.revision) ? {expectedRevision:task.revision} : {})}
}
const pendingLongOperations=new Map()
const longOperationIntents=new Map()
const longOperationSlot=(method,id)=>JSON.stringify([snapshot?.project?.path??projectGeneration,
  method==='task.review'?'review':'write',id])
function rememberedOperation(slot) {
  try {
    const stored=JSON.parse(localStorage.getItem('ao-long-operation:'+slot)||'null')
    if(stored && typeof stored.requestId==='string' && ['task.accept','assurance.request','task.review'].includes(stored.method))
      return stored
    return undefined
  } catch { /* localStorage may be unavailable; this window still remembers. */ }
  return pendingLongOperations.get(slot)
}
function rememberOperation(slot,value) {
  if(value)pendingLongOperations.set(slot,value)
  else {
    pendingLongOperations.delete(slot)
    longOperationIntents.delete(slot)
  }
  try {
    if(value)localStorage.setItem('ao-long-operation:'+slot,JSON.stringify(value))
    else localStorage.removeItem('ao-long-operation:'+slot)
  } catch { /* memory fallback */ }
}
async function checkedLongCall(method,params) {
  if(!['task.review','task.accept','assurance.request'].includes(method))return api.call(method,params)
  const scope=projectGeneration,slot=longOperationSlot(method,params.id)
  const review=method==='task.review'
  const {requestId:inputId,...intent}=params
  // Keep summaries and authorization notes in this window's memory only.
  const payload=JSON.stringify([method,intent])
  let pending=rememberedOperation(slot)
  const remembered=longOperationIntents.get(slot)
  const sameIntent=Boolean(remembered&&remembered.requestId===pending?.requestId&&remembered.payload===payload)
  if(pending) {
    // Every retry checks the exact prior operation before any new submission.
    // A disconnected mutation never sends a new UUID or changes its payload.
    let status
    try { status=await api.call('operation.status',{requestId:pending.requestId}) }
    catch {throw Error('无法查询；服务端可能仍在处理。原操作 ID：'+pending.requestId)}
    if(scope!==projectGeneration)throw Error('项目已切换')
    if(status?.requestId!==pending.requestId ||
       status?.state!=='unknown' && (status?.method!==pending.method||status?.taskId!==params.id))
      throw Error('无法核对原操作回执，未发送新请求。原操作 ID：'+pending.requestId)
    if(!review) {
      if(status.state==='unknown'&&pending.responseReceived===true){
        rememberOperation(slot,null)
        throw Error('原请求未登记，请刷新工单后重新选择操作')
      }
      if(status.state==='succeeded'||status.state==='rejected'||status.state==='recorded') {
        rememberOperation(slot,null)
        if(pending.method!==method||!sameIntent)
          throw Error('已核对上一个写操作，未发送这次的参数；请刷新工单后重新选择')
        if(status.state==='succeeded')return {replay:true,applied:true}
        throw Error(status.reason||'原操作未成功，请刷新工单')
      }
      throw Error((status.reason||(status.state==='running'?'服务端仍在处理':'原操作结果未确认'))+'。未发送新请求；操作 ID：'+pending.requestId)
    }
    if(status.state==='running')throw Error('服务端仍在读取差异；操作 ID：'+pending.requestId)
    // A read can safely restart after reconnect, but freezes the current
    // target again; the result is never reused as a new write authorization.
  }
  const requestId=review&&pending&&sameIntent ? pending.requestId : inputId??crypto.randomUUID()
  pending={requestId,method}
  longOperationIntents.set(slot,{requestId,payload})
  rememberOperation(slot,pending)
  try {
    const result=await api.call(method,{...params,requestId,operationContract:1})
    rememberOperation(slot,null)
    return result
  } catch (error) {
    if(/原操作 ID 查询/.test(error.message))rememberOperation(slot,{...pending,responseReceived:true})
    else if(!/服务端可能仍在处理/.test(error.message))rememberOperation(slot,null)
    throw error
  }
}
async function writeTarget(method, params) {
  const result = await checkedLongCall(method,params)
  if (result?.busy === true) throw Error('未执行：同一请求仍在处理，可重试原请求')
  if (result?.stale === true) {
    await freshAfterWrite()
    throw Error('未执行，工单或执行已变化，请刷新')
  }
  if (result?.applied === false) throw Error('未执行：目标状态已变化，请重新打开操作')
  return result
}
function profileName(p) { return p ? [p.name || p.id, p.adapter, p.model, p.effort,
    p.permissionMode === 'read-only' ? '只读' : p.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ') : '未指定' }
function dependencies(task) {
  return (task.dependencies || []).map(id => {
    const dep = taskById(id)
    return dep ? dep.title + '（' + label(dep.status) + '）' : id + '（未知）'
  }).join('、') || '无'
}
function renderQueue() {
  const {tasks, count, emptyText} = taskFilter.view(snapshot.tasks)
  const key = JSON.stringify([selected, tasks, taskFilter.reviewOnly])
  if (key === queueKey) return
  queueKey = key
  $('count').textContent = count
  $('review-only').setAttribute('aria-pressed', String(taskFilter.reviewOnly))
  const cards = tasks.map(t => {
    const card = button('', () => { selected = t.id; selectedRun = undefined; render() }, 'card')
    card.setAttribute('aria-pressed', String(selected === t.id))
    const line = el('div', null, 'rowline')
    line.append(el('span', t.title, 'card-name'), badge(t.status))
    card.append(line, el('div', '依赖 · ' + dependencies(t), 'subtle'))
    return card
  })
  $('task-list').replaceChildren(...(cards.length ? cards : [el('p', emptyText, 'empty')]))
}
function teamTaskRow(task) {
  const row = el('div',null,'team-row')
  row.append(el('strong',task.title || task.id),badge(task.status))
  row.append(el('div',[task.id + ' · rev ' + show(task.revision), task.owner && '负责人 ' + task.owner,
    task.dependencies?.length && '依赖 ' + task.dependencies.join('、')].filter(Boolean).join('　'),'subtle mono'))
  return row
}
function sharedTasks(run, events) {
  if (Array.isArray(run.nativeTeamTasks)) return run.nativeTeamTasks
  const latest = new Map()
  for (const e of events) {
    const task = e.data?.nativeTeamTask
    if (e.runId !== run.id || !task?.id || !Number.isSafeInteger(task.revision)) continue
    if (!latest.has(task.id) || latest.get(task.id).revision < task.revision) latest.set(task.id,task)
  }
  return [...latest.values()].filter(t => !t.deleted && t.status !== 'deleted')
}
function workerBox(task, runs, events, profile) {
  const box = section()
  const header = el('div', null, 'rowline')
  header.append(el('h3', 'Worker 详情'))
  box.append(header)
  if (!runs.length) {
    box.append(el('p', '尚无执行记录', 'empty-inline'))
    return box
  }
  const run = runs.find(r => r.id === (selectedRun || task.followRunId)) || runs[0]
  if (runs.length > 1) {
    const select = el('select', null, 'run-select')
    select.setAttribute('aria-label', '执行记录')
    for (const r of runs) select.add(new Option(clock(r.startedAt) + ' · ' + label(r.status) + ' · ' + r.id, r.id))
    select.value = run.id
    select.onchange = () => { selectedRun = select.value; render() }
    header.append(select)
  }
  header.append(badge(run.status))
  if (run.live && run.activity?.message && run.status === 'running') {
    box.append(el('p','执行活动 · ' + clock(run.activity.at) + '（不显示原始命令和输出）','text'))
  }
  box.append(resumeControl(task, runs, run))
  profile = run.profile ?? profile
  box.append(facts([['执行配置',profileName(profile)],...(run.reportedModel?[['会话模型',run.reportedModel]]:[]),
    ['执行 / 尝试', run.id + ' / ' + show(run.attemptId)], ['会话',run.sessionId],
    ['隔离策略',isolationText(run.isolation)], ['策略来源',run.isolationSource || '旧记录'],
    ['Git 工作树',run.isolation === 'shared-readonly' ? '项目根（共享只读，无独立工作树）' : run.cwd],
    ['实际执行目录',run.workdir || run.cwd],
    ['Git 分支',run.branch], ['基准',run.isolationBase || run.base],
    ...(run.isolationReason?[['降级原因',run.isolationReason]]:[]),
    ['启动时间',clock(run.startedAt)], ['最近活动',clock(run.updatedAt)]]))
  if (run.result != null && run.result !== '') box.append(expandable('执行结果',run.result))
  if (run.error) box.append(el('p',show(run.error),'problem text'))
  box.append(historyControls(run))
  const shared = sharedTasks(run,events)
  if (shared.length || events.some(e => e.runId === run.id && (e.data?.nativeTeamTask || e.data?.nativeTeamMode))) {
    const group = el('section',null,'team')
    group.append(el('h3','DSH Agent Teams · Worker 内部共享任务'))
    if (shared.length) group.append(...shared.map(teamTaskRow))
    else group.append(el('p','当前没有共享任务','subtle'))
    box.append(group)
  }
  return box
}
function isRoutineCodexUpdate(event) {
  return (event.type === 'quota' && event.message === 'Codex rate limit update') ||
    (event.type === 'usage' && event.message === 'Codex token usage')
}
function renderDetail() {
  const task = taskById(selected)
  if (!task) {
    $('detail').replaceChildren(el('p', '选择任务后，可查看 Worker、验收条件和时间线。', 'empty'))
    detailKey = undefined
    return
  }
  const profile = snapshot.profiles.find(p => p.id === task.profileId)
  const runs = taskRuns(task.id)
  const write = taskWriteTarget(task)
  const runIds = new Set(runs.map(r => r.id))
  const events = snapshot.events
    .filter(e => (e.taskId === task.id || runIds.has(e.runId)) && !isRoutineCodexUpdate(e))
    .sort((a,b) => b.seq-a.seq)
  const deps = dependencies(task)
  const stepStatuses=(task.workflow||[]).map(step=>{
    const child=step.childTaskId&&taskById(step.childTaskId)
    if(!child)return step.status
    const run=snapshot.runs.find(r=>r.taskId===child.id)
    if(child.status==='running' && run?.status==='waiting_user')return 'waiting_user'
    return child.status==='done'?'accepted':child.status
  })
  const key = JSON.stringify([task,stepStatuses,profile,runs,events,deps,selectedRun,connected,busy,snapshot.project.draining])
  if (key === detailKey) return
  detailKey = key
  const head = section()
  const title = el('div',null,'rowline')
  title.append(el('h2',task.title),badge(task.status))
  const detail=[['任务说明',task.prompt],['验收条件',task.acceptance],['执行配置',profileName(profile)],['前置任务',deps]]
  const cost=costText(task.cost)
  if(cost)detail.push(['费用',cost])
  head.append(title, el('div',task.id, 'mono subtle'), facts(detail))
  const actions = el('div',null,'actions')
  const add = (name,fn,cls,disabled = false) => {
    const b = button(name,fn,cls)
    b.disabled = disabled || !connected || busy
    actions.append(b)
  }
  if (['queued','waiting','paused','failed','blocked','running'].includes(task.status)) {
    add('编辑工单',()=>showPanel(boardTaskManagement.openEditor,task))
  }
  add('费用预算',()=>showPanel(ctx=>boardCostBudget.openCostBudget(ctx,{taskId:task.id})))
  if (['queued','waiting','blocked','failed'].includes(task.status)) {
    add('暂停派发',()=>perform(()=>writeTarget('task.pause',write),'已暂停派发'))
  }
  if (task.status==='paused') add('恢复派发',()=>perform(()=>writeTarget('task.dispatch',write),'已提交派发'))
  if (runs.length>1) add('比较执行',()=>showPanel(boardTaskManagement.openComparison,task))
  if(runs[0]?.cwd && task.status!=='external') add('执行交接',()=>showPanel(boardTransitions.openTransitions,task,runs[0]))
  if(task.handoff && !['completed','failed','cancelled'].includes(task.handoff.status)) {
    add('撤销交接',()=>perform(()=>api.call('task.handoffCancel',{transitionId:task.handoff.id}),'已撤销这次交接'))
  }
  if (['queued','waiting','failed','blocked','cancelled'].includes(task.status)) {
    add('派单', () => perform(() => writeTarget('task.dispatch',write), '已提交派单'), 'primary',
      snapshot.project.draining || (task.dependencies || []).some(id => taskById(id)?.status !== 'done'))
  }
  if (task.status === 'blocked' && runs[0]?.status === 'quota_blocked') add('换配置接力', () => {
    const current = taskById(task.id)
    const currentRuns = taskRuns(task.id)
    if (!current || !relayAvailable(current,currentRuns)) return notify('该工单当前不可换配置接力')
    openRelayDialog(current,currentRuns[0])
  }, 'primary')
  if (task.status === 'running') add('补充指令', () => textDialog('补充指令', '发送给所选任务当前执行的内容','发送',
    text => writeTarget('task.steer',{...write,text})), 'primary')
  if (task.status === 'review') {
    if((task.kind||'worker')==='worker') {
      add('程序预检',()=>showPanel(boardAssurance.openPreflight,task))
      add('交给验收角色',()=>showPanel(boardAssurance.openAssurance,task))
    }
    add('查看差异并验收', () => reviewTask(task), 'primary')
    add('要求修改', () => textDialog('要求修改','需要修改的内容','退回修改',message => writeTarget('task.changes',{...write,message})))
  }
  if (!['cancelled','done','failed','changes_requested','superseded'].includes(task.status)) add('终止任务', () => {
    openDialog('终止任务', [el('p','确认终止「' + task.title + '」？')], '确认终止',
      () => writeTarget('task.cancel',write), true)
  },'danger')
  head.append(actions)
  if(task.parentId || task.sourceTaskId) {
    const source=taskById(task.parentId || task.sourceTaskId)
    if(source) head.append(button('来源工单 · '+source.title,()=>selectTask(source.id)))
  }
  for(const [index,step] of (task.workflow||[]).entries()) {
    const row=el('div',null,'rowline'),mod=snapshot.modules?.find(m=>m.id===step.moduleId)
    row.append(el('span',(mod?.title || step.moduleId)+' · '+label(stepStatuses[index])))
    if(step.childTaskId) row.append(button('查看阶段工单',()=>selectTask(step.childTaskId)))
    if(step.lastError) row.append(el('span',step.lastError,'problem'))
    if(['failed','blocked','cancelled','disabled','suspended'].includes(step.status)) row.append(button('重试阶段',()=>perform(
      ()=>api.call('workflow.retry',{id:task.id,stepId:step.id,expectedRevision:task.revision}),'已处理阶段重试')))
    head.append(row)
  }
  const timeline = section('任务时间线')
  const list = el('ol',null,'timeline')
  for (const e of events) {
    const li = el('li')
    const summary = e.type === 'activity' || e.type === 'approval'
      ? '原始命令、参数与输出不在时间线显示。' : e.message
    li.append(el('time',clock(e.at)),el('code',e.type),el('p',summary,'text'))
    if (e.data?.nativeTeamTask) li.append(teamTaskRow(e.data.nativeTeamTask))
    if (/usage|quota|cost/.test(e.type) && Object.keys(e.data || {}).length) li.append(expandable('用量明细', e.data))
    list.append(li)
  }
  timeline.append(events.length ? list : el('p','暂无事件','empty-inline'))
  const pending = interventionSection(task)
  $('detail').replaceChildren(head,...(pending ? [pending] : []),workerBox(task,runs,events,profile),timeline)
}
function openDependencyGraph() {
  if (!snapshot) return
  if (workspace?.modern) { void workspace.select('flow'); return }
  const scope = projectGeneration
  if (!fullSnapshot) return withFullSnapshot(scope,openDependencyGraph)
  snapshot = fullSnapshot
  snapshotFull = true
  const root = el('div')
  root.id = 'dependency-graph'
  openDialog('任务依赖图', [root])
  dependencyKey = undefined
  syncDependencyGraph()
  $('dependency-graph')?.querySelector('[aria-current="true"], .dep-node')?.focus()
}
function syncDependencyGraph() {
  if (!$('dialog').open || activeModal !== '任务依赖图' || !fullSnapshot) return
  const root = $('dependency-graph')
  if (!root) return
  const key = boardDependencies.signature(fullSnapshot.tasks, selected)
  if (key === dependencyKey) return
  dependencyKey = key
  boardDependencies.renderDependencyGraph(root, {tasks: fullSnapshot.tasks, selectedId: selected, statusLabel: label,
    onSelect: selectTask,
    onRefresh: async () => {
      await refresh()
      notify(connected ? '依赖图已刷新' : '刷新失败，请检查核心连接')
    }})
}
function selectTask(id, runId) {
  if (!taskById(id)) return
  if ($('dialog').open) $('dialog').close()
  if (workspace?.modern) {void workspace.openTask(id);return}
  selected = id
  selectedRun = runId && snapshot?.runs?.some(run => run.id === runId && run.taskId === id) ? runId : undefined
  detailKey = undefined
  render()
  const detail = $('detail')
  detail.tabIndex = -1
  detail.focus({preventScroll: true})
  detail.scrollIntoView({block: 'nearest'})
}
function syncConnectionControls() {
  $('open-supervisor').disabled = busy || !connected
  if ($('topbar-open-supervisor')) $('topbar-open-supervisor').disabled = busy || !connected
  if ($('topbar-jump-supervisor')) $('topbar-jump-supervisor').disabled = busy || !connected
  $('cancel-drain').disabled = busy || !connected
  if (workspace?.enabled) $('approvals').disabled = busy || !connected
  $('create').disabled = !connected || busy || !!snapshot?.project.draining
  $('bind').disabled = !connected || busy
  $('settings').disabled = !connected || busy
}

function render() {
  syncConnectionControls()
  $('new-window').disabled = busy || !!snapshot?.project.draining
  $('plugins').disabled = !snapshot || busy
  $('dependencies').disabled = !snapshot || busy
  if (!snapshot) return
  if (!workspace?.modern) {
    refreshInterventions()
    showQuotaNotice()
  }
  if (workspace?.enabled) {
    $('approvals').onclick = () => void workspace.openInbox()
  }
  const {project,tasks,runs} = snapshot
  refreshReviewControls?.()
  window.boardAssurance?.refreshOpen?.()
  if(window.boardMilestones) boardMilestones.renderSummary($('milestone-summary'),snapshot.milestones,
    id=>id?selectTask(id):showPanel(boardMilestones.openMilestones))
  const change=snapshot.lastAcceptance,recent=$('recent-acceptance'),source=taskById(change?.taskId)
  recent.hidden=!source
  if(source) {
    const role=(change.roleId||change.kind)==='git'?'Git 集成':'质量验收'
    const outcome={pass:'通过',changes:'需要返工',blocked:'受阻'}[change.decision]||'受阻'
    const label={'task.accepted':change.historicalOnly===true?'历史发布补记（未验收当前工单）':
        ['git','review'].includes(change.kind)?role+'通过':'工单已验收',
      'assurance.requested':'已请求角色验收','role.review.finished':role+outcome,'role.review.blocked':role+'受阻',
      'assurance.repair':'已创建返工单','integration.blocked':'集成受阻'}[change.type]
    recent.firstElementChild.textContent='最近验收动态 · '+new Date(change.at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})+' · '+label
    recent.lastElementChild.textContent=source.title
    recent.lastElementChild.onclick=()=>selectTask(source.id)
  }
  if (!taskById(selected)) { selected = tasks[0]?.id; selectedRun = undefined }
  $('project-name').textContent = project.name
  $('project-path').textContent = project.path
  const sup = project.supervisor
  $('supervisor').textContent = '总控 · ' + (sup?.threadId || (typeof sup === 'string' && sup) || '未绑定')
  const native = sup && Object.hasOwn(sup,'nativeLink') ? sup.nativeLink :
    (['codex','opencodex'].includes(sup?.harness) && /^[\w-]+$/.test(sup.threadId) ? 'codex://threads/' + sup.threadId : '')
  $('open-supervisor').hidden = Boolean(project.supervisorConflict || project.supervisorMigrationConflict) ||
    !(sup?.canOpen ?? (native || typeof sup === 'string' && sup))
  $('drain').hidden = !project.draining
  const pending = (project.pendingDrain || []).map(id => taskById(id)?.title || id)
  $('drain-status').textContent = pending.length ? '正在收尾 · ' + pending.join('、') : '正在收尾，等待核心确认退出'
  if(project.drainTimedOut) $('drain-status').textContent+=' · 已到收尾时限，可继续等待或打开受阻工单处置。'
  const active = runs.filter(r => ['running','starting','stopping','waiting_input','waiting_user','queued'].includes(r.status)).length
  const metrics = [['项目状态', project.draining ? '正在收尾' : '可调度'],['任务总数',tasks.length],
    ['活动 Worker',active],['待验收',tasks.filter(t => t.status === 'review').length]]
  $('metrics').replaceChildren(...metrics.map(([name,value]) => {
    const node = el('div',null,'metric')
    node.append(el('span',name),el('strong',value))
    return node
  }))
  if (!workspace?.modern) {
    renderQueue()
    renderDetail()
  }
  if ($('dialog').open && activeModal === '任务依赖图') syncDependencyGraph()
  if ($('dialog').open && activeModal === '插件与费用' && snapshotFull) {
    const key = JSON.stringify([snapshot.plugins,snapshot.usage,snapshot.quota,snapshot.bridge,snapshot.diagnostics,busy,connected])
    if (pluginKey !== key) { renderPlugins(); pluginKey = key }
  }
}
const syncLabels = {
  connecting:'正在连接', timeout:'连接超时', disconnected:'连接中断', failed:'状态读取失败',
  retrying:'正在重连', recovered:'连接已恢复', connected:'核心已连接',
}
const transportTimeout = error => error?.code === 'AO_TIMEOUT' || /超时|timed?\s*out|ETIMEDOUT/i.test(error?.message ?? '')
const transportDisconnect = error => error?.code === 'AO_OPERATION_UNCERTAIN' ||
  /连接中断|连接断开|连接已关闭|服务端可能仍在处理|ECONN|EPIPE|socket|offline/i.test(error?.message ?? '')
let syncState = 'connecting', syncIssue = null, syncPaused = false, syncText, syncButton
function renderSync(state, repaint = false) {
  if (!repaint && syncState === state && syncText) return
  syncState = state
  const problem = $('problem'), connection = $('connection')
  if (!syncText) {
    const glyph = el('span')
    glyph.append(globalThis.AOBatonIcons.icon('activity'))
    syncText = el('span',null,'ao-banner__text')
    syncButton = button('重试连接',() => {
      if (!workspaceActive || connected || syncState==='retrying' || syncState==='connecting') return
      syncPaused = false
      renderSync('retrying')
      if (window.projects && !workspace) {
        void setWorkbenchActive(false).then(() => setWorkbenchActive(true))
      } else void refresh()
    },'ao-btn')
    syncButton.dataset.size = 'sm'
    problem.append(glyph,syncText,syncButton)
    problem.setAttribute('role','status')
  }
  const active = state==='connecting' || state==='retrying'
  problem.hidden = state==='connected' || state==='recovered'
  problem.dataset.syncState = state
  problem.dataset.tone = active ? 'info' : 'warning'
  const detail = state==='connecting' ? '正在读取项目状态…'
    : state==='retrying' ? '正在重连…' + (syncIssue ? '上次：'+syncLabels[syncIssue]+'。' : '')
    : '无法读取最新状态。' + (snapshot ? '下方保留了上次状态，请勿据此重新派发。' : '项目状态尚未确认。')
  syncText.textContent = syncLabels[state]+' · '+detail + (syncPaused ? ' 自动刷新已暂停，请手动重试。' : '')
  syncButton.setAttribute('aria-disabled',String(active))
  syncButton.hidden = state==='connecting'
  if (problem.hidden && document.activeElement===syncButton) $('m11-refresh')?.focus({preventScroll:true})
  connection.textContent = syncLabels[state]
  connection.classList.toggle('online',connected)
}

function noteSyncRead() {
  if (!connected && !['connecting','retrying'].includes(syncState)) {
    syncPaused = false
    renderSync('retrying')
  }
}

let cleanupGeneration = 0
function invalidateWorktreePanel() {
  cleanupGeneration++
  if(activeModal==='工作树清单' && $('dialog').open) $('dialog').close()
}
function setConnection(error) {
  if (error && connected) invalidateWorktreePanel()
  const wasInterrupted = !connected && syncIssue !== null
  connected = !error
  if (error) {
    syncPaused = /已暂停自动刷新/.test(error.message ?? '')
    if (!syncPaused || syncIssue===null) syncIssue = transportTimeout(error) ? 'timeout' : transportDisconnect(error) ? 'disconnected' : 'failed'
    renderSync(syncIssue,syncPaused)
  } else {
    syncIssue = null
    syncPaused = false
    renderSync(wasInterrupted ? 'recovered' : 'connected')
  }
}

let supervisorBadge, supervisorRead
function supervisorBinding(project) {
  return typeof project.supervisor === 'string' ? Boolean(project.supervisor.trim()) : Boolean(project.supervisor?.threadId)
}

function supervisorDisplay(project, managed) {
  const badge = $('topbar-supervisor')
  if (!badge || !project) return
  if (!supervisorBadge) {
    const original = [$('topbar-supervisor-badge'),$('topbar-supervisor-meta')]
    for (const item of original) item.hidden = true
    supervisorBadge = ['外部原生主控','受管主控会话'].map(title => {
      const body = el('span',null,'ao-supervisor-column')
      const value = el('span')
      body.append(el('strong',title),value)
      badge.append(body)
      return value
    })
    badge.dataset.batonStatus = 'true'
  }
  const binding = project.supervisor
  const conflict = project.supervisorConflict || project.supervisorMigrationConflict
  const external = conflict ? '绑定待核实'
    : !supervisorBinding(project) || ['managed','migration'].includes(binding?.source) ? '未绑定 · 运行未知'
    : binding?.source === 'external' ? '已绑定 · 运行未知' : '已绑定 · 归属未知'
  const actual = conflict ? '归属待核实' : managed
  if (supervisorBadge[0].textContent!==external) supervisorBadge[0].textContent = external
  if (supervisorBadge[1].textContent!==actual) supervisorBadge[1].textContent = actual
}

function syncSupervisorStatus(summary, force = false) {
  const project = summary?.project
  if (!project) return
  const controlRevision = project.supervisorControlRevision
  const bindingRevision = project.supervisor?.revision ?? (supervisorBinding(project) ? 0 : null)
  const key = JSON.stringify([projectGeneration,summary.epoch,project.path,controlRevision,bindingRevision])
  const current = supervisorRead?.key === key ? supervisorRead : null
  if (!connected) {
    supervisorRead = null
    supervisorDisplay(project,'未知 · 连接中断')
    return
  }
  if (project.supervisorConflict || project.supervisorMigrationConflict || !Number.isSafeInteger(controlRevision)) {
    supervisorRead = null
    supervisorDisplay(project,'未知')
    return
  }
  if (current && (current.waiting || !force)) {
    supervisorDisplay(project,current.label)
    return
  }
  // The project binding does not establish if a managed session exists. Ask the
  // read-only lifecycle for this revision; retain only display text, not metadata.
  const read = supervisorRead = {key,label:'正在核实…',waiting:true}
  supervisorDisplay(project,read.label)
  void Promise.resolve().then(() => {
    if (read === supervisorRead && workspaceActive && connected) return api.call('supervisor.state',{})
  }).then(result => {
    if (read !== supervisorRead || !workspaceActive || !connected) return
    if (result?.controlRevision!==controlRevision || result?.bindingRevision!==bindingRevision || !Object.hasOwn(result,'current')) {
      read.label = '未知 · 待重新核实'
    } else {
      const session = result.current
      if (session===null || session?.managed===false) read.label = '未发现受管会话'
      else if (session?.managed!==true || session.conflict || session.unverified) read.label = '未知 · 归属待核实'
      else if (['starting','running'].includes(session.status) && !session.sessionId)
        read.label = '等待会话 ID'
      else read.label = Object.hasOwn(labels,session.status) ? labels[session.status] : '未知'
    }
    supervisorDisplay(project,read.label)
  },error => {
    if (read !== supervisorRead || !workspaceActive || !connected) return
    read.label = (transportTimeout(error) ? '核实超时' : '未能核实')+' · 可刷新'
    supervisorDisplay(project,read.label)
  }).finally(() => {read.waiting=false})
}

function readWorkbench(method, params) {
  if (method==='snapshot.summary' || method==='snapshot.delta') noteSyncRead()
  return api.call(method,params)
}

function updateApprovalCount(count) {
  const approvals = $('approvals')
  let pill = $('topbar-approval-count')
  if (!pill) {
    pill = el('span','0','ao-count')
    pill.id = 'topbar-approval-count'
    pill.dataset.tone = 'accent'
    approvals.replaceChildren(globalThis.AOBatonIcons.icon('bell'),pill)
  }
  for (const badge of [pill,$('nav-inbox-count')]) {
    if (!badge) continue
    badge.hidden = !count
    badge.textContent = count > 99 ? '99+' : String(count)
  }
  approvals.classList.toggle('attention',count > 0)
  approvals.setAttribute('aria-label','待我处理 · '+count)
  $('active-project-alert').hidden = !count
}

function useSummary(summary,attention) {
  snapshot = {...summary,profiles:summary.profiles ?? [],plugins:summary.plugins ?? [],
    events:summary.recentEvents.map(event => ({...event,message:event.message ?? event.messagePreview}))}
  snapshotFull = false
  $('active-project-name').textContent = summary.project.name
  $('active-project-name').title = summary.project.path
  const pending = summary.pendingRequests.filter(request => request && request.answerable !== false && !request.expired)
  updateApprovalCount(attention ?? pending.length)
  setConnection()
  syncSupervisorStatus(summary)
  render()
}

function refreshError(error) {
  setConnection(error)
  if (workspace?.modern) syncSupervisorStatus(snapshot)
  render()
}

async function refreshClassic(force = false, {requireClassic = false} = {}) {
  const scope = projectGeneration
  const allowed = () => workspaceActive && scope === projectGeneration &&
    (requireClassic ? true : (force ? true : inClassic()))
  if (inFlight) {
    const pending = inFlight
    if (!force) return pending
    const result = await pending.catch(() => undefined)
    if (!allowed()) return undefined
    if (result && allowed()) return result
  }
  if (!allowed()) {
    if (force && !requireClassic) throw Error('项目已切换')
    return undefined
  }
  const op = (async () => {
    try {
      noteSyncRead()
      const result = await api.call('snapshot')
      if (!allowed()) {
        if (force && !requireClassic) throw Error('项目已切换')
        return undefined
      }
      fullSnapshot = result
      if (inClassic()) {
        snapshot = result
        snapshotFull = true
      }
      setConnection()
      render()
      return result
    } catch (error) {
      if (allowed()) refreshError(error)
      if (force && !requireClassic) throw error
      return undefined
    }
  })().finally(() => {if (inFlight === op) inFlight = undefined})
  inFlight = op
  return op
}
function refresh() {
  if (!workspaceActive) return
  if (!window.projects || workspace?.classic) return refreshClassic()
  return workspace?.refresh()
}
async function freshAfterWrite() {
  const scope = projectGeneration
  if (inFlight) await inFlight
  if (scope !== projectGeneration || !workspaceActive) return
  if (!window.projects || workspace?.classic) await refreshClassic()
  else await workspace?.refreshAfterWrite()
}
async function perform(fn, success, onError = notify) {
  if (busy) return false
  const scope = projectGeneration
  invalidateWorktreePanel()
  busy = true
  render()
  try {
    await fn()
    if (scope !== projectGeneration) return false
    if (success) notify(success)
    await freshAfterWrite()
    return scope === projectGeneration
  } catch (error) {
    if (scope === projectGeneration) onError(error.message)
    return false
  } finally {
    if (scope === projectGeneration) {busy = false;render()}
  }
}
function field(name,tag = 'input',value = '') {
  const wrap = el('label',null,'field'), control = el(tag)
  wrap.append(el('span',name),control)
  control.required = true
  control.value = value
  return {wrap, control}
}
let settingsTab, settingsDirty = false, settingsEpoch = 0, copyTimer, copyRequest = 0
const tabs = $('settings-tabs')
function canLeaveSettings() {
  return !busy && (!settingsTab || !settingsDirty || confirm('有未保存的设置，确定放弃改动吗？'))
}
function leaveSettings(next) {
  if (!canLeaveSettings()) return
  settingsTab = undefined
  settingsEpoch++
  $('dialog').close()
  next?.()
}
async function openSettings(tab) {
  if (!connected || !workspace?.modern || !canLeaveSettings()) return
  const epoch = ++settingsEpoch, scope = projectGeneration
  if (!$('dialog').open || !settingsTab) {
    try { await refreshClassic(true) }
    catch (error) { if (scope === projectGeneration) notify(error.message); return }
  }
  if (scope !== projectGeneration || epoch !== settingsEpoch || !fullSnapshot || !connected) return
  settingsTab = tab
  settingsDirty = false
  if (tab === 'settings') projectSettings(true)
  else if (tab === 'plugins') plugins()
  else {
    const ctx = panelContext()
    boardProfiles.openProfiles({...ctx,onProfilesList() {
      if (epoch === settingsEpoch && settingsTab === tab && scope === projectGeneration) settingsDirty = false
    },openDialog(...args) {
      if (epoch === settingsEpoch && settingsTab === tab && scope === projectGeneration) ctx.openDialog(...args)
    }})
  }
}
for (const tab of tabs?.querySelectorAll('button') ?? []) {
  tab.onclick = () => {
    if (!settingsTab || !$('dialog').open || tab.dataset.action !== settingsTab) void openSettings(tab.dataset.action)
  }
  tab.onkeydown = event => {
    if (!['ArrowUp','ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'ArrowUp' ? tab.previousElementSibling || tabs.lastElementChild :
      tab.nextElementSibling || tabs.firstElementChild
    next.focus()
    next.click()
  }
}
for (const type of ['input','change']) $('fields').addEventListener(type,() => {
  if (settingsTab) settingsDirty = true
})
$('dialog').addEventListener('close',() => {
  if ($('dialog').open) return
  settingsTab = undefined
  settingsDirty = false
  settingsEpoch++
})
$('dialog').addEventListener('click',event => {
  if (settingsTab && event.target === $('dialog')) leaveSettings()
})

async function copyGuide(project,build) {
  const scope = projectGeneration, request = ++copyRequest
  let text
  try { text = build(project) } catch (error) { return notify(error.message) }
  const label = $('topbar-open-supervisor-label')
  clearTimeout(copyTimer)
  label.textContent = '复制主控启动指令'
  try {
    if (await api.copyText(text) === false) throw Error()
    if (scope !== projectGeneration || request !== copyRequest) return
    label.textContent = '✓ 已复制 6 行'
    copyTimer = setTimeout(() => { label.textContent = '复制主控启动指令' },1500)
  } catch {
    if (scope !== projectGeneration || request !== copyRequest) return
    const area = el('textarea')
    area.readOnly = true
    area.rows = 14
    area.value = text
    area.setAttribute('aria-label','主控启动指令')
    openDialog('剪贴板不可用，请手动复制',[area])
    area.select()
  }
}

function openDialog(title, nodes, submit, action, danger = false, {requireReadback = false, successMessage} = {}) {
  if (title !== '项目与安全' && title !== '插件与费用' && !nodes[0]?.classList?.contains?.('profiles-manager'))
    settingsTab = undefined
  if (tabs) {
    tabs.hidden = !settingsTab
    $('dialog').classList.toggle('unified-settings',Boolean(settingsTab))
    for (const tab of tabs.querySelectorAll('button')) {
      const selected = tab.dataset.action === settingsTab
      tab.setAttribute('aria-selected',String(selected))
      tab.tabIndex = selected ? 0 : -1
    }
    if (settingsTab) {
      $('fields').setAttribute('role','tabpanel')
      $('fields').setAttribute('aria-labelledby',tabs.querySelector('[aria-selected="true"]').id)
      $('fields').scrollTop = 0
    } else {
      $('fields').removeAttribute('role')
      $('fields').removeAttribute('aria-labelledby')
    }
  }
  activeModal = title
  modalAction = action
  modalSuccessMessage = successMessage
  modalRequiresReadback = requireReadback
  $('dialog-title').textContent = title
  $('dialog').classList.toggle('wide', /^(任务依赖图|项目架构|项目文档|项目里程碑|开发里程碑|验收与集成|执行配置与角色|编辑执行配置|编辑角色提示词|编辑路由规则|编辑工单|执行对比|项目总控|运行交接|外部 AI 咨询|工作树清单|Watchdog 运行诊断|保存为共享预设|选用共享预设)/.test(title))
  $('fields').replaceChildren(...nodes)
  $('form-error').hidden = true
  const buttons = [button(action ? '取消' : '完成', () => settingsTab ? leaveSettings() : $('dialog').close())]
  if (action) {
    const b = el('button',submit,danger ? 'danger' : 'primary')
    b.type = 'submit'
    buttons.push(b)
  }
  $('dialog-actions').replaceChildren(...buttons)
  if (!$('dialog').open) $('dialog').showModal()
}
function textDialog(title, label, submit, send) {
  const {wrap,control} = field(label,'textarea')
  openDialog(title,[wrap],submit, () => send(control.value.trim()))
}
function showFormError(message) {
  $('form-error').textContent = message
  $('form-error').hidden = false
}
async function reviewTask(task) {
  let review, detail, assurance
  const scope = projectGeneration
  const {reviewCandidate} = await import('./views/workbench-view.js')
  if (scope !== projectGeneration || !workspaceActive) return
  const ok = await perform(async () => {
    ;[review,detail,assurance] = await Promise.all([
      checkedLongCall('task.review',{id:task.id,...(Number.isSafeInteger(task.revision)?{expectedRevision:task.revision}:{})}),
      api.call('snapshot.taskDetail',{id:task.id}).catch(()=>null),
      api.call('assurance.state',{id:task.id}).catch(()=>null)])
    if(review?.stale===true)throw Error('工单或执行已变化，请刷新后查看差异')
    if (review?.revision == null || review.revision === '') throw Error('未收到验收版本，请重新查看差异')
  })
  if (!ok) return
  const slot = longOperationSlot('task.accept',task.id)
  // This bridge has no atomic record-only operation: task.verify can also call accept.
  const verified = el('button','仅登记复核通过')
  verified.type = 'button'
  verified.disabled = true
  verified.title = '当前接口不能保证只登记，不会发送复核请求。'
  const reason = el('p',null,'subtle')
  const merge = el('button','验收并合入本地目标')
  merge.type = 'button'
  merge.disabled = true
  const prior = rememberedOperation(slot)
  const receipt = el('p',null,'subtle')
  receipt.setAttribute('role','status')
  const lookup = prior?.method === 'task.accept' && button('核对上次验收回执',async()=>{
    const current = () => scope === projectGeneration && workspaceActive && $('dialog').open && lookup.isConnected
    if (!current() || lookup.disabled || !connected) return
    lookup.disabled = true
    try {
      const read = await api.call('operation.status',{requestId:prior.requestId})
      if (!current()) return
      if (read?.requestId !== prior.requestId || read.method !== prior.method || read.taskId !== task.id)
        receipt.textContent = '未能核对上次验收回执；未重新提交。'
      else if (read.state === 'succeeded')
        receipt.textContent = '上次验收请求已成功；请另行核对实际合入结果。未重新提交。'
      else if (read.state === 'rejected' || read.state === 'recorded')
        receipt.textContent = '上次验收未确认成功。'+(read.reason || '')+' 未重新提交。'
      else receipt.textContent = '正在核对合入结果；未重新提交。'
    } catch {if (current()) receipt.textContent = '回执暂不可用；未重新提交。'}
    finally {if (current()) lookup.disabled = false}
  })
  openDialog('验收任务', [el('h3',task.title), el('p','版本 · ' + review.revision,'subtle mono'),
    el('pre',review.diff || '本次差异为空'),
    ...(review.truncated?[el('p','差异预览已截断；请在工作树核对完整差异。','subtle')]:[]),
    verified,merge,el('p',verified.title,'subtle'),reason,...(lookup?[lookup,receipt]:[])])
  refreshReviewControls = () => {
    if (!verified.isConnected || !$('dialog').open) {refreshReviewControls = undefined;return}
    const why = connected ? reviewCandidate(snapshot?.project,taskById(task.id),
      snapshot?.runs.find(run=>run.taskId===task.id),detail,assurance,review).reason : '连接待核实'
    const text='当前仅展示候选：'+why
    if (reason.textContent !== text) reason.textContent = text
  }
  refreshReviewControls()
}
function executionProfileSelect(label) {
  const choice = field(label,'select')
  for (const p of snapshot.profiles) {
    const option = new Option(profileName(p),p.id)
    option.disabled = snapshot.plugins.some(plugin => plugin.id === p.adapter && !plugin.enabled)
    choice.control.add(option)
  }
  const saved = snapshot.project.defaultProfileId
  const preferred = [...choice.control.options].find(o => o.value === saved && !o.disabled)
    || [...choice.control.options].find(o => !o.disabled)
  choice.control.value = preferred?.value || ''
  return choice
}
function relayAvailable(task, runs) {
  return task?.status === 'blocked' && runs[0]?.status === 'quota_blocked'
}
function relayCandidates(task, run) {
  const original = run?.profile?.id ?? task.profileId
  const enabled = adapter => (snapshot.plugins || []).some(plugin => plugin.id === adapter && plugin.enabled === true)
  const others = snapshot.profiles.filter(profile => profile.id !== original && enabled(profile.adapter))
  const preferred = others.find(profile => profile.id === snapshot.project.defaultProfileId)
  return preferred ? [preferred, ...others.filter(profile => profile.id !== preferred.id)] : others
}
function openRelayDialog(task, run) {
  const original = run.profile ?? snapshot.profiles.find(profile => profile.id === task.profileId)
  // 提交弹窗打开时的版本；另一窗口取消或改单时由核心拒绝，旧弹窗不能复活工单。
  const expectedRevision = task.revision
  const nodes = [
    el('p','工单 · ' + (task.title || task.id),'text'),
    el('p','原执行 · ' + run.id + '（' + label(run.status) + '）','mono subtle'),
    facts([['原执行配置',profileName(original)],['原会话',run.sessionId],
      ['原隔离策略',isolationText(run.isolation)],
      ['原 Git 工作树',run.isolation === 'shared-readonly' ? '项目根（共享只读）' : run.cwd],
      ['原实际执行目录',run.workdir || run.cwd]])
  ]
  if (snapshot.project.draining || !Number.isSafeInteger(expectedRevision)) {
    nodes.push(el('p',snapshot.project.draining ? '项目正在收尾，取消收尾后可以接力。' : '尚未取得工单版本，请刷新后重试。','problem'))
    openDialog('换配置接力',nodes)
    return
  }
  const candidates = relayCandidates(task,run)
  if (!candidates.length) {
    nodes.push(el('p','没有其他已启用的执行配置。启用其他配置后可以接力。','problem'))
    openDialog('换配置接力',nodes)
    return
  }
  const choice = field('接力执行配置','select')
  for (const profile of candidates) choice.control.add(new Option(profileName(profile),profile.id))
  choice.control.value = candidates[0].id
  nodes.push(el('p',run.isolation === 'shared-readonly'
    ? '共享只读执行不从项目根带入未提交内容；新执行按所选配置和项目策略重新判定隔离方式。原会话仍可从执行记录中打开。'
    : '新执行会把已有改动带到独立工作树。原会话仍可从执行记录中打开。','text'),choice.wrap)
  openDialog('换配置接力',nodes,'确认接力',async () => {
    const current = taskById(task.id)
    const runs = taskRuns(task.id)
    if (!relayAvailable(current,runs)) throw Error('该工单当前不可换配置接力')
    if (snapshot.project.draining) throw Error('项目正在收尾，暂不能换配置接力')
    if (!relayCandidates(current,runs[0]).some(profile => profile.id === choice.control.value))
      throw Error('请选择其他已启用的执行配置')
    await writeTarget('task.dispatch',{id:task.id,profileId:choice.control.value,expectedRevision,expectedRunId:run.id})
  })
}
function projectSettings(unified = false) {
  if (!snapshot) return notify('等待项目连接')
  const scope = projectGeneration
  if (!fullSnapshot) return withFullSnapshot(scope,projectSettings)
  snapshot = fullSnapshot
  snapshotFull = true
  const profile = executionProfileSelect('新任务默认执行配置')
  const concurrency = field('最多同时执行的工单','input',String(snapshot.project.concurrency || 2))
  Object.assign(concurrency.control,{type:'number',min:'1',max:'8',required:true})
  const permission = field('项目权限上限','select')
  permission.control.add(new Option('允许工作区内修改','workspace-write'))
  permission.control.add(new Option('只读','read-only'))
  permission.control.value = snapshot.project.permissionMode || 'workspace-write'
  const shared = button('管理本机共享预设', () => {
    $('dialog').close()
    showPanel(boardProfiles.openProfiles)
  })
  const policy = button('运行与额度策略 · 自动送质量审查', () => {
    $('dialog').close()
    showPanel(boardRuntime.openPolicy)
  })
  const versions=el('p','桌面看板 '+(snapshot.project.desktopVersion||'较早版本')+' · 项目服务 '+(snapshot.project.serviceVersion||'较早版本'),'subtle')
  if (unified) {
    const ctx = panelContext()
    const basic = el('section')
    basic.append(profile.wrap,concurrency.wrap,permission.wrap,versions)
    const runtime = el('section')
    let savePolicy
    if (ctx.snapshot.project.policy && window.boardRuntime) {
      boardRuntime.openPolicy({...ctx,openDialog(_title,fields,_submit,save) {
        runtime.append(el('h3','运行与额度策略'),...fields)
        savePolicy = save
      }})
    }
    const history = el('details')
    history.append(el('summary','历史绑定与凭据'),button('管理绑定',() => leaveSettings(bind)),
      button('查看主控历史与凭据',() => leaveSettings(() => showPanel(boardSupervisor.openSupervisor))))
    let basicDirty = false, policyDirty = false
    for (const type of ['input','change']) {
      basic.addEventListener(type,() => { basicDirty = true })
      runtime.addEventListener(type,() => { policyDirty = true })
    }
    openDialog('项目与安全',[basic,runtime,history],'保存',async () => {
      if (basicDirty) {
        await ctx.call('project.settings',{defaultProfileId:profile.control.value,
          concurrency:Number(concurrency.control.value),permissionMode:permission.control.value})
        basicDirty = false
      }
      if (policyDirty) {
        await savePolicy()
        policyDirty = false
      }
    })
    return
  }
  openDialog('项目设置',[profile.wrap,concurrency.wrap,permission.wrap,
    el('p','共享预设只在显式保存时写入本机位置；选用后成为当前项目的独立配置，仍受项目权限上限约束。','subtle'),shared,policy,versions],'保存',() => api.call('project.settings',{
    defaultProfileId:profile.control.value,concurrency:Number(concurrency.control.value),permissionMode:permission.control.value
  }))
}
function supportsTaskMergeGate(version) {
  const match = typeof version === 'string' && /^(\d+)\.(\d+)\.\d+$/.exec(version)
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 1))
}
function createTask() {
  const title = field('任务标题'), prompt = field('任务说明','textarea'), acceptance = field('验收条件','textarea'), profile = executionProfileSelect('执行配置')
  const merge = field('单工单合入限制','select'), holdReason = field('暂缓合入原因（可选）')
  merge.control.add(new Option('默认按项目策略','project'))
  merge.control.add(new Option('需人工确认后再合入','manual'))
  merge.control.add(new Option('暂不自动合入','hold'))
  holdReason.control.required = false
  holdReason.control.maxLength = 500
  function showHoldReason() {
    const show = merge.control.value === 'hold'
    // Keep the optional field out of the tab sequence and payload unless held.
    holdReason.wrap.classList.toggle('field',show)
    holdReason.wrap.hidden = !show
    holdReason.control.disabled = !show
  }
  merge.control.addEventListener('change',showHoldReason)
  showHoldReason()
  const reason = el('p','使用项目默认配置','subtle')
  reason.setAttribute('aria-live','polite')
  let manual = false, version = 0, timer
  function recommend() {
    const generation=++version
    clearTimeout(timer)
    if(manual) return
    timer=setTimeout(async()=>{
      try {
        const selected=await api.call('routing.recommend',{title:title.control.value,prompt:prompt.control.value})
        if(generation!==version || manual || !reason.isConnected || !selected?.profileId) return
        profile.control.value=selected.profileId
        reason.textContent=selected.reason
      } catch(error) { if(generation===version && reason.isConnected) reason.textContent=error.message }
    },140)
  }
  profile.control.onchange=()=>{manual=true;version++;reason.textContent='已手动指定执行配置'}
  title.control.addEventListener('input',recommend)
  prompt.control.addEventListener('input',recommend)
  const checks = el('fieldset',null,'checks')
  checks.append(el('legend','前置任务（可多选）'))
  for (const t of snapshot.tasks) {
    const line = el('label'), input = el('input')
    input.type = 'checkbox'
    input.value = t.id
    line.append(input,document.createTextNode(' ' + t.title + ' · ' + label(t.status)))
    checks.append(line)
  }
  if (!snapshot.tasks.length) checks.append(el('span','暂无可选依赖','subtle'))
  if (!snapshot.profiles.length) profile.control.add(new Option('暂无执行配置',''))
  const scope = projectGeneration
  let submitted, confirmedNotice
  openDialog('新建任务',[title.wrap,prompt.wrap,acceptance.wrap,profile.wrap,reason,merge.wrap,holdReason.wrap,checks],'创建任务',async () => {
    if (!submitted) {
      const restriction = merge.control.value
      const manualAcceptance = restriction === 'manual', mergeHold = restriction === 'hold'
      const rawReason = holdReason.control.value
      if (restriction !== 'project' && !manualAcceptance && !mergeHold) throw Error('请选择有效的单工单合入限制')
      if ((manualAcceptance || mergeHold) && !supportsTaskMergeGate(snapshot?.project?.serviceVersion)) {
        throw Error('当前服务未确认支持单工单合入限制，未创建任务。请关闭旧服务、升级并重新连接。')
      }
      if (mergeHold && (rawReason.length > 500 || /[\x00-\x1f\x7f-\x9f]/.test(rawReason)))
        throw Error('暂缓合入原因须为 500 字以内且不含控制字符')
      const result = await api.call('task.create',{title:title.control.value.trim(),prompt:prompt.control.value.trim(),acceptance:acceptance.control.value.trim(),
        ...(manual ? {profileId:profile.control.value} : {}),dependencies:[...checks.querySelectorAll(':checked')].map(n => n.value),
        ...(manualAcceptance ? {manualAcceptance:true} : {}),
        ...(mergeHold ? {mergeHold:true,...(rawReason.trim() ? {reason:rawReason.trim()} : {})} : {})})
      if (scope !== projectGeneration || (!manualAcceptance && !mergeHold)) return
      submitted = {id:result?.id,manualAcceptance,mergeHold}
      for (const control of [title.control,prompt.control,acceptance.control,profile.control,merge.control,holdReason.control,
        ...checks.querySelectorAll('input')]) control.disabled = true
      $('dialog-actions').querySelector('button[type="submit"]').textContent = '重新核对限制'
    }
    const {id,manualAcceptance,mergeHold} = submitted
    let gate
    try { if (typeof id === 'string' && id) gate = (await api.call('task.details',{id}))?.mergeGate } catch {}
    if (scope !== projectGeneration) return
    if (!id || gate?.id !== id || gate.automatic !== false || gate.manualAcceptance !== manualAcceptance || gate.mergeHold !== mergeHold)
      throw Error('建单请求已返回，但未核实合入限制。请先查阅现有工单，不要重复建单或派发。')
    confirmedNotice = manualAcceptance ? '任务已创建，已确认需人工验收后再合入' : '任务已创建，已确认暂不自动合入'
  },false,{successMessage:() => confirmedNotice})
  recommend()
}
function bind() {
  if (!snapshot) return notify('等待项目连接')
  const scope = projectGeneration
  if (!fullSnapshot) return withFullSnapshot(scope,bind)
  snapshot = fullSnapshot
  snapshotFull = true
  const sup = snapshot.project.supervisor
  const threadId = typeof sup === 'string' ? sup : sup?.threadId
  const expectedBindingRevision = Number.isSafeInteger(sup?.revision) && sup.revision >= 0 ? sup.revision
    : typeof threadId === 'string' && threadId.trim() ? 0 : null
  const controlRevision = snapshot.project.supervisorControlRevision
  const thread = field('总控会话 ID','input',threadId || ''), harness = field('Harness','select')
  for (const item of snapshot.plugins) harness.control.add(new Option(item.title || item.id,item.id))
  harness.control.value = sup?.harness || 'codex'
  let pending
  openDialog('绑定项目总控',[thread.wrap,harness.wrap],'绑定', async () => {
    const enteredThread = thread.control.value.trim(), enteredHarness = harness.control.value.trim()
    if (!pending && (!enteredThread || !enteredHarness)) throw Error('请填写总控会话 ID 并选择 Harness')
    pending ??= {threadId:enteredThread,harness:enteredHarness,expectedBindingRevision,
      ...(Number.isSafeInteger(controlRevision) ? {expectedControlRevision:controlRevision} : {}),
      requestId:boardSupervisor.newRequestId()}
    thread.control.readOnly = true
    harness.control.disabled = true
    await writeTarget('project.bind',pending)
  }, false, {requireReadback:true})
}
const bridgeHealth = new Map(Object.entries({ok:'正常', no_record:'无会话费用记录', missing_service:'未配置费用服务', timeout:'读取超时',
  invalid_response:'费用数据无效', service_unavailable:'费用服务暂不可用', unavailable:'费用桥未就绪', read_failed:'费用读取失败',
  unsupported_method:'未提供查询接口', busy:'正在读取其他会话'}))
// The DSH adapter emits these public explanations. Other providers may include
// paths or credentials in a free-form diagnostic; textContent alone does not redact them.
const publicBridgeMessages = new Set(['DSH 费用桥尚未就绪，核心 SDK 可继续使用。','DSH 费用桥连接不可用，本轮费用未测。',
  'DSH 费用桥准备失败，已使用核心 SDK。','无法清理临时桥接 overlay。'])
const amountText = value => Number.isFinite(value?.amount) && value.currency ? value.amount + ' ' + value.currency : null
function costPanels() {
  const bridge = snapshot.bridge, panels = []
  const section = el('article',null,'plugin ao-insp-card')
  section.append(el('h3','实际费用与额度','ao-insp-card__copy'))
  const health = bridge?.health
  const rows = [['费用桥',bridge ? bridgeHealth.get(health) ?? '未知' : '未检测到报告']]
  if (typeof health === 'string' && health && health !== 'ok' && health !== 'no_record') {
    rows.push(['影响说明',health === 'missing_service'
      ? '未配置费用服务（missing_service），未采集到的费用与余额为未知，不影响任务执行。'
      : '费用桥未能确认本轮读数；未采集到的费用与余额为未知，不影响任务执行。若持续出现，请检查费用桥配置。'])
    if (typeof bridge.message === 'string' && bridge.message.trim()) {
      rows.push(['费用桥诊断',publicBridgeMessages.has(bridge.message) ? bridge.message : '已收到其他诊断，原文已隐藏。'])
    }
  }
  rows.push(['桥接会话费用',amountText(bridge?.cost) || '未知'],['账户余额',amountText(bridge?.balance) || '未知'])
  if (bridge?.cost) rows.push(['计费会话',bridge.cost.sessionId],['费用来源',bridge.cost.source])
  if (amountText(bridge?.balance)) {
    rows.push(['余额来源',bridge.balance.source],['余额更新时间',clock(bridge.balance.fetchedAt)])
  }
  if (bridge?.observedAt) rows.push(['采集时间',clock(bridge.observedAt)])
  const details = facts(rows)
  details.classList.add('ao-insp-kv')
  section.append(details)
  panels.push(section)
  const usage = snapshot.usage || {}, quota = snapshot.quota || {}
  for (const id of new Set([...Object.keys(usage),...Object.keys(quota)])) {
    const u = usage[id] || {}, q = quota[id] || {}
    const panel = el('article',null,'plugin')
    panel.append(el('h3',profileName(snapshot.profiles.find(p => p.id === id) ?? {id})))
    const list = [['实际费用',amountText(u.cost) || amountText(u) || '未知']]
    const balance = amountText(q.balance) || (Number.isFinite(q.balance) && q.currency ? q.balance + ' ' + q.currency : '未知')
    list.push(['余额',balance])
    if (Number.isFinite(q.fetchedAt)) list.push(['余额更新时间',clock(q.fetchedAt)])
    if (u.source) list.push(['来源',u.source])
    for (const [k,desc] of [['inputTokens','输入 Token'],['outputTokens','输出 Token'],['totalTokens','合计 Token'],['cachedInputTokens','缓存输入 Token'],['reasoningOutputTokens','推理 Token']]) {
      if (Number.isFinite(u[k])) list.push([desc,u[k]])
    }
    if (Number.isFinite(q.usedPercent)) list.push(['窗口额度已用',q.usedPercent + '%'])
    if (Number.isFinite(q.remaining)) list.push(['剩余额度',[q.remaining,q.unit].filter(v => v != null).join(' ')])
    const reset = q.resetsAt ?? q.resetAt
    if (reset != null) list.push(['额度重置',clock(typeof reset === 'number' && reset < 1e12 ? reset*1000 : reset)])
    if (q.message) list.push(['额度报告',q.message])
    if (q.at) list.push(['额度采集',clock(q.at)])
    if (u.at) list.push(['用量采集',clock(u.at)])
    panel.append(facts(list))
    panels.push(panel)
  }
  return panels
}
function diagnostic(item, fallback) {
  const name = item.plugin || item.id || fallback
  const warning = item.level === 'warning' || item.level === 'error' || !!item.code
  const p = el('p',[name,item.message || item.code].filter(Boolean).join(' · '),warning ? 'problem' : 'subtle')
  if (warning && name && !/更新.*关闭|关闭.*更新/.test(p.textContent)) p.append(document.createTextNode('。可更新或手动关闭 ' + name + '。'))
  return p
}
async function pluginAction(action,message) {
  const scope = projectGeneration
  const changed = await perform(action,message)
  if (!changed || scope !== projectGeneration || !workspaceActive) return changed
  if (!snapshotFull) {
    try { await refreshClassic(true) }
    catch (error) { notify('插件配置已更新，但读取完整快照失败 · ' + error.message); return changed }
  }
  if (scope === projectGeneration && $('dialog').open && activeModal === '插件与费用') renderPlugins()
  return changed
}
function renderPlugins() {
  const panels = snapshot.plugins.map(p => {
    const block = el('article',null,'plugin')
    block.append(el('h3',p.title || p.id), el('p',[p.enabled ? '已启用' : '未启用', p.available ? '可用' : '不可用', p.message].filter(Boolean).join(' · '),'subtle'))
    const caps = p.capabilities || {}
    const entries = Array.isArray(caps) ? caps.map(k => [typeof k === 'string' ? k : show(k),true]) : Object.entries(caps)
    const display = v => typeof v === 'boolean' ? (v ? '支持' : '不支持') : show(v)
    const cost = entries.filter(([k]) => /cost|quota|usage|billing|balance|费用|额度/i.test(k))
    block.append(facts([['费用 / 额度能力',cost.map(([k,v]) => k + ' · ' + display(v)).join('，') || '未提供'],
      ...entries.filter(e => !cost.includes(e)).map(([k,v]) => [k, display(v)])]))
    for (const d of p.diagnostics || []) block.append(diagnostic(d,p.title || p.id))
    if (p.enabled && !p.available && p.message !== '待检测') block.append(el('p','可更新或关闭 ' + (p.title || p.id) + ' 后重新检测。','problem'))
    {
      const displayName=p.id==='opencodex'?'OpenCodex':p.title||p.id
      const toggle = button((p.enabled?'关闭 ':'启用 ')+displayName,() => pluginAction(() => api.call('plugins.set',{id:p.id,enabled:!p.enabled}),'已更新后续运行的插件配置'))
      toggle.disabled = busy || !connected
      block.append(toggle)
    }
    return block
  })
  const refreshButton = button('重新检测插件', () => pluginAction(() => api.call('plugins.refresh'), '插件检测完成'))
  refreshButton.disabled = busy || !connected
  const warnings = [...(snapshot.bridge?.warnings || []),...(snapshot.diagnostics || [])].map(d => diagnostic(d,''))
  openDialog('插件与费用',[...costPanels(),...warnings,...panels, refreshButton])
}
function plugins() {
  if (!snapshot) return notify('等待项目连接')
  const scope = projectGeneration
  if (!fullSnapshot) return withFullSnapshot(scope,plugins)
  snapshot = fullSnapshot
  snapshotFull = true
  renderPlugins()
}
$('create').onclick = createTask
const checkedQuotaNotices=new Set()
async function showQuotaNotice() {
  if(!snapshot?.project?.policy?.monitorQuota || !connected || busy || $('dialog').open || !window.boardRuntime) return
  const candidate=snapshot.tasks.filter(t=>t.status==='blocked').map(task=>({task,run:taskRuns(task.id)[0]}))
    .find(({run})=>run?.status==='quota_blocked'&&!checkedQuotaNotices.has(run.id))
  if(!candidate) return
  const {task,run}=candidate
  checkedQuotaNotices.add(run.id)
  try {
    const scope = projectGeneration
    const answer=await api.call('quota.claim',{id:run.id})
    if(scope === projectGeneration && answer?.claimed && !$('dialog').open && !busy && taskById(task.id)?.status==='blocked') {
      boardRuntime.openQuota(panelContext(),task,run,openRelayDialog)
    }
  } catch {checkedQuotaNotices.delete(run.id)}
}
function panelContext(liveAssurance = false) {
  const scope = projectGeneration
  const cleanupScope = cleanupGeneration
  const current = () => scope === projectGeneration && workspaceActive
  const guard = fn => (...args) => {if (current()) return fn(...args)}
  return {get snapshot(){return current() ? (liveAssurance && workspace?.modern ? snapshot : fullSnapshot) : undefined},
    get connected(){return current() && connected},
    cleanupCurrent:node=>current() && cleanupScope===cleanupGeneration && connected && !busy && node.isConnected && $('dialog').open,
    ...(liveAssurance ? {openDelivery:guard(reviewTask),
      ...(typeof api.copyText === 'function' ? {copyText:guard(text=>api.copyText(text))} : {})} : {}),
    openDialog:guard(openDialog),notify:guard(notify),selectTask:guard(selectTask),
    async refresh() {
      if (!current()) return
      if (liveAssurance && workspace?.modern) {
        await workspace.refreshAfterWrite()
        if (!current() || !connected) throw Error('未能核实最新工单状态')
        return snapshot
      }
      const fresh = await refreshClassic(true)
      if (scope !== projectGeneration || !workspaceActive) return
      if (workspace?.modern) void workspace.refresh()
      return fresh
    },
    async call(method,params) {
      if (!current()) throw Error('项目已切换')
      const result = await checkedLongCall(method,params)
      if (!current()) throw Error('项目已切换')
      return result
    },
    selectRun:guard(selectTask),
    openApprovals:() => {
      if (!current()) return
      if (!connected) return notify('等待项目连接')
      if (busy) return notify('正在处理其他操作')
      if (workspace?.enabled) return workspace.openInbox()
      if (typeof openInbox !== 'function') return notify('审批面板未加载')
      openInbox()
    },
    openSupervisor:guard(openSupervisorTarget)}
}
async function openSupervisorTarget(selector) {
  const scope = projectGeneration
  const target = await api.openSupervisor(selector)
  if (scope === projectGeneration && target?.kind === 'run') await showHistory({id:target.runId})
  return target
}
function withFullSnapshot(scope,open) {
  if (fullSnapshot) return open()
  return (async () => {
    try { await refreshClassic(true) }
    catch (error) {
      if (scope === projectGeneration) notify('未能读取完整项目快照 · ' + error.message)
      return
    }
    if (scope !== projectGeneration || !workspaceActive) return
    if (!connected || !fullSnapshot)
      return notify('未能读取完整项目快照，请稍后重试')
    try { await open() } catch (error) { if (scope === projectGeneration) notify(error.message) }
  })()
}
function showPanel(open,...args) {
  if(!snapshot || !connected) return notify('等待项目连接')
  const scope = projectGeneration
  const liveAssurance = open === window.boardAssurance?.openAssurance
  if (!fullSnapshot && !(liveAssurance && workspace?.modern)) return withFullSnapshot(scope,() => showPanel(open,...args))
  const ctx = panelContext(liveAssurance)
  Promise.resolve().then(()=> {
    if (scope !== projectGeneration || !workspaceActive) return
    const panel = open(ctx,...args)
    if (open === window.boardSupervisor?.openSupervisor && panel) {
      // Share the current project facts; no task or session history is sent to the clipboard.
      const current = () => scope === projectGeneration && workspaceActive && panel.isConnected && $('dialog').open
      return import('./views/workbench-view.js').then(({createExternalSupervisorGuide}) => {
        if (!current()) return
        const copy = typeof api.copyText === 'function' ? text => {
          if (!current()) throw Error('项目已切换')
          return api.copyText(text)
        } : undefined
        panel.before(createExternalSupervisorGuide(document, ctx.snapshot?.project?.path, copy, {project:snapshot?.project,getProject:()=>current()&&connected?snapshot?.project:null}))
      })
    }
    return panel
  }).catch(e=>{if (scope === projectGeneration) notify(e.message)})
}
function openSidebarAction(actionId) {
  const handlers = {
    architecture: () => showPanel(boardArchitecture.openArchitecture),
    assurance: () => showPanel(boardAssurance.openAssurance, taskById(selected)),
    worktrees: () => showPanel(async ctx => {
      const message = el('p', '正在读取项目 Git 工作树…', 'subtle')
      ctx.openDialog('工作树清单', [message])
      const inventory = await ctx.call('worktree.inventory', {})
      if (message.isConnected && $('dialog').open) boardWorktrees.openWorktrees(ctx, inventory)
    }),
    'supervisor-panel': () => showPanel(boardSupervisor.openSupervisor),
    documents: () => showPanel(boardDocuments.openDocuments),
    advisor: () => showPanel(boardAdvisor.openAdvisor),
    profiles: () => openSettings('profiles'),
    settings: () => openSettings('settings'),
    plugins: () => openSettings('plugins'),
  }
  handlers[actionId]?.()
}
function openWorkbenchPanel(kind, taskId) {
  if (kind === 'assurance') {
    showPanel(boardAssurance.openAssurance, taskById(taskId))
  } else if (kind === 'relay') {
    const t = taskById(taskId), runs = taskRuns(taskId)
    if (t && runs[0] && relayAvailable(t, runs)) openRelayDialog(t, runs[0])
    else notify('该工单当前不可换配置接力')
  }
}
$('architecture').onclick = () => showPanel(boardArchitecture.openArchitecture)
$('milestones').onclick = () => showPanel(boardMilestones.openMilestones)
$('assurance').onclick = () => showPanel(boardAssurance.openAssurance,taskById(selected))
$('advisor').onclick = () => showPanel(boardAdvisor.openAdvisor)
$('worktrees').onclick = () => showPanel(async ctx=>{
  const message=el('p','正在读取项目 Git 工作树…','subtle')
  ctx.openDialog('工作树清单',[message])
  const inventory=await ctx.call('worktree.inventory',{})
  if(message.isConnected && $('dialog').open)boardWorktrees.openWorktrees(ctx,inventory)
})
$('supervisor-panel').onclick = () => showPanel(boardSupervisor.openSupervisor)
$('supervisor-wake').onclick = () => showPanel(boardSupervisorWake.openWake)
$('watchdog').onclick = () => showPanel(boardWatchdog.openWatchdog)
$('documents').onclick = () => showPanel(boardDocuments.openDocuments)
$('profiles').onclick = () => showPanel(boardProfiles.openProfiles)
$('runtime-policy').onclick = () => showPanel(boardRuntime.openPolicy)
$('cost-budget').onclick = () => showPanel(ctx=>boardCostBudget.openCostBudget(ctx,selected?{taskId:selected}:{}))
$('dependencies').onclick = openDependencyGraph
$('settings').onclick = () => projectSettings()
$('review-only').onclick = () => {
  $('review-only').setAttribute('aria-pressed', String(taskFilter.toggle()))
  queueKey = undefined
  render()
}
$('bind').onclick = bind
$('plugins').onclick = plugins
$('open-supervisor').onclick = () => {
  const project = snapshot.project
  openSupervisorTarget({expectedBindingRevision:project.supervisor?.revision ?? 0,
    expectedControlRevision:project.supervisorControlRevision}).catch(error => notify(error.message))
}
$('cancel-drain').onclick = () => perform(() => api.call('shutdown.cancel'), '已恢复派发')
$('new-window').onclick = () => perform(() => api.newWindow())
document.querySelector('[data-dismiss]').onclick = () => { if (!busy) settingsTab ? leaveSettings() : $('dialog').close() }
$('dialog').addEventListener('cancel',event => { if (!canLeaveSettings()) event.preventDefault() })
$('form').onsubmit = async event => {
  event.preventDefault()
  if (!modalAction || busy) return
  invalidateWorktreePanel()
  busy = true
  const scope = projectGeneration
  const buttons = [...$('form').querySelectorAll('button')]
  buttons.forEach(b => { b.disabled = true })
  try {
    await modalAction()
    if (scope !== projectGeneration) return
    await freshAfterWrite()
    if (scope !== projectGeneration) return
    if (modalRequiresReadback && !connected) throw Error('绑定请求已确认，回读失败。可重试原请求')
    $('dialog').close()
    notify(modalSuccessMessage?.() ?? '操作已提交')
  } catch (error) {
    if (scope === projectGeneration) {
      if (transportTimeout(error) || transportDisconnect(error)) {
        const message = error.message ?? ''
        const id = message.match(/操作 ID[：:]\s*([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?![\da-f-])/i)?.[1]
        const previous = /未发送新请求/.test(message) ? '未发送新请求。'
          : /服务端可能仍在处理/.test(message) ? '服务端可能仍在处理。' : ''
        showFormError(previous + (id ? '操作 ID：'+id+'。' : '') + '操作结果未确认。请先刷新核对实际状态，勿盲目重投。')
      } else showFormError(error.message)
    }
  } finally {
    if (scope === projectGeneration) {
      busy = false
      buttons.forEach(b => { b.disabled = false })
      render()
    }
  }
}
async function pollLegacy() {
  const scope = projectGeneration
  await refreshClassic()
  if (workspaceActive && scope === projectGeneration) legacyTimer = setTimeout(pollLegacy,1500)
}

async function setWorkbenchActive(active) {
  if (workspaceActive === active) return
  workspaceActive = active
  const scope = ++projectGeneration
  if (!active) {
    clearTimeout(legacyTimer)
    workspace?.reset()
    settingsTab = undefined
    settingsEpoch++
    clearTimeout(copyTimer)
    if ($('topbar-open-supervisor-label')) $('topbar-open-supervisor-label').textContent = '复制主控启动指令'
    snapshot = selected = selectedRun = inFlight = undefined
    snapshotFull = false
    fullSnapshot = undefined
    connected = busy = false
    syncIssue = null
    syncPaused = false
    supervisorRead = null
    detailKey = queueKey = pluginKey = dependencyKey = undefined
    if ($('dialog').open) $('dialog').close()
    $('fields').replaceChildren()
    $('notice').hidden = $('problem').hidden = $('drain').hidden = true
    for (const id of ['task-list','detail','metrics','milestone-summary']) $(id).replaceChildren()
    $('recent-acceptance').hidden = $('open-supervisor').hidden = true
    if ($('topbar-open-supervisor')) $('topbar-open-supervisor').hidden = true
    $('supervisor').textContent = ''
    $('project-name').textContent = '连接项目中…'
    $('project-path').textContent = ''
    $('connection').textContent = '正在连接'
    $('connection').classList.remove('online')
    $('approvals').disabled = true
    updateApprovalCount(0)
    checkedQuotaNotices.clear()
    interventions = []
    inboxKey = undefined
    approvalSelection.clear()
    approvalResults.clear()
    if (!window.projects) {
      if ($('workbench')) $('workbench').dataset.legacy = 'true'
      if ($('m11-classic')) $('m11-classic').hidden = false
      if ($('m11-refresh')) $('m11-refresh').hidden = true
    }
    if ($('review-only').getAttribute('aria-pressed') === 'true') {
      taskFilter.toggle()
      $('review-only').setAttribute('aria-pressed','false')
    }
    render()
    return
  }
  syncState = ''
  renderSync('connecting')
  // The legacy preload has no project lifecycle API.
  if (!window.projects) {
    if ($('workbench')) $('workbench').dataset.legacy = 'true'
    if ($('m11-classic')) $('m11-classic').hidden = false
    if ($('m11-refresh')) $('m11-refresh').hidden = true
    return pollLegacy()
  }
  try {
    if (!workspace) {
      const {createM11Workspace} = await import('./m11-workspace.js')
      if (!workspaceActive || scope !== projectGeneration) return
      workspace = createM11Workspace({call:readWorkbench,
        onSummary:useSummary,onError:refreshError,onRecovered:()=>{
          setConnection()
          syncSupervisorStatus(snapshot,true)
          syncConnectionControls()
        },onLegacy:pollLegacy,onClassic:refreshClassic,
        onOpenHistory:id=>showHistory({id}),onCreateTask:createTask,
        onSidebarAction:openSidebarAction,onOpenPanel:openWorkbenchPanel,onCopyGuide:copyGuide,
        onOpenSupervisor:(project,link)=>{
          const target=project ?? snapshot?.project
          if(!target)return
          openSupervisorTarget({expectedBindingRevision:target.supervisor?.revision ?? 0,
            ...(target.supervisor?.threadId == null ? {expectedExternalThreadId:link.slice('codex://threads/'.length)} : {}),
            expectedControlRevision:target.supervisorControlRevision}).catch(error=>notify(error.message))
        }})
    }
    await workspace.start()
  } catch (error) {
    if (workspaceActive && scope === projectGeneration) refreshError(error)
  }
}

$('m11-refresh')?.addEventListener('click',() => {
  if (workspace?.modern) syncSupervisorStatus(snapshot,true)
})
document.addEventListener('ao:workbench',event => void setWorkbenchActive(event.detail))
render()
