import { acceptancePlan, forkOrigin, requestAcceptance, requestAcceptanceAsync } from './acceptance-plan.ts'
import { roleReviewState } from './assurance.ts'
import { listModules } from './modules.ts'
import { runtimePolicy } from './runtime-policy.ts'
import { readTaskWorkflow } from './task-management.ts'
import { now, redact, type Store } from './store.ts'
import { git } from './git.ts'
import { gitAsync } from './git-async.ts'
import { captureWorkflowBaseAsync } from './workflow-git.ts'
import type {PreparedWorkflowBase} from './workflow-runner.ts'
import { isSharedReadonly, reviewRun } from './isolation-policy.ts'

/**
 * 项目策略：普通工单进入待验收时自动送一次质量审查。
 *
 * 只登记质量角色，不附带 Git 集成授权。启用时间保存为事件序号，策略打开前
 * 已进入验收的交付不会被补送。每次交付的处理结果持久保存，服务重开或多个
 * 桌面客户端重复触发都复用同一验收请求和角色工单。
 */

export type QualityAutoSource = 'worker' | 'native' | 'recovery'
export type QualityAutoStatus = 'disabled' | 'not-activated' | 'skipped' | 'requested' | 'blocked'

export interface QualityAutoResult {
  taskId: string
  runId: string | null
  status: QualityAutoStatus
  reason?: string
  requestId?: string
  stepId?: string
  childTaskId?: string | null
  revision?: string
}

export interface QualityAutoPorts {
  /** Core 的异步推进；同步调用者仍可使用兼容端口。 */
  advance(taskId: string, prepared?:PreparedWorkflowBase): unknown
}

const decisionPrefix = 'quality.auto.decision.'
const readonlyNoChanges = '独立只读执行经核验没有代码变更，不需要质量审查'

function decisionKey(taskId: string): string {
  return decisionPrefix + taskId
}

function requestIdOf(taskId: string, runId: string): string {
  return 'auto-quality:' + taskId + ':' + runId
}

function skip(taskId: string, runId: string | null, reason: string): QualityAutoResult {
  return {taskId, runId, status: 'skipped', reason}
}

/** 该次真实执行进入待验收的事件序号；旧库没有事件时返回 0。 */
function reviewEntrySeq(store: Store, taskId: string, runId: string): number {
  const row = store.db.prepare(`SELECT MAX(seq) AS seq FROM events
    WHERE type='task.review' AND taskId=? AND runId=?`).get(taskId, runId) as any
  return Number(row?.seq ?? 0)
}

/**
 * 只识别调度创建的内部工单。用户在编辑中给普通开发工单指定 parentId 只是
 * 分组或展示关系，仍应按普通开发工单处理。
 */
function managedInternalReason(store: Store, task: any): string | null {
  if (task.sourceTaskId) return '不处理返工或派生工单'
  if (store.get('workflow.source.' + task.id)) return '不处理工作流内部工单'
  if (task.parentId) {
    const repairs = store.get('assurance.repairs.' + task.parentId)
    if (Array.isArray(repairs) && repairs.some((item: any) => item?.id === task.id)) return '不处理返工工单'
  }
  if (forkOrigin(store, task.id)) return '不处理派生工单'
  return null
}

function remember(store: Store, taskId: string, value: Record<string, any>): void {
  store.set(decisionKey(taskId), {...value, at: now()})
}

type QualityEffect =
  | {kind:'readonly';run:any}
  | {kind:'request';input:any;autoQualityEpoch:number}
  | {kind:'advance';taskId:string}
type Effect = (value:QualityEffect)=>any

function assertQualityOpen(store:Store,signal?:AbortSignal) {
  signal?.throwIfAborted()
  if(!store.db.isOpen) throw Error('调度已经关闭')
}

function syncReadonly(store:Store,run:any):boolean {
  const checked=reviewRun(store.root,run)
  const baseTree=git(run.cwd,['rev-parse','--verify',run.base+'^{tree}'])
  return checked.tree!==baseTree || checked.head!==run.base ||
    !!git(run.cwd,['diff','--cached','--name-only','-z','--ignore-submodules=none',run.base,'--']) ||
    !!git(run.cwd,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'])
}

async function asyncReadonly(store:Store,run:any,signal?:AbortSignal):Promise<boolean>{
  const env={GIT_DIR:undefined,GIT_COMMON_DIR:undefined,GIT_WORK_TREE:undefined,GIT_INDEX_FILE:undefined,
    GIT_OBJECT_DIRECTORY:undefined,GIT_ALTERNATE_OBJECT_DIRECTORIES:undefined,GIT_NAMESPACE:undefined,
    GIT_CONFIG:undefined,GIT_CONFIG_PARAMETERS:undefined,GIT_CONFIG_COUNT:undefined,GIT_NO_REPLACE_OBJECTS:'1'}
  const command=async(args:string[])=>(await gitAsync(run.cwd,['--no-optional-locks',...args],{signal,env})).stdout.trimEnd()
  // Positive evidence of diffs can skip the private capture; zero requires the
  // private tree plus real index and dirty/untracked submodule verification.
  if(await command(['rev-parse','--verify','HEAD'])!==run.base ||
    await command(['diff','--cached','--name-only','-z','--ignore-submodules=none',run.base,'--']) ||
    await command(['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'])) return true
  const checked=(await captureWorkflowBaseAsync(store.root,run,{signal})).snapshot
  const baseTree=await command(['rev-parse','--verify',run.base+'^{tree}'])
  return checked.tree!==baseTree || checked.head!==run.base ||
    !!await command(['diff','--cached','--name-only','-z','--ignore-submodules=none',run.base,'--']) ||
    !!await command(['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none']) ||
    await command(['symbolic-ref','--short','HEAD'])!==run.branch ||
    await command(['rev-parse','--verify','HEAD'])!==checked.head
}

/** Share the decision state machine between legacy sync and Core async callers. */
function* qualityDecision(store: Store, taskId: string, source: QualityAutoSource,
  signal?:AbortSignal): Generator<QualityEffect,QualityAutoResult,any> {
  assertQualityOpen(store,signal)
  const key = String(taskId ?? '').trim()
  if (!key) return skip('', null, '缺少工单 ID')

  let task: any
  try {
    task = store.task(key)
  } catch {
    return skip(key, null, '工单不存在')
  }

  const policy = runtimePolicy(store)
  if (policy.autoQualityReview !== true) {
    return {taskId: task.id, runId: null, status: 'disabled'}
  }
  const since = Number(policy.autoQualityReviewSinceSeq ?? 0)
  if (!Number.isSafeInteger(since) || since < 0 ||
      (since === 0 && (source === 'recovery' || store.get('runtimePolicy',{})?.autoQualityReview !== undefined))) {
    return {taskId: task.id, runId: null, status: 'not-activated', reason: '缺少启用时间'}
  }

  if (String(task.kind ?? 'worker') !== 'worker') return skip(task.id, null, '只处理普通开发工单')
  const managed = managedInternalReason(store, task)
  if (managed) return skip(task.id, null, managed)
  if (task.status !== 'review') return skip(task.id, null, '工单不在待验收状态')

  let run: any
  try {
    run = store.latest(task.id)
  } catch {
    return skip(task.id, null, '工单还没有执行')
  }
  if (String(run.status) !== 'succeeded') return skip(task.id, String(run.id), '最近执行尚未成功')
  const runId = String(run.id)
  const isCurrent=(revision?:number)=>{
    assertQualityOpen(store,signal)
    const current=store.task(task.id),latest=store.latest(task.id)
    return current.status==='review' && latest.id===runId && latest.status==='succeeded' &&
      (revision===undefined || current.revision===revision)
  }
  const policyIsCurrent=()=>{
    const live=runtimePolicy(store)
    return live.autoQualityReview && live.autoQualityReviewSinceSeq===since
  }
  const stale=()=>skip(task.id,runId,'交付或自动送审启用周期已变化，不登记旧版自动送审结果')
  if (isSharedReadonly(run)) {
    const reason = '共享只读执行没有代码变更，不需要质量审查'
    remember(store, task.id, {runId, status: 'skipped', reason, source})
    store.event('quality.auto.skipped', reason + '，本次交付未自动送审', task.id, runId, {reason, source})
    return {taskId: task.id, runId, status: 'skipped', reason}
  }

  const previous = store.get(decisionKey(task.id))
  if (run.profile?.permissionMode === 'read-only' && run.cwd && run.base) {
    let changed: boolean | undefined
    try {
      changed=yield {kind:'readonly',run}
    } catch {
      assertQualityOpen(store,signal) // Abort is never ordinary unverifiable evidence.
      // A failed check cannot establish that this run has no changes.
    }
    if(!isCurrent(task.revision) || !policyIsCurrent()) return stale()
    if (changed === false) {
      if (previous?.runId !== runId || previous.reason !== readonlyNoChanges) {
        store.transaction(() => {
          remember(store, task.id, {runId, status: 'skipped', reason: readonlyNoChanges, source})
          store.event('quality.auto.skipped', readonlyNoChanges + '，本次交付未自动送审',
            task.id, runId, {reason: readonlyNoChanges, source})
        })
      }
      return skip(task.id, runId, readonlyNoChanges)
    }
  }

  const enteredAt = reviewEntrySeq(store, task.id, runId)
  if (!enteredAt) return skip(task.id, runId, '无法确认交付进入验收的时间')
  if (enteredAt <= since) return skip(task.id, runId, '启用前已进入验收')

  if (previous && previous.runId === runId) {
    if (previous.status === 'requested') {
      const steps = readTaskWorkflow(store.task(task.id).workflow)
      const step = steps.find((item: any) => item.id === previous.stepId)
      if (step?.childTaskId) {
        return {taskId: task.id, runId, status: 'requested', requestId: previous.requestId,
          stepId: previous.stepId, childTaskId: step.childTaskId, revision: previous.revision}
      }
    } else if ((previous.status === 'skipped' && previous.reason !== readonlyNoChanges) || previous.status === 'blocked') {
      return {taskId: task.id, runId, status: previous.status, reason: previous.reason,
        requestId: previous.requestId, stepId: previous.stepId}
    }
  }

  const plan = acceptancePlan(store, task.id)
  if (plan) return skip(task.id, runId, '已有显式验收计划')
  const steps = readTaskWorkflow(task.workflow)
  if (steps.some((item: any) => ['review', 'git'].includes(String(item.moduleId ?? '')))) {
    return skip(task.id, runId, '已有显式角色流程')
  }
  if (roleReviewState(store, task.id).history.some((item: any) =>
    item.roleId === 'review' && item.runId === runId)) {
    return skip(task.id, runId, '本次交付已登记质量角色')
  }

  const review = listModules(store).find((item: any) => item.id === 'review')
  if (!review?.enabled) {
    const reason = '质量审查角色未启用'
    remember(store, task.id, {runId, status: 'skipped', reason, source})
    store.event('quality.auto.skipped', reason + '，本次交付未自动送审', task.id, runId, {reason, source})
    return {taskId: task.id, runId, status: 'skipped', reason}
  }
  // Never borrow the producing worker's profile for an unbound quality role.
  const profileId = String(review.profileId || '').trim()
  if (!profileId || !store.profiles().some((profile: any) => profile.id === profileId)) {
    const reason = '质量审查角色的执行配置不可用'
    remember(store, task.id, {runId, status: 'skipped', reason, source})
    store.event('quality.auto.skipped', reason + '，本次交付未自动送审', task.id, runId, {reason, source})
    return {taskId: task.id, runId, status: 'skipped', reason}
  }

  const requestId = requestIdOf(task.id, runId)
  try {
    const receipt = store.get('assurance.request.' + requestId)
    const requested = receipt
      ? acceptancePlan(store, task.id)
      : yield {kind:'request',input:{id:task.id,requestId,mode:'quality',expectedRevision:task.revision},autoQualityEpoch:since}
    if (!requested) throw new Error('质量验收计划未建立')
    const stepId = String(requested.steps?.review ?? '')
    if (!stepId) throw new Error('质量验收计划缺少 review 步骤')

    const latestPlan=()=>isCurrent() && policyIsCurrent() && acceptancePlan(store,task.id)
    const samePlan=()=>{
      const current=latestPlan()
      return current && current.runId===runId && current.revision===requested.revision &&
        current.steps?.review===stepId
    }
    if(!samePlan()) return stale()
    const view=yield {kind:'advance',taskId:task.id}
    if(!samePlan()) return stale()
    const current = store.task(task.id)
    const step = readTaskWorkflow(current.workflow).find((item: any) => item.id === stepId)
    const failed = !step || ['failed', 'disabled', 'cancelled'].includes(String(step.status ?? '').toLowerCase())
    if (!step?.childTaskId || failed) {
      // A CAS miss may leave an unchanged pending step. This is not a final blocker.
      if(signal && step && !step.childTaskId && !failed && !step.lastError)return stale()
      const reason = String(view?.blockedReason || step?.lastError || '质量角色工单未创建')
      remember(store, task.id, {runId, status: 'blocked', reason, requestId, stepId, source})
      store.event('quality.auto.blocked', '已建立质量验收计划，但角色工单未能派发：' + reason,
        task.id, runId, {requestId, stepId, revision: requested.revision, source})
      return {taskId: task.id, runId, status: 'blocked', reason, requestId, stepId, revision: requested.revision}
    }

    remember(store, task.id, {runId, status: 'requested', requestId, stepId,
      childTaskId: step.childTaskId, revision: requested.revision, source})
    store.event('quality.auto.requested',
      '待验收交付已自动送质量审查；只登记质量角色，不授予 Git 合并',
      task.id, runId, {requestId, stepId, childTaskId: step.childTaskId,
        revision: requested.revision, source})
    return {taskId: task.id, runId, status: 'requested', requestId, stepId,
      childTaskId: step.childTaskId, revision: requested.revision}
  } catch (error) {
    if(!isCurrent() || !policyIsCurrent()) return stale()
    const currentPlan=acceptancePlan(store,task.id)
    if(!store.get('assurance.request.'+requestId) && (currentPlan || !isCurrent(task.revision))) return stale()
    const reason = redact((error as Error).message || String(error))
    remember(store, task.id, {runId, status: 'blocked', reason, requestId, source})
    store.event('quality.auto.blocked', '自动送质量审查失败：' + reason, task.id, runId,
      {requestId, source})
    return {taskId: task.id, runId, status: 'blocked', reason, requestId}
  }
}

function applySync(store:Store,ports:QualityAutoPorts,effect:QualityEffect) {
  switch(effect.kind) {
    case 'readonly': return syncReadonly(store,effect.run)
    case 'request': return requestAcceptance(store,effect.input)
    case 'advance': {
      const view=ports.advance(effect.taskId)
      if(typeof (view as PromiseLike<unknown>)?.then==='function')
        throw Error('异步推进必须使用 autoQualityReviewAsync')
      return view
    }
  }
}

export function autoQualityReview(store:Store,taskId:string,source:QualityAutoSource,
  ports:QualityAutoPorts):QualityAutoResult {
  const execution=qualityDecision(store,taskId,source)
  let step=execution.next()
  while(!step.done) {
    let value:unknown
    try {value=applySync(store,ports,step.value as QualityEffect)}
    catch(error){step=execution.throw(error);continue}
    step=execution.next(value)
  }
  return step.value
}

export async function autoQualityReviewAsync(store:Store,taskId:string,source:QualityAutoSource,
  ports:QualityAutoPorts,signal?:AbortSignal):Promise<QualityAutoResult>{
  let prepared:PreparedWorkflowBase|undefined
  const apply:Effect=async effect=>{
    switch(effect.kind) {
      case 'readonly': return asyncReadonly(store,effect.run,signal)
      case 'request': {
        const registered=await requestAcceptanceAsync(store,effect.input,{signal,autoQualityEpoch:effect.autoQualityEpoch})
        prepared=registered.prepared
        return registered.plan
      }
      case 'advance': return ports.advance(effect.taskId,prepared)
    }
  }
  const execution=qualityDecision(store,taskId,source,signal)
  let step=execution.next()
  while(!step.done){
    let value:unknown
    try {value=await apply(step.value as QualityEffect)}
    catch(error){step=execution.throw(error);continue}
    step=execution.next(value)
  }
  return step.value
}
