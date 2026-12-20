'use strict'

// 项目文档面板：普通浏览器脚本，不依赖打包器或外部库。
// 只通过 textContent 写入项目内容，避免 Markdown、任务标题和路径注入 HTML。
;(function (scope) {
  const STYLE_OPTIONS = Object.freeze([
    { id: 'markdown', label: '常规 Markdown', hint: '短标题、列表、表格与代码块' },
    { id: 'microsoft', label: 'Microsoft 风格', hint: '概述、前提、步骤、结果、参考' },
    { id: 'google', label: 'Google 风格', hint: '任务导向、祈使句、短段落' },
    { id: 'custom', label: '自定义模板', hint: '沿用团队提供的章节与字段' },
  ])
  const STYLE_IDS = new Set(STYLE_OPTIONS.map(option => option.id))
  const STYLE_ALIASES = {md: 'markdown', 'markdown-style': 'markdown', ms: 'microsoft',
    'microsoft-style': 'microsoft', 'google-style': 'google', template: 'custom'}
  const DEFAULT_SETTINGS = Object.freeze({style: 'markdown', template: ''})
  const DIFF_LABELS = Object.freeze({working: '工作树未提交变化', commit: '最近一次提交',
    untracked: '尚未纳入 Git', none: '没有可显示的差异'})

  function valueText(value) {
    return value == null ? '' : String(value)
  }

  function record(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
  }

  function compareText(left, right) {
    return left < right ? -1 : left > right ? 1 : 0
  }

  function normaliseStyle(value, fallback = 'markdown') {
    const key = valueText(value).trim().toLowerCase()
    if (!key) return fallback
    if (STYLE_IDS.has(key)) return key
    if (Object.hasOwn(STYLE_ALIASES, key)) return STYLE_ALIASES[key]
    return fallback
  }

  function normaliseSettings(value) {
    const source = record(value) ? value : {}
    return {
      style: normaliseStyle(source.style, DEFAULT_SETTINGS.style),
      template: typeof source.template === 'string' ? source.template : '',
      ...(Number.isSafeInteger(source.revision) ? {revision:source.revision} : {}),
    }
  }

  function normaliseFile(value) {
    const source = record(value) ? value : {}
    const raw = typeof value === 'string' ? value : source.path
    if (typeof raw !== 'string') return null
    const path = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!path) return null
    return {path, updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : ''}
  }

  function normaliseFiles(value) {
    const result = []
    const seen = new Set()
    for (const item of Array.isArray(value) ? value : []) {
      const file = normaliseFile(item)
      if (!file) continue
      const key = file.path.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push(file)
    }
    return result.sort((left, right) => compareText(left.path, right.path))
  }

  function normaliseTask(value, fallbackId) {
    if (!record(value)) return null
    const id = value.id != null ? valueText(value.id) : value.taskId != null ? valueText(value.taskId)
      : value.title != null ? valueText(value.title) : fallbackId
    if (!id) return null
    return {id, title: valueText(value.title) || id, status: valueText(value.status) || 'unknown',
      commit: valueText(value.commit), updatedAt: valueText(value.updatedAt)}
  }

  function normaliseLinks(value) {
    const byPath = new Map()
    const add = (path, tasks) => {
      const key = valueText(path).trim().replace(/\\/g, '/').replace(/^\.\//, '')
      if (!key || !Array.isArray(tasks)) return
      const list = byPath.get(key) || []
      for (let index = 0; index < tasks.length; index += 1) {
        const task = normaliseTask(tasks[index], key + '-' + index)
        if (task && !list.some(item => item.id === task.id)) list.push(task)
      }
      byPath.set(key, list)
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        if (!record(item)) continue
        if (Array.isArray(item.tasks)) add(item.path, item.tasks)
        else if (item.path && (item.id != null || item.taskId != null)) add(item.path, [item])
      }
    } else if (record(value)) {
      for (const [path, tasks] of Object.entries(value)) {
        if (Array.isArray(tasks)) add(path, tasks)
        else if (tasks) add(path, [tasks])
      }
    }

    return [...byPath].filter(([, tasks]) => tasks.length)
      .map(([path, tasks]) => ({path, tasks}))
      .sort((left, right) => compareText(left.path, right.path))
  }

  function buildLinkMap(links) {
    const map = {}
    for (const link of normaliseLinks(links)) {
      if (link.path === '__proto__' || link.path === 'constructor' || link.path === 'prototype') continue
      map[link.path] = link.tasks
    }
    return map
  }

  function buildDocumentTree(files) {
    const root = {name: '', path: '', folders: new Map(), files: []}
    for (const file of normaliseFiles(files)) {
      const segments = file.path.split('/').filter(Boolean)
      if (!segments.length) continue
      let node = root
      let prefix = ''
      for (let index = 0; index < segments.length - 1; index += 1) {
        const name = segments[index]
        prefix = prefix ? prefix + '/' + name : name
        if (!node.folders.has(name)) node.folders.set(name, {name, path: prefix, folders: new Map(), files: []})
        node = node.folders.get(name)
      }
      node.files.push({name: segments[segments.length - 1], path: file.path, updatedAt: file.updatedAt})
    }
    const finish = node => ({
      name: node.name,
      path: node.path,
      folders: [...node.folders.values()].map(finish).sort((left, right) => compareText(left.name, right.name)),
      files: node.files.slice().sort((left, right) => compareText(left.name, right.name)),
    })
    const result = finish(root)
    return {folders: result.folders, files: result.files, count: normaliseFiles(files).length}
  }

  function taskText(task, runs) {
    const pieces = [task?.title, task?.prompt, task?.acceptance, task?.result, task?.error]
    if (Array.isArray(task?.docs)) {
      for (const doc of task.docs) pieces.push(typeof doc === 'string' ? doc : doc?.path)
    }
    for (const run of runs) {
      if (run?.taskId !== task?.id) continue
      pieces.push(run.result, run.error)
    }
    return pieces.filter(item => typeof item === 'string').join('\n').toLowerCase().replace(/\\/g, '/')
  }

  function relatedTasksFor(path, links, snapshot) {
    const byId = new Map()
    const linked = buildLinkMap(links)[path] || []
    for (const task of linked) byId.set(task.id, task)

    const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
    const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : []
    const lowerPath = valueText(path).toLowerCase()
    const base = lowerPath.split('/').pop() || lowerPath
    for (const task of tasks) {
      if (!task || task.id == null || byId.has(valueText(task.id))) continue
      const haystack = taskText(task, runs)
      if (!haystack) continue
      if (haystack.includes(lowerPath) || (base.length > 3 && haystack.includes(base))) {
        const item = normaliseTask(task, valueText(task.id))
        if (item) byId.set(item.id, item)
      }
    }
    return [...byId.values()].sort((left, right) => valueText(right.updatedAt)
      .localeCompare(valueText(left.updatedAt)) || compareText(valueText(left.id), valueText(right.id)))
  }

  function signature(files, links, settings, selected) {
    return JSON.stringify({
      files: normaliseFiles(files).map(file => [file.path, file.updatedAt]),
      links: normaliseLinks(links).map(link => [link.path, link.tasks.map(task => [task.id, task.status, task.commit])]),
      settings: normaliseSettings(settings),
      selected: selected == null ? '' : String(selected),
    })
  }

  function formatTimestamp(value) {
    if (!value) return '未记录'
    const date = new Date(value)
    if (Number.isNaN(date.valueOf())) return valueText(value)
    return date.toLocaleString('zh-CN', {hour12: false})
  }

  function formatSize(value) {
    const size = Number(value)
    if (!Number.isFinite(size) || size < 0) return ''
    if (size < 1024) return String(Math.round(size)) + ' B'
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
    return (size / 1024 / 1024).toFixed(1) + ' MB'
  }

  function splitDiff(diff) {
    const lines = valueText(diff).replace(/\r\n/g, '\n').split('\n')
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    return lines.map(line => {
      let kind = 'context'
      if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('+++ ') || line.startsWith('--- ')) kind = 'meta'
      else if (line.startsWith('@@')) kind = 'hunk'
      else if (line.startsWith('+')) kind = 'add'
      else if (line.startsWith('-')) kind = 'del'
      return {kind, text: line}
    })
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

  function snapshotOf(ctx) {
    try {
      const value = typeof ctx?.snapshot === 'function' ? ctx.snapshot() : ctx?.snapshot
      return value && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }

  function invoke(ctx, method, params) {
    if (typeof ctx?.call !== 'function') return Promise.reject(new Error('当前环境没有连接项目服务'))
    try {
      return Promise.resolve(ctx.call(method, params))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function announce(ctx, message) {
    if (typeof ctx?.notify === 'function') {
      try {
        ctx.notify(message)
      } catch {}
    }
  }

  function element(doc, tag, text, className) {
    const node = doc.createElement(tag)
    if (text != null) node.textContent = valueText(text)
    if (className) node.className = className
    return node
  }

  function add(parent, ...children) {
    for (const child of children) parent.appendChild(child)
    return parent
  }

  function makeButton(doc, text, action, className) {
    const button = element(doc, 'button', text, className)
    button.type = 'button'
    if (typeof action === 'function') button.addEventListener('click', action)
    return button
  }

  function mountPanel(ctx, doc, root) {
    if (typeof ctx.openDialog === 'function') {
      try {
        ctx.openDialog('项目文档', [root])
        return {dialog: null, close: null}
      } catch {}
    }
    if (!doc.body) return undefined
    const dialog = element(doc, 'dialog', null, 'documents-dialog')
    const bar = element(doc, 'header', null, 'documents-dialog-head')
    const title = element(doc, 'h2', '项目文档')
    const close = makeButton(doc, '关闭', null, 'documents-dialog-close')
    add(bar, title, close)
    add(dialog, bar, root)
    doc.body.appendChild(dialog)
    if (typeof dialog.showModal === 'function') {
      try { dialog.showModal() } catch {}
    } else {
      dialog.setAttribute('open', '')
    }
    return {dialog, close}
  }

  function createPanel(ctx, doc) {
    const root = element(doc, 'div', null, 'documents-panel')
    root.setAttribute('role', 'region')
    root.setAttribute('aria-label', '项目文档')
    root.setAttribute('data-board-documents', 'true')

    const head = element(doc, 'header', null, 'documents-head')
    const titleBox = element(doc, 'div', null, 'documents-title')
    const heading = element(doc, 'h2', '项目文档')
    const count = element(doc, 'span', '0', 'documents-count')
    heading.appendChild(count)
    const subtitle = element(doc, 'p', 'Git 管理的 Markdown · 更新时间、差异与关联工单', 'documents-subtitle')
    add(titleBox, heading, subtitle)

    const actions = element(doc, 'div', null, 'documents-actions')
    const refreshButton = makeButton(doc, '刷新', null, 'documents-refresh')
    const requestButton = makeButton(doc, '手动更新文档', null, 'primary documents-request')
    refreshButton.setAttribute('data-doc-action', 'refresh')
    requestButton.setAttribute('data-doc-action', 'request')
    add(actions, refreshButton, requestButton)
    add(head, titleBox, actions)

    const status = element(doc, 'p', '', 'documents-status')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    status.setAttribute('data-doc-status', 'true')

    const layout = element(doc, 'div', null, 'documents-layout')
    const treePane = element(doc, 'aside', null, 'documents-tree-pane')
    const treeHead = element(doc, 'header', null, 'documents-pane-head')
    const treeTitle = element(doc, 'h3', '文件树')
    const treeCount = element(doc, 'span', '0', 'subtle')
    add(treeHead, treeTitle, treeCount)
    const tree = element(doc, 'div', null, 'documents-tree')
    tree.setAttribute('role', 'tree')
    tree.setAttribute('aria-label', '项目文档文件树')
    add(treePane, treeHead, tree)

    const detail = element(doc, 'div', null, 'documents-detail')
    const settings = element(doc, 'section', null, 'documents-settings')
    const settingsRow = element(doc, 'div', null, 'documents-settings-row')
    const styleLabel = element(doc, 'label', null, 'documents-field')
    const styleCaption = element(doc, 'span', '文档风格')
    const styleSelect = element(doc, 'select', null, 'documents-style')
    styleSelect.setAttribute('data-doc-style', 'true')
    for (const option of STYLE_OPTIONS) {
      const node = element(doc, 'option', option.label)
      node.value = option.id
      node.title = option.hint
      styleSelect.appendChild(node)
    }
    add(styleLabel, styleCaption, styleSelect)
    const trigger = element(doc, 'span', '触发模式 · 里程碑（默认）', 'documents-trigger')
    const saveButton = makeButton(doc, '保存风格', null, 'documents-save-style')
    saveButton.setAttribute('data-doc-action', 'save-settings')
    add(settingsRow, styleLabel, trigger, saveButton)
    const templateLabel = element(doc, 'label', null, 'documents-template-field')
    const templateCaption = element(doc, 'span', '自定义模板')
    const template = element(doc, 'textarea')
    template.setAttribute('data-doc-template', 'true')
    template.placeholder = '选择“自定义模板”后填写章节、字段或写作约束。'
    template.rows = 3
    add(templateLabel, templateCaption, template)
    add(settings, settingsRow, templateLabel)

    const content = element(doc, 'div', null, 'documents-content')
    content.setAttribute('aria-live', 'polite')
    content.setAttribute('data-doc-content', 'true')
    add(detail, settings, content)
    add(layout, treePane, detail)
    add(root, head, status, layout)

    const mounted = mountPanel(ctx, doc, root)
    if (mounted === undefined) return null

    const state = {
      files: [], links: [], settings: {...DEFAULT_SETTINGS}, selected: null, read: null,
      readError: '', listError: '', loadingList: false, loadingRead: false,
      requestBusy: false, settingsBusy: false, settingsDirty: false,
      listSeq: 0, readSeq: 0, requestCounter: 0,
    }
    const fileButtons = new Map()
    let destroyed = false
    let controller
    let ownDialog = mounted?.dialog || null

    function currentList(seq) {
      return !destroyed && seq === state.listSeq
    }

    function syncButtons() {
      const style = normaliseStyle(styleSelect.value, state.settings.style)
      const customEmpty = style === 'custom' && !valueText(template.value).trim()
      refreshButton.disabled = state.loadingList
      requestButton.disabled = state.requestBusy
      saveButton.disabled = state.settingsBusy
      saveButton.setAttribute('aria-disabled', String(state.settingsBusy || customEmpty))
      saveButton.title = customEmpty ? '自定义模板不能为空' : '保存文档风格'
      template.disabled = style !== 'custom'
      root.setAttribute('aria-busy', String(state.loadingList || state.loadingRead ||
        state.requestBusy || state.settingsBusy))
    }

    function setStatus(message, kind) {
      status.textContent = message || ''
      status.className = 'documents-status' + (kind ? ' ' + kind : '')
      status.hidden = !message
    }

    function renderSettings() {
      if (!state.settingsDirty) {
        styleSelect.value = state.settings.style
        template.value = state.settings.template
      }
      syncButtons()
    }

    function markSelected() {
      for (const [path, button] of fileButtons) {
        button.setAttribute('aria-current', path === state.selected ? 'true' : 'false')
      }
    }

    function treeList(node) {
      const list = element(doc, 'ul', null, 'doc-tree-list')
      for (const folder of node.folders) {
        const item = element(doc, 'li', null, 'doc-folder')
        const details = element(doc, 'details')
        details.open = true
        const summary = element(doc, 'summary', folder.name + '/', 'doc-folder-name')
        add(details, summary, treeList(folder))
        add(item, details)
        list.appendChild(item)
      }
      for (const file of node.files) {
        const item = element(doc, 'li', null, 'doc-file-item')
        const button = makeButton(doc, '', null, 'doc-file')
        button.setAttribute('data-path', file.path)
        button.setAttribute('aria-current', file.path === state.selected ? 'true' : 'false')
        button.title = file.path
        const name = element(doc, 'span', file.name, 'doc-file-name')
        const time = element(doc, 'span', formatTimestamp(file.updatedAt), 'doc-file-time')
        add(button, name, time)
        button.addEventListener('click', () => { void select(file.path) })
        fileButtons.set(file.path, button)
        add(item, button)
        list.appendChild(item)
      }
      return list
    }

    function renderTree() {
      fileButtons.clear()
      count.textContent = String(state.files.length)
      treeCount.textContent = String(state.files.length)
      const model = buildDocumentTree(state.files)
      if (!state.files.length) {
        const empty = element(doc, 'div', null, 'documents-empty')
        add(empty, element(doc, 'strong', '暂无 Markdown 文档'),
          element(doc, 'p', '空项目也可以先手动发起文档更新，或新建 README.md。'))
        tree.replaceChildren(empty)
        return
      }
      tree.replaceChildren(treeList(model))
      markSelected()
    }

    function section(titleText, body, className) {
      const node = element(doc, 'section', null, className || 'document-section')
      node.appendChild(element(doc, 'h3', titleText))
      if (body) node.appendChild(body)
      return node
    }

    function loadingBox(text) {
      const box = element(doc, 'p', text, 'documents-loading')
      box.setAttribute('role', 'status')
      return box
    }

    function errorBox(text, retry) {
      const box = element(doc, 'div', null, 'documents-error')
      box.setAttribute('role', 'alert')
      add(box, element(doc, 'strong', '读取失败'), element(doc, 'p', text))
      if (typeof retry === 'function') {
        const button = makeButton(doc, '重试', retry, '')
        box.appendChild(button)
      }
      return box
    }

    function headingFor(path) {
      const headBox = element(doc, 'header', null, 'document-head')
      add(headBox, element(doc, 'h3', path, 'document-path'),
        element(doc, 'p', '选择左侧其他文件可切换预览。', 'subtle'))
      return headBox
    }

    function badge(text, className) {
      return element(doc, 'span', text, 'doc-badge ' + (className || ''))
    }

    function renderRead(read) {
      const fragment = element(doc, 'div', null, 'document-read')
      const headBox = element(doc, 'header', null, 'document-head')
      const title = element(doc, 'h3', read.path, 'document-path')
      const meta = element(doc, 'div', null, 'document-meta')
      meta.appendChild(badge(read.tracked ? 'Git 已跟踪' : '未纳入 Git', read.tracked ? 'tracked' : 'untracked'))
      const updatedAt = read.updatedAt || read.history?.[0]?.date || read.modifiedAt
      meta.appendChild(badge('更新 ' + formatTimestamp(updatedAt), 'time'))
      if (read.commit) meta.appendChild(badge('提交 ' + String(read.commit).slice(0, 12), 'commit'))
      const size = formatSize(read.size)
      if (size) meta.appendChild(badge(size, 'size'))
      if (read.truncated) meta.appendChild(badge('预览已截断', 'warning'))
      if (read.diffTruncated) meta.appendChild(badge('差异已截断', 'warning'))
      add(headBox, title, meta)
      fragment.appendChild(headBox)

      if (read.truncated) {
        const limit = Number(read.maxBytes) > 0 ? formatSize(read.maxBytes) : '设定上限'
        fragment.appendChild(element(doc, 'p', '文件为 ' + (formatSize(read.size) || '较大文件') + '，预览只读取前 ' +
          limit + '。完整内容请在 Git 工作树中查看。', 'documents-warning'))
      }

      const preview = element(doc, 'pre', null, 'doc-preview')
      preview.textContent = typeof read.text === 'string' && read.text ? read.text : '（空文档）'
      fragment.appendChild(section('预览', preview, 'document-preview'))

      const diffHead = element(doc, 'span', DIFF_LABELS[read.diffKind] || read.diffKind || '差异', 'subtle')
      const diffBox = element(doc, 'pre', null, 'doc-diff')
      if (read.diff) {
        for (const line of splitDiff(read.diff)) {
          const row = element(doc, 'span', line.text + '\n', 'doc-diff-line doc-diff-' + line.kind)
          diffBox.appendChild(row)
        }
      } else {
        diffBox.textContent = read.diffKind === 'untracked'
          ? '这个文件还没有提交基线，暂无可比较的历史差异。'
          : '没有可显示的差异；当前工作树与最近提交一致。'
      }
      const diffSection = section('最近变化', diffBox, 'document-diff')
      const diffHeading = diffSection.firstChild
      if (diffHeading) diffHeading.appendChild(diffHead)
      fragment.appendChild(diffSection)

      if (Array.isArray(read.history) && read.history.length) {
        const list = element(doc, 'ul', null, 'doc-history-list')
        for (const entry of read.history) {
          const item = element(doc, 'li', null, 'doc-history-item')
          add(item, element(doc, 'time', formatTimestamp(entry.date)),
            element(doc, 'code', String(entry.commit || '').slice(0, 12)),
            element(doc, 'span', entry.subject || entry.message || '（无提交说明）'))
          list.appendChild(item)
        }
        const details = element(doc, 'details', null, 'doc-history')
        details.appendChild(element(doc, 'summary', '提交历史 · ' + read.history.length + ' 条'))
        details.appendChild(list)
        fragment.appendChild(details)
      }

      const tasks = relatedTasksFor(read.path, state.links, snapshotOf(ctx))
      const related = element(doc, 'div', null, 'doc-related')
      if (!tasks.length) {
        related.appendChild(element(doc, 'p', '暂无关联任务。文档更新工单创建后会出现在这里。', 'subtle'))
      } else {
        const list = element(doc, 'ul', null, 'doc-related-list')
        for (const task of tasks) {
          const item = element(doc, 'li', null, 'doc-related-item')
          const openTask = typeof ctx.selectTask === 'function' ? id => ctx.selectTask(id)
            : typeof ctx.openTask === 'function' ? id => ctx.openTask(id) : null
          const label = element(doc, 'div', null, 'doc-related-main')
          add(label, element(doc, 'strong', task.title), element(doc, 'span', task.id + ' · ' + task.status, 'subtle'))
          if (task.commit) label.appendChild(element(doc, 'span', '提交 ' + task.commit.slice(0, 12), 'subtle mono'))
          if (openTask) {
            const button = makeButton(doc, '', () => {
              try { openTask(task.id) } catch {}
            }, 'doc-related-open')
            button.setAttribute('aria-label', '打开关联任务 ' + task.title)
            button.appendChild(label)
            item.appendChild(button)
          } else {
            item.appendChild(label)
          }
          list.appendChild(item)
        }
        related.appendChild(list)
      }
      fragment.appendChild(section('相关任务', related, 'document-related'))
      return fragment
    }

    function renderContent() {
      if (state.listError) {
        content.replaceChildren(errorBox('无法读取文档列表 · ' + state.listError, () => { void reload() }))
        return
      }
      if (state.loadingList && !state.files.length) {
        content.replaceChildren(loadingBox('正在读取项目文档…'))
        return
      }
      if (!state.files.length) {
        const empty = element(doc, 'div', null, 'documents-empty documents-empty-large')
        add(empty, element(doc, 'strong', '这个项目还没有 Markdown 文档'),
          element(doc, 'p', '可以点“手动更新文档”让文档 Agent 按项目实际内容创建必要文件，或先创建 README.md。'),
          element(doc, 'p', '空仓库和只有未跟踪文件的项目也可以读取。', 'subtle'))
        content.replaceChildren(empty)
        return
      }
      if (!state.selected) {
        content.replaceChildren(element(doc, 'p', '选择左侧文档查看预览、最近变化和关联任务。', 'documents-empty'))
        return
      }
      if (state.loadingRead) {
        content.replaceChildren(headingFor(state.selected), loadingBox('正在读取文档…'))
        return
      }
      if (state.readError) {
        content.replaceChildren(headingFor(state.selected),
          errorBox(state.readError, () => { void select(state.selected, {force: true}) }))
        return
      }
      if (state.read) {
        content.replaceChildren(renderRead(state.read))
        return
      }
      content.replaceChildren(headingFor(state.selected), loadingBox('正在读取文档…'))
    }

    async function select(path, options = {}) {
      const target = valueText(path)
      if (!target) return
      if (!options.force && state.selected === target && state.read && state.read.path === target) {
        markSelected()
        return
      }
      state.selected = target
      state.read = null
      state.readError = ''
      state.loadingRead = true
      markSelected()
      renderContent()
      syncButtons()
      const seq = ++state.readSeq
      try {
        const result = await invoke(ctx, 'docs.read', {path: target})
        if (destroyed || seq !== state.readSeq || state.selected !== target) return
        const source = record(result) ? result : {}
        state.read = {
          path: typeof source.path === 'string' && source.path ? source.path : target,
          text: typeof source.text === 'string' ? source.text : '',
          updatedAt: typeof source.updatedAt === 'string' && source.updatedAt
            ? source.updatedAt
            : Array.isArray(source.history) && source.history[0]?.date
              ? String(source.history[0].date)
              : typeof source.modifiedAt === 'string' ? source.modifiedAt : '',
          diff: typeof source.diff === 'string' ? source.diff : '',
          diffKind: typeof source.diffKind === 'string' ? source.diffKind : 'none',
          diffTruncated: source.diffTruncated === true,
          history: Array.isArray(source.history) ? source.history : [],
          commit: typeof source.commit === 'string' ? source.commit : null,
          tracked: source.tracked === true,
          size: Number.isFinite(Number(source.size)) ? Number(source.size) : 0,
          truncated: source.truncated === true,
          maxBytes: Number.isFinite(Number(source.maxBytes)) ? Number(source.maxBytes) : 0,
          modifiedAt: typeof source.modifiedAt === 'string' ? source.modifiedAt : '',
        }
      } catch (error) {
        if (destroyed || seq !== state.readSeq || state.selected !== target) return
        state.readError = error?.message || String(error)
      } finally {
        if (!destroyed && seq === state.readSeq) {
          state.loadingRead = false
          renderContent()
          syncButtons()
        }
      }
    }

    async function reload() {
      const seq = ++state.listSeq
      state.loadingList = true
      state.listError = ''
      syncButtons()
      setStatus('正在读取项目文档…', 'busy')
      renderContent()
      try {
        const result = await invoke(ctx, 'docs.list', {})
        if (!currentList(seq)) return
        const source = record(result) ? result : {}
        state.files = normaliseFiles(source.files)
        state.links = normaliseLinks(source.links)
        if (!state.settingsDirty) state.settings = normaliseSettings(source.settings)
        if (state.selected && !state.files.some(file => file.path === state.selected)) state.selected = null
        if (!state.selected && state.files.length) state.selected = state.files[0].path
        renderTree()
        renderSettings()
        if (state.selected) await select(state.selected, {force: true})
        else renderContent()
        if (!currentList(seq)) return
        setStatus(state.files.length
          ? '已载入 ' + state.files.length + ' 个 Markdown 文档'
          : '这个项目还没有 Markdown 文档，可手动发起文档更新或先创建 README.md', 'ok')
      } catch (error) {
        if (!currentList(seq)) return
        state.listError = error?.message || String(error)
        state.files = []
        state.links = []
        state.selected = null
        state.read = null
        renderTree()
        renderContent()
        setStatus('读取文档列表失败 · ' + state.listError, 'error')
      } finally {
        if (currentList(seq)) {
          state.loadingList = false
          syncButtons()
        }
      }
    }

    async function refreshPanel() {
      if (state.loadingList) return
      if (typeof ctx.refresh === 'function') {
        try {
          await ctx.refresh()
        } catch (error) {
          setStatus('刷新项目状态失败，继续读取文档 · ' + (error?.message || error), 'error')
        }
      }
      await reload()
    }

    async function requestUpdate() {
      if (state.requestBusy) return
      state.requestBusy = true
      syncButtons()
      setStatus('正在创建文档更新工单…', 'busy')
      state.requestCounter += 1
      const requestId = 'doc-manual-' + Date.now().toString(36) + '-' + state.requestCounter.toString(36)
      try {
        const result = await invoke(ctx, 'docs.request', {requestId})
        const task = record(result) && record(result.task) ? result.task : result
        const taskId = record(task) && task.id != null ? valueText(task.id)
          : record(result) && result.taskId != null ? valueText(result.taskId) : ''
        if (typeof ctx.refresh === 'function') {
          try { await ctx.refresh() } catch {}
        }
        await reload()
        setStatus(taskId ? '已发起文档更新工单 ' + taskId + '，可在相关任务中查看'
          : '已发起文档更新工单，可在任务列表查看', 'ok')
        announce(ctx, taskId ? '已发起文档更新工单 ' + taskId : '已发起文档更新工单')
      } catch (error) {
        const message = '发起失败 · ' + (error?.message || error)
        setStatus(message, 'error')
        announce(ctx, message)
      } finally {
        state.requestBusy = false
        syncButtons()
      }
    }

    async function saveStyle() {
      if (state.settingsBusy) return
      const style = normaliseStyle(styleSelect.value, state.settings.style)
      const templateText = valueText(template.value)
      if (style === 'custom' && !templateText.trim()) {
        setStatus('自定义模板需要填写章节、字段或写作约束', 'error')
        template.focus?.()
        return
      }
      state.settingsBusy = true
      syncButtons()
      setStatus('正在保存文档风格…', 'busy')
      try {
        const expectedRevision = state.settings.revision
        const result = await invoke(ctx, 'docs.settings', {style, template: templateText,
          ...(Number.isSafeInteger(expectedRevision) ? {expectedRevision} : {})})
        const saved = record(result) && record(result.settings) ? result.settings : result
        state.settings = normaliseSettings(record(saved) ? saved : {style, template: templateText})
        state.settingsDirty = false
        renderSettings()
        setStatus('文档风格已保存 · ' + (STYLE_OPTIONS.find(option => option.id === style)?.label || style), 'ok')
        announce(ctx, '文档风格已保存')
      } catch (error) {
        const message = '保存失败 · ' + (error?.message || error)
        setStatus(message, 'error')
        announce(ctx, message)
      } finally {
        state.settingsBusy = false
        syncButtons()
      }
    }

    styleSelect.addEventListener('change', () => {
      state.settingsDirty = true
      syncButtons()
      if (normaliseStyle(styleSelect.value) === 'custom') template.focus?.()
    })
    template.addEventListener('input', () => {
      state.settingsDirty = true
      syncButtons()
    })
    refreshButton.addEventListener('click', () => { void refreshPanel() })
    requestButton.addEventListener('click', () => { void requestUpdate() })
    saveButton.addEventListener('click', () => { void saveStyle() })
    tree.addEventListener('keydown', event => {
      const buttons = [...fileButtons.values()]
      const index = buttons.indexOf(doc.activeElement)
      if (index < 0) return
      let next = index
      if (event.key === 'ArrowDown') next = Math.min(buttons.length - 1, index + 1)
      else if (event.key === 'ArrowUp') next = Math.max(0, index - 1)
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = buttons.length - 1
      else return
      event.preventDefault?.()
      buttons[next].focus?.()
    })

    if (ownDialog?.close) ownDialog.close.addEventListener('click', () => { controller.destroy() })

    function destroy() {
      if (destroyed) return
      destroyed = true
      state.listSeq += 1
      state.readSeq += 1
      if (root.parentNode) root.parentNode.removeChild(root)
      if (ownDialog) {
        try { if (ownDialog.open) ownDialog.close() } catch {}
        if (ownDialog.parentNode) ownDialog.parentNode.removeChild(ownDialog)
      }
      if (scope.__boardDocumentsCurrent === controller) scope.__boardDocumentsCurrent = null
    }

    controller = {
      root,
      element: root,
      node: root,
      container: root,
      doc,
      ready: null,
      reload,
      refresh: refreshPanel,
      select,
      destroy,
      get state() { return state },
    }
    renderTree()
    renderSettings()
    renderContent()
    return controller
  }

  function openDocuments(ctx) {
    const settings = record(ctx) ? ctx : {}
    const doc = ownerDocument(settings)
    if (!doc) return null
    if (scope.__boardDocumentsCurrent) {
      try { scope.__boardDocumentsCurrent.destroy() } catch {}
    }
    const controller = createPanel(settings, doc)
    if (!controller) return null
    scope.__boardDocumentsCurrent = controller
    controller.ready = controller.reload()
    return controller
  }

  scope.boardDocuments = {
    openDocuments,
    normaliseFiles,
    normaliseLinks,
    normaliseSettings,
    buildDocumentTree,
    buildLinkMap,
    relatedTasksFor,
    signature,
    formatTimestamp,
    formatSize,
    splitDiff,
    styleOptions: STYLE_OPTIONS,
  }
})(typeof window === 'undefined' ? globalThis : window)
