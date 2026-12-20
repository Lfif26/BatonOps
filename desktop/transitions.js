'use strict'

// 工单交接：先只读预览后端交接包，再由用户选择立即接力、本轮结束后接力或派生独立工单。
// 这里不在打开弹窗时提交任何变更；只有确认按钮对应的 action 才会调用 task.handoff。
;(function (root) {
  const MODES = ['now', 'after', 'fork']
  const MODE_LABELS = {now: '立即接力', after: '本轮结束后接力', fork: '派生成独立工单'}
  const MODE_SUCCESS = {
    now: '已提交立即接力；原会话与执行记录会保留',
    after: '已提交本轮结束后接力；调度会在当前回合结束后排队',
    fork: '已提交派生独立工单；原工单与原会话保持不变'
  }
  const ACTIVE_RUNS = new Set(['starting', 'running', 'waiting_user', 'waiting_input', 'stopping'])
  const FINAL_HANDOFF_STATES = new Set(['cancelled', 'failed', 'done', 'expired', 'rejected', 'completed', 'succeeded'])
  const MAX_NOTE = 4000
  const RUN_LABELS = {
    starting: '启动中', running: '运行中', waiting_user: '等待用户', waiting_input: '等待回答', stopping: '正在停止',
    succeeded: '成功', completed: '已完成', failed: '失败', blocked: '受阻', quota_blocked: '额度受限',
    cancelled: '已取消', lost: '已失联', interrupted: '已中断', stopped: '已停止'
  }
  const TASK_LABELS = {
    queued: '待派单', waiting: '等待依赖', running: '运行中', review: '待验收', done: '已完成',
    failed: '失败', blocked: '受阻', quota_blocked: '额度受限', cancelled: '已取消', paused: '已暂停',
    external: '原生会话跟进中'
  }

  const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  const asArray = value => Array.isArray(value) ? value : []
  const plain = value => value == null ? '' : typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
  const messageOf = error => error && error.message ? String(error.message) : String(error == null ? '未知错误' : error)
  const labelRun = status => RUN_LABELS[status] || status || '未知'
  const labelTask = status => TASK_LABELS[status] || status || '未知'
  const modeLabel = mode => MODE_LABELS[mode] || mode

  function display(value) {
    if (value == null || value === '') return ''
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }

  function profileText(profile) {
    if (!isObject(profile)) return ''
    return [profile.name || profile.id, profile.adapter, profile.model, profile.effort,
    profile.permissionMode === 'read-only' ? '只读' : profile.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ')
  }

  function taskById(snapshot, id) {
    if (id == null) return null
    return asArray(snapshot && snapshot.tasks).find(task => task && String(task.id) === String(id)) || null
  }

  function runInTask(snapshot, taskId, runId) {
    if (runId == null) return null
    return asArray(snapshot && snapshot.runs).find(run => run && String(run.id) === String(runId) &&
      (taskId == null || run.taskId == null || String(run.taskId) === String(taskId))) || null
  }

  function profileState(snapshot, profile) {
    if (!isObject(profile)) return {enabled: false, reason: '执行配置无效'}
    const id = plain(profile.id).trim()
    if (!id) return {enabled: false, reason: '执行配置缺少 ID'}
    const adapter = plain(profile.adapter).trim()
    if (!adapter) return {enabled: false, reason: '执行配置缺少 Harness'}
    const plugin = asArray(snapshot && snapshot.plugins).find(item => isObject(item) && String(item.id) === adapter)
    if (!plugin) return {enabled: false, reason: '执行插件未安装或未启用'}
    if (plugin.enabled !== true) return {enabled: false, reason: '执行插件已关闭'}
    if (plugin.available === false && plugin.message !== '待检测') return {enabled: false, reason: '执行插件不可用'}
    if (profile.permissionMode != null && !['read-only', 'workspace-write'].includes(profile.permissionMode)) {
      return {enabled: false, reason: '执行权限无效'}
    }
    return {enabled: true, reason: ''}
  }

  // 只保留已安装、已启用且可用的插件配置；默认配置排在最前。
  function handoffCandidates(snapshot) {
    const seen = new Set()
    const candidates = []
    for (const profile of asArray(snapshot && snapshot.profiles)) {
      if (profileState(snapshot, profile).enabled && !seen.has(String(profile.id))) {
        seen.add(String(profile.id))
        candidates.push(profile)
      }
    }
    const preferred = snapshot && snapshot.project && snapshot.project.defaultProfileId
    return candidates.sort((left, right) => {
      const leftPreferred = String(left.id) === String(preferred) ? -1 : 0
      const rightPreferred = String(right.id) === String(preferred) ? -1 : 0
      return leftPreferred - rightPreferred || String(left.id).localeCompare(String(right.id))
    })
  }

  function pendingHandoff(task, run) {
    if (!isObject(task) || !isObject(task.handoff)) return null
    const pending = task.handoff
    if (pending.fromRunId != null && run && run.id != null && String(pending.fromRunId) !== String(run.id)) return null
    const status = plain(pending.status).toLowerCase()
    if (FINAL_HANDOFF_STATES.has(status)) return null
    return pending
  }

  /**
   * 判断三种交接方式在当前状态是否可用。after 只用于当前仍有回合的执行；
   * 没有活动回合时，用户可以直接立即接力或派生独立工单。
   */
  function handoffState(snapshot, taskInput, runInput) {
    const task = taskById(snapshot, taskInput && taskInput.id) || taskInput
    const run = runInTask(snapshot, task && task.id, runInput && runInput.id) || runInput
    const candidates = handoffCandidates(snapshot)
    const draining = Boolean(snapshot && snapshot.project && snapshot.project.draining === true)
    const revision = task && Number.isSafeInteger(task.revision) ? task.revision : null
    const active = isObject(run) && (run.live === true || ACTIVE_RUNS.has(String(run.status)))
    const pending = pendingHandoff(task, run)
    const valid = isObject(task) && isObject(run)
    const belongs = valid && (run.taskId == null || String(run.taskId) === String(task.id))
    const missingTask = isObject(snapshot) && Array.isArray(snapshot.tasks) && task && task.id != null && !taskById(snapshot, task.id)
    let common = ''
    if (!valid) common = '交接需要有效的工单和执行记录'
    else if (!belongs) common = '所选执行不属于该工单'
    else if (missingTask) common = '任务不在最新看板中，请刷新后重试'
    else if (draining) common = '项目正在收尾，暂不能交接'
    else if (!candidates.length) common = '没有已启用并可用的执行配置'
    else if (revision == null) common = '尚未取得工单版本，请刷新后重试'

    const now = {enabled: false, reason: ''}
    const after = {enabled: false, reason: ''}
    const fork = {enabled: false, reason: ''}
    if (common) {
      now.reason = common
      after.reason = common
      fork.reason = common
    } else {
      const done = String(task.status) === 'done'
      const pendingReason = pending ? '已有交接申请在处理，请等待结果' : ''
      if (done) now.reason = '工单已验收，可派生独立工单'
      else if (pendingReason) now.reason = pendingReason
      else if (String(run.status) === 'stopping') now.reason = '当前执行正在停止，请稍后'
      else now.enabled = true

      if (!active) after.reason = '当前没有进行中的回合，可直接立即接力或派生独立工单'
      else if (done) after.reason = '工单已验收，可派生独立工单'
      else if (pendingReason) after.reason = pendingReason
      else if (String(run.status) === 'stopping') after.reason = '当前执行正在停止，请稍后'
      else after.enabled = true

      // 派生会创建独立工单，不停止或改写来源执行，因此即使原工单已验收也允许。
      fork.enabled = true
    }
    return {
      now, after, fork, candidates, active, revision, pending,
      taskStatus: task && task.status, runStatus: run && run.status,
      sourceProfileId: run && run.profile && run.profile.id || task && task.profileId || ''
    }
  }

  function createRequestId() {
    const cryptoObject = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return 'handoff-' + cryptoObject.randomUUID()
    const time = Date.now().toString(36)
    const random = Math.random().toString(36).slice(2, 10)
    return 'handoff-' + time + '-' + random
  }

  // 主控使用 requestId 做幂等；同一个弹窗内重试会复用同一个 requestId。
  function handoffParams(task, run, mode, profileId, note, expectedRevision, requestId) {
    if (!MODES.includes(mode)) throw new Error('未知交接方式')
    if (!isObject(task) || task.id == null) throw new Error('需要有效的工单')
    if (!isObject(run) || run.id == null) throw new Error('需要有效的来源执行')
    if (!Number.isSafeInteger(expectedRevision)) throw new Error('尚未取得工单版本，请刷新后重试')
    const profile = plain(profileId).trim()
    if (!profile) throw new Error('请选择已启用的执行配置')
    return {
      id: String(task.id),
      fromRunId: String(run.id),
      profileId: profile,
      mode,
      note: plain(note).trim().slice(0, MAX_NOTE),
      expectedRevision,
      requestId: String(requestId)
    }
  }

  function previewPackage(result) {
    if (!isObject(result)) return null
    if (isObject(result.package)) return result.package
    if (typeof result.package === 'string' && result.package.trim()) {
      try {
        const parsed = JSON.parse(result.package)
        if (isObject(parsed)) return parsed
      } catch {}
    }
    if (result.taskId != null || result.sourceRunId != null) return result
    return null
  }

  function previewText(result) {
    if (typeof result === 'string') return result
    if (!isObject(result)) return ''
    for (const key of ['text', 'handoffText', 'formatted']) {
      if (typeof result[key] === 'string' && result[key].trim()) return result[key]
    }
    return ''
  }

  function worktreeInheritanceText(worktree) {
    if (typeof worktree === 'string' && worktree.trim()) return '新工作树继承来源：' + worktree.trim()
    if (!isObject(worktree)) return '新工作树继承来源：未记录'
    const from = worktree.inheritedFrom || worktree.sourceRunId
    const parts = []
    if (from) parts.push('执行 ' + from + ' 的工作树')
    if (worktree.path) parts.push(String(worktree.path))
    else if (worktree.displayPath) parts.push(String(worktree.displayPath))
    let text = '新工作树继承来源：' + (parts.length ? parts.join(' · ') : '未记录')
    const position = [
      worktree.branch && '分支 ' + worktree.branch,
      worktree.base && '基线 ' + worktree.base,
      worktree.target && '目标 ' + worktree.target
    ].filter(Boolean)
    if (position.length) text += '（' + position.join('，') + '）'
    text += worktree.inheritUncommittedChanges ? '；未提交改动会一并带入。' : '；未发现需带入的未提交改动。'
    if (worktree.available === false && worktree.reason) text += ' 来源工作树不可用：' + worktree.reason
    return text
  }

  function gitStatusText(gitStatus) {
    if (typeof gitStatus === 'string') return gitStatus.trim()
    if (!isObject(gitStatus)) return ''
    const position = [
      gitStatus.branch && '分支 ' + gitStatus.branch,
      gitStatus.head && 'HEAD ' + gitStatus.head,
      gitStatus.base && '基线 ' + gitStatus.base,
      gitStatus.target && '目标 ' + gitStatus.target
    ].filter(Boolean).join('；')
    const lines = []
    if (position) lines.push(position)
    lines.push('Git 状态：' + (gitStatus.clean ? '工作树干净' : '有未提交改动或未跟踪文件'))
    if (gitStatus.changedFiles != null) lines.push('变更文件数：' + gitStatus.changedFiles)
    if (gitStatus.status) lines.push(String(gitStatus.status))
    if (gitStatus.error) lines.push('读取错误：' + gitStatus.error)
    return lines.filter(Boolean).join('\n')
  }

  function changesText(changes) {
    if (typeof changes === 'string') return changes.trim()
    if (!isObject(changes)) return ''
    const lines = []
    if (changes.stat) lines.push(String(changes.stat))
    if (Array.isArray(changes.files) && changes.files.length) {
      for (const file of changes.files.slice(0, 30)) {
        if (typeof file === 'string') lines.push('- ' + file)
        else if (isObject(file)) {
          const counts = [
            file.additions != null && '+' + file.additions,
            file.deletions != null && '-' + file.deletions
          ].filter(Boolean).join(' ')
          lines.push('- ' + [file.path, file.status, counts].filter(Boolean).join(' · '))
        }
      }
    } else {
      lines.push('变更文件：无')
    }
    if (changes.diff) lines.push(String(changes.diff))
    if (changes.truncated) lines.push('（变更较大，已按上限截断）')
    if (changes.error) lines.push('读取错误：' + changes.error)
    return lines.filter(Boolean).join('\n')
  }

  function consequenceText(mode, state) {
    const candidate = state.availability.candidates.find(profile => String(profile.id) === String(state.profileId))
    const target = candidate ? '接手配置：' + profileText(candidate) + '。' : ''
    if (mode === 'now') {
      return target + (state.availability.active
        ? '将终止当前执行并立即创建一次独立执行；原会话、执行记录和来源工作树改动保留。'
        : '当前没有进行中的执行；将立即创建一次独立执行，原会话与执行记录保留。')
    }
    if (mode === 'after') {
      return target + '当前回合结束后由调度排队创建一次独立执行；原会话与历史保留，提交后不会重复派单。'
    }
    return target + '将基于来源执行创建一张独立工单并单独派发；原工单状态、原会话和历史不变。'
  }

  function make(doc, tag, text, className) {
    const node = doc.createElement(tag)
    if (text != null) node.textContent = String(text)
    if (className) node.className = className
    return node
  }

  function button(doc, text, className, action) {
    const node = make(doc, 'button', text, className)
    node.type = 'button'
    node.addEventListener('click', action)
    return node
  }

  function section(doc, title) {
    const box = make(doc, 'section', null, 'handoff-section')
    if (title) box.append(make(doc, 'h3', title))
    return box
  }

  function facts(doc, entries) {
    const list = make(doc, 'dl', null, 'fields-grid')
    for (const [name, value] of entries) {
      if (value == null || value === '') continue
      list.append(make(doc, 'dt', name), make(doc, 'dd', display(value)))
    }
    return list
  }

  function renderHandoff(container, state, doc, handlers) {
    const task = state.task || {}
    const run = state.run || {}
    const pkg = state.preview
    const nodes = []
    nodes.push(make(doc, 'p', '工单 · ' + (task.title || task.id || '未知') + '（' + labelTask(task.status) + '）', 'text'))
    nodes.push(make(doc, 'p', '来源执行 · ' + (run.id || '未知') + '（' + labelRun(run.status) + '）', 'mono subtle'))
    const sessionId = pkg && pkg.sessionId || run.sessionId || '未记录'
    nodes.push(make(doc, 'p', '原会话 · ' + sessionId + '（保留，仅新增执行）', 'mono subtle'))
    if (state.loading) nodes.push(make(doc, 'p', '正在读取交接包…', 'subtle'))
    if (state.error) nodes.push(make(doc, 'p', state.error, 'problem'))

    const fieldset = make(doc, 'fieldset', null, 'handoff-modes')
    fieldset.append(make(doc, 'legend', '交接方式'))
    for (const mode of MODES) {
      const availability = state.availability[mode] || {enabled: false, reason: '当前状态不可用'}
      const label = make(doc, 'label', null, 'handoff-mode')
      const input = make(doc, 'input')
      input.type = 'radio'
      input.name = 'handoff-mode'
      input.value = mode
      input.checked = state.mode === mode
      input.disabled = !availability.enabled || state.submitting
      input.addEventListener('change', () => handlers.onMode(mode))
      label.append(input, make(doc, 'span', modeLabel(mode) + (availability.enabled ? '' : ' · ' + availability.reason)))
      fieldset.append(label)
    }
    nodes.push(fieldset)

    const profileSelect = make(doc, 'select')
    profileSelect.disabled = state.submitting || !state.availability.candidates.length
    for (const profile of state.availability.candidates) {
      const option = make(doc, 'option', profileText(profile))
      option.value = String(profile.id)
      profileSelect.add(option)
    }
    if (!state.availability.candidates.length) {
      const option = make(doc, 'option', '没有已启用的执行配置')
      option.value = ''
      profileSelect.add(option)
    }
    profileSelect.value = state.profileId || ''
    profileSelect.addEventListener('change', () => handlers.onProfile(profileSelect.value))
    const profileField = make(doc, 'label', null, 'field')
    profileField.append(make(doc, 'span', '接手执行配置'), profileSelect)
    nodes.push(profileField)

    const note = make(doc, 'textarea')
    note.value = state.note
    note.required = false
    note.setAttribute('maxlength', String(MAX_NOTE))
    note.addEventListener('input', () => handlers.onNote(note.value))
    const noteField = make(doc, 'label', null, 'field')
    noteField.append(make(doc, 'span', '交接说明（可选）'), note)
    nodes.push(noteField)

    const refresh = button(doc, '更新预览', null, () => handlers.onRefreshPreview())
    refresh.disabled = state.loading || state.submitting || state.sent
    nodes.push(refresh)
    nodes.push(make(doc, 'p', consequenceText(state.mode, state), 'text'))

    if (pkg) {
      const worktree = section(doc, '工作树继承（新执行）')
      worktree.append(make(doc, 'p', worktreeInheritanceText(pkg.worktree), 'text'))
      worktree.append(facts(doc, [
        ['来源执行', pkg.sourceRunId],
        ['来源工作树', typeof pkg.worktree === 'string'
          ? pkg.worktree
          : pkg.worktree && (pkg.worktree.path || pkg.worktree.displayPath)],
        ['分支', pkg.worktree && pkg.worktree.branch],
        ['基线', pkg.worktree && pkg.worktree.base],
        ['目标分支', pkg.worktree && pkg.worktree.target]
      ]))
      nodes.push(worktree)

      const status = section(doc, 'Git 状态')
      status.append(make(doc, 'pre', gitStatusText(pkg.gitStatus) || '（未记录）'))
      nodes.push(status)

      const changes = section(doc, 'Git 变更')
      changes.append(make(doc, 'pre', changesText(pkg.changes) || '（无）'))
      nodes.push(changes)

      const summary = section(doc, '交接包内容')
      summary.append(facts(doc, [
        ['任务目标', pkg.goal],
        ['验收条件', pkg.acceptance],
        ['执行配置', isObject(pkg.profile) ? profileText(pkg.profile) : pkg.profile],
        ['上次结果', pkg.result],
        ['上次错误', pkg.error],
        ['下一步', pkg.next],
        ['参考路径', Array.isArray(pkg.referencePaths) ? pkg.referencePaths.join('\n') : pkg.referencePaths]
      ]))
      nodes.push(summary)
    }
    if (state.previewText) {
      const details = make(doc, 'details')
      details.append(make(doc, 'summary', '注入新 Worker 的完整交接文本'), make(doc, 'pre', state.previewText))
      nodes.push(details)
    }
    if (!state.loading && !state.error && !pkg && !state.previewText) {
      nodes.push(make(doc, 'p', '未收到可用的交接包，请刷新后重试。', 'problem'))
    }
    container.replaceChildren(...nodes)
  }

  function openTransitions(ctx, task, run) {
    if (!isObject(ctx)) throw new Error('需要看板上下文')
    if (typeof ctx.call !== 'function') throw new Error('缺少核心调用入口')
    if (typeof ctx.openDialog !== 'function') throw new Error('缺少对话框入口')
    const doc = ctx.document || (typeof document === 'undefined' ? null : document)
    if (!doc || typeof doc.createElement !== 'function') throw new Error('当前环境没有浏览器文档')
    const snapshot = isObject(ctx.snapshot) ? ctx.snapshot : null
    const currentTask = taskById(snapshot, task && task.id) || task
    const currentRun = runInTask(snapshot, currentTask && currentTask.id, run && run.id) || run
    if (!isObject(currentTask) || !isObject(currentRun)) throw new Error('交接需要有效的工单和执行记录')
    const availability = handoffState(snapshot, currentTask, currentRun)
    const defaultMode = availability.after.enabled ? 'after'
      : availability.now.enabled ? 'now'
        : availability.fork.enabled ? 'fork' : 'fork'
    const state = {
      snapshot,
      task: currentTask,
      run: currentRun,
      availability,
      mode: defaultMode,
      profileId: availability.candidates[0] ? String(availability.candidates[0].id) : '',
      expectedRevision: availability.revision,
      requestId: createRequestId(),
      note: '',
      loading: true,
      error: '',
      preview: null,
      previewText: '',
      submitting: false,
      sent: false
    }
    const container = make(doc, 'div', null, 'handoff-root')
    container.id = 'task-handoff'
    let previewGeneration = 0
    const draw = () => renderHandoff(container, state, doc, handlers)

    async function loadPreview(manual) {
      const generation = ++previewGeneration
      state.loading = true
      if (manual) state.error = ''
      draw()
      try {
        const result = await ctx.call('task.handoffPreview', {
          id: state.task.id,
          fromRunId: state.run.id,
          note: state.note
        })
        if (generation !== previewGeneration) return state
        state.preview = previewPackage(result)
        state.previewText = previewText(result)
        if (!state.preview && !state.previewText) state.error = '后端没有返回可用的交接包，请刷新后重试'
      } catch (error) {
        if (generation !== previewGeneration) return state
        state.preview = null
        state.previewText = ''
        state.error = '读取交接包失败：' + messageOf(error)
      } finally {
        if (generation === previewGeneration) {
          state.loading = false
          draw()
        }
      }
      return state
    }

    async function submit() {
      if (state.submitting) return
      if (state.loading) throw new Error('交接包正在读取，请稍候')
      if (!state.preview && !state.previewText) throw new Error('交接包尚未读取成功，请先更新预览')
      const freshSnapshot = isObject(ctx.snapshot) ? ctx.snapshot : state.snapshot
      const freshTask = taskById(freshSnapshot, state.task.id) || state.task
      const freshRun = runInTask(freshSnapshot, freshTask.id, state.run.id) || state.run
      const freshState = handoffState(freshSnapshot, freshTask, freshRun)
      state.snapshot = freshSnapshot
      state.task = freshTask
      state.run = freshRun
      state.availability = freshState
      if (Number.isSafeInteger(freshTask.revision) && freshTask.revision !== state.expectedRevision) {
        throw new Error('任务版本已变化，请刷新后重试')
      }
      const availability = freshState[state.mode]
      if (!availability || !availability.enabled) throw new Error(availability && availability.reason || '当前状态不能使用所选交接方式')
      const candidate = freshState.candidates.find(profile => String(profile.id) === String(state.profileId))
      if (!candidate) throw new Error('所选执行配置未启用或不可用，请刷新后重选')
      if (!Number.isSafeInteger(state.expectedRevision)) throw new Error('尚未取得工单版本，请刷新后重试')
      const params = handoffParams(freshTask, freshRun, state.mode, state.profileId, state.note,
        state.expectedRevision, state.requestId)
      state.submitting = true
      state.error = ''
      draw()
      try {
        const result = await ctx.call('task.handoff', params)
        if (isObject(result) && result.ok === false) throw new Error(result.error || '交接申请失败')
        state.sent = true
        let refreshError = null
        if (typeof ctx.refresh === 'function') {
          try {
            await ctx.refresh()
          } catch (error) {
            refreshError = error
          }
        }
        if (typeof ctx.notify === 'function') {
          ctx.notify(refreshError
            ? MODE_SUCCESS[state.mode] + '；刷新失败：' + messageOf(refreshError)
            : MODE_SUCCESS[state.mode])
        }
      } catch (error) {
        state.error = messageOf(error)
        state.submitting = false
        draw()
        throw error
      }
    }

    const handlers = {
      onMode(mode) {
        if (state.submitting || !MODES.includes(mode)) return
        state.mode = mode
        state.error = ''
        draw()
      },
      onProfile(profileId) {
        if (state.submitting) return
        state.profileId = plain(profileId)
        state.error = ''
        draw()
      },
      onNote(value) {
        if (state.submitting) return
        state.note = plain(value).slice(0, MAX_NOTE)
      },
      onRefreshPreview() {
        if (state.submitting || state.sent) return
        void loadPreview(true)
      }
    }

    draw()
    ctx.openDialog('工单交接', [container], '确认交接', () => submit())
    const ready = loadPreview(false)
    container.handoffReady = ready
    container.handoffState = state
    return container
  }

  root.boardTransitions = {
    openTransitions,
    handoffState,
    handoffCandidates,
    profileState,
    handoffParams,
    previewPackage,
    previewText,
    consequenceText,
    worktreeInheritanceText,
    gitStatusText,
    changesText,
    modeLabel,
    createRequestId,
    MODES,
    MODE_LABELS
  }
})(typeof window === 'undefined' ? globalThis : window)
