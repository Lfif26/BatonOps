// 执行配置可选的工作目录是独立 Git 工作树内的相对子目录。
// 配置、Run 和共享预设分别保存同一种可移植相对路径；启动时再解析到真实目录，
// 因此绝对路径、越界、元数据目录和指向工作树外的目录联接都不会进入 Worker。
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'

const WORKDIR_LIMIT = 240
const METADATA_SEGMENTS = new Set(['.git', '.ao'])

function fail(message: string): never {
  throw new Error(message)
}

function portable(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') fail('工作目录须为工作树内的相对路径')
  let text = value.trim().replace(/\\/g, '/')
  if (!text || text === '.') return ''
  // 必须在去掉结尾斜杠前判断，避免纯斜杠或盘符被误当成默认目录。
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) fail('工作目录须为独立工作树内的相对路径，不能使用绝对路径')
  text = text.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  return text
}

/**
 * 校验并规范化保存到执行配置或共享预设的相对工作目录。
 * 空值表示沿用独立工作树根；绝对路径、盘符、越界或元数据目录会被拒绝。
 */
export function normalizeExecutionWorkdir(value: unknown): string {
  const text = portable(value)
  if (!text) return ''
  if (text.length > WORKDIR_LIMIT) fail('工作目录相对路径过长')
  const segments = text.split('/')
  if (segments.some(segment => !segment || segment === '.')) fail('工作目录须为规范化的相对路径')
  if (segments.some(segment => segment === '..')) fail('工作目录不能越出独立工作树')
  if (segments.some(segment => METADATA_SEGMENTS.has(segment.toLowerCase()))) {
    fail('工作目录不能指向 Git 或调度元数据目录')
  }
  return segments.join('/')
}

/** 共享预设读取时只接受可移植路径；无效值按未设置处理，不扩大本机配置。 */
export function portableWorkdir(value: unknown): string {
  try { return normalizeExecutionWorkdir(value) } catch { return '' }
}

function realDirectory(value: string): string {
  // Windows 目录联接在普通 realpathSync 中可能保留联接路径；native 版本会解析到目标。
  const canonical = realpathSync.native as ((path: string) => string) | undefined
  return canonical ? canonical(value) : realpathSync(value)
}

function checked(rootValue: string, targetValue: string, label: string, lexical: boolean): string {
  const root = path.resolve(rootValue)
  const target = path.resolve(targetValue)
  if (lexical) {
    const relativeTarget = path.relative(root, target)
    if (relativeTarget === '..' || relativeTarget.startsWith('..' + path.sep) || path.isAbsolute(relativeTarget)) {
      fail(label + '不在独立工作树内')
    }
  }
  let info
  try {
    info = statSync(target, {throwIfNoEntry: false})
  } catch {
    fail(label + '无法读取')
  }
  if (!info || !info.isDirectory()) fail(label + '不存在或不是目录')
  let realRoot: string, realTarget: string
  try {
    realRoot = realDirectory(root)
    realTarget = realDirectory(target)
  } catch {
    fail(label + '无法解析真实目录')
  }
  const relative = path.relative(realRoot, realTarget)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    fail(label + '的目录联接指向独立工作树之外')
  }
  const segments = relative ? relative.split(path.sep) : []
  if (segments.some(segment => METADATA_SEGMENTS.has(segment.toLowerCase()))) {
    fail('工作目录不能指向 Git 或调度元数据目录')
  }
  return realTarget
}

/** 新建 Run 时按配置的相对路径解析实际执行目录。 */
export function resolveExecutionWorkdir(rootValue: string, value: unknown): string {
  const root = path.resolve(rootValue)
  const relative = normalizeExecutionWorkdir(value)
  return checked(root, relative ? path.resolve(root, relative) : root, '执行配置的工作目录', true)
}

/**
 * 续聊时沿用 Run 自己记录的绝对执行目录。
 * 旧 Run 没有该字段时回到原独立工作树根；两种情况都会再次核实真实路径。
 */
export function resolveRecordedExecutionWorkdir(rootValue: string, value: unknown): string {
  const root = path.resolve(rootValue)
  if (value === undefined || value === null || value === '') {
    return checked(root, root, '执行记录的工作目录', false)
  }
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) {
    fail('执行记录的工作目录无效')
  }
  return checked(root, value, '执行记录的工作目录', false)
}

/** Harness 的实际执行目录；旧 Run 与新建默认 Run 都回落到独立工作树根。 */
export function executionDirectory(run: {cwd?: unknown; workdir?: unknown}): string {
  const workdir = typeof run?.workdir === 'string' ? run.workdir.trim() : ''
  const cwd = typeof run?.cwd === 'string' ? run.cwd.trim() : ''
  return workdir || cwd
}
