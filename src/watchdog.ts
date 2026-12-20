import type { Store } from './store.ts'

/**
 * 程序化 Watchdog。
 *
 * 这里只读取既有的任务、执行、请求和事件记录，不启动定时唤醒，也不改变
 * Run 状态。无进展只表示观察窗口内没有新的执行记录，不能据此判断模型或
 * 进程是否仍在运行。
 */

export const WATCHDOG_STATE_VERSION = 1
export const WATCHDOG_DEFAULT_LIMIT = 100
export const WATCHDOG_MAX_LIMIT = 500
export const WATCHDOG_DEFAULT_SILENCE_MS = 10 * 60_000
export const WATCHDOG_MAX_SILENCE_MS = 10 * 60_000
export const WATCHDOG_ATTENTION_EVENT = 'watchdog.attention'
export const WATCHDOG_MONITOR_INTERVAL_MS = 15_000
export const WATCHDOG_ATTENTION_OPERATION_PREFIX = 'watchdog.attention:'

export const WATCHDOG_CATEGORIES = Object.freeze([
  'waiting_user',
  'long_silence',
  'blocked',
  'active',
  'terminal',
] as const)

export type WatchdogCategory = typeof WATCHDOG_CATEGORIES[number]
export type WatchdogSeverity = 'info' | 'warning'
export type WatchdogExecutionState = 'waiting_human' | 'exited' | 'active' | 'blocked'
export type WatchdogThresholdSource = 'default' | 'profile-half' | 'profile-half-capped'

/** 只有这些记录表示执行侧仍在产生新的可观察进展。 */
export const WATCHDOG_PROGRESS_EVENT_TYPES = Object.freeze([
  'run.starting',
  'run.started',
  'session',
  'activity',
  'assistant',
  'diagnostic',
  'user.answered',
  'user.steer',
  'native.follow',
  'run.synced',
] as const)

const progressEventTypes = new Set<string>(WATCHDOG_PROGRESS_EVENT_TYPES)
const activeRunStatuses = new Set(['starting', 'running', 'stopping'])
const waitingRunStatuses = new Set(['waiting_user', 'waiting_input'])
const monitoredRunStatuses = new Set([...activeRunStatuses, ...waitingRunStatuses])
const requestBearingRunStatuses = new Set(['starting', 'running', 'stopping', 'waiting_user', 'waiting_input'])
const terminalRunStatuses = new Set([
  'succeeded',
  'completed',
  'failed',
  'cancelled',
  'lost',
  'stopped',
  'interrupted',
  'paused',
])
const terminalTaskStatuses = new Set(['done', 'cancelled', 'changes_requested', 'superseded'])
const failedRunStatuses = new Set(['failed', 'cancelled', 'lost', 'stopped', 'interrupted'])
const interactionEventTypes = new Set(['approval', 'run.approval', 'user_input', 'run.user_input'])

const quotaEventTypes = new Set([
  'quota', 'quota.blocked', 'quota_blocked', 'run.quota_blocked', 'quota.exhausted',
  'rate.limit', 'rate_limit', 'rate_limited', 'run.rate_limited', 'run.failed', 'diagnostic',
])
const explicitQuotaEvents = new Set(['quota.blocked', 'quota_blocked', 'run.quota_blocked', 'quota.exhausted'])

export interface WatchdogEvent {
  seq?: number
  at?: string
  type?: string
  message?: string
  taskId?: string | null
  runId?: string | null
  data?: any
}

export interface WatchdogPendingRequest {
  requestId: string
  question: string
  choices: string[]
  approval: boolean
  requestedAt: string | null
  detail: string
}

export interface WatchdogSafeAction {
  id: 'view_task' | 'view_run' | 'view_request'
  label: string
  kind: 'task' | 'run' | 'request'
  taskId: string
  runId: string
  requestId?: string
  mutates: false
}

export interface WatchdogDiagnostic {
  code: string
  summary: string
  runAgeMs: number
  noProgressMs: number
  waitingMs: number | null
  timeoutMs: number | null
  thresholdMs: number
  thresholdSource: WatchdogThresholdSource
  liveness: 'not_inferred'
  modelHealth: 'unknown'
  processHealth: 'unknown'
}

export type WatchdogProgressPhase = 'starting' | 'running' | 'stopping' | 'waiting_approval' |
  'waiting_input' | 'waiting_review' | 'quota_blocked' | 'long_silence' | 'blocked' | 'terminal'

export interface WatchdogStructuredStatus {
  lastContact: {
    at: string | null
    ageMs: number | null
    eventType: string | null
    label: string
  }
  progress: {
    phase: WatchdogProgressPhase
    summary: string
    silenceMs: number
    overThreshold: boolean
  }
  pendingApproval: {
    waiting: boolean
    count: number
    approvalCount: number
    inputCount: number
    oldestRequestedAt: string | null
    waitingMs: number | null
    summary: string
  }
  quotaBlocked: {
    blocked: boolean
    reason: string | null
    resetsAt: string | null
    remainingMs: number | null
    scope: string | null
    usedPercent: number | null
  }
}

export interface WatchdogEntry {
  id: string
  taskId: string
  taskTitle: string
  taskStatus: string
  taskKind: string
  runId: string
  runStatus: string
  profileId: string
  profileName: string
  adapter: string
  category: WatchdogCategory
  executionState: WatchdogExecutionState
  severity: WatchdogSeverity
  terminal: boolean
  liveness: 'unknown'
  live: boolean
  startedAt: string | null
  updatedAt: string | null
  lastProgressAt: string | null
  lastProgressSeq: number | null
  lastEventAt: string | null
  noProgressMs: number
  runAgeMs: number
  waitingMs: number | null
  timeoutMs: number | null
  thresholdMs: number
  thresholdSource: WatchdogThresholdSource
  pendingRequests: WatchdogPendingRequest[]
  diagnostic: WatchdogDiagnostic
  structuredStatus: WatchdogStructuredStatus
  safeActions: WatchdogSafeAction[]
}

export interface WatchdogAttention {
  seq: number
  at: string | null
  taskId: string | null
  runId: string | null
  phaseId: string
  message: string
  noProgressMs: number
  thresholdMs: number
}

export interface WatchdogMonitorStatus {
  enabled: boolean
  timerActive: boolean
  activeRuns: number
  intervalMs: number
  eventType: string
  emittedThisProcess: number
  lastTickAt: string | null
  lastAttentionAt: string | null
  lastError: string
}

type LiveActivityReader = (runId: string) => {at: string; message: string} | undefined

export interface WatchdogMonitorOptions {
  store: Store
  isEnabled: () => boolean
  liveRunIds?: () => Iterable<string>
  liveActivity?: LiveActivityReader
  intervalMs?: number
  now?: () => number
}

export interface WatchdogCounts {
  total: number
  active: number
  waitingUser: number
  longSilence: number
  blocked: number
  terminal: number
  attention: number
  /** Absent when none, preserving the shape seen by older consumers. */
  quotaBlocked?: number
}

export interface WatchdogState {
  version: number
  generatedAt: string
  readOnly: true
  status: 'ok' | 'attention'
  filters: {taskId: string | null; runId: string | null; includeTerminal: boolean}
  counts: WatchdogCounts
  summary: string
  truncated: boolean
  capabilities: {
    readOnly: true
    autoWake: false
    autoKill: false
    autoRetry: false
    infersDeathFromSilence: false
  }
  entries: WatchdogEntry[]
  recentAttention: WatchdogAttention[]
  monitor?: WatchdogMonitorStatus
}

export interface WatchdogBuildInput {
  tasks?: any[]
  runs?: any[]
  events?: WatchdogEvent[]
  latestEvents?: Map<string, WatchdogEvent>
  latestProgress?: Map<string, WatchdogEvent>
  liveRunIds?: Iterable<string>
  liveActivity?: LiveActivityReader
  now?: string | number | Date
  taskId?: string
  runId?: string
  limit?: number
  maxEntries?: number
  includeTerminal?: boolean
}

function text(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function clip(value: unknown, max = 240): string {
  const valueText = text(value)
  return valueText.length <= max ? valueText : valueText.slice(0, max) + '…'
}

/** Sanitize complete strings before truncation; quoted credentials may contain spaces. */
function safeSummary(value: unknown, max = 180): string {
  const safe = text(value)
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, '[已隐藏]')
    .replace(/(?:\bsk-[a-z0-9_-]{12,}|\bgh[pousr]_[a-z0-9_]{12,}|\bgithub_pat_[a-z0-9_]{12,}|\bBearer\s+[a-z0-9_.~+/\-=]{8,})/gi, '[已隐藏]')
    .replace(/((?:\b(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|(?:client[-_]?)?secret)|凭据)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s,;}]+)/gi, '$1[已隐藏]')
    .replace(/(--(?:api[-_]key|token|password|secret)\s+)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s,;}]+)/gi, '$1[已隐藏]')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .trim()
  return clip(safe, max)
}

function timeOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const raw = text(value).trim()
  if (!raw) return null
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

function isoOf(value: unknown): string | null {
  const parsed = timeOf(value)
  return parsed == null ? null : new Date(parsed).toISOString()
}

function safeDuration(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function durationText(ms: number): string {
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

function eventRecord(value: any): WatchdogEvent | null {
  if (!value || typeof value !== 'object') return null
  return {
    seq: Number.isSafeInteger(value.seq) ? value.seq : undefined,
    at: value.at == null ? undefined : text(value.at),
    type: value.type == null ? undefined : text(value.type),
    message: value.message == null ? undefined : text(value.message),
    taskId: value.taskId == null ? null : text(value.taskId),
    runId: value.runId == null ? null : text(value.runId),
    data: value.data,
  }
}

function newerEvent(candidate: WatchdogEvent, current: WatchdogEvent | undefined): boolean {
  if (!current) return true
  if (candidate.seq != null && current.seq != null) return candidate.seq >= current.seq
  return (timeOf(candidate.at) ?? -Infinity) >= (timeOf(current.at) ?? -Infinity)
}

function keepLatest(map: Map<string, WatchdogEvent>, runId: string, event: WatchdogEvent) {
  if (newerEvent(event, map.get(runId))) map.set(runId, event)
}

function eventMaps(input: WatchdogBuildInput) {
  const latest = new Map<string, WatchdogEvent>(input.latestEvents ?? [])
  const progress = new Map<string, WatchdogEvent>(input.latestProgress ?? [])
  const contact = new Map<string, WatchdogEvent>()
  const quota = new Map<string, WatchdogEvent>()
  const quotaSignal = new Map<string, WatchdogEvent>()
  const failure = new Map<string, WatchdogEvent>()
  const addSignal = (runId: string, event: WatchdogEvent) => {
    const type = event.type ?? ''
    if (timeOf(event.at) != null && (progressEventTypes.has(type) || interactionEventTypes.has(type))) {
      keepLatest(contact, runId, event)
    }
    if (type === 'quota') keepLatest(quota, runId, event)
    else if (type === 'run.failed') keepLatest(failure, runId, event)
    else if (quotaEventTypes.has(type) && (type !== 'diagnostic' || explicitQuota(event.data))) keepLatest(quotaSignal, runId, event)
  }
  for (const [runId, event] of latest) addSignal(runId, event)
  for (const [runId, event] of progress) addSignal(runId, event)
  for (const raw of Array.isArray(input.events) ? input.events : []) {
    const event = eventRecord(raw)
    if (!event?.runId) continue
    keepLatest(latest, event.runId, event)
    if (progressEventTypes.has(event.type ?? '')) keepLatest(progress, event.runId, event)
    addSignal(event.runId, event)
  }
  return {latest, progress, contact, quota, quotaSignal, failure}
}

function runOrder(run: any): number {
  if (Number.isSafeInteger(run?.rowid)) return run.rowid
  return timeOf(run?.startedAt) ?? 0
}

function latestRunByTask(runs: any[]): Map<string, any> {
  const result = new Map<string, any>()
  for (const run of runs) {
    const taskId = text(run?.taskId).trim()
    if (!taskId || !text(run?.id).trim()) continue
    const current = result.get(taskId)
    if (!current || runOrder(run) > runOrder(current)) result.set(taskId, run)
  }
  return result
}

function profileOf(run: any): any {
  if (run?.profile && typeof run.profile === 'object') return run.profile
  if (typeof run?.profile !== 'string') return {}
  try {
    const parsed = JSON.parse(run.profile)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function timeoutOf(profile: any): number | null {
  const value = Number(profile?.timeoutMs)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function silenceThresholdFor(timeoutMs: number | null): {thresholdMs:number; thresholdSource:WatchdogThresholdSource} {
  if (timeoutMs == null || timeoutMs <= 0) {
    return {thresholdMs:WATCHDOG_DEFAULT_SILENCE_MS, thresholdSource:'default'}
  }
  const half = Math.max(1, Math.floor(timeoutMs / 2))
  return half > WATCHDOG_MAX_SILENCE_MS
    ? {thresholdMs:WATCHDOG_MAX_SILENCE_MS, thresholdSource:'profile-half-capped'}
    : {thresholdMs:half, thresholdSource:'profile-half'}
}

function thresholdBasisText(source: WatchdogThresholdSource): string {
  if (source === 'profile-half') return '执行时限的一半'
  if (source === 'profile-half-capped') return '执行时限的一半，按 10 分钟封顶'
  return '默认 10 分钟观察阈值'
}

function choiceList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()).slice(0, 8) : []
}

function looksLikeApproval(request: any): boolean {
  if (interactionEventTypes.has(text(request?.interactionType))) return text(request?.interactionType).endsWith('approval')
  if (typeof request?.approval === 'boolean') return request.approval
  const choices = choiceList(request?.options ?? request?.decisions).map(item => item.toLowerCase())
  return choices.some(item => ['accept', 'allowed-once', 'reject', 'rejected', 'decline', 'cancel', 'cancelled', 'allow', 'deny'].includes(item))
}

function requestDetail(request: any): string {
  const preview = request?.request && typeof request.request === 'object' ? request.request : request
  const entries = [
    ['工具', preview?.tool],
    ['命令', preview?.command],
    ['路径', preview?.path],
    ['原因', preview?.reason],
  ]
  return entries.filter(([, value]) => typeof value === 'string' && value.trim())
    .map(([name, value]) => name + ' ' + safeSummary(value, 120)).join(' · ')
}

function pendingRequests(run: any): WatchdogPendingRequest[] {
  if (!Array.isArray(run?.pendingRequests)) return []
  return run.pendingRequests.slice(0, 10).map((request: any) => {
    const requestId = text(request?.requestId ?? request?.id).trim()
    return {
      requestId,
      question: safeSummary(request?.question ?? request?.message ?? 'Worker 请求确认', 500),
      choices: choiceList(request?.options ?? request?.decisions).map(choice => safeSummary(choice, 180)),
      approval: looksLikeApproval(request),
      requestedAt: isoOf(request?.requestedAt ?? request?.eventAt ?? request?.createdAt ?? run?.updatedAt),
      detail: requestDetail(request),
    }
  }).filter((request: WatchdogPendingRequest) => !!request.requestId)
}

function categoryOf(task: any, run: any, requests: WatchdogPendingRequest[], noProgressMs: number, thresholdMs: number) {
  const taskStatus = text(task?.status)
  const runStatus = text(run?.status)
  if (terminalTaskStatuses.has(taskStatus)) return 'terminal' as const
  if (taskStatus === 'review' && (runStatus === 'succeeded' || runStatus === 'completed')) return 'waiting_user' as const
  if (terminalRunStatuses.has(runStatus)) return 'terminal' as const
  if (requests.length || waitingRunStatuses.has(runStatus)) return 'waiting_user' as const
  if (runStatus === 'quota_blocked' || taskStatus === 'blocked' || taskStatus === 'external') return 'blocked' as const
  if (activeRunStatuses.has(runStatus) && noProgressMs >= thresholdMs) return 'long_silence' as const
  return 'active' as const
}

function executionStateOf(category: WatchdogCategory): WatchdogExecutionState {
  if (category === 'waiting_user') return 'waiting_human'
  if (category === 'terminal') return 'exited'
  if (category === 'blocked') return 'blocked'
  return 'active'
}

function diagnosticFor(input: {
  task: any
  run: any
  category: WatchdogCategory
  requests: WatchdogPendingRequest[]
  runAgeMs: number
  noProgressMs: number
  waitingMs: number | null
  timeoutMs: number | null
  thresholdMs: number
  thresholdSource: WatchdogThresholdSource
}): WatchdogDiagnostic {
  const {task, run, category, requests, runAgeMs, noProgressMs, waitingMs, timeoutMs, thresholdMs, thresholdSource} = input
  const taskStatus = text(task?.status)
  const runStatus = text(run?.status)
  let code = 'ACTIVE'
  let summary = '执行仍在运行，观察窗口内没有触发长静默阈值。'
  if (category === 'waiting_user') {
    const request = requests[0]
    if (request) {
      code = request.approval ? 'WAITING_APPROVAL' : 'WAITING_INPUT'
      summary = (request.approval ? '等待人工审批' : '等待人工回答') +
        '，已等待 ' + durationText(waitingMs ?? 0) + '。请求 ' + request.requestId +
        ' 仍需人工处理，Watchdog 不会自动放行或答复。'
    } else {
      code = 'WAITING_REVIEW'
      summary = '执行已结束，等待人工验收，已等待 ' + durationText(waitingMs ?? 0) + '。'
    }
  } else if (category === 'long_silence') {
    code = 'NO_PROGRESS_OVER_THRESHOLD'
    summary = '已 ' + durationText(noProgressMs) + ' 未记录新的执行进展，达到' + thresholdBasisText(thresholdSource) +
      ' ' + durationText(thresholdMs) + '。这只能说明观察窗口内没有新记录，不能判断模型或进程已终止，活性仍为未知。'
  } else if (category === 'blocked') {
    code = runStatus === 'quota_blocked' ? 'QUOTA_BLOCKED' : 'WAITING_INTERVENTION'
    summary = runStatus === 'quota_blocked'
      ? '执行因额度阻塞，已 ' + durationText(waitingMs ?? noProgressMs) + ' 未继续。需要用户选择后续处理。'
      : '工单处于 ' + (taskStatus || '受阻') + ' 状态，需要人工确认后续处理。'
  } else if (category === 'terminal') {
    code = 'EXITED'
    summary = '执行已退出（' + (runStatus || taskStatus || '未知') + '），无进展计时已在收尾时停止，活性不再推断。'
  } else {
    const timeoutText = timeoutMs == null || timeoutMs === 0 ? '执行配置未设置时限，' : '执行时限为 ' + durationText(timeoutMs) + '，'
    summary = '执行中，已 ' + durationText(noProgressMs) + ' 未记录新的进展。' + timeoutText +
      '连续静默观察阈值为 ' + durationText(thresholdMs) + '（' + thresholdBasisText(thresholdSource) + '），活性未知。'
  }
  return {
    code,
    summary,
    runAgeMs,
    noProgressMs,
    waitingMs,
    timeoutMs,
    thresholdMs,
    thresholdSource,
    liveness: 'not_inferred',
    modelHealth: 'unknown',
    processHealth: 'unknown',
  }
}

function safeActions(taskId: string, runId: string, requests: WatchdogPendingRequest[]): WatchdogSafeAction[] {
  const actions: WatchdogSafeAction[] = [
    {id:'view_task', label:'定位工单', kind:'task', taskId, runId, mutates:false},
    {id:'view_run', label:'定位执行记录', kind:'run', taskId, runId, mutates:false},
  ]
  for (const request of requests.slice(0, 1)) {
    actions.push({
      id:'view_request',
      label: request.approval ? '查看待审批请求' : '查看待回答请求',
      kind:'request',
      taskId,
      runId,
      requestId:request.requestId,
      mutates:false,
    })
  }
  return actions
}

function severityOf(category: WatchdogCategory, runStatus: string): WatchdogSeverity {
  if (category === 'long_silence' || category === 'blocked' || category === 'waiting_user') return 'warning'
  if (category === 'terminal' && failedRunStatuses.has(runStatus)) return 'warning'
  return 'info'
}

function pendingApprovalOf(run: any, nowMs: number): WatchdogStructuredStatus['pendingApproval'] {
  let approvalCount = 0
  let inputCount = 0
  let oldestMs: number | null = null
  if (requestBearingRunStatuses.has(text(run?.status)) && Array.isArray(run?.pendingRequests)) {
    const byId = new Map<string, any>()
    for (const request of run.pendingRequests) {
      const id = text(request?.requestId ?? request?.id).trim()
      if (id) byId.set(id, request)
    }
    for (const request of byId.values()) {
      if (looksLikeApproval(request)) approvalCount += 1
      else inputCount += 1
      const atMs = timeOf(request?.requestedAt) ?? timeOf(request?.eventAt) ?? timeOf(request?.createdAt)
      if (atMs != null && (oldestMs == null || atMs < oldestMs)) oldestMs = atMs
    }
  }
  const count = approvalCount + inputCount
  return {
    waiting:count > 0, count, approvalCount, inputCount,
    oldestRequestedAt:isoOf(oldestMs), waitingMs:oldestMs == null ? null : safeDuration(nowMs - oldestMs),
    summary:count ? count + ' 项待处理（' + approvalCount + ' 项审批 / ' + inputCount + ' 项输入）' : '没有待处理请求',
  }
}

function lastContactOf(contact: WatchdogEvent | undefined, nowMs: number): WatchdogStructuredStatus['lastContact'] {
  const atMs = timeOf(contact?.at)
  if (atMs == null || !contact?.type) {
    return {at:null, ageMs:null, eventType:null, label:'尚无联系记录'}
  }
  const ageMs = safeDuration(nowMs - atMs)
  return {at:isoOf(atMs), ageMs, eventType:contact.type, label:durationText(ageMs) + '前 · ' + contact.type}
}

function quotaResetMs(value: unknown): number | null {
  // Codex reports Unix seconds; persisted evidence may instead use epoch milliseconds or ISO.
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? timeOf(value) : null
  return ms != null && Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : null
}

function quotaFields(data: any) {
  const usedPercent = typeof data?.usedPercent === 'number' && Number.isFinite(data.usedPercent) && data.usedPercent >= 0
    ? data.usedPercent : null
  const scope = typeof data?.scope === 'string' ? safeSummary(data.scope, 48) : ''
  return {usedPercent, scope:scope && !scope.includes('[已隐藏]') ? scope : null, resetMs:quotaResetMs(data?.resetsAt)}
}

function explicitQuota(data: any): boolean {
  if (!data || data.retryable === true) return false
  return data.quotaBlocked === true ||
    ['QUOTA', 'QUOTA_EXHAUSTED', 'INSUFFICIENT_QUOTA'].includes(text(data.code).toUpperCase()) ||
    ['provider_quota', 'account_quota', 'session_budget'].includes(text(data.failureKind).toLowerCase())
}

function isQuotaMessage(value: unknown): boolean {
  return typeof value === 'string' &&
    /^(?:DSH 额度不足|提供方明确报告额度已用尽|Codex 会话预算已用尽|insufficient[_ ]quota\b|quota (?:exceeded|exhausted)\b)/i.test(value.trim())
}

function exhaustedSnapshot(data: any, nowMs: number): boolean {
  const {usedPercent, resetMs} = quotaFields(data)
  return data?.blocked === true || explicitQuota(data) ||
    (usedPercent != null && usedPercent >= 100 && (resetMs == null || resetMs > nowMs))
}

function quotaBlockedOf(run: any, taskStatus: string, progress: WatchdogEvent | undefined,
  snapshot: WatchdogEvent | undefined, signal: WatchdogEvent | undefined, failure: WatchdogEvent | undefined,
  nowMs: number): WatchdogStructuredStatus['quotaBlocked'] {
  const status = text(run?.status)
  const error = typeof run?.error === 'string' ? {message:run.error} : run?.error
  const errorMessage = typeof error?.message === 'string' ? error.message : ''
  const quotaError = explicitQuota(error) || (error?.retryable !== true && isQuotaMessage(errorMessage))
  const runQuota = run?.quota
  const canUseTelemetry = !terminalTaskStatuses.has(taskStatus) && monitoredRunStatuses.has(status)
  // Historical telemetry must not outrank subsequent real progress or a newer reset.
  const latestSignal = snapshot && (!signal || newerEvent(snapshot, signal)) ? snapshot : signal
  const signalBlocked = !!latestSignal && (explicitQuotaEvents.has(latestSignal.type ?? '') ||
    (latestSignal.data?.retryable !== true && (isQuotaMessage(latestSignal.message) ||
      (latestSignal.type === 'quota' ? exhaustedSnapshot(latestSignal.data, nowMs) : explicitQuota(latestSignal.data)))))
  const applies = canUseTelemetry && signalBlocked && !!latestSignal && newerEvent(latestSignal, progress)
  const actualFailure = status === 'failed' && (explicitQuota(failure?.data) || quotaError)
  const blocked = status === 'quota_blocked' || actualFailure || !!applies ||
    (canUseTelemetry && (quotaError || explicitQuota(runQuota) || runQuota?.blocked === true))
  if (!blocked) return {blocked:false, reason:null, resetsAt:null, remainingMs:null, scope:null, usedPercent:null}

  // Use only same-run data; the application-wide profile quota can come from a different run.
  const source = applies ? latestSignal : actualFailure ? failure
    : signal && (explicitQuotaEvents.has(signal.type ?? '') || explicitQuota(signal.data)) ? signal : undefined
  const details = quotaFields(source?.data)
  const metadata = quotaFields(runQuota ?? error ?? run)
  const lastSnapshot = quotaFields(snapshot?.data)
  const scope = details.scope ?? metadata.scope
  const useSnapshot = (lastSnapshot.usedPercent ?? -1) >= 100 && (!scope || !lastSnapshot.scope || scope === lastSnapshot.scope)
  const recentExhaustion = useSnapshot ? lastSnapshot : quotaFields(undefined)
  const resetMs = details.resetMs ?? metadata.resetMs ?? recentExhaustion.resetMs
  const reason = safeSummary(source?.data?.reason ?? source?.message ?? runQuota?.reason ?? errorMessage)
  return {
    blocked:true,
    reason:reason || '已明确记录额度阻塞',
    resetsAt:isoOf(resetMs),
    remainingMs:resetMs == null ? null : safeDuration(resetMs - nowMs),
    scope:scope ?? recentExhaustion.scope,
    usedPercent:details.usedPercent ?? metadata.usedPercent ?? recentExhaustion.usedPercent,
  }
}

function progressPhase(runStatus: string, category: WatchdogCategory, pending: WatchdogStructuredStatus['pendingApproval'],
  quotaBlocked: boolean): WatchdogProgressPhase {
  if (quotaBlocked) return 'quota_blocked'
  if (category === 'terminal') return 'terminal'
  if (pending.approvalCount > 0) return 'waiting_approval'
  if (pending.inputCount > 0 || waitingRunStatuses.has(runStatus)) return 'waiting_input'
  if (category === 'waiting_user') return 'waiting_review'
  if (category === 'long_silence' || category === 'blocked') return category
  if (runStatus === 'starting' || runStatus === 'stopping') return runStatus
  return 'running'
}

function analyse(task: any, run: any, latest: WatchdogEvent | undefined, progress: WatchdogEvent | undefined,
  evidence: {contact?: WatchdogEvent; quota?: WatchdogEvent; quotaSignal?: WatchdogEvent; failure?: WatchdogEvent},
  liveRunIds: Set<string>, nowMs: number): WatchdogEntry {
  const taskId = text(task?.id)
  const runId = text(run?.id)
  const profile = profileOf(run)
  const timeoutMs = timeoutOf(profile)
  const {thresholdMs, thresholdSource} = silenceThresholdFor(timeoutMs)
  const requests = pendingRequests(run)
  const startedMs = timeOf(run?.startedAt)
  const progressMs = timeOf(progress?.at) ?? startedMs
  const previewCategory = categoryOf(task, run, requests, progressMs == null ? 0 : Math.max(0, nowMs - progressMs), thresholdMs)
  const terminal = previewCategory === 'terminal'
  const finishedCandidate = Math.max(
    timeOf(run?.updatedAt) ?? 0,
    timeOf(latest?.at) ?? 0,
    timeOf(progress?.at) ?? 0,
    startedMs ?? 0,
  )
  const endMs = terminal ? (finishedCandidate || nowMs) : nowMs
  const noProgressMs = progressMs == null ? 0 : safeDuration(endMs - progressMs)
  const runAgeMs = startedMs == null ? 0 : safeDuration(endMs - startedMs)
  const category = categoryOf(task, run, requests, noProgressMs, thresholdMs)
  const reviewWaiting = category === 'waiting_user' && !requests.length
  const waitingAt = requests.length
    ? Math.max(...requests.map(request => timeOf(request.requestedAt) ?? startedMs ?? nowMs))
    : reviewWaiting || category === 'blocked'
      ? Math.max(timeOf(run?.updatedAt) ?? 0, progressMs ?? 0)
      : nowMs
  const waitingMs = ['waiting_user', 'blocked'].includes(category) ? safeDuration(nowMs - waitingAt) : null
  const runStatus = text(run?.status)
  const diagnostic = diagnosticFor({task, run, category, requests, runAgeMs, noProgressMs, waitingMs, timeoutMs, thresholdMs, thresholdSource})
  const pendingApproval = pendingApprovalOf(run, nowMs)
  const quotaBlocked = quotaBlockedOf(run, text(task?.status), progress, evidence.quota, evidence.quotaSignal, evidence.failure, nowMs)
  const phase = progressPhase(runStatus, category, pendingApproval, quotaBlocked.blocked)
  const summary = phase === 'quota_blocked' ? quotaBlocked.reason
    : phase === 'waiting_approval' || phase === 'waiting_input' ? (pendingApproval.waiting ? pendingApproval.summary : '等待人工回答')
    : phase === 'starting' ? '正在启动执行'
    : phase === 'stopping' ? '正在停止执行'
    : phase === 'running' ? safeSummary(progress?.message) || null
    : null
  return {
    id: taskId + ':' + runId,
    taskId,
    taskTitle: clip(task?.title ?? taskId, 180),
    taskStatus: text(task?.status),
    taskKind: text(task?.kind, 'worker'),
    runId,
    runStatus,
    profileId: text(profile?.id),
    profileName: clip(profile?.name ?? profile?.id ?? '未记录', 120),
    adapter: text(profile?.adapter),
    category,
    executionState: executionStateOf(category),
    severity: severityOf(category, runStatus),
    terminal,
    liveness: 'unknown',
    live: liveRunIds.has(runId),
    startedAt: isoOf(run?.startedAt),
    updatedAt: isoOf(run?.updatedAt),
    lastProgressAt: isoOf(progress?.at),
    lastProgressSeq: Number.isSafeInteger(progress?.seq) ? Number(progress?.seq) : null,
    lastEventAt: isoOf(latest?.at),
    noProgressMs,
    runAgeMs,
    waitingMs,
    timeoutMs,
    thresholdMs,
    thresholdSource,
    pendingRequests: requests,
    diagnostic,
    structuredStatus: {
      lastContact:lastContactOf(evidence.contact, nowMs),
      progress:{phase, summary:summary ?? safeSummary(diagnostic.summary), silenceMs:noProgressMs, overThreshold:!terminal && noProgressMs >= thresholdMs},
      pendingApproval,
      quotaBlocked,
    },
    safeActions: safeActions(taskId, runId, requests),
  }
}

function normaliseLimit(input: WatchdogBuildInput): number {
  const raw = input.limit ?? input.maxEntries ?? WATCHDOG_DEFAULT_LIMIT
  if (!Number.isSafeInteger(raw) || Number(raw) < 1 || Number(raw) > WATCHDOG_MAX_LIMIT) {
    throw new Error('Watchdog 条目上限须为 1 至 ' + WATCHDOG_MAX_LIMIT + ' 的整数')
  }
  return Number(raw)
}

function filterId(value: unknown, name: string): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string' || !value.trim()) throw new Error(name + ' 无效')
  return value.trim()
}

/** 纯函数分析器。Core 和测试都从这里取得同一套分类规则。 */
export function buildWatchdogState(input: WatchdogBuildInput = {}): WatchdogState {
  const nowMs = timeOf(input.now) ?? Date.now()
  const limit = normaliseLimit(input)
  const includeTerminal = input.includeTerminal !== false
  const taskFilter = filterId(input.taskId, '工单 ID')
  const runFilter = filterId(input.runId, '执行 ID')
  const tasks = Array.isArray(input.tasks) ? input.tasks : []
  const runs = Array.isArray(input.runs) ? input.runs : []
  const taskById = new Map(tasks.map(task => [text(task?.id), task]))
  const runById = new Map(runs.map(run => [text(run?.id), run]))
  const latestByTask = latestRunByTask(runs)
  let selected: Array<{task: any; run: any}> = []

  if (runFilter) {
    const run = runById.get(runFilter)
    if (!run) throw new Error('未找到执行 ' + runFilter)
    const task = taskById.get(text(run.taskId))
    if (!task) throw new Error('执行 ' + runFilter + ' 没有对应的工单记录')
    if (taskFilter && taskFilter !== text(task.id)) throw new Error('执行 ' + runFilter + ' 不属于工单 ' + taskFilter)
    selected = [{task, run}]
  } else if (taskFilter) {
    const task = taskById.get(taskFilter)
    if (!task) throw new Error('未找到工单 ' + taskFilter)
    const run = latestByTask.get(taskFilter)
    if (run) selected = [{task, run}]
  } else {
    for (const [taskId, run] of latestByTask) {
      const task = taskById.get(taskId)
      if (task) selected.push({task, run})
    }
  }

  const {latest, progress, contact, quota, quotaSignal, failure} = eventMaps(input)
  const liveRunIds = new Set([...(input.liveRunIds ?? [])].map(value => text(value)))
  for (const runId of liveRunIds) {
    const activity = input.liveActivity?.(runId)
    if (!activity || (timeOf(activity.at) ?? -Infinity) <= (timeOf(progress.get(runId)?.at) ?? -Infinity)) continue
    const event = {...activity, type:'activity'}
    progress.set(runId, event)
    keepLatest(contact, runId, event)
  }
  let entries = selected.map(({task, run}) => analyse(
    task,
    run,
    latest.get(text(run.id)),
    progress.get(text(run.id)),
    {contact:contact.get(text(run.id)), quota:quota.get(text(run.id)), quotaSignal:quotaSignal.get(text(run.id)), failure:failure.get(text(run.id))},
    liveRunIds,
    nowMs,
  ))
  if (!includeTerminal) entries = entries.filter(entry => !entry.terminal)

  const rank: Record<WatchdogCategory, number> = {long_silence:0, waiting_user:1, blocked:2, active:3, terminal:4}
  entries.sort((left, right) => rank[left.category] - rank[right.category] ||
    right.noProgressMs - left.noProgressMs || left.taskId.localeCompare(right.taskId))

  const counts: WatchdogCounts = {
    total: entries.length,
    active: 0,
    waitingUser: 0,
    longSilence: 0,
    blocked: 0,
    terminal: 0,
    attention: 0,
  }
  for (const entry of entries) {
    if (entry.category === 'active') counts.active += 1
    else if (entry.category === 'waiting_user') counts.waitingUser += 1
    else if (entry.category === 'long_silence') counts.longSilence += 1
    else if (entry.category === 'blocked') counts.blocked += 1
    else counts.terminal += 1
    if (entry.severity === 'warning') counts.attention += 1
    if (entry.structuredStatus.quotaBlocked.blocked) counts.quotaBlocked = (counts.quotaBlocked ?? 0) + 1
  }
  const summary = '活跃 ' + counts.active + ' · 等待人 ' + counts.waitingUser +
    ' · 长静默 ' + counts.longSilence + ' · 阻塞 ' + counts.blocked + ' · 已退出 ' + counts.terminal +
    (counts.quotaBlocked ? ' · 额度阻塞 ' + counts.quotaBlocked : '')
  return {
    version: WATCHDOG_STATE_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    status: counts.attention ? 'attention' : 'ok',
    filters: {taskId:taskFilter, runId:runFilter, includeTerminal},
    counts,
    summary,
    truncated: entries.length > limit,
    capabilities: {
      readOnly: true,
      autoWake: false,
      autoKill: false,
      autoRetry: false,
      infersDeathFromSilence: false,
    },
    entries: entries.slice(0, limit),
    recentAttention: [],
  }
}

function readEventSummaries(store: Store) {
  const latest = new Map<string, WatchdogEvent>()
  const progress = new Map<string, WatchdogEvent>()
  const latestRows = store.db.prepare(`SELECT e.seq,e.at,e.taskId,e.runId,e.type,e.message
    FROM events e WHERE e.runId IS NOT NULL AND e.seq IN (
      SELECT MAX(seq) FROM events WHERE runId IS NOT NULL GROUP BY runId
    )`).all() as any[]
  for (const row of latestRows) {
    const event = eventRecord(row)
    if (event?.runId) latest.set(event.runId, event)
  }
  const placeholders = WATCHDOG_PROGRESS_EVENT_TYPES.map(() => '?').join(',')
  const progressRows = store.db.prepare(`SELECT e.seq,e.at,e.taskId,e.runId,e.type,e.message
    FROM events e WHERE e.runId IS NOT NULL AND e.seq IN (
      SELECT MAX(seq) FROM events WHERE runId IS NOT NULL AND type IN (${placeholders}) GROUP BY runId
    )`).all(...WATCHDOG_PROGRESS_EVENT_TYPES) as any[]
  for (const row of progressRows) {
    const event = eventRecord(row)
    if (event?.runId) progress.set(event.runId, event)
  }
  const signals = [...interactionEventTypes, ...quotaEventTypes]
  const signalPlaceholders = signals.map(() => '?').join(',')
  const signalRows = store.db.prepare(`SELECT e.seq,e.at,e.taskId,e.runId,e.type,e.message,e.data
    FROM events e WHERE e.seq IN (
      SELECT MAX(seq) FROM events WHERE runId IS NOT NULL AND type IN (${signalPlaceholders}) GROUP BY runId,type
    )`).all(...signals) as any[]
  const evidence = signalRows.map(row => {
    let data: unknown
    if (quotaEventTypes.has(String(row.type))) {
      try { data = JSON.parse(String(row.data)) } catch { /* Old evidence may have invalid JSON. */ }
    }
    return eventRecord({...row, data})!
  })
  return {latest, progress, evidence}
}

function readPendingRequests(store: Store, runs: any[]) {
  const requestStatement = store.db.prepare('SELECT id,data FROM requests WHERE runId=? ORDER BY rowid')
  const interactionStatement = store.db.prepare(`SELECT type,at FROM events
    WHERE runId=? AND type IN ('approval','run.approval','user_input','run.user_input')
      AND (json_extract(data,'$.requestId')=? OR json_extract(data,'$.id')=?)
    ORDER BY seq DESC LIMIT 1`)
  for (const run of runs) {
    if (!requestBearingRunStatuses.has(text(run?.status))) {
      run.pendingRequests = []
      continue
    }
    const byRequestId = new Map<string, any>()
    for (const request of Array.isArray(run.pendingRequests) ? run.pendingRequests : []) {
      const requestId = text(request?.requestId ?? request?.id)
      if (requestId) byRequestId.set(requestId, request)
    }
    for (const row of requestStatement.all(text(run.id)) as any[]) {
      try {
        const request = JSON.parse(String(row.data))
        const requestId = text(request?.requestId ?? request?.id ?? row.id)
        if (requestId) byRequestId.set(requestId, {...request, requestId})
      } catch { /* 旧请求数据损坏时保留运行状态诊断。 */ }
    }
    run.pendingRequests = [...byRequestId.values()].map((request: any) => {
      const requestId = text(request?.requestId ?? request?.id)
      if (!requestId) return request
      const found = interactionStatement.get(text(run.id), requestId, requestId) as any
      return found ? {...request, interactionType:String(found.type), eventAt:String(found.at)} : request
    })
  }
}

function readRecentAttention(store: Store): WatchdogAttention[] {
  const rows = store.db.prepare(`SELECT seq,at,taskId,runId,message,data FROM events
    WHERE type=? ORDER BY seq DESC LIMIT 50`).all(WATCHDOG_ATTENTION_EVENT) as any[]
  return rows.map(row => {
    let data: any = {}
    try {
      const parsed = JSON.parse(String(row.data))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch { /* 旧提醒数据损坏时仍保留事件本身。 */ }
    return {
      seq: Number(row.seq),
      at: isoOf(row.at),
      taskId: row.taskId == null ? null : String(row.taskId),
      runId: row.runId == null ? null : String(row.runId),
      phaseId: text(data?.phaseId),
      message: clip(row.message, 500),
      noProgressMs: Number.isFinite(Number(data?.noProgressMs)) ? Number(data.noProgressMs) : 0,
      thresholdMs: Number.isFinite(Number(data?.thresholdMs)) ? Number(data.thresholdMs) : 0,
    }
  })
}

/** Core 只读入口。查询任务、最近执行、最近进度事件和待处理请求。 */
export function watchdogState(store: Store, input: WatchdogBuildInput = {}, liveRunIds: Iterable<string> = [],
  liveActivity?: LiveActivityReader): WatchdogState {
  const tasks = store.tasks()
  const runs = store.runs()
  readPendingRequests(store, runs)
  const {latest, progress, evidence} = readEventSummaries(store)
  return {
    ...buildWatchdogState({
    ...input,
    tasks,
    runs,
    latestEvents:latest,
    latestProgress:progress,
    events:evidence,
    liveRunIds,
    liveActivity,
    }),
    recentAttention: readRecentAttention(store),
  }
}

function attentionPhaseId(entry: WatchdogEntry): string {
  const anchor = entry.lastProgressSeq != null
    ? 'seq-' + entry.lastProgressSeq
    : 'at-' + (entry.lastProgressAt ?? entry.startedAt ?? 'unknown')
  return entry.runId + ':' + anchor
}

/** 无人打开看板时运行本地提醒。只写一条 watchdog.attention 事件。 */
export class WatchdogMonitor {
  private readonly store: Store
  private readonly isEnabled: () => boolean
  private readonly liveRunIds: () => Iterable<string>
  private readonly liveActivity?: LiveActivityReader
  private readonly intervalMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setTimeout> | undefined
  private activeRuns = 0
  private lastTickAt: string | null = null
  private lastAttentionAt: string | null = null
  private lastError = ''
  private emitted = new Set<string>()

  constructor(options: WatchdogMonitorOptions) {
    this.store = options.store
    this.isEnabled = options.isEnabled
    this.liveRunIds = options.liveRunIds ?? (() => [])
    this.liveActivity = options.liveActivity
    this.intervalMs = Number.isSafeInteger(options.intervalMs) && Number(options.intervalMs) > 0
      ? Number(options.intervalMs)
      : WATCHDOG_MONITOR_INTERVAL_MS
    this.now = options.now ?? Date.now
  }

  sync(): WatchdogMonitorStatus {
    try {
      this.activeRuns = this.countActiveRuns()
      if (!this.isEnabled() || this.activeRuns === 0) {
        this.stopTimer()
        this.lastError = ''
        return this.status()
      }
      this.arm()
    } catch (error) {
      this.lastError = clip((error as Error)?.message ?? String(error), 300)
      this.stopTimer()
    }
    return this.status()
  }

  state(input: WatchdogBuildInput = {}): WatchdogState {
    return watchdogState(this.store, input, this.liveRunIds(), this.liveActivity)
  }

  tick(nowValue = this.now()): number {
    try {
      this.activeRuns = this.countActiveRuns()
      if (!this.isEnabled() || this.activeRuns === 0) {
        this.stopTimer()
        return 0
      }
      const state = this.state({includeTerminal:false, limit:WATCHDOG_MAX_LIMIT, now:nowValue})
      let emitted = 0
      for (const entry of state.entries) {
        if (entry.category !== 'long_silence') continue
        const phaseId = attentionPhaseId(entry)
        if (this.emitted.has(phaseId)) continue
        const claimed = this.claim(entry, phaseId, nowValue)
        this.emitted.add(phaseId)
        if (claimed) {
          emitted += 1
          this.lastAttentionAt = new Date(nowValue).toISOString()
        }
      }
      if (this.emitted.size > 2000) this.emitted.clear()
      this.lastTickAt = new Date(nowValue).toISOString()
      this.lastError = ''
      return emitted
    } catch (error) {
      this.lastError = clip((error as Error)?.message ?? String(error), 300)
      this.stopTimer()
      return 0
    }
  }

  stop(): void {
    this.stopTimer()
    this.activeRuns = 0
  }

  status(): WatchdogMonitorStatus {
    let enabled = false
    try { enabled = this.isEnabled() } catch { enabled = false }
    return {
      enabled,
      timerActive: this.timer != null,
      activeRuns: this.activeRuns,
      intervalMs: this.intervalMs,
      eventType: WATCHDOG_ATTENTION_EVENT,
      emittedThisProcess: this.emitted.size,
      lastTickAt: this.lastTickAt,
      lastAttentionAt: this.lastAttentionAt,
      lastError: this.lastError,
    }
  }

  private arm(): void {
    if (this.timer != null) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.tick(this.now())
      this.sync()
    }, this.intervalMs)
    const timer = this.timer as any
    timer.unref?.()
  }

  private stopTimer(): void {
    if (this.timer == null) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private countActiveRuns(): number {
    const statuses = [...monitoredRunStatuses]
    const placeholders = statuses.map(() => '?').join(',')
    const row = this.store.db.prepare(`SELECT COUNT(*) AS count FROM runs WHERE status IN (${placeholders})`)
      .get(...statuses) as any
    return Number.isSafeInteger(Number(row?.count)) ? Number(row.count) : 0
  }

  private claim(entry: WatchdogEntry, phaseId: string, nowValue: number): boolean {
    const operationId = WATCHDOG_ATTENTION_OPERATION_PREFIX + phaseId
    return this.store.transaction(() => {
      const inserted = this.store.db.prepare('INSERT OR IGNORE INTO operations VALUES(?,?)')
        .run(operationId, entry.runId)
      if (Number(inserted.changes) !== 1) return false
      this.store.event(
        WATCHDOG_ATTENTION_EVENT,
        '执行连续静默达到观察阈值：' + entry.taskTitle,
        entry.taskId,
        entry.runId,
        {
          phaseId,
          taskId:entry.taskId,
          runId:entry.runId,
          category:entry.category,
          executionState:entry.executionState,
          liveness:'unknown',
          noProgressMs:entry.noProgressMs,
          timeoutMs:entry.timeoutMs,
          thresholdMs:entry.thresholdMs,
          thresholdSource:entry.thresholdSource,
          lastProgressAt:entry.lastProgressAt,
          observedAt:new Date(nowValue).toISOString(),
          autoWake:false,
          autoKill:false,
          autoRetry:false,
        },
      )
      return true
    })
  }
}
