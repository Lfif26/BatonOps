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

  function openWorktrees(ctx, inventory) {
    const settings = ctx && typeof ctx === 'object' ? ctx : {}
    const doc = settings.doc || (typeof document !== 'undefined' ? document : null)
    if (!doc) return null
    const container = renderInventory(doc, inventory || settings.inventory)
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
