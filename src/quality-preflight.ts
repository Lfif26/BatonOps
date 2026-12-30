import { createHash } from 'node:crypto'
import childProcess, { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import {clipEventText, decodeStoredData, type Store} from './store.ts'
import {decodeStoredText, redactText} from './snapshot-summary.ts'
import {evaluateFastModeGate, type DeliveryIdentity, type DeliveryRevision, type FastGateFacts,
  type RequiredTests} from './delivery-policy.ts'
import {currentTestEnvironment, formatVerificationCommand, hashAcceptance, hashDependencies,
  listVerificationReceipts, type ProcessTreeControl, type VerificationCommand} from './verification-runner.ts'

/**
 * 纯程序交付预检。
 *
 * 本模块只读取已冻结的 Git 对象并建议测试命令，不执行工作树中的脚本。
 * 实际执行由调用方或用户确认后完成，结果再通过 recordExecutedVerification
 * 登记；人工 task.verify 记录只作为人工证据展示，永不参与机器实测复用。
 */

const SCHEMA_VERSION = 1
const EVIDENCE_EVENT = 'preflight.verification'
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const MAX_RETURNED_FILES = 2000
const MAX_CHANGED_FILES = 500
const MAX_EVIDENCE_EVENTS = 2000

export interface FrozenSource {
  /** 已冻结的文件树对象 ID。 */
  tree: string
  /** 冻结快照相对比较的基线提交。 */
  base: string
  /** 现有 review 回执使用的 head/tree 版本字符串。 */
  revision: string
}

export interface QualityTask {
  id: string
  title?: string
  acceptance?: string
  [key: string]: unknown
}

export interface QualityRun {
  id: string
  taskId: string
  cwd: string
  base?: string | null
  target?: string | null
  commitHash?: string | null
  status?: string
  [key: string]: unknown
}

export interface VerificationRuntime {
  node: string
  platform: string
  arch: string
  ci: string
  label: string
}

export interface RuntimeIdentity extends VerificationRuntime {
  fingerprint: string
}

export interface PreflightInput {
  store: Store
  task: QualityTask
  run: QualityRun
  source: FrozenSource
  /** 调用方可用同一对象区分本机、CI 或指定测试容器。 */
  runtime?: Partial<VerificationRuntime>
}

export type QualityStack = 'node' | 'python' | 'rust' | 'go' | 'java' | 'dotnet' | 'unknown'

export type TestSuggestionKind = 'directed' | 'suite'

export interface TestSuggestion {
  kind: TestSuggestionKind
  command: string
  stack: QualityStack
  files: string[]
  reason: string
  /** 建议始终需要调用方或用户确认；预检不会自动执行。 */
  requiresUserConfirmation: true
}

export interface EvidenceOrigin {
  kind: 'machine' | 'manual'
  recorder: 'preflight.verification' | 'task.verify'
  taskId: string
  runId: string
  eventSeq: number
}

export interface VerificationEvidence {
  measured: boolean
  command: string | null
  result: 'passed' | 'failed' | 'error' | 'registered'
  exitCode: number | null
  sourceTree: string | null
  revision: string | null
  startedAt: string | null
  finishedAt: string | null
  runtime: RuntimeIdentity | null
  origin: EvidenceOrigin
  summary: string
  /** 人工登记没有命令和机器结果时不会为 true。 */
  reusable: boolean
  reuseBlocker: string | null
}

export interface ReuseDecision {
  command: string
  decision: 'reusable' | 'blocked'
  reason:
    | 'matched'
    | 'different_project'
    | 'different_source_tree'
    | 'different_runtime'
    | 'not_passed'
    | 'manual_registration'
  evidence: VerificationEvidence
}

export interface QualityPreflightResult {
  schemaVersion: 1
  generatedBy: 'quality-preflight/programmatic-v1'
  usedModel: false
  readOnly: true
  generatedAt: string
  task: { id: string; title: string; acceptance: string }
  run: { id: string; status: string; cwd: string }
  project: { root: string; gitCommonDir: string; key: string }
  source: {
    tree: string
    base: string
    revision: string
    head: string
    fileCount: number
    files: string[]
    filesTruncated: boolean
  }
  changed: {
    count: number
    files: Array<{ status: string; path: string; previousPath: string | null }>
    filesTruncated: boolean
  }
  gitCheck: {
    command: string
    status: 'clean' | 'issues' | 'error'
    exitCode: number | null
    issues: string[]
    error: string | null
  }
  stack: { id: QualityStack; evidence: string[] }
  tests: { directed: TestSuggestion[]; fallback: TestSuggestion[] }
  verification: {
    actual: VerificationEvidence[]
    manual: VerificationEvidence[]
    reuse: ReuseDecision[]
    rejectedReuse: ReuseDecision[]
  }
  diagnostics: string[]
  summary: string
  cache: {hit: boolean; ttlMs: number}
}

export interface ExecutedVerificationInput {
  store: Store
  taskId: string
  runId: string
  source: FrozenSource
  command: string
  result: 'passed' | 'failed' | 'error'
  exitCode: number | null
  startedAt: string
  finishedAt: string
  summary?: string
  runtime?: Partial<VerificationRuntime>
}

interface ProjectContext {
  root: string
  gitCommonDir: string
  key: string
}

interface ValidatedSource {
  tree: string
  base: string
  revision: string
  head: string
}

interface ChangedFile {
  status: string
  path: string
  previousPath: string | null
}

interface GitReadResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
}

interface StoredEvidenceData {
  schemaVersion: number
  projectKey: string
  sourceTree: string
  revision: string
  command: string
  result: 'passed' | 'failed' | 'error'
  exitCode: number | null
  startedAt: string
  finishedAt: string
  runtime: RuntimeIdentity
  measured: true
  taskId: string
  runId: string
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + stableJson(row[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function normalizedPath(value: string): string {
  const absolute = path.normalize(value)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function samePath(left: string, right: string): boolean {
  return normalizedPath(left) === normalizedPath(right)
}

function nonempty(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要提供' + label)
  return value.trim()
}

function objectId(value: unknown, label: string): string {
  const text = nonempty(value, label).toLowerCase()
  if (!OBJECT_ID.test(text)) throw new Error(label + ' 必须是完整 Git 对象 ID')
  return text
}

function gitRead(cwd: string, args: string[]): GitReadResult {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}
  })
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? result.error?.message ?? ''
  }
}

function gitText(cwd: string, args: string[]): string {
  const result = gitRead(cwd, args)
  if (!result.ok) {
    throw new Error((result.stderr || result.stdout || 'Git 读取失败').trim().slice(-1600))
  }
  return result.stdout.trimEnd()
}

function projectContext(root: string): ProjectContext {
  if (!existsSync(root)) throw new Error('项目目录不存在：' + root)
  const resolved = realpathSync(path.resolve(root))
  const top = realpathSync(gitText(resolved, ['rev-parse', '--show-toplevel']))
  if (!samePath(resolved, top)) throw new Error('Store 根目录必须是 Git 工作树根')
  const common = realpathSync(gitText(resolved, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  return {root: resolved, gitCommonDir: common, key: digest(stableJson([normalizedPath(top), normalizedPath(common)]))}
}

function assertRunWorktree(project: ProjectContext, run: QualityRun): string {
  const cwd = nonempty(run.cwd, '运行工作树')
  if (!existsSync(cwd)) throw new Error('运行工作树不存在：' + cwd)
  const resolved = realpathSync(path.resolve(cwd))
  const top = realpathSync(gitText(resolved, ['rev-parse', '--show-toplevel']))
  const common = realpathSync(gitText(resolved, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  if (!samePath(top, resolved)) throw new Error('运行目录不是 Git 工作树根')
  if (!samePath(common, project.gitCommonDir)) throw new Error('运行工作树不属于当前项目')
  return resolved
}

function verifyTree(root: string, value: string): string {
  const expected = objectId(value, 'source.tree')
  const actual = gitText(root, ['rev-parse', '--verify', expected + '^{tree}']).toLowerCase()
  if (actual !== expected) throw new Error('source.tree 不是指定的完整文件树')
  return actual
}

function validateSource(root: string, source: FrozenSource): ValidatedSource {
  const tree = verifyTree(root, source.tree)
  const requestedBase = objectId(source.base, 'source.base')
  const base = gitText(root, ['rev-parse', '--verify', requestedBase + '^{commit}']).toLowerCase()
  if (base !== requestedBase) throw new Error('source.base 不是指定的完整提交')

  const revision = nonempty(source.revision, 'source.revision')
  const slash = revision.lastIndexOf('/')
  const revisionHead = slash < 0 ? revision : revision.slice(0, slash)
  const revisionTree = slash < 0 ? null : revision.slice(slash + 1)
  const head = gitText(root, ['rev-parse', '--verify', revisionHead + '^{commit}']).toLowerCase()
  if (revisionTree !== null && revisionTree !== tree) throw new Error('source.revision 与 source.tree 不一致')
  const headTree = gitText(root, ['rev-parse', '--verify', head + '^{tree}']).toLowerCase()
  // head/tree 形式允许 tree 含未提交返工；裸提交形式才要求提交树本身等于冻结树。
  if (revisionTree === null && headTree !== tree) throw new Error('source.revision 的提交与 source.tree 不一致')
  return {tree, base, revision: head + '/' + tree, head}
}

function listTreeFiles(root: string, tree: string): string[] {
  const output = gitRead(root, ['ls-tree', '-r', '-z', '--name-only', tree])
  if (!output.ok) throw new Error((output.stderr || '无法读取冻结文件树').trim().slice(-1600))
  return output.stdout ? output.stdout.split('\0').filter(Boolean) : []
}

function changedFiles(root: string, base: string, tree: string): ChangedFile[] {
  const output = gitRead(root, ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', base, tree, '--'])
  if (!output.ok) throw new Error((output.stderr || '无法读取冻结文件差异').trim().slice(-1600))
  const parts = output.stdout ? output.stdout.split('\0') : []
  const files: ChangedFile[] = []
  for (let index = 0; index < parts.length;) {
    const status = parts[index++]
    if (!status) continue
    const first = parts[index++]
    if (!first) continue
    if (status.startsWith('R') || status.startsWith('C')) {
      const current = parts[index++]
      if (!current) continue
      files.push({status, path: current, previousPath: first})
    } else {
      files.push({status, path: first, previousPath: null})
    }
  }
  return files
}

function readBlob(root: string, tree: string, file: string, limit = 2 * 1024 * 1024): string | null {
  const size = gitRead(root, ['cat-file', '-s', tree + ':' + file])
  if (!size.ok) return null
  const bytes = Number(size.stdout.trim())
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit) return null
  const blob = gitRead(root, ['show', tree + ':' + file])
  return blob.ok ? blob.stdout : null
}

function currentRuntime(overrides: Partial<VerificationRuntime> = {}): RuntimeIdentity {
  const runtime: VerificationRuntime = {
    node: String(overrides.node ?? process.version),
    platform: String(overrides.platform ?? process.platform),
    arch: String(overrides.arch ?? process.arch),
    ci: String(overrides.ci ?? process.env.CI ?? ''),
    label: String(overrides.label ?? process.env.AO_QUALITY_RUNTIME ?? '')
  }
  return {...runtime, fingerprint: digest(stableJson(runtime))}
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : JSON.stringify(value)
}

function commandLine(parts: string[]): string {
  return parts.map(shellWord).join(' ')
}

function extensionless(file: string): string {
  return path.posix.basename(file).replace(/\.[^.]+$/, '')
}

function isJavaScriptTest(file: string): boolean {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file)
}

function isJavaScriptSource(file: string): boolean {
  return /\.[cm]?[jt]sx?$/i.test(file) && !isJavaScriptTest(file)
}

function testStem(file: string): string {
  return path.posix.basename(file).replace(/\.(?:test|spec)\.[^.]+$/i, '')
}

function tokenizeScript(script: string): string[] {
  const tokens: string[] = []
  let token = ''
  let quote = ''
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]
    if (quote) {
      if (char === quote) quote = ''
      else token += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (token) {
        tokens.push(token)
        token = ''
      }
      continue
    }
    token += char
  }
  if (token) tokens.push(token)
  return tokens
}

function nodeDirectedCommand(script: string, testFiles: string[]): string | null {
  const tokens = tokenizeScript(script)
  if (!tokens.length || !/(?:^|[\\/])node(?:\.exe)?$/i.test(tokens[0])) return null
  const testAt = tokens.indexOf('--test')
  if (testAt < 1) return null
  const nodeFlags = tokens.slice(1, testAt).filter(token => !token.includes('*') && !token.includes('?'))
  return commandLine(['node', ...nodeFlags, '--test', ...testFiles])
}

function nodeSuggestions(
  files: string[], changed: ChangedFile[], packageJson: any, packageManager: string
): {directed: TestSuggestion[]; fallback: TestSuggestion[]; evidence: string[]} {
  const testFiles = files.filter(isJavaScriptTest)
  const changedTests = changed.map(item => item.path).filter(isJavaScriptTest)
  const selected = new Set(changedTests)
  const changedSources = changed.map(item => item.path).filter(isJavaScriptSource)
  const evidence = ['package.json', packageManager]

  for (const source of changedSources) {
    const stem = extensionless(source)
    if (!stem || stem === 'index') continue
    for (const candidate of testFiles) {
      if (testStem(candidate) === stem) selected.add(candidate)
    }
  }

  const selectedFiles = [...selected].sort()
  const script = packageJson?.scripts?.test
  const directed: TestSuggestion[] = []
  if (selectedFiles.length && typeof script === 'string') {
    const command = nodeDirectedCommand(script, selectedFiles)
    if (command) {
      directed.push({
        kind: 'directed',
        command,
        stack: 'node',
        files: selectedFiles,
        reason: '从 package.json 的 Node --test 入口构造，仅包含冻结树中实际存在的测试文件。',
        requiresUserConfirmation: true
      })
    }
  }

  const fallback: TestSuggestion[] = []
  if (typeof script === 'string' && script.trim()) {
    const runner = packageManager === 'pnpm' ? 'pnpm' : packageManager === 'yarn' ? 'yarn' : 'npm'
    fallback.push({
      kind: 'suite',
      command: runner + ' test',
      stack: 'node',
      files: [],
      reason: directed.length
        ? '可选的项目测试套件；定向命令更小，执行前由用户确认。'
        : '检测到测试脚本，但无法从冻结文件树安全构造定向参数。',
      requiresUserConfirmation: true
    })
  }
  return {directed, fallback, evidence}
}

// The probe runs outside the checkout. Ignore local Python modules, plugins and pytest options.
function pytestAvailable(root: string): boolean {
  const cwd = path.dirname(process.execPath)
  const executable = process.platform === 'win32' ? 'python.exe' : 'python'
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(entry)) continue
    const file = path.join(entry, executable)
    if (!existsSync(file)) continue
    try {
      const relative = path.relative(root, realpathSync(file))
      if (!(path.isAbsolute(relative) || relative.startsWith('..' + path.sep))) return false
      const result = childProcess.spawnSync(file, ['-I', '-B', '-m', 'pytest', '--version'], {
        cwd, encoding: 'utf8', windowsHide: true, timeout: 2000, maxBuffer: 8192,
        env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1'}
      })
      return result.status === 0 && /^pytest\s+\d/m.test(result.stdout)
    } catch { return false }
  }
  return false
}

function pythonSuggestions(files: string[], changed: ChangedFile[], root: string, tree: string) {
  const testFiles = files.filter(file => /(?:^|\/)test_.*\.py$/i.test(file) || /_test\.py$/i.test(file))
  const selected = new Set(changed.map(item => item.path).filter(file => testFiles.includes(file)))
  for (const item of changed) {
    if (!item.path.endsWith('.py') || testFiles.includes(item.path)) continue
    const stem = path.posix.basename(item.path, '.py')
    for (const test of testFiles) {
      const name = path.posix.basename(test)
      if (name === 'test_' + stem + '.py' || name === stem + '_test.py') selected.add(test)
    }
  }
  const targets = [...selected].sort()
  const read = (file: string) => readBlob(root, tree, file, 128 * 1024) ?? ''
  const sample = (targets.length ? targets : testFiles).slice(0, 16)
  const contents = sample.map(read)
  const manifests = ['pyproject.toml', 'setup.cfg', 'requirements.txt', 'requirements-dev.txt', 'Pipfile']
    .filter(file => files.includes(file)).map(read)
  const requiresPytest = files.includes('pytest.ini') ||
    contents.some(text => /^\s*(?:from|import)\s+pytest\b/m.test(text)) ||
    manifests.some(text => /(?:^|[\s"'[.])pytest(?:$|[\s"'\]><=~!.,;])/mi.test(text))
  // pytest can collect unittest classes, but unittest cannot collect pytest functions.
  const unittest = contents.length > 0 && contents.length === (targets.length || testFiles.length) &&
    contents.every(text => /^\s*(?:from|import)\s+unittest\b/m.test(text) &&
      !/^\s*(?:from|import)\s+pytest\b|^def\s+test_/m.test(text))
  const available = (!unittest || requiresPytest) && pytestAvailable(root)
  const runner = unittest || !available ? 'unittest' : 'pytest'
  const diagnostics: string[] = []
  if (!available && (!unittest || requiresPytest)) {
    diagnostics.push((requiresPytest ? '项目明确依赖 pytest，' : '') +
      '未检测到可用的 pytest 运行器。请检查 Python 环境并安装项目依赖；仅运行 unittest 不会执行 pytest 专有用例。')
  }
  if (!targets.length) diagnostics.push('Python 定向测试无法确定，已降级为 ' + runner + ' 套件建议。')
  const suggestion: TestSuggestion = {
    kind: targets.length ? 'directed' : 'suite',
    command: commandLine(['python', '-m', runner, ...(targets.length ? targets : runner === 'unittest' ? ['discover'] : [])]),
    stack: 'python', files: targets,
    reason: unittest ? '冻结测试使用 unittest。' : available ? '本机 pytest 可用。' : '优先建议标准库 unittest。',
    requiresUserConfirmation: true
  }
  return {directed: targets.length ? [suggestion] : [], fallback: targets.length ? [] : [suggestion], diagnostics}
}

function rustSuggestions(files: string[], changed: ChangedFile[]): TestSuggestion[] {
  const testFiles = files.filter(file => /^tests\/.*\.rs$/i.test(file))
  const selected = new Set(changed.map(item => item.path).filter(file => testFiles.includes(file)))
  for (const item of changed) {
    if (!/\.rs$/i.test(item.path) || testFiles.includes(item.path)) continue
    const stem = path.posix.basename(item.path, '.rs')
    const candidate = testFiles.find(file => path.posix.basename(file, '.rs') === stem)
    if (candidate) selected.add(candidate)
  }
  return [...selected].sort().slice(0, 8).map(file => ({
    kind: 'directed' as const,
    command: commandLine(['cargo', 'test', '--test', path.posix.basename(file, '.rs')]),
    stack: 'rust' as const,
    files: [file],
    reason: 'Cargo 集成测试文件存在；命令只运行该命名测试目标。',
    requiresUserConfirmation: true as const
  }))
}

function goSuggestions(files: string[], changed: ChangedFile[]): TestSuggestion[] {
  const testFiles = files.filter(file => /_test\.go$/i.test(file))
  const dirs = new Set<string>()
  for (const item of changed) {
    if (!item.path.endsWith('.go')) continue
    const dir = path.posix.dirname(item.path)
    if (testFiles.some(file => path.posix.dirname(file) === dir)) dirs.add(dir)
  }
  return [...dirs].sort().slice(0, 8).map(dir => ({
    kind: 'directed' as const,
    command: commandLine(['go', 'test', dir === '.' ? '.' : './' + dir]),
    stack: 'go' as const,
    files: testFiles.filter(file => path.posix.dirname(file) === dir),
    reason: '改动目录中存在 Go 测试文件；命令限定该包。',
    requiresUserConfirmation: true as const
  }))
}

function stackSuggestions(
  files: string[], changed: ChangedFile[], has: (file: string) => boolean, root: string, tree: string, packageManager: string
): {stack: QualityStack; evidence: string[]; directed: TestSuggestion[]; fallback: TestSuggestion[]; diagnostics: string[]} {
  const packageJsonText = has('package.json') ? readBlob(root, tree, 'package.json') : null
  let packageJson: any = null
  if (packageJsonText) {
    try {
      packageJson = JSON.parse(packageJsonText)
    } catch {
      // 损坏的 package.json 只降级为无法定向，不阻断文件与空白检查。
    }
  }

  if (packageJson) {
    const result = nodeSuggestions(files, changed, packageJson, packageManager)
    const diagnostics = result.directed.length
      ? []
      : ['Node 项目已识别，但没有可从冻结树安全绑定的定向测试。']
    return {stack: 'node', evidence: result.evidence, ...result, diagnostics}
  }
  if (has('Cargo.toml')) {
    const directed = rustSuggestions(files, changed)
    const fallback = directed.length ? [] : [{
      kind: 'suite' as const,
      command: 'cargo test',
      stack: 'rust' as const,
      files: [],
      reason: '检测到 Cargo 项目，但改动没有对应到可命名的集成测试文件。',
      requiresUserConfirmation: true as const
    }]
    return {stack: 'rust', evidence: ['Cargo.toml'], directed, fallback,
      diagnostics: directed.length ? [] : ['Rust 定向测试无法从文件命名确定，已降级为测试套件建议。']}
  }
  if (has('go.mod')) {
    const directed = goSuggestions(files, changed)
    return {stack: 'go', evidence: ['go.mod'], directed,
      fallback: directed.length ? [] : [{
        kind: 'suite', command: 'go test ./...', stack: 'go', files: [],
        reason: '检测到 Go 模块，但改动目录没有可确认的测试文件。', requiresUserConfirmation: true
      }],
      diagnostics: directed.length ? [] : ['Go 定向包测试无法从当前改动确定，已降级为全模块测试。']}
  }
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.cfg') || files.some(file => file.endsWith('.py'))) {
    return {stack: 'python', evidence: ['Python 项目文件'], ...pythonSuggestions(files, changed, root, tree)}
  }
  if (has('pom.xml')) {
    return {stack: 'java', evidence: ['pom.xml'], directed: [], fallback: [{
      kind: 'suite', command: 'mvn test', stack: 'java', files: [],
      reason: '检测到 Maven 项目，未用文件命名猜测测试类。', requiresUserConfirmation: true
    }], diagnostics: ['Java 测试目标未结构化为定向建议，已降级为套件命令。']}
  }
  if (has('build.gradle') || has('build.gradle.kts')) {
    return {stack: 'java', evidence: ['Gradle 构建文件'], directed: [], fallback: [{
      kind: 'suite', command: 'gradle test', stack: 'java', files: [],
      reason: '检测到 Gradle 项目，未用文件命名猜测测试任务。', requiresUserConfirmation: true
    }], diagnostics: ['Java 测试目标未结构化为定向建议，已降级为套件命令。']}
  }
  if (files.some(file => file.endsWith('.csproj') || file.endsWith('.sln'))) {
    return {stack: 'dotnet', evidence: ['.NET 项目文件'], directed: [], fallback: [{
      kind: 'suite', command: 'dotnet test', stack: 'dotnet', files: [],
      reason: '检测到 .NET 项目，未用文件命名猜测测试过滤器。', requiresUserConfirmation: true
    }], diagnostics: ['.NET 测试目标未结构化为定向建议，已降级为套件命令。']}
  }
  return {stack: 'unknown', evidence: [], directed: [], fallback: [],
    diagnostics: ['未识别可安全生成测试命令的技术栈；仅保留文件与空白检查。']}
}

function packageManager(files: Set<string>): string {
  if (files.has('pnpm-lock.yaml')) return 'pnpm'
  if (files.has('yarn.lock')) return 'yarn'
  if (files.has('package-lock.json')) return 'npm'
  return 'unknown'
}

function evidenceFromMachine(row: any, data: StoredEvidenceData): VerificationEvidence {
  return {
    measured: data.measured === true,
    command: String(data.command),
    result: data.result,
    exitCode: data.exitCode,
    sourceTree: data.sourceTree,
    revision: data.revision,
    startedAt: data.startedAt,
    finishedAt: data.finishedAt,
    runtime: data.runtime,
    origin: {kind: 'machine', recorder: 'preflight.verification',
      taskId: data.taskId, runId: data.runId, eventSeq: Number(row.seq)},
    summary: decodeStoredText(String(row.message ?? '')),
    reusable: false,
    reuseBlocker: null
  }
}

function machineEvidence(store: Store): Array<{evidence: VerificationEvidence; projectKey: string}> {
  const rows = store.db.prepare(`SELECT seq,message,data FROM events
    WHERE type=? ORDER BY seq DESC LIMIT ?`).all(EVIDENCE_EVENT, MAX_EVIDENCE_EVENTS) as any[]
  const result: Array<{evidence: VerificationEvidence; projectKey: string}> = []
  for (const row of rows) {
    try {
      const data = decodeStoredData(JSON.parse(String(row.data))) as StoredEvidenceData
      if (data.schemaVersion !== SCHEMA_VERSION || data.measured !== true || typeof data.command !== 'string' ||
          !data.runtime || typeof data.runtime.fingerprint !== 'string') continue
      result.push({evidence: evidenceFromMachine(row, data), projectKey: String(data.projectKey ?? '')})
    } catch {
      // 损坏或旧格式事件不作为可复用实测证据。
    }
  }
  return result
}

function manualEvidence(store: Store, taskId: string): VerificationEvidence[] {
  const rows = store.db.prepare(`SELECT seq,at,taskId,runId,message,data FROM events
    WHERE taskId=? AND type='review.recorded' ORDER BY seq DESC LIMIT 100`).all(taskId) as any[]
  const result: VerificationEvidence[] = []
  for (const row of rows) {
    try {
      const data = JSON.parse(String(row.data ?? '{}'))
      const revision = typeof data.revision === 'string' ? data.revision : null
      const tree = revision?.includes('/') ? revision.slice(revision.lastIndexOf('/') + 1) : null
      result.push({
        measured: false,
        command: null,
        result: data.passed === true ? 'registered' : 'failed',
        exitCode: null,
        sourceTree: tree,
        revision,
        startedAt: null,
        finishedAt: null,
        runtime: null,
        origin: {kind: 'manual', recorder: 'task.verify', taskId, runId: String(row.runId ?? ''), eventSeq: Number(row.seq)},
        summary: decodeStoredText(String(row.message ?? '')),
        reusable: false,
        reuseBlocker: 'manual_registration'
      })
    } catch {
      // task.verify 的旧事件无法解析时不冒充可复用证据。
    }
  }
  return result
}

function classifyReuse(
  records: Array<{evidence: VerificationEvidence; projectKey: string}>,
  projectKey: string,
  sourceTree: string,
  runtime: RuntimeIdentity,
  commands: string[]
): {reuse: ReuseDecision[]; rejected: ReuseDecision[]} {
  const reuse: ReuseDecision[] = []
  const rejected: ReuseDecision[] = []
  const seen = new Set<string>()
  for (const command of [...new Set(commands)]) {
    const candidates = records.filter(item => item.evidence.command === command)
    let matched: ReuseDecision | null = null
    for (const candidate of candidates) {
      const evidence = candidate.evidence
      let reason: ReuseDecision['reason'] | null = null
      if (candidate.projectKey !== projectKey) reason = 'different_project'
      else if (evidence.sourceTree !== sourceTree) reason = 'different_source_tree'
      else if (evidence.runtime?.fingerprint !== runtime.fingerprint) reason = 'different_runtime'
      else if (evidence.result !== 'passed' || evidence.exitCode !== 0) reason = 'not_passed'
      if (!reason) {
        matched = {command, decision: 'reusable', reason: 'matched', evidence: {...evidence, reusable: true, reuseBlocker: null}}
        break
      }
      const key = command + '\0' + reason + '\0' + evidence.origin.eventSeq
      if (!seen.has(key)) {
        seen.add(key)
        rejected.push({command, decision: 'blocked', reason, evidence: {...evidence, reusable: false, reuseBlocker: reason}})
      }
    }
    if (matched) reuse.push(matched)
  }
  return {reuse, rejected}
}

function sourceFileView(files: string[]) {
  return {files: files.slice(0, MAX_RETURNED_FILES), filesTruncated: files.length > MAX_RETURNED_FILES}
}

function summaryOf(args: {
  changedCount: number
  gitCheck: QualityPreflightResult['gitCheck']
  directedCount: number
  reuseCount: number
  manualCount: number
}) {
  const parts = [
    '变更 ' + args.changedCount + ' 个文件',
    args.gitCheck.status === 'clean' ? 'git diff --check 通过' :
      args.gitCheck.status === 'issues' ? 'git diff --check 发现 ' + args.gitCheck.issues.length + ' 行问题' :
        'git diff --check 失败',
    args.directedCount + ' 条定向测试',
    args.reuseCount + ' 条可复用实测',
    args.manualCount + ' 条人工登记'
  ]
  return '质量预检：' + parts.join('；') + '。'
}

/** Inputs are chosen by the trusted service, never taken from a Worker's suggested commands. */
export interface TrustedVerificationInput {
  readonly store: Store
  readonly identity: DeliveryIdentity
  /** Trusted caller binds the current frozen checkout to this full revision. */
  readonly cwd: string
  readonly revision: DeliveryRevision
  readonly acceptance: string
  readonly requiredCommands: readonly VerificationCommand[]
  readonly dependencyFiles?: readonly string[]
  readonly runtimeLabel?: string
  readonly processTreeControl?: ProcessTreeControl
  readonly suggestions?: readonly TestSuggestion[]
}

/**
 * The legacy preflight display and manual registrations remain available, but are not an
 * authority for fast mode. Load the runner's real receipts, including newer failures,
 * incomplete reservations and corrupt rows, so older green results cannot mask them.
 */
export async function collectTrustedVerificationEvidence(input: TrustedVerificationInput) {
  const {store, cwd, acceptance, runtimeLabel, processTreeControl} = input
  const {projectId, taskId, taskRevision, runId} = input.identity
  const {head, tree, base} = input.revision
  const revision = {head, tree, base}
  const commands = [...new Set(input.requiredCommands.map(formatVerificationCommand))]
  const dependencyFiles = input.dependencyFiles === undefined ? undefined : [...input.dependencyFiles]
  const environment = currentTestEnvironment({label: runtimeLabel, processTreeControl})
  const acceptanceHash = hashAcceptance(acceptance)
  const dependencyHash = await hashDependencies(cwd, dependencyFiles)
  // A legacy database with no runner activity has no evidence. Do not initialize tables
  // or mutate the store while collecting a read-only preflight.
  const initialized = store.db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verification_receipts'").get()
  const attempts = initialized
    ? listVerificationReceipts(store.db, {projectId, taskId, taskRevision, runId})
    : []
  const tests: RequiredTests = {revision, acceptanceHash, dependencyHash, environment, commands, attempts}
  return {
    tests,
    suggestions: [...(input.suggestions ?? [])],
    executed: attempts.filter(attempt =>
      /^[0-9a-f]{64}$/.test(attempt.evidenceHash) && attempt.evidenceHash === attempt.verifiedEvidenceHash)
  }
}

/** Only the existing same-version gate can mark a verified execution reusable. */
export async function evaluatePreflightFastGate(input: TrustedVerificationInput,
  facts: Omit<FastGateFacts, 'identity' | 'tests'>) {
  const identity = {...input.identity}
  const {tests} = await collectTrustedVerificationEvidence({...input, identity})
  return evaluateFastModeGate({...facts, identity, tests})
}

export function runQualityPreflight(input: PreflightInput): QualityPreflightResult {
  const {store, task, run, source} = input
  if (!task || typeof task.id !== 'string' || !task.id.trim()) throw new Error('需要待预检的 task')
  if (!run || typeof run.id !== 'string' || !run.id.trim()) throw new Error('需要待预检的 run')
  if (run.taskId !== task.id) throw new Error('run 与 task 不匹配')

  const project = projectContext(store.root)
  const cwd = assertRunWorktree(project, run)
  const frozen = validateSource(project.root, source)
  const files = listTreeFiles(project.root, frozen.tree)
  const changed = changedFiles(project.root, frozen.base, frozen.tree)
  const diff = gitRead(project.root, ['diff', '--check', '--no-ext-diff', '--no-color', frozen.base, frozen.tree, '--'])
  const diffOutput = (diff.stdout + '\n' + diff.stderr).split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean)
  const whitespaceFailure = diff.status === 1 || diff.status === 2
  const gitCheck: QualityPreflightResult['gitCheck'] = {
    command: commandLine(['git', 'diff', '--check', frozen.base, frozen.tree, '--']),
    status: diff.status === 0 ? 'clean' : whitespaceFailure ? 'issues' : 'error',
    exitCode: diff.status,
    issues: whitespaceFailure ? diffOutput : [],
    error: diff.status === 0 || whitespaceFailure ? null : (diffOutput.join('\n') || 'Git 检查失败')
  }

  const fileSet = new Set(files)
  const manager = packageManager(fileSet)
  const suggestions = stackSuggestions(files, changed, file => fileSet.has(file), project.root, frozen.tree, manager)
  const runtime = currentRuntime(input.runtime)
  const records = machineEvidence(store)
  const commands = [...suggestions.directed, ...suggestions.fallback].map(item => item.command)
  const reuse = classifyReuse(records, project.key, frozen.tree, runtime, commands)
  const actual = records.filter(item => item.projectKey === project.key)
    .map(item => item.evidence).filter(item => item.sourceTree === frozen.tree)
  const manual = manualEvidence(store, task.id)

  const diagnostics = [...suggestions.diagnostics]
  if (gitCheck.status === 'issues') diagnostics.push('Git 空白检查发现 ' + gitCheck.issues.length + ' 行问题。')
  if (gitCheck.status === 'error') diagnostics.push('Git 空白检查未能完成。')
  if (run.base && run.base !== frozen.base) diagnostics.push('预检基线来自冻结来源，与 run.base 不同。')
  if (manual.length) diagnostics.push('已找到人工 task.verify 登记；它不作为机器实测复用。')

  return {
    schemaVersion: 1,
    generatedBy: 'quality-preflight/programmatic-v1',
    usedModel: false,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    task: {id: task.id, title: String(task.title ?? ''), acceptance: String(task.acceptance ?? '')},
    run: {id: run.id, status: String(run.status ?? ''), cwd},
    project,
    source: {tree: frozen.tree, base: frozen.base, revision: frozen.revision, head: frozen.head, fileCount: files.length,
      ...sourceFileView(files)},
    changed: {count: changed.length, files: changed.slice(0, MAX_CHANGED_FILES), filesTruncated: changed.length > MAX_CHANGED_FILES},
    gitCheck,
    stack: {id: suggestions.stack, evidence: suggestions.evidence},
    tests: {directed: suggestions.directed, fallback: suggestions.fallback},
    verification: {actual, manual, reuse: reuse.reuse, rejectedReuse: reuse.rejected},
    diagnostics,
    summary: summaryOf({changedCount: changed.length, gitCheck, directedCount: suggestions.directed.length,
      reuseCount: reuse.reuse.length, manualCount: manual.length}),
    cache: {hit: false, ttlMs: 0}
  }
}

/** 角色提示用的有界摘要，只取同树机器证据、Git 空白检查和最小定向命令。 */
export function qualityEvidencePrompt(result: QualityPreflightResult, limit = 1400): string {
  const actual = result.verification.actual
    .filter(item => item.sourceTree === result.source.tree && item.measured)
    .sort((left, right) => {
      const leftGit = left.command === result.gitCheck.command ? 0 : 1
      const rightGit = right.command === result.gitCheck.command ? 0 : 1
      return leftGit - rightGit
    })
  const actualEvents = new Set(actual.map(item => item.origin.eventSeq))
  const machine = actual.slice(0, 2).map(item => {
    const origin = 'task ' + item.origin.taskId + ' / run ' + item.origin.runId + ' / event ' + item.origin.eventSeq
    return '- ' + String(item.command ?? '').slice(0, 360) + ' → ' + item.result +
      (item.exitCode === null ? '' : '（exit ' + item.exitCode + '）；' + origin)
  })
  const reusable = result.verification.reuse
    .filter(item => item.evidence.sourceTree === result.source.tree && !actualEvents.has(item.evidence.origin.eventSeq))
    .slice(0, 2)
    .map(item => '- 复用 ' + item.command.slice(0, 360) + '；来源 task ' + item.evidence.origin.taskId +
      ' / run ' + item.evidence.origin.runId + ' / event ' + item.evidence.origin.eventSeq)
  const directed = result.tests.directed.slice(0, 2).map(item => '- ' + item.command.slice(0, 420))
  const lines = [
    '同版机器预检（文件树 ' + result.source.tree + '）',
    'Git diff --check：' + result.gitCheck.status + '（exit ' + String(result.gitCheck.exitCode) + '）' +
      (result.gitCheck.issues[0] ? '；' + result.gitCheck.issues[0].slice(0, 240) : ''),
    machine.length ? '同树实测：\n' + machine.join('\n') : '同树实测：暂无',
    reusable.length ? '可复用实测：\n' + reusable.join('\n') : '',
    directed.length ? '最小定向命令（执行前仍需用户确认）：\n' + directed.join('\n') :
      '最小定向命令：未从当前冻结树确定；只按已有证据复核。',
    '人工 task.verify 登记不属于机器实测。'
  ]
  return lines.filter(Boolean).join('\n').slice(0, Math.max(400, limit))
}

/**
 * 核心专用入口：在单次预检后登记固定的 git diff --check 结果。
 * 调用方不能传入命令，因此 RPC/模型无法借此执行任意文件。
 */
export function runRecordedQualityPreflight(input: PreflightInput): QualityPreflightResult {
  const startedAt = new Date().toISOString()
  const result = runQualityPreflight(input)
  const runtime = currentRuntime(input.runtime)
  const command = result.gitCheck.command
  const existing = result.verification.actual.find(item => item.command === command &&
    item.sourceTree === result.source.tree && item.runtime?.fingerprint === runtime.fingerprint)
  if (existing) {
    if (existing.result === 'passed' && !result.verification.reuse.some(item => item.command === command)) {
      result.verification.reuse.unshift({command, decision: 'reusable', reason: 'matched',
        evidence: {...existing, reusable: true, reuseBlocker: null}})
    } else if (existing.result !== 'passed' && !result.verification.rejectedReuse.some(item =>
      item.command === command && item.evidence.origin.eventSeq === existing.origin.eventSeq)) {
      result.verification.rejectedReuse.unshift({command, decision: 'blocked', reason: 'not_passed',
        evidence: {...existing, reusable: false, reuseBlocker: 'not_passed'}})
    }
    result.summary = summaryOf({
      changedCount: result.changed.count,
      gitCheck: result.gitCheck,
      directedCount: result.tests.directed.length,
      reuseCount: result.verification.reuse.length,
      manualCount: result.verification.manual.length
    })
    return result
  }

  const evidence = recordExecutedVerification({
    store: input.store,
    taskId: result.task.id,
    runId: result.run.id,
    source: {tree: result.source.tree, base: result.source.base, revision: result.source.revision},
    command,
    result: result.gitCheck.status === 'clean' ? 'passed' : result.gitCheck.status === 'issues' ? 'failed' : 'error',
    exitCode: result.gitCheck.exitCode,
    startedAt,
    finishedAt: new Date().toISOString(),
    summary: result.gitCheck.status === 'issues'
      ? 'git diff --check 检出：' + result.gitCheck.issues.slice(0, 3).join(' | ')
      : result.gitCheck.status === 'clean' ? '冻结文件树没有空白错误。' : 'Git 空白检查未能完成。',
    runtime: input.runtime
  })
  result.verification.actual.unshift(evidence)
  if (evidence.result === 'passed') {
    result.verification.reuse.unshift({command, decision: 'reusable', reason: 'matched',
      evidence: {...evidence, reusable: true, reuseBlocker: null}})
  } else {
    result.verification.rejectedReuse.unshift({command, decision: 'blocked', reason: 'not_passed',
      evidence: {...evidence, reusable: false, reuseBlocker: 'not_passed'}})
  }
  result.summary = summaryOf({
    changedCount: result.changed.count,
    gitCheck: result.gitCheck,
    directedCount: result.tests.directed.length,
    reuseCount: result.verification.reuse.length,
    manualCount: result.verification.manual.length
  })
  return result
}

/**
 * 登记一次已经实际启动并结束的验证。此函数不执行命令，只写入可审计事件。
 * 命令、文件树和运行时环境会一起写入，后续只有四项完全相同时才允许复用。
 */
export function recordExecutedVerification(input: ExecutedVerificationInput): VerificationEvidence {
  const {store, taskId, runId, source} = input
  const task = store.task(nonempty(taskId, 'taskId'))
  const run = store.run(nonempty(runId, 'runId'))
  if (run.taskId !== task.id) throw new Error('run 与 task 不匹配')
  const project = projectContext(store.root)
  assertRunWorktree(project, run)
  const frozen = validateSource(project.root, source)

  const command = nonempty(input.command, '实测命令')
  if (command.length > 2000 || /[\r\n]/.test(command)) throw new Error('实测命令必须是单行文本')
  if (!['passed', 'failed', 'error'].includes(input.result)) throw new Error('实测结果无效')
  if (input.exitCode !== null && !Number.isInteger(input.exitCode)) throw new Error('退出码必须是整数或 null')
  if (input.result === 'passed' && input.exitCode !== 0) throw new Error('通过结果必须记录退出码 0')
  if (input.result === 'failed' && input.exitCode === 0) throw new Error('失败结果不能记录退出码 0')

  const startedAt = nonempty(input.startedAt, '开始时间')
  const finishedAt = nonempty(input.finishedAt, '结束时间')
  const startedMs = Date.parse(startedAt)
  const finishedMs = Date.parse(finishedAt)
  if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs) || finishedMs < startedMs) {
    throw new Error('实测时间范围无效')
  }
  const runtime = currentRuntime(input.runtime)
  const data: StoredEvidenceData = {
    schemaVersion: SCHEMA_VERSION,
    projectKey: project.key,
    sourceTree: frozen.tree,
    revision: frozen.revision,
    command,
    result: input.result,
    exitCode: input.exitCode,
    startedAt,
    finishedAt,
    runtime,
    measured: true,
    taskId: task.id,
    runId: run.id
  }
  const message = '机器实测：' + command + ' → ' + input.result +
    (input.summary?.trim() ? '；' + clipEventText(input.summary.trim(), 1200) : '')
  const eventSeq = store.event(EVIDENCE_EVENT, message, task.id, run.id, data)
  return {
    measured: true,
    command,
    result: input.result,
    exitCode: input.exitCode,
    sourceTree: frozen.tree,
    revision: frozen.revision,
    startedAt,
    finishedAt,
    runtime,
    origin: {kind: 'machine', recorder: 'preflight.verification', taskId: task.id, runId: run.id, eventSeq},
    summary: redactText(message),
    // 单独一条记录尚不知道调用上下文；只有同树且同环境的匹配结果才可标为可复用。
    reusable: false,
    reuseBlocker: 'context_not_checked'
  }
}
