import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('dependencies.js', import.meta.url), 'utf8')

function load(globals = {}) {
  const window = {}
  vm.runInNewContext(source, {window, ...globals})
  return window.boardDependencies
}

const deps = load()
const task = (id, dependencies = [], status = 'queued', title = id) => ({id, title, status, dependencies})
const ids = list => Array.from(list, item => String(item.id))
const layerIds = graph => Array.from(graph.layers, layer => ids(layer.tasks))
const byId = (graph, id) => graph.nodes.find(node => node.id === id)
const plain = value => JSON.parse(JSON.stringify(value))
const statusLabel = status => ({queued: '待派单', waiting: '等待依赖', running: '运行中', review: '待验收', done: '已完成'}[status] || status)

test('无任务时图为空并给出新建提示', () => {
  const graph = deps.buildDependencyGraph([])
  assert.equal(graph.stats.total, 0)
  assert.equal(graph.stats.layers, 0)
  assert.deepEqual(plain(graph.layers), [])
  assert.deepEqual(plain(graph.edges), [])
  assert.deepEqual(plain(deps.graphStats(graph).map(item => [item.key, item.value])),
    [['tasks', 0], ['layers', 0], ['edges', 0], ['waiting', 0], ['parallel', 0]])
  assert.equal(deps.emptyText, '还没有任务，可新建第一张工单。')
  assert.deepEqual(plain(deps.graphNotes(graph)), [])
  assert.equal(typeof deps.renderDependencyGraph, 'function')
  assert.equal(deps.renderDependencyGraph(null), null)
  assert.equal(deps.buildDependencyGraph(undefined).stats.total, 0)
})

test('合成链按依赖层逐层排列，边从前置指向后续', () => {
  const graph = deps.buildDependencyGraph([
    task('A', [], 'done'),
    task('B', ['A'], 'running'),
    task('C', ['B'], 'waiting')
  ])
  assert.deepEqual(layerIds(graph), [['A'], ['B'], ['C']])
  assert.deepEqual(plain(graph.edges), [{from: 'A', to: 'B'}, {from: 'B', to: 'C'}])
  assert.equal(graph.stats.layers, 3)
  assert.equal(graph.stats.edges, 2)
  assert.equal(byId(graph, 'C').layer, 2)
  assert.equal(byId(graph, 'C').ready, false)
  assert.equal(graph.stats.waiting, 1)
  assert.equal(deps.layerLabel(graph.layers[2]).meta, '等待前置完成后开工')
  const summary = deps.waitingSummary(byId(graph, 'C'), statusLabel)
  assert.equal(summary.kind, 'waiting')
  assert.match(summary.text, /需等待：B（运行中）/)
  assert.equal(summary.items[0].title, 'B')
})

test('无依赖任务同层并行，并明确提示没有前置', () => {
  const flat = deps.buildDependencyGraph([task('A'), task('B'), task('C')])
  assert.deepEqual(layerIds(flat), [['A', 'B', 'C']])
  assert.equal(flat.stats.parallelLayers, 1)
  assert.equal(flat.stats.independent, 3)
  assert.equal(flat.stats.edges, 0)
  assert.equal(deps.layerLabel(flat.layers[0]).meta, '无前置 · 并行 3 张')
  assert.ok(deps.graphNotes(flat).some(note => note.kind === 'note' && note.text.includes('没有前置依赖')))

  const forked = deps.buildDependencyGraph([task('A'), task('B', ['A']), task('C', ['A'])])
  assert.deepEqual(layerIds(forked), [['A'], ['B', 'C']])
  assert.equal(forked.stats.parallelLayers, 1)
  assert.equal(deps.layerLabel(forked.layers[1]).meta, '并行 2 张 · 等待前置')
})

test('多前置任务在汇合处等待，层号取最深前置的下一层', () => {
  const graph = deps.buildDependencyGraph([
    task('A'), task('B', ['A']), task('C', ['B']), task('D', ['A', 'C']), task('E')
  ])
  assert.deepEqual(layerIds(graph), [['A', 'E'], ['B'], ['C'], ['D']])
  const joined = byId(graph, 'D')
  assert.equal(joined.layer, 3)
  assert.equal(joined.prerequisites.length, 2)
  assert.equal(graph.stats.joins, 1)
  assert.deepEqual(plain(graph.edges.filter(edge => edge.to === 'D')),
    [{from: 'A', to: 'D'}, {from: 'C', to: 'D'}])
  const summary = deps.waitingSummary(joined, statusLabel)
  assert.match(summary.text, /需等待：/)
  assert.match(summary.text, /A（待派单）/)
  assert.match(summary.text, /C（待派单）/)
})

test('前置已完成与无前置使用不同文案，并能传入状态中文名', () => {
  const graph = deps.buildDependencyGraph([
    task('A', [], 'done'),
    task('B', ['A']),
    task('C')
  ])
  const ready = deps.waitingSummary(byId(graph, 'B'), statusLabel)
  assert.equal(ready.kind, 'ready')
  assert.equal(ready.label, '前置已完成')
  assert.match(ready.text, /前置已完成：A（已完成）/)
  assert.deepEqual(plain(ready.pending), [])

  const none = deps.waitingSummary(byId(graph, 'C'), statusLabel)
  assert.equal(none.kind, 'none')
  assert.equal(none.label, '无前置')
  assert.equal(none.text, '无前置 · 可立即开工')

  assert.deepEqual(plain(deps.waitingSummary(byId(graph, 'B')).items.map(item => item.statusLabel)), ['done'])
})

test('中文长标题完整保留在节点与等待文案中', () => {
  const title = '整理跨项目调度与依赖关系的完整中文长标题，确保在依赖图中不被截断或丢失'
  const graph = deps.buildDependencyGraph([
    task('A', [], 'running', title),
    task('B', ['A'])
  ])
  assert.equal(byId(graph, 'A').title, title)
  const summary = deps.waitingSummary(byId(graph, 'B'), statusLabel)
  assert.ok(summary.text.includes(title))
  assert.match(summary.text, /运行中/)
})

test('缺失前置不阻塞分层，但标为未知工单并保持等待', () => {
  const graph = deps.buildDependencyGraph([task('A', ['ghost', 'A2']), task('B')])
  const node = byId(graph, 'A')
  assert.deepEqual(plain(node.missingDependencies), ['ghost', 'A2'])
  assert.equal(node.layer, 0)
  assert.equal(node.ready, false)
  assert.equal(graph.stats.missing, 2)
  assert.equal(graph.stats.edges, 0)
  const summary = deps.waitingSummary(node, statusLabel)
  assert.equal(summary.kind, 'waiting')
  assert.match(summary.text, /未知工单 ghost（未找到）/)
  assert.ok(deps.graphNotes(graph).some(note => note.kind === 'warning' && note.text.includes('2 个前置工单')))
  assert.ok(!deps.graphNotes(graph).some(note => note.kind === 'note'))
})

test('循环依赖单独成列且不会阻塞其他任务', () => {
  const graph = deps.buildDependencyGraph([
    task('A', ['B']),
    task('B', ['A']),
    task('C')
  ])
  assert.equal(graph.stats.cycles, 2)
  assert.equal(byId(graph, 'A').layer, null)
  assert.equal(byId(graph, 'A').cycle, true)
  const cycle = graph.layers.at(-1)
  assert.equal(cycle.cycle, true)
  assert.deepEqual(ids(cycle.tasks), ['A', 'B'])
  assert.equal(deps.layerLabel(cycle).title, '循环依赖')
  assert.equal(graph.stats.total, 3)
  assert.deepEqual(plain(graph.edges), [])
  assert.ok(deps.graphNotes(graph).some(note => note.kind === 'warning' && note.text.includes('循环依赖')))

  const self = deps.buildDependencyGraph([task('S', ['S'])])
  assert.equal(self.stats.cycles, 1)
  assert.equal(self.layers.at(-1).cycle, true)
})

test('重复前置、重复任务和非法项被安全归一化，且不修改输入', () => {
  const original = [task('A'), task('B', ['A', 'A', 'missing', null, 7]), task('B', [], 'done'), null, {title: '缺少 ID'}]
  const copy = structuredClone(original)
  const graph = deps.buildDependencyGraph(original)
  assert.equal(graph.stats.total, 2)
  assert.deepEqual(plain(byId(graph, 'B').dependencies), ['A', 'missing', '7'])
  assert.equal(graph.stats.missing, 2)
  assert.equal(graph.stats.edges, 1)
  assert.equal(graph.stats.ignored, 3)
  assert.deepEqual(original, copy)
})

test('刷新签名只在任务内容或选中变化时变化', () => {
  const tasks = [task('A'), task('B', ['A'])]
  const base = deps.signature(tasks, 'B')
  assert.equal(deps.signature(structuredClone(tasks), 'B'), base)
  assert.notEqual(deps.signature(tasks, 'A'), base)

  const running = structuredClone(tasks)
  running[0].status = 'running'
  assert.notEqual(deps.signature(running, 'B'), base)
  assert.match(deps.waitingSummary(byId(deps.buildDependencyGraph(running), 'B'), statusLabel).text, /运行中/)

  const retitled = structuredClone(tasks)
  retitled[0].title = '改名后的前置任务'
  assert.notEqual(deps.signature(retitled, 'B'), base)

  const rewired = structuredClone(tasks)
  rewired[1].dependencies = []
  assert.notEqual(deps.signature(rewired, 'B'), base)
  assert.equal(deps.signature(undefined, undefined), deps.signature([], undefined))
})

function layoutFixture(width = 400, height = 200) {
  const timers = new Map()
  const frames = []
  const mutationObservers = new Set()
  const resizeObservers = new Set()
  let nextTimer = 0

  class Element {
    children = []
    dataset = {}
    attributes = new Map()
    parent = null
    ownerDocument = doc

    get isConnected() { return this === root || this.parent?.isConnected === true }
    setAttribute(name, value) { this.attributes.set(name, value) }
    getAttribute(name) { return this.attributes.get(name) ?? null }
    addEventListener() {}
    append(...children) {
      for (const child of children) child.parent = this
      this.children.push(...children)
    }
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null
      this.children = []
      this.append(...children)
    }
    contains(node) { return this === node || this.children.some(child => child.contains(node)) }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    querySelectorAll(selector) {
      return this.children.flatMap(child => {
        const matches = '.' + (child.className ?? child.getAttribute('class')) === selector
        const descendants = child.querySelectorAll(selector)
        return matches ? [child, ...descendants] : descendants
      })
    }
    getBoundingClientRect() {
      if (this.className === 'dep-canvas') return {left: 0, top: 0, width, height}
      assert.equal(this.className, 'dep-node')
      const left = Number(this.dataset.layer) * 160
      return {left, right: left + 100, top: 0, height: 40}
    }
  }

  const doc = {
    activeElement: null,
    defaultView: {requestAnimationFrame: callback => frames.push(callback)},
    createElement: () => new Element(),
    createElementNS: () => new Element(),
    createTextNode: () => new Element()
  }
  const root = new Element()
  const container = new Element()
  root.append(container)

  const ui = load({
    setTimeout(callback) {
      const id = ++nextTimer
      timers.set(id, callback)
      return id
    },
    clearTimeout: id => timers.delete(id),
    MutationObserver: class {
      constructor(callback) { this.callback = callback }
      observe() { mutationObservers.add(this.callback) }
      disconnect() { mutationObservers.delete(this.callback) }
    },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback }
      observe() { resizeObservers.add(this.callback) }
      disconnect() { resizeObservers.delete(this.callback) }
    }
  })
  return {
    timers, frames, mutationObservers,
    render: (tasks = [task('A'), task('B', ['A'])]) =>
      ui.renderDependencyGraph(container, {tasks}).querySelector('.dep-edges'),
    resize(nextWidth, nextHeight) {
      width = nextWidth
      height = nextHeight
      for (const callback of resizeObservers) callback()
    },
    runRetry() {
      assert.equal(timers.size, 1)
      const [id, callback] = timers.entries().next().value
      timers.delete(id)
      callback()
    },
    unmount() {
      root.replaceChildren()
      for (const callback of mutationObservers) callback()
    }
  }
}

test('画布初始尺寸就绪时，在首个动画帧前同步绘制依赖连线', () => {
  const layout = layoutFixture()
  const svg = layout.render()
  assert.equal(svg.getAttribute('viewBox'), '0 0 400 200')
  assert.deepEqual(svg.querySelector('.dep-edge')?.dataset, {from: 'A', to: 'B'})
  assert.equal(layout.frames.length, 1)
  assert.equal(layout.timers.size, 0)
})

test('画布任一尺寸为零时，补偿定时器在布局恢复后独立于动画帧绘制连线', () => {
  const layout = layoutFixture(0, 0)
  const svg = layout.render()
  assert.equal(svg.getAttribute('viewBox'), null)

  layout.resize(400, 0)
  layout.runRetry()
  assert.equal(svg.querySelector('.dep-edge'), null)

  layout.resize(400, 200)
  layout.runRetry()
  assert.equal(svg.getAttribute('viewBox'), '0 0 400 200')
  assert.deepEqual(svg.querySelector('.dep-edge')?.dataset, {from: 'A', to: 'B'})
  assert.equal(layout.frames.length, 1)
  assert.equal(layout.timers.size, 0)
  assert.equal(layout.mutationObservers.size, 0)
})

test('容器卸载时取消待执行的重试，迟到的动画帧也不会重新调度', () => {
  const layout = layoutFixture(0, 200)
  const svg = layout.render()
  assert.equal(layout.timers.size, 1)
  layout.unmount()
  assert.equal(layout.timers.size, 0)
  assert.equal(layout.mutationObservers.size, 0)
  layout.frames.shift()()
  assert.equal(layout.timers.size, 0)
  assert.equal(svg.getAttribute('viewBox'), null)
})

test('重渲染取消旧画布重试，新画布在动画帧绘制成功后清理其重试', () => {
  const layout = layoutFixture(400, 0)
  const oldSvg = layout.render()
  const [oldTimer] = layout.timers.keys()
  assert.notEqual(oldTimer, undefined)

  const svg = layout.render([task('B'), task('C', ['B'])])
  assert.equal(layout.timers.size, 1)
  assert.equal(layout.timers.has(oldTimer), false)
  assert.equal(layout.mutationObservers.size, 1)
  layout.resize(400, 200)
  layout.frames.shift()()
  assert.deepEqual(svg.querySelector('.dep-edge')?.dataset, {from: 'B', to: 'C'})
  assert.equal(oldSvg.getAttribute('viewBox'), null)
  assert.equal(layout.timers.size, 0)
  assert.equal(layout.mutationObservers.size, 0)
})

test('画布一直为零时最多重试六次，后续尺寸变化仍可通过 ResizeObserver 绘制', () => {
  const layout = layoutFixture(0, 0)
  const svg = layout.render()
  for (let retry = 0; retry < 6; retry += 1) layout.runRetry()
  assert.equal(svg.getAttribute('viewBox'), null)
  assert.equal(layout.timers.size, 0)
  assert.equal(layout.mutationObservers.size, 0)
  layout.frames.shift()()
  assert.equal(layout.timers.size, 0)

  layout.resize(400, 200)
  layout.frames.shift()()
  assert.equal(svg.getAttribute('viewBox'), '0 0 400 200')
  assert.equal(svg.querySelectorAll('.dep-edge').length, 1)
})
