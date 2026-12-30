import { readFileSync, existsSync, realpathSync, statSync, lstatSync, mkdirSync, readdirSync, writeFileSync,
  openSync, closeSync, fstatSync, ftruncateSync, unlinkSync } from 'node:fs'
import { buildExternalHandoffPacket, formatExternalHandoffLaunchPrompt, handoffSections, type HandoffNotes,
  isActiveWorker, redactHandoff, redactHandoffPath } from './supervisor.ts'
import { spawn } from 'node:child_process'
import { verifyElectronDist } from '../scripts/electron-integrity.mjs'
import path from 'node:path'
import { buildSnapshotSummary } from './snapshot-summary.ts'
import { redact } from './store.ts'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { call, ensureServer, inspectProjectGit, isLongOperation, projectCommandTimeout, projectRoot } from './transport.mjs'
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
function restrictions() {
  const manual=take('manual-acceptance'),reason=take('hold-merge'),release=flag('release-merge')
  if(manual!==undefined&&!['on','off'].includes(manual)||release&&reason!==undefined)throw Error('合入限制参数无效')
  return {manualAcceptance:manual===undefined?undefined:manual==='on',reason,
    mergeHold:release?false:reason!==undefined?true:undefined}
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
const statusHelp='ao status --brief [--json]  查看项目、活动 Worker、审批、里程碑和额度摘要'
const guide=[
 statusHelp,
 'ao review <任务ID>  只看差异',
 'ao assurance <任务ID> --mode quality|integrate --revision <N>  请求角色审查',
 'ao accept <任务ID>  验收可能写入本地目标分支',
 'ao merge-gate <任务ID> --hold-merge "用户要求暂缓"  记录口头禁止合入，--manual-acceptance on 开启手工验收',
 'ao milestones init|adopt|update  受控维护开发计划，冻结解除后用 ao milestones flush 补写',
 'ao milestones init --version v1.0 --file stages.json  文件内容为阶段数组，例如 [{"id":"M01","title":"起步"}]',
 'ao milestones adopt --mode managed_sections --ids M01  仅在用户明确授权后采纳',
 'ao milestones update M01 --status 进行中 --current',
 'ao milestones pending  查询待写数量、revision 和 queueId',
 'ao milestones discard --expected-revision N --queue-id ID  放弃整批待写事项，保留人工文件，必要时重新 adopt',
 'PowerShell  Get-Content -Raw -Encoding UTF8 params.json | ao rpc <方法> --stdin',
].join('\n')
const usage=[
 '调度 · 项目命令行（所有命令支持 --project 目录）',
 'ao guide  查看审查、验收和计划维护短指南',
 'ao guide --supervisor  阅读主控操作规则',
 'ao handoff [--project <目录>] [--goal <文本>] [--decisions <文本>] [--constraints <文本>] [--risks <文本>] [--next-steps <文本>] [--notes-file <JSON或MD路径>] [--json]',
 statusHelp,
 'ao ui | status | doctor | worktrees | bind [原生聊天ID] | server',
 'ao worktrees plan [--limit 1..200] [--offset N] [--json]',
 'ao worktrees clean --file 确认JSON [--apply]（仅接受所选 [{id,fingerprint}]；默认只预演）',
 'ao create --title 标题 (--prompt 说明 | --prompt-file 文件) (--accept 验收条件 | --accept-file 文件) [--profile 配置] [--depends T-ID,T-ID] [--delivery-mode fast|standard|strict] [--manual-acceptance on|off] [--hold-merge 原因]',
 'ao edit|update 任务ID --revision 工单修订号 --delivery-mode fast|standard|strict',
 'ao merge-gate 任务ID [--hold-merge 原因 | --release-merge] [--manual-acceptance on|off] [--gate-revision 限制修订号]',
 '手工放行先 ao review，再 ao accept 加 --approval 复核返回的 approval',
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
  if(!exe){
    const installer='安装Electron-45.4.1（预计2至10分钟）.cmd'
    const isLitePackage=existsSync(path.join(appDir,installer))&&!existsSync(path.join(appDir,'.git'))
      &&!existsSync(path.join(appDir,'scripts','pack-portable.mjs'))
    if(isLitePackage)throw new Error(`当前为 BatonOps Lite 轻量包，尚未安装桌面运行环境（Electron 45.4.1）。请先运行当前目录的 ${installer} 完成安装，或直接下载含运行环境的 Full 完整包后重试。`)
    throw new Error('未找到桌面运行文件（Electron 45.4.1）。如为源码目录，请在 BatonOps 根目录运行 npm run setup:desktop；如为便携包，请下载 Full 完整包或先安装 Electron 后重试。')
  }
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
type HandoffIdentity={dev:bigint,ino:bigint}
function sameIdentity(a:HandoffIdentity,b:HandoffIdentity){
  return a.dev===b.dev&&a.ino===b.ino
}
function handoffDirectory(root:string,allowMissing=false,bindings=new Map<string,HandoffIdentity>()) {
  let dir=root
  for(const name of ['.ao','handoffs']){
    dir=path.join(dir,name)
    const stat=lstatSync(dir,{bigint:true,throwIfNoEntry:false})
    const bound=bindings.get(dir)
    if(bound&&(!stat||!sameIdentity(bound,stat)))throw Error('交接目录身份变化，拒绝写入')
    if(!stat && allowMissing)continue
    if(!stat)throw Error('交接目录不存在')
    if(stat.isSymbolicLink()||!stat.isDirectory()||path.relative(realpathSync.native(root),realpathSync.native(dir))!==path.relative(root,dir))
      throw Error('交接目录不安全，拒绝符号链接或路径逃逸')
    bindings.set(dir,stat)
  }
  return dir
}

function writeHandoff(root:string,name:string,markdown:string,bindings:Map<string,HandoffIdentity>){
  const dir=handoffDirectory(root,true,bindings)
  if(!bindings.has(dir))mkdirSync(dir,{mode:0o700})
  const target=path.join(handoffDirectory(root,false,bindings),name)
  const fd=openSync(target,'wx',0o600)
  try {
    const opened=fstatSync(fd,{bigint:true})
    const matches=()=>{
      const current=lstatSync(target,{bigint:true,throwIfNoEntry:false})
      return current?.isFile()&&sameIdentity(opened,current)
    }
    const verify=()=>{
      handoffDirectory(root,false,bindings)
      if(!matches()||fstatSync(fd,{bigint:true}).nlink!==1n||
        path.relative(realpathSync.native(root),realpathSync.native(target))!==path.relative(root,target))
        throw Error('交接文件身份变化，拒绝写入')
    }
    try {
      verify()
      writeFileSync(fd,markdown)
      verify()
    }catch(error){
      // Even if the directory was moved, clear only our open file, never its replacement.
      try{ftruncateSync(fd,0)}catch{}
      try{if(matches())unlinkSync(target)}catch{}
      throw error
    }
  }finally{closeSync(fd)}
  return target
}

function handoffHint(root:string,done:number) {
  let latestFile:string|null=null, latestAt:string|null=null
  let newest=-Infinity
  try {
    const dir=handoffDirectory(root)
    for(const name of readdirSync(dir)){
      if(!/^handoff-[\w-]+\.md$/.test(name))continue
      const stat=lstatSync(path.join(dir,name),{throwIfNoEntry:false})
      if(stat?.isFile() && stat.mtimeMs>newest){
        newest=stat.mtimeMs
        latestFile=redactHandoff(name)
        latestAt=stat.mtime.toISOString()
      }
    }
  } catch { /* A missing or inaccessible handoff directory must not break status. */ }
  return {latestFile,latestAt,suggested:done>=10||Date.now()-newest<=7*86400000}
}

function handoffNotes(){
  const file=take('notes-file')
  const notes:HandoffNotes={}
  const keys=Object.keys(handoffSections) as (keyof typeof handoffSections)[]
  if(file){
    let text:string
    try {text=readFileSync(file,'utf8').replace(/^\uFEFF+/,'')}catch{throw Error('无法读取交接说明文件')}
    if(path.extname(file).toLowerCase()==='.json'){
      let data
      try {data=JSON.parse(text)}catch{throw Error('交接说明 JSON 格式无效')}
      if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(k=>!Object.hasOwn(handoffSections,k)||typeof data[k]!=='string'))
        throw Error('交接说明须为仅含五段文本字段的 JSON 对象')
      Object.assign(notes,data)
    }else notes.extra=text
  }
  for(const key of keys){
    const value=take(key==='nextSteps'?'next-steps':key)
    if(value!==undefined)notes[key]=value
  }
  if(args.length)throw Error('ao handoff 存在未知或重复参数')
  return notes
}

async function externalHandoff(root:string,app:string,nativeContext:any){
  const json=flag('json'), notes=handoffNotes()
  const bindings=new Map<string,HandoffIdentity>()
  handoffDirectory(root,true,bindings)
  let snapshot,state,ping
  try {
    snapshot=await call(root,'snapshot.summary',{recentEventLimit:5},projectCommandTimeout('snapshot.summary'),nativeContext)
    // supervisor.state assembles projectCheckpoint and supervisorSummary on the service.
    state=await call(root,'supervisor.state',{checkpoint:true},projectCommandTimeout('supervisor.state'),nativeContext)
    ping=await call(root,'ping',{},2500,nativeContext)
  }catch(error){
    if(isOfflineServiceError(error))throw Error('项目服务当前离线，ao handoff 不会自动启动服务，请先启动服务')
    throw error
  }
  if(!state?.checkpoint||!state.summary?.state)throw Error('当前服务尚未提供总控交接快照')
  const branch=await inspectProjectGit(root,['branch','--show-current'])||'HEAD (detached)'
  const head=await inspectProjectGit(root,['rev-parse','--verify','HEAD']).catch(()=>'不可用')
  const status=await inspectProjectGit(root,['status','--porcelain=v1','--no-renames','--untracked-files=normal'])
  const dirty=status?'有改动（'+status.split('\n').length+' 项）':'干净'
  const createdAt=new Date().toISOString(), credential=nativeContext?.credential
  const stamp=createdAt.slice(0,19).replace(/[-:]/g,'').replace('T','-')
  const name='handoff-'+stamp+'-'+randomUUID().slice(0,8)+'.md'
  const {summary,markdown}=buildExternalHandoffPacket({root,createdAt,snapshot,state,ping,branch,head,dirty,notes,credential})
  const relative='.ao/handoffs/'+name
  try {
    await inspectProjectGit(root,['check-ignore','-q','--',relative])
  }catch{throw Error('交接路径未被 Git 忽略或已跟踪，拒绝写入')}
  const target=writeHandoff(root,name,markdown,bindings)
  const filePath=redactHandoffPath(target,credential)
  const launchPrompt=formatExternalHandoffLaunchPrompt(root,app,target,credential)
  console.log(json?JSON.stringify({filePath,createdAt,launchPrompt,summary}):
    '已生成交接单 '+filePath+'\n'+summary+'\n新窗启动词\n'+launchPrompt)
}

async function statusBrief(root:string,summary:any,ping:any) {
  const short=(value:unknown,max=80)=>{
    if(typeof value!=='string')return '-'
    const text=redact(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu,' ')
    return text.length>max?text.slice(0,max)+'…':text
  }
  let branch='未知'
  try {
    const ref=await inspectProjectGit(root,['branch','--show-current'])
    // Local Git output bypasses the service. Apply its run.branch projection before cropping.
    const safe=buildSnapshotSummary({tasks:[],runs:[{id:'HEAD',branch:ref}]}).runs[0].branch
    if(typeof safe==='string')branch=short(safe.replace(/((?:token|secret|credential|key)=).*/i,'$1[已隐藏]'))||'HEAD (detached)'
  } catch {}
  const project={name:short(summary.project.name),path:short(summary.project.path,320),branch,
    serviceVersion:short(ping.serviceVersion??summary.project.serviceVersion),buildSha:short(ping.buildSha),draining:ping.draining}
  const tasks=new Map<string,any>()
  const counts={total:summary.tasks.length,running:0,review:0,queued:0,blocked:0,done:0}
  for(const task of summary.tasks) {
    tasks.set(task.id,task)
    const status=task.status as keyof typeof counts
    if(status!=='total'&&Object.hasOwn(counts,status))counts[status]++
  }
  const active=summary.runs.filter(isActiveWorker)
  const workers=active.slice(0,20).map((r:any)=>{
    const task=tasks.get(r.taskId)
    return {taskId:short(r.taskId),title:short(task?.title,48),runId:short(r.id),status:short(r.status,32),profileId:short(r.profileId??task?.profileId)}
  })
  const plan=summary.milestones,status=short(plan?.ownership?.status,32)
  const progress=plan?.counts
  const display=['managed','managed_sections','readonly_display','copy_to_managed'].includes(status)
    &&Number.isSafeInteger(progress?.accepted)&&Number.isSafeInteger(progress?.total)
  const milestones={ownership:{status},...(display?{counts:{accepted:progress.accepted,total:progress.total}}:{})}
  const quota=Object.entries<any>(summary.quota??{}).filter(([,q])=>Number.isFinite(q?.usedPercent))
    .slice(0,8).map(([id,q])=>({profileId:short(id),usedPercent:q.usedPercent,resetsAt:Number.isFinite(q.resetsAt)?q.resetsAt:null}))
  const health=summary.bridge?.health
  const bridge=['ok','no_record','missing_service','unsupported_method','service_unavailable','timeout','busy','invalid_response','read_failed','unavailable'].includes(health)?health:'unknown'
  return {project,counts,activeWorkerCount:active.length,workers,pendingRequests:summary.pendingRequests.length,milestones,quota,bridge,
    handoff:handoffHint(root,counts.done)}
}

function formatStatusBrief(view:Awaited<ReturnType<typeof statusBrief>>) {
  const {project:p,counts:c,workers,activeWorkerCount,milestones:m,quota,bridge}=view
  return [
    `项目  ${p.name}  ${p.path}  分支 ${p.branch}`,
    `服务  serviceVersion=${p.serviceVersion}  buildSha=${p.buildSha}  draining=${p.draining}`,
    `工单  总数 ${c.total}  运行中 ${c.running}  待验收 ${c.review}  排队中 ${c.queued}  受阻 ${c.blocked}  已完成 ${c.done}`,
    `活动 Worker ${activeWorkerCount}  待审批 ${view.pendingRequests}`,
    ...workers.map((w:any)=>`  ${w.taskId}  ${w.title}  ${w.runId}  ${w.status}  ${w.profileId}`),
    ...(workers.length<activeWorkerCount?[`  另有 ${activeWorkerCount-workers.length} 个 Worker`]:[]),
    '里程碑  '+m.ownership.status+(m.counts?`  已验收 ${m.counts.accepted}/${m.counts.total}`:''),
    '额度  '+(quota.map(q=>q.profileId+' 已用 '+q.usedPercent+'%').join('  ')||'暂无数据')+
      '  费用桥 '+bridge+(bridge==='missing_service'?'（非阻塞，仅无法采集费用与余额）':''),
    ...(view.handoff.suggested||view.handoff.latestFile?
      ['交接  '+(view.handoff.latestFile?'最近交接单 '+view.handoff.latestFile+'  ':'')+'换新窗或阶段切换前可运行 ao handoff']:[]),
  ].join('\n')
}

async function main() {
 const codexThreadId=process.env.CODEX_THREAD_ID||undefined
 const credential=process.env.AO_SUPERVISOR_CREDENTIAL
 delete process.env.AO_SUPERVISOR_CREDENTIAL
 delete process.env.CODEX_THREAD_ID
 const nativeContext=codexThreadId!==undefined||credential!==undefined ? {codexThreadId,credential} : undefined
 const explicitProject=take('project')
 const command=args.shift()||'help'
 if(command==='guide'){
   const supervisor=flag('supervisor')
   if(args.length)throw Error('ao guide 存在未知或重复参数')
   if(!supervisor){console.log(guide);return}
   let rules:string
   try {rules=readFileSync(new URL('../主控操作规则.md',import.meta.url),'utf8')}
   catch {throw Error('BatonOps 程序目录缺少或无法读取主控操作规则.md')}
   process.stdout.write(rules.replace(/^\uFEFF+/,''))
   return
 }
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
 if(command==='handoff')return externalHandoff(root,app,nativeContext)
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
 if(command==='status'&&flag('brief')){
   const asJson=flag('json')
   if(args.length)throw Error('未识别的参数 '+args.join(' '))
   let summary,ping
   try {
     summary=await call(root,'snapshot.summary',{recentEventLimit:0,previewLimit:1},projectCommandTimeout('snapshot.summary'),nativeContext)
     ping=await call(root,'ping',{},2500,nativeContext)
   } catch(error) {
     if(isOfflineServiceError(error))throw Error('项目服务当前离线，只读命令 ao status --brief 不会自动启动服务，请先启动服务')
     throw error
   }
   const view=await statusBrief(root,summary,ping)
   console.log(redactSupervisorCredential(asJson?JSON.stringify(view):formatStatusBrief(view)))
   return
 }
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
   // 无任务导览保持离线可用，不为查询启动服务或初始化项目。
   const plan=await call(root,'milestones.brief',{},2500).catch(()=>undefined)
   const brief=buildProjectBrief({plan,cwd:cwd&&existsSync(cwd)?cwd:root,projectRoot:root,previousCwd,previousRef,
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
     p={...restrictions(),deliveryMode:take('delivery-mode'),title:take('title'),prompt:promptFile!==undefined?readFileSync(promptFile,'utf8'):promptText,
       acceptance:acceptFile!==undefined?readFileSync(acceptFile,'utf8'):acceptText,
       profileId:take('profile'),requestId:take('request-id'),dependencies:(take('depends')||'').split(',').filter(Boolean)}
     break
   }
   case 'edit':case 'update':{
     const deliveryMode=take('delivery-mode'),expectedRevision=Number(take('revision'))
     if(!deliveryMode||!Number.isSafeInteger(expectedRevision))throw Error('请填写交付模式和工单修订号')
     method='task.edit';p={id:args.shift(),deliveryMode,expectedRevision};break
   }
   case 'merge-gate':{
     const gate=restrictions(),revision=take('gate-revision')
     method='task.mergeGate';p={...gate,id:args.shift(),expectedGateRevision:revision===undefined?undefined:Number(revision)};break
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
   case 'milestones': {
     const action=args.shift()??'state'
     if(!['state','init','adopt','update','flush','pending','discard'].includes(action)) throw Error('未知里程碑操作')
     method='milestones.'+action
     if(action==='init'){
       const file=take('file'),stages=take('stages')
       if(file&&stages) throw Error('--file 与 --stages 只能选一个')
       p={version:take('version'),stages:JSON.parse(file?readFileSync(file,'utf8').replace(/^\uFEFF/,''):stages??'[]')}
     }else if(action==='adopt'){
       p={mode:take('mode'),ids:take('ids')?.split(',')}
     }else if(action==='discard'){
       const revision=take('expected-revision'),queueId=take('queue-id')
       if(!revision||!/^\d+$/.test(revision)||!queueId) throw Error('请指定 --expected-revision 和 --queue-id')
       p={expectedRevision:Number(revision),queueId}
     }else if(action==='update'){
       const revision=take('expected-revision')
       if(revision!==undefined&&!Number.isSafeInteger(Number(revision))) throw Error('无效计划版本')
       p={id:args.shift(),title:take('title'),status:take('status'),remaining:take('remaining'),
         evidence:take('evidence'),taskIds:take('tasks')?.split(','),current:flag('current'),
         expectedRevision:revision===undefined?undefined:Number(revision)}
     }
     break
   }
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
   case 'accept':method='task.accept';p={approval:take('approval'),revision:take('revision'),summary:take('summary'),requestId:take('request-id'),id:args.shift()};break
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
