import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { git } from '../src/git.ts'
import { listModules, saveModule } from '../src/modules.ts'
import { migrateTaskFields } from '../src/task-management.ts'
import {
  WorkflowRunner,
  type CreateWorkflowTask,
  type DispatchWorkflowTask,
  type WorkflowModule,
  type WorkflowRun
} from '../src/workflow-runner.ts'

const roots: string[] = []
const stores: Store[] = []

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-workflow-'))
  roots.push(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Workflow Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'workflow fixture\n')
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
    extra.acceptance ?? '核对结果',
    extra.profileId ?? 'dsh',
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

function run(store: Store, taskId: string, id: string, status: string,
  extra: Record<string, any> = {}) {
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
    JSON.stringify({id: extra.profileId ?? 'dsh', name: 'Fixture', adapter: 'dsh', permissionMode: 'workspace-write'}),
    null,
    extra.cwd ?? store.root,
    extra.branch ?? 'ao/' + taskId.toLowerCase(),
    extra.base ?? 'base-' + id,
    extra.target ?? 'main',
    extra.result ?? '',
    extra.error ?? null,
    extra.commitHash ?? null,
    at,
    at,
    null
  )
  return store.run(id)
}

function status(store: Store, id: string, value: string) {
  store.db.prepare('UPDATE tasks SET status=?,updatedAt=? WHERE id=?').run(value, new Date().toISOString(), id)
}

function runnerFixture(store: Store, validProfiles = ['dsh', 'reviewer'], failDispatches = 0) {
  const created: CreateWorkflowTask[] = []
  const dispatched: {taskId: string; options: DispatchWorkflowTask}[] = []
  const inherited: WorkflowRun[] = []
  const byRequest = new Map<string, string>()
  let sequence = 0
  let dispatchFailures = failDispatches

  const runner = new WorkflowRunner(store, {
    modules: () => listModules(store) as WorkflowModule[],
    validateProfile: (id) => validProfiles.includes(id),
    inheritRun: (sourceRun) => {
      inherited.push(sourceRun)
      return {
        snapshot: {
          head: 'head-' + sourceRun.id,
          tree: 'tree-' + sourceRun.id,
          clean: true
        },
        inherited: {start: 'head-' + sourceRun.id, base: sourceRun.base ?? null}
      }
    },
    createInternal: (spec) => {
      const existing = byRequest.get(spec.requestId)
      if (existing) return store.task(existing)
      const childId = 'T-child-' + (++sequence)
      created.push(spec)
      byRequest.set(spec.requestId, childId)
      task(store, childId, 'queued', {
        kind: spec.kind,
        sourceTaskId: spec.sourceTaskId,
        parentId: spec.parentId,
        profileId: spec.profileId,
        workflow: []
      })
      return store.task(childId)
    },
    dispatch: (taskId, options) => {
      if (dispatchFailures > 0) {
        dispatchFailures -= 1
        throw new Error('模拟派发失败')
      }
      dispatched.push({taskId, options})
      if (!store.task(taskId).requested) {
        store.db.prepare('UPDATE tasks SET requested=1,status=?,updatedAt=? WHERE id=?')
          .run('queued', new Date().toISOString(), taskId)
      }
      return store.task(taskId)
    }
  })

  return {runner, created, dispatched, inherited}
}

test.after(() => {
  for (const store of stores) { try { store.db.close() } catch {} }
  for (const root of roots) rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
})

test('按步骤顺序创建独立辅助工单，等待验收后才进入下一阶段', () => {
  const {store} = fixture()
  const source = task(store, 'T-source', 'review', {
    workflow: [
      {id: 'S-review', moduleId: 'review', status: 'pending', profileId: 'reviewer', prompt: '只审查当前差异'},
      {id: 'S-git', moduleId: 'git', status: 'pending'}
    ]
  })
  saveModule(store, {id: 'review', enabled: true}, (id) => id === 'dsh' || id === 'reviewer')
  saveModule(store, {id: 'git', enabled: true})
  run(store, source.id, 'R-source', 'succeeded', {result: '来源执行结论', commitHash: 'source-commit'})
  const {runner, created, dispatched, inherited} = runnerFixture(store)

  const first = runner.onReview(source.id)
  assert.equal(first.state, 'running')
  assert.equal(created.length, 1)
  assert.equal(created[0].kind, 'review')
  assert.equal(created[0].sourceTaskId, source.id)
  assert.equal(created[0].profileId, 'reviewer')
  assert.match(created[0].prompt, /只审查当前差异/)
  assert.match(created[0].prompt, /R-source/)
  assert.match(created[0].prompt, /head-R-source/)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].taskId, 'T-child-1')
  assert.equal(inherited[0].id, 'R-source')

  // 同一来源再次推进不会重复创建；工单尚未提交验收，下一步仍不可见。
  runner.onReview(source.id)
  assert.equal(created.length, 1)
  status(store, 'T-child-1', 'review')
  run(store, 'T-child-1', 'R-child-1', 'succeeded', {result: '审查通过'})
  const waiting = runner.onTaskAccepted('T-child-1')
  assert.equal(waiting?.state, 'waiting_acceptance')
  assert.equal(created.length, 1)
  assert.throws(() => runner.assertSourceAcceptable(source.id), /角色流程尚未完成/)

  // 辅助工单真正 done 后才创建第二步。
  status(store, 'T-child-1', 'done')
  runner.onTaskAccepted('T-child-1')
  assert.equal(created.length, 2)
  assert.equal(created[1].kind, 'git')
  const persisted = JSON.parse(String(store.task(source.id).workflow))
  assert.equal(persisted[0].status, 'accepted')
  assert.equal(persisted[0].childResult, '审查通过')
  assert.equal(persisted[1].status, 'queued')

  status(store, 'T-child-2', 'review')
  assert.throws(() => runner.assertSourceAcceptable(source.id), /角色流程尚未完成/)
  status(store, 'T-child-2', 'done')
  run(store, 'T-child-2', 'R-child-2', 'succeeded', {result: '集成完成', commitHash: 'child-2-commit'})
  const complete = runner.onTaskAccepted('T-child-2')
  assert.equal(complete?.state, 'complete')
  assert.equal(complete?.canAccept, true)
  assert.doesNotThrow(() => runner.assertSourceAcceptable(source.id))
})

test('步骤失败和停用都有可见状态，手工重试复用原辅助工单', () => {
  const {store} = fixture()
  saveModule(store, {id: 'docs', enabled: true, expectedRevision: 1}, () => true)
  const source = task(store, 'T-source-2', 'review', {
    workflow: [
      {id: 'S-doc', moduleId: 'docs', status: 'pending'},
      {id: 'S-git', moduleId: 'git', status: 'pending'}
    ]
  })
  run(store, source.id, 'R-source-2', 'succeeded', {result: '来源结论二'})
  const {runner, created, dispatched} = runnerFixture(store)

  runner.onReview(source.id)
  assert.equal(created.length, 1)
  status(store, 'T-child-1', 'failed')
  run(store, 'T-child-1', 'R-child-1', 'failed', {error: '文档角色失败'})
  const failed = runner.onReview(source.id)
  assert.equal(failed.state, 'blocked')
  assert.match(failed.blockedReason ?? '', /文档角色失败|辅助工单当前/)
  assert.throws(() => runner.assertSourceAcceptable(source.id), /角色流程尚未完成/)

  runner.retry(source.id, 'S-doc')
  assert.equal(created.length, 1, '重试不能重新创建辅助工单')
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[1].taskId, 'T-child-1')
  assert.equal(dispatched[1].options.retry, true)

  // 停用的后续模块不能悄悄跳过，也不能绕过来源验收。
  status(store, 'T-child-1', 'done')
  saveModule(store, {id: 'git', enabled: false, expectedRevision: 1}, (id) => id === 'dsh')
  const disabled = runner.onTaskAccepted('T-child-1')
  assert.equal(disabled?.state, 'blocked')
  assert.match(disabled?.blockedReason ?? '', /已停用/)
  assert.equal(created.length, 1)

  saveModule(store, {id: 'git', enabled: true, expectedRevision: 2}, (id) => id === 'dsh')
  runner.retry(source.id, 'S-git')
  assert.equal(created.length, 2)
  assert.equal(created[1].kind, 'git')
})

test('空计划在启用自动审查时生成一个步骤，文档里程碑与辅助角色不递归', () => {
  const {store} = fixture()
  const source = task(store, 'T-source-3', 'review')
  run(store, source.id, 'R-source-3', 'succeeded', {result: '来源结论三'})
  const {runner, created} = runnerFixture(store)

  assert.equal(runner.inspect(source.id).steps.length,0)
  saveModule(store,{id:'review',enabled:true,trigger:'auto'},()=>true)
  const view = runner.onReview(source.id)
  assert.equal(view.applicable, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].kind, 'review')
  status(store, 'T-child-1', 'done')
  runner.onTaskAccepted('T-child-1')
  assert.equal(created.length, 1)

  const auxiliary = task(store, 'T-aux', 'review', {kind: 'docs', sourceTaskId: source.id})
  run(store, auxiliary.id, 'R-aux', 'succeeded', {result: '辅助结论'})
  const before = created.length
  const nested = runner.onReview(auxiliary.id)
  assert.equal(nested.applicable, false)
  assert.equal(nested.state, 'not_applicable')
  assert.equal(created.length, before)
})

test('派发失败后手工重试复用已创建的子工单，不会生成第二张', () => {
  const {store} = fixture()
  saveModule(store, {id: 'docs', enabled: true, expectedRevision: 1}, () => true)
  const source = task(store, 'T-source-4', 'review', {
    workflow: [{id: 'S-doc', moduleId: 'docs', status: 'pending'}]
  })
  run(store, source.id, 'R-source-4', 'succeeded', {result: '来源结论四'})
  const {runner, created, dispatched} = runnerFixture(store, ['dsh'], 1)

  const failed = runner.onReview(source.id)
  assert.equal(failed.state, 'blocked')
  assert.match(failed.blockedReason ?? '', /派发失败/)
  assert.equal(created.length, 1)
  assert.equal(dispatched.length, 0)

  const retried = runner.retry(source.id, 'S-doc')
  assert.equal(retried.state, 'running')
  assert.equal(created.length, 1)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].taskId, 'T-child-1')
})
