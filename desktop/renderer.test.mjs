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
        case 'snapshot.taskDetail': {
          const task=s.tasks.find(t=>t.id===params.id), run=s.runs.find(r=>r.taskId===params.id)
          return {task:{...task,mergeHold:{active:false}},runs:[run]}
        }
        case 'assurance.state': return {taskId:params.id,runId:'review-fixture',revision:'reviewed-01',taskRevision:1,
          mergeHold:{active:false},mergeStatus:'unverified',plan:null}
        case 'task.review': return {runId:s.runs.find(r=>r.taskId===params.id)?.id,
          taskRevision:s.tasks.find(t=>t.id===params.id)?.revision,revision:'reviewed-01',diff:'+ 已查看的差异'}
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
  const wait = async (fn, reason = () => '等待界面超时') => {
    for (let i = 0; i <= 240; i++) {
      const value = fn()
      if (value) return value
      if (i < 240) await new Promise(resolve => setTimeout(resolve,25))
    }
    throw Error(reason())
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
    await wait(() => !byId('dependencies').disabled && byId('dependencies').checkVisibility(),
      () => '依赖图入口不可用')
    byId('dependencies').click()
    const graph = await wait(() => document.querySelector('dialog[open] #dependency-graph'),
      () => '未打开依赖图弹窗')
    // Observe the production SVG edge without coupling the test timer to a frame.
    const prerequisite = await wait(() =>
      graph.querySelector('.dep-edge[data-from="开始任务"][data-to="依赖任务"]') &&
      graph.querySelector('.dep-node[data-task-id="开始任务"]'),
    () => '依赖连线未就绪，节点数 '+graph.querySelectorAll('.dep-node').length+
      '，视口 '+graph.querySelector('.dep-edges')?.getAttribute('viewBox'))
    prerequisite.focus()
    check(document.activeElement === prerequisite,'前置工单未获得焦点')
    prerequisite.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))
    check(document.activeElement.dataset.taskId === '依赖任务','方向键没有移到后续工单')
    document.activeElement.click()
    await wait(() => !byId('dialog').open, () => '选择依赖工单后弹窗未关闭')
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
    byId('fields').querySelector('fieldset.checks input[type="checkbox"]').checked = true
    const n = calls.filter(c => c.method === 'snapshot').length
    await wait(() => calls.filter(c => c.method === 'snapshot').length > n)
    check(controls[0].value === '新建工单','轮询丢失输入')
    await click('创建任务'); await close()
    check(last('task.create').dependencies[0] === '开始任务','创建依赖错误')
    check(['manualAcceptance','mergeHold','reason'].every(key=>!Object.hasOwn(last('task.create'),key)),'默认按项目策略不应传单工单限制')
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
    s.runs.unshift({...lost,id:'review-fixture',status:'succeeded',startedAt:3})
    s.project.policy = {...s.project.policy,manualAcceptance:false}
    Object.assign(s.tasks[0],{status:'review',manualAcceptance:false,revision:1,mergeHold:{active:true,reason:'先别合入'}})
    await click('要求修改')
    byId('fields').querySelector('textarea').value = '补测试'
    await click('退回修改'); await close()
    check(last('task.changes').message === '补测试','修改参数错误')
    const oldId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const slot='ao-long-operation:'+JSON.stringify([s.project.path,'write','开始任务'])
    localStorage.setItem(slot,JSON.stringify({requestId:oldId,method:'task.accept'}))
    await click('查看差异并验收')
    await wait(() => byId('dialog').open && byId('dialog-title').textContent === '验收任务')
    check(byId('fields').querySelector('pre').textContent === '+ 已查看的差异','差异未显示')
    const statusText=()=>byId('fields').textContent
    for (const label of ['仅登记复核通过','验收并合入本地目标']) {
      check(find(label)?.disabled,'不完整或矛盾限制仍可写：'+label)
      find(label).dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}))
    }
    check(statusText().includes('先别合入'),'宽摘要上的限制被详情覆盖')
    Object.assign(s.tasks[0],{mergeHold:{active:false},mergeStatus:'unverified'})
    await wait(()=>statusText().includes('合入状态待核实'))
    check(find('验收并合入本地目标').disabled,'明确未核实仍可写')
    for (const [state, reason, expected] of [
      ['rejected','缺少独立验证','缺少独立验证'],
      ['rejected','已补记历史 Git 发布，未验收当前工单','未验收当前工单'],
      ['running','','正在核对合入结果'],
      ['succeeded','','请另行核对实际合入结果']
    ]) {
      window.demo.pendingAccept={state,reason,requestId:oldId,method:'task.accept',taskId:'开始任务'}
      await click('核对上次验收回执')
      await wait(()=>statusText().includes(expected))
      check(last('operation.status').requestId===oldId&&byId('dialog').open,'回执核对改变目标或关闭候选')
    }
    check(!last('task.accept')&&!last('task.verify'),'候选或回执查询发出了写入')
    localStorage.removeItem(slot)
    await click('完成'); await close()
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
    check(!health.includes('影响说明'),'正常费用桥误报异常')
    const savedBridge=s.bridge, fields=byId('fields')
    for (const [bridge,label,impact] of [
      [null,'未检测到报告',false],[{health:'no_record'},'无会话费用记录',false],
      [{health:'missing_service'},'未配置费用服务',true],[{health:'timeout'},'读取超时',true],
      [{health:'unavailable',message:'DSH 费用桥连接不可用，本轮费用未测。'},'费用桥未就绪',true],
      [{health:'<img src=opaque-private>',message:'opaque-private',warnings:savedBridge.warnings},'未知',true],
    ]) {
      s.bridge=bridge
      await click('重新检测插件')
      await wait(()=>[...fields.querySelectorAll('dt')].find(n=>n.textContent==='费用桥')?.nextElementSibling?.textContent===label)
      check(fields.textContent.includes('不影响任务执行')===impact,'费用桥影响边界不正确：'+label)
      if(bridge?.health==='unavailable')check(fields.textContent.includes(bridge.message),'缺少安全诊断')
      if(bridge?.warnings)check(fields.textContent.includes('test-meter')&&!fields.textContent.includes('opaque-private')&&
        !fields.querySelector('img[src="opaque-private"]'),'诊断泄露或遮盖原有告警')
    }
    s.bridge=savedBridge
    await click('重新检测插件')
    await wait(()=>fields.textContent.includes('账户余额0 CNY')&&!fields.textContent.includes('影响说明'))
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

function costBridgeFixture(health) {
  const project={id:'demo',name:'费用演示',path:'fixture',isGit:true,status:'ready'}
  window.expectedBridgeHealth=health
  const bridge={health,warnings:[{code:'read_failed',plugin:'meter',message:'原有费用诊断'}]}
  const snap=()=>({version:1,epoch:'demo',highWaterSeq:1,project,tasks:[],runs:[],events:[],recentEvents:[],
    profiles:[],plugins:[],pendingRequests:[],modules:[],bridge})
  window.projects={list:async()=>({current:project,projects:[project]}),probe:async()=>({plugins:[],profiles:[]})}
  window.board={call:async(method)=>{
    if(['snapshot','snapshot.summary'].includes(method))return snap()
    if(method==='snapshot.delta')return {mode:'delta',epoch:'demo',highWaterSeq:1,fromSeq:1,unchanged:true}
    if(method==='worktree.inventory')return {ok:true,root:'E:\\fixture',summary:{},entries:[{
      path:'E:\\fixture\\.ao\\worktrees\\A-keep',displayPath:'.ao/worktrees/A-keep',kind:'own',insideProject:true,
      task:{id:'T-KEPT',title:'受保护工单',status:'done'}
    }]}
    if(method==='worktree.cleanup.plan')return {ok:true,root:'E:\\fixture',candidates:[{
      id:'wt-'+'a'.repeat(64),fingerprint:'b'.repeat(64),path:'E:/fixture/.ao/worktrees/A-candidate',
      taskId:'T-CANDIDATE',delivery:'merged'
    },{
      id:'wt-'+'b'.repeat(64),fingerprint:'c'.repeat(64),path:'E:/fixture/.ao/worktrees/A-candidate-2',
      taskId:'T-CANDIDATE-2',delivery:'archived'
    }],protected:[{id:'keep',path:'E:/fixture/.ao/worktrees/A-keep',reasons:['dirty']},
      {id:'unknown',path:'E:/fixture/.ao/worktrees/A-unassigned',reasons:['unknown']}],page:{nextOffset:null}}
    if(method==='worktree.cleanup.execute')window.cleanupExecuteCount=(window.cleanupExecuteCount||0)+1
    if(method==='watchdog.state')return {entries:[]}
    if(['supervisor.state','cost.budget.state','assurance.state'].includes(method))return {}
    throw Error('unimplemented fixture read: '+method)
  }}
}

async function costBridgeInteractions() {
  const wait=async (fn,label)=>{
    for(let i=0;i<200;i++){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,20))}
    throw Error('等待 '+label+' 超时')
  }
  const byId=id=>document.getElementById(id)
  const measure=async(node,scene)=>{
    node.scrollIntoView({block:'center',inline:'nearest'})
    await new Promise(requestAnimationFrame)
    const r=node.getBoundingClientRect(), visible=r.width>0 && r.height>0 && r.left>=0 && r.right<=innerWidth &&
      r.top>=0 && r.bottom<=innerHeight && node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    if(!visible || node.scrollWidth>node.clientWidth+1) throw Error(scene+' 说明被遮挡或溢出')
    const textNode=node.querySelector('span:last-child') ?? node
    const paint=document.createElement('canvas').getContext('2d',{willReadFrequently:true})
    const layer=color=>{paint.fillStyle=color;paint.fillRect(0,0,1,1)}
    layer('white')
    const ancestors=[]
    for(let el=textNode;el;el=el.parentElement)ancestors.push(el)
    for(const el of ancestors.reverse())layer(getComputedStyle(el).backgroundColor)
    const luminance=()=>Array.from(paint.getImageData(0,0,1,1).data).slice(0,3)
      .map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
      .reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0)
    const background=luminance()
    layer(getComputedStyle(textNode).color)
    const foreground=luminance()
    const contrast=(Math.max(foreground,background)+0.05)/(Math.min(foreground,background)+0.05)
    if(contrast<4.5)throw Error(scene+' 正文对比度 '+contrast.toFixed(3)+':1')
    await new Promise(resolve=>{window.b85Visual={scene,proof:{contrast:contrast.toFixed(3)},next:resolve}})
  }
  try {
    await wait(()=>/核心已连接|连接已恢复/.test(byId('connection').textContent),'核心连接')
    byId('nav-quota').click()
    const modern=await wait(()=>[...document.querySelectorAll('.gov-issue-note')].find(n=>n.textContent.includes('不影响任务执行')),'费用治理卡说明')
    if(document.querySelector('.gov-blocked-callout')) throw Error('费用桥状态误报预算阻塞')
    await measure(modern,'cost-modern')
    byId('nav-plugins').click()
    const fields=byId('fields')
    const classic=await wait(()=>byId('dialog').open && [...fields.querySelectorAll('dd')].find(n=>n.textContent.includes('不影响任务执行')),'插件弹窗说明')
    if(!fields.textContent.includes('原有费用诊断'))throw Error('费用桥说明覆盖已有告警')
    if(!fields.textContent.includes(window.expectedBridgeHealth==='missing_service'?'未配置费用服务':'读取超时'))throw Error('费用状态与夹具不符')
    await measure(classic,'cost-classic')
    await measure(byId('dialog-title'),'cost-title')
    byId('dialog').close()
    byId('nav-worktrees').click()
    const check=await wait(()=>[...byId('fields').querySelectorAll('button')].find(b=>b.textContent==='检查可复核清理'),'清理预览入口')
    check.focus()
    check.click()
    const body=await wait(()=>[...byId('fields').querySelectorAll('p')].find(p=>p.textContent.includes('A-keep')),'计划回执')
    if(document.activeElement!==document.querySelector('.worktree-cleanup button'))
      throw Error('读取计划后未保留入口焦点')
    await measure(body,'cost-tree-body')
    await measure(byId('dialog-title'),'cost-tree-title')

    await measure(byId('fields').querySelector('.worktree-cleanup button'),'cost-tree-button')
    const section=fields.querySelector('.worktree-cleanup')
    const findButton=text=>[...section.querySelectorAll('button')].find(b=>b.textContent===text)
    const checkboxes=()=>section.querySelectorAll('input[type="checkbox"]')
    const checkbox=()=>checkboxes()[1]
    const step=scene=>new Promise(resolve=>{window.b85Visual={scene,next:resolve}})
    if(!body.textContent.includes('清单关联工单：T-KEPT · 受保护工单') ||
      ![...section.querySelectorAll('p')].some(p=>/A-unassigned.*未提供工单.*unknown/.test(p.textContent)) ||
      checkboxes().length!==2)
      throw Error('受保护行没有按只读清单精确补全，或未知行被误标为关联')
    checkbox().focus()
    await step('cleanup-select')
    if(!checkbox().checked || checkboxes()[0].checked || document.activeElement!==checkbox() ||
      !checkbox().matches(':focus-visible'))throw Error('键盘勾选后未保留原复选框焦点和选择')
    findButton('清理选中工作树').focus()
    await step('cleanup-confirm')
    if(document.activeElement!==findButton('返回复核') || !document.activeElement.matches(':focus-visible'))
      throw Error('确认阶段没有聚焦保守的返回操作')
    await step('cleanup-return')
    if(document.activeElement!==findButton('清理选中工作树') || !checkbox().checked ||
      findButton('确认清理以上工作树') || window.cleanupExecuteCount)
      throw Error('键盘取消没有回到复核，或误触实际清理')
    window.b85Visual={done:true}
  } catch(error){window.b85Visual={error:error.message}}
}

test('Chromium 1024×640 双主题：费用治理卡与插件弹窗显示本轮费用未知且不阻塞执行', {skip:!browser,timeout:60000},async t=>{
  for(const theme of ['light','dark'])for(const health of ['missing_service','timeout'])
    await runBoard(t,costBridgeFixture,costBridgeInteractions,null,health,theme,['cost-modern','cost-classic','cost-title','cost-tree-body','cost-tree-title','cost-tree-button','cleanup-select','cleanup-confirm','cleanup-return'])
})

async function runBoard(t, preload, actions, rpc, preloadArg, visual, scenes) {
  const assets = new Map()
  const index=await readFile(new URL('index.html',import.meta.url),'utf8')
  assets.set('/index.html',index)
  for (const [,name] of index.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)) assets.set('/'+name,await readFile(new URL(name,import.meta.url),'utf8'))
  if (rpc) assets.set('/index.html',index.replace("script-src 'self'", "script-src 'self'; connect-src 'self'"))
  for (const asset of ['views/workbench-view.js','views/task-detail-drawer.js'])
    assets.set('/'+asset,await readFile(new URL(asset,import.meta.url),'utf8'))
  if (visual) {
    for (const [,asset] of assets.get('/app.css').matchAll(/url\("(.*?)"\)/g))
      assets.set('/'+asset,await readFile(new URL(asset,import.meta.url),'utf8'))
    for (const asset of ['m11-workspace.js','status-map.js','views/quota-view.js'])
      assets.set('/'+asset,await readFile(new URL(asset,import.meta.url),'utf8'))
  }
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
  if (visual) return runViewport(t,profile,'http://127.0.0.1:'+server.address().port+'/index.html',visual,scenes)
  const sandboxArgs = process.env.AO_TEST_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []
  const proc = spawn(browser,[...sandboxArgs,'--headless','--disable-gpu','--disable-extensions','--disable-background-networking','--disable-popup-blocking',
    '--run-all-compositor-stages-before-draw',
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
    if (method === 'task.review') window.reviewWitness = {id:params.id,revision:result.revision,
      expectedRunId:result.runId,expectedRevision:result.taskRevision,
      ...(Object.hasOwn(result,'approval') ? {approval:result.approval} : {})}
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
  const ready = doc => wait(() => doc.querySelector('dialog[open] #fields pre'),'未打开验收候选')
  try {
    const card = await wait(() => document.querySelector('.card'),'未读取工单')
    card.click()
    await click(document,'查看差异并验收')
    await ready(document)

    const peer = window.open('/index.html?peer','_blank')
    const peerCard = await wait(() => peer.document.querySelector('.card'),'第二窗口未读取工单')
    peerCard.click()
    await click(peer.document,'恢复所选执行')
    await click(peer.document,'确认恢复')
    await wait(() => !peer.document.querySelector('dialog[open]'),'恢复未完成')
    await click(peer.document,'查看差异并验收')
    await ready(peer.document)

    // The frozen service cannot promise a record-only action or enforce a manual hold.
    // Check the real UI denial separately from the real service's stale-target contract.
    for (const w of [window,peer]) {
      const buttons=[...w.document.querySelectorAll('dialog[open] button')]
      for (const label of ['仅登记复核通过','验收并合入本地目标'])
        if (!buttons.some(b=>b.textContent===label && b.disabled)) throw Error('旧服务仍允许 '+label)
      if (!w.document.querySelector('#fields').textContent.includes('仅展示候选')) throw Error('缺少旧服务说明')
    }
    const {approval:oldApproval,...oldTarget} = window.reviewWitness
    for (const method of ['task.verify','task.accept']) {
      const result=await window.board.call(method,{...oldTarget,summary:'已检查同树交付',
        ...(method==='task.verify'?{passed:true}:{approval:oldApproval})})
      if (!dialog.open || result?.stale!==true) throw Error('旧窗口冻结目标未被拒绝：'+method)
    }

    const beforePolicy = peer.reviewWitness
    let driftError
    try {
      await peer.board.call('task.accept',{...beforePolicy,summary:'已检查同树交付'})
    } catch (error) {
      driftError = error.message
    }
    if (!driftError?.includes('手工验收版本、目标或合入限制已变化'))
      throw Error('策略变化后的旧见证未被明确拒绝：'+(driftError ?? '无拒绝'))

    await peer.board.call('task.review',{id:beforePolicy.id,expectedRunId:beforePolicy.expectedRunId,
      expectedRevision:beforePolicy.expectedRevision})
    const {approval,...target} = peer.reviewWitness
    if (!approval || approval === beforePolicy.approval)
      throw Error('重新复核未拿到当前策略见证')
    for (const method of ['task.verify','task.accept']) await peer.board.call(method,{
      ...target,summary:'已检查同树交付',...(method==='task.verify'?{passed:true}:{approval})})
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
  await core.request('policy.save',{autoMerge:true,manualAcceptance:true})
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
  let priorPolicyReview, currentPolicyReview
  let rejectedPriorPolicyWitness = false
  await runBoard(t,corePreload,reviewInteractions,async (method,params) => {
    const input = checkedCommand(method,params)
    if (method === 'task.review' && r2) await waitForReview()
    const before = core.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get().seq
    if (method === 'task.accept' && r2 && input.expectedRunId === r2.id) {
      if (!rejectedPriorPolicyWitness) {
        assert.ok(priorPolicyReview?.approval)
        assert.equal(input.approval,priorPolicyReview.approval)
        assert.equal(input.expectedRevision,priorPolicyReview.taskRevision)
        assert.equal(input.revision,priorPolicyReview.revision)
        let rejection
        await assert.rejects(core.request(method,input),error => {
          rejection = error
          assert.match(error.message,/手工验收版本、目标或合入限制已变化/)
          assert.equal(git(root,['rev-parse','HEAD']),head)
          assert.equal(core.store.task(task.id).status,'review')
          assert.equal(core.store.run(r2.id).commitHash,null)
          assert.equal(core.store.events(0,task.id).filter(event => event.type === 'task.accepted').length,0)
          rejectedPriorPolicyWitness = true
          return true
        })
        throw rejection
      }
      assert.ok(currentPolicyReview?.approval)
      assert.equal(input.approval,currentPolicyReview.approval)
    }
    const result = viewCommand(method,await core.request(method,input))
    if (method === 'task.review') {
      if (!firstReview) {
        firstReview = result
        assert.equal(result.runId,r1.id)
      } else {
        assert.equal(result.runId,r2.id)
        assert.equal(result.revision,firstReview.revision)
        if (!rejectedPriorPolicyWitness) priorPolicyReview = result
        else {
          assert.equal(result.taskRevision,priorPolicyReview.taskRevision)
          assert.notEqual(result.approval,priorPolicyReview.approval)
          currentPolicyReview = result
        }
      }
      assert.equal(result.taskRevision,core.store.task(task.id).revision)
      assert.equal(result.targetBranch,'main')
      assert.equal(result.targetHead,head)
      assert.match(result.approval,/^[a-f0-9]{64}$/)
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
  assert.equal(rejectedPriorPolicyWitness,true)
  assert.ok(currentPolicyReview?.approval)
  assert.equal(core.store.task(task.id).status,'done')
  const writes = core.store.events(0,task.id).filter(event => ['review.recorded','task.accepted'].includes(event.type))
  assert.deepEqual(writes.map(event => [event.type,event.runId]),[['review.recorded',r2.id],['task.accepted',r2.id]])
  assert.equal(await readFile(join(root,'delivery.txt'),'utf8'),'同一份交付\n')
  assert.equal((await core.request('task.accept',{id:task.id,summary:'旧调用',revision:firstReview.revision,
    expectedRunId:r1.id})).stale,true)
})


async function runViewport(t, profile, url, theme, scenes) {
  const proc=spawn(browser,['--headless','--disable-gpu','--disable-extensions','--disable-background-networking',
    '--no-first-run','--disable-sync','--remote-debugging-port=0','--window-size=1024,640',
    '--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','pipe'],windowsHide:true})
  const closed=once(proc,'close')
  let ws, diagnostics=''
  proc.stderr.setEncoding('utf8').on('data',x=>{diagnostics=(diagnostics+x).slice(-1000)})
  try {
    const until=async (get, label) => {
      for(let i=0;i<120;i++) {
        if(proc.exitCode!=null)throw Error('Chromium exited '+proc.exitCode+' '+diagnostics)
        const value=await get()
        if(value) return value
        await delay(100)
      }
      throw Error('Timed out: '+label+' '+diagnostics)
    }
    const port=await until(async()=>{
      try {return Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0])}
      catch(error){if(error.code!=='ENOENT')throw error}
    },'isolated CDP')
    const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()
    ws=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl)
    await new Promise((resolve,reject)=>{
      ws.addEventListener('open',resolve,{once:true})
      ws.addEventListener('error',reject,{once:true})
    })
    let nextId=0
    const pending=new Map()
    ws.onmessage=event=>{
      const msg=JSON.parse(event.data), wait=pending.get(msg.id)
      if(!wait)return
      pending.delete(msg.id)
      msg.error?wait.reject(Error(msg.error.message)):wait.resolve(msg.result)
    }
    const cdp=(method,params={})=>new Promise((resolve,reject)=>{
      const id=++nextId
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timed out: '+method))},6000)
      pending.set(id,{resolve:r=>{clearTimeout(timer);resolve(r)},reject:e=>{clearTimeout(timer);reject(e)}})
      ws.send(JSON.stringify({id,method,params}))
    })
    const evaluate=async expression=>{
      const {result,exceptionDetails}=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
      if(exceptionDetails)throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    }
    await cdp('Emulation.setDeviceMetricsOverride',{width:1024,height:640,deviceScaleFactor:1,mobile:false})
    await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme},
      {name:'prefers-reduced-motion',value:'reduce'}]})
    await cdp('Page.navigate',{url})
    const key=async (name,virtual,modifiers=0,code=name) => {
      const input={key:name,code,windowsVirtualKeyCode:virtual,modifiers}
      await cdp('Input.dispatchKeyEvent',{type:'keyDown',...input,...(name==='Enter'?{text:'\r'}:name===' '?{text:' '}:{})})
      await cdp('Input.dispatchKeyEvent',{type:'keyUp',...input})
    }
    const snapshots=scenes ?? ['onboarding','initializing','workbench','timeline','timeline-anchor','timeline-updated','assurance','assurance-receipt']
    for(const scene of snapshots) {
      await until(async()=>{
        const step=await evaluate('window.b85Visual ?? null')
        if(step?.error)throw Error(step.error)
        return step?.scene===scene
      },scene)
      assert.deepEqual(await evaluate('[innerWidth,innerHeight,devicePixelRatio,document.documentElement.dataset.theme]'),[1024,640,1,theme])
      if(scene.startsWith('cost-'))t.diagnostic(theme+' '+scene+' contrast '+await evaluate('window.b85Visual.proof.contrast')+':1')
      if(scene.startsWith('task-gate-')) {
        t.diagnostic(theme+' '+scene+' contrast '+JSON.stringify(await evaluate('window.b85Visual.proof')))
        if(scene==='task-gate-select') {
          await key('Tab',9,8)
          await key('Tab',9)
          assert.equal(await evaluate('document.activeElement.tagName==="SELECT" && document.activeElement.matches(":focus-visible")'),true)
          await key('ArrowDown',40)
          if(theme==='dark') await key('ArrowDown',40)
        }
      }
      if(scene==='timeline-updated') {
        const proof=await evaluate('window.b85Visual.proof')
        t.diagnostic(theme+' anchor: '+JSON.stringify(proof))
      }
      if (scene.startsWith('assurance')) {
        const proof=await evaluate('window.b85Visual.proof')
        assert.ok(proof.dialogWidth<=1024 && proof.dialogHeight<=640 && !proof.overflows && proof.logsFolded,JSON.stringify(proof))
        t.diagnostic(theme+' '+scene+': '+JSON.stringify(proof))
        await key('Tab',9,8)
        await key('Tab',9)
        assert.equal(await evaluate('!!document.activeElement.closest("dialog[open]") && document.activeElement.matches(":focus-visible")'),true)
      }
      if(scene==='onboarding'||scene==='timeline') {
        const focus=scene==='onboarding'?'#init-empty-dir-btn':'.ao-timeline-group summary'
        await key('Tab',9,8)
        await key('Tab',9)
        assert.equal(await evaluate('document.activeElement===document.querySelector('+JSON.stringify(focus)+') && document.activeElement.matches(":focus-visible")'),true,scene+' keyboard focus')
      }
      const png=Buffer.from((await cdp('Page.captureScreenshot',{format:'png'})).data,'base64')
      assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[1024,640])
      if(scene.startsWith('assurance') && process.env.AO_TEST_ASSURANCE_EVIDENCE)
        await writeFile(join(process.env.AO_TEST_ASSURANCE_EVIDENCE,theme+'-'+scene+'.png'),png)
      if(!scene.startsWith('assurance') && process.env.AO_TEST_B85_EVIDENCE)
        await writeFile(join(process.env.AO_TEST_B85_EVIDENCE,theme+'-'+scene+'.png'),png)
      if(scene==='onboarding'||scene==='timeline'||scene==='cleanup-confirm'||scene==='cleanup-return') await key('Enter',13)
      if(scene==='cleanup-select') await key(' ',32,0,'Space')
      if(scene==='initializing') await key('o',79,2,'KeyO')
      await evaluate('window.b85Visual.next(); true')
    }
    await until(async()=>{
      const step=await evaluate('window.b85Visual ?? null')
      if(step?.error)throw Error(step.error)
      return step?.done
    },'renderer scenarios')
    if(snapshots.includes('cleanup-return'))t.diagnostic(theme+' cleanup keyboard: Space retains selected row; Enter focuses Back; Enter returns without cleanup')
  } finally {
    ws?.close()
    if (proc.exitCode==null && proc.signalCode==null) proc.kill()
    await closed.catch(()=>{})
    await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:100})
  }
}

async function createRestrictedTaskInteractions() {
  const wait = async (read,label) => {
    for (let i=0;i<200;i++) {
      const value=read()
      if(value) return value
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    throw Error('等待 '+label+' 超时')
  }
  const checkContrast = node => {
    const paint=document.createElement('canvas').getContext('2d',{willReadFrequently:true})
    const layer=color=>{paint.fillStyle=color;paint.fillRect(0,0,1,1)}
    layer('white')
    const ancestors=[]
    for(let el=node;el;el=el.parentElement) ancestors.push(el)
    for(const el of ancestors.reverse()) layer(getComputedStyle(el).backgroundColor)
    const luminance=()=>Array.from(paint.getImageData(0,0,1,1).data).slice(0,3)
      .map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
      .reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0)
    const background=luminance()
    layer(getComputedStyle(node).color)
    const foreground=luminance()
    const contrast=(Math.max(foreground,background)+0.05)/(Math.min(foreground,background)+0.05)
    if(contrast<4.5) throw Error(node.tagName+' 合入限制正文对比度 '+contrast.toFixed(3)+':1')
    return contrast.toFixed(3)
  }
  const step = (scene,proof) => new Promise(resolve=>{window.b85Visual={scene,proof,next:resolve}})
  try {
    const byId=id=>document.getElementById(id)
    await wait(()=>/核心已连接|连接已恢复/.test(byId('connection').textContent),'核心连接')
    byId('create').click()
    const dialog=byId('dialog')
    const control=text=>[...dialog.querySelectorAll('label.field')].find(node=>node.firstChild.textContent===text)?.lastChild
    const merge=control('单工单合入限制')
    const reason=[...dialog.querySelectorAll('label')].find(node=>node.firstChild.textContent==='暂缓合入原因（可选）').lastChild
    const held=document.documentElement.dataset.theme==='dark'
    if(merge.value!=='project' || !reason.disabled || reason.checkVisibility()) throw Error('默认不加限制且原因不应可见')
    control('任务标题').value='真实桌面建单限制'
    control('任务说明').value='创建隔离交付文本'
    control('验收条件').value='内容一致且不合入'
    merge.focus()
    await step('task-gate-select',{select:checkContrast(merge),label:checkContrast(merge.parentElement.firstChild)})
    if(merge.value!==(held?'hold':'manual')) throw Error('未能用键盘选择指定限制')
    if(held) {
      if(reason.disabled || !reason.checkVisibility()) throw Error('选择暂缓后应显示可选原因')
      reason.value='待需求方复核'
      await step('task-gate-reason',{input:checkContrast(reason),label:checkContrast(reason.parentElement.firstChild)})
    } else if(!reason.disabled || reason.checkVisibility()) throw Error('人工验收不应显示暂缓原因')
    dialog.querySelector('button[type="submit"]').click()
    await wait(()=>!dialog.open && byId('notice').textContent.includes(held?'已确认暂不自动合入':'已确认需人工验收后再合入'),'Core 合入限制回读')
    window.b85Visual={done:true}
  } catch(error) { window.b85Visual={error:error.message} }
}

for (const theme of ['light','dark']) test('Chromium '+theme+' 桌面建单限制持久化，自动质量通过后不合入', {skip:!browser,timeout:120000},async t=>{
  const root = await mkdtemp(join(tmpdir(),'ao-board-gate-'))
  let core
  t.after(async()=>{
    try {
      if (core?.store.db.isOpen) {
        let idle=false
        core.onIdleClose=()=>{idle=true}
        await core.request('shutdown',{mode:'stop'})
        const deadline=Date.now()+15000
        while ((!idle || core.live.size) && Date.now()<deadline) await delay(25)
        assert.equal(idle && core.live.size===0,true,'Core stopped before fixture is removed')
        core.store.db.close()
      }
    } finally {await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100})}
  })
  await initializePublication(root,{allowExistingEmptyDir:true})
  git(root,['config','user.name','AO Task Gate Fixture'])
  git(root,['config','user.email','fixture@localhost'])
  git(root,['config','core.autocrlf','false'])
  const head=git(root,['commit-tree',git(root,['mktree']),'-m','Fixture baseline'])
  git(root,['update-ref','refs/heads/main',head])
  const registry=new Registry(), roleCalls=[]
  registry.modules.set('dsh',{id:'dsh',title:'Fixture DSH',probe:async()=>({available:true,capabilities:[]}),
    run:async ctx=>{
      const role=ctx.profile.role?.id ?? 'worker'
      roleCalls.push(role)
      if(role==='worker') {
        await writeFile(join(ctx.cwd,'delivery.txt'),'隔离交付\n')
        return {text:'已交付',sessionId:'fixture-gate-worker'}
      }
      assert.equal(role,'review','单工单限制不得授予 Git 角色')
      const prefix='AO_VERDICT '
      const raw=ctx.prompt.trimEnd().split(/\r?\n/).map(line=>line.trim()).findLast(line=>line.startsWith(prefix))
      assert.ok(raw,'质量角色应取得当前冻结版本')
      const {revision}=JSON.parse(raw.slice(prefix.length))
      return {text:'复核完成\n'+prefix+JSON.stringify({decision:'pass',revision,evidence:['核对交付文件']}),sessionId:'fixture-gate-review'}
    }})
  core=new Core(root,registry)
  await core.request('project.settings',{defaultProfileId:'dsh'})
  const policy=await core.request('policy.save',{autoMerge:true,manualAcceptance:false,autoDispatch:true,autoQualityReview:true})
  assert.equal(policy.autoMerge,true)
  assert.equal(policy.manualAcceptance,false)
  assert.equal(policy.autoDispatch,true)
  for (const id of ['review','git']) await core.request('module.save',{id,enabled:true,profileId:'dsh'})
  await core.request('module.save',{id:'docs',enabled:false})
  const held=theme==='dark'
  let id,readBack=0,writes=0
  await runBoard(t,corePreload,createRestrictedTaskInteractions,async(method,params)=>{
    const input=checkedCommand(method,params)
    const result=await core.request(method,input)
    if(method==='task.create') {
      writes++
      assert.deepEqual([input.manualAcceptance,input.mergeHold,input.reason],
        held ? [undefined,true,'待需求方复核'] : [true,undefined,undefined])
      id=result.id
    }
    if(method==='task.details') {
      assert.equal(input.id,id)
      assert.deepEqual([result.mergeGate.manualAcceptance,result.mergeGate.mergeHold,result.mergeGate.automatic],
        [!held,held,false])
      readBack++
    }
    return viewCommand(method,result)
  },undefined,theme,['task-gate-select',...(held?['task-gate-reason']:[])])
  assert.equal(writes,1)
  assert.equal(readBack,1)
  let quality
  const deadline=Date.now()+45000
  while(Date.now()<deadline) {
    quality=core.store.tasks().find(task=>task.parentId===id && task.kind==='review')
    if(quality?.status==='done' && (await core.request('ping')).active===0)break
    await delay(25)
  }
  assert.equal(quality?.status,'done','同版本质量角色实际完成')
  const state=await core.request('assurance.state',{id})
  assert.equal(state.latest.review.decision,'pass')
  assert.equal(state.plan.integrate,false)
  assert.deepEqual(roleCalls,['worker','review'])
  assert.equal(core.store.task(id).status,'review')
  assert.equal(git(root,['rev-parse','HEAD']),head)
  assert.equal(core.store.events(0,id).filter(e=>e.type==='task.accepted').length,0)
})

function statusTimelineFixture() {
  const choice={id:'scratch',name:'Fixture workspace',path:'Q:\\fixture\\scratch',validDir:true,hasAo:false}
  const task={id:'TASK-FIXTURE',title:'只读检查示例',status:'review',revision:1}
  const run={id:'RUN-FIXTURE',taskId:task.id,status:'running',startedAt:new Date(Date.now()-20000).toISOString(),
    profile:{id:'p',adapter:'codex',permissionMode:'read-only'}}

  const item=seq=>{
    const scope={seq,taskId:task.id,runId:run.id,at:new Date(1000*seq).toISOString()}
    if(seq===16 || seq===25) return {...scope,type:'quota',message:'Codex rate limit update',
      data:{usedPercent:seq===16?100:5,resetsAt:1000+seq,command:'opaque-invalid-fixture'}}
    if(seq===15 || seq===26) return {...scope,type:'usage',message:'Codex token usage'}
    if([17,18,19].includes(seq)) return {...scope,type:'activity',
      message:'Get-Content -LiteralPath Q:\\fixture\\private-marker -Token opaque-invalid-fixture',
      data:{itemType:'commandExecution',phase:seq%2?'item/started':'item/completed'}}
    return {...scope,type:'task.created',message:'事件 '+seq+' · '+('阅读锚点示例，保留可见行和已展开的命令活动。'.repeat(seq===20?10:3))}
  }
  let actual=null, high=24, epoch=1, summaryRead=0, diffReads=0
  const ready={...choice,isGit:true,status:'ready',repoState:'ready',capabilities:{canRead:true},
    governance:{mode:'standard',token:'fixture',baseline:'fixture',values:{review:true,watchdog:true,autoQualityReview:true}}}
  const expose=window.b85Fixture={publish(){high+=2;epoch++;run.sessionId='native-report-fixture';run.reportedModel='reported-model-fixture'},
    changeAssurance(){high++; task.title='已更新的候选'; task.revision++; task.status='done';this.extra=true},
    publishAssurance(){
      high++;task.revision++;task.updatedAt=run.updatedAt=new Date().toISOString()
      Object.assign(run,{status:'succeeded',target:'main',commitHash:'c'.repeat(40)})
      const target='d'.repeat(40)
      this.receipt={seq:high,type:'task.accepted',taskId:task.id,runId:run.id,at:task.updatedAt,message:'已写入本地目标',
        data:{reviewedRevision:'a'.repeat(40)+'/'+'b'.repeat(40),runId:run.id,taskRevision:task.revision-1,
          commit:run.commitHash,oldRef:'e'.repeat(40),newRef:target,projectCommit:target,merged:target,mergedTree:'f'.repeat(40),
          historicalOnly:false,changed:true,targetRef:'refs/heads/main',operationId:'fixture-operation',deliveryKey:'fixture-key'}}
    },
    olderReads:0,pickCalls:0,preflightCalls:0,initTargets:[]}
  const emptyFolder = id=>({...choice,id,path:id===choice.id?choice.path:'Q:\\fixture\\failed-init',
    isGit:false,status:'non-git',canInitEmpty:!expose.initTargets.includes(id)})
  const snapshot=()=>({version:1,epoch:'fixture-host',highWaterSeq:high,project:{...ready,supervisor:null,supervisorControlRevision:epoch},
    tasks:expose.extra ? [task,{id:'ADDED',title:'新增候选',status:'review',revision:1}] : [task],
    runs:[run],recentEvents:[],pendingRequests:[],profiles:[run.profile],modules:[]})
  window.board={async call(method,params){
    if (method==='snapshot.summary') {
      summaryRead++
      if (summaryRead<=3) return new Promise((resolve,reject)=>{
        expose.finishRead=()=>summaryRead===1 ? reject(Error('服务响应超时 Q:\\fixture\\private-marker'))
          : summaryRead===2 ? reject(Error('连接中断 Q:\\fixture\\private-marker')) : resolve(snapshot())
      })
      return snapshot()
    }
    if(method==='snapshot.delta')return params.cursor.seq===high
      ? {mode:'delta',epoch:'fixture-host',fromSeq:high,highWaterSeq:high,unchanged:true}
      : {mode:'full_rebuild',summary:snapshot()}
    if(method==='supervisor.state') return {controlRevision:epoch,bindingRevision:null,
      current:epoch===1?null:{managed:true,status:'running',sessionId:'managed-fixture'}}
    if(method==='watchdog.state')return {entries:[]}
    if(method==='assurance.state')return {roles:[{id:'review',enabled:true,profileId:'p'},{id:'git',enabled:false}],
      taskId:params.id,source:params.id ? {...task,runId:run.id} : null,history:[],latest:{},repairs:[],plan:null}
    if(method==='snapshot.taskDetail'){
      const older=Number.isSafeInteger(params.beforeSeq)
      if(older)expose.olderReads++
      const ids=older?[1,2,3]:Array.from({length:high-3},(_,i)=>i+4)
      return {task,runs:[run],acceptancePlan:null,events:{items:expose.receipt && !older
        ? [...ids.filter(seq=>seq!==expose.receipt.seq).map(item),expose.receipt] : ids.map(item),
        totalCount:high,visibleTotalCount:high-(high===24?2:4),hasMore:!older,
        nextBeforeSeq:ids[0]}}
    }
    if(method==='task.review'){
      diffReads++
      if(diffReads===1) return new Promise((resolve,reject)=>{expose.rejectDiff=()=>reject(Error('超时 Q:\\fixture\\private-marker'))})
      return {revision:'12345678',diff:'+fixture'}
    }
    throw Error('fixture did not expose '+method)
  },copyText:async value=>{expose.copied=value}}
  window.projects={
    list:async()=>({current:actual,projects:[],toolDir:'Q:\\fixture\\tool'}),
    probe:async()=>({plugins:[{id:'codex',available:true}],profiles:[run.profile]}),
    pickFolder:async()=>{
      expose.pickCalls++
      if (expose.deferPick) {
        expose.deferPick=false
        return new Promise(resolve=>{expose.cancelPick=()=>{expose.cancelPick=null;resolve(null)}})
      }
      return emptyFolder(expose.nextFolder ?? choice.id)
    },
    preflight:async id=>{
      expose.preflightCalls++
      return emptyFolder(id)
    },
    initEmpty:async id=>{
      expose.initTargets.push(id)
      return new Promise((resolve,reject)=>{
        expose.finishInit=()=>{expose.finishInit=null;resolve({...ready,id})}
        expose.rejectInit=()=>{expose.rejectInit=null;reject(Error('fixture init failed'))}
      })
    },
    switch:async()=>{actual=ready;return {}},
  }
}

async function statusTimelineInteractions() {
  const $=id=>document.getElementById(id), q=selector=>document.querySelector(selector)
  const check=(ok,label)=>{if(!ok)throw Error(label)}
  const wait=async (find,label)=>{
    for(let i=0;i<400;i++){
      const found=find()
      if(found)return found
      await new Promise(r=>setTimeout(r,20))
    }
    throw Error('等待 '+label+' 超时')
  }
  const checkpoint=(scene,proof)=>new Promise(resolve=>{window.b85Visual={scene,proof,next:resolve}})
  const fixture=window.b85Fixture
  const retry=()=>$('problem').querySelector('button').click()
  const connections=label=>wait(()=>$('connection').textContent===label,label)
  const forceClick=id=>$(id).dispatchEvent(new MouseEvent('click',{bubbles:true}))
  const ctrlBrowse=()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'o',ctrlKey:true,bubbles:true,cancelable:true}))
  const folderPath=()=>$('step3-picked-path').textContent
  const folderSnapshot=()=>[fixture.pickCalls,fixture.preflightCalls,fixture.initTargets.join(',')].join('|')
  const blocked=['ob-pick-project','step3-browse-btn','pick-valid-git-btn','recheck-folder-btn','init-empty-dir-btn','enter-workbench-btn']
  try {
    await wait(()=>!$('onboarding-window').hidden && $('probe-ready-count').textContent==='1','引导')
    $('ob-tab-3').click()
    $('step3-browse-btn').click()
    const init=await wait(()=>!$('init-empty-dir-btn').disabled&&!$('init-empty-dir-btn').hidden&&$('init-empty-dir-btn'),'初始化入口')
    const originalPath=folderPath()
    fixture.deferPick=true
    $('step3-browse-btn').click()
    await wait(()=>fixture.cancelPick,'第二次原生浏览在途')
    const selecting=folderSnapshot()
    check(blocked.every(id=>$(id).disabled),'浏览在途时没有锁住选择、重检和初始化')
    // The R1 failure let this recheck overtake the older native picker and
    // start init, then restored that picker's now-stale disabled attribute.
    forceClick('recheck-folder-btn');forceClick('init-empty-dir-btn')
    forceClick('pick-valid-git-btn');ctrlBrowse()
    await new Promise(requestAnimationFrame)
    check(folderSnapshot()===selecting && blocked.every(id=>$(id).disabled),'重检或键盘请求越过在途浏览')
    fixture.cancelPick()
    await wait(()=>!$('step3-browse-btn').disabled && !init.disabled,'取消原生浏览后解锁')
    check(folderPath()===originalPath && fixture.initTargets.length===0,'取消浏览覆盖已选目录或提交写入')
    $('recheck-folder-btn').click()
    await wait(()=>fixture.preflightCalls===1 && !init.disabled,'原生浏览结算后同目录重检')
    init.focus()
    const available=init.getBoundingClientRect()
    check(available.top>=0 && available.bottom<=innerHeight && available.right<=innerWidth,'初始化按钮超出首屏')
    check(document.activeElement===init,'初始化按钮没有获得焦点')
    await checkpoint('onboarding')
    await wait(()=>/正在初始化 Git/.test($('ob-init-status').textContent)&&fixture.finishInit,'键盘启动初始化')
    check(init.disabled && document.activeElement===$('ob-init-status'),'初始化等待时焦点没有留在进度')
    const writing=folderSnapshot()
    check(blocked.every(id=>$(id).disabled),'初始化在途时选择或进入仍可用')
    forceClick('step3-browse-btn');forceClick('recheck-folder-btn');forceClick('init-empty-dir-btn')
    await checkpoint('initializing')
    check(folderSnapshot()===writing && blocked.every(id=>$(id).disabled),'初始化在途时鼠标、快捷键或重复点击越过锁')
    fixture.finishInit()
    await wait(()=>/Git 初始化完成/.test($('ob-init-status').textContent),'初始化完成')
    check(fixture.initTargets.join(',')==='scratch' && folderPath()===originalPath && !$('step3-browse-btn').disabled,
      '成功回执没有恢复浏览或写入不止一次')
    fixture.deferPick=true
    ctrlBrowse()
    await wait(()=>fixture.cancelPick,'成功后快捷键重新打开浏览')
    fixture.cancelPick()
    await wait(()=>!$('enter-workbench-btn').disabled,'取消成功后的浏览保留可进入状态')
    check(folderPath()===originalPath && fixture.initTargets.join(',')==='scratch','晚到的取消改动成功项目')
    $('enter-workbench-btn').click()
    await connections('正在连接')
    await wait(()=>fixture.finishRead,'首次只读摘要')
    fixture.finishRead();fixture.finishRead=null
    await connections('连接超时')
    check(!$('problem').textContent.includes('private-marker'),'连接诊断泄露路径')
    retry()
    await connections('正在重连')
    await wait(()=>fixture.finishRead,'二次只读摘要')
    fixture.finishRead();fixture.finishRead=null
    await connections('连接中断')
    retry()
    await connections('正在重连')
    await wait(()=>fixture.finishRead,'三次只读摘要')
    fixture.finishRead();fixture.finishRead=null
    await connections('连接已恢复')
    const supervisor=$('topbar-supervisor')
    await wait(()=>supervisor.textContent.includes('未发现受管会话'),'主控状态')
    const columns=[...supervisor.querySelectorAll('.ao-supervisor-column')].map(n=>n.textContent)
    check(columns[0]==='外部原生主控未绑定 · 运行未知' && columns[1]==='受管主控会话未发现受管会话','将未绑定误认为停止')
    await wait(()=>q('.ao-insp-kv')?.textContent.includes('等待超时'),'会话 ID 等待提示')
    check(q('.ao-insp-kv').textContent.includes('实际报告的模型未知'),'未实报模型被猜测')
    check(q('.ao-insp-kv').parentElement.textContent.includes('只读审查可以运行检查命令'),'缺少只读说明')
    const bar=$('baton-project-topbar')
    for(const control of [...bar.querySelectorAll('button')].filter(x=>x.getClientRects().length)) {
      const rect=control.getBoundingClientRect()
      check(rect.width>0 && rect.left>=0 && rect.right<=innerWidth,'顶栏操作被裁切：'+control.id)
    }
    check(bar.scrollWidth<=bar.clientWidth,'工作台顶栏水平溢出')
    check(supervisor.hidden===true,'现代工作台应隐藏旧顶栏主控状态徽章')
    const openSupervisor=$('topbar-open-supervisor')
    const barRect=bar.getBoundingClientRect()
    const openSupRect=openSupervisor.getBoundingClientRect()
    check(!openSupervisor.hidden && openSupRect.width>0 && openSupRect.height>0 &&
      openSupRect.left>=barRect.left && openSupRect.right<=barRect.right &&
      openSupRect.top>=barRect.top && openSupRect.bottom<=barRect.bottom,
      '小屏主控入口按钮未可见或超出顶栏边界')
    const conn=$('connection').getBoundingClientRect()
    check(conn.width>0 && conn.left>0 && document.elementFromPoint(conn.left+conn.width/2,conn.top+conn.height/2)===$('connection'),
      '连接状态被顶栏其他控件遮挡')
    await checkpoint('workbench')
    const tab=title=>[...document.querySelectorAll('.ao-tab')].find(b=>b.textContent.startsWith(title))
    tab('时间线').click()
    const group=await wait(()=>q('.ao-timeline-group details'),'命令活动折叠组')
    const list=q('.ao-panel__body--timeline')
    check(q('.ao-event-pages').textContent==='已加载 21 / 可见总数 24' && tab('时间线').textContent==='时间线24',
      '顶部和页签须采用原始保留总数，不采用 wire 旧可见计数')
    check(q('.ao-timeline > li[data-seq="16"]')?.textContent.includes('已用 100%（已耗尽）'),
      '已保留的额度耗尽节点未单列')
    check(!q('.ao-timeline > li[data-seq="15"]') && q('.ao-tl-meter')?.textContent.includes('Codex 历史用量记录'),
      '默认视图应汇总普通历史用量，而非单列')
    check(!group.open && !list.textContent.includes('private-marker') && !list.textContent.includes('opaque-invalid-fixture'),
      '隐私字段出现在折叠 DOM')
    const fullMessage=q('[data-seq="20"] details')
    check(fullMessage && !fullMessage.open && fullMessage.firstChild.textContent==='查看完整事件说明','长事件无法展开')
    check(!q('.ao-event-pages button')&&list.firstElementChild.lastElementChild.querySelector('button')?.textContent==='加载更早事件',
      '翻页不在列表底部')
    group.firstElementChild.focus()
    check(document.activeElement===group.firstElementChild,'命令组未获焦点')
    await checkpoint('timeline')
    await wait(()=>group.open,'键盘展开命令组')

    const anchor=()=>q('.ao-timeline-group li[data-seq="19"]')
    const head=()=>q('.ao-timeline-group summary')
    const sticky=()=>q('.ao-timeline-sticky')
    const measure=()=>({rowTop:anchor().getBoundingClientRect().top,rowBottom:anchor().getBoundingClientRect().bottom,
      headerBottom:head().getBoundingClientRect().bottom,stickyBottom:sticky().getBoundingClientRect().bottom})
    list.scrollTop=0
    list.scrollTop=anchor().getBoundingClientRect().top-sticky().getBoundingClientRect().bottom+2
    await new Promise(requestAnimationFrame)
    list.scrollTop+=anchor().getBoundingClientRect().top-sticky().getBoundingClientRect().bottom+2
    await new Promise(requestAnimationFrame)
    const before=measure()
    check(before.headerBottom<=before.stickyBottom && before.rowBottom>before.stickyBottom,
      '用例需让组头完全离开视野，展开组首条事件刚好部分可见：'+JSON.stringify(before))
    await checkpoint('timeline-anchor')
    fixture.publish()
    $('m11-refresh').click()
    const badge=await wait(()=>q('[data-timeline-focus="new"]'),'新事件提示')
    check(badge.textContent==='↑ 2 条新事件' && q('.ao-timeline-group details').open,'未读计数或展开态错误')
    const after=measure()
    check(Math.abs(after.rowTop-before.rowTop)<=2,'展开组首条阅读锚点跳动：'+JSON.stringify({before,after}))
    check(!q('.ao-timeline > li[data-seq="25"]') && !q('.ao-timeline > li[data-seq="26"]') &&
      q('.ao-tl-meter')?.textContent.includes('已用 5%') &&
      q('.ao-tl-meter')?.textContent.includes('历史用量记录'),'默认视图应汇总两条新用量事件')
    await checkpoint('timeline-updated',{before,after})
    badge.click()
    await wait(()=>q('.ao-panel__body--timeline').scrollTop===0 && !q('[data-timeline-focus="new"]'),'手动回顶')
    check(fixture.olderReads===0,'不应自动加载底部')
    q('[data-timeline-focus="older"]').click()
    await wait(()=>fixture.olderReads===1 && !q('[data-timeline-focus="older"]'),'手动回翻')
    check(q('.ao-event-pages').textContent==='已加载 26 / 可见总数 26','加载后计数错误')
    ;[...document.querySelectorAll('.ao-tl-filter')].find(button=>button.textContent==='系统').click()
    check(q('.ao-timeline > li[data-seq="15"]')?.textContent.includes('历史用量记录') &&
      q('.ao-timeline > li[data-seq="16"]')?.textContent.includes('已用 100%（已耗尽）') &&
      q('.ao-timeline > li[data-seq="25"]')?.textContent.includes('已用 5%') &&
      q('.ao-timeline > li[data-seq="26"]')?.textContent.includes('历史用量记录'),'系统筛选应可逐条回查额度和用量')
    await wait(()=>supervisor.textContent.includes('受管主控会话运行中'),'已实报受管会话')
    tab('概览').click()
    await wait(()=>q('.ao-insp-kv')?.textContent.includes('实际报告的模型reported-model-fixture'),'实报模型')
    tab('差异').click()
    await wait(()=>q('.ao-insp-body')?.textContent.includes('正在读取隔离工作树差异')&&fixture.rejectDiff,'差异读取反馈')
    fixture.rejectDiff()
    await wait(()=>q('.ao-insp-body')?.textContent.includes('差异超时'),'差异超时反馈')
    check(!q('.ao-insp-body').textContent.includes('private-marker'),'差异诊断泄露路径')
    ;[...q('.ao-insp-body').querySelectorAll('button')].find(b=>b.textContent.includes('重新读取差异')).click()
    await wait(()=>q('.ao-insp-body')?.textContent.includes('差异已重新读取'),'差异恢复反馈')
    $('nav-assurance').click()
    const panel=await wait(()=>q('dialog[open] .assurance-panel'),'验收入口')
    const picker=panel.querySelector('select')
    picker.value='TASK-FIXTURE'
    picker.dispatchEvent(new Event('change',{bubbles:true}))
    await wait(()=>panel.textContent.includes('合入状态待核实') && panel.querySelector('details'),'候选与折叠证据')
    fixture.changeAssurance()
    $('m11-refresh').click()
    await wait(()=>Array.from(picker.options).some(o=>o.value==='ADDED') &&
      picker.selectedOptions[0]?.textContent.includes('已更新的候选'),'打开期间实时同步工单')
    check(picker.value==='TASK-FIXTURE','刷新丢失所选工单')
    await wait(()=>panel.textContent.includes('合入状态待核实'),'仅 done 仍须核实合入')
    const measurement=()=>{
      const bounds=$('dialog').getBoundingClientRect()
      return {dialogWidth:bounds.width,dialogHeight:bounds.height,overflows:panel.scrollWidth>panel.clientWidth+1,
        logsFolded:!panel.querySelector('details').open}
    }
    picker.focus()
    await checkpoint('assurance',measurement())
    fixture.publishAssurance()
    $('m11-refresh').click()
    await wait(()=>panel.textContent.includes('已合入本地 main'),'真实形态的先前修订号合入凭证')
    const copy=[...panel.querySelectorAll('button')].find(b=>b.textContent==='复制合入 SHA')
    check(!!copy,'合入凭证无复制入口')
    copy.click()
    await wait(()=>fixture.copied==='d'.repeat(40),'复制完整未截断凭证')
    picker.focus()
    await checkpoint('assurance-receipt',measurement())
    $('dialog').close()
    fixture.nextFolder='failure'
    ctrlBrowse()
    await wait(()=>!init.hidden && !init.disabled && folderPath().endsWith('failed-init'),'失败测试的独立选目录')
    init.click()
    await wait(()=>fixture.rejectInit && blocked.every(id=>$(id).disabled),'第二个独立目录初始化在途')
    fixture.rejectInit()
    await wait(()=>/未能确认初始化结果/.test($('ob-init-status').textContent) &&
      !$('step3-browse-btn').disabled && !$('recheck-folder-btn').disabled,'失败后浏览和重检恢复')
    forceClick('init-empty-dir-btn')
    $('recheck-folder-btn').click()
    await wait(()=>fixture.preflightCalls===2 && !$('step3-browse-btn').disabled,'失败后只读重检结束')
    check(init.hidden && $('enter-workbench-btn').disabled && fixture.initTargets.join(',')==='scratch,failure',
      '失败后强制点击或只读重检重复提交写入')
    window.b85Visual={done:true}
  } catch(error) {window.b85Visual={error:error.message}}
}

test('Chromium 真实 1024×640：引导、连接恢复、两类主控、时间线键盘与阅读锚点、验收候选实时刷新（双主题）',
  {skip:!browser,timeout:90000},async t=>{
    for (const theme of ['light','dark']) await runBoard(t,statusTimelineFixture,statusTimelineInteractions,null,null,theme)
  })
