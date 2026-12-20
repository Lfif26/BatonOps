import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { spawn, type SpawnOptions } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { checkoutAsync, git } from '../src/git.ts'
import type { RunContext } from '../src/contracts.ts'

function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-checkout-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'AO Checkout Fixture'])
  git(dir, ['config', 'user.email', 'checkout-fixture@localhost'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(path.join(dir, 'README.md'), 'test\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'baseline'])
  return dir
}

function setup(run: (ctx: RunContext) => Promise<{text:string,sessionId?:string}>, root = project()) {
  const plugins = new Registry()
  plugins.modules.set('dsh', {id:'dsh', title:'Test', probe:async()=>({available:true,capabilities:[]}), run})
  return {core:new Core(root, plugins), root}
}

const create = (core: Core, title: string, extra: any = {}) =>
  core.request('task.create', {title, prompt:title, acceptance:'review', profileId:'dsh', ...extra})

async function waitStatus(core: Core, taskId: string, statuses: string | string[], timeoutMs = 6000) {
  const wanted = new Set(Array.isArray(statuses) ? statuses : [statuses])
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const task = core.store.task(taskId)
    if (wanted.has(task.status)) return task
    await delay(20)
  }
  throw new Error('等待 ' + [...wanted].join('/') + ' 超时，当前 ' + core.store.task(taskId).status)
}

async function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return Promise.race([promise, delay(timeoutMs, undefined, {ref:false}).then(() => {
    throw new Error(label + ' 未在等待期间响应')
  })])
}

const fixtureTimeoutMs = 30000

async function waitFile(file: string, timeoutMs = fixtureTimeoutMs) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (existsSync(file)) return
    await delay(20)
  }
  throw new Error('等待检出钩子标记超时：' + file)
}

async function waitIdle(core: Core, timeoutMs = fixtureTimeoutMs) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if ((await core.request('ping')).active === 0) return
    await delay(20)
  }
  throw new Error('等待执行收尾超时')
}

type CheckoutGate = {started:string, release:string, exited:string}

/** 在 Git 的真实 post-checkout 钩子里阻塞检出或让后台进程继续持有输出管道。 */
function checkoutGate(root: string, t: TestContext, holdOutputAfterExit = false): CheckoutGate {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-checkout-gate-'))
  const started = path.join(dir, 'started')
  const release = path.join(dir, 'release')
  const exited = path.join(dir, 'exited')
  const key = 'AO_CHECKOUT_' + path.basename(dir).replace(/[^a-z0-9]/gi, '').toUpperCase()
  const startedKey = key + '_STARTED', releaseKey = key + '_RELEASE', exitedKey = key + '_EXITED'
  const before = {started:process.env[startedKey], release:process.env[releaseKey], exited:process.env[exitedKey]}
  process.env[startedKey] = started
  process.env[releaseKey] = release
  process.env[exitedKey] = exited
  t.after(() => {
    if (before.started === undefined) delete process.env[startedKey]
    else process.env[startedKey] = before.started
    if (before.release === undefined) delete process.env[releaseKey]
    else process.env[releaseKey] = before.release
    if (before.exited === undefined) delete process.env[exitedKey]
    else process.env[exitedKey] = before.exited
  })
  const hook = path.join(root, '.git', 'hooks', 'post-checkout')
  mkdirSync(path.dirname(hook), {recursive:true})
  writeFileSync(hook, [
    '#!/bin/sh',
    ...(holdOutputAfterExit ? ['('] : []),
    'echo started > "$' + startedKey + '"',
    'i=0',
    'while [ ! -f "$' + releaseKey + '" ] && [ "$i" -lt 120 ]; do',
    '  sleep 1',
    '  i=$((i+1))',
    'done',
    'echo exited > "$' + exitedKey + '"',
    ...(holdOutputAfterExit ? [') </dev/null &'] : [])
  ].join('\n') + '\n')
  try { chmodSync(hook, 0o755) } catch { /* Windows 不需要可执行位。 */ }
  return {started, release, exited}
}

/** 先释放夹具，再等待执行收尾，最后关闭数据库，避免后台检出或 Harness 继续写库。 */
async function closeFixture(core: Core, gates: CheckoutGate[] = []) {
  for (const gate of gates) if (!existsSync(gate.release)) writeFileSync(gate.release, 'go')
  const idle = new Promise<void>(resolve => {
    const timer = setTimeout(() => resolve(), 15000)
    core.onIdleClose = () => { clearTimeout(timer); resolve() }
  })
  try { await core.request('shutdown', {mode:'stop'}) } catch { /* 已经停止的实例保持原状态。 */ }
  await idle
  core.store.db.close()
}

test('异步检出沿用普通与继承工作树的入参和基线', async () => {
  const root = project()
  const base = git(root, ['rev-parse', 'HEAD'])
  const normal = await checkoutAsync(root, 'A-normal')
  assert.deepEqual(normal, {cwd:path.join(root, '.ao', 'worktrees', 'A-normal'), base,
    branch:'ao/a-normal', target:'main'})
  assert.equal(git(normal.cwd, ['rev-parse', 'HEAD']), base)

  writeFileSync(path.join(root, 'inherited.txt'), 'next\n')
  git(root, ['add', 'inherited.txt'])
  git(root, ['commit', '-m', 'inherited start'])
  const start = git(root, ['rev-parse', 'HEAD'])
  const inherited = await checkoutAsync(root, 'A-inherited', {start, base})
  assert.deepEqual(inherited, {cwd:path.join(root, '.ao', 'worktrees', 'A-inherited'), base,
    branch:'ao/a-inherited', target:'main'})
  assert.equal(git(inherited.cwd, ['rev-parse', 'HEAD']), start)
})

test('零提交仓库首次异步检出建立空基线并保留未出生分支', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-checkout-empty-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Checkout Fixture'])
  git(root, ['config', 'user.email', 'checkout-fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'untracked fixture\n')
  assert.throws(() => git(root, ['rev-parse', '--verify', 'HEAD']), /single revision|unknown revision/)

  const result = await checkoutAsync(root, 'A-empty')
  assert.equal(result.cwd, path.join(root, '.ao', 'worktrees', 'A-empty'))
  assert.equal(result.branch, 'ao/a-empty')
  assert.equal(result.target, 'main')
  assert.match(result.base, /^[0-9a-f]{40}$/)
  assert.equal(git(result.cwd, ['rev-parse', 'HEAD']), result.base)
  assert.equal(git(result.cwd, ['ls-tree', '--name-only', 'HEAD']), '')
  assert.ok(!existsSync(path.join(result.cwd, 'README.md')))
  assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.throws(() => git(root, ['rev-parse', '--verify', 'HEAD']), /single revision|unknown revision/)
})

test('损坏的分支引用仍报原始错误且不建立空基线', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-checkout-broken-'))
  git(root, ['init', '-b', 'main'])
  mkdirSync(path.join(root, '.git', 'refs', 'heads'), {recursive:true})
  writeFileSync(path.join(root, '.git', 'refs', 'heads', 'main'), '0'.repeat(40) + '\n')
  assert.throws(() => git(root, ['rev-parse', '--verify', 'HEAD^{commit}']),
    /not a valid|invalid|bad object|unknown revision|ambiguous|needed a single revision/i)

  await assert.rejects(checkoutAsync(root, 'A-broken'),
    /not a valid|invalid|bad object|unknown revision|ambiguous|needed a single revision/i)
  assert.ok(!existsSync(path.join(root, '.ao', 'worktrees', 'A-broken')))
  assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.throws(() => git(root, ['rev-parse', '--verify', 'HEAD^{commit}']),
    /not a valid|invalid|bad object|unknown revision|ambiguous|needed a single revision/i)
})

test('慢检出期间真实调度入口仍响应 ping、状态和其他工单操作', async (t) => {
  let harnessCalls = 0
  const {core, root} = setup(async () => { harnessCalls++; return {text:'已完成'} })
  const gates: CheckoutGate[] = []
  t.after(() => closeFixture(core, gates))
  const gate = checkoutGate(root, t)
  gates.push(gate)
  const task = await create(core, '慢检出')
  await core.request('task.dispatch', {id:task.id})
  try {
    await waitFile(gate.started)
    const startingRun = core.store.latest(task.id)
    assert.equal(startingRun.status, 'starting')
    assert.equal(core.store.task(task.id).status, 'running')

    const pingAt = Date.now()
    const ping = await within(core.request('ping'), 1000, 'ping')
    const pingMs = Date.now() - pingAt
    const snapshotAt = Date.now()
    const snapshot = await within(core.request('snapshot'), 1000, '状态快照')
    const snapshotMs = Date.now() - snapshotAt
    const other = await within(create(core, '其他工单', {dependencies:[task.id]}), 1000, '其他工单创建')
    const cancelAt = Date.now()
    const cancelled = await within(core.request('task.cancel', {id:other.id}), 1000, '其他工单取消')
    const cancelMs = Date.now() - cancelAt

    assert.equal(core.store.latest(task.id).status, 'starting', '响应完成时检出仍在等待')
    assert.equal(existsSync(gate.exited), false, '检出钩子未自行退出')
    assert.equal(ping.active, 1)
    assert.equal(snapshot.tasks.find((item:any) => item.id === task.id)?.status, 'running')
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(harnessCalls, 0, '等待检出时 Harness 不应启动')
    assert.ok(existsSync(gate.started) && !existsSync(gate.release), '响应应发生在钩子仍阻塞检出的期间')
    assert.ok(pingMs < 1000 && snapshotMs < 1000 && cancelMs < 1000, '等待期间操作不应被检出阻塞')

    writeFileSync(gate.release, 'go')
    await waitStatus(core, task.id, 'review', fixtureTimeoutMs)
    assert.equal(harnessCalls, 1)
    assert.equal(core.store.latest(task.id).status, 'succeeded')
    const checked = core.store.events(0, task.id).find((event:any) => event.type === 'run.checkout')
    assert.ok(checked && Number(checked.data.elapsedMs) >= 0)
  } finally {
    writeFileSync(gate.release, 'go')
  }
})

test('检出等待中取消后原 Run 收尾且 Harness 不启动，并保留诊断', async (t) => {
  let harnessCalls = 0
  const {core, root} = setup(async () => { harnessCalls++; return {text:'不应启动'} })
  const gates: CheckoutGate[] = []
  t.after(() => closeFixture(core, gates))
  const gate = checkoutGate(root, t)
  gates.push(gate)
  const task = await create(core, '检出中取消')
  await core.request('task.dispatch', {id:task.id})
  const bystander = spawn('git', ['hash-object', '--stdin'], {cwd:root, windowsHide:true, stdio:['pipe', 'pipe', 'pipe']})
  bystander.on('error', () => {})
  try {
    await waitFile(gate.started)
    await delay(100)
    assert.equal(bystander.exitCode, null, '用于核对的独立 Git 进程应仍在等待输入')
    const run = core.store.latest(task.id)
    const cancelledAt = Date.now()
    const cancelled = await within(core.request('task.cancel', {id:task.id}), 1000, '取消')
    assert.equal(cancelled.status, 'running', '取消请求先进入既有停止流程')
    await waitStatus(core, task.id, 'cancelled', fixtureTimeoutMs)
    assert.ok(Date.now() - cancelledAt < 5000, '原 Run 应在停止请求后收尾')
    assert.equal(existsSync(gate.exited), false, '取消应在钩子自退出前收尾')

    const finished = core.store.latest(task.id)
    assert.equal(finished.id, run.id)
    assert.equal(finished.status, 'cancelled')
    assert.equal(core.store.task(task.id).status, 'cancelled')
    assert.equal(harnessCalls, 0)
    assert.equal(finished.cwd, null)
    assert.match(finished.error, /停止/)
    const events = core.store.events(0, task.id)
    assert.equal(events.some((event:any) => event.type === 'run.started'), false)
    const diagnostic = events.find((event:any) => event.type === 'run.checkout.failed')
    assert.ok(diagnostic, '取消后应保留检出诊断')
    assert.equal(diagnostic.data.aborted, true)
    assert.equal(diagnostic.data.cwd, path.join(root, '.ao', 'worktrees', run.attemptId))
    assert.equal(diagnostic.data.branch, 'ao/' + run.attemptId.toLowerCase())
    assert.ok(Number.isFinite(diagnostic.data.elapsedMs))
    assert.equal(bystander.exitCode, null, '取消只结束本次检出子进程，不应结束其他 Git 进程')
  } finally {
    const closed = new Promise<void>(resolve => bystander.once('close', () => resolve()))
    bystander.stdin.end()
    await Promise.race([closed, delay(2000)])
    if (bystander.exitCode === null) bystander.kill()
    writeFileSync(gate.release, 'go')
  }
})

test('Git 先退出且输出管道仍打开时，取消应及时收尾原 Run', async (t) => {
  let harnessCalls = 0
  const {core, root} = setup(async () => { harnessCalls++; return {text:'不应启动'} })
  const gate = checkoutGate(root, t, true)
  t.after(() => closeFixture(core, [gate]))

  // 保留真实 spawn，只观察指定仓库这次 worktree add 的 exit 和 close。
  const realSpawn = spawn
  let pipesClosed = false
  const gitExit = new Promise<number | null>(resolve => {
    t.mock.method(childProcess, 'spawn', (command: string, args: readonly string[], options: SpawnOptions) => {
      const child = realSpawn(command, args, options)
      if (command === 'git' && options.cwd === root && args[2] === 'worktree' && args[3] === 'add') {
        child.once('exit', resolve)
        child.once('close', () => { pipesClosed = true })
      }
      return child
    })
    syncBuiltinESMExports()
  })
  try {
    const task = await create(core, 'Git 退出后取消检出')
    await core.request('task.dispatch', {id:task.id})
    await waitFile(gate.started)
    assert.equal(await within(gitExit, fixtureTimeoutMs, 'Git 主进程退出'), 0)
    assert.equal(pipesClosed, false, '取消前 Git 输出管道仍打开')
    const run = core.store.latest(task.id)
    assert.equal(run.status, 'starting')

    const cancelledAt = Date.now()
    await core.request('task.cancel', {id:task.id})
    await waitStatus(core, task.id, 'cancelled', 5000)
    await waitIdle(core, 5000)
    t.diagnostic('取消到原 Run 收尾 ' + (Date.now() - cancelledAt) + 'ms')
    assert.equal(existsSync(gate.exited), false, '原 Run 应在持有管道的后台进程退出前收尾')
    assert.equal(core.store.latest(task.id).id, run.id)
    assert.equal(core.store.latest(task.id).status, 'cancelled')
    assert.equal(harnessCalls, 0)
    const events = core.store.events(0, task.id)
    assert.equal(events.some((event:any) => event.type === 'run.started'), false)
    assert.equal(events.find((event:any) => event.type === 'run.checkout.failed')?.data.aborted, true)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    writeFileSync(gate.release, 'go')
    if (existsSync(gate.started)) await waitFile(gate.exited)
  }
})

test('检出失败时原 Run 失败、Harness 不启动并保留诊断', async (t) => {
  let harnessCalls = 0
  const {core, root} = setup(async () => { harnessCalls++; return {text:'不应启动'} })
  t.after(() => closeFixture(core))
  const task = await create(core, '检出失败')
  const base = git(root, ['rev-parse', 'HEAD'])
  core.store.set('workflow.base.' + task.id, {start:'0'.repeat(40), base})
  await core.request('task.dispatch', {id:task.id})
  await waitStatus(core, task.id, 'failed', fixtureTimeoutMs)
  const run = core.store.latest(task.id)
  assert.equal(harnessCalls, 0)
  assert.equal(run.status, 'failed')
  assert.equal(core.store.task(task.id).status, 'failed')
  const diagnostic = core.store.events(0, task.id).find((event:any) => event.type === 'run.checkout.failed')
  assert.ok(diagnostic, '失败后应保留检出诊断')
  assert.equal(diagnostic.data.aborted, false)
  assert.match(String(diagnostic.data.stderr), /fatal|invalid|not a valid/i)
})

test('检出等待中原有时限仍生效，超时不启动 Harness', async (t) => {
  let harnessCalls = 0
  const {core, root} = setup(async () => { harnessCalls++; return {text:'不应启动'} })
  const gates: CheckoutGate[] = []
  t.after(() => closeFixture(core, gates))
  await core.request('profile.save', {id:'dsh', timeoutMs:0, maxConcurrency:1})
  // 先用不限时的探测执行测量真实调度入口到钩子启动的耗时。
  const probeGate = checkoutGate(root, t)
  gates.push(probeGate)
  const probeTask = await create(core, '检出用时探测')
  const probeAt = Date.now()
  await core.request('task.dispatch', {id:probeTask.id})
  await waitFile(probeGate.started)
  const startupMs = Date.now() - probeAt
  await core.request('task.cancel', {id:probeTask.id})
  writeFileSync(probeGate.release, 'go')
  await waitStatus(core, probeTask.id, 'cancelled', fixtureTimeoutMs)
  await waitIdle(core)
  // 时限覆盖本机真实的检出启动耗时，确保慢机器上也是钩子先阻塞、时限后触发。
  const timeoutMs = Math.max(5000, Math.ceil(startupMs * 3) + 2000)
  await core.request('profile.save', {id:'dsh', timeoutMs, maxConcurrency:1})
  const gate = checkoutGate(root, t)
  gates.push(gate)
  const task = await create(core, '检出中超时')
  await core.request('task.dispatch', {id:task.id})
  try {
    await waitFile(gate.started)
    assert.equal(core.store.latest(task.id).status, 'starting', '时限应在钩子已阻塞检出后触发')
    assert.equal(existsSync(gate.exited), false, '触发时限时检出钩子仍在阻塞')
    await waitStatus(core, task.id, 'failed', timeoutMs + fixtureTimeoutMs)
    const run = core.store.latest(task.id)
    assert.equal(harnessCalls, 0)
    assert.equal(run.status, 'failed')
    assert.match(run.error, /执行配置时限/)
    const events = core.store.events(0, task.id)
    assert.ok(events.some((event:any) => event.type === 'run.failed' && event.data.code === 'TIMEOUT'))
    const diagnostic = events.find((event:any) => event.type === 'run.checkout.failed')
    assert.equal(diagnostic?.data.timedOut, true)
    assert.equal(diagnostic?.data.aborted, true)
  } finally {
    writeFileSync(gate.release, 'go')
  }
})
