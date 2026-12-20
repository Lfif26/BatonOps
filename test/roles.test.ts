import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { git } from '../src/git.ts'
import {
  roleState,
  saveRole,
  saveRules,
  recommendProfile,
  effectiveRole,
  roleForProfile,
  withRolePrompt,
  profileRevision,
  assertProfileRevision,
  recordProfile
} from '../src/roles.ts'

const profiles = [
  {id: 'codex', name: 'Codex 默认', adapter: 'codex', model: 'gpt-6', effort: 'high'},
  {id: 'dsh-docs', name: '文档配置', adapter: 'dsh', model: 'deepseek-flash'},
  {id: 'dsh-worker', name: '开发配置', adapter: 'dsh'},
  {id: 'dsh-default', name: '默认配置', adapter: 'dsh'},
  {id: 'readonly', name: '只读复核', adapter: 'codex', permissionMode: 'read-only'}
]
const enabled = {codex: true, dsh: true, opencodex: false}
const exists = (id: string) => profiles.some(profile => profile.id === id && enabled[profile.adapter] !== false)

function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-roles-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'AO Roles'])
  git(dir, ['config', 'user.email', 'roles@localhost'])
  writeFileSync(path.join(dir, 'README.md'), 'roles\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'baseline'])
  return dir
}

function setup(t: any) {
  const root = project()
  const store = new Store(root)
  t.after(() => store.db.close())
  return {store, root}
}

test('内置角色提供分角色提示词和独立修订', t => {
  const {store} = setup(t)
  const state = roleState(store)
  assert.deepEqual(Object.keys(state).sort(), ['history', 'roles', 'rules'])
  assert.deepEqual(state.roles.map(role => role.id), ['supervisor', 'worker', 'docs', 'review', 'git'])
  assert.deepEqual(state.rules, [])
  assert.deepEqual(state.history, [])
  const expected = {
    supervisor: '项目总控 A',
    worker: '开发 Worker',
    docs: '文档 Agent',
    review: '代码审查 Agent',
    git: 'Git 集成 Agent'
  }
  for (const [id, title] of Object.entries(expected)) {
    const role = state.roles.find(item => item.id === id)!
    assert.equal(role.title, title)
    assert.equal(role.revision, 1)
    assert.equal(role.builtin, true)
    assert.match(role.prompt, new RegExp(title))
  }
  const worker = effectiveRole(store, 'worker')
  assert.deepEqual(Object.keys(worker).sort(), ['id', 'prompt', 'revision'])
  assert.equal(worker.id, 'worker')
  assert.equal(worker.revision, 1)
  assert.deepEqual(effectiveRole(store, ''), worker)
  assert.deepEqual(effectiveRole(store, 'docs'), {id: 'docs', prompt: state.roles[2].prompt, revision: 1})
  assert.throws(() => effectiveRole(store, 'ghost'), /未找到角色/)
  const composed = withRolePrompt(store, 'git', '请检查合并')
  assert.ok(composed.startsWith(effectiveRole(store, 'git').prompt))
  assert.ok(composed.endsWith('请检查合并'))
  assert.deepEqual(roleForProfile(store, {id: 'p'}), worker)
  assert.deepEqual(roleForProfile(store, {id: 'p', roleId: 'review'}), effectiveRole(store, 'review'))
})

test('保存角色提示词增加修订并保留来源、旧提示词和自定义角色', t => {
  const {store, root} = setup(t)
  const original = roleState(store).roles.find(role => role.id === 'worker')!.prompt
  const first = saveRole(store, {id: 'worker', prompt: '第二版 Worker 提示', expectedRevision: 1, source: '看板'})
  assert.deepEqual(first, {id: 'worker', prompt: '第二版 Worker 提示', revision: 2})
  const afterFirst = roleState(store)
  assert.equal(afterFirst.roles.find(role => role.id === 'worker')!.revision, 2)
  assert.equal(afterFirst.roles.find(role => role.id === 'supervisor')!.revision, 1)
  assert.equal(afterFirst.history.length, 1)
  assert.equal(afterFirst.history[0].kind, 'role')
  assert.equal(afterFirst.history[0].revision, 2)
  assert.equal(afterFirst.history[0].previousRevision, 1)
  assert.equal(afterFirst.history[0].source, '看板')
  assert.equal(afterFirst.history[0].previousPrompt, original)
  assert.throws(() => saveRole(store, {id: 'worker', prompt: '过期提交', expectedRevision: 1, source: '看板'}),
    /版本已变化/)
  const second = saveRole(store, {id: 'worker', prompt: '第三版 Worker 提示', expectedRevision: 2, source: '总控'})
  assert.equal(second.revision, 3)
  assert.equal(roleState(store).history[0].revision, 3)
  assert.equal(roleState(store).history[0].source, '总控')
  assert.throws(() => saveRole(store, {id: 'BAD ID', prompt: 'x'}), /角色 ID/)
  assert.throws(() => saveRole(store, {id: 'worker', prompt: '   '}), /提示词/)
  assert.deepEqual(saveRole(store, {id: 'tester', title: '测试角色', prompt: '测试提示词', source: '总控'}),
    {id: 'tester', prompt: '测试提示词', revision: 1})
  assert.equal(roleState(store).roles.at(-1)!.id, 'tester')
  const reopened = new Store(root)
  try {
    assert.equal(roleState(reopened).roles.find(role => role.id === 'worker')!.revision, 3)
    assert.equal(effectiveRole(reopened, 'tester').prompt, '测试提示词')
  } finally {
    reopened.db.close()
  }
})

test('保存路由规则校验已启用配置、默认路由和修订来源', t => {
  const {store} = setup(t)
  const first = saveRules(store, {
    rules: [{id: 'r-docs', name: '文档关键词', keywords: ['README', '文档'], profileId: 'dsh-docs', enabled: true, priority: 5}],
    defaultProfileId: 'dsh-default',
    expectedRevision: 0,
    source: '看板'
  }, exists)
  assert.equal(first.revision, 1)
  assert.equal(first.defaultProfileId, 'dsh-default')
  assert.equal(store.get('defaultProfileId'), 'dsh-default')
  assert.equal(roleState(store).rules.length, 1)
  assert.deepEqual(roleState(store).rules[0].keywords, ['README', '文档'])
  assert.equal(roleState(store).history[0].kind, 'routing')
  assert.equal(roleState(store).history[0].revision, 1)
  const second = saveRules(store, {
    rules: [{id: 'r-worker', name: '开发角色', roleId: 'worker', profileId: 'dsh-worker'}],
    defaultProfileId: 'dsh-default',
    expectedRevision: 1,
    source: '总控'
  }, exists)
  assert.equal(second.revision, 2)
  assert.equal(roleState(store).history[0].revision, 2)
  assert.equal(roleState(store).history[0].source, '总控')
  assert.throws(() => saveRules(store, {rules: [], expectedRevision: 1}, exists), /版本已变化/)
  assert.throws(() => saveRules(store, {
    rules: [{roleId: 'worker', profileId: 'ghost'}], expectedRevision: 2
  }, exists), /不存在或未启用/)
  assert.throws(() => saveRules(store, {
    rules: [{roleId: 'ghost-role', profileId: 'codex'}], expectedRevision: 2
  }, exists), /未知角色/)
  assert.throws(() => saveRules(store, {
    rules: [{profileId: 'codex'}], expectedRevision: 2
  }, exists), /角色或标题关键词/)
  assert.throws(() => saveRules(store, {
    rules: [], defaultProfileId: 'ghost', expectedRevision: 2
  }, exists), /默认执行配置/)
  assert.equal(roleState(store).rules.length, 1)
  assert.equal(roleState(store).history[0].revision, 2)
})

test('推荐按标题关键词和角色规则，并支持默认路由与手动覆盖', t => {
  const {store} = setup(t)
  saveRules(store, {
    rules: [
      {id: 'r-docs', name: '文档关键词', keywords: ['README', '文档'], profileId: 'dsh-docs'},
      {id: 'r-worker', name: '开发角色', roleId: 'worker', profileId: 'dsh-worker'}
    ],
    defaultProfileId: 'dsh-default',
    expectedRevision: 0,
    source: '看板'
  }, exists)
  const base = {defaultProfileId: 'dsh-default', profiles, enabled}
  let result = recommendProfile(store, {...base, title: '更新 README 文档', roleId: 'worker'})
  assert.equal(result.profileId, 'dsh-docs')
  assert.match(result.reason, /文档关键词/)
  assert.match(result.reason, /README/)
  result = recommendProfile(store, {...base, title: '实现接口', roleId: 'worker'})
  assert.equal(result.profileId, 'dsh-worker')
  assert.match(result.reason, /开发 Worker/)
  result = recommendProfile(store, {...base, title: '整理计划', roleId: 'supervisor'})
  assert.equal(result.profileId, 'dsh-default')
  assert.match(result.reason, /默认执行配置/)
  result = recommendProfile(store, {...base, title: '整理计划', roleId: 'supervisor', overrideProfileId: 'readonly'})
  assert.equal(result.profileId, 'readonly')
  assert.match(result.reason, /手动覆盖/)
  assert.throws(() => recommendProfile(store, {...base, overrideProfileId: 'ghost'}), /手动指定/)
  result = recommendProfile(store, {
    ...base,
    title: '临时检查',
    rules: [{name: '临时规则', keywords: ['临时'], profileId: 'codex'}]
  })
  assert.equal(result.profileId, 'codex')
  assert.match(result.reason, /临时规则/)
  saveRules(store, {
    rules: [
      {id: 'r-docs', name: '文档关键词', keywords: ['README', '文档'], profileId: 'dsh-docs'},
      {id: 'r-worker', name: '开发角色', roleId: 'worker', profileId: 'dsh-worker'},
      {id: 'r-readonly', name: '只读关键词', keywords: ['只读'], profileId: 'readonly'}
    ],
    defaultProfileId: 'dsh-default',
    expectedRevision: 1,
    source: '看板'
  }, exists)
  result = recommendProfile(store, {
    title: '只读复核',
    roleId: 'review',
    defaultProfileId: 'dsh-default',
    profiles,
    enabled: {codex: false, dsh: true}
  })
  assert.equal(result.profileId, 'dsh-default')
  assert.match(result.reason, /不可用/)
  result = recommendProfile(store, {
    title: '其他任务',
    roleId: 'supervisor',
    defaultProfileId: 'dsh-default',
    profiles,
    enabled: {codex: true, dsh: false}
  })
  assert.equal(result.profileId, 'codex')
  assert.match(result.reason, /不可用/)
  result = recommendProfile(store, {
    title: '无配置',
    roleId: 'worker',
    defaultProfileId: 'dsh-default',
    profiles: [],
    enabled: {}
  })
  assert.equal(result.profileId, null)
  assert.match(result.reason, /没有已启用/)
})

test('旧执行保存的角色快照不随之后的提示词修订变化', t => {
  const {store} = setup(t)
  saveRole(store, {id: 'worker', prompt: '第二版 Worker 提示', expectedRevision: 1, source: '看板'})
  const old = effectiveRole(store, 'worker')
  assert.deepEqual(old, {id: 'worker', prompt: '第二版 Worker 提示', revision: 2})
  saveRole(store, {id: 'worker', prompt: '第三版 Worker 提示', expectedRevision: 2, source: '总控'})
  assert.deepEqual(old, {id: 'worker', prompt: '第二版 Worker 提示', revision: 2})
  assert.deepEqual(effectiveRole(store, 'worker'), {id: 'worker', prompt: '第三版 Worker 提示', revision: 3})
  const history = roleState(store).history[0]
  assert.equal(history.kind, 'role')
  assert.equal(history.revision, 3)
  assert.equal(history.prompt, '第三版 Worker 提示')
  assert.equal(history.previousPrompt, '第二版 Worker 提示')
  assert.equal(history.source, '总控')
  assert.deepEqual(roleForProfile(store, {roleId: 'worker'}), {id: 'worker', prompt: '第三版 Worker 提示', revision: 3})
})

test('执行配置修订按期望版本递增并排除账户密钥', t => {
  const {store} = setup(t)
  assert.equal(profileRevision(store, 'codex'), 0)
  assert.equal(profileRevision(store, '__proto__'), 0)
  assert.equal(assertProfileRevision(store, 'codex', 0), 0)
  assert.throws(() => assertProfileRevision(store, 'codex', 1), /版本已变化/)
  const first = recordProfile(store, {
    id: 'codex',
    expectedRevision: 0,
    source: '看板',
    profile: {
      id: 'codex',
      name: 'Codex 配置',
      adapter: 'codex',
      model: 'gpt',
      effort: 'high',
      permissionMode: 'read-only',
      timeoutMs: 120000,
      maxConcurrency: 2,
      roleId: 'review',
      apiKey: 'secret',
      token: 'secret-token',
      authorization: 'Bearer secret',
      nested: {password: 'secret'}
    }
  })
  assert.equal(first, 1)
  assert.equal(profileRevision(store, 'codex'), 1)
  assert.throws(() => recordProfile(store, {
    id: 'codex', expectedRevision: 0, source: '看板', profile: {id: 'codex', name: '过期'}
  }), /版本已变化/)
  const second = recordProfile(store, {
    id: 'codex',
    expectedRevision: 1,
    source: '总控',
    profile: {id: 'codex', name: 'Codex 配置 2', adapter: 'codex', model: 'gpt', roleId: 'supervisor', apiKey: 'secret'}
  })
  assert.equal(second, 2)
  assert.equal(profileRevision(store, 'codex'), 2)
  const entry = roleState(store).history.find(item => item.kind === 'profile' && item.revision === 2)!
  assert.equal(entry.source, '总控')
  assert.equal(entry.profile.name, 'Codex 配置 2')
  assert.equal(entry.profile.roleId, 'supervisor')
  assert.equal(entry.profile.timeoutMs, undefined)
  assert.equal(entry.profile.apiKey, undefined)
  assert.equal(entry.profile.token, undefined)
  assert.equal(entry.profile.authorization, undefined)
  assert.equal(entry.profile.nested, undefined)
  assert.throws(() => recordProfile(store, {id: '__proto__', profile: {}}), /执行配置 ID/)
})
