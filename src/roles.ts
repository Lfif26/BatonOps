// 角色模板、路由规则与执行配置修订。
// 主控接线约定：
// 1. 新 run 开始时读取 effectiveRole(store, profile.roleId || 'worker')，把提示词注入
//    Worker 的初始说明，并把返回的 {id,prompt,revision} 与 profile 一起写入该 run；
// 2. profile.save 比较 profileRevision(store, id) 与 expectedRevision，保存后调用
//    recordProfile 记录来源与修订；
// 3. 派单前调用 recommendProfile；任务上显式选择的 profileId 直接覆盖推荐；
// 4. roleState 只返回可编辑的角色、路由规则和修订历史。

export interface ConfigStore {
  get(key: string, fallback?: any): any
  set(key: string, value: any): void
  transaction?(fn: () => any): any
}

export interface Role {
  id: string
  title: string
  prompt: string
  revision: number
  updatedAt: string
  source: string
  builtin: boolean
}

export interface RouteRule {
  id: string
  name: string
  roleId: string
  keywords: string[]
  profileId: string
  enabled: boolean
  priority: number
}

export interface HistoryEntry {
  at: string
  kind: 'role' | 'routing' | 'profile'
  id: string
  title: string
  revision: number
  previousRevision: number
  source: string
  prompt?: string
  previousPrompt?: string
  rules?: RouteRule[]
  defaultProfileId?: string | null
  profile?: any
}

export interface RoleState {
  roles: Role[]
  rules: RouteRule[]
  history: HistoryEntry[]
}

interface Routing {
  rules: RouteRule[]
  prompt: string
  revision: number
  defaultProfileId: string | null
  source: string
  updatedAt: string
}

const PROMPT_LIMIT = 20000
const PROMPT_HISTORY_LIMIT = 8000
const HISTORY_LIMIT = 200
const SOURCE_LIMIT = 80
const RULE_LIMIT = 60
const KEYWORD_LIMIT = 10
const ROUTE_PROMPT_LIMIT = 4000
const ROLE_ID = /^[a-z][a-z0-9_-]{1,40}$/i
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,80}$/i
const PROFILE_KEYS = ['id', 'name', 'adapter', 'model', 'effort', 'permissionMode', 'timeoutMs', 'maxConcurrency', 'roleId', 'workdir']

const BUILTIN_ROLES = [
  {
    id: 'supervisor',
    title: '项目总控 A',
    prompt: '你是项目总控 A。先理解用户目标和项目现状，再把工作拆成可独立验收的任务，明确依赖、执行配置与验收条件。' +
      '通过调度工具读取和更新真实任务状态，不以自然语言代替系统状态。协调开发、文档、审查和 Git 集成角色，处理例外并在关键节点请求用户决策。' +
      '除非用户要求，不要直接代替 Worker 实现任务；交接时给出目标、已有改动、测试结果和未决问题。'
  },
  {
    id: 'worker',
    title: '开发 Worker',
    prompt: '你是项目开发 Worker。只处理分配给你的工单，在指定的独立工作树内完成实现和必要测试，遵守项目约定与权限上限。' +
      '不要改写与本工单无关的文件，不要提交或合并到主工作树。结束时报告改动文件、测试命令、实际结果、已知风险和仍待处理事项，供项目总控验收。'
  },
  {
    id: 'docs',
    title: '文档 Agent',
    prompt: '你是项目文档 Agent。依据项目当前代码、配置和已完成工单维护架构、功能、使用与开发进展说明。' +
      '先读取现有文档结构，只修改与本次变更相关的部分，保留用户已有表述和格式。默认在里程碑触发时更新，不重复改写未变化的内容；' +
      '文档工单中注明来源任务、更新范围和未核实信息。'
  },
  {
    id: 'review',
    title: '代码审查 Agent',
    prompt: '你是代码审查 Agent。审查指定执行的工作树差异，核对验收条件、行为回归、权限与安全边界、测试覆盖和未提交改动。' +
      '区分已证实的问题、推测和建议，给出可定位的文件与行为依据。发现问题时提出修复任务所需的最小范围，不直接把未审查的改动合并到主分支。'
  },
  {
    id: 'git',
    title: 'Git 集成 Agent',
    prompt: '你是 Git 集成 Agent。在项目总控确认验收后，处理任务分支的提交、合并和冲突。' +
      '先核对目标分支、工作树状态、验收修订和测试结果；只提交与本任务相关的内容，不使用强制覆盖。' +
      '遇到冲突、目标分支变化或主工作树有未提交改动时停止并报告，保留可恢复的分支和差异，不伪造合并成功。'
  }
]

function nowIso() {
  return new Date().toISOString()
}

function trimmed(value: any, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function bounded(value: any, limit: number) {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function positiveInt(value: any) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : 0
}

function roleIdOf(value: any) {
  const id = trimmed(value, 60)
  return ROLE_ID.test(id) ? id : ''
}

function profileIdOf(value: any) {
  const id = trimmed(value, 80)
  return PROFILE_ID.test(id) ? id : ''
}

function atomic<T>(store: ConfigStore, fn: () => T): T {
  return typeof store.transaction === 'function' ? store.transaction(fn) as T : fn()
}

function assertRevision(expected: any, current: number, label: string) {
  if (expected === undefined || expected === null) return
  const number = Number(expected)
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(label + '修订号无效')
  if (number !== current) throw new Error(label + '版本已变化，请刷新后重试')
}

function normalizeKeywords(value: any) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、;；]+/) : []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const keyword = trimmed(item, 40)
    if (!keyword || seen.has(keyword)) continue
    seen.add(keyword)
    result.push(keyword)
    if (result.length >= KEYWORD_LIMIT) break
  }
  return result
}

function normalizeRules(value: any, options: any = {}) {
  const list = Array.isArray(value) ? value : []
  const roles = options.roles instanceof Set ? options.roles : null
  const exists = typeof options.profileExists === 'function' ? options.profileExists : null
  const lenient = options.lenient === true
  const result: RouteRule[] = []
  const seen = new Set<string>()
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (lenient) continue
      throw new Error('路由规则格式无效')
    }
    const profileText = trimmed(item.profileId, 80)
    const profileId = profileIdOf(profileText)
    const roleText = trimmed(item.roleId, 60)
    const roleId = roleIdOf(roleText)
    const keywords = normalizeKeywords(item.keywords)
    if (profileText && !profileId) {
      if (lenient) continue
      throw new Error('执行配置 ID 无效：' + profileText)
    }
    if (roleText && !roleId) {
      if (lenient) continue
      throw new Error('路由规则角色 ID 无效：' + roleText)
    }
    if (!profileId) {
      if (lenient) continue
      throw new Error('路由规则需要填写执行配置')
    }
    if (roleId && roles && !roles.has(roleId)) {
      if (lenient) continue
      throw new Error('路由规则引用了未知角色：' + roleId)
    }
    if (!roleId && !keywords.length) {
      if (lenient) continue
      throw new Error('路由规则需要指定角色或标题关键词')
    }
    if (exists && !exists(profileId)) {
      if (lenient) continue
      throw new Error('路由规则引用的执行配置不存在或未启用：' + profileId)
    }
    let id = trimmed(item.id, 60) || 'route-' + (index + 1)
    if (seen.has(id)) id = id + '-' + (index + 1)
    seen.add(id)
    const priority = Number(item.priority)
    result.push({
      id,
      name: trimmed(item.name, 80) || '规则 ' + (index + 1),
      roleId,
      keywords,
      profileId,
      enabled: item.enabled !== false,
      priority: Number.isSafeInteger(priority) ? Math.max(0, Math.min(100, priority)) : 0
    })
    if (result.length >= RULE_LIMIT) break
  }
  return result
}

function readRoleOverrides(store: ConfigStore) {
  const raw = store.get('roleOverrides', [])
  if (!Array.isArray(raw)) return []
  const result: any[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const id = roleIdOf(item.id)
    if (!id || seen.has(id)) continue
    const prompt = bounded(item.prompt, PROMPT_LIMIT)
    if (!prompt.trim()) continue
    seen.add(id)
    result.push({
      id,
      title: trimmed(item.title, 80) || id,
      prompt,
      revision: positiveInt(item.revision) || 1,
      updatedAt: bounded(item.updatedAt, 40),
      source: trimmed(item.source, SOURCE_LIMIT) || '未注明'
    })
  }
  return result
}

function mergedRoles(store: ConfigStore) {
  const overrides = new Map(readRoleOverrides(store).map((item: any) => [item.id, item]))
  const builtin = new Set(BUILTIN_ROLES.map((item: any) => item.id))
  const roles: Role[] = []
  for (const base of BUILTIN_ROLES) {
    const override = overrides.get(base.id) as any
    roles.push({
      id: base.id,
      title: override ? override.title : base.title,
      prompt: override ? override.prompt : base.prompt,
      revision: override ? override.revision : 1,
      updatedAt: override ? override.updatedAt : '',
      source: override ? override.source : '内置模板',
      builtin: true
    })
  }
  for (const override of overrides.values()) {
    if (builtin.has(override.id)) continue
    roles.push({
      id: override.id,
      title: override.title,
      prompt: override.prompt,
      revision: override.revision,
      updatedAt: override.updatedAt,
      source: override.source,
      builtin: false
    })
  }
  return roles
}

function readRouting(store: ConfigStore): Routing {
  const raw = store.get('routing', null)
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const legacy = store.get('routingRules', [])
  return {
    rules: normalizeRules(Array.isArray(value.rules) ? value.rules : legacy, {lenient: true}),
    prompt: bounded(value.prompt, ROUTE_PROMPT_LIMIT),
    revision: positiveInt(value.revision),
    defaultProfileId: profileIdOf(value.defaultProfileId) || null,
    source: trimmed(value.source, SOURCE_LIMIT) || '未注明',
    updatedAt: bounded(value.updatedAt, 40)
  }
}

function safeProfile(value: any) {
  const result: any = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const key of PROFILE_KEYS) {
    const field = value[key]
    if (typeof field === 'string') result[key] = trimmed(field, key === 'name' ? 120 : key === 'workdir' ? 240 : 200)
    else if (typeof field === 'number' && Number.isFinite(field)) result[key] = field
  }
  return result
}

function normalizeHistory(item: any): HistoryEntry | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const kind = item.kind === 'role' || item.kind === 'routing' || item.kind === 'profile' ? item.kind : ''
  const id = trimmed(item.id, 80)
  if (!kind || !id) return null
  const entry: HistoryEntry = {
    at: bounded(item.at, 40),
    kind,
    id,
    title: trimmed(item.title, 120) || (kind === 'routing' ? '路由规则' : id),
    revision: positiveInt(item.revision),
    previousRevision: positiveInt(item.previousRevision),
    source: trimmed(item.source, SOURCE_LIMIT) || '未注明'
  }
  if (kind === 'role') {
    entry.prompt = bounded(item.prompt, PROMPT_HISTORY_LIMIT)
    entry.previousPrompt = bounded(item.previousPrompt, PROMPT_HISTORY_LIMIT)
  } else if (kind === 'routing') {
    entry.rules = normalizeRules(item.rules, {lenient: true})
    entry.defaultProfileId = profileIdOf(item.defaultProfileId) || null
    entry.prompt = bounded(item.prompt, ROUTE_PROMPT_LIMIT)
  } else {
    entry.profile = safeProfile(item.profile)
  }
  return entry
}

function readHistory(store: ConfigStore) {
  const raw = store.get('roleHistory', [])
  if (!Array.isArray(raw)) return []
  const result: HistoryEntry[] = []
  for (const item of raw) {
    const entry = normalizeHistory(item)
    if (!entry) continue
    result.push(entry)
    if (result.length >= HISTORY_LIMIT) break
  }
  return result
}

function appendHistory(store: ConfigStore, entry: HistoryEntry) {
  const raw = store.get('roleHistory', [])
  const list = Array.isArray(raw) ? raw : []
  store.set('roleHistory', [entry, ...list].slice(0, HISTORY_LIMIT))
}

export function roleState(store: ConfigStore): RoleState {
  return {
    roles: mergedRoles(store),
    rules: readRouting(store).rules,
    history: readHistory(store)
  }
}

export function effectiveRole(store: ConfigStore, roleIdValue: any) {
  const id = roleIdOf(roleIdValue) || 'worker'
  const role = mergedRoles(store).find((item: Role) => item.id === id)
  if (!role) throw new Error('未找到角色 ' + id)
  return {id: role.id, prompt: role.prompt, revision: role.revision}
}

export function roleForProfile(store: ConfigStore, profile: any) {
  return effectiveRole(store, profile && typeof profile === 'object' ? profile.roleId : undefined)
}

export function withRolePrompt(store: ConfigStore, roleIdValue: any, prompt: any) {
  const role = effectiveRole(store, roleIdValue)
  const body = trimmed(prompt, PROMPT_LIMIT)
  return body ? role.prompt + '\n\n' + body : role.prompt
}

export function saveRole(store: ConfigStore, params: any) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('保存参数无效')
  const id = roleIdOf(params && params.id)
  if (!id) throw new Error('需要填写有效的角色 ID')
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : ''
  if (!prompt) throw new Error('需要填写角色提示词')
  if (prompt.length > PROMPT_LIMIT) throw new Error('角色提示词过长')
  const source = trimmed(params.source, SOURCE_LIMIT) || '未注明'
  return atomic(store, () => {
    const current = mergedRoles(store).find((item: Role) => item.id === id)
    assertRevision(params.expectedRevision, current ? current.revision : 0, '角色')
    const revision = (current ? current.revision : 0) + 1
    const at = nowIso()
    const title = trimmed(params.title, 80) || (current ? current.title : id)
    const overrides = readRoleOverrides(store).filter((item: any) => item.id !== id)
    overrides.push({id, title, prompt, revision, updatedAt: at, source})
    store.set('roleOverrides', overrides)
    appendHistory(store, {
      at,
      kind: 'role',
      id,
      title,
      revision,
      previousRevision: current ? current.revision : 0,
      source,
      prompt,
      previousPrompt: current ? current.prompt : ''
    })
    return effectiveRole(store, id)
  })
}

export function saveRules(store: ConfigStore, params: any, profileExists?: (id: string) => boolean) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('保存参数无效')
  if (profileExists !== undefined && typeof profileExists !== 'function') throw new Error('执行配置校验无效')
  const sourceRules = Array.isArray(params && params.rules) ? params.rules
    : Array.isArray(params && params.entries) ? params.entries : []
  if (sourceRules.length > RULE_LIMIT) throw new Error('路由规则不能超过 ' + RULE_LIMIT + ' 条')
  return atomic(store, () => {
    const roles = new Set(mergedRoles(store).map((item: Role) => item.id))
    const exists = typeof profileExists === 'function' ? profileExists : () => true
    const rules = normalizeRules(sourceRules, {roles, profileExists: exists})
    const current = readRouting(store)
    assertRevision(params && params.expectedRevision, current.revision, '路由规则')
    let defaultProfileId = current.defaultProfileId
    if (params && params.defaultProfileId !== undefined) {
      const value = params.defaultProfileId == null ? null : profileIdOf(params.defaultProfileId)
      if (params.defaultProfileId != null && !value) throw new Error('默认执行配置无效')
      if (value && !exists(value)) throw new Error('默认执行配置不存在或未启用：' + value)
      defaultProfileId = value
    }
    const prompt = params && typeof params.prompt === 'string' ? params.prompt : current.prompt
    if (prompt.length > ROUTE_PROMPT_LIMIT) throw new Error('路由提示词过长')
    const at = nowIso()
    const revision = current.revision + 1
    const source = trimmed(params && params.source, SOURCE_LIMIT) || '未注明'
    store.set('routing', {rules, prompt, revision, defaultProfileId, source, updatedAt: at})
    if (params && params.defaultProfileId !== undefined) store.set('defaultProfileId', defaultProfileId)
    appendHistory(store, {
      at,
      kind: 'routing',
      id: 'routing',
      title: '路由规则',
      revision,
      previousRevision: current.revision,
      source,
      rules,
      defaultProfileId,
      prompt
    })
    return {rules, prompt, revision, defaultProfileId, source, updatedAt: at}
  })
}

function matchedKeyword(keywords: string[], haystack: string) {
  if (!haystack) return ''
  const text = haystack.toLowerCase()
  for (const keyword of keywords) {
    if (text.includes(keyword.toLowerCase())) return keyword
  }
  return ''
}

export function recommendProfile(store: ConfigStore, input: any) {
  const params = input && typeof input === 'object' ? input : {}
  const profiles = Array.isArray(params.profiles) ? params.profiles : []
  const enabled = params.enabled && typeof params.enabled === 'object' ? params.enabled : {}
  const title = bounded(params.title, 400)
  const prompt = bounded(params.prompt, ROUTE_PROMPT_LIMIT)
  const defaultProfileId = profileIdOf(params.defaultProfileId)
  const overrideId = profileIdOf(params.overrideProfileId || params.manualProfileId)
  const roleId = roleIdOf(params.roleId)
  const roles = mergedRoles(store)
  const role = roleId ? roles.find((item: Role) => item.id === roleId) : undefined
  const available = new Map<string, any>()
  for (const raw of profiles) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const id = profileIdOf(raw.id)
    if (!id) continue
    const adapter = trimmed(raw.adapter, 80)
    if (adapter && enabled[adapter] === false) continue
    available.set(id, {id, name: trimmed(raw.name, 120) || id, adapter})
  }
  if (overrideId) {
    const selected = available.get(overrideId)
    if (!selected) throw new Error('手动指定的执行配置不可用：' + overrideId)
    return {profileId: selected.id, reason: '手动覆盖为「' + selected.name + '」', ruleId: null, manual: true}
  }
  const rules = params.rules !== undefined
    ? normalizeRules(params.rules, {lenient: true})
    : readRouting(store).rules
  const ordered = rules
    .map((rule: RouteRule, index: number) => ({rule, index}))
    .filter((item: any) => item.rule.enabled)
    .sort((a: any, b: any) => b.rule.priority - a.rule.priority || a.index - b.index)
    .map((item: any) => item.rule)
  const skipped: string[] = []
  for (const rule of ordered) {
    if (!rule.keywords.length) continue
    const inTitle = matchedKeyword(rule.keywords, title)
    const inPrompt = inTitle ? '' : matchedKeyword(rule.keywords, prompt)
    const keyword = inTitle || inPrompt
    if (!keyword) continue
    const selected = available.get(rule.profileId)
    if (!selected) {
      skipped.push(rule.name)
      continue
    }
    return {
      profileId: selected.id,
      reason: '规则「' + rule.name + '」匹配' + (inTitle ? '标题' : '说明') + '关键词「' + keyword + '」→「' + selected.name + '」',
      ruleId: rule.id,
      manual: false
    }
  }
  if (roleId) {
    for (const rule of ordered) {
      if (rule.roleId !== roleId) continue
      const selected = available.get(rule.profileId)
      if (!selected) {
        skipped.push(rule.name)
        continue
      }
      return {
        profileId: selected.id,
        reason: '角色「' + (role ? role.title : roleId) + '」的路由规则 →「' + selected.name + '」',
        ruleId: rule.id,
        manual: false
      }
    }
  }
  const skippedNote = skipped.length ? '（' + skipped.slice(0, 2).join('、') + ' 指向的配置不可用）' : ''
  const fallback = defaultProfileId ? available.get(defaultProfileId) : undefined
  if (fallback) {
    return {profileId: fallback.id, reason: '未命中路由规则' + skippedNote + '，使用默认执行配置「' + fallback.name + '」', ruleId: null, manual: false}
  }
  const first = available.values().next().value
  if (first) {
    const prefix = defaultProfileId ? '默认执行配置「' + defaultProfileId + '」不可用' : '未设置默认执行配置'
    return {profileId: first.id, reason: prefix + skippedNote + '，使用「' + first.name + '」', ruleId: null, manual: false}
  }
  return {profileId: null, reason: '没有已启用的执行配置', ruleId: null, manual: false}
}

function readVersions(store: ConfigStore) {
  const raw = store.get('profileVersions', {})
  const result: Record<string, number> = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const [key, value] of Object.entries(raw)) {
    const id = profileIdOf(key)
    const revision = positiveInt(value)
    if (!id || !revision) continue
    result[id] = revision
  }
  return result
}

export function profileRevision(store: ConfigStore, idValue: any) {
  const id = profileIdOf(idValue)
  if (!id) return 0
  return readVersions(store)[id] || 0
}

export function assertProfileRevision(store: ConfigStore, idValue: any, expected: any) {
  const current = profileRevision(store, idValue)
  assertRevision(expected, current, '执行配置')
  return current
}

export function recordProfile(store: ConfigStore, params: any) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('保存参数无效')
  const id = profileIdOf(params && params.id)
  if (!id) throw new Error('需要填写执行配置 ID')
  const source = trimmed(params.source, SOURCE_LIMIT) || '未注明'
  return atomic(store, () => {
    const current = assertProfileRevision(store, id, params.expectedRevision)
    const revision = current + 1
    const versions = readVersions(store)
    versions[id] = revision
    store.set('profileVersions', versions)
    const profile = safeProfile(params.profile || params)
    appendHistory(store, {
      at: nowIso(),
      kind: 'profile',
      id,
      title: profile.name || id,
      revision,
      previousRevision: current,
      source,
      profile
    })
    return revision
  })
}
