import path from 'node:path'
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Adapter, Profile, Probe } from './contracts.ts'

type FieldType = 'string' | 'boolean'
type PluginDefinition = {
  id: string
  title: string
  entry: string
  enabledByDefault: boolean
  profileFields: Record<string, FieldType>
  file?: string
  diagnostic?: string
}

const applicationPlugins = fileURLToPath(new URL('../plugins/', import.meta.url))
const supportedEntries = new Set(['adapter.ts', 'adapter.mjs'])
const reservedNames = new Set(['__proto__', 'prototype', 'constructor'])

const safeKey = (value: string) =>
  /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(value) && !reservedNames.has(value.toLowerCase())

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readableFile = (file: string) => {
  try {
    return lstatSync(file).isFile()
  } catch {
    return false
  }
}

export class Registry {
  modules = new Map<string, Adapter>()
  health = new Map<string, any>()
  private readonly root: string
  private plugins = new Map<string, PluginDefinition>()

  constructor(pluginRoot: string | URL = applicationPlugins) {
    this.root = path.resolve(pluginRoot instanceof URL ? fileURLToPath(pluginRoot) : pluginRoot)
    this.discover()
  }

  has(key: string): boolean {
    return this.plugins.has(key)
  }

  defaults(): Record<string, boolean> {
    return Object.fromEntries([...this.plugins].map(([key, plugin]) => [key, plugin.enabledByDefault]))
  }

  profileFields(key: string): Record<string, 'string' | 'boolean'> {
    return { ...(this.plugins.get(key)?.profileFields ?? {}) }
  }

  async load(key: string): Promise<Adapter> {
    const definition = this.plugins.get(key)
    if (!definition) throw new Error('未安装适配插件 ' + key)
    if (this.modules.has(key)) return this.modules.get(key)!
    if (definition.diagnostic || !definition.file) {
      throw new Error('插件清单或入口无效，请修正或关闭 ' + key + '。' + (definition.diagnostic ?? ''))
    }

    const file = definition.file
    const url = pathToFileURL(file)
    let version: number
    try {
      version = statSync(file).mtimeMs
    } catch (error) {
      throw new Error('插件入口不可读取，请更新或关闭 ' + key + '。' + (error as Error).message)
    }
    url.searchParams.set('version', String(version))
    const plugin = (await import(url.href)).default
    if (plugin?.id !== key || typeof plugin.run !== 'function' || typeof plugin.probe !== 'function') {
      throw new Error('插件接口不兼容，请更新或关闭 ' + key)
    }
    this.modules.set(key, plugin)
    return plugin
  }

  list(enabled: Record<string, boolean> = {}) {
    return [...this.plugins.values()].map(plugin => {
      const active = this.isEnabled(plugin.id, enabled)
      const item = {
        id: plugin.id,
        title: plugin.title,
        capabilities: [] as string[],
        available: false,
        message: active ? '待检测' : '已关闭',
        enabled: active,
      }
      if (!active) return item
      if (plugin.diagnostic) {
        return {
          ...item,
          message: '插件清单或入口不可用，可关闭或更新。' + plugin.diagnostic,
          diagnostics: [{ level: 'error', message: plugin.diagnostic }],
        }
      }
      return { ...item, ...this.health.get(plugin.id) }
    })
  }

  async refresh(profiles: Profile[], enabled: Record<string, boolean> = {}, assertAuthorized?: () => void) {
    this.discover()
    for (const key of this.health.keys()) if (!this.plugins.has(key)) this.health.delete(key)
    for (const key of this.modules.keys()) if (!this.plugins.has(key)) this.modules.delete(key)

    await Promise.all([...this.plugins.keys()].map(async key => {
      if (!this.isEnabled(key, enabled)) {
        this.health.delete(key)
        return
      }
      this.modules.delete(key)
      let info: Probe
      try {
        const adapter = await this.load(key)
        assertAuthorized?.()
        info = await adapter.probe(
          profiles.find(profile => profile.adapter === key) ?? { id: key, name: key, adapter: key },
          assertAuthorized,
        )
      } catch (error) {
        info = {
          available: false,
          capabilities: [],
          message: '插件检测失败，可关闭或更新。' + (error as Error).message,
        }
      }
      assertAuthorized?.()
      this.health.set(key, info)
    }))
    return this.list(enabled)
  }

  private isEnabled(key: string, enabled: Record<string, boolean>) {
    const configured = Object.hasOwn(enabled, key) ? enabled[key] : undefined
    return typeof configured === 'boolean' ? configured : this.plugins.get(key)?.enabledByDefault === true
  }

  private discover() {
    const discovered = new Map<string, PluginDefinition>()
    const claimedIds = new Set<string>()
    let children
    try {
      children = readdirSync(this.root, { withFileTypes: true })
    } catch {
      this.plugins = discovered
      return
    }

    const directories = children
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    for (const directory of directories) {
      if (!safeKey(directory)) continue
      const manifestFile = path.join(this.root, directory, 'adapter.json')
      let source: string
      try {
        if (!readableFile(manifestFile)) continue
        source = readFileSync(manifestFile, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        discovered.set(directory, this.invalid(directory, directory, '无法读取清单：' + (error as Error).message))
        continue
      }

      let manifest: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(source)
        if (!isRecord(parsed)) throw new Error('清单根节点必须是对象')
        manifest = parsed
      } catch (error) {
        discovered.set(directory, this.invalid(directory, directory, '清单 JSON 无效：' + (error as Error).message))
        continue
      }

      const title = typeof manifest.title === 'string' && manifest.title.trim() ? manifest.title.trim() : directory
      const declaredId = manifest.id ?? directory
      const problems: string[] = []
      if (typeof declaredId !== 'string' || !safeKey(declaredId)) {
        problems.push('清单 id 无效')
      } else if (declaredId !== directory) {
        problems.push('清单 id 必须与插件目录名一致')
      } else {
        const normalizedId = declaredId.toLowerCase()
        if (claimedIds.has(normalizedId)) problems.push('清单 id 重复')
        else claimedIds.add(normalizedId)
      }

      let enabledByDefault = false
      if (manifest.enabledByDefault !== undefined) {
        if (typeof manifest.enabledByDefault === 'boolean') enabledByDefault = manifest.enabledByDefault
        else problems.push('enabledByDefault 必须是布尔值')
      }

      const profileFields: Record<string, FieldType> = {}
      if (manifest.profileFields !== undefined) {
        if (!isRecord(manifest.profileFields)) {
          problems.push('profileFields 必须是对象')
        } else {
          for (const [field, type] of Object.entries(manifest.profileFields)) {
            if (!safeKey(field)) problems.push('profileFields 包含无效字段名 ' + field)
            else if (type !== 'string' && type !== 'boolean') {
              problems.push('字段 ' + field + ' 的类型必须是 string 或 boolean')
            }
            else profileFields[field] = type
          }
        }
      }

      let entry = ''
      if (manifest.entry !== undefined) {
        if (typeof manifest.entry !== 'string') problems.push('entry 必须是字符串')
        else {
          const normalized = manifest.entry.startsWith('./') ? manifest.entry.slice(2) : manifest.entry
          if (!supportedEntries.has(normalized)) {
            problems.push('entry 只能指向同目录的 adapter.ts 或 adapter.mjs')
          } else {
            entry = normalized
          }
        }
      }
      if (!entry) {
        if (manifest.entry === undefined) {
          entry = ['adapter.ts', 'adapter.mjs'].find(name => readableFile(path.join(this.root, directory, name))) ?? ''
          if (!entry) problems.push('缺少 adapter.ts 或 adapter.mjs 入口')
        }
      }

      const file = entry ? path.join(this.root, directory, entry) : undefined
      if (entry && !readableFile(file!)) problems.push('入口文件不存在：' + entry)
      discovered.set(directory, {
        id: directory,
        title,
        entry,
        enabledByDefault: problems.length ? true : enabledByDefault,
        profileFields,
        file,
        diagnostic: problems.length ? problems.join('；') : undefined,
      })
    }

    this.plugins = discovered
  }

  private invalid(id: string, title: string, diagnostic: string): PluginDefinition {
    return { id, title, entry: '', enabledByDefault: true, profileFields: {}, diagnostic }
  }
}

const shipped = new Registry()
export const known: Record<string, string> = Object.fromEntries(
  shipped.list(shipped.defaults()).map(plugin => [plugin.id, plugin.title]),
)
