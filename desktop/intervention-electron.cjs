// Run with the installed Electron binary. The project, pipe and records are temporary.
const { app, clipboard, shell } = require('electron')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { createServer } = require('node:net')
const assert = require('node:assert/strict')

async function smoke() {
  const temp = fs.mkdtempSync(path.join(tmpdir(),'ao-interventions-'))
  const root = path.join(temp,'project')
  fs.mkdirSync(root)
  execFileSync('git',['init','-q',root],{windowsHide:true})
  fs.mkdirSync(path.join(root,'.ao'))
  fs.writeFileSync(path.join(root,'.ao','ipc-key'),'fixture')
  const file = path.join(temp,'record.md')
  fs.writeFileSync(file,'synthetic record')
  const { endpoint,projectRoot } = await import('../src/transport.mjs')
  const old = {id:'old',sessionId:'old-session',status:'waiting_user',live:true,startedAt:1,taskId:'t',profile:{adapter:'dsh'},
    pendingRequests:[{requestId:'question',question:'临时审批',options:['allowed-once','rejected','cancelled'],request:{command:'git status'}}]}
  const latest = {...old,id:'latest',sessionId:'cancelled-session',startedAt:2,status:'cancelled',live:false,pendingRequests:[]}
  const snap = {project:{name:'临时项目',path:root},tasks:[{id:'t',title:'临时工单',status:'cancelled'}],
    runs:[latest,old],profiles:[],events:[],plugins:[]}
  const answers = [], exports = [], copied = [], opened = []
  // Observe OS dispatch without changing the user's clipboard or opening another app.
  clipboard.writeText = text => copied.push(text)
  shell.openPath = async name => { opened.push(name); return '' }
  const rpc = (method,p) => {
    if (method === 'ping') return {version:1,root:projectRoot(root)}
    if (method === 'snapshot') return snap
    if (method === 'run.answer') { answers.push(p); old.pendingRequests = []; return true }
    assert.equal(p.id,'latest')
    if (method === 'run.history') return {sessionId:latest.sessionId,transcript:'临时会话内容',actions:[{id:'export',label:'导出会话记录'}]}
    if (method === 'run.historyAction') { exports.push(p); return {kind:'file',path:file} }
    throw Error('unexpected call')
  }
  const server = createServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8').on('data',part => {
      buffer += part
      if (!buffer.includes('\n')) return
      const {method,params} = JSON.parse(buffer.trim())
      try { socket.end(JSON.stringify({ok:true,value:rpc(method,params)})+'\n') }
      catch (e) { socket.end(JSON.stringify({ok:false,error:e.message})+'\n') }
    })
  })
  await new Promise((resolve,reject) => server.once('error',reject).listen(endpoint(projectRoot(root)),resolve))
  app.setPath('userData',path.join(temp,'profile'))
  app.disableHardwareAcceleration()
  process.argv.push('--project='+root)
  const timeout = setTimeout(() => { console.error('Electron 点击验证超时'); app.exit(1) },30000)
  app.once('browser-window-created',(_event,win) => {
    win.webContents.once('did-finish-load',async () => {
      try {
        const page = code => win.webContents.executeJavaScript(code)
        async function until(predicate) {
          for (let i = 0; i < 100; i++) {
            if (await predicate()) return
            await new Promise(r => setTimeout(r,40))
          }
          throw Error('界面没有到达预期状态')
        }
        const click = async name => {
          await until(() => page("!![...document.querySelectorAll('button')].find(b=>b.textContent==="+JSON.stringify(name)+"&&!b.disabled)"))
          await page("[...document.querySelectorAll('button')].find(b=>b.textContent==="+JSON.stringify(name)+"&&!b.disabled).click()")
        }
        await click('待你审批 · 1')
        await page("document.querySelector('.inbox-entry').click()")
        assert.equal(await page("document.querySelector('.run-select').value"),'old')
        await page("const s=document.querySelector('.run-select'); s.value='latest'; s.dispatchEvent(new Event('change'))")
        await click('允许一次')
        await until(() => answers.length)
        assert.deepEqual(answers,[{id:'old',requestId:'question',value:'allowed-once'}])
        await click('复制会话 ID')
        await until(() => copied.length)
        assert.deepEqual(copied,['cancelled-session'])
        await click('打开会话/记录')
        await click('导出会话记录')
        await until(() => opened.length)
        assert.deepEqual(exports,[{id:'latest',action:'export'}])
        assert.deepEqual(opened,[fs.realpathSync(file)])
        await assert.rejects(page("window.board.call('run.historyAction',{id:'latest',action:'file:///arbitrary'})"))
        assert.equal(exports.length,1)
        console.log('Electron 验证通过：审批定位、允许一次、复制会话 ID、会话导出、非法操作拦截')
        clearTimeout(timeout)
        app.exit(0)
      } catch (e) { console.error(e.message); app.exit(1) }
    })
  })
  require('./main.cjs')
}
smoke().catch(e => { console.error(e.message); app.exit(1) })
