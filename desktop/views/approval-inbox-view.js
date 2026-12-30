import {node, textValue, rows, hasText} from './task-detail-drawer.js'
import {statusKey, statusLabel} from '../status-map.js'
import {makeNode, glyph, viewButton, pill, tag, windowFrame, duration, timeLabel} from './watchdog-view.js'

const pageSize = 50, maxPages = 4, historyLimit = 100, classificationTaskLimit = 8
const origins = new Map([['approval','approval'],['run.approval','approval'],
  ['user_input','user_input'],['run.user_input','user_input']])
const terminals = new Map([['user.answered','已回答'],['request.expired','已过期'],
  ['request.cancelled','已取消'],['request.resolved','已解决']])
const decisions = new Map([['accept','允许一次'],['allowed-once','允许一次'],['acceptForSession','本会话允许'],
  ['decline','拒绝'],['rejected','拒绝'],['cancel','取消'],['cancelled','取消']])
const allowDecisions = new Set(['accept','allowed-once','acceptForSession'])
const filters = [['all','全部'],['approval','仅审批'],['user_input','仅提问'],['terminal','已失效']]
const liveStates = new Set(['running','waiting_user','waiting_input'])
const id = value => hasText(value) || Number.isSafeInteger(value) ? String(value) : null
const reqId = req => id(req?.requestId ?? req?.id)
const kind = k => k === 'approval' || k === 'user_input' ? k : 'unknown'
const choices = req => (rows(req?.decisions).length ? req.decisions : rows(req?.options)).filter(hasText)
const keyOf = (taskId, runId, requestId) => JSON.stringify([taskId,runId,requestId])
const seq = value => Number.isSafeInteger(value) && value > 0
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]])) : item)
const turn = run => run?.nativeTurnId ?? null

function terminalIds(event) {
  const resolved = id(event?.data?.resolvedRequestId)
  const requested = terminals.has(event?.type) ? reqId(event.data) : null
  return [...new Set([resolved, requested].filter(x => x !== null))]
}
function lifecycle(item, events) {
  let origin, terminal
  for (const e of events) {
    if (!seq(e?.seq) || e.runId !== item.runId || (e.taskId !== item.taskId &&
      !(e.taskId == null && item.run?.taskId === item.taskId))) continue
    if (origins.has(e.type) && reqId(e.data) === item.requestId && (!origin || origin.seq < e.seq)) origin = e
    if (terminalIds(e).includes(item.requestId) && (!terminal || terminal.seq < e.seq)) terminal = e
  }
  const originSeq = origin?.seq ?? (seq(item.req?.originSeq) ? item.req.originSeq : null)
  if (terminal && originSeq !== null && terminal.seq < originSeq) terminal = undefined
  return {origin, originSeq, terminal}
}
function permission(run, project) {
  if (project?.permissionMode === 'read-only' || run?.profile?.permissionMode === 'read-only') return 'read-only'
  return run?.profile?.permissionMode === 'workspace-write' && project?.permissionMode === 'workspace-write'
    ? 'workspace-write' : 'unknown'
}
function model(task, run, req, events, project, complete) {
  const item = {task, run, req, taskId:task.id, runId:run.id, requestId:reqId(req)}
  item.key = keyOf(item.taskId,item.runId,item.requestId)
  const {origin, originSeq, terminal} = lifecycle(item,events)
  const expired = req.expired === true || origin?.data?.expired === true
  const drift = [req.nativeTurnId,origin?.data?.nativeTurnId].some(x => x != null && x !== turn(run))
  item.originSeq = originSeq
  item.kind = kind(req.kind)
  if (item.kind === 'unknown' && origin) item.kind = origins.get(origin.type)
  item.question = req.question ?? origin?.data?.question ?? origin?.message ?? origin?.messagePreview
  item.requestedAt = req.requestedAt ?? req.createdAt ?? origin?.at
  item.terminalSeq = terminal?.seq ?? null
  item.terminal = Boolean(terminal || expired || drift || (run.live === false && !liveStates.has(run.status)))
  item.reason = terminal ? terminals.get(terminal.type) ?? '已解决' : expired ? '已过期' :
    drift ? '原生回合已变化' : item.terminal ? '执行已结束' : ''
  item.permission = permission(run,project)
  item.verified = Boolean(complete && !item.terminal && item.kind !== 'unknown' && run.live === true &&
    liveStates.has(run.status) && req.answerable !== false)
  return item
}
function validValue(item,value,cancel = false) {
  if (!item?.verified) return false
  if (cancel) return item.kind === 'user_input' && item.req.hasStagedApproval === true
  if (!hasText(value)) return false
  const options = choices(item.req)
  if (item.kind === 'user_input') return !options.length || options.includes(value)
  const decision = decisions.get(value)
  return item.kind === 'approval' && Boolean(decision) && options.includes(value) &&
    (!allowDecisions.has(value) || item.permission === 'workspace-write')
}
function stamp(item) {
  const {kind:_, ...payload} = item.req
  return stable([item.key,payload,item.question,item.kind,item.originSeq,item.task.revision,item.run.status,
    item.run.sessionId,turn(item.run),item.run.cwd,item.run.profile?.id,item.run.profile?.revision,item.permission])
}
function summaryModel(input,cursor = input?.cursor) {
  if (!hasText(input?.epoch) || !Number.isSafeInteger(input.highWaterSeq) || input.highWaterSeq < 0 ||
      !Array.isArray(input.tasks) || !Array.isArray(input.runs) || !Array.isArray(input.pendingRequests)) throw Error()
  return {epoch:input.epoch,highWaterSeq:input.highWaterSeq,cursor,project:input.project,
    tasks:input.tasks,runs:input.runs,pendingRequests:input.pendingRequests,events:rows(input.recentEvents)}
}
function patchRows(previous,changed,removed) {
  const out = new Map(previous.map(item => [item.id,item]))
  for (const key of rows(removed)) out.delete(key)
  for (const row of rows(changed)) if (hasText(row?.id)) out.set(row.id,row)
  return [...out.values()]
}
function mergeDelta(previous,change) {
  if (change?.mode === 'full_rebuild') return summaryModel(change.summary,change.nextCursor)
  if (!previous || change?.mode !== 'delta' || change.epoch !== previous.epoch || change.fromSeq !== previous.highWaterSeq ||
      !Number.isSafeInteger(change.highWaterSeq) || change.highWaterSeq < change.fromSeq) throw Error()
  if (change.unchanged === true) {
    if (change.highWaterSeq !== change.fromSeq) throw Error()
    return {...previous,cursor:change.nextCursor ?? previous.cursor}
  }
  if (!Array.isArray(change.pendingRequests)) throw Error()
  const bySeq = new Map([...previous.events,...rows(change.newEvents),...rows(change.changedRecentEvents)]
    .filter(e => seq(e?.seq)).map(e => [e.seq,e]))
  return {epoch:change.epoch,highWaterSeq:change.highWaterSeq,cursor:change.nextCursor,
    project:change.meta?.project ?? previous.project,tasks:patchRows(previous.tasks,change.changedTasks,change.removedTaskIds),
    runs:patchRows(previous.runs,change.changedRuns,change.removedRunIds),pendingRequests:change.pendingRequests,
    events:[...bySeq.values()].sort((a,b) => a.seq - b.seq)}
}
const scope = snapshot => stable([snapshot.epoch,snapshot.project?.id ?? null,snapshot.project?.path ?? null])
function summaryModels(snapshot) {
  const runs = new Map(snapshot.runs.map(run => [run?.id,run]))
  const tasks = new Map(snapshot.tasks.map(task => [task?.id,task]))
  const out = new Map()
  for (const req of snapshot.pendingRequests) {
    const run = runs.get(req?.runId), task = tasks.get(req?.taskId)
    if (!task || run?.taskId !== task.id || !hasText(task.id) || !hasText(run.id) || reqId(req) === null) continue
    const item = model(task,run,req,snapshot.events,snapshot.project,false)
    out.set(item.key,item)
  }
  // History is evidence-based and read-only, even after the pending row is removed.
  for (const e of snapshot.events) {
    const run = runs.get(e?.runId), task = tasks.get(e?.taskId ?? run?.taskId)
    if (!task || run?.taskId !== task.id) continue
    for (const requestId of terminalIds(e)) {
      const key = keyOf(task.id,run.id,requestId)
      if (out.has(key)) continue
      const item = model(task,run,{requestId},snapshot.events,snapshot.project,false)
      if (item.terminalSeq !== null) out.set(key,item)
    }
  }
  return out
}
function findRequest(detail,item) {
  if (detail?.task?.id !== item.taskId || !Array.isArray(detail.runs)) return null
  const run = detail.runs.find(r => r?.id === item.runId && r.taskId === item.taskId)
  if (!run) return null
  const candidates = Array.isArray(run.pendingRequests) ? run.pendingRequests : rows(detail.pendingRequests)
    .filter(req => req?.runId === item.runId && req.taskId === item.taskId)
  const matches = candidates.filter(req => reqId(req) === item.requestId &&
    (req.runId == null || req.runId === item.runId) && (req.taskId == null || req.taskId === item.taskId))
  return matches.length === 1 ? {task:detail.task,run,req:matches[0]} : null
}
function roster(row) {
  if (!row) return null
  const {kind:_,...req} = row.req
  return stable([req,row.task.revision,row.run.live,row.run.status,row.run.sessionId,turn(row.run),
    row.run.cwd,row.run.profile?.id,row.run.profile?.revision,row.run.profile?.permissionMode])
}
async function loadModel(call,item,snapshot,current,readPage = params => call('snapshot.taskDetail',params)) {
  let page = await readPage({id:item.taskId,limit:pageSize})
  if (!current()) return null
  const initialHead = page
  const first = findRequest(page,item)
  const closed = reason => ({...item,verified:false,terminal:true,reason})
  // Inconsistent reads fail closed for actions, but do not prove that the pending row ended.
  const unconfirmed = reason => ({...item,kind:'unknown',verified:false,terminal:false,reason,unconfirmed:true})
  if (!first) return closed('不再是这次执行的待处理请求')
  if (turn(item.run) !== turn(first.run)) return closed('原生回合已变化')
  const bySeq = new Map(snapshot.events.filter(e => seq(e?.seq)).map(e => [e.seq,e]))
  const base = {...item,...first}
  let before = Infinity, complete = false
  for (let n=0;n<maxPages;n++) {
    const info = page?.events, items = info?.items
    if (!Array.isArray(items) || items.length > pageSize || !items.every(e => seq(e?.seq) && e.seq < before)) break
    for (const e of items) bySeq.set(e.seq,e)
    const {originSeq} = lifecycle(base,bySeq.values())
    // A snapshot origin alone doesn't prove coverage between itself and HEAD.
    const oldest = items.length ? Math.min(...items.map(e => e.seq)) : Infinity
    if (info.hasMore === false || (seq(originSeq) && originSeq >= oldest)) {complete = true;break}
    if (info.hasMore !== true || info.nextBeforeSeq !== oldest || !seq(oldest) || n+1 === maxPages) break
    before = oldest
    page = await readPage({id:item.taskId,limit:pageSize,beforeSeq:before})
    if (!current()) return null
    const next = findRequest(page,item)
    if (!next || roster(next) !== roster(first) || kind(next.req.kind) !== kind(first.req.kind))
      return unconfirmed('请求内容或执行状态已变化')
  }
  // When older pages were needed, re-read the head page before granting any action.
  // A terminal event can be recorded during backwards paging without changing an old pending row.
  if (complete && before !== Infinity) {
    const head = await readPage({id:item.taskId,limit:pageSize},true)
    if (!current()) return null
    const newest = findRequest(head,item)
    const items = head?.events?.items
    if (!newest || roster(newest) !== roster(first) || kind(newest.req.kind) !== kind(first.req.kind) ||
        !Array.isArray(items) || items.length > pageSize || !items.every(e => seq(e?.seq))) {
      return unconfirmed('请求内容或执行状态已变化')
    }
    const initialItems = initialHead.events.items
    const hadMore = initialHead.events.hasMore
    const remainsCovered = head.events.hasMore === false || !hadMore ||
      items.some(event => initialItems.some(previous => previous.seq === event.seq))
    if (!remainsCovered) return unconfirmed('回溯期间快照已变化')
    for (const e of items) bySeq.set(e.seq,e)
  }
  const matched = model(first.task,first.run,first.req,bySeq.values(),snapshot.project,complete)
  if (kind(item.req.kind) !== 'unknown' && matched.kind !== kind(item.req.kind)) matched.verified = false
  return matched
}


let serial = 0
export function createApprovalInboxView({container,call,onSelectTask,onAction,embedded = false}) {
  const doc = container.ownerDocument, send = onAction ?? call
  const {root,top,body,foot} = windowFrame(doc,'审批与提问收件箱','bell','amber','inbox',embedded)
  const suffix = ++serial
  const marker = pill(doc,'unknown','等待收件箱快照'), sync = node(doc,'span','ao-text-meta ao-mono gov-inbox-sync')
  const refreshButton = viewButton(doc,'刷新',() => refresh(),{name:'rotate-ccw'})
  top.append(marker,sync,refreshButton)
  body.className += ' gov-inbox-body'
  const calm = node(doc,'section','gov-inbox-calm')
  calm.setAttribute('aria-label','收件箱已清空')
  const tabs = node(doc,'div','gov-filter-bar')
  tabs.setAttribute('role','group')
  tabs.setAttribute('aria-label','按请求类型筛选')
  const entries = node(doc,'div','gov-inbox-items')
  entries.setAttribute('role','listbox')
  entries.setAttribute('aria-label','收件箱请求条目')
  const listPane = makeNode(doc,'aside','gov-inbox-list-pane',[makeNode(doc,'div','gov-inbox-toolbar',[tabs,
    makeNode(doc,'p','gov-inbox-boundary ao-text-meta',[glyph(doc,'lock'),'命令放行仅支持逐项「允许一次」，绝不静默批量放行。'])
  ]),entries])
  const detail = node(doc,'section','gov-inbox-detail-pane')
  detail.setAttribute('aria-label','请求上下文与处理决策')
  detail.setAttribute('aria-live','polite')
  const split = makeNode(doc,'div','gov-inbox-split',[listPane,detail])
  body.append(calm,split)
  const summaryText = node(doc,'span')
  foot.append(summaryText,node(doc,'span',null,'决定校验：runId + requestId + 指纹'),
    node(doc,'span','ao-topbar__spacer'),node(doc,'span',null,'BatonOps · 调度 v1.0'))
  container.append(root)

  let snapshot, snapshotScope, modelByKey = new Map()
  const history = new Map()
  let classification, attempted = new Set()
  let filter = 'all', selected = null, selectedItem, loading = false, refreshing = false, busy = false
  let confirmation = null, destroyed = false, version = 0, readVersion = 0, notice = '', draft = ''
  const isKindFilter = () => filter === 'approval' || filter === 'user_input'
  const unclassified = item => !item.terminal && item.kind === 'unknown'
  const visible = () => [...modelByKey.values()].filter(item => filter === 'all' ||
    (filter === 'terminal' ? item.terminal : !item.terminal && (item.kind === filter || unclassified(item))))
  const hasSelection = () => visible().some(row => row.key === selected)
  function nextSelection() {
    const candidates = isKindFilter() ? visible().filter(item => !unclassified(item)) : visible()
    return candidates.find(item => item.key === selected)?.key ?? candidates[0]?.key
  }
  function setHistory(item) {
    if (!item?.terminal || (!seq(item.terminalSeq) && item.reason !== '已提交' && item.req.expired !== true)) return
    history.delete(item.key)
    history.set(item.key,item)
    while (history.size > historyLimit) history.delete(history.keys().next().value)
  }
  function rebuild(next) {
    const nextScope = scope(next)
    if (snapshot && nextScope === snapshotScope && next.highWaterSeq < snapshot.highWaterSeq) throw Error()
    if (nextScope !== snapshotScope) {
      history.clear()
      selected = null
      snapshotScope = nextScope
    }
    modelByKey = summaryModels(next)
    for (const row of modelByKey.values()) setHistory(row)
    for (const [key,terminal] of history) {
      const active = modelByKey.get(key)
      if (active && !active.terminal && seq(active.originSeq) && seq(terminal.terminalSeq) &&
        active.originSeq > terminal.terminalSeq) history.delete(key)
      else if (!active || !active.terminal) modelByKey.set(key,terminal)
    }
    snapshot = {...next,events:next.events.slice(-300)}
    classification = undefined;attempted = new Set()
  }

  function classifyPending() {
    if (destroyed || !snapshot || !isKindFilter()) return
    if (classification) return classification
    const groups = new Map()
    for (const item of modelByKey.values()) {
      if (!unclassified(item) || attempted.has(item.taskId)) continue
      if (!groups.has(item.taskId)) {
        if (groups.size === classificationTaskLimit) continue
        groups.set(item.taskId,[])
      }
      groups.get(item.taskId).push(item)
    }
    if (!groups.size) return
    const source = snapshot, revision = version
    const current = () => !destroyed && version === revision && snapshot === source
    for (const taskId of groups.keys()) attempted.add(taskId)
    const sweep = (async () => {
      // Share each task page among this task's pending requests. A final head
      // re-read has a separate key and can never reuse the initial head page.
      for (const items of groups.values()) {
        if (!current()) return
        const pages = new Map()
        const readPage = (params,recheck = false) => {
          const key = recheck ? 'recheck' : params.beforeSeq ?? 'head'
          if (!pages.has(key)) pages.set(key,Promise.resolve().then(() => {
            if (!current()) throw Error()
            return call('snapshot.taskDetail',params)
          }).then(page => {
            if (page?.task?.id !== params.id || !Array.isArray(page.runs)) throw Error()
            return page
          }))
          return pages.get(key)
        }
        await Promise.all(items.map(async item => {
          try {
            const resolved = await loadModel(call,item,source,current,readPage)
            if (!current() || modelByKey.get(item.key) !== item || !resolved || resolved.unconfirmed) return
            if (resolved.terminal || !unclassified(resolved)) {
              // This read is for the list only, not permission to send.
              modelByKey.set(item.key,{...resolved,verified:false});setHistory(resolved)
            }
          } catch { /* Keep unavailable or unresolved items visible and read-only. */ }
        }))
      }
      if (current()) renderList(listButtons.get(selected) === doc.activeElement)
    })()
    const done = sweep.finally(() => {if (classification === done) classification = undefined})
    classification = done
    return done
  }

  const labels = {approval:'命令审批',user_input:'普通提问',unknown:'请求类型未知 · 待核实'}
  const permissions = {'read-only':'只读','workspace-write':'工作区可写',unknown:'未知'}
  const field = (item,key) => item.req.request?.[key] ?? item.req[key]
  function mark(item,detailed = false) {
    const label = item.terminal ? '已失效 · '+(detailed ? '不可再发送' : '只读') :
      detailed && item.kind === 'approval' ? '危险 / 命令审批' :
        detailed && item.kind === 'user_input' ? '普通提问 · 人工答复' : labels[item.kind]
    const out = makeNode(doc,'span','gov-kind-pill',[glyph(doc,item.terminal ? 'slash' :
      item.kind === 'approval' ? 'hand' : item.kind === 'user_input' ? 'message' : 'help-circle'),label])
    out.dataset.kind = item.terminal ? 'terminal' : item.kind
    return out
  }
  function empty(parent,title,copy) {
    parent.append(makeNode(doc,'div','ao-empty',[glyph(doc,'shield-check','md'),
      node(doc,'p','ao-empty__title',title),node(doc,'p','ao-empty__text',copy)]))
  }
  function copyControl(label,raw) {
    if (!hasText(raw) || !doc.defaultView?.navigator?.clipboard?.writeText) return ''
    return viewButton(doc,label,async () => {
      try {await doc.defaultView.navigator.clipboard.writeText(textValue(raw));notice = '已复制。'}
      catch {notice = '无法复制。'}
      if (!destroyed) renderDetail()
    },{cls:'ao-btn ao-btn--ghost',name:'copy',size:'xs'})
  }
  async function switchFilter(next) {
    filter = next
    tabButtons.get(next)?.button.focus()
    const pending = classifyPending()
    if (pending) {
      // Reflect the new filter immediately, without enabling actions from the old detail.
      const read = ++readVersion
      selected = hasSelection() ? selected : null
      selectedItem = null;confirmation = null;draft = '';loading = Boolean(selected)
      renderList();renderDetail()
      await pending
      if (destroyed || readVersion !== read) return
    }
    await select(nextSelection())
  }
  const tabButtons = new Map()
  for (const [key,label] of filters) {
    const button = viewButton(doc,'',() => switchFilter(key),{cls:'ao-chip-btn'})
    button.dataset.inboxFilter = key
    const total = node(doc,'span','ao-count')
    if (key === 'approval' || key === 'user_input') total.dataset.tone = key === 'approval' ? 'amber' : 'accent'
    button.replaceChildren(node(doc,'span',null,label),total)
    tabButtons.set(key,{button,total})
    tabs.append(button)
  }
  const listButtons = new Map()
  entries.addEventListener('keydown',event => {
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
    const all = visible()
    if (!step || !all.length) return
    const current = all.findIndex(row => row.key === selected)
    const next = all[Math.max(0,Math.min(all.length-1,current+step))]
    event.preventDefault()
    select(next.key,true)
  })
  root.addEventListener('keydown',event => {
    if (event.key !== 'Escape' || !confirmation || busy) return
    const action = confirmation.label
    event.preventDefault()
    event.stopPropagation()
    confirmation = null
    renderDetail(action)
  })
  function renderList(focus = false) {
    const count = {all:modelByKey.size,approval:0,user_input:0,terminal:0,unknown:0}
    for (const item of modelByKey.values()) count[item.terminal ? 'terminal' : item.kind]++
    const active = count.approval+count.user_input+count.unknown
    marker.dataset.status = !snapshot ? 'unknown' : active ? 'approval' : 'done'
    marker.replaceChildren(node(doc,'span','ao-status__dot'),!snapshot ? (notice || '等待收件箱快照') :
      active ? active+' 项待人工核对' : '0 项待处理')
    sync.textContent = snapshot ? '快照 seq '+snapshot.highWaterSeq : '快照未确认'
    summaryText.textContent = snapshot ? (count.unknown ? '已核实审批 '+count.approval+
      ' · 已核实提问 '+count.user_input+' · 待核实 '+count.unknown :
      '待审批 '+count.approval+' · 待回答 '+count.user_input)+' · 终态只读 '+count.terminal : '待办状态未知'
    calm.hidden = !snapshot || active > 0 || filter === 'terminal'
    split.hidden = !calm.hidden
    calm.replaceChildren()
    if (!calm.hidden) {
      const actions = node(doc,'div','gov-calm-card__actions')
      if (count.terminal) actions.append(viewButton(doc,'查看终态只读历史',() => switchFilter('terminal'),{name:'clock'}))
      actions.append(viewButton(doc,'刷新收件箱',() => refresh(),{cls:'ao-btn ao-btn--primary',name:'rotate-ccw'}))
      calm.append(makeNode(doc,'div','gov-calm-card',[
        makeNode(doc,'span','gov-calm-card__icon',[glyph(doc,'shield-check','md')]),
        node(doc,'span','gov-eyebrow','INBOX CLEAR · ZERO PENDING'),
        node(doc,'h2','ao-text-page','当前没有待你审批或回答的请求'),
        node(doc,'p','ao-text-body','当前快照没有等待人工处理的请求。新请求随项目数据刷新出现。'),
        makeNode(doc,'div','gov-calm-card__facts',[tag(doc,'待处理审批 0','check-circle'),
          tag(doc,'待回答提问 0','message'),tag(doc,'批量放行保持禁用','lock')]),actions
      ]))
    }
    for (const [key,{button,total}] of tabButtons) {
      button.setAttribute('aria-pressed',String(filter === key))
      const uncertain = count.unknown && (key === 'approval' || key === 'user_input')
      total.textContent = uncertain ? (count[key] ? count[key]+' + 待核实' : '待核实') : String(count[key])
      total.hidden = !uncertain && count[key] === 0
    }
    listButtons.clear();entries.replaceChildren()
    const shown = visible(), focusKey = hasSelection() ? selected : shown[0]?.key
    for (const item of shown) {
      const rawCommand = field(item,'command')
      const button = viewButton(doc,'',() => select(item.key,true),{cls:'gov-inbox-row inbox-entry'})
      button.setAttribute('role','option')
      button.setAttribute('aria-selected',String(item.key === selected))
      button.tabIndex = item.key === focusKey ? 0 : -1
      button.dataset.kind = item.kind
      button.dataset.terminal = String(item.terminal)
      button.replaceChildren(makeNode(doc,'span','gov-inbox-row__top',[
        mark(item),node(doc,'span','gov-inbox-row__wait',item.terminal ? item.reason : '等待 '+duration(Date.now()-Date.parse(item.requestedAt)))
      ]),node(doc,'span','gov-inbox-row__title',textValue(item.question,'请求上下文未确认')))
      if (item.kind === 'approval' && hasText(rawCommand)) button.append(node(doc,'code','gov-inbox-row__cmd',textValue(rawCommand)))
      button.append(makeNode(doc,'span','gov-inbox-row__meta',[node(doc,'code',null,textValue(item.taskId)),
        node(doc,'span',null,textValue(item.runId)),node(doc,'span',null,permissions[item.permission])]))
      entries.append(button);listButtons.set(item.key,button)
    }
    if (!listButtons.size) empty(entries,'当前筛选下没有待处理条目','可切换「全部」或「已失效」查阅其他记录。')
    if (focus) listButtons.get(selected)?.focus()
  }


  function renderDetail(focusLabel) {
    detail.replaceChildren()
    const item = selectedItem ?? modelByKey.get(selected)
    if (!item) {
      empty(detail,notice || '选择左侧条目查看上下文','可使用键盘 ↑ / ↓ 逐项核对工单、命令与工作树路径。')
      return
    }
    const state = statusKey(item.task,item.run)
    detail.append(makeNode(doc,'header','gov-detail-head',[
      makeNode(doc,'div','gov-detail-head__badges',[mark(item,true),pill(doc,state,statusLabel(state)),
        tag(doc,'权限上限：'+permissions[item.permission],null,item.permission === 'workspace-write' ? 'amber' : undefined),
        node(doc,'span','ao-tag',textValue(item.requestId))]),
      node(doc,'h3','ao-text-section',textValue(item.question,'请求上下文未确认'))
    ]))
    const fact = (label,values,wide = false) => makeNode(doc,'div','gov-fact-cell'+(wide?' gov-fact-cell--wide':''),
      [node(doc,'dt',null,label),makeNode(doc,'dd',null,values)])
    const path = item.run.cwd ?? field(item,'cwd')
    detail.append(makeNode(doc,'dl','gov-detail-facts',[
      fact('归属工单',[node(doc,'code',null,textValue(item.taskId)),node(doc,'span',null,textValue(item.task.title))],true),
      fact('执行记录 Run',[node(doc,'code',null,textValue(item.runId)),
        node(doc,'span','ao-text-meta','（'+statusLabel(statusKey(item.run.status))+'）')]),
      fact('执行配置',[node(doc,'code',null,[item.run.profile?.name ?? item.run.profileId,item.run.adapter ?? item.run.profile?.adapter,
        item.run.reportedModel ?? item.run.profile?.model].filter(hasText).map(x => textValue(x)).join(' · ') || '未知')]),
      fact('请求时间',[node(doc,'span','ao-mono ao-num',timeLabel(item.requestedAt))]),
      fact('等待时长',[node(doc,'span','ao-mono ao-num',duration(Date.now()-Date.parse(item.requestedAt)))]),
      fact('工作树路径',[node(doc,'code',null,textValue(path)),copyControl('复制',path)],true)
    ]))
    const actionGroup = node(doc,'div','gov-action-group')
    const mainActions = node(doc,'div','gov-action-group')
    if (onSelectTask) actionGroup.append(viewButton(doc,item.terminal ? '定位工单（只读）' : '定位工单',
      () => onSelectTask(item.taskId),{cls:'ao-btn ao-btn--ghost',name:'external'}))
    actionGroup.append(node(doc,'span','ao-text-meta',item.terminal ? '终态只读记录' : '仅对当前请求生效，不会批量放行'))
    const footer = makeNode(doc,'footer','gov-action-foot',[actionGroup,mainActions])
    if (notice) {
      const message = node(doc,'p','ao-text-meta',notice)
      message.setAttribute('role','status');detail.append(message)
    }
    if (item.terminal) {
      const term = makeNode(doc,'section','gov-terminal-notice',[
        makeNode(doc,'div','gov-terminal-notice__head',[glyph(doc,'slash'),
          node(doc,'strong','ao-text-card',item.reason+' · 不可再发送')]),
        node(doc,'p','ao-text-body','原请求仅供核对，不可重复提交。')
      ])
      if (item.kind === 'approval' && hasText(field(item,'command'))) term.append(makeNode(doc,'div','gov-cmd-panel',[
        node(doc,'span','ao-text-meta','原请求命令'),node(doc,'pre',null,textValue(field(item,'command')))
      ]))
      term.setAttribute('aria-label','终态只读说明')
      detail.append(term,footer)
      return
    }
    if (loading || refreshing || !item.verified) {
      detail.append(node(doc,'p','ao-text-meta',loading || refreshing ? '正在核实请求和生命周期事件…' :
        '无法确认此请求仍可回答，保持只读。'),footer)
      return
    }
    const options = choices(item.req), stampAtRender = stamp(item)
    const start = (value,label,cancel = false) => {
      if (busy || refreshing || confirmation || selectedItem !== item || stamp(item) !== stampAtRender || !validValue(item,value,cancel)) return
      confirmation = {item,value,label,cancel,stamp:stampAtRender}
      notice = '';renderDetail('confirm')
    }
    const approval = item.kind === 'approval'
    const preview = field(item,'preview')
    if (approval) {
      const command = field(item,'command')
      const panel = makeNode(doc,'section','gov-approval-warn',[
        makeNode(doc,'div','gov-approval-warn__head',[glyph(doc,'alert-triangle'),
          makeNode(doc,'div',null,[node(doc,'strong','ao-text-card','危险 / 受限命令审批 · 请核对命令与工作树路径'),
            node(doc,'p','ao-text-meta',textValue(field(item,'reason')))])]),
        makeNode(doc,'div','gov-cmd-panel',[makeNode(doc,'div','gov-cmd-panel__head',[
          node(doc,'span','ao-text-meta','调用工具：'+textValue(field(item,'tool'))+' · 审批选项：'+
            options.map(x => textValue(x)).join(' / ')),copyControl('复制命令',command)
        ]),node(doc,'pre',null,textValue(command))]),
        makeNode(doc,'p','ao-approval__boundary',[glyph(doc,'lock'),
          item.permission === 'read-only' ? '只读权限上限：不可给予「允许一次」，可拒绝并通知 Worker。' :
            item.permission !== 'workspace-write' ? '权限上限未知，禁止给予「允许一次」。' :
              '不可批量放行：须逐项核对命令摘要与工作树路径。'])
      ])
      panel.setAttribute('aria-label','命令审批风险与详情')
      if (hasText(preview)) panel.append(node(doc,'pre','ao-text-meta',textValue(preview)))
      detail.append(panel)
      for (const value of options) {
        const label = decisions.get(value)
        if (!label) continue
        const isAllow = allowDecisions.has(value)
        const button = viewButton(doc,label,() => start(value,label),{name:isAllow ? 'check' : 'x',
          cls:value === 'acceptForSession' ? 'ao-btn' : isAllow ? 'ao-btn ao-btn--primary' : 'ao-btn ao-btn--danger'})
        button.disabled = busy || Boolean(confirmation) || !validValue(item,value)
        if (isAllow && !validValue(item,value)) button.title = '权限上限未允许写入操作'
        mainActions.append(button)
        if (focusLabel === label) button.focus()
      }
    } else {
      const box = makeNode(doc,'section','gov-input-box',[
        node(doc,'strong','ao-text-card','普通提问 · 请选择或填写回复'),
        node(doc,'pre','ao-text-meta',textValue(preview ?? field(item,'detail') ?? field(item,'reason'),'请核对后发送回答。'))
      ])
      let value = confirmation?.value ?? draft
      const answer = viewButton(doc,'发送回答',() => start(value,'发送回答'),{cls:'ao-btn ao-btn--primary',name:'arrow-right'})
      answer.disabled = busy || Boolean(confirmation) || !validValue(item,value)
      const changed = next => {value = next;draft = next;answer.disabled = busy || Boolean(confirmation) || !validValue(item,value)}
      if (options.length) {
        const group = node(doc,'div','gov-choice-list')
        group.setAttribute('role','group');group.setAttribute('aria-label','回复选项')
        for (const choice of options) {
          const control = node(doc,'input')
          control.type = 'radio';control.name = 'inbox-choice-'+suffix;control.value = choice
          control.checked = choice === value;control.disabled = busy || Boolean(confirmation)
          const label = makeNode(doc,'label','gov-choice-item',[control,node(doc,'span','gov-choice-item__copy',textValue(choice))])
          label.dataset.selected = String(control.checked)
          control.addEventListener('change',() => {
            if (!control.checked) return
            for (const row of group.children) row.dataset.selected = String(row === label)
            changed(choice)
          })
          group.append(label)
        }
        box.append(group)
      } else {
        const control = node(doc,'textarea','ao-input gov-answer-input')
        control.setAttribute('aria-label','回复内容')
        control.value = value;control.disabled = busy || Boolean(confirmation)
        control.addEventListener('input',() => changed(control.value.trim()))
        box.append(control)
      }
      detail.append(box);mainActions.append(answer)
      if (item.req.hasStagedApproval === true) {
        const label = '取消整批提问'
        const cancel = viewButton(doc,label,() => start(undefined,label,true),{name:'x',cls:'ao-btn ao-btn--danger'})
        cancel.disabled = busy || Boolean(confirmation) || !validValue(item,undefined,true)
        mainActions.append(cancel)
        if (focusLabel === label) cancel.focus()
      }
      if (focusLabel === '发送回答') answer.focus()
    }
    const staged = confirmation
    if (staged && staged.item === item) {
      const isAllow = allowDecisions.has(staged.value)
      const confirmLabel = '确认'+staged.label
      const confirm = viewButton(doc,confirmLabel,() => submit(staged),
        {cls:approval && !isAllow ? 'ao-btn ao-btn--danger-solid' : 'ao-btn ao-btn--primary',name:'check-circle'})
      const cancel = viewButton(doc,'取消返回',() => {if (!busy) {confirmation = null;renderDetail(staged.label)}})
      confirm.disabled = busy;cancel.disabled = busy
      const bar = makeNode(doc,'div','gov-confirm-bar',[makeNode(doc,'div','gov-confirm-bar__copy',[
        node(doc,'strong','ao-text-card',confirmLabel+'？'),
        node(doc,'span','ao-text-meta',staged.value === 'acceptForSession'
          ? '注意：此操作将在当前会话内持续授权同类操作；提交前将重新核验请求身份、状态与内容指纹；按 Esc 可取消。'
          : '提交前将重新核验请求身份、状态与内容指纹；按 Esc 可取消。')
      ]),makeNode(doc,'div','gov-action-group',[cancel,confirm])])
      bar.dataset.intent = approval ? (isAllow ? 'warn' : 'danger') : 'info'
      bar.setAttribute('role','alert');detail.append(bar)
      if (focusLabel === 'confirm') cancel.focus()
    }
    detail.append(footer)
  }


  async function select(key,focus = false) {
    const read = ++readVersion
    selected = key ?? null;selectedItem = null;confirmation = null;draft = ''
    const base = modelByKey.get(selected)
    loading = Boolean(base && snapshot && !base.terminal)
    renderList(focus);renderDetail()
    if (!loading || !base || refreshing || destroyed) return
    const active = () => !destroyed && readVersion === read && selected === base.key
    try {
      const verified = await loadModel(call,base,snapshot,active)
      if (!active() || !verified) return
      selectedItem = verified
      modelByKey.set(verified.key,verified);setHistory(verified)
    } catch {
      if (!active()) return
      notice = '请求上下文暂不可核实，未开放提交。'
    } finally {
      if (active()) {
        loading = false
        const focusRow = listButtons.get(selected) === doc.activeElement
        renderList(focusRow);renderDetail()
      }
    }
  }

  async function submit(staged) {
    const {item,value,cancel} = staged
    if (busy || refreshing || destroyed || confirmation !== staged || selectedItem !== item || !validValue(item,value,cancel)) return
    const startVersion = version, startRead = readVersion, initialScope = snapshotScope
    const active = () => !destroyed && version === startVersion && readVersion === startRead &&
      selected === item.key && confirmation === staged && selectedItem === item
    busy = true;notice = '';renderDetail()
    try {
      // Re-read project permission and authoritative pending roster (not the event tail),
      // then scope the lifecycle proof to this task and Run. Core is the final write guard.
      const current = summaryModel(await call('snapshot.summary',{recentEventLimit:1,previewLimit:64}))
      if (!active()) return
      if (scope(current) !== initialScope || current.highWaterSeq < snapshot.highWaterSeq) throw Error()
      const freshBase = summaryModels(current).get(item.key)
      if (!freshBase || freshBase.terminal || turn(freshBase.run) !== turn(item.run)) {
        selectedItem = {...(freshBase ?? item),verified:false,terminal:true,
          reason:freshBase?.reason || (freshBase ? '原生回合已变化' : '不再是这次执行的待处理请求')}
        modelByKey.set(item.key,selectedItem);setHistory(selectedItem)
        throw Error()
      }
      const checked = await loadModel(call,freshBase,current,active)
      if (!active()) return
      if (!checked || stamp(checked) !== staged.stamp || !validValue(checked,value,cancel)) {
        if (checked?.terminal || checked?.unconfirmed) {
          modelByKey.set(checked.key,checked);setHistory(checked);selectedItem = checked
        }
        throw Error()
      }
      const result = await send('run.answer',{id:item.runId,requestId:item.requestId,...(cancel ? {cancel:true} : {value})})
      if (destroyed || snapshotScope !== initialScope) return
      if (result?.applied === false || result?.stale || result?.busy) throw Error()
      const closed = {...checked,terminal:true,verified:false,reason:'已提交'}
      modelByKey.set(closed.key,closed);setHistory(closed)
      if (selected === item.key) selectedItem = closed
      notice = '已提交；请以最新请求状态为准。'
    } catch {
      if (destroyed || snapshotScope !== initialScope) return
      if (selected === item.key && readVersion === startRead) {
        selectedItem = {...(selectedItem ?? item),verified:false}
        notice = '请求状态或权限无法复核，未确认提交。请刷新后重新核对。'
      }
    } finally {
      busy = false
      if (!destroyed) {
        confirmation = null
        renderList();renderDetail()
      }
    }
  }

  // A project-bound host calls refresh on entry and when it receives a relevant
  // event. It may supply its existing summary/delta rather than requesting again.
  async function refresh(incoming) {
    if (destroyed) return
    const request = ++version
    ++readVersion;refreshing = true;confirmation = null;selectedItem = null;notice = ''
    refreshButton.disabled = true;renderDetail()
    const active = () => !destroyed && request === version
    try {
      let next
      if (incoming) {
        next = incoming.mode ? mergeDelta(snapshot,incoming) : summaryModel(incoming)
      } else if (snapshot?.cursor) {
        try {next = mergeDelta(snapshot,await call('snapshot.delta',{cursor:snapshot.cursor}))}
        catch {if (active()) next = summaryModel(await call('snapshot.summary',{}))}
      } else next = summaryModel(await call('snapshot.summary',{}))
      if (!active()) return
      rebuild(next)
    } catch {
      if (!active()) return
      modelByKey = new Map(history);snapshot = null
      notice = '收件箱快照暂不可用'
    } finally {
      if (active()) {
        refreshing = false;refreshButton.disabled = false
        const read = readVersion
        const pending = classifyPending()
        if (pending) {renderList();await pending}
        if (active() && readVersion === read) await select(nextSelection())
      }
    }
  }
  renderList();renderDetail()
  return {refresh,destroy() {destroyed = true;version++;readVersion++;root.remove()}}
}
