import { git } from '../src/git.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { applyDelta } from '../desktop/m11-workspace.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SNAPSHOT_SUMMARY_VERSION, applySnapshotDelta, buildSnapshotDelta, buildSnapshotSummary,
  selectEventPage, selectTaskDetail, snapshotCursor, snapshotWireViews,
  type SnapshotProjectionInput, type SnapshotEvent, type SnapshotSummaryOptions,
} from '../src/snapshot-summary.ts'

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const full = (partial: Partial<SnapshotProjectionInput> = {}): SnapshotProjectionInput => ({
  epoch: 'lzx-start-1',
  project: { name: '调度', path: 'E:\\fixtures\\AO', draining: false, supervisor: { threadId: 'supervisor-a', revision: 1 } },
  tasks: [], runs: [], events: [], ...partial,
})
const event = (seq: number, extra: Partial<SnapshotEvent> = {}): SnapshotEvent =>
  ({ seq, type: 'activity', taskId: 'task-a', runId: 'run-a', message: 'work in progress', ...extra })

test('projects 50 tasks / 150 runs / 500 events at ≥75% reduction with a tiny unchanged wire delta', t => {
  const long = '可复查的内容 / 演示数据 '.repeat(480)
  const snapshot = full({
    tasks: Array.from({ length: 50 }, (_, i) => ({
      id: 'T-' + i, title: '工单 ' + i, status: 'review', kind: 'worker', parentId: null,
      priority: i % 4, profileId: 'codex', revision: i + 1, updatedAt: '2026-12-01',
      prompt: long, acceptance: long, workflow: [{ id: 'quality', moduleId: 'quality', status: 'done', result: long }],
    })),
    runs: Array.from({ length: 150 }, (_, i) => ({
      id: 'R-' + i, taskId: 'T-' + (i % 50), status: 'succeeded', result: long, diff: long,
      profile: { id: 'codex', permissionMode: 'workspace-write' },
    })),
    events: Array.from({ length: 500 }, (_, i) => event(i + 1, { message: long })),
  })
  const summary = buildSnapshotSummary(snapshot)
  const delta = buildSnapshotDelta(snapshot, wire(snapshotCursor(summary)))
  const sourceLength = JSON.stringify(snapshot).length
  const summaryLength = JSON.stringify(summary).length
  const reduction = (1 - bytes(summary) / bytes(snapshot)) * 100
  t.diagnostic('JSON UTF-16 units ' + sourceLength + ' -> ' + summaryLength
    + '; UTF-8 bytes ' + bytes(snapshot) + ' -> ' + bytes(summary) + ' (' + reduction.toFixed(2)
    + '% smaller); unchanged delta ' + bytes(delta) + ' bytes')
  assert.ok(reduction >= 75)
  assert.ok(summaryLength <= sourceLength * 0.25)
  assert.equal(summary.version, SNAPSHOT_SUMMARY_VERSION)
  assert.equal(summary.highWaterSeq, 500)
  assert.equal(summary.recentEvents.length, 50)
  assert.deepEqual(summary.recentEvents.map(row => row.seq), Array.from({ length: 50 }, (_, i) => i + 451))
  assert.equal(summary.tasks[0].promptLength, long.length)
  assert.ok(String(summary.tasks[0].promptPreview).length <= 240)
  assert.equal(summary.tasks[0].hasFullDetail, true)
  assert.equal(summary.runs[0].resultLength, long.length)
  assert.ok(String(summary.runs[0].resultPreview).length <= 240)
  assert.ok(!Object.hasOwn(summary.tasks[0], 'prompt'))
  assert.ok(!Object.hasOwn(summary.runs[0], 'diff'))
  assert.deepEqual(summary.counts, { tasks: 50, runs: 150, pendingRequests: 0 })
  assert.deepEqual(delta, { mode: 'delta', fromSeq: 500, highWaterSeq: 500, epoch: 'lzx-start-1', unchanged: true })
  assert.ok(bytes(delta) < 128, JSON.stringify(delta))
})

test('two independent views reconcile after create, dispatch, activity, approval, answer, accept, and archive', () => {
  const task = { id: 'task-a', title: 'Write summary', status: 'ready', revision: 1, updatedAt: 't1',
    profileId: 'codex', dependencies: ['task-b'], parentId: null, prompt: 'prepare summary', acceptance: 'same view',
    workflow: [{ id: 'quality', moduleId: 'review', status: 'pending' }] }
  const taskB = { id: 'task-b', title: 'Dependency', revision: 1, status: 'done' }
  const run = { id: 'run-a', taskId: 'task-a', status: 'running', live: true, pendingRequests: [],
    profile: { id: 'codex', adapter: 'codex' } }
  const approval = { id: 'approval-a', question: 'Continue?', options: ['Continue', 'Stop'] }
  const snapshots = [
    full(),
    full({ tasks: [task, taskB], events: [event(1, { type: 'task.created', runId: null })] }),
    full({ tasks: [{ ...task, status: 'running', revision: 2 }, taskB], runs: [run],
      events: [event(1), event(2, { type: 'run.started' })] }),
    full({ tasks: [{ ...task, status: 'running', revision: 2 }, taskB], runs: [{ ...run, activity: { message: '正在运行', at: 't2' } }],
      events: [event(1), event(2), event(3)] }),
    full({ tasks: [taskB, { ...task, status: 'waiting_user', revision: 3 }],
      runs: [{ ...run, status: 'waiting_user', pendingRequests: [approval] }],
      events: [event(1), event(2), event(3), event(4, { type: 'approval' })] }),
    full({ tasks: [{ ...task, status: 'running', revision: 4 }, taskB], runs: [run],
      events: [event(3), event(4), event(5, { type: 'user.answered' })] }),
    full({ tasks: [{ ...task, status: 'done', revision: 5, workflow: [{ id: 'quality', moduleId: 'review', status: 'done' }] }, taskB],
      runs: [{ ...run, status: 'succeeded', live: false, result: 'accepted' }],
      lastAcceptance: { taskId: 'task-a', type: 'task.accepted' },
      events: [event(5), event(6, { type: 'task.accepted' })] }),
    full({ tasks: [taskB], runs: [], events: [event(6), event(7, { type: 'task.archived' })] }),
  ]
  const opts: SnapshotSummaryOptions = { recentEventLimit: 2 }
  let first = buildSnapshotSummary(snapshots[0], opts)
  let second = wire(first)
  for (let i = 1; i < snapshots.length; i++) {
    const delta = wire(buildSnapshotDelta(snapshots[i], wire(snapshotCursor(first)), opts))
    assert.equal(delta.mode, 'delta')
    if (delta.mode !== 'delta' || delta.unchanged) assert.fail('expected changes')
    if (i === 2) assert.equal(delta.changedTasks.find(row => row.id === 'task-a')?.latestRunId, 'run-a')
    if (i === 4) assert.deepEqual(delta.pendingRequests.map(req => req.requestId ?? req.id), ['approval-a'])
    if (i === 5) assert.deepEqual(delta.pendingRequests, [])
    if (i === 7) {
      assert.deepEqual(delta.removedTaskIds, ['task-a'])
      assert.deepEqual(delta.removedRunIds, ['run-a'])
    }
    first = applySnapshotDelta(first, delta)
    assert.deepEqual(first, buildSnapshotSummary(snapshots[i], opts))
    if (i % 2) continue
    const catchUp = wire(buildSnapshotDelta(snapshots[i], snapshotCursor(second), opts))
    assert.equal(catchUp.mode, 'delta')
    second = applySnapshotDelta(second, catchUp)
    assert.deepEqual(second, first)
  }
})

test('delta detects same-sequence live/cost/project changes, event window trims, and legacy cursor missing maps', () => {
  const a = { id: '0', title: 'A', revision: 4, cost: { amount: 0 } }
  const b = { id: '1', title: 'B', revision: 3 }
  const run = { id: 'run-a', taskId: '0', status: 'running', live: true }
  const previous = full({ tasks: [a, b], runs: [run], events: [event(1), event(2), event(3)] })
  const next = full({
    tasks: [{ ...a, cost: { amount: 1 } }],
    runs: [{ ...run, live: false }],
    project: { name: '调度', draining: true },
    watchdog: { progress: 'idle' },
    events: [event(2, { message: 'corrected even at same seq' }), event(3)],
  })
  const first = buildSnapshotSummary(previous)
  const cursor = snapshotCursor(first)
  assert.ok(cursor)
  const nextSummary = buildSnapshotSummary(next)
  const delta = wire(buildSnapshotDelta(next, cursor))
  assert.equal(delta.mode, 'delta')
  if (delta.mode !== 'delta' || delta.unchanged) assert.fail('same seq does not imply unchanged')
  assert.deepEqual(delta.removedTaskIds, ['1'])
  assert.deepEqual(delta.newEvents, [])
  assert.deepEqual(applySnapshotDelta(first, delta), nextSummary)
  assert.deepEqual(applySnapshotDelta(first, wire(buildSnapshotDelta(next, {
    epoch: cursor.epoch, seq: cursor.seq, taskRevisions: cursor.taskRevisions, runFingerprints: cursor.runFingerprints,
  }))), nextSummary)
  assert.throws(() => applySnapshotDelta(buildSnapshotSummary(full()), delta), /rebuild required/)
  const trim = { previewLimit: 8, recentEventLimit: 0 }
  const noEvents = buildSnapshotSummary(next, trim)
  assert.deepEqual(noEvents.recentEvents, [])
  assert.equal(noEvents.runs[0].status, 'running')
  assert.equal(noEvents.runs[0].taskId, '0')
  assert.deepEqual(applySnapshotDelta(nextSummary, wire(buildSnapshotDelta(next, snapshotCursor(nextSummary), trim))), noEvents)
})

test('all cursor rebuild reasons and sparse older inbox windows are handled safely', () => {
  const snapshot = full({ events: [event(1), event(6), event(7), event(8)], earliestAvailableSeq: 6, highWaterSeq: 8 })
  const reasons = [
    [undefined, 'initial'],
    [{ epoch: 'other-boot', seq: 8 }, 'epoch_mismatch'],
    [{ epoch: 'lzx-start-1', seq: 9 }, 'cursor_ahead'],
    [{ epoch: 'lzx-start-1', seq: 4 }, 'cursor_gap'],
    [{ epoch: 'lzx-start-1', seq: -1 }, 'cursor_gap'],
  ] as const
  for (const [cursor, reason] of reasons) {
    const result = buildSnapshotDelta(snapshot, cursor)
    assert.equal(result.mode, 'full_rebuild')
    if (result.mode !== 'full_rebuild') assert.fail('expected ' + reason)
    assert.equal(result.reason, reason)
    assert.equal(result.highWaterSeq, 8)
    assert.equal(result.epoch, 'lzx-start-1')
    assert.deepEqual(applySnapshotDelta(null, result), buildSnapshotSummary(snapshot))
  }
  const resume = buildSnapshotDelta(snapshot, { epoch: 'lzx-start-1', seq: 5 })
  assert.equal(resume.mode, 'delta')
  if (resume.mode === 'delta' && !resume.unchanged) assert.deepEqual(resume.newEvents.map(row => row.seq), [6, 7, 8])
  for (const events of [[event(6), event(8)], [event(6), event(7)], []]) {
    const gap = buildSnapshotDelta({ ...snapshot, events }, { epoch: 'lzx-start-1', seq: 5 })
    assert.equal(gap.mode === 'full_rebuild' && gap.reason, 'cursor_gap')
  }
  const legacy = { ...snapshot, epoch: undefined }
  assert.equal(buildSnapshotSummary(legacy).epoch, null)
  assert.equal(snapshotCursor(buildSnapshotSummary(legacy)), undefined)
  assert.equal(buildSnapshotDelta(legacy, { epoch: 'lzx-start-1', seq: 8 }).mode, 'full_rebuild')
  assert.equal(buildSnapshotSummary(legacy, { epoch: 'caller-owned' }).epoch, 'caller-owned')
  assert.throws(() => buildSnapshotSummary(snapshot, { epoch: 'conflict' }), /Conflicting/)
})

test('credentials are removed before cropping, metadata is retained, and all pending choices survive', () => {
  const prefix = 'a'.repeat(233)
  const fakeBearer = 'example-bearer-not-a-real-credential'
  const fakeToken = 'example-quoted-token 2 characters with spaces'
  const fakeCli = 'example-command-secret-token'
  const fakeNested = 'example-structured-api-key'
  const fakeSecret = 'example-private-secret'
  const fakeTeam = 'example-team-secret'
  const longOption = '审批选项：' + '明细'.repeat(180)
  const cases = Array.from({ length: 72 }, (_, i) => ({
    requestId: 'req-' + i, question: '继续？ ' + i, options: [longOption, '拒绝'],
    details: { authToken: fakeNested, operations: [{ decision: 'approve', message: 'access_token: "' + fakeToken + '"' }] },
  }))
  const snapshot = full({
    project: { name: '调度', policy: { monitorQuota: true, apiKey: fakeNested }, supervisor: { threadId: 's1' } },
    watchdog: { active: true, bearerToken: fakeBearer },
    tasks: [{ id: 'task-a', title: '计划', kind: 'worker', sourceTaskId: 'parent', parentId: 'parent', priority: 3, revision: 7,
      profileId: 'codex', updatedAt: 't', latestRunId: 'run-a', status: 'waiting_user',
      prompt: prefix + ' Bearer ' + fakeBearer, acceptance: 'echo --client-secret ' + fakeCli,
      workflow: [{ id: 'qa', moduleId: 'quality', status: 'running', childTaskId: 'child', snapshot: { revision: 'ref-a', diff: fakeSecret } }],
    }],
    runs: [
      { id: 'run-a', taskId: 'task-a', activity: { at: 't', message: 'AUTH_TOKEN=' + fakeSecret },
        pendingRequests: cases, result: 'secret = "' + fakeSecret + '"', nativeTeamTasks: [{ id: 'x', title: 'secret=' + fakeTeam, owner: 'member' }] },
      { id: 'run-b', taskId: 'task-b', pendingRequests: [cases[0]] },
    ],
    pendingRequests: [{ ...cases[0], runId: 'run-a', taskId: 'task-a' }],
    events: [event(1, { message: 'APi_KEY: "' + fakeNested + '"', data: { api_key: fakeNested, outputTokens: 45 } })],
  })
  const summary = buildSnapshotSummary(snapshot)
  assert.equal(summary.pendingRequests.length, 73)
  assert.equal(summary.pendingRequests[0].runId, 'run-a')
  assert.equal(summary.pendingRequests.at(-1)?.runId, 'run-b')
  for (const row of summary.pendingRequests) assert.deepEqual(row.options, [longOption, '拒绝'])
  const visible = JSON.stringify(summary)
  for (const secret of [fakeBearer, fakeToken, fakeCli, fakeNested, fakeSecret, fakeTeam, 'example-bearer']) {
    assert.ok(!visible.includes(secret), 'credential unexpectedly present')
  }
  assert.ok(visible.includes('[已隐藏]'))
  assert.deepEqual(summary.recentEvents[0].data, { outputTokens: 45 })
  assert.deepEqual(summary.supervisor, { threadId: 's1' })
  assert.deepEqual(summary.watchdog, { active: true })
  assert.equal(summary.tasks[0].parentId, 'parent')
  assert.equal(summary.tasks[0].latestRunId, 'run-a')
  assert.deepEqual(summary.tasks[0].workflow, [{
    id: 'qa', moduleId: 'quality', status: 'running', childTaskId: 'child',
    hasFullDetail: false, snapshot: { revision: 'ref-a' },
  }])
  const emojiPreview = buildSnapshotSummary(full({ tasks: [{ id: 't', prompt: 'aa😃z' }] }), { previewLimit: 3 })
  assert.equal(emojiPreview.tasks[0].promptPreview, 'aa')
  assert.equal(snapshot.runs[0].pendingRequests, cases)
})

test('details return only the requested task/Runs and safe full text; pages are exclusive and filterable', () => {
  const long = '结果正文。'.repeat(160)
  const tail = '有效尾句'
  const secret = '\x74est-only-secret-message'
  const events = [
    event(13, { taskId: null }),
    event(11, { runId: 'run-b', taskId: 'task-b' }),
    event(12, { message: 'authorization: Bearer ' + secret, data: { secret, details: long + tail } }),
    event(9, { runId: 'older-run' }),
    event(10),
  ]
  const snapshot = full({
    tasks: [{ id: 'task-a', prompt: long + ' secret=' + secret + ' ' + tail, acceptance: long + tail },
      { id: 'task-b', prompt: 'other task' }],
    runs: [{ id: 'run-a', taskId: 'task-a', result: long + tail }, { id: 'older-run', taskId: 'task-a' },
      { id: 'run-b', taskId: 'task-b', result: 'other run' }],
    events,
  })
  const detail = selectTaskDetail(snapshot, 'task-a', { limit: 2 })
  assert.ok(detail)
  assert.equal(detail.task.prompt, long + ' secret=[已隐藏] ' + tail)
  assert.equal(detail.task.acceptance, long + tail)
  assert.equal(detail.runs[0].result, long + tail)
  assert.deepEqual(detail.runs.map(row => row.id), ['run-a', 'older-run'])
  assert.deepEqual(detail.events.items.map(row => row.seq), [12, 13])
  assert.equal(detail.events.hasMore, true)
  assert.equal(detail.events.totalCount, null)
  assert.equal(detail.events.visibleTotalCount, null)
  assert.equal(detail.events.nextBeforeSeq, 12)
  assert.equal(detail.events.nextAfterSeq, 13)
  assert.ok(!JSON.stringify(detail).includes(secret))
  assert.equal(selectTaskDetail(snapshot, 'missing'), null)
  assert.deepEqual(selectTaskDetail(snapshot, 'task-a', { beforeSeq: detail.events.nextBeforeSeq })?.events.items.map(row => row.seq), [9, 10])
  const forward = selectEventPage(events, { afterSeq: 9, taskId: 'task-a', runId: 'run-a', limit: 1 })
  assert.deepEqual(forward.items.map(row => row.seq), [10])
  assert.equal(forward.hasMore, true)
  const last = selectEventPage(events, { afterSeq: forward.nextAfterSeq, beforeSeq: 13, runId: 'run-a' })
  assert.deepEqual(last.items.map(row => row.seq), [12])
  assert.equal(last.hasMore, false)
  assert.deepEqual(last.items[0].data, { details: long + tail })
  assert.deepEqual(selectEventPage(events, { afterSeq: 13 }), {
    items: [], nextBeforeSeq: null, nextAfterSeq: null, hasMore: false,
    totalCount: null, visibleTotalCount: null,
  })
})

test('task detail fits empty, short and summarized pages up to the exact UTF-8 response cap', () => {
  const cap = 1024 * 1024 - 256
  const short = { seq: 52, taskId: 'task-a', type: 'activity', message: '进度😀"\n' }
  const oversized = { ...short, message: '界'.repeat(350_000), data: { requestId: 'question/0' } }
  for (const events of [[], [short], [{ ...short, seq: 51 }, short], [oversized]]) {
    const snapshot = full({ tasks: [{ id: 'task-a', prompt: '' }], events })
    const original = selectTaskDetail(snapshot, 'task-a', { limit: 1 })!
    const extra = cap - bytes(original)
    const prompt = '界'.repeat(Math.floor(extra / 3)) + 'x'.repeat(extra % 3)
    const detail = selectTaskDetail({ ...snapshot, tasks: [{ id: 'task-a', prompt }] }, 'task-a', { limit: 1 })!
    assert.equal(bytes(detail), cap)
    assert.deepEqual(detail, { ...original, task: { ...original.task, prompt } })
  }
})

test('ordinary event summary fits a 37-byte item budget without an omitted identity marker', () => {
  const seq = 52
  const summary = { seq, data: {}, truncated: true }
  const page = {
    items: [summary], hasMore: false, nextBeforeSeq: seq, nextAfterSeq: seq,
    totalCount: null, visibleTotalCount: null,
  }
  const event = {
    seq, taskId: 'task-a', runId: 'run-a', type: 'activity', message: '活动😀'.repeat(50),
  }
  const budget = bytes({ ...page, items: [] }) + 37
  assert.equal(bytes(summary), 37)
  assert.deepEqual(selectEventPage([event], { afterSeq: seq - 1 }, budget), page)
})

test('redacts full request header values in previews and details, preserving neighboring text', () => {
  const headers = [
    ['Authorization', 'token sample-auth-one sample-auth-two'],
    ['aUtHoRiZaTiOn', '\x42earer sample-bearer'],
    ['Proxy-Authorization', 'Basic sample-proxy-secret'],
    ['Cookie', 'theme=sample-cookie-one; session=sample-cookie-two'],
    ['Set-Cookie', 'sid=sample-set-cookie; Path=/test-path; HttpOnly; Secure'],
    ['X-Api-Key', 'sample-key-one sample-key-two'],
  ]
  for (const [header, value] of headers) {
    const ordinary = 'Content-Type: text/plain'
    const prefix = 'r'.repeat(216) + ' '
    const prompt = prefix + header + ':\t' + value + '\r\n' + ordinary
    const snapshot = full({ tasks: [{ id: 'task-a', prompt }] })
    const preview = buildSnapshotSummary(snapshot).tasks[0].promptPreview
    assert.equal(preview, (prefix + header + ':\t[已隐藏]\r\n' + ordinary).slice(0, 240), header)
    assert.equal(selectTaskDetail(snapshot, 'task-a')?.task.prompt,
      prefix + header + ':\t[已隐藏]\r\n' + ordinary, header)
    assert.equal(snapshot.tasks[0].prompt, prompt)
  }
  const ordinary = 'We discussed authorization and used a cookie.\nContent-Type: text/plain\nNo credentials shown.'
  const snapshot = full({ tasks: [{ id: 'task-a', prompt: ordinary }] })
  assert.equal(buildSnapshotSummary(snapshot).tasks[0].promptPreview, ordinary)
  assert.equal(selectTaskDetail(snapshot, 'task-a')?.task.prompt, ordinary)
})

test('historical acceptance survives summary, delta, task detail and oversized event compaction', () => {
  const before = full({tasks:[{id:'task-a'}]})
  const receipt = event(1, { type:'task.accepted', message:'x'.repeat(5000), data:{historicalOnly:true,requestId:'r'.repeat(2000)} })
  const after = {...before, events:[receipt], lastAcceptance:{type:'task.accepted',taskId:'task-a',historicalOnly:true}}
  const initial = buildSnapshotSummary(before)
  const delta = buildSnapshotDelta(after,snapshotCursor(initial))
  assert.equal(delta.mode,'delta')
  const summary = applySnapshotDelta(initial,delta)
  assert.deepEqual(summary,buildSnapshotSummary(after))
  assert.deepEqual(summary.lastAcceptance,after.lastAcceptance)
  assert.equal((summary.recentEvents[0].data as any).historicalOnly,true)
  assert.equal((selectTaskDetail(after,'task-a').events.items[0].data as any).historicalOnly,true)
  const page = selectEventPage([receipt],{},512)
  assert.equal(page.items[0].identityOmitted,true)
  assert.equal(page.items[0].type,'task.accepted')
  assert.deepEqual(page.items[0].data,{historicalOnly:true})
  assert.ok(bytes(page)<=512)
})

test('渐进瘦身按顺序移除历史预览、重试和流程，保留活动与审批 Run', () => {
  const profile = {id:'shared',model:'test-model',permissionMode:'workspace-write'}
  const source = buildSnapshotSummary(full({
    profiles:[profile],events:[event(1)],
    tasks:[{id:'past',status:'done',prompt:'正文',workflow:[{moduleId:'review',result:'已审'}]},
      {id:'active',status:'review',prompt:'待审'}],
    runs:[{id:'last',taskId:'past',profile,result:'完成'}, {id:'retry',taskId:'past',status:'failed'},
      {id:'new',taskId:'active'}, {id:'live',taskId:'active',live:true},
      {id:'ask',taskId:'active',pendingRequests:[{requestId:'question'}]}],
  }))
  const [normal,quiet,short,latest,minimal] = [...snapshotWireViews(source)]
  assert.equal(normal,source)
  assert.equal(quiet.recentEvents.length,0)
  assert.equal(quiet.tasks[0].promptPreview,'正文')
  assert.equal(short.tasks[0].promptPreview,undefined)
  assert.equal(short.runs.length,5)
  assert.deepEqual(latest.runs.map(run=>run.id),['last','new','live','ask'])
  assert.equal(latest.runs[0].profile,undefined)
  assert.equal(latest.runs[0].profileId,'shared')
  assert.ok(latest.tasks[0].workflow)
  assert.equal(minimal.tasks[0].workflow,undefined)
  assert.equal(minimal.tasks[1].promptPreview,'待审')
  assert.deepEqual(minimal.pendingRequests,source.pendingRequests)
  assert.deepEqual(minimal.counts,source.counts)
})

test('长期项目 283/401、350/550 和千单历史共用同一个限长视图与桌面游标', async t => {
  const root = mkdtempSync(join(tmpdir(),'ao-wire-'))
  git(root,['init','-q','-b','main'])
  const core = new Core(root,new Registry())
  const store = core.store, db = store.db
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true,maxRetries:5}) })
  const cap = 1024 * 1024 - 256
  const at = '2026-12-01T12:34:56.000Z'
  const body = '工单正文'.repeat(180)
  const workflow = JSON.stringify(['design','code','review','git'].map(moduleId =>
    ({moduleId,status:'completed',updatedAt:at,profileId:'dsh',result:body})))
  const profile = JSON.stringify({id:'dsh',name:'历史配置',model:'historic-model',adapter:'dsh',
    permissionMode:'read-only',effort:'high',workdir:'fixture/'.repeat(60)})
  const task = db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,workflow)
    VALUES(?,?,?,?,'dsh','[]',?,?,?)`)
  const attempt = db.prepare('INSERT INTO attempts VALUES(?,?,NULL,?)')
  const run = db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt,result,workdir,cwd)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
  function addRun(id:string,i:number,status:string) {
    attempt.run('A-'+id,'T-'+i,at)
    run.run(id,'T-'+i,'A-'+id,status,profile,at,at,body,'path/'.repeat(100),'cwd/'.repeat(50))
  }
  const states = ['running','queued','waiting','blocked','review','changes_requested']
  function seed(start:number,end:number,retries:number) {
    db.exec('BEGIN')
    for (let i=start;i<end;i++) {
      task.run('T-'+i,'任务 '+i,body,body,states[i] ?? (i%2?'done':'cancelled'),at,workflow)
      if (i-start < retries-(end-start)) addRun('retry-'+i,i,'failed')
      if (i-start<retries) addRun('old-'+i,i,i===6?'waiting_user':'failed')
      addRun('R-'+i,i,i===0?'running':'succeeded')
    }
    db.exec('COMMIT')
  }
  const request = db.prepare('INSERT INTO requests VALUES(?,?,?)')
  const summary = async () => wire(await core.request('snapshot.summary',{}))
  async function verify(n:number,total:number) {
    const {input} = (core as any).snapshotProjection({})
    const raw = (core as any).snapshotWithPreviews(buildSnapshotSummary(input))
    const original = bytes({...raw,cursor:snapshotCursor(raw),earliestAvailableSeq:input.earliestAvailableSeq})
    const view = await summary()
    t.diagnostic(n+'/'+total+' bytes '+original+' -> '+bytes(view))
    assert.ok(original>1.25*1024*1024 && bytes(view)<=cap)
    assert.equal(view.tasks.length,n)
    assert.equal(view.counts.runs,total)
    assert.equal(view.pendingRequests[0].runId,'old-6')
    assert.ok(view.runs.some((r:any)=>r.id==='old-6'))
    const ids = new Set(view.runs.map((r:any)=>r.id))
    for (const row of view.tasks) {
      assert.equal(row.latestRunId,'R-'+row.id.slice(2))
      assert.ok(ids.has(row.latestRunId))
      if (Number(row.id.slice(2))<=6) {
        assert.ok(row.promptPreview)
        assert.ok(view.runs.find((r:any)=>r.id===row.latestRunId).resultPreview)
      } else assert.equal(row.promptPreview,undefined)
    }
    const historic = view.runs.find((r:any)=>r.id==='R-20')
    assert.equal(historic.profile.model,'historic-model')
    assert.equal(historic.profile.permissionMode,'read-only')
    assert.equal(historic.resultPreview,undefined)
    return view
  }
  seed(0,283,118)
  request.run('old-6','q1',JSON.stringify({requestId:'q1',question:'确认？'}))
  await verify(283,401)
  seed(283,350,82)
  let view = await verify(350,550)
  const detail = await core.request('snapshot.taskDetail',{id:'T-20'})
  assert.equal(detail.task.prompt,body)
  assert.equal(detail.runs.length,2)
  async function poll(unchanged:boolean) {
    const delta = wire(await core.request('snapshot.delta',{cursor:view.cursor}))
    assert.equal(delta.mode,'delta')
    assert.equal(delta.unchanged,unchanged)
    assert.ok(bytes(delta)<=cap)
    view = applyDelta(view,delta).summary
    assert.deepEqual(view.cursor,(await summary()).cursor)
    return delta
  }
  await poll(true)
  await poll(true)
  task.run('T-new','新增任务',body,body,'queued',at,workflow)
  store.event('task.created','新增任务','T-new')
  const created = await poll(false)
  assert.deepEqual(created.changedTasks.map((row:any)=>row.id),['T-new'])
  assert.equal(created.newEvents.length,1)
  addRun('R-next',20,'running')
  db.prepare("UPDATE tasks SET status='running' WHERE id='T-20'").run()
  request.run('R-next','q2',JSON.stringify({requestId:'q2'}))
  const started = await poll(false)
  assert.deepEqual(started.changedRuns.map((r:any)=>r.id),['R-next'])
  assert.deepEqual(started.removedRunIds,['R-20'])
  assert.equal(view.pendingRequests.length,2)
  await poll(true)
  seed(350,1000,0)
  const rebuild = wire(await core.request('snapshot.delta',{}))
  assert.equal(rebuild.mode,'full_rebuild')
  assert.ok(bytes(rebuild)<=cap)
  view = applyDelta(view,rebuild).summary
  t.diagnostic('1001 tasks rebuild bytes '+bytes(rebuild))
  assert.equal(view.compactHistory,true)
  assert.equal(view.tasks.length,1001)
  assert.ok(view.milestones)
  await poll(true)
  request.run('R-next','huge',JSON.stringify({requestId:'huge',question:'x'.repeat(cap)}))
  await assert.rejects(async()=>summary(),/无法生成安全大小/)
  await assert.rejects(async()=>core.request('snapshot.delta',{cursor:view.cursor}),/无法生成安全大小/)
})

test('临界摘要保留 Level 0，重建按实际外壳裁剪且两种游标均可连续轮询', async t => {
  const root = mkdtempSync(join(tmpdir(),'ao-boundary-'))
  git(root,['init','-q','-b','main'])
  const core = new Core(root,new Registry())
  t.after(() => { core.store.db.close(); rmSync(root,{recursive:true,force:true,maxRetries:5}) })
  const cap = 1024 * 1024 - 256
  const summary = () => core.request('snapshot.summary',{})
  const delta = (cursor?:any) => core.request('snapshot.delta',{cursor})
  core.store.event('activity','保留此事件'.repeat(30))
  core.store.set('quota',{padding:''})
  const padding = cap-10-bytes(await summary())
  core.store.set('quota',{padding:'x'.repeat(padding)})
  const initial = await summary()
  assert.equal(bytes(initial),cap-10)
  assert.ok(initial.recentEvents.length)
  const rebuild = await delta()
  assert.equal(rebuild.mode,'full_rebuild')
  assert.ok(bytes(rebuild)<=cap)
  assert.deepEqual(rebuild.summary.recentEvents,[])
  t.diagnostic('boundary summary '+bytes(initial)+' bytes, rebuild '+bytes(rebuild)+' bytes')
  for (let cursor of [initial.cursor,rebuild.nextCursor]) {
    for (let i=0;i<2;i++) {
      const reply = await delta(cursor)
      assert.equal(reply.mode,'delta')
      assert.equal(reply.unchanged,true)
      assert.deepEqual(reply.nextCursor,cursor)
      cursor=reply.nextCursor
    }
  }
  // The shorter initial rebuild reason can fit even if event_window_bounded cannot.
  const overhead = bytes({...rebuild,summary:{...initial,cursor:undefined,earliestAvailableSeq:undefined},
    nextCursor:initial.cursor})-bytes(initial)
  core.store.set('quota',{padding:'x'.repeat(padding-overhead+10)})
  const exact = await delta()
  assert.equal(bytes(exact),cap)
  assert.ok(exact.summary.recentEvents.length)
  assert.equal((await delta(exact.nextCursor)).unchanged,true)
})

test('nested escaped JSON, escaped-space and unclosed escaped-quote credentials redact cleanly in summary and task detail', () => {
  const doubleNested = JSON.stringify({
    payload: JSON.stringify({
      password: 'FULL_CANARY',
      apiKey: 'KEY_CANARY',
      token: 'TOK_CANARY',
      secret: 'SEC_CANARY',
      Authorization: 'Bearer AUTH_CANARY',
      Cookie: 'a=1; b=COOKIE_CANARY',
      ok: true,
    }),
  })
  const tripleNested = JSON.stringify({
    outer: JSON.stringify({
      payload: JSON.stringify({
        password: 'TRIPLE_CANARY "INNER_CANARY"',
        token: 'TOK_CANARY',
      }),
    }),
  })
  const escapedSpace = 'password=alpha\\ TAIL_CANARY API_KEY=p1\\ p2\\ KEY_CANARY token=foo\\\\ TOK_CANARY,操作成功。'
  const unclosedEscaped = '\\"password\\":\\"alpha UNCLOSED_CANARY'
  const nestedSingle = JSON.stringify({
    payload: JSON.stringify({
      message: "password='alpha\\' TAIL_CANARY' 保留单引号后文",
      ok: true,
    }),
  })
  const legacyEscapedSpace = '\\"password\\":\\"[已隐藏]\\" TAIL_CANARY\\"'
  const snapshot = full({
    tasks: [{ id: 'task-a', title: 'T', status: 'running', prompt: doubleNested, acceptance: escapedSpace }],
    runs: [{ id: 'run-a', taskId: 'task-a', status: 'running', result: tripleNested }],
    events: [
      event(1, { message: doubleNested }),
      event(2, { message: tripleNested }),
      event(3, { message: escapedSpace }),
      event(4, { message: unclosedEscaped }),
      event(5, { message: nestedSingle }),
      event(6, { message: legacyEscapedSpace }),
    ],
  })
  const summary = buildSnapshotSummary(snapshot)
  const detail = selectTaskDetail(snapshot, 'task-a')
  const page = selectEventPage(snapshot.events!, { taskId: 'task-a' })
  const canaryRe = /FULL_CANARY|KEY_CANARY|TOK_CANARY|SEC_CANARY|AUTH_CANARY|COOKIE_CANARY|TRIPLE_CANARY|INNER_CANARY|TAIL_CANARY|UNCLOSED_CANARY/
  for (const out of [summary, detail, page]) {
    assert.doesNotMatch(JSON.stringify(out), canaryRe)
  }
  assert.ok(detail?.events.items.find(e => e.seq === 1)?.message?.includes('\\"ok\\":true'))
  assert.ok(detail?.events.items.find(e => e.seq === 3)?.message?.endsWith(',操作成功。'))
  assert.ok(detail?.events.items.find(e => e.seq === 5)?.message?.includes('保留单引号后文'))
})
