import assert from 'node:assert/strict'
import test from 'node:test'
import {createTelemetryCoalescer, type TelemetryEvent, type PersistedTelemetryEvent} from '../src/telemetry-coalescer.ts'

const identity={projectId:'p',taskId:'t',runId:'r'}
const epoch=1_780_000_000_000
const event=(type:string,data:Record<string,unknown>={},message=type, ids:Partial<TelemetryEvent>={}):TelemetryEvent=>
  ({...identity,type,message,data,...ids})

function fixture(options:Partial<Parameters<typeof createTelemetryCoalescer>[0]>={}) {
  let time=epoch
  const writes:PersistedTelemetryEvent[]=[]
  const coalescer=createTelemetryCoalescer({persist:e=>{ writes.push(e) }, now:()=>time, windowMs:100, maxSilentMs:300, ...options})
  return {writes,coalescer,advance:(ms:number)=>{ time+=ms }}
}

test('coalesces a 200-event mixed telemetry burst, keeping each exact latest snapshot',()=>{
  const {coalescer,writes,advance}=fixture()
  const latest=new Map<string,TelemetryEvent>()
  for(let i=0;i<200;i++) {
    const message='snapshot '+i
    const e=i%3===0 ? event('activity',{phase:'working',progress:i},message)
      : i%3===1 ? event('quota',{usedPercent:50+i%10,resetsAt:1_780_018_000},message)
      : event('usage',{inputTokens:i,outputTokens:i*2},message)
    latest.set(e.type,e)
    coalescer.push(e)
    advance(1)
  }
  coalescer.flushAll()
  assert.equal(coalescer.stats().received,200)
  assert.ok(coalescer.stats().reductionRatio>=0.8, JSON.stringify(coalescer.stats()))
  assert.equal(writes.length,8)
  assert.equal(coalescer.stats().reductionRatio,0.96)
  assert.equal(writes.reduce((n,w)=>n+w.coalescedCount,0),200)
  for(const [type,expected] of latest) {
    const actual=writes.findLast(w=>w.type===type)
    assert.deepEqual(actual?.data,expected.data)
    assert.equal(actual?.message,expected.message)
    assert.equal(actual?.at,actual?.lastAt)
  }
})

test('first or changed native turn anchors are immediate and flush earlier snapshots in last-occurrence order',()=>{
  const {coalescer,writes,advance}=fixture()
  coalescer.push(event('activity',{phase:'working'},'earlier activity'))
  advance(1)
  coalescer.push(event('usage',{inputTokens:2}))
  advance(1)
  coalescer.push(event('activity',{phase:'working'},'latest activity'))
  advance(1)
  coalescer.push(event('activity',{nativeTurnId:'turn-a'},'attach turn a'))
  assert.deepEqual(writes.map(w=>w.message),['usage','latest activity','attach turn a'])
  assert.equal(writes[1].coalescedCount,2)
  assert.equal(writes[1].firstAt,new Date(epoch).toISOString())
  assert.equal(writes[1].lastAt,new Date(epoch+2).toISOString())
  coalescer.push(event('usage',{nativeTurnId:'turn-a',inputTokens:3}))
  assert.equal(writes.length,3)
  coalescer.push(event('usage',{inputTokens:4},'attach turn b',{nativeTurnId:'turn-b'}))
  assert.deepEqual(writes.slice(3).map(w=>[w.message,w.nativeTurnId]),
    [['usage',undefined],['attach turn b','turn-b']])
  coalescer.push(event('activity',{},'keep new session',{sessionId:'session-b'}))
  assert.equal(writes.at(-1)?.sessionId,'session-b')
  const before=writes.length
  coalescer.push(event('activity',{nativeTurnId:'turn-b'},'reused turn id in new session',{sessionId:'session-b'}))
  assert.equal(writes.length,before+1)
})

test('quota thresholds, exhaustion and reset flush promptly, but below-band jitter is coalesced',()=>{
  const {coalescer,writes,advance}=fixture()
  const quota=(usedPercent:number)=>{ coalescer.push(event('quota',{usedPercent})); advance(1) }
  for(const p of [50,50,51,79]) quota(p)
  assert.deepEqual(writes.map(w=>w.data?.usedPercent),[50])
  quota(80)
  assert.deepEqual(writes.map(w=>w.data?.usedPercent),[50,79,80])
  assert.equal(writes[1].coalescedCount,2)
  assert.equal(coalescer.stats().deduplicated,1)
  quota(95)
  quota(100)
  quota(0)
  assert.deepEqual(writes.map(w=>w.data?.usedPercent),[50,79,80,95,100,0])
  quota(100)
  quota(100)
  assert.deepEqual(writes.slice(-2).map(w=>w.data?.usedPercent),[100,100])
})

test('multi-window quota transitions use window identity, scoped windows and meaningful reset times',()=>{
  const {coalescer,writes}=fixture({quotaResetChangeMs:60_000})
  const resetAt=1_780_018_000
  const scopes=(scope:string, windows:unknown[])=>coalescer.push(event('quota',{scope,windows}))
  const a=(usedPercent:number, offset=0)=>({id:'5h',usedPercent,resetsAt:resetAt+offset})
  const b=(usedPercent:number)=>({id:'week',usedPercent})
  scopes('left',[a(30),b(89)])
  assert.equal(writes.length,1,'first credible reset time is visible')
  scopes('right',[a(25),b(32)])
  scopes('left',[b(89),a(31,20)])
  assert.equal(writes.length,2)
  scopes('left',[b(95),a(32,25)])
  assert.equal(writes.length,4)
  assert.equal((writes.at(-1)?.data?.windows as ReturnType<typeof b>[])[0].usedPercent,95)
  scopes('right',[a(25,90),b(32)])
  assert.equal(writes.length,5,'timestamp in seconds crossed reset drift threshold')
  scopes('right',[a(25,100),b(32)])
  assert.equal(writes.length,5,'small drift stays buffered')
  scopes('right',[a(25,165),b(32)])
  assert.equal(writes.length,7)
  scopes('left',[a(2,25),b(0)])
  assert.equal((writes.at(-1)?.data?.windows as ReturnType<typeof b>[])[1].usedPercent,0)
})

test('a first high quota observation and zero remaining are immediately visible',()=>{
  const {coalescer,writes}=fixture()
  coalescer.push(event('quota',{rateLimits:{secondary:{usedPercent:87}}}))
  assert.equal(writes.length,1)
  coalescer.push(event('quota',{remaining:0}))
  coalescer.push(event('quota',{remaining:25}))
  assert.deepEqual(writes.slice(-2).map(w=>w.data?.remaining),[0,25])
})

test('quota dedupe keys include account and profile without losing independent snapshots',()=>{
  const {coalescer,writes}=fixture()
  coalescer.push(event('quota',{account:'A',profileId:'a',usedPercent:20}))
  coalescer.push(event('quota',{account:'B',profileId:'a',usedPercent:21}))
  coalescer.push(event('quota',{account:'A',profileId:'b',usedPercent:22}))
  coalescer.push(event('quota',{account:'A',profileId:'a',usedPercent:24}))
  coalescer.push(event('quota',{account:'A',profileId:'a',usedPercent:26}))
  assert.deepEqual(writes.map(w=>w.data?.usedPercent),[20,21,22],'each account/profile establishes its own baseline')
  coalescer.flush({runId:'r'})
  assert.deepEqual(writes.map(w=>w.data?.usedPercent),[20,21,22,26])
  assert.equal(writes.at(-1)?.coalescedCount,2)
})

test('preserves billing transitions and flushes before approvals, output and run terminal events',()=>{
  const {coalescer,writes}=fixture()
  coalescer.push(event('activity',{phase:'reading'},'reading'))
  coalescer.push(event('usage',{costUsd:0.01,source:'reported'}))
  coalescer.push(event('usage',{costUsd:0.02,source:'reported'}))
  coalescer.push(event('usage',{costUsd:0.02,source:'reconciled'}))
  coalescer.push(event('usage',{amount:0.30,source:'provider',currency:'EUR'}))
  coalescer.push(event('usage',{amount:0.30,source:'provider',currency:'EUR',isFinal:true}))
  coalescer.push(event('activity',{phase:'pending'},'pending'))
  coalescer.push(event('approval',{requestId:'approval-a'}))
  coalescer.push(event('usage',{inputTokens:100}))
  coalescer.push(event('run.completed',{}))
  assert.deepEqual(writes.map(w=>w.type),
    ['activity','usage','usage','usage','usage','usage','activity','approval','usage','run.completed'])
  assert.deepEqual(writes.slice(1,4).map(w=>[w.data?.costUsd,w.data?.source]),
    [[0.01,'reported'],[0.02,'reported'],[0.02,'reconciled']])
  assert.equal(writes[5].data?.isFinal,true)
  assert.equal(writes[8].data?.inputTokens,100)
})

test('all unrecognized or business kinds are same-run barriers without flushing another project',()=>{
  const {coalescer,writes}=fixture()
  coalescer.push(event('activity',{phase:'other'},'other project',{projectId:'q'}))
  coalescer.push(event('activity',{phase:'another'},'another run',{runId:'r2'}))
  const types=['run.approval','user_input','error','diagnostic','session','assistant','run.starting',
    'run.started','run.failed','run.cancelled','run.quota_blocked','quota.blocked','task.changed','role.completed','watchdog.notice','unknown']
  for(const type of types) {
    coalescer.push(event('activity',{phase:type}))
    coalescer.push(event(type))
  }
  assert.deepEqual(writes.map(w=>w.type),types.flatMap(type=>['activity',type]))
  coalescer.flush({runId:'r',projectId:'q'})
  assert.equal(writes.at(-1)?.message,'other project')
  coalescer.flushAll()
  assert.equal(writes.at(-1)?.message,'another run')
})

test('equivalent telemetry suppresses writes until a watchdog heartbeat is due',()=>{
  const {coalescer,writes,advance}=fixture()
  coalescer.push(event('activity',{phase:'running',progress:10}))
  advance(100)
  coalescer.flushDue()
  for(let i=0;i<3;i++) {
    advance(90)
    coalescer.push(event('activity',{progress:10,phase:'running'}))
  }
  assert.equal(writes.length,1)
  advance(30)
  coalescer.push(event('activity',{progress:10,phase:'running'}))
  assert.equal(writes.length,2)
  assert.equal(writes[1].lastAt,new Date(epoch+400).toISOString())
  assert.equal(coalescer.stats().deduplicated,3)
})

test('short-lived session telemetry without a usable run identifier is not coalesced',()=>{
  const {coalescer,writes}=fixture()
  coalescer.push(event('activity',{},'scoped',{runId:null}))
  coalescer.push(event('activity',{},'scoped',{runId:null}))
  assert.equal(writes.length,2)
  assert.equal(coalescer.stats().coalesced,0)
})

test('takes snapshots at push, retries an uncommitted flush error, and disposes idempotently',()=>{
  const writes:PersistedTelemetryEvent[]=[]
  let fail=true
  const {coalescer,advance}=fixture({persist:e=>{
    if(fail) throw Error('not committed')
    writes.push(e)
  }})
  const data={phase:'old'}
  coalescer.push(event('activity',data))
  data.phase='mutated by caller'
  advance(100)
  assert.throws(()=>coalescer.flushDue(),/not committed/)
  assert.equal(coalescer.stats().emitted,0)
  assert.equal(coalescer.stats().reductionRatio,0)
  fail=false
  coalescer.dispose()
  coalescer.dispose()
  coalescer.flushDue()
  coalescer.flushAll()
  assert.deepEqual(writes.map(w=>w.data?.phase),['old'])
  assert.throws(()=>coalescer.push(event('activity')), /disposed/)
})

test('coalescer never schedules real timers and validates config',()=>{
  const {coalescer,writes,advance}=fixture()
  coalescer.push(event('usage',{inputTokens:1}))
  advance(10_000)
  assert.equal(writes.length,0,'clock advancement is caller-driven')
  coalescer.flushDue()
  assert.equal(writes.length,1)
  coalescer.dispose()
  assert.throws(()=>fixture({windowMs:0}),/windowMs/)
  assert.throws(()=>fixture({quotaThresholds:[120]}),/quotaThresholds/)
  assert.throws(()=>fixture({idleEvictMs:0}),/idleEvictMs/)
})

test('real task.review success publishes buffered telemetry in order and releases all Run streams',()=>{
  const {coalescer,writes}=fixture()
  for(let i=0;i<30;i++) {
    const ids={runId:'completed-'+i}
    coalescer.push(event('activity',{nativeTurnId:'turn-'+i},'attached',ids))
    coalescer.push(event('quota',{account:'left',usedPercent:42},'quota left',ids))
    coalescer.push(event('usage',{inputTokens:i},'usage',ids))
    coalescer.push(event('quota',{account:'right',usedPercent:43},'quota right',ids))
    assert.equal(coalescer.stats().activeRuns,1)
    assert.equal(coalescer.stats().activeStreams,4)
    coalescer.push(event('task.review',{},'ready for review',ids))
    assert.deepEqual(writes.slice(-5).map(w=>w.message),['attached','quota left','usage','quota right','ready for review'])
    assert.equal(coalescer.stats().activeRuns,0)
    assert.equal(coalescer.stats().activeStreams,0)
  }
})

test('all Run terminals release state and recent late or repeated events still persist without rebuilding it',()=>{
  const {coalescer,writes}=fixture()
  const types=['task.review','run.succeeded','run.completed','run.failed','run.cancelled','run.canceled',
    'run.lost','run.quota_blocked','quota.blocked']
  for(const [i,type] of types.entries()) {
    const ids={runId:'terminal-'+i}
    coalescer.push(event('activity',{},'before terminal',ids))
    coalescer.push(event(type,{},'terminal',ids))
    coalescer.push(event('usage',{amount:3,source:'provider'},'late usage',ids))
    coalescer.push(event('activity',{nativeTurnId:'late-turn'},'late anchor',ids))
    coalescer.push(event('activity',{},'late plain activity',ids))
    coalescer.push(event(type,{},'repeated terminal',ids))
    assert.deepEqual(writes.slice(-6).map(w=>w.message),
      ['before terminal','terminal','late usage','late anchor','late plain activity','repeated terminal'])
    assert.equal(coalescer.stats().activeRuns,0)
    assert.equal(coalescer.stats().activeStreams,0)
  }
})

test('explicit release is idempotent, flushes before forgetting, and can scope an equal Run ID by project',()=>{
  const {coalescer,writes}=fixture()
  coalescer.push(event('activity',{},'project p'))
  coalescer.push(event('usage',{inputTokens:7},'project q',{projectId:'q'}))
  coalescer.releaseRun('r','p')
  coalescer.releaseRun('r','p')
  assert.deepEqual(writes.map(w=>w.message),['project p'])
  assert.equal(coalescer.stats().activeRuns,1)
  assert.equal(coalescer.stats().activeStreams,1)
  coalescer.push(event('activity',{},'late project p'))
  assert.deepEqual(writes.map(w=>w.message),['project p','late project p'])
  coalescer.releaseRun('r')
  coalescer.releaseRun('r')
  assert.deepEqual(writes.map(w=>w.message),['project p','late project p','project q'])
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
  coalescer.push(event('activity',{},'late project q',{projectId:'q'}))
  assert.equal(writes.at(-1)?.message,'late project q')
})

test('release happens only after the sink commits the terminal, and retry does not repeat a successful flush',()=>{
  const writes:PersistedTelemetryEvent[]=[]
  let failTerminal=true
  const {coalescer}=fixture({persist:e=>{
    if(failTerminal&&e.type==='task.review') throw Error('not committed')
    writes.push(e)
  }})
  coalescer.push(event('activity'))
  assert.throws(()=>coalescer.push(event('task.review')), /not committed/)
  assert.deepEqual(writes.map(w=>w.type),['activity'])
  assert.equal(coalescer.stats().activeRuns,1)
  assert.equal(coalescer.stats().activeStreams,1)
  failTerminal=false
  coalescer.push(event('task.review'))
  assert.deepEqual(writes.map(w=>w.type),['activity','task.review'])
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
})


test('an uncommitted explicit release can be retried without repeating writes',()=>{
  const writes:PersistedTelemetryEvent[]=[]
  let failUsage=true
  const {coalescer}=fixture({persist:e=>{
    if(failUsage&&e.type==='usage') throw Error('not committed')
    writes.push(e)
  }})
  coalescer.push(event('activity'))
  coalescer.push(event('usage',{inputTokens:5}))
  assert.throws(()=>coalescer.releaseRun('r','p'), /not committed/)
  assert.deepEqual(writes.map(w=>w.type),['activity'])
  assert.equal(coalescer.stats().activeStreams,2)
  failUsage=false
  coalescer.releaseRun('r','p')
  assert.deepEqual(writes.map(w=>w.type),['activity','usage'])
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
})

test('bounded release history does not discard events from an evicted Run',()=>{
  const {coalescer,writes}=fixture()
  for(let i=0;i<=1_024;i++) coalescer.push(event('run.completed',{},'terminal',{runId:'history-'+i}))
  assert.equal(coalescer.stats().activeRuns,0)
  coalescer.push(event('activity',{},'recent late event',{runId:'history-1024'}))
  assert.equal(writes.at(-1)?.message,'recent late event')
  assert.equal(coalescer.stats().activeRuns,0)
  coalescer.push(event('activity',{},'evicted late event',{runId:'history-0'}))
  coalescer.push(event('task.review',{},'evicted late terminal',{runId:'history-0'}))
  assert.deepEqual(writes.slice(-2).map(w=>w.message),['evicted late event','evicted late terminal'])
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
})

test('evicts all 376 orphan usage streams once idle after the 1,024-completion history rolls over',()=>{
  const {coalescer,writes,advance}=fixture({idleEvictMs:250})
  for(let i=0;i<1_400;i++) coalescer.push(event('task.review',{},'terminal',{runId:'history-'+i}))
  assert.equal(coalescer.stats().activeRuns,0)
  for(let i=0;i<376;i++) coalescer.push(event('usage',{inputTokens:i},'late usage',{runId:'history-'+i}))
  coalescer.flushAll()
  assert.equal(writes.length,1_776)
  assert.deepEqual(writes.slice(1_400).map(row=>[row.runId,row.data?.inputTokens,row.coalescedCount]),
    Array.from({length:376},(_,i)=>['history-'+i,i,1]))
  advance(249)
  coalescer.flushDue()
  assert.equal(coalescer.stats().activeRuns,376)
  assert.equal(coalescer.stats().activeStreams,376)
  advance(1)
  coalescer.flushAll()
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
  assert.equal(writes.length,1_776)
})

test('an isolated final fee after 1,025 completions persists immediately without reviving an evicted Run',()=>{
  const {coalescer,writes}=fixture()
  for(let i=0;i<1_025;i++) {
    const ids={runId:'history-'+i}
    coalescer.push(event('activity',{},'activity',ids))
    coalescer.push(event('task.review',{},'terminal',ids))
  }
  const fee={amount:0.25,currency:'USD',source:'provider',isFinal:true}
  coalescer.push(event('usage',fee,'late final fee',{runId:'history-0'}))
  assert.equal(writes.length,2_051)
  assert.deepEqual(writes.at(-1)?.data,fee)
  coalescer.flushDue()
  coalescer.flushAll()
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
  assert.equal(writes.length,2_051)
})

test('known inactive Runs bypass the cache and preserve fees, anchors and quota transitions',()=>{
  const {coalescer,writes}=fixture({isRunActive:(projectId,runId)=>projectId==='live'&&runId==='same-run'})
  const live={projectId:'live',runId:'same-run'}
  const inactive={projectId:'old',runId:'same-run'}
  coalescer.push(event('activity',{},'live pending',live))
  coalescer.push(event('activity',{nativeTurnId:'late-turn'},'late turn',inactive))
  coalescer.push(event('quota',{usedPercent:95},'late quota before crossing',inactive))
  coalescer.push(event('quota',{usedPercent:79},'late quota after crossing',inactive))
  coalescer.push(event('usage',{amount:0.25,isFinal:true},'late fee',inactive))
  assert.deepEqual(writes.map(row=>row.message),
    ['late turn','late quota before crossing','late quota after crossing','late fee'])
  assert.equal(coalescer.stats().activeRuns,1)
  assert.equal(coalescer.stats().activeStreams,1)
  coalescer.flushAll()
  assert.equal(writes.at(-1)?.message,'live pending')
})

test('idle cleanup never discards a failed pending write; flushDue can retry and then reclaim',()=>{
  const writes:PersistedTelemetryEvent[]=[]
  let fail=true
  const {coalescer,advance}=fixture({idleEvictMs:50,persist:e=>{
    if(fail) throw Error('not committed')
    writes.push(e)
  }})
  coalescer.push(event('activity',{},'retry me'))
  advance(50)
  coalescer.flushDue()
  assert.equal(coalescer.stats().activeRuns,1)
  assert.equal(coalescer.stats().activeStreams,1)
  assert.equal(writes.length,0)
  advance(50)
  assert.throws(()=>coalescer.flushDue(),/not committed/)
  assert.equal(coalescer.stats().activeStreams,1)
  fail=false
  coalescer.flushDue()
  assert.deepEqual(writes.map(row=>row.message),['retry me'])
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
})

test('a lifecycle transition flushes pending data before bypassing; failed writes are retryable',()=>{
  const writes:PersistedTelemetryEvent[]=[]
  let active=true, fail=true
  const {coalescer}=fixture({isRunActive:()=>active,persist:e=>{
    if(fail&&e.message==='late final fee') throw Error('not committed')
    writes.push(e)
  }})
  coalescer.push(event('activity',{},'pending activity'))
  active=false
  const late=event('usage',{amount:0.25,isFinal:true},'late final fee')
  assert.throws(()=>coalescer.push(late),/not committed/)
  assert.deepEqual(writes.map(row=>row.message),['pending activity'])
  assert.equal(coalescer.stats().activeRuns,1)
  fail=false
  coalescer.push(late)
  assert.deepEqual(writes.map(row=>row.message),['pending activity','late final fee'])
  assert.equal(coalescer.stats().activeRuns,0)
  assert.equal(coalescer.stats().activeStreams,0)
})

for(const eviction of ['terminal history rollover','idle reclaim'] as const) {
  test('writes the first quota reading without a baseline immediately after '+eviction,()=>{
    const {coalescer,writes,advance}=fixture({idleEvictMs:100})
    const quota=(usedPercent:number)=>coalescer.push(event('quota',{usedPercent}))
    const persisted=()=>writes.filter(row=>row.type==='quota').map(row=>[row.data?.usedPercent,row.coalescedCount])
    quota(95)
    if(eviction==='terminal history rollover') {
      coalescer.push(event('task.review'))
      for(let i=1;i<=1_024;i++) coalescer.push(event('task.review',{},'other terminal',{runId:'other-'+i}))
    } else {
      advance(100)
      coalescer.flushDue()
    }
    assert.equal(coalescer.stats().activeRuns,0)
    assert.equal(coalescer.stats().activeStreams,0)
    quota(79)
    const afterFirst=persisted()
    quota(78)
    coalescer.flushAll()
    assert.deepEqual({afterFirst,afterFlush:persisted()},{
      afterFirst:[[95,1],[79,1]],
      afterFlush:[[95,1],[79,1],[78,1]],
    })
  })
}

test('first observations of a new quota window establish a persisted baseline and can retry an uncommitted write',()=>{
  const writes:PersistedTelemetryEvent[]=[]
  let fail=false
  const {coalescer}=fixture({persist:e=>{
    if(fail) throw Error('not committed')
    writes.push(e)
  }})
  const reading=(second?:number)=>event('quota',{windows:[
    {id:'5h',usedPercent:30},
    ...(second===undefined ? [] : [{id:'week',usedPercent:second}]),
  ]})
  coalescer.push(reading())
  coalescer.flushAll()
  fail=true
  assert.throws(()=>coalescer.push(reading(19)),/not committed/)
  assert.equal(writes.length,1)
  fail=false
  coalescer.push(reading(19))
  assert.deepEqual(writes.map(row=>row.data?.windows),[reading().data?.windows,reading(19).data?.windows])
  coalescer.push(reading(20))
  coalescer.push(reading(21))
  assert.equal(writes.length,2,'same-band follow-ups still coalesce')
  coalescer.flushAll()
  assert.equal(writes.length,3)
  assert.equal(writes[2].coalescedCount,2)
  assert.deepEqual(writes[2].data?.windows,reading(21).data?.windows)
})
