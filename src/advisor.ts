import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Store } from './store.ts'

/**
 * 外部 AI 手动咨询记录。
 *
 * 这里只保存用户准备手动转交的文件路径和用户粘回的外部 AI 答复。模块不读取
 * 项目文件内容，不调用模型，不上传文件，也不提供验收或 Git 合并入口。
 */

export const MANUAL_ADVISOR = Object.freeze({
  id: 'external-ai-manual',
  name: '外部 AI（手动咨询）',
  mode: 'manual' as const,
  externalReference: true as const,
  canAccept: false as const,
  canMerge: false as const,
})

/** 旧记录只在 Gemini Web 手动咨询时期创建，读取时继续显示当时的来源。 */
export const LEGACY_GEMINI_ADVISOR = Object.freeze({
  id: 'gemini-web-4-neon-manual',
  name: 'Gemini Web · 4 Neon（手动咨询）',
  mode: 'manual' as const,
  externalReference: true as const,
  canAccept: false as const,
  canMerge: false as const,
})

const LEGACY_GEMINI_SEND_MARKER = '发送方式\n这是一次手动网页咨询。请由用户自己在 Gemini Web 新建对话并上传下列项目文件'

export const ADVISOR_REFERENCE_LABEL = '外部参考' as const
export const ADVISOR_CAPABILITIES = Object.freeze({
  invokesModel: false,
  uploadsFiles: false,
  readsFileContents: false,
  acceptsWork: false,
  mergesGit: false,
})

export const MAX_ADVISOR_FILES = 12
export const MAX_ADVISOR_QUESTION = 8000
export const MAX_ADVISOR_ANSWER = 60000
export const MAX_ADVISOR_PATH = 512
export const MAX_ADVISOR_TARGET = 80

export type AdvisorStatus = 'pending' | 'answered'

export interface AdvisorAnswer {
  id: string
  consultationId: string
  revision: number
  text: string
  digest: string
  createdAt: string
  externalReference: true
  referenceLabel: typeof ADVISOR_REFERENCE_LABEL
  canAccept: false
  canMerge: false
}

export interface AdvisorConsultationSummary {
  id: string
  requestId: string
  question: string
  files: string[]
  status: AdvisorStatus
  statusLabel: '待回填' | '已回填'
  revision: number
  modelId: string
  modelName: string
  mode: 'manual'
  createdBy: '项目总控'
  externalReference: true
  referenceLabel: typeof ADVISOR_REFERENCE_LABEL
  canAccept: false
  canMerge: false
  createdAt: string
  updatedAt: string
  answeredAt: string | null
  answerCount: number
  latestAnswerPreview: string
  latestAnswerAt: string | null
}

export interface AdvisorConsultation extends AdvisorConsultationSummary {
  prompt: string
  answers: AdvisorAnswer[]
}

export interface AdvisorState {
  model: typeof MANUAL_ADVISOR
  capabilities: typeof ADVISOR_CAPABILITIES
  referenceLabel: typeof ADVISOR_REFERENCE_LABEL
  externalReference: true
  canAccept: false
  canMerge: false
  suggestedFiles: string[]
  pending: AdvisorConsultation[]
  history: AdvisorConsultationSummary[]
  selected: AdvisorConsultation | null
  counts: {pending: number; answered: number}
}

export interface CreateAdvisorConsultationInput {
  question: string
  files?: string[]
  target?: string
  requestId?: string
}

export interface SaveAdvisorAnswerInput {
  id: string
  text: string
  expectedRevision: number
  requestId?: string
}

export interface SaveAdvisorAnswerResult {
  consultation: AdvisorConsultation
  answer: AdvisorAnswer
  duplicate: boolean
  externalReference: true
  referenceLabel: typeof ADVISOR_REFERENCE_LABEL
  canAccept: false
  canMerge: false
}

const credentialSegments = new Set(['.ssh', '.aws', '.azure', '.docker', '.gnupg', '.kube', 'credentials', 'secrets'])
const credentialFiles = new Set([
  '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.htpasswd',
  '.dockercfg', '.envrc', '.yarnrc', '.yarnrc.yml', 'auth.json',
  'credentials.json', 'credentials.yaml', 'credentials.yml',
])
const credentialExtensions = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk', '.kdbx', '.ovpn'])
const sensitiveStems = new Set([
  'token', 'secret', 'password', 'passwd', 'apikey', 'api-key', 'api_key',
  'access-token', 'access_token', 'refresh-token', 'refresh_token', 'private-key', 'private_key',
  '密钥', '凭据', '凭证', '密码', '令牌',
])
function now(): string {
  return new Date().toISOString()
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error('需要填写' + name)
  const text = value.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
  if (!text) throw new Error('需要填写' + name)
  if (text.length > maxLength) throw new Error(name + '不能超过 ' + maxLength + ' 个字符')
  return text
}

function advisorTargetName(value: unknown): string {
  if (value == null || value === '') return MANUAL_ADVISOR.name
  if (typeof value !== 'string') throw new Error('目标外部 AI 无效')
  const name = value.replace(/\0/g, '').replace(/\s+/g, ' ').trim()
  if (!name) return MANUAL_ADVISOR.name
  if (name.length > MAX_ADVISOR_TARGET) throw new Error('目标外部 AI 不能超过 ' + MAX_ADVISOR_TARGET + ' 个字符')
  return name
}

function operationId(value: unknown, prefix: string): string {
  if (value == null || value === '') return prefix + '-' + randomUUID()
  if (typeof value !== 'string') throw new Error('操作 ID 无效')
  const text = value.trim()
  if (!text || text.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(text)) {
    throw new Error('操作 ID 只能包含字母、数字、点、横线、下划线或冒号')
  }
  return text
}

function expectedRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error('需要当前咨询修订号，请刷新后重试')
  return Number(value)
}

function projectRoot(root: string): string {
  if (typeof root !== 'string' || !root.trim()) throw new Error('项目目录无效')
  let real: string
  try {
    real = realpathSync(path.resolve(root))
  } catch {
    throw new Error('项目目录不存在或不可读取')
  }
  if (!statSync(real).isDirectory()) throw new Error('项目路径不是目录')
  return real
}

function withinRoot(rootReal: string, targetReal: string): boolean {
  const relative = path.relative(rootReal, targetReal)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

function credentialPath(segments: string[]): boolean {
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (credentialSegments.has(lower)) return true
  }
  const base = segments[segments.length - 1]?.toLowerCase() ?? ''
  if (/^\.env(?:\.|$)/.test(base)) return true
  if (credentialFiles.has(base)) return true
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(base)) return true
  if (/^(?:service[-_]?account|serviceaccount).*\.json$/.test(base)) return true
  if (/^(?:credentials?|secrets?|auth)(?:[._-].*)?\.(?:json|ya?ml|toml|ini|conf)$/.test(base)) return true
  const extension = path.posix.extname(base)
  const stem = extension ? base.slice(0, -extension.length) : base
  if (sensitiveStems.has(stem) && (!extension || ['.txt', '.env', '.json', '.yaml', '.yml', '.toml', '.ini', '.conf'].includes(extension))) {
    return true
  }
  return credentialExtensions.has(path.posix.extname(base))
}

function safeAdvisorFile(rootReal: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('文件清单需要项目相对路径')
  let raw = value.trim().replace(/\\/g, '/')
  raw = raw.replace(/^\.\/+/, '')
  if (raw.length > MAX_ADVISOR_PATH) throw new Error('文件路径过长：' + raw.slice(0, 120))
  if (raw.includes('\0')) throw new Error('文件路径包含无效字符')
  if (raw.startsWith('/') || raw.startsWith('//') || /^[A-Za-z]:/.test(raw) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    throw new Error('文件清单只接受项目内的相对路径：' + raw)
  }
  const segments = raw.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('文件路径不能越出项目目录：' + raw)
  }
  if (segments.some(segment => segment.includes(':'))) throw new Error('文件路径包含无效字符：' + raw)
  if (segments.some(segment => ['.git', '.ao'].includes(segment.toLowerCase()))) {
    throw new Error('不能把运行数据或 Git 元数据加入咨询：' + raw)
  }
  if (credentialPath(segments)) throw new Error('文件清单不能包含凭据：' + raw)

  const absolute = path.resolve(rootReal, ...segments)
  let link
  try {
    link = lstatSync(absolute)
  } catch {
    throw new Error('项目文件不存在：' + raw)
  }
  if (link.isSymbolicLink() || !link.isFile()) throw new Error('文件清单只接受项目内的普通文件：' + raw)

  let real: string
  try {
    real = realpathSync(absolute)
  } catch {
    throw new Error('项目文件不可读取：' + raw)
  }
  if (!withinRoot(rootReal, real)) throw new Error('文件路径越出项目目录：' + raw)
  if (!statSync(real).isFile()) throw new Error('文件清单只接受普通文件：' + raw)

  const canonical = path.relative(rootReal, real).split(path.sep).join('/')
  const canonicalSegments = canonical.split('/')
  if (canonicalSegments.some(segment => ['.git', '.ao'].includes(segment.toLowerCase())) || credentialPath(canonicalSegments)) {
    throw new Error('文件路径指向不允许上传的内容：' + raw)
  }
  return canonical
}

/** 只检查真实项目中的普通文件，不读取内容。 */
export function validateAdvisorFiles(root: string, files: unknown): string[] {
  if (!Array.isArray(files)) throw new Error('文件清单必须是项目相对路径列表')
  if (files.length > MAX_ADVISOR_FILES) throw new Error('一次咨询最多选择 ' + MAX_ADVISOR_FILES + ' 个项目文件')
  const rootReal = projectRoot(root)
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of files) {
    const safe = safeAdvisorFile(rootReal, value)
    const key = process.platform === 'win32' ? safe.toLowerCase() : safe
    if (seen.has(key)) continue
    seen.add(key)
    result.push(safe)
  }
  return result
}

function safeSuggestion(root: string, relativePath: string): string | null {
  try {
    return validateAdvisorFiles(root, [relativePath])[0] ?? null
  } catch {
    return null
  }
}

/** 默认只建议实际存在的原始需求、README 和开发计划。 */
export function suggestedAdvisorFiles(root: string): string[] {
  const rootReal = projectRoot(root)
  let entries
  try {
    entries = readdirSync(rootReal, {withFileTypes: true})
  } catch {
    throw new Error('项目目录不可读取')
  }
  const markdown = entries.filter(entry => entry.isFile() && /\.(?:md|markdown)$/i.test(entry.name))
  const requirement = markdown
    .filter(entry => entry.name.includes('需求'))
    .sort((left, right) => {
      const original = Number(right.name.includes('原始需求')) - Number(left.name.includes('原始需求'))
      return original || left.name.localeCompare(right.name, 'zh-CN')
    })[0]
  const readme = markdown.find(entry => entry.name.toLowerCase() === 'readme.md')
  const candidates = [requirement?.name, readme?.name, 'docs/开发计划.md'].filter((value): value is string => !!value)
  const result: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const safe = safeSuggestion(rootReal, candidate)
    if (!safe) continue
    const key = process.platform === 'win32' ? safe.toLowerCase() : safe
    if (seen.has(key)) continue
    seen.add(key)
    result.push(safe)
  }
  return result
}

export function buildAdvisorPrompt(questionValue: unknown, filesValue: unknown, targetValue?: unknown): string {
  const question = requiredText(questionValue, '咨询问题', MAX_ADVISOR_QUESTION)
  if (!Array.isArray(filesValue) || filesValue.length > MAX_ADVISOR_FILES ||
    filesValue.some(file => typeof file !== 'string' || !file.trim())) {
    throw new Error('文件清单必须是项目相对路径列表')
  }
  const files = filesValue.map(file => String(file).trim())
  const targetName = advisorTargetName(targetValue)
  const target = targetName === MANUAL_ADVISOR.name ? '任意外部 AI（由用户选择）' : targetName
  const fileLines = files.length
    ? files.map(file => '- ' + file).join('\n')
    : '（本次没有指定项目文件。请在回答中明确说明信息不足的部分。）'
  return [
    '外部 AI 咨询 · ' + targetName,
    '目标外部 AI\n' + target,
    '发送方式\n这是一次手动外部咨询。请由用户自己把下列项目文件和本段文字交给选定的外部 AI，由该外部 AI 直接作答。调度服务不会上传文件、不会调用模型，也不需要 API 密钥。',
    '咨询问题\n' + question,
    '手动转交的项目文件（相对路径）\n' + fileLines,
    '回答要求\n- 只依据用户上传的文件和问题作答，并指明依据的文件路径。\n- 把已确认事实、推断和建议分开；无法核对的内容明确写“无法从所给文件确认”。\n- 给出可执行的建议，但不要声称已经修改文件、执行测试或完成验收。',
    '答复用途\n本次答复会被用户粘回调度并保存为“外部参考”。它可以用于讨论和补充思路，不能作为自动验收、质量结论或 Git 合并授权。',
  ].join('\n\n')
}

function ensureSchema(store: Store): void {
  store.db.exec([
    `CREATE TABLE IF NOT EXISTS advisor_consultations (
      id TEXT PRIMARY KEY,
      requestId TEXT NOT NULL UNIQUE,
      question TEXT NOT NULL,
      files TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      currentAnswerId TEXT,
      modelId TEXT,
      modelName TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      answeredAt TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS advisor_answers (
      id TEXT PRIMARY KEY,
      consultationId TEXT NOT NULL REFERENCES advisor_consultations(id),
      revision INTEGER NOT NULL,
      text TEXT NOT NULL,
      digest TEXT NOT NULL,
      requestId TEXT NOT NULL UNIQUE,
      createdAt TEXT NOT NULL,
      UNIQUE(consultationId,revision),
      UNIQUE(consultationId,digest)
    )`,
    'CREATE INDEX IF NOT EXISTS advisor_consultations_status ON advisor_consultations(status,createdAt)',
    'CREATE INDEX IF NOT EXISTS advisor_answers_consultation ON advisor_answers(consultationId,revision)',
  ].join(';'))
  const fields = store.db.prepare('PRAGMA table_info(advisor_consultations)').all().map(row => String(row.name))
  if (!fields.includes('modelId')) store.db.exec('ALTER TABLE advisor_consultations ADD COLUMN modelId TEXT')
  if (!fields.includes('modelName')) store.db.exec('ALTER TABLE advisor_consultations ADD COLUMN modelName TEXT')
  // 旧记录没有目标 AI 字段，按创建当时的 Gemini Web 手动咨询来源补齐。
  store.db.prepare('UPDATE advisor_consultations SET modelId=?,modelName=? WHERE modelId IS NULL OR modelId=?')
    .run(LEGACY_GEMINI_ADVISOR.id, LEGACY_GEMINI_ADVISOR.name, '')
  store.db.prepare('UPDATE advisor_consultations SET modelName=? WHERE modelName IS NULL OR modelName=?')
    .run(LEGACY_GEMINI_ADVISOR.name, '')
}

function parseFiles(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? '[]'))
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * 旧版提示要求用户在 Gemini Web 新建对话。读取时换成适用于任意外部 AI 的
 * 转交说明，数据库里的原提示、问题、文件、答复版本和模型来源都保持不变。
 *
 * 来源以记录里的 modelId 为准。新咨询的问题正文可能原样引用旧说明，不能用
 * 正文里是否出现旧发送措辞来判断记录来源，否则会把新咨询的目标改成默认值。
 */
function advisorPromptFromRow(row: any): string {
  const prompt = String(row.prompt)
  const modelId = String(row.modelId || '')
  const legacy = !modelId || modelId === LEGACY_GEMINI_ADVISOR.id
  if (!legacy || !prompt.includes(LEGACY_GEMINI_SEND_MARKER)) return prompt
  try {
    return buildAdvisorPrompt(row.question, parseFiles(row.files))
  } catch {
    return prompt
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function answerFromRow(row: any): AdvisorAnswer {
  return {
    id: String(row.id),
    consultationId: String(row.consultationId),
    revision: Number(row.revision),
    text: String(row.text),
    digest: String(row.digest),
    createdAt: String(row.createdAt),
    externalReference: true,
    referenceLabel: ADVISOR_REFERENCE_LABEL,
    canAccept: false,
    canMerge: false,
  }
}

function answersFor(store: Store, consultationId: string): AdvisorAnswer[] {
  return store.db.prepare('SELECT * FROM advisor_answers WHERE consultationId=? ORDER BY revision')
    .all(consultationId).map(answerFromRow)
}

function summaryFromRow(store: Store, row: any): AdvisorConsultationSummary {
  const count = store.db.prepare('SELECT COUNT(*) AS count FROM advisor_answers WHERE consultationId=?').get(row.id) as any
  const latest = row.currentAnswerId
    ? store.db.prepare('SELECT * FROM advisor_answers WHERE id=?').get(row.currentAnswerId) as any
    : null
  const answer = latest ? answerFromRow(latest) : null
  const status = row.status === 'answered' ? 'answered' : 'pending'
  return {
    id: String(row.id),
    requestId: String(row.requestId),
    question: String(row.question),
    files: parseFiles(row.files),
    status,
    statusLabel: status === 'answered' ? '已回填' : '待回填',
    revision: Number(row.revision),
    modelId: String(row.modelId || LEGACY_GEMINI_ADVISOR.id),
    modelName: String(row.modelName || LEGACY_GEMINI_ADVISOR.name),
    mode: MANUAL_ADVISOR.mode,
    createdBy: '项目总控',
    externalReference: true,
    referenceLabel: ADVISOR_REFERENCE_LABEL,
    canAccept: false,
    canMerge: false,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    answeredAt: row.answeredAt == null ? null : String(row.answeredAt),
    answerCount: Number(count?.count ?? 0),
    latestAnswerPreview: answer ? answer.text.slice(0, 600) : '',
    latestAnswerAt: answer?.createdAt ?? null,
  }
}

function consultationFromRow(store: Store, row: any): AdvisorConsultation {
  return {
    ...summaryFromRow(store, row),
    prompt: advisorPromptFromRow(row),
    answers: answersFor(store, String(row.id)),
  }
}

function consultationRow(store: Store, idValue: unknown): any {
  const consultationId = requiredText(idValue, '咨询 ID', 160)
  const row = store.db.prepare('SELECT * FROM advisor_consultations WHERE id=?').get(consultationId) as any
  if (!row) throw new Error('未找到咨询 ' + consultationId)
  return row
}

function sameFiles(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((file, index) => file === right[index])
}

function sameCreationTarget(existing: any, targetName: string, explicitTarget: boolean): boolean {
  const existingTarget = String(existing.modelName || '').trim()
  const modelId = String(existing.modelId || '')
  // 新咨询可以把目标名称写成旧 Gemini 显示名，来源仍以 modelId 区分。
  const legacy = !modelId || modelId === LEGACY_GEMINI_ADVISOR.id
  if (legacy) {
    // 旧版没有目标字段。用同一 requestId 重试时，默认目标或旧 Gemini 来源都算同一次创建。
    return !explicitTarget || targetName === MANUAL_ADVISOR.name || targetName === LEGACY_GEMINI_ADVISOR.name
  }
  return existingTarget === targetName
}

/** 持久化一次咨询草稿。相同 requestId 的重试返回原记录。 */
export function createAdvisorConsultation(store: Store, input: CreateAdvisorConsultationInput): AdvisorConsultation {
  ensureSchema(store)
  const question = requiredText(input?.question, '咨询问题', MAX_ADVISOR_QUESTION)
  const files = input?.files === undefined
    ? suggestedAdvisorFiles(store.root)
    : validateAdvisorFiles(store.root, input.files)
  const targetName = advisorTargetName(input?.target)
  const explicitTarget = typeof input?.target === 'string' && input.target.trim() !== ''
  const requestId = operationId(input?.requestId, 'advisor-create')
  const prompt = buildAdvisorPrompt(question, files, targetName)

  return store.transaction(() => {
    const existing = store.db.prepare('SELECT * FROM advisor_consultations WHERE requestId=?').get(requestId) as any
    if (existing) {
      if (String(existing.question) !== question || !sameFiles(parseFiles(existing.files), files) ||
        !sameCreationTarget(existing, targetName, explicitTarget)) {
        throw new Error('该操作 ID 已用于另一条咨询，请刷新后重试')
      }
      return consultationFromRow(store, existing)
    }

    const at = now()
    const consultationId = 'ADV-' + randomUUID().slice(0, 12)
    store.db.prepare(`INSERT INTO advisor_consultations
      (id,requestId,question,files,prompt,status,revision,currentAnswerId,modelId,modelName,createdAt,updatedAt,answeredAt)
      VALUES(?,?,?,?,?,'pending',1,NULL,?,?,?,?,NULL)`).run(
      consultationId, requestId, question, JSON.stringify(files), prompt, MANUAL_ADVISOR.id, targetName, at, at
    )
    store.event('advisor.created', '已创建外部 AI 咨询，等待用户回填外部 AI 答复', null, null, {
      consultationId,
      modelId: MANUAL_ADVISOR.id,
      modelName: targetName,
      files,
      externalReference: true,
      canAccept: false,
      canMerge: false,
    })
    return consultationFromRow(store, store.db.prepare('SELECT * FROM advisor_consultations WHERE id=?').get(consultationId))
  })
}

/** 回填外部 AI 答复。相同答复或相同 requestId 重试返回原记录，不增加修订。 */
export function saveAdvisorAnswer(store: Store, input: SaveAdvisorAnswerInput): SaveAdvisorAnswerResult {
  ensureSchema(store)
  const row = consultationRow(store, input?.id)
  const text = requiredText(input?.text, '外部 AI 答复', MAX_ADVISOR_ANSWER)
  const revision = expectedRevision(input?.expectedRevision)
  const requestId = operationId(input?.requestId, 'advisor-answer')
  const textDigest = digest(text)

  return store.transaction(() => {
    const current = consultationRow(store, row.id)
    const byRequest = store.db.prepare('SELECT * FROM advisor_answers WHERE requestId=?').get(requestId) as any
    if (byRequest) {
      if (String(byRequest.consultationId) !== String(current.id) || String(byRequest.digest) !== textDigest) {
        throw new Error('该操作 ID 已用于另一条答复，请刷新后重试')
      }
      return {
        consultation: consultationFromRow(store, current),
        answer: answerFromRow(byRequest),
        duplicate: true,
        externalReference: true,
        referenceLabel: ADVISOR_REFERENCE_LABEL,
        canAccept: false,
        canMerge: false,
      }
    }

    const duplicate = store.db.prepare('SELECT * FROM advisor_answers WHERE consultationId=? AND digest=?').get(current.id, textDigest) as any
    if (duplicate) {
      return {
        consultation: consultationFromRow(store, current),
        answer: answerFromRow(duplicate),
        duplicate: true,
        externalReference: true,
        referenceLabel: ADVISOR_REFERENCE_LABEL,
        canAccept: false,
        canMerge: false,
      }
    }
    if (Number(current.revision) !== revision) throw new Error('咨询版本已变化，请刷新后重试')

    const answerRevision = Number(current.revision) + 1
    const answerId = 'ADA-' + randomUUID().slice(0, 12)
    const at = now()
    store.db.prepare(`INSERT INTO advisor_answers
      (id,consultationId,revision,text,digest,requestId,createdAt)
      VALUES(?,?,?,?,?,?,?)`).run(answerId, current.id, answerRevision, text, textDigest, requestId, at)
    const changed = store.db.prepare(`UPDATE advisor_consultations
      SET status='answered',revision=?,currentAnswerId=?,updatedAt=?,answeredAt=?
      WHERE id=? AND revision=?`).run(answerRevision, answerId, at, at, current.id, current.revision)
    if (Number(changed.changes) !== 1) throw new Error('咨询版本已变化，请刷新后重试')
    store.event('advisor.answered', '已保存外部 AI 答复，仅作为外部参考', null, null, {
      consultationId: current.id,
      answerId,
      revision: answerRevision,
      externalReference: true,
      canAccept: false,
      canMerge: false,
    })
    const saved = store.db.prepare('SELECT * FROM advisor_consultations WHERE id=?').get(current.id)
    return {
      consultation: consultationFromRow(store, saved),
      answer: answerFromRow(store.db.prepare('SELECT * FROM advisor_answers WHERE id=?').get(answerId)),
      duplicate: false,
      externalReference: true,
      referenceLabel: ADVISOR_REFERENCE_LABEL,
      canAccept: false,
      canMerge: false,
    }
  })
}

export function getAdvisorConsultation(store: Store, idValue: unknown): AdvisorConsultation {
  ensureSchema(store)
  return consultationFromRow(store, consultationRow(store, idValue))
}

/** 重开面板时同时返回待回填、历史摘要和可选的完整历史记录。 */
export function advisorState(store: Store, input: {id?: string} = {}): AdvisorState {
  const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='advisor_consultations'").get()
  const rows = exists ? store.db.prepare('SELECT * FROM advisor_consultations ORDER BY rowid DESC').all() : []
  const pending = rows.filter(row => row.status !== 'answered').map(row => consultationFromRow(store, row))
  const answered = rows.filter(row => row.status === 'answered')
  const history = answered.map(row => summaryFromRow(store, row))
  if (!exists && input?.id) throw new Error('未找到咨询 ' + requiredText(input.id, '咨询 ID', 160))
  const selected = input?.id ? consultationFromRow(store, consultationRow(store, input.id)) : null
  return {
    model: MANUAL_ADVISOR,
    capabilities: ADVISOR_CAPABILITIES,
    referenceLabel: ADVISOR_REFERENCE_LABEL,
    externalReference: true,
    canAccept: false,
    canMerge: false,
    suggestedFiles: suggestedAdvisorFiles(store.root),
    pending,
    history,
    selected,
    counts: {pending: pending.length, answered: answered.length},
  }
}
