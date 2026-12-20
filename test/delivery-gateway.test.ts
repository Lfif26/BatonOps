import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {test, type TestContext} from 'node:test'
import {Store} from '../src/store.ts'
import {git} from '../src/git.ts'
import {migrateTaskFields} from '../src/task-management.ts'
import {finishRoleReview, registerRoleReview, type AssuranceRoleId} from '../src/assurance.ts'
import {resolveEffectiveDeliveryPolicy, type DeliveryMode} from '../src/delivery-policy.ts'
import {previewMergeAsync} from '../src/git-async.ts'
import {PublishJournal, type GitPublisher} from '../src/publish-journal.ts'
import {runDirectedVerification} from '../src/verification-runner.ts'
import {
  authorizeDeliveryPublish, deriveRequiredWorkflowRoles, evaluateDeliveryReadiness, recordConditionalMergeGrant,
  type ConditionalMergeGrant, type DeliveryCandidate, type DeliveryPublishFingerprint, type DeliveryReadinessInput,
} from '../src/delivery-gateway.ts'

const oid = (char: string) => char.repeat(40)
const now = '2026-12-04T00:00:00.000Z'
const acceptance = 'The fixture exits with a deterministic exit code.'
const change = [{path: 'docs/readme.md', status: 'M', kind: 'text', added: 1, removed: 1}] as const
const ordinary = {kind: 'worker', isolation: 'worktree', independentlyOwned: true, writable: true,
  derived: false, permissionMode: 'workspace-write'} as const

function insertTask(store: Store, id: string, status: string, role?: AssuranceRoleId) {
  store.db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind,sourceTaskId,parentId,workflow) '
    + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id, 'Fixture', 'test', acceptance, 'profile', '[]', status,
      now, role ?? 'worker', role ? 'task' : null, role ? 'task' : null, '[]')
}

function insertRun(store: Store, taskId: string, runId: string, cwd: string, base: string, policy?: unknown, result = '') {
  const attempt = 'attempt-' + runId
  store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,NULL,?)').run(attempt, taskId, now)
  store.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,isolation,result,startedAt,updatedAt,deliveryPolicy) '
    + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(runId, taskId, attempt, 'succeeded',
      JSON.stringify({id: 'profile', permissionMode: 'workspace-write'}), 'session-' + runId, cwd, 'worker', base, 'main',
      'worktree', result, now, now, policy ? JSON.stringify(policy) : null)
}

function fixture(t: TestContext, mode: DeliveryMode = 'standard', realGit = false) {
  const temp = mkdtempSync(path.join(tmpdir(), 'dg-'))
  const root = path.join(temp, 'r')
  const worker = path.join(temp, 'w')
  const control = path.join(temp, 'control')
  const stores = new Set<Store>()
  t.after(async () => {
    for (const store of stores) store.db.close()
    await rm(temp, {recursive: true, force: true, maxRetries: 10, retryDelay: 125})
    assert.equal(existsSync(temp), false)
  })
  mkdirSync(root)
  let sourceHead = oid('a'), sourceTree = oid('b'), base = oid('c')
  git(root, ['init', '-b', 'main'])
  if (realGit) {
    git(root, ['config', 'user.name', 'Gateway Test'])
    git(root, ['config', 'user.email', 'gateway@localhost'])
    mkdirSync(path.join(root, 'docs'))
    writeFileSync(path.join(root, 'docs', 'readme.md'), 'before\n')
    writeFileSync(path.join(root, 'fixture.lock'), '1\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-m', 'baseline'])
    base = git(root, ['rev-parse', 'HEAD'])
    git(root, ['worktree', 'add', '-b', 'worker', worker, base])
    writeFileSync(path.join(worker, 'docs', 'readme.md'), 'after\n')
    git(worker, ['add', 'docs/readme.md'])
    git(worker, ['commit', '-m', 'change'])
    sourceHead = git(worker, ['rev-parse', 'HEAD'])
    sourceTree = git(worker, ['rev-parse', 'HEAD^{tree}'])
  } else mkdirSync(worker)
  const open = () => {
    const store = new Store(root)
    stores.add(store)
    return store
  }
  const close = (store: Store) => { store.db.close(); stores.delete(store) }
  const store = open()
  migrateTaskFields(store)
  store.set('runtimePolicy', {revision: 4, deliveryMode: mode})
  const policy = resolveEffectiveDeliveryPolicy({projectDefault: mode, projectPolicyRevision: 4})
  const current: DeliveryCandidate = {projectId: 'project', taskId: 'task', runId: 'run',
    taskRevision: 1, sourceHead, sourceTree, base, expectedTargetHead: base,
    targetBranch: 'main', requestId: 'request-1', bindingRevision: 6, policyRevision: 4}
  insertTask(store, current.taskId, 'review')
  insertRun(store, current.taskId, current.runId, worker, base, policy)
  const facts: DeliveryReadinessInput = {store, current, policy, worker: ordinary, changedFiles: change,
    fileCount: 1, filesTruncated: false, git: {targetCount: 1, targetIdentityVerified: true, targetWorktreeClean: true,
      sourceTree, deliveryTree: sourceTree, expectedTargetHead: base, observedTargetHead: base, observedTargetBranch: 'main',
      mergeBase: base, mergeTree: 'clean', mergedTree: sourceTree, protectedChanges: false,
      complexDependencies: false, supervisorRequested: false, unsettledPublication: false}}
  return {root, worker, control, open, close, store, facts, current}
}

function request(facts: DeliveryReadinessInput, mode: DeliveryMode): DeliveryPublishFingerprint {
  return {...facts.current, mode, mergedTree: facts.git!.mergedTree!}
}

function approve(store: Store, value: DeliveryPublishFingerprint, issuer: ConditionalMergeGrant['issuer'] = 'project_human') {
  assert.equal(recordConditionalMergeGrant(store, value, () => issuer), true)
}

function rolePass(store: Store, c: DeliveryCandidate, role: AssuranceRoleId, base = c.base) {
  const child = 'child-' + role, run = 'run-' + role
  insertTask(store, child, 'queued', role)
  const revision = c.sourceHead + '/' + c.sourceTree
  registerRoleReview(store, {taskId: c.taskId, runId: c.runId, childTaskId: child,
    roleId: role, profileId: 'profile', revision, base, targetHead: c.expectedTargetHead})
  const text = 'AO_VERDICT ' + JSON.stringify({decision: 'pass', revision, evidence: ['checked fixture']})
  insertRun(store, child, run, store.root, base, undefined, text)
  const record = finishRoleReview(store, {childTaskId: child, childRunId: run, text})
  assert.equal(record.status, 'pass')
  return child
}

async function trustedFast(t: TestContext) {
  const f = fixture(t, 'fast', true)
  writeFileSync(f.control, 'pass')
  const command = {executable: 'node', args: ['-e', 'console.log("fixture-raw-output");process.exit('
    + 'require("node:fs").readFileSync(process.argv[1],"utf8")==="pass"?0:7)', f.control]}
  const verification = {cwd: f.worker, acceptance, dependencyFiles: ['fixture.lock'],
    requiredCommands: [command], processTreeControl: process.platform === 'win32' ? 'require-kernel' : 'allow-process-group'} as const
  const preview = await previewMergeAsync({repoDir: f.root, sourceTreeOrCommit: f.current.sourceHead,
    targetRefOrCommit: f.current.expectedTargetHead})
  assert.equal(preview.ok, true)
  assert.equal(preview.clean, true)
  assert.equal(preview.mergedTree, f.current.sourceTree)
  const facts = {...f.facts, history: {frozenRoles: []}, verification,
    git: {...f.facts.git!, mergedTree: preview.mergedTree ?? undefined}}
  const run = () => runDirectedVerification({...verification, command, store: f.store.db,
    identity: {projectId: f.current.projectId, taskId: f.current.taskId, runId: f.current.runId,
      taskRevision: f.current.taskRevision},
    revision: {head: f.current.sourceHead, tree: f.current.sourceTree, base: f.current.base}})
  return {...f, facts, verification, run}
}

test('authentic same-tree machine run, bounded brief and explicit project grant; four inputs use the same ruling', async t => {
  const f = await trustedFast(t)
  const green = await f.run()
  assert.equal(green.outcome, 'passed')
  const result = await evaluateDeliveryReadiness(f.facts)
  assert.equal(result.route, 'fast_ready')
  assert.equal(result.plan, 'frozen')
  assert.deepEqual(result.requiredRoles, [])
  assert.deepEqual(result.evidenceReceiptIds, [green.receiptId])
  assert.ok(result.supervisorBrief!.split('\n').length <= 8)
  assert.doesNotMatch(result.supervisorBrief!, /diff --git|fixture-raw-output|node:fs|control|receipt_id/)
  assert.ok(!result.supervisorBrief!.includes(green.receiptId))

  const value = request(f.facts, 'fast')
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, request: value}), {decision: 'denied', reason: 'grant_required'})
  assert.equal(recordConditionalMergeGrant(f.store, value, () => 'harness' as never), false)
  approve(f.store, value)
  for (const entrypoint of ['automatic', 'manual', 'cli', 'recovery'] as const) {
    assert.deepEqual(await evaluateDeliveryReadiness({...f.facts, entrypoint}), result)
    assert.deepEqual(await authorizeDeliveryPublish({...f.facts, entrypoint, request: value}), {
      decision: 'authorized', publishRequest: {requestId: f.current.requestId, taskId: f.current.taskId,
        taskRevision: f.current.taskRevision, runId: f.current.runId, sourceHead: f.current.sourceHead,
        sourceTree: f.current.sourceTree, base: f.current.base, targetBranch: 'main',
        expectedTargetHead: f.current.expectedTargetHead, bindingRevision: f.current.bindingRevision}})
  }
  const combined = {...f.facts, git: {...f.facts.git!, mergedTree: oid('f')}}
  assert.equal((await evaluateDeliveryReadiness(combined)).reason, 'evidence_stale')
  assert.equal((await authorizeDeliveryPublish({...combined, request: value})).decision, 'denied')
  const withHistory = await evaluateDeliveryReadiness({...f.facts, history: {frozenRoles: [], inRework: true}})
  assert.equal(withHistory.mode, 'standard')
  assert.deepEqual(withHistory.requiredRoles, ['review'])
})

test('missing, manual-only, new content/base/criteria/dependency/runtime, red and corrupt machine receipts force standard review', async t => {
  const f = await trustedFast(t)
  const stale = async (facts: DeliveryReadinessInput) => {
    const result = await evaluateDeliveryReadiness(facts)
    assert.equal(result.reason, 'evidence_stale')
    assert.equal(result.mode, 'standard')
    assert.equal(result.route, 'programmatic_merge')
    assert.deepEqual(result.requiredRoles, ['review'])
    assert.deepEqual(result.evidenceReceiptIds, [])
  }
  await stale(f.facts)
  f.store.event('review.recorded', 'manually registered task.verify', f.current.taskId, f.current.runId,
    {passed: true, revision: f.current.sourceHead + '/' + f.current.sourceTree})
  await stale(f.facts)
  const green = await f.run()
  assert.equal(green.outcome, 'passed')
  approve(f.store, request(f.facts, 'fast'))
  assert.equal((await evaluateDeliveryReadiness(f.facts)).route, 'fast_ready')
  await stale({...f.facts, current: {...f.current, sourceHead: oid('e')}})
  // The current Git facts agree with the changed source; only the older receipt is stale.
  writeFileSync(path.join(f.worker, 'docs', 'readme.md'), 'new material\n')
  git(f.worker, ['add', 'docs/readme.md'])
  const newTree = git(f.worker, ['write-tree'])
  assert.notEqual(newTree, f.current.sourceTree)
  await stale({...f.facts, current: {...f.current, sourceTree: newTree},
    git: {...f.facts.git!, deliveryTree: newTree, sourceTree: newTree, mergedTree: newTree}})
  git(f.worker, ['restore', '--source=HEAD', '--staged', '--worktree', '--', 'docs/readme.md'])
  await stale({...f.facts, current: {...f.current, base: oid('f')}, git: {...f.facts.git!, mergeBase: oid('f')}})
  await stale({...f.facts, verification: {...f.verification, acceptance: 'new criteria'}})
  await stale({...f.facts, verification: {...f.verification, runtimeLabel: 'new environment'}})
  writeFileSync(path.join(f.worker, 'fixture.lock'), '2\n')
  await stale(f.facts)
  writeFileSync(path.join(f.worker, 'fixture.lock'), '1\n')
  writeFileSync(f.control, 'fail')
  const red = await f.run()
  assert.equal(red.outcome, 'failed')
  assert.equal(red.exitCode, 7)
  await stale(f.facts)
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, request: request(f.facts, 'fast')}),
    {decision: 'denied', reason: 'evidence_stale'})
  writeFileSync(f.control, 'pass')
  const latest = await f.run()
  assert.equal(latest.outcome, 'passed')
  assert.equal((await evaluateDeliveryReadiness(f.facts)).route, 'fast_ready')
  f.store.db.prepare("UPDATE verification_receipts SET original_payload = original_payload || ' ' WHERE receipt_id = ?").run(latest.receiptId)
  await stale(f.facts)
})

test('standard clean delivery needs only a real current quality PASS and an explicit target CAS', async t => {
  const f = fixture(t)
  const result = await evaluateDeliveryReadiness(f.facts)
  assert.deepEqual(result.requiredRoles, ['review'])
  assert.equal(result.invokeGitAgent, false)
  assert.equal(result.route, 'programmatic_merge')
  const value = request(f.facts, 'standard')
  approve(f.store, value, 'project_supervisor')
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, history: {frozenRoles: []}, request: value}),
    {decision: 'denied', reason: 'role_reviews_required'})
  const child = rolePass(f.store, f.current, 'review')
  const approved = await authorizeDeliveryPublish({...f.facts, request: value})
  assert.equal(approved.decision, 'authorized')
  assert.equal(approved.decision === 'authorized' && approved.publishRequest.expectedTargetHead, f.current.expectedTargetHead)
  const missing = {...f.facts, current: {...f.current, expectedTargetHead: ''}}
  assert.equal((await evaluateDeliveryReadiness(missing)).route, 'blocked')
  assert.equal(recordConditionalMergeGrant(f.store, {...value, expectedTargetHead: ''}, () => 'project_human'), false)
  insertRun(f.store, child, 'new-review-run', f.root, f.current.base)
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, request: value}),
    {decision: 'denied', reason: 'role_reviews_required'})
})

test('six distinct Git integration risks route to consultation, but hard blockers never dispatch', async t => {
  const f = fixture(t)
  const risks = [
    [{mergeTree: 'conflict', mergedTree: undefined}, 'merge_conflict'],
    [{observedTargetHead: oid('f')}, 'target_head_drift'],
    [{targetCount: 2}, 'multiple_targets'],
    [{complexDependencies: true}, 'complex_dependencies'],
    [{protectedChanges: true}, 'protected_changes'],
    [{supervisorRequested: true}, 'supervisor_requested'],
  ] as const
  for (const [gitRisk, trigger] of risks) {
    const decision = await evaluateDeliveryReadiness({...f.facts, git: {...f.facts.git!, ...gitRisk}})
    assert.equal(decision.route, 'git_agent')
    assert.equal(decision.invokeGitAgent, true)
    assert.deepEqual(decision.triggers, [trigger])
    assert.deepEqual(decision.requiredRoles, ['review', 'git'])
  }
  for (const hard of [{targetWorktreeClean: false}, {unsettledPublication: true}, {sourceTree: ''},
    {mergedTree: undefined}, {observedTargetBranch: 'release'}, {targetIdentityVerified: false}]) {
    const blocked = await evaluateDeliveryReadiness({...f.facts, git: {...f.facts.git!, supervisorRequested: true, ...hard}})
    assert.equal(blocked.route, 'blocked')
    assert.equal(blocked.invokeGitAgent, false)
    assert.deepEqual(blocked.requiredRoles, [])
  }
  const value = request(f.facts, 'standard')
  approve(f.store, value)
  rolePass(f.store, f.current, 'review')
  rolePass(f.store, f.current, 'git')
  const drift = {...f.facts, git: {...f.facts.git!, observedTargetHead: oid('f')}}
  assert.deepEqual(await authorizeDeliveryPublish({...drift, request: value}),
    {decision: 'denied', reason: 'git_replan_required'})
  const dirty = {...f.facts, git: {...f.facts.git!, targetWorktreeClean: false}}
  assert.deepEqual(await authorizeDeliveryPublish({...dirty, request: value}), {decision: 'denied', reason: 'git_blocked'})
})

test('strict major changes need human confirmation; key milestone audit is bound to the same fingerprint', async t => {
  const f = fixture(t, 'strict')
  const strict = {majorChange: true, keyMilestone: true}
  const result = await evaluateDeliveryReadiness({...f.facts, strict})
  assert.equal(result.route, 'programmatic_merge')
  assert.deepEqual(result.requiredRoles, ['review'])
  assert.equal(result.requiresHumanConfirmation, true)
  assert.equal(result.requiresIndependentAudit, true)
  const value = request(f.facts, 'strict')
  rolePass(f.store, f.current, 'review')
  approve(f.store, value, 'project_supervisor')
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, strict, request: value}),
    {decision: 'denied', reason: 'human_confirmation_required'})
  const current = {...f.current, requestId: 'human-request'}
  const newer = {...value, requestId: current.requestId}
  approve(f.store, newer)
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, current, strict, request: newer}),
    {decision: 'denied', reason: 'audit_required'})
  const wrongAudit = {...newer, expectedTargetHead: oid('f')}
  assert.deepEqual(await authorizeDeliveryPublish({...f.facts, current, strict: {...strict, passedAudit: wrongAudit}, request: newer}),
    {decision: 'denied', reason: 'audit_required'})
  assert.equal((await authorizeDeliveryPublish({...f.facts, current, strict: {...strict, passedAudit: newer},
    request: newer})).decision, 'authorized')
})

test('legacy default and already-started integration roles stay compatible; M10-F2 is never publish authority', async t => {
  const f = fixture(t)
  const legacy = {...f.facts, policy: undefined}
  const normal = await evaluateDeliveryReadiness(legacy)
  assert.equal(normal.plan, 'legacy')
  assert.equal(normal.mode, 'standard')
  assert.deepEqual(normal.requiredRoles, ['review'])
  assert.deepEqual((await evaluateDeliveryReadiness({...legacy, history: {legacyIntegrate: true}})).requiredRoles, ['review', 'git'])
  assert.deepEqual(deriveRequiredWorkflowRoles({policy: f.facts.policy!, route: 'read_only', frozenRoles: []}),
    {plan: 'frozen', requiredRoles: []})
  const readonly = {...legacy, history: {frozenRoles: []}, worker: {...ordinary, permissionMode: 'read-only', writable: false},
    changedFiles: [], fileCount: 0}
  assert.deepEqual((await evaluateDeliveryReadiness(readonly)).requiredRoles, [])
  assert.equal((await evaluateDeliveryReadiness(readonly)).route, 'read_only')
  const value = request(f.facts, 'standard')
  approve(f.store, value)
  assert.deepEqual(await authorizeDeliveryPublish({...readonly, request: value}), {decision: 'denied', reason: 'read_only'})
  assert.equal((await evaluateDeliveryReadiness({...readonly, changedFiles: change, fileCount: 1})).route, 'blocked')
})

test('durable grant locks request to the original tree/target/mode and only a cleaned journal replay returns a receipt', async t => {
  const f = fixture(t)
  rolePass(f.store, f.current, 'review')
  const value = request(f.facts, 'standard')
  approve(f.store, value)
  const gitHost: GitPublisher = {
    withRepositoryLock: async (_id, work) => work(),
    publish: op => ({kind: 'committed', proof: {operationId: op.operationId, fingerprint: op.fingerprint,
      targetRef: 'refs/heads/' + op.targetBranch, oldRef: op.expectedTargetHead, newRef: oid('e'),
      mergedTree: value.mergedTree, sourceCommit: value.sourceHead, receiptId: 'git-receipt'}}),
    inspectReceipt: () => ({kind: 'unknown'}),
    clearReceipt: () => 'cleared',
  }
  const journal = new PublishJournal(f.store.db, gitHost,
    {recordAcceptance: () => ({acceptedEventId: 1, docJobKey: null})})
  const published = await journal.publish({...f.current, canonicalRepoId: 'fixture-repo'})
  assert.equal(published.outcome, 'operation')
  assert.equal(published.operation.stage, 'cleaned')
  f.close(f.store)
  const reopened = f.open()
  const restarted = {...f.facts, store: reopened}
  assert.deepEqual(await authorizeDeliveryPublish({...restarted, request: value}),
    {decision: 'replay', receiptId: published.operation.operationId})
  for (const changes of [{sourceTree: oid('e')}, {targetBranch: 'release'}, {expectedTargetHead: oid('e')},
    {mode: 'strict' as const}, {policyRevision: 5}, {mergedTree: oid('f')}]) {
    const alternate = {...value, ...changes}
    assert.equal(recordConditionalMergeGrant(reopened, alternate, () => 'project_human'), false)
    assert.deepEqual(await authorizeDeliveryPublish({...restarted, current: {...restarted.current, ...changes}, request: alternate}),
      {decision: 'denied', reason: 'request_mismatch'})
  }
})

test('a pending grant is invalidated by live policy/revision and new Run even if caller has an old preview', async t => {
  const f = fixture(t)
  rolePass(f.store, f.current, 'review')
  const value = request(f.facts, 'standard')
  approve(f.store, value)
  assert.equal((await authorizeDeliveryPublish({...f.facts, request: value})).decision, 'authorized')
  f.store.set('runtimePolicy', {revision: 5, deliveryMode: 'strict'})
  assert.equal((await authorizeDeliveryPublish({...f.facts, request: value})).decision, 'denied')
  f.store.set('runtimePolicy', {revision: 4, deliveryMode: 'standard'})
  insertRun(f.store, f.current.taskId, 'fresh', f.worker, f.current.base)
  assert.equal((await authorizeDeliveryPublish({...f.facts, request: value})).decision, 'denied')
})
