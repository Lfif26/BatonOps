import {createHash} from 'node:crypto'
import {git,review} from './git.ts'
import {gitAsync} from './git-async.ts'
import {captureWorkflowBaseAsync} from './workflow-git.ts'
import type {PreparedWorkflowBase} from './workflow-runner.ts'
import {listModules} from './modules.ts'
import {readTaskWorkflow} from './task-management.ts'
import {nonempty,now,type Store} from './store.ts'
import {recordRepairOverride,repairReviewGate} from './repair-limits.ts'
import {normalizeScopeNote,normalizeScopeNoteForStorage} from './assurance.ts'
import {decodeStoredText} from './snapshot-summary.ts'
import {isSharedReadonly} from './isolation-policy.ts'
import {runtimePolicy,mergeGate} from './runtime-policy.ts'

export const acceptancePlan=(s:Store,id:string)=>s.get('assurance.plan.'+id)
const tag=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,18)

export function supersedeRole(s:Store,childId:string,parentId:string) {
  const child=s.task(childId)
  if(child.sourceTaskId!==parentId || !['review','git'].includes(child.kind) ||
    !['review','changes_requested','failed','blocked','paused'].includes(child.status))return
  s.markTask(childId,'superseded')
  s.event('assurance.superseded','新版已进入复核，保留此版结论与原生会话',childId)
}

export function forkOrigin(s:Store,id:string) {
  const row=s.db.prepare("SELECT sourceTaskId,git FROM transitions WHERE targetTaskId=? AND mode='fork' ORDER BY rowid DESC LIMIT 1").get(id)
  return row?{taskId:String(row.sourceTaskId),base:String(JSON.parse(String(row.git)).commit)}:null
}
export function requireAcceptedOrigins(s:Store,id:string) {
  const seen=new Set([id])
  let origin=forkOrigin(s,id)
  while(origin) {
    if(seen.has(origin.taskId)) throw Error('派生来源记录构成循环')
    seen.add(origin.taskId)
    if(s.task(origin.taskId).status!=='done') throw Error('请先验收来源工单 '+origin.taskId+'，派生工作树已保留')
    origin=forkOrigin(s,origin.taskId)??s.get('workflow.source.'+origin.taskId)
  }
}

function acceptanceIntent(s:Store,input:any) {
  const task=s.task(nonempty(input.id,'来源工单')), run=s.latest(task.id)
  const key=nonempty(input.requestId,'操作 ID')
  if(key.length>160 || !['quality','integrate'].includes(input.mode)) throw Error('验收操作无效')
  const requestedScope=normalizeScopeNoteForStorage(input.scopeNote)
  // Bind the full trimmed intent before redaction and truncation can make different notes look alike.
  const intentFingerprint=createHash('sha256')
    .update(JSON.stringify([task.id,input.mode,input.scopeNote?.trim()||null])).digest('hex')
  const receipt='assurance.request.'+key
  const replayMatches=(before:any)=>{
    if(!before) return false
    const matchesIntent=before.intentFingerprint===undefined
      ? before.scopeNote===undefined && !requestedScope.display
      : before.intentFingerprint===intentFingerprint
    // Omission and blank share the legacy fingerprint, but only omission can inherit a note.
    const clearsSavedScope=before.scopeNote!==undefined && input.scopeNote!==undefined && requestedScope.display===undefined
    if(before.id!==task.id || before.mode!==input.mode || !matchesIntent || clearsSavedScope)
      throw Error('不同的验收操作不能共用一个请求 ID（工单、模式或 scopeNote 不一致）')
    return true
  }
  const replay=()=>{
    const recorded=s.get(receipt)
    if(!replayMatches(recorded)) return undefined
    const plan=acceptancePlan(s,task.id)
    const binding=s.get('assurance.requestBinding.'+key)
    if(binding && (!plan || plan.runId!==binding.runId || plan.revision!==binding.revision || s.latest(task.id).id!==binding.runId))
      throw Error('原验收请求对应的执行已变化，请重新请求验收')
    return plan
  }
  const validate=()=>{
    const current=s.task(task.id),latest=s.latest(task.id)
    if(current.kind!=='worker' || current.status!=='review' || latest.status!=='succeeded') throw Error('请选择待验收的开发工单')
    if(isSharedReadonly(latest)) throw Error('共享只读执行没有代码变更，请直接在工单验收，不创建质量或 Git 角色')
    if(!Number.isSafeInteger(input.expectedRevision)||current.revision!==input.expectedRevision ||
      JSON.stringify([latest.id,latest.cwd,latest.branch,latest.base,latest.target,latest.attemptId])!==
      JSON.stringify([run.id,run.cwd,run.branch,run.base,run.target,run.attemptId])) throw Error('工单已变化，请刷新后再交给角色')
    const modules=listModules(s), needed=input.mode==='integrate'?['review','git']:['review']
    for(const role of needed) if(!modules.find(m=>m.id===role)?.enabled) throw Error('请在项目架构中启用'+(role==='review'?'质量验收（代码审查）':'Git 集成')+'角色')
    return current
  }
  return {task,run,key,receipt,replay,validate,requestedScope,intentFingerprint}
}

function registerAcceptance(s:Store,input:any,intent:ReturnType<typeof acceptanceIntent>,
  {revision,targetHead,target}:{revision:string,targetHead:string,target:string},guard?:()=>void) {
  guard?.()
  const replay=intent.replay()
  if(replay!==undefined) return replay
  const {run,key,receipt,requestedScope,intentFingerprint}=intent
  const task=intent.validate()
  if(target!==run.target) throw Error('请切回工单的集成分支 '+run.target)
  // 用刚刚算出的同一份 revision 判定，避免界面看到一版、请求又换成另一版。
  const repairDecision=repairReviewGate(s,{taskId:task.id,requestId:key,mode:input.mode,
    runId:run.id,revision,verifyRevision:false,override:input.repairOverride})
  const previous=acceptancePlan(s,task.id)
  const source=run.id+' '+revision
  const ids:Record<string,string>={review:'quality-'+tag(source)}
  const integrate=mergeGate(s,task.id).automatic && (input.mode==='integrate' ||
    !!(previous?.integrate && previous.runId===run.id && previous.revision===revision &&
      previous.target===target && previous.targetHead===targetHead))
  if(integrate) ids.git='integrate-'+tag(source+' '+targetHead)
  const steps=readTaskWorkflow(task.workflow), superseded=Object.values(previous?.steps??{}).filter(id=>!Object.values(ids).includes(String(id)))
  for(const step of steps) if(step.moduleId==='review' && step.snapshot?.revision &&
    (step.snapshot.revision!==revision || step.sourceRunId!==run.id) && !Object.values(ids).includes(step.id)) superseded.push(step.id)
  for(const step of steps.filter(v=>superseded.includes(v.id) && v.childTaskId)) {
    const child=s.task(String(step.childTaskId))
    if(child.status==='running'||child.requested) throw Error('上一版的角色工单仍在执行，请先等待或停止它')
  }
  const next=steps.filter(v=>!superseded.includes(v.id))
  for(const [role,id] of Object.entries(ids)) if(!next.some(v=>v.id===id)) next.push({id,moduleId:role,status:'pending'})
  return s.transaction(()=>{
    guard?.()
    const replay=intent.replay()
    if(replay!==undefined) return replay
    const current=intent.validate()
    const existingPlan=acceptancePlan(s,task.id)
    const existingScopeNote=normalizeScopeNote(existingPlan?.scopeNote)
    const scopeKey='assurance.planScopeStored.'+task.id
    let resolved=requestedScope
    if(input.scopeNote===undefined && existingPlan?.runId===run.id && existingPlan.revision===revision) {
      const saved=s.get(scopeKey)
      resolved=saved?.runId===run.id && saved.revision===revision && saved.display===existingPlan.scopeNote &&
        typeof saved.stored==='string' && decodeStoredText(saved.stored)===existingScopeNote
        ? {display:existingScopeNote,stored:saved.stored}
        // A legacy plan has already fixed the role's display scope. Only its event needs conservative redaction.
        : {display:existingScopeNote,stored:normalizeScopeNoteForStorage(existingPlan.scopeNote).stored}
    }
    const scopeNote=resolved.display
    // The role's prompt is fixed when its child task is created.
    if(readTaskWorkflow(current.workflow).some(step=>step.id===ids.review && step.childTaskId) &&
      existingScopeNote!==scopeNote)
      throw Error('同版本已有审查子单，无法变更 scopeNote。请为新的交付版本重新送审')
    const plan={taskId:task.id,runId:run.id,revision,base:forkOrigin(s,task.id)?.base??run.base,targetHead,target,steps:ids,integrate,scopeNote,requestedAt:now()}
    for(const step of steps)if(step.childTaskId && superseded.includes(step.id) && Object.values(previous?.steps??{}).includes(step.id))
      supersedeRole(s,step.childTaskId,task.id)
    s.set('assurance.plan.'+task.id,plan)
    s.set(scopeKey,resolved.stored!==undefined && decodeStoredText(resolved.stored)===scopeNote
      ? {runId:run.id,revision,display:scopeNote,stored:resolved.stored} : null)
    s.set(receipt,{id:task.id,mode:input.mode,scopeNote,intentFingerprint})
    s.set('assurance.requestBinding.'+key,{runId:run.id,revision})
    s.db.prepare('UPDATE tasks SET workflow=?,updatedAt=? WHERE id=?').run(JSON.stringify(next),now(),task.id)
    s.event('assurance.requested',integrate?'已授权质量通过后由 Git 角色集成这一版交付':'已交给质量验收角色',task.id,run.id,
      {revision,targetHead,roles:Object.keys(ids),integrate,scopeNote:resolved.stored})
    recordRepairOverride(s,repairDecision,input.repairOverride?.note)
    return plan
  })
}

/** Synchronous compatibility port; the production Core uses the async entry below. */
export function requestAcceptance(s:Store,input:any) {
  const intent=acceptanceIntent(s,input)
  const replay=intent.replay()
  if(replay!==undefined) return replay
  intent.validate()
  const {revision}=review(s.root,intent.run)
  const targetHead=git(s.root,['rev-parse','HEAD']),target=git(s.root,['symbolic-ref','--short','HEAD'])
  return registerAcceptance(s,input,intent,{revision,targetHead,target})
}

const repoOverrides=Object.fromEntries(['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_NAMESPACE','GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS','GIT_CONFIG_COUNT'].map(name=>[name,undefined]))

/** Freeze outside SQLite; consume the exact same authorization/replay policy before writing. */
export async function requestAcceptanceAsync(s:Store,input:any,
  {signal,authorize,autoQualityEpoch}:{signal?:AbortSignal,authorize?:()=>void,autoQualityEpoch?:number}={}) {
  // The caller cannot change a pending request's intent while Git is running.
  input=structuredClone(input)
  const guard=()=>{
    signal?.throwIfAborted()
    if(!s.db.isOpen) throw Error('调度已经关闭')
    authorize?.()
    if(autoQualityEpoch!==undefined){
      const policy=runtimePolicy(s)
      if(!policy.autoQualityReview || policy.autoQualityReviewSinceSeq!==autoQualityEpoch)
        throw Error('自动质量审查启用周期已变化，不登记旧交付')
    }
  }
  guard()
  const intent=acceptanceIntent(s,input)
  const replay=intent.replay()
  if(replay!==undefined) return {plan:replay,replayed:true as const}
  intent.validate()
  if(s.db.isTransaction) throw Error('异步验收登记不得从 SQLite 事务中启动')
  const command=async(args:string[])=>(await gitAsync(s.root,args,{signal,
    env:{...repoOverrides,GIT_NO_REPLACE_OBJECTS:'1'},maxBytes:4096})).stdout.trim()
  const readTarget=async()=>{
    const target=await command(['symbolic-ref','--short','HEAD'])
    const targetHead=await command(['rev-parse','--verify','HEAD^{commit}'])
    if(target!==intent.run.target || target!==await command(['symbolic-ref','--short','HEAD']))
      throw Error('请切回工单的集成分支 '+intent.run.target)
    return {target,targetHead}
  }
  const before=await readTarget()
  const capture=await captureWorkflowBaseAsync(s.root,intent.run,{signal})
  const observed=await readTarget()
  if(before.targetHead!==observed.targetHead) throw Error('送审期间目标分支已前移，请重新授权')
  const plan=registerAcceptance(s,input,intent,{revision:capture.snapshot.revision,...observed},guard)
  const prepared:PreparedWorkflowBase|undefined=plan?.runId===intent.run.id &&
    plan.revision===capture.snapshot.revision && plan.steps?.review
    ? {runId:plan.runId,taskRevision:s.task(intent.task.id).revision,stepId:plan.steps.review,capture}
    : undefined
  return {plan,prepared,replayed:false as const}
}
