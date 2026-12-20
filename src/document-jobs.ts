import { listModules } from './modules.ts'
import { listDocuments, makeDocumentTask } from './documents.ts'
import { nonempty, now, redact } from './store.ts'
import type { Store } from './store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { redactSupervisorCredential } from './supervisor-credential.ts'

export const documentSettings = (store:Store) => store.get('docs.settings',{style:'markdown',template:'',revision:0})

export function saveDocumentSettings(store:Store,p:any) {
  const old=documentSettings(store)
  if(p.expectedRevision!==undefined && p.expectedRevision!==old.revision) throw Error('文档设置已变化，请刷新')
  const style=p.style??old.style, template=p.template??old.template
  if(!['markdown','microsoft','google','custom'].includes(style) || typeof template!=='string' || template.length>12000 ||
     (style==='custom' && !template.trim())) throw Error('请选择文档风格，自定义风格需填写模板')
  const value={style,template,revision:old.revision+1}
  store.set('docs.settings',value)
  store.event('docs.settings','更新项目文档风格',null,null,{style,revision:value.revision})
  return value
}

export function documentJobs(store:Store) {
  return store.db.prepare(`SELECT j.id,j.sourceTaskId,j.taskId,j.state,j.error,j.createdAt,
    t.title,t.status,s.title AS sourceTitle FROM moduleJobs j
    LEFT JOIN tasks t ON t.id=j.taskId LEFT JOIN tasks s ON s.id=j.sourceTaskId
    WHERE j.moduleId='docs' ORDER BY j.rowid DESC`).all()
}

export function documentPathsFromGitDiff(names:string) {
  return names.split('\0').filter(name=>/\.(md|markdown|mdown|mkd)$/i.test(name))
}

export function recordDocumentPaths(db:Pick<DatabaseSync,'prepare'>,taskId:string,names:readonly string[],
  commit:string,historicalOnly=false) {
  const save=db.prepare(historicalOnly
    ? 'INSERT INTO documentPaths VALUES(?,?,?) ON CONFLICT(taskId,path) DO NOTHING'
    : 'INSERT OR REPLACE INTO documentPaths VALUES(?,?,?)')
  for(const path of names) save.run(taskId,path,commit)
}
export function documentLinks(store:Store) {
  const byPath=new Map<string,any[]>()
  const rows=store.db.prepare(`SELECT d.path,d.commitHash AS commitId,t.id,t.title,t.status,t.updatedAt,t.sourceTaskId
    FROM documentPaths d JOIN tasks t ON t.id=d.taskId ORDER BY t.rowid DESC`).all()
  for(const row of rows) {
    const key=String(row.path), tasks=byPath.get(key)??[]
    tasks.push({id:row.id,title:row.title,status:row.status,commit:row.commitId,updatedAt:row.updatedAt})
    if(row.sourceTaskId && !tasks.some(t=>t.id===row.sourceTaskId)) {
      const source=store.task(String(row.sourceTaskId))
      tasks.push({id:source.id,title:source.title,status:source.status,updatedAt:source.updatedAt})
    }
    byPath.set(key,tasks)
  }
  return [...byPath].map(([path,tasks])=>({path,tasks}))
}

// Capture the module revision and the source commit in the same transaction as acceptance.
export function queueDocumentJob(store:Store,key:string,source:any,manual=false,event='task.accepted',changed=true) {
  const previous=store.db.prepare('SELECT id FROM moduleJobs WHERE id=?').get(key)
  if(previous) return key
  const mod=listModules(store).find(m=>m.id==='docs')
  if(!mod?.enabled) {
    if(manual) throw Error('文档 Agent 已关闭')
    return null
  }
  if(!manual) {
    const trigger=mod.trigger
    const match=typeof trigger==='object' ? trigger.events.includes(event) :
      event==='task.accepted' && (trigger==='auto' || (trigger==='milestone' && changed))
    if(!match) return null
  }
  const safeSource=typeof source?.result==='string'?{...source,result:redact(source.result)}:source
  const payload=redactSupervisorCredential(JSON.stringify({module:mod,source:safeSource,settings:documentSettings(store)}))
  store.db.prepare('INSERT INTO moduleJobs(id,moduleId,sourceTaskId,payload,state,createdAt) VALUES(?,?,?,?,?,?)')
    .run(key,'docs',source?.id??null,payload,'pending',now())
  store.event('docs.queued',manual?'已请求更新项目文档':'已登记文档更新',source?.id??null,null,{requestId:key,sourceEvent:manual?'manual':event})
  return key
}

export function deliverDocumentJob(store:Store,key:string,create:(spec:any)=>any,defaultProfile:string) {
  const job=store.db.prepare('SELECT * FROM moduleJobs WHERE id=?').get(key)
  if(!job) throw Error('找不到文档更新请求')
  if(job.taskId) return store.task(String(job.taskId))
  const payload=JSON.parse(redactSupervisorCredential(String(job.payload)))
  try {
    const files=listDocuments(store.root)
    const spec=makeDocumentTask({module:payload.module,source:payload.source,style:payload.settings.style,
      template:payload.settings.template,requestId:key,docs:files})
    return store.transaction(()=>{
      const existing=store.db.prepare('SELECT taskId FROM moduleJobs WHERE id=?').get(key)
      if(existing?.taskId) return store.task(String(existing.taskId))
      if(!listModules(store).find(m=>m.id==='docs')?.enabled) throw Error('文档 Agent 已关闭')
      const dependencies=job.sourceTaskId && store.task(String(job.sourceTaskId)).status==='done'?spec.dependencies:[]
      const task=create({...spec,prompt:redact(spec.prompt),dependencies,requestId:key,profileId:payload.module.profileId||defaultProfile,
        kind:'docs',sourceTaskId:job.sourceTaskId})
      store.db.prepare("UPDATE moduleJobs SET state='created',taskId=?,error=NULL WHERE id=?").run(task.id,key)
      store.db.prepare('UPDATE tasks SET requested=1 WHERE id=?').run(task.id)
      store.event('docs.created','已创建文档 Agent 工单',task.id,null,{sourceTaskId:job.sourceTaskId,requestId:key})
      return store.task(task.id)
    })
  } catch(e) {
    const message=redact((e as Error).message)
    store.db.prepare("UPDATE moduleJobs SET state='failed',error=? WHERE id=? AND taskId IS NULL").run(message,key)
    store.event('docs.failed',message,job.sourceTaskId as string|null,null,{requestId:key})
    throw e
  }
}

export function documentRequestId(value:unknown) {
  const id=nonempty(value,'文档请求 ID')
  if(id.length>180) throw Error('文档请求 ID 过长')
  return 'docs:manual:'+id
}
