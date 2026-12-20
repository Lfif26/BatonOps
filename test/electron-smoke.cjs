// Run with Electron as an application. Exercise the same preload, IPC and main process as a double click.
const {app} = require('electron')
const {mkdirSync,writeFileSync,mkdtempSync} = require('node:fs')
const {tmpdir} = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const output = process.env.AO_SMOKE_OUTPUT || mkdtempSync(path.join(tmpdir(),'ao-ui-proof-'))
mkdirSync(output,{recursive:true})
app.setPath('userData',mkdtempSync(path.join(tmpdir(),'ao-ui-profile-')))
const launchOriginal = process.env.AO_SMOKE_LAUNCH_NATIVE === '1'
const projectFlow=process.env.AO_SMOKE_PROJECT_FLOW==='1'
const assurance=process.env.AO_SMOKE_ASSURANCE==='1'
const governance=process.env.AO_SMOKE_GOVERNANCE==='1'
const timer=setTimeout(()=>{console.error('界面验证超时');app.exit(1)},launchOriginal || projectFlow || assurance || governance ? 110000 : 35000)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.once('browser-window-created',(_ev,win)=>{
  if(projectFlow||governance) win.webContents.on('console-message',(_event,...args)=>{
    const message=args.find(x=>typeof x==='string'&&x.includes('AO smoke'))
    if(message) console.log(message)
  })
  win.webContents.once('did-finish-load',async()=>{
    try {
      const wc=win.webContents
      let snapshot
      for(let i=0;i<80;i++){
        if(await wc.executeJavaScript("document.getElementById('project-name').textContent !== '连接项目中…'")){
          snapshot=await wc.executeJavaScript("window.board.call('snapshot',{})")
          if(snapshot?.project?.name)break
        }
        await new Promise(r=>setTimeout(r,150))
      }
      assert.ok(snapshot?.project.name)
      if(projectFlow) {
        assert.ok(snapshot.project.name.startsWith('ao-board-flow-') && path.dirname(snapshot.project.path).toLowerCase()===tmpdir().toLowerCase())
        const flow=require('./electron-project-flow.cjs')
        console.log(JSON.stringify(await wc.executeJavaScript('('+flow.toString()+')()')))
      }
      let assuranceProof
      if(assurance) {
        const flow=require('./electron-project-flow.cjs')
        assuranceProof=await wc.executeJavaScript('('+flow.assuranceFlow.toString()+')('+JSON.stringify(process.env.AO_SMOKE_ASSURANCE_TASK||'')+')')
        assert.equal(assuranceProof.readonly,true)
        assert.equal(assuranceProof.assurance.roles.length,2)
        writeFileSync(path.join(output,'assurance.json'),JSON.stringify(assuranceProof,null,2))
      }
      if (process.env.AO_SMOKE_PROFILE) {
        const expected = process.env.AO_SMOKE_PROFILE
        assert.equal(snapshot.project.defaultProfileId, expected)
        const run = snapshot.runs.find(r => r.profile?.id === expected && r.reportedModel && r.status === 'succeeded')
        assert.ok(run?.sessionId)
        const proof = await wc.executeJavaScript(`(() => {
          const byId = id => document.getElementById(id)
          byId('settings').click()
          const saved = byId('fields').querySelector('select').value
          byId('dialog').close()
          byId('create').click()
          const newTask = byId('fields').querySelector('select').value
          byId('dialog').close()
          byId('dependencies').click()
          const nodes = [...byId('dependency-graph').querySelectorAll('.dep-node')]
          const node = nodes.find(el => el.dataset.taskId === ${JSON.stringify(run.taskId)})
          node.click()
          const details = byId('detail').textContent
          const open = [...byId('detail').querySelectorAll('button')].find(b => b.textContent === '打开会话/记录')
          return {saved,newTask,nodes:nodes.length,model:details.includes(${JSON.stringify(run.reportedModel)}),
            session:details.includes(${JSON.stringify(run.sessionId)}),open:!!open && !open.disabled}
        })()`)
        assert.deepEqual(proof,{saved:expected,newTask:expected,nodes:snapshot.tasks.length,model:true,session:true,open:true})
      }
      if(process.env.AO_SMOKE_FILTER==='1'){
        const proof=await wc.executeJavaScript("(async()=>{const label=[...document.querySelectorAll('label,button,input')].find(e=>e.textContent.trim()==='只看待验收'||e.getAttribute('aria-label')==='只看待验收'); if(!label)throw Error('缺少筛选控件'); const toggle=label.control||label; toggle.click(); await new Promise(r=>setTimeout(r,200));const count=document.querySelectorAll('#task-list .card').length; toggle.click(); return {count,all:document.querySelectorAll('#task-list .card').length} })()")
        assert.equal(proof.count,snapshot.tasks.filter(t=>t.status==='review').length)
        assert.equal(proof.all,snapshot.tasks.length)
      }
      if (process.env.AO_SMOKE_HISTORY) {
        const target = snapshot.runs.find(r => r.id === process.env.AO_SMOKE_HISTORY)
        assert.ok(target?.sessionId)
        const title = snapshot.tasks.find(t => t.id === target.taskId).title
        const proof = await wc.executeJavaScript(`(async () => {
          const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text)
          const card = [...document.querySelectorAll('#task-list .card')].find(b => b.querySelector('.card-name').textContent === ${JSON.stringify(title)})
          card.click()
          const select = document.querySelector('.run-select')
          if (select) {select.value = ${JSON.stringify(target.id)};select.dispatchEvent(new Event('change'))}
          const expired = document.querySelector('#task-interventions')?.textContent.includes('已失效')
          button('打开会话/记录').click()
          for (let i=0; i<80 && !document.getElementById('dialog').open; i++) await new Promise(r=>setTimeout(r,75))
          const contents = document.getElementById('fields')
          const result = {expired, id:contents.querySelector('strong')?.textContent,
            transcript:!!contents.querySelector('pre')?.textContent, zip:contents.textContent.includes('桌面导入 ZIP')}
          if (${launchOriginal}) {
            const native = button('在 DSH 原生 Web 续聊')
            if (!native || native.disabled) throw Error('所选执行没有可用的 DSH 原生入口')
            native.click()
            for (let i=0; i<750 && native.disabled; i++) await new Promise(r=>setTimeout(r,100))
            if (native.disabled || !document.getElementById('form-error').hidden) throw Error('原生窗口启动失败')
          }
          document.getElementById('dialog').close()
          return result
        })()`)
        assert.deepEqual(proof,{expired:true,id:target.sessionId,transcript:true,zip:true})
      }
      let governanceProof
      if(governance) {
        const flow=require('./electron-project-flow.cjs')
        governanceProof=await wc.executeJavaScript('('+flow.governanceFlow.toString()+')()')
        assert.equal(governanceProof.readonly,true)
        writeFileSync(path.join(output,'governance.json'),JSON.stringify(governanceProof,null,2))
      }
      await new Promise(r=>setTimeout(r,500))
      if(assurance)await wc.executeJavaScript('window.scrollTo(0,0); new Promise(resolve=>requestAnimationFrame(resolve))')
      const img=await wc.capturePage()
      writeFileSync(path.join(output,'board.png'),img.toPNG())
      await wc.executeJavaScript("document.getElementById('plugins').click()")
      assert.equal(await wc.executeJavaScript("document.getElementById('dialog').open"),true)
      console.log(JSON.stringify({project:snapshot.project.name,tasks:snapshot.tasks.length,plugins:snapshot.plugins.map(p=>p.id),image:path.join(output,'board.png'),
        ...(assuranceProof?{assurance:assuranceProof}:{}),...(governanceProof?{governance:governanceProof}:{})}))
      clearTimeout(timer);app.exit(0)
    } catch(err){console.error(err.message);clearTimeout(timer);app.exit(1)}
  })
})
require('../desktop/main.cjs')
