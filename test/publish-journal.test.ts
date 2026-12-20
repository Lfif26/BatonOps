import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { PublishJournal, type AcceptanceResult, type GitInspection, type GitProof, type GitPublisher,
  type GitPublishResult, type PublishGrant, type PublishOperation, type PublishResult,
  type SqlRecorder } from '../src/publish-journal.ts'

const oldHead = '1'.repeat(40)
const newHead = '2'.repeat(40)
const externalHead = '3'.repeat(40)
const oid = (char: string) => char.repeat(40)
const crash = new Error('fixture simulated interruption')
type Fault = 'before_git' | 'after_git' | 'during_sql' | 'before_clear' | 'after_clear'

function grant(overrides: Partial<PublishGrant> = {}): PublishGrant {
  return {
    requestId: 'request-1', canonicalRepoId: 'repo-1', projectId: 'project-1',
    taskId: 'task-1', taskRevision: 7, runId: 'run-1', sourceHead: oid('a'),
    sourceTree: oid('b'), base: oid('c'), targetBranch: 'main', expectedTargetHead: oldHead,
    bindingRevision: 4, ...overrides,
  }
}

function operation(result: PublishResult): PublishOperation {
  assert.equal(result.outcome, 'operation')
  return result.operation
}

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'pj-'))
  const journalPath = join(temp, 'state.sqlite')
  const gitPath = join(temp, 'git-receipts.sqlite')
  let db: DatabaseSync
  let git: DatabaseSync
  let journal: PublishJournal
  let open = false
  let fault: Fault | undefined
  let publishCalls = 0
  let recordCalls = 0
  let inspectCalls = 0
  let clearCalls = 0
  let beforePublish: ((op: Readonly<PublishOperation>) => Promise<void>) | undefined
  let needDocJob = true
  let closeCount = 0
  const lock = new Set<string>()
  const readers: DatabaseSync[] = []

  const fakeGit: GitPublisher = {
    async withRepositoryLock(repo, work) {
      assert.equal(lock.has(repo), false, 'same repository never enters Git scope twice')
      lock.add(repo)
      try { return await work() }
      finally { lock.delete(repo) }
    },
    async publish(op): Promise<GitPublishResult> {
      publishCalls++
      assert(lock.has(op.canonicalRepoId))
      assert.equal(db.isTransaction, false, 'no acceptance DB transaction during Git I/O')
      assert.equal(journal.getOperation(op.operationId)?.stage, 'prepared', 'prepared is durable before CAS')
      if (beforePublish) await beforePublish(op)
      if (fault === 'before_git') throw crash
      const ref = git.prepare('SELECT * FROM refs WHERE repo=?').get(op.canonicalRepoId)!
      if (ref.branch !== op.targetBranch) return { kind: 'failed_before_git', reason: 'branch_changed' }
      if (ref.head !== op.expectedTargetHead) return { kind: 'failed_before_git', reason: 'target_drift' }
      const proof: GitProof = {
        operationId: op.operationId, fingerprint: op.fingerprint, targetRef: 'refs/heads/' + op.targetBranch,
        oldRef: op.expectedTargetHead, newRef: ref.head === newHead ? oid('4') : newHead,
        mergedTree: oid('d'), sourceCommit: oid('e'),
        receiptId: 'receipt-' + op.operationId,
      }
      // Deterministic stand-in for the host's durable CAS + proof; independent
      // database so journal/acceptance transactions cannot roll back Git effects.
      git.exec('BEGIN IMMEDIATE')
      const updated = git.prepare('UPDATE refs SET head=?, publishes=publishes+1 WHERE repo=? AND branch=? AND head=?')
        .run(proof.newRef, op.canonicalRepoId, op.targetBranch, proof.oldRef)
      assert.equal(updated.changes, 1)
      git.prepare('INSERT INTO receipts(repo, id, proof) VALUES(?,?,?)')
        .run(op.canonicalRepoId, proof.receiptId, JSON.stringify(proof))
      git.exec('COMMIT')
      if (fault === 'after_git') throw crash
      return { kind: 'committed', proof }
    },
    inspectReceipt(op): GitInspection {
      inspectCalls++
      assert(lock.has(op.canonicalRepoId))
      const receipt = git.prepare('SELECT proof FROM receipts WHERE repo=?').get(op.canonicalRepoId)
      if (receipt) return { kind: 'committed', proof: JSON.parse(String(receipt.proof)) }
      const ref = git.prepare('SELECT * FROM refs WHERE repo=?').get(op.canonicalRepoId)
      if (!ref) return { kind: 'unknown' }
      return { kind: 'not_committed', targetRef: 'refs/heads/' + ref.branch, targetHead: String(ref.head) }
    },
    clearReceipt(receiptId, proof) {
      clearCalls++
      assert.equal(db.isTransaction, false)
      const op = journal.getOperation(proof.operationId)!
      assert(lock.has(op.canonicalRepoId))
      assert.equal(op.stage, 'sql_recorded', 'no receipt deletion before acceptance transaction commits')
      assert.equal(receiptId, proof.receiptId)
      const expected = git.prepare('SELECT * FROM receipts WHERE repo=?').get(op.canonicalRepoId)
      if (!expected) return 'absent'
      if (expected.id !== receiptId || JSON.stringify(JSON.parse(String(expected.proof))) !== JSON.stringify(proof)) {
        return 'mismatch'
      }
      if (fault === 'before_clear') throw crash
      git.prepare('DELETE FROM receipts WHERE repo=? AND id=?').run(op.canonicalRepoId, receiptId)
      if (fault === 'after_clear') throw crash
      return 'cleared'
    },
  }

  const sql: SqlRecorder = {
    recordAcceptance(op, proof, transaction): AcceptanceResult {
      recordCalls++
      assert(lock.has(op.canonicalRepoId))
      assert.equal(db.isTransaction, true)
      assert.equal(journal.getOperation(op.operationId)?.stage, 'git_committed')
      assert.equal(git.prepare('SELECT id FROM receipts WHERE repo=?').get(op.canonicalRepoId)?.id, proof.receiptId)
      transaction.prepare('INSERT INTO run_commits VALUES(?,?)').run(op.runId, proof.newRef)
      const event = transaction.prepare('INSERT INTO accepted_events(deliveryKey,runId) VALUES(?,?)')
        .run(op.deliveryKey, op.runId)
      const docJobKey = needDocJob ? 'doc-' + op.deliveryKey : null
      if (docJobKey) transaction.prepare('INSERT INTO doc_jobs VALUES(?,?)').run(docJobKey, op.deliveryKey)
      if (fault === 'during_sql') throw crash
      return { acceptedEventId: Number(event.lastInsertRowid), docJobKey }
    },
  }

  function connect() {
    db = new DatabaseSync(journalPath)
    git = new DatabaseSync(gitPath)
    open = true
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS run_commits (runId TEXT PRIMARY KEY, commitHash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accepted_events (id INTEGER PRIMARY KEY, deliveryKey TEXT NOT NULL UNIQUE, runId TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS doc_jobs (id TEXT PRIMARY KEY, deliveryKey TEXT NOT NULL UNIQUE);
    `)
    git.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS refs (repo TEXT PRIMARY KEY, branch TEXT NOT NULL, head TEXT NOT NULL, publishes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (repo TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, proof TEXT NOT NULL);
    `)
    git.prepare("INSERT OR IGNORE INTO refs VALUES(?, 'main', ?, 0)").run('repo-1', oldHead)
    git.prepare("INSERT OR IGNORE INTO refs VALUES(?, 'main', ?, 0)").run('repo-2', oldHead)
    journal = new PublishJournal(db, fakeGit, sql)
    assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 2)
  }

  function disconnect() {
    if (!open) return
    assert.equal(db.isTransaction, false)
    for (const reader of readers.splice(0)) reader.close()
    db.close()
    git.close()
    closeCount++
    open = false
  }

  t.after(() => {
    disconnect()
    rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 })
    assert.equal(existsSync(temp), false)
  })
  connect()

  function counts(repo = 'repo-1') {
    return {
      publishes: git.prepare('SELECT publishes FROM refs WHERE repo=?').get(repo)!.publishes,
      commits: db.prepare('SELECT count(*) AS n FROM run_commits').get()!.n,
      acceptances: db.prepare('SELECT count(*) AS n FROM accepted_events').get()!.n,
      docJobs: db.prepare('SELECT count(*) AS n FROM doc_jobs').get()!.n,
      receipts: git.prepare('SELECT count(*) AS n FROM receipts WHERE repo=?').get(repo)!.n,
    }
  }

  return {
    get journal() { return journal },
    get db() { return db },
    get git() { return git },
    get closeCount() { return closeCount },
    callCounts: () => ({ publishCalls, recordCalls, inspectCalls, clearCalls }),
    counts,
    fault(next?: Fault) { fault = next },
    withoutDocJob() { needDocJob = false },
    beforePublish(hook?: typeof beforePublish) { beforePublish = hook },
    move(branch: string, head: string) { git.prepare('UPDATE refs SET branch=?,head=? WHERE repo=?').run(branch, head, 'repo-1') },
    reopen() { disconnect(); connect() },
    secondCoordinator() {
      const second = new DatabaseSync(journalPath)
      readers.push(second)
      return new PublishJournal(second, fakeGit, sql)
    },
  }
}

test('双窗乱序：同 request 与同交付别名仅发布/落账一次，跨重开保持完整结果', async t => {
  const f = fixture(t)
  const second = f.secondCoordinator()
  let proceed!: () => void
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { proceed = resolve })
  f.beforePublish(async () => { enter(); await gate })
  const a = f.journal.publish(grant())
  await entered
  const b = second.publish(grant())
  const c = second.publish(grant({ requestId: 'request-2' }))
  proceed()
  const [first, same, alias] = (await Promise.all([a, b, c])).map(operation)
  assert.equal(first.stage, 'cleaned')
  assert.deepEqual(same, first)
  assert.deepEqual(alias, first)
  assert.equal(first.gitProof?.mergedTree, oid('d'))
  assert.notEqual(first.gitProof?.mergedTree, first.sourceTree, '合并树不要求等于交付源树')
  assert.deepEqual(f.counts(), { publishes: 1, commits: 1, acceptances: 1, docJobs: 1, receipts: 0 })
  assert.equal(f.callCounts().publishCalls, 1)
  f.reopen()
  assert.deepEqual(operation(await f.journal.publish(grant({ requestId: 'request-2' }))), first)
  assert.deepEqual(await f.journal.publish(grant({ requestId: 'request-2', taskRevision: 8 })), { outcome: 'request_mismatch' })
})

test('已记录请求的每个指纹字段变化均拒绝；不同请求不得复用不同授权', async t => {
  const f = fixture(t)
  const original = grant()
  const changed: Partial<PublishGrant>[] = [
    {canonicalRepoId:'repo-2'}, {projectId:'project-2'}, {taskId:'task-2'}, {runId:'run-2'},
    {targetBranch:'other'}, {sourceTree:oid('7')}, {taskRevision:8}, {bindingRevision:5},
    {sourceHead:oid('8')}, {base:oid('9')}, {expectedTargetHead:externalHead},
  ]
  const first = operation(await f.journal.publish(original))
  f.reopen()
  for (const change of changed) {
    assert.deepEqual(await f.journal.publish({ ...original, ...change }), { outcome: 'request_mismatch' }, Object.keys(change)[0])
  }
  assert.deepEqual(await f.journal.publish({ ...original, requestId:'request-2', taskRevision:8 }),
    {outcome:'delivery_mismatch'})
  assert.deepEqual(await f.journal.publish({ ...original, requestId:'request-2' }), {outcome:'request_mismatch'})
  assert.deepEqual(operation(await f.journal.publish(original)), first)
  assert.equal(f.callCounts().publishCalls, 1)
})

test('仓库内不同项目也串行；不同仓库可在慢 Git I/O 期间完成', async t => {
  const f = fixture(t)
  let unblock!: () => void
  let firstEntered!: () => void
  const entered = new Promise<void>(resolve => { firstEntered = resolve })
  const gate = new Promise<void>(resolve => { unblock = resolve })
  f.beforePublish(async op => { if (op.requestId === 'request-1') { firstEntered(); await gate } })
  const a = f.journal.publish(grant())
  await entered
  const sameRepo = f.journal.publish(grant({ requestId:'request-2', projectId:'project-2', runId:'run-2',
    expectedTargetHead: newHead }))
  try {
    const otherRepo = operation(await f.journal.publish(grant({ requestId:'request-3', canonicalRepoId:'repo-2',
      runId:'run-3' })))
    assert.equal(otherRepo.stage, 'cleaned')
    assert.equal(f.callCounts().publishCalls, 2, '同仓库请求仍在等第一笔')
  } finally { unblock() }
  assert.equal(operation(await a).stage, 'cleaned')
  assert.equal(operation(await sameRepo).stage, 'cleaned')
  assert.deepEqual(f.counts(), { publishes: 2, commits: 3, acceptances: 3, docJobs: 3, receipts: 0 })
})

test('在线恢复与上述发布共用仓库锁，不会过早将 prepared 判为没有提交', async t => {
  const f = fixture(t)
  let unblock!: () => void
  let firstEntered!: () => void
  const entered = new Promise<void>(resolve => { firstEntered = resolve })
  const gate = new Promise<void>(resolve => { unblock = resolve })
  f.beforePublish(async () => { firstEntered(); await gate })
  const pending = f.journal.publish(grant())
  await entered
  const recovery = f.secondCoordinator().recoverPendingOperations()
  unblock()
  assert.equal(operation(await pending).stage, 'cleaned')
  assert.deepEqual(await recovery, [])
  assert.equal(f.callCounts().inspectCalls, 0)
})

for (const [name, branch, head, reason] of [
  ['同 SHA 已切其他分支', 'other', oldHead, 'branch_changed'],
  ['目标 SHA 漂移', 'main', externalHead, 'target_drift'],
] as const) {
  test(name + '：CAS 前明确拒绝，重验新请求可发布', async t => {
    const f = fixture(t)
    f.move(branch, head)
    const failed = operation(await f.journal.publish(grant()))
    assert.equal(failed.stage, 'failed_before_git')
    assert.equal(failed.lastError?.code, reason)
    assert.deepEqual(f.counts(), { publishes: 0, commits: 0, acceptances: 0, docJobs: 0, receipts: 0 })
    f.move('main', oldHead)
    f.reopen()
    assert.deepEqual(operation(await f.journal.publish(grant())), failed)
    assert.equal(f.callCounts().publishCalls, 1)
    assert.equal(operation(await f.journal.publish(grant({ requestId: 'revalidated' }))).stage, 'cleaned')
    assert.equal(f.counts().publishes, 1)
  })
}

for (const [fault, durableStage, beforeRecovery] of [
  ['before_git', 'prepared', { publishes: 0, commits: 0, acceptances: 0, docJobs: 0, receipts: 0 }],
  ['after_git', 'prepared', { publishes: 1, commits: 0, acceptances: 0, docJobs: 0, receipts: 1 }],
  ['during_sql', 'git_committed', { publishes: 1, commits: 0, acceptances: 0, docJobs: 0, receipts: 1 }],
  ['before_clear', 'sql_recorded', { publishes: 1, commits: 1, acceptances: 1, docJobs: 1, receipts: 1 }],
  ['after_clear', 'sql_recorded', { publishes: 1, commits: 1, acceptances: 1, docJobs: 1, receipts: 0 }],
] as const) {
  test('崩溃点 ' + fault + '，实际关闭并重新打开 Git 替身与业务 SQLite 两次', async t => {
    const f = fixture(t)
    f.fault(fault)
    await assert.rejects(f.journal.publish(grant()), error => error === crash)
    const interrupted = operation(await f.journal.publish(grant()))
    assert.equal(interrupted.stage, durableStage, '重放只能观察，不返工或重复 CAS')
    assert.deepEqual(f.counts(), beforeRecovery)
    f.reopen()
    f.fault()
    const firstRecovery = await f.journal.recoverPendingOperations()
    assert.equal(firstRecovery.length, 1)
    assert.equal(firstRecovery[0].operationId, interrupted.operationId)
    if (fault === 'before_git') {
      assert.equal(firstRecovery[0].stage, 'failed_before_git')
      assert.equal(firstRecovery[0].lastError?.code, 'no_commit_verified')
      assert.deepEqual(f.counts(), beforeRecovery, '不得自动重新 CAS')
      assert.equal(operation(await f.journal.publish(grant({ requestId: 'revalidated' }))).stage, 'cleaned')
    } else {
      assert.equal(firstRecovery[0].stage, 'cleaned')
      assert.equal(f.callCounts().publishCalls, 1, '恢复不重新执行 Git 发布')
    }
    f.reopen()
    assert.equal(f.closeCount, 2)
    assert.deepEqual(await f.journal.recoverPendingOperations(), [])
    assert.deepEqual(f.counts(), { publishes: 1, commits: 1, acceptances: 1, docJobs: 1, receipts: 0 })
    assert.equal(f.db.prepare('SELECT commitHash FROM run_commits WHERE runId=?').get('run-1')?.commitHash, newHead)
  })
}

test('外部 ref 前移且无本次回执，必须人工核实且暂停同仓新发布', async t => {
  const f = fixture(t)
  f.fault('before_git')
  await assert.rejects(f.journal.publish(grant()), error => error === crash)
  f.reopen()
  f.move('main', externalHead)
  f.fault()
  const [blocked] = await f.journal.recoverPendingOperations()
  assert.equal(blocked.stage, 'needs_manual_verification')
  assert.equal(blocked.lastError?.code, 'git_commit_uncertain')
  assert.match(blocked.lastError!.nextStep, /勿猜测补账/)
  assert.deepEqual(await f.journal.publish(grant({ requestId: 'new', runId: 'other' })), {
    outcome: 'repository_blocked', operationId: blocked.operationId,
  })
  f.reopen()
  assert.deepEqual(await f.journal.recoverPendingOperations(), [])
  assert.deepEqual(f.counts(), { publishes: 0, commits: 0, acceptances: 0, docJobs: 0, receipts: 0 })
  assert.equal(f.git.prepare("SELECT head FROM refs WHERE repo='repo-1'").get()?.head, externalHead)
})

test('提交回执操作 ID/指纹/分支/旧 SHA 任一不匹配均不补账、不清回执', async t => {
  for (const altered of [
    { operationId:'unrelated' }, { fingerprint:'other' }, { targetRef:'refs/heads/other' },
    { oldRef:externalHead }, { receiptId:'' },
  ]) {
    await t.test(Object.keys(altered)[0], async subt => {
      const f = fixture(subt)
      f.fault('after_git')
      await assert.rejects(f.journal.publish(grant()), error => error === crash)
      const row = f.git.prepare("SELECT proof FROM receipts WHERE repo='repo-1'").get()!
      f.git.prepare("UPDATE receipts SET proof=? WHERE repo='repo-1'").run(JSON.stringify({ ...JSON.parse(String(row.proof)), ...altered }))
      f.reopen()
      f.fault()
      const [blocked] = await f.journal.recoverPendingOperations()
      assert.equal(blocked.stage, 'needs_manual_verification')
      assert.equal(blocked.lastError?.code, 'receipt_mismatch')
      assert.equal(f.callCounts().clearCalls, 0)
      assert.deepEqual(f.counts(), { publishes: 1, commits: 0, acceptances: 0, docJobs: 0, receipts: 1 })
    })
  }
})

test('已落账不移除不同 receiptId；不应建文档单时始终为零', async t => {
  const f = fixture(t)
  f.withoutDocJob()
  f.fault('before_clear')
  await assert.rejects(f.journal.publish(grant()), error => error === crash)
  f.git.prepare("UPDATE receipts SET id='unrelated' WHERE repo='repo-1'").run()
  f.reopen()
  f.fault()
  const [blocked] = await f.journal.recoverPendingOperations()
  assert.equal(blocked.stage, 'needs_manual_verification')
  assert.equal(blocked.lastError?.code, 'receipt_cleanup_uncertain')
  assert.equal(blocked.sqlResult?.docJobKey, null)
  assert.deepEqual(f.counts(), { publishes: 1, commits: 1, acceptances: 1, docJobs: 0, receipts: 1 })
  f.reopen()
  assert.deepEqual(await f.journal.recoverPendingOperations(), [])
  assert.equal(f.git.prepare("SELECT id FROM receipts WHERE repo='repo-1'").get()?.id, 'unrelated')
  assert.equal(f.callCounts().recordCalls, 1)
})

test('拒绝尚在调用方事务内的发布与恢复，不发 Git', async t => {
  const f = fixture(t)
  f.db.exec('BEGIN IMMEDIATE')
  try {
    await assert.rejects(f.journal.publish(grant()), /own SQLite transaction/)
    await assert.rejects(f.journal.recoverPendingOperations(), /own SQLite transaction/)
    assert.equal(f.callCounts().publishCalls, 0)
  } finally { f.db.exec('ROLLBACK') }
})

test('即使业务写入成功，sql_recorded 阶段更新失败也回滚整个 SQLite 事务', async t => {
  const f = fixture(t)
  f.db.exec("CREATE TRIGGER reject_transition BEFORE UPDATE ON publish_operations "
    + "WHEN NEW.stage='sql_recorded' BEGIN SELECT RAISE(ABORT,'fixture rejects stage'); END;")
  await assert.rejects(f.journal.publish(grant()), /fixture rejects stage/)
  assert.deepEqual(f.counts(), { publishes: 1, commits: 0, acceptances: 0, docJobs: 0, receipts: 1 })
  assert.equal(operation(await f.journal.publish(grant())).stage, 'git_committed')
  f.db.exec('DROP TRIGGER reject_transition')
  f.reopen()
  const [restored] = await f.journal.recoverPendingOperations()
  assert.equal(restored.stage, 'cleaned')
  f.reopen()
  assert.deepEqual(await f.journal.recoverPendingOperations(), [])
  assert.deepEqual(f.counts(), { publishes: 1, commits: 1, acceptances: 1, docJobs: 1, receipts: 0 })
  assert.equal(f.callCounts().publishCalls, 1)
})
