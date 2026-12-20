import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import { once } from 'node:events'

export type Block = {type:'text'; text:string} | {type:'tool_use';id:string;name:string;input:object}
export type Answer = string | Block | number
export async function model(reply:(body:any)=>Answer | Promise<Answer>) {
  const server=createServer(async (req,res)=>{
    if (req.method === 'GET' && req.url === '/models') {
      res.setHeader('Content-Type','application/json')
      res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}))
      return
    }
    const raw:Buffer[]=[]
    for await (const chunk of req) raw.push(chunk)
    let answer:Answer
    try { answer=await reply(JSON.parse(Buffer.concat(raw).toString())) }
    catch { answer=400 }
    if (typeof answer==='number') {
      res.writeHead(answer,{'Content-Type':'application/json'})
      res.end(JSON.stringify({type:'error',error:{type:'fixture_error',message:'Local fixture'}}))
      return
    }
    const block:Block=typeof answer==='string'?{type:'text',text:answer}:answer
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    streamEvent(res,'message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',model:'deepseek-flash',content:[],usage:{input_tokens:20,output_tokens:0}}})
    const content_block=block.type==='text'?{type:'text',text:''}:{...block,input:{}}
    streamEvent(res,'content_block_start',{index:0,content_block})
    const delta=block.type==='text'?{type:'text_delta',text:block.text}:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}
    streamEvent(res,'content_block_delta',{index:0,delta})
    streamEvent(res,'content_block_stop',{index:0})
    streamEvent(res,'message_delta',{delta:{stop_reason:block.type==='text'?'end_turn':'tool_use',stop_sequence:null},usage:{output_tokens:5}})
    streamEvent(res,'message_stop',{})
    res.end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address=server.address()
  if (!address || typeof address==='string') throw new Error('Fixture failed to bind')
  return {url:'http://127.0.0.1:'+address.port,async close() {
    server.closeAllConnections()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
  }}
}
function streamEvent(res:ServerResponse,type:string,body:object) {
  res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n')
}

