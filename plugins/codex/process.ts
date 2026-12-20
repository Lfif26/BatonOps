import { execFile, spawn } from 'node:child_process'
import { access, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { RunContext } from '../../src/contracts.ts'

type Profile = RunContext['profile']
export type Json = Record<string, any>
export type Packet = { id?: string | number, method?: string, params?: Json, result?: Json, error?: Json }
const execute = promisify(execFile)
const windows = process.platform === 'win32'

export async function executable(name: string, bin?: string) {
  const filename = windows ? name + '.exe' : name
  const paths = bin && (isAbsolute(bin) || /[/\\]/.test(bin))
    ? [resolve(bin)] : (process.env.PATH || '').split(delimiter).filter(Boolean).map(dir => join(dir, bin || filename))
  for (const candidate of paths) {
    try {
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch { /* Continue searching PATH. */ }
  }
  if (windows && name === 'codex' && !bin) {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
    try {
      const {stdout} = await execute(powershell, ['-NoLogo','-NoProfile','-NonInteractive','-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'], {encoding:'utf8',timeout:12000,windowsHide:true})
      const installed = stdout.trim()
      if (isAbsolute(installed)) {
        const candidate = join(installed,'app','resources','codex.exe')
        await access(candidate,constants.X_OK)
        return await realpath(candidate)
      }
    } catch { /* The standalone CLI can still be selected explicitly in a profile. */ }
  }
  throw new Error(name + ' executable unavailable')
}

export function environment(profile: Profile) {
  const env: NodeJS.ProcessEnv = {}
  // A credential-free home can opt into OS essentials only. Never change the parent environment.
  const essentials = /^(PATH|PATHEXT|SystemRoot|windir|ComSpec|TEMP|TMP|TMPDIR|HOME|USERPROFILE|USER(NAME|DOMAIN)|APPDATA|LOCALAPPDATA|ProgramFiles(?:\(x86\))?|ProgramData|PROCESSOR_ARCHITECTURE|LANG|LC_ALL)$/i
  for (const key of Object.keys(process.env)) {
    if (!profile.isolatedEnvironment || essentials.test(key)) env[key] = process.env[key]
  }
  // reqwest also consults Windows' system proxy. Local providers must reach their listener directly.
  const noProxy = Object.keys(env).find(k => k.toLowerCase() === 'no_proxy')
  const bypass = [noProxy && env[noProxy], 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',')
  if (noProxy) delete env[noProxy]
  env.NO_PROXY = bypass
  if (!windows) env.no_proxy = bypass
  if (profile.home) env.CODEX_HOME = resolve(profile.home)
  return env
}

export async function publicCommand(file: string, args: string[], env = process.env, timeout = 15000) {
  const { stdout } = await execute(file, args, {
    windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, env, encoding: 'utf8'
  }).catch((e: { killed?: boolean, code?: string | number }) => {
    if (e.killed) throw new Error('public CLI timed out after ' + timeout / 1000 + ' s')
    throw new Error(typeof e.code === 'number' ? 'public CLI exit ' + e.code : 'public CLI unavailable')
  })
  return stdout
}

function errorMessage(value?: Json) {
  const additional = value?.additionalDetails
  const candidates = [value?.message, value?.data?.message, value?.error?.message,
    typeof additional === 'string' ? additional : additional?.message]
  return candidates.filter((text): text is string => typeof text === 'string' && !!text.trim())
    .map(text => text.trim()).join(' ')
}

function normalizedErrorName(value: string) {
  return value.replace(/[^a-z0-9]/gi, '').toLowerCase()
}

function findHttpStatus(value: unknown, depth = 0): number | undefined {
  if (!value || typeof value !== 'object' || depth > 4) return undefined
  const record = value as Record<string, unknown>
  for (const key of ['httpStatusCode', 'statusCode', 'httpStatus']) {
    const candidate = record[key]
    if (Number.isInteger(candidate) && (candidate as number) >= 100 && (candidate as number) <= 599)
      return candidate as number
  }
  for (const child of Object.values(record)) {
    const found = findHttpStatus(child, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function codexErrorInfo(value?: Json) {
  const info = value?.codexErrorInfo ?? value?.data?.codexErrorInfo
  if (typeof info === 'string') {
    return { name: normalizedErrorName(info), status: undefined }
  }
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    return { name: '', status: undefined }
  }
  const keys = Object.keys(info).filter(key => !/status/i.test(key))
  return {
    name: keys.length === 1 ? normalizedErrorName(keys[0]) : '',
    status: findHttpStatus(info),
  }
}

function statusInMessage(message: string) {
  const match = /(?:last status|http|status)\s*[:=]?\s*(4\d\d|5\d\d)\b/i.exec(message)
    ?? /\b(4\d\d|5\d\d)\b/.exec(message)
  return match ? Number(match[1]) : undefined
}

function providerFailure(message: string, code: string, failureKind: string, retryable: boolean) {
  return Object.assign(new Error(message), { code, failureKind, retryable })
}

const keepSession = '当前工作树改动已保留；如已建立原会话，可继续原会话，或按项目策略重试。更换 Harness 只由用户或项目总控决定。'

type QuotaWindow = { usedPercent: number, resetsAt: number }

export function exhaustedAccountQuota(rateLimits: Json | undefined, now = Date.now()): QuotaWindow | undefined {
  // Other limit IDs can represent model-specific buckets, not the shared Codex account.
  if (!rateLimits || (rateLimits.limitId != null && rateLimits.limitId !== 'codex')) return
  let exhausted: QuotaWindow | undefined
  for (const window of [rateLimits.primary, rateLimits.secondary]) {
    const usedPercent = window?.usedPercent
    const resetsAt = window?.resetsAt
    // App Server supplies the reset timestamp in Unix seconds. Old or malformed
    // snapshots do not turn a temporary provider failure into account exhaustion.
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 100 ||
        !Number.isSafeInteger(resetsAt) || resetsAt * 1000 <= now) continue
    if (!exhausted || resetsAt > exhausted.resetsAt) exhausted = { usedPercent, resetsAt }
  }
  return exhausted
}

export function rpcError(value?: Json, accountQuota?: QuotaWindow) {
  const reason = errorMessage(value)
  const info = codexErrorInfo(value)
  const status = info.status ?? findHttpStatus(value) ?? statusInMessage(reason)
  const quotaEvidence = /insufficient[_ -]?quota|(?:account |monthly |weekly |daily )?quota (?:has been )?(?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|insufficient[_ -]?balance|credit balance (?:is )?too low|billing hard limit|余额不足|额度已用尽|额度耗尽/i.test(reason)
  if (info.name === 'sessionbudgetexceeded') {
    return providerFailure('Codex 会话预算已用尽。' + keepSession, 'QUOTA', 'session_budget', false)
  }
  if (accountQuota && (status === 429 || info.name === 'usagelimitexceeded' || info.name === 'ratelimitexceeded')) {
    return Object.assign(
      providerFailure('Codex 账号额度已用尽，等待当前配额窗口重置。' + keepSession, 'RATE_LIMIT', 'provider_quota', false),
      { quota: accountQuota },
    )
  }
  if (quotaEvidence || (info.name === 'usagelimitexceeded' && status !== 429)) {
    return providerFailure('提供方明确报告额度已用尽。' + keepSession, 'QUOTA', 'provider_quota', false)
  }
  const transport = ['httpconnectionfailed', 'responsestreamconnectionfailed', 'responsestreamdisconnected'].includes(info.name)
    || /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b|connection (?:failed|reset|closed)|stream (?:connection )?(?:failed|disconnected)|socket hang up|network (?:error|failure)|unexpected eof|tls handshake|timed out/i.test(reason)
  if (transport) {
    return providerFailure('传输连接暂时失败，未发现明确的余额耗尽证据。' + keepSession, 'TEMPORARY', 'transport', true)
  }
  const overloaded = ['serveroverloaded', 'serverisoverloaded'].includes(info.name)
    || status === 503 || status === 504 || /overloaded|model (?:is )?at capacity|暂时繁忙/i.test(reason)
  if (overloaded) {
    return providerFailure('提供方暂时繁忙，未发现明确的余额耗尽证据。' + keepSession, 'TEMPORARY', 'overload', true)
  }
  const rateLimited = ['ratelimitexceeded', 'responsetoomanyfailedattempts'].includes(info.name)
    || status === 429 || /\b429\b|rate.limit|too many requests|slow down|throttl|resource[ _]exhausted|usage limit/i.test(reason)
  if (rateLimited) {
    return providerFailure('请求暂时受限（HTTP 429），未发现明确的余额耗尽证据。' + keepSession, 'TEMPORARY', 'rate_limit', true)
  }
  return new Error('Codex request failed' + (typeof value?.code === 'number' ? ' (' + value.code + ')' : ''))
}

const rpcErrorWithoutContext = (error: Json) => rpcError(error)

export function cancelled() { return Object.assign(new Error('Codex run cancelled'), { code: 'CANCELLED' }) }

export function appServerArgs(bin: string, prefix: string[] = [], platform: NodeJS.Platform = process.platform,
  nodeExec: string = process.execPath) {
  const isWindows = platform === 'win32'
  const base = basename(bin).toLowerCase()
  const isNodeFixture = bin.toLowerCase() === nodeExec.toLowerCase() || base === 'node.exe' || base === 'node'
  const hasSandboxOverride = prefix.some(arg => /(?:^|[\s,])windows\.sandbox\s*=/.test(arg))
  // Keep real Windows Restricted-Token sandboxing while avoiding Codex's elevated
  // sandbox UAC setup helper on every isolated worktree. Place after `app-server`
  // so Node-copied test fixtures do not treat `-c` as `node --check`.
  const winOverride = isWindows && !isNodeFixture && !hasSandboxOverride
    ? ['-c', 'windows.sandbox="unelevated"'] : []
  return [...prefix, 'app-server', '--stdio', ...winOverride]
}

export async function connect(profile: Profile, cwd: string, receive: (packet: Packet) => void, prefix: string[] = [],
  classifyError: (error: Json, method: string) => Error = rpcErrorWithoutContext) {
  const bin = await executable('codex', profile.bin)
  const child = spawn(bin, appServerArgs(bin, prefix), {
    cwd, env: environment(profile), detached: !windows, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  })
  const pending = new Map<number, { method: string, resolve: (v: Json) => void, reject: (e: Error) => void }>()
  let failure: Error | undefined
  let counter = 0
  let rejectEnded!: (error: Error) => void
  const ended = new Promise<never>((_, reject) => { rejectEnded = reject })
  ended.catch(() => {})
  function fail(error: Error) {
    if (failure) return
    failure = error
    for (const job of pending.values()) job.reject(error)
    pending.clear()
    rejectEnded(error)
  }
  const closed = new Promise<void>(done => child.once('close', () => done()))
  child.on('error', () => fail(new Error('Cannot start Codex app-server')))
  child.on('exit', () => fail(new Error('Codex app-server exited')))
  child.stdin.on('error', () => fail(new Error('Codex input closed')))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('close', () => fail(new Error('Codex output closed')))
  lines.on('line', line => {
    if (failure || !line.trim()) return
    try {
      const packet: Packet = JSON.parse(line)
      if (packet.method) return receive(packet)
      const job = typeof packet.id === 'number' && pending.get(packet.id)
      if (!job) return
      pending.delete(packet.id as number)
      if (packet.error) job.reject(classifyError(packet.error, job.method))
      else job.resolve(packet.result ?? {})
    } catch { fail(new Error('Invalid Codex protocol message')) }
  })
  function write(packet: Packet) {
    if (failure) throw failure
    child.stdin.write(JSON.stringify(packet) + '\n')
  }
  async function request(method: string, params: Json) {
    const id = ++counter
    const timer = setTimeout(() => pending.get(id)?.reject(new Error('Codex timed out on ' + method)), 30000)
    try {
      return await new Promise<Json>((res, reject) => {
        pending.set(id, { method, resolve: res, reject })
        write({ id, method, params })
      })
    } finally { clearTimeout(timer); pending.delete(id) }
  }
  async function initialize(managedTools=false) {
    const result = await request('initialize', { clientInfo: { name: 'agent_orchestrator', title: 'Agent Orchestrator', version: '0.1.0' }, capabilities: { experimentalApi: managedTools } })
    write({ method: 'initialized', params: {} })
    return result
  }
  async function close() {
    const pid = child.pid
    if (pid && windows && child.exitCode === null && child.signalCode === null) {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      try { await execute(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }) }
      catch { if (child.exitCode === null && child.signalCode === null) child.kill() }
    } else if (pid && !windows) {
      try { process.kill(-pid, 'SIGKILL') } catch (e: any) { if (e.code !== 'ESRCH') throw e }
    }
    child.stdin.destroy()
    await closed
  }
  return { initialize, request, write, close, ended, pid: child.pid }
}

