import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { freezeWorktreeAsync, GitAsyncError, gitAsync } from '../src/git-async.ts'
import { createGitPublishAdapter, resolveCanonicalRepoId, type GitPublishAdapterOptions } from '../src/git-publish-adapter.ts'
import { PublishJournal, type GitProof, type PublishGrant, type PublishResult,
  type SqlRecorder } from '../src/publish-journal.ts'

const exec = promisify(execFile)
const git = async (cwd: string, ...args: string[]) => (await gitAsync(cwd, args)).stdout.trim()
function legacyRefQueries(onQuery?: (...args: Parameters<typeof gitAsync>) => ReturnType<typeof gitAsync> | undefined) {
  let unsupported = 0
  const queryRef: typeof gitAsync = (cwd, args, options) => {
    if (args[0] === 'show-ref' && args[1] === '--exists') {
      unsupported++
      return Promise.reject(new GitAsyncError('GIT_FAILED', 'Legacy Git: unsupported option', 129))
    }
    return onQuery?.(cwd, args, options) ?? gitAsync(cwd, args, options)
  }
  return {queryRef, get unsupported() { return unsupported }}
}

const localTestEnv: NodeJS.ProcessEnv = {...process.env, GIT_TERMINAL_PROMPT: '0'}
const receiptPrefix = 'refs/ao/publish-receipts/'
const databaseCounts = (db: DatabaseSync) => ['run_commits', 'acceptances', 'docs'].map(
  table => db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n
)

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'p'))
  const connections = new Set<DatabaseSync>()
  t.after(async () => {
    for (const db of connections) db.close()
    await rm(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 50})
    await assert.rejects(access(dir), {code: 'ENOENT'})
  })
  const root = path.join(dir, 'r')
  const source = path.join(dir, 's')
  await mkdir(root)
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.email', 'fixture@example.invalid')
  await git(root, 'config', 'user.name', 'Fixture')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await git(root, 'config', 'core.autocrlf', 'false')
  await git(root, 'config', 'core.hooksPath', path.join(dir, 'no-hooks'))
  await writeFile(path.join(root, 'shared.txt'), 'base\n')
  await git(root, 'add', '--all')
  await git(root, 'commit', '-m', 'Base')
  const base = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'worktree', 'add', '-b', 'worker/fixture', source, base)
  const canonicalRepoId = await resolveCanonicalRepoId(root)
  assert.equal(await resolveCanonicalRepoId(source), canonicalRepoId)
  const dbPath = path.join(dir, 'journal.sqlite')
  function openDb() {
    const db = new DatabaseSync(dbPath)
    connections.add(db)
    db.exec('CREATE TABLE IF NOT EXISTS run_commits (delivery TEXT PRIMARY KEY, sha TEXT);'
      + 'CREATE TABLE IF NOT EXISTS acceptances (delivery TEXT PRIMARY KEY, sha TEXT);'
      + 'CREATE TABLE IF NOT EXISTS docs (delivery TEXT PRIMARY KEY, sha TEXT);')
    return db
  }
  function close(db: DatabaseSync) { connections.delete(db); db.close() }
  const acceptance: SqlRecorder = {
    recordAcceptance(operation, proof, db) {
      db.prepare('INSERT INTO run_commits VALUES (?, ?)').run(operation.deliveryKey, proof.newRef)
      db.prepare('INSERT INTO acceptances VALUES (?, ?)').run(operation.deliveryKey, proof.newRef)
      db.prepare('INSERT INTO docs VALUES (?, ?)').run(operation.deliveryKey, proof.newRef)
      return {acceptedEventId: 'approved-' + operation.deliveryKey, docJobKey: 'doc-' + operation.deliveryKey}
    },
  }
  function adapter(extra: Partial<GitPublishAdapterOptions> = {}) {
    return createGitPublishAdapter({repoRoot: root,
      resolveSource: async () => ({cwd: source, branch: 'worker/fixture'}), ...extra})
  }
  async function grant(extra: Partial<PublishGrant> = {}): Promise<PublishGrant> {
    const {head, tree} = await freezeWorktreeAsync({cwd: source})
    assert.ok(head)
    return {canonicalRepoId, requestId: 'request', projectId: 'project', taskId: 'task',
      runId: 'run', taskRevision: 3, bindingRevision: 1, sourceHead: head, sourceTree: tree, base,
      expectedTargetHead: await git(root, 'rev-parse', 'main'), targetBranch: 'main', ...extra}
  }
  async function refs() { return (await git(root, 'for-each-ref', '--format=%(refname)', receiptPrefix))
    .split(/\r?\n/).filter(Boolean) }
  async function changes() { return Number(await git(root, 'rev-list', '--count', '--first-parent', base + '..main')) }
  return {dir, root, source, base, canonicalRepoId, dbPath, adapter, grant, openDb, close, refs, changes, acceptance}
}

function op(result: PublishResult) {
  assert.equal(result.outcome, 'operation')
  if (result.outcome !== 'operation') throw new Error('Expected an operation.')
  return result.operation
}

describe('Git publish adapter integration', {concurrency: 3}, () => {
  test('ordinary publication on legacy Git resolves a packed target and keeps receipts until SQLite', async t => {
    const f = await fixture(t)
    const legacy = legacyRefQueries()
    await writeFile(path.join(f.source, 'source.txt'), 'worker contents\n')
    await writeFile(path.join(f.root, 'local-notes.txt'), 'keep me\n')
    const grant = await f.grant()
    const db = f.openDb()
    await git(f.root, 'pack-refs', '--all')
    await assert.rejects(access(path.join(f.root, '.git', 'refs', 'heads', 'main')), {code: 'ENOENT'})
    const rec: SqlRecorder = {
      recordAcceptance(operation, proof, conn) {
        assert.equal(operation.stage, 'git_committed')
        assert.ok(db.isTransaction)
        return f.acceptance.recordAcceptance(operation, proof, conn)
      },
    }
    const gitAdapter = f.adapter({
      queryRef: legacy.queryRef,
      async afterCas(_, proof) {
        assert.deepEqual(await f.refs(), [receiptPrefix + proof.receiptId])
        assert.equal(await git(f.root, 'rev-parse', 'main'), proof.newRef)
        await assert.rejects(access(path.join(f.root, 'source.txt')), {code: 'ENOENT'})
        assert.deepEqual(databaseCounts(db), [0, 0, 0])
      },
    })
    const clear = gitAdapter.clearReceipt.bind(gitAdapter)
    gitAdapter.clearReceipt = async (key, proof) => {
      assert.deepEqual(databaseCounts(db), [1, 1, 1])
      assert.equal(db.prepare('SELECT stage FROM publish_operations').get()?.stage, 'sql_recorded')
      assert.deepEqual(await f.refs(), [receiptPrefix + key])
      return clear(key, proof)
    }
    const result = op(await new PublishJournal(db, gitAdapter, rec).publish(grant))
    assert.equal(result.stage, 'cleaned')
    assert.equal(legacy.unsupported, 1, 'the old CLI rejected the capability probe')
    const proof = result.gitProof!
    assert.equal(await git(f.root, 'rev-parse', 'main^1'), f.base)
    assert.equal(await git(f.root, 'rev-parse', 'main^2'), proof.sourceCommit)
    assert.equal(await readFile(path.join(f.root, 'source.txt'), 'utf8'), 'worker contents\n')
    assert.equal(await readFile(path.join(f.root, 'local-notes.txt'), 'utf8'), 'keep me\n')
    assert.equal(await git(f.root, 'status', '--porcelain', '--untracked-files=no'), '')
    assert.equal(await git(f.source, 'rev-parse', 'HEAD'), grant.sourceHead)
    assert.equal(await git(f.source, 'status', '--porcelain'), '?? source.txt')
    assert.deepEqual(await f.refs(), [])
    assert.equal(await f.changes(), 1)
  })

  test('fork delivery publishes only the explicit fork delta, with a single target parent', async t => {
    const f = await fixture(t)
    await writeFile(path.join(f.source, 'inherited.txt'), 'parent draft, not accepted\n')
    await git(f.source, 'add', '--all')
    await git(f.source, 'commit', '-m', 'Unaccepted parent')
    const forkBase = await git(f.source, 'rev-parse', 'HEAD')
    await writeFile(path.join(f.source, 'child.txt'), 'child\n')
    const grant = await f.grant({base: forkBase})
    const gitAdapter = f.adapter({resolveSource: () => ({cwd: f.source, forkBase})})
    const result = op(await new PublishJournal(f.openDb(), gitAdapter, f.acceptance).publish(grant))
    assert.equal(result.stage, 'cleaned')
    assert.equal(await git(f.root, 'show', '-s', '--format=%P', 'main'), f.base)
    assert.equal(await git(f.root, 'show', 'main:child.txt'), 'child')
    await assert.rejects(git(f.root, 'show', 'main:inherited.txt'))
    assert.equal(await git(f.root, 'rev-parse', 'refs/ao/published-sources/' + result.gitProof!.sourceCommit),
      result.gitProof!.sourceCommit)
    assert.deepEqual(await f.refs(), [])
  })

  test('legacy Git recovers an exact zero-delta receipt across SQLite restarts', async t => {
    const f = await fixture(t)
    const legacy = legacyRefQueries()
    const grant = await f.grant()
    const db = f.openDb()
    const gitAdapter = f.adapter({queryRef: legacy.queryRef, hooks: {afterCas: () => { throw new Error('zero delta crash') }}})
    await assert.rejects(new PublishJournal(db, gitAdapter, f.acceptance).publish(grant), /zero delta crash/)
    assert.equal(await f.changes(), 0)
    assert.equal((await f.refs()).length, 1)
    assert.deepEqual(databaseCounts(db), [0, 0, 0])
    f.close(db)
    const reopened = f.openDb()
    const recovered = await new PublishJournal(reopened, f.adapter({queryRef: legacy.queryRef}), f.acceptance).recoverPendingOperations()
    assert.equal(legacy.unsupported, 2, 'both publication and recovery used the legacy path')
    assert.equal(recovered[0].stage, 'cleaned')
    assert.equal(recovered[0].gitProof?.oldRef, recovered[0].gitProof?.newRef)
    assert.deepEqual(databaseCounts(reopened), [1, 1, 1])
    assert.deepEqual(await f.refs(), [])
    assert.equal(await f.changes(), 0)
    f.close(reopened)
    const second = f.openDb()
    assert.deepEqual(await new PublishJournal(second, f.adapter(), f.acceptance).recoverPendingOperations(), [])
    assert.deepEqual(databaseCounts(second), [1, 1, 1])
    assert.deepEqual(await f.refs(), [])
    assert.equal(await f.changes(), 0)
  })

  for (const expected of ['missing', 'packed evidence', 'broken warning', 'lookup error'] as const) {
    test('legacy Git recovery classifies ' + expected + ' conservatively', async t => {
      const f = await fixture(t)
      const grant = await f.grant()
      const first = f.openDb()
      const interrupted = f.adapter({hooks: {beforeCas: () => { throw new Error('fixture interrupted before CAS') }}})
      await assert.rejects(new PublishJournal(first, interrupted, f.acceptance).publish(grant), /fixture interrupted/)
      f.close(first)

      let comparisons = 0
      const legacy = legacyRefQueries((_cwd, args) => {
        const receipt = args.at(-1)
        if (!receipt?.startsWith(receiptPrefix)) return
        if (args[0] === 'show-ref' && args[1] === '--verify' && expected === 'lookup error') {
          return Promise.reject(new GitAsyncError('GIT_FAILED', 'Fixture lookup failure', 1))
        }
        if (args[0] === 'for-each-ref') {
          comparisons++
          if (expected === 'packed evidence') return Promise.resolve({stdout: receipt + '\n', stderr: '', exitCode: 0})
          if (expected === 'broken warning') {
            return Promise.resolve({stdout: '', stderr: 'warning: fixture ref could not be enumerated', exitCode: 0})
          }
        }
      })
      const db = f.openDb()
      const recovery = new PublishJournal(db, f.adapter({queryRef: legacy.queryRef}), f.acceptance)
      if (expected === 'lookup error') {
        await assert.rejects(recovery.recoverPendingOperations(), {code: 'GIT_FAILED', exitCode: 1})
        assert.equal(db.prepare('SELECT stage FROM publish_operations').get()?.stage, 'prepared')
        assert.equal(comparisons, 0, 'unexpected status must not trigger an absence query')
      } else {
        const [result] = await recovery.recoverPendingOperations()
        assert.equal(result.stage, expected === 'missing' ? 'failed_before_git' : 'needs_manual_verification')
        assert.equal(result.lastError?.code, expected === 'missing' ? 'no_commit_verified' : 'git_commit_uncertain')
        assert.equal(comparisons, expected === 'missing' ? 2 : 1)
      }
      assert.equal(legacy.unsupported, 1)
      assert.equal(await git(f.root, 'rev-parse', 'main'), f.base)
      assert.deepEqual(databaseCounts(db), [0, 0, 0])
      assert.deepEqual(await f.refs(), [])
    })
  }

  for (const item of [
    ['tracked target worktree edit', 'dirty_worktree'],
    ['untracked destination collision', 'dirty_worktree'],
    ['ignored destination collision', 'dirty_worktree'],
    ['same-SHA symbolic target branch switch', 'branch_changed'],
    ['target ref has advanced', 'target_drift'],
    ['three-way conflict', 'conflict'],
    ['unknown native HEAD.lock', 'unknown_lock'],
    ['unknown native index.lock', 'unknown_lock'],
    ['source worktree drift', 'authorization_stale'],
    ['grant is revoked at the final check', 'authorization_stale'],
  ] as const) {
    test('fails safely before Git publication: ' + item[0], async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'source.txt'), 'source\n')
      if (item[0] === 'three-way conflict') {
        await writeFile(path.join(f.source, 'shared.txt'), 'source edit\n')
        await writeFile(path.join(f.root, 'shared.txt'), 'target edit\n')
        await git(f.root, 'add', '--all')
        await git(f.root, 'commit', '-m', 'Conflicting target')
      }
      if (item[0] === 'ignored destination collision') {
        // Linked worktrees share info/exclude. Stage the source path before
        // adding that exclude so it remains in the authorized source tree.
        await git(f.source, 'add', '--', 'source.txt')
        await git(f.source, 'commit', '-m', 'Reviewed source path')
      }
      const grant = await f.grant()
      let nativeLock: string | undefined
      if (item[0] === 'tracked target worktree edit') await writeFile(path.join(f.root, 'shared.txt'), 'local edits\n')
      if (item[0] === 'untracked destination collision' || item[0] === 'ignored destination collision') {
        if (item[0].startsWith('ignored')) await writeFile(path.join(f.root, '.git', 'info', 'exclude'), 'source.txt\n')
        await writeFile(path.join(f.root, 'source.txt'), 'local-only notes\n')
      }
      if (item[0] === 'same-SHA symbolic target branch switch') {
        await git(f.root, 'switch', '-c', 'other')
        assert.equal(await git(f.root, 'rev-parse', 'HEAD'), grant.expectedTargetHead)
      }
      if (item[0] === 'target ref has advanced') await git(f.root, 'commit', '--allow-empty', '-m', 'External advance')
      if (item[1] === 'unknown_lock') {
        nativeLock = path.join(f.root, '.git', item[0].endsWith('HEAD.lock') ? 'HEAD.lock' : 'index.lock')
        await writeFile(nativeLock, 'unknown owner\n')
      }
      if (item[0] === 'source worktree drift') await writeFile(path.join(f.source, 'source.txt'), 'different after approval\n')
      const before = await git(f.root, 'rev-parse', 'main')
      const db = f.openDb()
      const adapter = f.adapter(item[0].startsWith('grant is revoked') ? {isAuthorized: async () => false} : {})
      const rejected = op(await new PublishJournal(db, adapter, f.acceptance).publish(grant))
      assert.equal(rejected.stage, 'failed_before_git')
      assert.equal(rejected.lastError?.code, item[1])
      assert.equal(await git(f.root, 'rev-parse', 'main'), before)
      assert.deepEqual(databaseCounts(db), [0, 0, 0])
      assert.deepEqual(await f.refs(), [])
      if (nativeLock) assert.equal(await readFile(nativeLock, 'utf8'), 'unknown owner\n')
      if (item[0].includes('destination collision')) assert.equal(
        await readFile(path.join(f.root, 'source.txt'), 'utf8'), 'local-only notes\n')
    })
  }

  test('two journals and separate SQLite connections serialize duplicate approvals', async t => {
    const f = await fixture(t)
    await writeFile(path.join(f.source, 'source.txt'), 'delivery\n')
    const g = await f.grant()
    const db1 = f.openDb(), db2 = f.openDb()
    let cas = 0
    const hooks = {beforeCas() { cas++ }}
    const a = new PublishJournal(db1, f.adapter({hooks}), f.acceptance)
    const b = new PublishJournal(db2, f.adapter({hooks}), f.acceptance)
    const results = (await Promise.all([a.publish(g), b.publish(g), b.publish({...g, requestId: 'distinct'})])).map(op)
    assert.equal(new Set(results.map(x => x.operationId)).size, 1)
    assert.equal(cas, 1)
    assert.ok(results.every(x => x.stage === 'cleaned'))
    assert.equal(await f.changes(), 1)
    assert.deepEqual(databaseCounts(db1), [1, 1, 1])
    assert.deepEqual(await f.refs(), [])
  })

  for (const checkpoint of ['before-cas', 'after-cas', 'before-sql', 'before-clear'] as const) {
    test('recovers ' + checkpoint + ' across two real SQLite reopens', async t => {
      const f = await fixture(t)
      await writeFile(path.join(f.source, 'new.txt'), 'one delivery\n')
      const g = await f.grant()
      const db = f.openDb()
      const crash = () => { throw new Error('injected crash: ' + checkpoint) }
      const adapter = f.adapter({hooks: {
        ...(checkpoint === 'before-cas' ? {async beforeCas() {
          assert.equal(await git(f.root, 'rev-parse', 'refs/heads/main'), g.expectedTargetHead)
          assert.deepEqual(await f.refs(), [])
          crash()
        }} : {}),
        ...(checkpoint === 'after-cas' ? {async afterCas(_, proof) {
          assert.equal(await git(f.root, 'rev-parse', 'refs/heads/main'), proof.newRef)
          assert.deepEqual(await f.refs(), [receiptPrefix + proof.receiptId])
          assert.deepEqual(databaseCounts(db), [0, 0, 0])
          crash()
        }} : {}),
      }})
      if (checkpoint === 'before-clear') adapter.clearReceipt = async () => crash()
      const sql = checkpoint === 'before-sql' ? {recordAcceptance: crash} : f.acceptance
      await assert.rejects(new PublishJournal(db, adapter, sql).publish(g), /injected crash/)
      assert.equal(db.prepare('SELECT stage FROM publish_operations').get()?.stage,
        checkpoint === 'before-sql' ? 'git_committed' : checkpoint === 'before-clear' ? 'sql_recorded' : 'prepared')
      assert.equal((await f.refs()).length, checkpoint === 'before-cas' ? 0 : 1)
      if (checkpoint === 'after-cas') {
        assert.equal(await f.changes(), 1)
        await assert.rejects(access(path.join(f.root, 'new.txt')), {code: 'ENOENT'})
      }
      f.close(db)
      const first = f.openDb()
      const journal = new PublishJournal(first, f.adapter(), f.acceptance)
      const recovery = await journal.recoverPendingOperations()
      assert.equal(recovery.length, 1)
      if (checkpoint === 'before-cas') {
        assert.equal(recovery[0].stage, 'failed_before_git')
        assert.equal(recovery[0].lastError?.code, 'no_commit_verified')
        assert.equal(await f.changes(), 0)
        assert.deepEqual(databaseCounts(first), [0, 0, 0])
        // Zero evidence before CAS must not silently republish. A fresh explicit
        // authorization is allowed after definitive not-committed recovery.
        assert.equal(op(await journal.publish({...g, requestId: 'fresh-approved-request'})).stage, 'cleaned')
      } else assert.equal(recovery[0].stage, 'cleaned')
      assert.equal(await f.changes(), 1)
      assert.deepEqual(databaseCounts(first), [1, 1, 1])
      assert.equal(await readFile(path.join(f.root, 'new.txt'), 'utf8'), 'one delivery\n')
      assert.deepEqual(await f.refs(), [])
      f.close(first)
      const second = f.openDb()
      assert.deepEqual(await new PublishJournal(second, f.adapter(), f.acceptance).recoverPendingOperations(), [])
      assert.equal(await f.changes(), 1)
      assert.deepEqual(databaseCounts(second), [1, 1, 1])
      assert.deepEqual(await f.refs(), [])
    })
  }

  for (const hasDelta of [true, false]) {
    test('ref transaction rolls back its receipt on a real CAS race (' +
      (hasDelta ? 'changed tree' : 'zero delta') + ')', async t => {
      const f = await fixture(t)
      if (hasDelta) await writeFile(path.join(f.source, 'new.txt'), 'publish only if authorized and current\n')
      const grant = await f.grant()
      // Create a distinct commit with the same tree so the primary worktree
      // stays clean when a competing writer moves the target from the linked
      // worktree while the publisher owns the primary worktree's HEAD lock.
      const tree = await git(f.source, 'rev-parse', f.base + '^{tree}')
      const external = await git(f.source, 'commit-tree', tree, '-p', f.base, '-m', 'External ref advance')
      assert.notEqual(external, grant.expectedTargetHead)
      const db = f.openDb()
      let advanced = false
      const adapter = f.adapter({async isAuthorized() {
        // This runs after the adapter's final read of the old target. The
        // stale update (or verify, for zero delta) must be rejected by Git,
        // not merely by preflight, and the *paired* create must not persist.
        await git(f.source, 'update-ref', 'refs/heads/main', external, grant.expectedTargetHead)
        advanced = true
        return true
      }})
      await assert.rejects(new PublishJournal(db, adapter, f.acceptance).publish(grant), {code: 'GIT_FAILED'})
      assert.equal(advanced, true)
      assert.equal(await git(f.root, 'rev-parse', 'refs/heads/main'), external)
      assert.deepEqual(await f.refs(), [])
      await assert.rejects(access(path.join(f.root, 'new.txt')), {code: 'ENOENT'})
      assert.deepEqual(databaseCounts(db), [0, 0, 0])
      f.close(db)

      const first = f.openDb()
      const [recovered] = await new PublishJournal(first, f.adapter(), f.acceptance).recoverPendingOperations()
      assert.equal(recovered.stage, 'needs_manual_verification')
      assert.equal(recovered.gitProof, null)
      assert.deepEqual(databaseCounts(first), [0, 0, 0])
      f.close(first)

      const second = f.openDb()
      assert.deepEqual(await new PublishJournal(second, f.adapter(), f.acceptance).recoverPendingOperations(), [])
      assert.equal(await git(f.root, 'rev-parse', 'refs/heads/main'), external)
      assert.deepEqual(await f.refs(), [])
      assert.deepEqual(databaseCounts(second), [0, 0, 0])
    })
  }

  test('external advancement, without an exact receipt, requires manual verification', async t => {
    const f = await fixture(t)
    await writeFile(path.join(f.source, 'new.txt'), 'one delivery\n')
    const grant = await f.grant()
    const db = f.openDb()
    const adapter = f.adapter({hooks: {beforeCas() { throw new Error('before any ref update') }}})
    await assert.rejects(new PublishJournal(db, adapter, f.acceptance).publish(grant), /before any ref update/)
    f.close(db)
    await git(f.root, 'commit', '--allow-empty', '-m', 'unrelated external commit')
    const movedTo = await git(f.root, 'rev-parse', 'main')
    const first = f.openDb()
    const result = await new PublishJournal(first, f.adapter(), f.acceptance).recoverPendingOperations()
    assert.equal(result[0].stage, 'needs_manual_verification')
    assert.deepEqual(databaseCounts(first), [0, 0, 0])
    assert.equal(await git(f.root, 'rev-parse', 'main'), movedTo)
    f.close(first)
    const second = f.openDb()
    assert.deepEqual(await new PublishJournal(second, f.adapter(), f.acceptance).recoverPendingOperations(), [])
    assert.deepEqual(databaseCounts(second), [0, 0, 0])
  })

  test('clearReceipt refuses mismatched proof, preserves the exact object, and treats replay as absent', async t => {
    const f = await fixture(t)
    await writeFile(path.join(f.source, 'new.txt'), 'one delivery\n')
    const db = f.openDb()
    const adapter = f.adapter()
    const realClear = adapter.clearReceipt.bind(adapter)
    adapter.clearReceipt = async () => { throw new Error('interrupt before clearing') }
    const journal = new PublishJournal(db, adapter, f.acceptance)
    await assert.rejects(journal.publish(await f.grant()), /interrupt before clearing/)
    const row = db.prepare('SELECT gitProof FROM publish_operations').get()!
    const proof = JSON.parse(String(row.gitProof)) as GitProof
    assert.deepEqual(await f.refs(), [receiptPrefix + proof.receiptId])
    const object = await git(f.root, 'rev-parse', receiptPrefix + proof.receiptId)
    await adapter.withRepositoryLock(f.canonicalRepoId, async () => {
      assert.equal(await realClear(proof.receiptId, {...proof, newRef: proof.oldRef}), 'mismatch')
      assert.equal(await realClear(proof.receiptId, {...proof, operationId: 'some-other-operation'}), 'mismatch')
      assert.equal(await git(f.root, 'rev-parse', receiptPrefix + proof.receiptId), object)
      assert.equal(await realClear(proof.receiptId, proof), 'cleared')
      assert.equal(await realClear(proof.receiptId, proof), 'absent')
    })
  })

  test('an externally dirty recovery worktree is preserved, not reset over user files', async t => {
    const f = await fixture(t)
    await writeFile(path.join(f.source, 'new.txt'), 'one delivery\n')
    const db = f.openDb()
    const crashed = f.adapter({hooks: {afterCas() { throw new Error('CAS completed') }}})
    await assert.rejects(new PublishJournal(db, crashed, f.acceptance).publish(await f.grant()), /CAS completed/)
    f.close(db)
    await writeFile(path.join(f.root, 'new.txt'), 'external untracked notes\n')
    const reopened = f.openDb()
    const [result] = await new PublishJournal(reopened, f.adapter(), f.acceptance).recoverPendingOperations()
    assert.equal(result.stage, 'needs_manual_verification')
    assert.equal(await readFile(path.join(f.root, 'new.txt'), 'utf8'), 'external untracked notes\n')
    assert.equal((await f.refs()).length, 1)
    assert.deepEqual(databaseCounts(reopened), [0, 0, 0])
  })

  test('real child process exit releases repository lease and only its proven HEAD guard', async t => {
    const f = await fixture(t)
    await writeFile(path.join(f.source, 'new.txt'), 'delivery\n')
    const grant = await f.grant()
    const witness = path.join(f.dir, 'child-ready')
    const releaseFile = path.join(f.dir, 'child-release')
    const childScript = path.join(f.dir, 'worker.mjs')
    await writeFile(childScript, [
      'import { createGitPublishAdapter } from ' + JSON.stringify(new URL('../src/git-publish-adapter.ts', import.meta.url).href),
      'import { PublishJournal } from ' + JSON.stringify(new URL('../src/publish-journal.ts', import.meta.url).href),
      "import { DatabaseSync } from 'node:sqlite'",
      "import { access, writeFile } from 'node:fs/promises'",
      "import { setTimeout as wait } from 'node:timers/promises'",
      "import { tmpdir } from 'node:os'",
      'if (tmpdir() !== ' + JSON.stringify(f.dir) + ') throw new Error("Child temp must be inside the isolated fixture")',
      'const adapter = createGitPublishAdapter({ repoRoot: ' + JSON.stringify(f.root) + ',',
      '  resolveSource: () => ({cwd: ' + JSON.stringify(f.source) + "}),",
      '  hooks: {async afterCas(){',
      '    await writeFile(' + JSON.stringify(witness) + ', "ready");',
      '    for (let i = 0; i < 2_000; i++){',
      '      try { await access(' + JSON.stringify(releaseFile) + '); process.exit(73) } catch {}',
      '      await wait(25)',
      '    }',
      '    process.exit(74)',
      '  }}',
      '})',
      'const db = new DatabaseSync(' + JSON.stringify(f.dbPath) + ')',
      'await new PublishJournal(db, adapter, {recordAcceptance(){throw new Error("unexpected SQL")}})',
      '  .publish(' + JSON.stringify(grant) + ')',
    ].join('\n'))
    const db = f.openDb()
    f.close(db)
    const child = exec(process.execPath, ['--disable-warning=ExperimentalWarning', childScript],
      {cwd: f.dir, env: {...localTestEnv, TMP: f.dir, TEMP: f.dir, TMPDIR: f.dir},
        timeout: 120_000}).then(() => 0, error => error.code)
    try {
      let ready = false
      for (let i = 0; i < 3_600 && !ready; i++) {
        try { await access(witness); ready = true } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
      }
      assert.ok(ready, 'child held the real repository lease and completed the target CAS')
      assert.equal((await f.refs()).length, 1)
      assert.equal(await f.changes(), 1)
      const competing = f.adapter({lockTimeoutMs: 125})
      let entered = false
      await assert.rejects(competing.withRepositoryLock(f.canonicalRepoId, async () => { entered = true }))
      assert.equal(entered, false)
      await writeFile(releaseFile, 'exit')
      assert.equal(await child, 73)
      const next = f.openDb()
      const [recovered] = await new PublishJournal(next, f.adapter(), f.acceptance).recoverPendingOperations()
      assert.equal(recovered.stage, 'cleaned')
      assert.equal(await f.changes(), 1)
      assert.deepEqual(databaseCounts(next), [1, 1, 1])
      assert.deepEqual(await f.refs(), [])
      await assert.rejects(access(path.join(f.root, '.git', 'HEAD.lock')), {code: 'ENOENT'})
      assert.ok(!(await readdir(path.join(f.root, '.git'))).some(n => n.startsWith('ao-publish-head-owner-')))
    } finally {
      await writeFile(releaseFile, 'exit')
      await child
    }
  })
})
