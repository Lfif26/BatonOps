import { createHash } from 'node:crypto'
import type { Store } from './store.ts'
import { decodeStoredText, redactAssuranceField, scanReviewDocument, STORED_REDACTED } from './snapshot-summary.ts'

/**
 * 常驻质量审查与 Git 集成角色的证据记录。
 *
 * 本模块只绑定 WorkflowRunner 已创建的角色子工单和真实 Run，不创建任务、
 * 不派发执行，也不改变父工单流程。登记与完成都可重复调用。
 */

export type AssuranceRoleId = 'review' | 'git'
export type RoleReviewDecision = 'pass' | 'changes' | 'blocked'
export type RoleReviewStatus = 'pending' | 'superseded' | 'failed' | RoleReviewDecision

export interface RoleReview {
  id: string
  taskId: string
  runId: string
  childTaskId: string
  childRunId: string | null
  roleId: AssuranceRoleId
  profileId: string
  revision: string
  head: string
  tree: string
  base: string
  targetHead: string
  sessionId: string | null
  status: RoleReviewStatus
  decision: RoleReviewDecision | null
  evidence: string[]
  result: string
  lastError: string
  createdEventSeq: number | null
  finishedEventSeq: number | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export interface FinishedRoleReview extends RoleReview {
  decision: RoleReviewDecision
  status: RoleReviewDecision
  childRunId: string
  sessionId: string
}

export interface RegisterRoleReviewInput {
  taskId: string
  runId: string
  childTaskId: string
  /** 子执行已经返回时可携带；仍以本库 run/task 绑定校验后的记录为准。 */
  childRunId?: string | null
  roleId: AssuranceRoleId | string
  profileId: string
  revision: string
  base: string
  targetHead: string
}

export interface FinishRoleReviewInput {
  childTaskId: string
  childRunId: string
  text: string
}

export interface RoleReviewState {
  /** 每个角色最新一次业务绑定，按 roleId 建索引。 */
  latest: Record<string, RoleReview>
  /** 最新记录在前；同一子工单的多次真实执行都保留。 */
  history: RoleReview[]
}

export interface RoleReviewPromptInput {
  round?: number
  previousFindings?: string[]
  previousSourceCommit?: string
  scopeNote?: string
  resumedSession?: boolean
  platform?: NodeJS.Platform
  checks?: string
  sourceCommit?: string
  target?: string
  roleId: AssuranceRoleId | string
  taskId: string
  runId: string
  revision: string
  base?: string
  targetHead: string
  title?: string
  prompt?: string
  acceptance?: string
  result?: string
  task?: {id?: string; title?: string; prompt?: string; acceptance?: string}
  run?: {id?: string; status?: string; base?: string | null; target?: string | null; result?: string | null}
}

export interface ReviewSession {
  sessionId: string
  profileId: string
  sourceTaskId: string
  adapter: string
  prompt: string
  sourceRunId: string
  revision: string
  snapshotCommit: string
  previousReviewId: string
  previousTurnId: string
}

export interface AssertRoleReviewsInput {
  requiredRoles?: AssuranceRoleId[]
  taskId: string
  runId: string
  revision: string
  targetHead: string
}

export interface RoleReviewAssertion {
  ok: boolean
  applicable: boolean
  taskId: string
  runId: string
  revision: string
  targetHead: string
  roles: Array<{roleId: string; review: RoleReview}>
}

const roles = new Set<AssuranceRoleId>(['review', 'git'])
const decisions = new Set<RoleReviewDecision>(['pass', 'changes', 'blocked'])
const roleTitles: Record<AssuranceRoleId, string> = {review: '代码审查', git: 'Git 集成'}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要填写' + name)
  return value.trim()
}

function roleIdOf(value: unknown): AssuranceRoleId {
  const roleId = text(value, '角色 ID') as AssuranceRoleId
  if (!roles.has(roleId)) throw new Error('不支持的角色审查：' + roleId)
  return roleId
}

function revisionOf(value: unknown): {revision: string; head: string; tree: string} {
  const revision = text(value, '审查版本')
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(revision)
  if (!match) throw new Error('审查版本必须是 head/tree')
  return {revision, head: match[1], tree: match[2]}
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function sanitizeText(value: unknown, forStorage: boolean): string {
  return redactAssuranceField(String(value ?? ''), forStorage ? 'storage' : 'display')
}

export function sanitize(value: unknown): string {
  return sanitizeText(value, false)
}

export function sanitizeForStorage(value: unknown): string {
  return sanitizeText(value, true)
}

export function clipStoredToDisplayLimit(stored: string, limit: number): string {
  let remaining = limit
  let end = 0
  const units = /\[\[已隐藏\]\]|./gsu
  for (let unit; (unit = units.exec(stored)); ) {
    const width = unit[0] === STORED_REDACTED ? '[已隐藏]'.length : unit[0].length
    if (width > remaining) break
    remaining -= width
    end = units.lastIndex
  }
  return stored.slice(0, end).trimEnd()
}

function mapReviewResult(value: unknown, output: 'display' | 'storage') {
  return scanReviewDocument(String(value ?? '').replace(/\r\n/g, '\n'), output)
}

export function sanitizeReviewResult(value: unknown): string {
  return decodeReviewResult(sanitizeReviewResultForStorage(value))
}

export function sanitizeReviewResultForStorage(value: unknown): string {
  return mapReviewResult(value, 'storage').text
}

export function decodeReviewResult(stored: string): string {
  return mapReviewResult(stored, 'display').text
}

function bindingOf(input: {
  taskId: string
  runId: string
  childTaskId: string
  roleId: AssuranceRoleId
  profileId: string
  revision: string
  base: string
  targetHead: string
}): string {
  return digest([input.taskId, input.runId, input.childTaskId, input.roleId, input.profileId,
    input.revision, input.base, input.targetHead])
}

function reviewId(binding: string, childRunId: string | null): string {
  return 'RR-' + digest([binding, childRunId ?? '']).slice(0, 24)
}

function ensureSchema(store: Store): void {
  store.db.exec([
    `CREATE TABLE IF NOT EXISTS role_reviews (
      id TEXT PRIMARY KEY,
      binding TEXT NOT NULL,
      taskId TEXT NOT NULL,
      runId TEXT NOT NULL,
      childTaskId TEXT NOT NULL,
      childRunId TEXT,
      roleId TEXT NOT NULL,
      profileId TEXT NOT NULL,
      revision TEXT NOT NULL,
      head TEXT NOT NULL,
      tree TEXT NOT NULL,
      base TEXT NOT NULL,
      targetHead TEXT NOT NULL,
      sessionId TEXT,
      status TEXT NOT NULL,
      decision TEXT,
      evidence TEXT NOT NULL DEFAULT '[]',
      result TEXT NOT NULL DEFAULT '',
      lastError TEXT NOT NULL DEFAULT '',
      createdEventSeq INTEGER,
      finishedEventSeq INTEGER,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      finishedAt TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS role_reviews_task ON role_reviews(taskId, createdAt)',
    'CREATE INDEX IF NOT EXISTS role_reviews_child ON role_reviews(childTaskId, createdAt)',
    'CREATE INDEX IF NOT EXISTS role_reviews_binding ON role_reviews(binding, childRunId)'
  ].join(';'))
}

function parseEvidence(raw: unknown): string[] {
  try {
    const value = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function rowToReview(row: any): RoleReview {
  const decision = decisions.has(row.decision) ? row.decision as RoleReviewDecision : null
  return {
    id: String(row.id),
    taskId: String(row.taskId),
    runId: String(row.runId),
    childTaskId: String(row.childTaskId),
    childRunId: row.childRunId == null ? null : String(row.childRunId),
    roleId: row.roleId as AssuranceRoleId,
    profileId: String(row.profileId),
    revision: String(row.revision),
    head: String(row.head),
    tree: String(row.tree),
    base: String(row.base),
    targetHead: String(row.targetHead),
    sessionId: row.sessionId == null ? null : String(row.sessionId),
    status: String(row.status) as RoleReviewStatus,
    decision,
    evidence: parseEvidence(row.evidence),
    result: String(row.result ?? ''),
    lastError: String(row.lastError ?? ''),
    createdEventSeq: row.createdEventSeq == null ? null : Number(row.createdEventSeq),
    finishedEventSeq: row.finishedEventSeq == null ? null : Number(row.finishedEventSeq),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    finishedAt: row.finishedAt == null ? null : String(row.finishedAt)
  }
}

function childBinding(store: Store, taskId: string, childTaskId: string, roleId: AssuranceRoleId): any {
  const child = store.task(childTaskId)
  const sourceTaskId = child.sourceTaskId == null ? '' : String(child.sourceTaskId).trim()
  const parentId = child.parentId == null ? '' : String(child.parentId).trim()
  if (sourceTaskId !== taskId && parentId !== taskId) throw new Error('子工单不属于来源工单')
  if (sourceTaskId && sourceTaskId !== taskId) throw new Error('子工单的来源工单不一致')
  if (parentId && parentId !== taskId) throw new Error('子工单的父工单不一致')
  if (child.kind && String(child.kind) !== roleId) throw new Error('子工单不是' + roleTitles[roleId] + '角色')
  return child
}

function childRunIdOf(store: Store, childTaskId: string, value: unknown): string | null {
  if (value == null || value === '') return null
  const childRunId = text(value, '子执行 ID')
  const run = store.run(childRunId)
  if (String(run.taskId) !== childTaskId) throw new Error('子执行不属于该角色工单')
  return childRunId
}

/**
 * 幂等登记一次角色业务绑定。相同配置和子执行复用原记录；新的来源版本或
 * 新的子执行形成新的历史记录。
 */
export function registerRoleReview(store: Store, input: RegisterRoleReviewInput): RoleReview {
  ensureSchema(store)
  const taskId = text(input?.taskId, '来源工单 ID')
  const runId = text(input?.runId, '来源执行 ID')
  const childTaskId = text(input?.childTaskId, '角色子工单 ID')
  const roleId = roleIdOf(input?.roleId)
  const profileId = text(input?.profileId, '执行配置')
  const checked = revisionOf(input?.revision)
  const base = text(input?.base, '子工单底版')
  const targetHead = text(input?.targetHead, '目标分支 head')

  const binding = bindingOf({taskId, runId, childTaskId, roleId, profileId,
    revision: checked.revision, base, targetHead})
  return store.transaction(() => {
    const task = store.task(taskId)
    if (String(task.status) !== 'review') throw new Error('来源工单不在待验收状态')
    const latest = store.latest(taskId)
    if (String(latest.id) !== runId || String(latest.status) !== 'succeeded') {
      throw new Error('只能登记来源工单最新一次成功执行')
    }
    childBinding(store, taskId, childTaskId, roleId)
    const childRunId = childRunIdOf(store, childTaskId, input?.childRunId)
    const id = reviewId(binding, childRunId)
    const exact = store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(id) as any
    if (exact) return rowToReview(exact)
    if (childRunId) {
      const recorded = store.db.prepare(`SELECT * FROM role_reviews
        WHERE binding=? AND childRunId=? ORDER BY rowid DESC LIMIT 1`).get(binding, childRunId) as any
      if (recorded) return rowToReview(recorded)
      // Only a new binding supersedes failed attempts; a profile change is still the same retry.
      const at = new Date().toISOString()
      store.db.prepare(`UPDATE role_reviews SET status='superseded',finishedAt=?,updatedAt=?
        WHERE taskId=? AND runId=? AND childTaskId=? AND roleId=? AND revision=?
          AND status='pending' AND decision IS NULL AND childRunId IS NOT NULL AND childRunId<>?
          AND (NOT EXISTS (SELECT 1 FROM runs WHERE id=role_reviews.childRunId)
            OR EXISTS (SELECT 1 FROM runs WHERE id=role_reviews.childRunId AND taskId=role_reviews.childTaskId
              AND status IN ('failed','lost','cancelled','quota_blocked')
              AND rowid < (SELECT rowid FROM runs WHERE id=?)))`)
        .run(at, at, taskId, runId, childTaskId, roleId, checked.revision, childRunId, childRunId)
      const waiting = store.db.prepare(`SELECT * FROM role_reviews
        WHERE binding=? AND childRunId IS NULL AND status='pending' AND decision IS NULL ORDER BY rowid LIMIT 1`).get(binding) as any
      if (waiting) {
        // A placeholder can predate a retry under another profile. Keep its stable id but order by binding time.
        store.db.prepare(`UPDATE role_reviews SET rowid=(SELECT MAX(rowid)+1 FROM role_reviews),
          childRunId=?,updatedAt=? WHERE id=?`)
          .run(childRunId, at, waiting.id)
        return rowToReview(store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(waiting.id))
      }
    }
    const at = new Date().toISOString()
    const eventSeq = store.event('role.review.bound',
      '已登记' + roleTitles[roleId] + '角色证据', taskId, runId, {
        childTaskId, childRunId, roleId, profileId, revision: checked.revision, base, targetHead
      })
    store.db.prepare(`INSERT INTO role_reviews
      (id,binding,taskId,runId,childTaskId,childRunId,roleId,profileId,revision,head,tree,base,targetHead,
       sessionId,status,decision,evidence,result,lastError,createdEventSeq,finishedEventSeq,createdAt,updatedAt,finishedAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL, 'pending',NULL,'[]','','',?,NULL,?,?,NULL)`).run(
      id, binding, taskId, runId, childTaskId, childRunId, roleId, profileId, checked.revision,
      checked.head, checked.tree, base, targetHead, eventSeq, at, at
    )
    return rowToReview(store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(id))
  })
}

function contextText(value: unknown, limit: number): string {
  return typeof value === 'string' ? sanitize(value).slice(0, limit) : ''
}

export function normalizeScopeNote(value: unknown): string | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error('scopeNote 必须是字符串')
  return sanitize(value).trim().slice(0, 2000).trimEnd() || undefined
}

export function normalizeScopeNoteForStorage(value: unknown): {display?: string; stored?: string} {
  if (value == null) return {}
  if (typeof value !== 'string') throw new Error('scopeNote 必须是字符串')
  const stored = clipStoredToDisplayLimit(sanitizeForStorage(value).trim(), 2000)
  return stored ? {display: decodeStoredText(stored), stored} : {}
}

export function isGitOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
}

/** 为既有 review/git 子工单生成中文角色指令，最后一行固定为可解析的结论。 */
export function roleReviewPrompt(input: RoleReviewPromptInput): string {
  const roleId = roleIdOf(input?.roleId)
  const task = input.task ?? {}
  const run = input.run ?? {}
  const taskId = text(input.taskId || task.id, '来源工单 ID')
  const runId = text(input.runId || run.id, '来源执行 ID')
  const revision = text(input.revision, '审查版本')
  const targetHead = text(input.targetHead, '目标分支 head')
  const title = contextText(input.title ?? task.title, 300)
  const prompt = contextText(input.prompt ?? task.prompt, 8000)
  const acceptance = contextText(input.acceptance ?? task.acceptance, 4000)
  const result = contextText(input.result ?? run.result, 8000)
  const rereview = roleId === 'review' && (input.round ?? 1) >= 2
  const resumed = rereview && input.resumedSession === true
  const lines = [
    '你是' + roleTitles[roleId] + '角色，只处理来源工单 ' + taskId + ' 的本次交付。',
    '来源执行 ' + runId + ' · 待审版本 ' + revision,
    isGitOid(input.sourceCommit) && roleId === 'review'
      ? '本次只读快照提交 ' + input.sourceCommit : '',
    !resumed && input.base && input.sourceCommit ? '当前工作树已经包含交付快照。用 git diff --stat ' + input.base + ' ' +
      input.sourceCommit + ' 和 git diff ' + input.base + ' ' + input.sourceCommit +
      ' 查看本单实际改动。只读核对工单涉及的文件、验收条件和关联证据。' : '',
    input.target ? '核对目标分支 refs/heads/' + input.target + '，请求时的提交为 ' + targetHead + '。' : '',
    !resumed && title ? '工单标题\n' + title : '',
    !resumed && prompt ? '任务说明\n' + prompt : '',
    !resumed && acceptance ? '验收条件\n' + acceptance : '',
    !resumed && input.checks ? '项目中已登记的同轮复核与返工依据\n'+contextText(input.checks,6500) : '',
    !resumed && result ? '来源结果\n' + result : ''
  ]
  if (roleId === 'review') {
    const scopeNote = normalizeScopeNote(input.scopeNote)
    if (scopeNote) lines.push('总控范围修订补充\n' + scopeNote)
    if (rereview) {
      const findings = (input.previousFindings ?? []).slice(0, 12)
        .map(value => contextText(value, 300)).filter(Boolean).join('\n')
      const previousCommit = input.previousSourceCommit
      lines.push(
        '复审轮次：第 ' + input.round + ' 轮',
        '上轮阻塞清单\n' + (findings || '没有可用的上一轮 changes / blocked 记录。'),
        isGitOid(previousCommit) && isGitOid(input.sourceCommit)
          ? '查看返工增量：git diff ' + previousCommit + ' ' + input.sourceCommit : '',
        '聚焦核验上轮阻塞项是否修净，以及返工增量是否引入回归。基于本轮工作树重新取证，按本轮待审版本生成新的 AO_VERDICT。',
        '对未改动旧代码，仅高损失风险可以新增阻塞：权限越界或凭据泄漏、数据损坏或丢失、误删、错误合并、真实主路径崩溃。其余非阻塞边界一律记入 AO_VERDICT.suggestions，写明触发条件和影响。'
      )
    } else {
      lines.push('首轮须按以下 5 维逐文件全量扫齐：① 验收条件、② 权限与凭据脱敏、③ fail-closed 与资源保护、④ 并发与状态机不变量、⑤ 旧数据与缺失输入兼容。禁止找到 1–2 个阻塞项就提前交卷。报告须同时列出已核查且无问题的维度。')
    }
    lines.push(
      '质量审查要求',
      '先对照交付版本、改动与登记的测试范围。相同版本已有可信结果时引用其命令、来源与覆盖范围，仅补能改变本次判定的最小检查。全项目回归由发布环节统一安排。',
      !rereview ? '仅在以下情况返回 changes：违反本单明确验收条件；破坏真实正常使用路径或引入可复现回归；有具体证据表明权限越界、凭据泄漏、数据丢失、状态机/并发核心不变量破坏、写错分支或集成风险。请标明触发方式和影响。' : '',
      '仅由人工构造的历史损坏/畸形旧库组合或已淘汰客户端自行省略现行必填字段触发，且真实正常使用不会遇到、也不造成安全或数据损失的极端情形，记作非阻塞后续建议，不单独判 changes。',
      !rereview ? '纯风格偏好、无关重构和超出本单范围的增强也只是建议。结论为 pass 时说明通过依据；可在 AO_VERDICT 中用可选 suggestions 非空字符串数组（或在正文）记录建议的触发条件与影响，方便总控安排后续版本。' : '',
      '结论为 changes 时指出可定位的修改要求；为 blocked 时指出阻塞条件和已完成的检查。'
    )
  } else {
    lines.push(
      'Git 集成要求',
      '复用本版本已通过的质量记录。本角色仅核对交付版本、目标分支、干净状态和合并可行性。',
      '核实待审 head/tree、子工单底版、目标分支与目标 head，检查分支漂移、未提交改动及合并冲突。证据必须对应具体 ref、路径、命令或冲突信息。',
      '不要执行来源验收或创建其他角色流程；当前目标 head 为 ' + targetHead + '，如已变化应返回 blocked 并写明实际值。'
    )
  }
  const windowsSerial = (input.platform ?? process.platform) === 'win32'
    ? 'Windows 运行约定：请串行逐条调用工具与命令，严禁使用 Promise.allSettled 并行执行多个 exec_command 或 shell 命令，避免 Windows 原生主机死锁。'
    : ''
  lines.push(
    '本角色只能只读核验。若专项测试需要写入临时目录而受到限制，可比对来源提交、测试实现和总控提供的同版本运行记录，注明证据来源。证据不足时可返回 blocked。',
    windowsSerial,
    '判定只允许 pass、changes、blocked。至少写一条具体事实；不得复述凭据，保存时会遮盖敏感值。',
    '最终回答的最后一行必须是单行 AO_VERDICT JSON，之前可以说明过程。',
    'AO_VERDICT ' + JSON.stringify({decision: 'pass', revision, evidence: ['具体检查']})
  )
  return lines.filter(Boolean).join('\n\n')
}

interface Verdict {
  decision: RoleReviewDecision
  evidence: string[]
}

class UnverifiedReviewEvidence extends Error {}

export const roleReviewRevisionMismatchMessage = '审查版本与登记版本不一致'

class RoleReviewRevisionMismatch extends Error {
  readonly diagnostic: {
    parsedRevision: string | null
    registeredRevision: string
    roleReviewId: string
    roleReviewStatus: RoleReviewStatus
  }

  constructor(revision: unknown, record: RoleReview) {
    super(roleReviewRevisionMismatchMessage)
    this.diagnostic = {
      parsedRevision: typeof revision === 'string' ? revision : null,
      registeredRevision: record.revision,
      roleReviewId: record.id,
      roleReviewStatus: record.status
    }
  }
}

function parseVerdict(value: string): any {
  const source = value.replace(/\r\n/g, '\n').trimEnd()
  const candidate = mapReviewResult(source, 'display').candidates.at(-1)
  if (!candidate?.formal || candidate.end !== source.length) throw new Error('审查结果缺少结尾 AO_VERDICT 标志')
  if (!candidate.valid) throw new Error('AO_VERDICT 不是有效 JSON')
  return JSON.parse(source.slice(candidate.jsonStart, candidate.end))
}

const displayReviewPoint = (value: string) => sanitize(value).slice(0, 4000)
const clipReviewPoint = (value: string) => clipStoredToDisplayLimit(value, 4000)
const storedReviewPoint = (value: string) => clipReviewPoint(sanitizeForStorage(value))

function reviewPoints(value: unknown, format: (text: string) => string): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && !!item.trim())
      .map(item => format(item.trim()))
    : []
}

function verdictOf(parsed: ReturnType<typeof parseVerdict>, record: RoleReview): Verdict {
  if (!decisions.has(parsed.decision)) throw new Error('审查结论必须是 pass、changes 或 blocked')
  if (parsed.revision !== record.revision) throw new RoleReviewRevisionMismatch(parsed.revision, record)
  if (!Array.isArray(parsed.evidence)) throw new Error('审查证据必须是数组')
  const evidence = reviewPoints(parsed.evidence, displayReviewPoint)
  if (!evidence.length) throw new Error('审查结果至少需要一条具体事实')
  return {decision: parsed.decision, evidence}
}

function assertFreshReviewEvidence(store: Store, session: ReviewSession, record: RoleReview,
  childRun: {base?: string, nativeTurnId?: string, profile?: {adapter?: string; permissionMode?: string}},
  verdict: Verdict): void {
  if (record.taskId !== session.sourceTaskId || record.runId !== session.sourceRunId ||
      record.revision !== session.revision || record.profileId !== session.profileId ||
      childRun.base !== session.snapshotCommit || childRun.profile?.adapter !== session.adapter ||
      childRun.profile?.permissionMode !== 'read-only') {
    throw new UnverifiedReviewEvidence('复审会话与登记版本或执行配置不匹配')
  }
  if (!session.previousTurnId?.trim() || !childRun.nativeTurnId?.trim() ||
      childRun.nativeTurnId === session.previousTurnId) {
    throw new UnverifiedReviewEvidence('复审缺少可区分于上轮的原生回合')
  }
  const previous = store.db.prepare(`SELECT id, evidence FROM role_reviews
    WHERE id=? AND taskId=? AND roleId='review' AND profileId=? AND sessionId=? AND decision IS NOT NULL`)
    .get(session.previousReviewId ?? null, record.taskId, record.profileId, session.sessionId)
  if (!previous || previous.id === record.id) throw new UnverifiedReviewEvidence('无法核实复审所继承的审查记录')
  // A verified new turn can confirm that a previously reported blocker still exists.
  if (verdict.decision === 'changes') return
  const priorEvidence = new Set(parseEvidence(previous.evidence).map(item => sanitize(item).trim()))
  if (verdict.evidence.every(item => priorEvidence.has(item))) {
    throw new UnverifiedReviewEvidence('复审结论仅复述上轮证据')
  }
}

function normalizedResult(value: unknown): string {
  return String(value ?? '').replace(/\r\n/g, '\n').trim()
}

export function reviewResultHash(value: string): string {
  return createHash('sha256').update(normalizedResult(value)).digest('hex')
}

function invalidEvidence(value: string, format: 'display' | 'stored' | 'storage'): string[] {
  const formatPoint = format === 'display' ? displayReviewPoint : format === 'stored' ? clipReviewPoint : storedReviewPoint
  const source = value.replace(/\r\n/g, '\n').trimEnd()
  const scanned = mapReviewResult(source, format === 'display' ? 'display' : 'storage')
  for (let index = scanned.candidates.length - 1; index >= 0; index--) {
    const candidate = scanned.candidates[index]
    if (!candidate.valid) continue
    const parsed = JSON.parse(source.slice(candidate.jsonStart, candidate.end))
    const evidence = reviewPoints(parsed.evidence, formatPoint)
    if (evidence.length) return evidence.slice(0, 10)
  }
  const safe = scanned.text
  let start = Math.max(0, safe.length - 1600)
  const marker = safe.lastIndexOf(STORED_REDACTED, start - 1)
  if (start > 0 && marker >= 0 && marker + STORED_REDACTED.length > start) start = marker + STORED_REDACTED.length
  const tail = safe.slice(start)
  return [tail ? '无效审查输出末尾：' + tail : '真实执行结果没有可解析的审查证据']
}

/**
 * 用本库真实子 Run 复核绑定并保存角色结论。相同 run 的重放幂等；真实成功
 * 返回但结论无效时记录 blocked，只有新的真实 run 才能重新判定。
 */
export function finishRoleReview(store: Store, input: FinishRoleReviewInput): FinishedRoleReview {
  ensureSchema(store)
  const childTaskId = text(input?.childTaskId, '角色子工单 ID')
  const childRunId = text(input?.childRunId, '角色子执行 ID')
  const childRun = store.run(childRunId)
  if (String(childRun.taskId) !== childTaskId) throw new Error('子执行不属于该角色工单')
  const supplied = text(input?.text, '审查结果')
  const actual = normalizedResult(childRun.result)
  if (!actual) throw new Error('角色子工单还没有真实执行结果')
  if (normalizedResult(supplied) !== actual) throw new Error('审查文本与角色工单的真实执行结果不一致')
  if (String(childRun.status) !== 'succeeded') throw new Error('角色子执行尚未成功返回')
  const actualProfile = childRun.profile && typeof childRun.profile === 'object'
    ? String(childRun.profile.id ?? '').trim() : ''
  if (!actualProfile) throw new Error('角色子执行缺少实际执行配置')
  const sessionId = String(childRun.sessionId ?? '').trim()
  if (!sessionId) throw new Error('角色子执行缺少真实会话记录')

  const prepared = store.transaction(() => {
    const exact = store.db.prepare(`SELECT * FROM role_reviews
      WHERE childTaskId=? AND childRunId=? ORDER BY rowid DESC LIMIT 1`).get(childTaskId, childRunId) as any
    if (exact?.decision) return {row: exact, duplicate: true}
    if (exact && exact.status !== 'pending') throw new Error('角色审查记录已变化，请重新读取后重试')

    let row = exact
    if (!row) {
      row = store.db.prepare(`SELECT * FROM role_reviews
        WHERE childTaskId=? AND status='pending' AND childRunId IS NULL ORDER BY rowid DESC LIMIT 1`)
        .get(childTaskId) as any
    }
    if (!row) {
      const template = store.db.prepare('SELECT * FROM role_reviews WHERE childTaskId=? ORDER BY rowid DESC LIMIT 1')
        .get(childTaskId) as any
      if (!template) throw new Error('该角色工单尚未登记审查绑定')
      childBinding(store, String(template.taskId), childTaskId, String(template.roleId) as AssuranceRoleId)
      if (actualProfile !== String(template.profileId)) throw new Error('角色子执行配置与登记配置不一致')
      const at = new Date().toISOString()
      const id = reviewId(String(template.binding), childRunId)
      store.db.prepare(`INSERT INTO role_reviews
        (id,binding,taskId,runId,childTaskId,childRunId,roleId,profileId,revision,head,tree,base,targetHead,
         sessionId,status,decision,evidence,result,lastError,createdEventSeq,finishedEventSeq,createdAt,updatedAt,finishedAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending',NULL,'[]','','',NULL,NULL,?,?,NULL)`).run(
        id, template.binding, template.taskId, template.runId, childTaskId, childRunId, template.roleId,
        template.profileId, template.revision, template.head, template.tree, template.base, template.targetHead,
        sessionId, at, at
      )
      row = store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(id) as any
    }

    childBinding(store, String(row.taskId), childTaskId, String(row.roleId) as AssuranceRoleId)
    if (actualProfile !== String(row.profileId)) throw new Error('角色子执行配置与登记配置不一致')
    store.db.prepare('UPDATE role_reviews SET childRunId=?,sessionId=?,lastError=?,updatedAt=? WHERE id=?')
      .run(childRunId, sessionId, '', new Date().toISOString(), row.id)
    return {row: store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(row.id) as any, duplicate: false}
  })

  if (prepared.duplicate) return rowToReview(prepared.row) as FinishedRoleReview
  const record = rowToReview(prepared.row)
  const saved = store.get('workflow.reviewResultStored.' + childRunId)
  const stored = typeof saved?.stored === 'string' && saved.hash === reviewResultHash(actual) &&
    normalizedResult(decodeReviewResult(saved.stored)) === actual ? normalizedResult(saved.stored) : undefined
  const result = (stored === undefined ? sanitizeReviewResult(actual) : actual).slice(0, 18000)
  let storedVerdict: ReturnType<typeof parseVerdict> | undefined
  if (stored !== undefined) {
    try { storedVerdict = parseVerdict(stored) }
    catch { /* A matched side record can still contain invalid review output. */ }
  }

  let parsed: ReturnType<typeof parseVerdict>
  let verdict: Verdict
  try {
    parsed = parseVerdict(actual)
    verdict = verdictOf(parsed, record)
    const inherited: ReviewSession | null = record.roleId === 'review'
      ? store.get('workflow.reviewSession.' + childTaskId) : null
    if (inherited?.sessionId === sessionId) assertFreshReviewEvidence(store, inherited, record, childRun, verdict)
  } catch (error) {
    const message = sanitizeForStorage(error instanceof Error ? error.message : String(error))
    const diagnostic = error instanceof RoleReviewRevisionMismatch ? {...error.diagnostic} : undefined
    if (diagnostic?.parsedRevision != null) {
      const revision = storedVerdict?.revision ?? sanitizeForStorage(diagnostic.parsedRevision)
      diagnostic.parsedRevision = clipStoredToDisplayLimit(revision, 256)
    }
    const eventEvidence = error instanceof UnverifiedReviewEvidence ? [message]
      : stored === undefined ? invalidEvidence(actual, 'storage') : invalidEvidence(stored, 'stored')
    const displayEvidence = stored !== undefined || error instanceof UnverifiedReviewEvidence
      ? eventEvidence.map(decodeStoredText) : invalidEvidence(actual, 'display')
    return store.transaction(() => {
      const current = store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(record.id) as any
      if (current?.decision) return rowToReview(current) as FinishedRoleReview
      if (String(current?.status) !== 'pending' || String(current?.childRunId) !== childRunId) {
        throw new Error('角色审查记录已变化，请重新读取后重试')
      }
      const at = new Date().toISOString()
      const eventSeq = store.event('role.review.blocked', message, record.taskId, record.runId, {
        childTaskId, childRunId, roleId: record.roleId, revision: record.revision,
        targetHead: record.targetHead, evidence: eventEvidence, lastError: message, ...(diagnostic ? {diagnostic} : {})
      })
      store.db.prepare(`UPDATE role_reviews SET status='blocked',decision='blocked',evidence=?,result=?,
        lastError=?,finishedEventSeq=?,finishedAt=?,updatedAt=? WHERE id=? AND status='pending'`)
        .run(JSON.stringify(displayEvidence), result, decodeStoredText(message).slice(0, 1000), eventSeq, at, at, record.id)
      return rowToReview(store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(record.id)) as FinishedRoleReview
    })
  }

  const eventVerdict = storedVerdict ?? parsed
  const format = storedVerdict ? clipReviewPoint : storedReviewPoint
  const eventEvidence = reviewPoints(eventVerdict.evidence, format)
  // Historical Runs can already contain display markers. Keep their verdict evidence for repair prompts.
  const displayEvidence = storedVerdict ? eventEvidence.map(decodeStoredText) : verdict.evidence
  const suggestions = reviewPoints(eventVerdict.suggestions, format)
  return store.transaction(() => {
    const current = store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(record.id) as any
    if (current?.decision) return rowToReview(current) as FinishedRoleReview
    if (String(current?.status) !== 'pending' || String(current?.childRunId) !== childRunId) {
      throw new Error('角色审查记录已变化，请重新读取后重试')
    }
    const at = new Date().toISOString()
    const eventSeq = store.event('role.review.finished',
      roleTitles[record.roleId] + '结论：' + verdict.decision, record.taskId, record.runId, {
        childTaskId, childRunId, roleId: record.roleId, revision: record.revision,
        targetHead: record.targetHead, decision: verdict.decision, evidence: eventEvidence,
        ...(suggestions.length ? {suggestions} : {})
      })
    store.db.prepare(`UPDATE role_reviews SET status=?,decision=?,evidence=?,result=?,
      lastError='',finishedEventSeq=?,finishedAt=?,updatedAt=? WHERE id=? AND status='pending'`)
      .run(verdict.decision, verdict.decision, JSON.stringify(displayEvidence), result,
        eventSeq, at, at, record.id)
    return rowToReview(store.db.prepare('SELECT * FROM role_reviews WHERE id=?').get(record.id)) as FinishedRoleReview
  })
}

/** 某角色子工单最新一次业务绑定；没有登记时返回 null。 */
export function roleReviewForChild(store: Store, childTaskId: string): RoleReview | null {
  ensureSchema(store)
  if (typeof childTaskId !== 'string' || !childTaskId.trim()) return null
  const row = store.db.prepare('SELECT * FROM role_reviews WHERE childTaskId=? ORDER BY rowid DESC LIMIT 1')
    .get(childTaskId.trim()) as any
  return row ? rowToReview(row) : null
}

/** 看板读取入口：latest 按角色索引，history 保留全部绑定和执行结果。 */
export function roleReviewState(store: Store, taskId: string): RoleReviewState {
  ensureSchema(store)
  const rows = (typeof taskId === 'string' && taskId.trim()
    ? store.db.prepare('SELECT * FROM role_reviews WHERE taskId=? ORDER BY rowid DESC').all(taskId.trim())
    : []) as any[]
  const history = rows.map(rowToReview)
  return {latest: latestRoleReviews(history), history}
}

/** History is newest first. A pending retry must never inherit an older verdict. */
export function latestRoleReviews<T extends {roleId: string}>(history: readonly T[]): Record<string, T> {
  const latest: Record<string, T> = {}
  for (const row of history) {
    if (!latest[row.roleId]) latest[row.roleId] = row
  }
  return latest
}

export class RoleReviewBlockedError extends Error {
  readonly report: RoleReviewAssertion

  constructor(message: string, report: RoleReviewAssertion) {
    super(message)
    this.name = 'RoleReviewBlockedError'
    this.report = report
  }
}

/**
 * accept 钩子使用。无任何角色记录时保留老项目的人工验收；有记录时只认可
 * 每个角色最新业务绑定中的 pass，Git 还必须匹配当前目标 head。
 */
export function assertRoleReviews(store: Store, input: AssertRoleReviewsInput): RoleReviewAssertion {
  ensureSchema(store)
  const taskId = text(input?.taskId, '来源工单 ID')
  const runId = text(input?.runId, '来源执行 ID')
  const revision = text(input?.revision, '审查版本')
  const targetHead = text(input?.targetHead, '目标分支 head')
  const state = roleReviewState(store, taskId)
  const report: RoleReviewAssertion = {
    ok: true, applicable: state.history.length > 0, taskId, runId, revision, targetHead, roles: []
  }
  for (const roleId of input.requiredRoles ?? Object.keys(state.latest)) {
    const review = state.latest[roleId]
    const fail = (reason: string): never => {
      report.ok=false
      throw new RoleReviewBlockedError('角色审查未通过：' + roleTitles[roleIdOf(roleId)] + reason, report)
    }
    if (!review) fail('尚无验收记录')
    if (review.decision !== 'pass' || review.status !== 'pass') fail('尚未通过')
    if (!review.childRunId) fail('未关联真实子执行')
    if (review.runId !== runId) fail('来源执行不匹配')
    if (review.revision !== revision || review.head + '/' + review.tree !== revision) fail('审查版本不匹配')
    if (review.roleId === 'git' && review.targetHead !== targetHead) fail('目标分支 head 不匹配')
    let childRun: any
    try {
      childRun = store.run(review.childRunId)
    } catch {
      fail('关联子执行已不存在')
    }
    if (String(childRun.taskId) !== review.childTaskId) fail('关联子执行不属于责任工单')
    const latestChildRun = store.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1')
      .get(review.childTaskId) as any
    if (!latestChildRun || String(latestChildRun.id) !== review.childRunId) fail('角色工单已有更新的执行待复核')
    report.roles.push({roleId: review.roleId, review})
  }
  return report
}
