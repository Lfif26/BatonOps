import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {initializePublication} from '../src/repository-verification.ts'
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {clipStoredToDisplayLimit, finishRoleReview, normalizeScopeNoteForStorage, roleReviewPrompt, sanitize, sanitizeForStorage, type RoleReviewDecision} from '../src/assurance.ts'
import type {Adapter, RunContext} from '../src/contracts.ts'
import {Core} from '../src/core.ts'
import {git} from '../src/git.ts'
import {autoQualityReview} from '../src/quality-auto.ts'
import {Registry} from '../src/registry.ts'

const originalPrompt = '原始任务说明标记：验证文件交付和行为'
const originalAcceptance = '原始验收条件标记：核对交付文件'
const blocker = 'feature.txt 缺少边界检查'
const firstScope = '增加复核范围：边界行为'
const repairedScope = '经总控批准，同步修改关联的边界处理'

async function until<T>(get: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = get()
    if (value !== undefined) return value
    await delay(20)
  }
  throw new Error('等待超时：' + label)
}

async function stopCore(core: Core) {
  if (!core.store.db.isOpen) return
  let closed = false
  let done!: () => void
  const idle = new Promise<void>(resolve => { done = resolve })
  core.onIdleClose = () => {
    closed = true
    if (core.store.db.isOpen) core.store.db.close()
    done()
  }
  await core.request('shutdown', {mode: 'stop'})
  await until(() => closed && core.live.size === 0 ? true : undefined, '测试 Core 收尾')
  await idle
}

async function fixture(t: TestContext, run: Adapter['run'], reviewProfile = 'codex') {
  const temporary = realpathSync(tmpdir())
  const root = mkdtempSync(path.join(temporary, 'ao-review-convergence-'))
  await initializePublication(root, {allowExistingEmptyDir: true})
  git(root, ['config', 'user.name', 'AO Review Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  const baseline = git(root, ['commit-tree', git(root, ['write-tree']), '-m', 'baseline'])
  git(root, ['update-ref', 'refs/heads/main', baseline])

  const registry = new Registry()
  for (const id of ['codex', 'dsh', 'opencodex']) {
    registry.modules.set(id, {id, title: 'Review fixture', probe: async () => ({available: true}), run})
  }
  const core = new Core(root, registry)
  t.after(async () => {
    await stopCore(core)
    const resolved = realpathSync(root)
    assert.equal(path.dirname(resolved), temporary)
    assert.ok(path.basename(resolved).startsWith('ao-review-convergence-'))
    rmSync(resolved, {recursive: true, force: true, maxRetries: 10, retryDelay: 60})
  })
  await core.request('policy.save', {autoQualityReview: false, manualAcceptance: true})
  if (reviewProfile === 'opencodex') await core.request('plugins.set', {id: 'opencodex', enabled: true})
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: reviewProfile})
  return {core, root, baseline}
}

async function finished(core: Core, taskId: string, status = 'succeeded') {
  const run = await until(() => {
    const row = core.store.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(taskId)
    if (row && !core.live.has(String(row.id))) return core.store.run(String(row.id))
  }, taskId)
  assert.equal(run.status, status, run.error ?? undefined)
  return run
}

async function dispatch(core: Core, title = '来源工单', prompt = originalPrompt) {
  const task = await core.request('task.create', {
    title, prompt, acceptance: originalAcceptance, profileId: 'codex'
  })
  await core.request('task.dispatch', {id: task.id})
  return task
}

async function quality(core: Core, id: string, requestId: string, scopeNote?: string, mode = 'quality') {
  const request = {id, requestId, mode, scopeNote, expectedRevision: core.store.task(id).revision}
  const state = await core.request('assurance.request', request)
  const reviewId = state.latest.review?.childTaskId
  assert.ok(reviewId)
  return {reviewId, request, plan: state.plan}
}

let turnSequence = 0

function verdict(ctx: RunContext, decision: RoleReviewDecision, evidence: string, sessionId: string) {
  const template = ctx.prompt.split(/\r?\n/).findLast(line => line.startsWith('AO_VERDICT '))
  assert.ok(template)
  const {revision} = JSON.parse(template.slice('AO_VERDICT '.length))
  ctx.emit({type: 'session', message: '原生会话确认', sessionId})
  ctx.emit({type: 'activity', message: '原生回合确认', sessionId, data: {nativeTurnId: 'turn-' + ++turnSequence}})
  return {text: 'AO_VERDICT ' + JSON.stringify({decision, revision, evidence: [evidence]}), sessionId}
}

function events(core: Core, taskId: string, type: string) {
  return core.store.events(0, taskId, 500).filter(event => event.type === type)
}

function deliver(ctx: RunContext) {
  writeFileSync(path.join(ctx.cwd, 'feature.txt'), '第一版交付\n')
  return {text: '来源交付完成', sessionId: 'fixture-worker'}
}

test('F2 独立只读零差异跳过、记账且不授予 Git 权限，重复核验不重记', async t => {
  const {core, root, baseline} = await fixture(t, async ctx => {
    assert.equal(ctx.profile.role?.id, 'worker')
    return {text: '完成独立只读分析'}
  })
  await core.request('profile.save', {id: 'codex', permissionMode: 'read-only', isolation: 'worktree'})
  await core.request('policy.save', {autoQualityReview: true})
  const task = await dispatch(core)
  const run = await finished(core, task.id)
  assert.equal(run.isolation, 'worktree')
  assert.notEqual(run.cwd, root)
  const skipped = events(core, task.id, 'quality.auto.skipped')
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].runId, run.id)
  assert.equal(core.store.get('quality.auto.decision.' + task.id).status, 'skipped')
  assert.equal(core.store.get('assurance.plan.' + task.id), null)
  assert.equal(core.store.tasks().filter(item => item.parentId === task.id).length, 0)
  assert.equal(events(core, task.id, 'task.accepted').length, 0)
  assert.equal(git(root, ['rev-parse', 'HEAD']), baseline)
  const ports = {advance: () => assert.fail('无差异不应送审')}
  assert.equal(autoQualityReview(core.store, task.id, 'recovery', ports).status, 'skipped')
  assert.equal(events(core, task.id, 'quality.auto.skipped').length, 1)

  // 同一交付后来出现已暂存的新文件，即使工作文件被移除，也必须重新判定。
  const staged = path.join(run.cwd, 'staged.txt')
  writeFileSync(staged, '实际暂存差异\n')
  git(run.cwd, ['add', '--', 'staged.txt'])
  rmSync(staged)
  let attempted = false
  const reevaluated = autoQualityReview(core.store, task.id, 'recovery', {
    advance: () => { attempted = true }
  })
  assert.equal(attempted, true)
  assert.notEqual(reevaluated.status, 'skipped')
  assert.equal(events(core, task.id, 'quality.auto.skipped').length, 1)
})

for (const result of ['changed', 'unverifiable', 'index-matches-head', 'head-only', 'index-only']) {
  test('F2 独立只读执行 fail-closed · ' + result, async t => {
    const {core} = await fixture(t, async ctx => {
      if (ctx.profile.role?.id === 'review') return verdict(ctx, 'pass', '已核对实际变更', 'auto-review')
      const delivery = deliver(ctx)
      if (result === 'unverifiable') git(ctx.cwd, ['branch', '-m', 'fixture-drift'])
      if (result === 'index-matches-head' || result === 'head-only') {
        const base = git(ctx.cwd, ['rev-parse', 'HEAD'])
        git(ctx.cwd, ['add', '--', 'feature.txt'])
        const head = git(ctx.cwd, ['commit-tree', git(ctx.cwd, ['write-tree']), '-p', base, '-m', 'fixture change'])
        git(ctx.cwd, ['update-ref', 'HEAD', head, base])
        rmSync(path.join(ctx.cwd, 'feature.txt'))
        if (result === 'head-only') git(ctx.cwd, ['read-tree', base])
      } else if (result === 'index-only') {
        git(ctx.cwd, ['add', '--', 'feature.txt'])
        rmSync(path.join(ctx.cwd, 'feature.txt'))
      }
      return delivery
    })
    await core.request('profile.save', {id: 'codex', permissionMode: 'read-only', isolation: 'worktree'})
    await core.request('policy.save', {autoQualityReview: true})
    const task = await dispatch(core)
    const run = await finished(core, task.id)
    if (result === 'index-matches-head' || result === 'head-only') {
      const head = git(run.cwd, ['rev-parse', 'HEAD'])
      assert.notEqual(head, run.base)
      const indexTree = git(run.cwd, ['write-tree'])
      assert.equal(indexTree, git(run.cwd, ['rev-parse', (result === 'head-only' ? run.base : head) + '^{tree}']))
    } else if (result === 'index-only') {
      assert.equal(git(run.cwd, ['rev-parse', 'HEAD']), run.base)
      assert.equal(git(run.cwd, ['diff', '--cached', '--name-only', run.base, '--']), 'feature.txt')
    }
    assert.equal(events(core, task.id, 'quality.auto.skipped').length, 0)
    if (result === 'unverifiable') {
      const [blocked] = events(core, task.id, 'quality.auto.blocked')
      assert.match(blocked?.message, /已切换分支/)
      assert.equal(core.store.get('quality.auto.decision.' + task.id).status, 'blocked')
      assert.equal(core.store.get('assurance.plan.' + task.id), null)
    } else {
      const [requested] = events(core, task.id, 'quality.auto.requested')
      assert.ok(requested)
      await finished(core, requested.data.childTaskId)
      const state = await core.request('assurance.state', {id: task.id})
      assert.equal(state.latest.review.decision, 'pass')
      if (['index-matches-head', 'head-only', 'index-only'].includes(result)) {
        assert.equal(state.plan.revision.split('/')[1], git(run.cwd, ['rev-parse', run.base + '^{tree}']))
      }
      assert.equal(state.plan.integrate, false)
      assert.equal(state.plan.steps.git, undefined)
    }
  })
}

function assertFirstRound(prompt: string) {
  for (const dimension of ['验收条件', '权限与凭据脱敏', 'fail-closed 与资源保护',
    '并发与状态机不变量', '旧数据与缺失输入兼容']) {
    assert.ok(prompt.includes(dimension), dimension)
  }
  assert.match(prompt, /逐文件全量扫齐.*禁止找到 1–2 个阻塞项就提前交卷.*已核查且无问题的维度/)
}

function assertSecondRound(prompt: string, previous: string, current: string, revision: string) {
  assert.match(prompt, /复审轮次：第 2 轮/)
  assert.ok(prompt.includes('上轮阻塞清单\n' + blocker))
  assert.ok(prompt.includes('git diff ' + previous + ' ' + current))
  assert.ok(prompt.includes('本次只读快照提交 ' + current))
  assert.ok(prompt.includes(revision))
  assert.ok(prompt.includes('总控范围修订补充\n' + repairedScope))
  assert.match(prompt, /未改动旧代码.*仅高损失风险.*权限越界或凭据泄漏.*数据损坏或丢失.*误删.*错误合并.*真实主路径崩溃.*AO_VERDICT\.suggestions/)
}

test('F11 兼容默认首轮，复审增量命令仅使用完整 Git OID', () => {
  const head = 'a'.repeat(40), tree = 'b'.repeat(40), previous = 'c'.repeat(64), commit = 'd'.repeat(64)
  const input = {roleId: 'review', taskId: 'parent', runId: 'run', revision: head + '/' + tree, targetHead: head}
  assertFirstRound(roleReviewPrompt(input))
  assert.ok(roleReviewPrompt({...input, round: 2, previousSourceCommit: previous, sourceCommit: commit})
    .includes('git diff ' + previous + ' ' + commit))
  const invalid = previous + ' && unexpected'
  assert.doesNotMatch(roleReviewPrompt({...input, round: 2, previousSourceCommit: invalid, sourceCommit: commit}), /unexpected/)
})

test('F13 scopeNote 脱敏落盘、注入首轮提示、保持原验收条件并拒绝串单', async t => {
  let firstPrompt = ''
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    firstPrompt = ctx.prompt
    return verdict(ctx, 'changes', blocker, 'scope-review')
  })
  const task = await dispatch(core)
  await finished(core, task.id)
  const expectedRevision = core.store.task(task.id).revision
  const input = {id: task.id, mode: 'quality', requestId: 'scope', expectedRevision}
  for (const scopeNote of [1, false, [], {note: firstScope}]) {
    await assert.rejects(core.request('assurance.request', {...input, scopeNote}), /scopeNote 必须是字符串/)
    assert.equal(core.store.get('assurance.request.scope'), null)
  }

  const secret = 'fixture multiword credential'
  const note = firstScope + '\nPASSWORD="' + secret + '"\n' + '限'.repeat(2200)
  const {reviewId, request, plan} = await quality(core, task.id, 'scope', '  ' + note + '  ')
  await finished(core, reviewId)
  const saved = plan.scopeNote
  assert.equal(saved.length, 2000)
  assert.ok(saved.startsWith(firstScope + '\nPASSWORD=[已隐藏]'))
  assert.equal(core.store.get('assurance.plan.' + task.id).scopeNote, saved)
  const receipt = core.store.get('assurance.request.scope')
  assert.deepEqual(receipt, {id: task.id, mode: 'quality', scopeNote: saved, intentFingerprint: receipt.intentFingerprint})
  assert.match(receipt.intentFingerprint, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(receipt).includes(secret))
  assert.equal(events(core, task.id, 'assurance.requested')[0].data.scopeNote, saved)
  assert.equal(core.store.task(task.id).acceptance, originalAcceptance)
  assertFirstRound(firstPrompt)
  assert.ok(firstPrompt.includes('总控范围修订补充\n' + saved))
  assert.ok(firstPrompt.includes(originalAcceptance))
  assert.ok(!firstPrompt.includes(secret))
  assert.equal((await core.request('assurance.request', {...request, scopeNote: note})).latest.review.childTaskId, reviewId)
  for (const changed of ['另一范围', note + '超出展示长度的范围变化', note.replace(secret, 'different fixture credential')]) {
    await assert.rejects(core.request('assurance.request', {...request, scopeNote: changed}), /scopeNote 不一致/)
  }
  for (const scopeNote of ['另一范围', '']) {
    await assert.rejects(core.request('assurance.request', {
      ...request, requestId: 'scope-change', scopeNote, expectedRevision: core.store.task(task.id).revision
    }), /已有审查子单.*scopeNote/)
  }
  assert.equal(core.store.get('assurance.request.scope-change'), null)
  assert.deepEqual(core.store.get('assurance.plan.' + task.id), plan)
  assert.equal(events(core, task.id, 'assurance.requested').length, 1)
})

test('F13 旧客户端省略 scopeNote 升级同版本集成授权时沿用审查范围', async t => {
  const {core} = await fixture(t, async ctx => ctx.profile.role?.id === 'review'
    ? verdict(ctx, 'changes', blocker, 'legacy-scope-review') : deliver(ctx))
  await core.request('module.save', {id: 'git', enabled: true, profileId: 'codex'})
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId, plan} = await quality(core, task.id, 'legacy-scope-quality', firstScope)
  await finished(core, reviewId)

  // Keep delivery in review first, then allow this explicit integration request.
  await core.request('policy.save', {manualAcceptance: false})
  const upgrade = {id: task.id, mode: 'integrate', requestId: 'legacy-scope-integrate',
    expectedRevision: core.store.task(task.id).revision}
  const state = await core.request('assurance.request', upgrade)
  assert.equal(state.plan.revision, plan.revision)
  assert.equal(state.plan.integrate, true)
  assert.ok(state.plan.steps.git)
  assert.equal(state.latest.review.childTaskId, reviewId)
  assert.equal(state.plan.scopeNote, firstScope)
  assert.equal(core.store.get('assurance.request.legacy-scope-integrate').scopeNote, firstScope)
  assert.equal(events(core, task.id, 'assurance.requested').at(-1)?.data.scopeNote, firstScope)
  assert.equal((await core.request('assurance.request', upgrade)).latest.review.childTaskId, reviewId)
  for (const scopeNote of ['另一范围', '']) {
    await assert.rejects(core.request('assurance.request', {...upgrade, scopeNote}), /scopeNote 不一致/)
  }
})

for (const legacy of [false, true]) {
  test('F13 同版本 quality 升级 integrate 时保留多行脱敏范围 · ' + (legacy ? '旧计划' : '有存储副本'), async t => {
    const {core} = await fixture(t, async ctx => ctx.profile.role?.id === 'review'
      ? verdict(ctx, 'changes', blocker, 'upgrade-scope-review') : deliver(ctx))
    await core.request('module.save', {id: 'git', enabled: true, profileId: 'codex'})
    const task = await dispatch(core)
    await finished(core, task.id)
    const credential = 'fixture upgrade ' + 'value'
    const label = 'PASS' + 'WORD='
    const note = [firstScope, label + '"' + credential + '"', '继续复核下一行'].join('\n')
    const {reviewId, plan} = await quality(core, task.id, 'upgrade-scope-quality', note)
    await finished(core, reviewId)
    const scopeKey = 'assurance.planScopeStored.' + task.id
    const expected = [firstScope, label + '[已隐藏]', '继续复核下一行'].join('\n')
    assert.equal(plan.scopeNote, expected)
    const saved = core.store.get(scopeKey)
    assert.ok(saved)
    if (legacy) core.store.set(scopeKey, null)

    await core.request('policy.save', {manualAcceptance: false})
    const state = await core.request('assurance.request', {id: task.id, mode: 'integrate', requestId: 'upgrade-scope-integrate',
      expectedRevision: core.store.task(task.id).revision})
    assert.equal(state.plan.integrate, true)
    assert.ok(state.plan.steps.git)
    assert.equal(state.plan.revision, plan.revision)
    assert.equal(state.latest.review.childTaskId, reviewId)
    assert.equal(state.plan.scopeNote, expected)
    assert.equal(core.store.get('assurance.plan.' + task.id).scopeNote, expected)
    assert.equal(core.store.get('assurance.request.upgrade-scope-integrate').scopeNote, expected)
    const upgradeEventScope = legacy ? firstScope + '\n' + label + '[已隐藏]' : expected
    assert.deepEqual(events(core, task.id, 'assurance.requested').map(event => event.data.scopeNote), [expected, upgradeEventScope])
    assert.deepEqual(core.store.get(scopeKey), legacy ? null : saved)
  })
}

test('F13 scopeNote 长度按展示字符计算且保留完整脱敏标记和代理对', () => {
  const label = 'PASS' + 'WORD='
  const credential = label + ('fixture' + '-value')
  const prefix = '范围'.repeat(990) + '\n' + label
  const exact = normalizeScopeNoteForStorage('范围'.repeat(990) + '\n' + credential + ' ' + '😀' + ' '.repeat(5) + '尾')
  assert.deepEqual(exact, {stored: prefix + '[[已隐藏]] 😀', display: prefix + '[已隐藏] 😀'})
  assert.equal(clipStoredToDisplayLimit('前 [[已隐藏]] 后', 6), '前')
  assert.equal(clipStoredToDisplayLimit('前 😀 后', 3), '前')
})

test('F13 未信任的单括号标记在范围、审查和事件落盘时裁掉凭据尾段', async t => {
  const label = 'PASS' + 'WORD='
  const expected = firstScope + '\n' + label + '[已隐藏]'
  const tail = 'leaked_tail'
  const legacy = expected + ' ' + tail + '\n后续内容也不可采信'
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    assert.ok(ctx.prompt.includes(expected))
    assert.ok(!ctx.prompt.includes(tail))
    return verdict(ctx, 'changes', legacy, 'legacy-marker-review')
  })
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId, plan} = await quality(core, task.id, 'legacy-marker-scope', legacy)
  const run = await finished(core, reviewId)
  const requested = events(core, task.id, 'assurance.requested').at(-1)
  const reviewed = events(core, task.id, 'role.review.finished').at(-1)
  assert.ok(requested && reviewed)
  const {latest} = await core.request('assurance.state', {id: task.id})
  assert.equal(plan.scopeNote, expected)
  assert.equal(requested.data.scopeNote, expected)
  assert.deepEqual(JSON.parse(run.result.slice('AO_VERDICT '.length)).evidence, [expected])
  assert.deepEqual(latest.review.evidence, [expected])
  assert.deepEqual(reviewed.data.evidence, [expected])
  const persistedEvents = core.store.db.prepare('SELECT data FROM events WHERE seq IN (?, ?)').all(requested.seq, reviewed.seq)
  const persistedReview = core.store.db.prepare('SELECT evidence,result FROM role_reviews WHERE childRunId=?').get(run.id)
  const scopeSide = core.store.get('assurance.planScopeStored.' + task.id)
  const reviewSide = core.store.get('workflow.reviewResultStored.' + run.id)
  assert.ok(persistedReview && scopeSide && reviewSide)
  const persisted = [persistedEvents, persistedReview, scopeSide, reviewSide, core.store.get('assurance.request.legacy-marker-scope')]
  assert.ok(!JSON.stringify(persisted).includes(tail))
})

test('F13 Basic 授权载荷与 URL 凭据在计划、回执、事件、提示和角色证据中脱敏', async t => {
  const basicPayload = Buffer.from('fixture-basic:synthetic-only').toString('base64')
  const standalonePayload = 'Zml4dHVyZS1mb3ItdGVzdHM='
  const urlUser = 'fixture-user'
  const urlPassword = 'fixture%40password'
  const credentials = [
    'Authorization: Basic ' + basicPayload,
    'bAsIc\t' + standalonePayload,
    'https://' + urlUser + ':' + urlPassword + '@example.test/path'
  ].join('\n')
  let prompt = ''
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    prompt = ctx.prompt
    return verdict(ctx, 'changes', credentials, 'redaction-review')
  })
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId} = await quality(core, task.id, 'credential-scope', firstScope + '\n' + credentials)
  const reviewRun = await finished(core, reviewId)
  const [requested] = events(core, task.id, 'assurance.requested')
  const [reviewed] = events(core, task.id, 'role.review.finished')
  const {latest} = await core.request('assurance.state', {id: task.id})
  const redacted = 'Authorization: Basic [已隐藏]\nbAsIc\t[已隐藏]\nhttps://[已隐藏]@example.test/path'
  const outputs = {
    plan: core.store.get('assurance.plan.' + task.id),
    receipt: core.store.get('assurance.request.credential-scope'),
    event: requested,
    prompt,
    result: reviewRun.result,
    evidence: latest.review,
    reviewEvent: reviewed
  }
  assert.equal(outputs.plan.scopeNote, firstScope + '\n' + redacted)
  assert.equal(outputs.receipt.scopeNote, outputs.plan.scopeNote)
  assert.equal(requested.data.scopeNote, outputs.plan.scopeNote)
  assert.ok(prompt.includes(outputs.plan.scopeNote))
  const [verdictLine] = outputs.result.split(/\r?\n/)
  assert.ok(verdictLine.startsWith('AO_VERDICT '))
  assert.deepEqual(JSON.parse(verdictLine.slice('AO_VERDICT '.length)), {
    decision: 'changes', revision: latest.review.revision, evidence: [redacted]
  })
  assert.equal(latest.review.decision, 'changes')
  assert.deepEqual(latest.review.evidence, [redacted])
  assert.deepEqual(reviewed.data.evidence, [redacted])
  for (const [label, output] of Object.entries(outputs)) {
    for (const credential of [basicPayload, standalonePayload, urlUser, urlPassword]) {
      assert.ok(!JSON.stringify(output).includes(credential), label + ' 含有凭据载荷')
    }
  }

  // 旧版计划可能已经保存了新版脱敏规则覆盖的凭据。
  core.store.set('assurance.plan.' + task.id, {...outputs.plan, scopeNote: firstScope + '\n' + credentials})
  const inherited = await quality(core, task.id, 'legacy-credential-scope')
  assert.equal(inherited.reviewId, reviewId)
  assert.equal(inherited.plan.scopeNote, outputs.plan.scopeNote)
  assert.equal(core.store.get('assurance.request.legacy-credential-scope').scopeNote, outputs.plan.scopeNote)
  assert.equal(events(core, task.id, 'assurance.requested').at(-1)?.data.scopeNote, outputs.plan.scopeNote)
})

test('F13 Git 角色保留脱敏后的返工说明，历史角色事件仍裁断单括号尾段', async t => {
  const label = 'PASS' + 'WORD='
  const credential = 'fixture' + '-git-credential'
  const tail = '重新核对集成顺序'
  const marker = label + '[已隐藏]'
  const expected = marker + '\n' + tail
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id === 'review') return verdict(ctx, 'pass', '质量核对通过', 'git-evidence-quality')
    if (ctx.profile.role?.id === 'git') return verdict(ctx, 'changes', label + credential + '\n' + tail, 'git-evidence')
    return deliver(ctx)
  })
  await core.request('module.save', {id: 'git', enabled: true, profileId: 'codex'})
  const parent = await dispatch(core)
  await finished(core, parent.id)
  await core.request('policy.save', {manualAcceptance: false})
  const {reviewId, plan} = await quality(core, parent.id, 'git-evidence', undefined, 'integrate')
  await finished(core, reviewId)
  const child = await until(() => core.store.tasks().find(task => task.parentId === parent.id && task.kind === 'git'), 'Git 角色')
  const run = await finished(core, child.id)
  const result = JSON.parse(run.result.slice('AO_VERDICT '.length))
  assert.deepEqual(result, {decision: 'changes', revision: plan.revision, evidence: [expected]})
  const row = core.store.db.prepare('SELECT evidence FROM role_reviews WHERE childRunId=?').get(run.id)
  assert.deepEqual(JSON.parse(String(row?.evidence)), [expected])
  const event = events(core, parent.id, 'role.review.finished').find(item => item.data.childRunId === run.id)
  assert.deepEqual(event?.data.evidence, [expected])
  const saved = core.store.get('workflow.reviewResultStored.' + run.id)
  assert.deepEqual(JSON.parse(saved.stored.slice('AO_VERDICT '.length)).evidence, [label + '[[已隐藏]]\n' + tail])

  // Simulate completed legacy Runs that have not yet had their verdict collected.
  const insertLegacyRun = core.store.db.prepare(`INSERT INTO runs
    (id,taskId,attemptId,status,profile,sessionId,result,startedAt,updatedAt)
    SELECT ?,taskId,attemptId,status,profile,sessionId,?,startedAt,updatedAt FROM runs WHERE id=?`)
  for (const [decision, revision, eventType] of [
    ['changes', plan.revision, 'role.review.finished'], ['blocked', 'older-revision', 'role.review.blocked']
  ]) {
    const childRunId = run.id + '-legacy-' + decision
    const text = 'AO_VERDICT ' + JSON.stringify({...result, revision})
    assert.equal(insertLegacyRun.run(childRunId, text, run.id).changes, 1)
    assert.equal(core.store.get('workflow.reviewResultStored.' + childRunId), null)
    const received = finishRoleReview(core.store, {childTaskId: child.id, childRunId, text})
    assert.equal(received.decision, decision)
    assert.deepEqual(received.evidence, [expected])
    const historical = events(core, parent.id, eventType).find(item => item.data.childRunId === childRunId)
    assert.deepEqual(historical?.data.evidence, [marker])
    assert.ok(historical)
    const persisted = core.store.db.prepare('SELECT data FROM events WHERE seq=?').get(historical.seq)
    assert.deepEqual(JSON.parse(String(persisted?.data)).evidence, [label + '[[已隐藏]]'])
  }
})

test('B4a 审查落盘前脱敏 JSON 转义 URL 与反引号 Basic 载荷', async t => {
  const urlPassword = 'synthetic-secret'
  const basicPayload = 'dXNlcjpwYXNz'
  const escapedSlashUrl = '"https:\\/\\/alice:' + urlPassword + '@example.test\\/repo"'
  const unicodeSlashUrl = '"https:\\u002f\\u002fbob:' + urlPassword + '@example.test\\u002fother"'
  const backtickBasic = '"Basic `' + basicPayload + '`"'
  const codeBasic = '"`Basic ' + basicPayload + '`"'
  const suggestion = '复核 ' + 'Basic `' + basicPayload + '`\n保留后续建议'
  const body = '正文：Basic `' + basicPayload + '`，以及 `Basic ' + basicPayload + '`'
  let prompt = ''
  let revision = ''
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    prompt = ctx.prompt
    const template = ctx.prompt.split(/\r?\n/).findLast(line => line.startsWith('AO_VERDICT '))
    assert.ok(template)
    revision = JSON.parse(template.slice('AO_VERDICT '.length)).revision
    ctx.emit({type: 'session', message: '原生会话确认', sessionId: 'escaped-credential-review'})
    ctx.emit({type: 'activity', message: '原生回合确认', sessionId: 'escaped-credential-review',
      data: {nativeTurnId: 'turn-' + ++turnSequence}})
    const verdictLine = 'AO_VERDICT {"decision":"changes","revision":' + JSON.stringify(revision) +
      ',"evidence":[' + [escapedSlashUrl, unicodeSlashUrl, backtickBasic, codeBasic].join(',') +
      '],"suggestions":' + JSON.stringify([suggestion]) + '}'
    return {text: body + '\n' + verdictLine, sessionId: 'escaped-credential-review'}
  })
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId} = await quality(core, task.id, 'escaped-credential-review')
  const reviewRun = await finished(core, reviewId)
  const {latest} = await core.request('assurance.state', {id: task.id})
  assert.ok(prompt.includes('AO_VERDICT '))
  assert.equal(latest.review.decision, 'changes')
  assert.equal(latest.review.revision, revision)
  assert.equal(reviewRun.result.split(/\r?\n/)[0], '正文：Basic `[已隐藏]`，以及 `Basic [已隐藏]`')
  const verdictLine = reviewRun.result.split(/\r?\n/).at(-1) ?? ''
  const registered = JSON.parse(verdictLine.slice('AO_VERDICT '.length))
  const sanitizedEvidence = ['https://[已隐藏]@example.test/repo', 'https://[已隐藏]@example.test/other',
    'Basic `[已隐藏]`', '`Basic [已隐藏]`']
  assert.equal(registered.decision, 'changes')
  assert.equal(registered.revision, revision)
  assert.deepEqual(registered.evidence, sanitizedEvidence)
  assert.deepEqual(latest.review.evidence, sanitizedEvidence)
  const [event] = events(core, task.id, 'role.review.finished')
  assert.deepEqual(event.data.evidence, sanitizedEvidence)
  assert.deepEqual(event.data.suggestions, ['复核 Basic `[已隐藏]`\n保留后续建议'])
  const outputs = {'runs.result': reviewRun.result, 'role_reviews.evidence': JSON.stringify(latest.review.evidence)}
  for (const [label, output] of Object.entries(outputs)) {
    for (const credential of [urlPassword, basicPayload, 'alice', 'bob']) {
      assert.ok(!output.includes(credential), label + ' 含有凭据 ' + credential)
    }
  }
})

test('F13 自动送审子单已创建时拒绝同版本追加 scopeNote', async t => {
  const calls: RunContext[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    calls.push(ctx)
    await held
    return verdict(ctx, 'pass', '按原范围复核交付', 'auto-scope-review')
  })
  await core.request('policy.save', {autoQualityReview: true})
  const task = await dispatch(core)
  let reviewId: string
  const key = 'assurance.plan.' + task.id
  const assertRejected = async () => {
    const expectedRevision = core.store.task(task.id).revision
    const plan = core.store.get(key)
    const count = events(core, task.id, 'assurance.requested').length
    const workflow = core.store.task(task.id).workflow
    await assert.rejects(core.request('assurance.request', {
      id: task.id, mode: 'quality', requestId: 'auto-scope-update', expectedRevision, scopeNote: firstScope
    }), /已有审查子单.*scopeNote/)
    assert.deepEqual(core.store.get(key), plan)
    assert.equal(core.store.get('assurance.request.auto-scope-update'), null)
    assert.equal(events(core, task.id, 'assurance.requested').length, count)
    assert.equal(core.store.task(task.id).workflow, workflow)
  }
  try {
    await finished(core, task.id)
    const [auto] = events(core, task.id, 'quality.auto.requested')
    assert.ok(auto)
    reviewId = auto.data.childTaskId
    await until(() => calls[0], '自动审查已开始')
    assert.equal(core.store.task(reviewId).status, 'running')
    assert.equal(core.store.get(key).scopeNote, undefined)
    await assertRejected()
  } finally {
    release()
  }
  await finished(core, reviewId)
  await assertRejected()
  const sameScope = await quality(core, task.id, 'auto-scope-unchanged')
  assert.equal(sameScope.reviewId, reviewId)
  assert.equal(calls.length, 1)
  assert.ok(!calls[0].prompt.includes(firstScope))
  assert.equal(core.store.task(task.id).acceptance, originalAcceptance)
})

test('F13 空白 scopeNote 可重放未带该字段的旧回执', async t => {
  const {core} = await fixture(t, async ctx => ctx.profile.role?.id === 'review'
    ? verdict(ctx, 'pass', '复核交付', 'blank-review') : deliver(ctx))
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId, request} = await quality(core, task.id, 'blank', ' \n\t ')
  await finished(core, reviewId)
  assert.equal(core.store.get('assurance.plan.' + task.id).scopeNote, undefined)
  assert.equal(core.store.get('assurance.request.blank').scopeNote, undefined)
  core.store.set('assurance.request.blank', {id: task.id, mode: 'quality'})
  await assert.rejects(core.request('assurance.request', {...request, scopeNote: firstScope}), /scopeNote 不一致/)
  assert.equal((await core.request('assurance.request', {...request, scopeNote: undefined})).latest.review.childTaskId, reviewId)
})

for (const scenario of ['reuse', 'resume-fails', 'started', 'lost-start-response', 'cancelled']) {
  test('F11/F12 新只读快照及续聊回退边界 · ' + scenario, async t => {
    const calls: RunContext[] = []
    const {core, root, baseline} = await fixture(t, async ctx => {
      if (ctx.profile.role?.id !== 'review') {
        if (ctx.prompt.includes('修复来源工单')) {
          writeFileSync(path.join(ctx.cwd, 'feature.txt'), '修复后交付\n')
          return {text: '已完成真实返工', sessionId: 'fixture-repair'}
        }
        return deliver(ctx)
      }
      calls.push(ctx)
      if (calls.length === 1) return verdict(ctx, 'changes', blocker, 'first-review-session')
      if (calls.length === 2 && scenario !== 'reuse') {
        if (scenario === 'started') {
          ctx.emit({type: 'activity', message: 'turn/start 已返回', data: {nativeTurnId: 'started-turn'}})
        } else if (scenario === 'lost-start-response') {
          ctx.emit({type: 'session', message: 'thread/resume 已完成', sessionId: ctx.sessionId})
        } else if (scenario === 'cancelled') {
          await delay(30_000, undefined, {signal: ctx.signal})
        }
        throw new Error(scenario === 'resume-fails' ? 'thread/resume: thread not found' : '原生连接中断')
      }
      return verdict(ctx, 'pass', '边界问题复核通过', ctx.sessionId ?? 'fresh-review-session')
    }, scenario === 'reuse' ? 'opencodex' : 'codex')
    await core.request('policy.save', {deliveryMode: 'strict'})
    const parent = await dispatch(core)
    const parentRun = await finished(core, parent.id)
    const first = await quality(core, parent.id, 'first')
    const firstRun = await finished(core, first.reviewId)
    assertFirstRound(calls[0].prompt)
    assert.equal(calls[0].sessionId, undefined)
    assert.equal(core.store.task(first.reviewId).status, 'changes_requested')

    if (scenario === 'reuse') {
      const [repair] = core.store.get('assurance.repairs.' + parent.id)
      await core.request('task.dispatch', {id: repair.id})
      await finished(core, repair.id)
      const {revision} = await core.request('task.review', {id: repair.id})
      await core.request('task.accept', {id: repair.id, revision, summary: '确认修复并合回来源工作树'})
    } else {
      writeFileSync(path.join(parentRun.cwd, 'feature.txt'), '修复后交付\n')
    }
    const second = await quality(core, parent.id, 'second', repairedScope)
    if (scenario === 'cancelled') {
      await until(() => calls.length === 2 ? true : undefined, '复审连接已开始')
      await core.request('task.cancel', {id: second.reviewId})
    }
    const expectedStatus = ['started', 'lost-start-response'].includes(scenario) ? 'failed'
      : scenario === 'cancelled' ? 'cancelled' : 'succeeded'
    const secondRun = await finished(core, second.reviewId, expectedStatus)
    const snapshot = core.store.get('workflow.base.' + second.reviewId).start
    assert.notEqual(firstRun.cwd, secondRun.cwd)
    assert.notEqual(firstRun.base, snapshot)
    assert.equal(secondRun.base, snapshot)
    assert.equal(git(secondRun.cwd, ['rev-parse', 'HEAD']), snapshot)
    assert.equal(git(firstRun.cwd, ['rev-parse', 'HEAD']), firstRun.base)
    assert.equal(readFileSync(path.join(firstRun.cwd, 'feature.txt'), 'utf8'), '第一版交付\n')
    assert.equal(readFileSync(path.join(secondRun.cwd, 'feature.txt'), 'utf8'), '修复后交付\n')
    assert.equal(git(root, ['rev-parse', 'HEAD']), baseline)
    assert.equal(secondRun.isolation, 'worktree')
    assert.equal(secondRun.profile.permissionMode, 'read-only')
    assert.deepEqual(secondRun.deliveryPolicy, firstRun.deliveryPolicy)
    assert.equal(calls[1].sessionId, firstRun.sessionId)
    assertSecondRound(calls[1].prompt, firstRun.base, snapshot, second.plan.revision)
    assert.ok(!calls[1].prompt.includes(originalPrompt))
    assert.ok(!calls[1].prompt.includes(originalAcceptance))

    const fallback = events(core, second.reviewId, 'quality.review.session_fallback')
    if (scenario === 'resume-fails') {
      assert.equal(fallback.length, 1)
      assert.match(fallback[0].data.reason, /thread\/resume/)
      assert.equal(core.store.get('workflow.reviewSession.' + second.reviewId), null)
      assert.equal(calls.length, 3)
      assert.equal(calls[2].sessionId, undefined)
      assert.equal(calls[2].cwd, calls[1].cwd)
      assert.equal(calls[2].profile.permissionMode, 'read-only')
      assertSecondRound(calls[2].prompt, firstRun.base, snapshot, second.plan.revision)
      assert.ok(calls[2].prompt.includes(originalPrompt))
      assert.ok(calls[2].prompt.includes(originalAcceptance))
      assert.equal(secondRun.sessionId, 'fresh-review-session')
    } else {
      assert.equal(fallback.length, 0)
      assert.equal(calls.length, 2)
      if (scenario === 'reuse') assert.equal(secondRun.sessionId, firstRun.sessionId)
    }
    if (expectedStatus === 'succeeded') {
      const state = await core.request('assurance.state', {id: parent.id})
      assert.equal(state.latest.review.decision, 'pass')
      assert.equal(state.latest.review.childRunId, secondRun.id)
      assert.equal(state.latest.review.revision, second.plan.revision)
      assert.equal(core.store.task(second.reviewId).status, 'done')
    }
  })
}

test('F12 同适配器的其他配置与其他父单的已完成会话均不得复用', async t => {
  const calls: RunContext[] = []
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    calls.push(ctx)
    return verdict(ctx, 'changes', blocker, 'isolation-review-' + calls.length)
  })
  await core.request('profile.save', {id: 'second-codex', name: '第二配置', adapter: 'codex'})
  const a = await dispatch(core, '来源 A')
  await finished(core, a.id)
  await finished(core, (await quality(core, a.id, 'a-first')).reviewId)
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'second-codex'})
  const b = await dispatch(core, '来源 B')
  const bRun = await finished(core, b.id)
  await finished(core, (await quality(core, b.id, 'b-first')).reviewId)
  writeFileSync(path.join(bRun.cwd, 'feature.txt'), 'B 的返工\n')
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'codex'})
  const second = await quality(core, b.id, 'b-second')
  await finished(core, second.reviewId)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(ctx => ctx.profile.id), ['codex', 'second-codex', 'codex'])
  assert.equal(calls[2].sessionId, undefined)
  assert.match(calls[2].prompt, /复审轮次：第 2 轮/)
  assert.ok(calls[2].prompt.includes(originalPrompt))
  assert.equal(core.store.get('workflow.reviewSession.' + second.reviewId), null)
})

test('F12 同父单同配置的 Git 会话不得复用于质量审查，不支持续聊的配置始终用新会话', async t => {
  const qualityCalls: RunContext[] = [], gitCalls: RunContext[] = []
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id === 'git') {
      gitCalls.push(ctx)
      return verdict(ctx, 'blocked', 'Git 集成测试阻塞，不推进父单', 'git-only-session')
    }
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    qualityCalls.push(ctx)
    return verdict(ctx, 'pass', '质量核对通过', 'quality-only-session-' + qualityCalls.length)
  }, 'dsh')
  await core.request('module.save', {id: 'git', enabled: true, profileId: 'codex'})
  const parent = await dispatch(core)
  const parentRun = await finished(core, parent.id)
  // Keep bare delivery manual; enable the gate for the explicit Git-role leg only.
  await core.request('policy.save', {manualAcceptance: false})
  const first = await quality(core, parent.id, 'roles-first', undefined, 'integrate')
  await finished(core, first.reviewId)
  const gitChild = await until(() => core.store.tasks().find(task => task.parentId === parent.id && task.kind === 'git'), 'Git 角色')
  await finished(core, gitChild.id)
  assert.equal(gitCalls.length, 1)
  assert.equal(core.store.task(parent.id).status, 'review')
  await core.request('policy.save', {manualAcceptance: true})

  writeFileSync(path.join(parentRun.cwd, 'feature.txt'), '续聊不可用的配置\n')
  await finished(core, (await quality(core, parent.id, 'dsh-second')).reviewId)
  assert.equal(qualityCalls[1].profile.adapter, 'dsh')
  assert.equal(qualityCalls[1].sessionId, undefined)

  writeFileSync(path.join(parentRun.cwd, 'feature.txt'), '禁止复用 Git 会话\n')
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'codex'})
  const third = await quality(core, parent.id, 'roles-third')
  await finished(core, third.reviewId)
  assert.equal(qualityCalls[2].profile.id, gitCalls[0].profile.id)
  assert.equal(qualityCalls[2].sessionId, undefined)
  assert.match(qualityCalls[2].prompt, /复审轮次：第 3 轮/)
  assert.ok(!qualityCalls[2].prompt.includes('Git 集成测试阻塞'))
  assert.equal(core.store.get('workflow.reviewSession.' + third.reviewId), null)
})

for (const occupiedAt of ['create', 'start']) {
  test('F12 不抢占在途会话 · ' + occupiedAt, async t => {
    const reviews: RunContext[] = []
    let hold: RunContext | undefined, releaseHold!: () => void
    const held = new Promise<void>(resolve => { releaseHold = resolve })
    const {core} = await fixture(t, async ctx => {
      if (ctx.profile.role?.id === 'review') {
        reviews.push(ctx)
        return verdict(ctx, reviews.length === 1 ? 'changes' : 'pass', blocker,
          reviews.length === 1 ? 'leased-review' : 'another-review')
      }
      if (ctx.prompt.includes('占用原生会话的运行')) {
        hold = ctx
        await Promise.race([held, delay(120_000, undefined, {signal: ctx.signal, ref: false})])
        return {text: '完成占用验证', sessionId: 'leased-review'}
      }
      return deliver(ctx)
    })
    const parent = await dispatch(core)
    const parentRun = await finished(core, parent.id)
    await finished(core, (await quality(core, parent.id, 'lease-first')).reviewId)
    writeFileSync(path.join(parentRun.cwd, 'feature.txt'), '返工后验证会话占用\n')
    if (occupiedAt === 'start') core.store.set('concurrency', 1)
    const other = await dispatch(core, '会话占用测试', '占用原生会话的运行')
    const active = await until(() => hold, '占用会话的运行')
    const occupy = () => active.emit({type: 'session', message: '已占用原生会话', sessionId: 'leased-review'})
    if (occupiedAt === 'create') occupy()
    try {
      const second = await quality(core, parent.id, 'lease-second')
      const reserved = core.store.get('workflow.reviewSession.' + second.reviewId)
      if (occupiedAt === 'start') {
        assert.equal(reserved.sessionId, 'leased-review')
        occupy()
        core.store.set('concurrency', 2)
        core.schedule()
      } else {
        assert.equal(reserved, null)
      }
      const secondRun = await finished(core, second.reviewId)
      assert.ok(core.live.has(core.store.latest(other.id).id))
      assert.equal(reviews[1].sessionId, undefined)
      assert.equal(secondRun.sessionId, 'another-review')
      assert.ok(reviews[1].prompt.includes(originalPrompt))
    } finally {
      releaseHold()
      await finished(core, other.id)
    }
  })
}

test('B4a 版本失配记录两侧版本及审查行，失配证据不进入后续阻塞清单', async t => {
  const label = 'PASS' + 'WORD='
  const credential = 'fixture' + '-mismatch'
  const stale = '上一版 ' + label + credential + ' 版本后缀'
  const staleEvidence = '上一版旧证据\n' + label + credential + '\n证据后缀'
  const safeRevision = '上一版 ' + label + '[已隐藏] 版本后缀'
  const safeEvidence = '上一版旧证据\n' + label + '[已隐藏]\n证据后缀'
  const calls: RunContext[] = []
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    calls.push(ctx)
    return calls.length === 1
      ? {text: 'AO_VERDICT ' + JSON.stringify({decision: 'pass', revision: stale, evidence: [staleEvidence]}),
        sessionId: 'stale-session'}
      : verdict(ctx, 'pass', '已核对当前交付快照', 'current-session')
  })
  const parent = await dispatch(core)
  const parentRun = await finished(core, parent.id)
  const {reviewId, plan} = await quality(core, parent.id, 'stale-version')
  const run = await finished(core, reviewId)
  const {latest} = await core.request('assurance.state', {id: parent.id})
  assert.equal(latest.review.decision, 'blocked')
  assert.equal(latest.review.lastError, '审查版本与登记版本不一致')
  assert.deepEqual(latest.review.evidence, [safeEvidence])
  const [event] = events(core, parent.id, 'role.review.blocked')
  assert.equal(event.data.childRunId, run.id)
  assert.deepEqual(event.data.evidence, [safeEvidence])
  assert.equal(event.message, latest.review.lastError)
  assert.equal(event.data.lastError, latest.review.lastError)
  assert.deepEqual(event.data.diagnostic, {
    parsedRevision: safeRevision, registeredRevision: plan.revision,
    roleReviewId: latest.review.id, roleReviewStatus: 'pending'
  })
  assert.equal(events(core, parent.id, 'role.review.finished').length, 0)

  writeFileSync(path.join(parentRun.cwd, 'feature.txt'), '新版复审快照\n')
  const second = await quality(core, parent.id, 'current-version')
  await finished(core, second.reviewId)
  assert.match(calls[1].prompt, /复审轮次：第 2 轮/)
  assert.ok(calls[1].prompt.includes('上轮阻塞清单\n' + latest.review.lastError))
  assert.ok(!calls[1].prompt.includes('上一版旧证据'))
  const state = await core.request('assurance.state', {id: parent.id})
  assert.equal(state.latest.review.decision, 'pass')
})

for (const scenario of ['old-turn', 'old-evidence', 'old-turn-changes', 'confirmed-blocker']) {
  test('F12 复审须绑定本轮回合，原阻塞仍存在时可登记返工 · ' + scenario, async t => {
    let reviews = 0
    const native = 'proof-session'
    const {core} = await fixture(t, async ctx => {
      if (ctx.profile.role?.id !== 'review') return deliver(ctx)
      if (++reviews === 1) return verdict(ctx, 'changes', blocker, native)
      assert.equal(ctx.sessionId, native)
      if (scenario === 'old-evidence') return verdict(ctx, 'pass', blocker, native)
      if (scenario === 'confirmed-blocker') return verdict(ctx, 'changes', blocker, native)
      const result = scenario === 'old-turn-changes' ? verdict(ctx, 'changes', blocker, native)
        : verdict(ctx, 'pass', '声称已完成新的核查', native)
      ctx.emit({type: 'activity', message: '返回的是上轮回合', sessionId: native,
        data: {nativeTurnId: oldTurn}})
      return result
    })
    const parent = await dispatch(core)
    const parentRun = await finished(core, parent.id)
    const r1 = await quality(core, parent.id, 'proof-first')
    const prior = await finished(core, r1.reviewId)
    const oldTurn = prior.nativeTurnId
    assert.ok(oldTurn)
    writeFileSync(path.join(parentRun.cwd, 'feature.txt'), '复审版本\n')
    const r2 = await quality(core, parent.id, 'proof-second')
    const second = await finished(core, r2.reviewId)
    const {latest, repairs} = await core.request('assurance.state', {id: parent.id})
    assert.equal(latest.review.revision, r2.plan.revision)
    assert.notEqual(r2.plan.revision, r1.plan.revision)
    assert.equal(second.sessionId, prior.sessionId)
    assert.notEqual(second.cwd, prior.cwd)
    assert.equal(second.base, core.store.get('workflow.base.' + r2.reviewId).start)
    if (scenario === 'confirmed-blocker') {
      assert.ok(second.nativeTurnId)
      assert.notEqual(second.nativeTurnId, oldTurn)
      assert.equal(latest.review.decision, 'changes')
      assert.deepEqual(latest.review.evidence, [blocker])
      assert.equal(core.store.task(r2.reviewId).status, 'changes_requested')
      assert.equal(repairs.length, 2)
      const [repair] = repairs
      assert.equal(repair.origin, r2.reviewId)
      assert.equal(repair.revision, r2.plan.revision)
      assert.equal(repair.runId, parentRun.id)
      assert.equal(repair.evidence, blocker)
      assert.equal(core.store.task(repair.id).status, 'queued')
      assert.equal(Boolean(core.store.task(repair.id).requested), false)
      assert.throws(() => core.store.latest(repair.id), /还没有执行记录/)
    } else {
      assert.equal(latest.review.decision, 'blocked')
      assert.match(latest.review.evidence[0], scenario === 'old-evidence' ? /仅复述上轮证据/ : /原生回合/)
      assert.equal(core.store.task(r2.reviewId).status, 'review')
      assert.equal(repairs.length, 1)
    }
    assert.equal(core.store.task(parent.id).status, 'review')
  })
}

test('B4a Tab 分隔的 AO_VERDICT 解码后脱敏转义 URL 凭据', async t => {
  const secret = ['tab', 'separated', 'secret'].join('-')
  const escaped = 'https:\\u002f\\u002falice:' + secret + '@example.test\\u002frepo'
  let revision = ''
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    const template = ctx.prompt.split(/\r?\n/).findLast(line => line.startsWith('AO_VERDICT '))
    assert.ok(template)
    revision = JSON.parse(template.slice('AO_VERDICT '.length)).revision
    ctx.emit({type: 'session', message: '原生会话确认', sessionId: 'tab-verdict-review'})
    ctx.emit({type: 'activity', message: '原生回合确认', sessionId: 'tab-verdict-review',
      data: {nativeTurnId: 'tab-verdict-turn'}})
    const verdictJson = '{"decision":"pass","revision":' + JSON.stringify(revision) +
      ',"evidence":["' + escaped + '"]}'
    return {text: '正文说明\nAO_VERDICT\t' + verdictJson, sessionId: 'tab-verdict-review'}
  })
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId} = await quality(core, task.id, 'tab-verdict')
  const reviewRun = await finished(core, reviewId)
  const {latest} = await core.request('assurance.state', {id: task.id})
  const expected = 'https://[已隐藏]@example.test/repo'
  assert.equal(latest.review.decision, 'pass')
  assert.equal(latest.review.revision, revision)
  const resultLine = reviewRun.result.split(/\r?\n/).at(-1) ?? ''
  assert.match(resultLine, /^AO_VERDICT /)
  const registered = JSON.parse(resultLine.slice('AO_VERDICT '.length))
  assert.equal(registered.decision, 'pass')
  assert.deepEqual(registered.evidence, [expected])
  assert.deepEqual(latest.review.evidence, [expected])
  for (const [label, output] of Object.entries({
    'runs.result': reviewRun.result,
    'role_reviews.evidence': JSON.stringify(latest.review.evidence)
  })) {
    for (const credential of [secret, 'alice']) {
      assert.ok(!output.includes(credential), label + ' 含有凭据 ' + credential)
    }
  }
})

test('B4a scopeNote 粘贴 JSON 转义 URL 在计划、回执、事件与提示中脱敏', async t => {
  const secret = ['pasted', 'json', 'secret'].join('-')
  const fragments = [
    'https:\\u002f\\u002falice:' + secret + '@example.test\\u002frepo',
    'https\\u003a\\u002f\\u002fbob:' + secret + '@example.test\\u002fother',
    'https://carol:' + secret + '\\u0040example.test\\u002frepo'
  ]
  const scopeNote = firstScope + '\n' + fragments.join('\n')
  let prompt = ''
  const {core} = await fixture(t, async ctx => {
    if (ctx.profile.role?.id !== 'review') return deliver(ctx)
    prompt = ctx.prompt
    return verdict(ctx, 'changes', blocker, 'json-scope-review')
  })
  const task = await dispatch(core)
  await finished(core, task.id)
  const {reviewId, plan} = await quality(core, task.id, 'json-scope', scopeNote)
  await finished(core, reviewId)
  const [requested] = events(core, task.id, 'assurance.requested')
  const receipt = core.store.get('assurance.request.json-scope')
  const saved = plan.scopeNote
  assert.ok(saved.startsWith(firstScope + '\n'))
  assert.ok(saved.includes('[已隐藏]@'))
  assert.equal(receipt.scopeNote, saved)
  assert.equal(requested.data.scopeNote, saved)
  assert.ok(prompt.includes('总控范围修订补充\n' + saved))
  for (const [label, output] of Object.entries({
    plan: saved, receipt, event: requested, prompt
  })) {
    for (const credential of [secret, 'alice', 'bob', 'carol']) {
      assert.ok(!JSON.stringify(output).includes(credential), label + ' 含有凭据 ' + credential)
    }
  }
})

async function submoduleFixture(t: TestContext, run: Adapter['run']) {
  const temporary = realpathSync(tmpdir())
  const root = mkdtempSync(path.join(temporary, 'ao-review-submodule-root-'))
  const child = mkdtempSync(path.join(temporary, 'ao-review-submodule-child-'))
  git(child, ['init', '-b', 'main'])
  git(child, ['config', 'user.name', 'AO Review Fixture'])
  git(child, ['config', 'user.email', 'fixture@localhost'])
  git(child, ['config', 'core.autocrlf', 'false'])
  writeFileSync(path.join(child, 'tracked.txt'), '子模块基线\n')
  git(child, ['add', '--', 'tracked.txt'])
  git(child, ['commit', '-m', 'child baseline'])

  await initializePublication(root, {allowExistingEmptyDir: true})
  git(root, ['config', 'user.name', 'AO Review Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['config', 'core.autocrlf', 'false'])
  const empty = git(root, ['mktree'])
  git(root, ['update-ref', 'refs/heads/main', git(root, ['commit-tree', empty, '-m', 'baseline'])])
  git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'vendor/child'])
  git(root, ['commit', '-m', 'add submodule'])

  const registry = new Registry()
  for (const id of ['codex', 'dsh', 'opencodex']) {
    registry.modules.set(id, {id, title: 'Review fixture', probe: async () => ({available: true}), run})
  }
  const core = new Core(root, registry)
  t.after(async () => {
    await stopCore(core)
    for (const directory of [root, child]) {
      const resolved = realpathSync(directory)
      assert.equal(path.dirname(resolved), temporary)
      rmSync(resolved, {recursive: true, force: true, maxRetries: 10, retryDelay: 60})
    }
  })
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'codex'})
  return {core, root}
}

for (const state of ['clean', 'tracked-dirty']) {
  test('F2 真实子模块只读执行 · ' + state, async t => {
    const reviewCalls: RunContext[] = []
    const {core, root} = await submoduleFixture(t, async ctx => {
      if (ctx.profile.role?.id === 'review') {
        reviewCalls.push(ctx)
        return verdict(ctx, 'pass', '已核对子模块差异', 'submodule-review-' + reviewCalls.length)
      }
      git(ctx.cwd, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'vendor/child'])
      if (state === 'tracked-dirty') {
        writeFileSync(path.join(ctx.cwd, 'vendor', 'child', 'tracked.txt'), '子模块内修改\n')
      }
      return {text: '完成子模块只读核验', sessionId: 'submodule-worker'}
    })
    await core.request('profile.save', {id: 'codex', permissionMode: 'read-only', isolation: 'worktree'})
    await core.request('policy.save', {autoQualityReview: true})
    const task = await dispatch(core)
    const run = await finished(core, task.id)
    assert.equal(run.isolation, 'worktree')
    assert.notEqual(run.cwd, root)
    if (state === 'clean') {
      assert.equal(git(run.cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']), '')
      const [skipped] = events(core, task.id, 'quality.auto.skipped')
      assert.ok(skipped)
      assert.equal(skipped.runId, run.id)
      assert.equal(core.store.get('assurance.plan.' + task.id), null)
      assert.equal(core.store.tasks().filter(item => item.parentId === task.id).length, 0)
      assert.equal(events(core, task.id, 'task.accepted').length, 0)
      return
    }
    assert.match(git(run.cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']), /vendor\/child/)
    assert.equal(events(core, task.id, 'quality.auto.skipped').length, 0)
    const [requested] = events(core, task.id, 'quality.auto.requested')
    assert.ok(requested)
    await finished(core, requested.data.childTaskId)
    const stateView = await core.request('assurance.state', {id: task.id})
    assert.equal(stateView.latest.review.decision, 'pass')
    assert.equal(stateView.plan.integrate, false)
    assert.equal(stateView.plan.steps.git, undefined)
    assert.equal(events(core, task.id, 'task.accepted').length, 0)
    assert.equal(core.store.task(task.id).status, 'review')
  })
}

test('events.wait 默认唤醒 watchdog.attention，且 Windows 审查提示注入串行约束并保持 AO_VERDICT 末行', async t => {
  const {core} = await fixture(t, async ctx => deliver(ctx))
  const after = core.store.events(0, undefined, 500).at(-1)?.seq ?? 0
  const seq = core.store.event('watchdog.attention', '看门狗告警测试', null, null, {reason: 'stalled'})
  const waited = await core.request('events.wait', {after, timeoutMs: 1000})
  assert.equal(waited.events.some((event: any) => event.seq === seq && event.type === 'watchdog.attention'), true)

  const baseInput = {
    roleId: 'review' as const, taskId: 'T-win', runId: 'R-win',
    revision: 'a'.repeat(40) + '/' + 'b'.repeat(40), targetHead: 'c'.repeat(40),
  }
  const winPrompt = roleReviewPrompt({...baseInput, platform: 'win32'})
  const linuxPrompt = roleReviewPrompt({...baseInput, platform: 'linux'})
  assert.ok(winPrompt.includes('Promise.allSettled'))
  assert.ok(!linuxPrompt.includes('Promise.allSettled'))
  assert.match(winPrompt.trimEnd().split('\n').at(-1) ?? '', /^AO_VERDICT \{/)
})

test('R2-P1-06 scopeNote preserves safe suffixes after escaped-space and multiline credentials',async t=>{
  const {core}=await fixture(t,async ctx=>ctx.profile.role?.id==='review'
    ? verdict(ctx,'changes',blocker,'passwd-scope-review') : deliver(ctx))
  const first='ROLE_ONE_CANARY', second='ROLE_TWO_CANARY'
  const labels=['pass'+'wd','pass'+'word']
  const inputs=labels.flatMap(key=>[
    key+'='+first+'\\ '+second+' keep',
    key+'="'+first+'\n'+second+'" keep',
  ])
  const displays=labels.flatMap(key=>Array(2).fill(key+'=[已隐藏] keep'))
  const expected=displays.join('\n')
  const stored=expected.replaceAll('[已隐藏]','[[已隐藏]]')
  for(const [index,input] of inputs.entries()) {
    assert.equal(sanitize(input),displays[index])
    assert.equal(sanitizeForStorage(input),displays[index].replace('[已隐藏]','[[已隐藏]]'))
  }
  const task=await dispatch(core)
  await finished(core,task.id)
  const {reviewId,plan}=await quality(core,task.id,'fresh-passwd-scope',inputs.join('\n'))
  await finished(core,reviewId)
  assert.equal(plan.scopeNote,expected)
  const side=core.store.get('assurance.planScopeStored.'+task.id)
  assert.equal(side.stored,stored)
  const requested=events(core,task.id,'assurance.requested').at(-1)
  assert.ok(requested)
  assert.equal(requested.data.scopeNote,expected)
  const row=core.store.db.prepare('SELECT data FROM events WHERE seq=?').get(requested.seq)
  assert.equal(JSON.parse(String(row?.data)).scopeNote,stored)
})
