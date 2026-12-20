import { dirname, join, extname } from 'node:path'
import { access } from 'node:fs/promises'
import { stripVTControlCharacters } from 'node:util'
import type { Adapter, RunContext } from '../../src/contracts.ts'
import { probe as probeCodex, runNative } from '../codex/adapter.ts'
import { getSessionAccess, performSessionAction } from '../codex/history.ts'
import { executable, publicCommand } from '../codex/process.ts'
import type { Json } from '../codex/process.ts'

type Profile = RunContext['profile']
const routeKinds = ['opencodex-local', 'native', 'custom-local', 'custom-remote']
const loopback = ['127.0.0.1', 'localhost', '[::1]']
const localProvider = 'openai'
const dsModel = /^dsh-account\/[A-Za-z0-9][A-Za-z0-9._-]*$/

export type OpenCodexRoute = {
  provider: string
  model: string
  builtInProvider: boolean
}

async function launcher(profile: Profile) {
  const custom = profile.opencodexBin
  let path = custom
  if (!path && process.platform === 'win32') {
    try { path = await executable('opencodex') }
    catch { path = await executable('opencodex', 'opencodex.cmd') }
  } else { path = await executable('opencodex', custom) }
  if (process.platform === 'win32' && /\.(cmd|ps1)$/i.test(path)) {
    // npm's published entry point. No shell interpolation or user shell profile.
    path = join(dirname(path), 'node_modules', '@bitkyc08', 'opencodex', 'bin', 'ocx.mjs')
    await access(path)
  }
  return ['.js', '.mjs', '.cjs'].includes(extname(path)) ? { file: process.execPath, prefix: [path] } : { file: path, prefix: [] }
}

// Some CLI builds print a banner or terminal formatting around the status document.
export function statusEnvelope(stdout: string): Json {
  const source = stripVTControlCharacters(stdout).trim()
  let depth = 0, quoted = false, escaped = false, start = 0
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (!depth) {
      if (c === '{') { start = i; depth = 1 }
    } else if (quoted) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        const candidate = JSON.parse(source.slice(start, i + 1))
        if (typeof candidate?.proxy?.running === 'boolean') return candidate
      } catch { /* Banner text can also contain braces. */ }
    }
  }
  throw new Error('unrecognized public status format')
}

export async function status(profile: Profile, assertAuthorized?: () => void) {
  const { file, prefix } = await launcher(profile).catch(() => { throw new Error('OpenCodex launcher unavailable') })
  assertAuthorized?.()
  const [raw, version] = await Promise.all([
    publicCommand(file, [...prefix, 'status', '--json'], process.env, 45000),
    publicCommand(file, [...prefix, '--version'], process.env, 30000)
  ])
  const json = statusEnvelope(raw)
  const match = /\bopencodex\s+(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/i.exec(stripVTControlCharacters(version))
  if (!match) throw new Error('OpenCodex CLI version unrecognized')
  const port = json.listen?.port
  return {
    version: match[1], running: json.proxy.running === true, healthy: json.proxy?.health?.ok === true,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined,
    kind: routeKinds.includes(json.startup?.routingKind) ? json.startup.routingKind as string : 'unknown',
    shim: typeof json.startup?.shimInstalled === 'boolean' ? String(json.startup.shimInstalled) : 'unknown'
  }
}

function localEndpoint(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid OpenCodex listener port')
  return 'http://127.0.0.1:' + port + '/v1'
}

export function explicitDeepSeekModel(requested: string | undefined) {
  if (typeof requested !== 'string') return undefined
  const model = requested.trim()
  return dsModel.test(model) ? model : undefined
}

// Only an explicit, legal DS model opts into the call-level local route.
export function dsRouteFor(profile: Profile): OpenCodexRoute | undefined {
  const model = explicitDeepSeekModel(profile.model)
  if (!model) {
    const name = typeof profile.model === 'string' ? profile.model.trim() : ''
    if (name === 'dsh-account' || name.startsWith('dsh-account/')) throw new Error('DS 模型名称无效，请使用 dsh-account/<model>')
    return undefined
  }
  if (profile.provider !== undefined && typeof profile.provider !== 'string') throw new Error('Invalid Codex provider name')
  const requested = typeof profile.provider === 'string' ? profile.provider.trim() : ''
  const provider = requested || localProvider
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider)) throw new Error('Invalid Codex provider name')
  return { provider, model, builtInProvider: provider === localProvider }
}

function tomlString(value: string) {
  return JSON.stringify(value)
}

export function codexArguments(route: OpenCodexRoute, port: number) {
  const args = [
    '-c', 'model_provider=' + tomlString(route.provider),
    '-c', 'model=' + tomlString(route.model)
  ]
  if (route.builtInProvider) args.push('-c', 'openai_base_url=' + tomlString(localEndpoint(port)))
  return args
}

// Legacy named profiles retain their original launcher argument. A newer app-server can
// combine it with the DS overrides; older builds surface their own unsupported-flag error.
export function codexPrefix(profile: Profile, route: OpenCodexRoute | undefined, port: number) {
  const name = profile.codexConfigProfile
  if (name !== undefined && (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name))) {
    throw new Error('Invalid Codex profile name')
  }
  return [...(name ? ['--profile', name] : []), ...(route ? codexArguments(route, port) : [])]
}

export function routeMode(profile: Profile) {
  const route = dsRouteFor(profile)
  if (route) return 'Explicit DS direct route: ' + route.provider + ' / ' + route.model
  const model = typeof profile.model === 'string' ? profile.model.trim() : ''
  return 'Configured provider mode' + (model ? ': ' + model : '')
}

function checkEndpoint(endpoint: unknown, port: number) {
  let url: URL
  try { url = new URL(String(endpoint)) } catch { throw new Error('Selected Codex provider has no verifiable proxy endpoint') }
  if (!loopback.includes(url.hostname) || url.protocol !== 'http:' || Number(url.port || 80) !== port ||
      !/^\/v1\/?$/.test(url.pathname) || url.username || url.password || url.search || url.hash) {
    throw new Error('Selected Codex provider does not match the local OpenCodex listener')
  }
}

export function selectedProvider(config: Json, requested: string | undefined, port: number) {
  const id = requested || config.model_provider || 'openai'
  const provider = config.model_providers?.[id]
  const endpoint = provider?.base_url ?? (id === 'openai' ? config.openai_base_url : undefined)
  checkEndpoint(endpoint, port)
  return id as string
}

// Verify the effective child config, not just the arguments we asked Codex to apply.
export function verifyRoute(config: Json, route: OpenCodexRoute, port: number) {
  const active = config.model_provider
  if (active !== route.provider) throw new Error('Codex did not select the explicit OpenCodex provider')
  if (config.model !== route.model) throw new Error('Codex did not select the explicit DeepSeek model')
  if (route.builtInProvider) {
    checkEndpoint(config.openai_base_url, port)
    const table = config.model_providers?.openai
    if (table?.base_url !== undefined && table.base_url !== null) checkEndpoint(table.base_url, port)
  } else {
    selectedProvider(config, route.provider, port)
  }
  return route.provider
}

const adapter: Adapter = {
  id: 'opencodex', title: 'OpenCodex',
  getSessionAccess, performSessionAction,
  readCompletedNativeTurn: async (run,root) => (await import('../codex/native-result.ts')).readCompletedNativeTurn(run,root),
  async probe(profile, assertAuthorized) {
    const native = await probeCodex(profile, assertAuthorized)
    try {
      const s = await status(profile, assertAuthorized)
      const route = dsRouteFor(profile)
      const available = native.available && s.running && !!s.port && (!route || s.healthy)
      return {
        available, version: s.version, capabilities: available ? native.capabilities : [],
        message: 'OpenCodex proxy ' + (s.running ? 'running' : 'offline') + ' · ' + routeMode(profile) + ' · ' + native.message,
        diagnostics: [
          { level: 'info', message: 'Default routing configuration: ' + s.kind + '; startup shim: ' + s.shim + '.' },
          { level: 'info', message: route
            ? 'The child provider and model are read back before turn/start; traffic unverified.'
            : 'The configured provider endpoint is checked before turn/start; traffic unverified.' }
        ]
      }
    } catch (e) {
      assertAuthorized?.()
      return { available: false, message: 'OpenCodex: ' + (e as Error).message, capabilities: [] }
    }
  },
  async run(ctx: RunContext) {
    if (ctx.signal.aborted) throw Object.assign(new Error('Run cancelled'), { code: 'CANCELLED' })
    const route = dsRouteFor(ctx.profile)
    const s = await status(ctx.profile)
    if (!s.running || !s.port || (route && !s.healthy)) throw new Error('OpenCodex local proxy unavailable')
    const args = codexPrefix(ctx.profile, route, s.port)
    return runNative(ctx, async rpc => {
      const { config } = await rpc.request('config/read', { cwd: ctx.cwd, includeLayers: false })
      return route ? verifyRoute(config, route, s.port!) : selectedProvider(config, ctx.profile.provider, s.port!)
    }, args, route?.model, {allowAutoReview:false, accountRateLimits:false})
  }
}
export default adapter

