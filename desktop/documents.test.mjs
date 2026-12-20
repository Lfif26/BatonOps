import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('documents.js', import.meta.url), 'utf8')

function load() {
  const window = {}
  vm.runInNewContext(source, {window})
  return window.boardDocuments
}

class FakeText {
  constructor(text) {
    this.nodeType = 3
    this.parentNode = null
    this.textContent = String(text ?? '')
  }
}

class FakeElement {
  constructor(document, tagName) {
    this.ownerDocument = document
    this.tagName = String(tagName).toUpperCase()
    this.nodeType = 1
    this.parentNode = null
    this.childNodes = []
    this.attributes = new Map()
    this.listeners = new Map()
    this.className = ''
    this.id = ''
    this.type = ''
    this.value = ''
    this.title = ''
    this.placeholder = ''
    this.rows = 0
    this.disabled = false
    this.hidden = false
    this.open = false
  }

  get textContent() {
    return this.childNodes.map(child => child.textContent).join('')
  }

  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && value != null) this.childNodes.push(new FakeText(value))
  }

  get firstChild() {
    return this.childNodes[0] || null
  }

  get children() {
    return this.childNodes.filter(child => child.nodeType === 1)
  }

  get classList() {
    const node = this
    return {
      add: name => {
        const values = new Set(node.className.split(/\s+/).filter(Boolean))
        values.add(name)
        node.className = [...values].join(' ')
      },
      remove: name => {
        node.className = node.className.split(/\s+/).filter(item => item && item !== name).join(' ')
      },
      contains: name => node.className.split(/\s+/).includes(name),
      toggle: (name, force) => {
        const exists = node.classList.contains(name)
        const next = force === undefined ? !exists : Boolean(force)
        if (next) node.classList.add(name)
        else node.classList.remove(name)
        return next
      },
    }
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  replaceChildren(...children) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    for (const child of children) this.appendChild(child)
  }

  removeChild(child) {
    const index = this.childNodes.indexOf(child)
    if (index < 0) return child
    this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value))
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null
  }

  removeAttribute(name) {
    this.attributes.delete(String(name))
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) || []
    list.push(listener)
    this.listeners.set(type, list)
  }

  dispatchEvent(event) {
    const payload = event || {type: 'click'}
    payload.target = payload.target || this
    payload.currentTarget = this
    payload.preventDefault = payload.preventDefault || (() => { payload.defaultPrevented = true })
    for (const listener of this.listeners.get(payload.type) || []) listener(payload)
    return !payload.defaultPrevented
  }

  click() {
    if (!this.disabled) this.dispatchEvent({type: 'click'})
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  matches(selector) {
    const text = String(selector).trim()
    if (!text) return false
    if (text.startsWith('#')) return this.id === text.slice(1)
    if (text.startsWith('.')) return this.classList.contains(text.slice(1))
    const attribute = text.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
    if (attribute) {
      if (!this.attributes.has(attribute[1])) return false
      return attribute[2] === undefined || this.attributes.get(attribute[1]) === attribute[2]
    }
    return this.tagName === text.toUpperCase()
  }

  querySelectorAll(selector) {
    const result = []
    const visit = node => {
      for (const child of node.children) {
        if (child.matches(selector)) result.push(child)
        visit(child)
      }
    }
    visit(this)
    return result
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null
  }
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement(this, 'body')
    this.activeElement = null
  }

  createElement(tagName) {
    return new FakeElement(this, tagName)
  }
}

const flush = async () => {
  for (let index = 0; index < 8; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}
const plain = value => JSON.parse(JSON.stringify(value))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return {promise, resolve, reject}
}

function context(options = {}) {
  const document = new FakeDocument()
  const calls = []
  const notices = []
  const delayed = new Map()
  let refreshCount = 0
  let dialog = null
  const files = options.files ?? [
    {path: 'README.md', updatedAt: '2026-11-21T08:00:00.000Z'},
    {path: 'docs/使用说明.md', updatedAt: '2026-11-20T08:00:00.000Z'},
  ]
  const reads = options.reads ?? {
    'README.md': {path: 'README.md', text: '# 项目\n<img src=x onerror=alert(1)>\n', updatedAt: '2026-11-21T08:00:00.000Z',
      diff: '+# 项目\n+<img src=x onerror=alert(1)>\n', diffKind: 'commit',
      history: [{commit: 'a'.repeat(40), date: '2026-11-21T08:00:00.000Z', subject: '初始文档'}],
      commit: 'a'.repeat(40), tracked: true, size: 42, truncated: false, maxBytes: 524288},
    'docs/使用说明.md': {path: 'docs/使用说明.md', text: '# 使用说明\n第二份文档\n',
      updatedAt: '2026-11-20T08:00:00.000Z', diff: '', diffKind: 'none', history: [],
      commit: null, tracked: false, size: 20, truncated: false, maxBytes: 524288},
  }
  const ctx = {
    document,
    files,
    calls,
    notices,
    delayed,
    get refreshCount() { return refreshCount },
    snapshot() {
      return options.snapshot ?? {
        tasks: [{id: 'T-README', title: '完善 README.md', status: 'done', updatedAt: '2026-11-21T08:00:00.000Z'},
          {id: 'T-other', title: '其他任务', status: 'queued', updatedAt: '2026-11-21T07:00:00.000Z'}],
        runs: [{id: 'R-1', taskId: 'T-README', status: 'succeeded', result: 'README.md 已更新',
          commitHash: 'b'.repeat(40), updatedAt: '2026-11-21T08:00:00.000Z'}],
      }
    },
    async call(method, params = {}) {
      calls.push({method, params})
      if (method === 'docs.list') {
        if (options.listError) throw new Error(options.listError)
        return {files: options.files ?? files,
          links: options.links ?? [{path: 'README.md', tasks: [{id: 'T-README', title: '完善 README.md',
            status: 'done', commit: 'b'.repeat(40), updatedAt: '2026-11-21T08:00:00.000Z'}]}],
          settings: options.settings ?? {style: 'microsoft', template: ''}}
      }
      if (method === 'docs.read') {
        const gate = delayed.get(params.path)
        if (gate) return gate.promise
        const result = (options.reads ?? reads)[params.path]
        if (!result) throw new Error('文档不存在')
        return result
      }
      if (method === 'docs.request') return options.requestResult ?? {task: {id: 'T-doc-1'}}
      if (method === 'docs.settings') return {...params}
      throw new Error('未知操作 ' + method)
    },
    async refresh() { refreshCount += 1 },
    notify(message) { notices.push(message) },
    openDialog(title, nodes) {
      dialog = {title, nodes}
      for (const node of nodes) document.body.appendChild(node)
    },
    get dialog() { return dialog },
  }
  return ctx
}

test('文档树、关联任务、差异分段和刷新签名均为可回归纯函数', () => {
  const docs = load()
  const files = docs.normaliseFiles([
    {path: 'README.md', updatedAt: 'a'},
    {path: 'docs/使用.md', updatedAt: 'b'},
    {path: 'docs/使用.md', updatedAt: 'c'},
    {path: '   '},
  ])
  assert.deepEqual(plain(files.map(file => file.path).sort()), ['README.md', 'docs/使用.md'])
  assert.equal(files.find(file => file.path === 'docs/使用.md').updatedAt, 'b')

  const tree = docs.buildDocumentTree(files)
  assert.equal(tree.count, 2)
  assert.deepEqual(plain(tree.folders.map(folder => folder.name)), ['docs'])
  assert.deepEqual(plain(tree.folders[0].files.map(file => file.path)), ['docs/使用.md'])
  assert.deepEqual(plain(docs.normaliseLinks({'README.md': [{id: 'T1', title: '任务一', status: 'done'}]})),
    [{path: 'README.md', tasks: [{id: 'T1', title: '任务一', status: 'done', commit: '', updatedAt: ''}]}])

  const related = docs.relatedTasksFor('README.md',
    [{path: 'README.md', tasks: [{id: 'T1', title: '任务一', status: 'done'}]}],
    {tasks: [{id: 'T2', title: 'README.md 更新', status: 'review'},
      {id: 'T3', title: '无关任务', status: 'queued'}]})
  assert.deepEqual(plain(related.map(task => task.id)), ['T1', 'T2'])

  const diff = docs.splitDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-旧\n+新\n 上下文')
  assert.deepEqual(plain(diff.map(line => line.kind)), ['meta', 'meta', 'meta', 'hunk', 'del', 'add', 'context'])
  assert.equal(docs.formatSize(2048), '2.0 KB')
  assert.match(docs.formatTimestamp('2026-11-21T00:00:00.000Z'), /2026/)

  const base = docs.signature(files, [], {style: 'markdown', template: ''}, 'README.md')
  assert.equal(docs.signature(structuredClone(files), [], {style: 'markdown', template: ''}, 'README.md'), base)
  assert.notEqual(docs.signature(files, [], {style: 'google', template: ''}, 'README.md'), base)
})

test('桌面面板加载文件树与预览，实际按钮可切换文档并阻止陈旧异步覆盖', async () => {
  const docs = load()
  const ctx = context()
  const panel = docs.openDocuments(ctx)
  assert.ok(panel)
  await panel.ready

  assert.equal(ctx.dialog.title, '项目文档')
  assert.ok(ctx.calls.some(call => call.method === 'docs.list' && Object.keys(call.params).length === 0))
  assert.equal(panel.root.querySelectorAll('.doc-file').length, 2)
  panel.root.querySelector('[data-path="README.md"]').click()
  await flush()
  assert.equal(panel.state.selected, 'README.md')
  const preview = panel.root.querySelector('.doc-preview')
  assert.ok(preview)
  assert.match(preview.textContent, /<img src=x onerror=alert\(1\)>/)
  assert.equal(panel.root.querySelectorAll('img').length, 0)
  assert.equal(panel.root.querySelectorAll('script').length, 0)
  assert.match(panel.root.textContent, /T-README/)
  assert.match(panel.root.textContent, /初始化文档|初始文档/)

  const other = panel.root.querySelector('[data-path="docs/使用说明.md"]')
  other.click()
  await flush()
  assert.equal(panel.state.selected, 'docs/使用说明.md')
  assert.ok(ctx.calls.some(call => call.method === 'docs.read' && call.params.path === 'docs/使用说明.md'))
  assert.match(panel.root.querySelector('.doc-preview').textContent, /第二份文档/)

  const slow = deferred()
  const fast = deferred()
  ctx.delayed.set('README.md', slow)
  ctx.delayed.set('docs/使用说明.md', fast)
  panel.root.querySelector('[data-path="README.md"]').click()
  panel.root.querySelector('[data-path="docs/使用说明.md"]').click()
  fast.resolve({path: 'docs/使用说明.md', text: '# 新选择\n', diff: '', diffKind: 'none', history: [],
    commit: null, tracked: false, size: 8, truncated: false, maxBytes: 524288})
  await flush()
  assert.equal(panel.state.selected, 'docs/使用说明.md')
  assert.match(panel.root.querySelector('.doc-preview').textContent, /新选择/)
  slow.resolve({path: 'README.md', text: '# 陈旧结果\n', diff: '', diffKind: 'none', history: [],
    commit: null, tracked: false, size: 8, truncated: false, maxBytes: 524288})
  await flush()
  assert.equal(panel.state.selected, 'docs/使用说明.md')
  assert.doesNotMatch(panel.root.querySelector('.doc-preview').textContent, /陈旧结果/)
})

test('关联功能工单和文档工单都能从文档面板打开对应看板工单', async () => {
  const docs = load()
  const opened = []
  const ctx = context({
    links: [{path: 'README.md', tasks: [{id: 'T-feature', title: '完善 README.md',
      status: 'done', updatedAt: '2026-11-21T08:00:00.000Z'}]}],
    snapshot: {
      tasks: [
        {id: 'T-feature', title: '完善 README.md', status: 'done', updatedAt: '2026-11-21T08:00:00.000Z'},
        {id: 'T-doc', title: '更新项目文档 · 完善 README.md', status: 'done', updatedAt: '2026-11-21T09:00:00.000Z'},
        {id: 'T-other', title: '其他任务', status: 'queued', updatedAt: '2026-11-21T07:00:00.000Z'},
      ],
      runs: [],
    },
  })
  ctx.selectTask = id => { opened.push(id) }
  const panel = docs.openDocuments(ctx)
  await panel.ready

  const buttons = panel.root.querySelectorAll('.doc-related-open')
  assert.equal(buttons.length, 2)
  const documentTask = buttons.find(button => button.textContent.includes('更新项目文档'))
  const sourceTask = buttons.find(button => !button.textContent.includes('更新项目文档'))
  assert.ok(documentTask)
  assert.ok(sourceTask)

  documentTask.click()
  assert.deepEqual(opened, ['T-doc'])
  sourceTask.click()
  assert.deepEqual(opened, ['T-doc', 'T-feature'])
})

test('手动更新按钮发起 docs.request，风格可改并实际调用 docs.settings', async () => {
  const docs = load()
  const ctx = context()
  const panel = docs.openDocuments(ctx)
  await panel.ready

  panel.root.querySelector('[data-doc-action="request"]').click()
  await flush()
  const request = ctx.calls.find(call => call.method === 'docs.request')
  assert.ok(request)
  assert.match(request.params.requestId, /^doc-manual-/)
  assert.ok(ctx.refreshCount >= 1)
  assert.match(panel.root.textContent, /T-doc-1/)
  assert.ok(ctx.notices.some(message => message.includes('T-doc-1')))
  assert.ok(ctx.calls.filter(call => call.method === 'docs.list').length >= 2)

  const style = panel.root.querySelector('[data-doc-style]')
  const template = panel.root.querySelector('[data-doc-template]')
  const save = panel.root.querySelector('[data-doc-action="save-settings"]')
  style.value = 'custom'
  style.dispatchEvent({type: 'change'})
  assert.equal(template.disabled, false)
  template.value = '## 背景\n## 决策'
  template.dispatchEvent({type: 'input'})
  save.click()
  await flush()
  const saved = ctx.calls.find(call => call.method === 'docs.settings')
  assert.deepEqual(plain(saved.params), {style: 'custom', template: '## 背景\n## 决策'})
  assert.ok(ctx.notices.some(message => message.includes('风格已保存')))
  assert.match(panel.root.textContent, /文档风格已保存/)

  const before = ctx.calls.filter(call => call.method === 'docs.settings').length
  template.value = '   '
  template.dispatchEvent({type: 'input'})
  save.click()
  await flush()
  assert.equal(ctx.calls.filter(call => call.method === 'docs.settings').length, before)
  assert.match(panel.root.textContent, /自定义模板需要填写/)
})

test('空项目显示可操作空态，读取失败显示重试且不破坏面板', async () => {
  const docs = load()
  const empty = docs.openDocuments(context({files: [], links: []}))
  await empty.ready
  assert.match(empty.root.textContent, /还没有 Markdown 文档/)
  empty.root.querySelector('[data-doc-action="request"]').click()
  await flush()
  assert.ok(empty.root.textContent.includes('T-doc-1'))

  const broken = docs.openDocuments(context({listError: '核心暂时不可用'}))
  await broken.ready
  assert.match(broken.root.textContent, /读取文档列表失败/)
  assert.match(broken.root.textContent, /核心暂时不可用/)
  assert.ok(broken.root.querySelector('[role="alert"]'))
})
