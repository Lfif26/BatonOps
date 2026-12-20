import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { RunContext } from '../../src/contracts.ts'
import type { Packet } from './transport.ts'

const hidden = '[已隐藏]'
const missing = '无可核对的完整操作详情，请拒绝并让 Worker 补充后重试。'
// Only selected display fields enter AO. Suppress the entire field on sensitive syntax,
// including multiline/quoted secrets and header or CLI credential arguments.
function preview(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return
  if (value.length > 2048 || /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value.replaceAll('\r\n','\n')) ||
      /(?:authorization|cookie|bearer\s|basic\s+[A-Za-z0-9+/=]+|token\b|token[_-]|api[_-]?key|password|passwd|secret|credential|private[_ -]?key|--data(?:-raw|-binary)?\s|(?:^|\s)(?:-u|--user)\s|:\/\/[^/\s]+@|sk-[\w-]{10,}|gh[pousr]_\w+|github_pat_|AKIA[A-Z0-9]{16}|[A-Za-z0-9+/_=-]{65,})/i.test(value)) return hidden
  return value
}
function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.:-]{1,180}$/.test(value) && preview(value) === value ? value : undefined
}
const visible = (value?: string) => !!value && value !== hidden

type Call = {tool:string; cwd?:string; command?:string; path?:string; reason?:string; mode?:string}
function callSummary(data:any, directory:string): Call | undefined {
  const tool = identifier(data.name)
  if (!tool || typeof data.arguments !== 'string') return
  let args
  try { args = JSON.parse(data.arguments) } catch { return }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return
  const shell = tool === 'pwsh' || tool === 'bash'
  const dir = shell && args.workdir !== undefined
    ? (typeof args.workdir === 'string' && args.workdir.trim() ? resolve(directory,args.workdir) : undefined)
    : directory
  return {tool, cwd:preview(dir), command:shell ? preview(args.command) : undefined,
    path:['write','edit','read','read_image'].includes(tool) ? preview(args.file_path) : undefined,
    reason:preview(args.justification), mode:preview(args.sandbox_permissions)}
}

type Choice = {
  id:string; question:string; detail?:string; options?:{label:string; description?:string}[]; multiSelect?:boolean
  intent?:{kind:string; approve?:string; reject?:string; always?:string; callId?:string}
}
type Pending = {sessionId:string; callId?:string; questionId?:string; answer:(value:string)=>void}
type Audit = {tool:string; callId?:string; reason?:string; requestId?:string}

export function interactions(ctx: RunContext, reply: (p:Packet)=>void) {
  // One instance belongs to one SDK session and transport.
  const pending = new Map<string, Pending>()
  const calls = new Map<string, Call>()
  const audits = new Map<string, Audit>()
  let directory = ctx.cwd
  const readOnly = ctx.profile.permissionMode === 'read-only'

  function resolved(id:string, message:string, data:Record<string,unknown> = {}) {
    const item = pending.get(id)
    if (!item) return
    pending.delete(id)
    ctx.emit({type:'activity',sessionId:item.sessionId,message,data:{...data,resolvedRequestId:id}})
  }
  function close() {
    for (const id of pending.keys()) resolved(id,'DSH 请求已失效')
    calls.clear()
    audits.clear()
  }
  function observe(type:string, data:any) {
    if (type === 'turn/end') { close(); return }
    if (type === 'working-directory/change' && typeof data.cwd === 'string') directory = data.cwd
    const callId = identifier(data.callId)
    if (type === 'tool/call' && callId) {
      const summary = callSummary(data,directory)
      if (summary) calls.set(callId,summary)
    } else if (type === 'approval/asked') {
      const id = identifier(data.id), tool = identifier(data.toolName)
      if (id && tool) audits.set(id,{tool,callId,reason:preview(data.reason)})
    } else if (type === 'approval/decided') {
      const audit = audits.get(data.id)
      if (audit?.requestId) {
        const outcome = ['allowed-once','rejected','cancelled','unavailable'].includes(data.outcome) ? data.outcome : undefined
        resolved(audit.requestId,'DSH 审批已结束',{approvalId:data.id,callId:audit.callId,outcome})
      }
      audits.delete(data.id)
    } else if (type === 'tool/result') {
      const ended = identifier(data.message?.toolCallId)
      if (!ended) return
      calls.delete(ended)
      for (const [id,item] of pending) if (item.callId === ended) resolved(id,'DSH 工具调用已结束')
      for (const [id,audit] of audits) if (audit.callId === ended) audits.delete(id)
    }
  }

  function ask(p:Packet) {
    const params = p.params
    const sessionId = params.sessionId
    const requestId = randomUUID()
    const rpcId = typeof p.id === 'number' ? p.id : identifier(p.id)
    const respond = (result:unknown) => reply({id:p.id,result})
    if (p.method === 'approval/request') {
      const tool = identifier(params.toolName)
      const callId = identifier(params.callId)
      const call = callId && calls.get(callId)
      const details = call && call.tool === tool ? call : undefined
      const matches = [...audits].filter(([,a])=>a.tool === tool && a.callId === callId && a.reason === preview(params.reason) && !a.requestId)
      const auditId = matches.length === 1 ? matches[0][0] : undefined
      if (auditId) audits.get(auditId)!.requestId = requestId
      const reason = preview(params.reason) ?? details?.reason
      const complete = !!auditId && (visible(details?.command) || visible(details?.path)) && visible(details?.cwd) && visible(reason)
        && (!details?.mode || visible(details.mode))
      const options = ['rejected','cancelled']
      if (complete && !readOnly) options.unshift('allowed-once')
      const question = '审批 '+(tool ?? '未知工具')+' 的本次操作'
      pending.set(requestId,{sessionId,callId,answer(value) {
        const aliases:Record<string,string> = {approve:'allowed-once','允许':'allowed-once',deny:'rejected','拒绝':'rejected','取消':'cancelled'}
        const input = value.trim().toLowerCase()
        const outcome = Object.hasOwn(aliases,input) ? aliases[input] : input
        if (!options.includes(outcome)) throw new Error(readOnly ? '只读配置仅可拒绝或取消。' : '请核对详情并选择可用的审批决定。')
        respond({outcome})
      }})
      ctx.emit({type:'approval',sessionId,message:question,data:{requestId,question,tool,callId,rpcId,approvalId:auditId,
        command:details?.command,path:details?.path,cwd:details?.cwd,reason,options,
        preview:[details?.mode && '请求权限 '+details.mode,!complete && missing,readOnly && '当前为只读配置',
          callId && '工具调用 '+callId,auditId && '原生审批 '+auditId].filter(Boolean).join('\n')}})
      return
    }
    if (p.method !== 'user-question/ask') {
      reply({id:p.id,error:{code:-32601,message:'Method not found'}})
      return
    }
    const questions:Choice[] = params.questions
    if (!identifier(params.requestId) || !Array.isArray(questions) || !questions.length ||
        !questions.every(q=>identifier(q?.id) && typeof q.question === 'string' &&
          (q.options === undefined || (Array.isArray(q.options) && q.options.every(o=>typeof o?.label === 'string')))) ||
        new Set(questions.map(q=>q.id)).size !== questions.length) {
      reply({id:p.id,error:{code:-32602,message:'Invalid questions'}})
      return
    }
    const answers:{id:string;selected:string[];custom?:string}[] = []
    function next(index:number) {
      const q = questions[index], intent = q.intent
      const id = requestId+'/'+index
      const approval = intent?.kind === 'approval'
      const labels = (q.options ?? []).map(o=>o.label)
      const question = preview(q.question) ?? 'DSH 请求输入'
      const detail = preview(q.detail)
      const reject = intent?.reject !== intent?.approve && intent?.reject !== intent?.always ? intent?.reject : undefined
      const complete = visible(preview(q.question)) && visible(detail) && !!intent?.approve && !!intent.reject &&
        labels.includes(intent.approve) && labels.includes(intent.reject) && intent.approve !== intent.reject &&
        (!intent.always || (intent.always !== intent.reject && intent.always !== intent.approve)) &&
        labels.every(label=>visible(preview(label)))
      const options = labels.filter(label=>preview(label) === label &&
        (!approval || (label === reject || (complete && !readOnly && [intent.approve,intent.always].includes(label)))))
      pending.set(id,{sessionId,questionId:params.requestId,answer(value) {
        const input=value.trim()
        if (!input) throw new Error('回答不能为空。')
        if (approval && input === 'cancelled' && !options.includes(input)) { respond({cancelled:true}); return }
        if (approval && !options.includes(input)) throw new Error('请选择可用的原生审批选项。')
        const values = !approval && q.multiSelect ? input.split('\n').map(s=>s.trim()) : [input]
        const selected = values.filter(s=>options.includes(s))
        const custom = values.filter(s=>!options.includes(s)).join('\n')
        answers.push({id:q.id,selected,...(custom ? {custom} : {})})
        if (index+1 === questions.length) {
          try { respond({answers}) } catch (error) { answers.pop(); throw error }
        } else next(index+1)
      }})
      const notes = (q.options ?? []).filter(o=>options.includes(o.label) && o.description)
        .map(o=>o.label+' · '+preview(o.description))
      const info = [detail,...notes,approval && !complete && missing,approval && readOnly && '当前为只读配置'].filter(Boolean)
      ctx.emit({type:approval?'approval':'user_input',sessionId,message:question,data:{requestId:id,question,
        options:approval && !options.includes('cancelled') ? [...options,'cancelled'] : options,
        preview:info.join('\n'),rpcId,nativeRequestId:params.requestId,questionId:q.id,callId:identifier(intent?.callId),multiSelect:q.multiSelect === true}})
    }
    next(0)
  }
  return {ask,observe,close,cancel(cancelId:string) {
    if (!cancelId) return
    for (const [id,item] of pending) if (item.questionId === cancelId) resolved(id,'DSH 已撤销提问')
  }, async answer(id:string,value:string,assertAuthorized?:()=>void) {
    const item=pending.get(id)
    if (!item || ctx.signal.aborted) throw new Error('DSH 请求已结束或编号无效。')
    assertAuthorized?.()
    item.answer(value)
    resolved(id,'已向 DSH 发送答复')
  }}
}
