// The caller limits all writes to the unique temporary Git project created for this smoke test.
async function projectFlow() {
  const one=selector=>document.querySelector(selector)
  const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text && !b.disabled)
  async function until(description,check) {
    console.log('AO smoke · '+description)
    for(let i=0;i<160;i++) {const value=await check();if(value)return value;await new Promise(resolve=>setTimeout(resolve,50))}
    throw Error(description+' · '+(one('#form-error:not([hidden])')?.textContent||one('#fields .problem')?.textContent||one('#fields')?.innerText.slice(-180)||''))
  }
  function set(control,value,event) {
    control.value=value
    control.dispatchEvent(new Event(event,{bubbles:true}))
  }
  const snapshot=()=>window.board.call('snapshot',{})
  const close=()=>one('#dialog').close()
  const opened=title=>one('#dialog').open && one('#dialog-title').textContent===title
  one('#architecture').click()
  ;(await until('架构节点',()=>one('[data-node-id="docs"]'))).click()
  const trigger=await until('文档触发规则',()=>one('[data-arch-control="trigger"]'))
  set(trigger,'manual','change')
  one('[data-arch-control="save"]').click()
  await until('保存模块触发规则',async()=>(await snapshot()).modules.find(m=>m.id==='docs')?.trigger==='manual')
  close()
  one('#documents').click()
  ;(await until('README 文件入口',()=>one('.doc-file[data-path="README.md"]'))).click()
  await until('读取实际 README',()=>one('[data-doc-content]')?.textContent.includes('fixture document'))
  set(one('[data-doc-style]'),'google','change')
  one('[data-doc-action="save-settings"]').click()
  await until('保存文档风格',async()=>(await window.board.call('docs.list',{})).settings.style==='google')
  close()
  one('#documents').click()
  await until('重新打开并读回风格',()=>opened('项目文档') && one('[data-doc-style]')?.value==='google')
  close()
  one('#profiles').click()
  ;(await until('角色编辑入口',()=>button('编辑提示词'))).click()
  const roleEditor=await until('角色提示词',()=>one('#fields textarea'))
  set(roleEditor,roleEditor.value+'\nFixture role instruction.','input')
  button('保存提示词').click()
  await until('保存角色修订',async()=>(await window.board.call('profiles.state',{})).roles.some(r=>r.prompt.includes('Fixture role instruction.')))
  close()
  one('#create').click()
  set(one('#fields input'),'桌面工单验证','input')
  const areas=one('#fields').querySelectorAll('textarea')
  set(areas[0],'fixture task','input');set(areas[1],'可重新打开编辑','input')
  button('创建任务').click()
  await until('创建任务',()=>!one('#dialog').open&&one('#task-list .card-name')?.textContent==='桌面工单验证')
  one('#task-list .card').click()
  button('编辑工单').click()
  const priority=await until('工单编辑器',()=>one('.task-management input[type=number]'))
  set(priority,'7','input')
  button('保存').click()
  await until('保存工单优先级',async()=>!one('#dialog').open&&(await snapshot()).tasks[0].priority===7)
  one('#runtime-policy').click()
  const number=await until('额度设置',()=>opened('运行与额度策略') && one('#fields input[type=number]'))
  set(number,'12','input');button('保存').click()
  await until('额度规则持久化',async()=>!one('#dialog').open&&(await snapshot()).project.policy.lowQuotaPercent===12)
  return {architecture:'manual',document:'google',roleRevision:true,taskPriority:7,lowQuotaPercent:12}
}

// AO_SMOKE_ASSURANCE only reads the supplied project. It navigates the same Electron page and
// dialogue code a user sees, while every expected value comes from the project's live snapshot.
async function assuranceFlow(proofTaskId) {
  const one=selector=>document.querySelector(selector)
  const label=node=>(node?.textContent||'').replace(/\s+/g,' ').trim()
  async function until(description,check) {
    console.log('AO smoke · '+description)
    for(let index=0;index<200;index+=1) {
      const value=await check()
      if(value)return value
      await new Promise(resolve=>setTimeout(resolve,50))
    }
    throw Error(description+' · '+(one('#form-error:not([hidden])')?.textContent||one('#fields .problem')?.textContent||one('#fields')?.innerText.slice(-240)||''))
  }
  function opened(title) {
    return one('#dialog').open && one('#dialog-title').textContent===title
  }
  function same(actual,expected,field) {
    if(actual!==expected)throw Error(field+' · 界面 '+JSON.stringify(actual)+'，项目 '+JSON.stringify(expected))
  }
  function expectedCurrent(model) {
    if(!model.currentId)return '当前优先未指定'
    const stage=model.stages.find(item=>item.id===model.currentId)
    return '当前优先 '+model.currentId+(stage?' · '+stage.title:' · 计划中未找到')
  }
  function roleDecision(history,child) {
    const decisions={pass:'通过',changes:'需要返工',blocked:'受阻',pending:'等待结论'}
    const states={running:'执行中',review:'待验收',failed:'失败',blocked:'受阻',done:'已完成',waiting:'等待依赖',queued:'待派单',cancelled:'已取消'}
    return decisions[history.decision]||states[child?.status]||'等待结论'
  }
  const snapshot=()=>window.board.call('snapshot',{})
  if(!window.boardMilestones)throw Error('项目桌面入口没有加载里程碑视图')

  let current=await snapshot()
  if(!current.milestones||!Array.isArray(current.milestones.stages))throw Error('项目快照缺少里程碑数据')
  let model=window.boardMilestones.normaliseModel(current.milestones,current.tasks)
  const summary=await until('里程碑摘要',()=>one('#milestone-summary .milestones-summary'))
  same(label(summary.querySelector('.milestones-accepted')),model.counts.accepted+'/'+model.counts.total,'摘要已验收数')
  same(label(summary.querySelector('.milestones-remaining')),'· 剩余 '+model.counts.remaining,'摘要剩余数')
  same(label(summary.querySelector('.milestones-current')),expectedCurrent(model),'摘要当前优先')
  const summaryEmpty=label(summary.querySelector('.milestones-empty'))
  if(!model.stages.length && !summaryEmpty.includes('暂无里程碑计划'))throw Error('空里程碑摘要没有报告空态')
  if(!summary.querySelector('.milestones-open'))throw Error('里程碑摘要缺少打开入口')

  one('#milestones').click()
  const panel=await until('打开里程碑',()=>opened('里程碑进度')&&one('#fields .milestones-panel'))
  const stages=[...panel.querySelectorAll('li.milestone-stage')]
  same(stages.map(item=>item.dataset.id).join(','),model.stages.map(item=>item.id).join(','),'里程碑编号与顺序')
  for(const stage of model.stages) {
    const view=stages.find(item=>item.dataset.id===stage.id)
    same(view?.dataset.status,stage.status,stage.id+' 计划状态')
    if(!label(view).includes(stage.title))throw Error(stage.id+' 没有显示标题 '+stage.title)
    if((stage.id===model.currentId)!==Boolean(view?.querySelector('.milestone-current-tag')))throw Error(stage.id+' 当前优先标记不一致')
  }
  const panelEmpty=label(panel.querySelector('.milestones-empty-large'))
  if(!model.stages.length && !panelEmpty.includes('暂无里程碑计划'))throw Error('空里程碑面板没有报告空态')

  const snapshotTasks=new Map(current.tasks.map(task=>[task.id,task]))
  const missingAssociatedTaskIds=[]
  let linked=null
  for(const stage of model.stages) {
    const view=stages.find(item=>item.dataset.id===stage.id)
    const chips=[...view.querySelectorAll('.milestone-task')]
    same(chips.length,stage.taskIds.length,stage.id+' 关联工单数量')
    if(!stage.taskIds.length) {
      if(!label(view.querySelector('.milestone-segment:last-child')).includes('暂无关联工单'))throw Error(stage.id+' 没有报告“暂无关联工单”')
      continue
    }
    for(const taskId of stage.taskIds) {
      const chip=chips.find(item=>item.dataset.taskId===taskId)
      if(!chip)throw Error(stage.id+' 缺少关联工单 '+taskId)
      const task=snapshotTasks.get(taskId)
      if(!task) {
        missingAssociatedTaskIds.push(taskId)
        if(chip.tagName!=='SPAN'||!label(chip).includes('当前任务库未找到'))throw Error(taskId+' 缺失时没有显示真实空态')
        continue
      }
      if(chip.tagName==='BUTTON' && (!linked || task.id===proofTaskId))linked={stageId:stage.id,task,chip}
    }
  }

  let selectedTask=null
  if(linked) {
    linked.chip.click()
    await until('从关联工单跳到详情',()=>!one('#dialog').open&&label(one('#detail h2'))===linked.task.title&&label(one('#detail .mono'))===linked.task.id)
    selectedTask=linked.task
  } else if(current.tasks.length) {
    const worker=current.tasks.find(task=>(task.kind||'worker')==='worker')
    const card=worker&&[...document.querySelectorAll('#task-list .card')].find(item=>label(item.querySelector('.card-name'))===worker.title)
    if(card) {
      card.click()
      await until('选择工单详情',()=>label(one('#detail h2'))===worker.title)
      selectedTask=worker
    }
  }

  current=await snapshot()
  const preferred=selectedTask||current.tasks.find(task=>(task.kind||'worker')==='worker')||null
  const state=await window.board.call('assurance.state',preferred?{id:preferred.id}:{})
  same(state.roles.map(role=>role.id).sort().join(','),'git,review','验收角色集合')
  for(const role of state.roles) {
    const module=current.modules.find(item=>item.id===role.id)
    if(!module)throw Error('项目快照缺少角色模块 '+role.id)
    same(role.enabled,module.enabled,role.id+' 启用状态')
    same(role.profileId,module.profileId||current.project.defaultProfileId,role.id+' 当前执行配置')
  }

  one('#assurance').click()
  const assurancePanel=await until('打开验收与集成',()=>opened('验收与集成')&&one('#fields .assurance-panel'))
  const roleCards=await until('读取两个验收角色',()=>{
    const cards=[...assurancePanel.querySelectorAll('.assurance-roles > article')]
    return cards.length===2?cards:null
  })
  const status=await until('定位角色记录状态',()=>assurancePanel.querySelector(':scope > p.subtle'))
  await until('读取角色验收历史',()=>!label(status).includes('正在读取角色记录'))
  if(/失败|错误|无效|无法/.test(label(status)))throw Error('验收面板读取失败 · '+label(status))
  const listing=await until('定位角色验收记录区',()=>status.nextElementSibling)
  const names={review:'质量验收',git:'Git 集成'}
  const roleProof=[]
  for(const role of state.roles) {
    const profile=current.profiles.find(item=>item.id===role.profileId)
    const config=[profile?.name||role.profileId,profile?.model,profile?.effort].filter(Boolean).join(' · ')
    const card=roleCards.find(item=>label(item.querySelector('h3'))===names[role.id])
    if(!card)throw Error(role.id+' 没有显示实际角色配置')
    const content=label(card)
    if(!content.includes(role.enabled?'已启用':'已关闭'))throw Error(role.id+' 的启用状态与项目配置不一致')
    if(config&&!content.includes(config))throw Error(role.id+' 的执行配置与项目配置不一致 · '+config)
    roleProof.push({id:role.id,enabled:role.enabled,profileId:role.profileId,profileName:profile?.name||'',model:profile?.model||'',effort:profile?.effort||'',ui:content})
  }

  const picker=assurancePanel.querySelector('select')
  if(!picker)throw Error('验收面板缺少来源工单选择')
  if(preferred) {
    same(picker.value,preferred.id,'验收面板来源工单')
    if(![...picker.options].some(option=>option.value===preferred.id))throw Error('来源工单不在验收面板可读列表中')
  }
  const historyCards=[...listing.querySelectorAll(':scope > article.plugin')]
  same(historyCards.length,state.history.length,'角色验收历史条数')
  for(const item of state.history) {
    const child=current.tasks.find(task=>task.id===item.childTaskId)
    const expected=names[item.roleId]+' · '+roleDecision(item,child)
    const card=historyCards.find(node=>label(node.querySelector('h3'))===expected && label(node).includes(item.revision) &&
      (item.evidence||[]).every(value=>label(node).includes(value)))
    if(!card)throw Error('缺少角色验收历史 · '+expected)
    const content=label(card)
    for(const value of [item.runId,item.revision,...(item.evidence||[])]) {
      if(value&&!content.includes(String(value)))throw Error(expected+' 缺少可复核字段 '+value)
    }
  }
  if(!state.history.length&&preferred&&!label(listing).includes('该工单尚无专门的角色验收记录'))throw Error('无历史时没有报告空态')
  const repairButtons=[...listing.querySelectorAll(':scope > button')]
    .filter(node=>label(node).startsWith('关联返工单 · '))
  const repairs=Array.isArray(state.repairs)?state.repairs:[]
  same(repairButtons.length,repairs.length,'关联返工单入口数量')
  const repairTaskIds=[]
  for(const repair of repairs) {
    const child=current.tasks.find(task=>task.id===repair.id)
    if(!child)continue
    repairTaskIds.push(child.id)
    const button=repairButtons.find(node=>label(node).startsWith('关联返工单 · '+child.id+' · '))
    if(!button)throw Error('连续返工区缺少 '+child.id+' 的入口')
  }

  const proof={
    readonly:true,
    project:{name:current.project.name,path:current.project.path,defaultProfileId:current.project.defaultProfileId},
    milestones:{path:model.path,counts:model.counts,currentId:model.currentId,empty:model.stages.length===0,
      summaryAccepted:label(summary.querySelector('.milestones-accepted')),summaryRemaining:label(summary.querySelector('.milestones-remaining')),
      summaryCurrent:label(summary.querySelector('.milestones-current')),opened:true,stageIds:model.stages.map(item=>item.id),
      stageStatuses:Object.fromEntries(model.stages.map(item=>[item.id,item.status]))},
    associatedTask:linked?{stageId:linked.stageId,id:linked.task.id,title:linked.task.title,jumped:!!selectedTask}:null,
    missingAssociatedTaskIds,
    assurance:{roles:roleProof,historyCount:state.history.length,historyUiCount:historyCards.length,
      historyEmpty:!state.history.length,historyRoleIds:state.history.map(item=>item.roleId),
      repairCount:repairs.length,repairUiCount:repairButtons.length,repairTaskIds},
  }
  one('#dialog').close()
  return proof
}

// AO_SMOKE_GOVERNANCE only opens existing read-only views. It never saves a panel,
// creates a consultation, changes a task/configuration, or calls a model.
async function governanceFlow() {
  const one=selector=>document.querySelector(selector)
  const label=node=>(node?.textContent||'').replace(/\s+/g,' ').trim()
  const call=(method,params={})=>window.board.call(method,params)
  async function until(description,check) {
    console.log('AO smoke · '+description)
    for(let index=0;index<200;index+=1) {
      const value=await check()
      if(value)return value
      await new Promise(resolve=>setTimeout(resolve,50))
    }
    throw Error(description+' · '+(one('#form-error:not([hidden])')?.textContent||one('#fields')?.innerText.slice(-240)||''))
  }
  function opened(title) {
    return one('#dialog').open && one('#dialog-title').textContent===title
  }
  function same(actual,expected,field) {
    if(actual!==expected)throw Error(field+' · 界面 '+JSON.stringify(actual)+'，项目 '+JSON.stringify(expected))
  }
  function inputByLabel(root,text) {
    const field=[...root.querySelectorAll('label')].find(node=>label(node).includes(text))
    return field?.querySelector('input')||null
  }
  async function closePanel(name) {
    one('#dialog').close()
    await until('关闭'+name,()=>!one('#dialog').open)
  }

  const current=await call('snapshot',{})
  const desktopVersion=current.project.desktopVersion||'较早版本'
  const serviceVersion=current.project.serviceVersion||'较早版本'
  const proof={readonly:true,project:{name:current.project.name,path:current.project.path},versions:{desktopVersion,serviceVersion}}
  if(one('#dialog').open)one('#dialog').close()
  await until('确认没有遗留对话框',()=>!one('#dialog').open)

  one('#settings').click()
  const settings=await until('打开项目设置',()=>opened('项目设置')&&one('#fields'))
  const settingsText=label(settings)
  same(settingsText.includes('桌面看板 '+desktopVersion),true,'项目设置桌面版本')
  same(settingsText.includes('项目服务 '+serviceVersion),true,'项目设置服务版本')
  proof.versions.ui=settingsText.match(/桌面看板 .*$/)?.[0]||''
  await closePanel('项目设置')

  one('#supervisor-panel').click()
  const checkpointButton=await until('找到总控交接快照',()=>[...document.querySelectorAll('#fields button')].find(b=>label(b)==='核对交接快照'&&!b.disabled))
  checkpointButton.click()
  const checkpointSection=await until('显示真实主仓提交',()=>[...document.querySelectorAll('#fields section')].find(s=>label(s.querySelector('h3'))==='交接快照'&&/[0-9a-f]{40}/.test(label(s))))
  proof.checkpoint={commit:label(checkpointSection).match(/[0-9a-f]{40,64}/)[0],cursorVisible:label(checkpointSection).includes('事件游标')}
  await closePanel('项目总控')

  one('#profiles').click()
  const presets=await until('读取本机共享预设入口',()=>opened('执行配置与角色')&&[...document.querySelectorAll('#fields button')].find(b=>label(b)==='保存为共享预设'))
  proof.sharedPresets={canSave:!presets.disabled}
  await closePanel('执行配置与角色')

  const advisorState=await call('advisor.state',{})
  one('#advisor').click()
  const advisorPanel=await until('打开外部 AI 咨询',()=>opened('外部 AI 咨询')&&one('.advisor-panel'))
  const advisorStatus=await until('定位咨询状态',()=>advisorPanel.querySelector('[data-advisor-status]'))
  await until('读取已有咨询记录',()=>!label(advisorStatus).includes('正在读取')&&
    label(advisorPanel.querySelector('.advisor-history h3')).startsWith('历史外部参考 · '))
  if(/失败|错误|无效|无法/.test(label(advisorStatus)))throw Error('外部 AI 咨询读取失败 · '+label(advisorStatus))
  const advisorCounts=advisorState.counts||{pending:Array.isArray(advisorState.pending)?advisorState.pending.length:0,
    answered:Array.isArray(advisorState.history)?advisorState.history.length:0}
  const pendingCards=[...advisorPanel.querySelectorAll('.advisor-pending .advisor-card')]
  const historyCards=[...advisorPanel.querySelectorAll('.advisor-history .advisor-card')]
  same(pendingCards.length,advisorCounts.pending,'待回填咨询数量')
  same(historyCards.length,advisorCounts.answered,'历史外部参考数量')
  const pendingIds=[...advisorPanel.querySelectorAll('[data-advisor-answer]')]
    .map(node=>node.getAttribute('data-advisor-answer')).filter(Boolean)
  const historyIds=[...advisorPanel.querySelectorAll('[data-advisor-action="history"][data-advisor-id]')]
    .map(node=>node.getAttribute('data-advisor-id')).filter(Boolean)
  same(pendingIds.join(','),(advisorState.pending||[]).map(item=>item.id).join(','),'待回填咨询编号')
  same(historyIds.join(','),(advisorState.history||[]).map(item=>item.id).join(','),'历史咨询编号')
  if(!advisorCounts.pending&&!label(advisorPanel.querySelector('.advisor-pending')).includes('当前没有待回填咨询'))
    throw Error('待回填区缺少真实空态')
  if(!advisorCounts.answered&&!label(advisorPanel.querySelector('.advisor-history')).includes('还没有已回填的咨询'))
    throw Error('历史区缺少真实空态')
  proof.advisor={pending:advisorCounts.pending,answered:advisorCounts.answered,pendingIds,historyIds,status:label(advisorStatus)}
  await closePanel('外部 AI 咨询')

  one('#runtime-policy').click()
  const policyPanel=await until('打开运行与额度策略',()=>opened('运行与额度策略')&&one('#fields'))
  const autoQualityReview=await until('读取自动送审开关',()=>inputByLabel(policyPanel,'自动送质量审查'))
  same(autoQualityReview.checked,current.project.policy.autoQualityReview===true,'自动送质量审查开关')
  proof.autoQualityReview={enabled:autoQualityReview.checked}
  await closePanel('运行与额度策略')

  const costState=await call('cost.budget.state',{})
  one('#cost-budget').click()
  const costPanel=await until('打开费用预算',()=>opened('费用预算')&&one('#fields'))
  await until('读取费用预算状态',()=>!label(costPanel).includes('正在读取费用预算')&&inputByLabel(costPanel,'单工单金额上限'))
  if(/读取失败/.test(label(costPanel)))throw Error('费用预算读取失败 · '+label(costPanel))
  const costSettings=costState.settings||{}
  const costFields={
    taskLimit:String(costSettings.taskLimit??''),
    dailyLimit:String(costSettings.dailyLimit??''),
    currency:String(costSettings.currency??''),
    timezone:String(costSettings.timezone??'')
  }
  same(inputByLabel(costPanel,'单工单金额上限').value,costFields.taskLimit,'费用单工单上限')
  same(inputByLabel(costPanel,'项目自然日金额上限').value,costFields.dailyLimit,'费用自然日上限')
  same(inputByLabel(costPanel,'币种').value,costFields.currency,'费用币种')
  same(inputByLabel(costPanel,'自然日时区').value,costFields.timezone,'费用时区')
  same(label(costPanel).includes(costState.enabled?'费用限额已启用':'费用限额未启用'),true,'费用限额状态')
  proof.cost={enabled:costState.enabled===true,...costFields}
  await closePanel('费用预算')

  const wakeState=await call('supervisor.wake.state',{})
  one('#supervisor-wake').click()
  const wakePanel=await until('打开总控唤醒',()=>opened('总控唤醒')&&one('#fields'))
  await until('读取总控唤醒状态',()=>!label(wakePanel).includes('正在读取总控唤醒')&&
    inputByLabel(wakePanel,'唤醒空闲总控'))
  if(/读取失败/.test(label(wakePanel)))throw Error('总控唤醒读取失败 · '+label(wakePanel))
  const wakeSettings=wakeState.settings||{}
  const wakeEnabled=inputByLabel(wakePanel,'唤醒空闲总控')
  same(wakeEnabled.checked,wakeSettings.enabled===true,'总控唤醒开关')
  same(inputByLabel(wakePanel,'合并延迟').value,String(wakeSettings.delayMs??750),'唤醒合并延迟')
  same(inputByLabel(wakePanel,'最长等待').value,String(wakeSettings.maxWaitMs??3000),'唤醒最长等待')
  same(inputByLabel(wakePanel,'单批事件上限').value,String(wakeSettings.maxEvents??20),'唤醒单批事件上限')
  same(inputByLabel(wakePanel,'最小唤醒间隔').value,String(wakeSettings.minIntervalMs??15000),'最小唤醒间隔')
  proof.wake={enabled:wakeEnabled.checked,delayMs:wakeSettings.delayMs??750,maxWaitMs:wakeSettings.maxWaitMs??3000,
    maxEvents:wakeSettings.maxEvents??20,minIntervalMs:wakeSettings.minIntervalMs??15000,revision:wakeSettings.revision??0}
  await closePanel('总控唤醒')

  const watchdogState=await call('watchdog.state',{})
  const watchdogView=window.boardWatchdog.normaliseState(watchdogState)
  one('#watchdog').click()
  const watchdogPanel=await until('打开 Watchdog 诊断',()=>opened('Watchdog 运行诊断')&&one('#fields .watchdog'))
  const expectedWatchdog=window.boardWatchdog.summaryText(watchdogState)
  const watchdogSummary=label(watchdogPanel.querySelector('h3')?.nextElementSibling)
  same(watchdogSummary,expectedWatchdog,'Watchdog 诊断摘要')
  same(watchdogView.readOnly,true,'Watchdog 只读能力')
  proof.watchdog={readOnly:watchdogView.readOnly,counts:watchdogView.counts,summary:watchdogSummary,
    entries:watchdogView.entries.length,truncated:watchdogView.truncated}
  await closePanel('Watchdog 诊断')

  const preflight=[...document.querySelectorAll('button')].find(node=>label(node).includes('预检'))
  proof.preflight={present:Boolean(preflight),disabled:preflight?preflight.disabled:null}
  same(one('#dialog').open,false,'只读检查结束后的对话框状态')
  return proof
}

module.exports=projectFlow
module.exports.assuranceFlow=assuranceFlow
module.exports.governanceFlow=governanceFlow
