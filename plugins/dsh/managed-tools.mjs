// An invocation-only Cordis plugin. No listener, bearer credential, SQL, shell or public RPC endpoint.
import { toolSpecs, validCallId } from '../../src/managed-baton-tools.mjs'
export const name='baton-managed-supervisor-tools'
export const inject=['tools','agents']
export function apply(ctx,config) {
  if (typeof process.send!=='function' || typeof config?.sessionId!=='string') throw Error('缺少 BatonOps 宿主管道')
  const pending=new Map()
  let seq=0
  const receive=m=>{
    if(m?.channel!=='baton-supervisor-v1' || m.kind!=='result') return
    const p=pending.get(m.seq)
    if(!p) return
    pending.delete(m.seq); clearTimeout(p.timer)
    if(typeof m.text!=='string' || m.text.length>4096 || m.success!==true) p.no(Error('BatonOps 拒绝操作，未确认执行。'))
    else p.ok(m.text)
  }
  const dispose=()=>{
    process.off('message',receive)
    for(const p of pending.values()) {clearTimeout(p.timer);p.no(Error('BatonOps 已断开'))}
    pending.clear()
  }
  ctx.on('dispose',dispose)
  process.on('message',receive)
  const owns=agent=>!!agent && agent.session?.id===config.sessionId && ctx.agents.get(config.sessionId)===agent
  for(const spec of toolSpecs.filter(x=>!config.readOnly || x.name==='baton_status')) {
    ctx.tools.register({name:spec.name,description:spec.description,parameters:spec.inputSchema,
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
      async execute(args,exec) {
        const agent=exec?.agent
        if(!owns(agent) ||
          !validCallId(exec?.callId) || !process.connected || pending.size>=8) throw Error('当前会话不是绑定的 BatonOps 主控')
        const n=++seq
        return await new Promise((ok,no)=>{
          const timer=setTimeout(()=>{pending.delete(n);no(Error('BatonOps 未确认工具返回；请在工作台核对'))},5000)
          pending.set(n,{ok,no,timer})
          try {
            process.send({channel:'baton-supervisor-v1',kind:'call',seq:n,sessionId:config.sessionId,
              callId:exec.callId,tool:spec.name,args},error=>{if(error&&pending.delete(n)){clearTimeout(timer);no(Error('BatonOps 已断开'))}})
          } catch {
            if(pending.delete(n)){clearTimeout(timer);no(Error('BatonOps 已断开'))}
          }
        })
      }
    },{when:scope=>owns(scope?.agent)})
  }
  process.send({channel:'baton-supervisor-v1',kind:'ready',sessionId:config.sessionId})
}
