import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { freezeWorktreeAsync, gitAsync } from '../src/git-async.ts'
import { checkoutAsync } from '../src/git.ts'
import { saveModule } from '../src/modules.ts'
import { createPublishOrchestrator, MergedTreeVerificationRequired,
  type MergedTreeObservation, type PublishOrchestratorOptions, type PublishRequest } from '../src/publish-orchestrator.ts'
import type { PublishResult } from '../src/publish-journal.ts'
import { Store } from '../src/store.ts'
import { initializePublication } from '../src/repository-verification.ts'

const exec = promisify(execFile)
const git = async (root: string, ...args: string[]) => (await gitAsync(root, args)).stdout.trim()
const projectId = 'fixture'
const taskId = 'task'
const runId = 'run'
const branch = 'ao/a-worker'
const receiptNamespace = 'refs/ao/publish-receipts/'
const mode = '--fixture-orchestrator-crash'
const checkpoints = ['beforeCas', 'afterCas', 'insideAcceptance', 'beforeReceiptClear'] as const
type Checkpoint = typeof checkpoints[number]
const stamp = '2026-01-01T00:00:00.000Z'

function operation(result: PublishResult) {
  assert.equal(result.outcome, 'operation')
  return result.operation
}

async function commit(cwd: string, message: string) {
  await git(cwd, 'add', '--all')
  await git(cwd, 'commit', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'o'))
  const root = path.join(dir, 'r')
  const childrenTemp = path.join(dir, 't')
  const stores = new Set<Store>()
  t.after(async () => {
    for (const store of stores) store.db.close()
    // All paths belong to this fixture. A hard-exit worker cannot unwind its
    // private Git patch directory; the parent removes only this owned root.
    await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 60})
    await assert.rejects(access(dir), {code: 'ENOENT'})
  })
  await mkdir(childrenTemp)
  await initializePublication(root)
  await git(root, 'config', 'user.name', 'Fixture')
  await git(root, 'config', 'user.email', 'fixture@example.invalid')
  await git(root, 'config', 'core.hooksPath', path.join(dir, 'no-hooks'))
  await git(root, 'config', 'core.autocrlf', 'false')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await writeFile(path.join(root, 'usage'), '5\n')
  await writeFile(path.join(root, 'limit'), '10\n')
  const base = await commit(root, 'Fixture base')
  const checkout = await checkoutAsync(root, 'A-worker')
  const source = checkout.cwd
  assert.equal(checkout.branch, branch)

  function open() {
    const store = new Store(root)
    stores.add(store)
    return store
  }
  function close(store: Store) { stores.delete(store); store.db.close() }
  const store = open()
  store.db.prepare("INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,updatedAt) VALUES(?,?,?,?,?,'[]','review',?)")
    .run(taskId, 'Fixture task', 'fixture prompt', 'fixture acceptance', 'fixture profile', stamp)
  store.db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt', taskId, stamp)
  store.db.prepare("INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,startedAt,updatedAt) "
    + "VALUES(?,?,?,'succeeded','{}',?,?,?,?,?)").run(runId, taskId, 'attempt', source, branch, base, stamp, stamp)
  saveModule(store, {id: 'docs', enabled: true, trigger: 'milestone'})

  async function request(overrides: Partial<PublishRequest> = {}): Promise<PublishRequest> {
    const {head, tree} = await freezeWorktreeAsync({cwd: source})
    assert.ok(head)
    return {requestId: 'approval', taskId, runId, taskRevision: store.task(taskId).revision,
      bindingRevision: 9, base, sourceHead: head, sourceTree: tree, targetBranch: 'main',
      expectedTargetHead: await git(root, 'rev-parse', 'HEAD'), ...overrides}
  }
  async function refs() {
    return (await git(root, 'for-each-ref', '--format=%(refname)', receiptNamespace)).split(/\r?\n/).filter(Boolean)
  }
  async function publications() {
    return (await git(root, 'reflog', 'show', '--format=%gs', 'refs/heads/main')).split(/\r?\n/)
      .filter(entry => entry.startsWith('ao-publish ')).length
  }
  async function repoClean() { assert.equal(await git(root, 'status', '--porcelain', '--untracked-files=no'), '') }

  async function crash(req: PublishRequest, at: Checkpoint) {
    const spec = path.join(dir, 'spec.json')
    await writeFile(spec, JSON.stringify({root, req, at}))
    const env = {...process.env, TMPDIR: childrenTemp, TMP: childrenTemp, TEMP: childrenTemp}
    delete env.NODE_TEST_CONTEXT
    try {
      await assert.rejects(exec(process.execPath,
        ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), mode, spec],
        {env, timeout: 180_000}), (error: unknown) => {
        assert.equal((error as {code?: number}).code, 79, String(error))
        return true
      })
    } finally {
      // Remove only the child's private scratch container, after execFile has
      // observed its exit. Verify the container is emptied before removing it.
      for (const name of await readdir(childrenTemp)) {
        const candidate = path.resolve(childrenTemp, name)
        assert.equal(path.dirname(candidate), childrenTemp)
        await rm(candidate, {recursive: true, force: true, maxRetries: 8, retryDelay: 50})
      }
      assert.deepEqual(await readdir(childrenTemp), [])
    }
  }
  return {root, source, base, store, open, close, request, refs, publications, repoClean, crash}
}

function wired(store: Store, extra: Partial<PublishOrchestratorOptions> = {}) {
  return createPublishOrchestrator({store, projectId, readBinding: () => ({revision: 9, authorized: true}),
    gitTimeoutMs: 90_000, lockTimeoutMs: 25_000, ...extra})
}

function ledger(store: Store, expected: {acceptances: number; jobs: number; commit?: string}) {
  const events = store.db.prepare("SELECT data FROM events WHERE type='task.accepted' AND taskId=? AND runId=?").all(taskId, runId)
  assert.equal(events.length, expected.acceptances)
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM moduleJobs WHERE moduleId='docs' AND sourceTaskId=?").get(taskId)?.n, expected.jobs)
  assert.equal(store.run(runId).commitHash, expected.commit ?? null)
  if (expected.acceptances) {
    assert.equal(store.task(taskId).status, 'done')
    assert.equal(JSON.parse(String(events[0].data)).commit, expected.commit)
  }
}

async function child() {
  const {root, req, at} = JSON.parse(await readFile(process.argv[3], 'utf8')) as
    {root: string; req: PublishRequest; at: Checkpoint}
  if (!checkpoints.includes(at)) throw new Error('Unknown fixture checkpoint.')
  const store = new Store(root)
  // Exit, not simulated rollback: no JS finally, no orderly SQLite close.
  await wired(store, {faults: {[at]: () => process.exit(79)}}).publish(req)
  throw new Error('The fixture did not reach the crash checkpoint.')
}

if (process.argv[2] === mode) {
  await child()
} else {
  test('programmatic publication uses real Git and the project Store', {concurrency: 1}, async suite => {
    const cases: Promise<void>[] = []
    const add = (name: string, fn: (t: TestContext) => Promise<void>) => cases.push(suite.test(name, fn))

    add('GA-01 rechecks the credential after preflight at the final native CAS', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source,'deliver'),'must never reach target\n')
      const credential = path.join(f.root,'.git','ao-verification.json')
      const req = await f.request()
      const publisher = wired(f.store,{faults:{beforeCas:() => writeFile(credential,'{}')}})
      const op = operation(await publisher.publish(req))
      assert.equal(op.stage,'failed_before_git')
      assert.equal(op.lastError?.code,'repository_verification_required')
      assert.equal(await git(f.root,'rev-parse','HEAD'),f.base)
      assert.deepEqual(await f.refs(),[])
      assert.equal(await f.publications(),0)
      ledger(f.store,{acceptances:0,jobs:0})
      await assert.rejects(publisher.publish({...req,requestId:'new-approval'}),/needs_manual_verification/)
      assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM publish_requests').get()?.n,1)
    })

    add('GA-01 rejects a task revision superseded during final worktree verification', async t => {
      const f = await fixture(t)
      await checkoutAsync(f.root, 'A-secondary')
      await writeFile(path.join(f.source, 'deliver'), 'superseded delivery\n')
      const req = await f.request()
      const checked = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const publisher = wired(f.store, {faults: {async duringFinalWorktreeCheck() {
        checked.resolve()
        await resume.promise
      }}})
      const publishing = publisher.publish(req)
      await Promise.race([checked.promise, publishing.then(() => assert.fail('final recheck was not reached'))])
      try {
        f.store.markTask(taskId, 'queued')
        assert.ok(f.store.task(taskId).revision > req.taskRevision)
      } finally { resume.resolve() }
      const op = operation(await publishing)
      assert.equal(op.stage, 'failed_before_git')
      assert.equal(op.lastError?.code, 'authorization_stale')
      assert.equal(await git(f.root, 'rev-parse', 'refs/heads/main'), f.base)
      assert.deepEqual(await f.refs(), [])
      assert.equal(await f.publications(), 0)
      assert.deepEqual(f.store.db.prepare('SELECT * FROM publish_acceptance_origins').all(), [])
      ledger(f.store, {acceptances: 0, jobs: 0})
    })

    add('GA-01 refuses fresh admission if another managed worktree goes offline during candidate verification', async t => {
      const f = await fixture(t)
      const other = await checkoutAsync(f.root, 'A-other-worker')
      await writeFile(path.join(f.source, 'usage'), '7\n')
      await commit(f.source, 'Change source usage')
      await writeFile(path.join(f.root, 'limit'), '8\n')
      const target = await commit(f.root, 'Change target limit')
      const req = await f.request()
      let reached = false
      const publisher = wired(f.store, {async verifyMergedTree(ctx) {
        assert.equal(f.store.db.isTransaction, false)
        await rename(other.cwd, other.cwd + '.offline')
        reached = true
        return {ok: true, ...ctx}
      }})
      await assert.rejects(publisher.publish(req), /needs_manual_verification/)
      assert.equal(reached, true)
      for (const table of ['publish_requests', 'publish_operations']) {
        assert.deepEqual(f.store.db.prepare('SELECT * FROM ' + table).all(), [])
      }
      assert.equal(await git(f.root, 'for-each-ref', '--format=%(refname)', 'refs/ao/publish-barrier'), '')
      assert.equal(await git(f.root, 'rev-parse', 'HEAD'), target)
      await rename(other.cwd + '.offline', other.cwd)
      const result = operation(await wired(f.store, {verifyMergedTree: ctx => ({ok: true, ...ctx})}).publish(req))
      assert.equal(result.stage, 'cleaned')
    })

    add('two Store connections and different request IDs execute one CAS and one acceptance', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'deliver'), 'accepted once\n')
      const req = await f.request()
      const second = f.open()
      let casCount = 0
      const faults = {afterCas: () => { casCount++ }}
      let observed = false
      const unsubscribe = f.store.onEvent(() => { observed = true })
      t.after(unsubscribe)
      const one = wired(f.store, {faults})
      const two = wired(second, {faults})
      assert.equal(await one.canonicalRepoId(f.root), await two.canonicalRepoId(f.source))
      const [a, b] = await Promise.all([
        one.publish(req), two.publish({...req, requestId: 'another-window'}),
      ]).then(results => results.map(operation))
      assert.equal(a.operationId, b.operationId)
      assert.equal(one.inspectOperation(a.operationId)?.stage, 'cleaned')
      assert.equal(casCount, 1)
      assert.equal(await f.publications(), 1)
      assert.ok(a.gitProof)
      ledger(f.store, {acceptances: 1, jobs: 1, commit: a.gitProof.sourceCommit})
      assert.equal(await git(f.root, 'rev-parse', 'HEAD^1'), f.base)
      assert.equal(await git(f.root, 'rev-parse', 'HEAD^2'), a.gitProof.sourceCommit)
      assert.deepEqual(await f.refs(), [])
      assert.equal(observed, false, 'Store observers must not be called inside the recorder')
      await f.repoClean()
    })

    add('rejects a missing target, same-SHA branch switch and stale authorization', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'deliver'), 'one change\n')
      const req = await f.request()
      const ordinary = wired(f.store)
      await assert.rejects(ordinary.publish({...req, targetBranch: ''}), /explicit target branch/)
      await assert.rejects(ordinary.publish({...req, expectedTargetHead: ''}), /exact target/)
      await git(f.root, 'switch', '-c', 'release')
      assert.equal(await git(f.root, 'rev-parse', 'HEAD'), req.expectedTargetHead)
      assert.equal(operation(await ordinary.publish(req)).lastError?.code, 'branch_changed')
      await git(f.root, 'switch', 'main')
      assert.equal(operation(await ordinary.publish({...req, requestId: 'late', bindingRevision: 8})).lastError?.code, 'authorization_stale')
      const revoked = wired(f.store, {readBinding: () => ({revision: 9, authorized: false})})
      assert.equal(operation(await revoked.publish({...req, requestId: 'revoked'})).lastError?.code, 'authorization_stale')
      const late = wired(f.store, {faults: {beforeCas: () => {
        f.store.db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(taskId)
      }}})
      assert.equal(operation(await late.publish({...req, requestId: 'pending-before-final'})).lastError?.code, 'authorization_stale')
      assert.equal(await git(f.root, 'rev-parse', 'main'), f.base)
      assert.deepEqual(await f.refs(), [])
      assert.equal(await f.publications(), 0)
      ledger(f.store, {acceptances: 0, jobs: 0})
    })

    for (const at of checkpoints) add('real process exit at ' + at + ' recovers across two Store reopens', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'deliver'), 'data\n')
      const req = await f.request()
      f.close(f.store)
      await f.crash(req, at)
      const first = f.open()
      const recovery = wired(first, {readBinding: () => ({revision: 10, authorized: false})})
      const before = first.db.prepare('SELECT operationId,stage FROM publish_operations').get()!
      assert.equal(before.stage, at === 'insideAcceptance' ? 'git_committed'
        : at === 'beforeReceiptClear' ? 'sql_recorded' : 'prepared')
      assert.equal((await f.refs()).length, at === 'beforeCas' ? 0 : 1)
      assert.equal(await f.publications(), at === 'beforeCas' ? 0 : 1)
      if (at === 'afterCas') await assert.rejects(access(path.join(f.root, 'deliver')), {code: 'ENOENT'})
      if (at !== 'beforeReceiptClear') ledger(first, {acceptances: 0, jobs: 0})
      const recovered = await recovery.recoverPending()
      assert.equal(recovered.length, 1)
      assert.equal(recovered[0].operationId, before.operationId)
      let accepted = recovered[0]
      if (at === 'beforeCas') {
        assert.equal(accepted.stage, 'failed_before_git')
        assert.equal(accepted.lastError?.code, 'no_commit_verified')
        assert.equal(await git(f.root, 'rev-parse', 'HEAD'), f.base)
        ledger(first, {acceptances: 0, jobs: 0})
        // No automatic resubmission: a new explicit approval starts publication.
        accepted = operation(await wired(first).publish({...req, requestId: 'fresh-after-verified-no-cas'}))
      }
      assert.equal(accepted.stage, 'cleaned')
      assert.ok(accepted.gitProof)
      ledger(first, {acceptances: 1, jobs: 1, commit: accepted.gitProof.sourceCommit})
      assert.deepEqual(await f.refs(), [])
      f.close(first)
      const second = f.open()
      const reopened = wired(second)
      assert.deepEqual(await reopened.recoverPending(), [])
      assert.equal(reopened.inspectOperation(accepted.operationId)?.stage, 'cleaned')
      ledger(second, {acceptances: 1, jobs: 1, commit: accepted.gitProof.sourceCommit})
      assert.equal(await git(f.root, 'rev-parse', 'HEAD'), accepted.gitProof.newRef)
      assert.equal(await readFile(path.join(f.root, 'deliver'), 'utf8'), 'data\n')
      assert.equal(await f.publications(), 1)
      assert.deepEqual(await f.refs(), [])
      await f.repoClean()
    })

    for (const drift of ['reopened revision', 'replacement run'] as const) {
      add('recovers historical publication without accepting current ' + drift, async t => {
        const f = await fixture(t)
        await writeFile(path.join(f.source, 'deliver'), 'published revision one\n')
        const req = await f.request()
        assert.equal(req.taskRevision, 1)
        f.close(f.store)
        await f.crash(req, 'insideAcceptance')
        const published = await git(f.root, 'rev-parse', 'HEAD')
        assert.notEqual(published, f.base)
        const writer = f.open()
        const pending = writer.db.prepare('SELECT operationId,stage FROM publish_operations').get()!
        assert.equal(pending.stage, 'git_committed')
        assert.equal(writer.run(runId).commitHash, null, 'crashed SQL transaction rolled its writes back')
        assert.equal((await f.refs()).length, 1)

        const isReopened = drift === 'reopened revision'
        const expectedStatus = isReopened ? 'queued' : 'review'
        const expectedRevision = isReopened ? 2 : 1
        const expectedTitle = isReopened ? 'Reopened task title' : 'Fixture task'
        const currentRunId = isReopened ? runId : 'run-next'
        if (isReopened) {
          writer.db.prepare("UPDATE tasks SET status='queued',title=?,updatedAt=? WHERE id=?")
            .run(expectedTitle, '2026-01-02T00:00:00.000Z', taskId)
          writer.set('docs.settings', {style: 'microsoft', template: '', revision: 1})
        } else {
          // Leave the same task revision and eligible status so that only the
          // latest-Run CAS clause, not the other task guards, prevents success.
          writer.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,?,?)')
            .run('attempt-next', taskId, runId, stamp)
          writer.db.prepare("INSERT INTO runs(id,taskId,attemptId,status,profile,cwd,branch,base,startedAt,updatedAt) "
            + "VALUES(?,?,?,'running','{}',?,?,?,?,?)")
            .run(currentRunId, taskId, 'attempt-next', f.source, branch, f.base, stamp, stamp)
        }
        const unchangedTask = writer.task(taskId)
        const unchangedRun = isReopened ? null : writer.run(currentRunId)
        assert.equal(unchangedTask.status, expectedStatus)
        assert.equal(unchangedTask.revision, expectedRevision)
        assert.equal(unchangedTask.title, expectedTitle)
        assert.equal(writer.latest(taskId).id, currentRunId)
        f.close(writer)

        function assertHistoricalCommit(store: Store, sourceCommit: string) {
          assert.deepEqual(store.task(taskId), unchangedTask, 'the current task row must not be modified at all')
          if (unchangedRun) assert.deepEqual(store.run(currentRunId), unchangedRun, 'the replacement Run must remain untouched')
          assert.equal(store.run(runId).commitHash, sourceCommit)
          const events = store.db.prepare("SELECT runId,type,data FROM events WHERE type IN "
            + "('task.accepted','publish.reconciled_stale_task','docs.queued') ORDER BY seq").all()
          assert.deepEqual(events.map(event => event.type), ['task.accepted', 'publish.reconciled_stale_task', 'docs.queued'])
          assert.equal(events[0].runId, runId)
          const accepted = JSON.parse(String(events[0].data))
          assert.equal(accepted.operationId, pending.operationId)
          assert.equal(accepted.historicalOnly, true)
          assert.equal(accepted.taskRevision, req.taskRevision)
          assert.equal(accepted.targetRef, 'refs/heads/main')
          assert.equal(accepted.oldRef, f.base)
          assert.equal(accepted.newRef, published)
          assert.equal(accepted.commit, sourceCommit)
          const stale = JSON.parse(String(events[1].data))
          assert.equal(events[1].runId, runId)
          assert.equal(stale.operationId, pending.operationId)
          assert.equal(stale.taskRevision, req.taskRevision)
          assert.equal(stale.currentRunId, currentRunId)
          assert.equal(stale.currentTaskStatus, expectedStatus)
          assert.equal(stale.currentTaskRevision, expectedRevision)
          assert.equal(stale.oldRef, f.base)
          assert.equal(stale.newRef, published)
          const jobs = store.db.prepare("SELECT id,payload FROM moduleJobs WHERE moduleId='docs' AND sourceTaskId=?").all(taskId)
          assert.equal(jobs.length, 1)
          assert.equal(jobs[0].id, 'docs:publish:' + pending.operationId)
          const payload = JSON.parse(String(jobs[0].payload))
          assert.deepEqual(payload.source, {id: taskId, title: 'Fixture task', operationId: pending.operationId,
            deliveryKey: accepted.deliveryKey, taskRevision: req.taskRevision, runId, commit: published})
          assert.equal(payload.settings.style, 'markdown', 'use the authorization-time document settings')
        }

        const first = f.open()
        const recovering = wired(first, {readBinding: () => { throw new Error('recovery must not reauthorize or republish') }})
        const records = await recovering.recoverPending()
        assert.equal(records.length, 1)
        const [recovered] = records
        assert.equal(recovered.operationId, pending.operationId)
        assert.equal(recovered.stage, 'cleaned')
        assert.ok(recovered.gitProof)
        assert.equal(recovered.gitProof.newRef, published)
        assertHistoricalCommit(first, recovered.gitProof.sourceCommit)
        assert.deepEqual(await f.refs(), [])
        f.close(first)

        const second = f.open()
        const reopened = wired(second)
        assert.deepEqual(await reopened.recoverPending(), [])
        assert.equal(operation(await reopened.publish(req)).operationId, pending.operationId)
        assertHistoricalCommit(second, recovered.gitProof.sourceCommit)
        assert.equal(await f.publications(), 1)
        assert.equal(await git(f.root, 'rev-parse', 'HEAD'), published)
        assert.deepEqual(await f.refs(), [])
        await f.repoClean()
      })
    }

    add('unproven partial evidence requires manual verification and blocks the next publication', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'deliver'), 'data\n')
      const req = await f.request()
      f.close(f.store)
      await f.crash(req, 'afterCas')
      const [evidence] = await f.refs()
      // Controlled loss in a throwaway Git repo: target moved but receipt is
      // missing. Neither guessing receipt nor rerunning the CAS is allowed.
      const receiptObject = await git(f.root, 'rev-parse', evidence)
      await git(f.root, 'update-ref', '-d', evidence, receiptObject)
      const recoveryStore = f.open()
      const recovery = wired(recoveryStore)
      const [unproven] = await recovery.recoverPending()
      assert.equal(unproven.stage, 'needs_manual_verification')
      assert.equal(unproven.lastError?.code, 'git_commit_uncertain')
      const another = await recovery.publish({...req, requestId: 'next', sourceTree: await git(f.root, 'rev-parse', 'HEAD^{tree}'),
        targetBranch: 'release'})
      assert.deepEqual(another, {outcome: 'repository_blocked', operationId: unproven.operationId})
      assert.deepEqual(await recovery.recoverPending(), [])
      ledger(recoveryStore, {acceptances: 0, jobs: 0})
      assert.equal(await f.publications(), 1)
    })

    add('a true zero-increment publication records once without moving main or creating milestone docs', async t => {
      const f = await fixture(t)
      const req = await f.request()
      const controller = wired(f.store)
      const result = operation(await controller.publish(req))
      assert.equal(result.stage, 'cleaned')
      assert.equal(result.gitProof?.sourceCommit, f.base)
      assert.equal(result.gitProof?.oldRef, f.base)
      assert.equal(result.gitProof?.newRef, f.base)
      ledger(f.store, {acceptances: 1, jobs: 0, commit: f.base})
      assert.equal(await wantSame(controller.publish(req)), result.operationId)
      assert.equal(await f.publications(), 0)
      assert.deepEqual(await f.refs(), [])
    })

    add('explicit fork base projects only the child delta in a single-parent commit', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'inherited'), 'draft\n')
      const forkBase = await commit(f.source, 'Unaccepted parent')
      await writeFile(path.join(f.source, 'deliver'), 'child delta\n')
      const req = await f.request({base: forkBase})
      const controller = wired(f.store, {
        readBinding: () => ({revision: 9, authorized: true, forkBase}),
        verifyMergedTree(ctx) {
          assert.equal(ctx.forkBase, forkBase)
          assert.notEqual(ctx.mergedTree, ctx.sourceTree)
          return {ok: true, ...ctx}
        },
      })
      const result = operation(await controller.publish(req))
      assert.equal(result.stage, 'cleaned')
      assert.equal(await git(f.root, 'show', '-s', '--format=%P', 'main'), f.base)
      assert.equal(await git(f.root, 'show', 'main:deliver'), 'child delta')
      await assert.rejects(git(f.root, 'show', 'main:inherited'))
      assert.deepEqual(await f.refs(), [])
      assert.equal(await f.publications(), 1)
      ledger(f.store, {acceptances: 1, jobs: 1, commit: result.gitProof?.sourceCommit})
    })

    add('zero textual conflicts do not bypass stale grant or the exact composed-tree constraint', async t => {
      const f = await fixture(t)
      async function semanticallyValid(tree: string) {
        return Number(await git(f.root, 'show', tree + ':usage')) <= Number(await git(f.root, 'show', tree + ':limit'))
      }
      await writeFile(path.join(f.source, 'usage'), '9\n')
      await commit(f.source, 'Increase usage')
      const stale = await f.request()
      await writeFile(path.join(f.root, 'limit'), '8\n')
      const target = await commit(f.root, 'Reduce limit')
      assert.ok(await semanticallyValid(stale.sourceTree))
      assert.ok(await semanticallyValid(target))
      let checks = 0
      const verified: MergedTreeObservation[] = []
      const controller = wired(f.store, {async verifyMergedTree(ctx) {
        assert.equal(f.store.db.isTransaction, false)
        checks++
        // Verify the actual candidate, not a second merge or a preview
        // only visible in a scratch ODB. Before the host decides, there
        // must be no fresh entry in either half of the journal.
        for (const table of ['publish_operations', 'publish_requests']) {
          assert.deepEqual(f.store.db.prepare('SELECT requestId FROM ' + table).all().map(row => row.requestId), [stale.requestId])
        }
        assert.equal(await git(f.root, 'cat-file', '-t', ctx.mergedTree), 'tree')
        assert.notEqual(ctx.sourceTree, ctx.mergedTree)
        if (!await semanticallyValid(ctx.mergedTree)) return {ok: false}
        verified.push(ctx)
        return {ok: true, ...ctx}
      }, faults: {async beforeCas(op) {
        assert.equal(verified.length, 1)
        assert.equal(f.store.db.prepare('SELECT stage FROM publish_operations WHERE operationId=?')
          .get(op.operationId)?.stage, 'prepared')
        assert.equal(await git(f.root, 'rev-parse', 'HEAD'), verified[0].targetHead)
        assert.deepEqual(await f.refs(), [])
      }}})
      assert.equal(operation(await controller.publish(stale)).lastError?.code, 'target_drift')
      assert.equal(checks, 0)
      const current = {...stale, requestId: 'current-red', expectedTargetHead: target}
      const rejected = /缺少对该目标提交和合并树的独立验证/
      await assert.rejects(wired(f.store).publish({...current, requestId: 'no-proof'}), MergedTreeVerificationRequired)
      const mismatches = {
        taskId: 'other-task',
        runId: 'other-run',
        reviewedRevision: stale.sourceHead + '/' + stale.sourceHead,
        targetRef: 'refs/heads/other',
        targetHead: f.base,
        mergedTree: stale.sourceTree,
      } satisfies Partial<MergedTreeObservation>
      for (const [field, value] of Object.entries(mismatches)) {
        const wrong = wired(f.store, {verifyMergedTree: ctx => ({ok: true, ...ctx, [field]: value})})
        await assert.rejects(wrong.publish({...current, requestId: 'wrong-' + field}), rejected)
      }
      await assert.rejects(controller.publish(current), rejected)
      assert.equal(checks, 1)
      assert.deepEqual(f.store.db.prepare('SELECT requestId FROM publish_operations').all().map(row => row.requestId), [stale.requestId])
      assert.deepEqual(f.store.db.prepare('SELECT requestId FROM publish_requests').all().map(row => row.requestId), [stale.requestId])
      assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM publish_acceptance_notes').get()?.n, 0)
      assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM publish_document_intents').get()?.n, 0)
      assert.equal(await git(f.root, 'rev-parse', 'HEAD'), target)
      assert.deepEqual(await f.refs(), [])
      assert.equal(await f.publications(), 0)
      ledger(f.store, {acceptances: 0, jobs: 0})
      await writeFile(path.join(f.source, 'usage'), '7\n')
      await commit(f.source, 'Satisfy the combined constraint')
      const green = await f.request({requestId: 'current-green'})
      const done = operation(await controller.publish(green))
      assert.equal(done.stage, 'cleaned')
      assert.equal(checks, 2)
      assert.equal(verified.length, 1)
      assert.deepEqual({targetRef: done.gitProof?.targetRef, oldRef: done.gitProof?.oldRef, mergedTree: done.gitProof?.mergedTree},
        {targetRef: verified[0].targetRef, oldRef: verified[0].targetHead, mergedTree: verified[0].mergedTree})
      // An already proven operation neither opens a new journal entry nor
      // requires the currently configured verifier to approve it again.
      assert.equal(await wantSame(wired(f.store).publish(green)), done.operationId)
      assert.equal(await wantSame(wired(f.store).publish({...green, requestId: 'proven-replay'})), done.operationId)
      assert.equal(await git(f.root, 'rev-parse', 'HEAD^{tree}'), done.gitProof?.mergedTree)
      assert.equal(await git(f.root, 'show', 'HEAD:limit'), '8')
      assert.equal(await git(f.root, 'show', 'HEAD:usage'), '7')
      assert.equal(await f.publications(), 1)
      ledger(f.store, {acceptances: 1, jobs: 1, commit: done.gitProof?.sourceCommit})
    })
    await Promise.all(cases)
  })
}

async function wantSame(result: Promise<PublishResult>) {
  return operation(await result).operationId
}
