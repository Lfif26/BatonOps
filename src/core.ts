import { MANAGED_COPY_PATH, guardedPlan, adoptMilestonePlan, initMilestonePlan, updateMilestoneBatch, type MilestoneChange } from './milestone-ownership.ts'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { gitAsync } from './git-async.ts'
import { repositoryVerificationFeature, deliveryMergeGateFeature, deliveryVerifyDecoupledFeature, milestonesOwnershipFeature } from './transport.mjs'
import { createPublishOrchestrator, isProjectPublicationTask, MergedTreeVerificationRequired, PublicationPolicyRefused, type PublishRequest, type MergedTreeObservation } from './publish-orchestrator.ts'
import type { PublishOperation } from './publish-journal.ts'
import type { DatabaseSync } from 'node:sqlite'
import { RepositoryVerificationRequired } from './repository-verification.ts'
import type { ProjectBusinessArchitectureResult } from './business-architecture-service.ts'
import { MILESTONE_EVIDENCE_PATH } from './milestone-evidence.ts'
import release from '../package.json' with {type:'json'}
import { Store, id, now, nonempty, redact } from './store.ts'
import { redactSupervisorCredential } from './supervisor-credential.ts'
import { checkoutAsync, CheckoutError, review, reviewAsync, git } from './git.ts'
import { loadMilestones, MILESTONE_PLAN_PATH } from './milestones.ts'
import { Registry } from './registry.ts'
import { listModules, saveModule } from './modules.ts'
import { listDocuments, readDocument, normaliseDocumentPath, MAX_DOCUMENT_BYTES } from './documents.ts'
import { documentSettings, documentLinks, documentJobs, documentRequestId, queueDocumentJob, deliverDocumentJob, saveDocumentSettings } from './document-jobs.ts'
import { publicProfile, saveExecutionProfile, portableProfile, standaloneProfile } from './profile-settings.ts'
import { globalPresetState, saveGlobalPreset } from './global-presets.ts'
import { mergeGate, saveMergeGate, runtimePolicy, saveRuntimePolicy, quotaWarning, validateDeliveryMode } from './runtime-policy.ts'
import { listVerificationReceipts } from './verification-runner.ts'
import { evaluateFastModeGate, publicationPathsRequireReview, publicationReviewRequired, resolveEffectiveDeliveryPolicy } from './delivery-policy.ts'
import { WatchdogMonitor } from './watchdog.ts'
import { roleState, saveRole, saveRules, effectiveRole, recommendProfile } from './roles.ts'
import { migrateTaskFields, taskDetails, saveTaskPlan, readTaskWorkflow } from './task-management.ts'
import { isSupervisorMethod } from './supervisor.ts'
import { toolArgs, validCallId } from './managed-baton-tools.mjs'
import { SupervisorControl } from './supervisor-control.ts'
import { SupervisorWake } from './supervisor-wake.ts'
import { TransitionControl, type TransitionStartInput } from './transition-control.ts'
import { handoffPackage, formatHandoff } from './run-transitions.ts'
import { advisorState, createAdvisorConsultation, saveAdvisorAnswer } from './advisor.ts'
import { planProjectWorktreeCleanup, executeProjectWorktreeCleanup } from './worktree-cleanup-service.ts'
import { readWorktreeInventory } from './worktree-inventory.ts'
import { WorkflowRunner } from './workflow-runner.ts'
import { captureWorkflowBase, captureWorkflowBaseAsync, integrateWorkflowChild } from './workflow-git.ts'
import { acceptancePlan,requestAcceptanceAsync,forkOrigin,requireAcceptedOrigins,supersedeRole } from './acceptance-plan.ts'
import { registerRoleReview,roleReviewPrompt,finishRoleReview,roleReviewState,latestRoleReviews,assertRoleReviews,roleReviewForChild,isGitOid,roleReviewRevisionMismatchMessage,
  sanitizeReviewResultForStorage,decodeReviewResult,reviewResultHash,type RoleReviewPromptInput,type ReviewSession } from './assurance.ts'
import { repairLimitState,repairReviewGate,recordRepairOverride,reviewRevisionAsync } from './repair-limits.ts'
import { buildProjectBrief, buildWorkerPrompt, relatedTaskBriefs, milestoneBrief } from './project-brief.ts'
import { executionDirectory, resolveExecutionWorkdir, resolveRecordedExecutionWorkdir } from './execution-workdir.ts'
import { adapterAllowsSharedReadonly, assertSharedReadonlyBaseline, checkSharedReadonly, isSharedReadonly, requestedIsolation,
  reviewRun, reviewSharedReadonly } from './isolation-policy.ts'
import { autoQualityReviewAsync } from './quality-auto.ts'
import { collectTrustedVerificationEvidence, qualityEvidencePrompt, runRecordedQualityPreflight, type QualityPreflightResult } from './quality-preflight.ts'
import { COST_BUDGET_ENFORCEMENT,CostBudgetLedger,costDayKey,type CostBudgetCheck,type CostBudgetReport,type CostMeasurement } from './cost-budget.ts'
import type { AdapterEvent, Controls, LongOperationMethod, LongOperationStatus, Profile } from './contracts.ts'
import { createTelemetryCoalescer } from './telemetry-coalescer.ts'
import { buildSnapshotSummary, snapshotWireViews, deltaFromWireView, snapshotCursor, buildTaskDetail, decodeStoredText, redactUrlUserinfo,
  type EventPageOptions, type SnapshotCursor, type SnapshotSummary, type SnapshotSummaryOptions } from './snapshot-summary.ts'

const reviewSessionAdapters = new Set(['codex','opencodex'])

type Live = {taskId:string, runId:string, supervisorLifecycleId:string|null, managedSupervisor:boolean,
  controller:AbortController, controls:Controls, stopping:boolean,
  answering:Set<string>,
  finalizing?:boolean,
  timedOut?:boolean,
  lastQuota?:AdapterEvent['data'],
  lastFee?:{amount:number,currency:string,source:string},
  activity?:{message:string,at:string}}
// A new RPC requires authorization by default until its read-only behavior is established.
const readOnlyRequests = new Set([
  'ping','snapshot','snapshot.summary','snapshot.delta','snapshot.taskDetail','snapshot.events','architecture.business','telemetry.stats','milestones.state','watchdog.state','advisor.state','worktree.inventory','worktree.cleanup.plan',
  'task.handoffPreview','workflow.view','run.history','events','events.wait',
  'docs.list','docs.read','milestones.brief','profiles.state','presets.state','routing.recommend',
  'supervisor.state','supervisor.open','supervisor.wake.state','cost.budget.state','task.details','publication.inspect'
])
const snapshotEventWindow=500
const snapshotWireLimit=1024*1024-256 // Leave room for request/reply framing.
const featureNames=['snapshot.narrow','architecture.business','shutdown.drain-v2','operations.long-v1',repositoryVerificationFeature,
  deliveryMergeGateFeature,deliveryVerifyDecoupledFeature,milestonesOwnershipFeature]
type LongOperationRecord = LongOperationStatus & {method:LongOperationMethod;taskId:string;fingerprint:string}
type LongOperationFlight = {record:LongOperationRecord;promise:Promise<any>;expires:number}
class UnboundPublishDeliveryRefusal extends Error {}
const longOperationTerminalLimit = 48
const longOperationReplayMs = 5 * 60_000
type BodyPreview=Partial<Record<'promptPreview'|'acceptancePreview'|'resultPreview'|'errorPreview',string|null> &
  Record<'promptLength'|'acceptanceLength'|'resultLength'|'errorLength',number|null>> & {hasFullDetail:boolean}
type CachedBodyPreview={key:string,limit:number,value:BodyPreview}
type ArchitectureRead={key:string,promise:Promise<ProjectBusinessArchitectureResult>,expires:number}
const publishOid='(?:[0-9a-f]{40}|[0-9a-f]{64})'
const publishRevision=new RegExp('^('+publishOid+')/('+publishOid+')$')
const publishGitEnv:NodeJS.ProcessEnv={...Object.fromEntries([
  'GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH','GIT_NAMESPACE','GIT_PREFIX','GIT_CONFIG','GIT_CONFIG_PARAMETERS','GIT_CONFIG_COUNT','GIT_REPLACE_REF_BASE'
].map(name=>[name,undefined])), GIT_NO_REPLACE_OBJECTS:'1'}
type PublicationPaths=Readonly<{base:string; sourceTree:string; expectedTargetHead:string; protectedChanges:boolean; targetSourceProtectedChanges:boolean; mergedTree?:string; equivalentDelivery?:true}>
type PublicationDelta=Readonly<{raw:string; protectedChanges:boolean; onlyProtected:boolean}>
type PublicationDeltaCache=Map<string,PublicationDelta>
type PublishContext={approval?:string; request:PublishRequest; paths:PublicationPaths; deltas?:PublicationDeltaCache; planKey:string; policyKey:string; initialPolicyKey:string; auditKey:string|null; evidenceKey?:string|null; kind:string; sourceTaskId:string|null; authorize?:()=>void}
const finalTasks = new Set(['done','cancelled','changes_requested','superseded'])
export class Core {
  store: Store
  registry: Registry
  live = new Map<string,Live>()
  draining = false
  private drainCloseTimer?:ReturnType<typeof setTimeout>
  private immediateStop = false
  onIdleClose: (()=>void)|undefined
  private scheduled = false
  private accepting = false
  private deliveringDocuments=false
  private drainDeadline:number|null=null
  private retryTimer:ReturnType<typeof setTimeout>|undefined
  private supervisor:SupervisorControl
  private transitions:TransitionControl
  private workflow:WorkflowRunner
  private workflowAbort=new AbortController()
  private workflowPending=new Set<Promise<unknown>>()
  private readonly publisher:ReturnType<typeof createPublishOrchestrator>
  private readonly publishContext=new AsyncLocalStorage<PublishContext>()
  private readonly publishPending=new Set<Promise<unknown>>()
  private readonly publishTargets=new Map<string,Promise<{targetBranch:string;expectedTargetHead:string}>>()
  private publicationRecovery?:Promise<PublishOperation[]>
  private lastPublicationEvent=0
  private qualityPending=new Map<string,Promise<void>>()
  private assurancePending=new Map<string,Promise<unknown>>()
  private readonly longOperations=new Map<string,LongOperationFlight>()
  private supervisorWake:SupervisorWake
  private localWatchdog:WatchdogMonitor
  private costBudget:CostBudgetLedger
  private pendingCost=new Map<string,{projectId:string,runId:string,taskId:string,profileId:string,sessionId:string|null,startedAt:string}>()
  private costCorrupt:{at:string,error:string,backup:string}|null=null
  private costCoverage:{from:string,legacyRuns:number,note:string}|null=null
  private recoveredTransitions=false
  private startupWorkflowRecovery?:{tasks:{id:string;revision:number}[];next:number;flight?:Promise<void>}
  private preflightCache=new Map<string,{key:string,at:number,value:QualityPreflightResult}>()
  private readonly cleanupLease?:DatabaseSync
  private inventoryRead?:ReturnType<typeof readWorktreeInventory>
  private readonly snapshotEpoch=randomUUID()
  private snapshotBodies={tasks:new Map<string,CachedBodyPreview>(),runs:new Map<string,CachedBodyPreview>()}
  private snapshotMilestones?:{key:string,expires:number,value:ReturnType<typeof loadMilestones>}
  private architectureRead?:ArchitectureRead
  private buildSha?:Promise<string|null>
  private readonly telemetry:ReturnType<typeof createTelemetryCoalescer>
  private telemetryTimer?:ReturnType<typeof setInterval>
  constructor(root:string, registry=new Registry(), projectLease?:DatabaseSync) {
    this.cleanupLease=projectLease
    this.store = new Store(root)
    this.telemetry=createTelemetryCoalescer({
      persist:ev=>{this.store.event(ev.type,ev.message??'',ev.taskId,ev.runId,ev.data)},
      isRunActive:(_projectId,runId)=>this.live.has(runId),
      maxSilentMs:1000
    })
    migrateTaskFields(this.store)
    this.registry = registry
    this.costBudget=this.loadCostBudget()
    this.adoptCostRuns()
    this.loadCostCoverage()
    const store=this.store
    this.supervisor=new SupervisorControl({
      store,snapshot:()=>({...this.snapshot(),currentAcceptances:store.currentAcceptances()}),create:spec=>this.create(spec,true),
      dispatch:(id,profile)=>this.dispatch(id,profile,undefined,undefined,true),
      cancel:(id,runId)=>this.cancel(id,false,runId),
      resume:(id,text,run)=>this.resume(id,text,run),
      canResume:run=>{
        if(!run.cwd || isSharedReadonly(run) || !this.registry.has(run.profile.adapter) || !this.enabled()[run.profile.adapter]) return false
        try { return !!resolveRecordedExecutionWorkdir(run.cwd,run.workdir) } catch { return false }
      },
      liveRun:(taskId,runId)=>[...this.live.values()].some(w=>w.taskId===taskId && (!runId||w.runId===runId))
    })
    this.supervisor.migrate()
    store.recover((taskId,runId)=>this.supervisor.taskChanged(taskId,runId,true))
    this.transitions=new TransitionControl(store,{
      snapshot:()=>this.snapshot(),handoffPackage,formatHandoff,start:input=>this.startTransition(input),
      supervisorGuard:(taskId,runId)=>this.supervisor.guard(taskId,runId),
      stop:({taskId,runId})=>{
        if(this.live.get(runId)?.taskId!==taskId) throw Error('此原生执行不受当前调度控制')
        this.cancel(taskId,true,runId)
      },
      createFork:({task,sourceTask})=>this.create({...task,parentId:sourceTask.id},true),
      cancelTask:id=>{this.cancel(id,true)},
      findStarted:input=>{
        const runId=store.get('transition.run.'+input.transitionId)
        return runId?{runId,taskId:input.taskId}:null
      }
    })
    this.workflow=new WorkflowRunner(store,{
      modules:()=>listModules(store),validateProfile:id=>store.profiles().some(p=>p.id===id&&this.enabled()[p.adapter]),
      inheritRun:run=>captureWorkflowBase(store.root,store.run(run.id)),
      inheritRunAsync:(run,signal)=>captureWorkflowBaseAsync(store.root,store.run(run.id),{signal}),
      createInternal:spec=>store.transaction(()=>{
        const plan=acceptancePlan(store,spec.sourceTaskId), managed=plan?.steps[spec.kind]===spec.stepId
        if(managed && (spec.snapshot.revision!==plan.revision || plan.runId!==spec.sourceRunId)) throw Error('父工单改动已更新，请重新请求角色验收')
        const parent=store.task(spec.sourceTaskId)
        let promptInput:RoleReviewPromptInput|undefined, reviewSession:ReviewSession|undefined
        if(managed) {
          promptInput={...plan,roleId:spec.kind,sourceCommit:spec.snapshot.commit,
            acceptance:parent.acceptance,checks:this.acceptanceEvidence(plan,spec.kind)}
          if(spec.kind==='review') {
            const priorFinished=roleReviewState(store,spec.sourceTaskId).history.filter(r=>r.roleId==='review' && r.decision)
            promptInput.round=priorFinished.length+1
            const prior=priorFinished.find(r=>r.decision==='changes' || r.decision==='blocked')
            if(prior) {
              promptInput.previousFindings=prior.lastError===roleReviewRevisionMismatchMessage?[prior.lastError]:prior.evidence
              const priorStep=readTaskWorkflow(parent.workflow).find(step=>step.childTaskId===prior.childTaskId)
              const priorRun=store.db.prepare('SELECT base FROM runs WHERE id=? AND taskId=?')
                .get(prior.childRunId,prior.childTaskId)
              promptInput.previousSourceCommit=[priorStep?.snapshot?.commit,
                store.get('workflow.base.'+prior.childTaskId)?.start,priorRun?.base].find(isGitOid)
            }
            const adapter=this.profile(spec.profileId).adapter
            if(reviewSessionAdapters.has(adapter) && isGitOid(spec.snapshot.commit)) {
              try {
                const previous=priorFinished.find(r=>r.profileId===spec.profileId && r.sessionId?.trim() &&
                  r.childRunId && !this.reviewSessionInUse(r.sessionId))
                if(previous?.sessionId && previous.childRunId) {
                  const child=store.task(previous.childTaskId), run=store.run(previous.childRunId)
                  if(child.kind==='review' && child.sourceTaskId===spec.sourceTaskId &&
                    run.taskId===child.id && run.status==='succeeded' && run.sessionId===previous.sessionId &&
                    run.profile?.id===spec.profileId && run.profile.adapter===adapter &&
                    run.profile.permissionMode==='read-only' && run.nativeTurnId?.trim()) {
                    reviewSession={sessionId:previous.sessionId,profileId:spec.profileId,sourceTaskId:spec.sourceTaskId,
                      adapter,prompt:roleReviewPrompt({...promptInput,resumedSession:true}),
                      sourceRunId:spec.sourceRunId,revision:spec.snapshot.revision,snapshotCommit:spec.snapshot.commit,
                      previousReviewId:previous.id,previousTurnId:run.nativeTurnId}
                  }
                }
              } catch(error) {
                store.event('quality.review.session_unavailable','无法核对上轮原生会话，将启动新审查会话',
                  spec.sourceTaskId,spec.sourceRunId,{reason:redact((error as Error)?.message||String(error))})
              }
            }
          }
        }
        const instructions=promptInput?roleReviewPrompt(promptInput):''
        const task=this.create({...spec,prompt:[spec.prompt,instructions].filter(Boolean).join('\n\n')},true)
        store.set('workflow.source.'+task.id,{taskId:spec.sourceTaskId,runId:spec.sourceRunId,revision:spec.snapshot.revision})
        if(managed) registerRoleReview(store,{...plan,childTaskId:task.id,roleId:spec.kind,profileId:spec.profileId})
        if(reviewSession) store.set('workflow.reviewSession.'+task.id,reviewSession)
        return task
      }),
      dispatch:(id,options)=>{
        if(options.inherited) store.set('workflow.base.'+id,options.inherited)
        return this.dispatch(id,options.profileId)
      }
    })
    this.supervisorWake=new SupervisorWake({
      store,supervisorOwnership:()=>this.supervisor.wakeOwnership(),
      supervisorGuard:(taskId,runId)=>this.supervisor.guard(taskId,runId,'wake'),
      resume:(taskId,text,fromRunId)=>{
        const task=store.task(taskId)
        if(task.kind!=='supervisor'||task.status!=='review') throw new Error('总控已不在空闲待验收状态')
        return this.resume(taskId,text,fromRunId)
      }
    })
    this.publisher=createPublishOrchestrator({store,projectLease,projectId:path.resolve(store.root),
      readBinding:op=>this.readPublicationBinding(op),
      checkFreshAdmission:op=>this.checkFreshAdmission(op),
      checkCandidate:observation=>this.checkPublicationCandidate(observation),
      onTaskAccepted:(taskId,runId)=>this.supervisor.taskChanged(taskId,runId)})
    this.localWatchdog=new WatchdogMonitor({store,
      isEnabled:()=>listModules(store).find(module=>module.id==='watchdog')?.enabled===true,
      liveRunIds:()=>this.live.keys(),
      liveActivity:runId=>this.live.get(runId)?.activity})
    this.localWatchdog.sync()
  }
  enabled():Record<string,boolean> { return {...this.registry.defaults(),...this.store.get('enabled',{})} }
  defaultProfileId():string {
    const profiles=this.store.profiles()
    return this.store.get('defaultProfileId') ?? profiles.find(p=>p.id==='codex')?.id ?? profiles[0]?.id
  }
  private loadCostBudget() {
    const known=this.store.get('costBudget.corrupt',null)
    if(known && typeof known==='object' && typeof known.backup==='string') {
      this.costCorrupt={at:String(known.at||''),error:String(known.error||''),backup:known.backup}
      return new CostBudgetLedger(this.store.root)
    }
    let stored:any
    try { stored=this.store.get('costBudgetLedger',null) }
    catch(error) {
      const row=this.store.db.prepare("SELECT value FROM config WHERE key='costBudgetLedger'").get() as any
      this.quarantineCostLedger(error,row?String(row.value):null)
      return new CostBudgetLedger(this.store.root)
    }
    if(!stored) return new CostBudgetLedger(this.store.root)
    try { return CostBudgetLedger.fromJSON(stored) }
    catch(error) {
      this.quarantineCostLedger(error,stored)
      return new CostBudgetLedger(this.store.root)
    }
  }
  private quarantineCostLedger(error:unknown,value:unknown) {
    const at=now(),backup='costBudget.corrupt.'+Date.now(),message=redact((error as Error).message||String(error))
    this.store.set(backup,value)
    this.store.set('costBudget.corrupt',{at,error:message,backup})
    this.costCorrupt={at,error:message,backup}
    this.store.event('cost.ledger.corrupt','费用台账格式无效，原件已保存，新增派发暂停',null,null,{backup,error:message})
  }
  private saveCostBudget(ledger=this.costBudget) {
    if(this.costCorrupt) throw new Error('费用台账损坏，原件已保存；请先核对并重新保存费用预算')
    this.store.set('costBudgetLedger',ledger.toJSON())
  }
  /** 记录台账开始计量的时间；此前的执行只有未知说明，不能按零支出解释。 */
  private loadCostCoverage() {
    const stored=this.store.get('costBudget.coverage',null)
    if(stored && typeof stored==='object' && typeof stored.from==='string') {
      this.costCoverage={from:stored.from,legacyRuns:Number(stored.legacyRuns)||0,note:String(stored.note||'')}
      return
    }
    const row=this.store.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as any
    const total=Number(row?.n)||0
    this.costCoverage={from:now(),legacyRuns:Math.max(0,total-Object.keys(this.costBudget.state.runs).length),
      note:'费用台账从该时间开始计量；此前的执行没有金额证据，支出按未知处理'}
    this.store.set('costBudget.coverage',this.costCoverage)
  }
  private commitCost<T>(mutate:(ledger:CostBudgetLedger)=>T):T {
    const next=CostBudgetLedger.fromJSON(this.costBudget.toJSON())
    const result=mutate(next)
    this.saveCostBudget(next)
    this.costBudget=next
    return result
  }
  /** 服务启动前仍在执行的运行没有费用证据，按未知金额并入台账，不用零补齐。 */
  private adoptCostRuns() {
    if(this.costCorrupt) return
    const pending=this.store.db.prepare("SELECT id,taskId,profile,sessionId,startedAt,updatedAt FROM runs WHERE status IN ('starting','running','waiting_user','stopping')").all() as any[]
    let changed=false
    for(const row of pending) {
      if(this.costBudget.state.runs[String(row.id)]) continue
      const profile=JSON.parse(String(row.profile||'{}'))
      this.costBudget.adoptExistingRun({projectId:this.costBudget.state.projectId,runId:String(row.id),taskId:String(row.taskId),
        profileId:String(profile.id||'unknown'),sessionId:row.sessionId??null,startedAt:row.startedAt,
        endedAt:row.updatedAt??row.startedAt,reason:'调度重启前已在执行，没有可核对的费用报告'})
      changed=true
    }
    if(changed) this.saveCostBudget()
  }
  private costMeasurement(profile:Profile):CostMeasurement {
    if(profile.adapter!=='dsh') return {kind:'unmeasurable',
      reason:'执行配置「'+(profile.name||profile.adapter)+'」只提供用量或额度，没有可信的逐次金额与币种'}
    const settings=this.costBudget.settings()
    if(settings.currency) return {kind:'reliable-cumulative',source:'dsh-cost-meter',currency:settings.currency}
    const observed=this.store.get('usage',{})[profile.id]
    const currency=observed?.source==='dsh-cost-meter'&&typeof observed.currency==='string'?observed.currency:''
    return currency?{kind:'reliable-cumulative',source:'dsh-cost-meter',currency}
      :{kind:'unknown',reason:'等待 DSH 费用桥报告本次工单的币种'}
  }
  private costBlockMessage(check:CostBudgetCheck) {
    return check.blockers.map(item=>item.message).slice(0,3).join('；') || '费用预算不足'
  }
  private noteCostBlocked(taskId:string,check:CostBudgetCheck) {
    const signature=check.blockers.map(item=>item.code+':'+(item.runId??'')).join('|')
    if(this.store.get('cost.blocked.'+taskId)===signature) return
    this.store.set('cost.blocked.'+taskId,signature)
    this.store.event('cost.blocked','费用预算阻止后续派发：'+this.costBlockMessage(check),taskId,null,{blockers:check.blockers})
  }
  private clearCostBlocked(taskId:string) {
    if(this.store.get('cost.blocked.'+taskId)==null) return
    this.store.set('cost.blocked.'+taskId,null)
    this.store.event('cost.released','费用预算已允许后续派发',taskId)
  }
  private legacyCostRuns(taskId:string) {
    const rows=this.store.db.prepare('SELECT id,startedAt,updatedAt FROM runs WHERE taskId=?').all(taskId) as any[]
    return rows.filter(row=>!this.costBudget.state.runs[String(row.id)])
  }
  /** 台账损坏时按未知处理并暂停派发；历史未计量执行也不能当作零支出。 */
  private costPreflight(taskId:string,profile:Profile):CostBudgetCheck {
    if(this.costCorrupt) return {allowed:false,enabled:true,
      blockers:[{code:'unresolved_cost_issue',message:'费用台账损坏，原件已保存；核对并重新保存费用预算前暂停派发'}],
      warnings:[],taskSpent:0,dailySpent:0,taskLimit:null,dailyLimit:null,taskRemaining:null,dailyRemaining:null,
      enforcement:COST_BUDGET_ENFORCEMENT}
    const check=this.costBudget.checkDispatch({taskId,profileId:profile.id,measurement:this.costMeasurement(profile)})
    const settings=this.costBudget.settings()
    if(settings.taskLimit===null&&settings.dailyLimit===null) return check
    const legacy=this.legacyCostRuns(taskId)
    if(!legacy.length) return check
    const blockers=[...check.blockers]
    if(settings.taskLimit!==null) blockers.push({code:'unknown_task_usage',
      message:'这张工单有 '+legacy.length+' 次台账建立前的执行，金额未知，不能只按新记录判断单工单限额'})
    if(settings.dailyLimit!==null&&settings.timezone) {
      const day=costDayKey(now(),settings.timezone)
      const today=legacy.filter(run=>costDayKey(run.startedAt,settings.timezone)<=day&&
        day<=costDayKey(run.updatedAt||now(),settings.timezone))
      if(today.length) blockers.push({code:'unknown_daily_usage',
        message:'本自然日有 '+today.length+' 次台账建立前的执行，金额未知，不能按零支出使用自然日限额'})
    }
    return {...check,allowed:false,blockers}
  }
  private costTaskView(taskId:string,legacyRuns=0) {
    const task=this.costBudget.report({taskId}).task
    const runs=Object.values(this.costBudget.state.runs).filter(run=>run.taskId===taskId)
    const pending=[...this.pendingCost.values()].filter(run=>run.taskId===taskId)
    const sources=new Set<string>(),reasons=new Set<string>()
    let measuredRuns=0,unreportedRuns=0,unmeasuredRuns=pending.length
    for(const run of runs) {
      if(run.measurement.kind==='reliable-cumulative') {
        sources.add(run.measurement.source)
        if(run.hasReliableReport) measuredRuns++
        else unreportedRuns++
      } else {
        unmeasuredRuns++
        if(run.measurement.reason) reasons.add(run.measurement.reason)
      }
    }
    if(pending.length) reasons.add('本轮费用尚未报告')
    if(legacyRuns) reasons.add(legacyRuns+' 次台账建立前的执行金额未知')
    if(this.costCorrupt) reasons.add('费用台账损坏，支出未知')
    const unknown=task?.spent===0&&legacyRuns>0
    return {spent:unknown?null:(task?.spent??null),currency:task?.currency??'',spendByCurrency:unknown?{}:(task?.spendByCurrency??{}),
      limit:task?.limit??null,remaining:task?.remaining??null,reached:task?.reached??false,
      sources:[...sources],reasons:[...reasons],coverageFrom:this.costCoverage?.from??null,measuredRuns,unreportedRuns,unmeasuredRuns}
  }
  /** 带工单时只返回这张工单的覆盖、来源和问题，界面上不做跨工单合计。 */
  private costBudgetReport(taskId?:string):CostBudgetReport {
    const key=typeof taskId==='string'?taskId.trim():''
    const report=this.costBudget.report(key?{taskId:key}:{})
    if(!key) return {...report,
      issues:this.costIssues(report.issues),
      coverageFrom:this.costCoverage?.from??null,legacyRuns:this.costCoverage?.legacyRuns??0,corrupt:!!this.costCorrupt}
    const runs=Object.values(this.costBudget.state.runs).filter(run=>run.taskId===key)
    let task=report.task
    const issues=this.costIssues(report.issues.filter(issue=>issue.taskId===key),key)
    if(task?.spent===0&&this.legacyCostRuns(key).length) task={...task,spent:null,remaining:null,reached:false,spendByCurrency:{}}
    return {...report,task,
      accounts:report.accounts.filter(account=>account.taskIds.includes(key)),
      issues,
      coverage:{runs:runs.length,measuredRuns:runs.filter(run=>run.hasReliableReport).length,
        unreportedRuns:runs.filter(run=>run.measurement.kind==='reliable-cumulative'&&!run.hasReliableReport).length,
        unmeasuredRuns:runs.filter(run=>run.measurement.kind!=='reliable-cumulative').length,
        activeUnmeasuredRuns:runs.filter(run=>run.measurement.kind!=='reliable-cumulative'&&!run.endedAt).length},
      coverageFrom:this.costCoverage?.from??null,legacyRuns:this.costCoverage?.legacyRuns??0,corrupt:!!this.costCorrupt}
  }
  private costIssues(issues:CostBudgetReport['issues'],taskId?:string) {
    const list=[...issues]
    if(this.costCoverage&&this.costCoverage.legacyRuns>0)
      list.unshift({id:'coverage-start',code:'unreported_usage',severity:'warning',
        message:'费用台账从 '+this.costCoverage.from+' 开始计量；此前 '+this.costCoverage.legacyRuns+
          ' 次执行没有金额证据，历史支出未知，未按 0 计入',at:this.costCoverage.from,
        taskId:null,runId:null,source:null,currency:null,observedAmount:null})
    if(taskId) {
      const legacy=this.legacyCostRuns(taskId)
      if(legacy.length) list.push({id:'legacy-task:'+taskId,code:'unreported_usage',severity:'warning',
        message:'这张工单有 '+legacy.length+' 次台账建立前的执行，金额未知',at:now(),
        taskId,runId:null,source:null,currency:null,observedAmount:null})
    }
    if(this.costCorrupt) list.unshift({id:'cost-ledger-corrupt',code:'unmeasured_configuration',severity:'blocker',
      message:'费用台账损坏，原数据已保存到 '+this.costCorrupt.backup+'；新增派发暂停，请核对后重新保存费用预算',
      at:this.costCorrupt.at,taskId:null,runId:null,source:null,currency:null,observedAmount:null})
    return list
  }
  private recordCostUsage(w:Live,ev:AdapterEvent) {
    const data=ev.data??{}
    if(typeof data.amount!=='number'||typeof data.currency!=='string'||typeof data.source!=='string') return
    const pending=this.pendingCost.get(w.runId)
    const run=this.costBudget.state.runs[w.runId]
    if(!run&&!pending) return
    if(run&&run.measurement.kind!=='reliable-cumulative') return
    const sessionId=ev.sessionId??this.store.run(w.runId).sessionId??null
    try {
      const result=this.commitCost(ledger=>{
        if(pending) ledger.beginRun({projectId:pending.projectId,runId:pending.runId,taskId:pending.taskId,
          profileId:pending.profileId,sessionId:pending.sessionId,startedAt:pending.startedAt,
          measurement:{kind:'reliable-cumulative',source:data.source,currency:data.currency}})
        return ledger.recordUsage({projectId:ledger.state.projectId,runId:w.runId,source:data.source,
          amount:data.amount,currency:data.currency,sessionId,reportedAt:now()})
      })
      if(pending&&this.pendingCost.get(w.runId)===pending) this.pendingCost.delete(w.runId)
      if(!result.accepted) {
        this.telemetry.flush({runId:w.runId})
        this.store.event('cost.rejected','费用报告未计入：'+String(result.reason??'原因未知'),
          w.taskId,w.runId,{amount:data.amount,currency:data.currency,source:data.source})
      }
    } catch(error) {
      this.telemetry.flush({runId:w.runId})
      this.store.event('cost.error','费用报告记账失败：'+redact((error as Error).message),w.taskId,w.runId)
    }
  }
  snapshot() {
    return this.snapshotView()
  }
  private snapshotTask(t:any,legacyRuns:number,handoff:ReturnType<TransitionControl['forTask']>,policy=runtimePolicy(this.store)) {
    return {...t,...taskDetails(this.store,t,policy),...(handoff?{handoff}:{}),
      ...(t.status==='external'?{followRunId:this.store.get('nativeFollow.'+t.id)?.sourceRunId}:{}),
      cost:this.costTaskView(t.id,legacyRuns)}
  }
  private snapshotRun(r:any) {
    return {...r,live:this.live.has(r.id),activity:this.live.get(r.id)?.activity}
  }
  private snapshotLastAcceptance() {
    const row=this.store.db.prepare(`SELECT e.at, e.type, COALESCE(t.sourceTaskId,t.id) AS taskId,t.kind,
        json_extract(e.data,'$.decision') AS decision, json_extract(e.data,'$.roleId') AS roleId,
        json_extract(e.data,'$.historicalOnly') AS historicalOnly
        FROM events e JOIN tasks t ON t.id=e.taskId
        WHERE e.type IN ('task.accepted','assurance.requested','role.review.finished','role.review.blocked','assurance.repair','integration.blocked')
        ORDER BY e.seq DESC LIMIT 1`).get()
    if(!row)return null
    const {historicalOnly,...change}=row
    if(typeof change.decision==='string') change.decision=decodeStoredText(change.decision)
    if(typeof change.roleId==='string') change.roleId=decodeStoredText(change.roleId)
    return change.type==='task.accepted'&&(historicalOnly===1||historicalOnly==='true')
      ?{...change,historicalOnly:true}:change
  }
  private snapshotSupervisorMeta() {
    const binding=this.store.get('supervisor')
    const base=binding&&typeof binding==='object'&&!Array.isArray(binding)
      ? binding
      : (typeof binding==='string'&&binding ? {threadId:binding} : {})
    return {
      ...base,
      lastExternalSupervisor:this.supervisor.lastExternalSupervisor(),
      concurrentNotice:this.supervisor.concurrentNotice(),
    }
  }
  private snapshotView(events?:ReturnType<Store['recent']>) {
    const s=this.store
    const handoffs=this.transitions.taskViews()
    const runs=s.runs()
    const legacyByTask=new Map<string,number>()
    for(const run of runs) if(!this.costBudget.state.runs[run.id])
      legacyByTask.set(run.taskId,(legacyByTask.get(run.taskId)||0)+1)
    const policy=runtimePolicy(s)
    const tasks=s.tasks().map(t=>this.snapshotTask(t,legacyByTask.get(t.id)||0,handoffs[t.id],policy))
    const supervisorConflict=this.supervisor.currentConflict()
    return {project:{name:path.basename(s.root),path:s.root,serviceVersion:release.version,supervisor:s.get('supervisor'),
      supervisorConflict,supervisorMigrationConflict:supervisorConflict,
      supervisorControlRevision:this.supervisor.controlRevision(),draining:this.draining,
      defaultProfileId:this.defaultProfileId(),permissionMode:s.get('permissionMode','workspace-write'),concurrency:s.get('concurrency',2),pendingDrain:this.pendingDrain(),
      supervisorWake:this.supervisorWake.status(),
      drainDeadline:this.drainDeadline,drainTimedOut:this.draining&&this.drainDeadline!==null&&Date.now()>=this.drainDeadline,policy},
      supervisor:this.snapshotSupervisorMeta(),
      tasks,milestones:this.snapshotMilestoneView(tasks),
      lastAcceptance:this.snapshotLastAcceptance(),
      runs:runs.map(r=>this.snapshotRun(r)),events:events??s.recent(),profiles:s.profiles(),plugins:this.registry.list(this.enabled()),
      modules:listModules(s).map(m=>{
        if(m.kind==='core' || !m.enabled) return m
        const live=[...this.live.values()].some(w=>s.task(w.taskId).kind===m.id)
        return {...m,state:live?'running':'idle',status:live?'运行中':'空闲'}
      }),quota:s.get('quota',{}),usage:s.get('usage',{}),bridge:s.get('bridge',null)}
  }
  private snapshotPreviewLimit(previewLimit?:number) {
    return Number.isSafeInteger(previewLimit)?Math.max(1,Math.min(240,previewLimit!)):240
  }
  private snapshotBodyViews(tasks:any[],runs:any[],previewLimit?:number) {
    const limit=this.snapshotPreviewLimit(previewLimit)
    const make=(row:any)=> {
      // Redact before clipping, using the legacy projector. Cache no raw body.
      const {id:_id,latestRunId:_latestRunId,...preview}=buildSnapshotSummary({tasks:[{id:'preview',...row}],runs:[]},{previewLimit:limit}).tasks[0]
      return preview as BodyPreview
    }
    const s=this.store
    const collect=(rows:any[],previous:Map<string,CachedBodyPreview>,keyOf:(row:any)=>string,query:string)=>{
      const next=new Map<string,CachedBodyPreview>()
      const statement=s.db.prepare(query)
      for(const row of rows) {
        const key=keyOf(row)
        const prior=previous.get(row.id)
        next.set(row.id,prior?.key===key&&prior.limit>=limit?prior:{key,limit,value:make(statement.get(row.id))})
      }
      return next
    }
    this.snapshotBodies={
      tasks:collect(tasks,this.snapshotBodies.tasks,row=>String(row.revision),'SELECT prompt,acceptance FROM tasks WHERE id=?'),
      runs:collect(runs,this.snapshotBodies.runs,row=>JSON.stringify([row.status,row.updatedAt,row.resultSize,row.errorSize]),
        'SELECT result,error FROM runs WHERE id=?')
    }
  }
  private snapshotClipBody(cached:CachedBodyPreview|undefined,limit:number) {
    if(!cached||cached.limit<=limit) return cached?.value
    const value={...cached.value}
    for(const field of ['promptPreview','acceptancePreview','resultPreview','errorPreview'] as const) {
      const text=value[field]
      if(typeof text!=='string'||text.length<=limit) continue
      const last=text.charCodeAt(limit-1)
      value[field]=text.slice(0,last>=0xd800&&last<=0xdbff?limit-1:limit)
    }
    return value
  }
  private planPath(relative:string) {
    const root=this.store.root
    const plans=[MILESTONE_PLAN_PATH,MANAGED_COPY_PATH]
    const match=(name:string)=>plans.find(plan=>plan.toLowerCase()===name.toLowerCase())
    const direct=match(relative)
    if(direct) return direct
    // Windows 短文件名等别名也不能绕过计划守卫。
    let real:string
    try {real=realpathSync.native(path.join(root,relative))}
    catch {throw Error('文档不存在、已变化或路径越出项目目录')}
    if(match(path.relative(realpathSync.native(root),real).split(path.sep).join('/')))
      throw Error('不能通过别名预览计划')
  }
  private projectDocument(input:string) {
    const relative=normaliseDocumentPath(input)
    const plan=this.planPath(relative)
    const {root}=this.store
    if(!plan) return readDocument(root,relative)
    const {ownership}=this.store.milestoneState()
    const scope=ownership?.adoption
    const partial=scope?.mode==='managed_sections'||(scope?.mode==='readonly_display'&&scope.ids!==undefined)
    const checked=!partial&&ownership?.path===plan?guardedPlan(root,ownership,true):undefined
    // 只返回同一次身份和摘要核验过的字节。历史和差异可能含未获准的原文。
    if(!checked?.plan||checked.document===undefined) throw Error('未获准预览完整计划，请查看里程碑归属与授权范围')
    const bytes=Buffer.from(checked.document)
    const updatedAt=checked.plan.updatedAt
    const tracked=git(root,['ls-files','--',plan])===plan
    return {path:plan,text:bytes.subarray(0,MAX_DOCUMENT_BYTES).toString('utf8'),updatedAt,modifiedAt:updatedAt,
      diff:'',diffKind:'none',diffTruncated:false,history:[],commit:null,tracked,size:bytes.length,
      truncated:bytes.length>MAX_DOCUMENT_BYTES,maxBytes:MAX_DOCUMENT_BYTES}
  }
  private writeMilestones(method:string,p:any,authorize?:()=>void) {
    const s=this.store
    return s.transaction(()=>{
      authorize?.()
      if(s.get('permissionMode','workspace-write')!=='workspace-write'||s.get('readOnly')||p.readOnly||
        (p.permissionMode!==undefined&&p.permissionMode!=='workspace-write')) throw Error('只读模式禁止维护计划')
      const {ownership,pending}=s.milestoneState()
      if(method==='milestones.pending'||method==='milestones.discard') {
        const revision=ownership?.revision??0
        // 旧队列仍接受原回执，新建或追加意图时由 Store 分配独立 UUID。
        const queueId=pending?(pending.queueId??createHash('sha256').update(JSON.stringify(pending)).digest('hex')):null
        if(method==='milestones.pending') return {revision,queueId,pending:pending?.changes.length??0}
        if(!ownership||!pending||p.expectedRevision!==revision||p.queueId!==queueId)
          throw Error('待写队列或计划版本已变化，请重新查询 milestones pending')
        // 只撤销数据库意图，不刷新旧身份或摘要，不访问工作树。
        s.saveMilestones({...ownership,revision:revision+1})
        return {revision:revision+1,discarded:pending.changes.length,pending:0}
      }
      // 仅登记展示或引用授权时不改工作树，无需冻结待验收版本。
      const registration=method==='milestones.adopt'&&(p.mode==='readonly_display'||p.mode==='reference_only')
      const frozen=this.draining||this.publishPending.size>0||s.get('frozen')||(!registration&&(
        s.db.prepare("SELECT 1 FROM tasks WHERE status='review' AND kind='worker' LIMIT 1").get()||
        s.db.prepare("SELECT 1 FROM publish_operations WHERE stage IN ('prepared','git_committed','sql_recorded','needs_manual_verification') LIMIT 1").get()))
      if(p.expectedRevision!==undefined&&p.expectedRevision!==(ownership?.revision??0)) throw Error('计划版本已变化')
      if(method==='milestones.init'||method==='milestones.adopt') {
        if(pending||frozen) throw Error('冻结或有待补写事项，暂不能变更归属')
        if(method==='milestones.init'&&ownership) throw Error('已有计划归属')
        const record=method==='milestones.init'?initMilestonePlan(s.root,p.version,p.stages)
          :adoptMilestonePlan(s.root,{mode:p.mode,ids:p.ids})
        record.revision=(ownership?.revision??0)+1
        s.saveMilestones(record)
        return {revision:record.revision,ownership:{status:record.adoption?.mode??'managed'}}
      }
      if(!ownership||pending&&pending.revision!==ownership.revision) throw Error('计划归属或版本不匹配')
      const changes=pending?.changes.slice()??[]
      if(method==='milestones.update') {
        const {id,title,status,evidence,remaining,current}=p
        const change:MilestoneChange={id,title,status,evidence,remaining,current,taskIds:p.taskIds===undefined?p.tasks:p.taskIds}
        if(JSON.stringify(changes.at(-1))!==JSON.stringify(change)) changes.push(change)
      }
      if(!changes.length) return {revision:ownership.revision,deferred:false,pending:0}
      const record=updateMilestoneBatch(s.root,ownership,changes,ownership.revision,!!frozen)
      if(!frozen||changes.length!==pending?.changes.length) s.saveMilestones(record,frozen?changes:[])
      return frozen?{revision:record.revision,deferred:true,pending:changes.length,message:'计划已暂存，冻结解除后请执行 ao milestones flush'}
        :{revision:record.revision,deferred:false,pending:0}
    })
  }
  private snapshotMilestoneView(tasks:any[]) {
    const root=this.store.root
    const stamp=(file:string)=>{
      try {
        const part=lstatSync(path.join(root,file),{bigint:true,throwIfNoEntry:false})
        return part&&[part.dev,part.ino,part.nlink,part.size,part.birthtimeNs,part.mtimeNs,part.ctimeNs].join('/')
      } catch {return null}
    }
    const {ownership}=this.store.milestoneState()
    const evidence=stamp(MILESTONE_EVIDENCE_PATH)
    let targetBranch=this.store.get('targetBranch')
    if(!targetBranch&&evidence&&ownership) {
      try {targetBranch=git(root,['symbolic-ref','--short','HEAD'])}
      catch {targetBranch=undefined}
    }
    const plan=ownership?.path===MANAGED_COPY_PATH?MANAGED_COPY_PATH:MILESTONE_PLAN_PATH
    // 常规仓库同时跟踪 loose / packed ref。链接工作树交由核验层解析 commondir，
    // 每次按目标提交查缓存，避免沿用上个目标的核验结果。
    const refs=evidence&&typeof targetBranch==='string'&&/^[\w.-]+(?:\/[\w.-]+)*$/.test(targetBranch)&&
      !targetBranch.includes('..')&&stamp('.git/refs')&&!stamp('.git/commondir')
      ? [stamp('.git/refs/heads/'+targetBranch),stamp('.git/packed-refs')] : null
    const key=JSON.stringify([root,ownership,targetBranch,refs,stamp('docs'),stamp(plan),evidence,
      tasks.map(t=>[t.id,t.title,t.status,t.revision])])
    const now=Date.now()
    if((!evidence||refs)&&this.snapshotMilestones?.key===key && now<this.snapshotMilestones.expires)
      return this.publicMilestones(this.snapshotMilestones.value,ownership?.revision)
    const value=loadMilestones(root,tasks,{ownership,enforceOwnership:true,targetBranch})
    this.snapshotMilestones={key,value,expires:Date.now()+5000}
    return this.publicMilestones(value,ownership?.revision)
  }
  private publicMilestones(value:ReturnType<typeof loadMilestones>,revision?:number) {
    const ownership=value.ownership!
    return ['managed','managed_sections','readonly_display','copy_to_managed'].includes(ownership.status)
      ? {...value,revision} : {ownership}
  }
  private snapshotProjection(options:SnapshotSummaryOptions,cursor?:SnapshotCursor|null) {
    const s=this.store,{highWaterSeq,earliestAvailableSeq}=s.eventBounds()
    const limit=Number.isSafeInteger(options.recentEventLimit)
      ?Math.min(200,Math.max(0,options.recentEventLimit!)):50
    const tail=s.eventTail(highWaterSeq,limit)
    const bounded=cursor?.epoch===this.snapshotEpoch&&Number.isSafeInteger(cursor.seq)
      &&cursor.seq>=0&&cursor.seq>=earliestAvailableSeq-1&&highWaterSeq-cursor.seq>=snapshotEventWindow
    const tailBoundary=tail.length?tail[0].seq-1:highWaterSeq
    const needsHistory=!bounded&&cursor?.epoch===this.snapshotEpoch&&Number.isSafeInteger(cursor.seq)&&cursor.seq>=0
      &&cursor.seq>=earliestAvailableSeq-1&&cursor.seq<tailBoundary
    const history=needsHistory?s.eventsInRange(cursor.seq,tailBoundary,snapshotEventWindow):[]
    const events=[...history,...tail]

    const taskRows=s.db.prepare(`SELECT id,title,status,kind,parentId,priority,revision,profileId,updatedAt,sourceTaskId,
      requested,dependencies,workflow FROM tasks ORDER BY priority DESC,rowid DESC`).all()
    const runRows=s.db.prepare(`SELECT r.id,r.taskId,r.attemptId,r.status,r.profile,r.startedAt,r.updatedAt,
      r.sessionId,r.cwd,r.workdir,r.branch,r.base,r.target,r.isolation,r.isolationSource,r.isolationReason,r.isolationBase,
      r.commitHash,r.resumedFrom,r.nativeTurnId,r.candidateSessionId,r.inheritedSessionId,r.formalSessionId,
      length(r.result) AS resultSize,length(r.error) AS errorSize,
      (SELECT json_extract(e.data,'$.model') FROM events e WHERE e.type='session' AND e.runId=r.id
        AND json_type(e.data,'$.model')='text' ORDER BY e.seq DESC LIMIT 1) AS reportedModel
      FROM runs r WHERE r.rowid IN (SELECT MAX(rowid) FROM runs GROUP BY taskId)
        OR r.status IN ('starting','running','waiting_user','waiting_input','stopping','queued','waiting')
        OR r.id IN (SELECT value FROM json_each(?)) ORDER BY r.rowid DESC`).all(JSON.stringify([...this.live.keys()]))
    this.snapshotBodyViews(taskRows,runRows,options.previewLimit)
    const runCounts=s.db.prepare('SELECT taskId,count(*) AS count FROM runs GROUP BY taskId').all()
    const legacyByTask=new Map(runCounts.map(row=>[String(row.taskId),Number(row.count)]))
    for(const run of Object.values(this.costBudget.state.runs)) {
      const remaining=legacyByTask.get(run.taskId)
      if(remaining) legacyByTask.set(run.taskId,remaining-1)
    }
    const getHandoff=new Set(s.db.prepare('SELECT DISTINCT sourceTaskId FROM transitions').all().map(row=>row.sourceTaskId))
    const tasks=taskRows.map(t=>{
      const parentId=typeof t.parentId==='string'&&t.parentId.trim()?t.parentId.trim():null
      const priority=Number.isFinite(Number(t.priority))?Math.trunc(Number(t.priority)):0
      const handoff=getHandoff.has(t.id)?this.transitions.forTask(String(t.id)):null
      return {...t,id:String(t.id),dependencies:JSON.parse(String(t.dependencies)),parentId,priority,
        workflow:readTaskWorkflow(t.workflow),...(handoff?{handoff}:{}),
        ...(t.status==='external'?{followRunId:s.get('nativeFollow.'+t.id)?.sourceRunId}:{}),
        cost:this.costTaskView(String(t.id),legacyByTask.get(String(t.id))??0)}
    })
    const ids=JSON.stringify(runRows.map(row=>row.id))
    const team=new Map<string,any[]>()
    for(const row of s.db.prepare('SELECT runId,data FROM teamTasks WHERE runId IN (SELECT value FROM json_each(?)) ORDER BY rowid').all(ids)) {
      const item=JSON.parse(String(row.data))
      if(item.deleted) continue
      const key=String(row.runId),group=team.get(key)??[]
      group.push(item);team.set(key,group)
    }
    const runs=runRows.map(({resultSize:_result,errorSize:_error, ...r})=>this.snapshotRun({
      ...r,id:String(r.id),profile:JSON.parse(String(r.profile)),nativeTeamTasks:team.get(String(r.id))??[],
      reportedModel:typeof r.reportedModel==='string'?decodeStoredText(r.reportedModel):r.reportedModel
    }))
    // This is the authoritative inbox, independent of the tail/delta window.
    const pendingRequests=s.db.prepare(`SELECT q.runId,r.taskId,q.data FROM requests q JOIN runs r ON r.id=q.runId
      WHERE r.status IN ('running','waiting_user','waiting_input') ORDER BY r.rowid DESC,q.rowid`).all()
      .map(record=>({...JSON.parse(String(record.data)),runId:String(record.runId),taskId:String(record.taskId)}))
    const policy=runtimePolicy(s)
    const supervisorConflict=this.supervisor.currentConflict()
    const liveTaskIds=new Set([...this.live.values()].map(w=>w.taskId))
    const liveKinds=new Set(tasks.filter(task=>liveTaskIds.has(task.id)).map(task=>task.kind))
    const input={
      project:{name:path.basename(s.root),path:s.root,serviceVersion:release.version,supervisor:s.get('supervisor'),
        supervisorConflict,supervisorMigrationConflict:supervisorConflict,
        supervisorControlRevision:this.supervisor.controlRevision(),draining:this.draining,
        defaultProfileId:this.defaultProfileId(),permissionMode:s.get('permissionMode','workspace-write'),concurrency:s.get('concurrency',2),
        pendingDrain:this.pendingDrain(),supervisorWake:this.supervisorWake.status(),
        drainDeadline:this.drainDeadline,drainTimedOut:this.draining&&this.drainDeadline!==null&&Date.now()>=this.drainDeadline,policy},
      supervisor:this.snapshotSupervisorMeta(),
      tasks,runs,pendingRequests,counts:{tasks:tasks.length,runs:runCounts.reduce((n,r)=>n+Number(r.count),0),pendingRequests:pendingRequests.length},
      milestones:this.snapshotMilestoneView(tasks),
      lastAcceptance:this.snapshotLastAcceptance(),
      events,profiles:s.profiles(),plugins:this.registry.list(this.enabled()),modules:listModules(s).map(m=>{
        if(m.kind==='core'||!m.enabled) return m
        const live=liveKinds.has(m.id)
        return {...m,state:live?'running':'idle',status:live?'运行中':'空闲'}
      }),quota:s.get('quota',{}),usage:s.get('usage',{}),bridge:s.get('bridge',null),
      epoch:this.snapshotEpoch,highWaterSeq,earliestAvailableSeq
    }
    return {input,tail,bounded:bounded||history.length>=snapshotEventWindow}
  }
  private snapshotWithPreviews(summary:SnapshotSummary,previewLimit?:number):SnapshotSummary {
    const limit=this.snapshotPreviewLimit(previewLimit)
    return {...summary,
      tasks:summary.tasks.map(task=>({...task,...this.snapshotClipBody(this.snapshotBodies.tasks.get(task.id),limit)})),
      runs:summary.runs.map(run=>({...run,...this.snapshotClipBody(this.snapshotBodies.runs.get(run.id),limit)}))}
  }
  private *snapshotWire(input:Parameters<typeof buildSnapshotSummary>[0],options:SnapshotSummaryOptions) {
    const base=this.snapshotWithPreviews(buildSnapshotSummary(input,options),options.previewLimit)
    for(const summary of snapshotWireViews(base)) {
      if(Buffer.byteLength(JSON.stringify(summary))>snapshotWireLimit) continue
      const cursor=snapshotCursor(summary)!
      const reply={...summary,earliestAvailableSeq:input.earliestAvailableSeq,cursor}
      if(Buffer.byteLength(JSON.stringify(reply))<=snapshotWireLimit) yield {summary,cursor,reply}
    }
  }
  private snapshotSummary(options:SnapshotSummaryOptions) {
    return this.store.readTransaction(()=>{
      const {input}=this.snapshotProjection(options)
      for(const {reply} of this.snapshotWire(input,options)) return reply
      throw Error('摘要工单或待处理请求过多，无法生成安全大小的快照')
    })
  }
  private snapshotDelta(options:SnapshotSummaryOptions & {cursor?:SnapshotCursor|null}) {
    return this.store.readTransaction(()=>{
      const {input,tail,bounded}=this.snapshotProjection(options,options.cursor)
      const {earliestAvailableSeq,highWaterSeq,epoch}=input
      const fits=(value:unknown)=>Buffer.byteLength(JSON.stringify(value))<=snapshotWireLimit
      let reason=bounded?'event_window_bounded':undefined
      let pending: (Extract<ReturnType<typeof deltaFromWireView>,{mode:'delta'}> &
        {nextCursor:SnapshotCursor,earliestAvailableSeq:number}) | undefined
      for(const {summary,cursor:nextCursor} of this.snapshotWire({...input,events:tail},options)) {
        const full=(reason:string)=>({mode:'full_rebuild',reason,epoch,highWaterSeq,summary,nextCursor,earliestAvailableSeq})
        if(!reason) {
          const delta=deltaFromWireView(summary,input.events,earliestAvailableSeq,
            this.snapshotPreviewLimit(options.previewLimit),options.cursor)
          if(delta.mode==='full_rebuild') reason=delta.reason
          else {
            const reply={...delta,earliestAvailableSeq,nextCursor}
            if(delta.unchanged && fits(reply)) return reply
            if(!pending && fits(reply)) pending=reply
            // A larger rebuild envelope may have required a smaller view. Check
            // for its unchanged cursor before sending a spurious expansion.
            if(!fits(full('event_window_bounded'))) continue
            if(pending) return pending
            return full('event_window_bounded')
          }
        }
        const rebuild=full(reason)
        if(fits(rebuild)) return rebuild
      }
      if(pending) return pending
      throw Error('摘要工单或待处理请求过多，无法生成安全大小的快照')
    })
  }
  private snapshotEventOptions({beforeSeq,afterSeq,limit,taskId,runId}:EventPageOptions):EventPageOptions {
    for(const seq of [beforeSeq,afterSeq]) {
      if(seq!==undefined&&(!Number.isSafeInteger(seq)||seq<0)) throw Error('事件游标必须是非负整数')
    }
    return {beforeSeq,afterSeq,limit,
      taskId:taskId===undefined?undefined:nonempty(taskId,'工单 ID'),
      runId:runId===undefined?undefined:nonempty(runId,'运行 ID')}
  }
  private snapshotTaskDetail({id,beforeSeq,afterSeq,limit}:EventPageOptions & {id:string}) {
    const s=this.store,taskId=nonempty(id,'工单 ID')
    const page=this.snapshotEventOptions({beforeSeq,afterSeq,limit,taskId})
    return s.readTransaction(()=>{
      if(!s.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(taskId)) return null
      const runs=s.runs(taskId)
      const task=this.snapshotTask(s.task(taskId),runs.filter(r=>!this.costBudget.state.runs[r.id]).length,
        this.transitions.forTask(taskId))
      const roleRows=s.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='role_reviews'").get()
        ?s.db.prepare(`SELECT roleId,runId,childTaskId,childRunId,status,decision,revision,head,targetHead,evidence,updatedAt
          FROM role_reviews WHERE rowid IN (
            SELECT rowid FROM (SELECT rowid FROM role_reviews WHERE taskId=? ORDER BY rowid DESC LIMIT 50)
            UNION SELECT MAX(rowid) FROM role_reviews WHERE taskId=? AND roleId IN ('review','git') GROUP BY roleId
          ) ORDER BY rowid DESC`).all(taskId,taskId):[]
      // Keep the history window bounded without dropping the other role's latest attempt.
      const projected=roleRows.map(({evidence,...row})=>{
        let items:unknown
        try {items=JSON.parse(String(evidence))} catch {}
        return {...row,roleId:String(row.roleId),evidence:Array.isArray(items)?items.filter(item=>typeof item==='string'):[]}
      })
      const roleReviewsState={latest:latestRoleReviews(projected),history:projected.slice(0,50)}
      const plan=acceptancePlan(s,taskId)
      const acceptance=plan?.runId===runs[0]?.id&&typeof plan?.revision==='string'
        ?{runId:plan.runId,revision:plan.revision,targetHead:plan.targetHead??null}:null
      // Read the origin independently of the requested event page. The pending row,
      // owning Run and latest matching lifecycle event must agree on their identities.
      const pendingByRun=new Map<string,any[]>()
      const pendingRuns=runs.some(run=>run.pendingRequests.length>0)
      for(const row of pendingRuns?s.db.prepare(`SELECT q.runId,q.id AS requestId,q.data AS requestData,
        (SELECT CASE WHEN CAST(json_extract(e.data,'$.resolvedRequestId') AS TEXT)=q.id THEN NULL ELSE e.type END
         FROM events e WHERE e.runId=q.runId AND (e.taskId=r.taskId OR e.taskId IS NULL)
         AND (e.type IN ('approval','user_input','request.expired','user.answered','request.cancelled','request.resolved')
           OR json_extract(e.data,'$.resolvedRequestId') IS NOT NULL)
         AND ((json_type(e.data,'$.resolvedRequestId') IN ('text','integer','real')
               AND CAST(json_extract(e.data,'$.resolvedRequestId') AS TEXT)=q.id)
           OR (e.type IN ('approval','user_input','request.expired','user.answered','request.cancelled','request.resolved')
               AND COALESCE(NULLIF(json_type(e.data,'$.requestId'),'null'),json_type(e.data,'$.id')) IN ('text','integer','real')
               AND CAST(COALESCE(json_extract(e.data,'$.requestId'),json_extract(e.data,'$.id')) AS TEXT)=q.id))
         ORDER BY e.seq DESC LIMIT 1) AS originType
        FROM requests q JOIN runs r ON r.id=q.runId WHERE r.taskId=? AND r.status IN ('running','waiting_user')
        ORDER BY q.rowid`).all(taskId):[]) {
        const req=JSON.parse(String(row.requestData))
        const runId=String(row.runId),group=pendingByRun.get(runId)??[]
        if(req===null||typeof req!=='object'||Array.isArray(req)) group.push(req)
        else {
          const id=req.requestId??req.id
          const matches=(typeof id==='string'||typeof id==='number')&&String(id)===row.requestId
          const kind=matches&&(row.originType==='approval'||row.originType==='user_input')?row.originType:'unknown'
          group.push({...req,kind})
        }
        pendingByRun.set(runId,group)
      }
      const detail=buildTaskDetail({...task,roleReviews:roleReviewsState,acceptancePlan:acceptance},
        runs.map(r=>this.snapshotRun({...r,pendingRequests:pendingByRun.get(r.id)??[]})),
        maxBytes=>s.eventPage(page,maxBytes))
      const {roleReviews,acceptancePlan:currentPlan,...cleanTask}=detail.task
      return {...detail,task:cleanTask,roleReviews,acceptancePlan:currentPlan}
    })
  }
  private async snapshotHead(root:string) {
    try {
      const result=await gitAsync(root,['--no-optional-locks','--no-lazy-fetch','rev-parse','--verify','HEAD^{commit}'],
        {timeoutMs:2500,maxBytes:4096})
      const head=result.stdout.trim()
      return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(head)?head:null
    } catch {return null}
  }
  private async readBuildSha() {
    const provided=process.env.AO_BUILD_SHA
    if(typeof provided==='string'&&/^[0-9a-f]{7,64}$/i.test(provided)) return provided
    const appRoot=fileURLToPath(new URL('../',import.meta.url))
    try {await lstat(path.join(appRoot,'.git'))} catch {return null}
    // The software checkout is not necessarily the user's project checkout.
    return this.snapshotHead(appRoot)
  }
  private async snapshotBusinessArchitecture(force:boolean) {
    const s=this.store,root=s.root
    const stamp=async(file:string,directory=false)=>{
      try {
        const part=await lstat(path.join(root,file))
        if(directory?!part.isDirectory():(!part.isFile()||part.nlink>1)) {
          throw Error('架构配置必须是项目内的普通文件')
        }
        return [part.mtimeMs,part.ctimeMs,part.size,part.ino]
      } catch(error) {
        if((error as NodeJS.ErrnoException).code==='ENOENT') return null
        throw error
      }
    }
    const docs=await stamp('docs',true)
    const [head,config,evidence]=await Promise.all([this.snapshotHead(root),
      docs?stamp('docs/business-architecture.json'):null,docs?stamp(MILESTONE_EVIDENCE_PATH):null])
    const {tasks,acceptedSeq}=s.readTransaction(()=>({
      tasks:s.db.prepare('SELECT id,title,status,revision FROM tasks ORDER BY id').all(),
      acceptedSeq:s.db.prepare("SELECT seq FROM events WHERE type='task.accepted' ORDER BY seq DESC LIMIT 1").get()?.seq??0
    }))
    const key=JSON.stringify([head,config,evidence,acceptedSeq,tasks])
    const cached=this.architectureRead
    if(cached?.key===key&&(cached.expires===Infinity||!force&&Date.now()<cached.expires)) return cached.promise
    const accepted=s.db.prepare("SELECT taskId,runId,data,(SELECT id FROM runs WHERE taskId=e.taskId ORDER BY rowid DESC LIMIT 1) AS currentRunId FROM events e WHERE type='task.accepted' ORDER BY seq").all()
    // The existing service synchronously inspects files and Git paths before/after
    // async Git calls. Isolate that work from IPC and never open the live DB here.
    const env:NodeJS.ProcessEnv={...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}
    for(const key of ['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_NAMESPACE','GIT_CONFIG','GIT_CONFIG_COUNT','GIT_CONFIG_PARAMETERS','NODE_TEST_CONTEXT'])
      delete env[key]
    const promise=new Promise<ProjectBusinessArchitectureResult>((resolve,reject)=>{
      const worker=new Worker(`
        const {parentPort,workerData}=require('node:worker_threads')
        import(workerData.module).then(({loadProjectBusinessArchitecture})=>loadProjectBusinessArchitecture({
          root:workerData.root,tasks:()=>workerData.tasks,
          db:{prepare:()=>({all:()=>workerData.accepted})}
        })).then(graph=>parentPort.postMessage({graph}),
          ()=>parentPort.postMessage({error:true}))
      `,{eval:true,env,workerData:{root,tasks,accepted,module:new URL('./business-architecture-service.ts',import.meta.url).href}})
      worker.once('message',result=>result.error?reject(Error('无法读取当前项目业务架构')):resolve(result.graph))
      worker.once('error',()=>reject(Error('无法启动业务架构只读解析')))
      worker.once('exit',()=>reject(Error('业务架构读取提前结束')))
    })
    const read:ArchitectureRead={key,promise,expires:Infinity}
    this.architectureRead=read
    void promise.then(()=>{read.expires=Date.now()+5000},()=>{if(this.architectureRead===read) this.architectureRead=undefined})
    return promise
  }
  async request(method:string, p:any={}, nativeContext?: unknown) {
    const s=this.store
    if(method==='publication.resolve') {
      if(nativeContext!==undefined)throw Error('请从人工终端核验发布')
      if(this.draining)throw Error('调度正在收尾')
      return this.trackPublication(async()=>{
        const op=await this.publisher.resolveManual(p)
        this.notifyPublication(op)
        this.schedule()
        return op
      })
    }
    if(method==='supervisor.credential') {
      if(nativeContext!==undefined) throw Error('请从人工终端签发总控凭据')
      return this.supervisor.issueCredential(p.expectedBindingRevision)
    }
    const authorize=nativeContext!==undefined && !readOnlyRequests.has(method)
      ? this.supervisor.authorize(nativeContext) : undefined
    if(isSupervisorMethod(method)) return this.supervisor.request(method,p,authorize)
    if(method==='operation.status') {
      authorize?.()
      return this.longOperationStatus(this.explicitPublishRequestId(p.requestId))
    }
    if(p?.operationContract===1&&(method==='task.review'||method==='task.accept'||method==='assurance.request'))
      return this.withLongOperation(method,p,authorize,(body,beginAcceptance)=>method==='task.accept'
        ?this.accept(body,authorize,beginAcceptance):this.requestAuthorized(method,body,authorize))
    return this.requestAuthorized(method,p,authorize)
  }
  private async requestAuthorized(method:string,p:any,authorize?:()=>void) {
    const s=this.store
    switch(method) {
      case 'ping': {
        const buildSha=await (this.buildSha??=this.readBuildSha())
        return {version:1,serviceVersion:release.version,root:s.root,pid:process.pid,draining:this.draining,
          ...this.drainStatus(),buildSha,enabledFeatures:[...featureNames]}
      }
      case 'snapshot': return this.snapshot()
      case 'publication.inspect': {
        const op=this.publisher.inspectOperation(nonempty(p.operationId,'发布操作 ID'))
        if(!op)return null
        return {operationId:op.operationId,fingerprint:op.fingerprint,stage:op.stage,
          targetRef:'refs/heads/'+op.targetBranch,oldRef:op.expectedTargetHead,newRef:op.gitProof?.newRef??null,
          receiptId:op.gitProof?.receiptId??null,nextStep:op.lastError?.nextStep}
      }
      case 'snapshot.summary': return this.snapshotSummary({recentEventLimit:p.recentEventLimit,previewLimit:p.previewLimit})
      case 'snapshot.delta': return this.snapshotDelta({cursor:p.cursor,recentEventLimit:p.recentEventLimit,previewLimit:p.previewLimit})
      case 'snapshot.taskDetail': return this.snapshotTaskDetail(p)
      case 'snapshot.events': return s.eventPage(this.snapshotEventOptions(p))
      case 'architecture.business': return this.snapshotBusinessArchitecture(p.forceRefresh===true)
      case 'telemetry.stats': return this.telemetry.stats()
      case 'milestones.state': return this.snapshotMilestoneView(s.tasks())
      case 'milestones.brief': return milestoneBrief(s.root,s.milestoneState().ownership)
      case 'milestones.init':
      case 'milestones.pending':
      case 'milestones.discard':
      case 'milestones.adopt':
      case 'milestones.update':
      case 'milestones.flush': return this.writeMilestones(method,p,authorize)
      case 'watchdog.state': return {...this.localWatchdog.state(p),monitor:this.localWatchdog.status()}
      case 'advisor.state': return advisorState(s,p)
      case 'advisor.create': return createAdvisorConsultation(s,p)
      case 'advisor.answer': return saveAdvisorAnswer(s,p)
      case 'worktree.cleanup.plan': {
        const signal=p.signal instanceof AbortSignal?p.signal:this.workflowAbort.signal
        return planProjectWorktreeCleanup(s,{offset:p.offset,limit:p.limit,signal,liveRunIds:()=>this.live.keys()})
      }
      case 'worktree.cleanup.execute': {
        authorize?.()
        const dryRun=p.dryRun!==false
        const check=()=>{
          authorize?.()
          if(this.draining)throw Error('调度正在收尾')
        }
        check()
        return this.trackPublication(()=>executeProjectWorktreeCleanup(s,p.confirmations,{
          dryRun,lease:this.cleanupLease,authorize:check,signal:this.workflowAbort.signal,liveRunIds:()=>this.live.keys()
        }))
      }
      case 'worktree.inventory': {
        if (!this.inventoryRead) {
          const tasks=s.db.prepare('SELECT id,title,status FROM tasks').all().map(row=>({
            id:String(row.id),title:String(row.title),status:String(row.status)
          }))
          const runs=s.db.prepare('SELECT id,taskId,cwd,status,updatedAt FROM runs WHERE cwd IS NOT NULL').all().map(row=>({
            id:String(row.id),taskId:String(row.taskId),cwd:String(row.cwd),status:String(row.status),updatedAt:String(row.updatedAt)
          }))
          this.inventoryRead=readWorktreeInventory({root:s.root,tasks,runs}).finally(()=>{this.inventoryRead=undefined})
        }
        return this.inventoryRead
      }
      // The repair-limit revision freezes a Git tree asynchronously via a disposable index.
      case 'assurance.state': {
        authorize?.()
        const id=p.id?s.task(nonempty(p.id,'工单 ID')).id:null
        if(!id) return this.assuranceState(null)
        let latest:any=null
        try { latest=s.latest(id) } catch { latest=null }
        if(!latest?.cwd || !latest.branch || this.draining || this.workflowAbort.signal.aborted)
          return this.assuranceState(id,latest?{runId:latest.id,revision:null}:{revision:null})
        const signal=this.workflowAbort.signal
        const revision=await this.trackWorkflowRead(active=>reviewRevisionAsync(latest,active),signal)
        if(!s.db.isOpen) throw Error('调度已经关闭')
        authorize?.()
        let currentLatest:any=null
        try { currentLatest=s.latest(id) } catch { currentLatest=null }
        const proof=currentLatest?.id===latest.id
          ? {runId:latest.id,revision}
          : currentLatest ? {runId:currentLatest.id,revision:null} : {revision:null}
        return this.assuranceState(id,proof)
      }
      case 'assurance.request': {
        this.assertWorkflowActive()
        authorize?.()
        // The legacy contract distinguishes an omitted scope from an explicit clear.
        const key=JSON.stringify([p.id,p.requestId,p.mode,p.expectedRevision,p.scopeNote===undefined,p.scopeNote,p.repairOverride])
        const pending=this.assurancePending.get(key)
        if(pending) return pending
        const operation=this.trackWorkflow(async signal=>{
          const started=await requestAcceptanceAsync(s,p,{signal,authorize})
          const {plan}=started
          this.assertWorkflowActive(signal)
          if(!plan || s.latest(plan.taskId).id!==plan.runId)
            throw Error('验收请求对应的执行已变化，请重新请求')
          if(started.replayed && s.task(plan.taskId).status!=='review')
            return this.assuranceState(plan.taskId,{runId:plan.runId,revision:plan.revision})
          await this.workflow.advanceAsync(plan.taskId,signal,started.replayed?undefined:started.prepared)
          this.assertWorkflowActive(signal)
          if(s.latest(plan.taskId).id!==plan.runId || s.task(plan.taskId).status!=='review')
            throw Error('送审期间工单已变化，请刷新后重试')
          return this.assuranceState(plan.taskId,{runId:plan.runId,revision:plan.revision})
        })
        this.assurancePending.set(key,operation)
        try {return await operation}
        finally {if(this.assurancePending.get(key)===operation)this.assurancePending.delete(key)}
      }
      case 'assurance.retry': return this.trackWorkflow(async signal=>{
        const child=s.task(nonempty(p.id,'角色工单')),role=roleReviewForChild(s,child.id)
        const requestId=nonempty(p.requestId,'操作 ID'),key='assurance.retry.'+requestId
        const receipt=()=>{
          const claimed=s.get(key)
          if(claimed===child.id)return s.task(child.id)
          if(claimed!==null)throw Error('不同的角色工单不能共用一个重试请求 ID')
        }
        const replay=receipt()
        if(replay)return replay
        if(!role || this.draining) throw Error('当前不能重试该角色')
        this.checkRevision(child,p.expectedRevision)
        const parent=s.task(role.taskId),run=s.latest(parent.id),plan=acceptancePlan(s,parent.id)
        if(!['failed','blocked','review','changes_requested','cancelled'].includes(child.status) || role.decision==='pass' ||
          parent.status!=='review' || run.id!==role.runId || !plan || plan.revision!==role.revision ||
          !Object.values(plan.steps).some(step=>taskDetails(s,parent).workflow.some((v:any)=>v.id===step && v.childTaskId===child.id)))
          throw Error('这张工单已变化，请对当前版本重新请求验收')
        authorize?.()
        const {snapshot}=await captureWorkflowBaseAsync(s.root,run,{signal})
        const target=role.roleId==='git'?(await gitAsync(s.root,['rev-parse','--verify','HEAD^{commit}'],
          {signal,maxBytes:4096})).stdout.trim():null
        this.assertWorkflowActive(signal)
        authorize?.()
        const replayAfterFreeze=receipt()
        if(replayAfterFreeze)return replayAfterFreeze
        const active=acceptancePlan(s,parent.id)
        if(s.task(child.id).revision!==child.revision || s.task(parent.id).revision!==parent.revision ||
          s.latest(parent.id).id!==run.id || roleReviewForChild(s,child.id)?.id!==role.id ||
          active?.runId!==plan.runId || active.revision!==plan.revision || active.targetHead!==plan.targetHead)
          throw Error('这张工单已变化，请对当前版本重新请求验收')
        const currentRevision=snapshot.revision
        if(currentRevision!==role.revision) throw Error('这张工单已变化，请对当前版本重新请求验收')
        if(role.roleId==='git' && target!==role.targetHead) throw Error('目标分支已前移，请重新授权 Git 集成')
        const configured=listModules(s).find(m=>m.id===role.roleId)
        if(!configured?.enabled) throw Error('请先启用对应的验收角色')
        const profileId=p.profileId===undefined ? configured.profileId||role.profileId : nonempty(p.profileId,'本次执行配置')
        const repairDecision=role.roleId==='review'?repairReviewGate(s,{taskId:parent.id,requestId,mode:'retry',
          runId:run.id,revision:currentRevision,verifyRevision:false,override:p.repairOverride}):null
        return s.transaction(()=>{
          this.assertWorkflowActive(signal)
          const settled=receipt()
          if(settled)return settled
          s.set(key,child.id)
          s.set('followup.'+child.id,'请独立复核已登记的同一版本，按角色约定提供本次证据和最终结论。')
          s.markTask(child.id,'queued')
          s.event('assurance.retried','已请求在同一版本重试角色验收',parent.id,role.runId,{childTaskId:child.id,profileId})
          if(repairDecision) recordRepairOverride(s,repairDecision)
          return this.dispatch(child.id,profileId)
        })
      })
      case 'task.handoffPreview': {const v=await this.transitions.preview(p);return {package:v.handoffPackage,text:v.text}}
      case 'task.handoff': return this.transitions.request(p,authorize)
      case 'task.handoffCancel': return this.transitions.cancel(nonempty(p.transitionId,'交接 ID'))
      case 'workflow.view': return this.workflow.inspect(nonempty(p.id,'工单 ID'))
      case 'workflow.retry': {
        if(this.draining) throw Error('项目正在收尾')
        this.checkRevision(s.task(p.id),p.expectedRevision)
        return this.trackWorkflow(signal=>{
          this.checkRevision(s.task(p.id),p.expectedRevision)
          return this.workflow.retryAsync(p.id,nonempty(p.stepId,'步骤 ID'),signal)
        })
      }
      case 'run.sync': return this.syncNativeResult(nonempty(p.id,'执行 ID'),authorize)
      case 'run.followNative': return this.followNative(p,authorize)
      case 'run.history': case 'run.historyAction': {
        const r=s.run(nonempty(p.id,'执行 ID'))
        const active=this.live.has(r.id) || (!!r.sessionId && [...this.live.keys()].some(key=>{
          const executing=s.run(key)
          return executing.profile.adapter===r.profile.adapter && executing.sessionId===r.sessionId
        }))
        const recordedCwd=executionDirectory(r)
        let executionCwd=recordedCwd
        if(r.cwd) {
          try { executionCwd=resolveRecordedExecutionWorkdir(r.cwd,r.workdir) }
          catch { executionCwd=r.cwd }
        }
        const native={...r,cwd:executionCwd,recordedCwd,worktree:r.cwd,active,profile:this.withProjectPermissions(r.profile)}
        const key=r.profile.adapter
        const available=this.registry.has(key) && this.enabled()[key]!==false
        const adapter=available ? await this.registry.load(key).catch(()=>undefined) : undefined
        if(method==='run.history') {
          if(adapter?.getSessionAccess) return {sessionId:r.sessionId,...await adapter.getSessionAccess(native,s.root)}
          return {sessionId:r.sessionId,mode:'执行记录',description:'可在看板查看已保存的执行结果和事件。',
            actions:r.sessionId?[{id:'copy',label:'复制会话 ID'}]:[]}
        }
        authorize?.()
        const action=nonempty(p.action,'会话操作')
        if(adapter?.performSessionAction) return adapter.performSessionAction(native,action,s.root,{assertAuthorized:authorize})
        if(action==='copy' && r.sessionId) return {kind:'copy',text:r.sessionId}
        throw new Error('当前适配器未提供该会话操作')
      }
      case 'events': return s.events(Math.max(0,Number(p.after)||0),p.taskId,Math.min(2000,Math.max(1,Number(p.limit)||300)))
      case 'module.save': {
        const result=saveModule(s,p,(id:string)=>s.profiles().some(v=>v.id===id && this.enabled()[v.adapter]))
        this.localWatchdog.sync()
        return result
      }
      case 'docs.list': return {files:await listDocuments(s.root),links:documentLinks(s),jobs:documentJobs(s),settings:documentSettings(s)}
      case 'docs.read': return this.projectDocument(nonempty(p.path,'项目文档'))
      case 'docs.settings': return saveDocumentSettings(s,p)
      case 'docs.request': {
        if(this.draining) throw Error('调度正在收尾')
        const key=documentRequestId(p.requestId)
        queueDocumentJob(s,key,null,true)
        const task=this.documentJob(key)
        this.schedule()
        return task
      }
      case 'events.wait': return this.wait(p)
      case 'profiles.state': {
        let presets:any
        try { presets=globalPresetState() } catch(error) { presets={revision:0,presets:[],error:(error as Error).message} }
        return {...roleState(s),routing:{...s.get('routing',{}),defaultProfileId:this.defaultProfileId()},profiles:s.profiles().map(publicProfile),plugins:this.registry.list(this.enabled()),presets}
      }
      case 'presets.state': {
        try { return globalPresetState() } catch(error) { return {revision:0,presets:[],error:(error as Error).message} }
      }
      case 'role.save': return saveRole(s,{...p,source:'项目设置'})
      case 'routing.save': return s.transaction(()=>{
        const result=saveRules(s,{...p,source:'项目设置'},id=>s.profiles().some(v=>v.id===id && this.enabled()[v.adapter]))
        if(p.defaultProfileId) s.set('defaultProfileId',p.defaultProfileId)
        return result
      })
      case 'routing.recommend': return this.recommend(p)
      case 'policy.save': {
        const policy=saveRuntimePolicy(s,p,this.registry.list(this.enabled()).map(x=>x.id))
        this.schedule()
        return policy
      }
      case 'quota.claim': {
        const r=s.run(nonempty(p.id,'执行 ID')),t=s.task(r.taskId)
        if(!runtimePolicy(s).monitorQuota || r.status!=='quota_blocked' || t.status!=='blocked' || s.latest(t.id).id!==r.id) return {claimed:false}
        const inserted=s.db.prepare('INSERT OR IGNORE INTO operations VALUES(?,?)').run('quota.notice:'+r.id,t.id)
        return {claimed:inserted.changes===1}
      }
      case 'project.bind': {
        const threadId=nonempty(p.threadId,'原生聊天 ID')
        const harness=nonempty(p.harness,'Harness')
        if (!this.registry.has(harness) || !/^[a-z0-9][a-z0-9_-]{4,120}$/i.test(threadId)) throw new Error('会话标识或 Harness 无效')
        return this.supervisor.request(method,{...p,threadId,harness},authorize)
      }
      case 'project.settings': {
        if (p.permissionMode && !['workspace-write','read-only'].includes(p.permissionMode)) throw new Error('不支持的项目权限')
        if (p.concurrency!==undefined && (!Number.isInteger(p.concurrency)||p.concurrency<1||p.concurrency>8)) throw new Error('并发数须为 1 至 8')
        if(p.defaultProfileId!==undefined) {
          const profile=this.profile(nonempty(p.defaultProfileId,'默认执行配置'))
          if(!this.registry.has(profile.adapter) || !this.enabled()[profile.adapter]) throw new Error('请选择已启用的 Harness 执行配置')
        }
        s.transaction(()=>{
          if (p.permissionMode) s.set('permissionMode',p.permissionMode)
          if (p.concurrency) s.set('concurrency',p.concurrency)
          if (p.defaultProfileId!==undefined) s.set('defaultProfileId',p.defaultProfileId)
          s.event('project.settings','项目执行设置已更新')
        })
        this.schedule(); return this.snapshot().project
      }
      case 'supervisor.wake.state': return this.supervisorWake.status()
      case 'supervisor.wake.save': return this.supervisorWake.save(p)
      case 'cost.budget.state': return this.costBudgetReport(p.taskId)
      case 'cost.budget.save': {
        if(this.draining) throw Error('调度正在收尾')
        const next=CostBudgetLedger.fromJSON(this.costBudget.toJSON())
        const settings=next.configure(p,p.expectedRevision)
        const corrupt=this.costCorrupt
        s.transaction(()=>{
          s.set('costBudgetLedger',next.toJSON())
          if(corrupt) s.set('costBudget.corrupt',null)
          s.event('cost.budget.settings',settings.taskLimit===null&&settings.dailyLimit===null?'费用限额已关闭':'费用限额已更新',
            null,null,{...settings,...(corrupt?{recoveredBackup:corrupt.backup}:{})})
        })
        this.costBudget=next
        this.costCorrupt=null
        this.schedule()
        return this.costBudgetReport()
      }
      case 'presets.save': {
        const sourceId=nonempty(p.sourceProfileId,'本地执行配置')
        const local=s.profiles().find(profile=>profile.id===sourceId)
        if(!local) throw new Error('未找到本地执行配置 '+sourceId)
        const checked=standaloneProfile(this.registry,local)
        if(checked.roleId) effectiveRole(s,checked.roleId)
        const id=p.id===undefined?checked.id:nonempty(p.id,'共享预设 ID')
        if(!/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(id)) throw new Error('共享预设 ID 须由字母、数字、下划线或中横线组成')
        const name=p.name===undefined?checked.name:nonempty(p.name,'共享预设名称')
        const saved=saveGlobalPreset({...portableProfile(this.registry,checked,name),id,
          sourceProject:path.basename(s.root),sourceProfileId:checked.id,expectedRevision:p.expectedRevision})
        s.event('preset.saved','已保存本机共享执行预设，其他项目可选用为独立配置',null,null,{id:saved.preset.id,revision:saved.preset.revision})
        return saved.preset
      }
      case 'profile.adoptGlobal': {
        const presetId=nonempty(p.presetId,'共享预设 ID')
        const shared=globalPresetState(), preset=shared.presets.find(item=>item.id===presetId)
        if(!preset) throw new Error('共享预设不存在或已被删除，请刷新后重试')
        if(p.expectedRevision===undefined) throw new Error('需要共享预设修订号')
        if(p.expectedRevision!==preset.revision) throw new Error('共享预设已更新（当前修订 '+preset.revision+'），请刷新后重试')
        if(!this.registry.has(preset.adapter)||!this.enabled()[preset.adapter]) throw new Error('当前项目未安装或未启用适配器 '+preset.adapter)
        if(preset.roleId) effectiveRole(s,preset.roleId)
        const localId=p.id===undefined?preset.id:nonempty(p.id,'本地配置 ID')
        if(!/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(localId)) throw new Error('本地配置 ID 须由字母、数字、下划线或中横线组成')
        const localName=p.name===undefined?preset.name:nonempty(p.name,'本地配置名称')
        if(s.profiles().some(profile=>profile.id===localId)) throw new Error('本地已有配置 ID '+localId+'，请换一个 ID')
        if(s.profiles().some(profile=>String(profile.name??'').toLowerCase()===localName.toLowerCase())) throw new Error('本地已有同名配置「'+localName+'」，请换一个名称')
        const profile:any={id:localId,name:localName,adapter:preset.adapter,expectedRevision:0,source:'共享预设'}
        for(const key of ['provider','model','effort','permissionMode','approvalsReviewer','timeoutMs','maxConcurrency','roleId','workdir','isolation']) if(preset[key]!==undefined) profile[key]=preset[key]
        for(const [field,type] of Object.entries(this.registry.profileFields(preset.adapter))) {
          if(type==='boolean' && typeof preset.adapterFields?.[field]==='boolean') profile[field]=preset.adapterFields[field]
        }
        const saved=saveExecutionProfile(s,this.registry,profile)
        s.event('preset.adopted','已从共享预设选用独立本地执行配置',null,null,{presetId:preset.id,presetRevision:preset.revision,profileId:saved.id,profileRevision:saved.revision})
        return {...publicProfile(saved),adoptedFrom:{id:preset.id,revision:preset.revision,sourceProject:preset.sourceProject??null}}
      }
      case 'profile.save': return saveExecutionProfile(s,this.registry,p)
      case 'plugins.refresh': return this.registry.refresh(s.profiles(),this.enabled(),authorize)
      case 'plugins.set': {
        if (!this.registry.has(p.id)||typeof p.enabled!=='boolean') throw new Error('插件配置无效')
        s.set('enabled',{...this.enabled(),[p.id]:p.enabled})
        s.event('plugin.changed',p.id+(p.enabled?' 已启用':' 已关闭，新运行生效'))
        return this.registry.list(this.enabled())
      }
      case 'task.create': return this.create(p)
      case 'task.mergeGate': return s.transaction(()=>{
        authorize?.()
        const task=s.task(nonempty(p.id,'工单 ID'))
        const gate=p.manualAcceptance===undefined&&p.mergeHold===undefined&&p.reason===undefined
          ?mergeGate(s,task.id):saveMergeGate(s,task.id,p)
        const operation=s.db.prepare('SELECT operationId,stage,runId,targetBranch FROM publish_operations WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(task.id)
        const proof=operation?this.publisher.inspectOperation(String(operation.operationId))?.gitProof:null
        const manual=operation?.stage==='needs_manual_verification'
        const publishInFlight=!!operation&&!manual&&!['cleaned','failed_before_git'].includes(String(operation.stage))
        const mergeStatus=manual?'needs_manual_verification':publishInFlight?'verifying_publish':proof?'published':'unconfirmed'
        return {...gate,status:task.status,publishInFlight,mergeStatus,operation:operation?{...operation,oldRef:proof?.oldRef,newRef:proof?.newRef}:null,
          result:manual?'发布结果需人工核对，请检查操作回执，勿重复合入':publishInFlight?'正在核对合入结果':
            proof?'已有合入回执，请核对版本':task.status==='done'?'已验收，请核对已有回执':'尚未确认合入'}
      })
      case 'task.edit': return this.edit(p)
      case 'task.details': {const task=s.task(nonempty(p.id,'工单 ID'));return {...task,...taskDetails(s,task),mergeGate:mergeGate(s,task.id)}}
      case 'task.update': {
        if(!Number.isSafeInteger(p.expectedRevision)) throw Error('请刷新工单后再保存')
        return s.transaction(()=>{
          const task=s.task(nonempty(p.id,'工单 ID'))
          this.checkRevision(task,p.expectedRevision)
          const edited=['title','prompt','acceptance','profileId','priority','dependencies'].some(k=>p[k]!==undefined && JSON.stringify(p[k])!==JSON.stringify(task[k]))
          if(edited) this.edit({...p,deliveryMode:undefined})
          if(finalTasks.has(task.status)||task.status==='review') throw Error('工单已经收尾')
          const changed=saveTaskPlan(s,{...p,expectedRevision:undefined},listModules(s))
          s.event('task.planned','已保存工单及后续步骤',task.id)
          return changed
        })
      }
      case 'task.dispatch': return this.dispatch(p.id,p.profileId,p.expectedRevision,p.expectedRunId)
      case 'task.steer': {
        const task=s.task(p.id), text=nonempty(p.text,'补充指令')
        const stale=this.checkTaskTarget(task,p)
        if(stale) return stale
        const run=s.latest(task.id), worker=this.live.get(run.id)
        if (!worker?.controls.send || worker.stopping) throw new Error('当前运行无法接收补充指令，可在收尾后返工')
        authorize?.()
        await worker.controls.send(text,authorize)
        this.telemetry.flush({runId:run.id})
        s.event('user.steer',text,task.id,run.id)
        return {queued:true}
      }
      case 'run.answer': {
        const worker=this.live.get(p.id)
        if (!worker?.controls.answer) throw new Error('该运行当前无法处理交互')
        const requestId=nonempty(p.requestId,'请求 ID')
        if(p.cancel!==undefined && typeof p.cancel!=='boolean') throw Error('取消参数无效')
        const cancel=p.cancel===true
        const value=cancel?'':nonempty(p.value,'答复')
        const pending=s.db.prepare('SELECT data FROM requests WHERE runId=? AND id=?').get(worker.runId,requestId)
        if(worker.stopping || !pending) throw new Error('这条请求已处理或已失效，请刷新看板')
        if(worker.answering.has(requestId)) throw new Error('这条请求的答复正在发送，请刷新看板')
        const request=JSON.parse(String(pending.data))
        const assertAnswerAuthorized=(options?:{requireWrite?:boolean})=>{
          authorize?.()
          const requireWrite = options?.requireWrite === true
          if(cancel && !requireWrite) {
            if(s.run(worker.runId).profile.adapter!=='dsh' || !request.nativeRequestId)
              throw Error('仅可取消 DSH 提问。')
            return
          }
          if(!requireWrite && request.kind==='user_input') return
          const profile:Profile=s.run(worker.runId).profile
          const isReadOnly=this.withProjectPermissions(profile).permissionMode==='read-only'
          if(requireWrite) {
            if(isReadOnly)
              throw Error('当前有效权限为只读，批量答复包含先前暂存的审批授权，无法发送，请取消本次提问。')
            return
          }
          if(profile.adapter==='dsh' && request.nativeRequestId!==undefined) {
            const validOptions = Array.isArray(request.options) ? request.options : []
            if(isReadOnly) {
              if(value==='cancelled' || (value==='rejected' && request.rejectOption==='rejected' && validOptions.includes('rejected'))) return
              throw Error('当前有效权限为只读，无法确认这条原生审批答复是否会允许操作。')
            }
            if(value==='cancelled' || (['allowed-once','acceptForSession','rejected'].includes(value) && validOptions.includes(value))) return
            throw Error('请使用标准审批决定（allowed-once / acceptForSession / rejected / cancelled）。')
          }
          if(!isReadOnly) return
          if(!['decline','rejected','cancel','cancelled','deny','拒绝','取消'].includes(value))
            throw Error('当前有效权限为只读，无法允许此次操作，请拒绝或取消审批。')
        }
        assertAnswerAuthorized()
        worker.answering.add(requestId)
        try {
          if(cancel) {
            // DSH extends the shared answer signature with explicit batch cancellation.
            const answer:(id:string,value:string,authorize:()=>void,cancel:boolean)=>Promise<void> = worker.controls.answer
            await answer(requestId,'',assertAnswerAuthorized,true)
          } else await worker.controls.answer(requestId,value,assertAnswerAuthorized)
          this.telemetry.flush({runId:worker.runId})
          s.transaction(()=>{
            s.db.prepare('DELETE FROM requests WHERE runId=? AND id=?').run(worker.runId,requestId)
            this.refreshAfterAnswer(worker)
            s.event('user.answered','用户已答复',worker.taskId,worker.runId,{requestId})
          })
        } finally {
          worker.answering.delete(requestId)
        }
        return {answered:true}
      }
      case 'task.cancel':
      case 'task.pause':
      case 'task.resume': {
        const task=s.task(p.id), stale=this.checkTaskTarget(task,p)
        if(stale) return stale
        if(method==='task.cancel') return this.cancel(task.id)
        if(method==='task.pause') return this.pause(task.id)
        return this.resume(task.id,p.text,p.fromRunId)
      }
      case 'task.review': return this.reviewTask(p,authorize)
      case 'quality.preflight': return this.qualityPreflight(p)
      case 'task.verify': {
        const t=s.task(p.id),stale=this.checkTaskTarget(t,p)
        if(stale) return stale
        const r=s.latest(t.id),summary=nonempty(p.summary,'复核依据')
        if(t.status!=='review' || r.status!=='succeeded' || typeof p.passed!=='boolean') throw Error('请选择待验收的交付并填写结论')
        const checked=reviewRun(s.root,r)
        if(checked.revision!==p.revision) throw Error('交付差异已变化，请重新复核')
        s.event('review.recorded',summary,t.id,r.id,{revision:p.revision,passed:p.passed})
        return {task:t,passed:p.passed}
      }
      case 'task.changes': {
        const task=s.task(p.id), text=nonempty(p.message,'返工说明')
        const stale=this.checkTaskTarget(task,p)
        if(stale) return stale
        if (!['review','failed','blocked','cancelled'].includes(task.status)) throw new Error('请先等待执行收尾')
        return s.transaction(()=>{
          s.set('followup.'+task.id,text)
          s.markTask(task.id,'queued'); s.event('task.changes',text,task.id)
          return this.dispatch(task.id,p.profileId)
        })
      }
      case 'task.accept': return this.accept(p,authorize)
      case 'shutdown.cancel': {
        if(this.immediateStop) throw new Error('受控进程已经在停止')
        this.draining=false;this.drainDeadline=null
        if(this.workflowAbort.signal.aborted){
          this.workflowAbort=new AbortController()
          this.assurancePending.clear();this.qualityPending.clear()
        }
        clearTimeout(this.drainCloseTimer);this.drainCloseTimer=undefined
        this.schedule()
        return {draining:false}
      }
      case 'shutdown': {
        if (!['stop','drain'].includes(p.mode)) throw new Error('请选择立即停止或收尾退出')
        this.flushTelemetry()
        this.draining=true
        this.workflowAbort.abort(new Error('调度正在收尾'))
        this.immediateStop=p.mode==='stop'
        clearTimeout(this.retryTimer)
        this.drainDeadline=this.immediateStop?null:Date.now()+runtimePolicy(s).drainTimeoutMs
        s.event('service.closing', p.mode==='stop'?'正在停止受控实例':'等待已启动工作收尾')
        if(p.mode==='stop') for(const w of this.live.values()) if(!w.finalizing) this.cancel(w.taskId)
        this.closeIfIdle()
        return {draining:true,...this.drainStatus()}
      }
      default: throw new Error('未知操作 '+method)
    }
  }
  private approval(task:any,run:any,revision:string,head:string) {
    return createHash('sha256').update(JSON.stringify([task.id,task.revision,run.id,revision,run.target,head,
      mergeGate(this.store,task.id)])).digest('hex')
  }
  private reviewTask(p:any,authorize?:()=>void) {
    const s=this.store
    this.assertWorkflowActive()
    authorize?.()
    const task=s.task(p.id), run=s.latest(task.id)
    if(!run.cwd) throw Error('本次执行没有关联工作树')
    const stale=this.checkTaskTarget(task,p)
    if(stale)return stale
    const delivery=(r:any)=>[r.id,r.status,r.cwd,r.branch,r.base,r.target,r.attemptId,r.isolation,r.isolationBase]
    const fork=forkOrigin(s,task.id)
    const initial=JSON.stringify([task.revision,task.status,delivery(run),fork])
    return this.trackWorkflowRead(async signal=>{
      this.assertWorkflowActive(signal)
      authorize?.()
      const shared=isSharedReadonly(run)
      const result=await reviewAsync(s.root,!shared&&fork?{...run,base:fork.base}:run,signal,
        shared?{isolationBase:run.isolationBase}:undefined)
      this.assertWorkflowActive(signal)
      authorize?.()
      const head=!shared&&run.target&&mergeGate(s,task.id).automatic===false
        ?await this.gitPublication(['show-ref','--verify','--hash','refs/heads/'+run.target]):null
      this.assertWorkflowActive(signal)
      authorize?.()
      const current=s.task(task.id)
      if(JSON.stringify([current.revision,current.status,delivery(s.latest(task.id)),forkOrigin(s,task.id)])!==initial)
        throw Error('读取差异期间工单或执行已变化，请刷新后重新查看差异')
      return {...result,runId:run.id,taskRevision:task.revision,...(head?{targetBranch:run.target,targetHead:head,
        approval:this.approval(task,run,result.revision,head)}:{})}
    })
  }
  private longOperationRecord(requestId:string):LongOperationRecord|undefined {
    return this.longOperations.get(requestId)?.record ?? this.store.get('operation.long.'+requestId) ?? undefined
  }
  private publicationAcceptance(op:PublishOperation) {
    if(!op.sqlResult)return
    // The journal and the acceptance event are committed in one transaction.
    // The live Task/Run may have advanced; it cannot prove what this write did.
    const row=this.store.db.prepare("SELECT json_extract(data,'$.historicalOnly') AS historicalOnly FROM events "
      +"WHERE seq=? AND type='task.accepted' AND taskId=? AND runId=? AND json_extract(data,'$.operationId')=?")
      .get(op.sqlResult.acceptedEventId,op.taskId,op.runId,op.operationId)
    return row?.historicalOnly===0?'accepted':(row?.historicalOnly===1||row?.historicalOnly==='true')?'historical':undefined
  }
  private longOperationStatus(requestId:string):LongOperationStatus {
    const record=this.longOperationRecord(requestId)
    if(!record)return {requestId,state:'unknown'}
    const {fingerprint:_,...status}=record
    if(status.state==='running'&&this.longOperations.has(requestId))return status
    if(status.state!=='running'&&status.state!=='unconfirmed')return status
    const s=this.store
    if(status.method==='task.accept'){
      const row=s.db.prepare("SELECT operationId FROM publish_requests WHERE requestId=? AND operationId IS NOT NULL").get(requestId)
      const op=row?this.publisher.inspectOperation(String(row.operationId)):null
      if(op?.taskId===status.taskId&&op.stage==='cleaned'&&op.gitProof&&op.sqlResult){
        const acceptance=this.publicationAcceptance(op)
        if(acceptance==='accepted')
          return {...status,state:'succeeded',reason:'已核对 Git 与验收回执；当前工单可能已更新，请刷新'}
        if(acceptance==='historical')
          return {...status,state:'rejected',historicalOnly:true,reason:'已补记历史 Git 发布，未验收当前工单'}
        return {...status,state:'unconfirmed',reason:'尚未核对到发布对应的验收事件，请勿重发'}
      }
      if(op?.taskId===status.taskId&&op.stage==='needs_manual_verification')
        return {...status,state:'unconfirmed',reason:this.publicationError(op)}
      if(op?.taskId===status.taskId&&op.stage==='failed_before_git')
        return {...status,state:'rejected',reason:this.publicationError(op)}
    }
    if(status.method==='assurance.request'){
      const saved=s.get('assurance.request.'+requestId)
      if(saved?.id===status.taskId)
        return {...status,state:'recorded',reason:'原送审请求已登记；请刷新验收面板查看角色流程，不要重复发送'}
    }
    return status.state==='running'?{...status,state:'interrupted',reason:'服务已重启，尚未确认该操作结果，请核对工单'}:status
  }
  private withLongOperation(method:LongOperationMethod,params:any,authorize:(()=>void)|undefined,
    invoke:(body:any,beginAcceptance:()=>void)=>Promise<any>) {
    authorize?.()
    const s=this.store, requestId=this.explicitPublishRequestId(params.requestId)
    const taskId=nonempty(params.id,'工单 ID')
    const body=structuredClone({...params,id:taskId,requestId})
    const override=body.repairOverride
    const fingerprint=createHash('sha256').update(JSON.stringify({method,taskId,
      expectedRevision:body.expectedRevision,expectedRunId:body.expectedRunId,revision:body.revision,
      summary:body.summary,approval:body.approval,mode:body.mode,scopeNote:body.scopeNote,
      override:override===undefined?undefined:{acknowledged:override?.acknowledged,revision:override?.revision,note:override?.note}})).digest('hex')
    const key='operation.long.'+requestId, at=Date.now()
    for(const [id,flight] of this.longOperations)
      if(flight.expires<=at)this.longOperations.delete(id)
    const record:LongOperationRecord={requestId,method,taskId,fingerprint,state:'running'}
    const previous=this.longOperationRecord(requestId)
    if(previous){
      if(previous.fingerprint!==fingerprint)throw Error('操作 ID 已用于不同请求，请核对后重试')
      const status=this.longOperationStatus(requestId)
      const existing=this.longOperations.get(requestId)
      if(existing&&(existing.record.state==='running'||method!=='task.review'&&existing.record.state==='succeeded'))
        return existing.promise
      // Review results can expire, and a previous result does not authorize a
      // later delivery. Only join an in-flight exact read; repeat by re-reading.
      if(method==='task.review'){
        if(existing)this.longOperations.delete(requestId)
      } else {
        if(status.state==='succeeded')return {replay:true,applied:true,requestId}
        if(status.historicalOnly)return {replay:true,applied:false,historicalOnly:true,reason:status.reason,requestId}
        if(status.state==='rejected')return {replay:true,applied:false,stale:true,requestId}
        throw Error(status.reason??'原操作结果尚未核实，请按原操作 ID 查询，不要重新发送')
      }
    }
    if(!previous && (method==='task.accept' && s.db.prepare('SELECT 1 FROM publish_requests WHERE requestId=?').get(requestId) ||
      method==='assurance.request' && s.get('assurance.request.'+requestId)))
      throw Error('操作 ID 已用于旧版请求，请用原入口核对结果')
    if(method!=='task.review'&&[...this.longOperations.values()].some(flight=>
      flight.record.method!=='task.review'&&flight.record.taskId===taskId&&flight.record.state==='running'))
      throw Error('该工单已有写操作，未提交新请求；请查询原操作')
    // The write intent is durable before it is invoked. Its status remains
    // unknown after hard exit unless an authoritative B3/assurance receipt exists.
    // Read-only reviews do not persist user diff or consume durable space.
    if(method!=='task.review')s.set(key,record)
    const settle=(state:LongOperationStatus['state'],reason?:string)=>{
      record.state=state
      if(reason)record.reason=reason
      if(method!=='task.review')s.set(key,record)
      const flight=this.longOperations.get(requestId)
      if(flight?.record===record)flight.expires=Date.now()+longOperationReplayMs
      const settled=[...this.longOperations].filter(([,entry])=>entry.expires!==Infinity)
      for(const [id] of settled.slice(0,Math.max(0,settled.length-longOperationTerminalLimit)))
        this.longOperations.delete(id)
    }
    let acceptanceMayHaveApplied=false
    const promise=this.trackWorkflowRead(async ()=>{
      try{
        authorize?.()
        const value=await invoke(body,()=>{acceptanceMayHaveApplied=true})
        settle(value?.stale===true||value?.applied===false?'rejected':'succeeded')
        return value
      } catch(error){
        // No negative inference from a missing receipt after a potentially
        // effectful acceptance. Only live Core can attest to early refusal.
        let acceptRefused=false
        if(method==='task.accept'&&!acceptanceMayHaveApplied){
          const binding=s.db.prepare('SELECT operationId FROM publish_requests WHERE requestId=?').get(requestId)
          // A delivery mismatch reserves the exact request ID in the journal,
          // but its current result proves the reservation was never admitted.
          // Keep the row for collision checks; a NULL alone is not proof.
          acceptRefused=error instanceof UnboundPublishDeliveryRefusal?binding?.operationId===null:!binding
        }
        const noWrite=method==='task.review'||
          method==='assurance.request'&&!s.get('assurance.request.'+requestId)||acceptRefused
        settle(noWrite?'rejected':'unconfirmed',redact((error as Error)?.message??'请求未确认'))
        throw error
      }
    })
    this.longOperations.set(requestId,{record,promise,expires:Infinity})
    return promise
  }
  private recommend(p:any) {
    return recommendProfile(this.store,{title:p.title,prompt:p.prompt,roleId:p.roleId,defaultProfileId:this.defaultProfileId(),
      profiles:this.store.profiles(),enabled:this.enabled()})
  }
  private managedTool(w:Live,profile:any,grant:number|null,sessionId:string,callId:string,tool:string,input:Record<string,string>) {
    const s=this.store
    if (!w.managedSupervisor || this.live.get(w.runId)!==w || w.stopping || this.draining ||
        w.controller.signal.aborted || !['codex','dsh'].includes(profile.adapter) || !validCallId(callId))
      throw Error('主控工具未授权')
    const args=toolArgs(tool,input)
    return s.transaction(()=>{
      if(grant===null || grant!==this.supervisor.assertManagedTool(w.taskId,w.runId,w.supervisorLifecycleId,profile.adapter,sessionId))
        throw Error('主控绑定代次已变化')
      if(tool==='baton_status') {
        const row=s.db.prepare(`SELECT COUNT(*) AS total,
          COUNT(CASE WHEN status='running' THEN 1 END) AS running,
          COUNT(CASE WHEN status='review' THEN 1 END) AS awaitingReview,
          COUNT(CASE WHEN status='queued' AND requested=0 THEN 1 END) AS unscheduled FROM tasks`).get()
        return {asOf:now(),total:Number(row?.total),running:Number(row?.running),
          awaitingReview:Number(row?.awaitingReview),unscheduled:Number(row?.unscheduled)}
      }
      if(tool!=='baton_create_draft'||profile.permissionMode==='read-only'||this.profile(profile.id).permissionMode==='read-only')
        throw Error('无法创建草稿')
      const projectKey=process.platform==='win32'?path.resolve(s.root).toLowerCase():path.resolve(s.root)
      const sessionDigest=createHash('sha256').update(JSON.stringify([projectKey,profile.adapter,sessionId])).digest('hex')
      const sessionPrefix='baton.draft.v2:'+sessionDigest+':'
      const receipt=sessionPrefix+createHash('sha256').update(JSON.stringify([w.runId,callId])).digest('hex')
      const digest=createHash('sha256').update(JSON.stringify(args)).digest('hex')
      const previous=s.db.prepare('SELECT result FROM operations WHERE id=?').get(receipt)
      if(previous) {
        const record=JSON.parse(String(previous.result))
        if(record.digest!==digest) throw Error('工具调用内容不一致')
        return {taskId:record.id,createdAs:'unscheduled',replayed:true}
      }
      if(Number(s.db.prepare('SELECT count(*) AS n FROM operations WHERE substr(id,1,?)=?').get(sessionPrefix.length,sessionPrefix)?.n)>=12)
        throw Error('本次主控草稿已达上限')
      const task=this.create({title:args.title,prompt:args.prompt,acceptance:args.acceptance},false,true)
      s.db.prepare('INSERT INTO operations(id,result) VALUES(?,?)').run(receipt,JSON.stringify({id:task.id,digest}))
      s.event('supervisor.draft.created','主控创建了待人工派发的草稿',task.id,null,{supervisorRunId:w.runId})
      return {taskId:task.id,createdAs:'unscheduled',replayed:false}
    })
  }
  private create(p:any,internal=false,queueOnly=false) {
    const s=this.store
    const requestId=p.requestId
    if(requestId!==undefined) nonempty(requestId,'建单请求 ID')
    const title=nonempty(p.title,'任务标题'), prompt=nonempty(p.prompt,'任务说明'), acceptance=nonempty(p.acceptance,'验收条件')
    const deliveryMode=p.deliveryMode==null?null:validateDeliveryMode(p.deliveryMode)
    const hasGate=p.manualAcceptance!==undefined||p.mergeHold!==undefined||p.reason!==undefined
    const {manualAcceptance=false,mergeHold=false}=p
    // Bind to creation intent, independent of subsequent edits to the live gate.
    const invalidReason=p.reason!==undefined&&(!mergeHold||typeof p.reason!=='string'||p.reason.length>500)
    const reason=mergeHold&&!invalidReason?(p.reason?.trim()||'用户要求暂不合入'):''
    const intent=requestId!==undefined?createHash('sha256').update(JSON.stringify([
      manualAcceptance,mergeHold,reason,deliveryMode
    ])).digest('hex'):null
    const recommended=p.profileId?null:this.recommend(p)
    const profileId=p.profileId||recommended?.profileId||this.defaultProfileId(); this.profile(profileId)
    const insert=()=>{
      if (requestId!==undefined) {
        const previous=s.db.prepare('SELECT result FROM operations WHERE id=?').get('create:'+requestId)
        if (previous) {
          const raw=String(previous.result)
          const receipt=raw.startsWith('{')?JSON.parse(raw):null
          if (receipt ? receipt.intent!==intent||invalidReason : hasGate||p.deliveryMode!==undefined)
            throw Error('该请求 ID 已用于不同合入限制的建单，请通过工单合入限制接口（ao merge-gate）更新并读回确认')
          return s.task(receipt?.taskId??raw)
        }
      }
      const key=id('T'), deps=this.dependencies(key,p.dependencies??[])
      s.db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId,parentId,deliveryMode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(key,title,prompt,acceptance,profileId,JSON.stringify(deps),deps.some(v=>s.task(v).status!=='done')?'waiting':'queued',Number(p.priority)||0,now(),internal?p.kind??'worker':'worker',internal?p.sourceTaskId??null:null,internal?p.parentId??null:null,deliveryMode)
      if(hasGate)saveMergeGate(s,key,p)
      s.event('task.created','已创建任务',key,null,{profileId,reason:recommended?.reason||'指定执行配置'})
      if(!internal && !queueOnly && !this.draining && runtimePolicy(s).autoDispatch) {
        s.db.prepare('UPDATE tasks SET requested=1 WHERE id=?').run(key)
        this.schedule()
      }
      if(requestId!==undefined) s.db.prepare('INSERT INTO operations VALUES(?,?)').run('create:'+requestId,JSON.stringify({taskId:key,intent}))
      return s.task(key)
    }
    return s.db.isTransaction?insert():s.transaction(insert)
  }
  private documentJob(key:string) {
    return deliverDocumentJob(this.store,key,spec=>this.create(spec,true),this.defaultProfileId())
  }
  private documentEvent(t:any,runId:string,event:string,message:string) {
    if(t.kind!=='worker') return
    queueDocumentJob(this.store,'docs:'+event+':'+runId,{id:t.id,title:t.title,result:message},false,event)
  }
  private async flushDocumentJobs() {
    if(this.deliveringDocuments || this.draining) return
    this.deliveringDocuments=true
    try {
      for(const row of this.store.db.prepare("SELECT id FROM moduleJobs WHERE state='pending' ORDER BY rowid").all()) {
        if(this.draining) break
        try {await this.documentJob(String(row.id));this.schedule()} catch { /* The job stores the diagnostic. */ }
      }
    } finally {this.deliveringDocuments=false}
  }
  private dependencies(key:string,dependencies:any):string[] {
    if(!Array.isArray(dependencies) || dependencies.some(x=>typeof x!=='string')) throw new Error('依赖必须是任务 ID 列表')
    const s=this.store, visited=new Set<string>()
    const visit=(t:string)=>{
      if(t===key) throw new Error('依赖关系不能构成循环')
      if(visited.has(t)) return
      visited.add(t); for(const d of s.task(t).dependencies) visit(d)
    }
    for(const t of dependencies) visit(t)
    return [...new Set<string>(dependencies)]
  }
  private edit(p:any) {
    const s=this.store
    return s.transaction(()=>{
      const t=s.task(p.id)
      this.checkRevision(t,p.expectedRevision)
      if(!['queued','waiting','paused','failed','blocked'].includes(t.status)) throw new Error('当前任务状态不支持编辑')
      const profileId=p.profileId||t.profileId; this.profile(profileId)
      const deps=this.dependencies(t.id,p.dependencies??t.dependencies)
      const deliveryMode=p.deliveryMode===undefined?t.deliveryMode:p.deliveryMode===null?null:validateDeliveryMode(p.deliveryMode)
      s.db.prepare('UPDATE tasks SET title=?,prompt=?,acceptance=?,profileId=?,dependencies=?,priority=?,deliveryMode=?,updatedAt=? WHERE id=?')
        .run(nonempty(p.title??t.title,'标题'),nonempty(p.prompt??t.prompt,'说明'),nonempty(p.acceptance??t.acceptance,'验收条件'),profileId,JSON.stringify(deps),Number(p.priority??t.priority)||0,deliveryMode,now(),t.id)
      this.supervisor.taskChanged(t.id)
      s.event('task.updated','任务设置已更新',t.id); this.schedule(); return s.task(t.id)
    })
  }
  profile(key:string):Profile {
    const p=this.store.profiles().find(v=>v.id===key)
    if(!p) throw new Error('未找到执行配置 '+key)
    return this.withProjectPermissions(p)
  }
  private withProjectPermissions(p:Profile):Profile {
    return this.store.get('permissionMode')==='read-only'
      ? {...p,permissionMode:'read-only',approvalsReviewer:'user'}
      : {...p}
  }
  private checkRevision(t:any, expected?:number) {
    if(expected!==undefined && t.revision!==expected) throw new Error('任务版本已变化，请刷新后重试')
  }
  private checkTaskTarget(task:any, expected:any) {
    const s=this.store
    const latest=expected.expectedRunId===undefined?null:
      s.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(task.id)?.id??null
    if((expected.expectedRevision!==undefined && expected.expectedRevision!==task.revision) ||
        (expected.expectedRunId!==undefined && expected.expectedRunId!==latest))
      return {outcome:'stale',stale:true,reason:'工单或执行已变化，请刷新后重试'}
    return null
  }
  private dispatch(key:string, profileId?:string, expectedRevision?:number, expectedRunId?:string|null, natural=false) {
    const s=this.store,t=s.task(key)
    const stale=this.checkTaskTarget(t,{expectedRevision,expectedRunId})
    if(stale) {
      if(expectedRunId===undefined) this.checkRevision(t,expectedRevision)
      return stale
    }
    this.supervisor.assertCanSchedule(key)
    if(['running','review','done','changes_requested','superseded'].includes(t.status)) return t
    if(t.requested && (!profileId || profileId===t.profileId)) return t
    if(this.draining) throw new Error('调度正在收尾')
    const profile=this.profile(profileId||t.profileId)
    if(!this.registry.has(profile.adapter) || !this.enabled()[profile.adapter]) throw new Error('执行插件未安装或已关闭，请更换配置或启用插件')
    const budget=this.costPreflight(key,profile)
    if(!budget.allowed) {
      this.noteCostBlocked(key,budget)
      throw new Error('费用预算阻止派发：'+this.costBlockMessage(budget))
    }
    this.clearCostBlocked(key)
    return s.transaction(()=>{
      s.db.prepare('UPDATE tasks SET requested=1,profileId=?,status=?,updatedAt=? WHERE id=?')
        .run(profile.id,t.dependencies.some((v:string)=>s.task(v).status!=='done')?'waiting':'queued',now(),key)
      this.supervisor.taskChanged(key,undefined,natural)
      s.event('task.queued','已申请派发',key); this.schedule()
      return s.task(key)
    })
  }
  schedule() {
    if(this.scheduled||this.draining) return
    this.scheduled=true
    queueMicrotask(()=>{
      this.scheduled=false
      try { this.pump() } catch(err) { this.store.event('service.error',(err as Error).message) }
    })
  }
  private pump() {
    if(this.draining) return
    if(!this.recoveredTransitions) {
      this.recoveredTransitions=true
      void this.transitions.recover().catch(e=>this.store.event('handoff.failed',e.message))
      this.startupWorkflowRecovery={tasks:this.store.tasks().filter(t=>t.status==='review')
        .map(({id,revision})=>({id,revision})),next:0}
    } else void this.transitions.retryReady().catch(e=>this.store.event('handoff.failed',e.message))
    this.resumeStartupWorkflowRecovery()
    this.processRetries()
    void this.flushDocumentJobs()
    const s=this.store
    for(const t of s.tasks().sort((a,b)=>b.priority-a.priority || a.updatedAt.localeCompare(b.updatedAt))) {
      if(!['queued','waiting'].includes(t.status)) continue
      const ready=t.dependencies.every((v:string)=>s.task(v).status==='done')
      const next=ready?'queued':'waiting'
      if(t.status!==next) s.transaction(()=>{
        s.markTask(t.id,next)
        this.supervisor.taskChanged(t.id,undefined,true)
      })
      if(!ready) continue
      const profile=this.profile(t.profileId)
      if(!t.requested || !this.hasCapacity(profile) || this.supervisor.scheduleConflict(t.id)) continue
      const budget=this.costPreflight(t.id,profile)
      if(!budget.allowed) {this.noteCostBlocked(t.id,budget);continue}
      this.clearCostBlocked(t.id)
      this.start(t)
    }
  }
  private resumeStartupWorkflowRecovery() {
    const scan=this.startupWorkflowRecovery
    if(!scan || scan.flight || this.draining)return
    if(scan.next===scan.tasks.length){this.startupWorkflowRecovery=undefined;return}
    const epoch=this.workflowAbort.signal
    const flight=this.trackWorkflow(async signal=>{
      while(scan.next<scan.tasks.length){
        this.assertWorkflowActive(signal)
        const pending=scan.tasks[scan.next]
        let eligible=false
        try{
          const task=this.store.task(pending.id)
          eligible=task.status==='review' && task.revision===pending.revision
          if(eligible && ['review','git'].includes(task.kind))
            await this.collectRoleVerdict(task.id,this.store.latest(task.id).id,signal)
          if(eligible && task.kind==='worker' && taskDetails(this.store,task).workflow.length) {
            const runId=this.store.latest(task.id).id
            await this.workflow.advanceAsync(task.id,signal)
            this.assertWorkflowActive(signal)
            const plan=acceptancePlan(this.store,task.id)
            const proof=plan?.integrate?roleReviewState(this.store,task.id).latest.git:null
            if(this.store.task(task.id).status==='review' && this.store.latest(task.id).id===runId &&
              proof?.decision==='pass' && proof.runId===runId && proof.runId===plan.runId &&
              proof.revision===plan.revision && proof.targetHead===plan.targetHead &&
              this.store.task(proof.childTaskId).status==='done')
              await this.autoAccept(task.id,runId)
          }
        } catch(e){this.noteWorkflowFailure(e,pending.id,undefined,signal)}
        this.assertWorkflowActive(signal)
        if(eligible)await this.tryAutoQuality(pending.id,'recovery')
        this.assertWorkflowActive(signal)
        scan.next++
      }
    }).catch(e=>this.noteWorkflowFailure(e,undefined,undefined,epoch)).finally(()=>{
      scan.flight=undefined
      if(scan.next===scan.tasks.length)this.startupWorkflowRecovery=undefined
      // If shutdown was cancelled before old Git settled, the first new pump
      // saw the old flight. Resume its unread rows only after it has unwound.
      if(epoch.aborted && !this.draining && this.store.db.isOpen)this.schedule()
    })
    scan.flight=flight
  }
  private assertWorkflowActive(signal=this.workflowAbort.signal) {
    signal.throwIfAborted()
    if(this.draining||!this.store.db.isOpen) throw Error('调度正在收尾')
  }
  private trackWorkflow<T>(run:(signal:AbortSignal)=>Promise<T>):Promise<T> {
    const signal=this.workflowAbort.signal
    const promise=Promise.resolve().then(()=>{this.assertWorkflowActive(signal);return run(signal)})
    this.workflowPending.add(promise)
    return promise.finally(()=>{this.workflowPending.delete(promise);this.closeIfIdle()})
  }
  private trackWorkflowRead<T>(run:(signal:AbortSignal)=>Promise<T>,signal=this.workflowAbort.signal):Promise<T> {
    const promise=Promise.resolve().then(()=>run(signal))
    this.workflowPending.add(promise)
    return promise.finally(()=>{this.workflowPending.delete(promise);this.closeIfIdle()})
  }
  private noteWorkflowFailure(error:unknown,taskId?:string,runId?:string,signal=this.workflowAbort.signal){
    if(signal.aborted||this.draining||!this.store.db.isOpen)return
    this.store.event('workflow.failed',redact((error as Error)?.message||String(error)),taskId,runId)
  }
  private assuranceState(id:string|null,proof?:{runId?:string,revision?:string|null}) {
    const s=this.store
    const roles=listModules(s).filter(m=>['review','git'].includes(m.id)).map(m=>({...m,profileId:m.profileId||this.defaultProfileId()}))
    return {roles,plan:id?acceptancePlan(s,id):null,repairs:id?s.get('assurance.repairs.'+id,[]):[],
      repairLimit:id?repairLimitState(s,id,proof):null,
      ...(id?roleReviewState(s,id):{latest:{},history:[]})}
  }
  private automaticReviewRequired() {
    const s=this.store,policy=runtimePolicy(s)
    if(!policy.autoQualityReview)return false
    if(s.get('runtimePolicy',{})?.autoQualityReview===true)return true
    const review=listModules(s).find(m=>m.id==='review')
    // A pristine project ships an enabled template with no executing role.
    // Never borrow the worker profile or bypass an explicit review preference.
    return !!review?.enabled && (!!review.profileId || review.revision>1 || policy.autoQualityReviewSinceSeq>0)
  }
  private async fastAuthorization(t:any,r:any,revision:string) {
    const store=this.store, [head,tree]=revision.split('/'),base=r.base
    const identity={projectId:path.resolve(store.root),taskId:t.id,taskRevision:t.revision,runId:r.id}
    // Every command reserved by the trusted runner for this delivery is mandatory.
    // Suggestions, worker text and manual verification events are never receipts.
    const {tests}=await collectTrustedVerificationEvidence({store,identity,cwd:r.cwd,
      acceptance:t.acceptance,revision:{head,tree,base},requiredCommands:[]})
    const commands=[...new Set(tests.attempts.map(a=>a.command))]
    const delta=await this.publicationDelta(base,tree)
    const raw=delta.raw.split('\0')
    const stats=(await gitAsync(store.root,['diff-tree','-r','--no-commit-id','--no-renames','--numstat','-z',
      '--no-ext-diff','--no-textconv','--ignore-submodules=none',base,tree,'--'],{env:publishGitEnv})).stdout.split('\0')
    const changedFiles=stats.slice(0,-1).map((row,i)=>{
      const [added,removed,...name]=row.split('\t'),file=name.join('\t')
      const [old,next]=raw[i*2].slice(1).split(' ')
      const text=file===raw[i*2+1] && ['000000','100644'].includes(old)&&['000000','100644'].includes(next)
      return {path:file,status:raw[i*2].slice(-1),kind:text?'text' as const:'unknown' as const,
        added:Number(added),removed:Number(removed)}
    })
    const ref=await this.gitPublication(['symbolic-ref','--no-recurse','-q','HEAD'])
    const target=await this.gitPublication(['rev-parse','--verify','HEAD'])
    const clean=!(await this.gitPublication(['--no-optional-locks','status','--porcelain','--untracked-files=no']))
    const gate=evaluateFastModeGate({identity,policy:r.deliveryPolicy,worker:{kind:t.kind,isolation:r.isolation,
      independentlyOwned:!!r.branch&&r.cwd!==store.root,writable:r.profile.permissionMode==='workspace-write',
      derived:!!t.sourceTaskId||!!forkOrigin(store,t.id)},changedFiles,fileCount:(raw.length-1)/2,
      filesTruncated:stats.at(-1)!=='',tests:{...tests,commands},projectConfirmation:'not_required',
      git:{mode:'fast',targetCount:1,targetIdentityVerified:ref==='refs/heads/'+r.target,targetWorktreeClean:clean,
        sourceTree:tree,deliveryTree:tree,expectedTargetHead:base,observedTargetHead:target,mergeBase:base,
        mergeTree:target===base?'clean':'unknown',mergedTree:tree,protectedChanges:delta.protectedChanges,
        complexDependencies:!!t.dependencies?.length,supervisorRequested:false,
        unsettledPublication:!!store.db.prepare("SELECT 1 FROM publish_operations WHERE stage NOT IN ('cleaned','failed_before_git')").get()}})
    if(!gate.allowFast){
      store.event('delivery.fast.escalated',gate.supervisorBrief,t.id,r.id,{mode:gate.mode})
      return null
    }
    const seal=JSON.stringify(tests.attempts)
    return ()=>{
      const flight=this.publishContext.getStore()
      if((flight && (flight.request.expectedTargetHead!==base ||
          (flight.paths.mergedTree && flight.paths.mergedTree!==tree))) ||
          JSON.stringify(listVerificationReceipts(store.db,identity))!==seal)
        throw Error('快速交付目标或实测证据已变化')
    }
  }
  private async autoAccept(id:string,runId:string,allowUnplanned=false) {
    const s=this.store,t=s.task(id),r=s.latest(id),plan=acceptancePlan(s,id)
    if(this.draining||t.kind!=='worker'||t.status!=='review'||r.id!==runId||r.status!=='succeeded'||
      s.get('workflow.source.'+id)||isSharedReadonly(r)||!mergeGate(s,id).automatic)return
    let revision:string,summary:string,authorize:(()=>void)|undefined
    if(plan) {
      const proof=roleReviewState(s,id).latest[plan.integrate?'git':'review']
      if(plan.runId!==runId||proof?.decision!=='pass'||proof.runId!==runId||proof.revision!==plan.revision||
        s.task(proof.childTaskId).status!=='done')return
      revision=plan.revision
      summary=proof.evidence.join('\n')
    } else {
      const needsQuality=()=>this.automaticReviewRequired()
      if(!allowUnplanned||needsQuality()||t.sourceTaskId||!r.deliveryPolicy||
        taskDetails(s,t).workflow.length)return
      const before=JSON.stringify(mergeGate(s,id))
      const checked=await this.reviewTask({id,expectedRunId:runId,expectedRevision:t.revision})
      if(JSON.stringify(mergeGate(s,id))!==before)return
      if(!('revision' in checked)||!checked.stat||needsQuality()||acceptancePlan(s,id))return
      revision=checked.revision
      if(r.deliveryPolicy.mode==='fast'){
        const permit=await this.fastAuthorization(t,r,revision).catch(()=>{
          s.event('delivery.fast.escalated','快速交付事实无法核实，转独立质量审查',id,runId)
          return null
        })
        if(!permit){
          if(listModules(s).some(m=>m.id==='review'&&m.enabled&&m.profileId))
            await this.request('assurance.request',{id,mode:'quality',expectedRevision:t.revision,requestId:'fast-review-'+runId})
          else s.event('quality.auto.blocked','快速门禁未通过，请启用独立质量审查',id,runId)
          return
        }
        authorize=permit
      }
      if(JSON.stringify(mergeGate(s,id))!==before||needsQuality()||acceptancePlan(s,id))return
      const fastCheck=authorize
      authorize=()=>{
        if(needsQuality())throw Error('自动审查要求已变化')
        fastCheck?.()
      }
      summary='执行成功，按项目策略自动本地合入'
    }
    if(!mergeGate(s,id).automatic)return
    await this.accept({id,expectedRunId:runId,expectedRevision:t.revision,revision,summary},undefined,undefined,false,authorize)
  }
  private async tryAutoQuality(taskId:string,source:'worker'|'native'|'recovery') {
    if(this.draining||!this.store.db.isOpen)return
    let runId:string
    try {runId=this.store.latest(taskId).id} catch {return}
    const signal=this.workflowAbort.signal
    const key=taskId+'\0'+runId
    const pending=this.qualityPending.get(key)
    if(pending)return pending
    const flight=this.trackWorkflow(async active=>{
      if(this.store.latest(taskId).id!==runId)return
      await autoQualityReviewAsync(this.store,taskId,source,{advance:(id,prepared)=>this.workflow.advanceAsync(id,active,prepared)},active)
      this.assertWorkflowActive(active)
      await this.autoAccept(taskId,runId,source!=='recovery')
    }).catch(e=>{
      if(signal.aborted||this.draining||!this.store.db.isOpen)return
      if(this.store.latest(taskId).id===runId)
        this.store.event('quality.auto.blocked',redact((e as Error)?.message||String(e)),taskId,runId)
    })
    this.qualityPending.set(key,flight)
    try {await flight}
    finally{if(this.qualityPending.get(key)===flight)this.qualityPending.delete(key)}
  }
  private hasCapacity(profile:Profile) {
    const s=this.store
    if(this.live.size>=s.get('concurrency',2)) return false
    const active=Array.from(this.live.values(),w=>s.run(w.runId).profile)
    const adapterLimit=runtimePolicy(s).harnessLimits[profile.adapter]
    return (!profile.maxConcurrency || active.filter(p=>p.id===profile.id).length<profile.maxConcurrency) &&
      (!adapterLimit || active.filter(p=>p.adapter===profile.adapter).length<adapterLimit)
  }
  private queueRetry(taskId:string,runId:string,profileId:string,code:string|undefined,
    failureKind?:string,retryable?:boolean) {
    const s=this.store
    if(!runtimePolicy(s).autoRetry || this.draining || s.get('retried.'+taskId)) return
    let at=0
    if(code==='RATE_LIMIT') {
      const reset=s.get('quota',{})[profileId]?.resetsAt
      const millis=typeof reset==='number'?(reset<1e12?reset*1000:reset):Date.parse(reset)
      if(Number.isFinite(millis) && millis>Date.now()) at=millis
    } else if(code==='TEMPORARY' || code==='EAGAIN') at=Date.now()+3000
    if(!at) return
    const source=s.run(runId)
    const mode=code==='TEMPORARY' && source.sessionId && source.cwd ? 'resume' : 'dispatch'
    s.set('pendingRetries',{...s.get('pendingRetries',{}),[taskId]:{
      runId,at,revision:s.task(taskId).revision,controlTarget:this.supervisor.taskTarget(taskId),
      mode,code:code??null,failureKind:failureKind??null,
      retryable:retryable??null}})
    s.event('retry.scheduled',mode==='resume'?'等待一次同会话自动重试':'等待一次自动重试',taskId,runId,
      {at,mode,code:code??null,failureKind:failureKind??null,retryable:retryable??null})
  }
  private processRetries() {
    clearTimeout(this.retryTimer)
    const s=this.store,pending=s.get('pendingRetries',{})
    if(!Object.keys(pending).length) return
    const enabled=runtimePolicy(s).autoRetry
    let nearest=Infinity,changed=false
    for(const [taskId,value] of Object.entries(pending) as [string,any][]) {
      const t=s.task(taskId),valid=enabled&&['blocked','failed'].includes(t.status)&&t.revision===value.revision&&s.latest(taskId).id===value.runId&&
        this.supervisor.sameTarget(value.controlTarget??null,this.supervisor.taskTarget(taskId)) &&
        !this.supervisor.scheduleConflict(taskId) && this.enabled()[this.profile(t.profileId).adapter]
      if(valid && value.at>Date.now()) {nearest=Math.min(nearest,value.at);continue}
      if(!valid) {delete pending[taskId];changed=true;continue}
      const source=value.mode==='resume'?s.run(value.runId):null
      const resume=source?.status==='failed' && source.sessionId && source.cwd
      if(resume && (!this.hasCapacity({...source.profile,maxConcurrency:this.profile(source.profile.id).maxConcurrency}) ||
        [...this.live.values()].some(w=>w.taskId===taskId))) {
        continue
      }
      delete pending[taskId];changed=true
      const data={mode:resume?'resume':'dispatch',code:value.code??null,failureKind:value.failureKind??null,
        retryable:value.retryable??null}
      s.transaction(()=>{
        s.set('retried.'+taskId,value.runId)
        s.set('pendingRetries',pending)
        if(resume) s.event('retry.claimed','已按项目策略取得一次同会话重试资格',taskId,value.runId,data)
        else {
          s.db.prepare("UPDATE tasks SET requested=1,status='queued',updatedAt=? WHERE id=?").run(now(),taskId)
          this.supervisor.taskChanged(taskId)
          s.event('retry.queued','已按项目策略重试一次',taskId,value.runId,data)
        }
      })
      if(resume) {
        try {
          const retryId=this.start(t,source)
          s.event('retry.resumed','已按项目策略恢复原会话',taskId,retryId,{...data,sourceRunId:value.runId})
        } catch(e) {
          s.event('retry.failed','同会话自动重试未能启动',taskId,value.runId,{...data,
            sourceRunId:value.runId,error:(e as Error).message})
        }
      }
    }
    if(changed) s.set('pendingRetries',pending)
    if(Number.isFinite(nearest)) {this.retryTimer=setTimeout(()=>this.schedule(),Math.max(1,Math.min(2147483647,nearest-Date.now())));this.retryTimer.unref()}
  }
  private startTransition(input:TransitionStartInput) {
    const s=this.store, t=s.task(input.taskId), profile=this.profile(input.profileId)
    if(this.draining || !this.enabled()[profile.adapter]) throw Error('当前项目或执行配置不能接力')
    return s.transaction(()=>{
      this.transitions.assertCanStart(input.transitionId)
      if(!this.hasCapacity(profile)) throw Object.assign(Error('等待可用的并发名额'),{code:'AO_WAIT_CAPACITY'})
      if([...this.live.values()].some(w=>w.taskId===t.id)) throw Error('原执行尚未结束')
      s.db.prepare('UPDATE tasks SET profileId=? WHERE id=?').run(profile.id,t.id)
      s.set('followup.'+t.id,input.handoffText)
      const runId=this.start(s.task(t.id),undefined,{start:input.git.commit,base:input.fork?input.git.commit:input.git.base},input.sourceRunId)
      s.set('transition.run.'+input.transitionId,runId)
      return {taskId:t.id,runId}
    })
  }
  private inheritedSessions=new Map<string,string>()
  private reviewSessionInUse(sessionId:string) {
    return [...this.live.values()].some(w=>this.inheritedSessions.get(w.runId)===sessionId || this.store.run(w.runId).sessionId===sessionId)
  }
  private start(t:any,resume?:any,inherited?:{start:string,base:string},sourceRunId?:string) {
    const s=this.store, runId=id('R'), attemptId=resume?.attemptId??id('A'), at=now()
    this.supervisor.assertCanSchedule(t.id)
    const profile=resume?this.withProjectPermissions(resume.profile):this.profile(t.profileId)
    if(!resume) {
      const specific=t.kind!=='worker' && roleState(s).roles.some(r=>r.id===t.kind)
      profile.role=effectiveRole(s,specific?t.kind:profile.roleId||'worker')
    }
    const role=['review','git'].includes(t.kind)?roleReviewForChild(s,t.id):null
    if(role) profile.permissionMode='read-only'
    // 旧数据或执行期间新增的显式步骤不能沿用共享只读会话；保留原记录，要求返工后重新交付。
    if(resume && isSharedReadonly(resume) && t.kind==='supervisor') throw Error('总控恢复需要原独立工作树')
    if(resume && isSharedReadonly(resume) && taskDetails(s,t).workflow.length) {
      throw new Error('共享只读执行不能接续角色流程；请返工后用独立工作树重新执行')
    }
    const measurement=this.costMeasurement(profile)
    const budget=this.costPreflight(t.id,profile)
    if(!budget.allowed) throw new Error('费用预算阻止派发：'+this.costBlockMessage(budget))
    this.clearCostBlocked(t.id)
    const costBase={projectId:this.costBudget.state.projectId,runId,taskId:t.id,profileId:profile.id,
      sessionId:resume?.sessionId??null,startedAt:at}
    const costLedger=measurement.kind==='reliable-cumulative'||profile.adapter!=='dsh'
      ?CostBudgetLedger.fromJSON(this.costBudget.toJSON()):null
    if(costLedger) costLedger.beginRun({...costBase,measurement})
    const managedSupervisor=t.kind==='supervisor' && this.supervisor.ownsTask(t.id)
    let supervisorLifecycleId:string|null=null, reviewSession:ReviewSession|undefined
    const old=s.transaction(()=>{
      const task=s.task(t.id), policy=runtimePolicy(s)
      const requested=resume
        ? {mode:isSharedReadonly(resume)?'shared-readonly':'worktree',source:resume.isolationSource||'旧记录'}
        : requestedIsolation(policy,profile)
      const prev=s.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(t.id)
      const prior=prev?s.run(String(prev.id)):sourceRunId?s.run(sourceRunId):null
      if(!prior?.cwd && !inherited) inherited=s.get('workflow.base.'+t.id) || undefined
      if(!resume && !prior && inherited?.start && inherited.start===inherited.base &&
        role?.roleId==='review' && task.sourceTaskId===role.taskId && reviewSessionAdapters.has(profile.adapter)) {
        const saved:ReviewSession|null=s.get('workflow.reviewSession.'+t.id)
        if(saved?.sourceTaskId===role.taskId && saved.profileId===role.profileId &&
          saved.profileId===profile.id && saved.adapter===profile.adapter && saved.sessionId &&
          !this.reviewSessionInUse(saved.sessionId)) reviewSession=saved
      }
      let frozenPolicy=prior?.deliveryPolicy ?? (prev?s.latestDeliveryPolicy(task.id):null) ?? resume?.deliveryPolicy ?? undefined
      let boundSourceRun=Boolean(!prev && sourceRunId)
      if(!frozenPolicy && !boundSourceRun) {
        const workflowSource=s.get('workflow.source.'+task.id)
        if(typeof workflowSource?.runId==='string' && workflowSource.runId && typeof workflowSource.taskId==='string' &&
          (!task.sourceTaskId || workflowSource.taskId===task.sourceTaskId)) {
          const sourceRun=s.db.prepare('SELECT id FROM runs WHERE id=? AND taskId=?').get(workflowSource.runId,workflowSource.taskId)
          if(sourceRun) {
            boundSourceRun=true
            frozenPolicy=s.run(String(sourceRun.id)).deliveryPolicy ?? undefined
          }
        }
      }
      if(!frozenPolicy && !boundSourceRun && task.sourceTaskId) frozenPolicy=s.latestDeliveryPolicy(task.sourceTaskId) ?? undefined
      const existingFlow={
        hasRoleSteps:readTaskWorkflow(task.workflow).some(step=>step.moduleId==='review' || step.moduleId==='git'),
        inRework:!!(task.sourceTaskId || task.status==='changes_requested' || acceptancePlan(s,task.id) ||
          s.get('assurance.repairs.'+task.id,[]).length || s.hasDeliveryFlowHistory(task.id)),
        frozenPolicy
      }
      // A declared first-run workflow is not missing historical evidence.
      // Seed its actual floor before locking the preselected role steps.
      const initial={projectDefault:policy.deliveryMode, taskOverride:task.deliveryMode,
        projectPolicyRevision:policy.revision,emergencyRevocation:policy.emergencyRevocation}
      if(existingFlow.hasRoleSteps&&!existingFlow.inRework&&!prior&&!prev&&!resume&&
        !boundSourceRun&&!existingFlow.frozenPolicy)
        existingFlow.frozenPolicy=resolveEffectiveDeliveryPolicy(initial)
      let deliveryPolicy=resolveEffectiveDeliveryPolicy({...initial,existingFlow})
      // 共享、只读和角色执行没有普通 Worker 的快速代码交付资格。
      if(deliveryPolicy.mode==='fast') {
        const reasons:string[]=[]
        if(requested.mode==='shared-readonly') reasons.push('shared_readonly_fast_disallowed')
        if(profile.permissionMode==='read-only') reasons.push('readonly_profile_fast_disallowed')
        if(task.kind!=='worker') reasons.push('non_worker_fast_disallowed')
        if(reasons.length) {
          const {steps}=resolveEffectiveDeliveryPolicy({
            projectDefault:'standard',projectPolicyRevision:deliveryPolicy.projectPolicyRevision
          })
          deliveryPolicy=Object.freeze({
            ...deliveryPolicy,mode:'standard',source:'escalated',steps,
            escalationReasons:Object.freeze([...deliveryPolicy.escalationReasons,...reasons])
          })
        }
      }
      if(!resume) s.db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run(attemptId,t.id,prior?.id??null,at)
      s.db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt,resumedFrom,isolation,isolationSource,isolationReason,isolationBase,deliveryPolicy,sessionId) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(runId,t.id,attemptId,'starting',JSON.stringify(profile),at,at,resume?.id??null,
          requested.mode,requested.source,null,resume?.isolationBase??resume?.base??null,JSON.stringify(deliveryPolicy),reviewSession?.sessionId??null)
      if(role) registerRoleReview(s,{...role,childRunId:runId,profileId:profile.id})
      s.db.prepare("UPDATE tasks SET status='running',requested=0,updatedAt=? WHERE id=?").run(at,t.id)
      if(costLedger) s.set('costBudgetLedger',costLedger.toJSON())
      if(managedSupervisor) supervisorLifecycleId=this.supervisor.reserveRun(t.id,runId,resume?.id??null)
      s.event('run.starting',resume?'正在恢复原会话':'正在创建独立执行',t.id,runId,
        {profileId:profile.id,attemptId,resumedFrom:resume?.id??null,isolation:requested.mode,isolationSource:requested.source,
          deliveryMode:deliveryPolicy.mode,policySource:deliveryPolicy.source,policyVersion:deliveryPolicy.policyVersion,
          projectPolicyRevision:deliveryPolicy.projectPolicyRevision,...(deliveryPolicy.blocked?{policyBlocked:true}:{})})
      return prior
    })
    s.afterCommit(()=>{
      if(costLedger) this.costBudget=costLedger
      else this.pendingCost.set(runId,costBase)
      const inheritedSessionId=resume?.sessionId??reviewSession?.sessionId
      if(inheritedSessionId) this.inheritedSessions.set(runId,inheritedSessionId)
      const worker:Live={taskId:t.id,runId,supervisorLifecycleId,managedSupervisor,
        controller:new AbortController(),controls:{},stopping:false,answering:new Set()}
      this.live.set(runId,worker)
      this.localWatchdog.sync()
      void this.execute(t,worker,attemptId,profile,old,resume,inherited,reviewSession)
    })
    return runId
  }
  private async execute(t:any,w:Live,attempt:string,profile:Profile,old:any,resume?:any,inherited?:{start:string,base:string},reviewSession?:ReviewSession) {
    const s=this.store
    const timer=profile.timeoutMs>0?setTimeout(()=>{
      w.timedOut=true
      w.controller.abort(Error('达到执行配置时限'))
    },profile.timeoutMs):undefined
    try {
      if(this.enabled()[profile.adapter]===false) throw new Error('执行插件已被关闭')
      const adapter=await this.registry.load(profile.adapter)
      w.controller.signal.throwIfAborted()
      const policy=runtimePolicy(s)
      const requested=resume
        ? (isSharedReadonly(resume)
          ? {mode:'shared-readonly' as const,source:resume.isolationSource||'旧记录'}
          : {mode:'worktree' as const,source:resume.isolationSource||'旧记录'})
        : requestedIsolation(policy,profile)
      let isolation:'worktree'|'shared-readonly'=requested.mode
      const isolationSource=requested.source
      let isolationReason=''
      let target
      if(resume) {
        if(isolation==='shared-readonly' && !adapterAllowsSharedReadonly(profile.adapter)) {
          throw new Error('ACP 适配器不提供 OS 级可验证只读沙箱隔离，不能在共享项目根续跑，请返工后改用独立工作树执行')
        }
        target=resume
        if(isolation==='shared-readonly') {
          assertSharedReadonlyBaseline(s.root,{...resume,cwd:target.cwd,base:target.base,branch:target.branch,
            isolationBase:target.isolationBase??target.base})
        }
      } else if(requested.mode==='shared-readonly') {
        let capabilities:string[]=[]
        if(adapterAllowsSharedReadonly(profile.adapter)) {
          try {
            const probed=await adapter.probe(profile)
            capabilities=Array.isArray(probed?.capabilities)?probed.capabilities:[]
          } catch { /* 无法确认 read-only 声明时降级到独立工作树。 */ }
        }
        const derived=!!t.sourceTaskId || !!s.get('workflow.source.'+t.id) || !!s.get('workflow.base.'+t.id) ||
          !!s.db.prepare("SELECT 1 FROM transitions WHERE targetTaskId=? AND mode='fork'").get(t.id)
        // 显式配置了角色步骤的普通 Worker 需要真实改动和逐级验收，不能用共享只读跳过流程。
        const steps=taskDetails(s,t).workflow.length
        const checked=checkSharedReadonly({root:s.root,taskKind:t.kind||'worker',profile,capabilities,
          inherited:!!inherited,derived,steps,old})
        if(checked.ok) {
          target={cwd:s.root,base:checked.baseline.head,branch:checked.baseline.branch,target:checked.baseline.branch}
        } else {
          isolation='worktree';isolationReason=checked.reason
        }
      }
      if(!target) {
        if(!inherited && old?.cwd && !isSharedReadonly(old)) {
          const prior=review(s.root,old)
          const tree=git(old.cwd,['rev-parse','HEAD^{tree}'])
          const start=prior.tree===tree?prior.head:git(old.cwd,['commit-tree',prior.tree,'-p',prior.head,'-m','保存任务接力工作树 '+t.id])
          inherited={start,base:old.base}
        }
        const started=Date.now()
        try {
          target=await checkoutAsync(s.root,attempt,inherited,{signal:w.controller.signal})
        } catch(error) {
          const details=error instanceof CheckoutError?error.details:null
          const message=(error as Error).message||'Git 执行失败'
          s.event('run.checkout.failed','Git 工作树检出未完成：'+message,t.id,w.runId,{
            cwd:details?.cwd??path.join(s.root,'.ao','worktrees',attempt),
            branch:details?.branch??'ao/'+attempt.toLowerCase(),
            base:details?.base??inherited?.base??null,
            start:details?.start??inherited?.start??null,
            elapsedMs:details?.elapsedMs??Date.now()-started,
            aborted:w.controller.signal.aborted,
            timedOut:Boolean(w.timedOut),
            reason:w.controller.signal.aborted?String((w.controller.signal.reason as any)?.message??w.controller.signal.reason??''):'',
            stderr:details?.stderr??''
          })
          throw error
        }
        const elapsedMs=Date.now()-started
        s.event('run.checkout','Git 工作树已检出',t.id,w.runId,{cwd:target.cwd,branch:target.branch,base:target.base,elapsedMs})
        w.controller.signal.throwIfAborted()
      }
      // Git 交付根固定在 target.cwd（独立工作树根）；Harness 实际目录可来自
      // 执行配置的相对子目录。续聊必须沿用原 Run 记录，而不是当前配置。
      const workdir=resume?resolveRecordedExecutionWorkdir(target.cwd,target.workdir)
        :resolveExecutionWorkdir(target.cwd,profile.workdir)
      const isolationBase=target.base??''
      const managed=w.managedSupervisor
      s.transaction(()=>{
        s.db.prepare("UPDATE runs SET cwd=?,workdir=?,base=?,branch=?,target=?,isolation=?,isolationSource=?,isolationReason=?,isolationBase=?,status='running',sessionId=?,updatedAt=? WHERE id=?")
          .run(target.cwd,workdir,target.base,target.branch,target.target,isolation,isolationSource,
            isolationReason||null,isolationBase,managed?null:resume?.sessionId??reviewSession?.sessionId??null,now(),w.runId)
        if(managed && resume?.sessionId) this.supervisor.observeSession(t.id,w.runId,w.supervisorLifecycleId,resume.sessionId,'inherited')
        this.supervisor.taskChanged(t.id,w.runId,true)
      })
      s.event('run.isolation',isolation==='shared-readonly'
        ? '本次执行使用共享只读项目根，不创建独立工作树'
        : isolationReason?'共享只读条件不满足，已降级为独立工作树':'本次执行使用独立 Git 工作树',
        t.id,w.runId,{isolation,source:isolationSource,reason:isolationReason||null,base:isolationBase})
      const extra=s.get('followup.'+t.id,'')
      const sameTaskOld=old?.taskId===t.id?old:null
      const brief=buildProjectBrief({cwd:target.cwd,projectRoot:s.root,plan:milestoneBrief(s.root,s.milestoneState().ownership),
        previousCwd:sameTaskOld?.cwd||undefined,previousRef:sameTaskOld?.base,
        relatedTasks:relatedTaskBriefs(s.tasks(),t.id),includeIndex:false})
      const makePrompt=(taskPrompt:string)=>buildWorkerPrompt({mode:resume?'resume':'new',rolePrompt:profile.role?.prompt,
        adapter:profile.adapter,profileId:profile.id,model:profile.model,
        task:{id:t.id,title:t.title,prompt:taskPrompt,acceptance:t.acceptance},cwd:workdir,worktree:target.cwd,isolation,brief,extra,
        previousResult:old&&!resume?[old.result,old.error].filter(Boolean).join('\n'):undefined,
        hasResumableSession:Boolean(resume?.sessionId)})
      w.controller.signal.throwIfAborted()
      s.event('run.started','Worker 已启动',t.id,w.runId,{cwd:target.cwd,workdir,branch:target.branch,adapter:profile.adapter,
        isolation,isolationSource,isolationReason:isolationReason||null,isolationBase})
      let sessionReady=false, managedToolGrant:number|null=null
      const hasManagedTools=managed && !!w.supervisorLifecycleId && ['codex','dsh'].includes(profile.adapter)
      const runWorker=(prompt:string,sessionId?:string)=>adapter.run({
        cwd:workdir,worktree:target.cwd,prompt,profile,sessionId,signal:w.controller.signal,
        ...(profile.adapter==='acp' ? {isReadOnly:()=>this.withProjectPermissions(profile).permissionMode==='read-only'} : {}),
        ...(hasManagedTools
          ? {managedBaton:(nativeId:string,callId:string,name:string,args:Record<string,string>)=>
              this.managedTool(w,profile,managedToolGrant,nativeId,callId,name,args)} : {}),
        emit:ev=>{
          if(ev.type==='session') sessionReady=true
          this.activity(w,ev)
          if(hasManagedTools && managedToolGrant===null && ev.type==='session' && ev.sessionId) {
            try {managedToolGrant=this.supervisor.assertManagedTool(w.taskId,w.runId,w.supervisorLifecycleId,profile.adapter,ev.sessionId)}
            catch { /* An unbound or stale session receives no tool grant. */ }
          }
        },
        bind:controls=>{w.controls=controls}
      })
      let result
      try {
        result=await runWorker(makePrompt(reviewSession?.prompt??t.prompt),resume?.sessionId??reviewSession?.sessionId)
      } catch(error) {
        // Codex and OpenCodex emit session immediately before sending turn/start.
        // A lost turn/start response can still mean the old thread received the prompt.
        if(!reviewSession || sessionReady || s.run(w.runId).nativeTurnId || w.stopping || w.controller.signal.aborted)
          throw error
        s.transaction(()=>{
          s.set('workflow.reviewSession.'+t.id,null)
          s.db.prepare('UPDATE runs SET sessionId=NULL,updatedAt=? WHERE id=?').run(now(),w.runId)
          s.event('quality.review.session_fallback','复审原生会话未能恢复，在当前快照启动新会话',
            t.id,w.runId,{reason:redact((error as Error)?.message||String(error))})
        })
        this.inheritedSessions.delete(w.runId)
        w.controls={}
        result=await runWorker(makePrompt(t.prompt))
      }
      w.controller.signal.throwIfAborted()
      const rawText=nonempty(result.text,'Worker 的最终结果')
      const storedText=t.kind==='review'||t.kind==='git'?sanitizeReviewResultForStorage(rawText):undefined
      const text=storedText===undefined?redact(rawText):decodeReviewResult(storedText)
      const sessionId=result.sessionId && redactSupervisorCredential(result.sessionId)
      this.telemetry.releaseRun(w.runId,null)
      s.transaction(()=>{
        if(managed && sessionId) this.supervisor.observeSession(t.id,w.runId,w.supervisorLifecycleId,sessionId,'formal')
        s.db.prepare("UPDATE runs SET status='succeeded',sessionId=COALESCE(?,sessionId),result=?,updatedAt=? WHERE id=?")
          .run(managed?null:sessionId??null,text,now(),w.runId)
        if(storedText!==undefined) s.set('workflow.reviewResultStored.'+w.runId,{hash:reviewResultHash(text),stored:storedText})
        s.markTask(t.id,'review')
        this.supervisor.taskChanged(t.id,w.runId,true)
        s.event('task.review','Worker 已结束，等待总控验收',t.id,w.runId)
        if(isolation!=='shared-readonly') this.documentEvent(t,w.runId,'task.review',text.slice(-8000))
      })
    } catch(err) {
      const e=(w.timedOut?Object.assign(Error('达到执行配置时限'),{code:'TIMEOUT'}):err) as Error & {code?:string,
        failureKind?:string,retryable?:boolean}
      const cancelled=w.controller.signal.aborted&&!w.timedOut, blocked=['QUOTA','RATE_LIMIT'].includes(e.code??'')
      const message=redact(e?.message||String(err))
      const failure={code:e.code??null,failureKind:e.failureKind??null,retryable:e.retryable??null}
      this.telemetry.releaseRun(w.runId,null)
      s.transaction(()=>{
        s.db.prepare('UPDATE runs SET status=?,error=?,updatedAt=? WHERE id=?')
          .run(cancelled?'cancelled':blocked?'quota_blocked':'failed',message,now(),w.runId)
        s.markTask(t.id,cancelled?'cancelled':blocked?'blocked':'failed')
        this.supervisor.taskChanged(t.id,w.runId,true)
        s.event(cancelled?'run.cancelled':blocked?'quota.blocked':'run.failed',message,t.id,w.runId,failure)
        if(s.run(w.runId).isolation!=='shared-readonly') this.documentEvent(t,w.runId,
          cancelled?'run.cancelled':blocked?'quota.blocked':'run.failed',message)
        if(!cancelled) this.queueRetry(t.id,w.runId,profile.id,e.code,e.failureKind,e.retryable)
      })
    } finally {
      clearTimeout(timer)
      this.telemetry.releaseRun(w.runId,null)
      const pendingCost=this.pendingCost.get(w.runId)
      try {
        if(pendingCost) {
          this.commitCost(ledger=>{
            ledger.beginRun({...pendingCost,measurement:{kind:'unknown',reason:'本轮没有收到 DSH 费用报告，金额未知'}})
            ledger.finishRun(pendingCost.projectId,w.runId)
          })
          this.pendingCost.delete(w.runId)
        } else if(this.costBudget.state.runs[w.runId]) {
          this.commitCost(ledger=>ledger.finishRun(ledger.state.projectId,w.runId))
        }
      } catch(error) {
        s.event('cost.error','费用台账收尾失败：'+redact((error as Error).message),t.id,w.runId)
      }
      this.inheritedSessions.delete(w.runId)
      s.expireRequests(w.runId,t.id,'本次执行已结束')
      // Keep the completed Run lease through B2 so observers still see role/quality
      // receipts when it finishes. It no longer owns a cancellable Worker process.
      w.finalizing=true
      const signal=this.workflowAbort.signal
      try {
        const afterRun=async(active:AbortSignal)=>{
          const pending=this.transitions.forTask(t.id)
          if(pending?.fromRunId===w.runId && !['completed','failed','cancelled'].includes(pending.status)){
            this.live.delete(w.runId) // Native continuation may need the same execution slot.
            await this.transitions.onRunFinished(w.runId)
          }
          this.assertWorkflowActive(active)
          if(s.task(t.id).status==='review' && s.latest(t.id).id===w.runId) {
            await this.workflow.onReviewAsync(t.id,active)
            this.assertWorkflowActive(active)
            if(['review','git'].includes(t.kind) && s.run(w.runId).status==='succeeded' &&
              await this.collectRoleVerdict(t.id,w.runId,active)==='advancing')return
          }
          this.assertWorkflowActive(active)
          const workflowSource=s.get('workflow.source.'+t.id)
          if(workflowSource) this.workflow.synchronize(workflowSource.taskId)
        }
        if(!this.draining){
          try {await this.trackWorkflow(afterRun)}
          catch(e){this.noteWorkflowFailure(e,t.id,w.runId,signal)}
          if(!signal.aborted && s.db.isOpen && s.latest(t.id).id===w.runId) await this.tryAutoQuality(t.id,'worker')
        }
      } finally {
        this.live.delete(w.runId)
        if(!this.live.size) this.stopTelemetryTimer()
        if(s.db.isOpen){this.localWatchdog.sync();this.schedule()}
        this.closeIfIdle()
      }
    }
  }
  private refreshAfterAnswer(w:Live) {
    if(w.stopping || this.live.get(w.runId)!==w) return
    this.store.transaction(()=>{
      const changed=this.store.db.prepare(`UPDATE runs SET status='running',updatedAt=? WHERE id=? AND status='waiting_user'
        AND NOT EXISTS (SELECT 1 FROM requests WHERE runId=?)`).run(now(),w.runId,w.runId)
      if(changed.changes) this.supervisor.taskChanged(w.taskId,w.runId,true)
    })
  }
  flushTelemetry() { this.telemetry.flushAll() }
  private armTelemetryTimer() {
    if(this.telemetryTimer) return
    this.telemetryTimer=setInterval(()=>{
      if(!this.store.db.isOpen) {this.stopTelemetryTimer();return}
      try { this.telemetry.flushDue() }
      catch(error) { console.error(redact((error as Error).message)) }
    },150)
    this.telemetryTimer.unref?.()
  }
  private stopTelemetryTimer() {
    clearInterval(this.telemetryTimer)
    this.telemetryTimer=undefined
  }
  private activity(w:Live,ev:AdapterEvent) {
    const s=this.store
    if(!this.live.has(w.runId)) return
    // Adapter metadata also reaches requests, team tasks and usage without Store.event.
    ev={...ev,sessionId:ev.sessionId && redactSupervisorCredential(ev.sessionId),
      data:ev.data && JSON.parse(redactSupervisorCredential(JSON.stringify(ev.data)))}
    if(ev.type==='activity') w.activity={message:redact(redactUrlUserinfo(ev.message)).slice(0,180),at:now()}
    const managed=w.managedSupervisor
    const hasTurn=ev.data?.nativeTurnId!=null
    if(hasTurn||ev.type==='session') this.telemetry.flush({runId:w.runId})
    if(managed && !w.stopping && (ev.sessionId || typeof ev.data?.nativeTurnId==='string')) s.transaction(()=>{
      if(ev.sessionId) this.supervisor.observeSession(w.taskId,w.runId,w.supervisorLifecycleId,ev.sessionId,
        ev.type==='session'?'formal':'candidate')
      if(typeof ev.data?.nativeTurnId==='string') {
        const run=s.run(w.runId)
        if(!ev.sessionId || run.sessionId===ev.sessionId)
          s.db.prepare('UPDATE runs SET nativeTurnId=? WHERE id=?').run(ev.data.nativeTurnId,w.runId)
      }
    })
    if(!managed && typeof ev.data?.nativeTurnId==='string')
      s.db.prepare('UPDATE runs SET nativeTurnId=? WHERE id=?').run(ev.data.nativeTurnId,w.runId)
    if(ev.sessionId && !managed) s.db.prepare('UPDATE runs SET sessionId=?,updatedAt=? WHERE id=?').run(ev.sessionId,now(),w.runId)
    else s.db.prepare('UPDATE runs SET updatedAt=? WHERE id=?').run(now(),w.runId)
    if(ev.data?.resolvedRequestId!=null) {
      s.db.prepare('DELETE FROM requests WHERE runId=? AND id=?').run(w.runId,String(ev.data.resolvedRequestId))
      this.refreshAfterAnswer(w)
    }
    if((ev.type==='approval'||ev.type==='user_input') && !w.stopping) s.transaction(()=>{
      s.markRun(w.runId,'waiting_user')
      this.supervisor.taskChanged(w.taskId,w.runId,true)
      const key=ev.data?.requestId??ev.data?.id
      if(key!=null) s.db.prepare('INSERT OR REPLACE INTO requests VALUES(?,?,?)').run(w.runId,String(key),JSON.stringify({...ev.data,kind:ev.type,requestId:String(key),question:redact(ev.message)}))
    })
    const team=ev.data?.nativeTeamTask
    if(team && typeof team.id==='string' && Number.isSafeInteger(team.revision)) {
      s.db.prepare('INSERT INTO teamTasks VALUES(?,?,?,?) ON CONFLICT(runId,id) DO UPDATE SET revision=excluded.revision,data=excluded.data WHERE excluded.revision>teamTasks.revision')
        .run(w.runId,team.id,team.revision,JSON.stringify(team))
    }
    if(ev.data?.bridge) s.set('bridge',ev.data.bridge)
    const codexQuotaUpdate=ev.type==='quota' && ev.message==='Codex rate limit update'
    let quotaCrossed=false, quotaExhaustionCrossed=false, feeChanged=false
    if(ev.type==='usage'||ev.type==='quota') {
      const key=ev.type, current=s.run(w.runId).profile, profile=current.id
      // OpenCodex quota belongs to the Codex account behind the reused app server; it must not affect the DS run.
      if(ev.type==='quota' && current.adapter==='opencodex') return
      const existing=s.get(key,{})
      s.set(key,{...existing,[profile]:{...ev.data,message:redact(ev.message),at:now()}})
      if(ev.type==='quota') {
        const policy=runtimePolicy(s)
        const prior=w.lastQuota??existing[profile]
        const warning=quotaWarning(ev.data,policy.lowQuotaPercent)
        quotaCrossed=prior!=null&&quotaWarning(prior,policy.lowQuotaPercent)!==warning
        w.lastQuota=ev.data??{}
        if(policy.monitorQuota && warning) {
          const last=s.get('quota.warning.'+profile,0)
          if(Date.now()-last>=policy.quotaIntervalMs) {
            s.set('quota.warning.'+profile,Date.now())
            this.telemetry.flush({runId:w.runId})
            s.event('quota.warning','执行配置额度低于项目阈值',w.taskId,w.runId,{profileId:profile,threshold:policy.lowQuotaPercent})
          }
        }
        if(codexQuotaUpdate) {
          // The native adapter reports the start of a new window as a later Unix timestamp.
          const resetAt=ev.data?.resetsAt, previousReset=prior?.resetsAt
          const resetAdvanced=Number.isFinite(resetAt)&&Number.isFinite(previousReset)&&resetAt>previousReset
          const prevExhausted=(prior?.usedPercent??0)>=100, nextExhausted=(ev.data?.usedPercent??0)>=100
          quotaExhaustionCrossed=prevExhausted!==nextExhausted
          if(!quotaCrossed&&!quotaExhaustionCrossed&&!resetAdvanced) return
        }
      }
      if(ev.type==='usage') {
        this.recordCostUsage(w,ev)
        const {amount,currency,source}=ev.data??{}
        if(typeof amount==='number'&&typeof currency==='string'&&typeof source==='string') {
          const prior=w.lastFee
          feeChanged=prior?.amount!==amount||prior.currency!==currency||prior.source!==source
          if(feeChanged) w.lastFee={amount,currency,source}
        }
      }
      if(ev.type==='usage' && ev.message==='Codex token usage') return
    }
    // Core preserves every explicit turn and tracks project quota thresholds and
    // cumulative fees across all events, including rows written directly here.
    if(hasTurn||quotaExhaustionCrossed||(quotaCrossed&&!codexQuotaUpdate)||feeChanged) {
      this.telemetry.flush({runId:w.runId})
      s.event(ev.type,ev.message,w.taskId,w.runId,ev.data)
      return
    }
    this.telemetry.push({type:ev.type,message:ev.message,taskId:w.taskId,runId:w.runId,sessionId:ev.sessionId,data:ev.data})
    // A project threshold can differ from the coalescer's default thresholds.
    if(codexQuotaUpdate) this.telemetry.flush({runId:w.runId})
    else this.armTelemetryTimer()
  }
  private async followNative(p:any,authorize?:()=>void) {
    const s=this.store, original=s.run(nonempty(p.id,'原生执行 ID'))
    const control=this.supervisor.taskTarget(original.taskId)
    this.supervisor.assertCanSchedule(original.taskId)
    const harness=original.profile?.adapter
    const adapter=this.enabled()[harness] ? await this.registry.load(harness) : undefined
    return s.transaction(()=>{
      authorize?.()
      if(!this.supervisor.sameTarget(control,this.supervisor.taskTarget(original.taskId))) throw Error('总控执行控制权已变化')
      this.supervisor.assertCanSchedule(original.taskId)
      if(!adapter?.readCompletedNativeTurn) throw Error('此 Harness 未提供原生交付读取能力')
      const run=s.run(original.id), task=s.task(original.taskId), latestRunId=s.latest(task.id).id
      const prior=s.get('nativeFollow.'+task.id)
      if(task.status==='external' && prior?.sourceRunId===run.id && prior.latestRunId===latestRunId &&
        (task.followRunId==null || task.followRunId===run.id) && this.supervisor.isFollowingRun(task.id,run.id)) return task
      if(!Number.isSafeInteger(p.expectedRevision)) throw Error('请刷新工单，确认跟进哪次原生执行')
      this.checkRevision(task,p.expectedRevision)
      if(!['blocked','failed','cancelled','paused','queued','external'].includes(task.status) || task.requested ||
        [...this.live.values()].some(w=>w.taskId===task.id)) throw Error('请先收尾当前执行再选择原生会话')
      if(!run.sessionId || !run.cwd || run.profile?.adapter!==harness ||
        !['lost','quota_blocked','failed'].includes(run.status)) throw Error('所选执行没有可跟进的原生会话')
      this.supervisor.assertCanFollowRun(task.id,run)
      s.set('nativeFollow.'+task.id,{sourceRunId:run.id,latestRunId})
      const legacyFollow=Object.hasOwn(task,'followRunId')
      s.db.prepare("UPDATE tasks SET status='external',profileId=?,requested=0,updatedAt=?" +
        (legacyFollow?',followRunId=?':'')+' WHERE id=?')
        .run(run.profile.id,now(),...(legacyFollow?[run.id]:[]),task.id)
      this.supervisor.selectRun(task.id,run.id)
      s.event('native.follow','已选择原生会话继续办理，等待同步交付',task.id,run.id,{previousStatus:task.status})
      return s.task(task.id)
    })
  }
  private async syncNativeResult(runId:string,authorize?:()=>void) {
    const s=this.store, original=s.run(runId), task=s.task(original.taskId)
    const control=this.supervisor.taskTarget(task.id)
    const operation='native-sync:'+runId
    const previous=()=>s.db.prepare('SELECT result FROM operations WHERE id=?').get(operation)
    this.supervisor.assertCanSchedule(task.id)
    const earlier=previous()
    if(earlier) return s.run(String(earlier.result))
    const canSync=()=>{
      const latest=s.latest(task.id).id, state=s.task(task.id), follow=s.get('nativeFollow.'+task.id)
      const selected=state.status==='external' && follow?.sourceRunId===runId && follow.latestRunId===latest &&
        (state.followRunId==null || state.followRunId===runId) && this.supervisor.isFollowingRun(task.id,runId)
      return !state.requested && (selected || (latest===runId && ['blocked','failed'].includes(state.status))) &&
        ['quota_blocked','failed','lost'].includes(original.status) && original.sessionId && original.cwd
    }
    if(!canSync()) throw Error('请选择工单最近一次受阻或失联的执行')
    if(!this.enabled()[original.profile.adapter]) throw Error('对应的执行适配器已关闭')
    const adapter=await this.registry.load(original.profile.adapter)
    if(!adapter.readCompletedNativeTurn) throw Error('此 Harness 未提供原生交付读取能力')
    const executionCwd=resolveRecordedExecutionWorkdir(original.cwd,original.workdir)
    authorize?.()
    let nativeTurnId=original.nativeTurnId
    if(!nativeTurnId?.trim() && original.resumedFrom) {
      const ancestor=s.db.prepare('SELECT resumedFrom,nativeTurnId FROM runs WHERE id=? AND taskId=? AND sessionId=?')
      const seen=new Set<string>([runId])
      let ancestorId:string|null=original.resumedFrom
      while(ancestorId && !seen.has(ancestorId)) {
        seen.add(ancestorId)
        const row=ancestor.get(ancestorId,original.taskId,original.sessionId) as
          {resumedFrom:string|null,nativeTurnId:string|null}|undefined
        if(!row) break
        if(row.nativeTurnId?.trim()) {
          nativeTurnId=row.nativeTurnId
          break
        }
        ancestorId=row.resumedFrom
      }
    }
    const result=await adapter.readCompletedNativeTurn({...original,cwd:executionCwd,worktree:original.cwd,nativeTurnId,active:false},s.root)
    const text=redact(nonempty(result.text,'原生最终回答')), turnId=redactSupervisorCredential(nonempty(result.turnId,'原生回合 ID'))
    const recovered=s.transaction(()=>{
      authorize?.()
      this.supervisor.assertCanSchedule(task.id)
      const receipt=previous()
      if(receipt) return s.run(String(receipt.result))
      if(!canSync() || !this.enabled()[original.profile.adapter] || s.task(task.id).revision!==task.revision ||
        !this.supervisor.sameTarget(control,this.supervisor.taskTarget(task.id))) {
        throw Error('读取期间工单或执行配置已变化，请刷新后重试')
      }
      const newId=id('R'), at=now()
      s.db.prepare(`INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,workdir,branch,base,target,isolation,isolationSource,isolationReason,isolationBase,deliveryPolicy,result,startedAt,updatedAt,resumedFrom,nativeTurnId)
        SELECT ?,taskId,attemptId,'succeeded',profile,sessionId,cwd,workdir,branch,base,target,isolation,isolationSource,isolationReason,isolationBase,deliveryPolicy,?,?,?,?,? FROM runs WHERE id=?`)
        .run(newId,text,at,at,runId,turnId,runId)
      s.db.prepare('INSERT INTO operations(id,result) VALUES(?,?)').run(operation,newId)
      s.markTask(task.id,'review')
      if(this.supervisor.ownsTask(task.id))
        s.db.prepare('UPDATE runs SET inheritedSessionId=sessionId WHERE id=?').run(newId)
      this.supervisor.selectRun(task.id,newId,true)
      s.event('run.synced','已取回原生会话中手动继续的交付',task.id,newId,{sourceRunId:runId,turnId,completedAt:result.completedAt})
      s.event('task.review','原生交付已取回，等待总控验收',task.id,newId)
      return s.run(newId)
    })
    if(!this.draining && s.task(task.id).status==='review') {
      const signal=this.workflowAbort.signal
      try {
        await this.trackWorkflow(async active=>{
          if(s.latest(task.id).id!==recovered.id || s.task(task.id).status!=='review')return
          await this.workflow.onReviewAsync(task.id,active)
          this.assertWorkflowActive(active)
          if(['review','git'].includes(task.kind)) await this.collectRoleVerdict(task.id,recovered.id,active)
          this.assertWorkflowActive(active)
          if(s.latest(task.id).id===recovered.id)await this.tryAutoQuality(task.id,'native')
        })
      } catch(e){this.noteWorkflowFailure(e,task.id,recovered.id,signal)}
    }
    return recovered
  }
  private cancel(key:string,internalStop=false,runId?:string|null) {
    const s=this.store,t=s.task(key)
    const w=[...this.live.values()].find(v=>v.taskId===key && !v.finalizing)
    if(w && runId!==undefined && w.runId!==runId) throw Error('总控执行控制权已变化')
    return s.transaction(()=>{
      if(w) {
        s.markRun(w.runId,'stopping')
        this.supervisor.taskChanged(key,w.runId,internalStop ? 'handoff-stop' : false)
      } else if(!finalTasks.has(t.status)) {
        s.db.prepare("UPDATE tasks SET status='cancelled',requested=0,updatedAt=? WHERE id=?").run(now(),key)
        this.supervisor.taskChanged(key)
        s.event('task.cancelled','已取消任务',key)
      } else if (!internalStop && t.status==='cancelled') this.supervisor.taskChanged(key)
      s.afterCommit(()=>{
        if(w) {
          try { this.telemetry.releaseRun(w.runId,null) }
          finally {
            w.stopping=true
            w.controller.abort(new Error('已请求停止当前 Worker'))
          }
        }
        if(!internalStop) void this.transitions.onTaskCancelled(key).catch(e=>s.event('handoff.failed',e.message,key))
        this.closeIfIdle()
      })
      return s.task(key)
    })
  }
  private pause(key:string) {
    const s=this.store,t=s.task(key)
    if(!['queued','waiting','failed','blocked'].includes(t.status)) throw new Error('只可暂停等待派发或受阻的任务')
    return s.transaction(()=>{
      s.db.prepare("UPDATE tasks SET status='paused',requested=0,updatedAt=? WHERE id=?").run(now(),key)
      this.supervisor.taskChanged(key)
      s.event('task.paused','已暂停派发',key)
      return s.task(key)
    })
  }
  private resume(key:string,text?:string,fromRunId?:string) {
    const s=this.store,t=s.task(key),r=fromRunId?s.run(fromRunId):s.latest(key)
    if(r.taskId!==key)throw new Error('这次执行属于其他工单')
    if([...this.live.values()].some(w=>w.taskId===key))throw new Error('此工单仍有运行中的 Worker')
    if(this.draining||!this.hasCapacity({...r.profile,maxConcurrency:this.profile(r.profile.id).maxConcurrency})) throw new Error('调度正在收尾或并发名额已满')
    if(!['failed','blocked','review','cancelled','paused'].includes(t.status)||!['lost','failed','cancelled','succeeded','quota_blocked'].includes(r.status)||!r.sessionId||!r.cwd) throw new Error('没有可恢复的空闲会话')
    if(r.profile.id!==t.profileId && !fromRunId) throw new Error('请选择要恢复的原始执行')
    if(this.enabled()[r.profile.adapter]===false)throw new Error('对应的执行适配器已关闭')
    if(isSharedReadonly(r)) assertSharedReadonlyBaseline(s.root,r)
    return s.transaction(()=>{
      s.set('followup.'+key,text||'')
      this.start(t,r)
      return s.task(key)
    })
  }
  private async accept(p:any,authorize?:()=>void,beginAcceptance?:()=>void,detachAdvancement=false,automaticCheck?:()=>void) {
    authorize?.()
    const s=this.store
    let t=s.task(p.id)
    const stale=this.checkTaskTarget(t,p)
    if(stale) return stale
    const r=s.latest(t.id)
    const source=s.get('workflow.source.'+t.id)
    const fork=forkOrigin(s,t.id)
    const publishesProject=!source && !isSharedReadonly(r) &&
      isProjectPublicationTask(t,fork?.taskId===t.sourceTaskId?fork?.base:undefined)
    if(t.status==='done') {
      const row=publishesProject?s.db.prepare("SELECT operationId FROM publish_operations WHERE taskId=? AND taskRevision=? "
        +"AND runId=? AND sqlResult IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(t.id,t.revision-1,r.id):null
      if(row) {
        const recorded=this.publisher.inspectOperation(String(row.operationId))
        if(!recorded)throw Error('找不到已落账的发布记录，请核对持久回执')
        if(p.revision!==undefined && p.revision!==recorded.sourceHead+'/'+recorded.sourceTree)
          throw Error('已验收的交付版本不匹配，请重新查看差异')
        beginAcceptance?.()
        if(recorded.stage==='sql_recorded')
          throw Error('验收已落账但发布回执待核验（'+recorded.operationId+'），请稍后重试，勿重发 Git')
        if(recorded.stage!=='cleaned'||!recorded.gitProof)throw Error(this.publicationError(recorded))
        if(this.publicationAcceptance(recorded)!=='accepted')throw Error('找不到匹配的工单验收回执，请重新核对')
        if(p.requestId!==undefined) {
          const key=this.explicitPublishRequestId(p.requestId)
          // A replay acknowledges this request ID only after the original
          // fingerprint is durably bound. No new grant or live target read.
          const bound=s.db.prepare('INSERT INTO publish_requests(requestId,fingerprint,operationId) VALUES(?,?,?) '
            +'ON CONFLICT(requestId) DO UPDATE SET operationId=excluded.operationId '
            +'WHERE publish_requests.fingerprint=excluded.fingerprint AND '
            +'(publish_requests.operationId IS NULL OR publish_requests.operationId=excluded.operationId)')
            .run(key,recorded.fingerprint,recorded.operationId)
          if(bound.changes!==1)throw Error('操作 ID 已用于其他发布，请刷新后重试')
        }
        return this.publicationResult(recorded)
      }
      return {task:t,commit:r.commitHash}
    }
    if(t.status!=='review'||r.status!=='succeeded') throw new Error('只能验收已成功返回的执行')
    const summary=nonempty(p.summary,'验收依据'), revision=nonempty(p.revision,'已审阅的差异版本')
    const parsed=publishesProject?publishRevision.exec(revision):null
    if(publishesProject && !parsed)throw Error('交付版本格式无效，请重新查看差异')
    if(parsed) {
      this.workflow.assertSourceAcceptable(t.id)
      const plan=acceptancePlan(s,t.id)
      if(fork) requireAcceptedOrigins(s,t.id)
      const auditKey=r.profile?.permissionMode==='read-only' && this.publicationNeedsReview(t,r)
        ?await this.readonlyAuditKey(t,r,revision):null
      this.checkAcceptanceEvidence(t,r,revision,plan,true,auditKey)
      const gate=mergeGate(s,t.id)
      if(gate.mergeHold)throw Error('用户禁止合入，请先显式解除限制')
      if(!gate.automatic&&!p.approval)throw Error('手工验收请确认当前版本及目标并提供 approval')
      const guard=()=>{
        authorize?.()
        automaticCheck?.()
        if(JSON.stringify(mergeGate(s,t.id))!==JSON.stringify(gate))throw Error('发布授权或合入限制已变化，请重新复核')
      }
      if(s.task(t.id).revision!==t.revision)throw Error('工单已变化，请重新复核')
      if(this.draining)throw Error('调度正在收尾')
      return this.trackPublication(()=>this.acceptPublished(t,r,plan,fork,auditKey,parsed[1],parsed[2],summary,p.requestId,guard,beginAcceptance,p.approval,automaticCheck))
    }
    if(this.draining)throw Error('调度正在收尾')
    const accepted=await this.trackPublication(()=>this.publisher.recordAcceptance(()=>{
      authorize?.()
      const currentRun=s.latest(t.id)
      if(this.immediateStop||s.task(t.id).revision!==t.revision||currentRun.id!==r.id||
        currentRun.status!==r.status||currentRun.commitHash!==r.commitHash||
        JSON.stringify(s.get('workflow.source.'+t.id))!==JSON.stringify(source)||
        JSON.stringify(forkOrigin(s,t.id))!==JSON.stringify(fork))
        throw Error('工单或执行已变化，请重新复核')
      return this.acceptUnpublished(t,r,source,fork,revision,summary,beginAcceptance)
    }))
    if(source && !this.draining) {
      const signal=this.workflowAbort.signal
      const advancement=this.trackWorkflow(async active=>{
        await this.workflow.onTaskAcceptedAsync(t.id,active)
        this.assertWorkflowActive(active)
        if(t.kind==='review'&&!acceptancePlan(s,source.taskId)?.integrate)
          await this.autoAccept(source.taskId,source.runId)
      }).catch(e=>this.noteWorkflowFailure(e,t.id,r.id,signal)).then(()=>{
        this.schedule();this.closeIfIdle();return accepted
      })
      if(!detachAdvancement)return advancement
      void advancement
    } else {this.schedule();this.closeIfIdle()}
    return accepted
  }
  private acceptUnpublished(t:ReturnType<Store['task']>,r:ReturnType<Store['latest']>,
    source:any,fork:ReturnType<typeof forkOrigin>,revision:string,summary:string,beginAcceptance?:()=>void) {
    const s=this.store
    this.workflow.assertSourceAcceptable(t.id)
    const plan=acceptancePlan(s,t.id)
    if(isSharedReadonly(r)) {
      if(t.kind!=='worker') throw new Error('共享只读只用于普通开发工单')
      if(plan) throw new Error('共享只读执行没有代码变更，请直接在工单验收')
      if(fork) throw new Error('共享只读执行不能作为派生工作树的来源')
      if(taskDetails(s,t).workflow.length) throw new Error('共享只读执行不运行角色流程；请返工后用独立工作树重新执行，或移除流程步骤')
      const checked=reviewSharedReadonly(s.root,r)
      if(checked.revision!==revision) throw new Error('共享只读基线或差异已变化，请重新复核')
      beginAcceptance?.()
      s.transaction(()=>{
        s.markTask(t.id,'done')
        s.event('task.accepted',summary,t.id,r.id,{changed:false,sharedReadonly:true,reviewedRevision:revision,
          isolation:'shared-readonly',isolationBase:r.isolationBase??r.base})
      })
      return {task:s.task(t.id),commit:null,merged:null,changed:false}
    }
    if(fork) requireAcceptedOrigins(s,t.id)
    const role=this.checkAcceptanceEvidence(t,r,revision,plan,false)
    // Only workflow children may proceed below. They update their parent's
    // isolated worktree, never the project target branch.
    if(!source)throw Error('缺少可信的发布或辅助工单来源，无法验收')
    const childView=role?review(s.root,r):null
    if(role && (role.decision!=='pass' || role.childRunId!==r.id || childView?.revision!==revision || childView.stat)) throw Error('只读角色需要明确通过结论和无改动的工作树')
    if(this.accepting) throw new Error('已有合并正在处理')
    this.accepting=true
    try {
      const title='['+t.id+'] '+t.title
      if(s.latest(source.taskId).id!==source.runId || s.task(source.taskId).status!=='review') throw Error('父工单执行已变化，请重新复核流程')
      if(t.kind==='review'||role) {
        const original=source.revision??taskDetails(s,s.task(source.taskId)).workflow.find((step:any)=>step.childTaskId===t.id)?.snapshot?.revision
        if(!original || review(s.root,s.run(source.runId)).revision!==original) throw Error('质量审查期间父工作树已变化，请重新复核该版本')
      }
      let result
      if(role && childView) {
        const start=s.get('workflow.base.'+t.id)?.start
        if(!start || start!==r.base || git(s.root,['rev-parse',start+'^{tree}'])!==childView.tree) throw Error('角色的只读快照与发起时不一致')
        result={commit:childView.head,merged:role.head,changed:false}
      } else {
        beginAcceptance?.()
        result=integrateWorkflowChild(s.root,s.run(source.runId),r,revision,title)
      }
      beginAcceptance?.()
      s.transaction(()=>{
        s.db.prepare('UPDATE runs SET commitHash=?,updatedAt=? WHERE id=?').run(result.commit,now(),r.id)
        s.markTask(t.id,'done')
        this.supervisor.taskChanged(t.id,r.id)
        s.event('task.accepted',summary,t.id,r.id,{...result,reviewedRevision:revision})
        if(t.kind==='review') s.set('workflow.quality.'+source.taskId,{runId:source.runId,childTaskId:t.id,childRunId:r.id,
          revision:role?.revision??review(s.root,s.run(source.runId)).revision})
      })
      return {task:s.task(t.id),...result}
    } catch(err) {
      const message=redact((err as Error).message)
      s.event('integration.blocked',message,t.id,r.id)
      if(plan && /冲突|CONFLICT/i.test(message) && !this.draining) {
        const signal=this.workflowAbort.signal
        void this.trackWorkflow(active=>this.repairDraft(t,r,plan.revision,message,'Git 集成',active))
          .catch(e=>this.noteWorkflowFailure(e,t.id,r.id,signal))
      }
      this.documentEvent(t,r.id,'integration.blocked',message)
      this.schedule()
      throw err
    }
    finally { this.accepting=false }
  }
  // F2 only exempts a proven empty read-only audit. The publisher separately
  // verifies the submitted head/tree and repository identity under its lock.
  private async readonlyAuditKey(t:any,r:any,revision:string) {
    if(t.kind!=='worker'||r.profile?.permissionMode!=='read-only'||!r.cwd||!isGitOid(r.base)||
      !revision.startsWith(r.base+'/'))return null
    const command=async(args:string[])=>(await gitAsync(r.cwd,['--no-optional-locks','--no-lazy-fetch',...args],
      {env:publishGitEnv,maxBytes:4096})).stdout.trimEnd()
    if(await command(['symbolic-ref','--short','HEAD'])!==r.branch ||
      await command(['rev-parse','--verify','HEAD'])!==r.base ||
      r.base+'/'+await command(['rev-parse','--verify',r.base+'^{tree}'])!==revision ||
      await command(['diff','--cached','--name-only','-z','--ignore-submodules=none',r.base,'--']) ||
      await command(['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none']))return null
    return this.auditKey(r,revision)
  }
  private auditKey(r:any,revision:string) {
    return JSON.stringify([r.id,r.profile?.permissionMode,r.cwd,r.branch,r.base,revision])
  }
  private publicationNeedsReview(t:any,r:any) {
    const s=this.store
    const current=runtimePolicy(s)
    if(current.emergencyRevocation)throw Error('项目发布已紧急撤销或撤销状态无效，拒绝发布')
    const row=s.db.prepare("SELECT data FROM events WHERE taskId=? AND runId=? AND type='run.starting' ORDER BY seq LIMIT 1")
      .get(t.id,r.id)
    const started=row && JSON.parse(String(row.data))
    // Only a pre-snapshot SQL NULL can take the legacy manual path. Never
    // reinterpret a damaged modern Run (including JSON null) as an old one.
    if(r.deliveryPolicy===null && started?.policyVersion===undefined && started?.deliveryMode===undefined &&
      started?.policyBlocked===undefined &&
      s.db.prepare('SELECT 1 FROM runs WHERE id=? AND taskId=? AND deliveryPolicy IS NULL').get(r.id,t.id) &&
      t.deliveryMode!=='strict' && current.deliveryMode!=='strict')return false
    const required=publicationReviewRequired(r.deliveryPolicy)
    if(started && (started.deliveryMode!==r.deliveryPolicy.mode || started.policySource!==r.deliveryPolicy.source ||
      started.projectPolicyRevision!==r.deliveryPolicy.projectPolicyRevision ||
      started.policyVersion!==r.deliveryPolicy.policyVersion || started.policyBlocked!==undefined))
      throw Error('冻结交付策略与派发记录不一致，拒绝发布')
    return required || current.deliveryMode==='strict' || t.deliveryMode==='strict'
  }
  // Compare immutable objects, never the (possibly truncated) UI diff or a
  // mutable checkout. --no-renames exposes protected deletions as well as adds.
  private async publicationDelta(from:string,tree:string,deltas?:PublicationDeltaCache):Promise<PublicationDelta> {
    if(this.store.db.isTransaction || !isGitOid(from) || !isGitOid(tree))
      throw Error('无法核实发布 Git 对象，拒绝发布')
    // The per-flight cache holds only fully validated immutable object pairs.
    const key=from+'/'+tree,cached=deltas?.get(key)
    if(cached)return cached
    try {
      const {stdout}=await gitAsync(this.store.root,['--no-optional-locks',
        'diff-tree','-r','--no-commit-id','--no-renames','--no-relative','--raw','--no-abbrev','-z',
        '--no-ext-diff','--no-textconv','--ignore-submodules=none',from+'^{commit}',tree+'^{tree}','--'],
        {env:{...publishGitEnv,GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''}})
      if(stdout && !stdout.endsWith('\0'))throw Error('发布路径清单不完整')
      const records=stdout?stdout.slice(0,-1).split('\0'):[]
      if(records.length%2!==0)throw Error('发布路径清单不完整')
      const names:string[]=[]
      for(let i=0;i<records.length;i+=2) {
        if(!/^:[0-7]{6} [0-7]{6} (?:[0-9a-f]{40}|[0-9a-f]{64}) (?:[0-9a-f]{40}|[0-9a-f]{64}) [ADMT]$/.test(records[i]))
          throw Error('发布路径清单不完整')
        names.push(records[i+1])
      }
      const result=Object.freeze({raw:stdout,protectedChanges:publicationPathsRequireReview(names),
        onlyProtected:names.length>0&&names.every(name=>publicationPathsRequireReview([name]))})
      deltas?.set(key,result)
      return result
    } catch {throw Error('无法核实发布树的变更路径，拒绝发布；请重新查看差异')}
  }
  private async publicationPaths(base:string,sourceTree:string,expectedTargetHead:string,deltas?:PublicationDeltaCache):Promise<PublicationPaths> {
    const original=await this.publicationDelta(base,sourceTree,deltas)
    const target=base===expectedTargetHead?original:await this.publicationDelta(expectedTargetHead,sourceTree,deltas)
    return Object.freeze({base,sourceTree,expectedTargetHead,protectedChanges:original.protectedChanges,
      targetSourceProtectedChanges:target.protectedChanges})
  }
  private async checkPublicationCandidate(observation:MergedTreeObservation) {
    const flight=this.publishContext.getStore(),request=flight?.request
    if(!flight||!request||request.taskId!==observation.taskId||request.runId!==observation.runId||
      request.expectedTargetHead!==observation.targetHead||'refs/heads/'+request.targetBranch!==observation.targetRef||
      request.sourceHead!==observation.sourceHead||request.sourceTree!==observation.sourceTree||
      observation.reviewedRevision!==request.sourceHead+'/'+request.sourceTree)throw new PublicationPolicyRefused()
    let actual:PublicationDelta,sameDelta=false
    try {
      actual=await this.publicationDelta(observation.targetHead,observation.mergedTree,flight.deltas)
      // The narrow exception preserves existing target-only protected content
      // and applies precisely the delivered transformations (paths, modes, blobs).
      if(observation.sourceTree!==observation.mergedTree&&flight.paths.targetSourceProtectedChanges&&
        !flight.paths.protectedChanges&&!actual.protectedChanges) {
        sameDelta=actual.raw===(await this.publicationDelta(request.base,request.sourceTree,flight.deltas)).raw&&
          (await this.publicationDelta(request.base,observation.targetHead,flight.deltas)).onlyProtected
      }
    } catch {throw new PublicationPolicyRefused()}
    // Candidate checking can notice revocation before the original SQL
    // admission checkpoint. Preserve that checkpoint's typed refusal.
    const sealCandidate=()=>{
      try {return this.publicationEvidenceKey(request,flight.auditKey,flight.paths)}
      catch {throw new PublicationPolicyRefused()}
    }
    if(!flight.evidenceKey||flight.evidenceKey!==sealCandidate())
      throw new PublicationPolicyRefused()
    const task=this.store.task(request.taskId),run=this.store.latest(task.id)
    const equivalentDelivery=sameDelta&&flight.kind==='worker'&&flight.sourceTaskId===null&&
      this.equivalentDeliveryPolicyKey(task,run)!==null&&!acceptancePlan(this.store,request.taskId)
    flight.paths=Object.freeze({...flight.paths,mergedTree:observation.mergedTree,
      protectedChanges:flight.paths.protectedChanges||actual.protectedChanges,
      ...(equivalentDelivery?{equivalentDelivery:true as const}:{})})
    flight.evidenceKey=sealCandidate()
    if(!flight.evidenceKey||!this.readPublicationBinding(request))throw new PublicationPolicyRefused()
    return equivalentDelivery
  }
  private livePolicyKey(task:{id?:string,deliveryMode?:unknown}) {
    const project=runtimePolicy(this.store)
    return [project.revision,project.deliveryMode,project.emergencyRevocation,task.deliveryMode??null,task.id?mergeGate(this.store,task.id):null]
  }
  private equivalentDeliveryPolicyKey(task:{deliveryMode:unknown},run:{deliveryPolicy?:{mode?:unknown}|null}) {
    const project=runtimePolicy(this.store)
    const ordinary=(mode:unknown)=>mode==='standard'||mode==='fast'
    if(!ordinary(run.deliveryPolicy?.mode)||!ordinary(project.deliveryMode)||
      (task.deliveryMode!==null&&!ordinary(task.deliveryMode)))return null
    return [project.revision,project.deliveryMode,task.deliveryMode]
  }
  private requiredPublicationReview(t:any,r:any,revision:string,auditKey:string|null,protectedChanges:boolean) {
    const strict=this.publicationNeedsReview(t,r)
    return protectedChanges || (strict && !(auditKey!==null && auditKey===this.auditKey(r,revision)))
  }
  private checkAcceptanceEvidence(t:any,r:any,revision:string,plan:ReturnType<typeof acceptancePlan>,
    strict:boolean,auditKey:string|null=null,protectedChanges=false) {
    const s=this.store
    const required=strict && this.requiredPublicationReview(t,r,revision,auditKey,protectedChanges)
    const qualityStep=taskDetails(s,t).workflow.findLast((v:any)=>v.moduleId==='review' && ['done','passed','accepted','completed'].includes(v.status))
    if(qualityStep) {
      const proof=s.get('workflow.quality.'+t.id)
      const covered=strict || proof?.childTaskId===qualityStep.childTaskId?proof:{revision:qualityStep.snapshot?.revision,runId:qualityStep.sourceRunId}
      if(covered?.runId!==r.id || covered.revision!==revision || (strict && proof.childTaskId!==qualityStep.childTaskId)) throw Error('当前改动超出了质量角色已审的版本，请重新请求质量验收')
    }
    if(plan && (plan.runId!==r.id || plan.revision!==revision))throw Error('角色验收对应的交付版本已变化，请重新复核')
    if(plan || required) {
      // A recovered publication can already have advanced this ref. The Git writer verifies the
      // live target under its lock against this same authorization and any matching pending receipt.
      const {roles}=assertRoleReviews(s,{taskId:t.id,runId:r.id,revision,targetHead:plan?.targetHead??r.base,
        requiredRoles:plan?.integrate?['review','git']:['review']})
      if(required) {
        const {review}=roles[0],proof=s.get('workflow.quality.'+t.id)
        const child=s.task(review.childTaskId)
        if(child.status!=='done'||child.kind!=='review'||child.parentId!==t.id||
          !review.childRunId||s.run(review.childRunId).status!=='succeeded'||
          !review.sessionId||s.run(review.childRunId).sessionId!==review.sessionId||
          proof?.runId!==r.id||proof.revision!==revision||
          proof.childTaskId!==review.childTaskId||proof.childRunId!==review.childRunId)
          throw Error('缺少与当前交付匹配的独立质量审查通过证据，拒绝发布')
      }
    }
    return ['review','git'].includes(t.kind)?roleReviewForChild(s,t.id):null
  }
  private trackPublication<T>(run:()=>Promise<T>):Promise<T> {
    const promise=Promise.resolve().then(run)
    this.publishPending.add(promise)
    return promise.finally(()=>{this.publishPending.delete(promise);this.closeIfIdle()})
  }
  private async gitPublication(args:string[]) {
    return (await gitAsync(this.store.root,args,{env:publishGitEnv,maxBytes:4096})).stdout.trimEnd()
  }
  private planKey(plan:ReturnType<typeof acceptancePlan>) {
    return JSON.stringify(plan?[plan.runId,plan.revision,plan.base,plan.target,plan.targetHead,
      plan.steps.review,plan.steps.git,plan.integrate,plan.scopeNote,plan.requestedAt]:null)
  }
  // Seal the inputs of the already checked grant. At fresh admission the
  // journal holds a SQL transaction: SELECTs only, never sync workflows,
  // initialize schema, invoke callbacks or perform Git I/O in that transaction.
  private publicationEvidenceKey(request:Readonly<PublishRequest>,auditKey:string|null,paths:PublicationPaths) {
    const s=this.store,task=s.task(request.taskId),run=s.latest(task.id)
    if(this.immediateStop || task.status!=='review' || task.revision!==request.taskRevision ||
      run.id!==request.runId || run.status!=='succeeded' || run.commitHash!==null)return null
    if(paths?.base!==request.base || paths.sourceTree!==request.sourceTree || paths.expectedTargetHead!==request.expectedTargetHead ||
      (forkOrigin(s,task.id)?.base??run.base)!==request.base)return null
    const required=this.requiredPublicationReview(task,run,request.sourceHead+'/'+request.sourceTree,auditKey,paths.protectedChanges)
    const plan=acceptancePlan(s,task.id)
    const livePolicy=this.livePolicyKey(task)
    const equivalentPolicy=paths.equivalentDelivery?this.equivalentDeliveryPolicyKey(task,run):null
    if(paths.equivalentDelivery&&(!equivalentPolicy||plan||required))return null
    const roles=plan||required?s.db.prepare(`
      SELECT v.id,v.roleId,v.runId,v.childTaskId,v.childRunId,v.revision,v.head,v.tree,v.targetHead,
        v.status,v.decision,v.sessionId,t.status AS childStatus,t.kind,t.parentId,
        r.taskId AS childOwner,r.status AS runStatus,r.sessionId AS runSession,
        (SELECT id FROM runs WHERE taskId=v.childTaskId ORDER BY rowid DESC LIMIT 1) AS latest
      FROM role_reviews v LEFT JOIN tasks t ON t.id=v.childTaskId LEFT JOIN runs r ON r.id=v.childRunId
      WHERE v.taskId=? AND v.rowid IN
        (SELECT max(rowid) FROM role_reviews WHERE taskId=? GROUP BY roleId) ORDER BY v.roleId
    `).all(task.id,task.id):null
    // A missing verdict must never be sealable, even if no field drifts.
    // Full child/workflow validation runs in readPublicationBinding outside SQL.
    if(required && !roles?.some(v=>v.roleId==='review' && v.status==='pass' && v.decision==='pass' &&
      v.runId===request.runId && v.head===request.sourceHead && v.tree===request.sourceTree &&
      v.revision===request.sourceHead+'/'+request.sourceTree))return null
    return JSON.stringify([request.taskId,request.runId,request.taskRevision,request.sourceHead,request.sourceTree,
      request.base,request.targetBranch,request.expectedTargetHead,task.kind,task.sourceTaskId,task.workflow,
      run.deliveryPolicy,livePolicy,run.base,run.branch,run.target,run.cwd,run.profile.permissionMode,
      this.planKey(plan),paths,required,equivalentPolicy,s.get('workflow.quality.'+task.id),roles])
  }
  private checkFreshAdmission(request:Readonly<PublishRequest>) {
    const flight=this.publishContext.getStore()
    return this.store.db.isTransaction && !!flight?.evidenceKey &&
      flight.evidenceKey===this.publicationEvidenceKey(request,flight.auditKey,flight.paths)
  }
  private readPublicationBinding(request:Readonly<PublishRequest>) {
    const s=this.store,flight=this.publishContext.getStore()
    if(this.immediateStop||!s.db.isOpen||s.db.isTransaction||!flight||
      flight.paths?.base!==request.base||flight.paths.sourceTree!==request.sourceTree||flight.paths.expectedTargetHead!==request.expectedTargetHead||
      request.taskId!==flight.request.taskId||request.runId!==flight.request.runId||
      request.taskRevision!==flight.request.taskRevision||request.bindingRevision!==flight.request.bindingRevision||
      request.base!==flight.request.base||request.sourceHead!==flight.request.sourceHead||request.sourceTree!==flight.request.sourceTree||
      request.targetBranch!==flight.request.targetBranch||request.expectedTargetHead!==flight.request.expectedTargetHead) return null
    try {
      flight.authorize?.()
      const task=s.task(request.taskId),run=s.latest(request.taskId),plan=acceptancePlan(s,task.id),fork=forkOrigin(s,task.id)
      const approved=request.sourceHead+'/'+request.sourceTree
      const gate=mergeGate(s,task.id)
      if(gate.mergeHold||(!gate.automatic&&flight.approval!==this.approval(task,run,approved,request.expectedTargetHead)))return null
      if(task.kind!==flight.kind||(task.sourceTaskId??null)!==flight.sourceTaskId||
        !isProjectPublicationTask(task,fork?.taskId===task.sourceTaskId?fork?.base:undefined)||
        s.get('workflow.source.'+task.id)||isSharedReadonly(run)||
        task.revision!==request.taskRevision||task.status!=='review'||run.id!==request.runId||run.status!=='succeeded'||
        run.target!==request.targetBranch||this.planKey(plan)!==flight.planKey||
        JSON.stringify(run.deliveryPolicy)!==flight.policyKey||
        typeof flight.initialPolicyKey!=='string'||JSON.stringify(this.livePolicyKey(task))!==flight.initialPolicyKey||
        (fork?.base??run.base)!==request.base||
        (plan?.steps.git && (plan.targetHead!==request.expectedTargetHead||plan.target!==request.targetBranch)))return null
      this.workflow.assertSourceAcceptable(task.id)
      if(fork)requireAcceptedOrigins(s,task.id)
      this.checkAcceptanceEvidence(s.task(task.id),run,approved,plan,true,flight.auditKey,flight.paths.protectedChanges)
      if(flight.paths.mergedTree&&(!flight.evidenceKey||
        flight.evidenceKey!==this.publicationEvidenceKey(request,flight.auditKey,flight.paths)))return null
      if(s.task(task.id).revision!==request.taskRevision)return null
      // Both native and desktop approvals target the same task revision. The
      // separate authorize callback checks the caller's live native binding.
      return {revision:task.revision,authorized:true,...(fork?{forkBase:fork.base}:{})}
    } catch {return null}
  }
  private explicitPublishRequestId(input:unknown) {
    const requestId=nonempty(input,'操作 ID')
    if(requestId.length>160||requestId.includes('\0'))throw Error('操作 ID 无效')
    return requestId
  }
  private publicationResult(op:PublishOperation) {
    const proof=op.gitProof!
    return {task:this.store.task(op.taskId),commit:proof.sourceCommit,merged:proof.newRef,
      changed:proof.oldRef!==proof.newRef,operationId:op.operationId}
  }
  private publicationError(op:PublishOperation) {
    const code=op.lastError?.code
    if(op.stage==='needs_manual_verification')return '发布需人工核验（'+op.operationId+'）：'+op.lastError?.nextStep
    switch(code) {
      case 'target_drift': return '目标分支已前移，请重新查看差异并授权'
      case 'branch_changed': return '目标分支或 HEAD 已变化，请切回集成分支后重新查看差异'
      case 'dirty_worktree': return '目标工作树有未提交改动，请保留并清理后再验收'
      case 'conflict': return 'Git 集成冲突，请检查来源与目标的合并结果'
      case 'authorization_stale': return '授权、工作树或交付版本已变化，请重新查看差异'
      case 'unknown_lock': return '发现未知的 Git 锁，请核对后使用新的操作 ID，不要删除其他进程的锁'
      case 'repository_verification_required': return '仓库发布需人工核验（needs_manual_verification） · '+op.lastError?.nextStep
      case 'no_commit_verified': return '已核实此前未发布，请重新查看差异并授权'
      default: return '发布尚未完成（'+op.operationId+'），请先恢复或核对持久回执，勿重发 Git'
    }
  }
  private notifyPublication(op:PublishOperation) {
    if(!op.sqlResult)return
    const s=this.store,seq=Number(op.sqlResult.acceptedEventId)
    if(!Number.isSafeInteger(seq)||seq<=this.lastPublicationEvent)return
    // Accepted, optional stale ledger marker and optional docs event are
    // adjacent writes in one SQLite transaction. Never reinsert those events.
    const events=s.eventsInRange(seq-1,seq+2).filter(event=>event.data?.operationId===op.operationId)
    const accepted=events.find(event=>event.seq===seq&&event.type==='task.accepted')
    if(!accepted)return
    this.lastPublicationEvent=seq
    for(const event of events) {
      try {this.supervisorWake.observe(event)} catch { /* mirrors Store event listener isolation */ }
    }
    this.schedule()
  }
  private async acceptPublished(t:any,r:any,plan:ReturnType<typeof acceptancePlan>,fork:ReturnType<typeof forkOrigin>,
    auditKey:string|null,sourceHead:string,sourceTree:string,summary:string,inputId:unknown,authorize?:()=>void,beginAcceptance?:()=>void,approval?:string,automaticCheck?:()=>void) {
    const s=this.store,planKey=this.planKey(plan),initialPolicyKey=JSON.stringify(this.livePolicyKey(t))
    const parameters=[t.id,t.revision,r.id,sourceHead,sourceTree,r.target,planKey]
    const key=JSON.stringify(parameters)
    let target=this.publishTargets.get(key)
    if(!target) {
      target=(async()=>{
        let ref:string
        try {ref=await this.gitPublication(['symbolic-ref','--no-recurse','-q','HEAD'])}
        catch {throw Error('目标 HEAD 未指向分支，请切回集成分支后重新查看差异')}
        if(ref!=='refs/heads/'+r.target)throw Error('请切回工单的集成分支 '+r.target)
        const head=await this.gitPublication(['show-ref','--verify','--hash',ref])
        const expectedTargetHead=plan?.steps.git?plan.targetHead:head
        if(plan?.steps.git && plan.target!==r.target)throw Error('验收对应的集成分支已变化，请重新查看差异')
        if(!isGitOid(head)||!isGitOid(expectedTargetHead)||!isGitOid(fork?.base??r.base))throw Error('缺少有效 Git 对象，请重新查看差异')
        return {targetBranch:r.target,expectedTargetHead}
      })()
      this.publishTargets.set(key,target)
    }
    let operation:PublishOperation|undefined
    try {
      const {targetBranch,expectedTargetHead}=await target
      if(approval!==undefined&&approval!==this.approval(t,r,sourceHead+'/'+sourceTree,expectedTargetHead))
        throw Error('手工验收版本、目标或合入限制已变化，请重新复核')
      // A proven/ambiguous old operation may now observe a different live
      // target SHA. Report its durable manual barrier, not a generic delivery
      // mismatch, and do not invoke the publisher again.
      const blocked=s.db.prepare("SELECT operationId FROM publish_operations WHERE projectId=? AND stage='needs_manual_verification' LIMIT 1")
        .get(path.resolve(s.root))
      if(blocked) {
        operation=this.publisher.inspectOperation(String(blocked.operationId))??undefined
        if(operation?.stage==='needs_manual_verification')throw Error(this.publicationError(operation))
      }
      let requestId:string
      if(inputId===undefined) {
        const identity=[t.id,t.revision,r.id,sourceHead,sourceTree,targetBranch,expectedTargetHead]
        const fallback='accept:'+createHash('sha256').update(JSON.stringify(identity)).digest('hex')
        // Legacy clients cannot supply a new explicit ID. A fresh click may
        // retry only after a conclusive no-Git failure, never after an unknown
        // or pending outcome. Concurrent clicks still share the same ID.
        const previous=s.db.prepare("SELECT operationId FROM publish_operations WHERE taskId=? AND taskRevision=? "
          +"AND runId=? AND sourceHead=? AND sourceTree=? AND targetBranch=? AND expectedTargetHead=? "
          +"AND stage='failed_before_git' AND (requestId=? OR requestId LIKE ?) ORDER BY rowid DESC LIMIT 1")
          .get(...identity,fallback,fallback+':%')
        requestId=previous?fallback+':'+String(previous.operationId):fallback
      } else requestId=this.explicitPublishRequestId(inputId)
      const request:PublishRequest={requestId,taskId:t.id,taskRevision:t.revision,runId:r.id,sourceHead,sourceTree,
        targetBranch,expectedTargetHead,base:fork?.base??r.base,bindingRevision:t.revision,summary}
      const deltas:PublicationDeltaCache=new Map()
      const paths=await this.publicationPaths(request.base,request.sourceTree,request.expectedTargetHead,deltas)
      const context:PublishContext={approval,request,paths,deltas,planKey,policyKey:JSON.stringify(r.deliveryPolicy),initialPolicyKey,auditKey,authorize,kind:t.kind,sourceTaskId:t.sourceTaskId??null}
      // Target resolution awaits Git. Recheck before even admitting a retry to the journal.
      const assertBound=()=>{
        if(!this.publishContext.run(context,()=>this.readPublicationBinding(request)))
          throw Error(paths.protectedChanges?'变更涉及受保护路径，须核实同版本独立质量审查与发布授权':'发布授权、交付策略或审查证据已变化，请重新复核')
      }
      if(fork && t.kind==='worker' && t.sourceTaskId===fork.taskId &&
        await this.gitPublication(['rev-parse','--verify',fork.base+'^{tree}'])===sourceTree) {
        // An empty projected delivery used to accept without changing main.
        // Keep it a read-only Git path, not an exception to B-05 publication.
        assertBound()
        const unchanged=await this.publishContext.run(context,()=>this.publisher.acceptEmptyFork(request,commit=>{
          if(!this.readPublicationBinding(request))throw Error('授权、工作树或交付版本已变化，请重新查看差异')
          const result={commit,merged:expectedTargetHead,changed:false}
          beginAcceptance?.()
          s.transaction(()=>{
            if(s.db.prepare('UPDATE runs SET commitHash=?,updatedAt=? WHERE id=? AND commitHash IS NULL')
              .run(commit,now(),r.id).changes!==1)throw Error('派生工单执行已变化，请重新查看差异')
            s.markTask(t.id,'done')
            this.supervisor.taskChanged(t.id,r.id)
            s.event('task.accepted',summary,t.id,r.id,{...result,reviewedRevision:sourceHead+'/'+sourceTree,
              projectCommit:expectedTargetHead,emptyFork:true})
            queueDocumentJob(s,'docs:milestone:'+t.id,{id:t.id,title:t.title,result:summary,commit:expectedTargetHead},
              false,'task.accepted',false)
          })
          this.schedule()
          return {task:s.task(t.id),...result}
        }))
        if(unchanged)return unchanged
      }
      assertBound()
      context.evidenceKey=this.publicationEvidenceKey(request,auditKey,paths)
      if(!context.evidenceKey && s.latest(t.id).commitHash===null)throw Error('发布前工单或执行已变化，请重新核对')
      const outcome=await this.publishContext.run(context,()=>
        s.guardPublishOrigin(t.id,()=>{
          try {
            automaticCheck?.()
            return this.checkFreshAdmission(request)
          } catch {return false}
        },()=>this.publisher.publish(request))).catch(error=>{
        // These typed refusals come from exact preflight checks before
        // journal admission. All other publish exceptions remain uncertain.
        if(!(error instanceof MergedTreeVerificationRequired || error instanceof RepositoryVerificationRequired || error instanceof PublicationPolicyRefused))beginAcceptance?.()
        throw error
      })
      if(outcome.outcome==='repository_blocked')throw Error('仓库尚有待核验的发布（'+outcome.operationId+'），请先恢复或核对持久回执')
      if(outcome.outcome!=='operation'){
        const message='操作 ID 或交付版本对应的发布授权不同，请重新查看差异'
        throw outcome.outcome==='delivery_mismatch'?new UnboundPublishDeliveryRefusal(message):Error(message)
      }
      beginAcceptance?.()
      const op=operation=outcome.operation
      this.notifyPublication(op)
      if(op.stage!=='cleaned'||!op.gitProof||!op.sqlResult)throw Error(this.publicationError(op))
      const current=s.task(op.taskId)
      if(this.publicationAcceptance(op)!=='accepted'||current.status!=='done'||current.revision!==op.taskRevision+1||s.latest(op.taskId).id!==op.runId)
        throw Error('已记录 Git 发布，但当前工单已变化，请重新查看差异')
      return this.publicationResult(op)
    } catch(err) {
      const message=redact((err as Error).message)
      const blocked=operation?{operationId:operation.operationId,reason:operation.lastError?.code}
        :err instanceof MergedTreeVerificationRequired||err instanceof RepositoryVerificationRequired||err instanceof PublicationPolicyRefused?{reason:err.code}:{}
      s.event('integration.blocked',message,t.id,r.id,blocked)
      if(plan && operation?.lastError?.code==='conflict' && !this.draining) {
        const signal=this.workflowAbort.signal
        void this.trackWorkflow(active=>this.repairDraft(t,r,plan.revision,message,'Git 集成',active))
          .catch(e=>this.noteWorkflowFailure(e,t.id,r.id,signal))
      }
      this.documentEvent(t,r.id,'integration.blocked',message)
      this.schedule()
      throw err
    } finally {
      if(this.publishTargets.get(key)===target)this.publishTargets.delete(key)
    }
  }
  /** Used after the offline WAL check, with the dispatcher stopped and its lease held. */
  static async recoverOfflinePublications(root:string,projectLease:DatabaseSync):Promise<PublishOperation[]> {
    const store=new Store(root,{publicationRecoveryOnly:true})
    try {
      if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_operations'").get() ||
        !store.db.prepare('SELECT 1 FROM publish_operations LIMIT 1').get()) return []
      const offline=()=>{throw new Error('离线发布恢复无法操作执行')}
      const supervisor=new SupervisorControl({store,snapshot:offline,create:offline,dispatch:offline,
        cancel:offline,resume:offline,canResume:()=>false,liveRun:()=>false})
      return await createPublishOrchestrator({store,projectLease,projectId:path.resolve(store.root),
        readBinding:()=>null,onTaskAccepted:(taskId,runId)=>supervisor.taskChanged(taskId,runId)}).recoverPending()
    } finally {store.db.close()}
  }
  recoverPendingPublications():Promise<PublishOperation[]> {
    if(this.publicationRecovery)return this.publicationRecovery
    const s=this.store
    // A terminal project row can still own the durable repository witness
    // if the process exited just after recording the terminal SQL state.
    if(!s.db.isOpen||!s.db.prepare('SELECT 1 FROM publish_operations LIMIT 1').get())
      return Promise.resolve([])
    const recovery=this.trackPublication(async()=>{
      const operations=await this.publisher.recoverPending()
      for(const op of operations) {
        this.notifyPublication(op)
        if(op.stage==='needs_manual_verification')s.event('integration.blocked',this.publicationError(op),
          op.taskId,op.runId,{operationId:op.operationId,reason:op.lastError?.code})
      }
      this.schedule()
      return operations
    })
    this.publicationRecovery=recovery
    return recovery.finally(()=>{if(this.publicationRecovery===recovery)this.publicationRecovery=undefined})
  }
  private async collectRoleVerdict(childTaskId:string,childRunId:string,signal:AbortSignal) {
    this.assertWorkflowActive(signal)
    const s=this.store, role=roleReviewForChild(s,childTaskId)
    if(!role || s.latest(childTaskId).id!==childRunId || s.task(childTaskId).status!=='review') return
    const parent=s.task(role.taskId),source=s.latest(parent.id),plan=acceptancePlan(s,parent.id)
    const bound=()=>{
      const active=acceptancePlan(s,parent.id),current=s.task(childTaskId)
      return active?.runId===role.runId && active?.revision===role.revision &&
        active?.targetHead===role.targetHead && active?.steps[role.roleId]===plan?.steps[role.roleId] &&
        current.status==='review' && s.latest(childTaskId).id===childRunId &&
        taskDetails(s,s.task(parent.id)).workflow.some((step:any)=>step.id===active.steps[role.roleId] && step.childTaskId===childTaskId)
    }
    if(!bound() || source.id!==role.runId) {
      supersedeRole(s,childTaskId,parent.id)
      return
    }
    const child=s.run(childRunId)
    const verdictState:{value?:ReturnType<typeof finishRoleReview>}={}
    const draftOutcome=await this.repairDraft(parent,source,role.revision,()=>{
      // The role receipt, its change-request status and any draft are a single
      // visible transaction. A stale Git capture cannot finalize a newer child.
      const verdict=verdictState.value=finishRoleReview(s,{childTaskId,childRunId,text:child.result})
      if(verdict.decision!=='changes')return null
      s.markTask(childTaskId,'changes_requested')
      return verdict.evidence.join('\n')
    },childTaskId,signal,bound)
    this.assertWorkflowActive(signal)
    if(draftOutcome==='mismatch') {
      s.transaction(()=>{
        if(!bound()||s.latest(parent.id).id!==source.id)return
        finishRoleReview(s,{childTaskId,childRunId,text:child.result})
      })
      throw Error('父工单已经变化，请重新请求角色验收')
    }
    const verdict=verdictState.value
    if(verdict?.decision!=='pass')return
    const {snapshot:checked}=await captureWorkflowBaseAsync(s.root,child,{signal})
    this.assertWorkflowActive(signal)
    if(!bound()||s.latest(parent.id).id!==source.id || s.task(parent.id).status!=='review')return
    if(checked.stat) throw Error('验收角色产生了文件变更，需要复核其工作树')
    await this.accept({id:childTaskId,revision:checked.revision,summary:verdict.evidence.join('\n')},
      undefined,undefined,role.roleId==='review')
    if(role.roleId==='review' && s.task(childTaskId).status==='done' &&
      s.latest(childTaskId).id===childRunId && s.db.prepare(
        "SELECT 1 FROM events WHERE type='task.accepted' AND taskId=? AND runId=? AND json_extract(data,'$.reviewedRevision')=? LIMIT 1"
      ).get(childTaskId,childRunId,checked.revision)) {
      // The exact review acceptance is already durable. Its Run is finished,
      // but accept still owns and tracks the next role's independently
      // validated advancement. Keep observing that tail without holding
      // this review's execution lease until a different role can start.
      // That tracked advancement also owns synchronizing the accepted step;
      // do not race its before/after compare from the generic Run tail.
      return 'advancing' as const
    }
    // Without a committed receipt, preserve the acceptance completion
    // boundary. Git acceptance must also finish before publishing the parent.
    this.assertWorkflowActive(signal)
    if(role.roleId==='git' && plan.integrate) {
      await this.autoAccept(parent.id,source.id)
    }
  }
  private acceptanceEvidence(plan:any,kind:string) {
    const s=this.store,notes:string[]=[]
    const preflight=this.qualityPreflightEvidence(plan)
    if(preflight)notes.push(preflight)
    const verified=s.db.prepare(`SELECT message,json_extract(data,'$.passed') AS passed FROM events
      WHERE type='review.recorded' AND taskId=? AND runId=? AND json_extract(data,'$.revision')=?
      ORDER BY seq DESC LIMIT 1`).get(plan.taskId,plan.runId,plan.revision)
    if(verified && kind!=='git')notes.push('本次来源版本的人工复核登记（'+(verified.passed?'通过':'未通过')+
      '；不是机器实测）\n'+decodeStoredText(String(verified.message)).slice(0,1800))
    if(kind==='git') {
      const quality=roleReviewState(s,plan.taskId).latest.review
      if(quality?.decision==='pass' && quality.revision===plan.revision && quality.runId===plan.runId)
        notes.push('质量验收通过 '+quality.childTaskId+' / '+quality.childRunId+'\n'+quality.evidence.join('\n').slice(0,1200))
      return notes.join('\n\n')
    }
    const sourceTree=plan.revision.split('/')[1]
    const accepted=s.db.prepare("SELECT message,data FROM events WHERE taskId=? AND type='task.accepted' ORDER BY seq DESC LIMIT 1")
    for(const repair of s.get('assurance.repairs.'+plan.taskId,[]).filter((v:any)=>v.runId===plan.runId && s.task(v.id).status==='done').slice(0,3)) {
      const record=accepted.get(repair.id)
      if(!record)continue
      const receipt=JSON.parse(String(record.data))
      if(!receipt.commit)continue
      let tree=receipt.reviewedRevision?.split('/')[1]
      if(!tree) {
        try {tree=git(s.root,['rev-parse','--verify',receipt.commit+'^{tree}'])} catch {continue}
      }
      if(tree!==sourceTree)continue
      notes.push('同一文件树上的返工验收 '+repair.id+' · 提交 '+receipt.commit+' · 文件树 '+tree+
        '。可用 git rev-parse '+receipt.commit+'^{tree} 核对与本次交付的完整文件树。\n'+decodeStoredText(String(record.message)).slice(0,1200))
    }
    return notes.join('\n\n')
  }
  private qualityPreflight(p:any) {
    const s=this.store,task=s.task(nonempty(p.id,'工单 ID')),run=s.latest(task.id)
    if(!run.cwd)throw Error('本次执行没有关联工作树')
    const fork=forkOrigin(s,task.id)
    // 显式预检必须先冻结当前工作树，不能因 SQLite 版本未变而沿用旧树结果。
    const checked=reviewRun(s.root,fork?{...run,base:fork.base}:run)
    const base=fork?.base??run.base
    if(!base)throw Error('本次执行缺少冻结基线')
    const key=[checked.head,checked.tree,base,this.qualityEvidenceCursor(task.id)].join('|')
    const cached=this.preflightCache.get(task.id)
    if(cached?.key===key)return {...cached.value,cache:{hit:true,ttlMs:0}}
    const value=runRecordedQualityPreflight({store:s,task,run,
      source:{tree:checked.tree,base,revision:checked.revision}})
    const settled=[checked.head,checked.tree,base,this.qualityEvidenceCursor(task.id)].join('|')
    this.preflightCache.set(task.id,{key:settled,at:Date.now(),value})
    s.set(this.qualityPreflightSummaryKey(task.id,value.source.tree,value.source.base),{revision:value.source.revision,
      tree:value.source.tree,base:value.source.base,
      generatedAt:value.generatedAt,summary:qualityEvidencePrompt(value),
      directed:value.tests.directed.map(item=>item.command)})
    return value
  }
  private qualityEvidenceCursor(taskId:string) {
    const row=this.store.db.prepare(`SELECT max(seq) AS seq FROM events
      WHERE type='preflight.verification' OR (type='review.recorded' AND taskId=?)`).get(taskId)
    return Number(row?.seq??0)
  }
  private qualityPreflightEvidence(plan:any) {
    const revision=String(plan.revision??''),tree=revision.includes('/')?revision.slice(revision.lastIndexOf('/')+1):'',base=String(plan.base??'')
    if(!tree||!base)return ''
    const stored=this.store.get(this.qualityPreflightSummaryKey(plan.taskId,tree,base))
    if(!stored || stored.revision!==plan.revision || typeof stored.summary!=='string')return ''
    return '同版本机器预检摘要（文件树 '+String(stored.tree||'').slice(0,80)+'）\n'+stored.summary.slice(0,1400)
  }
  private qualityPreflightSummaryKey(taskId:string,tree:string,base:string) {
    return 'quality.preflight.summary.'+taskId+'.'+tree+'.'+base
  }
  private async repairDraft(parent:any,run:any,revision:string,result:string|(()=>string|null),origin:string,
    signal:AbortSignal,isBound?:()=>boolean): Promise<'ok'|'mismatch'|'stale'> {
    const s=this.store,key='assurance.repairs.'+parent.id
    const checked=()=>{
      this.assertWorkflowActive(signal)
      const current=s.task(parent.id),latest=s.latest(parent.id),previous=s.get(key,[])
      // Workflow status synchronization bumps tasks.revision via SQLite trigger while
      // the parent stays in review on the exact same Run, acceptance plan, and worktree.
      if(current.status!=='review'||latest.id!==run.id||latest.status!=='succeeded'||
        (isBound?!isBound():(acceptancePlan(s,parent.id)?.runId!==run.id||acceptancePlan(s,parent.id)?.revision!==revision)))return null
      const duplicate=previous.some((v:any)=>v.runId===run.id&&v.revision===revision&&v.origin===origin)
      return duplicate&&typeof result==='string'?null:previous
    }
    this.assertWorkflowActive(signal)
    if(!s.transaction(checked))return 'stale'
    const captured=await captureWorkflowBaseAsync(s.root,run,{signal})
    this.assertWorkflowActive(signal)
    if(captured.snapshot.revision!==revision)return 'mismatch'
    s.transaction(()=>{
      const previous=checked()
      if(!previous)return
      const evidence=typeof result==='function'?result():result
      if(evidence===null||previous.some((v:any)=>v.runId===run.id&&v.revision===revision&&v.origin===origin))return
      const child=this.create({title:'返工 · '+parent.title,
        prompt:'修复来源工单 '+parent.id+' 的验收问题。来源 '+origin+'。\n'+evidence,
        acceptance:'根据验收依据复现并修复问题，提供对应验证。\n'+parent.acceptance,
        sourceTaskId:parent.id,parentId:parent.id,profileId:parent.profileId,
        requestId:'repair:'+run.id+':'+revision+':'+origin},true)
      s.set('workflow.base.'+child.id,captured.inherited)
      s.set('workflow.source.'+child.id,{taskId:parent.id,runId:run.id,revision})
      s.set(key,[{id:child.id,runId:run.id,revision,origin,evidence},...previous])
      s.event('assurance.repair','已创建待派发的关联返工单',parent.id,run.id,{childTaskId:child.id,origin})
    })
    return 'ok'
  }
  private async wait(p:any) {
    const s=this.store, until=Date.now()+Math.min(60000,Math.max(0,Number(p.timeoutMs) || 0))
    const important=new Set(['task.review','task.accepted','run.failed','run.cancelled','quota.blocked','approval','user_input','run.lost','integration.blocked',
      'role.review.finished','role.review.blocked','assurance.repair','watchdog.attention'])
    let cursor=Math.max(0,Number(p.after)||0)
    for(;;) {
      const events=s.events(cursor,p.taskId,500)
      if(events.length) cursor=events.at(-1).seq
      const selected=p.all?events:events.filter(e=>important.has(e.type))
      if(selected.length || Date.now()>=until || this.draining) return {cursor,events:selected}
      if(events.length<500) await new Promise(resolve=>setTimeout(resolve,250))
    }
  }
  private drainStatus() {
    const activeRuns=[...this.live.values()].map(({taskId,runId})=>({taskId,runId}))
    const activeTasks=new Set(activeRuns.map(run=>run.taskId))
    const pendingReviews=this.store.db.prepare("SELECT id FROM tasks WHERE status='review' ORDER BY rowid").all()
      .map(row=>String(row.id)).filter(id=>!activeTasks.has(id))
    return {active:activeRuns.length,activeRuns,pending:this.pendingDrain(),pendingReviews}
  }
  private pendingDrain() {
    if(!this.draining || this.immediateStop) return []
    // Only this service's active Run leases can keep drain open. Historical
    // review/blocked rows remain available for the next session.
    return [...new Set([...this.live.values()].map(run=>run.taskId))]
  }
  private closeIfIdle() {
    if(!this.draining||this.live.size||this.workflowPending.size||this.publishPending.size||!this.onIdleClose||this.drainCloseTimer) return
    this.drainCloseTimer=setTimeout(()=>{
      this.drainCloseTimer=undefined
      if(!this.draining||this.live.size||this.workflowPending.size||this.publishPending.size||!this.onIdleClose) return
      if(this.store.db.isOpen)this.telemetry.dispose()
      this.stopTelemetryTimer()
      const close=this.onIdleClose
      this.onIdleClose=undefined
      close()
    },350)
  }
}
