export interface Profile {
  id: string
  name: string
  adapter: string
  bin?: string
  home?: string
  provider?: string
  model?: string
  effort?: string
  permissionMode?: 'workspace-write' | 'read-only'
  approvalsReviewer?: 'user' | 'auto_review'
  agentTeams?: boolean
  [key: string]: any
}

export interface AdapterEvent {
  type: 'session' | 'activity' | 'assistant' | 'diagnostic' | 'quota' | 'usage' | 'approval' | 'user_input'
  message: string
  sessionId?: string
  data?: Record<string, any>
}

export type LongOperationMethod = 'task.review' | 'task.accept' | 'assurance.request'

export interface LongOperationStatus {
  requestId: string
  method?: LongOperationMethod
  taskId?: string
  state: 'running' | 'succeeded' | 'rejected' | 'unconfirmed' | 'interrupted' | 'recorded' | 'unknown'
  /** Git was reconciled, but this operation did not accept the task. */
  historicalOnly?: true
  reason?: string
}

export interface Controls {
  /** If delivery is deferred, recheck authorization immediately before sending. */
  send?(text: string, assertAuthorized?: () => void): Promise<void>
  answer?(id: string, value: string, assertAuthorized?: () => void): Promise<void>
}

export interface RunContext {
  /** Harness 实际执行目录；旧配置默认等于独立工作树根。 */
  cwd: string
  /** Run 的 Git 交付根（独立工作树根）。旧适配器可以忽略。 */
  worktree?: string
  prompt: string
  sessionId?: string
  profile: Profile
  signal: AbortSignal
  emit(event: AdapterEvent): void
  /** Only issued by the host to its live, explicitly managed root supervisor. Never serialized. */
  managedBaton?(nativeSessionId:string, callId:string, name:string, args:Record<string,string>): Record<string,unknown>
  bind(controls: Controls): void
}

export interface Probe {
  available: boolean
  version?: string
  message?: string
  capabilities: string[]
  diagnostics?: {level: string; message: string}[]
}

export interface SessionRun {
  id: string
  /** Harness 实际执行目录；旧 Run 默认等于 Git 工作树根。 */
  cwd: string
  /** Run 的 Git 交付根（独立工作树根）。历史入口据此保留可追溯的交付来源。 */
  worktree?: string
  /** 创建原生会话时记录的目录，可定位已归档的日志。 */
  recordedCwd?: string
  status: string
  profile: Profile
  sessionId?: string
  active: boolean
}
export interface SessionAccess {
  mode: string
  description: string
  transcript?: string
  actions: {id:string; label:string}[]
}
export type SessionActionResult = {kind:'url'; url:string} | {kind:'copy'; text:string}
  | {kind:'file'|'folder'; path:string} | {kind:'launched'}
export interface SessionActionOptions {
  /** Recheck immediately before any side effect after asynchronous preparation. */
  assertAuthorized?: () => void
}

export interface Adapter {
  id: string
  title: string
  probe(profile: Profile, assertAuthorized?: () => void): Promise<Probe>
  run(context: RunContext): Promise<{text: string; sessionId?: string}>
  readCompletedNativeTurn?(run:SessionRun & {startedAt:string; updatedAt:string; nativeTurnId?:string},projectRoot:string):
    Promise<{turnId:string; text:string; completedAt?:string}>
  getSessionAccess?(run:SessionRun, projectRoot:string): SessionAccess | Promise<SessionAccess>
  performSessionAction?(run:SessionRun, action:string, projectRoot:string, options?:SessionActionOptions): SessionActionResult | Promise<SessionActionResult>
}
