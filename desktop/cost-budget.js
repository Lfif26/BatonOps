'use strict'

globalThis.boardCostBudget=(()=>{
  const STATE_METHOD='cost.budget.state'
  const SAVE_METHOD='cost.budget.save'
  const issueLabels={
    unreported_usage:'费用未报告',unmeasured_configuration:'配置无法计量',currency_mismatch:'币种不匹配',
    cumulative_decrease:'累计金额下降',source_mismatch:'费用来源不匹配',identity_mismatch:'费用归属冲突',
    invalid_usage_report:'费用报告无效'
  }

  function element(tag,text,cls) {
    const node=document.createElement(tag)
    if(text!=null)node.textContent=text
    if(cls)node.className=cls
    return node
  }

  function action(text,fn,cls) {
    const node=element('button',text,cls)
    node.type='button'
    node.onclick=fn
    return node
  }

  function money(amount,currency) {
    if(typeof amount!=='number'||!Number.isFinite(amount)||!currency)return '未报告'
    return String(Number(amount.toFixed(8)))+' '+currency
  }

  function facts(entries) {
    const list=element('dl',null,'fields-grid')
    for(const [name,value] of entries)list.append(element('dt',name),element('dd',value))
    return list
  }

  function buildView(report) {
    const settings=report?.settings||{}
    const coverage=report?.coverage||{}
    const enabled=report?.enabled===true
    return {
      enabled,
      limitRows:[
        ['单工单限额',settings.taskLimit==null?'未限制':money(settings.taskLimit,settings.currency)],
        ['项目自然日限额',settings.dailyLimit==null?'未限制':money(settings.dailyLimit,settings.currency)],
        ['币种',settings.currency||'未设置'],
        ['自然日时区',settings.timezone||'未设置']
      ],
      taskRows:report?.task?[
        ['当前工单',report.task.taskId],
        ['工单累计',money(report.task.spent,report.task.currency)],
        ['工单剩余',report.task.limit==null?'未限制':money(report.task.remaining,report.task.currency)]
      ]:[],
      dayRows:report?.day?[
        ['自然日',report.day.day],
        ['当天累计',money(report.day.spent,report.day.currency)],
        ['当天剩余',report.day.limit==null?'未限制':money(report.day.remaining,report.day.currency)]
      ]:[],
      coverageText:'执行 '+Number(coverage.runs||0)+' 次 · 已有费用证据 '+Number(coverage.measuredRuns||0)+
        ' · 未报告 '+Number(coverage.unreportedRuns||0)+' · 无法计量 '+Number(coverage.unmeasuredRuns||0)+
        ' · 在途无法计量 '+Number(coverage.activeUnmeasuredRuns||0),
      issues:(report?.issues||[]).slice(-24).map(issue=>({
        title:(issueLabels[issue.code]||issue.code)+' · '+(issue.taskId||'项目')+(issue.runId?' / '+issue.runId:''),
        body:issue.message
      })),
      accounts:(report?.accounts||[]).map(account=>({
        title:account.source+' · '+(account.scope==='native-session'?'原生会话 '+account.sessionId:'执行 '+account.runId),
        body:money(account.cumulative,account.currency)+' · 报告 '+account.reportCount+' 次 · 重复 '+account.duplicateReports+' 次'
      })),
      enforcement:[report?.enforcement?.inFlight,report?.enforcement?.attribution,report?.enforcement?.crossProject]
        .filter(Boolean).join('\n')||'费用治理只阻止后续派发，在途执行可能继续产生费用。'
    }
  }

  function limitValue(value,name) {
    if(value==null||value==='')return null
    const number=typeof value==='number'?value:Number(String(value).trim())
    if(!Number.isFinite(number)||number<0)throw Error(name+'须为非负金额')
    return Number(number.toFixed(8))
  }

  function timezoneValid(value) {
    if(!value)return false
    try {new Intl.DateTimeFormat('en-US',{timeZone:value}).format(new Date(0));return true}
    catch{return false}
  }

  function buildSaveParams(values,expectedRevision) {
    const taskLimit=limitValue(values?.taskLimit,'单工单限额')
    const dailyLimit=limitValue(values?.dailyLimit,'自然日限额')
    const currency=String(values?.currency||'').trim().toUpperCase()
    const timezone=String(values?.timezone||'').trim()
    const enabled=taskLimit!==null||dailyLimit!==null
    if(enabled&&!/^[A-Z]{3,8}$/.test(currency))throw Error('启用限额需要填写 3 至 8 位大写币种代码')
    if(currency&&!/^[A-Z]{3,8}$/.test(currency))throw Error('币种须为 3 至 8 位大写字母代码')
    if(timezone&&!timezoneValid(timezone))throw Error('时区须为有效的 IANA 时区')
    if(dailyLimit!==null&&!timezone)throw Error('自然日限额需要明确时区')
    if(expectedRevision!==undefined&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<0))throw Error('费用预算版本无效')
    return {taskLimit,dailyLimit,currency,timezone,...(expectedRevision===undefined?{}:{expectedRevision})}
  }

  function field(title,value) {
    const label=element('label',null,'field')
    const input=element('input')
    input.type='text'
    input.value=value==null?'':String(value)
    input.inputMode='decimal'
    label.append(element('span',title),input)
    return {label,input}
  }

  async function openCostBudget(ctx,options={}) {
    if(!ctx?.openDialog||!ctx?.call)throw Error('费用预算面板缺少看板上下文')
    const taskId=typeof options.taskId==='string'?options.taskId:''
    const root=element('div','正在读取费用预算')
    const status=element('p','正在读取费用预算','subtle')
    status.setAttribute('role','status')
    root.replaceChildren(status)
    ctx.openDialog('费用预算',[root])
    let report=null,busy=false

    function render() {
      if(!report)return
      const view=buildView(report)
      const settings=report.settings||{}
      const task=field('单工单金额上限（留空表示不限制）',settings.taskLimit)
      const day=field('项目自然日金额上限（留空表示不限制）',settings.dailyLimit)
      const currency=field('币种（例如 CNY、USD）',settings.currency)
      const timezone=field('自然日时区（例如 Asia/Shanghai）',settings.timezone)
      const save=action('保存费用预算',async()=>{
        if(busy)return
        busy=true
        status.textContent='正在保存费用预算'
        try {
          const params=buildSaveParams({taskLimit:task.input.value,dailyLimit:day.input.value,
            currency:currency.input.value,timezone:timezone.input.value},report.revision)
          await ctx.call(SAVE_METHOD,params)
          await ctx.refresh?.()
          await load()
          ctx.notify?.('费用预算已保存')
        } catch(error) {status.textContent=error.message}
        finally {busy=false}
      },'primary')
      const disable=action('关闭全部限额',async()=>{
        if(busy)return
        busy=true
        status.textContent='正在关闭费用限额'
        try {
          const params=buildSaveParams({taskLimit:null,dailyLimit:null,currency:settings.currency,
            timezone:settings.timezone},report.revision)
          await ctx.call(SAVE_METHOD,params)
          await ctx.refresh?.()
          await load()
          ctx.notify?.('费用限额已关闭')
        } catch(error) {status.textContent=error.message}
        finally {busy=false}
      })
      const reload=action('刷新',()=>load())
      const buttons=element('div',null,'actions')
      buttons.append(save,disable,reload)
      const issues=element('div')
      if(view.issues.length) {
        issues.append(element('h3','未解决的费用证据'))
        for(const issue of view.issues)issues.append(element('section',null,'plugin'),
          element('strong',issue.title),element('p',issue.body))
      }
      const accounts=element('div')
      if(view.accounts.length) {
        accounts.append(element('h3','累计来源与重复上报'))
        for(const account of view.accounts)accounts.append(element('section',null,'plugin'),
          element('strong',account.title),element('p',account.body))
      }
      status.textContent=report.corrupt?'费用台账损坏 · 原件已保存，派发暂停':view.enabled?'费用限额已启用':'费用限额未启用'
      root.replaceChildren(status,facts(view.limitRows),...(view.taskRows.length?[facts(view.taskRows)]:[]),
        ...(view.dayRows.length?[facts(view.dayRows)]:[]),element('p',view.coverageText,'subtle'),
        ...(report.coverageFrom?[element('p','费用台账自 '+String(report.coverageFrom).slice(0,19).replace('T',' ')+' 起计量；更早支出按未知处理。','subtle')]:[]),
        task.label,day.label,currency.label,timezone.label,buttons,
        element('p','每次保存前请核对未报告、无法计量和币种不匹配证据。关闭限额后仍保留累计台账。','subtle'),
        element('p',view.enforcement,'subtle'),issues,accounts)
    }

    async function load() {
      status.textContent='正在读取费用预算'
      try {
        report=await ctx.call(STATE_METHOD,{...(taskId?{taskId}:{})})
        if(!report||typeof report!=='object')throw Error('费用预算报告无效')
        render()
      } catch(error) {status.textContent='读取失败 · '+error.message}
    }

    await load()
    return {reload:load}
  }

  return {STATE_METHOD,SAVE_METHOD,buildSaveParams,buildView,formatMoney:money,openCostBudget}
})()
