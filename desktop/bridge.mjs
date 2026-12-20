import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { inspectProjectGit, resolveProjectRoot } from '../src/transport.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { lstat, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedOperationId, checkedRevision, checkedTarget, isViewRead, projectCommand } from './project-commands.mjs'

export function projectPath(argv, cwd) {
  return resolve(cwd, argv.find(arg => arg.startsWith('--project='))?.slice(10) || '.')
}

const commands = new Map(Object.entries({
  snapshot: [], 'plugins.refresh': [], 'plugins.set': ['id','enabled'], 'shutdown.cancel': [],
  'task.create': ['title', 'prompt', 'acceptance', 'profileId'],
  'task.dispatch': ['id', 'profileId', 'expectedRevision', 'expectedRunId'], 'task.cancel': ['id', 'expectedRunId', 'expectedRevision'], 'task.review': ['id', 'expectedRunId', 'expectedRevision', 'requestId', 'operationContract'],
  'task.changes': ['id', 'message', 'expectedRunId', 'expectedRevision'], 'task.steer': ['id', 'text', 'expectedRunId', 'expectedRevision'],
  'task.resume': ['id', 'fromRunId', 'text', 'expectedRunId', 'expectedRevision'],
  'task.accept': ['id', 'summary', 'revision', 'expectedRunId', 'expectedRevision', 'requestId', 'operationContract'],
  'run.history': ['id'], 'run.historyAction': ['id','action'], 'run.sync':['id'],
  'run.followNative':['id','expectedRevision'],
  'project.settings': ['defaultProfileId','concurrency','permissionMode'],
  'run.answer': ['id', 'requestId', 'value'],
  'project.bind': ['threadId', 'harness', 'expectedBindingRevision', 'expectedControlRevision', 'requestId']
}))

export function checkedCommand(method, params = {}) {
  if (isViewRead(method)) return projectCommand(method,params)
  if(params && typeof params==='object' && !Array.isArray(params)) {
    const project=projectCommand(method,params)
    if(project!==undefined) return project
  }
  const fields = commands.get(method)
  if (!fields || !params || Array.isArray(params) || typeof params !== 'object') throw Error('无效操作')
  const out = {}
  for (const key of fields) {
    const v = params[key]
    if (method === 'task.create' && key==='profileId' && v == null) continue
    if (method === 'task.dispatch' && ['profileId', 'expectedRevision'].includes(key) && v == null) continue
    if (method === 'task.resume' && key === 'text' && (v == null || (typeof v === 'string' && !v.trim()))) continue
    if ((method.startsWith('task.') && ['expectedRevision','expectedRunId'].includes(key)) ||
        (method === 'project.bind' && ['expectedControlRevision','requestId'].includes(key))) {
      if (!Object.hasOwn(params,key)) continue
    }
    if (['task.review','task.accept'].includes(method) && ['requestId','operationContract'].includes(key)) {
      if (!Object.hasOwn(params,key)) continue
      if (key==='requestId') out[key]=checkedOperationId(v)
      else if (v===1 && out.requestId) out[key]=v
      else throw Error('缺少有效操作 ID')
    } else if (['expectedBindingRevision','expectedControlRevision'].includes(key)) out[key] = checkedRevision(key,v)
    else if (key === 'expectedRunId') out[key] = checkedTarget(key,v,true)
    else if (method === 'project.bind' && ['threadId','harness','requestId'].includes(key)) out[key] = checkedTarget(key,v)
    else if (key === 'enabled') {
      if (typeof v !== 'boolean') throw Error('插件开关值无效')
      out[key] = v
    } else if (key === 'concurrency') {
      if (!Number.isInteger(v) || v<1 || v>8) throw Error('并发数须为 1 至 8')
      out[key] = v
    } else if (['revision', 'requestId', 'expectedRevision'].includes(key) && Number.isSafeInteger(v)) out[key] = v
    else if (key === 'expectedRevision') throw Error('请填写有效的 expectedRevision')
    else if (typeof v === 'string' && v.trim()) out[key] = v
    else throw Error('请填写有效的 ' + key)
  }
  if (method === 'task.create' && params.dependencies !== undefined) {
    if (!Array.isArray(params.dependencies) || !params.dependencies.every(x => typeof x === 'string' && x)) throw Error('无效依赖')
    out.dependencies = [...new Set(params.dependencies)]
  }
  return out
}

export function nativeThread(link, sessionId, adapter) {
  if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId)) return null
  if (adapter != null && !['codex','opencodex'].includes(adapter)) return null
  const expected = 'codex://threads/' + sessionId
  return link === expected || (link == null && ['codex','opencodex'].includes(adapter)) ? expected : null
}

// Only explicit response fields cross into the page. Drop structured credentials and
// mask common credential forms in free-form worker output and review text.
export function cleanText(s) {
  return s.replace(/(:\/\/)[^\s/\\?#<>"\x60]+@/g, '$1[已隐藏]@')
    .replace(/((?<![\w-])(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key)[ \t]*:[ \t]*)(?!\s|\[已隐藏\])[^\r\n]+/gi, '$1[已隐藏]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|$)/gi, '[已隐藏]')
    .replace(/(\bBearer\s+)[^\s"',]+/gi, '$1[已隐藏]')
    .replace(/(["']?(?:[\w.-]*(?:api[_-]?key|token|password|secret|credential|private[_-]?key))["']?\s*[:=]\s*)(?!\s|\[已隐藏\])(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)|[^\s,;&}\]]+)/gi, '$1[已隐藏]')
    .replace(/((?:^|\s)--(?:api[-_]?key|[\w-]*token|password|[\w-]*secret)(?:=|\s+))(?!\s|\[已隐藏\])(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{15,}|github_pat_[\w]{15,})/g, '[已隐藏]')
}
function clean(value) {
  if (typeof value === 'string') return cleanText(value)
  if (Array.isArray(value)) return value.map(clean)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['__proto__','constructor','prototype'].includes(key) && cleanText(key) === key &&
      !/secret|credential|password|api.?key|authorization|cookie|privatekey|(?:access|refresh|auth|bearer|session)token|token$/.test(key.toLowerCase().replace(/[^a-z0-9]/g,'')))
    .map(([k,v]) => [k, clean(v)]))
  return value
}
function pick(obj, keys) {
  return Object.fromEntries(keys.split(' ').filter(k => obj?.[k] !== undefined).map(k => [k, clean(obj[k])]))
}
export function viewSnapshot(raw) {
  if (!raw?.project || !Array.isArray(raw.tasks)) throw Error('核心返回的项目快照无效')
  const rows = (name, fields) => (raw[name] ?? []).map(x => pick(x, fields))
  function runLink(run) {
    const adapter = run.adapter ?? run.profile?.adapter
    if (raw.plugins?.some(plugin => plugin.id === adapter && plugin.enabled === false)) return null
    const link = nativeThread(run.nativeUrl ?? run.nativeLink,run.sessionId,adapter)
    return link && cleanText(link) === link ? link : null
  }
  const binding = raw.project.supervisor
  const supervisorConflict = raw.project.supervisorConflict ?? raw.project.supervisorMigrationConflict ?? null
  const supervisor = typeof binding === 'string'
    ? (supervisorConflict
      ? {threadId:cleanText(binding),revision:0} : cleanText(binding)) :
    binding ? pick(binding, 'threadId harness boundAt revision taskId runId source') : null
  if (supervisor && typeof supervisor === 'object') {
    const target = boundSupervisorTarget(raw)
    supervisor.nativeLink = target?.kind === 'url' ? cleanText(target.url) : null
    supervisor.canOpen = !!target
  }
  return {
    project: {...pick(raw.project, 'name path serviceVersion draining pendingDrain permissionMode concurrency defaultProfileId drainDeadline drainTimedOut policy supervisorWake supervisorControlRevision'), supervisor,supervisorConflict:clean(supervisorConflict)},
    milestones:raw.milestones?pick(raw.milestones,'path stages groups currentId counts updatedAt'):null,
    lastAcceptance:raw.lastAcceptance?{...pick(raw.lastAcceptance,'at type taskId kind decision roleId'),
      ...(raw.lastAcceptance.historicalOnly===true?{historicalOnly:true}:{})}:null,
    tasks: rows('tasks', 'id title prompt acceptance status profileId dependencies updatedAt revision priority parentId workflow kind sourceTaskId followRunId handoff cost'),
    runs: (raw.runs ?? []).map(r => ({
      ...pick(r, 'id taskId attemptId status adapter sessionId cwd workdir branch base target isolation isolationSource isolationReason isolationBase result error startedAt updatedAt live nativeTeamTasks reportedModel'),
      ...(r.activity ? {activity:pick(r.activity,'message at')} : {}),
      ...(Array.isArray(r.pendingRequests) ? {pendingRequests:r.pendingRequests.map(viewRequest)} : {}),
      nativeLink: runLink(r),
      profile: r.profile ? pick(r.profile, 'id name adapter model effort permissionMode approvalsReviewer isolation revision role roleId timeoutMs maxConcurrency workdir') : null
    })),
    events: (raw.events ?? []).map(e => ({...pick(e, 'seq taskId runId type message at'), data: {...viewRequest(e.data),
      ...(e.type==='task.accepted'&&e.data?.historicalOnly===true?{historicalOnly:true}:{}),...pick(e.data,
      'resolvedRequestId nativeTeamTask nativeTeamMode inputTokens outputTokens totalTokens cachedInputTokens reasoningOutputTokens amount cost currency remaining resetAt source plugin code')}})),
    profiles: rows('profiles', 'id name adapter model effort permissionMode approvalsReviewer isolation roleId workdir revision'),
    modules: rows('modules','id title kind core editable enabled state status description profileId prompt trigger revision'),
    plugins: rows('plugins', 'id title available enabled message version capabilities diagnostics'),
    usage: clean(raw.usage ?? {}), quota: clean(raw.quota ?? {}),
    bridge: raw.bridge ? {
      ...pick(raw.bridge, 'version observedAt capabilities health cost warnings message'),
      balance: raw.bridge.balance ? pick(raw.bridge.balance, 'amount currency source fetchedAt') : null
    } : null,
    diagnostics: clean(raw.diagnostics ?? [])
  }
}

export function boundSupervisorTarget(snapshot) {
  if (snapshot?.project?.supervisorConflict ?? snapshot?.project?.supervisorMigrationConflict) return null
  const binding = snapshot?.project?.supervisor
  const sessionId = typeof binding === 'string' ? binding : binding?.threadId
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null
  const run = binding?.source !== 'external' && binding?.runId && snapshot.runs?.find(row => row.id === binding.runId &&
    row.taskId === binding.taskId && row.sessionId === sessionId)
  const adapter = run?.adapter ?? run?.profile?.adapter ?? binding?.harness
  const url = nativeThread(binding?.nativeLink,sessionId,adapter)
  if (url) return {kind:'url',url,sessionId}
  if (run) return {kind:'run',runId:run.id}
  return {kind:'copy',sessionId}
}

const outcomeCommands = new Set(['supervisor.start','supervisor.stop','supervisor.resume','project.bind',
  'task.cancel','task.steer','task.changes','task.pause','task.dispatch','task.resume','task.verify','task.accept'])
const commandResults = new Set(['quality.preflight','advisor.state','advisor.create','advisor.answer','worktree.inventory',
  'watchdog.state','presets.state','presets.save','profile.adoptGlobal','docs.list','docs.read','docs.request','docs.settings',
  'module.save','task.details','task.update','profiles.state','routing.recommend','supervisor.open',
  'task.handoffPreview','task.handoff','task.handoffCancel','workflow.view','workflow.retry','assurance.state','assurance.request',
  'assurance.retry','quota.claim','cost.budget.state','cost.budget.save','supervisor.wake.state','supervisor.wake.save'])

function supervisorStateView(result) {
  const view = clean(result)
  // These are RPC selectors. Displaying them still goes through safeText.
  const selectors = (row, raw, keys) => {
    if (!row || !raw) return
    for (const key of keys) if (typeof raw[key] === 'string') row[key] = raw[key]
  }
  selectors(view?.current,result?.current,['id','taskId','runId','nativeSessionId','sessionId'])
  const nativeSelectors = ['targetKey','runId','sessionId']
  selectors(view?.current?.native,result?.current?.native,nativeSelectors)
  view?.history?.forEach((row,i) => {
    selectors(row,result.history[i],['id'])
    selectors(row?.native,result.history[i]?.native,nativeSelectors)
  })
  view?.profiles?.forEach((row,i) => selectors(row,result.profiles[i],['id']))
  return view
}

export function viewCommand(method, result, {desktopVersion} = {}) {
  if (method === 'snapshot') {
    const view = viewSnapshot(result)
    if (desktopVersion) view.project.desktopVersion = desktopVersion
    return view
  }
  if(method==='operation.status') return clean(pick(result,'requestId method taskId state reason'))
  if (isViewRead(method)) {
    const view = clean(result)
    // Narrow reads preserve the original envelope, not the full snapshot whitelist.
    for (const acceptance of [view?.lastAcceptance, view?.meta?.lastAcceptance, view?.summary?.lastAcceptance]) {
      if (acceptance && typeof acceptance === 'object' && acceptance.historicalOnly !== true) delete acceptance.historicalOnly
    }
    const project = method === 'snapshot.summary' ? view?.project :
      method === 'snapshot.delta' ? (view?.summary?.project ?? view?.meta?.project) : undefined
    if (desktopVersion && project) project.desktopVersion = desktopVersion
    return view
  }
  if (method === 'task.review') return result?.stale===true?{stale:true}:
    {diff:cleanText(String(result?.diff ?? '')), revision:result?.revision,runId:result?.runId,
      taskRevision:result?.taskRevision,...(result?.truncated===true?{truncated:true}:{})}
  if (method === 'supervisor.state') return supervisorStateView(result)
  if (outcomeCommands.has(method) && (method.startsWith('supervisor.') ||
      result?.stale === true || result?.busy === true || result?.replay === true || typeof result?.applied === 'boolean')) {
    return {...pick(result,'outcome applied stale busy replay reason supersededAfterCommit'),
      ...(result?.request ? {request:pick(result.request,'requestId action reason sessionId taskId runId currentSessionId currentTaskId currentRunId currentBindingRevision currentControlRevision expectedSessionId expectedTaskId expectedRunId expectedBindingRevision expectedControlRevision recordedBindingRevision recordedControlRevision')} : {})}
  }
  if (commandResults.has(method)) {
    return JSON.parse(JSON.stringify(result,(_key,value)=>typeof value==='string'?cleanText(value):value))
  }
  return true
}
function viewRequest(req) {
  const fields = 'tool command path reason cwd preview'
  return {...pick(req, 'id requestId question options decisions answerable expired ' + fields),
    ...(req?.request ? {request:pick(req.request,fields)} : {})}
}
export function projectClient(project, loadTransport) {
  let ready
  async function transport() {
    ready ??= (async () => {
      const client = (await loadTransport()).bindProject(project)
      await client.ensureServer()
      return client
    })().catch(error => { ready = undefined; throw error })
    return ready
  }
  return {
    async call(method, params, timeout) {
      const api = await transport()
      return api.call(method, params, timeout)
    }
  }
}

// A disconnected or older server cannot confirm successful completion.
export function drainComplete(status) {
  return status?.draining === true && status.active === 0 && Array.isArray(status.pending) && status.pending.length === 0
}

// Check the core's terminal acknowledgment during the short interval before it
// closes its local endpoint. Ordinary dashboard snapshots run on a separate timer.
export class CloseMonitor {
  constructor(call, finished) {
    this.call = call
    this.finished = finished
    this.generation = 0
    this.mode = null
  }
  clear() {
    this.generation++
    clearTimeout(this.timer)
    this.mode = null
  }
  observe(status, generation) {
    if (generation !== this.generation) return
    if (drainComplete(status)) { this.clear(); this.finished(); return }
    if (status?.draining === false) { this.clear(); return }
    this.timer = setTimeout(async () => {
      let next
      try { next = await this.call('ping', {}, 1500) } catch { /* keep the window for recovery */ }
      this.observe(next, generation)
    }, 180)
  }
  async begin(mode) {
    const previous = this.mode
    this.clear()
    this.mode = mode
    const generation = this.generation
    try { this.observe(await this.call('shutdown',{mode},60000),generation) }
    catch (error) {
      if (this.generation === generation) {
        this.mode = previous
        if (previous) this.observe(undefined,generation)
      }
      throw error
    }
  }
  async cancel() {
    const previous = this.mode
    this.clear()
    const generation = this.generation
    try { await this.call('shutdown.cancel',{}) }
    catch (error) {
      if (this.generation === generation && previous) { this.mode = previous; this.observe(undefined,generation) }
      throw error
    }
  }
}


// Project-shell support. Preflight never starts a project service or reads its DB.
const projectKey = path => process.platform === 'win32' ? path.toLowerCase() : path
const profileId = /^[a-z0-9][a-z0-9_-]{0,80}$/i
const roles = ['supervisor', 'worker', 'review']
const onboardingKeys = [...roles, 'docsEnabled']
const supervisorDefaultRule = 'baton-onboarding-supervisor'
const recentMax = 16
const readOptional = async path => {
  try { return await lstat(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

// Only the main process retains this identity. A preflight result on its own
// describes a directory, not permission to initialize it.
export function emptyInitIdentity(rawPath) {
  try {
    if (!isAbsolute(rawPath)) return null
    const before = lstatSync(rawPath,{bigint:true})
    if (!before.isDirectory() || before.isSymbolicLink() || !before.ino) return null
    const realPath = realpathSync(rawPath)
    if (projectKey(realPath) !== projectKey(resolve(rawPath)) || readdirSync(realPath).length) return null
    // Mirror initializePublication: reject worktrees, bare repositories and
    // inaccessible metadata even when Git discovery would stop early.
    const present = file => !!lstatSync(file,{throwIfNoEntry:false})
    for (let p=dirname(realPath); ; p=dirname(p)) {
      if (present(join(p,'.git')) ||
          ['HEAD','objects','refs'].every(name=>present(join(p,name)))) return null
      if (dirname(p)===p) break
    }
    const {dev,ino} = lstatSync(rawPath,{bigint:true})
    if (dev!==before.dev || ino!==before.ino) return null
    return {rawPath,realPath,dev,ino}
  } catch { return null }
}

export async function projectPreflight(input, toolDir) {
  if (typeof input !== 'string' || !isAbsolute(input) || /[\u0000-\u001f]/.test(input) || input.length > 32767) {
    throw Error('无效的本地项目目录')
  }
  const requested = resolve(input)
  const result = {path:requested, name:basename(requested), validDir:false, isGit:false, hasAo:false,
    sameAsTool:false, branch:null, status:'unavailable',repoState:'non-git',
    capabilities:{canRead:false,canDispatch:false,canPublish:false}}
  try {
    result.path = await realpath(requested)
    result.name = basename(result.path)
    if (!(await stat(result.path)).isDirectory()) return result
    result.validDir = true
  } catch { return result }
  try {
    const root = await resolveProjectRoot(result.path)
    // Surface the normalized project root explicitly before creating or switching a workspace.
    result.path = root
    result.name = basename(root)
    result.sameAsTool = projectKey(root) === projectKey(toolDir)
    const ao = await readOptional(join(root,'.ao'))
    if (ao && (!ao.isDirectory() || ao.isSymbolicLink() ||
        projectKey(await realpath(join(root,'.ao'))) !== projectKey(join(root,'.ao')))) {
      result.status = 'unsafe-ao'
      return result
    }
    result.hasAo = !!ao
    // isGit also gates entry in main.cjs. Keep it false until HEAD is known safe.
    result.repoState = result.status = 'corrupt-ref'
    const inspect = (...args) => inspectProjectGit(root,args)
    async function verifyCommit() {
      const verify = ['rev-parse','--verify','--quiet','HEAD^{commit}']
      try { return await inspect('--no-lazy-fetch',...verify) }
      catch (error) {
        // Pre-2.45 Git has no --no-lazy-fetch. Only fall back in an ordinary
        // local repository; a partial clone must not fetch a missing object.
        if (error.code!==129 && !/unknown option.*no-lazy-fetch/i.test(error.stderr ?? '')) throw error
        const partial = await inspect('config','--name-only','--get-regexp','^(extensions[.]partialclone|remote[.].*[.]promisor)$').catch(e=>{
          if (e.code!==1) throw e
          return ''
        })
        if (partial) throw error
        return inspect(...verify)
      }
    }
    const absent = e => {
      if (e.code !== 1) throw e
      return null
    }
    // Avoid serial process startup on Windows, including second-instance opens.
    const [ref,commit] = await Promise.all([
      inspect('symbolic-ref','--quiet','HEAD').catch(absent),
      verifyCommit().catch(absent)
    ])
    if (ref && !ref.startsWith('refs/heads/')) return result
    if (!commit) {
      if (!ref) return result
      // Only a genuinely missing branch qualifies. A broken ref/object is not unborn.
      // Check only the named branch: an orphan can coexist with other refs.
      // --git-path resolves linked worktrees; malformed loose refs are not absent.
      const [oid,refPath,valid] = await Promise.all([
        inspect('rev-parse','--verify','--quiet',ref).catch(absent),
        inspect('rev-parse','--git-path',ref),
        inspect('check-ref-format',ref).then(()=>true,absent)
      ])
      if (!valid || oid || !refPath || await readOptional(resolve(root,refPath))) return result
    }
    result.branch = ref ? ref.slice('refs/heads/'.length) : await inspect('rev-parse','--short','HEAD')
    result.repoState = !commit ? 'unborn-head' : ref ? 'ready' : 'detached-head'
    result.capabilities = {canRead:true,canDispatch:!!commit && !!ref,canPublish:!!commit && !!ref}
    result.isGit = true
    result.status = 'ready'
    return result
  } catch (error) {
    if (error.killed || error.code!==128 || !/not a git repository|not a valid|bad (?:object|ref)|invalid (?:object|ref)|broken ref/i.test(error.stderr ?? '')) {
      result.repoState = result.status = 'unknown-git'
      return result
    }
    if (result.repoState === 'corrupt-ref') return result
    if (await readOptional(join(result.path,'.git')).catch(()=>null)) {
      result.repoState = result.status = 'corrupt-ref'
      return result
    }
    result.status = 'non-git'
    const entries = await readdir(result.path).catch(() => null)
    const rawStat = await readOptional(requested).catch(() => null)
    result.canInitEmpty = Array.isArray(entries) && entries.length === 0 &&
      !!rawStat && rawStat.isDirectory() && !rawStat.isSymbolicLink() &&
      projectKey(result.path) === projectKey(requested)
    return result
  }
}

function validRecent(row) {
  return row && typeof row.path === 'string' && row.path.length <= 32767 && isAbsolute(row.path) &&
    !/[\u0000-\u001f]/.test(row.path) && typeof row.lastOpened === 'string' && !Number.isNaN(Date.parse(row.lastOpened))
}
export function recentProjectId(path) {
  return createHash('sha256').update(path).digest('hex')
}
const recentBytes = 131072
const recentLockBytes = 512
const recentLockProtocol = 'baton-recent-projects-v1'
const recentStaleMs = 15000
const recentWaitMs = 5000

function recentError(code, message) {
  return Object.assign(new Error(message), {code})
}

async function recentStat(file) {
  try { return await lstat(file, {bigint:true}) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

function sameRecentStamp(a, b) {
  return a === null || b === null ? a === b :
    a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function readRecentJson(file, limit) {
  const stamp = await recentStat(file)
  if (!stamp) return null // Only the initial lstat's ENOENT means the file is absent.
  if (!stamp.isFile() || stamp.isSymbolicLink() || stamp.size > BigInt(limit)) {
    throw recentError('RECENT_PROJECTS_INVALID', '最近项目文件不是有效的普通文件，或超过大小上限；已保留原文件')
  }
  const {O_RDONLY, O_NOFOLLOW, O_NONBLOCK} = constants
  const handle = await open(file, process.platform === 'win32' ? O_RDONLY : O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    if (!sameRecentStamp(stamp, await handle.stat({bigint:true}))) {
      throw recentError('RECENT_PROJECTS_CHANGED', '读取期间最近项目文件已变化，请重试')
    }
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const {bytesRead} = await handle.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > limit || !sameRecentStamp(stamp, await handle.stat({bigint:true}))) {
      throw recentError('RECENT_PROJECTS_CHANGED', '读取期间最近项目文件已变化，请重试')
    }
    let value
    try { value = JSON.parse(new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(buffer.subarray(0, length))) }
    catch { throw recentError('RECENT_PROJECTS_INVALID', '最近项目文件 JSON 已损坏；已保留原文件') }
    return {stamp,value}
  } finally {
    await handle.close()
  }
}

async function recentLockState(file) {
  const state = await readRecentJson(file, recentLockBytes)
  if (!state) return null
  const lock = state.value
  if (!lock || typeof lock !== 'object' || Array.isArray(lock) || Object.keys(lock).length !== 4 ||
      lock.protocol !== recentLockProtocol || typeof lock.token !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(lock.token) ||
      !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || lock.pid > 0x7fffffff ||
      !Number.isSafeInteger(lock.createdAt) || lock.createdAt <= 0) {
    throw recentError('RECENT_PROJECTS_INVALID', '最近项目锁协议未知；已保留锁文件')
  }
  return state
}

async function createRecentLock(file) {
  const token = randomUUID()
  const handle = await retryRecentFs(() => open(file, 'wx', 0o600))
  try {
    await handle.writeFile(JSON.stringify({protocol:recentLockProtocol, token, pid:process.pid, createdAt:Date.now()}))
  } finally {
    await handle.close()
  }
  return token
}

async function retryRecentFs(fn) {
  for (let i = 0; ; i++) {
    try { return await fn() }
    catch (error) {
      if (process.platform !== 'win32' || i === 4 || !['EPERM','EACCES','EBUSY'].includes(error?.code)) throw error
      await delay(20 * (i + 1))
    }
  }
}

async function releaseRecentLock(file, token) {
  await retryRecentFs(async () => {
    let state
    try { state = await recentLockState(file) }
    catch (error) {
      // Never remove a lock with unknown ownership, even if it replaced ours.
      if (['ENOENT','RECENT_PROJECTS_INVALID','RECENT_PROJECTS_CHANGED'].includes(error?.code)) return
      throw error
    }
    if (state?.value.token === token) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  })
}

function staleRecentLock(state) {
  if (!state || Date.now() - Math.max(state.value.createdAt, Number(state.stamp.mtimeMs)) < recentStaleMs) return false
  // A live/reused PID or an uncertain liveness check can never justify unlinking.
  try { process.kill(state.value.pid, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

async function tryCreateRecentLock(file) {
  try { return await createRecentLock(file) }
  catch (error) {
    // An existing directory can yield EACCES rather than EEXIST on Windows.
    if (error.code !== 'EEXIST' && !(['EISDIR','EPERM','EACCES'].includes(error.code) &&
        await recentStat(file).catch(() => null))) throw error
    return null
  }
}

async function sameStaleRecentLock(file, observed) {
  const current = await recentLockState(file).catch(() => null)
  return current?.value.token === observed.value.token &&
    sameRecentStamp(current.stamp, observed.stamp) && staleRecentLock(current)
}

async function retireRecentLock(file, observed) {
  if (await sameStaleRecentLock(file, observed)) {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

async function acquireRecentRecovery(file) {
  const root = file + '.reclaim'
  const abandoned = []
  const seen = new Set()
  let guard = root
  for (let depth = 0; depth < 8 && !seen.has(guard); depth++) {
    const token = await tryCreateRecentLock(guard)
    if (token) return {guard,token,abandoned}
    const observed = await recentLockState(guard).catch(() => null)
    if (!staleRecentLock(observed)) return null
    // Never remove a dead guard just to acquire it: contenders instead
    // serialize on one successor of that exact generation.
    abandoned.push([guard,observed])
    seen.add(guard)
    guard = root + '.' + observed.value.token
  }
  return null
}

async function reclaimRecentLock(file, observed) {
  const recovery = await acquireRecentRecovery(file)
  if (!recovery) return
  const {guard,token,abandoned} = recovery
  try {
    // A waiter may have started down an obsolete chain while its predecessor
    // removed it. Recheck the ancestry before touching the primary lock.
    for (const [path, earlier] of abandoned) {
      if (!await sameStaleRecentLock(path, earlier)) return
    }
    await retryRecentFs(() => retireRecentLock(file, observed))
    // No primary removal follows this cleanup. Start with the root so a new
    // recovery never has to follow a branch we are about to retire.
    for (const [path, earlier] of abandoned) {
      await retryRecentFs(() => retireRecentLock(path, earlier))
    }
  } finally {
    await releaseRecentLock(guard, token)
  }
}

async function acquireRecentLock(file) {
  const deadline = performance.now() + recentWaitMs
  for (;;) {
    const token = await tryCreateRecentLock(file)
    if (token) return token
    const state = await recentLockState(file).catch(() => null)
    if (staleRecentLock(state)) await reclaimRecentLock(file, state)
    if (performance.now() >= deadline) {
      throw recentError('RECENT_PROJECTS_LOCK_TIMEOUT', '最近项目文件锁繁忙或无法识别，未写入；请稍后重试')
    }
    await delay(35)
  }
}

export class RecentProjects {
  #tail = Promise.resolve()
  constructor(file, legacyFile = null) {
    this.file = file
    this.legacyFile = typeof legacyFile === 'string' && legacyFile && projectKey(legacyFile) !== projectKey(file) ? legacyFile : null
  }
  async #readState(strictRows = false) {
    const primary = await readRecentJson(this.file, recentBytes)
    const stamps = [[this.file, primary?.stamp ?? null]]
    let state = primary
    if (!state && this.legacyFile) {
      state = await readRecentJson(this.legacyFile, recentBytes)
      stamps.push([this.legacyFile, state?.stamp ?? null])
    }
    if (!state) return {data:{completed:false, projects:[]}, stamps}

    const raw = state.value
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        (Object.hasOwn(raw, 'completed') && typeof raw.completed !== 'boolean') ||
        (Object.hasOwn(raw, 'projects') && !Array.isArray(raw.projects))) {
      throw recentError('RECENT_PROJECTS_INVALID', '最近项目文件格式无效；已保留原文件')
    }
    if (strictRows && raw.projects?.some(row => !validRecent(row) ||
        (Object.hasOwn(row, 'name') && typeof row.name !== 'string') ||
        (Object.hasOwn(row, 'branch') && row.branch !== null && typeof row.branch !== 'string') ||
        (Object.hasOwn(row, 'hasAo') && typeof row.hasAo !== 'boolean'))) {
      throw recentError('RECENT_PROJECTS_INVALID', '最近项目历史记录格式无效；已保留原文件')
    }
    const known = new Set()
    const projects = (raw.projects ?? []).filter(row => {
      if (!validRecent(row) || known.has(recentProjectId(row.path))) return false
      known.add(recentProjectId(row.path))
      return true
    }).slice(0,recentMax).map(row => ({path:row.path,name:basename(row.path),lastOpened:row.lastOpened,
      branch:typeof row.branch === 'string' ? row.branch.slice(0,160) : null, hasAo:row.hasAo === true}))
    return {data:{completed:raw.completed === true, projects}, stamps}
  }
  async read() {
    try { return (await this.#readState()).data }
    catch { return {completed:false, projects:[]} } // Startup is tolerant; update is not.
  }
  update(fn) {
    const next = this.#tail.then(async () => {
      const lock = this.file+'.lock'
      const token = await acquireRecentLock(lock)
      const tmp = this.file+'.'+randomUUID()+'.tmp'
      let created = false
      try {
        const {data, stamps} = await this.#readState(true)
        const result = await fn(data)
        const contents = JSON.stringify(data)+'\n'
        if (Buffer.byteLength(contents) > recentBytes) {
          throw recentError('RECENT_PROJECTS_INVALID', '最近项目数据超过大小上限；已保留原文件')
        }
        const output = await open(tmp, 'wx', 0o600)
        created = true
        try { await output.writeFile(contents) } finally { await output.close() }
        await retryRecentFs(async () => {
          const ownership = await recentLockState(lock)
          if (ownership?.value.token !== token) {
            throw recentError('RECENT_PROJECTS_LOCK_LOST', '最近项目锁已变化，未写入')
          }
          for (const [file, stamp] of stamps) {
            if (!sameRecentStamp(stamp, await recentStat(file))) {
              throw recentError('RECENT_PROJECTS_CHANGED', '最近项目文件已变化，未写入；请重试')
            }
          }
          await rename(tmp,this.file)
          created = false
        })
        return result
      } finally {
        try {
          if (created) await retryRecentFs(() => unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error }))
        } finally { await releaseRecentLock(lock, token) }
      }
    })
    this.#tail = next.catch(() => {})
    return next
  }
  remember(project, complete = false) {
    return this.update(data => {
      data.completed ||= complete
      const entry = {path:project.path,name:project.name,lastOpened:new Date().toISOString(),
        branch:project.branch,hasAo:project.hasAo}
      data.projects = [entry,...data.projects.filter(row => recentProjectId(row.path) !== recentProjectId(project.path))].slice(0,recentMax)
    })
  }
  remove(id) {
    return this.update(data => {
      const row = data.projects.find(row => recentProjectId(row.path) === id)
      data.projects = data.projects.filter(row => recentProjectId(row.path) !== id)
      return row
    })
  }
  restore(row) {
    if (!validRecent(row)) throw Error('最近项目记录无效')
    return this.update(data => {
      const id = recentProjectId(row.path)
      if (!data.projects.some(p => recentProjectId(p.path) === id)) {
        data.projects = [...data.projects,row].sort((a,b) => b.lastOpened.localeCompare(a.lastOpened)).slice(0,recentMax)
      }
    })
  }
}

export function checkedOnboardingRoles(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || ![Object.prototype,null].includes(Object.getPrototypeOf(input)) ||
      Object.keys(input).some(k=>k!=='profiles' && !onboardingKeys.includes(k))) {
    throw Error('默认角色配置无效')
  }
  const selection = {}
  for (const role of roles) {
    if (!Object.hasOwn(input, role)) continue
    const id = input[role]
    if (id === undefined || id === '') continue
    if (typeof id !== 'string' || id.length>80 || !profileId.test(id)) throw Error('执行配置无效')
    selection[role] = id
  }
  if (Object.hasOwn(input, 'docsEnabled') && input.docsEnabled !== undefined) {
    if (typeof input.docsEnabled !== 'boolean') throw Error('默认角色配置无效')
    selection.docsEnabled = input.docsEnabled
  }
  if (Object.hasOwn(input,'profiles')) {
    if (!Array.isArray(input.profiles) || input.profiles.length>16) throw Error('执行配置草稿最多 16 条')
    const allowed = new Set(['id','name','adapter','model','provider','effort','permissionMode'])
    const ids = new Set()
    selection.profiles = []
    for (const p of input.profiles) {
      if (!p || typeof p!=='object' || Array.isArray(p) || ![Object.prototype,null].includes(Object.getPrototypeOf(p))) throw Error('执行配置草稿无效')
      const draft = {}
      for (const key of Reflect.ownKeys(p)) {
        const value = Object.getOwnPropertyDescriptor(p,key)?.value
        if (!allowed.has(key) || typeof value!=='string' || value.length>160 ||
            /[\x00-\x1f\x7f-\x9f\u2028\u2029\\]|(?:^|\s|:)\/(?=\S)|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+|ao_sup_|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[\w-]+\.[\w-]+\.)/i.test(value)) {
          throw Error('执行配置含非便携字段或无效内容')
        }
        draft[key] = value.trim()
      }
      if (draft.name==='' || !draft.id || draft.id.length>80 || !profileId.test(draft.id) || ids.has(draft.id) || Object.hasOwn(Object.prototype,draft.id) ||
          !draft.adapter || !profileId.test(draft.adapter) || Object.hasOwn(Object.prototype,draft.adapter) ||
          (draft.provider && !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(draft.provider)) ||
          (draft.model && !/^[a-z0-9][a-z0-9._:/-]*$/i.test(draft.model)) ||
          (draft.effort && !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(draft.effort)) ||
          (draft.permissionMode!==undefined && !['read-only','workspace-write'].includes(draft.permissionMode))) {
        throw Error('执行配置草稿无效或 ID 重复')
      }
      ids.add(draft.id)
      selection.profiles.push(draft)
    }
  }
  return selection
}

export async function saveOnboardingRoles(client, input) {
  const selected = checkedOnboardingRoles(input)
  const selectedRoles = roles.filter(role => selected[role] !== undefined)
  const hasDocsChoice = selected.docsEnabled !== undefined
  const drafts = selected.profiles ?? []
  const saves = []
  if (!selectedRoles.length && !hasDocsChoice && !drafts.length) return
  let state = null
  if (selectedRoles.length || drafts.length) {
    state = await client.call('profiles.state',{})
    // A newly started server has no probe cache. Refresh only on explicit entry.
    let plugins = state.plugins ?? []
    if (drafts.some(p=>plugins.some(v=>v.id===p.adapter && v.enabled && v.message==='待检测'))) {
      plugins = await client.call('plugins.refresh',{})
    }
    for (const draft of drafts) {
      if (!plugins.some(p=>p.id===draft.adapter && p.enabled!==false && p.available===true)) throw Error('执行配置适配器不可用')
      const old = state.profiles?.find(p=>p.id===draft.id)
      if (old && (old.adapter!==draft.adapter || (old.approvalsReviewer==='auto_review' && draft.permissionMode==='read-only'))) {
        throw Error('同名配置与现有适配器或审批方式冲突，请更换配置 ID')
      }
      if (!old && !draft.name) throw Error('新建执行配置缺少名称')
      if (old && Object.keys(draft).every(k=>k==='id' || k==='adapter')) continue
      const expectedRevision = old?.revision ?? 0
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision<0) throw Error('执行配置版本无效')
      saves.push({...draft,expectedRevision})
    }
    const available = new Set((state.profiles ?? []).filter(p =>
      state.plugins?.some(plugin => plugin.id === p.adapter && plugin.enabled !== false)).map(p=>p.id))
    for (const draft of drafts) available.add(draft.id)
    if (selectedRoles.some(role=>!available.has(selected[role]))) {
      throw Error('所选项目没有启用相应的执行配置。可保留项目默认，或返回重选。')
    }
  }
  // Read all expected revisions before the first mutation. Existing switches,
  // permissions, triggers, prompts and unrelated routing rules stay unchanged.
  const snapshot = (selected.review || hasDocsChoice) ? await client.call('snapshot',{}) : null
  const review = selected.review ? snapshot?.modules?.find(row=>row.id==='review') : null
  if (selected.review && !Number.isSafeInteger(review?.revision)) throw Error('此项目未提供代码审查配置')
  const docs = hasDocsChoice ? snapshot?.modules?.find(row=>row.id==='docs') : null
  if (hasDocsChoice && !Number.isSafeInteger(docs?.revision)) throw Error('此项目未提供文档角色配置')
  for (const payload of saves) await client.call('profile.save',payload)
  if (state) {
    const original = state.routing?.rules ?? state.rules ?? []
    const previous = original.find(rule=>rule.id===supervisorDefaultRule)
    if ((selected.supervisor && previous?.profileId !== selected.supervisor) ||
        (selected.worker && state.routing?.defaultProfileId !== selected.worker)) {
      const rules = selected.supervisor && previous?.profileId !== selected.supervisor
        ? [...original.filter(rule=>rule.id!==supervisorDefaultRule),{
            id:supervisorDefaultRule,name:'BatonOps · 默认总控',roleId:'supervisor',profileId:selected.supervisor,
            enabled:true,keywords:[],priority:0
          }] : original
      await client.call('routing.save',{rules,expectedRevision:state.routing?.revision ?? 0,
        ...(selected.worker ? {defaultProfileId:selected.worker} : {})})
    }
  }
  if (review && review.profileId !== selected.review) {
    await client.call('module.save',{id:'review',profileId:selected.review,expectedRevision:review.revision})
  }
  if (docs && Boolean(docs.enabled) !== selected.docsEnabled) {
    await client.call('module.save',{id:'docs',enabled:selected.docsEnabled,expectedRevision:docs.revision})
  }
}

export function preferredSupervisor(result, config) {
  const preference = (config.routing?.rules ?? config.rules ?? []).find(rule =>
    rule.id===supervisorDefaultRule && rule.roleId==='supervisor' && rule.enabled !== false)
  if (!preference || !Array.isArray(result?.profiles)) return result
  const preferred = result.profiles.find(p=>p.id===preference.profileId && p.available!==false)
  if (!preferred) return result
  return {...result,profiles:[preferred,...result.profiles.filter(p=>p!==preferred)]}
}
