import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import type { AdapterEvent, RunContext } from '../src/contracts.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'
import { applySnapshotDelta, snapshotCursor, type SnapshotCursor, type SnapshotDelta, type SnapshotSummary } from '../src/snapshot-summary.ts'
import type { TelemetryCoalescerStats } from '../src/telemetry-coalescer.ts'
import { WATCHDOG_ATTENTION_EVENT, type WatchdogMonitor } from '../src/watchdog.ts'

type Run = (ctx: RunContext) => Promise<{text: string, sessionId?: string}>
const observer = { credential: 'invalid-fixture-credential' }
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value))

function project(t: TestContext, run: Run) {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m10-b6-'))
  const cores: Core[] = []
  async function close(core: Core) {
    await core.request('shutdown', {mode: 'stop'})
    await until(() => core.live.size === 0, 'Core shutdown')
    core.store.db.close()
    cores.splice(cores.indexOf(core), 1)
  }
  t.after(async () => {
    for (const core of cores.slice().reverse()) await close(core)
    await rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100})
  })
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'fixture'])
  const registry = new Registry()
  for (const id of ['codex', 'dsh', 'opencodex']) {
    registry.modules.set(id, {id, title: id, probe: async () => ({available: true, capabilities: []}), run})
  }
  function open() {
    const core = new Core(root, registry)
    cores.push(core)
    return core
  }
  return {core: open(), open, close}
}

async function until<T>(get: () => T, label: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 15_000
  do {
    const value = get()
    if (value) return value
    await delay(15)
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for ' + label)
}

async function finished(core: Core, taskId: string, status = 'succeeded') {
  const run = await until(() => core.store.runs().find(row =>
    row.taskId === taskId && ['succeeded', 'failed', 'cancelled', 'quota_blocked'].includes(row.status)
    && !core.live.has(row.id)), 'Run completion')
  assert.equal(run.status, status, String(run.error ?? ''))
  return run
}

const create = (core: Core, title: string, profileId = 'dsh', prompt = title) =>
  core.request('task.create', {title, profileId, prompt, acceptance: 'Inspect the fixture'})
const stats = async (core: Core): Promise<TelemetryCoalescerStats> =>
  core.request('telemetry.stats', {}, observer)
const eventsFor = (core: Core, runId: string) =>
  core.store.db.prepare('SELECT seq,type,message,data FROM events WHERE runId=? ORDER BY seq').all(runId)
    .map(row => ({seq: Number(row.seq), type: String(row.type), message: String(row.message), data: JSON.parse(String(row.data))}))

function assertOrder(rows: ReturnType<typeof eventsFor>, markers: string[]) {
  const selected = rows.map(row => markers.includes(row.message) ? row.message : row.type)
    .filter(marker => markers.includes(marker))
  assert.deepEqual(selected, markers)
}

test('Core reduces SQLite telemetry writes while preserving live state, approvals, quota and DSH costs in order', async t => {
  let ctx: RunContext | undefined
  const gate = Promise.withResolvers<void>()
  const answers: Array<[string, string]> = []
  const {core} = project(t, async worker => {
    if (worker.profile.adapter === 'opencodex') {
      worker.emit({type: 'quota', message: 'Codex rate limit update', data: {usedPercent: 100, resetsAt: 1_900_000_000}})
      worker.emit({type: 'usage', message: 'DS token usage', data: {totalTokens: 17}})
      return {text: 'OpenCodex finished'}
    }
    worker.bind({answer: async (id, value) => { answers.push([id, value]) }})
    ctx = worker
    await Promise.race([gate.promise, new Promise<never>((_, reject) => {
      worker.signal.addEventListener('abort', () => reject(worker.signal.reason), {once: true})
    })])
    return {text: 'DSH finished'}
  })
  const task = await create(core, 'Telemetry fixture')
  await core.request('task.dispatch', {id: task.id})
  const worker = await until(() => ctx, 'adapter entry')
  const runId = core.store.latest(task.id).id
  const rowsBefore = eventsFor(core, runId).length
  const initial = await stats(core)
  const bursts = 120
  let sent = 0
  const emit = (event: AdapterEvent) => { sent++; worker.emit(event) }
  emit({type: 'session', message: 'native session established', sessionId: 'dsh-fixture-session'})
  for (let i = 0; i < bursts; i++) {
    emit({type: 'activity', message: 'intermediate activity', data: {phase: 'working'}})
    emit({type: 'activity', message: 'intermediate activity', data: {phase: 'working'}})
    emit({type: 'usage', message: 'intermediate usage', data: {totalTokens: i}})
    emit({type: 'quota', message: 'intermediate quota', data: {usedPercent: 40 + i % 5}})
  }
  emit({type: 'activity', message: 'latest live activity', data: {phase: 'working'}})
  const live = await core.request('snapshot')
  assert.equal(live.runs.find(row => row.id === runId).activity.message, 'latest live activity')
  assert.equal(live.usage.dsh.totalTokens, 119)
  assert.equal(live.quota.dsh.usedPercent, 44)
  emit({type: 'activity', message: 'native turn anchor', data: {phase: 'working', nativeTurnId: 'turn-fixture'}})
  const anchored = core.store.run(runId)
  assert.equal(anchored.sessionId, 'dsh-fixture-session')
  assert.equal(anchored.nativeTurnId, 'turn-fixture')
  assert.equal(eventsFor(core, runId).at(-1)?.message, 'native turn anchor')

  emit({type: 'approval', message: 'approve fixture action', data: {requestId: 'approval-fixture'}})
  const waiting = await core.request('snapshot')
  assert.deepEqual(waiting.runs.find(row => row.id === runId).pendingRequests.map(request => request.requestId), ['approval-fixture'])
  assert.equal(core.store.run(runId).status, 'waiting_user')
  emit({type: 'activity', message: 'activity before answer', data: {phase: 'working'}})
  await core.request('run.answer', {id: runId, requestId: 'approval-fixture', value: 'accepted'})
  assert.deepEqual(answers, [['approval-fixture', 'accepted']])
  assert.equal(core.store.run(runId).status, 'running')
  assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM requests WHERE runId=?').get(runId)?.n, 0)
  assertOrder(eventsFor(core, runId), ['approve fixture action', 'activity before answer', 'user.answered'])

  for (const usedPercent of [81, 96, 12]) {
    emit({type: 'quota', message: 'quota ' + usedPercent, data: {usedPercent}})
    const persisted = eventsFor(core, runId).findLast(row => row.type === 'quota')
    assert.equal(persisted?.data.usedPercent, usedPercent)
    assert.equal(core.store.get('quota').dsh.usedPercent, usedPercent)
  }
  const fees = [0.12, 0.23, 0.34].map(amount => ({amount, currency: 'CNY', source: 'dsh-fixture-meter'}))
  for (const fee of fees) {
    emit({type: 'usage', message: 'fee ' + fee.amount, data: fee})
    const ledger = await core.request('cost.budget.state', {taskId: task.id})
    assert.deepEqual(ledger.accounts.map(a => [a.cumulative, a.currency, a.source]),
      [[fee.amount, fee.currency, fee.source]])
  }

  emit({type: 'activity', message: 'buffered tail before success', data: {phase: 'working'}})
  gate.resolve()
  await finished(core, task.id)
  const rows = eventsFor(core, runId)
  assertOrder(rows, ['native session established', 'latest live activity', 'native turn anchor',
    'approve fixture action', 'activity before answer', 'user.answered', 'quota 81', 'quota 96', 'quota 12',
    'fee 0.12', 'fee 0.23', 'fee 0.34', 'buffered tail before success', 'task.review'])
  assert.deepEqual(rows.filter(row => row.type === 'approval' || row.type === 'user.answered')
    .map(row => row.data.requestId), ['approval-fixture', 'approval-fixture'])
  assert.equal(rows.filter(row => row.type === 'quota.warning').length, 1)
  assert.deepEqual(rows.filter(row => row.message.startsWith('fee '))
    .map(({data: {amount, currency, source}}) => ({amount, currency, source})), fees)
  const written = rows.length - rowsBefore
  const reduction = 1 - written / sent
  t.diagnostic(`Adapter events ${sent}, SQLite rows ${written} (including business/terminal rows), reduction ${(100 * reduction).toFixed(2)}%`)
  const final = await stats(core)

  await core.request('plugins.set', {id: 'opencodex', enabled: true})
  const openTask = await create(core, 'Account quota isolation', 'opencodex')
  await core.request('task.dispatch', {id: openTask.id})
  const openRun = await finished(core, openTask.id)
  const openRows = eventsFor(core, openRun.id)
  assert.equal(openRows.filter(row => row.type === 'quota' || row.type === 'quota.warning').length, 0)
  assert.equal(core.store.get('quota').opencodex, undefined)
  assert.equal(core.store.get('quota').dsh.usedPercent, 12)
  assert.equal(core.store.get('usage').opencodex.totalTokens, 17)
  assertOrder(openRows, ['DS token usage', 'task.review'])
  assert.equal((await stats(core)).activeRuns, 0)
  assert.equal(final.activeRuns, 0)
  assert.ok(reduction >= 0.75)
  assert.ok(final.received - initial.received >= 4 * bursts, JSON.stringify(final))
  assert.ok(final.emitted - initial.emitted <= written, JSON.stringify(final))
  assert.ok(final.reductionRatio >= 0.75, JSON.stringify(final))
})

test('native Codex quota crossings and resets flush buffered activity and preserve only significant updates', async t => {
  const message = 'Codex rate limit update'
  const resetsAt = 1_900_000_000
  const observed: number[][] = []
  const {core} = project(t, async worker => {
    const runId = [...core.live.keys()][0]
    const quota = (usedPercent: number, reset = resetsAt) =>
      worker.emit({type: 'quota', message, data: {usedPercent, resetsAt: reset}})
    const readQuota = () => eventsFor(core, runId).filter(row => row.type === 'quota')
      .map(row => row.data.usedPercent)
    for (let i = 0; i < 120; i++) quota(60 + i % 5)
    quota(60)
    observed.push(readQuota())
    worker.emit({type: 'activity', message: 'activity before quota crossing'})
    quota(96)
    observed.push(readQuota())
    worker.emit({type: 'activity', message: 'activity before quota reset'})
    quota(4, resetsAt + 3600)
    observed.push(readQuota())
    // This reset moves the window without crossing the project's warning threshold.
    quota(3, resetsAt + 7200)
    observed.push(readQuota())
    for (let i = 0; i < 120; i++) quota(4 + i % 5, resetsAt + 7200)
    return {text: 'Codex finished'}
  })
  const task = await create(core, 'Native Codex quota', 'codex')
  const initial = await stats(core)
  await core.request('task.dispatch', {id: task.id})
  const run = await finished(core, task.id)
  assert.deepEqual(observed, [[], [96], [96, 4], [96, 4, 3]])
  const rows = eventsFor(core, run.id)
  assert.deepEqual(rows.filter(row => row.type === 'quota').map(row => row.data), [
    {usedPercent: 96, resetsAt},
    {usedPercent: 4, resetsAt: resetsAt + 3600},
    {usedPercent: 3, resetsAt: resetsAt + 7200}
  ])
  assertOrder(rows, ['activity before quota crossing', 'quota.warning', message,
    'activity before quota reset', message, message, 'task.review'])
  assert.equal(core.store.get('quota').codex.usedPercent, 8)
  // Three significant quota events and two activities reached the coalescer.
  assert.equal((await stats(core)).received - initial.received, 5)
})

test('native Codex quota exhaustion and recovery flush buffered telemetry in the same window', async t => {
  for (const [middle, last] of [[99, 100], [100, 99]]) {
    await t.test(`89 → ${middle} → ${last}`, async t => {
      let ctx: RunContext | undefined
      const {core} = project(t, async worker => {
        ctx = worker
        return new Promise<never>((_, reject) => {
          worker.signal.addEventListener('abort', () => reject(worker.signal.reason), {once: true})
        })
      })
      const task = await create(core, 'Native Codex quota exhaustion boundary', 'codex')
      await core.request('task.dispatch', {id: task.id})
      const worker = await until(() => ctx, 'adapter entry')
      const runId = core.store.latest(task.id).id
      const now = Date.now(), resetsAt = Math.floor(now / 1000) + 3600
      const message = 'Codex rate limit update'
      const bufferedUsage = 'usage before quota exhaustion boundary'
      const quota = (usedPercent: number) =>
        worker.emit({type: 'quota', message, data: {usedPercent, resetsAt}})
      const readRows = () => eventsFor(core, runId)
      const assertBlocked = async (blocked: boolean) => {
        const state = await core.request('watchdog.state', {runId, now})
        assert.equal(state.entries[0].structuredStatus.quotaBlocked.blocked, blocked)
        assert.equal(state.counts.quotaBlocked ?? 0, Number(blocked))
      }

      quota(89)
      assert.equal(readRows().some(row => row.message === message), false)
      await assertBlocked(false)
      quota(middle)
      await assertBlocked(middle >= 100)

      worker.emit({type: 'usage', message: bufferedUsage, data: {totalTokens: 17}})
      assert.equal(readRows().some(row => row.message === bufferedUsage), false)
      quota(last)
      await assertBlocked(last >= 100)
      assert.deepEqual(readRows().filter(row => row.message === message || row.message === bufferedUsage)
        .map(row => row.data), [
        {usedPercent: middle, resetsAt},
        {totalTokens: 17},
        {usedPercent: last, resetsAt},
      ])
    })
  }
})

test('Watchdog uses the latest live activity when a duplicate is absent from SQLite', async t => {
  let ctx: RunContext | undefined
  const {core} = project(t, async worker => {
    ctx = worker
    await new Promise<never>((_, reject) => {
      worker.signal.addEventListener('abort', () => reject(worker.signal.reason), {once: true})
    })
    assert.fail('Run should have been aborted')
  })
  await core.request('module.save', {id: 'watchdog', enabled: true, expectedRevision: 1})
  const task = await create(core, 'Deduplicated activity')
  await core.request('task.dispatch', {id: task.id})
  const worker = await until(() => ctx, 'adapter entry')
  const runId = core.store.latest(task.id).id
  const started = Date.now()
  t.mock.timers.enable({apis: ['Date'], now: started})
  const activity: AdapterEvent = {type: 'activity', message: 'DSH running'}
  worker.emit(activity)
  // A non-progress event flushes the first activity without moving the progress anchor.
  worker.emit({type: 'usage', message: 'Recorded DSH fee', data: {amount: 0.12, currency: 'CNY', source: 'dsh-fixture-meter'}})
  t.mock.timers.tick(250)
  worker.emit(activity)
  assert.equal(eventsFor(core, runId).filter(row => row.message === activity.message).length, 1)
  assert.equal((await stats(core)).deduplicated, 1)

  const monitor = (core as unknown as {localWatchdog: WatchdogMonitor}).localWatchdog
  const justBefore = started + 600_100
  const active = await core.request('watchdog.state', {runId, now: justBefore})
  assert.equal(active.entries[0].category, 'active')
  assert.equal(active.entries[0].lastProgressAt, new Date(started + 250).toISOString())
  assert.equal(active.entries[0].noProgressMs, 599_850)
  assert.equal(active.counts.attention, 0)
  assert.equal(monitor.tick(justBefore), 0)
  assert.equal(eventsFor(core, runId).filter(row => row.type === WATCHDOG_ATTENTION_EVENT).length, 0)

  const justAfter = started + 600_251
  assert.equal(monitor.tick(justAfter), 1)
  const silent = await core.request('watchdog.state', {runId, now: justAfter})
  assert.equal(silent.entries[0].category, 'long_silence')
  assert.equal(silent.entries[0].noProgressMs, 600_001)
  assert.equal(silent.counts.attention, 1)
  assert.equal(eventsFor(core, runId).filter(row => row.type === WATCHDOG_ATTENTION_EVENT).length, 1)
})

test('shutdown stop preserves buffered telemetry before the cancelled terminal row', async t => {
  let ctx: RunContext | undefined
  const {core} = project(t, async worker => {
    ctx = worker
    await new Promise<never>((_, reject) => {
      worker.signal.addEventListener('abort', () => reject(worker.signal.reason), {once: true})
    })
    assert.fail('Run should have been aborted')
  })
  const task = await create(core, 'Shutdown fixture')
  await core.request('task.dispatch', {id: task.id})
  const worker = await until(() => ctx, 'adapter entry')
  worker.emit({type: 'activity', message: 'buffered tail before shutdown', data: {phase: 'working'}})
  await core.request('shutdown', {mode: 'stop'})
  const run = await finished(core, task.id, 'cancelled')
  assertOrder(eventsFor(core, run.id), ['buffered tail before shutdown', 'run.cancelled'])
  assert.equal((await stats(core)).activeRuns, 0)
})

test('snapshot summary, delta and task detail redact URL credentials before clipping previews', async t => {
  const password = '\x66ixture-url-password-8831'.repeat(12)
  const user = 'fixture-url-user'
  const suffix = ' additional fixture text'.repeat(12)
  const url = (scheme: string) => scheme + '://' + user + ':' + password + '@example.com/repo.git'
  const masked = (scheme: string) => scheme + '://[已隐藏]@example.com/repo.git'
  const previewLimit = 64
  let liveSummary: SummaryReply | undefined
  const {core} = project(t, async worker => {
    worker.emit({type: 'activity', message: url('https') + suffix})
    liveSummary = await core.request('snapshot.summary', {}, observer)
    return {text: url('git+https') + suffix}
  })
  const initial = await core.request('snapshot.summary', {previewLimit}, observer)
  const task = await create(core, 'URL fixture', 'dsh', url('https') + suffix)
  await core.request('task.dispatch', {id: task.id})
  const run = await finished(core, task.id)
  const eventSeq = core.store.event('fixture.url', url('http') + suffix, task.id, run.id, {source: url('https') + suffix})
  const oversizedMessage = 'x'.repeat(19_900)
  const oversizedData = 'x'.repeat(17_900)
  const oversizedSeq = core.store.event('fixture.url', oversizedMessage + url('http'), task.id, run.id,
    {source: oversizedData + url('https')})
  const summary = await core.request('snapshot.summary', {previewLimit}, observer)
  const delta = await core.request('snapshot.delta', {cursor: initial.cursor, previewLimit}, observer)
  const detail = await core.request('snapshot.taskDetail', {id: task.id}, observer)

  assert.equal(delta.mode, 'delta')
  const activity = liveSummary?.runs.find(row => row.id === run.id)?.activity as {message: string}
  assert.equal(activity.message, (masked('https') + suffix).slice(0, 180))
  for (const [taskRows, runRows, eventRows] of [
    [summary.tasks, summary.runs, summary.recentEvents],
    [delta.changedTasks, delta.changedRuns, delta.newEvents]
  ]) {
    const event = eventRows.find(row => row.seq === eventSeq)
    for (const [actual, scheme] of [
      [taskRows.find(row => row.id === task.id)?.promptPreview, 'https'],
      [runRows.find(row => row.id === run.id)?.resultPreview, 'git+https'],
      [event?.messagePreview, 'http'],
      [event?.data.source, 'https']
    ]) {
      assert.equal(actual, (masked(scheme) + suffix).slice(0, previewLimit))
    }
  }

  assert.equal(detail.task.prompt, masked('https') + suffix)
  assert.equal(detail.runs.find(row => row.id === run.id)?.result, masked('git+https') + suffix)
  const event = detail.events.items.find(row => row.seq === eventSeq)
  assert.equal(event.message, masked('http') + suffix)
  assert.equal(event.data.source, masked('https') + suffix)
  const oversized = detail.events.items.find(row => row.seq === oversizedSeq)
  assert.equal(oversized.message, oversizedMessage + masked('http'))
  assert.equal(oversized.data.source, oversizedData + masked('https'))
  for (const view of [summary, delta, detail, liveSummary]) {
    assert.ok(!JSON.stringify(view).includes('fixture-url-password-8831'))
    assert.ok(!JSON.stringify(view).includes(user))
  }
})

type SummaryReply = SnapshotSummary & {cursor: SnapshotCursor, earliestAvailableSeq: number}
type DeltaReply = SnapshotDelta & {nextCursor: SnapshotCursor, earliestAvailableSeq: number}
const viewOf = ({cursor, earliestAvailableSeq, ...view}: SummaryReply): SnapshotSummary => view

test('Core summary/delta round-trip matches fresh views and preserves legacy snapshot and safe full history', async t => {
  const promptSecret = 'fixture-prompt-secret-9431'
  const resultSecret = 'fixture-result-secret-6240'
  const eventSecret = 'fixture-event-secret-8752'
  const long = '中文工单和执行结果需要完整保留。'.repeat(800)
  const prompt = 'Authorization: Bearer ' + promptSecret + '\n' + long
  const result = 'Cookie: fixture=' + resultSecret + '\n' + long
  const {core, open, close} = project(t, async () => ({text: result}))
  const s = core.store
  const options = {recentEventLimit: 7, previewLimit: 92}
  const summary = async (service = core): Promise<SummaryReply> =>
    wire(await service.request('snapshot.summary', options, observer))
  const delta = async (cursor: SnapshotCursor, service = core): Promise<DeltaReply> =>
    wire(await service.request('snapshot.delta', {cursor, ...options}, observer))

  const first = await create(core, 'First task', 'dsh', prompt)
  const initial = await summary()
  await core.request('task.dispatch', {id: first.id})
  const firstRun = await finished(core, first.id)
  let view = viewOf(initial)
  let cursor = initial.cursor
  async function reconcile() {
    const change = await delta(cursor)
    assert.equal(change.mode, 'delta')
    assert.equal(change.unchanged, false)
    assert.equal(change.fromSeq, cursor.seq)
    const current = await summary()
    view = applySnapshotDelta(view, change)
    assert.deepEqual(view, viewOf(current))
    assert.deepEqual(change.nextCursor, current.cursor)
    assert.deepEqual(current.cursor, snapshotCursor(view))
    assert.equal(change.earliestAvailableSeq, current.earliestAvailableSeq)
    cursor = change.nextCursor
    return change
  }
  await reconcile()

  const second = await create(core, 'Second task', 'dsh', prompt)
  await core.request('task.dispatch', {id: second.id})
  await finished(core, second.id)
  await reconcile()

  // Make the delta interval wider than legacy snapshot.recent() and keep an
  // older event carrying a credential so task detail has to fetch from SQLite.
  const oldEvent = s.event('fixture.history', 'older history', first.id, firstRun.id, {nested: {cookie: eventSecret, keep: 'visible'}})
  const olderRunEvent = s.event('fixture.history', 'run-only history', null, firstRun.id)
  for (let i = 0; i < 205; i++) {
    s.event('fixture.history', '历史记录 ' + i + ' ' + long.slice(0, 800),
      i % 2 ? first.id : second.id, i % 2 ? firstRun.id : null)
  }
  const intervalStart = cursor.seq
  const update = await reconcile()
  assert.deepEqual(update.newEvents.map(row => row.seq),
    Array.from({length: update.highWaterSeq - intervalStart}, (_, index) => intervalStart + index + 1))
  assert.equal(view.recentEvents.length, options.recentEventLimit)

  const legacy = wire(await core.request('snapshot', {}, observer))
  const compact = await summary()
  assert.deepEqual(Object.keys(legacy).sort(),
    ['project', 'tasks', 'milestones', 'lastAcceptance', 'runs', 'events', 'profiles', 'plugins', 'modules', 'quota', 'usage', 'bridge', 'supervisor'].sort())
  assert.equal(legacy.tasks.find(row => row.id === first.id).prompt, prompt)
  assert.ok(legacy.runs.find(row => row.id === firstRun.id).result.endsWith(long))
  assert.equal(legacy.events.some(row => row.seq === oldEvent), false)
  assert.equal(compact.tasks.length, 2)
  assert.equal(compact.runs.length, 2)
  const taskSummary = compact.tasks.find(row => row.id === first.id)
  const runSummary = compact.runs.find(row => row.id === firstRun.id)
  assert.ok(taskSummary && runSummary)
  assert.equal(Object.hasOwn(taskSummary, 'prompt'), false)
  assert.equal(Object.hasOwn(runSummary, 'result'), false)
  const boundary = s.db.prepare('SELECT min(seq) AS low, max(seq) AS high FROM events').get()
  assert.equal(compact.earliestAvailableSeq, boundary?.low)
  assert.equal(compact.highWaterSeq, boundary?.high)
  assert.ok(compact.epoch)
  assert.equal(compact.cursor.epoch, compact.epoch)
  assert.equal(compact.cursor.seq, compact.highWaterSeq)
  assert.ok(!JSON.stringify(compact).includes(promptSecret))
  assert.ok(!JSON.stringify(compact).includes(resultSecret))
  const reduction = 1 - bytes(compact) / bytes(legacy)
  t.diagnostic(`Legacy snapshot ${bytes(legacy)} bytes, summary with cursor ${bytes(compact)} bytes, reduction ${(100 * reduction).toFixed(2)}%`)
  assert.ok(reduction >= 0.75)

  const unchanged = await delta(cursor)
  assert.equal(unchanged.mode, 'delta')
  assert.equal(unchanged.unchanged, true)
  assert.deepEqual(unchanged.nextCursor, cursor)
  assert.deepEqual(applySnapshotDelta(view, unchanged), view)

  const detail = (bounds: {beforeSeq?: number, afterSeq?: number, limit: number}) =>
    core.request('snapshot.taskDetail', {id: first.id, ...bounds}, observer).then(wire)
  const latest = await detail({limit: 2})
  const expected = s.db.prepare('SELECT seq FROM events WHERE taskId=? OR (taskId IS NULL AND runId=?) ORDER BY seq')
    .all(first.id, firstRun.id).map(row => row.seq)
  assert.deepEqual(latest.events.items.map(row => row.seq), expected.slice(-2))
  assert.equal(latest.events.hasMore, true)
  assert.equal(latest.events.nextBeforeSeq, expected.at(-2))
  assert.deepEqual((await detail({beforeSeq: latest.events.nextBeforeSeq, limit: 2})).events.items.map(row => row.seq),
    expected.slice(-4, -2))
  const older = await detail({afterSeq: oldEvent - 1, beforeSeq: olderRunEvent + 1, limit: 1})
  assert.deepEqual(older.events.items.map(row => row.seq), [oldEvent])
  assert.equal(older.events.hasMore, true)
  assert.equal(older.events.nextAfterSeq, oldEvent)
  const next = await detail({afterSeq: older.events.nextAfterSeq, beforeSeq: olderRunEvent + 1, limit: 1})
  assert.deepEqual(next.events.items.map(row => row.seq), [olderRunEvent])
  assert.equal(next.events.hasMore, false)
  assert.deepEqual(older.events.items[0].data.nested, {keep: 'visible'})
  assert.equal(older.task.id, first.id)
  assert.deepEqual(older.runs.map(row => row.id), [firstRun.id])
  assert.ok(older.task.prompt.endsWith(long))
  assert.ok(older.runs[0].result.endsWith(long))
  for (const secret of [promptSecret, resultSecret, eventSecret]) assert.ok(!JSON.stringify(older).includes(secret))

  const missing = s.event('fixture.history', 'missing seq', first.id, firstRun.id)
  s.event('fixture.history', 'after missing seq', first.id, firstRun.id)
  s.db.prepare('DELETE FROM events WHERE seq=?').run(missing)
  const gap = await delta(cursor)
  assert.equal(gap.mode, 'full_rebuild')
  assert.equal(gap.reason, 'cursor_gap')
  assert.deepEqual(applySnapshotDelta(view, gap), viewOf(await summary()))

  await close(core)
  const reopened = open()
  const fresh = await summary(reopened)
  assert.notEqual(fresh.epoch, compact.epoch)
  const restarted = await delta(gap.nextCursor, reopened)
  assert.equal(restarted.mode, 'full_rebuild')
  assert.equal(restarted.reason, 'epoch_mismatch')
  assert.deepEqual(restarted.nextCursor, fresh.cursor)
  assert.deepEqual(applySnapshotDelta(view, restarted), viewOf(fresh))
})
