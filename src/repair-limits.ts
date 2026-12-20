import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { review } from './git.ts'
import { gitAsync } from './git-async.ts'
import { runtimePolicy } from './runtime-policy.ts'
import { roleReviewState, type RoleReview } from './assurance.ts'
import { nonempty, now, redact, type Store } from './store.ts'

/**
 * 连续返工熔断。
 *
 * 计数只使用来源工单同一父运行下、真实子执行已经完成的 review 角色结论。
 * 同一子执行的幂等重放不会新增记录；Git 角色的退回和质量转 Git 不计入。
 * 返工草稿不会增加计数，也不会被当作模型调用。
 */

export const defaultMaxRepairRounds = 3
const maxRepairRoundsLimit = 50
const reviewModes = new Set(['quality', 'integrate', 'retry'])
const activeChildStatuses = new Set(['queued', 'waiting', 'starting', 'running', 'waiting_user', 'review'])

export type RepairReviewMode = 'quality' | 'integrate' | 'retry'

export interface RepairReturnRecord {
  reviewId: string
  childTaskId: string
  childRunId: string
  revision: string
  finishedAt: string | null
  repairId: string | null
  repairDispatched: boolean
}

export interface RepairRecord {
  id: string
  status: string
  requested: boolean
  dispatched: boolean
  runCount: number
  revision: string
  origin: string
  runId: string
}

export interface RepairLimitState {
  taskId: string
  runId: string | null
  revision: string | null
  limit: number
  count: number
  remaining: number
  blocked: boolean
  queued: boolean
  passed: boolean
  /** 达到上限且当前版本没有排队或通过的复核时，才需要主动确认。 */
  needsConfirmation: boolean
  lastPass: {
    reviewId: string
    childTaskId: string
    childRunId: string
    revision: string
    finishedAt: string | null
  } | null
  returns: RepairReturnRecord[]
  repairs: RepairRecord[]
  dispatchedRepairs: number
}

export interface RepairLimitStateInput {
  runId?: string
  revision?: string | null
}

export interface RepairOverrideInput {
  acknowledged: boolean
  /** 用户在界面实际看到的交付版本，必须与本次请求使用的源修订一致。 */
  revision: string
  note?: string
}

export interface RepairReviewGateInput {
  taskId: string
  requestId: string
  mode?: RepairReviewMode
  runId?: string
  revision?: string
  expectedRevision?: number
  /** 调用方已经用同一份工作树算出 revision 时设为 false，避免重复计算。 */
  verifyRevision?: boolean
  override?: RepairOverrideInput
}

export interface RepairLimitDecision {
  allowed: true
  reason: 'under-limit' | 'already-queued' | 'already-passed' | 'replay' | 'override'
  state: RepairLimitState
  requestId: string
  overrideNote: string
}

export class RepairLimitReachedError extends Error {
  readonly code = 'REPAIR_LIMIT'
  readonly state: RepairLimitState
  readonly requestId: string

  constructor(state: RepairLimitState, requestId: string) {
    super('连续退回 ' + state.count + ' 次，已达到项目上限 ' + state.limit +
      ' 次。可先修正代码或查看记录，再明确授权本版本继续一次')
    this.name = 'RepairLimitReachedError'
    this.state = state
    this.requestId = requestId
  }
}

export function repairLimitFor(store: Store): number {
  const configured = runtimePolicy(store).maxRepairRounds
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= maxRepairRoundsLimit
    ? configured
    : defaultMaxRepairRounds
}

function safeTask(store: Store, taskId: unknown): any | null {
  if (typeof taskId !== 'string' || !taskId.trim()) return null
  try {
    return store.task(taskId.trim())
  } catch {
    return null
  }
}

function latestRunOf(store: Store, taskId: string): any | null {
  try {
    return store.latest(taskId)
  } catch {
    return null
  }
}

function workflowOf(task: any): any[] {
  try {
    const value = JSON.parse(String(task?.workflow ?? '[]'))
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function revisionFromPlan(store: Store, taskId: string, runId: string | null): string | null {
  const plan = store.get('assurance.plan.' + taskId)
  return plan && plan.runId === runId && typeof plan.revision === 'string' && plan.revision
    ? plan.revision
    : null
}

function revisionFromReviews(reviews: RoleReview[], runId: string | null): string | null {
  const match = reviews
    .filter((item) => item.roleId === 'review' && item.runId === runId && !!item.revision)
    .sort((left, right) => (right.finishedEventSeq ?? 0) - (left.finishedEventSeq ?? 0))
  return match[0]?.revision ?? null
}

const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries([
    'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE', 'GIT_PREFIX',
    'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_REPLACE_REF_BASE'
  ].map(name => [name, undefined])),
  GIT_NO_REPLACE_OBJECTS: '1'
}
const gitOidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function reviewRevision(store: Store, run: any): string | null {
  if (!run?.cwd) return null
  try {
    return review(store.root, run).revision
  } catch {
    return null
  }
}

/** 非阻塞冻结工作树 head/tree，供 Core assurance.state 避免同步 spawnSync 阻塞事件循环。 */
export async function reviewRevisionAsync(
  run: {cwd?: string | null; branch?: string | null} | null | undefined,
  signal?: AbortSignal
): Promise<string | null> {
  if (!run?.cwd || !run.branch || signal?.aborted) return null
  const cwd = run.cwd
  const expectedBranch = run.branch
  let scratchDir: string | undefined
  try {
    const expectedRef = 'refs/heads/' + expectedBranch
    const branch = (await gitAsync(cwd, ['symbolic-ref', 'HEAD'], {
      signal, env: isolatedGitEnv, maxBytes: 4096
    })).stdout.trim()
    if (branch !== expectedRef) return null
    const head = (await gitAsync(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], {
      signal, env: isolatedGitEnv, maxBytes: 4096
    })).stdout.trim()
    if (!gitOidPattern.test(head)) return null
    scratchDir = await mkdtemp(path.join(tmpdir(), 'ao-rev-'))
    const indexEnv: NodeJS.ProcessEnv = {...isolatedGitEnv, GIT_INDEX_FILE: path.join(scratchDir, 'index')}
    await gitAsync(cwd, ['read-tree', head], {signal, env: indexEnv, maxBytes: 4096})
    await gitAsync(cwd, ['add', '-A', '--', '.'], {signal, env: indexEnv})
    const tree = (await gitAsync(cwd, ['write-tree'], {signal, env: indexEnv, maxBytes: 4096})).stdout.trim()
    if (!gitOidPattern.test(tree)) return null
    const headAfter = (await gitAsync(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], {
      signal, env: isolatedGitEnv, maxBytes: 4096
    })).stdout.trim()
    const branchAfter = (await gitAsync(cwd, ['symbolic-ref', 'HEAD'], {
      signal, env: isolatedGitEnv, maxBytes: 4096
    })).stdout.trim()
    if (headAfter !== head || branchAfter !== expectedRef) return null
    return head + '/' + tree
  } catch {
    return null
  } finally {
    if (scratchDir) {
      await rm(scratchDir, {recursive: true, force: true, maxRetries: 8, retryDelay: 40}).catch(() => {})
    }
  }
}

function sourceBinding(store: Store, input: RepairReviewGateInput): {run: any; runId: string; revision: string} {
  const task = store.task(nonempty(input?.taskId, '来源工单 ID'))
  if (input?.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
    throw new Error('工单已变化，请刷新后重试')
  }
  let run: any
  if (input?.runId) {
    run = store.run(input.runId)
  } else {
    run = latestRunOf(store, task.id)
    if (!run) throw new Error('工单还没有可复核的执行')
  }
  if (String(run.taskId) !== task.id) throw new Error('来源执行不属于该工单')
  if (String(run.status) !== 'succeeded') throw new Error('来源执行尚未成功完成')
  let revision: string | null
  if (input?.revision && input.verifyRevision === false) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(input.revision)) throw new Error('源修订格式无效')
    revision = input.revision
  } else {
    revision = reviewRevision(store, run)
    if (!revision) throw new Error('无法确定当前源修订，请刷新工单工作树后再试')
    if (input?.revision && input.revision !== revision) {
      throw new Error('源修订已变化，请刷新后重新请求')
    }
  }
  return {run, runId: String(run.id), revision}
}

function reviewComparator(left: RoleReview, right: RoleReview): number {
  const leftSeq = left.finishedEventSeq ?? Number.MAX_SAFE_INTEGER
  const rightSeq = right.finishedEventSeq ?? Number.MAX_SAFE_INTEGER
  if (leftSeq !== rightSeq) return leftSeq - rightSeq
  const byTime = left.createdAt.localeCompare(right.createdAt)
  return byTime !== 0 ? byTime : left.id.localeCompare(right.id)
}

function realReview(store: Store, record: RoleReview, cache: Map<string, any>): boolean {
  if (!record.childRunId) return false
  let run = cache.get(record.childRunId)
  if (run === undefined) {
    try {
      run = store.run(record.childRunId)
    } catch {
      run = null
    }
    cache.set(record.childRunId, run)
  }
  return !!run && String(run.taskId) === record.childTaskId && String(run.status) === 'succeeded' &&
    typeof run.sessionId === 'string' && !!run.sessionId.trim()
}

function latestChildRun(store: Store, childTaskId: string): string | null {
  const row = store.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1')
    .get(childTaskId) as any
  return row ? String(row.id) : null
}

function repairsFor(store: Store, taskId: string): any[] {
  const value = store.get('assurance.repairs.' + taskId, [])
  return Array.isArray(value) ? value : []
}

function repairRecords(store: Store, taskId: string, runId: string | null): RepairRecord[] {
  return repairsFor(store, taskId)
    .filter((item) => !runId || item?.runId === runId)
    .map((item) => {
      const task = safeTask(store, item?.id)
      const count = task
        ? Number((store.db.prepare('SELECT COUNT(*) AS value FROM runs WHERE taskId=?').get(task.id) as any)?.value ?? 0)
        : 0
      return {
        id: String(item?.id ?? ''),
        status: String(task?.status ?? 'missing'),
        requested: Number(task?.requested ?? 0) === 1,
        dispatched: Number(task?.requested ?? 0) === 1 || count > 0,
        runCount: count,
        revision: String(item?.revision ?? ''),
        origin: String(item?.origin ?? ''),
        runId: String(item?.runId ?? '')
      }
    })
    .filter((item) => !!item.id)
}

export function repairLimitState(store: Store, taskId: string, input: RepairLimitStateInput = {}): RepairLimitState {
  const task = store.task(nonempty(taskId, '来源工单 ID'))
  const run = input.runId ? (() => {
    try {
      return store.run(input.runId)
    } catch {
      return null
    }
  })() : latestRunOf(store, task.id)
  const runId = run && String(run.taskId) === task.id ? String(run.id) : null
  const history = roleReviewState(store, task.id).history
  const liveRevision = input.revision !== undefined ? input.revision : (run ? reviewRevision(store, run) : null)
  const revision = liveRevision || revisionFromPlan(store, task.id, runId) || revisionFromReviews(history, runId)
  const limit = repairLimitFor(store)
  const cache = new Map<string, any>()

  const ordered = history
    .filter((item) => item.roleId === 'review' && item.runId === runId && !!item.decision && realReview(store, item, cache))
    .sort(reviewComparator)

  let count = 0
  let lastPass: RepairLimitState['lastPass'] = null
  let streak: RoleReview[] = []
  for (const item of ordered) {
    if (item.decision === 'pass') {
      count = 0
      streak = []
      lastPass = {
        reviewId: item.id,
        childTaskId: item.childTaskId,
        childRunId: String(item.childRunId),
        revision: item.revision,
        finishedAt: item.finishedAt
      }
    } else if (item.decision === 'changes') {
      count += 1
      streak.push(item)
    }
  }

  const repairs = repairRecords(store, task.id, runId)
  const repairByOrigin = new Map(repairs.map((item) => [item.origin, item]))
  const returns = streak.map((item) => {
    const repair = repairByOrigin.get(item.childTaskId)
    return {
      reviewId: item.id,
      childTaskId: item.childTaskId,
      childRunId: String(item.childRunId),
      revision: item.revision,
      finishedAt: item.finishedAt,
      repairId: repair?.id ?? null,
      repairDispatched: repair?.dispatched ?? false
    }
  })

  const queued = revision
    ? history.some((item) => {
        if (item.roleId !== 'review' || item.runId !== runId || item.revision !== revision || item.decision) return false
        const child = safeTask(store, item.childTaskId)
        return !!child && activeChildStatuses.has(String(child.status))
      }) || workflowOf(task).some((step) => {
        if (step?.moduleId !== 'review' || step?.snapshot?.revision !== revision) return false
        const child = safeTask(store, step.childTaskId)
        return !!child && activeChildStatuses.has(String(child.status))
      })
    : false

  const sameRevision = revision
    ? history
        .filter((item) => item.roleId === 'review' && item.runId === runId && item.revision === revision && !!item.decision)
        .sort(reviewComparator)
    : []
  const latestForRevision = sameRevision.at(-1) ?? null
  const passed = !!latestForRevision && latestForRevision.decision === 'pass' &&
    realReview(store, latestForRevision, cache) &&
    latestChildRun(store, latestForRevision.childTaskId) === latestForRevision.childRunId

  const blocked = count >= limit
  return {
    taskId: task.id,
    runId,
    revision,
    limit,
    count,
    remaining: Math.max(0, limit - count),
    blocked,
    queued,
    passed,
    needsConfirmation: blocked && !queued && !passed,
    lastPass,
    returns,
    repairs,
    dispatchedRepairs: repairs.filter((item) => item.dispatched).length
  }
}

function blockKey(requestId: string): string {
  return 'repair.block.' + requestId
}

function blockBinding(input: {taskId: string; runId: string; revision: string; mode: RepairReviewMode}) {
  return [input.taskId, input.runId, input.revision, input.mode].join('\n')
}

function sanitizedNote(value: unknown): string {
  return typeof value === 'string' ? redact(value).trim().slice(0, 500) : ''
}

/**
 * 只做判定，不消费放行，也不发起执行。
 *
 * requestAcceptance 和 assurance.retry 在各自的写事务内调用
 * recordRepairOverride，确保只有真正落盘了请求或重试才记一次放行。
 */
export function repairReviewGate(store: Store, input: RepairReviewGateInput): RepairLimitDecision {
  const taskId = nonempty(input?.taskId, '来源工单 ID')
  const requestId = nonempty(input?.requestId, '操作 ID')
  if (requestId.length > 160) throw new Error('操作 ID 过长')
  const mode = input?.mode ?? 'quality'
  if (!reviewModes.has(mode)) throw new Error('不支持的复核方式')
  const source = sourceBinding(store, input)
  const state = repairLimitState(store, taskId, {runId: source.runId, revision: source.revision})

  const receipt = mode === 'retry'
    ? store.get('assurance.retry.' + requestId)
    : store.get('assurance.request.' + requestId)
  if (receipt) return {allowed: true, reason: 'replay', state, requestId, overrideNote: ''}
  if (state.queued) return {allowed: true, reason: 'already-queued', state, requestId, overrideNote: ''}
  if (state.passed) return {allowed: true, reason: 'already-passed', state, requestId, overrideNote: ''}
  if (state.count < state.limit) {
    return {allowed: true, reason: 'under-limit', state, requestId, overrideNote: ''}
  }

  if (input?.override?.acknowledged === true) {
    if (typeof input.override.revision !== 'string' || input.override.revision !== source.revision) {
      throw new Error('交付版本已变化，请刷新后重新确认本次放行')
    }
    return {
      allowed: true,
      reason: 'override',
      state,
      requestId,
      overrideNote: sanitizedNote(input.override.note)
    }
  }

  const binding = blockBinding({taskId, runId: source.runId, revision: source.revision, mode})
  const previousBlock = store.get(blockKey(requestId))
  if (previousBlock && previousBlock.binding !== binding) {
    throw new Error('操作 ID 已用于其他版本的返工检查')
  }
  if (!previousBlock) {
    store.transaction(() => {
      const seq = store.event('repair.limit.blocked',
        '连续退回 ' + state.count + ' 次，已达到项目上限 ' + state.limit + ' 次；已暂停发起新的付费质量复核',
        taskId, source.runId, {
          requestId,
          revision: source.revision,
          mode,
          count: state.count,
          limit: state.limit
        })
      store.set(blockKey(requestId), {
        binding,
        taskId,
        runId: source.runId,
        revision: source.revision,
        mode,
        eventSeq: seq,
        createdAt: now()
      })
    })
  }
  throw new RepairLimitReachedError(state, requestId)
}

/**
 * 必须在请求或重试的同一个写事务内调用。先写入源请求回执，再记授权和
 * 使用事件；事务回滚时，放行记录一并回滚，不会提前消费。
 */
export function recordRepairOverride(store: Store, decision: RepairLimitDecision, note?: string): void {
  if (decision.reason !== 'override') return
  const key = 'repair.overrideUsed.' + decision.requestId
  if (store.get(key)) return
  const state = decision.state
  const data = {
    requestId: decision.requestId,
    revision: state.revision,
    runId: state.runId,
    count: state.count,
    limit: state.limit,
    note: sanitizedNote(note ?? decision.overrideNote)
  }
  const authorized = store.event('repair.limit.override',
    '已明确授权本版本再复核一次', state.taskId, state.runId, data)
  const used = store.event('repair.limit.overrideUsed',
    '已使用本版本的单独放行', state.taskId, state.runId, {...data, overrideEventSeq: authorized})
  store.set(key, {
    requestId: decision.requestId,
    revision: state.revision,
    runId: state.runId,
    eventSeq: authorized,
    usedEventSeq: used,
    createdAt: now()
  })
}
