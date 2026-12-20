import test from 'node:test'
import assert from 'node:assert/strict'
import {
  COST_BUDGET_ENFORCEMENT,
  CostBudgetLedger,
  costDayKey,
  normalizeCostBudgetSettings,
  type CostMeasurement
} from '../src/cost-budget.ts'

const projectId = 'project-fixture'
const at = '2026-01-01T08:00:00.000Z'
const reliable = (currency = 'CNY'): CostMeasurement => ({kind:'reliable-cumulative',source:'dsh-cost-meter',currency})

function begin(ledger: CostBudgetLedger, options: {
  runId:string; taskId?:string; sessionId?:string|null; measurement?:CostMeasurement; startedAt?:string
}) {
  return ledger.beginRun({projectId,...options,taskId:options.taskId ?? 'T-1',profileId:'dsh',
    sessionId:options.sessionId === undefined ? 'S-1' : options.sessionId,
    measurement:options.measurement ?? reliable(),startedAt:options.startedAt ?? at})
}

function usage(ledger: CostBudgetLedger, runId: string, amount: number | null, options: {
  taskId?:string; currency?:string|null; source?:string; at?:string; sessionId?:string
} = {}) {
  return ledger.recordUsage({projectId,runId,taskId:options.taskId ?? 'T-1',source:options.source ?? 'dsh-cost-meter',
    amount,currency:options.currency === undefined ? 'CNY' : options.currency,
    reportedAt:options.at ?? at,sessionId:options.sessionId})
}

test('费用预算默认不限制，启用限额时要求明确币种和自然日时区', () => {
  assert.deepEqual(normalizeCostBudgetSettings(),{taskLimit:null,dailyLimit:null,currency:'',timezone:''})
  assert.deepEqual(normalizeCostBudgetSettings({taskLimit:5,currency:'cny'}),
    {taskLimit:5,dailyLimit:null,currency:'CNY',timezone:''})
  assert.throws(() => normalizeCostBudgetSettings({taskLimit:5}),/币种/)
  assert.throws(() => normalizeCostBudgetSettings({dailyLimit:5,currency:'CNY'}),/时区/)
  assert.throws(() => normalizeCostBudgetSettings({dailyLimit:5,currency:'CNY',timezone:'Mars/Olympus'}),/IANA/)
  assert.throws(() => normalizeCostBudgetSettings({taskLimit:-1,currency:'CNY'}),/非负/)

  const ledger = new CostBudgetLedger(projectId)
  assert.equal(ledger.report().enabled,false)
  assert.equal(ledger.report({taskId:'T-1',at}).task?.spent,null)
  ledger.configure({taskLimit:5,currency:'CNY'})
  assert.equal(ledger.report().revision,1)
  assert.throws(() => ledger.configure({taskLimit:6,currency:'CNY'},0),/刷新/)
})

test('同一原生会话的累计费用按高水位计入，恢复执行和重复上报不重复计费', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:5,currency:'CNY'})
  begin(ledger,{runId:'R-1'})
  assert.equal(ledger.checkDispatch({taskId:'T-2',profileId:'dsh',measurement:reliable(),at}).allowed,true)

  const first = usage(ledger,'R-1',2)
  assert.equal(first.accepted,true)
  assert.equal(first.counted,2)
  assert.equal(first.taskSpent,2)
  const duplicate = usage(ledger,'R-1',2)
  assert.equal(duplicate.duplicate,true)
  assert.equal(duplicate.counted,0)

  begin(ledger,{runId:'R-2',sessionId:'S-1'})
  const resumedDuplicate = usage(ledger,'R-2',2)
  assert.equal(resumedDuplicate.duplicate,true)
  assert.equal(resumedDuplicate.taskSpent,2)
  const resumedIncrease = usage(ledger,'R-2',3)
  assert.equal(resumedIncrease.counted,1)
  assert.equal(resumedIncrease.taskSpent,3)

  const report = ledger.report({taskId:'T-1',at})
  assert.equal(report.task?.spent,3)
  assert.equal(report.accounts.length,1)
  assert.equal(report.accounts[0].scope,'native-session')
  assert.equal(report.accounts[0].sessionId,'S-1')
  assert.ok(report.accounts[0].duplicateReports >= 2)
})

test('没有原生会话时按执行 ID 防重复，不同执行分别建立累计来源', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-1',sessionId:null})
  begin(ledger,{runId:'R-2',sessionId:null})
  usage(ledger,'R-1',2)
  usage(ledger,'R-1',2)
  usage(ledger,'R-2',2)
  const report = ledger.report({taskId:'T-1',at})
  assert.equal(report.task?.spent,4)
  assert.deepEqual(report.accounts.map(account => [account.scope,account.runId]),[['run','R-1'],['run','R-2']])
  assert.ok(report.accounts.every(account => account.cumulative === 2))
})

test('同一次执行后来补到原生会话 ID 时迁移累计来源，不把同一金额再计一次', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-1',sessionId:null})
  usage(ledger,'R-1',2)
  const moved = usage(ledger,'R-1',2,{sessionId:'S-late'})
  assert.equal(moved.duplicate,true)
  assert.equal(moved.taskSpent,2)
  const report = ledger.report({taskId:'T-1',at})
  assert.equal(report.accounts.length,1)
  assert.equal(report.accounts[0].scope,'native-session')
  assert.equal(report.accounts[0].sessionId,'S-late')
})

test('同一执行同时出现执行级和会话级累计来源时保留冲突并阻止预算', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-run',sessionId:null})
  usage(ledger,'R-run',2)
  begin(ledger,{runId:'R-session',sessionId:'S-1'})
  usage(ledger,'R-session',2,{sessionId:'S-1'})
  const conflict = usage(ledger,'R-run',3,{sessionId:'S-1'})
  assert.equal(conflict.accepted,false)
  assert.match(conflict.reason || '',/同时出现/)
  const report = ledger.report({taskId:'T-1',at})
  assert.ok(report.issues.some(item => item.code === 'identity_mismatch'))
  assert.equal(ledger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at}).allowed,false)

  begin(ledger,{runId:'R-session-fixed',sessionId:'S-fixed'})
  const wrongSession = usage(ledger,'R-session-fixed',1,{sessionId:'S-other'})
  assert.equal(wrongSession.accepted,false)
  assert.match(wrongSession.reason || '',/不同的原生会话 ID/)
})

test('单工单限额触及即阻止后续派发，在途执行边界保持明确', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:5,currency:'CNY'})
  begin(ledger,{runId:'R-1'})
  usage(ledger,'R-1',5)
  ledger.finishRun(projectId,'R-1',at)
  const blocked = ledger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at})
  assert.equal(blocked.allowed,false)
  assert.ok(blocked.blockers.some(item => item.code === 'task_limit'))
  assert.equal(blocked.taskRemaining,0)
  assert.match(blocked.enforcement.inFlight,/在途执行可能继续产生费用/)
  assert.equal(COST_BUDGET_ENFORCEMENT.checkpoint,'before-dispatch')

  const otherTask = ledger.checkDispatch({taskId:'T-2',profileId:'dsh',measurement:reliable(),at})
  assert.equal(otherTask.allowed,true)
})

test('项目自然日按明确时区切分，跨日后重新计算且旧日费用不丢失', () => {
  const firstDay = '2026-01-01T15:59:00.000Z'
  const nextDay = '2026-01-01T16:00:00.000Z'
  assert.equal(costDayKey(firstDay,'Asia/Shanghai'),'2026-01-01')
  assert.equal(costDayKey(nextDay,'Asia/Shanghai'),'2026-01-02')

  const ledger = new CostBudgetLedger(projectId,{dailyLimit:5,currency:'CNY',timezone:'Asia/Shanghai'})
  begin(ledger,{runId:'R-1',taskId:'T-1',sessionId:'S-1',startedAt:firstDay})
  usage(ledger,'R-1',4,{at:firstDay})
  ledger.finishRun(projectId,'R-1',firstDay)
  const beforeMidnight = ledger.checkDispatch({taskId:'T-2',profileId:'dsh',measurement:reliable(),at:firstDay})
  assert.equal(beforeMidnight.allowed,true)
  assert.equal(beforeMidnight.dailySpent,4)

  const afterMidnight = ledger.checkDispatch({taskId:'T-2',profileId:'dsh',measurement:reliable(),at:nextDay})
  assert.equal(afterMidnight.allowed,true)
  assert.equal(afterMidnight.dailySpent,0)
  begin(ledger,{runId:'R-2',taskId:'T-2',sessionId:'S-2',startedAt:nextDay})
  usage(ledger,'R-2',5,{taskId:'T-2',at:nextDay})
  ledger.finishRun(projectId,'R-2',nextDay)
  const nextDayBlocked = ledger.checkDispatch({taskId:'T-3',profileId:'dsh',measurement:reliable(),at:nextDay})
  assert.equal(nextDayBlocked.allowed,false)
  assert.ok(nextDayBlocked.blockers.some(item => item.code === 'daily_limit'))
  assert.equal(ledger.report({at:firstDay}).day?.spent,4)
  assert.equal(ledger.report({at:nextDay}).day?.spent,5)
})

test('重复序列化后仍以累计高水位防重复，不会在重启时重复计费', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-1'})
  usage(ledger,'R-1',2)
  const restored = CostBudgetLedger.fromJSON(JSON.parse(JSON.stringify(ledger.toJSON())))
  const duplicate = usage(restored,'R-1',2)
  assert.equal(duplicate.duplicate,true)
  assert.equal(duplicate.counted,0)
  const increase = usage(restored,'R-1',3)
  assert.equal(increase.counted,1)
  assert.equal(restored.report({taskId:'T-1',at}).task?.spent,3)
})

test('未报告执行、无法计量配置和跨午夜未计量执行会阻止相应预算', () => {
  const taskLedger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(taskLedger,{runId:'R-unreported',taskId:'T-1'})
  taskLedger.finishRun(projectId,'R-unreported',at)
  const unreported = taskLedger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at})
  assert.equal(unreported.allowed,false)
  assert.ok(unreported.blockers.some(item => item.code === 'unknown_task_usage'))
  assert.ok(taskLedger.report({taskId:'T-1',at}).issues.some(item => item.code === 'unreported_usage'))

  const unmeasuredLedger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(unmeasuredLedger,{runId:'R-unmeasured',taskId:'T-1',measurement:{kind:'unmeasurable',reason:'订阅不含逐次金额'}})
  const unmeasured = unmeasuredLedger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at})
  assert.equal(unmeasured.allowed,false)
  assert.ok(unmeasured.blockers.some(item => item.code === 'unknown_task_usage'))
  assert.match(unmeasuredLedger.report({taskId:'T-1',at}).issues.find(item => item.code === 'unmeasured_configuration')?.message || '',/订阅/)

  const dailyLedger = new CostBudgetLedger(projectId,{dailyLimit:10,currency:'CNY',timezone:'Asia/Shanghai'})
  dailyLedger.adoptExistingRun({projectId,runId:'R-old',taskId:'T-old',profileId:'gpt',sessionId:'S-old',
    startedAt:'2026-01-01T15:00:00.000Z',endedAt:'2026-01-01T17:00:00.000Z',reason:'历史执行没有金额证据'})
  const crossMidnight = dailyLedger.checkDispatch({taskId:'T-new',profileId:'dsh',measurement:reliable(),at:'2026-01-01T18:00:00.000Z'})
  assert.equal(crossMidnight.allowed,false)
  assert.ok(crossMidnight.blockers.some(item => item.code === 'unknown_daily_usage'))
})

test('零费用可靠报告解除未报告状态，历史旧日未计量不阻止新日自然日预算', () => {
  const taskLedger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(taskLedger,{runId:'R-zero',taskId:'T-1'})
  const zero = usage(taskLedger,'R-zero',0)
  assert.equal(zero.accepted,true)
  taskLedger.finishRun(projectId,'R-zero',at)
  assert.equal(taskLedger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at}).allowed,true)

  const dailyLedger = new CostBudgetLedger(projectId,{dailyLimit:10,currency:'CNY',timezone:'Asia/Shanghai'})
  dailyLedger.adoptExistingRun({projectId,runId:'R-yesterday',taskId:'T-old',profileId:'gpt',sessionId:'S-old',
    startedAt:'2026-01-01T02:00:00.000Z',endedAt:'2026-01-01T03:00:00.000Z',reason:'历史执行没有金额证据'})
  const nextDay = dailyLedger.checkDispatch({taskId:'T-new',profileId:'dsh',measurement:reliable(),at:'2026-01-02T02:00:00.000Z'})
  assert.equal(nextDay.allowed,true)
})

test('执行结束后迟到的可靠累计报告会补记费用并解除未报告阻断', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-late',taskId:'T-1'})
  ledger.finishRun(projectId,'R-late','2026-01-01T08:10:00.000Z')
  assert.equal(ledger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at:'2026-01-01T08:11:00.000Z'}).allowed,false)
  const late = usage(ledger,'R-late',2,{at:'2026-01-01T08:12:00.000Z'})
  assert.equal(late.accepted,true)
  assert.equal(late.taskSpent,2)
  assert.equal(ledger.report({taskId:'T-1',at:'2026-01-01T08:13:00.000Z'}).issues.some(item => item.code === 'unreported_usage'),false)
  assert.equal(ledger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at:'2026-01-01T08:13:00.000Z'}).allowed,true)
})

test('币种不匹配和累计下降保留为阻断证据，不做汇率换算或倒扣', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-1'})
  usage(ledger,'R-1',2)
  const mismatch = usage(ledger,'R-1',3,{currency:'USD'})
  assert.equal(mismatch.accepted,false)
  assert.match(mismatch.reason || '',/币种|来源/)
  assert.equal(mismatch.taskSpent,2)
  const decrease = usage(ledger,'R-1',1)
  assert.equal(decrease.accepted,false)
  assert.match(decrease.reason || '',/累计费用比上次低/)
  assert.equal(ledger.report({taskId:'T-1',at}).task?.spent,2)
  const report = ledger.report({taskId:'T-1',at})
  assert.ok(report.issues.some(item => item.code === 'source_mismatch' || item.code === 'currency_mismatch'))
  assert.ok(report.issues.some(item => item.code === 'cumulative_decrease'))
  const blocked = ledger.checkDispatch({taskId:'T-1',profileId:'dsh',measurement:reliable(),at})
  assert.equal(blocked.allowed,false)
  assert.ok(blocked.blockers.some(item => item.code === 'unresolved_cost_issue'))
  const wrongCurrencyConfig = ledger.checkDispatch({taskId:'T-2',profileId:'dsh',measurement:reliable('USD'),at})
  assert.equal(wrongCurrencyConfig.allowed,false)
  assert.ok(wrongCurrencyConfig.blockers.some(item => item.code === 'measurement_currency_mismatch'))
})

test('同一原生会话出现第二种累计来源或第二种币种时拒绝并列累加', () => {
  const ledger = new CostBudgetLedger(projectId,{taskLimit:10,currency:'CNY'})
  begin(ledger,{runId:'R-1',sessionId:'S-1'})
  usage(ledger,'R-1',2)

  begin(ledger,{runId:'R-2',sessionId:'S-1',measurement:{kind:'reliable-cumulative',source:'other-meter',currency:'CNY'}})
  const secondSource = usage(ledger,'R-2',2,{source:'other-meter'})
  assert.equal(secondSource.accepted,false)
  assert.match(secondSource.reason || '',/已有 dsh-cost-meter/)

  begin(ledger,{runId:'R-3',sessionId:'S-1',measurement:reliable('USD')})
  const secondCurrency = usage(ledger,'R-3',2,{currency:'USD'})
  assert.equal(secondCurrency.accepted,false)
  assert.match(secondCurrency.reason || '',/已按 CNY 累计/)
  assert.equal(ledger.report({taskId:'T-1',at}).accounts.length,1)
  assert.equal(ledger.report({taskId:'T-1',at}).task?.spent,2)
})

test('默认不限制时无法计量配置仍可派发，其他项目和无效报告不会进入本台账', () => {
  const ledger = new CostBudgetLedger(projectId)
  const decision = ledger.checkDispatch({taskId:'T-1',profileId:'gpt',measurement:{kind:'unmeasurable',reason:'GPT 订阅不提供逐次金额'},at})
  assert.equal(decision.allowed,true)
  assert.equal(decision.enabled,false)

  assert.throws(() => ledger.beginRun({projectId:'other',runId:'R-other',taskId:'T-1',profileId:'dsh',measurement:reliable()}),/当前项目/)
  assert.throws(() => ledger.recordUsage({projectId:'other',runId:'R-other',source:'dsh-cost-meter',amount:1,currency:'CNY'}),/当前项目/)
  begin(ledger,{runId:'R-1'})
  const invalid = usage(ledger,'R-1',1,{currency:null})
  assert.equal(invalid.accepted,false)
  assert.equal(ledger.report({taskId:'T-1',at}).accounts.length,0)
  assert.ok(ledger.report({taskId:'T-1',at}).issues.some(item => item.code === 'invalid_usage_report'))
})
