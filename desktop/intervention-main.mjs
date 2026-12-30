import path from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { boundSupervisorTarget, checkedCommand, cleanText, externalSupervisorTarget, nativeThread } from './bridge.mjs'

export function historyView(raw) {
  if (!raw || !Array.isArray(raw.actions)) throw Error('会话记录不可用')
  const text = value => typeof value === 'string' ? cleanText(value) : ''
  return {sessionId:text(raw.sessionId), mode:text(raw.mode), description:text(raw.description),
    transcript:text(raw.transcript), actions:raw.actions.filter(a => typeof a?.id === 'string' && typeof a.label === 'string')
      .map(({id,label}) => ({id,label:text(label)}))}
}

const READ_ONLY_BLOCKED_APPROVALS = new Set(['accept', 'allowed-once', 'acceptForSession', 'approve', '允许'])
const READ_ONLY_ALLOWED_APPROVALS = new Set(['decline', 'rejected', 'cancel', 'cancelled', 'deny', '拒绝', '取消'])
const STANDARD_DSH_DECISIONS = new Set(['allowed-once', 'acceptForSession', 'rejected'])

export function verifyPending(snapshot,{id,requestId,value,cancel}) {
  const run = snapshot.runs.find(r => r.id === id)
  const task = snapshot.tasks.find(t => t.id === run?.taskId)
  const req = run?.pendingRequests?.find(r => String(r.requestId ?? r.id) === String(requestId))
  if (!req || (run.live !== true && !['running','blocked'].includes(task?.status)) || !['running','waiting_input','waiting_user'].includes(run.status)
    || run.live === false || req.answerable === false || req.expired) throw Error('请求已失效或 Worker 已离线')
  if (cancel !== undefined && typeof cancel !== 'boolean') throw Error('取消参数无效')
  if (cancel) {
    if (run.profile?.adapter === 'dsh' && (req.nativeRequestId || req.hasStagedApproval === true)) return
    throw Error('仅可取消 DSH 提问。')
  }
  const isReadOnly = snapshot.project?.permissionMode === 'read-only' || run.profile?.permissionMode === 'read-only'
  const isDshNativeApproval = run.profile?.adapter === 'dsh' && req.nativeRequestId !== undefined && req.kind !== 'user_input'
  if (isDshNativeApproval) {
    const validOptions = Array.isArray(req.options) ? req.options : []
    if (isReadOnly) {
      if (value === 'cancelled' || (value === 'rejected' && req.rejectOption === 'rejected' && validOptions.includes('rejected'))) return
      throw Error('只读执行无法允许此次操作')
    }
    if (value === 'cancelled' || (STANDARD_DSH_DECISIONS.has(value) && validOptions.includes(value))) return
    throw Error('请使用标准审批决定')
  }
  if (!isReadOnly || req.kind === 'user_input') return
  if (READ_ONLY_BLOCKED_APPROVALS.has(value)) throw Error('只读执行无法允许此次操作')
  if (req.kind === 'approval' && !READ_ONLY_ALLOWED_APPROVALS.has(value)) throw Error('只读执行无法允许此次操作')
}

function isLocal(file) {
  return typeof file === 'string' && !/[\x00-\x1f]/.test(file) && (process.platform === 'win32'
    ? /^[a-z]:[\\/]/i.test(file) && !file.slice(2).includes(':') : path.isAbsolute(file) && !file.startsWith('//'))
}

export async function applyHistoryAction(result, sessionId, shell, clipboard) {
  switch (result?.kind) {
    case 'launched': return
    case 'copy':
      if (typeof result.text !== 'string' || !result.text) throw Error('复制内容无效')
      clipboard.writeText(cleanText(result.text))
      return
    case 'url': {
      const link = nativeThread(result.url,sessionId)
      if (!link) throw Error('原生会话地址无效')
      await shell.openExternal(link)
      return
    }
    case 'file':
    case 'folder': {
      if (!isLocal(result.path)) throw Error('会话路径必须位于本机')
      const file = await realpath(result.path)
      if (!isLocal(file)) throw Error('会话路径必须位于本机')
      const info = await stat(file)
      const valid = result.kind === 'folder' ? info.isDirectory() :
        info.isFile() && /\.(txt|md|json|jsonl|html)$/i.test(file)
      if (!valid) throw Error('会话文件或目录无效')
      const error = await shell.openPath(file)
      if (error) throw Error(error)
      return
    }
    default: throw Error('未知会话操作')
  }
}

export async function openSupervisorRoute(client, selector, shell, clipboard) {
  // The header follows the project binding. The panel may select archived sessions.
  let target
  const external = selector != null && Object.hasOwn(selector,'expectedExternalThreadId')
  if (selector === undefined || external || (selector && Object.hasOwn(selector,'expectedBindingRevision'))) {
    const snapshot = await client.call('snapshot',{})
    const conflict = snapshot.project.supervisorConflict || snapshot.project.supervisorMigrationConflict
    if (conflict) throw Error(conflict)
    if (selector && (selector.historyId !== undefined || selector.targetKey !== undefined ||
        selector.expectedBindingRevision !== (snapshot.project.supervisor?.revision ?? 0) ||
        selector.expectedControlRevision !== snapshot.project.supervisorControlRevision))
      throw Error('总控入口目标已变化，请刷新面板')
    if (external) {
      const binding = snapshot.project.supervisor
      // Core keeps recent external activity outside the persisted project binding.
      target = externalSupervisorTarget(binding?.lastExternalSupervisor ?? snapshot.supervisor?.lastExternalSupervisor)
      if (typeof binding === 'string' || binding?.threadId != null || !target ||
          target.sessionId !== selector.expectedExternalThreadId)
        throw Error('最近主控会话已变化，请刷新面板')
    } else target = boundSupervisorTarget(snapshot)
  } else target = await client.call('supervisor.open',checkedCommand('supervisor.open',selector))
  if (target?.kind === 'run' && typeof target.runId === 'string' && target.runId.trim()) {
    return {kind:'run',runId:target.runId}
  }
  if (target?.kind === 'copy' && typeof target.sessionId === 'string' && target.sessionId.trim() &&
      !/[\x00-\x1f]/.test(target.sessionId)) {
    clipboard.writeText(target.sessionId)
    return {kind:'copy'}
  }
  if (target?.kind !== 'url') throw Error('该总控会话未提供原生入口或执行记录')
  await applyHistoryAction(target,target.sessionId,shell,clipboard)
  return {kind:'url'}
}
