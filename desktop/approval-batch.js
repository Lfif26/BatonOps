'use strict'

;(function (root) {
  const rejectionChoices = new Set(['rejected', 'decline'])
  const oneTimeChoices = new Set(['allowed-once', 'accept'])

  function text(value) {
    return typeof value === 'string' ? value : ''
  }

  function choices(req) {
    const values = Array.isArray(req?.decisions) && req.decisions.length ? req.decisions : req?.options
    return Array.isArray(values) ? values.filter(value => typeof value === 'string' && value) : []
  }

  function field(req, key) {
    return text(req?.request?.[key] ?? req?.[key])
  }

  function requestView(req, runCwd = '') {
    return {
      question: text(req?.question),
      choices: choices(req),
      tool: field(req, 'tool'),
      command: field(req, 'command'),
      path: field(req, 'path'),
      reason: field(req, 'reason'),
      cwd: field(req, 'cwd') || text(runCwd),
      preview: field(req, 'preview')
    }
  }

  function fingerprint(req, runCwd = '') {
    return JSON.stringify(requestView(req, runCwd))
  }

  function keyFor(runId, requestId) {
    return JSON.stringify([String(runId), String(requestId)])
  }

  function isApprovalRequest(req) {
    return req?.approval === true || choices(req).some(value => rejectionChoices.has(value) || oneTimeChoices.has(value))
  }

  function rejectionValue(req) {
    const values = choices(req)
    return values.find(value => value === 'rejected') || values.find(value => value === 'decline') || null
  }

  function oneTimeValue(req) {
    const values = choices(req)
    return values.find(value => value === 'allowed-once') || values.find(value => value === 'accept') || null
  }

  function availability(item, action = 'reject') {
    if (!item) return {enabled:false, reason:'请求不存在'}
    if (item.state) return {enabled:false, reason:String(item.state)}
    if (!isApprovalRequest(item.req)) return {enabled:false, reason:'这不是工具审批请求'}
    if (action === 'allow') {
      if (item.run?.profile?.permissionMode === 'read-only') return {enabled:false, reason:'只读执行无法允许此次操作'}
      const value = oneTimeValue(item.req)
      return value ? {enabled:true, value} : {enabled:false, reason:'这条请求没有明确的一次性许可选项'}
    }
    const value = rejectionValue(item.req)
    return value ? {enabled:true, value} : {enabled:false, reason:'这条请求没有明确的拒绝选项'}
  }

  function capture(item, action = null) {
    if (!item?.run?.id || item.id == null) throw Error('请求缺少执行或请求编号')
    const state = action ? availability(item, action) : {enabled:true, value:null}
    if (!state.enabled) throw Error(state.reason)
    return {
      key: keyFor(item.run.id, item.id),
      taskId: item.task?.id ?? item.run.taskId,
      taskTitle: item.task?.title ?? item.task?.id ?? item.run.taskId,
      runId: String(item.run.id),
      requestId: String(item.id),
      question: text(item.req?.question),
      fingerprint: fingerprint(item.req,item.run?.cwd),
      action,
      value: state.value
    }
  }

  function sameRequest(entry, item) {
    if (!entry || !item?.run?.id || item.id == null) return false
    if (String(item.run.id) !== entry.runId || String(item.id) !== entry.requestId) return false
    if (fingerprint(item.req,item.run?.cwd) !== entry.fingerprint) return false
    return !entry.value || choices(item.req).includes(entry.value)
  }

  function classifyFailure(message) {
    if (/已处理|已失效|无法处理/.test(message)) return 'handled'
    if (/离线|失效/.test(message)) return 'expired'
    return 'failed'
  }

  async function executeRejections(entries, {current, answer, onResult}) {
    const results = []
    for (const entry of Array.isArray(entries) ? entries : []) {
      let result
      try {
        const items = await current()
        const live = (Array.isArray(items) ? items : []).find(item => keyFor(item.run.id, item.id) === entry.key)
        if (!live) {
          result = {status:'handled', message:'已由其他窗口处理或已失效'}
        } else if (!sameRequest(entry, live)) {
          result = {status:'changed', message:'编号对应的命令、路径或选项已变化，未答复'}
        } else if (live.state) {
          result = {status:/失效|离线|未确认/.test(live.state) ? 'expired' : 'unavailable', message:String(live.state)}
        } else {
          await answer({id:entry.runId, requestId:entry.requestId, value:entry.value})
          result = {status:'answered', message:'已拒绝'}
        }
      } catch (error) {
        const message = String(error?.message || '未知错误')
        result = {status:classifyFailure(message), message}
      }
      const completed = {
        ...entry,
        ...result,
        at: Date.now()
      }
      results.push(completed)
      onResult?.(completed)
    }
    return results
  }

  function batchAllowState() {
    return {
      available:false,
      reason:'当前宿主未提供结构化的工作区内同类工具、无提权与无外部网络证据，批量放行不可用'
    }
  }

  root.boardApprovalBatch = {
    availability,
    batchAllowState,
    capture,
    choices,
    executeRejections,
    fingerprint,
    isApprovalRequest,
    keyFor,
    oneTimeValue,
    rejectionValue,
    requestView,
    sameRequest
  }
})(typeof window === 'undefined' ? globalThis : window)
