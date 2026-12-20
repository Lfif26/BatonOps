import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const MAX_DOCUMENT_BYTES = 512 * 1024
export const MAX_DIFF_CHARS = 160 * 1024

const markdownExtensions = new Set(['.md', '.markdown', '.mdown', '.mkd'])
const excludedSegments = new Set(['.git', '.ao', 'node_modules'])
const fallbackFileLimit = 4000
const fallbackDepthLimit = 12
const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0

export type DocumentStyle = 'markdown' | 'microsoft' | 'google' | 'custom'

export interface DocumentEntry {
  path: string
  updatedAt: string
}

export interface ListDocumentsOptions {
  includeUntracked?: boolean
}

export interface DocumentHistoryEntry {
  commit: string
  date: string
  subject: string
}

export interface DocumentReadResult extends DocumentEntry {
  text: string
  diff: string
  diffKind: 'working' | 'commit' | 'untracked' | 'none'
  diffTruncated: boolean
  history: DocumentHistoryEntry[]
  commit: string | null
  tracked: boolean
  size: number
  truncated: boolean
  maxBytes: number
  modifiedAt: string
}

export interface DocumentReadOptions {
  maxBytes?: number
}

export interface DocumentSource {
  id: string
  title?: string
  result?: string
  commit?: string
}

export interface DocumentTaskInput {
  module?: any
  source?: DocumentSource | string | null
  style?: string
  template?: string
  requestId?: string
  docs?: Array<string | {path?: string; updatedAt?: string}> | null
  profileId?: string
}

export interface DocumentTaskSpec {
  title: string
  prompt: string
  acceptance: string
  dependencies: string[]
  priority: number
  requestId?: string
  profileId?: string
}

export interface DocumentSettings {
  style: DocumentStyle
  template: string
}

export interface RelatedDocumentTask {
  id: string
  title: string
  status: string
  commit?: string
  updatedAt?: string
}

export interface DocumentLink {
  path: string
  tasks: RelatedDocumentTask[]
}

interface GitResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

const styleAliases: Record<string, DocumentStyle> = {
  md: 'markdown',
  markdown: 'markdown',
  'markdown-style': 'markdown',
  microsoft: 'microsoft',
  ms: 'microsoft',
  'microsoft-style': 'microsoft',
  google: 'google',
  'google-style': 'google',
  custom: 'custom',
  template: 'custom',
}

const styleInstructions: Record<DocumentStyle, string> = {
  markdown: '常规 Markdown 风格：短标题、简短段落、列表、表格和代码块；保持纯 Markdown，不引入额外排版依赖。',
  microsoft: 'Microsoft 风格：先给概述，再按前提、步骤、结果和参考组织；标题层级清晰，措辞正式、简洁、可操作。',
  google: 'Google 风格：面向开发者的任务导向写法；先给结论和操作，使用祈使句、短段落和可扫描列表。',
  custom: '自定义模板风格：严格遵循用户提供的模板和项目已有的标题、字段与章节顺序。',
}

function gitArguments(cwd: string, args: string[]): string[] {
  return ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-C', cwd, ...args]
}

function documentGitEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
}

function runGit(cwd: string, args: string[], maxBuffer = 32 * 1024 * 1024): GitResult {
  const result = spawnSync('git', gitArguments(cwd, args), {
    env: documentGitEnvironment(),
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer,
  })
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    error: result.error as Error | undefined,
  }
}

function gitText(cwd: string, args: string[]): string | null {
  const result = runGit(cwd, args)
  if (result.error || result.status !== 0) return null
  return result.stdout.replace(/\r?\n$/, '')
}

function projectRealRoot(root: unknown): string {
  if (typeof root !== 'string' || !root.trim()) throw new Error('项目目录无效')
  const absolute = path.resolve(root)
  let real: string
  try {
    real = realpathSync.native(absolute)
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

export function normaliseDocumentPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要填写文档路径')
  const raw = value.trim().replace(/\\/g, '/')
  if (raw.includes('\0')) throw new Error('文档路径包含无效字符')
  if (raw.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new Error('只能访问项目内的相对文档路径')
  }
  const relative = path.posix.normalize(raw)
  const segments = relative.split('/')
  if (!relative || relative === '.' || segments.some(segment => !segment || segment === '..')) {
    throw new Error('文档路径不能越出项目目录')
  }
  return relative
}

export function isExcludedDocumentPath(relativePath: string): boolean {
  return String(relativePath).replace(/\\/g, '/').split('/').some(segment => excludedSegments.has(segment.toLowerCase()))
}

export function isMarkdownDocumentPath(relativePath: string): boolean {
  return markdownExtensions.has(path.posix.extname(String(relativePath)).toLowerCase())
}

function allowedRelativePath(relative: string): boolean {
  return Boolean(relative) && !path.isAbsolute(relative) && !isExcludedDocumentPath(relative)
    && relative.split(path.sep).every(segment => segment !== '..'
      && (process.platform !== 'win32' || !/[. ]$|:/.test(segment)))
}

// Apply the same policy to the eventual on-disk name, not only the requested label.
export function isApprovedDocumentTarget(rootReal: string, targetReal: string): boolean {
  const relative = path.relative(rootReal, targetReal)
  return allowedRelativePath(relative) && isMarkdownDocumentPath(relative.split(path.sep).join('/'))
}

interface DocumentTarget { absolute: string; stats: BigIntStats }

function safeTreeTarget(rootReal: string, relativePath: string, isFile: boolean): DocumentTarget | null {
  if (!allowedRelativePath(relativePath.split('/').join(path.sep))) return null
  const absolute = path.resolve(rootReal, ...relativePath.split('/'))
  const relative = path.relative(rootReal, absolute)
  if (!allowedRelativePath(relative) || (isFile && !isApprovedDocumentTarget(rootReal, absolute))) return null
  try {
    const rootStats = lstatSync(rootReal)
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()
      || path.relative(rootReal, realpathSync.native(rootReal))) return null

    const segments = relative.split(path.sep)
    let current = rootReal
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment)
      const leaf = index === segments.length - 1
      const stats = lstatSync(current, {bigint: true})
      if (stats.isSymbolicLink()
        || (leaf && isFile ? !stats.isFile() || stats.nlink !== 1n : !stats.isDirectory())) return null
      const real = realpathSync.native(current)
      // lstat rejects known links; the canonical match also refuses redirected reparse paths.
      if (path.relative(current, real)) return null
      if (leaf) {
        if (isFile && !isApprovedDocumentTarget(rootReal, real)) return null
        return {absolute, stats}
      }
    }
    return null
  } catch {
    return null
  }
}

function safeDocumentTarget(rootReal: string, relativePath: string): DocumentTarget | null {
  if (isExcludedDocumentPath(relativePath) || !isMarkdownDocumentPath(relativePath)) return null
  return safeTreeTarget(rootReal, relativePath, true)
}

function sameDocument(before: BigIntStats, actual: BigIntStats): boolean {
  return actual.isFile() && actual.nlink === 1n && before.ino !== 0n
    && before.dev === actual.dev && before.ino === actual.ino
    && before.size === actual.size && before.mtimeNs === actual.mtimeNs && before.ctimeNs === actual.ctimeNs
}

function readCheckedDocument(rootReal: string, relativePath: string): {buffer: Buffer; stats: BigIntStats} {
  const changed = () => new Error('文档不存在、已变化或路径越出项目目录')
  const candidate = safeDocumentTarget(rootReal, relativePath)
  if (!candidate) throw changed()

  const fd = openSync(candidate.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const check = (stats: BigIntStats) => {
      const current = safeDocumentTarget(rootReal, relativePath)
      if (!current || !sameDocument(candidate.stats, stats) || !sameDocument(current.stats, stats)) throw changed()
    }
    const stats = fstatSync(fd, {bigint: true})
    check(stats)
    const buffer = readFileSync(fd)
    check(fstatSync(fd, {bigint: true}))
    return {buffer, stats}
  } finally {
    closeSync(fd)
  }
}

function lastCommitDate(root: string, relativePath: string): string | null {
  const value = gitText(root, ['log', '-1', '--format=%cI', '--', relativePath])
  return value && value.trim() ? value.trim() : null
}

function gitCandidates(rootReal: string, includeUntracked: boolean): Set<string> | null {
  if (gitText(rootReal, ['rev-parse', '--is-inside-work-tree']) !== 'true') return null
  const top = gitText(rootReal, ['rev-parse', '--show-toplevel'])
  if (!top) return null
  let topReal: string
  try {
    topReal = realpathSync(top)
  } catch {
    return null
  }
  if (!withinRoot(topReal, rootReal)) return null

  const prefix = (gitText(rootReal, ['rev-parse', '--show-prefix']) ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  const args = ['ls-files', '-z', '--cached', '--full-name']
  if (includeUntracked) args.push('--others', '--exclude-standard')
  const listed = runGit(topReal, args)
  if (listed.error || listed.status !== 0) return null

  const candidates = new Set<string>()
  for (const raw of listed.stdout.split('\0')) {
    if (!raw) continue
    const full = raw.replace(/\\/g, '/')
    if (!prefix && full.startsWith('/')) continue
    if (prefix && !full.startsWith(prefix)) continue
    const relative = prefix ? full.slice(prefix.length) : full
    if (!relative || relative.startsWith('/')) continue
    candidates.add(relative)
  }
  return candidates
}

function walkCandidates(rootReal: string): Set<string> {
  const candidates = new Set<string>()

  const walk = (directory: string, prefix: string, depth: number) => {
    if (depth > fallbackDepthLimit || candidates.size >= fallbackFileLimit) return
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (candidates.size >= fallbackFileLimit) break
      const relative = prefix ? prefix + '/' + entry.name : entry.name
      if (isExcludedDocumentPath(relative) || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const target = safeTreeTarget(rootReal, relative, false)
        if (target) walk(target.absolute, relative, depth + 1)
      } else if (entry.isFile() && safeDocumentTarget(rootReal, relative)) {
        candidates.add(relative)
      }
    }
  }

  walk(rootReal, '', 0)
  return candidates
}

export function listDocuments(root: string, options: ListDocumentsOptions = {}): DocumentEntry[] {
  const rootReal = projectRealRoot(root)
  const includeUntracked = options.includeUntracked === true
  const candidates = gitCandidates(rootReal, includeUntracked) ?? (includeUntracked ? walkCandidates(rootReal) : new Set<string>())
  const entries: DocumentEntry[] = []
  const seen = new Set<string>()

  for (const rawPath of candidates) {
    const relativePath = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
    const target = safeDocumentTarget(rootReal, relativePath)
    if (!target) continue
    const key = process.platform === 'win32' ? relativePath.toLowerCase() : relativePath
    if (seen.has(key)) continue
    seen.add(key)
    const updatedAt = lastCommitDate(rootReal, relativePath) ?? target.stats.mtime.toISOString()
    const current = safeDocumentTarget(rootReal, relativePath)
    if (!current || !sameDocument(target.stats, current.stats)) continue
    entries.push({ path: relativePath, updatedAt })
  }

  entries.sort((left, right) => compareText(left.path, right.path))
  return entries
}

type RegularMode = '100644' | '100755'

function trackedFile(root: string, relativePath: string): { mode: RegularMode | null } | null {
  const result = runGit(root, ['ls-files', '--stage', '-z', '--error-unmatch', '--', relativePath])
  if (result.error || result.status !== 0) return null
  for (const entry of result.stdout.split('\0')) {
    const match = /^(100644|100755) [0-9a-f]+ 0\t/.exec(entry)
    if (match) return {mode: match[1] as RegularMode}
  }
  return {mode: null}
}

function readHistory(root: string, relativePath: string): DocumentHistoryEntry[] {
  const result = runGit(root, ['log', '-n', '8', '--format=%H%x1f%cI%x1f%s%x1e', '--', relativePath])
  if (result.error || result.status !== 0) return []
  return result.stdout
    .split('\x1e')
    .map(record => record.replace(/^\r?\n/, '').trim())
    .filter(Boolean)
    .map(record => {
      const [commit = '', date = '', subject = ''] = record.split('\x1f')
      return { commit: commit.trim(), date: date.trim(), subject: subject.trim() }
    })
    .filter(entry => entry.commit && entry.date)
}

function normaliseSnapshot(root: string, relativePath: string, buffer: Buffer, head?: Buffer): Buffer {
  const hasCrlf = buffer.includes('\r\n') && !buffer.includes(0) && !head?.includes('\r\n')
  const hasIdent = buffer.includes('$Id:')
  if (!hasCrlf && !hasIdent) return buffer
  // Use only Git's built-in classifications; never invoke worktree clean or smudge drivers.
  const attrs = runGit(root, ['check-attr', '--cached', '-z', 'text', 'eol', 'ident', '--', relativePath])
  if (attrs.error || attrs.status !== 0) return buffer
  const [,,text,,,eol,,,ident] = attrs.stdout.split('\0')

  if (hasIdent && ident === 'set') {
    const expanded = buffer.toString('latin1')
    const contracted = expanded.replace(/\$Id:[^$\n]*\$/g, '$Id$')
    if (contracted !== expanded) buffer = Buffer.from(contracted, 'latin1')
  }
  if (!hasCrlf || text === 'unset') return buffer
  const explicitText = ['set', 'auto'].includes(text) || ['lf', 'crlf'].includes(eol)
  if (!explicitText && !['true', 'input'].includes(gitText(root, ['config', '--get', 'core.autocrlf']) ?? '')) return buffer

  const normalised = Buffer.allocUnsafe(buffer.length)
  let size = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 13 || buffer[index + 1] !== 10) normalised[size++] = buffer[index]
  }
  return normalised.subarray(0, size)
}


// Git's worktree diff would reopen the path outside our checked file handle.
// Compare a private snapshot of the checked bytes against HEAD's stored blob instead.
function snapshotDiff(root: string, relativePath: string, buffer: Buffer, fileMode: bigint,
  indexMode: RegularMode | null): string | null {
  const prefix = gitText(root, ['rev-parse', '--show-prefix'])
  if (prefix === null) return null
  const fullPath = prefix + relativePath
  const tree = runGit(root, ['ls-tree', '-z', '--full-tree', 'HEAD', '--', fullPath])
  if (tree.error || tree.status !== 0) return null
  let head: Buffer | undefined
  let headMode: RegularMode | undefined
  if (tree.stdout) {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t/.exec(tree.stdout)
    if (!match) return null
    headMode = match[1] as RegularMode
    const result = spawnSync('git', gitArguments(root, ['cat-file', 'blob', match[2]]), {
      env: documentGitEnvironment(), windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    })
    if (result.error || result.status !== 0) return null
    head = result.stdout
  }
  const patchHeader = 'diff --git a/' + fullPath + ' b/' + fullPath
  // When core.filemode is off (including typical Windows repos), Git keeps the index mode.
  // Otherwise use the already checked descriptor's execute bit, not a second path lookup.
  const trustWorkMode = indexMode && gitText(root, ['config', '--bool', '--get', 'core.filemode']) !== 'false'
  const mode: RegularMode | null = trustWorkMode ? (fileMode & 0o100n ? '100755' : '100644') : indexMode
  const modeLines = headMode && mode && headMode !== mode ? '\nold mode ' + headMode + '\nnew mode ' + mode : ''
  const working = head?.equals(buffer) ? buffer : normaliseSnapshot(root, relativePath, buffer, head)
  if (head?.equals(working)) return modeLines ? patchHeader + modeLines + '\n' : ''

  const scratch = mkdtempSync(path.join(path.resolve(tmpdir()), 'ao-doc-diff-'))
  try {
    // Use fixed names so the requested path cannot address unrelated temporary files.
    const before = path.join(scratch, 'before')
    const after = path.join(scratch, 'after')
    if (head) writeFileSync(before, head)
    writeFileSync(after, working)
    const result = runGit(scratch, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv',
      '--', head ? 'before' : '/dev/null', 'after'])
    if (result.error || (result.status !== 0 && result.status !== 1)) return null
    return result.stdout.split('\n').map(line => {
      if (line.startsWith('diff --git ')) return patchHeader + modeLines
      if (!head && mode && line.startsWith('new file mode ')) return 'new file mode ' + mode
      if (mode && line.startsWith('index ')) {
        return line.replace(/ 100(?:644|755)$/, modeLines ? '' : ' ' + mode)
      }
      if (line === '--- a/before') return '--- a/' + fullPath
      if (line === '+++ b/after') return '+++ b/' + fullPath
      return line
    }).join('\n')
  } finally {
    rmSync(path.join(scratch, 'before'), {force: true})
    rmSync(path.join(scratch, 'after'), {force: true})
    rmdirSync(scratch)
  }
}

function readDiff(root: string, relativePath: string, index: ReturnType<typeof trackedFile>, lastCommit: string | null,
  buffer: Buffer, fileMode: bigint): { diff: string; diffKind: DocumentReadResult['diffKind']; diffTruncated: boolean } {
  if (!index) return { diff: '', diffKind: 'untracked', diffTruncated: false }

  let diff = snapshotDiff(root, relativePath, buffer, fileMode, index.mode) ?? ''
  let kind: DocumentReadResult['diffKind'] = diff.trim() ? 'working' : 'none'
  if (!diff.trim()) {
    // 工作区没有差异时，展示文档最近一次提交中的改动。
    const result = runGit(root, ['show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', lastCommit ?? 'HEAD', '--', relativePath])
    diff = result.status === 0 ? result.stdout.replace(/^\n+/, '') : ''
    kind = diff.trim() ? 'commit' : 'none'
  }
  const truncated = diff.length > MAX_DIFF_CHARS
  if (truncated) diff = diff.slice(0, MAX_DIFF_CHARS) + '\n……差异内容已截断。'
  return { diff, diffKind: kind, diffTruncated: truncated }
}

function decodeSlice(buffer: Buffer, maxBytes: number, truncated: boolean): string {
  if (!truncated) return buffer.toString('utf8')
  let end = maxBytes
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

export function readDocument(root: string, relativePath: string, options: DocumentReadOptions = {}): DocumentReadResult {
  const rootReal = projectRealRoot(root)
  const safePath = normaliseDocumentPath(relativePath)
  if (isExcludedDocumentPath(safePath)) throw new Error('不能读取项目运行数据或依赖目录中的文档')
  if (!isMarkdownDocumentPath(safePath)) throw new Error('只支持读取 Markdown 文档')

  const {buffer, stats} = readCheckedDocument(rootReal, safePath)
  const requested = Number(options.maxBytes)
  const maxBytes = Number.isFinite(requested) && requested > 0
    ? Math.min(32 * 1024 * 1024, Math.floor(requested))
    : MAX_DOCUMENT_BYTES
  const truncated = buffer.length > maxBytes
  const text = decodeSlice(buffer, maxBytes, truncated)
  const index = trackedFile(rootReal, safePath)
  const history = readHistory(rootReal, safePath)
  const diff = readDiff(rootReal, safePath, index, history[0]?.commit ?? null, buffer, stats.mode)

  return {
    path: safePath,
    text,
    updatedAt: history[0]?.date ?? stats.mtime.toISOString(),
    diff: diff.diff,
    diffKind: diff.diffKind,
    diffTruncated: diff.diffTruncated,
    history,
    commit: history[0]?.commit ?? null,
    tracked: index !== null,
    size: buffer.length,
    truncated,
    maxBytes,
    modifiedAt: stats.mtime.toISOString(),
  }
}

export function normaliseDocumentStyle(value: unknown, fallback: DocumentStyle = 'markdown'): DocumentStyle {
  if (value == null || value === '') return fallback
  const key = String(value).trim().toLowerCase()
  const style = styleAliases[key]
  if (!style) throw new Error('不支持的文档风格：' + String(value) + '（可选 markdown、microsoft、google、custom）')
  return style
}

export function normaliseDocumentSettings(value: unknown): DocumentSettings {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  let style: DocumentStyle = 'markdown'
  try {
    style = normaliseDocumentStyle(record.style, 'markdown')
  } catch {
    style = 'markdown'
  }
  const template = typeof record.template === 'string' ? record.template.slice(0, 20000) : ''
  return { style, template }
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normaliseSource(value: DocumentTaskInput['source']): DocumentSource | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    const id = value.trim()
    if (!id) return null
    return { id }
  }
  if (typeof value !== 'object') throw new Error('来源任务格式无效')
  const id = cleanText((value as DocumentSource).id)
  if (!id) throw new Error('来源任务需要 ID')
  return {
    id,
    title: cleanText((value as DocumentSource).title),
    result: typeof (value as DocumentSource).result === 'string' ? (value as DocumentSource).result : '',
    commit: cleanText((value as DocumentSource).commit),
  }
}

function normaliseModule(value: any): { id: string; title: string; instructions: string; style?: unknown; template?: unknown; profileId?: string } {
  if (typeof value === 'string') return { id: value.trim() || 'documents', title: value.trim() || '文档 Agent', instructions: '' }
  if (!value || typeof value !== 'object') return { id: 'documents', title: '文档 Agent', instructions: '' }
  return {
    id: cleanText(value.id) || 'documents',
    title: cleanText(value.title) || cleanText(value.name) || '文档 Agent',
    instructions: cleanText(value.instructions) || cleanText(value.prompt),
    style: value.style,
    template: value.template,
    profileId: cleanText(value.profileId) || cleanText(value.profile),
  }
}

function normaliseDocs(value: DocumentTaskInput['docs']): Array<{ path: string; updatedAt: string }> {
  if (!Array.isArray(value)) return []
  const result: Array<{ path: string; updatedAt: string }> = []
  const seen = new Set<string>()
  for (const item of value) {
    const rawPath = typeof item === 'string' ? item : item && typeof item === 'object' ? item.path : ''
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue
    const safePath = normaliseDocumentPath(rawPath)
    if (isExcludedDocumentPath(safePath) || !isMarkdownDocumentPath(safePath)) continue
    const key = process.platform === 'win32' ? safePath.toLowerCase() : safePath
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      path: safePath,
      updatedAt: typeof item === 'object' && item && typeof item.updatedAt === 'string' ? item.updatedAt : '',
    })
    if (result.length >= 80) break
  }
  return result.sort((left, right) => compareText(left.path, right.path))
}

function deriveRequestId(moduleId: string, source: DocumentSource | null, style: DocumentStyle): string | undefined {
  if (!source) return undefined
  const commit = source.commit ? source.commit.slice(0, 12) : ''
  return ['doc', moduleId, source.id, commit, style].filter(Boolean).join(':').replace(/[^a-zA-Z0-9._:-]+/g, '-').slice(0, 160)
}

export function makeDocumentTask(input: DocumentTaskInput = {}): DocumentTaskSpec {
  const module = normaliseModule(input.module)
  const source = normaliseSource(input.source)
  const style = normaliseDocumentStyle(input.style ?? module.style, 'markdown')
  const template = cleanText(input.template ?? module.template)
  if (style === 'custom' && !template) throw new Error('自定义文档风格需要填写模板')
  const docs = normaliseDocs(input.docs)
  const requestId = input.requestId == null
    ? deriveRequestId(module.id, source, style)
    : cleanText(input.requestId)
  if (input.requestId != null && !requestId) throw new Error('文档更新请求 ID 不能为空')

  const sourceBlock = source
    ? [
        '来源任务',
        'ID：' + source.id,
        source.title ? '标题：' + source.title : '',
        source.commit ? '提交：' + source.commit : '',
        source.result ? '结果：' + source.result.slice(0, 4000) : '',
      ].filter(Boolean).join('\n')
    : '来源任务\n本次没有指定里程碑来源。只根据当前仓库和已有文档中可核实的事实维护文档；没有实际变化时不要创建空洞的变更记录。'

  const docsBlock = docs.length
    ? [
        '已有项目文档',
        ...docs.map(doc => '- ' + doc.path + (doc.updatedAt ? '（更新于 ' + doc.updatedAt + '）' : '')),
        '只修改与本次变化直接相关的文件；未涉及的文档保持原样，沿用现有目录、标题和章节结构，不要每次重写全套文档。',
      ].join('\n')
    : '已有项目文档\n当前没有可用的 Markdown 文档。只有在本来源确实产生需要记录的变化时，才按最小必要新建文件；不要固定生成一整套文档。'

  const moduleBlock = module.instructions
    ? '模块要求\n' + module.instructions.slice(0, 4000)
    : ''

  const prompt = [
    '请为这个项目更新 Markdown 文档。',
    sourceBlock,
    moduleBlock,
    docsBlock,
    '写作风格\n' + styleInstructions[style] + (template ? '\n\n自定义模板/约束\n' + template : ''),
    '事实边界\n只使用来源任务结果、对应 Git 提交、仓库中实际存在的代码、配置、测试和文档。无法核实的内容不要写成结论，也不要编造命令、路径、功能、数据或变更。',
    '交付方式\n在调度分配的独立 Git 工作树中修改文档，不直接改主工作树；完成后报告改动文件、实际运行过的检查命令和结果，交由总控验收。',
  ].filter(Boolean).join('\n\n')

  const acceptance = [
    '差异只涉及与来源变化直接相关的文档，未涉及的文档保持原样。',
    '保留项目现有目录和文件结构；只有确有必要时才新建文档。',
    '命令、路径、配置、结论均可在仓库或来源任务中核实，不包含编造内容。',
    '在独立工作树中完成，并报告实际检查命令和结果。',
  ].join('\n')

  const spec: DocumentTaskSpec = {
    title: source
      ? '更新项目文档 · ' + (source.title || source.id).replace(/\r?\n/g, ' ').slice(0, 120)
      : '更新项目文档',
    prompt,
    acceptance,
    dependencies: source ? [source.id] : [],
    priority: 0,
  }
  if (requestId) spec.requestId = requestId
  const profileId = cleanText(input.profileId) || module.profileId
  if (profileId) spec.profileId = profileId
  return spec
}

export function documentSourceFromSnapshot(snapshot: any): DocumentSource | null {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : []
  if (!tasks.length) return null

  const candidates = tasks.map((task: any, index: number) => {
    const taskRuns = runs
      .filter((run: any) => run && run.taskId === task?.id)
      .sort((left: any, right: any) => String(right.updatedAt ?? right.startedAt ?? '').localeCompare(String(left.updatedAt ?? left.startedAt ?? '')))
    return { task, run: taskRuns[0], order: index }
  })

  const rank: Record<string, number> = { done: 0, review: 1 }
  const chosen = candidates
    .filter(entry => entry.task && entry.task.status && Object.hasOwn(rank, String(entry.task.status)))
    .sort((left, right) => {
      const status = (rank[String(left.task.status)] ?? 9) - (rank[String(right.task.status)] ?? 9)
      if (status) return status
      const time = String(right.run?.updatedAt ?? right.task.updatedAt ?? '').localeCompare(String(left.run?.updatedAt ?? left.task.updatedAt ?? ''))
      return time || left.order - right.order
    })[0]

  if (!chosen) return null
  return {
    id: String(chosen.task.id),
    title: cleanText(chosen.task.title),
    result: typeof chosen.run?.result === 'string' ? chosen.run.result : '',
    commit: cleanText(chosen.run?.commitHash) || cleanText(chosen.task.commit),
  }
}

function taskMentionsDocument(task: any, runs: any[], relativePath: string): boolean {
  const lowerPath = relativePath.toLowerCase()
  const base = lowerPath.split('/').at(-1) ?? lowerPath
  const pieces = [task?.title, task?.prompt, task?.acceptance, task?.result, task?.error]
  if (Array.isArray(task?.docs)) {
    for (const doc of task.docs) pieces.push(typeof doc === 'string' ? doc : doc?.path)
  }
  for (const run of runs) {
    if (run?.taskId !== task?.id) continue
    pieces.push(run.result, run.error, run.cwd)
  }
  const haystack = pieces.filter(value => typeof value === 'string').join('\n').toLowerCase().replace(/\\/g, '/')
  return haystack.includes(lowerPath) || (base.length > 3 && haystack.includes(base))
}

export function relatedDocumentTasks(files: DocumentEntry[], snapshot: any): DocumentLink[] {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : []
  const links: DocumentLink[] = []

  for (const file of Array.isArray(files) ? files : []) {
    const matches = tasks
      .filter(task => task && task.id != null && taskMentionsDocument(task, runs, file.path))
      .map(task => {
        const latest = runs
          .filter((run: any) => run?.taskId === task.id)
          .sort((left: any, right: any) => String(right.updatedAt ?? right.startedAt ?? '').localeCompare(String(left.updatedAt ?? left.startedAt ?? '')))[0]
        return {
          id: String(task.id),
          title: cleanText(task.title) || String(task.id),
          status: cleanText(task.status) || 'unknown',
          commit: cleanText(latest?.commitHash) || cleanText(task.commit),
          updatedAt: cleanText(latest?.updatedAt) || cleanText(task.updatedAt),
        }
      })
    if (matches.length) {
      matches.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
      links.push({ path: file.path, tasks: matches })
    }
  }
  return links
}

export interface DocumentServiceOptions {
  root: string
  store?: { get?: (key: string, fallback?: any) => any; set?: (key: string, value: any) => void }
  snapshot?: () => any
  createTask?: (spec: DocumentTaskSpec) => any
  module?: any
}

export interface DocumentService {
  list(): { files: DocumentEntry[]; links: DocumentLink[]; settings: DocumentSettings }
  read(params: string | { path?: string }): DocumentReadResult
  settings(params?: { style?: string; template?: string }): DocumentSettings
  request(params?: { requestId?: string; style?: string; template?: string; source?: DocumentSource | string | null; docs?: DocumentTaskInput['docs']; profileId?: string }): any
  handle(method: string, params?: any): any
}

export function createDocumentService(options: DocumentServiceOptions): DocumentService {
  let localSettings: DocumentSettings = { style: 'markdown', template: '' }

  const currentSettings = (): DocumentSettings => {
    if (options.store?.get) {
      try {
        return normaliseDocumentSettings(options.store.get('documents.settings', localSettings))
      } catch {
        return { ...localSettings }
      }
    }
    return { ...localSettings }
  }

  const saveSettings = (value: DocumentSettings): DocumentSettings => {
    localSettings = value
    if (options.store?.set) options.store.set('documents.settings', value)
    return { ...value }
  }

  const snapshotNow = (): any => {
    if (typeof options.snapshot !== 'function') return null
    try {
      return options.snapshot()
    } catch {
      return null
    }
  }

  const service: DocumentService = {
    list() {
      const files = listDocuments(options.root, {includeUntracked: true})
      return { files, links: relatedDocumentTasks(files, snapshotNow()), settings: currentSettings() }
    },
    read(params) {
      const relativePath = typeof params === 'string' ? params : params?.path
      return readDocument(options.root, String(relativePath ?? ''))
    },
    settings(params = {}) {
      const previous = currentSettings()
      const style = normaliseDocumentStyle(params.style ?? previous.style, previous.style)
      const template = params.template === undefined ? previous.template : String(params.template ?? '').slice(0, 20000)
      if (style === 'custom' && !template.trim()) throw new Error('自定义文档风格需要填写模板')
      return saveSettings({ style, template })
    },
    request(params = {}) {
      const settings = currentSettings()
      const source = params.source === undefined ? documentSourceFromSnapshot(snapshotNow()) : params.source
      const files = listDocuments(options.root, {includeUntracked: true})
      const spec = makeDocumentTask({
        module: options.module ?? 'documents',
        source,
        style: params.style ?? settings.style,
        template: params.template ?? settings.template,
        requestId: params.requestId,
        docs: params.docs ?? files,
        profileId: params.profileId,
      })
      return options.createTask ? options.createTask(spec) : spec
    },
    handle(method, params = {}) {
      switch (method) {
        case 'docs.list':
          return service.list()
        case 'docs.read':
          return service.read(params)
        case 'docs.request':
          return service.request(params)
        case 'docs.settings':
          return service.settings(params)
        default:
          throw new Error('未知文档操作 ' + method)
      }
    },
  }

  if (options.store?.get) {
    try {
      localSettings = currentSettings()
    } catch {}
  }
  return service
}
