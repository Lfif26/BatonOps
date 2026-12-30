'use strict'
globalThis.boardRuntime=(()=>{
  function node(tag,text) {const e=document.createElement(tag);if(text!=null)e.textContent=text;return e}
  function action(text,fn) {const b=node('button',text);b.type='button';b.onclick=fn;return b}
  function openPolicy(ctx) {
    const current=ctx.snapshot.project.policy
    const fields=[],values={}
    function input(key,title,type,value,min,max) {
      const label=node('label'), control=node('input')
      label.className='field';control.type=type
      label.append(node('span',title),control)
      if(type==='checkbox') control.checked=value
      else {control.value=value; control.min=min;control.max=max;control.step='1';control.required=true}
      fields.push(label);values[key]=control
    }
    function choice(key,title,options,value) {
      const label=node('label'), control=node('select')
      label.className='field'
      label.append(node('span',title),control)
      for(const [item,text] of options) {
        const option=node('option',text);option.value=item;control.append(option)
      }
      control.value=value
      fields.push(label);values[key]=control
    }
    input('autoDispatch','新工单自动申请派发','checkbox',current.autoDispatch)
    input('autoRetry','临时错误最多自动重试一次。有重置时间的限流会等到重置后重试。','checkbox',current.autoRetry)
    // autoMerge on older services controls task.verify only; it is not a manual hold.
    const modern = Object.hasOwn(current,'manualAcceptance') || Object.hasOwn(ctx.snapshot.project,'manualAcceptance')
    const flags = [current.manualAcceptance,ctx.snapshot.project.manualAcceptance].filter(value=>value!==undefined)
    const manual = flags.includes(true) ? true : flags.length && flags.every(value=>value===false) ? false : undefined
    if (modern) {
      fields.push(node('p', manual === true ? '项目要求手工验收：合入前停下。'
        : manual === false ? '项目默认自动合入本地目标；工单限制仍优先。' : '项目交付方式待核实。'),
        node('p','此面板只读显示手工验收设置，不会代为解除项目或工单限制。'))
    } else if (typeof current.autoMerge === 'boolean') {
      input('autoMerge','旧服务：登记复核通过后按条件自动合入本地目标','checkbox',current.autoMerge)
      fields.push(node('p','关闭旧选项不会阻止其他验收路径写入。此服务不能确认手工限制，桌面只展示候选交付。'))
    } else fields.push(node('p','交付方式未知：服务未报告设置，仅展示候选，不修改原设置。'))
    input('autoQualityReview','普通工单待验收时自动送质量审查，仅处理启用后的新交付；不授予 Git 合并','checkbox',current.autoQualityReview===true)
    input('monitorQuota','显示低额度提醒和额度阻塞弹窗','checkbox',current.monitorQuota)
    input('lowQuotaPercent','剩余百分比提醒阈值','number',current.lowQuotaPercent,0,100)
    input('quotaInterval','同一配置低额提醒间隔（秒）','number',current.quotaIntervalMs/1000,1,86400)
    input('drainTimeout','收尾等待时限（秒）','number',current.drainTimeoutMs/1000,1,2147483)
    input('maxRepairRounds','连续退回上限（次）','number',current.maxRepairRounds??3,1,50)
    choice('isolation','新执行的 Git 隔离策略',[
      ['worktree','独立 Git 工作树（默认）'],
      ['shared-readonly','共享只读项目根（仅符合条件的只读分析）']
    ],current.isolation==='shared-readonly'?'shared-readonly':'worktree')
    const limits={}
    for(const p of ctx.snapshot.plugins) {
      input('limit-'+p.id,p.title+' 同时执行上限','number',current.harnessLimits?.[p.id]??8,1,8)
      limits[p.id]=values['limit-'+p.id]
    }
    const strict = typeof current.strictSupervisorBinding === 'boolean'
    const advanced = node('details')
    input('strictSupervisorBinding','严格主控绑定（strictSupervisorBinding）','checkbox',current.strictSupervisorBinding === true)
    values.strictSupervisorBinding.disabled = !strict
    advanced.append(node('summary','高级安全'),fields.pop(),
      node('p',strict ? '仅在多主控需要强隔离时开启。开启后主控写入需要有效绑定凭据。' : '项目服务未报告绑定策略，请升级后再设置。'))
    fields.push(advanced)
    async function savePolicy(patch) {
      const result = await ctx.call('policy.save',patch)
      if (Object.hasOwn(patch,'strictSupervisorBinding')) {
        const fresh = await ctx.call('snapshot.summary',{recentEventLimit:1,previewLimit:64})
        if (fresh?.project?.policy?.strictSupervisorBinding !== patch.strictSupervisorBinding)
          throw Error('严格主控绑定未生效。其他策略可能已保存，请重新打开设置核对桌面端和项目服务版本。')
      }
      return result
    }
    ctx.openDialog('运行与额度策略',fields,'保存',()=>savePolicy({
      ...(strict && values.strictSupervisorBinding.checked !== current.strictSupervisorBinding
        ? {strictSupervisorBinding:values.strictSupervisorBinding.checked} : {}),
      expectedRevision:current.revision,autoDispatch:values.autoDispatch.checked,autoRetry:values.autoRetry.checked,
      ...(values.autoMerge && values.autoMerge.checked!==current.autoMerge ? {autoMerge:values.autoMerge.checked} : {}),autoQualityReview:values.autoQualityReview.checked,
      monitorQuota:values.monitorQuota.checked,lowQuotaPercent:values.lowQuotaPercent.valueAsNumber,
      quotaIntervalMs:values.quotaInterval.valueAsNumber*1000,drainTimeoutMs:values.drainTimeout.valueAsNumber*1000,
      maxRepairRounds:values.maxRepairRounds.valueAsNumber,
      isolation:values.isolation.value,
      harnessLimits:Object.fromEntries(Object.entries(limits).map(([key,v])=>[key,v.valueAsNumber]))
    }))
  }
  function openQuota(ctx,task,run,relay) {
    const q=ctx.snapshot.quota?.[run.profile?.id]??{}
    const data=ctx.snapshot.events.find(e=>e.type==='quota.blocked'&&e.runId===run.id)?.data??{}
    const reason=data.code==='RATE_LIMIT'?'请求频率受限':data.code==='QUOTA'?'可用额度受限':'执行额度受限'
    const quota=Number.isFinite(q.remaining)?q.remaining+' '+(q.currency||q.unit||''):
      Number.isFinite(q.usedPercent)?'已用 '+q.usedPercent+'%':'未知'
    const reset=q.resetsAt??q.resetAt
    const when=typeof reset==='number'&&reset<1e12?reset*1000:reset
    const items=[node('h3',task.title),node('p',reason+' · '+(run.profile?.name||task.profileId)),
      node('p','额度记录 · '+quota+(q.source?' · '+q.source:'')+(when?' · 重置 '+new Date(when).toLocaleString():''))]
    const pauseError=node('p')
    pauseError.className='problem'
    pauseError.setAttribute('role','alert')
    pauseError.hidden=true
    items.push(action('换配置接力',()=>relay(task,run)))
    items.push(action('暂停等待额度恢复',async()=>{
      try {
        const result=await ctx.call('task.pause',{id:task.id,expectedRevision:task.revision,expectedRunId:run.id})
        const stale=result?.stale===true
        if(stale) {
          pauseError.textContent='暂停未执行。工单已变化，请刷新后从工单详情操作。'
          pauseError.hidden=false
        }
        await ctx.refresh()
        if(stale) return
        document.getElementById('dialog').close()
        ctx.notify('工单已暂停')
      }
      catch(e){ctx.notify(e.message)}
    }))
    items.push(action('稍后处理',()=>document.getElementById('dialog').close()))
    items.push(pauseError)
    ctx.openDialog('额度受限',items)
  }
  return {openPolicy,openQuota}
})()
