import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { RunContext } from '../../src/contracts.ts'

const execute = promisify(execFile)
export const localFile = (name: string) => fileURLToPath(new URL(name, import.meta.url))
type Profile = RunContext['profile']

export function installation(bin?: string) {
  const roots = bin ? [rootFromBin(bin)] : [
    process.env.DSH_DESKTOP_ROOT,
    'E:/DSH_Desktop',
    join(process.env.LOCALAPPDATA ?? homedir(), 'Programs', 'DeepSeek Harness'),
    join(process.env.ProgramFiles ?? 'C:/Program Files', 'DeepSeek Harness'),
  ]
  for (const root of roots) {
    if (!root) continue
    const exe = resolve(root, 'DeepSeek Harness.exe')
    const archive = resolve(root, 'resources/app.asar')
    if (existsSync(exe) && existsSync(archive)) {
      return {exe, archive, cli: join(archive, 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')}
    }
  }
  throw new Error('找不到桌面 SDK。请将 profile.bin 指向桌面版 dsh.cmd 或 DeepSeek Harness.exe。')
}

function rootFromBin(bin: string) {
  if (!isAbsolute(bin)) throw new Error('DSH bin 需要桌面安装的绝对路径。')
  if (basename(bin).toLowerCase() === 'deepseek harness.exe') return dirname(bin)
  if (/[\\/]resources[\\/]runtime[\\/]cli[\\/]bin[\\/]dsh\.cmd$/i.test(bin)) return resolve(dirname(bin), '../../../..')
  throw new Error('DSH bin 需要桌面安装附带的启动器。')
}

export function settings(profile: Profile) {
  const desktopHome = resolve(profile.home || process.env.DSH_HOME || join(homedir(), '.dsh'))
  const runtimeHome = profile.home ? desktopHome : join(process.env.LOCALAPPDATA || homedir(), 'AgentOrchestrator', 'dsh-sdk')
  const mode = profile.permissionMode ?? 'workspace-write'
  if (mode !== 'workspace-write' && mode !== 'read-only') throw new Error('无效的 DSH 工作树权限。')
  const provider = profile.provider || 'deepseek-account'
  if (!['deepseek-account', 'deepseek-official'].includes(provider)) throw new Error('请选择 deepseek-account 或 deepseek-official。')
  return {desktopHome, runtimeHome, mode, provider, model: profile.model || 'deepseek-flash'}
}

export async function inspect(profile: Profile, cwd: string) {
  const runtime = installation(profile.bin)
  const config = settings(profile)
  let stdout: string
  try {
    // The helper returns presence flags only. Its error object can contain
    // buffered stderr and must never escape through run/probe.
    ;({stdout} = await execute(runtime.exe, [localFile('./inspect.cjs'), runtime.archive, config.desktopHome, cwd], {
      env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, windowsHide: true, timeout: 10000, maxBuffer: 16384,
    }))
  } catch { throw new Error('无法读取桌面 SDK 版本或已配置的认证状态。') }
  const status = JSON.parse(stdout) as {version: string; account: boolean; api: boolean}
  const configured = config.provider === 'deepseek-account' ? status.account : status.api
  return {runtime, config, status, configured}
}

