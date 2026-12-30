import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { guardedPlan, type OwnershipView, type PlanOwnership } from './milestone-ownership.ts'
import {
  verifyEvidenceCommits, evidenceManifest, evidenceRecord, MILESTONE_EVIDENCE_PATH,
  type MilestoneAcceptance, type MilestoneEvidenceOptions,
} from './milestone-evidence.ts'
// 官方 Marked 只提供 ESM 产物，没有独立类型声明；项目只使用 lexer，不渲染 HTML。
// @ts-ignore 上游文件没有单独的类型声明。
import { lexer as markdownLexer } from '../vendor/marked/marked.esm.js'

/**
 * 里程碑目录来自项目内的固定计划路径。没有结构化验收记录的里程碑沿用计划状态。
 */
export const MILESTONE_PLAN_PATH = 'docs/开发计划.md'
export const MILESTONE_SECTION_TITLE = '里程碑进度'
export const MILESTONE_STATUSES = ['已验收', '进行中', '待验收', '待开始'] as const

export type MilestoneStatus = typeof MILESTONE_STATUSES[number]

export interface MilestoneTaskRef {
  id: string
  title: string
  status: string
}

export interface MilestoneStage {
  id: string
  versionGroup?: string
  versionLabel?: string
  /** 仅用于展示；关联、验收、选择一律使用 id。 */
  displayId?: string
  planStatus?: MilestoneStatus
  title: string
  status: MilestoneStatus
  evidence: string
  remaining: string
  taskIds: string[]
  tasks: MilestoneTaskRef[]
  /** 加载后的验收来源和结果。单独解析计划时此字段为空。 */
  acceptance?: MilestoneAcceptance
}

export interface MilestoneCounts {
  total: number
  accepted: number
  inProgress: number
  pendingAcceptance: number
  notStarted: number
  remaining: number
}

export interface MilestoneVersionGroup {
  id: string
  label: string
  stageIds: string[]
  counts: MilestoneCounts
  verifiedCount: number
  hasCurrent: boolean
  defaultCollapsed: boolean
}

export interface MilestoneModel {
  ownership?: OwnershipView
  groups?: MilestoneVersionGroup[]
  path: string
  stages: MilestoneStage[]
  currentId: string | null
  counts: MilestoneCounts
  updatedAt: string
}

export interface ParsedMilestonePlan {
  groups: MilestoneVersionGroup[]
  stages: MilestoneStage[]
  currentId: string | null
}

interface TableColumns {
  id: number
  title: number
  status: number
  evidence: number
  remaining: number
  taskIds: number
}

interface PlanFile {
  projectRoot: string
  text: string
  updatedAt: string
}

const TASK_ID_PATTERN = /T-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*/g

function text(value: unknown): string {
  return value == null ? '' : String(value)
}

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function cleanCell(value: unknown): string {
  return text(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\\|/g, '|')
    .replace(/\\([\\`*_{}\[\]()#+\-.!])/g, '$1')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function plainMarkup(value: unknown): string {
  return cleanCell(value)
    .replace(/`+/g, '')
    .replace(/\*\*|__/g, '')
    .replace(/^[*_]+|[*_]+$/g, '')
    .trim()
}

export function normaliseMilestoneId(value: unknown): string {
  const raw = plainMarkup(value).replace(/\s+/g, '').toUpperCase()
  const match = /^M[-_]?(\d{1,4})$/.exec(raw)
  if (!match) return raw
  return 'M' + match[1].padStart(2, '0')
}

function validStageId(id: string): boolean {
  return /^M\d{2,4}$/.test(id)
}

export function normaliseMilestoneStatus(value: unknown): MilestoneStatus {
  const key = plainMarkup(value).replace(/\s+/g, '')
  if ((MILESTONE_STATUSES as readonly string[]).includes(key)) return key as MilestoneStatus
  // 计划状态只认四种正式值。别名、包含“已验收”的否定文本和“已完成”
  // 都不能增加已验收数；坏数据保守地显示为未开始。
  return '待开始'
}

export function emptyMilestoneModel(): MilestoneModel {
  return {
    path: MILESTONE_PLAN_PATH,
    stages: [],
    groups: [],
    currentId: null,
    counts: countMilestones([]),
    updatedAt: '',
  }
}

export function countMilestones(stages: MilestoneStage[]): MilestoneCounts {
  const list = Array.isArray(stages) ? stages : []
  const counts: MilestoneCounts = {
    total: list.length,
    accepted: 0,
    inProgress: 0,
    pendingAcceptance: 0,
    notStarted: 0,
    remaining: 0,
  }
  for (const stage of list) {
    if (stage.status === '已验收') counts.accepted += 1
    else if (stage.status === '进行中') counts.inProgress += 1
    else if (stage.status === '待验收') counts.pendingAcceptance += 1
    else counts.notStarted += 1
  }
  counts.remaining = counts.total - counts.accepted
  return counts
}

// 只用于校验 Marked 已识别的 table.raw，不再扫描全文。
function splitTableRow(line: string, clean = true): string[] {
  const value = text(line).trim()
  const cells: string[] = []
  let start = value.startsWith('|') ? 1 : 0
  let escaped = false
  for (let index = start; index < value.length; index++) {
    const char = value[index]
    if (char === '|' && !escaped) {
      cells.push(value.slice(start, index))
      start = index + 1
    }
    escaped = char === '\\' && !escaped
  }
  if (start < value.length) cells.push(value.slice(start))
  return clean ? cells.map(cleanCell) : cells
}

function normaliseHeader(value: string): string {
  return plainMarkup(value)
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

// 正式里程碑表固定为六个有明确含义的列，顺序可换、表头别名可用。
// 三列的工单状态表或简表示例不是产品契约，不能参与里程碑计数。
function tableColumns(cells: string[]): TableColumns | null {
  if (cells.length !== 6) return null
  const headers = cells.map(normaliseHeader)
  const pick = (...names: string[]) => headers.findIndex(header => names.includes(header))
  const id = pick('编号', '里程碑编号')
  const title = pick('里程碑', '里程碑名称')
  // 只接受里程碑计划自己的正式状态列。像“工单状态”这样的列名属于
  // 任务信息，不能让所在表被当作里程碑表计数。
  const status = pick('状态', '验收状态', '当前状态')
  let evidence = pick('验收证据', '证据')
  let remaining = pick('剩余事项', '下一步', '剩余工作')
  let taskIds = pick('关联工单', '工单', '关联任务', '任务')
  if (evidence < 0) evidence = headers.findIndex(header => header.includes('验收证据'))
  if (remaining < 0) remaining = headers.findIndex(header => header.includes('剩余事项'))
  if (taskIds < 0) taskIds = headers.findIndex(header => header.includes('关联工单'))
  const indexes = [id, title, status, evidence, remaining, taskIds]
  if (indexes.some(index => index < 0)) return null
  if (new Set(indexes).size !== indexes.length) return null
  return {id, title, status, evidence, remaining, taskIds}
}

// 项目比 GFM 更严：分隔行必须与表头同列数，每列至少三根横线，冒号可选。
// Marked 接受的两横线分隔行会在这里被排除。
function isSeparatorRow(cells: string[], columns: number): boolean {
  if (cells.length !== columns) return false
  return cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

function cellAt(cells: string[], index: number): string {
  return index >= 0 && index < cells.length ? cells[index] : ''
}

function parseTaskIds(value: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const match of cleanCell(value).matchAll(TASK_ID_PATTERN)) {
    const id = match[0]
    const key = id.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(id)
  }
  return result
}

function stageFromRow(cells: string[], columns: TableColumns): MilestoneStage | null {
  const id = normaliseMilestoneId(cellAt(cells, columns.id))
  if (!validStageId(id)) return null
  const title = plainMarkup(cellAt(cells, columns.title))
  if (!title) return null
  const evidence = cleanCell(cellAt(cells, columns.evidence))
  const remaining = cleanCell(cellAt(cells, columns.remaining))
  const taskIds = parseTaskIds(cellAt(cells, columns.taskIds))
  return {
    id,
    title,
    status: normaliseMilestoneStatus(cellAt(cells, columns.status)),
    evidence,
    remaining,
    taskIds,
    tasks: taskIds.map(taskId => ({id: taskId, title: '', status: ''})),
  }
}

interface MarkdownCell {
  text?: unknown
}

interface MarkdownToken {
  type: string
  raw?: unknown
  text?: unknown
  depth?: number
  tokens?: MarkdownToken[]
  header?: MarkdownCell[]
  rows?: MarkdownCell[][]
}

function markdownTokens(value: string): MarkdownToken[] {
  // 只做词法分析，不渲染 HTML；gfm 打开以识别六列表。
  return markdownLexer(value, {gfm: true}) as MarkdownToken[]
}

// 段落只取自身可见的内联文本，跳过代码和 HTML token。
function plainInlineText(tokens: MarkdownToken[] | undefined): string {
  if (!Array.isArray(tokens)) return ''
  let result = ''
  for (const token of tokens) {
    if (!token || token.type === 'codespan' || token.type === 'code' || token.type === 'html') continue
    if (Array.isArray(token.tokens)) result += plainInlineText(token.tokens)
    else result += text(token.text)
  }
  return result
}

// 正式小节只读顶层 token：代码、HTML、引用、列表及其子节点不会出现在
// 顶层，因此不能提供标题、表头、数据行或“当前优先”。小节在下个同级
// 或更高级标题结束。
function isMilestoneHeading(title: string): boolean {
  return title === MILESTONE_SECTION_TITLE || /^里程碑进度[（(：:]/.test(title)
}

function findMilestoneSection(tokens: MarkdownToken[]): MarkdownToken[] | null {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token?.type !== 'heading' || token.depth !== 2) continue
    if (!isMilestoneHeading(plainMarkup(text(token.text)))) continue
    const section: MarkdownToken[] = []
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const next = tokens[cursor]
      if (next?.type === 'heading' && typeof next.depth === 'number' && next.depth <= token.depth) break
      section.push(next)
    }
    return section
  }
  return null
}

// 当前优先只认顶层正文段落：段首的“当前优先”，或“旧 M06 已结束，
// 当前优先 M07”这类逗号/分号后的明确指定句。表格、引用、列表、代码和
// HTML 示例已由 Marked 分到其他 token；段落内再跳过行内代码和 HTML。
function currentPriorityText(value: string): string | null {
  const paragraph = plainMarkup(value)
  if (!paragraph) return null
  if (paragraph.includes('|')) return null
  const at = paragraph.indexOf('当前优先')
  if (at < 0) return null
  if (at > 0 && !/[，,；;。]\s*$/.test(paragraph.slice(0, at))) return null
  return paragraph.slice(at + '当前优先'.length)
}

function priorityLines(token: MarkdownToken): string[] {
  if (token?.type === 'paragraph') {
    return plainMarkup(Array.isArray(token.tokens)
      ? plainInlineText(token.tokens)
      : text(token.text)).split('\n')
  }
  if (token?.type !== 'table') return []
  // Marked 会把紧跟在表后、不含竖线的普通段落吞进 table.raw；只把这些
  // 尾行当作段落候选，表格数据仍只认原始六列行。
  const tail = text(token.raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .slice(2)
    .filter(line => line.trim() !== '' && !line.includes('|'))
  return markdownTokens(tail.join('\n'))
    .filter(part => part.type === 'paragraph')
    .flatMap(part => priorityLines(part))
}

function parseCurrentId(tokens: MarkdownToken[]): string | null {
  for (const token of tokens) {
    // 段落换行仍按行判断，保留“独占一行的当前优先”这一明确指示。
    for (const line of priorityLines(token)) {
      const priority = currentPriorityText(line)
      if (priority == null) continue
      // 只看关键字之后相邻的编号；“M06 已结束，当前优先 M07”不能取到 M06。
      const tail = priority
        .replace(/^(?:为|是)\s*/, '')
        .replace(/^[\s:：,，;；、\-—–>→/|()（）\[\]【】]+/, '')
      const match = /^M\s*[-_]?\s*\d{1,4}(?![a-z0-9_])/i.exec(tail)
      if (!match) continue
      const id = normaliseMilestoneId(match[0])
      if (validStageId(id)) return id
    }
  }
  return null
}

interface MilestoneTable {
  columns: TableColumns
  rows: string[][]
}

// Marked 按 GFM 会补齐缺格、截断多格，并接受两横线分隔行；项目要求
// 原始行恰为六列、分隔行至少三横线。只对 table.raw 做这一层项目校验。
function milestoneTable(token: MarkdownToken): MilestoneTable | null {
  const headerCells = (Array.isArray(token.header) ? token.header : [])
    .map(cell => cleanCell(cell?.text))
  const columns = tableColumns(headerCells)
  if (!columns) return null
  const lines = text(token.raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => line.trim() !== '')
  if (lines.length < 2) return null
  if (splitTableRow(lines[0]).length !== 6) return null
  if (!isSeparatorRow(splitTableRow(lines[1]), 6)) return null
  const markedRows = Array.isArray(token.rows) ? token.rows : []
  const rows: string[][] = []
  for (let index = 0; index < markedRows.length; index += 1) {
    const rawLine = lines[index + 2]
    const markedRow = markedRows[index]
    if (rawLine == null || !Array.isArray(markedRow)) continue
    // 缺格会被补成六格、多格会被截断；原始六列才进入计数。
    if (splitTableRow(rawLine).length !== 6) continue
    const cells = markedRow.map(cell => cleanCell(cell?.text))
    if (cells.length !== 6) continue
    rows.push(cells)
  }
  return {columns, rows}
}

// 只消费正式小节中的顶层三级标题；其他三级标题终止前一个版本的作用域。
function parseStages(tokens: MarkdownToken[], currentId: string | null, ids?: string[]): ParsedMilestonePlan {
  const versions = new Map<string, {label: string; stages: MilestoneStage[]}>()
  let version: string | undefined
  const stages: MilestoneStage[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token?.type === 'heading' && token.depth === 3) {
      const label = text(token.text).trim()
      version = /^(v\d+(?:\.\d+)*)(?:\s*(?:（[^（）]+）|\([^()]+\)))?$/.exec(label)?.[1]
      if (version && !versions.has(version)) versions.set(version, {label, stages: []})
      continue
    }
    if (token?.type !== 'table') continue
    const table = milestoneTable(token)
    if (!table) continue
    for (const cells of table.rows) {
      if (isSeparatorRow(cells, 6)) continue
      const stage = stageFromRow(cells, table.columns)
      if (!stage || seen.has(stage.id) || (ids && !ids.includes(stage.id))) continue
      seen.add(stage.id)
      if (version) {
        const group = versions.get(version)!
        stage.versionGroup = version
        stage.versionLabel = group.label
        stage.displayId = version === 'v1' ? stage.id : 'M' + (group.stages.length + 1)
        group.stages.push(stage)
      }
      stages.push(stage)
    }
  }
  // 在结构化证据覆盖阶段状态之前，冻结每组的计划计数。
  const groups = [...versions].filter(([, group]) => group.stages.length).map(([id, group]) => ({
    id, label: group.label, stageIds: group.stages.map(stage => stage.id),
    counts: countMilestones(group.stages), verifiedCount: 0,
    hasCurrent: group.stages.some(stage => stage.id === currentId), defaultCollapsed: true,
  }))
  // 混合计划中，未分组的旧阶段也计入全局计划汇总；纯平面旧项目保持原字段。
  if (groups.length) {
    for (const stage of stages) stage.planStatus = stage.status
  }
  const expanded = groups.find(group => group.hasCurrent) ??
    groups.findLast(group => group.counts.inProgress || group.counts.pendingAcceptance)
  if (expanded) expanded.defaultCollapsed = false
  return {stages, groups, currentId}
}

export function parseMilestonePlan(value: unknown, ids?: string[]): ParsedMilestonePlan {
  if (typeof value !== 'string' || !value) return {stages: [], groups: [], currentId: null}
  let tokens: MarkdownToken[]
  try {
    tokens = markdownTokens(value.replace(/^\uFEFF/, ''))
  } catch {
    return {stages: [], groups: [], currentId: null}
  }
  const section = findMilestoneSection(tokens)
  if (!section) return {stages: [], groups: [], currentId: null}
  const current = parseCurrentId(section)
  return parseStages(section, current && ids && !ids.includes(current) ? null : current, ids)
}

// 写入复用顶层 token 和六列判定。原始行必须唯一，避免误改围栏内的同文示例。
export function milestoneLayout(value: string, managedHeader?: string) {
  const lines = value.split(/\r\n|\n|\r/)
  const section = findMilestoneSection(markdownTokens(value.replace(/^\uFEFF/, '')))
  if (!section) throw new Error('里程碑小节缺失')
  const rows = new Map<string, {line: string; index: number; columns: TableColumns; cells: string[]}>()
  let insert = -1
  let managedTables = 0
  let priority = -1
  for (const token of section) {
    const raw = text(token.raw).replace(/\n+$/, '').split('\n')
    if (token.type === 'paragraph' && parseCurrentId([token])) {
      if (priority !== -1 || raw.length !== 1 || !/^当前优先：M\d{2,4}$/.test(raw[0])) priority = -2
      else {
        priority = lines.indexOf(raw[0])
        if (priority < 0 || lines.lastIndexOf(raw[0]) !== priority) priority = -2
      }
    }
    if (token.type !== 'table') continue
    const table = milestoneTable(token)
    if (!table) continue
    const starts = lines.flatMap((line, i) => line === raw[0] &&
      raw.every((part, j) => part === lines[i + j]) ? [i] : [])
    const start = starts.length === 1 ? starts[0] : -1
    const writable = !managedHeader || managedHeader === raw.slice(0, 2).join('\n')
    if (writable) {
      managedTables++
      insert = start < 0 ? -1 : start + 2
    }
    for (let j = 2; j < raw.length; j++) {
      const cells = splitTableRow(raw[j])
      const id = normaliseMilestoneId(cells[table.columns.id])
      if (!validStageId(id)) continue
      const index = start < 0 || cells.length !== 6 || rows.has(id) ? -1 : start + j
      rows.set(id, {index, line: raw[j], columns: table.columns, cells: splitTableRow(raw[j], false)})
      if (writable && index >= 0) insert = index + 1
    }
  }
  return {rows, insert: managedTables === 1 ? insert : -1, priority}
}

function taskList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (record(value) && Array.isArray(value.tasks)) return value.tasks
  return []
}

function taskLookup(tasks: unknown): Map<string, MilestoneTaskRef> {
  const map = new Map<string, MilestoneTaskRef>()
  for (const entry of taskList(tasks)) {
    if (!record(entry) || entry.id == null) continue
    const id = text(entry.id)
    if (!id || map.has(id)) continue
    map.set(id, {
      id,
      title: text(entry.title) || id,
      status: typeof entry.status === 'string' ? entry.status : '',
    })
  }
  return map
}

function resolveStages(
  root: string,
  stages: MilestoneStage[],
  tasks: unknown,
  options: MilestoneEvidenceOptions,
  strict: boolean,
): MilestoneStage[] {
  const lookup = taskLookup(tasks)
  const input = options.evidence === undefined ? readEvidenceFile(root) : options.evidence
  const manifest = evidenceManifest(input)
  const records = input === undefined ? {} : manifest?.milestones ?? null
  const evidenceByStage = new Map(stages.map(stage => [
    stage.id, records && Object.hasOwn(records, stage.id) ? evidenceRecord(records[stage.id]) : null,
  ]))
  const ready = [...evidenceByStage.values()].flatMap(record =>
    record && record.taskIds.every(id => lookup.get(id)?.status === 'done') ? [record.commits] : [])
  const branch = strict ? options.targetBranch : manifest?.targetBranch
  const mismatch = strict && branch !== undefined && branch !== manifest?.targetBranch
  const verified = verifyEvidenceCommits(root, ready, mismatch ? undefined : branch,
    mismatch ? undefined : options.targetCommit, strict)
  return stages.map(stage => {
    const hasEvidence = records === null || Object.hasOwn(records, stage.id)
    const evidence = evidenceByStage.get(stage.id)
    const taskIds = evidence?.taskIds ?? stage.taskIds
    const refs = taskIds.map(taskId => lookup.get(taskId) ?? {id: taskId, title: '', status: ''})
    let acceptance: MilestoneAcceptance = {source: 'plan'}
    if (evidence) {
      const result = verified.get(evidence.commits) ?? 'tasks-not-done'
      acceptance = {source: 'evidence', result, commits: evidence.commits}
    } else if (hasEvidence) {
      acceptance = {source: 'evidence', result: 'invalid-record'}
    }
    return {
      ...stage,
      ...(strict ? {planStatus: stage.status} : {}),
      status: acceptance.source === 'plan'
        ? strict && stage.status === '已验收' ? '待验收' : stage.status
        : acceptance.result === 'verified' ? '已验收' : '待验收',
      taskIds,
      tasks: refs.map(ref => ({id: ref.id, title: ref.title, status: ref.status})),
      acceptance,
    }
  })
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function readEvidenceFile(projectRoot: string): unknown {
  const target = path.join(projectRoot, MILESTONE_EVIDENCE_PATH)
  try {
    const info = lstatSync(target, {throwIfNoEntry: false})
    if (!info) return undefined
    if (!info.isFile() || info.nlink !== 1) return null
    const realTarget = realpathSync(target)
    if (!within(projectRoot, realTarget) || !statSync(realTarget).isFile()) return null
    return JSON.parse(readFileSync(realTarget, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    // 已存在但损坏或无法读取的文件会阻止回退到 Markdown 验收状态。
    return null
  }
}

function readPlan(root: unknown): PlanFile | null {
  if (typeof root !== 'string' || !root.trim()) return null
  let projectRoot: string
  try {
    projectRoot = realpathSync(path.resolve(root))
  } catch {
    return null
  }
  const target = path.resolve(projectRoot, ...MILESTONE_PLAN_PATH.split('/'))
  let realTarget: string
  try {
    realTarget = realpathSync(target)
  } catch {
    return null
  }
  // 固定路径之外不读取；符号链接指向项目外时按缺文档降级。
  if (!within(projectRoot, realTarget)) return null
  try {
    if (!statSync(realTarget).isFile()) return null
    return {
      projectRoot,
      text: readFileSync(realTarget, 'utf8'),
      updatedAt: statSync(realTarget).mtime.toISOString(),
    }
  } catch {
    return null
  }
}

/**
 * 从项目计划读取里程碑，并应用可选的 docs/milestone-acceptance.json。
 * 计划缺失时返回空模型。验收文件损坏时保持待验收。
 */
export function loadMilestones(
  root: string,
  tasks: unknown = [],
  options: MilestoneEvidenceOptions & {ownership?: PlanOwnership | null; enforceOwnership?: boolean} = {},
): MilestoneModel {
  const model = emptyMilestoneModel()
  const strict = options.enforceOwnership || 'ownership' in options
  // 旧入口也必须隔离未完成的发布。无记录时 guardedPlan 只检查元数据。
  const inspected = guardedPlan(root, options.ownership)
  const guarded = strict || inspected.ownership.status === 'recovery_required' ? inspected : undefined
  if (guarded) model.ownership = guarded.ownership
  const plan = guarded ? guarded.plan : readPlan(root)
  if (!plan) return model
  model.path = options.ownership?.path ?? model.path
  const parsed = 'parsed' in plan ? plan.parsed : parseMilestonePlan(plan.text)
  if (!parsed.stages.length && !parsed.currentId) return model
  model.updatedAt = plan.updatedAt
  model.stages = resolveStages(plan.projectRoot, parsed.stages, tasks, options, !!strict)
  const verified = new Set(model.stages.filter(stage =>
    stage.acceptance?.source === 'evidence' && stage.acceptance.result === 'verified').map(stage => stage.id))
  model.groups = parsed.groups.map(group => ({
    ...group, verifiedCount: group.stageIds.filter(id => verified.has(id)).length,
  }))
  model.currentId = parsed.currentId
  model.counts = countMilestones(model.stages)
  return model
}

export function milestoneSignature(model: MilestoneModel | null | undefined): string {
  const source = model && typeof model === 'object' ? model : emptyMilestoneModel()
  const stages = Array.isArray(source.stages) ? source.stages : []
  return JSON.stringify({
    ownership: source.ownership,
    path: text(source.path),
    currentId: source.currentId == null ? '' : text(source.currentId),
    updatedAt: text(source.updatedAt),
    groups: source.groups ?? [],
    stages: stages.map(stage => [
      text(stage?.id), stage?.versionGroup, stage?.versionLabel, stage?.displayId, stage?.planStatus,
      text(stage?.title),
      text(stage?.status),
      text(stage?.evidence),
      text(stage?.remaining),
      Array.isArray(stage?.taskIds) ? stage.taskIds.map(text) : [],
      Array.isArray(stage?.tasks)
        ? stage.tasks.map(task => [text(task?.id), text(task?.title), text(task?.status)])
        : [],
      stage?.acceptance ?? null,
    ]),
  })
}
