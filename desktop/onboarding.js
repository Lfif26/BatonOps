/* Baton onboarding: the reference markup/classes with live, narrow project IPC. */
(() => {
  'use strict'
  const $ = (id) => document.getElementById(id)
  const all = (selector, root = document) => [...root.querySelectorAll(selector)]
  const {icon, hydrateIcons} = globalThis.AOBatonIcons
  const projects = window.projects
  const roleNames = ['supervisor','worker','review']
  const roleSelect = role => $('select-role-'+role)
  const wizard = $('onboarding-window')
  const popover = $('project-switcher-popover')
  const trigger = $('project-switcher-trigger')
  const show = (id,yes=true) => { $(id).hidden = !yes }
  const label = (id,text) => { $(id).textContent=text }
  const button = (text,cls='ao-btn',name,aria) => {
    const n = el('button',cls)
    n.type='button'
    if(name) n.append(icon(name,'xs'))
    if(text) n.append(text)
    if(aria)n.setAttribute('aria-label',aria)
    return n
  }
  const el = (tag,cls,text) => {
    const n = document.createElement(tag)
    if(cls) n.className=cls
    if(text!==undefined) n.textContent=text
    return n
  }
  let catalogue = {plugins:[],profiles:[],authState:null}, picker = null, current = null, recent = [], toolDir = null
  let step = 3, probing = false, probeDone = false, busy = false, selecting = false, wizardOrigin = null
  const visited = new Set()
  let initStage = ''
  let initializing = false
  const folderBusy = () => busy || selecting || initializing
  const folderReadControls = ['ob-pick-project','step3-browse-btn','pick-valid-git-btn','recheck-folder-btn']
  const initAction = $('init-empty-dir-btn')
  const initBox = el('div','ob-init-action')
  const initStatus = el('p','ao-text-body')
  initStatus.id = 'ob-init-status'
  initStatus.setAttribute('role','status')
  initStatus.setAttribute('aria-live','polite')
  initStatus.tabIndex = -1
  initAction?.setAttribute('aria-describedby',initStatus.id)
  initBox.hidden = true
  if (initAction) {
    initBox.append(initStatus,initAction)
    document.querySelector('#ob-panel-3 .ob-picker-box').after(initBox)
  }
  function toast(text, {error=false, undo}={}) {
    const n = el('div','ao-toast')
    n.dataset.tone=error?'danger':'success'
    n.append(icon(error?'x-circle':'check-circle'),el('span','ao-toast__text',text))
    if(undo) {
      const u = button('撤销','ao-btn ao-btn--ghost')
      u.dataset.size='sm'
      u.addEventListener('click',async ()=>{
        try {await undo();n.remove();trigger.focus()}
        catch(e){fail(e)}
      })
      n.append(u)
    }
    const clear = button('', 'ao-btn ao-btn--ghost ao-btn--icon','x','关闭通知')
    clear.dataset.size='xs'
    clear.addEventListener('click',()=>{n.remove();if(wizard.hidden)trigger.focus()})
    n.append(clear)
    $('project-notices').replaceChildren(n)
  }
  function fail(e) {
    const error = String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    if(!wizard.hidden) {
      label('ob-error',error);show('ob-error')
    } else toast(error,{error:true})
  }
  function clearError(){show('ob-error',false)}
  function activeLabel() {
    label('active-project-name',current?.name ?? '未选择项目')
    $('active-project-name').title=current?.path ?? ''
    label('active-project-branch',current?.branch ?? '未知')
    $('active-project-branch').dataset.nongit=String(!current)
    show('active-project-alert',$('approvals').classList.contains('attention'))
  }
  function tag(text,tone) {
    const n=el('span','ao-tag',text)
    n.dataset.font='sans'
    if(tone)n.dataset.tone=tone
    return n
  }
  async function fetchList() {
    const data=await projects.list()
    current=data.current
    recent=data.projects
    toolDir=data.toolDir
    activeLabel()
    return data
  }
  function renderProjects() {
    const host=$('switcher-project-list')
    host.replaceChildren()
    show('switcher-count',recent.length>0)
    label('switcher-count',String(recent.length))
    show('switcher-empty-hint',recent.length < 2)
    for(const row of recent) {
      const selected=row.id===current?.id
      const item=el('div','ob-proj-row')
      item.setAttribute('role','listitem')
      item.dataset.current=String(selected)
      const tile=el('span','ob-proj-row__icon')
      tile.append(icon(selected?'folder-open':'folder'))
      const info=el('div','ob-proj-row__info')
      const top=el('div','ob-proj-row__top')
      top.append(el('span','ob-proj-row__name',row.name),tag(row.branch ?? '分支未知'))
      if(!selected && row.windowCount>0)top.append(tag('另窗已开'))
      const sub=el('div','ob-proj-row__sub')
      const code=el('code','ob-proj-row__path',row.path)
      code.title=row.path
      const badges=el('span','ob-proj-badges')
      if(row.runs>0) {
        const run=el('span','ob-run-pill')
        run.append(el('span','ob-run-pill__dot'),'运行 '+row.runs)
        badges.append(run)
      }
      if(row.approvals>0) {
        const count=el('span','ao-count',String(row.approvals>99?'99+':row.approvals))
        count.dataset.tone='amber'
        count.setAttribute('aria-label',row.approvals+' 条待处理')
        badges.append(count)
      }
      if(!row.runs && !row.approvals) {
        let activity='状态未知'
        if(row.runs===0 && row.approvals===0)activity='空闲'
        if(row.lastOpened)activity+=' · '+new Date(row.lastOpened).toLocaleDateString()
        badges.append(el('span','ao-text-meta',activity))
      }
      sub.append(code,badges)
      info.append(top,sub)
      const actions=el('div','ob-proj-row__actions')
      if(selected) {
        const check=el('span','ob-current-mark')
        check.append(icon('check','xs'),'当前')
        actions.append(check)
      } else {
        const change=button('切换','ao-btn',null,'切换到 '+row.name)
        change.dataset.size='xs'
        change.addEventListener('click',()=>runControl(change,()=>switchProject(row.id)))
        actions.append(change)
      }
      const open=button('新窗','ao-btn ao-btn--ghost','window','在新窗打开 '+row.name)
      open.dataset.size='xs'
      open.addEventListener('click',()=>runControl(open,async ()=>{
        if(await projects.open(row.id)) {
          toast('已在新窗口打开 '+row.name)
          await fetchList()
          renderProjects()
          all('button:not(:disabled)',host).at(0)?.focus()
        }
      }))
      actions.append(open)
      if(!selected && row.lastOpened) {
        const remove=button('','ao-btn ao-btn--ghost ao-btn--icon','x','仅从列表移出 '+row.name)
        remove.dataset.size='xs'
        remove.title='仅移出最近列表（不删除本地文件）'
        remove.addEventListener('click',()=>runControl(remove,async ()=>{
          const token=await projects.removeRecent(row.id)
          await fetchList()
          renderProjects()
          // Preserve the switcher focus chain when a row is replaced.
          firstPopoverButton()?.focus()
          if(token)toast('已将 '+row.name+' 移出列表（本地文件未改动）',
            {undo:async()=>{await projects.restoreRecent(token);await fetchList();renderProjects();setPopover(false,true)}})
        }))
        actions.append(remove)
      }
      item.append(tile,info,actions)
      host.append(item)
    }
  }
  async function runControl(control, action) {
    if(control.disabled)return
    control.disabled=true
    try {await action()}
    catch(e){fail(e)}
    finally {control.disabled=false}
  }
  function firstPopoverButton(){return popover.querySelector('button:not(:disabled)')}
  function setPopover(open,focus=false) {
    trigger.setAttribute('aria-expanded',String(open))
    popover.hidden=!open
    if(focus)(open?firstPopoverButton():trigger)?.focus()
  }
  function addStepState() {
    for(const row of all('[data-step-item]')) {
      const n=Number(row.dataset.stepItem)
      const warn=(n===1 && probeDone && catalogue.plugins.every(p=>!p.available)) || (n===3 && picker && !picker.isGit)
      const done=n===1?probeDone:n===2?visited.has(2):picker?.isGit
      row.dataset.state=n===step?(warn?'warn':'active'):done?(warn?'warn':'done'):'pending'
    }
  }
  function goTo(n, focus=true) {
    step=n
    visited.add(n)
    const drawerOpen = n !== 3
    show('ob-advanced-drawer', drawerOpen)
    for(let i=1;i<=3;i++) {
      show('ob-panel-'+i,n===i)
      const tab=$('ob-tab-'+i)
      tab.setAttribute('aria-selected',String(n===i))
      tab.tabIndex=n===i?0:-1
    }
    const toggleBtn = $('ob-toggle-advanced-btn')
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(drawerOpen))
    if ($('ob-toggle-advanced-label')) {
      label('ob-toggle-advanced-label', drawerOpen ? '收起微调并返回选目录 ▴' : '展开微调角色与治理 ▾')
    }
    label('ob-step-counter', n===3 ? '选目录直达' : n===1 ? '微调 · 环境探测' : '微调 · 角色与治理')
    addStepState()
    if(focus) {
      if (drawerOpen) $('ob-tab-'+n).focus()
      else ($('step3-browse-btn').disabled ? $('ob-toggle-advanced-btn') : $('step3-browse-btn'))?.focus()
    }
  }
  function setScreen(onboarding) {
    show('baton-project-topbar',!onboarding)
    show('workbench',!onboarding)
    show('onboarding-window',onboarding)
    $('ob-skip-btn').disabled=!current||folderBusy()
    workbenchActive(!onboarding)
  }
  function workbenchActive(active) {
    document.dispatchEvent(new CustomEvent('ao:workbench',{detail:active}))
  }
  async function switchProject(id,roles) {
    if (wizard.hidden) setPopover(false,true)
    workbenchActive(false)
    let reloaded
    try {
      const result=await projects.switch(id,roles)
      reloaded=result?.reloaded
      if (!reloaded && wizard.hidden) await fetchList()
      return result
    } finally {
      if (!reloaded && wizard.hidden) workbenchActive(true)
    }
  }
  function probeAuthItems() {
    if (Array.isArray(catalogue.authState?.items) && catalogue.authState.items.length) {
      return catalogue.authState.items
    }
    return (catalogue.plugins ?? []).filter(p => p.enabled !== false).map(p => ({
      id: p.id,
      title: p.title ?? p.id,
      authState: p.authState ?? (p.available ? 'ready' : 'missing'),
      ...(p.loginCommand ? { loginCommand: p.loginCommand } : {}),
    }))
  }
  function renderProbeStrip() {
    const strip = $('ob-probe-strip')
    const host = $('ob-probe-items')
    if (!strip || !host) return
    host.replaceChildren()
    if (probing) {
      strip.dataset.compact = 'false'
      const chip = el('span', 'ob-probe-chip')
      chip.dataset.authState = 'probing'
      const dot = el('span', 'ob-probe-dot')
      dot.setAttribute('aria-hidden', 'true')
      chip.append(dot, el('span', 'ob-probe-chip__name', '正在只读探测本机 CLI…'))
      host.append(chip)
      return
    }
    const items = probeAuthItems()
    if (!probeDone) {
      strip.dataset.compact = 'false'
      host.append(el('span', 'ao-text-meta', '等待只读探测本机 CLI'))
      return
    }
    const allReady = items.length > 0 && items.every(item => item.authState === 'ready')
    strip.dataset.compact = String(allReady)
    if (allReady) {
      const summaryChip = el('span', 'ob-probe-chip ob-probe-chip--summary')
      summaryChip.dataset.authState = 'ready'
      summaryChip.title = items.map(item => (item.title || item.id) + ' 已就绪').join(' · ')
      const dot = el('span', 'ob-probe-dot')
      dot.setAttribute('aria-hidden', 'true')
      summaryChip.append(dot, el('span', 'ob-probe-chip__name', '本机 CLI 全部就绪（' + items.length + '/' + items.length + '）'))
      host.append(summaryChip)
      return
    }
    if (!items.length) {
      host.append(el('span', 'ao-text-meta', '未发现本机 CLI（仍可先选目录进入工作台）'))
      return
    }
    for (const item of items) {
      const state = item.authState === 'ready' || item.authState === 'installed_unauthenticated' ? item.authState : 'missing'
      const chip = el('span', 'ob-probe-chip')
      chip.dataset.authState = state
      chip.dataset.cliId = item.id
      const dot = el('span', 'ob-probe-dot')
      dot.setAttribute('aria-hidden', 'true')
      const stateText = state === 'ready' ? '已就绪' : state === 'installed_unauthenticated' ? '已装未登录' : '未安装'
      chip.append(dot, el('span', 'ob-probe-chip__name', (item.title || item.id) + ' ' + stateText))
      if (state === 'installed_unauthenticated' && item.loginCommand) {
        const cmd = el('code', 'ob-probe-cmd', item.loginCommand)
        const copyBtn = button('复制', 'ao-btn ao-btn--ghost ob-probe-copy', null, '复制登录命令 ' + item.loginCommand)
        copyBtn.dataset.size = 'xs'
        copyBtn.addEventListener('click', () => void copy(item.loginCommand))
        chip.append(cmd, copyBtn)
      }
      host.append(chip)
    }
  }
  function renderProbe() {
    renderProbeStrip()
    const host=$('harness-card-list');host.replaceChildren()
    const ready=catalogue.plugins.filter(p=>p.available).length, total=catalogue.plugins.length
    for(const p of catalogue.plugins) {
      const authState = p.authState ?? (p.available ? 'ready' : 'missing')
      const card=el('article','ob-harness-card')
      card.dataset.probeState=probing?'probing':authState
      const top=el('div','ob-harness-card__top'), mark=el('span','ob-harness-card__icon'), body=el('div','ob-harness-card__title-group')
      mark.append(icon(p.id==='codex'?'terminal':p.id==='dsh'?'sparkle':'cpu'))
      const row=el('div','ob-harness-card__name-row')
      const st=el('span','ao-status')
      st.dataset.status=probing?'running':authState==='ready'?'done':authState==='installed_unauthenticated'?'approval':'cancelled'
      st.append(el('span','ao-status__dot'),probing?'探测中':authState==='ready'?'已就绪':authState==='installed_unauthenticated'?'已装未登录':p.enabled===false?'已关闭':'未安装')
      row.append(el('strong','ao-text-card',p.title ?? p.id),tag(p.version ?? '版本未知'),st)
      const meta=el('div','ob-harness-card__meta')
      meta.append(el('span',null,p.message ?? '探测结果未知'))
      body.append(row,meta);top.append(mark,body);card.append(top)
      if(authState==='installed_unauthenticated' && p.loginCommand) {
        const next=el('div','ob-harness-card__next')
        next.append(el('p','ao-text-meta','已检测到可执行 CLI，但尚未检测到本地登录态；请在终端手动登录（不会自动登录或读取明文凭据）：'))
        const cmdBox=el('div','ob-cmd-box')
        const copyBtn=button('复制命令','ao-btn ao-btn--ghost','copy','复制登录命令 '+p.loginCommand)
        copyBtn.dataset.size='xs'
        copyBtn.addEventListener('click',()=>void copy(p.loginCommand))
        cmdBox.append(el('code',null,p.loginCommand),copyBtn)
        next.append(cmdBox)
        card.append(next)
      } else if(p.available) {
        const caps=el('div','ob-harness-card__caps')
        caps.append(...(p.capabilities ?? []).slice(0,12).map(c=>tag(c)))
        card.append(caps)
      } else {
        const hint=el('div','ob-harness-card__next')
        hint.append(el('p','ao-text-meta',p.enabled===false?'可进入项目后在「插件与费用」中按需启用。':
          '请手动确认客户端已安装并登录，检查 CLI 版本后点击「重新探测」。'))
        card.append(hint)
      }
      host.append(card)
    }
    label('probe-ready-count',String(ready))
    label('probe-missing-count',String(total-ready))
    const count=probing?'只读探测中…':probeDone?ready+'/'+total+' Harness 就绪':'尚未探测'
    label('ob-top-harness-text',count)
    label('ob-status-probe','环境探测：'+count)
    label('rail-meta-1',count)
    label('step1-foot-hint',ready>0?'已发现可用的本机 Harness，不会自动启动任务。':
      '尚未检测到可用 Harness（仍可先选目录进入工作台）')
    $('ob-top-harness-status').dataset.status=probing?'running':ready>0?'done':probeDone?'blocked':'queued'
    show('probe-empty-banner',probeDone&&!probing&&ready===0)
    addStepState()
  }
  const profileText = (p, name = false) => [name && p.name,p.adapter,p.model,p.effort,
    p.permissionMode === 'read-only' ? '只读' : p.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ')
  const drafts = new Map()
  const editor = $('ob-profile-editor')
  const field = name => $('ob-'+name)
  const availablePlugins = () => catalogue.plugins.filter(p=>p.available && p.enabled!==false)
  let editing = null
  const touched = new Set()
  const templateFor = id => catalogue.profiles.find(p=>p.id===id)
  const unverifiedModel = id => templateFor(id) && !Object.hasOwn(drafts.get(id) ?? {},'model')
  for(const key of ['name','model','effort','permissionMode','provider']) {
    field(key).addEventListener('input',()=>touched.add(key))
  }
  function usableProfiles() {
    const options = new Map(catalogue.profiles.map(p=>[p.id,p]))
    for(const [id,draft] of drafts) options.set(id,{...options.get(id),...draft})
    return [...options.values()].filter(p=>availablePlugins().some(plugin=>plugin.id===p.adapter))
  }
  const refreshModels = !projects ? null : window.boardProfiles.bindSuggestions(field('adapter'),field('model'),field('effort'),'ob',()=>({
    plugins:catalogue.plugins,profiles:[...usableProfiles(),...(picker?.governance?.models ?? [])]
  }))
  function editProfile(p) {
    editing=p ?? null
    touched.clear()
    show('ob-template-note',!!templateFor(p?.id))
    editor.reset()
    field('adapter').replaceChildren(...availablePlugins().map(plugin=>new Option(plugin.id,plugin.id)))
    field('permissionMode').querySelector('[value=""]')?.remove()
    field('permissionMode').value='read-only'
    for(const key of ['id','name','adapter','provider','model','effort','permissionMode']) {
      if(p?.[key])field(key).value=p[key]
    }
    field('id').readOnly=field('adapter').disabled=!!p
    if(p && field('adapter').value!==p.adapter)field('adapter').selectedIndex=-1
    // The narrow probe omits provider and permission. Keep project-specific
    // values when the user only changes the model.
    if(p && !p.permissionMode)field('permissionMode').add(new Option('保留项目权限','',true,true),0)
    field('provider').placeholder=p && p.provider===undefined?'留空保留项目设置':'仅填标识，不填密钥'
    label('ob-edit-title',p?'调整配置 · '+p.id:'新建执行配置')
    show('ob-discard',drafts.has(p?.id))
    refreshModels()
    editor.hidden=false
    field(p?'model':'id').focus()
  }
  function closeEditor(){editor.hidden=true;editing=null;clearError()}
  $('ob-new-profile').addEventListener('click',()=>editProfile())
  $('ob-cancel-edit').addEventListener('click',closeEditor)
  $('ob-discard').addEventListener('click',()=>{
    drafts.delete(editing.id);closeEditor();choices()
  })
  editor.addEventListener('submit',event=>{
    event.preventDefault()
    const draft=Object.fromEntries(['id','name','adapter','provider','model','effort','permissionMode'].map(k=>[k,field(k).value.trim()]))
    if(draft.id.length>80)return fail('配置 ID 最多 80 个字符')
    if(editing && draft.adapter!==editing.adapter)return fail('原适配器不可用，请重新探测或丢弃草稿')
    if(!draft.permissionMode)delete draft.permissionMode
    if(!draft.provider && editing?.provider===undefined && !touched.has('provider'))delete draft.provider
    if((draft.model && !/^[a-z0-9][a-z0-9._:/-]*$/i.test(draft.model)) ||
       (draft.effort && !/^[a-z0-9][a-z0-9_-]*$/i.test(draft.effort)) ||
       (draft.provider && !/^[a-z0-9][a-z0-9._-]*$/i.test(draft.provider)))return fail('请检查模型、强度或 Provider 标识')
    if(!draft.name || !availablePlugins().some(p=>p.id===draft.adapter))return fail('请填写名称并选择可用的适配器')
    if(!editing && (catalogue.profiles.some(p=>p.id===draft.id)||drafts.has(draft.id)))return fail('配置 ID 已存在，请选择对应配置后调整')
    if(!drafts.has(draft.id) && drafts.size>=16)return fail('草稿最多 16 条，请先丢弃不需要的草稿')
    // Send patches, never untouched template fields. A deliberate empty
    // string clears the project's value, while omission preserves it.
    if(templateFor(draft.id)) {
      const previous=drafts.get(draft.id) ?? {}
      for(const key of ['name','model','effort','permissionMode','provider']) {
        if(!touched.has(key) && draft[key]===(editing[key] ?? '') && !Object.hasOwn(previous,key))delete draft[key]
      }
    }
    drafts.set(draft.id,draft);closeEditor();choices()
    $('select-role-supervisor').focus()
  })
  const profileHay = p => [p?.adapter,p?.model,p?.name,p?.id].filter(Boolean).join(' ')
  const isGeminiProfile = p => p?.adapter==='gemini' || /\bgemini\b/i.test(profileHay(p))
  const isCodexOrGptProfile = p => ['codex','opencodex'].includes(p?.adapter) || /\b(?:gpt|codex)\b/i.test(profileHay(p))
  const isDshOrDeepSeekProfile = p => p?.adapter==='dsh' || /\b(?:dsh|deepseek)\b/i.test(profileHay(p))
  function recommendRoles(options) {
    if(!options.length) return {supervisor:'',worker:'',review:''}
    const hasCodex=options.some(isCodexOrGptProfile)
    const hasDsh=options.some(isDshOrDeepSeekProfile)
    const supervisor=options.find(isGeminiProfile)
      ?? options.find(isCodexOrGptProfile)
      ?? options[0]
    const worker=(hasDsh && hasCodex ? options.find(isDshOrDeepSeekProfile) : null)
      ?? options.find(p=>(isCodexOrGptProfile(p) || isDshOrDeepSeekProfile(p)) && p.id!==supervisor.id)
      ?? options.find(p=>isCodexOrGptProfile(p) || isDshOrDeepSeekProfile(p))
      ?? options[0]
    const review=options.find(p=>isCodexOrGptProfile(p) && p.adapter!==worker.adapter)
      ?? options.find(p=>isCodexOrGptProfile(p) && p.id!==worker.id)
      ?? options.find(isCodexOrGptProfile)
      ?? options.find(p=>p.adapter!==worker.adapter)
      ?? worker
    return {supervisor:supervisor?.id ?? '',worker:worker?.id ?? '',review:review?.id ?? ''}
  }
  function choices() {
    const available=usableProfiles()
    $('ob-new-profile').disabled=!availablePlugins().length
    const list=$('ob-draft-count')
    list.replaceChildren(drafts.size?'进入工作台时保存（点击调整或丢弃）：':'草稿暂存在本次引导中')
    for(const draft of drafts.values()) {
      const item=button(draft.id+(available.some(p=>p.id===draft.id)?'':'（不可用）'))
      item.dataset.size='sm'
      item.addEventListener('click',()=>editProfile({...templateFor(draft.id),...draft}))
      list.append(item)
    }
    for(const role of roleNames) {
      const select=roleSelect(role), old=select.value
      select.replaceChildren()
      const fallback=el('option',null,'保留项目默认');fallback.value=''
      select.append(fallback)
      for(const p of available) {
        const option=el('option',null,(unverifiedModel(p.id)?'模板 · ':'')+p.id+' · '+profileText(p,true));option.value=p.id
        select.append(option)
      }
      select.value=available.some(p=>p.id===old)?old:''
    }
    roleSummary()
  }
  function roleSummary(role) {
    const p=Object.fromEntries(roleNames.map(r=>[r,usableProfiles().find(v=>v.id===roleSelect(r).value)]))
    for(const key of roleNames) label('orch-tag-'+key,p[key]?(unverifiedModel(p[key].id)?'模板 · ':'')+profileText(p[key]):'项目默认')
    label('rail-meta-2',roleNames.map(key=>p[key]?.adapter ?? '默认').join(' · '))
    $('facts-role-review').replaceChildren(tag('只读审查'),
      p.review&&p.worker?tag(p.review.adapter===p.worker.adapter?'与开发同源 · 建议异构':'异构交叉复核',p.review.adapter===p.worker.adapter?'amber':'accent'):
        tag('由项目默认策略决定'))
    const safeValue = text => typeof text === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,79}$/i.test(text) &&
      !/[:][\\/]|\/\/|(?:^|[./])\.\.(?:[./]|$)/.test(text) ? text : ''
    for(const key of roleNames) {
      const card=roleSelect(key).closest('[data-role-card]')
      let summary=card.querySelector('.ob-profile-summary')
      if(!summary) {summary=el('div','ob-profile-summary ao-text-meta');card.append(summary)}
      const value=p[key]
      const unverified=Boolean(value && unverifiedModel(value.id))
      const model=!unverified && safeValue(value?.model)
      const template=unverified && safeValue(value?.model)
      const inherited=value && !unverified && value.model === '' ? '已选继承本机 CLI 默认模型，具体型号未知'
        : model ? '否 · 已显式指定模型' : '未知 · 未锁定时可继承本机 CLI 默认模型'
      const permission=value?.permissionMode==='read-only'?'只读':value?.permissionMode==='workspace-write'?'工作区可写':'未知（以项目权限为准）'
      const fields=el('dl','ob-model-fields')
      for (const [title, text] of [
        ['配置所选模型', model ? model+(safeValue(value.effort)?' · 强度 '+value.effort:'') : '未知'+(template?'（模板模型：'+template+'）':'')],
        ['继承 CLI 默认', inherited],
        ['实际报告的模型', '未知 · 引导不读取运行报告'],
        ['权限', permission],
      ]) {
        const item=el('div','ob-model-fields__item')
        item.append(el('dt',null,title),el('dd',null,text))
        fields.append(item)
      }
      summary.replaceChildren(fields)
      if (key === 'review' || permission === '只读') summary.append(el('p','ob-read-only-note',
        '只读不代表零命令：可以运行查看文件、差异等只读检查，不允许修改项目。'))
      if (value && !model) summary.append(el('p','ob-model-warning',
        '项目实际型号尚未核实；可显式指定模型，或保留继承本机 CLI 默认模型。'))
      if (value) {
        const edit=button('调整此配置')
        edit.dataset.size='sm'
        edit.addEventListener('click',()=>editProfile(value))
        summary.append(edit)
      }
    }
    if(role) {
      for(const n of all('[data-focus-role]'))n.dataset.active=String(n.dataset.focusRole===role)
      for(const n of all('[data-role-card]'))n.dataset.highlight=String(n.dataset.roleCard===role)
    }
  }
  async function probe() {
    if(probing)return
    probing=true
    const control=$('reprobe-btn')
    control.disabled=true
    control.setAttribute('aria-busy','true')
    const spin=icon('spinner');spin.setAttribute('data-spin','')
    control.querySelector('svg')?.replaceWith(spin)
    label('reprobe-btn-label','只读探测中…')
    renderProbe()
    const started=performance.now()
    try {
      catalogue=await projects.probe()
      probeDone=true
      label('probe-timestamp','上次探测 '+new Date().toLocaleTimeString()+' · '+Math.round(performance.now()-started)+'ms')
      choices()
    } catch(e) {fail(e)}
    finally {
      probing=false
      control.disabled=false
      control.removeAttribute('aria-busy')
      control.querySelector('svg')?.replaceWith(icon('rotate-ccw'))
      label('reprobe-btn-label','重新探测')
      renderProbe()
    }
  }
  const canEnter = () => picker?.isGit && picker.capabilities?.canRead===true &&
    !['unsafe-ao','corrupt-ref','non-git'].includes(picker.status) && !['non-git','corrupt-ref'].includes(picker.repoState)
  const switches = projects ? all('[data-governance]') : []
  let confirmSettings = false
  const governancePanel = $('ob-project-state').closest('.ob-role-card')
  const governanceSwitches = governancePanel.querySelector('.ob-governance')
  const governanceSummary = el('div','ob-project-governance-summary')
  governanceSummary.hidden = true
  const governanceSummaryText = el('span','ao-text-meta')
  const reviewGovernance = button('核对治理开关','ao-btn','layers')
  reviewGovernance.dataset.size = 'sm'
  reviewGovernance.addEventListener('click',() => {
    goTo(2,false)
    $('ob-pick-project').focus()
  })
  governanceSummary.append(governanceSummaryText,reviewGovernance)
  initBox.after(governanceSummary)
  const readyToEnter = () => canEnter() && !confirmSettings
  function changedSwitches() {
    const patch={}
    const config=picker?.governance
    if (config && !config.readOnly) for (const box of switches) {
      const key=box.dataset.governance
      if (!box.disabled && config.values[key]!==box.checked) patch[key]=box.checked
    }
    return patch
  }
  function refreshGovernanceSummary() {
    const config = picker?.governance
    governanceSummary.hidden = !canEnter()
    governanceSwitches.hidden = !config || !canEnter()
    const names = {review:'审查',watchdog:'运行守护',autoQualityReview:'自动送审',git:'Git 集成',docs:'文档',routing:'智能路由'}
    const enabled = switches.filter(box=>box.checked).map(box=>names[box.dataset.governance])
    governanceSummaryText.textContent = config
      ? (picker?.hasAo ? '本项目治理 · 已开启：' : '新项目默认治理 · 已开启：')+(enabled.join('、') || '无')
      : '本项目治理 · 未读取，不会覆盖已有设置'
    reviewGovernance.hidden = !config
  }

  function showGovernance() {
    const config = picker?.governance
    const note = !picker ? '选择项目后显示开关；确认进入工作台才保存。'
      : !canEnter() ? '请先到下一步检查项目目录。'
      : !config ? '尚未读取项目设置。请先进入工作台，再重新打开引导；不会按默认值覆盖。'
      : config.readOnly ? '项目为只读，仅显示已保存设置。'
      : (picker.hasAo ? '已读取项目设置，仅保存本次更改。' : '新项目推荐值，确认进入工作台时保存。') +
        (config.mode==='strict'?'严谨模式不允许关闭审查。':'')
    label('ob-project-state',(picker ? picker.path+' · ' : '') + note)
    for (const box of switches) {
      const key = box.dataset.governance
      box.indeterminate = !config
      box.checked = config?.values[key] === true
      box.disabled = !config || config.readOnly || (config.mode==='strict' && ['review','autoQualityReview'].includes(key) && box.checked)
    }
    refreshModels()
  }
  function selectTarget(target,afterFailure=false) {
    const previous=picker, before=previous?.governance, after=target?.governance
    const changed=changedSwitches()
    const sameTarget=previous && target && previous.id===target.id && previous.path===target.path
    const sameBaseline=sameTarget && previous.hasAo===target.hasAo && before?.baseline &&
      before.baseline===after?.baseline && before.mode===after.mode && before.readOnly===after.readOnly &&
      switches.every(box=>before.values[box.dataset.governance]===after.values[box.dataset.governance])
    const related=previous && target && (previous.id===target.id || previous.path===target.path)
    confirmSettings=Boolean(target && (afterFailure || (related &&
      (confirmSettings || (before && !sameBaseline) || (previous.path!==target.path)))))
    picker=target
    if (previous?.id!==target?.id || previous?.path!==target?.path) initStage=''
    showGovernance()
    if (sameBaseline && !afterFailure) for (const box of switches) {
      const key=box.dataset.governance
      if (!box.disabled && Object.hasOwn(changed,key)) box.checked=changed[key]
    }
    refreshGovernanceSummary()
    show('onboarding-complete-banner',false)
    drawFolder()
    if (confirmSettings) {
      goTo(2)
      fail('项目或设置已变化，请核对当前开关，再点「确认设置并继续」。')
    }
  }
  function canInitPickedFolder() {
    return picker?.status==='non-git' && picker.canInitEmpty===true && typeof projects?.initEmpty==='function'
  }
  function syncFolderControls() {
    const locked = folderBusy()
    for (const id of folderReadControls) $(id).disabled=locked
    for (const item of all('[data-recent-id]',$('step3-recent-list'))) item.disabled=locked
    $('ob-skip-btn').disabled=!current||locked
    $('enter-workbench-btn').disabled=locked||!readyToEnter()
    initAction.disabled=locked||!canInitPickedFolder()
  }
  function drawGitGuide() {
    const fresh = picker?.status==='non-git', unborn = picker?.repoState==='unborn-head'
    const canInitEmpty = canInitPickedFolder()
    show('preflight-nongit-guide',fresh || unborn)
    initBox.hidden = !canInitEmpty && !initStage
    initStatus.textContent = ({
      initializing:'正在初始化 Git 并建立初始提交… 请勿重复执行。',
      ready:'Git 初始化完成，可信基线已就绪。请核对治理开关，再进入工作台。',
      unconfirmed:'未能确认初始化结果。请先重新预检目录，不要直接重投。',
    })[initStage] ?? '已选空目录。只有点击下方按钮才会创建 Git 仓库、建立初始提交。'
    show('init-empty-dir-btn',canInitEmpty || initStage==='initializing')
    initBox.dataset.stage = initStage || 'available'
    if (!fresh && !unborn) return
    label('ob-git-title',canInitEmpty?'空文件夹 · 可一键初始化 Git 与可信基线':fresh?'未初始化 Git · 不会自动执行 git init':'尚无提交 · 不要重复初始化')
    // cmd expands percent variables even inside quotes. Do not generate a
    // command that could resolve to a different directory.
    const safe = /^[a-z]:[\\/]/i.test(picker.path) && !/["%!\x00-\x1f]/.test(picker.path)
    const commands = [safe ? 'cd /d "'+picker.path+'"' : '请在目标文件夹中打开 cmd 并手动核实路径。']
    if (fresh) commands.push('git init -b main')
    commands.push('git diff --cached --quiet','git commit --allow-empty -m "chore: initial baseline"')
    label('nongit-cmd-text',commands.join(' && '))
    $('copy-nongit-cmd-btn').disabled=!safe||initializing
    $('copy-init-btn').disabled=initializing
  }
  function drawFolder() {
    const name=picker?.name ?? '尚未选择项目'
    const path=picker?.path ?? '—'
    label('step3-picked-name',name);label('step3-picked-path',path)
    $('step3-picked-path').title=path
    $('step3-copy-path-btn').disabled=!picker
    label('preflight-tool-dir',toolDir ?? '未知')
    label('preflight-target-dir',path)
    show('preflight-same-dir-note',picker?.sameAsTool===true)
    const list=$('step3-recent-list');list.replaceChildren()
    for(const [index,row] of recent.entries()) {
      const choice=button('', 'ob-recent-item')
      choice.setAttribute('role','radio')
      const selected=picker?.id===row.id
      choice.setAttribute('aria-checked',String(selected))
      choice.tabIndex=selected||(!recent.some(x=>x.id===picker?.id)&&index===0)?0:-1
      choice.dataset.recentId=row.id
      const top=el('div','ob-recent-item__top')
      const title=el('span','ob-recent-item__name')
      title.append(icon('folder','xs'),row.name)
      const tags=el('span','ob-recent-item__tags')
      tags.append(tag(row.branch ?? '状态待预检'))
      if(row.hasAo)tags.append(tag('已有 .ao/','accent'))
      top.append(title,tags)
      choice.append(top,el('code','ob-path-code ao-text-meta',row.path))
      choice.addEventListener('click',()=>preflightRecent(row.id,true))
      list.append(choice)
    }
    const uncertain=roleNames.map(role=>roleSelect(role).value).filter(id=>id && (unverifiedModel(id) || !drafts.get(id)?.model))
    show('ob-profile-warning',uncertain.length>0)
    label('ob-profile-warning','配置 '+[...new Set(uncertain)].join('、')+' 将以目标项目设置为准，型号未核实或未锁定，可能继承本机 CLI 默认模型。可返回上一步明确指定。')
    const gitInfo={
      'non-git':['未初始化','请自行选择或初始化 Git 仓库。'],
      'unborn-head':['尚无提交','可读取。请自行完成首个提交，再派发或发布。'],
      'detached-head':['游离 HEAD','当前处于游离 HEAD，普通派发与发布需先切回命名分支。'],
      'corrupt-ref':['引用损坏','无法解析 HEAD，请先检查仓库引用。'],
      ready:['仓库就绪',picker?.branch]
    }
    const info=picker?.status==='unsafe-ao'?['无法打开','.ao 不是安全的项目目录。']:
      picker?.status==='unknown-git'?['无法预检','请确认本机 Git 可用。']:
      gitInfo[picker?.repoState] ?? ['待确认','只读检查 Git 仓库状态，不会修改目录。']
    $('ob-capabilities').replaceChildren(...['可读取','可派发','可发布'].map((title,i)=>{
      const yes=canEnter() && picker.capabilities[['canRead','canDispatch','canPublish'][i]]===true
      return tag(title+'：'+(!picker?'待确认':yes?'是':'否'),yes?'accent':'amber')
    }))
    const checks=[
      ['目录有效',picker?picker.validDir?'已通过':'不可访问':'待选择',picker?.validDir?path:'选择有访问权限的本地目录。','check-circle',picker?.validDir?'ok':'neutral'],
      ['Git 仓库',...info,picker?.isGit?'git-branch':'alert-triangle',picker?.repoState==='ready'?'ok':'warn'],
      ['现有 .ao/ 状态',!picker?.isGit?'暂不适用':picker.hasAo?'已存在（保留接续）':'全新项目',
        picker?.hasAo?'保留目标项目已有状态。':'仅在明确进入项目后启动服务。','layers',picker?.hasAo?'accent':'info']
    ]
    const entries=$('preflight-check-list'); entries.replaceChildren()
    for(const [title,badge,detail,glyph,tone] of checks) {
      const row=el('li','ob-check-row');row.dataset.checkTone=tone
      const circle=el('span','ob-check-row__icon');circle.append(icon(glyph,'xs'))
      const body=el('div','ob-check-row__copy'), head=el('div','ob-check-row__head')
      head.append(el('strong','ao-text-card',title),el('span','ob-check-row__badge',badge))
      body.append(head,el('span','ao-text-meta',detail));row.append(circle,body);entries.append(row)
    }
    drawGitGuide()
    $('step2-next-btn').firstChild.data=confirmSettings?'确认设置并继续':'收起微调，确认项目文件夹'
    syncFolderControls()
    label('step3-foot-status',confirmSettings?'请返回第二步确认当前项目设置':canEnter()?'只读预检通过 · '+name+(drafts.size?' · 将保存 '+drafts.size+' 项配置':''):picker?'目录尚未通过只读预检':'请选择本地项目文件夹')
    label('rail-meta-3',picker?name+(picker.isGit?' · Git 就绪':' · 需处理'):'尚未选择目录')
    label('ob-status-target','目标：'+path)
    addStepState()
  }

  // Keep the native dialog, read-only preflight and init single-flight. A
  // late dialog reply cannot arrive inside another operation, and no caller
  // restores disabled attributes captured during some other operation.
  async function readFolder(read,{allowCancel=false,onResult}={}) {
    if (folderBusy()) return false
    selecting=true
    try {
      syncFolderControls()
      const target=await read()
      if (!target && allowCancel) return false // Native picker was cancelled; preserve the current target.
      onResult?.()
      selectTarget(target ?? null)
      return Boolean(target)
    } catch(e) {
      selectTarget(null)
      fail(e)
      return false
    } finally {
      selecting=false
      syncFolderControls()
    }
  }
  async function preflightRecent(id,focus=false) {
    const selected=await readFolder(()=>projects.preflight(id),{onResult:()=>{
      clearError()
      if (initStage==='unconfirmed') initStage=''
    }})
    if (selected && focus) all('[data-recent-id]').find(e=>e.dataset.recentId===id)?.focus()
  }
  async function browse() {
    if (!await readFolder(()=>projects.pickFolder(),{allowCancel:true,onResult:()=>{
      if (initStage==='unconfirmed') {initStage='';clearError()}
    }})) return
    if (step===2 && !canEnter()) goTo(3)
    else if (step!==3) $('ob-tab-'+step).focus()
    if (step===3 && !initAction.hidden && !initAction.disabled) initAction.focus()
  }
  function openWizard(n=3,origin=null,{skipPreflightCurrent=false}={}) {
    if (folderBusy()) return
    drafts.clear();closeEditor();choices()
    wizardOrigin=origin
    confirmSettings=false
    if (current) {picker=null;initStage=''}
    showGovernance()
    refreshGovernanceSummary()
    if (current && !skipPreflightCurrent) void preflightRecent(current.id)
    setPopover(false)
    clearError()
    setScreen(true)
    goTo(n,false)
    drawFolder()
    if(!probeDone && !probing)void probe()
  }
  async function copy(text) {
    try {await window.board.copyText(text);toast('已复制到剪贴板')}
    catch(e){fail(e)}
  }
  async function submit() {
    if(folderBusy()||!readyToEnter())return
    if ((picker.governance?.readOnly || (picker.hasAo && !picker.governance)) && (drafts.size || roleNames.some(r=>roleSelect(r).value))) {
      goTo(2); fail('项目只读或设置尚未核实，请移除草稿并保留项目默认角色。'); return
    }
    if(!editor.hidden){goTo(2);fail('请先保存草稿或取消编辑');return}
    busy=true;clearError();drawFolder()
    try {
      show('onboarding-complete-banner')
      label('complete-banner-title','准备进入 '+picker.name+' 工作台')
      label('complete-banner-detail','只写入已确认的项目配置，不自动启动角色任务。')
      const roles=Object.fromEntries(roleNames.map(role=>[role,roleSelect(role).value]))
      if(drafts.size)roles.profiles=[...drafts.values()]
      const cfg=picker.governance
      if (cfg && !cfg.readOnly) {
        const patch=changedSwitches()
        if (!picker.hasAo || Object.keys(patch).length) roles.governance={token:cfg.token,patch}
      }
      const result=await switchProject(picker.id,roles)
      if(result?.canceled) {
        show('onboarding-complete-banner',false)
      } else if(!result?.reloaded) {
        show('onboarding-complete-banner',false)
        await fetchList()
        setScreen(false)
        trigger.focus()
        if(result?.openedInNewWindow)toast('已在新窗口打开 '+picker.name+'，当前项目已保留')
      }
    } catch(e){
      // A partial save may have changed this project's baseline. Refresh only
      // the preview; never resubmit the old edits or toggle them back.
      if (picker?.governance) {
        try { selectTarget(await projects.preflight(picker.id),true) }
        catch { selectTarget(null) }
      }
      show('onboarding-complete-banner',false);fail(e)
    }
    finally {busy=false;drawFolder()}
  }
  async function openPopover() {
    if(!popover.hidden){setPopover(false,true);return}
    try {await fetchList();renderProjects();setPopover(true,true)}
    catch(e){fail(e)}
  }
  const theme=window.matchMedia('(prefers-color-scheme: dark)')
  const applyTheme=()=>{document.documentElement.dataset.theme=theme.matches?'dark':'light'}
  applyTheme()
  theme.addEventListener('change',applyTheme)
  hydrateIcons()
  if(!projects) {
    // Existing deterministic renderer fixtures provide only the stable board bridge.
    setScreen(false)
    return
  }
  document.addEventListener('visibilitychange',()=>document.documentElement.toggleAttribute('data-idle',document.hidden))
  const approvals=$('approvals')
  function decorateApproval() {
    if (!approvals.querySelector('.ao-icon')) {
      const text=approvals.textContent
      const count=/ · (\d+)$/.exec(text)?.[1]
      const visible=el('span','ao-count',count && Number(count)>99?'99+':count ?? '0')
      visible.id='topbar-approval-count'
      visible.dataset.tone='amber'
      visible.hidden=!Number(count)
      approvals.setAttribute('aria-label',text)
      approvals.replaceChildren(icon('bell'),visible)
    }
    show('active-project-alert',approvals.classList.contains('attention'))
  }
  new MutationObserver(decorateApproval).observe(approvals,{attributes:true,attributeFilter:['class'],childList:true})
  decorateApproval()
  trigger.addEventListener('click',openPopover)
  trigger.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){e.preventDefault();void openPopover()}})
  document.addEventListener('click',e=>{
    if(!popover.hidden && !e.target.closest('.ob-switcher-anchor'))setPopover(false)
  })
  popover.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();setPopover(false,true);return}
    if(!['ArrowDown','ArrowUp','Tab'].includes(e.key))return
    const entries=all('button:not(:disabled)',popover)
    if(!entries.length)return
    const inc=e.key==='ArrowUp'||(e.key==='Tab'&&e.shiftKey)?-1:1
    const idx=entries.indexOf(document.activeElement)
    e.preventDefault()
    entries[(idx+inc+entries.length)%entries.length].focus()
  })
  $('switcher-pick-folder').addEventListener('click',()=>{
    openWizard(3,trigger,{skipPreflightCurrent:true})
    void browse()
  })
  $('switcher-reopen-onboarding').addEventListener('click',()=>openWizard(3,trigger))
  $('ob-toggle-advanced-btn')?.addEventListener('click',()=>{
    goTo(step===3?2:3,true)
  })
  $('ob-step-list').addEventListener('click',e=>{
    const tab=e.target.closest('[data-step-target]')
    if(tab)goTo(Number(tab.dataset.stepTarget),false)
  })
  $('ob-step-list').addEventListener('keydown',e=>{
    const steps={ArrowDown:step%3+1,ArrowRight:step%3+1,ArrowUp:(step+1)%3+1,ArrowLeft:(step+1)%3+1,Home:1,End:3}
    if(steps[e.key]){e.preventDefault();goTo(steps[e.key])}
  })
  document.addEventListener('keydown',e=>{
    if(e.ctrlKey&&!e.altKey && e.key.toLowerCase()==='o' && !$('dialog').open) {
      e.preventDefault()
      if(folderBusy())return
      if(wizard.hidden)openWizard(3,trigger,{skipPreflightCurrent:true})
      else goTo(3)
      void browse()
      return
    }
    if(wizard.hidden||e.target.closest?.('input,textarea,select'))return
    if(e.altKey && ['1','2','3'].includes(e.key)) {e.preventDefault();goTo(Number(e.key))}
    if(e.key==='Escape' && current && !folderBusy()){e.preventDefault();setScreen(false);(wizardOrigin ?? trigger).focus()}
  })
  $('reprobe-btn').addEventListener('click',()=>{clearError();void probe()})
  for(const role of roleNames) {
    roleSelect(role).addEventListener('change',()=>roleSummary(role))
    roleSelect(role).addEventListener('focus',()=>roleSummary(role))
  }
  for(const n of all('[data-focus-role]'))n.addEventListener('click',()=>roleSelect(n.dataset.focusRole).focus())
  $('ob-pick-project').addEventListener('click',()=>void browse())
  for (const box of switches) box.addEventListener('change',refreshGovernanceSummary)
  $('reset-roles-btn').addEventListener('click',()=>{
    const recommended=recommendRoles(usableProfiles())
    for(const role of roleNames) roleSelect(role).value=recommended[role]
    roleSummary()
  })
  $('step3-recent-list').addEventListener('keydown',e=>{
    if(!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'].includes(e.key))return
    const items=all('[data-recent-id]',e.currentTarget)
    if(!items.length)return
    const currentIndex=items.indexOf(document.activeElement)
    const index=e.key==='Home'?0:e.key==='End'?items.length-1:
      (currentIndex+(['ArrowDown','ArrowRight'].includes(e.key)?1:-1)+items.length)%items.length
    e.preventDefault();void preflightRecent(items[index].dataset.recentId,true)
  })
  for(const [id,destination] of [['step1-next-btn',2],['step2-prev-btn',1],['step2-next-btn',3],['step3-prev-btn',2]]) {
    $(id).addEventListener('click',()=>{
      if (id==='step2-next-btn' && confirmSettings) {
        if (folderBusy()) return
        confirmSettings=false;clearError();drawFolder()
      }
      goTo(destination)
    })
  }
  $('step3-browse-btn').addEventListener('click',()=>void browse())
  $('pick-valid-git-btn').addEventListener('click',()=>void browse())
  $('init-empty-dir-btn').addEventListener('click',async()=>{

    if (folderBusy() || !canInitPickedFolder()) return
    const {id:targetId,path:targetPath} = picker
    initializing=true
    picker={...picker,canInitEmpty:false} // One attempt per explicit folder pick, even on failure.
    initStage='initializing'
    try {
      clearError();drawFolder();initStatus.focus()
      const next=await projects.initEmpty(targetId)
      if (next?.id!==targetId || next.path!==targetPath) throw Error('初始化回执的目录不匹配，请重新预检。')
      selectTarget(next)
      initStage=canEnter() && picker?.repoState==='ready'?'ready':'unconfirmed'
    } catch (error) {
      initStage='unconfirmed'
      fail(error)
    } finally {
      initializing=false
      drawFolder()
    }
  })
  $('recheck-folder-btn').addEventListener('click',()=>{if(picker)void preflightRecent(picker.id)})
  $('step3-copy-path-btn').addEventListener('click',()=>{if(picker)void copy(picker.path)})
  $('copy-nongit-cmd-btn').addEventListener('click',()=>void copy($('nongit-cmd-text').textContent))
  $('copy-init-btn').addEventListener('click',()=>void copy($('ob-project-init').textContent))
  $('enter-workbench-btn').addEventListener('click',submit)
  $('ob-skip-btn').addEventListener('click',()=>{if(current&&!folderBusy()){setScreen(false);(wizardOrigin ?? trigger).focus()}})
  fetchList().then(data=>{
    if(current){setScreen(false);if(data.error)toast(data.error,{error:true});return}
    picker=data.suggested ?? null
    openWizard(3,null)
    if (data.error) fail(data.error)
    else if (picker) void preflightRecent(picker.id)
  }).catch(e=>{setScreen(true);fail(e)})
})()
