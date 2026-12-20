import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { cleanProjectGitEnv, repositoryVerificationFeature, requestAfterProjectHandshake } from '../src/transport.mjs'

const selected=path.join(tmpdir(),'fixture-selected')
const other=path.join(tmpdir(),'fixture-unselected')

test('Git probe and service startup discard inherited Git variables without dropping the runtime environment',()=>{
  const before={PATH:'fixture-bin',HOME:'fixture-home',AO_NODE_BIN:'fixture-node',
    GIT_DIR:'unused fixture',GIT_WORK_TREE:'unused fixture',git_index_file:'unused fixture',
    GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'fixture-setting',GIT_CONFIG_VALUE_0:'fixture-value'}
  assert.deepEqual(cleanProjectGitEnv(before),{PATH:'fixture-bin',HOME:'fixture-home',AO_NODE_BIN:'fixture-node'})
  assert.equal(before.GIT_DIR,'unused fixture')
})

test('identity and protocol gates decline writes before dispatch when handshake metadata is unexpected',async()=>{
  for(const [ping,code] of [
    [{root:other,version:1},'AO_PROJECT_IDENTITY'],
    [{root:selected.toUpperCase(),version:1},'AO_PROJECT_IDENTITY'],
    [{version:1},'AO_PROJECT_IDENTITY'],
    [{root:selected,version:2},'AO_PROTOCOL_VERSION'],
    [{root:selected,version:'1'},'AO_PROTOCOL_VERSION'],
    [{root:selected},'AO_PROTOCOL_VERSION']
  ] as const) {
    const methods:string[]=[]
    const send=async(method:string)=>{methods.push(method); return ping}
    await assert.rejects(requestAfterProjectHandshake(selected,'task.create',{},1000,send),{code})
    assert.deepEqual(methods,['ping'])
    await assert.rejects(requestAfterProjectHandshake(selected,'ping',{},1000,send),{code})
    assert.deepEqual(methods,['ping','ping'])
  }
  const methods:string[]=[]
  const old=async(method:string)=>{methods.push(method);return {root:selected,version:1}}
  await assert.rejects(requestAfterProjectHandshake(selected,'task.create',{},1000,old),{code:'AO_PROTOCOL_VERSION'})
  assert.deepEqual(methods,['ping'])
})

test('only the verified project receives the operation and its native context',async()=>{
  const calls:{method:string,params:unknown,timeout:number,context:unknown}[]=[]
  const identity={root:selected,version:1,serviceVersion:'0.1.2',enabledFeatures:[repositoryVerificationFeature]}
  const input={title:'ordinary test'}
  const native={codexThreadId:'fixture-thread'}
  const send=async(method:string,params:unknown,timeout:number,context:unknown)=>{
    calls.push({method,params,timeout,context})
    return method==='ping'?identity:'ack'
  }
  assert.deepEqual(await requestAfterProjectHandshake(selected,'ping',{label:'caller data'},1000,send,native),identity)
  assert.equal(calls[0].timeout,1000)
  assert.equal(await requestAfterProjectHandshake(selected,'task.create',input,1000,send,native),'ack')
  assert.deepEqual(calls.map(({method,params,context})=>({method,params,context})),[
    {method:'ping',params:{},context:undefined},
    {method:'ping',params:{},context:undefined},
    {method:'task.create',params:input,context:native}
  ])
  assert.ok(calls[2].timeout>0&&calls[2].timeout<=1000)
})
