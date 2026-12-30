'use strict'
globalThis.boardAssurance=(()=>{
  let refreshPanel=null
  let currentPanel=null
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
    const b=element('button',text,'ao-btn');b.type='button';b.onclick=act;return b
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
  const isHash=value=>typeof value==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
  const isRevision=value=>typeof value==='string'&&value.split('/').length===2&&value.split('/').every(isHash)
  const isBranch=value=>typeof value==='string'&&value.trim()===value&&value.length>0&&!/[\s\x00-\x1f\x7f]/.test(value)
  const validRevision=value=>Number.isSafeInteger(value)&&value>=0
  const latestRun=(snapshot,id)=>(snapshot.runs??[]).find(run=>run.taskId===id)
  const invalidRecord=value=>[value,value?.data,value?.meta].some(item=>item&&(
    item.truncated===true||item.identityOmitted===true||item.historicalOnly===true||item.superseded===true||item.cancelled===true||item.incomplete===true))
  const fullEvent=event=>!invalidRecord(event)
  function matchingDetail(task,detail) {
    return task&&validRevision(task.revision)&&detail?.task?.id===task.id&&
      detail.task.revision===task.revision&&detail.task.status===task.status
  }
  function deliveryPolicy(snapshot,task,state,detail,checked) {
    const project=snapshot.project,policy=project?.policy
    const detailTask=matchingDetail(task,detail)?detail.task:null
    const supplied=values=>values.filter(value=>value!==undefined)
    const projectManual=supplied([policy?.manualAcceptance,project?.manualAcceptance])
    const taskManual=supplied([state.manualAcceptance,task?.manualAcceptance,detailTask?.manualAcceptance])
    const holds=supplied([state.mergeHold,task?.mergeHold,detailTask?.mergeHold])
    const statuses=supplied([state.mergeStatus,task?.mergeStatus,detailTask?.mergeStatus])
    const emergency=supplied([policy?.emergencyRevocation,project?.emergencyRevocation])
    const validHold=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value)&&typeof value.active==='boolean'&&
      (value.reason===undefined||typeof value.reason==='string'))
    const distinct=values=>new Set(values).size
    const conflict=projectManual.some(value=>typeof value!=='boolean')||taskManual.some(value=>typeof value!=='boolean')||
      holds.some(value=>!validHold(value))||statuses.some(value=>!['merged','pending_manual','verifying_publish','unverified','no_changes'].includes(value))||
      emergency.some(value=>typeof value!=='boolean')||distinct(projectManual)>1||distinct(taskManual)>1||
      distinct(holds.filter(validHold).map(value=>value.active))>1||distinct(statuses)>1||distinct(emergency)>1
    const hold=holds.find(value=>validHold(value)&&value.active)
    const revoked=emergency.includes(true)
    const run=task&&latestRun(snapshot,task.id)
    const detailedRun=detailTask?detail.runs?.[0]:null
    const readonly=run?.isolation==='shared-readonly'||detailedRun?.isolation==='shared-readonly'
    const runFields=run&&detailedRun&&run.id===detailedRun.id&&detailedRun.taskId===task.id&&run.target===detailedRun.target
    const exact=[state.taskId,state.repairLimit?.taskId].every(id=>id===undefined||id===task?.id)&&
      runFields&&checked?.stale!==true&&checked?.runId===run.id&&checked.taskRevision===task.revision&&isRevision(checked.revision)&&
      (state.runId??state.repairLimit?.runId)===run.id&&(state.revision??state.repairLimit?.revision)===checked.revision

    const plan=state.plan,mirror=detail?.acceptancePlan
    const planBound=exact&&plan?.taskId===task.id&&plan.runId===run.id&&plan.revision===checked.revision&&
      mirror?.runId===plan.runId&&mirror.revision===plan.revision&&isHash(plan.targetHead)&&mirror.targetHead===plan.targetHead
    const preexisting=plan?.integrate===true||mirror?.integrate===true
    const clearGrant=detailTask&&(plan===null&&mirror===null||
      planBound&&plan.integrate===false&&(mirror.integrate===undefined||mirror.integrate===false))
    const unknownGrant=!clearGrant&&!preexisting
    const reported=statuses.includes('verifying_publish')?'verifying_publish':conflict?'unverified':statuses[0]
    const policyClear=exact&&!readonly&&!preexisting&&!unknownGrant&&projectManual.length>0&&projectManual.every(value=>value===false)&&
      holds.length>0&&holds.every(value=>validHold(value)&&!value.active)&&
      taskManual.every(value=>value===false)&&!statuses.length&&!conflict&&!revoked
    const constraints=[
      projectManual.includes(true)?'项目已开启手工验收':'',
      taskManual.includes(true)?'该工单要求手工验收':'',
      hold?'用户或工单限制：'+(hold.reason||'禁止合入，原因未上报'):'',
      revoked?'项目已紧急撤销写入授权':'',
      conflict?'限制信息有冲突或格式无效，暂不授权合入':'',
      readonly?'共享只读执行不运行验收角色':'',
      preexisting?'已有集成授权，正在核对合入结果；此处不会重新请求或重试验收角色':''
    ].filter(Boolean)
    if(!constraints.length)constraints.push(policyClear?'正常流程：按项目门禁自动本地合入':
      !projectManual.length&&!taskManual.length&&!holds.length
        ? '旧服务限制未完整上报；仅参考旧选项：'+(policy?.autoMerge===true?'登记通过后可能合入':policy?.autoMerge===false?'关闭登记后自动合入':'未读取')
        : '当前无法确认在此发起合入所需的条件')
    const terminal=statuses.includes('merged')||statuses.includes('no_changes')||statuses.includes('verifying_publish')
    return {reported,constraints,policyClear,exact,hardStop:conflict||revoked||terminal||readonly,pendingGrant:preexisting,retained:preexisting||unknownGrant,
      blocking:conflict||revoked||terminal||readonly||projectManual.includes(true)||taskManual.includes(true)||Boolean(hold)||reported==='pending_manual'}
  }
  function deliveryFacts(snapshot,task,data,detail,checked,lane) {
    const run=matchingDetail(task,detail)?detail.runs?.[0]:null
    const reportedRun=latestRun(snapshot,task.id)
    const currentRun=run?.taskId===task.id&&typeof run.id==='string'&&run.id&&run.id===reportedRun?.id?run.id:''
    const target=currentRun&&isBranch(run.target)&&run.target===reportedRun.target?run.target:''
    const runEvents=currentRun?(detail.events?.items??[]).filter(event=>event.taskId===task.id&&event.runId===currentRun)
      .sort((a,b)=>b.seq-a.seq):[]
    const events=runEvents.filter(fullEvent)
    // Reject ambiguous same-run receipts, including truncated versions and old reconciliations.
    const acceptanceRecords=task.status==='done'?runEvents.filter(event=>event.type==='task.accepted'):[]
    const accepted=acceptanceRecords.length===1?acceptanceRecords[0]:null
    const receipt=accepted?.data
    const acceptedAt=Date.parse(accepted?.at),transitionAt=Date.parse(task.updatedAt)
    const runAt=Date.parse(run?.updatedAt)
    const currentTransition=task.updatedAt===detail?.task?.updatedAt&&run?.updatedAt===reportedRun?.updatedAt&&
      Number.isFinite(runAt)&&Number.isFinite(acceptedAt)&&Number.isFinite(transitionAt)&&
      runAt<=transitionAt&&acceptedAt>=transitionAt&&acceptedAt-transitionAt<=2000
    // Classic viewSnapshot strips commitHash. The detail run is still required to
    // corroborate the same scoped run, target and time; an explicit mismatch is not an omission.
    const sourceCommitMatches=hash=>isHash(hash)&&hash===run?.commitHash&&
      (!Object.hasOwn(reportedRun,'commitHash')||hash===reportedRun.commitHash)
    const eligible=accepted&&Number.isSafeInteger(accepted.seq)&&accepted.seq>0&&
      run?.status==='succeeded'&&reportedRun?.status==='succeeded'&&fullEvent(accepted)
    const ambiguousIdentity=(detail?.events?.items??[]).some(event=>event.type==='task.accepted' &&
      (!event.taskId||event.taskId===task.id)&&(!event.taskId||!event.runId))
    const exactReceipt=eligible&&!ambiguousIdentity&&receipt&&currentTransition&&validRevision(task.revision)&&
      validRevision(receipt.taskRevision)&&receipt.taskRevision+1===task.revision&&receipt.runId===currentRun&&
      receipt.historicalOnly===false&&accepted.at===task.updatedAt&&accepted.at===run.updatedAt&&
      typeof receipt.operationId==='string'&&receipt.operationId.trim()&&
      typeof receipt.deliveryKey==='string'&&receipt.deliveryKey.trim()&&
      isHash(receipt.mergedTree)&&isHash(receipt.newRef)&&receipt.mergedTree.length===receipt.newRef.length&&
      receipt.merged===receipt.newRef&&receipt.projectCommit===receipt.newRef&&
      sourceCommitMatches(receipt.commit)
    const merged=exactReceipt&&receipt.changed===true&&target&&receipt.targetRef==='refs/heads/'+target&&
      isHash(receipt.projectCommit)&&receipt.projectCommit===receipt.newRef&&isHash(receipt.oldRef)&&receipt.oldRef!==receipt.newRef&&
      isHash(receipt.commit)&&receipt.commit===run.commitHash&&
      isRevision(receipt.reviewedRevision)
    const journalEmpty=exactReceipt&&receipt.changed===false&&target&&receipt.targetRef==='refs/heads/'+target&&
      isHash(receipt.oldRef)&&receipt.oldRef===receipt.newRef&&receipt.projectCommit===receipt.newRef&&
      isHash(receipt.commit)&&receipt.commit===run.commitHash
    // The bounded timestamp check is for the two legacy SQL paths where Store.event
    // obtains its own timestamp after markTask. They carry no journal revision.
    const directEmpty=eligible&&!ambiguousIdentity&&currentTransition&&target&&receipt?.changed===false&&
      ['operationId','deliveryKey','taskRevision','runId','targetRef','oldRef','newRef','mergedTree'].every(key=>receipt[key]===undefined)&&
      (receipt.historicalOnly===undefined||receipt.historicalOnly===false)&&
      (receipt.sharedReadonly===true&&receipt.emptyFork!==true&&run.isolation==='shared-readonly'&&
        reportedRun.isolation==='shared-readonly'&&receipt.isolation==='shared-readonly'&&isHash(receipt.isolationBase)&&
        receipt.isolationBase===(run.isolationBase??run.base)&&receipt.reviewedRevision?.split('/')[0]===receipt.isolationBase&&
        !run.commitHash&&!reportedRun.commitHash&&receipt.commit===undefined&&receipt.projectCommit===undefined&&receipt.merged===undefined||
       receipt.emptyFork===true&&receipt.sharedReadonly!==true&&task.kind==='worker'&&
        typeof task.sourceTaskId==='string'&&task.sourceTaskId===detail.task.sourceTaskId&&
        sourceCommitMatches(receipt.commit)&&
        isHash(receipt.projectCommit)&&receipt.projectCommit===receipt.merged)
    const empty=(journalEmpty||directEmpty)&&isRevision(receipt.reviewedRevision)
    const checkedRevision=checked?.stale!==true&&currentRun&&checked?.runId===currentRun&&
      checked.taskRevision===task.revision&&isRevision(checked.revision)?checked.revision:''
    const revision=merged||empty?receipt.reviewedRevision:checkedRevision
    const row=data.latest?.review
    const child=typeof row?.childTaskId==='string'?latestRun(snapshot,row.childTaskId):null
    const childTask=snapshot.tasks?.find(item=>item.id===row?.childTaskId)
    // Match Core childBinding: one owner is required; neither supplied owner may disagree.
    const sourceOwner=String(childTask?.sourceTaskId??'').trim(), parentOwner=String(childTask?.parentId??'').trim()
    const childBound=(sourceOwner===task.id||parentOwner===task.id)&&
      (!sourceOwner||sourceOwner===task.id)&&(!parentOwner||parentOwner===task.id)&&
      (!childTask?.kind||String(childTask.kind)==='review')
    const currentReview=revision&&row?.roleId==='review'&&row.taskId===task.id&&row.runId===currentRun&&row.revision===revision&&
      row.head===revision.split('/')[0]&&(row.tree===undefined||row.tree===revision.split('/')[1])&&
      !invalidRecord(row)&&row.status===row.decision&&['pass','changes','blocked'].includes(row.decision)&&
      typeof row.childRunId==='string'&&row.childRunId&&child?.id===row.childRunId&&child.status==='succeeded'&&
      childTask&&childBound&&!['failed','cancelled','superseded'].includes(childTask.status)
    const manual=revision?events.find(event=>fullEvent(event)&&event.type==='review.recorded'&&event.data?.revision===revision&&
      typeof event.data.passed==='boolean'):null
    const tests=revision?events.filter(event=>fullEvent(event)&&event.type==='preflight.verification'&&event.data?.measured===true&&event.data.revision===revision):[]
    const reported=lane.reported
    const confirmedMerge=merged&&(reported===undefined||reported==='merged')
    const confirmedEmpty=empty&&(reported===undefined||reported==='no_changes')
    const mergeLabel=reported==='verifying_publish'?'正在核对合入结果':confirmedMerge?'已合入本地 '+target:
      confirmedEmpty?'无改动 · 未写入目标分支':reported==='pending_manual'&&task.status==='review'?
        '尚未合入 · 待手工验收':lane.pendingGrant?'正在核对合入结果':'合入状态待核实'
    return {revision,target,commit:confirmedMerge?receipt.projectCommit:'',
      mergeLabel,constraints:lane.constraints,manual,tests,
      quality:currentReview&&decisions[row.decision]?'质量'+decisions[row.decision]:
        data.roles?.some(role=>role.id==='review'&&role.enabled===false)?'质量角色未启用':'质量结论待核实',
      time:accepted?.at||(currentReview&&(row.updatedAt||row.finishedAt))||task.updatedAt||'未上报'}
  }
  function factsLogs(task,detail) {
    if(!task||detail?.task?.id!==task.id||detail.task.revision!==task.revision)return []
    return (detail.events?.items??[]).filter(event=>event.taskId===task.id&&typeof event.message==='string'&&
      ['preflight.verification','review.recorded','task.accepted','integration.blocked'].includes(event.type))
  }
  function openAssurance(ctx,preferred) {
    const root=element('div',null,'assurance-panel ao-assurance'),picker=element('select',null,'ao-select'),
      summary=element('div',null,'ao-assurance__summary'),cards=element('div',null,'assurance-roles ao-assurance__roles'),
      limitPanel=element('div'),listing=element('div'),actions=element('div',null,'actions ao-assurance__actions'),
      confirmPanel=element('div'),status=element('p','','ao-assurance__status'),logs=element('details',null,'ao-assurance__logs')
    const label=element('label',null,'field ao-assurance__selector');label.append(element('span','来源工单'),picker)
    status.setAttribute?.('role','status')
    logs.append(element('summary','原始证据与角色记录'),listing)
    root.append(label,summary,actions,status,confirmPanel,limitPanel,logs)
    listing.append(cards)
    let generation=0,busy=false,pendingMode=null,pendingRetry=null,signature,optionKey,activePolicy
    currentPanel=root
    const attached=()=>currentPanel===root&&root.isConnected&&root.closest('dialog')?.open
    const isOpen=()=>attached()&&ctx.snapshot&&ctx.connected!==false
    const taskFor=id=>ctx.snapshot?.tasks?.find(t=>t.id===id)
    function syncOptions(id) {
      const tasks=(ctx.snapshot?.tasks??[]).filter(t=>(t.kind||'worker')==='worker')
      const key=JSON.stringify(tasks.map(t=>[t.id,t.title,t.status]))
      if(key!==optionKey) {
        picker.replaceChildren(new Option('选择要查看或验收的工单',''),
          ...tasks.map(t=>new Option(t.title+' · '+(states[t.status]||t.status),t.id)))
        optionKey=key
      }
      const next=tasks.some(t=>t.id===id)?id:''
      if(picker.value!==next)picker.value=next
    }
    syncOptions(preferred?.id)
    ctx.openDialog('验收与集成',[root])
    const alive=(version,id)=>Boolean(isOpen()&&version===generation&&picker.value===id)
    function waiting(text,clearLogs=false) {
      activePolicy=null
      summary.replaceChildren()
      limitPanel.replaceChildren()
      actions.replaceChildren()
      status.textContent=text
      if(clearLogs) {
        listing.replaceChildren(cards)
        cards.replaceChildren()
        logs.open=false
      }
    }
    function step(title,value) {
      const node=element('section',null,'ao-assurance__fact')
      node.append(element('h3',title),element('p',value))
      summary.append(node)
      return node
    }
    function hashLine(node,name,value) {
      if(!value)return
      const row=element('div',null,'ao-assurance__hash')
      const code=element('code',shortRevision(value))
      code.setAttribute?.('aria-label',name+' '+value)
      row.append(element('span',name),code)
      if(ctx.copyText)row.append(control('复制'+name,async()=>{
        if(!isOpen()||!row.isConnected)return
        try {await ctx.copyText(value);if(isOpen())ctx.notify(name+'已复制')}
        catch(e){if(isOpen())ctx.notify(e.message)}
      }))
      node.append(row)
    }
    function clearConfirmation() {
      confirmPanel.replaceChildren();pendingMode=null;pendingRetry=null
    }
    function renderLimit(view) {
      limitPanel.replaceChildren()
      if(!view)return
      limitPanel.append(element('strong',view.headline,view.needsConfirmation?'problem':''))
      if(view.revision)limitPanel.append(element('p','复核门槛参考版本 '+shortRevision(view.revision),'ao-assurance__mono'))
      limitPanel.append(element('p',view.passed?'复核门槛已放行；当前交付结论以首屏核对为准。':view.detail,'subtle'))
      if(view.guidance)limitPanel.append(element('p',view.guidance,'subtle'))
    }
    function confirmationBox(title,lines,onConfirm) {
      confirmPanel.replaceChildren()
      const box=element('div',null,'problem'),note=element('input',null,'ao-input')
      note.type='text';note.placeholder='放行说明（可选）';note.setAttribute?.('aria-label','放行说明（可选）')
      box.append(element('strong',title))
      for(const line of lines)box.append(element('p',line))
      box.append(note)
      const row=element('div',null,'actions')
      const version=generation,id=picker.value,revision=taskFor(id)?.revision
      const confirm=control('确认并继续本次复核',()=>{
        if(alive(version,id)&&taskFor(id)?.revision===revision&&(pendingMode||pendingRetry))onConfirm(note.value)
      })
      const cancel=control('取消',()=>clearConfirmation())
      row.append(confirm,cancel);box.append(row);confirmPanel.append(box)
      note.focus?.()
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
      if(busy||!isOpen()||!activePolicy?.(mode))return
      const task=taskFor(picker.value)
      if(!task)return
      busy=true;picker.disabled=true;for(const b of actions.children)b.disabled=true
      clearConfirmation()
      try {
        const payload={id:task.id,expectedRevision:task.revision,mode,requestId:crypto.randomUUID()}
        if(approval)payload.repairOverride={acknowledged:true,revision:approval.revision,note:approval.note||''}
        await ctx.call('assurance.request',payload)
        await ctx.refresh()
        if(isOpen())ctx.notify(mode==='integrate'?'已授权这版交付通过两项验收后合并':'已请求质量验收')
      } catch(e){ctx.notify(e.message)}
      finally{busy=false;picker.disabled=false;signature=undefined;refresh()}
    }
    async function retry(child,role,profileId,approval) {
      if(busy||!isOpen()||!activePolicy?.(role.roleId==='git'?'integrate':'quality')||
        taskFor(child.id)?.revision!==child.revision||latestRun(ctx.snapshot,picker.value)?.id!==role.runId)return
      busy=true;picker.disabled=true
      clearConfirmation()
      try {
        const payload={id:child.id,expectedRevision:child.revision,requestId:crypto.randomUUID()}
        if(profileId)payload.profileId=profileId
        if(approval)payload.repairOverride={acknowledged:true,revision:approval.revision,note:approval.note||''}
        await ctx.call('assurance.retry',payload)
        await ctx.refresh()
      } catch(e){ctx.notify(e.message)}
      finally{busy=false;picker.disabled=false;signature=undefined;refresh()}
    }
    function askRetry(child,role,view,profileId) {
      if(!(role.roleId==='review'&&view?.needsConfirmation))return retry(child,role,profileId)
      if(!role.revision)return ctx.notify('无法读取这次复核的交付版本，请刷新后重试')
      pendingRetry={child,role,profileId};pendingMode=null
      confirmationBox('确认在同一版本再复核一次',[
        '连续退回 '+view.count+' / '+view.limit+' 次。',
        '授权只绑定版本 '+shortRevision(role.revision)+' 和这次重试请求。',
        '可先修正代码、查看角色记录，或手动验收；取消不会发起复核。'
      ],note=>retry(pendingRetry.child,pendingRetry.role,pendingRetry.profileId,{revision:role.revision,note}))
    }
    async function read() {
      if(!isOpen())return
      const version=++generation,id=picker.value,task=taskFor(id)
      const taskRevision=task?.revision,taskStatus=task?.status
      clearConfirmation()
      const focusedAction=[...actions.children].find(button=>button===document.activeElement)?.textContent
      waiting('正在读取角色记录…',summary.renderedId!==id)
      try {
        const run=latestRun(ctx.snapshot,id)
        const [data,detail,checked]=await Promise.all([
          ctx.call('assurance.state',id?{id}:{}),
          task?ctx.call('snapshot.taskDetail',{id}).catch(()=>null):null,
          task?.status==='review'&&run?.id?ctx.call('task.review',{
            id,expectedRunId:run.id,expectedRevision:task.revision
          }).catch(()=>null):null
        ])
        const current=()=>alive(version,id)&&taskFor(id)?.revision===taskRevision&&taskFor(id)?.status===taskStatus&&latestRun(ctx.snapshot,id)?.id===run?.id
        if(!current())return
        if(data.taskId!=null&&data.taskId!==id)throw Error('来源工单不一致，不能显示验收结果。')
        summary.renderedId=id
        summary.replaceChildren()
        cards.replaceChildren()
        for(const role of data.roles??[]) {
          const c=element('article',null,'ao-assurance__fact'),profile=(ctx.snapshot.profiles??[]).find(p=>p.id===role.profileId)
          c.append(element('h3',names[role.id]),element('p',role.enabled?'已启用':'已关闭'),
            element('p',profileText(profile || {id: role.profileId}),'subtle'))
          cards.append(c)
        }
        const view=repairLimitView(data)
        renderLimit(view)
        listing.replaceChildren(cards)
        let next='请选择来源工单。'
        let disabledReason=''
        const protect=action=>()=>{if(current())action()}
        const lane=deliveryPolicy(ctx.snapshot,task,data,detail,checked)
        const {blocking,retained,policyClear,hardStop}=lane
        const facts=task?deliveryFacts(ctx.snapshot,task,data,detail,checked,lane):null
        activePolicy=mode=>{
          if(!current()||!validRevision(taskRevision)||taskStatus!=='review')return false
          const live=deliveryPolicy(ctx.snapshot,taskFor(id),data,detail,checked)
          if(live.hardStop||live.retained)return false
          // No documented mergeStatus affirms readiness; these controls cannot grant an integrate plan.
          return mode==='quality'&&live.exact
        }
        if(task) {
          hashLine(step('本次交付 · '+facts.quality,facts.revision?'已定位到当前交付版本':'版本待核实'),'版本',facts.revision)
          const scope=step('来源工单 · '+(states[task.status]||'状态未知'),task.title)
          scope.append(element('p','记录时间：'+facts.time,'ao-assurance__status'))
          for(const text of facts.constraints)scope.append(element('p',text))
          hashLine(step('目标与实际结果',facts.mergeLabel+' · 目标：'+(facts.target||'未核实')),'合入 SHA',facts.commit)
          if(facts.manual||facts.tests.length) {
            const evidence=step('验证来源',facts.manual?'人工登记复核：'+(facts.manual.data.passed?'通过':'未通过'):'人工登记复核：无同版记录')
            evidence.append(element('p',facts.tests.length?'程序实测：有同版记录':'程序实测：无同版记录'))
          }
          next=task.status==='review'?'查看差异，核对当前交付。':facts.commit?'复制合入凭证，或打开来源工单。':'打开来源工单，核对交付记录。'
          if(task.status==='review') {
            const quality=control('交给质量验收',protect(()=>{if(!quality.disabled)askRequest('quality',view)}))
            const integrate=control('质量通过后交给 Git 合并',protect(()=>{if(!integrate.disabled)askRequest('integrate',view)}))
            quality.disabled=busy||!activePolicy('quality')||!data.roles?.some(r=>r.id==='review'&&r.enabled===true)
            integrate.disabled=quality.disabled||!activePolicy('integrate')||!data.roles?.some(r=>r.id==='git'&&r.enabled===true)
            if(retained)disabledReason=lane.pendingGrant?'已有集成计划。先核对计划，避免复核沿用合入授权。':'没有读到明确的集成计划状态，暂不能请求或重试验收。'
            else if(blocking)disabledReason='当前有限制或合入结果正在核对，不可从这里发起合入。'
            else if(!policyClear)disabledReason='服务未提供完整的限制状态，不可从这里发起合入。'
            else if(!facts.revision||!facts.target)disabledReason='版本或目标尚未核实，不可从这里发起合入。'
            else disabledReason='服务未确认可发起合入。请按项目流程查看待处理事项。'
            if(ctx.openDelivery) {
              const diff=control('查看差异',protect(()=>ctx.openDelivery(task)))
              diff.className+=' ao-btn--primary'
              actions.append(diff)
            }
            actions.append(quality,integrate)
          } else disabledReason='仅待验收工单可发起角色验收。'
          actions.append(control('打开来源工单',protect(()=>ctx.selectTask(task.id))))
        }
        step('下一步',next).append(element('p',disabledReason))
        for(const event of factsLogs(task,detail))listing.append(element('p',event.message))
        for(const r of data.history??[]) {
          const card=element('article',null,'ao-assurance__fact'),child=taskFor(r.childTaskId)
          card.append(element('h3',(names[r.roleId]||r.roleId)+' · '+(decisions[r.decision]||states[child?.status]||'等待结论')),
            element('p','来源执行 '+r.runId+' · 复核版本 '+r.revision,'ao-assurance__mono'))
          for(const evidence of r.evidence??[])card.append(element('p',evidence))
          if(r.lastError && !(r.evidence??[]).includes(r.lastError))card.append(element('p',r.lastError))
          if(child)card.append(control('打开角色工单 · '+child.id,protect(()=>ctx.selectTask(child.id))))
          if(child && task?.status==='review' && !hardStop && !retained && r.roleId==='review'&&activePolicy('quality') &&
            facts?.revision&&r.taskId===task.id&&r.runId===run?.id&&r.revision===facts.revision&&
            (r.head===undefined||r.head===facts.revision.split('/')[0])&&
            (child.sourceTaskId===undefined||child.sourceTaskId===task.id)&&
            typeof r.id==='string'&&data.latest?.[r.roleId]?.id===r.id&&!invalidRecord(r)&&!invalidRecord(data.latest[r.roleId])&&
            r.status!=='superseded'&&r.status!=='cancelled'&&r.decision!=='pass' &&
            ['review','changes_requested','failed','blocked','cancelled'].includes(child.status)) {
            const label=element('label','本次验收执行配置'),profile=element('select',null,'ao-select')
            const defaultOption=element('option','沿用角色设置');defaultOption.value='';profile.append(defaultOption)
            for(const item of ctx.snapshot.profiles??[]){
              const option=element('option',profileText(item));option.value=item.id;profile.append(option)
            }
            label.append(profile)
            const retryButton=control('重新运行这项验收',protect(()=>askRetry(child,r,view,profile.value)))
            card.append(label,retryButton)
          }
          listing.append(card)
        }
        for(const repair of data.repairs??[]) {
          const child=taskFor(repair.id)
          if(child) listing.append(control('关联返工单 · '+child.id+' · '+(states[child.status]||child.status),protect(()=>ctx.selectTask(child.id))))
        }
        if(!data.history?.length&&task)listing.append(element('p','该工单尚无专门的角色验收记录。'))
        actions.append(control('刷新记录',read))
        status.textContent=''
        if(focusedAction&&document.activeElement===document.body)
          ([...actions.children].find(button=>button.textContent===focusedAction&&!button.disabled)||picker).focus?.()
      } catch(e){
        if(alive(version,id)) {
          summary.replaceChildren()
          listing.replaceChildren()
          limitPanel.replaceChildren()
          status.textContent='读取失败：'+e.message
          actions.replaceChildren(control('刷新记录',read))
        }
      }
    }
    const refresh=()=>{
      if(!attached()){generation++;if(refreshPanel===refresh)refreshPanel=null;return}
      if(!isOpen()) {
        if(signature!=='offline') {
          generation++;signature='offline';clearConfirmation();waiting('连接中断，版本与合入状态待核实。',true)
        }
        return
      }
      const snap=ctx.snapshot
      syncOptions(picker.value)
      const id=picker.value
      const related=snap.tasks.filter(t=>t.id===id||t.sourceTaskId===id)
      const next=JSON.stringify([id,related.map(t=>[t.id,t.title,t.revision,t.status,t.updatedAt,t.manualAcceptance,t.mergeHold,t.mergeStatus]),
        (snap.runs??[]).filter(r=>related.some(t=>t.id===r.taskId)).map(r=>[r.id,r.status,r.target,r.commitHash,r.updatedAt]),
        (snap.events??snap.recentEvents??[]).filter(e=>related.some(t=>t.id===e.taskId)).map(e=>e.seq),
        snap.lastAcceptance?.at,snap.project?.manualAcceptance,snap.project?.emergencyRevocation,snap.project?.policy,
        (snap.modules??[]).filter(m=>m.id==='review'||m.id==='git').map(m=>[m.id,m.revision,m.enabled])])
      if(next!==signature&&!busy){signature=next;void read()}
    }
    refreshPanel=refresh
    picker.onchange=()=>{signature=undefined;refresh()}
    refresh()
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
