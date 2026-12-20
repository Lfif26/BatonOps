import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import childProcess, {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {git} from '../src/git.ts'
import {Store} from '../src/store.ts'
import {Core} from '../src/core.ts'
import {Registry} from '../src/registry.ts'
import {recordExecutedVerification, runQualityPreflight, type FrozenSource} from '../src/quality-preflight.ts'

function temporaryProject(t: TestContext, prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) throw error
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
  })
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'Preflight Test'])
  git(root, ['config', 'user.email', 'preflight@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  return root
}

function write(root: string, file: string, content: string) {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), {recursive: true})
  writeFileSync(target, content)
}

function commit(root: string, message: string): string {
  git(root, ['add', '.'])
  git(root, ['commit', '-m', message])
  return git(root, ['rev-parse', 'HEAD'])
}

function tree(root: string, commitId: string): string {
  return git(root, ['rev-parse', commitId + '^{tree}'])
}

function seedRun(store: Store, cwd: string, base: string, head: string, suffix: string) {
  const taskId = 'T-' + suffix
  const attemptId = 'A-' + suffix
  const runId = 'R-' + suffix
  const now = new Date().toISOString()
  const profile = {id: 'test-profile', name: 'Test', adapter: 'test', permissionMode: 'workspace-write'}
  store.db.prepare(`INSERT INTO tasks
    (id,title,prompt,acceptance,profileId,dependencies,status,requested,priority,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    taskId, '定向预检', '检查冻结交付', '核对真实测试证据', profile.id, '[]', 'review', 0, 0, now
  )
  store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,?,?)')
    .run(attemptId, taskId, null, now)
  store.db.prepare(`INSERT INTO runs
    (id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,commitHash,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    runId, taskId, attemptId, 'succeeded', JSON.stringify(profile), null, cwd, 'main', base, 'main',
    '测试夹具交付', null, head, now, now
  )
  return {task: store.task(taskId), run: store.run(runId)}
}

function executeNodeTest(cwd: string, file: string) {
  const startedAt = new Date().toISOString()
  const result = spawnSync(process.execPath, ['--test', file], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000
  })
  const finishedAt = new Date().toISOString()
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return {startedAt, finishedAt}
}

test('预检读取冻结树、给出真实 Node 定向命令并严格分类证据', async t => {
  const root = temporaryProject(t, 'ao-quality-preflight-')
  write(root, 'package.json', JSON.stringify({
    type: 'module',
    scripts: {
      pretest: 'node -e "require(\'node:fs\').writeFileSync(\'PREFLIGHT_EXECUTED\',\'x\')"',
      test: 'node --test test/*.test.ts'
    }
  }, null, 2) + '\n')
  write(root, 'package-lock.json', '{}\n')
  write(root, 'src/a.ts', 'export const value = 1\n')
  write(root, 'test/a.test.ts', "import assert from 'node:assert/strict'\nimport test from 'node:test'\ntest('fixture', () => assert.ok(true))\n")
  const base = commit(root, 'baseline')

  write(root, 'src/a.ts', 'export const value = 2  \n')
  const head = commit(root, 'feature with whitespace')
  const currentTree = tree(root, head)
  const baseTree = tree(root, base)
  const source: FrozenSource = {tree: currentTree, base, revision: head + '/' + currentTree}

  const store = new Store(root)
  const seeded = seedRun(store, root, base, head, 'node')
  const preflight = runQualityPreflight({store, task: seeded.task, run: seeded.run, source})

  assert.equal(preflight.usedModel, false)
  assert.equal(preflight.readOnly, true)
  assert.equal(preflight.project.root, root)
  assert.equal(preflight.gitCheck.status, 'issues')
  assert.equal(preflight.gitCheck.exitCode, 2)
  assert.match(preflight.gitCheck.issues.join('\n'), /src\/a\.ts:1/)
  assert.equal(preflight.tests.directed.length, 1)
  assert.equal(preflight.tests.directed[0].command, 'node --test test/a.test.ts')
  assert.deepEqual(preflight.tests.directed[0].files, ['test/a.test.ts'])
  assert.equal(preflight.tests.directed[0].requiresUserConfirmation, true)
  assert.equal(existsSync(path.join(root, 'PREFLIGHT_EXECUTED')), false)

  // 旧文件树的同一命令不能当作当前交付的实测证据。
  const oldWorktree = path.join(root, 'old-tree')
  git(root, ['worktree', 'add', '--detach', oldWorktree, base])
  const oldTime = executeNodeTest(oldWorktree, 'test/a.test.ts')
  recordExecutedVerification({
    store, taskId: seeded.task.id, runId: seeded.run.id,
    source: {tree: baseTree, base, revision: base + '/' + baseTree},
    command: 'node --test test/a.test.ts', result: 'passed', exitCode: 0,
    ...oldTime
  })
  git(root, ['worktree', 'remove', '--force', oldWorktree])

  // 在另一个运行环境通过，也不能直接复用。
  const currentTime = executeNodeTest(root, 'test/a.test.ts')
  recordExecutedVerification({
    store, taskId: seeded.task.id, runId: seeded.run.id, source,
    command: 'node --test test/a.test.ts', result: 'passed', exitCode: 0,
    startedAt: currentTime.startedAt, finishedAt: currentTime.finishedAt,
    runtime: {label: 'ci-other'}
  })

  const afterOtherRuntime = runQualityPreflight({
    store, task: seeded.task, run: seeded.run, source, runtime: {label: 'local-confirmed'}
  })
  assert.equal(afterOtherRuntime.verification.reuse.length, 0)
  assert.ok(afterOtherRuntime.verification.rejectedReuse.some(item =>
    item.reason === 'different_source_tree' && item.evidence.sourceTree === baseTree))
  assert.ok(afterOtherRuntime.verification.rejectedReuse.some(item =>
    item.reason === 'different_runtime' && item.evidence.runtime?.label === 'ci-other'))
  assert.ok(afterOtherRuntime.verification.rejectedReuse.every(item => item.evidence.reusable === false))

  // 人工 task.verify 只作为复核线索，不能成为机器实测。
  store.event('review.recorded', '人工核对差异与测试命令', seeded.task.id, seeded.run.id,
    {revision: source.revision, passed: true})
  const beforeExact = runQualityPreflight({
    store, task: seeded.task, run: seeded.run, source, runtime: {label: 'local-confirmed'}
  })
  assert.equal(beforeExact.verification.manual.length, 1)
  assert.equal(beforeExact.verification.manual[0].origin.recorder, 'task.verify')
  assert.equal(beforeExact.verification.manual[0].measured, false)
  assert.equal(beforeExact.verification.manual[0].reusable, false)
  assert.equal(beforeExact.verification.manual[0].reuseBlocker, 'manual_registration')

  recordExecutedVerification({
    store, taskId: seeded.task.id, runId: seeded.run.id, source,
    command: 'node --test test/a.test.ts', result: 'passed', exitCode: 0,
    ...currentTime, runtime: {label: 'local-confirmed'}
  })
  const reused = runQualityPreflight({
    store, task: seeded.task, run: seeded.run, source, runtime: {label: 'local-confirmed'}
  })
  assert.equal(reused.verification.reuse.length, 1)
  assert.equal(reused.verification.reuse[0].reason, 'matched')
  assert.equal(reused.verification.reuse[0].evidence.origin.recorder, 'preflight.verification')
  assert.equal(reused.verification.reuse[0].evidence.origin.taskId, seeded.task.id)
  assert.equal(reused.verification.reuse[0].evidence.sourceTree, currentTree)
  assert.equal(reused.verification.manual[0].measured, false)

  // 同一数据库里若出现另一项目的回执，项目身份也必须单独阻断复用。
  const exact = store.db.prepare(`SELECT data FROM events WHERE type='preflight.verification'
    ORDER BY seq DESC LIMIT 1`).get() as any
  const foreign = {...JSON.parse(String(exact.data)), projectKey: 'foreign-project'}
  store.event('preflight.verification', '另一项目的机器实测', seeded.task.id, seeded.run.id, foreign)
  const crossProject = runQualityPreflight({
    store, task: seeded.task, run: seeded.run, source, runtime: {label: 'local-confirmed'}
  })
  assert.equal(crossProject.verification.reuse.length, 1)
  assert.ok(crossProject.verification.rejectedReuse.some(item => item.reason === 'different_project'))
  assert.ok(crossProject.verification.actual.every(item => item.sourceTree === currentTree))
  store.db.close()
})

test('Python 按实际 pytest 文件给出定向命令，未知栈诚实降级', async t => {
  const root = temporaryProject(t, 'ao-quality-python-')
  write(root, 'pyproject.toml', '[project]\nname = "sample"\nversion = "0.0.0"\n')
  write(root, 'src/foo.py', 'VALUE = 1\n')
  write(root, 'tests/test_foo.py', 'def test_ok():\n    assert True\n')
  const base = commit(root, 'python baseline')
  write(root, 'src/foo.py', 'VALUE = 2\n')
  const head = commit(root, 'python change')
  const frozenTree = tree(root, head)
  const store = new Store(root)
  const seeded = seedRun(store, root, base, head, 'python')
  const bin = temporaryProject(t, 'ao-pretend-python-')
  const originalPath = process.env.PATH
  t.after(() => { process.env.PATH = originalPath })
  write(bin, process.platform === 'win32' ? 'python.exe' : 'python', '')
  process.env.PATH = bin + path.delimiter + originalPath
  let available = true
  const probe = t.mock.method(childProcess, 'spawnSync', (file, args, options) => {
    if (path.dirname(file) !== bin) return spawnSync(file, args, options)
    assert.deepEqual(args, ['-I', '-B', '-m', 'pytest', '--version'])
    assert.notEqual(options.cwd, root)
    assert.equal(options.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD, '1')
    assert.ok(options.timeout <= 2000)
    return {status: available ? 0 : 1, stdout: available ? 'pytest 9.0' : ''}
  })
  const result = runQualityPreflight({store, task: seeded.task, run: seeded.run,
    source: {tree: frozenTree, base, revision: head + '/' + frozenTree}})

  assert.equal(result.stack.id, 'python')
  assert.equal(result.tests.directed.length, 1)
  assert.equal(result.tests.directed[0].command, 'python -m pytest tests/test_foo.py')
  assert.deepEqual(result.tests.directed[0].files, ['tests/test_foo.py'])
  assert.equal(result.gitCheck.status, 'clean')

  assert.equal(probe.mock.callCount(), 1)
  available = false
  write(root, 'requirements.txt', 'pytest>=8\n')
  write(root, 'tests/test_foo.py', 'import pytest\ndef test_ok(): assert True\n')
  const runFrozen = (name: string) => {
    git(root, ['add', 'tests/test_foo.py', 'requirements.txt'])
    git(root, ['commit', '-m', name])
    const tip = git(root, ['rev-parse', 'HEAD']), frozen = tree(root, tip)
    return runQualityPreflight({store, task: seeded.task, run: seeded.run,
      source: {tree: frozen, base, revision: tip + '/' + frozen}})
  }
  const missing = runFrozen('pytest dependency')
  assert.equal(missing.tests.directed[0].command, 'python -m unittest tests/test_foo.py')
  assert.match(missing.diagnostics.join(' '), /明确依赖 pytest.*未检测到.*pytest/)
  available = true
  write(root, 'tests/test_foo.py', 'from unittest import TestCase\nclass Foo(TestCase): pass\n')
  assert.equal(runFrozen('unittest').tests.directed[0].command, 'python -m unittest tests/test_foo.py')
  write(root, 'tests/test_extra.py', 'import pytest\ndef test_extra(): assert True\n')
  git(root, ['add', 'tests/test_extra.py'])
  const mixed = runFrozen('unittest and pytest')
  assert.equal(mixed.tests.directed[0].command, 'python -m pytest tests/test_extra.py tests/test_foo.py')
  available = false
  write(root, 'tests/test_extra.py', 'import pytest\ndef test_extra(): assert 1\n')
  git(root, ['add', 'tests/test_extra.py'])
  const incomplete = runFrozen('mixed missing runner')
  assert.match(incomplete.diagnostics.join(' '), /不会执行 pytest 专有用例/)
  probe.mock.restore()
  process.env.PATH = originalPath

  const unknownRoot = temporaryProject(t, 'ao-quality-unknown-')
  write(unknownRoot, 'Makefile', 'all:\n\t@echo ok\n')
  write(unknownRoot, 'notes.txt', 'one\n')
  const unknownBase = commit(unknownRoot, 'unknown baseline')
  write(unknownRoot, 'notes.txt', 'two\n')
  const unknownHead = commit(unknownRoot, 'unknown change')
  const unknownTree = tree(unknownRoot, unknownHead)
  const unknownStore = new Store(unknownRoot)
  const unknownSeed = seedRun(unknownStore, unknownRoot, unknownBase, unknownHead, 'unknown')
  const unknown = runQualityPreflight({store: unknownStore, task: unknownSeed.task, run: unknownSeed.run,
    source: {tree: unknownTree, base: unknownBase, revision: unknownHead + '/' + unknownTree}})
  assert.equal(unknown.stack.id, 'unknown')
  assert.equal(unknown.tests.directed.length, 0)
  assert.equal(unknown.tests.fallback.length, 0)
  assert.match(unknown.diagnostics.join('\n'), /未识别可安全生成测试命令/)
  store.db.close()
  unknownStore.db.close()
})

test('拒绝把非完整对象 ID 或未执行的时间登记为机器实测', async t => {
  const root = temporaryProject(t, 'ao-quality-invalid-')
  write(root, 'package.json', '{"type":"module","scripts":{"test":"node --test"}}\n')
  write(root, 'src/a.ts', 'export const value = 1\n')
  const base = commit(root, 'baseline')
  write(root, 'src/a.ts', 'export const value = 2\n')
  const head = commit(root, 'change')
  const frozenTree = tree(root, head)
  const store = new Store(root)
  const seeded = seedRun(store, root, base, head, 'invalid')

  assert.throws(() => runQualityPreflight({store, task: seeded.task, run: seeded.run,
    source: {tree: frozenTree.slice(0, 12), base, revision: head + '/' + frozenTree}}), /完整 Git 对象 ID/)
  assert.throws(() => recordExecutedVerification({
    store, taskId: seeded.task.id, runId: seeded.run.id,
    source: {tree: frozenTree, base, revision: head + '/' + frozenTree},
    command: 'node --test', result: 'passed', exitCode: 0,
    startedAt: '2026-11-23T10:00:01.000Z', finishedAt: '2026-11-23T10:00:00.000Z'
  }), /时间范围无效/)
  assert.throws(() => recordExecutedVerification({
    store, taskId: seeded.task.id, runId: seeded.run.id,
    source: {tree: frozenTree, base, revision: head + '/' + frozenTree},
    command: 'node --test', result: 'passed', exitCode: 1,
    startedAt: '2026-11-23T10:00:00.000Z', finishedAt: '2026-11-23T10:00:01.000Z'
  }), /退出码 0/)
  store.db.close()
})

test('Core 预检入口缓存全树检查，登记固定 Git 证据并给 Git 角色短摘要', async t => {
  const root = temporaryProject(t, 'ao-quality-core-')
  write(root, 'package.json', JSON.stringify({type: 'module', scripts: {test: 'node --test test/*.test.ts'}}, null, 2) + '\n')
  write(root, 'package-lock.json', '{}\n')
  write(root, 'src/a.ts', 'export const value = 1\n')
  write(root, 'test/a.test.ts', "import assert from 'node:assert/strict'\nimport test from 'node:test'\ntest('fixture', () => assert.ok(true))\n")
  const base = commit(root, 'baseline')
  write(root, 'src/a.ts', 'export const value = 2\n')
  const head = commit(root, 'feature')

  const core = new Core(root, new Registry())
  try {
    const seeded = seedRun(core.store, root, base, head, 'core-route')
    const first = await core.request('quality.preflight', {id: seeded.task.id})
    assert.equal(first.cache.hit, false)
    assert.equal(first.gitCheck.status, 'clean')
    assert.equal(first.tests.directed[0].command, 'node --test test/a.test.ts')
    assert.ok(first.verification.actual.some((item: any) => item.command === first.gitCheck.command && item.measured))
    const eventCount = Number(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type='preflight.verification'").get().n)
    assert.equal(eventCount, 1)

    const cached = await core.request('quality.preflight', {id: seeded.task.id})
    assert.equal(cached.cache.hit, true)
    assert.equal(cached.generatedAt, first.generatedAt)
    assert.equal(Number(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type='preflight.verification'").get().n), 1)

    core.store.event('review.recorded', '人工备注-XYZ', seeded.task.id, seeded.run.id,
      {revision: first.source.revision, passed: true})
    const plan = {taskId: seeded.task.id, runId: seeded.run.id, revision: first.source.revision, base,
      targetHead: head, target: 'main', steps: {}}
    const gitEvidence = (core as any).acceptanceEvidence(plan, 'git')
    assert.match(gitEvidence, /同版本机器预检摘要/)
    assert.match(gitEvidence, /git diff --check/)
    assert.match(gitEvidence, /node --test test\/a\.test\.ts/)
    assert.doesNotMatch(gitEvidence, /人工备注-XYZ/)

    const reviewEvidence = (core as any).acceptanceEvidence(plan, 'review')
    assert.match(reviewEvidence, /人工复核登记/)
    assert.match(reviewEvidence, /人工备注-XYZ/)

    // 返工直接改工作树而不更新 SQLite；显式预检仍须重新冻结并识别新树。
    const taskBefore=core.store.task(seeded.task.id),runBefore=core.store.run(seeded.run.id)
    write(root, 'src/a.ts', 'export const value = 3  \n')
    const changed=await core.request('quality.preflight', {id: seeded.task.id})
    const taskAfter=core.store.task(seeded.task.id),runAfter=core.store.run(seeded.run.id)
    assert.equal(taskAfter.revision,taskBefore.revision)
    assert.equal(runAfter.updatedAt,runBefore.updatedAt)
    assert.notEqual(changed.source.tree,first.source.tree)
    assert.equal(changed.cache.hit,false)
    assert.equal(changed.gitCheck.status,'issues')
    assert.ok(changed.verification.rejectedReuse.some((item: any) =>
      item.command===changed.gitCheck.command && item.reason==='not_passed' && item.evidence.reusable===false))
    assert.equal(changed.verification.actual.find((item: any) => item.command===changed.gitCheck.command)?.reusable,false)
    assert.ok(changed.verification.reuse.every((item: any) =>
      item.evidence.result==='passed' && item.evidence.reusable===true))
    assert.equal(Number(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type='preflight.verification'").get().n),2)
    const frozenRoleEvidence=(core as any).acceptanceEvidence(plan,'git')
    assert.match(frozenRoleEvidence,/Git diff --check：clean/)
    assert.match(frozenRoleEvidence,/node --test test\/a\.test\.ts/)

    const changedCached=await core.request('quality.preflight', {id: seeded.task.id})
    assert.equal(changedCached.cache.hit,true)
    assert.equal(changedCached.source.tree,changed.source.tree)
    assert.equal(Number(core.store.db.prepare("SELECT count(*) AS n FROM events WHERE type='preflight.verification'").get().n),2)
  } finally {
    core.store.db.close()
  }
})
