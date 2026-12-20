import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import { Store } from '../src/store.ts'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git, prepareState } from '../src/git.ts'
import { migrateTaskFields, taskDetails, saveTaskPlan, stepLocked } from '../src/task-management.ts'

function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-task-plan-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'AO Fixture'])
  git(dir, ['config', 'user.email', 'fixture@localhost'])
  return dir
}

function fixture() {
  const root = project()
  const store = new Store(root)
  migrateTaskFields(store)
  return { root, store }
}

function insertTask(store: Store, spec: any = {}) {
  const id = spec.id ?? ('T-' + Math.random().toString(36).slice(2, 10))
  store.db.prepare(`INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,revision,parentId,workflow)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, spec.title ?? id, spec.prompt ?? ('说明 ' + id), spec.acceptance ?? '验收', spec.profileId ?? 'codex',
    JSON.stringify(spec.dependencies ?? []), spec.status ?? 'queued', spec.priority ?? 0,
    spec.updatedAt ?? '2026-11-21T00:00:00.000Z', spec.revision ?? 1,
    spec.parentId ?? null, JSON.stringify(spec.workflow ?? [])
  )
  return id
}

function closeLater(t: any, holder: { store: Store }) {
  t.after(() => { try { holder.store.db.close() } catch { /* already closed */ } })
}

test('旧库迁移补齐 parentId/workflow/priority，已有工单可读且迁移可重复', (t) => {
  const root = project()
  const state = prepareState(root)
  const legacy = new DatabaseSync(path.join(state, 'state.sqlite'))
  legacy.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, acceptance TEXT NOT NULL, profileId TEXT NOT NULL, dependencies TEXT NOT NULL, status TEXT NOT NULL, requested INTEGER DEFAULT 0, updatedAt TEXT NOT NULL)')
  legacy.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,requested,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('T-old', '旧工单', '旧说明', '旧验收', 'codex', '[]', 'queued', 0, '2026-01-01T00:00:00.000Z')
  legacy.close()

  const store = new Store(root)
  closeLater(t, { store })
  const first = migrateTaskFields(store)
  assert.deepEqual([...first.added].sort(), ['parentId', 'priority', 'workflow'])
  assert.deepEqual(migrateTaskFields(store).added, [])
  const columns = store.db.prepare('PRAGMA table_info(tasks)').all().map((row: any) => row.name)
  for (const name of ['parentId', 'workflow', 'priority']) assert.ok(columns.includes(name))

  const old = store.task('T-old')
  assert.equal(old.title, '旧工单')
  const { deliveryMode, deliveryPolicyPreview, ...oldPlan } = taskDetails(store, old)
  assert.deepEqual(oldPlan, { parentId: null, workflow: [], priority: 0 })
  assert.equal(deliveryMode, null)
  assert.equal(deliveryPolicyPreview.mode, 'standard')

  store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run('not json', 'T-old')
  assert.deepEqual(taskDetails(store, store.task('T-old')).workflow, [])
  store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run(JSON.stringify({ steps: ['review', { moduleId: 'docs', status: 'done' }] }), 'T-old')
  const shape = taskDetails(store, store.task('T-old'))
  assert.deepEqual(shape.workflow.map((step: any) => step.moduleId), ['review', 'docs'])
  assert.equal(shape.workflow[1].status, 'done')
})

test('保存父子关系、优先级和有序流程，重启后仍可读取', (t) => {
  const { root, store } = fixture()
  let current = store
  closeLater(t, { get store() { return current } } as any)
  const parent = insertTask(store, { id: 'T-parent', title: '父任务' })
  const child = insertTask(store, { id: 'T-child', title: '子任务' })
  const saved = saveTaskPlan(store, {
    id: child, expectedRevision: 1, parentId: parent, priority: 7,
    workflow: [
      { id: 's1', moduleId: 'review', status: 'pending', profileId: 'codex', prompt: '先审查' },
      { id: 's2', moduleId: 'docs', status: 'pending', prompt: '再写文档' }
    ]
  }, [{ id: 'review', title: '代码审查' }, { id: 'docs', title: '文档 Agent' }])
  assert.equal(saved.parentId, parent)
  assert.equal(saved.priority, 7)
  assert.equal(saved.revision, 2)
  assert.deepEqual(saved.workflow.map((step: any) => step.id), ['s1', 's2'])

  saveTaskPlan(store, { id: child, expectedRevision: 2, priority: 9 }, [])
  const reread = taskDetails(store, store.task(child))
  assert.equal(reread.priority, 9)
  assert.equal(reread.workflow.length, 2)
  assert.equal(reread.workflow[1].prompt, '再写文档')

  current.db.close()
  current = new Store(root)
  const reopened = taskDetails(current, current.task(child))
  assert.equal(reopened.parentId, parent)
  assert.equal(reopened.priority, 9)
  assert.deepEqual(reopened.workflow.map((step: any) => step.id), ['s1', 's2'])
})

test('运行中或已完成步骤锁定，未开始步骤可以修改', (t) => {
  const { store } = fixture()
  closeLater(t, { store })
  insertTask(store, {
    id: 'T-locked',
    workflow: [
      { id: 'done', moduleId: 'review', status: 'done', prompt: '已审', result: 'ok' },
      { id: 'pending', moduleId: 'docs', status: 'pending', prompt: '待写' }
    ]
  })
  const modules = [{ id: 'review' }, { id: 'docs' }, { id: 'watchdog' }]
  const workflow = (donePrompt: string, pendingPrompt: string) => [
    { id: 'done', moduleId: 'review', status: 'done', prompt: donePrompt },
    { id: 'pending', moduleId: 'docs', status: 'pending', prompt: pendingPrompt }
  ]

  assert.throws(() => saveTaskPlan(store, { id: 'T-locked', expectedRevision: 1, workflow: workflow('篡改', '待写') }, modules), /已完成|开始/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-locked', expectedRevision: 1, workflow: [{ id: 'pending', moduleId: 'docs', status: 'pending' }] }, modules), /已完成|开始/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-locked', expectedRevision: 1, workflow: [workflow('已审', '待写')[1], workflow('已审', '待写')[0]] }, modules), /已完成|开始/)
  assert.equal(store.task('T-locked').revision, 1)

  const saved = saveTaskPlan(store, {
    id: 'T-locked', expectedRevision: 1,
    workflow: [
      { id: 'done', moduleId: 'review', status: 'done', prompt: '已审' },
      { id: 'pending', moduleId: 'docs', status: 'pending', prompt: '新提示', profileId: 'codex' }
    ]
  }, modules)
  assert.equal(saved.revision, 2)
  assert.equal(saved.workflow[0].result, 'ok')
  assert.equal(saved.workflow[1].prompt, '新提示')
  assert.equal(saved.workflow[1].profileId, 'codex')
  assert.equal(stepLocked(saved.workflow[0]), true)
  assert.equal(stepLocked(saved.workflow[1]), false)
})

test('新增步骤只接受当前注册的可配置模块，旧待执行步骤可原样保留', (t) => {
  const { store } = fixture()
  closeLater(t, { store })
  insertTask(store, { id: 'T-ghost' })
  insertTask(store, { id: 'T-core' })
  insertTask(store, { id: 'T-new' })
  insertTask(store, { id: 'T-disabled' })
  insertTask(store, { id: 'T-old', workflow: [{ id: 'legacy', moduleId: 'removed', status: 'pending', prompt: '旧提示' }] })
  const modules = [
    { id: 'review', title: '代码审查' },
    { id: 'core-service', title: '核心服务', core: true },
    { id: 'locked-service', title: '不可配置', configurable: false },
    { id: 'watchdog', title: '看门狗', enabled: false }
  ]

  assert.throws(() => saveTaskPlan(store, { id: 'T-ghost', expectedRevision: 1,
    workflow: [{ id: 'x', moduleId: 'not-registered', status: 'pending' }] }, modules), /模块/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-core', expectedRevision: 1,
    workflow: [{ id: 'x', moduleId: 'core-service', status: 'pending' }] }, modules), /模块/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-disabled', expectedRevision: 1,
    workflow: [{ id: 'x', moduleId: 'watchdog', status: 'pending' }] }, modules), /模块/)
  assert.equal(store.task('T-ghost').revision, 1)

  const created = saveTaskPlan(store, { id: 'T-new', expectedRevision: 1,
    workflow: [{ id: 'x', moduleId: 'review', status: 'pending' }] }, modules)
  assert.equal(created.workflow[0].moduleId, 'review')

  const kept = saveTaskPlan(store, { id: 'T-old', expectedRevision: 1,
    workflow: [{ id: 'legacy', moduleId: 'removed', status: 'pending', prompt: '旧提示' }] }, modules)
  assert.equal(kept.workflow[0].moduleId, 'removed')
  assert.equal(kept.workflow[0].prompt, '旧提示')
  assert.throws(() => saveTaskPlan(store, { id: 'T-old', expectedRevision: 2,
    workflow: [{ id: 'legacy', moduleId: 'removed', status: 'pending', prompt: '更新旧提示' }] }, modules), /模块/)

  const changed = saveTaskPlan(store, { id: 'T-old', expectedRevision: 2,
    workflow: [{ id: 'legacy', moduleId: 'review', status: 'pending' }] }, modules)
  assert.equal(changed.workflow[0].moduleId, 'review')

  const mapped = saveTaskPlan(store, { id: 'T-new', expectedRevision: 2,
    workflow: [{ id: 'x', moduleId: 'watchdog', status: 'pending' }] }, { review: true, watchdog: { title: '看门狗' } })
  assert.equal(mapped.workflow[0].moduleId, 'watchdog')
})

test('父任务拒绝自己、跨项目和父子环，旧孤立父链仍可改其他字段', (t) => {
  const { store } = fixture()
  closeLater(t, { store })
  insertTask(store, { id: 'T-a' })
  insertTask(store, { id: 'T-b' })
  insertTask(store, { id: 'T-c' })
  insertTask(store, { id: 'T-d', parentId: 'T-other-project' })
  insertTask(store, { id: 'T-e' })

  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, parentId: 'T-a' }, []), /自己/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, parentId: 'T-other-project' }, []), /当前项目|已删除/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-e', expectedRevision: 1, parentId: 'T-d' }, []), /其他项目|已删除/)

  const nested = saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, parentId: 'T-b' }, [])
  assert.equal(nested.parentId, 'T-b')
  assert.throws(() => saveTaskPlan(store, { id: 'T-b', expectedRevision: 1, parentId: 'T-a' }, []), /循环/)
  assert.equal(store.task('T-b').parentId, null)

  const deep = saveTaskPlan(store, { id: 'T-c', expectedRevision: 1, parentId: 'T-a' }, [])
  assert.equal(deep.parentId, 'T-a')
  const keptOrphan = saveTaskPlan(store, { id: 'T-d', expectedRevision: 1, parentId: 'T-other-project', priority: 4 }, [])
  assert.equal(keptOrphan.parentId, 'T-other-project')
  const cleared = saveTaskPlan(store, { id: 'T-a', expectedRevision: 2, parentId: null }, [])
  assert.equal(cleared.parentId, null)
})

test('过期版本被拒绝，主控事务可回滚且 saveTaskPlan 不嵌套事务', (t) => {
  const { store } = fixture()
  closeLater(t, { store })
  insertTask(store, { id: 'T-a' })
  insertTask(store, { id: 'T-b' })
  insertTask(store, { id: 'T-c' })
  const first = saveTaskPlan(store, {
    id: 'T-a', expectedRevision: 1, parentId: 'T-b', priority: 5,
    workflow: [{ id: 'p', moduleId: 'review', status: 'pending' }]
  }, [{ id: 'review' }])
  assert.equal(first.revision, 2)

  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, parentId: null, priority: 0, workflow: [] }, []), /版本/)
  const unchanged = taskDetails(store, store.task('T-a'))
  assert.equal(unchanged.parentId, 'T-b')
  assert.equal(unchanged.priority, 5)
  assert.equal(unchanged.workflow.length, 1)

  assert.throws(() => store.transaction(() => {
    saveTaskPlan(store, { id: 'T-a', expectedRevision: 2, parentId: null, priority: 1, workflow: [] }, [])
    throw new Error('boom')
  }), /boom/)
  const rolledBack = taskDetails(store, store.task('T-a'))
  assert.equal(rolledBack.parentId, 'T-b')
  assert.equal(rolledBack.priority, 5)
  assert.equal(rolledBack.workflow.length, 1)

  const next = store.transaction(() => saveTaskPlan(store, { id: 'T-a', parentId: 'T-c', priority: 2 }, []))
  assert.equal(next.parentId, 'T-c')
  assert.equal(next.priority, 2)
  assert.equal(store.task('T-a').revision, 3)
})

test('非法工作流、优先级和过期版本不会留下部分更新', (t) => {
  const { store } = fixture()
  closeLater(t, { store })
  insertTask(store, { id: 'T-a' })
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, workflow: 'not json' }, []), /JSON/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, workflow: {} }, []), /数组/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, priority: 1.5 }, []), /整数/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, priority: 'abc' }, []), /整数/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, parentId: 42 }, []), /父任务/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: '1' }, []), /expectedRevision|整数/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, workflow: [
    { id: 'same', moduleId: 'review', status: 'pending' },
    { id: 'same', moduleId: 'review', status: 'pending' }
  ] }, [{ id: 'review' }]), /重复/)
  assert.throws(() => saveTaskPlan(store, { id: 'T-a', expectedRevision: 1, workflow: [{ id: 'x', status: 'pending' }] }, [{ id: 'review' }]), /模块/)
  assert.equal(store.task('T-a').revision, 1)
  assert.equal(store.task('T-a').parentId, null)
  assert.equal(store.task('T-a').priority, 0)
})

test('旧流程形状容错读取，非法状态按已开始处理', (t) => {
  const { store } = fixture()
  closeLater(t, { store })
  insertTask(store, { id: 'T-a' })
  assert.deepEqual(taskDetails(store, { id: 'T-a', workflow: null, parentId: null, priority: 0 }).workflow, [])
  const shapes: any[] = [
    ['', []],
    ['not json', []],
    ['"text"', []],
    ['{}', []],
    [JSON.stringify({ workflow: ['review'] }), ['review']],
    [JSON.stringify([{ module: 'docs', state: 'done' }]), ['docs']]
  ]
  for (const [raw, modules] of shapes) {
    store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run(raw, 'T-a')
    assert.deepEqual(taskDetails(store, store.task('T-a')).workflow.map((step: any) => step.moduleId), modules)
  }
  store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run(JSON.stringify([{ module: 'docs', state: 'done' }]), 'T-a')
  assert.equal(stepLocked(taskDetails(store, store.task('T-a')).workflow[0]), true)
  store.db.prepare('UPDATE tasks SET workflow=? WHERE id=?').run(JSON.stringify([]), 'T-a')
  store.db.prepare("UPDATE tasks SET parentId=' T-parent ' WHERE id=?").run('T-a')
  assert.equal(taskDetails(store, store.task('T-a')).parentId, 'T-parent')
  store.db.prepare('UPDATE tasks SET priority=2.5 WHERE id=?').run('T-a')
  assert.equal(taskDetails(store, store.task('T-a')).priority, 2)
})

test('主控在同一事务里调用 task.edit 和 saveTaskPlan，回滚时两者一起撤销', async (t) => {
  const root = project()
  const core = new Core(root, new Registry())
  migrateTaskFields(core.store)
  t.after(() => { try { core.store.db.close() } catch { /* already closed */ } })
  const task = await core.request('task.create', {
    title: '原任务', prompt: '原说明', acceptance: '原验收', profileId: 'codex'
  })
  const workflow = [{ id: 'step', moduleId: 'review', status: 'pending', prompt: '审查' }]
  const saved = core.store.transaction(() => {
    ;(core as any).edit({ id: task.id, title: '事务内标题', priority: 6 })
    return saveTaskPlan(core.store, { id: task.id, parentId: null, priority: 6, workflow }, [{ id: 'review' }])
  })
  assert.equal(saved.title, '事务内标题')
  assert.equal(saved.priority, 6)
  assert.equal(saved.workflow[0].prompt, '审查')
  assert.equal(saved.revision, 3)

  assert.throws(() => core.store.transaction(() => {
    ;(core as any).edit({ id: task.id, title: '应回滚' })
    saveTaskPlan(core.store, { id: task.id, priority: 1 }, [])
    throw new Error('rollback')
  }), /rollback/)
  const kept = core.store.task(task.id)
  assert.equal(kept.title, '事务内标题')
  assert.equal(kept.priority, 6)
  assert.equal(taskDetails(core.store, kept).workflow[0].prompt, '审查')
})

// ---------------------------------------------------------------------------
// 桌面模块：在 Node vm 中加载浏览器脚本，验证实际组装、锁定和文本赋值逻辑。

const desktopSource = readFileSync(new URL('../desktop/task-management.js', import.meta.url), 'utf8')
function loadBoard(): any {
  const window: any = {}
  vm.runInNewContext(desktopSource, { window })
  return window.boardTaskManagement
}
const board = loadBoard()

class FakeNode {
  tagName: string
  ownerDocument: FakeDocument
  children: FakeNode[] = []
  attributes: Record<string, string> = {}
  className = ''
  value = ''
  checked = false
  disabled = false
  type = ''
  title = ''
  _text = ''
  options: FakeNode[] = []
  listeners: Record<string, Function[]> = {}
  parentNode: FakeNode | null = null

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
  }
  get textContent(): string {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text
  }
  set textContent(value: any) {
    this._text = value == null ? '' : String(value)
    this.children = []
  }
  append(...nodes: any[]) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node
      child.parentNode = this
      this.children.push(child)
    }
  }
  replaceChildren(...nodes: any[]) {
    this.children = []
    this._text = ''
    this.append(...nodes)
  }
  prepend(...nodes: any[]) {
    const added = nodes.map(node => typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node)
    for (const node of added) node.parentNode = this
    this.children.unshift(...added)
  }
  setAttribute(name: string, value: any) {
    this.attributes[name] = String(value)
  }
  getAttribute(name: string) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null
  }
  removeAttribute(name: string) {
    delete this.attributes[name]
  }
  addEventListener(name: string, fn: Function) {
    (this.listeners[name] ||= []).push(fn)
  }
  dispatch(name: string, event: any = {}) {
    for (const fn of this.listeners[name] || []) fn({ target: this, preventDefault() {}, ...event })
  }
  click() { this.dispatch('click') }
  add(option: FakeNode) {
    this.options.push(option)
    option.parentNode = this
    this.children.push(option)
    if (!this.value) this.value = option.value
  }
  focus() {}
  get classList() {
    const node = this
    const names = () => new Set(node.className.split(/\s+/).filter(Boolean))
    return {
      add: (...values: string[]) => { const set = names(); values.forEach(value => set.add(value)); node.className = [...set].join(' ') },
      remove: (...values: string[]) => { const set = names(); values.forEach(value => set.delete(value)); node.className = [...set].join(' ') },
      toggle: (value: string, force?: boolean) => {
        const set = names()
        const on = force === undefined ? !set.has(value) : force
        if (on) set.add(value); else set.delete(value)
        node.className = [...set].join(' ')
        return on
      },
      contains: (value: string) => names().has(value)
    }
  }
}

class FakeDocument {
  createElement(tag: string) { return new FakeNode(tag, this) }
  createTextNode(value: string) {
    const node = new FakeNode('#text', this)
    node.textContent = value
    return node
  }
}

function walk(node: FakeNode): FakeNode[] {
  return [node, ...node.children.flatMap(child => walk(child))]
}

function nodeText(node: FakeNode) {
  return walk(node).map(item => item.textContent).join('\n')
}

const waitTick = () => new Promise(resolve => setTimeout(resolve, 0))
const plain = (value: any) => JSON.parse(JSON.stringify(value))

test('桌面端读取旧流程形状并按状态锁定步骤', () => {
  const steps = board.readWorkflow({ steps: [
    { module: 'review', state: 'done' },
    'docs',
    { moduleId: 'watchdog', status: 'running' }
  ] })
  assert.deepEqual(plain(steps.map((step: any) => step.moduleId)), ['review', 'docs', 'watchdog'])
  assert.deepEqual(plain(steps.map((step: any) => step.id)), ['legacy-1', 'legacy-2', 'legacy-3'])
  assert.equal(steps[0].status, 'done')
  assert.equal(board.stepLocked(steps[0]), true)
  assert.equal(board.stepLocked(steps[1]), false)
  assert.equal(board.stepLocked(steps[2]), true)
  assert.deepEqual(plain(board.readWorkflow('bad')), [])
  assert.deepEqual(plain(board.readWorkflow({ workflow: ['review'] }).map((step: any) => step.id)), ['legacy-1'])
  assert.equal(board.statusLabel('queued'), '待派单')
  assert.equal(board.isTaskEditable('queued'), true)
  assert.equal(board.isTaskEditable('running'), false)
})

test('桌面端一次组装 task.update，保留锁定步骤并去重依赖', () => {
  const state = {
    id: 'T-1', expectedRevision: 3, parentId: null, parentKnown: true, priority: 2, priorityKnown: true,
    workflow: [
      { id: 'done', moduleId: 'review', status: 'done', prompt: '已审', result: 'ok' },
      { id: 'pending', moduleId: 'docs', status: 'pending', prompt: '旧' }
    ],
    workflowKnown: true,
    modules: [{ id: 'review', title: '审查' }, { id: 'docs', title: '文档' }, { id: 'watchdog', title: '看门狗' }],
    tasks: [
      { id: 'T-1', parentId: null },
      { id: 'T-2', parentId: 'T-1' },
      { id: 'T-3', parentId: null }
    ]
  }
  const basic = {
    title: '标题', prompt: '说明', acceptance: '验收', profileId: 'codex', priority: 1,
    parentId: null, dependencies: [], workflow: state.workflow
  }
  const payload = board.buildUpdatePayload(state, {
    ...basic, title: ' 新标题 ', prompt: ' 说明 ', acceptance: ' 验收 ', priority: '5',
    parentId: 'T-3', dependencies: ['T-2', 'T-2'],
    workflow: [
      { id: 'done', moduleId: 'review', status: 'done', prompt: '已审' },
      { id: 'pending', moduleId: 'docs', status: 'pending', prompt: '新提示' }
    ]
  })
  assert.deepEqual(plain(payload), {
    id: 'T-1', expectedRevision: 3, title: '新标题', prompt: '说明', acceptance: '验收', profileId: 'codex',
    priority: 5, parentId: 'T-3', dependencies: ['T-2'],
    workflow: [
      { id: 'done', moduleId: 'review', status: 'done', prompt: '已审', result: 'ok' },
      { id: 'pending', moduleId: 'docs', status: 'pending', prompt: '新提示', profileId: '', trigger: '' }
    ]
  })
  assert.throws(() => board.buildUpdatePayload(state, { ...basic, parentId: 'T-1' }), /自己/)
  assert.throws(() => board.buildUpdatePayload(state, { ...basic, parentId: 'T-2' }), /循环/)
  assert.throws(() => board.buildUpdatePayload(state, { ...basic, dependencies: ['T-1'] }), /依赖自己/)
  assert.throws(() => board.buildUpdatePayload(state, {
    ...basic, workflow: [{ ...state.workflow[0], prompt: '改' }, state.workflow[1]]
  }), /已完成|开始/)
  assert.throws(() => board.buildUpdatePayload(state, {
    ...basic, workflow: [state.workflow[0], { id: 'x', moduleId: 'ghost', status: 'pending' }]
  }), /模块/)
  assert.throws(() => board.buildUpdatePayload({ ...state, expectedRevision: null }, basic), /版本/)

  const removed = {
    ...state,
    workflow: [{ id: 'old', moduleId: 'removed', status: 'pending', prompt: '旧' }],
    modules: [{ id: 'review', title: '审查' }]
  }
  assert.doesNotThrow(() => board.buildUpdatePayload(removed, { ...basic, workflow: removed.workflow }))
  assert.throws(() => board.buildUpdatePayload(removed, {
    ...basic, workflow: [{ ...removed.workflow[0], prompt: '改' }]
  }), /模块/)

  const limited = board.buildUpdatePayload({
    ...state, parentKnown: false, workflowKnown: false, priorityKnown: false
  }, { ...basic, parentId: 'T-3', priority: 9 })
  assert.equal(Object.hasOwn(limited, 'parentId'), false)
  assert.equal(Object.hasOwn(limited, 'workflow'), false)
  assert.equal(Object.hasOwn(limited, 'priority'), false)
})

test('桌面编辑弹窗按修订提交，并暂停/继续派发', async () => {
  const doc = new FakeDocument()
  const calls: any[] = []
  let captured: any
  let paused = false
  const task = {
    id: 'T-1', title: '原工单', prompt: '原说明', acceptance: '原验收', status: 'queued', revision: 3,
    profileId: 'codex', dependencies: ['T-2'], parentId: null
  }
  const snapshot: any = {
    tasks: [
      task,
      { id: 'T-2', title: '前置', status: 'done', revision: 2 },
      { id: 'T-3', title: '子孙', status: 'queued', revision: 1, parentId: 'T-1' }
    ],
    profiles: [{ id: 'codex', name: 'Codex', adapter: 'codex' }, { id: 'dsh', name: 'DSH', adapter: 'dsh' }],
    plugins: [{ id: 'codex', enabled: true }, { id: 'dsh', enabled: false }],
    runs: []
  }
  const ctx: any = {
    document: doc,
    snapshot,
    openDialog(title: string, nodes: any[], submit: string, action: Function) {
      captured = { title, nodes, submit, action }
    },
    call: async (method: string, params: any) => {
      calls.push({ method, params })
      if (method === 'task.details') return {
        parentId: null, priority: 4,
        workflow: [
          { id: 'done', moduleId: 'review', status: 'done', prompt: '<img src=x onerror=alert(1)>' },
          { id: 'pending', moduleId: 'docs', status: 'pending', prompt: '旧提示' }
        ]
      }
      if (method === 'task.update') return { revision: 4, status: 'queued' }
      return true
    },
    refresh: async () => {
      if (paused) task.status = 'paused'
      else if (task.status === 'paused') task.status = 'queued'
    },
    notify: () => {}
  }

  const model = await board.openEditor(ctx, task)
  assert.match(captured.title, /编辑工单/)
  assert.equal(captured.submit, '保存')
  assert.equal(model.refs.title.value, '原工单')
  assert.equal(model.refs.priority.value, '4')
  assert.equal(model.refs.parent.value, '')
  assert.equal(model.draft.length, 2)
  assert.equal(model.draft[0].locked, true)
  assert.equal(model.draft[1].locked, false)
  assert.equal(walk(model.container).some(node => node.tagName === 'IMG'), false)
  assert.match(model.refs.workflowList.textContent, /<img src=x onerror=alert\(1\)>/)

  model.refs.title.value = '<img src=x onerror=alert(1)>'
  model.refs.prompt.value = '说明 <script>alert(1)</script>'
  model.refs.acceptance.value = '验收'
  model.refs.parent.value = 'T-2'
  const result = await model.submit()
  assert.equal(result.revision, 4)
  const update = calls.find(call => call.method === 'task.update')
  assert.ok(update)
  assert.equal(update.params.title, '<img src=x onerror=alert(1)>')
  assert.equal(update.params.prompt, '说明 <script>alert(1)</script>')
  assert.equal(update.params.parentId, 'T-2')
  assert.equal(update.params.expectedRevision, 3)
  assert.deepEqual(plain(update.params.dependencies), ['T-2'])
  assert.equal(update.params.workflow[0].prompt, '<img src=x onerror=alert(1)>')
  assert.equal(update.params.workflow[1].moduleId, 'docs')
  assert.equal(walk(model.container).some(node => node.tagName === 'IMG'), false)
  assert.equal(walk(model.container).some(node => node.tagName === 'SCRIPT'), false)

  const pause = walk(model.refs.actions).find(node => node.textContent === '暂停派发')
  assert.ok(pause)
  assert.equal(pause.getAttribute('data-board-action'), 'task.pause')
  paused = true
  pause.click()
  await waitTick()
  assert.ok(calls.some(call => call.method === 'task.pause' && call.params.id === 'T-1' && call.params.expectedRevision === 3))
  assert.ok(walk(model.refs.actions).some(node => node.textContent === '继续派发'))

  paused = false
  const resume = walk(model.refs.actions).find(node => node.textContent === '继续派发')
  assert.ok(resume)
  resume.click()
  await waitTick()
  assert.ok(calls.some(call => call.method === 'task.dispatch' && call.params.id === 'T-1'))
})

test('桌面端把暂停/继续按钮交给主控绑定时保留 data-board-action', async () => {
  const doc = new FakeDocument()
  const bound: any[] = []
  const task = { id: 'T-1', title: '绑定', prompt: '说明', acceptance: '验收', status: 'blocked', revision: 2, profileId: 'codex' }
  const ctx: any = {
    document: doc,
    snapshot: { tasks: [task], profiles: [{ id: 'codex', name: 'Codex', adapter: 'codex' }], plugins: [], runs: [] },
    bindTaskAction: (button: any, method: string, params: any) => bound.push({ button, method, params })
  }
  const model = board.createEditorModel(ctx, task, { parentId: null, workflow: [], priority: 0 }, null)
  assert.deepEqual(bound.map(item => item.method), ['task.pause', 'task.dispatch'])
  for (const item of bound) assert.equal(item.button.getAttribute('data-board-action'), item.method)
  assert.equal(bound.every(item => item.params.id === 'T-1'), true)
  assert.ok(model.nodes.length)
})

test('执行对比显示两次尝试的状态、工作树和结果', () => {
  const doc = new FakeDocument()
  let captured: any
  const task = { id: 'T-1', title: '对比' }
  const ctx: any = {
    document: doc,
    snapshot: {
      runs: [
        { id: 'R-1', taskId: 'T-1', attemptId: 'A-1', status: 'failed', startedAt: '2026-11-20T01:00:00Z', cwd: '/work/a', branch: 'ao/a', error: '失败原因', profile: { id: 'codex', name: 'Codex' } },
        { id: 'R-2', taskId: 'T-1', attemptId: 'A-2', status: 'succeeded', startedAt: '2026-11-21T01:00:00Z', cwd: '/work/b', branch: 'ao/b', result: '完成', profile: { id: 'dsh', name: 'DSH' } },
        { id: 'R-3', taskId: 'T-2', attemptId: 'A-3', status: 'done', startedAt: '2026-11-22T01:00:00Z', cwd: '/work/c', branch: 'ao/c', result: '其他工单' }
      ]
    },
    openDialog(title: string, nodes: any[]) { captured = { title, nodes } }
  }
  const model = board.openComparison(ctx, task)
  assert.match(captured.title, /执行对比/)
  assert.equal(model.compare.left.id, 'R-2')
  assert.equal(model.compare.right.id, 'R-1')
  assert.equal(model.compare.sameTree, false)
  assert.equal(model.compare.sameStatus, false)
  assert.equal(model.compare.sameResult, false)
  const text = model.container.textContent
  assert.match(text, /工作树不同/)
  assert.match(text, /失败原因/)
  assert.match(text, /完成/)
  assert.match(text, /\/work\/a/)
  assert.match(text, /\/work\/b/)
  assert.doesNotMatch(text, /其他工单/)

  model.leftSelect.value = 'R-1'
  model.leftSelect.dispatch('change')
  assert.equal(model.compare.left.id, 'R-1')
  assert.equal(model.compare.right.id, 'R-2')

  const single = board.createComparisonModel({ document: doc, snapshot: { runs: [
    { id: 'R-1', taskId: 'T-1', attemptId: 'A-1', status: 'failed', startedAt: '2026-11-20T01:00:00Z' }
  ] } }, task)
  assert.match(single.container.textContent, /只有一个执行尝试/)
})

test('桌面模块不通过 HTML 解析入口写文本', () => {
  assert.doesNotMatch(desktopSource, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
})
