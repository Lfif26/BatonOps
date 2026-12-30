import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { Core } from '../src/core.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { checkedCommand } from './bridge.mjs'

const source = await readFile(new URL('profiles.js', import.meta.url), 'utf8')

function load() {
  const window = {}
  vm.runInNewContext(source, {window, console})
  return window.boardProfiles
}

const ui = load()
const plain = value => JSON.parse(JSON.stringify(value))
const state = ui.sanitizeState({
  roles: [
    {id: 'worker', title: '开发 Worker', prompt: '开发提示', revision: 2},
    {id: 'docs', title: '文档 Agent', prompt: '文档提示', revision: 1}
  ],
  rules: [
    {id: 'r-docs', name: '文档关键词', keywords: ['README', '文档'], profileId: 'dsh-docs', enabled: true, priority: 5},
    {id: 'r-worker', name: '开发角色', roleId: 'worker', profileId: 'dsh-worker', enabled: true, priority: 0},
    {id: 'r-readonly', name: '只读关键词', keywords: ['只读'], profileId: 'readonly', enabled: true, priority: 1}
  ],
  profiles: [
    {id: 'codex', name: 'Codex 默认', adapter: 'codex', revision: 3, model: 'gpt', effort: 'high', workdir: 'src'},
    {id: 'dsh-docs', name: '文档配置', adapter: 'dsh'},
    {id: 'dsh-worker', name: '开发配置', adapter: 'dsh'},
    {id: 'dsh-default', name: '默认配置', adapter: 'dsh'},
    {id: 'readonly', name: '只读复核', adapter: 'codex', permissionMode: 'read-only'}
  ],
  plugins: [
    {id: 'codex', title: 'Codex', enabled: true},
    {id: 'dsh', title: 'DSH', enabled: true}
  ],
  defaultProfileId: 'dsh-default'
})

test('面板只保留执行配置与修订的白名单字段', () => {
  const raw = ui.sanitizeState({
    roles: [{id: 'worker', title: '开发 Worker', prompt: '提示', revision: 2, apiKey: 'secret'}],
    rules: [{id: 'r1', name: '规则', keywords: ['README'], profileId: 'p', secret: 'x'}],
    history: [
      {kind: 'profile', id: 'p', revision: 2, source: '看板', profile: {id: 'p', name: 'P', workdir: 'src', apiKey: 'secret', token: 'secret'}},
      {kind: 'role', id: 'worker', revision: 2, prompt: '提示', previousPrompt: '旧提示', apiKey: 'secret'}
    ],
    profiles: [{id: 'p', name: 'P', adapter: 'codex', revision: 3, workdir: 'src', approvalsReviewer: 'auto_review', apiKey: 'secret', token: 'secret', provider: 'account'}],
    plugins: [{id: 'codex', title: 'Codex', enabled: true, secret: 'x'}],
    defaultProfileId: 'p'
  })
  assert.equal(raw.profiles[0].apiKey, undefined)
  assert.equal(raw.profiles[0].token, undefined)
  assert.equal(raw.profiles[0].provider, undefined)
  assert.equal(raw.profiles[0].revision, 3)
  assert.equal(raw.profiles[0].workdir, 'src')
  assert.equal(raw.profiles[0].approvalsReviewer, 'auto_review')
  assert.equal(raw.rules[0].secret, undefined)
  assert.equal(raw.roles[0].apiKey, undefined)
  assert.equal(raw.history[0].profile.apiKey, undefined)
  assert.equal(raw.history[0].profile.token, undefined)
  assert.equal(raw.history[0].profile.workdir, 'src')
  assert.equal(raw.history[1].prompt, '提示')
  assert.equal(raw.history[1].previousPrompt, '旧提示')
  assert.equal(raw.defaultProfileId, 'p')
  assert.equal(raw.history[1].apiKey, undefined)
})

test('预览按标题、角色、默认路由和手动覆盖给出原因', () => {
  let result = ui.recommend(state, {title: '更新 README 文档', roleId: 'worker', defaultProfileId: 'dsh-default'})
  assert.equal(result.profileId, 'dsh-docs')
  assert.match(result.reason, /文档关键词/)
  assert.match(result.reason, /README/)
  result = ui.recommend(state, {title: '实现接口', roleId: 'worker', defaultProfileId: 'dsh-default'})
  assert.equal(result.profileId, 'dsh-worker')
  assert.match(result.reason, /开发 Worker/)
  result = ui.recommend(state, {title: '整理计划', roleId: 'docs', defaultProfileId: 'dsh-default'})
  assert.equal(result.profileId, 'dsh-default')
  assert.match(result.reason, /默认执行配置/)
  result = ui.recommend(state, {title: '整理计划', roleId: 'docs', defaultProfileId: 'dsh-default', overrideProfileId: 'codex'})
  assert.equal(result.profileId, 'codex')
  assert.match(result.reason, /手动覆盖/)
  assert.throws(() => ui.recommend(state, {title: 'x', overrideProfileId: 'ghost'}), /手动指定/)
})

test('预览会跳过未启用配置并正确处理空列表', () => {
  const disabled = ui.sanitizeState({
    roles: state.roles,
    rules: state.rules,
    profiles: state.profiles,
    plugins: [{id: 'codex', enabled: false}, {id: 'dsh', enabled: true}],
    defaultProfileId: 'dsh-default'
  })
  const result = ui.recommend(disabled, {title: '只读复核', roleId: 'docs', defaultProfileId: 'dsh-default'})
  assert.equal(result.profileId, 'dsh-default')
  assert.match(result.reason, /不可用/)
  const empty = ui.recommend(ui.sanitizeState({}), {title: '无配置', roleId: 'worker'})
  assert.equal(empty.profileId, null)
  assert.match(empty.reason, /没有已启用/)
  assert.deepEqual(ui.enabledProfiles(disabled).map(profile => profile.id), ['dsh-docs', 'dsh-worker', 'dsh-default'])
})

test('新建和复制使用零修订，编辑携带当前修订', () => {
  const profile = state.profiles.find(item => item.id === 'codex')
  const edit = ui.profileDraft(profile, 'edit', state)
  assert.equal(edit.id, 'codex')
  assert.equal(edit.expectedRevision, 3)
  const copy = ui.profileDraft(profile, 'copy', state, {id: 'codex-copy'})
  assert.equal(copy.id, 'codex-copy')
  assert.equal(copy.name, 'Codex 默认 副本')
  assert.equal(copy.workdir, 'src', '复制执行配置应保留相对工作目录')
  assert.equal(copy.expectedRevision, 0)
  const create = ui.profileDraft(null, 'create', state, {id: 'new-profile'})
  assert.equal(create.id, 'new-profile')
  assert.equal(create.name, '新执行配置')
  assert.equal(create.expectedRevision, 0)
  const withoutRevision = ui.profileDraft({id: 'legacy', name: '旧配置', adapter: 'codex'}, 'edit', state)
  assert.equal(withoutRevision.expectedRevision, undefined)
})

test('保存参数只包含执行配置白名单并保留路由修订', () => {
  const payload = ui.profilePayload({
    id: 'p', name: '配置', adapter: 'codex', expectedRevision: 2, model: 'gpt', effort: 'high',
    workdir: './src', permissionMode: 'read-only', timeoutMs: '90000', maxConcurrency: '3', roleId: 'worker',
    apiKey: 'secret', token: 'secret'
  })
  assert.deepEqual(plain(payload), {
    id: 'p', name: '配置', adapter: 'codex', source: '看板', expectedRevision: 2,
    model: 'gpt', effort: 'high', workdir: './src', roleId: 'worker', permissionMode: 'read-only',
    approvalsReviewer: 'user', timeoutMs: 90000, maxConcurrency: 3
  })
  const cleared = ui.profilePayload({id: 'p', name: '配置', adapter: 'codex'})
  assert.equal(cleared.workdir, '', '清空后应显式提交空目录，回到工作树根')
  assert.equal(cleared.approvalsReviewer, 'user', '缺省配置明确使用调度审批')
  assert.equal(ui.profilePayload({id: 'a', name: '自动审批', adapter: 'codex',
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}).approvalsReviewer, 'auto_review')
  assert.equal(ui.profilePayload({id: 'd', name: 'DSH', adapter: 'dsh',
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}).approvalsReviewer, 'user')
  assert.equal(ui.profilePayload({id: 'r', name: '只读', adapter: 'codex',
    permissionMode: 'read-only', approvalsReviewer: 'auto_review'}).approvalsReviewer, 'user')
  assert.equal(ui.supportsAutoApproval({adapter: 'codex', permissionMode: 'workspace-write'}), true)
  assert.equal(ui.supportsAutoApproval({adapter: 'codex', permissionMode: 'read-only'}), false)
  assert.equal(ui.supportsAutoApproval({adapter: 'opencodex', permissionMode: 'workspace-write'}), false)
  const routing = ui.rulesPayload([
    {id: 'r', name: '规则', roleId: 'worker', keywords: '文档, README', profileId: 'p', enabled: true, secret: 'x'}
  ], 'p', 4)
  assert.deepEqual(plain(routing.rules[0].keywords), ['文档', 'README'])
  assert.equal(routing.rules[0].secret, undefined)
  assert.equal(routing.expectedRevision, 4)
  assert.equal(routing.source, '看板')
  assert.equal(ui.routingRevision({history: [{kind: 'routing', revision: 7}]}), 7)
  assert.equal(ui.routingRevision({history: []}), 0)
})

test('ACP 自动模式在表单中独立显示，可明确切换为调度审批', () => {
  const {profiles} = ui.sanitizeState({profiles: [
    {id: 'acp-auto', name: 'ACP', adapter: 'acp', permissionMode: 'read-only', acpMode: 'auto', revision: 3},
    {id: 'acp-manual', adapter: 'acp', acpMode: 'private-native-mode'},
    {id: 'dsh', adapter: 'dsh', acpMode: 'auto'},
  ]})
  const [automatic, manual, unrelated] = profiles
  assert.equal(ui.approvalReviewer(automatic), 'acp_auto')
  assert.equal(ui.approvalReviewer(manual), 'user')
  assert.equal(manual.acpMode, undefined)
  assert.equal(unrelated.acpMode, undefined)
  const draft = ui.profileDraft(automatic, 'edit', {profiles})
  assert.equal(draft.approvalsReviewer, 'acp_auto')
  assert.equal(ui.profilePayload(draft).acpMode, 'auto')
  assert.deepEqual(plain(ui.profilePayload({...draft, permissionMode: 'workspace-write', approvalsReviewer: 'user'})), {
    id: 'acp-auto', name: 'ACP', adapter: 'acp', workdir: '', source: '看板', expectedRevision: 3,
    permissionMode: 'workspace-write', approvalsReviewer: 'user',
  })
})

test('profile.save IPC only forwards supported ACP mode values', () => {
  const save = params => checkedCommand('profile.save', {id:'p', adapter:'acp', ...params})
  assert.equal(Object.hasOwn(save({}), 'acpMode'), false)
  for (const acpMode of ['auto', 'ask', '']) assert.equal(save({acpMode}).acpMode, acpMode)
  for (const acpMode of [' AUTO ', 'default', 'custom-native-mode', null, true, {}]) {
    assert.throws(() => save({acpMode}), /acpMode/)
  }
})

test('桌面经 IPC 保存 ACP 自动模式和调度审批', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ao-desktop-acp-'))
  const root = join(directory, 'project')
  await initializePublication(root)
  const core = new Core(root)
  t.after(async () => {
    core.store.db.close()
    await rm(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
  })

  const {id} = await core.request('profile.save', {
    id: 'acp-auto', name: 'ACP', adapter: 'acp', permissionMode: 'read-only', acpMode: 'auto',
  })
  const readDraft = async () => {
    const profiles = await core.request('profiles.state')
    return ui.profileDraft(profiles.profiles.find(profile => profile.id === id), 'edit', profiles)
  }
  const save = draft => core.request('profile.save', checkedCommand('profile.save', ui.profilePayload(draft)))

  const draft = await readDraft()
  assert.equal(draft.approvalsReviewer, 'acp_auto')
  const renamed = await save({...draft, name: '已改名的 ACP'})
  assert.equal(renamed.name, '已改名的 ACP')
  assert.equal(renamed.permissionMode, 'read-only')
  assert.equal(renamed.acpMode, 'auto')

  const automatic = await readDraft()
  assert.equal(automatic.approvalsReviewer, 'acp_auto')
  const manual = await save({...automatic, permissionMode: 'workspace-write', approvalsReviewer: 'user'})
  assert.equal(manual.permissionMode, 'workspace-write')
  assert.equal(manual.approvalsReviewer, 'user')
  assert.equal(manual.acpMode, undefined)
  assert.equal((await readDraft()).approvalsReviewer, 'user')
})

test('共享预设只保留白名单字段，并保留共享修订与错误', () => {
  const raw = ui.sanitizeState({
    profiles: state.profiles,
    presets: {
      revision: 4,
      error: '共享文件不可读',
      presets: [{
        id: 'shared', name: '共享配置', adapter: 'codex', model: 'gpt', effort: 'max',
        permissionMode: 'workspace-write', approvalsReviewer: 'auto_review', timeoutMs: 90000, maxConcurrency: 2, roleId: 'worker',
        workdir: 'packages/app', revision: 3, sourceProject: '项目 A', sourceProfileId: 'source',
        bin: 'C:/Tools/dsh.exe', home: 'D:/workspace/demo', provider: 'deepseek-official', apiKey: 'secret',
        adapterFields: {agentTeams: true}
      }]
    }
  })
  assert.equal(raw.presets.length, 1)
  assert.equal(raw.presets[0].bin, undefined)
  assert.equal(raw.presets[0].home, undefined)
  assert.equal(raw.presets[0].provider, undefined)
  assert.equal(raw.presets[0].apiKey, undefined)
  assert.equal(raw.presets[0].adapterFields, undefined)
  assert.equal(raw.presets[0].model, 'gpt')
  assert.equal(raw.presets[0].approvalsReviewer, 'auto_review')
  assert.equal(ui.approvalReviewer(raw.presets[0]), 'auto_review')
  assert.equal(raw.presets[0].workdir, 'packages/app')
  assert.equal(raw.presets[0].revision, 3)
  assert.equal(raw.presetRevision, 4)
  assert.equal(raw.presetError, '共享文件不可读')
  assert.equal(raw.presets[0].sourceProject, '项目 A')
})

test('共享预设保存沿用当前修订，选用生成本地独立配置参数', () => {
  const shared = ui.sanitizeState({
    profiles: state.profiles,
    roles: state.roles,
    presets: {revision: 5, presets: [{id: 'codex', name: 'Codex 默认', adapter: 'codex', revision: 2, model: 'gpt'}]}
  })
  const profile = shared.profiles.find(item => item.id === 'codex')
  const update = ui.presetSavePayload(profile, shared)
  assert.deepEqual(plain(update), {sourceProfileId: 'codex', id: 'codex', name: 'Codex 默认', expectedRevision: 2})
  const fresh = ui.presetSavePayload({id: 'dsh-docs', name: '文档配置'}, shared)
  assert.equal(fresh.id, 'dsh-docs')
  assert.equal(fresh.expectedRevision, 0)
  const preset = shared.presets[0]
  assert.deepEqual(plain(ui.adoptionPayload(preset, shared, {id: 'mine', name: '本地'})),
    {presetId: 'codex', expectedRevision: 2, id: 'mine', name: '本地'})
  const auto = ui.adoptionPayload(preset, shared)
  assert.equal(auto.id, 'codex-2')
  assert.equal(auto.name, 'Codex 默认')
  assert.equal(ui.uniquePresetId('codex', shared), 'codex-2')
  assert.equal(ui.uniqueLocalId('dsh-docs', shared), 'dsh-docs-2')
})

test('执行配置可保存、复制和展示 Git 隔离策略，旧配置显示 inherit', () => {
  const profile = {id: 'readonly-profile', name: '只读分析', adapter: 'dsh', revision: 2,
    permissionMode: 'read-only', isolation: 'shared-readonly', workdir: 'src'}
  const copy = ui.profileDraft(profile, 'copy', state, {id: 'readonly-copy'})
  assert.equal(copy.isolation, 'shared-readonly')
  const payload = ui.profilePayload({...profile, expectedRevision: 0})
  assert.equal(payload.isolation, 'shared-readonly')
  assert.equal(payload.workdir, 'src')
  assert.equal(ui.isolationLabel('shared-readonly'), '共享只读项目根')
  assert.equal(ui.isolationLabel('worktree'), '独立 Git 工作树')
  assert.equal(ui.isolationLabel(undefined), '沿用项目策略（旧配置默认）')
  assert.equal(ui.isolationLabel('inherit'), '沿用项目策略（旧配置默认）')
  const legacy = ui.profileDraft({id: 'legacy', name: '旧配置', adapter: 'dsh'}, 'edit', state)
  assert.equal(legacy.isolation, undefined)
  const shared = ui.sanitizeState({
    profiles: state.profiles,
    presets: {revision: 1, presets: [{id: 'shared', name: '共享', adapter: 'dsh', isolation: 'shared-readonly', revision: 1}]}
  })
  assert.equal(shared.presets[0].isolation, 'shared-readonly')
})

test('按适配器聚合探测模型、现有配置与预设，不建议路径或凭据',()=>{
  const sample=ui.sanitizeState({
    plugins:[{id:'codex',models:[{id:'available-new'},'available-new','/private/path','C:/private','bad model','github_'+'pat_'+'fixture']}],
    profiles:[{id:'one',adapter:'codex',model:'vendor/known'},{id:'two',adapter:'dsh',model:'dsh-only'}],
    presets:{presets:[{id:'three',adapter:'codex',model:'preset-only'}]}
  })
  assert.deepEqual(plain(ui.profileOptions(sample,'codex')),{
    models:['available-new','vendor/known','preset-only','gpt-6.3-astra','gpt-6.2-sol'],
    efforts:['low','medium','high','xhigh','max']})
  assert.deepEqual(plain(ui.profileOptions(sample,'dsh')),{
    models:['dsh-only','deepseek-chat','deepseek-reasoner'],efforts:['none','low','high','max']})
  assert.deepEqual(plain(ui.profileOptions(sample,'claude')),{models:[],efforts:['low','medium','high']})
})
