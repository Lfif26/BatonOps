import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { requestAcceptance } from '../src/acceptance-plan.ts'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { bindProject, call, endpoint, projectCommandTimeout, repositoryVerificationFeature, requestAfterProjectHandshake } from '../src/transport.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url))

async function until<T>(get: () => Promise<T | null | undefined>, message: string): Promise<T> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const value = await get()
    if (value) return value
    await delay(100)
  }
  throw Error(message)
}

function projectEnv() {
  const env = {...process.env}
  delete env.CODEX_THREAD_ID
  delete env.AO_SUPERVISOR_CREDENTIAL
  return env
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ao-cli-f10-'))
  const env = projectEnv()
  const logs: string[] = []
  let child: ReturnType<typeof spawn> | undefined
  let stopped = false
  const stop = async (mode: 'stop' | 'kill' = 'stop') => {
    if (stopped || !child || child.exitCode !== null || child.signalCode !== null) return
    stopped = true
    if (mode === 'kill') child.kill()
    else await call(root, 'shutdown', {mode:'stop'}, 3000).catch(() => child?.kill())
    const force = setTimeout(() => child?.kill(), 5000)
    try {await once(child, 'close')} finally {clearTimeout(force)}
  }
  t.after(async () => {
    try {
      await stop()
    } finally {
      await rm(root, {recursive:true, force:true, maxRetries:20, retryDelay:100})
    }
  })
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO CLI F10'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  git(root, ['commit', '--allow-empty', '-m', 'fixture baseline'])
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverFile, root],
    {cwd:root, env, windowsHide:true, stdio:['ignore', 'pipe', 'pipe']})
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => logs.push(String(chunk)))
  await until(async () => {
    if (child?.exitCode !== null) throw Error('Fixture service exited: ' + logs.join(''))
    return call(root, 'ping', {}, 500).catch(() => null)
  }, 'Fixture service did not start')
  const command = (...args: string[]) => exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, ...args, '--project', root],
    {cwd:root, env, windowsHide:true, timeout:30000})
  const json = async (...args: string[]) => JSON.parse((await command(...args)).stdout)
  return {root, env, child, logs, command, json, stop}
}

test('ao status --brief 隔离外部 GIT_DIR 并在截断前脱敏项目分支',async t=>{
  const {root,env,command}=await fixture(t)
  const prefix='feature/'+'a'.repeat(62)+'/'
  git(root,['branch','-m',prefix+'ghp_'+'X'.repeat(32)])
  const other=path.join(root,'other')
  await mkdir(other)
  git(other,['init','-b','wrong-project'])
  env.GIT_DIR=path.join(other,'.git')
  for(const flags of [[],['--json']]){
    const {stdout}=await command('status','--brief',...flags)
    assert.doesNotMatch(stdout,/wrong-project|ghp_|XXX/)
    const expected=prefix+'[已隐藏]'
    if(flags.length)assert.equal(JSON.parse(stdout).project.branch,expected)
    else assert.ok(stdout.includes(expected))
  }
})

test('ao status --brief 通过服务精简活动、审批和额度，隔离未授权计划',async t=>{
  const {root,command,json}=await fixture(t)
  for(const name of ['guide','help'])assert.ok((await command(name)).stdout.includes('ao status --brief [--json]'))
  await mkdir(path.join(root,'docs'),{recursive:true})
  await writeFile(path.join(root,'docs/开发计划.md'),'## 里程碑进度\nprivate-plan-body')
  const task=await json('create','--title','运行任务','--prompt','fixture','--accept','fixture')
  const db=openDatabase(root),at=new Date().toISOString()
  try {
    db.prepare("UPDATE tasks SET status='running',title=?,prompt=? WHERE id=?")
      .run('运行任务 password=hidden-value '+'长'.repeat(500),'private-prompt'.repeat(5000),task.id)
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt-brief',task.id,at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('run-brief',task.id,'attempt-brief','waiting_user',JSON.stringify({id:'codex',adapter:'codex'}),'private-session',root,'main',at,at)
    db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)').run('run-brief','req',JSON.stringify({requestId:'req',question:'private-question'}))
    const config=db.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)')
    config.run('quota',JSON.stringify({codex:{usedPercent:37,message:'private-quota'}}))
    config.run('bridge',JSON.stringify({health:'missing_service',message:'private-bridge'}))
  } finally {db.close()}
  const human=(await command('status','--brief')).stdout
  const raw=(await command('status','--brief','--json')).stdout
  for(const output of [human,raw]){
    assert.ok(Buffer.byteLength(output)<4096)
    assert.doesNotMatch(output,/private-|hidden-value/)
    for(const token of ['main',task.id,'运行任务','run-brief','waiting_user','codex','external_unapproved','missing_service','37'])assert.ok(output.includes(token),token)
  }
  assert.match(human,/待审批 1/)
  assert.match(human,/非阻塞/)
  const view=JSON.parse(raw)
  assert.equal(view.project.branch,'main')
  assert.equal(view.project.draining,false)
  assert.equal(view.pendingRequests,1)
  assert.equal(view.counts.running,1)
  assert.equal(view.workers.length,1)
  assert.equal(view.milestones.counts,undefined)
  assert.ok((await json('status')).tasks[0].prompt.includes('private-prompt'))
})

test('M19 CLI 短指南、受控维护和简报隔离', async t => {
  const {root,command,json}=await fixture(t)
  const guide=(await command('guide')).stdout
  for(const word of ['review','assurance','accept','merge-gate','milestones','--file','--stdin']) assert.ok(guide.includes(word))
  assert.match((await command('help')).stdout,/ao guide/)
  await writeFile(path.join(root,'stages.json'),JSON.stringify([{id:'M01',title:'起步'}]))
  await json('milestones','init','--file','stages.json','--version','v1.0')
  await json('milestones','update','M01','--title','阶段一','--current','--tasks','T-a,T-b','--expected-revision','1')
  const model=await json('milestones')
  assert.equal(model.currentId,'M01')
  assert.equal((await json('status','--brief','--json')).milestones.counts.total,1)
  assert.deepEqual(model.stages[0].taskIds,['T-a','T-b'])
  assert.ok((await json('brief','--json')).changes.changes.some((c:any)=>c.path==='docs/开发计划.md'))
  const db=openDatabase(root)
  try {
    db.prepare("INSERT INTO config(key,value) VALUES('frozen','true')").run()
    assert.equal((await json('milestones','update','M01','--remaining','待撤销')).deferred,true)
    const {revision,queueId}=await json('milestones','pending')
    assert.equal((await json('milestones','discard','--expected-revision',String(revision),'--queue-id',queueId)).discarded,1)
    db.prepare("DELETE FROM config WHERE key='frozen'").run()
  } finally {db.close()}
  const file=path.join(root,'docs/开发计划.md')
  const token='private-'+Date.now()
  await writeFile(file,readFileSync(file,'utf8').replace('阶段一',token))
  for(const view of [await json('milestones'),(await json('brief','--json')).milestones]){
    assert.equal(view.ownership.status,'external_unapproved')
    assert.ok(!JSON.stringify(view).includes(token))
  }
  const brief=(await command('brief')).stdout
  assert.match(brief,/external_unapproved/)
  assert.ok(!brief.includes(token))
  await json('milestones','adopt','--mode','readonly_display','--ids','M01')
  assert.equal((await json('milestones')).stages[0].title,token)
})

function openDatabase(root: string) {
  const db = new DatabaseSync(path.join(root, '.ao', 'state.sqlite'))
  db.exec('PRAGMA busy_timeout=4000')
  return db
}

function directoryFingerprint(directory: string) {
  if (!existsSync(directory)) return null
  const files: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, {withFileTypes:true})) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  walk(directory)
  return files.sort().map(file => [path.relative(directory, file),
    createHash('sha256').update(readFileSync(file)).digest('hex')])
}

async function fakeService(t: TestContext, handle: (request: any, socket: Socket) => boolean) {
  const root = await mkdtemp(path.join(tmpdir(), 'ao-cli-f10-fake-'))
  const env = projectEnv()
  const sockets = new Set<Socket>()
  let server: Server | undefined
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve())
    await rm(root, {recursive:true, force:true, maxRetries:20, retryDelay:100})
  })
  git(root, ['init', '-b', 'main'])
  await mkdir(path.join(root, '.ao'), {recursive:true})
  await writeFile(path.join(root, '.ao', 'ipc-key'), 'fixture-key')
  const listening = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      data += String(chunk)
      const end = data.indexOf('\n')
      if (end < 0) return
      const request = JSON.parse(data.slice(0, end))
      if (handle(request, socket)) return
      socket.end(JSON.stringify({ok:true, value:{version:1,root:realpathSync(root),enabledFeatures:[repositoryVerificationFeature]}}) + '\n')
    })
  })
  server = listening
  await new Promise<void>(resolve => listening.listen(endpoint(realpathSync(root)), () => resolve()))
  return {root, env}
}

test('ao wait --events 跳过噪音并区分命中与预算超时', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '等待事件', '--prompt', 'fixture', '--accept', 'fixture')
  const db = openDatabase(io.root)
  const at = new Date().toISOString()
  const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
  const cursor = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()?.seq)
  for (let index = 0; index < 4; index += 1) insert.run(at, task.id, null, 'activity', '噪音活动 ' + index, '{}')
  db.close()

  const waiting = spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'wait', '--task', task.id,
      '--events', 'task.created,task.review', '--seconds', '5', '--after', String(cursor), '--project', io.root],
    {cwd:io.root, env:io.env, windowsHide:true, stdio:['ignore', 'pipe', 'pipe']})
  let stdout = '', stderr = ''
  waiting.stdout?.on('data', chunk => {stdout += String(chunk)})
  waiting.stderr?.on('data', chunk => {stderr += String(chunk)})
  const closed = once(waiting, 'close')
  await delay(600)
  const later = openDatabase(io.root)
  try {
    later.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
      .run(new Date().toISOString(), task.id, null, 'task.created', '需要主控处理', '{}')
  } finally {later.close()}
  const [code] = await closed
  assert.equal(code, 0, stderr)
  const matched = JSON.parse(stdout)
  assert.deepEqual([matched.matched, matched.timedOut, matched.count, matched.events.length], [true, false, 1, 1])
  assert.equal(matched.events[0].type, 'task.created')
  assert.ok(matched.events.every((event: any) => event.type !== 'activity'))
  assert.ok(matched.cursor > cursor)

  const started = Date.now()
  const timedOut = await io.json('wait', '--task', task.id, '--events', 'never.type', '--seconds', '1')
  assert.deepEqual([timedOut.matched, timedOut.timedOut, timedOut.count, timedOut.events.length], [false, true, 0, 0])
  assert.equal(typeof timedOut.cursor, 'number')
  assert.ok(Date.now() - started >= 700)
})

test('ao task --json 从只读事件聚合角色结论、返工与待审批/提问并脱敏', {timeout:60000}, async t => {
  const io = await fixture(t)
  const secret = 'ao_sup_' + 'a'.repeat(64)
  const task = await io.json('create', '--title', '聚合查询', '--prompt', 'fixture', '--accept', 'fixture')
  const at = '2026-12-04T00:00:00.000Z'
  const db = openDatabase(io.root)
  try {
    db.prepare('UPDATE tasks SET title=?,status=?,workflow=?,updatedAt=? WHERE id=?')
      .run('聚合查询 ' + secret, 'review',
        JSON.stringify([{id:'review-step',moduleId:'review',status:'review',childTaskId:'quality-child-f10'}]), at, task.id)
    db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId,parentId,workflow) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('quality-child-f10', '质量子单', 'fixture', 'fixture', 'codex', '[]', 'queued', 0, at, 'review', task.id, task.id, '[]')
    db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId,parentId,workflow) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('repair-f10', '返工 · 聚合查询', 'fixture', 'fixture', 'codex', '[]', 'queued', 0, at, 'worker', task.id, task.id, '[]')
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)')
      .run('attempt-f10', task.id, at)
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)')
      .run('attempt-child-f10', 'quality-child-f10', at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,nativeTurnId,error,commitHash,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('run-f10', task.id, 'attempt-f10', 'waiting_user',
        JSON.stringify({id:'codex',adapter:'codex'}), 'session-f10', io.root, 'main', 'turn-f10',
        '执行错误 ' + secret, 'commit-f10', at, at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('child-run-f10', 'quality-child-f10', 'attempt-child-f10', 'succeeded',
        JSON.stringify({id:'codex',adapter:'codex'}), 'session-child', io.root, 'main', at, at)
    const request = db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)')
    request.run('run-f10', 'approval-f10', JSON.stringify({id:'approval-f10', decisions:['accept','decline'], question:'Deploy ' + secret}))
    request.run('run-f10', 'question-f10', JSON.stringify({requestId:'question-f10', options:['yes','no'], question:'Deploy ' + secret + '?'}))
    const insertEvent = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    insertEvent.run(at, task.id, 'run-f10', 'task.review', '关键事件 task.review', '{}')
    insertEvent.run(at, task.id, 'run-f10', 'role.review.finished', '关键事件 role.review.finished',
      JSON.stringify({roleId:'review',decision:'changes',childTaskId:'quality-child-f10',childRunId:'child-run-f10',
        revision:'event-revision',evidence:['fixture evidence ' + secret]}))
    insertEvent.run(at, task.id, 'run-f10', 'assurance.requested', '关键事件 assurance.requested',
      JSON.stringify({revision:'event-revision',targetHead:'target-f10',roles:['review'],integrate:false}))
    insertEvent.run(at, task.id, 'run-f10', 'assurance.repair', '关键事件 assurance.repair',
      JSON.stringify({childTaskId:'repair-f10',origin:'review'}))
    insertEvent.run(at, task.id, 'run-f10', 'integration.blocked', '关键事件 integration.blocked ' + secret, '{}')
    for (let index = 0; index < 3; index += 1)
      insertEvent.run(at, task.id, 'run-f10', 'activity', '噪音活动 ' + index, '{}')
  } finally {db.close()}

  const raw = (await io.command('task', task.id, '--json')).stdout
  assert.ok(!raw.includes(secret), 'ao task 输出泄露了总控凭据')
  assert.ok(raw.includes('[已隐藏]'))
  const view = JSON.parse(raw)
  assert.deepEqual([view.task.id, view.task.status, view.task.kind], [task.id, 'review', 'worker'])
  assert.ok(view.task.title.includes('[已隐藏]'))
  assert.deepEqual(Object.keys(view.task).sort(),
    ['dependencies', 'id', 'kind', 'parentId', 'profileId', 'revision', 'status', 'title', 'updatedAt'])
  assert.deepEqual([view.run.id, view.run.status, view.run.cwd, view.run.branch, view.run.sessionId,
    view.run.nativeTurnId, view.run.commitHash],
  ['run-f10', 'waiting_user', io.root, 'main', 'session-f10', 'turn-f10', 'commit-f10'])
  assert.ok(view.run.error.includes('[已隐藏]'))
  assert.equal(view.assurance.plan.runId, 'run-f10')
  assert.equal(view.assurance.plan.revision, 'event-revision')
  assert.equal(view.assurance.requested.revision, 'event-revision')
  assert.equal(view.assurance.requested.targetHead, 'target-f10')
  assert.equal(view.assurance.latest.review.decision, 'changes')
  assert.equal(view.assurance.latest.review.status, 'changes')
  assert.deepEqual(view.assurance.steps.map((step:any)=>[step.id,step.moduleId,step.status,step.childTaskId,step.child.status]),
    [['review-step','review','review','quality-child-f10','queued']])
  assert.equal(view.assurance.repairs.length, 1)
  assert.deepEqual([view.assurance.repairs[0].id, view.assurance.repairs[0].origin, view.assurance.repairs[0].child.status],
    ['repair-f10','review','queued'])
  assert.deepEqual(view.approvals.map((item:any)=>item.id), ['approval-f10'])
  assert.deepEqual(view.questions.map((item:any)=>item.requestId), ['question-f10'])
  assert.equal(view.events.length, 5)
  assert.ok(view.events.every((event: any) => event.type !== 'activity'))
  assert.deepEqual(view.events.map((event: any) => event.type),
    ['task.review','role.review.finished','assurance.requested','assurance.repair','integration.blocked'])
  assert.ok(view.events.at(-1).message.includes('[已隐藏]'))

  const human = (await io.command('task', task.id)).stdout
  assert.ok(human.includes('工单 '))
  assert.ok(human.includes('最新执行 run-f10'))
  assert.ok(human.includes('最新验收 review=changes'))
  assert.ok(human.includes('待审批 1 项 · 提问 1 项'))
  assert.ok(!human.includes(secret), 'ao task 人类摘要泄露了总控凭据')
})

test('ao task 只读聚合不写入 .ao/indexes 与 Git 对象库', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '只读查询', '--prompt', 'fixture', '--accept', 'fixture')
  const at = '2026-12-04T00:00:00.000Z'
  const db = openDatabase(io.root)
  try {
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt-readonly', task.id, at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,sessionId,cwd,branch,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('run-readonly', task.id, 'attempt-readonly', 'running', JSON.stringify({id:'codex',adapter:'codex'}),
        'session-readonly', io.root, 'main', at, at)
  } finally {db.close()}
  const indexes = path.join(io.root, '.ao', 'indexes')
  const objects = path.join(io.root, '.git', 'objects')
  const before = {indexes:directoryFingerprint(indexes), objects:directoryFingerprint(objects)}
  const legacy = {...io.env, CODEX_THREAD_ID:'legacy-native-chat'}
  const output = await exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'task', task.id, '--json', '--project', io.root],
    {cwd:io.root, env:legacy, windowsHide:true, timeout:30000})
  assert.equal(JSON.parse(output.stdout).task.id, task.id)
  assert.deepEqual({indexes:directoryFingerprint(indexes), objects:directoryFingerprint(objects)}, before)
})

test('ao task 最近事件不受 180 条 activity 稀释', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '事件过滤', '--prompt', 'fixture', '--accept', 'fixture')
  const at = '2026-12-04T00:00:00.000Z'
  const keyTypes = ['task.review', 'role.review.finished', 'assurance.requested', 'assurance.repair', 'integration.blocked']
  const db = openDatabase(io.root)
  try {
    const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    keyTypes.forEach((type, index) => insert.run(at, task.id, null, type, '关键事件 ' + index,
      type === 'role.review.finished' ? JSON.stringify({roleId:'review',decision:'pass'})
        : type === 'assurance.requested' ? JSON.stringify({revision:'rev-filter'})
        : type === 'assurance.repair' ? JSON.stringify({childTaskId:'missing',origin:'review'}) : '{}'))
    for (let index = 0; index < 180; index += 1)
      insert.run(at, task.id, null, 'activity', '噪音活动 ' + index, '{}')
  } finally {db.close()}
  const view = await io.json('task', task.id, '--json')
  assert.equal(view.events.length, 5)
  assert.deepEqual(view.events.map((event:any)=>event.type), keyTypes)
})

test('ao task 同一 Run 的待审批与普通提问分列', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '请求分类', '--prompt', 'fixture', '--accept', 'fixture')
  const at = '2026-12-04T00:00:00.000Z'
  const db = openDatabase(io.root)
  try {
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt-requests', task.id, at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
      .run('run-requests', task.id, 'attempt-requests', 'waiting_user',
        JSON.stringify({id:'codex',adapter:'codex'}), at, at)
    const request = db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)')
    request.run('run-requests','codex-approval',JSON.stringify({requestId:'codex-approval',decisions:['accept','decline'],question:'允许命令'}))
    request.run('run-requests','dsh-approval',JSON.stringify({requestId:'dsh-approval',options:['allowed-once','rejected'],question:'审批工具'}))
    request.run('run-requests','dsh-question',JSON.stringify({requestId:'dsh-question',options:['甲','乙'],question:'选择方案'}))
    const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    insert.run(at, task.id, 'run-requests', 'approval', '审批工具', JSON.stringify({requestId:'dsh-approval'}))
    insert.run(at, task.id, 'run-requests', 'user_input', '选择方案', JSON.stringify({requestId:'dsh-question'}))
  } finally {db.close()}
  const view = await io.json('task', task.id, '--json')
  assert.deepEqual(view.approvals.map((item:any)=>item.requestId ?? item.id), ['codex-approval','dsh-approval'])
  assert.deepEqual(view.questions.map((item:any)=>item.requestId ?? item.id), ['dsh-question'])
  const human = (await io.command('task', task.id)).stdout
  assert.ok(human.includes('待审批 2 项 · 提问 1 项'))
  assert.ok(!human.includes('待审批 3 项'))
})

test('ao task 翻页读取 300 条之后的关键事件并区分审批与提问', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '事件翻页', '--prompt', 'fixture', '--accept', 'fixture')
  const at = new Date().toISOString()
  const db = openDatabase(io.root)
  try {
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt-page', task.id, at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
      .run('run-page', task.id, 'attempt-page', 'waiting_user',
        JSON.stringify({id:'codex',adapter:'codex'}), at, at)
    const request = db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)')
    request.run('run-page', 'page-approval',
      JSON.stringify({requestId:'page-approval', options:['确认','取消'], question:'审批工具'}))
    request.run('run-page', 'page-question',
      JSON.stringify({requestId:'page-question', options:['甲','乙'], question:'选择方案'}))
    const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    db.exec('BEGIN')
    try {
      for (let index = 0; index < 600; index += 1)
        insert.run(at, task.id, 'run-page', 'activity', '噪音活动 ' + index, '{}')
      insert.run(at, task.id, 'run-page', 'approval', '审批工具',
        JSON.stringify({requestId:'page-approval'}))
      insert.run(at, task.id, 'run-page', 'user_input', '选择方案',
        JSON.stringify({requestId:'page-question'}))
      insert.run(at, task.id, 'run-page', 'task.review', '需要复核', '{}')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {db.close()}
  const view = await io.json('task', task.id, '--json')
  assert.deepEqual(view.approvals.map((item:any)=>item.requestId), ['page-approval'])
  assert.deepEqual(view.questions.map((item:any)=>item.requestId), ['page-question'])
  assert.deepEqual(view.events.slice(-3).map((event:any)=>event.type), ['approval','user_input','task.review'])
  assert.ok(view.events.every((event:any)=>event.type !== 'activity'))
})

test('ao task 不把旧 Run 的通过回显为新 Run 的待审结论', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '新旧验收', '--prompt', 'fixture', '--accept', 'fixture')
  const at = '2026-12-04T00:00:00.000Z'
  const db = openDatabase(io.root)
  try {
    db.prepare('UPDATE tasks SET status=?,workflow=?,updatedAt=? WHERE id=?')
      .run('review', JSON.stringify([{id:'review-step',moduleId:'review',status:'pending'}]), at, task.id)
    db.prepare('INSERT INTO tasks(id,title,prompt,acceptance,profileId,dependencies,status,priority,updatedAt,kind,sourceTaskId,parentId,workflow) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('quality-old', '旧版质量子单', 'fixture', 'fixture', 'codex', '[]', 'done', 0, at, 'review', task.id, task.id, '[]')
    const attempt = db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)')
    attempt.run('attempt-old', task.id, at)
    attempt.run('attempt-new', task.id, at)
    attempt.run('attempt-child-old', 'quality-old', at)
    const run = db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
    run.run('run-old', task.id, 'attempt-old', 'succeeded', JSON.stringify({id:'codex',adapter:'codex'}), at, at)
    run.run('run-new', task.id, 'attempt-new', 'running', JSON.stringify({id:'codex',adapter:'codex'}), at, at)
    run.run('child-run-old', 'quality-old', 'attempt-child-old', 'succeeded',
      JSON.stringify({id:'codex',adapter:'codex'}), at, at)
    const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    insert.run(at, task.id, 'run-old', 'assurance.requested', '旧版已交给质量验收角色',
      JSON.stringify({revision:'rev-old', targetHead:'target-old', roles:['review'], integrate:false}))
    insert.run(at, task.id, 'run-old', 'role.review.finished', '旧版审查通过',
      JSON.stringify({roleId:'review', decision:'pass', childTaskId:'quality-old',
        childRunId:'child-run-old', revision:'rev-old', targetHead:'target-old'}))
  } finally {db.close()}
  const view = await io.json('task', task.id, '--json')
  assert.equal(view.assurance.plan.runId, 'run-old')
  assert.equal(view.assurance.latest.review.status, 'pending')
  assert.notEqual(view.assurance.latest.review.decision, 'pass')
  const human = (await io.command('task', task.id)).stdout
  assert.ok(human.includes('最新验收 review=pending'))
  assert.ok(!human.includes('最新验收 review=pass'))
})

test('ao wait --events 不命中截止后事件且保留游标', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '截止事件', '--prompt', 'fixture', '--accept', 'fixture')
  const db = openDatabase(io.root)
  const cursor = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()?.seq)
  let futureAt = ''
  try {
    futureAt = new Date(Date.now() + 30000).toISOString()
    db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
      .run(futureAt, task.id, null, 'task.review', '截止后事件', '{}')
  } finally {db.close()}
  const first = await io.json('wait','--task',task.id,'--events','task.review','--seconds','1','--after',String(cursor))
  assert.deepEqual([first.matched,first.timedOut,first.count,first.events.length], [false,true,0,0])
  assert.equal(first.cursor, cursor)
  const second = await io.json('wait','--task',task.id,'--events','task.review','--seconds','45','--after',String(first.cursor))
  assert.deepEqual([second.matched,second.timedOut,second.count], [true,false,1])
  assert.equal(second.events[0].message, '截止后事件')
  assert.equal(second.events[0].at, futureAt)
})

test('ao wait --events 在紧凑预算内跨多批噪音立即命中', {timeout:90000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '多批噪音', '--prompt', 'fixture', '--accept', 'fixture')
  const at = new Date().toISOString()
  const db = openDatabase(io.root)
  const cursor = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()?.seq)
  try {
    const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    db.exec('BEGIN')
    try {
      for (let index = 0; index < 12000; index += 1)
        insert.run(at, task.id, null, 'activity', '噪音活动 ' + index, '{}')
      insert.run(at, task.id, null, 'task.review', '多批噪音后的关键事件', '{}')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {db.close()}
  const started = Date.now()
  const result = await io.json('wait', '--task', task.id, '--events', 'task.review',
    '--seconds', '2', '--after', String(cursor))
  const elapsed = Date.now() - started
  assert.deepEqual([result.matched, result.timedOut, result.count, result.events[0]?.message],
    [true, false, 1, '多批噪音后的关键事件'])
  assert.ok(elapsed < 1800, '多批噪音应在预算内立即命中，实际 ' + elapsed + 'ms')
})

test('ao wait --events 捕获预算末尾服务端 250ms 轮询间隙内的事件', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '轮询间隙', '--prompt', 'fixture', '--accept', 'fixture')
  const db = openDatabase(io.root)
  const cursor = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()?.seq)
  db.close()
  // Observe this invocation's actual wait RPC; another process's startup time
  // is not a reliable clock for this one. The preload does not alter requests.
  const observer = path.join(io.root, 'observe-wait.mjs')
  await writeFile(observer, [
    "import {Socket} from 'node:net'",
    "const write = Socket.prototype.write",
    "Socket.prototype.write = function (chunk, ...args) {",
    "  if (typeof chunk === 'string' && chunk.startsWith('{')) {",
    "    let request; try { request = JSON.parse(chunk) } catch {}",
    "    if (request?.method === 'events.wait' && process.connected) {",
    "      Socket.prototype.write = write",
    "      process.send({sentAt:Date.now(), remaining:request.params.timeoutMs})",
    "    }",
    "  }",
    "  return write.call(this, chunk, ...args)",
    "}",
  ].join('\n'))
  const started = Date.now()
  const waiting = spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(observer).href, cli, 'wait', '--task', task.id,
      '--events', 'task.review', '--seconds', '1.2', '--after', String(cursor), '--project', io.root],
    {cwd:io.root, env:io.env, timeout:12000, windowsHide:true, stdio:['ignore', 'pipe', 'pipe', 'ipc']})
  let stdout = '', stderr = ''
  waiting.stdout?.on('data', chunk => {stdout += String(chunk)})
  waiting.stderr?.on('data', chunk => {stderr += String(chunk)})
  const closed = once(waiting, 'close')
  try {
    const [start] = await Promise.race([
      once(waiting, 'message'),
      closed.then(() => {throw Error('CLI exited before sending events.wait: ' + stderr)}),
    ])
    assert.ok(Number.isFinite(start.sentAt) && start.remaining > 350 && start.remaining <= 1200)
    // Target the final 250ms with margin. Keep the actual CLI deadline unchanged.
    await delay(Math.max(0, start.sentAt + start.remaining - 175 - Date.now()))
    const later = openDatabase(io.root)
    try {
      later.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
        .run(new Date().toISOString(), task.id, null, 'task.review', '轮询间隙事件', '{}')
    } finally {later.close()}
  } catch (error) {
    if (waiting.exitCode === null && waiting.signalCode === null) waiting.kill()
    await closed.catch(() => {})
    throw error
  }
  const [code] = await closed
  const elapsed = Date.now() - started
  assert.equal(code, 0, stderr)
  const matched = JSON.parse(stdout)
  assert.deepEqual([matched.matched, matched.timedOut, matched.count, matched.events.length], [true, false, 1, 1])
  assert.equal(matched.events[0].type, 'task.review')
  assert.equal(matched.events[0].message, '轮询间隙事件')
  assert.ok(matched.cursor > cursor)
  assert.ok(elapsed < 3000, '预算末尾事件应在 1.2s 预算附近返回，实际 ' + elapsed + 'ms')
})

test('ao wait --events 最后一次清查休眠跨过截止后仍读取边界内事件', {timeout:60000}, async t => {
  let waitStarted = 0
  let blockedOnce = false
  let reviewServed = false
  const io = await fakeService(t, (request, socket) => {
    if (request.method === 'events.wait') {
      waitStarted = Date.now()
      const activityAt = new Date(waitStarted + 900).toISOString()
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.write(JSON.stringify({ok:true, value:{events:[
          {seq:1, type:'activity', at:activityAt, message:'噪音活动'}]}}) + '\n')
      }, 900)
      socket.once('close', () => clearTimeout(timer))
      return true
    }
    if (request.method !== 'events') return false
    if (Date.now() - waitStarted < 1100) {
      socket.write(JSON.stringify({ok:true, value:[]}) + '\n')
      return true
    }
    if (!blockedOnce) {
      // 第一次越过 1.1s 的清查让客户端 80ms 超时，旧实现随后在 50ms 休眠跨过截止时直接退出。
      blockedOnce = true
      return true
    }
    // 事件在预算内产生，只在客户端越过截止边界后的最终一次清查中可见。
    reviewServed = true
    socket.write(JSON.stringify({ok:true, value:[
      {seq:2, type:'task.review', at:new Date(waitStarted + 1150).toISOString(), message:'边界事件'}]}) + '\n')
    return true
  })
  const started = Date.now()
  const output = await exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'wait', '--events', 'task.review', '--seconds', '1.2',
      '--project', io.root],
    {cwd:io.root, env:io.env, windowsHide:true, timeout:15000})
  const elapsed = Date.now() - started
  const result = JSON.parse(output.stdout)
  assert.equal(blockedOnce, true)
  assert.equal(reviewServed, true)
  assert.deepEqual([result.matched, result.timedOut, result.count, result.events.length], [true, false, 1, 1])
  assert.equal(result.events[0].type, 'task.review')
  assert.equal(result.events[0].message, '边界事件')
  assert.equal(result.cursor, 2)
  assert.ok(elapsed < 3000, '边界事件应在预算附近返回，实际 ' + elapsed + 'ms')
})

test('ao rpc --file 与 --stdin 保持可用，缺方法名和非法 JSON 单行报错退出非 0', {timeout:60000}, async t => {
  const io = await fixture(t)
  const secret = 'ao_sup_' + 'b'.repeat(64)
  const task = await io.json('create', '--title', 'RPC 参数文件', '--prompt', 'fixture', '--accept', 'fixture')
  const db = openDatabase(io.root)
  try {
    db.prepare('UPDATE tasks SET title=? WHERE id=?').run('RPC 参数文件 ' + secret, task.id)
  } finally {db.close()}
  const paramsFile = path.join(io.root, 'rpc-params.json')
  await writeFile(paramsFile, JSON.stringify({id:task.id}))
  const fromFile = (await io.command('rpc', 'task.details', '--file', paramsFile)).stdout
  assert.equal(JSON.parse(fromFile).id, task.id)
  assert.ok(!fromFile.includes(secret), 'ao rpc 响应泄露了总控凭据')
  assert.match(fromFile, /\[已隐藏\]/)

  const fromStdin = execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'rpc', 'task.details', '--stdin', '--project', io.root],
    {cwd:io.root, env:io.env, input:JSON.stringify({id:task.id}), encoding:'utf8'})
  assert.equal(JSON.parse(fromStdin).id, task.id)

  await assert.rejects(io.command('rpc'), (error: any) => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /请指定 RPC 方法名/)
    assert.equal(error.stderr.trim().split(/\r?\n/).length, 1)
    return true
  })
  await assert.rejects(io.command('rpc', '--json', '{}'), (error: any) => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /请指定 RPC 方法名/)
    assert.equal(error.stderr.trim().split(/\r?\n/).length, 1)
    assert.ok(!error.stderr.includes('未识别的参数'), '不可把 --json 当成方法名')
    return true
  })
  await assert.rejects(io.command('rpc', 'task.details', '--json', '{bad'), (error: any) => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /RPC 参数 JSON 格式无效/)
    assert.equal(error.stderr.trim().split(/\r?\n/).length, 1)
    return true
  })
})

test('ao checkpoint --json 保持既有检查点结构', {timeout:60000}, async t => {
  const io = await fixture(t)
  const checkpoint = JSON.parse((await io.command('checkpoint', '--json')).stdout)
  assert.equal(typeof checkpoint.checkpoint, 'object')
  assert.ok(checkpoint.checkpoint)
  assert.ok('pending' in checkpoint)
  assert.ok('milestones' in checkpoint)
})

test('ao task 和 status --brief 服务离线时只提示启动服务且不改写在途 Run 与待审批', {timeout:60000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '离线只读', '--prompt', 'fixture', '--accept', 'fixture')
  const at = '2026-12-04T00:00:00.000Z'
  const db = openDatabase(io.root)
  try {
    db.prepare('INSERT INTO attempts(id,taskId,createdAt) VALUES(?,?,?)').run('attempt-offline', task.id, at)
    db.prepare('INSERT INTO runs(id,taskId,attemptId,status,profile,startedAt,updatedAt) VALUES(?,?,?,?,?,?,?)')
      .run('run-offline', task.id, 'attempt-offline', 'waiting_user',
        JSON.stringify({id:'codex',adapter:'codex'}), at, at)
    db.prepare('INSERT INTO requests(runId,id,data) VALUES(?,?,?)').run('run-offline', 'offline-approval',
      JSON.stringify({requestId:'offline-approval', decisions:['accept','decline'], question:'允许命令'}))
  } finally {db.close()}
  await io.stop()
  const readState = () => {
    const stateDb = openDatabase(io.root)
    try {
      return {
        runStatus: (stateDb.prepare('SELECT status FROM runs WHERE id=?').get('run-offline') as any)?.status ?? null,
        requests: Number((stateDb.prepare('SELECT COUNT(*) AS count FROM requests WHERE runId=?').get('run-offline') as any)?.count),
        events: Number((stateDb.prepare('SELECT COUNT(*) AS count FROM events WHERE taskId=?').get(task.id) as any)?.count),
        lost: Number((stateDb.prepare("SELECT COUNT(*) AS count FROM events WHERE taskId=? AND type='run.lost'")
          .get(task.id) as any)?.count)
      }
    } finally {stateDb.close()}
  }
  const before = readState()
  for(const args of [['task',task.id,'--json'],['status','--brief'],['status','--brief','--json']]){
    await assert.rejects(io.command(...args), (error: any) => {
      assert.equal(error.code, 1)
      assert.equal(String(error.stdout ?? '').trim(), '')
      const lines = String(error.stderr ?? '').trim().split(/\r?\n/)
      assert.equal(lines.length, 1)
      assert.match(lines[0], /项目服务当前离线/)
      assert.match(lines[0], /不会自动启动服务/)
      assert.match(lines[0], /请先启动服务/)
      return true
    })
    await assert.rejects(call(io.root,'ping',{},500))
    assert.deepEqual(readState(), before)
  }
})

test('M12-04d CLI 送审保留完整范围意图，沿用 Core 的清空、重放和审查子单约束',{timeout:120000},async t=>{
  // Capture the exact typed CLI payload, then exercise both the plan and Core with an isolated adapter.
  const seen:any[]=[]
  const io=await fakeService(t,(req,socket)=>{
    if(req.method==='ping'){
      socket.end(JSON.stringify({ok:true,value:{root:realpathSync(io.root),version:1,enabledFeatures:['operations.long-v1','repository.verification-v1']}})+'\n')
    }else{
      seen.push(req)
      socket.end(JSON.stringify({ok:true,value:req.params})+'\n')
    }
    return true
  })
  const cmd=(...args:string[])=>exec(process.execPath,['--disable-warning=ExperimentalWarning',cli,'assurance',...args,'--project',io.root],
    {cwd:io.root,env:io.env,windowsHide:true,timeout:20000})
  const root=await mkdtemp(path.join(tmpdir(),'ao-scope-'))
  const registry=new Registry()
  let prompt=''
  registry.modules.set('codex',{id:'codex',title:'scope fixture',probe:async()=>({available:true}),run:async ctx=>{
    if(ctx.profile.role?.id==='review'){
      prompt=ctx.prompt
      const template=prompt.split(/\r?\n/).findLast(line=>line.startsWith('AO_VERDICT '))
      assert.ok(template)
      const {revision}=JSON.parse(template.slice('AO_VERDICT '.length))
      const sessionId='scope-review'
      ctx.emit({type:'session',message:'模拟会话',sessionId})
      ctx.emit({type:'activity',message:'模拟回合',sessionId,data:{nativeTurnId:'scope-turn'}})
      return {text:'AO_VERDICT '+JSON.stringify({decision:'changes',revision,evidence:['需补充边界']}),sessionId}
    }
    await writeFile(path.join(ctx.cwd,'feature.txt'),'fixture\n')
    return {text:'来源交付完成',sessionId:'scope-worker'}
  }})
  let core:Core|undefined
  t.after(async()=>{
    if(core?.store.db.isOpen){
      const idle=new Promise<void>(resolve=>{core!.onIdleClose=resolve})
      await core.request('shutdown',{mode:'stop'})
      await idle
      if(core.store.db.isOpen)core.store.db.close()
    }
    await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100})
  })
  git(root,['init','-b','main'])
  git(root,['config','user.name','Scope Fixture'])
  git(root,['config','user.email','fixture@localhost'])
  git(root,['commit','--allow-empty','-m','fixture baseline'])
  core=new Core(root,registry)
  await core.request('module.save',{id:'docs',enabled:false})
  await core.request('module.save',{id:'review',enabled:true,profileId:'codex'})
  await core.request('policy.save',{autoQualityReview:false})
  const {id}=await core.request('task.create',{title:'范围',prompt:'交付',acceptance:'核对文件',profileId:'codex'})
  await core.request('task.dispatch',{id})
  const store=core.store
  await until(async()=>store.latest(id)?.status==='succeeded'&&!core!.live.size||null,'等待模拟交付')
  const send=async(...options:string[])=>{
    await cmd(id,'--mode','quality','--revision',String(store.task(id).revision),...options)
    const {method,params}=seen.at(-1)
    assert.equal(method,'assurance.request')
    assert.equal(params.operationContract,1)
    return params
  }
  const omitted=await send(), empty=await send('--scope-note',''), blank=await send('--scope-note','  ')
  assert.ok(!Object.hasOwn(omitted,'scopeNote'))
  assert.equal(empty.scopeNote,'')
  assert.equal(blank.scopeNote,'  ')
  assert.deepEqual(await send('--scope-note='),empty)
  const long='界'.repeat(2000)
  const a=await send('--scope-note',long+'甲'), b=await send('--scope-note='+long+'乙')
  assert.equal(new Set([omitted,empty,a,b].map(p=>p.requestId)).size,4)
  const count=seen.length
  for(const flags of [['--scope-note'],['--scope-note','--note','x'],['--scope-note','x','--repair-override'],
    ['--scope-note','x','--max-repair-rounds','50'],['--scope-note=x','--scope-note=y']]){
    await assert.rejects(send(...flags),(e:any)=>/缺少 --scope-note|手动放行|未识别的参数|重复的 --scope-note/.test(e.stderr))
  }
  await assert.rejects(cmd('retry',id,'--scope-note','x'),(e:any)=>/未识别的参数/.test(e.stderr))
  assert.equal(seen.length,count)

  const note='核对边界'
  requestAcceptance(store,await send('--scope-note',note))
  requestAcceptance(store,await send())
  assert.equal(store.get('assurance.plan.'+id).scopeNote,note)
  requestAcceptance(store,await send('--scope-note',''))
  assert.equal(store.get('assurance.plan.'+id).scopeNote,undefined)
  const input=await send('--scope-note',note,'--request-id','scope-explicit')
  const changed=await send('--scope-note','另一范围','--request-id','scope-explicit')
  assert.equal(input.requestId,'scope-explicit')
  assert.deepEqual(changed,{...input,scopeNote:'另一范围'})
  await core.request('assurance.request',input)
  await until(async()=>prompt&&!core!.live.size||null,'等待审查子单收尾后再读取来源修订号')
  assert.ok(prompt.includes('总控范围修订补充\n'+note))
  await assert.rejects(core.request('assurance.request',changed),/操作 ID 已用于不同请求/)
  assert.throws(()=>requestAcceptance(store,changed),/scopeNote 不一致/)
  for(const value of ['另一范围','']) {
    await assert.rejects(core.request('assurance.request',await send('--scope-note',value)),/已有审查子单.*scopeNote/)
  }
  assert.equal(store.get('assurance.plan.'+id).scopeNote,note)
})

test('GA-01 R2: CLI and desktop transport only send queries and shutdown to an old service',{timeout:60000},async t=>{
  let root=''
  const seen:string[]=[]
  const io=await fakeService(t,(req,socket)=>{
    seen.push(req.method)
    const value=req.method==='ping'?{root,version:1,enabledFeatures:['operations.long-v1']}:{state:'interrupted'}
    socket.end(JSON.stringify({ok:true,value})+'\n')
    return true
  })
  root=realpathSync(io.root)
  await assert.rejects(exec(process.execPath,['--disable-warning=ExperimentalWarning',cli,'accept','T-fixture',
    '--revision','reviewed-tree','--summary','approved','--project',root],
    {cwd:root,env:io.env,windowsHide:true,timeout:20000}), (error:any)=>/缺少 GA-01.*重启/.test(error.stderr))
  assert.ok(seen.length>0)
  assert.ok(seen.every(method=>method==='ping'))
  seen.length=0
  const desktop=bindProject(root)
  const blocked=['snapshot','task.accept','task.verify','task.review','assurance.request','assurance.retry','workflow.retry','run.sync',
    'task.dispatch','task.resume','task.changes','task.steer','task.handoff','run.answer','shutdown.cancel',
    'task.create','policy.save','project.settings','publication.resolve','future.write']
  for(const method of blocked) {
    await assert.rejects(desktop.call(method,{}),{code:'AO_PROTOCOL_VERSION',message:/缺少 GA-01.*重启/})
  }
  assert.equal(seen.length,blocked.length)
  assert.ok(seen.every(method=>method==='ping'))
  seen.length=0
  assert.equal((await desktop.call('ping')).version,1)
  for(const [method,params] of [
    ['publication.inspect',{operationId:'existing'}],['operation.status',{requestId:'existing'}],
    ['shutdown',{mode:'stop'}],['shutdown',{mode:'drain'}]
  ] as const) {
    assert.deepEqual(await desktop.call(method,params),{state:'interrupted'})
  }
  assert.deepEqual(seen,['ping','ping','publication.inspect','ping','operation.status',
    'ping','shutdown','ping','shutdown'])
})

test('M20 v1.0.0 (0854098) cannot receive unsafe operations',async t=>{
  const seen:string[]=[]
  let root=''
  const enabledFeatures=['snapshot.narrow','architecture.business','shutdown.drain-v2','operations.long-v1','repository.verification-v1']
  const io=await fakeService(t,(req,socket)=>{
    seen.push(req.method)
    socket.end(JSON.stringify({ok:true,value:{root,version:1,enabledFeatures}})+'\n')
    return true
  })
  root=realpathSync(io.root)
  const desktop=bindProject(root)
  for(const method of ['task.accept','task.verify','task.mergeGate','snapshot','snapshot.summary','snapshot.delta','docs.read',
    'milestones.state','milestones.brief','milestones.init','milestones.adopt','milestones.update','milestones.flush',
    'milestones.pending','milestones.discard'])
    await assert.rejects(desktop.call(method,{}),{code:'AO_PROTOCOL_VERSION'})
  for(const params of [{manualAcceptance:false},{mergeHold:true},{reason:'hold'},{deliveryMode:'strict'}])
    await assert.rejects(desktop.call('task.create',params),{code:'AO_PROTOCOL_VERSION'})
  await assert.rejects(desktop.call('policy.save',{manualAcceptance:false}),{code:'AO_PROTOCOL_VERSION'})
  assert.deepEqual(seen,Array(20).fill('ping'))
})

test('B-07 CLI reports a lost accept reply and queries the same ID without a second mutation',{timeout:60000},async t=>{
  const seen:any[]=[]
  let root=''
  const io=await fakeService(t,(req,socket)=>{
    if(req.method==='ping'){
      socket.end(JSON.stringify({ok:true,value:{root:realpathSync(root),version:1,enabledFeatures:['operations.long-v1',repositoryVerificationFeature,'delivery.merge-gate-v1']}})+'\n')
      return true
    }
    seen.push(req)
    if(req.method==='task.accept')socket.destroy()
    else socket.end(JSON.stringify({ok:true,value:{requestId:req.params.requestId,state:'succeeded'}})+'\n')
    return true
  })
  root=io.root
  const cmd=(...args:string[])=>exec(process.execPath,['--disable-warning=ExperimentalWarning',cli,...args,'--project',root],
    {cwd:root,env:io.env,windowsHide:true,timeout:20000})
  await assert.rejects(cmd('accept','T-fixture','--revision','reviewed-tree','--summary','approved','--request-id','b07-cli-id'),
    (error:any)=>/服务端可能仍在处理/.test(error.stderr)&&/b07-cli-id/.test(error.stderr))
  const result=JSON.parse((await cmd('operation-status','b07-cli-id')).stdout)
  assert.equal(result.state,'succeeded')
  assert.deepEqual(seen.map(item=>[item.method,item.params.requestId]),[
    ['task.accept','b07-cli-id'],['operation.status','b07-cli-id']])
  assert.equal(seen[0].params.operationContract,1)
})

test('B-07 budget and uncertainty cover all three long commands only after project identity is confirmed',async()=>{
  const root=realpathSync(tmpdir()), methods=['task.accept','assurance.request','task.review']
  for(const method of methods){
    const budget=projectCommandTimeout(method),seen:any[]=[]
    assert.ok(budget>60_000)
    const send=async(name:string,params:any,timeout:number)=>{
      seen.push([name,params,timeout])
      if(name==='ping')return {root,version:1,enabledFeatures:['operations.long-v1',repositoryVerificationFeature,'delivery.merge-gate-v1']}
      throw Object.assign(Error('timed out'),{code:'AO_TIMEOUT'})
    }
    await assert.rejects(requestAfterProjectHandshake(root,method,{operationContract:1,requestId:'b07-timeout'},budget,send),
      {code:'AO_OPERATION_UNCERTAIN',requestId:'b07-timeout'})
    assert.deepEqual(seen[0],['ping',{},2500])
    assert.equal(seen[1][0],method)
    assert.ok(seen[1][2]>60_000)
    let nativeSent=false
    await assert.rejects(requestAfterProjectHandshake(root,method,{operationContract:1,requestId:'b07-timeout'},budget,
      async name=>{if(name!=='ping')nativeSent=true;return {root,version:1}}),{code:'AO_PROTOCOL_VERSION'})
    assert.equal(nativeSent,false)
  }
  assert.equal(projectCommandTimeout('ping'),30_000)
})

test('ao wait --events 客户端截止严格受总预算约束', {timeout:60000}, async t => {
  const io = await fakeService(t, request => request.method === 'events.wait')
  const started = Date.now()
  const output = await exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'wait', '--events', 'never.type', '--seconds', '0.15',
      '--project', io.root],
    {cwd:io.root, env:io.env, windowsHide:true, timeout:15000})
  const elapsed = Date.now() - started
  const result = JSON.parse(output.stdout)
  assert.deepEqual([result.matched, result.timedOut, result.count, result.events.length], [false, true, 0, 0])
  assert.equal(typeof result.cursor, 'number')
  assert.ok(elapsed >= 100, '客户端应真实等待到预算边界，实际 ' + elapsed + 'ms')
  assert.ok(elapsed < 3000, '客户端等待不能被放宽到服务端响应，实际 ' + elapsed + 'ms')
})

test('ao wait --events 连接断开时退出非 0 并输出诊断', {timeout:60000}, async t => {
  const io = await fakeService(t, (request, socket) => {
    if (request.method !== 'events.wait') return false
    socket.destroy()
    return true
  })
  const waiting = spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'wait', '--events', 'never.type', '--seconds', '5',
      '--project', io.root],
    {cwd:io.root, env:io.env, windowsHide:true, stdio:['ignore', 'pipe', 'pipe']})
  let stderr = ''
  waiting.stderr?.on('data', chunk => {stderr += String(chunk)})
  const [code] = await once(waiting, 'close')
  assert.notEqual(code, 0)
  assert.match(stderr, /连接|调度服务|ECONN|EPIPE/)
})

test('ao task 事件分页触及 400 页上限时显式标记 eventsTruncated', {timeout:120000}, async t => {
  const io = await fixture(t)
  const task = await io.json('create', '--title', '分页上限', '--prompt', 'fixture', '--accept', 'fixture')
  const at = new Date().toISOString()
  const db = openDatabase(io.root)
  try {
    const insert = db.prepare('INSERT INTO events(at,taskId,runId,type,message,data) VALUES(?,?,?,?,?,?)')
    db.exec('BEGIN')
    try {
      for (let index = 0; index < 500 * 400 + 1; index += 1)
        insert.run(at, task.id, null, 'activity', '噪音活动 ' + index, '{}')
      insert.run(at, task.id, null, 'task.review', '分页上限后的关键事件', '{}')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {db.close()}
  const output = await exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'task', task.id, '--json', '--project', io.root],
    {cwd:io.root, env:io.env, windowsHide:true, timeout:120000, maxBuffer:20 * 1024 * 1024})
  const view = JSON.parse(output.stdout)
  assert.equal(view.eventsTruncated, true)
  assert.ok(view.events.length > 0)
  assert.ok(view.events.some((event: any) => event.type === 'task.review' && event.message === '分页上限后的关键事件'))
  const human = (await io.command('task', task.id)).stdout
  assert.ok(human.includes('事件已截断'))
})

test('GA-UX project-init 在人工入口显式初始化空目录，禁止原生会话，并提示 PowerShell JSON 用法', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ao-init-'))
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:12, retryDelay:100}))
  const env = {...projectEnv(), HOME:root, USERPROFILE:root, XDG_CONFIG_HOME:root}
  const run = (args:string[], overrides = {}) => exec(process.execPath,
    ['--disable-warning=ExperimentalWarning',cli,...args,'--project',root],
    {cwd:root,env:{...env,...overrides},windowsHide:true,timeout:30000})
  const help = (await run(['help'])).stdout
  assert.match(help,/project-init .*--allow-empty-dir.*--initial-commit/)
  assert.match(help,/ao rpc .*--stdin/)
  const init = ['project-init','--allow-empty-dir','--initial-commit']
  await assert.rejects(run(init,{CODEX_THREAD_ID:'fixture'}), /人工终端/)
  await assert.rejects(run(['project-init']), /已存在/)
  assert.deepEqual(readdirSync(root),[])
  assert.equal(JSON.parse((await run(init)).stdout).kind,'new')
  assert.equal(JSON.parse((await run(['publication-status'])).stdout).state,'new')
  assert.equal(git(root,['log','-1','--format=%an <%ae>']),'BatonOps Init <init@localhost>')
  assert.equal(existsSync(path.join(root,'.gitconfig')),false)
  assert.equal(git(root,['config','--local','--list']).includes('user.'),false)
  await assert.rejects(run(['rpc','snapshot','--json','{invalid}']), /PowerShell.*--stdin.*--file/)
})

test('GA-UX create 支持 --prompt-file / --accept-file 保留换行，缺失 --project 的非仓目录给出 PowerShell 截断提示', async t => {
  const nonGit = await mkdtemp(path.join(tmpdir(), 'ao-nongit-'))
  t.after(() => rm(nonGit, {recursive:true, force:true, maxRetries:12, retryDelay:100}))
  await assert.rejects(exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'create', '--title', 't'],
    {cwd:nonGit, env:projectEnv(), windowsHide:true, timeout:30000}), /PowerShell.*--prompt-file/)
  const io = await fixture(t)
  const promptFile = path.join(nonGit, 'prompt.md')
  const acceptFile = path.join(nonGit, 'accept.md')
  await writeFile(promptFile, '第一行说明\n第二行保留换行', 'utf8')
  await writeFile(acceptFile, '1. 断言一\n2. 断言二', 'utf8')
  await assert.rejects(io.command('create', '--title', '冲突', '--prompt', 'a', '--prompt-file', promptFile), /只使用 --prompt 或 --prompt-file/)
  const created = await io.json('create', '--title', '多行工单', '--prompt-file', promptFile, '--accept-file', acceptFile)
  assert.equal(created.prompt, '第一行说明\n第二行保留换行')
  assert.equal(created.acceptance, '1. 断言一\n2. 断言二')
})

test('主控 CLI 选择模式并独立设置、读回和解除合入限制',async t=>{
  const {json}=await fixture(t)
  const task=await json('create','--title','gate','--prompt','test','--accept','ok','--delivery-mode','fast','--hold-merge','等我验收')
  assert.equal(task.deliveryMode,'fast')
  assert.equal((await json('edit',task.id,'--revision',String(task.revision),'--delivery-mode','strict')).deliveryMode,'strict')
  const gate=(...args:string[])=>json('merge-gate',task.id,...args)
  assert.equal((await gate()).reason,'等我验收')
  assert.equal((await gate('--manual-acceptance','on')).mergeHold,true)
  assert.equal((await gate('--release-merge')).automatic,false)
  assert.equal((await gate('--manual-acceptance','off')).automatic,true)
  assert.equal((await gate('--hold-merge','先别合')).mergeHold,true)
  assert.equal((await gate()).automatic,false)
})
