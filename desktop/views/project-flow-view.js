import {control, createTaskDetailDrawer, hasText, node, pendingFor, rows, statusInfo, textValue} from './task-detail-drawer.js'

const svgNamespace = 'http://www.w3.org/2000/svg'
const zooms = [0.25, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2]
const statuses = ['failed', 'blocked', 'quota', 'lost', 'approval', 'waiting_input', 'running', 'review',
  'waiting', 'queued', 'paused', 'rework', 'external', 'done', 'cancelled', 'unknown']
const blocked = new Set(['failed', 'blocked', 'quota', 'lost', 'waiting'])
const waitingForMe = new Set(['approval', 'waiting_input', 'review'])
const laneOrder = ['表现层', '应用层', '领域层', '基础设施']
const laneLabels = {presentation:'表现层', application:'应用层', domain:'领域层', infrastructure:'基础设施'}
const edgeLabels = {observed:'源码观测', declared:'配置声明', both:'源码观测 · 配置声明', call:'调用', data:'数据', event:'事件', unknown:'未知'}
const terminalStates = new Set(['done', 'cancelled', 'superseded'])
const milestonePattern = /\bM\d{2,4}\b/g
const modelById = entries => new Map(entries.map(row => [row.id, row]))
const idRows = values => rows(values).filter(row => hasText(row?.id))
const strings = values => rows(values).filter(hasText)
const clamp = (value, low, high) => Math.max(low, Math.min(high, value))
const legalStatus = k => statuses.includes(k) ? k : 'unknown'
const edgeState = source => source.state === 'running' ? 'active' : source.state === 'done' ? 'satisfied' :
  blocked.has(source.state) ? 'blocked' : 'pending'
const count = entries => entries.reduce((out, row) => {
  const key = legalStatus(row.state)
  out[key] = (out[key] ?? 0) + 1
  return out
}, {})

function svg(doc, tag, attributes) {
  const item = doc.createElementNS(svgNamespace, tag)
  for (const [name, value] of Object.entries(attributes)) item.setAttribute(name, String(value))
  return item
}
function rowChanges(current, updated, removed, order) {
  const map = modelById(current)
  for (const id of rows(removed)) map.delete(id)
  for (const row of idRows(updated)) map.set(row.id, row)
  if (!Array.isArray(order)) return [...map.values()]
  if (map.size !== order.length || new Set(order).size !== order.length || !order.every(id => map.has(id))) {
    throw Error('增量缺少实体，需要重建。')
  }
  return order.map(id => map.get(id))
}
function narrowSummary(raw, cursor = raw?.cursor) {
  if (raw?.version !== 1 || !Array.isArray(raw.tasks) || !Array.isArray(raw.runs) ||
      !Number.isSafeInteger(raw.highWaterSeq) || raw.highWaterSeq < 0) throw Error('服务未返回可识别的工单摘要。')
  return {...raw, cursor: cursor?.epoch === raw.epoch && cursor?.seq === raw.highWaterSeq ? cursor : null,
    tasks: idRows(raw.tasks), runs: idRows(raw.runs), recentEvents: rows(raw.recentEvents)}
}
function consumeDelta(state, delta) {
  if (delta?.mode === 'full_rebuild') return narrowSummary(delta.summary, delta.nextCursor ?? delta.summary?.cursor)
  if (delta?.mode !== 'delta' || state.epoch !== delta.epoch || state.highWaterSeq !== delta.fromSeq ||
      !Number.isSafeInteger(delta.highWaterSeq) || delta.highWaterSeq < state.highWaterSeq) throw Error('增量游标不匹配。')
  if (delta.unchanged) {
    if (delta.highWaterSeq !== state.highWaterSeq) throw Error('缺少增量事件。')
    return narrowSummary(state, delta.nextCursor ?? state.cursor)
  }
  const order = delta.recentEventOrder ?? state.recentEvents.map(row => row.seq)
  const events = new Map([...state.recentEvents, ...rows(delta.newEvents), ...rows(delta.changedRecentEvents)]
    .map(row => [row.seq, row]))
  if (!Array.isArray(delta.pendingRequests) || !order.every(seq => events.has(seq))) throw Error('增量窗口不完整。')
  return narrowSummary({...state, ...delta.meta,
    highWaterSeq: delta.highWaterSeq, counts: delta.counts, pendingRequests: delta.pendingRequests,
    tasks: rowChanges(state.tasks, delta.changedTasks, delta.removedTaskIds, delta.taskOrder),
    runs: rowChanges(state.runs, delta.changedRuns, delta.removedRunIds, delta.runOrder),
    recentEvents: order.map(seq => events.get(seq))
  }, delta.nextCursor)
}
// Ignore accounting ticks only after applying their cursor. A task, run state,
// dependency, milestone or pending request in the same batch still needs paint.
function telemetryOnly(previous, next, delta) {
  const events = [...rows(delta?.newEvents), ...rows(delta?.changedRecentEvents)]
  if (delta?.mode !== 'delta' || !events.length ||
      !events.every(e => e.type === 'usage' || e.type === 'quota')) return false
  const same = (a,b) => a === b || JSON.stringify(a) === JSON.stringify(b)
  const sameRows = (a,b,ignore) => a.length === b.length && a.every((row,i) =>
    row === b[i] || same(ignore(row),ignore(b[i])))
  return sameRows(previous.tasks,next.tasks,({cost,updatedAt,...task}) => task) &&
    sameRows(previous.runs,next.runs,({usage,quota,updatedAt,...run}) => run) &&
    ['project','milestones','profiles','pendingRequests'].every(key => same(previous[key],next[key]))
}

function taskModel(snapshot, statusMap) {
  if (!snapshot) return {nodes:[], edges:[], milestones:[], currentMilestoneId:null}
  const latest = new Map(), approvals = new Map(), byRun = modelById(snapshot.runs)
  for (const run of snapshot.runs) if (!latest.has(run.taskId)) latest.set(run.taskId, run)
  for (const req of pendingFor(snapshot.runs, snapshot.recentEvents, rows(snapshot.pendingRequests))) {
    if (!approvals.has(req.run.taskId)) approvals.set(req.run.taskId, [])
    approvals.get(req.run.taskId).push(req)
  }
  const stagesByTask = new Map()
  const stages = rows(snapshot.milestones?.stages).filter(s => hasText(s?.id)).map(stage => {
    for (const tid of [...strings(stage.taskIds), ...idRows(stage.tasks).map(t => t.id)]) {
      if (!stagesByTask.has(tid)) stagesByTask.set(tid, new Set())
      stagesByTask.get(tid).add(stage.id)
    }
    const caption = hasText(stage.displayId) && stage.displayId !== stage.id ? stage.displayId + '（' + stage.id + '）' : stage.id
    return {id:stage.id, displayId:textValue(stage.displayId,stage.id), caption, title:textValue(stage.title, stage.id), status:textValue(stage.status, '')}
  })
  const profiles = modelById(idRows(snapshot.profiles))
  const nodes = snapshot.tasks.map(task => {
    const run = byRun.get(task.latestRunId) ?? latest.get(task.id)
    const requests = approvals.get(task.id) ?? []
    const [state, stateLabel] = statusInfo(task, run, requests, statusMap)
    const profile = run?.profile ?? profiles.get(task.profileId)
    const meta = [task.id, profile?.name ?? task.profileId, run?.reportedModel ?? profile?.model ?? profile?.adapter]
      .filter(hasText).map(value => textValue(value)).join(' · ')
    const deps = [...new Set(strings(task.dependencies))]
    const summary = [blocked.has(state) ? (task.errorPreview ?? run?.errorPreview) : null,
      requests.length ? '有 ' + requests.length + ' 条待处理请求' : null].filter(hasText).join(' · ')
    const titleStr = textValue(task.title)
    const milestoneIds = stagesByTask.get(task.id) ?? new Set(titleStr.match(milestonePattern) ?? [])
    return {id:task.id, title:titleStr, state, stateLabel, meta, deps, milestoneIds,
      priority:Number(task.priority) || 0, summary:textValue(summary, ''), pending:requests.length}
  })
  const ids = modelById(nodes)
  const edges = nodes.flatMap(task => task.deps.filter(dep => ids.has(dep)).map(dep => ({
    from:dep, to:task.id, state:edgeState(ids.get(dep)), relation:ids.get(dep).stateLabel
  })))
  return {nodes, edges, milestones:stages, groups:idRows(snapshot.milestones?.groups), currentMilestoneId:hasText(snapshot.milestones?.currentId) ? snapshot.milestones.currentId : null}
}
function businessModel(result, taskRows, statusMap) {
  if (!result?.configured || !Array.isArray(result?.graph?.modules)) return {nodes:[], edges:[]}
  const ids = modelById(taskRows)
  const nodes = idRows(result.graph.modules).map(module => {
    const tasks = idRows(module.tasks).map(task => {
      const live = ids.get(task.id)
      const [state, stateLabel] = statusInfo(task, null, [], statusMap)
      return live ?? {id:task.id, title:textValue(task.title), state, stateLabel}
    })
    const lane = hasText(module.lane) ? laneLabels[module.lane] ?? textValue(module.lane) : '泳道未知'
    const category = Number.isInteger(module.category) && module.category >= 1 && module.category <= 8 ? module.category : 8
    const iconName = hasText(module.icon) ? textValue(module.icon) : ''
    const dependencies = rows(module.observedDependencies).filter(item => hasText(item?.moduleId))
    const paths = strings(module.sourcePaths).map(value => textValue(value))
    const accepted = rows(module.acceptedCommits).filter(row => hasText(row?.sha))
    const known = module.evidenceStatus === 'verified'
    return {id:module.id, title:textValue(module.name), lane, category, categoryKnown:category === module.category, iconName,
      state:known ? 'done' : 'unknown', stateLabel:known ? '证据已核实' : '证据未知',
      meta:paths[0] ?? '源码路径未知', summary:textValue(module.description, ''), paths,
      declarations:strings(module.paths).map(value => textValue(value)), tasks, counts:count(tasks),
      unknownReasons:strings(module.unknownReasons).map(value => textValue(value)), dependencies, accepted}
  })
  const modules = modelById(nodes)
  // Deduplicate declared + observed edges between the same (from, to) module pair.
  const merged = new Map()
  for (const edge of rows(result.graph.edges)) {
    if (!modules.has(edge?.from) || !modules.has(edge?.to) || edge.from === edge.to) continue
    const pairKey = edge.from + '->' + edge.to
    const kind = ['declared', 'observed'].includes(edge.kind) ? edge.kind : 'unknown'
    const evidence = rows(edge.evidence).map(item => textValue(item?.path) + ':' + textValue(item?.line) + ' → ' + textValue(item?.targetPath))
    const prev = merged.get(pairKey)
    if (!prev) {
      merged.set(pairKey, {
        from: edge.from,
        to: edge.to,
        kinds: new Set([kind]),
        kind,
        relation: edgeLabels[edge.relationship] ?? edgeLabels[kind] ?? edgeLabels.unknown,
        state: edge.evidence === 'unknown' ? 'pending' : 'default',
        evidence,
      })
    } else {
      prev.kinds.add(kind)
      if (prev.kinds.has('observed') && prev.kinds.has('declared')) prev.relation = edgeLabels.both
      if (edge.evidence !== 'unknown') prev.state = 'default'
      if (evidence.length) prev.evidence = [...new Set([...prev.evidence, ...evidence])]
    }
  }
  const edges = [...merged.values()].map(({kinds: _, ...edge}) => edge)
  return {nodes, edges}
}

// Kahn layering uses the complete task graph, not the current filter result.
// Unresolvable nodes are kept visible as an explicit fallback column rather than looping.
function dependencyLayers(nodes, edges) {
  const inDegree = new Map(nodes.map(row => [row.id, 0]))
  const outgoing = new Map(nodes.map(row => [row.id, []]))
  for (const edge of edges) {
    inDegree.set(edge.to, inDegree.get(edge.to) + 1)
    outgoing.get(edge.from).push(edge.to)
  }
  const queue = nodes.filter(row => !inDegree.get(row.id)).map(row => row.id)
  const ranks = new Map(queue.map(id => [id, 0]))
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]
    for (const next of outgoing.get(id)) {
      ranks.set(next, Math.max(ranks.get(next) ?? 0, ranks.get(id) + 1))
      inDegree.set(next, inDegree.get(next) - 1)
      if (!inDegree.get(next)) queue.push(next)
    }
  }
  let max = 0
  for (const id of queue) max = Math.max(max, ranks.get(id))
  return new Map(nodes.map(row => [row.id, inDegree.get(row.id) > 0 ? null : ranks.get(row.id) ?? max]))
}
function metrics(container) {
  const css = container.ownerDocument.defaultView?.getComputedStyle?.(container)
  function token(name, geometryFallback) {
    const value = Number.parseFloat(css?.getPropertyValue('--ao-' + name))
    // Geometry in SVG user units for headless tests; the desktop reads frozen CSS tokens.
    return value > 0 && Number.isFinite(value) ? value : geometryFallback
  }
  return {
    snap:token('space-2', 8), pad:token('graph-biz-lane-pad', 16), header:token('control-h-sm', 28),
    taskW:token('graph-dag-node-w', 232), taskH:token('graph-dag-node-h', 64),
    modW:token('graph-biz-node-w', 192), modH:token('graph-biz-node-h', 60),
    colGap:token('graph-dag-col-gap', 72), rowGap:token('graph-dag-row-gap', 12),
    miniW:token('graph-minimap-w', 168), miniH:token('graph-minimap-h', 104),
    arrow:token('space-1-5', 6), css
  }
}
function layout(model, visible, mode, m) {
  const positions = new Map(), labels = []
  let width = m.pad * 2, height = m.pad * 2
  const snap = value => Math.round(value / m.snap) * m.snap
  const place = (id,x,y,w,h) => {
    x = snap(x); y = snap(y)
    positions.set(id, {id,x,y,w,h})
    width = Math.max(width,x + w + m.pad)
    height = Math.max(height,y + h + m.pad)
  }
  if (mode === 'tasks') {
    const ranks = dependencyLayers(model.nodes, model.edges)
    const groups = Map.groupBy(visible, item => ranks.get(item.id))
    const layers = [...groups.keys()].filter(value => value !== null).sort((a, b) => a - b)
    if (groups.has(null)) layers.push(null)
    const maxPerCol = 8
    let colCursor = 0
    for (const layer of layers) {
      const ordered = groups.get(layer).slice().sort((a, b) => statuses.indexOf(a.state) - statuses.indexOf(b.state) ||
        b.priority - a.priority || a.id.localeCompare(b.id))
      // Wrap tall single-layer root lists (e.g. 24+ items in a milestone) into tidy side-by-side columns.
      const subCols = ordered.length > maxPerCol && layers.length === 1 ? Math.min(4, Math.ceil(ordered.length / maxPerCol)) : 1
      const perCol = Math.ceil(ordered.length / subCols)
      const baseX = m.pad + colCursor * (m.taskW + m.colGap)
      labels.push({text:(layer === null ? '环或依赖未定' : '第 ' + layer + ' 层') + ' · ' + ordered.length + ' 项', x:baseX, y:m.pad})
      for (const [index, item] of ordered.entries()) {
        const subCol = Math.floor(index / perCol)
        const subRow = index % perCol
        const x = m.pad + (colCursor + subCol) * (m.taskW + m.colGap)
        place(item.id, x, m.pad + m.header + subRow * (m.taskH + m.rowGap), m.taskW, m.taskH)
      }
      colCursor += subCols
    }
  } else {
    const grouped = Map.groupBy(visible, item => item.lane)
    const orderedLanes = [...laneOrder.filter(name => grouped.has(name)),
      ...[...grouped.keys()].filter(name => !laneOrder.includes(name))]
    const laneH = Math.max(140, m.pad * 2 + m.header + m.modH + m.rowGap * 2)
    const maxCols = Math.max(3, ...orderedLanes.map(name => Math.min(4, grouped.get(name).length)))
    const canvasW = Math.max(880, m.pad * 2 + 120 + maxCols * m.modW + (maxCols - 1) * m.colGap)
    width = canvasW
    let y = 0
    for (const lane of orderedLanes) {
      const group = grouped.get(lane)
      const columns = Math.min(4, group.length)
      const rowCount = Math.ceil(group.length / columns)
      const laneHeight = Math.max(laneH, m.pad * 2 + m.header + rowCount * (m.modH + m.rowGap))
      labels.push({text:lane, x:0, y, height:laneHeight})
      for (const [index, item] of group.entries()) {
        const row = Math.floor(index / columns)
        const rowItems = Math.min(columns, group.length - row * columns)
        const rowW = rowItems * m.modW + (rowItems - 1) * m.colGap
        const startX = Math.max(m.pad + 96, Math.round((canvasW - rowW) / 2))
        place(item.id, startX + (index % columns) * (m.modW + m.colGap),
          y + m.pad + m.header + row * (m.modH + m.rowGap), m.modW, m.modH)
      }
      y += laneHeight
    }
    height = Math.max(height, y)
  }
  return {positions, labels, width, height}
}
function businessEdgeMeta(edges, visibleNodes, labels) {
  const laneIndex = new Map(labels.map((label, idx) => [label.text, idx]))
  const nodeLane = new Map(visibleNodes.map(item => [item.id, laneIndex.get(item.lane) ?? 0]))
  const pairs = new Set(edges.map(edge => edge.from + '->' + edge.to))
  const filterSecondary = visibleNodes.length > 4
  return edges.map(edge => {
    const fromLane = nodeLane.get(edge.from) ?? 0
    const toLane = nodeLane.get(edge.to) ?? 0
    const diff = toLane - fromLane
    const reversePair = pairs.has(edge.to + '->' + edge.from)
    const upward = diff < 0
    const skip = diff > 1
    const reverseSameLane = diff === 0 && reversePair && edge.from.localeCompare(edge.to) > 0
    const secondary = filterSecondary && (upward || skip || reverseSameLane)
    return { upward, skip, reversePair, reverseSameLane, secondary }
  })
}
function edgeGeometry(source, target, business, m, index = 0, meta = null) {
  const arrow = m.arrow
  if (!business) {
    const x = source.x + source.w, y = source.y + source.h / 2
    const tx = target.x, ty = target.y + target.h / 2
    const bend = Math.max(m.colGap / 2, (tx - x) / 2)
    const path = 'M' + x + ' ' + y + ' C' + (x + bend) + ' ' + y + ' ' + (tx - bend) + ' ' + ty + ' ' + tx + ' ' + ty
    const arrowPath = 'M' + (tx - arrow) + ' ' + (ty - arrow / 2) + ' L' + tx + ' ' + ty + ' L' + (tx - arrow) + ' ' + (ty + arrow / 2) + ' Z'
    return {path, arrowPath, upward: false}
  }
  // Business Architecture: Opus 5.5 top-to-bottom orthogonal swimlane routing
  const offset = ((index % 5) - 2) * 14
  if (target.y > source.y + source.h * 0.5) {
    const sx = source.x + source.w / 2 + offset
    const sy = source.y + source.h
    const tx = target.x + target.w / 2 + offset * 0.5
    const ty = target.y
    const midY = sy + Math.max(16, Math.min(28, (ty - sy) * 0.45)) + (index % 3) * 5
    const path = 'M' + sx + ' ' + sy + ' V' + midY + ' H' + tx + ' V' + ty
    const arrowPath = 'M' + (tx - arrow / 2) + ' ' + (ty - arrow) + ' L' + tx + ' ' + ty + ' L' + (tx + arrow / 2) + ' ' + (ty - arrow)
    return {path, arrowPath, upward: false}
  }
  if (target.y + target.h * 0.5 < source.y) {
    // Upward dependency (lower layer referencing upper layer): subtle side channel
    const sx = source.x + source.w / 2 + offset
    const sy = source.y
    const tx = target.x + target.w / 2 + offset * 0.5
    const ty = target.y + target.h
    const midY = sy - Math.max(14, Math.min(24, (sy - ty) * 0.45)) - (index % 3) * 4
    const path = 'M' + sx + ' ' + sy + ' V' + midY + ' H' + tx + ' V' + ty
    const arrowPath = 'M' + (tx - arrow / 2) + ' ' + (ty + arrow) + ' L' + tx + ' ' + ty + ' L' + (tx + arrow / 2) + ' ' + (ty + arrow)
    return {path, arrowPath, upward: true}
  }
  // Same swimlane: clean horizontal connector (offset bidirectional pairs so arrows never collide)
  const dir = target.x < source.x ? -1 : 1
  const sameOffset = meta?.reversePair ? (dir === 1 ? -8 : 8) : 0
  const sx = source.x + (dir === 1 ? source.w : 0), sy = source.y + source.h / 2 + sameOffset
  const tx = target.x + (dir === 1 ? 0 : target.w), ty = target.y + target.h / 2 + sameOffset
  const bend = sx + dir * Math.max(16, m.colGap / 2)
  const path = 'M' + sx + ' ' + sy + ' H' + bend + ' V' + ty + ' H' + tx
  const arrowPath = 'M' + (tx - dir * arrow) + ' ' + (ty - arrow / 2) + ' L' + tx + ' ' + ty + ' L' + (tx - dir * arrow) + ' ' + (ty + arrow / 2)
  return {path, arrowPath, upward: false}
}
function pos(el, x, y) {
  // Only geometry uses CSP-safe custom properties. All visual lengths/tones live in tokens/CSS.
  el.style.setProperty('--_x', String(x))
  el.style.setProperty('--_y', String(y))
}
function select(doc, label, options, change) {
  const wrapper = node(doc, 'label', 'ao-flow-field', label)
  const input = node(doc, 'select', 'ao-flow-input')
  for (const [key, name] of options) {
    const option = node(doc, 'option', null, name)
    option.value = key
    input.append(option)
  }
  input.addEventListener('change', () => change(input.value))
  wrapper.append(input)
  return wrapper
}
function projectKey(path) {
  if (!hasText(path)) return null
  return /^[a-z]:[\\/]/i.test(path) ? path.replaceAll('\\','/').toLowerCase() : path
}

/**
 * Mount with tokens.css and flow-views.css. Bind call to one project for this
 * instance: dispose and remount on project switch, rather than swapping its RPC target.
 * The renderer host may pass the shared status-map.js exports and a task selection
 * callback; without that callback this component owns a detail drawer.
 */
export function createProjectFlowView({container, call, onSelectTask, onAction, statusMap, initialMode = 'tasks'}) {
  const doc = container.ownerDocument
  const m = metrics(container)
  const root = node(doc, 'section', 'ao-flow')
  const controls = node(doc, 'div', 'ao-flow-controls')
  const milestoneStrip = node(doc, 'div', 'ao-flow-milestones')
  milestoneStrip.setAttribute('aria-label', '按里程碑筛选')
  milestoneStrip.hidden = true
  const screen = node(doc, 'div', 'ao-flow-graph')
  screen.setAttribute('role', 'group')
  const viewport = node(doc, 'div', 'ao-flow-viewport')
  viewport.tabIndex = -1
  const stage = node(doc, 'div', 'ao-flow-stage')
  const edgeLayer = svg(doc,'svg',{class:'ao-flow-edges','aria-label':'依赖连线'})
  const canv = node(doc, 'canvas', 'ao-flow-edge-canvas')
  canv.hidden = true
  canv.setAttribute('aria-hidden', 'true')
  const nodeLayer = node(doc, 'div', 'ao-flow-nodes')
  const toolBar = node(doc, 'div', 'ao-flow-toolbar')
  toolBar.setAttribute('aria-label', '画布工具')
  const legend = node(doc, 'ul', 'ao-flow-legend')
  legend.setAttribute('aria-label', '图例')
  const minimap = svg(doc,'svg',{class:'ao-flow-minimap','aria-hidden':'true'})
  const compact = node(doc, 'div', 'ao-flow-table')
  const message = node(doc, 'p', 'ao-flow-notice')
  message.setAttribute('role', 'status')
  const moduleDetails = node(doc,'aside','ao-flow-module-detail')
  moduleDetails.setAttribute('aria-label','业务模块详情')
  moduleDetails.hidden = true
  const taskButton = control(doc, '工单依赖图', () => setView('tasks'))
  const bizButton = control(doc, '业务模块图', () => setView('business'))
  const refreshButton = control(doc, '刷新', () => refresh({forceBusiness:true}))
  const search = node(doc, 'input', 'ao-flow-input')
  search.type = 'search'
  search.placeholder = '标题、工单 ID 或配置'
  const searchLabel = node(doc,'label','ao-flow-field','关键词')
  searchLabel.append(search)
  let current = null, business = null, project = null, inflight = null, businessFlight = null
  let businessStale = false
  let destroyed = false, mode = initialMode === 'business' ? 'business' : 'tasks', tabular = false, query = '', filter = '', attention = ''
  let taskScope = 'auto', showHistoryMilestones = false
  const collapsed = new Map()
  let selected = null, keyboard = null, hovered = null, drag = null, space = false
  let tx = 0, ty = 0, scale = 1, showMini = null, showLegend = true, showAllEdges = false
  let model = {nodes:[], edges:[]}, visible = [], state = layout(model, [], mode, m)
  let positionKey = '', tableKey = '', moduleKey = '', edgeKey = '', rendered = new Map()
  let tableSort = 'title', lastCanvasPaths = [], miniView
  const drawer = onSelectTask ? null : createTaskDetailDrawer({container, call, onAction, statusMap})
  const openTask = (id, trigger) => onSelectTask ? onSelectTask(id, trigger) : drawer.open(id, trigger)

  const statusFilter = select(doc,'状态',[['','全部'], ...statuses.map(key => [key,statusInfo({status:key},null,[],statusMap)[1]])],
    value => { filter = value; render() })
  const attentionFilter = select(doc,'关注',[['','全部'],['blocked','仅阻塞'],['attention','仅待我处理']],
    value => { attention = value; render() })
  const listButton = control(doc,'列表视图', () => { tabular = !tabular; render() })
  search.addEventListener('input', () => { query = String(search.value).trim().toLocaleLowerCase(); render() })
  const clear = control(doc,'清空筛选', () => {
    query = filter = attention = search.value = ''
    statusFilter.children[0].value = attentionFilter.children[0].value = ''
    taskScope = 'all'
    render()
  })
  controls.append(taskButton,bizButton,searchLabel,statusFilter,attentionFilter,clear,refreshButton,listButton)
  const percent = control(doc,'100%', () => zoom(1))
  percent.setAttribute('aria-label','恢复 100% 缩放')
  const allEdgesButton = control(doc,'全部连线', () => {
    showAllEdges = !showAllEdges
    allEdgesButton.setAttribute('aria-pressed', String(showAllEdges))
    screen.dataset.showAllEdges = String(showAllEdges)
    drawCanvas()
  })
  allEdgesButton.setAttribute('aria-pressed','false')
  allEdgesButton.hidden = mode !== 'business'
  const miniButton = control(doc,'迷你图', () => { showMini = minimap.hasAttribute('hidden'); updateMinimap() })
  const legendButton = control(doc,'图例', () => { showLegend = !showLegend; legend.hidden = !showLegend
    legendButton.setAttribute('aria-pressed',String(showLegend)) })
  toolBar.append(control(doc,'缩小',() => step(-1)),percent,control(doc,'放大',() => step(1)),
    control(doc,'适应画布',fit),allEdgesButton,miniButton,legendButton)
  legendButton.setAttribute('aria-pressed','true')
  stage.append(edgeLayer,nodeLayer)
  viewport.append(canv,stage)
  screen.append(viewport,toolBar,legend,minimap)
  root.append(controls,milestoneStrip,message,screen,compact,moduleDetails)
  container.append(root)

  function activeTaskScope(tasksModel) {
    if (taskScope !== 'auto') return taskScope
    return tasksModel.nodes.length > 24 ? 'focus' : 'all'
  }
  function focusedTaskIds(tasksModel) {
    const keep = new Set()
    const currentMs = tasksModel.currentMilestoneId
    const hasEdge = new Set(tasksModel.edges.flatMap(edge => [edge.from, edge.to]))
    for (const item of tasksModel.nodes) {
      if (!terminalStates.has(item.state)) keep.add(item.id)
      else if (currentMs && item.milestoneIds.has(currentMs) && hasEdge.has(item.id)) keep.add(item.id)
    }
    // Include immediate upstream/downstream neighbors of focused nodes so edges stay meaningful.
    for (const edge of tasksModel.edges) {
      if (keep.has(edge.from) || keep.has(edge.to)) { keep.add(edge.from); keep.add(edge.to) }
    }
    if (!keep.size && currentMs) {
      for (const item of tasksModel.nodes) if (item.milestoneIds.has(currentMs)) keep.add(item.id)
    }
    if (!keep.size) for (const item of tasksModel.nodes.slice(0, 16)) keep.add(item.id)
    return keep
  }
  function syncMilestoneStrip(tasksModel) {
    if (taskScope.startsWith('ms:') && !tasksModel.milestones.some(st => taskScope === 'ms:' + st.id)) taskScope = 'auto'
    if (mode !== 'tasks' || (tasksModel.nodes.length <= 24 && !tasksModel.milestones.length)) {
      milestoneStrip.hidden = true
      return
    }
    milestoneStrip.hidden = false
    const scope = activeTaskScope(tasksModel)
    const countsByMs = new Map()
    for (const item of tasksModel.nodes) {
      for (const id of item.milestoneIds) {
        if (!countsByMs.has(id)) countsByMs.set(id, new Set())
        countsByMs.get(id).add(item.id)
      }
    }
    const total = stages => new Set(stages.flatMap(st => [...(countsByMs.get(st.id) ?? [])])).size
    const focused = doc.activeElement?.dataset?.msKey
    const focusCount = focusedTaskIds(tasksModel).size
    const items = []
    const chip = (label, active, onClick) => {
      const b = control(doc, label, onClick, 'ao-chip-btn')
      b.setAttribute('aria-pressed', String(active))
      return b
    }
    items.push(chip('当前聚焦 · ' + focusCount, scope === 'focus', () => { taskScope = 'focus'; render() }))
    const stageChip = st => {
      const key = 'ms:' + st.id
      const label = st.caption + (st.id === tasksModel.currentMilestoneId ? ' · 优先' : '') +
        ' (' + (countsByMs.get(st.id)?.size ?? 0) + ')'
      const button = chip(label,scope === key,() => { taskScope = key; render() })
      button.dataset.msKey = key
      button.title = st.id + ' · ' + st.title + ' · ' + st.status
      items.push(button)
    }
    const remaining = modelById(tasksModel.milestones)
    for (const group of rows(tasksModel.groups)) {
      const members = []
      for (const id of strings(group.stageIds)) {
        if (remaining.has(id)) members.push(remaining.get(id))
        remaining.delete(id)
      }
      if (!members.length) continue
      const closed = collapsed.get(group.id) ?? group.defaultCollapsed === true
      const chosen = members.find(st => scope === 'ms:' + st.id)
      const range = members[0].displayId + (members.length > 1 ? '–' + members.at(-1).displayId : '')
      const label = group.id + ' · ' + range + ' (' + total(members) + ')' +
        (closed && chosen ? ' · 已选 ' + chosen.caption : '') + (closed ? ' ▾' : ' ▴')
      const toggle = chip(label,closed && !!chosen,() => {
        collapsed.set(group.id,!closed)
        syncMilestoneStrip(tasksModel)
      })
      toggle.dataset.msKey = 'version:' + group.id
      toggle.setAttribute('aria-expanded',String(!closed))
      toggle.title = [group.label,members.map(st => st.id).join('、'),'计划已验收 ' + (group.counts?.accepted ?? '未知'),
        '证据已核验 ' + (group.verifiedCount ?? '未知')].filter(hasText).join(' · ')
      items.push(toggle)
      if (!closed) members.forEach(stageChip)
    }
    // 无版本标题的项目继续使用原来的历史阶段入口，混合计划也不丢未分组阶段。
    const ungrouped = [...remaining.values()]
    const archivedStages = ungrouped.filter(s => s.id !== tasksModel.currentMilestoneId && s.status === '已验收')
    for (const st of ungrouped) {
      if (st.id === tasksModel.currentMilestoneId || (st.status !== '已验收' && (countsByMs.has(st.id) || scope === 'ms:' + st.id))) stageChip(st)
    }
    if (archivedStages.length) {
      const chosen = archivedStages.find(st => scope === 'ms:' + st.id)
      const label = showHistoryMilestones ? '收起历史里程碑 ▴' :
        '历史里程碑 M01–' + archivedStages.at(-1).id + ' (' + total(archivedStages) + ')' +
        (chosen ? ' · 已选 ' + chosen.id : '') + ' ▾'
      const history = chip(label,showHistoryMilestones || !!chosen,() => {
        showHistoryMilestones = !showHistoryMilestones
        syncMilestoneStrip(tasksModel)
      })
      history.dataset.msKey = 'history'
      history.setAttribute('aria-expanded',String(showHistoryMilestones))
      items.push(history)
      if (showHistoryMilestones) archivedStages.forEach(stageChip)
    }
    items.push(chip('全部工单 · ' + tasksModel.nodes.length, scope === 'all', () => { taskScope = 'all'; render() }))
    milestoneStrip.replaceChildren(...items)
    if (focused) items.find(item => item.dataset.msKey === focused)?.focus()
  }

  let currentFocusSet = null
  function filtered(item) {
    if (mode === 'tasks') {
      const scope = activeTaskScope(model)
      if (scope.startsWith('ms:') && !item.milestoneIds.has(scope.slice(3))) return false
      if (scope === 'focus' && (taskScope !== 'auto' || (!query && !filter && !attention)) &&
          currentFocusSet && !currentFocusSet.has(item.id)) return false
      if ((filter && item.state !== filter) || (attention === 'blocked' && !blocked.has(item.state)) ||
          (attention === 'attention' && !waitingForMe.has(item.state))) return false
    }
    if (mode === 'business' && ((filter && !item.tasks.some(task => task.state === filter)) ||
        (attention === 'blocked' && !item.tasks.some(task => blocked.has(task.state))) ||
        (attention === 'attention' && !item.tasks.some(task => waitingForMe.has(task.state))))) return false
    return !query || [item.id,item.title,item.meta,item.summary,item.lane,...(item.tasks ?? []).flatMap(task => [task.id,task.title])]
      .filter(hasText).some(value => value.toLocaleLowerCase().includes(query))
  }
  function setSelection(id, trigger) {
    if (destroyed || !visible.some(item => item.id === id)) return
    selected = keyboard = id
    decorate()
    if (mode === 'tasks') return openTask(id, trigger)
    syncModule()
    updateHighlight()
  }
  function decorate() {
    for (const [id, entry] of rendered) {
      entry.button.setAttribute('aria-pressed',String(id === selected))
      entry.button.tabIndex = id === keyboard ? 0 : -1
    }
  }
  function updateHighlight() {
    const activeId = hovered ?? (mode === 'business' ? selected : null)
    const from = new Map(), to = new Map(), links = visibleEdges()
    const append = (map, key, value) => map.has(key) ? map.get(key).push(value) : map.set(key,[value])
    for (const edge of links) { append(from,edge.from,edge.to); append(to,edge.to,edge.from) }
    const related = new Set(activeId === null ? [] : [activeId])
    if (activeId !== null && mode === 'tasks') {
      for (const direction of [from,to]) {
        const visited = new Set([activeId]), queue = [activeId]
        for (let i = 0; i < queue.length; i++) for (const next of direction.get(queue[i]) ?? []) {
          if (!visited.has(next)) { visited.add(next); related.add(next); queue.push(next) }
        }
      }
    } else if (activeId !== null) for (const next of [...(from.get(activeId) ?? []),...(to.get(activeId) ?? [])]) related.add(next)
    screen.toggleAttribute('data-hovering', activeId !== null)
    for (const [key, entry] of rendered) entry.button.toggleAttribute('data-related',related.has(key))
    for (const vertex of edgeLayer.children) {
      const connected = activeId !== null && (mode === 'business'
        ? (vertex.dataset.from === activeId || vertex.dataset.to === activeId)
        : (related.has(vertex.dataset.from) && related.has(vertex.dataset.to)))
      vertex.toggleAttribute('data-related',connected)
    }
  }
  function hover(id) {
    hovered = id
    updateHighlight()
  }
  function visibleEdges() {
    return model.edges.filter(edge => state.positions.has(edge.from) && state.positions.has(edge.to))
  }
  function center(id) {
    const point = state.positions.get(id)
    if (!point) return
    tx = viewport.clientWidth / 2 - (point.x + point.w / 2) * scale
    ty = viewport.clientHeight / 2 - (point.y + point.h / 2) * scale
    transform()
  }
  function ensureVisible(id) {
    const point = state.positions.get(id)
    if (!point) return
    const margin = m.header
    if (tx + point.x * scale < margin || tx + (point.x + point.w) * scale > viewport.clientWidth - margin ||
        ty + point.y * scale < margin || ty + (point.y + point.h) * scale > viewport.clientHeight - margin) center(id)
  }
  function navigate(event, id) {
    const key = event.key
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(key)) return
    event.preventDefault()
    const at = state.positions.get(id)
    const graphEdges = visibleEdges()
    let candidates
    if (mode === 'tasks' && ['ArrowLeft','ArrowRight'].includes(key)) {
      candidates = graphEdges.flatMap(edge => key === 'ArrowRight' && edge.from === id ? [edge.to]
        : key === 'ArrowLeft' && edge.to === id ? [edge.from] : []).map(id => state.positions.get(id))
    } else {
      candidates = [...state.positions.values()].filter(point => {
        if (mode === 'tasks' && at.x !== point.x) return false
        return key === 'ArrowLeft' ? point.x < at.x : key === 'ArrowRight' ? point.x > at.x
          : key === 'ArrowUp' ? point.y < at.y : point.y > at.y
      })
    }
    const target = candidates.sort((a, b) => (Math.abs(a.x-at.x) + Math.abs(a.y-at.y)) -
      (Math.abs(b.x-at.x) + Math.abs(b.y-at.y)))[0]
    if (target) { keyboard = target.id; decorate(); rendered.get(target.id)?.button.focus(); ensureVisible(target.id) }
  }
  function syncTaskNode(item, entry) {
    const info = [item.title,item.state,item.stateLabel,item.meta,item.summary,item.pending,item.deps]
    const stamp = JSON.stringify(info)
    if (entry.stamp === stamp) return
    entry.stamp = stamp
    const b = entry.button
    b.dataset.taskId = item.id
    b.dataset.status = item.state
    b.title = [item.title,item.stateLabel,item.summary].filter(Boolean).join(' · ')
    const caption = node(doc,'span','ao-flow-node-title',item.title)
    const status = node(doc,'span','ao-flow-state',item.stateLabel)
    const meta = node(doc,'span','ao-flow-node-meta',item.summary ? item.summary + ' · ' + item.meta : item.meta)
    meta.title = [item.meta,item.summary].filter(hasText).join(' · ')
    const bottom = node(doc,'span','ao-flow-node-bottom')
    bottom.append(meta)
    if (item.pending) bottom.append(node(doc,'span','ao-flow-count',item.pending > 99 ? '99+' : String(item.pending)))
    if (item.deps.length >= 2) bottom.append(node(doc,'span','ao-flow-join','◆'))
    b.replaceChildren(caption,status,bottom)
    b.setAttribute('aria-label',b.title)
  }
  function syncModuleNode(item, entry) {
    const stamp = JSON.stringify([item.title,item.meta,item.state,item.counts,item.category,item.categoryKnown,item.iconName])
    if (entry.stamp === stamp) return
    entry.stamp = stamp
    const b = entry.button
    b.dataset.status = item.state
    b.dataset.category = item.category
    b.title = item.title + ' · ' + item.lane + ' · ' + item.stateLabel
    const iconBox = node(doc,'span','ao-flow-module-icon')
    if (globalThis.AOBatonIcons?.icon) {
      iconBox.append(globalThis.AOBatonIcons.icon(item.iconName || 'package'))
    } else {
      iconBox.textContent = item.categoryKnown ? String(item.category) : '◇'
    }
    iconBox.setAttribute('aria-hidden','true')
    const wrapper = node(doc,'span','ao-flow-module-text')
    wrapper.append(node(doc,'span','ao-flow-node-title',item.title),node(doc,'span','ao-flow-node-meta',item.meta))
    const total = Object.values(item.counts).reduce((a,b) => a + b,0)
    const right = node(doc,'span','ao-flow-module-aside')
    if (item.state === 'unknown') right.append(node(doc,'span','ao-flow-module-unknown','未知'))
    right.append(node(doc,'span','ao-flow-count',String(total) + ' 单'))
    const bar = node(doc,'span','ao-flow-distribution')
    bar.setAttribute('aria-label','关联工单状态分布')
    for (const [kind,num] of Object.entries(item.counts)) {
      const seg = node(doc,'span','ao-flow-segment')
      seg.dataset.status = kind
      seg.style.setProperty('--_share',String(num / total))
      bar.append(seg)
    }
    b.replaceChildren(iconBox,wrapper,right,bar)
    b.setAttribute('aria-label',b.title + ' · ' + String(total) + ' 单')
  }

  function syncNodes(rebuild) {
    const hadFocus = [...rendered.values()].some(entry => entry.button === doc.activeElement)
    const point = state.positions
    if (rebuild) {
      rendered.clear()
      nodeLayer.replaceChildren()
      for (const label of state.labels) {
        const lane = node(doc,'span',label.height === undefined ? 'ao-flow-layer-name' : 'ao-flow-lane',label.text)
        pos(lane,label.x,label.y)
        if (label.height !== undefined) {
          lane.style.setProperty('--_w',String(state.width)); lane.style.setProperty('--_h',String(label.height))
        }
        nodeLayer.append(lane)
      }
      for (const item of visible) {
        const b = control(doc,'',event => setSelection(item.id,event.currentTarget),
          'ao-flow-node ' + (mode === 'tasks' ? 'dep-node ao-flow-task' : 'ao-flow-module'))
        const p = point.get(item.id)
        pos(b,p.x,p.y)
        if (p.y >= 0 && mode === 'tasks' && state.labels.some(label => label.x === p.x && label.text.startsWith('环或'))) {
          b.dataset.cycle = 'true'
        }
        b.addEventListener('keydown', event => navigate(event,item.id))
        b.addEventListener('pointerenter',() => hover(item.id))
        b.addEventListener('pointerleave',() => hover(null))
        b.addEventListener('focus',() => { keyboard = item.id; decorate() })
        nodeLayer.append(b)
        rendered.set(item.id,{button:b})
      }
    }
    for (const item of visible) {
      const entry = rendered.get(item.id)
      if (mode === 'tasks') syncTaskNode(item,entry)
      else syncModuleNode(item,entry)
    }
    decorate()
    if (rebuild) {
      hover(null)
      if (hadFocus) (rendered.get(keyboard)?.button ?? viewport).focus()
    }
  }
  function syncEdges(rebuild) {
    const edges = visibleEdges()
    const large = visible.length > 300 && typeof canv.getContext === 'function' && typeof globalThis.Path2D === 'function'
    canv.hidden = !large
    edgeLayer.toggleAttribute('hidden', large)
    screen.dataset.density = large ? 'large' : visible.length > 150 ? 'compact' : 'normal'
    const stamp = JSON.stringify([positionKey,edges])
    if (!rebuild && edgeKey === stamp) return
    edgeKey = stamp
    const bizMeta = mode === 'business' ? businessEdgeMeta(edges, visible, state.labels) : null
    const geometry = (edge, idx) => edgeGeometry(state.positions.get(edge.from),state.positions.get(edge.to),mode === 'business',m,idx,bizMeta?.[idx])
    if (large) {
      lastCanvasPaths = edges.map((edge, idx) => {
        const entry = geometry(edge, idx)
        return {edge, meta: bizMeta?.[idx], path:new globalThis.Path2D(entry.path), arrow:new globalThis.Path2D(entry.arrowPath)}
      })
      drawCanvas()
    } else {
      const existing = new Map([...edgeLayer.children].map(group => [group.dataset.link,group]))
      const keep = new Set()
      for (const [index, edge] of edges.entries()) {
        const key = JSON.stringify([edge.from,edge.to,edge.kind,index])
        const meta = bizMeta?.[index]
        keep.add(key)
        let group = existing.get(key)
        if (!group) {
          group = svg(doc,'g',{class:'ao-flow-edge-group','data-link':key,'data-from':edge.from,'data-to':edge.to})
          group.append(svg(doc,'path',{class:'ao-flow-edge dep-edge','data-from':edge.from,'data-to':edge.to}),
            svg(doc,'path',{class:'ao-flow-arrow'}),svg(doc,'title',{}))
          edgeLayer.append(group)
        }
        if (!existing.has(key) || rebuild) {
          const computed = geometry(edge, index)
          group.children[0].setAttribute('d',computed.path)
          group.children[1].setAttribute('d',computed.arrowPath)
          if (computed.upward) group.dataset.upward = 'true'
          else delete group.dataset.upward
        }
        if (meta?.secondary) group.dataset.secondary = 'true'
        else delete group.dataset.secondary
        if (meta?.skip) group.dataset.skip = 'true'
        else delete group.dataset.skip
        group.dataset.state = edge.state
        group.dataset.relation = edge.relation
        group.children[0].dataset.state = edge.state
        group.children[2].textContent = textValue(edge.from) + ' → ' + textValue(edge.to) + ' · ' + edge.relation +
          (edge.evidence?.length ? ' · ' + edge.evidence.join('；') : '')
      }
      for (const [key,obsolete] of existing) if (!keep.has(key)) obsolete.remove()
      updateHighlight()
    }
    legend.replaceChildren()
    const lineLabels = {pending:'尚未满足 / 证据未知', active:'上游运行中', satisfied:'已满足', blocked:'上游阻塞', default:'已标注关系'}
    for (const value of new Set(visible.map(item => item.stateLabel))) legend.append(node(doc,'li',null,value))
    for (const value of new Set(edges.map(edge => mode === 'tasks' ? lineLabels[edge.state] : edge.relation))) {
      legend.append(node(doc,'li',null,value))
    }
  }
  function drawCanvas() {
    if (canv.hidden) return
    const ctx = canv.getContext('2d')
    if (!ctx) return
    const w = viewport.clientWidth, h = viewport.clientHeight
    const density = doc.defaultView?.devicePixelRatio ?? 1
    const rw = Math.max(1,Math.round(w * density)), rh = Math.max(1,Math.round(h * density))
    if (canv.width !== rw) canv.width = rw
    if (canv.height !== rh) canv.height = rh
    ctx.setTransform(density,0,0,density,0,0)
    ctx.clearRect(0,0,w,h)
    ctx.translate(tx,ty)
    ctx.scale(scale,scale)
    const css = doc.defaultView.getComputedStyle(container)
    const colors = Object.fromEntries(['default','pending','active','blocked','satisfied'].map(label =>
      [label,css.getPropertyValue('--ao-edge-' + label).trim()]))
    const width = Number.parseFloat(css.getPropertyValue('--ao-graph-edge-w'))
    ctx.lineWidth = width / scale
    for (const {edge,meta,path,arrow} of lastCanvasPaths) {
      if (mode === 'business' && !showAllEdges && meta?.secondary) continue
      ctx.strokeStyle = colors[edge.state]
      ctx.fillStyle = colors[edge.state]
      ctx.setLineDash(edge.state === 'pending' || edge.relation === edgeLabels.data ? [m.arrow,m.snap] :
        edge.relation === edgeLabels.event ? [m.arrow / 2,m.arrow] : [])
      ctx.stroke(path)
      ctx.setLineDash([])
      if (mode === 'business') ctx.stroke(arrow)
      else ctx.fill(arrow)
    }
  }
  let miniKey
  function updateMinimap() {
    const enabled = visible.length > 300 || (showMini ?? visible.length >= 15)
    minimap.toggleAttribute('hidden',!enabled)
    miniButton.setAttribute('aria-pressed',String(enabled))
    miniButton.disabled = visible.length > 300
    if (!enabled) return
    const ratio = Math.min(m.miniW / state.width,m.miniH / state.height)
    const stamp = JSON.stringify([positionKey,visible.map(row => [row.id,row.state])])
    if (miniKey !== stamp) {
      miniKey = stamp
      minimap.replaceChildren()
      minimap.setAttribute('viewBox','0 0 ' + m.miniW + ' ' + m.miniH)
      for (const item of visible) {
        const p = state.positions.get(item.id)
        minimap.append(svg(doc,'rect',{class:'ao-flow-mini-node','data-status':item.state,
          x:p.x * ratio,y:p.y * ratio,width:Math.max(m.arrow / 2,p.w * ratio),height:Math.max(1,p.h * ratio)}))
      }
      miniView = svg(doc,'rect',{class:'ao-flow-mini-viewport'})
      minimap.append(miniView)
    }
    miniView.setAttribute('x',String(clamp(-tx / scale * ratio,0,m.miniW)))
    miniView.setAttribute('y',String(clamp(-ty / scale * ratio,0,m.miniH)))
    miniView.setAttribute('width',String(Math.min(m.miniW,viewport.clientWidth / scale * ratio)))
    miniView.setAttribute('height',String(Math.min(m.miniH,viewport.clientHeight / scale * ratio)))
  }
  function transform() {
    pos(stage,tx,ty)
    stage.style.setProperty('--_zoom',String(scale))
    percent.textContent = Math.round(scale * 100) + '%'
    screen.dataset.zoom = scale <= 0.25 ? 'tiny' : scale <= 0.5 ? 'low' : 'normal'
    drawCanvas()
    updateMinimap()
  }
  function zoom(value, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
    const next = clamp(value,zooms[0],zooms.at(-1))
    tx = x - (x - tx) * next / scale
    ty = y - (y - ty) * next / scale
    scale = next
    transform()
  }
  function step(direction) {
    const factor = direction < 0 ? [...zooms].reverse().find(value => value < scale - 0.001)
      : zooms.find(value => value > scale + 0.001)
    if (factor) zoom(factor)
  }
  function fit() {
    if (!visible.length || viewport.clientWidth <= 0 || viewport.clientHeight <= 0) return
    scale = clamp(Math.min((viewport.clientWidth - m.pad) / state.width,
      (viewport.clientHeight - m.pad) / state.height),zooms[0],1)
    tx = (viewport.clientWidth - state.width * scale) / 2
    ty = (viewport.clientHeight - state.height * scale) / 2
    transform()
  }
  function listenPan(target, mini = false) {
    const panTo = event => {
      const bounds = minimap.getBoundingClientRect()
      const ratio = Math.min(bounds.width / state.width,bounds.height / state.height)
      if (ratio <= 0) return
      tx = viewport.clientWidth / 2 - (event.clientX - bounds.left) / ratio * scale
      ty = viewport.clientHeight / 2 - (event.clientY - bounds.top) / ratio * scale
      transform()
    }
    target.addEventListener('pointerdown', event => {
      if (!mini && event.button !== 1 && !(event.button === 0 && (space || !event.target.closest('button')))) return
      event.preventDefault()
      drag = {id:event.pointerId,x:event.clientX,y:event.clientY,tx,ty,target}
      target.setPointerCapture?.(event.pointerId)
      if (mini) panTo(event)
      else viewport.focus()
    })
    target.addEventListener('pointermove',event => {
      if (drag?.id !== event.pointerId || drag.target !== target) return
      if (mini) panTo(event)
      else { tx = drag.tx + event.clientX - drag.x; ty = drag.ty + event.clientY - drag.y; transform() }
    })
    for (const type of ['pointerup','pointercancel','lostpointercapture']) {
      target.addEventListener(type, event => {
        if (drag?.id !== event.pointerId || drag.target !== target) return
        const moved = Math.hypot(event.clientX - drag.x, event.clientY - drag.y)
        drag = null
        if (type === 'pointerup' && !mini && moved < 4 && !event.target?.closest?.('button') && mode === 'business' && selected !== null) {
          selected = null
          decorate()
          syncModule()
          updateHighlight()
        }
      })
    }
  }
  listenPan(viewport)
  listenPan(minimap,true)
  viewport.addEventListener('wheel', event => {
    if (!event.ctrlKey) return
    event.preventDefault()
    const rect = viewport.getBoundingClientRect()
    zoom(scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1),event.clientX - rect.left,event.clientY - rect.top)
  }, {passive:false})
  screen.addEventListener('keydown', event => {
    if (event.altKey || event.metaKey || event.ctrlKey) return
    if (['+','=','-','0','f','F','Escape'].includes(event.key)) {
      event.preventDefault()
      if (event.key === '0') fit()
      else if (event.key.toLowerCase() === 'f') center(selected ?? keyboard)
      else if (event.key === 'Escape') {
        if (selected || hovered) { selected = null; hover(null); decorate(); syncModule() }
        else listButton.focus()
      } else step(event.key === '-' ? -1 : 1)
    } else if (event.key === ' ' && event.target === viewport) { event.preventDefault(); space = true }
  })
  screen.addEventListener('keyup', event => { if (event.key === ' ') space = false })
  screen.addEventListener('focusout', () => { space = false })
  const Resize = doc.defaultView?.ResizeObserver
  const resize = Resize ? new Resize(() => { if (!destroyed) transform() }) : null
  resize?.observe(viewport)

  function syncTable() {
    if (!tabular) return
    const visibleIds = new Set(visible.map(item => item.id))
    const links = model.edges.filter(edge => visibleIds.has(edge.from) || visibleIds.has(edge.to))
    const titles = modelById(model.nodes)
    const stamp = JSON.stringify([mode,tableSort,visible.map(item => [item.id,item.title,item.stateLabel]),
      links.map(edge => [edge.from,edge.to,titles.get(edge.from).title,titles.get(edge.to).title])])
    if (tableKey === stamp) return
    tableKey = stamp
    const table = node(doc,'table','ao-flow-table-grid')
    const caption = node(doc,'caption',null,mode === 'tasks' ? '工单依赖列表' : '业务模块列表')
    const head = node(doc,'thead')
    const headings = node(doc,'tr')
    const cols = mode === 'business'
      ? [['title','模块'],['lane','层级'],['stateLabel','证据状态'],['incoming','上游依赖'],['outgoing','下游被依赖']]
      : [['title','节点'],['stateLabel','状态'],['incoming','上游'],['outgoing','下游']]
    for (const [key,label] of cols) {
      const col = node(doc,'th')
      col.scope = 'col'
      if (tableSort === key) col.setAttribute('aria-sort','ascending')
      col.append(control(doc,label,() => {
        tableSort = key
        syncTable()
        const index = cols.map(c => c[0]).indexOf(key)
        compact.querySelectorAll('th button')[index]?.focus()
      }))
      headings.append(col)
    }
    head.append(headings)
    const body = node(doc,'tbody')
    const uniqueTitles = ids => [...new Set(ids)].filter(Boolean).join('、')
    const view = visible.map(item => ({...item,
      incoming:uniqueTitles(links.filter(edge => edge.to === item.id).map(edge => titles.get(edge.from)?.title)),
      outgoing:uniqueTitles(links.filter(edge => edge.from === item.id).map(edge => titles.get(edge.to)?.title))}))
    view.sort((a,b) => String(a[tableSort] ?? '').localeCompare(String(b[tableSort] ?? ''),'zh-Hans'))
    for (const item of view) {
      const row = node(doc,'tr'), cell = node(doc,'th')
      cell.scope = 'row'
      cell.append(control(doc,item.title,event => setSelection(item.id,event.currentTarget)))
      if (mode === 'business') {
        row.append(cell,node(doc,'td','ao-flow-col-nowrap',item.lane),node(doc,'td','ao-flow-col-nowrap',item.stateLabel),
          node(doc,'td',null,item.incoming || '—'),node(doc,'td',null,item.outgoing || '—'))
      } else {
        row.append(cell,node(doc,'td','ao-flow-col-nowrap',item.stateLabel),node(doc,'td',null,item.incoming || '—'),
          node(doc,'td',null,item.outgoing || '—'))
      }
      body.append(row)
    }
    table.append(caption,head,body)
    compact.replaceChildren(table)
  }
  function syncModule() {
    const item = mode === 'business' ? visible.find(row => row.id === selected) : undefined
    moduleDetails.hidden = !item
    if (!item) { if (moduleKey) moduleDetails.replaceChildren(); moduleKey = ''; return }
    const stamp = JSON.stringify(item)
    if (stamp === moduleKey) return
    moduleKey = stamp
    const heading = node(doc,'h3',null,item.title)
    moduleDetails.replaceChildren(heading,node(doc,'p',null,
      item.lane + ' · ' + (item.categoryKnown ? '类别 ' + item.category : '类别未知') + ' · ' + item.stateLabel))
    if (item.summary) moduleDetails.append(node(doc,'p',null,item.summary))
    function display(title, content) {
      const list = node(doc,'ul','ao-flow-list')
      for (const value of content) list.append(node(doc,'li',null,value))
      moduleDetails.append(node(doc,'h4',null,title),list)
    }
    display('源码路径',item.paths.length ? item.paths :
      item.declarations.length ? item.declarations.map(path => '仅声明：' + path) : ['未知'])
    const deps = item.dependencies.map(dependency => textValue(dependency.moduleId) +
      (rows(dependency.evidence).length ? ' · ' + dependency.evidence.map(item => textValue(item.path) + ':' + textValue(item.line)).join('、') : ' · 证据未知'))
    display('源码观测依赖',deps.length ? deps : [item.state === 'unknown' ? '未知' : '未观测到'])
    display('验收提交',item.accepted.length ? item.accepted.map(commit => textValue(commit.sha) +
      (strings(commit.taskIds).length ? ' · ' + commit.taskIds.map(value => textValue(value)).join('、') : ' · 工单关联未知')) : ['没有已核实记录'])
    if (item.unknownReasons.length) display('未知原因',item.unknownReasons)
    const tasks = node(doc,'ul','ao-flow-list')
    for (const task of item.tasks) {
      const li = node(doc,'li')
      li.append(control(doc,task.title + ' · ' + task.stateLabel,event => openTask(task.id,event.currentTarget)))
      tasks.append(li)
    }
    moduleDetails.append(node(doc,'h4',null,'关联工单 · ' + item.tasks.length),
      item.tasks.length ? tasks : node(doc,'p',null,'没有已核实的关联工单。'))
  }

  let error = '', businessError = ''
  function render() {
    if (destroyed) return
    const tasks = taskModel(current,statusMap)
    model = mode === 'tasks' ? tasks : businessModel(business,tasks.nodes,statusMap)
    currentFocusSet = mode === 'tasks' ? focusedTaskIds(tasks) : null
    syncMilestoneStrip(tasks)
    visible = model.nodes.filter(filtered)
    taskButton.setAttribute('aria-pressed', String(mode === 'tasks'))
    bizButton.setAttribute('aria-pressed', String(mode === 'business'))
    listButton.setAttribute('aria-pressed',String(tabular))
    allEdgesButton.hidden = mode !== 'business'
    allEdgesButton.setAttribute('aria-pressed', String(showAllEdges))
    if (mode === 'business') screen.dataset.showAllEdges = String(showAllEdges)
    else delete screen.dataset.showAllEdges
    screen.setAttribute('aria-label',(mode === 'tasks' ? '工单依赖图' : '业务模块图') + '，' + visible.length + ' 个节点')
    screen.dataset.graph = mode
    screen.hidden = tabular || !visible.length
    compact.hidden = !tabular || !visible.length
    const fallback = mode === 'business' && business && !business.configured
    message.textContent = error || (mode === 'business' ? businessError || (fallback
      ? '业务架构未知：' + (strings(business.unknownReasons).map(value => textValue(value)).join('；') || '项目未配置业务模块') + '。可切换到工单依赖图。'
      : businessFlight && !business ? '正在读取业务模块…' : '') : '') ||
      (!current ? '正在读取工单摘要…' : !visible.length ? '没有符合筛选的节点。' :
        mode === 'business' && business?.graph?.summary?.evidenceStatus !== 'verified' ? '部分业务依赖或验收证据未知。' : '')
    message.hidden = !message.textContent
    if (!visible.some(row => row.id === selected)) selected = null
    if (!visible.some(row => row.id === keyboard)) keyboard = selected ?? visible[0]?.id ?? null
    const key = JSON.stringify([mode,visible.map(item => [item.id,item.lane]),
      model.edges.map(edge => [edge.from,edge.to])])
    const rebuild = key !== positionKey
    if (rebuild) { state = layout(model,visible,mode,m); positionKey = key }
    syncNodes(rebuild)
    syncEdges(rebuild)
    syncTable()
    syncModule()
    if (rebuild) {
      if (viewport.clientWidth > 0 && viewport.clientHeight > 0 && mode === 'business') fit()
      else transform()
    }
  }
  function clearProject() {
    collapsed.clear()
    taskScope = 'auto'
    showHistoryMilestones = false
    business = null
    businessError = ''
    businessFlight = null
    selected = keyboard = null
    drawer?.close()
  }
  function invalidateBusiness() {
    businessStale = true
    // An older request can finish after re-sync, but must not replace refreshed evidence.
    businessFlight = null
  }
  async function readBusiness() {
    if (destroyed || mode !== 'business') return
    if (businessFlight) return businessFlight
    if (business && !businessStale) return
    const force = businessStale
    businessError = ''
    const fingerprint = project
    const task = (async () => {
      await Promise.resolve()
      try {
        const response = await call('architecture.business', force ? {forceRefresh:true} : {})
        if (destroyed || project !== fingerprint || businessFlight !== task) return
        if (fingerprint && projectKey(response?.root) && projectKey(response?.root) !== fingerprint) {
          throw Error('业务图来自其他项目，已忽略。')
        }
        if (typeof response?.configured !== 'boolean') throw Error('服务未返回业务图配置状态。')
        business = response
        businessStale = false
      } catch {
        if (!destroyed && project === fingerprint && businessFlight === task) businessError = '业务架构未知：暂时无法读取。可切换到工单依赖图。'
      } finally {
        if (businessFlight === task) { businessFlight = null; render() }
      }
    })()
    businessFlight = task
    render()
    return task
  }
  function refresh({forceBusiness = false} = {}) {
    if (destroyed) return Promise.resolve()
    if (inflight) return inflight
    const op = (async () => {
      await Promise.resolve()
      let refreshBiz = forceBusiness
      try {
        let next, skipPaint = false
        if (current?.cursor) {
          try {
            const delta = await call('snapshot.delta',{cursor:current.cursor})
            if (destroyed) return
            refreshBiz ||= delta?.mode === 'full_rebuild' ||
              rows(delta?.newEvents).some(event => event.type === 'task.accepted')
            next = consumeDelta(current,delta)
            skipPaint = !error && !refreshBiz && telemetryOnly(current,next,delta)
          } catch {
            if (destroyed) return
            refreshBiz = true
            next = narrowSummary(await call('snapshot.summary',{}))
          }
        } else {
          refreshBiz ||= Boolean(current)
          next = narrowSummary(await call('snapshot.summary',{}))
        }
        if (destroyed) return
        const key = projectKey(next.project?.path)
        if (project !== key && project !== null) { clearProject(); refreshBiz = true }
        project = key
        if (next.epoch !== current?.epoch && current) refreshBiz = true
        current = next
        if (skipPaint) return
        error = ''
      } catch {
        if (!destroyed) error = current ? '摘要刷新失败，画面保留上次数据。请重试。' : '未连接工单摘要。请重试。'
      }
      if (destroyed) return
      if (refreshBiz) invalidateBusiness()
      render()
      if (mode === 'business') await readBusiness()
    })().finally(() => { if (inflight === op) inflight = null })
    inflight = op
    return op
  }
  async function setView(value) {
    if (destroyed || !['business','tasks'].includes(value)) return
    if (mode !== value) {
      mode = value
      selected = keyboard = null
      tx = ty = 0; scale = 1
      render()
    }
    if (mode === 'business') {
      if (!current && inflight) await inflight
      else await readBusiness()
    }
  }
  const ready = refresh()
  return {ready,refresh,setView,destroy() {
    if (destroyed) return
    destroyed = true
    resize?.disconnect()
    drawer?.destroy()
    root.remove()
  }}
}
