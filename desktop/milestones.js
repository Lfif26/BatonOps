'use strict'

// 里程碑进度：开发计划中的版本状态 + 当前项目工单的实时状态。
// 普通浏览器脚本，不依赖打包器；所有可变文本都通过 textContent 写入。
;(function (scope) {
  const PLAN_PATH = 'docs/开发计划.md'
  const STATUSES = ['已验收', '进行中', '待验收', '待开始']
  const STATUS_CLASS = {'已验收': 'accepted', '进行中': 'active', '待验收': 'review', '待开始': 'pending'}
  const TASK_LABELS = {
    queued: '待派单', waiting: '等待依赖', running: '运行中', external: '原生会话跟进中',
    review: '待验收', done: '已完成', failed: '失败', blocked: '受阻', quota_blocked: '额度受限',
    cancelled: '已取消', starting: '启动中', succeeded: '成功', completed: '已完成',
    waiting_input: '等待回答', waiting_user: '等待用户', stopping: '正在停止', lost: '已失联',
    interrupted: '已中断', stopped: '已停止', paused: '已暂停', pending: '待处理',
    in_progress: '进行中', deleted: '已删除'
  }
  const EMPTY_TEXT = '暂无里程碑计划。在 ' + PLAN_PATH + ' 添加“## 里程碑进度”小节后显示。'
  const summaryState = new WeakMap()

  function text(value) {
    return value == null ? '' : String(value)
  }

  function record(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  function normaliseId(value) {
    const raw = text(value).replace(/`/g, '').replace(/\*\*|__/g, '').trim().toUpperCase()
    const match = /^M[-_\s]*(\d{1,4})$/.exec(raw)
    return match ? 'M' + match[1].padStart(2, '0') : raw
  }

  function normaliseStatus(value) {
    // 计划状态只认四种正式值；Markdown 单元格标记和空白可规范化，
    // 别名以及包含“已验收”的否定文本都不能增加已验收数。
    const raw = text(value)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/\\\|/g, '|')
      .replace(/\\([\\`*_{}\[\]()#+\-.!])/g, '$1')
      .replace(/\u00a0/g, ' ')
      .replace(/`+/g, '')
      .replace(/\*\*|__/g, '')
      .replace(/^[*_]+|[*_]+$/g, '')
      .replace(/\s+/g, '')
    if (STATUSES.includes(raw)) return raw
    return '待开始'
  }

  function taskStatusLabel(status) {
    const key = text(status)
    return Object.hasOwn(TASK_LABELS, key) ? TASK_LABELS[key] : key || '状态未知'
  }

  function normaliseTask(value, fallbackId) {
    if (typeof value === 'string' || typeof value === 'number') {
      const id = text(value).trim()
      return id ? {id, title: '', status: ''} : null
    }
    if (!record(value)) return null
    const id = text(value.id ?? value.taskId ?? fallbackId).trim()
    if (!id) return null
    return {
      id,
      title: text(value.title).trim(),
      status: text(value.status).trim(),
    }
  }

  function normaliseStage(value) {
    if (!record(value)) return null
    const id = normaliseId(value.id)
    if (!id) return null
    const taskIds = []
    const seen = new Set()
    const tasks = new Map()
    const addId = raw => {
      const value = record(raw) ? (raw.id ?? raw.taskId) : raw
      const taskId = text(value).trim()
      if (!taskId || seen.has(taskId)) return
      seen.add(taskId)
      taskIds.push(taskId)
    }
    const mergeTask = task => {
      const existing = tasks.get(task.id)
      tasks.set(task.id, {
        id: task.id,
        title: existing?.title || task.title,
        status: existing?.status || task.status,
      })
    }
    for (const raw of Array.isArray(value.taskIds) ? value.taskIds : []) {
      addId(raw)
      const task = normaliseTask(raw)
      if (task) mergeTask(task)
    }
    for (const raw of Array.isArray(value.tasks) ? value.tasks : []) {
      const task = normaliseTask(raw)
      if (!task) continue
      addId(task.id)
      mergeTask(task)
    }
    const ordered = taskIds.map(taskId => tasks.get(taskId) ?? {id: taskId, title: '', status: ''})
    return {
      id,
      title: text(value.title).trim() || id,
      displayId: text(value.displayId).trim() || id,
      versionGroup: text(value.versionGroup).trim(),
      planStatus: normaliseStatus(value.planStatus ?? value.status),
      status: normaliseStatus(value.status),
      evidence: text(value.evidence).trim(),
      ...(value.acceptance?.source==='evidence' ? {acceptance:value.acceptance} : {}),
      remaining: text(value.remaining).trim(),
      taskIds,
      tasks: ordered,
    }
  }

  function normaliseStages(value) {
    const result = []
    const seen = new Set()
    for (const raw of Array.isArray(value) ? value : []) {
      const stage = normaliseStage(raw)
      if (!stage || seen.has(stage.id)) continue
      seen.add(stage.id)
      result.push(stage)
    }
    return result
  }

  function countStages(stages) {
    const counts = {total: stages.length, accepted: 0, inProgress: 0, pendingAcceptance: 0, notStarted: 0, remaining: 0}
    for (const stage of stages) {
      if (stage.status === '已验收') counts.accepted += 1
      else if (stage.status === '进行中') counts.inProgress += 1
      else if (stage.status === '待验收') counts.pendingAcceptance += 1
      else counts.notStarted += 1
    }
    counts.remaining = counts.total - counts.accepted
    return counts
  }

  function enrichTask(ref, snapshotTasks) {
    const base = {id: ref.id, title: ref.title || ref.id, status: ref.status}
    if (!Array.isArray(snapshotTasks)) return {task: base, found: !!base.status}
    const live = snapshotTasks.find(task => task && text(task.id) === ref.id)
    if (!live) return {task: base, found: !!base.status}
    return {
      task: {
        id: ref.id,
        title: text(live.title).trim() || base.title,
        status: text(live.status).trim() || base.status,
      },
      found: true,
    }
  }

  function normaliseModel(value, snapshotTasks) {
    const source = record(value) ? value : {}
    const stages = normaliseStages(source.stages)
    return {
      path: text(source.path).trim() || PLAN_PATH,
      stages,
      groups: Array.isArray(source.groups) ? source.groups.filter(group => record(group) && Array.isArray(group.stageIds)) : [],
      currentId: text(source.currentId).trim() ? normaliseId(source.currentId) : null,
      counts: countStages(stages),
      updatedAt: text(source.updatedAt).trim(),
      snapshotTasks: Array.isArray(snapshotTasks) ? snapshotTasks : [],
    }
  }

  function signature(value) {
    const model = value && Array.isArray(value.stages) && value.counts ? value : normaliseModel(value)
    return JSON.stringify({
      path: model.path,
      currentId: model.currentId || '',
      updatedAt: model.updatedAt,
      groups: model.groups,
      stages: model.stages.map(stage => [
        stage.id, stage.versionGroup, stage.displayId, stage.planStatus, stage.title, stage.status, stage.evidence, stage.remaining, stage.acceptance,
        stage.taskIds, stage.tasks.map(task => [task.id, task.title, task.status]),
      ]),
    })
  }

  function formatTime(value) {
    if (!value) return '未记录'
    const date = new Date(value)
    if (Number.isNaN(date.valueOf())) return text(value)
    return date.toLocaleString('zh-CN', {hour12: false})
  }

  function ownerDocument(ctx) {
    try {
      if (ctx?.document && typeof ctx.document.createElement === 'function') return ctx.document
    } catch {}
    try {
      if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') return document
    } catch {}
    return null
  }

  function snapshotOf(ctx) {
    try {
      const value = typeof ctx?.snapshot === 'function' ? ctx.snapshot() : ctx?.snapshot
      return value && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }

  function make(doc, tag, value, className) {
    const node = doc.createElement(tag)
    if (value != null) node.textContent = text(value)
    if (className) node.className = className
    return node
  }

  function makeButton(doc, value, action, className) {
    const button = make(doc, 'button', value, className)
    button.type = 'button'
    if (typeof action === 'function') button.addEventListener('click', action)
    return button
  }

  function stageBadge(doc, status) {
    return make(doc, 'span', status, 'milestone-status ' + (STATUS_CLASS[status] || 'pending'))
  }

  function taskStatusBadge(doc, status) {
    return make(doc, 'span', taskStatusLabel(status), 'milestone-task-status ' + text(status))
  }

  function taskChip(doc, ref, snapshotTasks, onSelect) {
    const resolved = enrichTask(ref, snapshotTasks)
    const {task, found} = resolved
    const className = 'milestone-task' + (found ? '' : ' missing')
    let chip
    if (found && typeof onSelect === 'function') {
      chip = makeButton(doc, null, () => {
        try { onSelect(task.id) } catch {}
      }, className)
      chip.title = '打开工单 ' + task.id
      chip.setAttribute('aria-label', '打开工单 ' + task.id + (task.title ? ' · ' + task.title : ''))
    } else {
      chip = make(doc, 'span', null, className)
    }
    chip.dataset.taskId = task.id
    const head = make(doc, 'span', null, 'milestone-task-head')
    head.append(make(doc, 'code', task.id, 'milestone-task-id'))
    if (task.title && task.title !== task.id) head.append(make(doc, 'span', task.title, 'milestone-task-title'))
    chip.append(head)
    if (found) {
      chip.append(taskStatusBadge(doc, task.status))
    } else {
      chip.append(make(doc, 'span', '当前任务库未找到', 'milestone-task-missing'))
    }
    return chip
  }

  function stageTasks(doc, stage, snapshotTasks, onSelect) {
    const box = make(doc, 'div', null, 'milestone-segment')
    box.append(make(doc, 'span', '关联工单', 'milestone-label'))
    if (!stage.tasks.length) {
      box.append(make(doc, 'p', '暂无关联工单', 'milestone-text subtle'))
      return box
    }
    const list = make(doc, 'div', null, 'milestone-tasks')
    for (const task of stage.tasks) list.append(taskChip(doc, task, snapshotTasks, onSelect))
    box.append(list)
    return box
  }

  function caption(stage) {
    return stage.displayId !== stage.id ? stage.displayId + '（' + stage.id + '）' : stage.id
  }

  function stageCard(doc, stage, model, snapshotTasks, onSelect) {
    const item = make(doc, 'li', null, 'milestone-stage')
    item.dataset.id = stage.id
    item.dataset.status = stage.status
    if (model.currentId === stage.id) item.dataset.current = 'true'

    const head = make(doc, 'div', null, 'milestone-stage-head')
    const titleBox = make(doc, 'div', null, 'milestone-stage-title')
    const titleLine = make(doc, 'div', null, 'milestone-title-line')
    titleLine.append(make(doc, 'span', caption(stage), 'milestone-id'), make(doc, 'strong', stage.title, 'milestone-title'))
    titleBox.append(titleLine)
    if (model.currentId === stage.id) {
      titleBox.append(make(doc, 'span', '当前优先', 'milestone-current-tag'))
    }
    head.append(titleBox, stageBadge(doc, stage.status))
    item.append(head, make(doc, 'p', '计划状态 · ' + stage.planStatus, 'milestone-stage-status-note'))

    const evidence = make(doc, 'div', null, 'milestone-segment')
    evidence.append(make(doc, 'span', '验收证据', 'milestone-label'),
      make(doc, 'p', stage.evidence || '未记录', 'milestone-text'))
    if (stage.acceptance) {
      const messages = {verified:'已核对关联工单与目标分支提交', 'tasks-not-done':'关联工单尚待验收',
        'commits-unreachable':'目标分支尚未包含登记的提交', 'target-unavailable':'目标分支暂不可用',
        'git-unavailable':'暂无法核对 Git 提交', 'invalid-record':'验收记录格式有误'}
      const commits = (stage.acceptance.commits || []).map(id=>String(id).slice(0,8))
      evidence.append(make(doc,'p',[messages[stage.acceptance.result]||'验收记录待核对',...commits].join(' · '),'subtle'))
    }
    item.append(evidence)

    const remaining = make(doc, 'div', null, 'milestone-segment')
    remaining.append(make(doc, 'span', '下一步', 'milestone-label'),
      make(doc, 'p', stage.remaining || (stage.status === '已验收' ? '无剩余事项' : '未填写'),
        'milestone-text'))
    item.append(remaining)
    item.append(stageTasks(doc, stage, snapshotTasks, onSelect))
    return item
  }

  function stageList(doc, model, onSelect, collapsed = new Map()) {
    const cards = stages => {
      const list = make(doc, 'ol', null, 'milestone-stages')
      for (const stage of stages) list.append(stageCard(doc, stage, model, model.snapshotTasks, onSelect))
      return list
    }
    if (!model.groups.length) return cards(model.stages)
    const versions = make(doc, 'div', null, 'milestone-versions')
    const remaining = new Map(model.stages.map(stage => [stage.id, stage]))
    for (const group of model.groups) {
      const members = []
      for (const id of group.stageIds) {
        if (remaining.has(id)) members.push(remaining.get(id))
        remaining.delete(id)
      }
      if (!members.length) continue
      const section = make(doc, 'section', null, 'milestone-version')
      const toggle = makeButton(doc, null, () => {
        collapsed.set(group.id, !closed)
        update()
      }, 'milestone-version-toggle')
      toggle.dataset.version = group.id
      toggle.title = text(group.label || group.id) + ' · ' + members.map(stage => stage.id).join('、')
      const content = make(doc, 'div')
      let closed
      function update() {
        closed = collapsed.get(group.id) ?? group.defaultCollapsed === true
        toggle.setAttribute('aria-expanded', String(!closed))
        const range = members[0].displayId + (members.length > 1 ? '–' + members.at(-1).displayId : '')
        toggle.textContent = (closed ? '▸ ' : '▾ ') + group.id + ' · ' + range +
          ' · 计划已验收 ' + (group.counts?.accepted ?? '未知') + '/' + members.length +
          ' · 证据已核验 ' + (group.verifiedCount ?? '未知') + '/' + members.length
        content.replaceChildren(...(closed ? [] : [cards(members)]))
      }
      update()
      section.append(toggle, content)
      versions.append(section)
    }
    if (remaining.size) versions.append(cards(remaining.values()))
    return versions
  }

  function progress(model) {
    const accepted = model.stages.filter(stage => stage.planStatus === '已验收').length
    const verified = model.stages.filter(stage => stage.acceptance?.result === 'verified').length
    return '计划已验收 ' + accepted + '/' + model.stages.length + ' · 证据已核验 ' + verified + '/' + model.stages.length
  }

  function currentText(model) {
    if (!model.currentId) return '当前优先未指定'
    const stage = model.stages.find(item => item.id === model.currentId)
    const label = stage?.versionGroup ? stage.versionGroup + ' · ' + caption(stage) : model.currentId
    return '当前优先 ' + label + (stage ? ' · ' + stage.title : ' · 计划中未找到')
  }

  function summaryView(doc, model, onOpen) {
    const view = make(doc, 'section', null, 'milestones-summary')
    view.setAttribute('role', 'region')
    view.setAttribute('aria-label', '里程碑进度')

    const head = make(doc, 'div', null, 'milestones-summary-head')
    const titleBox = make(doc, 'div', null, 'milestones-summary-title')
    titleBox.append(make(doc, 'span', '里程碑进度', 'milestones-kicker'))
    const stats = make(doc, 'p', null, 'milestones-figures')
    stats.append(make(doc, 'span', '已验收 ', 'milestones-label'),
      make(doc, 'strong', model.counts.accepted + '/' + model.counts.total, 'milestones-accepted'),
      make(doc, 'span', ' · 剩余 ' + model.counts.remaining, 'milestones-remaining'))
    if (model.groups.length) stats.textContent = progress(model)
    titleBox.append(stats)
    head.append(titleBox)
    if (typeof onOpen === 'function') {
      head.append(makeButton(doc, '查看里程碑', () => {
        try { onOpen() } catch {}
      }, 'milestones-open'))
    }
    view.append(head)

    const current = make(doc, 'p', currentText(model), 'milestones-current')
    if (model.currentId && !model.stages.some(stage => stage.id === model.currentId)) {
      current.className += ' missing'
    }
    view.append(current)

    if (!model.stages.length) {
      view.append(make(doc, 'p', EMPTY_TEXT, 'milestones-empty'))
      return view
    }

    const details = make(doc, 'details', null, 'milestones-expand')
    details.append(make(doc, 'summary', '展开证据与下一步'))
    const onSelect = typeof onOpen === 'function' ? id => onOpen(id) : null
    details.append(stageList(doc, model, onSelect))
    details.append(make(doc, 'p', '计划状态来自 ' + model.path + '；关联工单状态来自当前项目任务。',
      'milestones-footnote'))
    view.append(details)
    return view
  }

  function emptyPanel(doc, model) {
    const box = make(doc, 'div', null, 'milestones-empty milestones-empty-large')
    box.append(make(doc, 'strong', '暂无里程碑计划'),
      make(doc, 'p', '在 ' + model.path + ' 添加“## 里程碑进度”小节和六列表格后，这里会显示已验收数、当前优先项与剩余事项。'))
    return box
  }

  function panelView(doc, ctx, model, collapsed) {
    const view = make(doc, 'div', null, 'milestones-panel-body')
    const head = make(doc, 'header', null, 'milestones-panel-head')
    const titleBox = make(doc, 'div', null, 'milestones-panel-title')
    const heading = make(doc, 'h2', null, 'milestones-heading')
    heading.append(make(doc, 'span', '里程碑进度'),
      make(doc, 'span', '已验收 ', 'milestones-label'),
      make(doc, 'span', model.counts.accepted + '/' + model.counts.total, 'milestones-count'))
    if (model.groups.length) heading.textContent = '里程碑进度 · ' + progress(model)
    titleBox.append(heading,
      make(doc, 'p', model.path + (model.updatedAt ? ' · 更新 ' + formatTime(model.updatedAt) : ''),
        'milestones-subtitle'))
    head.append(titleBox)
    view.append(head)

    const current = make(doc, 'p', currentText(model), 'milestones-current')
    if (!model.currentId || !model.stages.some(stage => stage.id === model.currentId)) current.className += ' missing'
    view.append(current)

    if (!model.stages.length) {
      view.append(emptyPanel(doc, model))
    } else {
      const onSelect = typeof ctx.selectTask === 'function' ? id => ctx.selectTask(id) : null
      view.append(stageList(doc, model, onSelect, collapsed))
    }
    view.append(make(doc, 'p', '里程碑状态来自开发计划；工单状态来自当前项目任务，两者分开显示。',
      'milestones-footnote'))
    return view
  }

  // onOpen() 打开里程碑总览；展开后点击工单时调用 onOpen(taskId)。
  // 总控可传 (id) => id ? ctx.selectTask(id) : boardMilestones.openMilestones(ctx)。
  function renderSummary(container, model, onOpen) {
    if (!container || typeof container.replaceChildren !== 'function') return null
    const doc = container.ownerDocument || ownerDocument()
    if (!doc) return null
    const normalised = normaliseModel(model)
    const openable = typeof onOpen === 'function'
    const key = signature(normalised) + (openable ? '|open' : '|closed')
    const previous = summaryState.get(container)
    if (previous && previous.key === key &&
      typeof container.querySelector === 'function' && container.querySelector('.milestones-summary')) {
      // 轮询刷新时只更新回调，不重建 DOM，避免展开状态和键盘焦点丢失。
      previous.onOpen = onOpen
      return previous.view
    }
    const state = {key, onOpen, view: null}
    const invoke = id => {
      if (typeof state.onOpen !== 'function') return
      try { state.onOpen(id) } catch {}
    }
    const view = summaryView(doc, normalised, openable ? invoke : null)
    state.view = view
    container.replaceChildren(view)
    summaryState.set(container, state)
    return view
  }

  function mountPanel(ctx, doc, root) {
    if (typeof ctx.openDialog === 'function') {
      try {
        ctx.openDialog('里程碑进度', [root])
        return {dialog: null, close: null}
      } catch {}
    }
    if (!doc.body) return undefined
    const dialog = make(doc, 'dialog', null, 'milestones-dialog')
    dialog.setAttribute('aria-label', '里程碑进度')
    const head = make(doc, 'header', null, 'milestones-dialog-head')
    const close = makeButton(doc, '关闭', null, 'milestones-dialog-close')
    head.append(make(doc, 'h2', '里程碑进度'), close)
    dialog.append(head, root)
    doc.body.appendChild(dialog)
    if (typeof dialog.showModal === 'function') {
      try { dialog.showModal() } catch {}
    } else {
      dialog.setAttribute('open', '')
    }
    return {dialog, close}
  }

  function createPanel(ctx, doc) {
    const root = make(doc, 'div', null, 'milestones-panel')
    root.setAttribute('data-board-milestones', 'true')
    const mounted = mountPanel(ctx, doc, root)
    if (mounted === undefined) return null

    let destroyed = false
    let model = normaliseModel()
    let controller
    const collapsed = new Map()
    let project

    function render() {
      if (destroyed) return null
      const snapshot = snapshotOf(ctx)
      model = normaliseModel(snapshot?.milestones, snapshot?.tasks)
      if (project !== snapshot?.project?.path) collapsed.clear()
      project = snapshot?.project?.path
      const view = panelView(doc, ctx, model, collapsed)
      root.replaceChildren(view)
      return view
    }

    function destroy() {
      if (destroyed) return
      destroyed = true
      if (root.parentNode) root.parentNode.removeChild(root)
      if (mounted.dialog) {
        try { if (mounted.dialog.open) mounted.dialog.close() } catch {}
        if (mounted.dialog.parentNode) mounted.dialog.parentNode.removeChild(mounted.dialog)
      }
      if (scope.__boardMilestonesCurrent === controller) scope.__boardMilestonesCurrent = null
    }

    if (mounted.close) mounted.close.addEventListener('click', () => { controller.destroy() })

    controller = {
      root,
      element: root,
      node: root,
      container: root,
      doc,
      reload: render,
      refresh: render,
      destroy,
      get model() { return model },
    }
    render()
    return controller
  }

  function openMilestones(ctx) {
    const settings = record(ctx) ? ctx : {}
    const doc = ownerDocument(settings)
    if (!doc) return null
    if (scope.__boardMilestonesCurrent) {
      try { scope.__boardMilestonesCurrent.destroy() } catch {}
    }
    const controller = createPanel(settings, doc)
    if (!controller) return null
    scope.__boardMilestonesCurrent = controller
    return controller
  }

  scope.boardMilestones = {
    renderSummary,
    openMilestones,
    normaliseModel,
    normaliseStage,
    normaliseStatus,
    normaliseId,
    countStages,
    signature,
    formatTime,
    taskStatusLabel,
    statuses: STATUSES.slice(),
    emptyText: EMPTY_TEXT,
  }
})(typeof window === 'undefined' ? globalThis : window)
