'use strict'

// 任务依赖图：分层、等待文案和签名都是纯函数，便于单元回归。
// 渲染只使用浏览器原生 DOM/SVG API，不引入任何外部依赖。
;(function (root) {
  const EMPTY_TEXT = '还没有任务，可新建第一张工单。'
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const LAYOUT_RETRY_DELAY_MS = 16
  const LAYOUT_RETRY_LIMIT = 6
  const defaultStatusLabel = status => status || '未知'
  const wiredContainers = new WeakSet()
  const graphState = new WeakMap()
  const observers = new WeakMap()
  const frames = new WeakMap()

  function normaliseDependencies(values) {
    const result = []
    const seen = new Set()
    if (!Array.isArray(values)) return result
    for (const value of values) {
      if (value == null || (typeof value !== 'string' && typeof value !== 'number')) continue
      const key = String(value)
      if (!key || seen.has(key)) continue
      seen.add(key)
      result.push(key)
    }
    return result
  }

  // 依赖层由前置关系决定：无前置在第一层，其余任务取所有前置层号的最大值加一。
  // 找不到的前置不阻塞分层，但会记入 missingDependencies；环内任务单独成列。
  function buildDependencyGraph(tasks) {
    const list = Array.isArray(tasks) ? tasks : []
    const nodes = []
    const byKey = new Map()
    let ignored = 0
    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || raw.id == null) { ignored += 1; continue }
      const key = String(raw.id)
      if (!key || byKey.has(key)) { ignored += 1; continue }
      const node = {
        id: raw.id,
        key,
        title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : key,
        status: raw.status == null ? '' : String(raw.status),
        dependencies: normaliseDependencies(raw.dependencies),
        prerequisites: [],
        missingDependencies: [],
        layer: null,
        cycle: false,
        ready: true
      }
      nodes.push(node)
      byKey.set(key, node)
    }
    for (const node of nodes) {
      for (const id of node.dependencies) {
        const dep = byKey.get(id)
        if (!dep) { node.missingDependencies.push(id); continue }
        node.prerequisites.push({id: dep.key, title: dep.title, status: dep.status, done: dep.status === 'done'})
      }
      node.ready = node.missingDependencies.length === 0 && node.prerequisites.every(dep => dep.done)
    }

    const children = new Map(nodes.map(node => [node.key, []]))
    for (const node of nodes) {
      for (const dep of node.prerequisites) children.get(dep.id).push(node)
    }
    const indegree = new Map(nodes.map(node => [node.key, node.prerequisites.length]))
    const levels = new Map(nodes.map(node => [node.key, 0]))
    const queue = nodes.filter(node => indegree.get(node.key) === 0)
    const ordered = []
    for (let i = 0; i < queue.length; i += 1) {
      const node = queue[i]
      ordered.push(node)
      for (const child of children.get(node.key)) {
        levels.set(child.key, Math.max(levels.get(child.key), levels.get(node.key) + 1))
        const remaining = indegree.get(child.key) - 1
        indegree.set(child.key, remaining)
        if (remaining === 0) queue.push(child)
      }
    }

    const orderedKeys = new Set(ordered.map(node => node.key))
    const cyclic = nodes.filter(node => !orderedKeys.has(node.key))
    for (const node of ordered) node.layer = levels.get(node.key)
    for (const node of cyclic) node.cycle = true
    const maxLayer = ordered.reduce((max, node) => Math.max(max, node.layer), -1)
    const layers = []
    for (let index = 0; index <= maxLayer; index += 1) layers.push({index, cycle: false, tasks: []})
    for (const node of ordered) layers[node.layer].tasks.push(node)
    if (cyclic.length) layers.push({index: maxLayer + 1, cycle: true, tasks: cyclic})

    const edges = []
    for (const node of ordered) {
      for (const dep of node.prerequisites) {
        if (orderedKeys.has(dep.id)) edges.push({from: dep.id, to: node.key})
      }
    }

    const stats = {
      total: nodes.length,
      layers: Math.max(0, maxLayer + 1),
      edges: edges.length,
      independent: nodes.filter(node => node.dependencies.length === 0).length,
      ready: nodes.filter(node => node.ready).length,
      waiting: nodes.filter(node => !node.ready).length,
      parallelLayers: layers.filter(layer => !layer.cycle && layer.tasks.length > 1).length,
      joins: nodes.filter(node => node.prerequisites.length > 1).length,
      missing: nodes.reduce((sum, node) => sum + node.missingDependencies.length, 0),
      cycles: cyclic.length,
      ignored
    }
    return {nodes, layers, edges, stats, emptyText: EMPTY_TEXT}
  }

  // 逐个列出前置工单：等待中的放前面，已完成的也保留名称，缺失前置明确标注。
  function waitingSummary(node, statusLabel) {
    const label = typeof statusLabel === 'function' ? statusLabel : defaultStatusLabel
    const items = []
    for (const dep of node?.prerequisites || []) {
      items.push({id: dep.id, title: dep.title, status: dep.status, statusLabel: label(dep.status),
        missing: false, done: dep.status === 'done'})
    }
    for (const id of node?.missingDependencies || []) {
      items.push({id, title: '未知工单 ' + id, status: '', statusLabel: '未找到', missing: true, done: false})
    }
    if (!items.length) return {kind: 'none', label: '无前置', text: '无前置 · 可立即开工', items, pending: []}
    const pending = items.filter(item => !item.done)
    if (pending.length) {
      return {kind: 'waiting', label: '需等待',
        text: '需等待：' + pending.map(item => item.title + '（' + item.statusLabel + '）').join('、'), items, pending}
    }
    return {kind: 'ready', label: '前置已完成',
      text: '前置已完成：' + items.map(item => item.title + '（' + item.statusLabel + '）').join('、'), items, pending: []}
  }

  function layerLabel(layer) {
    const count = layer.tasks.length
    if (layer.cycle) return {title: '循环依赖', meta: count + ' 张 · 无法排序'}
    if (layer.index === 0) return {title: '第 1 层', meta: count > 1 ? '无前置 · 并行 ' + count + ' 张' : '无前置 · 可立即开工'}
    return {title: '第 ' + (layer.index + 1) + ' 层',
      meta: count > 1 ? '并行 ' + count + ' 张 · 等待前置' : '等待前置完成后开工'}
  }

  function graphStats(graph) {
    return [
      {key: 'tasks', label: '任务', value: graph.stats.total},
      {key: 'layers', label: '依赖层', value: graph.stats.layers},
      {key: 'edges', label: '前置关系', value: graph.stats.edges},
      {key: 'waiting', label: '需等待', value: graph.stats.waiting},
      {key: 'parallel', label: '并行层', value: graph.stats.parallelLayers}
    ]
  }

  function graphNotes(graph) {
    const notes = []
    if (graph.stats.cycles) {
      notes.push({kind: 'warning', text: graph.stats.cycles + ' 张任务存在循环依赖，无法按层排序；请先修正这些工单的前置关系。'})
    }
    if (graph.stats.missing) {
      notes.push({kind: 'warning', text: graph.stats.missing + ' 个前置工单不在当前任务列表，已用「未知工单」标出，相关任务仍视为等待中。'})
    }
    if (graph.stats.total && !graph.stats.edges && !graph.stats.cycles && !graph.stats.missing) {
      notes.push({kind: 'note', text: '当前任务没有前置依赖，全部可在第 1 层并行执行。'})
    }
    return notes
  }

  // 轮询刷新时只有任务内容或当前选中变化才重建 DOM，避免打断键盘焦点。
  function signature(tasks, selectedId) {
    const rows = (Array.isArray(tasks) ? tasks : []).map(task => {
      if (!task || task.id == null) return [null]
      return [String(task.id), task.title == null ? '' : String(task.title),
        task.status == null ? '' : String(task.status), normaliseDependencies(task.dependencies)]
    })
    return JSON.stringify([rows, selectedId == null ? '' : String(selectedId)])
  }

  function make(doc, tag, text, className) {
    const node = doc.createElement(tag)
    if (text != null) node.textContent = text
    if (className) node.className = className
    return node
  }

  function highlightEdges(container, key, active) {
    for (const edge of container.querySelectorAll('.dep-edge')) {
      if (edge.dataset.from === key || edge.dataset.to === key) edge.classList.toggle('active', active)
    }
  }

  function taskNode(doc, task, context) {
    const summary = waitingSummary(task, context.statusLabel)
    const button = make(doc, 'button', null, 'dep-node')
    button.type = 'button'
    button.dataset.taskId = task.key
    button.dataset.layer = task.layer == null ? 'cycle' : String(task.layer)
    button.dataset.kind = summary.kind
    if (task.cycle) button.dataset.cycle = 'true'
    if (task.prerequisites.length > 1) button.dataset.join = 'true'
    button.setAttribute('aria-current', task.key === context.selectedId ? 'true' : 'false')
    button.setAttribute('aria-label', task.title + '（' + context.statusLabel(task.status) + '）。' +
      summary.text + '。按 Enter 查看任务详情')
    button.title = task.key + ' · 打开任务详情'

    const head = make(doc, 'span', null, 'dep-node-head')
    head.append(make(doc, 'span', task.title, 'dep-node-title'),
      make(doc, 'span', context.statusLabel(task.status) || '未知', 'badge ' + task.status))
    button.append(head)

    const meta = make(doc, 'span', null, 'dep-node-meta')
    meta.append(make(doc, 'span', task.key, 'mono subtle'))
    if (task.prerequisites.length > 1) meta.append(make(doc, 'span', '汇合 · ' + task.prerequisites.length + ' 个前置', 'dep-join'))
    if (task.cycle) meta.append(make(doc, 'span', '循环依赖', 'dep-cycle-tag'))
    button.append(meta)

    if (summary.items.length) {
      const deps = make(doc, 'span', null, 'dep-deps')
      deps.append(make(doc, 'span', summary.label, 'dep-deps-label'))
      for (const item of summary.items) {
        const chip = make(doc, 'span', null, 'dep-dep ' + (item.missing ? 'missing' : item.done ? 'done' : 'pending'))
        chip.title = (item.missing ? '未知前置工单 ' : '工单 ') + item.id
        chip.append(make(doc, 'span', item.title, 'dep-dep-title'),
          make(doc, 'span', item.missing ? '未找到' : item.statusLabel, 'dep-dep-status'))
        deps.append(chip)
      }
      button.append(deps)
    } else {
      button.append(make(doc, 'span', '无前置 · 可立即开工', 'dep-ready'))
    }

    if (typeof context.onSelect === 'function') button.addEventListener('click', () => context.onSelect(task.id))
    const toggle = active => highlightEdges(context.container, task.key, active)
    button.addEventListener('mouseenter', () => toggle(true))
    button.addEventListener('mouseleave', () => toggle(false))
    button.addEventListener('focus', () => toggle(true))
    button.addEventListener('blur', () => toggle(false))
    return button
  }

  function clearLayoutRetry(state) {
    if (!state) return
    if (state.retryTimer !== undefined) {
      clearTimeout(state.retryTimer)
      state.retryTimer = undefined
    }
    state.detachObserver?.disconnect()
    state.detachObserver = undefined
  }

  function retryLayout(container, state) {
    if (state.retryTimer !== undefined) return
    if (state.layoutRetries >= LAYOUT_RETRY_LIMIT) {
      clearLayoutRetry(state)
      return
    }
    state.layoutRetries += 1
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined
      if (graphState.get(container) === state) drawEdges(container)
    }, LAYOUT_RETRY_DELAY_MS)
    // 只在等待布局时监听卸载，避免旧弹窗继续持有补绘定时器。
    if (!state.detachObserver && typeof MutationObserver === 'function') {
      state.detachObserver = new MutationObserver(() => {
        if (!state.canvas.isConnected) clearLayoutRetry(state)
      })
      state.detachObserver.observe(container.ownerDocument, {childList: true, subtree: true})
    }
  }

  function drawEdges(container) {
    const state = graphState.get(container)
    if (!state?.canvas || !state.svg) return
    const {graph, canvas, svg} = state
    if (!canvas.isConnected) {
      clearLayoutRetry(state)
      return
    }
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) {
      retryLayout(container, state)
      return
    }
    clearLayoutRetry(state)
    state.layoutRetries = 0
    const width = Math.round(rect.width)
    const height = Math.round(rect.height)
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height)
    svg.setAttribute('width', String(width))
    svg.setAttribute('height', String(height))
    svg.replaceChildren()
    const doc = container.ownerDocument
    const defs = doc.createElementNS(SVG_NS, 'defs')
    const marker = doc.createElementNS(SVG_NS, 'marker')
    marker.setAttribute('id', 'dep-arrow')
    marker.setAttribute('viewBox', '0 0 8 8')
    marker.setAttribute('markerWidth', '7')
    marker.setAttribute('markerHeight', '7')
    marker.setAttribute('refX', '6.5')
    marker.setAttribute('refY', '4')
    marker.setAttribute('orient', 'auto')
    const arrow = doc.createElementNS(SVG_NS, 'path')
    arrow.setAttribute('d', 'M0,0 L8,4 L0,8 z')
    arrow.setAttribute('class', 'dep-arrow-head')
    arrow.setAttribute('fill', '#8fa9a0')
    marker.append(arrow)
    defs.append(marker)
    svg.append(defs)
    if (!graph.edges.length) return

    const nodes = new Map()
    for (const node of canvas.querySelectorAll('.dep-node')) nodes.set(node.dataset.taskId, node)
    for (const edge of graph.edges) {
      const from = nodes.get(edge.from)
      const to = nodes.get(edge.to)
      if (!from || !to) continue
      const a = from.getBoundingClientRect()
      const b = to.getBoundingClientRect()
      const x1 = a.right - rect.left + 2
      const y1 = a.top + a.height / 2 - rect.top
      const x2 = b.left - rect.left - 6
      const y2 = b.top + b.height / 2 - rect.top
      if (x2 <= x1) continue
      const bend = Math.max(18, Math.min(72, (x2 - x1) * 0.45))
      const round = value => Math.round(value * 10) / 10
      const path = doc.createElementNS(SVG_NS, 'path')
      path.setAttribute('d', 'M ' + round(x1) + ' ' + round(y1) + ' C ' + round(x1 + bend) + ' ' + round(y1) +
        ', ' + round(x2 - bend) + ' ' + round(y2) + ', ' + round(x2) + ' ' + round(y2))
      path.setAttribute('class', 'dep-edge')
      path.setAttribute('marker-end', 'url(#dep-arrow)')
      path.dataset.from = edge.from
      path.dataset.to = edge.to
      svg.append(path)
    }
  }

  function scheduleDraw(container) {
    if (!graphState.get(container)?.canvas) return
    const win = container.ownerDocument.defaultView
    if (typeof win?.requestAnimationFrame !== 'function') { drawEdges(container); return }
    if (frames.has(container)) return
    const id = win.requestAnimationFrame(() => {
      frames.delete(container)
      drawEdges(container)
    })
    frames.set(container, id)
  }

  function watchResize(container) {
    const state = graphState.get(container)
    observers.get(container)?.disconnect()
    observers.delete(container)
    if (!state?.canvas || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => scheduleDraw(container))
    observer.observe(state.canvas)
    observers.set(container, observer)
  }

  // 方向键在层间和层内移动焦点，Enter/Space 由原生 button 行为打开任务详情。
  function wireKeyboard(container) {
    if (wiredContainers.has(container)) return
    wiredContainers.add(container)
    container.addEventListener('keydown', event => {
      const button = event.target.closest?.('.dep-node')
      if (!button || !container.contains(button)) return
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      const handled = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
      if (!handled.includes(event.key)) return
      const columns = [...container.querySelectorAll('.dep-layer')]
        .map(layer => [...layer.querySelectorAll('.dep-node')]).filter(nodes => nodes.length)
      const column = columns.findIndex(nodes => nodes.includes(button))
      if (column < 0) return
      const row = columns[column].indexOf(button)
      let nextColumn = column
      let nextRow = row
      if (event.key === 'ArrowLeft') nextColumn = Math.max(0, column - 1)
      else if (event.key === 'ArrowRight') nextColumn = Math.min(columns.length - 1, column + 1)
      else if (event.key === 'ArrowUp') nextRow = Math.max(0, row - 1)
      else if (event.key === 'ArrowDown') nextRow = Math.min(columns[column].length - 1, row + 1)
      else if (event.key === 'Home') nextRow = 0
      else if (event.key === 'End') nextRow = columns[column].length - 1
      nextRow = Math.min(nextRow, columns[nextColumn].length - 1)
      const target = columns[nextColumn][nextRow]
      if (target && target !== button) target.focus()
      event.preventDefault()
    })
  }

  function toolbar(doc, graph, container, root, options) {
    const bar = make(doc, 'div', null, 'dep-toolbar')
    const stats = make(doc, 'ul', null, 'dep-stats')
    stats.setAttribute('aria-label', '依赖图概览')
    for (const stat of graphStats(graph)) {
      const item = make(doc, 'li', null, 'dep-stat')
      item.dataset.stat = stat.key
      item.append(make(doc, 'span', stat.label), make(doc, 'strong', String(stat.value)))
      stats.append(item)
    }
    bar.append(stats)
    const actions = make(doc, 'div', null, 'dep-actions')
    const refresh = make(doc, 'button', '刷新', 'dep-refresh')
    refresh.type = 'button'
    if (typeof options.onRefresh === 'function') {
      refresh.addEventListener('click', async () => {
        if (refresh.disabled) return
        refresh.disabled = true
        refresh.textContent = '刷新中…'
        container.setAttribute('aria-busy', 'true')
        try {
          await options.onRefresh()
        } catch (error) {
          root.append(make(doc, 'p', '刷新失败 · ' + (error?.message || error), 'dep-warning'))
        } finally {
          container.removeAttribute('aria-busy')
          refresh.disabled = false
          refresh.textContent = '刷新'
        }
      })
    } else {
      refresh.disabled = true
      refresh.title = '当前环境没有刷新入口'
    }
    actions.append(refresh)
    bar.append(actions)
    return bar
  }

  function renderDependencyGraph(container, options = {}) {
    if (!container || typeof container.replaceChildren !== 'function') return null
    const doc = container.ownerDocument
    const graph = buildDependencyGraph(options.tasks)
    const selectedId = options.selectedId == null ? '' : String(options.selectedId)
    const statusLabel = typeof options.statusLabel === 'function' ? options.statusLabel : defaultStatusLabel
    const scroller = container.querySelector('.dep-scroll')
    const scroll = scroller ? {left: scroller.scrollLeft, top: scroller.scrollTop} : null
    const focused = container.contains(doc.activeElement)
      ? doc.activeElement.closest?.('.dep-node')?.dataset.taskId : null

    const view = make(doc, 'div', null, 'dependency-graph')
    view.setAttribute('role', 'region')
    view.setAttribute('aria-label', '项目任务依赖图')
    view.append(toolbar(doc, graph, container, view, options))
    view.append(make(doc, 'p', '方向：前置 → 后续 · 同层任务可并行 · 方向键浏览，Enter 打开任务详情', 'dep-hint'))
    for (const note of graphNotes(graph)) {
      const line = make(doc, 'p', null, note.kind === 'warning' ? 'dep-warning' : 'dep-note')
      line.append(make(doc, 'strong', note.kind === 'warning' ? '注意' : '提示'),
        doc.createTextNode(' · ' + note.text))
      view.append(line)
    }

    let canvas = null
    let svg = null
    if (!graph.stats.total) {
      const empty = make(doc, 'div', null, 'dep-empty')
      empty.append(make(doc, 'strong', '暂无任务'), make(doc, 'p', EMPTY_TEXT, 'subtle'),
        make(doc, 'p', '新建任务后，这里会按依赖层显示「前置 → 后续」关系。', 'subtle'))
      view.append(empty)
    } else {
      const scrollBox = make(doc, 'div', null, 'dep-scroll')
      canvas = make(doc, 'div', null, 'dep-canvas')
      svg = doc.createElementNS(SVG_NS, 'svg')
      svg.setAttribute('class', 'dep-edges')
      svg.setAttribute('aria-hidden', 'true')
      svg.setAttribute('focusable', 'false')
      canvas.append(svg)
      const layers = make(doc, 'div', null, 'dep-layers')
      const context = {container, statusLabel, selectedId, onSelect: options.onSelect}
      for (const layer of graph.layers) {
        const info = layerLabel(layer)
        const section = make(doc, 'section', null, 'dep-layer')
        section.dataset.layer = String(layer.index)
        if (layer.cycle) section.dataset.cycle = 'true'
        const heading = make(doc, 'h3', info.title)
        heading.id = 'dep-layer-' + layer.index
        section.setAttribute('aria-labelledby', heading.id)
        const head = make(doc, 'header', null, 'dep-layer-head')
        head.append(heading, make(doc, 'span', info.meta, 'dep-layer-meta'))
        section.append(head)
        const list = make(doc, 'ul', null, 'dep-nodes')
        for (const task of layer.tasks) {
          const item = make(doc, 'li', null, 'dep-node-item')
          item.append(taskNode(doc, task, context))
          list.append(item)
        }
        section.append(list)
        layers.append(section)
      }
      canvas.append(layers)
      scrollBox.append(canvas)
      view.append(scrollBox)
    }

    clearLayoutRetry(graphState.get(container))
    container.replaceChildren(view)
    graphState.set(container, {graph, canvas, svg, layoutRetries: 0})
    if (canvas) {
      const nextScroller = view.querySelector('.dep-scroll')
      if (scroll && nextScroller) {
        nextScroller.scrollLeft = scroll.left
        nextScroller.scrollTop = scroll.top
      }
      if (focused) {
        const target = [...view.querySelectorAll('.dep-node')].find(node => node.dataset.taskId === focused)
        if (target) target.focus({preventScroll: true})
      }
    }
    wireKeyboard(container)
    drawEdges(container)
    watchResize(container)
    scheduleDraw(container)
    return view
  }

  root.boardDependencies = {
    buildDependencyGraph,
    waitingSummary,
    layerLabel,
    graphStats,
    graphNotes,
    signature,
    renderDependencyGraph,
    emptyText: EMPTY_TEXT
  }
})(typeof window === 'undefined' ? globalThis : window)
