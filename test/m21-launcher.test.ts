import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { uiLaunchSpec, verifiedUiExecutable } from '../src/cli.ts'

const installer = '安装Electron-45.4.1（预计2至10分钟）.cmd'
const windows = { skip: process.platform !== 'win32' }

function fixture(t: test.TestContext) {
  const app = mkdtempSync(path.join(tmpdir(), 'BatonOps Lite-'))
  t.after(() => rmSync(app, { recursive: true, force: true, maxRetries: 5 }))
  copyFileSync(new URL('../启动调度.cmd', import.meta.url), path.join(app, '启动调度.cmd'))
  writeFileSync(path.join(app, installer), '@echo off\r\necho INSTALL-%AO_LAUNCHER_NO_PAUSE%\r\nexit /b %INSTALL_RESULT%\r\n')
  writeFileSync(path.join(app, 'ao.cmd'), '@echo off\r\necho LAUNCH-%*\r\nexit /b %UI_RESULT%\r\n')
  return app
}

function run(app: string, extra: NodeJS.ProcessEnv = {}, input = '') {
  const system = path.join(process.env.SystemRoot!, 'System32')
  const result = spawnSync(path.join(system, 'cmd.exe'), ['/d', '/c', '启动调度.cmd --project "demo project"'], {
    cwd: app, input, windowsVerbatimArguments: true, timeout: 15000, windowsHide: true, encoding: 'utf8',
    env: {
      SystemRoot: process.env.SystemRoot, PATH: system + ';' + path.dirname(process.execPath),
      PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: app, AO_LAUNCHER_NO_PAUSE: '1',
      INSTALL_RESULT: '0', UI_RESULT: '0', ...extra
    }
  })
  assert.ifError(result.error)
  assert.equal(result.stderr, '')
  return { code: result.status, output: result.stdout }
}

test('启动调度在缺少 Node 时指向官网并停止', windows, t => {
  const app = fixture(t)
  const { code, output } = run(app, { PATH: path.join(process.env.SystemRoot!, 'System32'), AO_LAUNCHER_CHOICE: '1' })
  assert.equal(code, 1, output)
  assert.match(output, /未找到 Node.js.*Node.js 22\.18/)
  assert.match(output, /https:\/\/nodejs.org\//)
  assert.doesNotMatch(output, /INSTALL-|LAUNCH-/)
})

test('启动调度拒绝旧版 Node 并显示检测版本', windows, t => {
  const app = fixture(t)
  writeFileSync(path.join(app, 'old.cjs'), "Object.defineProperty(process.versions,'node',{value:'20.11.0'})")
  const { code, output } = run(app, { NODE_OPTIONS: '--require=./old.cjs', AO_LAUNCHER_CHOICE: '1' })
  assert.equal(code, 1, output)
  assert.match(output, /升级到 Node.js 22\.18/)
  assert.match(output, /v20\.11\.0/)
  assert.doesNotMatch(output, /INSTALL-|LAUNCH-/)
})

test('Lite 仅在明确选择 1 且安装成功后启动，并透传参数和启动失败码', windows, t => {
  const app = fixture(t)
  for (const input of ['2', '', 'other', '1&echo unexpected']) {
    const { code, output } = run(app, {}, input + '\r\n')
    assert.equal(code, 1, output)
    assert.match(output, /BatonOps Lite 轻量包.*Electron 45\.4\.1/)
    assert.match(output, /1  联网安装 Electron.*启动调度\s+2  退出/)
    assert.match(output, /Releases.*Full 完整包/)
    assert.ok(output.includes('手动双击 ' + installer), output)
    assert.doesNotMatch(output, /INSTALL-|LAUNCH-/)
  }
  const failed = run(app, { AO_LAUNCHER_CHOICE: '1', INSTALL_RESULT: '1' })
  assert.equal(failed.code, 1, failed.output)
  assert.match(failed.output, /INSTALL-1/)
  assert.doesNotMatch(failed.output, /LAUNCH-/)
  const success = run(app, {}, '1\r\n')
  assert.equal(success.code, 0, success.output)
  assert.match(success.output, /INSTALL-1\s+LAUNCH-ui --project "demo project"/)
  const exe = path.join(app, 'electron.exe')
  writeFileSync(exe, 'mock')
  const existing = run(app, { AO_ELECTRON: exe, UI_RESULT: '7', AO_LAUNCHER_CHOICE: '1' })
  assert.equal(existing.code, 7, existing.output)
  assert.doesNotMatch(existing.output, /INSTALL-/)

  // Exercise the shipped installer with a local npm stub and no network access.
  copyFileSync(new URL('../' + installer, import.meta.url), path.join(app, installer))
  writeFileSync(path.join(app, 'npm.cmd'), '@echo NPM-%*\r\n@exit /b 0\r\n')
  const install = () => run(app, { AO_LAUNCHER_CHOICE: '1' })
  const missing = install()
  assert.equal(missing.code, 1, missing.output)
  assert.match(missing.output, /缺少 scripts/)
  assert.doesNotMatch(missing.output, /NPM-|LAUNCH-/)
  mkdirSync(path.join(app, 'scripts'))
  writeFileSync(path.join(app, 'scripts/setup-desktop.mjs'), '')
  const incomplete = install()
  assert.equal(incomplete.code, 1, incomplete.output)
  assert.match(incomplete.output, /NPM-run setup:desktop[\s\S]*未找到安装后的 electron.exe/)
  assert.doesNotMatch(incomplete.output, /LAUNCH-/)
  const dist = path.join(app, 'AgentOrchestrator/desktop-runtime/node_modules/electron/dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(path.join(app, 'npm.cmd'), '@echo NPM-%*\r\n@copy /y electron.exe "' + dist + '\\" >nul\r\n@exit /b 0\r\n')
  const ready = install()
  assert.equal(ready.code, 0, ready.output)
  assert.match(ready.output, /NPM-run setup:desktop\s+Electron 45\.4\.1 已就绪。\s+LAUNCH-ui/)
  assert.doesNotMatch(install().output, /NPM-|联网安装/)
})

for (const marker of ['scripts/pack-portable.mjs', '.git 文件', '.git 目录']) {
  test(`含安装脚本的源码目录（${marker}）直接启动并给出源码安装指引`, t => {
    const app = fixture(t)
    if (marker === '.git 目录') mkdirSync(path.join(app, '.git'))
    else if (marker === '.git 文件') writeFileSync(path.join(app, '.git'), 'gitdir: ../worktrees/demo')
    else {
      mkdirSync(path.join(app, 'scripts'))
      writeFileSync(path.join(app, marker), '')
    }
    assert.throws(() => uiLaunchSpec([], app, app, {}), /未找到桌面运行文件.*npm run setup:desktop/)
    if (process.platform === 'win32') {
      const { code, output } = run(app, { AO_LAUNCHER_CHOICE: '1', UI_RESULT: '7' })
      assert.equal(code, 7, output)
      assert.match(output, /LAUNCH-ui --project "demo project"/)
      assert.doesNotMatch(output, /BatonOps Lite|联网安装|INSTALL-/)
    }
  })
}

test('uiLaunchSpec 区分 Lite 与源码，指定的 Electron 仍校验文件名、版本和 SHA-256', t => {
  const app = fixture(t)
  const launch = () => uiLaunchSpec([], app, app, {})
  assert.throws(launch, (err: Error) => err.message.includes(installer) && /BatonOps Lite.*45\.4\.1.*Full 完整包/.test(err.message))
  rmSync(path.join(app, installer))
  assert.throws(launch, /未找到桌面运行文件.*45\.4\.1.*npm run setup:desktop.*Full 完整包/)
  assert.throws(() => verifiedUiExecutable(path.join(app, 'other.exe')), /必须为 electron.exe/)
  const exe = path.join(app, 'electron.exe')
  writeFileSync(exe, 'mock')
  const verify = () => verifiedUiExecutable(uiLaunchSpec([], app, app, { AO_ELECTRON: exe }).exe)
  writeFileSync(path.join(app, 'version'), '45.4.0')
  assert.throws(verify, /版本不匹配/)
  writeFileSync(path.join(app, 'version'), '45.4.1')
  assert.throws(verify, /SHA-256 不匹配/)
})
