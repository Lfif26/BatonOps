import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { installation } from './runtime.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Rpc } from './transport.ts'
import type { RunContext } from '../../src/contracts.ts'
import { callManaged } from '../../src/managed-baton-tools.mjs'

// Boot the installed Windows SDK with a private empty home. No account and no session/prompt or model call.
test('installed DSH SDK loads the scoped Cordis overlay and acknowledges it before prompting', {
  skip:!existsSync(join(process.env.DSH_DESKTOP_ROOT??'E:/DSH_Desktop','DeepSeek Harness.exe')),timeout:35000
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ds-sdk-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100}))
  const home=join(dir,'home');await mkdir(home)
  const creds=join(home,'empty.yaml');await writeFile(creds,'{}\n')
  const overlay=join(dir,'managed.json'),sessionId='native-demo'
  await writeFile(overlay,JSON.stringify([{insert:[{id:'baton-managed-supervisor-tools',
    name:new URL('./managed-tools.mjs',import.meta.url).href,config:{sessionId,readOnly:false}}]}]))
  const runtime=installation()
  const args=['--expose-internals',runtime.cli,'--profile','sdk','--patch',fileURLToPath(new URL('./sdk.patch.yml',import.meta.url)),'--patch',overlay]
  const env={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,ComSpec:process.env.ComSpec,
    TMP:dir,TEMP:dir,USERPROFILE:home,HOME:home,LOCALAPPDATA:home,APPDATA:home,
    ELECTRON_RUN_AS_NODE:'1',DSH_HOME:home,DSH_PERMISSION_MODE:'workspace-write',ORCHESTRATOR_DSH_CREDENTIAL_FILE:creds}
  let ready=false
  const rpc=new Rpc(runtime.exe,args,dir,env,()=>{},()=>{},m=>{if(m?.channel==='baton-supervisor-v1' && m.kind==='ready' && m.sessionId===sessionId)ready=true})
  try{
    const response=await rpc.request('initialize',{cwd:dir,provider:'deepseek-account',model:'deepseek-flash',
      approvalRequests:true,capabilities:{userQuestions:true}},18000)
    assert.equal(response?.serverInfo?.name,'deepseek-harness-sdk-runtime')
    for(let i=0;i<100 && !ready;i++)await new Promise(ok=>setTimeout(ok,30))
    assert.ok(ready,'installed DSH Plugin must actually register the tools')
  }finally{await rpc.close(false)}
})

// The plugin and private IPC are real, the model loop and agent registry are fixtures.
// A typed callback is passed only to this child instance. No named pipe, account, shell or listener.
test('DSH root tools register on private IPC; root can read and draft, descendants and spoofed roots cannot', {timeout:15000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ds-tools-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}))
  const file=join(dir,'h.mjs')
  await writeFile(file,`
import {createInterface} from 'node:readline'
import {apply} from ${JSON.stringify(new URL('./managed-tools.mjs',import.meta.url).href)}
const defs=new Map(),guards=new Map(),id='owned-dsh',root={session:{id}},child={session:{id:'descendant'}}
let dispose
apply({agents:{get:(key)=>key===id?root:child},tools:{register:(v,o)=>{defs.set(v.name,v);guards.set(v.name,o.when)}},
  on:(name,fn)=>{dispose=fn}}, {sessionId:id,readOnly:false})
const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n')
createInterface({input:process.stdin}).on('line',async line=>{
  const p=JSON.parse(line)
  if(p.method==='check'){
    const results=[]
    for(const [agent,tool,args] of [[root,'baton_status',{}],[root,'baton_create_draft',{title:'one',prompt:'work',acceptance:'check'}],
      [child,'baton_status',{}],[{session:{id}},'baton_status',{}],[root,'baton_create_draft',{project:'other'}]]){
      const active=guards.get(tool)({agent})
      try{const text=await defs.get(tool).execute(args,{agent,callId:'d-'+results.length});results.push([active,JSON.parse(text)])}
      catch{results.push([active,'denied'])}
    }
    send(p.id,results)
  } else if(p.method==='shutdown'){dispose();send(p.id,{});process.disconnect();process.stdin.destroy()}
})`)
  const calls:string[]=[]
  const rpc=new Rpc(process.execPath,[file],dir,{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH},()=>{},()=>{},(m,reply)=>{
    if(m.kind!=='call')return
    const result=callManaged((sid:string,_id:string,name:string)=>{
      assert.equal(sid,'owned-dsh');calls.push(name);return {ok:name}
    },m.sessionId,m.callId,m.tool,m.args)
    reply({channel:'baton-supervisor-v1',kind:'result',seq:m.seq,...result})
  })
  try{
    assert.deepEqual(await rpc.request('check',{}),[[true,{ok:'baton_status'}],[true,{ok:'baton_create_draft'}],
      [false,'denied'],[false,'denied'],[true,'denied']])
    assert.deepEqual(calls,['baton_status','baton_create_draft'])
  } finally {await rpc.close(false)}
})

// Redirect only this adapter instance's host boundaries. The handshake, overlay,
// fallback, lease and finally blocks all run in the real adapter.
export { realpath, writeFile } from 'node:fs/promises'
export { localFile } from './runtime.ts'
export { failure, cancelled } from './transport.ts'
export const bridgePresent = () => true
export let inspect: () => unknown
export let prepareBridge: () => unknown
export let createOverlay: () => Promise<string>
export let removeOverlay: typeof rm
export let FixtureRpc: unknown

test('managed DSH fallback requires a fresh tool handshake and unwinds every cleanup stage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ds-fallback-'))
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5}))
  const entry = new URL('./adapter.ts?managed-fixture', import.meta.url).href
  const fixture = 'data:text/javascript,' + encodeURIComponent(
    'export * from ' + JSON.stringify(import.meta.url) + '; export {FixtureRpc as Rpc, createOverlay as mkdtemp, removeOverlay as rm} from ' + JSON.stringify(import.meta.url))
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === entry && ['./runtime.ts','./bridge.ts','./transport.ts','node:fs/promises'].includes(specifier))
        return {url:fixture, shortCircuit:true}
      return next(specifier, context)
    }
  })
  const adapter = await import(entry).then(m => m.default).finally(() => hooks.deregister())
  const sessionId = 'fixture-managed'
  const marker = 'synthetic-private-detail'
  inspect = () => ({configured:true, runtime:{exe:'fixture', cli:'fixture'},
    config:{runtimeHome:dir, desktopHome:dir, mode:'read-only', provider:'fixture', model:'fixture'}})
  for (const scenario of ['fallback', 'missing-ready', 'close-error']) {
    const events:string[] = [], closes:boolean[] = [], prompts:string[] = []
    let overlay = '', cleaned = 0, calls = 0, removed = 0
    const denials:boolean[] = []
    const patches:boolean[] = []
    prepareBridge = () => ({patch:'fixture-bridge', env:{FIXTURE_MARKER:marker},
      async cleanup() { cleaned++; throw Error(marker) }})
    createOverlay = async () => overlay = await mkdtemp(join(dir, 'overlay-'))
    removeOverlay = async path => {
      if (path === overlay) removed++
      throw Error(marker)
    }
    FixtureRpc = class {
      closed = new Promise<void>(() => {})
      send: Function
      packet: Function
      withBridge: boolean
      file: string
      constructor(_exe:string, args:string[], _cwd:string, env:NodeJS.ProcessEnv, packet:Function, _line:Function, send:Function) {
        this.send = send
        this.packet = packet
        this.withBridge = args.includes('fixture-bridge')
        patches.push(this.withBridge)
        assert.equal(env.FIXTURE_MARKER === marker, this.withBridge)
        this.file = args.find(p => p.endsWith('managed.json'))!
        assert.ok(this.file === join(overlay, 'managed.json'))
      }
      async request(method:string) {
        if (method === 'initialize') {
          const patch = await readFile(this.file, 'utf8')
          assert.ok(!patch.includes(marker))
          assert.deepEqual(JSON.parse(patch)[0].insert[0].config, {sessionId, readOnly:true})
          this.send({channel:'baton-supervisor-v1', sessionId, kind:'call', seq:1,
            callId:'before-ready', tool:'baton_status', args:{}}, (reply:{success:boolean}) => denials.push(!reply.success))
          if (this.withBridge) {
            this.send({channel:'baton-supervisor-v1', sessionId, kind:'ready'})
            throw Error(marker)
          }
          if (scenario === 'missing-ready') this.closed = Promise.resolve()
          else this.send({channel:'baton-supervisor-v1', sessionId, kind:'ready'})
          return {serverInfo:{name:'deepseek-harness-sdk-runtime'}}
        }
        if (method === 'session/resume') return {}
        if (method === 'session/working-directory/get') return {cwd:dir}
        if (method === 'session/query') return {kind:'command',execution:{result:{kind:'success'}}}
        if (method === 'session/prompt') { prompts.push(method); return {messageId:'fixture'} }
        if (method === 'session/wait') {
          this.packet({method:'session.event', params:{sessionId,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}})
          return {}
        }
        throw Error('unexpected fixture method')
      }
      async close(abort:boolean) {
        closes.push(abort)
        if (scenario === 'close-error') throw Error('无法回收本次 DSH 子进程树。')
      }
    }
    const ctx = {cwd:dir, sessionId, profile:{permissionMode:'read-only'}, signal:new AbortController().signal,
      prompt:'fixture', bind() {}, emit(e:{message:string}) {events.push(e.message)},
      managedBaton() {calls++; return {}}} as unknown as RunContext
    try {
      const result = adapter.run(ctx)
      if (scenario === 'fallback') assert.equal((await result).sessionId, sessionId)
      else await assert.rejects(result, scenario === 'missing-ready' ? /DSH 已退出/ : /无法回收本次 DSH 子进程树/)
      assert.deepEqual(patches, scenario === 'close-error' ? [true] : [true,false])
      assert.deepEqual(closes, [true,false])
      assert.equal(prompts.length, scenario === 'fallback' ? 1 : 0)
      assert.deepEqual(denials, patches.map(() => true))
      assert.equal(calls, 0)
      assert.equal(cleaned, 1)
      assert.equal(removed, 1)
      assert.ok(events.some(e => e.includes('无法清理临时桥接')))
      assert.ok(events.some(e => e.includes('无法清理临时主控工具')))
      assert.ok(events.every(e => !e.includes(marker) && !e.includes(dir)))
    } finally {
      // The injected remove failure leaves only the test-owned directory.
      if (overlay) await rm(overlay, {recursive:true, force:true, maxRetries:5})
    }
  }
})
