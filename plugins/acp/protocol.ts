import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { scanDiagnosticWindow, scanReviewDocument } from '../../src/snapshot-summary.ts'

const execFileAsync = promisify(execFile)
const isWindows = process.platform === 'win32'
const REDACTED = '[已隐藏]'
const STDERR_OVERSIZED_REDACTED = '[stderr 超长片段已隐藏]'
export const MAX_STDERR_CHARS = 4096
export const MAX_STDERR_LINE_CHARS = 8192
const MAX_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024
const FINAL_CLOSE_TIMEOUT_MS = 2_000

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcPacket {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: Record<string, any>
  result?: any
  error?: JsonRpcError
}

export interface AcpClientOptions {
  bin: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  onNotification?: (packet: JsonRpcPacket) => void
  onRequest?: (packet: JsonRpcPacket) => void | Promise<void>
  onDiagnostic?: (message: string) => void
}

export interface AcpCloseOptions {
  sessionId?: string
  cancel?: boolean
  closeSession?: boolean
  graceMs?: number
}

export type AcpError = Error & {
  code?: string
  rpcCode?: number
  failureKind?: string
  retryable?: boolean
}

function cropSafeTail(text: string, limit: number): string {
  if (text.length <= limit) return text
  let start = text.length - limit
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start++
  }
  return text.slice(start)
}

function cropSafeHead(text: string, limit: number): string {
  if (text.length <= limit) return text
  const last = text.charCodeAt(limit - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)
}

export function redactText(text: string): string {
  return scanReviewDocument(text, 'display', true).text
}

// Retain unresolved lexical context separately from the bounded visible tail.
// Sealing a window requires a scanner checkpoint outside every active frame.
const STDERR_WINDOW_CHARS = 32 * MAX_STDERR_LINE_CHARS

export class StderrRedactor {
  private safeTail = ''
  private pending = ''
  private scanAt = MAX_STDERR_LINE_CHARS + 1
  private firstLineOversized = false
  private oversized = false
  private blocked = false
  private preview: string | undefined

  private appendSafe(text: string): void {
    this.safeTail = cropSafeTail(this.safeTail + text, MAX_STDERR_CHARS)
  }

  private consume(commit: boolean, eof = false): void {
    const scanned = scanDiagnosticWindow(this.pending, MAX_STDERR_LINE_CHARS, commit, this.firstLineOversized, eof)
    // At the line threshold, only a proven plain line can release input.
    // A tentative newline checkpoint may precede a split credential prefix.
    if (commit && this.scanAt < STDERR_WINDOW_CHARS && (scanned.consumed || scanned.compacted === undefined)) {
      this.scanAt = STDERR_WINDOW_CHARS
      return
    }
    this.appendSafe(scanned.text)
    this.oversized ||= scanned.oversized
    if (scanned.compacted !== undefined) {
      this.pending = scanned.compacted
      this.firstLineOversized = true
    } else {
      this.pending = this.pending.slice(scanned.consumed)
      if (scanned.consumed) this.firstLineOversized = false
    }
    this.scanAt = this.pending.length > MAX_STDERR_LINE_CHARS ? STDERR_WINDOW_CHARS : MAX_STDERR_LINE_CHARS + 1
    if (commit && this.pending.length >= STDERR_WINDOW_CHARS) {
      // A window ending inside unresolved syntax cannot authorize output.
      this.pending = ''
      this.oversized = true
      this.blocked = true
    }
  }

  push(chunk: string): void {
    if (!chunk || this.blocked) return
    this.preview = undefined
    let offset = 0
    while (offset < chunk.length && !this.blocked) {
      const width = Math.min(this.scanAt - this.pending.length, chunk.length - offset)
      this.pending += chunk.slice(offset, offset + width)
      offset += width
      if (this.pending.length === this.scanAt) this.consume(true)
    }
  }

  flush(): void {
    this.preview = undefined
    if (this.pending) this.consume(false, true)
  }

  tail(): string {
    if (this.preview !== undefined) return this.preview
    // The preview owns its temporary scanner state. It cannot seal raw input.
    const pending = this.pending && scanDiagnosticWindow(this.pending, MAX_STDERR_LINE_CHARS, false, this.firstLineOversized, false)
    const notice = this.oversized || (pending && pending.oversized) ? STDERR_OVERSIZED_REDACTED + '\n' : ''
    this.preview = (notice + cropSafeTail(this.safeTail + (pending ? pending.text : ''), MAX_STDERR_CHARS - notice.length)).trim()
    return this.preview
  }
}

export function redactData<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T
  if (Array.isArray(value)) return value.map(item => redactData(item)) as T
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) {
        result[redactText(key)] = redactData(item)
      }
    }
    return result as T
  }
  return value
}

export function cancelledError(message = 'ACP 任务已取消。'): AcpError {
  return Object.assign(new Error(message), { code: 'CANCELLED' })
}

function serializeErrorPayload(error: unknown): string {
  if (typeof error === 'string') return error
  if (!error || typeof error !== 'object') return String(error ?? '')
  try {
    return JSON.stringify(error)
  } catch {
    return String((error as { message?: unknown }).message ?? error)
  }
}

export function classifyAcpError(error: JsonRpcError | string | unknown, stderrTail = ''): AcpError {
  const rpcCode = typeof (error as JsonRpcError)?.code === 'number' ? (error as JsonRpcError).code : undefined
  const rawMessage =
    typeof error === 'string'
      ? error
      : typeof (error as JsonRpcError)?.message === 'string'
        ? (error as JsonRpcError).message
        : ''
  const combined = `${rawMessage}\n${serializeErrorPayload(error)}\n${stderrTail}`

  const quotaPattern =
    /insufficient[_ -]?quota|(?:account |monthly |weekly |daily |api |request )?quota[_ -]?(?:has been )?(?:exceeded|exhausted|reached|depleted|limit)|exceeded (?:your )?(?:current )?quota|insufficient[_ -]?balance|credit balance (?:is )?too low|billing hard limit|(?:http|status)[\s:=]*402\b|余额不足|额度不足|额度已用尽|额度耗尽/i
  const rateLimitPattern =
    /\b429\b|RESOURCE_EXHAUSTED|rate[_ -]?limit|too many requests|throttl/i

  const includesDiagnosticTail = stderrTail.length > 0 && rawMessage.endsWith('：' + stderrTail)
  const safeDetail = cropSafeHead(redactText(rawMessage || 'ACP 请求失败'), includesDiagnosticTail ? MAX_STDERR_CHARS : 320)

  if (quotaPattern.test(combined) || rpcCode === 402) {
    return Object.assign(new Error('ACP 额度不足：' + safeDetail), {
      code: 'QUOTA',
      rpcCode,
      failureKind: 'provider_quota',
      retryable: false,
    })
  }

  if (rateLimitPattern.test(combined) || rpcCode === 429) {
    return Object.assign(new Error('ACP 请求受限（429 / RESOURCE_EXHAUSTED）：' + safeDetail), {
      code: 'RATE_LIMIT',
      rpcCode,
      failureKind: 'rate_limit',
      retryable: true,
    })
  }

  const suffix = rpcCode !== undefined ? ` (${rpcCode})` : ''
  return Object.assign(new Error(`ACP 请求失败${suffix}：${safeDetail}`), {
    rpcCode,
  })
}

async function killProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  const { pid } = child
  if (!pid || child.exitCode !== null || child.signalCode !== null) return

  if (isWindows) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    try {
      await execFileAsync(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 4_000,
      })
    } catch {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* Process already exited or cannot be signaled. */
        }
      }
    }
    return
  }

  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      /* Ignore if already dead. */
    }
  }
  await new Promise(resolve => setTimeout(resolve, 250))
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* Ignore if already dead. */
      }
    }
  }
}

export class AcpClient {
  readonly child: ChildProcessWithoutNullStreams
  readonly closed: Promise<void>
  private readonly pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (err: Error) => void }>()
  private readonly onNotification?: (packet: JsonRpcPacket) => void
  private readonly onRequest?: (packet: JsonRpcPacket) => void | Promise<void>
  private readonly onDiagnostic?: (message: string) => void
  private nextId = 0
  private stdoutBuffer = ''
  private readonly stderrRedactor = new StderrRedactor()
  private failure?: Error
  private closing?: Promise<void>
  private cancelSent = false

  constructor(options: AcpClientOptions) {
    this.onNotification = options.onNotification
    this.onRequest = options.onRequest
    this.onDiagnostic = options.onDiagnostic

    this.child = spawn(options.bin, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      detached: !isWindows,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams

    this.closed = new Promise<void>(resolve => {
      this.child.once('close', (code, signal) => {
        this.stderrRedactor.flush()
        const tail = this.stderrTail()
        const baseMessage = `ACP 进程提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`
        const detail = tail ? `${baseMessage}：${tail}` : baseMessage
        this.fail(classifyAcpError(detail, tail))
        resolve()
      })
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stderr.setEncoding('utf8')

    this.child.stderr.on('data', (chunk: string) => {
      this.stderrRedactor.push(chunk)
    })

    this.child.stderr.on('end', () => {
      this.stderrRedactor.flush()
    })

    this.child.stdout.on('data', (chunk: string) => {
      if (this.failure) return
      this.stdoutBuffer += chunk
      let newlineIndex = this.stdoutBuffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '')
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
        if (line.trim()) this.handleLine(line)
        newlineIndex = this.stdoutBuffer.indexOf('\n')
      }
      if (this.stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS) {
        this.stdoutBuffer = ''
        this.fail(new Error('ACP 标准输出单行超过最大缓冲限制，已中止以防内存溢出。'))
        try {
          this.child.stdout.destroy()
        } catch {
          /* Ignore destroy error. */
        }
      }
    })

    this.child.stdout.on('end', () => {
      const tail = this.stdoutBuffer.replace(/\r$/, '').trim()
      this.stdoutBuffer = ''
      if (tail) this.handleLine(tail)
    })

    this.child.stdin.on('error', () => {
      this.fail(new Error('ACP 输入管道已关闭。'))
    })

    this.child.on('error', err => {
      this.fail(new Error('无法启动 ACP 进程：' + redactText(err.message)))
    })
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  stderrTail(): string {
    return this.stderrRedactor.tail()
  }

  fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    for (const waiter of this.pending.values()) {
      waiter.reject(error)
    }
    this.pending.clear()
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (this.failure) throw this.failure
    if (!this.child.stdin.writable || this.child.stdin.destroyed) {
      throw new Error('ACP 输入管道不可写。')
    }
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }

  notify(method: string, params?: unknown): void {
    if (method === 'session/cancel') this.cancelSent = true
    this.writeFrame(params !== undefined ? { method, params } : { method })
  }

  respond(id: number | string, result: unknown): void {
    this.writeFrame({ id, result })
  }

  respondError(id: number | string, code: number, message: string, data?: unknown): void {
    this.writeFrame({
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    })
  }

  async request<T = any>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.failure) throw this.failure
    const id = ++this.nextId
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, { method, resolve, reject })
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (!this.pending.has(id)) return
            this.pending.delete(id)
            reject(new Error(`ACP 请求 ${method} 超时（${Math.round(timeoutMs / 1000)}s）。`))
          }, timeoutMs)
        }
        try {
          this.writeFrame(params !== undefined ? { id, method, params } : { id, method })
        } catch (err) {
          this.pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.pending.delete(id)
    }
  }

  private handleLine(line: string): void {
    if (this.failure) return
    let packet: JsonRpcPacket
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.onDiagnostic?.('忽略非对象 ACP 输出：' + redactText(line).slice(0, 160))
        return
      }
      packet = parsed as JsonRpcPacket
    } catch {
      this.onDiagnostic?.('忽略非 JSON 的 ACP 标准输出：' + redactText(line).slice(0, 160))
      return
    }

    if (typeof packet.method === 'string') {
      if (packet.id !== undefined && packet.id !== null) {
        if (!this.onRequest) {
          try {
            this.respondError(packet.id, -32601, 'Method not found')
          } catch {
            /* Transport closed. */
          }
          return
        }
        Promise.resolve(this.onRequest(packet)).catch(err => {
          try {
            this.respondError(packet.id as number | string, -32603, redactText((err as Error)?.message || 'Internal error'))
          } catch {
            /* Transport closed. */
          }
        })
      } else {
        try {
          this.onNotification?.(packet)
        } catch (err) {
          this.onDiagnostic?.('处理 ACP 通知异常：' + redactText((err as Error)?.message || String(err)))
        }
      }
      return
    }

    if (typeof packet.id === 'number') {
      const waiter = this.pending.get(packet.id)
      if (!waiter) return
      this.pending.delete(packet.id)
      if (packet.error) {
        waiter.reject(classifyAcpError(packet.error, this.stderrTail()))
      } else {
        waiter.resolve(packet.result)
      }
    }
  }

  close(options: AcpCloseOptions = {}): Promise<void> {
    if (!this.closing) {
      this.closing = this.shutdown(options)
    }
    return this.closing
  }

  private async shutdown(options: AcpCloseOptions): Promise<void> {
    const graceMs = options.graceMs ?? (options.cancel ? 500 : 1500)
    const alive = () => this.child.exitCode === null && this.child.signalCode === null

    if (alive() && !this.child.stdin.destroyed && this.child.stdin.writable) {
      if (options.cancel && options.sessionId && !this.cancelSent) {
        this.cancelSent = true
        try {
          this.child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: options.sessionId } }) + '\n',
          )
        } catch {
          /* Ignore write error during teardown. */
        }
      } else if (options.closeSession && options.sessionId && !this.failure) {
        try {
          await this.request('session/close', { sessionId: options.sessionId }, Math.min(graceMs, 1500))
        } catch {
          /* Fallback to stdin EOF and process termination. */
        }
      }
      try {
        this.child.stdin.end()
      } catch {
        /* Ignore EOF error. */
      }
    }

    if (alive()) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const exited = await Promise.race([
          this.closed.then(() => true),
          new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), graceMs)
          }),
        ])
        if (!exited && alive()) {
          await killProcessTree(this.child)
          try { this.child.stdin.destroy() } catch { /* Ignore destroy error. */ }
          try { this.child.stdout.destroy() } catch { /* Ignore destroy error. */ }
          try { this.child.stderr.destroy() } catch { /* Ignore destroy error. */ }
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    this.fail(options.cancel ? cancelledError() : new Error('ACP 客户端已关闭。'))
    let finalTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.closed,
        new Promise<void>(resolve => {
          finalTimer = setTimeout(resolve, FINAL_CLOSE_TIMEOUT_MS)
        }),
      ])
    } finally {
      if (finalTimer !== undefined) clearTimeout(finalTimer)
    }
  }
}
