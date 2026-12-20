'use strict'

// Watchdog 运行诊断面板。只读取 watchdog.state 并展示现有记录。
// 面板不唤醒、终止、恢复或重试任何执行，也不根据静默推断模型状态。
;(function (scope) {
  const STATE_METHOD = 'watchdog.state'
  const CATEGORY_LABELS = Object.freeze({
    waiting_user: '人工等待',
    long_silence: '长静默',
    blocked: '阻塞',
    active: '活跃',
    terminal: '已退出',
  })
  const CATEGORY_TONES = Object.freeze({
    waiting_user: 'review',
    long_silence: 'failed',
    blocked: 'blocked',
    active: 'running',
    terminal: 'done',
  })
  const EXECUTION_STATE_LABELS = Object.freeze({
    waiting_human: '人工等待',
    exited: '已退出',
    active: '执行中',
    blocked: '受阻待处理',
  })
  const THRESHOLD_SOURCE_LABELS = Object.freeze({
    default: '默认 10 分钟',
    'profile-half': '执行时限的一半',
    'profile-half-capped': '执行时限一半，10 分钟封顶',
  })
  const STATUS_LABELS = Object.freeze({
    queued: '待派单', waiting: '等待依赖', running: '运行中', review: '待验收',
    done: '已完成', failed: '失败', blocked: '受阻', cancelled: '已取消',
    starting: '启动中', succeeded: '成功', completed: '已完成', waiting_input: '等待回答',
    waiting_user: '等待用户', stopping: '正在停止', lost: '已失联', interrupted: '已中断',
    stopped: '已停止', paused: '已暂停', quota_blocked: '额度阻塞', external: '原生会话跟进中',
    changes_requested: '已要求返工', superseded: '已由新版接替',
  })

  function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  function text(value, fallback = '') {
    return value == null ? fallback : String(value)
  }

  function list(value) {
    return Array.isArray(value) ? value : []
  }

  function finite(value, fallback = 0) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
  }

  function statusLabel(value) {
    const key = text(value)
    return Object.hasOwn(STATUS_LABELS, key) ? STATUS_LABELS[key] : key || '未知'
  }

  function durationText(value) {
    const ms = finite(value, 0)
    const seconds = Math.max(0, Math.round(ms / 1000))
    if (seconds < 60) return seconds + ' 秒'
    const minutes = Math.floor(seconds / 60)
    const restSeconds = seconds % 60
    if (minutes < 60) return minutes + ' 分' + (restSeconds ? ' ' + restSeconds + ' 秒' : '')
    const hours = Math.floor(minutes / 60)
    const restMinutes = minutes % 60
    if (hours < 24) return hours + ' 小时' + (restMinutes ? ' ' + restMinutes + ' 分' : '')
    const days = Math.floor(hours / 24)
    const restHours = hours % 24
    return days + ' 天' + (restHours ? ' ' + restHours + ' 小时' : '')
  }

  function clock(value) {
    const raw = text(value)
    if (!raw) return '—'
    const date = new Date(raw)
    return Number.isNaN(date.valueOf()) ? raw : date.toLocaleString('zh-CN', {hour12:false})
  }

  function normaliseRequest(value) {
    if (!isRecord(value) || !text(value.requestId)) return null
    return {
      requestId: text(value.requestId),
      question: text(value.question, 'Worker 请求确认'),
      choices: list(value.choices).map(item => text(item)).filter(Boolean),
      approval: value.approval === true,
      requestedAt: value.requestedAt == null ? null : text(value.requestedAt),
      detail: text(value.detail),
    }
  }

  function normaliseAction(value) {
    if (!isRecord(value) || value.mutates !== false) return null
    const kind = text(value.kind)
    if (!['task', 'run', 'request'].includes(kind)) return null
    return {
      id: text(value.id),
      label: text(value.label, '查看'),
      kind,
      taskId: text(value.taskId),
      runId: text(value.runId),
      ...(value.requestId == null ? {} : {requestId:text(value.requestId)}),
      mutates: false,
    }
  }

  function normaliseAttention(value) {
    if (!isRecord(value) || !Number.isSafeInteger(value.seq)) return null
    return {
      seq: value.seq,
      at: value.at == null ? null : text(value.at),
      taskId: value.taskId == null ? null : text(value.taskId),
      runId: value.runId == null ? null : text(value.runId),
      phaseId: text(value.phaseId),
      message: text(value.message),
      noProgressMs: finite(value.noProgressMs),
      thresholdMs: finite(value.thresholdMs),
    }
  }

  function normaliseEntry(value) {
    if (!isRecord(value) || !text(value.taskId) || !text(value.runId)) return null
    const category = Object.hasOwn(CATEGORY_LABELS, value.category) ? value.category : 'active'
    const executionState = Object.hasOwn(EXECUTION_STATE_LABELS, value.executionState) ? value.executionState :
      category === 'waiting_user' ? 'waiting_human' : category === 'terminal' ? 'exited' : category === 'blocked' ? 'blocked' : 'active'
    const thresholdSource = Object.hasOwn(THRESHOLD_SOURCE_LABELS, value.thresholdSource) ? value.thresholdSource : 'default'
    const diagnostic = isRecord(value.diagnostic) ? value.diagnostic : {}
    return {
      id: text(value.id, text(value.taskId) + ':' + text(value.runId)),
      taskId: text(value.taskId),
      taskTitle: text(value.taskTitle, text(value.taskId)),
      taskStatus: text(value.taskStatus),
      taskKind: text(value.taskKind, 'worker'),
      runId: text(value.runId),
      runStatus: text(value.runStatus),
      profileId: text(value.profileId),
      profileName: text(value.profileName, text(value.profileId, '未记录')),
      adapter: text(value.adapter),
      category,
      executionState,
      severity: value.severity === 'warning' ? 'warning' : 'info',
      terminal: value.terminal === true,
      liveness: 'unknown',
      live: value.live === true,
      startedAt: value.startedAt == null ? null : text(value.startedAt),
      updatedAt: value.updatedAt == null ? null : text(value.updatedAt),
      lastProgressAt: value.lastProgressAt == null ? null : text(value.lastProgressAt),
      lastEventAt: value.lastEventAt == null ? null : text(value.lastEventAt),
      noProgressMs: finite(value.noProgressMs),
      runAgeMs: finite(value.runAgeMs),
      waitingMs: value.waitingMs == null ? null : finite(value.waitingMs),
      timeoutMs: value.timeoutMs == null ? null : finite(value.timeoutMs),
      thresholdMs: finite(value.thresholdMs, 10 * 60_000),
      thresholdSource,
      pendingRequests: list(value.pendingRequests).map(normaliseRequest).filter(Boolean),
      diagnostic: {
        code: text(diagnostic.code, 'ACTIVE'),
        summary: text(diagnostic.summary, '没有可复核的诊断摘要。'),
        liveness: 'not_inferred',
        modelHealth: 'unknown',
        processHealth: 'unknown',
      },
      safeActions: list(value.safeActions).map(normaliseAction).filter(Boolean),
    }
  }

  function normaliseState(value) {
    if (!isRecord(value)) throw new Error('核心返回的 Watchdog 状态无效')
    const entries = list(value.entries).map(normaliseEntry).filter(Boolean)
    const recentAttention = list(value.recentAttention).map(normaliseAttention).filter(Boolean)
    const rawMonitor = isRecord(value.monitor) ? value.monitor : {}
    const rawCounts = isRecord(value.counts) ? value.counts : {}
    const counts = {
      total: Number.isSafeInteger(rawCounts.total) ? rawCounts.total : entries.length,
      active: Number.isSafeInteger(rawCounts.active) ? rawCounts.active : entries.filter(entry => entry.category === 'active').length,
      waitingUser: Number.isSafeInteger(rawCounts.waitingUser) ? rawCounts.waitingUser : entries.filter(entry => entry.category === 'waiting_user').length,
      longSilence: Number.isSafeInteger(rawCounts.longSilence) ? rawCounts.longSilence : entries.filter(entry => entry.category === 'long_silence').length,
      blocked: Number.isSafeInteger(rawCounts.blocked) ? rawCounts.blocked : entries.filter(entry => entry.category === 'blocked').length,
      terminal: Number.isSafeInteger(rawCounts.terminal) ? rawCounts.terminal : entries.filter(entry => entry.category === 'terminal').length,
      attention: Number.isSafeInteger(rawCounts.attention) ? rawCounts.attention : entries.filter(entry => entry.severity === 'warning').length,
    }
    return {
      version: Number.isSafeInteger(value.version) ? value.version : 1,
      generatedAt: text(value.generatedAt),
      readOnly: true,
      status: value.status === 'attention' || counts.attention ? 'attention' : 'ok',
      counts,
      summary: text(value.summary),
      truncated: value.truncated === true,
      capabilities: {
        readOnly: true,
        autoWake: false,
        autoKill: false,
        autoRetry: false,
        infersDeathFromSilence: false,
      },
      entries,
      recentAttention,
      monitor: {
        enabled: rawMonitor.enabled === true,
        timerActive: rawMonitor.timerActive === true,
        activeRuns: finite(rawMonitor.activeRuns),
        intervalMs: finite(rawMonitor.intervalMs),
        eventType: text(rawMonitor.eventType, 'watchdog.attention'),
        emittedThisProcess: finite(rawMonitor.emittedThisProcess),
        lastTickAt: rawMonitor.lastTickAt == null ? null : text(rawMonitor.lastTickAt),
        lastAttentionAt: rawMonitor.lastAttentionAt == null ? null : text(rawMonitor.lastAttentionAt),
        lastError: text(rawMonitor.lastError),
      },
    }
  }

  function summaryText(state) {
    if (!isRecord(state)) return '尚未读取 Watchdog 诊断。'
    const counts = isRecord(state.counts) ? state.counts : {}
    return [
      '活跃 ' + finite(counts.active, 0),
      '等待人 ' + finite(counts.waitingUser, 0),
      '长静默 ' + finite(counts.longSilence, 0),
      '阻塞 ' + finite(counts.blocked, 0),
      '已退出 ' + finite(counts.terminal, 0),
      '需关注 ' + finite(counts.attention, 0),
    ].join(' · ')
  }

  function entryTitle(entry) {
    return entry?.taskTitle || entry?.taskId || '未命名工单'
  }

  function thresholdText(entry) {
    const source = THRESHOLD_SOURCE_LABELS[entry?.thresholdSource] || THRESHOLD_SOURCE_LABELS.default
    return durationText(entry?.thresholdMs) + '（' + source + '）'
  }

  function element(doc, tag, value, className) {
    const node = doc.createElement(tag)
    if (value != null) node.textContent = text(value)
    if (className) node.className = className
    return node
  }

  function facts(doc, rows) {
    const listNode = element(doc, 'dl', null, 'fields-grid')
    for (const [name, value] of rows) listNode.append(element(doc, 'dt', name), element(doc, 'dd', value))
    return listNode
  }

  function button(doc, name, action, disabled = false, title = '') {
    const node = element(doc, 'button', name)
    node.type = 'button'
    node.disabled = disabled
    if (title) node.title = title
    node.onclick = action
    return node
  }

  function actionHandler(action, ctx) {
    if (!action || action.mutates !== false) return null
    if (action.kind === 'request') return typeof ctx?.openApprovals === 'function' ?
      () => ctx.openApprovals({taskId:action.taskId, runId:action.runId, requestId:action.requestId}) :
      (typeof ctx?.selectTask === 'function' ? () => ctx.selectTask(action.taskId) : null)
    if (action.kind === 'run') return typeof ctx?.selectRun === 'function' ?
      () => ctx.selectRun(action.taskId, action.runId) :
      (typeof ctx?.selectTask === 'function' ? () => ctx.selectTask(action.taskId) : null)
    if (action.kind === 'task' && typeof ctx?.selectTask === 'function') return () => ctx.selectTask(action.taskId)
    return null
  }

  function renderEntry(doc, entry, ctx) {
    const row = element(doc, 'article', null, 'plugin watchdog-row')
    if (row.dataset) {
      row.dataset.category = entry.category
      row.dataset.taskId = entry.taskId
      row.dataset.runId = entry.runId
    }
    const heading = element(doc, 'div', null, 'rowline')
    heading.append(element(doc, 'strong', entryTitle(entry)))
    const badges = element(doc, 'span', null, 'actions')
    badges.append(element(doc, 'span', CATEGORY_LABELS[entry.category], 'badge ' + CATEGORY_TONES[entry.category]))
    badges.append(element(doc, 'span', EXECUTION_STATE_LABELS[entry.executionState], 'badge ' + entry.executionState))
    badges.append(element(doc, 'span', '工单 ' + statusLabel(entry.taskStatus), 'badge ' + entry.taskStatus))
    badges.append(element(doc, 'span', '执行 ' + statusLabel(entry.runStatus), 'badge ' + entry.runStatus))
    heading.append(badges)
    row.append(heading)
    row.append(facts(doc, [
      ['工单', entry.taskId],
      ['执行', entry.runId],
      ['执行配置', [entry.profileName, entry.adapter].filter(Boolean).join(' · ') || '未记录'],
      ['最近进展', clock(entry.lastProgressAt)],
      ['最近事件', clock(entry.lastEventAt)],
      ['无进展', durationText(entry.noProgressMs)],
      ['执行时长', durationText(entry.runAgeMs)],
      ['执行阶段', EXECUTION_STATE_LABELS[entry.executionState]],
      ['执行时限', entry.timeoutMs == null || entry.timeoutMs === 0 ? '未设置' : durationText(entry.timeoutMs)],
      ['静默观察阈值', thresholdText(entry)],
      ['活性', '未知（模型与进程均未确认）'],
      ['核心句柄', entry.live ? '当前核心有执行句柄' : '当前核心未登记执行句柄'],
    ]))
    row.append(element(doc, 'p', entry.diagnostic.summary, entry.severity === 'warning' ? 'problem text' : 'text'))
    row.append(element(doc, 'p', '人工等待与执行退出按持久状态区分。静默不证明模型离线，活性保持未知。', 'subtle'))
    if (entry.pendingRequests.length) {
      const requests = element(doc, 'section')
      requests.append(element(doc, 'h4', '待处理请求'))
      for (const request of entry.pendingRequests) {
        const line = element(doc, 'div', null, 'approval-inbox-row')
        line.append(element(doc, 'strong', (request.approval ? '审批 · ' : '回答 · ') + request.question),
          element(doc, 'span', '请求 ' + request.requestId + (request.requestedAt ? ' · ' + clock(request.requestedAt) : ''), 'mono subtle'))
        if (request.detail) line.append(element(doc, 'p', request.detail, 'text'))
        if (request.choices.length) line.append(element(doc, 'p', '选项 ' + request.choices.join(' / '), 'subtle'))
        requests.append(line)
      }
      row.append(requests)
    }
    const actions = element(doc, 'div', null, 'actions')
    for (const action of entry.safeActions) {
      const handler = actionHandler(action, ctx)
      actions.append(button(doc, action.label, () => {
        if (!handler) return
        Promise.resolve().then(handler).catch(error => ctx?.notify?.(error.message || String(error)))
      }, !handler, handler ? '只读定位，不改变运行状态' : '当前看板未提供该定位入口'))
    }
    if (actions.childNodes.length) row.append(actions)
    return row
  }

  function renderWatchdog(doc, rawState, ctx) {
    const state = normaliseState(rawState)
    const container = element(doc, 'div', null, 'watchdog')
    container.append(element(doc, 'h3', '运行诊断'), element(doc, 'p', summaryText(state), state.counts.attention ? 'problem text' : 'text'),
      element(doc, 'p', '人工等待、执行已退出和活性未知分开显示。静默只表示观察窗口内没有新增执行记录，本面板不会唤醒、终止或重试执行。', 'subtle'))
    const monitor = state.monitor
    container.append(element(doc, 'p', '本地观察器 · ' + (monitor.enabled ? '已启用' : '已关闭') +
      ' · ' + (monitor.timerActive ? '定时器运行中' : '定时器停止') + ' · 活动 Run ' + monitor.activeRuns +
      (monitor.intervalMs ? ' · 每 ' + durationText(monitor.intervalMs) + ' 检查' : ''), 'subtle'))
    if (!monitor.enabled) container.append(element(doc, 'p', '在项目架构的 Watchdog 模块中启用后，本地观察器会随活动 Run 自动运行。', 'subtle'))
    if (monitor.lastError) container.append(element(doc, 'p', '本地观察器错误 · ' + monitor.lastError, 'problem text'))
    if (state.generatedAt) container.append(element(doc, 'p', '读取于 ' + clock(state.generatedAt) + (state.truncated ? ' · 结果已按上限截断' : ''), 'subtle'))
    if (state.recentAttention.length) {
      const attention = element(doc, 'section')
      attention.append(element(doc, 'h4', '最近本地提醒'))
      for (const item of state.recentAttention.slice(0, 8)) {
        const row = element(doc, 'article', null, 'plugin watchdog-attention')
        row.append(element(doc, 'strong', item.message || '执行静默提醒'),
          element(doc, 'span', '事件 ' + item.seq + ' · ' + clock(item.at) + ' · ' + (item.taskId || '项目') +
            (item.runId ? ' / ' + item.runId : ''), 'mono subtle'),
          element(doc, 'p', '无进展 ' + durationText(item.noProgressMs) + ' · 观察阈值 ' + durationText(item.thresholdMs), 'text'))
        attention.append(row)
      }
      container.append(attention)
    }
    if (!state.entries.length) {
      container.append(element(doc, 'p', '没有可诊断的执行记录。', 'empty-inline'))
      return container
    }
    for (const entry of state.entries) container.append(renderEntry(doc, entry, ctx))
    return container
  }

  async function openWatchdog(ctx, options = {}) {
    const doc = options.doc || (typeof document === 'undefined' ? null : document)
    if (!doc || typeof ctx?.openDialog !== 'function' || typeof ctx?.call !== 'function') {
      throw new Error('Watchdog 面板缺少看板上下文')
    }
    const params = {}
    for (const name of ['taskId', 'runId']) {
      if (typeof options[name] === 'string' && options[name].trim()) params[name] = options[name].trim()
    }
    if (options.includeTerminal === false) params.includeTerminal = false
    if (Number.isSafeInteger(options.limit)) params.limit = options.limit
    const shell = element(doc, 'div')
    const status = element(doc, 'p', '正在读取 Watchdog 诊断', 'subtle')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    const refresh = button(doc, '刷新诊断', () => load())
    shell.append(status, refresh)
    ctx.openDialog('Watchdog 运行诊断', [shell])

    async function load() {
      refresh.disabled = true
      status.textContent = '正在读取 Watchdog 诊断'
      try {
        const state = await ctx.call(STATE_METHOD, params)
        const view = renderWatchdog(doc, state, ctx)
        view.append(refresh)
        shell.replaceChildren(view)
      } catch (error) {
        status.textContent = '读取失败 · ' + (error?.message || String(error))
        shell.replaceChildren(status, refresh)
      } finally {
        refresh.disabled = false
      }
    }

    await load()
    return {reload:load, params}
  }

  scope.boardWatchdog = {
    STATE_METHOD,
    CATEGORY_LABELS,
    CATEGORY_TONES,
    EXECUTION_STATE_LABELS,
    THRESHOLD_SOURCE_LABELS,
    STATUS_LABELS,
    statusLabel,
    durationText,
    thresholdText,
    summaryText,
    entryTitle,
    normaliseState,
    renderWatchdog,
    openWatchdog,
  }
})(typeof window === 'undefined' ? globalThis : window)
