'use strict'
globalThis.boardAssurance=(()=>{
  let refreshPanel=null
  function profileText(p) {
    return [p.name || p.id, p.model, p.effort,
    p.permissionMode === 'read-only' ? '只读' : p.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ')
  }
  function element(tag,text,cls) {
    const n=document.createElement(tag)
    if(text!=null) n.textContent=text
    if(cls) n.className=cls
    return n
  }
  function control(text,act) {
    const b=element('button',text);b.type='button';b.onclick=act;return b
  }
  const names={review:'质量验收',git:'Git 集成'}
  const decisions={pass:'通过',changes:'需要返工',blocked:'受阻',pending:'等待结论'}
  const states={running:'执行中',review:'待验收',failed:'失败',blocked:'受阻',done:'已完成',waiting:'等待依赖',queued:'待派单',cancelled:'已取消'}
  function shortRevision(value) {
    const revision=typeof value==='string'?value:''
    if(!revision)return '版本未读取'
    return revision.length>24?revision.slice(0,11)+'…'+revision.slice(-11):revision
  }
  function repairLimitView(data) {
    const raw=data?.repairLimit
    if(!raw || typeof raw!=='object')return null
    const limit=Number.isSafeInteger(raw.limit)&&raw.limit>0?raw.limit:3
    const count=Number.isSafeInteger(raw.count)&&raw.count>=0?raw.count:0
    const queued=raw.queued===true,passed=raw.passed===true
    const blocked=raw.blocked===true||count>=limit
    const revision=typeof raw.revision==='string'?raw.revision:''
    const needsConfirmation=blocked&&!queued&&!passed
    return {count,limit,blocked,queued,passed,needsConfirmation,revision,
      runId:typeof raw.runId==='string'?raw.runId:'',
      headline:'连续退回 '+count+' / '+limit+' 次',
      detail:passed?'当前版本已通过质量复核。':
        queued?'当前版本已有排队中的质量复核，不会重复发起。':
        needsConfirmation?'已达到项目上限，新的付费质量复核会先请求明确授权。':
        '再退回 '+(limit-count)+' 次将暂停发起新的付费质量复核。',
      guidance:needsConfirmation?'可先修正代码、查看角色记录，或手动验收。确认放行只对当前版本生效一次。':''}
  }
  function openAssurance(ctx,preferred) {
    const root=element('div',null,'assurance-panel'),picker=element('select'),cards=element('div',null,'assurance-roles'),
      limitPanel=element('div'),listing=element('div'),actions=element('div',null,'actions'),
      confirmPanel=element('div'),status=element('p','','subtle')
    const label=element('label',null,'field');label.append(element('span','来源工单'),picker)
    picker.append(new Option('选择要查看或验收的工单',''))
    for(const t of ctx.snapshot.tasks.filter(t=>(t.kind||'worker')==='worker')) picker.append(new Option(t.title+' · '+(states[t.status]||t.status),t.id))
    picker.value=[...picker.options].some(o=>o.value===preferred?.id)?preferred.id:''
    root.append(cards,limitPanel,label,actions,confirmPanel,status,listing);ctx.openDialog('验收与集成',[root])
    let generation=0,busy=false,pendingMode=null,pendingRetry=null
    function clearConfirmation() {
      confirmPanel.replaceChildren();pendingMode=null;pendingRetry=null
    }
    function renderLimit(view) {
      limitPanel.replaceChildren()
      if(!view)return
      limitPanel.append(element('strong',view.headline,view.needsConfirmation?'problem':''))
      if(view.revision)limitPanel.append(element('p','当前版本 '+shortRevision(view.revision),'mono subtle'))
      limitPanel.append(element('p',view.detail,'subtle'))
      if(view.guidance)limitPanel.append(element('p',view.guidance,'subtle'))
    }
    function confirmationBox(title,lines,onConfirm) {
      confirmPanel.replaceChildren()
      const box=element('div',null,'problem'),note=element('input')
      note.type='text';note.placeholder='放行说明（可选）'
      box.append(element('strong',title))
      for(const line of lines)box.append(element('p',line))
      box.append(note)
      const row=element('div',null,'actions')
      const confirm=control('确认并继续本次复核',()=>onConfirm(note.value))
      const cancel=control('取消',()=>clearConfirmation())
      row.append(confirm,cancel);box.append(row);confirmPanel.append(box)
      return confirm
    }
    function askRequest(mode,view) {
      if(!view?.needsConfirmation)return submit(mode)
      if(!view.revision)return ctx.notify('无法读取当前交付版本，请刷新后重试')
      pendingMode=mode;pendingRetry=null
      confirmationBox('确认只放行本次质量复核',[
        '连续退回 '+view.count+' / '+view.limit+' 次。',
        '授权只绑定当前版本 '+shortRevision(view.revision)+' 和随后发出的这次请求。',
        '可先修正代码、查看角色记录，或手动验收；取消不会发起复核。'
      ],note=>submit(pendingMode,{revision:view.revision,note}))
    }
    async function submit(mode,approval) {
      if(busy)return
      const task=ctx.snapshot.tasks.find(t=>t.id===picker.value)
      if(!task)return
      busy=true;picker.disabled=true;for(const b of actions.children)b.disabled=true
      clearConfirmation()
      try {
        const payload={id:task.id,expectedRevision:task.revision,mode,requestId:crypto.randomUUID()}
        if(approval)payload.repairOverride={acknowledged:true,revision:approval.revision,note:approval.note||''}
        await ctx.call('assurance.request',payload)
        await ctx.refresh()
        ctx.notify(mode==='integrate'?'已授权这版交付通过两项验收后合并':'已请求质量验收')
      } catch(e){ctx.notify(e.message)}
      finally{busy=false;picker.disabled=false;await read()}
    }
    async function retry(child,profileId,approval) {
      if(busy)return
      busy=true
      try {
        const payload={id:child.id,expectedRevision:child.revision,requestId:crypto.randomUUID()}
        if(profileId)payload.profileId=profileId
        if(approval)payload.repairOverride={acknowledged:true,revision:approval.revision,note:approval.note||''}
        await ctx.call('assurance.retry',payload)
        await ctx.refresh()
      } catch(e){ctx.notify(e.message)}
      finally{busy=false;await read()}
    }
    function askRetry(child,role,view,profileId) {
      if(!(role.roleId==='review'&&view?.needsConfirmation))return retry(child,profileId)
      if(!role.revision)return ctx.notify('无法读取这次复核的交付版本，请刷新后重试')
      pendingRetry={child,role,profileId};pendingMode=null
      confirmationBox('确认在同一版本再复核一次',[
        '连续退回 '+view.count+' / '+view.limit+' 次。',
        '授权只绑定版本 '+shortRevision(role.revision)+' 和这次重试请求。',
        '可先修正代码、查看角色记录，或手动验收；取消不会发起复核。'
      ],note=>retry(pendingRetry.child,pendingRetry.profileId,{revision:role.revision,note}))
    }
    async function read() {
      const version=++generation,id=picker.value
      status.textContent='正在读取角色记录'
      try {
        const data=await ctx.call('assurance.state',id?{id}:{})
        if(version!==generation)return
        cards.replaceChildren()
        for(const role of data.roles) {
          const c=element('article',null,'plugin'),profile=ctx.snapshot.profiles.find(p=>p.id===role.profileId)
          c.append(element('h3',names[role.id]),element('p',role.enabled?'已启用':'已关闭'),
            element('p',profileText(profile || {id: role.profileId}),'subtle'))
          cards.append(c)
        }
        actions.replaceChildren();listing.replaceChildren()
        const task=ctx.snapshot.tasks.find(t=>t.id===id),view=repairLimitView(data)
        renderLimit(view)
        if(task?.status==='review') {
          const quality=control('交给质量验收',()=>askRequest('quality',view))
          const integrate=control('质量通过后交给 Git 合并',()=>askRequest('integrate',view))
          quality.disabled=busy||!data.roles.find(r=>r.id==='review')?.enabled
          integrate.disabled=quality.disabled||!data.roles.find(r=>r.id==='git')?.enabled
          actions.append(quality,integrate)
        }
        status.textContent=data.plan?.integrate?'此版本已获合并授权，两份角色结论通过后执行。':task?'合并由项目总控授权。':'在项目架构中可以更换这两个角色的执行配置。'
        for(const r of data.history||[]) {
          const card=element('article',null,'plugin'),child=ctx.snapshot.tasks.find(t=>t.id===r.childTaskId)
          card.append(element('h3',(names[r.roleId]||r.roleId)+' · '+(decisions[r.decision]||states[child?.status]||'等待结论')),
            element('p','来源执行 '+r.runId+' · 复核版本 '+r.revision,'mono subtle'))
          for(const evidence of r.evidence||[])card.append(element('p',evidence))
          if(r.lastError && !(r.evidence||[]).includes(r.lastError))card.append(element('p',r.lastError))
          if(child)card.append(control('打开角色工单 · '+child.id,()=>ctx.selectTask(child.id)))
          if(child && task?.status==='review' && data.latest[r.roleId]?.id===r.id && r.decision!=='pass' &&
            ['review','changes_requested','failed','blocked','cancelled'].includes(child.status)) {
            const label=element('label','本次验收执行配置'),profile=element('select')
            const defaultOption=element('option','沿用角色设置');defaultOption.value='';profile.append(defaultOption)
            for(const item of ctx.snapshot.profiles||[]){
              const option=element('option',profileText(item));option.value=item.id;profile.append(option)
            }
            label.append(profile)
            const retryButton=control('重新运行这项验收',()=>askRetry(child,r,view,profile.value))
            card.append(label,retryButton)
          }
          listing.append(card)
        }
        for(const repair of data.repairs||[]) {
          const child=ctx.snapshot.tasks.find(t=>t.id===repair.id)
          if(child) listing.append(control('关联返工单 · '+child.id+' · '+(states[child.status]||child.status),()=>ctx.selectTask(child.id)))
        }
        if(!data.history?.length && task)listing.append(element('p','该工单尚无专门的角色验收记录。','subtle'))
        actions.append(control('刷新记录',read))
      } catch(e){if(version===generation)status.textContent=e.message}
    }
    let signature
    refreshPanel=()=>{
      if(!root.isConnected || !root.closest('dialog')?.open){refreshPanel=null;return}
      const related=ctx.snapshot.tasks.filter(t=>t.id===picker.value || t.sourceTaskId===picker.value)
      const next=JSON.stringify([picker.value,related.map(t=>[t.id,t.revision,t.status]),ctx.snapshot.lastAcceptance?.at,
        ctx.snapshot.modules.filter(m=>m.id==='review'||m.id==='git').map(m=>[m.id,m.revision])])
      if(next!==signature && !busy){signature=next;void read()}
    }
    picker.onchange=()=>{signature=undefined;clearConfirmation();refreshPanel?.()}
    refreshPanel()
  }
  async function openPreflight(ctx, task) {
    const root=element('div',null,'assurance-panel')
    root.append(element('p','正在核对交付版本和测试记录…'))
    ctx.openDialog('程序预检',[root])
    try {
      const report=await ctx.call('quality.preflight',{id:task.id})
      const checked={clean:'通过',issues:'发现问题',error:'读取失败'}[report.gitCheck.status]
      root.replaceChildren(element('h3',task.title),
        element('p','交付版本 '+report.source.revision,'mono subtle'),
        element('p','改动 '+report.changed.count+' 个文件 · Git 差异检查'+checked))
      for(const issue of [...report.gitCheck.issues,report.gitCheck.error].filter(Boolean).slice(0,10))root.append(element('pre',issue))
      const commands=report.tests.directed
      root.append(element('h4','建议的定向检查'))
      if(!commands.length)root.append(element('p','当前改动没有匹配到定向测试。'))
      for(const item of commands.slice(0,8))root.append(element('code',item.command),element('p',item.reason,'subtle'))
      for(const item of (report.verification.reuse||[]).slice(0,8))root.append(element('p','同版实测 · '+item.command))
      for(const record of (report.verification.manual||[]).slice(0,4))root.append(element('p','人工登记 · '+record.summary))
    } catch(error){root.replaceChildren(element('p',error.message,'problem'))}
  }
  return {openAssurance,openPreflight,refreshOpen:()=>refreshPanel?.(),repairLimitView}
})()
