// 项目模块注册与配置。模块目录固定；核心服务只读，可选模块按项目保存开关、
// 执行配置、角色提示词和触发规则。这里只管理配置，不派生“运行成功”等执行状态。

export type TriggerMode = 'manual' | 'milestone' | 'auto' | 'custom'
export type SimpleTrigger = Exclude<TriggerMode, 'custom'>
export type ModuleTrigger = SimpleTrigger | {mode: 'custom'; events: string[]}

export interface ModuleRecord {
  id: string
  title: string
  enabled: boolean
  profileId: string
  prompt: string
  trigger: ModuleTrigger
  revision: number
  kind: 'core' | 'optional'
  core: boolean
  editable: boolean
  state: string
  status: string
  description?: string
}

interface ModuleStore {
  get(key: string, fallback?: any): any
  set(key: string, value: any): void
  transaction?<T>(fn: () => T): T
  event?(type: string, message: string, taskId?: string | null, runId?: string | null, data?: any): any
  profiles?(): any[]
}

export const MODULE_CONFIG_KEY = 'modules'
export const CONFIGURABLE_MODULE_IDS = ['routing', 'watchdog', 'git', 'docs', 'review'] as const
export const TRIGGER_MODES: readonly TriggerMode[] = ['manual', 'milestone', 'auto', 'custom']

export const CUSTOM_TRIGGER_EVENTS = [
  {id: 'task.review', title: '执行进入待验收', description: 'Worker 已结束并产生可检查的结果。'},
  {id: 'task.accepted', title: '任务验收并合并', description: '任务通过验收，改动已集成到项目分支。'},
  {id: 'run.failed', title: '执行失败', description: 'Worker 以失败终态结束。'},
  {id: 'run.cancelled', title: '执行取消', description: 'Worker 被停止或取消。'},
  {id: 'quota.blocked', title: '额度阻塞', description: '执行因额度或频率限制受阻。'},
  {id: 'integration.blocked', title: '集成受阻', description: '验收合并时发现工作树或目标分支冲突。'}
] as const

export const CORE_SERVICES = [
  {id: 'core.store', title: '任务与事件存储', description: '项目级保存任务、执行、事件与审批记录。'},
  {id: 'core.schedule', title: '调度状态管理', description: '维护派发、暂停、收尾和并发名额。'},
  {id: 'core.dispatcher', title: '基础 Dispatcher', description: '按依赖与并发启动、停止受控 Worker。'},
  {id: 'core.adapter', title: '统一 Adapter 接口', description: '连接 Harness 适配器、原生会话和项目工作树。'}
] as const

const DEFINITIONS = [
  {
    id: 'routing',
    title: '智能路由 Agent',
    enabled: false,
    trigger: 'auto' as SimpleTrigger,
    prompt: '你是项目的智能路由角色。根据任务目标、依赖和执行配置选择已有模块与 Worker，说明选择依据；不为任务创建新的工作流节点。'
  },
  {
    id: 'watchdog',
    title: 'Watchdog',
    enabled: true,
    trigger: 'auto' as SimpleTrigger,
    prompt: '你是项目 Watchdog。关注执行健康、超时、失联和额度阻塞，报告可复核的异常与建议；不修改任务记录。'
  },
  {
    id: 'git',
    title: 'Git 集成 Agent',
    enabled: false,
    trigger: 'manual' as SimpleTrigger,
    prompt: '你是 Git 集成角色。检查分支、工作树与验收版本，说明集成或阻塞原因；不绕过总控验收。'
  },
  {
    id: 'docs',
    title: '文档 Agent',
    enabled: false,
    trigger: 'milestone' as SimpleTrigger,
    prompt: '你是项目文档角色。按项目实际内容和文档风格维护架构、使用、进展与决策记录，保留既有结构，避免与其他 Worker 同时改写同一文件。'
  },
  {
    id: 'review',
    title: '代码审查 Agent',
    enabled: true,
    trigger: 'manual' as SimpleTrigger,
    prompt: '你是代码审查角色。按验收条件检查改动、测试和风险，给出可复核的结论；不代替总控验收。'
  }
] as const

const CUSTOM_EVENT_IDS = new Set<string>(CUSTOM_TRIGGER_EVENTS.map((event) => event.id))
const CONFIG_FIELDS = new Set(['id', 'title', 'enabled', 'profileId', 'prompt', 'trigger', 'revision'])
const SAVE_FIELDS = new Set(['id', 'title', 'expectedRevision', 'enabled', 'profileId', 'prompt', 'trigger'])

const isObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function cloneTrigger(trigger: ModuleTrigger): ModuleTrigger {
  return typeof trigger === 'string' ? trigger : {mode: 'custom', events: [...trigger.events]}
}

function normalizeStoredTrigger(value: unknown, fallback: ModuleTrigger): ModuleTrigger {
  try {
    return normalizeTrigger(value)
  } catch {
    return cloneTrigger(fallback)
  }
}

export function normalizeTrigger(value: unknown): ModuleTrigger {
  if (typeof value === 'string') {
    if (value === 'manual' || value === 'milestone' || value === 'auto') return value
    if (value === 'custom') throw new Error('自定义触发需要选择至少一个事件')
    throw new Error('未知触发规则：' + value)
  }
  if (!isObject(value)) throw new Error('触发规则无效')
  for (const key of Object.keys(value)) {
    if (key !== 'mode' && key !== 'events') throw new Error('未知触发配置字段：' + key)
  }
  const mode = value.mode
  if (mode !== 'manual' && mode !== 'milestone' && mode !== 'auto' && mode !== 'custom') {
    throw new Error('未知触发规则：' + String(mode ?? ''))
  }
  if (mode !== 'custom') {
    if (value.events !== undefined) throw new Error('只有自定义触发可以包含事件')
    return mode
  }
  if (!Array.isArray(value.events) || value.events.length === 0) {
    throw new Error('自定义触发至少选择一个事件')
  }
  const events: string[] = []
  for (const event of value.events) {
    if (typeof event !== 'string' || !CUSTOM_EVENT_IDS.has(event)) {
      throw new Error('未知触发事件：' + String(event))
    }
    if (!events.includes(event)) events.push(event)
  }
  return {mode: 'custom', events}
}

function coreRecord(service: (typeof CORE_SERVICES)[number]): ModuleRecord {
  return {
    id: service.id,
    title: service.title,
    enabled: true,
    profileId: '',
    prompt: '',
    trigger: 'auto',
    revision: 0,
    kind: 'core',
    core: true,
    editable: false,
    state: 'fixed',
    status: '固定服务 · 不可关闭',
    description: service.description
  }
}

function optionalRecord(definition: (typeof DEFINITIONS)[number], stored: unknown): ModuleRecord {
  const saved = isObject(stored) ? stored : {}
  const enabled = typeof saved.enabled === 'boolean' ? saved.enabled : definition.enabled
  const profileId = typeof saved.profileId === 'string' ? saved.profileId : ''
  const prompt = typeof saved.prompt === 'string' ? saved.prompt : definition.prompt
  const trigger = normalizeStoredTrigger(saved.trigger, definition.trigger)
  const revision = Number.isSafeInteger(saved.revision) && saved.revision >= 1 ? saved.revision : 1
  return {
    id: definition.id,
    title: definition.title,
    enabled,
    profileId,
    prompt,
    trigger,
    revision,
    kind: 'optional',
    core: false,
    editable: true,
    state: enabled ? 'configured' : 'disabled',
    status: enabled ? '已启用 · 按触发运行' : '已关闭'
  }
}

function readConfig(store: ModuleStore): Record<string, any> {
  let value: unknown
  try {
    value = store.get(MODULE_CONFIG_KEY, {})
  } catch {
    value = {}
  }
  return isObject(value) ? value : {}
}

export function listModules(store: ModuleStore): ModuleRecord[] {
  if (!store || typeof store.get !== 'function') throw new Error('需要项目存储才能读取模块')
  const config = readConfig(store)
  return [
    ...CORE_SERVICES.map(coreRecord),
    ...DEFINITIONS.map((definition) => optionalRecord(definition, config[definition.id]))
  ]
}

function profileChecker(store: ModuleStore, profileExists: unknown): (id: string) => boolean {
  if (typeof profileExists === 'function') {
    return (id) => Boolean((profileExists as (value: string) => unknown)(id))
  }
  if (Array.isArray(profileExists)) {
    const ids = new Set(profileExists.map((profile) =>
      typeof profile === 'string' ? profile : isObject(profile) ? profile.id : undefined).filter(Boolean))
    return (id) => ids.has(id)
  }
  if (isObject(profileExists)) return (id) => Object.prototype.hasOwnProperty.call(profileExists, id)
  if (typeof store.profiles === 'function') {
    const ids = new Set((store.profiles() ?? []).map((profile) => isObject(profile) ? profile.id : undefined).filter(Boolean))
    return (id) => ids.has(id)
  }
  return () => false
}

function publicConfig(module: ModuleRecord) {
  return {
    id: module.id,
    title: module.title,
    enabled: module.enabled,
    profileId: module.profileId,
    prompt: module.prompt,
    trigger: cloneTrigger(module.trigger),
    revision: module.revision
  }
}

/**
 * 保存一个可选模块。只接受固定字段；核心服务不可编辑或关闭，未知模块、字段、
 * 执行配置和触发事件都会被拒绝。expectedRevision 用于识别另一个窗口的并发修改。
 */
export function saveModule(store: ModuleStore, params: any, profileExists?: unknown): ModuleRecord {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('需要项目存储才能保存模块')
  }
  if (!isObject(params)) throw new Error('模块配置无效')
  for (const key of Object.keys(params)) {
    if (!SAVE_FIELDS.has(key)) throw new Error('未知模块配置字段：' + key)
  }
  const id = typeof params.id === 'string' ? params.id.trim() : ''
  if (!id) throw new Error('需要填写模块 ID')
  const definition = DEFINITIONS.find((item) => item.id === id)
  if (!definition) {
    if (CORE_SERVICES.some((service) => service.id === id)) throw new Error('核心服务不可编辑或关闭')
    throw new Error('未知模块：' + id)
  }
  if (params.title !== undefined && params.title !== definition.title) {
    throw new Error('模块标题固定，不能修改')
  }
  if (params.expectedRevision !== undefined && !Number.isSafeInteger(params.expectedRevision)) {
    throw new Error('模块版本号无效')
  }
  if (params.enabled !== undefined && typeof params.enabled !== 'boolean') {
    throw new Error('模块开关必须是布尔值')
  }
  if (params.profileId !== undefined && typeof params.profileId !== 'string') {
    throw new Error('执行配置 ID 必须是字符串')
  }
  if (params.prompt !== undefined && typeof params.prompt !== 'string') {
    throw new Error('角色提示词必须是字符串')
  }
  if (typeof params.prompt === 'string' && params.prompt.length > 20000) {
    throw new Error('角色提示词不能超过 20000 个字符')
  }
  const trigger = params.trigger === undefined ? undefined : normalizeTrigger(params.trigger)
  const profileId = params.profileId === undefined ? undefined : params.profileId.trim()
  const exists = profileChecker(store, profileExists)
  if (profileId && !exists(profileId)) throw new Error('未找到执行配置：' + profileId)

  const write = (): ModuleRecord => {
    const currentList = listModules(store)
    const current = currentList.find((module) => module.id === id)
    if (!current) throw new Error('未知模块：' + id)
    if (params.expectedRevision !== undefined && current.revision !== params.expectedRevision) {
      throw new Error('模块版本已变化，请刷新后重试')
    }
    const next: ModuleRecord = {
      ...current,
      enabled: params.enabled ?? current.enabled,
      profileId: profileId ?? current.profileId,
      prompt: params.prompt ?? current.prompt,
      trigger: trigger === undefined ? current.trigger : cloneTrigger(trigger),
      revision: current.revision + 1
    }
    next.state = next.enabled ? 'configured' : 'disabled'
    next.status = next.enabled ? '已启用 · 按触发运行' : '已关闭'
    const records: Record<string, any> = {}
    for (const definitionItem of DEFINITIONS) {
      const module = definitionItem.id === id ? next : currentList.find((item) => item.id === definitionItem.id)
      if (module) records[definitionItem.id] = publicConfig(module)
    }
    store.set(MODULE_CONFIG_KEY, records)
    const seq = store.event?.('module.saved', '模块设置已保存；未接入执行的模块不会标记为运行成功', null, null, {
      id,
      revision: next.revision,
      enabled: next.enabled
    })
    // Invalidate in-flight freezes on unbind/disable too. Rebinding must not backfill prior deliveries.
    const wasBound = current.enabled ? current.profileId : ''
    const nowBound = next.enabled ? next.profileId : ''
    if (id === 'review' && wasBound !== nowBound && Number.isSafeInteger(seq) && seq > 0) {
      store.set('quality.auto.profileSinceSeq', seq)
    }
    return next
  }
  return typeof store.transaction === 'function' ? store.transaction(write) : write()
}
