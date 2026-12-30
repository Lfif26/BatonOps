import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { migrateTaskFields } from '../src/task-management.ts'
import {
  assertRoleReviews,
  finishRoleReview,
  registerRoleReview,
  roleReviewForChild,
  roleReviewPrompt,
  roleReviewState
} from '../src/assurance.ts'

const roots: string[] = []
const stores: Store[] = []
const head = 'a'.repeat(40)
const tree = 'b'.repeat(40)
const revision = head + '/' + tree
const base = 'c'.repeat(40)
const targetHead = 'd'.repeat(40)

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-assurance-'))
  roots.push(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Assurance Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'assurance fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  const store = new Store(root)
  stores.push(store)
  migrateTaskFields(store)
  return {root, store}
}

function task(store: Store, id: string, status: string, extra: Record<string, any> = {}) {
  const at = new Date().toISOString()
  store.db.prepare(`INSERT INTO tasks
    (id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId,parentId,workflow)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    extra.title ?? '来源工单',
    extra.prompt ?? '完成来源工作',
    extra.acceptance ?? '测试、风险和 Git 目标均可复核',
    extra.profileId ?? 'reviewer',
    JSON.stringify(extra.dependencies ?? []),
    status,
    0,
    at,
    extra.kind ?? 'worker',
    extra.sourceTaskId ?? null,
    extra.parentId ?? null,
    JSON.stringify(extra.workflow ?? [])
  )
  return store.task(id)
}

function run(store: Store, taskId: string, id: string, status = 'succeeded', extra: Record<string, any> = {}) {
  const at = new Date().toISOString()
  const attempt = 'A-' + id
  store.db.prepare('INSERT OR IGNORE INTO attempts VALUES(?,?,?,?)').run(attempt, taskId, null, at)
  store.db.prepare(`INSERT INTO runs
    (id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,commitHash,startedAt,updatedAt,resumedFrom)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    taskId,
    attempt,
    status,
    JSON.stringify({id: extra.profileId ?? 'reviewer', name: 'Fixture', adapter: 'dsh'}),
    extra.sessionId === undefined ? 'session-' + id : extra.sessionId,
    extra.cwd ?? store.root,
    'ao/' + taskId.toLowerCase(),
    extra.base ?? base,
    'main',
    extra.result ?? '',
    null,
    null,
    at,
    at,
    null
  )
  return store.run(id)
}

function verdict(decision: string, evidence: string[], version = revision) {
  return '检查过程可复核。\nAO_VERDICT ' + JSON.stringify({decision, revision: version, evidence})
}

function reviewFixture() {
  const {store} = project()
  const source = task(store, 'T-source', 'review')
  run(store, source.id, 'R-source', 'succeeded', {result: '来源交付'})
  const child = task(store, 'T-review', 'queued', {
    kind: 'review', sourceTaskId: source.id, parentId: source.id
  })
  const registered = registerRoleReview(store, {
    taskId: source.id,
    runId: 'R-source',
    childTaskId: child.id,
    roleId: 'review',
    profileId: 'reviewer',
    revision,
    base,
    targetHead
  })
  return {root: store.root, store, source, child, registered}
}

test.after(() => {
  for (const store of stores) { try { store.db.close() } catch {} }
  for (const root of roots) rmSync(root, {recursive: true, force: true})
})

test('新角色 Run 跨配置重试收口失败尝试，保留未绑定占位；回切配置时最新绑定排在最前', () => {
  const {store, source, child, registered} = reviewFixture()
  const old = run(store, child.id, 'R-other', 'failed', {profileId: 'other'})
  const first = registerRoleReview(store, {...registered, childRunId: old.id, profileId: 'other'})
  const guard = () => assertRoleReviews(store, {taskId: source.id, runId: 'R-source', revision, targetHead})
  assert.throws(guard, /尚未通过/)
  const parked = registerRoleReview(store, {...registered, profileId: 'parked'})
  const before = roleReviewState(store, source.id)
  assert.equal(before.history.find(r => r.id === first.id)?.status, 'pending')
  const next = run(store, child.id, 'R-new', 'starting')
  const binding = {...registered, childRunId: next.id}
  const bound = registerRoleReview(store, binding)
  assert.equal(bound.id, registered.id)
  const state = roleReviewState(store, source.id)
  assert.equal(state.latest.review.childRunId, next.id)
  assert.equal(state.latest.review.status, 'pending')
  assert.deepEqual(state.history.find(r => r.id === parked.id), parked)
  const replaced = state.history.find(r => r.id === first.id)!
  assert.equal(replaced.status, 'superseded')
  assert.equal(replaced.decision, null)
  assert.ok(replaced.finishedAt)
  assert.throws(guard, /尚未通过/)
  assert.deepEqual(registerRoleReview(store, binding), bound)
  assert.deepEqual(registerRoleReview(store, {...first}), replaced)
  assert.deepEqual(roleReviewState(store, source.id), state)

  const text = verdict('pass', ['迟到的执行结果'])
  store.db.prepare("UPDATE runs SET status='succeeded',result=? WHERE id=?").run(text, old.id)
  assert.throws(() => finishRoleReview(store, {childTaskId: child.id, childRunId: old.id, text}), /已变化/)
  assert.deepEqual(roleReviewState(store, source.id), state)
  assert.throws(guard, /尚未通过/)
})

test('旧库 pending 只收口同一作用域的非运行失败态或缺失 Run，不改写既有裁定和其他绑定', () => {
  const {store, child, source, registered} = reviewFixture()
  const attempts = ['failed', 'lost', 'cancelled', 'quota_blocked', 'missing', 'starting', 'running', 'succeeded',
    'other-revision', 'other-parent-run', 'other-role', 'other-child', 'pass', 'changes', 'blocked', 'decided']
  for (const id of attempts) {
    run(store, child.id, id, 'running')
    registerRoleReview(store, {...registered, childRunId: id})
  }
  // Model a database written before retry cleanup existed.
  store.db.exec(`UPDATE runs SET status='failed' WHERE taskId='T-review';
    UPDATE runs SET status=id WHERE id IN ('lost','cancelled','quota_blocked','starting','running','succeeded');
    DELETE FROM runs WHERE id='missing';
    UPDATE role_reviews SET revision='older/tree' WHERE childRunId='other-revision';
    UPDATE role_reviews SET runId='earlier' WHERE childRunId='other-parent-run';
    UPDATE role_reviews SET roleId='git' WHERE childRunId='other-role';
    UPDATE role_reviews SET childTaskId='another' WHERE childRunId='other-child';
    UPDATE role_reviews SET status=childRunId,decision=childRunId WHERE childRunId IN ('pass','changes','blocked');
    UPDATE role_reviews SET decision='blocked' WHERE childRunId='decided'`)
  const before = roleReviewState(store, source.id)
  run(store, child.id, 'fresh', 'starting')
  const bound = registerRoleReview(store, {...registered, childRunId: 'fresh'})
  const state = roleReviewState(store, source.id)
  assert.deepEqual(state.latest.review, bound)
  for (const row of before.history) {
    const after = state.history.find(r => r.id === row.id)!
    if (['failed', 'lost', 'cancelled', 'quota_blocked', 'missing'].includes(row.childRunId!)) {
      assert.equal(after.status, 'superseded', row.childRunId!)
      assert.equal(after.decision, null)
    } else assert.deepEqual(after, row)
  }
  assert.throws(() => assertRoleReviews(store, {taskId: source.id, runId: 'R-source', revision, targetHead}), /尚未通过/)
})

test('拒绝错误绑定与写入失败回滚均不提前终结旧行，重放不再次执行清理', () => {
  const {store, child, source, registered} = reviewFixture()
  run(store, child.id, 'R-failed', 'failed')
  registerRoleReview(store, {...registered, childRunId: 'R-failed'})
  const before = roleReviewState(store, source.id)
  assert.throws(() => registerRoleReview(store, {...registered, childRunId: 'R-source'}), /不属于/)
  run(store, child.id, 'R-new', 'starting')
  store.db.exec(`CREATE TEMP TRIGGER fail_binding BEFORE INSERT ON role_reviews
    BEGIN SELECT RAISE(ABORT,'fixture rollback'); END`)
  const retry = {...registered, childRunId: 'R-new'}
  assert.throws(() => registerRoleReview(store, retry), /fixture rollback/)
  assert.deepEqual(roleReviewState(store, source.id), before)
  store.db.exec('DROP TRIGGER fail_binding')
  registerRoleReview(store, retry)
  assert.equal(roleReviewState(store, source.id).history[1].status, 'superseded')
  store.db.exec("UPDATE role_reviews SET status='pending' WHERE childRunId='R-failed'")
  const legacy = roleReviewState(store, source.id)
  registerRoleReview(store, retry)
  assert.deepEqual(roleReviewState(store, source.id), legacy)
})

test('snapshot.taskDetail 旧库不建表，最新角色与全量口径一致且历史只取最近 50 条', async () => {
  const {root, store} = project()
  store.db.close()
  const core = new Core(root)
  const s = core.store
  stores.push(s)
  const source = task(s, 'T-source', 'review')
  run(s, source.id, 'R-source')
  const snapshot = async () => (await core.request('snapshot.taskDetail', {id: source.id})).roleReviews
  assert.deepEqual(await snapshot(), {latest: {}, history: []})
  assert.equal(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name='role_reviews'").get(), undefined)
  const common = {taskId: source.id, runId: 'R-source', profileId: 'reviewer', revision, base, targetHead}
  for (const roleId of ['git', 'review']) {
    const child = task(s, 'T-' + roleId, 'queued', {kind: roleId, sourceTaskId: source.id, parentId: source.id})
    const binding = {...common, childTaskId: child.id, roleId}
    registerRoleReview(s, binding)
    for (let i = 0; i < (roleId === 'git' ? 1 : 51); i++) {
      const id = roleId + '-' + i
      const text = verdict('pass', ['fixture'])
      run(s, child.id, id, roleId === 'git' ? 'succeeded' : 'failed', {result: text})
      registerRoleReview(s, {...binding, childRunId: id})
      if (roleId === 'git') finishRoleReview(s, {childTaskId: child.id, childRunId: id, text})
    }
  }
  const detail = await snapshot()
  const {latest} = roleReviewState(s, source.id)
  assert.equal(detail.history.length, 50)
  assert.equal(detail.history.at(-1).childRunId, 'review-1')
  assert.deepEqual(detail.latest.review, detail.history[0])
  for (const role of ['git', 'review']) {
    assert.equal(detail.latest[role].childRunId, latest[role].childRunId)
    assert.equal(detail.latest[role].status, latest[role].status)
    assert.deepEqual(detail.latest[role].evidence, latest[role].evidence)
    assert.equal('result' in detail.latest[role], false)
    assert.equal('sessionId' in detail.latest[role], false)
  }
  assert.equal(detail.latest.git.decision, 'pass')
  assert.equal(detail.latest.review.status, 'pending')
})

test('角色指令分别要求质量测试与风险、Git 目标与冲突，并以单行结论收尾', () => {
  const quality = roleReviewPrompt({
    roleId: 'review', taskId: 'T-1', runId: 'R-1', revision, base, targetHead,
    sourceCommit: 'f'.repeat(40), target: 'main',
    title: '质量检查', prompt: '按验收条件审查', acceptance: '测试通过'
  })
  assert.match(quality, /质量审查要求/)
  assert.match(quality, /测试/)
  assert.match(quality, /风险/)
  assert.match(quality, /仅在以下情况返回 changes.*违反本单明确验收条件.*真实正常使用路径.*可复现回归/)
  assert.match(quality, /权限越界.*凭据泄漏.*数据丢失.*状态机\/并发核心不变量.*写错分支或集成风险/)
  assert.match(quality, /人工构造的历史损坏\/畸形旧库.*已淘汰客户端自行省略现行必填字段.*非阻塞后续建议/)
  assert.match(quality, /纯风格偏好.*无关重构.*超出本单范围/)
  assert.match(quality, /可选 suggestions 非空字符串数组.*触发条件与影响/)
  assert.match(quality, /git diff --stat/)
  assert.match(quality, /refs\/heads\/main/)
  const qualityLast = quality.trimEnd().split('\n').at(-1) ?? ''
  assert.match(qualityLast, /^AO_VERDICT /)
  assert.deepEqual(JSON.parse(qualityLast.slice('AO_VERDICT '.length)), {
    decision: 'pass', revision, evidence: ['具体检查']
  })

  const integration = roleReviewPrompt({
    roleId: 'git', taskId: 'T-1', runId: 'R-1', revision, base, targetHead
  })
  assert.match(integration, /Git 集成要求/)
  assert.match(integration, /目标分支/)
  assert.match(integration, /冲突/)
  assert.doesNotMatch(integration, /历史损坏|非阻塞后续建议|suggestions/)
  assert.ok(integration.includes(targetHead))
  assert.match(integration.trimEnd().split('\n').at(-1) ?? '', /^AO_VERDICT /)
  assert.throws(() => roleReviewPrompt({roleId: 'docs'} as any), /不支持的角色审查/)
})

test('登记要求来源待验收且最新成功，幂等复用子工单本库执行记录', () => {
  const {store, source, child, registered} = reviewFixture()
  assert.equal(registered.roleId, 'review')
  assert.equal(registered.childRunId, null)
  assert.equal(registered.head, head)
  assert.equal(registered.tree, tree)
  const repeated = registerRoleReview(store, {
    taskId: source.id, runId: 'R-source', childTaskId: child.id, roleId: 'review',
    profileId: 'reviewer', revision, base, targetHead
  })
  assert.equal(repeated.id, registered.id)
  assert.equal(roleReviewState(store, source.id).history.length, 1)
  assert.equal(roleReviewForChild(store, child.id)?.taskId, source.id)
  assert.equal(roleReviewForChild(store, 'T-missing'), null)
  assert.equal(roleReviewForChild(store, ''), null)

  run(store, child.id, 'R-review', 'succeeded', {result: verdict('pass', ['运行测试'])})
  const bound = registerRoleReview(store, {
    taskId: source.id, runId: 'R-source', childTaskId: child.id, childRunId: 'R-review',
    roleId: 'review', profileId: 'reviewer', revision, base, targetHead
  })
  assert.equal(bound.id, registered.id)
  assert.equal(bound.childRunId, 'R-review')
  assert.equal(roleReviewForChild(store, child.id)?.childRunId, 'R-review')

  const queued = task(store, 'T-queued', 'queued')
  run(store, queued.id, 'R-queued')
  assert.throws(() => registerRoleReview(store, {
    taskId: queued.id, runId: 'R-queued', childTaskId: child.id, roleId: 'review',
    profileId: 'reviewer', revision, base, targetHead
  }), /待验收状态/)

  const failed = task(store, 'T-failed', 'review')
  run(store, failed.id, 'R-failed', 'failed')
  assert.throws(() => registerRoleReview(store, {
    taskId: failed.id, runId: 'R-failed', childTaskId: child.id, roleId: 'review',
    profileId: 'reviewer', revision, base, targetHead
  }), /最新一次成功执行/)
})

test('无效结论固化为该 run 的 blocked，重放幂等且新的真实 run 可以纠正', () => {
  const {store, source, child} = reviewFixture()
  const missing = '尚未返回标志'
  run(store, child.id, 'R-review-missing', 'succeeded', {result: missing})
  const blocked = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-missing', text: missing
  })
  assert.equal(blocked.decision, 'blocked')
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.childRunId, 'R-review-missing')
  assert.match(blocked.lastError, /AO_VERDICT/)
  assert.ok(blocked.evidence.length > 0)
  assert.match(blocked.evidence[0], /尚未返回标志/)
  assert.equal(blocked.finishedAt !== null, true)
  const replay = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-missing', text: missing
  })
  assert.equal(replay.id, blocked.id)
  assert.equal(replay.decision, 'blocked')
  assert.equal(roleReviewState(store, source.id).history.length, 1)

  const malformed = '检查完成\nAO_VERDICT {not-json}'
  run(store, child.id, 'R-review-format', 'succeeded', {result: malformed})
  const badFormat = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-format', text: malformed
  })
  assert.equal(badFormat.decision, 'blocked')
  assert.match(badFormat.lastError, /JSON/)
  assert.match(badFormat.evidence[0], /not-json/)

  const wrongVersion = verdict('pass', ['运行 npm test', 'token=\x73k-1234567890abcdef'], 'wrong-revision')
  run(store, child.id, 'R-review-old', 'succeeded', {result: wrongVersion})
  const stale = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-old', text: wrongVersion
  })
  assert.equal(stale.decision, 'blocked')
  assert.match(stale.lastError, /版本/)
  assert.equal(stale.evidence.length, 2)
  assert.match(stale.evidence[1], /已隐藏/)
  assert.ok(!JSON.stringify(stale).includes('\x73k-1234567890abcdef'))

  const noEvidence = verdict('pass', [''])
  run(store, child.id, 'R-review-empty', 'succeeded', {result: noEvidence})
  const empty = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-empty', text: noEvidence
  })
  assert.equal(empty.decision, 'blocked')
  assert.match(empty.lastError, /至少需要一条/)
  assert.ok(empty.evidence.length > 0)

  const finalText = verdict('pass', ['运行 npm test', 'token=\x73k-1234567890abcdef'])
  run(store, child.id, 'R-review-pass', 'succeeded', {result: finalText})
  assert.throws(() => finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-pass', text: verdict('pass', ['其他文本'])
  }), /真实执行结果不一致/)

  const finished = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-pass', text: finalText
  })
  assert.equal(finished.decision, 'pass')
  assert.equal(finished.status, 'pass')
  assert.equal(finished.childRunId, 'R-review-pass')
  assert.equal(finished.sessionId, 'session-R-review-pass')
  assert.equal(finished.evidence.length, 2)
  assert.ok(!JSON.stringify(finished).includes('\x73k-1234567890abcdef'))
  assert.match(finished.evidence[1], /已隐藏/)

  const repeated = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-pass', text: finalText
  })
  assert.equal(repeated.id, finished.id)
  const state = roleReviewState(store, source.id)
  assert.equal(state.history.length, 5)
  assert.equal(state.latest.review.decision, 'pass')
  assert.equal(state.latest.review.childRunId, 'R-review-pass')
  assert.equal(state.latest.review.finishedAt !== null, true)
  assert.equal(roleReviewForChild(store, child.id)?.decision, 'pass')
})

function reviewEventData(store: Store, seq: number | null) {
  assert.notEqual(seq, null)
  const event = store.db.prepare('SELECT type,data FROM events WHERE seq=?').get(seq)
  assert.equal(event?.type, 'role.review.finished')
  return JSON.parse(String(event?.data))
}

function legacyRoleReviewColumns(store: Store) {
  return store.db.prepare('PRAGMA table_info(role_reviews)').all().map(column => column.name)
}

test('旧版 role_reviews 无需迁移；脱敏后的可选建议持久化在事件中，不改变审查放行', () => {
  const {root, store, source, child} = reviewFixture()
  const legacyText = verdict('pass', ['旧版检查通过'])
  run(store, child.id, 'R-review-legacy', 'succeeded', {result: legacyText})
  const legacy = finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-review-legacy', text: legacyText
  })
  assert.equal(legacy.decision, 'pass')
  assert.deepEqual(legacy.evidence, ['旧版检查通过'])
  assert.equal(Object.hasOwn(reviewEventData(store, legacy.finishedEventSeq), 'suggestions'), false)
  // 固定升级前已有的旧表列，确保新功能没有依赖添加列。
  const columns = ['id', 'binding', 'taskId', 'runId', 'childTaskId', 'childRunId', 'roleId',
    'profileId', 'revision', 'head', 'tree', 'base', 'targetHead', 'sessionId', 'status', 'decision',
    'evidence', 'result', 'lastError', 'createdEventSeq', 'finishedEventSeq', 'createdAt', 'updatedAt', 'finishedAt']
  assert.deepEqual(legacyRoleReviewColumns(store), columns)
  store.db.close()

  const reopened = new Store(root)
  stores.push(reopened)
  assert.deepEqual(roleReviewForChild(reopened, child.id), legacy)
  const fakeToken = 'fixture-secret-token'
  const fakeSecret = 'fixture multiword credential'
  const text = 'AO_VERDICT ' + JSON.stringify({
    decision: 'pass', revision, evidence: ['同版专项测试通过'],
    suggestions: ['  后续补充 v1.1 覆盖  ', 'token=' + fakeToken,
      'secret="' + fakeSecret + '"', '长'.repeat(4100)]
  })
  run(reopened, child.id, 'R-review-advisory', 'succeeded', {result: text})
  const args = {childTaskId: child.id, childRunId: 'R-review-advisory', text}
  const finished = finishRoleReview(reopened, args)
  assert.equal(finished.decision, 'pass')
  assert.deepEqual(finished.evidence, ['同版专项测试通过'])
  assert.equal(assertRoleReviews(reopened, {taskId: source.id, runId: 'R-source', revision, targetHead}).ok, true)
  assert.notEqual(finished.finishedEventSeq, legacy.finishedEventSeq)
  assert.deepEqual(finishRoleReview(reopened, args), finished)
  assert.equal(JSON.stringify(finished).includes(fakeToken), false)
  assert.equal(JSON.stringify(finished).includes(fakeSecret), false)
  reopened.db.close()

  const persisted = new Store(root)
  stores.push(persisted)
  assert.deepEqual(legacyRoleReviewColumns(persisted), columns)
  assert.deepEqual(roleReviewState(persisted, source.id).history, [finished, legacy])
  const event = reviewEventData(persisted, finished.finishedEventSeq)
  assert.deepEqual(event.suggestions, ['后续补充 v1.1 覆盖', 'token=[[已隐藏]]',
    'secret=[[已隐藏]]', '长'.repeat(4000)])
  assert.equal(JSON.stringify(event).includes(fakeToken), false)
  assert.equal(JSON.stringify(event).includes(fakeSecret), false)
  const decoded = persisted.events(0).find(item => item.seq === finished.finishedEventSeq)
  assert.equal(decoded?.type, 'role.review.finished')
  assert.deepEqual(decoded?.data.suggestions, ['后续补充 v1.1 覆盖', 'token=[已隐藏]',
    'secret=[已隐藏]', '长'.repeat(4000)])
  assert.equal(JSON.stringify(decoded).includes(fakeToken), false)
  assert.equal(JSON.stringify(decoded).includes(fakeSecret), false)
})

test('忽略非法可选建议或空项，不改变必填判定与证据规则', () => {
  const {store, child} = reviewFixture()
  const cases = [
    {suggestions: '不是数组'},
    {suggestions: {note: '不是数组'}},
    {suggestions: []},
    {suggestions: [' ', null, 7, {note: '不是字符串'}]},
    {suggestions: [' 合法建议 ', '', 0], expected: ['合法建议']}
  ]
  for (const [index, {suggestions, expected}] of cases.entries()) {
    const childRunId = 'R-review-suggestions-' + index
    const text = 'AO_VERDICT ' + JSON.stringify({
      decision: 'changes', revision, evidence: ['真实回归'], suggestions
    })
    run(store, child.id, childRunId, 'succeeded', {result: text})
    const finished = finishRoleReview(store, {childTaskId: child.id, childRunId, text})
    assert.equal(finished.decision, 'changes')
    assert.deepEqual(finished.evidence, ['真实回归'])
    const event = reviewEventData(store, finished.finishedEventSeq)
    assert.equal(Object.hasOwn(event, 'suggestions'), !!expected)
    assert.deepEqual(event.suggestions, expected)
  }

  const childRunId = 'R-review-suggestions-no-evidence'
  const text = 'AO_VERDICT ' + JSON.stringify({
    decision: 'pass', revision, evidence: [], suggestions: ['建议不能替代证据']
  })
  run(store, child.id, childRunId, 'succeeded', {result: text})
  const blocked = finishRoleReview(store, {childTaskId: child.id, childRunId, text})
  assert.equal(blocked.decision, 'blocked')
  assert.match(blocked.lastError, /至少需要一条具体事实/)
})

test('完成审查拒绝错误配置、丢失会话和其他工单的执行', () => {
  const {store, child} = reviewFixture()
  run(store, child.id, 'R-profile', 'succeeded', {profileId: 'other', result: verdict('pass', ['检查'])})
  assert.throws(() => finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-profile', text: verdict('pass', ['检查'])
  }), /执行配置/)

  run(store, child.id, 'R-session', 'succeeded', {sessionId: null, result: verdict('pass', ['检查'])})
  assert.throws(() => finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-session', text: verdict('pass', ['检查'])
  }), /会话/)

  const other = task(store, 'T-other', 'review')
  run(store, other.id, 'R-other', 'succeeded', {result: verdict('pass', ['检查'])})
  assert.throws(() => finishRoleReview(store, {
    childTaskId: child.id, childRunId: 'R-other', text: verdict('pass', ['检查'])
  }), /不属于该角色工单/)
})

test('每个角色只按最新业务绑定放行，Git 匹配目标 head，历史不能绕过未完结复核', () => {
  const {store, source} = reviewFixture()
  const gitChild = task(store, 'T-git', 'queued', {
    kind: 'git', sourceTaskId: source.id, parentId: source.id
  })
  registerRoleReview(store, {
    taskId: source.id, runId: 'R-source', childTaskId: gitChild.id, roleId: 'git',
    profileId: 'reviewer', revision, base, targetHead
  })
  run(store, 'T-review', 'R-review-1', 'succeeded', {result: verdict('pass', ['运行测试'])})
  finishRoleReview(store, {
    childTaskId: 'T-review', childRunId: 'R-review-1', text: verdict('pass', ['运行测试'])
  })
  assert.throws(() => assertRoleReviews(store, {
    taskId: source.id, runId: 'R-source', revision, targetHead
  }), /Git 集成.*尚未通过/)

  run(store, gitChild.id, 'R-git-1', 'succeeded', {result: verdict('pass', ['检查目标 head 和冲突'])})
  finishRoleReview(store, {
    childTaskId: gitChild.id, childRunId: 'R-git-1', text: verdict('pass', ['检查目标 head 和冲突'])
  })
  const allowed = assertRoleReviews(store, {
    taskId: source.id, runId: 'R-source', revision, targetHead
  })
  assert.equal(allowed.applicable, true)
  assert.equal(allowed.roles.length, 2)
  assert.throws(() => assertRoleReviews(store, {
    taskId: source.id, runId: 'R-source', revision, targetHead: 'e'.repeat(40)
  }), /目标分支 head 不匹配/)

  run(store, 'T-review', 'R-review-2', 'succeeded', {result: verdict('changes', ['缺少边界测试'])})
  finishRoleReview(store, {
    childTaskId: 'T-review', childRunId: 'R-review-2', text: verdict('changes', ['缺少边界测试'])
  })
  assert.throws(() => assertRoleReviews(store, {
    taskId: source.id, runId: 'R-source', revision, targetHead
  }), /尚未通过/)

  run(store, 'T-review', 'R-review-3', 'succeeded', {result: '等待复核'})
  const blocked = finishRoleReview(store, {
    childTaskId: 'T-review', childRunId: 'R-review-3', text: '等待复核'
  })
  assert.equal(blocked.decision, 'blocked')
  assert.match(blocked.lastError, /AO_VERDICT/)
  assert.throws(() => assertRoleReviews(store, {
    taskId: source.id, runId: 'R-source', revision, targetHead
  }), /代码审查.*尚未通过/)

  const state = roleReviewState(store, source.id)
  assert.equal(state.latest.review.childRunId, 'R-review-3')
  assert.equal(state.latest.review.status, 'blocked')
  assert.equal(state.latest.git.decision, 'pass')
  assert.equal(state.history.filter(item => item.roleId === 'review').length, 3)
  assert.equal(roleReviewForChild(store, 'T-review')?.childRunId, 'R-review-3')

  assert.equal(assertRoleReviews(store, {
    taskId: 'T-legacy', runId: 'R-legacy', revision, targetHead
  }).applicable, false)
})
