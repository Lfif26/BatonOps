const viewModules = {
  workbench: () => import('./views/workbench-view.js').then(m => m.createWorkbenchView),
  flow: () => import('./views/project-flow-view.js').then(m => m.createProjectFlowView),
  business: () => import('./views/project-flow-view.js').then(m => m.createProjectFlowView),
  inbox: () => import('./views/approval-inbox-view.js').then(m => m.createApprovalInboxView),
  watchdog: () => import('./views/watchdog-view.js').then(m => m.createWatchdogView),
  milestones: () => import('./views/milestones-view.js').then(m => m.createMilestonesView),
  quota: () => import('./views/quota-view.js').then(m => m.createQuotaView),
}

const rows = value => Array.isArray(value) ? value : []
const cursorFields = ['epoch','seq','taskRevisions','runFingerprints','taskFingerprints','recentEventFingerprints',
  'taskOrder','runOrder','recentEventOrder','metaFingerprint','countsFingerprint','requestsFingerprint']
const fallbackCursor = ({epoch,highWaterSeq}) => ({epoch,seq:highWaterSeq})
const liveRunStates = new Set(['running','starting','stopping','waiting_input','waiting_user','queued'])
const pageScrollViews = new Set(['flow','business','milestones','watchdog','quota','inbox'])

function checkedCursor(summary, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      value.epoch !== summary.epoch || value.seq !== summary.highWaterSeq ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !cursorFields.includes(key)))
    return fallbackCursor(summary)
  return Object.fromEntries(cursorFields.filter(key => Object.hasOwn(value,key)).map(key => [key,value[key]]))
}
const unsupported = error => /未知操作.*snapshot\.summary|(?:unknown|unsupported|not implemented).*snapshot\.summary|snapshot\.summary.*(?:unknown|unsupported|not implemented)/i.test(error.message)

function checkedSummary(summary) {
  if (summary?.version !== 1 || typeof summary.epoch !== 'string' || !summary.epoch.trim() ||
      !Number.isSafeInteger(summary.highWaterSeq) || summary.highWaterSeq < 0 || !summary.project?.path ||
      !['tasks','runs','recentEvents','pendingRequests'].every(key => Array.isArray(summary[key]))) {
    throw Error('核心返回的工单摘要无效')
  }
  return {...summary,cursor:checkedCursor(summary,summary.cursor)}
}

function patch(rows, changed, removed, order) {
  const byId = new Map(rows.map(row => [row.id,row]))
  for (const id of removed) byId.delete(id)
  for (const row of changed) byId.set(row.id,row)
  const ids = order ?? [...byId.keys()]
  if (new Set(ids).size !== ids.length || !ids.every(id => byId.has(id))) throw Error('增量数据不完整')
  return ids.map(id => byId.get(id))
}

function applyDelta(previous, delta) {
  if (delta?.mode === 'full_rebuild') {
    const summary = checkedSummary({...delta.summary,cursor:delta.nextCursor ?? delta.summary?.cursor})
    return {summary,change:{...delta,summary,nextCursor:summary.cursor},previous}
  }
  if (delta?.mode !== 'delta' || delta.epoch !== previous.epoch || delta.fromSeq !== previous.highWaterSeq ||
      !Number.isSafeInteger(delta.highWaterSeq) || delta.highWaterSeq < delta.fromSeq) throw Error('增量游标不匹配')
  if (delta.unchanged === true) {
    if (delta.highWaterSeq !== delta.fromSeq) throw Error('增量数据不完整')
    const nextCursor = checkedCursor(previous,delta.nextCursor ?? previous.cursor)
    return {summary:previous,change:{...delta,nextCursor},previous}
  }
  const events = new Map([...previous.recentEvents,...rows(delta.newEvents),...rows(delta.changedRecentEvents)]
    .map(event => [event.seq,event]))
  const recentEvents = (delta.recentEventOrder ?? previous.recentEvents.map(event => event.seq)).map(seq => events.get(seq))
  if (recentEvents.some(event => !event)) throw Error('增量事件窗口不完整')
  const summary = checkedSummary({...previous,...delta.meta,highWaterSeq:delta.highWaterSeq,counts:delta.counts,
    cursor:delta.nextCursor ?? previous.cursor,
    tasks:patch(previous.tasks,delta.changedTasks,delta.removedTaskIds,delta.taskOrder),
    runs:patch(previous.runs,delta.changedRuns,delta.removedRunIds,delta.runOrder),
    pendingRequests:delta.pendingRequests,recentEvents})
  const removals = (oldRows, newRows) => {
    const ids = new Set(newRows.map(row => row.id))
    return oldRows.filter(row => !ids.has(row.id)).map(row => row.id)
  }
  return {summary,previous,change:{...delta,nextCursor:summary.cursor,
    removedTaskIds:removals(previous.tasks,summary.tasks),removedRunIds:removals(previous.runs,summary.runs)}}
}

function clockShort() {
  return new Intl.DateTimeFormat('zh-CN', {hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date())
}

export function createM11Workspace({
  call, onSummary, onError, onRecovered, onLegacy, onClassic, onOpenHistory,
  onCreateTask, onSidebarAction, onOpenPanel, onOpenSupervisor,
  scheduler = globalThis, intervalMs = 2000,
}) {
  const byId = id => document.getElementById(id)
  const shell = byId('workbench')
  const stage = byId('m11-stage')
  const classic = byId('m11-classic')
  const refreshBtn = byId('m11-refresh')
  const sidebarToggle = byId('sidebar-toggle')
  const themeToggle = byId('theme-toggle')
  const topbarSearch = byId('topbar-search')
  const topbarSupervisor = byId('topbar-supervisor')
  const topbarOpenSupervisor = byId('topbar-open-supervisor')
  const inboxDrawer = byId('ao-inbox-drawer')
  const inboxDrawerBody = byId('ao-inbox-drawer-body')
  const inboxDrawerClose = byId('ao-inbox-drawer-close')
  const navViews = [...document.querySelectorAll('#ao-sidebar .ao-nav__item[data-view]')]
  const navActions = [...document.querySelectorAll('#ao-sidebar .ao-nav__item[data-action]')]

  let active = false, generation = 0, selected = 'workbench'
  let summary, readFlight, mount, drawer, drawerFlight, legacy = false
  let inboxMount = null
  let businessCache = null // { key, value }

  function updateShellChrome() {
    const modern = Boolean(summary) && !legacy
    if (shell) shell.dataset.legacy = String(!modern)
    if (refreshBtn) refreshBtn.hidden = !active || legacy
    if (sidebarToggle) sidebarToggle.hidden = !modern
    if (topbarSearch) topbarSearch.hidden = !modern
    if (topbarSupervisor) topbarSupervisor.hidden = !modern
    if (topbarOpenSupervisor) topbarOpenSupervisor.hidden = !modern
    if (classic) classic.hidden = modern
    if (stage) {
      stage.hidden = !modern
      if (pageScrollViews.has(selected)) stage.dataset.scroll = 'page'
      else delete stage.dataset.scroll
    }
    for (const item of navViews) {
      const current = item.dataset.view === selected
      if (current) item.setAttribute('aria-current', 'page')
      else item.removeAttribute('aria-current')
    }
    if (!summary) return

    // Workbench attention badge (pending requests + review + failed/blocked)
    const pendingCount = rows(summary.pendingRequests).filter(r => r && r.answerable !== false && !r.expired).length
    const attentionTasks = rows(summary.tasks).filter(t => ['review','failed','blocked'].includes(t?.status)).length
    const wbBadge = byId('nav-workbench-count')
    if (wbBadge) {
      const total = pendingCount + attentionTasks
      wbBadge.hidden = !total
      wbBadge.textContent = total > 99 ? '99+' : String(total)
    }

    // Topbar Supervisor chip + quick-open session button
    const sup = summary.project?.supervisor
    const supConflict = Boolean(summary.project?.supervisorConflict || summary.project?.supervisorMigrationConflict)
    const supThreadId = typeof sup === 'string' ? sup.trim() : (typeof sup?.threadId === 'string' ? sup.threadId.trim() : '')
    const supBound = Boolean(supThreadId)
    const supNative = sup && Object.hasOwn(sup, 'nativeLink') ? sup.nativeLink :
      (['codex', 'opencodex'].includes(sup?.harness) && /^[\w-]+$/.test(supThreadId) ? 'codex://threads/' + supThreadId : '')
    const supOpenable = !supConflict && Boolean(sup?.canOpen ?? (supNative || supBound))
    if (topbarSupervisor) {
      topbarSupervisor.hidden = !modern
      const badge = byId('topbar-supervisor-badge')
      const lbl = byId('topbar-supervisor-label')
      const meta = byId('topbar-supervisor-meta')
      if (badge) badge.dataset.status = supConflict ? 'blocked' : supBound ? 'running' : 'queued'
      if (lbl) lbl.textContent = supConflict ? '总控冲突' : supBound ? '总控已连接' : '总控未绑定'
      if (meta) meta.textContent = supBound ? (sup?.harness || 'codex') : ''
    }
    if (topbarOpenSupervisor) {
      topbarOpenSupervisor.hidden = !modern
      topbarOpenSupervisor.dataset.mode = supOpenable ? 'open' : 'bind'
      topbarOpenSupervisor.className = supOpenable ? 'ao-btn ao-btn--primary' : 'ao-btn'
      topbarOpenSupervisor.title = supOpenable ? '一键打开项目总控原生会话' : '打开项目总控面板进行绑定或启动'
      const openLbl = byId('topbar-open-supervisor-label')
      if (openLbl) openLbl.textContent = supOpenable ? '打开总控会话 ↗' : '绑定 / 打开总控'
    }

    // Statusbar 24px
    const sbSync = byId('sb-sync')
    const sbBranch = byId('sb-branch')
    const sbWorkers = byId('sb-workers')
    const sbDrain = byId('sb-drain')
    if (sbSync) sbSync.textContent = '已同步 · ' + clockShort()
    if (sbBranch) {
      const branch = summary.project?.branch || byId('active-project-branch')?.textContent || ''
      sbBranch.textContent = branch && branch !== '未知' ? '分支 ' + branch : ''
    }
    if (sbWorkers) {
      const activeRuns = rows(summary.runs).filter(r => r?.live === true || liveRunStates.has(r?.status)).length
      const cap = summary.project?.concurrency
      sbWorkers.textContent = cap ? `活动 Worker ${activeRuns}/${cap}` : `活动 Worker ${activeRuns}`
    }
    if (sbDrain) {
      sbDrain.textContent = summary.project?.draining ? '收尾：排空中' : '收尾：正常'
    }
  }

  function clearView() {
    const previous = mount
    mount = null
    previous?.view?.destroy?.()
    drawer?.destroy?.()
    drawer = drawerFlight = null
    stage?.replaceChildren()
  }

  function closeInboxDrawer() {
    if (inboxMount) {
      const prev = inboxMount
      inboxMount = null
      prev.view?.destroy?.()
      inboxDrawerBody?.replaceChildren()
    }
    if (inboxDrawer?.open) inboxDrawer.close()
  }

  let ticket = 0, timer, syncFlight, failures = 0, disconnected = false
  const visible = () => active && !legacy && !document.hidden
  function cancelTimer() {
    if (timer !== undefined) scheduler.clearTimeout(timer)
    timer = undefined
  }
  function schedule() {
    cancelTimer()
    if (!visible() || !summary || failures >= 4) return
    const delay = Math.min(30000, intervalMs * 2 ** failures)
    timer = scheduler.setTimeout(() => refresh({automatic:true}),delay)
  }

  function read(automatic = false) {
    if (readFlight) return readFlight
    const scope = generation, request = ticket, previous = summary
    const current = () => active && !legacy && generation === scope && request === ticket && summary === previous
    const op = Promise.resolve().then(async () => {
      if (!current()) return
      let packet
      try {
        if (previous) {
          let delta
          try {
            delta = await call('snapshot.delta',{cursor:previous.cursor})
          } catch (error) {
            // A transport outage is not a cursor gap. Only explicit refresh tries the narrow fallback.
            if (automatic && !/cursor|游标/i.test(error.message)) throw error
          }
          if (!current()) return
          try {
            packet = applyDelta(previous,delta)
            if ((delta.epoch !== undefined && packet.summary.epoch !== delta.epoch) ||
                (delta.highWaterSeq !== undefined && packet.summary.highWaterSeq !== delta.highWaterSeq) ||
                (delta.nextCursor && (delta.nextCursor.seq !== packet.summary.highWaterSeq ||
                  delta.nextCursor.epoch !== packet.summary.epoch))) packet = undefined
          } catch {
            packet = undefined
          }
        }
        if (!packet) {
          const result = await call('snapshot.summary',{})
          if (!current()) return
          if (!previous && result === true) {
            legacy = true
            return
          }
          const checked = checkedSummary(result)
          packet = {summary:checked,previous,
            change:{mode:'full_rebuild',summary:checked,nextCursor:checked.cursor}}
        }
        if (!current()) return
        if (previous && packet.summary.project.path !== previous.project.path) throw Error('摘要来自其他项目')
        if (previous && packet.summary.epoch === previous.epoch && packet.summary.highWaterSeq < previous.highWaterSeq)
          throw Error('摘要游标倒退，已保留上次数据')
        if (packet.change.unchanged === true) {
          if (disconnected) onRecovered?.()
          disconnected = false
          return packet
        }
        disconnected = false
        summary = packet.summary
        updateShellChrome()
        onSummary(summary)
        return packet
      } catch (error) {
        if (generation !== scope || ticket !== request || !active) return
        if (!previous && unsupported(error)) legacy = true
        else { disconnected = true; onError(error) }
      }
    }).finally(() => {if (readFlight === op) readFlight = null})
    readFlight = op
    return op
  }

  function requireCurrent(current) {
    if (!current()) throw Error('工作台视图已切换')
  }

  // A view's own refresh must not advance the cursor shared by the other views.
  function scopedCall(current, entry) {
    let delivered
    return async (method,params) => {
      requireCurrent(current)
      let result
      if (method === 'snapshot.summary' && params?.recentEventLimit === 0 && params?.previewLimit === 32) {
        result = await call(method,{recentEventLimit:1,previewLimit:64})
      } else if (method === 'snapshot.summary' || method === 'snapshot.delta') {
        const packet = entry?.packet
        if (!packet) {
          const scope = ticket
          const local = await call(method,params)
          requireCurrent(current)
          const snapshot = local?.summary ?? local
          const project = snapshot.project ?? snapshot.meta?.project
          if (scope !== ticket || (project && project.path !== summary.project.path) ||
              snapshot.epoch !== summary.epoch || (local.mode === 'delta' && local.fromSeq !== params.cursor.seq))
            throw Error('局部刷新已失效')
          delivered = undefined
          return local
        }
        result = method === 'snapshot.summary' ? packet.summary :
          delivered === packet.previous && params.cursor.seq === delivered?.highWaterSeq
            ? packet.change : {mode:'full_rebuild',summary:packet.summary,nextCursor:packet.summary.cursor}
        delivered = packet.summary
      } else if (method === 'architecture.business') {
        const cacheKey = `${summary?.project?.path ?? ''}::${summary?.epoch ?? ''}`
        if (!params?.forceRefresh && businessCache?.key === cacheKey) {
          return businessCache.value
        }
        result = await call(method, params)
        requireCurrent(current)
        businessCache = { key: cacheKey, value: result }
        return result
      } else {
        result = await call(method,params)
        requireCurrent(current)
        if (method === 'watchdog.state' && !params?.taskId && result?.counts) {
          const wdBadge = byId('nav-watchdog-count')
          if (wdBadge) {
            const alerts = (result.counts.longSilence || 0) + (result.counts.quotaBlocked || 0)
            wdBadge.hidden = !alerts
            wdBadge.textContent = alerts > 99 ? '99+' : String(alerts)
          }
        }
      }
      requireCurrent(current)
      return result
    }
  }

  function action(current) {
    return async (method,params) => {
      requireCurrent(current)
      const scope = generation
      const result = await call(method,params)
      if (active && scope === generation) void refreshAfterWrite()
      return result
    }
  }

  async function openTask(id, trigger = document.activeElement) {
    if (!id || !active) return
    if (selected === 'workbench' && mount?.view?.selectTask) {
      mount.view.selectTask(id)
      return
    }
    const entry = mount
    const current = () => active && mount === entry
    if (!entry) return
    drawerFlight ??= (async () => {
      const {createTaskDetailDrawer} = await import('./views/task-detail-drawer.js')
      const statusMap = await import('./status-map.js')
      if (current()) drawer = createTaskDetailDrawer({container:stage,call:scopedCall(current),onAction:action(current),statusMap})
    })()
    await drawerFlight
    if (current()) await drawer.open(id,trigger)
  }

  async function openInboxDrawer() {
    if (!active || !summary) return
    if (!inboxDrawer || !inboxDrawerBody) return select('inbox', true)
    closeInboxDrawer()
    const scope = generation
    const entry = inboxMount = {}
    const current = () => active && scope === generation && inboxMount === entry
    if (!inboxDrawer.open) inboxDrawer.showModal()
    try {
      const create = await viewModules.inbox()
      if (!current()) return
      const view = entry.view = create({
        container: inboxDrawerBody,
        embedded: true,
        call: scopedCall(current),
        onAction: action(current),
        onSelectTask: id => {
          closeInboxDrawer()
          void select('workbench').then(() => mount?.view?.selectTask?.(id))
        },
      })
      await view.refresh(summary)
    } catch (error) {
      if (current()) { closeInboxDrawer(); onError(error) }
    }
  }

  function inboxKey(s) {
    const runs = new Set(s.pendingRequests.map(r => r.runId))
    const tasks = new Set(s.pendingRequests.map(r => r.taskId))
    const related = s.runs.filter(r => runs.has(r.id)).map(({updatedAt,usage,quota,...run}) => run)
    for (const run of related) tasks.add(run.taskId)
    return JSON.stringify([s.epoch,s.project.path,s.project.permissionMode,s.pendingRequests,
      related,s.tasks.filter(t => tasks.has(t.id)).map(({updatedAt,cost,...task}) => task)])
  }

  function inboxChanged({previous,summary:next,change}) {
    if (inboxKey(previous) !== inboxKey(next)) return true
    // The tail is a sliding window, not a deletion log. Only compare events
    // present in the new packet; losing an old origin is not a new decision.
    const before = new Map(previous.recentEvents.map(e => [e.seq,e]))
    const lifecycle = e => e?.data?.resolvedRequestId != null ||
      /^(?:run\.)?(?:approval|user_input)$|^(?:user\.answered|request\.(?:cancelled|expired|resolved))$/.test(e?.type)
    return [...next.recentEvents,...rows(change.newEvents)].some(event => {
      const old = before.get(event.seq)
      if (old === event || (!lifecycle(event) && !lifecycle(old))) return false
      if (JSON.stringify(old) === JSON.stringify(event)) return false
      return [event,old].some(e => e && next.pendingRequests.some(req =>
        e.runId === req.runId && (e.taskId == null || req.taskId == null || e.taskId === req.taskId) &&
        [e.data?.resolvedRequestId,e.data?.requestId,e.data?.id].some(id =>
          id != null && String(id) === String(req.requestId ?? req.id))))
    })
  }

  async function updateView(packet, forceBusiness, automatic, currentRequest) {
    const opened = inboxMount
    const changedInbox = !automatic || !packet.previous ||
      ((opened || selected === 'inbox') && inboxChanged(packet))
    const deliverInbox = async entry => {
      if (currentRequest() && mount === entry && opened && opened === inboxMount &&
          opened.view && inboxDrawer?.open && changedInbox) await opened.view.refresh(packet.summary)
    }
    if (!mount) {
      const key = selected
      const entry = mount = {packet}
      const current = () => active && mount === entry
      try {
        const create = await viewModules[key]()
        const statusMap = (key === 'workbench' || key === 'flow' || key === 'business')
          ? await import('./status-map.js') : undefined
        if (!current()) return
        entry.packet = { ...packet, summary }
        const options = {
          container: stage,
          call: scopedCall(current, entry),
          onAction: action(current),
          statusMap,
          embedded: true,
          initialMode: key === 'business' ? 'business' : 'tasks',
          onCreateTask: () => current() && onCreateTask?.(),
          onOpenInbox: () => current() && void openInboxDrawer(),
          onOpenFlow: () => current() && void select('flow'),
          onOpenMilestones: () => current() && void select('milestones'),
          onOpenHistory: runId => current() && onOpenHistory(runId),
          onJumpInbox: () => current() && void openInboxDrawer(),
          onOpenPanel: (kind, taskId) => current() && onOpenPanel?.(kind, taskId),
          onCopyText: text => { requireCurrent(current); return window.board.copyText(text) },
        }
        if (key !== 'flow' && key !== 'business' && key !== 'workbench') {
          options.onSelectTask = id => { if (current()) void openTask(id) }
        }
        const view = entry.view = create(options)
        await (view.ready ?? view.refresh(
          (key === 'inbox' || key === 'workbench') ? entry.packet.summary : undefined
        ))
        await deliverInbox(entry)
      } catch (error) {
        if (current()) { clearView(); onError(error) }
      } finally {
        entry.packet = null
      }
      return
    }
    const entry = mount
    if (!entry.view) return
    entry.packet = packet
    try {
      const painting = (selected !== 'inbox' || changedInbox) && entry.view.refresh(
        (selected === 'flow' || selected === 'business') ? { forceBusiness }
          : (selected === 'inbox' || selected === 'workbench') ? packet.summary
          : undefined
      )
      await Promise.all([painting,deliverInbox(entry)])
    } finally {
      if (entry.packet === packet) entry.packet = null
    }
  }

  // A new intent supersedes the old read, but waits for its transport to drain.
  // Only the last waiter may publish a packet or re-arm the one-shot timer.
  function refresh({forceBusiness = false, automatic = false} = {}) {
    if (!active || legacy || (automatic && !visible())) return
    cancelTimer()
    if (!automatic) failures = 0
    if (forceBusiness) businessCache = null
    const scope = generation, request = ++ticket
    const current = () => active && generation === scope && ticket === request
    const prior = syncFlight ?? readFlight
    const op = (async () => {
      await prior
      if (!current()) return
      const packet = await read(automatic)
      if (!current()) return
      if (legacy) { updateShellChrome(); return onLegacy() }
      const rebuilt = packet?.previous && packet.change.mode === 'full_rebuild'
      failures = !packet || rebuilt ? failures + 1 : 0
      if (packet && !(automatic && packet.change.unchanged && mount?.view)) {
        const restarted = packet.previous && packet.previous.epoch !== packet.summary.epoch
        const reopen = restarted && inboxDrawer?.open
        if (restarted) {
          businessCache = null
          closeInboxDrawer()
          clearView()
        }
        await updateView(packet,forceBusiness,automatic,current)
        if (current() && reopen) await openInboxDrawer()
      }
    })().catch(error => {
      if (current()) { failures++; onError(error) }
    }).finally(() => {
      if (syncFlight === op) syncFlight = null
      if (!current() || legacy) return
      if (failures >= 4) {
        disconnected = true
        onError(Error('连续同步失败或游标反复重建，已暂停自动刷新，请点击刷新重试'))
      }
      else schedule()
    })
    syncFlight = op
    return op
  }

  document.addEventListener('visibilitychange',() => {
    if (!active || legacy) return
    cancelTimer()
    if (document.hidden) { ticket++; return }
    failures = 0
    void refresh({automatic:Boolean(summary)})
  })

  async function refreshAfterWrite() {
    const scope = generation
    await readFlight
    if (active && scope === generation) await refresh()
  }

  async function select(key, focus = false) {
    if (!summary || !active || !viewModules[key]) return
    if (selected !== key) {
      clearView()
      selected = key
      updateShellChrome()
    }
    if (focus) navViews.find(item => item.dataset.view === key)?.focus()
    await refresh()
  }

  function toggleSidebar() {
    if (!shell) return
    const collapsed = shell.dataset.sidebar === 'collapsed'
    shell.dataset.sidebar = collapsed ? 'expanded' : 'collapsed'
    if (sidebarToggle) sidebarToggle.setAttribute('aria-expanded', String(collapsed))
  }

  function applyTheme(theme) {
    const root = document.documentElement
    root.setAttribute('data-no-transition', '')
    root.dataset.theme = theme
    requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-no-transition')))
    if (themeToggle && globalThis.AOBatonIcons?.icon) {
      themeToggle.replaceChildren(globalThis.AOBatonIcons.icon(theme === 'dark' ? 'sun' : 'moon'))
      themeToggle.title = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'
    }
    try { localStorage.setItem('ao-desktop-theme', theme) } catch {}
  }

  // Restore saved theme
  try {
    const saved = localStorage.getItem('ao-desktop-theme')
    if (saved === 'dark' || saved === 'light') applyTheme(saved)
  } catch {}

  navViews.forEach(item => {
    item.addEventListener('click', () => void select(item.dataset.view))
  })
  navActions.forEach(item => {
    item.addEventListener('click', () => onSidebarAction?.(item.dataset.action))
  })
  refreshBtn?.addEventListener('click', () => void refresh({forceBusiness:true}))
  sidebarToggle?.addEventListener('click', toggleSidebar)
  themeToggle?.addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')
  })
  topbarSupervisor?.addEventListener('click', () => onSidebarAction?.('supervisor-panel'))
  topbarOpenSupervisor?.addEventListener('click', () => {
    if (topbarOpenSupervisor.dataset.mode === 'open' && onOpenSupervisor) {
      onOpenSupervisor(summary?.project)
    } else {
      onSidebarAction?.('supervisor-panel')
    }
  })
  topbarSearch?.addEventListener('click', async () => {
    if (selected !== 'workbench') await select('workbench')
    mount?.view?.focusSearch?.()
  })
  inboxDrawerClose?.addEventListener('click', closeInboxDrawer)
  inboxDrawer?.addEventListener('close', () => {
    if (inboxDrawer.open) return // A queued close from the previous mount.
    if (inboxMount) {
      const prev = inboxMount
      inboxMount = null
      prev.view?.destroy?.()
      inboxDrawerBody?.replaceChildren()
    }
  })

  document.addEventListener('keydown', event => {
    if (!active || legacy) return
    const tag = event.target?.tagName
    const editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      void (async () => {
        if (selected !== 'workbench') await select('workbench')
        mount?.view?.focusSearch?.()
      })()
      return
    }
    if (event.key === '[' && !editing && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      toggleSidebar()
    }
  })

  return {
    get enabled() { return Boolean(summary) },
    get classic() { return legacy },
    get modern() { return Boolean(summary) && !legacy },
    start() { active = true; updateShellChrome(); return refresh() },
    reset() {
      active = false
      generation++
      ticket++
      cancelTimer()
      disconnected = false
      syncFlight = null
      closeInboxDrawer()
      clearView()
      businessCache = null
      summary = readFlight = undefined
      selected = 'workbench'
      legacy = false
      updateShellChrome()
    },
    refresh, refreshAfterWrite, openTask, select,
    openInbox() { return openInboxDrawer() },
  }
}
