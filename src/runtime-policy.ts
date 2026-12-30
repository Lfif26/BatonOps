import {now,redact,type Store} from './store.ts'
import {DEFAULT_PROJECT_ISOLATION,normalizeProjectIsolation} from './isolation-policy.ts'
import type {DeliveryMode} from './delivery-policy.ts'

export const SUPERVISOR_CREDENTIAL_EVER_ISSUED_KEY = 'supervisor.authorization.credentialEverIssued'

const defaults={revision:0,emergencyRevocation:false,strictSupervisorBinding:false,autoDispatch:false,autoRetry:false,autoMerge:true,manualAcceptance:false,monitorQuota:true,
  quotaIntervalMs:60000,lowQuotaPercent:10,drainTimeoutMs:900000,maxRepairRounds:3,
  autoQualityReview:true,autoQualityReviewSince:null as string|null,autoQualityReviewSinceSeq:0,
  harnessLimits:{} as Record<string,number>,isolation:DEFAULT_PROJECT_ISOLATION,deliveryMode:'standard' as DeliveryMode}

export function runtimePolicy(s:Partial<Pick<Store,'get'>>):typeof defaults {
  // The project service, not a candidate checkout or a Worker, owns this switch.
  // Absence is the legacy default; a malformed persisted value is never a grant.
  const saved=s.get?s.get('runtimePolicy',{}):{}
  const validSaved=Boolean(saved && typeof saved==='object' && !Array.isArray(saved))
  const value={...defaults,...(validSaved?saved:{})}
  value.autoMerge=value.autoMerge===true
  value.manualAcceptance=value.manualAcceptance!==false
  value.emergencyRevocation=!validSaved ||
    (Object.hasOwn(saved,'emergencyRevocation') && saved.emergencyRevocation!==false)
  // 旧库已签发总控凭据且未显式配置 strictSupervisorBinding 时，必须自动继承严格模式，严禁静默降级。
  if(validSaved && typeof saved.strictSupervisorBinding==='boolean') {
    value.strictSupervisorBinding=saved.strictSupervisorBinding
  } else {
    const credential=s.get?.('supervisor.authorization.credential')
    value.strictSupervisorBinding=(typeof credential==='string' && credential.length>0) ||
      s.get?.(SUPERVISOR_CREDENTIAL_EVER_ISSUED_KEY)===true
  }
  // 自动发起送审是调度偏好；它不会取消 Run 已冻结的发布前审查义务。
  if(!validSaved || typeof saved.autoQualityReview!=='boolean') value.autoQualityReview=value.deliveryMode!=='fast'
  const profileEpoch=s.get?.('quality.auto.profileSinceSeq',0)
  if(value.autoQualityReview && Number.isSafeInteger(profileEpoch) && profileEpoch>value.autoQualityReviewSinceSeq)
    value.autoQualityReviewSinceSeq=profileEpoch
  return value
}
export function validateDeliveryMode(value:unknown): DeliveryMode {
  if(value==='fast' || value==='standard' || value==='strict') return value
  throw new Error('deliveryMode 必须是 fast、standard 或 strict')
}
export function saveRuntimePolicy(s:Store,p:any,adapters:string[]) {
  return s.transaction(()=>writeRuntimePolicy(s,p,adapters))
}
function writeRuntimePolicy(s:Store,p:any,adapters:string[]) {
  const old=runtimePolicy(s)
  if(p.expectedRevision!==undefined && p.expectedRevision!==old.revision) throw Error('运行策略已被修改，请刷新')
  const savedRaw=s.get('runtimePolicy',{})
  const savedObj=savedRaw && typeof savedRaw==='object' && !Array.isArray(savedRaw)?savedRaw:{}
  const value={...old}
  for(const key of ['autoDispatch','autoRetry','autoMerge','manualAcceptance','monitorQuota','autoQualityReview','emergencyRevocation','strictSupervisorBinding'] as const) {
    if(p[key]===undefined && !(key==='emergencyRevocation' && Object.hasOwn(p,key))) continue
    if(typeof p[key]!=='boolean') throw Error('运行开关值无效')
    value[key]=p[key]
  }
  for(const [key,min,max] of [['lowQuotaPercent',0,100],['quotaIntervalMs',1000,86400000],
    ['drainTimeoutMs',1000,2147483647],['maxRepairRounds',1,50]] as const) {
    if(p[key]===undefined) continue
    if(!Number.isSafeInteger(p[key]) || p[key]<min || p[key]>max) throw Error('运行策略数值超出范围 '+key)
    value[key]=p[key]
  }
  if(p.harnessLimits!==undefined) {
    if(!p.harnessLimits || typeof p.harnessLimits!=='object' || Array.isArray(p.harnessLimits)) throw Error('Harness 并发配置无效')
    const limits:Record<string,number>={}
    for(const [adapter,count] of Object.entries(p.harnessLimits)) {
      if(!adapters.includes(adapter)||!Number.isInteger(count)||(count as number)<1||(count as number)>8) throw Error('Harness 并发数须为 1 至 8')
      limits[adapter]=count as number
    }
    value.harnessLimits=limits
  }
  if(p.isolation!==undefined) value.isolation=normalizeProjectIsolation(p.isolation)
  if(p.deliveryMode!==undefined) value.deliveryMode=validateDeliveryMode(p.deliveryMode)
  // An unrelated policy.save must not pin an inferred default as an explicit choice.
  const implicit=p.autoQualityReview===undefined &&
    typeof savedObj.autoQualityReview!=='boolean'
  const implicitStrict=p.strictSupervisorBinding===undefined &&
    typeof savedObj.strictSupervisorBinding!=='boolean'
  if(implicit) value.autoQualityReview=value.deliveryMode!=='fast'
  value.revision++
  s.event('policy.saved','已保存项目运行策略',null,null,{revision:value.revision,emergencyRevocation:value.emergencyRevocation})
  if(old.autoQualityReview!==value.autoQualityReview ||
      (p.autoQualityReview===true && !old.autoQualityReviewSinceSeq)) {
    if(value.autoQualityReview) {
      const seq=s.event('quality.auto.enabled',
        '已启用普通工单自动质量审查；仅处理启用后的新交付',null,null,{revision:value.revision})
      value.autoQualityReviewSince=now();value.autoQualityReviewSinceSeq=seq
    } else {
      s.event('quality.auto.disabled','已关闭普通工单自动质量审查',null,null,{revision:value.revision})
    }
  }
  const stored:Partial<typeof defaults>={...value}
  if(implicit) delete stored.autoQualityReview
  if(p.autoMerge===undefined&&!Object.hasOwn(savedObj,'autoMerge'))delete stored.autoMerge
  if(implicitStrict) delete stored.strictSupervisorBinding
  s.set('runtimePolicy',stored)
  return value
}

export function quotaWarning(data:any,threshold:number) {
  if(typeof data?.usedPercent==='number' && Number.isFinite(data.usedPercent) && data.usedPercent>=0 && data.usedPercent<=100) {
    return 100-data.usedPercent<=threshold
  }
  if(typeof data?.remaining==='number' && Number.isFinite(data.remaining)) return data.remaining===0
  return false
}

/** Task restrictions are independent of workflow revisions, including during a running turn. */
export function mergeGate(s:Store,id:string) {
  const policy=runtimePolicy(s), local=s.get('mergeGate.'+id,{manualAcceptance:false,mergeHold:false,reason:'',revision:0})
  if(typeof local?.manualAcceptance!=='boolean'||typeof local.mergeHold!=='boolean'||
    typeof local.reason!=='string'||!Number.isSafeInteger(local.revision))throw Error('工单合入限制不可核实')
  const projectManual=policy.manualAcceptance!==false || policy.autoMerge!==true
  return {id,projectManual,manualAcceptance:local.manualAcceptance as boolean,mergeHold:local.mergeHold as boolean,
    reason:local.reason as string,revision:local.revision as number,policyRevision:policy.revision,
    automatic:!projectManual&&!local.manualAcceptance&&!local.mergeHold}
}

export function saveMergeGate(s:Store,id:string,p:any) {
  const old=mergeGate(s,id)
  if(p.expectedGateRevision!==undefined&&p.expectedGateRevision!==old.revision)throw Error('合入限制已变化，请刷新')
  const {manualAcceptance=old.manualAcceptance,mergeHold=old.mergeHold}=p
  if(typeof manualAcceptance!=='boolean'||typeof mergeHold!=='boolean'||
    (p.reason!==undefined&&(typeof p.reason!=='string'||!mergeHold||p.reason.length>500)))throw Error('合入限制参数无效')
  const reason=mergeHold?redact(p.reason?.trim()||old.reason||'用户要求暂不合入'):''
  const value={manualAcceptance,mergeHold,reason,revision:old.revision+1}
  s.set('mergeGate.'+id,value)
  s.event('merge.gate','已更新工单合入限制',id,null,value)
  return mergeGate(s,id)
}
