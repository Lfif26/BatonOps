import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {lstat, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createRequire, syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {performance} from 'node:perf_hooks'
import {PassThrough} from 'node:stream'
import {setTimeout as delay} from 'node:timers/promises'
import test, {type TestContext} from 'node:test'
import {evaluateFastModeGate, resolveEffectiveDeliveryPolicy,
  type ExecutedTestReceipt, type FastGateFacts} from '../src/delivery-policy.ts'
import {currentTestEnvironment, formatVerificationCommand, hashAcceptance, hashDependencies,
  initializeVerificationReceiptStore, listVerificationReceipts, readVerificationReceiptBody,
  runDirectedVerification, type DirectedVerificationOptions} from '../src/verification-runner.ts'

const identity = {projectId: 'fixture-project', taskId: 'fixture-task', taskRevision: 1, runId: 'fixture-run'}
const revision = {head: 'a'.repeat(40), tree: 'b'.repeat(40), base: 'c'.repeat(40)}
const target = 'd'.repeat(40), merged = 'e'.repeat(40), other = 'f'.repeat(40)
const acceptance = '检查测试实际执行。'
const command = {executable: 'node', args: ['run.cjs']}
const namedCommand = formatVerificationCommand(command)
// Existing command execution tests intentionally use best-effort mode on POSIX;
// separate tests exercise the production default's fail-closed boundary.
const fixtureTreeControl = process.platform === 'win32' ? 'require-kernel' : 'allow-process-group'

async function fixture(t: TestContext, script: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'v17-'))
  const cwd = path.join(root, 'checkout')
  const dbPath = path.join(root, 'evidence.sqlite')
  const stores: DatabaseSync[] = []
  t.after(async () => {
    try { for (const store of stores) if (store.isOpen) store.close() }
    finally {
      await rm(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 30})
      await assert.rejects(lstat(root), {code: 'ENOENT'})
    }
  })
  await mkdir(cwd)
  await writeFile(path.join(cwd, 'run.cjs'), script)
  await writeFile(path.join(cwd, 'package.json'), '{"type":"commonjs"}')
  const open = () => {
    const store = new DatabaseSync(dbPath)
    stores.push(store)
    initializeVerificationReceiptStore(store)
    return store
  }
  const store = open()
  const options: DirectedVerificationOptions = {store, cwd, acceptance, command, identity, revision,
    processTreeControl: fixtureTreeControl}
  return {cwd, store, dbPath, options, open}
}

function gate(receipt: ExecutedTestReceipt, attempts = [receipt],
    tests: Partial<FastGateFacts['tests']> = {}): ReturnType<typeof evaluateFastModeGate> {
  return evaluateFastModeGate({
    policy: resolveEffectiveDeliveryPolicy({projectDefault: 'fast', taskOverride: 'fast'}), identity,
    worker: {kind: 'worker', isolation: 'worktree', independentlyOwned: true, writable: true, derived: false},
    changedFiles: [{path: 'docs/design/readme.md', status: 'M', kind: 'text', added: 3, removed: 1}],
    fileCount: 1, filesTruncated: false, projectConfirmation: 'satisfied',
    tests: {revision, acceptanceHash: hashAcceptance(acceptance), dependencyHash: receipt.dependencyHash,
      environment: currentTestEnvironment({processTreeControl: fixtureTreeControl}), commands: [namedCommand], attempts, ...tests},
    git: {mode: 'fast', targetCount: 1, targetIdentityVerified: true, targetWorktreeClean: true,
      sourceTree: treeFor(tests), deliveryTree: treeFor(tests), expectedTargetHead: target,
      observedTargetHead: target, mergeBase: revision.base, mergeTree: 'clean', mergedTree: merged,
      unsettledPublication: false, protectedChanges: false, complexDependencies: false, supervisorRequested: false}
  })
}
function treeFor(tests: Partial<FastGateFacts['tests']>) { return tests.revision?.tree ?? revision.tree }

test('real trusted async process, heartbeat and SQLite close/reopen reach actual fast gate', async t => {
  const f = await fixture(t, "setTimeout(() => console.log('真实运行'), 410)")
  let beats = 0
  const timer = setInterval(() => { beats++ }, 26)
  let result: ExecutedTestReceipt
  try { result = await runDirectedVerification(f.options) }
  finally { clearInterval(timer) }
  assert.ok(beats >= 10, 'a blocking process would stop the heartbeat')
  assert.equal(result.kind, 'machine')
  assert.equal(result.outcome, 'passed')
  assert.equal(result.exitCode, 0)
  assert.equal(result.evidenceHash.length, 64)
  assert.equal(result.verifiedEvidenceHash, result.evidenceHash)
  f.store.close()
  const reopened = f.open()
  assert.deepEqual(listVerificationReceipts(reopened, identity), [result])
  assert.deepEqual(listVerificationReceipts(reopened, {...identity, projectId: 'not-the-project'}), [])
  const body = readVerificationReceiptBody(reopened, result.receiptId)!
  assert.equal(body.stdout.trim(), '真实运行')
  assert.equal(body.stderr, '')
  assert.ok(Date.parse(body.startedAt) <= Date.parse(body.finishedAt))
  assert.equal(gate(result).allowFast, true)
})

test('a newer run of the same command fails the actual gate, even if earlier green completes later', async t => {
  const f = await fixture(t, 'process.exit(0)')
  const green = await runDirectedVerification(f.options)
  await writeFile(path.join(f.cwd, 'plan'), 'pass')
  await writeFile(path.join(f.cwd, 'run.cjs'), [
    "const fs = require('node:fs');",
    "const plan = fs.readFileSync('plan', 'utf8');",
    "if (plan === 'fail') { process.exit(7); }",
    "fs.writeFileSync('ready', 'yes');",
    "const wait = setInterval(() => { if (fs.existsSync('finish')) { clearInterval(wait); process.exit(0); } }, 20);",
  ].join('\n'))
  const oldInFlight = runDirectedVerification({...f.options, timeoutMs: 10_000})
  try {
    await waitPidFile(path.join(f.cwd, 'ready'))
    assert.equal(gate(green, listVerificationReceipts(f.store, identity)).allowFast, false, 'pending blocks old green')
    await writeFile(path.join(f.cwd, 'plan'), 'fail')
    const failure = await runDirectedVerification(f.options)
    assert.equal(failure.exitCode, 7)
    assert.equal(failure.outcome, 'failed')
    await writeFile(path.join(f.cwd, 'finish'), 'yes')
    const earlier = await oldInFlight
    assert.equal(earlier.outcome, 'passed')
    assert.ok(green.sequence < earlier.sequence && earlier.sequence < failure.sequence)
    const attempts = listVerificationReceipts(f.store, {...identity, command: namedCommand})
    assert.equal(attempts.length, 3)
    assert.ok(gate(green, attempts).reasons.some(reason => reason.code === 'evidence_failed'))
  } finally {
    await writeFile(path.join(f.cwd, 'finish'), 'yes')
    await oldInFlight
  }
})

test('real gate rejects changed head, tree, base, acceptance, dependency files or environment', async t => {
  const f = await fixture(t, 'process.exit(0)')
  const green = await runDirectedVerification(f.options)
  const missing = await hashDependencies(f.cwd, ['package-lock.json'])
  await writeFile(path.join(f.cwd, 'package-lock.json'), '')
  assert.notEqual(await hashDependencies(f.cwd, ['package-lock.json']), missing, 'empty is not absent')
  const hashes = [await hashDependencies(f.cwd, ['package.json', 'package-lock.json']),
    await hashDependencies(f.cwd, ['package-lock.json', 'package.json', 'package.json'])]
  assert.equal(hashes[0], hashes[1])
  assert.notEqual(await hashDependencies(f.cwd), green.dependencyHash)
  await assert.rejects(hashDependencies(f.cwd, ['../evidence.sqlite']), /relative/)
  for (const overrides of [
    {revision: {...revision, head: other}}, {revision: {...revision, tree: other}}, {revision: {...revision, base: other}},
    {acceptanceHash: hashAcceptance(acceptance + 'changed')}, {dependencyHash: await hashDependencies(f.cwd)},
    {environment: currentTestEnvironment({label: 'different-approved-runtime'})}
  ]) {
    assert.ok(gate(green, [green], overrides).reasons.some(reason => reason.code === 'evidence_stale'))
  }
})

test('altered and truncated raw payloads retain their newer stale blocker; audit refuses corrupted body', async t => {
  const f = await fixture(t, 'console.log("original")')
  const green = await runDirectedVerification(f.options)
  const second = await runDirectedVerification(f.options)
  const raw = (f.store.prepare('SELECT original_payload FROM verification_receipts WHERE receipt_id = ?')
    .get(second.receiptId) as {original_payload: string}).original_payload
  assert.match(raw, /original/)
  const replaceBody = f.store.prepare('UPDATE verification_receipts SET original_payload = ? WHERE receipt_id = ?')
  for (const corrupt of [raw.replace('"original\\n"', '"altered\\n"').replace('original', 'changed'), raw.slice(0, 12)]) {
    replaceBody.run(corrupt, second.receiptId)
    const records = listVerificationReceipts(f.store, identity)
    assert.equal(records[0].receiptId, green.receiptId)
    assert.equal(records[1].receiptId, second.receiptId)
    assert.equal(records[1].evidenceHash, second.evidenceHash)
    assert.notEqual(records[1].verifiedEvidenceHash, second.evidenceHash)
    assert.ok(gate(green, records).reasons.some(reason => reason.code === 'evidence_stale'))
    assert.throws(() => readVerificationReceiptBody(f.store, second.receiptId), /integrity/)
  }
})

async function waitPidFile(file: string) {
  const until = performance.now() + 7000
  while (performance.now() < until) {
    try {
      const value = (await readFile(file, 'utf8')).trim()
      if (value) return value
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await delay(20)
  }
  throw new Error('Test fixture did not signal readiness.')
}

function exists(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

test('abort and timeout clean real owned descendants, including Windows detached children holding stdio', async t => {
  const f = await fixture(t, [
    "const {spawn} = require('node:child_process');",
    "const fs = require('node:fs');",
    "const child = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {detached: process.platform === 'win32', stdio: 'inherit'});",
    "child.unref();",
    "fs.writeFileSync('pid-' + process.argv[2], JSON.stringify([process.pid, child.pid]));",
    "setInterval(() => {}, 1000);"
  ].join('\n'))
  for (const stop of ['abort', 'timeout']) {
    const controller = new AbortController()
    const start = performance.now()
    // Include the Windows Job helper bootstrap in the timeout and leave enough
    // readiness time even when Windows is building several fixtures in parallel.
    const timeoutMs = stop === 'timeout' ? (process.platform === 'win32' ? 7500 : 2000) : 12_000
    const pending = runDirectedVerification({...f.options, command: {executable: 'node', args: ['run.cjs', stop]},
      timeoutMs, signal: controller.signal})
    try {
      const pids = JSON.parse(await waitPidFile(path.join(f.cwd, 'pid-' + stop))) as number[]
      assert.equal(pids.length, 2)
      assert.ok(pids.every(pid => pid > 0 && exists(pid)))
      const stoppingAt = performance.now()
      if (stop === 'abort') controller.abort()
      const receipt = await pending
      const elapsed = performance.now()
      const elapsedMs = stop === 'abort' ? elapsed - stoppingAt : elapsed - start
      t.diagnostic(stop + ' returned in ' + elapsedMs.toFixed(0) + ' ms')
      const body = readVerificationReceiptBody(f.store, receipt.receiptId)!
      assert.equal(receipt.outcome, 'error')
      assert.equal(receipt.exitCode, null)
      assert.equal(body.aborted, stop === 'abort')
      assert.equal(body.timedOut, stop === 'timeout')
      assert.ok(elapsedMs < (stop === 'abort' ? 2500 : timeoutMs + 2500), 'the inherited pipes must close within the bound')
      const until = performance.now() + 1500
      for (const pid of pids) {
        while (exists(pid) && performance.now() < until) await delay(20)
        if (process.platform === 'linux' && exists(pid)) {
          // In containers PID 1 may not reap an orphan zombie, which no longer owns resources.
          const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '')
          assert.ok(!stat || /^\s*Z /.test(stat.slice(stat.lastIndexOf(')') + 1)), 'owned PID must not still run')
        } else {
          assert.equal(exists(pid), false, 'owned PID must be closed')
        }
      }
    } finally {
      controller.abort()
      await pending
    }
  }
  const before = AbortSignal.abort()
  const preCancelled = await runDirectedVerification({...f.options, signal: before})
  assert.equal(readVerificationReceiptBody(f.store, preCancelled.receiptId)?.aborted, true)
})


if (process.platform === 'win32') {
  test('the Windows Job also cleans detached descendants after a successful root exits', async t => {
    const f = await fixture(t, [
      "const {spawn} = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore'});",
      "require('node:fs').writeFileSync('detached-pid', String(child.pid));",
      "child.unref();"
    ].join('\n'))
    const receipt = await runDirectedVerification({...f.options, timeoutMs: 8000})
    const pid = Number(await waitPidFile(path.join(f.cwd, 'detached-pid')))
    const until = performance.now() + 1500
    while (exists(pid) && performance.now() < until) await delay(20)
    assert.equal(receipt.outcome, 'passed')
    assert.equal(exists(pid), false)
  })
}

test('POSIX default refuses before spawn; explicit process-group mode bounds inherited pipes', {timeout: 8000}, async t => {
  const f = await fixture(t, "throw new Error('must never start a real process here')")
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const childProcess: typeof import('node:child_process') = createRequire(import.meta.url)('node:child_process')
  const calls: Array<{signal?: NodeJS.Signals | number, pid: number}> = []
  type SimulatedChild = EventEmitter & {pid: number, stdout: PassThrough, stderr: PassThrough,
    released: boolean, unref(): void}
  let child: SimulatedChild | undefined
  const spawnFixture = () => {
    child = Object.assign(new EventEmitter(), {pid: 42001, stdout: new PassThrough(), stderr: new PassThrough(),
      released: false, unref() { this.released = true }})
    return child
  }
  const spawned = t.mock.method(childProcess, 'spawn', spawnFixture as unknown as typeof childProcess.spawn)
  const killed = t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
    calls.push({pid, signal})
    // The direct child can exit while another pipe holder delays the close event.
    child!.emit('exit', null, signal)
    return true
  })
  try {
    Object.defineProperty(process, 'platform', {...platform, value: 'linux'})
    syncBuiltinESMExports()
    const loc = new URL('../src/verification-runner.ts', import.meta.url)
    loc.searchParams.set('fixture', 'posix-boundary')
    const posix: typeof import('../src/verification-runner.ts') = await import(loc.href)
    const required = await posix.runDirectedVerification({...f.options, processTreeControl: undefined})
    assert.equal(required.outcome, 'error')
    assert.equal(posix.readVerificationReceiptBody(f.store, required.receiptId)?.failure, 'process_tree_control_unavailable')
    assert.equal(spawned.mock.callCount(), 0)
    assert.equal(killed.mock.callCount(), 0)
    assert.notEqual(posix.currentTestEnvironment().fingerprint,
      posix.currentTestEnvironment({processTreeControl: 'allow-process-group'}).fingerprint)
    for (const reason of ['abort', 'timeout']) {
      const ac = new AbortController()
      const start = performance.now()
      child = undefined
      const pending = posix.runDirectedVerification({...f.options, processTreeControl: 'allow-process-group',
        timeoutMs: reason === 'abort' ? 5000 : 60, signal: ac.signal})
      // Only the mocked spawn is permitted; close is deliberately never sent.
      while (!child && performance.now() - start < 2000) await delay(5)
      const pipes = child as SimulatedChild | undefined
      assert.ok(pipes)
      if (reason === 'abort') ac.abort()
      const row = await pending
      const result = posix.readVerificationReceiptBody(f.store, row.receiptId)!
      assert.equal(result.failure, reason === 'abort' ? 'aborted' : 'timeout')
      assert.equal(row.outcome, 'error')
      assert.ok(performance.now() - start < 2200, 'missing close must not postpone the failed receipt')
      assert.ok(pipes.stdout.destroyed && pipes.stderr.destroyed && pipes.released)
      assert.deepEqual(calls.at(-1), {pid: -42001, signal: 'SIGKILL'})
    }
    assert.equal(spawned.mock.callCount(), 2)
    assert.equal(killed.mock.callCount(), 2)
  } finally {
    spawned.mock.restore()
    killed.mock.restore()
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  }
})

test('bounded UTF-8 output never persists partial or complete synthetic credential values', async t => {
  const secrets = ['specimen-bearer-X1', '\x73k-fixtureOpenAI123', 'fixture-supervisor-X2',
    'ao_sup_' + 'e'.repeat(64), 'fixture-cookie-X3', 'fixture-cookie-X4', 'sk-' + 'r'.repeat(300)]
  const f = await fixture(t, [
    "console.log('前置可读 ✓');",
    ...[
      'Authorization: Bearer ' + secrets[0], secrets[1], 'AO_SUPERVISOR_CREDENTIAL=' + secrets[2],
      secrets[3], 'Cookie: a=' + secrets[4] + '; unrelated=b' + secrets[5]
    ].map(line => 'console.log(' + JSON.stringify(line) + ');'),
    'process.stdout.write(' + JSON.stringify(secrets[6] + '视图'.repeat(30)) + ');',
    "console.error('错误端正常 ✓');"
  ].join('\n'))
  const receipt = await runDirectedVerification({...f.options, maxOutputBytes: 270})
  assert.equal(receipt.outcome, 'passed')
  const body = readVerificationReceiptBody(f.store, receipt.receiptId)!
  assert.ok(body.stdoutTruncated)
  assert.equal(body.stderrTruncated, false)
  assert.match(body.stdout, /前置可读 ✓/)
  assert.match(body.stderr, /错误端正常 ✓/)
  const raw = (f.store.prepare('SELECT original_payload FROM verification_receipts WHERE receipt_id = ?')
    .get(receipt.receiptId) as {original_payload: string}).original_payload
  for (const secret of secrets) assert.ok(!raw.includes(secret.slice(0, 18)), 'synthetic secret must not occur')
  assert.doesNotMatch(raw, /\ufffd/)
  assert.doesNotMatch(body.stdout, /sk-r+/, 'partial sensitive line must not be retained')
  assert.equal(gate(receipt).allowFast, true)
})

test('only approved structured executable/args run; quoted Unicode and backslashes survive literally', async t => {
  const f = await fixture(t, "console.log(JSON.stringify(process.argv.slice(2)))")
  const literal = ['带 空格', '', 'ordinary "quoted" text', 'C:\\scratch\\', 'x\\\"y', 'plain & text']
  const result = await runDirectedVerification({...f.options, command: {executable: process.execPath, args: ['run.cjs', ...literal]}})
  assert.deepEqual(JSON.parse(readVerificationReceiptBody(f.store, result.receiptId)!.stdout), literal)
  for (const rejected of [{executable: 'unapproved-executable', args: []}, {executable: 'node', args: ['--input=sk-fake123']}]) {
    await assert.rejects(runDirectedVerification({...f.options, command: rejected}), /approved|sensitive/)
  }
  const rows = listVerificationReceipts(f.store, identity)
  assert.equal(rows.length, 1, 'no invented execution receipts for rejected configuration')
})

test('dependencies modified while running invalidate a green subprocess', async t => {
  const f = await fixture(t, "require('node:fs').writeFileSync('package-lock.json', 'changed');")
  const outcome = await runDirectedVerification(f.options)
  assert.equal(outcome.outcome, 'error')
  assert.equal(readVerificationReceiptBody(f.store, outcome.receiptId)?.failure, 'dependencies_changed')
  assert.ok(gate(outcome).reasons.some(reason => reason.code === 'evidence_failed'))
})
