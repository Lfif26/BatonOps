// Deliberately not an RPC proxy. Only these two app capabilities exist; the host owns all identity.
export const toolSpecs = [
  {name:'baton_status', description:'Read live counts for this BatonOps project. No arguments or file access.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'baton_create_draft', description:'Create one ordinary, unscheduled worker task at the user’s request. Never dispatches. Return the task ID.',
    inputSchema:{type:'object',properties:{
      title:{type:'string',description:'Short task title'}, prompt:{type:'string',description:'Work requested by the user'},
      acceptance:{type:'string',description:'How the user will know it is done'}},
      required:['title','prompt','acceptance'],additionalProperties:false}}
]
const plain = x => x !== null && typeof x === 'object' &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null)
const text = (s,n) => typeof s === 'string' && s.trim().length > 0 && s.length <= n && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s)
export function toolArgs(name,args) {
  if (!plain(args)) throw Error('无效的工作台工具参数')
  const keys = Object.keys(args).sort().join(',')
  if (name === 'baton_status' && keys === '') return {}
  if (name === 'baton_create_draft' && keys === 'acceptance,prompt,title' &&
      text(args.title,160) && !/[\r\n]/.test(args.title) && text(args.prompt,4000) && text(args.acceptance,1000))
    return {title:args.title.trim(),prompt:args.prompt.trim(),acceptance:args.acceptance.trim()}
  throw Error('不支持的工作台工具或参数')
}
export const validCallId = id => typeof id === 'string' && id.length <= 160 && /^[a-zA-Z0-9_.:-]+$/.test(id)

// Only the outcome passes back to native harnesses, never exception text from Core/SQLite or arbitrary records.
export function callManaged(capability,sessionId,callId,tool,args) {
  try {
    if (!capability || !validCallId(callId)) throw Error()
    const result = capability(sessionId,callId,tool,toolArgs(tool,args))
    return {success:true,text:JSON.stringify(result)}
  } catch { return {success:false,text:'BatonOps 拒绝此操作：请核对参数、当前主控归属或只读权限；不要用 shell 或其他通道重试。'} }
}
