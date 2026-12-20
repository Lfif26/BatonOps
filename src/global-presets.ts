// 本机共享执行预设。只在用户显式保存时写入，读取不存在的位置不会创建文件。
// 文件只保留可移植字段；凭据、账户、用户目录、可执行路径和适配器私有的非布尔
// 字段都在保存前被剔除。多个项目进程通过独占锁和修订号串行更新同一文件。
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { portableWorkdir } from './execution-workdir.ts'

export interface SharedPreset {
  id: string
  name: string
  adapter: string
  provider?: string
  model?: string
  effort?: string
  permissionMode?: 'workspace-write' | 'read-only'
  approvalsReviewer?: 'user' | 'auto_review'
  timeoutMs?: number
  maxConcurrency?: number
  roleId?: string
  workdir?: string
  isolation?: 'inherit' | 'worktree' | 'shared-readonly'
  adapterFields?: Record<string, boolean>
  revision: number
  updatedAt: string
  sourceProject?: string
  sourceProfileId?: string
}

interface SharedStore {
  version: 1
  revision: number
  presets: SharedPreset[]
}

const ID = /^[a-z0-9][a-z0-9_-]{0,80}$/i
const FIELD = /^[a-z0-9][a-z0-9_-]{0,79}$/i
const MAX_LOCK_WAIT_MS = 5000
const STALE_LOCK_MS = 15000

function text(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

// Missing/blank is a legacy profile. Invalid input is distinct so explicit saves
// can reject it without echoing the original value; never truncate an identifier.
export function portableProvider(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (!id) return undefined
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(id)) return null
  if (/ao_sup_|^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[\w-]+\.[\w-]+\.)/i.test(id)) return null
  return id
}

function positive(value: unknown) {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0
}

export function globalPresetFile(): string {
  const override = text(process.env.AO_GLOBAL_PRESETS, 4096)
  if (override) return path.resolve(override)
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'AgentOrchestrator', 'presets.json')
  }
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'AgentOrchestrator', 'presets.json')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'AgentOrchestrator', 'presets.json')
}

function emptyStore(): SharedStore {
  return {version: 1, revision: 0, presets: []}
}

export function normalizePreset(value: any): SharedPreset | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = text(value.id, 80)
  const name = text(value.name, 120)
  const adapter = text(value.adapter, 80)
  if (!ID.test(id) || !name || !FIELD.test(adapter)) return null
  const preset: SharedPreset = {id, name, adapter, revision: positive(value.revision) || 1, updatedAt: text(value.updatedAt, 40)}
  const provider = portableProvider(value.provider)
  if (provider) preset.provider = provider
  for (const key of ['model', 'effort', 'roleId'] as const) {
    const field = text(value[key], 200)
    if (field) preset[key] = field
  }
  if (value.permissionMode === 'workspace-write' || value.permissionMode === 'read-only') preset.permissionMode = value.permissionMode
  if (value.approvalsReviewer === 'user' ||
      (value.approvalsReviewer === 'auto_review' && adapter === 'codex' && value.permissionMode !== 'read-only')) {
    preset.approvalsReviewer = value.approvalsReviewer
  }
  if (Number.isSafeInteger(value.timeoutMs) && value.timeoutMs >= 0 && value.timeoutMs <= 2147483647) preset.timeoutMs = value.timeoutMs
  if (Number.isInteger(value.maxConcurrency) && value.maxConcurrency >= 1 && value.maxConcurrency <= 8) preset.maxConcurrency = value.maxConcurrency
  if (value.isolation === 'inherit' || value.isolation === 'worktree' || value.isolation === 'shared-readonly') {
    preset.isolation = value.isolation
  }
  // 只接受可移植的相对工作目录；旧预设或手改文件里的绝对、越界路径按未设置处理。
  if (value.workdir !== undefined) {
    const workdir = portableWorkdir(value.workdir)
    if (workdir) preset.workdir = workdir
  }
  if (value.adapterFields && typeof value.adapterFields === 'object' && !Array.isArray(value.adapterFields)) {
    const fields: Record<string, boolean> = {}
    for (const [key, field] of Object.entries(value.adapterFields)) {
      if (FIELD.test(key) && !/^(provider|bin|home|apiKey|token|cookie|account)$/i.test(key) && typeof field === 'boolean') fields[key] = field
    }
    if (Object.keys(fields).length) preset.adapterFields = fields
  }
  const sourceProject = text(value.sourceProject, 120)
  const sourceProfileId = text(value.sourceProfileId, 80)
  if (sourceProject) preset.sourceProject = sourceProject
  if (sourceProfileId) preset.sourceProfileId = sourceProfileId
  return preset
}

function readStore(file: string): SharedStore {
  let source: string
  try {
    source = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyStore()
    throw new Error('无法读取共享预设：' + (error as Error).message)
  }
  let raw: any
  try {
    raw = JSON.parse(source)
  } catch (error) {
    throw new Error('共享预设文件格式无效：' + (error as Error).message)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('共享预设文件格式无效')
  const revision = Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0
  const entries = Array.isArray(raw.presets) ? raw.presets : []
  const presets: SharedPreset[] = []
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const entry of entries) {
    const preset = normalizePreset(entry)
    if (!preset) throw new Error('共享预设文件包含无效条目')
    const id = preset.id.toLowerCase()
    const name = preset.name.toLowerCase()
    if (ids.has(id)) throw new Error('共享预设文件包含重复 ID：' + preset.id)
    if (names.has(name)) throw new Error('共享预设文件包含同名条目：' + preset.name)
    ids.add(id)
    names.add(name)
    presets.push(preset)
  }
  return {version: 1, revision, presets}
}

function sleepSync(milliseconds: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function withLock<T>(file: string, fn: () => T): T {
  const lock = file + '.lock'
  const deadline = Date.now() + MAX_LOCK_WAIT_MS
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      try { writeFileSync(fd, String(process.pid)) } finally { closeSync(fd) }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('无法锁定共享预设：' + (error as Error).message)
      try {
        const info = statSync(lock)
        if (Date.now() - info.mtimeMs > STALE_LOCK_MS) { unlinkSync(lock); continue }
      } catch { /* another process may have just released it */ }
      if (Date.now() >= deadline) throw new Error('共享预设正在被其他窗口保存，请稍后重试')
      sleepSync(40)
    }
  }
  try {
    return fn()
  } finally {
    try { unlinkSync(lock) } catch { /* already removed */ }
  }
}

function writeStore(file: string, store: SharedStore) {
  const temporary = file + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(store, null, 2) + '\n', {encoding: 'utf8', mode: 0o600})
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* best effort */ }
    throw new Error('无法保存共享预设：' + (error as Error).message)
  }
}

export function globalPresetState() {
  const store = readStore(globalPresetFile())
  return {revision: store.revision, presets: store.presets.map(preset => ({...preset, ...(preset.adapterFields ? {adapterFields: {...preset.adapterFields}} : {})}))}
}

export function saveGlobalPreset(input: any) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('共享预设参数无效')
  if (portableProvider(input.provider) === null) throw new Error('共享预设 provider 标识无效')
  const candidate = normalizePreset({...input, revision: 1, updatedAt: ''})
  if (!candidate) throw new Error('共享预设字段无效')
  const expected = input.expectedRevision
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) throw new Error('共享预设修订号无效')
  const file = globalPresetFile()
  mkdirSync(path.dirname(file), {recursive: true, mode: 0o700})
  return withLock(file, () => {
    const store = readStore(file)
    const idKey = candidate.id.toLowerCase()
    const existing = store.presets.find(preset => preset.id.toLowerCase() === idKey)
    if (existing) {
      if (!Number.isSafeInteger(expected)) throw new Error('共享预设「' + existing.name + '」已存在，请刷新后按当前修订更新')
      if (expected !== existing.revision) throw new Error('共享预设已被其他窗口修改（当前修订 ' + existing.revision + '），请刷新后重试')
    } else if (Number.isSafeInteger(expected) && expected !== 0) {
      throw new Error('共享预设不存在或已被删除，请刷新后重试')
    }
    const clash = store.presets.find(preset => preset.name.toLowerCase() === candidate.name.toLowerCase() && preset.id.toLowerCase() !== idKey)
    if (clash) throw new Error('共享预设已存在同名「' + clash.name + '」，请换一个名称')
    const revision = (existing?.revision ?? 0) + 1
    const preset: SharedPreset = {...candidate, revision, updatedAt: new Date().toISOString()}
    const presets = existing
      ? store.presets.map(item => item.id.toLowerCase() === idKey ? preset : item)
      : [...store.presets, preset]
    const next: SharedStore = {version: 1, revision: store.revision + 1, presets}
    writeStore(file, next)
    return {preset: {...preset, ...(preset.adapterFields ? {adapterFields: {...preset.adapterFields}} : {})}, revision: next.revision}
  })
}
