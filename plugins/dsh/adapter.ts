import { randomUUID, createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { callManaged } from '../../src/managed-baton-tools.mjs'
import { join, resolve } from 'node:path'
import { redactForStorage, redactText } from '../../src/snapshot-summary.ts'
import type { Adapter, RunContext } from '../../src/contracts.ts'
import { inspect, localFile } from './runtime.ts'
import { bridgePresent, prepareBridge } from './bridge.ts'
import { interactions } from './interaction.ts'
import { Rpc, failure, cancelled } from './transport.ts'
import type { Packet } from './transport.ts'
import { teamEvent } from './teams.ts'
import { getSessionAccess, performSessionAction } from './native.ts'

const capabilities = ['session','resume','activity','approval','user_input','send','cancel','workspace-write','read-only']
const blocks = (text:string) => [{type:'text',text}]
const sameDir = (a:string,b:string) => resolve(a).toLowerCase() === resolve(b).toLowerCase()

// A kernel-owned pipe releases the lease on process exit, including a crash.
async function lease(home:string, id:string) {
  const key = createHash('sha256').update(resolve(home).toLowerCase()+'\0'+id.toLowerCase()).digest('hex')
  const server = createServer(socket=>socket.destroy())
  await new Promise<void>((ok,fail) => {
    server.once('error', ()=>fail(new Error('DSH 会话已占用或无法独占。')))
    server.listen('\\\\.\\pipe\\orchestrator-dsh-'+key,ok)
  })
  return () => new Promise<void>(ok=>server.close(()=>ok()))
}

const adapter: Adapter = {
  id:'dsh', title:'DeepSeek Harness', getSessionAccess, performSessionAction,
  async probe(profile) {
    try {
      const {config,status,configured} = await inspect(profile, process.cwd())
      const diagnostics = [{level:'info',message:'桌面账户 '+(status.account?'已配置':'未检测到')+'；官方 API '+(status.api?'已配置':'未检测到')+'。'}]
      diagnostics.push({level:bridgePresent()?'info':'warning',message:bridgePresent()?'已发现 DSH 费用桥，运行时检查连接。':'DSH 费用桥尚未就绪。'})
      return {available:configured,version:status.version,message:config.provider+' / '+config.model+' / '+config.mode,capabilities,diagnostics}
    } catch(e) { return {available:false,capabilities:[],message:redactText((e as Error).message)} }
  },
  async run(ctx:RunContext) {
    if (ctx.signal.aborted) throw cancelled()
    const cwd = await realpath(ctx.cwd)
    const sessionId = ctx.sessionId ?? 'session-'+randomUUID()
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) throw new Error('无效的 DSH 会话 ID。')
    const {runtime,config,configured} = await inspect(ctx.profile,cwd)
    if (!configured) throw new Error('DSH '+config.provider+' 凭据未配置或不可读取。')
    const release = await lease(config.runtimeHome,sessionId)
    let rpc:Rpc | undefined
    let toolDir='', toolPatch='', toolLive=false, toolArmed=false
    let bridge:Awaited<ReturnType<typeof prepareBridge>>
    let accepting = false
    let phase = 'initialize'
    let text = '', finish = ''
    let lastError:Error | undefined
    let submissions = Promise.resolve()
    const controls = interactions(ctx,p=>rpc!.write(p))
    const emit = (type:'activity'|'assistant'|'diagnostic'|'quota',message:string) => ctx.emit({type,message:redactForStorage(message),sessionId})
    function packet(p:Packet) {
      const data = p.params ?? {}
      if (p.id !== undefined) {
        if (data.sessionId !== sessionId) {
          rpc!.write({id:p.id,error:{code:-32602,message:'Session not owned'}})
        } else controls.ask(p)
        return
      }
      if (data.sessionId !== sessionId) return
      if (p.method==='user-question.cancelled') { controls.cancel(data.requestId); return }
      if (p.method==='session.status') {
        if (['running','idle'].includes(data.status)) emit('activity','DSH '+data.status)
        return
      }
      if (p.method!=='session.event') return
      const team = teamEvent(sessionId,data)
      if (team) { ctx.emit({...team,message:redactForStorage(team.message)}); return }
      const {type, data:body={}} = data.event ?? {}
      controls.observe(type,body)
      if (type==='turn/start' && toolArmed) toolLive=true
      if (type==='turn/end') {
        toolLive=false
        finish = body.reason?.kind
        if (finish!=='completed') lastError = failure(body.reason,'DSH 回合未完成。')
      } else if (type==='assistant/message') {
        const content=(body.message ?? body).content
        if (Array.isArray(content)) {
          text = content.filter(b=>b.type==='text').map(b=>b.text).join('')
          if (text) emit('assistant',text)
        }
      } else if (['tool/call','tool/result','step/start','turn/start'].includes(type)) {
        const tool=typeof body.name==='string' && /^[\w.:-]{1,80}$/.test(body.name) ? ' · '+body.name : ''
        const phase=type==='tool/call'?'正在调用工具'+tool:type==='tool/result'?'工具已返回'+tool:
          type==='step/start'?'模型处理中':'回合已开始'
        ctx.emit({type:'activity',sessionId,message:redactForStorage(phase),data:{phase:type}})
      } else if (typeof type==='string' && /^(?:tool|turn|step|approval)\//.test(type)) {
        // Never forward raw tool arguments, stdin, output or authorization headers.
        emit('activity',type)
      }
    }
    const abort = () => { controls.close(); rpc?.fail(cancelled()) }
    try {
      bridge=await prepareBridge(ctx, sessionId)
      if (ctx.signal.aborted) throw cancelled()
      const env={...process.env,ELECTRON_RUN_AS_NODE:'1',DSH_HOME:config.runtimeHome,
        DSH_PERMISSION_MODE:config.mode,ORCHESTRATOR_DSH_CREDENTIAL_FILE:join(config.desktopHome,'.credentials.yaml')}
      const args=['--expose-internals',runtime.cli,'--profile','sdk','--patch',localFile('./sdk.patch.yml')]
      if(ctx.managedBaton) {
        toolDir=await mkdtemp(join(tmpdir(),'baton-managed-'))
        toolPatch=join(toolDir,'managed.json')
        await writeFile(toolPatch,JSON.stringify([{insert:[{id:'baton-managed-supervisor-tools',
          name:new URL('./managed-tools.mjs',import.meta.url).href,
          config:{sessionId,readOnly:ctx.profile.permissionMode==='read-only'}}]}]),{flag:'wx',mode:0o600})
        args.push('--patch',toolPatch)
      }
      if (ctx.profile.agentTeams === true) args.push('--patch',localFile('./teams.patch.yml'))
      ctx.signal.addEventListener('abort',abort,{once:true})
      async function initialize(withBridge:boolean) {
        const overlay = withBridge && bridge
        let ready!:()=>void
        const toolReady=new Promise<void>(resolve=>{ready=resolve})
        const instance=new Rpc(runtime.exe,overlay?[...args,'--patch',overlay.patch]:args,cwd,
          overlay?{...env,...overlay.env}:env,packet,line=>bridge?.boot(line),
          ctx.managedBaton ? (m,reply)=>{
            if(rpc!==instance || ctx.signal.aborted || m?.channel!=='baton-supervisor-v1' || m.sessionId!==sessionId) return
            if(m.kind==='ready'){ready();return}
            if(m.kind!=='call' || !Number.isSafeInteger(m.seq) || m.seq<=0) return
            const outcome=callManaged(toolLive?ctx.managedBaton:undefined,sessionId,m.callId,m.tool,m.args)
            reply({channel:'baton-supervisor-v1',kind:'result',seq:m.seq,...outcome})
          } : undefined)
        rpc=instance
        const init=await rpc.request('initialize',{cwd,provider:config.provider,model:config.model,reasoningEffort:ctx.profile.effort,
          approvalRequests:true,capabilities:{userQuestions:true}},60000)
        if (init?.serverInfo?.name!=='deepseek-harness-sdk-runtime') throw new Error('SDK 握手身份不符。')
        if(ctx.managedBaton) {
          let timer:NodeJS.Timeout|undefined
          let onAbort:(()=>void)|undefined
          const aborted=new Promise<never>((_,reject)=>{
            if(ctx.signal.aborted){reject(cancelled());return}
            onAbort=()=>reject(cancelled())
            ctx.signal.addEventListener('abort',onAbort,{once:true})
          })
          try {await Promise.race([toolReady,aborted,instance.closed.then(()=>{throw Error('DSH 已退出')}),
            new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('DSH 未注册 BatonOps 主控工具，未发送任务。')),6000)})])}
          finally {clearTimeout(timer);if(onAbort)ctx.signal.removeEventListener('abort',onAbort)}
        }
        return rpc
      }
      let bridgeActive=!!bridge
      try { rpc=await initialize(bridgeActive) }
      catch (e) {
        if (!bridge || ctx.signal.aborted || (e as {code?:string}).code) throw e
        await rpc?.close(true)
        if (ctx.signal.aborted) throw cancelled()
        emit('diagnostic','带桥接插件的 SDK 未完成握手，正在尝试核心 SDK。')
        bridgeActive=false
        rpc=await initialize(false)
      }
      if (ctx.sessionId) {
        phase='session/resume'
        await rpc.request(phase,{sessionId})
      }
      phase='session/working-directory/get'
      const actual = await rpc.request(phase,{sessionId})
      if (!actual?.cwd || !sameDir(await realpath(actual.cwd),cwd)) throw new Error('DSH 会话工作目录与当前工作树不一致。')
      phase='session/query'
      const preset=await rpc.request(phase,{sessionId,contentBlocks:blocks('/permission '+config.mode)})
      if (preset?.kind!=='command' || preset.execution?.result?.kind!=='success') throw new Error('DSH 未确认所请求的权限预设。')
      ctx.emit({type:'session',sessionId,message:'DSH 会话已就绪',data:{provider:config.provider,model:config.model,permissionMode:config.mode}})
      const prompt = async (value:string) => {
        const ack = await rpc!.request('session/prompt',{sessionId,contentBlocks:blocks(value)})
        if (!ack?.messageId) throw new Error('DSH 未确认消息入队。')
      }
      ctx.bind({answer:controls.answer,async send(value,assertAuthorized) {
        if (!accepting) throw new Error('DSH 当前未接收追加消息。')
        let denial: {error:unknown}|undefined
        const sent = submissions.then(()=>{
          try { assertAuthorized?.() }
          catch (error) { denial = {error}; return }
          return prompt(value)
        })
        submissions = sent
        await sent
        if (denial) throw denial.error
      }})
      phase='session/prompt'
      toolArmed=!!ctx.managedBaton
      await prompt(ctx.prompt)
      accepting=true
      phase='session/wait'
      for (;;) {
        const sent=submissions
        await sent
        await rpc.request(phase,{sessionId},0)
        if (sent===submissions) break
      }
      accepting=false
      toolArmed=toolLive=false
      if (finish!=='completed') throw lastError ?? new Error('DSH 缺少已完成的回合终态。')
      if (bridgeActive) await bridge?.snapshot()
      if (ctx.signal.aborted) throw cancelled()
      return {text:redactText(text),sessionId}
    } catch(e) {
      if (ctx.signal.aborted) throw cancelled()
      const err=lastError ?? e as Error
      if ('code' in err && (err.code==='QUOTA' || err.code==='RATE_LIMIT')) emit('quota',err.message)
      throw Object.assign(new Error(phase+' · '+redactText(err.message)), 'code' in err ? {code:err.code} : {})
    } finally {
      accepting=false
      toolArmed=toolLive=false
      controls.close()
      ctx.signal.removeEventListener('abort',abort)
      try { await rpc?.close(ctx.signal.aborted) }
      finally {
        try { await bridge?.cleanup().catch(()=>emit('diagnostic','无法清理临时桥接 overlay。')) }
        finally {
          try {if(toolDir) await rm(toolDir,{recursive:true,force:true,maxRetries:5,retryDelay:50}).catch(()=>emit('diagnostic','无法清理临时主控工具 overlay。'))}
          finally {await release()}
        }
      }
    }
  },
}
export default adapter

