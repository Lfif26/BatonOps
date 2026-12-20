import { createHash } from 'node:crypto'
import { redactSupervisorCredential } from './supervisor-credential.ts'

export const SNAPSHOT_SUMMARY_VERSION = 1
const PREVIEW_LIMIT = 240
const DEFAULT_RECENT = 50
const MAX_RECENT = 200
const REDACTED = '[已隐藏]'

type Row = Readonly<Record<string, unknown>>
type Entity = Row & { id: string }
export type SnapshotEvent = Row & { seq: number; taskId?: string | null; runId?: string | null }

/** Core.snapshot() plus optional service-owned cursor metadata, captured with the same read. */
export interface SnapshotProjectionInput extends Row {
  epoch?: string
  highWaterSeq?: number
  earliestAvailableSeq?: number
  project?: Row
  tasks: readonly Entity[]
  runs: readonly Entity[]
  events?: readonly SnapshotEvent[]
  pendingRequests?: readonly Row[]
}
export interface SnapshotSummaryOptions {
  /** A fresh epoch on each service restart/rebuild; never derive it from the project path. */
  epoch?: string
  recentEventLimit?: number
  previewLimit?: number
}

const taskFields = 'title status kind parentId priority revision profileId updatedAt createdAt sourceTaskId followRunId requested dependencies latestRunId cost'
const runFields = 'taskId attemptId title status kind parentId priority revision profileId startedAt updatedAt live reportedModel adapter sessionId cwd workdir branch base target isolation isolationSource isolationReason isolationBase commitHash resumedFrom nativeTurnId candidateSessionId inheritedSessionId formalSessionId nativeLink'
const stepFields = 'id moduleId status profileId childTaskId childRunId sourceRunId runId revision readonly readOnly startedAt updatedAt finishedAt completedAt'
const profileFields = 'id name adapter model effort permissionMode approvalsReviewer isolation revision role roleId timeoutMs maxConcurrency workdir'
const projectFields = 'id name path serviceVersion desktopVersion supervisor supervisorConflict supervisorMigrationConflict supervisorControlRevision draining defaultProfileId permissionMode concurrency pendingDrain supervisorWake drainDeadline drainTimedOut policy'
const overviewFields = 'milestones lastAcceptance quota usage bridge diagnostics'
const eventDataFields = 'id requestId resolvedRequestId nativeTeamTask nativeTeamMode inputTokens outputTokens totalTokens cachedInputTokens reasoningOutputTokens amount cost currency remaining resetAt source plugin code decision roleId phase answerable expired sessionId nativeTurnId'
const longFields = ['prompt', 'acceptance', 'result', 'diff', 'error'] as const

export function redactUrlUserinfo(text: string): string {
  // Userinfo is part of the URL authority. Preserve the scheme, host and path.
  return text.replace(/(:\/\/)[^\s/\\?#<>"`]+@/g, '$1' + REDACTED + '@')
}

function redactText(text: string): string {
  return redactUrlUserinfo(redactSupervisorCredential(text))
    // Hide the entire raw value, including schemes, extra cookie pairs, and attributes.
    // Do this before generic token matching and before callers crop the result.
    .replace(/((?<![\w-])(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key)[ \t]*:[ \t]*)[^\r\n]+/gi, '$1' + REDACTED)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, REDACTED)
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s"',;]+/gi, '$1' + REDACTED)
    .replace(/(["']?(?:[\w.-]{0,64}(?:api[_-]?key|token|password|secret|credential)|authorization|cookie)["']?\s*[:=]\s*)(?!\[已隐藏\])(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*$|'(?:[^'\\]|\\[\s\S])*$|[^\s,;&}\]]+)/gi, '$1' + REDACTED)
    .replace(/((?:^|\s)--(?:api[-_]?key|[\w-]*token|password|[\w-]*secret|authorization)(?:=|\s+))(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\s,;&}]+)/gi, '$1' + REDACTED)
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{15,}|github_pat_[\w]{15,})/gi, REDACTED)
}

function secretKey(key: string) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return /(?:authorization|cookies?|password|secrets?|credentials?|apikey|privatekey|token)$/.test(normalized)
}

function crop(text: string, limit: number): string {
  if (text.length <= limit) return text
  // The contract uses JS string lengths. Do not emit half of an emoji at the edge.
  const last = text.charCodeAt(limit - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)
}

function preview(text: string, limit: number) {
  return crop(redactText(text), limit)
}

function object(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Snapshots come from the JSON service boundary. Clone on projection; never mutate caller data.
function safe(value: unknown, limit?: number): unknown {
  if (typeof value === 'string') return limit === undefined ? redactText(value) : preview(value, limit)
  if (Array.isArray(value)) return value.map(item => safe(item, limit))
  if (object(value)) {
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => item !== undefined && !secretKey(key) && redactText(key) === key)
      .map(([key, item]) => [key, safe(item, limit)]))
  }
  return value
}

function pick(input: unknown, fields: string, limit?: number): Record<string, unknown> {
  if (!object(input)) return {}
  return Object.fromEntries(fields.split(' ').filter(key => Object.hasOwn(input, key) && input[key] !== undefined)
    .map(key => [key, safe(input[key], limit)]))
}

function bound(n: number | undefined, fallback: number, min: number, max: number): number {
  return n !== undefined && Number.isSafeInteger(n) ? Math.max(min, Math.min(n, max)) : fallback
}

function withTextPreviews(input: Row, result: Record<string, unknown>, limit: number) {
  let hasFullDetail = false
  for (const field of longFields) {
    const text = input[field]
    if (typeof text === 'string') {
      result[field + 'Preview'] = preview(text, limit)
      result[field + 'Length'] = text.length
      hasFullDetail = true
    } else if (text === null) {
      result[field + 'Preview'] = null
      result[field + 'Length'] = null
    }
  }
  return { ...result, hasFullDetail }
}

function summarizeTask(task: Entity, latestRunId: string | undefined, limit: number): Entity & { hasFullDetail: boolean } {
  const result = pick(task, taskFields)
  if (task.latestRunId === undefined) result.latestRunId = latestRunId ?? null
  if (Array.isArray(task.workflow)) {
    result.workflow = task.workflow.map(step => object(step)
      ? { ...withTextPreviews(step, pick(step, stepFields), limit),
        ...(object(step.snapshot) ? { snapshot: pick(step.snapshot, 'head tree commit base revision') } : {}) }
      : safe(step, limit))
  }
  if (object(task.handoff)) {
    result.handoff = pick(task.handoff, 'status phase sourceRunId sourceTaskId targetRunId latestRunId sourceProfileId targetProfileId revision createdAt updatedAt')
  }
  return { ...withTextPreviews(task, result, limit), id: task.id }
}

function summarizeRun(run: Entity, limit: number): Entity & { hasFullDetail: boolean } {
  const result = pick(run, runFields)
  if (object(run.profile)) {
    result.profile = pick(run.profile, profileFields)
    if (run.profileId === undefined && typeof run.profile.id === 'string') result.profileId = safe(run.profile.id)
  } else if (run.profile === null) result.profile = null
  if (object(run.activity)) {
    result.activity = { ...pick(run.activity, 'at'),
      ...(typeof run.activity.message === 'string' ? { message: preview(run.activity.message, limit) } : {}) }
  }
  if (Array.isArray(run.nativeTeamTasks)) {
    result.nativeTeamTasks = run.nativeTeamTasks.map(task => pick(task, 'id title owner status revision dependencies deleted'))
  }
  return { ...withTextPreviews(run, result, limit), id: run.id }
}

function summarizeEvent(event: SnapshotEvent, limit: number): SnapshotEvent & { messagePreview?: string; messageLength?: number } {
  return { ...pick(event, 'at taskId runId type'), seq: event.seq,
    ...(typeof event.message === 'string' ? { messagePreview: preview(event.message, limit), messageLength: event.message.length } : {}),
    ...(object(event.data) ? { data: { ...pick(event.data, eventDataFields, limit),
      ...pick(event.data, 'id requestId resolvedRequestId sessionId nativeTurnId'),
      ...(event.type === 'task.accepted' && event.data.historicalOnly === true ? { historicalOnly: true } : {}) } } : {}) }
}

function pendingRequests(snapshot: SnapshotProjectionInput): Row[] {
  const requests: Row[] = []
  const seen = new Set<string>()
  function add(raw: Row, run?: Entity) {
    const row = safe(raw) as Row
    const candidate = { ...row, ...(run ? { runId: run.id, taskId: run.taskId ?? row.taskId ?? null } : {}) }
    const requestId = row.requestId ?? row.id
    const runId = run?.id ?? row.runId
    // Request IDs are scoped to their Run. Never deduplicate two anonymous interactions.
    if (typeof runId === 'string' && (typeof requestId === 'string' || typeof requestId === 'number')) {
      const key = JSON.stringify([runId, String(requestId)])
      if (seen.has(key)) return
      seen.add(key)
    }
    requests.push(candidate)
  }
  const runs = new Map(snapshot.runs.map(run => [run.id, run]))
  for (const req of snapshot.pendingRequests ?? []) add(req, typeof req.runId === 'string' ? runs.get(req.runId) : undefined)
  for (const run of snapshot.runs) {
    if (Array.isArray(run.pendingRequests)) {
      for (const req of run.pendingRequests) if (object(req)) add(req, run)
    }
  }
  return requests
}

function orderedEvents(events: readonly SnapshotEvent[] = []): SnapshotEvent[] {
  // Core's recent list can include sparse older inbox events; gaps are checked for the
  // exact interval the caller needs, not for unrelated older history.
  return events.slice().sort((a, b) => a.seq - b.seq)
}

function projector(full: SnapshotProjectionInput, options: SnapshotSummaryOptions) {
  const events = orderedEvents(full.events)
  const maxSeq = events.at(-1)?.seq ?? 0
  const highWaterSeq = full.highWaterSeq ?? maxSeq
  if (!Number.isSafeInteger(highWaterSeq) || highWaterSeq < 0 || highWaterSeq < maxSeq) throw RangeError('Invalid snapshot highWaterSeq')
  if (full.epoch !== undefined && options.epoch !== undefined && full.epoch !== options.epoch) throw Error('Conflicting snapshot epoch')
  // Legacy Core.snapshot() has no epoch. Show the data, but never resume such a cursor.
  const epoch = full.epoch ?? options.epoch ?? null
  if (epoch !== null && (typeof epoch !== 'string' || epoch.length === 0)) throw Error('Invalid snapshot epoch')
  const limit = bound(options.previewLimit, PREVIEW_LIMIT, 1, PREVIEW_LIMIT)
  const recentLimit = bound(options.recentEventLimit, DEFAULT_RECENT, 0, MAX_RECENT)
  const requests = pendingRequests(full)
  const latest = new Map<string, string>()
  // Existing Core.runs() returns newest first, regardless of timestamp precision.
  for (const run of full.runs) if (typeof run.taskId === 'string' && !latest.has(run.taskId)) latest.set(run.taskId, run.id)
  const summary = {
    version: SNAPSHOT_SUMMARY_VERSION, epoch, highWaterSeq,
    meta: {
      ...pick(full, overviewFields),
      ...(Array.isArray(full.profiles) ? { profiles: full.profiles.map(p => pick(p, profileFields)) } : {}),
      ...(Array.isArray(full.modules) ? { modules: full.modules.map(m => object(m)
        ? withTextPreviews(m, pick(m, 'id title kind core editable enabled state status description profileId trigger revision'), limit) : {}) } : {}),
      ...(Array.isArray(full.plugins) ? { plugins: full.plugins.map(p => pick(p, 'id title available enabled message version capabilities diagnostics')) } : {}),
      project: pick(full.project, projectFields),
      supervisor: safe((Object.hasOwn(full, 'supervisor') ? full.supervisor : full.project?.supervisor) ?? null),
      watchdog: safe(full.watchdog ?? null),
    },
    counts: safe(full.counts ?? { tasks: full.tasks.length, runs: full.runs.length, pendingRequests: requests.length }),
    pendingRequests: requests,
    tasks: full.tasks.map(task => summarizeTask(task, latest.get(task.id), limit)),
    runs: full.runs.map(run => summarizeRun(run, limit)),
    recentEvents: (recentLimit === 0 ? [] : events.slice(-recentLimit)).map(event => summarizeEvent(event, limit)),
  }
  return { summary, events, limit }
}

type InternalSummary = ReturnType<typeof projector>['summary']
type SummaryMeta = InternalSummary['meta']
type SummaryEnvelope = Omit<InternalSummary, 'meta'>
export type SnapshotSummary = SummaryEnvelope & SummaryMeta

export function buildSnapshotSummary(fullSnapshot: SnapshotProjectionInput, options: SnapshotSummaryOptions = {}): SnapshotSummary {
  const { summary } = projector(fullSnapshot, options)
  return flatten(summary)
}

function flatten({ meta, ...envelope }: InternalSummary): SnapshotSummary {
  return { ...meta, ...envelope }
}

function extractMeta(summary: SnapshotSummary): SummaryMeta {
  const { version, epoch, highWaterSeq, counts, pendingRequests, tasks, runs, recentEvents, ...meta } = summary
  return meta
}

// Digest what the client actually displays, not only SQL revision. Cost, live progress,
// run links and requests can change without a task revision or a new event.
function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => object(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(canonical).digest('base64url')
}

type Fingerprints = Readonly<Record<string, string>>
export interface SnapshotCursor {
  epoch: string
  seq: number
  taskRevisions?: Readonly<Record<string, number>>
  runFingerprints?: Fingerprints
  taskFingerprints?: Fingerprints
  taskOrder?: readonly string[]
  runOrder?: readonly string[]
  metaFingerprint?: string
  countsFingerprint?: string
  requestsFingerprint?: string
  recentEventOrder?: readonly number[]
  recentEventFingerprints?: Fingerprints
}

/** Clients keep one cursor per window/view. No server-side session memory is needed. */
export function snapshotCursor(summary: SnapshotSummary): SnapshotCursor | undefined {
  if (summary.epoch === null) return undefined
  return {
    epoch: summary.epoch, seq: summary.highWaterSeq,
    taskRevisions: Object.fromEntries(summary.tasks.flatMap(row => typeof row.revision === 'number' ? [[row.id, row.revision]] : [])),
    taskFingerprints: Object.fromEntries(summary.tasks.map(row => [row.id, fingerprint(row)])),
    runFingerprints: Object.fromEntries(summary.runs.map(row => [row.id, fingerprint(row)])),
    taskOrder: summary.tasks.map(row => row.id),
    runOrder: summary.runs.map(row => row.id),
    metaFingerprint: fingerprint(extractMeta(summary)),
    countsFingerprint: fingerprint(summary.counts),
    requestsFingerprint: fingerprint(summary.pendingRequests),
    recentEventOrder: summary.recentEvents.map(event => event.seq),
    recentEventFingerprints: Object.fromEntries(summary.recentEvents.map(event => [event.seq, fingerprint(event)])),
  }
}

type RebuildReason = 'initial' | 'epoch_mismatch' | 'cursor_ahead' | 'cursor_gap'
type Rebuild = { mode: 'full_rebuild'; reason: RebuildReason; summary: SnapshotSummary;
  highWaterSeq: number; epoch: string | null }
type DeltaHeader = { mode: 'delta'; fromSeq: number; highWaterSeq: number; epoch: string }
type DeltaChanges = DeltaHeader & {
  unchanged: false
  changedTasks: SummaryEnvelope['tasks']
  removedTaskIds: string[]
  changedRuns: SummaryEnvelope['runs']
  removedRunIds: string[]
  newEvents: SummaryEnvelope['recentEvents']
  pendingRequests: Row[]
  counts: SnapshotSummary['counts']
  taskOrder?: string[]
  runOrder?: string[]
  meta?: SummaryMeta
  recentEventOrder?: number[]
  changedRecentEvents?: SummaryEnvelope['recentEvents']
}
export type SnapshotDelta = Rebuild | (DeltaHeader & { unchanged: true }) | DeltaChanges

function sameOrder<T>(current: readonly T[], prior: readonly T[] | undefined) {
  return prior !== undefined && current.length === prior.length && current.every((key, i) => key === prior[i])
}

function sameFingerprint(values: Fingerprints | undefined, key: string, row: unknown) {
  return values !== undefined && Object.hasOwn(values, key) && values[key] === fingerprint(row)
}

function entityChanges<T extends Entity>(rows: readonly T[], fingerprints: Fingerprints | undefined,
  priorOrder: readonly string[] | undefined, legacyKeys?: readonly string[]) {
  const order = rows.map(row => row.id)
  const known = new Set(order)
  return {
    changed: rows.filter(row => !sameFingerprint(fingerprints, row.id, row)),
    removed: (priorOrder ?? (fingerprints ? Object.keys(fingerprints) : legacyKeys) ?? []).filter(id => !known.has(id)),
    order: sameOrder(order, priorOrder) ? undefined : order,
  }
}

export function buildSnapshotDelta(fullSnapshot: SnapshotProjectionInput, cursor?: SnapshotCursor | null,
  options: SnapshotSummaryOptions = {}): SnapshotDelta {
  const { summary, events, limit } = projector(fullSnapshot, options)
  const { highWaterSeq, epoch } = summary
  const rebuild = (reason: RebuildReason): Rebuild => ({
    mode: 'full_rebuild', reason, highWaterSeq, epoch, summary: flatten(summary),
  })
  if (!cursor) return rebuild('initial')
  if (epoch === null || cursor.epoch !== epoch) return rebuild('epoch_mismatch')
  const fromSeq = cursor.seq
  if (fromSeq > highWaterSeq) return rebuild('cursor_ahead')
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) return rebuild('cursor_gap')

  const newer = events.filter(event => event.seq > fromSeq)
  if (fromSeq < highWaterSeq && (fullSnapshot.earliestAvailableSeq ?? 0) > fromSeq + 1) return rebuild('cursor_gap')
  let expected = fromSeq
  for (const event of newer) if (event.seq !== ++expected) return rebuild('cursor_gap')
  if (expected !== highWaterSeq) return rebuild('cursor_gap')

  const tasks = entityChanges(summary.tasks, cursor.taskFingerprints, cursor.taskOrder,
    cursor.taskRevisions && Object.keys(cursor.taskRevisions))
  const runs = entityChanges(summary.runs, cursor.runFingerprints, cursor.runOrder)
  const metaChanged = cursor.metaFingerprint !== fingerprint(summary.meta)
  const countsChanged = cursor.countsFingerprint !== fingerprint(summary.counts)
  const requestsChanged = cursor.requestsFingerprint !== fingerprint(summary.pendingRequests)
  const eventOrder = summary.recentEvents.map(event => event.seq)
  const eventOrderChanged = !sameOrder(eventOrder, cursor.recentEventOrder)
  const changedOldEvents = summary.recentEvents.filter(event => event.seq <= fromSeq
    && !sameFingerprint(cursor.recentEventFingerprints, String(event.seq), event))
  const header: DeltaHeader = { mode: 'delta', fromSeq, highWaterSeq, epoch }
  if (fromSeq === highWaterSeq && !tasks.changed.length && !runs.changed.length && !tasks.order && !runs.order
    && !metaChanged && !countsChanged && !requestsChanged && !eventOrderChanged && !changedOldEvents.length) {
    return { ...header, unchanged: true }
  }

  const recentBySeq = new Map(summary.recentEvents.map(event => [event.seq, event]))
  return {
    ...header, unchanged: false,
    changedTasks: tasks.changed, removedTaskIds: tasks.removed,
    changedRuns: runs.changed, removedRunIds: runs.removed,
    newEvents: newer.map(event => recentBySeq.get(event.seq) ?? summarizeEvent(event, limit)),
    pendingRequests: summary.pendingRequests, counts: summary.counts,
    ...(tasks.order ? { taskOrder: tasks.order } : {}),
    ...(runs.order ? { runOrder: runs.order } : {}),
    ...(metaChanged ? { meta: summary.meta } : {}),
    ...(eventOrderChanged ? { recentEventOrder: eventOrder } : {}),
    ...(changedOldEvents.length ? { changedRecentEvents: changedOldEvents } : {}),
  }
}

function applyRows<T extends Entity>(current: readonly T[], changed: readonly T[], removed: readonly string[],
  order: readonly string[] | undefined): T[] {
  const rows = new Map(current.map(row => [row.id, row]))
  for (const id of removed) rows.delete(id)
  for (const row of changed) rows.set(row.id, row)
  return order ? order.map(id => {
    const row = rows.get(id)
    if (!row) throw Error('Missing snapshot delta entity: rebuild required')
    return row
  }) : [...rows.values()]
}

/** Apply in polling order to the exact view that provided the request cursor. */
export function applySnapshotDelta(current: SnapshotSummary | null | undefined, delta: SnapshotDelta): SnapshotSummary {
  if (delta.mode === 'full_rebuild') return delta.summary
  if (!current || current.version !== SNAPSHOT_SUMMARY_VERSION || current.epoch !== delta.epoch
    || current.highWaterSeq !== delta.fromSeq) throw Error('Snapshot delta does not match this view: rebuild required')
  if (delta.unchanged) return current
  const eventOrder = delta.recentEventOrder ?? current.recentEvents.map(event => event.seq)
  const events = new Map([...current.recentEvents, ...delta.newEvents, ...(delta.changedRecentEvents ?? [])].map(event => [event.seq, event]))
  return flatten({
    meta: delta.meta ?? extractMeta(current),
    version: SNAPSHOT_SUMMARY_VERSION, epoch: delta.epoch, highWaterSeq: delta.highWaterSeq,
    counts: delta.counts, pendingRequests: delta.pendingRequests,
    tasks: applyRows(current.tasks, delta.changedTasks, delta.removedTaskIds, delta.taskOrder),
    runs: applyRows(current.runs, delta.changedRuns, delta.removedRunIds, delta.runOrder),
    recentEvents: eventOrder.map(seq => {
      const event = events.get(seq)
      if (!event) throw Error('Missing snapshot delta event: rebuild required')
      return event
    }),
  })
}

export interface EventPageOptions {
  beforeSeq?: number
  afterSeq?: number
  taskId?: string
  runId?: string
  limit?: number
}

// Mirrors the workbench timeline filter. Other usage, quota and activity stay visible.
export const ROUTINE_TIMELINE_TICKS = [
  ['quota', 'Codex rate limit update'],
  ['usage', 'Codex token usage'],
] as const

// Budget the JSON value, leaving room for the service's JSONL framing.
const EVENT_DETAIL_WIRE_LIMIT = 1024 * 1024 - 256

export interface EventPageCounts {
  /** All retained events in the requested task/Run scope, before cursor and page limits. */
  totalCount: number | null
  /** Same scope and snapshot, excluding ROUTINE_TIMELINE_TICKS. */
  visibleTotalCount: number | null
}

type EventPage = EventPageCounts & {
  items: SnapshotEvent[]
  hasMore: boolean
  nextBeforeSeq: number | null
  nextAfterSeq: number | null
}

const unknownCounts: EventPageCounts = { totalCount: null, visibleTotalCount: null }
const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

export function eventPageLimit(limit: number | undefined) {
  return bound(limit, DEFAULT_RECENT, 1, MAX_RECENT)
}

function compactEvent(event: SnapshotEvent, clean: SnapshotEvent, maxBytes: number): SnapshotEvent {
  const data: Record<string, string | number> = {}
  let identityOmitted = false
  if (object(clean.data) && object(event.data)) {
    for (const key of ['requestId', 'id', 'resolvedRequestId']) {
      const original = event.data[key]
      if (typeof original !== 'string' && typeof original !== 'number') continue
      if (clean.data[key] === original) data[key] = original
      else identityOmitted = true
    }
  }
  // Even when oversized request identities must be dropped, never turn a historical receipt into a success.
  const receipt = event.type === 'task.accepted' && object(clean.data) && clean.data.historicalOnly === true
    ? { historicalOnly: true } : {}
  const minimal = { seq: event.seq, data: receipt, truncated: true }
  let summary: SnapshotEvent = { ...minimal, data: { ...data, ...receipt } }
  if (identityOmitted || (Object.keys(data).length > 0 && wireBytes(summary) > maxBytes)) {
    // Keep the identity fields together: older clients fall back from requestId to id.
    summary = { ...minimal, identityOmitted: true }
  }
  if (clean.taskId === event.taskId && clean.runId === event.runId) {
    const scoped = { ...summary, ...pick(clean, 'taskId runId') }
    if (wireBytes(scoped) <= maxBytes) summary = scoped
  }
  const context = {
    ...pick(clean, 'type at'),
    message: typeof clean.message === 'string' ? crop(clean.message, PREVIEW_LIMIT) : '',
  }
  for (const [key, value] of Object.entries(context)) {
    const withContext = { ...summary, [key]: value }
    if (wireBytes(withContext) <= maxBytes) summary = withContext
  }
  return summary
}

/** Read candidates in cursor order, including a lookahead when there are more rows.
 * Keep the returned page in ascending display order in both directions. */
export function buildEventPage(candidates: Iterable<SnapshotEvent>, options: EventPageOptions,
  counts: EventPageCounts, maxBytes = EVENT_DETAIL_WIRE_LIMIT): EventPage {
  const limit = eventPageLimit(options.limit)
  const page: EventPage = {
    items: [], hasMore: false, nextBeforeSeq: null, nextAfterSeq: null, ...counts,
  }
  if (wireBytes(page) > maxBytes) throw Error('事件分页超过单次响应大小限制')
  const forward = options.afterSeq !== undefined
  let itemsBytes = 0
  const iterator = candidates[Symbol.iterator]()
  try {
    let current = iterator.next()
    while (!current.done) {
      const event = current.value
      current = iterator.next()
      const firstSeq = page.items[0]?.seq ?? event.seq
      const nextBeforeSeq = forward ? firstSeq : event.seq
      const nextAfterSeq = forward ? event.seq : firstSeq
      const hasMore = !current.done
      const headerBytes = wireBytes({ ...page, items: [], nextBeforeSeq, nextAfterSeq, hasMore })
      const separatorBytes = page.items.length ? 1 : 0
      const remaining = maxBytes - headerBytes - itemsBytes - separatorBytes
      let item = safe(event) as SnapshotEvent
      let size = wireBytes(item)
      if (size > remaining) {
        if (page.items.length) break
        // The first row must advance the cursor even if only its safe summary fits.
        item = compactEvent(event, item, remaining)
        size = wireBytes(item)
        if (size > remaining) throw Error('事件分页超过单次响应大小限制')
      }
      page.items.push(item)
      itemsBytes += size + separatorBytes
      Object.assign(page, { hasMore, nextBeforeSeq, nextAfterSeq })
      if (page.items.length === limit) break
    }
  } finally {
    iterator.return?.()
  }
  if (!forward) page.items.reverse()
  return page
}

/** Exclusive cursors. A supplied array can be a truncated history, so its totals are unknown. */
export function selectEventPage(events: readonly SnapshotEvent[], options: EventPageOptions = {},
  maxBytes = EVENT_DETAIL_WIRE_LIMIT) {
  const matching = orderedEvents(events).filter(event => (
    (options.beforeSeq === undefined || event.seq < options.beforeSeq)
    && (options.afterSeq === undefined || event.seq > options.afterSeq)
    && (options.taskId === undefined || event.taskId === options.taskId)
    && (options.runId === undefined || event.runId === options.runId)
  ))
  if (options.afterSeq === undefined) matching.reverse()
  return buildEventPage(matching, options, unknownCounts, maxBytes)
}

export function buildTaskDetail(task: Entity, runs: readonly Entity[], readPage: (maxBytes: number) => EventPage) {
  const detail = { task: safe(task) as Entity, runs: runs.map(run => safe(run) as Entity) }
  const maxBytes = EVENT_DETAIL_WIRE_LIMIT - wireBytes(detail) - wireBytes('events') - 2
  if (maxBytes < 0) throw Error('工单及运行详情超过单次响应大小限制')
  return { ...detail, events: readPage(maxBytes) }
}

/** Only the requested task and its Runs. Full available detail text is redacted before serialization. */
export function selectTaskDetail(fullSnapshot: SnapshotProjectionInput, taskId: string,
  options: Omit<EventPageOptions, 'taskId'> = {}) {
  const task = fullSnapshot.tasks.find(task => task.id === taskId)
  if (!task) return null
  const runs = fullSnapshot.runs.filter(run => run.taskId === taskId)
  const ids = new Set(runs.map(run => run.id))
  const related = (fullSnapshot.events ?? []).filter(event => event.taskId === taskId
    || (event.taskId == null && event.runId != null && ids.has(event.runId)))
  return buildTaskDetail(task, runs, maxBytes => selectEventPage(related, options, maxBytes))
}
