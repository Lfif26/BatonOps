import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { scanOssReadiness } from '../scripts/check-oss-readiness.mjs'
import { RELEASE_APP_FILES, LITE_ONLY_RELEASE_APP_FILES } from '../scripts/pack-portable.mjs'

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'oss-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    assert.equal(existsSync(root), false)
  })
  function write(file: string, body: string) {
    const target = path.join(root, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
  for (const file of [...RELEASE_APP_FILES, ...LITE_ONLY_RELEASE_APP_FILES]) write(file, '')
  write('THIRD_PARTY_NOTICES.md', readFileSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8'))
  write('vendor/marked/LICENSE.md', 'Marked\nPermission is hereby granted')
  write('vendor/marked/marked.esm.js', '// https://github.com/markedjs/marked')
  write('scripts/electron-integrity.mjs', readFileSync(new URL('../scripts/electron-integrity.mjs', import.meta.url), 'utf8'))
  return { root, write }
}

test('clean release and relative links, no task-name or example false positives', t => {
  const { root, write } = fixture(t)
  write('docs/a b.md', '[readme](../README.md#intro)')
  write('README.md', '[docs](docs/a%20b.md)\n[web](https://example.com)\ntask-detail-drawer.js\ncodex://threads/example')
  assert.deepEqual(scanOssReadiness(root).findings, [])
})

test('personal paths, tokens, private key and session references report only locations', t => {
  const { root, write } = fixture(t)
  const lines = ['\x43:\\Users\\sample\\dir', '\x45:\\AgentWorks\\demo', '\x2fUsers/sample/demo',
    ...['sk-', 'ghp_', 'github_pat_', 'ao_sup_'].map(prefix => prefix + 'syntheticFixture1234'),
    '\x2d----BEGIN PRIVATE KEY-----', '\x63odex://threads/11223344-1234-1234-1234-123456789abc']
  write('README.md', lines.join('\n'))
  const result = scanOssReadiness(root)
  assert.deepEqual(result.byRule, { 'personal-path': 3, 'possible-token': 4, 'private-key': 1, 'private-session': 1 })
  assert.equal(result.counts.blocker, lines.length)
  assert.deepEqual(result.findings.map(f => f.line), lines.map((_, i) => i + 1))
  for (const value of lines) assert.ok(!JSON.stringify(result).includes(value))
  assert.equal(readFileSync(path.join(root, 'README.md'), 'utf8'), lines.join('\n'))
  assert.deepEqual(scanOssReadiness(root), result)
})

test('broken internal links block active docs but archived diagnostics are informational', t => {
  const { root, write } = fixture(t)
  write('docs/a.md', '[absent](missing.md)\n[other](../../outside.md)\n[valid](../README.md)')
  write('docs/archive/old.md', '[old](missing.md)')
  const result = scanOssReadiness(root)
  assert.deepEqual(result.counts, { blocker: 2, info: 1 })
  assert.deepEqual(result.byRule, { 'broken-link': 3 })
})

test('release dependency registrations are mandatory', t => {
  const { root, write } = fixture(t)
  write('vendor/marked/LICENSE.md', '')
  write('vendor/marked/marked.esm.js', 'no origin')
  write('scripts/electron-integrity.mjs', 'not pinned')
  assert.deepEqual(scanOssReadiness(root).byRule, { 'marked-license': 1, 'marked-source': 1, 'electron-registration': 1 })
})

test('Markdown lexer checks multiline, reference and nested destinations, not examples or comments', t => {
  const { root, write } = fixture(t)
  const source = [
    '    [indented](absent.md)', '',
    '~~~md', '[fenced](absent.md)', '~~~', '',
    '\x60\x60 [inline](absent.md) \x60\x60', '',
    '\\[escaped](absent.md)', '',
    '<!-- [hidden](absent.md) -->', '',
    'text <!-- [hidden](absent.md) --> end', '',
    '[real](', '  absent.md', '  "title"', ')', '',
    '![img][missing]', '', '[missing]: absent.png', '',
    '- [nested](missing(a).md)', '', '[ok](../README.md)'
  ]
  write('docs/links.md', source.join('\r\n'))
  assert.deepEqual(scanOssReadiness(root).findings, [15, 20, 24].map(line => ({
    file: 'docs/links.md', line, rule: 'broken-link', severity: 'blocker'
  })))
})

test('third-party notices are required in the manifest, on disk and with the registered hash', t => {
  const { root, write } = fixture(t)
  const file = 'THIRD_PARTY_NOTICES.md'
  assert.ok(RELEASE_APP_FILES.includes(file))
  const body = readFileSync(path.join(root, file), 'utf8')
  write(file, body.replace(/[a-f0-9]{64}/, 'not-pinned'))
  assert.deepEqual(scanOssReadiness(root).byRule, { 'third-party-notices': 1 })
  rmSync(path.join(root, file))
  assert.deepEqual(scanOssReadiness(root).findings, [
    { file, line: 0, rule: 'missing-or-unsafe-release-file', severity: 'blocker' }
  ])
})

test('only known mock literals in their own tests are info; same-line unknowns still block', t => {
  const { root, write } = fixture(t)
  const mock = "'\x63odex://threads/archived'"
  const fake = "'\x73k-fixture-target-key'"
  write('desktop/bridge.test.mjs', [
    mock, fake, mock + " '\x63odex://threads/unknown-1234'", fake + " '\x73k-fixture-target-key-changed'",
    fake + ' \x43:\\Users\\sample\\demo', '\x45:\\AgentWorks\\demo', '\x2d----BEGIN PRIVATE KEY-----'
  ].join('\n'))
  write('desktop/m11-workspace.test.mjs', [
    "'\x2d----BEGIN OPENSSH PRIVATE KEY-----\\nfixture-pem\\n-----END OPENSSH PRIVATE KEY-----'",
    "'\x2d----BEGIN OPENSSH PRIVATE KEY-----\\nother\\n-----END OPENSSH PRIVATE KEY-----'"
  ].join('\n'))
  for (const file of ['desktop/other.test.mjs', 'plugins/demo.test.ts', 'desktop/bridge.mjs',
    'src/bridge.test.mjs', 'docs/bridge.test.mjs', 'scripts/bridge.mjs', 'README.md']) write(file, mock)
  const result = scanOssReadiness(root)
  assert.deepEqual(result.byRule, {
    'synthetic-test-fixture': 4, 'personal-path': 2, 'possible-token': 1, 'private-key': 2, 'private-session': 8
  })
  assert.deepEqual(result.counts, { blocker: 13, info: 4 })
  assert.ok(result.findings.every(f => (f.severity === 'info') === (f.rule === 'synthetic-test-fixture')))
  for (const value of [mock, fake, 'sample', 'unknown-1234']) assert.ok(!JSON.stringify(result).includes(value))
})


test('strict-all blocks architecture history, including isolated or shadowed identifiers, without echoing it', t => {
  const {root, write} = fixture(t)
  const file = 'docs/business-architecture.json'
  const sha = 'abcd'.repeat(10), id = 'T-' + 'a'.repeat(8) + '-123'
  const clean = {config:{modules:[]}, acceptedCommits:[]}
  write(file, JSON.stringify(clean))
  assert.equal(scanOssReadiness(root, {strictAll:true}).counts.blocker, 0)
  for (const source of [
    JSON.stringify({...clean, acceptedCommits:[{}]}),
    JSON.stringify({...clean, config:{commit:sha}}),
    JSON.stringify({...clean, byTask:{[id]:1}}).replace('T-', '\\u0054-'),
    '{"accepted\\u0043ommits":[{}],"acceptedCommits":[]}',
    '{"acceptedCommits":null}', '{"acceptedCommits":'
  ]) {
    write(file, source)
    const result = scanOssReadiness(root, {strictAll:true})
    assert.deepEqual(result.findings, [{file, line:0, rule:'private-architecture-history', severity:'blocker'}])
    assert.equal(scanOssReadiness(root).counts.blocker, 0)
  }
  write(file, JSON.stringify(clean))
  write('scripts/dot-dispatch.mjs', '// internal only')
  assert.deepEqual(scanOssReadiness(root, {strictAll:true}).byRule, {'private-entry':1})
})

test('strict-all includes hidden files, archive, unknown extensions and raw synthetic literals', t => {
  const {root, write} = fixture(t)
  write('docs/archive/old.md', '[broken](absent.md)')
  write('.github/workflows/demo.yml', 'AO_' + 'private')
  const {githubRepositoryId} = JSON.parse(readFileSync(new URL('../config/trusted-policy-baseline.json', import.meta.url),'utf8'))
  write('config/test.data', githubRepositoryId ? String(githubRepositoryId) : 'AO_' + 'private')
  write('desktop/bridge.test.mjs', "'codex://threads/" + "archived'")
  write('test/hidden.log', 'a private log')
  write('misc/no-ext', 'E:' + '\\' + 'AgentWorks')
  write('docs/also.md', '[x](not-here.md)')
  const result = scanOssReadiness(root, {strictAll:true})
  assert.equal(result.counts.info, 0)
  assert.deepEqual(result.byRule, {'broken-link':2, 'private-identity':2, 'private-session':1, 'private-path':1, 'private-entry':1})
})

test('public export uses committed files, clean governance and strict CLI on actual output', t => {
  const {root} = fixture(t)
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const out = path.join(root, 'public')
  const call = (program: string, args: string[], status = 0) => {
    const r = spawnSync(program, args, {cwd:repo, encoding:'utf8', windowsHide:true, timeout:90_000})
    assert.equal(r.status, status, r.stderr + r.stdout.slice(0,1000))
    return r.stdout
  }
  const status = () => call('git',['--no-optional-locks','status','--porcelain=v1','-uall'])
  const before = status()
  const script = 'scripts/export-oss-release.mjs'
  const args = [script,'--out',out,'--public-repo','example/public','--verify','--json']
  call(process.execPath,[script,'--out',path.join(repo,'no-export')],2)
  assert.equal(existsSync(path.join(repo,'no-export')),false)
  const receipt = JSON.parse(call(process.execPath,args))
  assert.equal(receipt.source,call('git',['rev-parse','HEAD']).trim())
  assert.deepEqual(receipt.check.counts,{blocker:0,info:0})
  assert.equal(receipt.check.scanned,receipt.count)
  const scan = () => ['scripts/check-oss-readiness.mjs','--root',out,'--strict-all','--json']
  assert.deepEqual(JSON.parse(call(process.execPath,scan())),receipt.check)
  call(process.execPath,args,2)
  const read = (file:string) => readFileSync(path.join(out,file),'utf8')
  for (const file of ['docs/archive','docs/reference/dot-collaboration-and-mailbox.md','docs/handoff-notes.md',
    'docs/specs/autonomous-collab','docs/specs/v1.1-execution-plan.md','【先读】使用流程-preview.md',
    'eval/review-bench','test/review-bench.test.ts','scripts/dot-dispatch.mjs','.git'])
    assert.equal(existsSync(path.join(out,file)),false,file)
  assert.doesNotMatch(read('test/oss-readiness.test.ts'), /^test\('dot-dispatch requires|^\/\/ BEGIN private mailbox CLI test/m)
  assert.match(read('test/oss-readiness.test.ts'), /^test\('strict-all blocks architecture history/m)
  assert.ok(read('docs/reference/dsh-bridge.md').length)
  assert.match(read('docs/开发计划.md'),/^## 里程碑进度\s+### v1\.0/m)
  assert.deepEqual(JSON.parse(read('docs/milestone-acceptance.json')),{version:1,targetBranch:'main',milestones:{}})
  for (const file of ['docs/business-architecture.example.json','docs/business-architecture.json']) {
    const arch = JSON.parse(read(file))
    assert.deepEqual(arch.acceptedCommits,[])
    assert.equal(arch.config.modules.length,4)
  }
  const file = 'docs/business-architecture.json'
  const body = read(file)
  assert.equal(body, read('docs/business-architecture.example.json'))
  writeFileSync(path.join(out,file), JSON.stringify({...JSON.parse(body),
    acceptedCommits:[{sha:'c'.repeat(40), taskIds:['T-' + 'b'.repeat(8) + '-123']}]}))
  const contaminated = JSON.parse(call(process.execPath,scan(),1))
  assert.deepEqual(contaminated.findings, [{file,line:0,rule:'private-architecture-history',severity:'blocker'}])
  writeFileSync(path.join(out,file), body)
  const policy = JSON.parse(read('config/trusted-policy-baseline.json'))
  assert.doesNotMatch(read('AGENTS.md'), /M10-F9|codex-62[-]astra-audit/)
  assert.doesNotMatch(read('plugins/dsh/native.test.ts'), /\.ao\/state\.sqlite|exact two historic records/)
  assert.doesNotMatch(read('docs/design-system/reference/onboarding-ref.js'), /调度_Agent_Orchestrator/)
  assert.doesNotMatch(read('docs/design-system/reference/governance-ref.js'), /Astra Max|codex-62[-]astra-audit/)
  assert.doesNotMatch(read('config/trusted-policy-baseline.json'), /handoff-notes\.md|dot-collaboration-and-mailbox\.md|v1\.1-backlog\.md/)
  assert.match(read('LICENSE'), /BatonOps Contributors/)
  assert.match(read('README.md'), /MIT/)
  for (const file of ['test/milestones.test.ts','test/business-architecture.test.ts']) {
    assert.doesNotMatch(read(file), /\bT-[a-f0-9]{8}-[a-f0-9]{3}\b/)
  }
  // The public baseline is intentionally empty. Keep the review cases
  // executable by building independent real Git history at test time.
  call(process.execPath,['--disable-warning=ExperimentalWarning','--test','--test-concurrency=1',
    '--test-name-pattern=builds a public four-module map|从开发计划的里程碑表读取九项',
    path.join(out,'test/business-architecture.test.ts'),path.join(out,'test/milestones.test.ts')])
  assert.equal(policy.repoId,'example/public')
  assert.equal(policy.bootstrapBaseSha,null)
  assert.equal(policy.githubRepositoryId,null)
  assert.match(read('.github/workflows/ci-verify.yml'),/--strict-all/)
  writeFileSync(path.join(out,'.github','unknown'), 'github_'+'pat_'+'fixtureonly12345')
  const dirty = JSON.parse(call(process.execPath,scan(),1))
  assert.equal(dirty.byRule['possible-token'],1)
  assert.equal(status(),before)
})
