'use strict'
const { app, BrowserWindow, clipboard, dialog, ipcMain, shell, session } = require('electron')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { mkdirSync, realpathSync } = require('node:fs')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { version: desktopVersion } = require('../package.json')
const { pathToFileURL } = require('node:url')
const page = pathToFileURL(path.join(__dirname, 'index.html')).href
const windows = new Map()
const projects = new Map()
const helpers = import('./bridge.mjs')
const transport = () => import('../src/transport.mjs')
const runFile = promisify(execFile)
const brand = 'BatonOps · 调度'
app.setName('Agent Orchestrator')
// Electron routes new windows to the owner of this profile. Keep checkouts and
// releases independent so a running older shell cannot open the new renderer.
const installPath = realpathSync(__dirname)
const toolDir = path.dirname(installPath)
const installId = createHash('sha256').update(process.platform === 'win32' ? installPath.toLowerCase() : installPath).digest('hex').slice(0,12)
const sharedUserData = app.getPath('userData')
const uiProfile = path.join(sharedUserData, 'instances', installId + '-' + desktopVersion)
mkdirSync(sharedUserData, {recursive:true})
mkdirSync(uiProfile, {recursive:true})
app.setPath('userData', uiProfile)
app.setName(brand)

function trusted(event) {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || !windows.has(win) || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== page) throw Error('来源无效')
  return windows.get(win)
}

async function start() {
  const { projectPath, projectClient, CloseMonitor, checkedCommand, viewCommand, cleanText, projectPreflight, emptyInitIdentity,
    RecentProjects, recentProjectId, checkedOnboardingRoles, saveOnboardingRoles, preferredSupervisor, probeCliAuthReadOnly } = await helpers
  const { historyView, applyHistoryAction, openSupervisorRoute, verifyPending } = await import('./intervention-main.mjs')
  const recent = new RecentProjects(
    path.join(sharedUserData,'recent-projects.json'),
    path.join(uiProfile,'recent-projects.json')
  )
  const initialProject = argv => argv.some(arg => arg.startsWith('--project=') && arg.slice(10)) ? projectPath(argv,process.cwd()) : null
  if (!app.requestSingleInstanceLock({ project:initialProject(process.argv) })) { app.quit(); return }
  app.on('second-instance', async (_event, _argv, _cwd, data) => {
    await app.whenReady()
    try { await openInitial(typeof data?.project === 'string' && path.isAbsolute(data.project) ? data.project : null, { focusExisting: true }) }
    catch { /* the existing window and its close monitor remain usable */ }
  })
  await app.whenReady()
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  function stateFor(selection) {
    const key = recentProjectId(selection.path)
    let state = projects.get(key)
    if (!state) {
      state = {client:projectClient(selection.path,transport), project:selection.path, selection, windows:new Set()}
      state.monitor = new CloseMonitor((...args)=>state.client.call(...args),()=>{
        state.approved = true
        for (const view of state.windows) view.close()
      })
      projects.set(key,state)
    }
    return state
  }

  function detach(entry) {
    const state = entry.state
    entry.state = null
    if (!state) return
    state.windows.delete(entry.win)
    if (!state.windows.size) {
      state.monitor.clear()
      projects.delete(recentProjectId(state.project))
    }
  }

  function connect(entry,state) {
    entry.state = state
    if (state) state.windows.add(entry.win)
    entry.win.setTitle(state ? brand+' — '+state.selection.name : brand)
  }

  async function openWindow(selection = null, suggested = null) {
    const state = selection ? stateFor(selection) : null
    if (state?.closing || state?.monitor.mode || state?.approved) {
      state.windows.values().next().value?.focus()
      return false
    }
    const win = new BrowserWindow({
      width:1340, height:850, minWidth:1024, minHeight:640, title:brand,
      backgroundColor:'#f4f5f3', autoHideMenuBar:true,
      webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,
        sandbox:true,nodeIntegration:false,webviewTag:false}
    })
    win.removeMenu()
    const entry = {win,state:null,picked:new Map(),emptyInit:new Map(),removed:new Map()}
    if (suggested) {
      const id = randomUUID()
      suggested = {...suggested,canInitEmpty:false}
      entry.picked.set(id,suggested)
      entry.suggested = {...suggested,id}
    }
    windows.set(win,entry)
    connect(entry,state)
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
    win.webContents.on('will-navigate',event=>event.preventDefault())
    win.webContents.on('will-attach-webview',event=>event.preventDefault())
    win.webContents.on('page-title-updated',event=>event.preventDefault())
    win.on('closed',()=>{
      windows.delete(win)
      detach(entry)
    })
    win.on('close',async event=>{
      if (entry.operation) { event.preventDefault(); return }
      const state = entry.state
      // Do not let a sibling close while another window is about to leave.
      if (state?.switching) { event.preventDefault(); return }
      if (!state || state.windows.size > 1 || state.approved) return
      event.preventDefault()
      if (state.closing) return
      state.closing = win
      try {
        const waiting = !!state.monitor.mode
        const { response } = await dialog.showMessageBox(win,{
          type:'question',title:'关闭项目',message:'如何结束当前项目的调度？',
          detail: waiting ? '看板会保留至活动 Worker 和待处理的验收全部收尾。' : '收尾期间仍可回答 Worker 和验收任务。',
          buttons: waiting ? ['继续等待','立即停止并退出','取消收尾并恢复派发'] : ['完成当前工作后退出', '立即停止并退出', '取消关闭'],
          defaultId:waiting?0:2,cancelId:waiting?0:2,noLink:true
        })
        if (win.isDestroyed()) return
        if (waiting && response===2) await state.monitor.cancel()
        else if (response===1) await state.monitor.begin('stop')
        else if (!waiting && response===0) await state.monitor.begin('drain')
      } catch (error) {
        const { response } = await dialog.showMessageBox(win,{type:'warning',title:'关闭请求失败',
          message:'未能确认核心已关闭',detail:cleanText(error.message),buttons:['返回看板','仅关闭窗口'],defaultId:0,cancelId:0})
        if (response===1) {state.approved=true;win.close()}
      } finally {state.closing=undefined}
    })
    await win.loadURL(page)
    if (!win.isDestroyed()) { win.show?.(); win.focus?.() }
    return true
  }

  async function openInitial(input, { focusExisting = false } = {}) {
    const saved = await recent.read()
    const selection = input ? await projectPreflight(input,toolDir) : null
    if (selection?.isGit && (selection.hasAo || saved.completed)) {
      if (focusExisting) {
        const existing = projects.get(recentProjectId(selection.path))?.windows.values().next().value
        if (existing && !existing.isDestroyed()) {
          if (existing.isMinimized?.()) existing.restore?.()
          existing.show?.(); existing.focus?.()
          return true
        }
      }
      await recent.remember(selection).catch(()=>{})
      return openWindow(selection)
    }
    if (focusExisting && !selection) {
      const existing = windows.keys().next().value
      if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized?.()) existing.restore?.()
        existing.show?.(); existing.focus?.()
        return true
      }
    }
    return openWindow(null,selection)
  }

  function handle(name,fn) {
    ipcMain.handle(name,async (event,...args)=>{
      try {return await fn(trusted(event),...args)}
      catch (error) {
        const message = cleanText(String(error.message ?? '操作失败'))
        if (name === 'board:call' && ['snapshot.summary','snapshot.delta'].includes(args[0])) {
          // Electron serializes the message but discards custom Error properties.
          const prefix = error.code === 'AO_SERVER_RESPONSE' ? '[AO_SERVER_RESPONSE] ' : ''
          const summary = message.replace(/\bBasic\s+[^\s"',]+/gi,'Basic [已隐藏]')
            .split(/[\r\n\u2028\u2029]/,1)[0].trim().slice(0,240)
          throw Error(prefix + (summary || '快照读取失败'))
        }
        throw Error(message)
      }
    })
  }
  function board(name,fn) {
    handle(name,(entry,...args)=>{
      if (entry.transition || !entry.state) throw Error('请先选择项目文件夹')
      return fn(entry.state,...args)
    })
  }
  board('board:call', async (state, method, params) => {
    const payload = checkedCommand(method, params)
    if (method === 'shutdown.cancel') { await state.monitor.cancel(); return true }
    if (method === 'run.answer') verifyPending(await state.client.call('snapshot',{}),payload)
    if (method === 'run.historyAction') {
      const history = historyView(await state.client.call('run.history',{id:payload.id}))
      if (!history.actions.some(a => a.id === payload.action)) throw Error('此会话操作已不可用')
      await applyHistoryAction(await state.client.call(method,payload,75000),history.sessionId,shell,clipboard)
      return true
    }
    const result = await state.client.call(method, payload, method==='worktree.inventory'?180000:undefined)
    if (method === 'run.history') return historyView(result)
    if (method === 'snapshot') {
      state.counters = {
        runs:(result.runs ?? []).filter(r=>['starting','running','waiting_input','waiting_user','stopping'].includes(r.status)).length,
        approvals:(result.runs ?? []).reduce((n,r)=>n+(r.pendingRequests ?? []).filter(req=>req.answerable !== false && !req.expired).length,0)
      }
    }
    if (method === 'supervisor.state') {
      const cfg = await state.client.call('profiles.state',{}).catch(()=>null)
      if (cfg) return viewCommand(method,preferredSupervisor(result,cfg),{desktopVersion,appDir:path.resolve(__dirname, '..')})
    }
    return viewCommand(method,result,{desktopVersion,appDir:path.resolve(__dirname, '..')})
  })
  board('board:new-window', state => openWindow(state.selection))
  board('board:copy-session', async (state,id) => {
    const snap = await state.client.call('snapshot',{})
    const sessionId = snap.runs.find(r => r.id === id)?.sessionId
    if (typeof sessionId !== 'string' || !sessionId) throw Error('没有可复制的会话 ID')
    clipboard.writeText(cleanText(sessionId))
  })
  handle('board:copy-text', async (_entry, value) => {
    if (typeof value !== 'string' || !value) throw Error('没有可复制的内容')
    clipboard.writeText(value)
  })
  board('board:open-run', async (state, id) => {
    const history = historyView(await state.client.call('run.history',{id}))
    if (!history.actions.some(action => action.id === 'open')) throw Error('该会话未提供可打开的原生入口')
    await applyHistoryAction(await state.client.call('run.historyAction',{id,action:'open'}),history.sessionId,shell,clipboard)
  })
  board('board:open-supervisor', (state, selector) => openSupervisorRoute(state.client,selector,shell,clipboard))

  function summary(row, state) {
    return {id:recentProjectId(row.path),path:row.path,name:row.name,
      branch:row.branch,hasAo:row.hasAo===true,lastOpened:row.lastOpened ?? null,
      windowCount:state?.windows.size ?? 0,...state?.counters}
  }
  function stillEmpty(grant,selection) {
    if (!grant || selection.canInitEmpty!==true || selection.status!=='non-git' ||
        !selection.validDir || selection.path!==grant.realPath) return false
    const live = emptyInitIdentity(grant.rawPath)
    return live?.realPath===grant.realPath && live.dev===grant.dev && live.ino===grant.ino
  }
  async function findSelection(entry,id) {
    if (typeof id!=='string' || !/^[a-z0-9-]{35,64}$/.test(id)) throw Error('无效的项目选择')
    const saved = await recent.read()
    const picked = entry.picked.get(id)
    const known = picked ?? projects.get(id)?.selection ?? saved.projects.find(row=>recentProjectId(row.path)===id)
    if (!known) throw Error('请先在目录选择器或最近项目里选择')
    const grant = entry.emptyInit.get(id)
    const selection = await projectPreflight(grant?.rawPath ?? known.path,toolDir).catch(error=>{
      entry.emptyInit.delete(id)
      throw error
    })
    if (picked && !entry.picked.has(id)) throw Error('项目选择已过期，请重新选择')
    selection.canInitEmpty = entry.emptyInit.get(id)===grant && stillEmpty(grant,selection)
    if (!selection.canInitEmpty) entry.emptyInit.delete(id)
    if (known.isGit === true && selection.path !== known.path) throw Error('项目目录已变化，请重新选择')
    if (!picked && recentProjectId(selection.path)!==id) throw Error('项目目录已变化，请重新选择')
    if (picked) entry.picked.set(id,selection)
    return {...selection,id}
  }
  handle('projects:list',async entry=>{
    if (entry.transition) await entry.transition
    const saved = await recent.read()
    const all = new Map(saved.projects.map(row=>[recentProjectId(row.path),row]))
    for (const [id,state] of projects) if (!all.has(id) && state.windows.size) all.set(id,state.selection)
    const error = entry.switchError
    entry.switchError = null
    return {error,current:entry.state?summary(entry.state.selection,entry.state):null,toolDir,completed:saved.completed,suggested:entry.suggested ?? null,
      projects:[...all].map(([id,row])=>summary(projects.get(id)?.selection ? {...row,...projects.get(id).selection} : row,projects.get(id)))}
  })
  const modules = ['review','watchdog','git','docs','routing']
  const keys = [...modules,'autoQualityReview']
  const defaults = {review:true,watchdog:true,autoQualityReview:true,git:false,docs:false,routing:false}
  const stale = '项目设置已变化或无法核实，请重新预检后再保存'
  async function readGovernance(client,selection) {
    const snap = await client.call('snapshot.summary',{recentEventLimit:0,previewLimit:1},2500)
    const project = snap?.project, policy = project?.policy
    if (project?.path!==selection.path || project.draining!==false || !snap.epoch || typeof snap.epoch!=='string' ||
        !['read-only','workspace-write'].includes(project.permissionMode) ||
        !['standard','strict','fast'].includes(policy?.deliveryMode) ||
        typeof policy.autoQualityReview!=='boolean' || !Number.isSafeInteger(policy.revision) || policy.revision<0) throw Error(stale)
    const values = {autoQualityReview:policy.autoQualityReview}
    const revisions = {autoQualityReview:policy.revision}
    for (const id of modules) {
      const rows = snap.modules?.filter(m=>m.id===id)
      const row = rows?.[0]
      if (rows?.length!==1 || typeof row.enabled!=='boolean' || !Number.isSafeInteger(row.revision) || row.revision<1) throw Error(stale)
      values[id] = row.enabled
      revisions[id] = row.revision
    }
    const models = (snap.profiles ?? []).flatMap(p=>safeModel(p.model) && safeModel(p.adapter)
      ? [{adapter:p.adapter,model:p.model}] : []).slice(0,128)
    return {values,revisions,models,mode:policy.deliveryMode,readOnly:project.permissionMode==='read-only',epoch:snap.epoch}
  }
  function safeModel(id) {
    return typeof id==='string' && /^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(id) &&
      !/:\x2f|\/\.|\b(?:ao_sup_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[\w-]+\.[\w-]+\.)/i.test(id)
  }
  async function preview(entry,selection) {
    // Preflight only talks to an already-running project; never open a DB or start a service.
    const previous = entry.preview
    entry.preview = null
    if (!selection.isGit || !selection.capabilities?.canRead) return selection
    const {id,path,hasAo} = selection
    try {
      const config = hasAo ? await readGovernance((await transport()).bindProject(path),selection)
        : {values:defaults,mode:'standard',readOnly:false,models:[]}
      const token = randomUUID()
      // Keep the opaque baseline only across an unchanged preflight. The
      // single-use selection token is always replaced, even after a first commit.
      const prior = previous?.config
      const unchanged = previous?.id===id && previous.path===path && previous.hasAo===hasAo &&
        prior.mode===config.mode && prior.readOnly===config.readOnly && prior.epoch===config.epoch &&
        keys.every(k=>prior.values[k]===config.values[k] && prior.revisions?.[k]===config.revisions?.[k])
      const baseline = unchanged ? previous.baseline : randomUUID()
      entry.preview = {id,path,hasAo,token,config,baseline}
      const {values,mode,readOnly,models} = config
      return {...selection,governance:{token,baseline,values,mode,readOnly,models}}
    } catch { return selection }
  }
  async function saveSelection(entry,selection,client,roles,choice) {
    if (!choice) {
      if (selection.hasAo && Object.keys(roles).length) {
        const shown = entry.preview
        if (!shown || shown.id!==selection.id || shown.path!==selection.path || !shown.hasAo || shown.config.readOnly) throw Error(stale)
        const live = await readGovernance(client,selection)
        if (live.readOnly || live.epoch!==shown.config.epoch) throw Error(stale)
      }
      return saveOnboardingRoles(client,roles)
    }
    const before = entry.preview
    if (!before || before.id!==selection.id || before.path!==selection.path || before.token!==choice.token ||
        before.hasAo!==selection.hasAo || before.config.readOnly || roles.docsEnabled!==undefined ||
        !choice.patch || typeof choice.patch!=='object' || Array.isArray(choice.patch) ||
        Object.keys(choice).some(key=>!['token','patch'].includes(key)) ||
        Object.entries(choice.patch).some(([key,v])=>!keys.includes(key) || typeof v!=='boolean')) throw Error(stale)
    const live = await readGovernance(client,selection)
    if (live.readOnly || (selection.hasAo && (live.epoch!==before.config.epoch || live.mode!==before.config.mode)) ||
        (!selection.hasAo && keys.some(k=>live.revisions[k] !== (k==='autoQualityReview'?0:1)))) throw Error(stale)
    const patch = selection.hasAo ? {...choice.patch} : {...defaults,autoQualityReview:live.mode!=='fast',...choice.patch}
    for (const key of Object.keys(patch)) {
      if (selection.hasAo && (live.revisions[key]!==before.config.revisions[key] ||
          live.values[key]!==before.config.values[key])) throw Error(stale)
      if (patch[key]===live.values[key]) delete patch[key]
      else if (live.mode==='strict' && !patch[key] && ['review','autoQualityReview'].includes(key)) throw Error('严谨模式不能关闭审查')
    }
    // Save a review profile and its switch in one CAS rather than bumping the revision twice.
    await saveOnboardingRoles({call(method,params,...args) {
      if (method==='module.save' && params.id==='review' && Object.hasOwn(patch,'review')) {
        if (params.expectedRevision!==live.revisions.review) throw Error(stale)
        params = {...params,enabled:patch.review}
        delete patch.review
      }
      return client.call(method,params,...args)
    }},roles)
    for (const id of modules) if (Object.hasOwn(patch,id)) {
      await client.call('module.save',{id,enabled:patch[id],expectedRevision:live.revisions[id]})
    }
    if (Object.hasOwn(patch,'autoQualityReview')) await client.call('policy.save',{
      autoQualityReview:patch.autoQualityReview,expectedRevision:live.revisions.autoQualityReview
    })
  }
  // Each save has its own CAS. Do not pretend a batch is atomic or undo
  // changes that another window may already have superseded.
  async function saveConfirmed(entry,selection,client,roles,choice) {
    const labels = {review:'代码审查',watchdog:'运行守护',git:'Git 集成',docs:'文档',routing:'智能路由'}
    const confirmed = []
    let pending = ''
    const tracked = {async call(method,params,...rest) {
      const title = method==='module.save' ? labels[params.id] :
        method==='policy.save' ? '自动送质量审查' :
        method==='routing.save' ? '默认角色' : method==='profile.save' ? '执行配置' : ''
      if (!title) return client.call(method,params,...rest)
      pending = title
      const result = await client.call(method,params,...rest)
      confirmed.push(title)
      pending = ''
      return result
    }}
    try {
      await saveSelection(entry,selection,tracked,roles,choice)
    } catch (error) {
      if (!confirmed.length && !pending) throw error
      entry.preview = null
      const saved = confirmed.length ? '已保存：'+confirmed.join('、')+'。' : ''
      throw Error(saved+'尚未核实：'+(pending || '其余设置')+'。已停止后续保存，请重新预检并核对，不要重复提交。')
    }
  }
  handle('projects:pick-folder',async entry=>{
    const picked = await dialog.showOpenDialog(entry.win,{properties:['openDirectory'],title:'选择本地项目文件夹'})
    if (picked.canceled || !picked.filePaths[0]) return null
    const rawPath = picked.filePaths[0]
    const grant = emptyInitIdentity(rawPath)
    const selection = await projectPreflight(rawPath,toolDir)
    entry.picked.clear()
    entry.emptyInit.clear()
    entry.suggested = null
    const id = randomUUID()
    selection.canInitEmpty = stillEmpty(grant,selection)
    if (selection.canInitEmpty) entry.emptyInit.set(id,grant)
    entry.picked.set(id,selection)
    return preview(entry,{...selection,id})
  })
  handle('projects:preflight',async (entry,id)=>preview(entry,await findSelection(entry,id)))
  handle('projects:init-empty',async (entry,id)=>{
    if (typeof id!=='string' || !entry.picked.has(id)) throw Error('请先通过文件夹选择器选择目标空文件夹')
    const selection = await findSelection(entry,id)
    // Consume synchronously before spawning so concurrent calls cannot reuse a pick.
    const grant = entry.emptyInit.get(id)
    entry.emptyInit.delete(id)
    if (!stillEmpty(grant,selection)) {
      throw Error('仅支持初始化严格为空且不在已有 Git 仓库内的文件夹')
    }
    try {
      await runFile(process.env.AO_NODE_BIN || 'node',
        ['--disable-warning=ExperimentalWarning',path.join(toolDir,'src','cli.ts'),
          'project-init','--project',selection.path,'--allow-empty-dir','--initial-commit',
          '--expected-empty-id',grant.dev+':'+grant.ino],
        {cwd:toolDir,timeout:60000,maxBuffer:262144,windowsHide:true,encoding:'utf8'})
    } catch (error) {
      throw Error(cleanText(String(error.stderr || error.message || '空目录初始化失败')))
    }
    const next = await projectPreflight(selection.path,toolDir)
    next.canInitEmpty = false
    if (!entry.picked.has(id)) throw Error('项目选择已过期，请重新选择')
    entry.picked.set(id,next)
    return preview(entry,{...next,id})
  })
  handle('projects:remove-recent',async (entry,id)=>{
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('无效的最近项目选择')
    if (entry.state && recentProjectId(entry.state.project)===id) throw Error('请先切换出当前项目')
    const row = await recent.remove(id)
    if (!row) return null
    const token = randomUUID()
    if (entry.removed.size>=16) entry.removed.delete(entry.removed.keys().next().value)
    entry.removed.set(token,row)
    return token
  })
  handle('projects:restore-recent',async (entry,token)=>{
    const row = typeof token==='string' ? entry.removed.get(token) : null
    if (!row) throw Error('移出记录不可恢复')
    await recent.restore(row)
    entry.removed.delete(token)
    return true
  })

  let probing
  handle('projects:probe',()=>probing ??= (async ()=>{
    // The CLI doctor runs this same Registry.refresh via a project server. Use it
    // directly in a bounded helper here, without a server, Store or target cwd.
    const script = [
      "const {Registry}=await import('./src/registry.ts')",
      "const {defaults}=await import('./src/store.ts')",
      'const registry=new Registry()',
      'const plugins=await registry.refresh(defaults)',
      "const keys=['id','title','available','enabled','message','version','capabilities','models']",
      "const publicPlugin=p=>Object.fromEntries(keys.filter(k=>p[k]!==undefined).map(k=>[k,p[k]]))",
      "const publicProfile=({id,name,adapter,model,effort})=>({id,name,adapter,model,effort})",
      "process.stdout.write(JSON.stringify({plugins:plugins.map(publicPlugin),profiles:defaults.filter(p=>!p.agentTeams&&!p.provider?.includes('official')).map(publicProfile)}))"
    ].join('\n')
    const { stdout } = await runFile(process.env.AO_NODE_BIN || 'node',
      ['--disable-warning=ExperimentalWarning','--input-type=module','-e',script],
      {cwd:toolDir,timeout:60000,maxBuffer:262144,windowsHide:true,encoding:'utf8'}).catch(()=>{
      throw Error('无法完成本机只读探测。请检查 Node 与适配器安装后重试。')
    })
    const raw = JSON.parse(stdout)
    const plugins = raw.plugins.map(p=>({...p,message:cleanText(String(p.message ?? '')),
      models:Array.isArray(p.models) ? p.models.map(m=>typeof m==='string'?m:m?.id).filter(safeModel).slice(0,128) : []}))
    const authProbe = await probeCliAuthReadOnly(plugins).catch(()=>null)
    const authById = new Map((authProbe?.items ?? []).map(item=>[item.id,item]))
    const enrichedPlugins = plugins.map(p=>{
      const info = authById.get(p.id)
      const state = info?.authState ?? (p.available ? 'ready' : 'missing')
      return {...p, authState: state, ...(info?.loginCommand ? {loginCommand: info.loginCommand} : {})}
    })
    const enabledPlugins = enrichedPlugins.filter(p=>p.enabled!==false)
    const authState = authProbe ?? {
      items: enabledPlugins.map(p=>({
        id: p.id, title: p.title ?? p.id, authState: p.authState, ...(p.loginCommand ? {loginCommand: p.loginCommand} : {})
      })),
      allReady: enabledPlugins.length > 0 && enabledPlugins.every(p=>p.authState==='ready'),
      readyCount: enabledPlugins.filter(p=>p.authState==='ready').length,
      unauthenticatedCount: enabledPlugins.filter(p=>p.authState==='installed_unauthenticated').length,
      missingCount: enabledPlugins.filter(p=>p.authState==='missing').length,
    }
    return {profiles:raw.profiles,plugins:enrichedPlugins,authState}
  })().finally(()=>{probing=undefined}))

  async function departureStatus(state) {
    try {
      // This is a read-only check: an unreachable project must not be started
      // merely to decide whether its last window can be detached.
      const client = (await transport()).bindProject(state.project)
      const ping = await client.call('ping',{},1500)
      if (ping?.draining === true || ping?.active > 0 || ping?.pending?.length > 0) return 'busy'
      if (ping?.draining !== false || ping.active !== 0 || !Array.isArray(ping.pending)) return 'unknown'
      // ping.pending only describes work being drained. Check the current
      // inbox as well, not the possibly stale counters shown in the picker.
      const snap = await client.call('snapshot.summary',{recentEventLimit:0,previewLimit:1},1500)
      if (snap?.project?.draining === true || snap?.runs?.some?.(r=>r?.live === true)) return 'busy'
      if (snap?.project?.draining !== false || !Array.isArray(snap.runs) || !Array.isArray(snap.pendingRequests)) return 'unknown'
      if (snap.pendingRequests.some(req=>req?.answerable !== false && req?.expired !== true)) return 'busy'
      return snap.runs.every(r=>r?.live === false) ? 'idle' : 'unknown'
    } catch { return 'unknown' }
  }

  async function departureChoice(entry, old, selection) {
    if (!old || old.windows.size > 1) return 'switch'
    const status = await departureStatus(old)
    if (status === 'idle' || old.windows.size > 1) return 'switch'
    const { response } = await dialog.showMessageBox(entry.win,{
      type:'warning',title:'保留当前项目窗口',message:old.selection.name+' 不能安全切离最后一个窗口',
      detail:status === 'busy' ? '当前项目仍在运行、等待答复或收尾。可在新窗口打开 '+selection.name+'，并保留当前项目的监控。'
        : '目前无法确认当前项目已空闲。可在新窗口打开 '+selection.name+'，或取消切换后检查当前项目。',
      buttons:['在新窗口打开并保留当前窗口','取消切换'],defaultId:1,cancelId:1,noLink:true
    })
    return response === 0 && !entry.win.isDestroyed() ? 'open' : 'cancel'
  }

  async function changeProject(entry, id, input, newWindow) {
    if (entry.operation) throw Error('正在切换项目，请稍候')
    if (entry.state?.closing || entry.state?.monitor.mode || entry.state?.approved) throw Error('当前项目正在关闭或收尾，请先处理关闭提示')
    entry.operation = true
    let reserved
    try {
      const governance = input?.governance
      if (governance!==undefined) {
        if (!governance || typeof governance!=='object' || Array.isArray(governance) || Array.isArray(input)) throw Error(stale)
        input = Object.assign(Object.create(null),input)
        delete input.governance
      }
      const roles = input===undefined ? null : checkedOnboardingRoles(input)
      const selection = await findSelection(entry,id)
      if (!selection.validDir || !selection.isGit) throw Error('目标目录还未通过 Git 仓库预检')
      const targetId = recentProjectId(selection.path)
      const old = entry.state
      const switching = !newWindow && old && recentProjectId(old.project)!==targetId
      const availableTarget = () => {
        const state = projects.get(targetId)
        if (state?.closing || state?.monitor.mode || state?.approved) throw Error('目标项目正在关闭或收尾')
        return state
      }
      availableTarget()
      let choice = 'switch'
      if (switching) {
        // Keep window ownership stable across the probe, dialog and reload.
        // Otherwise two sibling windows can both believe they are not last.
        if (old.closing || old.monitor.mode || old.approved || old.switching) throw Error('当前项目正在关闭、收尾或切换，请稍候')
        old.switching = entry
        reserved = old
        choice = await departureChoice(entry,old,selection)
        if (choice === 'cancel') return {reloaded:false,canceled:true}
      }
      const existing = availableTarget()
      const client = existing?.client ?? projectClient(selection.path,transport)
      const commitSelection = async () => {
        availableTarget()
        if (roles) {
          // The departure prompt or page reload may have outlived the checked directory.
          if (governance || Object.keys(roles).length) {
            const latest = await findSelection(entry,id)
            if (!latest.isGit || latest.path!==selection.path || latest.hasAo!==selection.hasAo) throw Error(stale)
          }
          await saveConfirmed(entry,selection,client,roles,governance)
        }
        await recent.remember(selection,roles!==null)
      }
      if (newWindow) { await commitSelection(); return openWindow(selection) }
      const openInstead = async () => {
        await commitSelection()
        if (!await openWindow(selection)) throw Error('目标项目正在关闭或收尾')
        return {reloaded:false,openedInNewWindow:true}
      }
      if (choice === 'open') return await openInstead()
      if (old && !switching) { await commitSelection(); return {reloaded:false} }
      let finish
      entry.transition = new Promise(resolve=>{finish=resolve})
      try {
        // Old-document board calls are rejected until the existing BrowserWindow
        // has finished loading. Never send queued old clicks to the new project.
        await entry.win.loadURL(page)
        // Reload is asynchronous; recheck the last window before detaching in
        // case work arrived externally while the document was loading.
        if (switching) {
          choice = await departureChoice(entry,old,selection)
          if (choice === 'cancel') return {reloaded:false,canceled:true}
          if (choice === 'open') return await openInstead()
        }
        await commitSelection()
        availableTarget()
        detach(entry)
        connect(entry,stateFor(selection))
      } catch (error) {
        // The old renderer may be gone by now; surface the failure on the reloaded page.
        entry.switchError = cleanText(String(error.message ?? '项目切换失败'))
        if (entry.state!==old && old) connect(entry,old)
        throw error
      } finally {
        entry.transition = null
        finish()
      }
      return {reloaded:true}
    } finally {
      if (reserved) delete reserved.switching
      entry.operation = false
    }
  }
  handle('projects:open',(entry,id)=>changeProject(entry,id,undefined,true))
  handle('projects:switch',(entry,id,roles)=>changeProject(entry,id,roles,false))
  app.on('window-all-closed', () => app.quit())
  await openInitial(initialProject(process.argv))
}
start().catch(() => { app.exit(1) })
