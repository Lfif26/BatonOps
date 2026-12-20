import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { git, review } from '../src/git.ts'
import { migrateTaskFields } from '../src/task-management.ts'
import { finishRoleReview, registerRoleReview } from '../src/assurance.ts'
import { runtimePolicy, saveRuntimePolicy } from '../src/runtime-policy.ts'
import {
  RepairLimitReachedError,
  defaultMaxRepairRounds,
  recordRepairOverride,
  repairLimitFor,
  repairLimitState,
  repairReviewGate
} from '../src/repair-limits.ts'

const roots: string[] = []
const stores: Store[] = []
const targetHead = 'd'.repeat(40)

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-repair-limits-'))
  roots.push(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Repair Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'repair limits fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  const base = git(root, ['rev-parse', 'HEAD'])
  const store = new Store(root)
  stores.push(store)
  migrateTaskFields(store)
  writeFileSync(path.join(root, 'feature.txt'), 'version 0\n')
  return {root, store, base}
}

function task(store: Store, id: string, status: string, extra: Record<string, any> = {}) {
  const at = new Date().toISOString()
  store.db.prepare(`INSERT INTO tasks
    (id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId,parentId,workflow)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    extra.title ?? '来源工单',
    extra.prompt ?? '完成来源工作',
    extra.acceptance ?? '测试、风险和 Git 目标均可复核',
    extra.profileId ?? 'reviewer',
    JSON.stringify(extra.dependencies ?? []),
    status,
    0,
    at,
    extra.kind ?? 'worker',
    extra.sourceTaskId ?? null,
    extra.parentId ?? null,
    JSON.stringify(extra.workflow ?? [])
  )
  return store.task(id)
}

function run(store: Store, taskId: string, id: string, status = 'succeeded', extra: Record<string, any> = {}) {
  const at = new Date().toISOString()
  const attempt = 'A-' + id
  store.db.prepare('INSERT OR IGNORE INTO attempts VALUES(?,?,?,?)').run(attempt, taskId, null, at)
  store.db.prepare(`INSERT INTO runs
    (id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,commitHash,startedAt,updatedAt,resumedFrom)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    taskId,
    attempt,
    status,
    JSON.stringify({id: extra.profileId ?? 'reviewer', name: 'Fixture', adapter: 'dsh'}),
    extra.sessionId === undefined ? 'session-' + id : extra.sessionId,
    extra.cwd ?? store.root,
    extra.branch ?? 'main',
    extra.base ?? 'c'.repeat(40),
    'main',
    extra.result ?? '',
    null,
    null,
    at,
    at,
    null
  )
  return store.run(id)
}

function verdict(decision: string, evidence: string[], revision: string) {
  return '检查过程可复核。\nAO_VERDICT ' + JSON.stringify({decision, revision, evidence})
}

let reviewId = 0
function addReview(store: Store, parent: any, revision: string, decision: string,
  options: {parentRunId?: string; childTaskId?: string; roleId?: 'review' | 'git'} = {}) {
  const roleId = options.roleId ?? 'review'
  const childTaskId = options.childTaskId ?? 'T-' + roleId + '-' + (++reviewId)
  if (!store.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(childTaskId)) {
    task(store, childTaskId, 'queued', {kind: roleId, sourceTaskId: parent.id, parentId: parent.id})
  }
  const childRunId = 'R-' + roleId + '-' + (++reviewId)
  const text = verdict(decision, ['测试证据 ' + decision], revision)
  run(store, childTaskId, childRunId, 'succeeded', {result: text})
  registerRoleReview(store, {
    taskId: parent.id,
    runId: options.parentRunId ?? store.latest(parent.id).id,
    childTaskId,
    childRunId,
    roleId,
    profileId: 'reviewer',
    revision,
    base: parent.base ?? 'c'.repeat(40),
    targetHead
  })
  return finishRoleReview(store, {childTaskId, childRunId, text})
}

function nextRevision(store: Store, parentRun: any, label: string) {
  writeFileSync(path.join(store.root, 'feature.txt'), label + '\n')
  return review(store.root, parentRun).revision
}

function sourceFixture() {
  const {root, store, base} = project()
  const parent = task(store, 'T-source', 'review')
  const parentRun = run(store, parent.id, 'R-source', 'succeeded', {cwd: root, branch: 'main', base})
  return {root, store, base, parent, parentRun, revision0: review(root, parentRun).revision}
}

test.after(() => {
  for (const store of stores) { try { store.db.close() } catch {} }
  for (const root of roots) rmSync(root, {recursive: true, force: true})
})

test('运行策略默认三次，旧库兼容，项目可在 1 至 50 次之间调整', () => {
  const {store} = project()
  assert.equal(repairLimitFor(store), defaultMaxRepairRounds)
  const saved = saveRuntimePolicy(store, {maxRepairRounds: 5}, [])
  assert.equal(saved.maxRepairRounds, 5)
  assert.equal(runtimePolicy(store).maxRepairRounds, 5)
  assert.equal(repairLimitFor(store), 5)

  for (const invalid of [0, 51, 2.5, '3']) {
    assert.throws(() => saveRuntimePolicy(store, {maxRepairRounds: invalid}, []), /maxRepairRounds/)
  }

  store.set('runtimePolicy', {revision: 9, autoDispatch: true, maxRepairRounds: 3})
  assert.equal(repairLimitFor(store), 3)
  store.set('runtimePolicy', {revision: 10, autoDispatch: true})
  assert.equal(repairLimitFor(store), 3)
  store.set('runtimePolicy', {revision: 11, autoDispatch: true, maxRepairRounds: 999})
  assert.equal(repairLimitFor(store), 3)
})

test('同一父运行的连续退回按真实复核计数，成功复核清零，其他运行和 Git 退回不计入', () => {
  const {store, parent, parentRun, revision0} = sourceFixture()
  const revision1 = nextRevision(store, parentRun, 'version 1')
  const revision2 = nextRevision(store, parentRun, 'version 2')
  const revision3 = nextRevision(store, parentRun, 'version 3')

  const first = addReview(store, parent, revision0, 'changes')
  addReview(store, parent, revision1, 'changes')
  addReview(store, parent, revision2, 'changes')
  let state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision2})
  assert.equal(state.count, 3)
  assert.equal(state.blocked, true)
  assert.equal(state.returns.length, 3)
  assert.equal(state.returns[0].reviewId, first.id)

  const originalCount = state.count
  finishRoleReview(store, {
    childTaskId: first.childTaskId,
    childRunId: String(first.childRunId),
    text: verdict('changes', ['测试证据 changes'], revision0)
  })
  state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision2})
  assert.equal(state.count, originalCount)

  addReview(store, parent, revision2, 'blocked')
  state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision2})
  assert.equal(state.count, 3)

  addReview(store, parent, revision3, 'pass')
  state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision3})
  assert.equal(state.count, 0)
  assert.equal(state.passed, true)
  assert.ok(state.lastPass)

  addReview(store, parent, revision3, 'changes', {roleId: 'git'})
  state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision3})
  assert.equal(state.count, 0)

  const otherRun = run(store, parent.id, 'R-other', 'succeeded', {cwd: store.root, branch: 'main', base: parentRun.base})
  const otherRevision = nextRevision(store, otherRun, 'other version')
  addReview(store, parent, otherRevision, 'changes', {parentRunId: otherRun.id})
  state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision3})
  assert.equal(state.count, 0)
  const otherState = repairLimitState(store, parent.id, {runId: otherRun.id, revision: otherRevision})
  assert.equal(otherState.count, 1)
})

test('返工草稿只展示未派发，不增加连续退回次数或模型调用', () => {
  const {store, parent, parentRun, revision0} = sourceFixture()
  const review = addReview(store, parent, revision0, 'changes')
  const repair = task(store, 'T-repair-draft', 'queued', {
    title: '返工 · 来源工单', sourceTaskId: parent.id, parentId: parent.id
  })
  store.set('assurance.repairs.' + parent.id, [{
    id: repair.id, runId: parentRun.id, revision: revision0, origin: review.childTaskId, evidence: '缺少边界测试'
  }])
  let state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision0})
  assert.equal(state.count, 1)
  assert.equal(state.repairs.length, 1)
  assert.equal(state.repairs[0].dispatched, false)
  assert.equal(state.dispatchedRepairs, 0)

  run(store, repair.id, 'R-repair-draft', 'succeeded', {cwd: store.root, base: parentRun.base})
  state = repairLimitState(store, parent.id, {runId: parentRun.id, revision: revision0})
  assert.equal(state.count, 1)
  assert.equal(state.repairs[0].dispatched, true)
  assert.equal(state.dispatchedRepairs, 1)
})

test('未达上限直接放行，达到后幂等阻断，同版已排队或已通过不重复拦截', () => {
  const {store, parent, parentRun, revision0} = sourceFixture()
  const revision1 = nextRevision(store, parentRun, 'version 1')
  const revision2 = nextRevision(store, parentRun, 'version 2')
  addReview(store, parent, revision0, 'changes')
  addReview(store, parent, revision1, 'changes')
  assert.equal(repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-under-limit', mode: 'quality'
  }).reason, 'under-limit')

  addReview(store, parent, revision2, 'changes')
  assert.throws(() => repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-blocked', mode: 'quality'
  }), (error: any) => error instanceof RepairLimitReachedError && error.code === 'REPAIR_LIMIT')
  assert.throws(() => repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-blocked', mode: 'quality'
  }), /连续退回 3 次/)
  const blockedEvents = store.events().filter((event: any) => event.type === 'repair.limit.blocked')
  assert.equal(blockedEvents.length, 1)

  const queuedRevision = nextRevision(store, parentRun, 'version 3')
  const queuedChild = task(store, 'T-review-queued', 'queued', {
    kind: 'review', sourceTaskId: parent.id, parentId: parent.id
  })
  registerRoleReview(store, {
    taskId: parent.id, runId: parentRun.id, childTaskId: queuedChild.id, roleId: 'review',
    profileId: 'reviewer', revision: queuedRevision, base: parentRun.base, targetHead
  })
  assert.equal(repairLimitState(store, parent.id, {runId: parentRun.id, revision: queuedRevision}).queued, true)
  assert.equal(repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-queued', mode: 'quality'
  }).reason, 'already-queued')

  const passedRevision = nextRevision(store, parentRun, 'version 4')
  addReview(store, parent, passedRevision, 'pass')
  assert.equal(repairLimitState(store, parent.id, {runId: parentRun.id, revision: passedRevision}).passed, true)
  assert.equal(repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-passed', mode: 'integrate'
  }).reason, 'already-passed')
})

test('达到上限后单次放行绑定实际交付版本，事务回滚不消费，成功事务同时记录授权和使用', () => {
  const {store, parent, parentRun, revision0} = sourceFixture()
  const revision1 = nextRevision(store, parentRun, 'version 1')
  const revision2 = nextRevision(store, parentRun, 'version 2')
  addReview(store, parent, revision0, 'changes')
  addReview(store, parent, revision1, 'changes')
  addReview(store, parent, revision2, 'changes')
  const overrides = () => store.events().filter((event: any) => event.type === 'repair.limit.override').length
  const used = () => store.events().filter((event: any) => event.type === 'repair.limit.overrideUsed').length
  const baseInput = {taskId: parent.id, requestId: 'request-5', mode: 'quality' as const}

  assert.throws(() => repairReviewGate(store, baseInput), RepairLimitReachedError)
  assert.throws(() => repairReviewGate(store, {
    ...baseInput, override: {acknowledged: true, revision: revision1, note: '错版'}
  }), /交付版本已变化/)
  assert.equal(overrides(), 0)

  const decision = repairReviewGate(store, {
    ...baseInput, override: {acknowledged: true, revision: revision2, note: '确需再看一次'}
  })
  assert.equal(decision.reason, 'override')
  assert.equal(decision.overrideNote, '确需再看一次')
  assert.equal(overrides(), 0)

  assert.throws(() => store.transaction(() => {
    recordRepairOverride(store, decision, '确需再看一次')
    throw Error('rollback')
  }), /rollback/)
  assert.equal(overrides(), 0)
  assert.equal(store.get('repair.overrideUsed.request-5'), null)

  const beforeRuns = Number((store.db.prepare('SELECT COUNT(*) AS value FROM runs').get() as any).value)
  store.transaction(() => {
    store.set('assurance.request.request-5', {id: parent.id, mode: 'quality'})
    recordRepairOverride(store, decision, '确需再看一次')
  })
  assert.equal(overrides(), 1)
  assert.equal(used(), 1)
  assert.equal(Number((store.db.prepare('SELECT COUNT(*) AS value FROM runs').get() as any).value), beforeRuns)
  store.transaction(() => recordRepairOverride(store, decision, '重复登记'))
  assert.equal(overrides(), 1)
  assert.equal(repairReviewGate(store, baseInput).reason, 'replay')
  assert.throws(() => repairReviewGate(store, {...baseInput, requestId: 'request-6'}), RepairLimitReachedError)

  const changedRevision = nextRevision(store, parentRun, 'version 3')
  assert.notEqual(changedRevision, revision2)
  assert.throws(() => repairReviewGate(store, {
    ...baseInput, requestId: 'request-8',
    override: {acknowledged: true, revision: revision2, note: '旧版'}
  }), /交付版本已变化/)

  saveRuntimePolicy(store, {maxRepairRounds: 4}, [])
  const relaxed = repairLimitState(store, parent.id, {runId: parentRun.id, revision: changedRevision})
  assert.equal(relaxed.blocked, false)
  assert.equal(repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-7', mode: 'quality'
  }).reason, 'under-limit')
})

test('单次放行拒绝过期的工单版本，不改写任务状态', () => {
  const {store, parent, parentRun, revision0} = sourceFixture()
  const revision1 = nextRevision(store, parentRun, 'version 1')
  const revision2 = nextRevision(store, parentRun, 'version 2')
  addReview(store, parent, revision0, 'changes')
  addReview(store, parent, revision1, 'changes')
  addReview(store, parent, revision2, 'changes')
  const before = store.task(parent.id)
  assert.throws(() => repairReviewGate(store, {
    taskId: parent.id, requestId: 'request-stale', mode: 'quality',
    expectedRevision: before.revision - 1,
    override: {acknowledged: true, revision: revision2, note: '过期'}
  }), /工单已变化/)
  assert.deepEqual(store.task(parent.id), before)
  assert.equal(store.events().filter((event: any) => event.type === 'repair.limit.override').length, 0)
})
