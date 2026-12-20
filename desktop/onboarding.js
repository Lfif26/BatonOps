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
  let catalogue = {plugins:[],profiles:[]}, picker = null, current = null, recent = [], toolDir = null
  let step = 1, probing = false, probeDone = false, busy = false, selecting = false, checked = 0, wizardOrigin = null
  const visited = new Set()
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
    for(let i=1;i<=3;i++) {
      show('ob-panel-'+i,n===i)
      const tab=$('ob-tab-'+i)
      tab.setAttribute('aria-selected',String(n===i))
      tab.tabIndex=n===i?0:-1
    }
    label('ob-step-counter','步骤 '+n+' / 3')
    addStepState()
    if(focus)$('ob-tab-'+n).focus()
  }
  function setScreen(onboarding) {
    show('baton-project-topbar',!onboarding)
    show('workbench',!onboarding)
    show('onboarding-window',onboarding)
    $('ob-skip-btn').disabled=!current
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
  function renderProbe() {
    const host=$('harness-card-list');host.replaceChildren()
    const ready=catalogue.plugins.filter(p=>p.available).length, total=catalogue.plugins.length
    for(const p of catalogue.plugins) {
      const card=el('article','ob-harness-card')
      card.dataset.probeState=probing?'probing':p.available?'ready':'missing'
      const top=el('div','ob-harness-card__top'), mark=el('span','ob-harness-card__icon'), body=el('div','ob-harness-card__title-group')
      mark.append(icon(p.id==='codex'?'terminal':p.id==='dsh'?'sparkle':'cpu'))
      const row=el('div','ob-harness-card__name-row')
      const st=el('span','ao-status')
      st.dataset.status=probing?'running':p.available?'done':'cancelled'
      st.append(el('span','ao-status__dot'),probing?'探测中':p.available?'已就绪':p.enabled===false?'已关闭':'未就绪')
      row.append(el('strong','ao-text-card',p.title ?? p.id),tag(p.version ?? '版本未知'),st)
      const meta=el('div','ob-harness-card__meta')
      meta.append(el('span',null,p.message ?? '探测结果未知'))
      body.append(row,meta);top.append(mark,body);card.append(top)
      if(p.available) {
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
      '尚未检测到可用 Harness（仍可先预览后续步骤）')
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
    for(const key of roleNames) {
      const card=roleSelect(key).closest('[data-role-card]')
      let summary=card.querySelector('.ob-profile-summary')
      if(!summary) {summary=el('div','ob-profile-summary ao-text-meta');card.append(summary)}
      const value=p[key]
      summary.replaceChildren()
      if(!value) {summary.append('模型、强度与权限：保留项目默认');continue}
      const permission=value.permissionMode==='read-only'?'只读':value.permissionMode==='workspace-write'?'工作区可写':'保留项目权限'
      const unknown=unverifiedModel(value.id)
      const effortTemplate=templateFor(value.id) && !Object.hasOwn(drafts.get(value.id) ?? {},'effort')
      summary.append(el('p',null,(unknown?'模板模型：':'模型：')+(value.model || '未指定')+
        (effortTemplate?' · 模板强度：':' · 强度：')+(value.effort || '默认')+' · 权限：'+permission))
      if(unknown || !value.model?.trim())summary.append(el('p','ob-model-warning',
        (unknown?'项目实际型号尚未核实，可能':'')+'继承本机 CLI 默认模型，未锁定型号，建议显式指定模型与强度，避免意外消耗非预期额度。'))
      const edit=button('调整此配置')
      edit.dataset.size='sm'
      edit.addEventListener('click',()=>editProfile(value))
      summary.append(edit)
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
    showGovernance()
    if (sameBaseline && !afterFailure) for (const box of switches) {
      const key=box.dataset.governance
      if (!box.disabled && Object.hasOwn(changed,key)) box.checked=changed[key]
    }
    show('onboarding-complete-banner',false)
    drawFolder()
    if (confirmSettings) {
      goTo(2)
      fail('项目或设置已变化，请核对当前开关，再点「确认设置并继续」。')
    }
  }
  function drawGitGuide() {
    const fresh = picker?.status==='non-git', unborn = picker?.repoState==='unborn-head'
    const canInitEmpty = fresh && picker?.canInitEmpty===true && typeof projects?.initEmpty==='function'
    show('preflight-nongit-guide',fresh || unborn)
    show('init-empty-dir-btn',canInitEmpty)
    if (!fresh && !unborn) return
    label('ob-git-title',canInitEmpty?'空文件夹 · 可一键初始化 Git 与可信基线':fresh?'未初始化 Git · 不会自动执行 git init':'尚无提交 · 不要重复初始化')
    // cmd expands percent variables even inside quotes. Do not generate a
    // command that could resolve to a different directory.
    const safe = /^[a-z]:[\\/]/i.test(picker.path) && !/["%!\x00-\x1f]/.test(picker.path)
    const commands = [safe ? 'cd /d "'+picker.path+'"' : '请在目标文件夹中打开 cmd 并手动核实路径。']
    if (fresh) commands.push('git init -b main')
    commands.push('git diff --cached --quiet','git commit --allow-empty -m "chore: initial baseline"')
    label('nongit-cmd-text',commands.join(' && '))
    $('copy-nongit-cmd-btn').disabled=!safe
    $('init-empty-dir-btn').disabled=busy||selecting||!canInitEmpty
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
    $('step2-next-btn').firstChild.data=confirmSettings?'确认设置并继续':'下一步：确认项目文件夹'
    $('enter-workbench-btn').disabled=busy||selecting||!readyToEnter()
    label('step3-foot-status',confirmSettings?'请返回第二步确认当前项目设置':canEnter()?'只读预检通过 · '+name+(drafts.size?' · 将保存 '+drafts.size+' 项配置':''):picker?'目录尚未通过只读预检':'请选择本地项目文件夹')
    label('rail-meta-3',picker?name+(picker.isGit?' · Git 就绪':' · 需处理'):'尚未选择目录')
    label('ob-status-target','目标：'+path)
    addStepState()
  }
  async function preflightRecent(id,focus=false) {
    if (busy) return
    const seq=++checked;clearError()
    selecting=true;$('enter-workbench-btn').disabled=true
    try {
      const target=await projects.preflight(id)
      if(seq!==checked)return
      selectTarget(target)
      if(focus)all('[data-recent-id]').find(e=>e.dataset.recentId===id)?.focus()
    } catch(e){if(seq===checked){selectTarget(null);fail(e)}}
    finally {
      if (seq===checked) {
        selecting=false
        drawGitGuide()
        $('enter-workbench-btn').disabled=busy||!readyToEnter()
      }
    }
  }
  async function browse(control) {
    if (busy) return
    return runControl(control,async()=>{
      const seq=++checked
      selecting=true;$('enter-workbench-btn').disabled=true
      let target
      try { target=await projects.pickFolder() }
      catch(e) {if(seq===checked) selectTarget(null);throw e}
      finally {if (seq===checked){selecting=false;$('enter-workbench-btn').disabled=busy||!readyToEnter()}}
      if(!target||seq!==checked)return
      selectTarget(target)
      if (step===2 && !canEnter()) goTo(3)
      else $('ob-tab-'+step).focus()
    })
  }
  function openWizard(n,origin) {
    drafts.clear();closeEditor();choices()
    wizardOrigin=origin
    confirmSettings=false
    if (current) picker=null
    showGovernance()
    if (current && n===1) void preflightRecent(current.id)
    setPopover(false)
    clearError()
    setScreen(true)
    goTo(n)
    drawFolder()
    if(!probeDone && !probing)void probe()
  }
  async function copy(text) {
    try {await window.board.copyText(text);toast('已复制到剪贴板')}
    catch(e){fail(e)}
  }
  async function submit() {
    if(!readyToEnter()||busy||selecting)return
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
    openWizard(3,trigger)
    void browse($('step3-browse-btn'))
  })
  $('switcher-reopen-onboarding').addEventListener('click',()=>openWizard(1,trigger))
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
      if(wizard.hidden)openWizard(3,trigger)
      else goTo(3)
      void browse($('step3-browse-btn'))
      return
    }
    if(wizard.hidden||e.target.closest?.('input,textarea,select'))return
    if(e.altKey && ['1','2','3'].includes(e.key)) {e.preventDefault();goTo(Number(e.key))}
    if(e.key==='Escape' && current && !busy){e.preventDefault();setScreen(false);(wizardOrigin ?? trigger).focus()}
  })
  $('reprobe-btn').addEventListener('click',()=>{clearError();void probe()})
  for(const role of roleNames) {
    roleSelect(role).addEventListener('change',()=>roleSummary(role))
    roleSelect(role).addEventListener('focus',()=>roleSummary(role))
  }
  for(const n of all('[data-focus-role]'))n.addEventListener('click',()=>roleSelect(n.dataset.focusRole).focus())
  $('ob-pick-project').addEventListener('click',e=>void browse(e.currentTarget))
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
        if (busy || selecting) return
        confirmSettings=false;clearError();drawFolder()
      }
      goTo(destination)
    })
  }
  $('step3-browse-btn').addEventListener('click',e=>void browse(e.currentTarget))
  $('pick-valid-git-btn').addEventListener('click',e=>void browse(e.currentTarget))
  $('init-empty-dir-btn').addEventListener('click',e=>{
    if (!picker || busy || selecting || picker.canInitEmpty!==true || typeof projects?.initEmpty!=='function') return
    const targetId = picker.id
    void runControl(e.currentTarget,async()=>{
      const seq=++checked
      picker={...picker,canInitEmpty:false} // One attempt per explicit folder pick, even on failure.
      selecting=true;$('enter-workbench-btn').disabled=true;$('init-empty-dir-btn').disabled=true
      try {
        const next=await projects.initEmpty(targetId)
        if (seq!==checked) return
        selectTarget(next)
        toast('已完成空文件夹初始化并建立初始提交')
      } finally {
        if (seq===checked) {selecting=false;drawFolder()}
      }
    })
  })
  $('recheck-folder-btn').addEventListener('click',()=>{if(picker)void preflightRecent(picker.id)})
  $('step3-copy-path-btn').addEventListener('click',()=>{if(picker)void copy(picker.path)})
  $('copy-nongit-cmd-btn').addEventListener('click',()=>void copy($('nongit-cmd-text').textContent))
  $('copy-init-btn').addEventListener('click',()=>void copy($('ob-project-init').textContent))
  $('enter-workbench-btn').addEventListener('click',submit)
  $('ob-skip-btn').addEventListener('click',()=>{if(current&&!busy){setScreen(false);(wizardOrigin ?? trigger).focus()}})
  fetchList().then(data=>{
    if(current){setScreen(false);if(data.error)toast(data.error,{error:true});return}
    picker=data.suggested ?? null
    openWizard(1,null)
    if (data.error) fail(data.error)
    else if (picker) void preflightRecent(picker.id)
  }).catch(e=>{setScreen(true);fail(e)})
})()
