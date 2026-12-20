import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import test, {type TestContext} from 'node:test'
import {Store} from '../src/store.ts'
import {git, type GitRun} from '../src/git.ts'
import {gitAsync} from '../src/git-async.ts'
import {migrateTaskFields} from '../src/task-management.ts'
import {captureWorkflowBase, captureWorkflowBaseAsync} from '../src/workflow-git.ts'
import {WorkflowRunner, type InheritedWorkflowRun, type WorkflowCorePorts} from '../src/workflow-runner.ts'
import {collectTrustedVerificationEvidence, evaluatePreflightFastGate,
  type TrustedVerificationInput, type TestSuggestion} from '../src/quality-preflight.ts'
import {resolveEffectiveDeliveryPolicy, type DeliveryRevision, type FastGateFacts} from '../src/delivery-policy.ts'
import {formatVerificationCommand, runDirectedVerification} from '../src/verification-runner.ts'

async function fixture(t: TestContext) {
  const temp = await mkdtemp(path.join(tmpdir(), 'b2-'))
  let store: Store | undefined
  t.after(async () => {
    try { if (store?.db.isOpen) store.db.close() }
    finally {
      await rm(temp, {recursive: true, force: true, maxRetries: 8, retryDelay: 40})
      await assert.rejects(lstat(temp), {code: 'ENOENT'})
    }
  })
  const root = path.join(temp, 'r')
  await mkdir(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Workflow Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  await writeFile(path.join(root, 'note'), 'initial\n')
  await writeFile(path.join(root, '.gitattributes'), 'slow.txt filter=fixture\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'seed'])
  store = new Store(root)
  migrateTaskFields(store)
  return {temp, root, store}
}

async function checkout(f: Awaited<ReturnType<typeof fixture>>) {
  const cwd = path.join(f.temp, 'w')
  const base = git(f.root, ['rev-parse', 'HEAD'])
  git(f.root, ['worktree', 'add', '-b', 'fixture-work', cwd, base])
  return {cwd, base, branch: 'fixture-work', attemptId: 'attempt-1', target: 'main'} satisfies GitRun
}

const quote = (value: string) => "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
async function installFilter(f: Awaited<ReturnType<typeof fixture>>, run: GitRun) {
  const filter = path.join(f.temp, 'filter.cjs')
  const began = path.join(f.temp, 'started')
  await writeFile(filter, [
    "const fs = require('node:fs')",
    "const data = fs.readFileSync(0)",
    "fs.writeFileSync(process.argv[2], '')",
    "setTimeout(() => process.stdout.write(data), 500)"
  ].join('\n'))
  git(f.root, ['config', 'filter.fixture.clean', [process.execPath, filter, began].map(quote).join(' ')])
  git(f.root, ['config', 'filter.fixture.required', 'true'])
  await writeFile(path.join(run.cwd, 'slow.txt'), 'slow freeze fixture\n')
  return began
}

test('async freeze matches the legacy tree and immutable ref, and yields during a slow Git add', async t => {
  const f = await fixture(t)
  const run = await checkout(f)
  const began = await installFilter(f, run)
  const envKeys = ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE']
  const prior = envKeys.map(key => process.env[key])
  for (const key of envKeys) process.env[key] = '2026-01-01T00:00:00Z'
  t.after(() => {
    for (const [i, key] of envKeys.entries()) {
      if (prior[i] === undefined) delete process.env[key]
      else process.env[key] = prior[i]
    }
  })
  const originalIndex = git(run.cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
  const indexBefore = await readFile(originalIndex)
  let readsDuringFilter = 0
  const timer = setInterval(() => {
    if (!existsSync(began)) return
    f.store.db.prepare('SELECT COUNT(*) AS n FROM events').get()
    assert.equal(f.store.db.isTransaction, false)
    readsDuringFilter++
  }, 25)
  const start = performance.now()
  const asyncBase = await captureWorkflowBaseAsync(f.root, run).finally(() => clearInterval(timer))
  assert.ok(performance.now() - start >= 300)
  assert.ok(readsDuringFilter >= 5, 'SQLite reads and timers run while Git is blocked in its fixture filter')
  const syncBase = captureWorkflowBase(f.root, run)
  assert.deepEqual(asyncBase, syncBase)
  assert.equal(git(f.root, ['rev-parse', asyncBase.snapshot.ref]), asyncBase.snapshot.commit)
  assert.equal(git(f.root, ['rev-parse', asyncBase.snapshot.commit + '^{tree}']), asyncBase.snapshot.tree)
  assert.deepEqual(await readFile(originalIndex), indexBefore)
  assert.deepEqual(await readdir(path.join(f.root, '.ao', 'indexes')), [])
})

async function waitForFile(file: string, budget = 15_000) {
  const start = performance.now()
  while (!existsSync(file)) {
    if (performance.now() - start > budget) throw new Error('fixture did not start in time')
    await delay(15)
  }
}

test('async freeze rejects a same-SHA branch switch during Git I/O and cleans its index', async t => {
  const f = await fixture(t)
  const run = await checkout(f)
  const began = await installFilter(f, run)
  git(f.root, ['branch', 'same-sha-other', run.base])
  const freezing = captureWorkflowBaseAsync(f.root, run)
  const rejected = assert.rejects(freezing, /分支或 HEAD 已变化/)
  await waitForFile(began)
  await gitAsync(run.cwd, ['symbolic-ref', 'HEAD', 'refs/heads/same-sha-other'])
  await rejected
  assert.deepEqual(await readdir(path.join(f.root, '.ao', 'indexes')), [])
  assert.equal(git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/ao/workflow']), '')
})

test('async freeze refuses the project root and a different repository', async t => {
  const f = await fixture(t)
  const run = await checkout(f)
  await assert.rejects(captureWorkflowBaseAsync(f.root, {...run, cwd: f.root}), /独立 Git 工作树/)
  const external = path.join(f.temp, 'other')
  await mkdir(external)
  git(external, ['init', '-b', 'fixture-work'])
  await assert.rejects(captureWorkflowBaseAsync(f.root, {...run, cwd: external}), /独立 Git 工作树/)
  assert.deepEqual(await readdir(path.join(f.root, '.ao', 'indexes')), [])
})

function seedTask(store: Store, id: string, status: string, steps: unknown[] = [],
  kind = 'worker', sourceTaskId: string | null = null) {
  store.db.prepare('INSERT INTO tasks (id,title,prompt,acceptance,profileId,dependencies,status,updatedAt,kind,sourceTaskId,workflow) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, id, 'test', 'criterion', 'fixture', '[]', status, 'fixture', kind, sourceTaskId, JSON.stringify(steps))
  return store.task(id)
}

function seedRun(store: Store, id: string) {
  store.db.prepare('INSERT INTO attempts (id,taskId,createdAt) VALUES(?,?,?)').run('A-' + id, 'parent', 'fixture')
  store.db.prepare('INSERT INTO runs (id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
    .run(id, 'parent', 'A-' + id, 'succeeded', '{}', 'fixture', 'fixture')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
  return {promise, resolve, reject}
}

const inherited = (): InheritedWorkflowRun =>
  ({snapshot: {head: 'fixture-head', tree: 'fixture-tree'}, inherited: {start: 'fixture-start'}})

async function workflow(t: TestContext, statuses = ['pending']) {
  const {store} = await fixture(t)
  const modules = statuses.map((_, i) => ({id: 'module-' + i, enabled: true, title: 'Module ' + i}))
  seedTask(store, 'parent', 'review', statuses.map((status, i) => ({id: 'step-' + i, status, moduleId: modules[i].id})))
  seedRun(store, 'source')
  let captured = 0
  const created: string[] = []
  const dispatched: string[] = []
  const options: WorkflowCorePorts = {
    modules: () => modules,
    validateProfile: id => id === 'fixture',
    inheritRun: () => { assert.equal(store.db.isTransaction, false); return inherited() },
    inheritRunAsync: async () => { assert.equal(store.db.isTransaction, false); captured++; return inherited() },
    createInternal: spec => {
      assert.equal(store.db.isTransaction, true)
      created.push(spec.sourceRunId)
      assert.equal(spec.snapshot.head, 'fixture-head')
      return seedTask(store, 'child-' + created.length, 'queued', [], spec.kind, spec.sourceTaskId)
    },
    dispatch: (id, opts) => {
      assert.equal(store.db.isTransaction, false)
      dispatched.push(id)
      if (!opts.retry) assert.deepEqual(opts.inherited, {start: 'fixture-start'})
      store.db.prepare("UPDATE tasks SET requested=1,status='running' WHERE id=?").run(id)
      return store.task(id)
    }
  }
  const eventCount = (type: string) => store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE type=?').get(type)?.n
  return {store, options, created, dispatched, eventCount, captured: () => captured}
}

test('concurrent async review captures outside SQLite and commits/dispatched exactly once', async t => {
  const f = await workflow(t)
  const gate = deferred<InheritedWorkflowRun>()
  let entering = 0
  const runner = new WorkflowRunner(f.store, {...f.options, inheritRunAsync: async () => {
    assert.equal(f.store.db.isTransaction, false)
    entering++
    return gate.promise
  }})
  const a = runner.onReviewAsync('parent')
  const b = runner.onReviewAsync('parent')
  assert.equal(entering, 2)
  assert.equal(f.store.db.isTransaction, false)
  f.store.transaction(() => f.store.event('fixture.concurrent', 'unrelated write'))
  assert.equal(f.eventCount('fixture.concurrent'), 1)
  assert.equal(f.eventCount('workflow.step.created'), 0)
  gate.resolve(inherited())
  await Promise.all([a, b])
  assert.deepEqual(f.created, ['source'])
  assert.deepEqual(f.dispatched, ['child-1'])
  assert.equal(f.eventCount('workflow.step.created'), 1)
  assert.equal(runner.inspect('parent').steps[0].childTaskId, 'child-1')
})

for (const drift of ['cancel', 'revision', 'latest Run', 'failed capture after cancel']) {
  test('async review does not write stale child or failure after ' + drift, async t => {
    const f = await workflow(t)
    const gate = deferred<InheritedWorkflowRun>()
    const runner = new WorkflowRunner(f.store, {...f.options, inheritRunAsync: () => gate.promise})
    const action = runner.onReviewAsync('parent')
    assert.equal(f.store.db.isTransaction, false)
    if (drift === 'latest Run') seedRun(f.store, 'new-run')
    else if (drift === 'revision') f.store.db.prepare("UPDATE tasks SET title='edited' WHERE id='parent'").run()
    else f.store.db.prepare("UPDATE tasks SET status='cancelled' WHERE id='parent'").run()
    const revision = f.store.task('parent').revision
    if (drift === 'failed capture after cancel') gate.reject(new Error('timeout'))
    else gate.resolve(inherited())
    await action
    assert.equal(f.store.task('parent').revision, revision)
    assert.equal(f.eventCount('workflow.step.created'), 0)
    assert.equal(f.eventCount('workflow.step.failed'), 0)
    assert.deepEqual(f.dispatched, [])
  })
}

test('async failure is durable on an unchanged step; asynchronous retry and child acceptance advance in order', async t => {
  const f = await workflow(t, ['pending', 'pending'])
  let fail = true
  const runner = new WorkflowRunner(f.store, {...f.options, inheritRunAsync: async () => {
    assert.equal(f.store.db.isTransaction, false)
    await delay(10)
    if (fail) throw new Error('freeze deadline')
    return inherited()
  }})
  const failed = await runner.onReviewAsync('parent')
  assert.equal(failed.steps[0].status, 'failed')
  assert.match(failed.steps[0].lastError!, /freeze deadline/)
  assert.equal(f.eventCount('workflow.step.failed'), 1)
  assert.equal(f.eventCount('workflow.step.created'), 0)
  fail = false
  const first = await runner.retryAsync('parent', 'step-0')
  assert.equal(first.steps[0].childTaskId, 'child-1')
  assert.equal(f.eventCount('workflow.retry'), 1)
  await runner.onTaskAcceptedAsync('child-1')
  assert.equal(f.eventCount('workflow.step.created'), 1, 'non-terminal child must not advance')
  f.store.db.prepare("UPDATE tasks SET status='done' WHERE id='child-1'").run()
  const second = await runner.onTaskAcceptedAsync('child-1')
  assert.equal(second?.steps[0].status, 'accepted')
  assert.equal(second?.steps[1].childTaskId, 'child-2')
  assert.equal(f.eventCount('workflow.step.accepted'), 1)
  assert.equal(f.eventCount('workflow.step.created'), 2)
})

test('legacy capture fallback is outside the transaction; nested async entry refuses before capture', async t => {
  const f = await workflow(t)
  const runner = new WorkflowRunner(f.store, {...f.options, inheritRunAsync: undefined})
  const rejected = f.store.transaction(() => runner.onReviewAsync('parent'))
  await assert.rejects(rejected, /不得从 SQLite 事务中启动/)
  assert.equal(f.eventCount('workflow.step.created'), 0)
  const view = await runner.onReviewAsync('parent')
  assert.equal(view.steps[0].childTaskId, 'child-1')
  assert.equal(f.captured(), 0)
})

function gateFacts(revision: DeliveryRevision): Omit<FastGateFacts, 'identity' | 'tests'> {
  const target = 'f'.repeat(40)
  return {
    policy: resolveEffectiveDeliveryPolicy({projectDefault: 'fast', taskOverride: 'fast'}),
    worker: {kind: 'worker', isolation: 'worktree', independentlyOwned: true, writable: true, derived: false},
    changedFiles: [{path: 'docs/design/readme.md', status: 'M', kind: 'text', added: 3, removed: 1}],
    fileCount: 1, filesTruncated: false, projectConfirmation: 'satisfied',
    git: {mode: 'fast', targetCount: 1, targetIdentityVerified: true, targetWorktreeClean: true,
      sourceTree: revision.tree, deliveryTree: revision.tree, expectedTargetHead: target, observedTargetHead: target,
      mergeBase: revision.base, mergeTree: 'clean', mergedTree: revision.tree, unsettledPublication: false,
      protectedChanges: false, complexDependencies: false, supervisorRequested: false}
  }
}

test('trusted machine evidence is exact, fail-closed and independent of suggested and manual commands', async t => {
  const f = await fixture(t)
  const run = await checkout(f)
  const dependency = path.join(run.cwd, 'fixture.lock')
  const control = path.join(f.temp, 'answer')
  await writeFile(dependency, 'version one')
  await writeFile(control, 'pass')
  const snapshot = (await captureWorkflowBaseAsync(f.root, run)).snapshot
  const revision = {head: snapshot.head, tree: snapshot.tree, base: snapshot.base}
  const command = {executable: 'node', args: ['-e',
    'process.exit(require("node:fs").readFileSync(process.argv[1], "utf8") === "pass" ? 0 : 7)', control]}
  const suggestion: TestSuggestion = {kind: 'directed', command: formatVerificationCommand(command), stack: 'node',
    files: [], reason: 'fixture', requiresUserConfirmation: true}
  const input: TrustedVerificationInput = {store: f.store, identity: {projectId: 'fixture', taskId: 'parent',
    runId: 'source', taskRevision: 1}, cwd: run.cwd, revision, acceptance: 'criteria', requiredCommands: [command],
    dependencyFiles: ['fixture.lock'], suggestions: [suggestion],
    processTreeControl: process.platform === 'win32' ? 'require-kernel' : 'allow-process-group'}
  const gate = (overrides: Partial<TrustedVerificationInput> = {}) =>
    evaluatePreflightFastGate({...input, ...overrides}, gateFacts(overrides.revision ?? revision))
  f.store.event('review.recorded', 'manual approval', 'parent', 'source',
    {passed: true, revision: snapshot.revision, command: suggestion.command})
  const absent = await collectTrustedVerificationEvidence(input)
  assert.equal(absent.suggestions.length, 1)
  assert.deepEqual(absent.executed, [])
  assert.equal((await gate()).allowFast, false)
  assert.equal(f.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='verification_receipts'").get(), undefined)

  const options = {...input, store: f.store.db, command}
  const green = await runDirectedVerification(options)
  assert.equal(green.outcome, 'passed')
  assert.deepEqual((await gate()).evidenceReceiptIds, [green.receiptId])
  assert.equal((await gate()).allowFast, true)
  assert.deepEqual((await collectTrustedVerificationEvidence(input)).executed.map(attempt => attempt.receiptId), [green.receiptId])

  for (const field of ['head', 'tree', 'base'] as const) {
    const decision = await gate({revision: {...revision, [field]: 'e'.repeat(40)}})
    assert.equal(decision.allowFast, false)
    assert.ok(decision.reasons.some(reason => reason.fields?.includes('revision.' + field)))
  }
  assert.ok((await gate({acceptance: 'changed criteria'})).reasons.some(reason => reason.fields?.includes('acceptanceHash')))
  assert.ok((await gate({runtimeLabel: 'different environment'})).reasons.some(reason =>
    reason.fields?.includes('environment.fingerprint')))
  assert.equal((await gate({identity: {...input.identity, taskRevision: 2}})).allowFast, false)
  await writeFile(dependency, 'version two')
  assert.ok((await gate()).reasons.some(reason => reason.fields?.includes('dependencyHash')))
  await writeFile(dependency, 'version one')

  await writeFile(control, 'fail')
  const red = await runDirectedVerification(options)
  assert.equal(red.exitCode, 7)
  const laterFailure = await gate()
  assert.equal(laterFailure.allowFast, false)
  assert.ok(laterFailure.reasons.some(reason => reason.code === 'evidence_failed'))
  await writeFile(control, 'pass')
  const newest = await runDirectedVerification(options)
  assert.equal((await gate()).allowFast, true)
  f.store.db.prepare("UPDATE verification_receipts SET original_payload=original_payload||' ' WHERE receipt_id=?")
    .run(newest.receiptId)
  const corrupt = await gate()
  assert.equal(corrupt.allowFast, false)
  assert.ok(corrupt.reasons.some(reason => reason.fields?.includes('evidenceHash')))
  assert.deepEqual((await collectTrustedVerificationEvidence(input)).executed.map(attempt => attempt.receiptId),
    [green.receiptId, red.receiptId])
})
