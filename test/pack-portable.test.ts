import { createHash } from 'node:crypto'
import { verifyElectronDist, ELECTRON_SHA256 } from '../scripts/electron-integrity.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { uiLaunchSpec, verifiedUiExecutable } from '../src/cli.ts'
import { packPortable, planElectronFiles } from '../scripts/pack-portable.mjs'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pack-portable.mjs')
const PKG_VERSION = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version

function createTempRoot(t: test.TestContext, prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    assert.equal(existsSync(root), false)
  })
  return root
}

const expectedElectronSha256 = createHash('sha256').update('mock-electron-binary').digest('hex')

function createMockElectronDist(parent: string) {
  const distDir = path.join(parent, 'mock-electron-dist')
  mkdirSync(path.join(distDir, 'locales'), { recursive: true })
  writeFileSync(path.join(distDir, 'version'), '45.4.1')
  writeFileSync(path.join(distDir, 'electron.exe'), 'mock-electron-binary')
  writeFileSync(path.join(distDir, 'locales', 'zh-CN.pak'), 'mock-locale')
  return distDir
}

function initGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true })
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  )
  execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q', '-b', 'main', dir], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1' },
    windowsHide: true
  })
  return realpathSync(dir)
}

function listAllRelativePaths(rootDir: string): string[] {
  const found: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      const rel = path.relative(rootDir, full).replace(/\\/g, '/')
      found.push(rel)
      if (entry.isDirectory()) walk(full)
    }
  }
  walk(rootDir)
  return found
}

function runPack(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return execFileSync(process.execPath, [PACK_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
}

function checkPublicArchitecture(directory: string) {
  const {config} = JSON.parse(readFileSync(path.join(REPO_ROOT,'docs/business-architecture.example.json'),'utf8'))
  const body = readFileSync(path.join(directory,'docs/business-architecture.json'),'utf8')
  assert.equal(config.modules.length, 4)
  assert.equal(body, JSON.stringify({config, acceptedCommits:[]}, null, 2) + '\n')
  assert.doesNotMatch(body, /[a-f0-9]{40}|T-[a-f0-9]{8}-[a-f0-9]{3}/i)
  assert.equal(existsSync(path.join(directory,'docs/business-architecture.example.json')), false)
}

function checkPublicGuide(directory: string) {
  const guide = readFileSync(path.join(directory,'docs/dsh-sessions.md'),'utf8')
  assert.match(guide,/在 DSH 原生 Web 续聊/)
  assert.match(guide,/生成桌面导入 ZIP/)
  assert.doesNotMatch(guide,/本机复验|[a-z]:[\\/]|session-[\da-f-]{8,}|\b[RA]-[\da-f-]{6,}|\b[\da-f]{64}\b/i)
  assert.ok(existsSync(path.join(directory,'docs/specs/ga-01-recovery.md')))
}

function onlyFiles(root: string) {
  return listAllRelativePaths(root).filter(rel => statSync(path.join(root, rel)).isFile()).sort()
}

function zipEntries(file: string): string[] {
  const output = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    [
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:AO_TEST_ZIP)',
      'try { ConvertTo-Json -Compress -InputObject @($zip.Entries | Where-Object { $_.Name } | ForEach-Object { $_.FullName }) } finally { $zip.Dispose() }'
    ].join('; ')
  ], { env: { ...process.env, AO_TEST_ZIP: file }, windowsHide: true, encoding: 'utf8' })
  return (JSON.parse(output.trim().replace(/^\uFEFF/, '')) as string[])
    .map(rel => rel.replace(/\\/g, '/')).sort()
}

test('Electron input planner fails closed on link metadata, redirected canonical paths and repeated directory identities', () => {
  // Metadata-only cases: no links, reparse points, or unsafe containing trees are created.
  const root = path.resolve('pack-runtime-fixture')
  const entry = path.join(root, 'placeholder')
  const dir = (ino: bigint) => ({
    dev: 1n, ino, nlink: 1n, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false
  })
  const mock = {
    lstatSync: (candidate: string) => candidate === root ? dir(10n) : dir(11n),
    realpathSync: (candidate: string) => candidate,
    readdirSync(candidate: string) {
      assert.equal(candidate, root, 'must not walk a rejected child')
      return ['placeholder']
    }
  }
  assert.throws(() => planElectronFiles(root, {
    ...mock,
    lstatSync(candidate: string) {
      return candidate === entry ? { ...dir(11n), isSymbolicLink: () => true } : dir(10n)
    },
    realpathSync(candidate: string) {
      assert.equal(candidate, root, 'must reject link before resolving its target')
      return candidate
    }
  }), /拒绝链接/)
  assert.throws(() => planElectronFiles(root, {
    ...mock,
    realpathSync: (candidate: string) => candidate === entry
      ? path.resolve(root, '..', 'unapproved-runtime-fixture') : candidate
  }), /真实路径与批准路径不一致/)
  assert.throws(() => planElectronFiles(root, {
    ...mock, lstatSync: () => dir(10n)
  }), /目录标识无效或重复/)
})


test('pack-portable --no-zip stages runtime whitelist, excludes forbidden/test files, and runs from non-Git portable dir', async t => {
  const root = createTempRoot(t, 'ao-pack-portable-')
  const mockElectron = createMockElectronDist(root)
  const outDir = path.join(root, 'out')

  const summary = packPortable({ noZip: true, electronDir: mockElectron, outDir, expectedElectronSha256 })
  assert.equal(summary.electronSha256, expectedElectronSha256)

  assert.equal(summary.version, PKG_VERSION)
  assert.equal(summary.stageDir, path.join(outDir, `BatonOps-v${PKG_VERSION}-win-x64`))
  assert.equal(summary.zipPath, null)
  assert.equal(summary.withElectron, true)
  assert.equal(summary.zipBytes, 0)
  assert.ok(summary.fileCount > 40, `unexpectedly small fileCount: ${summary.fileCount}`)
  assert.ok(summary.totalBytes > 0)

  const staged = summary.stageDir
  // 1. Verify runtime whitelist files exist
  for (const rel of [
    'src/cli.ts',
    'src/server.ts',
    'src/core.ts',
    'src/managed-baton-tools.mjs',
    'src/milestones.ts',
    'desktop/main.cjs',
    'desktop/index.html',
    'ao.cmd',
    '启动调度.cmd',
    'package.json',
    'README.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'vendor/marked/LICENSE.md',
    'docs/quickstart.md',
    'docs/specs/ga-01-recovery.md',
    'docs/dsh-sessions.md',
    '主控创建提示词.txt',
    'scripts/setup-desktop.mjs',
    'plugins/codex/adapter.ts',
    'plugins/dsh/adapter.ts',
    'plugins/dsh/managed-tools.mjs',
    'plugins/opencodex/adapter.ts',
    'vendor/marked/marked.esm.js',
    'node_modules/electron/dist/electron.exe',
    'node_modules/electron/dist/locales/zh-CN.pak'
  ]) {
    assert.equal(existsSync(path.join(staged, rel)), true, `expected runtime file: ${rel}`)
  }
  if (existsSync(path.join(REPO_ROOT, 'docs', 'business-architecture.json'))) {
    assert.equal(existsSync(path.join(staged, 'docs', 'business-architecture.json')), true)
  }

  // 2. Verify forbidden files and directories do NOT exist
  for (const forbidden of [
    '.git',
    '.ao',
    'test',
    'dist',
    'docs/临时使用提示词.md',
    'docs/research',
    'desktop/intervention-electron.cjs',
    '安装Electron-45.4.1（预计2至10分钟）.cmd',
    'plugins/dsh/test',
    'plugins/dsh-bridge/test',
    'plugins/dsh-native/verify.mjs'
  ]) {
    assert.equal(existsSync(path.join(staged, forbidden)), false, `forbidden entry leaked: ${forbidden}`)
  }
  checkPublicGuide(staged)
  checkPublicArchitecture(staged)
  const allPaths = listAllRelativePaths(staged)
  assert.deepEqual(
    allPaths.filter(rel => /\.test\.[^/]+$/i.test(rel)),
    [],
    'no *.test.* files should be staged'
  )
  assert.deepEqual(
    onlyFiles(staged).filter(rel => rel.startsWith('docs/')),
    ['docs/business-architecture.json','docs/dsh-sessions.md','docs/quickstart.md','docs/specs/ga-01-recovery.md'],
    'only the four approved documents may be staged under docs/'
  )

  // 3. Verify staged CLI works in non-Git portable folder (no crash, opens onboarding without --project)
  const helpOut = execFileSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(staged, 'src', 'cli.ts'), 'help'],
    { cwd: staged, encoding: 'utf8', windowsHide: true }
  )
  assert.match(helpOut, /ao ui/)
  assert.ok(allPaths.includes('src/repository-verification.ts'))

  // Import staged src/cli.ts and src/milestones.ts directly from the non-Git portable folder
  const stagedCli = await import(pathToFileURL(path.join(staged, 'src', 'cli.ts')).href)
  await import(pathToFileURL(path.join(staged, 'src', 'milestones.ts')).href)

  const portableSpec = stagedCli.uiLaunchSpec([], staged, staged, {
    LOCALAPPDATA: '',
    ELECTRON_RUN_AS_NODE: '1'
  }, process.execPath)
  assert.equal(portableSpec.exe, path.join(staged, 'node_modules', 'electron', 'dist', 'electron.exe'))
  assert.deepEqual(portableSpec.args, [path.join(staged, 'desktop', 'main.cjs')])
  assert.equal(portableSpec.cwd, path.resolve(staged))
  assert.equal(portableSpec.project, null)
  assert.equal(portableSpec.env.AO_NODE_BIN, process.execPath)
  assert.equal('ELECTRON_RUN_AS_NODE' in portableSpec.env, false)
})

test('uiLaunchSpec preserves Git in-repo launch, handles explicit non-Git --project, and honors Electron lookup order', t => {
  const root = createTempRoot(t, 'ao-ui-launch-')
  const appDir = path.join(root, 'portable-app')
  mkdirSync(path.join(appDir, 'desktop'), { recursive: true })
  const bundledExe = path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe')
  mkdirSync(path.dirname(bundledExe), { recursive: true })
  writeFileSync(bundledExe, 'bundled-electron')

  const overrideExe = path.join(root, 'override-electron.exe')
  writeFileSync(overrideExe, 'override-electron')

  const localAppData = path.join(root, 'localappdata')
  const runtimeExe = path.join(localAppData, 'AgentOrchestrator', 'desktop-runtime', 'node_modules', 'electron', 'dist', 'electron.exe')
  mkdirSync(path.dirname(runtimeExe), { recursive: true })
  writeFileSync(runtimeExe, 'runtime-electron')

  const gitRepo = initGitRepo(path.join(root, 'sample-repo'))
  const gitSubdir = path.join(gitRepo, 'packages', 'sub')
  mkdirSync(gitSubdir, { recursive: true })

  const nonGitDir = path.join(root, 'plain-folder')
  mkdirSync(nonGitDir, { recursive: true })

  // A. In-repo developer launch (no --project, cwd inside Git repo subdir) -> passes --project=<gitRoot> and cwd=<gitRoot>
  const inRepo = uiLaunchSpec([], gitSubdir, appDir, { LOCALAPPDATA: localAppData }, 'C:\\node.exe')
  assert.equal(inRepo.exe, bundledExe)
  assert.deepEqual(inRepo.args, [path.join(appDir, 'desktop', 'main.cjs'), '--project=' + gitRepo])
  assert.equal(inRepo.cwd, gitRepo)
  assert.equal(inRepo.project, gitRepo)
  assert.equal(inRepo.env.AO_NODE_BIN, 'C:\\node.exe')

  // B. Non-Git portable launch (no --project, cwd is non-Git) -> NO --project=, cwd=appDir
  const nonGit = uiLaunchSpec([], nonGitDir, appDir, { LOCALAPPDATA: localAppData })
  assert.deepEqual(nonGit.args, [path.join(appDir, 'desktop', 'main.cjs')])
  assert.equal(nonGit.cwd, appDir)
  assert.equal(nonGit.project, null)

  // C. Explicit --project pointing to a non-Git dir -> resolves path instead of crashing, passes --project=<dir>
  const explicitNonGit = uiLaunchSpec(['--project', nonGitDir], appDir, appDir, { LOCALAPPDATA: localAppData })
  assert.deepEqual(explicitNonGit.args, [path.join(appDir, 'desktop', 'main.cjs'), '--project=' + path.resolve(nonGitDir)])
  assert.equal(explicitNonGit.cwd, path.resolve(nonGitDir))
  assert.equal(explicitNonGit.project, path.resolve(nonGitDir))

  // D. Explicit --project=<gitSubdir> -> resolves to Git root
  const explicitGit = uiLaunchSpec(['--project=' + gitSubdir], nonGitDir, appDir, { LOCALAPPDATA: localAppData })
  assert.deepEqual(explicitGit.args, [path.join(appDir, 'desktop', 'main.cjs'), '--project=' + gitRepo])
  assert.equal(explicitGit.cwd, gitRepo)
  assert.equal(explicitGit.project, gitRepo)

  // E. Explicit --project pointing to nonexistent dir -> passes --project=<resolved>, cwd falls back to appDir
  const missingDir = path.join(root, 'does-not-exist')
  const explicitMissing = uiLaunchSpec(['--project', missingDir], appDir, appDir, { LOCALAPPDATA: localAppData })
  assert.deepEqual(explicitMissing.args, [path.join(appDir, 'desktop', 'main.cjs'), '--project=' + path.resolve(missingDir)])
  assert.equal(explicitMissing.cwd, appDir)

  // F. Electron lookup order: AO_ELECTRON > app/node_modules > LOCALAPPDATA > fail closed
  const byOverride = uiLaunchSpec([], nonGitDir, appDir, { AO_ELECTRON: overrideExe, LOCALAPPDATA: localAppData })
  assert.equal(byOverride.exe, overrideExe)

  const appWithoutBundled = path.join(root, 'app-no-electron')
  mkdirSync(appWithoutBundled, { recursive: true })
  const byLocalAppData = uiLaunchSpec([], nonGitDir, appWithoutBundled, { LOCALAPPDATA: localAppData })
  assert.equal(byLocalAppData.exe, runtimeExe)

  assert.throws(
    () => uiLaunchSpec([], nonGitDir, appWithoutBundled, {}),
    /未找到桌面运行文件/
  )
})

// Simulate npm entirely offline. The installer must always target a fresh
// sibling, never the active package or its previous install.js.
function offlineNpm(root:string) {
  const file = path.join(root,'offline-npm.cjs')
  writeFileSync(file,[
    "const fs = require('node:fs'), path = require('node:path')",
    "const dest = process.argv[process.argv.indexOf('--prefix')+1]",
    "if (!path.basename(dest).startsWith('.electron-staging-') || fs.readdirSync(dest).length) process.exit(2)",
    "if (!process.argv.includes('electron@45.4.1')) process.exit(3)",
    "const pkg = path.join(dest,'node_modules','electron')",
    "fs.mkdirSync(path.join(pkg,'dist'),{recursive:true})",
    "fs.writeFileSync(path.join(pkg,'install.js'),'// offline fixture')",
    "fs.writeFileSync(path.join(pkg,'dist','version'),'45.4.1')",
    "fs.writeFileSync(path.join(pkg,'dist','electron.exe'),process.env.FIXTURE_BINARY || 'mock-electron-binary')"
  ].join('\n'))
  return file
}

test('Lite setup activates only a verified stage; failures preserve the previous runtime and ui rejects unverified files',
  {skip:process.platform!=='win32'},async t=>{
  const root=createTempRoot(t,'lite-')
  const app=packPortable({noZip:true,withElectron:false,outDir:path.join(root,'out')}).stageDir
  const env={...process.env,LOCALAPPDATA:root,AO_ELECTRON:'',npm_execpath:offlineNpm(root)}
  const parent=path.join(root,'AgentOrchestrator')
  const runtime=path.join(parent,'desktop-runtime')
  const dist=path.join(runtime,'node_modules','electron','dist')
  const exe=path.join(dist,'electron.exe')
  const run=(args:string[],extra={})=>execFileSync(process.execPath,args,{
    cwd:app,env:{...env,...extra},windowsHide:true,encoding:'utf8',stdio:'pipe'
  })
  const setup=['scripts/setup-desktop.mjs']
  const ui=['--disable-warning=ExperimentalWarning','src/cli.ts','ui']
  const mismatch=(err:any)=>err.status!==0 && /SHA-256 不匹配/.test(err.stderr)
  assert.throws(()=>run(setup),mismatch)
  assert.deepEqual(readdirSync(parent),[])
  assert.throws(()=>run(ui),(err:any)=>/BatonOps Lite 轻量包.*Full 完整包/.test(err.stderr))
  mkdirSync(dist,{recursive:true})
  writeFileSync(path.join(dist,'version'),'45.4.1')
  writeFileSync(exe,'mock-electron-binary')
  assert.throws(()=>run(ui,{AO_SKIP_ELECTRON_VERIFY:'1',EXPECTED_ELECTRON_SHA256:expectedElectronSha256}),mismatch)
  assert.throws(()=>run(ui,{AO_ELECTRON:exe}),mismatch)
  const other=path.join(dist,'other.exe')
  writeFileSync(other,'unverified')
  assert.throws(()=>run(ui,{AO_ELECTRON:other}),(err:any)=>/必须为 electron.exe/.test(err.stderr))
  assert.throws(()=>verifiedUiExecutable(exe),/SHA-256 不匹配/)

  // A disposable test package pins a known synthetic binary instead of
  // downloading Electron. No test switches exist on the shipped launcher.
  const pins=path.join(app,'scripts','electron-integrity.mjs')
  const original=readFileSync(pins,'utf8')
  assert.ok(original.includes(ELECTRON_SHA256))
  writeFileSync(pins,original.replace(ELECTRON_SHA256,expectedElectronSha256))
  assert.match(run(setup),/已就绪/)
  assert.equal(existsSync(other),false)
  const cli=await import(pathToFileURL(path.join(app,'src','cli.ts')).href)
  const launch=()=>cli.verifiedUiExecutable(cli.uiLaunchSpec([],app,app,env).exe)
  assert.equal(launch(),exe)
  const id=statSync(runtime,{bigint:true}).ino
  writeFileSync(path.join(runtime,'keep'),'previous')
  assert.throws(()=>run(setup,{FIXTURE_BINARY:'bad binary'}),mismatch)
  assert.throws(()=>run(setup,{npm_execpath:path.join(root,'missing.cjs')}),/安装 Electron 失败/)
  assert.equal(launch(),exe)
  assert.equal(statSync(runtime,{bigint:true}).ino,id)
  assert.equal(readFileSync(path.join(runtime,'keep'),'utf8'),'previous')
  assert.deepEqual(readdirSync(parent),['desktop-runtime'])
  writeFileSync(path.join(dist,'version'),'45.4.2')
  assert.throws(()=>run(ui),(err:any)=>/版本不匹配/.test(err.stderr))
})

test('pack-portable supports --no-electron (-lite), coexists with --with-electron in same outDir, fails closed when electron.exe is missing, and builds valid Windows ZIPs', t => {
  const root = createTempRoot(t, 'ao-pack-zip-')
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['pack:portable:lite'], 'node scripts/pack-portable.mjs --no-electron')
  const outShared = path.join(root, 'out-shared')
  const mockElectron = createMockElectronDist(root)

  // Both --with-electron and --no-electron stage into distinct dirs in the same --out directory without overwriting each other.
  const fullStageSummary = packPortable({ noZip: true, electronDir: mockElectron, outDir: outShared, expectedElectronSha256 })
  const noElectronSummary = JSON.parse(runPack(['--no-electron', '--no-zip', '--out', outShared, '--json']))
  assert.equal(fullStageSummary.withElectron, true)
  assert.equal(fullStageSummary.stageDir, path.join(outShared, `BatonOps-v${PKG_VERSION}-win-x64`))
  assert.equal(noElectronSummary.withElectron, false)
  assert.equal(noElectronSummary.stageDir, path.join(outShared, `BatonOps-v${PKG_VERSION}-win-x64-lite`))
  assert.equal(existsSync(path.join(fullStageSummary.stageDir, 'node_modules', 'electron', 'dist', 'electron.exe')), true)
  assert.equal(existsSync(path.join(fullStageSummary.stageDir, 'LICENSE')), true)
  assert.equal(existsSync(path.join(fullStageSummary.stageDir, 'docs', 'quickstart.md')), true)
  assert.equal(existsSync(path.join(fullStageSummary.stageDir, '【先读】使用流程-preview.md')), false)
  assert.equal(existsSync(path.join(fullStageSummary.stageDir, '主控创建提示词.txt')), true)
  assert.equal(existsSync(path.join(fullStageSummary.stageDir, '安装Electron-45.4.1（预计2至10分钟）.cmd')), false)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, 'node_modules', 'electron', 'dist', 'electron.exe')), false)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, 'LICENSE')), true)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, 'docs', 'quickstart.md')), true)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, '【先读】使用流程-preview.md')), false)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, '主控创建提示词.txt')), true)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, '安装Electron-45.4.1（预计2至10分钟）.cmd')), true)
  assert.equal(existsSync(path.join(noElectronSummary.stageDir, '启动调度.cmd')), true)

  // Real subprocess check: in a non-Git portable dir, `cli.ts ui` bypasses projectRoot (reaching Electron lookup),
  // while non-ui commands like `cli.ts status` still require a Git repository.
  const stagedNoElectron = noElectronSummary.stageDir
  assert.equal(existsSync(path.join(stagedNoElectron, 'scripts/electron-integrity.mjs')), true)
  assert.equal(existsSync(path.join(stagedNoElectron, 'src', 'repository-verification.ts')), true)
  for (const stage of [fullStageSummary.stageDir, stagedNoElectron]) {
    for (const file of ['必读-先看我-如何启动.txt', '主控操作规则.md']) {
      assert.deepEqual(readFileSync(path.join(stage, file)), readFileSync(path.join(REPO_ROOT, file)))
    }
    assert.equal(existsSync(path.join(stage, 'scripts/check-oss-readiness.mjs')), false)
    checkPublicArchitecture(stage)
  }
  if (process.platform === 'win32') {
    // Exercise the shipped setup entry point offline, with an isolated synthetic runtime.
    const pkgDir = path.join(root, 'AgentOrchestrator/desktop-runtime/node_modules/electron')
    const fakeDist = path.join(pkgDir, 'dist')
    mkdirSync(fakeDist, { recursive: true })
    writeFileSync(path.join(pkgDir, 'package.json'), '{"version":"45.4.1"}')
    writeFileSync(path.join(pkgDir, 'install.js'), '// offline')
    writeFileSync(path.join(fakeDist, 'version'), '45.4.1')
    writeFileSync(path.join(fakeDist, 'electron.exe'), 'mock-electron-binary')
    assert.throws(() => execFileSync(process.execPath, ['scripts/setup-desktop.mjs'], {
      cwd: stagedNoElectron, env: { ...process.env, LOCALAPPDATA: root, npm_execpath:offlineNpm(root), AO_SKIP_ELECTRON_VERIFY: '1' },
      encoding: 'utf8', windowsHide: true, stdio: 'pipe'
    }), (err: any) => err.status !== 0 && /SHA-256 不匹配/.test(err.stderr) && !err.stdout.includes('已就绪'))
  }
  const cleanEnv = { ...process.env, LOCALAPPDATA: '', AO_ELECTRON: '' }
  assert.throws(
    () => execFileSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.join(stagedNoElectron, 'src', 'cli.ts'), 'ui'],
      { cwd: stagedNoElectron, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    ),
    err => /BatonOps Lite 轻量包.*Full 完整包/.test(String((err as any)?.stderr ?? ''))
  )
  assert.throws(
    () => execFileSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.join(stagedNoElectron, 'src', 'cli.ts'), 'status'],
      { cwd: stagedNoElectron, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    ),
    err => !/未找到桌面运行文件|BatonOps Lite 轻量包/.test(String((err as any)?.stderr ?? ''))
  )

  // Missing electron.exe fails closed with clear Chinese error
  const emptyDir = path.join(root, 'empty-electron')
  mkdirSync(emptyDir, { recursive: true })
  assert.throws(
    () => runPack(['--no-zip', '--electron-dir', emptyDir, '--out', path.join(root, 'out-fail')]),
    err => /electron\.exe/.test(String((err as any)?.stderr ?? (err as any)?.message ?? ''))
  )

  // Real Windows ZIP creation removes stale zip, preserves UTF-8 Chinese filename (启动调度.cmd),
  // and keeps full + lite ZIPs coexisting cleanly in the same output directory.
  if (process.platform === 'win32') {
    const outZip = path.join(root, 'out-zip')
    mkdirSync(outZip, { recursive: true })
    const expectedZip = path.join(outZip, `BatonOps-v${PKG_VERSION}-win-x64.zip`)
    const expectedLiteZip = path.join(outZip, `BatonOps-v${PKG_VERSION}-win-x64-lite.zip`)
    writeFileSync(expectedZip, 'stale-zip-content')
    writeFileSync(expectedLiteZip, 'stale-lite-zip-content')

    const appFiles = onlyFiles(stagedNoElectron)
    // All bytes are harmless sentinels. The input is a disposable non-Git
    // source copy, never the checked-out files or the actual runtime cache.
    for (const rel of [
      'src/.env', 'desktop/.npmrc', 'plugins/codex/local-only.ts',
      'vendor/marked/local-only.js', '.env', 'docs/local-note.md'
    ]) {
      const p = path.join(stagedNoElectron, rel)
      mkdirSync(path.dirname(p), { recursive: true })
      writeFileSync(p, 'harmless non-release fixture')
    }
    const zipSummary = packPortable({ repoRoot: stagedNoElectron, electronDir: mockElectron, outDir: outZip, expectedElectronSha256 })
    assert.equal(zipSummary.stageDir, path.join(outZip, `BatonOps-v${PKG_VERSION}-win-x64`))
    assert.equal(zipSummary.zipPath, expectedZip)
    assert.ok(zipSummary.zipBytes > 1000, `expected valid zip bytes, got ${zipSummary.zipBytes}`)

    const liteZipSummary = packPortable({ repoRoot: stagedNoElectron, withElectron: false, outDir: outZip })
    assert.equal(liteZipSummary.stageDir, path.join(outZip, `BatonOps-v${PKG_VERSION}-win-x64-lite`))
    assert.equal(liteZipSummary.zipPath, expectedLiteZip)
    assert.ok(liteZipSummary.zipBytes > 1000, `expected valid lite zip bytes, got ${liteZipSummary.zipBytes}`)

    // Both full and lite artifacts coexist without clobbering each other.
    assert.equal(existsSync(expectedZip), true)
    assert.equal(existsSync(expectedLiteZip), true)
    assert.equal(existsSync(zipSummary.stageDir), true)
    assert.equal(existsSync(liteZipSummary.stageDir), true)

    const extractDir = path.join(root, 'extracted')
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; Import-Module (Join-Path $PSHOME \"Modules\\Microsoft.PowerShell.Archive\\Microsoft.PowerShell.Archive.psd1\"); Expand-Archive -LiteralPath $env:AO_TEST_ZIP -DestinationPath $env:AO_TEST_EXT -Force"
    ], {
      env: { ...process.env, AO_TEST_ZIP: expectedZip, AO_TEST_EXT: extractDir },
      windowsHide: true
    })
    const extractedRoot = path.join(extractDir, `BatonOps-v${PKG_VERSION}-win-x64`)
    assert.equal(existsSync(path.join(extractedRoot, '启动调度.cmd')), true)
    assert.equal(existsSync(path.join(extractedRoot, 'src', 'cli.ts')), true)
    assert.equal(existsSync(path.join(extractedRoot, 'node_modules', 'electron', 'dist', 'electron.exe')), true)

    const extractLiteDir = path.join(root, 'extracted-lite')
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; Import-Module (Join-Path $PSHOME \"Modules\\Microsoft.PowerShell.Archive\\Microsoft.PowerShell.Archive.psd1\"); Expand-Archive -LiteralPath $env:AO_TEST_ZIP -DestinationPath $env:AO_TEST_EXT -Force"
    ], {
      env: { ...process.env, AO_TEST_ZIP: expectedLiteZip, AO_TEST_EXT: extractLiteDir },
      windowsHide: true
    })
    const extractedLiteRoot = path.join(extractLiteDir, `BatonOps-v${PKG_VERSION}-win-x64-lite`)
    assert.equal(existsSync(path.join(extractedLiteRoot, '启动调度.cmd')), true)
    assert.equal(existsSync(path.join(extractedLiteRoot, 'src', 'cli.ts')), true)
    assert.equal(existsSync(path.join(extractedLiteRoot, 'node_modules', 'electron', 'dist', 'electron.exe')), false)

    for (const directory of [extractedRoot, extractedLiteRoot]) {
      checkPublicGuide(directory)
      checkPublicArchitecture(directory)
      for (const file of ['THIRD_PARTY_NOTICES.md', 'vendor/marked/LICENSE.md', '必读-先看我-如何启动.txt', '主控操作规则.md']) {
        assert.deepEqual(readFileSync(path.join(directory, file)), readFileSync(path.join(REPO_ROOT, file)))
      }
    }
    const liteOnlyHelper = '安装Electron-45.4.1（预计2至10分钟）.cmd'
    const fullAppFiles = appFiles.filter(rel => rel !== liteOnlyHelper)
    assert.deepEqual(zipEntries(expectedZip), [
      ...fullAppFiles,
      'node_modules/electron/dist/version',
      'node_modules/electron/dist/electron.exe',
      'node_modules/electron/dist/locales/zh-CN.pak'
    ].map(p => path.basename(zipSummary.stageDir) + '/' + p).sort())
    assert.deepEqual(zipEntries(expectedLiteZip), appFiles.map(p => path.basename(liteZipSummary.stageDir) + '/' + p).sort())
    for (const rel of fullAppFiles) {
      const bytes = readFileSync(path.join(stagedNoElectron, rel))
      assert.deepEqual(readFileSync(path.join(extractedRoot, rel)), bytes, 'full ZIP bytes: ' + rel)
    }
    for (const rel of appFiles) {
      const bytes = readFileSync(path.join(stagedNoElectron, rel))
      assert.deepEqual(readFileSync(path.join(extractedLiteRoot, rel)), bytes, 'lite ZIP bytes: ' + rel)
    }
    assert.equal(existsSync(path.join(extractedRoot, liteOnlyHelper)), false)
    assert.equal(existsSync(path.join(extractedLiteRoot, liteOnlyHelper)), true)
    for (const rel of ['version', 'electron.exe', 'locales/zh-CN.pak']) {
      assert.deepEqual(readFileSync(path.join(extractedRoot, 'node_modules/electron/dist', rel)),
        readFileSync(path.join(mockElectron, rel)))
    }

  }
})


test('repacking never falls back to private modules or publishes unreviewed example settings', t => {
  const root = createTempRoot(t, 'map-')
  const repoRoot = packPortable({outDir:path.join(root,'source'), withElectron:false, noZip:true}).stageDir
  const outDir = path.join(root,'result')
  const repack = () => packPortable({repoRoot, outDir, withElectron:false, noZip:true})
  const file = path.join(repoRoot,'docs/business-architecture.json')
  const example = path.join(repoRoot,'docs/business-architecture.example.json')
  const original = JSON.parse(readFileSync(file,'utf8'))
  const privateMap = JSON.parse(readFileSync(file,'utf8'))
  privateMap.config.modules[0].description = 'internal notes'
  writeFileSync(file,JSON.stringify(privateMap))
  assert.throws(repack,/公开架构/)
  writeFileSync(example,JSON.stringify(privateMap))
  assert.throws(repack,/公开架构/)
  assert.equal(existsSync(outDir),false)
  writeFileSync(example,JSON.stringify({...original, acceptedCommits:[{sha:'b'.repeat(40)}]}))
  checkPublicArchitecture(repack().stageDir)
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),privateMap)
})

test('Electron version and digest are mandatory before writing output, including CLI', t => {
  const root = createTempRoot(t, 'digest-')
  const electronDir = createMockElectronDist(root)
  const outDir = path.join(root, 'out')
  assert.equal(ELECTRON_SHA256, 'a547b53fbee4dd4adca1a88e215270d06f7cb1e7d333ee402fb3dd677392a87a')
  assert.equal(verifyElectronDist(electronDir, expectedElectronSha256.toUpperCase()), expectedElectronSha256)
  assert.throws(() => verifyElectronDist(electronDir, 'xx'), /SHA-256/)
  const args = ['--with-electron', '--electron-dir', electronDir, '--out', outDir]
  assert.throws(() => runPack([...args, '--skip-verify']), (err: any) => /未识别/.test(err.stderr))
  assert.throws(() => runPack(args, { ...process.env, AO_SKIP_ELECTRON_VERIFY: '1',
    EXPECTED_ELECTRON_SHA256: expectedElectronSha256 }), (err: any) => /SHA-256 不匹配/.test(err.stderr))
  const pack = () => packPortable({ electronDir, outDir, expectedElectronSha256, noZip: process.platform !== 'win32' })
  writeFileSync(path.join(electronDir, 'version'), '45.4.2')
  assert.throws(pack, /版本不匹配/)
  writeFileSync(path.join(electronDir, 'version'), '45.4.1')
  writeFileSync(path.join(electronDir, 'electron.exe'), 'mock-electron-binarX')
  assert.throws(pack, /SHA-256 不匹配/)
  rmSync(path.join(electronDir, 'version'))
  assert.throws(pack, /ENOENT/)
  assert.equal(existsSync(outDir), false)
})
