import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test, {type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {freezeWorktreeAsync, gitAsync, previewMergeAsync, readDiffAsync} from '../src/git-async.ts'
import {reviewAsync} from '../src/git.ts'

const win = process.platform === 'win32'
const deadline = 30_000
const fixtureEnv = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: win ? 'NUL' : '/dev/null',
  GIT_DIR: undefined, GIT_COMMON_DIR: undefined, GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined
}
const knownContent = {
  'modified.txt': 'before\n', 'gone.txt': 'remove exactly this line\n',
  'old name.txt': 'rename exactly this line\noriginal extra\n',
  'bin.dat': Buffer.from([0, 255, 0, 6, 20, 14])
}

async function repoFixture(t: TestContext, unborn = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'agt-'))
  const cwd = path.join(root, 'repo with spaces')
  t.after(async () => {
    await rm(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 50})
    await assert.rejects(lstat(root), {code: 'ENOENT'})
  })
  await mkdir(cwd)
  const git = async (...args: string[]) => (await gitAsync(cwd, args, {env: fixtureEnv})).stdout.trimEnd()
  const file = (name: string) => path.join(cwd, name)
  const put = (name: string, content: string | Buffer) => writeFile(file(name), content)
  await git('init', '-b', 'main', '--template=')
  await git('config', 'user.email', 'git-async-test@localhost')
  await git('config', 'user.name', 'Git Async Test Fixture')
  await git('config', 'core.autocrlf', 'false')
  await git('config', 'core.hooksPath', path.join(root, 'nonexistent-hooks'))
  await git('config', 'core.fsmonitor', 'false')
  await git('config', 'commit.gpgsign', 'false')
  if (!unborn) {
    for (const [name, contents] of Object.entries(knownContent)) await put(name, contents)
    await git('add', '-A')
    await git('commit', '-m', 'base')
  }
  return {root, cwd, file, put, git, base: unborn ? undefined : await git('rev-parse', 'HEAD')}
}

const indexContents = (cwd: string) => readFile(path.join(cwd, '.git', 'index'))
const testScratch = async () => (await readdir(tmpdir())).filter(name => /^(aof-|aom-)/.test(name)).sort()
const hash = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex')

test('freeze matches Git and leaves a distinct real index and worktree untouched', async t => {
  const f = await repoFixture(t)
  const beforeScratch = await testScratch()
  await f.put('modified.txt', 'only staged\n')
  await f.git('add', 'modified.txt')
  await f.put('modified.txt', 'also in worktree\n')
  await rm(f.file('gone.txt'))
  await rename(f.file('old name.txt'), f.file('新 名.txt'))
  await f.put('未跟 踪.txt', 'new unicode path\n')
  await f.put('bin.dat', Buffer.from([0, 255, 2, 11, 14, 13]))
  const original = await indexContents(f.cwd)
  const status = await f.git('status', '--porcelain=v1', '-z')
  const result = await freezeWorktreeAsync({cwd: f.cwd, includeStat: true})
  assert.equal(result.head, f.base)
  assert.equal(result.revision, result.head + '/' + result.tree)
  assert.equal(result.totalFiles, 5)
  assert.equal(result.filesTruncated, false)
  assert.equal(result.clean, false)
  assert.equal(Object.hasOwn(result, 'diff'), false)
  assert.match(result.stat!, /bin\.dat/)
  assert.deepEqual(result.files.find(change => change.status === 'R'),
    {status: 'R', path: '新 名.txt', previousPath: 'old name.txt'})
  assert.deepEqual(new Map(result.files.filter(x => x.status !== 'R').map(x => [x.path, x.status])),
    new Map([['bin.dat', 'M'], ['gone.txt', 'D'], ['modified.txt', 'M'], ['未跟 踪.txt', 'A']]))
  const expectedIndex = path.join(f.root, 'expected-index')
  for (const args of [['read-tree', f.base!], ['add', '-A', '--', '.']]) {
    await gitAsync(f.cwd, args, {env: {...fixtureEnv, GIT_INDEX_FILE: expectedIndex}})
  }
  assert.equal(result.tree, (await gitAsync(f.cwd, ['write-tree'],
    {env: {...fixtureEnv, GIT_INDEX_FILE: expectedIndex}})).stdout.trim())
  assert.equal(await f.git('show', result.tree + ':modified.txt'), 'also in worktree')

  const truncated = await freezeWorktreeAsync({cwd: f.cwd, maxFiles: 1})
  assert.equal(truncated.tree, result.tree)
  assert.equal(truncated.totalFiles, 5)
  assert.equal(truncated.filesTruncated, true)
  assert.deepEqual(truncated.files, result.files.slice(0, 1))
  const noFiles = await freezeWorktreeAsync({cwd: f.cwd, maxFiles: 0})
  assert.deepEqual(noFiles.files, [])
  assert.equal(noFiles.totalFiles, 5)
  assert.equal(noFiles.filesTruncated, true)
  assert.equal(noFiles.clean, false)
  assert.deepEqual(await indexContents(f.cwd), original)
  assert.equal(await f.git('status', '--porcelain=v1', '-z'), status)
  assert.deepEqual(await testScratch(), beforeScratch)
})

test('B-07 async review binds its branch and limits multibyte output without touching the real index',async t=>{
  const f=await repoFixture(t), before=await indexContents(f.cwd), scratch=await testScratch()
  const signal=new AbortController().signal
  const run={cwd:f.cwd,branch:'main',base:f.base!,target:'main',attemptId:'test-async-review'}
  await f.put('modified.txt','正文💡'.repeat(22_000)+'\n')
  const reviewed=await reviewAsync(f.cwd,run,signal)
  assert.equal(reviewed.head,f.base)
  assert.equal(reviewed.truncated,true)
  assert.ok(Buffer.byteLength(reviewed.diff)<=120000)
  assert.ok(!reviewed.diff.endsWith('\uFFFD'))
  assert.equal(reviewed.revision,f.base+'/'+reviewed.tree)
  assert.deepEqual(await indexContents(f.cwd),before)
  await assert.rejects(reviewAsync(f.cwd,{...run,branch:'unrelated'},signal),/切换分支/)
  assert.deepEqual(await testScratch(),scratch)
})

test('unborn HEAD including an entirely empty tree does not create a real index', async t => {
  const f = await repoFixture(t, true)
  const empty = await freezeWorktreeAsync({cwd: f.cwd})
  assert.equal(empty.head, null)
  assert.equal(empty.revision, '/' + empty.tree)
  assert.equal(empty.clean, true)
  assert.equal(empty.totalFiles, 0)
  await f.put('root.txt', 'root content\n')
  const snapshot = await freezeWorktreeAsync({cwd: f.cwd, createSnapshotCommit: {message: 'Initial snapshot'}})
  assert.equal(snapshot.head, null)
  assert.deepEqual(snapshot.files, [{status: 'A', path: 'root.txt'}])
  assert.equal(await f.git('rev-parse', snapshot.snapshotRef!), snapshot.snapshotCommit)
  assert.equal(await f.git('rev-list', '--parents', '-1', snapshot.snapshotCommit!), snapshot.snapshotCommit)
  assert.equal(await f.git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  await assert.rejects(f.git('rev-parse', '--verify', 'HEAD'), {code: 'GIT_FAILED'})
  await assert.rejects(indexContents(f.cwd), {code: 'ENOENT'})
})

test('diff is opt-in and UTF-8 byte-bounded; snapshot ref is create-only and cannot publish a branch', async t => {
  const f = await repoFixture(t)
  const index = await indexContents(f.cwd)
  const text = '正文💡'.repeat(22_000) + '\n'
  await f.put('modified.txt', text)
  const ref = 'refs/ao/snapshots/git-async-test'
  const snapshot = await freezeWorktreeAsync({cwd: f.cwd, createSnapshotCommit: {message: 'Freeze trial', ref}})
  assert.equal(Object.hasOwn(snapshot, 'diff'), false)
  assert.equal(snapshot.stat, undefined)
  assert.equal(snapshot.snapshotRef, ref)
  assert.equal(await f.git('rev-parse', ref), snapshot.snapshotCommit)
  assert.equal(await f.git('rev-parse', snapshot.snapshotCommit! + '^{tree}'), snapshot.tree)
  assert.equal(await f.git('rev-parse', snapshot.snapshotCommit! + '^'), f.base)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.base)

  const full = await readDiffAsync({cwd: f.cwd, base: f.base!, treeOrCommit: snapshot.tree, maxBytes: 500_000})
  assert.equal(full.truncated, false)
  assert.match(full.diff, /[+]正文💡/)
  const throughEmoji = Buffer.byteLength(full.diff.slice(0, full.diff.indexOf('💡'))) + 1
  const short = await readDiffAsync({cwd: f.cwd, base: f.base!, treeOrCommit: snapshot.snapshotCommit!, maxBytes: throughEmoji})
  assert.equal(short.truncated, true)
  assert.ok(Buffer.byteLength(short.diff) <= throughEmoji)
  assert.ok(full.diff.startsWith(short.diff))
  assert.equal(short.diff.endsWith('\uFFFD'), false)
  await assert.rejects(gitAsync(f.cwd, ['show', snapshot.snapshotCommit! + ':modified.txt'], {maxBytes: 96}),
    {code: 'GIT_OUTPUT_LIMIT'})
  await assert.rejects(freezeWorktreeAsync({cwd: f.cwd, createSnapshotCommit: {message: 'Retry', ref}}),
    {code: 'GIT_FAILED'})
  await assert.rejects(freezeWorktreeAsync({cwd: f.cwd,
    createSnapshotCommit: {message: 'Invalid', ref: 'refs/heads/main'}}), {code: 'GIT_FAILED'})
  await f.git('symbolic-ref', 'refs/ao/snapshots/alias', 'refs/heads/main')
  await assert.rejects(freezeWorktreeAsync({cwd: f.cwd,
    createSnapshotCommit: {message: 'Invalid', ref: 'refs/ao/snapshots/alias'}}), {code: 'GIT_FAILED'})
  assert.equal(await f.git('rev-parse', 'HEAD'), f.base)
  assert.equal(await f.git('rev-parse', ref), snapshot.snapshotCommit)
  assert.deepEqual(await indexContents(f.cwd), index)
})

test('inherited Git index redirect does not affect freeze', async t => {
  const f = await repoFixture(t)
  const outsideIndex = path.join(f.root, 'outside-index')
  const previous = process.env.GIT_INDEX_FILE
  await writeFile(outsideIndex, 'sentinel')
  process.env.GIT_INDEX_FILE = outsideIndex
  try {
    const frozen = await freezeWorktreeAsync({cwd: f.cwd})
    assert.equal(frozen.clean, true)
    assert.equal(await readFile(outsideIndex, 'utf8'), 'sentinel')
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE
    else process.env.GIT_INDEX_FILE = previous
  }
})

const helperSource = [
  "const fs = require('node:fs')",
  "const {spawn} = require('node:child_process')",
  "const [phase, mark, release, descendantCompleted] = process.argv.slice(2)",
  "if (phase === 'descendant') {",
  "  setTimeout(() => fs.writeFileSync(descendantCompleted, 'completed'), 2600)",
  "} else {",
  "  const descendant = spawn(process.execPath, [__filename, 'descendant', mark, release, descendantCompleted], {stdio: 'ignore'})",
  "  fs.writeFileSync(mark, JSON.stringify({pid: process.pid, descendant: descendant.pid, index: process.env.GIT_INDEX_FILE}))",
  "  process.stdin.pipe(process.stdout)",
  "  const started = Date.now()",
  "  const timer = setInterval(() => {",
  "    if (fs.existsSync(release) || Date.now() - started > 6000) clearInterval(timer)",
  "  }, 20)",
  "}"
].join('\n')

function shQuote(value: string) {
  return "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
}

async function slowFilter(f: Awaited<ReturnType<typeof repoFixture>>) {
  const script = path.join(f.root, 'filter.cjs')
  const mark = path.join(f.root, 'started')
  const release = path.join(f.root, 'release')
  const completed = path.join(f.root, 'descendant-finished')
  await writeFile(script, helperSource)
  await chmod(script, 0o755)
  await f.put('.gitattributes', 'modified.txt filter=slow\n')
  await f.put('modified.txt', 'slow clean filter input\n')
  await f.git('config', 'filter.slow.required', 'true')
  await f.git('config', 'filter.slow.clean', [process.execPath, script, 'parent', mark, release, completed].map(shQuote).join(' '))
  return {mark, release, completed}
}

async function readStarted(mark: string) {
  const end = performance.now() + deadline
  while (performance.now() < end) {
    try { return JSON.parse(await readFile(mark, 'utf8')) as {pid: number; descendant: number; index: string} }
    catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await delay(20)
    }
  }
  throw new Error('The Git filter did not start.')
}

async function processPresent(pid: number) {
  try {
    process.kill(pid, 0)
    if (process.platform === 'linux') {
      // SIGKILL already stopped a zombie, which the OS reaps independently of this tree.
      const stat = await readFile('/proc/' + pid + '/stat', 'utf8')
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) return false
    }
    return true
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

test('Git freeze stays nonblocking during at least 1.5 seconds of a real clean filter', {timeout: deadline}, async t => {
  const f = await repoFixture(t)
  const gate = await slowFilter(f)
  const start = performance.now()
  let prev = start, maxGap = 0, pulses = 0
  const heartbeat = setInterval(() => {
    const now = performance.now()
    maxGap = Math.max(maxGap, now - prev)
    prev = now; pulses++
  }, 25)
  let finished = false
  const controller = new AbortController()
  const freeze = freezeWorktreeAsync({cwd: f.cwd, signal: controller.signal})
  void freeze.then(() => { finished = true }, () => { finished = true })
  try {
    const running = await readStarted(gate.mark)
    await delay(1550)
    assert.equal(finished, false)
    assert.equal(await processPresent(running.pid), true)
    assert.ok(pulses >= 15 && maxGap < 600, JSON.stringify({pulses, maxGap}))
    // Keep timing claims visible in the exact acceptance command's TAP.
    t.diagnostic('≥1.55 s hold: ' + pulses + ' heartbeat ticks; max gap ' + maxGap.toFixed(1) + ' ms')
    await writeFile(gate.release, 'go')
    await freeze
    await assert.rejects(lstat(path.dirname(running.index)), {code: 'ENOENT'})
    // The success case doesn't cancel the intentionally background fixture child.
    const end = performance.now() + 4000
    while (await processPresent(running.descendant) && performance.now() < end) await delay(20)
    assert.equal(await processPresent(running.descendant), false)
    assert.equal(await readFile(gate.completed, 'utf8'), 'completed')
  } finally {
    clearInterval(heartbeat)
    await writeFile(gate.release, 'go')
    controller.abort()
    await freeze.catch(() => {})
  }
})

test('AbortSignal kills the running Git filter and descendant, then removes the exclusive index', {timeout: deadline}, async t => {
  const f = await repoFixture(t)
  const gate = await slowFilter(f)
  const index = await indexContents(f.cwd)
  const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {stdio: 'ignore'})
  const closed = new Promise(resolve => unrelated.once('close', resolve))
  const controller = new AbortController()
  const freeze = freezeWorktreeAsync({cwd: f.cwd, signal: controller.signal})
  void freeze.catch(() => {})
  try {
    const running = await readStarted(gate.mark)
    assert.equal(await processPresent(running.descendant), true)
    assert.notEqual(running.index, f.file('.git/index'))
    const start = performance.now()
    controller.abort(new Error('sensitive abort reason'))
    await assert.rejects(freeze, (error: Error & {code?: string}) => {
      assert.equal(error.code, 'GIT_ABORTED')
      assert.doesNotMatch(error.message, /sensitive|could not be verified/)
      return true
    })
    const elapsed = performance.now() - start
    assert.ok(elapsed < 2000, 'abort latency ' + elapsed.toFixed(1) + ' ms')
    for (const pid of [running.pid, running.descendant]) {
      const end = performance.now() + 500
      while (await processPresent(pid) && performance.now() < end) await delay(10)
      assert.equal(await processPresent(pid), false, 'filter tree process still alive: ' + pid)
    }
    assert.equal(await processPresent(unrelated.pid!), true)
    await assert.rejects(lstat(path.dirname(running.index)), {code: 'ENOENT'})
    await assert.rejects(lstat(gate.completed), {code: 'ENOENT'})
    assert.deepEqual(await indexContents(f.cwd), index)
    t.diagnostic('abort ' + elapsed.toFixed(1) + ' ms; both descendant PIDs exited; index removed')
  } finally {
    await writeFile(gate.release, 'go')
    controller.abort()
    await freeze.catch(() => {})
    unrelated.kill()
    await closed
  }
})

test('timeout budget spans the whole freeze and cleans up; pre-abort is immediate', {timeout: deadline}, async t => {
  const f = await repoFixture(t)
  const gate = await slowFilter(f)
  const before = await testScratch()
  const pending = freezeWorktreeAsync({cwd: f.cwd, timeoutMs: 1100})
  void pending.catch(() => {})
  try {
    await assert.rejects(pending, {code: 'GIT_TIMEOUT'})
    assert.deepEqual(await testScratch(), before)
    const already = AbortSignal.abort('must not surface this')
    await assert.rejects(gitAsync(f.cwd, ['version'], {signal: already}), {code: 'GIT_ABORTED'})
    await assert.rejects(freezeWorktreeAsync({cwd: f.cwd, signal: already}), {code: 'GIT_ABORTED'})
  } finally {
    await writeFile(gate.release, 'go')
    await pending.catch(() => {})
  }
})

test('same-SHA symbolic branch switch while freezing never returns evidence', {timeout: deadline}, async t => {
  const f = await repoFixture(t)
  const gate = await slowFilter(f)
  await f.git('branch', 'same-sha')
  const before = await testScratch()
  const pending = freezeWorktreeAsync({cwd: f.cwd})
  void pending.catch(() => {})
  try {
    const running = await readStarted(gate.mark)
    // Only the test's isolated repository: alter the symbolic ref without touching its index.
    await f.git('symbolic-ref', 'HEAD', 'refs/heads/same-sha')
    assert.equal(await f.git('rev-parse', 'HEAD'), f.base)
    await writeFile(gate.release, 'go')
    await assert.rejects(pending, /branch changed during freeze/)
    assert.deepEqual(await testScratch(), before)
    const end = performance.now() + 4000
    while (await processPresent(running.descendant) && performance.now() < end) await delay(20)
    assert.equal(await processPresent(running.descendant), false)
  } finally {
    await writeFile(gate.release, 'go')
    await pending.catch(() => {})
  }
})

async function repoListing(dir: string): Promise<string[]> {
  const listing: string[] = []
  for (const item of await readdir(dir, {withFileTypes: true})) {
    const child = path.join(dir, item.name)
    if (item.isDirectory()) {
      listing.push(item.name + '/')
      listing.push(...(await repoListing(child)).map(entry => item.name + '/' + entry))
    } else listing.push(item.name + ' ' + hash(await readFile(child)))
  }
  return listing.sort()
}

test('merge preview supports inferred and explicit base, raw tree and true conflict without repo writes', async t => {
  const f = await repoFixture(t)
  const base = f.base!
  await f.git('branch', 'source')
  await f.put('main.txt', 'target content\n')
  await f.git('add', 'main.txt')
  await f.git('commit', '-m', 'target only')
  const target = await f.git('rev-parse', 'HEAD')
  await f.git('switch', 'source')
  await f.put('source.txt', 'source content\n')
  await f.git('add', 'source.txt')
  await f.git('commit', '-m', 'source only')
  const source = await f.git('rev-parse', 'HEAD')
  const sourceTree = await f.git('rev-parse', 'HEAD^{tree}')
  await f.git('switch', '-c', 'conflict', base)
  await f.put('main.txt', 'conflicting content\n')
  await f.git('add', 'main.txt')
  await f.git('commit', '-m', 'conflicting source')
  const bad = await f.git('rev-parse', 'HEAD')
  const original = await repoListing(f.cwd)
  const scratch = await testScratch()
  const merge = (sourceTreeOrCommit: string, explicit?: string) => previewMergeAsync({repoDir: f.cwd,
    sourceTreeOrCommit, targetRefOrCommit: 'refs/heads/main', base: explicit})
  const clean = await merge(source)
  assert.equal(clean.ok, true, clean.detail)
  assert.equal(clean.clean, true)
  assert.match(clean.mergedTree!, /^[0-9a-f]{40,64}$/)
  assert.deepEqual(clean.conflictFiles, [])
  assert.equal((await merge(sourceTree, base)).mergedTree, clean.mergedTree)
  const conflict = await merge(bad, base)
  assert.equal(conflict.ok, true, conflict.detail)
  assert.equal(conflict.clean, false)
  assert.deepEqual(conflict.conflictFiles, ['main.txt'])
  assert.equal((await merge(sourceTree)).ok, false)
  assert.equal((await merge('missing-source')).mergedTree, null)
  assert.equal(await f.git('rev-parse', 'refs/heads/main'), target)
  assert.deepEqual(await repoListing(f.cwd), original)
  assert.deepEqual(await testScratch(), scratch)
})
