// These project operations are exposed to the desktop renderer. The core validates
// revisions, known profiles and project paths again before making a change.
const fields = new Map(Object.entries({
  'module.save':'id enabled profileId prompt trigger events customEvents expectedRevision',
  'docs.list':'','docs.read':'path','docs.request':'requestId','docs.settings':'style template expectedRevision',
  'profiles.state':'','presets.state':'','role.save':'id title prompt preset profileId expectedRevision',
  'presets.save':'sourceProfileId id name expectedRevision','profile.adoptGlobal':'presetId expectedRevision id name',
  'routing.save':'rules prompt defaultProfileId expectedRevision','routing.recommend':'title prompt roleId',
  'profile.save':'id name adapter model effort permissionMode approvalsReviewer acpMode timeoutMs maxConcurrency roleId workdir isolation expectedRevision',
  'task.details':'id','task.update':'id expectedRevision title prompt acceptance priority parentId profileId dependencies workflow',
  'task.verify':'id revision summary passed expectedRunId expectedRevision','quota.claim':'id',
  'advisor.state':'id','advisor.create':'question files target requestId','advisor.answer':'id text expectedRevision requestId',
  'worktree.inventory':'',
  'quality.preflight':'id',
  'watchdog.state':'taskId runId limit includeTerminal',
  'policy.save':'expectedRevision manualAcceptance strictSupervisorBinding autoDispatch autoRetry autoMerge autoQualityReview monitorQuota quotaIntervalMs lowQuotaPercent drainTimeoutMs maxRepairRounds harnessLimits isolation',
  'task.pause':'id expectedRevision expectedRunId','supervisor.state':'reason checkpoint','supervisor.open':'historyId targetKey',
  'supervisor.start':'profileId prompt reason requestId expectedSessionId expectedTaskId expectedRunId expectedBindingRevision expectedControlRevision',
  'supervisor.stop':'requestId expectedSessionId expectedTaskId expectedRunId expectedBindingRevision expectedControlRevision',
  'supervisor.resume':'requestId expectedSessionId expectedTaskId expectedRunId expectedBindingRevision expectedControlRevision',
  'task.handoffPreview':'id fromRunId note','task.handoff':'id fromRunId profileId mode note expectedRevision requestId',
  'task.handoffCancel':'transitionId','workflow.view':'id','workflow.retry':'id stepId expectedRevision',
  'assurance.state':'id','assurance.request':'id mode requestId expectedRevision repairOverride operationContract scopeNote',
  'assurance.retry':'id requestId expectedRevision repairOverride profileId',
  'cost.budget.state':'taskId','cost.budget.save':'taskLimit dailyLimit currency timezone expectedRevision',
  'supervisor.wake.state':'','supervisor.wake.save':'enabled delayMs maxWaitMs maxEvents minIntervalMs expectedRevision'
}))

export function checkedRevision(name, value) {
  if (name === 'expectedBindingRevision' && value === null) return value
  if (!Number.isSafeInteger(value) || value < 0) throw Error('请填写有效的 ' + name)
  return value
}

export function checkedOperationId(value) {
  const id=checkedTarget('requestId',value)
  if (id.length > 160) throw Error('操作 ID 无效')
  return id
}

export function checkedTarget(name, value, nullable = false) {
  if (nullable && value === null) return value
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f]/.test(value)) throw Error('请填写有效的 ' + name)
  return value
}

const projectionFields = {recentEventLimit:integer(1,500), previewLimit:integer(64,16384)}
const nonNegative = integer(0,Number.MAX_SAFE_INTEGER)
const safeFingerprints = value => safeRecord(value,safeString)
const safeRevisions = value => safeRecord(value,nonNegative)
const safeTextList = value => safeList(value,safeString)
const safeSeqList = value => safeList(value,nonNegative)
// Mirrors SnapshotCursor in src/snapshot-summary.ts. Every optional field a real
// Core sends must survive this whitelist; unknown and prototype keys stay out.
const cursorFields = {epoch:safeString,seq:nonNegative,
  taskRevisions:safeRevisions,
  runFingerprints:safeFingerprints,taskFingerprints:safeFingerprints,recentEventFingerprints:safeFingerprints,
  taskOrder:safeTextList,runOrder:safeTextList,recentEventOrder:safeSeqList,
  metaFingerprint:safeString,countsFingerprint:safeString,requestsFingerprint:safeString}
const viewReads = new Map([
  ['snapshot.summary', projectionFields],
  ['snapshot.delta', {...projectionFields,cursor:value=>checkedFields(value,cursorFields,['epoch','seq'])}],
  ['snapshot.taskDetail', {id:safeString,beforeSeq:nonNegative,afterSeq:nonNegative,limit:integer(1,200),previewLimit:projectionFields.previewLimit}],
  ['architecture.business', {forceRefresh:value=>typeof value==='boolean'}],
  ['milestones.state', {}],
  ['operation.status', {requestId:value=>safeString(value)&&value.length<=160}],
])
const required = new Map([['snapshot.delta',['cursor']],['snapshot.taskDetail',['id']],['operation.status',['requestId']]])

export const isViewRead = method => viewReads.has(method)

function integer(min,max) {
  return value => Number.isSafeInteger(value) && value >= min && value <= max
}
function safeString(value) {
  return typeof value==='string' && value.trim() &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value) && !['__proto__','constructor','prototype'].includes(value.trim())
}
function safeRecord(value,check) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value))) return false
  return Reflect.ownKeys(value).every(key => {
    const field = Object.getOwnPropertyDescriptor(value,key)
    return typeof key === 'string' && safeString(key) && Object.hasOwn(field,'value') && check(field.value)
  })
}
function safeList(value,check) {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return false
  for (let index = 0; index < value.length; index++) {
    const field = Object.getOwnPropertyDescriptor(value,String(index))
    if (!field || !Object.hasOwn(field,'value') || !check(field.value)) return false
  }
  return true
}
function checkedFields(params,fields,required = []) {
  if (!params || typeof params !== 'object' ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(params))) throw Error('无效的只读操作参数')
  const result = {}
  for (const key of Reflect.ownKeys(params)) {
    const field = Object.getOwnPropertyDescriptor(params,key)
    if (!Object.hasOwn(fields,key) || !Object.hasOwn(field,'value')) throw Error('无效的只读操作字段')
    const value = field.value
    const checked = fields[key](value)
    if (key === 'cursor') {result[key] = checked;continue}
    if (!checked) throw Error('无效的只读操作参数 '+key)
    result[key] = value
  }
  for (const key of required) if (!Object.hasOwn(result,key)) throw Error('缺少只读操作参数 '+key)
  return result
}

export function projectCommand(method,params) {
  if(method === 'worktree.cleanup.plan')
    return checkedFields(params,{offset:nonNegative,limit:integer(1,200)})
  if(method === 'worktree.cleanup.execute') {
    const seen = new Set()
    const receipts = list => Array.isArray(list) && list.length >= 1 && list.length <= 200 && safeList(list, item => {
      const {id} = checkedFields(item,{id:v=>typeof v==='string' && /^wt-[0-9a-f]{64}$/.test(v),
        fingerprint:v=>typeof v==='string' && /^[0-9a-f]{64}$/.test(v)},['id','fingerprint'])
      if(seen.has(id)) return false
      seen.add(id)
      return true
    })
    return checkedFields(params,{confirmations:receipts,dryRun:v=>typeof v==='boolean'},['confirmations'])
  }
  if(isViewRead(method)) return checkedFields(params,viewReads.get(method),required.get(method))
  if(!fields.has(method)) return undefined
  const result={}
  for(const name of fields.get(method).split(' ').filter(Boolean)) {
    if(!Object.hasOwn(params,name)) continue
    const value=params[name]
    if(name==='enabled' && typeof value!=='boolean') throw Error('模块开关无效')
    if(name==='acpMode' && !['auto','ask',''].includes(value)) throw Error('不支持的 ACP 审批模式（acpMode）')
    if(method==='policy.save' && ['manualAcceptance','strictSupervisorBinding'].includes(name) && typeof value!=='boolean')
      throw Error(name+' 必须为布尔值')
    if(name==='limit' && !Number.isSafeInteger(value)) throw Error('Watchdog 条目上限须为整数')
    if(name==='includeTerminal' && typeof value!=='boolean') throw Error('Watchdog 终态过滤值无效')
    if(['expectedBindingRevision','expectedControlRevision'].includes(name)) checkedRevision(name,value)
    if(['expectedRunId','expectedTaskId','expectedSessionId','historyId','targetKey','requestId'].includes(name) && method.startsWith('supervisor.'))
      checkedTarget(name,value,name.startsWith('expected'))
    if(name==='expectedRunId' && method.startsWith('task.')) checkedTarget(name,value,true)
    if(['expectedRevision','timeoutMs','maxConcurrency','priority'].includes(name) && !Number.isSafeInteger(value)) throw Error('需要整数 '+name)
    if(['events','customEvents','dependencies','workflow','rules','files'].includes(name) && !Array.isArray(value)) throw Error('需要列表 '+name)
    if(name==='scopeNote' && (typeof value!=='string' || /[\x00-\x1f\x7f-\x9f]/.test(value))) throw Error('scopeNote 必须是不含控制字符的字符串')
    if(name==='repairOverride' && (!value || typeof value!=='object' || Array.isArray(value))) throw Error('返工放行参数无效')
    if(method==='assurance.request'&&name==='requestId') checkedOperationId(value)
    if(name==='operationContract'&&(value!==1 || !Object.hasOwn(result,'requestId'))) throw Error('缺少有效操作 ID')
    result[name]=value
  }
  return result
}
