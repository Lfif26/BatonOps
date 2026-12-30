import { createHash } from 'node:crypto'
import { redact, type Store } from './store.ts'
import { decodeStoredText } from './snapshot-summary.ts'

/**
 * 项目总控空闲唤醒。
 *
 * 只观察本进程新写入的关键子事件；开启时把游标推进到当时末尾，因此不会补跑
 * 历史事件。一个短延迟窗口内的事件合并为一批，用持久 requestId 和游标保证
 * 重复客户端、进程重开都不会重放同一批。
 */

export const SUPERVISOR_WAKE_SETTINGS_KEY = 'supervisor.wake'
export const SUPERVISOR_WAKE_CURSOR_KEY = 'supervisor.wake.cursor'
export const SUPERVISOR_WAKE_LAST_KEY = 'supervisor.wake.last'
export const SUPERVISOR_WAKE_BATCH_PREFIX = 'supervisor.wake.batch:'

export const SUPERVISOR_WAKE_EVENT_TYPES = Object.freeze([
  'task.review',
  'task.accepted',
  'run.failed',
  'integration.blocked',
  'role.review.finished',
  'role.review.blocked',
  'assurance.repair',
  'workflow.failed',
  'workflow.step.failed',
  'handoff.failed'
] as const)

const CRITICAL_TYPES = new Set<string>(SUPERVISOR_WAKE_EVENT_TYPES)
const INELIGIBLE_TASK_STATUSES = new Set(['paused', 'cancelled', 'superseded'])
const PENDING_LIMIT = 200

export interface SupervisorWakeSettings {
  enabled: boolean
  delayMs: number
  maxWaitMs: number
  maxEvents: number
  minIntervalMs: number
  revision: number
}

export interface SupervisorWakeBatch {
  requestId: string
  status: 'claimed' | 'done' | 'failed' | 'skipped'
  seqs: number[]
  taskId: string
  runId: string
  at: string
  eventCount: number
  reason: string
  error: string
}

export interface SupervisorWakeStatus {
  settings: SupervisorWakeSettings
  cursor: number
  pending: number[]
  pendingCount: number
  timerActive: boolean
  lastBatch: SupervisorWakeBatch | null
}

export interface SupervisorWakePorts {
  store: Store
  resume(taskId: string, text: string, fromRunId: string): unknown | Promise<unknown>
  /** 事件入队时记录控制归属，令牌与空闲后 supervisorGuard 返回的令牌一致。 */
  supervisorOwnership?(): WakeOwnership | null
  /** 唤醒只接受当前且可恢复的受管目标；返回 null 会拒绝唤醒。 */
  supervisorGuard?(taskId: string, runId: string, operation?: 'wake'): string | null
}

interface WakeOwnership {
  taskId: string
  runId: string | null
  token: string | null
}

interface WakeTarget extends WakeOwnership {
  runId: string
}

function sameWakeTarget(expected: WakeOwnership | null | undefined, current: WakeOwnership | null): boolean {
  if (!expected || !current) return expected == null && current == null
  return expected.taskId === current.taskId && (expected.runId === null || expected.runId === current.runId) &&
    expected.token === current.token
}

const DEFAULTS: SupervisorWakeSettings = Object.freeze({
  enabled: false,
  delayMs: 750,
  maxWaitMs: 3000,
  maxEvents: 20,
  minIntervalMs: 15_000,
  revision: 0
})

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) return fallback
  return value as number
}

function cleanInteger(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(name + '须为 ' + min + ' 至 ' + max + ' 的整数')
  }
  return value as number
}

function stored<T>(store: Store, key: string, fallback: T): T {
  try {
    return store.get(key, fallback) as T
  } catch {
    return fallback
  }
}

export function readWakeSettings(store: Store): SupervisorWakeSettings {
  const value = stored<any>(store, SUPERVISOR_WAKE_SETTINGS_KEY, null)
  const raw = isObject(value) ? value : {}
  const delayMs = integer(raw.delayMs, DEFAULTS.delayMs, 10, 10_000)
  return {
    enabled: raw.enabled === true,
    delayMs,
    maxWaitMs: Math.max(delayMs, integer(raw.maxWaitMs, DEFAULTS.maxWaitMs, 10, 60_000)),
    maxEvents: integer(raw.maxEvents, DEFAULTS.maxEvents, 1, 100),
    minIntervalMs: integer(raw.minIntervalMs, DEFAULTS.minIntervalMs, 0, 300_000),
    revision: integer(raw.revision, 0, 0, Number.MAX_SAFE_INTEGER)
  }
}

function readLastBatch(store: Store): SupervisorWakeBatch | null {
  const value = stored<any>(store, SUPERVISOR_WAKE_LAST_KEY, null)
  if (!isObject(value) || !Array.isArray(value.seqs)) return null
  return {
    requestId: String(value.requestId ?? ''),
    status: ['claimed', 'done', 'failed', 'skipped'].includes(String(value.status))
      ? String(value.status) as SupervisorWakeBatch['status'] : 'skipped',
    seqs: value.seqs.filter((seq: unknown) => Number.isSafeInteger(seq) && (seq as number) > 0),
    taskId: String(value.taskId ?? ''),
    runId: String(value.runId ?? ''),
    at: String(value.at ?? ''),
    eventCount: Number.isSafeInteger(value.eventCount) ? value.eventCount : 0,
    reason: String(value.reason ?? ''),
    error: String(value.error ?? '')
  }
}

export function saveWakeSettings(store: Store, input: any): SupervisorWakeSettings {
  const current = readWakeSettings(store)
  if (input?.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
    throw new Error('总控唤醒设置已被修改，请刷新')
  }
  const next: SupervisorWakeSettings = {...current}
  if (input?.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('唤醒开关值无效')
    next.enabled = input.enabled
  }
  if (input?.delayMs !== undefined) next.delayMs = cleanInteger(input.delayMs, '合并延迟', 10, 10_000)
  if (input?.maxWaitMs !== undefined) next.maxWaitMs = cleanInteger(input.maxWaitMs, '最长等待', 10, 60_000)
  if (input?.maxEvents !== undefined) next.maxEvents = cleanInteger(input.maxEvents, '单批事件数', 1, 100)
  if (input?.minIntervalMs !== undefined) next.minIntervalMs = cleanInteger(input.minIntervalMs, '最小唤醒间隔', 0, 300_000)
  if (next.maxWaitMs < next.delayMs) throw new Error('最长等待不能小于合并延迟')
  next.revision = current.revision + 1

  const turning = current.enabled !== next.enabled
  store.transaction(() => {
    store.set(SUPERVISOR_WAKE_SETTINGS_KEY, next)
    if (turning) store.set(SUPERVISOR_WAKE_CURSOR_KEY, maxSeq(store))
    store.event('supervisor.wake.settings', next.enabled ? '已开启总控关键事件唤醒' : '已关闭总控关键事件唤醒', null, null, {
      enabled: next.enabled,
      delayMs: next.delayMs,
      maxWaitMs: next.maxWaitMs,
      maxEvents: next.maxEvents,
      minIntervalMs: next.minIntervalMs,
      revision: next.revision
    })
  })
  return next
}

function maxSeq(store: Store): number {
  const row = store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get() as any
  const value = Number(row?.seq)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function cursorOf(store: Store): number {
  const value = Number(stored<any>(store, SUPERVISOR_WAKE_CURSOR_KEY, 0))
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function dataOf(value: unknown): any {
  if (isObject(value)) return value
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function critical(type: unknown, data: unknown): boolean {
  const eventType = String(type ?? '')
  if (!CRITICAL_TYPES.has(eventType)) return false
  const payload = dataOf(data)
  if (eventType === 'role.review.finished' && String(payload.decision ?? '') === 'pass') return false
  if (eventType === 'run.failed' && ['QUOTA', 'RATE_LIMIT'].includes(String(payload.code ?? '').toUpperCase())) return false
  return true
}

function clip(value: unknown, max: number): string {
  const text = redact(String(value ?? '')).replace(/\r?\n/g, ' ').trim()
  return text.length <= max ? text : text.slice(0, max) + '…'
}

function requestIdFor(seqs: number[]): string {
  const first = seqs[0]
  const last = seqs[seqs.length - 1]
  const digest = createHash('sha256').update(seqs.join(',')).digest('hex').slice(0, 10)
  return 'wake-' + first + '-' + last + '-' + digest
}

function batchKey(requestId: string): string {
  return SUPERVISOR_WAKE_BATCH_PREFIX + requestId
}

export class SupervisorWake {
  readonly store: Store
  private readonly resume: SupervisorWakePorts['resume']
  private readonly supervisorOwnership: SupervisorWakePorts['supervisorOwnership']
  private readonly supervisorGuard: SupervisorWakePorts['supervisorGuard']
  private readonly unsubscribe: (() => void) | null
  private pending = new Map<number, WakeOwnership | null>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private batchStartedAt = 0
  private lastWakeAt = 0
  private flushing: Promise<SupervisorWakeBatch | null> | null = null
  private disposed = false

  constructor(ports: SupervisorWakePorts) {
    if (!ports?.store || typeof ports.resume !== 'function') throw new Error('总控唤醒需要 Store 与恢复入口')
    this.store = ports.store
    this.resume = ports.resume
    this.supervisorOwnership = ports.supervisorOwnership
    this.supervisorGuard = ports.supervisorGuard
    if (stored<any>(this.store, SUPERVISOR_WAKE_CURSOR_KEY, null) == null) {
      this.store.set(SUPERVISOR_WAKE_CURSOR_KEY, maxSeq(this.store))
    }
    const last = readLastBatch(this.store)
    const at = Date.parse(String(last?.at ?? ''))
    this.lastWakeAt = Number.isFinite(at) ? at : 0
    this.unsubscribe = typeof this.store.onEvent === 'function'
      ? this.store.onEvent(event => this.observe(event)) : null
  }

  /** 事件观察入口；只把通过白名单的新序列放入待合并集合。 */
  observe(event: unknown): void {
    if (this.disposed || !isObject(event)) return
    const settings = readWakeSettings(this.store)
    if (!settings.enabled) return
    const seq = Number(event.seq)
    if (!Number.isSafeInteger(seq) || seq <= cursorOf(this.store)) return
    if (!critical(event.type, event.data)) return
    if (this.pending.has(seq)) return
    if (this.pending.size >= PENDING_LIMIT) {
      const oldest = Math.min(...this.pending.keys())
      this.pending.delete(oldest)
      this.advanceCursor(oldest)
    }
    if (!this.pending.size) this.batchStartedAt = Date.now()
    const ownership = this.supervisorOwnership ? this.supervisorOwnership()
      : this.supervisorGuard ? this.idleSupervisor() : null
    this.pending.set(seq, ownership)
    this.schedule()
  }

  status(): SupervisorWakeStatus {
    const pending = [...this.pending.keys()].sort((left, right) => left - right)
    return {
      settings: readWakeSettings(this.store),
      cursor: cursorOf(this.store),
      pending,
      pendingCount: pending.length,
      timerActive: this.timer !== null,
      lastBatch: readLastBatch(this.store)
    }
  }

  save(input: any): SupervisorWakeStatus {
    const before = readWakeSettings(this.store)
    const next = saveWakeSettings(this.store, input)
    if (next.enabled !== before.enabled) {
      this.pending.clear()
      this.batchStartedAt = 0
      this.clearTimer()
    }
    if (next.enabled) this.schedule()
    return this.status()
  }

  flush(): Promise<SupervisorWakeBatch | null> {
    if (this.flushing) return this.flushing
    this.flushing = this.runFlush().finally(() => { this.flushing = null })
    return this.flushing
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.pending.clear()
    this.unsubscribe?.()
  }

  private schedule(): void {
    if (this.disposed || this.timer || !this.pending.size) return
    const settings = readWakeSettings(this.store)
    if (!settings.enabled) return
    const now = Date.now()
    const due = Math.min(now + settings.delayMs, this.batchStartedAt + settings.maxWaitMs)
    const wait = Math.max(0, Math.max(due, this.lastWakeAt + settings.minIntervalMs) - now)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush().finally(() => this.schedule())
    }, wait)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private async runFlush(): Promise<SupervisorWakeBatch | null> {
    if (this.disposed) return null
    const settings = readWakeSettings(this.store)
    if (!settings.enabled) {
      this.pending.clear()
      this.batchStartedAt = 0
      return null
    }
    const pending = [...this.pending.keys()].sort((left, right) => left - right)
      .filter(seq => seq > cursorOf(this.store))
    if (!pending.length) {
      this.pending.clear()
      this.batchStartedAt = 0
      return null
    }
    const selected = pending.slice(0, settings.maxEvents)
    const rows = this.loadEvents(selected)
    const scannedMax = selected[selected.length - 1]
    const valid: Array<{row: any; task: any}> = []
    const tasks = new Map<string, any>()
    for (const row of rows) {
      if (!critical(row.type, row.data)) continue
      const taskId = String(row.taskId ?? '').trim()
      if (!taskId) continue
      let task = tasks.get(taskId)
      if (!task) {
        try { task = this.store.task(taskId) } catch { task = null }
        if (task) tasks.set(taskId, task)
      }
      if (!task || task.kind === 'supervisor' || INELIGIBLE_TASK_STATUSES.has(String(task.status))) continue
      valid.push({row, task})
    }
    if (!valid.length) {
      this.advanceCursor(scannedMax)
      this.prunePending()
      return null
    }

    const supervisor = this.idleSupervisor()
    const ownership = this.supervisorOwnership ? this.supervisorOwnership() : supervisor
    const eligible = this.supervisorOwnership || (this.supervisorGuard && supervisor)
      ? valid.filter(item => sameWakeTarget(this.pending.get(item.row.seq), ownership))
      : valid
    if (!eligible.length || (supervisor && !sameWakeTarget(ownership, supervisor))) {
      return this.skipped('supervisor-target-changed', valid, scannedMax)
    }
    if (!supervisor) return this.skipped('supervisor-not-idle', valid, scannedMax)

    const claim = this.claim(eligible, supervisor)
    if (!claim) {
      this.prunePending()
      return null
    }
    for (const seq of claim.seqs) this.pending.delete(seq)
    if (!this.pending.size) this.batchStartedAt = 0
    const text = this.message(claim.requestId, eligible.filter(item => claim.seqs.includes(item.row.seq)))
    try {
      if (!sameWakeTarget(this.idleSupervisor(), supervisor)) {
        return this.finishBatch(claim.record, 'skipped', '', 'supervisor-target-changed')
      }
      this.lastWakeAt = Date.now()
      await this.resume(supervisor.taskId, text, supervisor.runId)
      const done = this.finishBatch(claim.record, 'done', '')
      this.store.event('supervisor.wake.sent', '已唤醒空闲项目总控', supervisor.taskId, supervisor.runId, {
        requestId: done.requestId, seqs: done.seqs, eventCount: done.eventCount
      })
      return done
    } catch (error) {
      const message = clip(error instanceof Error ? error.message : error, 500)
      const failed = this.finishBatch(claim.record, 'failed', message)
      this.store.event('supervisor.wake.failed', '总控唤醒未派发：' + message,
        supervisor.taskId, supervisor.runId, {requestId: failed.requestId, seqs: failed.seqs})
      return failed
    }
  }

  private loadEvents(seqs: number[]): any[] {
    if (!seqs.length) return []
    const placeholders = seqs.map(() => '?').join(',')
    return this.store.db.prepare(`SELECT seq,at,type,message,taskId,runId,data
      FROM events WHERE seq IN (${placeholders}) ORDER BY seq`).all(...seqs)
      .map(row=>({...row,message:decodeStoredText(String(row.message??''))}))
  }

  private idleSupervisor(): WakeTarget | null {
    const lifecycle = stored<any>(this.store, 'supervisor.lifecycle', null)
    const current = isObject(lifecycle) && isObject(lifecycle.current) ? lifecycle.current : null
    if (!current || current.managed !== true || typeof current.taskId !== 'string' || !current.taskId.trim()) return null
    let task: any
    try { task = this.store.task(current.taskId.trim()) } catch { return null }
    if (task.kind !== 'supervisor' || task.status !== 'review') return null
    let lastRun: any
    try { lastRun = this.store.latest(task.id) } catch { return null }
    if (lastRun.status !== 'succeeded' || !lastRun.sessionId || !lastRun.cwd) return null
    const enabled = stored<any>(this.store, 'enabled', {})
    const adapter = String(lastRun.profile?.adapter ?? '')
    if (adapter && isObject(enabled) && enabled[adapter] === false) return null
    const token = this.supervisorGuard?.(task.id, lastRun.id, 'wake') ?? null
    if (this.supervisorGuard && token === null) return null
    return {taskId: task.id, runId: lastRun.id, token}
  }

  private claim(items: Array<{row: any; task: any}>, target: WakeTarget): {requestId: string; seqs: number[]; record: SupervisorWakeBatch} | null {
    return this.store.transaction(() => {
      const cursor = cursorOf(this.store)
      const fresh = items.filter(item => Number(item.row.seq) > cursor)
      if (!fresh.length) return null
      const seqs = fresh.map(item => Number(item.row.seq))
      const requestId = requestIdFor(seqs)
      const at = new Date().toISOString()
      const record: SupervisorWakeBatch = {
        requestId, status: 'claimed', seqs, taskId: target.taskId, runId: target.runId, at,
        eventCount: seqs.length, reason: '', error: ''
      }
      const inserted = this.store.db.prepare('INSERT OR IGNORE INTO operations(id,result) VALUES(?,?)')
        .run(batchKey(requestId), JSON.stringify(record))
      if (Number(inserted.changes) !== 1) return null
      this.store.set(SUPERVISOR_WAKE_CURSOR_KEY, seqs[seqs.length - 1])
      this.store.set(SUPERVISOR_WAKE_LAST_KEY, record)
      return {requestId, seqs, record}
    })
  }

  private finishBatch(record: SupervisorWakeBatch, status: 'done' | 'failed' | 'skipped', error: string, reason = ''): SupervisorWakeBatch {
    const next: SupervisorWakeBatch = {...record, status, error, reason, at: new Date().toISOString()}
    this.store.db.prepare('INSERT OR REPLACE INTO operations(id,result) VALUES(?,?)')
      .run(batchKey(next.requestId), JSON.stringify(next))
    this.store.set(SUPERVISOR_WAKE_LAST_KEY, next)
    return next
  }

  private skipped(reason: string, items: Array<{row: any}>, scannedMax: number): SupervisorWakeBatch {
    const seqs = items.map(item => Number(item.row.seq))
    const record: SupervisorWakeBatch = {
      requestId: requestIdFor(seqs), status: 'skipped', seqs,
      taskId: String(items[0]?.row?.taskId ?? ''), runId: String(items[0]?.row?.runId ?? ''),
      at: new Date().toISOString(), eventCount: seqs.length, reason, error: ''
    }
    this.store.set(SUPERVISOR_WAKE_LAST_KEY, record)
    this.advanceCursor(scannedMax)
    this.prunePending()
    return record
  }

  private advanceCursor(seq: number): void {
    if (Number.isSafeInteger(seq) && seq > cursorOf(this.store)) {
      this.store.set(SUPERVISOR_WAKE_CURSOR_KEY, seq)
    }
  }

  private prunePending(): void {
    const cursor = cursorOf(this.store)
    for (const seq of this.pending.keys()) if (seq <= cursor) this.pending.delete(seq)
    if (!this.pending.size) this.batchStartedAt = 0
  }

  private message(requestId: string, items: Array<{row: any; task: any}>): string {
    const lines = ['项目总控被关键事件唤醒（批次 ' + requestId + '）。']
    for (const item of items) {
      const title = clip(item.task?.title || item.task?.id || item.row.taskId, 120)
      lines.push('- 事件 #' + item.row.seq + ' · ' + item.row.type + ' · ' + title + '：' + clip(item.row.message, 300))
    }
    lines.push('这批事件已合并。请先读取项目摘要、待验收和未解决问题，再处理；不要重复已完成的工作。')
    return lines.join('\n').slice(0, 8000)
  }
}

export function createSupervisorWake(
  store: Store, resume: SupervisorWakePorts['resume'], supervisorGuard?: SupervisorWakePorts['supervisorGuard']
): SupervisorWake {
  return new SupervisorWake({store, resume, supervisorGuard})
}
