import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../../../src/core.ts'
import { git } from '../../../src/git.ts'
import { Registry } from '../../../src/registry.ts'
import { initializePublication } from '../../../src/repository-verification.ts'
import { interactions } from '../interaction.ts'
import { verifyPending } from '../../../desktop/intervention-main.mjs'
import { checkedCommand, viewCommand } from '../../../desktop/bridge.mjs'
import { createApprovalInboxView } from '../../../desktop/views/approval-inbox-view.js'
import { createTaskDetailDrawer, textValue } from '../../../desktop/views/task-detail-drawer.js'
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

test('permission-intent Q&A emits standard decisions, maps native labels, and prevents blind, custom or read-only grants',async()=>{
  const intent={kind:'approval',approve:'Allow for this session',reject:'Deny',always:'Always allow'}
  for (const variant of ['normal','always','missing','readonly','ambiguous','dismiss']) {
    const h=harness(variant==='readonly'?'read-only':'workspace-write')
    const q=h.ask([{id:'cua-app-access',question:'Control Fixture App?',detail:variant==='missing'?undefined:'Read and control its windows',
      options:[intent.approve,intent.reject,intent.always].map(label=>({label})),intent:variant==='ambiguous'?{...intent,reject:intent.approve}:intent}])
    assert.equal(h.events[0].type,'approval')
    await assert.rejects(h.controls.answer(q.requestId,'some custom text'))
    await assert.rejects(h.controls.answer(q.requestId,intent.approve))
    if (variant==='normal') {
      assert.deepEqual(q.options,['allowed-once','acceptForSession','rejected','cancelled'])
      assert.equal(q.rejectOption,'rejected')
      await h.controls.answer(q.requestId,'allowed-once',opts=>{if(opts) assert.equal(opts.requireWrite,true)})
      assert.deepEqual(h.replies[0].result,{answers:[{id:'cua-app-access',selected:[intent.approve]}]})
    } else if (variant==='always') {
      assert.deepEqual(q.options,['allowed-once','acceptForSession','rejected','cancelled'])
      await h.controls.answer(q.requestId,'acceptForSession',opts=>{if(opts) assert.equal(opts.requireWrite,true)})
      assert.deepEqual(h.replies[0].result,{answers:[{id:'cua-app-access',selected:[intent.always]}]})
    } else if (variant==='ambiguous' || variant==='dismiss') {
      if (variant==='ambiguous') {
        assert.deepEqual(q.options,['cancelled'])
        assert.equal(q.rejectOption,undefined)
        await assert.rejects(h.controls.answer(q.requestId,'rejected'))
      }
      await h.controls.answer(q.requestId,'cancelled')
      assert.deepEqual(h.replies[0].result,{cancelled:true})
    } else {
      assert.deepEqual(q.options,['rejected','cancelled'])
      assert.equal(q.rejectOption,'rejected')
      await assert.rejects(h.controls.answer(q.requestId,'allowed-once'))
      await assert.rejects(h.controls.answer(q.requestId,'acceptForSession'))
      await h.controls.answer(q.requestId,'rejected')
      assert.deepEqual(h.replies[0].result,{answers:[{id:'cua-app-access',selected:['Deny']}]})
    }
  }
})

test('Core blocks pending DSH grants after tightening and forwards native rejection and cancellation', {timeout: 30000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ao-dsh-approval-'))
  const root = join(directory, 'project')
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  await writeFile(join(root, 'README.md'), 'DSH approval fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])

  const replies: Packet[] = [], forwarded: string[] = []
  const registry = new Registry()
  const finished = Promise.withResolvers<void>()
  const reject = 'Keep application closed'
  registry.modules.set('dsh', {
    id: 'dsh', title: 'DSH approval fixture',
    probe: async () => ({available: true, capabilities: ['workspace-write']}),
    async run(ctx) {
      ctx.signal.addEventListener('abort', () => finished.resolve(), {once: true})
      const controls = interactions(ctx, packet => {
        replies.push(packet)
        if (replies.length === 2) finished.resolve()
      })
      ctx.bind({async answer(id, value, authorize) {
        forwarded.push(value)
        await controls.answer(id, value, authorize)
      }})
      for (const [id, approve, always] of [
        ['reject', 'Grant once', 'Remember grant'],
        ['cancel', 'decline', 'cancelled'],
      ]) {
        controls.ask({id, method: 'user-question/ask', params: {sessionId, requestId: id, questions: [{
          id, question: 'Open the fixture application?', detail: 'Control its windows',
          options: [approve, reject, always].map(label => ({label})),
          intent: {kind: 'approval', approve, reject, always},
        }]}})
      }
      await finished.promise
      return {text: 'Fixture finished'}
    },
  })
  const core = new Core(root, registry)
  t.after(async () => {
    const idle = new Promise<void>(resolve => { core.onIdleClose = resolve })
    await core.request('shutdown', {mode: 'stop'})
    await idle
    core.store.db.close()
    await rm(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
  })
  await core.request('policy.save', {manualAcceptance: true})
  await core.request('project.settings', {permissionMode: 'workspace-write'})
  const profile = await core.request('profile.save', {
    id: 'dsh-approval', name: 'DSH approval', adapter: 'dsh', permissionMode: 'workspace-write',
  })
  const task = await core.request('task.create', {
    title: 'DSH pending approval', prompt: 'Request permission', acceptance: 'Check native replies', profileId: profile.id,
  })
  await core.request('task.dispatch', {id: task.id})
  const deadline = Date.now() + 15000
  let run = core.store.runs(task.id)[0]
  while ((run?.pendingRequests.length ?? 0) < 2 && Date.now() < deadline) {
    if (run?.status === 'failed') throw Error(run.error)
    await delay(25)
    run = core.store.runs(task.id)[0]
  }
  assert.equal(run?.profile.permissionMode, 'workspace-write')
  assert.equal(run.pendingRequests.length, 2)
  const native = run.pendingRequests.find(request => request.nativeRequestId === 'reject')
  const cancellation = run.pendingRequests.find(request => request.nativeRequestId === 'cancel')
  assert.ok(native && cancellation)
  assert.deepEqual(native.options, ['allowed-once', 'acceptForSession', 'rejected', 'cancelled'])
  assert.equal(native.rejectOption, 'rejected')
  assert.deepEqual(cancellation.options, ['allowed-once', 'acceptForSession', 'rejected', 'cancelled'])
  assert.equal(cancellation.rejectOption, 'rejected')

  await core.request('project.settings', {permissionMode: 'read-only'})
  const answer = (requestId: string, value: string) => core.request('run.answer', {id: run.id, requestId, value})
  for (const value of ['accept', 'allowed-once', 'acceptForSession', 'Grant once', 'Remember grant', 'decline', 'unknown']) {
    await assert.rejects(answer(native.requestId, value), /当前有效权限为只读/)
  }
  for (const value of ['allowed-once', 'acceptForSession', 'decline']) {
    await assert.rejects(answer(cancellation.requestId, value), /当前有效权限为只读/)
  }
  assert.deepEqual(forwarded, [])
  assert.deepEqual(replies, [])
  assert.equal(core.store.runs(task.id)[0].pendingRequests.length, 2)

  assert.deepEqual(await answer(native.requestId, 'rejected'), {answered: true})
  assert.deepEqual(await answer(cancellation.requestId, 'cancelled'), {answered: true})
  assert.deepEqual(forwarded, ['rejected', 'cancelled'])
  assert.deepEqual(replies, [
    {id: 'reject', result: {answers: [{id: 'reject', selected: [reject]}]}},
    {id: 'cancel', result: {cancelled: true}},
  ])
})

// Minimal DOM harness to exercise real approval-inbox-view and task-detail-drawer button wiring.
function miniDoc() {
  class El {
    tagName: string; className = ''; id = ''; textContent = ''; value = ''; type = ''; name = ''
    checked = false; disabled = false; hidden = false; open = false; title = ''
    dataset: Record<string, string> = {}; style: Record<string, string> = {}
    attrs = new Map<string, string>()
    children: El[] = []; listeners = new Map<string, Array<(e?: unknown) => unknown>>(); parentNode: El | null = null
    ownerDocument: unknown
    constructor(tag: string, owner: unknown) { this.tagName = tag.toUpperCase(); this.ownerDocument = owner }
    get classList() {
      const self = this
      return {
        add: (...names: string[]) => { self.className = [...new Set([...self.className.split(/\s+/).filter(Boolean), ...names])].join(' ') },
        remove: (...names: string[]) => { self.className = self.className.split(/\s+/).filter(c => c && !names.includes(c)).join(' ') },
        toggle: (name: string, force?: boolean) => {
          const set = new Set(self.className.split(/\s+/).filter(Boolean))
          if (force === undefined ? !set.has(name) : force) set.add(name); else set.delete(name)
          self.className = [...set].join(' ')
        },
        contains: (name: string) => self.className.split(/\s+/).includes(name),
      }
    }
    get isConnected() { return true }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v))
      if (k === 'id') this.id = String(v)
    }
    getAttribute(k: string) { return this.attrs.get(k) ?? null }
    removeAttribute(k: string) { this.attrs.delete(k) }
    append(...nodes: Array<El | string>) {
      for (const n of nodes) {
        if (typeof n === 'string') { const t = new El('#text', this.ownerDocument); t.textContent = n; t.parentNode = this; this.children.push(t) }
        else { n.parentNode = this; this.children.push(n) }
      }
    }
    appendChild(n: El) { this.append(n); return n }
    replaceChildren(...nodes: Array<El | string>) { this.children = []; this.append(...nodes) }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this) }
    addEventListener(type: string, fn: (e?: unknown) => unknown) { const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr) }
    removeEventListener(type: string, fn: (e?: unknown) => unknown) { const arr = this.listeners.get(type) ?? []; this.listeners.set(type, arr.filter(x => x !== fn)) }
    click() { if (this.disabled) return; for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {}, preventDefault() {} }) }
    focus() { (this.ownerDocument as { activeElement: El | null }).activeElement = this }
    showModal() { this.open = true }
    close() { this.open = false; for (const fn of this.listeners.get('close') ?? []) fn() }
    contains(target: El): boolean {
      if (target === this) return true
      return this.children.some(c => c.contains(target))
    }
    querySelector(sel: string): El | null { return this.querySelectorAll(sel)[0] ?? null }
    querySelectorAll(sel: string): El[] {
      const out: El[] = []
      const walk = (node: El) => {
        for (const c of node.children) {
          if (sel === 'button' && c.tagName === 'BUTTON') out.push(c)
          else if (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) out.push(c)
          else if (sel.toUpperCase() === c.tagName) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    text(): string { return this.tagName === '#TEXT' ? this.textContent : this.textContent + this.children.map(c => c.text()).join('') }
  }
  const doc = {
    createElement: (tag: string) => new El(tag, doc),
    createElementNS: (_ns: string, tag: string) => new El(tag, doc),
    createTextNode: (text: string) => { const t = new El('#text', doc); t.textContent = text; return t },
    getElementById: () => null,
    activeElement: null as El | null,
  }
  return { doc, root: new El('div', doc) }
}

const flushUi = async () => { for (let i = 0; i < 8; i++) await delay(15) }

function desktopCalls(core:Core) {
  return {
    call: async (method:string, params:Record<string,unknown>) =>
      viewCommand(method,await core.request(method,checkedCommand(method,params))),
    onAction(method:string, params:Record<string,unknown>) {
      const payload = checkedCommand(method,params)
      if (method === 'run.answer') verifyPending(core.snapshot(),payload)
      return core.request(method,payload)
    },
  }
}

test('drawer redacts same-line credentials without consuming the next header', () => {
  for (const prefix of ['Set-Cookie:', 'Bearer', 'Basic']) {
    assert.equal(textValue(prefix+'\nHost: example.com'),prefix+'\nHost: example.com')
    assert.equal(textValue(prefix+'\tfixture'),prefix+'\t[已隐藏]')
  }
})

test('R3-P1-03: literal cancelled is a normal choice and missing final authorization blocks grants', async () => {
  for (const verify of [false,true]) {
    const h = harness()
    const first = h.ask([
      {id:'grant',question:'Allow?',detail:'Open app',options:[{label:'Yes'},{label:'No'}],
        intent:{kind:'approval',approve:'Yes',reject:'No'}},
      {id:'state',question:'Which state?',options:[{label:'cancelled'}]},
    ])
    await h.controls.answer(first.requestId,'allowed-once')
    const last = h.events.find(e=>e.type==='user_input')!.data!
    if (!verify) {
      await assert.rejects(h.controls.answer(last.requestId,'cancelled'),/无法复核/)
      assert.equal(h.replies.length,0)
      await h.controls.answer(last.requestId,'',undefined,true)
      assert.deepEqual(h.replies.map(r=>r.result),[{cancelled:true}])
    } else {
      let checks = 0
      await h.controls.answer(last.requestId,'cancelled',opts=>{ if(opts?.requireWrite) checks++ })
      assert.equal(checks,1)
      assert.deepEqual(h.replies.map(r=>r.result),[{answers:[
        {id:'grant',selected:['Yes']},{id:'state',selected:['cancelled']},
      ]}])
    }
  }
})

test('R3-P1-02: colliding DSH native labels map deterministically via inbox, drawer, verifyPending and Core in writable and read-only modes', {timeout: 30000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ao-dsh-r3p102-'))
  const root = join(directory, 'project')
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  await writeFile(join(root, 'README.md'), 'R3-P1-02 fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])

  const approve = 'decline'
  const reject = 'Keep application closed'
  const always = 'cancelled'
  const replies: Packet[] = []
  const finished = Promise.withResolvers<void>()
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh', title: 'DSH colliding label fixture',
    probe: async () => ({available: true, capabilities: ['workspace-write']}),
    async run(ctx) {
      ctx.signal.addEventListener('abort', () => finished.resolve(), {once: true})
      const controls = interactions(ctx, packet => {
        replies.push(packet)
        if (replies.length === 5) finished.resolve()
      })
      ctx.bind({ answer: controls.answer })
      for (const id of ['w-reject', 'w-allow', 'w-always', 'w-cancel', 'ro-reject']) {
        controls.ask({id, method: 'user-question/ask', params: {sessionId, requestId: id, questions: [{
          id, question: `Control colliding app (${id})?`, detail: 'Verify standard decision mapping',
          options: [
            {label: approve, description: 'Native approve'},
            {label: reject, description: 'Native reject'},
            {label: always, description: 'Native always'},
          ],
          intent: {kind: 'approval', approve, reject, always},
        }]}})
      }
      await finished.promise
      return {text: 'Done'}
    },
  })
  const core = new Core(root, registry)
  t.after(async () => {
    const idle = new Promise<void>(resolve => { core.onIdleClose = resolve })
    await core.request('shutdown', {mode: 'stop'})
    await idle
    core.store.db.close()
    await rm(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
  })
  await core.request('policy.save', {manualAcceptance: true})
  await core.request('project.settings', {permissionMode: 'workspace-write'})
  const profile = await core.request('profile.save', {
    id: 'dsh-r3-02', name: 'DSH R3-02', adapter: 'dsh', permissionMode: 'workspace-write',
  })
  const task = await core.request('task.create', {
    title: 'Colliding label task', prompt: 'Ask', acceptance: 'Standard mapping', profileId: profile.id,
  })
  await core.request('task.dispatch', {id: task.id})
  const deadline = Date.now() + 15000
  let run = core.store.runs(task.id)[0]
  while ((run?.pendingRequests.length ?? 0) < 5 && Date.now() < deadline) {
    await delay(25)
    run = core.store.runs(task.id)[0]
  }
  assert.equal(run.pendingRequests.length, 5)
  const reqOf = (nativeId: string) => run.pendingRequests.find(r => r.nativeRequestId === nativeId)!
  const snap = await core.request('snapshot', {})
  assert.throws(() => verifyPending(snap, {id: run.id, requestId: reqOf('w-reject').requestId, value: 'decline'}))
  verifyPending(snap, {id: run.id, requestId: reqOf('w-reject').requestId, value: 'rejected'})
  await assert.rejects(core.request('run.answer', {id: run.id, requestId: reqOf('w-reject').requestId, value: 'decline'}))

  // Exercise real task-detail-drawer clicking "拒绝" for w-reject in writable mode
  const drawerDom = miniDoc()
  const drawer = createTaskDetailDrawer({
    container: drawerDom.root,
    ...desktopCalls(core),
    onClose() {},
    statusMap: undefined,
  })
  await drawer.open(task.id)
  await flushUi()
  const rejectCard = drawerDom.root.querySelectorAll('.ao-flow-request').find(c => c.text().includes('w-reject'))
  assert.ok(rejectCard)
  const checkPreview = (text:string) => {
    assert.match(text,/Verify standard decision mapping/)
    assert.match(text,/allowed-once → decline · Native approve/)
    assert.match(text,/rejected → Keep application closed · Native reject/)
    assert.match(text,/acceptForSession → cancelled · Native always/)
  }
  checkPreview(rejectCard.text())
  const rejectBtn = rejectCard.querySelectorAll('button').find(b => b.text().trim() === '拒绝')
  assert.ok(rejectBtn && !rejectBtn.disabled)
  rejectBtn.click()
  await flushUi()

  // Exercise real approval-inbox-view clicking "允许一次", "本会话允许", and "取消" (with confirm bar)
  const inboxDom = miniDoc()
  const inbox = createApprovalInboxView({
    container: inboxDom.root,
    ...desktopCalls(core),
  })
  const clickInboxDecision = async (nativeId: string, label: string, expectedDisabled: string[] = []) => {
    await inbox.refresh()
    await flushUi()
    const rowBtn = inboxDom.root.querySelectorAll('button').find(b => b.text().includes(nativeId))
    assert.ok(rowBtn, `Expected inbox row button for ${nativeId}`)
    rowBtn.click()
    await flushUi()
    checkPreview(inboxDom.root.text())
    for (const disabledLabel of expectedDisabled) {
      const btn = inboxDom.root.querySelectorAll('button').find(b => b.text().trim() === disabledLabel)
      assert.ok(btn && btn.disabled, `Expected ${disabledLabel} to be disabled for ${nativeId}`)
    }
    const actionBtn = inboxDom.root.querySelectorAll('button').find(b => b.text().trim() === label)
    assert.ok(actionBtn && !actionBtn.disabled, `Expected enabled ${label} button for ${nativeId}`)
    actionBtn.click()
    await flushUi()
    const confirmBtn = inboxDom.root.querySelectorAll('button').find(b => b.text().trim() === `确认${label}`)
    assert.ok(confirmBtn && !confirmBtn.disabled, `Expected confirm button 确认${label} for ${nativeId}`)
    confirmBtn.click()
    await flushUi()
  }
  await clickInboxDecision('w-allow', '允许一次')
  await clickInboxDecision('w-always', '本会话允许')
  await clickInboxDecision('w-cancel', '取消')

  // Tighten to read-only: verify allow buttons are disabled in inbox & blocked by Core, while reject still sends native reject
  await core.request('project.settings', {permissionMode: 'read-only'})
  const roSnap = await core.request('snapshot', {})
  for (const bad of ['allowed-once', 'acceptForSession', 'decline']) {
    assert.throws(() => verifyPending(roSnap, {id: run.id, requestId: reqOf('ro-reject').requestId, value: bad}))
    await assert.rejects(core.request('run.answer', {id: run.id, requestId: reqOf('ro-reject').requestId, value: bad}), /只读/)
  }
  await clickInboxDecision('ro-reject', '拒绝', ['允许一次', '本会话允许'])

  drawer.destroy()
  inbox.destroy()

  const replyMap = new Map(replies.map(p => [String(p.id), p.result]))
  assert.deepEqual(replyMap.get('w-reject'), {answers: [{id: 'w-reject', selected: [reject]}]})
  assert.deepEqual(replyMap.get('w-allow'), {answers: [{id: 'w-allow', selected: [approve]}]})
  assert.deepEqual(replyMap.get('w-always'), {answers: [{id: 'w-always', selected: [always]}]})
  assert.deepEqual(replyMap.get('w-cancel'), {cancelled: true})
  assert.deepEqual(replyMap.get('ro-reject'), {answers: [{id: 'ro-reject', selected: [reject]}]})
})

test('R3-P1-03: multi-question DSH batches recheck staged grants on tightening and stay cancellable', {timeout: 30000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ao-dsh-r3p103-'))
  const root = join(directory, 'project')
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  await writeFile(join(root, 'README.md'), 'R3-P1-03 fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'baseline'])

  const replies: Packet[] = []
  const finished = Promise.withResolvers<void>()
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh', title: 'DSH multi-question fixture',
    probe: async () => ({available: true, capabilities: ['workspace-write']}),
    async run(ctx) {
      ctx.signal.addEventListener('abort', () => finished.resolve(), {once: true})
      const controls = interactions(ctx, packet => {
        replies.push(packet)
        if (replies.length === 4) finished.resolve()
      })
      ctx.bind({ answer: controls.answer })
      // Scenario A: Q1 approval + Q2 approval
      controls.ask({id: 'batch-a', method: 'user-question/ask', params: {sessionId, requestId: 'batch-a', questions: [
        {id: 'a1', question: 'Allow step A1?', detail: 'Step A1 detail',
          options: [{label: 'accept'}, {label: 'decline'}],
          intent: {kind: 'approval', approve: 'accept', reject: 'decline'}},
        {id: 'a2', question: 'Allow step A2?', detail: 'Step A2 detail',
          options: [{label: 'accept'}, {label: 'decline'}],
          intent: {kind: 'approval', approve: 'accept', reject: 'decline'}},
      ]}})
      // Scenario B: Q1 approval (with custom native label) + Q2 user_input
      for (const key of ['b','d']) controls.ask({id: 'batch-'+key, method: 'user-question/ask', params: {sessionId, requestId: 'batch-'+key, questions: [
        {id: key+'1', question: 'Allow step '+key+'1?', detail: 'Step detail',
          options: [{label: 'Grant once'}, {label: 'Keep closed'}],
          intent: {kind: 'approval', approve: 'Grant once', reject: 'Keep closed'}},
        {id: key+'2', question: 'Explain step '+key+'2', options:[{label:'continue'},{label:'later'}]},
      ]}})
      // Scenario C: Q1 rejected approval (no staged grant) + Q2 user_input
      controls.ask({id: 'batch-c', method: 'user-question/ask', params: {sessionId, requestId: 'batch-c', questions: [
        {id: 'c1', question: 'Allow step C1?', detail: 'Step C1 detail',
          options: [{label: 'Grant once'}, {label: 'Keep closed'}],
          intent: {kind: 'approval', approve: 'Grant once', reject: 'Keep closed'}},
        {id: 'c2', question: 'Reason for C2', detail: 'Notes for C2'},
      ]}})
      await finished.promise
      return {text: 'Done'}
    },
  })
  const core = new Core(root, registry)
  t.after(async () => {
    const idle = new Promise<void>(resolve => { core.onIdleClose = resolve })
    await core.request('shutdown', {mode: 'stop'})
    await idle
    core.store.db.close()
    await rm(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
  })
  await core.request('policy.save', {manualAcceptance: true})
  await core.request('project.settings', {permissionMode: 'workspace-write'})
  const profile = await core.request('profile.save', {
    id: 'dsh-r3-03', name: 'DSH R3-03', adapter: 'dsh', permissionMode: 'workspace-write',
  })
  const task = await core.request('task.create', {
    title: 'Multi-question batch task', prompt: 'Ask', acceptance: 'Recheck staged grants', profileId: profile.id,
  })
  await core.request('task.dispatch', {id: task.id})
  const deadline = Date.now() + 15000
  const waitPending = async (predicate: (reqs: any[]) => boolean) => {
    while (Date.now() < deadline) {
      const reqs = core.store.runs(task.id)[0]?.pendingRequests ?? []
      if (predicate(reqs)) return reqs
      await delay(25)
    }
    throw new Error('Timed out waiting for expected pending requests')
  }
  const runId = core.store.runs(task.id)[0].id
  let reqs = await waitPending(list => list.length === 4)
  const findQ = (list: any[], qid: string) => list.find(r => r.questionId === qid)!

  // Answer Q1 of A (allow), Q1 of B (allow), Q1 of C (reject) while writable
  assert.deepEqual(await core.request('run.answer', {id: runId, requestId: findQ(reqs, 'a1').requestId, value: 'allowed-once'}), {answered: true})
  assert.deepEqual(await core.request('run.answer', {id: runId, requestId: findQ(reqs, 'b1').requestId, value: 'allowed-once'}), {answered: true})
  await core.request('run.answer', {id: runId, requestId: findQ(reqs, 'd1').requestId, value: 'allowed-once'})
  assert.deepEqual(await core.request('run.answer', {id: runId, requestId: findQ(reqs, 'c1').requestId, value: 'rejected'}), {answered: true})
  assert.equal(replies.length, 0)

  reqs = await waitPending(list => list.some(r => r.questionId === 'a2') && list.some(r => r.questionId === 'b2') && list.some(r => r.questionId === 'c2'))
  assert.equal(findQ(reqs, 'a2').hasStagedApproval, true)
  assert.equal(findQ(reqs, 'b2').hasStagedApproval, true)
  assert.equal(findQ(reqs, 'c2').hasStagedApproval, undefined)

  // Tighten project to read-only before answering Q2s
  await core.request('project.settings', {permissionMode: 'read-only'})

  // Scenario A: Q2 reject MUST be blocked because Q1 staged an approval; native reply count stays 0
  await assert.rejects(
    core.request('run.answer', {id: runId, requestId: findQ(reqs, 'a2').requestId, value: 'rejected'}),
    /只读.*暂存/,
  )
  assert.equal(replies.length, 0)
  // Scenario B: Q2 user_input submit MUST be blocked because Q1 staged an approval; native reply count stays 0
  await assert.rejects(
    core.request('run.answer', {id: runId, requestId: findQ(reqs, 'b2').requestId, value: 'continue'}),
    /只读.*暂存/,
  )
  assert.equal(replies.length, 0)

  // Scenario A & B: cancelling safely resolves with { cancelled: true } and zero leaked grants
  assert.deepEqual(await core.request('run.answer', {id: runId, requestId: findQ(reqs, 'a2').requestId, value: 'cancelled'}), {answered: true})
  const {call,onAction} = desktopCalls(core)
  const click = async (root:any,label:string) => {
    const btn = root.querySelectorAll('button').find((b:any)=>b.text().trim()===label)
    assert.ok(btn && !btn.disabled,label+' missing in '+root.text())
    btn.click()
    await flushUi()
  }
  const drawerDom = miniDoc()
  const drawer = createTaskDetailDrawer({container:drawerDom.root,call,onAction,onClose(){}})
  await drawer.open(task.id)
  await flushUi()
  const card = drawerDom.root.querySelectorAll('.ao-flow-request').find(c=>c.text().includes('Explain step b2'))
  assert.ok(card)
  await click(card,'取消整批提问')
  drawer.destroy()
  assert.deepEqual(replies.map(p=>p.result),[{cancelled:true},{cancelled:true}])
  const inboxDom = miniDoc()
  const inbox = createApprovalInboxView({container:inboxDom.root,call,onAction})
  await inbox.refresh()
  await flushUi()
  const row = inboxDom.root.querySelectorAll('button').find(b=>b.text().includes('Explain step d2'))
  assert.ok(row)
  row.click()
  await flushUi()
  await click(inboxDom.root,'取消整批提问')
  await click(inboxDom.root,'确认取消整批提问')
  assert.equal(replies.length,3,inboxDom.root.text())
  inbox.destroy()
  assert.deepEqual(replies.map(p=>p.result),Array(3).fill({cancelled:true}))
  // Scenario C: no staged grant, so completing user_input after tightening still works normally
  assert.deepEqual(await core.request('run.answer', {id: runId, requestId: findQ(reqs, 'c2').requestId, value: 'declined safely'}), {answered: true})

  assert.equal(core.store.runs(task.id)[0].pendingRequests.length, 0)
  const replyMap = new Map(replies.map(p => [String(p.id), p.result]))
  assert.deepEqual(replyMap.get('batch-a'), {cancelled: true})
  assert.deepEqual(replyMap.get('batch-b'), {cancelled: true})
  assert.deepEqual(replyMap.get('batch-d'), {cancelled: true})
  assert.deepEqual(replyMap.get('batch-c'), {answers: [
    {id: 'c1', selected: ['Keep closed']},
    {id: 'c2', selected: [], custom: 'declined safely'},
  ]})
})
