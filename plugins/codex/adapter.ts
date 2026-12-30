import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { redactForStorage, redactText, STORED_REDACTED } from '../../src/snapshot-summary.ts'
import type { Adapter, RunContext } from '../../src/contracts.ts'
import { cancelled, connect, environment, executable, exhaustedAccountQuota, publicCommand, rpcError } from './process.ts'
import { getSessionAccess, performSessionAction } from './history.ts'
import type { Json, Packet } from './process.ts'
import type { OutboxAttempt, OutboxKind, OutboxRecord, OutboxStore } from '../../src/outbox.ts'
import type { CodexVerifierDependencies } from './outbox-bridge.ts'
import { directoryKey, directoryWithin } from './native-result.ts'
import { callManaged, toolSpecs } from '../../src/managed-baton-tools.mjs'

type Authorization = () => void | Promise<void>
type OutboxScope = { projectId: string, taskId: string, runId: string, projectRoot: string }
export interface CodexRunOutboxOptions extends OutboxScope {
  store: OutboxStore
  /** Optional last known native turn for a resumed session, not the new turn's ID. */
  previousNativeTurnId?: string
  assertAuthorized?: Authorization
  isFenced?: CodexVerifierDependencies['isFenced']
  timeoutMs?: number
}

export interface CodexRunNativeOptions {
  allowAutoReview?: boolean
  accountRateLimits?: boolean
  finalAnswerGraceMs?: number
  outbox?: CodexRunOutboxOptions
}

export interface CodexOutboxReconciliationOptions extends OutboxScope {
  store: OutboxStore
  outboxId: string
  sessionId: string
  /** Trusted cwd saved with the run; never infer this from a host response. */
  cwd: string
  request: CodexVerifierDependencies['request']
  isFenced?: CodexVerifierDependencies['isFenced']
  timeoutMs?: number
  signal?: AbortSignal
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function boundWorkspace(projectRoot: string, cwd: string) {
  const canonicalAbsolute = (path: string) => {
    if (!validId(path) || path.includes('\0')) return false
    const key = directoryKey(path)
    return process.platform === 'win32' || /^[a-z]:|^\\\\/i.test(path)
      ? /^[a-z]:\\/i.test(key) || /^\\\\[^.\\?][^\\]*\\[^\\]+(?:\\|$)/.test(key)
      : key.startsWith('/')
  }
  return canonicalAbsolute(projectRoot) && canonicalAbsolute(cwd) && directoryWithin(projectRoot, cwd)
}

function matchesScope(row: Pick<OutboxAttempt, 'adapter' | 'projectId' | 'taskId' | 'runId' | 'sessionId'>,
  scope: OutboxScope, sessionId: string) {
  return row.adapter === 'codex' && row.projectId === scope.projectId &&
    row.taskId === scope.taskId && row.runId === scope.runId && row.sessionId === sessionId
}

function checkOutboxScope(scope: OutboxScope, cwd: string) {
  if (![scope.projectId, scope.taskId, scope.runId].every(validId) ||
    !boundWorkspace(scope.projectRoot, cwd)) throw new Error('Invalid Codex outbox project/run binding')
}

function outboxBlocked(row: OutboxRecord) {
  return Object.assign(new Error('Codex durable delivery already exists or is unconfirmed; reconcile the original native turn without resending.'), {
    code: 'CODEX_OUTBOX_RECONCILE', retryable: false, outboxId: row.outboxId, status: row.status,
  })
}

/** Reconcile exactly one persisted, project-bound attempt; never creates or resumes a turn. */
export async function reconcileCodexOutboxAttempt(options: CodexOutboxReconciliationOptions) {
  const scope = { ...options }
  checkOutboxScope(scope, scope.cwd)
  if (!validId(scope.sessionId) || !validId(scope.outboxId)) throw new Error('Invalid Codex outbox recovery identity')
  const [{ CodexOutbox }, { createCodexNativeVerifier, recoverCodexOutbox }] = await Promise.all([
    import('../../src/outbox.ts'), import('./outbox-bridge.ts'),
  ])
  const outbox = new CodexOutbox(scope.store, { verifyTimeoutMs: scope.timeoutMs })
  const row = outbox.read(scope.outboxId)
  if (!row || !matchesScope(row, scope, scope.sessionId)) throw new Error('Codex outbox recovery identity mismatch')
  const verify = createCodexNativeVerifier({
    request: scope.request, isFenced: scope.isFenced, timeoutMs: scope.timeoutMs,
    resolveWorkspace: attempt => attempt.outboxId === scope.outboxId && matchesScope(attempt, scope, scope.sessionId)
      ? { projectRoot: scope.projectRoot, cwd: scope.cwd } : undefined,
  })
  return recoverCodexOutbox(outbox, verify, { outboxIds: [row.outboxId], signal: scope.signal })
}


type Profile = RunContext['profile']
type Connection = Awaited<ReturnType<typeof connect>>
const capabilities = ['thread/start', 'thread/resume', 'thread/read', 'turn/steer', 'turn/interrupt', 'activity', 'approval', 'user_input', 'usage', 'quota']

export async function probe(profile: Profile, assertAuthorized?: () => void) {
  try {
    const file = await executable('codex', profile.bin)
    const env = environment(profile)
    assertAuthorized?.()
    const [version, help] = await Promise.all([publicCommand(file, ['--version'], env), publicCommand(file, ['app-server', '--help'], env)])
    const match = /^codex-cli\s+(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/m.exec(version)
    if (!match || !help.includes('--stdio')) throw new Error()
    const source = /[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(file)
      ? 'OpenAI Codex Windows desktop package' : 'Codex CLI (publisher unverified)'
    return { available: true, version: match[1], message: source, capabilities: [...capabilities] }
  } catch {
    assertAuthorized?.()
    return { available: false, message: 'Codex CLI with app-server --stdio unavailable', capabilities: [] }
  }
}

// The OS owns this single-writer lease. Independent dispatcher processes contend for the same ID.
async function lease(id: string) {
  const hash = createHash('sha256').update(id.toLowerCase()).digest('hex').slice(0, 40)
  const name = 'orchestrator-codex-' + hash
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name :
    process.platform === 'linux' ? '\0' + name : join(tmpdir(), name + '.sock')
  const server = createServer(socket => socket.destroy())
  await new Promise<void>((done, reject) => {
    server.once('error', () => reject(new Error('Cannot acquire exclusive Codex thread lease')))
    server.listen(path, done)
  })
  return () => new Promise<void>(done => server.close(() => done()))
}

const shortToken = /\b(?:sk-|gh[pousr]_|github_pat_)[\w.-]+/g
export function display(value: string) {
  return redactText(value).replace(shortToken, '[redacted]')
}

const input = (text: string) => [{ type: 'text', text, text_elements: [] }]

const defaultFinalAnswerGraceMs = 2_000

function finalAnswerGrace(value: unknown) {
  const ms = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms <= 60_000
    ? ms : defaultFinalAnswerGraceMs
}

type FinalAnswer = { raw: string, itemId?: string }

function confirmedFinalAnswer(thread: Json | undefined, sessionId: string, turnId: string, answer: FinalAnswer) {
  if (thread?.id !== sessionId || !Array.isArray(thread.turns)) return
  const matches = thread.turns.filter((turn: Json) => turn?.id === turnId)
  if (matches.length !== 1) return
  const turn = matches[0]
  if (turn.status === 'inProgress') return 'running'
  if (turn.status !== 'completed' || (turn.itemsView != null && turn.itemsView !== 'full') ||
      !Array.isArray(turn.items)) return
  // Require the last persisted assistant message, rather than accepting some older
  // matching final answer from the turn. Compare exact source text before redaction.
  const latest = turn.items.findLast((item: Json) => item?.type === 'agentMessage')
  if (latest?.text !== answer.raw || (answer.itemId !== undefined && latest.id !== answer.itemId)) return
  // Some snapshots omit phase. In that case only the exact item already observed
  // as final_answer can establish that the stored message is the same one.
  if (latest.phase === 'final_answer' || (latest.phase == null && answer.itemId !== undefined)) return 'confirmed'
}

/** Fail before a model turn if a named official profile would use a custom gateway. Never log config. */
export function assertOfficialRoute(config:Json,env:NodeJS.ProcessEnv) {
  if(!config || typeof config!=='object' || Array.isArray(config)) throw Error('无法确认 OpenAI 官方线路，未发送任务。')
  const allowed=(value:unknown,api:boolean)=>{
    if(value==null||value==='') return true
    if(typeof value!=='string') return false
    try {
      const u=new URL(value)
      return u.protocol==='https:' && !u.port && !u.username && !u.password && !u.search && !u.hash &&
        (api ? u.hostname==='api.openai.com' && /^\/v1\/?$/.test(u.pathname) :
          ['chatgpt.com','chat.openai.com'].includes(u.hostname) && /^\/backend-api(?:\/codex)?\/?$/.test(u.pathname))
    } catch { return false }
  }
  const providers=config.model_providers
  if (providers!=null && (typeof providers!=='object' || Array.isArray(providers)))
    throw Error('此 Codex 环境覆盖了 OpenAI 官方线路。本次没有发送任务，也没有回退到其他模型；可选原生配置或 DSH。')
  const table=providers?.openai
  if (table!=null && (typeof table!=='object' || Array.isArray(table)))
    throw Error('此 Codex 环境覆盖了 OpenAI 官方线路。本次没有发送任务，也没有回退到其他模型；可选原生配置或 DSH。')
  const envValues=(pattern:RegExp)=>Object.entries(env??{}).filter(([key])=>pattern.test(key)).map(([,value])=>value)
  const nonempty=(v:unknown)=>v!=null && (typeof v!=='object' || Object.keys(v).length>0)
  if (![config.openai_base_url,table?.base_url,...envValues(/^openai_(?:base_url|api_base)$/i)].every(v=>allowed(v,true)) ||
      ![config.chatgpt_base_url,...envValues(/^chatgpt_base_url$/i)].every(v=>allowed(v,false)) ||
      table?.experimental_bearer_token || nonempty(table?.auth) || nonempty(table?.env_http_headers) ||
      nonempty(table?.http_headers) || nonempty(table?.query_params) || table?.requires_openai_auth===false ||
      table?.env_key!=null)
    throw Error('此 Codex 环境覆盖了 OpenAI 官方线路。本次没有发送任务，也没有回退到其他模型；可选原生配置或 DSH。')
}
export async function runNative(ctx: RunContext, beforeThread?: (rpc: Connection) => Promise<string>, prefix: string[] = [], requiredModel?: string,
  options: CodexRunNativeOptions = {}) {
  if (ctx.signal.aborted) throw cancelled()
  const config = options.outbox ? { ...options.outbox } : undefined
  if (config) {
    if (ctx.profile.adapter !== 'codex' || options.accountRateLimits === false) {
      throw new Error('Codex outbox cannot use a different adapter or account route')
    }
    checkOutboxScope(config, ctx.cwd)
  }
  const outboxApi = config ? await import('../../src/outbox.ts') : undefined
  const bridge = config ? await import('./outbox-bridge.ts') : undefined
  const outbox = config && new outboxApi!.CodexOutbox(config.store, { verifyTimeoutMs: config.timeoutMs })
  // A run has only one initial dispatch, even when its new native session ID was not yet saved by Core.
  const startId = config && 'codex-start-' + outboxApi!.hashOutboxPayload(
    JSON.stringify([config.projectId, config.taskId, config.runId]))
  const previous = startId && outbox && outbox.read(startId) || undefined
  if (previous) {
    if (!matchesScope(previous, config!, ctx.sessionId ?? previous.sessionId) ||
      previous.payloadHash !== outboxApi!.hashOutboxPayload(ctx.prompt) ||
      previous.expectedNativeTurnId !== config!.previousNativeTurnId) {
      throw new Error('Codex outbox initial dispatch identity mismatch')
    }
    if (previous.status !== 'pending') throw outboxBlocked(previous)
  }
  const readOnly = ctx.profile.permissionMode === 'read-only'
  const readonlyReviewer = readOnly && ['review', 'git'].includes(ctx.profile.role?.id)
  const autoApprove=!readOnly && options.allowAutoReview!==false &&
    ctx.profile.approvalsReviewer==='auto_review'
  const approvalsReviewer=autoApprove?'auto_review':'user'
  let sessionId = ctx.sessionId ?? previous?.sessionId
  let release = sessionId ? await lease(sessionId) : undefined
  let turnId: string | undefined
  let rpc: Connection | undefined
  let starting = false
  let steering = false
  const early: Packet[] = []
  const replies = new Map<string, (value: string) => void>()
  const answers = new Map<string, string>()
  let finish!: (value: string) => void
  let stop!: (e: Error) => void
  const grace = finalAnswerGrace(options.finalAnswerGraceMs ?? ctx.profile.finalAnswerGraceMs)
  let quotaSnapshot: Json | undefined
  let finalCandidate: FinalAnswer | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const activeItems = new Set<string>()
  let unknownActiveItem = false
  function clearGrace() { if (graceTimer !== undefined) clearTimeout(graceTimer); graceTimer = undefined }
  function invalidateFinal() { clearGrace(); finalCandidate = undefined }
  const completion = new Promise<string>((res, rej) => {
    finish = value => { if (!settled) { settled = true; invalidateFinal(); res(value) } }
    stop = error => { if (!settled) { settled = true; invalidateFinal(); rej(error) } }
  })
  completion.catch(() => {})
  let abort!: () => void
  const aborted = new Promise<never>((_, reject) => { abort = () => reject(cancelled()) })
  aborted.catch(() => {})
  ctx.signal.addEventListener('abort', abort, { once: true })
  function emit(type: Parameters<RunContext['emit']>[0]['type'], message: string, data?: Json) {
    ctx.emit({ type, message: redactForStorage(message).replace(shortToken, STORED_REDACTED), sessionId, data })
  }
  function classifyTurnError(value?: Json) {
    const error = rpcError(value, exhaustedAccountQuota(quotaSnapshot))
    if ('quota' in error) {
      // Core uses the last emitted reset time for its existing bounded retry policy.
      emit('quota', 'Codex account quota exhausted', error.quota as Json)
    }
    return error
  }


  async function sendDurably(kind: OutboxKind, payload: string, targetTurn?: string, authorize?: Authorization) {
    const currentSession = sessionId!, connection = rpc!
    const id = kind === 'turn.start' ? startId! : 'codex-steer-' + randomUUID()
    const known = outbox!.read(id)
    if (known && known.status !== 'pending') throw outboxBlocked(known)
    const row = outbox!.enqueue({
      outboxId: id, projectId: config!.projectId, taskId: config!.taskId, runId: config!.runId,
      adapter: 'codex', sessionId: currentSession, kind, maxAttempts: 1, expectedNativeTurnId: targetTurn,
      payloadHash: outboxApi!.hashOutboxPayload(payload), dispatchToken: known?.dispatchToken ?? randomUUID(),
    })
    // Only cancel a claim we actually owned and proved we never wrote. A competing
    // dispatcher or timeout after write is not proof of non-delivery.
    let ownClaim = false, wrote = false, authorizationFailed = false
    let denial: unknown, protocolFailure: unknown
    const sender = bridge!.createCodexOutboxSender({
      timeoutMs: config!.timeoutMs ?? 30_000, signal: ctx.signal,
      async assertAuthorized() {
        ownClaim = true
        try {
          await config!.assertAuthorized?.()
          if (ctx.signal.aborted) throw cancelled()
          await authorize?.()
        } catch (error) {
          denial = error
          authorizationFailed = true
          throw error
        }
      },
      async request(method, params, signal) {
        if (signal.aborted || settled || (kind === 'turn.steer' && turnId !== targetTurn)) throw cancelled()
        const request = method === 'turn/start' ? { ...params, effort: ctx.profile.effort, approvalsReviewer } : params
        if (kind === 'turn.steer') invalidateFinal()
        wrote = true
        try { return await connection.request(method, request) }
        catch (error) { protocolFailure = error; throw error }
      },
    })
    let result = await outbox!.dispatch(row.outboxId, payload, sender)
    if (result.status === 'acked' && result.nativeTurnId) return result.nativeTurnId
    if (ownClaim && !wrote) {
      outbox!.cancel(result.outboxId)
      if (authorizationFailed) throw denial
      if (ctx.signal.aborted || settled) throw cancelled()
      throw new Error('Codex authorization timed out before delivery')
    }
    if (ctx.signal.aborted) throw cancelled()
    if (wrote && (result.status === 'unverified' || result.status === 'sent')) {
      // An ambiguous reply can only be settled by exact, durable user input evidence.
      // Do not derive a fence from a dropped connection or a provider error.
      const verifier = bridge!.createCodexNativeVerifier({
        signal: ctx.signal, timeoutMs: config!.timeoutMs, isFenced: config!.isFenced,
        resolveWorkspace: attempt => matchesScope(attempt, config!, currentSession)
          ? { projectRoot: config!.projectRoot, cwd: ctx.cwd } : undefined,
        request(method, params, signal) {
          if (signal.aborted) throw cancelled()
          return connection.request(method, params)
        },
      })
      result = await outbox!.recover(result.outboxId, verifier)
      if (result.status === 'acked' && result.nativeTurnId) return result.nativeTurnId
    }
    if (ctx.signal.aborted) throw cancelled()
    if (protocolFailure instanceof Error && 'failureKind' in protocolFailure) {
      // Preserve the original provider classification for diagnosis, without advertising
      // an ambiguous durable turn as eligible for automatic resubmission.
      const detail = protocolFailure as Error & { code?: string, failureKind?: string, retryable?: boolean }
      emit('diagnostic', detail.message, { code: detail.code, failureKind: detail.failureKind,
        retryable: detail.retryable, deliveryUnconfirmed: true })
    }
    throw outboxBlocked(result)
  }

  function scheduleRead(candidate: FinalAnswer, attempts = 0) {
    clearGrace()
    if (!grace || !sessionId || !turnId || !rpc || activeItems.size || unknownActiveItem) return
    const thread = sessionId, turn = turnId, connection = rpc
    const stillCurrent = () => !settled && !ctx.signal.aborted && finalCandidate === candidate &&
      !activeItems.size && !unknownActiveItem
    graceTimer = setTimeout(async () => {
      graceTimer = undefined
      if (!stillCurrent()) return
      try {
        const { thread: snapshot } = await connection.request('thread/read', { threadId: thread, includeTurns: true })
        if (!stillCurrent()) return
        const result = confirmedFinalAnswer(snapshot, thread, turn, candidate)
        if (result === 'confirmed') {
          emit('diagnostic', 'Codex 未发送 turn/completed；已通过原生会话确认本轮完成。', { nativeTurnId: turn })
          finish(display(candidate.raw))
        } else if (result === 'running' && attempts < 2) {
          scheduleRead(candidate, attempts + 1)
        }
        // Missing, partial, failed, or mismatched data does not complete the run.
      } catch { /* Keep waiting for the normal completion, cancellation or connection failure. */ }
    }, grace * (attempts + 1))
  }

  let interrupted: (() => void) | undefined
  function receive(packet: Packet) {
    const { id, method } = packet
    const p = packet.params ?? {}
    if (settled && ctx.signal.aborted) {
      if (method === 'turn/completed' && p.threadId === sessionId && p.turn?.id === turnId) interrupted?.()
      return
    }
    if (method === 'account/rateLimits/updated') {
      // OpenCodex reuses the app server, but its run belongs to the selected DS route rather than the Codex account.
      if (options.accountRateLimits === false) return
      if (p.rateLimits?.limitId != null && p.rateLimits.limitId !== 'codex') return
      quotaSnapshot = p.rateLimits
      // Preserve the existing primary-window display; use the decisive exhausted
      // window only when classifying a turn failure.
      const primary = quotaSnapshot?.primary
      emit('quota', 'Codex rate limit update', { usedPercent: primary?.usedPercent, resetsAt: primary?.resetsAt })
      return
    }
    if (p.threadId === sessionId && starting && !turnId) { early.push(packet); return }
    if (method?.startsWith('item/autoApprovalReview/')) {
      if (p.threadId === sessionId && p.turnId === turnId) invalidateFinal()
      const phase=method.slice('item/autoApprovalReview/'.length)
      const message=phase==='started'?'Codex 正在自动审查审批请求':phase==='completed'?
        'Codex 自动审批审查已结束':'Codex 自动审批状态更新'
      emit('activity', message, {autoApprovalReview:phase})
      return
    }
    if (settled || !turnId || p.threadId !== sessionId || (p.turnId ?? p.turn?.id) !== turnId) {
      if (id !== undefined) rpc?.write({ id, error: { code: -32601, message: 'Request outside active turn' } })
      return
    }
    if (id !== undefined) {
      invalidateFinal()
      const requestId = String(id)
      if (method === 'item/tool/call' && ctx.profile.adapter==='codex' && ctx.managedBaton && !ctx.signal.aborted &&
          (p.namespace===null || p.namespace===undefined)) {
        const result=callManaged(ctx.managedBaton,sessionId,p.callId,p.tool,p.arguments)
        rpc!.write({id,result:{success:result.success,contentItems:[{type:'inputText',text:result.text}]}})
      } else if (method === 'item/tool/requestUserInput' && Array.isArray(p.questions) && p.questions.length && !p.questions.some((q: Json) => q.isSecret)) {
        const result: Record<string, { answers: string[] }> = Object.create(null)
        for (const [index, q] of p.questions.entries()) {
          const key = requestId + '/' + index
          replies.set(key, value => {
            result[q.id] = { answers: [value] }
            if (Object.keys(result).length === p.questions.length) rpc!.write({ id, result: { answers: result } })
          })
          emit('user_input', q.question, { id: key, options: (q.options ?? []).map((o: Json) => display(o.label)) })
        }
      } else if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        if (readOnly) {
          rpc!.write({ id, result: { decision: 'decline' } })
          const source = readonlyReviewer ? '只读验收角色' : '只读执行配置'
          emit('diagnostic', source + '已自动退回提权请求，可继续只读核查。', { requestId })
          return
        }
        const decisions = ['accept', 'decline', 'cancel']
        replies.set(requestId, value => {
          if (!decisions.includes(value)) throw new Error('Invalid decision for the current permission mode')
          rpc!.write({ id, result: { decision: value } })
        })
        emit('approval', p.command || p.reason || method, { requestId, decisions })
      } else {
        rpc!.write({ id, error: { code: -32601, message: 'Unsupported interactive request' } })
      }
      return
    }
    const item = p.item
    if ((method?.startsWith('item/') && method !== 'item/completed') ||
        method === 'turn/plan/updated' || method === 'turn/diff/updated') invalidateFinal()
    if (method === 'item/completed' && item?.type === 'agentMessage') {
      invalidateFinal()
      if (typeof item.text !== 'string') return
      emit(item.phase === 'commentary' ? 'activity' : 'assistant', item.text)
      answers.set(item.phase ?? 'unspecified', display(item.text))
      if (item.phase === 'final_answer' && item.text) {
        finalCandidate = { raw: item.text, itemId: typeof item.id === 'string' ? item.id : undefined }
        scheduleRead(finalCandidate)
      }
    } else if ((method === 'item/started' || method === 'item/completed') && item && !['userMessage', 'agentMessage'].includes(item.type)) {
      invalidateFinal()
      if (typeof item.id === 'string') {
        if (method === 'item/started') activeItems.add(item.id)
        else activeItems.delete(item.id)
      } else if (method === 'item/started') unknownActiveItem = true
      const phases: Record<string,string> = {reasoning:'模型思考',commandExecution:'执行命令',fileChange:'修改文件',
        mcpToolCall:'调用 MCP 工具',webSearch:'搜索网页',collabAgentToolCall:'调用子代理'}
      const action = phases[item.type]
      const started = method === 'item/started'
      const message = action ? (started ? '正在'+action : action+'已结束') : item.type + (started ? ' started' : ' completed')
      emit('activity', message, { phase:action ? method : undefined, itemType: item.type, status: item.status, exitCode: item.exitCode })
    } else if (method === 'thread/tokenUsage/updated') {
      emit('usage', 'Codex token usage', { ...p.tokenUsage?.last })
    } else if (method === 'error') {
      invalidateFinal()
      const error = classifyTurnError(p.error)
      const detail = error as Error & { code?: string, failureKind?: string, retryable?: boolean }
      emit('diagnostic', error.message, { willRetry: !!p.willRetry, code: detail.code,
        failureKind: detail.failureKind, retryable: detail.retryable })
    } else if (method === 'turn/completed') {
      if (p.turn.status === 'interrupted') return stop(cancelled())
      if (p.turn.status !== 'completed') return stop(classifyTurnError(p.turn.error))
      const result = answers.get('final_answer') ?? answers.get('partial_answer') ?? answers.get('unspecified')
      if (result === undefined) return stop(new Error('Codex completed without an assistant answer'))
      finish(result)
    }
  }
  try {
    if (ctx.signal.aborted) throw cancelled()
    if (config?.assertAuthorized) await Promise.race([Promise.resolve(config.assertAuthorized()), aborted])
    if (ctx.signal.aborted) throw cancelled()
    rpc = await connect(ctx.profile, ctx.cwd, receive, prefix, (error, method) =>
      method === 'turn/start' || method === 'turn/steer' ? classifyTurnError(error) : rpcError(error))
    if (ctx.signal.aborted) throw cancelled()
    const wait = <T>(promise: Promise<T>) => Promise.race([promise, aborted, rpc!.ended])
    if (config?.assertAuthorized) await wait(Promise.resolve(config.assertAuthorized()))
    if (ctx.signal.aborted) throw cancelled()
    const managed = ctx.profile.adapter==='codex' && !!ctx.managedBaton
    await wait(rpc.initialize(managed))
    const configuredProvider = ctx.profile.provider?.trim() || undefined
    const configuredModel = ctx.profile.model?.trim() || undefined
    if(!beforeThread && configuredProvider==='openai' && /^gpt-6\.(?:2-sol|(?:2|3)-astra)$/.test(configuredModel??'')) {
      const {config:effective}=await wait(rpc.request('config/read',{cwd:ctx.cwd,includeLayers:false}))
      assertOfficialRoute(effective,environment(ctx.profile))
      requiredModel=configuredModel
    }
    const provider = (beforeThread ? await wait(beforeThread(rpc)) : configuredProvider)?.trim() || undefined
    if (config?.assertAuthorized) await wait(Promise.resolve(config.assertAuthorized()))
    if (ctx.signal.aborted) throw cancelled()
    const threadOptions = {
      cwd: ctx.cwd, model: requiredModel ?? configuredModel, modelProvider: provider,
      sandbox: ctx.profile.permissionMode ?? 'workspace-write', approvalPolicy: readonlyReviewer?'never':'on-request',
      approvalsReviewer
    }
    const thread = sessionId ? await wait(rpc.request('thread/resume', { ...threadOptions, threadId: sessionId })) :
      await wait(rpc.request('thread/start', { ...threadOptions, ephemeral: false,
        ...(managed ? {dynamicTools:toolSpecs.filter(x=>ctx.profile.permissionMode!=='read-only'||x.name==='baton_status').map(spec=>({type:'function',...spec,deferLoading:false}))} : {}) }))
    if (typeof thread.thread?.id !== 'string' || (sessionId && sessionId !== thread.thread.id)) throw new Error('Unexpected Codex thread ID')
    if (config && (!boundWorkspace(config.projectRoot, thread.thread.cwd) ||
      directoryKey(thread.thread.cwd) !== directoryKey(ctx.cwd))) throw new Error('Codex thread cwd does not match the authorized run')
    if(managed && (typeof thread.thread.cwd!=='string' || directoryKey(thread.thread.cwd)!==directoryKey(ctx.cwd)))
      throw Error('Codex 会话目录与本次受管主控不符。')
    if (provider && thread.modelProvider !== provider) throw new Error('Codex selected a different model provider')
    if (requiredModel && thread.model !== requiredModel) {
      throw new Error(ctx.profile.adapter==='opencodex'?'Codex 会话未确认所选 OpenCodex 模型，已在发送任务前停止':'Codex 未确认所选官方模型，未发送任务。')
    }
    sessionId = thread.thread.id as string
    if (!release) release = await lease(sessionId)
    if (ctx.signal.aborted) throw cancelled()
    emit('session', 'Codex 原生会话已就绪', {model:thread.model,provider:thread.modelProvider})
    starting = true
    if (config) turnId = await sendDurably('turn.start', ctx.prompt, config.previousNativeTurnId)
    else {
      const result = await wait(rpc.request('turn/start', { threadId: sessionId, input: input(ctx.prompt),
        effort: ctx.profile.effort, approvalsReviewer }))
      turnId = result.turn?.id
    }
    if (!turnId) throw new Error('Missing Codex turn ID')
    emit('activity','Codex 已接收本轮任务',{nativeTurnId:turnId})
    starting = false
    ctx.bind({
      async send(text, assertAuthorized?: Authorization) {
        if (config) {
          if (steering) throw new Error('Another Codex steering delivery is in progress')
          if (ctx.signal.aborted || settled) throw cancelled()
          const unresolved = outbox!.listUnresolved().find(row => matchesScope(row, config, sessionId!))
          if (unresolved) throw outboxBlocked(unresolved)
          steering = true
          try { await sendDurably('turn.steer', text, turnId, assertAuthorized) } finally { steering = false }
          return
        }
        const approval = assertAuthorized?.()
        if (approval) await wait(Promise.resolve(approval))
        if (ctx.signal.aborted || settled) throw cancelled()
        invalidateFinal()
        await wait(rpc!.request('turn/steer', { threadId: sessionId, expectedTurnId: turnId, input: input(text) }))
      },
      async answer(id, value, assertAuthorized?: Authorization) {
        const reply = replies.get(id)
        if (!reply) throw new Error('Unknown or expired Codex request')
        const approval = assertAuthorized?.()
        if (approval) await wait(Promise.resolve(approval))
        if (ctx.signal.aborted || settled || replies.get(id) !== reply) throw cancelled()
        reply(value)
        replies.delete(id)
      }
    })
    for (const packet of early) receive(packet)
    return { text: await wait(completion), sessionId }
  } finally {
    settled = true
    invalidateFinal()
    ctx.signal.removeEventListener('abort', abort)
    try {
      if (rpc && ctx.signal.aborted && turnId) {
        // completion is fenced by settled. A matching notification can end
        // grace early, but only close() can certify process-tree exit.
        const notified = new Promise<void>(resolve => { interrupted = resolve })
        const interrupt = rpc.request('turn/interrupt', { threadId: sessionId, turnId }).then(() => notified)
        await Promise.race([interrupt.catch(() => {}), rpc.ended.catch(() => {}),
          delay(1500, undefined, { ref: false })])
      }
    } finally {
      try { ctx.bind({}); replies.clear() }
      finally { try { await rpc?.close(message => emit('activity', message), ctx.signal) } finally { await release?.() } }
    }
  }
}

const adapter: Adapter = {
  id: 'codex', title: 'Codex App Server', probe, run: ctx => runNative(ctx),
  getSessionAccess, performSessionAction,
  readCompletedNativeTurn: async (run,root) => (await import('./native-result.ts')).readCompletedNativeTurn(run,root)
}
export default adapter

