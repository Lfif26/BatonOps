import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { interactions } from '../interaction.ts'
import type { Packet } from '../transport.ts'
import type { AdapterEvent, Profile } from '../../../src/contracts.ts'

const sessionId = 'fixture-session'
const cwd = resolve('fixture-worktree')
const command = 'node --test desktop/renderer.test.mjs'
const reason = 'escalate sandbox to danger-full-access: run the browser test'
const callId = 'call_fixture'

// rc.5 SDK host packets, emitted session.event data, and the durable approval audit.
// No provider, live work order, or tool process participates in these tests.
function harness(permissionMode:Profile['permissionMode']='workspace-write') {
  const events:AdapterEvent[] = [], replies:Packet[] = []
  const abort = new AbortController()
  const controls = interactions({cwd,prompt:'fixture',signal:abort.signal,
    profile:{id:'fixture',name:'fixture',adapter:'dsh',permissionMode},emit:e=>events.push(e),bind(){}},p=>replies.push(p))
  function call(name='pwsh',args:object={command,justification:'run the browser test',sandbox_permissions:'danger-full-access'},id=callId) {
    controls.observe('tool/call',{turn:1,step:2,callId:id,name,arguments:JSON.stringify(args)})
  }
  function approve(name='pwsh',id=callId) {
    controls.observe('approval/asked',{id:'audit_fixture',toolName:name,callId:id,reason})
    controls.ask({id:'req_rpc_fixture',method:'approval/request',params:{sessionId,toolName:name,callId:id,reason}})
    return events.at(-1)!.data!
  }
  function ask(questions:object[]) {
    controls.ask({id:'req_question',method:'user-question/ask',params:{sessionId,requestId:'native_fixture',questions}})
    return events.at(-1)!.data!
  }
  return {controls,call,approve,ask,events,replies,abort}
}

for (const outcome of ['allowed-once','rejected','cancelled']) {
  test('SDK tool approval round trip: '+outcome,async()=>{
    const h=harness()
    h.call()
    const req=h.approve()
    assert.equal(h.replies.length,0)
    assert.deepEqual([req.command,req.cwd,req.reason,req.tool],[command,cwd,reason,'pwsh'])
    assert.deepEqual([req.rpcId,req.callId,req.approvalId],['req_rpc_fixture',callId,'audit_fixture'])
    assert.deepEqual(req.options,['allowed-once','rejected','cancelled'])
    await h.controls.answer(req.requestId,outcome)
    assert.deepEqual(h.replies,[{id:'req_rpc_fixture',result:{outcome}}])
    assert.equal(h.events.at(-1)?.data?.resolvedRequestId,req.requestId)
    await assert.rejects(h.controls.answer(req.requestId,'allowed-once'))
  })
}

test('only matching committed calls supply details and only selected fields escape',async()=>{
  const h=harness()
  h.controls.observe('working-directory/change',{cwd:resolve(cwd,'other')})
  h.call('write',{file_path:'out.txt',content:'PRIVATE_FILE_CONTENT'})
  h.call('pwsh',{command:'OTHER_COMMAND'},'neighbor')
  const req=h.approve('write')
  assert.equal(req.path,'out.txt')
  assert.equal(req.cwd,resolve(cwd,'other'))
  assert.equal(req.command,undefined)
  h.controls.observe('tool/result',{message:{toolCallId:'neighbor',content:'PRIVATE_STDOUT'}})
  assert.doesNotMatch(JSON.stringify(h.events),/PRIVATE|OTHER_COMMAND/)
  await h.controls.answer(req.requestId,'allowed-once')
})

test('missing, mismatched, sensitive or truncated actions cannot grant access',async()=>{
  for (const variant of ['missing','mismatch','ui','password','header','long','broken']) {
    const h=harness()
    if (variant==='mismatch') h.call('bash',{command})
    if (variant==='ui') h.call('ui',{path:'untrusted',content:'PRIVATE_UI'})
    if (variant==='password') h.call('pwsh',{command:'curl --password "PRIVATE PASSWORD"'})
    if (variant==='header') h.call('pwsh',{command:'curl -H "Authorization: Basic PRIVATE_VALUE"'})
    if (variant==='long') h.call('pwsh',{command:'dir; '.repeat(600)+'PRIVATE_TAIL'})
    if (variant==='broken') h.controls.observe('tool/call',{callId,name:'pwsh',arguments:'{'})
    const req=h.approve(variant==='ui'?'ui':'pwsh')
    assert.match(req.preview,/无可核对.*重试/)
    assert.deepEqual(req.options,['rejected','cancelled'])
    assert.doesNotMatch(JSON.stringify(h.events),/PRIVATE/)
    await assert.rejects(h.controls.answer(req.requestId,'approve'))
    await h.controls.answer(req.requestId,'rejected')
  }
})

test('read-only never grants a native escalation',async()=>{
  const h=harness('read-only')
  h.call()
  const req=h.approve()
  assert.equal(req.options.includes('allowed-once'),false)
  await assert.rejects(h.controls.answer(req.requestId,'允许'),/只读/)
  await h.controls.answer(req.requestId,'rejected')
})

test('audit decision, unknown tool result, turn end and disconnect expire pending controls',async()=>{
  for (const end of ['approval/decided','tool/result','turn/end','close']) {
    const h=harness()
    h.call()
    const req=h.approve()
    h.controls.observe('approval/decided',{id:'other',outcome:'cancelled'})
    h.controls.observe('tool/result',{message:{toolCallId:'other'}})
    assert.equal(h.events.length,1)
    if (end==='close') h.controls.close()
    else h.controls.observe(end,{id:'audit_fixture',outcome:'cancelled',error:{code:'TOOL_OUTCOME_UNKNOWN'},message:{toolCallId:callId}})
    assert.equal(h.events.at(-1)?.data?.resolvedRequestId,req.requestId)
    await assert.rejects(h.controls.answer(req.requestId,'allowed-once'))
    assert.deepEqual(h.replies,[])
  }
})

test('Q&A batches preserve selected labels, option details and custom text',async()=>{
  const h=harness()
  const q=h.ask([{id:'first',question:'Select',detail:'Scope',multiSelect:true,
    options:[{label:'one',description:'First option'},{label:'two'}]},{id:'next',question:'Explain'}])
  assert.equal(q.nativeRequestId,'native_fixture')
  assert.match(q.preview,/Scope[\s\S]*First option/)
  await h.controls.answer(q.requestId,'one\ntwo\nadditional')
  assert.deepEqual(h.replies,[])
  const next=h.events.findLast(e=>e.type==='user_input')!.data!
  await h.controls.answer(next.requestId,'done')
  assert.deepEqual(h.replies,[{id:'req_question',result:{answers:[
    {id:'first',selected:['one','two'],custom:'additional'},{id:'next',selected:[],custom:'done'}]}}])
})

test('SDK cancellation expires only the current question of that batch',async()=>{
  const h=harness()
  const q=h.ask([{id:'a',question:'first'},{id:'b',question:'second'}])
  await h.controls.answer(q.requestId,'first answer')
  const next=h.events.findLast(e=>e.type==='user_input')!.data!
  h.controls.cancel('other')
  h.controls.cancel('native_fixture')
  assert.equal(h.events.at(-1)?.data?.resolvedRequestId,next.requestId)
  await assert.rejects(h.controls.answer(next.requestId,'late'))
  assert.deepEqual(h.replies,[])
})

test('permission-intent Q&A uses native labels and prevents blind, custom or read-only grants',async()=>{
  const intent={kind:'approval',approve:'Allow for this session',reject:'Deny',always:'Always allow'}
  for (const variant of ['normal','missing','readonly','ambiguous','dismiss']) {
    const h=harness(variant==='readonly'?'read-only':'workspace-write')
    const q=h.ask([{id:'cua-app-access',question:'Control Fixture App?',detail:variant==='missing'?undefined:'Read and control its windows',
      options:[intent.approve,intent.reject,intent.always].map(label=>({label})),intent:variant==='ambiguous'?{...intent,reject:intent.approve}:intent}])
    assert.equal(h.events[0].type,'approval')
    await assert.rejects(h.controls.answer(q.requestId,'some custom text'))
    if (variant==='normal') {
      await h.controls.answer(q.requestId,intent.approve)
      assert.deepEqual(h.replies[0].result,{answers:[{id:'cua-app-access',selected:[intent.approve]}]})
    } else if (variant==='ambiguous' || variant==='dismiss') {
      if (variant==='ambiguous') await assert.rejects(h.controls.answer(q.requestId,intent.approve))
      await h.controls.answer(q.requestId,'cancelled')
      assert.deepEqual(h.replies[0].result,{cancelled:true})
    } else {
      assert.deepEqual(q.options,[intent.reject,'cancelled'])
      await assert.rejects(h.controls.answer(q.requestId,intent.always))
      await h.controls.answer(q.requestId,intent.reject)
      assert.deepEqual(h.replies[0].result,{answers:[{id:'cua-app-access',selected:['Deny']}]})
    }
  }
})
