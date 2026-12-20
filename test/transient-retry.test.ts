import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import type { RunContext } from '../src/contracts.ts'

type RunResult = { text: string, sessionId?: string }

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-transient-retry-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'test\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function cleanup(root: string) {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch { /* A transient Windows handle can keep the fixture alive; leave it for the OS to reclaim. */ }
}

function registry(run: (ctx: RunContext) => Promise<RunResult>) {
  const plugins = new Registry()
  plugins.modules.set('dsh', { id: 'dsh', title: 'Transient fixture', probe: async () => ({ available: true, capabilities: [] }), run })
  return plugins
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await delay(25)
  }
  throw new Error('等待 ' + label + ' 超时')
}

// 测试会 mock Date，轮询改用真实单调时钟，避免把等待也冻结在 mock 时间里。
async function waitForTerminal(check: () => boolean, label: string, timeoutMs = 12000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (check()) return
    await delay(25)
  }
  throw new Error('等待 ' + label + ' 超时')
}

const create = (core: Core, title: string) => core.request('task.create', {
  title, prompt: title, acceptance: 'review', profileId: 'dsh',
})

const temporary = () => Object.assign(Error('temporary request limit'), {
  code: 'TEMPORARY', failureKind: 'rate_limit', retryable: true,
})

async function stop(core: Core) {
  try { await core.request('shutdown', { mode: 'stop' }) } catch { /* A failed assertion may already have closed this fixture. */ }
  await delay(150)
  try { core.store.db.close() } catch { /* Closing twice is harmless in test cleanup. */ }
}

test('autoRetry 关闭时不安排 TEMPORARY 重试', async t => {
  const root = project()
  const core = new Core(root, registry(async ctx => {
    ctx.emit({ type: 'session', sessionId: 'session-off', message: 'ready' })
    throw temporary()
  }))
  t.after(async () => { await stop(core); cleanup(root) })
  const task = await create(core, 'policy off')
  await core.request('task.dispatch', { id: task.id })
  await waitFor(() => core.store.latest(task.id).status === 'failed', '首次失败')
  await delay(150)
  assert.equal(core.store.runs().length, 1)
  assert.deepEqual(core.store.get('pendingRetries', {}), {})
  assert.equal(core.store.events().some(event => event.type === 'retry.scheduled'), false)
})

test('TEMPORARY 使用原会话和原工作目录，保留未提交改动', async t => {
  let calls = 0
  let firstCwd = ''
  const plugins = registry(async ctx => {
    calls++
    if (calls === 1) {
      firstCwd = ctx.cwd
      writeFileSync(path.join(ctx.cwd, 'partial.txt'), 'progress')
      ctx.emit({ type: 'session', sessionId: 'session-resume', message: 'ready' })
      throw temporary()
    }
    assert.equal(ctx.sessionId, 'session-resume')
    assert.equal(ctx.cwd, firstCwd)
    assert.equal(readFileSync(path.join(ctx.cwd, 'partial.txt'), 'utf8'), 'progress')
    return { text: 'resumed', sessionId: ctx.sessionId }
  })
  const root = project()
  const core = new Core(root, plugins)
  t.after(async () => { await stop(core); cleanup(root) })
  await core.request('policy.save', { autoRetry: true })
  const task = await create(core, 'same session retry')
  await core.request('task.dispatch', { id: task.id })
  await waitFor(() => core.store.runs().length >= 2 && core.store.latest(task.id).status === 'succeeded',
    '同会话恢复完成', 12000)

  const runs = core.store.runs().filter(run => run.taskId === task.id)
  assert.equal(runs.length, 2)
  const failed = runs.find(run => run.status === 'failed')
  const resumed = runs.find(run => run.status === 'succeeded')
  assert.ok(failed && resumed)
  assert.equal(failed.status, 'failed')
  assert.equal(resumed.status, 'succeeded')
  assert.equal(resumed.attemptId, failed.attemptId)
  assert.equal(resumed.sessionId, failed.sessionId)
  assert.equal(resumed.cwd, failed.cwd)
  assert.equal(resumed.resumedFrom, failed.id)

  const events = core.store.events(0, task.id)
  const failure = events.find(event => event.type === 'run.failed' && event.runId === failed.id)
  assert.deepEqual({ code: failure?.data.code, failureKind: failure?.data.failureKind, retryable: failure?.data.retryable },
    { code: 'TEMPORARY', failureKind: 'rate_limit', retryable: true })
  const scheduled = events.find(event => event.type === 'retry.scheduled' && event.runId === failed.id)
  assert.equal(scheduled?.data.mode, 'resume')
  assert.equal(scheduled?.data.failureKind, 'rate_limit')
  assert.equal(scheduled?.data.retryable, true)
  const claimed = events.find(event => event.type === 'retry.claimed' && event.runId === failed.id)
  assert.equal(claimed?.data.mode, 'resume')
  assert.equal(claimed?.data.failureKind, 'rate_limit')
  assert.equal(claimed?.data.retryable, true)
  const resumedEvent = events.find(event => event.type === 'retry.resumed' && event.runId === resumed.id)
  assert.equal(resumedEvent?.data.sourceRunId, failed.id)
  assert.equal(resumedEvent?.data.failureKind, 'rate_limit')
  assert.equal(resumedEvent?.data.retryable, true)
  assert.equal(core.store.get('retried.' + task.id), failed.id)
  assert.equal(core.store.get('pendingRetries', {})[task.id], undefined)
})

test('同一 TEMPORARY 失败最多自动恢复一次', async t => {
  let calls = 0
  const plugins = registry(async ctx => {
    calls++
    ctx.emit({ type: 'session', sessionId: 'session-once', message: 'ready' })
    if (calls <= 2) throw temporary()
    return { text: 'unexpected third call', sessionId: ctx.sessionId }
  })
  const root = project()
  const core = new Core(root, plugins)
  t.after(async () => { await stop(core); cleanup(root) })
  await core.request('policy.save', { autoRetry: true })
  const task = await create(core, 'retry once')
  await core.request('task.dispatch', { id: task.id })
  await waitFor(() => core.store.runs().length >= 2 && core.store.latest(task.id).status === 'failed',
    '第二次失败', 12000)
  await delay(3500)
  assert.equal(calls, 2)
  assert.equal(core.store.runs().length, 2)
  assert.deepEqual(core.store.get('pendingRetries', {}), {})
  assert.equal(core.store.latest(task.id).status, 'failed')
})

test('没有会话时仍按原派发逻辑创建新执行尝试', async t => {
  let calls = 0
  let firstCwd = ''
  const plugins = registry(async ctx => {
    calls++
    if (calls === 1) {
      firstCwd = ctx.cwd
      throw temporary()
    }
    assert.equal(ctx.sessionId, undefined)
    assert.notEqual(ctx.cwd, firstCwd)
    return { text: 'dispatch retry' }
  })
  const root = project()
  const core = new Core(root, plugins)
  t.after(async () => { await stop(core); cleanup(root) })
  await core.request('policy.save', { autoRetry: true })
  const task = await create(core, 'dispatch retry')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await core.request('task.dispatch', { id: task.id })
  await waitForTerminal(() =>
    core.store.latest(task.id).status === 'failed' &&
    core.store.get('pendingRetries', {})[task.id] !== undefined && core.live.size === 0,
  '首次失败与待重试落盘')
  const original = core.store.latest(task.id)
  assert.equal(original.status, 'failed', original.error ?? undefined)
  assert.equal(original.sessionId, null)
  const pending = core.store.get('pendingRetries', {})[task.id]
  assert.equal(pending?.runId, original.id)
  assert.equal(pending.mode, 'dispatch')
  assert.ok(pending.at > Date.now())

  // Advance to the recorded retry deadline and wake the real scheduler.
  t.mock.timers.setTime(pending.at)
  core.schedule()
  await waitForTerminal(() => {
    const completed = core.store.runs().filter(run => run.taskId === task.id)
    return completed.length === 2 && completed[0].status === 'succeeded' && core.live.size === 0
  }, '重试执行完成')

  const runs = core.store.runs().filter(run => run.taskId === task.id)
  assert.equal(runs.length, 2)
  const [retried] = runs
  assert.equal(retried.status, 'succeeded', retried.error ?? undefined)
  assert.notEqual(retried.attemptId, original.attemptId)
  assert.notEqual(retried.cwd, original.cwd)
  assert.equal(retried.resumedFrom, null)
  assert.equal(core.store.events(0, task.id).find(event => event.type === 'retry.queued')?.data.mode, 'dispatch')
})

test('待重试跨重启继续一次，已完成的重试不会重复', async t => {
  let calls = 0
  let firstCwd = ''
  const plugins = registry(async ctx => {
    calls++
    if (calls === 1) {
      firstCwd = ctx.cwd
      ctx.emit({ type: 'session', sessionId: 'session-restart', message: 'ready' })
      throw temporary()
    }
    assert.equal(ctx.sessionId, 'session-restart')
    assert.equal(ctx.cwd, firstCwd)
    return { text: 'restart retry', sessionId: ctx.sessionId }
  })
  const root = project()
  const first = new Core(root, plugins)
  const cores: Core[] = [first]
  t.after(async () => { for (const core of cores) await stop(core); cleanup(root) })
  await first.request('policy.save', { autoRetry: true })
  const task = await create(first, 'restart retry')
  await first.request('task.dispatch', { id: task.id })
  await waitFor(() => first.store.latest(task.id).status === 'failed' &&
    first.store.events(0, task.id).some(event => event.type === 'retry.scheduled'), '待重试落盘')
  await stop(first)

  const second = new Core(root, plugins)
  cores.push(second)
  second.schedule()
  await waitFor(() => second.store.runs().length === 2 && second.store.latest(task.id).status === 'succeeded',
    '重启后恢复一次', 12000)
  assert.equal(calls, 2)
  assert.equal(second.store.events(0, task.id).filter(event => event.type === 'retry.scheduled').length, 1)
  assert.equal(second.store.events(0, task.id).filter(event => event.type === 'retry.resumed').length, 1)
  assert.equal(second.store.get('pendingRetries', {})[task.id], undefined)

  await stop(second)
  const third = new Core(root, plugins)
  cores.push(third)
  third.schedule()
  await delay(500)
  assert.equal(calls, 2)
  assert.equal(third.store.runs().length, 2)
})
