import { readFileSync, existsSync, realpathSync, statSync, lstatSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { verifyElectronDist } from '../scripts/electron-integrity.mjs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { call, ensureServer, isLongOperation, projectCommandTimeout, projectRoot } from './transport.mjs'
import { redactSupervisorCredential } from './supervisor-credential.ts'
import { buildProjectBrief, formatProjectBrief, relatedTaskBriefs } from './project-brief.ts'
import { initializePublication, publicationStatus, recoverArchiveWal, verifyLegacyLibraries } from './repository-verification.ts'

const args=process.argv.slice(2)
function take(name:string) {
  const i=args.indexOf('--'+name)
  if(i<0)return undefined
  const value=args[i+1];if(!value||value.startsWith('--'))throw new Error('缺少 --'+name+' 参数')
  args.splice(i,2);return value
}
function takeScopeNote() {
  const i=args.findIndex(arg=>arg==='--scope-note'||arg.startsWith('--scope-note='))
  if(i<0)return undefined
  const inline=args[i]!=='--scope-note'
  // --project was extracted globally; it must not hide a missing value.
  const value=inline?args[i].slice('--scope-note='.length):process.argv[process.argv.indexOf('--scope-note')+1]
  if(value===undefined||(!inline&&value.startsWith('--')))throw Error('缺少 --scope-note 参数')
  if(args.slice(i+1).some(arg=>arg==='--scope-note'||arg.startsWith('--scope-note=')))throw Error('重复的 --scope-note 参数')
  args.splice(i,inline?1:2)
  return value
}
function flag(name:string) {const i=args.indexOf('--'+name);if(i<0)return false;args.splice(i,1);return true}
const usage=[
 '调度 · 项目命令行（所有命令支持 --project 目录）',
 'ao ui | status | doctor | worktrees | bind [原生聊天ID] | server',
 'ao worktrees plan [--limit 1..200] [--offset N] [--json]',
 'ao worktrees clean --file 确认JSON [--apply]（仅接受所选 [{id,fingerprint}]；默认只预演）',
 'ao create --title 标题 (--prompt 说明 | --prompt-file 文件) (--accept 验收条件 | --accept-file 文件) [--profile 配置] [--depends T-ID,T-ID]',
 'ao dispatch 任务ID [--profile 配置] | steer 任务ID --text 补充 | cancel 任务ID',
 'ao review 任务ID [--request-id 操作ID] | preflight 任务ID | accept 任务ID --revision 差异版本 --summary 验收依据 [--request-id 操作ID]',
 'ao operation-status 操作ID（等待结果、断线、超时后查询，不重新提交）',
  'ao project-init --project 目录 [--allow-empty-dir] [--initial-commit]（默认仅限尚不存在的目录） | publication-status',
  'ao publication-verify --file 库清单与授权JSON | publication-recover [--state 归档库目录] | publication-resolve --file 人工核验JSON',
 'ao milestones | assurance 任务ID [--mode quality|integrate --revision 工单修订号 [--scope-note 说明（省略保留，--scope-note= 清空）] [--repair-override --source-revision 版本 --note 说明]]',
 'ao checkpoint [--json] | task 任务ID [--json] | brief [任务ID] [--from Git提交] [--json]',
 'ao assurance retry 角色工单ID [--profile 执行配置] [--repair-override --source-revision 版本 --note 说明] | assurance limit [--max-repair-rounds 1..50]',
 'ao advisor [show 咨询ID | create --question 问题 [--target 外部AI] [--file 项目内路径]… | answer 咨询ID --revision 修订号 (--text 答复 | --stdin)]',
 'ao changes 任务ID --text 返工原因 [--profile 配置] | resume 任务ID [--from-run 运行ID] [--text 说明]',
 'ao history 运行ID [--action 操作] | sync 运行ID | approvals',
 'ao events [--after 序号] [--task 任务ID] | wait [--after 序号] [--task 任务ID] [--seconds 50] [--events 类型1,类型2] [--json]',
 'ao answer 运行ID --request 请求ID --value 答复 | plugins [enable|disable 适配器]',
 'ao rpc 方法名 [--json 参数JSON | --file JSON文件 | --stdin]（PowerShell 建议 --stdin） | shutdown [drain|stop]',
 '原生聊天通过 CODEX_THREAD_ID 或 AO_SUPERVISOR_CREDENTIAL 接入项目总控授权。',
 '签发凭据使用人工入口 ao rpc supervisor.credential，参数 expectedBindingRevision 为当前绑定代次。'
].join('\n')
function formatTaskSummary(view:any) {
 const task=view.task, run=view.run, lines=[
   `工单 ${task.id} · ${task.title}`,
   `状态 ${task.status} · 修订 ${task.revision} · 类型 ${task.kind} · 配置 ${task.profileId||'-'}`,
   `父单 ${task.parentId||'-'} · 依赖 ${task.dependencies?.length?task.dependencies.join(','):'-'} · 更新 ${task.updatedAt||'-'}`
 ]
 if(run) {
   lines.push(`最新执行 ${run.id} · ${run.status} · 分支 ${run.branch||'-'} · 会话 ${run.sessionId||'-'} · 提交 ${run.commitHash||'-'}`)
   if(run.cwd)lines.push(`执行目录 ${run.cwd}`)
   if(run.nativeTurnId)lines.push(`原生回合 ${run.nativeTurnId}`)
   if(run.error)lines.push(`执行错误 ${run.error}`)
 } else lines.push('最新执行 -')
 const latest=view.assurance.latest??{}
 const plan=view.assurance.plan
 const steps=(view.assurance.steps??[]).map((step:any)=>step.moduleId+'='+String(step.childTaskId??'-'))
 const reviewStep=(view.assurance.steps??[]).find((step:any)=>step.moduleId==='review')
 const reviewSettled=!reviewStep||['done','accepted','completed','cancelled','superseded'].includes(String(reviewStep.status??''))
 const autoReviewed=(view.events??[]).some((event:any)=>event.type==='quality.auto.requested')
 const decisions=Object.entries(latest).map(([role,review]:any)=>{
   const val=String(review?.decision??review?.status??'-')
   return role+'='+val+(role==='review'&&val==='pass'&&!reviewSettled?'（角色登记中，请待步骤完成后再验收）':'')
 })
 lines.push(`验收计划 ${plan?`${plan.runId??'-'} @ ${plan.revision??'-'}`:'-'}`)
 lines.push(`角色步骤 ${steps.length?steps.join(', '):'-'}${task.status==='review'&&autoReviewed?' · 已自动送审，无需重复送审':''}`)
 lines.push(`最新验收 ${decisions.length?decisions.join(', '):'-'} · 返工 ${view.assurance.repairs.length} 项`)
 lines.push(`待审批 ${view.approvals.length} 项 · 提问 ${view.questions.length} 项`)
 lines.push('最近事件')
 if(view.events.length) for(const event of view.events) lines.push(`  ${event.at} ${event.type} ${event.message}`)
 else lines.push('  -')
 if(view.eventsTruncated) lines.push('事件已截断 · 仅显示已读取的部分事件')
 return lines.join('\n')
}
const decidedStepStatuses=new Set(['pass','passed','done','accepted','completed','changes','changes_requested',
  'blocked','failed','cancelled','superseded'])
const eventPageSize=500
const eventPageLimit=400
const eventTailSpan=eventPageSize*20
const offlineTaskMessage='项目服务当前离线，只读命令 ao task 不会自动启动服务，请先启动服务'
function isOfflineServiceError(error:any) {
 const code=String(error?.code??'')
 const message=String(error?.message??'')
 return ['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','EHOSTUNREACH'].includes(code)||
   message.includes('连接已关闭')||message.includes('连接被拒绝')
}
async function readTaskEvents(root:string,taskId:string,nativeContext:any) {
 const events:any[]=[]
 let after=0
 let truncated=false
 // 单页上限会截断高频 activity，按 seq 翻页直到追上当前最新批次；上限防止持续写入时死循环。
 for(let page=0;page<eventPageLimit;page+=1) {
   const batch=await call(root,'events',{taskId,after,limit:eventPageSize},30000,nativeContext)
   if(!Array.isArray(batch)||!batch.length)break
   events.push(...batch)
   const last=Number(batch[batch.length-1]?.seq)
   if(!Number.isFinite(last)||last<=after)break
   after=last
   if(batch.length<eventPageSize)break
   if(page===eventPageLimit-1)truncated=true
 }
 return {events,truncated}
}
function mergeEventsBySeq(...lists:any[][]) {
 const bySeq=new Map<number,any>()
 for(const event of lists.flat()) {
   const seq=Number(event?.seq)
   if(Number.isFinite(seq))bySeq.set(seq,event)
 }
 return [...bySeq.values()].sort((left,right)=>Number(left.seq)-Number(right.seq))
}
async function readRecentTaskEvents(root:string,taskId:string,highWater:number,nativeContext:any) {
 const events:any[]=[]
 let after=Math.max(0,highWater-eventTailSpan)
 for(let page=0;page<eventPageLimit&&after<highWater;page+=1) {
   const batch=await call(root,'events',{taskId,after,limit:eventPageSize},30000,nativeContext)
   if(!Array.isArray(batch)||!batch.length)break
   events.push(...batch)
   const last=Number(batch[batch.length-1]?.seq)
   if(!Number.isFinite(last)||last<=after)break
   after=last
   if(batch.length<eventPageSize)break
 }
 return events
}
function taskAssurance(task:any,taskEvents:any[],tasks:any[],allRuns:any[]) {
 const steps=Array.isArray(task.workflow)?task.workflow.map((step:any)=>{
   const childTaskId=step?.childTaskId?String(step.childTaskId):null
   const child=childTaskId?tasks.find(item=>item.id===childTaskId):undefined
   return {id:String(step?.id??''),moduleId:String(step?.moduleId??''),status:String(step?.status??''),
     childTaskId,child:child?{id:child.id,title:child.title,status:child.status}:null}
 }):[]
 const requestedEvent=[...taskEvents].reverse().find(event=>event.type==='assurance.requested')
 const requested=requestedEvent?{at:requestedEvent.at,runId:requestedEvent.runId??null,
   message:requestedEvent.message,...(requestedEvent.data??{})}:null
 const plan=requestedEvent?(()=>{
   const data=requestedEvent.data??{}
   const roles=Array.isArray(data.roles)?data.roles.map((role:any)=>String(role)):[]
   const stepIds:Record<string,string>={}
   for(const role of roles) {
     const step=[...steps].reverse().find((item:any)=>item.moduleId===role)
     if(step)stepIds[role]=step.id
   }
   return {taskId:task.id,runId:requestedEvent.runId??null,revision:data.revision??null,
     targetHead:data.targetHead??null,steps:stepIds,integrate:!!data.integrate,requestedAt:requestedEvent.at}
 })():null
 const latestRun=allRuns.find((run:any)=>run.taskId===task.id)
 const currentPlan=plan&&latestRun&&plan.runId===latestRun.id?plan:null
 const findStep=(roleId:string)=>{
   const plannedId=currentPlan?.steps?.[roleId]
   return (plannedId?steps.find((step:any)=>step.id===plannedId):undefined)??
     [...steps].reverse().find((step:any)=>step.moduleId===roleId)
 }
 const latest:Record<string,any>={}
 // 只认当前 Run、当前验收版本和当前角色子单绑定的结论，旧版通过不能回显到新一轮待审。
 for(const event of taskEvents) {
   if(event.type!=='role.review.finished'&&event.type!=='role.review.blocked')continue
   const data=event.data??{}
   const roleId=String(data.roleId??'')
   if(!roleId||!latestRun||event.runId!==latestRun.id)continue
   if(currentPlan&&data.revision!==currentPlan.revision)continue
   const step=findStep(roleId)
   if(!step||!step.childTaskId||step.childTaskId!==String(data.childTaskId??''))continue
   if(!currentPlan&&step.snapshot?.revision&&data.revision!==step.snapshot.revision)continue
   const childRunId=data.childRunId?String(data.childRunId):''
   if(!childRunId)continue
   const childRun=allRuns.find((run:any)=>run.id===childRunId)
   if(!childRun||childRun.taskId!==String(data.childTaskId??''))continue
   const childLatest=allRuns.find((run:any)=>run.taskId===childRun.taskId)
   if(childLatest&&childLatest.id!==childRunId)continue
   const decision=data.decision??(event.type==='role.review.blocked'?'blocked':null)
   latest[roleId]={...data,roleId,status:decision??'pending',decision,at:event.at,runId:event.runId??null}
 }
 const roleIds=new Set<string>([...Object.keys(currentPlan?.steps??{}),
   ...steps.filter((step:any)=>['review','git'].includes(step.moduleId)).map((step:any)=>step.moduleId)])
 for(const roleId of roleIds) {
   if(!roleId||latest[roleId])continue
   const step=findStep(roleId)
   if(step&&!decidedStepStatuses.has(step.status.toLowerCase())) latest[roleId]={roleId,status:'pending',decision:null,
     childTaskId:step.childTaskId??null,childRunId:null,runId:currentPlan?.runId??latestRun?.id??null,
     revision:currentPlan?.revision??step.snapshot?.revision??null,at:null}
 }
 const repairs=taskEvents.filter(event=>event.type==='assurance.repair').map(event=>{
   const childTaskId=String(event.data?.childTaskId??'')
   const child=tasks.find(item=>item.id===childTaskId)
   return {id:childTaskId||null,runId:event.runId??null,revision:event.data?.revision??null,
     origin:event.data?.origin??null,at:event.at,
     child:child?{id:child.id,title:child.title,status:child.status}:null}
 }).reverse()
 return {requested,plan,steps,latest,repairs}
}
export interface UiLaunchSpec {
  exe: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  project: string | null
}
export function uiLaunchSpec(
  cliArgs: string[],
  cwd: string,
  app: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  nodeBin: string = process.execPath
): UiLaunchSpec {
  const appDir=path.resolve(app)
  const exe=[baseEnv.AO_ELECTRON,path.join(appDir,'node_modules','electron','dist','electron.exe'),
    baseEnv.LOCALAPPDATA?path.join(baseEnv.LOCALAPPDATA,'AgentOrchestrator','desktop-runtime','node_modules','electron','dist','electron.exe'):undefined]
    .find((v):v is string=>Boolean(v&&existsSync(v)))
  if(!exe)throw new Error('未找到桌面运行文件。请运行 npm run setup:desktop，然后重试。')
  let explicitProject:string|undefined
  for(let i=0;i<cliArgs.length;i+=1) {
    const token=cliArgs[i]
    if(token==='--project') {
      const value=cliArgs[i+1]
      if(!value||value.startsWith('--'))throw new Error('缺少 --project 参数')
      explicitProject=value
      i+=1
    } else if(token.startsWith('--project=')) {
      const value=token.slice('--project='.length)
      if(!value)throw new Error('缺少 --project 参数')
      explicitProject=value
    }
  }
  let project:string|null=null
  let launchCwd=appDir
  if(explicitProject!==undefined) {
    const resolved=path.resolve(cwd,explicitProject)
    try {project=projectRoot(resolved)} catch {project=resolved}
    try {if(statSync(project).isDirectory())launchCwd=project} catch {launchCwd=appDir}
  } else {
    try {
      const root=projectRoot(path.resolve(cwd))
      project=root
      launchCwd=root
    } catch {
      project=null
      launchCwd=appDir
    }
  }
  const env:NodeJS.ProcessEnv={...baseEnv,AO_NODE_BIN:nodeBin};delete env.ELECTRON_RUN_AS_NODE
  const launchArgs=[path.join(appDir,'desktop','main.cjs')]
  if(project!==null)launchArgs.push('--project='+project)
  return {exe,args:launchArgs,cwd:launchCwd,env,project}
}
// Keep pure lookup separate: even AO_ELECTRON must launch the exact file
// which was checked, never a neighbouring executable or a PATH lookup.
export function verifiedUiExecutable(candidate:string) {
  const exe=path.resolve(candidate)
  if(path.basename(exe)!=='electron.exe')throw Error('桌面运行文件必须为 electron.exe')
  verifyElectronDist(path.dirname(exe))
  return exe
}
async function main() {
 const codexThreadId=process.env.CODEX_THREAD_ID||undefined
 const credential=process.env.AO_SUPERVISOR_CREDENTIAL
 delete process.env.AO_SUPERVISOR_CREDENTIAL
 delete process.env.CODEX_THREAD_ID
 const nativeContext=codexThreadId!==undefined||credential!==undefined ? {codexThreadId,credential} : undefined
 const explicitProject=take('project')
 const command=args.shift()||'help'
 if(command==='help'||command==='--help'||command==='-h'){console.log(usage);return}
 const app=fileURLToPath(new URL('../',import.meta.url))
 if(command==='ui'){
   const uiArgs=explicitProject!==undefined?['--project',explicitProject,...args]:args
   const spec=uiLaunchSpec(uiArgs,process.cwd(),app,process.env,process.execPath)
   const child=spawn(verifiedUiExecutable(spec.exe),spec.args,{cwd:spec.cwd,env:spec.env,windowsHide:false,detached:true,stdio:'ignore'})
   await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject)})
   child.unref();console.log('已启动项目看板');return
 }
 const directory=explicitProject||process.cwd()
  if(command==='project-init'){
    const allowExistingEmptyDir=flag('allow-empty-dir'),createInitialCommit=flag('initial-commit')
    const expectedId=take('expected-empty-id')
    if(nativeContext||!explicitProject||args.length)throw Error('请在人工终端使用 project-init --project 目录 [--allow-empty-dir] [--initial-commit]')
    // Recheck the desktop pick after process startup, before the synchronous
    // root/empty-directory checks and .git reservation in initializePublication.
    if(expectedId!==undefined){
      const stat=lstatSync(directory,{bigint:true})
      if(!allowExistingEmptyDir||!stat.isDirectory()||stat.isSymbolicLink()||
          expectedId!==stat.dev+':'+stat.ino)throw Error('初始化目录身份已变化，请重新选择')
    }
    console.log(JSON.stringify(await initializePublication(path.resolve(directory),{allowExistingEmptyDir,createInitialCommit}),null,2))
    return
  }
 let root:string
 try { root=projectRoot(directory) } catch (error:any) {
   const msg=String(error?.message??error)
   if(!explicitProject&&/not a git repository/i.test(msg)) {
     throw Error('当前目录不是 Git 仓库，请传入 --project "项目根目录"。若在 Windows PowerShell 通过 ao.cmd 传入了多行文本，换行可能截断后续 --project 参数，请改用单行文本或 --prompt-file / --accept-file / --stdin。')
   }
   throw error
 }
  if(command==='publication-status'){
    if(args.length)throw Error('publication-status 不接收其他参数')
    console.log(redactSupervisorCredential(JSON.stringify(await publicationStatus(root),null,2)))
    return
  }
  if(command==='publication-verify'||command==='publication-resolve'){
    if(nativeContext)throw Error('请从人工终端核验发布')
    const file=take('file')
    if(!file||args.length)throw Error('请用 --file 提供核验 JSON')
    const input=JSON.parse(readFileSync(file,'utf8'))
    if(command==='publication-verify'){
      console.log(redactSupervisorCredential(JSON.stringify(await verifyLegacyLibraries(root,input),null,2)))
      return
    }
    await ensureServer(root)
    console.log(redactSupervisorCredential(JSON.stringify(await call(root,'publication.resolve',input),null,2)))
    return
  }
  if(command==='publication-recover'){
    const archived=take('state')
    if(nativeContext||args.length)throw Error('请停掉调度后从人工终端运行 publication-recover')
    if(archived) {
      console.log(redactSupervisorCredential(JSON.stringify(await recoverArchiveWal(root,archived),null,2)))
      return
    }
    const {Core}=await import('./core.ts')
    const result=await recoverArchiveWal(root,path.join(root,'.ao'),lease=>Core.recoverOfflinePublications(root,lease))
    console.log(redactSupervisorCredential(JSON.stringify(result,null,2)))
    return
  }
 if(command==='server'){process.argv=[process.argv[0],'server',root];await import('./server.ts');return}
 if(command==='brief'){
   const asJson=flag('json'),from=take('from'),taskId=args.shift()
   if(args.length)throw Error('未识别的参数 '+args.join(' '))
   let snapshot:any=null,task:any=null,previousCwd:string|undefined,previousRef:string|undefined=from||undefined
   if(taskId){
     await ensureServer(root)
     snapshot=await call(root,'snapshot',{},30000)
     task=snapshot.tasks.find((item:any)=>item.id===taskId)
     if(!task)throw Error('未找到任务 '+taskId)
     const runs=snapshot.runs.filter((item:any)=>item.taskId===taskId)
     const previous=runs[1]
     previousCwd=!from&&typeof previous?.cwd==='string'&&existsSync(previous.cwd)?previous.cwd:undefined
     previousRef=from||previous?.base||undefined
   }
   const cwd=task?snapshot.runs.find((item:any)=>item.taskId===task.id)?.cwd:root
   const brief=buildProjectBrief({cwd:cwd&&existsSync(cwd)?cwd:root,projectRoot:root,previousCwd,previousRef,
     relatedTasks:task?relatedTaskBriefs(snapshot.tasks,task.id):[]})
   console.log(redactSupervisorCredential(asJson?JSON.stringify(brief,null,2):
     (task?'任务  '+task.id+'  '+task.title+'\n':'')+formatProjectBrief(brief)))
   return
 }
 if(command==='task'){
   const asJson=flag('json'),taskId=args.shift()
   if(!taskId)throw Error('请指定工单 ID')
   if(args.length)throw Error('未识别的参数 '+args.join(' '))
   let snapshot:any,task:any,page:any
   try {
     ;[snapshot,task,page]=await Promise.all([
       call(root,'snapshot',{},30000,nativeContext),
       call(root,'task.details',{id:taskId},30000,nativeContext),
       readTaskEvents(root,taskId,nativeContext)
     ])
   } catch(error) {
     if(isOfflineServiceError(error)) throw Error(offlineTaskMessage)
     throw error
   }
   let events=Array.isArray(page?.events)?page.events:[]
   const eventsTruncated=page?.truncated===true
   // 达到分页上限时再补读初始快照最近一段事件，避免只保留最早批次而漏掉近期关键事件。
   if(eventsTruncated) {
     const highWater=Math.max(0,...(Array.isArray(snapshot.events)?snapshot.events:[])
       .map((event:any)=>Number(event?.seq)||0))
     if(highWater>0) {
       try {events=mergeEventsBySeq(events,await readRecentTaskEvents(root,taskId,highWater,nativeContext))}
       catch(error) {
         if(isOfflineServiceError(error)) throw Error(offlineTaskMessage)
         throw error
       }
     }
   }
   const runs=(snapshot.runs??[]).filter((item:any)=>item.taskId===taskId)
   const latestRun=runs[0]
   const eventTypes=new Map<string,string>()
   for(const event of events) if(event.type==='approval'||event.type==='user_input'){
     const requestId=event.data?.requestId??event.data?.id
     if(requestId!=null)eventTypes.set(String(requestId),String(event.type))
   }
   const pending=runs.flatMap((item:any)=>(item.pendingRequests??[]).map((request:any)=>({runId:item.id,...request})))
   const isApproval=(request:any)=>{
     const requestId=String(request.requestId??request.id??'')
     const type=eventTypes.get(requestId)
     if(type)return type==='approval'
     if(request.interactionType)return String(request.interactionType).endsWith('approval')
     if(typeof request.approval==='boolean')return request.approval
     const choices=[...(Array.isArray(request.decisions)?request.decisions:[]),
       ...(Array.isArray(request.options)?request.options:[])].map((value:any)=>String(value).toLowerCase())
     return choices.some((value:string)=>['accept','allowed-once','reject','rejected','decline',
       'cancel','cancelled','allow','deny'].includes(value))
   }
   const approvals=pending.filter(isApproval)
   const questions=pending.filter((request:any)=>!isApproval(request))
   const view={task:{id:task.id,title:task.title,status:task.status,revision:task.revision,
     kind:task.kind,profileId:task.profileId,parentId:task.parentId??null,
     dependencies:task.dependencies??[],updatedAt:task.updatedAt},
     run:latestRun?{id:latestRun.id,status:latestRun.status,cwd:latestRun.cwd,branch:latestRun.branch,
       sessionId:latestRun.sessionId,nativeTurnId:latestRun.nativeTurnId,error:latestRun.error,
       commitHash:latestRun.commitHash}:null,
     assurance:taskAssurance(task,events,snapshot.tasks??[],snapshot.runs??[]),
     approvals,questions,
     events:events.filter((event:any)=>event.type!=='activity').slice(-5),
     eventsTruncated}
   console.log(redactSupervisorCredential(asJson?JSON.stringify(view,null,2):formatTaskSummary(view)))
   return
 }
 let method:string,p:any={},timeout=30000,policyOnly=false
 let waitFilter:{types:Set<string>,after:number,timeoutMs:number,taskId?:string}|undefined
 switch(command){
   case 'status':method='snapshot';break
   case 'checkpoint':flag('json');method='supervisor.state';p={checkpoint:true};break
   case 'doctor':method='plugins.refresh';timeout=60000;break
   case 'bind': {
     const expected=take('binding-revision'), control=take('control-revision')
     const parseRevision=(value:string)=>{
       const number=Number(value)
       if(!/^\d+$/.test(value)||!Number.isSafeInteger(number))throw Error('无效的总控修订号')
       return number
     }
     method='project.bind'
     p={harness:take('harness')||'codex',requestId:take('request-id')||randomUUID(),
       threadId:args.shift()||codexThreadId}
     if(expected!==undefined) p.expectedBindingRevision=expected==='null'?null:parseRevision(expected)
     if(control!==undefined) p.expectedControlRevision=parseRevision(control)
     break
   }
   case 'create':{
     const promptText=take('prompt'),promptFile=take('prompt-file')
     const acceptText=take('accept'),acceptFile=take('accept-file')
     if(promptText!==undefined&&promptFile!==undefined)throw Error('请只使用 --prompt 或 --prompt-file 之一')
     if(acceptText!==undefined&&acceptFile!==undefined)throw Error('请只使用 --accept 或 --accept-file 之一')
     method='task.create'
     p={title:take('title'),prompt:promptFile!==undefined?readFileSync(promptFile,'utf8'):promptText,
       acceptance:acceptFile!==undefined?readFileSync(acceptFile,'utf8'):acceptText,
       profileId:take('profile'),requestId:take('request-id'),dependencies:(take('depends')||'').split(',').filter(Boolean)}
     break
   }
   case 'dispatch':method='task.dispatch';p={profileId:take('profile'),id:args.shift()};break
   case 'changes':method='task.changes';p={message:take('text'),profileId:take('profile'),id:args.shift()};break
   case 'steer':case 'resume':method='task.'+command;p={text:take('text'),fromRunId:take('from-run'),id:args.shift()};break
   case 'history':{const action=take('action');method=action?'run.historyAction':'run.history';p={id:args.shift(),action};break}
   case 'approvals':method='snapshot';break
   case 'sync':method='run.sync';p={id:args.shift()};break
   case 'review':method='task.review';p={requestId:take('request-id'),id:args.shift()};break
   case 'cancel':case 'pause':method='task.'+command;p={id:args.shift()};break
   case 'operation-status':method='operation.status';p={requestId:args.shift()};break
   case 'preflight':method='quality.preflight';p={id:args.shift()};timeout=60000;break
   case 'milestones':method='milestones.state';break
   case 'worktrees':{
     timeout=180000
     const action=args.shift()
     if(!action){method='worktree.inventory';break}
     if(action==='plan'){
       flag('json')
       method='worktree.cleanup.plan'
       const number=(name:string)=>{
         const value=take(name)
         if(value===undefined)return undefined
         if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))throw Error('无效的 --'+name)
         return Number(value)
       }
       p={limit:number('limit'),offset:number('offset')}
       if(p.limit!==undefined&&(p.limit<1||p.limit>200))throw Error('--limit 应在 1 至 200 之间')
     }else if(action==='clean'){
       const file=take('file')
       if(!file)throw Error('请用 --file 提供选定的确认清单')
       const confirmations=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''))
       if(!Array.isArray(confirmations)||!confirmations.length)throw Error('确认清单必须是非空数组')
       method='worktree.cleanup.execute'
       p={confirmations,dryRun:!flag('apply')}
     }else throw Error('未知工作树操作，请使用 worktrees plan 或 worktrees clean')
     break
   }
   case 'advisor':{
     const op=args.shift()||'list'
     if(op==='list'||op==='show'){
       method='advisor.state';p=op==='show'?{id:args.shift()}:{}
       if(op==='show'&&!p.id)throw Error('请指定咨询 ID')
     }else if(op==='create'){
       const files:string[]=[]
       while(args.includes('--file'))files.push(take('file')!)
       method='advisor.create';p={question:take('question'),target:take('target'),...(files.length?{files}:{}),requestId:take('request-id')||randomUUID()}
     }else if(op==='answer'){
       const body=flag('stdin')?readFileSync(0,'utf8'):take('text')
       method='advisor.answer';p={id:args.shift(),expectedRevision:Number(take('revision')),text:body,requestId:take('request-id')||randomUUID()}
     }else throw Error('请选择 list、show、create 或 answer')
     break
   }
   case 'assurance':{
     if(args[0]==='limit'){
       args.shift()
       const raw=take('max-repair-rounds')
       if(raw===undefined){method='snapshot';policyOnly=true}
       else {
         const rounds=Number(raw)
         if(!Number.isSafeInteger(rounds)||rounds<1||rounds>50)throw Error('连续退回上限须为 1 至 50 的整数')
         method='policy.save';p={maxRepairRounds:rounds}
       }
       break
     }
     if(args[0]==='retry'){
       args.shift()
       const target=args.shift()
       if(!target)throw Error('请指定角色工单')
       const note=take('note'),sourceRevision=take('source-revision')
       const override=flag('repair-override')?{acknowledged:true,revision:sourceRevision,note}:undefined
       if(override&&!sourceRevision)throw Error('手动放行需要 --source-revision')
       method='assurance.retry';p={id:target,profileId:take('profile'),requestId:take('request-id')||randomUUID(),repairOverride:override}
       break
     }
     const scopeNote=takeScopeNote()
     const mode=take('mode'),version=take('revision'),requestId=take('request-id'),id=args.shift()
     if(!id)throw Error('请指定来源工单')
     if(!mode&&scopeNote!==undefined)throw Error('--scope-note 仅适用于 --mode 送审请求')
     if(mode && (!['quality','integrate'].includes(mode)||!version||!Number.isSafeInteger(Number(version))))throw Error('请填写验收方式和当前工单修订号')
     const note=take('note'),sourceRevision=take('source-revision')
     const override=flag('repair-override')?{acknowledged:true,revision:sourceRevision,note}:undefined
     if(override&&!sourceRevision)throw Error('手动放行需要 --source-revision')
     method=mode?'assurance.request':'assurance.state'
     p=mode?{id,mode,expectedRevision:Number(version),requestId,repairOverride:override,...(scopeNote===undefined?{}:{scopeNote})}:{id}
     break
   }
   case 'accept':method='task.accept';p={revision:take('revision'),summary:take('summary'),requestId:take('request-id'),id:args.shift()};break
   case 'answer':method='run.answer';p={requestId:take('request'),value:take('value'),id:args.shift()};break
   case 'events':case 'wait':{
     const secondsValue=Number(take('seconds')||45),afterValue=Number(take('after')||0)
     const seconds=Number.isFinite(secondsValue)?Math.min(60,Math.max(0,secondsValue)):45
     const after=Number.isFinite(afterValue)?Math.max(0,afterValue):0
     const taskId=take('task')
     method=command==='events'?'events':'events.wait'
     p={taskId,after,timeoutMs:seconds*1000,all:flag('all')}
     timeout=p.timeoutMs+10000
     if(command==='wait'){
       const types=take('events');flag('json')
       if(types!==undefined)waitFilter={types:new Set(types.split(',').map(value=>value.trim()).filter(Boolean)),
         after,timeoutMs:p.timeoutMs,taskId}
     }
     break
   }
   case 'plugins':{const op=args.shift();if(!op){method='plugins.refresh';break}if(!['enable','disable'].includes(op))throw Error('请选择 enable 或 disable');method='plugins.set';p={id:args.shift(),enabled:op==='enable'};break}
   case 'shutdown':method='shutdown';p={mode:args.shift()||'drain'};break
   case 'rpc':{
     if(!args[0]||args[0].startsWith('--'))throw Error('请指定 RPC 方法名')
     method=args.shift()!
     const json=take('json'),file=take('file'),stdin=flag('stdin')
     const source=stdin?readFileSync(0,'utf8'):file?readFileSync(file,'utf8'):json??'{}'
     try{p=JSON.parse(source)}
     catch{throw Error('RPC 参数 JSON 格式无效，请检查 --json、--file 或 --stdin 内容' +
       (json!==undefined?'。Windows PowerShell 可能吞掉双引号，请改用 --stdin 或 --file <json路径>':''))}
     break
   }
   default:throw new Error(usage)
 }
 if(args.length)throw Error('未识别的参数 '+args.join(' '))
 if(isLongOperation(method)) {
   if(!p||typeof p!=='object'||Array.isArray(p))throw Error('长操作参数格式无效')
   const {requestId,...intent}=p
   // The same typed CLI command describes the same intent even after a client
   // exit. A caller can explicitly choose another ID for a new authorization.
   p={...intent,requestId:requestId??'cli:'+createHash('sha256').update(JSON.stringify([method,intent])).digest('hex'),
     operationContract:1}
   timeout=projectCommandTimeout(method)
 }
 if(method==='operation.status'&&!p.requestId)throw Error('请指定原操作 ID')
 if(method!=='shutdown')await ensureServer(root)
 if(waitFilter){
   const filter=waitFilter,deadline=Date.now()+filter.timeoutMs
   let cursor=filter.after,matched:any[]=[]
   const applyBatch=(batchEvents:any[])=>{
     const onTime=batchEvents.filter((event:any)=>{
       const at=Date.parse(String(event?.at??''))
       return !Number.isFinite(at)||at<=deadline
     })
     for(const event of onTime){
       const seq=Number(event?.seq)
       if(Number.isFinite(seq)&&seq>cursor)cursor=seq
     }
     const hits=onTime.filter((event:any)=>filter.types.has(event.type))
     if(hits.length)matched=hits
     // 本批出现截止后事件说明已越过预算边界，不再继续等待。
     return batchEvents.length>onTime.length
   }
   // 服务端 events.wait 每 250ms 才核对一次事件。总预算最后一段改由客户端用极短
   // 只读 events 清查，避免事件恰好落在服务端休眠间隙时被截止时间漏掉。
   let pastBoundary=false
   const sweepWindowMs=350
   while(!matched.length && deadline-Date.now()>sweepWindowMs){
     const remaining=deadline-Date.now(),before=cursor
     let batch:any
     try {
       batch=await call(root,'events.wait',{taskId:filter.taskId,after:cursor,timeoutMs:remaining,all:true},remaining,nativeContext)
     } catch(error) {
       // 触达客户端截止即转入边界清查；连接或协议错误继续抛出。
       if((error as any)?.code==='AO_TIMEOUT')break
       throw error
     }
     const batchEvents=Array.isArray(batch?.events)?batch.events:[]
     if(applyBatch(batchEvents)){pastBoundary=true;break}
     if(matched.length||Date.now()>=deadline)break
     // 本批噪音已推进游标时立即取下一批，只在游标没有进展时按剩余预算退避。
     if(cursor>before)continue
     await new Promise(resolve=>setTimeout(resolve,Math.max(1,Math.min(100,deadline-Date.now()))))
   }
   // 截止边界仍做一次极短清查，命中预算内产生的事件并保留已推进游标；
   // 无响应服务最多多等一个 80ms 客户端超时，不拖过总预算。
   let sweptAtDeadline=false
   while(!matched.length && !pastBoundary && !sweptAtDeadline){
     const atBoundary=Date.now()>=deadline
     const remaining=Math.max(1,deadline-Date.now())
     let batch:any
     try {
       batch=await call(root,'events',{taskId:filter.taskId,after:cursor,limit:500},80,nativeContext)
     } catch(error) {
       // 清查超时按本轮无新事件处理；连接或协议错误继续抛出。
       if((error as any)?.code!=='AO_TIMEOUT')throw error
       if(atBoundary){sweptAtDeadline=true;break}
     }
     if(Array.isArray(batch)&&applyBatch(batch)){pastBoundary=true;break}
     if(matched.length)break
     if(atBoundary){sweptAtDeadline=true;break}
     await new Promise(resolve=>setTimeout(resolve,Math.max(1,Math.min(50,deadline-Date.now()))))
   }
   console.log(redactSupervisorCredential(JSON.stringify(matched.length?
     {matched:true,timedOut:false,cursor,count:matched.length,events:matched}:
     {matched:false,timedOut:true,cursor,count:0,events:[]},null,2)))
   return
 }
 if(command==='bind' && p.expectedBindingRevision===undefined) {
   const state=await call(root,'supervisor.state',{},timeout)
   p.expectedBindingRevision=state.bindingRevision
   p.expectedControlRevision??=state.controlRevision
 }
 if(method==='run.historyAction'&&p.action==='native-web')timeout=75000
 const result=await call(root,method,p,timeout,nativeContext)
 if(command==='checkpoint'){
   if(!result.checkpoint)throw Error('当前服务尚未提供总控交接快照')
   console.log(redactSupervisorCredential(JSON.stringify({checkpoint:result.checkpoint,pending:result.summary?.pending,milestones:result.summary?.milestones},null,2)))
   return
 }
 const output=policyOnly?(result.project?.policy??result):command==='approvals'?result.runs.flatMap((r:any)=>(r.pendingRequests??[]).map((q:any)=>({taskId:r.taskId,runId:r.id,...q}))):result
 const text=JSON.stringify(output,null,2)
 console.log(method==='supervisor.credential'?text:redactSupervisorCredential(text))
}
function isMainModule() {
 const entry=process.argv[1]
 if(!entry)return false
 try {
   const self=realpathSync(fileURLToPath(import.meta.url))
   const target=realpathSync(path.resolve(entry))
   return process.platform==='win32'?self.toLowerCase()===target.toLowerCase():self===target
 } catch {
   const self=path.resolve(fileURLToPath(import.meta.url))
   const target=path.resolve(entry)
   return process.platform==='win32'?self.toLowerCase()===target.toLowerCase():self===target
 }
}
if(isMainModule()) main().catch(e=>{console.error(redactSupervisorCredential(e.message));process.exitCode=1})
