// Read-only access to the Codex thread already persisted on a run. The thread ID is
// the only source of truth here: no history files, account state, or other chats are
// inspected, and projectRoot is accepted only to match the DSH session API.

type SessionProfile = { adapter?: string; [key: string]: unknown }

export type SessionRun = {
  id?: string
  sessionId?: string
  profile?: SessionProfile
  status?: string
  active?: boolean
  cwd?: string
}

export type SessionAction = { id: 'open'; label: '打开原生聊天' } | { id: 'copy'; label: '复制会话 ID' }

export type SessionAccess = {
  mode: string
  description: string
  actions: SessionAction[]
}

export type SessionActionResult =
  | { kind: 'url'; url: string }
  | { kind: 'copy'; text: string }

// Codex thread IDs are UUIDs or simple alphanumeric/hyphen identifiers. Explicitly
// rejecting every other character also rejects URLs, Windows/POSIX paths and control
// characters before they can reach the native link.
const threadIdPattern = /^[A-Za-z0-9-]+$/

function persistedThreadId(run: SessionRun | undefined): string | undefined {
  const id = run?.sessionId
  return typeof id === 'string' && threadIdPattern.test(id) ? id : undefined
}

function actions(): SessionAction[] {
  return [
    { id: 'open', label: '打开原生聊天' },
    { id: 'copy', label: '复制会话 ID' }
  ]
}

export async function getSessionAccess(run: SessionRun, projectRoot: string): Promise<SessionAccess> {
  // projectRoot is deliberately unused: the access view never scans the project or
  // any Codex storage. Both regular Codex and the optional OpenCodex profile share
  // the same persisted app-server thread ID.
  void projectRoot
  const id = persistedThreadId(run)
  return id === undefined
    ? { mode: 'native', description: '该执行没有可定位的原生会话 ID。', actions: [] }
    : { mode: 'native', description: '使用 Codex 原生聊天', actions: actions() }
}

export async function performSessionAction(run: SessionRun, action: string, projectRoot: string): Promise<SessionActionResult> {
  void projectRoot
  const id = persistedThreadId(run)
  if (id === undefined) throw new Error('该执行没有可定位的原生会话')
  if (action === 'open') return { kind: 'url', url: 'codex://threads/' + id }
  if (action === 'copy') return { kind: 'copy', text: id }
  throw new Error('不支持的会话操作')
}
