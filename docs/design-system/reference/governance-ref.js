/* BatonOps · 调度 — 治理与监控核心视图视觉参考交互脚本
   严格约束：
   - 经典 defer 脚本，零外部依赖
   - Electron CSP 零违规：零内联样式、零 innerHTML/outerHTML/insertAdjacentHTML、零 JS .style.* 写入
   - 全部状态与进度采用原生属性（<progress> value/max、disabled、hidden）、ARIA 与 data-* 驱动 */
(() => {
  'use strict'

  const $ = (sel, root = document) => root.querySelector(sel)
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
  const SVG_NS = 'http://www.w3.org/2000/svg'

  const el = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = String(text)
    return node
  }

  const svgEl = (tag, attrs = {}, parent) => {
    const node = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    if (parent) parent.append(node)
    return node
  }

  /* ---------------- 16px 图标注册表（严格遵守规范 9.1：1.5 描边，round 端点） ---------------- */
  const ICONS = {
    baton: ['M3.5 12.5L11.75 4.25', 'c:12.25 3.75 1', 'M3.25 7.5A5.25 5.25 0 0 1 8.5 2.75', 'M12.75 8.5A5.25 5.25 0 0 1 7.5 13.25'],
    check: ['M3.5 8.5l3 3 6-7'],
    'check-circle': ['c:8 8 6.25', 'M5.5 8.25l1.75 1.75 3.25-3.5'],
    x: ['M4 4l8 8M12 4l-8 8'],
    'x-circle': ['c:8 8 6.25', 'M6 6l4 4M10 6l-4 4'],
    'arrow-right': ['M3 8h10M9 4l4 4-4 4'],
    'arrow-left': ['M13 8H3M7 4L3 8l4 4'],
    'chevron-down': ['M4 6l4 4 4-4'],
    'chevron-right': ['M6 4l4 4-4 4'],
    'rotate-ccw': ['M2.75 3.25v3.25H6', 'M3.1 9.75A5.25 5.25 0 1 0 4.3 4.3L2.75 6.5'],
    'shield-check': ['M8 1.75l5 2v4c0 3-2.25 5.25-5 6.5-2.75-1.25-5-3.5-5-6.5v-4z', 'M5.75 8l1.5 1.5 3-3'],
    'git-branch': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 5 1.5', 'M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5'],
    'git-commit': ['c:8 8 2.5', 'M1.75 8h3.75M10.5 8h3.75'],
    terminal: ['r:1.75 2.75 12.5 10.5', 'M4.75 6.25L6.75 8l-2 1.75M8.5 10h3'],
    cpu: ['r:4 4 8 8', 'M6.5 6.5h3v3h-3z', 'M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25'],
    sparkle: ['M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z'],
    eye: ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'c:8 8 2'],
    'eye-check': ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'M6.25 8l1.25 1.25 2.25-2.5'],
    hand: ['M5.5 8V3.75a1 1 0 0 1 2 0V7.5M7.5 7V2.75a1 1 0 0 1 2 0V7.5M9.5 7.25V3.75a1 1 0 0 1 2 0V9.5a4.25 4.25 0 0 1-4.25 4.25h-.5A3.75 3.75 0 0 1 3.5 11L2.75 9a1 1 0 0 1 1.75-.9L5.5 9.5'],
    ban: ['c:8 8 6.25', 'M3.6 3.6l8.8 8.8'],
    gauge: ['M2.5 11a5.5 5.5 0 1 1 11 0', 'M8 11l2.5-3.5'],
    clock: ['c:8 8 6.25', 'M8 4.5V8l2.25 1.5'],
    activity: ['M1.75 8h2.5l2-5 3.5 10 2-5h2.5'],
    flag: ['M3.5 14V2.5M3.5 2.75h8l-1.75 3 1.75 3h-8'],
    message: ['M2.25 3.25h11.5v8H7l-3 2.5v-2.5H2.25z'],
    'alert-triangle': ['M8 2.25l6.25 11H1.75z', 'M8 6.5v3M8 11.5v.01'],
    'alert-octagon': ['M5.4 1.75h5.2l3.65 3.65v5.2l-3.65 3.65H5.4l-3.65-3.65V5.4z', 'M8 5v3.5M8 10.75v.01'],
    'alert-circle': ['c:8 8 6.25', 'M8 5v3.5M8 10.75v.01'],
    info: ['c:8 8 6.25', 'M8 7.25v4M8 5v.01'],
    'help-circle': ['c:8 8 6.25', 'M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15M8 11v.01'],
    'circle-dashed': ['c:8 8 6.25'],
    slash: ['M11 3L5 13'],
    copy: ['r:5.25 5.25 8.5 8.5', 'M10.75 5.25V3a.75.75 0 0 0-.75-.75H3a.75.75 0 0 0-.75.75v7c0 .4.35.75.75.75h2.25'],
    lock: ['r:3 7 10 7', 'M5 7V5a3 3 0 0 1 6 0v2'],
    bell: ['M4 11V7a4 4 0 0 1 8 0v4l1.25 1.5H2.75z', 'M6.5 14h3'],
    play: ['M5 3.5v9l7-4.5z'],
    pause: ['M5.5 3.5v9M10.5 3.5v9'],
    'plug-off': ['M2 2l12 12M6 2.5V5M10 2.5V5M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11v3'],
    external: ['M9.5 2.75h3.75v3.75M13.25 2.75L7.5 8.5', 'M11.5 9.5v3a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-7.5a.75.75 0 0 1 .75-.75h3'],
    compass: ['c:8 8 6.25', 'M10.5 5.5L9 9l-3.5 1.5L7 7z'],
    moon: ['M13.25 9.5A5.5 5.5 0 1 1 6.5 2.75a4.5 4.5 0 0 0 6.75 6.75z'],
    sun: ['c:8 8 3', 'M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M3.4 12.6l1.05-1.05M11.55 4.45l1.05-1.05'],
    'file-text': ['M4 1.75h5.5l3 3v9.5H4zM9.5 1.75v3h3M6 8.5h4.5M6 11h4.5'],
    spinner: ['M8 1.75A6.25 6.25 0 1 1 1.75 8'],
  }

  function icon(name, size) {
    const svg = svgEl('svg', {
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      class: 'ao-icon',
    })
    if (size) svg.dataset.size = size
    for (const part of ICONS[name] || ICONS['help-circle']) {
      if (part.startsWith('c:')) {
        const [cx, cy, r] = part.slice(2).split(' ')
        svgEl('circle', {
          cx, cy, r,
          'vector-effect': 'non-scaling-stroke',
          ...(name === 'circle-dashed' ? { 'stroke-dasharray': '2.5 2' } : {}),
        }, svg)
      } else if (part.startsWith('r:')) {
        const [x, y, width, height] = part.slice(2).split(' ')
        svgEl('rect', { x, y, width, height, rx: '1.5', 'vector-effect': 'non-scaling-stroke' }, svg)
      } else {
        svgEl('path', { d: part, 'vector-effect': 'non-scaling-stroke' }, svg)
      }
    }
    return svg
  }

  function hydrateIcons(root = document) {
    for (const node of $$('i[data-icon]', root)) {
      const svg = icon(node.dataset.icon, node.dataset.size)
      if (node.hasAttribute('data-spin')) svg.setAttribute('data-spin', '')
      node.replaceWith(svg)
    }
  }

  function statusPill(statusKey, labelText) {
    const span = el('span', 'ao-status')
    span.dataset.status = statusKey
    span.append(el('span', 'ao-status__dot'), labelText)
    return span
  }

  function nativeProgress(value, max, level, ariaLabel, valueText) {
    const prog = el('progress', 'gov-progress')
    prog.max = max
    prog.value = Math.max(0, Math.min(max, value))
    prog.dataset.level = level
    prog.setAttribute('aria-label', ariaLabel)
    if (valueText) prog.setAttribute('aria-valuetext', valueText)
    return prog
  }

  /* ---------------- Toast 与剪贴板反馈 ---------------- */
  function showToast(text, opts = {}) {
    const region = $('#notice')
    const tone = opts.tone || 'success'
    const toast = el('div', 'ao-toast')
    toast.dataset.tone = tone
    toast.append(
      icon(tone === 'danger' ? 'x-circle' : 'check-circle'),
      el('span', 'ao-toast__text', text)
    )
    region.append(toast)
    while (region.childElementCount > 3) region.firstElementChild.remove()
    let timer = setTimeout(() => toast.remove(), 4200)
    toast.addEventListener('pointerenter', () => clearTimeout(timer))
    toast.addEventListener('pointerleave', () => { timer = setTimeout(() => toast.remove(), 2600) })
  }

  function copyWithFeedback(btn, text, message = '已复制到剪贴板') {
    const done = () => showToast(message)
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, done)
    } else {
      done()
    }
    const oldIcon = btn.querySelector('.ao-icon')
    if (oldIcon) {
      const checkSvg = icon('check', oldIcon.dataset.size)
      oldIcon.replaceWith(checkSvg)
      setTimeout(() => {
        if (checkSvg.isConnected) checkSvg.replaceWith(icon('copy', checkSvg.dataset.size))
      }, 1500)
    }
  }

  /* ---------------- 主题与减少动画（共享 ao-ref-theme） ---------------- */
  function setTheme(theme) {
    const safeTheme = theme === 'dark' ? 'dark' : 'light'
    const root = document.documentElement
    root.setAttribute('data-no-transition', '')
    root.dataset.theme = safeTheme
    requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-no-transition')))
    for (const b of $$('[data-theme-value]')) {
      b.setAttribute('aria-checked', String(b.dataset.themeValue === safeTheme))
    }
    try { localStorage.setItem('ao-ref-theme', safeTheme) } catch {}
  }

  /* ========================================================================
     SECTION 1 · 审批与提问收件箱（Approval & Input Inbox）
     ======================================================================== */
  const INITIAL_INBOX_ITEMS = [
    {
      id: 'req-901',
      kind: 'approval',
      terminal: false,
      terminalKind: null,
      taskId: 'T-demo-16',
      taskTitle: '接入异步 Git 检出与取消',
      taskStatus: 'approval',
      taskStatusLabel: '待审批',
      runId: 'R-71e9a4',
      runStatusLabel: '等待用户',
      profileName: 'codex-worker · codex·gpt-6.2 (high)',
      permissionMode: 'workspace-write',
      permissionLabel: '工作区可写',
      requestedAt: '23:31:05',
      waitLabel: '11 分 10 秒',
      question: 'Worker 请求执行远端分支预演推送命令',
      tool: 'shell',
      command: 'git push --dry-run origin ao/T-demo-16',
      worktreePath: '.ao/worktrees/T-demo-16',
      reason: '该命令涉及远端网络访问，超出默认工作区本地读写边界，需人工确认是否允许一次。',
      choices: ['allowed-once', 'rejected'],
      batchBoundary: '不可批量放行：涉及远端命令，须逐项核对命令摘要与工作树路径后允许一次。',
      fingerprint: 'fp:71e9a4:req-901:8c4a',
      resolvedOutcome: null,
      resolvedSummary: '',
    },
    {
      id: 'req-902',
      kind: 'approval',
      terminal: false,
      terminalKind: null,
      taskId: 'T-demo-17',
      taskTitle: 'M03 · 快速模式防成本转移门禁',
      taskStatus: 'approval',
      taskStatusLabel: '待审批',
      runId: 'R-42c8b1',
      runStatusLabel: '等待用户',
      profileName: 'dsh-review · dsh·deepseek-v4',
      permissionMode: 'read-only',
      permissionLabel: '只读',
      requestedAt: '23:36:40',
      waitLabel: '5 分 35 秒',
      question: '只读审查 Worker 请求写入本地测试夹具文件',
      tool: 'shell',
      command: 'node scripts/gen-fixture.mjs --write test/fixtures/m10-gate.json',
      worktreePath: '.ao/worktrees/T-demo-17-review',
      reason: '该执行配置权限上限为只读（read-only），系统禁止对其授予「允许一次」，仅支持拒绝并通知 Worker 改用只读核查。',
      choices: ['allowed-once', 'rejected'],
      batchBoundary: '权限上限门禁：只读配置不可放行写入操作，允许按钮保持禁用并标明原因。',
      fingerprint: 'fp:42c8b1:req-902:1d9e',
      resolvedOutcome: null,
      resolvedSummary: '',
    },
    {
      id: 'req-903',
      kind: 'user_input',
      terminal: false,
      terminalKind: null,
      taskId: 'T-demo-18',
      taskTitle: 'M04 · 治理视图窄读面字段对齐',
      taskStatus: 'running',
      taskStatusLabel: '运行中',
      runId: 'R-88f3d2',
      runStatusLabel: '等待回答',
      profileName: 'codex-worker · codex·gpt-6.2 (medium)',
      permissionMode: 'workspace-write',
      permissionLabel: '工作区可写',
      requestedAt: '23:38:12',
      waitLabel: '4 分 03 秒',
      question: '旧仓库缺少 milestone-acceptance.json 时，里程碑验收核验栏应展示哪种默认文案？',
      detail: '已检查 milestones.state 返回结构：未登记结构化验收记录时 acceptance 字段为空。请确认前端展示口径以匹配 M11 规范。',
      worktreePath: '.ao/worktrees/T-demo-18',
      choices: [
        '沿用计划状态，并显式标示「未知 · 尚未登记结构化验收记录」',
        '保留计划状态并附带只读路径提示（绝不自动创建文件）',
      ],
      selectedChoice: '沿用计划状态，并显式标示「未知 · 尚未登记结构化验收记录」',
      customAnswer: '',
      fingerprint: 'fp:88f3d2:req-903:5a2c',
      resolvedOutcome: null,
      resolvedSummary: '',
    },
    {
      id: 'req-889',
      kind: 'approval',
      terminal: true,
      terminalKind: 'expired',
      taskId: 'T-demo-19',
      taskTitle: '同步原生交付回合锚点继承',
      taskStatus: 'lost',
      taskStatusLabel: '已失联',
      runId: 'R-4f3a49',
      runStatusLabel: '已失联',
      profileName: 'codex-worker · codex·gpt-6.2 (high)',
      permissionMode: 'workspace-write',
      permissionLabel: '工作区可写',
      requestedAt: '22:48:19',
      waitLabel: '已失效',
      question: 'Worker 请求执行单元测试套件以核验回合继承',
      tool: 'shell',
      command: 'npm test -- src/core.test.ts',
      worktreePath: '.ao/worktrees/T-demo-19',
      reason: 'Worker 进程已断开（Run 状态：已失联），对应待审批请求已失效，核心不再接受答复。',
      choices: ['allowed-once', 'rejected'],
      fingerprint: 'fp:4f3a49:req-889:dead',
      resolvedOutcome: 'expired',
      resolvedSummary: 'Worker 离线 · 审批已失效（22:57:31 标记终态，不可再发送）',
    },
    {
      id: 'req-874',
      kind: 'user_input',
      terminal: true,
      terminalKind: 'cancelled',
      taskId: 'T-demo-20',
      taskTitle: '全局时间线高频遥测去噪',
      taskStatus: 'cancelled',
      taskStatusLabel: '已取消',
      runId: 'R-19b2e0',
      runStatusLabel: '已取消',
      profileName: 'dsh-worker · dsh·deepseek-v4',
      permissionMode: 'workspace-write',
      permissionLabel: '工作区可写',
      requestedAt: '21:15:04',
      waitLabel: '已取消',
      question: '是否将同分钟内重复出现的 quota 心跳事件合并为单条折叠项？',
      detail: '该工单已在另一窗口由主控取消并归档，原提问同步作废。',
      worktreePath: '.ao/worktrees/T-demo-20',
      choices: ['按分钟合并同类事件', '保留全部原始条目'],
      fingerprint: 'fp:19b2e0:req-874:canc',
      resolvedOutcome: 'cancelled',
      resolvedSummary: '执行已取消 · 请求已作废（21:20:44 标记终态，不可再发送）',
    },
  ]

  let inboxItems = INITIAL_INBOX_ITEMS.map(item => ({ ...item }))
  let inboxScenario = 'mixed' // 'mixed' | 'empty'
  let inboxFilter = 'all'     // 'all' | 'approval' | 'user_input' | 'terminal'
  let selectedInboxId = 'req-901'
  let pendingConfirm = null   // { itemId, action: 'allow' | 'reject' | 'answer', previewText?: string }

  function filteredInboxItems() {
    if (inboxFilter === 'all') return inboxItems
    if (inboxFilter === 'terminal') return inboxItems.filter(i => i.terminal)
    return inboxItems.filter(i => !i.terminal && i.kind === inboxFilter)
  }

  function renderInbox() {
    const calmSection = $('#inbox-empty-calm')
    const splitSection = $('#inbox-split')
    const activeApprovals = inboxItems.filter(i => !i.terminal && i.kind === 'approval').length
    const activeInputs = inboxItems.filter(i => !i.terminal && i.kind === 'user_input').length
    const activeTotal = activeApprovals + activeInputs
    const terminalTotal = inboxItems.filter(i => i.terminal).length

    // 同步顶栏与状态栏统计
    const topStatus = $('#inbox-top-status')
    const topStatusText = $('#inbox-top-status-text')
    if (inboxScenario === 'empty' || activeTotal === 0) {
      topStatus.dataset.status = 'done'
      topStatusText.textContent = '0 项待处理 · 收件箱已清空'
    } else {
      topStatus.dataset.status = 'approval'
      topStatusText.textContent = `${activeTotal} 项待人工处理`
    }

    $('#inbox-status-summary').textContent = inboxScenario === 'empty'
      ? '待审批 0 · 待回答 0 · 零待办安心态'
      : `待审批 ${activeApprovals} · 待回答 ${activeInputs} · 终态只读 ${terminalTotal}`

    // 切换空收件箱零待办安心态
    if (inboxScenario === 'empty') {
      calmSection.hidden = false
      splitSection.hidden = true
      return
    }
    calmSection.hidden = true
    splitSection.hidden = false

    // 更新筛选计数（计数为 0 时隐藏徽标，遵守规范 5.2）
    const setBadge = (id, count) => {
      const node = $(id)
      node.textContent = String(count)
      node.hidden = count === 0
    }
    setBadge('#inbox-count-all', inboxItems.length)
    setBadge('#inbox-count-approval', activeApprovals)
    setBadge('#inbox-count-input', activeInputs)
    setBadge('#inbox-count-terminal', terminalTotal)

    for (const tab of $$('[data-inbox-filter]')) {
      tab.setAttribute('aria-selected', String(tab.dataset.inboxFilter === inboxFilter))
    }

    const visible = filteredInboxItems()
    if (!visible.some(i => i.id === selectedInboxId)) {
      selectedInboxId = visible[0] ? visible[0].id : null
      pendingConfirm = null
    }

    const listEl = $('#inbox-list')
    listEl.replaceChildren()

    if (!visible.length) {
      const empty = el('div', 'ao-empty')
      empty.append(
        icon('check-circle', 'md'),
        el('p', 'ao-empty__title', '当前筛选下没有待处理条目'),
        el('p', 'ao-empty__text', '可切换「全部」查看其他类型，或切换至「已失效」查阅只读记录。')
      )
      listEl.append(empty)
      renderInboxDetail(null)
      return
    }

    for (const item of visible) {
      const selected = item.id === selectedInboxId
      const btn = el('button', 'gov-inbox-row inbox-entry')
      btn.type = 'button'
      btn.setAttribute('role', 'option')
      btn.setAttribute('aria-selected', String(selected))
      btn.tabIndex = selected ? 0 : -1
      btn.dataset.itemId = item.id
      btn.dataset.kind = item.kind
      btn.dataset.terminal = String(item.terminal)

      const top = el('div', 'gov-inbox-row__top')
      const pill = el('span', 'gov-kind-pill')
      if (item.terminal) {
        if (item.resolvedOutcome === 'approved' || item.resolvedOutcome === 'answered') {
          pill.dataset.kind = 'resolved-ok'
          pill.append(icon('check-circle', 'xs'), item.resolvedOutcome === 'approved' ? '已批准 · 只读' : '已回答 · 只读')
        } else if (item.resolvedOutcome === 'rejected') {
          pill.dataset.kind = 'resolved-deny'
          pill.append(icon('x-circle', 'xs'), '已拒绝 · 只读')
        } else {
          pill.dataset.kind = 'terminal'
          pill.append(icon('slash', 'xs'), '已失效 · 只读')
        }
      } else if (item.kind === 'approval') {
        pill.dataset.kind = 'approval'
        pill.append(icon('hand', 'xs'), '命令审批')
      } else {
        pill.dataset.kind = 'user_input'
        pill.append(icon('message', 'xs'), '普通提问')
      }

      const wait = el('span', 'gov-inbox-row__wait', item.terminal ? item.waitLabel : `等待 ${item.waitLabel}`)
      top.append(pill, wait)

      const title = el('span', 'gov-inbox-row__title', item.question)
      btn.append(top, title)

      if (item.kind === 'approval' && item.command) {
        btn.append(el('code', 'gov-inbox-row__cmd', item.command))
      }

      const meta = el('div', 'gov-inbox-row__meta')
      meta.append(
        el('code', null, item.taskId),
        el('span', null, item.runId),
        el('span', null, item.permissionLabel)
      )
      btn.append(meta)

      btn.addEventListener('click', () => {
        selectedInboxId = item.id
        pendingConfirm = null
        renderInbox()
      })
      listEl.append(btn)
    }

    const current = visible.find(i => i.id === selectedInboxId) || visible[0]
    renderInboxDetail(current)
  }

  function renderInboxDetail(item) {
    const pane = $('#inbox-detail')
    pane.replaceChildren()

    if (!item) {
      const empty = el('div', 'ao-empty')
      empty.append(
        icon('shield-check', 'md'),
        el('p', 'ao-empty__title', '选择左侧条目查看上下文'),
        el('p', 'ao-empty__text', '可使用键盘 ↑ / ↓ 逐项核对工单、命令与工作树路径。')
      )
      pane.append(empty)
      return
    }

    // 详情头部
    const head = el('header', 'gov-detail-head')
    const badges = el('div', 'gov-detail-head__badges')
    const kindPill = el('span', 'gov-kind-pill')
    if (item.terminal) {
      if (item.resolvedOutcome === 'approved' || item.resolvedOutcome === 'answered') {
        kindPill.dataset.kind = 'resolved-ok'
        kindPill.append(icon('check-circle', 'xs'), '已解决 · 只读终态')
      } else if (item.resolvedOutcome === 'rejected') {
        kindPill.dataset.kind = 'resolved-deny'
        kindPill.append(icon('x-circle', 'xs'), '已拒绝 · 只读终态')
      } else {
        kindPill.dataset.kind = 'terminal'
        kindPill.append(icon('slash', 'xs'), '已失效 · 不可再发送')
      }
    } else if (item.kind === 'approval') {
      kindPill.dataset.kind = 'approval'
      kindPill.append(icon('alert-triangle', 'xs'), '危险 / 命令审批')
    } else {
      kindPill.dataset.kind = 'user_input'
      kindPill.append(icon('message', 'xs'), '普通提问 · 人工答复')
    }

    const permTag = el('span', 'ao-tag', `权限上限：${item.permissionLabel}`)
    permTag.dataset.font = 'sans'
    if (item.permissionMode === 'workspace-write') permTag.dataset.tone = 'amber'

    badges.append(
      kindPill,
      statusPill(item.taskStatus, item.taskStatusLabel),
      permTag,
      el('span', 'ao-tag', item.id)
    )

    head.append(badges, el('h3', 'ao-text-section', item.question))
    pane.append(head)

    // 结构化上下文事实栏（工单 / Run / 请求时间 / 等待时长 / 工作树路径）
    const facts = el('dl', 'gov-detail-facts')
    const addFact = (label, valueNode, wide = false) => {
      const cell = el('div', wide ? 'gov-fact-cell gov-fact-cell--wide' : 'gov-fact-cell')
      const dd = el('dd')
      if (typeof valueNode === 'string') dd.textContent = valueNode
      else dd.append(valueNode)
      cell.append(el('dt', null, label), dd)
      facts.append(cell)
    }

    const taskFrag = document.createDocumentFragment()
    taskFrag.append(el('code', null, item.taskId), el('span', null, item.taskTitle))
    addFact('归属工单', taskFrag, true)

    const runFrag = document.createDocumentFragment()
    runFrag.append(el('code', null, item.runId), el('span', 'ao-text-meta', `（${item.runStatusLabel}）`))
    addFact('执行记录 Run', runFrag)
    addFact('执行配置', el('code', null, item.profileName))
    addFact('请求时间', el('span', 'ao-mono ao-num', item.requestedAt))
    addFact('等待时长', el('span', 'ao-mono ao-num', item.waitLabel))

    const pathFrag = document.createDocumentFragment()
    const pathCode = el('code', null, item.worktreePath)
    pathCode.title = item.worktreePath
    const copyPathBtn = el('button', 'ao-btn ao-btn--ghost')
    copyPathBtn.type = 'button'
    copyPathBtn.dataset.size = 'xs'
    copyPathBtn.append(icon('copy', 'xs'), '复制')
    copyPathBtn.addEventListener('click', () => copyWithFeedback(copyPathBtn, item.worktreePath, '已复制工作树路径'))
    pathFrag.append(pathCode, copyPathBtn)
    addFact('工作树路径', pathFrag, true)
    pane.append(facts)

    // 终态只读卡片：显式标示「已失效 · 不可再发送」，绝不渲染任何可提交按钮
    if (item.terminal) {
      const termBox = el('section', 'gov-terminal-notice')
      termBox.setAttribute('aria-label', '终态只读说明')
      if (item.resolvedOutcome === 'approved' || item.resolvedOutcome === 'answered') {
        termBox.dataset.outcome = 'approved'
      } else if (item.resolvedOutcome === 'rejected') {
        termBox.dataset.outcome = 'rejected'
      }

      const termHead = el('div', 'gov-terminal-notice__head')
      const isSolved = item.terminalKind === 'resolved'
      termHead.append(
        icon(isSolved ? (item.resolvedOutcome === 'rejected' ? 'x-circle' : 'check-circle') : 'slash'),
        el('strong', 'ao-text-card', isSolved ? '已解决 · 不可再发送' : '已失效 · 不可再发送')
      )
      termBox.append(termHead, el('p', 'ao-text-body', item.resolvedSummary))

      if (item.kind === 'approval' && item.command) {
        const cmdPanel = el('div', 'gov-cmd-panel')
        cmdPanel.append(
          el('span', 'ao-text-meta', `原请求命令（工具：${item.tool}）`),
          el('pre', null, item.command)
        )
        termBox.append(cmdPanel)
      } else if (item.detail) {
        termBox.append(el('p', 'ao-text-meta', item.detail))
      }

      pane.append(termBox)

      // 仅保留只读定位按钮，绝不渲染批准 / 拒绝 / 发送回答按钮
      const foot = el('footer', 'gov-action-foot')
      foot.append(el('span', 'ao-text-meta', `终态只读记录 · 校验指纹 ${item.fingerprint}`))
      const locateBtn = el('button', 'ao-btn')
      locateBtn.type = 'button'
      locateBtn.append(icon('external', 'xs'), '定位工单（只读）')
      locateBtn.addEventListener('click', () => showToast(`只读定位至工单 ${item.taskId} · ${item.runId}`))
      foot.append(locateBtn)
      pane.append(foot)
      return
    }

    // 活跃命令审批（approval）：琥珀警示条 + 命令摘要 + 二次防误触
    if (item.kind === 'approval') {
      const warnBox = el('section', 'gov-approval-warn')
      warnBox.setAttribute('aria-label', '命令审批风险与详情')

      const wHead = el('div', 'gov-approval-warn__head')
      wHead.append(
        icon('alert-triangle'),
        el('div', null)
      )
      wHead.lastElementChild.append(
        el('strong', 'ao-text-card', '危险 / 受限命令审批 · 请核对命令与工作树路径'),
        el('p', 'ao-text-meta', item.reason)
      )

      const cmdPanel = el('div', 'gov-cmd-panel')
      const cmdHead = el('div', 'gov-cmd-panel__head')
      cmdHead.append(el('span', 'ao-text-meta', `调用工具：${item.tool} · 原生选项：${item.choices.join(' / ')}`))
      const copyCmdBtn = el('button', 'ao-btn ao-btn--ghost')
      copyCmdBtn.type = 'button'
      copyCmdBtn.dataset.size = 'xs'
      copyCmdBtn.append(icon('copy', 'xs'), '复制命令')
      copyCmdBtn.addEventListener('click', () => copyWithFeedback(copyCmdBtn, item.command, '已复制审批命令'))
      cmdHead.append(copyCmdBtn)
      cmdPanel.append(cmdHead, el('pre', null, item.command))

      const boundary = el('p', 'ao-approval__boundary')
      boundary.append(icon('lock', 'xs'), el('span', null, item.batchBoundary))

      warnBox.append(wHead, cmdPanel, boundary)
      pane.append(warnBox)

      // 二次防误触确认条
      if (pendingConfirm && pendingConfirm.itemId === item.id) {
        const isReject = pendingConfirm.action === 'reject'
        const confirmBar = el('div', 'gov-confirm-bar')
        confirmBar.dataset.intent = isReject ? 'danger' : 'warn'
        confirmBar.setAttribute('role', 'alert')

        const copy = el('div', 'gov-confirm-bar__copy')
        copy.append(
          el('strong', 'ao-text-card', isReject ? `确认拒绝 ${item.runId} 的命令执行请求？` : `确认向 ${item.runId} 发送「允许一次」？`),
          el('span', 'ao-text-meta', `提交前将重新核验指纹 ${item.fingerprint}；按 Esc 可取消。`)
        )

        const btns = el('div', 'gov-action-group')
        const cancelBtn = el('button', 'ao-btn', '取消返回')
        cancelBtn.type = 'button'
        cancelBtn.dataset.size = 'sm'
        cancelBtn.addEventListener('click', () => {
          pendingConfirm = null
          renderInboxDetail(item)
        })

        const commitBtn = el('button', isReject ? 'ao-btn ao-btn--danger-solid' : 'ao-btn ao-btn--primary')
        commitBtn.type = 'button'
        commitBtn.dataset.size = 'sm'
        commitBtn.append(icon(isReject ? 'x-circle' : 'check-circle', 'xs'), isReject ? '确认拒绝' : '确认允许一次')
        commitBtn.addEventListener('click', () => {
          item.terminal = true
          item.terminalKind = 'resolved'
          item.resolvedOutcome = isReject ? 'rejected' : 'approved'
          item.waitLabel = isReject ? '已拒绝' : '已批准'
          item.resolvedSummary = isReject
            ? `已向 ${item.runId} 发送决定「拒绝（rejected）」。原请求已进入只读终态，不可重复提交。`
            : `已向 ${item.runId} 发送决定「允许一次（allowed-once）」。原请求已进入只读终态，不可重复提交。`
          pendingConfirm = null
          renderInbox()
          showToast(isReject ? `已拒绝 ${item.taskId} 的审批请求` : `已批准 ${item.taskId}（允许一次）`, {
            tone: isReject ? 'danger' : 'success',
          })
        })
        btns.append(cancelBtn, commitBtn)
        confirmBar.append(copy, btns)
        pane.append(confirmBar)
      }

      // 底部操作条
      const foot = el('footer', 'gov-action-foot')
      const leftActs = el('div', 'gov-action-group')
      const locateBtn = el('button', 'ao-btn ao-btn--ghost')
      locateBtn.type = 'button'
      locateBtn.append(icon('external', 'xs'), '定位工单')
      locateBtn.addEventListener('click', () => showToast(`已定位至工单 ${item.taskId}（${item.runId}）`))
      leftActs.append(locateBtn)

      const rightActs = el('div', 'gov-action-group')
      const rejectBtn = el('button', 'ao-btn ao-btn--danger')
      rejectBtn.type = 'button'
      rejectBtn.append(icon('x', 'xs'), '拒绝')
      rejectBtn.addEventListener('click', () => {
        pendingConfirm = { itemId: item.id, action: 'reject' }
        renderInboxDetail(item)
      })

      const readOnlyBlocked = item.permissionMode === 'read-only'
      const allowBtn = el('button', 'ao-btn ao-btn--primary')
      allowBtn.type = 'button'
      allowBtn.disabled = readOnlyBlocked
      allowBtn.title = readOnlyBlocked ? '只读执行无法允许此次操作' : '仅对当前指纹对应的单条命令授予一次性许可'
      allowBtn.append(icon('check', 'xs'), '批准（允许一次）')
      allowBtn.addEventListener('click', () => {
        if (readOnlyBlocked) return
        pendingConfirm = { itemId: item.id, action: 'allow' }
        renderInboxDetail(item)
      })

      rightActs.append(rejectBtn, allowBtn)
      foot.append(leftActs, rightActs)
      pane.append(foot)
      return
    }

    // 活跃普通提问（user_input）：中性说明 + 选项/文本输入 + 二次防误触
    const inputBox = el('section', 'gov-input-box')
    inputBox.setAttribute('aria-label', '普通提问与回答表单')
    inputBox.append(
      el('strong', 'ao-text-card', 'Worker 提问上下文（非危险命令审批）'),
      el('p', 'ao-text-body', item.detail)
    )

    if (item.choices && item.choices.length) {
      const choiceList = el('div', 'gov-choice-list')
      choiceList.setAttribute('role', 'radiogroup')
      choiceList.setAttribute('aria-label', '可选答复方案')
      for (const opt of item.choices) {
        const isSel = item.selectedChoice === opt
        const label = el('label', 'gov-choice-item')
        label.dataset.selected = String(isSel)
        const radio = el('input')
        radio.type = 'radio'
        radio.name = `choice-${item.id}`
        radio.value = opt
        radio.checked = isSel
        radio.addEventListener('change', () => {
          item.selectedChoice = opt
          pendingConfirm = null
          renderInboxDetail(item)
        })
        const copy = el('span', 'gov-choice-item__copy')
        copy.append(el('strong', 'ao-text-body', opt))
        label.append(radio, copy)
        choiceList.append(label)
      }
      inputBox.append(choiceList)
    }

    const fieldWrap = el('label', 'ao-field')
    fieldWrap.append(el('span', 'ao-field__label', '补充说明（可选，将随所选方案一并发送给 Worker）'))
    const textarea = el('textarea', 'ao-input')
    textarea.placeholder = '输入额外上下文或直接填写自定义回答…'
    textarea.value = item.customAnswer || ''
    textarea.addEventListener('input', () => {
      item.customAnswer = textarea.value
    })
    fieldWrap.append(textarea)
    inputBox.append(fieldWrap)
    pane.append(inputBox)

    // 二次防误触确认条
    if (pendingConfirm && pendingConfirm.itemId === item.id && pendingConfirm.action === 'answer') {
      const confirmBar = el('div', 'gov-confirm-bar')
      confirmBar.dataset.intent = 'info'
      confirmBar.setAttribute('role', 'alert')

      const copy = el('div', 'gov-confirm-bar__copy')
      copy.append(
        el('strong', 'ao-text-card', `确认向 ${item.runId} 发送此回答？`),
        el('span', 'ao-text-meta', `发送内容：「${pendingConfirm.previewText}」`)
      )

      const btns = el('div', 'gov-action-group')
      const backBtn = el('button', 'ao-btn', '返回修改')
      backBtn.type = 'button'
      backBtn.dataset.size = 'sm'
      backBtn.addEventListener('click', () => {
        pendingConfirm = null
        renderInboxDetail(item)
      })

      const sendConfirmBtn = el('button', 'ao-btn ao-btn--primary')
      sendConfirmBtn.type = 'button'
      sendConfirmBtn.dataset.size = 'sm'
      sendConfirmBtn.append(icon('check-circle', 'xs'), '确认发送回答')
      sendConfirmBtn.addEventListener('click', () => {
        item.terminal = true
        item.terminalKind = 'resolved'
        item.resolvedOutcome = 'answered'
        item.waitLabel = '已回答'
        item.resolvedSummary = `已向 ${item.runId} 发送回答：「${pendingConfirm.previewText}」。提问已结单，不可重复发送。`
        pendingConfirm = null
        renderInbox()
        showToast(`已向 ${item.taskId} 发送人工回答`)
      })
      btns.append(backBtn, sendConfirmBtn)
      confirmBar.append(copy, btns)
      pane.append(confirmBar)
    }

    const foot = el('footer', 'gov-action-foot')
    const locateBtn = el('button', 'ao-btn ao-btn--ghost')
    locateBtn.type = 'button'
    locateBtn.append(icon('external', 'xs'), '定位工单')
    locateBtn.addEventListener('click', () => showToast(`已定位至工单 ${item.taskId}（${item.runId}）`))

    const answerBtn = el('button', 'ao-btn ao-btn--primary')
    answerBtn.type = 'button'
    answerBtn.append(icon('message', 'xs'), '发送回答')
    answerBtn.addEventListener('click', () => {
      const merged = [item.selectedChoice, (item.customAnswer || '').trim()].filter(Boolean).join('；')
      if (!merged) {
        showToast('请先选择一个方案或填写回答内容', { tone: 'danger' })
        return
      }
      pendingConfirm = { itemId: item.id, action: 'answer', previewText: merged }
      renderInboxDetail(item)
    })
    foot.append(locateBtn, answerBtn)
    pane.append(foot)
  }

  /* ========================================================================
     SECTION 2 · Watchdog 实时巡检监控视图（Watchdog Live Monitor）
     ======================================================================== */
  const WATCHDOG_SCENARIOS = {
    alert: {
      status: 'attention',
      topStatusKey: 'failed',
      topStatusText: '需关注 · 1 项长静默 · 1 项额度阻塞',
      lastTick: '23:42:15',
      intervalLabel: '15s',
      counts: { active: 2, waitingUser: 2, longSilence: 1, quotaBlocked: 1 },
      entries: [
        {
          id: 'T-demo-21:R-51c9a0',
          category: 'long_silence',
          severity: 'warning',
          taskId: 'T-demo-21',
          taskTitle: 'Watchdog 诊断事件去重与窄查询分页',
          taskStatus: 'running',
          taskStatusLabel: '运行中',
          runId: 'R-51c9a0',
          runStatusLabel: '运行中',
          profileLabel: 'codex-worker · codex·gpt-6.2 (high)',
          wdChipKind: 'silent',
          wdChipText: '静默观察 · 12 分 18 秒',
          noProgressLabel: '12 分 18 秒',
          thresholdLabel: '10 分（默认 10 分钟）',
          thresholdSource: 'default',
          ratioPct: 123,
          progressVal: 100,
          overThreshold: true,
          lastContact: '12 分 18 秒前 · activity',
          runAge: '19 分 42 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'NO_PROGRESS_OVER_THRESHOLD',
          diagSummary: '已 12 分 18 秒未记录新的执行进展，达到默认观察阈值 10 分。这只能说明观察窗口内没有新记录，不能判断模型或进程已终止，活性仍为未知。',
          history: [
            { at: '23:39:57', event: 'watchdog.attention', detail: '无进展达到 10 分阈值，已发出只读本地提醒（未中断 Run）' },
            { at: '23:29:57', event: 'activity', detail: '执行 rg -n "recentAttention" src/watchdog.ts' },
            { at: '23:22:33', event: 'run.started', detail: '独立工作树 .ao/worktrees/T-demo-21 启动成功' },
          ],
          linkedInboxId: null,
        },
        {
          id: 'T-demo-22:R-9d68a1',
          category: 'blocked',
          severity: 'warning',
          taskId: 'T-demo-22',
          taskTitle: 'Codex 单适配器 Outbox 回执恢复',
          taskStatus: 'quota',
          taskStatusLabel: '额度受限',
          runId: 'R-9d68a1',
          runStatusLabel: '额度阻塞',
          profileLabel: 'codex-worker · codex·gpt-6.2 (high)',
          wdChipKind: 'quota',
          wdChipText: '额度受限 · 1h 48m 后重置',
          noProgressLabel: '6 分 04 秒',
          thresholdLabel: '10 分（默认 10 分钟）',
          thresholdSource: 'default',
          ratioPct: 61,
          progressVal: 61,
          overThreshold: false,
          lastContact: '6 分 04 秒前 · quota.blocked',
          runAge: '27 分 15 秒',
          liveHandle: '当前核心未登记执行句柄',
          diagCode: 'QUOTA_BLOCKED',
          diagSummary: '执行因 Codex 5h 窗口额度耗尽（usedPercent=100%）阻塞，已等待 6 分 04 秒。Watchdog 不会自动更换配置或重试，需由用户决定换配置接力或暂停等待重置。',
          history: [
            { at: '23:36:11', event: 'quota.blocked', detail: 'Codex 5h 窗口已用 100%，预计 01:30 重置' },
            { at: '23:35:58', event: 'assistant', detail: '完成 outbox-bridge.ts 重试路径草稿' },
          ],
          linkedInboxId: null,
        },
        {
          id: 'T-demo-16:R-71e9a4',
          category: 'waiting_user',
          severity: 'warning',
          taskId: 'T-demo-16',
          taskTitle: '接入异步 Git 检出与取消',
          taskStatus: 'approval',
          taskStatusLabel: '待审批',
          runId: 'R-71e9a4',
          runStatusLabel: '等待用户',
          profileLabel: 'codex-worker · codex·gpt-6.2 (high)',
          wdChipKind: 'approval',
          wdChipText: '待审批 · req-901',
          noProgressLabel: '等待人工 11 分 10 秒（不计入长静默）',
          thresholdLabel: '5 分（执行时限的一半）',
          thresholdSource: 'profile-half',
          ratioPct: 0,
          ratioText: '人工等待挂起（不触发长静默）',
          progressVal: 0,
          overThreshold: false,
          lastContact: '11 分 10 秒前 · run.approval',
          runAge: '18 分 20 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'WAITING_APPROVAL',
          diagSummary: '等待人工审批，已等待 11 分 10 秒。请求 req-901 仍需人工处理，Watchdog 不会自动放行或答复。',
          history: [
            { at: '23:31:05', event: 'run.approval', detail: '请求执行 git push --dry-run origin ao/T-demo-16' },
            { at: '23:28:12', event: 'activity', detail: '定向测试 src/git-async.test.ts 12/12 通过' },
          ],
          linkedInboxId: 'req-901',
        },
        {
          id: 'T-demo-23:R-20e7b8',
          category: 'waiting_user',
          severity: 'info',
          taskId: 'T-demo-23',
          taskTitle: 'M03 · B6 轻摘要接口与游标复用',
          taskStatus: 'review',
          taskStatusLabel: '待验收',
          runId: 'R-20e7b8',
          runStatusLabel: '已完成',
          profileLabel: 'dsh-worker · dsh·deepseek-v4',
          wdChipKind: 'silent',
          wdChipText: '等待人工验收 · 14 分',
          noProgressLabel: '已交付待验收 14 分 02 秒（计时已停）',
          thresholdLabel: '10 分（执行时限一半，10 分钟封顶）',
          thresholdSource: 'profile-half-capped',
          ratioPct: 0,
          ratioText: '已结束待验收（静默计时已停）',
          progressVal: 0,
          overThreshold: false,
          lastContact: '14 分 02 秒前 · run.completed',
          runAge: '9 分 36 秒',
          liveHandle: '执行已结束，等待验收',
          diagCode: 'WAITING_REVIEW',
          diagSummary: '执行已结束并产出交付摘要，等待人工或质量角色验收，无进展计时不触发长静默告警。',
          history: [
            { at: '23:28:13', event: 'run.completed', detail: '交付 4 个文件变更，单测 18/18 通过' },
          ],
          linkedInboxId: null,
        },
        {
          id: 'T-6abb-01:R-81d3f4',
          category: 'active',
          severity: 'info',
          taskId: 'T-6abb-01',
          taskTitle: '合入前实测证据失效自动升级回标准链',
          taskStatus: 'running',
          taskStatusLabel: '运行中',
          runId: 'R-81d3f4',
          runStatusLabel: '运行中',
          profileLabel: 'codex-worker · codex·gpt-6.2 (medium)',
          wdChipKind: 'tool',
          wdChipText: '调用工具 · node --test',
          noProgressLabel: '24 秒',
          thresholdLabel: '10 分（默认 10 分钟）',
          thresholdSource: 'default',
          ratioPct: 4,
          progressVal: 4,
          overThreshold: false,
          lastContact: '24 秒前 · activity',
          runAge: '6 分 18 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'ACTIVE',
          diagSummary: '执行中，已 24 秒未记录新的进展。连续静默观察阈值为 10 分（默认 10 分钟），窗口内正常，活性未知。',
          history: [
            { at: '23:41:51', event: 'activity', detail: '运行 node --test src/delivery-policy.test.ts' },
            { at: '23:39:40', event: 'assistant', detail: '更新证据失效降级判定条件' },
          ],
          linkedInboxId: null,
        },
        {
          id: 'T-8a19c2:R-64b0c9',
          category: 'active',
          severity: 'info',
          taskId: 'T-8a19c2',
          taskTitle: 'M04 · 治理视图视觉参考实现',
          taskStatus: 'running',
          taskStatusLabel: '运行中',
          runId: 'R-64b0c9',
          runStatusLabel: '运行中',
          profileLabel: 'dsh-worker · dsh·deepseek-v4',
          wdChipKind: 'thinking',
          wdChipText: '思考中…',
          noProgressLabel: '3 分 42 秒',
          thresholdLabel: '5 分（执行时限的一半）',
          thresholdSource: 'profile-half',
          ratioPct: 74,
          progressVal: 74,
          overThreshold: false,
          lastContact: '3 分 42 秒前 · assistant',
          runAge: '8 分 12 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'ACTIVE',
          diagSummary: '执行中，已 3 分 42 秒未记录新的进展。执行时限为 10 分，连续静默观察阈值为 5 分（执行时限的一半），尚未触发静默告警，活性未知。',
          history: [
            { at: '23:40:30', event: 'assistant', detail: '核对 desktop/tokens.css 语义变量映射' },
          ],
          linkedInboxId: null,
        },
      ],
    },
    healthy: {
      status: 'ok',
      topStatusKey: 'done',
      topStatusText: '全部健康 · 0 项长静默 · 0 项阻塞',
      lastTick: '23:45:30',
      intervalLabel: '15s',
      counts: { active: 3, waitingUser: 0, longSilence: 0, quotaBlocked: 0 },
      entries: [
        {
          id: 'T-6abb-01:R-81d3f4',
          category: 'active',
          severity: 'info',
          taskId: 'T-6abb-01',
          taskTitle: '合入前实测证据失效自动升级回标准链',
          taskStatus: 'running',
          taskStatusLabel: '运行中',
          runId: 'R-81d3f4',
          runStatusLabel: '运行中',
          profileLabel: 'codex-worker · codex·gpt-6.2 (medium)',
          wdChipKind: 'tool',
          wdChipText: '调用工具 · node --test',
          noProgressLabel: '12 秒',
          thresholdLabel: '10 分（默认 10 分钟）',
          thresholdSource: 'default',
          ratioPct: 2,
          progressVal: 2,
          overThreshold: false,
          lastContact: '12 秒前 · activity',
          runAge: '9 分 33 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'ACTIVE',
          diagSummary: '执行中，已 12 秒未记录新的进展。连续静默观察阈值为 10 分（默认 10 分钟），窗口内进展正常，活性保持未知。',
          history: [
            { at: '23:45:18', event: 'activity', detail: '全部 24 项门禁测试通过，正在整理交付摘要' },
          ],
          linkedInboxId: null,
        },
        {
          id: 'T-8a19c2:R-64b0c9',
          category: 'active',
          severity: 'info',
          taskId: 'T-8a19c2',
          taskTitle: 'M04 · 治理视图视觉参考实现',
          taskStatus: 'running',
          taskStatusLabel: '运行中',
          runId: 'R-64b0c9',
          runStatusLabel: '运行中',
          profileLabel: 'dsh-worker · dsh·deepseek-v4',
          wdChipKind: 'thinking',
          wdChipText: '思考中…',
          noProgressLabel: '48 秒',
          thresholdLabel: '5 分（执行时限的一半）',
          thresholdSource: 'profile-half',
          ratioPct: 16,
          progressVal: 16,
          overThreshold: false,
          lastContact: '48 秒前 · assistant',
          runAge: '11 分 27 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'ACTIVE',
          diagSummary: '执行中，已 48 秒未记录新的进展。观察阈值 5 分（执行时限的一半），无异常。',
          history: [
            { at: '23:44:42', event: 'assistant', detail: '校验 check-design-tokens.mjs 0 违规' },
          ],
          linkedInboxId: null,
        },
        {
          id: 'T-1c7e0a:R-77e2a1',
          category: 'active',
          severity: 'info',
          taskId: 'T-1c7e0a',
          taskTitle: '业务架构视图只读接口联调',
          taskStatus: 'running',
          taskStatusLabel: '运行中',
          runId: 'R-77e2a1',
          runStatusLabel: '运行中',
          profileLabel: 'codex-review · codex·gpt-6.2 (只读)',
          wdChipKind: 'checkout',
          wdChipText: '只读快照准备完成',
          noProgressLabel: '1 分 15 秒',
          thresholdLabel: '10 分（执行时限一半，10 分钟封顶）',
          thresholdSource: 'profile-half-capped',
          ratioPct: 13,
          progressVal: 13,
          overThreshold: false,
          lastContact: '1 分 15 秒前 · session',
          runAge: '3 分 04 秒',
          liveHandle: '当前核心有执行句柄',
          diagCode: 'ACTIVE',
          diagSummary: '只读审查执行中，已 1 分 15 秒未记录新的进展，远低于 10 分观察阈值，活性保持未知。',
          history: [
            { at: '23:44:15', event: 'session', detail: '绑定只读快照 HEAD a000001' },
          ],
          linkedInboxId: null,
        },
      ],
    },
  }

  let wdScenario = 'alert' // 'alert' | 'healthy'
  let wdFilter = 'all'     // 'all' | 'active' | 'waiting_user' | 'long_silence' | 'blocked'
  const expandedWdHistory = new Set()

  function renderWatchdog() {
    const data = WATCHDOG_SCENARIOS[wdScenario]
    const topSt = $('#wd-top-status')
    topSt.dataset.status = data.topStatusKey
    $('#wd-top-status-text').textContent = data.topStatusText
    $('#wd-last-tick').textContent = `最近巡检 ${data.lastTick} · 定时器运行中`

    // 渲染 5 项汇总 KPI 指标卡
    const kpiGrid = $('#wd-kpi-grid')
    kpiGrid.replaceChildren()
    const kpis = [
      { key: 'active', label: '活跃运行', value: String(data.counts.active), sub: '窗口内正常进展', tone: 'blue', ic: 'play' },
      { key: 'waiting_user', label: '等待人工', value: String(data.counts.waitingUser), sub: '审批 / 提问 / 待验收', tone: data.counts.waitingUser > 0 ? 'amber' : 'neutral', ic: 'hand' },
      { key: 'long_silence', label: '长静默告警', value: String(data.counts.longSilence), sub: '超过观察阈值（不判死）', tone: data.counts.longSilence > 0 ? 'red' : 'green', ic: 'alert-octagon' },
      { key: 'blocked', label: '额度阻塞', value: String(data.counts.quotaBlocked), sub: 'quota_blocked 待决策', tone: data.counts.quotaBlocked > 0 ? 'orange' : 'green', ic: 'gauge' },
      { key: 'all', label: '巡检间隔', value: data.intervalLabel, sub: `最近巡检 ${data.lastTick}`, tone: 'neutral', ic: 'clock' },
    ]

    for (const k of kpis) {
      const card = el('button', 'gov-kpi-card')
      card.type = 'button'
      card.dataset.tone = k.tone
      card.setAttribute('aria-pressed', String(wdFilter === k.key && k.key !== 'all'))
      const top = el('span', 'gov-kpi-card__top')
      top.append(el('span', null, k.label), icon(k.ic, 'xs'))
      const val = el('strong', 'gov-kpi-card__val ao-num', k.value)
      const sub = el('span', 'ao-text-meta', k.sub)
      card.append(top, val, sub)
      card.addEventListener('click', () => {
        wdFilter = (k.key === 'all' || wdFilter === k.key) ? 'all' : k.key
        renderWatchdog()
      })
      kpiGrid.append(card)
    }

    // 渲染分组列表
    const groupsHost = $('#wd-groups')
    groupsHost.replaceChildren()

    if (wdScenario === 'healthy' && wdFilter === 'all') {
      const healthyBanner = el('div', 'gov-wd-healthy-banner')
      healthyBanner.setAttribute('role', 'status')
      healthyBanner.append(
        icon('check-circle'),
        el('div', null)
      )
      healthyBanner.lastElementChild.append(
        el('strong', 'ao-text-card', '当前全部运行处于健康观测态'),
        el('p', 'ao-text-meta', '0 项长静默告警、0 项额度阻塞、0 项等待人工处理。本地观察器继续每 15s 只读巡检一次。')
      )
      groupsHost.append(healthyBanner)
    }

    const groupDefs = [
      { key: 'long_silence', title: '长静默告警（long_silence）', tone: 'red', iconName: 'alert-octagon' },
      { key: 'blocked', title: '额度阻塞 / 受阻（blocked）', tone: 'amber', iconName: 'gauge' },
      { key: 'waiting_user', title: '等待审批或验收（waiting_user）', tone: 'amber', iconName: 'hand' },
      { key: 'active', title: '正常运行（active）', tone: 'accent', iconName: 'activity' },
    ]

    let renderedCount = 0
    for (const def of groupDefs) {
      if (wdFilter !== 'all' && wdFilter !== def.key) continue
      const items = data.entries.filter(e => e.category === def.key)
      if (!items.length) continue
      renderedCount += items.length

      const section = el('section', 'gov-wd-group')
      section.setAttribute('aria-label', def.title)
      const gHead = el('header', 'gov-wd-group__head')
      const countBadge = el('span', 'ao-count', String(items.length))
      if (def.tone !== 'accent') countBadge.dataset.tone = def.tone
      else countBadge.dataset.tone = 'accent'
      gHead.append(icon(def.iconName, 'xs'), el('h3', 'ao-text-card', def.title), countBadge)

      const list = el('div', 'gov-wd-list')
      for (const entry of items) {
        const card = el('article', 'gov-wd-card')
        card.dataset.category = entry.category
        card.dataset.taskId = entry.taskId
        card.dataset.runId = entry.runId

        const cHead = el('div', 'gov-wd-card__head')
        const titleWrap = el('div', 'gov-wd-card__title-wrap')
        titleWrap.append(el('strong', 'ao-text-section', entry.taskTitle))

        const metaRow = el('div', 'gov-wd-card__meta-row')
        metaRow.append(
          el('code', null, entry.taskId),
          el('code', null, entry.runId),
          el('span', 'ao-tag', entry.profileLabel),
          el('span', null, `执行时长 ${entry.runAge}`),
          el('span', null, `最近联系：${entry.lastContact}`)
        )
        titleWrap.append(metaRow)

        const chips = el('div', 'gov-wd-card__chips')
        const wdChip = el('span', 'ao-wd-chip')
        wdChip.dataset.wd = entry.wdChipKind
        const chipIconMap = { silent: 'eye', quota: 'gauge', approval: 'hand', tool: 'terminal', thinking: 'sparkle', checkout: 'git-branch' }
        wdChip.append(icon(chipIconMap[entry.wdChipKind] || 'activity', 'xs'), entry.wdChipText)
        chips.append(
          wdChip,
          statusPill(entry.taskStatus, `工单：${entry.taskStatusLabel}`)
        )
        cHead.append(titleWrap, chips)

        // 静默时长 vs 阈值进度条（原生 <progress>，零内联 .style.width）
        const meterBox = el('div', 'gov-silence-meter')
        const mHead = el('div', 'gov-silence-meter__head')
        const ratioLabel = entry.ratioText
          ? entry.ratioText
          : entry.overThreshold
            ? `已超阈值 ${entry.ratioPct}%`
            : `占观察阈值 ${entry.ratioPct}%`
        mHead.append(
          el('span', null, `无进展时长：${entry.noProgressLabel}`),
          el('span', 'gov-silence-meter__ratio', ratioLabel)
        )
        if (entry.overThreshold) mHead.lastElementChild.dataset.over = 'true'

        const progLevel = entry.category === 'long_silence'
          ? 'over'
          : entry.category === 'blocked'
            ? 'blocked'
            : entry.category === 'waiting_user'
              ? 'waiting'
              : entry.ratioPct >= 70
                ? 'warn'
                : 'active'

        const barWrap = el('div', 'gov-bar-wrap')
        barWrap.append(nativeProgress(
          entry.progressVal,
          100,
          progLevel,
          `${entry.taskTitle} 静默观察进度`,
          `${entry.noProgressLabel} / ${entry.thresholdLabel}`
        ))

        const mFoot = el('div', 'gov-silence-meter__foot ao-text-meta')
        mFoot.append(
          el('span', null, `静默观察阈值：${entry.thresholdLabel}`),
          el('span', null, `阈值来源：${entry.thresholdSource} · ${entry.liveHandle}`)
        )
        meterBox.append(mHead, barWrap, mFoot)

        // 结构化诊断原因
        const diagBox = el('div', 'gov-wd-diag')
        diagBox.dataset.severity = entry.severity
        diagBox.dataset.code = entry.diagCode
        const dCode = el('div', 'gov-wd-diag__code')
        dCode.append(
          icon(entry.severity === 'warning' ? 'alert-triangle' : 'info', 'xs'),
          el('span', null, '结构化诊断'),
          el('code', null, entry.diagCode)
        )
        diagBox.append(dCode, el('p', 'ao-text-body', entry.diagSummary))

        // 可折叠执行诊断历史
        const isExpanded = expandedWdHistory.has(entry.id)
        let historyBlock = null
        if (isExpanded) {
          historyBlock = el('ol', 'ao-timeline')
          historyBlock.setAttribute('aria-label', `${entry.runId} 最近执行与巡检记录`)
          for (const ev of entry.history) {
            const li = el('li', 'ao-tl')
            li.dataset.kind = ev.event.includes('quota') ? 'quota' : ev.event.includes('approval') ? 'approval' : 'diagnostic'
            const node = el('span', 'ao-tl__node')
            node.append(icon(ev.event.includes('quota') ? 'gauge' : ev.event.includes('approval') ? 'hand' : 'activity', 'xs'))
            const body = el('div', 'ao-tl__body')
            body.append(el('p', 'ao-tl__title', ev.event), el('p', 'ao-tl__meta', ev.detail))
            li.append(node, el('time', 'ao-tl__time ao-num', ev.at), body)
            historyBlock.append(li)
          }
        }

        // 只读安全操作栏（绝不包含强杀/重试按钮）
        const foot = el('footer', 'gov-wd-card__foot')
        const liveLabel = el('span', 'gov-wd-liveness')
        liveLabel.append(icon('help-circle', 'xs'), '活性：未知（模型与进程均未推断）')

        const acts = el('div', 'gov-action-group')
        const locateTask = el('button', 'ao-btn')
        locateTask.type = 'button'
        locateTask.dataset.size = 'sm'
        locateTask.title = '只读定位工单，不改变运行状态'
        locateTask.append(icon('external', 'xs'), '定位工单')
        locateTask.addEventListener('click', () => showToast(`只读定位至工单 ${entry.taskId}（${entry.taskTitle}）`))

        const viewHistory = el('button', 'ao-btn ao-btn--ghost')
        viewHistory.type = 'button'
        viewHistory.dataset.size = 'sm'
        viewHistory.setAttribute('aria-expanded', String(isExpanded))
        viewHistory.append(icon('clock', 'xs'), isExpanded ? '收起执行历史' : '查看执行历史')
        viewHistory.addEventListener('click', () => {
          if (expandedWdHistory.has(entry.id)) expandedWdHistory.delete(entry.id)
          else expandedWdHistory.add(entry.id)
          renderWatchdog()
        })

        acts.append(locateTask, viewHistory)

        if (entry.linkedInboxId) {
          const jumpInbox = el('button', 'ao-btn ao-btn--primary')
          jumpInbox.type = 'button'
          jumpInbox.dataset.size = 'sm'
          jumpInbox.append(icon('hand', 'xs'), '查看待审批请求')
          jumpInbox.addEventListener('click', () => {
            inboxScenario = 'mixed'
            inboxFilter = 'all'
            selectedInboxId = entry.linkedInboxId
            pendingConfirm = null
            for (const b of $$('[data-inbox-scenario]')) {
              b.setAttribute('aria-checked', String(b.dataset.inboxScenario === 'mixed'))
            }
            renderInbox()
            $('#approval-inbox').scrollIntoView({ behavior: document.documentElement.dataset.motion === 'reduce' ? 'auto' : 'smooth' })
            showToast(`已定位至收件箱请求 ${entry.linkedInboxId}`)
          })
          acts.append(jumpInbox)
        }

        foot.append(liveLabel, acts)
        card.append(cHead, meterBox, diagBox)
        if (historyBlock) card.append(historyBlock)
        card.append(foot)
        list.append(card)
      }

      section.append(gHead, list)
      groupsHost.append(section)
    }

    if (!renderedCount) {
      const empty = el('div', 'ao-empty')
      empty.append(
        icon('check-circle', 'md'),
        el('p', 'ao-empty__title', '当前筛选分组下没有告警记录'),
        el('p', 'ao-empty__text', '点击上方「巡检间隔」卡片或再次点击当前指标卡可恢复查看全部条目。')
      )
      groupsHost.append(empty)
    }
  }

  /* ========================================================================
     SECTION 3 · 里程碑阶段推进条与验收台账（Milestones Phase Strip）
     ======================================================================== */
  const MILESTONES_DATA = [
    {
      id: 'M01', title: '工作区初始化与只读预检', status: '已验收', stateKey: 'accepted',
      baselineSha: 'a000002000000000000000000000000000000000',
      passedCount: 2, totalCount: 2, acceptanceResult: 'verified',
      acceptanceText: '已核对关联工单与目标分支提交', targetBranch: 'main',
      commits: ['a000002000000000000000000000000000000000'],
      remaining: '无剩余事项',
      evidenceItems: [
        { state: 'verified', title: '空目录与仓库态只读探测', detail: '目录浏览保持零写入，仅在显式确认后执行初始化。' },
      ],
      tasks: [
        { id: 'T-demo-1', title: '工作区状态探测与初始化引导', status: 'done', label: '已完成' },
        { id: 'T-demo-2', title: '多项目切换与最近项目列表', status: 'done', label: '已完成' },
      ],
    },
    {
      id: 'M02', title: '独立工作树执行与审批收件箱', status: '已验收', stateKey: 'accepted',
      lockedBaseline: true,
      baselineSha: 'a000003000000000000000000000000000000000',
      passedCount: 3, totalCount: 3, acceptanceResult: 'verified',
      acceptanceText: '示例基线已锁定 · 提交在 main 可达', targetBranch: 'main',
      commits: ['a000003000000000000000000000000000000000'],
      remaining: '无剩余事项',
      evidenceItems: [
        { state: 'verified', title: '隔离工作树与审批门禁演示数据', detail: '全部演示项均为虚构样例，用于展示阶段条、审批收件箱与验收证据状态。' },
      ],
      tasks: [
        { id: 'T-demo-3', title: '独立工作树隔离与任务状态流转', status: 'done', label: '已完成' },
        { id: 'T-demo-4', title: '审批与提问分列及幂等确认', status: 'done', label: '已完成' },
      ],
    },
    {
      id: 'M03', title: '独立质量审查与原子发布编排', status: '进行中', stateKey: 'active',
      currentPriority: true,
      baselineSha: null,
      passedCount: 1, totalCount: 2, acceptanceResult: 'tasks-not-done',
      acceptanceText: '进行中 · 尚未锁定里程碑合入提交', targetBranch: 'main',
      commits: [],
      remaining: '补齐目标分支绑定核验与回归证据。',
      evidenceItems: [
        { state: 'verified', title: '独立只读审查与发布日志基础', detail: '示例数据：已完成状态流转单测。' },
        { state: 'unknown', title: '端到端发布回执', detail: '未知 · 尚未登记正式发布回执，当前不折算完成度。' },
      ],
      tasks: [
        { id: 'T-demo-5', title: '两阶段发布与恢复日志校验', status: 'running', label: '运行中' },
        { id: 'T-demo-6', title: '交付策略与受保护路径门禁', status: 'review', label: '待验收' },
      ],
    },
    {
      id: 'M04', title: '发行打包与公开合规核验', status: '待开始', stateKey: 'pending',
      baselineSha: null,
      passedCount: null, totalCount: null, acceptanceResult: 'plan',
      acceptanceText: '未知 · 尚未登记结构化验收记录', targetBranch: 'main',
      commits: [],
      remaining: '待前序里程碑收口后执行便携包构建与发布核验。',
      evidenceItems: [
        { state: 'unknown', title: '发行包与最终发布审计记录', detail: '未知 · 阶段尚未开始，不伪造完成度。' },
      ],
      tasks: [],
    },
  ]

  let selectedMilestoneId = 'M02'
  let msScenario = 'real' // 'real' | 'missing'

  function renderMilestones() {
    const strip = $('#ms-phase-strip')
    strip.replaceChildren()

    for (const ms of MILESTONES_DATA) {
      const selected = ms.id === selectedMilestoneId
      const seg = el('button', 'gov-phase-seg')
      seg.type = 'button'
      seg.setAttribute('role', 'tab')
      seg.setAttribute('aria-selected', String(selected))
      seg.tabIndex = selected ? 0 : -1
      seg.dataset.msId = ms.id
      seg.dataset.msState = ms.stateKey

      const head = el('span', 'gov-phase-seg__head')
      head.append(el('span', 'gov-phase-seg__id', ms.id))
      const icWrap = el('span', 'gov-phase-seg__icon')
      icWrap.append(icon(
        ms.lockedBaseline ? 'lock' : ms.stateKey === 'accepted' ? 'check-circle' : ms.stateKey === 'active' ? 'play' : 'circle-dashed',
        'xs'
      ))
      head.append(icWrap)

      const stateLabel = el('span', 'gov-phase-seg__state', ms.lockedBaseline ? '基线锁定' : ms.currentPriority ? '进行中 · 优先' : ms.status)
      seg.append(head, stateLabel)

      seg.addEventListener('click', () => {
        selectedMilestoneId = ms.id
        renderMilestones()
      })
      strip.append(seg)
    }

    const ms = MILESTONES_DATA.find(m => m.id === selectedMilestoneId) || MILESTONES_DATA[8]
    const simulateMissing = msScenario === 'missing' && (ms.id === 'M09' || ms.id === 'M10')

    $('#ms-overview-title').textContent = msScenario === 'missing'
      ? '缺失证据演练态 · 无法核验 Git 或缺失回执时一律标「未知」'
      : '首版功能基线 M09 已锁定 · 当前优先 M10'

    const card = $('#ms-detail-card')
    card.replaceChildren()
    card.dataset.id = ms.id
    card.dataset.status = ms.status

    // 详情头
    const head = el('header', 'gov-ms-detail__head')
    const titleBox = el('div', 'gov-ms-detail__title')
    titleBox.append(
      el('span', 'ao-tag', ms.id),
      el('h3', 'ao-text-page', ms.title),
      statusPill(
        ms.stateKey === 'accepted' ? 'done' : ms.stateKey === 'active' ? 'running' : 'queued',
        ms.status
      )
    )
    if (ms.lockedBaseline && !simulateMissing) {
      const lockTag = el('span', 'ao-tag')
      lockTag.dataset.tone = 'accent'
      lockTag.dataset.font = 'sans'
      lockTag.append(icon('lock', 'xs'), '首版功能基线已锁定')
      titleBox.append(lockTag)
    }
    if (ms.currentPriority) {
      const curTag = el('span', 'ao-tag', '当前优先阶段')
      curTag.dataset.tone = 'amber'
      curTag.dataset.font = 'sans'
      titleBox.append(curTag)
    }

    const verifyPill = el('span', 'ao-tag')
    verifyPill.dataset.font = 'sans'
    if (simulateMissing) {
      verifyPill.dataset.tone = 'amber'
      verifyPill.append(icon('help-circle', 'xs'), '未知 · 目标分支暂不可达（commits-unreachable）')
    } else if (ms.acceptanceResult === 'verified') {
      verifyPill.dataset.tone = 'accent'
      verifyPill.append(icon('shield-check', 'xs'), ms.acceptanceText)
    } else {
      verifyPill.append(icon('help-circle', 'xs'), ms.acceptanceText)
    }
    head.append(titleBox, verifyPill)
    card.append(head)

    // 4 项核心核验指标卡
    const facts = el('div', 'gov-ms-facts')
    const makeFact = (label, contentNode, unknown = false, subText = '') => {
      const box = el('div', 'gov-ms-fact')
      if (unknown) box.dataset.unknown = 'true'
      box.append(el('span', 'gov-ms-fact__label', label))
      const val = el('div', 'gov-ms-fact__val')
      if (typeof contentNode === 'string') val.textContent = contentNode
      else val.append(contentNode)
      box.append(val)
      if (subText) box.append(el('span', 'ao-text-meta', subText))
      return box
    }

    // 1. 基线 SHA
    if (!simulateMissing && ms.baselineSha) {
      const shaWrap = document.createDocumentFragment()
      const shortSha = ms.baselineSha.slice(0, 7)
      shaWrap.append(el('code', null, shortSha))
      const copySha = el('button', 'ao-btn ao-btn--ghost')
      copySha.type = 'button'
      copySha.dataset.size = 'xs'
      copySha.title = `复制完整 40 位 SHA：${ms.baselineSha}`
      copySha.append(icon('copy', 'xs'), '复制')
      copySha.addEventListener('click', () => copyWithFeedback(copySha, ms.baselineSha, `已复制完整 40 位 SHA (${shortSha})`))
      shaWrap.append(copySha)
      facts.append(makeFact('基线 / 锁定提交 SHA', shaWrap, false, `目标分支 ${ms.targetBranch}`))
    } else {
      const unk = document.createDocumentFragment()
      unk.append(icon('help-circle', 'xs'), el('span', null, '未知'))
      facts.append(makeFact('基线 / 锁定提交 SHA', unk, true, simulateMissing ? 'Git 目标分支暂不可核验' : '尚未锁定合入基线'))
    }

    // 2. 通过项 / 总数
    if (!simulateMissing && ms.passedCount != null && ms.totalCount != null) {
      facts.append(makeFact(
        '关联工单通过项 / 总数',
        el('span', 'ao-num', `${ms.passedCount} / ${ms.totalCount}`),
        false,
        ms.passedCount === ms.totalCount ? '全部登记工单已通过验收' : `仍有 ${ms.totalCount - ms.passedCount} 项未收口`
      ))
    } else {
      const unk = document.createDocumentFragment()
      unk.append(icon('help-circle', 'xs'), el('span', null, '未知'))
      facts.append(makeFact('关联工单通过项 / 总数', unk, true, '缺少结构化清单，不伪造完成度'))
    }

    // 3. 提交核验
    if (!simulateMissing && ms.commits.length) {
      facts.append(makeFact(
        '目标分支提交核验',
        el('span', 'ao-num', `${ms.commits.length} / ${ms.commits.length} 可达`),
        false,
        `已核对 ${ms.targetBranch} 祖先链`
      ))
    } else {
      const unk = document.createDocumentFragment()
      unk.append(icon('help-circle', 'xs'), el('span', null, '未知'))
      facts.append(makeFact('目标分支提交核验', unk, true, simulateMissing ? '无法确认提交是否落入主干' : '尚无已登记的验收提交'))
    }

    // 4. 下一步 / 剩余事项
    facts.append(makeFact('剩余事项 / 下一步', el('span', 'ao-text-body', ms.remaining), false))
    card.append(facts)

    // 下方双栏：左侧实测与审计证据 + 提交列表；右侧关联工单
    const bodyGrid = el('div', 'gov-ms-evidence-grid')

    const leftCol = el('section', 'gov-ms-section')
    leftCol.append(el('h4', 'ao-text-card', '实测与审计证据条目'))
    const evList = el('div', 'gov-evidence-list')

    const evEntries = simulateMissing
      ? [
          {
            state: 'unknown',
            title: 'Git 目标分支提交核验缺失',
            detail: '未知 · 当前模拟目标分支不可达（target-unavailable / commits-unreachable），看板不会将本阶段标记为已核验，也不估算百分比。',
          },
          ...ms.evidenceItems.slice(0, 1),
          {
            state: 'unknown',
            title: '外部独立审计回执缺失',
            detail: '未知 · 未检测到对应 SHA 的独立只读发布审计记录。',
          },
        ]
      : ms.evidenceItems

    for (const ev of evEntries) {
      const row = el('div', 'gov-evidence-row')
      row.dataset.evidenceState = ev.state
      const icName = ev.state === 'verified' ? 'check-circle' : ev.state === 'partial' ? 'clock' : 'help-circle'
      const copy = el('div', 'gov-evidence-row__copy')
      const top = el('div', 'gov-evidence-row__top')
      top.append(el('strong', 'ao-text-card', ev.title))
      const stTag = el('span', 'ao-tag', ev.state === 'verified' ? '已实测核验' : ev.state === 'partial' ? '推进中' : '未知')
      stTag.dataset.font = 'sans'
      if (ev.state === 'verified') stTag.dataset.tone = 'accent'
      top.append(stTag)
      copy.append(top, el('p', 'ao-text-meta', ev.detail))
      row.append(icon(icName, 'sm'), copy)
      evList.append(row)
    }
    leftCol.append(evList)

    if (!simulateMissing && ms.commits.length) {
      leftCol.append(el('h4', 'ao-text-card', '已登记合入提交（点击复制完整 40 位 SHA）'))
      const shaList = el('div', 'gov-sha-list')
      for (const fullSha of ms.commits) {
        const shortSha = fullSha.slice(0, 7)
        const chip = el('button', 'gov-sha-chip')
        chip.type = 'button'
        chip.title = `复制完整 SHA：${fullSha}`
        chip.append(icon('git-commit', 'xs'), el('span', null, shortSha), icon('copy', 'xs'))
        chip.addEventListener('click', () => copyWithFeedback(chip, fullSha, `已复制提交 ${shortSha} 的完整 40 位 SHA`))
        shaList.append(chip)
      }
      leftCol.append(shaList)
    }

    const rightCol = el('section', 'gov-ms-section')
    rightCol.append(el('h4', 'ao-text-card', `关联工单（${ms.tasks.length || '未登记'}）`))
    if (ms.tasks.length) {
      const taskList = el('div', 'gov-task-chips')
      for (const t of ms.tasks) {
        const row = el('div', 'gov-ms-task milestone-task')
        row.dataset.taskId = t.id
        const left = el('div', 'gov-ms-task__left')
        left.append(el('code', null, t.id), el('span', 'gov-ms-task__title', t.title))
        row.append(left, statusPill(t.status, t.label))
        taskList.append(row)
      }
      rightCol.append(taskList)
    } else {
      const unkBox = el('div', 'gov-evidence-row')
      unkBox.dataset.evidenceState = 'unknown'
      const copy = el('div', 'gov-evidence-row__copy')
      copy.append(
        el('strong', 'ao-text-card', '未知 · 尚未登记关联工单'),
        el('p', 'ao-text-meta', 'M04 处于待开始状态，任务库中尚无归属该阶段的正式工单。')
      )
      unkBox.append(icon('help-circle', 'sm'), copy)
      rightCol.append(unkBox)
    }

    bodyGrid.append(leftCol, rightCol)
    card.append(bodyGrid)
  }

  /* ========================================================================
     SECTION 4 · 模型额度与成本治理卡（Quota & Cost Budget Governance）
     ======================================================================== */
  const QUOTA_SCENARIOS = {
    safe: {
      topStatusKey: 'done',
      topStatusText: '充裕 · 订阅窗口与日预算均在安全区间',
      costEnforcementTag: '正常放行',
      costEnforcementTone: 'accent',
      codex: {
        cardLevel: 'safe',
        badgeStatus: 'done',
        badgeText: '额度充裕',
        fiveHour: { pct: 34, level: 'safe', stateText: '正常（剩余 66%）', resetText: '3h 42m 后重置 · 03:24' },
        weekly: { pct: 22, level: 'safe', stateText: '正常（剩余 78%）', resetText: '4d 18h 后重置 · 周一 08:00' },
        blockedRun: null,
      },
      dshCost: {
        cardLevel: 'safe',
        badgeStatus: 'done',
        badgeText: '正常放行',
        daySpent: 18.4,
        dayLimit: 120.0,
        dayPct: 15,
        dayLevel: 'safe',
        dayStateText: '正常 · 远低于 80% 软告警线（¥96.00）',
        taskSpent: 4.2,
        taskLimit: 30.0,
        taskPct: 14,
        taskLevel: 'safe',
        taskStateText: '正常 · 单工单剩余 ¥25.80',
        hardStopped: false,
        coverage: { runs: 6, measured: 5, unreported: 1, unmeasured: 0, activeUnmeasured: 0 },
        accounts: [
          { source: 'dsh', scope: '原生会话 S-84a2', amount: '12.80 CNY', reports: '14 / 0' },
          { source: 'dsh', scope: '执行 R-64b0c9', amount: '5.60 CNY', reports: '6 / 1' },
        ],
      },
    },
    warn: {
      topStatusKey: 'approval',
      topStatusText: '警戒 · 已触发低额提醒与 80% 软告警线',
      costEnforcementTag: '软告警 · 接近上限',
      costEnforcementTone: 'amber',
      codex: {
        cardLevel: 'warn',
        badgeStatus: 'approval',
        badgeText: '已触发低额提醒',
        fiveHour: { pct: 82, level: 'warn', stateText: '预警 · 剩余 18%（已触达 ≤20% 提醒线）', resetText: '2h 14m 后重置 · 01:56' },
        weekly: { pct: 64, level: 'safe', stateText: '正常（剩余 36%）', resetText: '3d 14h 后重置 · 周一 08:00' },
        blockedRun: null,
      },
      dshCost: {
        cardLevel: 'warn',
        badgeStatus: 'approval',
        badgeText: '软告警 · 允许继续派发',
        daySpent: 98.6,
        dayLimit: 120.0,
        dayPct: 82,
        dayLevel: 'warn',
        dayStateText: '软告警 · 已超 80% 预警线（¥96.00），剩余 ¥21.40',
        taskSpent: 24.8,
        taskLimit: 30.0,
        taskPct: 83,
        taskLevel: 'warn',
        taskStateText: '软告警 · 单工单 T-demo-17 剩余 ¥5.20',
        hardStopped: false,
        coverage: { runs: 9, measured: 7, unreported: 1, unmeasured: 1, activeUnmeasured: 0 },
        accounts: [
          { source: 'dsh', scope: '原生会话 S-84a2', amount: '64.20 CNY', reports: '38 / 2' },
          { source: 'dsh', scope: '执行 R-42c8b1', amount: '34.40 CNY', reports: '19 / 0' },
        ],
      },
    },
    exhausted: {
      topStatusKey: 'failed',
      topStatusText: '耗尽阻塞 · Codex 5h 已用尽 · DSH 触发新派发硬截断',
      costEnforcementTag: '硬截断 · 阻止新派发',
      costEnforcementTone: 'amber',
      codex: {
        cardLevel: 'exhausted',
        badgeStatus: 'quota',
        badgeText: '额度耗尽 · 已阻塞',
        fiveHour: { pct: 100, level: 'exhausted', stateText: '已耗尽（quota_blocked）· 停止同账号新派发', resetText: '1h 48m 后重置 · 01:30' },
        weekly: { pct: 91, level: 'exhausted', stateText: '临界（剩余 9%）', resetText: '2d 08h 后重置 · 周一 08:00' },
        blockedRun: {
          taskId: 'T-demo-22',
          runId: 'R-9d68a1',
          reason: 'Codex 账号 5h 窗口已用 100%，核心已将运行标记为 quota_blocked。工作树改动已完整保留，等待人工决策。',
        },
      },
      dshCost: {
        cardLevel: 'exhausted',
        badgeStatus: 'failed',
        badgeText: '硬截断 · 阻止后续派发',
        daySpent: 121.4,
        dayLimit: 120.0,
        dayPct: 100,
        dayLevel: 'exhausted',
        dayStateText: '已超日上限（¥121.40 / ¥120.00）· 后续新派发已阻断',
        taskSpent: 30.0,
        taskLimit: 30.0,
        taskPct: 100,
        taskLevel: 'exhausted',
        taskStateText: '单工单已达上限（¥30.00 / ¥30.00）· 暂停续派',
        hardStopped: true,
        coverage: { runs: 12, measured: 10, unreported: 1, unmeasured: 1, activeUnmeasured: 1 },
        accounts: [
          { source: 'dsh', scope: '原生会话 S-84a2', amount: '78.90 CNY', reports: '51 / 3' },
          { source: 'dsh', scope: '执行 R-42c8b1', amount: '42.50 CNY', reports: '26 / 1' },
        ],
      },
    },
  }

  let quotaScenario = 'warn' // 'safe' | 'warn' | 'exhausted'

  function renderQuotaAndCost() {
    const s = QUOTA_SCENARIOS[quotaScenario]

    const topSt = $('#quota-top-status')
    topSt.dataset.status = s.topStatusKey
    $('#quota-top-status-text').textContent = s.topStatusText

    const enforceTag = $('#cost-enforcement-tag')
    enforceTag.textContent = s.costEnforcementTag
    enforceTag.dataset.tone = s.costEnforcementTone

    /* -------- 左栏：订阅窗口额度 -------- */
    const subHost = $('#subscription-quota-list')
    subHost.replaceChildren()

    // 卡片 1：Codex CLI（5h + 7d 窗口）
    const codexCard = el('article', 'gov-meter-card')
    codexCard.dataset.level = s.codex.cardLevel

    const cHead = el('header', 'gov-meter-card__head')
    const cTitle = el('div', 'gov-meter-card__title')
    cTitle.append(icon('terminal'), el('strong', 'ao-text-card', 'Codex CLI'), el('span', 'ao-tag', 'codex · gpt-6.2'))
    cHead.append(cTitle, statusPill(s.codex.badgeStatus, s.codex.badgeText))
    codexCard.append(cHead)

    const buildWindowRow = (title, win, ariaName) => {
      const row = el('div', 'gov-window-item')
      const wHead = el('div', 'gov-window-item__head')
      const val = el('span', 'gov-window-item__val', `${win.pct}%`)
      val.dataset.level = win.level
      wHead.append(el('strong', 'ao-text-body', title), val)

      const barWrap = el('div', 'gov-bar-wrap')
      barWrap.append(
        nativeProgress(win.pct, 100, win.level, ariaName, `已用 ${win.pct}%，${win.stateText}`),
        (() => {
          const tick = el('span', 'gov-bar-threshold')
          tick.dataset.threshold = '80'
          tick.title = '低额提醒线（已用 80% / 剩余 20%）'
          return tick
        })()
      )

      const wFoot = el('div', 'gov-window-item__foot ao-text-meta')
      wFoot.append(el('span', null, win.stateText), el('span', 'ao-mono ao-num', win.resetText))
      row.append(wHead, barWrap, wFoot)
      return row
    }

    codexCard.append(
      buildWindowRow('5 小时窗口（primary · 5h）', s.codex.fiveHour, 'Codex 5 小时额度窗口'),
      buildWindowRow('周窗口（secondary · 7d）', s.codex.weekly, 'Codex 周额度窗口')
    )

    if (s.codex.blockedRun) {
      const callout = el('div', 'gov-blocked-callout')
      callout.setAttribute('role', 'alert')
      const bHead = el('div', 'gov-blocked-callout__head')
      bHead.append(
        icon('alert-octagon', 'xs'),
        el('strong', 'ao-text-card', `受阻运行：${s.codex.blockedRun.taskId} / ${s.codex.blockedRun.runId}`)
      )
      const bActs = el('div', 'gov-action-group')
      const relayBtn = el('button', 'ao-btn ao-btn--primary')
      relayBtn.type = 'button'
      relayBtn.dataset.size = 'sm'
      relayBtn.append(icon('rotate-ccw', 'xs'), '换配置接力')
      relayBtn.addEventListener('click', () => showToast(`已打开 ${s.codex.blockedRun.taskId} 换配置接力抽屉（示例）`))

      const pauseBtn = el('button', 'ao-btn')
      pauseBtn.type = 'button'
      pauseBtn.dataset.size = 'sm'
      pauseBtn.append(icon('pause', 'xs'), '暂停等待额度重置')
      pauseBtn.addEventListener('click', () => showToast(`已暂停 ${s.codex.blockedRun.taskId}，等待 01:30 窗口重置`))
      bActs.append(relayBtn, pauseBtn)

      callout.append(bHead, el('p', 'ao-text-meta', s.codex.blockedRun.reason), bActs)
      codexCard.append(callout)
    }

    subHost.append(codexCard)

    // 卡片 2：OpenCodex（始终演示缺失遥测 -> 显式标「未知」，绝不折算工单耗时）
    const unkCard = el('article', 'gov-meter-card')
    unkCard.dataset.level = 'unknown'

    const uHead = el('header', 'gov-meter-card__head')
    const uTitle = el('div', 'gov-meter-card__title')
    uTitle.append(icon('cpu'), el('strong', 'ao-text-card', 'OpenCodex / Gemini CLI'), el('span', 'ao-tag', '无实报窗口'))
    uHead.append(uTitle, statusPill('cancelled', '遥测未知'))

    const uRow = el('div', 'gov-window-item')
    const uRowHead = el('div', 'gov-window-item__head')
    const uVal = el('span', 'gov-window-item__val', '—')
    uVal.dataset.level = 'unknown'
    uRowHead.append(el('strong', 'ao-text-body', '订阅窗口额度'), uVal)

    const uTrack = el('div', 'gov-bar-unknown')
    uTrack.setAttribute('role', 'progressbar')
    uTrack.setAttribute('aria-valuetext', '未知：Harness 未上报额度窗口')

    const uFoot = el('div', 'gov-window-item__foot ao-text-meta')
    const uReason = el('span', 'ao-quota__state')
    uReason.append(icon('help-circle', 'xs'), '未知 · Harness 未上报额度窗口（不显示 0%）')
    uFoot.append(uReason, el('span', 'ao-mono', '重置时间：未知'))

    uRow.append(uRowHead, uTrack, uFoot)

    const noConvertNote = el('p', 'ao-text-meta', '已记录工单累计耗时 42 分：耗时仅供进度参考，系统绝不把工单耗时折算成模型额度或百分比。')
    unkCard.append(uHead, uRow, noConvertNote)
    subHost.append(unkCard)

    /* -------- 右栏：按量成本预算（cost.budget.state） -------- */
    const costHost = $('#cost-budget-panel')
    costHost.replaceChildren()
    const dsh = s.dshCost

    const costCard = el('article', 'gov-meter-card')
    costCard.dataset.level = dsh.cardLevel

    const dHead = el('header', 'gov-meter-card__head')
    const dTitle = el('div', 'gov-meter-card__title')
    dTitle.append(icon('gauge'), el('strong', 'ao-text-card', 'DSH / DeepSeek 按量预算'), el('span', 'ao-tag', 'CNY · Asia/Shanghai'))
    dHead.append(dTitle, statusPill(dsh.badgeStatus, dsh.badgeText))
    costCard.append(dHead)

    // 自然日预算条
    const dayRow = el('div', 'gov-window-item')
    const dayHead = el('div', 'gov-window-item__head')
    const dayVal = el('span', 'gov-window-item__val', `¥${dsh.daySpent.toFixed(2)} / ¥${dsh.dayLimit.toFixed(2)}`)
    dayVal.dataset.level = dsh.dayLevel
    dayHead.append(el('strong', 'ao-text-body', '项目自然日预算（2026-12-06）'), dayVal)

    const dayBarWrap = el('div', 'gov-bar-wrap')
    const dayTick = el('span', 'gov-bar-threshold')
    dayTick.dataset.threshold = '80'
    dayTick.title = '软告警线 80%（¥96.00）'
    dayBarWrap.append(
      nativeProgress(dsh.dayPct, 100, dsh.dayLevel, 'DSH 项目自然日预算', dsh.dayStateText),
      dayTick
    )
    const dayFoot = el('div', 'gov-window-item__foot ao-text-meta')
    const dayRem = Math.max(0, dsh.dayLimit - dsh.daySpent)
    dayFoot.append(el('span', null, dsh.dayStateText), el('span', 'ao-mono ao-num', `当日剩余 ¥${dayRem.toFixed(2)}`))
    dayRow.append(dayHead, dayBarWrap, dayFoot)

    // 单工单预算条
    const taskRow = el('div', 'gov-window-item')
    const taskHead = el('div', 'gov-window-item__head')
    const taskVal = el('span', 'gov-window-item__val', `¥${dsh.taskSpent.toFixed(2)} / ¥${dsh.taskLimit.toFixed(2)}`)
    taskVal.dataset.level = dsh.taskLevel
    taskHead.append(el('strong', 'ao-text-body', '单工单限额（T-demo-17）'), taskVal)

    const taskBarWrap = el('div', 'gov-bar-wrap')
    const taskTick = el('span', 'gov-bar-threshold')
    taskTick.dataset.threshold = '80'
    taskTick.title = '单工单软告警线 80%（¥24.00）'
    taskBarWrap.append(
      nativeProgress(dsh.taskPct, 100, dsh.taskLevel, '单工单成本限额', dsh.taskStateText),
      taskTick
    )
    const taskFoot = el('div', 'gov-window-item__foot ao-text-meta')
    taskFoot.append(el('span', null, dsh.taskStateText), el('span', 'ao-mono ao-num', `已用 ${dsh.taskPct}%`))
    taskRow.append(taskHead, taskBarWrap, taskFoot)

    costCard.append(dayRow, taskRow)

    if (dsh.hardStopped) {
      const stopBox = el('div', 'gov-blocked-callout')
      stopBox.setAttribute('role', 'alert')
      const stHead = el('div', 'gov-blocked-callout__head')
      stHead.append(icon('alert-octagon', 'xs'), el('strong', 'ao-text-card', '已触发硬截断：阻止后续新派发（daily_limit）'))
      stopBox.append(
        stHead,
        el('p', 'ao-text-meta', '费用治理仅阻止后续派发，不声称能在阈值处硬截正在执行的 Worker。当前仍有 1 个在途 Run，其费用报告到达后将计入当日台账。')
      )
      costCard.append(stopBox)
    }

    costHost.append(costCard)

    // 计量覆盖度与未解决证据（严格对照 cost.budget.state.coverage & issues）
    const cov = dsh.coverage
    const covRow = el('div', 'gov-coverage-row')
    const addCovTag = text => {
      const t = el('span', 'ao-tag', text)
      t.dataset.font = 'sans'
      covRow.append(t)
    }
    addCovTag(`执行 ${cov.runs} 次`)
    addCovTag(`已有费用证据 ${cov.measured}`)
    addCovTag(`未报告 ${cov.unreported}`)
    addCovTag(`无法计量 ${cov.unmeasured}`)
    addCovTag(`在途无法计量 ${cov.activeUnmeasured}`)
    costHost.append(covRow)

    const issueBox = el('div', 'gov-issue-note')
    issueBox.append(
      icon('help-circle', 'xs'),
      el('span', null, `存在 ${cov.unreported} 笔未报告费用（unreported_usage）：缺失账单在台账中保持「未知」，绝不以 ¥0.00 或执行时长折算补齐。`)
    )
    costHost.append(issueBox)

    // 累计来源表（accounts）
    const table = el('table', 'gov-accounts-table')
    table.setAttribute('aria-label', '按量费用累计来源台账')
    const thead = el('thead')
    const hTr = el('tr')
    hTr.append(
      el('th', null, '费用来源'),
      el('th', null, '归属范围'),
      el('th', 'gov-num-cell', '累计金额'),
      el('th', 'gov-num-cell', '报告 / 重复')
    )
    thead.append(hTr)

    const tbody = el('tbody')
    for (const acc of dsh.accounts) {
      const tr = el('tr')
      tr.append(
        el('td', 'ao-mono', acc.source),
        el('td', null, acc.scope),
        el('td', 'gov-num-cell', acc.amount),
        el('td', 'gov-num-cell', acc.reports)
      )
      tbody.append(tr)
    }
    table.append(thead, tbody)
    costHost.append(table)
  }

  /* ========================================================================
     初始化与事件绑定
     ======================================================================== */
  document.addEventListener('DOMContentLoaded', () => {
    hydrateIcons()

    // 主题与 URL 参数初始化（共享 ao-ref-theme，支持 ?theme=dark&motion=reduce）
    const params = new URLSearchParams(location.search)
    let savedTheme = 'light'
    try {
      savedTheme = localStorage.getItem('ao-ref-theme') ||
        (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    } catch {}
    setTheme(params.get('theme') || savedTheme)

    for (const b of $$('[data-theme-value]')) {
      b.addEventListener('click', () => setTheme(b.dataset.themeValue))
    }

    const motionBtn = $('#motion-toggle')
    const setMotionReduce = on => {
      motionBtn.setAttribute('aria-pressed', String(on))
      if (on) document.documentElement.dataset.motion = 'reduce'
      else delete document.documentElement.dataset.motion
    }
    motionBtn.addEventListener('click', () => {
      setMotionReduce(motionBtn.getAttribute('aria-pressed') !== 'true')
    })
    if (params.get('motion') === 'reduce') setMotionReduce(true)

    // 窗口失焦或隐藏时暂停循环动画（规范 7.3）
    document.addEventListener('visibilitychange', () => {
      document.documentElement.toggleAttribute('data-idle', document.hidden)
    })

    // -------- Section 1 绑定：审批与提问收件箱 --------
    renderInbox()

    for (const btn of $$('[data-inbox-scenario]')) {
      btn.addEventListener('click', () => {
        inboxScenario = btn.dataset.inboxScenario
        pendingConfirm = null
        for (const b of $$('[data-inbox-scenario]')) b.setAttribute('aria-checked', String(b === btn))
        renderInbox()
      })
    }

    $('#inbox-reset-btn').addEventListener('click', () => {
      inboxItems = INITIAL_INBOX_ITEMS.map(item => ({ ...item }))
      inboxScenario = 'mixed'
      inboxFilter = 'all'
      selectedInboxId = 'req-901'
      pendingConfirm = null
      for (const b of $$('[data-inbox-scenario]')) {
        b.setAttribute('aria-checked', String(b.dataset.inboxScenario === 'mixed'))
      }
      renderInbox()
      showToast('已重置审批与提问收件箱样例数据')
    })

    $('#inbox-calm-restore').addEventListener('click', () => {
      inboxScenario = 'mixed'
      inboxFilter = 'all'
      for (const b of $$('[data-inbox-scenario]')) {
        b.setAttribute('aria-checked', String(b.dataset.inboxScenario === 'mixed'))
      }
      renderInbox()
    })

    $('#inbox-calm-show-history').addEventListener('click', () => {
      inboxScenario = 'mixed'
      inboxFilter = 'terminal'
      for (const b of $$('[data-inbox-scenario]')) {
        b.setAttribute('aria-checked', String(b.dataset.inboxScenario === 'mixed'))
      }
      renderInbox()
    })

    for (const tab of $$('[data-inbox-filter]')) {
      tab.addEventListener('click', () => {
        inboxFilter = tab.dataset.inboxFilter
        pendingConfirm = null
        renderInbox()
      })
    }

    // 收件箱键盘 ↑ / ↓ 遍历 + Esc 取消二次确认
    $('#inbox-list').addEventListener('keydown', e => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const rows = $$('.gov-inbox-row', e.currentTarget)
      const idx = rows.indexOf(document.activeElement)
      if (idx < 0) return
      e.preventDefault()
      const next = rows[(idx + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]
      selectedInboxId = next.dataset.itemId
      pendingConfirm = null
      renderInbox()
      const focused = $(`.gov-inbox-row[data-item-id="${selectedInboxId}"]`, e.currentTarget)
      if (focused) focused.focus()
    })

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && pendingConfirm) {
        e.preventDefault()
        const current = inboxItems.find(i => i.id === selectedInboxId)
        pendingConfirm = null
        renderInboxDetail(current)
        showToast('已取消二次确认，未发送任何决定')
      }
    })

    // -------- Section 2 绑定：Watchdog 实时巡检 --------
    renderWatchdog()

    for (const btn of $$('[data-wd-scenario]')) {
      btn.addEventListener('click', () => {
        wdScenario = btn.dataset.wdScenario
        wdFilter = 'all'
        expandedWdHistory.clear()
        for (const b of $$('[data-wd-scenario]')) b.setAttribute('aria-checked', String(b === btn))
        renderWatchdog()
      })
    }

    $('#wd-refresh-btn').addEventListener('click', () => {
      const now = new Date()
      const ts = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
      $('#wd-last-tick').textContent = `刚刚巡检 ${ts} · 定时器运行中`
      showToast('已刷新 Watchdog 只读诊断快照（未改变任何 Run 状态）')
    })

    // -------- Section 3 绑定：里程碑阶段推进条 --------
    renderMilestones()

    for (const btn of $$('[data-ms-scenario]')) {
      btn.addEventListener('click', () => {
        msScenario = btn.dataset.msScenario
        for (const b of $$('[data-ms-scenario]')) b.setAttribute('aria-checked', String(b === btn))
        renderMilestones()
      })
    }

    $('#ms-phase-strip').addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
      const tabs = $$('.gov-phase-seg', e.currentTarget)
      const idx = tabs.indexOf(document.activeElement)
      if (idx < 0) return
      e.preventDefault()
      let nextIdx = idx
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
      else if (e.key === 'Home') nextIdx = 0
      else if (e.key === 'End') nextIdx = tabs.length - 1
      selectedMilestoneId = tabs[nextIdx].dataset.msId
      renderMilestones()
      const focused = $(`.gov-phase-seg[data-ms-id="${selectedMilestoneId}"]`, e.currentTarget)
      if (focused) focused.focus()
    })

    // -------- Section 4 绑定：额度与成本治理 --------
    renderQuotaAndCost()

    for (const btn of $$('[data-quota-scenario]')) {
      btn.addEventListener('click', () => {
        quotaScenario = btn.dataset.quotaScenario
        for (const b of $$('[data-quota-scenario]')) b.setAttribute('aria-checked', String(b === btn))
        renderQuotaAndCost()
      })
    }
  })
})()
