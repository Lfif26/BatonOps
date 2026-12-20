import {now,type Store} from './store.ts'
import {DEFAULT_PROJECT_ISOLATION,normalizeProjectIsolation} from './isolation-policy.ts'
import type {DeliveryMode} from './delivery-policy.ts'

const defaults={revision:0,emergencyRevocation:false,autoDispatch:false,autoRetry:false,autoMerge:false,monitorQuota:true,
  quotaIntervalMs:60000,lowQuotaPercent:10,drainTimeoutMs:900000,maxRepairRounds:3,
  autoQualityReview:true,autoQualityReviewSince:null as string|null,autoQualityReviewSinceSeq:0,
  harnessLimits:{} as Record<string,number>,isolation:DEFAULT_PROJECT_ISOLATION,deliveryMode:'standard' as DeliveryMode}

export function runtimePolicy(s:Partial<Pick<Store,'get'>>):typeof defaults {
  // The project service, not a candidate checkout or a Worker, owns this switch.
  // Absence is the legacy default; a malformed persisted value is never a grant.
  const saved=s.get?s.get('runtimePolicy',{}):{}
  const value={...defaults,...saved}
  value.emergencyRevocation=!saved || typeof saved!=='object' || Array.isArray(saved) ||
    (Object.hasOwn(saved,'emergencyRevocation') && saved.emergencyRevocation!==false)
  // 自动发起送审是调度偏好；它不会取消 Run 已冻结的发布前审查义务。
  if(typeof saved?.autoQualityReview!=='boolean') value.autoQualityReview=value.deliveryMode!=='fast'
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
  const value={...old}
  for(const key of ['autoDispatch','autoRetry','autoMerge','monitorQuota','autoQualityReview','emergencyRevocation'] as const) {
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
    typeof s.get('runtimePolicy',{})?.autoQualityReview!=='boolean'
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
