import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

export type Packet = { id?: number | string; method?: string; params?: any; result?: any; error?: any }
export function failure(value: unknown, fallback: string) {
  // Never include raw SDK messages, tool inputs, provider bodies or stderr.
  const message = JSON.stringify(value) ?? ''
  if (/ACCOUNT_QUOTA|\bQUOTA\b|insufficient[_ ](?:quota|balance)|\b402\b/i.test(message)) return Object.assign(new Error('DSH 额度不足。'), {code:'QUOTA'})
  if (/RATE_LIMIT|TOO_MANY_REQUESTS|\b429\b/i.test(message)) return Object.assign(new Error('DSH 请求受限。'), {code:'RATE_LIMIT'})
  if (/ACCOUNT_SIGN_IN_REQUIRED|ACCOUNT_TOKEN_INVALID|MISSING_CREDENTIAL|INVALID_CREDENTIAL/.test(message)) return new Error('DSH 认证不可用，请核对所选 provider。')
  const code = (value as {error?:{code?:string}})?.error?.code
  const named = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,60}$/.test(code) ? ' ['+code+']' : ''
  return new Error(fallback+named)
}
export const cancelled = () => Object.assign(new Error('DSH 任务已取消。'), {code:'CANCELLED'})

export class Rpc {
  child: ChildProcessWithoutNullStreams
  closed: Promise<void>
  pending = new Map<number, {resolve(v: any): void; reject(e: Error): void}>()
  private sequence = 0
  private failed?: Error
  private killing?: Promise<void>
  constructor(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onPacket: (p: Packet) => void, inspectBoot: (line: string) => void,
      privateTool?: (message:any, reply:(result:object)=>void)=>void) {
    this.child = spawn(exe, args, {cwd, env, windowsHide:true,
      stdio:privateTool?['pipe','pipe','pipe','ipc']:'pipe'}) as ChildProcessWithoutNullStreams
    if(privateTool) this.child.on('message',message=>{
      if(!this.failed && this.child.connected) privateTool(message,result=>{
        if(this.child.connected) this.child.send(result,()=>{})
      })
    })
    this.closed = new Promise(resolve => this.child.once('close', () => resolve()))
    this.child.on('error', () => this.fail(new Error('桌面 SDK 启动失败。')))
    this.child.on('exit', (code) => this.fail(new Error('桌面 SDK 提前退出（'+code+'）。')))
    this.child.stdin.on('error', () => this.fail(new Error('SDK 输入管道已关闭。')))
    const lines = createInterface({input:this.child.stdout, crlfDelay:Infinity})
    lines.on('close', () => this.fail(new Error('SDK 输出管道已关闭。')))
    lines.on('line', line => {
      if (this.failed) return
      try {
        const p = JSON.parse(line) as Packet & {jsonrpc: string}
        if (p.jsonrpc !== '2.0') throw Error()
        if (p.method) { onPacket(p); return }
        const waiter = typeof p.id === 'number' && this.pending.get(p.id)
        if (!waiter || typeof p.id !== 'number') return
        this.pending.delete(p.id)
        if (p.error) waiter.reject(failure(p.error, 'DSH 拒绝 SDK 请求。'))
        else waiter.resolve(p.result)
      } catch { this.fail(new Error('SDK 协议帧无效或事件处理失败。')) }
    })
    const errors = createInterface({input:this.child.stderr, crlfDelay:Infinity})
    errors.on('line', line => {
      // Loader messages may include source, environment or command arguments.
      if (line.includes('plugin(s) failed to load:')) inspectBoot(line)
    })
  }
  fail(error: Error) {
    this.failed ??= error
    for (const p of this.pending.values()) p.reject(this.failed)
    this.pending.clear()
  }
  write(packet: Packet) {
    if (this.failed) throw this.failed
    this.child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...packet})+'\n')
  }
  async request(method: string, params?: unknown, timeout = 30000): Promise<any> {
    if (this.failed) throw this.failed
    const id = ++this.sequence
    let timer: NodeJS.Timeout | undefined
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, {resolve, reject})
        if (timeout) timer = setTimeout(() => reject(new Error('DSH '+method+' 超时。')), timeout)
        this.write({id, method, params})
      })
    } finally { clearTimeout(timer); this.pending.delete(id) }
  }
  killTree() {
    if (!this.killing) this.killing = this.terminate()
    return this.killing
  }
  private async terminate() {
    const {pid, exitCode, signalCode} = this.child
    if (pid && exitCode === null && signalCode === null) {
      try {
        await promisify(execFile)(join(process.env.SystemRoot || 'C:/Windows','System32/taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {windowsHide:true, timeout:10000})
      } catch {
        if (this.child.exitCode === null && this.child.signalCode === null) throw new Error('无法回收本次 DSH 子进程树。')
      }
    }
    await this.closed
  }
  async close(abort: boolean) {
    if (abort || this.failed) return this.killTree()
    try { await this.request('shutdown', undefined, 3000) } catch { return this.killTree() }
    this.child.stdin.end()
    let timer: NodeJS.Timeout | undefined
    try {
      const exited = await Promise.race([this.closed.then(()=>true), new Promise(resolve => { timer=setTimeout(()=>resolve(false),3000) })])
      if (!exited) await this.killTree()
    } finally { clearTimeout(timer) }
  }
}

