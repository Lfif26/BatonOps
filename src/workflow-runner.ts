import { redact, type Store } from './store.ts'
import { isSharedReadonly } from './isolation-policy.ts'

/**
 * 模块工作流的持久执行器。
 *
 * 接线约束：
 *   1. Core 构造后先调用 task-management 的 migrateTaskFields，确保 tasks.workflow 存在。
 *   2. Worker 被标记为 review 后调用 onReview(taskId)。
 *   3. task.accept 在合并前调用 assertSourceAcceptable(taskId)。
 *   4. 辅助工单验收完成后调用 onTaskAccepted(taskId)，驱动下一阶段。
 *
 * 本模块只通过端口操作 Core，不依赖 transition-control。外部写操作都由 Core
 * 在主事务提交后执行；固定的 requestId 使崩溃恢复时不会重复创建步骤工单。
 */

type Row = Record<string, any>

export type WorkflowStep = {
  id: string
  moduleId: string
  status: string
  profileId?: string
  prompt?: string
  trigger?: string
  childTaskId?: string
  childRunId?: string
  sourceRunId?: string
  sourceResult?: string
  snapshot?: Row
  inherited?: Row
  childResult?: string
  commitHash?: string
  lastError?: string
  createdAt?: string
  updatedAt?: string
  [key: string]: any
}

export type WorkflowTask = {
  id: string
  title: string
  prompt: string
  acceptance: string
  profileId: string
  status: string
  kind?: string
  sourceTaskId?: string | null
  workflow?: string | WorkflowStep[] | null
  [key: string]: any
}

export type WorkflowRun = {
  id: string
  taskId: string
  status: string
  cwd?: string | null
  branch?: string | null
  base?: string | null
  target?: string | null
  result?: string | null
  error?: string | null
  commitHash?: string | null
  [key: string]: any
}

export type WorkflowModule = {
  id: string
  title?: string
  enabled: boolean
  profileId?: string
  prompt?: string
  trigger?: string | {mode: string}
  kind?: string
  core?: boolean
  revision?: number
  [key: string]: any
}

export type InheritedWorkflowRun = {
  /** 供工单提示词和流程记录使用。应由 Core 从实际 Git 工作树生成。 */
  snapshot: Row
  /** 交给 Core dispatch 的继承参数，例如 start/base；不要求固定内部形状。 */
  inherited?: Row
}

/** In-process evidence from the just-committed acceptance intent, never RPC input. */
export type PreparedWorkflowBase={
  runId:string
  taskRevision:number
  stepId:string
  capture:InheritedWorkflowRun
}

export type CreateWorkflowTask = {
  stepId: string
  requestId: string
  title: string
  prompt: string
  acceptance: string
  profileId: string
  kind: string
  sourceTaskId: string
  parentId: string
  sourceRunId: string
  snapshot: Row
}

export type DispatchWorkflowTask = {
  profileId: string
  sourceTaskId: string
  sourceRunId: string
  stepId: string
  inherited?: Row
  retry?: boolean
}

export type WorkflowCorePorts = {
  /** 当前注册模块。Core 应返回 listModules(store)，包括 enabled=false 的记录。 */
  modules(): WorkflowModule[]
  /** 同时核对执行配置存在且其适配器当前可用。 */
  validateProfile(profileId: string): boolean
  /** Core.create(spec, true)，必须保留 requestId 幂等和 sourceTaskId/kind。 */
  createInternal(spec: CreateWorkflowTask): WorkflowTask
  /** Core.dispatch；首次派发应使用 inherited，重试沿用子工单已有工作树。 */
  dispatch(taskId: string, options: DispatchWorkflowTask): WorkflowTask | any
  /** 读取来源 Run 的实际 Git 快照，并给出子 Run 的继承参数。 */
  inheritRun(sourceRun: WorkflowRun): InheritedWorkflowRun
  /** Opt-in asynchronous snapshot port; do not call from a Store transaction. */
  inheritRunAsync?(sourceRun: WorkflowRun, signal?: AbortSignal): Promise<InheritedWorkflowRun>
}

export type WorkflowView = {
  sourceTaskId: string
  applicable: boolean
  state: string
  steps: WorkflowStep[]
  nextStepId: string | null
  canAccept: boolean
  blockedReason: string | null
  sourceRunId: string | null
}

type WorkflowDispatch = {
  step: WorkflowStep
  profileId: string
  options: DispatchWorkflowTask
}

type CaptureResult = {value: InheritedWorkflowRun} | {error: unknown}

const pendingStatuses = new Set(['', 'pending', 'unstarted', 'todo', 'not_started'])
const acceptedStatuses = new Set(['accepted', 'done', 'completed', 'passed'])
const activeStatuses = new Set(['queued', 'waiting', 'running', 'review'])
const failedStatuses = new Set(['failed', 'blocked', 'cancelled', 'error'])
const disabledStatuses = new Set(['disabled', 'suspended'])
function clone<T>(value: T): T {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}

function text(value: unknown): string {
  return value == null ? '' : String(value)
}

function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function workflowArray(raw: unknown): WorkflowStep[] {
  let value = raw
  if (typeof value === 'string') {
    if (!value.trim()) return []
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (object(value)) {
    if (Array.isArray(value.steps)) value = value.steps
    else if (Array.isArray(value.workflow)) value = value.workflow
    else return []
  }
  if (!Array.isArray(value)) return []

  const used = new Set<string>()
  const steps: WorkflowStep[] = []
  for (let index = 0; index < value.length; index += 1) {
    let source = value[index]
    if (typeof source === 'string') source = {moduleId: source}
    if (!object(source)) continue
    const moduleId = text(source.moduleId ?? source.module).trim()
    if (!moduleId) continue
    let id = text(source.id).trim() || 'legacy-' + (index + 1)
    let suffix = 1
    while (used.has(id)) id = 'legacy-' + (index + 1) + '-' + (++suffix)
    used.add(id)
    steps.push({
      ...clone(source),
      id,
      moduleId,
      status: text(source.status ?? source.state).trim() || 'pending'
    })
  }
  return steps
}

function rowOf(store: Store, taskId: string): Row {
  const row = store.db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as Row | undefined
  if (!row) throw new Error('未找到工单 ' + taskId)
  return row
}

function runOf(store: Store, taskId: string): WorkflowRun | null {
  const row = store.db.prepare('SELECT * FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(taskId) as Row | undefined
  return row ? row as WorkflowRun : null
}

function childOf(store: Store, childTaskId: string): Row | null {
  const row = store.db.prepare('SELECT id,status,revision,profileId,requested FROM tasks WHERE id=?')
    .get(childTaskId) as Row | undefined
  return row ?? null
}

function needsDispatch(child: Row | null): boolean {
  if (!child) return false
  const status = text(child.status).trim()
  return (status === 'queued' || status === 'waiting') && !Number(child.requested)
}

function moduleMap(modules: WorkflowModule[]): Map<string, WorkflowModule> {
  const result = new Map<string, WorkflowModule>()
  for (const module of modules) {
    if (!module || typeof module.id !== 'string' || !module.id.trim()) continue
    result.set(module.id.trim(), module)
  }
  return result
}

function triggerMode(module: WorkflowModule): string {
  const trigger = module.trigger
  return typeof trigger === 'string' ? trigger : text(trigger?.mode)
}

function configurable(module: WorkflowModule): boolean {
  return module.kind !== 'core' && module.core !== true
}

function defaultSteps(modules: WorkflowModule[]): WorkflowStep[] {
  return modules
    .filter((module) => configurable(module) && module.enabled && module.id==='review' &&
      (triggerMode(module)==='auto' || (typeof module.trigger==='object' && (module.trigger as any).events?.includes('task.review'))))
    .map((module) => ({
      id: 'auto-' + module.id,
      moduleId: module.id,
      status: 'pending',
      trigger: triggerMode(module)
    }))
}

function resolvedProfile(step: WorkflowStep, module: WorkflowModule | undefined, source: WorkflowTask): string {
  return text(step.profileId).trim() || text(module?.profileId).trim() || text(source.profileId).trim()
}

function resolvedPrompt(step: WorkflowStep, module: WorkflowModule | undefined): string {
  return text(step.prompt).trim() || text(module?.prompt).trim()
}

function isEligibleSource(task: WorkflowTask): boolean {
  const kind = text(task.kind || 'worker').trim() || 'worker'
  return kind === 'worker'
}

function isAccepted(step: WorkflowStep): boolean {
  return acceptedStatuses.has(text(step.status).trim().toLowerCase())
}

function isActive(step: WorkflowStep): boolean {
  return activeStatuses.has(text(step.status).trim().toLowerCase())
}

function isFailed(step: WorkflowStep): boolean {
  return failedStatuses.has(text(step.status).trim().toLowerCase())
}

function isDisabled(step: WorkflowStep): boolean {
  return disabledStatuses.has(text(step.status).trim().toLowerCase())
}

function stepName(step: WorkflowStep): string {
  return text(step.moduleTitle || step.moduleId || step.id) || step.id
}

function stepError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error))
}

function transition(step: WorkflowStep, status: string, now: string): boolean {
  if (step.status === status) return false
  step.status = status
  step.updatedAt = now
  return true
}

export class WorkflowRunner {
  readonly store: Store
  readonly ports: WorkflowCorePorts
  private advancing=new Map<string,{key:string,signal?:AbortSignal,promise:Promise<WorkflowView>}>()

  constructor(store: Store, ports: WorkflowCorePorts) {
    if (!store || !store.db || typeof store.transaction !== 'function') throw new Error('需要项目 Store')
    if (!ports || typeof ports.modules !== 'function' || typeof ports.createInternal !== 'function' ||
      typeof ports.dispatch !== 'function' || typeof ports.validateProfile !== 'function' ||
      typeof ports.inheritRun !== 'function') {
      throw new Error('工作流执行器缺少 Core 端口')
    }
    this.store = store
    this.ports = ports
  }

  /** Worker 进入待验收后调用。可重复调用，直到当前步骤的辅助工单被验收。 */
  onReview(sourceTaskId: string): WorkflowView {
    return this.advance(sourceTaskId)
  }

  /** 手工推进/恢复。不会越过未验收、失败或停用的前序步骤。 */
  advance(sourceTaskId: string): WorkflowView {
    return this.run(sourceTaskId, 'advance')
  }

  /** 根据子工单投影当前状态，不写入数据库。 */
  inspect(sourceTaskId: string): WorkflowView {
    return this.run(sourceTaskId, 'view')
  }

  /** 在内部状态流转时保存已有步骤的状态。 */
  synchronize(sourceTaskId: string): WorkflowView {
    return this.run(sourceTaskId, 'sync')
  }

  /** 辅助工单验收完成后调用，推进来源工单的下一阶段。 */
  onTaskAccepted(taskId: string): WorkflowView | null {
    const task = rowOf(this.store, taskId) as WorkflowTask
    const sourceTaskId = text(task.sourceTaskId).trim()
    if (!sourceTaskId) return this.synchronize(taskId)
    return this.advance(sourceTaskId)
  }

  /** 在合并来源工单前调用；任何未完成的角色步骤都会阻止验收。 */
  assertSourceAcceptable(sourceTaskId: string): WorkflowView {
    const view = this.synchronize(sourceTaskId)
    if (!view.applicable || view.steps.length === 0) return view
    const incomplete = view.steps.find((step) => !isAccepted(step))
    if (!incomplete) return view
    const index = view.steps.findIndex((step) => step.id === incomplete.id) + 1
    const detail = incomplete.lastError ? '：' + incomplete.lastError : ''
    throw new Error('角色流程尚未完成，第 ' + index + ' 步「' + stepName(incomplete) + '」当前为 ' +
      incomplete.status + detail + '；完成验收或手工重试后再验收来源工单')
  }

  /** 手工重试失败或停用的步骤。已有子工单时复用同一工单，不重新创建。 */
  retry(sourceTaskId: string, stepId: string): WorkflowView {
    const task = rowOf(this.store, sourceTaskId) as WorkflowTask
    if (!isEligibleSource(task)) return this.inspect(sourceTaskId)
    if (isSharedReadonly(runOf(this.store, sourceTaskId))) return this.inspect(sourceTaskId)
    const modules = this.ports.modules()
    const steps = this.prepareSteps(task, modules)
    const index = steps.findIndex((step) => step.id === stepId)
    if (index < 0) throw new Error('未找到流程步骤 ' + stepId)
    if (isAccepted(steps[index])) return this.advance(sourceTaskId)

    const result = this.store.transaction(() => {
      const now = new Date().toISOString()
      for (const item of steps) this.syncStep(item, now, task.id)
      const outcome = this.retryStep(task, steps, index, moduleMap(modules), now)
      this.writeSteps(task.id, Number(task.revision), steps)
      return outcome
    })
    this.finishDispatch(sourceTaskId, result.dispatch)
    return result.advance ? this.advance(sourceTaskId) : this.synchronize(sourceTaskId)
  }

  onReviewAsync(sourceTaskId: string, signal?: AbortSignal): Promise<WorkflowView> {
    return this.advanceAsync(sourceTaskId, signal)
  }

  async onTaskAcceptedAsync(taskId: string, signal?: AbortSignal): Promise<WorkflowView | null> {
    this.assertOutsideTransaction(signal)
    const child = rowOf(this.store, taskId) as WorkflowTask
    const sourceTaskId = text(child.sourceTaskId).trim()
    if (!sourceTaskId) return this.synchronize(taskId)
    return child.status === 'done' ? this.advanceAsync(sourceTaskId, signal) : this.inspect(sourceTaskId)
  }

  advanceAsync(sourceTaskId: string, signal?: AbortSignal, prepared?: PreparedWorkflowBase): Promise<WorkflowView> {
    return this.queueAdvance(sourceTaskId, undefined, signal, prepared)
  }

  retryAsync(sourceTaskId: string, stepId: string, signal?: AbortSignal): Promise<WorkflowView> {
    return this.queueAdvance(sourceTaskId, stepId, signal)
  }

  private assertOutsideTransaction(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!this.store.db.isOpen) throw new Error('调度已经关闭')
    if (this.store.db.isTransaction) throw new Error('异步工作流不得从 SQLite 事务中启动')
  }

  private readAdvance(sourceTaskId: string, retryStepId?: string) {
    const task = rowOf(this.store, sourceTaskId) as WorkflowTask
    const sourceRun = runOf(this.store, sourceTaskId)
    const modules = this.ports.modules()
    const byId = moduleMap(modules)
    const steps = this.prepareSteps(task, modules)
    const projected = steps.map(clone)
    const now = new Date().toISOString()
    // This is a read-only projection. Events are emitted only by the committing phase.
    for (const step of projected) this.syncStep(step, now)
    const first = projected.find(step => !isAccepted(step))
    const retryIndex = retryStepId === undefined ? -1 : projected.findIndex(step => step.id === retryStepId)
    const retryStep = projected[retryIndex]
    const eligible = isEligibleSource(task) && !isSharedReadonly(sourceRun) &&
      task.status === 'review' && sourceRun?.status === 'succeeded'
    const canRetryFirst = !!first && retryStep?.id === first.id
    const canAdvance = retryStepId === undefined || (retryStep !== undefined && isAccepted(retryStep))
    const module = byId.get(first?.moduleId ?? '')
    const profileId = first ? resolvedProfile(first, module, task) : ''
    const candidate = eligible && first && !first.childTaskId &&
      (canRetryFirst || (canAdvance && pendingStatuses.has(text(first.status).trim().toLowerCase()))) &&
      module?.enabled && configurable(module) && this.ports.validateProfile(profileId) ? first : null
    const key = JSON.stringify([
      task.revision, task.status, task.kind, sourceRun, candidate?.id, profileId,
      projected.map(step => {
        const role = byId.get(step.moduleId)
        const child = step.childTaskId ? childOf(this.store, step.childTaskId) : null
        return [step.id, step.status, step.moduleId, step.profileId, step.prompt, step.trigger,
          child, role?.title, role?.enabled, role?.core, role?.kind, role?.revision]
      })
    ])
    return {task, sourceRun, steps, byId, projected, retryIndex, eligible, candidate, key}
  }

  private async queueAdvance(sourceTaskId: string, retryStepId?: string, signal?: AbortSignal, prepared?: PreparedWorkflowBase): Promise<WorkflowView> {
    this.assertOutsideTransaction(signal)
    const before = this.readAdvance(sourceTaskId, retryStepId)
    // Compatibility callers without a lifecycle signal retain their previous CAS semantics.
    if(!signal)return this.commitAdvance(sourceTaskId,retryStepId,before)
    const key = JSON.stringify([retryStepId, before.key])
    const pending = this.advancing.get(sourceTaskId)
    if (pending?.key === key && pending.signal === signal) return pending.promise
    // Distinct intents wait for the current flight but may never advance a newer Run
    // or step than the one they originally observed.
    const promise = (async () => {
      if (pending) {
        try { await pending.promise } catch { /* the original caller receives its failure */ }
        this.assertOutsideTransaction(signal)
        if (this.readAdvance(sourceTaskId, retryStepId).key !== before.key) return this.inspect(sourceTaskId)
      }
      return this.commitAdvance(sourceTaskId, retryStepId, before, signal, prepared)
    })()
    const entry={key,signal,promise}
    this.advancing.set(sourceTaskId,entry)
    try { return await promise }
    finally { if(this.advancing.get(sourceTaskId)===entry)this.advancing.delete(sourceTaskId) }
  }

  private async commitAdvance(sourceTaskId: string, retryStepId: string|undefined,
    before: ReturnType<WorkflowRunner['readAdvance']>, signal?: AbortSignal, prepared?: PreparedWorkflowBase): Promise<WorkflowView> {
    if (!before.eligible) return this.inspect(sourceTaskId)
    if (retryStepId !== undefined && before.retryIndex < 0) throw new Error('未找到流程步骤 ' + retryStepId)
    const prior = before.retryIndex > 0 && before.projected.slice(0, before.retryIndex).find(step => !isAccepted(step))
    if (prior) throw new Error('请先完成第 ' + (before.projected.indexOf(prior) + 1) + ' 步「' + stepName(prior) + '」')

    let capture: CaptureResult | undefined
    if (before.candidate && before.sourceRun) {
      try {
        const source = clone(before.sourceRun)
        // A synchronous legacy port is supported, but it too runs before the write transaction.
        const raw = prepared?.runId===source.id && prepared.taskRevision===Number(before.task.revision) &&
          prepared.stepId===before.candidate.id
          ? prepared.capture
          : this.ports.inheritRunAsync
            ? await this.ports.inheritRunAsync(source, signal) : this.ports.inheritRun(source)
        capture = {value: this.normalizedCapture(before.sourceRun, raw)}
      } catch (error) {
        capture = {error}
      }
    }

    this.assertOutsideTransaction(signal)
    const dispatch = this.store.transaction(() => {
      const current = this.readAdvance(sourceTaskId, retryStepId)
      // Latest Run, task revision/status and child-step projection must all still agree.
      // In particular, never overwrite a new workflow with an asynchronous failure.
      if (!current.eligible || current.key !== before.key || !current.sourceRun) return null
      const {task, steps, byId, sourceRun} = current
      const now = new Date().toISOString()
      let changed = false
      let shouldAdvance = true
      let dispatch: WorkflowDispatch | null = null
      const alreadyAccepted = current.retryIndex >= 0 && isAccepted(steps[current.retryIndex])
      for (const step of steps) if (this.syncStep(step, now, task.id)) changed = true
      if (current.retryIndex >= 0 && !alreadyAccepted) {
        const outcome = this.retryStep(task, steps, current.retryIndex, byId, now)
        changed = true
        shouldAdvance = outcome.advance
        dispatch = outcome.dispatch
      }
      if (shouldAdvance) {
        const outcome = this.advanceStep(task, sourceRun, steps, byId, now, step => {
          // No fallback to synchronous I/O inside the lock, including if a port
          // changes its validation between the read-only projection and this step.
          if (!capture || step.id !== current.candidate?.id) return undefined
          if ('error' in capture) throw capture.error
          return capture.value
        })
        changed ||= outcome.changed
        dispatch = outcome.dispatch
      }
      if (changed) this.writeSteps(task.id, Number(task.revision), steps)
      return dispatch
    })
    this.finishDispatch(sourceTaskId, dispatch)
    return this.inspect(sourceTaskId)
  }

  private retryStep(task: WorkflowTask, steps: WorkflowStep[], index: number,
    byId: Map<string, WorkflowModule>, now: string): {advance: boolean; dispatch: WorkflowDispatch | null} {
    const step = steps[index]
    const prior = steps.slice(0, index).find((item) => !isAccepted(item))
    if (prior) throw new Error('请先完成第 ' + (steps.indexOf(prior) + 1) + ' 步「' + stepName(prior) + '」')
    const module = byId.get(step.moduleId)
    let advance = false
    let dispatch: WorkflowDispatch | null = null
    if (isAccepted(step)) {
      advance = true
    } else if (!module || !configurable(module) || !module.enabled) {
      step.lastError = '模块已停用或未注册；启用后可手工重试'
      transition(step, 'disabled', now)
    } else {
      const profileId = resolvedProfile(step, module, task)
      if (!this.ports.validateProfile(profileId)) {
        step.lastError = '执行配置不可用：' + profileId
        transition(step, 'failed', now)
      } else if (step.childTaskId) {
        const child = childOf(this.store, step.childTaskId)
        if (!child) {
          step.lastError = '辅助工单已不存在；请核对后重新创建流程'
          transition(step, 'failed', now)
        } else if (!needsDispatch(child) && activeStatuses.has(text(child.status))) {
          // 已经可继续的辅助工单不需要再调用 dispatch。
          transition(step, child.status, now)
        } else {
          step.lastError = ''
          transition(step, 'queued', now)
          dispatch = this.dispatchPlan(task, step, profileId, {retry: true})
        }
      } else {
        step.lastError = ''
        step.status = 'pending'
        step.updatedAt = now
        advance = true
      }
    }
    this.store.event('workflow.retry', '已手工重试流程步骤「' + stepName(step) + '」', task.id, null, {
      stepId: step.id, status: step.status, childTaskId: step.childTaskId ?? null
    })
    return {advance, dispatch}
  }

  private run(sourceTaskId: string, mode: 'view' | 'sync' | 'advance'): WorkflowView {
    const task = rowOf(this.store, sourceTaskId) as WorkflowTask
    if (!isEligibleSource(task)) return this.view(task, [], null)
    const modules = this.ports.modules()
    const steps = this.prepareSteps(task, modules)
    const sourceRun = runOf(this.store, sourceTaskId)
    if (isSharedReadonly(sourceRun)) return this.view(task, steps, sourceRun)
    if (mode === 'view') {
      const now = new Date().toISOString()
      for (const step of steps) this.syncStep(step, now)
      return this.view(task, steps, sourceRun)
    }

    const dispatch = this.store.transaction(() => {
      const now = new Date().toISOString()
      let changed = false
      for (const step of steps) if (this.syncStep(step, now, task.id)) changed = true
      const outcome = mode === 'advance' && task.status === 'review' && sourceRun?.status === 'succeeded'
        ? this.advanceStep(task, sourceRun, steps, moduleMap(modules), now, () => this.capture(sourceRun))
        : null
      if (changed || outcome?.changed) this.writeSteps(task.id, Number(task.revision), steps)
      return outcome?.dispatch ?? null
    })
    this.finishDispatch(sourceTaskId, dispatch)
    const latest = rowOf(this.store, sourceTaskId) as WorkflowTask
    return this.view(latest, this.prepareSteps(latest, this.ports.modules()), runOf(this.store, sourceTaskId))
  }

  private advanceStep(task: WorkflowTask, sourceRun: WorkflowRun, steps: WorkflowStep[],
    byId: Map<string, WorkflowModule>, now: string, capture: (step: WorkflowStep) => InheritedWorkflowRun | undefined):
    {changed: boolean; dispatch: WorkflowDispatch | null} {
    const step = steps.find(item => !isAccepted(item))
    if (!step) return {changed: false, dispatch: null}
    const module = byId.get(step.moduleId)
    const profileId = resolvedProfile(step, module, task)
    if (isActive(step)) {
      const child = step.childTaskId ? childOf(this.store, step.childTaskId) : null
      return {changed: false, dispatch: module?.enabled && needsDispatch(child) && this.ports.validateProfile(profileId)
        ? this.dispatchPlan(task, step, profileId, {retry: true}) : null}
    }
    if (isFailed(step) || isDisabled(step)) return {changed: false, dispatch: null}
    if (!module || !configurable(module) || !module.enabled) {
      step.lastError = '模块已停用或未注册；启用后可手工重试'
      return {changed: transition(step, 'disabled', now), dispatch: null}
    }
    if (!this.ports.validateProfile(profileId)) {
      step.lastError = '执行配置不可用：' + profileId
      return {changed: transition(step, 'failed', now), dispatch: null}
    }

    try {
      const inherited = capture(step)
      if (!inherited) return {changed: false, dispatch: null}
      // Roll back even a partially writing port before recording a failed step.
      const child = this.store.transaction(() => {
        const created = this.ports.createInternal({
          stepId: step.id,
          requestId: this.requestId(task.id, step.id),
          title: '[' + task.id + '] ' + text(module.title || module.id),
          prompt: this.childPrompt(task, sourceRun, step, module, inherited.snapshot),
          acceptance: '核对阶段结论、实际改动与 Git 快照；本工单验收后才进入下一角色步骤。',
          profileId,
          kind: module.id,
          sourceTaskId: task.id,
          parentId: task.id,
          sourceRunId: sourceRun.id,
          snapshot: inherited.snapshot
        })
        const row = rowOf(this.store, created.id)
        this.store.event('workflow.step.created',
          '已创建独立角色工单「' + stepName(step) + '」', task.id, sourceRun.id, {
            stepId: step.id, childTaskId: created.id, profileId, snapshot: inherited.snapshot
          })
        return row
      })
      Object.assign(step, {
        childTaskId: child.id, sourceRunId: sourceRun.id,
        sourceResult: redact(text(sourceRun.result)).slice(-8000),
        snapshot: clone(inherited.snapshot), inherited: clone(inherited.inherited ?? {}),
        createdAt: now, updatedAt: now, lastError: '', status: text(child.status).trim() || 'queued'
      })
      return {changed: true, dispatch: this.dispatchPlan(task, step, profileId, {inherited: clone(step.inherited!)})}
    } catch (error) {
      step.lastError = stepError(error)
      const changed = transition(step, 'failed', now)
      this.store.event('workflow.step.failed',
        '创建角色步骤失败：' + step.lastError, task.id, sourceRun.id, {stepId: step.id})
      return {changed, dispatch: null}
    }
  }

  private dispatchPlan(task: WorkflowTask, step: WorkflowStep, profileId: string,
    options: Pick<DispatchWorkflowTask, 'retry' | 'inherited'>): WorkflowDispatch {
    return {step, profileId, options: {profileId, sourceTaskId: task.id, sourceRunId: text(step.sourceRunId),
      stepId: step.id, ...options}}
  }

  private finishDispatch(sourceTaskId: string, dispatch: WorkflowDispatch | null) {
    if (dispatch) this.dispatchCreated(sourceTaskId, dispatch.step, dispatch.profileId, dispatch.options)
  }

  private dispatchCreated(sourceTaskId: string, step: WorkflowStep, profileId: string,
    options: DispatchWorkflowTask) {
    const childTaskId = text(step.childTaskId)
    if (!childTaskId) return
    try {
      const result = this.ports.dispatch(childTaskId, options)
      const now = new Date().toISOString()
      this.store.transaction(() => {
        const task = rowOf(this.store, sourceTaskId) as WorkflowTask
        const steps = this.prepareSteps(task, this.ports.modules())
        const current = steps.find((item) => item.id === step.id)
        if (!current || isAccepted(current)) return
        const child = childOf(this.store, childTaskId)
        const status = text(child?.status || (result && result.status) || 'queued')
        current.status = status === 'waiting' ? 'queued' : status
        current.lastError = ''
        current.updatedAt = now
        this.writeSteps(task.id, Number(task.revision), steps)
        this.store.event('workflow.step.dispatched',
          '角色工单已申请派发「' + stepName(current) + '」', sourceTaskId, null, {
            stepId: current.id,
            childTaskId,
            profileId
          })
      })
    } catch (error) {
      const now = new Date().toISOString()
      this.store.transaction(() => {
        const task = rowOf(this.store, sourceTaskId) as WorkflowTask
        const steps = this.prepareSteps(task, this.ports.modules())
        const current = steps.find((item) => item.id === step.id)
        if (!current || isAccepted(current)) return
        current.lastError = '辅助工单派发失败：' + stepError(error)
        current.updatedAt = now
        transition(current, 'failed', now)
        this.writeSteps(task.id, Number(task.revision), steps)
        this.store.event('workflow.step.failed', current.lastError, sourceTaskId, null, {
          stepId: current.id,
          childTaskId
        })
      })
    }
  }

  private capture(sourceRun: WorkflowRun): InheritedWorkflowRun {
    return this.normalizedCapture(sourceRun, this.ports.inheritRun(sourceRun))
  }

  private normalizedCapture(sourceRun: WorkflowRun, inherited: InheritedWorkflowRun): InheritedWorkflowRun {
    if (!inherited || !object(inherited.snapshot) || !Object.keys(inherited.snapshot).length) {
      throw new Error('来源 Run 缺少实际 Git 快照')
    }
    const snapshot = {
      runId: sourceRun.id,
      cwd: sourceRun.cwd ?? null,
      branch: sourceRun.branch ?? null,
      base: sourceRun.base ?? null,
      target: sourceRun.target ?? null,
      status: sourceRun.status,
      commitHash: sourceRun.commitHash ?? null,
      result: redact(text(sourceRun.result)).slice(-8000),
      ...inherited.snapshot
    }
    return {snapshot, inherited: object(inherited.inherited) ? clone(inherited.inherited) : {}}
  }

  private childPrompt(task: WorkflowTask, run: WorkflowRun, step: WorkflowStep,
    module: WorkflowModule, snapshot: Row): string {
    const rolePrompt = resolvedPrompt(step, module)
    const snapshotText = JSON.stringify(snapshot, null, 2).slice(0, 12000)
    return [
      rolePrompt,
      '来源工单\n' + task.id + ' · ' + task.title,
      '来源任务说明\n' + task.prompt,
      '来源 Run\n' + run.id + ' · ' + run.status,
      '实际 Git 快照\n' + snapshotText,
      '来源结果\n' + (redact(text(run.result)).slice(-8000) || '（无最终结果）'),
      '本阶段\n' + step.id + ' · ' + text(module.title || module.id),
      '请在独立工作树完成本阶段并提交待验收结果。说明实际改动、测试命令和结果；不要创建或触发其他角色流程，下一阶段由来源工单验收本工单后启动。'
    ].filter(Boolean).join('\n\n')
  }

  private prepareSteps(task: WorkflowTask, modules: WorkflowModule[]): WorkflowStep[] {
    const saved = workflowArray(task.workflow)
    // Empty plans can opt into automatic review. Git integration and document milestones each have their own event.
    const steps = saved.length ? saved : defaultSteps(modules)
    const byId = moduleMap(modules)
    const now = new Date().toISOString()

    return steps.map((step) => {
      const module = byId.get(step.moduleId)
      const next = clone(step)
      next.moduleTitle = text(module?.title || step.moduleTitle || step.moduleId)
      if (isAccepted(next) || isActive(next)) return next

      if (!module || !configurable(module)) {
        next.lastError = module ? '核心服务不能作为角色步骤' : '模块未注册'
        next.status = next.status || 'pending'
        return next
      }
      if (!module.enabled) {
        next.lastError = '模块已停用；启用后可手工重试'
        next.status = next.status || 'pending'
        return next
      }

      // 未开始、失败或停用的步骤读取当前模块配置；已开始步骤保留创建时的快照。
      next.profileId = text(step.profileId).trim() || text(module.profileId).trim() || text(task.profileId).trim()
      next.prompt = text(step.prompt).trim() || text(module.prompt).trim()
      next.trigger = text(step.trigger).trim() || triggerMode(module)
      next.updatedAt = next.updatedAt || now
      return next
    })
  }

  private syncStep(step: WorkflowStep, now: string, sourceTaskId?: string): boolean {
    if (!step.childTaskId || isAccepted(step)) return false
    const child = childOf(this.store, step.childTaskId)
    if (!child) {
      step.lastError = '辅助工单已不存在'
      return transition(step, 'failed', now)
    }

    const run = runOf(this.store, step.childTaskId)
    let childRunId = text(run?.id)
    if (childRunId) step.childRunId = childRunId
    const status = text(child.status).trim()

    if (status === 'done') {
      if (!isAccepted(step)) {
        step.lastError = ''
        step.childResult = redact(text(run?.result)).slice(-8000)
        step.commitHash = text(run?.commitHash)
        step.finishedAt = now
        transition(step, 'accepted', now)
        if (sourceTaskId) this.store.event('workflow.step.accepted', '角色步骤已完成并验收「' + stepName(step) + '」',
          sourceTaskId, childRunId || null, {stepId: step.id, childTaskId: step.childTaskId})
        return true
      }
      return false
    }

    if (status === 'changes_requested') {
      step.lastError = '角色已要求返工，验收依据见关联工单'
      return transition(step, 'failed', now)
    }
    if (status === 'review') return transition(step, 'review', now)
    if (status === 'running') return transition(step, 'running', now)
    if (status === 'queued' || status === 'waiting') return transition(step, 'queued', now)
    if (status === 'cancelled') {
      step.lastError = redact(text(run?.error)) || '辅助工单已取消'
      return transition(step, 'cancelled', now)
    }
    if (status === 'failed' || status === 'blocked' || status === 'external' || status === 'paused') {
      step.lastError = redact(text(run?.error)) || '辅助工单当前为 ' + status
      return transition(step, 'failed', now)
    }

    step.lastError = '辅助工单状态为 ' + (status || '未知')
    return transition(step, 'failed', now)
  }

  private writeSteps(taskId: string, expectedRevision: number, steps: WorkflowStep[]) {
    const result = this.store.db.prepare('UPDATE tasks SET workflow=?,updatedAt=? WHERE id=? AND revision=?')
      .run(JSON.stringify(steps), new Date().toISOString(), taskId, expectedRevision)
    if (Number(result.changes) !== 1) throw new Error('工单流程已变化，请刷新后重试')
  }

  private requestId(sourceTaskId: string, stepId: string): string {
    return 'workflow:' + sourceTaskId + ':' + stepId
  }

  private view(task: WorkflowTask, steps: WorkflowStep[], sourceRun: WorkflowRun | null): WorkflowView {
    const applicable = isEligibleSource(task) && !isSharedReadonly(sourceRun)
    const incomplete = steps.find((step) => !isAccepted(step))
    const blocked = steps.find((step) => isFailed(step) || isDisabled(step))
    let state = 'idle'
    if (!applicable) state = 'not_applicable'
    else if (steps.length === 0) state = 'complete'
    else if (!incomplete) state = 'complete'
    else if (task.status !== 'review' && !steps.some((step) => step.childTaskId)) state = 'waiting_source'
    else if (blocked) state = 'blocked'
    else if (steps.some((step) => text(step.status) === 'review')) state = 'waiting_acceptance'
    else if (steps.some((step) => isActive(step))) state = 'running'
    else state = 'pending'

    const canAccept = applicable ? steps.every((step) => isAccepted(step)) : true
    return {
      sourceTaskId: task.id,
      applicable,
      state,
      steps: steps.map(clone),
      nextStepId: incomplete?.id ?? null,
      canAccept,
      blockedReason: blocked ? '第 ' + (steps.indexOf(blocked) + 1) + ' 步「' + stepName(blocked) + '」' +
        (isDisabled(blocked) ? '已停用' : '失败') + (blocked.lastError ? '：' + blocked.lastError : '') : null,
      sourceRunId: sourceRun?.id ?? null
    }
  }
}

export function createWorkflowRunner(store: Store, ports: WorkflowCorePorts): WorkflowRunner {
  return new WorkflowRunner(store, ports)
}
