import {node, textValue, rows, hasText} from './task-detail-drawer.js'
import {statusKey, statusLabel} from '../status-map.js'

export const makeNode = (doc, tag, cls, children = []) => {
  const out = node(doc, tag, cls)
  out.append(...children)
  return out
}

export function glyph(doc, key, size = 'xs') {
  return doc.defaultView?.AOBatonIcons?.icon(key, size) ?? ''
}
export function viewButton(doc, label, click, {cls = 'ao-btn', name, size = 'sm'} = {}) {
  const button = makeNode(doc, 'button', cls, [...(name ? [glyph(doc, name)] : []), label])
  button.type = 'button'
  button.dataset.size = size
  button.addEventListener('click', click)
  return button
}
export function pill(doc, key, label) {
  const el = makeNode(doc, 'span', 'ao-status', [node(doc, 'span', 'ao-status__dot'), label])
  el.dataset.status = key
  return el
}
export function tag(doc, label, name, tone) {
  const result = makeNode(doc, 'span', 'ao-tag', [...(name ? [glyph(doc, name)] : []), label])
  result.dataset.font = 'sans'
  if (tone) result.dataset.tone = tone
  return result
}
export function windowFrame(doc, label, name, tone, view, embedded = false) {
  const topChildren = []
  if (!embedded) {
    const mark = makeNode(doc, 'span', 'ao-brand__mark', [glyph(doc, 'baton')])
    const brand = makeNode(doc, 'span', 'ao-brand gov-brand', [mark, makeNode(doc, 'span', 'gov-brand-title',
      ['BatonOps', node(doc, 'span', 'gov-brand-sep', '·'), '调度'])])
    const divider = node(doc, 'span', 'gov-topbar-divider')
    divider.setAttribute('aria-hidden', 'true')
    topChildren.push(brand, divider)
  }
  topChildren.push(tag(doc, label, name, tone), node(doc, 'span', 'ao-topbar__spacer'))
  const top = makeNode(doc, 'header', 'ao-topbar gov-topbar', topChildren)
  const body = node(doc, 'div', 'gov-window__body')
  const foot = node(doc, 'footer', 'ao-statusbar')
  const root = makeNode(doc, 'section', 'gov-inbox-watchdog gov-window gov-window--' + view,
    embedded ? [top, body] : [top, body, foot])
  if (embedded) root.dataset.embedded = 'true'
  root.setAttribute('aria-label', label)
  return {root, top, body, foot}
}

const groups = [
  ['long_silence', '长静默告警（long_silence）', 'red', 'alert-octagon'],
  ['blocked', '额度阻塞 / 受阻（blocked）', 'amber', 'gauge'],
  ['waiting_user', '等待审批或验收（waiting_user）', 'amber', 'hand'],
  ['active', '正常运行（active）', 'accent', 'activity']
]
const finite = n => Number.isFinite(n) && n >= 0
const count = n => Number.isSafeInteger(n) && n >= 0 ? String(n) : '未知'
export function duration(n) {
  if (!finite(n)) return '未知'
  const sec = Math.floor(n / 1000), min = Math.floor(sec / 60), hour = Math.floor(min / 60)
  return hour ? hour + 'h ' + (min % 60) + 'm' : min ? min + 'm ' + (sec % 60) + 's' : sec + 's'
}
export function timeLabel(value) {
  const ms = hasText(value) ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? new Intl.DateTimeFormat('zh-CN', {hour:'2-digit',minute:'2-digit',
    second:'2-digit',hourCycle:'h23'}).format(ms) : '未知'
}

export function createWatchdogView({container, call, onSelectTask, onOpenHistory, onJumpInbox, embedded = false}) {
  const doc = container.ownerDocument
  const {root, top, body, foot} = windowFrame(doc, 'Watchdog 实时巡检', 'activity', 'accent', 'watchdog', embedded)
  body.className += ' gov-page-body'
  const topState = pill(doc, 'unknown', '等待只读快照')
  const tick = node(doc, 'span', 'ao-text-meta ao-mono')
  const refreshButton = viewButton(doc, '刷新只读快照', () => refresh(), {name:'rotate-ccw'})
  top.append(topState, tick, refreshButton)
  const badges = makeNode(doc, 'div', 'gov-cap-badges', [
    tag(doc, '只读观测', 'eye', 'accent'), tag(doc, '不自动强杀', 'ban'),
    tag(doc, '不自动重试', 'rotate-ccw'), tag(doc, '不凭静默断定死亡', 'help-circle')
  ])
  const capability = makeNode(doc, 'div', 'gov-cap-strip', [
    makeNode(doc, 'span', 'gov-cap-strip__label', [glyph(doc, 'shield-check'), node(doc, 'strong', null, '能力边界')]),
    badges, node(doc, 'span', 'ao-text-meta gov-cap-strip__hint',
      '静默仅代表观察窗口内未收到新执行事件，模型与进程活性保持「未知」')
  ])
  capability.setAttribute('role', 'note')
  capability.setAttribute('aria-label', 'Watchdog 只读能力声明')
  const grid = node(doc, 'div', 'gov-kpi-grid')
  grid.setAttribute('role', 'group')
  grid.setAttribute('aria-label', 'Watchdog 汇总指标')
  const list = node(doc, 'div', 'gov-wd-groups')
  list.setAttribute('aria-live', 'polite')
  body.append(capability, grid, list)
  const summary = node(doc, 'span')
  foot.append(summary, node(doc, 'span', 'ao-topbar__spacer'), node(doc, 'span', null, 'BatonOps · 调度 v1.0'))
  container.append(root)

  let state, filter = 'all', error = '', reading, refreshAgain = false, disposed = false
  const labelOf = (entry, target) => textValue(entry?.structuredStatus?.[target]?.summary, '未知')
  function buildCard(entry) {
    const {taskId, runId, category} = entry
    const finishedWaitingReview = entry.live === false && category === 'waiting_user'
    const card = node(doc, 'article', 'gov-wd-card')
    card.dataset.category = category
    if (finishedWaitingReview) card.dataset.finishedReview = 'true'
    const heading = node(doc, 'strong', 'ao-text-card', textValue(entry.taskTitle))
    const meta = makeNode(doc, 'div', 'gov-wd-card__meta-row', [
      node(doc, 'code', null, textValue(taskId)), node(doc, 'code', null, textValue(runId)),
      tag(doc, [entry.profileName || entry.profileId, entry.adapter].filter(hasText).map(x => textValue(x)).join(' · ') || '未知'),
      finishedWaitingReview
        ? node(doc, 'span', null, '已结束 · 等待人工验收')
        : node(doc, 'span', null, '执行时长 ' + duration(entry.runAgeMs)),
      node(doc, 'span', null, '最近联系：' + timeLabel(entry.structuredStatus?.lastContact?.at ?? entry.lastEventAt))
    ])
    const progressState = entry.structuredStatus?.progress
    const quotaBlocked = entry.structuredStatus?.quotaBlocked?.blocked === true
    const chipKind = category === 'long_silence' ? 'silent' : quotaBlocked ? 'quota' :
      category === 'waiting_user' ? 'approval' : 'thinking'
    const chipIcon = {silent:'eye', quota:'gauge', approval:'hand', thinking:'activity'}[chipKind]
    const chip = makeNode(doc, 'span', 'ao-wd-chip', [glyph(doc, chipIcon), labelOf(entry, 'progress')])
    chip.dataset.wd = chipKind
    const status = statusKey(entry.taskStatus, entry.runStatus)

    const actions = node(doc, 'div', 'gov-action-group')
    const safeAction = (id, kind) => rows(entry.safeActions).find(a => a?.id === id && a?.kind === kind &&
      a?.mutates === false && a.taskId === taskId && a.runId === runId)
    if (hasText(taskId) && hasText(runId)) {
      if (onSelectTask && safeAction('view_task', 'task')) actions.append(viewButton(doc, '定位工单',
        () => onSelectTask(taskId), {name:'external', size:'xs'}))
      if (onOpenHistory && safeAction('view_run', 'run')) actions.append(viewButton(doc, '查看执行历史',
        () => onOpenHistory(runId, taskId), {name:'clock', size:'xs'}))
      const request = safeAction('view_request', 'request')
      if (onJumpInbox && request && hasText(request.requestId)) actions.append(viewButton(doc, '前往收件箱',
        () => onJumpInbox({taskId, runId, requestId:request.requestId}), {name:'bell', cls:'ao-btn ao-btn--primary', size:'xs'}))
    }

    if (finishedWaitingReview) {
      card.append(makeNode(doc, 'header', 'gov-wd-card__head', [
        makeNode(doc, 'div', 'gov-wd-card__title-wrap', [heading, meta]),
        makeNode(doc, 'div', 'gov-wd-card__chips', [chip, pill(doc, status, '工单：' + statusLabel(status)), actions])
      ]))
      return card
    }

    const silence = entry.noProgressMs ?? progressState?.silenceMs
    const threshold = entry.thresholdMs ?? entry.diagnostic?.thresholdMs
    const ratio = finite(silence) && finite(threshold) && threshold > 0 ? Math.round(silence / threshold * 100) : null
    const level = ratio === null ? 'unknown' : category === 'long_silence' ? 'over' :
      category === 'blocked' ? 'blocked' : category === 'waiting_user' ? 'waiting' : ratio >= 70 ? 'warn' : 'active'
    const percentage = node(doc, 'span', 'gov-silence-meter__ratio', ratio === null ? '占观察阈值：未知' :
      (ratio > 100 ? '已超阈值 ' + (ratio - 100) : '占观察阈值 ' + ratio) + '%')
    percentage.dataset.over = String(ratio !== null && ratio > 100)
    const bar = node(doc, 'progress', 'gov-progress')
    bar.max = 100
    if (ratio !== null) bar.value = Math.min(100, ratio)
    bar.dataset.level = level
    bar.setAttribute('aria-label', textValue(entry.taskTitle) + ' 静默观察进度')
    bar.setAttribute('aria-valuetext', duration(silence) + ' / ' + duration(threshold))
    const thresholdSource = entry.thresholdSource ?? entry.diagnostic?.thresholdSource
    const meterBox = makeNode(doc, 'div', 'gov-silence-meter', [
      makeNode(doc, 'div', 'gov-silence-meter__head', [node(doc, 'span', null, '无进展 ' + duration(silence) + ' / ' + duration(threshold)), percentage]),
      makeNode(doc, 'div', 'gov-bar-wrap', [bar]),
      makeNode(doc, 'div', 'gov-silence-meter__foot ao-text-meta', [
        node(doc, 'span', null, '阈值来源：' + textValue(thresholdSource) + ' · ' +
          (entry.live === true ? '受管运行句柄' : entry.live === false ? '无受管运行句柄' : '运行句柄未知'))
      ])
    ])

    const diagnostic = textValue(entry.diagnostic?.code)
    const diag = makeNode(doc, 'div', 'gov-wd-diag', [
      makeNode(doc, 'div', 'gov-wd-diag__code', [glyph(doc, entry.severity === 'warning' ? 'alert-triangle' : 'info'),
        node(doc, 'span', null, '结构化诊断'), node(doc, 'code', null, diagnostic),
        node(doc, 'span', 'ao-text-meta', ' · ' + textValue(entry.diagnostic?.summary))])
    ])
    diag.dataset.severity = entry.severity === 'warning' ? 'warning' : 'info'
    diag.dataset.code = diagnostic

    card.append(
      makeNode(doc, 'header', 'gov-wd-card__head', [
        makeNode(doc, 'div', 'gov-wd-card__title-wrap', [heading, meta]),
        meterBox,
        makeNode(doc, 'div', 'gov-wd-card__chips', [chip, pill(doc, status, '工单：' + statusLabel(status))])
      ]),
      diag,
      makeNode(doc, 'footer', 'gov-wd-card__foot', [
        makeNode(doc, 'span', 'gov-wd-liveness', [glyph(doc, 'help-circle'), '活性：未知（模型与进程均未推断）']),
        actions
      ])
    )
    return card
  }

  function render(focusKey) {
    const counts = state?.counts
    const monitor = state?.monitor
    const lastTick = timeLabel(monitor?.lastTickAt)
    tick.textContent = '最近巡检 ' + lastTick + ' · ' + (monitor?.timerActive === true ? '观察器运行中' :
      monitor?.timerActive === false ? '观察器计时器未运行' : '观察器状态未知')
    const entries = rows(state?.entries).filter(entry => groups.some(([key]) => key === entry?.category) && entry.terminal !== true)
    const waitingHistoryCount = entries.filter(entry => entry.live === false && entry.category === 'waiting_user').length
    const hasLiveAttention = (counts?.longSilence ?? 0) > 0 || (counts?.blocked ?? 0) > 0 ||
      (counts?.quotaBlocked ?? 0) > 0 || ((counts?.waitingUser ?? 0) - waitingHistoryCount) > 0
    const stateLabel = error
      ? '巡检快照不可用'
      : state?.status === 'attention' && hasLiveAttention
        ? '需关注 · 有运行告警'
        : state?.status === 'attention' && waitingHistoryCount > 0
          ? '运行正常 · 另有待验收'
          : state?.status === 'ok'
            ? '快照已读取 · 无巡检告警'
            : '等待只读快照'
    topState.dataset.status = error || (state?.status === 'attention' && hasLiveAttention)
      ? 'failed'
      : (state?.status === 'ok' || (state?.status === 'attention' && !hasLiveAttention)) ? 'done' : 'unknown'
    topState.replaceChildren(node(doc, 'span', 'ao-status__dot'), stateLabel)
    summary.textContent = '观察器：' + (monitor?.enabled === true ? '已启用' : monitor?.enabled === false ? '未启用' : '未知') +
      ' · 巡检间隔 ' + duration(monitor?.intervalMs) + (hasText(monitor?.eventType) ? ' · 事件 ' + textValue(monitor.eventType) : '')
    const countQuota = counts ? count(counts.quotaBlocked ?? 0) : '未知' // Intentionally optional for zero in the wire contract.
    const specs = [
      ['active','活跃运行',count(counts?.active),'窗口内正常进展','blue','play'],
      ['waiting_user','等待人工',count(counts?.waitingUser),'审批 / 提问 / 待验收',counts?.waitingUser > 0 ? 'amber' : 'neutral','hand'],
      ['long_silence','长静默告警',count(counts?.longSilence),'超过观察阈值（不判死）',counts?.longSilence > 0 ? 'red' : 'green','alert-octagon'],
      ['quota','额度阻塞',countQuota,'quota_blocked 待决策',Number(countQuota) > 0 ? 'orange' : 'green','gauge'],
      ['all','巡检间隔',duration(monitor?.intervalMs),'最近巡检 ' + lastTick,'neutral','clock']
    ]
    grid.replaceChildren()
    for (const [key, name, value, text, tone, ico] of specs) {
      const button = viewButton(doc, '', () => {filter = key === filter ? 'all' : key; render(key)}, {cls:'gov-kpi-card'})
      button.dataset.tone = tone
      button.setAttribute('aria-pressed', String(key !== 'all' && key === filter))
      button.replaceChildren(makeNode(doc, 'span', 'gov-kpi-card__top', [node(doc, 'span', null, name), glyph(doc, ico)]),
        node(doc, 'strong', 'gov-kpi-card__val ao-num', value), node(doc, 'span', 'ao-text-meta', text))
      grid.append(button)
      if (key === focusKey) button.focus()
    }
    list.replaceChildren()
    if (error) list.append(node(doc, 'p', 'ao-text-meta', '当前无法核实巡检数据，可手动刷新只读快照。'))
    if (!state) return
    if (filter === 'all' && counts?.longSilence === 0 && counts?.blocked === 0 && (counts?.quotaBlocked ?? 0) === 0) {
      const waitingHistory = entries.filter(entry => entry.live === false && entry.category === 'waiting_user').length
      const waitingLive = (counts?.waitingUser ?? 0) - waitingHistory
      if (waitingLive <= 0) {
        const detailText = waitingHistory > 0
          ? `0 项运行中长静默、0 项额度阻塞；另有 ${waitingHistory} 项已结束工单等待人工验收（非运行卡住）。`
          : '0 项长静默告警、0 项额度阻塞、0 项等待人工处理。'
        const banner = makeNode(doc, 'div', 'gov-wd-healthy-banner', [glyph(doc, 'check-circle'),
          makeNode(doc, 'div', null, [node(doc, 'strong', 'ao-text-card', '当前未观测到运行告警'),
            node(doc, 'p', 'ao-text-meta', detailText)])])
        banner.setAttribute('role', 'status')
        list.append(banner)
      }
    }
    let rendered = 0
    for (const [key, title, tone, ico] of groups) {
      const matches = entries.filter(entry => entry.category === key && (filter === 'all' || filter === key ||
        (filter === 'quota' && entry.structuredStatus?.quotaBlocked?.blocked === true)))
      if (!matches.length) continue
      const countBadge = node(doc, 'span', 'ao-count', String(matches.length))
      countBadge.dataset.tone = tone
      const section = makeNode(doc, 'section', 'gov-wd-group', [
        makeNode(doc, 'header', 'gov-wd-group__head', [glyph(doc, ico), node(doc, 'h3', 'ao-text-card', title), countBadge]),
        makeNode(doc, 'div', 'gov-wd-list', matches.map(buildCard))
      ])
      section.dataset.category = key
      section.setAttribute('aria-label', title)
      list.append(section)
      rendered += matches.length
    }
    if (!rendered) list.append(node(doc, 'p', 'ao-text-meta', '当前筛选下没有巡检条目。'))
    if (state.truncated === true) list.append(node(doc, 'p', 'ao-text-meta', '列表已截断；指标仍展示服务返回的计数。'))
  }

  function refresh() {
    if (disposed) return
    if (reading) {refreshAgain = true; return reading}
    reading = Promise.resolve().then(async () => {
      refreshButton.disabled = true
      try {
        do {
          refreshAgain = false
          try {
            const next = await call('watchdog.state', {includeTerminal:false})
            if (disposed) return
            if (next?.readOnly !== true || !Array.isArray(next.entries)) throw Error()
            state = next; error = ''
          } catch {
            if (disposed) return
            state = null; error = '巡检快照不可用'
          }
          render()
        } while (refreshAgain && !disposed)
      } finally {reading = null; refreshButton.disabled = false}
    })
    return reading
  }
  render()
  return {refresh, destroy() {disposed = true; root.remove()}}
}
