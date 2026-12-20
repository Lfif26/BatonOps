import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedCommand, viewCommand } from './bridge.mjs'
import { openSupervisorRoute } from './intervention-main.mjs'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { SUPERVISOR_LIFECYCLE_KEY, SupervisorControl } from '../src/supervisor-control.ts'

async function assertOldSupervisorRoute(freeze = targetKey => ({targetKey})) {
  const db = new DatabaseSync(':memory:')
  const settings = new Map()
  const store = {db,get:(key,fallback) => settings.get(key) ?? fallback,
    set:(key,value) => settings.set(key,value),event() {},
    transaction(work) {
      db.exec('BEGIN')
      try {
        const result = work()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }}
  const control = new SupervisorControl({store,snapshot:() => ({tasks:[],runs:[],profiles:[]})})
  const client = {call:(method,params) => control.request(method,params)}
  const opened = []
  const open = value => openSupervisorRoute(client,value,{openExternal:async url => opened.push(url)},null)
  try {
    db.exec('CREATE TABLE operations (id TEXT PRIMARY KEY,result TEXT)')
    await client.call('project.bind',{threadId:'window-target-a',harness:'codex'})
    const before = viewCommand('supervisor.state',await client.call('supervisor.state'))
    const targetKey = before.current.native.targetKey
    assert.equal(typeof targetKey,'string')
    const selector = await freeze(targetKey)
    assert.deepEqual(selector,{targetKey})
    await client.call('project.bind',checkedCommand('project.bind',{threadId:'window-target-b',harness:'codex',
      expectedBindingRevision:before.bindingRevision,expectedControlRevision:before.controlRevision}))
    const after = await client.call('supervisor.state')
    assert.equal(after.current.nativeSessionId,'window-target-b')
    assert.equal(after.history.find(item => item.id === before.current.id).native.targetKey,targetKey)
    assert.deepEqual(await open(selector),{kind:'url'})
    assert.deepEqual(opened,['\x63odex://threads/window-target-a'])

    const lifecycle = settings.get(SUPERVISOR_LIFECYCLE_KEY)
    settings.set(SUPERVISOR_LIFECYCLE_KEY,{...lifecycle,history:lifecycle.history.map(item =>
      item.id === before.current.id ? {...item,unverified:true} : item)})
    await assert.rejects(open(selector),/目标已变化/)
    settings.set(SUPERVISOR_LIFECYCLE_KEY,{...lifecycle,history:[]})
    await assert.rejects(open(selector),/目标已变化/)
    assert.deepEqual(opened,['\x63odex://threads/window-target-a'])
  } finally { db.close() }
}

test('桌面总控打开路由按显式选择器查找归档目标，归档失效后拒绝打开', async () => {
  await assertOldSupervisorRoute()
})

// Supply a Chromium executable via AO_TEST_BROWSER. All task data stays synthetic.
// Load the actual page under its production CSP. Only the privileged preload is replaced.
function fixture(oldTargetKey) {
  if (location.search === '?peer') {
    window.board = window.opener.board
    return
  }
  const task = (id,status,deps = []) => ({id,title:id,prompt:'检查界面',acceptance:'验证操作',profileId:'p',status,dependencies:deps})
  const s = {project:{name:'界面测试',path:'本地测试项目',draining:false},
    tasks:[task('开始任务','queued'),task('依赖任务','waiting',['开始任务'])],runs:[],events:[],
    profiles:[{id:'p',name:'测试配置',adapter:'codex'},{id:'ds',name:'DS 测试',adapter:'dsh'}],plugins:[{id:'opencodex',title:'OpenCodex',available:true,enabled:false,capabilities:['usage'],
      diagnostics:[{level:'warning',plugin:'test-routing',message:'版本不兼容'}]},{id:'codex',title:'Codex',enabled:true},{id:'dsh',title:'DSH',enabled:true}],
    usage:{p:{amount:0.01345,currency:'CNY',source:'测试计费源'}},quota:{p:{usedPercent:0,resetsAt:1740000000}},
    bridge:{health:'ok',cost:{amount:0,currency:'USD',sessionId:'测试会话',source:'dsh-cost-meter'},
      balance:{amount:0,currency:'CNY',fetchedAt:1740000000000,source:'dsh-cost-meter'},
      warnings:[{code:'plugin_failed',plugin:'test-meter',message:'加载失败'}]}}
  const calls = []
  window.demo = {s,calls,oldTargetKey}
  window.board = {
    async call(method,params = {}) {
      calls.push({method,params})
      switch (method) {
        case 'snapshot':
          if (window.demo.offline) throw Error('临时断开')
          return structuredClone(s)
        case 'task.create': s.tasks.push({...params,id:'new',status:'queued'}); break
        case 'task.dispatch': {
          const target = s.tasks.find(t => t.id === params.id)
          if (!target) throw Error('未找到任务')
          const run = s.runs.find(r => r.taskId === params.id)
          if ((params.expectedRevision !== undefined && target.revision !== params.expectedRevision) ||
              (params.expectedRunId !== undefined && params.expectedRunId !== (run?.id ?? null)))
            return {stale:true}
          const profile = s.profiles.find(p => p.id === (params.profileId ?? target.profileId))
          if (!profile) throw Error('未找到执行配置')
          target.status = 'running'
          if (params.profileId) target.profileId = params.profileId
          if (target.id === '开始任务') {
            s.runs = [{id:'r',attemptId:'attempt',taskId:'开始任务',status:'waiting_user',sessionId:'thread-123',nativeLink:'\x63odex://threads/thread-123',
              startedAt:1,isolation:'shared-readonly',isolationSource:'执行配置',isolationReason:'测试降级原因',isolationBase:'abc123',
              base:'abc123',branch:'main',cwd:'project-root',workdir:'project-root',
              pendingRequests:[{requestId:'42',question:'确认操作',decisions:['accept','decline','cancel'],
                request:{tool:'Shell',command:'git status',path:'test.txt',reason:'查看状态',cwd:'fixture',preview:'当前分支'}}]}]
            s.events = [{seq:10,taskId:'开始任务',runId:'r',type:'run.approval',message:'确认操作',data:{id:'42',decisions:['accept','decline']}},
              ...[2,1].map(revision => ({seq:20+revision,taskId:'开始任务',runId:'r',type:'activity',message:'团队更新',
                data:{nativeTeamTask:{id:'native-1',revision,title:'团队检查',owner:'lead',dependencies:['native-0'],status:'in_progress'}}}))]
          } else {
            s.runs.push({id:'relay-run',attemptId:'relay-attempt',taskId:target.id,status:'running',sessionId:'relay-session',
              nativeLink:'\x63odex://threads/relay-session',cwd:'relay-worktree',startedAt:4,profile})
          }
          break
        }
        case 'run.answer': s.runs.find(r => r.id === params.id).pendingRequests = []; break
        case 'run.history': return {sessionId:'native-test',description:'临时会话记录',transcript:'测试会话内容',
          actions:[{id:'export',label:'导出记录'},{id:'export-context',label:'导出含上下文记录'}]}
        case 'task.review': return {revision:'reviewed-01',diff:'+ 已查看的差异'}
        case 'docs.list': return {files:[{path:'README.md',updatedAt:'2026-11-24T09:00:00.000Z'}],
          links:[{path:'README.md',tasks:s.tasks.filter(t => String(t.title).includes('README.md'))
            .map(t => ({id:t.id,title:t.title,status:t.status,updatedAt:t.updatedAt}))}],
          settings:{style:'markdown',template:''}}
        case 'docs.read': return {path:'README.md',text:'# 项目\n文档导航\n',updatedAt:'2026-11-24T09:00:00.000Z',
          diff:'+ # 项目\n+ 文档导航\n',diffKind:'commit',
          history:[{commit:'c'.repeat(40),date:'2026-11-24T09:00:00.000Z',subject:'更新 README'}],
          commit:'c'.repeat(40),tracked:true,size:17,truncated:false,maxBytes:524288}
        case 'task.accept':
          if(window.demo.acceptRefusal) {
            const {reason,historicalOnly}=window.demo.acceptRefusal
            window.demo.pendingAccept={requestId:params.requestId,method,taskId:params.id,state:'rejected',
              reason,...(historicalOnly?{historicalOnly:true}:{})}
            throw Error(reason+'；请按原操作 ID 查询：'+params.requestId)
          }
          if(window.demo.acceptReplyLost){
            window.demo.pendingAccept={requestId:params.requestId,method,taskId:params.id,state:'running'}
            throw Error('服务端可能仍在处理；操作 ID：'+params.requestId)
          }
          s.tasks[0].status = 'done'; break
        case 'operation.status':
          return structuredClone(window.demo.pendingAccept || {requestId:params.requestId,state:'unknown'})
        case 'task.details': return {...s.tasks.find(t => t.id === params.id),workflow:[]}
        case 'quota.claim': return {claimed:true}
        case 'task.steer':
        case 'task.pause':
        case 'task.cancel': {
          const task = s.tasks.find(t => t.id === params.id)
          const run = s.runs.find(r => r.taskId === task.id)
          if ((params.expectedRevision !== undefined && params.expectedRevision !== task.revision) ||
              (params.expectedRunId !== undefined && params.expectedRunId !== (run?.id ?? null)))
            return {stale:true}
          if (method === 'task.cancel') task.status = 'cancelled'
          if (method === 'task.pause') task.status = 'paused'
          break
        }
        case 'project.bind': {
          const revision = s.project.supervisor?.revision ?? (s.project.supervisor?.threadId ? 0 : null)
          if (params.expectedBindingRevision !== revision ||
              params.expectedControlRevision !== s.project.supervisorControlRevision) return {stale:true}
          s.project.supervisor = {threadId:params.threadId,harness:params.harness,revision:(revision ?? 0) + 1}
          window.demo.supervisorBind?.(s.project.supervisor)
          return {applied:true}
        }
        case 'supervisor.state':
          if (window.demo.supervisorReadError) throw Error('核心回读中断')
          return structuredClone(window.demo.supervisor)
        case 'supervisor.start':
        case 'supervisor.stop':
        case 'supervisor.resume':
          return window.demo.supervisorWrite(method,params)
        case 'project.settings': Object.assign(s.project,params); break
        case 'plugins.set': s.plugins[0].enabled = params.enabled; break
        case 'shutdown.cancel': s.project.draining = false; break
      }
      return true
    }, async newWindow() {calls.push({method:'newWindow'})}, async openRun(id) {calls.push({method:'openRun',id})},
    async copySession(id) {calls.push({method:'copySession',id})},
    async openSupervisor(params) {
      calls.push({method:'openSupervisor',params})
      return window.demo.openSupervisor?.(params)
    }
  }
}

async function interactions() {
  if (location.search === '?peer') return
  const report = document.createElement('output')
  report.id = 'test-result'
  document.body.append(report)
  const {s,calls} = window.demo
  const byId = id => document.getElementById(id)
  const wait = async fn => {
    for (let i = 0; i < 160; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve,25)) }
    throw Error('等待界面超时')
  }
  const find = (text, doc = document) => [...(doc.querySelector('dialog[open]') || doc).querySelectorAll('button')]
    .find(b => b.textContent === text && b.checkVisibility())
  const click = async (text, doc = document) => {
    await wait(() => find(text,doc) && !find(text,doc).disabled)
    find(text,doc).click()
  }
  const check = (expr,msg) => { if (!expr) throw Error(msg) }
  const last = method => calls.filter(c => c.method === method).at(-1)?.params
  const close = () => wait(() => !byId('dialog').open)
  let stage = '首屏'
  try {
    await wait(() => byId('count').textContent === '2')
    check(document.documentElement.scrollWidth <= innerWidth,'页面横向溢出')
    check(byId('task-list').textContent.includes('开始任务（待派单）'),'依赖状态缺失')
    stage = '历史补记不能报告当前验收成功'
    s.lastAcceptance = {taskId:'开始任务',type:'task.accepted',at:new Date().toISOString(),historicalOnly:true}
    const recent = () => byId('recent-acceptance').textContent
    await wait(() => recent().includes('历史发布补记（未验收当前工单）'))
    check(!recent().includes('工单已验收'),'历史补记误报验收成功')
    delete s.lastAcceptance.historicalOnly
    await wait(() => recent().includes('工单已验收'))
    delete s.lastAcceptance
    stage = '从依赖图定位工单'
    byId('dependencies').click()
    await wait(() => document.querySelector('.dep-edge[data-from="开始任务"][data-to="依赖任务"]'))
    const prerequisite = document.querySelector('.dep-node[data-task-id="开始任务"]')
    prerequisite.focus()
    prerequisite.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))
    check(document.activeElement.dataset.taskId === '依赖任务','方向键没有移到后续工单')
    document.activeElement.click()
    await close()
    check(byId('detail').textContent.includes('依赖任务'),'未显示所选任务详情')
    check(find('派单').disabled,'未满足依赖仍可派单')
    stage = '项目执行配置'
    byId('settings').click()
    byId('fields').querySelector('select').value = 'ds'
    await click('保存'); await close()
    check(last('project.settings').defaultProfileId === 'ds','未保存 DS 执行配置')
    stage = '创建'
    byId('create').click()
    const controls = byId('fields').querySelectorAll('input,textarea,select')
    check(controls[3].value === 'ds','新任务没有选中项目默认配置')
    controls[0].value = '新建工单'
    controls[1].value = '<script>安全文本</script>'
    controls[2].value = '可复核'
    controls[4].checked = true
    const n = calls.filter(c => c.method === 'snapshot').length
    await wait(() => calls.filter(c => c.method === 'snapshot').length > n)
    check(controls[0].value === '新建工单','轮询丢失输入')
    await click('创建任务'); await close()
    check(last('task.create').dependencies[0] === '开始任务','创建依赖错误')
    stage = '派单和补充'
    document.querySelector('.card').click()
    await click('派单'); await click('补充指令')
    check(byId('detail').textContent.includes('共享只读项目根'),'未显示实际隔离策略')
    check(byId('detail').textContent.includes('策略来源') && byId('detail').textContent.includes('执行配置'),'未显示隔离来源')
    check(byId('detail').textContent.includes('降级原因') && byId('detail').textContent.includes('测试降级原因'),'未显示降级原因')
    check(byId('detail').textContent.includes('abc123'),'未显示隔离基准')
    byId('fields').querySelector('textarea').value = '补充要求'
    await click('发送'); await close()
    check(last('task.steer').text === '补充要求','补充内容错误')
    await click('打开会话/记录')
    check(calls.find(c => c.method === 'openRun')?.id === 'r','原生会话错误')
    const team = document.querySelector('.team')
    check(team?.querySelectorAll('.team-row').length === 1 && team.textContent.includes('native-1 · rev 2'),'团队任务去重或版本错误')
    check(!byId('task-list').textContent.includes('团队检查') && byId('count').textContent === '3','团队子任务混入主任务')
    check(byId('detail').querySelector('.timeline').textContent.includes('native-1 · rev 1'),'缺少历史版本')
    stage = '时间线隐藏常规额度与用量刷新'
    s.events.push(
      {seq:30,taskId:'开始任务',runId:'r',type:'quota',message:'Codex rate limit update',data:{usedPercent:95}},
      {seq:31,taskId:'开始任务',runId:'r',type:'usage',message:'Codex token usage',data:{totalTokens:15}},
      {seq:32,taskId:'开始任务',runId:'r',type:'quota.warning',message:'执行配置额度低于项目阈值',data:{profileId:'p'}},
      {seq:33,taskId:'开始任务',runId:'r',type:'quota.blocked',message:'额度已用尽'},
      {seq:34,taskId:'开始任务',runId:'r',type:'cost.error',message:'费用报告记账失败'})
    await wait(() => byId('detail').querySelector('.timeline')?.textContent.includes('执行配置额度低于项目阈值'))
    const timelineText = byId('detail').querySelector('.timeline').textContent
    check(!timelineText.includes('Codex rate limit update'),'常规额度刷新仍显示')
    check(!timelineText.includes('Codex token usage'),'常规用量刷新仍显示')
    check(timelineText.includes('额度已用尽') && timelineText.includes('费用报告记账失败'),'关键额度或费用事件被隐藏')
    s.runs[0].nativeTeamTasks = [{id:'persisted',revision:8,title:'持久共享任务'}]
    await wait(() => document.querySelector('.team')?.textContent.includes('persisted · rev 8'))
    check(!document.querySelector('.team').textContent.includes('native-1'),'历史事件覆盖当前投影')
    stage = '回答 Worker'
    s.runs.unshift({id:'cancelled-attempt',startedAt:2,taskId:'开始任务',status:'cancelled',sessionId:'native-test',
      profile:{adapter:'dsh'},pendingRequests:[]})
    await wait(() => document.querySelector('.run-select')?.value === 'cancelled-attempt')
    await click('复制会话 ID')
    check(calls.find(c => c.method === 'copySession').id === 'cancelled-attempt','复制了其他会话')
    await click('打开会话/记录')
    await wait(() => byId('dialog').open && byId('fields').textContent.includes('测试会话内容'))
    check(!find('导出含上下文记录'),'默认导出包含上下文')
    byId('fields').querySelector('input[type=checkbox]').click()
    check(!find('导出记录'),'切换上下文后仍显示普通导出')
    await click('导出含上下文记录')
    await wait(() => last('run.historyAction'))
    check(last('run.historyAction').id === 'cancelled-attempt' && last('run.historyAction').action === 'export-context','导出记录目标错误')
    await click('完成'); await close()
    const card = document.querySelector('.intervention')
    for (const part of ['Shell','git status','test.txt','查看状态','fixture','当前分支','accept / decline / cancel'])
      check(card.textContent.includes(part),'审批预览缺少 '+part)
    window.demo.offline = true
    await wait(() => byId('approvals').textContent.includes('离线'))
    check(find('拒绝').disabled && document.querySelector('.intervention-status').textContent.includes('离线'),'离线仍可审批')
    window.demo.offline = false
    await click('待你审批 · 1')
    document.querySelector('.inbox-entry').click()
    check(document.querySelector('.run-select').value === 'r','顶栏未定位来源执行')
    const select = document.querySelector('.run-select')
    select.value = 'cancelled-attempt'
    select.dispatchEvent(new Event('change'))
    await click('拒绝')
    await wait(() => !document.querySelector('.intervention'))
    check(last('run.answer').requestId === '42' && last('run.answer').id === 'r' && last('run.answer').value === 'decline','审批参数错误')
    s.events.push({seq:40,runId:'cancelled-attempt',type:'approval',message:'已过期的审批',data:{requestId:'expired',options:['allowed-once','rejected','cancelled']}})
    await wait(() => document.querySelector('.intervention-status')?.textContent.includes('失效'))
    check(find('允许一次').disabled && byId('approvals').textContent.endsWith('0'),'失效审批仍可操作或被计入待处理')
    stage = '恢复指定原执行'
    s.tasks[0].status = 'blocked'
    const lost = s.runs.find(r => r.id === 'r')
    Object.assign(lost,{status:'lost',live:false,cwd:'fixture-worktree'})
    await wait(() => find('恢复所选执行')?.title.includes('已取消'))
    check(find('恢复所选执行').disabled,'取消记录仍可恢复')
    stage = '选择失联执行'
    const records = document.querySelector('.run-select')
    records.value = 'r'
    records.dispatchEvent(new Event('change'))
    await click('恢复所选执行')
    stage = '关闭恢复表单'
    await click('取消'); await close()
    check(!last('task.resume'),'退出恢复表单触发了执行')
    stage = '提交恢复表单'
    await click('恢复所选执行')
    byId('fields').querySelector('textarea').value = '报告已有结果'
    await click('确认恢复'); await close()
    const resumed = last('task.resume')
    check(resumed?.id === '开始任务' && resumed.fromRunId === 'r' && resumed.text === '报告已有结果','恢复目标或说明错误')
    check(calls.filter(c => c.method === 'task.resume').length === 1 && s.runs[0].status === 'cancelled','重复执行或改动取消记录')
    stage = '修改和验收'
    s.tasks[0].status = 'review'
    await click('要求修改')
    byId('fields').querySelector('textarea').value = '补测试'
    await click('退回修改'); await close()
    check(last('task.changes').message === '补测试','修改参数错误')
    await click('查看差异并验收')
    await wait(() => byId('dialog').open && byId('dialog-title').textContent === '验收任务')
    check(byId('fields').querySelector('pre').textContent === '+ 已查看的差异','差异未显示')
    const formError=byId('form-error'),note=byId('fields').querySelector('textarea')
    const acceptCalls=()=>calls.filter(c=>c.method==='task.accept').length
    const rejected='缺少对该目标提交和合并树的独立验证'
    const historical='已补记历史 Git 发布，未验收当前工单'
    const terminalRefusal=async (reason,historicalOnly,count)=>{
      window.demo.acceptRefusal={reason,historicalOnly}
      await click('通过验收')
      await wait(()=>!formError.hidden&&formError.textContent.includes('原操作 ID 查询')&&acceptCalls()===count)
      const requestId=last('task.accept').requestId
      await click('通过验收')
      await wait(()=>last('operation.status')?.requestId===requestId&&formError.textContent===reason)
      check(acceptCalls()===count&&byId('dialog').open&&s.tasks[0].status==='review','错误回执被当成验收成功或触发重复写入')
      return requestId
    }
    note.value='原验收依据'
    const rejectedId=await terminalRefusal(rejected,false,1)
    note.value='纠正后的验收依据'
    const historicalId=await terminalRefusal(historical,true,2)
    check(historicalId!==rejectedId,'明确拒绝后更正请求没有使用新的操作 ID')
    window.demo.acceptRefusal=null
    note.value='通过'
    window.demo.acceptReplyLost=true
    await click('通过验收')
    await wait(()=>!formError.hidden&&formError.textContent.includes('服务端可能仍在处理'))
    const firstAccept=last('task.accept')
    check(firstAccept.operationContract===1&&typeof firstAccept.requestId==='string','缺少稳定操作 ID')
    await click('通过验收')
    await wait(()=>last('operation.status')?.requestId===firstAccept.requestId&&formError.textContent.includes('未发送新请求'))
    check(firstAccept.requestId!==historicalId&&acceptCalls()===3,'历史回执错当成功或连接中断后重复写入')
    window.demo.pendingAccept.state='succeeded'
    s.tasks[0].status='done'
    await click('通过验收'); await close()
    check(acceptCalls()===3,'回执已确认后重复写入')
    check(last('task.accept').revision === 'reviewed-01','验收版本错误')
    stage = '终止'
    document.querySelectorAll('.card')[1].click()
    await click('终止任务'); await click('取消'); await close()
    check(!last('task.cancel'),'取消确认后仍终止')
    await click('终止任务'); await click('确认终止'); await close()
    check(last('task.cancel').id === '依赖任务','终止目标错误')
    stage = '插件与总控'
    await click('插件与费用')
    const health = byId('fields').textContent
    for (const value of ['usage','0.01345 CNY','0 USD','账户余额0 CNY','余额来源dsh-cost-meter','余额未知','窗口额度已用0%','test-meter','test-routing','更新或手动关闭']) check(health.includes(value),'费用或诊断缺少 ' + value)
    await click('启用 OpenCodex')
    await wait(() => !!find('关闭 OpenCodex'))
    check(last('plugins.set').enabled === true,'插件开关错误')
    await click('重新检测插件'); await wait(() => last('plugins.refresh'))
    await click('完成'); await close()
    await click('绑定总控')
    byId('fields').querySelector('input').value = 'main-thread'
    await click('绑定'); await close()
    check(last('project.bind').threadId === 'main-thread','绑定目标错误')
    await click('打开总控会话 ↗')
    check(calls.some(c => c.method === 'openSupervisor'),'总控入口未请求')
    await click('新窗口')
    check(calls.some(c => c.method === 'newWindow'),'新窗口未请求')
    stage = '额度受限换配置接力'
    const quotaTask = {id:'额度任务',title:'额度任务',prompt:'继续上次进度',acceptance:'验证接力结果',profileId:'p',status:'blocked',dependencies:[],revision:7}
    const quotaRun = {id:'quota-run',attemptId:'quota-attempt',taskId:'额度任务',status:'quota_blocked',sessionId:'quota-session',
      nativeLink:'\x63odex://threads/quota-session',cwd:'quota-worktree',startedAt:3,
      profile:{id:'p',name:'测试配置',adapter:'codex',model:'模型 A',effort:'high'}}
    s.tasks.push(quotaTask)
    s.profiles.push({id:'backup',name:'备用执行配置',adapter:'codex'})
    s.runs.push(quotaRun)
    s.project.defaultProfileId = 'backup'
    await wait(() => [...document.querySelectorAll('.card')].some(c => c.textContent.includes('额度任务')))
    const quotaCard = [...document.querySelectorAll('.card')].find(c => c.textContent.includes('额度任务'))
    quotaCard.click()
    await wait(() => byId('detail').textContent.includes('额度任务') && find('换配置接力'))
    check(find('派单'),'额度受限任务缺少普通派单入口')
    check(byId('detail').textContent.includes('测试配置 · codex · 模型 A · high'),'未显示原执行配置')
    for (const status of ['running','cancelled','done']) {
      quotaTask.status = status
      await wait(() => !find('换配置接力'))
      quotaTask.status = 'blocked'
      await wait(() => !!find('换配置接力'))
    }
    stage = '接力弹窗版本冲突'
    await click('换配置接力')
    quotaTask.revision = 8
    quotaTask.status = 'cancelled'
    await click('确认接力')
    await wait(() => byId('form-error').textContent.includes('工单或执行已变化'))
    const staleRelay = calls.filter(c => c.method === 'task.dispatch' && c.params.id === '额度任务')
    check(staleRelay.length === 1 && staleRelay[0].params.expectedRevision === 7,'未使用弹窗打开时的任务版本')
    check(staleRelay[0].params.expectedRunId === quotaRun.id,'未使用弹窗打开时的 Run')
    check(staleRelay[0].params.profileId === 'backup','冲突提交使用了错误配置')
    check(!calls.some(c => c.method === 'task.dispatch' && c.params.id === '额度任务' && c.params.expectedRevision === 8),'冲突提交使用了最新版本')
    check(quotaTask.status === 'cancelled','旧弹窗复活了已取消工单')
    await click('取消'); await close()
    snapshots = calls.filter(c => c.method === 'snapshot').length
    quotaTask.status = 'blocked'
    quotaTask.revision = 9
    await wait(() => calls.filter(c => c.method === 'snapshot').length > snapshots && !!find('换配置接力'))
    const dsh = s.plugins.find(p => p.id === 'dsh'), codex = s.plugins.find(p => p.id === 'codex')
    snapshots = calls.filter(c => c.method === 'snapshot').length
    dsh.enabled = false
    codex.enabled = false
    await wait(() => calls.filter(c => c.method === 'snapshot').length > snapshots)
    await click('换配置接力')
    check(byId('fields').textContent.includes('没有其他已启用的执行配置'),'无可选配置时缺少反馈')
    await click('完成'); await close()
    dsh.enabled = true
    codex.enabled = true
    snapshots = calls.filter(c => c.method === 'snapshot').length
    await wait(() => calls.filter(c => c.method === 'snapshot').length > snapshots)
    const beforeRelay = calls.filter(c => c.method === 'task.dispatch' && c.params.id === '额度任务').length
    await click('换配置接力')
    const relayChoice = byId('fields').querySelector('select')
    check(relayChoice?.value === 'backup','未优先选中项目默认执行配置')
    check([...relayChoice.options].every(o => o.value !== 'p'),'原执行配置仍出现在接力选项')
    check(byId('fields').textContent.includes('测试配置 · codex · 模型 A · high'),'接力表单缺少原执行配置')
    await click('取消'); await close()
    check(calls.filter(c => c.method === 'task.dispatch' && c.params.id === '额度任务').length === beforeRelay,'取消接力仍发起派单')
    snapshots = calls.filter(c => c.method === 'snapshot').length
    s.project.draining = true
    await wait(() => calls.filter(c => c.method === 'snapshot').length > snapshots && !byId('drain').hidden)
    await click('换配置接力')
    check(byId('fields').textContent.includes('项目正在收尾'),'收尾时缺少接力反馈')
    check(!find('确认接力'),'收尾时仍可确认接力')
    await click('完成'); await close()
    check(calls.filter(c => c.method === 'task.dispatch' && c.params.id === '额度任务').length === beforeRelay,'收尾反馈触发了派单')
    snapshots = calls.filter(c => c.method === 'snapshot').length
    s.project.draining = false
    await wait(() => calls.filter(c => c.method === 'snapshot').length > snapshots && byId('drain').hidden)
    await click('换配置接力')
    byId('fields').querySelector('select').value = 'ds'
    await click('确认接力'); await close()
    const relayCalls = calls.filter(c => c.method === 'task.dispatch' && c.params.id === '额度任务' &&
      c.params.profileId === 'ds' && c.params.expectedRevision === 9)
    check(relayCalls.length === 1,'确认接力没有且仅派发一次')
    check(relayCalls[0].params.profileId === 'ds','接力执行配置错误')
    await wait(() => document.querySelector('.run-select')?.querySelector('option[value="quota-run"]'))
    const oldRun = document.querySelector('.run-select')
    oldRun.value = 'quota-run'
    oldRun.dispatchEvent(new Event('change'))
    await wait(() => document.querySelector('.run-select').value === 'quota-run')
    await click('打开会话/记录')
    check(calls.filter(c => c.method === 'openRun').at(-1)?.id === 'quota-run','旧运行的原会话不可查看')
    stage = '收尾'
    s.project.draining = true
    s.project.pendingDrain = ['开始任务']
    await wait(() => !byId('drain').hidden)
    check(byId('drain-status').textContent.includes('开始任务'),'待收尾任务缺失')
    await click('取消收尾并恢复派发')
    await wait(() => byId('drain').hidden)
    check(last('shutdown.cancel'),'取消收尾未传达')
    stage = '文档关联导航 · 等待工单卡片'
    s.tasks.push({id:'文档来源',title:'完善 README.md',prompt:'维护 README.md',acceptance:'README.md 可阅读',
      status:'done',dependencies:[],updatedAt:'2026-11-24T08:00:00.000Z'})
    s.tasks.push({id:'文档工单',title:'更新项目文档 · 完善 README.md',prompt:'维护 README.md',acceptance:'README.md 可阅读',
      status:'done',dependencies:['文档来源'],updatedAt:'2026-11-24T09:00:00.000Z'})
    await wait(() => [...document.querySelectorAll('.card')]
      .some(card => card.textContent.includes('更新项目文档 · 完善 README.md')))
    stage = '文档关联导航 · 打开文档面板'
    await click('项目文档')
    await wait(() => byId('dialog').open && byId('dialog-title').textContent === '项目文档' &&
      byId('fields').querySelectorAll('.doc-related-open').length === 2)
    stage = '文档关联导航 · 打开文档来源'
    const firstDocButtons = [...byId('fields').querySelectorAll('.doc-related-open')]
    const sourceButton = firstDocButtons.find(button => button.textContent.includes('文档来源'))
    check(sourceButton,'文档来源工单没有导航按钮')
    sourceButton.click()
    await close()
    check(byId('detail').textContent.includes('文档来源'),'文档来源没有定位到项目工单')
    stage = '文档关联导航 · 重新打开文档面板'
    await click('项目文档')
    await wait(() => byId('dialog').open && byId('dialog-title').textContent === '项目文档' &&
      byId('fields').querySelectorAll('.doc-related-open').length === 2)
    stage = '文档关联导航 · 打开文档工单'
    const documentButton = [...byId('fields').querySelectorAll('.doc-related-open')]
      .find(button => button.textContent.includes('文档工单'))
    check(documentButton,'文档工单没有导航按钮')
    documentButton.click()
    await close()
    check(byId('detail').textContent.includes('文档工单'),'文档工单没有定位到项目工单')

    stage = '旧详情弹窗保留提交目标'
    const managed = {id:'managed',title:'受管总控',status:'running',kind:'supervisor',revision:11}
    s.tasks.push(managed)
    const makeRun = n => ({id:'managed-' + n,taskId:managed.id,status:'running',startedAt:10 + n,adapter:'dsh'})
    s.runs.unshift(makeRun(1))
    await wait(() => [...document.querySelectorAll('.card')].some(card => card.textContent.includes(managed.title)))
    ;[...document.querySelectorAll('.card')].find(card => card.textContent.includes(managed.title)).click()
    for (const [method,open,submit,run] of [
      ['task.cancel','终止任务','确认终止',1], ['task.steer','补充指令','发送',2]
    ]) {
      await click(open)
      if (method === 'task.steer') byId('fields').querySelector('textarea').value = '原窗口补充指令'
      managed.revision++
      s.runs.unshift(makeRun(run + 1))
      await wait(() => byId('detail').querySelector('.run-select')?.value === 'managed-' + (run + 1))
      await click(submit)
      await wait(() => byId('form-error').textContent.includes('未执行'))
      const request = last(method)
      check(request.expectedRunId === 'managed-' + run && request.expectedRevision === 10 + run,
        '旧弹窗把操作改投新 Run')
      check(managed.status === 'running','旧弹窗改变了新 Run 的状态')
      await click('取消'); await close()
    }

    stage = '换绑窗口冻结绑定修订和控制修订'
    s.project.supervisor = {revision:8}
    s.project.supervisorControlRevision = 9
    await wait(() => byId('supervisor').textContent.includes('未绑定'))
    await click('绑定总控')
    byId('fields').querySelector('input').value = 'new-external'
    s.project.supervisor = {revision:10,threadId:'later-external',harness:'codex'}
    s.project.supervisorControlRevision = 11
    await wait(() => byId('supervisor').textContent.includes('later-external'))
    await click('绑定')
    await wait(() => byId('form-error').textContent.includes('未执行'))
    check(last('project.bind').expectedBindingRevision === 8 && last('project.bind').expectedControlRevision === 9 &&
      last('project.bind').requestId && s.project.supervisor.threadId === 'later-external','旧换绑窗口覆盖了新绑定')
    await click('取消'); await close()

    stage = '双窗口换绑后打开旧面板当前入口'
    const demo = window.demo
    const external = threadId => ({id:'bound:codex:' + threadId,nativeSessionId:threadId,status:'bound',
      native:{targetKey:threadId === 'window-target-a' ? demo.oldTargetKey : 'fixture-target-b'},
      actions:[{id:'open',enabled:true,label:'打开原生会话'}]})
    s.project.supervisor = {revision:20,threadId:'window-target-a',harness:'codex'}
    s.project.supervisorControlRevision = 21
    demo.supervisor = {current:external(s.project.supervisor.threadId),summary:{},profiles:[],history:[]}
    demo.supervisorBind = binding => { demo.supervisor.current = external(binding.threadId) }
    demo.openSupervisor = () => ({kind:'url'})
    await wait(() => byId('supervisor').textContent.includes('window-target-a') && !byId('open-supervisor').hidden)
    byId('open-supervisor').click()
    check(last('openSupervisor')?.expectedBindingRevision === 20 && last('openSupervisor')?.expectedControlRevision === 21,
      '顶栏未传递显示时的绑定和控制修订')
    byId('supervisor-panel').click()
    await wait(() => find('打开原生会话'))
    check(byId('fields').textContent.includes('window-target-a'),'窗口 A 未显示原目标')
    const peer = window.open('/index.html?peer','_blank')
    check(peer,'未能打开窗口 B')
    try {
      await wait(() => peer.document.getElementById('supervisor')?.textContent.includes('window-target-a'))
      peer.document.getElementById('bind').click()
      peer.document.getElementById('fields').querySelector('input').value = 'window-target-b'
      await click('绑定',peer.document)
      await wait(() => peer.document.getElementById('supervisor').textContent.includes('window-target-b'))
      check(demo.supervisor.current.nativeSessionId === 'window-target-b' &&
        byId('fields').textContent.includes('window-target-a'),'窗口 A 未保留旧面板快照')
      await click('打开原生会话')
      await wait(() => byId('fields').textContent.includes('已请求打开原生会话'))
      report.dataset.openSelector = encodeURIComponent(JSON.stringify(last('openSupervisor')))
      check(last('openSupervisor').targetKey === demo.oldTargetKey,
        '窗口 A 的当前入口请求丢失了显示目标')
    } finally { peer.close() }
    await click('关闭'); await close()

    stage = '未验证的当前和归档入口'
    s.project.supervisorConflict = '无法确认受管工单归属'
    s.project.supervisor.canOpen = true
    await wait(() => byId('open-supervisor').hidden)
    demo.supervisor = {current:{id:'conflict',managed:true,runId:'wrong-run',nativeSessionId:'wrong-session',
      nativeLink:'\x63odex://threads/wrong-session',conflict:s.project.supervisorConflict},summary:{},profiles:[],
      history:[{id:'unverified-history',unverified:true,nativeSessionId:'bad-history',runId:'bad-run'},
        {id:'verified-history',nativeSessionId:'good-history',native:{link:'\x63odex://threads/good-history'}}]}
    byId('supervisor-panel').click()
    await wait(() => find('打开原生会话')?.disabled && find('打开旧原生会话'))
    check(!find('打开旧执行记录'),'未验证历史仍有打开按钮')
    check(byId('fields').textContent.includes(s.project.supervisorConflict),'面板缺少归属冲突原因')
    await click('关闭'); await close()
    delete s.project.supervisorConflict

    stage = '纯修订号启动与 busy 原请求重试'
    demo.supervisor = {current:null,bindingRevision:8,controlRevision:9,
      actions:[{id:'start',enabled:true,label:'启动项目总控'}],
      summary:{},profiles:[{id:'ds',adapter:'dsh'}],history:[]}
    let submitted = 0
    demo.supervisorWrite = () => {
      submitted++
      if (submitted === 1) {
        demo.supervisor.bindingRevision = 10
        demo.supervisor.controlRevision = 11
        return {busy:true}
      }
      if (submitted === 2) {
        demo.supervisorReadError = true
        return {applied:true}
      }
      return {replay:true}
    }
    byId('supervisor-panel').click()
    await wait(() => find('启动项目总控'))
    const prompt = () => byId('fields').querySelector('.supervisor-root textarea')
    prompt().value = '保留输入'
    prompt().dispatchEvent(new Event('input'))
    await click('刷新并回读')
    await wait(() => find('启动项目总控') && !find('启动项目总控').disabled)
    check(prompt().value === '保留输入','刷新面板丢失输入')
    await click('启动项目总控')
    await wait(() => find('重试原启动请求') && !find('重试原启动请求').disabled)
    const frozen = JSON.stringify(last('supervisor.start'))
    const original = JSON.parse(frozen)
    check(original.expectedBindingRevision === 8 && original.expectedControlRevision === 9 &&
      original.expectedRunId === null && original.expectedSessionId === null && original.prompt === '保留输入',
      '纯版本状态没有作为启动条件')
    check(byId('fields').textContent.includes('未执行') && prompt().readOnly && prompt().value === '保留输入',
      'busy 没有保留和锁定原输入')
    await click('重试原启动请求')
    await wait(() => byId('fields').textContent.includes('回读失败'))
    check(JSON.stringify(last('supervisor.start')) === frozen,'busy 重试改变了原请求')
    demo.supervisorReadError = false
    await click('重试原启动请求')
    await wait(() => !find('重试原启动请求'))
    check(JSON.stringify(last('supervisor.start')) === frozen && submitted === 3,'回读失败后的重试产生了新意图')

    stage = '启动落账后被取消仍确认已执行'
    const cancelled = {id:'committed-session',taskId:'committed-task',runId:'committed-run',status:'stopped',
      taskStatus:'cancelled',runStatus:'cancelled'}
    demo.supervisorWrite = () => {
      demo.supervisor.current = cancelled
      return {applied:true,stale:false,supersededAfterCommit:true,current:cancelled}
    }
    prompt().value = '提交后被另一入口取消'
    prompt().dispatchEvent(new Event('input'))
    await click('启动项目总控')
    await wait(() => find('启动项目总控') && !find('启动项目总控').disabled)
    const resultText = byId('fields').textContent
    check(resultText.includes('项目总控启动请求已执行，目标随后已变化，已回读核心状态') &&
      !resultText.includes('未执行'),'把落账后取消的启动误报为未执行')
    check(resultText.includes('committed-run') && resultText.includes('已停止'),'面板未显示回读的最新状态')

    stage = '冲突停止及历史入口'
    demo.supervisor.current = {id:'managed-session',managed:true,taskId:'managed',runId:'managed-3',status:'running',
      actions:[{id:'stop',enabled:true,label:'停止总控'},{id:'resume',enabled:false,label:'恢复总控'}]}
    demo.supervisor.actions = [{id:'start',enabled:false,label:'启动项目总控'},
      ...demo.supervisor.current.actions]
    demo.supervisor.history = [
      {id:'bound:codex:old-external',nativeSessionId:'old-external',native:{link:'\x63odex://threads/old-external'}},
      {id:'managed-history',runId:'managed-1',native:{runId:'managed-1'}}
    ]
    demo.supervisorWrite = () => ({stale:true})
    demo.openSupervisor = selector => selector.historyId === 'managed-history' ? {kind:'run',runId:'managed-1'} : {kind:'url'}
    await click('刷新并回读')
    await wait(() => find('停止总控') && !find('停止总控').disabled)
    check(find('启动项目总控').disabled && find('恢复总控').disabled,'冲突时允许启动或恢复')
    await click('停止总控')
    await wait(() => byId('fields').textContent.includes('未执行'))
    const stop = last('supervisor.stop')
    check(stop.expectedSessionId === 'managed-session' && stop.expectedTaskId === 'managed' && stop.expectedRunId === 'managed-3' &&
      stop.expectedBindingRevision === 10 && stop.expectedControlRevision === 11 && stop.requestId,'停止请求丢失定向证据')

    stage = '失败后恢复与历史入口'
    demo.supervisor.current.status = 'failed'
    demo.supervisor.controlRevision++
    demo.supervisor.actions = [{id:'resume',enabled:true,label:'恢复总控'}]
    demo.supervisorWrite = () => ({applied:true})
    await click('刷新并回读')
    await click('恢复总控')
    await wait(() => byId('fields').textContent.includes('恢复请求已确认'))
    const resume = last('supervisor.resume')
    check(resume.expectedRunId === 'managed-3' && resume.expectedControlRevision === 12 &&
      resume.requestId !== stop.requestId,'恢复请求未使用失败后的新目标')
    await click('打开旧原生会话')
    check(last('openSupervisor').historyId === 'bound:codex:old-external','历史入口被替换成当前绑定')
    await click('打开旧执行记录')
    await wait(() => byId('fields').textContent.includes('测试会话内容'))
    check(last('run.history').id === 'managed-1','无原生 open 的 Run 未打开执行记录')
    await click('完成'); await close()

    stage = '暂停回执过期时额度窗口和工单编辑器保持打开'
    Object.assign(quotaTask,{status:'blocked',revision:30})
    quotaRun.startedAt = 20
    s.project.policy = {...s.project.policy,monitorQuota:true}
    const verifyStalePause = async label => {
      const revision = quotaTask.revision++
      const readCount = calls.filter(call => call.method === 'snapshot').length
      await click(label)
      await wait(() => byId('fields').querySelector('[role="alert"]:not([hidden])')?.textContent.includes('未执行'))
      await wait(() => calls.filter(call => call.method === 'snapshot').length > readCount)
      check(last('task.pause')?.expectedRevision === revision && quotaTask.status === 'blocked','暂停未校验打开时的版本')
      check(byId('dialog').open && !/工单已暂停|已暂停派发/.test(byId('notice').textContent),'过期暂停关闭了窗口或提示成功')
    }
    await wait(() => find('暂停等待额度恢复'))
    await verifyStalePause('暂停等待额度恢复')
    await click('稍后处理'); await close()
    s.project.policy.monitorQuota = false
    const currentCard = [...document.querySelectorAll('.card')].find(card => card.textContent.includes(quotaTask.title))
    currentCard.click()
    await click('编辑工单')
    await wait(() => find('暂停派发'))
    await verifyStalePause('暂停派发')
    report.textContent = '通过'
  } catch (err) { report.textContent = stage + ' · ' + err.message }
}
const browser = process.env.AO_TEST_BROWSER
async function runBoard(t, preload, actions, rpc, preloadArg) {
  const assets = new Map()
  const index=await readFile(new URL('index.html',import.meta.url),'utf8')
  assets.set('/index.html',index)
  for (const [,name] of index.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)) assets.set('/'+name,await readFile(new URL(name,import.meta.url),'utf8'))
  if (rpc) assets.set('/index.html',index.replace("script-src 'self'", "script-src 'self'; connect-src 'self'"))
  assets.set('/fixture.js','('+preload.toString()+')('+ (JSON.stringify(preloadArg) ?? '') +')')
  assets.set('/actions.js','('+actions.toString()+')()')
  assets.set('/index.html', assets.get('/index.html').replace('<script defer src="renderer.js"></script>',
    '<script defer src="fixture.js"></script><script defer src="renderer.js"></script><script defer src="actions.js"></script>'))
  const server = createServer(async (req,res) => {
    const pathname = new URL(req.url,'http://127.0.0.1').pathname
    if (rpc && req.method === 'POST' && pathname === '/rpc') {
      try {
        let body = ''
        for await (const part of req) body += part
        const {method,params} = JSON.parse(body)
        res.end(JSON.stringify({result:await rpc(method,params)}))
      } catch (error) {
        res.end(JSON.stringify({error:error.message}))
      }
      return
    }
    const data = assets.get(pathname)
    if (!data) {res.writeHead(404).end();return}
    const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css' : 'text/html'
    res.writeHead(200,{'Content-Type':type+'; charset=utf-8'}).end(data)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const profile = await mkdtemp(join(tmpdir(),'ao-board-browser-'))
  // The fixture serves only synthetic data on loopback. An isolated test runner can opt out of Chromium's nested sandbox.
  const sandboxArgs = process.env.AO_TEST_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []
  const proc = spawn(browser,[...sandboxArgs,'--headless','--disable-gpu','--disable-extensions','--disable-background-networking','--disable-popup-blocking',
    '--no-first-run','--disable-sync','--user-data-dir='+profile,'--window-size=1024,768','--virtual-time-budget=60000','--dump-dom',
    'http://127.0.0.1:'+server.address().port+'/index.html'],{stdio:['ignore','pipe','pipe'],windowsHide:true})
  t.after(async () => {
    if (proc.exitCode == null && proc.signalCode == null) proc.kill()
    await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  })
  let html = ''
  let diagnostics = ''
  proc.stdout.setEncoding('utf8').on('data',part => { html += part })
  proc.stderr.setEncoding('utf8').on('data',part => { diagnostics = (diagnostics + part).slice(-4000) })
  const [code] = await once(proc,'close')
  assert.equal(code,0,diagnostics)
  const [, attributes, result] = html.match(/<output id="test-result"([^>]*)>(.*?)<\/output>/) ?? []
  assert.equal(result, '通过', 'Browser result '+(attributes??'')+'; '+diagnostics.slice(-800))
  return attributes
}

test('Chromium 验证任务详情、接力、总控绑定和历史入口及回执重试', {skip:!browser, timeout:90000}, async t => {
  await assertOldSupervisorRoute(async targetKey => {
    const attributes = await runBoard(t,fixture,interactions,undefined,targetKey)
    return JSON.parse(decodeURIComponent(attributes.match(/data-open-selector="([^"]+)"/)[1]))
  })
})

function corePreload() {
  window.board = {async call(method, params) {
    const {result,error} = await fetch('/rpc',{method:'POST',body:JSON.stringify({method,params})}).then(res => res.json())
    if (error) throw Error(error)
    return result
  }}
}

async function reviewInteractions() {
  if (location.search === '?peer') return
  const report = document.body.appendChild(document.createElement('output'))
  report.id = 'test-result'
  const wait = async (read, reason) => {
    for (let i = 0; i < 300; i++) {
      const value = read()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve,25))
    }
    throw Error(reason)
  }
  const click = async (doc, text) => {
    const button = await wait(() => [...(doc.querySelector('dialog[open]') || doc).querySelectorAll('button')]
      .find(node => node.textContent === text && !node.disabled && node.checkVisibility()),text)
    button.click()
  }
  const dialog = document.querySelector('dialog')
  const error = document.getElementById('form-error')
  const fill = async doc => {
    const field = await wait(() => doc.querySelector('dialog[open] textarea'),'未打开验收说明')
    field.value = '已检查同树交付'
  }
  try {
    const card = await wait(() => document.querySelector('.card'),'未读取工单')
    card.click()
    await click(document,'查看差异并验收')
    await fill(document)

    const peer = window.open('/index.html?peer','_blank')
    const peerCard = await wait(() => peer.document.querySelector('.card'),'第二窗口未读取工单')
    peerCard.click()
    await click(peer.document,'恢复所选执行')
    await click(peer.document,'确认恢复')
    await wait(() => !peer.document.querySelector('dialog[open]'),'恢复未完成')
    await click(peer.document,'查看差异并验收')
    await fill(peer.document)

    for (const action of ['登记复核通过','通过验收']) {
      error.hidden = true
      await click(document,action)
      await wait(() => dialog.open && !error.hidden && error.textContent === '未执行，工单或执行已变化，请刷新',
        action + '未在原窗口显示过期提示')
    }
    await click(peer.document,'登记复核通过')
    await wait(() => !peer.document.querySelector('dialog[open]'),'R2 复核未完成')
    await click(peer.document,'查看差异并验收')
    await fill(peer.document)
    await click(peer.document,'通过验收')
    await wait(() => !peer.document.querySelector('dialog[open]'),'R2 验收未完成')
    peer.close()
    report.textContent = '通过'
  } catch (error) { report.textContent = error.message }
}

test('Chromium 两个验收窗口同树 R1→R2，旧复核和验收返回 stale', {skip:!browser, timeout:90000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'ao-board-review-'))
  let core
  t.after(async () => {
    try {
      await core?.request('shutdown',{mode:'stop'})
      core?.store.db.close()
    } finally { await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}) }
  })
  await initializePublication(root, {allowExistingEmptyDir:true})
  git(root,['config','user.name','AO Fixture'])
  git(root,['config','user.email','fixture@localhost'])
  git(root,['config','core.autocrlf','false'])
  const head = git(root,['commit-tree',git(root,['mktree']),'-m','Fixture baseline'])
  git(root,['update-ref','refs/heads/main',head])
  const registry = new Registry()
  registry.modules.set('dsh',{id:'dsh',title:'Fixture DSH',probe:async () => ({available:true,capabilities:[]}),
    run:async ({worktree}) => {
      await writeFile(join(worktree,'delivery.txt'),'同一份交付\n')
      return {text:'已交付',sessionId:'fixture-review-session'}
    }})
  core = new Core(root,registry)
  await core.request('project.settings',{defaultProfileId:'dsh'})
  await core.request('policy.save',{autoMerge:true})
  const task = await core.request('task.create',{title:'验收目标回归',prompt:'提交固定差异',acceptance:'核对交付内容'})
  await core.request('task.dispatch',{id:task.id})
  const waitForReview = async () => {
    for (let i = 0; i < 600; i++) {
      if (core.store.task(task.id).status === 'review' && (await core.request('ping')).active === 0) return
      await delay(25)
    }
    assert.fail('Worker 未完成交付')
  }
  await waitForReview()
  const r1 = core.store.latest(task.id)
  const staleWrites = []
  let firstReview
  let r2
  await runBoard(t,corePreload,reviewInteractions,async (method,params) => {
    const input = checkedCommand(method,params)
    if (method === 'task.review' && r2) await waitForReview()
    const before = core.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get().seq
    const result = viewCommand(method,await core.request(method,input))
    if (method === 'task.review') {
      if (!firstReview) {
        firstReview = result
        assert.equal(result.runId,r1.id)
      } else {
        assert.equal(result.runId,r2.id)
        assert.equal(result.revision,firstReview.revision)
      }
      assert.equal(result.taskRevision,core.store.task(task.id).revision)
    }
    if (method === 'task.resume') {
      r2 = core.store.latest(task.id)
      assert.notEqual(r2.id,r1.id)
      await waitForReview()
      r2 = core.store.run(r2.id)
      assert.equal(r2.cwd,r1.cwd)
    }
    if (['task.verify','task.accept'].includes(method) && input.expectedRunId === r1.id) {
      assert.equal(input.expectedRevision,firstReview.taskRevision)
      assert.equal(input.revision,firstReview.revision)
      assert.equal(result.stale,true)
      assert.equal(core.store.task(task.id).status,'review')
      assert.equal(core.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get().seq,before)
      assert.equal(git(root,['rev-parse','HEAD']),head)
      assert.equal(core.store.run(r2.id).commitHash,null)
      staleWrites.push(method)
      // Check each target predicate independently with the other selector pointing to R2.
      for (const target of [
        {expectedRunId:r1.id,expectedRevision:core.store.task(task.id).revision},
        {expectedRunId:r2.id,expectedRevision:firstReview.taskRevision}
      ]) {
        // These are different intents, not retries of the browser's exact ID.
        assert.equal((await core.request(method,{...input,...target,requestId:undefined,operationContract:undefined})).stale,true)
      }
      assert.equal(core.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get().seq,before)
      // Verify R1 with auto-merge enabled, then exercise both buttons independently on R2.
      if (method === 'task.accept') await core.request('policy.save',{autoMerge:false})
    }
    return result
  })
  assert.deepEqual(staleWrites,['task.verify','task.accept'])
  assert.equal(core.store.task(task.id).status,'done')
  const writes = core.store.events(0,task.id).filter(event => ['review.recorded','task.accepted'].includes(event.type))
  assert.deepEqual(writes.map(event => [event.type,event.runId]),[['review.recorded',r2.id],['task.accepted',r2.id]])
  assert.equal(await readFile(join(root,'delivery.txt'),'utf8'),'同一份交付\n')
  assert.equal((await core.request('task.accept',{id:task.id,summary:'旧调用',revision:firstReview.revision,
    expectedRunId:r1.id})).stale,true)
})

