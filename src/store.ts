import type { MilestoneChange, PlanOwnership } from './milestone-ownership.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Profile } from './contracts.ts'
import { prepareState } from './git.ts'
import { openStoreDatabase } from './repository-verification.ts'
import { redactSupervisorCredential } from './supervisor-credential.ts'
import { buildEventPage, decodeStoredText, eventIdentityFields, eventIdentityRedacted, eventPageLimit,
  redactForStorage, redactText, ROUTINE_TIMELINE_TICKS, secretKey, STORED_REDACTED,
  type EventPageOptions, type SnapshotEvent } from './snapshot-summary.ts'
import type { PolicySnapshot } from './delivery-policy.ts'

export const now = () => new Date().toISOString()
export const id = (prefix: string) => prefix + '-' + randomUUID().slice(0, 12)
const HANDOFF_EVIDENCE_POINT_LIMIT = 500
const HANDOFF_EVIDENCE_SUMMARY_LIMIT = 1200
// Keep the approvals inbox independent of noisy tool and model events.
const interactionEvent = "type IN ('approval','user_input','request.expired','user.answered','request.cancelled','request.resolved') OR json_extract(data,'$.resolvedRequestId') IS NOT NULL"
const deliveryFlowEvent = "type IN ('task.changes','assurance.repair','assurance.requested','role.review.bound','role.review.finished','role.review.blocked','workflow.step.created')"
function readDeliveryPolicy(value: unknown): PolicySnapshot | null {
  return value == null ? null : JSON.parse(String(value))
}
export function nonempty(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要填写' + name)
  return value.trim()
}
export function redact(text: string) {
  return redactText(text)
}
export function clipEventText(value:string, limit:number) {
  const text=redactForStorage(value)
  if(text.length<=limit) return text
  const markerStart=text.lastIndexOf(STORED_REDACTED,limit-1)
  return text.slice(0,markerStart>=0 && markerStart+STORED_REDACTED.length>limit ? markerStart : limit)
}
function safeData(data: any, transform: (text: string) => string, hidden: string, transformKey=transform): any {
  if (Array.isArray(data)) return data.map(value=>safeData(value,transform,hidden,transformKey))
  if (data && typeof data === 'object') {
    return Object.fromEntries(Object.entries(data).map(([key,value]) => [transformKey(key),
      secretKey(key) ? hidden : safeData(value,transform,hidden,transformKey)]))
  }
  return typeof data === 'string' ? transform(data) : data
}
export function decodeStoredData(data: any): any {
  return safeData(data,decodeStoredText,'[已隐藏]')
}
function readEvent(row: Record<string,unknown>):SnapshotEvent {
  const stored=JSON.parse(String(row.data)), data=decodeStoredData(stored)
  const event={...row,seq:Number(row.seq),message:decodeStoredText(String(row.message)),data}
  if (eventIdentityFields.some(key=>typeof stored?.[key]==='string' && stored[key]!==data[key]))
    Object.defineProperty(event,eventIdentityRedacted,{value:true})
  return event
}
const desktopDSH: Profile = {id:'dsh', name:'DSH 桌面账号', adapter:'dsh', provider:'deepseek-account', model:'deepseek-flash', effort:'max', permissionMode:'workspace-write'}
export interface HandoffExecutionRecord {
  runId: string
  status: string
  startedAt: string
  previousRunId: string | null
  sourceMissing: boolean
}
export interface HandoffExecutionHistory {
  initialRunId: string
  latestRunId: string
  total: number
  omitted: number
  items: HandoffExecutionRecord[]
}
export interface HandoffRoleIssueRecord {
  roleId: string
  decision: string
  runId: string
  childTaskId: string
  childRunId: string | null
  revision: string
  summary: string
  points: string[]
  eventSeq: number | null
  updatedAt: string
}
export interface HandoffFailureRecord {
  kind: 'review' | 'role-review' | 'test'
  summary: string
  eventSeq: number
  at: string
  roleId: string
}
export interface HandoffEvidenceSnapshot {
  executions: HandoffExecutionHistory
  roleIssues: HandoffRoleIssueRecord[]
  failureEvidence: HandoffFailureRecord | null
}
const officialCodexPresets:Profile[] = [
  {id:'codex-62-sol-max', name:'Codex · GPT-6.2 Sol / max（OpenAI）',
    adapter:'codex', provider:'openai', model:'gpt-6.2-sol', effort:'max', permissionMode:'workspace-write'},
  {id:'codex-63-astra-max', name:'Codex · GPT-6.3 Astra / max（OpenAI）',
    adapter:'codex', provider:'openai', model:'gpt-6.3-astra', effort:'max', permissionMode:'workspace-write'}
]
export const defaults: Profile[] = [
  {id:'codex', name:'Codex 原生配置', adapter:'codex', permissionMode:'workspace-write'},
  ...officialCodexPresets,
  desktopDSH,
  {...desktopDSH, id:'dsh-team', name:'DSH 桌面账号 · 共享任务', agentTeams:true},
  {id:'dsh-api', name:'DSH 官方 API', adapter:'dsh', provider:'deepseek-official', model:'deepseek-flash', effort:'max', permissionMode:'workspace-write'},
  {id:'opencodex', name:'OpenCodex（可选）', adapter:'opencodex', permissionMode:'workspace-write'}
]
export class Store {
  db: DatabaseSync
  root: string
  readonly publicationEvidence: ReturnType<typeof openStoreDatabase>
  private commitCallbacks: (()=>void)[]=[]
  private eventListeners = new Set<(event: any) => void>()
  constructor(root: string, {publicationRecoveryOnly = false} = {}) {
    this.root = root
    this.publicationEvidence = openStoreDatabase(publicationRecoveryOnly ? path.join(root, '.ao') : prepareState(root),
      publicationRecoveryOnly)
    this.db = this.publicationEvidence.db
    if (publicationRecoveryOnly) {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;')
      return
    }
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;')
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, acceptance TEXT NOT NULL, profileId TEXT NOT NULL, dependencies TEXT NOT NULL, status TEXT NOT NULL, requested INTEGER DEFAULT 0, priority INTEGER DEFAULT 0, updatedAt TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), previousRun TEXT, createdAt TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), attemptId TEXT NOT NULL REFERENCES attempts(id), status TEXT NOT NULL, profile TEXT NOT NULL, sessionId TEXT, cwd TEXT, workdir TEXT, branch TEXT, base TEXT, target TEXT, isolation TEXT, isolationSource TEXT, isolationReason TEXT, isolationBase TEXT, result TEXT, error TEXT, commitHash TEXT, startedAt TEXT NOT NULL, updatedAt TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, taskId TEXT, runId TEXT, type TEXT NOT NULL, message TEXT NOT NULL, data TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS task_runs ON runs(taskId,startedAt)',
      'CREATE INDEX IF NOT EXISTS task_events ON events(taskId,seq)',
      'CREATE INDEX IF NOT EXISTS legacy_run_events ON events(runId,seq) WHERE taskId IS NULL',
      "CREATE INDEX IF NOT EXISTS session_model_events ON events(runId,seq) WHERE type='session'",
      'CREATE INDEX IF NOT EXISTS inbox_events ON events(seq) WHERE '+interactionEvent,
      'CREATE INDEX IF NOT EXISTS delivery_flow_events ON events(taskId) WHERE '+deliveryFlowEvent,
      'CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, result TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS teamTasks (runId TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(runId,id))',
      'CREATE TABLE IF NOT EXISTS requests (runId TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(runId,id))',
      'CREATE TABLE IF NOT EXISTS moduleJobs (id TEXT PRIMARY KEY,moduleId TEXT NOT NULL,sourceTaskId TEXT REFERENCES tasks(id),payload TEXT NOT NULL,state TEXT NOT NULL,taskId TEXT REFERENCES tasks(id),error TEXT,createdAt TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS documentPaths(taskId TEXT NOT NULL REFERENCES tasks(id),path TEXT NOT NULL,commitHash TEXT NOT NULL,PRIMARY KEY(taskId,path))'
    ].join(';'))
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some(c=>c.name==='revision')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
    }
    const taskFields=this.db.prepare('PRAGMA table_info(tasks)').all().map(c=>c.name)
    for(const [name,definition] of [['kind',"TEXT NOT NULL DEFAULT 'worker'"],['sourceTaskId','TEXT REFERENCES tasks(id)'],['deliveryMode','TEXT']]) {
      if(!taskFields.includes(name)) this.db.exec('ALTER TABLE tasks ADD COLUMN '+name+' '+definition)
    }
    if (!this.db.prepare('PRAGMA table_info(runs)').all().some(c=>c.name==='resumedFrom')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN resumedFrom TEXT REFERENCES runs(id)')
    }
    if (!this.db.prepare('PRAGMA table_info(runs)').all().some(c=>c.name==='nativeTurnId')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN nativeTurnId TEXT')
    }
    const sessionFields=this.db.prepare('PRAGMA table_info(runs)').all().map(c=>c.name)
    for(const name of ['candidateSessionId','inheritedSessionId','formalSessionId']){
      if(!sessionFields.includes(name)) this.db.exec('ALTER TABLE runs ADD COLUMN '+name+' TEXT')
    }
    // 旧 Run 没有实际执行目录时回落到 cwd（原独立工作树根）。
    if (!this.db.prepare('PRAGMA table_info(runs)').all().some(c=>c.name==='workdir')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN workdir TEXT')
    }
    // 旧 Run 没有隔离策略时按独立工作树解释；新 Run 保存实际策略、来源、降级原因和基准。
    const runFields=this.db.prepare('PRAGMA table_info(runs)').all().map(c=>c.name)
    for(const [name,definition] of [['isolation','TEXT'],['isolationSource','TEXT'],['isolationReason','TEXT'],['isolationBase','TEXT'],['deliveryPolicy','TEXT']]) {
      if(!runFields.includes(name)) this.db.exec('ALTER TABLE runs ADD COLUMN '+name+' '+definition)
    }
    // Upgrade stored lists once. Keep existing IDs (including local customizations), order and selected default.
    if(!this.get('migration.codexOfficialPresets.v2')) this.transaction(()=>{
      if(this.get('migration.codexOfficialPresets.v2')) return
      const saved=this.get('profiles')
      if(Array.isArray(saved)) this.set('profiles',[...saved,...officialCodexPresets.filter(p=>!saved.some(v=>v?.id===p.id))])
      this.set('migration.codexOfficialPresets.v2',true)
    })
    this.db.exec('CREATE TRIGGER IF NOT EXISTS taskRevision AFTER UPDATE ON tasks WHEN NEW.revision=OLD.revision BEGIN UPDATE tasks SET revision=OLD.revision+1 WHERE id=NEW.id; END')
  }
  // The publisher writes the acceptance origin in its final authorization
  // transaction. Serialize the last policy check with competing gate writes.
  private readonly originGuard=new AsyncLocalStorage<{taskId:string,check:()=>boolean}>()
  guardPublishOrigin<T>(taskId:string,check:()=>boolean,work:()=>T):T {
    return this.originGuard.run({taskId,check},work)
  }
  transaction<T>(fn:()=>T):T {
    if(this.db.isTransaction) {
      const callbacks=this.commitCallbacks.length
      this.db.exec('SAVEPOINT ao_nested')
      try {const result=fn();this.db.exec('RELEASE ao_nested');return result}
      catch(e){
        this.commitCallbacks.length=callbacks
        this.db.exec('ROLLBACK TO ao_nested; RELEASE ao_nested');throw e
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    let result:T
    try {
      const guard=this.originGuard.getStore()
      const origin=guard && this.db.prepare(`SELECT p.operationId FROM publish_operations p
        JOIN publish_acceptance_origins a USING(operationId)
        WHERE p.taskId=? AND p.stage='prepared'`)
      const before=guard && origin?.get(guard.taskId)
      result=fn()
      if(guard && !before && origin?.get(guard.taskId) && !guard.check()){
        // Only snapshotAcceptance inserts an origin. Its boolean refusal lets
        // the Git adapter report authorization_stale before attempting CAS.
        // Never translate a transaction error or an unknown Git outcome.
        if(result!==true)throw Error('发布授权事务返回值异常')
        this.db.exec('ROLLBACK')
        this.commitCallbacks=[]
        return false as T
      }
      this.db.exec('COMMIT')
    }
    catch (err) { this.commitCallbacks=[];this.db.exec('ROLLBACK');throw err }
    const callbacks=this.commitCallbacks
    this.commitCallbacks=[]
    for(const callback of callbacks) callback()
    return result
  }
  readTransaction<T>(fn:()=>T):T {
    if(this.db.isTransaction) return fn()
    this.db.exec('BEGIN')
    try {
      const result=fn()
      this.db.exec('COMMIT')
      return result
    } catch(error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  afterCommit(callback:()=>void) {
    if(this.db.isTransaction) this.commitCallbacks.push(callback)
    else callback()
  }
  get(key:string, fallback:any=null):any {
    const row=this.db.prepare('SELECT value FROM config WHERE key=?').get(key)
    return row ? JSON.parse(String(row.value)) : fallback
  }
  set(key:string, value:any) {
    this.db.prepare('INSERT INTO config VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,redactSupervisorCredential(JSON.stringify(value)))
  }
  milestoneState(): {ownership?: PlanOwnership; pending?: {queueId?: string; revision: number; changes: MilestoneChange[]}} {
    return this.get('milestones.v1', {})
  }
  saveMilestones(ownership: PlanOwnership, changes: MilestoneChange[] = []) {
    this.set('milestones.v1',{ownership, pending:changes.length ? {queueId:randomUUID(), revision:ownership.revision, changes} : undefined})
  }
  profiles():Profile[] { return this.get('profiles',defaults) }
  task(taskId:string):any {
    const row=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId)
    if (!row) throw new Error('未找到任务 ' + taskId)
    return {...row, dependencies:JSON.parse(String(row.dependencies))}
  }
  tasks():any[] {
    return this.db.prepare('SELECT * FROM tasks ORDER BY priority DESC,rowid DESC').all().map(row=>({...row,dependencies:JSON.parse(String(row.dependencies))}))
  }
  runs(taskId?:string):any[] {
    const byRun=(table:'teamTasks'|'requests')=>{
      const groups=new Map<string,any[]>()
      const rows=taskId===undefined
        ? this.db.prepare('SELECT runId,data FROM '+table+' ORDER BY rowid').all()
        : this.db.prepare('SELECT runId,data FROM '+table+' WHERE runId IN (SELECT id FROM runs WHERE taskId=?) ORDER BY rowid').all(taskId)
      for(const r of rows){
        const key=String(r.runId), list=groups.get(key)??[];list.push(JSON.parse(String(r.data)));groups.set(key,list)
      }
      return groups
    }
    const team=byRun('teamTasks'), req=byRun('requests')
    const statement=this.db.prepare(`SELECT r.*, (SELECT json_extract(e.data,'$.model') FROM events e
      WHERE e.type='session' AND e.runId=r.id AND json_type(e.data,'$.model')='text' ORDER BY e.seq DESC LIMIT 1) AS reportedModel
      FROM runs r ${taskId===undefined?'':'WHERE r.taskId=?'} ORDER BY r.rowid DESC`)
    const rows=taskId===undefined?statement.all():statement.all(taskId)
    return rows.map(row=>({...row,profile:JSON.parse(String(row.profile)),
      reportedModel:typeof row.reportedModel==='string'?decodeStoredText(row.reportedModel):row.reportedModel,
      deliveryPolicy:readDeliveryPolicy(row.deliveryPolicy),
      nativeTeamTasks:(team.get(String(row.id))??[]).filter(x=>!x.deleted),
      pendingRequests:['running','waiting_user'].includes(String(row.status))?(req.get(String(row.id))??[]):[]}))
  }
  latest(taskId:string):any {
    const row=this.db.prepare('SELECT * FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(taskId)
    if (!row) throw new Error('任务还没有执行记录')
    return {...row,profile:JSON.parse(String(row.profile)),deliveryPolicy:readDeliveryPolicy(row.deliveryPolicy)}
  }
  run(runId:string):any {
    const row=this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
    if(!row) throw new Error('未找到对应的执行记录')
    return {...row,profile:JSON.parse(String(row.profile)),deliveryPolicy:readDeliveryPolicy(row.deliveryPolicy)}
  }
  latestDeliveryPolicy(taskId:string): PolicySnapshot | null {
    const row=this.db.prepare('SELECT deliveryPolicy FROM runs WHERE taskId=? AND deliveryPolicy IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(taskId)
    return readDeliveryPolicy(row?.deliveryPolicy)
  }
  hasDeliveryFlowHistory(taskId:string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM events e WHERE e.taskId=? AND ${deliveryFlowEvent}
      AND (e.type!='workflow.step.created' OR EXISTS (
        SELECT 1 FROM tasks child WHERE child.id=json_extract(e.data,'$.childTaskId') AND child.kind IN ('review','git')
      )) LIMIT 1`).get(taskId)
  }
  /**
   * 只读交接证据：本工单的执行来源、未通过的角色验收，以及最近一次显式
   * 登记的失败复核。不会扫描其他工单，也不会创建或更新任何记录。
   */
  handoffEvidence(taskId:string, runId?:string):HandoffEvidenceSnapshot {
    const tid=typeof taskId==='string'?taskId.trim():''
    const empty:HandoffEvidenceSnapshot={executions:{initialRunId:'',latestRunId:'',total:0,omitted:0,items:[]},roleIssues:[],failureEvidence:null}
    if(!tid) return empty
    const rows=this.db.prepare(`SELECT r.id,r.status,r.startedAt,r.attemptId,a.previousRun
      FROM runs r LEFT JOIN attempts a ON a.id=r.attemptId WHERE r.taskId=? ORDER BY r.rowid`).all(tid) as any[]
    if(!rows.length) return empty
    const known=new Set(rows.map(row=>String(row.id)))
    const all:HandoffExecutionRecord[]=rows.map(row=>{
      const previous=row.previousRun==null?'':String(row.previousRun).trim()
      return {runId:String(row.id),status:String(row.status),startedAt:String(row.startedAt),
        previousRunId:previous&&known.has(previous)?previous:null,sourceMissing:Boolean(previous)&&!known.has(previous)}
    })
    const limit=8
    const selected:HandoffExecutionRecord[]=[]
    const take=(value:HandoffExecutionRecord|undefined)=>{
      if(value&&selected.length<limit&&!selected.some(item=>item.runId===value.runId)) selected.push(value)
    }
    if(all.length>limit) {
      take(all[0])
      const selectedId=typeof runId==='string'?runId.trim():''
      if(selectedId) take(all.find(item=>item.runId===selectedId))
      for(let index=all.length-1;index>=0;index-=1) take(all[index])
    } else selected.push(...all)
    const order=new Map(all.map((item,index)=>[item.runId,index]))
    const items=selected.sort((left,right)=>(order.get(left.runId)??0)-(order.get(right.runId)??0))
    const executions:HandoffExecutionHistory={
      initialRunId:all[0].runId,
      latestRunId:all[all.length-1].runId,
      total:all.length,
      omitted:all.length-items.length,
      items
    }

    const roleIssues:HandoffRoleIssueRecord[]=[]
    const hasReviews=Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='role_reviews'").get())
    if(hasReviews) {
      try {
        const reviews=this.db.prepare(`SELECT roleId,runId,childTaskId,childRunId,decision,status,revision,evidence,result,finishedEventSeq,updatedAt
          FROM role_reviews WHERE taskId=? ORDER BY rowid DESC`).all(tid) as any[]
        const seen=new Set<string>()
        for(const row of reviews) {
          const roleId=String(row.roleId??'').trim()
          if(!roleId||seen.has(roleId)) continue
          seen.add(roleId)
          const decision=String(row.decision??'').trim()
          if(decision!=='changes'&&decision!=='blocked') continue
          let parsed:unknown[]=[]
          try {
            const value=JSON.parse(String(row.evidence??'[]'))
            if(Array.isArray(value)) parsed=value
          } catch { /* 旧记录没有可解析证据时按空要点处理。 */ }
          const points=parsed.filter(item=>typeof item==='string'&&item.trim())
            .map(item=>decodeStoredText(String(item)).trim().slice(0,HANDOFF_EVIDENCE_POINT_LIMIT)).slice(0,3)
          const summary=points.join('；').slice(0,HANDOFF_EVIDENCE_SUMMARY_LIMIT)||decodeStoredText(String(row.result??'')).trim().slice(0,HANDOFF_EVIDENCE_SUMMARY_LIMIT)
          const eventSeq=Number(row.finishedEventSeq)
          roleIssues.push({roleId,decision,runId:String(row.runId??'').trim(),
            childTaskId:String(row.childTaskId??'').trim(),
            childRunId:row.childRunId==null?null:String(row.childRunId),revision:String(row.revision??'').trim(),
            summary,points,eventSeq:Number.isSafeInteger(eventSeq)&&eventSeq>0?eventSeq:null,updatedAt:String(row.updatedAt??'')})
          if(roleIssues.length>=4) break
        }
      } catch { /* 旧库缺少角色证据列时保留执行来源，角色要点按缺失处理。 */ }
    }

    const failures:HandoffFailureRecord[]=[]
    for(const issue of roleIssues) {
      if(issue.eventSeq==null||!Number.isFinite(issue.eventSeq)) continue
      failures.push({kind:'role-review',summary:issue.summary,eventSeq:issue.eventSeq,at:issue.updatedAt,roleId:issue.roleId})
    }
    const recorded=this.db.prepare(`SELECT seq,at,message,data FROM events
      WHERE taskId=? AND type='review.recorded' ORDER BY seq DESC LIMIT 20`).all(tid) as any[]
    for(const row of recorded) {
      let data:any={}
      try { data=JSON.parse(String(row.data??'{}')) } catch { continue }
      if(data?.passed!==false&&data?.passed!==0) continue
      failures.push({kind:'review',summary:decodeStoredText(String(row.message??'')).trim().slice(0,HANDOFF_EVIDENCE_SUMMARY_LIMIT),
        eventSeq:Number(row.seq),at:String(row.at??''),roleId:''})
      break
    }
    const failureEvidence=failures.filter(item=>Number.isFinite(item.eventSeq))
      .sort((left,right)=>right.eventSeq-left.eventSeq)[0]??null
    return {executions,roleIssues,failureEvidence}
  }
  expireRequests(runId:string,taskId:string,reason:string) {
    const rows=this.db.prepare('SELECT id FROM requests WHERE runId=?').all(runId)
    for(const row of rows) this.event('request.expired',reason,taskId,runId,{requestId:row.id})
    this.db.prepare('DELETE FROM requests WHERE runId=?').run(runId)
  }
  markTask(taskId:string,status:string) {
    this.db.prepare('UPDATE tasks SET status=?,updatedAt=? WHERE id=?').run(status,now(),taskId)
  }
  markRun(runId:string,status:string) {
    this.db.prepare('UPDATE runs SET status=?,updatedAt=? WHERE id=?').run(status,now(),runId)
  }
  event(type:string,message:string,taskId?:string|null,runId?:string|null,data:any={}) {
    const at=now(), safe=safeData(data??{},value=>clipEventText(value,18000),STORED_REDACTED,redactForStorage)
    const text=clipEventText(String(message),20000), payload=JSON.stringify(safe)
    const info=this.db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
      .run(at,taskId??null,runId??null,type,text,payload)
    const seq=Number(info.lastInsertRowid)
    if(this.eventListeners.size) {
      const record=readEvent({seq,at,taskId:taskId??null,runId:runId??null,type,message:text,data:payload})
      for(const listener of this.eventListeners) {
        try { listener(record) } catch { /* an observer must not break event persistence */ }
      }
    }
    return seq
  }
  /** 只读事件观察点；监听器异常不会影响事件落盘，返回取消订阅函数。 */
  onEvent(listener:(event:any)=>void):()=>void {
    if(typeof listener!=='function') throw new Error('需要事件监听函数')
    this.eventListeners.add(listener)
    return ()=>{ this.eventListeners.delete(listener) }
  }
  events(after=0,taskId?:string,limit=300):any[] {
    const rows=this.db.prepare('SELECT * FROM events WHERE seq>? AND (? IS NULL OR taskId=?) ORDER BY seq LIMIT ?')
      .all(after,taskId??null,taskId??null,limit)
    return rows.map(readEvent)
  }
  eventBounds() {
    const row=this.db.prepare(`SELECT
      COALESCE((SELECT seq FROM events ORDER BY seq DESC LIMIT 1),0) AS highWaterSeq,
      COALESCE((SELECT seq FROM events ORDER BY seq LIMIT 1),0) AS earliestAvailableSeq`).get()!
    return {highWaterSeq:Number(row.highWaterSeq),earliestAvailableSeq:Number(row.earliestAvailableSeq)}
  }
  eventTail(highWaterSeq:number,limit:number):any[] {
    return this.db.prepare('SELECT * FROM events WHERE seq<=? ORDER BY seq DESC LIMIT ?').all(highWaterSeq,limit)
      .reverse().map(readEvent)
  }
  eventsInRange(afterSeq:number,highWaterSeq:number,limit?:number):any[] {
    if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<0)) throw RangeError('事件窗口上限须为非负整数')
    const sql='SELECT * FROM events WHERE seq>? AND seq<=? ORDER BY seq'
    const rows=limit===undefined?this.db.prepare(sql).all(afterSeq,highWaterSeq)
      :this.db.prepare(sql+' LIMIT ?').all(afterSeq,highWaterSeq,Math.min(limit,500))
    return rows.map(readEvent)
  }
  eventPage(options:EventPageOptions,maxBytes?:number) {
    const {taskId,runId,beforeSeq,afterSeq,limit}=options
    const scopes=taskId===undefined
      ?[{where:'1',params:[]}]
      :[{where:'taskId=?',params:[taskId]},
        {where:'taskId IS NULL AND runId IN (SELECT id FROM runs WHERE taskId=?)',params:[taskId]}]
    if(runId!==undefined) for(const scope of scopes) {
      scope.where+=' AND runId=?'
      scope.params.push(runId)
    }
    const routine=ROUTINE_TIMELINE_TICKS.map(()=>'(type=? AND message=?)').join(' OR ')
    const routineParams=ROUTINE_TIMELINE_TICKS.flat()
    const order=afterSeq===undefined?'DESC':'ASC'
    const bounds: string[]=[]
    const cursors: number[]=[]
    if(afterSeq!==undefined) {bounds.push(' AND seq>?');cursors.push(afterSeq)}
    if(beforeSeq!==undefined) {bounds.push(' AND seq<?');cursors.push(beforeSeq)}
    return this.readTransaction(()=>{
      const counts={totalCount:0,visibleTotalCount:0}
      for(const {where,params} of scopes) {
        const row=this.db.prepare('SELECT count(*) AS totalCount, count(*) FILTER (WHERE NOT ('+
          routine+')) AS visibleTotalCount FROM events WHERE '+where).get(...routineParams,...params)!
        counts.totalCount+=Number(row.totalCount)
        counts.visibleTotalCount+=Number(row.visibleTotalCount)
      }
      // Merge only sequence keys, then load payloads as the byte budget needs them.
      const keys=scopes.map(({where})=>'SELECT seq FROM events WHERE '+where+bounds.join('')).join(' UNION ALL ')
      const seqs=this.db.prepare(keys+' ORDER BY seq '+order+' LIMIT ?')
        .all(...scopes.flatMap(({params})=>[...params,...cursors]),eventPageLimit(limit)+1)
      const payload=this.db.prepare('SELECT * FROM events WHERE seq=?')
      function* candidates():IterableIterator<SnapshotEvent> {
        for(const {seq} of seqs) {
          yield readEvent(payload.get(seq)!)
        }
      }
      return buildEventPage(candidates(),options,counts,maxBytes)
    })
  }
  currentAcceptances():any[] {
    return this.db.prepare(`SELECT e.* FROM events e JOIN tasks t ON t.id=e.taskId
      JOIN runs r ON r.id=e.runId AND r.taskId=t.id
      WHERE e.type='task.accepted' AND t.status='done' AND r.status='succeeded'
      AND r.rowid=(SELECT max(rowid) FROM runs WHERE taskId=t.id)
      AND (json_type(e.data,'$.historicalOnly') IS NULL OR json_type(e.data,'$.historicalOnly')='false')
      ORDER BY e.seq`).all().map(readEvent)
  }
  recent():any[] {
    return this.db.prepare(`WITH recent AS (SELECT seq FROM events ORDER BY seq DESC LIMIT 180),
      inbox AS (SELECT seq FROM events WHERE ${interactionEvent} ORDER BY seq DESC LIMIT 180)
      SELECT * FROM events WHERE seq IN (SELECT seq FROM recent UNION SELECT seq FROM inbox) ORDER BY seq`).all()
      .map(readEvent)
  }
  recover(onRunLost?:(taskId:string,runId:string)=>void) {
    this.transaction(()=>{
      const pending=this.db.prepare("SELECT id,taskId FROM runs WHERE status IN ('starting','running','waiting_user','waiting_input','stopping')").all()
      for(const r of pending) {
        const runId=String(r.id), taskId=String(r.taskId)
        this.markRun(runId,'lost')
        this.expireRequests(runId,taskId,'原执行已离线，这条审批无法再回送')
        if(this.latest(taskId).id===runId && ['running','waiting_user','waiting_input'].includes(this.task(taskId).status))
          this.markTask(taskId,'blocked')
        onRunLost?.(taskId,runId)
        this.event('run.lost','调度重新启动，原执行的终态待核实。工作树与会话记录已保留。',String(r.taskId),String(r.id))
      }
    })
  }
}
