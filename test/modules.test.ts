import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { git } from '../src/git.ts'
import {
  CORE_SERVICES,
  CUSTOM_TRIGGER_EVENTS,
  MODULE_CONFIG_KEY,
  listModules,
  saveModule
} from '../src/modules.ts'

const roots: string[] = []
const opened: Store[] = []

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-modules-'))
  roots.push(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Module Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'module fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function open(root: string) {
  const store = new Store(root)
  opened.push(store)
  return store
}

test.after(() => {
  for (const store of opened) {
    try { store.db.close() } catch {}
  }
  for (const root of roots) rmSync(root, {recursive: true, force: true})
})

const byId = (modules: ReturnType<typeof listModules>, id: string) => {
  const module = modules.find(item => item.id === id)
  assert.ok(module, '缺少模块 ' + id)
  return module
}

test('核心服务固定且不可关闭，可选模块使用固定 ID 和真实配置状态', () => {
  const store = open(project())
  const modules = listModules(store)
  const core = modules.filter(module => module.kind === 'core')
  assert.deepEqual(core.map(module => module.id), CORE_SERVICES.map(service => service.id))
  for (const service of core) {
    assert.equal(service.enabled, true)
    assert.equal(service.editable, false)
    assert.equal(service.state, 'fixed')
    assert.match(service.status, /不可关闭/)
  }

  const optional = modules.filter(module => module.kind === 'optional')
  assert.deepEqual(optional.map(module => module.id), ['routing', 'watchdog', 'git', 'docs', 'review'])
  for (const module of optional) {
    assert.deepEqual(Object.keys(module).filter(key =>
      ['id', 'title', 'enabled', 'profileId', 'prompt', 'trigger', 'revision'].includes(key)).sort(),
      ['enabled', 'id', 'profileId', 'prompt', 'revision', 'title', 'trigger'])
    assert.equal(module.profileId, '')
    assert.equal(module.revision, 1)
    assert.equal(typeof module.prompt, 'string')
    assert.ok(module.prompt.length > 0)
    assert.doesNotMatch(module.status, /运行成功|运行中/)
  }
  assert.equal(byId(modules, 'git').enabled, false)
  assert.equal(byId(modules, 'git').trigger, 'manual')
  assert.equal(byId(modules, 'docs').enabled, false)
  assert.equal(byId(modules, 'docs').trigger, 'milestone')
  for (const id of ['routing', 'docs']) assert.equal(byId(modules, id).enabled, false)
  for (const id of ['watchdog', 'review']) assert.equal(byId(modules, id).enabled, true)
  assert.equal(byId(modules, 'git').status, '已关闭')
  assert.equal(byId(modules, 'review').status, '已启用 · 按触发运行')
  assert.equal(byId(modules, 'docs').status, '已关闭')
  assert.equal(byId(modules, 'routing').status, '已关闭')
})

test('保存只更新配置与修订，并跨 Store 重启读回', () => {
  const root = project()
  const store = open(root)
  const saved = saveModule(store, {
    id: 'docs',
    expectedRevision: 1,
    enabled: true,
    profileId: 'dsh',
    prompt: '第一行角色提示\n第二行保留换行',
    trigger: {mode: 'custom', events: ['task.accepted', 'task.review', 'task.accepted']}
  }, (id: string) => id === 'dsh')
  assert.equal(saved.id, 'docs')
  assert.equal(saved.revision, 2)
  assert.equal(saved.enabled, true)
  assert.equal(saved.profileId, 'dsh')
  assert.equal(saved.prompt, '第一行角色提示\n第二行保留换行')
  assert.deepEqual(saved.trigger, {mode: 'custom', events: ['task.accepted', 'task.review']})
  assert.equal(saved.status, '已启用 · 按触发运行')

  const stored = store.get(MODULE_CONFIG_KEY)
  assert.equal(stored.docs.revision, 2)
  assert.equal(stored.docs.enabled, true)
  assert.equal(stored.git.enabled, false)

  store.db.close()
  const restarted = open(root)
  const listed = listModules(restarted)
  const docs = byId(listed, 'docs')
  assert.equal(docs.revision, 2)
  assert.equal(docs.enabled, true)
  assert.equal(docs.profileId, 'dsh')
  assert.equal(docs.prompt, '第一行角色提示\n第二行保留换行')
  assert.deepEqual(docs.trigger, {mode: 'custom', events: ['task.accepted', 'task.review']})
  assert.equal(byId(listed, 'git').revision, 1)
})

test('expectedRevision 识别并发修改，旧版本不能覆盖新设置', () => {
  const store = open(project())
  const first = saveModule(store, {id: 'review', expectedRevision: 1, enabled: true})
  assert.equal(first.revision, 2)
  const second = saveModule(store, {id: 'review', expectedRevision: 2, prompt: '更新后的审查提示'})
  assert.equal(second.revision, 3)
  assert.throws(() => saveModule(store, {id: 'review', expectedRevision: 2, enabled: false}), /版本已变化/)
  const current = byId(listModules(store), 'review')
  assert.equal(current.revision, 3)
  assert.equal(current.enabled, true)
  assert.equal(current.prompt, '更新后的审查提示')
})

test('未知模块、核心服务、执行配置、触发事件和字段都被拒绝', () => {
  const store = open(project())
  saveModule(store, {id: 'docs', expectedRevision: 1, enabled: true})
  const before = JSON.stringify(listModules(store))
  const cases: {params: any; pattern: RegExp}[] = [
    {params: {id: 'secret'}, pattern: /未知模块/},
    {params: {id: 'core.store', enabled: false}, pattern: /核心服务/},
    {params: {id: 'docs', profileId: 'ghost'}, pattern: /执行配置/},
    {params: {id: 'docs', trigger: 'hourly'}, pattern: /未知触发规则/},
    {params: {id: 'docs', trigger: {mode: 'custom', events: []}}, pattern: /至少选择/},
    {params: {id: 'docs', trigger: {mode: 'custom', events: ['unknown.event']}}, pattern: /未知触发事件/},
    {params: {id: 'docs', trigger: {mode: 'auto', events: ['task.review']}}, pattern: /只有自定义/},
    {params: {id: 'docs', trigger: {mode: 'custom', events: ['task.review'], extra: true}}, pattern: /未知触发配置字段/},
    {params: {id: 'docs', permissionMode: 'read-only'}, pattern: /未知模块配置字段/},
    {params: {id: 'docs', enabled: 'yes'}, pattern: /布尔/},
    {params: {id: 'docs', title: '改名'}, pattern: /标题固定/},
    {params: {id: 'docs', prompt: 5}, pattern: /提示词/},
    {params: {id: 'docs', expectedRevision: '1'}, pattern: /版本号/}
  ]
  for (const item of cases) assert.throws(() => saveModule(store, item.params, ['codex', 'dsh']), item.pattern)
  assert.equal(JSON.stringify(listModules(store)), before)
})

test('触发规则支持手动、里程碑、自动和受控自定义事件', () => {
  const store = open(project())
  assert.deepEqual(CUSTOM_TRIGGER_EVENTS.map(event => event.id),
    ['task.review', 'task.accepted', 'run.failed', 'run.cancelled', 'quota.blocked', 'integration.blocked'])
  let docs = byId(listModules(store), 'docs')
  for (const mode of ['manual', 'milestone', 'auto'] as const) {
    docs = saveModule(store, {id: 'docs', expectedRevision: docs.revision, trigger: mode})
    assert.equal(docs.trigger, mode)
  }
  docs = saveModule(store, {id: 'docs', expectedRevision: docs.revision, trigger: {
    mode: 'custom', events: CUSTOM_TRIGGER_EVENTS.map(event => event.id)
  }})
  assert.deepEqual(docs.trigger, {mode: 'custom', events: CUSTOM_TRIGGER_EVENTS.map(event => event.id)})
})

test('执行配置可来自函数、对象或 Store，并能清空', () => {
  const store = open(project())
  const fromList = saveModule(store, {id: 'routing', expectedRevision: 1, profileId: 'codex'}, [{id: 'codex'}])
  assert.equal(fromList.profileId, 'codex')
  const fromMap = saveModule(store, {id: 'routing', expectedRevision: 2, profileId: 'dsh'}, {dsh: true})
  assert.equal(fromMap.profileId, 'dsh')
  const fromStore = saveModule(store, {id: 'routing', expectedRevision: 3, profileId: 'codex'})
  assert.equal(fromStore.profileId, 'codex')
  const cleared = saveModule(store, {id: 'routing', expectedRevision: 4, profileId: ''})
  assert.equal(cleared.profileId, '')
  assert.throws(() => saveModule(store, {id: 'routing', expectedRevision: 5, profileId: 'ghost'}, [{id: 'codex'}]), /执行配置/)
})

test('模块配置按项目隔离，不会串到另一个项目', () => {
  const first = open(project())
  const second = open(project())
  saveModule(first, {id: 'docs', expectedRevision: 1, enabled: true})
  assert.equal(byId(listModules(first), 'docs').enabled, true)
  assert.equal(byId(listModules(second), 'docs').enabled, false)
  assert.equal(byId(listModules(second), 'docs').revision, 1)
})

test('GA-UX 老项目已保存的模块启用值和触发规则保持原样', () => {
  const store = open(project())
  const existing = {review:{enabled:false}, watchdog:{enabled:false}, git:{enabled:true,trigger:'auto'}}
  store.set(MODULE_CONFIG_KEY,existing)
  const modules = listModules(store)
  assert.equal(byId(modules,'review').enabled,false)
  assert.equal(byId(modules,'watchdog').enabled,false)
  assert.equal(byId(modules,'git').enabled,true)
  assert.equal(byId(modules,'git').trigger,'auto')
  assert.deepEqual(store.get(MODULE_CONFIG_KEY),existing)
})
