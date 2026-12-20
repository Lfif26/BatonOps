import path from 'node:path'
import type { Profile } from '../../src/contracts.ts'
import { connect } from './process.ts'

export type NativeTurnRun = {
  id: string
  sessionId?: string
  cwd: string
  profile: Profile
  startedAt: string
  updatedAt: string
  nativeTurnId?: string
}

export type CompletedNativeTurn = {
  turnId: string
  text: string
  completedAt?: string
}

type Value = Record<string, any>
const nativeAdapters = new Set(['codex', 'opencodex'])
const failedTurnWindowMs = 5000

function windowsPaths(...values: string[]) {
  return process.platform === 'win32'
    || values.some(value => /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value))
}

// Compare on the filesystem's terms: Windows accepts either separator, ignores case
// and may expose the same path with or without a long-path prefix.
export function directoryKey(value: unknown) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const windows = windowsPaths(trimmed)
  const api = windows ? path.win32 : path.posix
  const unprefixed = windows
    ? trimmed.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : trimmed
  const normalized = api.normalize(unprefixed)
  if (windows) {
    if (/^[a-zA-Z]:[\\/]$/.test(normalized)) return normalized.toLowerCase()
    return normalized.replace(/[\\/]+$/, '').toLowerCase()
  }
  return normalized === '/' ? normalized : normalized.replace(/\/+$/, '')
}

export function directoryWithin(root: unknown, target: unknown) {
  if (typeof root !== 'string' || typeof target !== 'string') return false
  const rootKey = directoryKey(root)
  const targetKey = directoryKey(target)
  if (!rootKey || !targetKey) return false
  const api = windowsPaths(root, target) ? path.win32 : path.posix
  const relative = api.relative(rootKey, targetKey)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative))
}

function checkedRun(run: NativeTurnRun, projectRoot: string) {
  if (!run || typeof run !== 'object') throw new Error('执行记录无效')
  if (!run.profile || !nativeAdapters.has(run.profile.adapter)) throw new Error('执行配置不匹配')
  if (typeof run.sessionId !== 'string' || !run.sessionId.trim()) throw new Error('缺少原生会话 ID')
  if (typeof run.cwd !== 'string' || !run.cwd.trim()) throw new Error('缺少执行工作目录')
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) throw new Error('项目目录无效')
  if (!directoryWithin(projectRoot, run.cwd)) throw new Error('工作目录不属于当前项目')
  return { sessionId: run.sessionId.trim() }
}

function numeric(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function timestamp(value: unknown) {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function isoTime(milliseconds: number) {
  const date = new Date(milliseconds)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function uuid7Time(value: unknown) {
  if (typeof value !== 'string') return undefined
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(value.trim())
  if (!match) return undefined
  const milliseconds = Number.parseInt(match[1] + match[2], 16)
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined
}

function turnStartedAt(turn: Value) {
  const startedAt = numeric(turn.startedAt)
  if (startedAt !== undefined && startedAt > 0) return startedAt * 1000
  const items = Array.isArray(turn.items) ? turn.items as Value[] : []
  let earliest: number | undefined
  for (const item of items) {
    const value = numeric(item?.startedAtMs)
    if (value !== undefined && value > 0 && (earliest === undefined || value < earliest)) earliest = value
  }
  return earliest ?? uuid7Time(turn.id)
}

function turnCompletedMs(turn: Value) {
  const completedAt = numeric(turn.completedAt)
  if (completedAt !== undefined && completedAt > 0) return completedAt * 1000
  const items = Array.isArray(turn.items) ? turn.items as Value[] : []
  let latest: number | undefined
  for (const item of items) {
    const value = numeric(item?.completedAtMs)
    if (value !== undefined && value > 0 && (latest === undefined || value > latest)) latest = value
  }
  return latest
}

function turnEndedAt(turn: Value) {
  return turnCompletedMs(turn) ?? turnStartedAt(turn)
}

function closeFailedTurn(turns: Value[], latestIndex: number, runEnd: number) {
  for (let index = latestIndex - 1; index >= 0; index--) {
    const turn = turns[index]
    if (turn?.status !== 'failed' && turn?.status !== 'interrupted') continue
    const endedAt = turnEndedAt(turn)
    if (endedAt !== undefined && Math.abs(endedAt - runEnd) <= failedTurnWindowMs) return index
  }
  return undefined
}

function finalMessage(turn: Value) {
  const items = Array.isArray(turn.items) ? turn.items as Value[] : []
  const messages = items.filter(item => item?.type === 'agentMessage'
    && typeof item.text === 'string' && item.text.trim())
  const final = messages.filter(item => item.phase === 'final_answer')
  if (final.length) return final[final.length - 1]
  // Older providers did not emit a phase; their last answer is still terminal.
  const unknown = messages.filter(item => item.phase === undefined || item.phase === null)
  return unknown.length ? unknown[unknown.length - 1] : undefined
}

export function selectCompletedTurn(thread: unknown, run: NativeTurnRun, projectRoot: string): CompletedNativeTurn {
  const { sessionId } = checkedRun(run, projectRoot)
  if (!thread || typeof thread !== 'object') throw new Error('原生会话没有返回')

  const value = thread as Value
  if (value.id !== sessionId) throw new Error('返回的会话 ID 不一致')
  if (typeof value.cwd !== 'string' || !directoryKey(value.cwd)) throw new Error('返回的工作目录不一致')
  if (directoryKey(value.cwd) !== directoryKey(run.cwd)) throw new Error('返回的工作目录不一致')

  const turns = Array.isArray(value.turns) ? value.turns as Value[] : []
  if (!turns.length) throw new Error('没有可读取的回合')
  if (turns.length < 2) throw new Error('没有新的完成回合')
  const candidate = turns[turns.length - 1]
  if (typeof candidate?.id !== 'string' || !candidate.id.trim()) throw new Error('最新回合缺少 ID')
  if (candidate.status !== 'completed') throw new Error('最新回合尚未完成')
  if (candidate.itemsView !== undefined && candidate.itemsView !== 'full') throw new Error('回合内容不完整')

  const items = Array.isArray(candidate.items) ? candidate.items as Value[] : []
  const hasUserMessage = items.some(item => item?.type === 'userMessage')
  const answer = finalMessage(candidate)
  if (!answer) throw new Error('最新回合没有最终回复')

  const runEnd = timestamp(run.updatedAt)
  const anchorId = typeof run.nativeTurnId === 'string' && run.nativeTurnId.trim()
    ? run.nativeTurnId.trim() : undefined
  const latestIndex = turns.length - 1
  let anchorIndex: number | undefined
  if (anchorId) {
    const found = turns.findIndex(turn => turn?.id === anchorId)
    if (found < 0) throw new Error('找不到原执行回合')
    anchorIndex = found
  } else if (runEnd !== undefined) anchorIndex = closeFailedTurn(turns, latestIndex, runEnd)

  const startedAt = turnStartedAt(candidate)
  if (anchorIndex !== undefined) {
    if (anchorIndex >= latestIndex) throw new Error('没有后续回合')
    const after = runEnd ?? turnEndedAt(turns[anchorIndex])
    if (startedAt !== undefined && after !== undefined && startedAt < after) throw new Error('结果早于本次执行')
  } else {
    if (runEnd === undefined) throw new Error('原运行时间无效')
    if (startedAt === undefined) throw new Error('无法确认回合时间')
    if (startedAt < runEnd) throw new Error('结果早于本次执行')
    // Without a recorded or nearby failed turn, a user message is the remaining
    // evidence that this turn is a manual continuation rather than older history.
    if (!hasUserMessage) throw new Error('无法确认后续回合')
  }

  const completedMs = turnCompletedMs(candidate)
  const completedAt = completedMs === undefined ? undefined : isoTime(completedMs)
  return { turnId: candidate.id, text: answer.text, ...(completedAt ? { completedAt } : {}) }
}

// This is intentionally a single read. It never resumes or starts a thread, sends a
// turn, lists other chats, or reads Codex history files. The recorded profile supplies
// the native home, so installed and isolated profiles keep their own thread stores.
export async function readCompletedNativeTurn(run: NativeTurnRun, projectRoot: string): Promise<CompletedNativeTurn> {
  const { sessionId } = checkedRun(run, projectRoot)

  let rpc: Awaited<ReturnType<typeof connect>>
  try {
    rpc = await connect(run.profile, run.cwd, () => {})
  } catch {
    throw new Error('无法连接原生 Codex')
  }

  try {
    try {
      await rpc.initialize()
    } catch {
      throw new Error('无法初始化原生服务')
    }
    let result: Value
    try {
      result = await rpc.request('thread/read', { threadId: sessionId, includeTurns: true })
    } catch {
      throw new Error('读取原生会话失败')
    }
    return selectCompletedTurn(result?.thread, run, projectRoot)
  } finally {
    try {
      await rpc.close()
    } catch {
      // The read result is already settled; a close failure must not replace it.
    }
  }
}
