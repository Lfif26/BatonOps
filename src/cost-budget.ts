const VERSION = 1 as const
const SCALE = 100_000_000
const MAX_ISSUES = 240

export const COST_BUDGET_ENFORCEMENT = Object.freeze({
  checkpoint: 'before-dispatch',
  inFlight: '费用治理只阻止后续派发。在途执行可能继续产生费用，报告到达后才计入台账；这里不声称能在阈值处硬截正在执行的 Worker。',
  attribution: '累计增量按报告到达时间落入自然日。首次报告或迟到报告可能包含此前未报告的同会话费用。',
  crossProject: '台账按项目标识隔离。同一原生会话若跨项目复用，累计金额没有逐项目拆分证据，需要由费用来源提供更细粒度归属。'
})

export interface CostBudgetSettings {
  taskLimit: number | null
  dailyLimit: number | null
  currency: string
  timezone: string
}

export const DEFAULT_COST_BUDGET_SETTINGS: Readonly<CostBudgetSettings> = Object.freeze({
  taskLimit: null,
  dailyLimit: null,
  currency: '',
  timezone: ''
})

export type CostMeasurement =
  | {kind:'reliable-cumulative'; source:string; currency:string}
  | {kind:'unmeasurable'; reason:string}
  | {kind:'unknown'; reason?:string}

export interface CostBudgetIssue {
  id: string
  code: 'unreported_usage' | 'unmeasured_configuration' | 'currency_mismatch'
    | 'cumulative_decrease' | 'source_mismatch' | 'identity_mismatch' | 'invalid_usage_report'
  severity: 'warning' | 'blocker'
  message: string
  at: string
  taskId: string | null
  runId: string | null
  source: string | null
  currency: string | null
  observedAmount: number | null
}

export interface CostRunState {
  runId: string
  taskId: string
  profileId: string
  sessionId: string | null
  measurement: CostMeasurement
  startedAt: string
  endedAt: string | null
  reportCount: number
  duplicateReports: number
  hasReliableReport: boolean
  adopted: boolean
}

export interface CostAccountState {
  key: string
  projectId: string
  source: string
  scope: 'native-session' | 'run'
  sessionId: string | null
  runId: string | null
  currency: string
  cumulativeUnits: number
  reportCount: number
  duplicateReports: number
  lastReportedAt: string
  lastRunId: string
  taskIds: string[]
}

export interface CostIncrement {
  at: string
  taskId: string
  runId: string
  accountKey: string
  currency: string
  amountUnits: number
  cumulativeAfterUnits: number
}

export interface CostBudgetState {
  version: typeof VERSION
  projectId: string
  revision: number
  settings: CostBudgetSettings
  runs: Record<string, CostRunState>
  accounts: Record<string, CostAccountState>
  increments: CostIncrement[]
  issues: CostBudgetIssue[]
  updatedAt: string
}

export interface CostBudgetBlocker {
  code: 'task_limit' | 'daily_limit' | 'profile_unmeasurable' | 'measurement_currency_mismatch'
    | 'unknown_task_usage' | 'unknown_daily_usage' | 'unconverted_task_currency'
    | 'unconverted_daily_currency' | 'unresolved_cost_issue'
  message: string
  runId?: string
  currency?: string
  amount?: number
  limit?: number
}

export interface CostBudgetCheck {
  allowed: boolean
  enabled: boolean
  blockers: CostBudgetBlocker[]
  warnings: CostBudgetBlocker[]
  taskSpent: number
  dailySpent: number
  taskLimit: number | null
  dailyLimit: number | null
  taskRemaining: number | null
  dailyRemaining: number | null
  enforcement: typeof COST_BUDGET_ENFORCEMENT
}

export interface CostBudgetTaskSummary {
  taskId: string
  currency: string
  spent: number | null
  limit: number | null
  remaining: number | null
  reached: boolean
  spendByCurrency: Record<string, number>
}

export interface CostBudgetDaySummary {
  day: string
  timezone: string
  currency: string
  spent: number | null
  limit: number | null
  remaining: number | null
  reached: boolean
  spendByCurrency: Record<string, number>
}

export interface CostBudgetCoverage {
  runs: number
  measuredRuns: number
  unreportedRuns: number
  unmeasuredRuns: number
  activeUnmeasuredRuns: number
}

export interface CostBudgetReport {
  version: typeof VERSION
  projectId: string
  revision: number
  settings: CostBudgetSettings
  enabled: boolean
  currency: string
  task: CostBudgetTaskSummary | null
  day: CostBudgetDaySummary | null
  coverage: CostBudgetCoverage
  accounts: Array<{
    key: string
    source: string
    scope: 'native-session' | 'run'
    sessionId: string | null
    runId: string | null
    currency: string
    cumulative: number
    reportCount: number
    duplicateReports: number
    lastReportedAt: string
    taskIds: string[]
  }>
  issues: CostBudgetIssue[]
  enforcement: typeof COST_BUDGET_ENFORCEMENT
}

/*
 * Core integration sequence:
 * 1. Restore CostBudgetLedger.fromJSON(store.get('costBudgetLedger')).
 * 2. Before creating a run, call checkDispatch with the adapter's trusted measurement metadata.
 * 3. Call beginRun with the new runId. For runs created before this module, use adoptExistingRun.
 * 4. On usage/cost events, call recordUsage with the worker sessionId and source-provided amount/currency.
 * 5. Persist ledger.toJSON() in the same transaction as the event, and call finishRun when the worker ends.
 * 6. Expose report() or a checked dispatch result through the board API.
 * Measurement metadata comes from the host adapter. Model prose is never evidence of cost or safety.
 */

export interface BeginCostRunInput {
  projectId: string
  runId: string
  taskId: string
  profileId: string
  sessionId?: string | null
  measurement: CostMeasurement
  startedAt?: string
  adopted?: boolean
}

export interface RecordCostUsageInput {
  projectId: string
  runId: string
  taskId?: string
  source: string
  amount: number | null
  currency: string | null
  sessionId?: string | null
  reportedAt?: string
}

export interface CostUsageRecordResult {
  accepted: boolean
  duplicate: boolean
  reason: string | null
  counted: number
  cumulative: number | null
  currency: string | null
  day: string | null
  taskSpent: number
  dailySpent: number
  taskLimitReached: boolean
  dailyLimitReached: boolean
}

function cleanText(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireText(value: unknown, name: string) {
  const text = cleanText(value)
  if (!text) throw Error('需要填写' + name)
  return text
}

function normalizeCurrency(value: unknown, required = false) {
  const currency = cleanText(value).toUpperCase()
  if (!currency && !required) return ''
  if (!/^[A-Z]{3,8}$/.test(currency)) throw Error('币种须为 3 至 8 位大写字母代码')
  return currency
}

function validTimezone(value: string) {
  if (!value) return false
  try {
    new Intl.DateTimeFormat('en-US',{timeZone:value}).format(new Date(0))
    return true
  } catch {
    return false
  }
}

function amountToUnits(value: unknown, name = '金额') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Error(name + '须为非负有限数值')
  const units = Math.round(value * SCALE)
  if (!Number.isSafeInteger(units)) throw Error(name + '超出可记录范围')
  return units
}

function limitToUnits(value: unknown, name: string) {
  if (value == null) return null
  return amountToUnits(value,name)
}

function unitsToAmount(units: number) {
  return units / SCALE
}

function timestamp(value: unknown, fallback = new Date().toISOString()) {
  if (value == null || value === '') return fallback
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(time)) throw Error('时间格式无效')
  return new Date(time).toISOString()
}

function isoNow() {
  return new Date().toISOString()
}

export function normalizeCostBudgetSettings(input: Partial<CostBudgetSettings> = {}): CostBudgetSettings {
  const taskLimit = input.taskLimit == null ? null : amountToUnits(input.taskLimit,'单工单限额') / SCALE
  const dailyLimit = input.dailyLimit == null ? null : amountToUnits(input.dailyLimit,'自然日限额') / SCALE
  const enabled = taskLimit !== null || dailyLimit !== null
  const currency = normalizeCurrency(input.currency,enabled)
  const timezone = cleanText(input.timezone)
  if (timezone && !validTimezone(timezone)) throw Error('时区须为有效的 IANA 时区')
  if (dailyLimit !== null && !timezone) throw Error('启用自然日限额需要明确时区')
  return {taskLimit,dailyLimit,currency,timezone}
}

export function costDayKey(value: string | number | Date, timezone: string) {
  if (!validTimezone(timezone)) throw Error('时区须为有效的 IANA 时区')
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.valueOf())) throw Error('时间格式无效')
  const parts = new Intl.DateTimeFormat('en-US',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'})
    .formatToParts(date)
  const pick = type => parts.find(part => part.type === type)?.value
  return [pick('year'),pick('month'),pick('day')].join('-')
}

function normalizeMeasurement(input: CostMeasurement): CostMeasurement {
  if (input?.kind === 'reliable-cumulative') {
    return {kind:'reliable-cumulative',source:requireText(input.source,'费用来源'),currency:normalizeCurrency(input.currency,true)}
  }
  if (input?.kind === 'unmeasurable') return {kind:'unmeasurable',reason:cleanText(input.reason) || '当前配置无法可靠计量费用'}
  if (input?.kind === 'unknown') return {kind:'unknown',reason:cleanText(input.reason) || '当前配置的费用计量方式未知'}
  throw Error('费用计量状态无效')
}

function accountKey(projectId: string, source: string, sessionId: string | null, runId: string) {
  return JSON.stringify([projectId,source,sessionId ? 'session' : 'run',sessionId || runId])
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class CostBudgetLedger {
  state: CostBudgetState

  constructor(projectId: string, settings: Partial<CostBudgetSettings> = {}) {
    const at = isoNow()
    this.state = {
      version: VERSION,
      projectId: requireText(projectId,'项目标识'),
      revision: 0,
      settings: normalizeCostBudgetSettings(settings),
      runs: {},
      accounts: {},
      increments: [],
      issues: [],
      updatedAt: at
    }
  }

  static fromJSON(value: unknown) {
    if (!isRecord(value) || value.version !== VERSION || !isRecord(value.settings) || !isRecord(value.runs) ||
      !isRecord(value.accounts) || !Array.isArray(value.increments) || !Array.isArray(value.issues) ||
      !Number.isSafeInteger(value.revision) || value.revision < 0) throw Error('费用预算台账格式无效')
    const ledger = new CostBudgetLedger(requireText(value.projectId,'项目标识'),value.settings)
    ledger.state = copy(value) as CostBudgetState
    return ledger
  }

  toJSON(): CostBudgetState {
    return copy(this.state)
  }

  settings(): CostBudgetSettings {
    return {...this.state.settings}
  }

  configure(input: Partial<CostBudgetSettings>, expectedRevision?: number) {
    if (expectedRevision !== undefined && expectedRevision !== this.state.revision) throw Error('费用预算已变化，请刷新后重试')
    this.state.settings = normalizeCostBudgetSettings(input)
    this.state.revision++
    this.state.updatedAt = isoNow()
    return this.settings()
  }

  beginRun(input: BeginCostRunInput): CostRunState {
    this.requireProject(input.projectId)
    const runId = requireText(input.runId,'执行 ID')
    if (this.state.runs[runId]) return copy(this.state.runs[runId])
    const at = timestamp(input.startedAt)
    const run: CostRunState = {
      runId,
      taskId: requireText(input.taskId,'工单 ID'),
      profileId: requireText(input.profileId,'执行配置 ID'),
      sessionId: cleanText(input.sessionId) || null,
      measurement: normalizeMeasurement(input.measurement),
      startedAt: at,
      endedAt: null,
      reportCount: 0,
      duplicateReports: 0,
      hasReliableReport: false,
      adopted: input.adopted === true
    }
    this.state.runs[runId] = run
    this.state.updatedAt = at
    if (run.measurement.kind !== 'reliable-cumulative') {
      this.addIssue({
        id:'measurement:'+runId,
        code:'unmeasured_configuration',
        severity:'warning',
        message:run.measurement.kind === 'unmeasurable' ? run.measurement.reason : (run.measurement.reason || '费用计量方式未知'),
        at,
        taskId:run.taskId,
        runId,
        source:null,
        currency:null,
        observedAmount:null
      })
    }
    return copy(run)
  }

  adoptExistingRun(input: Omit<BeginCostRunInput,'measurement'> & {endedAt?:string|null; reason?:string}) {
    const {endedAt,reason,...begin}=input
    const run = this.beginRun({...begin,adopted:true,measurement:{kind:'unknown',reason:reason || '历史执行未纳入费用台账'}})
    if (endedAt) this.finishRun(input.projectId,run.runId,endedAt)
    return this.state.runs[run.runId]
  }

  finishRun(projectId: string, runId: string, at?: string) {
    this.requireProject(projectId)
    const run = this.state.runs[requireText(runId,'执行 ID')]
    if (!run) throw Error('费用台账中没有这次执行')
    if (run.endedAt) return copy(run)
    run.endedAt = timestamp(at)
    this.state.updatedAt = run.endedAt
    if (run.measurement.kind === 'reliable-cumulative' && !run.hasReliableReport) {
      this.addIssue({
        id:'unreported:'+run.runId,
        code:'unreported_usage',
        severity:'warning',
        message:'这次执行没有收到可核对的累计费用报告，已有用量未知',
        at:run.endedAt,
        taskId:run.taskId,
        runId:run.runId,
        source:run.measurement.source,
        currency:run.measurement.currency,
        observedAmount:null
      })
    }
    return copy(run)
  }

  recordUsage(input: RecordCostUsageInput): CostUsageRecordResult {
    this.requireProject(input.projectId)
    const runId = requireText(input.runId,'执行 ID')
    const run = this.state.runs[runId]
    if (!run) throw Error('记录费用前必须先登记执行')
    if (input.taskId && input.taskId !== run.taskId) throw Error('费用报告与执行所属工单不一致')
    const at = timestamp(input.reportedAt)
    const resultBase = {
      counted:0,
      taskSpent:this.spendForTask(run.taskId).total,
      dailySpent:this.currentDaySpend(at).total,
      taskLimitReached:this.taskLimitReached(run.taskId),
      dailyLimitReached:this.dailyLimitReached(at)
    }
    const source = cleanText(input.source)
    const currency = normalizeCurrency(input.currency)
    let amountUnits: number
    try {
      if (!source) throw Error('费用报告缺少来源')
      if (!currency) throw Error('费用报告缺少明确币种')
      amountUnits = amountToUnits(input.amount,'费用报告金额')
    } catch (error) {
      const message = String((error as Error).message || error)
      this.addInvalidUsageIssue(run,at,source,currency,input.amount,message)
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:null,currency:currency || null,
        day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }

    if (run.measurement.kind !== 'reliable-cumulative') {
      const message = '这次执行没有登记为可靠累计费用来源'
      this.addInvalidUsageIssue(run,at,source,currency,input.amount,message)
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:null,currency,
        day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }
    if (source !== run.measurement.source || currency !== run.measurement.currency) {
      const message = '费用报告来源或币种与这次执行的可靠累计来源不一致'
      this.addIssue({
        id:'source-currency:'+run.runId+':'+source+':'+currency,
        code: source !== run.measurement.source ? 'source_mismatch' : 'currency_mismatch',
        severity:'blocker',
        message,
        at,
        taskId:run.taskId,
        runId:run.runId,
        source:source || null,
        currency:currency || null,
        observedAmount:unitsToAmount(amountUnits)
      })
      run.reportCount++
      run.hasReliableReport = true
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:null,currency,
        day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }

    const providedSession = cleanText(input.sessionId)
    if (providedSession && run.sessionId && providedSession !== run.sessionId) {
      const message = '同一次执行上报了不同的原生会话 ID，不能把两段累计费用相加'
      this.addIssue({
        id:'run-session:'+run.runId+':'+providedSession,
        code:'identity_mismatch',
        severity:'blocker',
        message,
        at,
        taskId:run.taskId,
        runId:run.runId,
        source,
        currency,
        observedAmount:unitsToAmount(amountUnits)
      })
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:null,currency,
        day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }
    const sessionId = providedSession || run.sessionId
    const otherSource = sessionId && Object.values(this.state.accounts).find(account => account.sessionId === sessionId
      && account.source !== source)
    if (otherSource) {
      const message = '同一原生会话已有 '+otherSource.source+' 费用来源，不能再并列累加 '+source+' 报告'
      this.addIssue({
        id:'source-session:'+sessionId+':'+source,
        code:'source_mismatch',
        severity:'blocker',
        message,
        at,
        taskId:run.taskId,
        runId:run.runId,
        source,
        currency,
        observedAmount:unitsToAmount(amountUnits)
      })
      run.reportCount++
      run.hasReliableReport = true
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:null,currency,
        day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }
    const runScopedKey = accountKey(this.state.projectId,source,null,run.runId)
    const sessionScopedKey = sessionId ? accountKey(this.state.projectId,source,sessionId,run.runId) : null
    if (sessionScopedKey && this.state.accounts[runScopedKey]) {
      if (this.state.accounts[sessionScopedKey]) {
        const message = '这次执行同时出现了按执行和按原生会话累计的两份费用来源，无法判断是否重复'
        this.addIssue({
          id:'identity:'+run.runId+':'+source,
          code:'identity_mismatch',
          severity:'blocker',
          message,
          at,
          taskId:run.taskId,
          runId:run.runId,
          source,
          currency,
          observedAmount:unitsToAmount(amountUnits)
        })
        return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:null,currency,
          day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
      }
      const moved = this.state.accounts[runScopedKey]
      moved.key = sessionScopedKey
      moved.scope = 'native-session'
      moved.sessionId = sessionId
      moved.runId = null
      this.state.accounts[sessionScopedKey] = moved
      delete this.state.accounts[runScopedKey]
      for (const increment of this.state.increments) {
        if (increment.accountKey === runScopedKey) increment.accountKey = sessionScopedKey
      }
    }
    const key = sessionScopedKey || runScopedKey
    let account = this.state.accounts[key]
    if (!account) {
      account = {
        key,
        projectId:this.state.projectId,
        source,
        scope:sessionId ? 'native-session' : 'run',
        sessionId,
        runId:sessionId ? null : run.runId,
        currency,
        cumulativeUnits:0,
        reportCount:0,
        duplicateReports:0,
        lastReportedAt:at,
        lastRunId:run.runId,
        taskIds:[run.taskId]
      }
      this.state.accounts[key] = account
    }
    run.reportCount++
    run.hasReliableReport = true
    run.sessionId ??= sessionId
    account.reportCount++
    account.lastReportedAt = at
    account.lastRunId = run.runId
    if (!account.taskIds.includes(run.taskId)) account.taskIds.push(run.taskId)

    if (currency !== account.currency) {
      const message = '同一费用来源已按 '+account.currency+' 累计，不能把 '+currency+' 报告直接相加'
      this.addIssue({
        id:'account-currency:'+key+':'+currency,
        code:'currency_mismatch',
        severity:'blocker',
        message,
        at,
        taskId:run.taskId,
        runId:run.runId,
        source,
        currency,
        observedAmount:unitsToAmount(amountUnits)
      })
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:unitsToAmount(account.cumulativeUnits),
        currency,day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }
    this.removeIssue('unreported:'+run.runId)
    if (amountUnits < account.cumulativeUnits) {
      const message = '累计费用比上次低，未倒扣台账；请核对来源是否重置了计费周期'
      this.addIssue({
        id:'decrease:'+key+':'+amountUnits,
        code:'cumulative_decrease',
        severity:'blocker',
        message,
        at,
        taskId:run.taskId,
        runId:run.runId,
        source,
        currency,
        observedAmount:unitsToAmount(amountUnits)
      })
      return {accepted:false,duplicate:false,reason:message,counted:0,cumulative:unitsToAmount(account.cumulativeUnits),
        currency,day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }
    if (amountUnits === account.cumulativeUnits) {
      account.duplicateReports++
      run.duplicateReports++
      this.state.updatedAt = at
      return {accepted:true,duplicate:true,reason:null,counted:0,cumulative:unitsToAmount(account.cumulativeUnits),
        currency,day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,...resultBase}
    }

    const delta = amountUnits - account.cumulativeUnits
    account.cumulativeUnits = amountUnits
    this.state.increments.push({at,taskId:run.taskId,runId:run.runId,accountKey:key,currency,
      amountUnits:delta,cumulativeAfterUnits:amountUnits})
    this.state.updatedAt = at
    const taskSpent = this.spendForTask(run.taskId).total
    const dailySpent = this.currentDaySpend(at).total
    return {accepted:true,duplicate:false,reason:null,counted:unitsToAmount(delta),cumulative:unitsToAmount(amountUnits),
      currency,day:this.state.settings.timezone ? costDayKey(at,this.state.settings.timezone) : null,
      taskSpent,dailySpent,taskLimitReached:this.taskLimitReached(run.taskId),dailyLimitReached:this.dailyLimitReached(at)}
  }

  checkDispatch(input: {taskId:string;profileId:string;measurement:CostMeasurement;at?:string}): CostBudgetCheck {
    const at = timestamp(input.at)
    const taskId = requireText(input.taskId,'工单 ID')
    const settings = this.state.settings
    const enabled = settings.taskLimit !== null || settings.dailyLimit !== null
    const blockers: CostBudgetBlocker[] = []
    const warnings: CostBudgetBlocker[] = []
    const taskSpend = this.spendForTask(taskId)
    const daySpend = this.currentDaySpend(at)
    const taskSpent = taskSpend.total
    const dailySpent = daySpend.total
    if (!enabled) {
      return {allowed:true,enabled:false,blockers,warnings,taskSpent,dailySpent,taskLimit:null,dailyLimit:null,
        taskRemaining:null,dailyRemaining:null,enforcement:COST_BUDGET_ENFORCEMENT}
    }

    const measurement = normalizeMeasurement(input.measurement)
    if (measurement.kind !== 'reliable-cumulative') {
      blockers.push({code:'profile_unmeasurable',message:measurement.kind === 'unmeasurable' ? measurement.reason : (measurement.reason || '当前执行配置无法可靠计量费用')})
    } else if (measurement.currency !== settings.currency) {
      blockers.push({code:'measurement_currency_mismatch',currency:measurement.currency,
        message:'当前配置按 '+measurement.currency+' 上报，项目限额使用 '+settings.currency+'，不能直接比较'})
    }

    const allRuns = Object.values(this.state.runs)
    const taskRuns = allRuns.filter(run => run.taskId === taskId)
    const unknownTaskRuns = taskRuns.filter(run => !run.hasReliableReport && run.measurement.kind === 'reliable-cumulative')
    const unmeasuredTaskRuns = taskRuns.filter(run => run.measurement.kind !== 'reliable-cumulative')
    if (settings.taskLimit !== null) {
      const unknown = [...unknownTaskRuns,...unmeasuredTaskRuns]
      if (unknown.length) blockers.push({code:'unknown_task_usage',runId:unknown[0].runId,
        message:'这张工单已有 '+unknown.length+' 次执行没有可靠费用证据，单工单累计金额不完整'})
      for (const currency of Object.keys(taskSpend.byCurrency)) {
        if (currency !== settings.currency && taskSpend.byCurrency[currency] > 0)
          blockers.push({code:'unconverted_task_currency',currency,amount:taskSpend.byCurrency[currency],
            message:'这张工单已有 '+currency+' 费用，不能未换算就套用 '+settings.currency+' 限额'})
      }
      if (taskSpent >= Number(settings.taskLimit))
        blockers.push({code:'task_limit',amount:taskSpent,limit:settings.taskLimit,
          message:'单工单累计已达 '+taskSpent+' '+settings.currency+'，禁止后续派发'})
    }

    if (settings.dailyLimit !== null) {
      const today = costDayKey(at,settings.timezone)
      const unknownToday = allRuns.filter(run => (!run.hasReliableReport || run.measurement.kind !== 'reliable-cumulative')
        && this.runOverlapsDay(run,today,settings.timezone,at))
      if (unknownToday.length) blockers.push({code:'unknown_daily_usage',runId:unknownToday[0].runId,
        message:'本自然日有 '+unknownToday.length+' 次执行没有可靠费用证据，项目当日累计金额不完整'})
      for (const currency of Object.keys(daySpend.byCurrency)) {
        if (currency !== settings.currency && daySpend.byCurrency[currency] > 0)
          blockers.push({code:'unconverted_daily_currency',currency,amount:daySpend.byCurrency[currency],
            message:'本自然日已有 '+currency+' 费用，不能未换算就套用 '+settings.currency+' 限额'})
      }
      if (dailySpent >= Number(settings.dailyLimit))
        blockers.push({code:'daily_limit',amount:dailySpent,limit:settings.dailyLimit,
          message:'项目本自然日累计已达 '+dailySpent+' '+settings.currency+'，禁止后续派发'})
    }

    const unresolved = new Map<string,CostBudgetIssue>()
    if (settings.taskLimit !== null) {
      for (const issue of this.state.issues.filter(issue => issue.severity === 'blocker' && issue.taskId === taskId))
        unresolved.set(issue.id,issue)
    }
    if (settings.dailyLimit !== null) {
      for (const issue of this.state.issues.filter(issue => issue.severity === 'blocker'
        && costDayKey(issue.at,settings.timezone) === costDayKey(at,settings.timezone)))
        unresolved.set(issue.id,issue)
    }
    for (const issue of [...unresolved.values()].slice(-12))
      blockers.push({code:'unresolved_cost_issue',runId:issue.runId || undefined,currency:issue.currency || undefined,
        message:issue.message})

    return {
      allowed:blockers.length === 0,
      enabled:true,
      blockers,
      warnings,
      taskSpent,
      dailySpent,
      taskLimit:settings.taskLimit,
      dailyLimit:settings.dailyLimit,
      taskRemaining:settings.taskLimit === null ? null : Math.max(0,settings.taskLimit-taskSpent),
      dailyRemaining:settings.dailyLimit === null ? null : Math.max(0,settings.dailyLimit-dailySpent),
      enforcement:COST_BUDGET_ENFORCEMENT
    }
  }

  report(input: {taskId?:string;at?:string} = {}): CostBudgetReport {
    const at = timestamp(input.at)
    const settings = {...this.state.settings}
    const runs = Object.values(this.state.runs)
    const measuredRuns = runs.filter(run => run.hasReliableReport).length
    const unreportedRuns = runs.filter(run => run.measurement.kind === 'reliable-cumulative' && !run.hasReliableReport).length
    const unmeasuredRuns = runs.filter(run => run.measurement.kind !== 'reliable-cumulative').length
    const activeUnmeasuredRuns = runs.filter(run => run.measurement.kind !== 'reliable-cumulative' && !run.endedAt).length
    const taskId = cleanText(input.taskId)
    let task: CostBudgetTaskSummary | null = null
    if (taskId) {
      const spend = this.spendForTask(taskId)
      task = {taskId,currency:settings.currency,spent:settings.currency ? spend.total : null,limit:settings.taskLimit,
        remaining:settings.taskLimit === null ? null : Math.max(0,settings.taskLimit-spend.total),
        reached:settings.taskLimit !== null && spend.total >= settings.taskLimit,
        spendByCurrency:spend.byCurrency}
    }
    let day: CostBudgetDaySummary | null = null
    if (settings.timezone) {
      const key = costDayKey(at,settings.timezone)
      const spend = this.spendForDay(key)
      day = {day:key,timezone:settings.timezone,currency:settings.currency,spent:settings.currency ? spend.total : null,limit:settings.dailyLimit,
        remaining:settings.dailyLimit === null ? null : Math.max(0,settings.dailyLimit-spend.total),
        reached:settings.dailyLimit !== null && spend.total >= settings.dailyLimit,
        spendByCurrency:spend.byCurrency}
    }
    return {
      version:VERSION,
      projectId:this.state.projectId,
      revision:this.state.revision,
      settings,
      enabled:settings.taskLimit !== null || settings.dailyLimit !== null,
      currency:settings.currency,
      task,
      day,
      coverage:{runs:runs.length,measuredRuns,unreportedRuns,unmeasuredRuns,activeUnmeasuredRuns},
      accounts:Object.values(this.state.accounts).map(account => ({
        key:account.key,source:account.source,scope:account.scope,sessionId:account.sessionId,runId:account.runId,
        currency:account.currency,cumulative:unitsToAmount(account.cumulativeUnits),reportCount:account.reportCount,
        duplicateReports:account.duplicateReports,lastReportedAt:account.lastReportedAt,taskIds:[...account.taskIds]
      })),
      issues:copy(this.state.issues),
      enforcement:COST_BUDGET_ENFORCEMENT
    }
  }

  private requireProject(projectId: string) {
    if (requireText(projectId,'项目标识') !== this.state.projectId) throw Error('费用报告不属于当前项目')
  }

  private addInvalidUsageIssue(run: CostRunState, at: string, source: string, currency: string,
    amount: unknown, message: string) {
    this.addIssue({
      id:'invalid-report:'+run.runId+':'+at+':'+message,
      code:'invalid_usage_report',
      severity:'blocker',
      message,
      at,
      taskId:run.taskId,
      runId:run.runId,
      source:source || null,
      currency:currency || null,
      observedAmount:typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : null
    })
  }

  private addIssue(issue: CostBudgetIssue) {
    const previous = this.state.issues.find(item => item.id === issue.id)
    if (previous) Object.assign(previous,issue)
    else this.state.issues.push(issue)
    if (this.state.issues.length > MAX_ISSUES) this.state.issues.splice(0,this.state.issues.length - MAX_ISSUES)
  }

  private removeIssue(id: string) {
    const index = this.state.issues.findIndex(item => item.id === id)
    if (index >= 0) this.state.issues.splice(index,1)
  }

  private spendForTask(taskId: string) {
    return this.sumIncrements(this.state.increments.filter(item => item.taskId === taskId))
  }

  private spendForDay(day: string) {
    const timezone = this.state.settings.timezone
    if (!timezone) return this.sumIncrements([])
    return this.sumIncrements(this.state.increments.filter(item => costDayKey(item.at,timezone) === day))
  }

  private currentDaySpend(at: string) {
    const timezone = this.state.settings.timezone
    return timezone ? this.spendForDay(costDayKey(at,timezone)) : this.sumIncrements([])
  }

  private sumIncrements(items: CostIncrement[]) {
    const units: Record<string,number> = {}
    for (const item of items) units[item.currency] = (units[item.currency] || 0) + item.amountUnits
    const byCurrency = Object.fromEntries(Object.entries(units).map(([currency,value]) => [currency,unitsToAmount(value)]))
    return {total:byCurrency[this.state.settings.currency] || 0,byCurrency}
  }

  private taskLimitReached(taskId: string) {
    const limit = this.state.settings.taskLimit
    return limit !== null && this.spendForTask(taskId).total >= limit
  }

  private dailyLimitReached(at: string) {
    const limit = this.state.settings.dailyLimit
    return limit !== null && this.currentDaySpend(at).total >= limit
  }

  private runOverlapsDay(run: CostRunState, day: string, timezone: string, at: string) {
    const start = costDayKey(run.startedAt,timezone)
    const end = costDayKey(run.endedAt || at,timezone)
    return start <= day && day <= end
  }

}
