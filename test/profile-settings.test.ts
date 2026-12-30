import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { modelTypoWarning, portableProfile, publicProfile, saveExecutionProfile } from '../src/profile-settings.ts'
import { normalizePreset } from '../src/global-presets.ts'

function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-profile-settings-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'AO Fixture'])
  git(dir, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(dir, 'README.md'), 'test\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'baseline'])
  return dir
}

test('审批方式仅允许原生 Codex 工作区配置，旧配置保持默认调度审批', async t => {
  const core = new Core(project(), new Registry())
  t.after(() => core.store.db.close())

  const saved = await core.request('profile.save', {id: 'codex-auto', name: 'Codex 自动审批', adapter: 'codex',
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'})
  assert.equal(saved.approvalsReviewer, 'auto_review')
  const state = await core.request('profiles.state', {})
  assert.equal(state.profiles.find((profile: any) => profile.id === 'codex-auto')?.approvalsReviewer, 'auto_review')

  const legacy = await core.request('profile.save', {id: 'codex-legacy', name: '旧 Codex 配置', adapter: 'codex',
    permissionMode: 'workspace-write'})
  assert.equal(legacy.approvalsReviewer, undefined)
  assert.equal(core.profile('codex-legacy').approvalsReviewer, undefined)

  await assert.rejects(core.request('profile.save', {id: 'dsh-auto', name: 'DSH 自动审批', adapter: 'dsh',
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}), /仅原生 Codex 的工作区修改配置/)
  await assert.rejects(core.request('profile.save', {id: 'codex-readonly-auto', name: '只读自动审批', adapter: 'codex',
    permissionMode: 'read-only', approvalsReviewer: 'auto_review'}), /仅原生 Codex 的工作区修改配置/)
  await assert.rejects(core.request('profile.save', {id: 'codex-invalid', name: '无效审批', adapter: 'codex',
    permissionMode: 'workspace-write', approvalsReviewer: 'guardian_subagent'}), /不支持的审批方式/)

  await core.request('project.settings', {permissionMode: 'read-only'})
  assert.deepEqual({permissionMode: core.profile('codex-auto').permissionMode,
    approvalsReviewer: core.profile('codex-auto').approvalsReviewer}, {permissionMode: 'read-only', approvalsReviewer: 'user'})
  const stored = await core.request('profiles.state', {})
  assert.equal(stored.profiles.find((profile: any) => profile.id === 'codex-auto')?.approvalsReviewer, 'auto_review',
    '项目上限只在有效配置上回退，不改写已保存配置')
})

test('ACP 自动模式公开可见，保存调度审批时清除继承的自动模式', async t => {
  const core = new Core(project(), new Registry())
  t.after(() => core.store.db.close())
  const saved = await core.request('profile.save', {
    id: 'acp-auto', name: 'ACP 自动模式', adapter: 'acp', permissionMode: 'read-only',
    approvalsReviewer: 'user', acpMode: ' AUTO ', acpArgs: '[]',
  })
  const visible = (await core.request('profiles.state')).profiles.find(profile => profile.id === saved.id)
  assert.equal(visible.acpMode, 'auto')
  assert.equal(visible.permissionMode, 'read-only')
  assert.equal(visible.approvalsReviewer, undefined)
  assert.equal(visible.acpArgs, undefined)

  const rename = await core.request('profile.save', {id: saved.id, name: 'ACP 自动模式改名', expectedRevision: saved.revision})
  assert.equal(publicProfile(rename).acpMode, 'auto')
  const manual = await core.request('profile.save', {
    id: saved.id, expectedRevision: rename.revision, permissionMode: 'workspace-write', approvalsReviewer: 'user',
  })
  assert.equal(manual.approvalsReviewer, 'user')
  assert.equal(core.profile(saved.id).acpMode, undefined)
  assert.equal(publicProfile(manual).acpMode, undefined)

  const explicit = await core.request('profile.save', {
    id: saved.id, expectedRevision: manual.revision, approvalsReviewer: 'user', acpMode: 'auto',
  })
  assert.equal(explicit.acpMode, 'auto')
  assert.equal(publicProfile(explicit).approvalsReviewer, undefined)
  assert.equal(publicProfile({...explicit, acpMode: 'custom-native-mode'}).acpMode, undefined)
})

test('共享预设保留审批方式字段', () => {
  const portable = portableProfile(new Registry(), {id: 'codex-auto', name: 'Codex 自动审批', adapter: 'codex',
    permissionMode: 'workspace-write', approvalsReviewer: 'auto_review'}, '共享 Codex 自动审批')
  assert.equal(portable.approvalsReviewer, 'auto_review')
  assert.equal(portable.adapter, 'codex')
  assert.equal(normalizePreset({...portable, id: 'codex-auto-shared', revision: 1, updatedAt: ''})?.approvalsReviewer, 'auto_review')
  assert.equal(normalizePreset({id: 'dsh', name: 'DSH', adapter: 'dsh', permissionMode: 'workspace-write',
    approvalsReviewer: 'auto_review'})?.approvalsReviewer, undefined)
  assert.equal(normalizePreset({id: 'readonly', name: '只读', adapter: 'codex', permissionMode: 'read-only',
    approvalsReviewer: 'auto_review'})?.approvalsReviewer, undefined)
})

test('保存执行配置时规范化 provider/model 首尾空白并清除空字符串', async t => {
  const core = new Core(project(), new Registry())
  t.after(() => core.store.db.close())
  const trimmed = await core.request('profile.save', {
    id: 'codex-padded', name: '去空格测试', adapter: 'codex',
    provider: ' openai ', model: ' gpt-6.3-astra ', effort: ' max ', permissionMode: 'workspace-write'
  })
  assert.equal(trimmed.provider, 'openai')
  assert.equal(trimmed.model, 'gpt-6.3-astra')
  assert.equal(trimmed.effort, 'max')
  const cleared = await core.request('profile.save', {
    id: 'codex-padded', name: '去空格测试', adapter: 'codex',
    provider: '   ', model: 'gpt-6.3-astra', permissionMode: 'workspace-write', expectedRevision: trimmed.revision
  })
  assert.equal(cleared.provider, undefined)
  assert.equal(core.profile('codex-padded').provider, undefined)
})

test('provider 标识在保存、公开与可移植投影中一致，非法值不写入或回显', t => {
  const registry = new Registry()
  const core = new Core(project(), registry)
  t.after(() => core.store.db.close())
  const source = {id:'portable-id', name:'可移植标识', adapter:'opencodex', bin:'C:/fixture/run',
    home:'C:/fixture/user', codexConfigProfile:'fixture-private', opencodexBin:'private-bin',
    apiKey:'fixture-key', token:'fixture-token', cookie:'fixture-cookie', account:'fixture-account'}
  for (const id of ['openai','deepseek-account','deepseek-official','personal-native','Local.v2_1','z'.repeat(80)]) {
    const input = {...source, provider:'  '+id+' '}
    const saved = saveExecutionProfile(core.store,registry,input)
    assert.equal(saved.provider,id)
    for (const view of [publicProfile(input),portableProfile(registry,input,source.name)]) {
      assert.equal(view.provider,id)
      for (const key of ['bin','home','codexConfigProfile','opencodexBin','apiKey','token','cookie','account'])
        assert.ok(!Object.hasOwn(view,key),key)
    }
  }
  const before = core.store.profiles().find(p=>p.id===source.id)
  for (const provider of [null,42,false,{},'C:\\fixture','/tmp/fixture','../foo','https://fixture.invalid',
    'name=value','name@host','open ai','a\nb','openai\n','a\tb','a\x00b','a\x7fb','_local','a'.repeat(81),
    ['sk','fixture-only'].join('-'),'ao_sup_'+'0'.repeat(64)]) {
    const input = {...source,provider}
    assert.throws(()=>saveExecutionProfile(core.store,registry,input),/provider 标识无效/)
    assert.throws(()=>portableProfile(registry,input,source.name),/provider 标识无效/)
    assert.ok(!Object.hasOwn(publicProfile(input),'provider'))
  }
  assert.deepEqual(core.store.profiles().find(p=>p.id===source.id),before)
  for (const provider of ['', '  ', '\t\n']) {
    const input = {...source,provider}
    for (const view of [saveExecutionProfile(core.store,registry,input),publicProfile(input),portableProfile(registry,input,source.name)])
      assert.ok(!Object.hasOwn(view,'provider'))
  }
})

test('GA-UX 模型拼写只做温和建议，不限定模型目录', () => {
  assert.match(modelTypoWarning('dsh','deepseel-v4')!, /deepseek-v4/)
  assert.match(modelTypoWarning('codex','gpt-6.3-atsra')!, /gpt-6\.3-astra/)
  assert.match(modelTypoWarning('custom','claue-5')!, /claude-5/)
  for (const name of ['deepseek-v4','gpt-6.3-astra','claude-future','custom-x',''])
    assert.equal(modelTypoWarning('new-provider',name),null)
})
