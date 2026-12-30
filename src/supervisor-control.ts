import {createHash, randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import type {Store} from './store.ts'
import {runtimePolicy, SUPERVISOR_CREDENTIAL_EVER_ISSUED_KEY} from './runtime-policy.ts'
import {credentialDigest,newSupervisorCredential,matchesSupervisorCredential} from './supervisor-credential.ts'
import {actionsFor, projectCheckpoint, redactSupervisorText, supervisorCapabilities, supervisorHandoff, supervisorNativeEntry,
  supervisorProfiles, supervisorSummary, supervisorTask} from './supervisor.ts'

export const SUPERVISOR_LIFECYCLE_KEY = 'supervisor.lifecycle'
export const SUPERVISOR_CONTROL_OWNED_KEY = 'supervisor.control.owned'
export const SUPERVISOR_PROJECT_BINDING_KEY = 'supervisor'
export const SUPERVISOR_CONTROL_OPERATION_PREFIX = 'supervisor.control.request:'
export const SUPERVISOR_CONTROL_PENDING_MS = 60_000
export const SUPERVISOR_EXTERNAL_LAST_KEY = 'supervisor.external.last'
export const SUPERVISOR_CONCURRENT_NOTICE_KEY = 'supervisor.external.concurrentNotice'
export const SUPERVISOR_CONCURRENT_WINDOW_MS = 10 * 60 * 1000
const SUPERVISOR_CREDENTIAL_KEY = 'supervisor.authorization.credential'
const CONCURRENT_NOTICE_MESSAGE = '检测到 10 分钟内有另一外部主控会话写入，请注意避免多窗口同时派单冲突'
const denied = () => Error('项目总控授权无效或已过期，请在当前绑定代次接手后重试')

const activeRuns = new Set(['starting','running','waiting_user','waiting_input','stopping'])
const resumableTasks = new Set(['review','failed','blocked','cancelled','paused'])
const resumableRuns = new Set(['succeeded','lost','failed','cancelled','quota_blocked'])
const sessionId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{4,120}$/i.test(value)
const harnessId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(value)
const timestamp = () => new Date(Date.now()).toISOString()

function normalizeExternalSupervisor(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const threadId = sessionId(item.threadId) ? item.threadId : null
  const harness = harnessId(item.harness) ? item.harness : null
  const updatedAt = typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt))
    ? item.updatedAt : null
  if (!threadId || !harness || !updatedAt) return null
  const native = supervisorNativeEntry({sessionId:threadId,profile:{adapter:harness}})
  const link = typeof native?.link === 'string' && /^(?:codex|https?|dsh):\/\//i.test(native.link)
    ? native.link : null
  return {harness,threadId,updatedAt,link}
}

function normalizeConcurrentNotice(raw: unknown, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const previousThreadId = sessionId(item.previousThreadId) ? item.previousThreadId : null
  const currentThreadId = sessionId(item.currentThreadId) ? item.currentThreadId : null
  const at = typeof item.at === 'string' ? item.at : null
  const atMs = at ? Date.parse(at) : Number.NaN
  if (!previousThreadId || !currentThreadId || !at || !Number.isFinite(atMs)) return null
  const elapsed = nowMs - atMs
  if (elapsed < 0 || elapsed > SUPERVISOR_CONCURRENT_WINDOW_MS) return null
  const harness = harnessId(item.harness) ? item.harness : 'codex'
  const message = typeof item.message === 'string' && item.message.trim()
    ? redactSupervisorText(item.message)
    : CONCURRENT_NOTICE_MESSAGE
  return {
    active:true,
    harness,
    previousThreadId,
    currentThreadId,
    at,
    windowMs:SUPERVISOR_CONCURRENT_WINDOW_MS,
    message,
  }
}
const nextId = () => 'S-' + randomUUID()
const revision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const bump = (value: number | null) => {
  if (value === Number.MAX_SAFE_INTEGER) throw Error('总控修订号已达上限')
  return (value ?? 0) + 1
}

export function projectBindingRevision(raw: any): number | null {
  if (revision(raw?.revision)) return raw.revision
  return (typeof raw === 'string' && raw.length) || raw?.threadId ? 0 : null
}

function bindingOf(raw: any) {
  if (typeof raw === 'string' && raw) return {threadId:raw,harness:null,source:null,revision:0}
  return raw?.threadId ? {...raw,revision:projectBindingRevision(raw)} : null
}

interface Lifecycle {
  version: number
  controlRevision: number
  handoffRevision: number | null
  current: any
  history: any[]
  migrationConflict?: string | null
}

interface Target {
  id: string | null
  taskId: string | null
  runId: string | null
  bindingRevision: number | null
  controlRevision: number
}

interface Receipt {
  version: 2
  state: 'pending' | 'done'
  action: string
  requestId: string
  fingerprint: string
  token: string
  at: number
  origin: Target
  progress?: Target
  result?: Target
}

interface Ports {
  store: Store
  snapshot(): any
  create(spec: any): any
  dispatch(taskId: string, profileId?: string): any
  cancel(taskId: string, runId: string | null): any
  resume(taskId: string, text: string, runId: string): any
  canResume(run: any): boolean
  liveRun(taskId: string, runId?: string | null): boolean
}

type NativeEntry = ReturnType<typeof supervisorNativeEntry>

function resolveOpenTarget(native: NativeEntry) {
  if (native?.link) return {kind:'url',url:native.link,sessionId:native.sessionId,runId:native.runId} as const
  if (native?.runId) return {kind:'run',runId:native.runId,sessionId:native.sessionId} as const
  if (native?.sessionId) return {kind:'copy',text:native.sessionId,sessionId:native.sessionId} as const
  return null
}

function targetKeyFor(itemId: string, target: NonNullable<ReturnType<typeof resolveOpenTarget>>) {
  return createHash('sha256').update(JSON.stringify([itemId,target])).digest('hex')
}

function nativeView(itemId: string, native: NativeEntry) {
  const target = resolveOpenTarget(native)
  return target ? {...native,targetKey:targetKeyFor(itemId,target)} : native
}

export class SupervisorControl {
  private readonly store: Store
  private readonly ports: Ports
  private readonly inFlight = new Set<string>()

  constructor(ports: Ports) {
    this.ports = ports
    this.store = ports.store
  }

  private lifecycle(): Lifecycle {
    const raw = this.store.get(SUPERVISOR_LIFECYCLE_KEY)
    const current = raw?.current && typeof raw.current === 'object' && !Array.isArray(raw.current) ? raw.current : null
    return {version:raw?.version ?? 0,controlRevision:raw?.controlRevision ?? 0,
      handoffRevision:raw?.handoffRevision ?? null,
      current,history:Array.isArray(raw?.history) ? raw.history.filter(item=>typeof item?.id === 'string') : [],
      migrationConflict:raw?.migrationConflict ?? null}
  }

  private rawBinding() { return this.store.get(SUPERVISOR_PROJECT_BINDING_KEY) }
  private binding() { return bindingOf(this.rawBinding()) }
  private bindingRevision() { return projectBindingRevision(this.rawBinding()) }
  controlRevision() { return this.lifecycle().controlRevision }
  migrationConflict() { return this.currentConflict() }

  private bindingProof(binding: any) {
    return binding ? [binding.source ?? null,binding.taskId ?? null,binding.runId ?? null,
      binding.harness ?? null,binding.threadId] : null
  }

  private get authorizationProject() {
    const root = typeof this.store.root === 'string' ? this.store.root : ''
    return process.platform === 'win32' ? root.toLowerCase() : root
  }

  private firstBindingKey(binding: any) {
    return 'supervisor.authorization.first:' +
      credentialDigest([this.authorizationProject,binding.harness,binding.threadId])
  }

  // The inherited Codex ID carries no generation. It can only select its original grant.
  private rememberFirstBinding(binding: any) {
    if (binding?.harness !== 'codex') return
    const key = this.firstBindingKey(binding)
    if (this.store.get(key) === null) this.store.set(key,binding.revision)
  }

  private authorizationTarget() {
    const state = this.lifecycle(), binding = this.binding()
    if (!sessionId(binding?.threadId) || !harnessId(binding.harness) ||
        !revision(binding.revision) || state.current?.awaitingBinding || this.currentConflict(state,binding))
      throw denied()
    return binding
  }

  private credentialScope(binding: any) {
    return [this.authorizationProject,binding.harness,binding.threadId,binding.revision]
  }

  lastExternalSupervisor() {
    return normalizeExternalSupervisor(this.store.get(SUPERVISOR_EXTERNAL_LAST_KEY))
  }

  concurrentNotice(nowMs = Date.now()) {
    return normalizeConcurrentNotice(this.store.get(SUPERVISOR_CONCURRENT_NOTICE_KEY),nowMs)
  }

  private isManagedThread(threadId: string) {
    const binding = this.binding()
    if ((binding?.source === 'managed' || binding?.source === 'migration') && binding.threadId === threadId) {
      return true
    }
    const current = this.lifecycle().current
    if (current?.managed === true && (current.nativeSessionId === threadId || current.sessionId === threadId)) {
      return true
    }
    const row = this.store.db.prepare(`SELECT 1 FROM runs r JOIN tasks t ON t.id=r.taskId
      WHERE t.kind='supervisor'
        AND (r.formalSessionId=? OR r.sessionId=? OR r.inheritedSessionId=? OR r.candidateSessionId=?)
      LIMIT 1`).get(threadId,threadId,threadId,threadId)
    return Boolean(row)
  }

  private recordExternalSupervisorActivity(codexThreadId: string) {
    const nowMs = Date.now()
    const at = new Date(nowMs).toISOString()
    const next = normalizeExternalSupervisor({harness:'codex',threadId:codexThreadId,updatedAt:at})
    if (!next) return
    this.store.transaction(() => {
      const previous = normalizeExternalSupervisor(this.store.get(SUPERVISOR_EXTERNAL_LAST_KEY))
      this.store.set(SUPERVISOR_EXTERNAL_LAST_KEY,next)
      if (previous && previous.threadId !== codexThreadId) {
        const prevMs = Date.parse(previous.updatedAt)
        const elapsed = nowMs - prevMs
        if (Number.isFinite(prevMs) && elapsed >= 0 && elapsed <= SUPERVISOR_CONCURRENT_WINDOW_MS) {
          const data = {
            harness:'codex',
            previousThreadId:previous.threadId,
            currentThreadId:codexThreadId,
            at,
            windowMs:SUPERVISOR_CONCURRENT_WINDOW_MS,
          }
          this.store.event('supervisor.concurrent_notice',CONCURRENT_NOTICE_MESSAGE,null,null,data)
          this.store.set(SUPERVISOR_CONCURRENT_NOTICE_KEY,{
            active:true,
            ...data,
            message:CONCURRENT_NOTICE_MESSAGE,
          })
        }
      }
    })
  }

  /** A native call stays attached to this binding through asynchronous preparation. */
  authorize(context: unknown) {
    if (!context || typeof context !== 'object' || Array.isArray(context)) throw denied()
    const {codexThreadId,credential} = context as {codexThreadId?: unknown; credential?: unknown}
    if (credential === undefined && !runtimePolicy(this.store).strictSupervisorBinding) {
      const relaxedCheck = () => {
        if (!sessionId(codexThreadId)) throw denied()
        if (runtimePolicy(this.store).strictSupervisorBinding) throw denied()
        if (this.isManagedThread(codexThreadId)) throw denied()
      }
      relaxedCheck()
      this.recordExternalSupervisorActivity(codexThreadId as string)
      return relaxedCheck
    }
    const original = this.authorizationTarget()
    const check = () => {
      const binding = this.authorizationTarget()
      if (binding.revision !== original.revision || binding.threadId !== original.threadId ||
          binding.harness !== original.harness ||
          (codexThreadId !== undefined &&
            ((binding.harness !== 'codex' && binding.harness !== 'opencodex') || codexThreadId !== binding.threadId)))
        throw denied()
      if (binding.source === 'managed') {
        // Managed supervisors use bounded native Baton tools rather than implicit
        // first-generation CODEX_THREAD_ID CLI write authority, and never exceed read-only.
        const run = binding.runId ? this.run(binding.runId) : null
        const task = binding.taskId ? this.task(binding.taskId) : null
        const currentProfile = task?.profileId ? this.store.profiles().find(p => p.id === task.profileId) : null
        const readOnly = this.store.get('permissionMode') === 'read-only' ||
          run?.profile?.permissionMode === 'read-only' || currentProfile?.permissionMode === 'read-only'
        const activeNative = codexThreadId !== undefined &&
          (run?.status === 'running' || (!!binding.taskId && this.ports.liveRun(binding.taskId, binding.runId ?? undefined)))
        if (credential === undefined || readOnly || activeNative) throw denied()
      }
      if (credential !== undefined) {
        if (!matchesSupervisorCredential(credential,this.credentialScope(binding),this.store.get(SUPERVISOR_CREDENTIAL_KEY)))
          throw denied()
      } else if (binding.harness !== 'codex' || codexThreadId === undefined ||
          this.store.get(this.firstBindingKey(binding)) !== binding.revision) {
        throw denied()
      }
    }
    check()
    return check
  }

  /** Proof for a private native adapter callback, not a credential and never an externally callable RPC. */
  assertManagedTool(taskId:string,runId:string,lifecycleId:string|null,harness:string,threadId:string) {
    const binding=this.authorizationTarget(), current=this.lifecycle().current, run=this.run(runId)
    if (!lifecycleId || !current?.managed || current.id!==lifecycleId || current.taskId!==taskId ||
        current.runId!==runId || current.switchRequest || current.expectedBindingRevision!==binding.revision ||
        binding.source!=='managed' || binding.harness!==harness || binding.taskId!==taskId ||
        binding.runId!==runId || binding.threadId!==threadId || current.nativeSessionId!==threadId ||
        run?.formalSessionId!==threadId || run.status!=='running' || this.task(taskId)?.kind!=='supervisor')
      throw denied()
    return binding.revision as number
  }

  issueCredential(expectedBindingRevision: unknown) {
    return this.store.transaction(() => {
      const binding = this.authorizationTarget()
      if (expectedBindingRevision !== binding.revision) throw Error('总控绑定代次已变化，请核对当前绑定')
      const credential = newSupervisorCredential()
      this.store.set(SUPERVISOR_CREDENTIAL_KEY,credentialDigest([...this.credentialScope(binding),credential]))
      this.store.set(SUPERVISOR_CREDENTIAL_EVER_ISSUED_KEY,true)
      return {bindingRevision:binding.revision,threadId:binding.threadId,harness:binding.harness,credential}
    })
  }

  private ownedIds(): string[] {
    const ids = this.store.get(SUPERVISOR_CONTROL_OWNED_KEY, [])
    return Array.isArray(ids) ? ids : []
  }

  private task(id: string | null) {
    return id && this.store.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id) ? this.store.task(id) : null
  }

  private run(id: string | null) {
    return id && this.store.db.prepare('SELECT 1 FROM runs WHERE id=?').get(id) ? this.store.run(id) : null
  }

  ownsTask(id: string) { return this.task(id)?.kind === 'supervisor' && this.ownedIds().includes(id) }

  private status(task: any, run: any, previous?: string) {
    if (run?.status === 'stopping') return 'stopping'
    if (run?.status === 'starting' || task?.requested || ['queued','waiting'].includes(task?.status)) return 'starting'
    if (activeRuns.has(run?.status)) return 'running'
    if (task?.status === 'cancelled') return 'stopped'
    if (run?.status === 'lost' && task?.status === 'blocked') return 'lost'
    return task?.status ?? previous ?? 'lost'
  }

  private native(current: any, run = this.run(current?.runId)) {
    const ownedRun = run?.taskId === current?.taskId ? run : null
    const adapter = ownedRun?.profile?.adapter ?? current?.harness ?? current?.native?.adapter
    return supervisorNativeEntry({id:ownedRun?.id ?? null, profile:{adapter},
      sessionId:current && Object.hasOwn(current,'nativeSessionId') ? current.nativeSessionId : current?.sessionId ?? null})
  }

  private external(binding: any) {
    if (!binding) return null
    return {
      id:'bound:' + (binding.harness ?? '') + ':' + binding.threadId,
      source:'project.bind', managed:false, active:false, taskId:null, runId:null, status:'bound',
      updatedAt:binding.boundAt, startedAt:binding.boundAt, harness:binding.harness,
      nativeSessionId:binding.threadId, sessionId:binding.threadId
    }
  }

  private evidence(taskId: string, run: any) {
    return !!run && run.taskId === taskId && this.ownsTask(taskId)
  }

  private carriesBinding(current: any, binding: any): boolean {
    return !!binding && ['managed','migration'].includes(binding.source) &&
      binding.taskId === current.taskId && binding.runId === current.runId &&
      binding.threadId === current.nativeSessionId && binding.harness === current.harness
  }

  private awaitingBinding(current: any, binding: any): boolean {
    return current.awaitingBinding === true && Object.hasOwn(current,'expectedBindingRevision') &&
      current.expectedBindingRevision === this.bindingRevision() &&
      Object.hasOwn(current,'handoffBinding') &&
      JSON.stringify(current.handoffBinding) === JSON.stringify(this.bindingProof(binding))
  }

  currentConflict(state = this.lifecycle(), binding = this.binding()): string | null {
    if (state.migrationConflict) return state.migrationConflict
    const current = state.current
    if (!current) return ['managed','migration'].includes(binding?.source) ? '无法确认受管工单归属' : null
    if (current.unverified || !this.ownsTask(current.taskId)) return '无法确认受管工单归属'
    const run = this.run(current.runId)
    if (current.runId && !this.evidence(current.taskId,run)) return '无法确认受管执行归属'
    if (current.awaitingBinding) {
      if (!this.awaitingBinding(current,binding)) return '待接手的项目原生绑定已变化'
      if (!['managed','migration'].includes(binding?.source)) return null
      const previous = this.run(binding.runId)
      return this.evidence(binding.taskId,previous) && previous.sessionId === binding.threadId &&
        previous.profile?.adapter === binding.harness ? null : '无法确认待接手的受管执行归属'
    }
    if (binding && (!this.carriesBinding(current,binding) || run?.sessionId !== binding.threadId ||
        run?.profile?.adapter !== binding.harness || !sessionId(binding.threadId) || !harnessId(binding.harness) ||
        (Object.hasOwn(current,'expectedBindingRevision') && current.expectedBindingRevision !== binding.revision)))
      return '项目原生绑定与当前受管执行不一致'
    if (current.nativeSessionId && !binding) return '找不到当前受管执行的原生绑定'
    const task = this.task(current.taskId)
    if (task?.status === 'external') {
      const follow = this.store.get('nativeFollow.' + task.id)
      const source = this.run(follow?.sourceRunId)
      if (!source || source.taskId !== task.id || this.store.latest(task.id).id !== follow.latestRunId ||
          (task.followRunId != null && task.followRunId !== source.id) ||
          !this.nativeRunEvidence(task.id,source))
        return '无法确认显式跟进的总控执行，请核实后重新绑定'
    }
    return null
  }

  private verifiableHistory(item: any) {
    if (item.unverified || item.conflict) return false
    if (!item.managed && !item.taskId && !item.runId) return true
    const run = this.run(item.runId)
    if (!this.evidence(item.taskId,run) || (item.harness && item.harness !== run.profile?.adapter)) return false
    const nativeId = item.nativeSessionId ?? item.sessionId
    return !nativeId || (sessionId(nativeId) && (nativeId === run.sessionId ||
      (item.nativeConfirmation === 'inherited' && nativeId === run.inheritedSessionId)))
  }

  private handoffPending(current: any, binding: any) {
    return !!current && !!binding && ['starting','running'].includes(current.status) && this.awaitingBinding(current,binding)
  }

  private currentNative(current: any, binding: any) {
    if (this.handoffPending(current,binding)) {
      const runId = ['managed','migration'].includes(binding.source) ? binding.runId : null
      return supervisorNativeEntry({id:runId,sessionId:binding.threadId,profile:{adapter:binding.harness}})
    }
    return this.native(current)
  }

  private target(state = this.lifecycle()): Target {
    const current = state.current ?? this.external(this.binding())
    return {id:current?.id ?? null, taskId:current?.taskId ?? null, runId:current?.runId ?? null,
      bindingRevision:this.bindingRevision(), controlRevision:state.controlRevision}
  }

  private archived(history: any[], previous: any, targetId: string | null, reason: string) {
    if (!previous || previous.id === targetId) return history
    return [{...previous,active:false,status:'handoff',endedAt:timestamp(),updatedAt:timestamp(),
      handoffTo:targetId,replacedBy:targetId,endedReason:reason},
      ...history.filter(item => item.id !== previous.id)].slice(0,20)
  }

  /** The only writer for project binding and the lifecycle. Call inside the initiating Store transaction. */
  private publish(state: Lifecycle, current: any, {history = state.history, binding, carry = false, preserveHandoff = carry}:
      {history?: any[]; binding?: any; carry?: boolean; preserveHandoff?: boolean} = {}) {
    if (!this.store.db.isTransaction) throw Error('总控变更需要项目事务')
    const origin = this.target(state)
    const requestId = carry && current?.receiptId
    const previous = requestId ? this.receipt(requestId) : null
    const switching = carry && current?.switchRequest ? this.receipt(current.switchRequest) : null
    const controlRevision = bump(state.controlRevision)
    const next = {...state,version:2,controlRevision,current,history,
      handoffRevision:preserveHandoff ? state.handoffRevision : controlRevision,
      migrationConflict:binding !== undefined ? null : state.migrationConflict}
    if (binding !== undefined) {
      if (projectBindingRevision(binding) !== this.bindingRevision()) {
        this.rememberFirstBinding(this.binding())
        this.rememberFirstBinding(binding)
        // 旧库可能只有当前凭据摘要，撤销前保留严格模式的继承依据。
        const credential = this.store.get(SUPERVISOR_CREDENTIAL_KEY)
        if (typeof credential === 'string' && credential.length > 0)
          this.store.set(SUPERVISOR_CREDENTIAL_EVER_ISSUED_KEY,true)
        this.store.set(SUPERVISOR_CREDENTIAL_KEY,null)
      }
      this.store.set(SUPERVISOR_PROJECT_BINDING_KEY,binding)
    }
    this.store.set(SUPERVISOR_LIFECYCLE_KEY,next)
    if (previous?.state === 'done' && this.sameTarget(previous.result,origin))
      this.saveReceipt({...previous,result:this.target(next)})
    if (switching?.state === 'pending' && this.sameTarget(switching.progress,origin))
      this.saveReceipt({...switching,progress:this.target(next)})
    return next
  }

  private migrationSyncMatches(latest: any, earlierRuns: any[]) {
    const receipts = this.store.db.prepare("SELECT id FROM operations WHERE id GLOB 'native-sync:*' AND result=?")
      .all(latest.id)
    const synced = this.store.db.prepare(`SELECT json_extract(data,'$.sourceRunId') AS sourceRunId FROM events
      WHERE type='run.synced' AND taskId=? AND runId=?`).all(latest.taskId,latest.id)
    if (!synced.length && !receipts.length) return true
    const source = earlierRuns.find(run => run.id === latest.resumedFrom)
    return !!source && receipts.length === 1 && receipts[0].id === 'native-sync:' + source.id &&
      source.sessionId === latest.sessionId && source.profile?.adapter === latest.profile?.adapter &&
      synced.every(event => event.sourceRunId === source.id)
  }

  private nativeRunEvidence(taskId: string, run: any) {
    const adapter = run?.profile?.adapter
    return this.evidence(taskId,run) && sessionId(run.sessionId) &&
      harnessId(adapter) && !this.store.db.prepare(`SELECT 1 FROM runs WHERE taskId!=? AND sessionId=?
        AND json_extract(profile,'$.adapter')=? LIMIT 1`).get(taskId,run.sessionId,adapter)
  }

  private failMigration(state: Lifecycle, current: any, taskId: string, reason: string) {
    const id = nextId()
    state.migrationConflict = reason
    this.publish(state,{id,managed:true,taskId,runId:null,nativeSessionId:null,
      unverified:true,status:'lost',updatedAt:timestamp()},
    {history:this.archived(state.history,current,id,reason)})
  }

  /** Consider legacy rows for ownership once, before process recovery. */
  migrate() {
    this.store.transaction(() => {
      const state = this.lifecycle()
      const binding = this.binding()
      let current = state.current
      let history = state.history
      let migrated: any
      const nativeId = binding?.threadId ?? (this.bindingRevision() === null ? current?.nativeSessionId ?? current?.sessionId : null)
      const explicitOwner = ['managed','migration'].includes(binding?.source)
      if (state.version === 2 && (current || !explicitOwner)) return
      const currentRun = this.run(current?.runId)
      const runs = nativeId && binding?.source !== 'external' ? this.store.runs() : []
      const candidates = runs.filter(run => run.sessionId === nativeId && this.evidence(run.taskId,run) &&
          (!binding?.harness || run.profile?.adapter === binding.harness) &&
          (!explicitOwner || (run.taskId === binding.taskId && run.id === binding.runId)) &&
          (!current || (current.status !== 'handoff' && run.taskId === current.taskId && run.id === current.runId &&
            (!current.harness || current.harness === run.profile?.adapter) &&
            (!current.nativeSessionId || current.nativeSessionId === nativeId))) &&
          !state.history.some(item => item.taskId === run.taskId && item.runId === run.id))
      const match = candidates.length === 1 ? candidates[0] : null
      if (candidates.length > 1) state.migrationConflict = '旧绑定匹配到多次受管执行，请核实原生会话'
      if (match) {
        const task = this.task(match.taskId), harness = match.profile?.adapter
        if (!this.nativeRunEvidence(task.id,match)) {
          this.failMigration(state,current,task.id,'无法确认受管执行的原生会话，请核实后重新绑定')
          return
        }
        current = {...current,id:current?.id ?? nextId(),managed:true,taskId:task.id,runId:match.id,
          nativeSessionId:nativeId,harness,profileId:match.profile?.id,status:this.status(task,match,current?.status),
          nativeConfirmation:binding?.confirmation ?? 'legacy',
          awaitingBinding:false,expectedBindingRevision:binding?.revision,
          taskStatus:task.status,runStatus:match.status,updatedAt:current?.updatedAt ?? timestamp()}
        const taskRuns = runs.filter(run => run.taskId === task.id)
        const [latest,...earlierRuns] = taskRuns
        // The follow receipt survives sync, but it selects a target only while the task is external.
        const followsNative = task.status === 'external'
        const follow = followsNative ? this.store.get('nativeFollow.' + task.id) : null
        const desiredRun = followsNative ? taskRuns.find(run => run.id === follow?.sourceRunId) : latest
        const superseded = desiredRun?.id !== match.id
        const validFollow = follow?.latestRunId === latest.id &&
          (task.followRunId == null || task.followRunId === follow.sourceRunId)
        if ((followsNative || superseded) &&
            (!this.nativeRunEvidence(task.id,desiredRun) ||
              (superseded && history.some(item => item.taskId === task.id && item.runId === desiredRun.id)) ||
              (followsNative ? !validFollow : !this.migrationSyncMatches(latest,earlierRuns)))) {
          const reason = followsNative ? '无法确认显式跟进的总控执行，请核实后重新绑定' :
            '无法确认后续总控执行的原生会话，请核实后重新绑定'
          this.failMigration(state,current,task.id,reason)
          return
        }
        if (superseded) {
          const id = nextId()
          history = this.archived(history,current,id,followsNative ? '已恢复显式跟进的总控执行' : '旧总控执行已有后续执行')
          current = {id,managed:true,taskId:task.id,runId:desiredRun.id,profileId:desiredRun.profile.id,
            harness:desiredRun.profile.adapter,nativeSessionId:desiredRun.sessionId,
            awaitingBinding:false,inheritedFrom:desiredRun.resumedFrom,
            nativeConfirmation:desiredRun.formalSessionId ? 'formal' : desiredRun.inheritedSessionId ? 'inherited' : 'legacy',
            status:this.status(task,desiredRun),taskStatus:task.status,runStatus:desiredRun.status,
            startedAt:desiredRun.startedAt,updatedAt:timestamp()}
        }
        if (!explicitOwner || superseded) {
          migrated = {threadId:current.nativeSessionId,harness:current.harness,taskId:task.id,runId:current.runId,
            source:'migration',boundAt:superseded ? timestamp() : binding?.boundAt ?? timestamp(),
            revision:bump(this.bindingRevision()),...(superseded ? {confirmation:current.nativeConfirmation} : {})}
          current.expectedBindingRevision = migrated.revision
          this.store.event('supervisor.bound','已恢复旧总控绑定的工单归属',task.id,current.runId,migrated)
        }
      } else {
        const task = this.task(current?.taskId)
        const followTask = task ?? this.task(binding?.taskId)
        if (binding?.source !== 'external' && (current?.status !== 'handoff' || explicitOwner) &&
            followTask?.status === 'external' && this.ownsTask(followTask.id)) {
          this.failMigration(state,current,followTask.id,'无法确认显式跟进的旧总控绑定，请核实后重新绑定')
          return
        }
        const live = current && this.evidence(current.taskId,currentRun) && this.ports.liveRun(current.taskId,currentRun.id)
        const queued = current && this.ownsTask(current.taskId) && task?.requested && !current.runId
        if (current?.status !== 'handoff' && (live || queued || (current && !binding && this.evidence(current.taskId,currentRun)))) {
          let awaitingBinding = false
          const expectedBindingRevision = this.bindingRevision()
          const handoffBinding = this.bindingProof(binding)
          if (queued && current.status === 'starting' && binding && (binding.source == null || binding.source === 'external') &&
              binding.taskId == null && binding.runId == null) {
            const savedProof = Object.hasOwn(current,'handoffBinding')
            const proofMatches = savedProof && JSON.stringify(current.handoffBinding) === JSON.stringify(handoffBinding)
            // v1 recorded the previous external entry as bound:<threadId> before revisions existed.
            const externalHandoff = typeof current.handoffFrom === 'string' && current.handoffFrom.startsWith('bound:')
            const handoffMatches = current.handoffFrom === 'bound:' + binding.threadId ||
              current.handoffFrom === this.external(binding)?.id
            const matches = Object.hasOwn(current,'expectedBindingRevision')
              ? current.expectedBindingRevision === expectedBindingRevision
              : proofMatches || handoffMatches
            awaitingBinding = matches && (!savedProof || proofMatches) && (!externalHandoff || handoffMatches)
          }
          current = {...current,managed:true,harness:currentRun?.profile?.adapter ?? current.harness,
            status:this.status(task,currentRun,current.status),awaitingBinding,
            ...(awaitingBinding ? {expectedBindingRevision,handoffBinding} : {})}
        } else {
          history = this.archived(history,current,this.external(binding)?.id ?? null,'旧控制记录已归档')
          const run = this.run(binding?.runId)
          if (explicitOwner) state.migrationConflict = '无法确认受管工单归属'
          current = explicitOwner ? {id:nextId(),managed:true,taskId:binding.taskId ?? null,runId:binding.runId ?? null,
            harness:binding.harness,nativeSessionId:binding.threadId,profileId:run?.profile.id,
            unverified:true,status:'lost',updatedAt:timestamp()} : null
        }
      }
      this.publish(state,current,{binding:migrated,history})
    })
  }

  /** Reconcile the exact task/Run changed by the caller, in that caller's transaction. */
  taskChanged(taskId: string, runId?: string, change: boolean | 'handoff-stop' = false) {
    const natural = change === true
    const state = this.lifecycle(), current = state.current
    if (current?.taskId !== taskId || !this.ownsTask(taskId) || (runId && current.runId !== runId)) return
    const task = this.task(taskId), run = this.run(current.runId)
    const status = this.status(task,run,current.status)
    const taskStatus = task?.status ?? null, runStatus = run?.status ?? null
    if (natural && current.status === status && current.taskStatus === taskStatus && current.runStatus === runStatus) return
    this.publish(state,{...current,status,taskStatus,runStatus,updatedAt:timestamp(),
      ...(!natural ? {receiptId:null,switchRequest:null} : {})},
    {carry:natural,preserveHandoff:natural || change === 'handoff-stop'})
  }

  scheduleConflict(taskId: string, state = this.lifecycle()) {
    if (state.current?.taskId === taskId) return this.currentConflict(state)
    if (state.current || !state.migrationConflict || !this.ownsTask(taskId)) return null
    // An ambiguous legacy binding has no current task. Only its candidate owners are affected.
    const binding = this.binding()
    const candidate = binding && this.store.db.prepare(`SELECT 1 FROM runs WHERE taskId=? AND sessionId=?
      AND (? IS NULL OR json_extract(profile,'$.adapter')=?) LIMIT 1`)
      .get(taskId,binding.threadId,binding.harness ?? null,binding.harness ?? null)
    return candidate ? this.currentConflict(state,binding) : null
  }

  assertCanSchedule(taskId: string) {
    const conflict = this.scheduleConflict(taskId)
    if (conflict) throw Error(conflict)
  }

  reserveRun(taskId: string, runId: string, resumedFrom: string | null): string | null {
    const state = this.lifecycle(), previous = state.current
    if (previous?.taskId !== taskId || !this.ownsTask(taskId)) return null
    const binding = this.binding()
    const conflict = this.currentConflict(state,binding)
    if (conflict) throw Error(conflict)
    const fresh = !previous.runId
    const profile = this.store.run(runId).profile
    const current = {...previous,id:fresh ? previous.id : nextId(),runId,
      profileId:profile.id,harness:profile.adapter,nativeSessionId:null,inheritedFrom:resumedFrom,
      native:null,nativeConfirmation:null,status:'starting',taskStatus:'running',runStatus:'starting',updatedAt:timestamp(),
      awaitingBinding:true, expectedBindingRevision:this.bindingRevision(),
      handoffBinding:this.bindingProof(binding), switchRequest:null, receiptId:fresh ? previous.receiptId : null}
    this.publish(state,current,{carry:fresh,history:fresh ? state.history :
      this.archived(state.history,previous,current.id,'已开始下一次总控执行')})
    return current.id
  }

  /** Select an already recorded Run only from a synchronous follow/sync transaction. */
  selectRun(taskId: string, runId: string, result = false) {
    const state = this.lifecycle(), previous = state.current, run = this.run(runId)
    if (previous?.taskId !== taskId) return
    this.assertCanSchedule(taskId)
    if (!this.evidence(taskId,run)) throw Error('无法确认受管执行归属')
    const id = previous.runId === runId ? previous.id : nextId()
    const binding = this.binding()
    const task = this.task(taskId)
    const current = {...previous,id,runId,profileId:run.profile.id,harness:run.profile.adapter,nativeSessionId:run.sessionId,
      native:null,nativeConfirmation:run.formalSessionId?'formal':run.inheritedSessionId?'inherited':'legacy',
      awaitingBinding:false,receiptId:null,switchRequest:null,inheritedFrom:result ? run.resumedFrom : null,
      taskStatus:task.status,runStatus:run.status,status:this.status(task,run),updatedAt:timestamp()}
    const nextBinding = this.managedBinding(current,run.sessionId,binding)
    current.expectedBindingRevision = nextBinding?.revision ?? this.bindingRevision()
    this.publish(state,current,{binding:nextBinding,history:id === previous.id ? state.history :
      this.archived(state.history,previous,id,'已选择原生执行')})
  }

  isFollowingRun(taskId: string, runId: string) {
    const current = this.lifecycle().current
    return current?.taskId !== taskId || (current.runId === runId && this.carriesBinding(current,this.binding()))
  }

  assertCanFollowRun(taskId: string, run: any) {
    if (this.taskTarget(taskId) && !this.nativeRunEvidence(taskId,run))
      throw Error('无法确认所选总控执行的原生会话')
  }

  private managedBinding(current: any, threadId: string, binding: any) {
    if (this.carriesBinding({...current,nativeSessionId:threadId},binding)) return undefined
    return {threadId,harness:current.harness,taskId:current.taskId,runId:current.runId,
      revision:bump(this.bindingRevision()),source:'managed',confirmation:current.nativeConfirmation,boundAt:timestamp()}
  }

  /** Run evidence is independent of whether the Run still represents the project. */
  observeSession(taskId: string, runId: string, lifecycleId: string | null, id: string, kind: 'candidate'|'inherited'|'formal') {
    if (!sessionId(id)) return
    const run = this.run(runId)
    if (!this.evidence(taskId,run) || !activeRuns.has(run.status) || run.status === 'stopping') return
    if (kind === 'candidate') {
      this.store.db.prepare('UPDATE runs SET candidateSessionId=? WHERE id=?').run(id,runId)
      return
    }
    if (run.formalSessionId) return
    if (kind === 'inherited' && run.sessionId) return
    const state = this.lifecycle(), current = state.current, binding = this.binding()
    const mayBind = lifecycleId && current?.id === lifecycleId && current.taskId === taskId && current.runId === runId &&
      current.harness === run.profile.adapter && !this.currentConflict(state,binding) &&
      Object.hasOwn(current,'expectedBindingRevision') && current.expectedBindingRevision === this.bindingRevision() &&
      (this.awaitingBinding(current,binding) || this.carriesBinding(current,binding))
    const column = kind === 'inherited' ? 'inheritedSessionId' : 'formalSessionId'
    this.store.db.prepare('UPDATE runs SET sessionId=?, '+column+'=? WHERE id=?').run(id,id,runId)
    if (!mayBind) return
    const next = {...current,nativeSessionId:id,nativeConfirmation:kind,awaitingBinding:false}
    if (state.handoffRevision === null && !Object.hasOwn(current,'legacyBindingRevision'))
      next.legacyBindingRevision = this.bindingRevision()
    const nextBinding = this.managedBinding(next,id,binding) ?? {...binding,confirmation:kind}
    this.publish(state,{...next,
      expectedBindingRevision:nextBinding?.revision ?? this.bindingRevision(),updatedAt:timestamp()},
    {binding:nextBinding,carry:true})
    this.store.event(kind === 'formal' ? 'supervisor.bound' : 'supervisor.inherited',
      kind === 'formal' ? '项目总控已绑定至原生会话' : '已沿用来源执行的原生会话入口',taskId,runId,
      {threadId:id,harness:current.harness,source:kind})
  }

  wakeOwnership(state = this.lifecycle()) {
    const current = state.current
    if (current?.managed !== true || !current.taskId || !['starting','running','review'].includes(current.status) ||
        this.currentConflict(state)) return null
    return {taskId:current.taskId,runId:current.runId ?? null,token:this.ownershipToken(state)}
  }

  private ownershipToken(state: Lifecycle, runId?: string) {
    const current = state.current, owner = [current.id,current.taskId]
    if (runId !== undefined) owner.push(runId)
    if (state.handoffRevision !== null) return JSON.stringify([...owner,'handoff',state.handoffRevision])
    // Older pending handoffs have four fields. Wake keeps the Run in its separate reservation field.
    const legacy = Object.hasOwn(current,'legacyBindingRevision') ? current.legacyBindingRevision : this.bindingRevision()
    return JSON.stringify(runId === undefined ? [...owner,'legacy',legacy] : [...owner,legacy])
  }

  guard(taskId: string, runId: string, operation?: 'wake'): string | null {
    const state = this.lifecycle(), current = state.current
    if (operation === 'wake') {
      const run = this.run(runId)
      if (current?.taskId !== taskId || current.runId !== runId || current.status !== 'review' ||
          !run?.sessionId || !run.cwd) return null
      return this.wakeOwnership(state)?.token ?? null
    }
    const conflict = this.scheduleConflict(taskId,state)
    if (conflict) throw Error(conflict)
    if (current?.taskId !== taskId) return null
    if (current.runId !== runId) throw Error('总控执行控制权已变化')
    return this.ownershipToken(state,runId)
  }

  taskTarget(taskId: string) {
    const state = this.lifecycle()
    return state.current?.taskId === taskId ? this.target(state) : null
  }

  sameTarget(a: any, b: any) {
    return a === null && b === null || a != null && b != null && a.id === b.id && a.taskId === b.taskId &&
      a.runId === b.runId && a.bindingRevision === b.bindingRevision && a.controlRevision === b.controlRevision
  }

  state(params: any = {}) {
    const state = this.lifecycle(), binding = this.binding(), snapshot = this.ports.snapshot()
    const target = this.target(state)
    const conflict = this.currentConflict(state,binding)
    let current = state.current
    if (current) {
      const task = this.task(current.taskId), run = this.run(current.runId)
      const native = conflict ? null : nativeView(current.id,this.currentNative(current,binding))
      current = {...current,sessionId:current.nativeSessionId ?? null,native,nativeLink:native?.link ?? null,
        cwd:run?.cwd ?? null, taskStatus:task?.status ?? null,runStatus:run?.status ?? null,
        conflict,
        stopAllowed:!current.unverified && this.ownsTask(current.taskId) && (!current.runId || run?.taskId === current.taskId),
        handoffPending:!conflict && this.handoffPending(current,binding),
        active:!!task?.requested || activeRuns.has(run?.status), ...target}
    } else {
      current = this.external(binding)
      if (current) {
        const native = conflict ? null : nativeView(current.id,this.native(current))
        current = {...current,...target,native,nativeLink:native?.link ?? null,conflict}
      }
    }
    if (current) current.actions = actionsFor(current,snapshot)
    const reason = params.reason || (current ? '项目总控：' + current.status : '尚无项目总控会话')
    return {current, bindingRevision:target.bindingRevision,controlRevision:target.controlRevision,
      lastExternalSupervisor:this.lastExternalSupervisor(),
      concurrentNotice:this.concurrentNotice(),
      history:state.history.map(item => this.verifiableHistory(item) ? {...item,native:nativeView(item.id,this.native(item))} :
        {...item,unverified:true,native:null,nativeLink:null}),
      summary:supervisorSummary(snapshot,reason),profiles:supervisorProfiles(snapshot),
      ...(params.checkpoint === true ? {checkpoint:projectCheckpoint(snapshot,current)} : {})}
  }

  private open(params: any) {
    const state = this.lifecycle()
    const binding = this.binding()
    const current = state.current ?? this.external(binding)
    const fromHistory = params.historyId !== undefined
    const conflict = fromHistory ? null : this.currentConflict(state,binding)
    if (params.targetKey !== undefined) {
      if (fromHistory || typeof params.targetKey !== 'string' || !params.targetKey.trim())
        throw Error('总控入口选择器无效')
      if (current && !conflict) {
        const target = resolveOpenTarget(this.currentNative(current,binding))
        if (target && params.targetKey === targetKeyFor(current.id,target)) return target
      }
      for (const item of state.history) {
        if (!this.verifiableHistory(item)) continue
        const target = resolveOpenTarget(this.native(item))
        if (target && params.targetKey === targetKeyFor(item.id,target)) return target
      }
      throw Error('总控入口目标已变化，请刷新面板')
    }
    if (conflict) throw Error(conflict)
    const item = fromHistory ? state.history.find(item => item.id === params.historyId) : current
    if (!item) throw Error('找不到指定的项目总控会话')
    if (fromHistory && !this.verifiableHistory(item)) throw Error('无法确认历史总控会话归属')
    const target = resolveOpenTarget(fromHistory ? this.native(item) : this.currentNative(item,binding))
    if (target) return target
    throw Error('当前执行没有保存可用的原生会话入口')
  }

  private receipt(requestId: string): Receipt | null {
    const row = this.store.db.prepare('SELECT result FROM operations WHERE id=?')
      .get(SUPERVISOR_CONTROL_OPERATION_PREFIX + requestId)
    return row ? JSON.parse(String(row.result)) : null
  }

  private saveReceipt(receipt: Receipt) {
    this.store.db.prepare('INSERT OR REPLACE INTO operations(id,result) VALUES(?,?)')
      .run(SUPERVISOR_CONTROL_OPERATION_PREFIX + receipt.requestId,JSON.stringify(receipt))
  }

  private result(params: any, outcome: 'stale'|'busy'|'replay'|'applied', reason?: string) {
    return {...this.state(params), outcome,
      [outcome]:true,request:{requestId:params.requestId ?? null,reason:reason ?? null}}
  }

  private validateExpected(params: any, target: Target, action: string) {
    for (const [key,value] of Object.entries({
      expectedBindingRevision:target.bindingRevision,expectedControlRevision:target.controlRevision,
      expectedSessionId:target.id,expectedTaskId:target.taskId,expectedRunId:target.runId
    })) {
      if (params[key] !== undefined && params[key] !== value) return key
    }
    if (action === 'project.bind' && params.expectedBindingRevision === undefined &&
        (target.bindingRevision !== null || target.controlRevision > 1))
      return 'expectedBindingRevision'
    return null
  }

  private inputs(params: any) {
    const names = ['profileId','prompt','reason','threadId','harness','expectedSessionId','expectedTaskId',
      'expectedRunId','expectedBindingRevision','expectedControlRevision']
    for (const name of ['expectedBindingRevision','expectedControlRevision']) {
      const value = params[name]
      if (value !== undefined && !(name === 'expectedBindingRevision' && value === null) && !revision(value))
        throw Error('总控修订号无效')
    }
    return Object.fromEntries(names.map(name => [name,params[name]]))
  }

  private finish(receipt: Receipt) {
    const pending = this.receipt(receipt.requestId)
    if (pending?.state !== 'pending' || pending.token !== receipt.token) throw Error('总控请求领取凭据已过期')
    this.saveReceipt({...receipt,state:'done',result:this.target()})
  }

  private bind(params: any) {
    const state = this.lifecycle(), current = state.current, binding = this.binding()
    if (current && this.ownsTask(current.taskId) &&
        (this.ports.liveRun(current.taskId) || activeRuns.has(this.run(current.runId)?.status) || this.task(current.taskId)?.requested))
      throw Error('请先停止当前受管总控再换绑')
    if (!current && !state.migrationConflict && binding?.source === 'external' && binding.threadId === params.threadId && binding.harness === params.harness)
      return
    const next = {threadId:params.threadId,harness:params.harness,source:'external',
      boundAt:timestamp(),revision:bump(this.bindingRevision())}
    const target = this.external(next)
    const reason = '项目总控已绑定至外部会话'
    const external = !binding?.taskId && !['managed','migration'].includes(binding?.source) ? this.external(binding) : null
    const previousExternal = external && this.currentConflict(state,binding) ? {...external,unverified:true} : external
    const history = this.archived(this.archived(state.history,previousExternal,target?.id,reason),current,target?.id,reason)
    this.publish(state,null,{binding:next,history})
    this.store.event('supervisor.bound',reason,null,null,next)
  }

  private stop(receipt: Receipt) {
    const current = this.lifecycle().current
    if (!current) {
      if (this.binding()) throw Error('外部总控会话不受本调度停止')
      return
    }
    if (current.unverified || !this.ownsTask(current.taskId) ||
        (current.runId && !this.evidence(current.taskId,this.run(current.runId))))
      throw Error('无法确认受管工单归属')
    if (activeRuns.has(this.run(current.runId)?.status) && !this.ports.liveRun(current.taskId,current.runId))
      throw Error('找不到可停止的受控执行，请刷新项目状态')
    if (current.switchRequest) {
      this.publish(this.lifecycle(),{...current,switchRequest:null,receiptId:receipt.requestId})
    }
    if (current.status === 'done') return
    this.ports.cancel(current.taskId,current.runId)
    if (current.status === 'stopped') return
    const stopped = this.lifecycle()
    this.publish(stopped,{...stopped.current,receiptId:receipt.requestId,switchRequest:null,updatedAt:timestamp()})
    this.store.event('supervisor.stopped','已请求停止项目总控',current.taskId,current.runId)
  }

  private resumableRun(taskId: string, runId: string) {
    const task = this.task(taskId), run = this.run(runId)
    return this.evidence(taskId,run) && resumableTasks.has(task?.status) && resumableRuns.has(run.status) &&
      sessionId(run.sessionId) && this.ports.canResume(run) ? run : null
  }

  private beginSwitch(receipt: Receipt, authorize?: () => void) {
    return this.store.transaction(() => {
      const pending = this.receipt(receipt.requestId)
      if (pending?.token !== receipt.token || !this.sameTarget(pending.progress ?? receipt.origin,this.target()))
        return false
      const current = this.lifecycle().current
      if (current.switchRequest === receipt.requestId) return true
      if (current.switchRequest) throw Error('总控正在交接')
      authorize?.()
      this.ports.cancel(current.taskId,current.runId)
      const stopped = this.lifecycle()
      this.publish(stopped,{...stopped.current,switchRequest:receipt.requestId,receiptId:null})
      this.saveReceipt({...pending,progress:this.target()})
      return true
    })
  }

  private launch(params: any, action: string, receipt: Receipt, profileId: string, resumeRun: any) {
    const state = this.lifecycle(), binding = this.binding()
    const previous = state.current ?? this.external(binding)
    const snapshot = this.ports.snapshot()
    const reason = redactSupervisorText(params.reason).replace(/\s+/g,' ').trim().slice(0,160) ||
      (action === 'supervisor.resume' ? '恢复项目总控' : '启动项目总控')
    const prompt = params.prompt || (action === 'supervisor.resume' ? '恢复项目总控，依据交接记录继续处理项目。' : '')
    const checkpoint = projectCheckpoint(snapshot,previous,profileId)
    const spec = supervisorTask(snapshot,profileId,prompt,reason,checkpoint)
    const task = resumeRun ? this.task(resumeRun.taskId) : this.ports.create({...spec,kind:'supervisor',sourceTaskId:null})
    const owned = this.ownedIds()
    if (!owned.includes(task.id)) this.store.set(SUPERVISOR_CONTROL_OWNED_KEY,[...owned,task.id])
    const id = nextId()
    const current = {id,taskId:task.id,runId:null,managed:true,source:'supervisor',profileId,reason,status:'starting',
      harness:null,nativeSessionId:null, awaitingBinding:true, expectedBindingRevision:this.bindingRevision(),
      handoffBinding:this.bindingProof(binding),
      handoffFrom:previous?.id ?? null,requestId:receipt.requestId,receiptId:receipt.requestId,
      startedAt:timestamp(),updatedAt:timestamp()}
    this.publish(state,current,{history:this.archived(state.history,previous,id,reason)})
    if (resumeRun) {
      const capabilities = supervisorCapabilities(snapshot, resumeRun.profile)
      const handoff = supervisorHandoff(supervisorSummary(snapshot,reason),reason,checkpoint,capabilities)
      this.ports.resume(task.id,handoff,resumeRun.id)
    } else this.ports.dispatch(task.id,profileId)
    this.store.event(action === 'supervisor.resume' ? 'supervisor.resumed' : previous ? 'supervisor.switched' : 'supervisor.started',
      reason,task.id,this.lifecycle().current.runId,{sessionId:id,handoffFrom:previous?.id ?? null,checkpoint})
    if (previous) this.store.event('supervisor.handoff',reason,task.id,this.lifecycle().current.runId,
      {sessionId:id,fromSessionId:previous.id,fromTaskId:previous.taskId,fromRunId:previous.runId})
  }

  async request(action: string, params: any = {}, authorize?: () => void) {
    if (action === 'supervisor.state') return this.state(params)
    if (action === 'supervisor.open') return this.open(params)
    if (!['project.bind','supervisor.start','supervisor.stop','supervisor.resume'].includes(action))
      throw Error('未知的总控操作 ' + action)
    const requestId = params.requestId ?? (['supervisor.stop','project.bind'].includes(action) ? randomUUID() : null)
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 120 || /[\x00-\x1f]/.test(requestId))
      throw Error('请求 ID 无效')
    const input = this.inputs(params)
    const fingerprint = createHash('sha256').update(JSON.stringify([action,input])).digest('hex')
    params = {...input,requestId,checkpoint:params.checkpoint === true}
    const decision = this.store.transaction(() => {
      const existing = this.receipt(requestId)
      if (existing && existing.action !== action) throw Error('这个总控请求 ID 已用于其他操作')
      if (existing && existing.version !== 2) return {outcome:'stale',reason:'legacy-receipt'} as const
      const legacyKey = action + ':' + requestId
      if (!existing && this.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(legacyKey))
        return {outcome:'stale',reason:'legacy-receipt'} as const
      if (existing && existing.fingerprint !== fingerprint) throw Error('这个总控请求 ID 的输入已变化')
      if (existing?.state === 'done') return this.sameTarget(existing.result,this.target())
        ? {outcome:'replay'} as const : {outcome:'stale',reason:'result-target-changed'} as const
      if (existing && (this.inFlight.has(existing.token) || Date.now() - existing.at < SUPERVISOR_CONTROL_PENDING_MS))
        return {outcome:'busy',reason:'operation-in-progress'} as const
      const current = this.lifecycle().current
      const continuingSwitch = existing && current?.switchRequest === requestId &&
        this.sameTarget(existing.progress,this.target())
      const stale = !continuingSwitch && this.validateExpected(params,this.target(),action)
      if (stale || (existing && !continuingSwitch && !this.sameTarget(existing.origin,this.target())))
        return {outcome:'stale',reason:stale || 'origin-target-changed'} as const
      const receipt: Receipt = {version:2,state:'pending',action,requestId,fingerprint,
        token:randomUUID(),at:Date.now(),origin:existing?.origin ?? this.target(),progress:existing?.progress}
      this.saveReceipt(receipt)
      return {receipt}
    })
    if (decision.outcome) return this.response(action,params,decision.outcome,decision.reason)
    const {receipt} = decision
    this.inFlight.add(receipt.token)
    try {
      const prior = this.lifecycle().current
      const task = this.task(prior?.taskId)
      const isLaunch = action === 'supervisor.start' || action === 'supervisor.resume'
      let resumeRun: any, profileId: string
      if (isLaunch) {
        const conflict = this.currentConflict()
        if (conflict) throw Error(conflict)
        if (action === 'supervisor.resume' && !prior && !this.binding() && !this.lifecycle().history.length)
          throw Error('没有可恢复的项目总控会话')
        if (action === 'supervisor.start' && (typeof params.prompt !== 'string' || !params.prompt.trim() ||
            typeof params.profileId !== 'string' || !params.profileId.trim())) throw Error('请填写执行配置及本次请求')
        const snapshot = this.ports.snapshot()
        if (snapshot.project?.draining) throw Error('调度正在收尾')
        resumeRun = action === 'supervisor.resume' ? this.resumableRun(prior?.taskId,prior?.runId) : null
        const available = supervisorProfiles(snapshot).filter(profile => profile.available).map(profile=>profile.id)
        profileId = resumeRun?.profile.id ?? params.profileId ??
          [prior?.profileId,snapshot.project?.defaultProfileId,...available].find(id=>available.includes(id))
        if (!resumeRun && !available.includes(profileId)) throw Error('没有可用的执行配置')
      }
      if (isLaunch && prior && (this.ports.liveRun(prior.taskId) || task?.requested ||
          activeRuns.has(this.run(prior.runId)?.status))) {
        if (action === 'supervisor.resume') return this.result(params,'busy','run-active')
        if (!this.beginSwitch(receipt,authorize)) return this.result(params,'stale','origin-target-changed')
        const deadline = Date.now() + 3500
        while (this.ports.liveRun(prior.taskId) && Date.now() < deadline) await delay(35)
        try { authorize?.() }
        catch (error) {
          // Release only this request's switch reservation. The old Run's stop was already sent.
          this.store.transaction(()=>{
            const state = this.lifecycle(), pending = this.receipt(requestId)
            if (pending?.token === receipt.token && state.current?.switchRequest === requestId &&
                this.sameTarget(pending.progress,this.target(state))) {
              this.publish(state,{...state.current,switchRequest:null},{preserveHandoff:true})
            }
          })
          throw error
        }
        if (this.ports.liveRun(prior.taskId)) {
          this.store.transaction(()=>{
            const state = this.lifecycle(), pending = this.receipt(requestId)
            if (pending?.token === receipt.token && state.current?.switchRequest === requestId &&
                this.sameTarget(pending.progress,this.target(state))) this.saveReceipt({...pending,at:0})
          })
          return this.result(params,'busy','stop-unconfirmed')
        }
      }
      const applied = this.store.transaction(() => {
        const state = this.lifecycle()
        const pending = this.receipt(requestId)
        if (pending?.token !== receipt.token) return false
        const continuing = state.current?.switchRequest === requestId &&
          this.sameTarget(pending.progress,this.target())
        if (!continuing && !this.sameTarget(receipt.origin,this.target())) return false
        authorize?.()
        if (action === 'project.bind') this.bind(params)
        else if (action === 'supervisor.stop') this.stop(receipt)
        else {
          const conflict = this.currentConflict(state)
          if (conflict) throw Error(conflict)
          this.launch(params,action,receipt,profileId,resumeRun)
        }
        this.finish(pending)
        return true
      })
      if (!applied) return this.result(params,'stale','origin-target-changed')
      const deadline = Date.now() + (action === 'supervisor.stop' ? 400 : 1600)
      // The operation is committed. This wait observes only the original target.
      while (action !== 'project.bind' && Date.now() < deadline) {
        const current = this.lifecycle().current
        if (!this.sameTarget(this.receipt(requestId)?.result,this.target()) || !current) break
        if (action === 'supervisor.stop' ? current.status !== 'stopping' :
            !['starting','running'].includes(current.status) || !!current.nativeSessionId) break
        await delay(25)
      }
      const supersededAfterCommit = !this.sameTarget(this.receipt(requestId)?.result,this.target())
      if (supersededAfterCommit && !isLaunch)
        return this.result(params,'stale','result-target-changed')
      const response = this.response(action,params,'applied')
      return isLaunch ? {...response,stale:false,...(supersededAfterCommit ? {supersededAfterCommit} : {})} : response
    } finally {
      this.inFlight.delete(receipt.token)
      this.store.transaction(()=>{
        const record = this.receipt(requestId)
        if (record?.token === receipt.token && record.state === 'pending' && this.lifecycle().current?.switchRequest !== requestId)
          this.store.db.prepare('DELETE FROM operations WHERE id=?').run(SUPERVISOR_CONTROL_OPERATION_PREFIX + requestId)
      })
    }
  }

  private response(action: string, params: any, outcome: 'stale'|'busy'|'replay'|'applied', reason?: string) {
    return {...(action === 'project.bind' ? this.binding() : {}),...this.result(params,outcome,reason)}
  }
}
