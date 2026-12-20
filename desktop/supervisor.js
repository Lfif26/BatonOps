'use strict'

// 项目总控面板。加载后注册 globalThis.boardSupervisor。
//
// 接入方式（由看板调用方提供上下文）：
//   boardSupervisor.openSupervisor({
//     document, call: api.call, openDialog, notify,
//     openSupervisor: selector => api.openSupervisor(selector)
//   })
// 面板只通过 call 调 supervisor.*；打开和刷新只读取状态，不触发模型。
//
// 约定：
// - 面板只通过 ctx.call 调 supervisor.state / supervisor.start /
//   supervisor.stop / supervisor.resume / supervisor.open。
// - 打开面板、刷新、每次操作后都重新调用 supervisor.state 回读。
// - 不轮询、不自行启动模型；没有可用的原生入口时明确显示能力边界。
// - 所有文本都经 textContent 写入，不拼接 HTML。
; (function (root) {
  const STATUS_LABELS = {
    starting: '启动中', running: '运行中', review: '待验收', blocked: '受阻', failed: '失败',
    stopping: '正在停止', stopped: '已停止', lost: '已失联', done: '已完成', cancelled: '已取消',
    handoff: '已转交', bound: '已绑定', unknown: '未知'
  }
  const ACTIVE_STATUSES = new Set(['starting', 'running', 'review', 'blocked', 'stopping'])
  const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value)
  const asArray = value => Array.isArray(value) ? value : []
  const asObject = value => isObject(value) ? value : {}

  function safeText(value, max = 400) {
    if (value == null) return ''
    const text = typeof value === 'string' ? value : String(value)
    const clean = text
      .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, 'Bearer [已隐藏]')
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/gi, '[已隐藏]')
      .replace(/((?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|PASSWORD|SECRET|CREDENTIAL|TOKEN)\s*[:=]\s*)(?!\[已隐藏\])([^\s,;&}\]]+)/gi, '$1[已隐藏]')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .trim()
    return clean.length > max ? clean.slice(0, Math.max(1, max - 1)) + '…' : clean
  }
  function clock(value) {
    if (!value) return '—'
    const date = new Date(value)
    return Number.isNaN(date.valueOf()) ? safeText(value, 60) : date.toLocaleString('zh-CN', {hour12: false})
  }
  function statusLabel(status) {
    return STATUS_LABELS[status] || safeText(status, 40) || '未知'
  }
  function profileText(profile) {
    if (!isObject(profile)) return '未指定'
    return [profile.name || profile.id, profile.adapter, profile.model, profile.effort,
    profile.permissionMode === 'read-only' ? '只读' : profile.permissionMode === 'workspace-write' ? '可写' : '']
    .filter(value => typeof value === 'string' && !/(?:\\|(?:^|[^\w.-])\/|(?:bin|home|token|api[_-]?key|cookie|secret|password|credential|authorization)["']?\s*[:=：＝]|\bBearer\s+\S)/i.test(value) && value.trim()).join(' · ') || '未指定'
  }
  function entryFor(session) {
    if (!isObject(session) || session.conflict || session.unverified) return null
    const native = asObject(session.native)
    const nativeSessionId = session.nativeSessionId || session.sessionId || null
    if (native.link || native.runId || native.sessionId) return native
    if (Object.hasOwn(session,'native') && session.native === null) return null
    if (session.nativeLink || session.runId) {
      return {link: session.nativeLink || null, runId: session.runId || null, sessionId: nativeSessionId,
        threadId: nativeSessionId, method: session.nativeLink ? 'url' : session.runId ? 'run.history' : null}
    }
    if (nativeSessionId) {
      return {link: null, runId: null, sessionId: nativeSessionId, threadId: nativeSessionId, method: 'copy',
        label: '复制会话 ID'}
    }
    return null
  }
  function actionsFor(state) {
    const current = isObject(state?.current) ? state.current : null
    const supplied = state?.actions ?? current?.actions
    if (Array.isArray(supplied)) return supplied.filter(action => isObject(action) && typeof action.id === 'string')
    const conflict = current?.conflict || (current?.unverified ? '无法确认受管工单归属' : '')
    const actions = [{id: 'start', label: current ? '启动新会话并交接' : '启动项目总控', enabled: !conflict, reason: conflict}]
    if (!current) return actions
    const active = current.active === true
    actions.push({id: 'stop', label: '停止总控', enabled: current.managed === true && active,
      reason: current.managed ? (active ? '' : '当前总控不在运行') : '这个原生会话不是由调度启动的'})
    actions.push({id: 'resume', label: '恢复/接替总控', enabled: !active && !conflict,
      reason: conflict || (active ? '总控仍在运行，先停止或等待结束' : '')})
    actions.push({id: 'open', label: '打开原生会话', enabled: !!entryFor(current),
      reason: conflict || (entryFor(current) ? '' : '当前执行没有保存原生会话入口')})
    return actions
  }
  function newRequestId(ctx) {
    if (typeof ctx?.newRequestId === 'function') return safeText(ctx.newRequestId(), 120)
    const crypto = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null)
    if (crypto && typeof crypto.randomUUID === 'function') return 'sup-' + crypto.randomUUID()
    return 'sup-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  }
  function validState(value) {
    if (!isObject(value) || !Array.isArray(value.history) || !isObject(value.summary)) return false
    return Object.prototype.hasOwnProperty.call(value, 'current')
  }
  function expectedState(state, action) {
    const current = state.current
    const bindingRevision = Object.hasOwn(state,'bindingRevision') ? state.bindingRevision :
      (action === 'stop' ? current?.bindingConflict?.bindingRevision : null) ?? current?.bindingRevision ?? null
    return {
      expectedSessionId: current?.id ?? null,
      expectedTaskId: current?.taskId ?? null,
      expectedRunId: current?.runId ?? null,
      expectedBindingRevision: bindingRevision,
      ...(Object.hasOwn(state,'controlRevision') ? {expectedControlRevision:state.controlRevision} : {})
    }
  }
  const OPERATION_LABELS = {start:'启动', stop:'停止', resume:'恢复'}
  function outcomeMessage(result, action) {
    if (result.busy === true) return '未执行：同一总控请求仍在处理，可重试原请求'
    if (result.request?.reason === 'native-binding-not-applied') return '原生入口未更新，执行记录已保留'
    return '未执行：' + OPERATION_LABELS[action] + '目标已变化，请核对最新总控状态'
  }

  function openSupervisor(ctx) {
    if (!isObject(ctx)) throw new Error('需要看板上下文')
    const doc = ctx.document || (typeof document === 'undefined' ? null : document)
    if (!doc) throw new Error('当前环境没有浏览器文档')
    const call = typeof ctx.call === 'function' ? ctx.call : ctx.api && typeof ctx.api.call === 'function' ? ctx.api.call.bind(ctx.api) : null
    if (typeof call !== 'function') throw new Error('看板上下文缺少 supervisor 调用入口')

    const container = doc.createElement('div')
    container.id = 'project-supervisor'
    container.className = 'supervisor-panel'
    const view = {
      data: null,
      busy: false,
      error: '',
      notice: '',
      lastRequestId: '',
      pending: null,
      startDraft: {profileId:'', prompt:''},
      lastReadAt: '',
      closed: false
    }

    const node = (tag, text, cls) => {
      const element = doc.createElement(tag)
      if (text != null) element.textContent = safeText(text, 4000)
      if (cls) element.className = cls
      return element
    }
    const button = (text, action, cls, disabled = false, title = '') => {
      const element = node('button', text, cls)
      element.type = 'button'
      element.disabled = !!disabled
      if (title) element.title = safeText(title, 240)
      element.addEventListener('click', action)
      return element
    }
    const section = title => {
      const box = node('section', null, 'section')
      if (title) box.append(node('h3', title))
      return box
    }
    const facts = entries => {
      const dl = node('dl', null, 'fields-grid')
      for (const [name, value] of entries) {
        if (value == null || value === '') continue
        dl.append(node('dt', name), node('dd', value))
      }
      return dl
    }
    const read = async (_reason, withCheckpoint = false) => {
      const value = withCheckpoint ? await call('supervisor.state', {checkpoint: true}) : await call('supervisor.state')
      if (!validState(value)) throw new Error('核心返回的总控状态无效')
      view.data = value
      view.error = ''
      view.lastReadAt = new Date().toISOString()
      return value
    }
    const notify = text => {
      view.notice = safeText(text, 300)
      ctx.notify?.(view.notice)
    }
    const refreshButton = () => {
      const refresh = button('刷新并回读', () => {
        if (view.busy) return
        runAction(async () => {
          await read('手动刷新项目总控')
          notify('已回读总控状态')
        }, '总控状态已刷新')
      }, '', view.busy)
      return refresh
    }
    const runAction = async (work, success) => {
      if (view.busy) return false
      view.busy = true
      view.error = ''
      view.notice = ''
      draw('busy')
      try {
        await work()
        if (success) notify(success)
        return true
      } catch (error) {
        view.error = safeText(error && error.message ? error.message : error, 600) || '操作失败'
        return false
      } finally {
        view.busy = false
        draw('finally')
      }
    }
    const submit = (action, state, input = {}) => {
      if (view.busy || view.pending && view.pending.action !== action) return
      view.pending ??= {action, params:{...input,...expectedState(state,action),requestId:newRequestId(ctx)}}
      const params = view.pending.params
      view.lastRequestId = params.requestId
      const label = OPERATION_LABELS[action]
      runAction(async () => {
        let result
        try {
          result = await call('supervisor.' + action,params)
        } catch (error) {
          throw new Error(label + '请求未收到回执，可重试原请求。' + (error?.message || ''))
        }
        const rejected = result?.stale === true || result?.applied === false
        const busy = result?.busy === true
        if (!busy && rejected) view.pending = null
        try {
          await read()
        } catch (error) {
          const message = busy || rejected ? outcomeMessage(result,action) : label + '请求已确认，可重试原请求'
          throw new Error(message + '。回读失败 · ' + (error?.message || ''))
        }
        if (busy || rejected) throw new Error(outcomeMessage(result,action))
        view.pending = null
        if (action === 'start') view.startDraft.prompt = ''
        notify(result?.supersededAfterCommit === true
          ? '项目总控' + label + '请求已执行，目标随后已变化，已回读核心状态'
          : '项目总控' + label + '请求已确认，已回读核心状态')
      })
    }
    const openEntry = selector => {
      runAction(async () => {
        const open = ctx.openSupervisor ?? ctx.api?.openSupervisor?.bind(ctx.api)
        if (typeof open !== 'function') throw new Error('当前看板没有提供打开总控会话的入口')
        const result = await open(selector)
        notify(result?.kind === 'copy' ? '已复制会话 ID' : result?.kind === 'run' ? '已打开执行记录' : '已请求打开原生会话')
      })
    }
    const startForm = () => {
      const box = section('启动 / 切换项目总控')
      const profiles = asArray(view.data?.profiles)
      const state = view.data
      const action = actionsFor(state).find(action => action.id === 'start')
      if (!action) return box
      if (!profiles.length) {
        box.append(node('p', '没有可用的执行配置。请先在项目设置或插件里启用 Harness。', 'problem'))
        return box
      }
      const profileLabel = node('label', null, 'field')
      profileLabel.append(node('span', '执行配置'))
      const select = doc.createElement('select')
      for (const profile of profiles) {
        const option = doc.createElement('option')
        option.value = profile.id
        option.textContent = safeText(profileText(profile)) + (profile.available === false ? ' · 不可用' : '')
        option.disabled = profile.available === false
        select.append(option)
      }
      const firstAvailable = profiles.find(profile => profile.available !== false)
      const selected = profiles.find(profile => profile.id === view.startDraft.profileId && profile.available !== false)
      select.value = selected?.id ?? firstAvailable?.id ?? ''
      select.disabled = view.busy || !!view.pending || action.enabled === false
      select.onchange = () => { view.startDraft.profileId = select.value }
      profileLabel.append(select)
      box.append(profileLabel)
      const promptLabel = node('label', null, 'field')
      promptLabel.append(node('span', '本次请求'))
      const prompt = doc.createElement('textarea')
      prompt.rows = 4
      prompt.placeholder = '例如：读取项目摘要，处理未办与审批，说明下一步和需要我决定的事项。'
      prompt.value = view.startDraft.prompt
      prompt.readOnly = select.disabled
      prompt.oninput = () => { view.startDraft.prompt = prompt.value }
      promptLabel.append(prompt)
      box.append(promptLabel)
      box.append(node('p','Codex 和 DSH 主控可直接查看本项目状态、创建待派发工单，不用先配置 ao.cmd。派发与验收仍在工作台确认。','muted'))
      const actions = node('div', null, 'actions')
      const start = button(action.label || '启动项目总控', () => {
        const profileId = select.value
        const text = prompt.value.trim()
        view.startDraft = {profileId,prompt:prompt.value}
        if (!profileId) return runAction(async () => { throw new Error('请选择执行配置') })
        if (!text) return runAction(async () => { throw new Error('请填写本次请求') })
        submit('start',state,{profileId,prompt:text})
      }, 'primary', view.busy || !!view.pending || action.enabled === false || !firstAvailable,
      action.reason || (!firstAvailable ? '没有已启用的执行配置' : ''))
      actions.append(start)
      if (view.lastRequestId) actions.append(node('span', '最近请求 ID · ' + view.lastRequestId, 'subtle mono'))
      box.append(actions)
      if (action.enabled === false && action.reason) box.append(node('p', action.reason, 'subtle'))
      return box
    }
    const currentSection = () => {
      const state = view.data
      const current = isObject(state?.current) ? state.current : null
      const box = section('当前总控')
      if (!current) {
        box.append(node('p', '尚无项目总控会话。启动后由调度核心创建真实工单，并把执行与原生会话映射保存在项目状态里。', 'text'))
        return box
      }
      const profile = asArray(view.data?.profiles).find(item => String(item.id) === String(current.profileId)) ||
        (current.profileId ? {id: current.profileId, name: current.profileId} : null)
      box.append(facts([
        ['角色', current.role || 'supervisor'],
        ['状态', statusLabel(current.status)],
        ['会话 / 任务 / 执行', [current.id, current.taskId, current.runId].filter(Boolean).join(' / ')],
        ['执行配置', profileText(profile)],
        ['原生会话', current.nativeSessionId || current.sessionId || '未建立'],
        ['工作目录', current.cwd],
        ['开始时间', clock(current.startedAt)],
        ['最近更新', clock(current.updatedAt)],
        ['接力来源', current.handoffFrom],
        ['结束原因', current.endedReason]
      ]))
      if (current.warning) box.append(node('p', current.warning, 'problem'))
      if (current.source === 'project.bind' && !current.conflict && !current.unverified) {
        box.append(node('p', '这是项目已绑定的原生聊天，不是由调度启动的受控工单；可以打开，但停止和恢复只对调度创建的会话完全可用。', 'subtle'))
      }
      const actions = node('div', null, 'actions')
      const available = actionsFor(state)
      const blocked = []
      for (const action of available) {
        if (action.id === 'start') continue
        const disabled = view.busy || action.enabled === false
        if (disabled && action.reason) blocked.push((action.label || action.id) + '：' + action.reason)
        if (action.id === 'stop') actions.append(button(action.label || '停止总控',
          () => submit('stop',state), 'danger', disabled || !!view.pending, action.reason))
        else if (action.id === 'resume') actions.append(button(action.label || '恢复/接替总控',
          () => submit('resume',state), 'primary', disabled || !!view.pending, action.reason))
        else if (action.id === 'open') {
          const targetKey = current.native?.targetKey
          actions.append(button(action.label || '打开原生会话',
            () => openEntry({targetKey}), '', disabled || !targetKey, action.reason))
        }
      }
      if (actions.children.length) box.append(actions)
      if (blocked.length) box.append(node('p', '暂不可用 · ' + blocked.join('；'), 'subtle'))
      return box
    }
    const historySection = () => {
      const entries = asArray(view.data?.history)
      const box = section('接力记录')
      if (!entries.length) {
        box.append(node('p', '还没有转交记录。切换或恢复总控后，这里保留旧会话、任务和执行映射。', 'subtle'))
        return box
      }
      for (const entry of entries) {
        const article = node('article', null, 'supervisor-history')
        const head = node('div', null, 'rowline')
        head.append(node('strong', entry.reason || entry.id), node('span', statusLabel(entry.status), 'badge ' + safeText(entry.status, 30)))
        article.append(head)
        article.append(facts([
          ['会话 / 任务 / 执行', [entry.id, entry.taskId, entry.runId].filter(Boolean).join(' / ')],
          ['转交给', entry.handoffTo || entry.replacedBy],
          ['原生会话', entry.nativeSessionId],
          ['开始 / 结束', [clock(entry.startedAt), clock(entry.endedAt)].filter(Boolean).join(' → ')],
          ['原因', entry.endedReason]
        ]))
        const entryInfo = entryFor(entry)
        if (entryInfo && entry.id) {
          const actions = node('div', null, 'actions')
          actions.append(button(entryInfo.link ? '打开旧原生会话' : entryInfo.runId ? '打开旧执行记录' : '复制旧会话 ID',
            () => openEntry({historyId:entry.id}), '', view.busy))
          article.append(actions)
        }
        box.append(article)
      }
      return box
    }
    const summarySection = () => {
      const summary = asObject(view.data?.summary)
      const box = section('项目状态摘要')
      const state = asObject(summary.state)
      const metrics = node('div', null, 'metrics')
      for (const [name, value] of [['任务', state.totalTasks || 0], ['活动执行', state.activeRuns || 0],
        ['待验收', state.waitingReview || 0], ['待审批', state.pendingApprovals || 0], ['已验收', state.acceptedTasks || 0]]) {
        const metric = node('div', null, 'metric')
        metric.append(node('span', name), node('strong', String(value)))
        metrics.append(metric)
      }
      box.append(metrics)
      box.append(node('p', '原因 · ' + (summary.reason || '读取项目状态') + '　生成 · ' + clock(summary.generatedAt), 'subtle'))
      const pending = asObject(summary.pending)
      const list = (title, items, render) => {
        const group = node('div', null, 'supervisor-group')
        group.append(node('h4', title))
        if (!items.length) group.append(node('p', '无', 'empty-inline'))
        else for (const item of items) group.append(render(item))
        box.append(group)
      }
      list('未办', asArray(pending.tasks), item => {
        const row = node('article', null, 'supervisor-item')
        row.append(node('strong', (item.title || item.id) + ' · ' + statusLabel(item.status)))
        if (item.command) row.append(node('code', item.command, 'mono text'))
        return row
      })
      list('待你审批', asArray(pending.approvals), item => {
        const row = node('article', null, 'supervisor-item')
        row.append(node('strong', item.question || item.requestId))
        row.append(node('span', '执行 · ' + (item.runId || '未知') + '　请求 · ' + (item.requestId || '未知'), 'subtle mono'))
        if (item.options && item.options.length) row.append(node('span', '可选 · ' + item.options.join(' / '), 'subtle'))
        if (item.command) row.append(node('code', item.command, 'mono text'))
        return row
      })
      list('待验收', asArray(pending.review), item => {
        const row = node('article', null, 'supervisor-item')
        row.append(node('strong', item.title || item.id))
        if (item.reviewCommand) row.append(node('code', item.reviewCommand, 'mono text'))
        return row
      })
      list('已验收', asArray(summary.accepted), item => {
        const row = node('article', null, 'supervisor-item')
        row.append(node('strong', item.title || item.id))
        row.append(node('span', [item.summary, item.commit, clock(item.at)].filter(Boolean).join(' · '), 'subtle'))
        return row
      })
      list('错误来源', asArray(summary.errors), item => {
        const row = node('article', null, 'supervisor-item')
        row.append(node('strong', (item.message || item.status) + ' · ' + (item.source || '未知来源')))
        row.append(node('span', [item.runId, item.code, clock(item.at)].filter(Boolean).join(' · '), 'subtle mono'))
        return row
      })
      list('决策来源', asArray(summary.decisions), item => {
        const row = node('article', null, 'supervisor-item')
        row.append(node('strong', item.message || item.type))
        row.append(node('span', [item.type, item.source, clock(item.at)].filter(Boolean).join(' · '), 'subtle mono'))
        return row
      })
      const commands = asArray(summary.commands)
      const commandGroup = node('div', null, 'supervisor-group')
      commandGroup.append(node('h4', '可用 CLI 指令'))
      if (!commands.length) commandGroup.append(node('p', '无可用指令', 'empty-inline'))
      for (const item of commands) {
        const row = node('article', null, 'supervisor-item')
        const command = typeof item === 'string' ? item : item && item.command
        const label = typeof item === 'string' ? '' : item && item.label
        if (label) row.append(node('span', label, 'subtle'))
        if (command) row.append(node('code', command, 'mono text'))
        commandGroup.append(row)
      }
      box.append(commandGroup)
      if (summary.note) box.append(node('p', summary.note, 'subtle'))
      return box
    }
    const boundarySection = () => {
      const box = section('操作边界')
      box.append(node('p', '打开、刷新和回读只调用 supervisor.state，不触发模型调用。启动、停止、恢复才通过核心改变真实工单和原生会话。', 'subtle'))
      box.append(node('p', '旧会话失联或不响应时，停止仍通过核心取消对应工单；切换会启动新会话并留下转交记录。第二个窗口重复点击不会重复启动同一个请求 ID。', 'subtle'))
      return box
    }
    function draw(focus) {
      if (view.closed) return
      const wrapper = node('div', null, 'supervisor-root')
      const head = node('div', null, 'rowline')
      head.append(node('h2', '项目总控'))
      const status = node('span', view.busy ? '正在操作' : view.data ? '核心已连接' : '正在读取', 'subtle')
      head.append(status)
      wrapper.append(head)
      const controls = node('div', null, 'actions')
      controls.append(refreshButton(), button('核对交接快照', () => runAction(async () => {
        const value = await read('手动核对交接快照', true)
        if (!value.checkpoint) throw new Error('当前项目服务尚未提供交接快照')
      }), '', view.busy))
      if (view.lastReadAt) controls.append(node('span', '回读 · ' + clock(view.lastReadAt), 'subtle mono'))
      if (view.pending) controls.append(button('重试原' + OPERATION_LABELS[view.pending.action] + '请求',
        () => submit(view.pending.action,view.data), 'primary', view.busy))
      wrapper.append(controls)
      if (view.error) wrapper.append(node('p', view.error, 'problem'))
      if (view.notice) wrapper.append(node('p', view.notice, 'subtle'))
      if (!view.data) {
        wrapper.append(node('p', '正在通过 supervisor.state 读取项目状态…', 'empty-inline'))
      } else {
        const point = view.data.checkpoint
        if (point) {
          const box = section('交接快照')
          box.append(facts([
            ['采样时间', clock(point.capturedAt)],
            ['主仓分支', point.repository.branch || (point.repository.status === 'detached' ? '分离 HEAD' : '未取到')],
            ['主仓提交', point.repository.commit || '未取到'],
            ['活动执行', String(point.activeRuns.total)],
            ['事件游标', String(point.events.cursor ?? '暂无')],
            ['运行策略修订', String(point.settings.policyRevision ?? '未记录')]
          ]))
          for (const run of point.activeRuns.items) {
            box.append(node('p', [run.taskId, run.runId, run.nativeSessionId, run.worktreePath].filter(Boolean).join(' · '), 'subtle mono'))
          }
          if (point.activeRuns.omitted) box.append(node('p', '另有 ' + point.activeRuns.omitted + ' 项，详见执行记录。'))
          wrapper.append(box)
        }
        wrapper.append(currentSection(), startForm(), historySection(), summarySection(), boundarySection())
      }
      if (typeof container.replaceChildren === 'function') container.replaceChildren(wrapper)
      else {
        while (container.firstChild) container.removeChild(container.firstChild)
        container.append(wrapper)
      }
      if (focus && typeof wrapper.focus === 'function') {
        wrapper.tabIndex = -1
        wrapper.focus({preventScroll: true})
      }
    }

    if (typeof ctx.openDialog === 'function') ctx.openDialog('项目总控', [container])
    else if (isObject(ctx.container) && typeof ctx.container.append === 'function') ctx.container.append(container)
    else if (doc.body) doc.body.append(container)
    draw('first')
    // Read once when the panel opens. No timer is started here: polling must not
    // become an autonomous model trigger.
    container.ready = (async () => {
      try {
        await read('打开项目总控面板')
        draw('result')
      } catch (error) {
        view.error = safeText(error && error.message ? error.message : error, 600) || '读取总控状态失败'
        draw('error')
      }
      return view.data
    })()
    return container
  }

  const api = {
    openSupervisor,
    actionsFor,
    entryFor,
    statusLabel,
    profileText,
    newRequestId,
    safeText
  }
  root.boardSupervisor = api
})(typeof window === 'undefined' ? globalThis : window)
