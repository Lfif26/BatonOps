'use strict'

// 项目架构视图：核心服务 → 适配器 → 活动 Worker，可选模块单独成组。
// 这里只读取看板快照，不推断“运行成功”；尚未接入执行的模块保持真实配置状态。
;(function (root) {
  const TRIGGER_MODES = ['manual', 'milestone', 'auto', 'custom']
  const TRIGGER_LABELS = {
    manual: '手动',
    milestone: '里程碑（验收 / 阶段结束）',
    auto: '自动',
    custom: '自定义事件'
  }
  const CUSTOM_TRIGGER_EVENTS = [
    {id: 'task.review', title: '执行进入待验收'},
    {id: 'task.accepted', title: '任务验收并合并'},
    {id: 'run.failed', title: '执行失败'},
    {id: 'run.cancelled', title: '执行取消'},
    {id: 'quota.blocked', title: '额度阻塞'},
    {id: 'integration.blocked', title: '集成受阻'}
  ]
  const CORE_FALLBACK = [
    {id: 'core.store', title: '任务与事件存储', description: '项目级保存任务、执行、事件与审批记录。'},
    {id: 'core.schedule', title: '调度状态管理', description: '维护派发、暂停、收尾和并发名额。'},
    {id: 'core.dispatcher', title: '基础 Dispatcher', description: '按依赖与并发启动、停止受控 Worker。'},
    {id: 'core.adapter', title: '统一 Adapter 接口', description: '连接 Harness 适配器、原生会话和项目工作树。'}
  ]
  const RUN_LABELS = {
    queued: '待派单', waiting: '等待依赖', running: '运行中', review: '待验收', done: '已完成',
    failed: '失败', blocked: '受阻', quota_blocked: '额度受限', cancelled: '已取消', starting: '启动中',
    succeeded: '执行成功', completed: '已完成', waiting_input: '等待回答', waiting_user: '等待用户',
    stopping: '正在停止', lost: '已失联', interrupted: '已中断', stopped: '已停止', paused: '已暂停',
    pending: '待处理', in_progress: '进行中', idle: '空闲'
  }
  const ACTIVE_RUNS = new Set(['starting', 'running', 'waiting_user', 'waiting_input', 'stopping'])
  const ACTUAL_MODULE_STATES = new Set(['starting', 'running', 'waiting_user', 'waiting_input',
    'stopping', 'failed', 'quota_blocked', 'done', 'succeeded', 'completed', 'idle'])

  const asArray = value => Array.isArray(value) ? value : []
  const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  const sameId = (left, right) => left != null && right != null && String(left) === String(right)

  function formatClock(value) {
    if (value == null || value === '') return ''
    const date = new Date(value)
    return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString('zh-CN', {hour12: false})
  }

  function profileText(profile) {
    if (!isObject(profile)) return ''
    return [profile.name || profile.id, profile.adapter, profile.model, profile.effort,
    profile.permissionMode === 'read-only' ? '只读' : profile.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ')
  }

  function amountText(value) {
    if (isObject(value)) {
      if (Number.isFinite(value.amount) && value.currency) return value.amount + ' ' + value.currency
      if (Number.isFinite(value.balance) && value.currency) return value.balance + ' ' + value.currency
      return ''
    }
    return Number.isFinite(value) ? String(value) : ''
  }

  function triggerMode(trigger) {
    if (isObject(trigger) && TRIGGER_MODES.includes(trigger.mode)) return trigger.mode
    if (typeof trigger === 'string' && TRIGGER_MODES.includes(trigger)) return trigger
    return 'manual'
  }

  function customEvents(trigger) {
    if (!isObject(trigger) || !Array.isArray(trigger.events)) return []
    return trigger.events.filter(event => typeof event === 'string')
  }

  function customEventTitle(id) {
    return CUSTOM_TRIGGER_EVENTS.find(event => event.id === id)?.title || id
  }

  function formatTrigger(trigger) {
    const mode = triggerMode(trigger)
    if (mode !== 'custom') return TRIGGER_LABELS[mode]
    const events = customEvents(trigger)
    return events.length ? '自定义 · ' + events.map(customEventTitle).join('、') : '自定义 · 尚未选择事件'
  }

  function moduleState(module) {
    if (module?.enabled === false) return {state: 'disabled', status: '已关闭', tone: 'disabled'}
    const runtime = isObject(module?.runtime) ? module.runtime : null
    const actual = runtime?.status ?? runtime?.state
    if (runtime && typeof actual === 'string' && ACTUAL_MODULE_STATES.has(actual)) {
      return {state: actual, status: RUN_LABELS[actual] || actual, tone: 'actual'}
    }
    return {state: 'unwired', status: '已启用 · 按触发运行', tone: 'unwired'}
  }

  function adapterState(adapter) {
    if (asArray(adapter?.workers).length) return {state: 'running', status: '运行中', tone: 'running'}
    if (adapter?.enabled === false) return {state: 'disabled', status: '已关闭', tone: 'disabled'}
    if (adapter?.enabled === null || adapter?.enabled === undefined) {
      return {state: 'fault', status: '未发现适配器', tone: 'fault'}
    }
    if (adapter.available === false) {
      const message = String(adapter.message || '')
      if (!message || message.includes('待检测')) return {state: 'idle', status: '待检测', tone: 'idle'}
      return {state: 'fault', status: '故障', tone: 'fault'}
    }
    return {state: 'idle', status: '空闲', tone: 'idle'}
  }

  function buildQuota(snapshot, profiles) {
    const quota = isObject(snapshot?.quota) ? snapshot.quota : {}
    const usage = isObject(snapshot?.usage) ? snapshot.usage : {}
    const profileById = new Map(profiles.map(profile => [String(profile.id), profile]))
    const ids = [...new Set([...Object.keys(quota), ...Object.keys(usage)])]
    const entries = []
    for (const id of ids) {
      const q = isObject(quota[id]) ? quota[id] : {}
      const u = isObject(usage[id]) ? usage[id] : {}
      const cost = isObject(u.cost) ? u.cost : {}
      const entry = {
        id,
        name: profileById.get(id)?.name || id,
        balance: q.balance,
        currency: q.currency || cost.currency || u.currency || (isObject(q.balance) ? q.balance.currency : ''),
        usedPercent: q.usedPercent,
        remaining: q.remaining,
        unit: q.unit,
        amount: Number.isFinite(u.amount) ? u.amount : (Number.isFinite(u.cost) ? u.cost : cost.amount),
        totalTokens: u.totalTokens,
        source: q.source || u.source || cost.source || '',
        message: q.message || u.message || '',
        at: q.at || q.fetchedAt || u.at || '',
        status: q.status || ''
      }
      if (entry.balance != null || entry.amount != null || entry.usedPercent != null ||
        entry.remaining != null || entry.message || entry.source) entries.push(entry)
    }
    return {entries, bridge: isObject(snapshot?.bridge) ? snapshot.bridge : null}
  }

  function buildArchitecture(snapshot) {
    const source = isObject(snapshot) ? snapshot : {}
    const project = isObject(source.project) ? source.project : {}
    const profiles = asArray(source.profiles).filter(isObject)
    const tasks = asArray(source.tasks).filter(isObject)
    const runs = asArray(source.runs).filter(isObject)
    const plugins = asArray(source.plugins).filter(isObject)
    const sourceModules = asArray(source.modules).filter(isObject)
    const profileById = new Map(profiles.map(profile => [String(profile.id), profile]))
    const taskById = new Map(tasks.filter(task => task.id != null).map(task => [String(task.id), task]))
    const isCore = module => module?.kind === 'core' || module?.core === true || String(module?.id || '').startsWith('core.')
    const coreSource = sourceModules.filter(isCore)
    const core = (coreSource.length ? coreSource : CORE_FALLBACK).map(module => ({
      id: String(module.id),
      title: String(module.title || module.id),
      description: String(module.description || ''),
      enabled: true,
      editable: false,
      status: '固定服务 · 不可关闭',
      state: 'fixed',
      tone: 'core'
    }))
    const modules = sourceModules.filter(module => !isCore(module)).map(module => {
      const status = moduleState(module)
      const profile = profileById.get(String(module.profileId || ''))
      return {
        id: String(module.id),
        title: String(module.title || module.id),
        enabled: module.enabled !== false,
        profileId: typeof module.profileId === 'string' ? module.profileId : '',
        profileName: profileText(profile),
        prompt: typeof module.prompt === 'string' ? module.prompt : '',
        trigger: module.trigger,
        revision: Number.isSafeInteger(module.revision) ? module.revision : 1,
        kind: 'optional',
        editable: true,
        ...status
      }
    })

    const workers = runs.filter(run => run.live === true || ACTIVE_RUNS.has(String(run.status || ''))).map(run => {
      const profile = isObject(run.profile) ? run.profile
        : profileById.get(String(run.profile || run.profileId || '')) || {}
      const task = taskById.get(String(run.taskId || ''))
      const status = String(run.status || '')
      return {
        id: String(run.id),
        title: task?.title ? String(task.title) : '执行 ' + String(run.id),
        taskId: run.taskId == null ? '' : String(run.taskId),
        runId: String(run.id),
        profileId: String(profile.id || run.profileId || ''),
        profileName: profileText(profile),
        adapter: String(profile.adapter || run.adapter || ''),
        status: RUN_LABELS[status] || status || '未知',
        rawStatus: status,
        state: status || 'running',
        tone: status === 'failed' || status === 'quota_blocked' ? 'fault' : 'running',
        cwd: run.cwd || '',
        workdir: run.workdir || run.cwd || '',
        sessionId: run.sessionId || '',
        startedAt: run.startedAt || ''
      }
    })

    const adaptersById = new Map()
    const addAdapter = (id, patch) => {
      if (!id) return
      const key = String(id)
      const existing = adaptersById.get(key) || {id: key, title: key, enabled: null, available: null,
        message: '', capabilities: null, workers: []}
      adaptersById.set(key, {...existing, ...patch})
    }
    for (const plugin of plugins) addAdapter(plugin.id, {
      title: String(plugin.title || plugin.id),
      enabled: typeof plugin.enabled === 'boolean' ? plugin.enabled : true,
      available: typeof plugin.available === 'boolean' ? plugin.available : null,
      message: plugin.message == null ? '' : String(plugin.message),
      capabilities: plugin.capabilities ?? null
    })
    for (const profile of profiles) if (profile.adapter) addAdapter(profile.adapter, {title: adaptersById.get(String(profile.adapter))?.title || String(profile.adapter)})
    for (const worker of workers) if (worker.adapter) addAdapter(worker.adapter, {
      title: adaptersById.get(worker.adapter)?.title || worker.adapter,
      message: adaptersById.get(worker.adapter)?.message || '运行记录引用的适配器未出现在插件清单中。'
    })
    const adapters = [...adaptersById.values()].map(adapter => {
      const assigned = workers.filter(worker => worker.adapter === adapter.id)
      const status = adapterState({...adapter, workers: assigned})
      return {...adapter, workers: assigned.map(worker => worker.id), ...status}
    })

    const gateway = core.find(service => service.id === 'core.adapter')?.id || core[0]?.id || 'core.adapter'
    const edges = []
    for (const adapter of adapters) edges.push({from: gateway, to: adapter.id, kind: 'adapter', fromKind: 'core', toKind: 'adapter'})
    for (const worker of workers) if (adapters.some(adapter => adapter.id === worker.adapter)) {
      edges.push({from: worker.adapter, to: worker.id, kind: 'worker', fromKind: 'adapter', toKind: 'worker'})
    }

    const warnings = []
    for (const adapter of adapters) if (adapter.state === 'fault') {
      warnings.push({kind: 'warning', text: adapter.title + '：' + (adapter.message || '适配器不可用')})
    }
    const notes = []
    if (!sourceModules.length) notes.push({kind: 'note', text: '当前快照未提供模块注册信息；这里只显示固定核心与已发现适配器。'})
    if (modules.some(module => module.enabled)) notes.push({kind: 'note', text: '可选模块当前只有配置，尚未接入执行；状态保持「未接入执行」。'})
    notes.push({kind: 'note', text: workers.length
      ? '本图只表示服务与角色结构；任务执行顺序与依赖请查看任务依赖图。'
      : '当前没有活动 Worker；任务执行顺序与依赖请查看任务依赖图。'})

    const quota = buildQuota(source, profiles)
    return {
      project,
      profiles,
      core,
      adapters,
      workers,
      modules,
      edges,
      quota,
      warnings,
      notes,
      hasModuleRegistry: sourceModules.length > 0,
      stats: {
        core: core.length,
        adapters: adapters.length,
        workers: workers.length,
        modules: modules.length,
        enabledModules: modules.filter(module => module.enabled).length,
        disabledModules: modules.filter(module => !module.enabled).length,
        faults: adapters.filter(adapter => adapter.state === 'fault').length,
        quotaSources: quota.entries.length + (quota.bridge ? 1 : 0)
      }
    }
  }

  function draftFromModule(module) {
    return {
      id: module.id,
      enabled: module.enabled !== false,
      profileId: module.profileId || '',
      prompt: module.prompt || '',
      trigger: isObject(module.trigger)
        ? {mode: 'custom', events: [...customEvents(module.trigger)]}
        : triggerMode(module.trigger)
    }
  }

  function draftTrigger(value) {
    const mode = triggerMode(value)
    return mode === 'custom' ? {mode: 'custom', events: [...customEvents(value)]} : mode
  }

  async function saveModuleSettings(ctx, module, values) {
    if (!ctx || typeof ctx.call !== 'function') throw new Error('缺少核心调用入口')
    if (!isObject(module)) throw new Error('模块信息无效')
    const draft = isObject(values) ? values : {}
    const params = {
      id: module.id,
      expectedRevision: module.revision,
      enabled: draft.enabled !== false,
      profileId: typeof draft.profileId === 'string' ? draft.profileId : '',
      prompt: typeof draft.prompt === 'string' ? draft.prompt : '',
      trigger: draftTrigger(draft.trigger)
    }
    const saved = await ctx.call('module.save', params)
    let snapshot = null
    let refreshError = null
    try {
      const latest = await ctx.call('snapshot')
      if (isObject(latest) && Array.isArray(latest.modules)) snapshot = latest
    } catch {}
    if (typeof ctx.refresh === 'function') {
      try {
        const refreshed = await ctx.refresh()
        if (isObject(refreshed) && Array.isArray(refreshed.modules)) snapshot = refreshed
      } catch (error) {
        refreshError = error
      }
    }
    return {saved, snapshot, params, refreshError}
  }

  function withSavedModule(snapshot, saved) {
    if (!isObject(snapshot) || !isObject(saved)) return snapshot
    const modules = asArray(snapshot.modules)
    if (!modules.some(module => sameId(module.id, saved.id))) return {...snapshot, modules: [...modules, saved]}
    return {...snapshot, modules: modules.map(module => sameId(module.id, saved.id) ? {...module, ...saved} : module)}
  }

  function make(doc, tag, text, className) {
    const node = doc.createElement(tag)
    if (text != null) node.textContent = text
    if (className) node.className = className
    return node
  }

  function makeButton(doc, text, className) {
    const node = make(doc, 'button', text, className)
    node.type = 'button'
    return node
  }

  function factList(doc, entries) {
    const list = make(doc, 'dl', null, 'arch-facts')
    for (const [name, value] of entries) {
      if (value == null || value === '') continue
      list.append(make(doc, 'dt', name), make(doc, 'dd', String(value)))
    }
    return list
  }

  function capabilityText(capabilities) {
    if (Array.isArray(capabilities)) return capabilities.map(item =>
      typeof item === 'string' ? item : JSON.stringify(item)).join('、')
    if (isObject(capabilities)) return Object.entries(capabilities).map(([key, value]) =>
      key + ' · ' + (typeof value === 'boolean' ? (value ? '支持' : '不支持') : String(value))).join('；')
    return ''
  }

  function renderNode(doc, item, kind, options) {
    const button = makeButton(doc, null, 'arch-node')
    button.dataset.nodeId = item.id
    button.dataset.kind = kind
    button.dataset.state = item.state || 'idle'
    button.setAttribute('aria-pressed', String(sameId(options.selectedId, item.id)))
    const label = (item.title || item.id) + '（' + (item.status || '') + '）· 按 Enter 查看详情'
    button.setAttribute('aria-label', label)
    button.title = label

    const head = make(doc, 'span', null, 'arch-node-head')
    head.append(make(doc, 'span', item.title || item.id, 'arch-node-title'),
      make(doc, 'span', item.status || '未知', 'arch-badge ' + (item.tone || item.state || 'idle')))
    button.append(head)

    const meta = make(doc, 'span', null, 'arch-node-meta')
    let detail = ''
    if (kind === 'core') detail = item.description || '固定核心服务'
    else if (kind === 'adapter') detail = item.message || 'Harness 适配器'
    else if (kind === 'worker') detail = [item.profileName, item.taskId].filter(Boolean).join(' · ')
    else detail = [item.profileName, formatTrigger(item.trigger)].filter(Boolean).join(' · ')
    if (detail) meta.append(make(doc, 'span', detail))
    if (kind === 'optional') meta.append(make(doc, 'span', '修订 ' + item.revision, 'arch-rev'))
    button.append(meta)
    button.addEventListener('click', () => options.onSelect?.(item.id, kind))
    return button
  }

  function renderColumn(doc, title, note, kind, items, empty, options) {
    const section = make(doc, 'section', null, 'arch-column')
    section.dataset.column = kind
    const head = make(doc, 'header', null, 'arch-column-head')
    head.append(make(doc, 'h3', title), make(doc, 'span', note, 'arch-column-note'))
    section.append(head)
    const list = make(doc, 'ul', null, 'arch-nodes')
    if (!items.length) list.append(make(doc, 'li', empty, 'arch-empty'))
    else for (const item of items) {
      const itemNode = make(doc, 'li', null, 'arch-node-item')
      itemNode.append(renderNode(doc, item, kind, options))
      list.append(itemNode)
    }
    section.append(list)
    return section
  }

  function renderStats(doc, model) {
    const list = make(doc, 'ul', null, 'arch-stats')
    list.setAttribute('aria-label', '架构概览')
    const stats = [
      ['core', '核心服务', String(model.stats.core)],
      ['adapters', '适配器', String(model.stats.adapters)],
      ['workers', '活动 Worker', String(model.stats.workers)],
      ['modules', '可选模块', model.stats.enabledModules + ' / ' + model.stats.modules],
      ['quota', '额度来源', String(model.stats.quotaSources)]
    ]
    for (const [key, label, value] of stats) {
      const item = make(doc, 'li', null, 'arch-stat')
      item.dataset.stat = key
      item.append(make(doc, 'span', label), make(doc, 'strong', value))
      list.append(item)
    }
    return list
  }

  function renderProject(doc, model) {
    const bar = make(doc, 'div', null, 'arch-project')
    const identity = make(doc, 'div', null, 'arch-project-title')
    identity.append(make(doc, 'strong', model.project.name || '当前项目'),
      make(doc, 'span', model.project.path || '', 'mono subtle'))
    const meta = make(doc, 'div', null, 'arch-project-meta')
    meta.append(make(doc, 'span', model.project.draining ? '正在收尾' : '可调度',
      'arch-chip ' + (model.project.draining ? 'warn' : 'ok')))
    if (model.project.defaultProfileId) meta.append(make(doc, 'span', '默认配置 · ' + model.project.defaultProfileId))
    if (model.project.permissionMode) meta.append(make(doc, 'span', '权限 · ' + model.project.permissionMode))
    if (model.project.concurrency != null) meta.append(make(doc, 'span', '并发 · ' + model.project.concurrency))
    bar.append(identity, meta)
    return bar
  }

  function renderQuota(doc, quota) {
    const section = make(doc, 'section', null, 'arch-quota')
    section.append(make(doc, 'h3', '已知额度与来源'))
    let shown = false
    if (quota.bridge) {
      const article = make(doc, 'article', null, 'arch-quota-item')
      article.append(make(doc, 'h4', '费用桥'))
      const cost = quota.bridge.cost, balance = quota.bridge.balance
      article.append(factList(doc, [
        ['状态', quota.bridge.health === 'ok' ? '正常' : (quota.bridge.health || '未知')],
        ['会话费用', amountText(cost)],
        ['账户余额', amountText(balance)],
        ['计费会话', isObject(cost) ? cost.sessionId : ''],
        ['来源', isObject(cost) ? cost.source : (isObject(balance) ? balance.source : '')],
        ['采集时间', formatClock(quota.bridge.observedAt)]
      ]))
      section.append(article)
      shown = true
    }
    for (const entry of quota.entries) {
      const article = make(doc, 'article', null, 'arch-quota-item')
      article.append(make(doc, 'h4', entry.name))
      article.append(factList(doc, [
        ['余额', isObject(entry.balance) ? amountText(entry.balance)
          : entry.balance != null ? [entry.balance, entry.currency].filter(value => value != null && value !== '').join(' ') : ''],
        ['费用', amountText({amount: entry.amount, currency: entry.currency})],
        ['窗口已用', entry.usedPercent != null ? entry.usedPercent + '%' : ''],
        ['剩余额度', entry.remaining != null ? [entry.remaining, entry.unit].filter(value => value != null && value !== '').join(' ') : ''],
        ['合计 Token', entry.totalTokens],
        ['来源', entry.source || '未上报'],
        ['采集时间', formatClock(entry.at)],
        ['报告', entry.message]
      ]))
      section.append(article)
      shown = true
    }
    if (!shown) section.append(make(doc, 'p', '暂无已上报额度或来源。', 'arch-empty-inline'))
    return section
  }

  function renderModuleForm(doc, module, options) {
    const draft = isObject(options.draft) && sameId(options.draft.id, module.id)
      ? options.draft : draftFromModule(module)
    const box = make(doc, 'div', null, 'arch-module-form')
    const enabledLabel = make(doc, 'label', null, 'arch-check')
    const enabled = make(doc, 'input')
    enabled.type = 'checkbox'
    enabled.checked = draft.enabled !== false
    enabled.dataset.archControl = 'enabled'
    enabled.addEventListener('change', () => options.onDraft?.({enabled: !!enabled.checked}))
    enabledLabel.append(enabled, make(doc, 'span', '启用此模块'))
    box.append(enabledLabel)

    const profileLabel = make(doc, 'label', null, 'arch-field')
    const profile = make(doc, 'select')
    profile.dataset.archControl = 'profile'
    const empty = make(doc, 'option', '不指定执行配置')
    empty.value = ''
    profile.append(empty)
    for (const item of options.profiles) {
      const option = make(doc, 'option', profileText(item) || '未指定')
      option.value = String(item.id)
      profile.append(option)
    }
    const known = options.profiles.some(item => sameId(item.id, draft.profileId))
    if (draft.profileId && !known) {
      const option = make(doc, 'option', draft.profileId + '（未找到）')
      option.value = draft.profileId
      profile.append(option)
    }
    profile.value = draft.profileId || ''
    profile.addEventListener('change', () => options.onDraft?.({profileId: profile.value}))
    profileLabel.append(make(doc, 'span', '执行配置'), profile)
    box.append(profileLabel)

    const promptLabel = make(doc, 'label', null, 'arch-field')
    const prompt = make(doc, 'textarea')
    prompt.dataset.archControl = 'prompt'
    prompt.value = draft.prompt || ''
    prompt.rows = 4
    prompt.addEventListener('input', () => options.onDraft?.({prompt: prompt.value}))
    promptLabel.append(make(doc, 'span', '角色提示词'), prompt)
    box.append(promptLabel)

    const triggerLabel = make(doc, 'label', null, 'arch-field')
    const trigger = make(doc, 'select')
    trigger.dataset.archControl = 'trigger'
    for (const mode of TRIGGER_MODES) {
      const option = make(doc, 'option', TRIGGER_LABELS[mode])
      option.value = mode
      trigger.append(option)
    }
    trigger.value = triggerMode(draft.trigger)
    trigger.addEventListener('change', () => {
      let value = trigger.value
      if (value === 'custom') value = {mode: 'custom', events: customEvents(draft.trigger)}
      options.onDraft?.({trigger: value}, 'trigger')
    })
    triggerLabel.append(make(doc, 'span', '触发规则'), trigger)
    box.append(triggerLabel)

    if (triggerMode(draft.trigger) === 'custom') {
      const fieldset = make(doc, 'fieldset', null, 'arch-events')
      fieldset.append(make(doc, 'legend', '自定义触发事件（仅列核心会发出的事件）'))
      const selected = new Set(customEvents(draft.trigger))
      for (const event of CUSTOM_TRIGGER_EVENTS) {
        const label = make(doc, 'label', null, 'arch-check')
        const checkbox = make(doc, 'input')
        checkbox.type = 'checkbox'
        checkbox.value = event.id
        checkbox.checked = selected.has(event.id)
        checkbox.dataset.archEvent = event.id
        checkbox.addEventListener('change', () => {
          const next = new Set(customEvents(draft.trigger))
          if (checkbox.checked) next.add(event.id)
          else next.delete(event.id)
          options.onDraft?.({trigger: {mode: 'custom', events: [...next]}})
        })
        label.append(checkbox, make(doc, 'span', event.title))
        fieldset.append(label)
      }
      box.append(fieldset)
      if (!customEvents(draft.trigger).length) box.append(make(doc, 'p', '至少选择一个事件后才能保存。', 'arch-note'))
    }

    if (options.error) box.append(make(doc, 'p', options.error, 'arch-error'))
    const actions = make(doc, 'div', null, 'arch-detail-actions')
    const save = makeButton(doc, options.busy ? '保存中…' : '保存模块设置', 'primary arch-save')
    save.dataset.archControl = 'save'
    save.disabled = !!options.busy
    save.addEventListener('click', () => options.onSave?.(module, draft))
    const reset = makeButton(doc, '放弃修改', 'arch-reset')
    reset.disabled = !!options.busy
    reset.addEventListener('click', () => options.onReset?.())
    actions.append(save, reset)
    box.append(actions)
    box.append(make(doc, 'p', '保存只更新配置；当前未接入模块执行，状态不会标记为运行成功。', 'arch-note'))
    return box
  }

  function renderDetail(doc, model, options) {
    const aside = make(doc, 'aside', null, 'arch-detail')
    aside.tabIndex = -1
    aside.setAttribute('role', 'region')
    aside.setAttribute('aria-label', '节点详情')
    aside.setAttribute('aria-live', 'polite')
    const module = model.modules.find(item => sameId(item.id, options.selectedId))
    const core = model.core.find(item => sameId(item.id, options.selectedId))
    const adapter = model.adapters.find(item => sameId(item.id, options.selectedId))
    const worker = model.workers.find(item => sameId(item.id, options.selectedId))
    const selected = module || core || adapter || worker
    if (!selected) {
      aside.append(make(doc, 'h3', '节点详情'),
        make(doc, 'p', '选择核心服务、适配器、活动 Worker 或可选模块查看详情。', 'arch-empty'))
      if (options.error) aside.append(make(doc, 'p', options.error, 'arch-error'))
      return aside
    }
    const head = make(doc, 'div', null, 'arch-detail-head')
    head.append(make(doc, 'h3', selected.title || selected.id),
      make(doc, 'span', selected.status || '', 'arch-badge ' + (selected.tone || selected.state || 'idle')))
    aside.append(head)

    if (module) {
      aside.append(factList(doc, [['模块 ID', module.id], ['修订', module.revision],
        ['当前状态', module.status], ['触发', formatTrigger(module.trigger)]]))
      aside.append(renderModuleForm(doc, module, {...options, profiles: model.profiles}))
      return aside
    }
    if (core) {
      aside.append(make(doc, 'p', core.description || '固定核心服务。', 'arch-text'))
      aside.append(make(doc, 'p', '固定核心服务，不可关闭；没有编辑入口。', 'arch-note'))
      if (options.error) aside.append(make(doc, 'p', options.error, 'arch-error'))
      return aside
    }
    if (adapter) {
      const profiles = model.profiles.filter(profile => sameId(profile.adapter, adapter.id))
      aside.append(factList(doc, [
        ['开关', adapter.enabled === false ? '已关闭' : adapter.enabled === true ? '已启用' : '未知'],
        ['检测', adapter.available === false ? '不可用' : adapter.available === true ? '可用' : '未知'],
        ['状态', adapter.status],
        ['说明', adapter.message],
        ['能力', capabilityText(adapter.capabilities)],
        ['执行配置', profiles.map(profileText).join('；')],
        ['活动 Worker', String(asArray(adapter.workers).length)]
      ]))
      aside.append(make(doc, 'p', '适配器开关在「插件与费用」中维护。', 'arch-note'))
      if (options.error) aside.append(make(doc, 'p', options.error, 'arch-error'))
      return aside
    }
    aside.append(factList(doc, [
      ['任务', worker.taskId], ['执行', worker.runId], ['状态', worker.status],
      ['执行配置', worker.profileName || worker.profileId], ['适配器', worker.adapter],
      ['Git 工作树', worker.cwd], ['实际执行目录', worker.workdir || worker.cwd],
      ['会话', worker.sessionId], ['启动时间', formatClock(worker.startedAt)]
    ]))
    aside.append(make(doc, 'p', 'Worker 的详细操作和任务时间线请回看板任务列表。', 'arch-note'))
    if (options.error) aside.append(make(doc, 'p', options.error, 'arch-error'))
    return aside
  }

  function applyFocus(view, target) {
    if (!target) return
    let node = null
    if (target === 'first') node = view.querySelector('.arch-node')
    else if (target === 'detail') node = view.querySelector('.arch-detail')
    else if (target === 'trigger') node = view.querySelector('[data-arch-control="trigger"]')
    else if (target === 'save') node = view.querySelector('[data-arch-control="save"]')
    else if (target === 'refresh') node = view.querySelector('[data-arch-control="refresh"]')
    else if (String(target).startsWith('node:')) {
      const id = String(target).slice(5)
      node = [...view.querySelectorAll('.arch-node')].find(item => sameId(item.dataset.nodeId, id))
    }
    if (!node || typeof node.focus !== 'function') return
    try { node.focus({preventScroll: true}) } catch { node.focus() }
  }

  function wireKeyboard(view) {
    view.addEventListener('keydown', event => {
      const target = event.target
      const button = target && typeof target.closest === 'function' ? target.closest('.arch-node') : null
      if (!button) return
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
      if (!keys.includes(event.key)) return
      const nodes = [...view.querySelectorAll('.arch-node')]
      const index = nodes.indexOf(button)
      if (index < 0) return
      let next = index
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = Math.max(0, index - 1)
      else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = Math.min(nodes.length - 1, index + 1)
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = nodes.length - 1
      if (nodes[next] && nodes[next] !== button) nodes[next].focus({preventScroll: true})
      event.preventDefault?.()
    })
  }

  function renderArchitecture(container, options = {}) {
    if (!container || typeof container.replaceChildren !== 'function') return null
    const doc = container.ownerDocument
    const model = buildArchitecture(options.snapshot)
    const view = make(doc, 'div', null, 'architecture')
    view.setAttribute('role', 'region')
    view.setAttribute('aria-label', '项目架构')

    const toolbar = make(doc, 'div', null, 'arch-toolbar')
    toolbar.append(renderStats(doc, model))
    const refresh = makeButton(doc, options.busy ? '刷新中…' : '刷新', 'arch-refresh')
    refresh.dataset.archControl = 'refresh'
    refresh.disabled = !!options.busy
    refresh.addEventListener('click', () => options.onRefresh?.())
    toolbar.append(refresh)
    view.append(toolbar, renderProject(doc, model))
    view.append(make(doc, 'p', '结构：核心服务 → 适配器 → 活动 Worker。可选模块单独列出；任务执行顺序与依赖请查看任务依赖图。', 'arch-hint'))
    for (const item of [...model.warnings, ...model.notes]) {
      view.append(make(doc, 'p', item.text, item.kind === 'warning' ? 'arch-warning' : 'arch-note'))
    }

    const body = make(doc, 'div', null, 'arch-body')
    const main = make(doc, 'div', null, 'arch-main')
    const flow = make(doc, 'div', null, 'arch-flow')
    flow.append(
      renderColumn(doc, '核心服务', '固定，不可关闭', 'core', model.core, '未提供核心服务信息。', options),
      make(doc, 'div', '→', 'arch-arrow'),
      renderColumn(doc, '适配器', 'Harness / 原生会话', 'adapter', model.adapters, '未发现适配器。', options),
      make(doc, 'div', '→', 'arch-arrow'),
      renderColumn(doc, '活动 Worker', '真实活动执行', 'worker', model.workers, '当前没有活动 Worker。', options)
    )
    main.append(flow)

    const optional = make(doc, 'section', null, 'arch-optional')
    const optionalHead = make(doc, 'header', null, 'arch-optional-head')
    optionalHead.append(make(doc, 'h3', '可选模块'), make(doc, 'span', '固定目录 · 只能编辑既有模块', 'arch-column-note'))
    optional.append(optionalHead)
    const optionalList = make(doc, 'ul', null, 'arch-optional-list')
    if (!model.modules.length) optionalList.append(make(doc, 'li', '当前快照没有可选模块配置。', 'arch-empty'))
    else for (const module of model.modules) {
      const item = make(doc, 'li', null, 'arch-node-item')
      item.append(renderNode(doc, module, 'optional', options))
      optionalList.append(item)
    }
    optional.append(optionalList)
    main.append(optional, renderQuota(doc, model.quota))

    body.append(main, renderDetail(doc, model, options))
    view.append(body)
    container.replaceChildren(view)
    wireKeyboard(view)
    applyFocus(view, options.focusTarget)
    return {view, model}
  }

  function findModule(snapshot, id) {
    return asArray(snapshot?.modules).find(module => sameId(module?.id, id) &&
      module.kind !== 'core' && module.core !== true && !String(module.id).startsWith('core.'))
  }

  function openArchitecture(ctx) {
    if (!isObject(ctx)) throw new Error('需要看板上下文')
    const doc = ctx.document || (typeof document === 'undefined' ? null : document)
    if (!doc) throw new Error('当前环境没有浏览器文档')
    if (!isObject(ctx.snapshot)) return null
    const container = doc.createElement('div')
    container.id = 'project-architecture'
    container.className = 'architecture-root'
    const state = {snapshot: ctx.snapshot, selectedId: '', draft: null, busy: false, error: ''}

    const draw = focus => {
      renderArchitecture(container, {
        snapshot: state.snapshot,
        selectedId: state.selectedId,
        draft: state.draft,
        busy: state.busy,
        error: state.error,
        focusTarget: focus,
        onSelect(id) {
          state.selectedId = String(id)
          state.error = ''
          const module = findModule(state.snapshot, state.selectedId)
          state.draft = module ? draftFromModule(module) : null
          draw('detail')
        },
        onDraft(patch, focus) {
          if (!state.draft || !isObject(patch)) return
          Object.assign(state.draft, patch)
          if (focus) draw(focus)
        },
        onReset() {
          const module = findModule(state.snapshot, state.selectedId)
          state.draft = module ? draftFromModule(module) : null
          state.error = ''
          draw('detail')
        },
        onRefresh: async () => {
          if (state.busy) return
          state.busy = true
          state.error = ''
          draw('refresh')
          try {
            let fresh = null
            if (typeof ctx.refresh === 'function') {
              const result = await ctx.refresh()
              if (isObject(result) && Array.isArray(result.modules)) fresh = result
            }
            if (!fresh) {
              try {
                const latest = await ctx.call('snapshot')
                if (isObject(latest) && Array.isArray(latest.modules)) fresh = latest
              } catch {}
            }
            if (fresh) state.snapshot = fresh
            if (state.draft && !findModule(state.snapshot, state.draft.id)) state.draft = null
            ctx.notify?.('架构已刷新')
          } catch (error) {
            state.error = '刷新失败：' + (error?.message || String(error))
          } finally {
            state.busy = false
            draw('refresh')
          }
        },
        onSave: async (module, draft) => {
          if (state.busy) return
          state.busy = true
          state.error = ''
          draw('save')
          let focus = 'detail'
          try {
            const result = await saveModuleSettings(ctx, module, draft)
            if (result.snapshot) state.snapshot = withSavedModule(result.snapshot, result.saved)
            if (result.saved) state.snapshot = withSavedModule(state.snapshot, result.saved)
            state.draft = null
            if (result.refreshError) state.error = '设置已保存，但刷新失败：' + (result.refreshError?.message || String(result.refreshError))
            ctx.notify?.(result.refreshError
              ? '模块设置已保存，但刷新失败'
              : '模块设置已保存；未接入执行的模块不会标记为运行成功')
          } catch (error) {
            state.error = error?.message || String(error)
            focus = 'save'
          } finally {
            state.busy = false
            draw(focus)
          }
        }
      })
    }

    if (typeof ctx.openDialog === 'function') ctx.openDialog('项目架构', [container])
    draw('first')
    return container
  }

  root.boardArchitecture = {
    openArchitecture,
    buildArchitecture,
    renderArchitecture,
    saveModuleSettings,
    moduleState,
    adapterState,
    triggerMode,
    formatTrigger,
    draftFromModule,
    withSavedModule,
    TRIGGER_MODES,
    CUSTOM_TRIGGER_EVENTS,
    CORE_FALLBACK,
    RUN_LABELS
  }
})(typeof window === 'undefined' ? globalThis : window)
