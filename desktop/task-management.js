'use strict'

// 工单看板编辑与执行对比（需求 5.2 / 5.9）。
// 只使用浏览器原生 DOM 和 textContent；本文件不修改看板公共文件。
// 主控接线：在 renderer 中加载本文件，并传入
// ctx={snapshot,openDialog,call,refresh,notify}。
// 打开时调用 task.details 读取 parentId/workflow/priority；保存时一次提交
// task.update={id,expectedRevision,title,prompt,acceptance,profileId,priority,
// parentId,dependencies,workflow}。暂停/继续按钮使用 task.pause/task.dispatch，
// 可由主控通过 ctx.bindTaskAction 接管，否则使用 ctx.call 的默认绑定。
;(function (root) {
  const STATUS_LABELS = {
    queued: '待派单', waiting: '等待依赖', running: '运行中', review: '待验收', done: '已完成',
    failed: '失败', blocked: '受阻', quota_blocked: '额度受限', cancelled: '已取消', starting: '启动中',
    succeeded: '成功', waiting_user: '等待用户', stopping: '正在停止', lost: '已失联', paused: '已暂停',
    pending: '待处理', in_progress: '进行中', deleted: '已删除'
  }
  const STATUS_CLASSES = new Set(Object.keys(STATUS_LABELS))
  const EDITABLE_STEP_STATUS = new Set(['', 'pending', 'unstarted', 'todo', 'not_started'])
  const EDITABLE_TASK_STATUS = new Set(['queued', 'waiting', 'paused', 'failed', 'blocked'])
  let stepSequence = 0

  const text = value => value == null ? '' : String(value)
  const label = status => Object.hasOwn(STATUS_LABELS, text(status)) ? STATUS_LABELS[text(status)] : (text(status) || '未知')
  const badgeClass = status => STATUS_CLASSES.has(text(status)) ? text(status) : ''
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value))

  function newStepId() {
    const uuid = root.crypto && typeof root.crypto.randomUUID === 'function' ? root.crypto.randomUUID() : ''
    return 'S-' + (uuid ? uuid.slice(0, 12) : Date.now().toString(36) + '-' + (++stepSequence))
  }

  function make(doc, tag, value, cls) {
    const node = doc.createElement(tag)
    if (value != null) node.textContent = text(value)
    if (cls) node.className = cls
    return node
  }

  function field(doc, name, control) {
    const wrap = make(doc, 'label', null, 'field')
    wrap.append(make(doc, 'span', name), control)
    return wrap
  }

  function facts(doc, rows) {
    const list = make(doc, 'dl', null, 'fields-grid')
    for (const [name, value] of rows) list.append(make(doc, 'dt', name), make(doc, 'dd', value))
    return list
  }

  function optionFor(doc, value, title, disabled) {
    const option = make(doc, 'option', title)
    option.value = text(value)
    option.disabled = !!disabled
    return option
  }

  function selectWith(doc, options, value, disabled) {
    const select = make(doc, 'select')
    for (const option of options) select.add(option)
    select.value = value == null ? '' : text(value)
    select.disabled = !!disabled
    return select
  }

  function statusBadge(doc, status) {
    return make(doc, 'span', label(status), 'badge ' + (badgeClass(status) || ''))
  }

  function workflowArray(raw) {
    let value = raw
    if (typeof value === 'string') {
      const source = value.trim()
      if (!source) return []
      try { value = JSON.parse(source) } catch { return [] }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Array.isArray(value.steps)) value = value.steps
      else if (Array.isArray(value.workflow)) value = value.workflow
      else return []
    }
    return Array.isArray(value) ? value : []
  }

  function readWorkflow(raw) {
    const result = []
    const used = new Set()
    workflowArray(raw).forEach((item, index) => {
      let source
      if (typeof item === 'string') source = { moduleId: item, status: 'pending' }
      else if (item && typeof item === 'object' && !Array.isArray(item)) source = { ...item }
      else return
      const moduleId = typeof source.moduleId === 'string' ? source.moduleId.trim()
        : typeof source.module === 'string' ? source.module.trim() : ''
      let id = typeof source.id === 'string' && source.id.trim() ? source.id.trim() : ''
      if (!id) id = 'legacy-' + (index + 1)
      let suffix = 1
      while (used.has(id)) id = 'legacy-' + (index + 1) + '-' + (++suffix)
      used.add(id)
      result.push({
        ...source,
        id,
        moduleId,
        status: typeof source.status === 'string' && source.status.trim() ? source.status.trim()
          : typeof source.state === 'string' && source.state.trim() ? source.state.trim() : 'pending'
      })
    })
    return result
  }

  function stepLocked(step) {
    return !EDITABLE_STEP_STATUS.has(text(step && step.status).trim().toLowerCase())
  }

  function sameStep(left, right) {
    return ['id', 'moduleId', 'status', 'profileId', 'prompt', 'trigger']
      .every(key => text(left && left[key]) === text(right && right[key]))
  }

  function moduleChoices(ctx) {
    const sources = [ctx && ctx.availableModules, ctx && ctx.snapshot && ctx.snapshot.modules,
      ctx && ctx.snapshot && ctx.snapshot.plugins]
    for (const source of sources) {
      if (source == null) continue
      const result = []
      const seen = new Set()
      const add = item => {
        if (!item || !item.id || seen.has(item.id)) return
        seen.add(item.id)
        result.push(item)
      }
      const push = input => {
        if (input == null) return
        if (typeof input === 'string') { add({ id: input.trim(), title: input.trim(), enabled: true, available: true }); return }
        if (Array.isArray(input)) { input.forEach(push); return }
        if (typeof input === 'object') {
          if (typeof input[Symbol.iterator] === 'function' && !Array.isArray(input) && typeof input.get !== 'function') {
            for (const item of input) push(item)
            return
          }
          const id = input.id ?? input.moduleId ?? input.key
          if (typeof id === 'string' && id.trim()) {
            if (input.configurable === false || input.core === true || input.removable === false ||
              ['core', 'service'].includes(text(input.kind ?? input.category).toLowerCase())) return
            add({ id: id.trim(), title: text(input.title || input.name || id), enabled: input.enabled !== false,
              available: input.available !== false })
            return
          }
          for (const [key, value] of Object.entries(input)) {
            if (value === false || value == null) continue
            if (value && typeof value === 'object') push({ id: key, ...value })
            else push(key)
          }
        }
      }
      push(source)
      // 显式传入的模块列表就是当前注册表；即使为空也不再回退到适配器插件。
      return result
    }
    return []
  }

  function profileLabel(profile) {
    return profile ? [profile.name || profile.id, profile.adapter, profile.model, profile.effort,
    profile.permissionMode === 'read-only' ? '只读' : profile.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ') : '未指定'
  }

  function normalizeDetails(task, details, error) {
    const source = details && typeof details === 'object' && !Array.isArray(details) ? details : {}
    const has = key => Object.hasOwn(source, key) || !!(task && Object.hasOwn(task, key))
    const parentKnown = has('parentId')
    const workflowKnown = has('workflow')
    const priorityKnown = has('priority')
    const parent = parentKnown ? text(source.parentId !== undefined ? source.parentId : task.parentId).trim() : ''
    const priorityValue = source.priority !== undefined ? Number(source.priority) : Number(task && task.priority)
    return {
      parentId: parent || null,
      parentKnown,
      workflow: readWorkflow(source.workflow !== undefined ? source.workflow : task && task.workflow),
      workflowKnown,
      priority: Number.isFinite(priorityValue) ? priorityValue : 0,
      priorityKnown,
      detailsError: error || null
    }
  }

  function descendantIds(tasks, taskId) {
    const list = Array.isArray(tasks) ? tasks : []
    const children = new Map()
    for (const task of list) {
      const parent = text(task && task.parentId).trim()
      const id = text(task && task.id)
      if (!parent || !id) continue
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(id)
    }
    const result = new Set()
    const queue = [...(children.get(text(taskId)) || [])]
    while (queue.length) {
      const next = queue.shift()
      if (result.has(next)) continue
      result.add(next)
      queue.push(...(children.get(next) || []))
    }
    return result
  }

  function required(value, name) {
    const result = text(value).trim()
    if (!result) throw new Error('需要填写' + name)
    return result
  }

  function prepareClientWorkflow(existing, raw, modules) {
    let input = raw
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { throw new Error('工作流 JSON 无效') }
    }
    if (input && typeof input === 'object' && !Array.isArray(input) && Array.isArray(input.steps)) input = input.steps
    if (!Array.isArray(input)) throw new Error('工作流必须是步骤数组')
    const moduleIds = new Set((Array.isArray(modules) ? modules : [])
      .filter(module => module && module.enabled !== false)
      .map(module => text(module.id)).filter(Boolean))
    const existingById = new Map(existing.map(step => [step.id, step]))
    const result = []
    const used = new Set()
    const length = Math.max(existing.length, input.length)
    for (let index = 0; index < length; index += 1) {
      const old = existing[index]
      if (old && stepLocked(old)) {
        const next = input[index]
        if (!next || !sameStep(old, next)) throw new Error('第 ' + (index + 1) + ' 步已开始或已完成，不能修改或移动')
        result.push(clone(old))
        used.add(old.id)
        continue
      }
      if (index >= input.length) break
      let source = input[index]
      if (typeof source === 'string') source = { moduleId: source }
      if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('第 ' + (index + 1) + ' 步格式无效')
      const id = typeof source.id === 'string' && source.id.trim() ? source.id.trim() : newStepId()
      if (used.has(id)) throw new Error('工作流步骤 ID 重复：' + id)
      const existingStep = existingById.get(id)
      if (existingStep && stepLocked(existingStep)) throw new Error('已开始或已完成的步骤不能移动')
      const moduleId = text(source.moduleId ?? source.module ?? (existingStep && existingStep.moduleId)).trim()
      if (!moduleId) throw new Error('第 ' + (index + 1) + ' 步需要选择模块')
      const status = text(source.status || source.state || 'pending').trim()
      if (!EDITABLE_STEP_STATUS.has(status.toLowerCase())) {
        throw new Error('第 ' + (index + 1) + ' 步已开始或已完成，不能改为未开始')
      }
      const profileId = source.profileId === undefined ? text(existingStep && existingStep.profileId) : text(source.profileId)
      const prompt = source.prompt === undefined ? text(existingStep && existingStep.prompt) : text(source.prompt)
      const trigger = source.trigger === undefined ? text(existingStep && existingStep.trigger) : text(source.trigger)
      const unchanged = !!existingStep && existingStep.moduleId === moduleId &&
        text(existingStep.profileId) === profileId && text(existingStep.prompt) === prompt &&
        text(existingStep.trigger) === trigger
      if (!moduleIds.has(moduleId) && !unchanged) throw new Error('模块未注册或不可配置：' + moduleId)
      result.push({
        ...(existingStep ? clone(existingStep) : {}),
        ...source,
        id,
        moduleId,
        status,
        profileId,
        prompt,
        trigger
      })
      used.add(id)
    }
    return result
  }

  function buildUpdatePayload(state, values) {
    if (!state || typeof state !== 'object') throw new Error('缺少编辑状态')
    const taskId = text(state.id)
    if (!taskId) throw new Error('缺少任务 ID')
    if (!Number.isSafeInteger(state.expectedRevision)) throw new Error('工单版本不可用，请刷新后重试')
    const form = values && typeof values === 'object' ? values : {}
    const title = required(form.title, '任务标题')
    const prompt = required(form.prompt, '任务说明')
    const acceptance = required(form.acceptance, '验收条件')
    const profileId = required(form.profileId, '执行配置')
    const includePriority = state.priorityKnown !== false
    let priority
    if (includePriority) {
      priority = typeof form.priority === 'string' && form.priority.trim() ? Number(form.priority) : form.priority
      if (!Number.isSafeInteger(priority)) throw new Error('优先级必须是整数')
    }

    const dependencies = []
    const seen = new Set()
    for (const value of Array.isArray(form.dependencies) ? form.dependencies : []) {
      const id = text(value).trim()
      if (!id) continue
      if (id === taskId) throw new Error('任务不能依赖自己')
      if (seen.has(id)) continue
      seen.add(id)
      dependencies.push(id)
    }

    let parentId = null
    if (state.parentKnown !== false) {
      const parentRaw = form.parentId === undefined ? state.parentId : form.parentId
      parentId = parentRaw == null || !text(parentRaw).trim() ? null : text(parentRaw).trim()
      if (parentId === taskId) throw new Error('任务不能作为自己的父任务')
      if (parentId && descendantIds(state.tasks, taskId).has(parentId)) throw new Error('父子关系不能构成循环')
    }

    const payload = { id: taskId, expectedRevision: state.expectedRevision, title, prompt, acceptance, profileId }
    if (includePriority) payload.priority = priority
    if (state.parentKnown !== false) payload.parentId = parentId
    payload.dependencies = dependencies
    if (state.workflowKnown !== false) {
      payload.workflow = form.workflow === undefined
        ? clone(state.workflow || [])
        : prepareClientWorkflow(state.workflow || [], form.workflow, state.modules || [])
    }
    return payload
  }

  function compareAttempts(task, runs, leftId, rightId) {
    const list = (Array.isArray(runs) ? runs : [])
      .filter(run => run && text(run.taskId) === text(task && task.id))
      .sort((a, b) => text(b.startedAt).localeCompare(text(a.startedAt)))
    const left = list.find(run => text(run.id) === text(leftId)) || list[0] || null
    const right = list.find(run => text(run.id) === text(rightId) && run !== left) ||
      list.find(run => run !== left) || left
    const worktree = run => run ? [text(run.cwd), text(run.branch)].filter(Boolean).join(' · ') : '—'
    const result = run => run ? text(run.result || run.error || '') : ''
    const rows = [
      ['run', '执行', run => run ? text(run.id) : '—'],
      ['attempt', '尝试', run => run ? text(run.attemptId) : '—'],
      ['status', '状态', run => run ? label(run.status) : '—'],
      ['startedAt', '开始时间', run => run ? text(run.startedAt) : '—'],
      ['profile', '执行配置', run => run ? profileLabel(run.profile) : '—'],
      ['worktree', '工作树 / 分支', worktree],
      ['result', '结果', result]
    ].map(([key, name, read]) => {
      const leftValue = read(left)
      const rightValue = read(right)
      return { key, label: name, left: leftValue, right: rightValue, same: leftValue === rightValue }
    })
    return {
      runs: list, left, right, rows,
      sameTree: !!left && !!right && text(left.cwd) === text(right.cwd) && text(left.branch) === text(right.branch),
      sameStatus: !!left && !!right && text(left.status) === text(right.status),
      sameResult: !!left && !!right && result(left) === result(right)
    }
  }

  function createEditorModel(ctx, task, details, detailsError) {
    const doc = ctx && ctx.document || root.document
    if (!doc || typeof doc.createElement !== 'function') throw new Error('当前环境缺少原生 DOM')
    const snapshot = ctx && ctx.snapshot && typeof ctx.snapshot === 'object' ? ctx.snapshot : {}
    const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : []
    const profiles = Array.isArray(snapshot.profiles) ? snapshot.profiles : []
    const fresh = tasks.find(item => text(item.id) === text(task && task.id)) || task || {}
    const plan = normalizeDetails(fresh, details, detailsError)
    const status = text(fresh.status)
    const canEdit = EDITABLE_TASK_STATUS.has(status)
    const modules = moduleChoices(ctx)
    const modulesById = new Map(modules.map(module => [module.id, module]))
    const state = {
      id: text(fresh.id), status, task: fresh, tasks, profiles, modules,
      expectedRevision: Number.isSafeInteger(fresh.revision) ? fresh.revision
        : Number.isSafeInteger(task && task.revision) ? task.revision : null,
      parentId: plan.parentId, parentKnown: plan.parentKnown,
      priority: plan.priority, priorityKnown: plan.priorityKnown,
      workflow: plan.workflow, workflowKnown: plan.workflowKnown
    }

    const container = make(doc, 'div', null, 'task-management')
    const statusNode = statusBadge(doc, status)
    const head = make(doc, 'div', null, 'rowline')
    head.append(make(doc, 'h3', '编辑工单字段'), statusNode, make(doc, 'span', '版本 ' + text(state.expectedRevision), 'mono subtle'))
    container.append(head)
    if (state.expectedRevision == null) {
      container.append(make(doc, 'p', '未取得工单版本，保存会被拒绝；请刷新看板后重试。', 'problem'))
    }
    if (!canEdit) {
      container.append(make(doc, 'p', '当前状态为「' + label(status) + '」，常规字段需在待派单、等待、暂停、失败或受阻状态下保存；未开始的流程步骤仍可编辑。', 'subtle'))
    }
    if (plan.detailsError) {
      container.append(make(doc, 'p', '未能读取完整计划字段，本次只提交常规字段；原因：' +
        text(plan.detailsError.message || plan.detailsError), 'problem'))
    }

    const titleInput = make(doc, 'input')
    titleInput.type = 'text'
    titleInput.value = text(fresh.title)
    titleInput.disabled = !canEdit
    const promptArea = make(doc, 'textarea')
    promptArea.value = text(fresh.prompt)
    promptArea.disabled = !canEdit
    const acceptanceArea = make(doc, 'textarea')
    acceptanceArea.value = text(fresh.acceptance)
    acceptanceArea.disabled = !canEdit

    const disabledAdapters = new Set((Array.isArray(snapshot.plugins) ? snapshot.plugins : [])
      .filter(plugin => plugin && plugin.enabled === false).map(plugin => text(plugin.id)))
    const profileOptions = profiles.map(profile => optionFor(doc, profile.id, profileLabel(profile),
      disabledAdapters.has(text(profile.adapter)) && text(profile.id) !== text(fresh.profileId)))
    const profileSelect = selectWith(doc, profileOptions, fresh.profileId, !canEdit)
    if (!profiles.length) {
      profileSelect.add(optionFor(doc, '', '（暂无执行配置）', true))
      profileSelect.value = ''
    } else if (fresh.profileId && !profiles.some(profile => text(profile.id) === text(fresh.profileId))) {
      profileSelect.add(optionFor(doc, fresh.profileId, text(fresh.profileId) + '（未在快照）'))
      profileSelect.value = text(fresh.profileId)
    }

    const priorityInput = make(doc, 'input')
    priorityInput.type = 'number'
    priorityInput.step = '1'
    priorityInput.value = text(state.priority)
    priorityInput.disabled = !canEdit || !state.priorityKnown

    const parentSelect = make(doc, 'select')
    parentSelect.add(optionFor(doc, '', '无父任务'))
    const descendants = descendantIds(tasks, state.id)
    for (const item of tasks) {
      const id = text(item.id)
      if (!id || id === state.id || descendants.has(id)) continue
      parentSelect.add(optionFor(doc, id, text(item.title || id) + ' · ' + label(item.status)))
    }
    if (state.parentId && !tasks.some(item => text(item.id) === state.parentId)) {
      parentSelect.add(optionFor(doc, state.parentId, '未知父任务 ' + state.parentId))
    }
    parentSelect.value = state.parentId || ''
    parentSelect.disabled = !canEdit || !state.parentKnown

    const dependencyInputs = []
    const checks = make(doc, 'fieldset', null, 'checks')
    checks.append(make(doc, 'legend', '前置任务（可多选）'))
    const selectedDependencies = new Set((Array.isArray(fresh.dependencies) ? fresh.dependencies : []).map(text))
    for (const item of tasks) {
      const id = text(item.id)
      if (!id || id === state.id) continue
      const line = make(doc, 'label')
      const input = make(doc, 'input')
      input.type = 'checkbox'
      input.value = id
      input.checked = selectedDependencies.has(id)
      input.disabled = !canEdit
      dependencyInputs.push(input)
      line.append(input, doc.createTextNode(' ' + text(item.title || id) + ' · ' + label(item.status)))
      checks.append(line)
    }
    for (const id of selectedDependencies) {
      if (tasks.some(item => text(item.id) === id)) continue
      const line = make(doc, 'label')
      const input = make(doc, 'input')
      input.type = 'checkbox'
      input.value = id
      input.checked = true
      input.disabled = true
      dependencyInputs.push(input)
      line.append(input, doc.createTextNode(' 未知前置 ' + id))
      checks.append(line)
    }
    if (!tasks.some(item => text(item.id) !== state.id)) checks.append(make(doc, 'span', '暂无可选前置', 'subtle'))
    checks.disabled = !canEdit

    const workflowBox = make(doc, 'div', null, 'task-workflow')
    workflowBox.append(make(doc, 'h3', '执行流程'))
    workflowBox.append(make(doc, 'p', '只可修改未开始步骤；已开始或已完成步骤保持原位。步骤顺序决定后续执行顺序。', 'subtle'))
    if (!state.workflowKnown) {
      workflowBox.append(make(doc, 'p', '未能读取已有流程，本次保存不会提交流程字段。', 'subtle'))
    } else if (!modules.length) {
      workflowBox.append(make(doc, 'p', '没有已注册的可配置模块，不能新增步骤；已有步骤仍可按原模块保留。', 'subtle'))
    }
    const workflowList = make(doc, 'ol', null, 'timeline')
    workflowBox.append(workflowList)
    const draft = state.workflow.map(step => ({ step: clone(step), locked: stepLocked(step), controls: null }))

    function syncDraft() {
      for (const item of draft) {
        if (item.locked || !item.controls) continue
        item.step = {
          ...item.step,
          moduleId: item.controls.module.value,
          profileId: item.controls.profile.value,
          prompt: item.controls.prompt.value,
          trigger: item.controls.trigger.value,
          status: 'pending'
        }
      }
    }

    function renderWorkflow() {
      workflowList.replaceChildren()
      if (!draft.length) {
        workflowList.append(make(doc, 'li', '暂无流程步骤，沿用任务级执行配置。', 'empty-inline'))
        return
      }
      draft.forEach((item, index) => {
        item.controls = null
        const step = item.step
        const line = make(doc, 'li', null, item.locked ? 'task-step locked' : 'task-step')
        const row = make(doc, 'div', null, 'rowline')
        const moduleTitle = modulesById.get(step.moduleId)?.title || step.moduleId || '未选择模块'
        row.append(make(doc, 'strong', '第 ' + (index + 1) + ' 步 · ' + moduleTitle), statusBadge(doc, step.status))
        line.append(row)

        if (item.locked) {
          line.append(facts(doc, [
            ['执行配置', step.profileId ? profileLabel(profiles.find(p => p.id === step.profileId) ?? {id: step.profileId}) : '沿用任务配置'],
            ['提示词', step.prompt || '—'],
            ['触发规则', step.trigger || '—'],
            ['状态', '已开始或已完成，锁定']
          ]))
        } else {
          const moduleOptions = modules.map(module => optionFor(doc, module.id, module.title, !module.enabled))
          if (step.moduleId && !modulesById.has(step.moduleId)) {
            moduleOptions.push(optionFor(doc, step.moduleId, step.moduleId + '（已注销）', true))
          }
          const moduleSelect = selectWith(doc, moduleOptions, step.moduleId, false)
          const profileOptionsForStep = [optionFor(doc, '', '沿用任务执行配置')]
          for (const profile of profiles) profileOptionsForStep.push(optionFor(doc, profile.id, profileLabel(profile)))
          if (step.profileId && !profiles.some(profile => text(profile.id) === text(step.profileId))) {
            profileOptionsForStep.push(optionFor(doc, step.profileId, text(step.profileId) + '（未知）'))
          }
          const stepProfile = selectWith(doc, profileOptionsForStep, step.profileId || '', false)
          const stepPrompt = make(doc, 'textarea')
          stepPrompt.value = text(step.prompt)
          const stepTrigger = make(doc, 'input')
          stepTrigger.type = 'text'
          stepTrigger.value = text(step.trigger)
          const fields = make(doc, 'div', null, 'task-step-fields')
          fields.append(field(doc, '模块', moduleSelect), field(doc, '执行配置', stepProfile),
            field(doc, '提示词', stepPrompt), field(doc, '触发规则', stepTrigger))
          line.append(fields)
          item.controls = { module: moduleSelect, profile: stepProfile, prompt: stepPrompt, trigger: stepTrigger }

          const actions = make(doc, 'div', null, 'actions')
          const up = make(doc, 'button', '上移')
          up.type = 'button'
          up.disabled = index === 0 || draft[index - 1].locked
          up.addEventListener('click', () => {
            syncDraft()
            const previous = draft[index - 1]
            draft[index - 1] = draft[index]
            draft[index] = previous
            renderWorkflow()
          })
          const down = make(doc, 'button', '下移')
          down.type = 'button'
          down.disabled = index === draft.length - 1 || draft[index + 1].locked
          down.addEventListener('click', () => {
            syncDraft()
            const next = draft[index + 1]
            draft[index + 1] = draft[index]
            draft[index] = next
            renderWorkflow()
          })
          const remove = make(doc, 'button', '移除', 'danger')
          remove.type = 'button'
          remove.disabled = draft.slice(index + 1).some(entry => entry.locked)
          remove.addEventListener('click', () => {
            syncDraft()
            draft.splice(index, 1)
            renderWorkflow()
          })
          actions.append(up, down, remove)
          line.append(actions)
        }
        workflowList.append(line)
      })
    }

    const addStep = make(doc, 'button', '＋ 添加模块步骤')
    addStep.type = 'button'
    addStep.disabled = !state.workflowKnown || !modules.length
    addStep.addEventListener('click', () => {
      const moduleId = (modules.find(module => module.enabled !== false) || modules[0])?.id || ''
      if (!moduleId) return
      syncDraft()
      draft.push({ step: { id: newStepId(), moduleId, status: 'pending', profileId: '', prompt: '', trigger: '' },
        locked: false, controls: null })
      renderWorkflow()
    })
    workflowBox.append(addStep)
    renderWorkflow()

    const actions = make(doc, 'div', null, 'actions')
    const actionError = make(doc, 'p', null, 'problem')
    actionError.setAttribute('role', 'alert')
    actionError.hidden = true
    const currentRunId = () => ctx?.snapshot?.runs?.find(run => run.taskId === state.id)?.id ?? null
    let expectedRunId = currentRunId()
    function updateStatusNode() {
      statusNode.textContent = label(state.status)
      statusNode.className = 'badge ' + (badgeClass(state.status) || '')
    }
    async function runAction(button, method) {
      if (!ctx || typeof ctx.call !== 'function') return
      button.disabled = true
      try {
        const params = { id: state.id, expectedRunId }
        if (Number.isSafeInteger(state.expectedRevision)) params.expectedRevision = state.expectedRevision
        const result = await ctx.call(method, params)
        const stale = result?.stale === true
        if (stale) {
          actionError.textContent = '操作未执行。工单已变化，请刷新并重新打开编辑器。'
          actionError.hidden = false
        }
        try { if (ctx.refresh) await ctx.refresh() } catch { /* 看板会在下一轮轮询恢复 */ }
        const latest = (Array.isArray(ctx.snapshot && ctx.snapshot.tasks) ? ctx.snapshot.tasks : [])
          .find(item => text(item.id) === state.id)
        if (latest) {
          state.status = text(latest.status)
          // 工单字段仍是旧草稿，保留原保存版本以防覆盖其他窗口的改动。
          if (!stale && Number.isSafeInteger(latest.revision)) {
            state.expectedRevision = latest.revision
            expectedRunId = currentRunId()
          }
        } else if (!stale && result && typeof result === 'object') {
          if (result.status) state.status = text(result.status)
          if (Number.isSafeInteger(result.revision)) state.expectedRevision = result.revision
        }
        updateStatusNode()
        if (!stale) {
          actionError.hidden = true
          if (ctx.notify) ctx.notify(method === 'task.pause' ? '已暂停派发' : '已提交继续派发')
        }
        renderActions()
      } catch (error) {
        if (ctx && ctx.notify) ctx.notify(error && error.message || text(error))
      } finally {
        button.disabled = false
      }
    }
    function actionButton(name, method) {
      const button = make(doc, 'button', name)
      button.type = 'button'
      button.setAttribute('data-board-action', method)
      if (ctx && typeof ctx.bindTaskAction === 'function') {
        ctx.bindTaskAction(button, method, { id: state.id, expectedRevision: state.expectedRevision })
      } else {
        button.addEventListener('click', () => runAction(button, method))
      }
      return button
    }
    function renderActions() {
      actions.replaceChildren()
      if (['queued', 'waiting', 'failed', 'blocked'].includes(state.status)) actions.append(actionButton('暂停派发', 'task.pause'))
      if (['paused', 'cancelled', 'failed', 'blocked'].includes(state.status)) actions.append(actionButton('继续派发', 'task.dispatch'))
      actions.append(make(doc, 'span', '暂停/继续由主控绑定 task.pause / task.dispatch；保存只提交一次 task.update。', 'subtle'))
    }
    renderActions()

    container.append(
      field(doc, '任务标题', titleInput),
      field(doc, '任务说明', promptArea),
      field(doc, '验收条件', acceptanceArea),
      field(doc, '执行配置', profileSelect),
      field(doc, '优先级', priorityInput),
      field(doc, '父任务', parentSelect),
      checks,
      workflowBox,
      actions,
      actionError
    )

    function read() {
      const values = {
        title: titleInput.value,
        prompt: promptArea.value,
        acceptance: acceptanceArea.value,
        profileId: profileSelect.value,
        dependencies: dependencyInputs.filter(input => input.checked).map(input => input.value)
      }
      if (state.priorityKnown) values.priority = priorityInput.value
      if (state.parentKnown) values.parentId = parentSelect.value
      if (state.workflowKnown) {
        syncDraft()
        values.workflow = draft.map(item => clone(item.step))
      }
      return values
    }

    async function submit() {
      if (!ctx || typeof ctx.call !== 'function') throw new Error('当前看板没有提供核心调用入口')
      const payload = buildUpdatePayload(state, read())
      const result = await ctx.call('task.update', payload)
      try { if (ctx.refresh) await ctx.refresh() } catch { /* 保存已成功，刷新失败由下一轮轮询恢复 */ }
      return result
    }

    return {
      nodes: [container], container, state, draft,
      refs: { title: titleInput, prompt: promptArea, acceptance: acceptanceArea, profile: profileSelect,
        priority: priorityInput, parent: parentSelect, dependencies: dependencyInputs,
        workflowList, addStep, actions },
      read, payload: () => buildUpdatePayload(state, read()), submit, renderWorkflow, renderActions
    }
  }

  function runSelect(doc, runs, value) {
    const select = make(doc, 'select')
    select.setAttribute('aria-label', '执行尝试')
    for (const run of runs) {
      const option = optionFor(doc, run.id, [text(run.startedAt), label(run.status), text(run.id)].join(' · '))
      select.add(option)
    }
    select.value = text(value)
    return select
  }

  function createComparisonModel(ctx, task) {
    const doc = ctx && ctx.document || root.document
    if (!doc || typeof doc.createElement !== 'function') throw new Error('当前环境缺少原生 DOM')
    const runs = (Array.isArray(ctx && ctx.snapshot && ctx.snapshot.runs) ? ctx.snapshot.runs : [])
      .filter(run => run && text(run.taskId) === text(task && task.id))
    const container = make(doc, 'div', null, 'task-comparison')
    container.append(make(doc, 'h3', '执行尝试对比'))
    container.append(make(doc, 'p', '对比同一次工单的两次尝试：状态、工作树/分支和结果。', 'subtle'))
    if (!runs.length) {
      container.append(make(doc, 'p', '尚无执行记录。', 'empty-inline'))
      return { nodes: [container], container, compare: compareAttempts(task, [], null, null) }
    }
    const ordered = [...runs].sort((a, b) => text(b.startedAt).localeCompare(text(a.startedAt)))
    const leftSelect = runSelect(doc, ordered, text(ordered[0] && ordered[0].id))
    const rightSelect = runSelect(doc, ordered, text((ordered[1] || ordered[0]).id))
    const selectors = make(doc, 'div', null, 'task-compare-selectors')
    selectors.append(field(doc, '左侧尝试', leftSelect), field(doc, '右侧尝试', rightSelect))
    const body = make(doc, 'div', null, 'task-comparison-body')
    const model = { nodes: [container], container, compare: null, leftSelect, rightSelect, body }

    function renderBody() {
      const compare = compareAttempts(task, ordered, leftSelect.value, rightSelect.value)
      const summary = make(doc, 'p', null, 'text')
      if (!compare.left) summary.textContent = '尚无执行记录。'
      else if (!compare.right || compare.left === compare.right) {
        summary.textContent = '只有一个执行尝试，无法对比两次运行；以下为单次摘要。'
      } else {
        summary.textContent = '工作树' + (compare.sameTree ? '相同' : '不同') + ' · 状态' +
          (compare.sameStatus ? '相同' : '不同') + ' · 结果' + (compare.sameResult ? '相同' : '不同')
      }
      const table = make(doc, 'table', null, 'task-compare-table')
      const thead = make(doc, 'thead')
      const headRow = make(doc, 'tr')
      for (const name of ['项目', '左侧', '右侧']) headRow.append(make(doc, 'th', name))
      thead.append(headRow)
      table.append(thead)
      const tbody = make(doc, 'tbody')
      for (const row of compare.rows) {
        const tr = make(doc, 'tr')
        tr.append(make(doc, 'th', row.label))
        for (const value of [row.left, row.right]) {
          const td = make(doc, 'td')
          if (row.key === 'result' && value && value.length > 320) {
            const details = make(doc, 'details')
            details.append(make(doc, 'summary', '查看结果'), make(doc, 'pre', value))
            td.append(details)
          } else {
            td.textContent = value || '—'
          }
          tr.append(td)
        }
        tbody.append(tr)
      }
      table.append(tbody)
      body.replaceChildren(summary, table)
      model.compare = compare
      return compare
    }
    leftSelect.addEventListener('change', renderBody)
    rightSelect.addEventListener('change', renderBody)
    container.append(selectors, body)
    renderBody()
    return model
  }

  async function openEditor(ctx, task) {
    if (!ctx || typeof ctx.openDialog !== 'function') throw new Error('缺少看板对话框入口')
    if (!task || !task.id) throw new Error('缺少要编辑的工单')
    let details
    let error
    if (typeof ctx.call === 'function') {
      try {
        details = await ctx.call('task.details', { id: task.id })
        if (details != null && (typeof details !== 'object' || Array.isArray(details))) {
          error = new Error('task.details 未接线或返回了无效数据')
          details = undefined
        }
      } catch (cause) {
        error = cause
      }
    } else {
      error = new Error('当前看板没有提供核心调用入口')
    }
    const tasks = Array.isArray(ctx.snapshot && ctx.snapshot.tasks) ? ctx.snapshot.tasks : []
    const fresh = tasks.find(item => text(item.id) === text(task.id)) || task
    const model = createEditorModel(ctx, fresh, details, error)
    ctx.openDialog('编辑工单 · ' + (fresh.title || fresh.id), model.nodes, '保存', model.submit)
    return model
  }

  function openComparison(ctx, task) {
    if (!ctx || typeof ctx.openDialog !== 'function') throw new Error('缺少看板对话框入口')
    if (!task || !task.id) throw new Error('缺少要对比的工单')
    const model = createComparisonModel(ctx, task)
    ctx.openDialog('执行对比 · ' + (task.title || task.id), model.nodes)
    return model
  }

  root.boardTaskManagement = {
    openEditor, openComparison, createEditorModel, createComparisonModel,
    normalizeDetails, readWorkflow, stepLocked, moduleChoices,
    buildUpdatePayload, compareAttempts,
    isTaskEditable: status => EDITABLE_TASK_STATUS.has(text(status)),
    statusLabel: label
  }
})(typeof window === 'undefined' ? globalThis : window)
