'use strict'

// 外部 AI 手动咨询面板。普通浏览器脚本，不访问文件系统、Git 或账号。
// 所有项目数据只通过 ctx.call 读取和保存；复制按钮复制选区或整段咨询提示。
;(function (scope) {
  const FALLBACK_MODEL = '外部 AI（手动咨询）'
  const FALLBACK_MODEL_ID = 'external-ai-manual'
  const EXTERNAL_LABEL = '外部参考'
  const MAX_QUESTION = 8000
  const MAX_ANSWER = 60000
  const MAX_FILES = 12
  const MAX_TARGET = 80

  function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  function text(value, fallback = '') {
    return value == null ? fallback : String(value)
  }

  function list(value) {
    return Array.isArray(value) ? value : []
  }

  function normaliseFiles(value) {
    const result = []
    const seen = new Set()
    for (const raw of list(value)) {
      const item = isRecord(raw) ? raw.path : raw
      if (typeof item !== 'string' || !item.trim()) continue
      const file = item.trim().replace(/\\/g, '/').replace(/^\.\/+/, '')
      if (!file) continue
      const key = file.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push(file)
    }
    return result
  }

  function normaliseAnswer(value) {
    if (!isRecord(value)) return null
    return {
      id: text(value.id),
      revision: Number.isSafeInteger(value.revision) ? value.revision : 0,
      text: text(value.text),
      createdAt: text(value.createdAt),
      externalReference: true,
      referenceLabel: text(value.referenceLabel, EXTERNAL_LABEL),
      canAccept: false,
      canMerge: false,
    }
  }

  function normaliseConsultation(value) {
    if (!isRecord(value) || !text(value.id)) return null
    const status = value.status === 'answered' ? 'answered' : 'pending'
    return {
      id: text(value.id),
      requestId: text(value.requestId),
      question: text(value.question),
      files: normaliseFiles(value.files),
      prompt: text(value.prompt),
      status,
      statusLabel: status === 'answered' ? '已回填' : '待回填',
      revision: Number.isSafeInteger(value.revision) ? value.revision : 1,
      modelId: text(value.modelId, FALLBACK_MODEL_ID),
      modelName: text(value.modelName, FALLBACK_MODEL),
      createdBy: text(value.createdBy, '项目总控'),
      createdAt: text(value.createdAt),
      updatedAt: text(value.updatedAt),
      answeredAt: value.answeredAt == null ? null : text(value.answeredAt),
      answerCount: Number.isSafeInteger(value.answerCount) ? value.answerCount : 0,
      latestAnswerPreview: text(value.latestAnswerPreview),
      latestAnswerAt: value.latestAnswerAt == null ? null : text(value.latestAnswerAt),
      answers: list(value.answers).map(normaliseAnswer).filter(Boolean),
      externalReference: true,
      referenceLabel: text(value.referenceLabel, EXTERNAL_LABEL),
      canAccept: false,
      canMerge: false,
    }
  }

  function normaliseState(value) {
    if (!isRecord(value)) throw new Error('核心返回的咨询状态无效')
    const model = isRecord(value.model) ? value.model : {}
    const pending = list(value.pending).map(normaliseConsultation).filter(Boolean)
    const history = list(value.history).map(normaliseConsultation).filter(Boolean)
    return {
      model: {
        id: text(model.id, FALLBACK_MODEL_ID),
        name: text(model.name, FALLBACK_MODEL),
        mode: 'manual',
        externalReference: true,
        canAccept: false,
        canMerge: false,
      },
      capabilities: isRecord(value.capabilities) ? value.capabilities : {},
      referenceLabel: text(value.referenceLabel, EXTERNAL_LABEL),
      suggestedFiles: normaliseFiles(value.suggestedFiles),
      pending,
      history,
      selected: normaliseConsultation(value.selected),
      counts: {
        pending: Number.isSafeInteger(value.counts?.pending) ? value.counts.pending : pending.length,
        answered: Number.isSafeInteger(value.counts?.answered) ? value.counts.answered : history.length,
      },
      externalReference: true,
      canAccept: false,
      canMerge: false,
    }
  }

  function ownerDocument(ctx) {
    try {
      if (ctx?.document && typeof ctx.document.createElement === 'function') return ctx.document
    } catch {}
    try {
      if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') return document
    } catch {}
    return null
  }

  function node(doc, tag, content, className) {
    const element = doc.createElement(tag)
    if (content != null) element.textContent = text(content)
    if (className) element.className = className
    return element
  }

  function add(parent, ...children) {
    for (const child of children) if (child != null) parent.appendChild(child)
  }

  function makeButton(doc, label, action, className) {
    const button = node(doc, 'button', label, className)
    button.type = 'button'
    if (typeof action === 'function') button.addEventListener('click', action)
    return button
  }

  function call(ctx, method, params = {}) {
    if (typeof ctx?.call !== 'function') return Promise.reject(new Error('当前看板没有提供项目调用入口'))
    try {
      return Promise.resolve(ctx.call(method, params))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function notify(ctx, message) {
    if (typeof ctx?.notify !== 'function') return
    try {
      ctx.notify(message)
    } catch {}
  }

  function requestId(prefix) {
    const crypto = scope.crypto || globalThis.crypto
    if (crypto && typeof crypto.randomUUID === 'function') return prefix + '-' + crypto.randomUUID()
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)
  }

  function simpleDigest(value) {
    let hash = 2166136261
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    return (hash >>> 0).toString(16)
  }

  function selectedText(doc) {
    const active = doc?.activeElement
    if (active && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number' &&
      active.selectionEnd > active.selectionStart) {
      return text(active.value).slice(active.selectionStart, active.selectionEnd)
    }
    let selection = null
    try {
      selection = typeof doc?.getSelection === 'function' ? doc.getSelection()
        : doc?.defaultView?.getSelection?.() || null
    } catch {}
    return selection && typeof selection.toString === 'function' ? text(selection.toString()) : ''
  }

  async function writeClipboard(ctx, doc, value) {
    if (typeof ctx?.copyText === 'function') {
      try {
        await ctx.copyText(value)
        return ''
      } catch (error) {
        return '复制失败 · ' + errorMessage(error)
      }
    }
    const clipboard = scope.navigator?.clipboard || doc?.defaultView?.navigator?.clipboard
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      return '当前窗口没有可用的剪贴板入口'
    }
    try {
      await clipboard.writeText(value)
      return ''
    } catch (error) {
      return '复制失败 · ' + errorMessage(error)
    }
  }

  async function copySelection(ctx, doc, state) {
    const selected = selectedText(doc)
    if (!selected) {
      setStatus(state, '请先在提问或答复文本中选择要复制的内容', 'error')
      return false
    }
    const failure = await writeClipboard(ctx, doc, selected)
    if (failure) {
      setStatus(state, failure, 'error')
      return false
    }
    setStatus(state, '已复制所选文字', 'ok')
    notify(ctx, '已复制所选文字')
    return true
  }

  async function copyPrompt(ctx, doc, state, consultation) {
    const value = text(consultation.prompt)
    if (!value.trim()) {
      setStatus(state, '当前咨询没有可复制的问题', 'error')
      return false
    }
    const failure = await writeClipboard(ctx, doc, value)
    if (failure) {
      setStatus(state, failure, 'error')
      return false
    }
    setStatus(state, '已复制问题与材料清单', 'ok')
    notify(ctx, '已复制问题与材料清单')
    return true
  }

  function errorMessage(error) {
    return text(error && error.message ? error.message : error, '操作失败')
  }

  function setStatus(state, message, kind = '') {
    state.statusText = message
    state.statusKind = kind
    if (state.statusNode) {
      state.statusNode.textContent = message
      state.statusNode.className = 'documents-status' + (kind ? ' ' + kind : '')
    }
  }

  function formatTime(value) {
    if (!value) return '未记录'
    const date = new Date(value)
    return Number.isNaN(date.valueOf()) ? text(value) : date.toLocaleString('zh-CN', {hour12: false})
  }

  function mountPanel(ctx, doc, root) {
    if (typeof ctx.openDialog === 'function') {
      try {
        ctx.openDialog('外部 AI 咨询', [root])
        return {dialog: null, close: null}
      } catch {}
    }
    if (!doc.body) return undefined
    const dialog = node(doc, 'dialog', null, 'advisor-dialog')
    dialog.setAttribute('aria-label', '外部 AI 咨询')
    const head = node(doc, 'header', null, 'documents-dialog-head')
    const close = makeButton(doc, '关闭', null, 'documents-dialog-close')
    add(head, node(doc, 'h2', '外部 AI 咨询'), close)
    add(dialog, head, root)
    doc.body.appendChild(dialog)
    if (typeof dialog.showModal === 'function') {
      try { dialog.showModal() } catch {}
    } else {
      dialog.setAttribute('open', '')
    }
    return {dialog, close}
  }

  function createPanel(ctx, doc) {
    const root = node(doc, 'div', null, 'advisor-panel')
    root.setAttribute('role', 'region')
    root.setAttribute('aria-label', '外部 AI 咨询')
    root.setAttribute('data-board-advisor', 'true')

    const head = node(doc, 'header', null, 'documents-head')
    const titleBox = node(doc, 'div', null, 'documents-title')
    const heading = node(doc, 'h2', '外部 AI 咨询')
    const badge = node(doc, 'span', EXTERNAL_LABEL, 'badge review')
    heading.appendChild(badge)
    add(titleBox, heading, node(doc, 'p', '任意外部 AI · 手动转交 · 只保存外部参考', 'documents-subtitle'))
    const refresh = makeButton(doc, '刷新记录', () => { void read(state.selectedId) }, null, 'documents-refresh')
    refresh.setAttribute('data-advisor-action', 'refresh')
    const actions = node(doc, 'div', null, 'documents-actions')
    actions.appendChild(refresh)
    add(head, titleBox, actions)

    const boundary = node(doc, 'p',
      '由你手动发往任意外部 AI，例如 Gemini、ChatGPT 或 Claude。调度不会上传文件、不会调用模型、不需要 API 密钥；粘回的答复只作为外部参考，不能自动判验收或合并。',
      'subtle advisor-boundary')

    const compose = node(doc, 'section', null, 'section advisor-compose')
    compose.appendChild(node(doc, 'h3', '创建咨询'))
    const questionLabel = node(doc, 'label', null, 'field')
    questionLabel.appendChild(node(doc, 'span', '咨询问题'))
    const question = node(doc, 'textarea')
    question.rows = 4
    question.maxLength = MAX_QUESTION
    question.placeholder = '写清要外部顾问回答的具体问题。'
    question.setAttribute('data-advisor-field', 'question')
    questionLabel.appendChild(question)

    const targetLabel = node(doc, 'label', null, 'field')
    targetLabel.appendChild(node(doc, 'span', '目标外部 AI（可选）'))
    const target = node(doc, 'input')
    target.type = 'text'
    target.maxLength = MAX_TARGET
    target.placeholder = '例如 Gemini、ChatGPT、Claude；留空记为外部 AI'
    target.setAttribute('data-advisor-field', 'target')
    targetLabel.appendChild(target)

    const filesLabel = node(doc, 'label', null, 'field')
    filesLabel.appendChild(node(doc, 'span', '项目文件清单（每行一个项目相对路径）'))
    const files = node(doc, 'textarea')
    files.rows = 5
    files.placeholder = 'README.md\ndocs/开发计划.md'
    files.setAttribute('data-advisor-field', 'files')
    filesLabel.appendChild(files)
    compose.append(questionLabel, targetLabel, filesLabel,
      node(doc, 'p', '目标名称会写入新记录和外部咨询提示，旧记录保留原有来源。默认建议可编辑；只接受项目内真实普通文件，不会读取文件内容，也不会自动上传。', 'subtle'))

    const composeActions = node(doc, 'div', null, 'actions')
    const create = makeButton(doc, '创建待回填咨询', () => { void createConsultation() }, 'primary')
    create.setAttribute('data-advisor-action', 'create')
    const copy = makeButton(doc, '复制所选文字', () => { void copySelection(ctx, doc, state) })
    copy.setAttribute('data-advisor-action', 'copy-selection')
    add(composeActions, create, copy)
    compose.appendChild(composeActions)

    const status = node(doc, 'p', '', 'documents-status')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    status.setAttribute('data-advisor-status', 'true')

    const pending = node(doc, 'section', null, 'section advisor-pending')
    const pendingTitle = node(doc, 'h3', '待回填')
    pending.appendChild(pendingTitle)
    const pendingList = node(doc, 'div', null, 'advisor-list')
    pending.appendChild(pendingList)

    const history = node(doc, 'section', null, 'section advisor-history')
    const historyTitle = node(doc, 'h3', '历史外部参考')
    history.appendChild(historyTitle)
    const historyList = node(doc, 'div', null, 'advisor-list')
    history.appendChild(historyList)
    const selectedBox = node(doc, 'div', null, 'advisor-selected')
    history.appendChild(selectedBox)

    add(root, head, boundary, compose, status, pending, history)
    const mounted = mountPanel(ctx, doc, root)
    if (mounted === undefined) return null

    const state = {
      data: normaliseState({}),
      loaded: false,
      busy: false,
      filesTouched: false,
      createSignature: '',
      createRequestId: '',
      answerRequests: new Map(),
      selectedId: '',
      statusText: '',
      statusKind: '',
      statusNode: status,
    }
    state.statusNode = status
    let destroyed = false
    let ownDialog = mounted?.dialog || null
    let controller
    let generation = 0

    function current(version) {
      return !destroyed && version === generation
    }

    function syncButtons() {
      create.disabled = state.busy || !question.value.trim()
      refresh.disabled = state.busy
      copy.disabled = false
      create.setAttribute('aria-busy', String(state.busy))
    }

    function applyDefaults() {
      if (state.filesTouched || files.value.trim()) return
      files.value = state.data.suggestedFiles.join('\n')
    }

    function metadataCard(consultation) {
      const card = node(doc, 'article', null, 'plugin advisor-card')
      const top = node(doc, 'div', null, 'rowline')
      const title = node(doc, 'h3', consultation.question.split('\n')[0].slice(0, 160) || consultation.id)
      top.append(title, node(doc, 'span', consultation.statusLabel, 'badge ' + (consultation.status === 'answered' ? 'done' : 'review')))
      card.appendChild(top)
      card.appendChild(node(doc, 'p',
        consultation.id + ' · ' + consultation.modelName + ' · 修订 ' + consultation.revision + ' · ' + EXTERNAL_LABEL,
        'mono subtle'))
      card.appendChild(node(doc, 'p',
        '创建 ' + formatTime(consultation.createdAt) + (consultation.answeredAt ? ' · 回填 ' + formatTime(consultation.answeredAt) : ''),
        'subtle'))
      return card
    }

    function fileList(consultation) {
      const box = node(doc, 'div', null, 'advisor-files')
      box.appendChild(node(doc, 'h4', '手动转交文件'))
      if (!consultation.files.length) {
        box.appendChild(node(doc, 'p', '没有指定项目文件。', 'subtle'))
        return box
      }
      const ul = node(doc, 'ul')
      for (const file of consultation.files) ul.appendChild(node(doc, 'li', file, 'mono'))
      box.appendChild(ul)
      return box
    }

    function promptBox(consultation) {
      const box = node(doc, 'section', null, 'advisor-prompt')
      box.appendChild(node(doc, 'h4', '复制问题与材料'))
      const prompt = node(doc, 'textarea')
      prompt.rows = 11
      prompt.readOnly = true
      prompt.value = consultation.prompt
      prompt.setAttribute('data-advisor-prompt', consultation.id)
      prompt.setAttribute('aria-label', '外部 AI 咨询全文')
      box.appendChild(prompt)
      const copyAll = makeButton(doc, '复制全部问题与材料', () => { void copyPrompt(ctx, doc, state, consultation) })
      copyAll.setAttribute('data-advisor-action', 'copy-prompt')
      copyAll.setAttribute('data-advisor-id', consultation.id)
      box.appendChild(copyAll)
      box.appendChild(node(doc, 'p', '文本包含咨询问题和材料清单。也可以先选中需要的文字，或 Ctrl+A 全选，再点“复制所选文字”。', 'subtle'))
      return box
    }

    function renderPending() {
      pendingList.replaceChildren()
      pendingTitle.textContent = '待回填 · ' + state.data.counts.pending
      if (!state.data.pending.length) {
        pendingList.appendChild(node(doc, 'p', '当前没有待回填咨询。', 'subtle'))
        return
      }
      for (const consultation of state.data.pending) {
        const card = metadataCard(consultation)
        card.appendChild(node(doc, 'p', consultation.question, 'advisor-question'))
        card.append(fileList(consultation), promptBox(consultation))

        const answerLabel = node(doc, 'label', null, 'field')
        answerLabel.appendChild(node(doc, 'span', '粘贴外部 AI 答复'))
        const answer = node(doc, 'textarea')
        answer.rows = 8
        answer.maxLength = MAX_ANSWER
        answer.placeholder = '粘贴外部 AI 答复原文。保存后会标为外部参考。'
        answer.setAttribute('data-advisor-answer', consultation.id)
        answerLabel.appendChild(answer)
        card.appendChild(answerLabel)

        const answerActions = node(doc, 'div', null, 'actions')
        const save = makeButton(doc, '保存为外部参考', () => { void saveAnswer(consultation) }, 'primary')
        save.setAttribute('data-advisor-action', 'answer')
        save.setAttribute('data-advisor-id', consultation.id)
        const copy = makeButton(doc, '复制所选文字', () => { void copySelection(ctx, doc, state) })
        add(answerActions, save, copy)
        card.appendChild(answerActions)
        card.appendChild(node(doc, 'p', '这是外部 AI 意见，不能替代验收结论或 Git 合并授权。', 'subtle advisor-reference-note'))
        pendingList.appendChild(card)
      }
      syncButtons()
    }

    function renderSelected() {
      selectedBox.replaceChildren()
      const selected = state.data.selected
      if (!selected) return
      const card = metadataCard(selected)
      card.appendChild(node(doc, 'p', selected.question, 'advisor-question'))
      card.appendChild(fileList(selected))
      if (!selected.answers.length) {
        card.appendChild(node(doc, 'p', '这条咨询还在等待答复。', 'subtle'))
      }
      for (const answer of selected.answers) {
        const block = node(doc, 'article', null, 'advisor-answer')
        block.appendChild(node(doc, 'h4', EXTERNAL_LABEL + ' · 第 ' + answer.revision + ' 版'))
        block.appendChild(node(doc, 'p', '保存于 ' + formatTime(answer.createdAt) + ' · 仅供人工讨论', 'subtle'))
        const body = node(doc, 'textarea')
        body.readOnly = true
        body.rows = 8
        body.value = answer.text
        body.setAttribute('aria-label', '历史外部答复')
        block.appendChild(body)
        card.appendChild(block)
      }
      selectedBox.appendChild(card)
    }

    function renderHistory() {
      historyList.replaceChildren()
      historyTitle.textContent = '历史外部参考 · ' + state.data.counts.answered
      if (!state.data.history.length) {
        historyList.appendChild(node(doc, 'p', '还没有已回填的咨询。', 'subtle'))
        renderSelected()
        return
      }
      for (const consultation of state.data.history) {
        const card = metadataCard(consultation)
        card.appendChild(node(doc, 'p', consultation.question, 'advisor-question'))
        if (consultation.latestAnswerPreview) {
          card.appendChild(node(doc, 'pre', consultation.latestAnswerPreview, 'advisor-preview'))
        }
        const open = makeButton(doc, '查看完整答复', async () => {
          if (state.busy) return
          await read(consultation.id)
        })
        open.setAttribute('data-advisor-action', 'history')
        open.setAttribute('data-advisor-id', consultation.id)
        card.appendChild(open)
        historyList.appendChild(card)
      }
      renderSelected()
    }

    async function read(selectedId = '') {
      const version = ++generation
      state.busy = true
      state.selectedId = selectedId
      setStatus(state, '正在读取咨询记录', 'busy')
      syncButtons()
      try {
        const result = await call(ctx, 'advisor.state', selectedId ? {id: selectedId} : {})
        if (!current(version)) return false
        state.data = normaliseState(result)
        state.loaded = true
        applyDefaults()
        renderPending()
        renderHistory()
        setStatus(state, state.data.pending.length
          ? '有 ' + state.data.pending.length + ' 条咨询等待手动回填'
          : '没有待回填咨询。历史答复保留为外部参考。', '')
        return true
      } catch (error) {
        if (current(version)) setStatus(state, '读取失败 · ' + errorMessage(error), 'error')
        return false
      } finally {
        if (current(version)) {
          state.busy = false
          syncButtons()
        }
      }
    }

    function filesFromField() {
      return files.value.replace(/\r\n?/g, '\n').split('\n')
        .map(item => item.trim()).filter(Boolean).slice(0, MAX_FILES + 1)
    }

    async function createConsultation() {
      if (state.busy) return null
      const questionText = question.value.trim()
      if (!questionText) {
        setStatus(state, '请先填写咨询问题', 'error')
        question.focus?.()
        return null
      }
      const chosenFiles = filesFromField()
      const targetName = target.value.trim()
      const signature = JSON.stringify([questionText, chosenFiles, targetName])
      if (state.createSignature !== signature) {
        state.createSignature = signature
        state.createRequestId = requestId('advisor-create-ui')
      }
      state.busy = true
      syncButtons()
      setStatus(state, '正在保存咨询草稿', 'busy')
      try {
        const result = await call(ctx, 'advisor.create', {
          question: questionText,
          files: chosenFiles,
          target: targetName,
          requestId: state.createRequestId,
        })
        const saved = normaliseConsultation(result)
        state.createSignature = ''
        state.createRequestId = ''
        question.value = ''
        target.value = ''
        state.filesTouched = false
        await read()
        setStatus(state, '咨询已保存' + (saved ? ' · ' + saved.id : '') + '，可复制问题与材料并手动转交', 'ok')
        notify(ctx, '咨询已保存，等待手动回填')
        return saved
      } catch (error) {
        setStatus(state, '创建失败 · ' + errorMessage(error), 'error')
        return null
      } finally {
        state.busy = false
        syncButtons()
      }
    }

    async function saveAnswer(consultation) {
      if (state.busy) return null
      const answer = findNode(root, '[data-advisor-answer="' + cssValue(consultation.id) + '"]')
      const value = text(answer?.value).trim()
      if (!value) {
        setStatus(state, '请先粘贴外部 AI 答复', 'error')
        answer?.focus?.()
        return null
      }
      const signature = consultation.id + ':' + consultation.revision + ':' + simpleDigest(value)
      const existing = state.answerRequests.get(consultation.id)
      if (!existing || existing.signature !== signature) {
        state.answerRequests.set(consultation.id, {signature, requestId: requestId('advisor-answer-ui')})
      }
      const pendingRequest = state.answerRequests.get(consultation.id)
      state.busy = true
      syncButtons()
      setStatus(state, '正在保存外部答复', 'busy')
      try {
        const result = await call(ctx, 'advisor.answer', {
          id: consultation.id,
          text: value,
          expectedRevision: consultation.revision,
          requestId: pendingRequest.requestId,
        })
        state.answerRequests.delete(consultation.id)
        if (answer) answer.value = ''
        const duplicate = !!(result && result.duplicate)
        await read()
        setStatus(state, duplicate ? '相同答复已存在，没有重复记录' : '答复已保存为外部参考', 'ok')
        notify(ctx, duplicate ? '相同答复已存在' : '答复已保存为外部参考')
        return result
      } catch (error) {
        const message = errorMessage(error)
        setStatus(state, '回填失败 · ' + message, 'error')
        if (/版本|刷新|未找到/.test(message)) {
          await read()
          setStatus(state, '回填失败 · ' + message + ' · 已刷新为当前记录', 'error')
        }
        return null
      } finally {
        state.busy = false
        syncButtons()
      }
    }

    question.addEventListener('input', () => {
      state.createSignature = ''
      state.createRequestId = ''
      syncButtons()
    })
    target.addEventListener('input', () => {
      state.createSignature = ''
      state.createRequestId = ''
    })
    files.addEventListener('input', () => {
      state.filesTouched = true
      state.createSignature = ''
      state.createRequestId = ''
    })

    if (ownDialog?.close) ownDialog.close.addEventListener('click', () => { controller.destroy() })

    function destroy() {
      if (destroyed) return
      destroyed = true
      generation += 1
      if (root.parentNode) root.parentNode.removeChild(root)
      if (ownDialog) {
        try { if (ownDialog.open) ownDialog.close() } catch {}
        if (ownDialog.parentNode) ownDialog.parentNode.removeChild(ownDialog)
      }
      if (scope.__boardAdvisorCurrent === controller) scope.__boardAdvisorCurrent = null
    }

    controller = {
      root,
      element: root,
      node: root,
      container: root,
      doc,
      ready: null,
      reload: read,
      refresh: () => read(state.selectedId),
      read,
      createConsultation,
      saveAnswer,
      copySelected: () => copySelection(ctx, doc, state),
      copyPrompt: consultation => copyPrompt(ctx, doc, state, consultation),
      destroy,
      refs: {question, target, files, create, copy, status, pendingList, historyList, selectedBox},
      get state() { return state },
      get data() { return state.data },
    }
    renderPending()
    renderHistory()
    syncButtons()
    return controller
  }

  function cssValue(value) {
    if (scope.CSS && typeof scope.CSS.escape === 'function') return scope.CSS.escape(value)
    return String(value).replace(/["\\]/g, '\\$&')
  }

  function findNode(root, selector) {
    if (!root || typeof root.querySelector !== 'function') return null
    try {
      return root.querySelector(selector)
    } catch {
      return null
    }
  }

  function openAdvisor(ctx) {
    if (!isRecord(ctx)) throw new Error('需要看板上下文')
    const doc = ownerDocument(ctx)
    if (!doc) throw new Error('当前环境没有浏览器文档')
    if (typeof ctx.call !== 'function') throw new Error('看板上下文缺少项目调用入口')
    if (scope.__boardAdvisorCurrent) {
      try { scope.__boardAdvisorCurrent.destroy() } catch {}
    }
    const controller = createPanel(ctx, doc)
    if (!controller) return null
    scope.__boardAdvisorCurrent = controller
    controller.ready = controller.read()
    return controller
  }

  scope.boardAdvisor = {
    openAdvisor,
    normaliseState,
    normaliseConsultation,
    normaliseFiles,
    copySelection,
    selectedText,
    modelName: FALLBACK_MODEL,
    referenceLabel: EXTERNAL_LABEL,
  }
})(typeof window === 'undefined' ? globalThis : window)
