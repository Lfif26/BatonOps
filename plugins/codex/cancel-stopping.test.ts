import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runNative } from './adapter.ts'
import { confirmStop, connect, drainPosixGroup } from './process.ts'

const fixture = String.raw`
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const mode = process.argv[2]
setTimeout(() => process.exit(), 12000)
if (mode === 'sleep') {
  fs.writeFileSync('writer', String(process.pid))
  setInterval(() => fs.appendFileSync('sentinel', 'x'), 25)
} else if (mode === 'tool') {
  fs.writeFileSync('tool', String(process.pid))
  spawn(process.execPath, [__filename,'sleep'], { stdio:'inherit' })
} else {
  fs.writeFileSync('root', String(process.pid))
  require('node:readline').createInterface({input: process.stdin}).on('line', line => {
    const {id,method} = JSON.parse(line)
    if (method === 'turn/start') spawn(process.execPath, [__filename,'tool'], {
      detached:process.platform === 'win32' || mode === 'escape', windowsHide:true,
      stdio:mode === 'escape' ? 'ignore' : ['ignore','inherit','ignore']
    })
    if (method === 'turn/start' && mode === 'blocked') process.stdin.pause()
    if (method === 'turn/interrupt') {
      fs.writeFileSync('interrupt','yes')
      if (mode === 'early') {
        console.log(JSON.stringify({id,result:{}}))
        setTimeout(() => process.exit(), 300)
      }
      return
    }
    if (id) console.log(JSON.stringify({id,result:{thread:{id:process.cwd()},turn:{id:'sleep'}}}))
  })
}
`

function alive(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (error: any) { if (error.code === 'ESRCH') return false; throw error }
}

const modes = process.platform === 'win32' ? ['early','ignored','blocked','lost'] : ['early','ignored','escape']
for (const mode of modes) test('sleep → cancel → stopping: interrupt ' + mode, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'ao-stop-'))
  const file = join(cwd,'server.cjs')
  await writeFile(file, fixture)
  const sibling = spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore',windowsHide:true})
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    sibling.kill()
    await rm(cwd,{recursive:true,force:true,maxRetries:5})
  })
  const read = (name: string) => readFile(join(cwd,name),'utf8')
  async function untilWritten(name: string) {
    for (let i = 0; i < 400; i++) {
      const value = await read(name).catch(() => '')
      if (value) return value
      await delay(25)
    }
    throw Error('Missing ' + name)
  }
  const profile = {id:'test',name:'test',adapter:'codex',bin:process.execPath,isolatedEnvironment:true}
  let finished = false
  if (mode === 'blocked' || mode === 'lost' || mode === 'escape') {
    const rpc = await connect(profile,cwd,()=>{},[file,mode])
    const messages: string[] = []
    const stop = () => rpc.close(message => messages.push(message)).then(() => { finished = true })
    t.after(() => { void stop() })
    await rpc.initialize()
    await rpc.request('turn/start',{})
    await untilWritten('sentinel')
    if (mode === 'blocked') {
      assert.equal(rpc.write({method:'padding',params:{data:'x'.repeat(8*1024*1024)}}),false)
    }
    let replied = false
    void rpc.request('turn/interrupt',{}).then(()=>{ replied = true },()=>{})
    const before = await read('sentinel')
    await delay(250)
    assert.ok((await read('sentinel')).length > before.length)
    assert.equal(replied,false)
    if (mode === 'blocked') await assert.rejects(read('interrupt'),{code:'ENOENT'})
    else await untilWritten('interrupt')
    if (mode === 'lost') {
      // Kill only our private observer. KILL_ON_JOB_CLOSE is not a drain receipt.
      process.kill(rpc.pid!, 'SIGKILL')
      await assert.rejects(rpc.ended)
    }
    const stopping = stop()
    if (mode === 'blocked') {
      await Promise.race([stopping,delay(5000,null,{ref:false})])
      assert.ok(finished,'stdin backpressure prevented job termination')
      assert.deepEqual(messages,[])
    } else {
      await delay(4300)
      assert.match(messages.join(' '), /stopping.*未确认.*保留工作树.*核实/)
      assert.equal(finished,false)
      if (mode === 'escape') {
        // setsid + closed stdio defeats a group-only check without a cgroup.
        assert.match(messages.join(' '),/POSIX/)
        assert.equal(alive(Number(await read('root'))),false)
        assert.ok(alive(Number(await read('writer'))))
        assert.ok(alive(sibling.pid!))
        return
      }
    }
  } else {
    const result = runNative({cwd, signal:controller.signal, prompt:'sleep', emit() {}, bind() {}, profile},
      undefined,[file,mode]).catch(error => error).finally(() => { finished = true })
    await Promise.race([untilWritten('sentinel'),result.then(error => { throw error })])
    controller.abort()
    await untilWritten('interrupt')
    const before = await read('sentinel')
    await delay(100)
    assert.ok((await read('sentinel')).length > before.length)
    assert.equal(finished,false)
    const orphaned = mode === 'early' && process.platform !== 'win32'
    if (orphaned) {
      // Without a live leader the adapter must wait for the orphaned fixture's own timeout.
      await delay(4500)
      assert.equal(finished,false)
      assert.ok(alive(Number(await read('writer'))))
    }
    const outcome = await Promise.race([result,delay(orphaned ? 10000 : 5000,null,{ref:false})])
    assert.ok(outcome,'still stopping after fixture deadline')
    assert.equal(outcome.code,'CANCELLED')
  }
  for (const name of ['root','tool','writer']) assert.equal(alive(Number(await read(name))),false,name)
  const stopped = await read('sentinel')
  await delay(200)
  assert.equal(await read('sentinel'),stopped)
  assert.ok(alive(sibling.pid!))
  assert.equal(finished,mode !== 'lost')
})

test('POSIX historical ownership cannot authorize SIGKILL after PGID reuse', async () => {
  for (const scenario of ['reused','lost during grace','exited','signalled','owned']) {
    const child = { exitCode: null as number | null, signalCode: null as NodeJS.Signals | null }
    const calls: string[] = []
    const signals: unknown[][] = []
    const messages: string[] = []
    let absent = false, released = false
    const io = {
      async observe() {
        if (!calls.length) { calls.push('interrupt'); return true }
        if (calls.length === 1) { calls.push('close'); return scenario !== 'reused' }
        calls.push('before signal')
        if (scenario === 'exited') child.exitCode = 0
        if (scenario === 'signalled') child.signalCode = 'SIGTERM'
        // Even an apparently matching new leader cannot restore lost ownership.
        return scenario !== 'lost during grace'
      },
      gone: () => absent,
      kill(pid: number, signal?: string | number) {
        signals.push([pid,signal])
        absent = true
        return true
      }
    }
    const observed = await io.observe()
    const drain = drainPosixGroup(1234,new Set(),observed,child,() => calls.push('EOF'),io)
    const stopping = confirmStop(drain.then(() => {}), message => messages.push(message), 200)
      .then(() => { released = true })
    await delay(260)
    try {
      assert.deepEqual(calls,['interrupt','close','EOF','before signal'])
      if (scenario === 'owned') {
        assert.deepEqual(signals,[[-1234,'SIGKILL']])
        assert.equal(released,true)
      } else {
        assert.deepEqual(signals,[],scenario)
        assert.equal(released,false,scenario)
        assert.match(messages.join(' '),/stopping.*未确认.*保留工作树.*核实/)
      }
    } finally { absent = true }
    await stopping
  }
})

test('unconfirmed stop reports a safe next step and retains the run until evidence arrives', async () => {
  let drained!: () => void
  const evidence = new Promise<void>(resolve => { drained = resolve })
  const messages: string[] = []
  let released = false
  const stopping = confirmStop(evidence, message => messages.push(message), 30)
    .then(() => { released = true })
  await delay(80)
  assert.match(messages[0], /stopping.*未确认.*保留工作树.*核实/)
  assert.equal(released, false)
  drained()
  await stopping
  assert.equal(released, true)
})
