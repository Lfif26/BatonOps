'use strict'

;(function (root) {
  const KIND_LABELS = Object.freeze({main: '主仓', own: '工单工作树', external: '外部/未归类'})
  const DIRTY_LABELS = Object.freeze({clean: '干净', dirty: '有未提交改动', unknown: '未扫描'})
  const RUN_LABELS = Object.freeze({
    starting: '启动中', running: '运行中', waiting_user: '等待用户', waiting_input: '等待输入',
    stopping: '停止中', succeeded: '已成功', failed: '失败', cancelled: '已取消',
    quota_blocked: '额度阻塞', lost: '失联', queued: '待派单', review: '待验收',
    blocked: '受阻', done: '已完成', paused: '已暂停'
  })
  const EMPTY_TEXT = '没有登记的工作树。'

  function text(value) {
    return typeof value === 'string' ? value : value == null ? '' : String(value)
  }

  function clip(value, max = 300) {
    const valueText = text(value)
    return valueText.length <= max ? valueText : valueText.slice(0, max) + '…'
  }

  function statusLabel(value) {
    return RUN_LABELS[text(value)] || text(value) || '未知'
  }

  function formatHead(value) {
    const head = text(value).trim()
    return head ? head.slice(0, 12) : '未记录'
  }

  function baseName(value) {
    const parts = text(value).split(/[\\/]/).filter(Boolean)
    return parts[parts.length - 1] || text(value) || '未命名工作树'
  }

  function entryTitle(entry) {
    if (!entry) return '未命名工作树'
    if (entry.kind === 'main') return '主仓'
    if (entry.task && entry.task.title) return clip(entry.task.title, 120)
    return baseName(entry.displayPath || entry.path)
  }

  function entryBadges(entry) {
    if (!entry) return []
    const badges = [{label: KIND_LABELS[entry.kind] || entry.kind || '未知', tone: 'kind ' + text(entry.kind)}]
    if (entry.locked) badges.push({label: 'Git 锁定', tone: 'locked'})
    if (entry.missing) badges.push({label: '目录缺失', tone: 'missing'})
    if (entry.prunable) badges.push({label: '可清理（未执行）', tone: 'prunable'})
    if (entry.dirty === 'dirty') badges.push({label: '有未提交改动', tone: 'dirty'})
    if (entry.active) badges.push({label: '运行中', tone: 'running'})
    if (entry.historical) badges.push({label: '历史项', tone: 'historical'})
    if (entry.reviewRequired) badges.push({label: '需人工复核', tone: 'review'})
    return badges
  }

  function entryFacts(entry) {
    if (!entry) return []
    const facts = [
      ['路径', text(entry.displayPath || entry.path)],
      ['分类', (KIND_LABELS[entry.kind] || entry.kind || '未知') + (entry.insideProject ? ' · 项目内' : ' · 项目外')],
      ['HEAD', formatHead(entry.head)],
      ['分支', entry.branchName || (entry.detached ? '分离 HEAD' : '未记录')],
      ['关联工单', entry.task ? entry.task.title + ' · ' + statusLabel(entry.task.status) : '未关联'],
      ['关联 Run', entry.run ? entry.run.id + ' · ' + statusLabel(entry.run.status) : '未关联'],
      ['未提交', DIRTY_LABELS[entry.dirty] || '未知'],
      ['Git 标记', [entry.locked && '已锁定', entry.missing && '目录缺失', entry.prunable && '可清理', entry.bare && '裸仓库'].filter(Boolean).join(' · ') || '正常']
    ]
    if (entry.changedFiles != null) facts.push(['改动条目', String(entry.changedFiles)])
    facts.push(['复核原因', (entry.reviewReasons || []).join('；') || '无需人工复核'])
    if (entry.note) facts.push(['说明', entry.note])
    if (entry.error) facts.push(['读取错误', entry.error])
    return facts
  }

  function groupEntries(entries) {
    const groups = [
      {id: 'main', title: '主仓', items: []},
      {id: 'own', title: '工单工作树', items: []},
      {id: 'external', title: '外部/未归类', items: []}
    ]
    for (const entry of Array.isArray(entries) ? entries : []) {
      const group = groups.find(item => item.id === entry.kind) || groups[2]
      group.items.push(entry)
    }
    for (const group of groups) group.items.sort((left, right) => text(left.displayPath || left.path).localeCompare(text(right.displayPath || right.path)))
    return groups
  }

  function summaryText(inventory) {
    if (!inventory) return '尚未读取工作树清单。'
    if (inventory.ok === false) return '读取失败：' + (inventory.error || '未知错误')
    const summary = inventory.summary || {}
    return [
      '共 ' + (summary.total || 0) + ' 个',
      '主仓 ' + (summary.main || 0),
      '工单 ' + (summary.own || 0),
      '外部 ' + (summary.external || 0),
      '锁定 ' + (summary.locked || 0),
      '缺失 ' + (summary.missing || 0),
      '有未提交 ' + (summary.dirty || 0),
      '需复核 ' + (summary.reviewRequired || 0)
    ].join(' · ')
  }

  function element(doc, tag, value, className) {
    const node = doc.createElement(tag)
    if (value != null) node.textContent = String(value)
    if (className) node.className = className
    return node
  }

  function renderFacts(doc, facts) {
    const list = element(doc, 'dl', null, 'fields-grid')
    for (const [name, value] of facts) {
      list.append(element(doc, 'dt', name), element(doc, 'dd', value))
    }
    return list
  }

  function renderEntry(doc, entry) {
    const row = element(doc, 'article', null, 'plugin worktree-row')
    if (row.dataset) {
      row.dataset.kind = entry.kind || 'unknown'
      row.dataset.review = entry.reviewRequired ? 'required' : 'none'
    }
    const head = element(doc, 'div', null, 'rowline')
    head.append(element(doc, 'strong', entryTitle(entry)))
    const badges = element(doc, 'span', null, 'actions')
    for (const badge of entryBadges(entry)) badges.append(element(doc, 'span', badge.label, 'badge ' + badge.tone))
    head.append(badges)
    row.append(head, renderFacts(doc, entryFacts(entry)))
    return row
  }

  function renderInventory(doc, inventory) {
    const container = element(doc, 'div', null, 'worktree-inventory')
    const head = element(doc, 'div', null, 'rowline')
    head.append(element(doc, 'h3', '只读工作树清单'), element(doc, 'span', 'git worktree list --porcelain -z', 'subtle mono'))
    container.append(head, element(doc, 'p', summaryText(inventory), inventory && inventory.ok === false ? 'problem' : 'subtle'))
    if (!inventory || inventory.ok === false) {
      container.append(element(doc, 'p', '没有读取到可核对的工作树。', 'empty-inline'))
    } else {
      for (const group of groupEntries(inventory.entries)) {
        const section = element(doc, 'section', null, 'section worktree-group')
        if (section.dataset) section.dataset.group = group.id
        const heading = element(doc, 'div', null, 'rowline')
        heading.append(element(doc, 'h3', group.title), element(doc, 'span', String(group.items.length) + ' 个', 'subtle mono'))
        section.append(heading)
        if (!group.items.length) section.append(element(doc, 'p', EMPTY_TEXT, 'empty-inline'))
        for (const entry of group.items) section.append(renderEntry(doc, entry))
        container.append(section)
      }
    }
    container.append(element(doc, 'p',
      '只读快照。主仓和 A-* 工单工作树只读取 Git 已登记状态；外部项不执行 status、不读取目录内容；不删除、不 prune。',
      'subtle'))
    return container
  }

  function pathKey(value) {
    if (typeof value !== 'string' || !value || /[\r\n\0]|\[已隐藏\]/.test(value)) return null
    // Git emits slash-separated paths, while Windows inventory uses native separators.
    // Do not fold case, resolve aliases, or match relative/basename-only paths.
    if (/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(value)) return value.replaceAll('\\','/')
    return value.startsWith('/') ? value : null
  }

  function protectedOwnerPath(row, projectRoot) {
    const path = pathKey(row.path)
    if (!path || !projectRoot || !path.startsWith(projectRoot.replace(/\/$/,'')+'/') || row.taskId ||
      row.reasons.some(reason => ['owner-unknown-or-ambiguous','owner-task-unknown-or-ambiguous'].includes(reason))) return null
    return path
  }

  function knownOwners(page, inventory) {
    const owners = new Map(), paths = new Set(), projectRoot = pathKey(page.root)
    if (!projectRoot || inventory?.ok !== true || pathKey(inventory.root) !== projectRoot ||
      !Array.isArray(inventory.entries)) return owners
    for (const entry of inventory.entries) {
      const path = pathKey(entry?.path)
      if (!path) continue
      if (paths.has(path)) { owners.delete(path); continue }
      paths.add(path)
      const task = entry.task
      if (entry.kind === 'own' && entry.insideProject === true &&
        typeof task?.id === 'string' && task.id.trim() && typeof task.title === 'string' && task.title.trim())
        owners.set(path, task)
    }
    return owners
  }

  function cleanupPanel(doc, settings, host, refreshInventory) {
    const root = element(doc,'section',null,'section worktree-cleanup')
    let page, offset=0, pending=false, confirming=false, notice='', results=[], renderId=0, resumeFocus
    let owners = new Map()
    const selected=new Set()
    const current=()=>settings.cleanupCurrent(host)
    const redraw=(preferredFocus)=>{
      const revision=++renderId
      const live=()=>current() && !pending && revision===renderId
      const active=doc.activeElement
      const activeKey=active && root.contains(active) ? active.dataset.cleanupFocus : undefined
      if(pending && activeKey && activeKey!=='progress')resumeFocus=activeKey
      const focusKey=preferredFocus || (activeKey==='progress' && !pending ? resumeFocus : activeKey)
      if(!pending)resumeFocus=undefined
      const focusTargets=new Map()
      const trackFocus=(key,node)=>{
        node.dataset.cleanupFocus=key
        if(!node.disabled)focusTargets.set(key,node)
      }
      const restoreFocus=()=>{
        if(!focusKey || !current())return
        const target=focusTargets.get(focusKey) || focusTargets.get('progress') || focusTargets.get('check')
        target?.focus()
      }
      root.replaceChildren(element(doc,'h3','历史工作树清理复核'),
        element(doc,'p','仅清理经复核且执行点重验通过的历史工作树，受保护项绝不删除。'))
      const action=(key,name,fn,disabled=false)=>{
        const b=element(doc,'button',name)
        b.type='button'; b.disabled=pending || disabled
        trackFocus(key,b)
        b.onclick=()=>{if(live() && !b.disabled)return fn()}
        root.append(b)
      }
      action('check','检查可复核清理',()=>load(0))
      if(notice){
        const status=element(doc,'p',notice,'cleanup-notice')
        status.setAttribute('role','status')
        if(pending){status.tabIndex=-1;trackFocus('progress',status)}
        root.append(status)
      }
      for(const item of results)root.append(element(doc,'p',item))
      if(!page){restoreFocus();return}
      root.append(element(doc,'h4','可复核清理候选（已合入/已归档且干净）'))
      for(const row of page.candidates){
        const label=element(doc,'label'), box=element(doc,'input')
        box.type='checkbox'; box.checked=selected.has(row.id); box.disabled=pending || confirming
        trackFocus('candidate:'+row.id,box)
        box.onchange=()=>{if(!live() || confirming)return
          if(box.checked)selected.add(row.id);else selected.delete(row.id)
          redraw()
        }
        label.append(box,element(doc,'span',row.path+' · '+row.taskId+' · '+(row.delivery==='merged'?'已合入':'已归档')))
        root.append(label)
      }
      if(!page.candidates.length)root.append(element(doc,'p','本页没有候选。'))
      const chosen=page.candidates.filter(row=>selected.has(row.id))
      action('select','全选本页候选',()=>{page.candidates.forEach(r=>selected.add(r.id));redraw()},confirming || !page.candidates.length)
      action('clear','取消全选',()=>{selected.clear();redraw('select')},confirming || !chosen.length)
      root.append(element(doc,'p','已选 '+chosen.length+' 项'),...chosen.map(row=>element(doc,'p',row.path)))
      action('dry-run','试运行',()=>execute(true),confirming || !chosen.length)
      if(confirming){
        root.append(element(doc,'strong','请核对以上路径。确认后会实际移除通过重验的工作树。'))
        action('back','返回复核',()=>{confirming=false;redraw('begin')})
        action('execute','确认清理以上工作树',()=>execute(false))
      }else action('begin','清理选中工作树',()=>{confirming=true;redraw('back')},!chosen.length)
      root.append(element(doc,'h4','受保护/保留项（不可选）'))
      for(const row of page.protected){
        const owner=owners.get(protectedOwnerPath(row,pathKey(page.root)))
        const task=row.taskId || (owner ? '清单关联工单：'+owner.id+' · '+owner.title : '未提供工单')
        root.append(element(doc,'p',row.path+' · '+task+' · '+row.reasons.join('；')))
      }
      if(!page.protected.length)root.append(element(doc,'p','本页没有保留项。'))
      if(offset>0)action('previous','上一页',()=>load(Math.max(0,offset-25)))
      if(Number.isSafeInteger(page.page?.nextOffset) && page.page.nextOffset>offset)
        action('next','下一页',()=>load(page.page.nextOffset))
      restoreFocus()
    }
    async function load(start,keepResults=false){
      if(!current())return
      pending=true;confirming=false;selected.clear();page=null;owners.clear()
      if(!keepResults)results=[]
      notice='正在读取清理计划…';redraw()
      try{
        let fresh
        const readOwners=async()=>{
          try { fresh=await refreshInventory(keepResults) } catch {
            if(keepResults && current())results.push('只读清单未能刷新，请关闭后重新打开。')
          }
        }
        if(keepResults)await readOwners()
        if(!current())return
        const data=await settings.call('worktree.cleanup.plan',{offset:start,limit:25})
        if(!current())return
        if(!data?.ok || !Array.isArray(data.protected) || !Array.isArray(data.candidates))throw Error(data?.error || '无有效清理计划')
        const ids=new Set(data.protected.map(row=>row.id))
        for(const r of data.candidates){
          if(!r.path || !r.taskId || !['merged','archived'].includes(r.delivery) || !/^wt-[0-9a-f]{64}$/.test(r.id) || !/^[0-9a-f]{64}$/.test(r.fingerprint) || ids.has(r.id))throw Error('候选凭据不完整或重复')
          ids.add(r.id)
        }
        const projectRoot=pathKey(data.root)
        if(!keepResults && data.protected.some(row=>protectedOwnerPath(row,projectRoot)))await readOwners()
        if(!current())return
        owners=knownOwners(data,fresh)
        page=data;offset=start;notice='第 '+(Math.floor(start/25)+1)+' 页'
      }catch(e){if(current())notice='计划读取失败：'+e.message}
      finally{if(current()){pending=false;redraw()}}
    }
    async function execute(dryRun){
      if(!current() || pending || !selected.size || (!dryRun && !confirming))return
      const chosen=page.candidates.filter(r=>selected.has(r.id))
      const confirmations=chosen.map(({id,fingerprint})=>({id,fingerprint}))
      confirming=false;pending=true;results=[];notice='正在等待执行点重验…';redraw()
      try{
        const rows=await settings.call('worktree.cleanup.execute',{confirmations,dryRun})
        if(!current())return
        if(!Array.isArray(rows))throw Error('未收到逐项回执')
        results=chosen.map(r=>{
          const matches=rows.filter(item=>item?.id===r.id)
          const item=matches.length===1 && matches[0]
          const labels={would_remove:'试运行：可移除',removed:'已移除',skipped:'已跳过',error:'错误'}
          return r.path+' · '+(item && Object.hasOwn(labels,item.status)?labels[item.status]:'结果待核实')+' '+(item?.reasons||[]).join('；')
        })
        if(!dryRun){
          await load(0,true)
        }else notice='试运行完成，未删除。'
      }catch(e){if(current()){notice='未能完整核实结果，请重新检查：'+e.message;page=null;selected.clear()}}
      finally{if(current()){pending=false;redraw()}}
    }
    redraw()
    return root
  }

  function openWorktrees(ctx, inventory) {
    const settings = ctx && typeof ctx === 'object' ? ctx : {}
    const doc = settings.doc || (typeof document !== 'undefined' ? document : null)
    if (!doc) return null
    let list = renderInventory(doc, inventory || settings.inventory)
    const container = element(doc,'div')
    if(typeof settings.cleanupCurrent==='function' && typeof settings.call==='function') {
      container.append(cleanupPanel(doc,settings,container,async(updateList)=>{
        const fresh=await settings.call('worktree.inventory',{})
        if(!settings.cleanupCurrent(container))return
        if(updateList){
          const next=renderInventory(doc,fresh)
          list.replaceWith(next);list=next
        }
        return fresh
      }))
    }
    container.append(list)
    if (typeof settings.openDialog === 'function') settings.openDialog('工作树清单', [container])
    return container
  }

  root.boardWorktrees = {
    KIND_LABELS,
    DIRTY_LABELS,
    RUN_LABELS,
    EMPTY_TEXT,
    statusLabel,
    formatHead,
    entryTitle,
    entryBadges,
    entryFacts,
    groupEntries,
    summaryText,
    renderInventory,
    openWorktrees
  }
})(typeof window === 'undefined' ? globalThis : window)
