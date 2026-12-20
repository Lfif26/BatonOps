/* BatonOps · 调度 — M11 视觉参考交互脚本（经典 defer，零依赖，严守 Electron CSP：零 HTML 字符串拼接、零内联样式字符串） */
(() => {
  'use strict'

  const $ = (sel, root = document) => root.querySelector(sel)
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
  const SVG_NS = 'http://www.w3.org/2000/svg'

  const el = (tag, cls, text) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  const svgEl = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
    if (parent) parent.append(n)
    return n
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
    spinner: ['M8 1.75A6.25 6.25 0 1 1 1.75 8'],
    'shield-check': ['M8 1.75l5 2v4c0 3-2.25 5.25-5 6.5-2.75-1.25-5-3.5-5-6.5v-4z', 'M5.75 8l1.5 1.5 3-3'],
    'git-branch': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 5 1.5', 'M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5'],
    'git-merge': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 9 1.5', 'M4.5 5v6M4.5 5c0 3 3 4 5.5 4'],
    terminal: ['r:1.75 2.75 12.5 10.5', 'M4.75 6.25L6.75 8l-2 1.75M8.5 10h3'],
    cpu: ['r:4 4 8 8', 'M6.5 6.5h3v3h-3z', 'M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25'],
    sparkle: ['M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z'],
    users: ['c:6 5.5 2.25', 'M2 13.5c.5-2.25 2-3.5 4-3.5s3.5 1.25 4 3.5', 'M10.5 3.5a2.25 2.25 0 0 1 0 4.25M11.75 10.25c1.25.5 2 1.6 2.25 3.25'],
    eye: ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'c:8 8 2'],
    'eye-check': ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'M6.25 8l1.25 1.25 2.25-2.5'],
    'alert-triangle': ['M8 2.25l6.25 11H1.75z', 'M8 6.5v3M8 11.5v.01'],
    'alert-circle': ['c:8 8 6.25', 'M8 5v3.5M8 10.75v.01'],
    info: ['c:8 8 6.25', 'M8 7.25v4M8 5v.01'],
    'help-circle': ['c:8 8 6.25', 'M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15M8 11v.01'],
    slash: ['M11 3L5 13'],
    copy: ['r:5.25 5.25 8.5 8.5', 'M10.75 5.25V3a.75.75 0 0 0-.75-.75H3a.75.75 0 0 0-.75.75v7c0 .4.35.75.75.75h2.25'],
    search: ['c:7 7 4.5', 'M10.5 10.5L14 14'],
    lock: ['r:3 7 10 7', 'M5 7V5a3 3 0 0 1 6 0v2'],
    layers: ['M8 2l6 3-6 3-6-3z', 'M2 8l6 3 6-3M2 11l6 3 6-3'],
    bell: ['M4 11V7a4 4 0 0 1 8 0v4l1.25 1.5H2.75z', 'M6.5 14h3'],
    window: ['r:1.75 2.75 12.5 10.5', 'M1.75 5.5h12.5'],
    sidebar: ['r:1.75 2.25 12.5 11.5', 'M6 2.25v11.5'],
    moon: ['M13.25 9.5A5.5 5.5 0 1 1 6.5 2.75a4.5 4.5 0 0 0 6.75 6.75z'],
    sun: ['c:8 8 3', 'M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M3.4 12.6l1.05-1.05M11.55 4.45l1.05-1.05'],
    folder: ['M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.5 1.75h5A1.25 1.25 0 0 1 14 6v6.25A1.25 1.25 0 0 1 12.75 13.5h-9.5A1.25 1.25 0 0 1 2 12.25z'],
    'folder-open': ['M2 4.25A1.25 1.25 0 0 1 3.25 3h2.8l1.45 1.75h4.75a1.25 1.25 0 0 1 1.25 1.25v1.25', 'M2 12.25L3.3 7.5a1 1 0 0 1 .96-.75h9.5a.75.75 0 0 1 .73.93l-1.1 4.6a1.25 1.25 0 0 1-1.22.97H3.25A1.25 1.25 0 0 1 2 12.25z'],
    'folder-plus': ['M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.5 1.75h5A1.25 1.25 0 0 1 14 6v6.25A1.25 1.25 0 0 1 12.75 13.5h-9.5A1.25 1.25 0 0 1 2 12.25z', 'M8 7.25v3.5M6.25 9h3.5'],
    compass: ['c:8 8 6.25', 'M10.5 5.5L9 9l-3.5 1.5L7 7z'],
  }

  function icon(name, size) {
    const s = svgEl('svg', {
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      class: 'ao-icon',
    })
    if (size) s.dataset.size = size
    for (const part of ICONS[name] || ICONS['help-circle']) {
      if (part.startsWith('c:')) {
        const [cx, cy, r] = part.slice(2).split(' ')
        svgEl('circle', { cx, cy, r, 'vector-effect': 'non-scaling-stroke' }, s)
      } else if (part.startsWith('r:')) {
        const [x, y, width, height] = part.slice(2).split(' ')
        svgEl('rect', { x, y, width, height, rx: '1.5', 'vector-effect': 'non-scaling-stroke' }, s)
      } else {
        svgEl('path', { d: part, 'vector-effect': 'non-scaling-stroke' }, s)
      }
    }
    return s
  }

  function hydrateIcons(root = document) {
    for (const node of $$('i[data-icon]', root)) {
      const svg = icon(node.dataset.icon, node.dataset.size)
      if (node.hasAttribute('data-spin')) svg.setAttribute('data-spin', '')
      node.replaceWith(svg)
    }
  }

  /* ---------------- Toast 通知 ---------------- */
  function showToast(text, opts = {}) {
    const region = $('#notice')
    const tone = opts.tone || 'success'
    const toast = el('div', 'ao-toast')
    toast.dataset.tone = tone
    toast.append(
      icon(tone === 'danger' ? 'x-circle' : 'check-circle'),
      el('span', 'ao-toast__text', text)
    )
    if (opts.actionLabel && typeof opts.onAction === 'function') {
      const act = el('button', 'ao-btn ao-btn--ghost', opts.actionLabel)
      act.type = 'button'
      act.dataset.size = 'sm'
      act.addEventListener('click', () => {
        opts.onAction()
        toast.remove()
      })
      toast.append(act)
    }
    region.append(toast)
    while (region.childElementCount > 3) region.firstElementChild.remove()
    let timer = setTimeout(() => toast.remove(), 4200)
    toast.addEventListener('pointerenter', () => clearTimeout(timer))
    toast.addEventListener('pointerleave', () => { timer = setTimeout(() => toast.remove(), 3000) })
  }

  function copyWithFeedback(btn, text, label = '已复制到剪贴板') {
    const runFallback = () => showToast(label)
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(runFallback, runFallback)
    } else {
      runFallback()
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

  /* ---------------- 主题与减少动画 ---------------- */
  function setTheme(theme) {
    const root = document.documentElement
    root.setAttribute('data-no-transition', '')
    root.dataset.theme = theme
    requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-no-transition')))
    for (const b of $$('[data-theme-value]')) {
      b.setAttribute('aria-checked', String(b.dataset.themeValue === theme))
    }
    try { localStorage.setItem('ao-ref-theme', theme) } catch {}
  }

  /* ---------------- 数据模型：多项目切换器 ---------------- */
  const INITIAL_PROJECTS = [
    {
      id: 'ao-orchestrator',
      name: 'AO_Orchestrator',
      branch: 'main',
      sha: 'a000001',
      fullPath: 'D:\\projects\\batonops-demo',
      abbrPath: 'D:\\projects\\batonops-demo',
      runs: 3,
      approvals: 2,
      openWindow: true,
      isGit: true,
      lastActive: '刚刚',
    },
    {
      id: 'billing-gateway',
      name: 'billing-gateway',
      branch: 'feat/idempotency',
      sha: 'a000006',
      fullPath: 'D:\\Projects\\fin\\services\\billing-gateway',
      abbrPath: 'D:\\Projects\\…\\billing-gateway',
      runs: 1,
      approvals: 1,
      openWindow: true,
      isGit: true,
      lastActive: '4m 前',
    },
    {
      id: 'design-tokens-kit',
      name: 'design-tokens-kit',
      branch: 'release/v2',
      sha: 'a000007',
      fullPath: 'D:\\Projects\\ui\\design-tokens-kit',
      abbrPath: 'D:\\Projects\\ui\\design-tokens-kit',
      runs: 0,
      approvals: 0,
      openWindow: false,
      isGit: true,
      lastActive: '2h 前',
    },
    {
      id: 'scratch-prototypes',
      name: 'scratch-prototypes',
      branch: '非 Git 目录',
      sha: '—',
      fullPath: 'D:\\workspace\\demo\\Desktop\\scratch-prototypes',
      abbrPath: 'D:\\workspace\\demo\\…\\scratch-prototypes',
      runs: 0,
      approvals: 0,
      openWindow: false,
      isGit: false,
      lastActive: '昨天',
    },
  ]

  let switcherProjects = INITIAL_PROJECTS.map(p => ({ ...p }))
  let activeProjectId = 'ao-orchestrator'
  let switcherMode = 'rich'

  function getActiveProject() {
    return switcherProjects.find(p => p.id === activeProjectId) || switcherProjects[0]
  }

  function renderSwitcher() {
    const list = $('#switcher-project-list')
    const emptyHint = $('#switcher-empty-hint')
    const active = getActiveProject()
    const visible = switcherMode === 'single' ? [active] : switcherProjects

    // 同步顶栏胶囊与工作区底衬
    $('#active-project-name').textContent = active.name
    const branchEl = $('#active-project-branch')
    branchEl.textContent = active.branch
    branchEl.dataset.nongit = String(!active.isGit)
    $('#active-project-alert').hidden = active.approvals === 0

    const topCount = $('#topbar-approval-count')
    topCount.textContent = String(active.approvals)
    topCount.hidden = active.approvals === 0

    $('#preview-metric-name').textContent = active.name
    $('#preview-metric-runs').textContent = String(active.runs)
    $('#preview-metric-approvals').textContent = String(active.approvals)
    $('#preview-metric-branch').textContent = active.isGit ? `${active.branch}@${active.sha}` : '非 Git 目录'
    $('#preview-workspace-path').textContent = active.abbrPath

    $('#switcher-status-project').textContent = `当前项目：${active.name}`
    $('#switcher-status-ref').textContent = active.isGit ? `${active.branch}@${active.sha}` : '未初始化 Git'
    $('#switcher-status-path').textContent = active.abbrPath

    $('#switcher-count').textContent = String(visible.length)
    emptyHint.hidden = visible.length > 1

    list.replaceChildren()
    for (const proj of visible) {
      const isCurrent = proj.id === active.id
      const row = el('div', 'ob-proj-row')
      row.setAttribute('role', 'listitem')
      row.dataset.projectId = proj.id
      row.dataset.current = String(isCurrent)
      row.dataset.nongit = String(!proj.isGit)

      const iconWrap = el('span', 'ob-proj-row__icon')
      iconWrap.append(icon(!proj.isGit ? 'alert-triangle' : isCurrent ? 'folder-open' : 'folder'))

      const info = el('div', 'ob-proj-row__info')
      const top = el('div', 'ob-proj-row__top')
      top.append(el('span', 'ob-proj-row__name', proj.name))

      const branchTag = el('span', 'ao-tag', proj.branch)
      if (!proj.isGit) {
        branchTag.dataset.tone = 'amber'
        branchTag.dataset.font = 'sans'
      }
      top.append(branchTag)

      if (!isCurrent && proj.openWindow) {
        const winTag = el('span', 'ao-tag', '另窗已开')
        winTag.dataset.font = 'sans'
        top.append(winTag)
      }

      const sub = el('div', 'ob-proj-row__sub')
      const pathCode = el('code', 'ob-proj-row__path', proj.abbrPath)
      pathCode.title = proj.fullPath
      sub.append(pathCode)

      const badges = el('span', 'ob-proj-badges')
      if (proj.runs > 0) {
        const runPill = el('span', 'ob-run-pill')
        runPill.append(el('span', 'ob-run-pill__dot'), `运行 ${proj.runs}`)
        badges.append(runPill)
      }
      if (proj.approvals > 0) {
        const appr = el('span', 'ao-count', String(proj.approvals))
        appr.dataset.tone = 'amber'
        appr.title = `${proj.approvals} 条待审批`
        appr.setAttribute('aria-label', `${proj.approvals} 条待审批`)
        badges.append(appr)
      }
      if (proj.runs === 0 && proj.approvals === 0) {
        badges.append(el('span', 'ao-text-meta', proj.isGit ? `空闲 · ${proj.lastActive}` : `未初始化 · ${proj.lastActive}`))
      }
      sub.append(badges)
      info.append(top, sub)

      const actions = el('div', 'ob-proj-row__actions')
      if (isCurrent) {
        const cur = el('span', 'ob-current-mark')
        cur.append(icon('check', 'xs'), '当前')
        const newWin = el('button', 'ao-btn ao-btn--ghost')
        newWin.type = 'button'
        newWin.dataset.size = 'xs'
        newWin.append(icon('window', 'xs'), '新窗')
        newWin.addEventListener('click', () => {
          showToast(`已在新窗口打开 ${proj.name}（独立视角）`)
        })
        actions.append(cur, newWin)
      } else {
        const switchBtn = el('button', 'ao-btn', '切换')
        switchBtn.type = 'button'
        switchBtn.dataset.size = 'xs'
        switchBtn.addEventListener('click', () => {
          activeProjectId = proj.id
          renderSwitcher()
          setPopoverOpen(false, true)
          showToast(`已切换当前窗口至 ${proj.name}`)
        })

        const newWin = el('button', 'ao-btn ao-btn--ghost')
        newWin.type = 'button'
        newWin.dataset.size = 'xs'
        newWin.append(icon('window', 'xs'), '新窗')
        newWin.addEventListener('click', () => {
          proj.openWindow = true
          renderSwitcher()
          showToast(`已在新窗口打开 ${proj.name}`)
        })

        const removeBtn = el('button', 'ao-btn ao-btn--ghost ao-btn--icon')
        removeBtn.type = 'button'
        removeBtn.dataset.size = 'xs'
        removeBtn.setAttribute('aria-label', `仅从列表移出 ${proj.name}`)
        removeBtn.title = '仅移出最近列表（不删除本地文件）'
        removeBtn.append(icon('x', 'xs'))
        removeBtn.addEventListener('click', () => {
          const snapshot = { ...proj }
          const idx = switcherProjects.findIndex(p => p.id === proj.id)
          switcherProjects = switcherProjects.filter(p => p.id !== proj.id)
          renderSwitcher()
          showToast(`已将 ${snapshot.name} 移出列表（本地文件未改动）`, {
            actionLabel: '撤销',
            onAction: () => {
              switcherProjects.splice(Math.min(idx, switcherProjects.length), 0, snapshot)
              renderSwitcher()
            },
          })
        })
        actions.append(switchBtn, newWin, removeBtn)
      }

      row.append(iconWrap, info, actions)
      list.append(row)
    }
  }

  function setPopoverOpen(open, restoreFocus = false) {
    const trigger = $('#project-switcher-trigger')
    const popover = $('#project-switcher-popover')
    trigger.setAttribute('aria-expanded', String(open))
    popover.hidden = !open
    if (!open && restoreFocus) trigger.focus()
  }

  /* ---------------- 数据模型：首次启动新手指引 ---------------- */
  let currentStep = 1
  const visitedSteps = new Set([1])
  let probeScenario = 'ready' // 'ready' | 'empty'
  let probing = false

  const HARNESS_CATALOG = [
    {
      id: 'codex',
      name: 'Codex CLI',
      icon: 'terminal',
      version: 'v0.114.0',
      cmd: 'codex --version',
      binaryPath: 'D:\\workspace\\demo\\.npm-global\\codex.cmd',
      auth: '已登录（本地凭据）',
      capabilities: ['隔离工作树执行', '原生会话接力', '5h 额度上报'],
      hint: '适合担任主控 Supervisor 或高复杂开发 Worker',
      installCmd: 'npm i -g @openai/codex',
      installHint: '如未检测到，请先手动安装 Codex CLI 并在终端执行 codex login，再点击右上角「重新探测」。',
      readyInNormal: true,
    },
    {
      id: 'dsh',
      name: 'DSH / OpenCodex',
      icon: 'cpu',
      version: 'v1.4.2',
      cmd: 'dsh --version',
      binaryPath: 'D:\\workspace\\demo\\.local\\bin\\dsh.exe',
      auth: '本地配置已就绪（deepseek-v4）',
      capabilities: ['异构质量审查', '只读深度审计', '高性价比开发'],
      hint: '适合担任独立质量审查 Review 与常规开发 Worker',
      installCmd: 'winget install OpenCodex.DSH',
      installHint: '安装完成后确认 dsh 已在系统 PATH 中并配置密钥，再点击「重新探测」。',
      readyInNormal: true,
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      icon: 'sparkle',
      version: '未检测到',
      cmd: 'gemini --version',
      binaryPath: 'ENOENT（不在当前 PATH 中）',
      auth: '未探测到可执行文件',
      capabilities: ['长上下文阅读', '方案对比顾问'],
      hint: '可选项：已有其他就绪 Agent 时无需等待安装',
      installCmd: 'npm i -g @google/gemini-cli',
      installHint: '如需启用 Gemini 协作，请先在终端按官方指引手动安装并完成登录，再点击右上角「重新探测」。',
      readyInNormal: false,
    },
  ]

  function renderHarnessCards() {
    const host = $('#harness-card-list')
    host.replaceChildren()

    let readyCount = 0
    for (const item of HARNESS_CATALOG) {
      const isReady = probeScenario === 'ready' && item.readyInNormal
      if (isReady) readyCount++

      const card = el('article', 'ob-harness-card')
      card.dataset.probeState = probing ? 'probing' : isReady ? 'ready' : 'missing'

      const top = el('div', 'ob-harness-card__top')
      const ic = el('span', 'ob-harness-card__icon')
      ic.append(icon(item.icon))

      const titleGroup = el('div', 'ob-harness-card__title-group')
      const nameRow = el('div', 'ob-harness-card__name-row')
      nameRow.append(el('strong', 'ao-text-card', item.name))

      const verTag = el('span', 'ao-tag', probing ? '探测中…' : isReady ? item.version : '未安装')
      nameRow.append(verTag)

      const st = el('span', 'ao-status')
      if (probing) {
        st.dataset.status = 'running'
        st.append(el('span', 'ao-status__dot'), '探测中')
      } else if (isReady) {
        st.dataset.status = 'done'
        st.append(el('span', 'ao-status__dot'), '已就绪')
      } else {
        st.dataset.status = 'cancelled'
        st.append(el('span', 'ao-status__dot'), '未检测到')
      }
      nameRow.append(st)

      const meta = el('div', 'ob-harness-card__meta')
      if (isReady) {
        const pathWrap = el('span')
        pathWrap.append('路径 ', el('code', null, item.binaryPath))
        meta.append(pathWrap, el('span', null, item.auth))
      } else {
        const cmdWrap = el('span')
        cmdWrap.append('只读探测 ', el('code', null, item.cmd), ' → ', el('code', null, 'ENOENT'))
        meta.append(cmdWrap)
      }
      titleGroup.append(nameRow, meta)
      top.append(ic, titleGroup)
      card.append(top)

      if (isReady) {
        const caps = el('div', 'ob-harness-card__caps')
        for (const c of item.capabilities) {
          const t = el('span', 'ao-tag', c)
          t.dataset.font = 'sans'
          caps.append(t)
        }
        caps.append(el('span', 'ao-text-meta', item.hint))
        card.append(caps)
      } else {
        const nextBox = el('div', 'ob-harness-card__next')
        nextBox.append(el('p', 'ao-text-meta', item.installHint))
        const cmdBox = el('div', 'ob-cmd-box')
        cmdBox.append(el('code', null, item.installCmd))
        const cp = el('button', 'ao-btn ao-btn--ghost')
        cp.type = 'button'
        cp.dataset.size = 'xs'
        cp.append(icon('copy', 'xs'), '复制命令')
        cp.addEventListener('click', () => copyWithFeedback(cp, item.installCmd, `已复制 ${item.name} 安装命令`))
        cmdBox.append(cp)
        nextBox.append(cmdBox)
        card.append(nextBox)
      }

      host.append(card)
    }

    const missingCount = HARNESS_CATALOG.length - readyCount
    $('#probe-ready-count').textContent = String(readyCount)
    $('#probe-missing-count').textContent = String(missingCount)
    $('#probe-empty-banner').hidden = readyCount > 0

    const topSt = $('#ob-top-harness-status')
    topSt.dataset.status = readyCount > 0 ? 'done' : 'blocked'
    $('#ob-top-harness-text').textContent = `${readyCount}/${HARNESS_CATALOG.length} Harness 就绪`
    $('#rail-meta-1').textContent = readyCount > 0 ? `${readyCount} / ${HARNESS_CATALOG.length} 个 Harness 已就绪` : '0 个可用 · 请先手动安装'
    $('#ob-status-probe').textContent = `环境探测：${readyCount}/${HARNESS_CATALOG.length} 就绪`
    $('#step1-foot-hint').textContent = readyCount > 0
      ? `已有 ${readyCount} 个本地 Harness 可用，满足主控与审查异构协作`
      : '尚未检测到可用 Harness（仍可先预览后续步骤）'

    syncStepStates()
  }

  /* ---------------- STEP 2 · 角色配置联动 ---------------- */
  const PROFILE_INFO = {
    'codex-high': { short: 'codex · gpt-6.2 · high', harness: 'codex' },
    'codex-medium': { short: 'codex · gpt-6.2 · medium', harness: 'codex' },
    'dsh-v4': { short: 'dsh · deepseek-v4', harness: 'dsh' },
  }

  function updateRoleSummary() {
    const supVal = $('#select-role-supervisor').value
    const wrkVal = $('#select-role-worker').value
    const revVal = $('#select-role-review').value

    $('#orch-tag-supervisor').textContent = PROFILE_INFO[supVal].short
    $('#orch-tag-worker').textContent = PROFILE_INFO[wrkVal].short
    $('#orch-tag-review').textContent = PROFILE_INFO[revVal].short

    // 更新审查卡异构提示
    const revFacts = $('#facts-role-review')
    revFacts.replaceChildren()
    const roTag = el('span', 'ao-tag', '只读审查')
    roTag.dataset.font = 'sans'
    const crossTag = el('span', 'ao-tag')
    crossTag.dataset.font = 'sans'
    if (PROFILE_INFO[revVal].harness !== PROFILE_INFO[wrkVal].harness) {
      crossTag.dataset.tone = 'accent'
      crossTag.textContent = '异构交叉复核'
    } else {
      crossTag.dataset.tone = 'amber'
      crossTag.textContent = '与开发同源 · 建议异构'
    }
    revFacts.append(roTag, crossTag)

    $('#rail-meta-2').textContent = `${PROFILE_INFO[supVal].harness} · ${PROFILE_INFO[wrkVal].harness} · ${PROFILE_INFO[revVal].harness}`
  }

  /* ---------------- STEP 3 · 目录预检 ---------------- */
  const TOOL_DIR_PATH = 'D:\\projects\\batonops-demo'
  const STANDARD_TOOL_DIR = 'C:\\Program Files\\BatonOps'

  const ONBOARDING_FOLDERS = [
    {
      id: 'billing-gateway',
      name: 'billing-gateway',
      path: 'D:\\Projects\\fin\\billing-gateway',
      abbr: 'D:\\Projects\\fin\\billing-gateway',
      validDir: true,
      dirDetail: '可读写目录 · 1,428 个源码文件',
      isGit: true,
      branch: 'main',
      sha: 'a000006',
      gitDetail: '分支 main · HEAD a000006 · 工作区干净',
      hasAo: false,
      aoDetail: '尚未存在 .ao/ · 确认进入工作台后才在本地初始化',
      sameAsTool: false,
    },
    {
      id: 'ao-self',
      name: 'AO_Orchestrator',
      path: TOOL_DIR_PATH,
      abbr: 'D:\\projects\\batonops-demo',
      validDir: true,
      dirDetail: '可读写目录 · 316 个源码文件',
      isGit: true,
      branch: 'main',
      sha: 'a000001',
      gitDetail: '分支 main · HEAD a000001 · 2 处未提交改动（隔离树基于 HEAD 创建）',
      hasAo: true,
      aoDetail: '检测到已有 .ao/ 状态库 · 含 28 条历史工单与既有角色配置，进入后直接接续',
      sameAsTool: true,
    },
    {
      id: 'design-tokens-kit',
      name: 'design-tokens-kit',
      path: 'D:\\Projects\\ui\\design-tokens-kit',
      abbr: 'D:\\Projects\\ui\\design-tokens-kit',
      validDir: true,
      dirDetail: '可读写目录 · 192 个源码文件',
      isGit: true,
      branch: 'release/v2',
      sha: 'a000007',
      gitDetail: '分支 release/v2 · HEAD a000007 · 工作区干净',
      hasAo: true,
      aoDetail: '检测到已有 .ao/ 状态库 · 含 14 条历史工单，保留全部原记录',
      sameAsTool: false,
    },
    {
      id: 'scratch-notes',
      name: 'scratch-notes',
      path: 'D:\\workspace\\demo\\Desktop\\scratch-notes',
      abbr: 'D:\\workspace\\demo\\…\\scratch-notes',
      validDir: true,
      dirDetail: '可读写目录 · 19 个普通文件',
      isGit: false,
      branch: '非 Git 目录',
      sha: '—',
      gitDetail: '未检测到 .git 目录 · 无法为 Worker 创建隔离工作树',
      hasAo: false,
      aoDetail: '待初始化 Git 仓库后，再由工作台按需创建 .ao/',
      sameAsTool: false,
    },
  ]

  const EXTRA_DIALOG_FOLDERS = [
    {
      id: 'realtime-sync-engine',
      name: 'realtime-sync-engine',
      path: 'E:\\Projects\\core\\realtime-sync-engine',
      abbr: 'E:\\Projects\\…\\realtime-sync-engine',
      validDir: true,
      dirDetail: '可读写目录 · 642 个源码文件',
      isGit: true,
      branch: 'develop',
      sha: 'a000008',
      gitDetail: '分支 develop · HEAD a000008 · 工作区干净',
      hasAo: false,
      aoDetail: '尚未存在 .ao/ · 确认进入工作台后才在本地初始化',
      sameAsTool: false,
    },
    {
      id: 'ops-playbook-docs',
      name: 'ops-playbook-docs',
      path: 'D:\\Docs\\ops-playbook-docs',
      abbr: 'D:\\Docs\\ops-playbook-docs',
      validDir: true,
      dirDetail: '可读写目录 · 84 个 Markdown 文档',
      isGit: true,
      branch: 'main',
      sha: 'a000009',
      gitDetail: '分支 main · HEAD a000009 · 工作区干净',
      hasAo: true,
      aoDetail: '检测到已有 .ao/ 状态库 · 含 6 条文档工单',
      sameAsTool: false,
    },
    {
      id: 'draft-specs',
      name: 'draft-specs',
      path: 'D:\\workspace\\demo\\Documents\\draft-specs',
      abbr: 'D:\\workspace\\demo\\…\\draft-specs',
      validDir: true,
      dirDetail: '可读写目录 · 12 个草稿文件',
      isGit: false,
      branch: '非 Git 目录',
      sha: '—',
      gitDetail: '未检测到 .git 目录 · 绝不会自动执行 git init',
      hasAo: false,
      aoDetail: '需先完成 Git 初始化后再进入工作台',
      sameAsTool: false,
    },
  ]

  let selectedFolderId = 'billing-gateway'

  function getSelectedFolder() {
    return ONBOARDING_FOLDERS.find(f => f.id === selectedFolderId) || ONBOARDING_FOLDERS[0]
  }

  function renderStep3() {
    const folder = getSelectedFolder()
    $('#step3-picked-name').textContent = folder.name
    const pathEl = $('#step3-picked-path')
    pathEl.textContent = folder.path
    pathEl.title = folder.path

    // 渲染最近项目快选列表
    const list = $('#step3-recent-list')
    list.replaceChildren()
    for (const item of ONBOARDING_FOLDERS) {
      const checked = item.id === folder.id
      const btn = el('button', 'ob-recent-item')
      btn.type = 'button'
      btn.setAttribute('role', 'radio')
      btn.setAttribute('aria-checked', String(checked))
      btn.tabIndex = checked ? 0 : -1
      btn.dataset.folderId = item.id

      const top = el('div', 'ob-recent-item__top')
      const nameWrap = el('span', 'ob-recent-item__name')
      nameWrap.append(icon(item.isGit ? 'folder' : 'alert-triangle', 'xs'), item.name)
      top.append(nameWrap)

      const tags = el('span', 'ob-recent-item__tags')
      if (item.isGit) {
        tags.append(el('span', 'ao-tag', item.branch))
      } else {
        const ng = el('span', 'ao-tag', '非 Git')
        ng.dataset.tone = 'amber'
        ng.dataset.font = 'sans'
        tags.append(ng)
      }
      if (item.hasAo) {
        const ao = el('span', 'ao-tag', '已有 .ao/')
        ao.dataset.tone = 'accent'
        ao.dataset.font = 'sans'
        tags.append(ao)
      }
      if (item.sameAsTool) {
        const self = el('span', 'ao-tag', '当前工具目录')
        self.dataset.font = 'sans'
        tags.append(self)
      }
      top.append(tags)

      const sub = el('code', 'ob-path-code ao-text-meta', item.path)
      btn.append(top, sub)
      btn.addEventListener('click', () => {
        selectedFolderId = item.id
        $('#onboarding-complete-banner').hidden = true
        renderStep3()
      })
      list.append(btn)
    }

    // 工具目录 vs 目标项目目录对比
    $('#preflight-tool-dir').textContent = folder.sameAsTool ? TOOL_DIR_PATH : STANDARD_TOOL_DIR
    $('#preflight-target-dir').textContent = folder.path
    $('#preflight-same-dir-note').hidden = !folder.sameAsTool

    // 三项只读预检条目
    const checks = [
      {
        title: '目录有效',
        badge: folder.validDir ? '已通过' : '不可访问',
        detail: folder.dirDetail,
        iconName: 'check-circle',
        tone: 'ok',
      },
      {
        title: 'Git 仓库',
        badge: folder.isGit ? '仓库就绪' : '未初始化',
        detail: folder.gitDetail,
        iconName: folder.isGit ? 'git-branch' : 'alert-triangle',
        tone: folder.isGit ? 'ok' : 'warn',
      },
      {
        title: '现有 .ao/ 状态',
        badge: !folder.isGit ? '暂不适用' : folder.hasAo ? '已存在（保留接续）' : '全新项目',
        detail: folder.aoDetail,
        iconName: !folder.isGit ? 'slash' : folder.hasAo ? 'layers' : 'info',
        tone: !folder.isGit ? 'neutral' : folder.hasAo ? 'accent' : 'info',
      },
    ]

    const checkList = $('#preflight-check-list')
    checkList.replaceChildren()
    for (const c of checks) {
      const li = el('li', 'ob-check-row')
      li.dataset.checkTone = c.tone
      const ic = el('span', 'ob-check-row__icon')
      ic.append(icon(c.iconName, 'xs'))
      const copy = el('div', 'ob-check-row__copy')
      const head = el('div', 'ob-check-row__head')
      head.append(el('strong', 'ao-text-card', c.title), el('span', 'ob-check-row__badge', c.badge))
      copy.append(head, el('span', 'ao-text-meta', c.detail))
      li.append(ic, copy)
      checkList.append(li)
    }

    // 非 Git 目录引导卡片
    const nonGitGuide = $('#preflight-nongit-guide')
    nonGitGuide.hidden = folder.isGit
    if (!folder.isGit) {
      $('#nongit-cmd-text').textContent = `cd "${folder.path}" && git init && git add -A && git commit -m "chore: initial commit"`
    }

    // 底部主按钮与状态同步
    const enterBtn = $('#enter-workbench-btn')
    enterBtn.disabled = !folder.isGit
    $('#step3-foot-status').textContent = folder.isGit
      ? `只读预检通过 · 目标 ${folder.name}（${folder.branch}）`
      : '非 Git 目录 · 请先在终端手动初始化 Git 或改选其他仓库'
    $('#rail-meta-3').textContent = folder.isGit
      ? `${folder.name} · Git 就绪`
      : `${folder.name} · 非 Git 需处理`
    $('#ob-status-target').textContent = `目标：${folder.path}`

    syncStepStates()
  }

  /* ---------------- 步骤切换与键盘导航 ---------------- */
  function syncStepStates() {
    const folder = getSelectedFolder()
    const readyCount = probeScenario === 'ready' ? 2 : 0

    for (const li of $$('[data-step-item]')) {
      const num = Number(li.dataset.stepItem)
      let state = 'pending'
      if (num === currentStep) {
        state = (num === 1 && readyCount === 0) || (num === 3 && !folder.isGit) ? 'warn' : 'active'
      } else if (visitedSteps.has(num) || num < currentStep) {
        if (num === 1 && readyCount === 0) state = 'warn'
        else if (num === 3 && !folder.isGit) state = 'warn'
        else state = 'done'
      }
      li.dataset.state = state
    }
  }

  function goToStep(step, focusTab = false) {
    currentStep = Math.max(1, Math.min(3, step))
    visitedSteps.add(currentStep)

    for (let i = 1; i <= 3; i++) {
      const active = i === currentStep
      const tab = $(`#ob-tab-${i}`)
      const panel = $(`#ob-panel-${i}`)
      tab.setAttribute('aria-selected', String(active))
      tab.tabIndex = active ? 0 : -1
      panel.hidden = !active
      if (active && focusTab) tab.focus()
    }

    $('#ob-step-counter').textContent = `步骤 ${currentStep} / 3`
    for (const b of $$('[data-jump-step]')) {
      b.setAttribute('aria-checked', String(Number(b.dataset.jumpStep) === currentStep))
    }
    syncStepStates()
  }

  /* ---------------- 模拟文件夹选择弹窗 ---------------- */
  let folderDialogContext = 'onboarding'
  let dialogReturnFocus = null

  function openFolderDialog(context, triggerEl) {
    folderDialogContext = context
    dialogReturnFocus = triggerEl
    const dlg = $('#folder-picker-dialog')
    const box = $('#dialog-folder-options')
    box.replaceChildren()

    for (const f of EXTRA_DIALOG_FOLDERS) {
      const btn = el('button', 'ob-dialog-folder-btn')
      btn.type = 'button'
      btn.append(icon(f.isGit ? 'folder' : 'alert-triangle'))
      const copy = el('span', 'ob-dialog-folder-btn__copy')
      copy.append(el('strong', 'ao-text-card', f.name), el('code', 'ob-path-code ao-text-meta', f.path))
      const tag = el('span', 'ao-tag', f.isGit ? f.branch : '非 Git')
      if (!f.isGit) {
        tag.dataset.tone = 'amber'
        tag.dataset.font = 'sans'
      }
      btn.append(copy, tag)
      btn.addEventListener('click', () => {
        dlg.close()
        if (folderDialogContext === 'switcher') {
          if (!switcherProjects.some(p => p.id === f.id)) {
            switcherProjects.push({
              id: f.id,
              name: f.name,
              branch: f.branch,
              sha: f.sha,
              fullPath: f.path,
              abbrPath: f.abbr,
              runs: 0,
              approvals: 0,
              openWindow: true,
              isGit: f.isGit,
              lastActive: '刚刚',
            })
          }
          activeProjectId = f.id
          switcherMode = 'rich'
          for (const b of $$('[data-switcher-mode]')) {
            b.setAttribute('aria-checked', String(b.dataset.switcherMode === 'rich'))
          }
          renderSwitcher()
          setPopoverOpen(false)
          showToast(`已添加并切换到 ${f.name}`)
        } else {
          if (!ONBOARDING_FOLDERS.some(x => x.id === f.id)) {
            ONBOARDING_FOLDERS.unshift({ ...f })
          }
          selectedFolderId = f.id
          $('#onboarding-complete-banner').hidden = true
          renderStep3()
          showToast(`已完成 ${f.name} 只读预检`)
        }
      })
      box.append(btn)
    }

    dlg.showModal()
  }

  /* ---------------- 初始化挂载 ---------------- */
  document.addEventListener('DOMContentLoaded', () => {
    hydrateIcons()

    // 主题与 URL 参数初始化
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

    // 窗口不可见时暂停循环动画（规范 7.3）
    document.addEventListener('visibilitychange', () => {
      document.documentElement.toggleAttribute('data-idle', document.hidden)
    })

    // -------- Section 1: 顶部多项目切换器 --------
    renderSwitcher()

    const trigger = $('#project-switcher-trigger')
    const popover = $('#project-switcher-popover')
    trigger.addEventListener('click', () => {
      setPopoverOpen(popover.hidden)
    })

    document.addEventListener('click', e => {
      if (popover.hidden) return
      if (!e.target.closest('.ob-switcher-anchor') && !e.target.closest('#folder-picker-dialog')) {
        setPopoverOpen(false)
      }
    })

    popover.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPopoverOpen(false, true)
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const focusables = $$('button:not(:disabled)', popover)
        const idx = focusables.indexOf(document.activeElement)
        if (idx < 0) return
        e.preventDefault()
        const next = focusables[(idx + (e.key === 'ArrowDown' ? 1 : -1) + focusables.length) % focusables.length]
        next.focus()
      }
    })

    for (const b of $$('[data-switcher-mode]')) {
      b.addEventListener('click', () => {
        switcherMode = b.dataset.switcherMode
        for (const item of $$('[data-switcher-mode]')) {
          item.setAttribute('aria-checked', String(item === b))
        }
        renderSwitcher()
        setPopoverOpen(true)
      })
    }

    $('#switcher-reset-btn').addEventListener('click', () => {
      switcherProjects = INITIAL_PROJECTS.map(p => ({ ...p }))
      activeProjectId = 'ao-orchestrator'
      switcherMode = 'rich'
      for (const b of $$('[data-switcher-mode]')) {
        b.setAttribute('aria-checked', String(b.dataset.switcherMode === 'rich'))
      }
      renderSwitcher()
      setPopoverOpen(true)
      showToast('已重置多项目切换器演示列表')
    })

    $('#switcher-pick-folder').addEventListener('click', e => {
      openFolderDialog('switcher', e.currentTarget)
    })

    $('#switcher-reopen-onboarding').addEventListener('click', () => {
      setPopoverOpen(false)
      goToStep(1, false)
      $('#first-run-onboarding').scrollIntoView({ behavior: document.documentElement.dataset.motion === 'reduce' ? 'auto' : 'smooth' })
      showToast('已重新打开首次启动新手指引')
    })

    $('#topbar-new-window-btn').addEventListener('click', () => {
      showToast(`已为 ${getActiveProject().name} 打开新窗口`)
    })

    // -------- Section 2: 首次启动新手指引 --------
    renderHarnessCards()
    updateRoleSummary()
    renderStep3()

    const initialStep = Number(params.get('step'))
    if (initialStep >= 1 && initialStep <= 3) goToStep(initialStep)

    // 左侧步骤轨道点击与键盘导航
    const stepList = $('#ob-step-list')
    stepList.addEventListener('click', e => {
      const btn = e.target.closest('[data-step-target]')
      if (btn) goToStep(Number(btn.dataset.stepTarget))
    })

    stepList.addEventListener('keydown', e => {
      const tabs = $$('[data-step-target]', stepList)
      const i = tabs.indexOf(document.activeElement)
      if (i < 0) return
      let nextIdx = -1
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') nextIdx = (i + 1) % tabs.length
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') nextIdx = (i - 1 + tabs.length) % tabs.length
      else if (e.key === 'Home') nextIdx = 0
      else if (e.key === 'End') nextIdx = tabs.length - 1
      if (nextIdx >= 0) {
        e.preventDefault()
        goToStep(nextIdx + 1, true)
      }
    })

    // 全局 Alt+1 / Alt+2 / Alt+3 快捷切换步骤
    document.addEventListener('keydown', e => {
      if (e.target.closest('input, textarea, select')) return
      if (e.altKey && ['1', '2', '3'].includes(e.key)) {
        e.preventDefault()
        goToStep(Number(e.key), true)
      }
    })

    // 顶部预览条快捷跳步
    for (const b of $$('[data-jump-step]')) {
      b.addEventListener('click', () => goToStep(Number(b.dataset.jumpStep)))
    }

    // 步骤 1 探测态模拟
    for (const b of $$('[data-probe-mode]')) {
      b.addEventListener('click', () => {
        probeScenario = b.dataset.probeMode
        for (const x of $$('[data-probe-mode]')) x.setAttribute('aria-checked', String(x === b))
        renderHarnessCards()
        goToStep(1)
      })
    }

    // 重新探测按钮
    $('#reprobe-btn').addEventListener('click', e => {
      if (probing) return
      const btn = e.currentTarget
      probing = true
      btn.setAttribute('aria-busy', 'true')
      btn.disabled = true
      const ic = btn.querySelector('.ao-icon')
      const sp = icon('spinner')
      sp.setAttribute('data-spin', '')
      if (ic) ic.replaceWith(sp)
      $('#reprobe-btn-label').textContent = '只读探测中…'
      renderHarnessCards()

      const delay = document.documentElement.dataset.motion === 'reduce' ? 120 : 520
      setTimeout(() => {
        probing = false
        btn.removeAttribute('aria-busy')
        btn.disabled = false
        const curSp = btn.querySelector('.ao-icon')
        if (curSp) curSp.replaceWith(icon('rotate-ccw'))
        $('#reprobe-btn-label').textContent = '重新探测'
        const now = new Date()
        const hh = String(now.getHours()).padStart(2, '0')
        const mm = String(now.getMinutes()).padStart(2, '0')
        const ss = String(now.getSeconds()).padStart(2, '0')
        $('#probe-timestamp').textContent = `刚刚探测 ${hh}:${mm}:${ss} · 162ms`
        renderHarnessCards()
        const readyCount = probeScenario === 'ready' ? 2 : 0
        showToast(`只读探测完成：${readyCount}/${HARNESS_CATALOG.length} 个适配 Agent 就绪`)
      }, delay)
    })

    // 步骤 2 角色下拉联动 + 编排节点点击定位
    for (const sel of $$('[data-role-select]')) {
      sel.addEventListener('change', () => {
        updateRoleSummary()
        showToast('已更新默认角色执行配置')
      })
    }

    for (const nodeBtn of $$('[data-focus-role]')) {
      nodeBtn.addEventListener('click', () => {
        const role = nodeBtn.dataset.focusRole
        for (const n of $$('[data-focus-role]')) n.dataset.active = String(n === nodeBtn)
        for (const card of $$('[data-role-card]')) {
          card.dataset.highlight = String(card.dataset.roleCard === role)
        }
        const targetSelect = $(`#select-role-${role}`)
        if (targetSelect) targetSelect.focus()
      })
    }

    $('#reset-roles-btn').addEventListener('click', () => {
      $('#select-role-supervisor').value = 'codex-high'
      $('#select-role-worker').value = 'codex-medium'
      $('#select-role-review').value = 'dsh-v4'
      for (const n of $$('[data-focus-role]')) delete n.dataset.active
      for (const c of $$('[data-role-card]')) delete c.dataset.highlight
      updateRoleSummary()
      showToast('已恢复推荐角色搭配')
    })

    // 步骤 3 按钮与预检交互
    $('#step3-browse-btn').addEventListener('click', e => {
      openFolderDialog('onboarding', e.currentTarget)
    })

    // 最近项目快选 radiogroup 方向键导航
    $('#step3-recent-list').addEventListener('keydown', e => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(e.key)) return
      const items = $$('[data-folder-id]', e.currentTarget)
      const i = items.indexOf(document.activeElement)
      if (i < 0) return
      e.preventDefault()
      const delta = (e.key === 'ArrowDown' || e.key === 'ArrowRight') ? 1 : -1
      const next = items[(i + delta + items.length) % items.length]
      selectedFolderId = next.dataset.folderId
      $('#onboarding-complete-banner').hidden = true
      renderStep3()
      const focused = $(`[data-folder-id="${selectedFolderId}"]`, e.currentTarget)
      if (focused) focused.focus()
    })

    $('#step3-copy-path-btn').addEventListener('click', e => {
      copyWithFeedback(e.currentTarget, getSelectedFolder().path, '已复制目标目录路径')
    })

    $('#copy-nongit-cmd-btn').addEventListener('click', e => {
      copyWithFeedback(e.currentTarget, $('#nongit-cmd-text').textContent, '已复制 Git 初始化命令')
    })

    $('#recheck-folder-btn').addEventListener('click', () => {
      showToast('已重新运行只读预检：仍未检测到 .git 目录，未做任何写入', { tone: 'danger' })
    })

    $('#pick-valid-git-btn').addEventListener('click', () => {
      selectedFolderId = 'billing-gateway'
      renderStep3()
      showToast('已切换至 Git 仓库 billing-gateway')
    })

    // 步骤推进按钮
    $('#step1-next-btn').addEventListener('click', () => goToStep(2))
    $('#step2-prev-btn').addEventListener('click', () => goToStep(1))
    $('#step2-next-btn').addEventListener('click', () => goToStep(3))
    $('#step3-prev-btn').addEventListener('click', () => goToStep(2))

    $('#ob-skip-btn').addEventListener('click', () => {
      showToast('已跳过指引；可随时从顶部项目切换器「重新打开新手指引」')
    })

    $('#enter-workbench-btn').addEventListener('click', () => {
      const folder = getSelectedFolder()
      if (!folder.isGit) return
      const sup = PROFILE_INFO[$('#select-role-supervisor').value].short
      const wrk = PROFILE_INFO[$('#select-role-worker').value].short
      const rev = PROFILE_INFO[$('#select-role-review').value].short
      const banner = $('#onboarding-complete-banner')
      $('#complete-banner-title').textContent = `已准备进入 ${folder.name} 工作台（标准模式）`
      $('#complete-banner-detail').textContent = `目录 ${folder.path} · 主控 ${sup} · Worker ${wrk} · 审查 ${rev}`
      banner.hidden = false
      showToast(`已载入项目 ${folder.name}，准备进入工作台`)
    })

    $('#complete-sync-switcher-btn').addEventListener('click', () => {
      const folder = getSelectedFolder()
      if (!switcherProjects.some(p => p.id === folder.id)) {
        switcherProjects.unshift({
          id: folder.id,
          name: folder.name,
          branch: folder.branch,
          sha: folder.sha,
          fullPath: folder.path,
          abbrPath: folder.abbr,
          runs: 0,
          approvals: 0,
          openWindow: true,
          isGit: folder.isGit,
          lastActive: '刚刚',
        })
      }
      activeProjectId = folder.id
      switcherMode = 'rich'
      for (const b of $$('[data-switcher-mode]')) {
        b.setAttribute('aria-checked', String(b.dataset.switcherMode === 'rich'))
      }
      renderSwitcher()
      setPopoverOpen(true)
      $('#project-switcher').scrollIntoView({ behavior: document.documentElement.dataset.motion === 'reduce' ? 'auto' : 'smooth' })
      showToast(`已将 ${folder.name} 同步至顶部项目切换器`)
    })

    // 弹窗关闭与焦点归还（规范 1.6 & 8.1）
    const folderDialog = $('#folder-picker-dialog')
    for (const closeBtn of $$('[data-close-dialog]', folderDialog)) {
      closeBtn.addEventListener('click', () => folderDialog.close())
    }
    folderDialog.addEventListener('close', () => {
      if (dialogReturnFocus && dialogReturnFocus.isConnected) dialogReturnFocus.focus()
    })
  })
})()
