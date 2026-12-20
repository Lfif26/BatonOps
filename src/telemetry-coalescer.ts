import {isDeepStrictEqual} from 'node:util'

/** Store's event envelope plus project identity and optional adapter session/turn anchors. */
export interface TelemetryEvent {
  readonly projectId?:string|null
  readonly taskId?:string|null
  readonly runId?:string|null
  readonly type:string
  readonly message?:string
  readonly at?:string
  readonly sessionId?:string|null
  readonly nativeTurnId?:string|null
  readonly data?:Readonly<Record<string,unknown>>|null
}
export interface PersistedTelemetryEvent extends TelemetryEvent {
  readonly at:string
  /** Number of input events represented by this row, including the latest one. */
  readonly coalescedCount:number
  readonly firstAt:string
  readonly lastAt:string
}
export interface TelemetryCoalescerOptions {
  /** Synchronous, throw only if uncommitted. An ambiguous/async write needs a durable host protocol. */
  persist:(event:PersistedTelemetryEvent)=>void
  /** Time in epoch milliseconds, injectable for deterministic tests. */
  now?:()=>number
  windowMs?:number
  maxSilentMs?:number
  /** Synchronous lifecycle authority scoped by project. False bypasses coalescing for that Run. */
  isRunActive?:(projectId:string|null,runId:string)=>boolean
  /** Reclaim idle transient state on a flush, default max(maxSilentMs, 60 s). */
  idleEvictMs?:number
  quotaThresholds?:readonly number[]
  /** Ignore reset-time jitter below this interval. */
  quotaResetChangeMs?:number
}
export interface TelemetryFlushFilter {
  projectId?:string|null
  taskId?:string|null
  runId?:string|null
}
export interface TelemetryCoalescerStats {
  received:number
  emitted:number
  coalesced:number
  deduplicated:number
  reductionRatio:number
  readonly activeRuns:number
  readonly activeStreams:number
}

type EventContent=Omit<TelemetryEvent,'at'>
type QuotaReading={usedPercent?:number,remaining?:number,resetsAt?:number|null,reset?:true}
type BillingReading=Record<string,unknown>
type Stream={lastWritten?:{content:EventContent,tick:number},quotaObserved:Map<string,QuotaReading>,
  quotaWritten:Map<string,QuotaReading>,billing:BillingReading}
type Run={key:string,projectId:string|null,runId:string,sessionId?:string,turnId?:string,lastActivityTick:number,streams:Map<string,Stream>}
type Pending={content:EventContent,at:string,firstAt:string,tick:number,sequence:number,count:number,
  run:Run,stream:Stream,quota:Map<string,QuotaReading>}

const TELEMETRY=new Set(['activity','quota','usage'])
const TERMINAL=new Set(['task.review','run.completed','run.succeeded','run.failed','run.cancelled','run.canceled',
  'run.lost','run.quota_blocked','quota.blocked'])
// Retain only bounded identity keys for recent late events, never streams or snapshots.
const RECENT_RELEASE_LIMIT=1_024
const BILLING_FIELDS=['costUsd','cost','amount','source','billingSource','currency'] as const

function object(value:unknown):Readonly<Record<string,unknown>>|undefined {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined
}
function nonempty(value:unknown):string|undefined {
  return typeof value==='string' && value.trim().length ? value : undefined
}
function finite(value:unknown):number|undefined {
  return typeof value==='number' && Number.isFinite(value) ? value : undefined
}
function duration(name:string,value:number):number {
  if(!Number.isFinite(value)||value<=0) throw Error(name+' must be positive and finite')
  return value
}
function resetMillis(value:unknown):number|null {
  // The flat Codex adapter reports Unix seconds; normalized events may use epoch ms or ISO dates.
  const numeric=finite(value)
  const millis=numeric!==undefined ? (numeric<100_000_000_000 ? numeric*1_000 : numeric)
    : typeof value==='string' ? Date.parse(value) : NaN
  return Number.isFinite(millis)&&millis>0 ? millis : null
}
function windowLabel(value:unknown):string|number|undefined {
  const entry=object(value)
  return nonempty(entry?.windowId)??nonempty(entry?.id)??nonempty(entry?.name)
    ??finite(entry?.windowDurationMins)??finite(entry?.windowMinutes)
}
function quotaReadings(data:TelemetryEvent['data']):Map<string,QuotaReading> {
  const readings=new Map<string,QuotaReading>()
  const seen=new Set<object>()
  function visit(value:unknown,path:readonly (string|number|null)[]) {
    if(!value||typeof value!=='object'||seen.has(value)) return
    seen.add(value)
    if(Array.isArray(value)) {
      const labels=value.map(windowLabel), counts=new Map<string|number,number>()
      for(const label of labels) if(label!==undefined) counts.set(label,(counts.get(label)??0)+1)
      value.forEach((entry,index)=>{
        const label=labels[index]
        visit(entry,[...path,label!==undefined&&counts.get(label)===1?'id':'index',label!==undefined&&counts.get(label)===1?label:index])
      })
    } else {
      const entry=object(value)!
      const reading:QuotaReading={}
      const percent=finite(entry.usedPercent), remaining=finite(entry.remaining)
      if(percent!==undefined) reading.usedPercent=percent
      if(remaining!==undefined) reading.remaining=remaining
      if(Object.hasOwn(entry,'resetsAt') && entry.resetsAt!==undefined) reading.resetsAt=resetMillis(entry.resetsAt)
      if(entry.reset===true||entry.isReset===true||entry.exhausted===true) reading.reset=true
      if(Object.keys(reading).length) readings.set(JSON.stringify(path),reading)
      for(const [key,child] of Object.entries(entry)) visit(child,[...path,key])
    }
    seen.delete(value)
  }
  visit(data,[])
  return readings
}
function quotaUrgent(current:Map<string,QuotaReading>, stream:Stream, thresholds:readonly number[], resetDelta:number) {
  for(const [key,reading] of current) {
    const latest=stream.quotaObserved.get(key), written=stream.quotaWritten.get(key)
    const p=reading.usedPercent, old=latest?.usedPercent
    // No persisted baseline for this window/metric could mean its previous value was
    // evicted. Preserve the first reading even below every threshold.
    if(!written||(p!==undefined&&written.usedPercent===undefined)||
      (reading.remaining!==undefined&&written.remaining===undefined)) return true
    if(reading.reset||reading.remaining===0||(p!==undefined&&p>=100)) return true
    if(latest?.remaining===0 && (reading.remaining??0)>0) return true
    if(p!==undefined) {
      if(old!==p&&thresholds.includes(p)) return true
      if(old!==undefined&&p!==old) {
        if((old>=80&&p<=5)||(old>0&&p===0)) return true
        if(thresholds.some(t=>(p>=t)!==(old>=t))) return true
      }
    }
    if(reading.resetsAt!==undefined) {
      for(const previous of [latest?.resetsAt,written?.resetsAt]) {
        if(reading.resetsAt===previous) continue
        if(typeof reading.resetsAt==='number' && typeof previous==='number') {
          if(Math.abs(reading.resetsAt-previous)>=resetDelta) return true
        } else if(typeof reading.resetsAt==='number' || typeof previous==='number') return true
      }
    }
  }
  return false
}
function mergeQuota(target:Map<string,QuotaReading>,update:Map<string,QuotaReading>) {
  for(const [key,value] of update) target.set(key,{...target.get(key),...value})
}
function identity(value:unknown):string|number|null {
  const obj=object(value)
  return nonempty(value)??finite(value)??nonempty(obj?.id)??nonempty(obj?.key)??null
}
function streamKey(content:EventContent):string {
  const key:unknown[]=[content.taskId??null,content.type]
  const data=content.data
  if(content.type==='quota') key.push(identity(data?.scope),identity(data?.accountId??data?.account),
    identity(data?.profileId??data?.profile))
  return JSON.stringify(key)
}
function billingOf(data:TelemetryEvent['data']):BillingReading {
  const result:BillingReading={}
  const billing=object(data?.billing)
  for(const key of BILLING_FIELDS) {
    const value=data?.[key]??billing?.[key]
    if(value!==undefined) result[key]=value
  }
  return result
}
function finalBilling(data:TelemetryEvent['data']):boolean {
  return data?.isFinal===true||data?.final===true||data?.terminal===true||data?.isTotal===true||
    data?.isFinalTotal===true||data?.finalTotal===true||finite(data?.finalTotal)!==undefined||
    data?.kind==='final'||data?.kind==='final_total'
}

/**
 * Coalesces the Store event stream, not Core's state/binding/ledger side effects.
 * No process timers: push drains due windows; an idle host can call flushDue on its existing
 * tick and must flushAll/dispose before closing the synchronous storage sink.
 * Any telemetry with no run identity bypasses coalescing rather than sharing an ambiguous bucket.
 */
export function createTelemetryCoalescer(options:TelemetryCoalescerOptions) {
  if(typeof options.persist!=='function') throw Error('persist callback required')
  const persist=options.persist, now=options.now??Date.now
  const windowMs=duration('windowMs',options.windowMs??150)
  const maxSilentMs=duration('maxSilentMs',options.maxSilentMs??30_000)
  const isRunActive=options.isRunActive
  const idleEvictMs=duration('idleEvictMs',options.idleEvictMs??Math.max(maxSilentMs,60_000))
  const holdMs=Math.min(windowMs,maxSilentMs)
  const resetDelta=duration('quotaResetChangeMs',options.quotaResetChangeMs??60_000)
  const thresholds=[...(options.quotaThresholds??[80,90,95,100])]
  if(thresholds.some(n=>!Number.isFinite(n)||n<0||n>100)) throw Error('quotaThresholds must be finite percentages')
  const runs=new Map<string,Run>(), pending=new Map<Stream,Pending>()
  const recentReleases=new Set<string>()
  let received=0, emitted=0, coalesced=0, deduplicated=0, sequence=0, latestTick=-Infinity
  let disposed=false, writing=false

  function clock() {
    const tick=now()
    if(!Number.isFinite(new Date(tick).getTime())) throw Error('invalid telemetry clock')
    return latestTick=Math.max(latestTick,tick)
  }
  function guard() {
    if(writing) throw Error('telemetry persist must not reenter the coalescer')
  }
  function publish(content:EventContent,at:string,firstAt:string,count:number) {
    writing=true
    try { persist(structuredClone({...content,at,firstAt,lastAt:at,coalescedCount:count})) }
    finally { writing=false }
    emitted++
  }
  function markWritten(stream:Stream,content:EventContent,tick:number,quota:Map<string,QuotaReading>) {
    stream.lastWritten={content,tick}
    mergeQuota(stream.quotaWritten,quota)
  }
  function writeBatch(tick:number,predicate:(entry:Pending)=>boolean) {
    const batch=[...pending.values()].filter(predicate).sort((a,b)=>a.sequence-b.sequence)
    for(const row of batch) {
      publish(row.content,row.at,row.firstAt,row.count)
      markWritten(row.stream,row.content,tick,row.quota)
      pending.delete(row.stream)
    }
  }
  function dueAt(tick:number) {
    // Drain the whole pending part of a due run so that different telemetry kinds cannot overtake.
    const dueRuns=new Set<Run>()
    for(const row of pending.values()) if(tick-row.tick>=holdMs) dueRuns.add(row.run)
    if(dueRuns.size) writeBatch(tick,row=>dueRuns.has(row.run))
  }
  function reapIdle(tick:number) {
    const buffered=new Set(Array.from(pending.values(),row=>row.run))
    for(const run of runs.values()) {
      if(tick-run.lastActivityTick<idleEvictMs||buffered.has(run)||isRunActive?.(run.projectId,run.runId)===true) continue
      // Idle eviction is not a terminal receipt; a still-live Run can start a new window.
      runs.delete(run.key)
    }
  }
  function matches(content:EventContent,filter:TelemetryFlushFilter) {
    return (filter.projectId===undefined||(content.projectId??null)===filter.projectId) &&
      (filter.taskId===undefined||(content.taskId??null)===filter.taskId) &&
      (filter.runId===undefined||(content.runId??null)===filter.runId)
  }

  function runKey(projectId:string|null,runId:string) { return JSON.stringify([projectId,runId]) }
  function forgetRun(key:string) {
    runs.delete(key)
    if(recentReleases.has(key)) return
    recentReleases.add(key)
    if(recentReleases.size>RECENT_RELEASE_LIMIT) {
      const oldest=recentReleases.values().next()
      if(!oldest.done) recentReleases.delete(oldest.value)
    }
  }

  function push(event:TelemetryEvent):void {
    guard()
    if(disposed) throw Error('telemetry coalescer disposed')
    const tick=clock(), {at=new Date(tick).toISOString(),...content}=structuredClone(event)
    const runId=nonempty(content.runId), projectId=content.projectId??null
    const scope:TelemetryFlushFilter=runId ? {runId,projectId} :
      {projectId:content.projectId??undefined,taskId:content.taskId??undefined}
    const key=runId?runKey(projectId,runId):null
    const isTelemetry=TELEMETRY.has(content.type)
    const terminal=TERMINAL.has(content.type)
    const sessionId=nonempty(content.sessionId)??nonempty(content.data?.sessionId)
    const turnId=nonempty(content.nativeTurnId)??nonempty(content.data?.nativeTurnId)
    let run=key?runs.get(key):undefined
    const active=!terminal&&runId&&(run||isTelemetry||sessionId||turnId) ? isRunActive?.(projectId,runId) : undefined
    const finalUsage=content.type==='usage'&&finalBilling(content.data)
    // Recent releases and authoritative inactive Runs bypass the cache. A lone final fee
    // without an active Run also requires no retained state, even after history rollover.
    if(!run&&key&&runId&&!terminal&&active!==false&&!recentReleases.has(key)&&
      (!finalUsage||active===true)&&(isTelemetry||sessionId||turnId)) {
      run={key,projectId,runId,lastActivityTick:tick,streams:new Map()}
      runs.set(key,run)
    }
    const anchorChanged=!!run&&((sessionId!==undefined&&sessionId!==run.sessionId)||
      (turnId!==undefined&&turnId!==run.turnId))
    function recordAnchors() {
      if(!run) return
      if(anchorChanged) for(const stream of run.streams.values()) stream.lastWritten=undefined
      if(sessionId!==undefined&&sessionId!==run.sessionId) {
        run.sessionId=sessionId
        run.turnId=undefined
      }
      if(turnId!==undefined) run.turnId=turnId
    }

    if(!isTelemetry||!run||active===false) {
      writeBatch(tick,row=>matches(row.content,scope))
      publish(content,at,at,1)
      if(terminal&&key) forgetRun(key)
      else if(active===false&&run) runs.delete(run.key)
      else if(run) {
        recordAnchors()
        run.lastActivityTick=tick
      }
      received++
      return
    }

    const id=streamKey(content)
    let stream=run.streams.get(id)
    if(!stream) {
      stream={quotaObserved:new Map(),quotaWritten:new Map(),billing:{}}
      run.streams.set(id,stream)
    }
    const quota=content.type==='quota'?quotaReadings(content.data):new Map<string,QuotaReading>()
    const billing=content.type==='usage'?billingOf(content.data):{}
    const billingChanged=Object.entries(billing).some(([key,value])=>!isDeepStrictEqual(value,stream.billing[key]))
    // Preserve every changed fee, not merely changes above a rounding threshold. The ledger's
    // real amount/source/currency form is equally important as the display cost/costUsd fields.
    const data=content.data
    const critical=anchorChanged||quotaUrgent(quota,stream,thresholds,resetDelta)||billingChanged||
      finalUsage||data?.resolvedRequestId!=null||
      data?.nativeTeamTask!=null||data?.bridge!=null||data?.autoApprovalReview!=null
    if(critical) {
      writeBatch(tick,row=>row.run===run)
      publish(content,at,at,1)
      recordAnchors()
      markWritten(stream,content,tick,quota)
    } else {
      dueAt(tick)
      const existing=pending.get(stream)
      const last=stream.lastWritten
      if(last&&tick-last.tick>=maxSilentMs) {
        writeBatch(tick,row=>row.run===run)
        publish(content,at,at,1)
        markWritten(stream,content,tick,quota)
      } else if(existing) {
        if(isDeepStrictEqual(existing.content,content)) deduplicated++
        else coalesced++
        pending.set(stream,{...existing,content,at,sequence:++sequence,count:existing.count+1,quota})
      } else if(last&&isDeepStrictEqual(last.content,content)) deduplicated++
      else pending.set(stream,{content,at,firstAt:at,tick,sequence:++sequence,count:1,run,stream,quota})
    }
    received++
    run.lastActivityTick=tick
    mergeQuota(stream.quotaObserved,quota)
    Object.assign(stream.billing,billing)
  }

  function flush(filter:TelemetryFlushFilter={}):void {
    guard()
    if(pending.size) writeBatch(clock(),row=>matches(row.content,filter))
  }
  /** Finish a Run without emitting a terminal event. Omit projectId to release all tracked matches. */
  function releaseRun(runId:string,projectId?:string|null):void {
    guard()
    if(disposed||!nonempty(runId)) return
    flush({runId,projectId})
    if(projectId!==undefined) forgetRun(runKey(projectId,runId))
    else for(const run of runs.values()) if(run.runId===runId) forgetRun(run.key)
  }
  function flushAll():void {
    guard()
    if(!runs.size&&!pending.size) return
    const tick=clock()
    writeBatch(tick,()=>true)
    reapIdle(tick)
  }
  function flushDue():void {
    guard()
    if(!runs.size&&!pending.size) return
    const tick=clock()
    dueAt(tick)
    reapIdle(tick)
  }
  function dispose():void {
    guard()
    if(disposed) return
    flushAll()
    runs.clear()
    recentReleases.clear()
    disposed=true
  }
  function stats():TelemetryCoalescerStats {
    // An unflushed latest snapshot is still an outstanding write, not a reduction.
    let activeStreams=0
    for(const run of runs.values()) activeStreams+=run.streams.size
    return {received,emitted,coalesced,deduplicated,activeRuns:runs.size,activeStreams,
      reductionRatio:received?Math.max(0,(received-emitted-pending.size)/received):0}
  }
  return {push,flush,flushAll,flushDue,releaseRun,dispose,stats}
}
