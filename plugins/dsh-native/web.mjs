import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { once } from 'node:events'

const listen = (server, address) => new Promise((ok, fail) => {
  server.once('error', fail)
  server.listen(address, ok)
})
export async function serve(cli, dir, key, mode, ready, extraRows = []) {
  const lease = createServer(socket => socket.destroy())
  await listen(lease, '\\\\.\\pipe\\orchestrator-dsh-' + key)
  const home = await mkdtemp(join(tmpdir(), 'DSH-web-'))
  const project = join(home, 'sessions', basename(dirname(dir)))
  await mkdir(project, { recursive: true })
  // An exact-ID lookup follows this junction into the ORIGINAL directory, including
  // the DSH kernel lock. Directory enumeration cannot discover its siblings.
  await symlink(dir, join(project, basename(dir)), 'junction')
  const overlay = join(home, 'entry.yml')
  const credentialFile = process.env.ORCHESTRATOR_DSH_CREDENTIAL_FILE
  await writeFile(overlay, JSON.stringify([
    { id: 'schedule', disabled: true }, { id: 'tool-schedule', disabled: true },
    { id: 'session-title-llm', disabled: true },
    ...(credentialFile && isAbsolute(credentialFile)
      ? [{id:'credentials', config:{path:credentialFile,watch:false}}] : []),
    { id: 'sandbox-policy', config: { mode, workspaceRoot: process.cwd() } },
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext: true } },
    { insert: [{ id: 'orchestrator-native-entry', name: new URL('web-entry.mjs', import.meta.url).href }] },
    ...extraRows,
  ]))
  process.env.DSH_HOME = home
  process[Symbol.for('orchestrator.native.web')] = { id: basename(dir), ready }
  process.argv = [process.execPath, cli, '--profile', 'web', '--patch', overlay, '--host', '127.0.0.1', '--port', '0', '--no-open']
  const { runDesktopCli } = await import(pathToFileURL(cli))
  const asar = cli.slice(0, cli.toLowerCase().indexOf('app.asar') + 'app.asar'.length)
  await runDesktopCli(join(dirname(asar), 'runtime'))
}

async function launch(cli, dir, key, mode) {
  const browser = [
    join(process.env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ].find(existsSync)
  if (!browser) throw Error('需要 Chrome 或 Edge')
  await serve(cli, dir, key, mode, async ({ url, ctx }) => {
    const origin = new URL(url)
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') throw Error('无效本地地址')
    const window = spawn(browser, [
      '--user-data-dir=' + join(process.env.DSH_HOME, 'browser'), '--no-first-run',
      '--disable-background-mode', '--no-default-browser-check', '--app=' + url,
    ], { windowsHide: false, stdio: 'ignore' })
    const closed = once(window, 'exit')
    await once(window, 'spawn')
    // A private Chromium user-data directory gives this app window its own
    // process lifetime, so closing it releases both native and dispatcher locks.
    await Promise.race([closed.then(() => { throw Error('窗口提前关闭') }),
      new Promise(done => setTimeout(done, 750))])
    process.send?.('ready')
    await closed
    await ctx.root.fiber.dispose()
    await unlink(join(process.env.DSH_HOME, 'sessions', basename(dirname(dir)), basename(dir)))
    process.exit(0)
  })
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  launch(...process.argv.slice(2)).catch(() => process.exit(1))
}
