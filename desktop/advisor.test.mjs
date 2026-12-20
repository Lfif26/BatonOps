import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('advisor.js', import.meta.url), 'utf8')

class FakeText {
  constructor(value) {
    this.nodeType = 3
    this.textContent = String(value)
    this.parentNode = null
  }
}

class FakeElement {
  constructor(tag, document) {
    this.nodeType = 1
    this.tagName = String(tag).toUpperCase()
    this.ownerDocument = document
    this.parentNode = null
    this.children = []
    this.attributes = new Map()
    this.listeners = new Map()
    this.className = ''
    this.id = ''
    this.type = ''
    this.value = ''
    this.textContentValue = ''
    this.disabled = false
    this.readOnly = false
    this.rows = 0
    this.maxLength = 0
    this.selectionStart = 0
    this.selectionEnd = 0
  }

  get textContent() {
    return this.textContentValue + this.children.map(child => child.textContent).join('')
  }

  set textContent(value) {
    this.textContentValue = String(value)
    this.children = []
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue
      const child = typeof node === 'string' ? new FakeText(node) : node
      child.parentNode = this
      this.children.push(child)
    }
  }

  appendChild(node) {
    this.append(node)
    return node
  }

  replaceChildren(...nodes) {
    this.children = []
    this.textContentValue = ''
    this.append(...nodes)
  }

  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) this.children.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'type') this.type = String(value)
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || []
    list.push(handler)
    this.listeners.set(type, list)
  }

  dispatch(type, extra = {}) {
    const event = {
      type,
      target: this,
      currentTarget: this,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() {},
      ...extra,
    }
    let result
    for (const handler of this.listeners.get(type) || []) {
      const value = handler(event)
      if (value !== undefined) result = value
    }
    return result
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  matches(selector) {
    const value = String(selector).trim()
    if (value.startsWith('.')) return this.className.split(/\s+/).includes(value.slice(1))
    if (value.startsWith('#')) return this.id === value.slice(1)
    const attribute = value.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/)
    if (attribute) {
      const actual = this.attributes.get(attribute[1])
      return attribute[2] === undefined ? actual !== undefined : actual === attribute[2]
    }
    return this.tagName === value.toUpperCase()
  }

  querySelectorAll(selector) {
    const result = []
    const visit = node => {
      for (const child of node.children || []) {
        if (child.nodeType !== 1) continue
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
    this.activeElement = null
    this.body = new FakeElement('body', this)
    this.selection = ''
  }

  createElement(tag) {
    return new FakeElement(tag, this)
  }

  getSelection() {
    return {toString: () => this.selection}
  }
}

function load({clipboardWrite} = {}) {
  const clipboard = []
  const writeText = clipboardWrite || (async value => { clipboard.push(value) })
  const window = {
    navigator: {clipboard: {writeText}},
    CSS: {escape: value => String(value)},
  }
  vm.runInNewContext(source, {window, globalThis: window, Date, Math, JSON, Number, String, Object, Array, RegExp})
  return {advisor: window.boardAdvisor, clipboard, window}
}

function walk(node) {
  const result = [node]
  for (const child of node.children || []) {
    if (child.nodeType === 1) result.push(...walk(child))
  }
  return result
}

function baseConsultation(extra = {}) {
  return {
    id: 'ADV-test-1',
    requestId: 'create-test-1',
    question: '请比较 README 与开发计划的第一阶段差异。',
    files: ['README.md', 'docs/开发计划.md'],
    prompt: '外部 AI 咨询 · 外部 AI（手动咨询）\n\n只读取用户手动转交的文件。',
    status: 'pending',
    statusLabel: '待回填',
    revision: 1,
    modelId: 'external-ai-manual',
    modelName: '外部 AI（手动咨询）',
    createdBy: '项目总控',
    createdAt: '2026-11-22T01:00:00.000Z',
    updatedAt: '2026-11-22T01:00:00.000Z',
    answeredAt: null,
    answerCount: 0,
    latestAnswerPreview: '',
    latestAnswerAt: null,
    answers: [],
    externalReference: true,
    referenceLabel: '外部参考',
    canAccept: false,
    canMerge: false,
    ...extra,
  }
}

function stateValue({pending = [], history = [], selected = null} = {}) {
  return {
    model: {id: 'external-ai-manual', name: '外部 AI（手动咨询）', mode: 'manual'},
    capabilities: {invokesModel: false, uploadsFiles: false, readsFileContents: false, acceptsWork: false, mergesGit: false},
    referenceLabel: '外部参考',
    externalReference: true,
    canAccept: false,
    canMerge: false,
    suggestedFiles: ['调度_Agent_Orchestrator_原始需求文档_v0.1.md', 'README.md', 'docs/开发计划.md'],
    pending,
    history,
    selected,
    counts: {pending: pending.length, answered: history.length},
  }
}

test('面板只通过咨询接口读取，重开显示待回填、历史和外部参考边界', async () => {
  const {advisor} = load()
  const doc = new FakeDocument()
  const calls = []
  let captured
  const ctx = {
    document: doc,
    openDialog(title, nodes) { captured = {title, nodes} },
    notify() {},
    async call(method, params) {
      calls.push({method, params})
      if (method !== 'advisor.state') throw new Error('unexpected ' + method)
      return stateValue({
        pending: [baseConsultation()],
        history: [{
          ...baseConsultation({
            id: 'ADV-old', question: '旧咨询', status: 'answered', statusLabel: '已回填', revision: 2,
            modelId: 'gemini-web-4-neon-manual', modelName: 'Gemini Web · 4 Neon（手动咨询）',
            answerCount: 1, latestAnswerPreview: '旧的外部参考答复', answeredAt: '2026-11-22T02:00:00.000Z',
          }),
          prompt: undefined,
        }],
      })
    },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  assert.equal(captured.title, '外部 AI 咨询')
  assert.deepEqual(calls.map(call => call.method), ['advisor.state'])
  assert.equal(controller.refs.files.value, '调度_Agent_Orchestrator_原始需求文档_v0.1.md\nREADME.md\ndocs/开发计划.md')
  const rendered = walk(controller.root).map(node => node.textContent).join('\n')
  assert.match(rendered, /待回填 · 1/)
  assert.match(rendered, /历史外部参考 · 1/)
  assert.match(rendered, /外部参考/)
  assert.match(rendered, /不能自动判验收或合并/)
  assert.match(rendered, /旧的外部参考答复/)
  assert.match(rendered, /Gemini Web · 4 Neon（手动咨询）/, '旧咨询保留 Gemini 来源')
  assert.match(rendered, /外部 AI 咨询/)
  assert.match(rendered, /任意外部 AI/)
  assert.equal(controller.data.pending[0].canAccept, false)
  assert.equal(controller.data.pending[0].canMerge, false)
  controller.destroy()
})

test('从问题和可编辑文件清单创建，回填携带当前修订和稳定操作 ID', async () => {
  const {advisor} = load()
  const doc = new FakeDocument()
  const calls = []
  let pending = [baseConsultation()]
  let history = []
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async call(method, params) {
      calls.push({method, params})
      if (method === 'advisor.state') {
        const selected = params.id ? history.find(item => item.id === params.id) || pending.find(item => item.id === params.id) : null
        return stateValue({pending, history, selected})
      }
      if (method === 'advisor.create') {
        const created = baseConsultation({
          id: 'ADV-created', question: params.question, files: params.files, prompt: '新提问',
          modelName: params.target || '外部 AI（手动咨询）',
        })
        pending = [created, ...pending]
        return created
      }
      if (method === 'advisor.answer') {
        const answered = baseConsultation({
          id: params.id, question: '答案回填', status: 'answered', statusLabel: '已回填', revision: 2,
          answerCount: 1, latestAnswerPreview: params.text, answeredAt: '2026-11-22T03:00:00.000Z',
        })
        pending = pending.filter(item => item.id !== params.id)
        history = [answered, ...history]
        return {duplicate: true, consultation: answered, answer: {text: params.text}, referenceLabel: '外部参考'}
      }
      throw new Error('unexpected ' + method)
    },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  controller.refs.question.value = '请只根据这两份文件给出第一阶段风险。'
  controller.refs.target.value = 'ChatGPT'
  controller.refs.files.value = 'README.md\ndocs/开发计划.md\n'
  const created = await controller.createConsultation()
  assert.equal(created.id, 'ADV-created')
  const createCall = calls.find(call => call.method === 'advisor.create')
  assert.deepEqual([...createCall.params.files], ['README.md', 'docs/开发计划.md'])
  assert.equal(createCall.params.target, 'ChatGPT')
  assert.match(createCall.params.requestId, /^advisor-create-ui-/)
  assert.equal(controller.refs.question.value, '')
  assert.equal(controller.refs.target.value, '')

  const answer = controller.root.querySelector('[data-advisor-answer="ADV-test-1"]')
  answer.value = '这是从外部 AI 粘回的答复。'
  const saved = await controller.saveAnswer(controller.data.pending.find(item => item.id === 'ADV-test-1'))
  assert.equal(saved.duplicate, true)
  const answerCall = calls.find(call => call.method === 'advisor.answer')
  assert.equal(answerCall.params.id, 'ADV-test-1')
  assert.equal(answerCall.params.expectedRevision, 1)
  assert.match(answerCall.params.requestId, /^advisor-answer-ui-/)
  assert.match(controller.refs.status.textContent, /相同答复已存在，没有重复记录/)
  assert.ok(calls.every(call => call.method.startsWith('advisor.')))
  controller.destroy()
})

test('复制按钮只复制当前选区，不复制未选择的全文', async () => {
  const {advisor, clipboard} = load()
  const doc = new FakeDocument()
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async call() { return stateValue({pending: [baseConsultation()]}) },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  controller.refs.question.value = '只复制这一段文字后面的内容'
  controller.refs.question.selectionStart = 0
  controller.refs.question.selectionEnd = 6
  doc.activeElement = controller.refs.question
  assert.equal(await controller.copySelected(), true)
  assert.deepEqual(clipboard, ['只复制这一段'])

  controller.refs.question.selectionEnd = 0
  assert.equal(await controller.copySelected(), false)
  assert.equal(clipboard.length, 1)
  assert.match(controller.refs.status.textContent, /请先.*选择/)
  controller.destroy()
})

test('标签适用于任意外部 AI，复制全部问题与材料包含咨询全文', async () => {
  const {advisor, clipboard} = load()
  const doc = new FakeDocument()
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async call() { return stateValue({pending: [baseConsultation()]}) },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  const rendered = walk(controller.root).map(node => node.textContent).join('\n')
  assert.match(rendered, /外部 AI 咨询/)
  assert.match(rendered, /目标外部 AI（可选）/)
  assert.match(rendered, /复制问题与材料/)
  assert.match(rendered, /粘贴外部 AI 答复/)
  assert.doesNotMatch(rendered, /Gemini Web/)
  assert.equal(await controller.copyPrompt(controller.data.pending[0]), true)
  assert.deepEqual(clipboard, [baseConsultation().prompt])
  assert.match(controller.refs.status.textContent, /已复制问题与材料清单/)
  controller.destroy()
})

test('空答复提示使用外部 AI 措辞', async () => {
  const {advisor} = load()
  const doc = new FakeDocument()
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async call() { return stateValue({pending: [baseConsultation()]}) },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  const answer = controller.root.querySelector('[data-advisor-answer="ADV-test-1"]')
  answer.value = '   '
  const result = await controller.saveAnswer(controller.data.pending[0])
  assert.equal(result, null)
  assert.match(controller.refs.status.textContent, /请先粘贴外部 AI 答复/)
  controller.destroy()
})

test('旧 Gemini 待回填记录保留来源，预览和复制提示不再要求新建 Gemini 对话', async () => {
  const {advisor, clipboard} = load()
  const doc = new FakeDocument()
  const legacyPrompt = [
    '外部 AI 咨询 · 外部 AI（手动咨询）',
    '目标外部 AI\n任意外部 AI（由用户选择）',
    '发送方式\n这是一次手动外部咨询。请由用户自己把下列项目文件和本段文字交给选定的外部 AI，由该外部 AI 直接作答。',
    '咨询问题\n旧 Gemini 咨询问题',
    '手动转交的项目文件（相对路径）\n- README.md',
  ].join('\n\n')
  const legacy = baseConsultation({
    id: 'ADV-legacy-pending',
    question: '旧 Gemini 咨询问题',
    modelId: 'gemini-web-4-neon-manual',
    modelName: 'Gemini Web · 4 Neon（手动咨询）',
    prompt: legacyPrompt,
  })
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async call(method) {
      if (method !== 'advisor.state') throw new Error('unexpected ' + method)
      return stateValue({pending: [legacy]})
    },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  const rendered = walk(controller.root).map(node => node.textContent).join('\n')
  assert.match(rendered, /Gemini Web · 4 Neon（手动咨询）/, '旧咨询保留 Gemini 来源')
  assert.doesNotMatch(rendered, /新建对话|手动网页咨询/)
  const promptBox = controller.root.querySelector('[data-advisor-prompt="ADV-legacy-pending"]')
  assert.equal(promptBox.value, legacyPrompt)
  assert.doesNotMatch(promptBox.value, /新建对话|手动网页咨询/)
  assert.equal(await controller.copyPrompt(controller.data.pending[0]), true)
  assert.deepEqual(clipboard, [legacyPrompt])
  assert.doesNotMatch(clipboard[0], /新建对话|手动网页咨询/)
  controller.destroy()
})

test('看板通过主进程复制入口复制，不依赖被拒绝的浏览器剪贴板权限', async () => {
  const {advisor, clipboard} = load({
    clipboardWrite: async () => {
      const error = new Error('Permission denied')
      error.name = 'NotAllowedError'
      throw error
    },
  })
  const doc = new FakeDocument()
  const copied = []
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async copyText(value) { copied.push(value) },
    async call() { return stateValue({pending: [baseConsultation()]}) },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready

  controller.refs.question.value = '看板里选中的文字'
  controller.refs.question.selectionStart = 0
  controller.refs.question.selectionEnd = 5
  doc.activeElement = controller.refs.question
  assert.equal(await controller.copySelected(), true)
  assert.deepEqual(copied, ['看板里选中'])

  assert.equal(await controller.copyPrompt(controller.data.pending[0]), true)
  assert.deepEqual(copied, ['看板里选中', baseConsultation().prompt])
  assert.deepEqual(clipboard, [])
  assert.match(controller.refs.status.textContent, /已复制问题与材料清单/)
  controller.destroy()
})

test('旧修订回填失败后回读记录，前端不自行判定验收', async () => {
  const {advisor} = load()
  const doc = new FakeDocument()
  const calls = []
  let answerAttempts = 0
  const ctx = {
    document: doc,
    openDialog() {},
    notify() {},
    async call(method, params) {
      calls.push({method, params})
      if (method === 'advisor.state') return stateValue({pending: [baseConsultation({revision: 4})]})
      if (method === 'advisor.answer') {
        answerAttempts += 1
        throw new Error('咨询版本已变化，请刷新后重试')
      }
      throw new Error('unexpected ' + method)
    },
  }
  const controller = advisor.openAdvisor(ctx)
  await controller.ready
  const answer = controller.root.querySelector('[data-advisor-answer="ADV-test-1"]')
  answer.value = '外部答复'
  const result = await controller.saveAnswer(controller.data.pending[0])
  assert.equal(result, null)
  assert.equal(answerAttempts, 1)
  assert.ok(calls.filter(call => call.method === 'advisor.state').length >= 2)
  assert.match(controller.refs.status.textContent, /版本已变化/)
  assert.equal(controller.data.pending[0].canAccept, false)
  assert.equal(controller.data.pending[0].canMerge, false)
  controller.destroy()
})

test('咨询面板不使用 HTML 解析、文件系统、Git 或网络入口', () => {
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
  assert.doesNotMatch(source, /node:fs|node:child_process|readFile|writeFile|require\(|fetch\(/)
  assert.doesNotMatch(source, /openExternal|shell\./)
})
