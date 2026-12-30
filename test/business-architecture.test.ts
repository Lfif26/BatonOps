import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildBusinessArchitecture, type BusinessArchitectureInput } from '../src/business-architecture.ts'
import { evidenceManifest, evidenceRecord } from '../src/milestone-evidence.ts'

function git(root: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function project(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-business-architecture-'))
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}))
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'core.autocrlf', 'false')
  return root
}

function write(root: string, file: string, contents: string) {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), {recursive: true})
  writeFileSync(target, contents)
}

function commit(root: string, message: string) {
  git(root, 'add', '.')
  git(root, '-c', 'user.name=AO Test', '-c', 'user.email=ao@example.test', '-c', 'commit.gpgSign=false',
    'commit', '--allow-empty', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

test('trace configured modules through source, dependencies, tasks and accepted commits', async t => {
  const root = project(t)
  write(root, 'src/orders/main.ts', [
    '/*',
    "import { hidden } from '../支付/receipt.ts'",
    '*/',
    'import type {',
    '  Receipt,',
    "} from '../支付/receipt.ts'",
    "const lazy = import('../支付/receipt.ts')",
    'const example = `outer ${`',
    "export * from '../支付/receipt.ts'",
    '`}`',
    "const pattern = /import hidden from '..\\/支付\\/receipt.ts'/"
  ].join('\n'))
  write(root, 'src/支付/receipt.ts', "export { order } from '../orders/main'\n")
  write(root, 'src/unmapped.js', 'export const ignored = 1\n')
  write(root, 'README.md', '# Fixture\n')
  const accepted = commit(root, 'Accepted delivery')
  write(root, 'src/orders/ordinary.ts', 'export const ordinary = true\n')
  const ordinary = commit(root, 'Normal commit, with no acceptance record')
  write(root, 'src/orders/main.ts', "export * from '../unmapped.js'\n")
  write(root, 'src/orders/untracked.ts', '')
  const before = git(root, 'status', '--porcelain=v1')

  const graph = await buildBusinessArchitecture({root, config: {version: 1, modules: [
    {id: 'order', name: 'Order', paths: ['src/orders/**/*.ts'], declaredDependencies: ['payment']},
    {id: 'payment', name: 'Payment', paths: ['src/支付/'], declaredDependencies: []}
  ]}, tasks: [
    {id: 'T-delivery', title: 'Delivery', status: 'done'},
    {id: 'T-path', changedPaths: ['src\\orders\\ordinary.ts']},
    {id: 'T-label', moduleIds: ['payment']},
    {id: 'T-offsite', changedPaths: ['../src/orders/main.ts']}
  ], acceptedCommits: [{sha: accepted, taskIds: ['T-delivery']}, {sha: accepted.toUpperCase(), taskIds: ['T-delivery']}]})

  assert.equal(graph.version, 1)
  assert.equal(graph.head, ordinary)
  assert.equal(graph.source, 'config')
  assert.equal(graph.summary.evidenceStatus, 'verified')
  assert.deepEqual(graph.unmappedPaths, ['src/unmapped.js'])
  const [order, payment] = graph.modules
  assert.deepEqual(order.sourcePaths, ['src/orders/main.ts', 'src/orders/ordinary.ts'])
  assert.deepEqual(order.tasks.map(task => task.id), ['T-delivery', 'T-path'])
  assert.deepEqual(payment.tasks.map(task => task.id), ['T-delivery', 'T-label'])
  assert.deepEqual(order.tasks[0], {id: 'T-delivery', title: 'Delivery', status: 'done'})
  assert.deepEqual(order.acceptedCommits, [{sha: accepted, taskIds: ['T-delivery'], paths: ['src/orders/main.ts'], declaredModule: false}])
  assert.deepEqual(payment.acceptedCommits[0].paths, ['src/支付/receipt.ts'])
  assert.deepEqual(order.observedDependencies, [{moduleId: 'payment', evidence: [
    {path: 'src/orders/main.ts', line: 4, targetPath: 'src/支付/receipt.ts'}
  ]}])
  assert.deepEqual(graph.edges.map(({from, to, kind, undeclared, cyclic}) => ({from, to, kind, undeclared, cyclic})), [
    {from: 'order', to: 'payment', kind: 'declared', undeclared: null, cyclic: false},
    {from: 'order', to: 'payment', kind: 'observed', undeclared: false, cyclic: true},
    {from: 'payment', to: 'order', kind: 'observed', undeclared: true, cyclic: true}
  ])
  assert.equal(git(root, 'status', '--porcelain=v1'), before)
  assert.equal(readFileSync(path.join(root, 'src/orders/main.ts'), 'utf8'), "export * from '../unmapped.js'\n")
})

test('keeps JSX text out of observed dependencies and exposes incomplete observation', async t => {
  const root = project(t)
  const jsxText = ['export const example = <pre>', "import Example from '../payment/text.ts'", '</pre>'].join('\n')
  write(root, 'src/display/example.tsx', jsxText)
  write(root, 'src/display/example.jsx', jsxText)
  write(root, 'src/payment/text.ts', 'export const statement = true\n')
  write(root, 'src/service/api.ts', "export { statement } from '../payment/text.ts'\n")
  const head = commit(root, 'Add JSX documentation and a real TS dependency')
  const graph = await buildBusinessArchitecture({root, config: {version: 1, modules: [
    {id: 'display', name: 'Display', paths: ['src/display'], declaredDependencies: ['service']},
    {id: 'payment', name: 'Payment', paths: ['src/payment'], declaredDependencies: []},
    {id: 'service', name: 'Service', paths: ['src/service'], declaredDependencies: ['payment']}
  ]}, acceptedCommits: [{sha: head, taskIds: ['T-fixture']}]})

  const [display, , service] = graph.modules
  assert.deepEqual(display.sourcePaths, ['src/display/example.jsx', 'src/display/example.tsx'])
  assert.deepEqual(display.observedDependencies, [])
  assert.equal(display.evidenceStatus, 'partial')
  assert.ok(display.unknownReasons.some(reason => reason.includes('JSX/TSX')))
  assert.equal(graph.summary.evidenceStatus, 'partial')
  assert.deepEqual(graph.edges.filter(edge => edge.from === 'display').map(edge => [edge.kind, edge.to]), [
    ['declared', 'service']
  ])
  assert.deepEqual(service.observedDependencies, [{moduleId: 'payment', evidence: [
    {path: 'src/service/api.ts', line: 1, targetPath: 'src/payment/text.ts'}
  ]}])
})

test('does not infer imports from JSX in plain script extensions', async t => {
  const root = project(t)
  const fakeImport = "import Example from '../payment/text.ts'"
  write(root, 'src/display/example.js', ['export const example = <pre>', fakeImport, '</pre>'].join('\n'))
  write(root, 'src/display/fragment.mjs', ['export const example = <>', fakeImport, '</>'].join('\n'))
  write(root, 'src/display/attribute.cjs', ['module.exports = <Example text="', fakeImport, '" />'].join('\n'))
  write(root, 'src/payment/text.ts', 'export const statement = true\n')
  write(root, 'src/service/api.ts', "export { statement } from '../payment/text.ts'\n")
  write(root, 'src/service/local.js', "import { statement } from '../payment/text.ts'\n" +
    "export const example = '<pre>just a string</pre>'\n")
  const head = commit(root, 'Add JSX with plain JS extensions and genuine JS and TS imports')
  const graph = await buildBusinessArchitecture({root, config: {version: 1, modules: [
    {id: 'display', name: 'Display', paths: ['src/display'], declaredDependencies: ['payment']},
    {id: 'payment', name: 'Payment', paths: ['src/payment'], declaredDependencies: []},
    {id: 'service', name: 'Service', paths: ['src/service'], declaredDependencies: ['payment']}
  ]}, acceptedCommits: [{sha: head, taskIds: ['T-fixture']}]})

  const [display, , service] = graph.modules
  assert.deepEqual(display.observedDependencies, [])
  assert.deepEqual(display.sourcePaths, ['src/display/attribute.cjs', 'src/display/example.js', 'src/display/fragment.mjs'])
  assert.equal(display.evidenceStatus, 'partial')
  assert.ok(display.unknownReasons.some(reason => reason.includes('JS 源码') && reason.includes('不完整')))
  assert.deepEqual(graph.edges.filter(edge => edge.from === 'display').map(edge => [edge.kind, edge.to]), [
    ['declared', 'payment']
  ])
  assert.equal(service.evidenceStatus, 'verified')
  assert.deepEqual(service.observedDependencies, [{moduleId: 'payment', evidence: [
    {path: 'src/service/api.ts', line: 1, targetPath: 'src/payment/text.ts'},
    {path: 'src/service/local.js', line: 1, targetPath: 'src/payment/text.ts'}
  ]}])
})

test('reports explicit unknowns for an empty repository, missing definitions and missing evidence', async t => {
  const root = project(t)
  const empty = await buildBusinessArchitecture({root, config: {version: 1, modules: [
    {id: 'missing', name: 'Missing', paths: ['missing'], declaredDependencies: ['undefined']}
  ]}})
  assert.equal(empty.head, null)
  assert.equal(empty.summary.evidenceStatus, 'unknown')
  assert.match(empty.summary.unknownReasons[0], /HEAD/)
  assert.equal(empty.modules[0].evidenceStatus, 'unknown')
  assert.deepEqual(empty.edges, [{from: 'missing', to: 'undefined', kind: 'declared', evidence: 'unknown', undeclared: null, cyclic: false}])
  assert.ok(empty.modules[0].unknownReasons.some(reason => reason.includes('未定义')))

  write(root, 'component/main.ts', '')
  commit(root, 'Add a tracked source file')
  const fallback = await buildBusinessArchitecture({root})
  assert.equal(fallback.source, 'fallback')
  assert.deepEqual(fallback.modules, [])
  assert.deepEqual(fallback.unmappedPaths, ['component/main.ts'])
  assert.equal(fallback.summary.evidenceStatus, 'unknown')
  assert.match(fallback.summary.unknownReasons[0], /没有已声明/)

  const partial = await buildBusinessArchitecture({root, config: {version: 1, modules: [
    {id: 'component', name: 'Component', paths: ['component']}
  ]}})
  assert.equal(partial.modules[0].evidenceStatus, 'partial')
  assert.ok(partial.modules[0].unknownReasons.some(reason => reason.includes('工单')))
  assert.ok(partial.modules[0].unknownReasons.some(reason => reason.includes('验收提交')))
  const nested = await buildBusinessArchitecture({root: path.join(root, 'component')})
  assert.equal(nested.head, null)
  const absent = await buildBusinessArchitecture({root: path.join(root, 'nonexistent')})
  assert.equal(absent.summary.evidenceStatus, 'unknown')
})

test('requires reachability and an exact commit object before accepting SHA evidence', async t => {
  const root = project(t)
  write(root, 'app/main.js', 'export const app = 0\n')
  const accepted = commit(root, 'Add main')
  git(root, '-c', 'user.name=AO Test', '-c', 'user.email=ao@example.test', '-c', 'tag.gpgSign=false',
    'tag', '-a', 'annotated', '-m', 'annotated', accepted)
  const tag = git(root, 'rev-parse', 'annotated')
  git(root, 'switch', '-c', 'unmerged')
  write(root, 'app/main.js', 'export const app = 1\n')
  const unmerged = commit(root, 'Make an unmerged change')
  git(root, 'switch', 'main')

  const graph = await buildBusinessArchitecture({root, config: {version: 1, modules: [
    {id: 'app', name: 'App', paths: ['app'], declaredDependencies: []}
  ]}, acceptedCommits: [{sha: accepted}, {sha: unmerged, taskIds: ['T-other']}, {sha: tag}, {sha: 'HEAD'}]})
  assert.deepEqual(graph.modules[0].acceptedCommits.map(record => record.sha), [accepted])
  assert.deepEqual(graph.modules[0].tasks, [])
  assert.equal(graph.modules[0].evidenceStatus, 'partial')
  assert.ok(graph.summary.unknownReasons.some(reason => reason.includes(unmerged)))
  assert.ok(graph.summary.unknownReasons.some(reason => reason.includes(tag)))
  assert.ok(graph.summary.unknownReasons.some(reason => reason.includes('完整 SHA')))
})

test('builds a public four-module map from isolated synthetic history', async t => {
  const docs = fileURLToPath(new URL('../docs/', import.meta.url))
  const published = JSON.parse(readFileSync(path.join(docs, 'business-architecture.example.json'), 'utf8'))
  assert.deepEqual(published.acceptedCommits, [])
  assert.deepEqual(JSON.parse(readFileSync(path.join(docs, 'business-architecture.json'), 'utf8')), published)
  const baseline = evidenceManifest(JSON.parse(readFileSync(path.join(docs, 'milestone-acceptance.json'), 'utf8')))
  assert.deepEqual(baseline, {targetBranch:'main', milestones:{}})
  const root = project(t)
  const cases = [["T-public-14","src/core.ts"],["T-public-15","src/git-delivery.ts"],["T-public-4","desktop/dependencies.js"],["T-public-12","plugins/dsh/bridge.ts"]]
  const acceptedCommits = cases.map(([id, file], i) => {
    if (i === 1) git(root, 'checkout', '-qb', 'synthetic-delivery')
    write(root, file, file === 'src/core.ts' ? "import './git-delivery.ts'\n" : 'export {}\n')
    const delivery = commit(root, '[' + id + '] synthetic delivery')
    if (i !== 1) return {sha: delivery, taskIds: [id]}
    git(root, 'checkout', '-q', 'main')
    const prior = git(root, 'rev-parse', 'HEAD')
    git(root, '-c', 'user.name=AO Test', '-c', 'user.email=ao@example.test', '-c', 'commit.gpgSign=false',
      'merge', '--no-ff', '-m', 'Synthetic integration', 'synthetic-delivery')
    const sha = git(root, 'rev-parse', 'HEAD')
    assert.deepEqual(git(root, 'show', '-s', '--format=%P', sha).split(' '), [prior, delivery])
    return {sha, taskIds: [id]}
  })
  const example = {config: published.config, acceptedCommits}
  const milestones = Object.fromEntries(acceptedCommits.map(({sha, taskIds}, i) => ['M0'+(i+1), {taskIds, commits:[sha]}]))
  const manifest = evidenceManifest({version:1, targetBranch:'main', milestones})
  assert.ok(manifest)
  assert.equal(Object.keys(manifest.milestones).length, 4)
  const records = Object.values(manifest.milestones).map(evidenceRecord)
  for (const {sha, taskIds} of example.acceptedCommits!) {
    assert.ok(records.some(record => record?.commits.includes(sha) && taskIds?.every(id => record.taskIds.includes(id))))
    // 合并提交只从被合入一侧的工单提交取证，避免把同里程碑里的其他工单分配给它。
    const parents = git(root, 'show', '-s', '--format=%P', sha).split(' ')
    const subject = git(root, 'show', '-s', '--format=%s', parents[1] ?? sha)
    assert.ok(taskIds?.every(id => subject.startsWith(`[${id}]`)))
  }
  const before = git(root, 'status', '--porcelain=v1')
  const graph = JSON.parse(JSON.stringify(await buildBusinessArchitecture({root, ...example})))
  assert.equal(graph.version, 1)
  assert.equal(graph.summary.evidenceStatus, 'verified')
  assert.equal(graph.summary.moduleCount, 4)
  for (const [id, taskId, source] of [
    ['orchestration', 'T-public-14', 'src/core.ts'],
    ['git-delivery', 'T-public-15', 'src/git-delivery.ts'],
    ['desktop', 'T-public-4', 'desktop/dependencies.js'],
    ['harnesses', 'T-public-12', 'plugins/dsh/bridge.ts']
  ]) {
    const module = graph.modules.find((entry: {id: string}) => entry.id === id)
    assert.ok(module.sourcePaths.includes(source))
    assert.ok(module.tasks.some((task: {id: string}) => task.id === taskId))
    assert.ok(module.acceptedCommits.some((commit: {taskIds: string[]; paths: string[]}) =>
      commit.taskIds.includes(taskId) && commit.paths.includes(source)))
  }
  assert.ok(graph.edges.some((edge: {kind: string; from: string; to: string}) =>
    edge.kind === 'observed' && edge.from === 'orchestration' && edge.to === 'git-delivery'))
  assert.ok(!graph.modules.find((entry: {id: string}) => entry.id === 'orchestration').acceptedCommits.some(
    (record: {taskIds: string[]}) => record.taskIds.includes('T-public-12')))
  assert.equal(git(root, 'status', '--porcelain=v1'), before)
})

test('历史补记和旧 Run 保留可达提交，不绑定当前验收',async t=>{
  const {loadProjectBusinessArchitecture}=await import('../src/business-architecture-service.ts')
  const root=project(t)
  write(root,'src/app.ts','a')
  const sha=commit(root,'app')
  write(root,'docs/business-architecture.json',JSON.stringify({version:1,modules:[{id:'app',name:'app',paths:['src']}]}))
  const rows=['T-old','T-history','T-current'].map(taskId=>({taskId,runId:taskId==='T-old'?'old':'new',currentRunId:'new',
    data:JSON.stringify({changed:true,projectCommit:sha,historicalOnly:taskId==='T-history'})}))
  const result=await loadProjectBusinessArchitecture({root,tasks:()=>[],db:{prepare:()=>({all:()=>rows})}})
  assert.deepEqual(result.graph.modules[0].acceptedCommits[0].taskIds,['T-current'])
  assert.deepEqual(result.historicalAttributions,[{sha,taskId:'T-old',runId:'old'},{sha,taskId:'T-history',runId:'new'}])
})
