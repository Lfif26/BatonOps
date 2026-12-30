import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {initializePublication} from '../src/repository-verification.ts'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {selectCompletedTurn} from '../plugins/codex/native-result.ts'
import type {Adapter, RunContext} from '../src/contracts.ts'
import {Core} from '../src/core.ts'
import {git} from '../src/git.ts'
import {WORKER_SUBAGENT_POLICY} from '../src/project-brief.ts'
import {Registry} from '../src/registry.ts'

async function fixture(t: TestContext, run: Adapter['run'], readCompletedNativeTurn?: Adapter['readCompletedNativeTurn']) {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m10-b5-'))
  await initializePublication(root, {allowExistingEmptyDir: true})
  git(root, ['config', 'user.name', 'AO M10 Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  const tree = git(root, ['write-tree'])
  const baseline = git(root, ['commit-tree', tree, '-m', 'baseline'])
  git(root, ['update-ref', 'refs/heads/main', baseline])

  const registry = new Registry()
  for (const id of ['codex', 'dsh']) {
    registry.modules.set(id, {
      id, title: 'M10 fixture', probe: async () => ({available: true}), run, readCompletedNativeTurn
    })
  }
  const core = new Core(root, registry)
  t.after(async () => {
    const idle = new Promise<void>(resolve => { core.onIdleClose = resolve })
    await core.request('shutdown', {mode: 'stop'})
    await idle
    core.store.db.close()
  }, {timeout: 10000})
  return {core, root, registry, baseline}
}

function create(core: Core, profileId = 'codex') {
  return core.request('task.create', {
    title: '工单治理验证', prompt: '核对原始工单正文', acceptance: '核对原始验收条件', profileId
  })
}

async function finished(core: Core, taskId: string, status: string) {
  const {id} = core.store.latest(taskId)
  const deadline = Date.now() + 20_000
  while (core.live.has(id)) {
    assert.ok(Date.now() < deadline, `等待工单 ${taskId} 的执行 ${id} 收尾超时`)
    await delay(20)
  }
  const run = core.store.run(id)
  assert.equal(run.status, status, run.error ?? undefined)
  return run
}

test('M10-F5：角色首次执行在检出前失败，重派保留只读快照并通过验收', async t => {
  let roleContext: RunContext | undefined
  const {core, root, registry, baseline} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') {
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), '只能在派生快照读取的改动\n')
      return {text: '父工单已交付', sessionId: 'native-f5-parent'}
    }
    roleContext = ctx
    assert.equal(readFileSync(path.join(ctx.cwd, 'feature.txt'), 'utf8').trimEnd(), '只能在派生快照读取的改动')
    const template = ctx.prompt.split(/\r?\n/).findLast(line => line.startsWith('AO_VERDICT '))
    assert.ok(template)
    const {revision} = JSON.parse(template.slice('AO_VERDICT '.length))
    return {
      text: 'AO_VERDICT ' + JSON.stringify({decision: 'pass', revision, evidence: ['读取快照中的 feature.txt']}),
      sessionId: 'native-f5-review'
    }
  })
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'codex'})
  await core.request('policy.save', {deliveryMode: 'strict', autoQualityReview: false, manualAcceptance: true})
  const parent = await create(core)
  await core.request('task.dispatch', {id: parent.id})
  const parentRun = await finished(core, parent.id, 'succeeded')
  const inspected = await core.request('task.review', {id: parent.id})

  const failBeforeCheckout = t.mock.method(registry, 'load', async () => {
    const child = core.store.tasks().find(task => task.parentId === parent.id && task.kind === 'review')
    assert.ok(child)
    const reserved = core.store.latest(child.id)
    assert.equal(reserved.status, 'starting')
    assert.equal(reserved.cwd, null)
    throw Error('测试注入：检出前适配器加载失败')
  })
  await core.request('assurance.request', {
    id: parent.id, expectedRevision: inspected.taskRevision, mode: 'quality', requestId: 'm10-f5-review'
  })
  const child = core.store.tasks().find(task => task.parentId === parent.id && task.kind === 'review')
  assert.ok(child)
  const first = await finished(core, child.id, 'failed')
  assert.match(first.error, /检出前适配器加载失败/)
  assert.equal(first.cwd, null)
  assert.equal(roleContext, undefined)
  assert.equal(failBeforeCheckout.mock.callCount(), 1)
  failBeforeCheckout.mock.restore()

  const inherited = core.store.get('workflow.base.' + child.id)
  assert.ok(inherited?.start)
  assert.notEqual(inherited.start, baseline)
  await core.request('policy.save', {deliveryMode: 'fast', expectedRevision: 1})
  await core.request('task.dispatch', {id: child.id})
  const retry = await finished(core, child.id, 'succeeded')
  assert.notEqual(retry.id, first.id)
  assert.equal(retry.base, inherited.start)
  assert.equal(git(retry.cwd, ['rev-parse', 'HEAD']), inherited.start)
  assert.equal(git(root, ['rev-parse', 'HEAD']), baseline)
  assert.equal(retry.profile.permissionMode, 'read-only')
  assert.equal(retry.deliveryPolicy.mode, parentRun.deliveryPolicy.mode)
  assert.equal(retry.deliveryPolicy.projectPolicyRevision, parentRun.deliveryPolicy.projectPolicyRevision)
  const review = (await core.request('assurance.state', {id: parent.id})).latest.review
  const failures = core.store.events(0, child.id, 500).filter(event => event.type === 'workflow.failed')
  assert.equal(core.store.task(child.id).status, 'done', failures.at(-1)?.message)
  assert.equal(review.decision, 'pass')
  assert.equal(review.childRunId, retry.id)
  assert.equal(review.revision, inspected.revision)
})

test('M10-F8：Core 派单按真实适配器、配置 ID 或模型区分 DS，GPT 同会话续跑保持精简', async t => {
  const calls: RunContext[] = []
  const {core} = await fixture(t, async ctx => {
    calls.push(ctx)
    return {text: '执行完成', sessionId: 'native-prompt-session'}
  })
  const commitPolicy = '交付边界：不要在工作树内手工执行 git commit。改动保持未提交状态，由项目服务统一复核与合入。'
  const routes = [
    {id: 'codex', adapter: 'codex', model: 'gpt-6.2-sol', deepseek: false},
    {id: 'codex-ds', adapter: 'codex', model: '', deepseek: true},
    {id: 'model-route', adapter: 'codex', model: 'deepseek-v4-flash', deepseek: true},
    {id: 'adapter-route', adapter: 'dsh', model: '', deepseek: true}
  ]
  for (const {id, adapter, model, deepseek} of routes) {
    // A blank model inherits the adapter default; profile.save removes the key.
    const saved = await core.request('profile.save', {id, name: id, adapter, model})
    assert.equal(Object.hasOwn(saved, 'model'), model !== '')
    const task = await create(core, id)
    await core.request('task.dispatch', {id: task.id})
    const first = await finished(core, task.id, 'succeeded')
    const ctx = calls.at(-1)
    assert.ok(ctx)
    assert.deepEqual([ctx.profile.id, ctx.profile.adapter, ctx.profile.model], [id, adapter, model === '' ? undefined : model])
    assert.equal(Object.hasOwn(ctx.profile, 'model'), model !== '')
    assert.ok(ctx.prompt.includes('核对原始工单正文'))
    assert.ok(ctx.prompt.includes('核对原始验收条件'))
    assert.ok(ctx.prompt.includes(commitPolicy))
    assert.equal(ctx.prompt.includes(WORKER_SUBAGENT_POLICY), !deepseek, id)
    if (id === 'codex') {
      await core.request('task.resume', {id: task.id, fromRunId: first.id, text: '继续复核当前改动'})
      const resumed = await finished(core, task.id, 'succeeded')
      assert.equal(resumed.resumedFrom, first.id)
      const continuation = calls.at(-1)
      assert.ok(continuation)
      assert.equal(continuation.sessionId, first.sessionId)
      assert.match(continuation.prompt, /继续复核当前改动/)
      for (const text of ['核对原始工单正文', '核对原始验收条件', WORKER_SUBAGENT_POLICY, commitPolicy]) {
        assert.ok(!continuation.prompt.includes(text))
      }
    }
  }
})

async function failedContinuation(t: TestContext) {
  const sessionId = 'native-m10-f3'
  let reads = 0
  const {core} = await fixture(t, async ctx => {
    if (ctx.sessionId) throw Error('turn/start 前失败')
    ctx.emit({type: 'session', message: '回合已开始', sessionId, data: {nativeTurnId: 'turn-1'}})
    throw Error('首回合未取回交付')
  }, async (run, root) => {
    reads += 1
    return selectCompletedTurn({
      id: sessionId, cwd: run.cwd,
      turns: [
        {id: 'turn-1', status: 'failed'},
        {
          id: 'turn-later', status: 'completed',
          startedAt: Math.ceil(Date.parse(run.updatedAt) / 1000) + 1,
          items: [{type: 'agentMessage', phase: 'final_answer', text: '取回后续交付'}]
        }
      ]
    }, run, root)
  })
  const task = await create(core)
  await core.request('task.dispatch', {id: task.id})
  const run1 = await finished(core, task.id, 'failed')
  assert.equal(run1.nativeTurnId, 'turn-1')
  await core.request('task.resume', {id: task.id, fromRunId: run1.id})
  const run2 = await finished(core, task.id, 'failed')
  assert.match(run2.error, /turn\/start 前失败/)
  assert.equal(run2.resumedFrom, run1.id)
  assert.equal(run2.sessionId, run1.sessionId)
  assert.equal(run2.nativeTurnId, null)
  return {core, task, run1, run2, reads: () => reads}
}

test('M10-F3：run.sync 从同工单同会话的前一 Run 继承锚点并取回后续回合', async t => {
  const {core, run2} = await failedContinuation(t)
  const synced = await core.request('run.sync', {id: run2.id})
  assert.equal(synced.resumedFrom, run2.id)
  assert.equal(synced.nativeTurnId, 'turn-later')
  assert.equal(synced.result, '取回后续交付')
  assert.deepEqual(core.store.run(run2.id), run2)
})

test('M10-F3：run.sync 跳过同会话链上的空白锚点', async t => {
  const {core, task, run2} = await failedContinuation(t)
  core.store.db.prepare('UPDATE runs SET nativeTurnId=? WHERE id=?').run('  ', run2.id)
  await core.request('task.resume', {id: task.id, fromRunId: run2.id})
  const run3 = await finished(core, task.id, 'failed')
  const synced = await core.request('run.sync', {id: run3.id})
  assert.equal(synced.nativeTurnId, 'turn-later')
})

for (const boundary of ['跨会话', '跨工单', '坏环']) {
  test(`M10-F3：run.sync 在${boundary}处停止查找`, async t => {
    const {core, run1, run2, reads} = await failedContinuation(t)
    const {db} = core.store
    if (boundary === '跨会话') {
      db.prepare('UPDATE runs SET sessionId=? WHERE id=?').run('other-session', run1.id)
    } else if (boundary === '跨工单') {
      const other = await create(core)
      db.prepare('UPDATE runs SET taskId=? WHERE id=?').run(other.id, run1.id)
    } else {
      db.prepare('UPDATE runs SET nativeTurnId=NULL,resumedFrom=? WHERE id=?').run(run2.id, run1.id)
    }
    await assert.rejects(core.request('run.sync', {id: run2.id}), /无法确认后续回合/)
    assert.equal(reads(), 1)
    assert.deepEqual(core.store.run(run2.id), run2)
  })
}
