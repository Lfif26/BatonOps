'use strict'

// 执行配置与角色管理面板。主控在看板入口中接线：
// window.boardProfiles.openProfiles({snapshot, openDialog, call, refresh, notify})
// 面板只读取 profiles.state 返回的白名单字段，所有数据都用 textContent 写入。
// 后端方法：
//   profiles.state {} -> {roles, rules, history, profiles, plugins, presets}
//   role.save {id, title, prompt, expectedRevision, source}
//   routing.save {rules, defaultProfileId, expectedRevision, source}
//   profile.save {id, name, adapter, model, effort, permissionMode, approvalsReviewer, timeoutMs,
//     maxConcurrency, roleId, workdir, expectedRevision, source}
//   workdir 是独立 Git 工作树内的可移植相对子目录；留空沿用工作树根。
//   presets.save {sourceProfileId, id, name, expectedRevision}
//   profile.adoptGlobal {presetId, expectedRevision, id, name}
// 新建和复制发送 expectedRevision 0；编辑发送列表中的当前修订。
;(function (root) {
  'use strict'

  const PROFILE_KEYS = ['id', 'name', 'adapter', 'model', 'effort', 'permissionMode', 'approvalsReviewer',
    'timeoutMs', 'maxConcurrency', 'roleId', 'workdir', 'isolation', 'revision', 'source', 'updatedAt']
  const PRESET_KEYS = ['id', 'name', 'adapter', 'model', 'effort', 'permissionMode', 'approvalsReviewer',
    'timeoutMs', 'maxConcurrency', 'roleId', 'workdir', 'isolation', 'revision', 'updatedAt', 'sourceProject', 'sourceProfileId']
  const ROLE_KEYS = ['id', 'title', 'prompt', 'revision', 'source', 'updatedAt', 'builtin']
  const RULE_KEYS = ['id', 'name', 'roleId', 'keywords', 'profileId', 'enabled', 'priority']
  const PLUGIN_KEYS = ['id', 'title', 'enabled', 'available', 'message']
  const HISTORY_KEYS = ['at', 'kind', 'id', 'title', 'revision', 'previousRevision', 'source',
    'prompt', 'previousPrompt', 'defaultProfileId']

  function text(value, limit) {
    return typeof value === 'string' ? value.slice(0, limit) : ''
  }

  function trimmed(value, limit) {
    return typeof value === 'string' ? value.trim().slice(0, limit) : ''
  }

  function list(value) {
    return Array.isArray(value) ? value : []
  }

  function number(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }

  function splitKeywords(value) {
    const result = []
    const source = Array.isArray(value) ? value : String(value == null ? '' : value).split(/[,，、;；]+/)
    for (const item of source) {
      const keyword = trimmed(item, 40)
      if (!keyword || result.includes(keyword)) continue
      result.push(keyword)
      if (result.length >= 10) break
    }
    return result
  }

  function safeProfile(value) {
    const result = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result
    for (const key of PROFILE_KEYS) {
      const field = value[key]
      const limit = key === 'name' ? 120 : key === 'workdir' ? 240 : 200
      if (typeof field === 'string') result[key] = text(field, limit)
      else if (typeof field === 'number' && Number.isFinite(field)) result[key] = field
    }
    if (value.adapter === 'acp' && value.acpMode === 'auto') result.acpMode = 'auto'
    return result
  }

  function safePreset(value) {
    const result = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result
    for (const key of PRESET_KEYS) {
      const field = value[key]
      const limit = key === 'name' || key === 'sourceProject' ? 120 : key === 'workdir' ? 240 : 200
      if (typeof field === 'string') result[key] = text(field, limit)
      else if (typeof field === 'number' && Number.isFinite(field)) result[key] = field
    }
    return result
  }

  function safeRule(value) {
    const result = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result
    for (const key of RULE_KEYS) {
      if (key === 'keywords') continue
      const field = value[key]
      if (key === 'enabled') result.enabled = field !== false
      else if (key === 'priority' && Number.isSafeInteger(field)) result.priority = field
      else if (typeof field === 'string') result[key] = text(field, key === 'name' ? 80 : 80)
    }
    result.keywords = splitKeywords(value.keywords)
    return result
  }

  function safeRole(value) {
    const result = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result
    for (const key of ROLE_KEYS) {
      const field = value[key]
      if (key === 'builtin') result.builtin = field === true
      else if (typeof field === 'string') result[key] = text(field, key === 'prompt' ? 20000 : 120)
      else if (typeof field === 'number' && Number.isFinite(field)) result[key] = field
    }
    return result
  }

  function safeModel(value) {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(value) &&
      !/:\/|\/\.|\b(?:ao_sup_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[\w-]+\.[\w-]+\.)/i.test(value)
  }

  // Suggestions are hints, not proof that a provider will accept a model.
  function profileOptions(state, adapter) {
    const models = new Set()
    const add = id => { if (safeModel(id)) models.add(id) }
    for (const plugin of list(state.plugins)) {
      if (plugin.id !== adapter || plugin.available === false || plugin.enabled === false) continue
      list(plugin.models).forEach(m => add(typeof m === 'string' ? m : m?.id))
    }
    for (const p of [...list(state.profiles),...list(state.presets)]) if (p.adapter === adapter) add(p.model)
    const codex = ['codex','opencodex'].includes(adapter)
    if (codex) ['gpt-6.3-astra','gpt-6.2-sol'].forEach(add)
    if (adapter === 'dsh') ['deepseek-chat','deepseek-reasoner'].forEach(add)
    return {models:[...models], efforts:codex ? ['low','medium','high','xhigh','max'] : adapter === 'dsh' ? ['none','low','high','max'] : ['low','medium','high']}
  }

  function bindSuggestions(adapter, model, effort, prefix, source) {
    const doc = model.ownerDocument
    const hint = doc.createElement('small')
    hint.setAttribute('role','status')
    hint.className = 'ao-text-meta'
    function attach(field, name) {
      const menu = doc.createElement('datalist')
      menu.id = prefix + '-' + name
      field.setAttribute('list',menu.id)
      field.autocomplete = 'off'
      field.after(menu)
      return values => menu.replaceChildren(...values.map(value => new Option(value,value)))
    }
    const setModels = attach(model,'models'), setEfforts = attach(effort,'efforts')
    model.after(hint)
    function warn() {
      hint.textContent = /^deepseel[-._]/i.test(model.value.trim()) ? '是否想输入 deepseek？自定义名称也可以保留。' : ''
      hint.hidden = !hint.textContent
    }
    function refresh() {
      const {models,efforts} = profileOptions(source(),adapter.value)
      setModels(models)
      setEfforts(efforts)
      warn()
    }
    model.addEventListener('input',warn)
    adapter.addEventListener('change',refresh)
    refresh()
    return refresh
  }

  function safePlugin(value) {
    const result = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result
    if (Array.isArray(value.models)) result.models = value.models
      .map(m=>typeof m==='string'?m:m?.id).filter(safeModel).slice(0,128)
    for (const key of PLUGIN_KEYS) {
      const field = value[key]
      if (key === 'enabled' || key === 'available') result[key] = field !== false
      else if (typeof field === 'string') result[key] = text(field, 160)
    }
    return result
  }

  function safeHistory(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const kind = value.kind === 'role' || value.kind === 'routing' || value.kind === 'profile' ? value.kind : ''
    const id = trimmed(value.id, 80)
    if (!kind || !id) return null
    const result = {kind, id}
    for (const key of HISTORY_KEYS) {
      const field = value[key]
      if (key === 'kind') continue
      if (key === 'revision' || key === 'previousRevision') {
        if (Number.isSafeInteger(field)) result[key] = field
      } else if (key === 'prompt' || key === 'previousPrompt') {
        result[key] = text(field, 8000)
      } else if (key === 'defaultProfileId' || key === 'at' || key === 'title' || key === 'source') {
        result[key] = text(field, 120)
      }
    }
    if (kind === 'routing') result.rules = list(value.rules).map(safeRule)
    if (kind === 'profile') result.profile = safeProfile(value.profile)
    return result
  }

  function sanitizeState(raw) {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const routing = value.rules && !Array.isArray(value.rules) && typeof value.rules === 'object' ? value.rules : {}
    const rules = Array.isArray(value.rules) ? value.rules : list(routing.rules)
    const shared = value.presets && typeof value.presets === 'object' && !Array.isArray(value.presets) ? value.presets : {}
    return {
      roles: list(value.roles).map(safeRole).filter(item => item.id),
      rules: rules.map(safeRule).filter(item => item.id || item.profileId),
      history: list(value.history).map(safeHistory).filter(Boolean),
      profiles: list(value.profiles).map(safeProfile).filter(item => item.id),
      plugins: list(value.plugins).map(safePlugin).filter(item => item.id),
      defaultProfileId: trimmed(value.defaultProfileId || routing.defaultProfileId, 80) || null,
      presets: list(shared.presets).map(safePreset).filter(item => item.id),
      presetRevision: number(shared.revision),
      presetError: trimmed(shared.error, 400)
    }
  }

  function pluginEnabled(state, adapter) {
    const plugin = list(state.plugins).find(item => item.id === adapter)
    return !plugin || plugin.enabled !== false
  }

  function enabledProfiles(state) {
    return list(state.profiles).filter(profile => profile.id && pluginEnabled(state, profile.adapter))
  }

  function profileName(profile) {
    if (!profile) return '未指定'
    return [profile.name || profile.id, profile.adapter, profile.model, profile.effort].filter(Boolean).join(' · ')
  }

  function isolationLabel(value) {
    return value === 'shared-readonly' ? '共享只读项目根'
      : value === 'worktree' ? '独立 Git 工作树'
      : '沿用项目策略（旧配置默认）'
  }

  function supportsAutoApproval(profile) {
    return !!profile && profile.adapter === 'codex' && profile.permissionMode !== 'read-only'
  }

  function approvalReviewer(profile) {
    if (profile?.adapter === 'acp' && profile.acpMode === 'auto') return 'acp_auto'
    return supportsAutoApproval(profile) && profile.approvalsReviewer === 'auto_review' ? 'auto_review' : 'user'
  }

  function approvalLabel(profile) {
    const reviewer = approvalReviewer(profile)
    if (reviewer === 'acp_auto') return profile.permissionMode === 'read-only' ? 'ACP 自动模式（只读权限生效）' : 'ACP 自动批准'
    return reviewer === 'auto_review' ? 'Codex 帮我批准（消耗少量 GPT 额度）' : '调度审批'
  }

  function profileById(state, id) {
    return list(state.profiles).find(profile => profile.id === id)
  }

  function presetById(state, id) {
    return list(state.presets).find(preset => preset.id === id)
  }

  function roleById(state, id) {
    return list(state.roles).find(role => role.id === id)
  }

  function roleName(state, id) {
    const role = roleById(state, id)
    return role ? role.title : (id || '未指定')
  }

  function matchedKeyword(keywords, haystack) {
    if (!haystack) return ''
    const source = String(haystack).toLowerCase()
    for (const keyword of list(keywords)) {
      if (source.includes(String(keyword).toLowerCase())) return keyword
    }
    return ''
  }

  function recommend(state, input) {
    const params = input && typeof input === 'object' ? input : {}
    const available = new Map(enabledProfiles(state).map(profile => [profile.id, profile]))
    const overrideId = trimmed(params.overrideProfileId || params.manualProfileId, 80)
    if (overrideId) {
      const selected = available.get(overrideId)
      if (!selected) throw new Error('手动指定的执行配置不可用：' + overrideId)
      return {profileId: selected.id, reason: '手动覆盖为「' + (selected.name || selected.id) + '」', manual: true, ruleId: null}
    }
    const rules = list(state.rules)
      .filter(rule => rule.enabled !== false)
      .map((rule, index) => ({rule, index}))
      .sort((a, b) => (b.rule.priority || 0) - (a.rule.priority || 0) || a.index - b.index)
      .map(item => item.rule)
    const title = text(params.title, 400)
    const prompt = text(params.prompt, 4000)
    const roleId = trimmed(params.roleId, 60)
    const skipped = []
    for (const rule of rules) {
      if (!list(rule.keywords).length) continue
      const inTitle = matchedKeyword(rule.keywords, title)
      const inPrompt = inTitle ? '' : matchedKeyword(rule.keywords, prompt)
      const keyword = inTitle || inPrompt
      if (!keyword) continue
      const selected = available.get(rule.profileId)
      if (!selected) {
        skipped.push(rule.name || rule.id)
        continue
      }
      return {
        profileId: selected.id,
        reason: '规则「' + (rule.name || rule.id) + '」匹配' + (inTitle ? '标题' : '说明') +
          '关键词「' + keyword + '」→「' + (selected.name || selected.id) + '」',
        ruleId: rule.id || null,
        manual: false
      }
    }
    if (roleId) {
      for (const rule of rules) {
        if (rule.roleId !== roleId) continue
        const selected = available.get(rule.profileId)
        if (!selected) {
          skipped.push(rule.name || rule.id)
          continue
        }
        return {
          profileId: selected.id,
          reason: '角色「' + roleName(state, roleId) + '」的路由规则 →「' + (selected.name || selected.id) + '」',
          ruleId: rule.id || null,
          manual: false
        }
      }
    }
    const defaultProfileId = trimmed(params.defaultProfileId || state.defaultProfileId, 80)
    const skippedNote = skipped.length ? '（' + skipped.slice(0, 2).join('、') + ' 指向的配置不可用）' : ''
    const fallback = defaultProfileId ? available.get(defaultProfileId) : undefined
    if (fallback) {
      return {profileId: fallback.id, reason: '未命中路由规则' + skippedNote +
        '，使用默认执行配置「' + (fallback.name || fallback.id) + '」', manual: false, ruleId: null}
    }
    const first = available.values().next().value
    if (first) {
      const prefix = defaultProfileId ? '默认执行配置「' + defaultProfileId + '」不可用' : '未设置默认执行配置'
      return {profileId: first.id, reason: prefix + skippedNote + '，使用「' + (first.name || first.id) + '」',
        manual: false, ruleId: null}
    }
    return {profileId: null, reason: '没有已启用的执行配置', manual: false, ruleId: null}
  }

  function uniqueId(base, state) {
    const used = new Set(list(state.profiles).map(profile => profile.id))
    const stem = String(base == null ? 'profile' : base).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'profile'
    let id = stem
    let index = 2
    while (used.has(id)) {
      id = stem + '-' + index
      index += 1
    }
    return id
  }

  function profileDraft(profile, mode, state, options) {
    const kind = mode === 'copy' || mode === 'create' ? mode : 'edit'
    const source = safeProfile(profile || {})
    const draft = Object.assign({}, source)
    if (approvalReviewer(source) === 'acp_auto') draft.approvalsReviewer = 'acp_auto'
    const settings = options && typeof options === 'object' ? options : {}
    if (kind === 'copy') {
      draft.id = trimmed(settings.id, 80) || uniqueId((source.id || 'profile') + '-copy', state || {})
      draft.name = trimmed(settings.name, 120) || ((source.name || source.id || '执行配置') + ' 副本')
      draft.expectedRevision = 0
    } else if (kind === 'create') {
      draft.id = trimmed(settings.id, 80) || uniqueId('profile-' + Date.now().toString(36), state || {})
      draft.name = trimmed(settings.name, 120) || '新执行配置'
      draft.expectedRevision = 0
    } else {
      draft.expectedRevision = Number.isSafeInteger(source.revision) ? source.revision : undefined
    }
    draft.mode = kind
    return draft
  }

  function profilePayload(draft) {
    const payload = {
      id: trimmed(draft.id, 80),
      name: trimmed(draft.name, 120),
      adapter: trimmed(draft.adapter, 80),
      workdir: trimmed(draft.workdir, 240),
      source: '看板'
    }
    if (Number.isSafeInteger(draft.expectedRevision)) payload.expectedRevision = draft.expectedRevision
    for (const key of ['model', 'effort', 'roleId']) {
      const value = trimmed(draft[key], 200)
      if (value) payload[key] = value
    }
    if (draft.permissionMode === 'read-only' || draft.permissionMode === 'workspace-write') {
      payload.permissionMode = draft.permissionMode
    }
    payload.approvalsReviewer = supportsAutoApproval(draft) && draft.approvalsReviewer === 'auto_review' ? 'auto_review' : 'user'
    if (draft.approvalsReviewer === 'acp_auto' && approvalReviewer(draft) === 'acp_auto') payload.acpMode = 'auto'
    if (['inherit', 'worktree', 'shared-readonly'].includes(draft.isolation)) {
      payload.isolation = draft.isolation
    }
    for (const key of ['timeoutMs', 'maxConcurrency']) {
      const value = Number(draft[key])
      if (Number.isSafeInteger(value) && value > 0) payload[key] = value
    }
    return payload
  }

  function uniquePresetId(base, state) {
    const used = new Set(list(state.presets).map(preset => String(preset.id).toLowerCase()))
    const stem = String(base == null ? 'preset' : base).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'preset'
    let id = stem
    let index = 2
    while (used.has(id.toLowerCase())) {
      id = stem + '-' + index
      index += 1
    }
    return id
  }

  function presetDraft(profile, state, options) {
    const settings = options && typeof options === 'object' ? options : {}
    const requested = trimmed(settings.id, 80)
    const existing = requested ? presetById(state, requested) : presetById(state, profile && profile.id)
    const sourceId = trimmed(profile && profile.id, 80)
    const id = existing ? existing.id : (requested || uniquePresetId(sourceId, state))
    const name = trimmed(settings.name, 120) || (existing ? existing.name : (profile && profile.name) || sourceId || '执行配置')
    return {
      sourceProfileId: sourceId,
      id,
      name,
      expectedRevision: existing && Number.isSafeInteger(existing.revision) ? existing.revision : 0,
      existing: !!existing,
      currentRevision: existing ? existing.revision : 0
    }
  }

  function presetSavePayload(profile, state, options) {
    const draft = presetDraft(profile, state, options)
    return {
      sourceProfileId: draft.sourceProfileId,
      id: draft.id,
      name: draft.name,
      expectedRevision: draft.expectedRevision
    }
  }

  function uniqueLocalId(base, state) {
    const used = new Set(list(state.profiles).map(profile => String(profile.id).toLowerCase()))
    const stem = String(base == null ? 'profile' : base).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'profile'
    let id = stem
    let index = 2
    while (used.has(id.toLowerCase())) {
      id = stem + '-' + index
      index += 1
    }
    return id
  }

  function adoptionDraft(preset, state, options) {
    const settings = options && typeof options === 'object' ? options : {}
    return {
      presetId: preset && preset.id ? preset.id : '',
      expectedRevision: preset && Number.isSafeInteger(preset.revision) ? preset.revision : 0,
      id: trimmed(settings.id, 80) || uniqueLocalId(preset && preset.id, state),
      name: trimmed(settings.name, 120) || String((preset && preset.name) || (preset && preset.id) || '共享预设')
    }
  }

  function adoptionPayload(preset, state, options) {
    const draft = adoptionDraft(preset, state, options)
    return {presetId: draft.presetId, expectedRevision: draft.expectedRevision, id: draft.id, name: draft.name}
  }

  function rulesPayload(rules, defaultProfileId, expectedRevision) {
    return {
      rules: list(rules).map((rule, index) => ({
        id: trimmed(rule.id, 60),
        name: trimmed(rule.name, 80) || '规则 ' + (index + 1),
        roleId: trimmed(rule.roleId, 60),
        keywords: splitKeywords(rule.keywords),
        profileId: trimmed(rule.profileId, 80),
        enabled: rule.enabled !== false,
        priority: Number.isSafeInteger(rule.priority) ? rule.priority : 0
      })),
      defaultProfileId: trimmed(defaultProfileId, 80) || null,
      expectedRevision: Number.isSafeInteger(expectedRevision) ? expectedRevision : 0,
      source: '看板'
    }
  }

  function routingRevision(state) {
    const entry = list(state.history).find(item => item.kind === 'routing')
    return entry && Number.isSafeInteger(entry.revision) ? entry.revision : 0
  }

  function errorText(error) {
    if (error && typeof error.message === 'string' && error.message) return error.message
    return String(error == null ? '操作失败' : error)
  }

  function openProfiles(ctx) {
    if (!ctx || typeof ctx.openDialog !== 'function' || typeof ctx.call !== 'function') {
      throw new Error('执行配置面板缺少连接参数')
    }
    const doc = typeof document === 'undefined' ? null : document
    if (!doc) throw new Error('当前环境没有文档对象')
    const snapshot = ctx.snapshot && typeof ctx.snapshot === 'object' ? ctx.snapshot : {}
    const project = snapshot.project && typeof snapshot.project === 'object' ? snapshot.project : {}
    const view = {
      state: sanitizeState({}),
      mode: {kind: 'main'},
      busy: false,
      loaded: false,
      error: '',
      defaultProfileId: trimmed(project.defaultProfileId, 80) || null,
      projectPermission: project.permissionMode === 'read-only' ? 'read-only' : 'workspace-write'
    }
    const container = doc.createElement('div')
    container.className = 'profiles-manager'

    function el(tag, value, className) {
      const node = doc.createElement(tag)
      if (value != null) node.textContent = String(value)
      if (className) node.className = className
      return node
    }

    function button(label, action, className) {
      const node = el('button', label, className)
      node.type = 'button'
      node.disabled = view.busy
      node.addEventListener('click', event => {
        event.preventDefault()
        if (node.disabled) return
        void action()
      })
      return node
    }

    function field(labelText, tag, value) {
      const wrap = el('label', null, 'field')
      const control = el(tag || 'input')
      wrap.append(el('span', labelText), control)
      control.value = value == null ? '' : String(value)
      control.disabled = view.busy
      return {wrap, control}
    }

    function labeled(labelText, control) {
      const wrap = el('label', null, 'field')
      control.disabled = view.busy
      wrap.append(el('span', labelText), control)
      return wrap
    }

    function facts(entries) {
      const dl = el('dl', null, 'fields-grid')
      for (const entry of entries) dl.append(el('dt', entry[0]), el('dd', entry[1]))
      return dl
    }

    function clock(value) {
      if (!value) return ''
      const date = new Date(value)
      return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString('zh-CN', {hour12: false})
    }

    function kindLabel(kind) {
      return kind === 'role' ? '角色' : kind === 'routing' ? '路由' : kind === 'profile' ? '执行配置' : kind
    }

    function profileNameById(id) {
      const profile = profileById(view.state, id)
      return profile ? profileName(profile) : (id || '未指定')
    }

    function render() {
      if (view.mode.kind === 'main') renderMain()
      else renderEditor()
      const title = view.mode.kind === 'profile' ? '编辑执行配置'
        : view.mode.kind === 'preset-save' ? '保存为共享预设'
        : view.mode.kind === 'preset-adopt' ? '选用共享预设'
        : view.mode.kind === 'role' ? '编辑角色提示词'
        : view.mode.kind === 'routing' ? '编辑路由规则' : '执行配置与角色'
      ctx.openDialog(title, [container])
    }

    async function load() {
      try {
        const raw = await ctx.call('profiles.state', {})
        const state = sanitizeState(raw)
        if (!state.profiles.length && list(snapshot.profiles).length) {
          state.profiles = sanitizeState({profiles: snapshot.profiles}).profiles
        }
        if (!state.plugins.length && list(snapshot.plugins).length) {
          state.plugins = sanitizeState({plugins: snapshot.plugins}).plugins
        }
        view.state = state
        view.defaultProfileId = state.defaultProfileId || view.defaultProfileId || trimmed(project.defaultProfileId, 80) || null
        view.loaded = true
        view.error = ''
        return true
      } catch (error) {
        view.error = errorText(error)
        view.loaded = false
        return false
      } finally {
        render()
      }
    }

    async function perform(action, success) {
      if (view.busy) return false
      view.busy = true
      view.error = ''
      render()
      try {
        await action()
        if (typeof ctx.refresh === 'function') await ctx.refresh()
        const loaded = await load()
        if (loaded && typeof ctx.notify === 'function') ctx.notify(success || '已保存')
        return loaded
      } catch (error) {
        const message = errorText(error)
        // Refresh after a conflict so the retry carries the current revision or
        // shows the newly created name. Keep the original message visible.
        try { await load() } catch { /* keep the write error */ }
        view.error = message
        return false
      } finally {
        view.busy = false
        render()
      }
    }

    function renderMain() {
      ctx.onProfilesList?.()
      const state = view.state
      container.replaceChildren()
      container.append(el('p', '保存会记录修订与来源。新执行按执行配置的角色读取当前提示词，已开始的执行继续使用当时的快照。', 'subtle'))
      if (view.busy) container.append(el('p', '正在保存…', 'subtle'))
      if (view.error) container.append(el('p', view.error, 'problem'))
      if (!view.loaded) {
        const retry = button('重试读取', () => load(), 'primary')
        container.append(retry)
        return
      }
      container.append(profilesBlock(state))
      container.append(presetsBlock(state))
      container.append(rolesBlock(state))
      container.append(routingBlock(state))
      container.append(historyBlock(state))
    }

    function profilesBlock(state) {
      const box = el('article', null, 'plugin')
      box.append(el('h3', '执行配置'))
      const intro = el('div', null, 'actions')
      intro.append(button('新建执行配置', () => {
        view.error = ''
        view.mode = {kind: 'profile', draft: profileDraft(null, 'create', state)}
        render()
      }, 'primary'))
      box.append(intro)
      if (!state.profiles.length) box.append(el('p', '暂无执行配置，可新建。', 'empty-inline'))
      for (const profile of state.profiles) {
        const card = el('div', null, 'team-row')
        const head = el('div', null, 'rowline')
        head.append(el('strong', profileName(profile)))
        head.append(el('span', Number.isSafeInteger(profile.revision) ? '修订 ' + profile.revision : '修订未记录', 'mono subtle'))
        card.append(head)
        card.append(facts([
          ['配置 ID', profile.id],
          ['适配器', profile.adapter || '未设置'],
          ['模型 / 思考', [profile.model, profile.effort].filter(Boolean).join(' · ') || '沿用 Harness 默认'],
          ['权限', profile.permissionMode === 'read-only' ? '只读' : profile.permissionMode === 'workspace-write' ? '允许工作区内修改' : '沿用项目默认'],
          ['审批方式', approvalLabel(profile)],
          ['Git 隔离', isolationLabel(profile.isolation)],
          ['超时', Number.isFinite(profile.timeoutMs) ? profile.timeoutMs + ' ms' : '未设置'],
          ['并发', Number.isFinite(profile.maxConcurrency) ? profile.maxConcurrency + ' 个' : '未设置'],
          ['实际执行目录', profile.workdir
            ? (profile.isolation === 'shared-readonly' ? '共享只读项目根内的 ' : '独立工作树内的 ') + profile.workdir
            : profile.isolation === 'shared-readonly' ? '共享只读项目根（默认）' : '独立工作树根（默认）'],
          ['Git 工作树', profile.isolation === 'shared-readonly'
            ? '符合条件时直接读取项目根；否则按项目策略降级为独立工作树'
            : '每次执行创建独立工作树；上面的目录相对它定位'],
          ['角色', profile.roleId ? roleName(state, profile.roleId) : '默认开发 Worker']
        ]))
        const actions = el('div', null, 'actions')
        actions.append(button('编辑', () => {
          view.error = ''
          view.mode = {kind: 'profile', draft: profileDraft(profile, 'edit', state)}
          render()
        }))
        actions.append(button('复制', () => {
          view.error = ''
          view.mode = {kind: 'profile', draft: profileDraft(profile, 'copy', state)}
          render()
        }))
        actions.append(button('保存为共享预设', () => {
          view.error = ''
          view.mode = {kind: 'preset-save', profile, draft: presetDraft(profile, state)}
          render()
        }))
        card.append(actions)
        box.append(card)
      }
      return box
    }

    function presetsBlock(state) {
      const box = el('article', null, 'plugin')
      box.append(el('h3', '本机共享预设'))
      box.append(el('p', '点执行配置上的「保存为共享预设」后写入本机共享位置。其他项目可选用为独立本地配置，后续各自编辑互不影响。', 'subtle'))
      box.append(el('p', '预设只带走模型、思考等级、权限、审批方式、超时、并发、相对工作目录、角色引用和适配器布尔选项；密钥、账户凭据、用户目录、可执行路径等本机私有值不导出。相对工作目录按目标项目自己的独立工作树解析。账号使用目标项目适配器的正常账号引用。', 'subtle'))
      if (state.presetError) box.append(el('p', '共享预设不可读取 · ' + state.presetError, 'problem'))
      if (Number.isSafeInteger(state.presetRevision) && state.presetRevision > 0) {
        box.append(el('p', '共享存储修订 ' + state.presetRevision + '，仅在保存时更新。', 'mono subtle'))
      }
      if (!state.presets.length) {
        if (!state.presetError) box.append(el('p', '暂无共享预设。保存后其他项目会在此看到。', 'empty-inline'))
      }
      for (const preset of state.presets) {
        const card = el('div', null, 'team-row')
        const head = el('div', null, 'rowline')
        head.append(el('strong', preset.name || preset.id))
        head.append(el('span', Number.isSafeInteger(preset.revision) ? '修订 ' + preset.revision : '修订未记录', 'mono subtle'))
        card.append(head)
        card.append(facts([
          ['预设 ID', preset.id],
          ['适配器', preset.adapter || '未设置'],
          ['模型 / 思考', [preset.model, preset.effort].filter(Boolean).join(' · ') || '沿用 Harness 默认'],
          ['权限', preset.permissionMode === 'read-only' ? '只读' : preset.permissionMode === 'workspace-write' ? '允许工作区内修改' : '随目标项目上限'],
          ['审批方式', approvalReviewer(preset) === 'auto_review' ? 'Codex 帮我批准（消耗少量 GPT 额度）' : '调度审批'],
          ['Git 隔离', isolationLabel(preset.isolation)],
          ['实际执行目录', preset.workdir
            ? (preset.isolation === 'shared-readonly' ? '目标共享只读项目根内的 ' : '目标独立工作树内的 ') + preset.workdir
            : preset.isolation === 'shared-readonly' ? '目标共享只读项目根（默认）' : '目标独立工作树根（默认）'],
          ['角色', preset.roleId ? roleName(state, preset.roleId) : '默认开发 Worker'],
          ['来源项目', preset.sourceProject || '未记录'],
          ['保存时间', clock(preset.updatedAt)]
        ]))
        const actions = el('div', null, 'actions')
        actions.append(button('选用为本地配置', () => {
          view.error = ''
          view.mode = {kind: 'preset-adopt', preset, draft: adoptionDraft(preset, state)}
          render()
        }, 'primary'))
        card.append(actions)
        box.append(card)
      }
      return box
    }

    function rolesBlock(state) {
      const box = el('article', null, 'plugin')
      box.append(el('h3', '角色提示词'))
      box.append(el('p', '内置总控、开发、文档、审查和 Git 角色；执行配置未指定角色时按开发 Worker 注入。', 'subtle'))
      for (const role of state.roles) {
        const card = el('div', null, 'team-row')
        const head = el('div', null, 'rowline')
        head.append(el('strong', role.title || role.id))
        head.append(el('span', '修订 ' + (role.revision || 0), 'mono subtle'))
        card.append(head)
        card.append(facts([['角色 ID', role.id], ['来源', role.source || '—']]))
        const details = el('details')
        details.append(el('summary', '查看提示词'), el('pre', role.prompt || '（空）'))
        card.append(details)
        const actions = el('div', null, 'actions')
        actions.append(button('编辑提示词', () => {
          view.error = ''
          view.mode = {kind: 'role', role}
          render()
        }))
        card.append(actions)
        box.append(card)
      }
      return box
    }

    function routingBlock(state) {
      const box = el('article', null, 'plugin')
      box.append(el('h3', '路由规则与推荐'))
      const fallback = profileById(state, view.defaultProfileId)
      box.append(facts([['默认执行配置', fallback ? profileName(fallback) : (view.defaultProfileId || '未设置')]]))
      if (!state.rules.length) box.append(el('p', '暂无路由规则，未命中时使用默认执行配置。', 'empty-inline'))
      for (const rule of state.rules) {
        const card = el('div', null, 'team-row')
        const head = el('div', null, 'rowline')
        head.append(el('strong', rule.name || rule.id))
        head.append(el('span', rule.enabled !== false ? '已启用' : '已停用', 'badge ' + (rule.enabled !== false ? 'running' : 'cancelled')))
        card.append(head)
        const when = [
          rule.roleId ? '角色 ' + roleName(state, rule.roleId) : '',
          list(rule.keywords).length ? '关键词 ' + rule.keywords.join('、') : ''
        ].filter(Boolean).join(' · ') || '无匹配条件'
        card.append(el('p', when + ' → ' + profileNameById(rule.profileId), 'text'))
        box.append(card)
      }
      const actions = el('div', null, 'actions')
      actions.append(button('编辑规则', () => {
        view.error = ''
        view.mode = {kind: 'routing', rules: state.rules.map(rule => Object.assign({}, rule)), defaultProfileId: view.defaultProfileId}
        render()
      }, 'primary'))
      box.append(actions)
      box.append(previewBlock(state))
      return box
    }

    function previewBlock(state) {
      const box = el('section', null, 'section')
      box.append(el('h3', '推荐预览'))
      const title = field('任务标题', 'input')
      const role = field('角色', 'select')
      role.control.add(new Option('不指定角色', ''))
      for (const item of state.roles) role.control.add(new Option(item.title || item.id, item.id))
      const override = field('手动覆盖', 'select')
      override.control.add(new Option('按规则推荐', ''))
      for (const profile of enabledProfiles(state)) override.control.add(new Option(profileName(profile), profile.id))
      const output = el('div', null, 'subtle')
      output.setAttribute('role', 'status')
      const run = button('预览推荐', () => {
        output.replaceChildren()
        try {
          const result = recommend(state, {
            title: title.control.value,
            roleId: role.control.value,
            defaultProfileId: view.defaultProfileId,
            overrideProfileId: override.control.value
          })
          const selected = profileById(state, result.profileId)
          output.append(el('p', selected ? '推荐 · ' + profileName(selected) : '没有可用配置', 'text'))
          output.append(el('p', result.reason, 'subtle'))
        } catch (error) {
          output.append(el('p', errorText(error), 'problem'))
        }
      }, 'primary')
      box.append(title.wrap, role.wrap, override.wrap, run, output)
      return box
    }

    function historyBlock(state) {
      const box = el('article', null, 'plugin')
      box.append(el('h3', '修订记录'))
      if (!state.history.length) {
        box.append(el('p', '保存后会记录角色、路由和执行配置的修订与来源。', 'empty-inline'))
        return box
      }
      for (const entry of state.history.slice(0, 20)) {
        const card = el('div', null, 'team-row')
        const head = el('div', null, 'rowline')
        head.append(el('strong', kindLabel(entry.kind) + ' · ' + (entry.title || entry.id)))
        head.append(el('span', '修订 ' + (entry.revision || 0), 'mono subtle'))
        card.append(head)
        card.append(el('p', [entry.source, clock(entry.at)].filter(Boolean).join(' · '), 'subtle'))
        const details = el('details')
        details.append(el('summary', '查看本次内容'))
        if (entry.kind === 'role') details.append(el('pre', entry.prompt || '（空）'))
        else if (entry.kind === 'routing') {
          const lines = list(entry.rules).map(rule => {
            const when = [rule.roleId ? '角色 ' + roleName(state, rule.roleId) : '',
              list(rule.keywords).length ? '关键词 ' + rule.keywords.join('、') : ''].filter(Boolean).join(' · ')
            return (rule.name || rule.id) + ' · ' + when + ' → ' + profileNameById(rule.profileId) +
              (rule.enabled === false ? '（停用）' : '')
          })
          details.append(el('pre', lines.join('\n') || '（无规则）'))
          if (entry.defaultProfileId) details.append(el('p', '默认执行配置 · ' + profileNameById(entry.defaultProfileId), 'subtle'))
        } else {
          details.append(el('pre', JSON.stringify(entry.profile || {}, null, 2)))
        }
        card.append(details)
        box.append(card)
      }
      return box
    }

    function renderEditor() {
      container.replaceChildren()
      if (view.busy) container.append(el('p', '正在保存…', 'subtle'))
      if (view.error) container.append(el('p', view.error, 'problem'))
      if (view.mode.kind === 'profile') renderProfileEditor(view.mode)
      else if (view.mode.kind === 'preset-save') renderPresetSaveEditor(view.mode)
      else if (view.mode.kind === 'preset-adopt') renderPresetAdoptEditor(view.mode)
      else if (view.mode.kind === 'role') renderRoleEditor(view.mode)
      else renderRoutingEditor(view.mode)
    }

    function renderProfileEditor(mode) {
      const draft = mode.draft
      const editing = draft.mode === 'edit'
      let idField = null
      if (editing) container.append(facts([['配置 ID', draft.id || '—'], ['当前修订', Number.isSafeInteger(draft.expectedRevision) ? draft.expectedRevision : '未记录']]))
      else {
        idField = field('配置 ID', 'input', draft.id || '')
        container.append(idField.wrap)
      }
      const name = field('配置名称', 'input', draft.name || '')
      name.control.required = true
      const adapter = el('select')
      const plugins = list(view.state.plugins)
      for (const plugin of plugins) {
        adapter.add(new Option((plugin.title || plugin.id) + (plugin.enabled === false ? '（未启用）' : ''), plugin.id))
      }
      if (draft.adapter && !plugins.some(plugin => plugin.id === draft.adapter)) {
        adapter.add(new Option(draft.adapter + '（当前配置）', draft.adapter))
      }
      const firstPlugin = plugins.find(plugin => plugin.enabled !== false)
      adapter.value = draft.adapter || (firstPlugin ? firstPlugin.id : '')
      const model = field('模型', 'input', draft.model || '')
      const effort = field('思考等级', 'input', draft.effort || '')
      model.control.placeholder = '选择或手动输入，留空沿用默认'
      effort.control.placeholder = '选择或手动输入，留空沿用默认'
      bindSuggestions(adapter,model.control,effort.control,'profile',()=>view.state)
      const workdir = field('工作目录（相对独立工作树）', 'input', draft.workdir || '')
      workdir.control.placeholder = '留空使用工作树根，如 src'
      const isolation = field('Git 隔离策略', 'select')
      isolation.control.add(new Option('沿用项目策略（默认，旧配置）', 'inherit'))
      isolation.control.add(new Option('独立 Git 工作树', 'worktree'))
      isolation.control.add(new Option('共享只读项目根', 'shared-readonly'))
      isolation.control.value = ['inherit', 'worktree', 'shared-readonly'].includes(draft.isolation)
        ? draft.isolation : 'inherit'
      const permission = field('执行权限', 'select')
      permission.control.add(new Option('允许工作区内修改', 'workspace-write'))
      permission.control.add(new Option('只读', 'read-only'))
      permission.control.value = draft.permissionMode === 'read-only' ? 'read-only' : 'workspace-write'
      const approval = field('审批方式', 'select')
      approval.control.add(new Option('调度审批（默认）', 'user'))
      const codexAuto = new Option('Codex 帮我批准（消耗少量 GPT 额度）', 'auto_review')
      approval.control.add(codexAuto)
      const acpAuto = approvalReviewer(draft) === 'acp_auto' ? new Option(approvalLabel(draft), 'acp_auto') : null
      if (acpAuto) approval.control.add(acpAuto)
      approval.control.value = approvalReviewer(draft)
      const approvalNote = el('p', '', 'subtle')
      const syncApproval = () => {
        const current = {adapter: adapter.value, permissionMode: permission.control.value, acpMode: draft.acpMode}
        const codexAllowed = supportsAutoApproval(current)
        const acpAllowed = Boolean(acpAuto) && current.adapter === 'acp'
        codexAuto.disabled = !codexAllowed
        if (acpAuto) {
          acpAuto.disabled = !acpAllowed
          acpAuto.hidden = !acpAllowed
          if (acpAllowed) acpAuto.text = approvalLabel(current)
        }
        if ((approval.control.value === 'auto_review' && !codexAllowed) ||
            (approval.control.value === 'acp_auto' && !acpAllowed)) approval.control.value = 'user'
        const allowed = codexAllowed || acpAllowed
        approval.control.disabled = view.busy || !allowed
        approvalNote.hidden = view.busy || allowed
        approvalNote.textContent = allowed ? ''
          : adapter.value !== 'codex' ? '「Codex 帮我批准」仅适用于原生 Codex，当前配置使用调度审批。'
          : '只读配置不能使用「Codex 帮我批准」，当前配置使用调度审批。'
      }
      adapter.addEventListener('change', syncApproval)
      permission.control.addEventListener('change', syncApproval)
      syncApproval()
      const timeout = field('超时（毫秒）', 'input', Number.isFinite(draft.timeoutMs) ? draft.timeoutMs : '')
      Object.assign(timeout.control, {type: 'number', min: '1'})
      const concurrency = field('最大并发', 'input', Number.isFinite(draft.maxConcurrency) ? draft.maxConcurrency : '')
      Object.assign(concurrency.control, {type: 'number', min: '1', max: '8'})
      const role = field('角色', 'select')
      role.control.add(new Option('默认开发 Worker', ''))
      for (const item of view.state.roles) role.control.add(new Option(item.title || item.id, item.id))
      role.control.value = draft.roleId || ''
      container.append(name.wrap, labeled('适配器', adapter), model.wrap, effort.wrap, workdir.wrap, isolation.wrap, permission.wrap,
        approval.wrap, approvalNote, timeout.wrap, concurrency.wrap, role.wrap)
      container.append(el('p', '工作目录须为独立 Git 工作树内已存在的相对子目录（通常是已提交的目录）；留空沿用工作树根。' +
        '绝对路径、越界路径、Git/调度元数据目录和指向工作树外的目录联接会被拒绝。', 'subtle'))
      container.append(el('p', '「沿用项目策略」读取项目运行策略；「共享只读项目根」只对普通、只读且适配器声明 read-only 的干净已提交项目生效。' +
        '可写、角色审查/Git、文档、流程派生和工作树继承仍使用独立工作树。', 'subtle'))
      container.append(el('p', '账户凭据由 Harness 管理，此表单不读取或保存密钥。修改只影响之后的执行。', 'subtle'))
      const actions = el('div', null, 'actions')
      actions.append(button('保存执行配置', async () => {
        const payload = profilePayload(Object.assign({}, draft, {
          id: idField ? idField.control.value.trim() : draft.id,
          name: name.control.value.trim(),
          adapter: adapter.value,
          model: model.control.value.trim(),
          effort: effort.control.value.trim(),
          workdir: workdir.control.value.trim(),
          isolation: isolation.control.value,
          permissionMode: permission.control.value,
          approvalsReviewer: approval.control.value,
          timeoutMs: timeout.control.value,
          maxConcurrency: concurrency.control.value,
          roleId: role.control.value
        }))
        if (!/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(payload.id)) {
          view.error = '请填写有效的配置 ID（字母、数字、下划线或中横线）'
          render()
          return
        }
        if (!payload.name) {
          view.error = '请填写配置名称'
          render()
          return
        }
        if (!payload.adapter) {
          view.error = '请选择适配器'
          render()
          return
        }
        const ok = await perform(() => ctx.call('profile.save', payload), '执行配置已保存')
        if (ok) {
          view.mode = {kind: 'main'}
          render()
        }
      }, 'primary'))
      actions.append(button('取消', () => {
        view.error = ''
        view.mode = {kind: 'main'}
        render()
      }))
      container.append(actions)
    }

    function renderPresetSaveEditor(mode) {
      const state = view.state
      const profile = profileById(state, mode.profile && mode.profile.id) || mode.profile
      const draft = presetDraft(profile, state, mode.draft || {})
      const id = field('共享预设 ID', 'input', draft.id)
      const name = field('共享预设名称', 'input', draft.name)
      container.append(facts([
        ['来源配置', profileName(profile)],
        ['来源项目', '当前项目'],
        ['当前共享修订', draft.existing ? String(draft.currentRevision) : '0（新建）']
      ]), id.wrap, name.wrap)
      container.append(el('p', '保存后只写入可移植字段：模型、思考等级、权限、审批方式、超时、并发、相对工作目录、角色引用和适配器布尔选项。相对工作目录只在目标项目独立工作树内解析；密钥、账户凭据、用户目录、绝对可执行路径和其他适配器私有字符串不会导出。', 'subtle'))
      if (draft.existing) {
        container.append(el('p', '将更新共享预设「' + (draft.name || draft.id) + '」的当前修订 ' + draft.currentRevision + '。若另一个窗口已修改，保存会中止并显示当前修订。', 'subtle'))
      } else {
        container.append(el('p', '新建共享预设使用修订 0；同名冲突会在保存时显示。', 'subtle'))
      }
      const actions = el('div', null, 'actions')
      actions.append(button('保存共享预设', async () => {
        const payload = presetSavePayload(profile, state, {id: id.control.value, name: name.control.value})
        if (!/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(payload.id)) {
          view.error = '请填写有效的共享预设 ID（字母、数字、下划线或中横线）'
          render()
          return
        }
        if (!payload.name) {
          view.error = '请填写共享预设名称'
          render()
          return
        }
        const ok = await perform(() => ctx.call('presets.save', payload), '共享预设已保存')
        if (ok) {
          view.mode = {kind: 'main'}
          render()
        }
      }, 'primary'))
      actions.append(button('取消', () => {
        view.error = ''
        view.mode = {kind: 'main'}
        render()
      }))
      container.append(actions)
    }

    function renderPresetAdoptEditor(mode) {
      const state = view.state
      const preset = presetById(state, mode.preset && mode.preset.id) || mode.preset
      const draft = adoptionDraft(preset, state, mode.draft || {})
      const id = field('本地配置 ID', 'input', draft.id)
      const name = field('本地配置名称', 'input', draft.name)
      container.append(facts([
        ['共享预设', preset.name || preset.id],
        ['共享修订', Number.isSafeInteger(preset.revision) ? String(preset.revision) : '未记录'],
        ['适配器', preset.adapter || '未设置'],
        ['模型 / 思考', [preset.model, preset.effort].filter(Boolean).join(' · ') || '沿用 Harness 默认'],
        ['权限', preset.permissionMode === 'read-only' ? '只读' : preset.permissionMode === 'workspace-write' ? '允许工作区内修改' : '随目标项目上限'],
        ['审批方式', approvalReviewer(preset) === 'auto_review' ? 'Codex 帮我批准（消耗少量 GPT 额度）' : '调度审批'],
        ['实际执行目录', preset.workdir ? '目标独立工作树内的 ' + preset.workdir : '目标独立工作树根（默认）'],
        ['角色', preset.roleId ? roleName(state, preset.roleId) : '默认开发 Worker'],
        ['来源项目', preset.sourceProject || '未记录']
      ]), id.wrap, name.wrap)
      container.append(el('p', '选用后会在当前项目创建独立配置，后续编辑不会影响共享预设或其他项目。相对工作目录会保留，并在本项目自己的独立工作树内解析。凭据和本机账号不会复制，执行时使用当前项目适配器的正常账号引用。', 'subtle'))
      if (view.projectPermission === 'read-only') {
        container.append(el('p', '当前项目权限上限为只读；无论预设自身权限如何，实际执行仍不会超过只读。', 'problem'))
      }
      const actions = el('div', null, 'actions')
      actions.append(button('选用为本地配置', async () => {
        const payload = adoptionPayload(preset, state, {id: id.control.value, name: name.control.value})
        if (!/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(payload.id)) {
          view.error = '请填写有效的本地配置 ID（字母、数字、下划线或中横线）'
          render()
          return
        }
        if (!payload.name) {
          view.error = '请填写本地配置名称'
          render()
          return
        }
        const ok = await perform(() => ctx.call('profile.adoptGlobal', payload), '已选用共享预设为本地配置')
        if (ok) {
          view.mode = {kind: 'main'}
          render()
        }
      }, 'primary'))
      actions.append(button('取消', () => {
        view.error = ''
        view.mode = {kind: 'main'}
        render()
      }))
      container.append(actions)
    }

    function renderRoleEditor(mode) {
      const role = mode.role
      const title = field('角色名称', 'input', role.title || '')
      const prompt = field('角色提示词', 'textarea', role.prompt || '')
      prompt.control.rows = 14
      container.append(facts([['角色 ID', role.id], ['当前修订', role.revision || 0], ['来源', role.source || '—']]),
        title.wrap, prompt.wrap)
      const actions = el('div', null, 'actions')
      actions.append(button('保存提示词', async () => {
        const value = prompt.control.value.trim()
        if (!value) {
          view.error = '需要填写角色提示词'
          render()
          return
        }
        const ok = await perform(() => ctx.call('role.save', {
          id: role.id,
          title: title.control.value.trim(),
          prompt: value,
          expectedRevision: Number.isSafeInteger(role.revision) ? role.revision : 0,
          source: '看板'
        }), '角色提示词已保存')
        if (ok) {
          view.mode = {kind: 'main'}
          render()
        }
      }, 'primary'))
      actions.append(button('取消', () => {
        view.error = ''
        view.mode = {kind: 'main'}
        render()
      }))
      container.append(actions)
    }

    function renderRoutingEditor(mode) {
      const state = view.state
      const profiles = enabledProfiles(state)
      container.append(el('p', '规则先按标题或说明关键词匹配，再按角色匹配；未命中时使用默认执行配置。每条规则只能选择已启用的执行配置。', 'subtle'))
      const rows = []
      const captureRows = () => {
        for (const row of rows) {
          row.rule.roleId = row.role.value
          row.rule.keywords = splitKeywords(row.keywords.value)
          row.rule.profileId = row.profile.value
          row.rule.enabled = row.enabled.checked
        }
      }
      for (let index = 0; index < mode.rules.length; index += 1) {
        const rule = mode.rules[index]
        const card = el('div', null, 'team-row')
        const head = el('div', null, 'rowline')
        head.append(el('strong', rule.name || '规则 ' + (index + 1)))
        head.append(button('移除', () => {
          captureRows()
          mode.rules.splice(index, 1)
          render()
        }))
        card.append(head)
        const role = el('select')
        role.add(new Option('不限角色', ''))
        for (const item of state.roles) role.add(new Option(item.title || item.id, item.id))
        role.value = rule.roleId || ''
        const keywords = el('input')
        keywords.value = list(rule.keywords).join('、')
        keywords.placeholder = '用逗号或顿号分隔，如 文档、README'
        const profile = el('select')
        if (rule.profileId && !profiles.some(item => item.id === rule.profileId)) {
          profile.add(new Option(profileNameById(rule.profileId) + '（未启用）', rule.profileId))
        }
        for (const item of profiles) profile.add(new Option(profileName(item), item.id))
        profile.value = rule.profileId || (profiles[0] ? profiles[0].id : '')
        const enabledBox = el('input')
        enabledBox.type = 'checkbox'
        enabledBox.checked = rule.enabled !== false
        const enabledLabel = el('label')
        enabledLabel.append(enabledBox, doc.createTextNode(' 启用'))
        card.append(labeled('角色', role), labeled('标题或说明关键词', keywords), labeled('执行配置', profile), enabledLabel)
        container.append(card)
        rows.push({rule, role, keywords, profile, enabled: enabledBox})
      }
      const add = button('添加规则', () => {
        captureRows()
        mode.rules.push({
          id: 'route-' + Date.now().toString(36) + '-' + mode.rules.length,
          name: '规则 ' + (mode.rules.length + 1),
          roleId: '',
          keywords: [],
          profileId: profiles[0] ? profiles[0].id : '',
          enabled: true,
          priority: 0
        })
        render()
      })
      container.append(add)
      const defaultSelect = el('select')
      if (mode.defaultProfileId && !profiles.some(item => item.id === mode.defaultProfileId)) {
        defaultSelect.add(new Option(profileNameById(mode.defaultProfileId) + '（未启用）', mode.defaultProfileId))
      }
      for (const item of profiles) defaultSelect.add(new Option(profileName(item), item.id))
      defaultSelect.value = mode.defaultProfileId || (profiles[0] ? profiles[0].id : '')
      container.append(labeled('默认执行配置', defaultSelect))
      const actions = el('div', null, 'actions')
      actions.append(button('保存路由规则', async () => {
        const rules = rows.map(row => ({
          id: row.rule.id,
          name: row.rule.name,
          roleId: row.role.value,
          keywords: splitKeywords(row.keywords.value),
          profileId: row.profile.value,
          enabled: row.enabled.checked,
          priority: row.rule.priority || 0
        }))
        const chosenDefault = defaultSelect.value
        if (rules.some(rule => !rule.profileId)) {
          view.error = '每条规则都需要选择已启用的执行配置'
          render()
          return
        }
        if (rules.some(rule => !profiles.some(profile => profile.id === rule.profileId))) {
          view.error = '路由规则只能引用已启用的执行配置'
          render()
          return
        }
        if (rules.some(rule => !rule.roleId && !rule.keywords.length)) {
          view.error = '每条规则需要指定角色或标题/说明关键词'
          render()
          return
        }
        if (chosenDefault && !profiles.some(profile => profile.id === chosenDefault)) {
          view.error = '默认执行配置需要保持启用'
          render()
          return
        }
        const expectedRevision = routingRevision(state)
        const ok = await perform(() => ctx.call('routing.save',
          rulesPayload(rules, chosenDefault, expectedRevision)), '路由规则已保存')
        if (ok) {
          if (chosenDefault) view.defaultProfileId = chosenDefault
          view.mode = {kind: 'main'}
          render()
        }
      }, 'primary'))
      actions.append(button('取消', () => {
        view.error = ''
        view.mode = {kind: 'main'}
        render()
      }))
      container.append(actions)
    }

    void load()
    return {reload: load}
  }

  root.boardProfiles = {
    openProfiles,
    bindSuggestions,
    profileOptions,
    recommend,
    sanitizeState,
    safePreset,
    enabledProfiles,
    isolationLabel,
    approvalReviewer,
    supportsAutoApproval,
    profileDraft,
    profilePayload,
    presetDraft,
    presetSavePayload,
    adoptionDraft,
    adoptionPayload,
    uniquePresetId,
    uniqueLocalId,
    rulesPayload,
    routingRevision,
    splitKeywords
  }
})(typeof window === 'undefined' ? globalThis : window)
