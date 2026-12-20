import childProcess, { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { loadMilestones, milestoneSignature, MILESTONE_PLAN_PATH } from '../src/milestones.ts'
import { MILESTONE_EVIDENCE_PATH, type MilestoneEvidenceV1 } from '../src/milestone-evidence.ts'

const done = [{id: 'T-worker', status: 'done'}, {id: 'T-review', status: 'done'}]
const unknownCommit = '0'.repeat(40)

function project(t: TestContext, status = '进行中') {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-milestone-evidence-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const plan = path.join(root, MILESTONE_PLAN_PATH)
  mkdirSync(path.dirname(plan))
  writeFileSync(plan, [
    '## 里程碑进度',
    '',
    '当前优先 M07',
    '',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| M06 | 旧里程碑 | 已验收 | 旧证据 | — | T-legacy |',
    '| M07 | 交付与验收 | ' + status + ' | 旧证据 | 复核 | T-legacy |',
  ].join('\n'), 'utf8')
  return root
}

function evidence(...commits: string[]): MilestoneEvidenceV1 {
  return {version: 1, targetBranch: 'main', milestones: {M07: {taskIds: ['T-worker', 'T-review'], commits}}}
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
}

function commit(root: string, message: string): string {
  git(root, '-c', 'user.name=AO Test', '-c', 'user.email=ao@example.test',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

test('without an explicit M07 record, keep the plan status and report its source', t => {
  const root = project(t)
  const legacy = loadMilestones(root, [...done, {id: 'T-legacy', status: 'done'}])
  assert.equal(legacy.currentId, 'M07')
  assert.equal(legacy.counts.accepted, 1)
  assert.deepEqual(legacy.stages[1].acceptance, {source: 'plan'})
  assert.deepEqual(legacy.stages[1].taskIds, ['T-legacy'])
  assert.equal(legacy.stages[1].status, '进行中')
  assert.deepEqual(loadMilestones(root, [], {evidence: {...evidence(), milestones: {}}}).stages[1].acceptance,
    {source: 'plan'})
})

test('an explicit invalid record or unfinished task suppresses Markdown acceptance without running Git', t => {
  const root = project(t, '已验收')
  const spawn = t.mock.method(childProcess, 'spawnSync', () => {
    assert.fail('incomplete evidence must not start Git')
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  const targetCommit = unknownCommit
  for (const tasks of [[done[0]], [done[0], {...done[1], status: 'review'}], [done[0], {...done[1], status: ['done']}]]) {
    const model = loadMilestones(root, tasks, {evidence: evidence(unknownCommit), targetCommit})
    assert.equal(model.stages[1].status, '待验收')
    assert.deepEqual(model.stages[1].acceptance, {
      source: 'evidence', result: 'tasks-not-done', commits: [unknownCommit],
    })
    assert.equal(model.counts.accepted, 1)
  }

  for (const invalid of [evidence(), evidence('HEAD'), {...evidence(unknownCommit), version: 2},
    ...['HEAD', '@{-1}', '../main', 'refs/tags/main', 'main.lock', 'line\nbreak'].map(targetBranch =>
      ({...evidence(unknownCommit), targetBranch})), null]) {
    const model = loadMilestones(root, done, {evidence: invalid, targetCommit})
    assert.equal(model.stages[1].status, '待验收')
    assert.deepEqual(model.stages[1].acceptance, {source: 'evidence', result: 'invalid-record'})
  }
  assert.deepEqual(loadMilestones(root, done, {evidence: evidence(unknownCommit)}).stages[1].acceptance,
    {source: 'evidence', result: 'target-unavailable', commits: [unknownCommit]})
})

test('batch checks real commit reachability, reuses the target snapshot and invalidates on rewind', t => {
  const root = project(t)
  git(root, 'init', '-b', 'main')
  const base = commit(root, 'base')
  const integrated = commit(root, 'integrated')
  const target = commit(root, 'target HEAD')
  git(root, 'switch', '-c', 'unmerged', base)
  const unmerged = commit(root, 'unmerged')
  git(root, '-c', 'user.name=AO Test', '-c', 'user.email=ao@example.test',
    '-c', 'tag.gpgSign=false', 'tag', '-a', 'evidence-tag', '-m', 'tag', integrated)
  const tag = git(root, 'rev-parse', 'evidence-tag')
  git(root, 'switch', 'main')

  const spawn = t.mock.method(childProcess, 'spawnSync')
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  const records = evidence(integrated, base)
  records.milestones.M06 = {taskIds: ['T-worker'], commits: [base]}
  const read = (targetCommit: string, value = records, tasks = done) =>
    loadMilestones(root, {tasks}, {evidence: value, targetCommit})

  const verified = read(target)
  assert.equal(verified.counts.accepted, 2)
  assert.equal(verified.stages[1].status, '已验收')
  assert.deepEqual(verified.stages[1].taskIds, ['T-worker', 'T-review'])
  assert.deepEqual(verified.stages[1].acceptance,
    {source: 'evidence', result: 'verified', commits: [integrated, base]})
  const initialCalls = spawn.mock.callCount()
  assert.equal(initialCalls, 2, 'a cold board verifies both completed milestones in one Git batch')
  assert.equal(milestoneSignature(read(target)), milestoneSignature(verified))
  assert.equal(read(target, records, [done[0]]).counts.accepted, 1)
  assert.equal(spawn.mock.callCount(), initialCalls)

  for (const invalid of [unmerged, unknownCommit, tag]) {
    const model = read(target, evidence(integrated, invalid))
    assert.equal(model.stages[1].status, '待验收')
    assert.deepEqual(model.stages[1].acceptance,
      {source: 'evidence', result: 'commits-unreachable', commits: [integrated, invalid]})
    assert.notEqual(milestoneSignature(model), milestoneSignature(verified))
  }
  const beforeRewind = spawn.mock.callCount()

  git(root, 'reset', '--soft', base)
  const rewound = read(git(root, 'rev-parse', 'HEAD'))
  assert.equal(rewound.stages[1].status, '待验收')
  assert.equal(rewound.counts.accepted, 1)
  assert.ok(spawn.mock.callCount() > beforeRewind)

  assert.deepEqual(read(tag).stages[1].acceptance,
    {source: 'evidence', result: 'git-unavailable', commits: [integrated, base]})
  assert.equal(read(unknownCommit).stages[1].status, '待验收')
})

test('loads the manifest file and follows loose and packed main refs from a linked worktree', t => {
  const root = project(t, '已验收')
  git(root, 'init', '-b', 'main')
  const base = commit(root, 'base')
  const linked = path.join(root, 'linked')
  git(root, 'worktree', 'add', '-b', 'unrelated', linked, base)
  const unrelated = commit(linked, 'checkout-only evidence')
  mkdirSync(path.join(linked, 'docs'))
  writeFileSync(path.join(linked, MILESTONE_PLAN_PATH),
    '## 里程碑进度\n\n| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |\n' +
    '| --- | --- | --- | --- | --- | --- |\n| M07 | 交付 | 已验收 | 旧证据 | — | T-legacy |\n', 'utf8')
  const manifest = path.join(linked, MILESTONE_EVIDENCE_PATH)
  writeFileSync(manifest, JSON.stringify(evidence(unrelated)), 'utf8')
  git(root, 'switch', '--detach')
  git(root, 'pack-refs', '--all')
  const read = () => loadMilestones(linked, done).stages[0]
  const spawn = t.mock.method(childProcess, 'spawnSync')
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })

  assert.deepEqual(read().acceptance,
    {source: 'evidence', result: 'commits-unreachable', commits: [unrelated]})
  const coldCalls = spawn.mock.callCount()
  assert.equal(coldCalls, 2)
  assert.equal(read().status, '待验收')
  assert.equal(spawn.mock.callCount(), coldCalls)

  git(root, 'branch', '-f', 'main', unrelated)
  assert.equal(read().status, '已验收')
  assert.equal(spawn.mock.callCount(), coldCalls + 1)
  writeFileSync(manifest, JSON.stringify({...evidence(unrelated), targetBranch: 'Main'}), 'utf8')
  assert.equal(read().status, '待验收')
  writeFileSync(manifest, JSON.stringify(evidence(unrelated)), 'utf8')
  git(root, 'pack-refs', '--all')
  assert.equal(read().status, '已验收')
  assert.equal(spawn.mock.callCount(), coldCalls + 1)

  git(root, 'branch', '-D', 'main')
  git(root, 'tag', 'main', unrelated)
  assert.deepEqual(read().acceptance,
    {source: 'evidence', result: 'target-unavailable', commits: [unrelated]})
  assert.equal(spawn.mock.callCount(), coldCalls + 1)
  git(root, 'branch', 'main', base)
  assert.equal(read().status, '待验收')

  writeFileSync(manifest, '{broken', 'utf8')
  const invalid = read()
  assert.equal(invalid.status, '待验收')
  assert.deepEqual(invalid.acceptance, {source: 'evidence', result: 'invalid-record'})
  assert.equal(spawn.mock.callCount(), coldCalls + 1)
})
