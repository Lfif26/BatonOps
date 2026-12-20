import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  executeWorktreeCleanup, planWorktreeCleanup,
  type CleanupRun, type CleanupTask, type WorktreeCleanupPlan, type WorktreeCleanupState
} from '../src/worktree-cleanup.ts'

function git(cwd: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const result = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    windowsHide: true, encoding: 'utf8', timeout: 20_000,
    env: {...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'}
  })
  assert.equal(result.status, 0, String(result.stderr || result.error || 'Git fixture failed'))
  return String(result.stdout).trimEnd()
}

function fixture(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const area = mkdtempSync(path.join(temp, 'ao-cleanup-'))
  assert.equal(path.dirname(area), temp)
  t.after(() => rmSync(area, {recursive: true, force: true, maxRetries: 20, retryDelay: 100}))
  const root = path.join(area, '项目 Main')
  const template = path.join(area, 'template')
  mkdirSync(root)
  mkdirSync(template)
  git(root, 'init', '-q', '-b', 'main', '--template=' + template)
  git(root, 'config', 'user.name', 'Cleanup Fixture')
  git(root, 'config', 'user.email', 'cleanup@example.invalid')
  mkdirSync(path.join(root, '.ao', 'worktrees'), {recursive: true})
  writeFileSync(path.join(root, 'readme.txt'), 'base\n')
  writeFileSync(path.join(root, '.gitignore'), '/.ao/\n/.local/\n')
  git(root, 'add', '--', 'readme.txt', '.gitignore')
  git(root, 'commit', '-qm', 'base')

  const tasks: CleanupTask[] = []
  const runs: CleanupRun[] = []
  const archivedDeliveries: {taskId: string; runId: string; head: string}[] = []
  const protectedPaths: {path: string; reason: string}[] = []
  const snapshot: WorktreeCleanupState = {tasks, runs, archivedDeliveries, protectedPaths}
  const options = {root, readState: () => snapshot}

  function add(name: string, settings: {
    outside?: boolean; branch?: string; task?: string; run?: string; owned?: boolean; sessionId?: string | null
  } = {}) {
    const target = settings.outside ? path.join(area, name) : path.join(root, '.ao', 'worktrees', name)
    const branch = settings.branch ?? 'ao/' + name.toLowerCase()
    git(root, 'worktree', 'add', '-q', '-b', branch, '--', target, 'main')
    const task: CleanupTask = {id: 'T-' + name, status: settings.task ?? 'done'}
    const run: CleanupRun = {
      id: 'R-' + name, taskId: task.id, cwd: target, status: settings.run ?? 'succeeded',
      sessionId: settings.sessionId ?? null, updatedAt: '2026-12-03T10:00:00.000Z'
    }
    if (settings.owned !== false) { tasks.push(task); runs.push(run) }
    return {target, branch, task, run}
  }

  function newHead(target: string) {
    writeFileSync(path.join(target, 'independent.txt'), 'not in main\n')
    git(target, 'add', '--', 'independent.txt')
    git(target, 'commit', '-qm', 'unmerged')
    return git(target, 'rev-parse', 'HEAD')
  }

  function plan() {
    const result = planWorktreeCleanup(options)
    assert.equal(result.ok, true, result.error)
    return result
  }

  return {area, root, options, tasks, runs, archivedDeliveries, protectedPaths, snapshot, add, newHead, plan}
}

function candidate(plan: WorktreeCleanupPlan, file: string) {
  const item = plan.candidates.find(row => path.normalize(row.path) === path.normalize(file))
  assert.ok(item, JSON.stringify(plan.protected))
  return item
}

function reason(plan: WorktreeCleanupPlan, file: string, expected: string) {
  const record = plan.protected.find(row => path.normalize(row.path) === path.normalize(file))
  assert.ok(record, JSON.stringify(plan.candidates))
  assert.ok(record.reasons.includes(expected), JSON.stringify(record))
}

test('mixed worktrees: candidates require known terminal owners and clean managed Git state', t => {
  const f = fixture(t)
  const done = f.add('A-done-1')
  const cancelled = f.add('A-cancelled-2', {task: 'cancelled', run: 'cancelled'})
  const review = f.add('A-review-3', {task: 'review'})
  const running = f.add('A-running-4', {task: 'running', run: 'running'})
  const blocked = f.add('A-blocked-5', {task: 'blocked', run: 'lost', sessionId: 'still-resumable'})
  const resumable = f.add('A-resume-6', {task: 'done', run: 'quota_blocked', sessionId: 'recoverable'})
  const dirty = f.add('A-dirty-7')
  writeFileSync(path.join(dirty.target, 'readme.txt'), 'changed\n')
  writeFileSync(path.join(dirty.target, '未跟踪.txt'), 'untracked\n')
  const locked = f.add('A-locked-8')
  git(f.root, 'worktree', 'lock', '--reason', '人工保留', '--', locked.target)
  const external = f.add('A-external-9', {outside: true})
  const manual = f.add('integration-p0-core')
  const unknown = f.add('A-unknown-10', {owned: false})
  const frozen = f.add('A-frozen-11')
  frozen.run.frozen = true
  const flagged = f.add('A-flagged-12')
  flagged.task.reviewRequired = true

  const p = f.plan()
  assert.deepEqual(p.candidates.map(c => c.path).sort(), [done.target, cancelled.target].sort())
  reason(p, f.root, 'primary-worktree')
  reason(p, review.target, 'task-not-terminal')
  reason(p, running.target, 'active-run')
  reason(p, blocked.target, 'task-not-terminal')
  reason(p, resumable.target, 'recoverable-run')
  reason(p, dirty.target, 'dirty-untracked-or-ignored')
  reason(p, locked.target, 'locked-or-prunable')
  reason(p, external.target, 'outside-owned-A-worktrees')
  reason(p, manual.target, 'outside-owned-A-worktrees')
  reason(p, unknown.target, 'owner-unknown-or-ambiguous')
  reason(p, frozen.target, 'manual-or-frozen')
  reason(p, flagged.target, 'review-required-or-protected')
})

test('default and explicit dry-run preserve Git and filesystem; explicit real removal is idempotent', t => {
  const f = fixture(t)
  const take = f.add('A-selected-1')
  const omitted = f.add('A-not-selected-2')
  const protectedTree = f.add('A-protected-3', {task: 'review'})
  const beforeList = git(f.root, 'worktree', 'list', '--porcelain')
  const beforeRefs = git(f.root, 'show-ref')
  const confirmed = candidate(f.plan(), take.target)
  for (const settings of [undefined, {dryRun: true}]) {
    assert.deepEqual(executeWorktreeCleanup(f.options, [confirmed], settings), [
      {id: confirmed.id, path: take.target, status: 'would_remove', reasons: []}
    ])
    assert.equal(git(f.root, 'worktree', 'list', '--porcelain'), beforeList)
    assert.equal(git(f.root, 'show-ref'), beforeRefs)
    assert.equal(existsSync(path.join(take.target, 'readme.txt')), true)
  }
  assert.throws(() => executeWorktreeCleanup(f.options, [], {dryRun: false}), /非空/)
  assert.deepEqual(executeWorktreeCleanup(f.options, [confirmed, confirmed], {dryRun: false}).map(o => o.status),
    ['skipped', 'skipped'])
  assert.equal(existsSync(take.target), true)
  assert.equal(executeWorktreeCleanup(f.options, [confirmed], {dryRun: false})[0].status, 'removed')
  assert.equal(existsSync(take.target), false)
  assert.equal(existsSync(omitted.target), true)
  assert.equal(existsSync(protectedTree.target), true)
  assert.equal(git(f.root, 'show-ref'), beforeRefs, 'branches are never removed')
  assert.deepEqual(executeWorktreeCleanup(f.options, [confirmed, confirmed], {dryRun: false}).map(o => o.reasons[0]), [
    'invalid-or-duplicate-confirmation', 'invalid-or-duplicate-confirmation'
  ])
})

test('TOCTOU: actual HEAD changes, new files, and new locks stop a previously confirmed candidate', t => {
  const f = fixture(t)
  const changed = f.add('A-head-1')
  const added = f.add('A-untracked-2')
  const locked = f.add('A-locked-3')
  const p = f.plan()
  const confirmations = [changed, added, locked].map(({target}) => candidate(p, target))
  f.newHead(changed.target)
  const late = path.join(added.target, 'late.txt')
  writeFileSync(late, 'do not remove\n')
  git(f.root, 'worktree', 'lock', '--', locked.target)
  const outcomes = executeWorktreeCleanup(f.options, confirmations, {dryRun: false})
  assert.deepEqual(outcomes.map(outcome => outcome.status), ['skipped', 'skipped', 'skipped'])
  assert.deepEqual(outcomes.map(outcome => outcome.reasons[0]), [
    'unmerged-and-unarchived', 'dirty-untracked-or-ignored', 'locked-or-prunable'
  ])
  assert.equal(existsSync(late), true)
  assert.equal(existsSync(path.join(changed.target, 'independent.txt')), true)
  assert.equal(existsSync(locked.target), true)
})

test('TOCTOU: tracked HEAD drift is rejected even when committed into main and still clean', t => {
  const f = fixture(t)
  const tree = f.add('A-head-1')
  const initial = candidate(f.plan(), tree.target)
  const next = f.newHead(tree.target)
  git(f.root, 'merge', '--ff-only', next)
  assert.equal(candidate(f.plan(), tree.target).head, next)
  const result = executeWorktreeCleanup(f.options, [initial], {dryRun: false})[0]
  assert.equal(result.status, 'skipped')
  assert.deepEqual(result.reasons, ['confirmation-drift'])
  assert.equal(existsSync(tree.target), true)
})

test('TOCTOU: newly active scheduler state at the final live read fails closed', t => {
  const f = fixture(t)
  const tree = f.add('A-active-1')
  const confirmation = candidate(f.plan(), tree.target)
  let calls = 0
  const actual = executeWorktreeCleanup({
    ...f.options,
    readState: () => {
      if (++calls === 3) tree.run.status = 'waiting_input'
      return f.snapshot
    }
  }, [confirmation], {dryRun: false})[0]
  assert.equal(calls, 3)
  assert.equal(actual.status, 'skipped')
  assert.deepEqual(actual.reasons, ['active-run'])
  assert.equal(existsSync(tree.target), true)
})

test('unmerged worktree needs exact archive and loses eligibility if the archive is withdrawn', t => {
  const f = fixture(t)
  const tree = f.add('A-archive')
  const head = f.newHead(tree.target)
  f.archivedDeliveries.push({taskId: tree.task.id, runId: 'different', head})
  reason(f.plan(), tree.target, 'unmerged-and-unarchived')
  f.archivedDeliveries.push({taskId: tree.task.id, runId: tree.run.id, head})
  const confirmation = candidate(f.plan(), tree.target)
  assert.equal(confirmation.delivery, 'archived')
  f.archivedDeliveries.pop()
  const result = executeWorktreeCleanup(f.options, [confirmation], {dryRun: false})[0]
  assert.deepEqual(result.reasons, ['unmerged-and-unarchived'])
  assert.equal(existsSync(tree.target), true)
})

test('guard ignored data, hidden index entries, unrecognized branches and Git metadata redirects', t => {
  const f = fixture(t)
  const ignored = f.add('A-ignored')
  mkdirSync(path.join(ignored.target, '.local'))
  writeFileSync(path.join(ignored.target, '.local', 'cache'), 'locally valuable\n')
  const hidden = f.add('A-hidden')
  git(hidden.target, 'update-index', '--assume-unchanged', '--', 'readme.txt')
  const manual = f.add('A-manual', {branch: 'manual/keep'})
  const pointer = f.add('A-pointer')
  const moved = path.join(f.area, 'redirect-target')
  renameSync(pointer.target, moved)
  symlinkSync(moved, pointer.target, process.platform === 'win32' ? 'junction' : 'dir')
  const p = f.plan()
  assert.deepEqual(p.candidates, [])
  reason(p, ignored.target, 'dirty-untracked-or-ignored')
  reason(p, hidden.target, 'hidden-index-state')
  reason(p, manual.target, 'branch-not-managed')
  reason(p, pointer.target, 'filesystem-or-git-state-unknown')
  assert.equal(existsSync(path.join(moved, 'readme.txt')), true)
})

test('unavailable scheduler, linked root, and invalid confirmations never remove', t => {
  const f = fixture(t)
  const item = f.add('A-one')
  const valid = candidate(f.plan(), item.target)
  const offline = {...f.options, readState: () => { throw new Error('store unavailable') }}
  assert.equal(planWorktreeCleanup(offline).ok, false)
  assert.equal(planWorktreeCleanup({...f.options, root: item.target}).ok, false)
  assert.deepEqual(executeWorktreeCleanup(offline, [valid], {dryRun: false})[0].reasons, ['verification-unavailable'])
  assert.deepEqual(executeWorktreeCleanup(f.options, [{...valid, fingerprint: ''}], {dryRun: false})[0].reasons, [
    'invalid-or-duplicate-confirmation'
  ])
  assert.equal(existsSync(item.target), true)
})
