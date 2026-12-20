import assert from 'node:assert/strict'
import {execFile, spawn} from 'node:child_process'
import {existsSync, realpathSync} from 'node:fs'
import {mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {promisify} from 'node:util'
import {call, projectRoot} from '../src/transport.mjs'
import {planWorktreeCleanup} from '../src/worktree-cleanup.ts'
import {readWorktreeInventory} from '../src/worktree-inventory.ts'

const exec = promisify(execFile)
const programs = Object.fromEntries(['core.ts', 'registry.ts', 'server.ts']
  .map(name => [name, new URL('../src/' + name, import.meta.url).href]))
const timeout = 15_000
const fileBytes = async file => (await stat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return {size: 0}
})).size

function neutralEnv(home) {
  // Only enough environment to launch local tools; never inherit provider tokens, AO
  // credentials, Git config injections, NODE_OPTIONS or a production project selector.
  const allow = /^(systemroot|windir|systemdrive|path|pathext|comspec|lang|lc_all)$/i
  return {...Object.fromEntries(Object.entries(process.env).filter(([key]) => allow.test(key))),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    TEMP: home, TMP: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: path.join(home, 'fixture-global.gitconfig')}
}

async function until(probe, label, ms = timeout) {
  const end = performance.now() + ms
  do {
    const value = await probe()
    if (value) return value
    await delay(20)
  } while (performance.now() < end)
  throw Error('Timed out waiting for ' + label)
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw error
  }
}

function ownProcess(file, args, options) {
  const child = spawn(file, args, {...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
  let output = '', error
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', data => { output = (output + data).slice(-5000) })
  const exited = new Promise(resolve => {
    child.once('error', failure => { error = failure; resolve() })
    child.once('close', (code, signal) => resolve({code, signal}))
  })
  let outcome
  void exited.then(value => { outcome = value ?? {error} })
  return {child, exited, status: () => outcome, output: () => output}
}

async function waitExit(process, ms = 5000) {
  let timer
  try {
    return await Promise.race([process.exited, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Fixture subprocess did not finish: ' + process.output())), ms)
    })])
  } finally { clearTimeout(timer) }
}

function client(root, name) {
  return {name, call: (method, params = {}, ms = timeout) => call(root, method, params, ms)}
}

async function measured(samples, lane, method, params, validate, ms = 2500) {
  const start = performance.now()
  let value, failure
  try { value = await lane.call(method, params, ms) } catch (error) { failure = error }
  const receivedAtMs = Date.now()
  const record = {client: lane.name, method, ms: performance.now() - start, receivedAtMs}
  if (failure) {
    record.timeout = failure.code === 'AO_TIMEOUT'
    record.error = failure.message
  } else {
    validate?.(value)
    const serialize = performance.now()
    record.bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
    record.clientReserializeMs = performance.now() - serialize
  }
  samples.push(record)
  return value
}

function rollup(rows) {
  const sorted = rows.map(row => row.ms).sort((a, b) => a - b)
  const quantile = p => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null
  return {n: rows.length, p50: quantile(.5), p95: quantile(.95), max: sorted.at(-1) ?? null,
    timeout: rows.filter(row => row.timeout).length, error: rows.filter(row => row.error).length}
}

function byMethod(records) {
  return Object.fromEntries([...new Set(records.map(row => row.method))]
    .map(method => [method, rollup(records.filter(row => row.method === method))]))
}


// Serialized into the private child and never imported by the real product.
async function fixtureServer(cfg, {Core, Registry, appendFileSync, writeFileSync, assert}) {
  process.argv = [process.execPath, 'fixture-server', cfg.root]
  const telemetryEvents = 400
  const adapter = {
    id: 'fixture', title: 'Local deterministic fixture',
    probe: async () => ({available: true, capabilities: []}),
    run: async ctx => {
      assert.ok(ctx.cwd.toLowerCase().startsWith(cfg.root.toLowerCase() + cfg.sep))
      if (ctx.profile.role?.id === 'review') return {text:'synthetic quality adapter: no remote model'}
      const name = ctx.prompt.match(/B8FIX:([a-z-]+):/)?.[1]
      assert.ok(name)
      appendFileSync(cfg.ledger, JSON.stringify({name, kind: 'start'}) + '\n')
      if (name === 'publish-delivery' || name === 'freeze-delivery') {
        const lane = name.split('-')[0]
        const file = (lane === 'publish' ? 'delivery' : lane) + '-slow.txt'
        writeFileSync(ctx.cwd + cfg.sep + file, 'B8_HOLD:' + lane + '\n')
        return {text:'prepared isolated Git delivery'}
      }
      if (name.endsWith('-sentinel')) return {text: 'sentinel ran after the slot was freed'}
      const ready = Promise.withResolvers()
      function burst() {
        for (let i = 0; i < telemetryEvents; i++) {
          ctx.emit({type:'activity', message:'synthetic progress '+(i%5), data:{phase:'working'}})
        }
      }
      ctx.bind({
        answer: async (id, value) => {
          assert.match(id, /^fixture-approval(?:-[1-3])?$/)
          assert.equal(value, 'accepted')
          appendFileSync(cfg.ledger, JSON.stringify({name, kind:'answer', id, value}) + '\n')
        },
        send: async action => {
          if (action === 'burst') {
            ctx.emit({type:'session', message:'fixture-session', sessionId:'fixture-' + name})
            burst()
            ctx.emit({type:'activity', message:'native-anchor', data:{phase:'working', nativeTurnId:'turn-'+name}})
          } else if (action === 'finish') ready.resolve()
          else throw Error('Unexpected fixture action')
        }
      })
      ctx.signal.addEventListener('abort', () => ready.reject(ctx.signal.reason), {once:true})
      if (ctx.signal.aborted) ready.reject(ctx.signal.reason)
      if (name.endsWith('-approval')) {
        const requests=name.startsWith('normal-')?['fixture-approval']:
          ['fixture-approval','fixture-approval-1','fixture-approval-2','fixture-approval-3']
        for (const requestId of requests) ctx.emit({type:'approval', message:'synthetic approval', data:{requestId}})
      }
      await ready.promise
      return {text: 'finished '+name+' '.repeat(4096), sessionId:'fixture-' + name}
    }
  }
  Object.assign(Registry.prototype, {
    has: id => id === 'fixture',
    defaults: () => ({fixture:true}),
    profileFields: () => ({}),
    load: async id => { assert.equal(id, 'fixture'); return adapter },
    list: () => [{id:'fixture', title:adapter.title, available:true, enabled:true, capabilities:[]}],
    refresh: async () => [{id:'fixture', title:adapter.title, available:true, enabled:true, capabilities:[]}]
  })
  const original = Core.prototype.request
  let bypassed
  Core.prototype.request = async function(method, params, context) {
    assert.equal(this.store.root.toLowerCase(), cfg.root.toLowerCase())
    if (method === 'b8.telemetry.counterfactual') {
      this.flushTelemetry()
      this.store.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
      if (params.raw) {
        assert.ok(!bypassed)
        // Counterfactual: bypass the coalescer only, retain actual Core input/bookkeeping
        // and the same native Store.event persistence. Not historical B0 production.
        bypassed = this.telemetry.push
        this.telemetry.push = event => this.store.event(event.type, event.message ?? '', event.taskId, event.runId, event.data)
      } else if (bypassed) {
        this.telemetry.push = bypassed
        bypassed = undefined
      }
      return {sentPerBurst:telemetryEvents}
    }
    try { return await original.call(this, method, params, context) }
    catch (error) { console.error(method, error.stack); throw error }
  }
  writeFileSync(cfg.guard, String(process.pid), {flag:'wx'})
  await import(cfg.server)
}

function filterFixture(fs, args) {
  const [area, duration, direction] = args
  const input = fs.readFileSync(0)
  // The required smudge half is a no-op, including during Git apply --index.
  if (direction === 'smudge') return void process.stdout.write(input)
  const kind = /^B8_HOLD:(publish|freeze)\r?\n$/.exec(input.toString('utf8'))?.[1]
  const prefix = area + '/' + kind
  if (!kind || !fs.existsSync(prefix + '.armed')) return void process.stdout.write(input)
  const startedAtMs = Date.now()
  try { fs.writeFileSync(prefix + '.in', JSON.stringify({startedAtMs,pid:process.pid}), {flag:'wx'}) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    // Only the first actual clean invocation blocks; subsequent revalidation
    // receives all the exact same bytes.
    return void process.stdout.write(input)
  }
  const timer = setInterval(() => {
    const forced = fs.existsSync(prefix + '.stop')
    if (!forced && Date.now() - startedAtMs < Number(duration)) return
    clearInterval(timer)
    fs.writeFileSync(prefix + '.out', JSON.stringify({releasedAtMs:Date.now(), forced}), {flag:'wx'})
    process.stdout.write(input)
  }, 10)
}

function externalWriter(dbPath, mark, finish, {DatabaseSync, writeFileSync}) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE')
  writeFileSync(mark, JSON.stringify({acquiredAtMs:Date.now(), pid:process.pid}), {flag:'wx'})
  setTimeout(() => {
    db.exec('ROLLBACK')
    writeFileSync(finish, JSON.stringify({releasedAtMs:Date.now()}), {flag:'wx'})
    db.close()
  }, 750)
}

async function repo(root, env) {
  await exec(process.execPath, ['--disable-warning=ExperimentalWarning',
    fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'project-init', '--project', root],
  {cwd:path.dirname(root), env, encoding:'utf8', timeout, windowsHide:true})
  async function git(...args) {
    return (await exec('git', ['--no-optional-locks', ...args], {cwd:root, env,
      encoding:'utf8', timeout, windowsHide:true})).stdout.trim()
  }
  await git('config', 'user.name', 'AO B8 Fixture')
  await git('config', 'user.email', 'b8-fixture@example.invalid')
  await git('config', 'core.hooksPath', path.join(env.HOME, 'disabled-hooks'))
  await writeFile(path.join(root, 'base.txt'), 'isolated fixture\n')
  await git('add','--','base.txt')
  await git('commit','-qm','fixture baseline')
  assert.equal(realpathSync.native(root), realpathSync.native(await git('rev-parse', '--show-toplevel')))
  assert.equal(await git('remote'), '')
  assert.equal(projectRoot(root), realpathSync.native(root))
  return git
}

async function setup(root, area, durationMs, env) {
  const git = await repo(root,env)
  await writeFile(path.join(root,'.gitattributes'),'*-slow.txt filter=b8\n')
  await git('add','--','.gitattributes')
  await git('commit','-qm','fixture filter attributes')
  const marker = file => path.join(area,file)
  const cfg = {root, durationMs, ledger:marker('calls'), guard:marker('pid'),
    server:programs['server.ts'], sep:path.sep}
  const runner = marker('server.mjs'), filter = marker('filter.cjs')
  await writeFile(filter, '(' + filterFixture.toString() + ')(require("node:fs"), process.argv.slice(2))\n', {flag:'wx'})
  const quote = value => "'" + String(value).replaceAll('\\','/').replaceAll("'", "'\\''") + "'"
  await git('config','filter.b8.clean',[process.execPath,filter,area,durationMs].map(quote).join(' '))
  await git('config','filter.b8.smudge',[process.execPath,filter,area,durationMs,'smudge'].map(quote).join(' '))
  await git('config','filter.b8.required','true')
  await writeFile(runner, [
    'import assert from "node:assert/strict"',
    'import {appendFileSync,writeFileSync} from "node:fs"',
    'import {Core} from '+JSON.stringify(programs['core.ts']),
    'import {Registry} from '+JSON.stringify(programs['registry.ts']),
    'await ('+fixtureServer.toString()+')('+JSON.stringify(cfg)+',{Core, Registry, appendFileSync, writeFileSync, assert});'
  ].join('\n'), {flag:'wx'})
  return {cfg, runner, git, marker}
}

async function loadCalls(cfg) {
  return (await readFile(cfg.ledger,'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })).split('\n').filter(Boolean).map(JSON.parse)
}

async function task(lane, name, profileId) {
  return lane.call('task.create', {
    title:name, prompt:'B8FIX:'+name+': isolated no-model fixture ' + 'synthetic input '.repeat(350),
    acceptance:'Keep B8 state consistent', profileId
  })
}

async function startTask(lane, item, profileId) {
  await lane.call('task.dispatch', {id:item.id, profileId})
}
async function detail(lane, item) {return lane.call('task.details', {id:item.id})}
async function currentRun(lane, item, status) {
  return until(async () => {
    const s = await lane.call('snapshot.summary')
    return s.runs.find(run => run.taskId === item.id && run.status === status)
  }, 'task '+item.id+' run '+status)
}

async function controlPair(lanes, cfg, block) {
  const [left, right] = lanes
  const tag = block?.kind ?? 'normal'
  const profileId = 'b8-control'
  const approved = await task(left, tag+'-approval', profileId)
  await startTask(left, approved)
  const run = await currentRun(left, approved, 'waiting_user')
  assert.ok((await left.call('snapshot.summary')).pendingRequests.some(item =>
    item.runId === run.id && item.requestId === 'fixture-approval'))
  const queued = await task(left, tag+'-cancelled', profileId)
  await startTask(left, queued)
  const previous = await detail(left, queued)
  assert.equal(previous.status,'queued')
  const queuedLater=[]
  if (block) for (const suffix of ['a','b','c']) {
    const item=await task(left,tag+'-cancelled-'+suffix,profileId)
    await startTask(left,item)
    const before=await detail(left,item)
    assert.equal(before.status,'queued')
    queuedLater.push(before)
  }
  assert.ok(!(await loadCalls(cfg)).some(row => row.name.startsWith(tag+'-cancelled')))
  const cursors = await Promise.all(lanes.map(lane => lane.call('snapshot.summary').then(view => view.cursor)))
  const samples = []
  const phases = {}
  let before = null, after = null, frozen = null
  let freeze, settled = false, freezeStarted = 0, freezeElapsedMs = null
  try {
    if (block) {
      await writeFile(block.armed,'1',{flag:'wx'})
      freezeStarted = performance.now()
      freeze = left.call(block.method, block.params, cfg.durationMs + 90_000)
      void freeze.then(() => {settled=true}, () => {settled=true})
      before = await until(async () => {
        if (settled) { await freeze; throw Error(block.method+' finished before filter entry') }
        return readJson(block.enter)
      }, 'real Git clean filter via '+block.method, 60_000)
      assert.equal(existsSync(block.leave), false)
    }
    const a = (async () => {
      await measured(samples,left,'run.answer',{id:run.id,requestId:'fixture-approval',value:'accepted'},
        value => assert.equal(value.answered,true))
      for (let n=0;n<3;n++) {
        await measured(samples,left,'ping',{},value => assert.equal(value.root,cfg.root))
        await measured(samples,left,'snapshot.summary',{},value => assert.ok(
          value.tasks.some(t => t.id === approved.id) && value.cursor.epoch === cursors[0].epoch))
        await measured(samples,left,'snapshot.delta',{cursor:cursors[0]},value => {
          assert.equal(value.mode,'delta')
          assert.ok(value.newEvents.some(ev => ev.type==='user.answered' && ev.runId===run.id))
        })
      }
    })()
    const b = (async () => {
      await measured(samples,right,'task.cancel',{id:queued.id,expectedRevision:previous.revision,expectedRunId:null},
        value => assert.equal(value.status,'cancelled'))
      for (let n=0;n<3;n++) {
        await measured(samples,right,'ping',{},value => assert.equal(value.root,cfg.root))
        await measured(samples,right,'snapshot.summary',{},value => assert.ok(
          value.tasks.some(t => t.id === queued.id && t.status === 'cancelled')))
        await measured(samples,right,'snapshot.delta',{cursor:cursors[1]},value => {
          assert.equal(value.mode,'delta')
          assert.ok(value.newEvents.some(ev => ev.type==='task.cancelled' && ev.taskId===queued.id))
        })
      }
    })()
    const verified = await Promise.allSettled([a,b])
    for (const outcome of verified) if (outcome.status === 'rejected') throw outcome.reason
    phases.start=rollup(samples)
    if (block) {
      assert.equal(settled,false,'Git operation settled before control acknowledgements')
      assert.equal(existsSync(block.leave),false,'Git released before control acknowledgements')
      // Cover the hold, not just its first packets. Give the last probe at least
      // half a second of margin in the 2 s smoke case.
      for (const [index,fraction] of [.25,.50,.75].entries()) {
        await delay(Math.max(0,before.startedAtMs + cfg.durationMs*fraction - Date.now()))
        assert.equal(existsSync(block.leave),false,'Git released before a scheduled control probe')
        const phaseStart=samples.length, item=queuedLater[index]
        const requestId='fixture-approval-'+(index+1)
        const probes = await Promise.allSettled(lanes.map(async (lane,i) => {
          if (i===0) await measured(samples,lane,'run.answer',{id:run.id,requestId,value:'accepted'},
            value=>assert.equal(value.answered,true))
          else await measured(samples,lane,'task.cancel',{id:item.id,expectedRevision:item.revision,expectedRunId:null},
            value=>assert.equal(value.status,'cancelled'))
          await measured(samples,lane,'ping',{},value => assert.equal(value.root,cfg.root))
          await measured(samples,lane,'snapshot.summary',{},value => assert.ok(
            value.runs.some(row=>row.id===run.id && ['waiting_user','running'].includes(row.status))))
          await measured(samples,lane,'snapshot.delta',{cursor:cursors[i]},value => {
            assert.equal(value.mode,'delta')
            assert.ok(value.newEvents.some(ev=>ev.type==='task.cancelled' && ev.taskId===queued.id))
          })
        }))
        for(const probe of probes) if(probe.status==='rejected') throw probe.reason
        phases[String(fraction*100)+'%']=rollup(samples.slice(phaseStart))
      }
      after = await until(() => readJson(block.leave),'real Git filter release', cfg.durationMs + 3000)
      assert.equal(after.forced,false)
      assert.ok(after.releasedAtMs - before.startedAtMs >= cfg.durationMs)
      assert.ok(samples.every(s => s.receivedAtMs >= before.startedAtMs && s.receivedAtMs < after.releasedAtMs))
      frozen = await freeze
      freezeElapsedMs = performance.now()-freezeStarted
      if (block.method === 'assurance.request') {
        assert.equal(frozen.plan?.taskId,block.params.id)
        assert.match(frozen.plan.revision,/^[0-9a-f]{40}(?:[0-9a-f]{24})?\/[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
      } else {
        assert.equal(frozen.task?.id,block.params.id)
        assert.equal(frozen.task?.status,'done')
        assert.ok(frozen.operationId)
        assert.equal(frozen.changed,true)
      }
    }
    const metrics = rollup(samples)
    assert.equal(metrics.error,0,JSON.stringify(samples.filter(s=>s.error)))
    assert.equal(metrics.timeout,0)
    assert.ok(metrics.p95 <= 2000,JSON.stringify(metrics))
    const sentinel = await task(left, tag+'-sentinel', profileId)
    await startTask(left,sentinel)
    await left.call('task.steer',{id:approved.id,text:'finish'})
    await currentRun(left,approved,'succeeded')
    await currentRun(left,sentinel,'succeeded')
    const log = await loadCalls(cfg)
    const cancelledStarts = log.filter(row=>row.kind==='start' && row.name.startsWith(tag+'-cancelled')).length
    assert.equal(cancelledStarts,0)
    const answered=log.filter(row=>row.kind==='answer' && row.name===tag+'-approval')
    assert.equal(answered.length,block?4:1)
    assert.equal(new Set(answered.map(row=>row.id)).size,answered.length)
    const view=await left.call('snapshot.summary')
    for (const cancelled of [queued,...queuedLater]) {
      assert.equal(view.tasks.find(row=>row.id===cancelled.id)?.status,'cancelled')
      assert.equal(view.runs.filter(row=>row.taskId===cancelled.id).length,0)
    }
    return {route:block?.method ?? null, overall:metrics, byMethod:byMethod(samples), phases, holdMs:before ? after.releasedAtMs-before.startedAtMs : 0,
      routeElapsedMs:freezeElapsedMs,
      ackBeforeRelease:before ? samples.filter(row=>row.receivedAtMs<after.releasedAtMs).length : null,
      cancelledStarts, adjacentRunCompleted:true,
      revision:frozen?.plan?.revision ?? block?.params.revision ?? null,
      publication:frozen?.operationId ? {operationId:frozen.operationId,commit:frozen.commit,merged:frozen.merged} : null}
  } finally {
    if (freeze && !settled) {
      await writeFile(block.emergency,'1',{flag:'wx'}).catch(error => {if(error.code!=='EEXIST') throw error})
      await freeze.catch(()=>{})
    }
  }
}

async function holdDelivery(lanes,fixture,kind) {
  const [left] = lanes
  const profileId = 'b8-' + kind
  await left.call('profile.save',{id:profileId,name:profileId,adapter:'fixture',maxConcurrency:1,timeoutMs:0})
  const item = await task(left,kind+'-delivery',profileId)
  await startTask(left,item,profileId)
  await currentRun(left,item,'succeeded')
  const method = kind==='publish' ? 'task.accept' : 'assurance.request'
  let params
  if (kind==='publish') {
    // Review while disarmed; only the stock acceptance request is timed.
    const checked = await left.call('task.review',{id:item.id})
    params = {id:item.id,revision:checked.revision,summary:'Verified isolated B8 publication'}
  } else {
    await left.call('profile.save',{id:'b8-review',name:'B8 reviewer',adapter:'fixture',maxConcurrency:1,timeoutMs:0})
    await left.call('module.save',{id:'review',enabled:true,profileId:'b8-review'})
    const current=await detail(left,item)
    assert.equal(current.status,'review')
    params = {id:item.id,mode:'quality',expectedRevision:current.revision,requestId:'b8-real-freeze'}
  }
  const block = {kind,method,params,armed:fixture.marker(kind+'.armed'),enter:fixture.marker(kind+'.in'),
    leave:fixture.marker(kind+'.out'),emergency:fixture.marker(kind+'.stop')}
  const result = await controlPair(lanes,fixture.cfg,block)
  if (kind==='publish') {
    const git = fixture.git
    assert.equal(await git('symbolic-ref','--short','HEAD'),'main')
    assert.equal(await git('rev-parse','refs/heads/main'),result.publication.merged)
    assert.equal(await git('show','refs/heads/main:delivery-slow.txt'),'B8_HOLD:publish')
    assert.match(await readFile(path.join(fixture.cfg.root,'delivery-slow.txt'),'utf8'),/^B8_HOLD:publish\r?\n$/)
    assert.equal(await git('status','--porcelain'),'')
    assert.equal(await git('for-each-ref','--format=%(refname)','refs/ao/publish-receipts/'),'')
    result.publication={...result.publication,headBranch:'main',fileIncluded:true,worktreeClean:true,residualReceiptRefs:0}
  }
  return result
}

async function sqliteDiagnostic(lanes, area, cfg, env) {
  const [left,right] = lanes
  const source = 'import {DatabaseSync} from "node:sqlite"; import {writeFileSync} from "node:fs";'
    + '('+externalWriter.toString()+')(process.argv[1],process.argv[2],process.argv[3],{DatabaseSync,writeFileSync});'
  const db = path.join(cfg.root,'.ao','state.sqlite')
  const entered = path.join(area,'sql.in'), finished = path.join(area,'sql.out')
  const writer = ownProcess(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module',
    '-e',source,db,entered,finished],{cwd:cfg.root,env})
  const records = []
  try {
    const mark = await until(() => readJson(entered),'independent SQLite BEGIN IMMEDIATE')
    assert.equal(mark.pid,writer.child.pid)
    await measured(records,left,'snapshot.summary',{},value => assert.ok(value.cursor.epoch))
    const write = await measured(records,right,'task.create',
      {title:'sqlite contention',prompt:'synthetic fixture',acceptance:'persist after lock',profileId:'b8-control'},
      value=>assert.ok(value.id),6500)
    const end = await until(()=>readJson(finished),'SQLite writer release')
    const exit = await waitExit(writer)
    assert.equal(exit?.code,0,writer.output())
    assert.ok(end.releasedAtMs > mark.acquiredAtMs)
    assert.ok(records[0].receivedAtMs < end.releasedAtMs,'read did not complete during held lock')
    if (write) {
      assert.ok(records[1].receivedAtMs >= end.releasedAtMs - 10)
      assert.equal((await detail(left,write)).title,'sqlite contention')
    } else {
      assert.equal((await left.call('snapshot.summary')).tasks.some(item=>item.title==='sqlite contention'),false)
    }
    return {lock:'external BEGIN IMMEDIATE on disposable state.sqlite',
      holdMs:end.releasedAtMs-mark.acquiredAtMs, writeOutcome:write?'committed after lock release':'failed',
      byMethod:byMethod(records)}
  } finally {
    if (!writer.status()) {writer.child.kill(); await waitExit(writer)}
  }
}

async function readPlane(lanes) {
  const sample = []
  await Promise.all(lanes.map(async lane => {
    const cursor = (await lane.call('snapshot.summary')).cursor
    for (let i=0;i<8;i++) {
      await measured(sample,lane,'snapshot',{},value=>assert.ok(value.tasks.length>0))
      await measured(sample,lane,'snapshot.summary',{},value=>assert.equal(value.cursor.epoch,cursor.epoch))
      await measured(sample,lane,'snapshot.delta',{cursor},value=>assert.equal(value.mode,'delta'))
    }
  }))
  assert.equal(rollup(sample).error,0)
  const methods = byMethod(sample)
  for (const [method, stats] of Object.entries(methods)) {
    const rows = sample.filter(r=>r.method===method)
    stats.responseJsonBytes = Math.max(...rows.map(r=>r.bytes))
    stats.clientReserializeP95Ms = rollup(rows.map(r=>({ms:r.clientReserializeMs}))).p95
  }
  assert.ok(methods['snapshot.summary'].responseJsonBytes < methods.snapshot.responseJsonBytes)
  assert.ok(methods['snapshot.delta'].responseJsonBytes < methods['snapshot.summary'].responseJsonBytes)
  return methods
}

async function writePlane(lane, cfg) {
  const state = path.join(cfg.root,'.ao','state.sqlite'), wal = state+'-wal'
  const readDb = new DatabaseSync(state,{readOnly:true})
  try {
    const sql = readDb.prepare('SELECT type,message FROM events WHERE runId=? ORDER BY seq')
    async function arm(raw) {
      const name = raw ? 'telemetry-raw' : 'telemetry-coalesced'
      const item = await task(lane, name, 'b8-control')
      await startTask(lane,item)
      const run = await currentRun(lane,item,'running')
      await until(async()=> (await loadCalls(cfg)).some(row=>row.kind==='start' && row.name===name),'mock telemetry adapter')
      const prep = await lane.call('b8.telemetry.counterfactual',{raw})
      const before = await fileBytes(wal), rowsBefore = sql.all(run.id).length
      await lane.call('task.steer',{id:item.id,text:'burst'})
      await lane.call('task.steer',{id:item.id,text:'finish'})
      await currentRun(lane,item,'succeeded')
      const rows = sql.all(run.id).slice(rowsBefore)
      const critical = rows.filter(row=>row.type==='session'||row.message==='native-anchor'||row.type==='task.review')
        .map(row=>row.message==='native-anchor'?'native-anchor':row.type)
      assert.deepEqual(critical,['session','native-anchor','task.review'])
      return {inputTelemetryEvents:prep.sentPerBurst, sqliteEventRows:rows.length,
        walIncreaseBytes:(await fileBytes(wal))-before, critical}
    }
    const raw = await arm(true)
    const coalesced = await arm(false)
    assert.ok(raw.sqliteEventRows>coalesced.sqliteEventRows,JSON.stringify({raw,coalesced}))
    return {raw,coalesced, sqliteRowReduction:1-coalesced.sqliteEventRows/raw.sqliteEventRows,
      walReduction:raw.walIncreaseBytes>0 ? 1-coalesced.walIncreaseBytes/raw.walIncreaseBytes : null,
      scope:'same disposable SQLite/IPC service; raw historical counterfactual disables only coalescing'}
  } finally {readDb.close()}
}

async function inventoryFixture(area, env) {
  const root = path.join(area,'i'), git = await repo(root,env)
  const dir = path.join(root,'.ao','worktrees')
  await mkdir(dir,{recursive:true})
  const tasks = [], runs = []
  for (let i=0;i<30;i++) {
    const name = i===29 ? 'frozen-external' : 'A-kit-'+i
    const cwd = path.join(dir,name)
    await git('worktree','add','-q','-b','ao/'+name.toLowerCase(),cwd,'main')
    if(i===28) await writeFile(path.join(cwd,'dirty.txt'),'do not remove\n')
    const status = i%5===0 ? 'running' : 'done'
    tasks.push({id:'T-'+i,title:name,status})
    runs.push({id:'R-'+i,taskId:'T-'+i,cwd,status:status==='done'?'succeeded':'running',
      updatedAt:'2026-01-01T00:00:00.000Z',sessionId:null})
  }
  const start = performance.now()
  const inventory = await readWorktreeInventory({root,tasks,runs,timeoutMs:18000})
  const inventoryMs = performance.now()-start
  assert.equal(inventory.ok,true,inventory.error)
  assert.equal(inventory.summary.total,31)
  const planStart = performance.now()
  const plan = planWorktreeCleanup({root,readState:()=>({tasks,runs}),timeoutMs:18000})
  const planMs = performance.now()-planStart
  assert.equal(plan.ok,true,plan.error)
  assert.equal(plan.candidates.length+plan.protected.length,31)
  assert.ok(plan.candidates.length>0 && plan.protected.length>0)
  assert.ok(plan.protected.some(row=>row.reasons.includes('active-run')))
  assert.ok(plan.protected.some(row=>row.reasons.includes('dirty-untracked-or-ignored')))
  const protectionReasons = {}
  for (const file of plan.protected) for (const reason of file.reasons)
    protectionReasons[reason] = (protectionReasons[reason]??0)+1
  return {linkedWorktrees:30,totalIncludingPrimary:31,inventoryMs,planMs,inventory:inventory.summary,
    candidates:plan.candidates.length,protected:plan.protected.length,protectionReasons,
    mode:'inventory + plan only; no worktree cleanup applied'}
}

export async function runBenchmark({durationMs=3000, inventory=true}={}) {
  if (!Number.isSafeInteger(durationMs) || durationMs<1500 || durationMs>45000)
    throw Error('duration-ms must be an integer between 1500 and 45000')
  // transport.mjs resolves the project via git. An ambient repository selection
  // would invalidate isolation before its first realpath. Fail before using it.
  if (Object.keys(process.env).some(key => /^GIT_/i.test(key) &&
      !/^(GIT_CONFIG_NOSYSTEM|GIT_TERMINAL_PROMPT|GIT_OPTIONAL_LOCKS)$/i.test(key)))
    throw Error('Unset ambient GIT_* configuration before using the fixture')
  const tmp = realpathSync.native(tmpdir())
  if (/(?:^|[\\/])\.ao(?:[\\/]|$)/i.test(tmp) || tmp.toLowerCase().includes('agent_orchestrator'))
    throw Error('Temporary root is inside a scheduler directory')
  const area = await mkdtemp(path.join(tmp,'b8-'))
  const owned = await stat(area)
  const root = path.join(area,'p')
  const env = neutralEnv(area)
  let service, fixture, left, ready = false, result
  try {
    fixture = await setup(root,area,durationMs,env)
    service = ownProcess(process.execPath,['--disable-warning=ExperimentalWarning',fixture.runner],{cwd:root,env})
    left = client(root,'A')
    const right = client(root,'B')
    const lanes = [left,right]
    await until(async () => {
      if (service.status()) throw Error('Isolated service exited: '+service.output())
      if (!existsSync(path.join(root,'.ao','ipc-key')) || !existsSync(fixture.cfg.guard)) return false
      const identity = await readFile(fixture.cfg.guard,'utf8')
      assert.equal(Number(identity),service.child.pid)
      let response
      try {response = await left.call('ping',{},1500)} catch (error) {
        if (['ENOENT','ECONNREFUSED','AO_TIMEOUT'].includes(error.code)) return false
        throw error
      }
      assert.equal(response.pid,service.child.pid)
      assert.equal(realpathSync.native(response.root),realpathSync.native(root))
      return true
    },'owned IPC endpoint')
    ready = true
    await left.call('profile.save',{id:'b8-control',name:'B8 fixture',adapter:'fixture',
      maxConcurrency:1,timeoutMs:0})
    const normal = await controlPair(lanes,fixture.cfg)
    const publish = await holdDelivery(lanes,fixture,'publish')
    const gitOnly = await holdDelivery(lanes,fixture,'freeze')
    const sqlite = await sqliteDiagnostic(lanes,area,fixture.cfg,env)
    const read = await readPlane(lanes)
    const write = await writePlane(left,fixture.cfg)
    result = {version:2,scope:'Stock production Core IPC on a disposable local project; deterministic harness, not production history',
      platform:process.platform, node:process.version, durationMs,
      gate:'Real Git clean filter exercised through stock task.accept and assurance.request; independent hold windows',
      normal,gitOnly,publish,sqlite,read,write,
      inventory: inventory ? await inventoryFixture(area,env) : null,
      historicalComparison:'Not measured: align dataset, service SHA, host load & collection window with archived B0 before calculating production deltas.'}
  } catch (error) {
    if (service) error.message += '\nIsolated fixture output: ' + service.output()
    throw error
  } finally {
    try {
      if (service && !service.status()) {
        if (ready) {
          try {await left.call('shutdown',{mode:'stop'},3000); await waitExit(service)}
          catch {
            if (!service.status()) service.child.kill()
            await waitExit(service)
          }
        } else {
          service.child.kill()
          await waitExit(service)
        }
      }
    } finally {
      const current = await stat(area)
      if (path.dirname(realpathSync.native(area))!==tmp ||
          current.dev!==owned.dev || current.ino!==owned.ino) throw Error('Temporary fixture identity changed')
      // Only this function's exclusive mkdtemp child is removed. Cleanup is
      // checked before returning directly to the CLI or caller.
      const entries = await readdir(area)
      for (const name of entries) await rm(path.join(area,name),{recursive:true,force:true,maxRetries:12,retryDelay:100})
      assert.deepEqual(await readdir(area),[])
      await rmdir(area)
      assert.equal(existsSync(area),false)
    }
  }
  return {...result,cleanup:{remainingEntries:0,rootRemoved:true}}
}

function markdown(result) {
  const {normal,gitOnly,publish,sqlite,read,write,inventory} = result
  const latency = metric => metric===null?'n/a':metric.toFixed(2)
  return [
    '# M10 B8 / B0 fixture benchmark', '', result.scope, result.gate, '',
    '| Control scenario | Samples | p50 ms | p95 ms | max ms | AO_TIMEOUT | errors |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...[['normal',normal.overall],['B2 assurance.request',gitOnly.overall],['B3 task.accept',publish.overall],...Object.entries(sqlite.byMethod).map(([k,v])=>['SQLite lock / '+k,v])]
      .map(([name,row])=>'| '+[name,row.n,latency(row.p50),latency(row.p95),latency(row.max),row.timeout,row.error].join(' | ')+' |'),
    '', 'Real Git hold: '+gitOnly.holdMs+' ms, control receipts before release: '+gitOnly.ackBeforeRelease
      +', late starts of cancelled queued task: '+gitOnly.cancelledStarts+'.',
    'B3 publish Git hold: '+publish.holdMs+' ms, pre-release receipts: '+publish.ackBeforeRelease+', no late starts: '+(publish.cancelledStarts===0)+'.',
    'Independent SQLite write-lock hold: '+sqlite.holdMs+' ms; write '+sqlite.writeOutcome+'.', '',
    '| Read route | max JSON bytes | IPC p95 ms | client re-serialization p95 ms |',
    '| --- | ---: | ---: | ---: |',
    ...Object.entries(read).map(([name,row])=>'| '+[name,row.responseJsonBytes,latency(row.p95),latency(row.clientReserializeP95Ms)].join(' | ')+' |'),
    '', '| Write route | synthetic activity input | SQLite event rows | WAL delta bytes | critical events |',
    '| --- | ---: | ---: | ---: | --- |',
    ...['raw','coalesced'].map(name=>'| '+[name,write[name].inputTelemetryEvents,write[name].sqliteEventRows,
      write[name].walIncreaseBytes,write[name].critical.join(', ')].join(' | ')+' |'),
    '', 'Raw counterfactual disables only coalescing, not a real historical B0 sample; row reduction '
      +(100*write.sqliteRowReduction).toFixed(2)+'%.',
    '', '| Inventory fixture | Linked trees | Inventory ms | Cleanup planning ms | Candidates | Protected incl. primary |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    '| Plan only | '+[inventory.linkedWorktrees,latency(inventory.inventoryMs),latency(inventory.planMs),
      inventory.candidates,inventory.protected].join(' | ')+' |', '', result.historicalComparison
  ].join('\n')
}

if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const args = process.argv.slice(2)
  let durationMs=3000, json=false
  const seen = new Set()
  for(let i=0;i<args.length;i++){
    const flag=args[i]
    if(seen.has(flag)) throw Error('Repeated option: '+flag)
    seen.add(flag)
    if(flag==='--json') json=true
    else if(flag==='--duration-ms') durationMs=Number(args[++i])
    else throw Error('Only --json and --duration-ms are supported; no external target can be supplied.')
  }
  const result = await runBenchmark({durationMs})
  process.stdout.write(json ? JSON.stringify(result,null,2)+'\n' : markdown(result)+'\n')
}
