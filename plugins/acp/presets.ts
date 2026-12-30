import { access, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Profile } from '../../src/contracts.ts'

export type AcpPreset = 'antigravity' | 'custom'

export const DEFAULT_ANTIGRAVITY_APP_DATA_DIR = 'antigravity-batonops'
export const ANTIGRAVITY_INSTALL_HINT =
  '未找到 Antigravity CLI（agy）。请先在 PowerShell 执行 `irm https://antigravity.google/cli/install.ps1 | iex` 安装，再执行 `agy login` 登录。'

const CONTROL_OR_BIDI = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u
const APP_DATA_DIR_UNSAFE_SHELL = /[;&|$`<>!^%'"*?{}\[\]()]/

export interface ExecutableResolution {
  preset: AcpPreset
  bin: string
  source: 'profile' | 'path' | 'windows-localappdata'
}

export interface ResolveExecutableOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  checkExecutable?: (candidate: string) => Promise<string | undefined>
}

export interface AcpAvailableModel {
  modelId: string
  name?: string
}

export interface AcpAvailableMode {
  id: string
  name?: string
}

export interface AcpConfigOptionChoice {
  value: string
  name?: string
}

export interface AcpConfigOption {
  id: string
  category?: string
  name?: string
  currentValue?: string
  options: AcpConfigOptionChoice[]
}

export interface MatchedMode {
  modeId?: string
  configId?: string
  configValue?: string
}

export interface MatchedModelPlan {
  strategy: 'none' | 'set_model' | 'set_config_options'
  modelId?: string
  configOptions: { configId: string; value: string }[]
}

export function resolvePreset(profile: Profile): AcpPreset {
  const raw = profile.acpPreset
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    return 'antigravity'
  }
  if (typeof raw !== 'string') {
    throw new Error('无效的 acpPreset 配置，必须是字符串（antigravity 或 custom）。')
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'antigravity' || normalized === 'custom') return normalized
  throw new Error('不支持的 ACP 预设：' + raw.trim() + '（仅支持 antigravity 或 custom）。')
}

export function validateAppDataDir(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error('acpAppDataDir 不能为空白。')
  }
  if (CONTROL_OR_BIDI.test(trimmed)) {
    throw new Error('acpAppDataDir 包含不允许的控制字符。')
  }
  if (trimmed.includes('..')) {
    throw new Error('acpAppDataDir 不允许包含路径穿越片段（..）。')
  }
  if (trimmed.startsWith('-')) {
    throw new Error('acpAppDataDir 不能以连字符（-）开头。')
  }
  if (APP_DATA_DIR_UNSAFE_SHELL.test(trimmed)) {
    throw new Error('acpAppDataDir 包含不允许的特殊字符。')
  }
  return trimmed
}

export function quoteCliArg(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value
}

export function validateAcpMode(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('acpMode 必须是字符串。')
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (CONTROL_OR_BIDI.test(trimmed) || trimmed.length > 80) {
    throw new Error('acpMode 包含无效字符或长度超限。')
  }
  return trimmed
}

export function validateProjectTag(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('acpProject 必须是字符串。')
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (CONTROL_OR_BIDI.test(trimmed) || trimmed.length > 200) {
    throw new Error('acpProject 包含无效字符或长度超限。')
  }
  return trimmed
}

export function validateBinaryPath(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error('ACP 可执行路径不能为空。')
  if (CONTROL_OR_BIDI.test(trimmed)) {
    throw new Error('ACP 可执行路径包含不允许的控制字符。')
  }
  return trimmed
}

function tokenizeArgs(input: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let hasToken = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        current += input[++i]
      } else if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (quote) {
    throw new Error('acpArgs 包含未闭合的引号。')
  }
  if (hasToken) args.push(current)
  return args
}

export function parseAcpArgs(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  let parsed: string[]
  if (Array.isArray(raw)) {
    if (!raw.every(item => typeof item === 'string')) {
      throw new Error('acpArgs 数组项必须全部为字符串。')
    }
    parsed = raw.slice()
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[')) {
      let json: unknown
      try {
        json = JSON.parse(trimmed)
      } catch (error) {
        throw new Error('acpArgs JSON 数组解析失败：' + (error as Error).message)
      }
      if (!Array.isArray(json) || !json.every(item => typeof item === 'string')) {
        throw new Error('acpArgs JSON 必须是字符串数组。')
      }
      parsed = json
    } else {
      parsed = tokenizeArgs(trimmed)
    }
  } else {
    throw new Error('acpArgs 必须是字符串或字符串数组。')
  }

  for (const arg of parsed) {
    if (CONTROL_OR_BIDI.test(arg)) {
      throw new Error('acpArgs 包含不允许的控制字符。')
    }
  }
  return parsed
}

export function buildAcpArgs(profile: Profile): string[] {
  const preset = resolvePreset(profile)
  const extra = parseAcpArgs(profile.acpArgs)

  if (preset === 'custom') {
    return extra
  }

  const args = ['acp', '--stdio', '--process-per-session']
  if (profile.acpSandbox !== false) {
    args.push('--sandbox')
  }

  const rawAppDataDir = profile.acpAppDataDir
  if (rawAppDataDir === undefined) {
    args.push('--app-data-dir', DEFAULT_ANTIGRAVITY_APP_DATA_DIR)
  } else if (typeof rawAppDataDir === 'string') {
    if (rawAppDataDir.trim().length > 0) {
      args.push('--app-data-dir', validateAppDataDir(rawAppDataDir))
    }
  } else if (rawAppDataDir !== null) {
    throw new Error('acpAppDataDir 必须是字符串。')
  }

  return [...args, ...extra]
}

async function defaultCheckExecutable(candidate: string): Promise<string | undefined> {
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return undefined
    await access(candidate, constants.X_OK)
    try {
      return await realpath(candidate)
    } catch {
      return resolve(candidate)
    }
  } catch {
    return undefined
  }
}

export async function resolveAcpExecutable(
  profile: Profile,
  options: ResolveExecutableOptions = {},
): Promise<ExecutableResolution> {
  const preset = resolvePreset(profile)
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const check = options.checkExecutable ?? defaultCheckExecutable
  const isWindows = platform === 'win32'

  const explicitRaw =
    typeof profile.acpBin === 'string' && profile.acpBin.trim()
      ? profile.acpBin
      : typeof profile.bin === 'string' && profile.bin.trim()
        ? profile.bin
        : undefined

  const pathDirs = (env.PATH || env.Path || '')
    .split(delimiter)
    .map(entry => entry.trim())
    .filter(Boolean)

  if (explicitRaw) {
    const explicit = validateBinaryPath(explicitRaw)
    if (isAbsolute(explicit) || /[/\\]/.test(explicit)) {
      const resolved = await check(resolve(explicit))
      if (resolved) return { preset, bin: resolved, source: 'profile' }
      throw new Error('指定的 ACP 可执行文件不存在或不可执行：' + explicit)
    }
    const candidates = isWindows && !/\.[^\\/]+$/.test(explicit) ? [explicit + '.exe', explicit] : [explicit]
    for (const dir of pathDirs) {
      for (const name of candidates) {
        const resolved = await check(join(dir, name))
        if (resolved) return { preset, bin: resolved, source: 'profile' }
      }
    }
    throw new Error('在 PATH 中未找到指定的 ACP 可执行文件：' + explicit)
  }

  if (preset === 'custom') {
    throw new Error('custom 预设必须配置 acpBin 或 bin 可执行路径。')
  }

  const agyNames = isWindows ? ['agy.exe', 'agy'] : ['agy']
  for (const dir of pathDirs) {
    for (const name of agyNames) {
      const resolved = await check(join(dir, name))
      if (resolved) return { preset, bin: resolved, source: 'path' }
    }
  }

  if (isWindows) {
    const localAppData = env.LOCALAPPDATA?.trim() || (env.USERPROFILE?.trim() ? join(env.USERPROFILE.trim(), 'AppData', 'Local') : '')
    if (localAppData) {
      const fallback = join(localAppData, 'agy', 'bin', 'agy.exe')
      const resolved = await check(fallback)
      if (resolved) return { preset, bin: resolved, source: 'windows-localappdata' }
    }
  }

  throw new Error(ANTIGRAVITY_INSTALL_HINT)
}

export function parseVersionOutput(output: string): string | undefined {
  const cleaned = output.replace(/\r/g, '').trim()
  if (!cleaned) return undefined
  const semver = /\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(cleaned)
  if (semver) return semver[1]
  const firstLine = cleaned.split('\n').map(line => line.trim()).find(Boolean)
  return firstLine ? firstLine.slice(0, 80) : undefined
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function tokenizeNormalized(value: string): string[] {
  const normalized = normalizeText(value)
  return normalized ? normalized.split(/\s+/) : []
}

const EFFORT_ALIASES: Record<string, string[]> = {
  low: ['low', 'minimal', 'min'],
  medium: ['medium', 'med', 'default', 'normal'],
  high: ['high'],
  xhigh: ['xhigh', 'extra high', 'extra-high', 'extra_high', 'max', 'very high'],
  max: ['max', 'xhigh', 'high'],
}

function effortCandidates(effort: string): string[] {
  const key = effort.trim().toLowerCase()
  if (!key) return []
  const aliases = EFFORT_ALIASES[key]
  return aliases ? [key, ...aliases.filter(item => item !== key)] : [key]
}

export function normalizeAvailableModels(raw: unknown): AcpAvailableModel[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { availableModels?: unknown }).availableModels)
      ? (raw as { availableModels: unknown[] }).availableModels
      : []
  const result: AcpAvailableModel[] = []
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      result.push({ modelId: item.trim() })
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const id = typeof record.modelId === 'string' ? record.modelId : typeof record.id === 'string' ? record.id : undefined
      if (id && id.trim()) {
        result.push({
          modelId: id.trim(),
          name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : undefined,
        })
      }
    }
  }
  return result
}

export function normalizeAvailableModes(raw: unknown): AcpAvailableMode[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { availableModes?: unknown }).availableModes)
      ? (raw as { availableModes: unknown[] }).availableModes
      : []
  const result: AcpAvailableMode[] = []
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      result.push({ id: item.trim() })
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : typeof record.modeId === 'string' ? record.modeId : undefined
      if (id && id.trim()) {
        result.push({
          id: id.trim(),
          name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : undefined,
        })
      }
    }
  }
  return result
}

function flattenConfigChoices(rawOptions: unknown): AcpConfigOptionChoice[] {
  if (!Array.isArray(rawOptions)) return []
  const choices: AcpConfigOptionChoice[] = []
  for (const entry of rawOptions) {
    if (typeof entry === 'string' && entry.trim()) {
      choices.push({ value: entry.trim() })
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>
      if (Array.isArray(rec.options)) {
        choices.push(...flattenConfigChoices(rec.options))
      } else if (typeof rec.value === 'string' && rec.value.trim()) {
        choices.push({
          value: rec.value.trim(),
          name: typeof rec.name === 'string' && rec.name.trim()
            ? rec.name.trim()
            : typeof rec.label === 'string' && rec.label.trim()
              ? rec.label.trim()
              : undefined,
        })
      }
    }
  }
  return choices
}

export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const result: AcpConfigOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue
    result.push({
      id: rec.id.trim(),
      category: typeof rec.category === 'string' && rec.category.trim() ? rec.category.trim() : undefined,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined,
      currentValue: typeof rec.currentValue === 'string' ? rec.currentValue : undefined,
      options: flattenConfigChoices(rec.options),
    })
  }
  return result
}

function findConfigOption(options: AcpConfigOption[], keys: string[]): AcpConfigOption | undefined {
  const lowerKeys = new Set(keys.map(k => k.toLowerCase()))
  return options.find(opt =>
    (opt.category && lowerKeys.has(opt.category.toLowerCase())) || lowerKeys.has(opt.id.toLowerCase()),
  )
}

function scoreNameMatch(query: string, id: string, name?: string): number {
  const qLower = query.trim().toLowerCase()
  const idLower = id.toLowerCase()
  const nameLower = name?.toLowerCase()
  if (idLower === qLower) return 100
  if (nameLower && nameLower === qLower) return 95

  const qNorm = normalizeText(query)
  const idNorm = normalizeText(id)
  const nameNorm = name ? normalizeText(name) : ''
  if (!qNorm) return 0
  if (idNorm === qNorm) return 90
  if (nameNorm && nameNorm === qNorm) return 85

  const qTokens = tokenizeNormalized(query)
  if (!qTokens.length) return 0
  const idTokens = tokenizeNormalized(id)
  const nameTokens = name ? tokenizeNormalized(name) : []
  const combined = new Set([...idTokens, ...nameTokens])

  if (qTokens.every(token => combined.has(token))) {
    // Prefer tighter matches with fewer extra tokens.
    const extra = Math.max(0, idTokens.length - qTokens.length)
    return Math.max(50, 80 - extra * 5)
  }
  if (idNorm.includes(qNorm) || (nameNorm && nameNorm.includes(qNorm))) {
    return 40
  }
  return 0
}

function matchChoice(query: string, choices: AcpConfigOptionChoice[], aliases: string[] = []): AcpConfigOptionChoice | undefined {
  const probes = [query, ...aliases].filter(Boolean)
  let best: { choice: AcpConfigOptionChoice; score: number } | undefined
  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i]
    const penalty = i * 2
    for (const choice of choices) {
      const score = scoreNameMatch(probe, choice.value, choice.name) - penalty
      if (score > 0 && (!best || score > best.score)) {
        best = { choice, score }
      }
    }
  }
  return best?.choice
}

export function matchMode(
  requestedMode: string | undefined,
  rawModes: unknown,
  rawConfigOptions: unknown,
): MatchedMode {
  if (!requestedMode || !requestedMode.trim()) return {}
  const target = requestedMode.trim()
  const modes = normalizeAvailableModes(rawModes)
  const configs = normalizeConfigOptions(rawConfigOptions)
  const modeConfig = findConfigOption(configs, ['mode'])

  let matchedModeId: string | undefined
  if (modes.length > 0) {
    let best: { id: string; score: number } | undefined
    for (const mode of modes) {
      const score = scoreNameMatch(target, mode.id, mode.name)
      if (score > 0 && (!best || score > best.score)) {
        best = { id: mode.id, score }
      }
    }
    matchedModeId = best?.id
  }

  let configId: string | undefined
  let configValue: string | undefined
  if (modeConfig) {
    const choice = matchChoice(target, modeConfig.options)
    if (choice) {
      configId = modeConfig.id
      configValue = choice.value
    }
  }

  return { modeId: matchedModeId, configId, configValue }
}

export function matchModelAndEffort(
  requestedModel: string | undefined,
  requestedEffort: string | undefined,
  rawModels: unknown,
  rawConfigOptions: unknown,
): MatchedModelPlan {
  const modelQuery = typeof requestedModel === 'string' && requestedModel.trim() ? requestedModel.trim() : undefined
  const effortQuery = typeof requestedEffort === 'string' && requestedEffort.trim() ? requestedEffort.trim() : undefined
  if (!modelQuery && !effortQuery) {
    return { strategy: 'none', configOptions: [] }
  }

  const models = normalizeAvailableModels(rawModels)
  const configs = normalizeConfigOptions(rawConfigOptions)
  const modelConfig = findConfigOption(configs, ['model'])
  const effortConfig = findConfigOption(configs, ['thought_level', 'reasoning_effort', 'effort'])

  // Build configOptions plan first so it can serve either as primary strategy or fallback.
  const configPlan: { configId: string; value: string }[] = []
  let matchedConfigModel: string | undefined
  let matchedConfigEffort: string | undefined

  if (modelQuery && modelConfig) {
    const direct = matchChoice(modelQuery, modelConfig.options)
    if (direct) {
      matchedConfigModel = direct.value
    } else {
      // Strip trailing effort suffix if user passed e.g. gemini-4-neon-high while configOptions uses gemini-4-neon.
      const stripped = modelQuery.replace(/[-_\s]+(low|medium|high|xhigh|max)$/i, '').trim()
      if (stripped && stripped !== modelQuery) {
        const base = matchChoice(stripped, modelConfig.options)
        if (base) matchedConfigModel = base.value
      }
    }
    if (matchedConfigModel) {
      configPlan.push({ configId: modelConfig.id, value: matchedConfigModel })
    }
  }

  if (effortQuery && effortConfig) {
    const choice = matchChoice(effortQuery, effortConfig.options, effortCandidates(effortQuery))
    if (choice) {
      matchedConfigEffort = choice.value
      configPlan.push({ configId: effortConfig.id, value: matchedConfigEffort })
    }
  }

  // Case 1: Only effort requested (no model).
  if (!modelQuery && effortQuery) {
    if (configPlan.length > 0) {
      return { strategy: 'set_config_options', configOptions: configPlan }
    }
    return { strategy: 'none', configOptions: [] }
  }

  // Case 2: Model requested (with or without effort).
  if (modelQuery && models.length > 0) {
    // 2a. If no separate effort is requested, try direct match against availableModels first.
    if (!effortQuery) {
      let bestDirect: { modelId: string; score: number } | undefined
      for (const item of models) {
        const score = scoreNameMatch(modelQuery, item.modelId, item.name)
        if (score >= 85 && (!bestDirect || score > bestDirect.score)) {
          bestDirect = { modelId: item.modelId, score }
        }
      }
      if (bestDirect) {
        return { strategy: 'set_model', modelId: bestDirect.modelId, configOptions: configPlan }
      }
    }

    // 2b. If effort is specified, try composite modelId match (e.g. `${model}-${effort}` or tokens + effort).
    if (effortQuery) {
      const efforts = effortCandidates(effortQuery)
      const baseQuery = modelQuery.replace(/[-_\s]+(low|medium|high|xhigh|max)$/i, '').trim() || modelQuery
      for (const eff of efforts) {
        const directComposite = `${baseQuery}-${eff}`.toLowerCase()
        const exactComposite = models.find(item => item.modelId.toLowerCase() === directComposite)
        if (exactComposite) {
          return { strategy: 'set_model', modelId: exactComposite.modelId, configOptions: configPlan }
        }
        const configComposite = matchedConfigModel ? `${matchedConfigModel}-${eff}`.toLowerCase() : undefined
        if (configComposite) {
          const exactFromConfig = models.find(item => item.modelId.toLowerCase() === configComposite)
          if (exactFromConfig) {
            return { strategy: 'set_model', modelId: exactFromConfig.modelId, configOptions: configPlan }
          }
        }
        const combinedQuery = `${baseQuery} ${eff}`
        let bestComposite: { modelId: string; score: number } | undefined
        for (const item of models) {
          const tokens = tokenizeNormalized(item.modelId)
          const nameTokens = item.name ? tokenizeNormalized(item.name) : []
          const effTokens = tokenizeNormalized(eff)
          const hasEffort = effTokens.every(t => tokens.includes(t) || nameTokens.includes(t))
          if (!hasEffort) continue
          const score = scoreNameMatch(combinedQuery, item.modelId, item.name)
          if (score >= 50 && (!bestComposite || score > bestComposite.score)) {
            bestComposite = { modelId: item.modelId, score }
          }
        }
        if (bestComposite) {
          return { strategy: 'set_model', modelId: bestComposite.modelId, configOptions: configPlan }
        }
      }
    }

    // 2c. If configOptions matched the base model (and/or effort), prefer configOptions over an ambiguous availableModel.
    if (configPlan.length > 0) {
      return { strategy: 'set_config_options', configOptions: configPlan }
    }

    // 2d. Fallback fuzzy match in availableModels (e.g. "Gemini Helium" without effort).
    let bestFuzzy: { modelId: string; score: number } | undefined
    for (const item of models) {
      const score = scoreNameMatch(modelQuery, item.modelId, item.name)
      if (score >= 40 && (!bestFuzzy || score > bestFuzzy.score)) {
        bestFuzzy = { modelId: item.modelId, score }
      }
    }
    if (bestFuzzy) {
      return { strategy: 'set_model', modelId: bestFuzzy.modelId, configOptions: configPlan }
    }
  }

  // Case 3: Config options available even if availableModels is empty or didn't match.
  if (configPlan.length > 0) {
    return { strategy: 'set_config_options', configOptions: configPlan }
  }

  // Case 4: Server advertised neither availableModels nor configOptions — pass requested model directly.
  if (modelQuery && models.length === 0) {
    const modelId = effortQuery && !/[-_](?:low|medium|high|xhigh|max)$/i.test(modelQuery)
      ? `${modelQuery}-${effortQuery.toLowerCase()}`
      : modelQuery
    return { strategy: 'set_model', modelId, configOptions: [] }
  }

  return { strategy: 'none', configOptions: [] }
}
