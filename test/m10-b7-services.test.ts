import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Store, now } from '../src/store.ts'
import { migrateTaskFields } from '../src/task-management.ts'
import { checkoutAsync } from '../src/git.ts'
import { initializePublication, recordManagedWorktreeBirth } from '../src/repository-verification.ts'
import { createGitPublishAdapter } from '../src/git-publish-adapter.ts'
import { requestAfterProjectHandshake } from '../src/transport.mjs'
import { Core } from '../src/core.ts'
import {
  executeProjectWorktreeCleanup,
  planProjectWorktreeCleanup,
  readProjectWorktreeState
} from '../src/worktree-cleanup-service.ts'
import { loadProjectBusinessArchitecture } from '../src/business-architecture-service.ts'

let sequence = 0

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe']
  }).trimEnd()
}

async function verifiedProject(t: TestContext, prefix: string) {
  const parent = realpathSync.native(tmpdir())
  const area = mkdtempSync(path.join(parent, prefix))
  assert.equal(path.dirname(realpathSync.native(area)), parent)
  await initializePublication(path.join(area, '项目 Main'))
  return project(t, prefix, area)
}

function project(t: TestContext, prefix: string, prepared?: string) {
  const area = prepared ?? mkdtempSync(path.join(realpathSync.native(tmpdir()), prefix))
  const root = path.join(area, '项目 Main')
  if (!prepared) {
    mkdirSync(root)
    git(root, 'init', '-q', '-b', 'main')
  }
  git(root, 'config', 'user.name', 'AO B7 Test')
  git(root, 'config', 'user.email', 'b7@example.invalid')
  writeFileSync(path.join(root, 'README.md'), 'baseline\n')
  git(root, 'add', '--', 'README.md')
  git(root, 'commit', '-qm', 'base')
  const store = new Store(root)
  t.after(() => {
    try { store.db.close() } catch { /* 已关闭的临时库无需再次释放。 */ }
    assert.equal(path.dirname(realpathSync.native(area)), realpathSync.native(tmpdir()))
    rmSync(area, {recursive: true, force: true, maxRetries: 20, retryDelay: 100})
  })
  return {area, root, store}
}

function addTask(store: Store, id: string, status = 'done', extra: any = {}) {
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    id, extra.title ?? id, '测试工单', '测试通过', 'codex', '[]', status, 0, now(), extra.kind ?? 'worker'
  )
  return store.task(id)
}

function addRun(store: Store, taskId: string, cwd: string, options: any = {}) {
  const suffix = String(++sequence).padStart(4, '0')
  const attemptId = options.attemptId ?? (path.basename(cwd).startsWith('A-') ? path.basename(cwd) : 'A-attempt-' + suffix)
  const runId = options.id ?? 'R-run-' + suffix
  const profile = {id: 'codex', name: 'Codex', adapter: 'codex', permissionMode: 'workspace-write'}
  store.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run(attemptId, taskId, now())
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    runId, taskId, attemptId, options.status ?? 'succeeded', JSON.stringify(profile),
    options.sessionId ?? null, cwd, now(), now()
  )
  store.db.prepare('UPDATE runs SET branch=? WHERE id=?').run('ao/' + attemptId.toLowerCase(), runId)
  return store.run(runId)
}

function commitInWorktree(cwd: string, message: string): string {
  writeFileSync(path.join(cwd, 'independent.txt'), 'not merged\n')
  git(cwd, 'add', '--', 'independent.txt')
  git(cwd, '-c', 'user.name=AO B7 Test', '-c', 'user.email=b7@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '-qm', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=AO B7 Test', '-c', 'user.email=b7@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '-qm', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

function manualWorktree(root: string, name: string, branch: string): string {
  const target = path.join(root, '.ao', 'worktrees', name)
  git(root, 'worktree', 'add', '-q', '-b', branch, '--', target, 'main')
  return target
}

function candidate(plan: Awaited<ReturnType<typeof planProjectWorktreeCleanup>>, file: string) {
  const item = plan.candidates.find(row => path.normalize(row.path) === path.normalize(file))
  assert.ok(item, JSON.stringify(plan.protected))
  return item
}

function reason(plan: Awaited<ReturnType<typeof planProjectWorktreeCleanup>>, file: string, expected: string) {
  const record = plan.protected.find(row => path.normalize(row.path) === path.normalize(file))
  assert.ok(record, JSON.stringify(plan.candidates))
  assert.ok(record.reasons.some(value => value.includes(expected)), JSON.stringify(record))
}

test('cleanup service defaults to dry-run and hard-protects frozen, active, dirty and unarchived trees', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-')

  const safe = await checkoutAsync(root, 'A-safe-1')
  addTask(store, 'T-safe', 'done')
  addRun(store, 'T-safe', safe.cwd)

  const active = await checkoutAsync(root, 'A-active-2')
  addTask(store, 'T-active', 'running')
  addRun(store, 'T-active', active.cwd, {status: 'running'})

  const dirty = await checkoutAsync(root, 'A-dirty-3')
  addTask(store, 'T-dirty', 'done')
  addRun(store, 'T-dirty', dirty.cwd)
  writeFileSync(path.join(dirty.cwd, 'README.md'), 'dirty\n')

  const unarchived = await checkoutAsync(root, 'A-unarchived-4')
  const unarchivedHead = commitInWorktree(unarchived.cwd, 'unmerged delivery')
  addTask(store, 'T-unarchived', 'done')
  addRun(store, 'T-unarchived', unarchived.cwd)

  const frozen = manualWorktree(root, 'integration-p0-core', 'manual/integration-p0-core')
  await recordManagedWorktreeBirth(root, frozen)
  assert.ok(unarchivedHead)

  const state = readProjectWorktreeState(store)
  const frozenState = state.protectedPaths.find(item => path.normalize(item.path) === path.normalize(frozen))
  assert.ok(frozenState, JSON.stringify(state.protectedPaths))
  assert.match(frozenState.reason, /frozen-or-manual-worktree/)
  assert.ok(state.runs.some(run => run.cwd === active.cwd && run.active === true))

  const plan = await planProjectWorktreeCleanup(store)
  assert.equal(plan.ok, true, plan.error)
  assert.deepEqual(plan.candidates.map(row => path.normalize(row.path)), [path.normalize(safe.cwd)])
  reason(plan, active.cwd, 'active-run')
  reason(plan, dirty.cwd, 'dirty-untracked-or-ignored')
  reason(plan, unarchived.cwd, 'unmerged-and-unarchived')
  reason(plan, frozen, 'outside-owned-A-worktrees')

  const confirmation = candidate(plan, safe.cwd)
  for (const options of [undefined, {dryRun: true}, {dryRun: 0 as unknown as boolean}]) {
    assert.deepEqual(await executeProjectWorktreeCleanup(store, [confirmation], options), [
      {id: confirmation.id, path: safe.cwd, status: 'would_remove', reasons: []}
    ])
    assert.equal(existsSync(safe.cwd), true)
  }

  const removed = (await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false}))[0]
  assert.equal(removed.status, 'removed', JSON.stringify(removed))
  assert.equal(existsSync(safe.cwd), false)
  assert.deepEqual((await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false}))[0].reasons, [
    'missing-or-already-removed'
  ])
  assert.equal(existsSync(active.cwd), true)
  assert.equal(existsSync(dirty.cwd), true)
  assert.equal(existsSync(unarchived.cwd), true)
  assert.equal(existsSync(frozen), true)
})

test('cleanup service archives only explicit task.accepted records and rechecks store state before removal', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-archive-')
  const tree = await checkoutAsync(root, 'A-archive-1')
  const head = commitInWorktree(tree.cwd, 'unmerged delivery')
  addTask(store, 'T-archive', 'done', {title: '归档工单'})
  const run = addRun(store, 'T-archive', tree.cwd)

  let plan = await planProjectWorktreeCleanup(store)
  reason(plan, tree.cwd, 'unmerged-and-unarchived')

  const unverifiedArchive = {
    timeoutMs: 12_000,
    archivedDeliveries: [{taskId: 'T-archive', runId: run.id, head}]
  }
  reason(await planProjectWorktreeCleanup(store, unverifiedArchive), tree.cwd, 'unmerged-and-unarchived')

  store.event('task.accepted', '没有代码改动', 'T-archive', run.id, {changed: false, commit: head})
  plan = await planProjectWorktreeCleanup(store)
  reason(plan, tree.cwd, 'unmerged-and-unarchived')

  store.event('task.accepted', '已归档交付', 'T-archive', run.id, {changed: true, commit: head})
  plan = await planProjectWorktreeCleanup(store)
  const confirmation = candidate(plan, tree.cwd)
  assert.equal(confirmation.delivery, 'archived')

  store.markTask('T-archive', 'changes_requested')
  const blocked = (await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false}))[0]
  assert.equal(blocked.status, 'skipped')
  assert.ok(blocked.reasons.some(value => value.startsWith('protected-path: pending-task:changes_requested')),
    JSON.stringify(blocked))
  assert.equal(existsSync(tree.cwd), true)

  store.markTask('T-archive', 'done')
  assert.equal((await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false}))[0].status, 'skipped')
  const refreshed = candidate(await planProjectWorktreeCleanup(store), tree.cwd)
  assert.equal((await executeProjectWorktreeCleanup(store, [refreshed], {dryRun: false}))[0].status, 'removed')
  assert.equal(existsSync(tree.cwd), false)
})

test('cleanup service honors injected live runs and protects pending approvals', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-live-')
  const tree = await checkoutAsync(root, 'A-live-1')
  addTask(store, 'T-live', 'done')
  const run = addRun(store, 'T-live', tree.cwd)

  const livePlan = await planProjectWorktreeCleanup(store, {liveRunIds: [run.id]})
  reason(livePlan, tree.cwd, 'active-run')

  store.db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)').run(run.id, 'req-1', '{}')
  const state = readProjectWorktreeState(store)
  assert.ok(state.protectedPaths.some(item => path.normalize(item.path) === path.normalize(tree.cwd) &&
    item.reason.includes('pending-approval')))
  const approvalPlan = await planProjectWorktreeCleanup(store)
  reason(approvalPlan, tree.cwd, 'protected-path: pending-approval')
  assert.deepEqual(approvalPlan.candidates, [])

  store.db.exec('CREATE TABLE transitions(id TEXT PRIMARY KEY, sourceTaskId TEXT, targetTaskId TEXT, active INTEGER NOT NULL DEFAULT 1)')
  store.db.prepare('INSERT INTO transitions(id,sourceTaskId,targetTaskId,active) VALUES(?,?,?,1)').run('tr-1', 'T-live', null)
  const handoffState = readProjectWorktreeState(store)
  assert.ok(handoffState.protectedPaths.some(item => path.normalize(item.path) === path.normalize(tree.cwd) &&
    item.reason.includes('pending-handoff')))
  reason(await planProjectWorktreeCleanup(store), tree.cwd, 'pending-handoff')
})

test('cleanup service planning and execution ignore injected readState and read the real Store', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-authoritative-')
  const tree = await checkoutAsync(root, 'A-authoritative-1')
  addTask(store, 'T-authoritative', 'done')
  const run = addRun(store, 'T-authoritative', tree.cwd)
  const plan = await planProjectWorktreeCleanup(store)
  const confirmation = candidate(plan, tree.cwd)

  store.db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)').run(run.id, 'req-authoritative', '{}')
  const forged = {
    tasks: [{id: 'T-authoritative', status: 'done'}],
    runs: [{id: run.id, taskId: 'T-authoritative', cwd: tree.cwd, status: 'succeeded'}],
    archivedDeliveries: [],
    protectedPaths: []
  }
  const taskReads = t.mock.method(store, 'tasks')
  const runReads = t.mock.method(store, 'runs')
  const readState = t.mock.fn(() => forged)
  const options = {dryRun: false, readState}
  const protectedPlan = await planProjectWorktreeCleanup(store, options)
  assert.equal(protectedPlan.ok, true, protectedPlan.error)
  reason(protectedPlan, tree.cwd, 'pending-approval')
  assert.deepEqual(protectedPlan.candidates, [])
  assert.equal(taskReads.mock.callCount(), 1)
  assert.equal(runReads.mock.callCount(), 1)

  const outcome = (await executeProjectWorktreeCleanup(store, [confirmation], options))[0]
  assert.ok(taskReads.mock.callCount() > 1 && runReads.mock.callCount() > 1)
  assert.equal(readState.mock.callCount(), 0)
  assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
  assert.ok(outcome.reasons.some(value => value.includes('pending-approval')), JSON.stringify(outcome))
  assert.equal(existsSync(tree.cwd), true)
})

test('cleanup service keeps a one-shot live run iterable active through every item recheck', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-generator-')
  const first = await checkoutAsync(root, 'A-generator-1')
  addTask(store, 'T-generator-1', 'done')
  addRun(store, 'T-generator-1', first.cwd)
  const second = await checkoutAsync(root, 'A-generator-2')
  addTask(store, 'T-generator-2', 'done')
  const liveRun = addRun(store, 'T-generator-2', second.cwd)

  const plan = await planProjectWorktreeCleanup(store)
  const confirmations = [candidate(plan, first.cwd), candidate(plan, second.cwd)]
  function* liveOnce() {
    yield liveRun.id
  }
  const outcomes = await executeProjectWorktreeCleanup(store, confirmations, {dryRun: false, liveRunIds: liveOnce()})
  assert.equal(outcomes[0].status, 'removed', JSON.stringify(outcomes[0]))
  assert.equal(existsSync(first.cwd), false)
  assert.equal(outcomes[1].status, 'skipped', JSON.stringify(outcomes[1]))
  assert.ok(outcomes[1].reasons.some(value => value.includes('active-run')), JSON.stringify(outcomes[1]))
  assert.equal(existsSync(second.cwd), true)
})

test('cleanup service blocks execution when a run becomes active after planning', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-recheck-')
  const tree = await checkoutAsync(root, 'A-recheck-1')
  addTask(store, 'T-recheck', 'done')
  const run = addRun(store, 'T-recheck', tree.cwd)
  const plan = await planProjectWorktreeCleanup(store)
  const confirmation = candidate(plan, tree.cwd)

  store.db.prepare("UPDATE runs SET status='running', updatedAt=? WHERE id=?").run(now(), run.id)
  const outcome = (await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false}))[0]
  assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
  assert.ok(outcome.reasons.some(value => value.includes('active-run')), JSON.stringify(outcome))
  assert.equal(existsSync(tree.cwd), true)
})

test('cleanup service refuses removal when the handoff or workflow configuration cannot be read', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-fail-closed-')
  const tree = await checkoutAsync(root, 'A-fail-closed-1')
  addTask(store, 'T-fail-closed', 'done')
  addRun(store, 'T-fail-closed', tree.cwd)
  const plan = await planProjectWorktreeCleanup(store)
  const confirmation = candidate(plan, tree.cwd)

  // 表存在但缺少查询所需列，模拟读取执行失败；不能当成空交接清单放行。
  store.db.exec('CREATE TABLE transitions(id TEXT PRIMARY KEY)')
  const assertUnavailable = async (error: RegExp) => {
    assert.throws(() => readProjectWorktreeState(store), error)
    const broken = await planProjectWorktreeCleanup(store)
    assert.equal(broken.ok, false)
    assert.match(broken.error, error)
    assert.deepEqual(broken.candidates, [])
    const outcome = (await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false}))[0]
    assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
    assert.ok(outcome.reasons.includes('verification-unavailable'), JSON.stringify(outcome))
    assert.equal(existsSync(tree.cwd), true)
  }
  await assertUnavailable(/无法核实transitions状态/)
  store.db.exec('DROP TABLE transitions; ALTER TABLE config RENAME TO original_config')
  await assertUnavailable(/无法核实config状态/)
  store.db.exec('CREATE TABLE config(key TEXT PRIMARY KEY)')
  await assertUnavailable(/无法核实config状态/)
})

test('cleanup service protects every worktree of a cancelled source until its linked children finish', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-workflow-')
  migrateTaskFields(store)
  const source = await checkoutAsync(root, 'A-workflow-source-1')
  const older = await checkoutAsync(root, 'A-workflow-older-2')
  const parent = await checkoutAsync(root, 'A-workflow-parent-3')
  const direct = await checkoutAsync(root, 'A-workflow-direct-4')
  addTask(store, 'T-workflow-source', 'cancelled')
  addTask(store, 'T-workflow-parent', 'cancelled')
  addTask(store, 'T-workflow-direct', 'cancelled')
  addRun(store, 'T-workflow-source', older.cwd)
  const sourceRun = addRun(store, 'T-workflow-source', source.cwd, {status: 'succeeded'})
  assert.equal(sourceRun.sessionId, null)
  addRun(store, 'T-workflow-parent', parent.cwd)
  addRun(store, 'T-workflow-direct', direct.cwd)

  const files = [source.cwd, older.cwd, parent.cwd, direct.cwd]
  const initial = await planProjectWorktreeCleanup(store)
  const confirmations = files.map(file => candidate(initial, file))

  addTask(store, 'T-repair', 'queued')
  store.set('workflow.source.T-repair', {taskId: 'T-workflow-source', runId: sourceRun.id, revision: 'review-revision'})
  addTask(store, 'T-role', 'waiting', {kind: 'review'})
  store.db.prepare('UPDATE tasks SET parentId=? WHERE id=?').run('T-workflow-parent', 'T-role')
  store.set('workflow.base.T-role', {start: parent.base, base: parent.base})
  addTask(store, 'T-other-repair', 'paused')
  store.db.prepare('UPDATE tasks SET sourceTaskId=? WHERE id=?').run('T-workflow-direct', 'T-other-repair')

  const plan = await planProjectWorktreeCleanup(store)
  assert.equal(plan.ok, true, plan.error)
  assert.deepEqual(plan.candidates, [])
  for (const file of files) reason(plan, file, 'pending-workflow-source')
  const outcomes = await executeProjectWorktreeCleanup(store, confirmations, {dryRun: false})
  assert.equal(outcomes.length, files.length)
  for (const outcome of outcomes) {
    assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
    assert.ok(outcome.reasons.some(value => value.includes('pending-workflow-source')), JSON.stringify(outcome))
  }
  for (const file of files) assert.equal(existsSync(file), true)

  store.markTask('T-repair', 'done')
  store.markTask('T-role', 'cancelled')
  store.markTask('T-other-repair', 'superseded')
  const completedPlan = await planProjectWorktreeCleanup(store)
  for (const file of files) candidate(completedPlan, file)

  addTask(store, 'T-unresolved', 'blocked')
  store.set('workflow.base.T-unresolved', {start: source.base, base: source.base})
  const unresolvedPlan = await planProjectWorktreeCleanup(store)
  assert.equal(unresolvedPlan.ok, false)
  assert.match(unresolvedPlan.error, /无法核实继承快照来源：workflow\.base\.T-unresolved/)
  assert.deepEqual(unresolvedPlan.candidates, [])
})

test('business architecture service reports missing config without touching the modules table', {timeout: 120_000}, async t => {
  const {store} = project(t, 'ao-b7-business-missing-')
  const sentinel = {routing: {enabled: true, revision: 7}}
  store.set('modules', sentinel)
  addTask(store, 'T-real', 'done', {title: '真实工单'})

  const result = await loadProjectBusinessArchitecture(store)
  assert.equal(result.configured, false)
  assert.equal(result.configStatus, 'missing')
  assert.equal(result.graph.source, 'fallback')
  assert.equal(result.graph.summary.evidenceStatus, 'unknown')
  assert.ok(result.unknownReasons.some(value => value.includes('business-architecture.json')))
  assert.deepEqual(store.get('modules'), sentinel)
})

test('business architecture service builds four-level links from config, tasks, imports and accepted commits', {timeout: 120_000}, async t => {
  const {root, store} = project(t, 'ao-b7-business-')
  mkdirSync(path.join(root, 'src', 'app'), {recursive: true})
  mkdirSync(path.join(root, 'src', 'lib'), {recursive: true})
  writeFileSync(path.join(root, 'src', 'app', 'main.ts'),
    "import { value } from '../lib/value.ts'\nexport const app = value\n")
  writeFileSync(path.join(root, 'src', 'lib', 'value.ts'), 'export const value = 1\n')
  git(root, 'add', '--', 'src/app/main.ts', 'src/lib/value.ts')
  git(root, '-c', 'user.name=AO B7 Test', '-c', 'user.email=b7@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '-qm', '[T-app-1] 应用接入依赖')
  const accepted = git(root, 'rev-parse', 'HEAD')

  mkdirSync(path.join(root, 'docs'), {recursive: true})
  const configPath = path.join(root, 'docs', 'business-architecture.json')
  const definition = {
    config: {
      version: 1,
      modules: [
        {id: 'app', name: '应用', paths: ['src/app'], declaredDependencies: ['lib']},
        {id: 'lib', name: '基础库', paths: ['src/lib'], declaredDependencies: []},
        {id: 'empty', name: '缺证据模块', paths: ['src/empty'], declaredDependencies: []}
      ]
    }
  }
  writeFileSync(configPath, JSON.stringify(definition))
  writeFileSync(path.join(root, 'docs', 'milestone-acceptance.json'), JSON.stringify({
    version: 1,
    targetBranch: 'main',
    milestones: {M01: {taskIds: ['T-app-1'], commits: [accepted]}}
  }))

  const sentinel = {review: {enabled: false, revision: 3}}
  store.set('modules', sentinel)
  addTask(store, 'T-app-1', 'done', {title: '应用工单'})
  store.event('task.accepted', '验收应用改动', 'T-app-1', 'R-app-1', {
    changed: true, commit: accepted, merged: accepted, projectCommit: accepted
  })

  const result = await loadProjectBusinessArchitecture(store)
  assert.equal(result.configured, true)
  assert.equal(result.configStatus, 'loaded')
  assert.equal(result.configError, null)
  assert.equal(result.sources.milestoneCommits, 1)
  assert.equal(result.sources.storedAcceptedCommits, 1)

  const app = result.graph.modules.find(module => module.id === 'app')
  const lib = result.graph.modules.find(module => module.id === 'lib')
  const empty = result.graph.modules.find(module => module.id === 'empty')
  assert.ok(app && lib && empty)
  assert.deepEqual(app.sourcePaths, ['src/app/main.ts'])
  assert.deepEqual(app.observedDependencies, [{
    moduleId: 'lib', evidence: [{path: 'src/app/main.ts', line: 1, targetPath: 'src/lib/value.ts'}]
  }])
  assert.deepEqual(app.tasks, [{id: 'T-app-1', title: '应用工单', status: 'done'}])
  assert.deepEqual(app.acceptedCommits, [{
    sha: accepted, taskIds: ['T-app-1'], paths: ['src/app/main.ts'], declaredModule: false
  }])
  assert.deepEqual(lib.acceptedCommits.map(record => record.paths), [['src/lib/value.ts']])
  assert.deepEqual(empty.sourcePaths, [])
  assert.equal(empty.evidenceStatus, 'unknown')
  assert.ok(empty.unknownReasons.some(value => value.includes('没有命中')))
  assert.ok(result.graph.edges.some(edge => edge.kind === 'observed' && edge.from === 'app' && edge.to === 'lib'))
  assert.deepEqual(store.get('modules'), sentinel)

  assert.equal(app.evidenceStatus, 'verified', JSON.stringify(app.unknownReasons))
  const missingPaths = ['src/absent-source.ts', 'src/missing/**/*.ts']
  const localFile = 'src/worktree-only.ts'
  const existingGlob = 'src/app/*.ts'
  writeFileSync(path.join(root, localFile), 'export const local = true\n')
  renameSync(path.join(root, 'src/lib/value.ts'), path.join(root, 'src/lib/local.ts'))
  definition.config.modules[0].paths.push(...missingPaths, localFile, existingGlob)
  definition.config.modules[1].paths = ['src/lib/*.ts']
  writeFileSync(configPath, JSON.stringify(definition))
  const partial = await loadProjectBusinessArchitecture(store)
  const partialApp = partial.graph.modules.find(module => module.id === 'app')
  const partialLib = partial.graph.modules.find(module => module.id === 'lib')
  assert.ok(partialApp && partialLib)
  assert.equal(partial.configStatus, 'loaded')
  assert.deepEqual(partialApp.sourcePaths, app.sourcePaths)
  assert.equal(partialApp.evidenceStatus, 'partial')
  for (const missing of missingPaths) {
    assert.ok(partialApp.unknownReasons.some(value => value.includes(missing)), JSON.stringify(partialApp))
    assert.ok(partial.graph.summary.unknownReasons.some(value => value.includes(missing)))
  }
  assert.ok(partialApp.unknownReasons.some(value => value.includes('HEAD') && value.includes(localFile)))
  assert.ok(!partialApp.unknownReasons.some(value => value.includes(existingGlob)))
  assert.deepEqual(partialLib.sourcePaths, ['src/lib/value.ts'])
  assert.ok(partialLib.unknownReasons.some(value => value.includes('HEAD') && value.includes('src/lib/*.ts')))
  assert.notEqual(partialLib.evidenceStatus, 'verified')
})

test('business architecture links legacy accepted events with verified file changes', {timeout: 120_000}, async t => {
  const {root, store} = project(t, 'ao-b7-business-legacy-')
  mkdirSync(path.join(root, 'src'))
  writeFileSync(path.join(root, 'src', 'legacy.ts'), 'export const legacy = true\n')
  git(root, 'add', '--', 'src/legacy.ts')
  git(root, '-c', 'commit.gpgSign=false', 'commit', '-qm', 'legacy delivery')
  const accepted = git(root, 'rev-parse', 'HEAD')
  git(root, '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'empty delivery')
  const empty = git(root, 'rev-parse', 'HEAD')
  const unreachable = git(root, '-c', 'commit.gpgSign=false', 'commit-tree', accepted + '^{tree}', '-m', 'unreachable delivery')

  mkdirSync(path.join(root, 'docs'))
  writeFileSync(path.join(root, 'docs', 'business-architecture.json'), JSON.stringify({
    version: 1,
    modules: [{id: 'legacy', name: '旧版交付', paths: ['src/legacy.ts'], declaredDependencies: []}]
  }))
  for (const [taskId, data] of [
    ['T-legacy-merged', {merged: accepted}],
    ['T-legacy-commit', {commit: accepted}],
    ['T-no-change', {changed: false, merged: accepted}],
    ['T-empty', {commit: empty}],
    ['T-unreachable', {commit: unreachable}]
  ] as const) {
    addTask(store, taskId)
    store.event('task.accepted', '验收交付', taskId, null, data)
  }

  const result = await loadProjectBusinessArchitecture(store)
  const [module] = result.graph.modules
  assert.deepEqual(module.acceptedCommits, [{
    sha: accepted, taskIds: [], paths: ['src/legacy.ts'], declaredModule: false
  }])
  assert.deepEqual(module.tasks.map(task => task.id), [])
  assert.deepEqual(result.historicalAttributions, [
    {sha: accepted, taskId: 'T-legacy-merged', runId: null},
    {sha: accepted, taskId: 'T-legacy-commit', runId: null}
  ])
  assert.ok(result.graph.summary.unknownReasons.some(reason => reason.includes(unreachable)))
})

test('business architecture service keeps main-side files from a reverse merge out of the branch task', {timeout: 120_000}, async t => {
  const {root, store} = project(t, 'ao-b7-business-reverse-merge-')
  mkdirSync(path.join(root, 'src'), {recursive: true})
  writeFileSync(path.join(root, 'src', 'core.ts'), 'export const core = 1\n')
  commitAll(root, 'core baseline')
  git(root, 'checkout', '-q', '-b', 'ao/a-reverse-merge')
  mkdirSync(path.join(root, 'src', 'feature'), {recursive: true})
  writeFileSync(path.join(root, 'src', 'feature', 'value.ts'), 'export const value = 1\n')
  commitAll(root, '[T-feature] 功能改动')
  git(root, 'checkout', '-q', 'main')
  writeFileSync(path.join(root, 'src', 'core.ts'), 'export const core = 2\n')
  commitAll(root, 'main 侧核心改动')
  git(root, 'checkout', '-q', 'ao/a-reverse-merge')
  git(root, '-c', 'user.name=AO B7 Test', '-c', 'user.email=b7@example.invalid', '-c', 'commit.gpgSign=false',
    'merge', '--no-ff', '-m', "Merge branch 'main' into ao/a-reverse-merge", 'main')
  const merge = git(root, 'rev-parse', 'HEAD')

  mkdirSync(path.join(root, 'docs'), {recursive: true})
  writeFileSync(path.join(root, 'docs', 'business-architecture.json'), JSON.stringify({
    config: {
      version: 1,
      modules: [
        {id: 'core', name: '核心', paths: ['src/core.ts'], declaredDependencies: []},
        {id: 'feature', name: '功能', paths: ['src/feature'], declaredDependencies: []}
      ]
    }
  }))
  writeFileSync(path.join(root, 'docs', 'milestone-acceptance.json'), JSON.stringify({
    version: 1,
    targetBranch: 'main',
    milestones: {M08: {taskIds: ['T-feature'], commits: [merge]}}
  }))
  addTask(store, 'T-feature', 'done', {title: '功能工单'})

  const result = await loadProjectBusinessArchitecture(store)
  const core = result.graph.modules.find(module => module.id === 'core')
  const feature = result.graph.modules.find(module => module.id === 'feature')
  assert.ok(core && feature)
  const accepted = core.acceptedCommits.find(record => record.sha === merge)
  assert.ok(accepted, JSON.stringify(core.acceptedCommits))
  assert.deepEqual(accepted.taskIds, [])
  assert.deepEqual(core.tasks, [])
  assert.deepEqual(feature.tasks, [])
  assert.ok(result.unknownReasons.some(value => value.includes('没有可核实的工单记录')), JSON.stringify(result.unknownReasons))
})

test('business architecture service does not inherit a parent task id for a single-parent commit', {timeout: 120_000}, async t => {
  const {root, store} = project(t, 'ao-b7-business-single-parent-')
  mkdirSync(path.join(root, 'src', 'feature'), {recursive: true})
  writeFileSync(path.join(root, 'src', 'feature', 'a.ts'), 'export const a = 1\n')
  commitAll(root, '[T-parent] 建立功能')
  writeFileSync(path.join(root, 'src', 'feature', 'b.ts'), 'export const b = 2\n')
  const child = commitAll(root, '补充功能文件')

  mkdirSync(path.join(root, 'docs'), {recursive: true})
  writeFileSync(path.join(root, 'docs', 'business-architecture.json'), JSON.stringify({
    config: {
      version: 1,
      modules: [
        {id: 'feature', name: '功能', paths: ['src/feature'], declaredDependencies: []}
      ]
    }
  }))
  writeFileSync(path.join(root, 'docs', 'milestone-acceptance.json'), JSON.stringify({
    version: 1,
    targetBranch: 'main',
    milestones: {M08: {taskIds: ['T-parent'], commits: [child]}}
  }))
  addTask(store, 'T-parent', 'done', {title: '父工单'})

  const result = await loadProjectBusinessArchitecture(store)
  const feature = result.graph.modules.find(module => module.id === 'feature')
  assert.ok(feature)
  const accepted = feature.acceptedCommits.find(record => record.sha === child)
  assert.ok(accepted, JSON.stringify(feature.acceptedCommits))
  assert.deepEqual(accepted.taskIds, [])
  assert.deepEqual(feature.tasks, [])
  assert.ok(result.unknownReasons.some(value => value.includes('没有可核实的工单记录')), JSON.stringify(result.unknownReasons))
})

test('AO business architecture config maps real modules, imports and reachable accepted commits', {timeout: 120_000}, async t => {
  const {store} = project(t, 'ao-b7-real-')
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const result = await loadProjectBusinessArchitecture(store, {root: repoRoot})

  assert.equal(result.configStatus, 'loaded')
  assert.equal(result.configured, true)
  assert.equal(result.configError, null)
  assert.ok(result.graph.modules.length >= 6)
  for (const module of result.graph.modules) {
    assert.ok(module.sourcePaths.length > 0, `${module.id} 没有映射到真实源码`)
    for (const file of module.paths) {
      assert.ok(!path.isAbsolute(file), JSON.stringify({module: module.id, file}))
      assert.ok(!file.split('/').includes('..'), JSON.stringify({module: module.id, file}))
    }
  }
  assert.ok(result.graph.edges.some(edge => edge.kind === 'observed' && Array.isArray(edge.evidence) &&
    edge.evidence.length > 0))
  const commits = result.graph.modules.flatMap(module => module.acceptedCommits)
  assert.ok(commits.length > 0)
  assert.ok(commits.some(record => /^[0-9a-f]{40}$/.test(record.sha)))
  assert.ok(result.graph.modules.some(module => module.tasks.some(task => /^T-/.test(task.id))))
  const orchestration = result.graph.modules.find(module => module.id === 'orchestration')
  assert.ok(orchestration)
  assert.ok(orchestration.sourcePaths.includes('src/core.ts'))
  assert.ok(result.graph.edges.some(edge => edge.from === 'orchestration' && edge.kind === 'observed'))
})

test('cleanup service protects cancelled task worktrees that Core.resume can still continue', {timeout: 120_000}, async t => {
  const {root, store} = await verifiedProject(t, 'ao-b7-cleanup-resume-')
  const cancelledTree = await checkoutAsync(root, 'A-resume-cancelled-1')
  addTask(store, 'T-resume-cancelled', 'cancelled')
  addRun(store, 'T-resume-cancelled', cancelledTree.cwd, {status: 'cancelled', sessionId: 'session-cancelled'})

  const succeededTree = await checkoutAsync(root, 'A-resume-succeeded-2')
  addTask(store, 'T-resume-succeeded', 'cancelled')
  addRun(store, 'T-resume-succeeded', succeededTree.cwd, {status: 'succeeded', sessionId: 'session-succeeded'})

  // 先在写入 sessionId 前取得可删确认，验证执行入口会在实时复核中拦截。
  const recheckTree = await checkoutAsync(root, 'A-resume-recheck-3')
  addTask(store, 'T-resume-recheck', 'cancelled')
  const recheckRun = addRun(store, 'T-resume-recheck', recheckTree.cwd, {status: 'cancelled'})
  const confirmation = candidate(await planProjectWorktreeCleanup(store), recheckTree.cwd)
  store.db.prepare('UPDATE runs SET sessionId=?, updatedAt=? WHERE id=?').run('session-recheck', now(), recheckRun.id)

  const plan = await planProjectWorktreeCleanup(store)
  assert.equal(plan.ok, true, plan.error)
  assert.deepEqual(plan.candidates, [])
  reason(plan, cancelledTree.cwd, 'protected-path: resumable-session')
  reason(plan, succeededTree.cwd, 'protected-path: resumable-session')
  reason(plan, recheckTree.cwd, 'protected-path: resumable-session')

  const outcomes = await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false})
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].status, 'skipped', JSON.stringify(outcomes[0]))
  assert.ok(outcomes[0].reasons.some(value => value.includes('resumable-session')), JSON.stringify(outcomes[0]))
  for (const file of [cancelledTree.cwd, succeededTree.cwd, recheckTree.cwd]) {
    assert.equal(existsSync(file), true)
  }
})

test('business architecture keeps reachable commit attribution when a batch also lists a missing SHA', {timeout: 120_000}, async t => {
  const {root, store} = project(t, 'ao-b7-business-mixed-')
  mkdirSync(path.join(root, 'src', 'mixed'), {recursive: true})
  writeFileSync(path.join(root, 'src', 'mixed', 'value.ts'), 'export const value = 1\n')
  git(root, 'add', '--', 'src/mixed/value.ts')
  git(root, '-c', 'user.name=AO B7 Test', '-c', 'user.email=b7@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '-qm', '[T-mixed] 混批验收')
  const reachable = git(root, 'rev-parse', 'HEAD')
  const missing = '0123456789abcdef0123456789abcdef01234567'
  assert.throws(() => git(root, 'cat-file', '-e', missing + '^{commit}'))

  mkdirSync(path.join(root, 'docs'), {recursive: true})
  writeFileSync(path.join(root, 'docs', 'business-architecture.json'), JSON.stringify({
    config: {
      version: 1,
      modules: [{id: 'mixed', name: '混批模块', paths: ['src/mixed'], declaredDependencies: []}]
    }
  }))
  writeFileSync(path.join(root, 'docs', 'milestone-acceptance.json'), JSON.stringify({
    version: 1,
    targetBranch: 'main',
    milestones: {M06: {taskIds: ['T-mixed'], commits: [reachable, missing]}}
  }))
  addTask(store, 'T-mixed', 'done', {title: '混批工单'})

  const result = await loadProjectBusinessArchitecture(store)
  const module = result.graph.modules.find(item => item.id === 'mixed')
  assert.ok(module)
  const accepted = module.acceptedCommits.find(record => record.sha === reachable)
  assert.ok(accepted, JSON.stringify(module.acceptedCommits))
  assert.deepEqual(accepted.taskIds, ['T-mixed'])
  assert.deepEqual(module.tasks, [{id: 'T-mixed', title: '混批工单', status: 'done'}])
  assert.ok(result.unknownReasons.some(value => value.includes('无法读取验收提交 ' + missing.slice(0, 12))),
    JSON.stringify(result.unknownReasons))
  assert.ok(result.graph.summary.unknownReasons.some(value => value.includes(missing)),
    JSON.stringify(result.graph.summary.unknownReasons))
  assert.ok(!result.unknownReasons.some(value => value.includes('无法读取验收提交 ' + reachable.slice(0, 12))),
    JSON.stringify(result.unknownReasons))
  assert.ok(!module.acceptedCommits.some(record => record.sha === missing))
})

test('B04-1/2 Core: dispatch during confirmation, SQL lag, pending request and shared Git barriers block removal',
  async t => {
    const {root, store: initial} = await verifiedProject(t, 'b04-a-')
    initial.db.close()
    const core = new Core(root)
    const store = core.store
    try {
      const tree = await checkoutAsync(root, 'A-proof')
      addTask(store, 'T-proof')
      const run = addRun(store, 'T-proof', tree.cwd)
      const plan = () => core.request('worktree.cleanup.plan', {limit: 2, offset: 0})
      const confirmation = candidate(await plan(), tree.cwd)
      const params = {confirmations: [confirmation], dryRun: false}
      const apply = () => core.request('worktree.cleanup.execute', params)
      const preserved = async (expected: RegExp) => {
        const [item] = await apply()
        assert.equal(item.status, 'skipped')
        assert.match(item.reasons.join(' '), expected)
        assert.ok(existsSync(path.join(tree.cwd, 'README.md')))
      }
      await core.request('policy.save', {strictSupervisorBinding: true, expectedRevision: 0})
      await assert.rejects(core.request('worktree.cleanup.execute', params, {codexThreadId: 'not-bound'}))
      await core.request('policy.save', {strictSupervisorBinding: false, expectedRevision: 1})
      await assert.rejects(core.request('worktree.cleanup.execute', {...params, confirmations: []}), /非空/)
      await assert.rejects(core.request('worktree.cleanup.execute', {...params, confirmations: [confirmation, confirmation]}), /重复/)
      assert.equal((await core.request('worktree.cleanup.execute', {confirmations: [confirmation]}))[0].status, 'would_remove')
      assert.ok(existsSync(tree.cwd))
      const forged = {...confirmation, fingerprint: '0'.repeat(64)}
      assert.equal((await core.request('worktree.cleanup.execute', {...params, confirmations: [forged]}))[0].status, 'skipped')
      assert.ok(existsSync(tree.cwd))

      // A resumed attempt acquired the path after selection. A second run,
      // even if the first one is still terminal, makes ownership ambiguous.
      const inFlight = apply()
      store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,startedAt,updatedAt)
        SELECT 'R-resumed',taskId,attemptId,'running',profile,cwd,branch,startedAt,updatedAt FROM runs WHERE id=?`).run(run.id)
      assert.equal((await inFlight)[0].status, 'skipped')
      assert.ok(existsSync(tree.cwd))
      store.db.prepare('DELETE FROM runs WHERE id=?').run('R-resumed')

      const head = git(root, 'rev-parse', 'HEAD')
      store.db.prepare(`INSERT INTO publish_operations(operationId,requestId,deliveryKey,fingerprint,canonicalRepoId,
        projectId,taskId,taskRevision,runId,sourceHead,sourceTree,base,targetBranch,expectedTargetHead,
        bindingRevision,stage,createdAt,updatedAt) VALUES ('op','req','key','digest',?,?,?,1,?,?,?,?, 'main',?,
        1,'git_committed',?,?)`).run(root, root, run.taskId, run.id, head, git(root, 'rev-parse', 'HEAD^{tree}'),
          head, head, now(), now())
      reason(await plan(), tree.cwd, 'pending-publish-operation')
      await preserved(/pending-publish-operation/)
      store.db.exec("UPDATE publish_operations SET stage='cleaned'; INSERT INTO publish_requests VALUES('req','digest',NULL)")
      reason(await plan(), tree.cwd, 'pending-publish-request')
      await preserved(/pending-publish-request/)
      store.db.exec("UPDATE publish_requests SET operationId='op'")
      for (const ref of ['refs/ao/publish-barrier', 'refs/ao/publish-receipts/' + 'a'.repeat(64), 'refs/ao/publish/pending']) {
        git(root, 'update-ref', ref, head)
        reason(await plan(), tree.cwd, 'shared-publish')
        await preserved(/shared-publish/)
        git(root, 'update-ref', '-d', ref, head)
      }
      assert.equal((await apply())[0].status, 'removed')
      assert.equal(existsSync(tree.cwd), false)
    } finally {
      const idle = new Promise<void>(resolve => { core.onIdleClose = resolve })
      await core.request('shutdown', {mode: 'stop'})
      await idle
      store.db.close()
    }
  })

test('B04-3: changed historical acceptance is not a delivery after revision and replacement Run', async t => {
  const {root, store} = await verifiedProject(t, 'b04-h-')
  const tree = await checkoutAsync(root, 'A-history')
  addTask(store, 'T-history')
  const run = addRun(store, 'T-history', tree.cwd)
  const confirmation = candidate(await planProjectWorktreeCleanup(store), tree.cwd)
  const head = commitInWorktree(tree.cwd, 'past publication')
  store.event('task.accepted', '历史补记', run.taskId, run.id, {changed: true, historicalOnly: true, commit: head})
  store.db.exec("UPDATE tasks SET revision=revision+1 WHERE id='T-history'")
  addRun(store, run.taskId, root)
  assert.deepEqual(readProjectWorktreeState(store).archivedDeliveries, [])
  reason(await planProjectWorktreeCleanup(store), tree.cwd, 'unmerged-and-unarchived')
  const [item] = await executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false})
  assert.equal(item.status, 'skipped')
  assert.ok(item.reasons.includes('unmerged-and-unarchived'))
  assert.ok(existsSync(path.join(tree.cwd, 'independent.txt')))
})

test('B04-4: held repository verification lease and missing credential both preserve the exact confirmed tree', async t => {
  const {root, store} = await verifiedProject(t, 'b04-g-')
  const tree = await checkoutAsync(root, 'A-legacy')
  addTask(store, 'T-legacy')
  addRun(store, 'T-legacy', tree.cwd)
  const confirmation = candidate(await planProjectWorktreeCleanup(store), tree.cwd)
  const apply = () => executeProjectWorktreeCleanup(store, [confirmation], {dryRun: false})
  const adapter = createGitPublishAdapter({repoRoot: root})
  await adapter.withRepositoryLock((await adapter.locateRepository()).key, async () => {
    const [item] = await apply()
    assert.equal(item.status, 'skipped')
    assert.ok(item.reasons.includes('repository-or-dispatcher-busy'))
    assert.ok(existsSync(tree.cwd))
  })
  const receipt = path.join(root, '.git', 'ao-verification.json')
  renameSync(receipt, receipt + '.held')
  reason(await planProjectWorktreeCleanup(store), tree.cwd, 'needs_manual_verification')
  const [missing] = await apply()
  assert.equal(missing.status, 'skipped')
  assert.match(missing.reasons.join(' '), /needs_manual_verification/)
  git(root, 'update-ref', 'refs/ao/publish/pending', git(root, 'rev-parse', 'HEAD'))
  const combined = await planProjectWorktreeCleanup(store)
  reason(combined, tree.cwd, 'needs_manual_verification')
  reason(combined, tree.cwd, 'shared-publish')
  assert.deepEqual(combined.candidates, [])
  assert.ok(existsSync(path.join(tree.cwd, 'README.md')))
})

test('cleanup: paginated background enumeration is cancellable; legacy transport never receives execute', async t => {
  const {root, store} = await verifiedProject(t, 'b04-p-')
  const tree = await checkoutAsync(root, 'A-page')
  addTask(store, 'T-page')
  addRun(store, 'T-page', tree.cwd)
  const abort = new AbortController()
  const pending = planProjectWorktreeCleanup(store, {signal: abort.signal})
  setImmediate(() => abort.abort())
  await assert.rejects(pending, {name: 'AbortError'})
  const first = await planProjectWorktreeCleanup(store, {limit: 1})
  assert.equal(first.publicationLease, 'unknown-until-execute')
  assert.deepEqual(first.page, {offset: 0, limit: 1, total: 2, nextOffset: 1})
  reason(first, root, 'primary-worktree')
  assert.deepEqual(first.candidates, [])
  const second = await planProjectWorktreeCleanup(store, {limit: 1, offset: first.page!.nextOffset!})
  assert.equal(second.page!.nextOffset, null)
  const value = candidate(second, tree.cwd)
  const sent: string[] = []
  const send = async (method: string) => { sent.push(method); return {root, version: 1} }
  await assert.rejects(requestAfterProjectHandshake(root, 'worktree.cleanup.plan', {}, 3000, send),
    {code: 'AO_PROTOCOL_VERSION'})
  assert.deepEqual(sent, ['ping'])
  sent.length = 0
  await assert.rejects(requestAfterProjectHandshake(root, 'worktree.cleanup.execute',
    {dryRun: false, confirmations: [value]}, 3000, send), {code: 'AO_PROTOCOL_VERSION'})
  assert.deepEqual(sent, ['ping'])
  const verifiedSent: string[] = []
  const verifiedSend = async (method: string) => {
    verifiedSent.push(method)
    return {root, version: 1, enabledFeatures: ['repository.verification-v1']}
  }
  await requestAfterProjectHandshake(root, 'worktree.cleanup.plan', {}, 3000, verifiedSend)
  assert.deepEqual(verifiedSent, ['ping', 'worktree.cleanup.plan'])
  assert.ok(existsSync(tree.cwd))
})
