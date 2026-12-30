import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  constants, fsyncSync, linkSync, renameSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs'
import path from 'node:path'
import {
  MILESTONE_PLAN_PATH, MILESTONE_STATUSES, milestoneLayout, parseMilestonePlan,
  type MilestoneStatus, type ParsedMilestonePlan,
} from './milestones.ts'

export const MANAGED_COPY_PATH = 'docs/BatonOps-里程碑.md'
export type Adoption =
  | {mode: 'reference_only'}
  | {mode: 'readonly_display'; ids?: string[]}
  | {mode: 'copy_to_managed' | 'managed_sections'; ids: string[]}

export interface PlanOwnership {
  origin: 'managed' | 'external' | 'unknown'
  path: string
  identity: string
  stamp: string
  revision: number
  digest: string | null
  managedIds: string[]
  rowHashes: Record<string, string>
  priorityHash: string | null
  adoption?: Adoption
  source?: {path: string; identity: string}
}

export interface OwnershipView {
  status: 'absent' | 'recovery_required' | 'external_unapproved' | 'managed' | Adoption['mode']
  message?: string
}

export interface MilestoneChange {
  id: string
  title?: string
  status?: MilestoneStatus
  evidence?: string
  remaining?: string
  taskIds?: string[]
  current?: boolean
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const canonical = (id: string) => typeof id === 'string' && /^M(?:0[1-9]|[1-9]\d{1,3})$/.test(id)
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const identity = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/')
const stamp = (s: BigIntStats) => [s.size, s.mtimeNs, s.ctimeNs].join('/')
const denied = () => new Error('计划归属或授权范围不匹配')
const conflict = (id: string) => new Error('计划编辑冲突：' + id)

class RecoveryRequired extends Error {}

function checkPublication(dir: string, target: string, ownsLock = false) {
  const prefix = path.basename(target).toLowerCase() + '.'
  // locate 已跳过不存在的目录。目录确认存在后，枚举失败不能让旧入口回退读正文。
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (cause) {
    throw new RecoveryRequired('无法检查开发计划的锁文件和原件备份，请恢复目录访问后重试。', {cause})
  }
  for (const entry of entries) {
    const name = entry.toLowerCase()
    if ((!ownsLock && name === prefix + 'ao.lock') ||
        (name.startsWith(prefix) && name.slice(prefix.length).endsWith('.previous'))) {
      throw new RecoveryRequired('开发计划发布未完成，请先确认写入已结束并检查锁文件和原件备份，恢复后再继续。')
    }
  }
}

function locate(root: string, relative: string, create = false) {
  if (!root?.trim() || (relative !== MILESTONE_PLAN_PATH && relative !== MANAGED_COPY_PATH)) throw denied()
  const projectRoot = realpathSync(root)
  const dir = path.join(projectRoot, 'docs')
  if (create && !lstatSync(dir, {throwIfNoEntry: false})) {
    // 禁止切换目录的环境连空 docs 也不创建。
    if (process.platform !== 'linux') process.chdir('.')
    mkdirSync(dir)
  }
  const parent = lstatSync(dir, {bigint: true, throwIfNoEntry: false})
  if (parent && (!parent.ino || !parent.isDirectory() || parent.isSymbolicLink() || path.relative(dir, realpathSync(dir)))) throw denied()
  const target = path.join(projectRoot, relative)
  const stat = lstatSync(target, {bigint: true, throwIfNoEntry: false})
  if (parent) checkPublication(dir, target)
  if (stat && (!stat.isFile() || stat.nlink !== 1n || !stat.ino || path.relative(target, realpathSync(target)))) throw denied()
  return {projectRoot, target, relative, stat, dir, parent}
}

type Location = ReturnType<typeof locate>

function readChecked(file: Location, links = 1n) {
  const before = file.stat
  if (!before) throw denied()
  const fd = openSync(file.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const check = () => {
      const s = fstatSync(fd, {bigint: true})
      if (s.nlink !== links || identity(s) !== identity(before) || stamp(s) !== stamp(before)) throw denied()
    }
    check()
    const bytes = readFileSync(fd)
    check()
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes)) throw denied()
    return text
  } finally { closeSync(fd) }
}

function validScope(ids: string[]) {
  return Array.isArray(ids) && ids.length > 0 && Array.from(ids).every(canonical) && new Set(ids).size === ids.length
}

function validRecord(r: PlanOwnership, file: Location) {
  if (!file.stat || r.identity !== identity(file.stat) || !Number.isSafeInteger(r.revision) || r.revision < 1 ||
      !digest(r.digest) || typeof r.stamp !== 'string' || !/^\d+\/\d+\/\d+$/.test(r.stamp) ||
      !Array.isArray(r.managedIds) || !r.rowHashes ||
      (r.managedIds.length && !validScope(r.managedIds)) ||
      !r.managedIds.every(id => digest(r.rowHashes[id]))) return false
  const a = r.adoption
  if (r.origin === 'managed') {
    if (r.path === MILESTONE_PLAN_PATH) return a === undefined
    return a?.mode === 'copy_to_managed' && validScope(a.ids) && r.source?.path === MILESTONE_PLAN_PATH &&
      a.ids.every(id => r.managedIds.includes(id))
  }
  if (r.origin !== 'external' || r.path !== MILESTONE_PLAN_PATH) return false
  if (a?.mode === 'readonly_display') return a.ids === undefined || validScope(a.ids)
  return a?.mode === 'managed_sections' && validScope(a.ids) &&
    a.ids.length === r.managedIds.length && a.ids.every(id => r.managedIds.includes(id))
}

// 仅返回可展示的状态，可信记录由项目状态层保管，不能从 Markdown 恢复。
export function guardedPlan(root: string, r?: PlanOwnership | null, includeDocument = false,
                            blobFormat?: 'sha1' | 'sha256'): {
  ownership: OwnershipView
  document?: string
  blobId?: string
  plan?: {projectRoot: string; parsed: ParsedMilestonePlan; updatedAt: string}
} {
  try {
    const file = locate(root, r?.path ?? MILESTONE_PLAN_PATH)
    if (!file.stat && file.relative === MILESTONE_PLAN_PATH) return {ownership: {status: 'absent'}}
    if (file.stat && r && r.identity === identity(file.stat) && r.origin === 'external' &&
        r.adoption?.mode === 'reference_only') return {ownership: {status: 'reference_only'}}
    if (file.stat && r && validRecord(r, file) && r.stamp === stamp(file.stat)) {
      const text = readChecked(file)
      const a = r.adoption
      const ids = a?.mode === 'managed_sections' || a?.mode === 'readonly_display' ? a.ids : undefined
      if (hash(text) === r.digest) return {
        ownership: {status: r.adoption?.mode ?? 'managed'},
        ...(includeDocument && !ids ? {document: text} : {}),
        ...(blobFormat ? {blobId: createHash(blobFormat).update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex')} : {}),
        plan: {projectRoot: file.projectRoot, parsed: parseMilestonePlan(text, ids), updatedAt: file.stat.mtime.toISOString()},
      }
    }
  } catch (error) {
    if (error instanceof RecoveryRequired) return {ownership: {status: 'recovery_required', message: error.message}}
  }
  return {ownership: {status: 'external_unapproved', message: '发现已有开发计划，需要我如何使用？'}}
}

const header = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |\n| --- | --- | --- | --- | --- | --- |'
// 表头重排也会改变同一行的语义，不能只比对原始行。
function rowHash(line: string, columns = {id: 0, title: 1, status: 2, evidence: 3, remaining: 4, taskIds: 5}) {
  return hash(JSON.stringify([columns, line]))
}

function template(version: string) {
  if (typeof version !== 'string' || !/^v\d+(?:\.\d+)*$/.test(version)) throw denied()
  return '## 里程碑进度\n\n### ' + version + '\n\n' + header + '\n'
}

function cell(value: string) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw denied()
  return value.replaceAll('\\', '\\\\').replaceAll('|', '\\|')
}

function taskCell(ids: string[]) {
  if (!Array.isArray(ids) || !Array.from(ids).every(id => typeof id === 'string' && /^T-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*$/.test(id))) throw denied()
  return ids.join(' ')
}

function row(change: MilestoneChange) {
  const {id, title, status = '待开始', evidence = '', remaining = '', taskIds = []} = change
  if (!canonical(id) || !title?.trim() || !MILESTONE_STATUSES.includes(status)) throw denied()
  return '|' + [id, title, status, evidence, remaining, taskCell(taskIds)].map(cell).join('|') + '|'
}

function createPlan(root: string, relative: string, text: string, rows: Record<string, string>) {
  const file = locate(root, relative, true)
  if (file.stat) throw denied()
  return {origin: 'managed', path: relative, ...publish(file, null, text, relative), revision: 1,
    digest: hash(text), managedIds: Object.keys(rows), rowHashes: rows, priorityHash: null} satisfies PlanOwnership
}

export function initMilestonePlan(root: string, version = 'v1.1', stages: MilestoneChange[] = []): PlanOwnership {
  if (!Array.isArray(stages) || new Set(stages.map(s => s.id)).size !== stages.length) throw denied()
  let text = template(version)
  const rows: Record<string, string> = {}
  for (const stage of stages) {
    const line = row(stage)
    rows[stage.id] = rowHash(line)
    text += line + '\n'
  }
  if (parseMilestonePlan(text).stages.length !== stages.length) throw denied()
  return createPlan(root, MILESTONE_PLAN_PATH, text, rows)
}

/** 仅在用户明确决定后调用。复制后不再访问来源。 */
export function adoptMilestonePlan(root: string, adoption: Adoption): PlanOwnership {
  const file = locate(root, MILESTONE_PLAN_PATH)
  if (!file.stat) throw denied()
  const r: PlanOwnership = {origin: 'external', path: file.relative, identity: identity(file.stat),
    stamp: stamp(file.stat), revision: 1, digest: null, managedIds: [], rowHashes: {},
    priorityHash: null, adoption: structuredClone(adoption)}
  if (adoption.mode === 'reference_only') return r
  if (!['readonly_display', 'managed_sections', 'copy_to_managed'].includes(adoption.mode) ||
      (!(adoption.mode === 'readonly_display' && adoption.ids === undefined) && !validScope(adoption.ids!))) throw denied()
  const text = readChecked(file)
  r.digest = hash(text)
  if (!adoption.ids) return r
  const layout = milestoneLayout(text)
  const stages = parseMilestonePlan(text, adoption.ids).stages
  const copies: string[] = []
  for (const id of adoption.ids) {
    const entry = layout.rows.get(id)
    const stage = stages.find(s => s.id === id)
    if (!entry || entry.index < 0 || !stage) throw conflict(id)
    if (adoption.mode === 'managed_sections') {
      r.managedIds.push(id)
      r.rowHashes[id] = rowHash(entry.line, entry.columns)
    } else if (adoption.mode === 'copy_to_managed') {
      const line = row({...stage, title: stage.title.replaceAll('\n', '<br>'),
        evidence: stage.evidence.replaceAll('\n', '<br>'), remaining: stage.remaining.replaceAll('\n', '<br>')})
      copies.push(line)
      r.rowHashes[id] = rowHash(line)
    }
  }
  if (copies.length) {
    const copy = createPlan(root, MANAGED_COPY_PATH, template('v1.1') + copies.join('\n') + '\n', r.rowHashes)
    return {...copy, adoption: r.adoption, source: {path: r.path, identity: r.identity}}
  }
  return r
}

// Linux 用目录描述符定位子项。其他平台在同步临界区绑定当前目录，
// 无法 chdir 的 Worker 线程在打开暂存文件前失败。
function withDirectory<T>(file: Location, run: (base: string, check: () => void) => T): T {
  const {dir, parent} = file
  if (!parent) throw denied()
  const check = () => {
    const s = lstatSync(dir, {bigint: true})
    if (!s.isDirectory() || s.isSymbolicLink() || identity(s) !== identity(parent) ||
        path.relative(dir, realpathSync(dir))) throw denied()
  }
  check()
  if (process.platform !== 'linux') {
    const cwd = process.cwd()
    process.chdir(dir)
    try {
      check()
      if (identity(lstatSync('.', {bigint: true})) !== identity(parent)) throw denied()
      return run('.', check)
    } finally { process.chdir(cwd) }
  }
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (identity(fstatSync(fd, {bigint: true})) !== identity(parent)) throw denied()
    return run('/proc/self/fd/' + fd, check)
  } finally { closeSync(fd) }
}

function publish(file: Location, text: string | null, next: string, id: string) {
  return withDirectory(file, (base, check) => {
    const target = path.join(base, path.basename(file.target))
    const tmp = target + '.ao.lock'
    const backup = target + '.' + randomUUID() + '.previous'
    const stat = (name: string) => lstatSync(name, {bigint: true, throwIfNoEntry: false})
    const mode = file.stat ? Number(file.stat.mode & 0o777n) : 0o600
    check()
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode)
    let created: string | undefined
    let moved = false
    let linked = false
    const verify = (name: string, expected: string, content: string, links = 1n) => {
      check()
      const s = stat(name)
      if (!s?.isFile() || s.nlink !== links || identity(s) !== expected ||
          readChecked({...file, target: name, stat: s}, links) !== content) throw conflict(id)
      return s
    }
    try {
      try {
        const opened = fstatSync(fd, {bigint: true})
        created = identity(opened)
        check()
        const pending = stat(tmp)
        if (!opened.ino || !pending?.isFile() || pending.nlink !== 1n || identity(pending) !== created) throw denied()
        // 预检和取得排他锁之间，上一写入者可能留下备份。
        checkPublication(base, target, true)
        writeFileSync(fd, next)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      verify(tmp, created, next)
      if (file.stat && text !== null) {
        const current = verify(target, identity(file.stat), text)
        if (stamp(current) !== stamp(file.stat)) throw conflict(id)
        // 不用 rename 覆盖目标。先移出实际占位文件，再复核，捕获最后一次读取后的人工保存。
        check()
        renameSync(target, backup)
        moved = true
        verify(backup, identity(file.stat), text)
      }
      check()
      linkSync(tmp, target)
      linked = true
      verify(target, created, next, 2n)
      if (moved) verify(backup, identity(file.stat!), text!)
      check()
      unlinkSync(tmp)
      const saved = verify(target, created, next)
      if (moved) {
        check()
        // Node 无法原子地按内容校验并删除。非协作进程仍可能经已打开的
        // 句柄在最后一次 verify 与 unlink 之间写入，普通文件系统无法排除此窗口。
        verify(backup, identity(file.stat!), text!)
        unlinkSync(backup)
        moved = false
      }
      return {identity: created, stamp: stamp(saved)}
    } catch (error) {
      // 若原路径已被另一写入者占用，保留备份，绝不覆盖新文件。
      if (moved) {
        check()
        // 发布后任一复核失败，保留双方版本，不能删除可能已被人工编辑的备份。
        if (linked || stat(target)) throw new Error('计划编辑冲突：' + id + '，请恢复原件备份 ' + path.basename(backup), {cause: error})
        const original = stat(backup)
        if (original?.isFile()) {
          linkSync(backup, target)
          unlinkSync(backup)
        }
      }
      throw error
    } finally {
      check()
      const pending = stat(tmp)
      if (created && pending && identity(pending) === created) unlinkSync(tmp)
    }
  })
}

/** 在项目写事务内传入最新可信记录并持久化返回值。每次只更新一个编号。 */
export function updateMilestonePlan(root: string, r: PlanOwnership, change: MilestoneChange,
                                    expectedRevision = r.revision): PlanOwnership {
  return updateMilestoneBatch(root, r, [change], expectedRevision)
}

// 冻结队列复用单行冲突检查，全部通过后仅发布一次。
export function updateMilestoneBatch(root: string, r: PlanOwnership, changes: MilestoneChange[],
                                     expectedRevision: number, preview = false): PlanOwnership {
  const file = locate(root, r.path)
  if (!validRecord(r, file) || expectedRevision !== r.revision || !changes.length) throw denied()
  for (const {id, current} of changes) {
    if (!canonical(id) || (current !== undefined && typeof current !== 'boolean') ||
        (r.origin !== 'managed' && (r.adoption?.mode !== 'managed_sections' || !r.managedIds.includes(id) || current))) throw denied()
  }
  const original = readChecked(file)
  if (stamp(file.stat!) === r.stamp && hash(original) !== r.digest) throw denied()
  let text = original, record = r
  for (const change of changes) {
    const edited = editRow(text, record, change)
    text = edited.next
    record = edited.record
  }
  if (preview || (text === original && hash(text) === r.digest && stamp(file.stat!) === r.stamp)) return r
  return {...record, ...publish(file, original, text, changes[0].id), revision: r.revision + 1}
}

function editRow(text: string, r: PlanOwnership, change: MilestoneChange) {
  const {id} = change
  const changed = hash(text) !== r.digest
  const layout = milestoneLayout(text, header)
  const entry = layout.rows.get(id)
  const known = r.managedIds.includes(id)
  if (known !== !!entry || (entry && (entry.index < 0 || rowHash(entry.line, entry.columns) !== r.rowHashes[id]))) throw conflict(id)
  let line: string
  if (entry) {
    const {cells, columns} = entry
    if (change.title !== undefined) {
      if (!change.title.trim()) throw denied()
      cells[columns.title] = cell(change.title)
    }
    if (change.status !== undefined) {
      if (!MILESTONE_STATUSES.includes(change.status)) throw denied()
      cells[columns.status] = change.status
    }
    if (change.remaining !== undefined) cells[columns.remaining] = cell(change.remaining)
    if (change.evidence !== undefined) cells[columns.evidence] = cell(change.evidence)
    if (change.taskIds !== undefined) cells[columns.taskIds] = taskCell(change.taskIds)
    line = '|'+ cells.join('|') + '|'
  } else {
    if (layout.insert < 0) throw conflict(id)
    // 整表被原地重写后，没有任一可信行可锚定时不能追加新行。
    if (changed && !r.managedIds.length) {
      const version = /^## 里程碑进度\n\n### (v\d+(?:\.\d+)*)\n/.exec(text)?.[1]
      if (!version || hash(template(version)) !== r.digest || !text.startsWith(template(version))) throw conflict(id)
    }
    if (changed && r.managedIds.length && !r.managedIds.some(key => {
      const existing = layout.rows.get(key)
      return existing && existing.index >= 0 && rowHash(existing.line, existing.columns) === r.rowHashes[key]
    })) throw conflict(id)
    line = row(change)
  }
  const lines = text.split(/(\r\n|\r|\n)/)
  const eol = lines[1] || '\n'
  let priorityHash = r.priorityHash
  const priority = '当前优先：' + id
  if (change.current) {
    if (layout.priority === -2 || (layout.priority < 0 ? null : hash(lines[layout.priority * 2])) !== r.priorityHash ||
        (layout.priority < 0 && parseMilestonePlan(text).currentId)) throw conflict('当前优先')
    if (layout.priority >= 0) lines[layout.priority * 2] = priority
    priorityHash = hash(priority)
  }
  if (entry) lines[entry.index * 2] = line
  else {
    const pos = layout.insert * 2
    if (pos >= lines.length) lines.push(eol, line)
    else lines.splice(pos, 0, line, eol)
  }
  if (change.current && layout.priority < 0) {
    let start = (entry?.index ?? layout.insert) * 2
    while (start > 0 && lines[start - 2].includes('|')) start -= 2
    lines.splice(start, 0, priority, eol, '', eol)
  }
  const next = lines.join('')
  const parsed = parseMilestonePlan(next)
  if (!parsed.stages.some(s => s.id === id) || (change.current && parsed.currentId !== id)) throw conflict(id)
  return {next, record: {...r,
    digest: hash(next), managedIds: known ? r.managedIds : [...r.managedIds, id],
    rowHashes: {...r.rowHashes, [id]: rowHash(line, entry?.columns)}, priorityHash}}
}
