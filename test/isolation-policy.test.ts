import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { normalizePreset } from '../src/global-presets.ts'
import { portableProfile } from '../src/profile-settings.ts'
import { assertSharedReadonlyBaseline, checkSharedReadonly, normalizeProfileIsolation, normalizeProjectIsolation, requestedIsolation } from '../src/isolation-policy.ts'
import type { RunContext } from '../src/contracts.ts'

async function project(prefix = 'ao-isolation') {
  const root = mkdtempSync(path.join(tmpdir(), prefix + '-'))
  rmdirSync(root)
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Isolation'])
  git(root, ['config', 'user.email', 'isolation@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'isolation\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

async function setup(run: (ctx: RunContext) => Promise<{text: string; sessionId?: string}>, capabilities: string[] = ['read-only'], root?: string) {
  root = root ?? await project()
  const plugins = new Registry()
  plugins.modules.set('dsh', {
    id: 'dsh', title: 'Isolation fixture', probe: async () => ({available: true, capabilities}), run
  })
  return {core: new Core(root, plugins), root}
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await delay(25)
  }
  throw new Error('等待 ' + label + ' 超时')
}

/** 先停止调度并等待运行收尾，再关闭数据库，避免收尾写入落到已关闭的库。 */
async function closeCore(core: Core) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const idle = new Promise<void>(resolve => { core.onIdleClose = () => resolve() })
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, 5000) })
  try { await core.request('shutdown', {mode: 'stop'}) } catch {}
  await Promise.race([idle, timeout])
  clearTimeout(timer)
  await delay(50)
  try { core.store.db.close() } catch {}
}

function create(core: Core, title: string) {
  return core.request('task.create', {title, prompt: title, acceptance: '核对结果', profileId: 'dsh'})
}

test('项目旧数据默认 worktree，执行配置优先；共享预设可移植隔离策略', async t => {
  assert.equal(normalizeProjectIsolation(undefined), 'worktree')
  assert.equal(normalizeProfileIsolation(undefined), 'inherit')
  assert.deepEqual(requestedIsolation({isolation: 'shared-readonly'}, {isolation: 'inherit'}),
    {mode: 'shared-readonly', source: '项目策略'})
  assert.deepEqual(requestedIsolation({isolation: 'shared-readonly'}, {isolation: 'worktree'}),
    {mode: 'worktree', source: '执行配置'})
  assert.throws(() => normalizeProjectIsolation('isolated'), /隔离策略/)
  assert.throws(() => normalizeProfileIsolation('default'), /隔离策略/)

  const {core} = await setup(async () => ({text: 'ok'}), [])
  t.after(() => core.store.db.close())
  assert.equal(core.snapshot().project.policy.isolation, 'worktree')

  await assert.rejects(core.request('policy.save', {isolation: 'other'}), /隔离策略/)
  const saved = await core.request('policy.save', {isolation: 'shared-readonly'})
  assert.equal(saved.isolation, 'shared-readonly')
  assert.equal(core.snapshot().project.policy.isolation, 'shared-readonly')
  assert.equal(core.snapshot().project.policy.revision, saved.revision)

  await assert.rejects(core.request('profile.save', {id: 'dsh', isolation: 'other'}), /隔离策略/)
  const profile = await core.request('profile.save', {id: 'dsh', isolation: 'inherit'})
  assert.equal(profile.isolation, 'inherit')
  const portable = portableProfile(core.registry, profile, '共享只读配置')
  assert.equal(portable.isolation, 'inherit')
  const preset = normalizePreset({...portable, id: 'shared-readonly', revision: 1})
  assert.equal(preset?.isolation, 'inherit')
})

test('只读 Worker 的自动退回策略不替代共享根准入检查', async t => {
  const root = await project()
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 5}))
  const profile: RunContext['profile'] = {id: 'audit', name: '只读审计', adapter: 'codex',
    permissionMode: 'read-only', approvalsReviewer: 'auto_review'}
  const input = {root, profile, taskKind: 'worker', capabilities: ['read-only']}
  assert.equal(checkSharedReadonly(input).ok, true)
  assert.equal(checkSharedReadonly({...input, old: {cwd: root, isolation: 'shared-readonly'}}).ok, true)
  for (const change of [
    {capabilities: []}, {profile: {...profile, permissionMode: 'workspace-write' as const}},
    {derived: true}, {inherited: true}, {steps: 1}, {taskKind: 'review'}, {taskKind: 'git'}, {taskKind: 'document'},
    {old: {cwd: root, isolation: 'worktree'}}, {old: {cwd: root}},
    {old: {cwd: path.join(root, 'other'), isolation: 'shared-readonly'}}
  ]) assert.equal(checkSharedReadonly({...input, ...change}).ok, false, JSON.stringify(change))
  writeFileSync(path.join(root, 'README.md'), 'unstaged\n')
  assert.equal(checkSharedReadonly(input).ok, false)
})

test('符合条件时共享只读指向项目根，不建工作树和 ao 分支，可验收和原地接续', async t => {
  const seen: Array<{cwd: string; worktree?: string; prompt: string; sessionId?: string}> = []
  const {core, root} = await setup(async ctx => {
    seen.push({cwd: ctx.cwd, worktree: ctx.worktree, prompt: ctx.prompt, sessionId: ctx.sessionId})
    return {text: '只读分析完成', sessionId: 'shared-session'}
  })
  t.after(() => core.store.db.close())
  const base = git(root, ['rev-parse', 'HEAD'])
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})

  const task = await create(core, '共享只读分析')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '首次共享只读完成')
  const first = core.store.latest(task.id)
  assert.equal(first.isolation, 'shared-readonly')
  assert.equal(first.isolationSource, '执行配置')
  assert.equal(first.isolationReason, null)
  assert.equal(first.isolationBase, base)
  assert.equal(first.base, base)
  assert.equal(first.branch, 'main')
  assert.equal(path.resolve(first.cwd), path.resolve(root))
  assert.equal(path.resolve(first.workdir), path.resolve(root))
  assert.equal(seen[0].cwd, root)
  assert.equal(seen[0].worktree, root)
  assert.match(seen[0].prompt, /共享只读/)
  assert.equal(git(root, ['branch', '--list', 'ao/*']), '')
  assert.equal(git(root, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter(line => line.startsWith('worktree ')).length, 1)

  const reviewed = await core.request('task.review', {id: task.id})
  assert.equal(reviewed.runId, first.id)
  assert.equal(reviewed.taskRevision, core.store.task(task.id).revision)
  assert.equal(reviewed.stat, '')
  assert.equal(reviewed.diff, '')
  assert.equal(reviewed.revision, base + '/' + git(root, ['rev-parse', 'HEAD^{tree}']))
  await assert.rejects(core.request('assurance.request', {id: task.id, mode: 'quality', requestId: 'shared-quality',
    expectedRevision: core.store.task(task.id).revision}), /共享只读/)

  await core.request('task.resume', {id: task.id, fromRunId: first.id, text: '继续只读分析'})
  await waitFor(() => core.store.latest(task.id).id !== first.id && core.store.latest(task.id).status === 'succeeded', '共享只读接续')
  const resumed = core.store.latest(task.id)
  assert.equal(resumed.isolation, 'shared-readonly')
  assert.equal(resumed.cwd, first.cwd)
  assert.equal(resumed.base, base)
  assert.equal(resumed.sessionId, 'shared-session')
  assert.equal(core.store.runs().filter((run: any) => run.taskId === task.id).length, 2)

  const latestView = await core.request('task.review', {id: task.id})
  const accepted = await core.request('task.accept', {id: task.id, revision: latestView.revision, summary: '零代码变更'})
  assert.equal(accepted.changed, false)
  assert.equal(core.store.task(task.id).status, 'done')
  assert.equal(git(root, ['rev-parse', 'HEAD']), base)
  assert.equal(git(root, ['status', '--porcelain']), '')
})

test('项目根有暂存或未跟踪内容时降级工作树，保留用户文件且不把改动带入', async t => {
  const {core, root} = await setup(async () => ({text: '隔离完成'}))
  t.after(() => core.store.db.close())
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  writeFileSync(path.join(root, 'staged.txt'), 'user staged')
  git(root, ['add', 'staged.txt'])
  writeFileSync(path.join(root, 'untracked.txt'), 'user untracked')

  const task = await create(core, '脏项目根降级')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '降级执行完成')
  const run = core.store.latest(task.id)
  assert.equal(run.isolation, 'worktree')
  assert.match(run.isolationReason, /未提交|未跟踪|暂存/)
  assert.notEqual(path.resolve(run.cwd), path.resolve(root))
  assert.equal(readFileSync(path.join(root, 'staged.txt'), 'utf8'), 'user staged')
  assert.equal(readFileSync(path.join(root, 'untracked.txt'), 'utf8'), 'user untracked')
  assert.equal(existsSync(path.join(run.cwd, 'staged.txt')), false)
  assert.equal(existsSync(path.join(run.cwd, 'untracked.txt')), false)
  assert.match(git(root, ['diff', '--cached', '--name-only']), /staged\.txt/)
})

test('可写配置和未声明 read-only 的适配器保留独立工作树；执行配置可覆盖项目策略', async t => {
  const {core, root} = await setup(async () => ({text: '隔离完成'}))
  t.after(() => core.store.db.close())
  await core.request('policy.save', {isolation: 'shared-readonly'})

  const writable = await create(core, '可写配置仍隔离')
  await core.request('task.dispatch', {id: writable.id})
  await waitFor(() => core.store.task(writable.id).status === 'review', '可写配置执行完成')
  const writableRun = core.store.latest(writable.id)
  assert.equal(writableRun.isolation, 'worktree')
  assert.match(writableRun.isolationReason, /不是只读/)

  const {core: noCapability, root: noCapabilityRoot} = await setup(async () => ({text: '隔离完成'}), [])
  t.after(() => noCapability.store.db.close())
  await noCapability.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  const noCap = await create(noCapability, '适配器未声明只读')
  await noCapability.request('task.dispatch', {id: noCap.id})
  await waitFor(() => noCapability.store.task(noCap.id).status === 'review', '无能力声明执行完成')
  const noCapRun = noCapability.store.latest(noCap.id)
  assert.equal(noCapRun.isolation, 'worktree')
  assert.match(noCapRun.isolationReason, /read-only/)
  assert.equal(git(noCapabilityRoot, ['branch', '--list', 'ao/*']) !== '', true)

  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'worktree'})
  const override = await create(core, '执行配置覆盖项目')
  await core.request('task.dispatch', {id: override.id})
  await waitFor(() => core.store.task(override.id).status === 'review', '覆盖执行完成')
  const overrideRun = core.store.latest(override.id)
  assert.equal(overrideRun.isolation, 'worktree')
  assert.equal(overrideRun.isolationSource, '执行配置')
  assert.equal(overrideRun.isolationReason, null)
  assert.ok(overrideRun.cwd.includes(path.join('.ao', 'worktrees')))
  assert.ok(root)
})

test('有显式流程步骤的普通 Worker 保留独立工作树，步骤完成后才能验收', async t => {
  const roles: string[] = []
  const {core, root} = await setup(async ctx => {
    const role = ctx.profile.role?.id ?? 'worker'
    roles.push(role)
    if (role === 'worker') {
      writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'worker feature\n')
      return {text: '已创建 feature.txt', sessionId: 'workflow-worker'}
    }
    if (role === 'review') {
      assert.equal(readFileSync(path.join(ctx.cwd, 'feature.txt'), 'utf8').replaceAll('\r\n', '\n'), 'worker feature\n')
      return {text: '质量复核通过：feature.txt 内容符合验收条件', sessionId: 'workflow-review'}
    }
    throw new Error('未预期的角色 ' + role)
  })
  t.after(() => closeCore(core))
  // 关闭文档自动任务，避免验收后异步文档任务与测试关库竞争；本用例只验证流程与验收。
  await core.request('module.save', {id: 'docs', enabled: false})
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'dsh'})
  await core.request('policy.save', {isolation: 'shared-readonly'})
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})

  const task = await create(core, '显式流程步骤')
  await core.request('task.update', {
    id: task.id, expectedRevision: core.store.task(task.id).revision,
    workflow: [{id: 'S-review', moduleId: 'review', status: 'pending', profileId: 'dsh'}]
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '显式流程 Worker 完成')

  const run = core.store.latest(task.id)
  assert.equal(run.isolation, 'worktree')
  assert.match(run.isolationReason, /流程步骤/)
  assert.notEqual(path.resolve(run.cwd), path.resolve(root))
  assert.ok(run.cwd.includes(path.join('.ao', 'worktrees')))
  assert.equal(existsSync(path.join(root, 'feature.txt')), false)
  assert.equal(git(root, ['status', '--porcelain']), '')
  const view = await core.request('workflow.view', {id: task.id})
  assert.equal(view.applicable, true)
  assert.equal(view.steps.length, 1)
  assert.equal(view.steps[0].id, 'S-review')
  const findQuality = () => core.store.tasks().find((item: any) => item.parentId === task.id && item.kind === 'review')
  await waitFor(() => Boolean(findQuality()), '质量角色的异步子工单已创建')
  const quality = findQuality()
  assert.ok(quality)
  // 子单完成会更新父单修订。等它进入待验收，但先不验收，避免异步读取跨越该更新。
  await waitFor(() => core.store.task(quality.id).status === 'review', '质量角色完成只读复核')
  const pendingAcceptReview = await core.request('task.review', {id: task.id})
  await assert.rejects(
    core.request('task.accept', {id: task.id, revision: pendingAcceptReview.revision, summary: '流程步骤未完成'}),
    /角色流程尚未完成/)
  assert.equal(core.store.task(task.id).status, 'review')
  const qualityView = await core.request('task.review', {id: quality.id})
  assert.equal(qualityView.stat, '')
  await core.request('task.accept', {id: quality.id, revision: qualityView.revision, summary: '质量复核通过'})
  assert.equal(core.store.task(quality.id).status, 'done')
  await waitFor(() => {
    try {
      const steps = JSON.parse(String(core.store.task(task.id).workflow))
      return Array.isArray(steps) && steps.every((step: any) =>
        ['done', 'accepted', 'completed', 'passed'].includes(step.status))
    } catch {
      return false
    }
  }, '流程步骤通过')

  const reviewed = await core.request('task.review', {id: task.id})
  assert.match(reviewed.diff, /feature\.txt/)
  await core.request('task.accept', {id: task.id, revision: reviewed.revision, summary: '显式流程步骤已完成'})
  assert.equal(core.store.task(task.id).status, 'done')
  assert.equal(readFileSync(path.join(root, 'feature.txt'), 'utf8').replaceAll('\r\n', '\n'), 'worker feature\n')
  assert.deepEqual(roles, ['worker', 'review'])
})

test('旧共享只读记录新增流程步骤后不能原地接续，保留原记录并提示返工', async t => {
  const {core} = await setup(async () => ({text: '只读分析完成', sessionId: 'legacy-shared'}))
  t.after(() => core.store.db.close())
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'dsh'})
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  const task = await create(core, '旧共享只读补流程')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '旧共享只读完成')
  const shared = core.store.latest(task.id)
  assert.equal(shared.isolation, 'shared-readonly')

  core.store.db.prepare("UPDATE tasks SET status='failed',updatedAt=? WHERE id=?")
    .run(new Date().toISOString(), task.id)
  await core.request('task.update', {
    id: task.id, expectedRevision: core.store.task(task.id).revision,
    workflow: [{id: 'S-review', moduleId: 'review', status: 'pending', profileId: 'dsh'}]
  })
  await assert.rejects(core.request('task.resume', {id: task.id, fromRunId: shared.id, text: '继续'}),
    /共享只读执行不能接续角色流程/)
  assert.equal(core.store.runs().filter((run: any) => run.taskId === task.id).length, 1)
  assert.equal(core.store.run(shared.id).status, 'succeeded')
  assert.equal(core.store.task(task.id).status, 'failed')
})

test('同提交切分支可发现；漂移后的新尝试从当前干净基线重新分析并保留旧记录', async t => {
  const {core, root} = await setup(async () => ({text: '分析完成', sessionId: 'drift-session'}))
  t.after(() => core.store.db.close())
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  const base = git(root, ['rev-parse', 'HEAD'])
  const task = await create(core, '分支漂移')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '首次分析完成')
  const first = core.store.latest(task.id)

  git(root, ['checkout', '-b', 'feature'])
  assert.equal(git(root, ['rev-parse', 'HEAD']), base)
  assert.equal(git(root, ['branch', '--show-current']), 'feature')
  assert.throws(() => assertSharedReadonlyBaseline(root, first), /切换分支/)
  await assert.rejects(core.request('task.review', {id: task.id}), {
    name: 'GitAsyncError', code: 'GIT_FAILED', message: '执行工作树分支或提交已变化，请重新查看差异'
  })
  await core.request('task.changes', {id: task.id, message: '在新分支重新分析'})
  await waitFor(() => core.store.latest(task.id).id !== first.id && core.store.task(task.id).status === 'review', '新分支分析完成')
  const second = core.store.latest(task.id)
  assert.equal(second.isolation, 'shared-readonly')
  assert.equal(second.branch, 'feature')
  assert.equal(second.base, base)
  assert.equal(core.store.runs().filter((run: any) => run.taskId === task.id).length, 2)
  assert.equal(core.store.run(first.id).branch, 'main')

  writeFileSync(path.join(root, 'notes.txt'), '用户未跟踪内容')
  await assert.rejects(core.request('task.review', {id: task.id}), /未提交|未跟踪/)
  assert.equal(readFileSync(path.join(root, 'notes.txt'), 'utf8'), '用户未跟踪内容')
})

test('HEAD 漂移时原会话不能原地接续，新尝试使用新提交且旧 Run 保留', async t => {
  const {core, root} = await setup(async () => ({text: '分析完成', sessionId: 'head-drift'}))
  t.after(() => core.store.db.close())
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  const task = await create(core, 'HEAD 漂移')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '首次分析完成')
  const first = core.store.latest(task.id)

  writeFileSync(path.join(root, 'README.md'), 'external update\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', '外部提交'])
  const nextHead = git(root, ['rev-parse', 'HEAD'])
  assert.notEqual(nextHead, first.base)
  await assert.rejects(core.request('task.resume', {id: task.id, fromRunId: first.id, text: '原地接续'}), /基线已移动/)
  assert.equal(core.store.run(first.id).status, 'succeeded')
  assert.equal(core.store.runs().filter((run: any) => run.taskId === task.id).length, 1)

  await core.request('task.changes', {id: task.id, message: '从新基线重新分析'})
  await waitFor(() => core.store.latest(task.id).id !== first.id && core.store.task(task.id).status === 'review', '新基线分析完成')
  const second = core.store.latest(task.id)
  assert.equal(second.isolation, 'shared-readonly')
  assert.equal(second.base, nextHead)
  assert.equal(second.branch, 'main')
  assert.equal(core.store.run(first.id).base, first.base)
  await core.request('task.review', {id: task.id})
})

test('共享只读交接不携带项目根未提交内容；成功后新尝试使用独立工作树', async t => {
  const {core, root} = await setup(async () => ({text: '分析完成', sessionId: 'handoff-session'}))
  t.after(() => core.store.db.close())
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  const task = await create(core, '共享只读交接')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '交接来源完成')
  const source = core.store.latest(task.id)
  writeFileSync(path.join(root, 'private.txt'), 'do-not-copy')

  const preview = await core.request('task.handoffPreview', {id: task.id, fromRunId: source.id, note: '继续'})
  assert.doesNotMatch(preview.text, /do-not-copy/)
  await assert.rejects(core.request('task.handoff', {id: task.id, fromRunId: source.id, profileId: 'dsh', mode: 'now',
    note: '继续', expectedRevision: core.store.task(task.id).revision, requestId: 'shared-handoff-dirty'}), /未提交|未跟踪|保留现场/)
  assert.equal(readFileSync(path.join(root, 'private.txt'), 'utf8'), 'do-not-copy')

  rmSync(path.join(root, 'private.txt'))
  await core.request('task.handoff', {id: task.id, fromRunId: source.id, profileId: 'dsh', mode: 'now',
    note: '从已提交基线继续', expectedRevision: core.store.task(task.id).revision, requestId: 'shared-handoff-clean'})
  await waitFor(() => core.store.runs().filter((run: any) => run.taskId === task.id).length === 2 &&
    core.store.latest(task.id).status === 'succeeded', '共享只读交接新执行')
  const handoffRun = core.store.latest(task.id)
  assert.equal(handoffRun.isolation, 'worktree')
  assert.match(handoffRun.isolationReason, /继承/)
  assert.notEqual(path.resolve(handoffRun.cwd), path.resolve(root))
  assert.equal(existsSync(path.join(handoffRun.cwd, 'private.txt')), false)
})

test('共享只读交付不自动送质量审查，也不建立角色计划', async t => {
  const {core} = await setup(async () => ({text: '只读结论', sessionId: 'auto-quality-shared'}))
  t.after(() => core.store.db.close())
  await core.request('profile.save', {id: 'dsh', permissionMode: 'read-only', isolation: 'shared-readonly'})
  await core.request('policy.save', {autoQualityReview: true, isolation: 'shared-readonly'})
  const task = await create(core, '共享只读自动审查')
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', '共享只读完成')
  await waitFor(() => core.store.events(0, task.id, 1000).some((event: any) => event.type === 'quality.auto.skipped'), '自动审查跳过记录')
  assert.equal(core.store.tasks().some((item: any) => item.parentId === task.id && item.kind === 'review'), false)
  assert.equal(core.store.get('assurance.plan.' + task.id, null), null)
  const skipped = core.store.events(0, task.id, 1000).find((event: any) => event.type === 'quality.auto.skipped')
  assert.match(skipped.message, /共享只读/)
})

test('P1-01: ACP 只读配置不得获得 shared-readonly 共享项目根资格，必须强制落入独立工作树', async t => {
  const root = await project('ao-isolation-acp')

  // 1. isolation-policy 直接校验：即使 ACP 声明 read-only 能力，也必须拒绝 shared-readonly
  const acpProfile: RunContext['profile'] = {
    id: 'acp-ro',
    name: 'ACP 只读',
    adapter: 'acp',
    permissionMode: 'read-only',
    isolation: 'shared-readonly',
  }
  const direct = checkSharedReadonly({root, taskKind: 'worker', profile: acpProfile, capabilities: ['read-only']})
  assert.equal(direct.ok, false)
  if (!direct.ok) assert.match(direct.reason, /ACP|独立工作树/)

  // 2. Core 端到端校验：即使项目策略与执行配置均要求 shared-readonly 且 ACP probe 声明 read-only，Core 仍强制走 worktree
  const seenCwds: string[] = []
  const plugins = new Registry()
  plugins.modules.set('acp', {
    id: 'acp',
    title: 'ACP isolation fixture',
    probe: async () => ({available: true, capabilities: ['session', 'read-only', 'workspace-write']}),
    run: async ctx => {
      seenCwds.push(ctx.cwd)
      return {text: 'acp readonly ok', sessionId: 'acp-iso-1'}
    },
  })
  const core = new Core(root, plugins)
  t.after(async () => {
    await closeCore(core)
    try { rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}) } catch {}
  })

  await core.request('policy.save', {isolation: 'shared-readonly'})
  await core.request('profile.save', {
    id: 'acp-ro',
    name: 'ACP 只读审计',
    adapter: 'acp',
    permissionMode: 'read-only',
    isolation: 'shared-readonly',
  })

  const task = await core.request('task.create', {
    title: 'ACP 只读强制隔离',
    prompt: '只读检查项目',
    acceptance: '必须落入独立工作树',
    profileId: 'acp-ro',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'review', 'ACP 只读任务完成')

  const run = core.store.latest(task.id)
  assert.equal(run.isolation, 'worktree')
  assert.match(String(run.isolationReason ?? ''), /ACP|独立工作树/)
  assert.notEqual(path.resolve(run.cwd), path.resolve(root))
  assert.ok(run.cwd.includes(path.join('.ao', 'worktrees')))
  assert.equal(seenCwds.length, 1)
  assert.notEqual(path.resolve(seenCwds[0]), path.resolve(root))
  assert.notEqual(git(root, ['branch', '--list', 'ao/*']), '')
})
