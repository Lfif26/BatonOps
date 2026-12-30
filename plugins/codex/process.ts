import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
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

// A PID snapshot loses orphaned tools when the server exits during interrupt.
// Launch suspended, before any user code can run, in a private non-breakaway job.
// The helper owns the only job handle. The stop pipe is independent of RPC.
const jobHost = String.raw`
$ErrorActionPreference = 'Stop'
$modules = $env:PSModulePath
$env:PSModulePath = [IO.Path]::Combine($PSHOME,'Modules')
try {
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Threading;
using System.Runtime.InteropServices;
public static class CodexJob {
  [StructLayout(LayoutKind.Sequential)] struct Startup {
    public int size; public IntPtr reserved,desktop,title;
    public int x,y,w,h,cx,cy,fill,flags; public short show,cb;
    public IntPtr extra,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
    public IntPtr process,thread; public int pid,tid;
  }
  [StructLayout(LayoutKind.Sequential)] struct Accounting {
    public long user,kernel,periodUser,periodKernel;
    public uint faults,total,active,terminated;
  }
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long a,b; public uint flags; public UIntPtr c,d; public uint e;
    public UIntPtr f; public uint g,h;
    public ulong i,j,k,l,m,n; public UIntPtr o,p,q,r;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr a, IntPtr b);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job,int n,ref Limits p,int len);
  [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job,int n,out Accounting p,int len,IntPtr unused);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,uint code);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr process,uint ms);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
  static extern bool CreateProcess(string file,System.Text.StringBuilder command,IntPtr pa,IntPtr ta,
    bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out ProcessInfo info);
  public static int Run(string bin,string command,string control) {
    var stop = new NamedPipeServerStream(control,PipeDirection.In,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous);
    var stopping = stop.BeginWaitForConnection(null,null);
    IntPtr job = CreateJobObject(IntPtr.Zero,IntPtr.Zero);
    Limits limits = new Limits(); limits.flags = 0x2000; // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(limits))) return 43;
    var pipe = new AnonymousPipeServerStream(PipeDirection.Out,HandleInheritability.Inheritable);
    Startup s = new Startup();
    s.size = Marshal.SizeOf(s); s.flags = 0x100;
    s.input = pipe.ClientSafePipeHandle.DangerousGetHandle();
    s.output = GetStdHandle(-11); s.error = GetStdHandle(-12);
    ProcessInfo child;
    if (!CreateProcess(bin,new System.Text.StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,
        0x08000004,IntPtr.Zero,null,ref s,out child)) return 43;
    if (!AssignProcessToJobObject(job,child.process)) {
      TerminateProcess(child.process,1);
      return WaitForSingleObject(child.process,2000)==0 ? 43 : 44;
    }
    pipe.DisposeLocalCopyOfClientHandle();
    var eof = new ManualResetEvent(false);
    var pump = new Thread(delegate() {
      try { Console.OpenStandardInput().CopyTo(pipe); }
      catch (IOException) {}
      finally { pipe.Dispose(); eof.Set(); }
    });
    pump.IsBackground = true;
    pump.Start();
    if (ResumeThread(child.thread) != uint.MaxValue) {
      while (!stopping.IsCompleted && !eof.WaitOne(25) && WaitForSingleObject(child.process,0)==258) {}
      if (!stopping.IsCompleted) WaitForSingleObject(child.process,150);
    }
    TerminateJobObject(job,1);
    Accounting counts;
    while (QueryInformationJobObject(job,1,out counts,Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero)) {
      if (counts.active==0) return 42;
      Thread.Sleep(50);
    }
    return 44;
  }
}
'@
} catch { exit 43 }
$env:PSModulePath = $modules
$bin = $env:AO_JOB_BIN
$command = $env:AO_JOB_COMMAND
$control = $env:AO_JOB_CONTROL
$env:AO_JOB_CONTROL = $null
$env:AO_JOB_BIN = $null
$env:AO_JOB_COMMAND = $null
exit ([CodexJob]::Run($bin,$command,$control))
`

function windowsHost(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, control: string) {
  const quote = (arg: string) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"'
  const command = [bin,...args].map(quote).join(' ')
  // Keep executable paths and arguments out of PowerShell source.
  return spawn(join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(jobHost,'utf16le').toString('base64')],
    { cwd, env:{...env, AO_JOB_BIN:bin, AO_JOB_COMMAND:command, AO_JOB_CONTROL:control}, windowsHide:true, stdio:['pipe','pipe','ignore'] })
}

// Unlike a Windows Job, a POSIX process group cannot contain setsid() tools.
// Remember descendants before interrupt can orphan them. Never signal a PID
// from a snapshot: it may have been recycled by the time we shut down.
async function observeTree(root: number, known: Set<number>) {
  const {stdout} = await execute('/bin/ps', ['-A','-o','pid=,ppid=,pgid='], {timeout:750, maxBuffer:4194304})
  const rows = stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  if (!rows.some(([pid]) => pid === process.pid) ||
      rows.some(row => row.length !== 3 || !row.every(Number.isInteger))) throw Error('Incomplete POSIX process list')
  const children = new Map<number,number[]>()
  const queue = [root,...known]
  for (const [pid,parent,group] of rows) {
    if (group === root && pid !== root) queue.push(pid)
    if (!children.has(parent)) children.set(parent,[])
    children.get(parent)!.push(pid)
  }
  const seen = new Set<number>()
  for (const pid of queue) {
    if (seen.has(pid)) continue
    seen.add(pid)
    if (pid !== root) known.add(pid)
    queue.push(...(children.get(pid) ?? []))
  }
  return rows.some(([pid,parent,group]) => pid === root && parent === process.pid && group === root)
}

function gone(pid: number) {
  try { process.kill(pid,0); return false }
  catch (error: any) { return error.code === 'ESRCH' }
}

export async function drainPosixGroup(pid: number, descendants: Set<number>, observed: boolean | undefined,
  child: Pick<ReturnType<typeof spawn>, 'exitCode' | 'signalCode'>, endInput: () => void,
  io = { observe: observeTree, gone, kill: process.kill }) {
  const owned = await io.observe(pid,descendants).catch(() => false)
  endInput()
  await new Promise(resolve => setTimeout(resolve, 150))
  // An earlier snapshot can identify writers to wait for, never authorize a
  // signal. A missing leader breaks continuity even if the PGID reappears.
  const current = await io.observe(pid,descendants).catch(() => false)
  if (owned && current && child.exitCode === null && child.signalCode === null) {
    try { io.kill(-pid, 'SIGKILL') } catch { /* verify independently */ }
  }
  while (!io.gone(-pid) || ![...descendants].every(io.gone)) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return observed || owned
}

export async function confirmStop(stopped: Promise<void>, report: (message: string) => void, timeout = 4000) {
  // Core maps *any* rejection after abort to cancelled. Retain the session lease
  // and wait for positive evidence even after the diagnostic deadline.
  const timer = setTimeout(() => {
    try { report('Codex stopping：仍未确认进程树停止，请保留工作树与会话，核实本轮进程退出后再重试。') }
    catch { /* A telemetry failure cannot authorize releasing the lease. */ }
  }, timeout)
  try { await stopped }
  catch { await new Promise<never>(() => {}) } // losing the observer cannot prove exit
  finally { clearTimeout(timer) }
}

export async function connect(profile: Profile, cwd: string, receive: (packet: Packet) => void, prefix: string[] = [],
  classifyError: (error: Json, method: string) => Error = rpcErrorWithoutContext) {
  const bin = await executable('codex', profile.bin)
  const args = appServerArgs(bin, prefix)
  const env = environment(profile)
  const control = 'ao-stop-' + randomUUID()
  const child = windows ? windowsHost(bin,args,cwd,env,control) : spawn(bin, args, {
    cwd, env, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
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
  const closed = new Promise<void>(done => child.once('close', code => {
    // 42 = job drained, 43 = no server started. Unknown helper death is not proof.
    if (!windows || !child.pid || code === 42 || code === 43) done()
  }))
  child.on('error', () => fail(new Error('Cannot start Codex app-server')))
  child.on('exit', code => fail(new Error(windows && code === 43
    ? 'Cannot start Codex app-server in a private Windows job. Check PowerShell Add-Type and job permissions.'
    : 'Codex app-server exited')))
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
    return child.stdin.write(JSON.stringify(packet) + '\n')
  }
  const descendants = new Set<number>()
  let observation: Promise<boolean> | undefined
  async function request(method: string, params: Json) {
    if (!windows && child.pid && method === 'turn/interrupt') {
      observation = observeTree(child.pid,descendants).catch(() => false)
      await observation
    }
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
  function signalJob() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    // Connecting alone signals teardown. Abort can precede Add-Type / pipe creation.
    const socket = createConnection('\\\\.\\pipe\\' + control)
    socket.once('connect', () => socket.destroy())
    socket.once('error', () => setTimeout(signalJob, 100).unref())
  }
  async function drain(report: (message: string) => void, signal?: AbortSignal) {
    const pid = child.pid
    if (windows) signalJob()
    if (pid && !windows) {
      const tracked = await drainPosixGroup(pid,descendants,await observation,child,() => child.stdin.end())
      await closed
      if (observation || signal?.aborted) {
        if (!tracked) throw Error('Missing pre-interrupt process evidence')
        try { report('POSIX 已核实原进程组与已知子孙退出。无 cgroup，无法排除采样前已脱组并被重新托管的进程。') }
        catch { /* Reporting cannot change the observed scope. */ }
      }
      return
    } else child.stdin.end()
    await closed
  }
  let closing: Promise<void> | undefined
  function close(report: (message: string) => void = () => {}, signal?: AbortSignal) {
    return closing ??= confirmStop(drain(report,signal), message => report(windows ? message :
      message + ' POSIX 无 cgroup，仅能核实进程组与已知子孙，请检查脱组进程。'))
  }
  return { initialize, request, write, close, ended, pid: child.pid }
}

