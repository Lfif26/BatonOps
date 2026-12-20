/* 调度 Design System · 视觉样例脚本（classic defer 脚本，零依赖，CSP 兼容：不写 style 字符串，只用 setProperty 传自定义属性） */
(() => {
  'use strict'
  const $ = (sel, root = document) => root.querySelector(sel)
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
  const SVG = 'http://www.w3.org/2000/svg'
  const svgEl = (tag, attrs = {}, parent) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (parent) parent.append(n); return n }
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  const px = name => parseFloat(css(name))

  /* ---------------- 图标注册表（16 网格，1.5 描边，round 端点；c: 圆 r: 矩形 f: 实心） ---------------- */
  const ICONS = {
    play: ['M5 3.5v9l7-4.5z'], pause: ['M5.5 3.5v9M10.5 3.5v9'], stop: ['r:3.5 3.5 9 9'],
    check: ['M3.5 8.5l3 3 6-7'], x: ['M4 4l8 8M12 4l-8 8'],
    'x-circle': ['c:8 8 6.25', 'M6 6l4 4M10 6l-4 4'], 'check-circle': ['c:8 8 6.25', 'M5.5 8.25l1.75 1.75 3.25-3.5'],
    'circle-dashed': ['c:8 8 6.25'],
    link: ['M7 9a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.75.75', 'M9 7a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.75-.75'],
    external: ['M9.5 2.75h3.75v3.75M13.25 2.75L7.5 8.5', 'M11.5 9.5v3a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-7.5a.75.75 0 0 1 .75-.75h3'],
    hand: ['M5.5 8V3.75a1 1 0 0 1 2 0V7.5M7.5 7V2.75a1 1 0 0 1 2 0V7.5M9.5 7.25V3.75a1 1 0 0 1 2 0V9.5a4.25 4.25 0 0 1-4.25 4.25h-.5A3.75 3.75 0 0 1 3.5 11L2.75 9a1 1 0 0 1 1.75-.9L5.5 9.5'],
    eye: ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'c:8 8 2'],
    'eye-check': ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'M6.25 8l1.25 1.25 2.25-2.5'],
    ban: ['c:8 8 6.25', 'M3.6 3.6l8.8 8.8'], gauge: ['M2.5 11a5.5 5.5 0 1 1 11 0', 'M8 11l2.5-3.5'],
    'rotate-ccw': ['M2.75 3.25v3.25H6', 'M3.1 9.75A5.25 5.25 0 1 0 4.3 4.3L2.75 6.5'], slash: ['M11 3L5 13'],
    'arrow-right': ['M3 8h10M9 4l4 4-4 4'], 'arrow-up': ['M8 13V3M4 7l4-4 4 4'], 'arrow-up-2': ['M4 8l4-4 4 4M4 12l4-4 4 4'],
    spinner: ['M8 1.75A6.25 6.25 0 1 1 1.75 8'], hourglass: ['M4 2h8M4 14h8M5 2v2.5L8 8l3-3.5V2M5 14v-2.5L8 8l3 3.5V14'],
    clock: ['c:8 8 6.25', 'M8 4.5V8l2.25 1.5'], bolt: ['f:M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z'],
    'shield-check': ['M8 1.75l5 2v4c0 3-2.25 5.25-5 6.5-2.75-1.25-5-3.5-5-6.5v-4z', 'M5.75 8l1.5 1.5 3-3'],
    'git-branch': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 5 1.5', 'M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5'],
    'git-merge': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 9 1.5', 'M4.5 5v6M4.5 5c0 3 3 4 5.5 4'],
    'git-commit': ['c:8 8 2.5', 'M1.75 8h3.75M10.5 8h3.75'],
    sparkle: ['M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z'], terminal: ['r:1.75 2.75 12.5 10.5', 'M4.75 6.25L6.75 8l-2 1.75M8.5 10h3'],
    'plug-off': ['M2 2l12 12M6 2.5V5M10 2.5V5M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11v3'], activity: ['M1.75 8h2.5l2-5 3.5 10 2-5h2.5'],
    flag: ['M3.5 14V2.5M3.5 2.75h8l-1.75 3 1.75 3h-8'], 'file-text': ['M4 1.75h5.5l3 3v9.5H4zM9.5 1.75v3h3M6 8.5h4.5M6 11h4.5'],
    users: ['c:6 5.5 2.25', 'M2 13.5c.5-2.25 2-3.5 4-3.5s3.5 1.25 4 3.5', 'M10.5 3.5a2.25 2.25 0 0 1 0 4.25M11.75 10.25c1.25.5 2 1.6 2.25 3.25'],
    message: ['M2.25 3.25h11.5v8H7l-3 2.5v-2.5H2.25z'], 'alert-triangle': ['M8 2.25l6.25 11H1.75z', 'M8 6.5v3M8 11.5v.01'],
    'alert-octagon': ['M5.4 1.75h5.2l3.65 3.65v5.2l-3.65 3.65H5.4l-3.65-3.65V5.4z', 'M8 5v3.5M8 10.75v.01'],
    'alert-circle': ['c:8 8 6.25', 'M8 5v3.5M8 10.75v.01'], info: ['c:8 8 6.25', 'M8 7.25v4M8 5v.01'],
    'help-circle': ['c:8 8 6.25', 'M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15M8 11v.01'],
    copy: ['r:5.25 5.25 8.5 8.5', 'M10.75 5.25V3a.75.75 0 0 0-.75-.75H3a.75.75 0 0 0-.75.75v7c0 .4.35.75.75.75h2.25'],
    'chevron-down': ['M4 6l4 4 4-4'], 'chevron-right': ['M6 4l4 4-4 4'], plus: ['M8 3v10M3 8h10'], minus: ['M3 8h10'],
    search: ['c:7 7 4.5', 'M10.5 10.5L14 14'], filter: ['M2 3h12l-4.5 5.5v4.5l-3 1.5v-6z'], lock: ['r:3 7 10 7', 'M5 7V5a3 3 0 0 1 6 0v2'],
    layers: ['M8 2l6 3-6 3-6-3z', 'M2 8l6 3 6-3M2 11l6 3 6-3'], layout: ['r:1.75 2.25 12.5 11.5', 'M6 2.25v11.5M6 6.5h8.25'],
    'share-2': ['c:4 8 1.75', 'c:12 3.5 1.75', 'c:12 12.5 1.75', 'M5.6 7.1l4.8-2.7M5.6 8.9l4.8 2.7'],
    package: ['M8 1.75l5.75 3v6.5L8 14.25l-5.75-3v-6.5z', 'M2.25 4.75L8 7.75l5.75-3M8 7.75v6.5'],
    cpu: ['r:4 4 8 8', 'M6.5 6.5h3v3h-3z', 'M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25'],
    book: ['M2.25 3c2-.75 4-.5 5.75.75 1.75-1.25 3.75-1.5 5.75-.75v10c-2-.75-4-.5-5.75.75-1.75-1.25-3.75-1.5-5.75-.75z', 'M8 3.75v10'],
    settings: ['c:8 8 2', 'c:8 8 4.75', 'M8 1.5v1.75M8 12.75v1.75M1.5 8h1.75M12.75 8h1.75'],
    bell: ['M4 11V7a4 4 0 0 1 8 0v4l1.25 1.5H2.75z', 'M6.5 14h3'], window: ['r:1.75 2.75 12.5 10.5', 'M1.75 5.5h12.5'],
    moon: ['M13.25 9.5A5.5 5.5 0 1 1 6.5 2.75a4.5 4.5 0 0 0 6.75 6.75z'], sun: ['c:8 8 3', 'M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M3.4 12.6l1.05-1.05M11.55 4.45l1.05-1.05'],
    cursor: ['M3 2.5l9.5 4-4 1.5-1.5 4z'], list: ['M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4v.01M2.5 8v.01M2.5 12v.01'],
    more: ['M3.5 8v.01M8 8v.01M12.5 8v.01'], sidebar: ['r:1.75 2.25 12.5 11.5', 'M6 2.25v11.5'],
    maximize: ['M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10'], map: ['r:1.75 3 12.5 10', 'r:7.5 7 5 4.5'],
    database: ['M2.75 4c0-1.25 2.35-2.25 5.25-2.25S13.25 2.75 13.25 4 10.9 6.25 8 6.25 2.75 5.25 2.75 4z', 'M2.75 4v8c0 1.25 2.35 2.25 5.25 2.25s5.25-1 5.25-2.25V4', 'M2.75 8c0 1.25 2.35 2.25 5.25 2.25S13.25 9.25 13.25 8'],
    hexagon: ['M8 1.75l5.4 3.1v6.3L8 14.25l-5.4-3.1v-6.3z'], route: ['c:4 12 1.75', 'c:12 4 1.75', 'M5.75 12H10a2 2 0 0 0 0-4H6a2 2 0 0 1 0-4h4.25'],
  }
  function icon(name, size) {
    const s = svgEl('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ao-icon' })
    if (size) s.dataset.size = size
    for (const part of ICONS[name] || ICONS['help-circle']) {
      if (part.startsWith('c:')) { const [cx, cy, r] = part.slice(2).split(' '); svgEl('circle', { cx, cy, r, 'vector-effect': 'non-scaling-stroke', ...(name === 'circle-dashed' ? { 'stroke-dasharray': '2.5 2' } : {}) }, s) }
      else if (part.startsWith('r:')) { const [x, y, width, height] = part.slice(2).split(' '); svgEl('rect', { x, y, width, height, rx: '1.5', 'vector-effect': 'non-scaling-stroke' }, s) }
      else if (part.startsWith('f:')) svgEl('path', { d: part.slice(2), fill: 'currentColor', stroke: 'none' }, s)
      else svgEl('path', { d: part, 'vector-effect': 'non-scaling-stroke' }, s)
    }
    return s
  }
  function hydrateIcons(root = document) {
    for (const i of $$('i[data-icon]', root)) {
      const s = icon(i.dataset.icon, i.dataset.size); if (i.hasAttribute('data-spin')) s.setAttribute('data-spin', '')
      i.replaceWith(s)
    }
  }

  /* ---------------- 词表 ---------------- */
  const LABEL = { queued: '待派单', waiting: '等待依赖', running: '运行中', external: '原生会话跟进中', approval: '待审批', review: '待验收', done: '已完成', failed: '失败', blocked: '受阻', quota: '额度受限', rework: '需返工', paused: '已暂停', cancelled: '已取消', lost: '已失联' }
  const status = s => { const n = el('span', 'ao-status'); n.dataset.status = s; n.append(el('span', 'ao-status__dot'), LABEL[s]); return n }
  const mode = m => { const n = el('span', 'ao-mode'); n.dataset.mode = m; n.append(icon(m === 'fast' ? 'bolt' : 'shield-check'), m === 'fast' ? '快速' : '标准'); return n }

  /* ---------------- 任务卡 ---------------- */
  function taskCard(t, selected) {
    const b = el('button', 'card ao-task'); b.type = 'button'
    b.dataset.status = t.s; b.dataset.mode = t.m; b.dataset.depth = String(t.d || 0); b.dataset.taskId = t.id
    b.setAttribute('aria-pressed', String(!!selected)); b.tabIndex = selected ? 0 : -1
    b.append(el('span', 'ao-task__stripe'))
    const row = el('span', 'ao-task__row'); const tw = el('span', 'ao-task__twisty'); if (t.kids) tw.append(icon('chevron-down', 'xs'))
    row.append(tw, el('span', 'ao-task__title card-name', t.title))
    if (t.p0) { const p = el('span', 'ao-task__prio'); p.title = 'P0'; p.append(icon('arrow-up-2', 'xs')); row.append(p) }
    if (t.s === 'approval') { const a = el('span', 'ao-task__attention'); a.setAttribute('aria-label', '有待审批'); row.append(a) }
    const meta = el('span', 'ao-task__meta'); meta.append(status(t.s), mode(t.m))
    if (t.h) meta.append(el('span', 'ao-tag', t.h))
    meta.append(el('span', 'ao-task__id ao-mono', t.id), el('span', 'ao-task__time ao-num', t.t || ''))
    b.append(row, meta)
    b.setAttribute('aria-label', `${t.title}，${LABEL[t.s]}，${t.m === 'fast' ? '快速模式' : '标准模式'}，${t.id}`)
    return b
  }
  const TASKS = [
    { g: '需要你处理', id: 'T-demo-16', title: '接入异步 Git 检出与取消', s: 'approval', m: 'fast', h: 'codex·gpt-6.2', t: '12m', p0: true, sel: true },
    { id: 'T-demo-18', title: '派单上下文 · 完整入口索引改为按需查看', s: 'review', m: 'standard', h: 'deepseek·v4', t: '41m' },
    { id: 'T-demo-24', title: '独立业务架构数据模型（模块 → 源码路径 → 工单 → 验收提交）', s: 'failed', m: 'standard', h: 'gemini·3-pro', t: '1h 02m' },
    { g: '进行中', id: 'T-demo-17', title: 'M10 · 快速模式五条安全边界', s: 'running', m: 'fast', h: 'codex·gpt-6.2', t: '18m', kids: true },
    { id: 'T-6abb-01', title: '合入前实测证据失效自动升级回严谨链', s: 'running', m: 'fast', h: 'codex·gpt-6.2', t: '6m', d: 1 },
    { id: 'T-6abb-02', title: '双窗口并发与崩溃恢复专项测试', s: 'waiting', m: 'standard', d: 1 },
    { id: 'T-demo-22', title: '单适配器 Outbox 回执恢复', s: 'quota', m: 'standard', h: 'codex·gpt-6.2', t: '27m' },
    { g: '排队与等待', id: 'T-demo-25', title: '快速模式一键合入', s: 'waiting', m: 'fast' },
    { id: 'T-demo-26', title: '最终发布候选 SHA 复验', s: 'queued', m: 'standard' },
    { id: 'T-demo-21', title: 'Watchdog 心跳状态细化', s: 'blocked', m: 'standard', h: 'deepseek·v4' },
    { id: 'T-demo-20', title: '全局时间线去噪 · 去掉高频限流与用量刷屏', s: 'cancelled', m: 'fast' },
  ]
  function renderTaskList(host, tasks, groups) {
    host.replaceChildren(); host.setAttribute('role', 'listbox')
    for (const t of tasks) {
      if (groups && t.g) { const h = el('div', 'ao-group-head'); h.append(icon('chevron-down', 'xs'), t.g); host.append(h) }
      const c = taskCard(t, t.sel); c.setAttribute('role', 'option'); host.append(c)
    }
    host.addEventListener('click', e => { const c = e.target.closest('.ao-task'); if (c) select(host, c) })
    host.addEventListener('keydown', e => {
      const cards = $$('.ao-task', host), i = cards.indexOf(document.activeElement); if (i < 0) return
      const next = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[e.key]; if (!next) return
      e.preventDefault(); const c = cards[Math.max(0, Math.min(cards.length - 1, i + next))]; select(host, c); c.focus()
    })
  }
  function select(host, card) { for (const c of $$('.ao-task', host)) { c.setAttribute('aria-pressed', String(c === card)); c.tabIndex = c === card ? 0 : -1 } }

  /* ---------------- 时间线 ---------------- */
  const TIMELINE = [
    { k: 'approval', sev: 'attention', i: 'hand', t: '19:31:05', title: 'Worker 请求执行 git push origin ao/T-demo-16', meta: 'codex·gpt-6.2 · Run #3 · 工作区可写', actions: true },
    { k: 'quota', i: 'gauge', t: '19:24:40', title: 'Codex 5h 额度已用 78%（预警）', meta: '2h 14m 后重置' },
    { k: 'diagnostic', i: 'activity', t: '19:20:12', title: 'Watchdog：静默 4 分钟后恢复活动', meta: '阈值来源 profile-half' },
    { k: 'intervention', i: 'message', t: '19:12:03', title: '你补充了指令：「取消时要回滚半写入的工作树」', meta: '已送达原生会话' },
    { k: 'delivery', i: 'file-text', t: '19:05:47', title: 'Run #2 交付摘要', summary: '将 checkout() 改为可取消的异步实现；新增 cancelToken 与 checkout.done 事件；补充 3 个单元测试，全部通过。取消后会清理半写入的工作树并恢复 HEAD。' },
    { k: 'role', i: 'users', t: '18:58:30', title: '代码审查 · 返工（1/3）', meta: 'deepseek·v4 · 缺少取消后的清理测试' },
    { k: 'milestone', i: 'flag', t: '18:31:02', title: '已派发到 codex·gpt-6.2', meta: '基线 a000005 · 工作树 .ao/worktrees/T-demo-16' },
  ]
  function renderTimeline(host) {
    host.replaceChildren()
    for (const e of TIMELINE) {
      const li = el('li', 'ao-tl team-row'); li.dataset.kind = e.k; if (e.sev) li.dataset.severity = e.sev
      const node = el('span', 'ao-tl__node'); node.append(icon(e.i)); li.append(node, el('time', 'ao-tl__time ao-num', e.t))
      const body = el('div', 'ao-tl__body'); body.append(el('p', 'ao-tl__title', e.title))
      if (e.meta) body.append(el('p', 'ao-tl__meta', e.meta))
      if (e.summary) body.append(el('p', 'ao-tl__summary', e.summary))
      if (e.actions) { const a = el('div', 'ao-tl__actions'); const y = el('button', 'ao-btn ao-btn--primary', '允许'); const n = el('button', 'ao-btn ao-btn--danger', '拒绝'); for (const b of [y, n]) { b.type = 'button'; b.dataset.size = 'sm' } a.append(y, n); body.append(a) }
      li.append(body); host.append(li)
    }
  }

  /* ---------------- 按钮矩阵 ---------------- */
  function renderButtonMatrix(host) {
    const cols = ['Default', 'Hover', 'Active', 'Focus', 'Disabled', 'Loading', 'Error', 'Stale']
    host.append(el('span', 'ref-matrix__h', '变体'), ...cols.map(c => el('span', 'ref-matrix__h', c)))
    const variants = [['primary', '派发'], ['secondary', '编辑'], ['ghost', '暂停'], ['danger', '取消任务'], ['danger-solid', '清理 4 个']]
    for (const [v, label] of variants) {
      host.append(el('span', 'ref-matrix__h', v))
      for (const c of cols) {
        const b = el('button', `ao-btn${v === 'secondary' ? '' : ' ao-btn--' + v}`); b.type = 'button'
        if (c === 'Loading') { b.setAttribute('aria-busy', 'true'); const s = icon('spinner'); s.setAttribute('data-spin', ''); b.append(s, label) }
        else if (c === 'Stale') { b.setAttribute('aria-disabled', 'true'); b.dataset.state = 'stale'; b.title = '等待最新快照（已过期 12s）'; b.append(icon('clock'), label) }
        else if (c === 'Error') { b.dataset.state = 'error'; b.title = '上次操作失败：main 已前进'; b.append(icon('alert-circle'), label) }
        else { b.append(label); if (c === 'Disabled') b.disabled = true; if (['Hover', 'Active', 'Focus'].includes(c)) b.dataset.demo = c.toLowerCase() }
        host.append(b)
      }
    }
  }

  /* ---------------- 色块 ---------------- */
  function renderSwatches() {
    for (const host of $$('[data-swatches]')) {
      host.replaceChildren()
      for (const name of host.dataset.swatches.split(/\s+/)) {
        const s = el('div', 'ref-swatch'); const chip = el('span', 'ref-swatch__chip'); chip.style.setProperty('--_c', `var(${name})`)
        s.append(chip, el('span', null, name.replace('--ao-', '')), el('code', null, css(name))); host.append(s)
      }
    }
  }

  /* ---------------- 图谱公共骨架 ---------------- */
  const ZOOMS = [0.25, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2]
  class Graph {
    constructor(host, spec) {
      this.host = host; this.spec = spec; this.k = 1; this.tx = 0; this.ty = 0; this.nodes = new Map(); this.edges = []
      host.replaceChildren()
      this.viewport = el('div', 'ao-graph__viewport'); this.stage = el('div', 'ao-graph__stage')
      this.svg = svgEl('svg', { class: 'ao-graph__edges', 'aria-hidden': 'true' }); this.layer = el('div', 'ao-graph__nodes')
      this.stage.append(this.svg, this.layer); this.viewport.append(this.stage); host.append(this.viewport)
      this.svg.setAttribute('width', spec.width); this.svg.setAttribute('height', spec.height)
      this.toolbar(); if (spec.legend) this.legend(spec.legend); if (spec.minimap) this.minimapInit()
      this.bindPanZoom(); this.bindKeys()
    }
    place(n, x, y) { n.style.setProperty('--_x', `${x}px`); n.style.setProperty('--_y', `${y}px`) }
    addNode(id, node, x, y, w, h) {
      node.dataset.id = id; node.tabIndex = -1; this.place(node, x, y); this.layer.append(node)
      this.nodes.set(id, { id, el: node, x, y, w, h, cx: x + w / 2, cy: y + h / 2 })
      node.addEventListener('pointerenter', () => { clearTimeout(this.hoverT); this.hoverT = setTimeout(() => this.hover(id), px('--ao-dur-instant')) })
      node.addEventListener('pointerleave', () => { clearTimeout(this.hoverT); this.hover(null) })
      node.addEventListener('click', () => this.select(id))
      node.addEventListener('focus', () => { for (const n of this.nodes.values()) n.el.tabIndex = n.id === id ? 0 : -1 })
      return node
    }
    addEdge(from, to, d, state, arrowKind, end, rel) {
      const g = svgEl('g', { class: 'ao-edge-group', 'data-state': state, 'data-from': from, 'data-to': to }, this.svg)
      svgEl('path', { class: 'ao-edge dep-edge', d, 'data-state': state, 'data-from': from, 'data-to': to, ...(rel ? { 'data-rel': rel } : {}) }, g)
      const [x, y, dx, dy] = end, a = 6, b = 3.5, px2 = -dy, py2 = dx
      const p1 = `${x - dx * a + px2 * b} ${y - dy * a + py2 * b}`, p2 = `${x - dx * a - px2 * b} ${y - dy * a - py2 * b}`
      if (arrowKind === 'open') svgEl('path', { class: 'ao-arrow--open', d: `M${p1} L${x} ${y} L${p2}` }, g)
      else svgEl('path', { class: arrowKind === 'hollow' ? 'ao-arrow--hollow' : 'ao-arrow', d: `M${x} ${y} L${p1} L${p2} Z` }, g)
      this.edges.push({ from, to, g }); return g
    }
    hover(id) {
      const related = id ? this.spec.related(id, this) : null
      this.host.toggleAttribute('data-hovering', !!id)
      for (const n of this.nodes.values()) n.el.toggleAttribute('data-related', !!related && related.has(n.id))
      for (const e of this.edges) {
        const on = !!related && related.has(e.from) && related.has(e.to) && (e.from === id || e.to === id || this.spec.transitive)
        e.g.toggleAttribute('data-related', on); e.g.toggleAttribute('data-highlight', on); e.g.firstChild.toggleAttribute('data-highlight', on)
      }
    }
    select(id) {
      for (const n of this.nodes.values()) { n.el.setAttribute('aria-selected', String(n.id === id)); n.el.tabIndex = n.id === id ? 0 : -1 }
      this.selected = id; const n = this.nodes.get(id); n.el.focus({ preventScroll: true }); this.ensureVisible(n)
    }
    ensureVisible(n) {
      const vw = this.viewport.clientWidth, vh = this.viewport.clientHeight, m = 48
      const sx = n.x * this.k + this.tx, sy = n.y * this.k + this.ty, sw = n.w * this.k, sh = n.h * this.k
      let tx = this.tx, ty = this.ty
      if (sx < m) tx += m - sx; else if (sx + sw > vw - m) tx -= sx + sw - (vw - m)
      if (sy < m) ty += m - sy; else if (sy + sh > vh - m) ty -= sy + sh - (vh - m)
      this.setView(this.k, tx, ty)
    }
    setView(k, tx, ty) {
      this.k = k; this.tx = tx; this.ty = ty
      this.stage.style.setProperty('--_k', String(k)); this.stage.style.setProperty('--_tx', `${tx}px`); this.stage.style.setProperty('--_ty', `${ty}px`)
      if (this.zoomLabel) this.zoomLabel.textContent = `${Math.round(k * 100)}%`
      this.host.dataset.zoomLevel = k <= 0.5 ? 'low' : 'normal'
      this.minimapUpdate()
    }
    fit() {
      // 顶部给工具栏、底部给图例各留出空间，内容不被浮层遮挡
      const vw = this.viewport.clientWidth, vh = this.viewport.clientHeight, pad = 24, topUi = 52, bottomUi = this.spec.legend ? 64 : 0
      const availH = vh - topUi - bottomUi - pad
      const k = Math.max(0.25, Math.min(1, (vw - pad * 2) / this.spec.width, availH / this.spec.height))
      this.setView(k, (vw - this.spec.width * k) / 2, topUi + Math.max(0, (availH - this.spec.height * k) / 2))
    }
    zoomTo(k, cx = this.viewport.clientWidth / 2, cy = this.viewport.clientHeight / 2) {
      const r = k / this.k; this.setView(k, cx - (cx - this.tx) * r, cy - (cy - this.ty) * r)
    }
    step(dir) { const i = ZOOMS.findIndex(z => z >= this.k - 0.001); const j = dir > 0 ? (ZOOMS[i] > this.k + 0.001 ? i : i + 1) : i - 1; this.zoomTo(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, j))]) }
    toolbar() {
      const bar = el('div', 'ao-graph__toolbar'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', '画布工具')
      const btn = (name, label, fn) => { const b = el('button', 'ao-btn ao-btn--ghost ao-btn--icon'); b.type = 'button'; b.dataset.size = 'sm'; b.setAttribute('aria-label', label); b.title = label; b.append(icon(name)); b.addEventListener('click', fn); bar.append(b); return b }
      btn('minus', '缩小 (−)', () => this.step(-1))
      this.zoomLabel = el('button', 'ao-btn ao-btn--ghost ao-graph__zoom', '100%'); this.zoomLabel.type = 'button'; this.zoomLabel.dataset.size = 'sm'; this.zoomLabel.title = '回到 100%'
      this.zoomLabel.addEventListener('click', () => this.zoomTo(1)); bar.append(this.zoomLabel)
      btn('plus', '放大 (+)', () => this.step(1)); btn('maximize', '适应画布 (0)', () => this.fit())
      bar.append(el('span', 'ao-graph__toolsep'))
      if (this.spec.minimap) btn('map', '迷你图', e => { this.mini.hidden = !this.mini.hidden; e.currentTarget.setAttribute('aria-pressed', String(!this.mini.hidden)) })
      btn('list', '图例', e => { const l = $('.ao-graph__legend', this.host); if (l) { l.hidden = !l.hidden; e.currentTarget.setAttribute('aria-pressed', String(!l.hidden)) } })
      this.host.append(bar)
    }
    legend(items) {
      const l = el('div', 'ao-graph__legend'); l.setAttribute('aria-label', '图例')
      for (const it of items) {
        const item = el('span', 'ao-legend__item')
        if (it.line) { const s = svgEl('svg', { class: 'ao-legend__line', viewBox: '0 0 24 8' }); const g = svgEl('g', { class: 'ao-edge-group', 'data-state': it.line }, s); svgEl('path', { class: 'ao-edge', d: 'M1 4H23', 'data-state': it.line, ...(it.rel ? { 'data-rel': it.rel } : {}) }, g); item.append(s) }
        else { const sw = el('span', 'ao-legend__swatch'); sw.style.setProperty('--_c', `var(${it.swatch})`); item.append(sw) }
        item.append(it.label); l.append(item)
      }
      this.host.append(l)
    }
    minimapInit() { this.mini = el('div', 'ao-graph__minimap'); this.mini.setAttribute('aria-hidden', 'true'); this.miniView = el('span', 'ao-minimap__view'); this.host.append(this.mini) }
    minimapUpdate() {
      if (!this.mini) return
      const mw = px('--ao-graph-minimap-w'), mh = px('--ao-graph-minimap-h'), s = Math.min(mw / this.spec.width, mh / this.spec.height) * 0.9, ox = (mw - this.spec.width * s) / 2, oy = (mh - this.spec.height * s) / 2
      if (!this.mini.childElementCount) {
        for (const n of this.nodes.values()) { const b = el('span', 'ao-minimap__node'); b.style.setProperty('--_x', `${ox + n.x * s}px`); b.style.setProperty('--_y', `${oy + n.cy * s}px`); b.style.setProperty('--_w', `${n.w * s}px`); b.style.setProperty('--_c', `var(--ao-status-${n.el.dataset.status}-solid)`); this.mini.append(b) }
        this.mini.append(this.miniView)
      }
      // 视口框裁剪到迷你图边界内：视口比内容大时退化为包住全部内容的框
      const v = this.miniView, x0 = ox + (-this.tx / this.k) * s, y0 = oy + (-this.ty / this.k) * s
      const x1 = x0 + this.viewport.clientWidth / this.k * s, y1 = y0 + this.viewport.clientHeight / this.k * s
      const cx0 = Math.max(1, x0), cy0 = Math.max(1, y0), cx1 = Math.min(mw - 1, x1), cy1 = Math.min(mh - 1, y1)
      v.style.setProperty('--_x', `${cx0}px`); v.style.setProperty('--_y', `${cy0}px`)
      v.style.setProperty('--_w', `${Math.max(4, cx1 - cx0)}px`); v.style.setProperty('--_h', `${Math.max(4, cy1 - cy0)}px`)
    }
    bindPanZoom() {
      let drag = null
      this.viewport.addEventListener('pointerdown', e => { if (e.target.closest('.ao-node')) return; drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty }; this.viewport.setPointerCapture(e.pointerId) })
      this.viewport.addEventListener('pointermove', e => { if (drag) this.setView(this.k, drag.tx + e.clientX - drag.x, drag.ty + e.clientY - drag.y) })
      this.viewport.addEventListener('pointerup', () => { drag = null })
      this.viewport.addEventListener('wheel', e => {
        if (!e.ctrlKey) return; e.preventDefault(); const r = this.viewport.getBoundingClientRect()
        this.zoomTo(Math.max(0.25, Math.min(2, this.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1))), e.clientX - r.left, e.clientY - r.top)
      }, { passive: false })
    }
    bindKeys() {
      this.host.addEventListener('keydown', e => {
        if (e.key === '+' || e.key === '=') { this.step(1); e.preventDefault(); return }
        if (e.key === '-') { this.step(-1); e.preventDefault(); return }
        if (e.key === '0') { this.fit(); e.preventDefault(); return }
        if (e.key === 'Escape') { this.hover(null); return }
        const cur = e.target.closest?.('.ao-node')?.dataset.id; if (!cur) return
        if (e.key === 'f' || e.key === 'F') { this.ensureVisible(this.nodes.get(cur)); return }
        if (e.key === 'Enter' || e.key === ' ') { this.select(cur); this.hover(cur); e.preventDefault(); return }
        const dir = { ArrowRight: 'right', ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down' }[e.key]; if (!dir) return
        e.preventDefault(); const next = (this.spec.navigate || spatial)(cur, dir, this); if (next) { this.select(next); this.hover(next) }
      })
    }
  }
  function spatial(id, dir, g) {
    const c = g.nodes.get(id); let best = null, score = Infinity
    for (const n of g.nodes.values()) {
      if (n.id === id) continue
      const dx = n.cx - c.cx, dy = n.cy - c.cy
      const ok = { right: dx > 1, left: dx < -1, down: dy > 1, up: dy < -1 }[dir]; if (!ok) continue
      const main = dir === 'left' || dir === 'right' ? Math.abs(dx) : Math.abs(dy), cross = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx)
      const s = main + cross * 2; if (s < score) { score = s; best = n.id }
    }
    return best
  }
  function ortho(points, r = 6) {
    let d = `M${points[0][0]} ${points[0][1]}`
    for (let i = 1; i < points.length - 1; i++) {
      const [x0, y0] = points[i - 1], [x1, y1] = points[i], [x2, y2] = points[i + 1]
      const l1 = Math.hypot(x1 - x0, y1 - y0), l2 = Math.hypot(x2 - x1, y2 - y1), rr = Math.min(r, l1 / 2, l2 / 2)
      const ax = x1 - (x1 - x0) / l1 * rr, ay = y1 - (y1 - y0) / l1 * rr, bx = x1 + (x2 - x1) / l2 * rr, by = y1 + (y2 - y1) / l2 * rr
      d += ` L${ax} ${ay} Q${x1} ${y1} ${bx} ${by}`
    }
    const last = points.at(-1); return d + ` L${last[0]} ${last[1]}`
  }
  const endOf = pts => { const [x0, y0] = pts.at(-2), [x1, y1] = pts.at(-1), l = Math.hypot(x1 - x0, y1 - y0); return [x1, y1, (x1 - x0) / l, (y1 - y0) / l] }

  /* ---------------- 图谱 A · DAG ---------------- */
  function graphDag(host) {
    const T = [
      ['T-2815', '异步 Git 检出与取消', 'done', 'fast', 'codex', []], ['T-04a4', '时间线去噪', 'done', 'fast', 'codex', []], ['T-7331', '派单上下文按需索引', 'review', 'standard', 'deepseek', []],
      ['T-6abb', '快速模式五条安全边界', 'running', 'fast', 'codex', ['T-2815']], ['T-95a9', 'Top 5 后端提速', 'approval', 'standard', 'codex', ['T-04a4', 'T-7331'], 2], ['T-1c7e', '独立业务架构数据模型', 'failed', 'standard', 'gemini', ['T-2815']],
      ['T-8d02', '快速模式一键合入', 'waiting', 'fast', '—', ['T-6abb', 'T-95a9']], ['T-3f2a', 'Watchdog 心跳细化', 'blocked', 'standard', 'deepseek', ['T-1c7e']], ['T-55e0', 'Outbox 回执恢复', 'quota', 'standard', 'codex', ['T-95a9']],
      ['T-9d48', '发布候选 SHA 复验', 'queued', 'standard', '—', ['T-8d02', 'T-3f2a', 'T-55e0']],
    ].map(([id, title, s, m, h, deps, appr]) => ({ id, title, s, m, h, deps, appr }))
    const byId = new Map(T.map(t => [t.id, t])), depth = id => { const t = byId.get(id); return t.deps.length ? 1 + Math.max(...t.deps.map(depth)) : 0 }
    const order = { failed: 0, approval: 1, blocked: 2, quota: 2, running: 3, review: 4, waiting: 5, queued: 6, done: 7 }
    const layers = []; for (const t of T) (layers[depth(t.id)] ||= []).push(t)
    layers.forEach(l => l.sort((a, b) => order[a.s] - order[b.s]))
    const W = px('--ao-graph-dag-node-w'), H = px('--ao-graph-dag-node-h'), CG = px('--ao-graph-dag-col-gap'), RG = px('--ao-graph-dag-row-gap'), pad = 16, head = 28
    const width = pad * 2 + layers.length * W + (layers.length - 1) * CG, height = pad * 2 + head + Math.max(...layers.map(l => l.length)) * (H + RG)
    const critical = new Set(['T-6abb>T-8d02', 'T-8d02>T-9d48'])
    const down = new Map(T.map(t => [t.id, []])); for (const t of T) for (const d of t.deps) down.get(d).push(t.id)
    const walk = (id, map, acc) => { for (const n of map(id)) if (!acc.has(n)) { acc.add(n); walk(n, map, acc) } return acc }
    const g = new Graph(host, {
      width, height, minimap: true, transitive: true,
      related: id => { const s = new Set([id]); walk(id, x => byId.get(x).deps, s); walk(id, x => down.get(x), s); return s },
      navigate: (id, dir) => {
        const t = byId.get(id), L = depth(id), layer = layers[L], i = layer.indexOf(t), cy = g.nodes.get(id).cy
        const nearest = ids => ids.sort((a, b) => Math.abs(g.nodes.get(a).cy - cy) - Math.abs(g.nodes.get(b).cy - cy))[0]
        if (dir === 'right') return nearest([...down.get(id)]); if (dir === 'left') return nearest([...t.deps])
        return layer[i + (dir === 'down' ? 1 : -1)]?.id
      },
      legend: [{ line: 'satisfied', label: '已满足' }, { line: 'pending', label: '等待上游' }, { line: 'active', label: '上游运行中' }, { line: 'blocked', label: '阻塞' }, { line: 'critical', label: '关键路径' },
        { swatch: '--ao-status-approval-solid', label: '待审批' }, { swatch: '--ao-status-review-solid', label: '待验收' }, { swatch: '--ao-status-failed-solid', label: '失败' }],
    })
    layers.forEach((layer, L) => {
      const x = pad + L * (W + CG), lab = el('div', 'ao-graph__layer-label', `第 ${L} 层 · ${layer.length} 个`); g.place(lab, x, pad); g.layer.append(lab)
      layer.forEach((t, i) => {
        const y = pad + head + i * (H + RG), n = el('button', 'ao-node ao-node--task dep-node'); n.type = 'button'; n.dataset.status = t.s; n.dataset.taskId = t.id
        const hd = el('span', 'ao-node__head'); hd.append(el('span', 'ao-node__title', t.title), el('span', 'ao-node__dot')); n.append(hd)
        const meta = el('span', 'ao-node__meta'); meta.append(el('code', null, t.id), icon(t.m === 'fast' ? 'bolt' : 'shield-check', 'xs'), t.h); n.append(meta)
        if (t.appr) { const c = el('span', 'ao-node__corner'); const ct = el('span', 'ao-count', String(t.appr)); ct.dataset.tone = 'amber'; c.append(ct); n.append(c) }
        if (t.deps.length > 1) n.append(el('span', 'ao-node__join dep-join'))
        if ([...critical].some(k => k.includes(t.id))) n.dataset.critical = ''
        n.title = `${t.title} · ${LABEL[t.s]}`; n.setAttribute('aria-label', `${t.title}，${LABEL[t.s]}，上游 ${t.deps.length} 个`)
        g.addNode(t.id, n, x, y, W, H)
      })
    })
    for (const t of T) for (const d of t.deps) {
      const a = g.nodes.get(d), b = g.nodes.get(t.id), up = byId.get(d).s
      const state = critical.has(`${d}>${t.id}`) ? 'critical' : up === 'done' ? 'satisfied' : ['failed', 'blocked'].includes(up) ? 'blocked' : ['running', 'approval'].includes(up) ? 'active' : 'pending'
      const x1 = a.x + a.w, y1 = a.cy, x2 = b.x - 1, y2 = b.cy, c = Math.max(40, (x2 - x1) / 2)
      const grp = g.addEdge(d, t.id, `M${x1} ${y1} C${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2 - 6} ${y2}`, state, 'solid', [x2, y2, 1, 0])
      if (state === 'blocked') { const mx = (x1 + x2) / 2, my = (y1 + y2) / 2; svgEl('circle', { class: 'ao-edge-badge', cx: mx, cy: my, r: 7 }, grp); svgEl('circle', { class: 'ao-edge-badge-icon', cx: mx, cy: my, r: 5 }, grp); svgEl('path', { class: 'ao-edge-badge-icon', d: `M${mx - 3.5} ${my - 3.5}L${mx + 3.5} ${my + 3.5}` }, grp) }
    }
    g.fit(); g.nodes.get('T-95a9').el.tabIndex = 0
    return g
  }

  /* ---------------- 图谱 B · 调度角色编排 ---------------- */
  function graphRoles(host) {
    const W = px('--ao-graph-role-node-w'), H = px('--ao-graph-role-node-h'), TG = px('--ao-graph-role-tier-gap'), pad = 24, colGap = 72
    const col = i => pad + 64 + i * (W + colGap), row = i => pad + i * (H + TG)
    const R = [
      ['supervisor', '项目总控', 'users', 0, 0, 'running', true, 'codex·gpt-6.2', 1, 1],
      ['router', '路由', 'route', 1, 0, 'idle', true, '规则 v3', 0, 1],
      ['worker', 'Worker 池', 'cpu', 0, 1, 'running', true, 'codex · deepseek · gemini', 3, 6],
      ['docs', '文档 Agent', 'file-text', 1, 1, 'idle', false, null, 0, 1],
      ['review', '代码审查', 'eye-check', 0, 2, 'quota', true, 'deepseek·v4', 0, 2],
      ['git', 'Git 集成', 'git-merge', 1, 2, 'running', true, 'codex·gpt-6.2', 1, 1],
      ['watchdog', 'Watchdog', 'activity', 2, 1, 'running', true, '内置规则', 4, 4],
    ]
    const width = col(2) + W + pad, busY = row(3) - TG / 2 + 8, height = busY + 44 + pad
    const adj = new Map()
    const g = new Graph(host, {
      width, height,
      related: id => new Set([id, ...(adj.get(id) || [])]),
      legend: [{ line: 'default', label: '调用' }, { line: 'active', label: '消息流动中' }, { line: 'observe', label: 'Watchdog 观察' },
        { swatch: '--ao-accent-solid', label: '启用' }, { swatch: '--ao-tone-blue-solid', label: '运行中' }, { swatch: '--ao-tone-orange-solid', label: '额度受限' }],
    })
    const RUNLABEL = { running: '运行中', idle: '空闲', quota: '额度受限', fault: '故障' }
    for (const [id, name, ic, c, r, run, enabled, profile, used, cap] of R) {
      const n = el('div', 'ao-node ao-node--role arch-node'); n.dataset.run = run; n.dataset.enabled = String(enabled); n.setAttribute('role', 'button')
      const hd = el('span', 'ao-node__head'); hd.append(icon(ic), el('span', 'ao-node__title', name))
      const tg = el('button', 'ao-toggle'); tg.type = 'button'; tg.setAttribute('role', 'switch'); tg.setAttribute('aria-checked', String(enabled)); tg.setAttribute('aria-label', `启用${name}`); tg.dataset.archControl = 'enabled'
      tg.addEventListener('click', e => { e.stopPropagation(); const on = tg.getAttribute('aria-checked') !== 'true'; tg.setAttribute('aria-checked', String(on)); n.dataset.enabled = String(on) })
      hd.append(tg); n.append(hd)
      const meta = el('span', 'ao-node__meta'); if (profile) meta.append(el('span', 'ao-tag', profile)); else meta.append(el('span', 'ao-unbound', '未绑定执行配置')); n.append(meta)
      const load = el('span', 'ao-load'); for (let i = 0; i < cap; i++) { const cell = el('span', 'ao-load__cell'); if (i < used) cell.dataset.on = ''; load.append(cell) }
      load.append(el('span', 'ao-load__text', `${used}/${cap}`), el('span', 'ao-text-meta', ` · ${enabled ? RUNLABEL[run] : '已停用'}`)); n.append(load)
      n.setAttribute('aria-label', `${name}，${enabled ? RUNLABEL[run] : '已停用'}，负载 ${used}/${cap}`)
      g.addNode(id, n, col(c), row(r), W, H)
    }
    const tier = ['入口层', '执行层', '保障层']; tier.forEach((t, i) => { const l = el('div', 'ao-graph__layer-label', t); g.place(l, pad, row(i) + H / 2 - 9); g.layer.append(l) })
    const bus = el('div', 'ao-bus'); g.place(bus, col(0), busY); bus.style.setProperty('--_w', `${col(2) + W - col(0)}px`)
    bus.append(el('span', 'ao-bus__label', '核心总线'))
    for (const [ic, label] of [['hexagon', 'Core 调度服务'], ['database', 'SQLite 状态库'], ['git-branch', 'Git 仓库']]) { const s = el('span', 'ao-bus__svc'); s.append(icon(ic), label); bus.append(s) }
    g.layer.append(bus)
    const N = id => g.nodes.get(id), link = (a, b, pts, state, arrow = 'hollow') => { (adj.get(a) || adj.set(a, []).get(a)).push(b); (adj.get(b) || adj.set(b, []).get(b)).push(a); g.addEdge(a, b, ortho(pts), state, arrow, endOf(pts)) }
    const s = N('supervisor'), r = N('router'), w = N('worker'), rv = N('review'), gt = N('git'), wd = N('watchdog')
    link('supervisor', 'router', [[s.x + W, s.cy], [r.x - 1, r.cy]], 'default')
    link('router', 'worker', [[r.cx, r.y + H], [r.cx, r.y + H + TG / 2], [w.cx, r.y + H + TG / 2], [w.cx, w.y - 1]], 'active')
    link('worker', 'review', [[w.cx, w.y + H], [rv.cx, rv.y - 1]], 'default')
    link('review', 'git', [[rv.x + W, rv.cy], [gt.x - 1, gt.cy]], 'default')
    const busTop = busY; const gtx = gt.cx
    const pts = [[gtx, gt.y + H], [gtx, busTop - 1]]; g.addEdge('git', 'bus', ortho(pts), 'active', 'hollow', endOf(pts))
    const sp = [[s.x + 24, s.y + H], [s.x + 24, s.y + H + TG / 3]]; void sp
    const wp = [[wd.cx, wd.y + H], [wd.cx, w.y + H + TG / 2], [w.x + W - 32, w.y + H + TG / 2], [w.x + W - 32, w.y + H + 1]]
    ;(adj.get('watchdog') || adj.set('watchdog', []).get('watchdog')).push('worker'); adj.get('worker').push('watchdog')
    g.addEdge('watchdog', 'worker', ortho(wp), 'observe', 'open', endOf(wp))
    g.fit(); N('supervisor').el.tabIndex = 0
    return g
  }

  /* ---------------- 图谱 C · 业务软件架构 ---------------- */
  function graphBiz(host) {
    const W = px('--ao-graph-biz-node-w'), H = px('--ao-graph-biz-node-h'), laneH = 112, top = 36, width = 880
    const lanes = ['表现层', '应用层', '领域层', '基础设施']
    const M = [
      ['ui', '桌面看板 UI', 'layout', 1, 0, 160, 'desktop/', { running: 2, review: 1, done: 5 }],
      ['cli', 'CLI', 'terminal', 1, 0, 400, 'src/cli.ts', { done: 2 }],
      ['delivery', '交付服务', 'git-merge', 2, 1, 160, 'src/git-delivery.ts', { running: 1, review: 1, done: 3 }],
      ['approval', '审批服务', 'hand', 3, 1, 400, null, null],
      ['docs', '文档服务', 'file-text', 4, 1, 640, 'src/documents.ts', { done: 2, failed: 1 }],
      ['tasks', '工单与依赖', 'list', 5, 2, 160, 'src/task-management.ts', { running: 1, done: 4 }],
      ['runtime', '运行与额度', 'gauge', 6, 2, 400, 'src/runtime-policy.ts', { review: 1, done: 2 }],
      ['store', 'SQLite 状态库', 'database', 8, 3, 160, 'src/store.ts', { done: 3 }],
      ['git', 'Git 工作树', 'git-branch', 7, 3, 400, 'src/git.ts', { running: 1, done: 6 }],
      ['harness', 'Harness 适配器', 'cpu', 6, 3, 640, 'plugins/', { failed: 1, done: 2 }],
    ]
    const adj = new Map()
    const g = new Graph(host, {
      width, height: laneH * lanes.length,
      related: id => new Set([id, ...(adj.get(id) || [])]),
      legend: [{ line: 'default', label: '调用' }, { line: 'default', rel: 'data', label: '数据' }, { line: 'default', rel: 'event', label: '事件' },
        { swatch: '--ao-status-running-solid', label: '工单运行中' }, { swatch: '--ao-status-review-solid', label: '待验收' }, { swatch: '--ao-status-done-solid', label: '已完成' }, { swatch: '--ao-status-failed-solid', label: '失败' }],
    })
    lanes.forEach((name, i) => { const l = el('div', 'ao-lane'); l.style.setProperty('--_y', `${i * laneH}px`); l.style.setProperty('--_w', `${width}px`); l.style.setProperty('--_h', `${laneH}px`); l.append(el('span', 'ao-lane__label', name)); g.layer.prepend(l) })
    for (const [id, name, ic, cat, lane, x, path, tickets] of M) {
      const n = el('button', 'ao-node ao-node--module'); n.type = 'button'; n.dataset.cat = String(cat)
      const tile = el('span', 'ao-node__tile'); tile.append(icon(ic)); const text = el('span', 'ao-node__text'); text.append(el('span', 'ao-node__title', name))
      const meta = el('span', 'ao-node__meta'); meta.append(el('code', null, path || '源码路径未登记')); text.append(meta); n.append(tile, text)
      const total = tickets ? Object.values(tickets).reduce((a, b) => a + b, 0) : 0
      if (path) n.append(el('span', 'ao-node__count', `${total} 单`))
      const bar = el('span', 'ao-ticketbar'); if (tickets) for (const [k, v] of Object.entries(tickets)) { const seg = el('span'); seg.dataset.s = k; seg.style.setProperty('--_n', String(v)); bar.append(seg) } n.append(bar)
      if (!path) { n.dataset.unknown = ''; const u = el('span', 'ao-node__unknown'); u.append(icon('help-circle', 'xs'), '未知'); n.append(u) }
      n.title = path ? `${name} · ${path} · ${total} 张工单` : `${name} · 缺少源码路径与验收证据`
      n.setAttribute('aria-label', `${name}，${total} 张工单${path ? '' : '，证据未知'}`)
      g.addNode(id, n, x, lane * laneH + top, W, H)
    }
    const N = id => g.nodes.get(id), bot = n => n.y + H, rel = { call: undefined, data: 'data', event: 'event' }
    const link = (a, b, pts, kind) => { (adj.get(a) || adj.set(a, []).get(a)).push(b); (adj.get(b) || adj.set(b, []).get(b)).push(a); g.addEdge(a, b, ortho(pts), 'default', 'open', endOf(pts), rel[kind]) }
    const gap = l => l * laneH + top - 26
    link('ui', 'delivery', [[N('ui').cx - 24, bot(N('ui'))], [N('ui').cx - 24, N('delivery').y - 1]], 'call')
    link('ui', 'approval', [[N('ui').cx + 24, bot(N('ui'))], [N('ui').cx + 24, gap(1)], [N('approval').cx, gap(1)], [N('approval').cx, N('approval').y - 1]], 'call')
    link('cli', 'tasks', [[N('cli').cx + 24, bot(N('cli'))], [N('cli').cx + 24, gap(1) + 10], [376, gap(1) + 10], [376, gap(2)], [N('tasks').cx, gap(2)], [N('tasks').cx, N('tasks').y - 1]], 'call')
    link('delivery', 'tasks', [[N('delivery').cx - 24, bot(N('delivery'))], [N('delivery').cx - 24, N('tasks').y - 1]], 'call')
    link('delivery', 'git', [[N('delivery').cx + 44, bot(N('delivery'))], [N('delivery').cx + 44, gap(2) + 10], [384, gap(2) + 10], [384, gap(3)], [N('git').cx, gap(3)], [N('git').cx, N('git').y - 1]], 'data')
    link('approval', 'runtime', [[N('approval').cx, bot(N('approval'))], [N('runtime').cx, N('runtime').y - 1]], 'event')
    link('docs', 'harness', [[N('docs').cx, bot(N('docs'))], [N('harness').cx, N('harness').y - 1]], 'call')
    link('tasks', 'store', [[N('tasks').cx, bot(N('tasks'))], [N('store').cx, N('store').y - 1]], 'data')
    link('runtime', 'harness', [[N('runtime').cx + 44, bot(N('runtime'))], [N('runtime').cx + 44, gap(3) + 6], [N('harness').cx - 40, gap(3) + 6], [N('harness').cx - 40, N('harness').y - 1]], 'call')
    g.fit(); N('ui').el.tabIndex = 0
    return g
  }

  /* ---------------- 交互 ---------------- */
  function setTheme(t) {
    const root = document.documentElement
    root.setAttribute('data-no-transition', '')
    root.dataset.theme = t
    requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-no-transition')))
    for (const b of $$('[data-theme-value]')) b.setAttribute('aria-checked', String(b.dataset.themeValue === t))
    try { localStorage.setItem('ao-ref-theme', t) } catch {}
    renderSwatches()
  }
  function toast(text) {
    const region = $('#notice'), t = el('div', 'ao-toast'); t.dataset.tone = 'success'; t.append(icon('check-circle'), el('span', 'ao-toast__text', text))
    region.append(t); while (region.childElementCount > 3) region.firstElementChild.remove()
    let timer = setTimeout(() => t.remove(), 4000); t.addEventListener('pointerenter', () => clearTimeout(timer)); t.addEventListener('pointerleave', () => { timer = setTimeout(() => t.remove(), 4000) })
  }

  document.addEventListener('DOMContentLoaded', () => {
    renderTaskList($('#task-list'), TASKS, true)
    renderTaskList($('#task-sample'), TASKS.slice(3, 7).map((t, i) => ({ ...t, g: null, sel: i === 1 })), false)
    for (const h of $$('[data-slot="timeline"]')) renderTimeline(h)
    renderButtonMatrix($('#btn-matrix'))
    $('#status-row').append(...Object.keys(LABEL).map(status))
    hydrateIcons()
    for (const n of $$('[data-pct]')) n.style.setProperty('--_pct', `${n.dataset.pct}%`)
    for (const n of $$('[data-budget]')) n.style.setProperty('--_budget', `${n.dataset.budget}%`)
    let saved = 'light'; try { saved = localStorage.getItem('ao-ref-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') } catch {}
    setTheme(new URLSearchParams(location.search).get('theme') || saved)
    for (const b of $$('[data-theme-value]')) b.addEventListener('click', () => setTheme(b.dataset.themeValue))
    $('#motion-toggle').addEventListener('click', e => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); if (on) document.documentElement.dataset.motion = 'reduce'; else delete document.documentElement.dataset.motion })
    if (new URLSearchParams(location.search).get('motion') === 'reduce') $('#motion-toggle').click()
    $('#sidebar-toggle').addEventListener('click', e => { const s = $('#shell-demo'), c = s.dataset.sidebar === 'collapsed'; s.dataset.sidebar = c ? 'expanded' : 'collapsed'; e.currentTarget.setAttribute('aria-expanded', String(c)) })
    document.addEventListener('keydown', e => { if (e.key === '[' && !e.target.closest('input, textarea, select')) $('#sidebar-toggle').click() })
    document.addEventListener('click', e => {
      const open = e.target.closest('[data-open]'); if (open) { document.getElementById(open.dataset.open).showModal(); return }
      const dismiss = e.target.closest('[data-dismiss]'); if (dismiss) { dismiss.closest('dialog').close(); return }
      const seg = e.target.closest('[data-seg] .ao-seg__item'); if (seg) { for (const b of $$('.ao-seg__item', seg.parentElement)) b.setAttribute('aria-checked', String(b === seg)); return }
      const tg = e.target.closest('.ao-toggle:not([data-arch-control])'); if (tg && !tg.disabled) tg.setAttribute('aria-checked', String(tg.getAttribute('aria-checked') !== 'true'))
      const chip = e.target.closest('.ao-filters .ao-chip-btn'); if (chip) chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'))
    })
    $('#toast-demo').addEventListener('click', () => toast('已派发 T-demo-17'))
    const cycle = ['queued', 'running', 'approval', 'review', 'done']; let ci = 0
    $('#status-cycle').addEventListener('click', e => { ci = (ci + 1) % cycle.length; const s = $('.ao-status', e.currentTarget); s.dataset.status = cycle[ci]; s.lastChild.textContent = LABEL[cycle[ci]] })
    const graphs = [graphDag($('#graph-dag')), graphRoles($('#graph-roles')), graphBiz($('#graph-biz'))]
    addEventListener('resize', () => graphs.forEach(g => g.fit()))
    const idle = () => document.documentElement.toggleAttribute('data-idle', document.hidden); document.addEventListener('visibilitychange', idle)
  })
})()
