import type { RunContext } from '../../src/contracts.ts'

// dsh-agent-team/src/journal.ts stores whole v2 snapshots on the lead's log.
export function teamEvent(sessionId: string, notification: any): Parameters<RunContext['emit']>[0] | undefined {
  if (notification?.sessionId !== sessionId) return
  const {type, data} = notification.event ?? {}
  if (type === 'team/mode' && typeof data?.enabled === 'boolean') {
    return {type:'activity',sessionId,message:'DSH 共享任务模式'+(data.enabled?'已开启':'已关闭'),
      data:{source:'team/mode',nativeTeamMode:{enabled:data.enabled}}}
  }
  if (type !== 'team/task' || data?.version !== 2 || data.teamId !== sessionId) return
  const task = data.task
  if (typeof task?.id !== 'string' || !task.id) return
  const nativeTeamTask:Record<string,unknown> = {id:task.id}
  if (typeof task.subject === 'string') nativeTeamTask.title = task.subject
  if (typeof task.status === 'string') nativeTeamTask.status = task.status
  if (task.status === 'deleted') nativeTeamTask.deleted = true
  const owner = task.ownerId ?? task.ownerName
  if (typeof owner === 'string') nativeTeamTask.owner = owner
  if (Number.isSafeInteger(task.revision)) nativeTeamTask.revision = task.revision
  if (Array.isArray(task.blockedBy) && task.blockedBy.every((id:unknown)=>typeof id==='string')) {
    nativeTeamTask.dependencies = task.blockedBy
  }
  return {type:'activity',sessionId,message:'DSH 共享任务 '+(nativeTeamTask.title ?? task.id),
    data:{source:'team/task',nativeTeamTask}}
}

