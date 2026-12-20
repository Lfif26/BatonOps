import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'
import type { Profile, SessionActionOptions } from '../../src/contracts.ts'
import { redact } from '../../src/store.ts'
import { installation, settings } from './runtime.ts'

type Run = { id: string; cwd: string; recordedCwd?: string; worktree?: string; status: string; profile: Profile; sessionId?: string; active: boolean }
type Action = { id: string; label: string }
type Access = { mode: string; description: string; transcript?: string; actions: Action[] }
type Result = { kind: 'file' | 'folder'; path: string } | { kind: 'launched' }
type Message = { role: 'USER' | 'ASSISTANT'; time: number; text: string }
const decompress = promisify(zstdDecompress)
const nativeFile = (name: string) => fileURLToPath(new URL('../dsh-native/' + name, import.meta.url))
const maxBytes = 128 * 1024 * 1024
const released = new Set(['lost', 'succeeded', 'failed'])
const canContinue = (run: Run) => run.active === false && released.has(run.status)
const zipAction = { id: 'desktop-import', label: '生成桌面导入 ZIP 并打开目录' }
const webAction = { id: 'native-web', label: '在 DSH 原生 Web 续聊' }

function leaseKey(home: string, id: string) {
  return createHash('sha256').update(resolve(home).toLowerCase() + '\0' + id.toLowerCase()).digest('hex')
}

async function available(run: Run, log: {cwd: string; runtimeHome: string}) {
  if (process.platform !== 'win32' || !canContinue(run) || !existsSync(nativeFile('web.mjs')) || relative(run.cwd, log.cwd) !== '') return false
  try {
    if (relative(log.cwd, await realpath(run.cwd)) !== '') return false
  } catch { return false }
  const key = leaseKey(log.runtimeHome, run.sessionId!)
  return new Promise<boolean>(done => {
    const socket = createConnection('\\\\.\\pipe\\orchestrator-dsh-' + key)
    socket.once('connect', () => { socket.destroy(); done(false) })
    socket.once('error', error => done((error as NodeJS.ErrnoException).code === 'ENOENT'))
    socket.setTimeout(500, () => { socket.destroy(); done(false) })
  })
}

function projectKey(cwd: string) {
  const slug = cwd.replace(/[\\/:]+/g, '-').replace(/[^A-Za-z0-9._-]/g,
    ch => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')).replace(/^-+/, '')
  return '--' + (slug || 'root').slice(0, 251) + '--'
}

function safeText(value: string) {
  return redact(value).replace(/((?:["']?(?:authorization|(?:access|refresh)[_-]?token|api[_-]?key|password|secret)["']?)\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[已隐藏]')
}

async function snapshot(run: Run, root: string) {
  const id = run.sessionId
  if (!id || !/^[A-Za-z0-9_-]{1,160}$/.test(id) || run.profile.adapter !== 'dsh') throw Error('缺少有效 DSH 会话 ID。')
  const recorded = run.recordedCwd ?? run.cwd
  if (!isAbsolute(recorded)) throw Error('工作目录无效。')
  const cwd = resolve(recorded)
  for (const parent of new Set([root, run.worktree ?? root])) {
    const within = relative(parent, cwd)
    if (!isAbsolute(parent) || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) throw Error('会话工作目录在项目或原工作树之外。')
  }
  const { runtimeHome } = settings(run.profile)
  const home = await realpath(runtimeHome)
  const dir = join(home, 'sessions', projectKey(cwd), id)
  const file = join(dir, 'session.v4.jsonl.zstd')
  if (relative(file, await realpath(file)) !== '') throw Error('原始日志路径被重定向。')
  const handle = await open(file, 'r')
  let bytes: Buffer
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) throw Error('日志超出单次读取范围。')
    bytes = Buffer.alloc(info.size)
    let at = 0
    while (at < bytes.length) {
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at)
      if (!bytesRead) throw Error('日志读取期间发生变化，请重试。')
      at += bytesRead
    }
  } finally { await handle.close() }

  const messages: Message[] = []
  let createdAt: number | undefined
  let size = 0
  let offset = 0
  while (offset < bytes.length) {
    // Node 22 stops at the end of one Zstd frame. DSH appends independent frames.
    const frame = await decompress(bytes.subarray(offset), { info: true, maxOutputLength: maxBytes - size }) as unknown as
      { buffer: Buffer; engine: { bytesWritten: number } }
    if (!frame.engine.bytesWritten || !frame.buffer.length || frame.buffer.at(-1) !== 10) throw Error('会话帧不完整。')
    offset += frame.engine.bytesWritten
    size += frame.buffer.length
    for (const line of frame.buffer.toString('utf8').trimEnd().split('\n')) {
      const row = JSON.parse(line)
      if (createdAt === undefined) {
        if (row.type !== 'session' || row.version !== 4 || row.id !== id || typeof row.cwd !== 'string'
          || relative(cwd, row.cwd) !== '' || !Number.isSafeInteger(row.createdAt)) throw Error('日志身份不匹配。')
        createdAt = row.createdAt
        continue
      }
      const user = row.type === 'user/message' && row.data?.source?.kind === 'user'
      if (!user && row.type !== 'assistant/message') continue
      const blocks = user ? row.data.content : row.data.message?.content
      const text = Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => safeText(b.text)).join('\n').trim() : ''
      if (text) messages.push({ role: user ? 'USER' : 'ASSISTANT', time: row.time, text })
    }
  }
  if (createdAt === undefined) throw Error('日志还没有完整的会话头。')
  return { id, cwd, dir, runtimeHome, createdAt, messages }
}

export async function getSessionAccess(run: Run, projectRoot: string): Promise<Access> {
  try {
    const log = await snapshot(run, projectRoot)
    const actions: Action[] = []
    if (log.messages.some(m => m.role === 'USER')) actions.push(zipAction)
    const web = await available(run, log)
    if (web) actions.push(webAction)
    const state = run.status === 'cancelled' ? '该执行已取消。' : run.active || run.status === 'running' ? '执行仍标记为运行中。' : ''
    const entry = web ? '打开原生 Web 会直接显示这次对话，可沿用原 ID 续聊。'
      : canContinue(run) && relative(run.cwd, log.cwd) === '' && existsSync(log.cwd) ? '若已打开原生窗口，可从任务栏切回。关闭后可再次从这里打开。'
      : '这里可查看原记录。'
    return { mode: 'DSH 原生会话', description: state + '独立窗口使用调度的插件配置。在常用 DSH 桌面导入文字副本可使用该桌面已启用的插件。' +
      entry,
      transcript: log.messages.map(m => (m.role === 'USER' ? '用户' : '助手') + '\n' + m.text).join('\n\n'),
      actions }
  } catch { return { mode: 'DSH 原生会话', description: '无法读取并验证此执行的原始 DSH v4 日志。', actions: [] } }
}

export async function performSessionAction(run: Run, action: string, projectRoot: string,
  { assertAuthorized }: SessionActionOptions = {}): Promise<Result> {
  if (action !== zipAction.id && action !== webAction.id) throw Error('未知 DSH 会话操作。')
  if (action === webAction.id && !canContinue(run)) throw Error('此执行尚未释放或已取消。')
  let log: Awaited<ReturnType<typeof snapshot>>
  try { log = await snapshot(run, projectRoot) } catch { throw Error('无法核实原会话 ID 和工作目录。') }
  if (action === webAction.id && !await available(run, log)) throw Error('DSH 会话被占用，或其原生入口不可用。')
  const runtime = installation(run.profile.bin)
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  if (action === zipAction.id) {
    if (!log.messages.some(m => m.role === 'USER')) throw Error('没有可导入的用户文字。')
    assertAuthorized?.()
    const output = mkdtempSync(join(tmpdir(), 'DSH-import-'))
    const archive = join(output, 'deepseek_data-' + log.id + '.zip')
    const child = spawn(runtime.exe, [nativeFile('export.cjs'), runtime.archive, archive], { env, windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'] })
    await new Promise<void>((ok, fail) => {
      const error = () => fail(Error('未能生成桌面导入文件。'))
      child.on('error', error)
      child.stdin.on('error', error)
      child.on('close', code => code === 0 ? ok() : error())
      child.stdin.end(JSON.stringify({ id: log.id, createdAt: log.createdAt, messages: log.messages,
        cancelled: run.status === 'cancelled' }))
    })
    return { kind: 'folder', path: output }
  }
  const key = leaseKey(log.runtimeHome, log.id)
  assertAuthorized?.()
  const child = spawn(runtime.exe, ['--expose-internals', nativeFile('web.mjs'), runtime.cli, log.dir, key,
    run.profile.permissionMode ?? 'workspace-write'], { cwd: log.cwd,
      env: { ...env, ORCHESTRATOR_DSH_CREDENTIAL_FILE: join(settings(run.profile).desktopHome, '.credentials.yaml') },
      windowsHide: true, detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  await new Promise<void>((ok, fail) => {
    const timeout = setTimeout(() => { child.kill(); failed() }, 60000)
    function failed() { clearTimeout(timeout); fail(Error('DSH 原生 Web 未就绪，会话可能被占用。')) }
    child.once('error', failed)
    child.once('exit', failed)
    child.once('message', msg => {
      if (msg !== 'ready') { child.kill(); failed(); return }
      clearTimeout(timeout)
      child.removeListener('exit', failed)
      child.disconnect()
      child.unref()
      ok()
    })
  })
  return { kind: 'launched' }
}
