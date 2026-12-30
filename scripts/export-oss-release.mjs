import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { scanOssReadiness } from './check-oss-readiness.mjs'
import { publicArchitecture } from './pack-portable.mjs'

const ROOT = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const options = { verify: false, json: false }
const publicFiles = new Set([
  '必读-先看我-如何启动.txt',
  '.gitignore', 'AGENTS.md', 'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md', 'package.json',
  'ao.cmd', '主控创建提示词.txt', '主控操作规则.md', '启动调度.cmd', '安装Electron-45.4.1（预计2至10分钟）.cmd',
  '.github/workflows/ci-verify.yml', 'config/rule-index.json', 'config/trusted-policy-baseline.json',
  'docs/README.md', 'docs/开发计划.md', 'docs/business-architecture.json', 'docs/business-architecture.example.json',
  'docs/milestone-acceptance.json', 'docs/quickstart.md', 'docs/reference/dsh-bridge.md', 'docs/dsh-sessions.md',
  'docs/specs/ga-01-recovery.md', 'docs/design-system.md', 'vendor/marked/LICENSE.md', 'vendor/marked/marked.esm.js'
])
const publicCode = /^(?:src|desktop|plugins|scripts|test)\/.+\.(?:[mc]?[tj]s|json|html|css|ya?ml|md)$/
const publicDoc = /^docs\/design-system\/.+\.(?:html|js|css|md)$/
const json = value => JSON.stringify(value, null, 2) + '\n'
const decode = bytes => new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes)

function parse(args) {
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--verify' || flag === '--json') { options[flag.slice(2)] = true; continue }
    if (!['--out','--public-repo'].includes(flag) || !args[i+1]?.trim() ||
        args[i+1].startsWith('-') || options[flag.slice(2)]) throw Error('参数无效')
    options[flag.slice(2)] = args[++i]
  }
  if (!options.out || (options['public-repo'] && !/^[\w-]+\/[\w-][\w.-]*$/.test(options['public-repo'])))
    throw Error('需要 --out <空目录>，可选 --public-repo <owner/repo> --verify --json')
}

function safeDir(dir, create = false) {
  const root = path.parse(dir).root
  let current = root
  for (const part of dir.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if (create && !lstatSync(current, {throwIfNoEntry: false})) mkdirSync(current)
    const st = lstatSync(current)
    if (st.isSymbolicLink() || !st.isDirectory() || path.relative(current, realpathSync(current)))
      throw Error('目录必须是真实目录，不能包含链接')
  }
}

function outputRoot() {
  const out = path.resolve(options.out)
  const rel = path.relative(ROOT, out)
  if (!rel || (!path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) && rel !== '..'))
    throw Error('导出目录不能位于源码仓内')
  safeDir(out, true)
  if (readdirSync(out).length) throw Error('导出目录非空')
  return out
}

// Read immutable Git objects, not working-tree filters, untracked files or local changes.
function snapshot() {
  const git = (args, input) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: ROOT, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  })
  const sha = decode(git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const listing = decode(git(['ls-tree', '-r', '-z', sha])).split('\0').filter(Boolean)
  const entries = [], excluded = [], seen = new Set()
  for (const record of listing) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(record)
    if (!match) throw Error('拒绝符号链接、子模块或异常 Git 条目')
    const [, oid, file] = match
    if (file.split('/').some(p => !p || /[\\:\x00-\x1f?*"<>|]|[. ]$|^\.git$/i.test(p)) ||
        seen.has(file.toLowerCase())) throw Error('路径非法或大小写冲突')
    seen.add(file.toLowerCase())
    // This private acceptance corpus and its reachability test are indivisible:
    // the synthetic public root has none of their historical commits.
    if (file === 'test/review-bench.test.ts' || file === 'scripts/dot-dispatch.mjs' ||
        (!publicFiles.has(file) && !publicCode.test(file) && !publicDoc.test(file))) {
      excluded.push(file)
      continue
    }
    safeDir(path.dirname(path.join(ROOT, file)))
    const st = lstatSync(path.join(ROOT, file))
    if (!st.isFile() || st.isSymbolicLink()) throw Error('拒绝链接或缺失文件')
    entries.push({file, oid})
  }
  const batch = git(['cat-file', '--batch'], entries.map(e => e.oid + '\n').join(''))
  let cursor = 0
  const files = new Map()
  for (const {file, oid} of entries) {
    const end = batch.indexOf(10, cursor)
    const [id, type, size] = batch.toString('ascii', cursor, end).split(' ')
    if (id !== oid || type !== 'blob' || !/^\d+$/.test(size)) throw Error('Git 对象读取失败')
    cursor = end + 1 + Number(size)
    if (batch[cursor++] !== 10) throw Error('Git 对象不完整')
    files.set(file, decode(batch.subarray(end + 1, cursor - 1)))
  }
  for (const file of publicFiles) if (!files.has(file)) throw Error('缺少公开文件')
  return {sha, files, excluded}
}

const publicAgents = [
  '# BatonOps 开发与贡献约定',
  '',
  '## 1. 项目结构与代码入口',
  '',
  '- `src/`：核心调度服务、审批、状态机、发布编排与 Git 规则。',
  '- `desktop/`：Electron 桌面看板与视图，经由项目服务调用与 CLI 共用的操作。',
  '- `plugins/`：各外部 Harness（如 Codex、DSH 等）的会话、权限与用量适配层。',
  '- `scripts/`：设计令牌检查、便携包构建与开源合规检查脚本。',
  '- `docs/`：[文档导航](docs/README.md)、[快速开始](docs/quickstart.md) 与 [设计系统](docs/design-system.md)。',
  '',
  '## 2. 开发环境与测试命令',
  '',
  '- 运行环境：Node.js `>= 22.18.0`、Git。',
  '- 全量测试：`npm test`。',
  '- 单文件定向测试：`node --disable-warning=ExperimentalWarning --test --test-concurrency=1 <测试文件>`。',
  '- 设计与合规检查：`node scripts/check-design-tokens.mjs`、`node scripts/check-token-contrast.mjs`、`node scripts/check-oss-readiness.mjs --strict-all --root . --json`。',
  '',
  '## 3. 修改范围与兼容性要求',
  '',
  '- 每次改动聚焦单一清晰子域，避免把多个相互独立的服务或不变量混入同一变更。',
  '- 涉及状态机、权限校验、旧库迁移或持久化格式时，须保持向后兼容与 fail-closed 语义，补齐对应失败反例测试。',
  '- 严禁随意改动既有内部协议标识、IPC 通道名、CSS 状态类名或受管工具标识（如 `baton_status`、`baton_create_draft`）。',
  '',
  '## 4. 权限、数据安全与 Git 操作原则',
  '',
  '- 只读流程不得写盘、不得修改 Git 对象库或状态数据库；受限执行环境不得静默提权。',
  '- 严禁向代码、测试或文档中提交个人路径、真实凭据、访问令牌、私钥或真实历史会话标识。',
  '- 所有涉及目标分支写入的发布路径须绑定目标 HEAD 与交付树并保持崩溃可恢复。',
  '',
  '## 5. 提交前验证要求',
  '',
  '- 运行能证明改动生效的最小定向测试，跨模块改动须补齐边界集成测试。',
  '- 提交前确认 `git diff --check` 无告警，相关测试与合规检查全部通过。',
  ''
].join('\n')
const navigation = [
  '# BatonOps 文档导航', '',
  '- [项目首页](../README.md) · [快速开始](quickstart.md) · [外部总控提示词](../主控创建提示词.txt)',
  '- [DSH 会话](dsh-sessions.md) · [DSH 桥协议](reference/dsh-bridge.md) · [仓库恢复](specs/ga-01-recovery.md)',
  '- [开发约定](../AGENTS.md) · [开发计划](开发计划.md) · [验收记录](milestone-acceptance.json)',
  '- [设计系统](design-system.md) · [参考页](design-system/README.md) · [架构](business-architecture.json)',
  '- [适配器接口](../src/contracts.ts) · [第三方声明](../THIRD_PARTY_NOTICES.md)', ''
].join('\n')
const plan = [
  '# BatonOps 开发计划', '', '## 里程碑进度', '', '### v1.0', '',
  '独立工作树执行、审查、交付与桌面治理。公开仓从干净基线开始，历史验收不作为本仓证据。',
  '启用候选核验前，请维护者在受信环境补齐仓库标识、数字 ID 和初始提交 SHA，再独立核准政策基线。', ''
].join('\n')
const workflow = [
  'name: Public source readiness', 'on:', '  push:', '    branches: [main]', '  pull_request:',
  'permissions:', '  contents: read', 'jobs:', '  readiness:', '    runs-on: ubuntu-latest',
  '    timeout-minutes: 10', '    steps:',
  '      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  '        with:', '          persist-credentials: false',
  '      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
  '        with:', '          node-version: "22.23.2"', '          package-manager-cache: false',
  '      - run: node scripts/check-oss-readiness.mjs --strict-all --root . --json', ''
].join('\n')

// Test-only data: keep runtime values (including regular expressions) identical,
// spell only known synthetic samples as JS escapes. No general secret rewriting.
// A new match, even in a test, remains a hard error in the final byte scan.
const samples = [
  ...['fixture-identifier','fixture-target-key-changed','fixture-target-key','fixture-run-id',
    'fixture-session-id','abcdefghijklmno','1234567890abcdef','fixture-only','profile-secret-1234567890',
    'live-abcdefghijklmnop','supersecret123456789','fixtureOpenAI123'].map(s => 'sk-' + s),
  ...['archived','history-session','window-target-a','thread-123','relay-session','quota-session',
    'wrong-session','good-history','old-external','0190f5c2','another-thread','outside-thread',
    'verified-history','thread-1','native-panel','native-old','native-new','native-resumed',
    'unknown-1234','11223344-1234-1234-1234-123456789abc'].map(s => 'codex://threads/' + s),
  ...['fixture-token','fixture-bearer','SAMPLE-PRIVATE','m11-fixture-secret','abcdefghijklmnop','sample-bearer']
    .map(s => 'Bearer ' + s),
  '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----','-----BEGIN ' + 'PRIVATE KEY-----',
  'C:' + '\\\\Users\\\\Alice','C:' + '\\\\Users\\\\sample','E:' + '\\\\AgentWorks\\\\demo',
  'C:' + '/Users' + '/alice','/Users' + '/sample',
  'password = ' + "'fixture-url-password-8831'",'secret = ' + "'tab-separated-secret'",
  'secret = ' + "'pasted-json-secret'",'secret = ' + "'test-only-secret-message'",
  'apiKey:' + "'PRIVATE_FIXTURE_PROFILE_FIELD'"
]
function publicFixture(input) {
  for (const sample of samples) {
    const index = sample.startsWith('C:/') ? 3 : sample.indexOf("'") + 1
    const escaped = sample.slice(0,index) + '\\x' + sample.charCodeAt(index).toString(16) + sample.slice(index+1)
    input = input.replaceAll(sample, (value, offset, source) =>
      /[\w-]/.test(source[offset + value.length] ?? '') ? value : escaped)
  }
  return input
}

// The public root has no private ancestry. Exercise its empty manifests, then
// replay the same four-module assertions against an isolated real Git history.
function publicHistory(source) {
  if (source.includes("test('builds a public four-module map from isolated synthetic history'")) return source
  const start = source.indexOf("test('builds the AO reference map from four documented acceptance records'")
  const end = source.indexOf('  const records = Object.values(manifest.milestones).map(evidenceRecord)', start)
  if (start < 0 || end < 0) throw Error('历史测试契约已变化')
  const rows = [...source.slice(end).matchAll(/\['([a-z-]+)', '(T-[0-9a-f]{8}-[0-9a-f]{3})', '([^']+)'\]/g)]
  if (rows.length !== 4 || rows.map(r => r[1]).join(',') !== 'orchestration,git-delivery,desktop,harnesses')
    throw Error('四模块映射已变化')
  const cases = rows.map(([, , task, file]) => [task, file])
  const setup = [
    "test('builds a public four-module map from isolated synthetic history', async t => {",
    "  const docs = fileURLToPath(new URL('../docs/', import.meta.url))",
    "  const published = JSON.parse(readFileSync(path.join(docs, 'business-architecture.example.json'), 'utf8'))",
    "  assert.deepEqual(published.acceptedCommits, [])",
    "  assert.deepEqual(JSON.parse(readFileSync(path.join(docs, 'business-architecture.json'), 'utf8')), published)",
    "  const baseline = evidenceManifest(JSON.parse(readFileSync(path.join(docs, 'milestone-acceptance.json'), 'utf8')))",
    "  assert.deepEqual(baseline, {targetBranch:'main', milestones:{}})",
    "  const root = project(t)",
    "  const cases = " + JSON.stringify(cases),
    "  const acceptedCommits = cases.map(([id, file], i) => {",
    "    if (i === 1) git(root, 'checkout', '-qb', 'synthetic-delivery')",
    "    write(root, file, file === 'src/core.ts' ? \"import './git-delivery.ts'\\n\" : 'export {}\\n')",
    "    const delivery = commit(root, '[' + id + '] synthetic delivery')",
    "    if (i !== 1) return {sha: delivery, taskIds: [id]}",
    "    git(root, 'checkout', '-q', 'main')",
    "    const prior = git(root, 'rev-parse', 'HEAD')",
    "    git(root, '-c', 'user.name=AO Test', '-c', 'user.email=ao@example.test', '-c', 'commit.gpgSign=false',",
    "      'merge', '--no-ff', '-m', 'Synthetic integration', 'synthetic-delivery')",
    "    const sha = git(root, 'rev-parse', 'HEAD')",
    "    assert.deepEqual(git(root, 'show', '-s', '--format=%P', sha).split(' '), [prior, delivery])",
    "    return {sha, taskIds: [id]}",
    "  })",
    "  const example = {config: published.config, acceptedCommits}",
    "  const milestones = Object.fromEntries(acceptedCommits.map(({sha, taskIds}, i) => ['M0'+(i+1), {taskIds, commits:[sha]}]))",
    "  const manifest = evidenceManifest({version:1, targetBranch:'main', milestones})",
    "  assert.ok(manifest)",
    "  assert.equal(Object.keys(manifest.milestones).length, 4)"
  ].join('\n')
  return source.slice(0, start) + setup + '\n' + source.slice(end)
}

// Strip the private local-database historic acceptance test from the public copy,
// while preserving all isolated synthetic unit and loopback tests.
function publicDshNativeTests(source) {
  let out = source.replace(/^const old = \[[^\r\n]+\]\r?\n/m, '')
  const start = out.indexOf("test('installed Web and desktop importer, exact two historic records, isolated destination'")
  const next = out.indexOf("test('native Web browser sends a second turn to a loopback model")
  if (start >= 0 && next > start) out = out.slice(0, start) + out.slice(next)
  out = out.replace(/^import \{ DatabaseSync \} from 'node:sqlite'\r?\n/m, '')
  out = out.replace('import { createHash, randomBytes } from \'node:crypto\'', 'import { createHash } from \'node:crypto\'')
  out = out.replace('import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from \'node:fs/promises\'',
    'import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from \'node:fs/promises\'')
  if (/\bsession-(?!00000000-)[0-9a-f]{8}-[0-9a-f]{4}-|\.ao\/state\.sqlite/i.test(out)) throw Error('DSH 私有历史测试未清理干净')
  return out
}

const privateDocContractPaths = new Set([
  'docs/handoff-notes.md',
  'docs/reference/dot-collaboration-and-mailbox.md',
  'docs/v1.1-backlog.md',
  'docs/archive/v1-beta/**'
])
function publicProtectedContracts(contracts) {
  const clean = {}
  for (const [key, list] of Object.entries(contracts || {})) {
    clean[key] = (list || [])
      .filter(entry => !privateDocContractPaths.has(entry))
      .map(entry => entry === 'docs/specs/**' ? 'docs/specs/ga-01-recovery.md' : entry)
  }
  return clean
}

function publicBrandCopy(text) {
  return text
    .replaceAll('Baton · 调度', 'BatonOps · 调度')
    .replaceAll('Baton-Orchestrator', 'BatonOps')
    .replaceAll('调度_Agent_Orchestrator', 'batonops-demo')
    .replaceAll('Baton 桌面端', 'BatonOps 桌面端')
    .replaceAll('Baton 工作台', 'BatonOps 工作台')
    .replaceAll('Baton 的', 'BatonOps 的')
    .replaceAll('Baton —', 'BatonOps —')
    .replaceAll('>Baton<span', '>BatonOps<span')
    .replace(/\bBaton\b(?=\s+(?:v1|UI|Design|CLI|Core|Desktop))/g, 'BatonOps')
}

function publicDesignSystemReadme(source) {
  let out = publicBrandCopy(source)
  out = out.replace(/^\| T2 \|[^\r\n]+\r?\n/m, '')
  out = out.replace(/^\| T11 \|[^\r\n]+\r?\n/m, '')
  return out
}

const publicDemoMilestones = [
  '  const MILESTONES_DATA = [',
  "    {",
  "      id: 'M01', title: '工作区初始化与只读预检', status: '已验收', stateKey: 'accepted',",
  "      baselineSha: 'a000001000000000000000000000000000000000',",
  "      passedCount: 2, totalCount: 2, acceptanceResult: 'verified',",
  "      acceptanceText: '已核对关联工单与目标分支提交', targetBranch: 'main',",
  "      commits: ['a000001000000000000000000000000000000000'],",
  "      remaining: '无剩余事项',",
  "      evidenceItems: [",
  "        { state: 'verified', title: '空目录与仓库态只读探测', detail: '目录浏览保持零写入，仅在显式确认后执行初始化。' },",
  "      ],",
  "      tasks: [",
  "        { id: 'T-demo-1', title: '工作区状态探测与初始化引导', status: 'done', label: '已完成' },",
  "        { id: 'T-demo-2', title: '多项目切换与最近项目列表', status: 'done', label: '已完成' },",
  "      ],",
  "    },",
  "    {",
  "      id: 'M02', title: '独立工作树执行与审批收件箱', status: '已验收', stateKey: 'accepted',",
  "      lockedBaseline: true,",
  "      baselineSha: 'a000002000000000000000000000000000000000',",
  "      passedCount: 3, totalCount: 3, acceptanceResult: 'verified',",
  "      acceptanceText: '示例基线已锁定 · 提交在 main 可达', targetBranch: 'main',",
  "      commits: ['a000002000000000000000000000000000000000'],",
  "      remaining: '无剩余事项',",
  "      evidenceItems: [",
  "        { state: 'verified', title: '隔离工作树与审批门禁演示数据', detail: '全部演示项均为虚构样例，用于展示阶段条、审批收件箱与验收证据状态。' },",
  "      ],",
  "      tasks: [",
  "        { id: 'T-demo-3', title: '独立工作树隔离与任务状态流转', status: 'done', label: '已完成' },",
  "        { id: 'T-demo-4', title: '审批与提问分列及幂等确认', status: 'done', label: '已完成' },",
  "      ],",
  "    },",
  "    {",
  "      id: 'M03', title: '独立质量审查与原子发布编排', status: '进行中', stateKey: 'active',",
  "      currentPriority: true,",
  "      baselineSha: null,",
  "      passedCount: 1, totalCount: 2, acceptanceResult: 'tasks-not-done',",
  "      acceptanceText: '进行中 · 尚未锁定里程碑合入提交', targetBranch: 'main',",
  "      commits: [],",
  "      remaining: '补齐目标分支绑定核验与回归证据。',",
  "      evidenceItems: [",
  "        { state: 'verified', title: '独立只读审查与发布日志基础', detail: '示例数据：已完成状态流转单测。' },",
  "        { state: 'unknown', title: '端到端发布回执', detail: '未知 · 尚未登记正式发布回执，当前不折算完成度。' },",
  "      ],",
  "      tasks: [",
  "        { id: 'T-demo-5', title: '两阶段发布与恢复日志校验', status: 'running', label: '运行中' },",
  "        { id: 'T-demo-6', title: '交付策略与受保护路径门禁', status: 'review', label: '待验收' },",
  "      ],",
  "    },",
  "    {",
  "      id: 'M04', title: '发行打包与公开合规核验', status: '待开始', stateKey: 'pending',",
  "      baselineSha: null,",
  "      passedCount: null, totalCount: null, acceptanceResult: 'plan',",
  "      acceptanceText: '未知 · 尚未登记结构化验收记录', targetBranch: 'main',",
  "      commits: [],",
  "      remaining: '待前序里程碑收口后执行便携包构建与发布核验。',",
  "      evidenceItems: [",
  "        { state: 'unknown', title: '发行包与最终发布审计记录', detail: '未知 · 阶段尚未开始，不伪造完成度。' },",
  "      ],",
  "      tasks: [],",
  "    },",
  '  ]'
].join('\n')

function publicGovernanceRef(source) {
  let out = publicBrandCopy(source)
  if (out.includes("id: 'M01', title: '工作区初始化与只读预检'")) return out
  const start = out.indexOf('  const MILESTONES_DATA = [')
  const marker = "\n  let selectedMilestoneId = 'M09'"
  const end = out.indexOf(marker, start)
  if (start < 0 || end < 0) throw Error('governance-ref.js 里程碑样例边界已变化')
  out = out.slice(0, start) + publicDemoMilestones + "\n\n  let selectedMilestoneId = 'M02'" + out.slice(end + marker.length)
  out = out.replace(/未检测到对应 SHA 的 codex-62[-]astra-audit 只读审计记录。/g, '未检测到对应 SHA 的独立只读发布审计记录。')
  out = out.replace(/M11 处于待开始状态/g, 'M04 处于待开始状态')
  out = out.replace(/M10 · /g, 'M03 · ').replace(/M11 · /g, 'M04 · ').replace(/M11 治理与监控/g, '治理与监控')
  return out
}

// The private mailbox CLI has one integration case inside a shared suite.
// Strip only that marked case in the public copy; keep every scanner test.
function publicReadinessTests(source) {
  const open = '// BEGIN private mailbox CLI test\n'
  const close = '// END private mailbox CLI test\n'
  const start = source.indexOf(open), end = source.indexOf(close)
  if (start < 0 && end < 0 && !source.includes('AO_DOT_ROOT')) return source
  if (start < 0 || end <= start || start !== source.lastIndexOf(open) || end !== source.lastIndexOf(close) ||
      !source.slice(start, end).includes('AO_DOT_ROOT') ||
      source.slice(start, end).match(/^test\(/gm)?.length !== 1) throw Error('请核对内部信箱测试范围')
  const result = source.slice(0, start) + source.slice(end + close.length)
  if (result.includes('AO_DOT_ROOT') || result.includes('../scripts/dot-dispatch.mjs')) throw Error('仍有内部信箱测试引用')
  return result
}

function generate(files) {
  const generated = new Set()
  const set = (file, text) => { files.set(file, text); generated.add(file) }
  set('AGENTS.md', publicAgents)
  set('docs/README.md', navigation)
  set('docs/开发计划.md', plan)
  set('docs/milestone-acceptance.json', json({version:1, targetBranch:'main', milestones:{}}))
  const example = 'docs/business-architecture.example.json'
  const publicMap = publicArchitecture(files.get(example))
  for (const file of [example, 'docs/business-architecture.json']) set(file, publicMap)
  const readiness = 'test/oss-readiness.test.ts'
  set(readiness, publicReadinessTests(files.get(readiness)))
  const dshNative = 'plugins/dsh/native.test.ts'
  set(dshNative, publicDshNativeTests(files.get(dshNative)))
  const baseline = 'config/trusted-policy-baseline.json'
  const {schemaVersion, targetRef, policyRevision, protectedContracts, ci, ruleIndexSha256} = JSON.parse(files.get(baseline))
  set(baseline, json({schemaVersion, repoId: options['public-repo'] ?? 'owner/repository',
    githubRepositoryId: null, bootstrapBaseSha: null, targetRef, policyRevision,
    protectedContracts: publicProtectedContracts(protectedContracts), ci, ruleIndexSha256}))
  set('.github/workflows/ci-verify.yml', workflow)
  set('docs/design-system/README.md', publicDesignSystemReadme(files.get('docs/design-system/README.md')))
  set('docs/design-system.md', publicBrandCopy(files.get('docs/design-system.md')))
  const milestones = 'test/milestones.test.ts', architecture = 'test/business-architecture.test.ts'
  const taskIds = new Map()
  const synthetic = input => input.replace(/\bT-[a-f0-9]{8}-[a-f0-9]{3}\b/g, id => {
    if (!taskIds.has(id)) taskIds.set(id, 'T-public-' + (taskIds.size+1))
    return taskIds.get(id)
  })
  set(milestones, synthetic(files.get(milestones)))
  set(architecture, synthetic(publicHistory(files.get(architecture))))
  // Keep repeated abbreviated/full example references coherent across all
  // six UI mockups, without retaining the original project's identifiers.
  const revisions = new Map()
  for (const name of ['governance-ref.js','governance-ref.css','governance.html','index.html',
    'onboarding-ref.js','onboarding-ref.css','onboarding.html','reference.js']) {
    const file = 'docs/design-system/reference/' + name
    const raw = name === 'governance-ref.js' ? publicGovernanceRef(files.get(file)) : publicBrandCopy(files.get(file))
    const demo = synthetic(raw).replace(/\bT-[a-f0-9]{8}\b/g, id => {
      if (!taskIds.has(id)) taskIds.set(id, 'T-demo-' + (taskIds.size+1))
      return taskIds.get(id)
    })
    set(file, demo.replace(/\b(?:[a-f0-9]{40}|[a-f0-9]{7})\b/g, id => {
      const prefix = id.slice(0,7)
      if (!revisions.has(prefix)) revisions.set(prefix, 'a' + (revisions.size+1).toString(16).padStart(6,'0'))
      return revisions.get(prefix).padEnd(id.length,'0')
    }))
  }
  for (const [file, input] of files) {
    if (!/\.test\.[mc]?[tj]s$/.test(file)) continue
    let source = publicFixture(input)
    if (file === 'test/candidate-verifier.test.ts') {
      // Preserve the non-exact negative case without the private baseline prefix.
      source = source.replace(/(fuzzy\.authority\.authorization\.criticalDependencies = \['>= )[0-9a-f]{7}('\])/,
        (_, before, after) => before + 'abc0123' + after)
      // Supply a fictitious test ID, never a trusted public authorization.
      source = source.replace('const NOW =', 'template.githubRepositoryId = 123456789;\nconst NOW =')
    }
    if (source !== input) set(file, source)
  }
  return [...generated].sort()
}

try {
  parse(process.argv.slice(2))
  const out = outputRoot()
  const {sha, files, excluded} = snapshot()
  const generated = generate(files)
  for (const [file, body] of files) {
    const dest = path.join(out, file)
    safeDir(path.dirname(dest), true)
    writeFileSync(dest, body, {flag:'wx'})
  }
  const check = options.verify ? scanOssReadiness(out, {strictAll:true}) : undefined
  if (check && (check.counts.blocker || check.scanned !== files.size)) process.exitCode = 1
  const result = {source:sha, count:files.size, excluded, generated, check}
  if (options.json) console.log(JSON.stringify(result))
  else {
    console.log('导出文件', files.size, '排除', excluded.length, '生成', generated.length)
    if (check) console.log('严格扫描', check.scanned, '阻塞', check.counts.blocker)
    if (process.exitCode) console.error('公开导出检查未通过，严禁发布')
  }
} catch (error) {
  console.error('无法完成公开导出，请检查 Git 基线、参数和独立空目录')
  process.exitCode = 2
}
