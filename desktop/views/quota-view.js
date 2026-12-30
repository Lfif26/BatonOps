import { statusKey } from '../status-map.js'

const unknown = '未知'
const warningAt = 80
const list = value => Array.isArray(value) ? value : []
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' ? value.trim() : ''
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const count = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : unknown
const harnessNames = new Map([
  ['codex','Codex CLI'],['dsh','DSH / DeepSeek'],['opencodex','OpenCodex'],['acp','Antigravity / ACP'],['gemini','Gemini CLI'],
])
const sourceNames = new Map([['dsh-cost-meter','dsh-cost-meter'],['dsh','DSH']])
const levelOrder = ['unknown','safe','warn','exhausted']
const levelText = {unknown:'遥测未知',safe:'充裕',warn:'警戒',exhausted:'额度耗尽'}
const levelStatus = {unknown:'unknown',safe:'done',warn:'approval',exhausted:'quota'}
const accessName = {day:'项目自然日预算',task:'单工单限额'}

function money(amount, currency) {
  return number(amount) && typeof currency === 'string' && /^[A-Z]{3,8}$/.test(currency)
    ? new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:8}).format(amount) + ' ' + currency
    : unknown
}
function stateFor(value, reached = false) {
  return reached || value >= 100 ? 'exhausted' : value >= warningAt ? 'warn' : value != null ? 'safe' : 'unknown'
}
function strongest(levels) {
  return levels.reduce((a,b) => levelOrder.indexOf(b) > levelOrder.indexOf(a) ? b : a,'unknown')
}
function resetInfo(value, now) {
  let stamp = Number.NaN
  if (Number.isSafeInteger(value) && value > 0) stamp = value < 1e12 ? value * 1000 : value
  else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && /(?:Z|[+-]\d\d:\d\d)$/.test(value)) stamp = Date.parse(value)
  const date = new Date(stamp)
  if (!Number.isFinite(date.getTime())) return null
  const elapsed = stamp <= now
  const seconds = Math.max(0,Math.ceil((stamp-now)/1000))
  const pad = n => String(n).padStart(2,'0')
  const duration = [Math.floor(seconds/3600),pad(Math.floor(seconds/60)%60),pad(seconds%60)].join(':')
  return {elapsed, at:date.toISOString(), duration}
}

function quotaWindows(report, adapter) {
  // Core stores native Codex rate updates as a flat primary meter. A flat
  // exhausted-account report may instead be the decisive secondary window.
  if (record(report?.primary) || record(report?.secondary)) {
    return adapter === 'codex' && (report.limitId == null || report.limitId === 'codex')
      ? [['5 小时窗口（primary · 5h）',report.primary],['周窗口（secondary · 7d）',report.secondary]]
      : [['订阅窗口额度',null]]
  }
  if (adapter === 'codex') {
    const legacyPrimary = report?.message === 'Codex rate limit update'
    return [['5 小时窗口（primary · 5h）',legacyPrimary ? report : null],['周窗口（secondary · 7d）',null]]
  }
  return [['订阅窗口额度',null]]
}

const degradedBridgeHealth = new Set(['timeout','service_unavailable','unavailable','read_failed','unsupported_method','invalid_response','busy'])
function costBridgeNote(bridge) {
  if (!record(bridge) || typeof bridge.health !== 'string' || !bridge.health || ['ok','no_record'].includes(bridge.health)) return ''
  if (bridge.health === 'missing_service') return '未配置费用服务（missing_service），未采集到的费用与余额为未知，不影响任务执行。'
  // Never surface raw health/message strings from unknown or older providers.
  const status = degradedBridgeHealth.has(bridge.health) ? '费用桥暂不可用' : '费用桥状态未识别'
  return status + '，本轮未采集到的费用与余额为未知，不影响任务执行。若持续出现，请检查费用桥配置。'
}

function projectKey(summary) {
  return text(summary?.project?.id) || text(summary?.project?.path)
}

export function createQuotaView({ container, call, onRefresh }) {
  const doc = container.ownerDocument
  const el = (tag, cls, content) => {
    const node = doc.createElement(tag)
    if (cls) node.className = cls
    if (content != null) node.textContent = content
    return node
  }
  const icon = (name, fallback, size = 'xs') => {
    const node = globalThis.AOBatonIcons?.icon(name, size) || el('span','ao-icon',fallback)
    node.setAttribute('aria-hidden','true')
    return node
  }
  const tag = (label,tone) => {
    const node = el('span','ao-tag',label)
    node.dataset.font = 'sans'
    if (tone) node.dataset.tone = tone
    return node
  }
  const pill = (state,label) => {
    const node = el('span','ao-status')
    node.dataset.status = statusKey(state)
    node.append(el('span','ao-status__dot'),el('span',null,label))
    return node
  }
  const root = el('section','ao-governance-mq gov-window--quota')
  const body = el('div','gov-page-body')
  const refreshButton = el('button','ao-btn ao-btn--ghost','刷新')
  refreshButton.type = 'button'
  refreshButton.dataset.size = 'sm'
  root.append(body)
  container.append(root)
  let summary = null, budget = null, selectedTask = '', scopedTask = null, destroyed = false
  let summaryRev = 0, projectRev = 0, taskRev = 0, requestRev = 0, currentFlight = null
  let quotaError = '', costError = ''

  function meterCard(title, glyph, marker, level, badge) {
    const card = el('article','gov-meter-card')
    card.dataset.level = level
    const heading = el('header','gov-meter-card__head')
    const label = el('div','gov-meter-card__title')
    label.append(icon(glyph,glyph === 'terminal' ? '⌘' : '◴','sm'),el('strong','ao-text-card',title),tag(marker))
    heading.append(label,pill(levelStatus[level],badge))
    card.append(heading)
    return card
  }

  function callout(title, detail) {
    const box = el('div','gov-blocked-callout')
    box.setAttribute('role','alert')
    const heading = el('div','gov-blocked-callout__head')
    heading.append(icon('alert-octagon','!'),el('strong','ao-text-card',title))
    box.append(heading,el('p','ao-text-meta',detail))
    return box
  }

  function issueNote(copy) {
    const box = el('div','gov-issue-note')
    box.append(icon('help-circle','?'),el('span',null,copy))
    return box
  }

  function meter(label, value, shown, level, left, right, threshold) {
    const row = el('div','gov-window-item')
    const head = el('div','gov-window-item__head')
    const val = el('span','gov-window-item__val',shown)
    val.dataset.level = level
    head.append(el('strong','ao-text-body',label),val)
    const bar = el('div','gov-bar-wrap')
    if (value != null) {
      const progress = el('progress','gov-progress')
      progress.dataset.level = level
      progress.max = 100
      progress.value = Math.min(100,value)
      progress.setAttribute('aria-label',label)
      progress.setAttribute('aria-valuetext',shown + ' · ' + left)
      const tick = el('span','gov-bar-threshold')
      tick.dataset.threshold = String(warningAt)
      tick.title = threshold
      tick.setAttribute('aria-hidden','true')
      bar.append(progress,tick)
    } else {
      const stripe = el('div','gov-bar-unknown')
      stripe.setAttribute('aria-hidden','true')
      bar.append(stripe)
    }
    const foot = el('div','gov-window-item__foot ao-text-meta')
    foot.append(el('span',null,left),right)
    row.append(head,bar,foot)
    return row
  }

  function subscriptionCards(now) {
    const reports = record(summary?.quota) ? summary.quota : {}
    const usages = record(summary?.usage) ? summary.usage : {}
    const byProfile = new Map()
    for (const item of list(summary?.profiles)) {
      if (text(item?.id)) byProfile.set(item.id,text(item.adapter))
    }
    // An absent profile list does not make arbitrary map keys into display names.
    for (const id of Object.keys(reports)) if (!byProfile.has(id)) {
      byProfile.set(id,harnessNames.has(id) ? id : '')
    }
    const runRows = list(summary?.runs)
    const tasks = new Map(list(summary?.tasks).filter(item => text(item?.id)).map(item => [item.id,item]))
    const byRunId = new Map(runRows.filter(run => text(run?.id)).map(run => [run.id,run]))
    const blocked = []
    const seenTasks = new Set()
    for (const run of runRows) {
      if (!text(run?.taskId) || seenTasks.has(run.taskId)) continue
      seenTasks.add(run.taskId)
      const task = tasks.get(run.taskId)
      const actual = task?.latestRunId ? byRunId.get(task.latestRunId) : run
      if (actual?.taskId === run.taskId && actual.status === 'quota_blocked' &&
        (!task?.status || task.status === 'blocked')) blocked.push(actual)
    }
    for (const run of blocked) if (text(run.profileId) && !byProfile.has(run.profileId)) {
      byProfile.set(run.profileId,text(run.adapter))
    }

    // Group subscription quota cards by Harness adapter so multiple profiles
    // sharing one CLI/subscription do not render duplicate cards.
    const groups = new Map()
    for (const [id,adapter] of byProfile) {
      const normalized = harnessNames.has(adapter) ? adapter : (harnessNames.has(id) ? id : '')
      const groupKey = normalized || ('other:' + id)
      if (!groups.has(groupKey)) groups.set(groupKey,{adapter:normalized || adapter, ids:[]})
      groups.get(groupKey).ids.push(id)
    }

    const scoreEntry = (entry, adapter) => {
      if (!entry) return -1
      const wins = quotaWindows(entry,adapter)
      let valid = 0, reported = 0
      for (const [,row] of wins) {
        if (row != null) reported++
        const reset = resetInfo(row?.resetsAt,now)
        if (number(row?.usedPercent) && row.usedPercent <= 100 && !reset?.elapsed) valid++
      }
      const acctReset = entry?.message === 'Codex account quota exhausted' ? resetInfo(entry.resetsAt,now) : null
      const acctExh = adapter === 'codex' && entry?.usedPercent === 100 && acctReset && !acctReset.elapsed
      const atMs = Date.parse(entry.at) || 0
      return (acctExh ? 1000 : 0) + valid * 100 + reported * 10 + (atMs > 0 ? 1 : 0)
    }

    const nodes = [], allLevels = []
    for (const {adapter, ids} of groups.values()) {
      let bestEntry = null, bestScore = -1, bestAt = -1
      for (const id of ids) {
        if (!Object.hasOwn(reports,id)) continue
        const candidate = reports[id]
        const s = scoreEntry(candidate,adapter)
        const at = Date.parse(candidate?.at) || 0
        if (s > bestScore || (s === bestScore && at > bestAt)) {
          bestScore = s; bestAt = at; bestEntry = candidate
        }
      }
      const entry = bestEntry
      const windows = quotaWindows(entry,adapter).map(([label,row]) => {
        const reset = resetInfo(row?.resetsAt,now)
        const pct = number(row?.usedPercent) && row.usedPercent <= 100 && !reset?.elapsed ? row.usedPercent : null
        return {label,reset,pct,level:stateFor(pct),reported:row != null}
      })
      const idSet = new Set(ids)
      const blockedRuns = blocked.filter(run => idSet.has(run.profileId))
      const accountReset = entry?.message === 'Codex account quota exhausted' ? resetInfo(entry.resetsAt,now) : null
      const accountExhausted = adapter === 'codex' && entry?.usedPercent === 100 && accountReset && !accountReset.elapsed
      const level = blockedRuns.length || accountExhausted ? 'exhausted' : strongest(windows.map(win => win.level))
      allLevels.push(level)
      const name = harnessNames.get(adapter) ?? 'Harness'
      const known = windows.some(win => win.pct != null)
      const badge = blockedRuns.length ? '耗尽阻塞' : levelText[level]
      const subtitle = known
        ? (ids.length > 1 ? 'Harness 实报窗口 · 覆盖 ' + ids.length + ' 个配置' : 'Harness 实报窗口')
        : (ids.length > 1 ? '无实报窗口 · 覆盖 ' + ids.length + ' 个配置' : '无实报窗口')
      const card = meterCard(name,adapter === 'codex' ? 'terminal' : 'cpu',subtitle,level,badge)
      for (const window of windows) {
        const time = el('span','ao-mono ao-num','重置时间：未知')
        if (window.reset && !window.reset.elapsed) {
          const exactUTC = el('time',null,window.reset.at.replace('T',' ').replace(/\.000Z$/,' UTC'))
          exactUTC.setAttribute('datetime',window.reset.at)
          time.replaceChildren('重置 ',exactUTC,' · 剩余 '+window.reset.duration)
        }
        const left = window.pct != null ? levelText[window.level] :
          window.reset?.elapsed ? '未知 · 上次窗口已到重置时间，等待新遥测' :
            window.reported ? '未知 · 未上报有效已用百分比' : '未知 · Harness 未上报额度窗口（不显示 0%）'
        card.append(meter(window.label,window.pct,window.pct == null ? unknown : window.pct+'%',window.level,left,time,
          '低额提醒线（已用 80% / 剩余 20%）'))
      }
      // Optional read-only Prompt Cache Hit Rate summary when reported by Harness usage.
      let totalIn = 0, totalCached = 0
      for (const id of ids) {
        const u = usages[id]
        if (number(u?.inputTokens) && u.inputTokens > 0 && number(u?.cachedInputTokens)) {
          totalIn += u.inputTokens
          totalCached += Math.min(u.inputTokens,u.cachedInputTokens)
        }
      }
      if (totalIn > 0) {
        const hitPct = Math.round((totalCached / totalIn) * 100)
        card.append(el('p','ao-text-meta ao-num','最近遥测 Prompt 缓存命中率：' + hitPct + '%'))
      }
      if (blockedRuns.length) {
        const refs = blockedRuns.map(run => text(run.taskId) + ' / ' + (text(run.id) || unknown))
        card.append(callout('受阻运行：'+refs.join('、'),'quota_blocked · 可在工单中换配置接力，或暂停等待额度重置。此面板只读，不会操作在途执行。'))
      } else if (accountExhausted) {
        card.append(callout('Codex 已报告账号额度耗尽','未上报是哪一窗口。重置时间：' + accountReset.at + '；剩余 '+accountReset.duration+'。'))
      }
      nodes.push(card)
    }
    if (blocked.some(run => !text(run.profileId))) {
      allLevels.push('exhausted')
      nodes.push(callout('存在额度受阻运行','quota_blocked · 执行配置未知，请在相应工单核对；本面板不做写操作。'))
    }
    if (!nodes.length) {
      const card = meterCard('订阅额度','cpu','无实报窗口','unknown','遥测未知')
      card.append(meter('订阅窗口额度',null,unknown,'unknown','未知 · 未收到 Harness 实报窗口。','重置时间：未知',''))
      nodes.push(card)
    }
    if (quotaError) nodes.unshift(issueNote(quotaError))
    return {nodes,level:strongest(allLevels)}
  }

  function costCards() {
    const taskSummary = list(summary?.tasks).find(task => task?.id === selectedTask)?.cost
    const selected = scopedTask?.task?.taskId === selectedTask ? scopedTask.task : taskSummary
    const fallbackTask = budget?.task?.taskId && (!selectedTask || budget.task.taskId === selectedTask) ? budget.task : null
    const task = selectedTask ? selected ?? fallbackTask : fallbackTask
    const day = budget?.day
    const settings = budget?.settings
    const dayDate = /^\d{4}-\d{2}-\d{2}$/.test(text(day?.day)) ? day.day : ''
    const currency = text(budget?.currency) || text(settings?.currency)
    const coverage = record(budget?.coverage) ? budget.coverage : null
    const warnings = list(budget?.issues)
    const unknownEvidence = warnings.some(issue => issue?.code === 'unreported_usage') ||
      (coverage?.unreportedRuns ?? 0) > 0
    const priceLabel = (amount,unit) => money(amount,unit)
    const specs = [
      ['day',day,dayDate,budget?.corrupt === true,unknownEvidence || !coverage || coverage.runs === 0 || (coverage.unmeasuredRuns ?? 0)>0],
      ['task',task,text(selectedTask || task?.taskId),budget?.corrupt === true || scopedTask?.corrupt === true,
        (scopedTask?.coverage?.unreportedRuns ?? taskSummary?.unreportedRuns ?? 0)>0 ||
        (scopedTask?.coverage?.unmeasuredRuns ?? taskSummary?.unmeasuredRuns ?? 0)>0 ||
        list(scopedTask?.issues).some(issue => issue?.code === 'unreported_usage')],
    ]
    const levels = [], rows = [], reached = []
    for (const [type,data,context,corrupt,partial] of specs) {
      const label = accessName[type]+(context ? '（'+context+'）' : '')
      const unit = text(data?.currency) || currency
      const nominalLimit = data ? data.limit : settings?.[type === 'day' ? 'dailyLimit' : 'taskLimit']
      const compatible = !record(data?.spendByCurrency) || Object.entries(data.spendByCurrency).every(([key,value]) => key === unit || value === 0)
      // Missing evidence and a reported 0 are not interchangeable. Only a
      // trustworthy portion can appear as reported spend under partial coverage.
      const spent = !corrupt && compatible && number(data?.spent) && (data.spent !== 0 || !partial) ? data.spent : null
      const limit = number(nominalLimit) ? nominalLimit : null
      const hit = !corrupt && compatible && data?.reached === true && limit != null
      const pct = spent != null && limit != null && limit > 0 ? Math.min(100,(spent / limit)*100) : hit ? 100 : null
      const level = stateFor(pct,hit)
      levels.push(level)
      if (hit) reached.push(type === 'task' ? 'task_limit' : 'daily_limit')
      const shown = priceLabel(spent,unit) + ' / ' +
        (limit == null && nominalLimit === null ? '未设置上限' : priceLabel(limit,unit))
      const left = corrupt ? '未知 · 费用台账无法核验' : hit ? '硬截断 · 阻止后续新派发' :
        level === 'warn' ? '软告警 · 已用至少 80%' : level === 'safe' ? '预算内' : spent == null ?
          '未知 · 缺少完整计量证据' : limit == null ? '未设置上限' : '未知 · 无可用预算比例'
      const right = spent != null && limit != null && number(data?.remaining) && !partial
        ? '剩余 '+priceLabel(data.remaining,unit) : '剩余：'+unknown
      rows.push(meter(label,pct,shown,level,left,el('span','ao-mono ao-num',right),'软告警线 80%'))
    }
    const level = strongest(levels)
    const card = meterCard('按量费用预算','gauge',currency || '币种未知',level,reached.length ? '硬截断 · 阻止后续派发' :
      level === 'safe' ? '预算内' : level === 'warn' ? '软告警' : '计量未知')
    card.append(...rows)
    if (reached.length) card.append(callout('已触发硬截断：阻止后续新派发（'+reached.join(' · ')+'）',
      '费用治理只阻止后续派发；不会终止在途 Run。未到账的费用报告到达后才计入台账。'))
    const coverageRow = el('div','gov-coverage-row')
    for (const [label,key] of [['执行','runs'],['已有费用证据','measuredRuns'],['未报告','unreportedRuns'],
      ['无法计量','unmeasuredRuns'],['在途无法计量','activeUnmeasuredRuns']]) {
      coverageRow.append(tag(label+' '+count(coverage?.[key])))
    }
    const table = el('table','gov-accounts-table')
    table.setAttribute('aria-label','按量费用累计来源台账')
    const head = el('thead'), cols = el('tr'), rowsHost = el('tbody')
    for (const [index,name] of ['费用来源','归属范围','累计金额','报告 / 重复'].entries()) {
      const cell = el('th',index > 1 ? 'gov-num-cell' : null,name)
      cell.setAttribute('scope','col')
      cols.append(cell)
    }
    head.append(cols)
    for (const account of budget?.corrupt ? [] : list(budget?.accounts)) {
      if (!record(account)) continue
      const row = el('tr')
      const scope = account.scope === 'native-session' ? '原生会话' : account.scope === 'run' ? '执行' : unknown
      // Never render raw account keys, provider strings, native session IDs or run IDs.
      row.append(el('td','ao-mono',sourceNames.get(account.source) ?? '来源未知'),
        el('td',null,scope),el('td','gov-num-cell',priceLabel(account.cumulative,account.currency)),
        el('td','gov-num-cell',count(account.reportCount)+' / '+count(account.duplicateReports)))
      rowsHost.append(row)
    }
    if (!rowsHost.childNodes.length) {
      const row = el('tr'), cell = el('td',null,'未知 · 暂无可核验的累计来源记录')
      cell.colSpan = 4
      row.append(cell); rowsHost.append(row)
    }
    table.append(head,rowsHost)
    const nodes = [card,coverageRow]
    const bridgeNote = costBridgeNote(summary?.bridge)
    if (bridgeNote) nodes.push(issueNote(bridgeNote))
    if (unknownEvidence) nodes.push(issueNote('存在未报告费用（unreported_usage）：缺失账单保持「未知」，已计量金额仅代表已报告部分，不按 0 或耗时补齐。'))
    if (budget?.corrupt) nodes.push(issueNote('费用台账无法核验：不显示未经验证的支出。'))
    if (costError) nodes.push(issueNote(costError))
    nodes.push(table)
    return {nodes,level,reached:reached.length>0}
  }

  function panel(title, eyebrow, marker, nodes, tone) {
    const section = el('section','gov-gov-panel')
    section.setAttribute('aria-label',title)
    const heading = el('header','gov-gov-panel__head'), copy = el('div')
    copy.append(el('span','gov-eyebrow',eyebrow),el('h3','ao-text-section',title))
    heading.append(copy,tag(marker,tone))
    const stack = el('div','gov-quota-stack')
    stack.append(...nodes)
    section.append(heading,stack)
    return section
  }

  function render() {
    if (destroyed) return
    const subscriptions = subscriptionCards(Date.now())
    const cost = costCards()
    const level = strongest([subscriptions.level,cost.level])
    const header = el('header','gov-mq-head')
    const title = el('div','gov-mq-head__copy'), actions = el('div','gov-mq-actions')
    title.append(tag('运行 · 额度与成本治理','accent'),el('h2','ao-text-page','模型额度与成本治理卡'))
    const badge = cost.reached ? '预算硬截断' : subscriptions.level === 'exhausted' ? '订阅额度受限' :
      level === 'warn' ? '警戒 · 接近窗口或日预算阈值' : levelText[level]
    actions.append(pill(levelStatus[level],badge),refreshButton)
    header.append(title,actions)
    const copy = el('div','gov-principle-bar__copy')
    copy.append(el('strong','ao-text-card','事实计量边界：缺失遥测显式标「未知」，绝不以工单耗时折算模型额度'),
      el('p','ao-text-meta','订阅窗口仅展示 Harness 实报的 usedPercent 与 resetsAt；按量费用预算只在派发前校验，不强杀在途 Worker。'))
    const principle = el('div','gov-principle-bar')
    principle.setAttribute('role','note')
    principle.append(icon('info','ⓘ','sm'),copy)
    const columns = el('div','gov-quota-columns')
    columns.setAttribute('aria-live','polite')
    columns.append(panel('订阅窗口额度','SUBSCRIPTION WINDOWS · SNAPSHOT.QUOTA','Harness 实报窗口',subscriptions.nodes),
      panel('按量成本预算','PAY-AS-YOU-GO · COST.BUDGET.STATE','派发前门禁',cost.nodes,'amber'))
    const foot = el('footer','gov-mq-foot ao-text-meta','低额提醒 ≤20% · 倒计时随快照或按需刷新更新')
    const tz = text(budget?.settings?.timezone)
    if (/^[A-Za-z0-9_+/-]{1,64}$/.test(tz)) foot.append(' · 自然日时区 '+tz)
    const wasFocused = doc.activeElement === refreshButton
    body.replaceChildren(header,principle,columns,foot)
    if (wasFocused) refreshButton.focus()
  }

  function setSummary(next) {
    if (destroyed || !record(next)) return
    if (projectKey(summary) === projectKey(next) && summary?.epoch === next.epoch &&
      Number.isSafeInteger(next.highWaterSeq) && Number.isSafeInteger(summary?.highWaterSeq) &&
      next.highWaterSeq < summary.highWaterSeq) return
    if (summary && (projectKey(summary) !== projectKey(next) ||
      (summary.epoch && next.epoch && summary.epoch !== next.epoch))) {
      ++projectRev; ++taskRev
      selectedTask = ''; scopedTask = null; budget = null; costError = ''
    }
    ++summaryRev
    summary = next; quotaError = ''
    render()
  }

  function refresh() {
    if (destroyed) return Promise.resolve()
    if (currentFlight?.p === projectRev && currentFlight?.t === taskRev) return currentFlight.op
    const startSummary = summaryRev, startProject = projectRev, startTask = taskRev
    const id = selectedTask
    const req = ++requestRev
    const op = Promise.resolve().then(async () => {
      // Process the summary first so a project/epoch switch clears scoped evidence
      // before any cost response from this call can render.
      try {
        const next = await call('snapshot.summary',{})
        if (destroyed || req !== requestRev || projectRev !== startProject) return
        if (!record(next) || !Array.isArray(next.tasks)) throw Error('invalid summary')
        if (startSummary === summaryRev) setSummary(next)
      } catch {
        if (destroyed || req !== requestRev) return
        if (startSummary === summaryRev) quotaError = summary ? '额度摘要刷新失败，保留上次快照。' : '额度摘要暂不可读。'
      }
      if (destroyed || req !== requestRev) return
      const costProject = projectRev, costTask = taskRev
      const read = params => Promise.resolve().then(() => call('cost.budget.state',params))
      const [report, scoped] = await Promise.allSettled([read({}),id && startProject === projectRev && startTask === taskRev ? read({taskId:id}) : null])
      if (destroyed || req !== requestRev || costProject !== projectRev || costTask !== taskRev) return
      if (report.status === 'fulfilled' && record(report.value) &&
        (!text(summary?.project?.id) || !text(report.value.projectId) || summary.project.id === report.value.projectId)) {
        budget = report.value
        costError = ''
      } else {
        budget = null
        costError = '费用台账暂不可读，预算与计量覆盖度为未知。'
      }
      scopedTask = scoped.status === 'fulfilled' && record(scoped.value) && scoped.value.task?.taskId === id &&
        (!text(budget?.projectId) || budget.projectId === scoped.value.projectId) ? scoped.value : null
      render()
    }).finally(() => { if (currentFlight?.op === op) {currentFlight = null; render()} })
    currentFlight = {p:startProject,t:startTask,op}
    return op
  }

  function setTask(id) {
    if (destroyed) return Promise.resolve()
    const next = text(id)
    if (next === selectedTask) return Promise.resolve()
    selectedTask = next
    scopedTask = null
    ++taskRev
    render()
    return refresh()
  }

  refreshButton.addEventListener('click',async () => {
    try { await onRefresh?.() } catch { /* Read the current project even if the host refresh failed. */ }
    await refresh()
  })
  render()
  return {ready:refresh(),refresh,setSummary,setTask,destroy() {destroyed = true; root.remove()}}
}
