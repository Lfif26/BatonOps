import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store, now } from '../src/store.ts'
import { checkout, git } from '../src/git.ts'
import { roleReviewState } from '../src/assurance.ts'
import {
  HANDOFF_FIELDS,
  HANDOFF_LIMITS,
  formatHandoff,
  handoffPackage,
  handoffPreview
} from '../src/run-transitions.ts'

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-handoff-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'baseline\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function safeProfile() {
  return {
    id: 'dsh',
    name: 'DSH 桌面账号',
    adapter: 'dsh',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    effort: 'max',
    permissionMode: 'workspace-write',
    home: '\x43:\\Users\\Alice',
    bin: '\x43:\\Users\\Alice\\bin\\dsh.exe',
    apiKey: '\x73k-profile-secret-1234567890'
  }
}

let sequence = 0
function seed(root: string, cwd: string, options: any = {}) {
  const store: Store = options.store ?? new Store(root)
  sequence += 1
  const suffix = options.suffix ?? String(sequence)
  const taskId = options.taskId ?? 'T-' + suffix
  const runId = options.runId ?? 'R-' + suffix
  const attemptId = options.attemptId ?? 'A-' + suffix
  const at = options.at ?? now()
  const status = options.taskStatus ?? 'running'
  const runStatus = options.runStatus ?? 'running'
  const base = options.base ?? git(root, ['rev-parse', 'HEAD'])
  const target = options.target ?? git(root, ['symbolic-ref', '--short', 'HEAD'])
  const branch = options.branch ?? ''
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,requested,priority,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    taskId,
    options.title ?? '完成交接模块',
    options.prompt ?? '按原始需求实现交接模块',
    options.acceptance ?? '预览、立即/延后/派生与取消均符合验收',
    options.profileId ?? 'dsh',
    JSON.stringify(options.dependencies ?? []),
    status,
    0,
    0,
    at
  )
  store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,?,?)')
    .run(attemptId, taskId, options.previousRun ?? null, at)
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    runId,
    taskId,
    attemptId,
    runStatus,
    JSON.stringify(options.profile ?? safeProfile()),
    options.sessionId ?? 'session-fixture-1',
    cwd,
    branch,
    base,
    target,
    options.result ?? '',
    options.error ?? '',
    at,
    at
  )
  return {store, task: store.task(taskId), run: store.run(runId)}
}

function addRun(store: Store, root: string, taskId: string, cwd: string, options: any = {}) {
  sequence += 1
  const runId = options.runId ?? 'R-' + sequence
  const attemptId = options.attemptId ?? 'A-' + sequence
  const at = options.at ?? now()
  const base = options.base ?? git(root, ['rev-parse', 'HEAD'])
  const target = options.target ?? git(root, ['symbolic-ref', '--short', 'HEAD'])
  store.db.prepare('INSERT INTO attempts(id,taskId,previousRun,createdAt) VALUES(?,?,?,?)')
    .run(attemptId, taskId, options.previousRun ?? null, at)
  store.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,base,target,result,error,startedAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    runId,
    taskId,
    attemptId,
    options.runStatus ?? 'succeeded',
    JSON.stringify(options.profile ?? safeProfile()),
    options.sessionId ?? 'session-history-' + runId,
    cwd,
    options.branch ?? '',
    base,
    target,
    options.result ?? '',
    options.error ?? '',
    at,
    at
  )
  return store.run(runId)
}

function addRoleReview(store: Store, taskId: string, runId: string, options: any) {
  const at = options.at ?? now()
  const decision = options.decision ?? 'changes'
  const evidence = options.evidence ?? ['具体检查未通过']
  const revision = options.revision ?? 'head/tree'
  const seq = store.event(options.eventType ?? 'role.review.finished',
    options.message ?? (options.roleId + '结论：' + decision), taskId, runId, {
      childTaskId: options.childTaskId,
      childRunId: options.childRunId ?? null,
      roleId: options.roleId,
      revision,
      targetHead: options.targetHead ?? '',
      decision,
      evidence
    })
  store.db.prepare(`INSERT INTO role_reviews
    (id,binding,taskId,runId,childTaskId,childRunId,roleId,profileId,revision,head,tree,base,targetHead,
     sessionId,status,decision,evidence,result,lastError,createdEventSeq,finishedEventSeq,createdAt,updatedAt,finishedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    options.id ?? 'RR-test-' + seq,
    options.binding ?? 'binding-' + seq,
    taskId,
    runId,
    options.childTaskId,
    options.childRunId ?? null,
    options.roleId,
    options.profileId ?? 'dsh',
    revision,
    revision.split('/')[0],
    revision.split('/')[1] ?? '',
    options.base ?? '',
    options.targetHead ?? '',
    options.sessionId ?? 'child-session-' + seq,
    decision,
    decision,
    JSON.stringify(evidence),
    options.result ?? '',
    '',
    seq,
    seq,
    at,
    at,
    at
  )
  return seq
}

function worktree(root: string, attempt = 'A-handoff-1') {
  const base = git(root, ['rev-parse', 'HEAD'])
  const target = git(root, ['symbolic-ref', '--short', 'HEAD'])
  const checked = checkout(root, attempt, {start: base, base})
  return {...checked, base, target}
}

test('交接包固定字段、真实工作树、Git 变更与凭据/路径/体量脱敏', t => {
  const root = project()
  const wt = worktree(root)
  writeFileSync(path.join(wt.cwd, 'feature.txt'), 'line1\n')
  git(wt.cwd, ['add', 'feature.txt'])
  git(wt.cwd, ['commit', '-m', 'feature'])
  writeFileSync(path.join(wt.cwd, 'feature.txt'), 'line1\nline2\n')
  writeFileSync(path.join(wt.cwd, 'untracked.txt'), 'todo\n')

  const goal = '实现交接\n参考 \x43:\\Users\\Alice\\notes\\goal.md'
  const result = '完成第一步\n\x73k-live-abcdefghijklmnop\nAPI_KEY=topsecret\n' + 'x'.repeat(HANDOFF_LIMITS.result + 300)
  const error = '失败于 \x43:\\Users\\Alice\\private\\debug.log\n\x42earer abcdefghijklmnop'
  const note = '继续完成验收\nPASSWORD=super-secret-value\n' + '后'.repeat(HANDOFF_LIMITS.next + 100)
  const {store, task, run} = seed(root, wt.cwd, {
    title: '交接模块', prompt: goal, acceptance: '测试命令通过', base: wt.base, target: wt.target,
    branch: wt.branch, result, error, sessionId: 'session-fixture-1'
  })
  t.after(() => store.db.close())
  const other = seed(root, wt.cwd, {store, taskId: 'T-other', runId: 'R-other', suffix: 'other',
    result: 'other-task-secret-marker', taskStatus: 'queued', runStatus: 'succeeded'})
  assert.ok(other.task.id)

  const pkg = handoffPackage(store, task, run, note)
  assert.deepEqual(Object.keys(pkg).sort(), [...HANDOFF_FIELDS].sort())
  assert.equal(pkg.taskId, task.id)
  assert.equal(pkg.sourceRunId, run.id)
  assert.equal(pkg.title, '交接模块')
  assert.match(pkg.goal, /实现交接/)
  assert.equal(pkg.acceptance, '测试命令通过')
  assert.equal(pkg.profile.id, 'dsh')
  assert.equal(pkg.profile.model, 'deepseek-flash')
  assert.equal(pkg.profile.home, undefined)
  assert.equal(pkg.profile.bin, undefined)
  assert.equal(pkg.profile.apiKey, undefined)
  assert.equal(pkg.sessionId, 'session-fixture-1')
  assert.equal(pkg.worktree.path, path.resolve(wt.cwd))
  assert.equal(pkg.worktree.branch, wt.branch)
  assert.equal(pkg.worktree.base, wt.base)
  assert.equal(pkg.worktree.target, wt.target)
  assert.equal(pkg.worktree.inheritedFrom, run.id)
  assert.equal(pkg.worktree.available, true)
  assert.equal(pkg.worktree.inheritUncommittedChanges, true)
  assert.equal(pkg.gitStatus.clean, false)
  assert.ok(pkg.gitStatus.changedFiles >= 2)
  assert.match(pkg.gitStatus.status, /untracked\.txt/)
  assert.match(pkg.changes.stat, /feature\.txt/)
  assert.match(pkg.changes.diff, /line2/)
  assert.ok(pkg.changes.files.some(file => file.path === 'feature.txt'))
  assert.ok(pkg.changes.files.some(file => file.path === 'untracked.txt'))
  assert.ok(pkg.referencePaths.includes('feature.txt'))
  assert.ok(pkg.referencePaths.includes('untracked.txt'))
  assert.match(pkg.result, /完成第一步/)
  assert.match(pkg.result, /\[已隐藏\]/)
  assert.ok(pkg.result.length <= HANDOFF_LIMITS.result + 120)
  assert.match(pkg.error, /失败于/)
  assert.doesNotMatch(pkg.error, /\x43:\\Users\\Alice\\private/)
  assert.match(pkg.next, /继续完成验收/)
  assert.doesNotMatch(pkg.next, /super-secret-value/)
  assert.ok(pkg.next.length <= HANDOFF_LIMITS.next + 120)
  assert.doesNotMatch(pkg.goal, /\x43:\\Users\\Alice/)
  const serialized = JSON.stringify(pkg)
  assert.doesNotMatch(serialized, /\x73k-live-abcdefghijklmnop/)
  assert.doesNotMatch(serialized, /topsecret/)
  assert.doesNotMatch(serialized, /super-secret-value/)
  assert.doesNotMatch(serialized, /other-task-secret-marker/)
})

test('读取工作树只执行只读 Git 命令，不提交、不改索引、不改变工作树', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-readonly')
  writeFileSync(path.join(wt.cwd, 'work.txt'), 'before\n')
  git(wt.cwd, ['add', 'work.txt'])
  git(wt.cwd, ['commit', '-m', 'work'])
  writeFileSync(path.join(wt.cwd, 'work.txt'), 'before\nafter\n')
  writeFileSync(path.join(wt.cwd, 'new.txt'), 'new\n')
  const {store, task, run} = seed(root, wt.cwd, {base: wt.base, target: wt.target, branch: wt.branch})
  t.after(() => store.db.close())
  const headBefore = git(wt.cwd, ['rev-parse', 'HEAD'])
  const statusBefore = git(wt.cwd, ['status', '--porcelain', '--untracked-files=all'])
  const subjectBefore = git(wt.cwd, ['log', '-1', '--format=%s'])
  const indexPath = path.resolve(wt.cwd, git(wt.cwd, ['rev-parse', '--git-path', 'index']))
  const indexBefore = createHash('sha256').update(readFileSync(indexPath)).digest('hex')

  const pkg = handoffPackage(store, task, run, '只读检查')

  assert.equal(git(wt.cwd, ['rev-parse', 'HEAD']), headBefore)
  assert.equal(git(wt.cwd, ['status', '--porcelain', '--untracked-files=all']), statusBefore)
  assert.equal(git(wt.cwd, ['log', '-1', '--format=%s']), subjectBefore)
  const indexAfter = createHash('sha256').update(readFileSync(indexPath)).digest('hex')
  assert.equal(indexAfter, indexBefore)
  assert.equal(readFileSync(path.join(wt.cwd, 'new.txt'), 'utf8'), 'new\n')
  assert.equal(readFileSync(path.join(wt.cwd, 'work.txt'), 'utf8'), 'before\nafter\n')
  assert.ok(pkg.changes.diff.includes('after'))
})

test('缺失、项目外和外来执行均安全处理，不把其他工单或外部路径带入交接包', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-missing')
  const {store, task, run} = seed(root, wt.cwd, {base: wt.base, target: wt.target, branch: wt.branch})
  t.after(() => store.db.close())
  const foreign = seed(root, wt.cwd, {store, taskId: 'T-foreign', runId: 'R-foreign', suffix: 'foreign',
    result: 'foreign-secret', taskStatus: 'queued', runStatus: 'succeeded'})
  assert.throws(() => handoffPackage(store, task, foreign.run, ''), /不属于该工单/)

  const missingPath = path.join(root, '.ao', 'worktrees', 'missing-tree')
  const missing = seed(root, missingPath, {store, taskId: 'T-missing', runId: 'R-missing', suffix: 'missing',
    base: wt.base, target: wt.target, branch: 'ao/missing'})
  const missingPkg = handoffPackage(store, missing.task, missing.run, '')
  assert.equal(missingPkg.worktree.available, false)
  assert.match(missingPkg.worktree.reason, /不存在/)
  assert.ok(missingPkg.gitStatus.error)
  assert.deepEqual(missingPkg.changes.files, [])
  assert.deepEqual(missingPkg.referencePaths, [])

  const outsidePath = path.join(tmpdir(), 'ao-outside-' + Date.now())
  const outside = seed(root, outsidePath, {store, taskId: 'T-outside', runId: 'R-outside', suffix: 'outside',
    base: wt.base, target: wt.target, branch: 'ao/outside'})
  const outsidePkg = handoffPackage(store, outside.task, outside.run, '')
  assert.equal(outsidePkg.worktree.path, null)
  assert.equal(outsidePkg.worktree.available, false)
  assert.match(outsidePkg.worktree.reason, /不在项目目录/)
  assert.doesNotMatch(JSON.stringify(outsidePkg), new RegExp(outsidePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  const noTree = seed(root, '', {store, taskId: 'T-notree', runId: 'R-notree', suffix: 'notree',
    base: wt.base, target: wt.target, branch: ''})
  const noTreePkg = handoffPackage(store, noTree.task, noTree.run, '')
  assert.equal(noTreePkg.worktree.path, null)
  assert.match(noTreePkg.worktree.reason, /没有记录工作树/)
  assert.doesNotMatch(JSON.stringify(noTreePkg), /foreign-secret/)
})

test('交接包按类型和长度上限截断 Git 差异与自由文本', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-large')
  const body = Array.from({length: 2400}, (_, index) => 'line-' + index + '-0123456789').join('\n') + '\n'
  writeFileSync(path.join(wt.cwd, 'big.txt'), body)
  git(wt.cwd, ['add', 'big.txt'])
  git(wt.cwd, ['commit', '-m', 'big'])
  writeFileSync(path.join(wt.cwd, 'big.txt'), body + 'tail-change\n')
  const {store, task, run} = seed(root, wt.cwd, {base: wt.base, target: wt.target, branch: wt.branch,
    result: 'r'.repeat(HANDOFF_LIMITS.result + 500)})
  t.after(() => store.db.close())
  const pkg = handoffPackage(store, task, run, 'n'.repeat(HANDOFF_LIMITS.next + 500))
  assert.equal(pkg.changes.truncated, true)
  assert.ok(pkg.changes.diff.length <= HANDOFF_LIMITS.diff + 120)
  assert.ok(pkg.result.length <= HANDOFF_LIMITS.result + 120)
  assert.ok(pkg.next.length <= HANDOFF_LIMITS.next + 120)
  assert.match(pkg.changes.diff, /已截断/)
})

test('formatHandoff 生成可注入 Worker 的中文文本，并再次脱敏', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-format')
  writeFileSync(path.join(wt.cwd, 'feature.txt'), 'feature\n')
  const {store, task, run} = seed(root, wt.cwd, {base: wt.base, target: wt.target, branch: wt.branch,
    result: '已完成第一部分', error: '上次运行时网络中断'})
  t.after(() => store.db.close())
  const pkg = handoffPackage(store, task, run, '继续并运行测试')
  const text = formatHandoff(pkg)
  assert.match(text, /^# 工单交接 · 交接模块|^# 工单交接 · 完成交接模块/)
  assert.match(text, /## 任务目标/)
  assert.match(text, /## 验收条件/)
  assert.match(text, /## 原会话/)
  assert.match(text, /session-fixture-1/)
  assert.match(text, /## 工作树继承/)
  assert.match(text, /工作树继承来源：执行 R-/)
  assert.match(text, /## Git 状态/)
  assert.match(text, /## Git 变更/)
  assert.match(text, /feature\.txt/)
  assert.match(text, /## 下一步/)
  assert.match(text, /继续并运行测试/)
  assert.match(text, /## 参考路径/)
  assert.doesNotMatch(text, /\[object Object\]|undefined/)
  assert.ok(text.length <= HANDOFF_LIMITS.text)
  const unsafe = formatHandoff({...pkg, result: 'API_KEY=leak-value', next: '\x73k-live-abcdefghijklmnop'})
  assert.doesNotMatch(unsafe, /leak-value|\x73k-live-abcdefghijklmnop/)
  const legacy = formatHandoff({...pkg, worktree: 'E:\\tree', gitStatus: 'clean', changes: 'no changes'})
  assert.match(legacy, /工作树：E:\\tree/)
  assert.match(legacy, /clean/)
  assert.match(legacy, /no changes/)
  assert.throws(() => formatHandoff(null), /交接包无效/)
})

test('handoffPreview 返回结构化包和格式化文本；传入对象时不扫描全库', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-preview')
  writeFileSync(path.join(wt.cwd, 'preview.txt'), 'preview\n')
  const {store, task, run} = seed(root, wt.cwd, {base: wt.base, target: wt.target, branch: wt.branch})
  t.after(() => store.db.close())
  const preview = handoffPreview(store, {id: task.id, fromRunId: run.id, note: '预览备注'})
  assert.equal(preview.package.taskId, task.id)
  assert.equal(preview.package.next, '预览备注')
  assert.equal(preview.text, formatHandoff(preview.package))
  assert.match(preview.text, /preview\.txt/)
  const latest = handoffPreview(store, {id: task.id, note: '不带执行 ID'})
  assert.equal(latest.package.sourceRunId, run.id)
  assert.throws(() => handoffPreview(store, null), /参数无效/)
  assert.throws(() => handoffPreview(store, {id: ''}), /工单 ID/)

  const trap = {
    root,
    task() { throw new Error('不应按 ID 扫描任务') },
    run() { throw new Error('不应按 ID 扫描执行') },
    latest() { throw new Error('不应扫描最新执行') },
    tasks() { throw new Error('不应扫描全部任务') },
    runs() { throw new Error('不应扫描全部执行') },
    events() { throw new Error('不应扫描全部事件') }
  }
  const pkg = handoffPackage(trap, task, {...run, profile: JSON.stringify(safeProfile())}, '')
  assert.equal(pkg.taskId, task.id)
  assert.equal(pkg.profile.id, 'dsh')
  assert.equal(pkg.profile.home, undefined)
  assert.ok(pkg.referencePaths.includes('preview.txt'))
  assert.ok(pkg.changes.files.some(file => file.path === 'preview.txt'))
})

test('历次执行来源有界、同工单且防循环，保留初始与最近执行', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-history')
  const seeded = seed(root, wt.cwd, {taskId: 'T-history', runId: 'R-history-1', attemptId: 'A-history-1',
    suffix: 'history-1', base: wt.base, target: wt.target, branch: wt.branch,
    taskStatus: 'review', runStatus: 'succeeded'})
  const {store, task} = seeded
  t.after(() => store.db.close())
  const foreign = seed(root, wt.cwd, {store, taskId: 'T-history-foreign', runId: 'R-history-foreign',
    attemptId: 'A-history-foreign', suffix: 'history-foreign', taskStatus: 'queued', runStatus: 'succeeded'})
  for (let index = 2; index <= 10; index += 1) {
    addRun(store, root, task.id, wt.cwd, {
      runId: 'R-history-' + index,
      attemptId: 'A-history-' + index,
      previousRun: index === 4 ? foreign.run.id : 'R-history-' + (index - 1),
      base: wt.base,
      target: wt.target,
      branch: wt.branch
    })
  }
  store.db.prepare('UPDATE attempts SET previousRun=? WHERE id=?').run('R-history-10', 'A-history-9')
  store.db.prepare('UPDATE attempts SET previousRun=? WHERE id=?').run('R-history-9', 'A-history-10')

  const pkg = handoffPackage(store, task, store.run('R-history-5'), '继续接力')
  assert.equal(pkg.executions.total, 10)
  assert.equal(pkg.executions.initialRunId, 'R-history-1')
  assert.equal(pkg.executions.latestRunId, 'R-history-10')
  assert.equal(pkg.executions.items.length, HANDOFF_LIMITS.executions)
  assert.equal(pkg.executions.omitted, 2)
  const ids = pkg.executions.items.map(item => item.runId)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes('R-history-1'))
  assert.ok(ids.includes('R-history-5'))
  assert.ok(ids.includes('R-history-10'))
  assert.ok(!ids.includes('R-history-foreign'))
  assert.equal(pkg.executions.items.find(item => item.runId === 'R-history-4')?.sourceMissing, true)
  assert.equal(pkg.executions.items.find(item => item.runId === 'R-history-4')?.previousRunId, null)
  assert.equal(pkg.executions.items.find(item => item.runId === 'R-history-9')?.previousRunId, 'R-history-10')
  assert.equal(pkg.executions.items.find(item => item.runId === 'R-history-10')?.previousRunId, 'R-history-9')

  const text = formatHandoff(pkg)
  assert.match(text, /## 历次执行/)
  assert.match(text, /初始 R-history-1/)
  assert.match(text, /最近 R-history-10/)
  assert.match(text, /省略 2 条/)
  assert.doesNotMatch(text, /R-history-foreign/)
})

test('未通过角色验收要点与显式失败复核证据按来源事件号进入交接包', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-evidence')
  const seeded = seed(root, wt.cwd, {taskId: 'T-evidence', runId: 'R-evidence', attemptId: 'A-evidence',
    suffix: 'evidence', base: wt.base, target: wt.target, branch: wt.branch,
    taskStatus: 'review', runStatus: 'succeeded'})
  const {store, task, run} = seeded
  t.after(() => store.db.close())
  roleReviewState(store, task.id)
  const head = git(wt.cwd, ['rev-parse', 'HEAD'])
  const tree = git(wt.cwd, ['rev-parse', 'HEAD^{tree}'])
  const reviewSeq = addRoleReview(store, task.id, run.id, {
    roleId: 'review',
    decision: 'changes',
    childTaskId: 'T-role-review',
    childRunId: 'R-role-review',
    evidence: ['类型检查通过', 'npm test 失败：src/handoff.test.ts expected 1 got 2'],
    revision: head + '/' + tree,
    base: wt.base,
    targetHead: head
  })
  addRoleReview(store, task.id, run.id, {
    roleId: 'git',
    decision: 'pass',
    childTaskId: 'T-role-git',
    childRunId: 'R-role-git',
    evidence: ['目标分支 head 未变化'],
    revision: head + '/' + tree,
    base: wt.base,
    targetHead: head
  })

  const first = handoffPackage(store, task, run, '修复失败')
  assert.equal(first.roleIssues.length, 1)
  assert.equal(first.roleIssues[0].roleId, 'review')
  assert.equal(first.roleIssues[0].eventSeq, reviewSeq)
  assert.ok(first.roleIssues[0].points.some(point => /npm test 失败/.test(point)))
  assert.equal(first.failureEvidence?.kind, 'role-review')
  assert.equal(first.failureEvidence?.eventSeq, reviewSeq)

  const reviewEvent = store.event('review.recorded', '复核未通过：npm test 仍有 1 个失败', task.id, run.id,
    {revision: head + '/' + tree, passed: false})
  const second = handoffPackage(store, task, run, '修复失败')
  assert.equal(second.failureEvidence?.kind, 'review')
  assert.equal(second.failureEvidence?.eventSeq, reviewEvent)
  assert.match(second.failureEvidence?.summary ?? '', /npm test 仍有 1 个失败/)

  const text = formatHandoff(second)
  assert.match(text, /## 未解决问题/)
  assert.match(text, /### 未通过的角色验收/)
  assert.match(text, /代码审查（review）/)
  assert.match(text, /npm test 失败/)
  assert.match(text, /### 失败测试\/复核证据/)
  assert.match(text, new RegExp('事件 #' + reviewEvent))
  assert.match(text, /npm test 仍有 1 个失败/)
})

test('没有结构化失败证据时保持空值，不把普通工具错误当作测试失败', t => {
  const root = project()
  const wt = worktree(root, 'A-handoff-empty')
  const seeded = seed(root, wt.cwd, {taskId: 'T-empty', runId: 'R-empty', attemptId: 'A-empty',
    suffix: 'empty', base: wt.base, target: wt.target, branch: wt.branch,
    taskStatus: 'blocked', runStatus: 'failed', error: '工具异常：spawn failed'})
  const {store, task, run} = seeded
  t.after(() => store.db.close())
  store.event('run.failed', '工具异常：spawn failed', task.id, run.id, {code: 'EPIPE'})

  const pkg = handoffPackage(store, task, run, '先核对失败原因')
  assert.deepEqual(pkg.roleIssues, [])
  assert.equal(pkg.failureEvidence, null)
  assert.equal(pkg.executions.total, 1)
  assert.equal(pkg.executions.items[0].runId, run.id)
  const text = formatHandoff(pkg)
  const failureSection = text.split('### 失败测试/复核证据')[1]?.split('### 下一步')[0] ?? ''
  assert.match(failureSection, /无已登记的失败测试或复核证据/)
  assert.doesNotMatch(failureSection, /工具异常/)
  const empty = store.handoffEvidence('T-no-such-task')
  assert.equal(empty.executions.total, 0)
  assert.deepEqual(empty.roleIssues, [])
  assert.equal(empty.failureEvidence, null)
})

test('交接文本超限时先保留目标、验收条件和未解决问题，再裁日志与差异', () => {
  const pkg = {
    taskId: 'T-big',
    sourceRunId: 'R-big',
    title: '大交接',
    goal: '原始目标标记',
    acceptance: '原始验收标记',
    profile: {id: 'dsh'},
    sessionId: 'session-big',
    worktree: null,
    gitStatus: {branch: 'ao/big', head: 'h', base: 'b', target: 't', clean: false,
      status: '状态'.repeat(2000), changedFiles: 1, error: ''},
    changes: {stat: '统计'.repeat(3000), files: [], diff: '差异'.repeat(8000), truncated: true, error: ''},
    result: '旧结果标记' + 'r'.repeat(HANDOFF_LIMITS.result),
    error: '错误'.repeat(1000),
    next: '继续修复失败测试',
    referencePaths: ['src/run-transitions.ts'],
    executions: {initialRunId: 'R-big', latestRunId: 'R-big', total: 1, omitted: 0,
      items: [{runId: 'R-big', status: 'failed', startedAt: '', previousRunId: null, sourceMissing: false}]},
    roleIssues: [{roleId: 'review', decision: 'changes', runId: 'R-big', childTaskId: 'T-role',
      childRunId: 'R-role', revision: 'head/tree', points: ['失败测试要点标记'], eventSeq: 21}],
    failureEvidence: {kind: 'review', summary: '失败证据摘要标记', eventSeq: 22, at: '', roleId: ''}
  }
  const text = formatHandoff(pkg)
  assert.ok(text.length <= HANDOFF_LIMITS.text)
  assert.match(text, /原始目标标记/)
  assert.match(text, /原始验收标记/)
  assert.match(text, /## 未解决问题/)
  assert.match(text, /失败测试要点标记/)
  assert.match(text, /失败证据摘要标记/)
  assert.match(text, /继续修复失败测试/)
  assert.match(text, /裁掉部分日志与差异/)
  assert.equal(text.match(/失败证据摘要标记/g)?.length, 1)
})
