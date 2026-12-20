import { randomUUID } from 'node:crypto'
import { resolveEffectiveDeliveryPolicy } from './delivery-policy.ts'
import { runtimePolicy, validateDeliveryMode } from './runtime-policy.ts'
import type { Store } from './store.ts'

/**
 * 工单计划字段（需求 5.2 / 5.9）。
 *
 * 主控接线约定（公共文件由总控接线，本模块不修改它们）：
 *   1. Core 构造后调用 migrateTaskFields(this.store)，兼容旧库。
 *   2. 新增 'task.details'：返回 taskDetails(s, s.task(p.id))。
 *   3. 新增 'task.update'：在 store.transaction 内先按原始 expectedRevision 校验，
 *      调用现有 task.edit({...p, expectedRevision: undefined})，再调用
 *      saveTaskPlan(s, {...p, expectedRevision: undefined}, 当前注册模块)。
 *      这样一次请求只看到一个可回滚的事务；saveTaskPlan 不自行开启事务。
 *   4. 桌面 viewSnapshot 的 tasks 至少补充 parentId、priority（父任务选择需要），
 *      workflow 可由 task.details 按需读取，避免大字段进入每次轮询。
 */

type Row = Record<string, any>

export type WorkflowStep = {
  id: string
  moduleId: string
  status: string
  profileId?: string
  prompt?: string
  trigger?: string
  [key: string]: any
}

export type TaskStore = {
  db: { exec(sql: string): unknown; prepare(sql: string): any }
  get?: Store['get']
  transaction?: <T>(fn: () => T) => T
}

// 只有尚未开始的步骤可以编辑。queued 表示已经进入执行队列，按已开始处理。
const editableStepStatus = new Set(['', 'pending', 'unstarted', 'todo', 'not_started'])

function clone<T>(value: T): T {
  if (value == null) return value
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function dbOf(store: TaskStore) {
  if (!store || !store.db || typeof store.db.prepare !== 'function' || typeof store.db.exec !== 'function') {
    throw new Error('缺少任务数据库')
  }
  return store.db
}

function taskColumns(db: any): Set<string> {
  let rows: any[]
  try {
    rows = db.prepare('PRAGMA table_info(tasks)').all()
  } catch (error) {
    throw new Error('无法读取任务表结构：' + (error as Error).message)
  }
  if (!rows.length) throw new Error('任务表不存在，无法迁移工单字段')
  return new Set(rows.map((row: any) => String(row.name)))
}

/**
 * 为已有项目库补齐任务计划字段。可重复调用，不改变已有值。
 * parentId 允许为空；workflow 使用 JSON 数组保存有序步骤。
 */
export function migrateTaskFields(store: TaskStore) {
  const db = dbOf(store)
  const columns = taskColumns(db)
  const added: string[] = []
  const add = (name: string, definition: string) => {
    if (columns.has(name)) return
    db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`)
    columns.add(name)
    added.push(name)
  }

  add('parentId', 'TEXT')
  add('workflow', "TEXT NOT NULL DEFAULT '[]'")
  add('deliveryMode', 'TEXT')
  // 新库已由 Store 建出 priority；旧库可能还没有这一列。
  add('priority', 'INTEGER NOT NULL DEFAULT 0')
  // 独立迁移旧库时补齐版本列和乐观并发触发器；等价于 Store 构造时的迁移。
  add('revision', 'INTEGER NOT NULL DEFAULT 1')
  db.exec('CREATE TRIGGER IF NOT EXISTS taskRevision AFTER UPDATE ON tasks WHEN NEW.revision=OLD.revision BEGIN UPDATE tasks SET revision=OLD.revision+1 WHERE id=NEW.id; END')

  // 迁移只修复空值，不覆盖任何已有 JSON（非法 JSON 由读取端容错）。
  db.exec("UPDATE tasks SET workflow='[]' WHERE workflow IS NULL OR trim(workflow)=''")
  db.exec('UPDATE tasks SET priority=0 WHERE priority IS NULL')
  db.exec('CREATE INDEX IF NOT EXISTS task_parent ON tasks(parentId)')
  return { added, fields: [...columns].sort() }
}

function workflowArray(raw: any): any[] {
  let value = raw
  if (typeof value === 'string') {
    const source = value.trim()
    if (!source) return []
    try {
      value = JSON.parse(source)
    } catch {
      return []
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(value.steps)) value = value.steps
    else if (Array.isArray(value.workflow)) value = value.workflow
    else return []
  }
  return Array.isArray(value) ? value : []
}

function stringField(value: any) {
  return value == null ? '' : String(value)
}

export function stepLocked(step: any): boolean {
  return !editableStepStatus.has(stringField(step?.status).trim().toLowerCase())
}

/** 容错读取旧数据：空值、非法 JSON、字符串步骤和 {steps:[]} 都能恢复。 */
export function readTaskWorkflow(raw: any): WorkflowStep[] {
  const result: WorkflowStep[] = []
  const used = new Set<string>()
  workflowArray(raw).forEach((item, index) => {
    let source: any
    if (typeof item === 'string') source = { moduleId: item, status: 'pending' }
    else if (item && typeof item === 'object' && !Array.isArray(item)) source = { ...item }
    else return

    const moduleId = typeof source.moduleId === 'string' ? source.moduleId.trim()
      : typeof source.module === 'string' ? source.module.trim() : ''
    let stepId = typeof source.id === 'string' && source.id.trim() ? source.id.trim() : ''
    if (!stepId) stepId = 'legacy-' + (index + 1)
    let suffix = 1
    while (used.has(stepId)) stepId = 'legacy-' + (index + 1) + '-' + (++suffix)
    used.add(stepId)

    result.push({
      ...source,
      id: stepId,
      moduleId,
      status: typeof source.status === 'string' && source.status.trim() ? source.status.trim()
        : typeof source.state === 'string' && source.state.trim() ? source.state.trim() : 'pending'
    })
  })
  return result
}

/** 交付模式预览基于当前配置。执行策略由预约事务冻结。 */
export function taskDetails(store: TaskStore, task: any, policy = runtimePolicy(store)) {
  const row: Row = typeof task === 'string' ? getTask(store, task) : task
  if (!row || typeof row !== 'object') throw new Error('缺少任务记录')
  // 旧库可能把优先级存成小数；看板按整数排序，读取时归一化以便继续编辑。
  const priority = Number.isFinite(Number(row.priority)) ? Math.trunc(Number(row.priority)) : 0
  const deliveryMode = row.deliveryMode ?? null
  return {
    parentId: typeof row.parentId === 'string' && row.parentId.trim() ? row.parentId.trim() : null,
    workflow: readTaskWorkflow(row.workflow),
    priority, deliveryMode,
    deliveryPolicyPreview: resolveEffectiveDeliveryPolicy({
      projectDefault: policy.deliveryMode, taskOverride: deliveryMode, projectPolicyRevision: policy.revision
    })
  }
}

function getTask(store: TaskStore, taskId: string): Row {
  const row = dbOf(store).prepare('SELECT * FROM tasks WHERE id=?').get(String(taskId))
  if (!row) throw new Error('未找到任务 ' + taskId)
  return row as Row
}

function parseDependencies(raw: any): string[] {
  if (Array.isArray(raw)) return raw.map(String)
  try {
    const value = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(value) ? value.map(String) : []
  } catch {
    return []
  }
}

function coreModule(module: any): boolean {
  return module?.configurable === false || module?.core === true || module?.removable === false ||
    ['core', 'service'].includes(String(module?.kind ?? module?.category ?? '').toLowerCase())
}

function moduleIds(availableModules: any): Set<string> {
  const result = new Set<string>()
  const seen = new Set<any>()
  const add = (key: any) => {
    if (typeof key !== 'string') return
    const id = key.trim()
    if (id) result.add(id)
  }
  const visit = (input: any) => {
    if (input == null) return
    if (typeof input === 'string') { add(input); return }
    if (Array.isArray(input)) { input.forEach(visit); return }
    if (input && typeof input === 'object' && typeof input[Symbol.iterator] === 'function' &&
      typeof input !== 'string' && !Array.isArray(input) && typeof input.get !== 'function') {
      for (const item of input) visit(item)
      return
    }
    if (input && typeof input === 'object' && typeof input.get === 'function' && typeof input.keys === 'function') {
      for (const key of input.keys()) {
        const value = input.get(key)
        if (value !== false) visit(value && typeof value === 'object' ? { id: String(key), ...value } : String(key))
      }
      return
    }
    if (typeof input === 'object') {
      if (seen.has(input)) return
      seen.add(input)
      const id = input.id ?? input.moduleId ?? input.key
      if (typeof id === 'string' && id.trim()) {
        if (!coreModule(input) && input.enabled !== false) add(id)
        return
      }
      for (const [key, value] of Object.entries(input)) {
        if (value === false || value == null) continue
        if (value && typeof value === 'object') visit({ id: key, ...value })
        else visit(key)
      }
    }
  }
  visit(availableModules)
  return result
}

function parentValue(raw: any): string | null {
  if (raw == null) return null
  if (typeof raw !== 'string') throw new Error('父任务 ID 必须是字符串或空值')
  const value = raw.trim()
  return value || null
}

/** 拒绝跨项目引用、父子环和损坏的父链。 */
function validateParent(db: any, taskId: string, parentId: string): string {
  if (parentId === taskId) throw new Error('任务不能作为自己的父任务')
  const seen = new Set<string>([taskId])
  let cursor: string | null = parentId
  let first = true
  while (cursor) {
    if (seen.has(cursor)) throw new Error('父子关系不能构成循环')
    seen.add(cursor)
    const row: any = db.prepare('SELECT id,parentId FROM tasks WHERE id=?').get(cursor)
    if (!row) {
      if (first) throw new Error('父任务不在当前项目或已被删除')
      throw new Error('父任务链包含其他项目或已删除的任务')
    }
    first = false
    cursor = typeof row.parentId === 'string' && row.parentId.trim() ? row.parentId.trim() : null
  }
  return parentId
}

function incomingWorkflow(raw: any): any[] {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      throw new Error('工作流 JSON 无效')
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(value.steps)) value = value.steps
    else if (Array.isArray(value.workflow)) value = value.workflow
  }
  if (!Array.isArray(value)) throw new Error('工作流必须是步骤数组')
  return value
}

function sameLockedStep(a: any, b: any): boolean {
  const fields = ['id', 'moduleId', 'status', 'profileId', 'prompt', 'trigger']
  return fields.every(field => stringField(a?.[field]) === stringField(b?.[field]))
}

function optionalText(source: any, existing: any, key: string, label: string): string {
  if (source[key] === undefined) return stringField(existing?.[key])
  if (source[key] === null) return ''
  if (typeof source[key] !== 'string') throw new Error(label + '必须是文本')
  return source[key]
}

function editableStep(source: any, index: number, existing: WorkflowStep | undefined, modules: Set<string>): WorkflowStep {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    if (typeof source === 'string') source = { moduleId: source }
    else throw new Error('第 ' + (index + 1) + ' 步格式无效')
  }
  const copy = { ...source }
  let stepId = typeof copy.id === 'string' && copy.id.trim() ? copy.id.trim() : ''
  if (!stepId) stepId = 'S-' + randomUUID().slice(0, 12)
  if (existing && stepLocked(existing)) throw new Error('第 ' + (index + 1) + ' 步已开始或已完成，不能修改')

  const moduleId = typeof copy.moduleId === 'string' && copy.moduleId.trim() ? copy.moduleId.trim()
    : typeof copy.module === 'string' && copy.module.trim() ? copy.module.trim()
      : stringField(existing?.moduleId).trim()
  if (!moduleId) throw new Error('第 ' + (index + 1) + ' 步需要选择模块')

  const status = typeof copy.status === 'string' && copy.status.trim() ? copy.status.trim()
    : typeof copy.state === 'string' && copy.state.trim() ? copy.state.trim() : 'pending'
  if (!editableStepStatus.has(status.toLowerCase())) {
    throw new Error('第 ' + (index + 1) + ' 步已开始或已完成，不能改为未开始')
  }
  const profileId = optionalText(copy, existing, 'profileId', '步骤执行配置')
  const prompt = optionalText(copy, existing, 'prompt', '步骤提示词')
  const trigger = optionalText(copy, existing, 'trigger', '步骤触发规则')
  // 旧工单里完全没有改动的未执行步骤允许保留；一旦编辑内容，模块必须在当前注册表内。
  const unchanged = !!existing && existing.moduleId === moduleId &&
    stringField(existing.profileId) === profileId && stringField(existing.prompt) === prompt &&
    stringField(existing.trigger) === trigger
  if (!modules.has(moduleId) && !unchanged) throw new Error('模块未注册或不可配置：' + moduleId)

  return {
    ...(existing ? clone(existing) : {}),
    ...copy,
    id: stepId,
    moduleId,
    status,
    profileId,
    prompt,
    trigger
  }
}

function prepareWorkflow(existing: WorkflowStep[], raw: any, availableModules: any): WorkflowStep[] {
  const input = incomingWorkflow(raw)
  const modules = moduleIds(availableModules)
  const existingById = new Map(existing.map(step => [step.id, step]))
  const result: WorkflowStep[] = []
  const used = new Set<string>()
  const length = Math.max(existing.length, input.length)

  for (let index = 0; index < length; index += 1) {
    const old = existing[index]
    if (old && stepLocked(old)) {
      const next = input[index]
      if (!next || !sameLockedStep(old, next)) {
        throw new Error('第 ' + (index + 1) + ' 步已开始或已完成，不能修改或移动')
      }
      result.push(clone(old))
      used.add(old.id)
      continue
    }
    if (index >= input.length) break
    const source = input[index]
    const stepId = typeof source?.id === 'string' && source.id.trim() ? source.id.trim() : ''
    const known = stepId ? existingById.get(stepId) : undefined
    if (known && stepLocked(known)) {
      throw new Error('已开始或已完成的步骤不能移动')
    }
    const step = editableStep(source, index, known, modules)
    if (used.has(step.id)) throw new Error('工作流步骤 ID 重复：' + step.id)
    used.add(step.id)
    result.push(step)
  }
  return result
}

/**
 * 持久化父任务、优先级和未开始的有序流程。
 *
 * expectedRevision 可选：提供时必须与当前版本一致。主控在一个事务里先校验版本时，
 * 后续调用可不再传，避免 task.edit 自增版本后二次校验失败。
 * 本函数只发一条 UPDATE，不自行 BEGIN/COMMIT，可由主控放入更大的事务。
 */
export function saveTaskPlan(store: TaskStore, params: any = {}, availableModules: any = []) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('计划参数无效')
  const db = dbOf(store)
  migrateTaskFields(store)

  const taskId = typeof (params.id ?? params.taskId) === 'string' ? String(params.id ?? params.taskId).trim() : ''
  if (!taskId) throw new Error('需要填写任务 ID')
  const row = getTask(store, taskId)
  const revision = Number(row.revision)
  if (params.expectedRevision !== undefined && params.expectedRevision !== null) {
    if (!Number.isSafeInteger(params.expectedRevision)) throw new Error('expectedRevision 必须是整数')
    if (!Number.isSafeInteger(revision) || revision !== params.expectedRevision) {
      throw new Error('任务版本已变化，请刷新后重试')
    }
  } else if (!Number.isSafeInteger(revision)) {
    throw new Error('任务版本无效，请刷新后重试')
  }

  const current = taskDetails(store, row)
  let parentId = current.parentId
  if (Object.hasOwn(params, 'parentId')) {
    const next = parentValue(params.parentId)
    // 未变化时不重新校验，允许旧库中已存在的孤立父链被读取后继续编辑其他字段。
    if (next !== current.parentId) parentId = next === null ? null : validateParent(db, taskId, next)
  }

  let priority = current.priority
  if (params.priority !== undefined) {
    const value = typeof params.priority === 'string' && params.priority.trim() ? Number(params.priority) : params.priority
    if (!Number.isSafeInteger(value)) throw new Error('优先级必须是整数')
    priority = value
  }

  let workflow = current.workflow
  if (params.workflow !== undefined) workflow = prepareWorkflow(current.workflow, params.workflow, availableModules)
  const deliveryMode = params.deliveryMode === undefined ? current.deliveryMode
    : params.deliveryMode === null ? null : validateDeliveryMode(params.deliveryMode)

  const result = db.prepare('UPDATE tasks SET parentId=?, workflow=?, priority=?, deliveryMode=?, updatedAt=? WHERE id=? AND revision=?')
    .run(parentId, JSON.stringify(workflow), priority, deliveryMode, new Date().toISOString(), taskId, revision)
  if (Number(result.changes) !== 1) throw new Error('任务版本已变化，请刷新后重试')

  const updated = getTask(store, taskId)
  return {
    ...updated,
    dependencies: parseDependencies(updated.dependencies),
    ...taskDetails(store, updated)
  }
}
