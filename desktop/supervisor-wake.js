'use strict'

globalThis.boardSupervisorWake=(()=>{
  const STATE_METHOD='supervisor.wake.state'
  const SAVE_METHOD='supervisor.wake.save'
  const batchLabels={claimed:'已取得批次',done:'已发送',failed:'发送失败',skipped:'已跳过'}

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

  function facts(entries) {
    const list=element('dl',null,'fields-grid')
    for(const [name,value] of entries)list.append(element('dt',name),element('dd',value))
    return list
  }

  function toggle(title,checked) {
    const label=element('label',null,'field')
    const input=element('input')
    input.type='checkbox'
    input.checked=checked
    label.append(element('span',title),input)
    return {label,input}
  }

  function numberField(title,value,min,max,unit) {
    const label=element('label',null,'field')
    const input=element('input')
    input.type='number'
    input.value=String(value)
    input.min=String(min)
    input.max=String(max)
    input.step='1'
    input.required=true
    label.append(element('span',unit?title+'（'+unit+'）':title),input)
    return {label,input}
  }

  function clock(value) {
    const time=Date.parse(String(value||''))
    return Number.isFinite(time)?new Date(time).toLocaleString():'—'
  }

  async function openWake(ctx) {
    if(!ctx?.openDialog||!ctx?.call)throw Error('总控唤醒面板缺少看板上下文')
    const root=element('div','正在读取总控唤醒')
    const status=element('p','正在读取总控唤醒','subtle')
    status.setAttribute('role','status')
    root.replaceChildren(status)
    ctx.openDialog('总控唤醒',[root])
    let wake=null,busy=false

    function render() {
      if(!wake)return
      const settings=wake.settings||{}
      const enabled=toggle('关键事件到达时唤醒空闲总控（默认关闭）',settings.enabled===true)
      const delay=numberField('合并延迟',settings.delayMs??750,10,10000,'毫秒')
      const maxWait=numberField('最长等待',settings.maxWaitMs??3000,10,60000,'毫秒')
      const maxEvents=numberField('单批事件上限',settings.maxEvents??20,1,100,'条')
      const interval=numberField('最小唤醒间隔',settings.minIntervalMs??15000,0,300000,'毫秒')
      const save=action('保存总控唤醒',async()=>{
        if(busy)return
        busy=true
        status.textContent='正在保存总控唤醒'
        try {
          wake=await ctx.call(SAVE_METHOD,{enabled:enabled.input.checked,delayMs:delay.input.valueAsNumber,
            maxWaitMs:maxWait.input.valueAsNumber,maxEvents:maxEvents.input.valueAsNumber,
            minIntervalMs:interval.input.valueAsNumber,expectedRevision:settings.revision??0})
          await ctx.refresh?.()
          render()
          ctx.notify?.(wake?.settings?.enabled?'已开启总控唤醒':'已关闭总控唤醒')
        } catch(error) {status.textContent='保存失败 · '+error.message}
        finally {busy=false}
      },'primary')
      const reload=action('刷新',()=>load())
      const buttons=element('div',null,'actions')
      buttons.append(save,reload)
      const last=wake.lastBatch
      status.textContent=settings.enabled?'总控唤醒已开启':'总控唤醒默认关闭'
      root.replaceChildren(status,
        facts([['状态',settings.enabled?'开启':'关闭'],['事件游标',Number(wake.cursor||0)],
          ['待合并事件',Number(wake.pendingCount||0)],['定时器',wake.timerActive?'等待提交':'空闲'],
          ['设置版本',Number(settings.revision||0)]]),
        enabled.label,delay.label,maxWait.label,maxEvents.label,interval.label,buttons,
        element('p','只观察开启后写入的关键事件。受管总控须处于待验收且最近执行成功，配额、限流、审批和普通补充不会触发唤醒。','subtle'),
        last?facts([['最近批次',batchLabels[last.status]||last.status],['事件数',Number(last.eventCount||0)],
          ['提交时间',clock(last.at)],...(last.reason?[['跳过原因',last.reason]]:[]),
          ...(last.error?[['错误',last.error]]:[])])
          :element('p','还没有唤醒批次。','subtle'))
    }

    async function load() {
      status.textContent='正在读取总控唤醒'
      try {
        wake=await ctx.call(STATE_METHOD,{})
        if(!wake||typeof wake!=='object')throw Error('总控唤醒状态无效')
        render()
      } catch(error) {status.textContent='读取失败 · '+error.message}
      return wake
    }

    await load()
    return {reload:load}
  }

  return {STATE_METHOD,SAVE_METHOD,openWake}
})()
