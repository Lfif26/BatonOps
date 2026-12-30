import { verifyElectronDist } from './electron-integrity.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, realpathSync, rmSync, statSync, writeSync
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
// Exact application release inventory. New runtime dependencies require an explicit manifest update.
// Do not derive this from the worktree, Git's index, extensions, or a directory glob.
const RELEASE_APP_FILES = Object.freeze([
  'package.json',
  'ao.cmd',
  '启动调度.cmd',
  '必读-先看我-如何启动.txt',
  '主控操作规则.md',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'docs/quickstart.md',
  'docs/specs/ga-01-recovery.md',
  'docs/dsh-sessions.md',
  '主控创建提示词.txt',
  'scripts/setup-desktop.mjs',
  'scripts/electron-integrity.mjs',
  'desktop/advisor.js',
  'desktop/app.css',
  'desktop/approval-batch.js',
  'desktop/architecture.css',
  'desktop/architecture.js',
  'desktop/assurance.js',
  'desktop/base.css',
  'desktop/board.css',
  'desktop/bridge.mjs',
  'desktop/components.css',
  'desktop/cost-budget.js',
  'desktop/dependencies.css',
  'desktop/dependencies.js',
  'desktop/documents.css',
  'desktop/documents.js',
  'desktop/icons.js',
  'desktop/index.html',
  'desktop/intervention-main.mjs',
  'desktop/intervention.js',
  'desktop/layout.css',
  'desktop/m11-workspace.css',
  'desktop/m11-workspace.js',
  'desktop/main.cjs',
  'desktop/milestones.css',
  'desktop/milestones.js',
  'desktop/onboarding.css',
  'desktop/onboarding.js',
  'desktop/preload.cjs',
  'desktop/profiles.js',
  'desktop/project-commands.mjs',
  'desktop/renderer.js',
  'desktop/runtime-controls.js',
  'desktop/status-map.js',
  'desktop/supervisor-wake.js',
  'desktop/supervisor.js',
  'desktop/task-filter.js',
  'desktop/task-management.js',
  'desktop/tokens.css',
  'desktop/transitions.js',
  'desktop/views/approval-inbox-view.js',
  'desktop/views/flow-views.css',
  'desktop/views/inbox-watchdog.css',
  'desktop/views/milestones-quota.css',
  'desktop/views/milestones-view.js',
  'desktop/views/project-flow-view.js',
  'desktop/views/quota-view.js',
  'desktop/views/task-detail-drawer.js',
  'desktop/views/watchdog-view.js',
  'desktop/views/workbench-view.js',
  'desktop/watchdog.js',
  'desktop/worktrees.js',
  'plugins/acp/adapter.json',
  'plugins/acp/adapter.ts',
  'plugins/acp/presets.ts',
  'plugins/acp/protocol.ts',
  'plugins/codex/adapter.json',
  'plugins/codex/adapter.ts',
  'plugins/codex/history.ts',
  'plugins/codex/native-result.ts',
  'plugins/codex/outbox-bridge.ts',
  'plugins/codex/process.ts',
  'plugins/dsh-bridge/cordis.patch.yml',
  'plugins/dsh-bridge/health.mjs',
  'plugins/dsh-bridge/host.mjs',
  'plugins/dsh-bridge/index.ts',
  'plugins/dsh-bridge/protocol.mjs',
  'plugins/dsh-native/client.js',
  'plugins/dsh-native/export.cjs',
  'plugins/dsh-native/package.json',
  'plugins/dsh-native/web-entry.mjs',
  'plugins/dsh-native/web.mjs',
  'plugins/dsh/adapter.json',
  'plugins/dsh/adapter.ts',
  'plugins/dsh/bridge.ts',
  'plugins/dsh/inspect.cjs',
  'plugins/dsh/interaction.ts',
  'plugins/dsh/managed-tools.mjs',
  'plugins/dsh/native.ts',
  'plugins/dsh/runtime.ts',
  'plugins/dsh/sdk.patch.yml',
  'plugins/dsh/teams.patch.yml',
  'plugins/dsh/teams.ts',
  'plugins/dsh/transport.ts',
  'plugins/opencodex/adapter.json',
  'plugins/opencodex/adapter.ts',
  'src/acceptance-plan.ts',
  'src/advisor.ts',
  'src/assurance.ts',
  'src/business-architecture-service.ts',
  'src/business-architecture.ts',
  'src/cli.ts',
  'src/contracts.ts',
  'src/core.ts',
  'src/cost-budget.ts',
  'src/delivery-gateway.ts',
  'src/delivery-policy.ts',
  'src/document-jobs.ts',
  'src/documents.ts',
  'src/execution-workdir.ts',
  'src/git-async.ts',
  'src/git-delivery.ts',
  'src/git-publish-adapter.ts',
  'src/git.ts',
  'src/global-presets.ts',
  'src/isolation-policy.ts',
  'src/managed-baton-tools.mjs',
  'src/milestone-evidence.ts',
  'src/milestone-ownership.ts',
  'src/milestones.ts',
  'src/modules.ts',
  'src/outbox.ts',
  'src/ownership.ts',
  'src/profile-settings.ts',
  'src/project-brief.ts',
  'src/publish-journal.ts',
  'src/publish-orchestrator.ts',
  'src/repository-verification.ts',
  'src/quality-auto.ts',
  'src/quality-preflight.ts',
  'src/registry.ts',
  'src/repair-limits.ts',
  'src/roles.ts',
  'src/run-transitions.ts',
  'src/runtime-policy.ts',
  'src/server.ts',
  'src/snapshot-summary.ts',
  'src/store.ts',
  'src/supervisor-control.ts',
  'src/supervisor-credential.ts',
  'src/supervisor-wake.ts',
  'src/supervisor.ts',
  'src/task-management.ts',
  'src/telemetry-coalescer.ts',
  'src/transition-control.ts',
  'src/transport.mjs',
  'src/verification-runner.ts',
  'src/watchdog.ts',
  'src/workflow-git.ts',
  'src/workflow-runner.ts',
  'src/worktree-cleanup-service.ts',
  'src/worktree-cleanup.ts',
  'src/worktree-inventory.ts',
  'vendor/marked/LICENSE.md',
  'vendor/marked/marked.esm.js',
])
const LITE_ONLY_RELEASE_APP_FILES = Object.freeze(['安装Electron-45.4.1（预计2至10分钟）.cmd'])
const architecture = 'docs/business-architecture.json'
const example = 'docs/business-architecture.example.json'
const OPTIONAL_RELEASE_APP_FILES = Object.freeze([architecture])

// Only the reviewed four-module example config may cross the release boundary.
// Pin the config (not its private acceptance history) so a repack without the
// example can safely reuse a staged public document, never an arbitrary map.
export function publicArchitecture(input) {
  const {config} = JSON.parse(input)
  if (!Array.isArray(config?.modules) || config.modules.length !== 4 ||
      createHash('sha256').update(JSON.stringify(config)).digest('hex') !==
        '91876d02941d6ae29aba98caf5bfbf523e1a255eda1d1f75794020ec88671046') {
    throw Error('请核对公开架构模块与配置摘要')
  }
  return JSON.stringify({config, acceptedCommits: []}, null, 2) + '\n'
}


export { RELEASE_APP_FILES, LITE_ONLY_RELEASE_APP_FILES, OPTIONAL_RELEASE_APP_FILES }

const USAGE = [
  '用法：node scripts/pack-portable.mjs [选项]',
  '  --out <dir>           输出目录（默认 dist）',
  '  --with-electron       打入 Electron 运行时（默认开启）',
  '  --no-electron         跳过 Electron 运行时，仅打包脚本与前端',
  '  --electron-dir <dir>  指定 Electron dist 目录（须包含 electron.exe）',
  '  --no-zip              仅生成目录，不压缩为 ZIP',
  '  --json                以 JSON 输出打包摘要',
  '  -h, --help            显示帮助'
].join('\n')

function normalizeForCompare(target) {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSameOrInside(parent, candidate) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

function samePath(left, right) {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

function checkPlainEntry(root, candidate, fs = { lstatSync, realpathSync }) {
  const stat = fs.lstatSync(candidate, { bigint: true })
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
    throw new Error('发行输入不是普通文件或目录（拒绝链接或特殊条目）：' + candidate)
  }
  const actual = fs.realpathSync(candidate)
  if (!isSameOrInside(root, actual) || !samePath(candidate, actual)) {
    throw new Error('发行输入真实路径与批准路径不一致：' + candidate)
  }
  return stat
}

function planApplicationFiles(root, { withElectron = true } = {}) {
  if (!checkPlainEntry(root, root).isDirectory()) throw new Error('应用源根必须是普通目录')
  const dirs = new Set([''])
  const files = []
  const groups = [[RELEASE_APP_FILES, false]]
  if (!withElectron) groups.push([LITE_ONLY_RELEASE_APP_FILES, false])
  // Validate the template through exactly the same path and file guards.
  // It is a build input only, not an additional release file.
  groups.push([OPTIONAL_RELEASE_APP_FILES, true], [[example], true])
  for (const [paths, optional] of groups) {
    for (const relative of paths) {
      const source = path.join(root, relative)
      const parts = relative.split('/')
      let dir = ''
      for (const component of parts.slice(0, -1)) {
        dir = path.join(dir, component)
        if (dirs.has(dir)) continue
        try {
          if (!checkPlainEntry(root, path.join(root, dir)).isDirectory()) {
            throw new Error('清单的上级必须是普通目录：' + dir)
          }
          dirs.add(dir)
        } catch (error) {
          if (!optional || error?.code !== 'ENOENT') throw error
          break
        }
      }
      if (!dirs.has(path.dirname(path.normalize(relative))) && parts.length > 1) continue
      let info
      try { info = checkPlainEntry(root, source) }
      catch (error) {
        if (optional && error?.code === 'ENOENT') continue
        throw error
      }
      if (!info.isFile() || info.nlink !== 1n) throw new Error('发行清单条目必须是独立普通文件：' + relative)
      files.push({ source, relative, info })
    }
  }
  return { dirs: [...dirs], files }
}

export function planElectronFiles(root, fs = { lstatSync, realpathSync, readdirSync }) {
  root = path.resolve(root)
  const dirs = []
  const files = []
  const seen = new Set()
  const walk = (relative, info) => {
    const id = String(info.dev) + ':' + String(info.ino)
    if (!info.ino || seen.has(id)) throw new Error('Electron 目录标识无效或重复：' + relative)
    seen.add(id)
    dirs.push(relative)
    const source = path.join(root, relative)
    for (const name of fs.readdirSync(source).sort((a, b) => a.localeCompare(b))) {
      const child = path.join(relative, name)
      const candidate = path.join(root, child)
      const stat = checkPlainEntry(root, candidate, fs)
      if (name.startsWith('.')) throw new Error('Electron 运行时包含非发行隐藏条目：' + child)
      if (stat.isDirectory()) walk(child, stat)
      else {
        if (stat.nlink !== 1n) throw new Error('Electron 运行时必须使用独立普通文件：' + child)
        files.push({ source: candidate, relative: child, info: stat })
      }
    }
  }
  const info = checkPlainEntry(root, root, fs)
  if (!info.isDirectory()) throw new Error('Electron 源根必须是普通目录')
  walk('', info)
  return { dirs, files }
}

function assertWindowsAttributes(root, relativePaths) {
  if (process.platform !== 'win32') return
  // Node's lstat treats junctions and symlinks as links, but does not tell us
  // about every Windows reparse tag. Inspect native metadata before walking.
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'function Check-Entry($p) {',
    '  $attrs = [System.IO.File]::GetAttributes($p)',
    '  $deny = [System.IO.FileAttributes]::ReparsePoint -bor [System.IO.FileAttributes]::Hidden',
    '  if (($attrs -band $deny) -ne 0) { throw "Rejected Windows reparse point or hidden entry: $p" }',
    '  return $attrs',
    '}',
    'if ($env:AO_PACK_PATHS) {',
    '  foreach ($rel in (ConvertFrom-Json -InputObject $env:AO_PACK_PATHS)) {',
    '    $p = if ($rel) { Join-Path $env:AO_PACK_ROOT $rel } else { $env:AO_PACK_ROOT }',
    '    $null = Check-Entry $p',
    '  }',
    '} else {',
    '  $pending = New-Object "System.Collections.Generic.Stack[string]"',
    '  $pending.Push($env:AO_PACK_ROOT)',
    '  while ($pending.Count -ne 0) {',
    '    $p = $pending.Pop()',
    '    $attrs = Check-Entry $p',
    '    if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {',
    '      foreach ($child in [System.IO.Directory]::EnumerateFileSystemEntries($p)) { $pending.Push($child) }',
    '    }',
    '  }',
    '}'
  ].join('\n')
  try {
    execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command], {
      env: {
        ...process.env, AO_PACK_ROOT: root,
        AO_PACK_PATHS: relativePaths ? JSON.stringify(relativePaths) : ''
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8'
    })
  } catch (error) {
    throw new Error('无法验证 Windows 发行输入属性：' + String(error?.stderr || error?.message || error).trim())
  }
}

function sameFile(before, after) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.nlink === after.nlink && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
}

function readVerified(root, entry, consume) {
  const guard = () => {
    const now = checkPlainEntry(root, entry.source)
    if (!sameFile(entry.info, now)) throw new Error('发行输入已变化：' + entry.relative)
  }
  guard()
  const fd = openSync(entry.source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(entry.info, fstatSync(fd, { bigint: true }))) {
      throw new Error('打开的发行输入与批准对象不同：' + entry.relative)
    }
    guard()
    const result = consume(fd)
    if (!sameFile(entry.info, fstatSync(fd, { bigint: true }))) {
      throw new Error('读取过程中发行输入发生变化：' + entry.relative)
    }
    guard()
    return result
  } finally {
    closeSync(fd)
  }
}


function windowsPowerShell() {
  const systemPs = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
  )
  return existsSync(systemPs) ? systemPs : 'powershell.exe'
}


export function parseArgs(argv, cwd = process.cwd(), repoRoot = REPO_ROOT) {
  let outDir = path.join(repoRoot, 'dist')
  let withElectron = true
  let electronDir
  let noZip = false
  let json = false
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--with-electron') {
      withElectron = true
    } else if (arg === '--no-electron') {
      withElectron = false
    } else if (arg === '--no-zip') {
      noZip = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--out') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error('缺少 --out 参数')
      outDir = path.resolve(cwd, value)
      i += 1
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length)
      if (!value) throw new Error('缺少 --out 参数')
      outDir = path.resolve(cwd, value)
    } else if (arg === '--electron-dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error('缺少 --electron-dir 参数')
      electronDir = path.resolve(cwd, value)
      i += 1
    } else if (arg.startsWith('--electron-dir=')) {
      const value = arg.slice('--electron-dir='.length)
      if (!value) throw new Error('缺少 --electron-dir 参数')
      electronDir = path.resolve(cwd, value)
    } else {
      throw new Error('未识别的参数：' + arg)
    }
  }

  return { outDir, withElectron, electronDir, noZip, json, help }
}

function inspectElectronCandidate(dir) {
  const root = path.resolve(dir)
  let info
  try { info = lstatSync(root) }
  catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory() || !samePath(root, realpathSync(root))) {
    throw new Error('Electron 源根必须是独立普通目录：' + root)
  }
  assertWindowsAttributes(root)
  const plan = planElectronFiles(root)
  if (!plan.files.some(file => file.relative === 'electron.exe')) return null
  return { root, ...plan }
}

function resolveElectronInput({ electronDir, repoRoot = REPO_ROOT, env = process.env }) {
  if (electronDir !== undefined) {
    const selected = inspectElectronCandidate(electronDir)
    if (!selected) throw new Error('指定的 Electron 目录无效，缺少 electron.exe：' + electronDir)
    return selected
  }
  const candidates = [
    path.join(repoRoot, 'node_modules', 'electron', 'dist'),
    env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'AgentOrchestrator', 'desktop-runtime', 'node_modules', 'electron', 'dist')
      : undefined
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    const selected = inspectElectronCandidate(candidate)
    if (selected) return selected
  }
  throw new Error(
    '未找到 Electron 运行时目录及 electron.exe。请先运行 npm run setup:desktop，或使用 --electron-dir 指定目录，或使用 --no-electron 构建轻量包。'
  )
}

export function resolveElectronDir(options) {
  return resolveElectronInput(options).root
}

function readPackageVersion(repoRoot, entry) {
  const pkg = readVerified(repoRoot, entry, fd => JSON.parse(readFileSync(fd, 'utf8')))
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : ''
  if (!version || /[/\\]|\.\./.test(version)) {
    throw new Error('package.json 中的 version 无效：' + String(pkg.version))
  }
  return version
}


function createWindowsZip(stageDir, zipPath) {
  if (process.platform !== 'win32') {
    throw new Error('ZIP 打包仅支持 Windows（非 Windows 平台请使用 --no-zip 仅生成目录）')
  }
  const powershell = windowsPowerShell()
  const command = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    'Import-Module (Join-Path $PSHOME "Modules\\Microsoft.PowerShell.Archive\\Microsoft.PowerShell.Archive.psd1")',
    'Compress-Archive -LiteralPath $env:AO_PACK_SRC -DestinationPath $env:AO_PACK_DEST -CompressionLevel Optimal -Force'
  ].join('; ')
  try {
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      env: { ...process.env, AO_PACK_SRC: stageDir, AO_PACK_DEST: zipPath },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8'
    })
  } catch (error) {
    const detail = String(error?.stderr || error?.stdout || error?.message || '').trim()
    throw new Error('创建 ZIP 压缩包失败：' + (detail || 'Compress-Archive 执行出错'))
  }
  if (!existsSync(zipPath) || !statSync(zipPath).isFile()) {
    throw new Error('压缩完成但未生成目标 ZIP 文件：' + zipPath)
  }
  const size = statSync(zipPath).size
  if (size <= 0) throw new Error('生成的 ZIP 文件为空：' + zipPath)
  return size
}

// The source guide also contains a developer's local replay log. Only its
// public usage section goes into either portable package, never the samples.
function portableDshGuide(source,entry) {
  if (entry.info.size > 1024n*1024n) throw Error('DSH 说明文件过大')
  const input = readFileSync(source)
  if (BigInt(input.length)!==entry.info.size) throw Error('DSH 说明文件已变化')
  const intro = input.toString('utf8').split(/^## /m,1)[0].trimEnd()
  if (!intro.startsWith('# 在 Windows 打开 DSH 会话') ||
      !intro.includes('在 DSH 原生 Web 续聊') || !intro.includes('生成桌面导入 ZIP') ||
      /本机复验|[a-z]:[\\/]|session-[\da-f-]{8,}|\b[RA]-[\da-f-]{6,}|\b[\da-f]{64}\b/i.test(intro)) {
    throw Error('请核对 DSH 用户指南的公开范围')
  }
  return Buffer.from(intro+'\n')
}

export function packPortable(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT)
  const outDir = path.resolve(options.outDir ?? path.join(repoRoot, 'dist'))
  const withElectron = options.withElectron ?? true
  const noZip = options.noZip ?? false
  const env = options.env ?? process.env

  const appPlan = planApplicationFiles(repoRoot, { withElectron })
  assertWindowsAttributes(repoRoot, [...appPlan.dirs, ...appPlan.files.map(entry => entry.relative)])
  const version = readPackageVersion(repoRoot, appPlan.files[0])
  const template = appPlan.files.find(entry => entry.relative === example)
  const destination = appPlan.files.find(entry => entry.relative === architecture)
  let publicMap
  if (destination) {
    const input = template ?? destination
    publicMap = readVerified(repoRoot, input, fd => {
      if (input.info.size > 1024n * 1024n) throw Error('架构示例文件过大')
      const bytes = readFileSync(fd)
      if (BigInt(bytes.length) !== input.info.size) throw Error('架构示例文件已变化')
      return Buffer.from(publicArchitecture(new TextDecoder('utf-8', {fatal:true}).decode(bytes)))
    })
  }

  const releaseName = withElectron ? `BatonOps-v${version}-win-x64` : `BatonOps-v${version}-win-x64-lite`
  const stageDir = path.join(outDir, releaseName)
  const targetZipPath = path.join(outDir, releaseName + '.zip')

  // Guard against accidental deletion of the repository itself.
  if (isSameOrInside(stageDir, repoRoot)) {
    throw new Error('输出目录不能覆盖源码仓库：' + stageDir)
  }

  const electronPlan = withElectron ? resolveElectronInput({ electronDir: options.electronDir, repoRoot, env }) : null
  if (electronPlan && (isSameOrInside(electronPlan.root, stageDir) || isSameOrInside(stageDir, electronPlan.root))) {
    throw new Error('Electron 源目录与输出目录重叠：' + electronPlan.root)
  }


  if (!noZip && process.platform !== 'win32') {
    throw new Error('ZIP 打包仅支持 Windows（非 Windows 平台请使用 --no-zip 仅生成目录）')
  }

  if (electronPlan) verifyElectronDist(electronPlan.root, options.expectedElectronSha256)
  mkdirSync(outDir, { recursive: true })
  rmSync(stageDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  if (!noZip) {
    rmSync(targetZipPath, { force: true, maxRetries: 6, retryDelay: 100 })
  }
  mkdirSync(stageDir, { recursive: true })

  let fileCount = 0
  let totalBytes = 0

  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const copyFileCounted = (root, entry, dest) => {
    mkdirSync(path.dirname(dest), { recursive: true })
    readVerified(root, entry, source => {
      const target = openSync(dest, 'wx')
      try {
        if (entry === destination) {
          if (writeSync(target, publicMap) !== publicMap.length) throw Error('公开架构写入不完整')
          fileCount++
          totalBytes += publicMap.length
          return
        }
        if (root===repoRoot && entry.relative==='docs/dsh-sessions.md') {
          const guide = portableDshGuide(source,entry)
          if (writeSync(target,guide)!==guide.length) throw Error('DSH 用户指南写入不完整')
          fileCount++
          totalBytes += guide.length
          return
        }
        let copied = 0
        for (;;) {
          const n = readSync(source, buffer, 0, buffer.length, null)
          if (!n) break
          for (let at = 0; at < n; ) {
            const written = writeSync(target, buffer, at, n - at)
            if (!written) throw new Error('写入发行暂存文件失败：' + entry.relative)
            at += written
          }
          copied += n
        }
        if (BigInt(copied) !== entry.info.size) throw new Error('发行输入大小发生变化：' + entry.relative)
        fileCount += 1
        totalBytes += copied
      } finally {
        closeSync(target)
      }
    })
  }

  let electronSha256, zipBytes
  try {
    for (const entry of appPlan.files) {
      if (entry !== template) copyFileCounted(repoRoot, entry, path.join(stageDir, entry.relative))
    }

    if (electronPlan) {
      const electronDest = path.join(stageDir, 'node_modules', 'electron', 'dist')
      for (const entry of electronPlan.files) {
        copyFileCounted(electronPlan.root, entry, path.join(electronDest, entry.relative))
      }
      electronSha256 = verifyElectronDist(electronDest, options.expectedElectronSha256)
    }

    zipBytes = noZip ? 0 : createWindowsZip(stageDir, targetZipPath)
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    if (!noZip) rmSync(targetZipPath, { force: true, maxRetries: 6, retryDelay: 100 })
    throw error
  }
  return {
    version,
    stageDir,
    zipPath: noZip ? null : targetZipPath,
    withElectron,
    electronSha256,
    fileCount,
    totalBytes,
    zipBytes
  }
}

function isMainModule() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    const target = realpathSync(path.resolve(entry))
    return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
  } catch {
    const self = path.resolve(fileURLToPath(import.meta.url))
    const target = path.resolve(entry)
    return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(USAGE)
    return
  }
  const summary = packPortable(parsed)
  if (parsed.json) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }
  const mb = bytes => (bytes / (1024 * 1024)).toFixed(2) + ' MB'
  console.log(`已生成绿色便携包：BatonOps v${summary.version}`)
  console.log(`  目录：${summary.stageDir}`)
  console.log(`  文件数：${summary.fileCount}，总大小：${mb(summary.totalBytes)}，含 Electron：${summary.withElectron ? '是' : '否'}`)
  if (summary.zipPath) {
    console.log(`  压缩包：${summary.zipPath}（${mb(summary.zipBytes)}）`)
  }
}

if (isMainModule()) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
