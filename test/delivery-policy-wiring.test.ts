import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Adapter } from '../src/contracts.ts'
import { Core } from '../src/core.ts'
import { acceptancePlan } from '../src/acceptance-plan.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { resolveEffectiveDeliveryPolicy, type PolicySnapshot } from '../src/delivery-policy.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'
import { Store } from '../src/store.ts'

function fixture(t: TestContext, run?: Adapter['run'], repository?: string) {
  const root = repository ?? mkdtempSync(path.join(tmpdir(), 'ao-policy-wiring-'))
  if (!repository) git(root, ['init', '-b', 'main'])
  const registry = new Registry()
  registry.modules.set('codex', {
    id: 'codex', title: 'Policy fixture',
    probe: async () => ({available: true}),
    run: run ?? (async () => ({text: 'unused'})),
    readCompletedNativeTurn: async () => ({text: 'native result', turnId: 'turn-1'})
  })
  const core = new Core(root, registry)
  const observed = new Map<string, {committed: boolean; run: any}>()
  const executions = new Map<string, Promise<void>>()
  // 在预约事务提交后采样。需要角色退回的用例继续执行真实流程，并等待其收尾。
  const execution = core as any
  const execute = execution.execute.bind(core)
  execution.execute = async (task: any, worker: any, ...args: any[]) => {
    observed.set(worker.runId, {committed: !core.store.db.isTransaction, run: core.store.run(worker.runId)})
    if (run) {
      const completion = execute(task, worker, ...args)
      executions.set(worker.runId, completion)
      return completion
    }
    execution.live.delete(worker.runId)
  }
  t.after(async () => {
    // A fast delivery can enqueue an independent review while it finishes.
    // Iterate the live map so that children also drain before closing SQLite.
    for (const completion of executions.values()) await completion
    if (core.store.db.isOpen) core.store.db.close()
  })
  return {core, root, store: core.store, observed, executions}
}

function create(core: Core, params = {}) {
  return core.request('task.create', {
    title: '策略接线', prompt: '执行工单', acceptance: '验证策略快照', profileId: 'codex', ...params
  })
}

async function dispatch(core: Core, taskId: string) {
  await core.request('task.dispatch', {id: taskId})
  return core.store.latest(taskId)
}

function legacyRun(store: Store, taskId: string) {
  const runId = 'R-' + taskId, attemptId = 'A-' + taskId, at = '2026-10-01T00:00:00.000Z'
  store.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES (?,?,?)').run(attemptId, taskId, at)
  store.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES (?,?,?,?,?,?,?)')
    .run(runId, taskId, attemptId, 'failed', JSON.stringify({id: 'codex'}), at, at)
  return runId
}

test('项目默认 standard，保存按修订 CAS，非法输入保持原值', async t => {
  const {core, store, root} = fixture(t)
  assert.equal(core.snapshot().project.policy.deliveryMode, 'standard')
  const saved = await core.request('policy.save', {deliveryMode: 'strict', expectedRevision: 0})
  assert.equal(saved.revision, 1)
  await assert.rejects(core.request('policy.save', {deliveryMode: 'fast', expectedRevision: 0}), /已被修改/)
  for (const deliveryMode of ['FAST', '', null, false]) {
    await assert.rejects(core.request('policy.save', {deliveryMode, expectedRevision: 1}), /deliveryMode/)
  }
  const {autoQualityReview, autoMerge, strictSupervisorBinding, ...persisted} = saved
  assert.equal(autoMerge,true)
  assert.equal(Object.hasOwn(store.get('runtimePolicy'),'autoMerge'),false)
  assert.equal(strictSupervisorBinding,false)
  assert.equal(Object.hasOwn(store.get('runtimePolicy'),'strictSupervisorBinding'),false)
  assert.equal(autoQualityReview, true)
  assert.deepEqual(store.get('runtimePolicy'), persisted)
  store.db.close()
  const reopened = new Core(root)
  t.after(() => reopened.store.db.close())
  assert.deepEqual(reopened.snapshot().project.policy, saved)
})

test('工单创建、编辑和更新支持覆盖、清除、修订冲突及事务回滚', async t => {
  const {core, store} = fixture(t)
  const inherited = await create(core)
  assert.equal(inherited.deliveryMode, null)
  const task = await create(core, {deliveryMode: 'fast'})
  assert.equal(task.deliveryMode, 'fast')
  assert.equal((await create(core, {deliveryMode: null})).deliveryMode, null)
  const params = {id: task.id, expectedRevision: task.revision}
  const edited = await core.request('task.edit', {...params, deliveryMode: 'strict'})
  assert.equal(edited.deliveryMode, 'strict')
  assert.equal(edited.revision, task.revision + 1)
  await assert.rejects(core.request('task.edit', {...params, deliveryMode: null}), /版本已变化/)
  await assert.rejects(core.request('task.update', {...params, deliveryMode: null}), /版本已变化/)

  const current = {...params, expectedRevision: edited.revision}
  await assert.rejects(create(core, {deliveryMode: 'invalid'}), /deliveryMode/)
  await assert.rejects(core.request('task.edit', {...current, deliveryMode: true}), /deliveryMode/)
  await assert.rejects(core.request('task.update', {...current, title: '应撤销', deliveryMode: 'invalid'}), /deliveryMode/)
  assert.deepEqual(store.task(task.id), edited)
  const cleared = await core.request('task.edit', {...current, deliveryMode: null})
  assert.equal(cleared.deliveryMode, null)
  const overridden = await core.request('task.update', {id: task.id, expectedRevision: cleared.revision, deliveryMode: 'fast'})
  assert.equal(overridden.deliveryPolicyPreview.mode, 'standard')
  assert.equal(overridden.deliveryPolicyPreview.source, 'escalated')
  await core.request('policy.save', {expectedRevision: 0, deliveryMode: 'strict'})
  const updated = await core.request('task.update', {id: task.id, expectedRevision: overridden.revision, deliveryMode: null})
  assert.equal(updated.revision, overridden.revision + 1)
  const details = await core.request('task.details', {id: task.id})
  assert.equal(details.deliveryMode, null)
  assert.deepEqual(details.deliveryPolicyPreview, resolveEffectiveDeliveryPolicy({projectDefault: 'strict', projectPolicyRevision: 1}))
})

test('预约事务写 Run 和事件，配置编辑及 SQLite 重开保持冻结快照', async t => {
  const {core, store, root, observed} = fixture(t)
  await core.request('policy.save', {expectedRevision: 0, deliveryMode: 'standard'})
  const task = await create(core, {deliveryMode: 'strict'})
  const run = await dispatch(core, task.id)
  const expected = resolveEffectiveDeliveryPolicy({projectDefault: 'standard', taskOverride: 'strict', projectPolicyRevision: 1})
  assert.deepEqual(observed.get(run.id), {committed: true, run})
  assert.deepEqual(run.deliveryPolicy, expected)
  const event = store.db.prepare("SELECT data FROM events WHERE runId=? AND type='run.starting'").get(run.id)
  const {deliveryMode, policySource, policyVersion, projectPolicyRevision} = JSON.parse(String(event?.data))
  assert.deepEqual({deliveryMode, policySource, policyVersion, projectPolicyRevision},
    {deliveryMode: expected.mode, policySource: expected.source, policyVersion: expected.policyVersion, projectPolicyRevision: 1})

  await core.request('policy.save', {expectedRevision: 1, deliveryMode: 'fast'})
  await core.request('task.update', {id: task.id, expectedRevision: store.task(task.id).revision, deliveryMode: null})
  assert.equal((await core.request('task.details', {id: task.id})).deliveryPolicyPreview.mode, 'fast')
  assert.deepEqual(store.run(run.id).deliveryPolicy, expected)
  store.db.close()
  const reopened = new Store(root)
  t.after(() => reopened.db.close())
  assert.deepEqual(reopened.run(run.id).deliveryPolicy, expected)
  assert.deepEqual(reopened.latest(task.id).deliveryPolicy, expected)
  assert.deepEqual(reopened.runs().find(row => row.id === run.id).deliveryPolicy, expected)
})

test('旧库安全加列，旧工单和旧 Run 的原记录及空快照在重复构造后保持', async t => {
  const {core, store, root} = fixture(t)
  const task = await create(core)
  const runId = legacyRun(store, task.id)
  store.set('runtimePolicy', {revision: 5})
  store.db.exec('ALTER TABLE tasks DROP COLUMN deliveryMode; ALTER TABLE runs DROP COLUMN deliveryPolicy')
  const oldTask = store.task(task.id)
  const oldRun = store.db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
  store.db.close()
  const migrated = new Core(root)
  t.after(() => { if (migrated.store.db.isOpen) migrated.store.db.close() })
  assert.equal(migrated.snapshot().project.policy.deliveryMode, 'standard')
  assert.deepEqual(migrated.store.task(task.id), {...oldTask, deliveryMode: null})
  const migratedRun = migrated.store.db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
  assert.deepEqual({...migratedRun}, {...oldRun, deliveryPolicy: null})
  await migrated.request('policy.save', {expectedRevision: 5, deliveryMode: 'fast'})
  migrated.store.db.close()

  const reopened = new Store(root)
  t.after(() => reopened.db.close())
  assert.deepEqual(reopened.task(task.id), {...oldTask, deliveryMode: null})
  assert.equal(reopened.run(runId).deliveryPolicy, null)
  assert.equal(reopened.latest(task.id).deliveryPolicy, null)
  assert.equal(reopened.runs().find(row => row.id === runId).deliveryPolicy, null)
})

test('角色步骤、关联返工、既有验收和历史退回在 fast 下保留原交付要求', async t => {
  const {core, store} = fixture(t)
  await core.request('policy.save', {deliveryMode: 'fast'})
  const ordinary = await create(core)
  assert.equal((await dispatch(core, ordinary.id)).deliveryPolicy.mode, 'fast')
  for (const [label, seed] of [
    ['review 步骤', (id: string) => store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run('["review"]', id)],
    ['git 步骤', (id: string) => store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run('["git"]', id)],
    ['关联返工', (id: string) => store.db.prepare('UPDATE tasks SET sourceTaskId=? WHERE id=?').run(ordinary.id, id)],
    ['验收计划', (id: string) => store.set('assurance.plan.' + id, {runId: legacyRun(store, id)})],
    ['返工配置', (id: string) => store.set('assurance.repairs.' + id, [{runId: legacyRun(store, id)}])],
    ['历史角色审查', (id: string) => store.event('role.review.bound', '旧审查', id, legacyRun(store, id))],
    ['历史返工', (id: string) => store.event('assurance.repair', '旧返工', id, legacyRun(store, id))]
  ] as const) {
    const task = await create(core, {title: label})
    seed(task.id)
    const policy = (await dispatch(core, task.id)).deliveryPolicy
    assert.equal(policy.mode, 'standard', label)
    assert.equal(policy.source, 'locked_existing_flow', label)
    assert.equal(policy.steps.llmCodeReview, 'required', label)
  }
  const first = store.latest(ordinary.id)
  store.markTask(ordinary.id, 'failed')
  await core.request('task.changes', {id: ordinary.id, message: '补做验证'})
  const reworked = store.latest(ordinary.id)
  assert.notEqual(reworked.id, first.id)
  assert.equal(reworked.deliveryPolicy.mode, 'standard')
  assert.equal(reworked.deliveryPolicy.source, 'locked_existing_flow')
  assert.equal(store.run(first.id).deliveryPolicy.mode, 'fast')
})

test('角色退回后普通派发继承来源 Run 的严格策略，分组子单使用当前项目策略', async t => {
  const {core, store, root, executions} = fixture(t, async ctx => {
    if (ctx.profile.role?.id === 'review') {
      const template = ctx.prompt.split(/\r?\n/).map(line => line.trim()).findLast(line => line.startsWith('AO_VERDICT '))
      assert.ok(template)
      const {revision} = JSON.parse(template.slice('AO_VERDICT '.length))
      return {
        text: 'AO_VERDICT ' + JSON.stringify({decision: 'changes', revision, evidence: ['补做边界验证']}),
        sessionId: 'policy-review-session'
      }
    }
    writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'policy fixture\n')
    return {text: '执行完成'}
  })
  git(root, ['config', 'user.name', 'AO Policy Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'baseline'])
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'codex'})

  const strict = await core.request('policy.save', {expectedRevision: 0, deliveryMode: 'strict', autoQualityReview: false})
  const parent = await create(core)
  const parentRun = await dispatch(core, parent.id)
  await executions.get(parentRun.id)
  assert.equal(store.task(parent.id).status, 'review')
  assert.equal(parentRun.deliveryPolicy.mode, 'strict')
  assert.equal(parentRun.deliveryPolicy.projectPolicyRevision, strict.revision)

  const inspected = await core.request('task.review', {id: parent.id})
  await core.request('assurance.request', {
    id: parent.id, expectedRevision: inspected.taskRevision, mode: 'quality', requestId: 'strict-policy-repair'
  })
  const review = store.tasks().find(task => task.parentId === parent.id && task.kind === 'review')
  assert.ok(review)
  await executions.get(store.latest(review.id).id)
  const state = await core.request('assurance.state', {id: parent.id})
  assert.equal(state.latest.review.decision, 'changes')
  assert.equal(state.repairs.length, 1)
  const repairId = state.repairs[0].id
  assert.deepEqual(store.get('workflow.source.' + repairId), {
    taskId: parent.id, runId: parentRun.id, revision: inspected.revision
  })
  assert.equal(store.task(repairId).requested, 0)
  assert.throws(() => store.latest(repairId), /还没有执行记录/)

  const fast = await core.request('policy.save', {expectedRevision: strict.revision, deliveryMode: 'fast'})
  const repair = await dispatch(core, repairId)
  const expected: PolicySnapshot = {
    ...parentRun.deliveryPolicy, mode: 'strict', projectPolicyRevision: strict.revision,
    source: 'locked_existing_flow', escalationReasons: ['existing_flow_locked']
  }
  assert.deepEqual(repair.deliveryPolicy, expected)
  const event = store.db.prepare("SELECT data FROM events WHERE runId=? AND type='run.starting'").get(repair.id)
  const {deliveryMode, policySource, policyVersion, projectPolicyRevision} = JSON.parse(String(event?.data))
  assert.deepEqual({deliveryMode, policySource, policyVersion, projectPolicyRevision}, {
    deliveryMode: repair.deliveryPolicy.mode, policySource: repair.deliveryPolicy.source,
    policyVersion: repair.deliveryPolicy.policyVersion, projectPolicyRevision: repair.deliveryPolicy.projectPolicyRevision
  })
  await executions.get(repair.id)

  const grouped = await create(core)
  store.db.prepare('UPDATE tasks SET parentId=? WHERE id=?').run(parent.id, grouped.id)
  assert.deepEqual((await dispatch(core, grouped.id)).deliveryPolicy,
    resolveEffectiveDeliveryPolicy({projectDefault: 'fast', projectPolicyRevision: fast.revision}))
})

test('仅有来源工单 ID 时回退到来源快照', async t => {
  const {core, store} = fixture(t)
  const strict = await core.request('policy.save', {deliveryMode: 'strict'})
  const source = await create(core)
  const frozen = (await dispatch(core, source.id)).deliveryPolicy

  await core.request('policy.save', {expectedRevision: strict.revision, deliveryMode: 'fast'})
  const derived = await create(core)
  store.db.prepare('UPDATE tasks SET sourceTaskId=? WHERE id=?').run(source.id, derived.id)
  assert.deepEqual((await dispatch(core, derived.id)).deliveryPolicy, {
    ...frozen, source: 'locked_existing_flow', escalationReasons: ['existing_flow_locked']
  })
})

for (const [laterMode, projectMode, expectedMode] of [
  ['standard', 'strict', 'strict'],
  ['strict', 'fast', 'standard']
] as const) {
  test(`绑定旧来源 Run，父单后续为 ${laterMode}@1，项目 ${projectMode}@2 冻结 ${expectedMode}@2`, async t => {
    const {core, store} = fixture(t)
    await core.request('policy.save', {expectedRevision: 0, deliveryMode: laterMode})
    const parent = await create(core)
    const oldRunId = legacyRun(store, parent.id)
    const workflowRepair = await create(core)
    const explicitRepair = await create(core)
    const linkSource = store.db.prepare('UPDATE tasks SET sourceTaskId=? WHERE id=?')
    linkSource.run(parent.id, workflowRepair.id)
    linkSource.run(parent.id, explicitRepair.id)
    store.set('workflow.source.' + workflowRepair.id, {taskId: parent.id, runId: oldRunId})

    const laterRun = await dispatch(core, parent.id)
    assert.notEqual(laterRun.id, oldRunId)
    assert.equal(laterRun.deliveryPolicy.mode, laterMode)
    assert.equal(laterRun.deliveryPolicy.projectPolicyRevision, 1)
    assert.equal(store.run(oldRunId).deliveryPolicy, null)
    await core.request('policy.save', {expectedRevision: 1, deliveryMode: projectMode})

    const expected: PolicySnapshot = {
      ...resolveEffectiveDeliveryPolicy({projectDefault: expectedMode, projectPolicyRevision: 2}),
      requestedMode: projectMode, source: 'locked_existing_flow', escalationReasons: ['existing_flow_policy_unverified']
    }
    const assertReservation = (runId: string) => {
      const {deliveryPolicy} = store.run(runId)
      assert.deepEqual(deliveryPolicy, expected)
      const event = store.db.prepare("SELECT data FROM events WHERE runId=? AND type='run.starting'").get(runId)
      assert.ok(event)
      const {deliveryMode, policySource, policyVersion, projectPolicyRevision} = JSON.parse(String(event.data))
      assert.deepEqual({deliveryMode, policySource, policyVersion, projectPolicyRevision}, {
        deliveryMode: deliveryPolicy.mode, policySource: deliveryPolicy.source,
        policyVersion: deliveryPolicy.policyVersion, projectPolicyRevision: deliveryPolicy.projectPolicyRevision
      })
    }

    await t.test('普通派发读取 workflow.source', async () => {
      assertReservation((await dispatch(core, workflowRepair.id)).id)
    })
    await t.test('预约使用显式 sourceRunId', () => {
      const runId = (core as any).start(store.task(explicitRepair.id), undefined, undefined, oldRunId)
      assertReservation(runId)
    })
  })
}

test('已有冻结 Run 的严格模式与配置修订随下一次派发和原生同步保留', async t => {
  const {core, store, root} = fixture(t)
  await core.request('policy.save', {deliveryMode: 'strict'})
  const task = await create(core)
  const first = await dispatch(core, task.id)
  legacyRun(store, task.id)
  store.markTask(task.id, 'failed')
  await core.request('policy.save', {deliveryMode: 'fast', expectedRevision: 1})
  const second = await dispatch(core, task.id)
  assert.deepEqual(second.deliveryPolicy, resolveEffectiveDeliveryPolicy({
    projectDefault: 'fast', projectPolicyRevision: 2, existingFlow: {frozenPolicy: first.deliveryPolicy}
  }))
  assert.equal(second.deliveryPolicy.mode, 'strict')
  assert.equal(second.deliveryPolicy.projectPolicyRevision, 1)

  store.markTask(task.id, 'failed')
  store.db.prepare("UPDATE runs SET status='failed',sessionId='native',cwd=? WHERE id=?").run(root, second.id)
  const synced = await core.request('run.sync', {id: second.id})
  assert.equal(synced.resumedFrom, second.id)
  assert.deepEqual(synced.deliveryPolicy, second.deliveryPolicy)
})

for (const [label, isolation, permissionMode, kind, reasons] of [
  ['共享只读', 'shared-readonly', 'read-only', 'worker', ['shared_readonly_fast_disallowed', 'readonly_profile_fast_disallowed']],
  ['独立只读', 'worktree', 'read-only', 'worker', ['readonly_profile_fast_disallowed']],
  ['非 Worker', 'worktree', 'workspace-write', 'review', ['non_worker_fast_disallowed']]
] as const) {
  for (const floor of ['strict','fast'] as const) test(`${floor} 项目 ${label}场景的 fast 上调快照落盘并由后续 Run 继承`, async t => {
    const {core, store} = fixture(t)
    const project = await core.request('policy.save', {expectedRevision: 0, deliveryMode: floor, isolation})
    assert.equal(project.revision, 1)
    await core.request('profile.save', {id: 'codex', permissionMode})
    const task = await create(core, {deliveryMode: 'fast'})
    if (kind !== 'worker') store.db.prepare('UPDATE tasks SET kind=? WHERE id=?').run(kind, task.id)

    const assertStartingPolicy = (runId: string, expected: PolicySnapshot) => {
      const event = store.db.prepare("SELECT data FROM events WHERE runId=? AND type='run.starting'").get(runId)
      const {deliveryMode, policySource, policyVersion, projectPolicyRevision} = JSON.parse(String(event?.data))
      assert.deepEqual({deliveryMode, policySource, policyVersion, projectPolicyRevision}, {
        deliveryMode: expected.mode, policySource: expected.source,
        policyVersion: expected.policyVersion, projectPolicyRevision: expected.projectPolicyRevision
      })
    }
    const standard = resolveEffectiveDeliveryPolicy({projectDefault: 'standard', projectPolicyRevision: project.revision})
    const expected: PolicySnapshot = floor === 'strict'
      ? resolveEffectiveDeliveryPolicy({projectDefault: floor, taskOverride: 'fast', projectPolicyRevision: project.revision})
      : {...standard, requestedMode: 'fast', source: 'escalated', escalationReasons: reasons}
    const first = await dispatch(core, task.id)
    assert.equal(first.isolation, isolation)
    assert.equal(first.profile.permissionMode, permissionMode)
    assert.equal(first.profile.role.id, kind)
    assert.deepEqual(first.deliveryPolicy, expected)
    assertStartingPolicy(first.id, expected)

    store.markTask(task.id, 'failed')
    await core.request('policy.save', {expectedRevision: project.revision, deliveryMode: 'fast'})
    const second = await dispatch(core, task.id)
    assert.notEqual(second.id, first.id)
    const inherited: PolicySnapshot = {
      ...expected, source: 'locked_existing_flow', escalationReasons: [...expected.escalationReasons, 'existing_flow_locked']
    }
    assert.deepEqual(second.deliveryPolicy, inherited)
    assertStartingPolicy(second.id, inherited)
  })
}

test('strict project floor is preserved in the actual run even for a fast task', async t => {
  const {core, store} = fixture(t)
  await core.request('policy.save', {deliveryMode: 'strict'})
  const task = await create(core, {deliveryMode: 'fast'})
  const run = await dispatch(core, task.id)
  assert.equal(store.run(run.id).deliveryPolicy.mode, 'strict')
  assert.deepEqual(run.deliveryPolicy.escalationReasons, ['project_mandatory_floor'])
})

test('same project dispatches only one worker with and without a bound supervisor', async t => {
  const calls: string[] = []
  const sessionId = 'fixture-policy-supervisor'
  const {core, store, root, executions, observed} = fixture(t, async ctx => {
    if (ctx.managedBaton) {
      calls.push('supervisor')
      ctx.emit({type: 'session', sessionId, message: 'Fixture supervisor'})
      return {text: 'Fixture ready', sessionId}
    }
    calls.push(ctx.profile.role?.id ?? 'unknown')
    writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'fixture worker change\n')
    return {text: 'Fixture completed'}
  })
  git(root, ['config', 'user.name', 'AO Policy Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'baseline'])
  for (const id of ['docs', 'review', 'git']) await core.request('module.save', {id, enabled: false})
  const policy = await core.request('policy.save', {deliveryMode: 'fast'})
  const expected = resolveEffectiveDeliveryPolicy({projectDefault: 'fast', projectPolicyRevision: policy.revision})

  async function ordinary(title: string) {
    const before = new Set(store.runs().map(r => r.id))
    const previousCalls = calls.length
    const task = await create(core, {title, workflow: []})
    const run = await dispatch(core, task.id)
    assert.ok(executions.has(run.id))
    await executions.get(run.id)
    assert.equal(store.task(task.id).status, 'review')
    assert.deepEqual(JSON.parse(store.task(task.id).workflow), [])
    assert.deepEqual(store.runs().filter(r => !before.has(r.id)).map(r => r.id), [run.id])
    assert.deepEqual(calls.slice(previousCalls), ['worker'])
    assert.equal(store.run(run.id).profile.role.id, 'worker')
    assert.deepEqual(store.run(run.id).deliveryPolicy, expected)
  }

  const before = await core.request('supervisor.state', {})
  assert.equal(before.current, null)
  await ordinary('No supervisor')
  const started = await core.request('supervisor.start', {
    requestId: 'policy-fixture-start', profileId: 'codex', prompt: 'Fixture supervisor',
    expectedSessionId: null, expectedBindingRevision: before.bindingRevision, expectedControlRevision: before.controlRevision
  })
  const supervisor = store.latest(started.current.taskId)
  assert.ok(executions.has(supervisor.id))
  await executions.get(supervisor.id)
  assert.equal((await core.request('supervisor.state', {})).current.nativeSessionId, sessionId)
  await ordinary('Bound supervisor')
  assert.equal((await core.request('supervisor.state', {})).current.nativeSessionId, sessionId)
  assert.deepEqual(calls, ['worker', 'supervisor', 'worker'])
  assert.equal(observed.size, 3)
  assert.equal(store.runs().length, 3)
})

test('GA-UX 自动审查只在未显式指定时随项目模式切换，显式布尔值跨保存保留', async t => {
  const {core} = fixture(t)
  const policy = (params: any) => core.request('policy.save', params)
  assert.equal(core.snapshot().project.policy.autoQualityReview, true)
  assert.equal((await policy({monitorQuota:false})).autoQualityReview,true)
  assert.equal((await policy({deliveryMode:'fast'})).autoQualityReview,false)
  assert.equal((await policy({deliveryMode:'strict'})).autoQualityReview,true)
  assert.equal((await policy({autoQualityReview:false})).autoQualityReview,false)
  assert.equal((await policy({deliveryMode:'standard'})).autoQualityReview,false)
  assert.equal((await policy({autoQualityReview:true})).autoQualityReview,true)
  assert.equal((await policy({deliveryMode:'fast'})).autoQualityReview,true)
  await assert.rejects(policy({autoQualityReview:'false'}), /开关值无效/)
})

// Reserve real Runs via Core. Only replace the external model/checkout with
// deterministic Git worktrees; the task edits, fork and acceptance are real.
function escalationFixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'p82-'))
  let db: Store | undefined
  t.after(() => {
    if (db?.db.isOpen) db.db.close()
    rmSync(root, {recursive: true, force: true, maxRetries: 10})
  })
  git(root, ['init', '-b', 'main'])
  const {core, store} = fixture(t, undefined, root)
  db = store
  mkdirSync(path.join(root, 'src'))
  writeFileSync(path.join(root, 'src', 'core.ts'), 'original\n')
  git(root, ['add', 'src/core.ts'])
  git(root, ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    '-c','commit.gpgsign=false','commit','-m','base'])
  const base = git(root, ['rev-parse', 'HEAD'])
  const complete = (id: string, start = base) => {
    const run = store.latest(id)
    const cwd = path.join(root, '.ao', run.id)
    const branch = 'ao/' + run.id
    git(root, ['worktree', 'add', '-b', branch, cwd, start])
    store.db.prepare("UPDATE runs SET status='succeeded',cwd=?,branch=?,base=?,target='main' WHERE id=?")
      .run(cwd, branch, start, run.id)
    store.markTask(id, 'review')
    return store.latest(id)
  }
  const unchanged = (id: string) => {
    assert.equal(git(root, ['rev-parse', 'refs/heads/main']), base)
    for (const table of ['publish_requests', 'publish_operations', 'publish_acceptance_origins']) {
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0, table)
    }
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE taskId=? AND type='task.accepted'").get(id)?.n, 0)
    assert.equal(store.task(id).status, 'review')
    assert.equal(store.latest(id).commitHash, null)
  }
  return {core, store, base, complete, unchanged}
}

for (const raisedBy of ['policy.save', 'task.edit', 'fork']) {
  test('P1-02 R2: standard → strict via ' + raisedBy + ' refuses unreviewed publication', async t => {
    const {core, store, complete, unchanged} = escalationFixture(t)
    await core.request('module.save', {id: 'review', enabled: false})
    await core.request('policy.save', {deliveryMode: 'standard', autoQualityReview: false})
    const task = await create(core)
    const prior = await dispatch(core, task.id)
    assert.equal(prior.deliveryPolicy.mode, 'standard')
    let id = task.id
    if (raisedBy === 'fork') {
      complete(id)
      await core.request('policy.save', {deliveryMode: 'strict', autoQualityReview: false})
      const fork = await core.request('task.handoff', {id, fromRunId: prior.id, profileId: 'codex',
        mode: 'fork', note: '独立派生', expectedRevision: store.task(id).revision, requestId: 'policy-fork'})
      assert.equal(fork.status, 'completed', fork.diagnostic)
      store.markTask(task.id, 'done')
      id = fork.targetTaskId
      assert.equal(store.task(id).sourceTaskId, task.id)
      complete(id, fork.git.commit)
    } else {
      store.db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(prior.id)
      store.markTask(id, 'failed')
      if (raisedBy === 'policy.save') await core.request('policy.save', {deliveryMode: 'strict', autoQualityReview: false})
      else await core.request('task.edit', {id, expectedRevision: store.task(id).revision, deliveryMode: 'strict'})
      await dispatch(core, id)
      const run = complete(id)
      writeFileSync(path.join(run.cwd, 'ordinary.txt'), 'ordinary\n')
    }
    const current = store.latest(id)
    assert.notEqual(current.id, prior.id)
    assert.equal(current.deliveryPolicy.mode, 'strict')
    assert.equal(current.deliveryPolicy.steps.llmCodeReview, 'required')
    assert.equal(store.run(prior.id).deliveryPolicy?.mode, 'standard')
    const {revision} = await core.request('task.review', {id})
    await assert.rejects(core.request('task.accept', {id, revision, summary: '手工核验'}), /角色审查未通过/)
    unchanged(id)
  })
}

for (const mode of ['fast', 'standard'] as const) {
  test('P1-02 R2: ' + mode + ' protected changes require independent review even with automation off', async t => {
    const {core, store, base, complete, unchanged} = escalationFixture(t)
    await core.request('module.save', {id: 'review', enabled: false})
    await core.request('policy.save', {deliveryMode: mode, autoQualityReview: false, autoMerge: true})
    const {id} = await create(core)
    await dispatch(core, id)
    const run = complete(id)
    assert.equal(run.deliveryPolicy.mode, mode)
    const file = path.join(run.cwd, 'src', 'core.ts')
    if (mode === 'fast') renameSync(file, path.join(run.cwd, 'ordinary.txt'))
    else writeFileSync(file, 'changed\n')
    const {revision} = await core.request('task.review', {id})
    const input = {id, revision, summary: '手工核验'}
    await assert.rejects(core.request('task.accept', input), /受保护路径/)
    assert.equal((await core.request('task.verify', {...input, passed: true})).passed, true)
    await assert.rejects(core.request('task.accept', input), /受保护路径/)
    const [sourceHead, sourceTree] = revision.split('/')
    const task = store.task(id), internal = core as any
    const paths = await internal.publicationPaths(base, sourceTree, base)
    assert.equal(paths.protectedChanges, true)
    const request = {taskId: id, taskRevision: task.revision, runId: run.id, bindingRevision: task.revision,
      base, sourceHead, sourceTree, targetBranch: 'main', expectedTargetHead: base}
    const flight = {request, paths, kind: task.kind, sourceTaskId: null, auditKey: null,
      policyKey: JSON.stringify(run.deliveryPolicy), planKey: internal.planKey(null)}
    assert.equal(internal.publishContext.run(flight, () => internal.readPublicationBinding(request)), null)
    const evidenceKey = internal.publicationEvidenceKey(request, null, paths)
    assert.equal(evidenceKey, null)
    assert.equal(internal.publishContext.run({...flight, evidenceKey}, () =>
      store.transaction(() => internal.checkFreshAdmission(request))), false)
    await assert.rejects(internal.publicationPaths('', sourceTree, base), /无法核实/)
    await assert.rejects(internal.publicationPaths('f'.repeat(40), sourceTree, base), /无法核实/)
    await assert.rejects(core.request('task.accept', {...input, revision: sourceHead + '/' + 'e'.repeat(40)}), /无法核实/)
    assert.equal(store.run(run.id).deliveryPolicy?.mode, mode)
    unchanged(id)
  })
}

test('P1-02: standard 保留人工验收；仅真实旧记录可兼容空快照，strict 和实时撤销均拦截', async t => {
  const {core, store} = fixture(t)
  const service = core as any
  const task = await create(core)
  const legacy = legacyRun(store, task.id)
  const check = () => service.publicationNeedsReview(store.task(task.id), store.run(legacy))
  assert.equal(check(), false)
  await core.request('policy.save', {deliveryMode: 'strict'})
  assert.throws(check, /冻结交付策略/)
  await core.request('policy.save', {deliveryMode: 'standard', autoQualityReview: false})
  const standard = await dispatch(core, (await create(core)).id)
  const current = () => service.publicationNeedsReview(store.task(standard.taskId), store.run(standard.id))
  assert.equal(current(), false)
  await core.request('policy.save', {emergencyRevocation: true})
  assert.throws(check, /撤销/)
  assert.throws(current, /撤销/)
  await core.request('policy.save', {emergencyRevocation: false})
  assert.equal(current(), false)
  store.db.prepare('UPDATE runs SET deliveryPolicy=NULL WHERE id=?').run(standard.id)
  assert.throws(current, /冻结交付策略/)
})

test('P1-02: 项目紧急撤销持久化；非法开关拒存，撤销期间派发的冻结阻断不可静默恢复', async t => {
  const {core, store} = fixture(t)
  assert.equal(core.snapshot().project.policy.emergencyRevocation, false)
  await assert.rejects(core.request('policy.save', {emergencyRevocation: 'false'}), /开关值无效/)
  await assert.rejects(core.request('policy.save', {emergencyRevocation: undefined}), /开关值无效/)
  assert.equal(core.snapshot().project.policy.revision, 0)
  const active = await core.request('policy.save', {emergencyRevocation: true, expectedRevision: 0})
  assert.equal(active.revision, 1)
  assert.equal(store.get('runtimePolicy').emergencyRevocation, true)
  const event = store.db.prepare("SELECT data FROM events WHERE type='policy.saved' ORDER BY seq DESC LIMIT 1").get()
  assert.equal(JSON.parse(String(event?.data)).emergencyRevocation, true)
  const run = await dispatch(core, (await create(core)).id)
  assert.equal(run.deliveryPolicy.blocked, true)
  await core.request('policy.save', {emergencyRevocation: false, expectedRevision: 1})
  assert.equal(store.get('runtimePolicy').emergencyRevocation, false)
  assert.equal(store.run(run.id).deliveryPolicy.blocked, true)
  store.set('runtimePolicy', {...store.get('runtimePolicy'), emergencyRevocation: 0})
  const invalid = await dispatch(core, (await create(core)).id)
  assert.equal(invalid.deliveryPolicy.blocked, true)
})

test('P1-02: F2 只读零差异沿用同一交付豁免，登记复核不建角色表，既有计划不豁免', async t => {
  const {core, store, root} = fixture(t)
  const internal = core as any
  git(root, ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    '-c','commit.gpgsign=false','commit','--allow-empty','-m','base'])
  const base = git(root, ['rev-parse','HEAD'])
  const tree = git(root, ['rev-parse','HEAD^{tree}'])
  const cwd = path.join(root, '.ao', 'audit-test')
  git(root, ['worktree','add','-b','ao/audit-test',cwd,base])
  await core.request('policy.save', {deliveryMode: 'strict', autoQualityReview: false})
  await core.request('profile.save', {id: 'codex', permissionMode: 'read-only', isolation: 'worktree'})
  const {id} = await create(core)
  const dispatched = await dispatch(core, id)
  store.db.prepare("UPDATE runs SET status='succeeded',cwd=?,branch=?,base=?,target='main' WHERE id=?")
    .run(cwd,'ao/audit-test',base,dispatched.id)
  store.markTask(id, 'review')
  const task = store.task(id), run = store.latest(id), revision = base + '/' + tree
  const request = {taskId:id, taskRevision:task.revision, runId:run.id, bindingRevision:task.revision,
    base, sourceHead:base, sourceTree:tree, targetBranch:'main', expectedTargetHead:base}
  const auditKey = await internal.readonlyAuditKey(task, run, revision)
  assert.ok(auditKey)
  const hasTable = () => Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='role_reviews'").get())
  const initial = hasTable()
  internal.checkAcceptanceEvidence(task, run, revision, null, true, auditKey)
  const paths = {...await internal.publicationPaths(base, tree, base), mergedTree:tree}
  const evidenceKey = internal.publicationEvidenceKey(request, auditKey, paths)
  assert.ok(evidenceKey)
  const check = () => internal.publishContext.run({request, auditKey, evidenceKey, paths}, () =>
    store.transaction(() => internal.checkFreshAdmission(request)))
  assert.equal(check(), true)
  for (const drift of [{base: 'f'.repeat(40)}, {sourceTree: 'e'.repeat(40)},
    {expectedTargetHead: 'd'.repeat(40)}, {mergedTree: 'c'.repeat(40)}]) {
    assert.equal(internal.publishContext.run({request, auditKey, evidenceKey, paths: {...paths, ...drift}}, () =>
      store.transaction(() => internal.checkFreshAdmission(request))), false)
  }
  assert.equal(hasTable(), initial)
  store.set('runtimePolicy', {...store.get('runtimePolicy'), emergencyRevocation: true})
  assert.throws(check, /撤销/)
  store.set('runtimePolicy', {...store.get('runtimePolicy'), emergencyRevocation: false})
  assert.throws(() => internal.checkAcceptanceEvidence(task, run, revision,
    {runId:run.id, revision, targetHead:base}, true, auditKey), /角色审查未通过/)
  writeFileSync(path.join(cwd, 'pending.txt'), 'pending')
  assert.equal(await internal.readonlyAuditKey(task, run, revision), null)
})

test('P1-02: strict 冻结义务贯穿手动、自动、重试和最终授权；仅同版本真实 pass 可发布', async t => {
  const area = mkdtempSync(path.join(tmpdir(), 'gate-'))
  const repo = path.join(area, 'r')
  let owner: Core | undefined
  let pending: Map<string, Promise<void>> | undefined
  t.after(async () => {
    if (pending) await Promise.allSettled(pending.values())
    if (owner?.store.db.isOpen) owner.store.db.close()
    rmSync(area, {recursive: true, force: true, maxRetries: 10})
  })
  await initializePublication(repo)
  const {core, store, root, executions} = fixture(t, async ctx => {
    if (ctx.profile.role?.id === 'review') {
      const template = ctx.prompt.split(/\r?\n/).map(line => line.trim()).findLast(line => line.startsWith('AO_VERDICT '))
      assert.ok(template)
      const {revision} = JSON.parse(template.slice('AO_VERDICT '.length))
      return {sessionId: 'review-session', text: 'AO_VERDICT ' + JSON.stringify({decision: 'pass', revision, evidence: ['已核对更改']})}
    }
    writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'policy fixture\n')
    return {text: '执行完成'}
  }, repo)
  owner = core
  pending = executions
  git(root, ['config', 'user.name', 'Policy fixture'])
  git(root, ['config', 'user.email', 'fixture@example.invalid'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  git(root, ['commit', '--allow-empty', '-m', 'baseline'])
  const base = git(root, ['rev-parse', 'HEAD'])
  for (const id of ['docs', 'review', 'git']) await core.request('module.save', {id, enabled: false})
  const policy = await core.request('policy.save', {deliveryMode: 'strict', autoQualityReview: false, autoMerge: true})
  const {id} = await create(core, {deliveryMode: 'fast'})
  const run = await dispatch(core, id)
  await executions.get(run.id)
  const {revision} = await core.request('task.review', {id})
  const [sourceHead, sourceTree] = revision.split('/')
  const frozen = store.run(run.id).deliveryPolicy!
  assert.equal(frozen.mode, 'strict')
  assert.equal(frozen.steps.llmCodeReview, 'required')
  assert.equal(acceptancePlan(store, id), null)
  const request = {id, revision, summary: '只核对当前版本',approval:undefined as string|undefined}
  const initial = store.task(id).revision
  const internal = core as any
  const paths = await internal.publicationPaths(base, sourceTree, base)
  const binding = () => {
    const task = store.task(id)
    const req = {taskId: id, taskRevision: task.revision, runId: run.id, bindingRevision: task.revision,
      base, sourceHead, sourceTree, targetBranch: 'main', expectedTargetHead: base}
    return internal.publishContext.run({request: req, approval:request.approval, paths, kind: task.kind, sourceTaskId: null,
      auditKey: null, policyKey: JSON.stringify(store.run(run.id).deliveryPolicy),
      initialPolicyKey: JSON.stringify(internal.livePolicyKey(task)),
      planKey: internal.planKey(acceptancePlan(store,id))}, () => internal.readPublicationBinding(req))
  }
  function unchanged() {
    assert.equal(git(root, ['rev-parse', 'refs/heads/main']), base)
    for (const table of ['publish_operations', 'publish_acceptance_notes', 'publish_acceptance_origins']) {
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0, table)
    }
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE taskId=? AND type='task.accepted'").get(id)?.n, 0)
    assert.equal(store.task(id).status, 'review')
  }
  assert.equal(binding(), null)
  await assert.rejects(core.request('task.accept', request), /角色审查未通过/)
  assert.equal((await core.request('task.verify', {...request, passed: true})).passed, true)
  await assert.rejects(core.request('task.accept', request), /角色审查未通过/)
  unchanged()
  assert.equal(store.task(id).revision, initial)

  await core.request('policy.save', {expectedRevision: policy.revision, deliveryMode: 'fast', autoMerge: false})
  await assert.rejects(core.request('task.accept', request), /角色审查未通过/)
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'codex'})
  await core.request('assurance.request', {id, expectedRevision: initial, mode: 'quality', requestId: 'gate-review'})
  const child = store.tasks().find(task => task.parentId === id && task.kind === 'review')
  assert.ok(child)
  await executions.get(store.latest(child.id).id)
  const until = Date.now() + 15_000
  while (internal.workflowPending.size && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(store.task(child.id).status, 'done')
  assert.equal(binding(),null)
  request.approval=(await core.request('task.review',{id})).approval
  assert.equal(binding()?.authorized, true)
  const beforeRevocation = store.get('runtimePolicy')
  for (const revoked of [true, 'false', 0, null]) {
    store.set('runtimePolicy', {...beforeRevocation, emergencyRevocation: revoked})
    assert.equal(binding(), null)
    await assert.rejects(core.request('task.accept', request), /撤销/)
    unchanged()
  }
  store.set('runtimePolicy', beforeRevocation)
  // Simulate a revocation while awaiting the async target probe. It must
  // stop before the publisher admits an operation, including on retry.
  const probe = internal.gitPublication.bind(core)
  internal.gitPublication = async (args: string[]) => {
    const result = await probe(args)
    store.set('runtimePolicy', {...beforeRevocation, emergencyRevocation: true})
    return result
  }
  try { await assert.rejects(core.request('task.accept', request), /发布授权/) }
  finally { internal.gitPublication = probe }
  unchanged()
  store.set('runtimePolicy', beforeRevocation)
  // Inject drift after Core's async target probe; B3 must still refuse
  // inside fresh admission, before either request or operation is inserted.
  const readBinding = internal.readPublicationBinding.bind(core)
  let changed = false
  internal.readPublicationBinding = (op: any) => {
    const result = readBinding(op)
    if (op.canonicalRepoId && !changed) {
      changed = true
      store.set('runtimePolicy', {...beforeRevocation, emergencyRevocation: true})
    }
    return result
  }
  try { await assert.rejects(core.request('task.accept', {...request, requestId: 'fresh-gate'}), /登记前/) }
  finally { internal.readPublicationBinding = readBinding }
  assert.equal(changed, true)
  unchanged()
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM publish_requests WHERE requestId=?').get('fresh-gate')?.n, 0)
  store.set('runtimePolicy', beforeRevocation)
  const snapshot = store.db.prepare('UPDATE runs SET deliveryPolicy=? WHERE id=?')
  for (const bad of [{...frozen, blocked: true}, {...frozen, steps: {}}, {...frozen, policyVersion: 99}, null]) {
    snapshot.run(JSON.stringify(bad), run.id)
    assert.equal(binding(), null)
    await assert.rejects(core.request('task.accept', request), /冻结交付策略/)
    unchanged()
  }
  snapshot.run(JSON.stringify(frozen), run.id)
  const role = store.db.prepare("UPDATE role_reviews SET status=? WHERE taskId=? AND roleId='review'")
  assert.equal(role.run('superseded', id).changes, 1)
  assert.equal(binding(), null)
  await assert.rejects(core.request('task.accept', request), /角色审查未通过/)
  role.run('pass', id)
  const proof = store.get('workflow.quality.' + id)
  store.set('workflow.quality.' + id, {...proof, revision: sourceHead + '/' + '0'.repeat(40)})
  assert.equal(binding(), null)
  await assert.rejects(core.request('task.accept', request), /质量/)
  store.set('workflow.quality.' + id, proof)
  unchanged()
  assert.equal(binding()?.authorized, true)
  await core.request('task.accept', request)
  assert.equal(store.task(id).status, 'done')
  assert.notEqual(git(root, ['rev-parse', 'refs/heads/main']), base)
  assert.equal(git(root, ['show', 'main:feature.txt']), 'policy fixture')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM publish_operations WHERE taskId=?').get(id)?.n, 1)
})

test('P1-02 R3: unchanged ordinary delivery preserves a newer protected target file', async t => {
  const area = mkdtempSync(path.join(tmpdir(), 'p84-'))
  const repo = path.join(area,'r')
  let db: Store | undefined
  t.after(() => {
    if (db?.db.isOpen) db.db.close()
    rmSync(area,{recursive:true,force:true,maxRetries:10})
  })
  await initializePublication(repo)
  const {core,store,executions} = fixture(t, async ctx => {
    writeFileSync(path.join(ctx.cwd,'note.txt'),'worker note\n')
    return {text:'finished'}
  },repo)
  db=store
  git(repo,['config','user.name','Fixture'])
  git(repo,['config','user.email','fixture@example.invalid'])
  git(repo,['config','commit.gpgsign','false'])
  mkdirSync(path.join(repo,'src'))
  writeFileSync(path.join(repo,'src','core.ts'),'old target content\n')
  git(repo,['add','--','src/core.ts'])
  git(repo,['commit','-m','baseline'])
  for(const id of ['docs','review','git']) await core.request('module.save',{id,enabled:false})
  await core.request('policy.save',{deliveryMode:'standard',autoQualityReview:false,autoMerge:true})
  const {id}=await create(core,{mergeHold:true})
  const run=await dispatch(core,id)
  await executions.get(run.id)
  const {revision}=await core.request('task.review',{id})
  writeFileSync(path.join(repo,'src','core.ts'),'new target content\n')
  git(repo,['add','--','src/core.ts'])
  git(repo,['commit','-m','update target content'])
  const target=git(repo,['rev-parse','main'])
  assert.equal(store.task(id).status,'review')
  await core.request('task.mergeGate',{id,mergeHold:false})
  const acceptance={id,revision,summary:'verified ordinary delivery'}
  await core.request('policy.save',{deliveryMode:'strict'})
  // Live strict now refuses even before merged-tree verification.
  await assert.rejects(core.request('task.accept',acceptance),/角色审查未通过/)
  assert.equal(git(repo,['rev-parse','main']),target)
  await core.request('policy.save',{deliveryMode:'standard'})
  const result=await core.request('task.accept',acceptance)
  assert.ok(result.changed)
  assert.equal(git(repo,['show','main:src/core.ts']),'new target content')
  assert.equal(git(repo,['show','main:note.txt']),'worker note')
  assert.equal(git(repo,['diff','--name-only',target,'main']),'note.txt')

  // An ordinary target delta is outside the narrow protected-only exception.
  const next=await create(core,{mergeHold:true})
  const nextRun=await dispatch(core,next.id)
  await executions.get(nextRun.id)
  writeFileSync(path.join(store.latest(next.id).cwd,'second.txt'),'second')
  const checked=await core.request('task.review',{id:next.id})
  writeFileSync(path.join(repo,'other.txt'),'target')
  git(repo,['add','--','other.txt'])
  git(repo,['commit','-m','independent target change'])
  const advanced=git(repo,['rev-parse','main'])
  await core.request('task.mergeGate',{id:next.id,mergeHold:false})
  await assert.rejects(core.request('task.accept',{id:next.id,revision:checked.revision,summary:'check combination'}),
    {code:'merged_tree_verification_required'})
  assert.equal(git(repo,['rev-parse','main']),advanced)
})

test('P1-02 R3: candidate policy always requires review for protected applied paths', async t => {
  const {core,store} = escalationFixture(t)
  const internal=core as any
  const base='a'.repeat(40),target='b'.repeat(40),tree='c'.repeat(40),head='d'.repeat(40)
  const request={taskId:'fixture-task',runId:'fixture-run',base,sourceHead:head,sourceTree:tree,
    targetBranch:'main',expectedTargetHead:target}
  const paths=Object.freeze({base,sourceTree:tree,expectedTargetHead:target,
    protectedChanges:false,targetSourceProtectedChanges:true})
  const getTask=store.task.bind(store),latest=store.latest.bind(store)
  t.mock.method(store,'task',(id:string)=>id===request.taskId?{id}:getTask(id))
  t.mock.method(store,'latest',(id:string)=>id===request.taskId?{}:latest(id))
  internal.publicationEvidenceKey=(_request:unknown,_auditKey:unknown,p:{protectedChanges:boolean}) =>
    p.protectedChanges?null:'preliminary'
  internal.readPublicationBinding=()=>assert.fail('Missing review must refuse authorization')
  internal.equivalentDeliveryPolicyKey=()=>assert.fail('Protected evidence must not qualify for equivalence')
  for(const mergedTree of [tree,'e'.repeat(40)]) {
    internal.publicationDelta=async (from:string,to:string)=>{
      assert.equal(from,target)
      assert.equal(to,mergedTree)
      return {raw:'synthetic protected-delta evidence',protectedChanges:true}
    }
    const flight={request,paths,kind:'worker',sourceTaskId:null,evidenceKey:'preliminary'}
    await assert.rejects(internal.publishContext.run(flight,()=>internal.checkPublicationCandidate({
      taskId:request.taskId,runId:request.runId,sourceHead:head,sourceTree:tree,
      reviewedRevision:head+'/'+tree,targetRef:'refs/heads/main',targetHead:target,mergedTree,
    })),{code:'publication_policy_refused'})
  }
  internal.publicationDelta=async ()=>{throw Error('unavailable path evidence')}
  await assert.rejects(internal.publishContext.run({request,paths,evidenceKey:'preliminary'},()=>
    internal.checkPublicationCandidate({taskId:request.taskId,runId:request.runId,sourceHead:head,sourceTree:tree,
      reviewedRevision:head+'/'+tree,targetRef:'refs/heads/main',targetHead:target,mergedTree:tree,
    })),{code:'publication_policy_refused'})
})

test('P1-02 R4: policy drift during candidate delta read refuses narrow equivalence and publication', async t => {
  const scenarios: readonly {name: string; sync?: boolean; initial: 'strict' | 'standard'; drift: readonly ('standard' | 'fast' | 'strict')[]}[] = [
    {name: 'strict -> standard', initial: 'strict', drift: ['standard']},
    {name: 'standard -> fast', initial: 'standard', drift: ['fast']},
    {name: 'standard -> strict -> standard', initial: 'standard', drift: ['strict', 'standard']},
    {name: 'run.sync -> final candidate -> strict', sync: true, initial: 'standard', drift: ['strict']},
  ]
  for (const scenario of scenarios) {
    const area = mkdtempSync(path.join(tmpdir(), 'ao-p102-r4-'))
    const repo = path.join(area, 'r')
    let db: Store | undefined
    t.after(() => {
      if (db?.db.isOpen) db.db.close()
      rmSync(area, {recursive: true, force: true, maxRetries: 10, retryDelay: 200})
    })
    await initializePublication(repo)
    const {core, store, executions} = fixture(t, async ctx => {
      writeFileSync(path.join(ctx.cwd, 'note.txt'), 'worker note\n')
      return {text: 'finished'}
    }, repo)
    db = store
    git(repo, ['config', 'user.name', 'Fixture'])
    git(repo, ['config', 'user.email', 'fixture@example.invalid'])
    git(repo, ['config', 'commit.gpgsign', 'false'])
    mkdirSync(path.join(repo, 'src'))
    writeFileSync(path.join(repo, 'src', 'core.ts'), 'old target content\n')
    git(repo, ['add', '--', 'src/core.ts'])
    git(repo, ['commit', '-m', 'baseline'])
    for (const id of ['docs', 'review', 'git']) await core.request('module.save', {id, enabled: false})
    await core.request('policy.save', {deliveryMode: 'standard', autoQualityReview: false, autoMerge: true})
    const {id} = await create(core,{mergeHold:true})
    const run = await dispatch(core, id)
    await executions.get(run.id)
    if(scenario.sync){
      store.markTask(id,'failed')
      store.db.prepare("UPDATE runs SET status='failed',sessionId='native' WHERE id=?").run(run.id)
      const synced=await core.request('run.sync',{id:run.id})
      assert.deepEqual(synced.deliveryPolicy,run.deliveryPolicy)
      assert.equal(store.latest(id).id,synced.id)
    }
    const {revision} = await core.request('task.review', {id})
    writeFileSync(path.join(repo, 'src', 'core.ts'), 'new target content\n')
    git(repo, ['add', '--', 'src/core.ts'])
    git(repo, ['commit', '-m', 'update target content'])
    const target = git(repo, ['rev-parse', 'main'])
    assert.equal(store.task(id).status,'review')
    await core.request('task.mergeGate',{id,mergeHold:false})
    if (scenario.initial !== 'standard') {
      await core.request('policy.save', {deliveryMode: scenario.initial})
      await assert.rejects(core.request('task.accept',{id,revision,summary:scenario.name}),/角色审查未通过/)
      assert.equal(git(repo,['rev-parse','main']),target)
      // Start a fresh standard attempt, then race the entire strict -> standard transition.
      await core.request('policy.save',{deliveryMode:'standard'})
    }
    const internal = core as any
    const origDelta = internal.publicationDelta.bind(core)
    let drifted = false
    internal.publicationDelta = async (from: string, to: string, deltas: unknown) => {
      const result = await origDelta(from, to, deltas)
      // Trigger interleaved policy.save only during candidate merged-tree delta read (not initial publicationPaths).
      if (!drifted && from === target && to !== revision.split('/')[1]) {
        drifted = true
        if(scenario.initial==='strict')await core.request('policy.save',{deliveryMode:'strict'})
        for (const mode of scenario.drift) {
          await core.request('policy.save', {deliveryMode: mode})
        }
      }
      return result
    }
    await assert.rejects(
      core.request('task.accept', {id, revision, summary: 'drift ' + scenario.name}),
      {code: 'publication_policy_refused'},
      scenario.name
    )
    assert.equal(drifted, true, scenario.name + ' should have interleaved during candidate delta read')
    assert.equal(git(repo, ['rev-parse', 'main']), target, scenario.name + ' must not advance main')
    const ops = store.db.prepare('SELECT COUNT(*) AS n FROM publish_operations').get() as {n: number}
    assert.equal(ops.n, 0, scenario.name + ' must not admit any publish operation to SQL journal')
  }
})

test('run.sync 保留同一次策略，实时 strict 与撤销拦截，后续派发执行新下限',async t=>{
  const {core,store,complete,unchanged}=escalationFixture(t)
  await core.request('policy.save',{autoQualityReview:false,autoMerge:false})
  const {id}=await create(core)
  await dispatch(core,id)
  const run=complete(id)
  writeFileSync(path.join(run.cwd,'ordinary.txt'),'change')
  store.markTask(id,'failed')
  store.db.prepare("UPDATE runs SET status='failed',sessionId='native' WHERE id=?").run(run.id)
  await core.request('policy.save',{deliveryMode:'strict'})
  const synced=await core.request('run.sync',{id:run.id})
  assert.deepEqual(synced.deliveryPolicy,run.deliveryPolicy)
  const {revision}=await core.request('task.review',{id})
  const accept=()=>core.request('task.accept',{id,revision,summary:'同步结果'})
  await assert.rejects(accept(),/角色审查未通过/)
  await core.request('policy.save',{emergencyRevocation:true})
  await assert.rejects(accept(),/撤销/)
  unchanged(id)
  await core.request('policy.save',{emergencyRevocation:false})
  store.markTask(id,'failed')
  assert.equal((await dispatch(core,id)).deliveryPolicy.mode,'strict')
})

test('run.sync 后 fork 保留原尝试并对派生执行应用 strict 下限',async t=>{
  const {core,store,complete,unchanged}=escalationFixture(t)
  await core.request('policy.save',{autoQualityReview:false,autoMerge:false})
  const {id}=await create(core)
  await dispatch(core,id)
  const prior=complete(id)
  store.markTask(id,'failed')
  store.db.prepare("UPDATE runs SET status='failed',sessionId='native' WHERE id=?").run(prior.id)
  await core.request('policy.save',{deliveryMode:'strict'})
  const synced=await core.request('run.sync',{id:prior.id})
  assert.deepEqual(synced.deliveryPolicy,prior.deliveryPolicy)
  const fork=await core.request('task.handoff',{id,fromRunId:synced.id,profileId:'codex',
    mode:'fork',note:'派生同步结果',expectedRevision:store.task(id).revision,requestId:'sync-fork'})
  assert.equal(fork.status,'completed',fork.diagnostic)
  store.markTask(id,'done')
  const child=fork.targetTaskId
  const run=complete(child,fork.git.commit)
  assert.equal(run.deliveryPolicy.mode,'strict')
  writeFileSync(path.join(run.cwd,'ordinary.txt'),'fork')
  const {revision}=await core.request('task.review',{id:child})
  await assert.rejects(core.request('task.accept',{id:child,revision,summary:'派生'}),/角色审查未通过/)
  unchanged(child)
})
