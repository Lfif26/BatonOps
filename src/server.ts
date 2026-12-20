import { createServer } from 'node:net'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Core } from './core.ts'
import { prepareState } from './git.ts'
import { endpoint, projectRoot } from './transport.mjs'
import { redact } from './store.ts'
import { projectLease } from './ownership.ts'
import { redactSupervisorCredential, supervisorCredentialInText } from './supervisor-credential.ts'

// Service and Worker subprocesses get their own context through IPC or their Harness.
delete process.env.AO_SUPERVISOR_CREDENTIAL
delete process.env.CODEX_THREAD_ID

const root=projectRoot(process.argv[2]||process.cwd()), address=endpoint(root)
let core:Core, key:Buffer
const server=createServer(socket=>{
  let buf='',bytes=0,handled=false
  socket.setEncoding('utf8')
  socket.setTimeout(10000,()=>socket.destroy())
  socket.on('error',()=>{})
  socket.on('data',async chunk=>{
    if(handled)return
    buf+=chunk; bytes+=Buffer.byteLength(chunk)
    if(bytes>1024*1024){socket.destroy();return}
    const end=buf.indexOf('\n');if(end<0)return
    handled=true;socket.setTimeout(0)
    try {
      let req
      try {req=JSON.parse(buf.slice(0,end))}
      catch {throw new Error('项目请求格式无效')}
      const offered=Buffer.from(typeof req.key==='string'?req.key:'')
      if(!key||offered.length!==key.length||!timingSafeEqual(offered,key))throw new Error('项目连接验证失败')
      const native=req.method==='supervisor.control'
      const method=native?req.control?.method:req.method
      const context=native?req.control?.context:undefined
      if(typeof method!=='string' || method==='supervisor.control' ||
        (native && (!context || typeof context!=='object' || Array.isArray(context))))
        throw new Error('项目请求入口无效')
      const params=req.params??{}
      if(supervisorCredentialInText.test(JSON.stringify([method,params])))
        throw new Error('总控凭据须通过专用授权通道传入')
      const value=await core.request(method,params,context)
      const response=JSON.stringify({ok:true,value})
      socket.end((method==='supervisor.credential'?response:redactSupervisorCredential(response))+'\n')
    } catch(e){socket.end(JSON.stringify({ok:false,error:redact((e as Error).message)})+'\n')}
  })
})
server.once('error',err=>{if((err as any).code!=='EADDRINUSE') console.error(redact(err.message));process.exitCode=1})
server.listen({path:address,exclusive:true},()=>{
  try {
    const state=prepareState(root)
    const lease=projectLease(state)
    server.once('close',()=>lease.close())
    const token=path.join(state,'ipc-key')
    if(!existsSync(token))writeFileSync(token,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600})
    key=readFileSync(token)
    core=new Core(root,undefined,lease)
    core.onIdleClose=()=>{if(server.listening)server.close(()=>{core.store.db.close()})}
    void core.recoverPendingPublications().catch(error => {
      console.error('发布恢复失败：'+redact((error as Error).message))
    }).finally(()=>core.schedule())
    console.log('调度已启动 '+redactSupervisorCredential(root))
  } catch(e){console.error(redact((e as Error).message));server.close();process.exitCode=1}
})
for(const sig of ['SIGTERM','SIGINT'] as const)process.on(sig,()=>{if(core)void core.request('shutdown',{mode:'stop'});else server.close()})
