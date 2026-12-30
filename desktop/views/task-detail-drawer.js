// Existing read and write RPCs are injected by the project-bound desktop host.
const unknown = '未知'
const statuses = new Map(Object.entries({
  queued: '待派单', waiting: '等待依赖', running: '运行中', external: '原生会话跟进中',
  approval: '待审批', waiting_input: '待回答', review: '待验收', done: '已完成',
  failed: '失败', blocked: '阻塞', quota: '额度受限', rework: '待返工',
  paused: '已暂停', cancelled: '已取消', lost: '失联', unknown
}))
const mapped = new Map(Object.entries({
  starting: 'running', stopping: 'running', waiting_user: 'approval',
  succeeded: 'done', completed: 'done', quota_blocked: 'quota', changes_requested: 'rework'
}))
const decisions = new Map([
  ['accept', '允许一次'], ['allowed-once', '允许一次'], ['acceptForSession', '本会话允许'],
  ['decline', '拒绝'], ['rejected', '拒绝'], ['cancel', '取消'], ['cancelled', '取消']
])
const allowDecisions = new Set(['accept', 'allowed-once', 'acceptForSession'])
const liveStates = new Set(['starting', 'running', 'stopping', 'waiting_user', 'waiting_input'])
const resumeTasks = new Set(['failed', 'blocked', 'review', 'cancelled', 'paused'])
const resumeRuns = new Set(['lost', 'failed', 'succeeded', 'quota_blocked'])
const dispatchTasks = new Set(['queued', 'waiting', 'failed', 'blocked', 'paused', 'cancelled'])
const terminal = new Set(['done', 'failed', 'cancelled', 'superseded', 'changes_requested'])
export const rows = value => Array.isArray(value) ? value : []
export const hasText = value => typeof value === 'string' && value.trim().length > 0

// The service already redacts snapshot projections. Also guard strings from auxiliary
// architecture/diagnostic responses; never interpolate response text into markup or URLs.
export function textValue(value, fallback = unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (!hasText(value)) return fallback
  return value
    .replace(/(:\/\/)[^\s/\\?#<>"']+@/g, '$1[已隐藏]@')
    .replace(/(\b(?:proxy-authorization|authorization|x-api-key|set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]+/gi, '$1[已隐藏]')
    .replace(/(\b(?:Bearer|Basic)[ \t]+)[^\s"',;]+/gi, '$1[已隐藏]')
    // Preserve a complete redaction marker and its legal separator, not a marker-prefixed raw value.
    .replace(/(\b[\w-]*(?:token|password|secret|credential|api[_-]?key)\b\s*[=:]\s*)(?!\s|\[(?:已隐藏|redacted)\](?=$|[\s,.;:!?&|<>()\x60\]}\u3001\u3002\uFF01\uFF1F\uFF1B\uFF1A\uFF0C\uFF08\uFF09\u3010\u3011]))(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)|[^\s,;]+)/gi, '$1[已隐藏]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, '[已隐藏]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{15,}|github_pat_[\w]{15,})\b/gi, '[已隐藏]')
}
export function node(doc, tag, cls, text) {
  const el = doc.createElement(tag)
  if (cls) el.className = cls
  if (text !== undefined) el.textContent = text
  return el
}
export function control(doc, text, handler, cls = 'ao-flow-control') {
  const el = node(doc, 'button', cls, text)
  el.type = 'button'
  el.addEventListener('click', handler)
  return el
}

// The integrated host injects the shared status-map.js exports from task 34.
export function statusInfo(task, latest, requests, mapping) {
  const raw = task?.status
  const source = raw === 'running' && requests.length
    ? requests.some(req => req.kind === 'approval') ? 'approval' : requests.some(req => req.kind === 'user_input') ? 'waiting_input' : raw
    : raw === 'blocked' && ['quota_blocked', 'lost'].includes(latest?.status) ? latest.status : raw
  const key = mapping?.statusKey?.({...task, status: source}, latest) ?? mapped.get(source) ?? source
  const normalized = statuses.has(key) ? key : statuses.has(source) ? source : 'unknown'
  return [normalized, normalized === 'waiting_input' ? statuses.get(normalized) :
    textValue(mapping?.statusLabel?.(normalized), statuses.get(normalized))]
}

const identity = value => hasText(value) || Number.isSafeInteger(value)
const requestKey = (runId, id) => JSON.stringify([runId, String(id)])
const trustedKind = kind => kind === 'approval' || kind === 'user_input' ? kind : undefined
const originKinds = new Map([['approval', 'approval'], ['run.approval', 'approval'],
  ['user_input', 'user_input'], ['run.user_input', 'user_input']])
const requestTerminalTypes = new Set(['user.answered', 'request.expired', 'request.cancelled', 'request.resolved'])
const maxRequestHistoryPages = 3, requestHistoryPageSize = 50

export function pendingFor(runs, events, summarized = []) {
  const runTasks = new Map(runs.map(run => [run?.id, run?.taskId]))
  const evidence = new Map()
  function record(ev, id, kind) {
    if (!identity(id)) return
    const key = requestKey(ev.runId, id)
    const previous = evidence.get(key)
    // A terminal event also wins when it ties the origin's sequence.
    if (!previous || previous.ev.seq < ev.seq ||
        (previous.ev.seq === ev.seq && (kind === 'resolved' || previous.kind !== 'resolved'))) {
      evidence.set(key, {ev, kind})
    }
  }
  for (const ev of events) {
    if (!hasText(ev?.runId) || !runTasks.has(ev.runId) ||
        (ev.taskId != null && ev.taskId !== runTasks.get(ev.runId)) || !Number.isSafeInteger(ev.seq)) continue
    const id = ev.data?.requestId ?? ev.data?.id
    const kind = originKinds.get(ev.type)
    if (kind) record(ev, id, kind)
    const resolvedId = ev.data?.resolvedRequestId
    record(ev, requestTerminalTypes.has(ev.type) ? resolvedId ?? id : resolvedId, 'resolved')
  }
  const seen = new Set(), pending = []
  for (const run of runs) {
    if (!hasText(run?.id) || run.live === false || !liveStates.has(run.status)) continue
    const records = run.pendingRequests ?? summarized.filter(req => req.runId === run.id)
    for (const req of rows(records)) {
      const id = req?.requestId ?? req?.id
      if (!identity(id) || req.expired === true ||
          (req.runId != null && req.runId !== run.id) || (req.taskId != null && req.taskId !== run.taskId)) continue
      const key = requestKey(run.id, id)
      if (seen.has(key)) continue
      seen.add(key)
      const matched = evidence.get(key)
      if (matched?.kind === 'resolved') continue
      const ev = matched?.ev
      pending.push({id, run, req, key, kind: trustedKind(req.kind) ?? matched?.kind ?? 'unknown',
        question: req.question ?? ev?.data?.question ?? ev?.message ?? ev?.messagePreview})
    }
  }
  return pending
}
const requestLabel = kind => ({approval:'审批', user_input:'普通提问'})[kind] ?? '请求类型未知'
const allowed = (request, value, projectPermissionMode, cancel = false) => {
  if (request.run.live !== true || request.req.answerable === false) return false
  if (cancel) return request.kind === 'user_input' && request.req.hasStagedApproval === true
  if (!hasText(value)) return false
  const choices = rows(request.req.decisions).length ? rows(request.req.decisions) : rows(request.req.options)
  if (request.kind === 'approval') {
    const isReadOnly = projectPermissionMode === 'read-only' || request.run.profile?.permissionMode === 'read-only'
    return choices.includes(value) && decisions.has(value) &&
      !(isReadOnly && allowDecisions.has(value))
  }
  return request.kind === 'user_input' && (!choices.length || choices.includes(value))
}
function canonical(value) {
  return JSON.stringify(value, (_key, row) => row && typeof row === 'object' && !Array.isArray(row)
    ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])) : row)
}
const requestData = item => {
  const {kind, ...payload} = item.req
  return [item.key, payload, item.run.live, item.run.status, item.run.sessionId, item.run.nativeTurnId,
    item.run.profile?.permissionMode]
}
const requestStamp = (item, projectPermissionMode) =>
  canonical([requestData(item), item.question, item.kind, projectPermissionMode ?? null])
function taskRequests(detail, id, events) {
  if (detail?.task?.id !== id || !Array.isArray(detail.runs)) return []
  return pendingFor(detail.runs.filter(run => run?.taskId === id), events, rows(detail.pendingRequests))
}

function section(doc, title, parent) {
  const out = node(doc, 'section', 'ao-flow-detail-section')
  out.append(node(doc, 'h3', null, title))
  parent.append(out)
  return out
}
function facts(doc, parent, entries) {
  const list = node(doc, 'dl', 'ao-flow-facts')
  for (const [name, value] of entries) list.append(node(doc, 'dt', null, name), node(doc, 'dd', null, textValue(value)))
  parent.append(list)
}
function field(doc, parent, title, kind = 'textarea') {
  const label = node(doc, 'label', 'ao-flow-field', title)
  const input = node(doc, kind, 'ao-flow-input')
  label.append(input)
  parent.append(label)
  return input
}
function items(doc, parent, values, none) {
  if (!values.length) return parent.append(node(doc, 'p', 'ao-flow-meta', none))
  const list = node(doc, 'ul', 'ao-flow-list')
  for (const value of values) list.append(node(doc, 'li', null, textValue(value)))
  parent.append(list)
}
export function profileName(run, task, profile = run?.profile, compact = false) {
  const mode = profile?.permissionMode
  const identity = [profile?.name || profile?.id || run?.profileId || task?.profileId, run?.adapter || profile?.adapter,
    run?.reportedModel || profile?.model]
  const limits = [profile?.effort,
    mode === 'read-only' ? '只读' : mode === 'workspace-write' ? '可写' : '']
  return (compact ? [...limits, ...identity] : [...identity, ...limits])
    .filter(value => hasText(value) && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value))
    .map(value => textValue(value)).join(' · ')
}
function reviewData(detail) {
  const events = rows(detail.events?.items)
  const reports = new Map()
  const runIds = new Set(rows(detail.runs).filter(run => run?.taskId === detail.task.id).map(run => run.id))
  for (const report of rows(detail.roleReviews?.history)) {
    if (!['review', 'git'].includes(report?.roleId) || !runIds.has(report.runId) ||
        (report.taskId != null && report.taskId !== detail.task.id)) continue
    reports.set(canonical([report.runId, report.roleId, report.revision, report.childRunId]), report)
  }
  for (const event of events) {
    const data = event?.data
    if (event?.taskId !== detail.task.id || !['role.review.finished', 'role.review.blocked'].includes(event.type) ||
        !['review', 'git'].includes(data?.roleId)) continue
    const key = canonical([event.runId, data.roleId, data.revision, data.childRunId])
    const previous = reports.get(key)
    reports.set(key, {...previous, ...data, runId: event.runId, at: event.at, seq: event.seq,
      decision: data.decision ?? previous?.decision ?? 'blocked'})
  }
  return [...reports.values()].sort((a, b) =>
    Number(b.seq ?? b.finishedEventSeq ?? 0) - Number(a.seq ?? a.finishedEventSeq ?? 0))
}

let drawerSerial = 0
export function createTaskDetailDrawer({container, call, onAction, onClose, statusMap}) {
  const doc = container.ownerDocument
  const dispatch = onAction ?? call
  const dialog = node(doc, 'dialog', 'ao-flow-drawer')
  const title = node(doc, 'h2', null, '工单详情')
  title.id = 'ao-flow-drawer-' + ++drawerSerial
  dialog.setAttribute('aria-labelledby', title.id)
  const head = node(doc, 'header', 'ao-flow-drawer-head')
  const body = node(doc, 'div', 'ao-flow-drawer-body')
  const footer = node(doc, 'footer', 'ao-flow-drawer-footer')
  const notice = node(doc, 'p', 'ao-flow-notice')
  notice.setAttribute('role', 'status')
  let lifetime = 0, activeId = null, focusReturn, destroyed = false, busy = false, failure
  const closeButton = control(doc, '关闭', () => dialog.close())
  closeButton.setAttribute('aria-label', '关闭工单详情')
  head.append(title, closeButton)
  dialog.append(head, body, footer)
  container.append(dialog)

  function returnFocus() {
    const previous = focusReturn
    lifetime++
    activeId = null
    focusReturn = undefined
    if (previous?.isConnected !== false) previous?.focus()
    onClose?.()
  }
  dialog.addEventListener('close', () => { if (!dialog.open && activeId !== null) returnFocus() })

  function statusFor(error) {
    return textValue(error?.message, '请求失败，请重新打开工单并核实状态。')
  }
  const valid = (stamp, id) => !destroyed && dialog.open && activeId === id && lifetime === stamp

  function reportEvidence(detail, parent, latest, reviewed) {
    const records = reviewData(detail)
    const plan = detail.acceptancePlan
    const frozen = plan?.runId === latest?.id && hasText(plan?.revision) ? plan : null
    const currentRevision = reviewed?.revision ?? frozen?.revision
    const currentTarget = frozen?.revision === currentRevision ? frozen?.targetHead : undefined
    if (!records.length) items(doc, parent, [], '当前可见范围内没有角色审查证据，结论未知。')
    const current = [], history = []
    for (const report of records) {
      const matches = hasText(currentRevision) && latest?.id === report.runId && report.revision === currentRevision &&
          hasText(currentTarget) && currentTarget === report.targetHead
      ;(matches ? current : history).push(report)
    }
    if (currentRevision) parent.append(node(doc, 'p', 'ao-flow-meta', '当前差异版本 · ' + textValue(currentRevision) +
      ' · 审查目标：' + textValue(currentTarget)))
    if (!current.length && records.length) parent.append(node(doc, 'p', 'ao-flow-meta', '当前执行与差异版本尚无可确认的角色证据。'))
    function display(list, label) {
      if (!list.length) return
      parent.append(node(doc, 'h4', null, label))
      for (const report of list) {
        const box = node(doc, 'article', 'ao-flow-evidence')
        box.append(node(doc, 'strong', null, (report.roleId === 'review' ? '代码审查' : 'Git 集成') + ' · ' +
          (({pass:'通过', changes:'要求修改', blocked:'受阻'})[report.decision] ?? '未知')))
        facts(doc, box, [['执行', report.runId], ['差异版本', report.revision], ['目标提交 SHA', report.targetHead]])
        items(doc, box, rows(report.evidence), '未提供证据条')
        if (rows(report.suggestions).length) items(doc, box, report.suggestions.map(value => '建议：' + textValue(value)), '')
        parent.append(box)
      }
    }
    display(current, '当前版本证据')
    display(history, '历史或未核实版本（不作为当前验收依据）')
    const accepted = rows(detail.events?.items).filter(event => event?.taskId === detail.task.id && event.type === 'task.accepted')
    for (const event of accepted) {
      const report = node(doc, 'article', 'ao-flow-evidence')
      const historical = event.data?.historicalOnly === true
      if (historical) report.dataset.historicalOnly = 'true'
      report.append(node(doc, 'strong', null, (historical ? '历史发布补记（未验收当前工单）' : '已记录验收') + ' · ' + textValue(event.message)))
      facts(doc, report, [['执行', event.runId], ['已审差异版本', event.data?.reviewedRevision],
        [historical ? '历史发布提交 SHA' : '已验收提交 SHA', event.data?.projectCommit ?? event.data?.merged]])
      parent.append(report)
    }
    if (detail.events?.hasMore) parent.append(node(doc, 'p', 'ao-flow-meta', '此处仅展示近期验收事件。'))
  }

  async function readPendingRequests(detail, stamp, id) {
    let page = detail?.events, before = Infinity
    const events = [...rows(page?.items)]
    let requests = taskRequests(detail, id, events)
    const roster = values => canonical(values.map(row => requestData(row)).sort((a, b) => a[0].localeCompare(b[0])))
    const firstRoster = roster(taskRequests(detail, id, []))
    for (let i = 0; i < maxRequestHistoryPages && page?.hasMore === true; i++) {
      if (!requests.some(item => item.kind === 'unknown' && item.run.live === true && item.req.answerable !== false)) break
      const cursor = page.nextBeforeSeq
      if (!Number.isSafeInteger(cursor) || cursor <= 0 || cursor >= before) break
      let older
      try { older = await call('snapshot.taskDetail', {id, beforeSeq:cursor, limit:requestHistoryPageSize}) }
      catch { break } // Without evidence, unknown requests remain read-only.
      if (!valid(stamp, id) || older?.task?.id !== id || !Array.isArray(older.runs) ||
          firstRoster !== roster(taskRequests(older, id, []))) return []
      page = older.events
      before = cursor
      const items = rows(page?.items)
      if (!items.length || items.length > requestHistoryPageSize ||
          !items.every(event => Number.isSafeInteger(event?.seq) && event.seq > 0 && event.seq < cursor)) break
      events.push(...items)
      requests = taskRequests(detail, id, events)
    }
    return requests
  }

  async function readProjectPermission(detail, requests) {
    if (hasText(detail?.project?.permissionMode)) return detail.project.permissionMode
    if (!requests.some(item => item.kind === 'approval')) return undefined
    try {
      const summary = await call('snapshot.summary', {recentEventLimit:1, previewLimit:64})
      return hasText(summary?.project?.permissionMode) ? summary.project.permissionMode : undefined
    } catch {
      // Fail closed for allow decisions if project permission cannot be verified.
      return 'read-only'
    }
  }

  function render(detail, watchdog, requests, projectPermissionMode, stamp, id, source) {
    const task = detail.task
    const runs = rows(detail.runs).filter(run => run?.taskId === id && hasText(run.id))
    const latest = runs[0], active = runs.filter(run => run.live === true)
    const related = rows(watchdog?.entries).filter(entry => entry?.taskId === id && runs.some(run => run.id === entry.runId))
    const status = statusInfo(task, latest, requests, statusMap)
    const focus = doc.activeElement
    body.replaceChildren()
    footer.replaceChildren(notice)
    title.textContent = textValue(task.title, '工单详情')
    const details = section(doc, '当前状态与下一步', body)
    const badge = node(doc, 'p', 'ao-flow-state', status[1])
    badge.dataset.status = status[0]
    details.append(badge)
    const running = related.some(entry => entry.live === true && ['starting', 'running', 'stopping'].includes(entry.structuredStatus?.progress?.phase))
    const usage = running ? '执行活跃，可能消耗；没有实时扣额凭据' :
      active.length ? '待输入或当前扣额状态未知' :
      detail.runs && runs.every(run => run.live === false) ? '无活跃受控执行' : unknown
    const next = requests.length ? '处理待办请求' : task.status === 'review' ? '查看差异，提交人工验收' :
      task.status === 'waiting' ? '等待前置工单完成' : active.length ? '查看运行进展' : unknown
    facts(doc, details, [['工单 ID', id], ['工单修订', task.revision],
      ['当前 / 最近 Run', (active.length ? active.map(run => run.id) : [latest?.id]).filter(hasText).join(' · ')],
      ['执行配置', profileName(active[0] ?? latest, task)], ['模型额度', usage], ['下一步', next]])

    const blocked = section(doc, '阻塞与待处理', body)
    for (const request of requests) {
      const card = node(doc, 'article', 'ao-flow-request')
      card.append(node(doc, 'strong', null, requestLabel(request.kind) + ' · ' + textValue(request.question)))
      const preview = request.req.request ?? {}
      facts(doc, card, [['执行', request.run.id], ['请求 ID', request.id], ...[['工具', 'tool'], ['操作', 'command'],
        ['路径', 'path'], ['原因', 'reason']].flatMap(([label, key]) =>
        hasText(preview[key] ?? request.req[key]) ? [[label, preview[key] ?? request.req[key]]] : [])])
      const choices = rows(request.req.decisions).length ? rows(request.req.decisions) : rows(request.req.options)
      const notes = preview.preview ?? request.req.preview
      if (hasText(notes)) card.append(node(doc, 'pre', 'ao-text-meta', textValue(notes)))
      const answer = (value, cancel = false) => perform(async () => {
        const fresh = await call('snapshot.taskDetail', {id})
        if (!valid(stamp, id)) return
        const verified = await readPendingRequests(fresh, stamp, id)
        if (!valid(stamp, id)) return
        const freshProjectPermission = await readProjectPermission(fresh, verified)
        if (!valid(stamp, id)) return
        const current = verified.find(row => row.key === request.key)
        if (!current || requestStamp(current, freshProjectPermission) !== requestStamp(request, projectPermissionMode) ||
            !allowed(current, value, freshProjectPermission, cancel)) {
          throw Error('这条请求已变化或失效，请重新打开工单核对。')
        }
        return write('run.answer', {id: current.run.id, requestId: current.id, ...(cancel ? {cancel:true} : {value})})
      })
      if (request.kind === 'approval') {
        for (const choice of choices) {
          if (!decisions.has(choice)) continue
          const button = control(doc, decisions.get(choice), () => answer(choice))
          button.disabled = !allowed(request, choice, projectPermissionMode)
          card.append(button)
        }
      } else if (request.kind === 'user_input') {
        const input = field(doc, card, '回复内容', choices.length ? 'select' : 'textarea')
        if (choices.length) {
          const empty = node(doc, 'option', null, '请选择')
          empty.value = ''
          input.append(empty)
          for (const choice of choices.filter(hasText)) {
            const option = node(doc, 'option', null, textValue(choice))
            option.value = choice
            input.append(option)
          }
        }
        const answerButton = control(doc, '发送回答', () => answer(input.value.trim()))
        answerButton.disabled = request.run.live !== true || request.req.answerable === false
        card.append(answerButton)
        if (request.req.hasStagedApproval === true) {
          const cancel = control(doc, '取消整批提问', () => answer(undefined, true))
          cancel.disabled = !allowed(request, undefined, projectPermissionMode, true)
          card.append(cancel)
        }
      }
      blocked.append(card)
    }
    const reasons = []
    if (hasText(task.error) && ['blocked', 'failed'].includes(task.status)) reasons.push(task.error)
    if (['waiting','blocked'].includes(task.status) && rows(task.dependencies).length) {
      reasons.push('请核对前置工单：' + task.dependencies.filter(hasText).join('、'))
    }
    for (const entry of related.filter(row => row.runId === latest?.id || active.some(run => run.id === row.runId))) {
      const progress = entry.structuredStatus?.progress
      const quota = entry.structuredStatus?.quotaBlocked
      if (quota?.blocked) reasons.push('额度受限：' + textValue(quota.reason) + '；重置时间：' + textValue(quota.resetsAt))
      if (progress?.phase === 'long_silence' || progress?.overThreshold || entry.category === 'lost' || entry.runStatus === 'lost') {
        reasons.push((entry.runStatus === 'lost' || entry.category === 'lost' ? '失联：' : '长静默：') +
          textValue(entry.diagnostic?.summary ?? progress?.summary))
      }
    }
    const quotaEvent = rows(detail.events?.items).findLast(event => event?.runId === latest?.id && event.type === 'quota.blocked')
    if (!reasons.some(reason => reason.startsWith('额度受限：')) && latest?.status === 'quota_blocked') {
      reasons.push('额度受限：' + textValue(quotaEvent?.message) + '；重置时间：' +
        textValue(quotaEvent?.data?.resetAt ?? quotaEvent?.data?.resetsAt))
    }
    if (latest?.status === 'lost' && !reasons.some(reason => reason.startsWith('失联：'))) reasons.push('本次执行已失联')
    if (reasons.length || !requests.length) items(doc, blocked, reasons, '没有已确认的阻塞信息。')
    if (watchdog === null) blocked.append(node(doc, 'p', 'ao-flow-meta', '运行诊断暂不可用。'))

    const evidence = section(doc, '验收记录与证据链', body)
    reportEvidence(detail, evidence, latest)
    const actions = section(doc, '既有操作', body)
    const confirmation = node(doc, 'div', 'ao-flow-confirm')
    confirmation.hidden = true
    const target = Number.isSafeInteger(task.revision) && (Array.isArray(detail.runs))
      ? {id, expectedRunId: latest?.id ?? null, expectedRevision: task.revision} : null
    const act = (label, fn) => actions.append(control(doc, label, fn))
    if (target && dispatchTasks.has(task.status) && !active.length) {
      act(task.status === 'paused' ? '恢复派发' : '派发', () => perform(() => write('task.dispatch', target)))
    }
    if (target && resumeTasks.has(task.status) && !active.length && resumeRuns.has(latest?.status) &&
        hasText(latest.sessionId) && hasText(latest.cwd)) {
      act('恢复会话', () => perform(() => write('task.resume', {...target, fromRunId: latest.id})))
    }
    if (target && !terminal.has(task.status)) {
      act('取消 / 停止', () => {
        confirmation.hidden = false
        confirmation.replaceChildren(node(doc, 'p', null, '确认停止此工单及其正在运行的执行？'),
          control(doc, '返回', () => { confirmation.hidden = true }),
          control(doc, '确认终止任务', () => perform(() => write('task.cancel', target))))
      })
    }
    if (target && task.status === 'review' && latest?.status === 'succeeded' && !active.length) {
      act('查看差异并验收', () => perform(async () => {
        const review = await call('task.review', {id})
        if (!valid(stamp, id)) return
        if (!hasText(review?.revision) || review.runId !== latest.id || review.taskRevision !== task.revision) {
          throw Error('差异或工单版本已变化，请重新打开工单核对。')
        }
        evidence.replaceChildren(node(doc, 'h3', null, '验收记录与证据链'))
        reportEvidence(detail, evidence, latest, review)
        confirmation.hidden = false
        confirmation.replaceChildren(node(doc, 'h4', null, '确认人工验收 · ' + textValue(review.revision)),
          node(doc, 'pre', 'ao-flow-diff', textValue(review.diff, '本次差异为空')))
        const input = field(doc, confirmation, '验收说明')
        confirmation.append(control(doc, '返回', () => { confirmation.hidden = true }),
          control(doc, '通过验收', () => perform(() => {
            if (!hasText(input.value)) throw Error('请填写验收说明。')
            return write('task.accept', {...target, revision: review.revision, summary: input.value.trim()})
          })))
        input.focus()
      }))
    }
    actions.append(confirmation)
    if (focus === body || focus === dialog) closeButton.focus()

    async function write(method, params) {
      if (!valid(stamp, id)) return
      const result = await dispatch(method, {...params})
      if (!valid(stamp, id)) return
      if (result?.stale || result?.busy || result?.applied === false) {
        throw Error(textValue(result.reason, '目标版本已变化或正在处理，请重新打开工单核对。'))
      }
      notice.textContent = '操作已提交。'
      await load(id, source, notice.textContent)
    }
    async function perform(fn) {
      if (busy || !valid(stamp, id)) return
      busy = true
      try {
        notice.textContent = ''
        await fn()
      } catch (error) {
        if (valid(stamp, id)) notice.textContent = statusFor(error)
      } finally { busy = false }
    }
  }

  async function load(id, source = doc.activeElement, message = '') {
    if (destroyed || !hasText(id)) return
    const stamp = ++lifetime
    activeId = id
    failure = undefined
    if (!dialog.open) {
      focusReturn = source
      dialog.showModal()
      closeButton.focus()
    }
    title.textContent = '工单详情'
    body.replaceChildren(node(doc, 'p', 'ao-flow-meta', '正在读取工单…'))
    footer.replaceChildren(notice)
    notice.textContent = message
    try {
      const [detail, watchdog] = await Promise.all([
        call('snapshot.taskDetail', {id}),
        Promise.resolve().then(() => call('watchdog.state', {taskId:id})).catch(() => null)
      ])
      if (!valid(stamp, id)) return
      if (detail?.task?.id !== id || !Array.isArray(detail.runs)) throw Error('未找到工单完整详情，或已不属于当前项目。')
      const requests = await readPendingRequests(detail, stamp, id)
      if (!valid(stamp, id)) return
      const projectPermissionMode = await readProjectPermission(detail, requests)
      if (!valid(stamp, id)) return
      render(detail, watchdog, requests, projectPermissionMode, stamp, id, source)
    } catch (error) {
      if (!valid(stamp, id)) return
      failure = {id, source}
      body.replaceChildren(node(doc, 'p', 'ao-flow-meta', statusFor(error)),
        control(doc, '重试', () => failure && load(failure.id, failure.source)))
    }
  }
  return {open: load, close: () => { if (dialog.open) dialog.close() }, destroy() {
    if (destroyed) return
    destroyed = true
    lifetime++
    if (dialog.open) dialog.close()
    if (activeId !== null) returnFocus()
    dialog.remove()
  }}
}
