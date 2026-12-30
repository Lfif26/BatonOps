import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Registry } from '../src/registry.ts'

const roots: string[] = []

function pluginRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-registry-'))
  roots.push(root)
  return root
}

function install(root: string, id: string, manifest: unknown, entry: string, source: string) {
  const directory = path.join(root, id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(path.join(directory, 'adapter.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  writeFileSync(path.join(directory, entry), source)
}

function manifest(id: string, title = id, enabledByDefault = false, profileFields: Record<string, string> = {}, entry = 'adapter.mjs') {
  return { id, title, entry, enabledByDefault, profileFields }
}

const fixtureSource = (id: string) => `
export default {
  id: ${JSON.stringify(id)},
  title: ${JSON.stringify(id)},
  async probe() { return { available: true, capabilities: ['fixture'] } },
  async run() { return { text: ${JSON.stringify(id + '-ran')} } },
}
`

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

test('随附清单决定发现、默认开关和执行配置字段', () => {
  const registry = new Registry()

  assert.deepEqual(registry.defaults(), { acp: true, codex: true, dsh: true, opencodex: false })
  assert.equal(registry.has('codex'), true)
  assert.equal(registry.has('dsh-native'), false)
  assert.deepEqual(registry.profileFields('dsh'), { agentTeams: 'boolean' })
  assert.deepEqual(registry.profileFields('opencodex'), {
    opencodexBin: 'string',
    codexConfigProfile: 'string',
  })
  assert.equal(registry.list(registry.defaults()).find(plugin => plugin.id === 'opencodex')?.enabled, false)
})

test('新装入口可发现、显式启用、加载和执行', async () => {
  const root = pluginRoot()
  install(root, 'fourth', manifest('fourth', 'Fourth fixture', false, { trace: 'boolean', label: 'string' }), 'adapter.mjs', fixtureSource('fourth'))
  const registry = new Registry(root)

  assert.equal(registry.has('fourth'), true)
  assert.equal(registry.defaults().fourth, false)
  assert.deepEqual(registry.profileFields('fourth'), { trace: 'boolean', label: 'string' })

  const disabled = await registry.refresh([], { fourth: false })
  assert.equal(disabled[0].enabled, false)
  assert.equal(registry.modules.has('fourth'), false)

  const enabled = await registry.refresh([], { fourth: true })
  assert.equal(enabled[0].enabled, true)
  assert.equal(enabled[0].available, true)
  assert.deepEqual(enabled[0].capabilities, ['fixture'])

  const adapter = await registry.load('fourth')
  assert.equal((await adapter.run({} as any)).text, 'fourth-ran')
})

test('可选入口默认值支持同目录 TypeScript 适配器', async () => {
  const root = pluginRoot()
  install(root, 'typed', {
    id: 'typed',
    title: 'Typed fixture',
    enabledByDefault: true,
  }, 'adapter.ts', fixtureSource('typed'))
  const registry = new Registry(root)

  const listed = await registry.refresh([], registry.defaults())
  assert.equal(listed[0].available, true)
  assert.equal((await registry.load('typed')).id, 'typed')
})

test('坏清单、坏插件和无清单目录互不阻塞，关闭后不检测', async () => {
  const root = pluginRoot()
  install(root, 'good', manifest('good', 'Good fixture', true), 'adapter.mjs', fixtureSource('good'))
  install(root, 'bad-manifest', '{ not json', 'adapter.mjs', fixtureSource('bad-manifest'))
  install(root, 'bad-plugin', manifest('bad-plugin', 'Broken fixture', true), 'adapter.mjs', `throw new Error('fixture import failed')`)
  mkdirSync(path.join(root, 'bad-entry'))
  writeFileSync(path.join(root, 'bad-entry', 'adapter.json'), JSON.stringify(manifest('bad-entry', 'Missing entry', false)))
  mkdirSync(path.join(root, 'helper'))
  writeFileSync(path.join(root, 'helper', 'adapter.mjs'), fixtureSource('helper'))

  const registry = new Registry(root)
  assert.equal(registry.has('helper'), false)
  assert.equal(registry.has('bad-manifest'), true)
  assert.equal(registry.has('bad-plugin'), true)

  const enabled = registry.defaults()
  const listed = await registry.refresh([], enabled)
  const good = listed.find(plugin => plugin.id === 'good')!
  const badManifest = listed.find(plugin => plugin.id === 'bad-manifest')!
  const badPlugin = listed.find(plugin => plugin.id === 'bad-plugin')!
  const badEntry = listed.find(plugin => plugin.id === 'bad-entry')!
  assert.equal(good.available, true)
  assert.equal(badManifest.title, 'bad-manifest')
  assert.match(badManifest.message, /可关闭/)
  assert.equal(badPlugin.title, 'Broken fixture')
  assert.match(badPlugin.message, /可关闭/)
  assert.match(badEntry.message, /可关闭/)

  await registry.refresh([], { ...enabled, 'bad-manifest': false, 'bad-plugin': false })
  assert.equal(registry.health.has('bad-manifest'), false)
  assert.equal(registry.health.has('bad-plugin'), false)
  assert.equal(registry.health.get('good')?.available, true)
})

test('路径、目录标识与原型字段不会进入适配器目录', async () => {
  const root = pluginRoot()
  writeFileSync(path.join(root, 'outside.mjs'), fixtureSource('outside'))
  install(root, 'escape', manifest('escape', 'Escape fixture', true, {}, '../outside.mjs'), 'adapter.mjs', fixtureSource('escape'))
  install(root, '__proto__', manifest('__proto__', 'Prototype fixture', true), 'adapter.mjs', fixtureSource('__proto__'))
  install(root, 'proto-fields', {
    ...manifest('proto-fields', 'Prototype fields', true),
    profileFields: { '__proto__': 'boolean', constructor: 'string' },
  }, 'adapter.mjs', fixtureSource('proto-fields'))
  install(root, 'wrong-id', manifest('other', 'Wrong id fixture', true), 'adapter.mjs', fixtureSource('other'))
  install(root, 'shared', manifest('shared', 'Shared fixture', true), 'adapter.mjs', fixtureSource('shared'))
  install(root, 'shared-copy', manifest('shared', 'Duplicate fixture', true), 'adapter.mjs', fixtureSource('shared'))

  const registry = new Registry(root)
  const defaults = registry.defaults()
  assert.equal(Object.hasOwn(defaults, '__proto__'), false)
  assert.equal(registry.has('__proto__'), false)
  assert.equal(registry.has('escape'), true)
  assert.equal(registry.has('wrong-id'), true)
  assert.equal(registry.has('shared'), true)
  assert.equal(registry.has('shared-copy'), true)
  await assert.rejects(registry.load('escape'), /插件清单或入口无效/)
  await assert.rejects(registry.load('wrong-id'), /插件清单或入口无效/)
  await assert.rejects(registry.load('shared-copy'), /目录名一致/)
  assert.equal((await registry.load('shared')).id, 'shared')

  const fields = registry.profileFields('proto-fields')
  assert.equal(Object.hasOwn(fields, '__proto__'), false)
  assert.equal(Object.hasOwn(fields, 'constructor'), false)
  const listed = await registry.refresh([], { ...defaults, escape: false, 'proto-fields': false })
  assert.match(listed.find(plugin => plugin.id === 'wrong-id')?.message ?? '', /可关闭/)
  assert.equal(existsSync(path.join(root, 'outside.mjs')), true)
})
