import { createConnection } from 'node:net'
import { createHash } from 'node:crypto'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const serverFile=fileURLToPath(new URL('./server.ts',import.meta.url))
const runGit=promisify(execFile)
const gitFlags=['--no-optional-locks','-c','core.fsmonitor=false']

export function cleanProjectGitEnv(env=process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key])=>!/^GIT_/i.test(key)))
}

function gitOptions(input) {
  return {cwd:resolve(input),env:{...cleanProjectGitEnv(),GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1'},
    encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:3000,maxBuffer:65536}
}

export async function inspectProjectGit(input,args) {
  const {stdout}=await runGit('git',[...gitFlags,...args],gitOptions(input))
  return stdout.replace(/\r?\n$/,'')
}

export function resolveProjectRoot(input) {
  return inspectProjectGit(input,['rev-parse','--show-toplevel']).then(realpath)
}

const projectKey=root=>process.platform==='win32'?root.toLowerCase():root
// Remember only confirmed canonical roots, not subpaths or aliases. This keeps
// tight CLI polling free of repeated Git processes without redirecting a root.
const pinnedRoots=new Set()
function rememberProjectRoot(root) {
  if(pinnedRoots.size>=32) pinnedRoots.delete(pinnedRoots.values().next().value)
  pinnedRoots.add(root)
  return root
}

export function projectRoot(input) {
  return rememberProjectRoot(realpathSync.native(execFileSync('git',[...gitFlags,'rev-parse','--show-toplevel'],
    gitOptions(input)).replace(/\r?\n$/,'')))
}
function checkProjectRoot(expected,actual) {
  // Windows can also host case-sensitive directories. Compare the native
  // canonical paths, not their legacy case-folded endpoint keys.
  if(typeof actual!=='string'||!isAbsolute(actual)||expected!==actual)
    throw Object.assign(new Error('调度服务项目目录与所选项目不一致，请重新选择项目'),{code:'AO_PROJECT_IDENTITY'})
}

function checkProjectHandshake(root,ping) {
  checkProjectRoot(root,ping?.root)
  // The handshake version is the wire protocol, not the portable app's release number.
  if(ping.version!==1)
    throw Object.assign(new Error('调度服务协议版本不兼容，请关闭旧服务后重试'),{code:'AO_PROTOCOL_VERSION'})
  return ping
}

const timeoutError=()=>Object.assign(new Error('调度服务响应超时'),{code:'AO_TIMEOUT'})
const longMethods=new Set(['task.review','task.accept','assurance.request'])
export const repositoryVerificationFeature='repository.verification-v1'
export const deliveryMergeGateFeature='delivery.merge-gate-v1'
export const deliveryVerifyDecoupledFeature='delivery.verify-decoupled-v1'
export const milestonesOwnershipFeature='milestones.ownership-v1'
const legacyReadMethods=new Set(['publication.inspect','operation.status'])
const planMethods=new Set(['snapshot','snapshot.summary','snapshot.delta','docs.read',
  'milestones.state','milestones.brief','milestones.init','milestones.adopt','milestones.update',
  'milestones.flush','milestones.pending','milestones.discard'])
export const isLongOperation=method=>longMethods.has(method)
// Reserve more than a Git window (default 60s) plus preparation/recovery.
// Multiple server stages can outlast this client wait; loss of the reply
// never cancels the server job or makes a mutation safe to send again.
export const projectCommandTimeout=method=>isLongOperation(method)?300_000:30_000
const uncertainOperation=requestId=>Object.assign(
  new Error('服务端可能仍在处理；操作 ID：'+requestId+'。请查询原请求，勿新发操作。'),
  {code:'AO_OPERATION_UNCERTAIN',requestId})

// The current wire protocol serves one RPC per connection. Pin the target of
// both RPCs and never dispatch app/native operations before verified identity.
export async function requestAfterProjectHandshake(root,method,params,timeoutMs,send,nativeContext) {
  const started=performance.now()
  // No caller-controlled data goes out before identity is verified, even for an explicit ping.
  const ping=checkProjectHandshake(root,await send('ping',{},
    method==='ping'?timeoutMs:Math.min(timeoutMs,2500),undefined))
  if(method==='ping')return ping
  const features=Array.isArray(ping.enabledFeatures)?ping.enabledFeatures:[]
  const stopping=method==='shutdown'&&['stop','drain'].includes(params?.mode)
  if(!features.includes(repositoryVerificationFeature)&&!legacyReadMethods.has(method)&&!stopping)
    throw Object.assign(Error('当前调度服务缺少 GA-01 仓库核验能力，请关闭旧调度服务并用新版重启后继续'),{code:'AO_PROTOCOL_VERSION'})
  const needsGate=method==='task.mergeGate'||method==='task.accept'||
    (method==='task.create'&&['manualAcceptance','mergeHold','reason','deliveryMode'].some(key=>params?.[key]!==undefined))||
    (method==='policy.save'&&params?.manualAcceptance!==undefined)
  if((needsGate&&!features.includes(deliveryMergeGateFeature))||
    (method==='task.verify'&&!features.includes(deliveryVerifyDecoupledFeature))||
    (planMethods.has(method)&&!features.includes(milestonesOwnershipFeature)))
    throw Object.assign(Error('当前调度服务不支持此操作，请关闭旧服务并升级后重试'),{code:'AO_PROTOCOL_VERSION'})
  const tracked=isLongOperation(method)&&params?.operationContract===1
  if(tracked&&!features.includes('operations.long-v1'))
    throw Object.assign(Error('当前项目服务不支持长操作回执，请关闭旧服务并更新后继续'),{code:'AO_PROTOCOL_VERSION'})
  const remaining=Math.ceil(timeoutMs-(performance.now()-started))
  if(remaining<=0)throw timeoutError()
  try {return await send(method,params,remaining,nativeContext)}
  catch (error) {
    if(tracked && error?.mayHaveDispatched!==false && error?.code!=='AO_SERVER_RESPONSE')
      throw uncertainOperation(params.requestId)
    if(tracked && method!=='task.review' && error?.code==='AO_SERVER_RESPONSE')
      throw Object.assign(Error(error.message+'；请按原操作 ID 查询：'+params.requestId),{code:'AO_OPERATION_RESPONSE'})
    throw error
  }
}

export function endpoint(root) {
  const hash=createHash('sha256').update(projectKey(root)).digest('hex').slice(0,32)
  if(process.platform==='win32') return '\\\\.\\pipe\\agent-orchestrator-'+hash
  return process.platform==='linux'?'\0agent-orchestrator-'+hash:join(tmpdir(),'ao-'+hash+'.sock')
}
function rpc(root,makeRequest,timeoutMs) {
  return new Promise((resolve,reject)=>{
    const socket=createConnection(endpoint(root))
    let data='',bytes=0,dispatched=false
    const rejectConnection=error=>reject(Object.assign(error,{mayHaveDispatched:dispatched}))
    const timer=setTimeout(()=>socket.destroy(timeoutError()),timeoutMs)
    socket.setEncoding('utf8')
    socket.once('connect',()=>{
      try {
        const encoded=JSON.stringify(makeRequest())+'\n'
        dispatched=true
        socket.write(encoded)
      } catch(err) { socket.destroy(err) }
    })
    socket.on('data',chunk=>{
      data+=chunk;bytes+=Buffer.byteLength(chunk)
      if(bytes>32*1024*1024) {socket.destroy(new Error('响应过大'));return}
      const end=data.indexOf('\n')
      if(end<0) return
      try {
        const res=JSON.parse(data.slice(0,end))
        if(res.ok===true)resolve(res.value)
        else if(res.ok===false)reject(Object.assign(new Error(res.error||'操作失败'),{code:'AO_SERVER_RESPONSE'}))
        else rejectConnection(Error('调度服务响应格式无效'))
      } catch(err){rejectConnection(err)}
      socket.destroy()
    })
    socket.once('error',rejectConnection)
    socket.once('close',()=>{clearTimeout(timer);rejectConnection(new Error('本地调度服务连接已关闭'))})
  })
}

function requestOnRoot(root,method,params,timeoutMs,nativeContext) {
  let key
  const send=(rpcMethod,rpcParams,timeout,context)=>rpc(root,()=>{
    key??=readFileSync(join(root,'.ao','ipc-key'),'utf8')
    // Old services reject the dedicated method instead of treating native calls as manual.
    return context===undefined ? {key,method:rpcMethod,params:rpcParams} :
      {key,method:'supervisor.control',params:rpcParams,control:{method:rpcMethod,context}}
  },timeout)
  return requestAfterProjectHandshake(root,method,params,timeoutMs,send,nativeContext)
}

async function selectedRoot(project) {
  const directory=resolve(project)
  if(!pinnedRoots.has(directory)) return rememberProjectRoot(await resolveProjectRoot(directory))
  const current=await realpath(directory)
  checkProjectRoot(directory,current)
  return current
}

export async function call(project,method,params={},timeoutMs=projectCommandTimeout(method),nativeContext) {
  return requestOnRoot(await selectedRoot(project),method,params,timeoutMs,nativeContext)
}

// The desktop has already selected a canonical project. Do not reinterpret
// that path as another repository if the original selection has changed.
export function bindProject(root) {
  if(typeof root!=='string'||!isAbsolute(root))
    throw Object.assign(new Error('无效的本地项目目录'),{code:'AO_PROJECT_IDENTITY'})
  return {
    async ensureServer() {
      checkProjectRoot(root,await resolveProjectRoot(root))
      return ensureRootServer(root)
    },
    async call(method,params={},timeoutMs=projectCommandTimeout(method)) {
      checkProjectRoot(root,await realpath(root))
      return requestOnRoot(root,method,params,timeoutMs)
    }
  }
}

export async function ensureServer(project) {
  return ensureRootServer(await selectedRoot(project))
}

async function ensureRootServer(root) {
  let begin=false, failure
  try {await requestOnRoot(root,'ping',{},2200);return}
  catch(e){
    if(['ENOENT','ECONNREFUSED'].includes(e.code))begin=true
    else if(e.code!=='AO_TIMEOUT')throw e
  }
  if(begin){
    checkProjectRoot(root,await resolveProjectRoot(root))
    const node=process.versions.electron?(process.env.AO_NODE_BIN||'node'):process.execPath
    const child=spawn(node,['--disable-warning=ExperimentalWarning',serverFile,root],{cwd:root,env:cleanProjectGitEnv(),detached:true,stdio:'ignore',windowsHide:true})
    child.once('error',err=>{failure=err});child.unref()
  }
  const deadline=Date.now()+15000
  while(Date.now()<deadline){
    await delay(75)
    if(failure) throw failure
    try {await requestOnRoot(root,'ping',{},2500);return}
    catch(err){if(!['ENOENT','ECONNREFUSED','AO_TIMEOUT'].includes(err.code))throw err}
  }
  throw new Error('无法启动项目服务，请运行 ao server 查看原因')
}
