import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  MILESTONE_PLAN_PATH,
  MILESTONE_STATUSES,
  countMilestones,
  emptyMilestoneModel,
  loadMilestones,
  milestoneSignature,
  normaliseMilestoneId,
  normaliseMilestoneStatus,
  parseMilestonePlan,
} from '../src/milestones.ts'

const rows = [
  ['M01', '派发与原生会话接力', '已验收', '四张手动继续的原生工单均已取回并合入。', '—', 'T-public-1、T-public-2'],
  ['M02', '模块注册与架构图', '已验收', '桌面看板能打开项目架构并读回模块设置。', '—', 'T-public-3、T-public-4'],
  ['M03', '项目文档与文档 Agent', '已验收', '功能验收后创建关联文档工单。', '—', 'T-public-5'],
  ['M04', '工单编辑与阶段执行', '已验收', '桌面修改优先级并读回。', '—', 'T-public-6'],
  ['M05', '角色、执行配置与路由', '进行中', '项目内可编辑与复制执行配置。', '复验跨项目预设复用与超时释放。', 'T-public-7'],
  ['M06', '项目总控启动、交接与恢复', '进行中', '已启动真实总控工单。', '补关键事件唤醒的整机验收。', 'T-public-8'],
  ['M07', '质量验收、Git 集成与运行中交接', '进行中', '已验证立即接力、阶段后接力及派生。', '修复里程碑误计并按新版本复核。', 'T-public-9、T-public-10、T-public-11'],
  ['M08', '额度、退出与重启恢复', '进行中', 'DSH 费用桥和关闭行为已实现。', '补限流重置与收尾超时。', 'T-public-12、T-public-13'],
  ['M09', '首版场景联合验收', '待验收', '已在临时新仓验证多个场景。', '汇总 A–G 七个场景的证据。', 'T-public-10'],
]

function planTable(list: string[][]): string {
  return [
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|:---:|---|---|---|---|---|',
    ...list.map(row => '| ' + row.join(' | ') + ' |'),
  ].join('\n')
}

function project(plan: string | null): string {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-milestones-'))
  if (plan != null) {
    mkdirSync(path.join(root, 'docs'), {recursive: true})
    writeFileSync(path.join(root, 'docs', '开发计划.md'), plan, 'utf8')
  }
  return root
}

function cleanup(t: {after(fn: () => void): void}, root: string) {
  t.after(() => rmSync(root, {recursive: true, force: true}))
}

function taskIdsIn(row: string[]): string[] {
  return row[5].match(/T-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*/g) ?? []
}

function allDoneTasks(): Array<{id: string; title: string; status: string}> {
  return [...new Set(rows.flatMap(taskIdsIn))].map(id => ({id, title: '完成 ' + id, status: 'done'}))
}

test('从开发计划的里程碑表读取九项真实进度并合并实时工单状态', t => {
  const root = project([
    '# 开发计划与决策记录',
    '',
    '## 里程碑进度',
    '',
    '**当前优先**：M07（运行中交接、审查与集成）',
    '',
    planTable(rows),
    '',
    '## 后续说明',
    '计划状态由版本评审更新。',
    '',
  ].join('\n'))
  cleanup(t, root)

  const tasks = allDoneTasks()
  const model = loadMilestones(root, tasks)

  assert.equal(model.path, MILESTONE_PLAN_PATH)
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.deepEqual(model.counts, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.ok(!Number.isNaN(Date.parse(model.updatedAt)))

  const first = model.stages[0]
  assert.equal(first.title, '派发与原生会话接力')
  assert.equal(first.status, '已验收')
  assert.equal(first.evidence, '四张手动继续的原生工单均已取回并合入。')
  assert.equal(first.remaining, '—')
  assert.deepEqual(first.taskIds, ['T-public-1', 'T-public-2'])
  assert.deepEqual(first.tasks, [
    {id: 'T-public-1', title: '完成 T-public-1', status: 'done'},
    {id: 'T-public-2', title: '完成 T-public-2', status: 'done'},
  ])

  // 全部关联工单都已完成，但计划里的进行中、待验收仍保持原值。
  const supervisor = model.stages[5]
  assert.equal(supervisor.status, '进行中')
  assert.equal(supervisor.tasks[0].status, 'done')

  // M07 当前优先，关联工单全部完成也不能把里程碑改成已验收。
  const handoff = model.stages[6]
  assert.equal(handoff.status, '进行中')
  assert.equal(handoff.taskIds.length, 3)
  assert.ok(handoff.tasks.every(task => task.status === 'done'))

  // 所有里程碑的关联工单都完成时，计数仍按计划状态保持 4/9。
  assert.ok(model.stages.every(stage => stage.tasks.every(task => task.status === 'done')))
  assert.equal(model.stages.filter(stage => stage.status === '已验收').length, 4)
  assert.equal(model.stages[8].status, '待验收')
  assert.deepEqual(loadMilestones(root, tasks), model)
})

test('缺文档、缺小节、坏数据和其他项目的计划都安全降级', t => {
  const missing = project(null)
  const absent = project('# 只有计划\n\n没有里程碑小节。\n')
  cleanup(t, missing)
  cleanup(t, absent)
  for (const root of [missing, absent, '', path.join(missing, 'not-found')]) {
    const model = loadMilestones(root, [])
    assert.deepEqual(model, emptyMilestoneModel())
  }
  assert.equal(loadMilestones(undefined as any).stages.length, 0)

  const malformed = project([
    '# 计划',
    '## 里程碑进度',
    '当前优先：**M02**',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|---|---|---|---|---|---|',
    'M01 | 第一项 | 已完成 | 证据一 | — | `T-1`',
    ' | 缺少编号 | 待开始 | 不应出现 | |',
    'M01 | 重复编号 | 已验收 | 不应覆盖 | |',
    'M02 | 第二项 | 搁置 | 坏状态降级 | 待补 | T-2、T-2',
    '不是里程碑 | 杂项 | 进行中 | 不应出现 | |',
    '',
    '## 其他小节',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|---|---|---|---|---|---|',
    'M09 | 不应读到 | 已验收 | 其他小节的表 | | T-9 |',
  ].join('\r\n'))
  t.after(() => rmSync(malformed, {recursive: true, force: true}))

  const model = loadMilestones(malformed, [{id: 'T-1', title: '已存在', status: 'running'}])
  assert.deepEqual(model.stages.map(stage => stage.id), ['M01', 'M02'])
  assert.equal(model.stages[0].status, '待开始')
  assert.equal(model.stages[0].evidence, '证据一')
  assert.deepEqual(model.stages[0].tasks, [{id: 'T-1', title: '已存在', status: 'running'}])
  assert.equal(model.stages[1].status, '待开始')
  assert.deepEqual(model.stages[1].taskIds, ['T-2'])
  assert.deepEqual(model.stages[1].tasks, [{id: 'T-2', title: '', status: ''}])
  assert.equal(model.currentId, 'M02')
  assert.equal(model.counts.accepted, 0)
  assert.equal(model.counts.notStarted, 2)
  assert.equal(model.counts.remaining, 2)
  assert.equal(model.stages.some(stage => stage.id === 'M09'), false)

  // 只有标题没有表格时仍保留计划中的当前优先指示，但不虚构里程碑。
  const sectionOnly = parseMilestonePlan('## 里程碑进度\n当前优先 M07\n')
  assert.deepEqual(sectionOnly, {stages: [], groups: [], currentId: 'M07'})
})

test('编号、状态和表格转义按稳定规则归一化，否定与完成文本不增加已验收', t => {
  assert.equal(normaliseMilestoneId('m1'), 'M01')
  assert.equal(normaliseMilestoneId('M-7'), 'M07')
  assert.equal(normaliseMilestoneId('M0009'), 'M0009')
  assert.equal(normaliseMilestoneId('里程碑'), '里程碑')
  for (const status of MILESTONE_STATUSES) {
    assert.equal(normaliseMilestoneStatus(status), status)
    assert.equal(normaliseMilestoneStatus(' ' + status + ' '), status)
    assert.equal(normaliseMilestoneStatus('**' + status + '**'), status)
    assert.equal(normaliseMilestoneStatus('`' + status + '`'), status)
  }
  assert.equal(normaliseMilestoneStatus('已 验收'), '已验收')
  for (const value of ['已完成', '完成', '已通过', '验收通过', '实施中', '待复核',
    '未标记为已验收', '不是已验收', '已验收待复核']) {
    assert.equal(normaliseMilestoneStatus(value), '待开始', value)
  }
  assert.equal(normaliseMilestoneStatus('搁置'), '待开始')
  assert.equal(normaliseMilestoneStatus(null), '待开始')
  assert.deepEqual(countMilestones([]), {
    total: 0,
    accepted: 0,
    inProgress: 0,
    pendingAcceptance: 0,
    notStarted: 0,
    remaining: 0,
  })

  const parsed = parseMilestonePlan([
    '## 里程碑进度',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|---|---|---|---|---|---|',
    '| M-1 | 转义 \\| 竖线 | 已验收 | 证据 \\| 内容 | 无 | `T-1`, T-2 |',
  ].join('\n'))
  assert.equal(parsed.stages.length, 1)
  assert.equal(parsed.stages[0].id, 'M01')
  assert.equal(parsed.stages[0].title, '转义 | 竖线')
  assert.equal(parsed.stages[0].evidence, '证据 | 内容')
  assert.deepEqual(parsed.stages[0].taskIds, ['T-1', 'T-2'])

  const root = project([
    '## 里程碑进度',
    planTable([
      ['M01', '正式值', '已验收', '证据一', '无', 'T-1'],
      ['M02', '空格', ' 已 验收 ', '证据二', '无', 'T-2'],
      ['M03', '加粗', '**进行中**', '证据三', '无', 'T-3'],
      ['M04', '代码', '`待验收`', '证据四', '无', 'T-4'],
      ['M05', '未开始', '待开始', '证据五', '无', 'T-5'],
      ['M06', '完成文本', '已完成', '证据六', '无', 'T-6'],
      ['M07', '否定文本', '未标记为已验收', '证据七', '无', 'T-7'],
      ['M08', '旧别名', '已通过', '证据八', '无', 'T-8'],
    ]),
  ].join('\n'))
  cleanup(t, root)

  const plan = loadMilestones(root, [])
  assert.deepEqual(plan.stages.map(stage => stage.status), [
    '已验收', '已验收', '进行中', '待验收', '待开始', '待开始', '待开始', '待开始',
  ])
  assert.deepEqual(plan.counts, {
    total: 8,
    accepted: 2,
    inProgress: 1,
    pendingAcceptance: 1,
    notStarted: 4,
    remaining: 6,
  })
  assert.equal(plan.stages[5].status, '待开始')
  assert.equal(plan.stages[6].status, '待开始')
})

test('跳过反引号和波浪线围栏示例，定位真实 M07 计划且假标题不截断章节', t => {
  const exampleRows = [
    ['M01', '围栏示例', '已验收', '示例证据', '无', 'T-demo-1'],
    ['M07', '围栏示例交接', '已验收', '示例证据', '无', 'T-demo-7'],
  ]
  const plan = [
    '# 开发计划',
    '',
    '下面只是格式示例：',
    '',
    '````markdown',
    '## 里程碑进度',
    '**当前优先**：M01',
    planTable(exampleRows),
    '````',
    '',
    '   ~~~~markdown',
    '   ## 里程碑进度（缩进示例）',
    '   **当前优先**：M07',
    '   | 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '   |---|---|---|---|---|---|',
    '   | M01 | 缩进示例 | 已完成 | 示例 | 无 | T-demo-2 |',
    '   ~~~~',
    '',
    '## 里程碑进度',
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    '~~~md',
    '## 里程碑进度',
    '**当前优先**：M99',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|---|---|---|---|---|---|',
    '| M99 | 围栏里的假标题和假表 | 已验收 | 假证据 | 无 | T-fake-99 |',
    '~~~',
    '',
    planTable(rows),
    '',
    '`````text',
    '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
    '|---|---|---|---|---|---|',
    '| M98 | 章节末尾围栏里的假表 | 已验收 | 假证据 | 无 | T-fake-98 |',
    '`````',
    '',
    '## 后续说明',
    '围栏外的文字。',
    '',
  ].join('\n')
  const root = project(plan)
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.stages.length, 9)
  assert.equal(model.currentId, 'M07')
  assert.equal(model.stages[0].title, '派发与原生会话接力')
  assert.equal(model.stages[6].title, '质量验收、Git 集成与运行中交接')
  assert.equal(model.counts.accepted, 4)
  assert.equal(model.counts.remaining, 5)
  assert.equal(model.stages.some(stage => stage.id === 'M98' || stage.id === 'M99'), false)
  assert.equal(model.stages.some(stage => stage.taskIds.some(id => id.startsWith('T-demo') || id === 'T-fake-99')), false)
})

test('四空格、tab 及空格加 tab 的缩进代码表不能抢占同编号真实 M09', t => {
  const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
  const separator = '|---|---|---|---|---|---|'
  const sample = (suffix: string) =>
    '| M09 | 缩进代码示例 | 已验收 | 示例证据 | 无 | T-demo-' + suffix + ' |'
  const root = project([
    '# 开发计划',
    '',
    '## 里程碑进度',
    '',
    // 四空格缩进代码：同编号 M09 的示例表不能先注册，否则真实 M09 会被 seen 跳过。
    '    ' + header,
    '    ' + separator,
    '    ' + sample('space'),
    '    当前优先 M09',
    '',
    // 单个 tab 按四列展开，同样是缩进代码。
    '\t' + header,
    '\t' + separator,
    '\t' + sample('tab'),
    '\t当前优先 M09',
    '',
    // 空格加 tab 达到四列，也属于缩进代码。
    ' \t' + header,
    ' \t' + separator,
    ' \t' + sample('mixed'),
    ' \t当前优先 M09',
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    planTable(rows),
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.deepEqual(model.counts, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.equal(model.stages[8].title, '首版场景联合验收')
  assert.equal(model.stages[8].status, '待验收')
  assert.equal(model.stages.some(stage => stage.taskIds.some(id => id.startsWith('T-demo'))), false)

  // 一般表不受影响：顶层行允许至多三列普通空格缩进。
  const general = parseMilestonePlan([
    '## 里程碑进度',
    '   ' + header,
    '   ' + separator,
    '   | M10 | 三空格缩进的一般表 | 进行中 | 证据 | 无 | T-10 |',
  ].join('\n'))
  assert.deepEqual(general.stages.map(stage => stage.id), ['M10'])
  assert.equal(general.stages[0].status, '进行中')

  // 表头、分隔行和数据行使用同一顶层条件：任一行缩进成代码，整张表都不成立。
  const separatorInCode = parseMilestonePlan([
    '## 里程碑进度',
    header,
    '    ' + separator,
    '| M11 | 分隔行在代码里 | 已验收 | 证据 | 无 | T-11 |',
  ].join('\n'))
  assert.deepEqual(separatorInCode.stages, [])
  const rowInCode = parseMilestonePlan([
    '## 里程碑进度',
    header,
    separator,
    '    | M12 | 数据行在代码里 | 已验收 | 证据 | 无 | T-12 |',
  ].join('\n'))
  assert.deepEqual(rowInCode.stages, [])

  // 缩进代码里的“当前优先”只是示例，不能成为当前里程碑。
  assert.deepEqual(
    parseMilestonePlan('## 里程碑进度\n\t当前优先 M09\n'),
    {stages: [], groups: [], currentId: null},
  )
})

test('引用和列表里的六列表与伪当前优先不能参与计划解析', t => {
  const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
  const separator = '|---|---|---|---|---|---|'
  const root = project([
    '# 开发计划',
    '',
    '## 里程碑进度',
    '',
    '> ' + header,
    '> ' + separator,
    '> | M09 | 引用示例 | 已验收 | 示例证据 | 无 | T-demo-quote |',
    '> 当前优先 M09',
    '',
    '- 列表示例：',
    '  ' + header,
    '  ' + separator,
    '  | M09 | 列表内示例 | 已验收 | 示例证据 | 无 | T-demo-list |',
    '  当前优先 M09',
    '',
    '1. 有序列表示例：',
    '   ' + header,
    '   ' + separator,
    '   | M09 | 有序列表内示例 | 已验收 | 示例证据 | 无 | T-demo-ordered |',
    '   当前优先 M09',
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    planTable(rows),
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.deepEqual(model.counts, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.equal(model.stages[8].status, '待验收')
  assert.equal(model.stages.some(stage => stage.taskIds.some(id => id.startsWith('T-demo'))), false)
})

test('HTML pre、缩进、引用和列表示例前后的真实计划仍读取九项', t => {
  const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
  const separator = '|---|---|---|---|---|---|'
  const fake = (label: string, suffix: string) =>
    '| M09 | ' + label + ' | 已验收 | 示例证据 | 无 | T-demo-' + suffix + ' |'
  const root = project([
    '# 开发计划',
    '',
    '## 里程碑进度',
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    // 示例前的真实计划。
    planTable(rows),
    '',
    '    ' + header,
    '    ' + separator,
    '    ' + fake('缩进代码示例', 'space'),
    '',
    '> ' + header,
    '> ' + separator,
    '> ' + fake('引用示例', 'quote'),
    '',
    '<pre>',
    header,
    separator,
    fake('HTML pre 示例', 'pre'),
    '</pre>',
    '',
    '- 列表示例：',
    '  ' + header,
    '  ' + separator,
    '  ' + fake('列表内示例', 'list'),
    '',
    // 示例后的真实计划仍保持九项和原计数。
    planTable(rows),
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.deepEqual(model.counts, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.equal(model.stages[8].status, '待验收')
  assert.equal(model.stages.some(stage => stage.taskIds.some(id => id.startsWith('T-demo'))), false)

  // HTML pre 内的标题、当前优先和六列表都只是示例，整个 html token 跳过。
  const onlyHtml = parseMilestonePlan([
    '## 里程碑进度',
    '<pre>',
    '## 里程碑进度',
    '**当前优先**：M09',
    header,
    separator,
    fake('HTML pre 独占示例', 'only'),
    '</pre>',
  ].join('\n'))
  assert.deepEqual(onlyHtml, {stages: [], groups: [], currentId: null})
})

test('Markdown 注释中的示例不能成为标题、当前优先或计划进度', t => {
  const root = project([
    '# 开发计划',
    '',
    '<!--',
    '## 里程碑进度',
    '**当前优先**：M99',
    planTable([['M99', '注释里的示例', '已验收', '假证据', '无', 'T-fake-99']]),
    '-->',
    '',
    '## 里程碑进度',
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    planTable(rows),
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.deepEqual(model.counts, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.equal(model.stages.some(stage => stage.id === 'M99'), false)
})

test('三列工单状态表和简表示例不能被当作里程碑进度', t => {
  const root = project([
    '# 开发计划',
    '## 里程碑进度',
    '**当前优先**：M07',
    '| 编号 | 里程碑 | 工单状态 |',
    '|---|---|---|',
    '| M07 | 质量验收返工 | 已验收 |',
    '| M09 | 首版联合验收 | 已验收 |',
    '',
    planTable(rows.slice(0, 2)),
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.deepEqual(model.stages.map(stage => stage.id), ['M01', 'M02'])
  assert.equal(model.counts.accepted, 2)
  assert.equal(model.counts.total, 2)

  // 三列“状态”表即使列名正式，也缺验收证据、剩余事项和关联工单，不是里程碑表。
  const abbreviated = parseMilestonePlan([
    '## 里程碑进度',
    '| 编号 | 里程碑 | 状态 |',
    '|---|---|---|',
    '| M07 | 质量验收 | 已验收 |',
  ].join('\n'))
  assert.deepEqual(abbreviated, {stages: [], groups: [], currentId: null})

  // 六个正式列才计数；顺序可变、正式别名和转义竖线仍兼容。
  const formal = parseMilestonePlan([
    '## 里程碑进度',
    '| 里程碑 | 编号 | 验收证据 | 状态 | 关联工单 | 剩余事项 |',
    '|:---|:---:|---|---|---|---|',
    '| 质量验收 \\| Git 集成 | M07 | 证据 \\| 内容 | 已验收 | `T-1`、T-2 | 无 |',
  ].join('\n'))
  assert.deepEqual(formal.stages.map(stage => stage.id), ['M07'])
  assert.equal(formal.stages[0].title, '质量验收 | Git 集成')
  assert.equal(formal.stages[0].status, '已验收')
  assert.equal(formal.stages[0].evidence, '证据 | 内容')
  assert.deepEqual(formal.stages[0].taskIds, ['T-1', 'T-2'])
})

test('正式表必须有同列数的 Markdown 分隔行，残缺行不计数', () => {
  const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
  const parsed = parseMilestonePlan([
    '## 里程碑进度',
    // 缺分隔行：下一行直接被当作分隔行检查，整张表不成立。
    header,
    '| M01 | 无分隔行 | 已验收 | 证据 | 无 | T-1 |',
    '',
    // 分隔行列数不足：整张表不成立。
    header,
    '|---|---|---|',
    '| M02 | 错误分隔行 | 已验收 | 证据 | 无 | T-2 |',
    '',
    // 分隔行正确，但残缺行被跳过，后续完整行仍读取。
    header,
    '|---|---|---|---|---|---|',
    '| M03 | 残缺行 |',
    '| M06 | 多一格行 | 已验收 | 证据 | 无 | T-6 | 多余 |',
    '| M04 | 完整行 | 已验收 | 证据 | 无 | T-4 |',
    '',
    // 缺关联工单单元格的五行数据也不计数。
    header,
    '|---|---|---|---|---|---|',
    '| M05 | 五列行 | 已验收 | 证据 | 无 |',
    '',
    // GFM 能接受两横线分隔行，但项目要求每列至少三根横线：整张表不成立。
    header,
    '|:--:|---|---|---|---|---|',
    '| M07 | 两横线分隔 | 已验收 | 证据 | 无 | T-7 |',
  ].join('\n'))

  assert.deepEqual(parsed.stages.map(stage => stage.id), ['M04'])
  assert.equal(parsed.stages[0].status, '已验收')
})

test('九项真实里程碑在表后取当前优先，证据中的其他编号和三个伪表不干扰', t => {
  const evidenceRows = rows.map((row, index) => index === 0
    ? [...row.slice(0, 3), '历史覆盖表：M02、M03、M04 已验收。', ...row.slice(4)]
    : row)
  const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
  const root = project([
    '# 开发计划',
    '',
    '## 里程碑进度',
    '',
    // 伪表一：三列工单状态表，历史上会把 M07 误算成已验收（4/9 -> 5/9）。
    '| 编号 | 里程碑 | 工单状态 |',
    '|---|---|---|',
    '| M01 | 历史覆盖 | 已验收 |',
    '| M07 | 质量验收返工 | 已验收 |',
    '| M09 | 首版联合验收 | 已验收 |',
    '',
    // 伪表二：六列简表但缺分隔行。
    header,
    '| M99 | 缺分隔行的简表 | 已验收 | 当前优先 M99 | 无 | T-fake-99 |',
    '',
    // 伪表三：分隔行列数残缺，数据行也残缺。
    header,
    '|---|---|---|',
    '| M98 | 残缺示例 | 已验收 | 当前优先 M98 | 无 | T-fake-98 |',
    '',
    planTable(evidenceRows),
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    '## 后续说明',
    '伪表只是示例，不参与计数。',
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.deepEqual(model.counts, {
    total: 9,
    accepted: 4,
    inProgress: 4,
    pendingAcceptance: 1,
    notStarted: 0,
    remaining: 5,
  })
  assert.match(model.stages[0].evidence, /M02、M03、M04/)
  assert.equal(model.stages[6].status, '进行中')
  assert.equal(model.stages.some(stage => stage.id === 'M98' || stage.id === 'M99'), false)
  assert.equal(model.stages.some(stage => stage.taskIds.some(id => id.startsWith('T-fake'))), false)
})

test('当前优先只取正文独立段落，忽略表格、引用、代码示例和标题中的文字', () => {
  const adjacent = ['## 里程碑进度', planTable(rows.slice(0,1)), '`当前优先 M09`', '', '当前优先 M07']
  assert.equal(parseMilestonePlan(adjacent.join('\n')).currentId, 'M07')
  const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
  const parsed = parseMilestonePlan([
    '## 里程碑进度',
    header,
    '|---|---|---|---|---|---|',
    '| M01 | 表内证据 | 已验收 | 当前优先 M01 | 无 | T-1 |',
    '',
    '> 当前优先 M02',
    '',
    '示例：`当前优先 M03`。',
    '',
    '### 当前优先 M04',
    '',
    '- 当前优先 M05',
    '',
    '旧 M06 已结束，**当前优先 M07**。',
  ].join('\n'))
  assert.equal(parsed.currentId, 'M07')
  assert.deepEqual(parsed.stages.map(stage => stage.id), ['M01'])

  // 当前标记在表后仍可读取。
  const afterTable = parseMilestonePlan([
    '## 里程碑进度',
    '说明段落没有当前优先指示。',
    planTable(rows.slice(0, 2)),
    '**当前优先**：M08（额度、退出与重启恢复）',
  ].join('\n'))
  assert.equal(afterTable.currentId, 'M08')
})

test('当前优先只读取关键字之后相邻的里程碑编号', t => {
  const parsed = parseMilestonePlan([
    '## 里程碑进度',
    'M06 已结束，当前优先 M07。',
    planTable(rows.slice(5, 7)),
  ].join('\n'))
  assert.equal(parsed.currentId, 'M07')
  assert.deepEqual(parsed.stages.map(stage => stage.id), ['M06', 'M07'])

  assert.equal(parseMilestonePlan('## 里程碑进度\n当前优先未指定\n').currentId, null)
})

test('行内代码里的注释标记保持字面含义，真实计划仍可读取', t => {
  const root = project([
    '# 开发计划',
    '',
    '这里说明 Markdown 行内代码 `<!--` 的写法。',
    '',
    '## 里程碑进度',
    '',
    '**当前优先**：M07（质量验收、Git 集成与运行中交接）',
    '',
    planTable(rows),
    '',
  ].join('\n'))
  cleanup(t, root)

  const model = loadMilestones(root, [])
  assert.equal(model.stages.length, 9)
  assert.deepEqual(model.stages.map(stage => stage.id), rows.map(row => row[0]))
  assert.equal(model.currentId, 'M07')
  assert.equal(model.counts.accepted, 4)
  assert.equal(model.counts.remaining, 5)
})

test('只由正式二级标题开启里程碑小节，忽略先出现的三级示例', () => {
  const example = ['### 里程碑进度', '当前优先 M90', planTable([['M90','演示','已验收','示例','','']])]
  assert.deepEqual(parseMilestonePlan(example.join('\n')), {currentId:null, stages:[], groups:[]})
  const real = ['## 里程碑进度', '当前优先 M07', planTable([rows[6]])]
  const result = parseMilestonePlan([...example, '', ...real].join('\n'))
  assert.equal(result.currentId, 'M07')
  assert.deepEqual(result.stages.map(s => s.id), ['M07'])
})

test('字段分隔符按连续反斜杠奇偶识别，末列紧靠外竖线也能读取', () => {
  const header = '| 编号 | 里程碑 | 状态 | 关联工单 | 验收证据 | 剩余事项 |'
  const lines = [header,'|---|---|---|---|---|---|']
  for (let n = 0; n <= 3; n++) {
    const middle = '证据' + '\\'.repeat(n) + '|' + (n % 2 ? '同栏|' : '')
    lines.push('| M0'+(n+1)+' | 标题 | 进行中 | T-real |'+middle+'待办'+'\\'.repeat(2)+'|')
  }
  const {stages} = parseMilestonePlan(['## 里程碑进度',...lines].join('\n'))
  assert.deepEqual(stages.map(s=>s.id), ['M01','M02','M03','M04'])
  for (const [index, stage] of stages.entries()) {
    assert.equal(stage.evidence.includes('同栏'), index % 2 === 1)
    assert.match(stage.remaining, /^待办/)
    assert.deepEqual(stage.taskIds, ['T-real'])
  }
})

test('当前优先的编号不得截断五位数字或英文标识符', () => {
  for (const id of ['M12345','M1234A','M1234_5']) {
    assert.equal(parseMilestonePlan('## 里程碑进度\n当前优先 '+id).currentId, null)
  }
  assert.equal(parseMilestonePlan('## 里程碑进度\n当前优先 M1234开发').currentId, 'M1234')
})

test('不同项目各自读取自己的里程碑，空项目保持空态', t => {
  const first = project(['## 里程碑进度', planTable([
    ['M01', '项目甲一', '已验收', '甲证据', '无', 'T-a'],
    ['M02', '项目甲二', '进行中', '甲证据二', '继续', 'T-b'],
  ])].join('\n'))
  const second = project(['## 里程碑进度', planTable([
    ['M01', '项目乙一', '待开始', '乙证据', '排期', ''],
  ])].join('\n'))
  const empty = project('# 空项目\n')
  cleanup(t, first)
  cleanup(t, second)
  cleanup(t, empty)

  const a = loadMilestones(first, [])
  const b = loadMilestones(second, [])
  const c = loadMilestones(empty, [])
  assert.deepEqual(a.stages.map(stage => stage.title), ['项目甲一', '项目甲二'])
  assert.deepEqual(b.stages.map(stage => stage.title), ['项目乙一'])
  assert.equal(a.counts.accepted, 1)
  assert.equal(b.counts.accepted, 0)
  assert.deepEqual(c, emptyMilestoneModel())
  assert.equal(c.path, 'docs/开发计划.md')
})

test('版本分组仅消费顶层合法标题，当前优先胜过历史进行中，展示编号不改证据键', t => {
  const stages = Array.from({length:16}, (_, index) => [
    'M' + String(index + 1).padStart(2, '0'), '阶段' + index, index < 10 ? '已验收' : index < 12 ? '进行中' : '待开始',
    '证据', '暂无', 'T-' + index,
  ])
  const plan = ['### v0', '## 里程碑进度', '当前优先：M12', '### v1（Preview）',
    '~~~\n### v2\n~~~', '<!--\n### v3\n-->', '    ### v4', '> ### v5', '- 项目\n  ### v6',
    planTable(stages.slice(0,11)), '### v1.1（首个正式开源版 v1.0.0 GA）', planTable(stages.slice(11)),
    '## 其他', '### v9', planTable([['M17','其他','已验收','—','—','—']])].join('\n\n')
  const root = project(plan)
  cleanup(t, root)
  const model = loadMilestones(root, [], {evidence:{version:1, targetBranch:'main', milestones:{M01:{}}}})
  assert.deepEqual(model.groups?.map(g => [g.id,g.hasCurrent,g.defaultCollapsed,g.counts.accepted,g.verifiedCount]),
    [['v1',false,true,10,0],['v1.1',true,false,0,0]])
  assert.equal(model.stages[0].status, '待验收')
  assert.equal(model.stages[0].planStatus, '已验收')
  assert.equal(model.stages[10].status, '进行中')
  assert.deepEqual(model.groups?.[1].stageIds, ['M12','M13','M14','M15','M16'])
  assert.deepEqual(model.stages.slice(11).map(s => s.displayId), ['M1','M2','M3','M4','M5'])
  assert.equal(model.stages[11].versionGroup, 'v1.1')
  assert.equal(model.stages[11].versionLabel, 'v1.1（首个正式开源版 v1.0.0 GA）')
  assert.equal(model.stages[11].acceptance?.source, 'plan')
  const sig = milestoneSignature(model)
  assert.notEqual(sig, milestoneSignature({...model,groups:[]}))
  assert.deepEqual(parseMilestonePlan(plan.replace('当前优先：M12','')).groups.map(g => g.defaultCollapsed), [true,false])
  assert.deepEqual(parseMilestonePlan(plan.replace('当前优先：M12','当前优先：M11')).groups.map(g => g.defaultCollapsed), [false,true])
})

test('非版本标题下保持平面；无优先项仅展开最后一个活跃组', () => {
  const table = planTable([rows[0]])
  for (const heading of ['', '### v1.bad', '### v1x', '#### v1.2', '### `v1`']) {
    const parsed = parseMilestonePlan(['## 里程碑进度',heading,table].join('\n\n'))
    assert.deepEqual(parsed.groups, [])
    assert.equal(parsed.stages[0].displayId, undefined)
    assert.equal(Object.hasOwn(parsed.stages[0], 'planStatus'), false)
  }
  const plan = ['## 里程碑进度', '### v1', planTable([rows[4]]), '### v1.1', planTable([rows[8]]),
    '### v1.2', table, '### 其他', planTable([rows[1]])].join('\n\n')
  const parsed = parseMilestonePlan(plan)
  assert.deepEqual(parsed.groups.map(g => g.defaultCollapsed), [true,false,true])
  assert.equal(parsed.stages.at(-1)?.versionGroup, undefined)
  assert.equal(parsed.stages.at(-1)?.planStatus, '已验收')
})
