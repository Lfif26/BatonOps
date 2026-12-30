import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  Adapter,
  Probe,
  Profile,
  RunContext,
  SessionAccess,
  SessionActionOptions,
  SessionActionResult,
  SessionRun,
} from '../../src/contracts.ts'
import {
  buildAcpArgs,
  DEFAULT_ANTIGRAVITY_APP_DATA_DIR,
  matchMode,
  matchModelAndEffort,
  parseVersionOutput,
  quoteCliArg,
  resolveAcpExecutable,
  resolvePreset,
  validateAcpMode,
  validateAppDataDir,
  validateProjectTag,
} from './presets.ts'
import { AcpClient, cancelledError, redactData, redactText } from './protocol.ts'
import type { AcpError, JsonRpcPacket } from './protocol.ts'

const execFileAsync = promisify(execFile)

export const ACP_CAPABILITIES = [
  'session',
  'resume',
  'activity',
  'approval',
  'send',
  'cancel',
  'workspace-write',
  'read-only',
] as const

export interface PermissionOption {
  optionId: string
  name: string
  kind?: string
}

interface PendingApproval {
  rpcId: number | string
  options: PermissionOption[]
  sessionId: string
}

const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]{1,180}$/
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think'])
const MUTATING_TITLE_PATTERN =
  /(?<![A-Za-z0-9])(?:write|edit|delete|remove|rm|rmdir|mv|move|rename|create|mkdir|touch|exec|execute|run|bash|sh|zsh|shell|pwsh|powershell|cmd|terminal|command|install|uninstall|patch|apply|commit|push|checkout|reset|chmod|chown)(?![A-Za-z0-9])|写入|修改|编辑|删除|移除|重命名|创建|执行|终端|命令|安装|提交|推送/i

function crop(text: string, limit: number): string {
  if (text.length <= limit) return text
  const last = text.charCodeAt(limit - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join('')
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>
    if (rec.type === 'text' && typeof rec.text === 'string') return rec.text
    if (typeof rec.text === 'string') return rec.text
    if (rec.content !== undefined) return extractTextFromContent(rec.content)
  }
  return ''
}

function normalizePermissionOptions(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) return []
  const list: PermissionOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const optionId =
      typeof rec.optionId === 'string' && rec.optionId.trim()
        ? rec.optionId.trim()
        : typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : undefined
    if (!optionId) continue
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : optionId
    const kind = typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim().toLowerCase() : undefined
    list.push({ optionId, name, kind })
  }
  return list
}

function isOptionOfKind(opt: PermissionOption, kind: string): boolean {
  if (opt.kind === kind) return true
  if (opt.kind && opt.kind !== kind) return false
  const normalized = kind.replace(/_/g, '-')
  const lowerId = opt.optionId.toLowerCase()
  return lowerId === kind || lowerId === normalized
}

function pickOptionByKinds(options: PermissionOption[], preferredKinds: string[]): PermissionOption | undefined {
  for (const kind of preferredKinds) {
    const byKind = options.find(opt => opt.kind === kind)
    if (byKind) return byKind
    const byId = options.find(opt => !opt.kind && isOptionOfKind(opt, kind))
    if (byId) return byId
  }
  return undefined
}

export function mapAcpOptionsToDecisions(options: PermissionOption[]): string[] {
  const decisions: string[] = []
  if (pickOptionByKinds(options, ['allow_once'])) decisions.push('accept')
  if (pickOptionByKinds(options, ['allow_always'])) decisions.push('acceptForSession')
  if (pickOptionByKinds(options, ['reject_once', 'reject_always'])) decisions.push('decline')
  decisions.push('cancelled')
  return decisions
}

const READ_ONLY_GIT_GLOBAL_FLAGS = new Set([
  '--no-pager',
  '--no-optional-locks',
  '--literal-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-tree',
  'ls-files',
  'cat-file',
  'merge-base',
  'grep',
  'describe',
  'shortlog',
  'rev-list',
])

const READ_ONLY_GIT_BRANCH_FLAGS = new Set([
  '--show-current',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--no-color',
  '--no-abbrev',
  '--no-column',
])

const READ_ONLY_GIT_BRANCH_VALUE_FLAGS = new Set(['--format', '--sort', '--points-at'])
const READ_ONLY_GIT_BRANCH_FILTER_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged'])
const READ_ONLY_GIT_BRANCH_INLINE_FLAG = /^--(?:abbrev(?:=[0-9]+)?|color(?:=(?:never|always|auto))?)$/

const READ_ONLY_INSPECTION_COMMANDS = new Set([
  'select-string',
  'get-content',
  'get-childitem',
  'test-path',
  'rg',
  'findstr',
  'dir',
  'type',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
])

const READ_ONLY_NODE_SAFE_FLAGS = new Set([
  '--disable-warning=experimentalwarning',
  '--no-warnings',
])

const READ_ONLY_NODE_SCRIPTS = new Set([
  'scripts/check-design-tokens.mjs',
  'scripts/check-token-contrast.mjs',
  'scripts/check-oss-readiness.mjs',
])

function splitReadOnlySegments(command: string): string[] | null {
  if (!command || command.length > 12000) return null
  if (/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(command)) return null

  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '`') return null
      if ((ch === '$' || ch === '@') && command[i + 1] === '(') return null
      // Reject \" inside double quotes because PowerShell and POSIX shells disagree on quote closure.
      if (ch === '\\' && command[i + 1] === '"') return null
      current += ch
      if (ch === '"') quote = null
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '#' || ch === '\\') {
      return null
    }
    if (ch === '<' || ch === '>' || ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      return null
    }
    if (ch === '@' && (command[i + 1] === "'" || command[i + 1] === '"' || command[i + 1] === '(')) {
      return null
    }
    if (ch === ';') {
      const part = current.trim()
      if (!part) return null
      segments.push(part)
      current = ''
      continue
    }
    if (ch === '&') {
      if (command[i + 1] !== '&') return null
      const part = current.trim()
      if (!part) return null
      segments.push(part)
      current = ''
      i++
      continue
    }
    if (ch === '|') {
      const part = current.trim()
      if (!part) return null
      segments.push(part)
      current = ''
      if (command[i + 1] === '|') i++
      continue
    }
    current += ch
  }

  if (quote !== null) return null
  const tail = current.trim()
  if (!tail) return null
  segments.push(tail)
  return segments
}

function tokenizeSegment(segment: string): { text: string; quoted: boolean }[] | null {
  const tokens: { text: string; quoted: boolean }[] = []
  let current = ''
  let inToken = false
  let quoted = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      quoted = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push({ text: current, quoted })
        current = ''
        inToken = false
        quoted = false
      }
      continue
    }
    current += ch
    inToken = true
  }

  if (quote !== null) return null
  if (inToken) tokens.push({ text: current, quoted })
  return tokens.length > 0 ? tokens : null
}

function isReadOnlyGitArgs(args: string[]): boolean {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) return true

  let idx = 0
  while (idx < args.length && args[idx].startsWith('-')) {
    const flag = args[idx]
    const lowerFlag = flag.toLowerCase()
    if (READ_ONLY_GIT_GLOBAL_FLAGS.has(lowerFlag)) {
      idx++
      continue
    }
    if (flag === '-C') {
      if (idx + 1 >= args.length || !args[idx + 1] || args[idx + 1].startsWith('-')) return false
      idx += 2
      continue
    }
    // Reject -c, --config-env, --exec-path, --git-dir, --work-tree and any unknown global flags.
    return false
  }

  if (idx >= args.length) return false
  const subcmd = args[idx].toLowerCase()
  const subArgs = args.slice(idx + 1)

  for (const arg of subArgs) {
    const lower = arg.toLowerCase()
    if (
      arg === '-c' ||
      lower.startsWith('--config-env') ||
      lower === '--output' ||
      lower.startsWith('--output=') ||
      lower === '--ext-diff' ||
      lower.startsWith('--ext-diff=') ||
      lower === '--textconv' ||
      lower.startsWith('--textconv=') ||
      lower === '--filters' ||
      lower.startsWith('--filters=') ||
      lower === '--smudge' ||
      lower.startsWith('--smudge=') ||
      lower === '--clean' ||
      lower.startsWith('--clean=') ||
      lower === '--difftool' ||
      lower === '--tool' ||
      lower.startsWith('--tool=') ||
      lower === '--open-files-in-pager' ||
      lower.startsWith('--open-files-in-pager=') ||
      lower === '--exec' ||
      lower.startsWith('--exec=') ||
      (subcmd === 'grep' && /^-[^-]*O/.test(arg))
    ) {
      return false
    }
  }

  if (subcmd === 'branch') {
    let hasList = false
    let hasPositionals = false
    for (let j = 0; j < subArgs.length; j++) {
      const arg = subArgs[j]
      if (arg === '--') {
        hasPositionals ||= j + 1 < subArgs.length
        break
      }
      if (!arg.startsWith('-')) {
        hasPositionals = true
        continue
      }
      if (arg === '--list' || arg === '-l') {
        hasList = true
        continue
      }
      if (READ_ONLY_GIT_BRANCH_FLAGS.has(arg) || READ_ONLY_GIT_BRANCH_INLINE_FLAG.test(arg)) continue

      const eqIdx = arg.indexOf('=')
      const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx)
      // These filters imply --list, with HEAD as the default where Git permits it.
      if (READ_ONLY_GIT_BRANCH_FILTER_FLAGS.has(flagName)) {
        hasList = true
        continue
      }
      if (!READ_ONLY_GIT_BRANCH_VALUE_FLAGS.has(flagName)) return false
      if (eqIdx === -1) {
        if (!subArgs[j + 1] || subArgs[j + 1].startsWith('-')) return false
        j++
      }
      if (flagName === '--points-at') hasList = true
    }
    return hasList || !hasPositionals
  }

  // Other allowed subcommands do not consume option values here. Tag is excluded.
  return READ_ONLY_GIT_SUBCOMMANDS.has(subcmd)
}

function isReadOnlyNodeArgs(args: string[]): boolean {
  let idx = 0
  while (idx < args.length && READ_ONLY_NODE_SAFE_FLAGS.has(args[idx].toLowerCase())) {
    idx++
  }
  const rest = args.slice(idx)
  if (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--version')) return true
  if (rest.length === 0) return false

  const normalizedScript = rest[0].replace(/\\/g, '/').replace(/^\.\//, '')
  if (READ_ONLY_NODE_SCRIPTS.has(normalizedScript) && rest.length === 1) return true
  if (normalizedScript === 'scripts/sync-design-tokens.mjs' && rest.length === 2 && rest[1] === '--check') {
    return true
  }
  return false
}

function isReadOnlyCommandArgs(rawCmd: string, args: string[]): boolean {
  if (!rawCmd || /[\\/:$=]/.test(rawCmd)) return false

  const lowerCmd = rawCmd.toLowerCase().replace(/\.exe$/, '')

  if (lowerCmd === 'git') return isReadOnlyGitArgs(args)
  if (lowerCmd === 'node') return isReadOnlyNodeArgs(args)
  if (READ_ONLY_INSPECTION_COMMANDS.has(lowerCmd)) {
    if (lowerCmd === 'rg') {
      for (const arg of args) {
        const lower = arg.toLowerCase()
        if (lower === '--pre' || lower.startsWith('--pre=') || lower === '--pre-glob' || lower.startsWith('--pre-glob=')) {
          return false
        }
      }
    }
    return true
  }
  return false
}

function isReadOnlySegment(segment: string): boolean {
  const tokens = tokenizeSegment(segment)
  if (!tokens) return false
  const cmdToken = tokens[0]
  if (cmdToken.quoted) return false
  const args = tokens.slice(1).map(t => t.text)
  return isReadOnlyCommandArgs(cmdToken.text, args)
}

function isReadOnlyArgv(argv: unknown[]): boolean {
  if (argv.length === 0) return false
  const parts: string[] = []
  for (const item of argv) {
    if (typeof item !== 'string' || !item || item.length > 4096) return false
    if (/[\x00-\x1f\x7f\u0085\u2028\u2029<>`;&|]|\$\(|@\(|@['"]/.test(item)) return false
    parts.push(item)
  }
  const cmdTokens = tokenizeSegment(parts[0])
  if (!cmdTokens || cmdTokens[0].quoted) return false
  if (cmdTokens.length > 1) {
    const cmdSegments = splitReadOnlySegments(parts[0])
    if (!cmdSegments || cmdSegments.length !== 1) return false
  }
  const combinedArgs = [...cmdTokens.slice(1).map(t => t.text), ...parts.slice(1)]
  return isReadOnlyCommandArgs(cmdTokens[0].text, combinedArgs)
}

function extractCommandStringFromContainer(container: Record<string, unknown> | undefined): string {
  if (!container) return ''
  for (const c of [container.CommandLine, container.command]) {
    if (typeof c === 'string' && c.trim()) {
      if (Array.isArray(container.args) && container.args.every(item => typeof item === 'string')) {
        return [c.trim(), ...container.args].join(' ').trim()
      }
      return c.trim()
    }
  }
  if (Array.isArray(container.args) && container.args.every(item => typeof item === 'string')) {
    return container.args.join(' ').trim()
  }
  if (typeof container.args === 'string' && container.args.trim()) {
    return container.args.trim()
  }
  return ''
}

function extractRawExecuteCommand(toolCall: Record<string, unknown>): string {
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? (toolCall.rawInput as Record<string, unknown>)
    : undefined
  const fromRaw = extractCommandStringFromContainer(rawInput)
  if (fromRaw) return fromRaw
  if (Array.isArray(toolCall.args) && toolCall.args.every(item => typeof item === 'string')) {
    return toolCall.args.join(' ').trim()
  }
  if (typeof toolCall.args === 'string' && toolCall.args.trim()) {
    return toolCall.args.trim()
  }
  const argsObj = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? (toolCall.args as Record<string, unknown>)
    : undefined
  return extractCommandStringFromContainer(argsObj)
}

function extractExecuteCommand(toolCall: Record<string, unknown>): string {
  const raw = extractRawExecuteCommand(toolCall)
  if (raw) return raw
  return typeof toolCall.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : ''
}

function hasContainerRawExecuteFields(container: Record<string, unknown> | undefined): boolean {
  if (!container) return false
  return container.CommandLine !== undefined || container.command !== undefined || container.args !== undefined
}

function verifyRawExecuteContainer(container: Record<string, unknown>): boolean {
  const hasCommandLine = container.CommandLine !== undefined
  const hasCommand = container.command !== undefined
  const hasArgs = container.args !== undefined

  if (hasCommandLine && (hasCommand || hasArgs)) return false

  if (hasCommandLine) {
    return typeof container.CommandLine === 'string' && isReadOnlyInspectionCommand(container.CommandLine)
  }

  if (hasCommand) {
    if (typeof container.command !== 'string' || !/\S/.test(container.command)) return false
    const cmd = container.command
    if (!hasArgs) return isReadOnlyInspectionCommand(cmd)
    if (Array.isArray(container.args)) {
      return isReadOnlyArgv([cmd, ...container.args])
    }
    if (typeof container.args === 'string') {
      const argText = container.args
      if (/[\x00-\x1f\x7f\u0085\u2028\u2029<>`;&|#]|\$\(|@\(|@['"]/.test(cmd)) return false
      return isReadOnlyInspectionCommand(`${cmd} ${argText}`)
    }
    return false
  }

  if (hasArgs) {
    if (Array.isArray(container.args)) return isReadOnlyArgv(container.args)
    if (typeof container.args === 'string') return isReadOnlyInspectionCommand(container.args)
    return false
  }

  return false
}

function hasVerifiableRawExecuteFields(toolCall: Record<string, unknown>): boolean {
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? (toolCall.rawInput as Record<string, unknown>)
    : undefined
  if (hasContainerRawExecuteFields(rawInput)) return true
  if (toolCall.args !== undefined) return true
  return false
}

function isVerifiableReadOnlyExecuteToolCall(toolCall: Record<string, unknown>): boolean {
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? (toolCall.rawInput as Record<string, unknown>)
    : undefined
  const hasRawInputFields = hasContainerRawExecuteFields(rawInput)
  const hasTopArgs = toolCall.args !== undefined

  // Fail closed: execute tool calls MUST provide verifiable raw command fields; never fall back to toolCall.title.
  if (!hasRawInputFields && !hasTopArgs) return false

  if (hasRawInputFields && !verifyRawExecuteContainer(rawInput!)) return false

  if (hasTopArgs) {
    if (Array.isArray(toolCall.args)) {
      if (!isReadOnlyArgv(toolCall.args)) return false
    } else if (typeof toolCall.args === 'string') {
      if (!isReadOnlyInspectionCommand(toolCall.args)) return false
    } else if (toolCall.args && typeof toolCall.args === 'object') {
      const argsObj = toolCall.args as Record<string, unknown>
      if (!hasContainerRawExecuteFields(argsObj) || !verifyRawExecuteContainer(argsObj)) return false
    } else {
      return false
    }
  }

  return true
}

export function isReadOnlyInspectionCommand(command: string): boolean {
  const segments = splitReadOnlySegments(command)
  if (!segments || segments.length === 0) return false
  return segments.every(isReadOnlySegment)
}

function isStrictlyReadOnlyToolCall(toolCall: Record<string, unknown> | undefined): boolean {
  if (!toolCall || typeof toolCall !== 'object') return false
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  if (READ_ONLY_TOOL_KINDS.has(kind)) {
    const title = typeof toolCall.title === 'string' ? toolCall.title : ''
    const name = typeof toolCall.name === 'string' ? toolCall.name : ''
    if (MUTATING_TITLE_PATTERN.test(title) || MUTATING_TITLE_PATTERN.test(name)) return false
    if (hasVerifiableRawExecuteFields(toolCall) && !isVerifiableReadOnlyExecuteToolCall(toolCall)) return false
    return true
  }
  if (kind === 'execute') {
    return isVerifiableReadOnlyExecuteToolCall(toolCall)
  }
  return false
}

function extractUsageData(update: Record<string, unknown>): Record<string, unknown> | undefined {
  const data: Record<string, unknown> = {}
  const numericFields: [string, string[]][] = [
    ['inputTokens', ['inputTokens', 'input_tokens']],
    ['outputTokens', ['outputTokens', 'output_tokens']],
    ['totalTokens', ['totalTokens', 'total_tokens', 'used']],
    ['cachedInputTokens', ['cachedInputTokens', 'cached_input_tokens']],
    ['reasoningOutputTokens', ['reasoningOutputTokens', 'reasoning_output_tokens']],
    ['contextSize', ['size', 'contextSize', 'context_size']],
  ]
  for (const [target, keys] of numericFields) {
    for (const key of keys) {
      const value = update[key]
      if (typeof value === 'number' && Number.isFinite(value)) {
        data[target] = value
        break
      }
    }
  }
  if (typeof update.cost === 'number' && Number.isFinite(update.cost)) {
    data.cost = update.cost
  } else if (update.cost && typeof update.cost === 'object') {
    const costObj = update.cost as Record<string, unknown>
    if (typeof costObj.amount === 'number' && Number.isFinite(costObj.amount)) data.amount = costObj.amount
    if (typeof costObj.currency === 'string' && costObj.currency.trim()) data.currency = costObj.currency.trim()
  }
  return Object.keys(data).length > 0 ? data : undefined
}

const SINGLE_ALLOW_REPLIES = new Set([
  'approve',
  'accept',
  'allow',
  'allow_once',
  'allow-once',
  'allowed-once',
  'yes',
  'y',
  '允许',
  '允许一次',
  '同意',
  '通过',
])

const ALWAYS_ALLOW_REPLIES = new Set([
  'allow_always',
  'acceptForSession',
])

const REJECT_ONCE_REPLIES = new Set([
  'decline',
  'reject',
  'deny',
  'reject_once',
  'reject-once',
  'rejected',
  'no',
  'n',
  '拒绝',
])

const REJECT_ALWAYS_REPLIES = new Set([
  'reject_always',
  'reject-always',
  '始终拒绝',
])

export function parseApprovalReply(
  rawValue: string,
  options: PermissionOption[],
  readOnly: boolean,
): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  const trimmed = rawValue.trim()
  if (!trimmed) throw new Error('审批答复不能为空。')
  const lower = trimmed.toLowerCase()

  if (['cancel', 'cancelled', '取消'].includes(lower)) {
    return { outcome: 'cancelled' }
  }

  // Single-use approval must NEVER silently escalate to allow_always.
  if (SINGLE_ALLOW_REPLIES.has(lower)) {
    if (readOnly) {
      throw new Error('只读配置不允许批准变更类权限请求，请选择拒绝或取消。')
    }
    const once = pickOptionByKinds(options, ['allow_once'])
    return once ? { outcome: 'selected', optionId: once.optionId } : { outcome: 'cancelled' }
  }

  // Persistent approval is ONLY mapped on exact explicit persistent decisions (`allow_always` / `acceptForSession`).
  if (ALWAYS_ALLOW_REPLIES.has(trimmed)) {
    if (readOnly) {
      throw new Error('只读配置不允许批准变更类权限请求，请选择拒绝或取消。')
    }
    const always = pickOptionByKinds(options, ['allow_always'])
    return always ? { outcome: 'selected', optionId: always.optionId } : { outcome: 'cancelled' }
  }

  if (REJECT_ONCE_REPLIES.has(lower)) {
    const reject = pickOptionByKinds(options, ['reject_once', 'reject_always'])
    return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' }
  }

  if (REJECT_ALWAYS_REPLIES.has(lower)) {
    const reject = pickOptionByKinds(options, ['reject_always', 'reject_once'])
    return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' }
  }

  // allow_always may ONLY be selected via exact case-sensitive native optionId (never display name or case-insensitive match).
  const selected =
    options.find(opt => opt.optionId === trimmed) ??
    options.find(opt => !isOptionOfKind(opt, 'allow_always') && opt.optionId.toLowerCase() === lower) ??
    options.find(opt => !isOptionOfKind(opt, 'allow_always') && opt.name.toLowerCase() === lower)

  if (!selected) {
    throw new Error('无法识别的 ACP 审批决定，请选择可用的选项或取消。')
  }

  const isExplicitReject =
    isOptionOfKind(selected, 'reject_once') || isOptionOfKind(selected, 'reject_always')
  if (readOnly && !isExplicitReject) {
    throw new Error('只读配置不允许批准变更类权限请求，请选择拒绝或取消。')
  }

  return { outcome: 'selected', optionId: selected.optionId }
}

function safeSessionId(run: SessionRun): string | undefined {
  const id = run?.sessionId
  return typeof id === 'string' && SAFE_SESSION_ID.test(id) ? id : undefined
}

async function probe(profile: Profile, assertAuthorized?: () => void): Promise<Probe> {
  try {
    assertAuthorized?.()
    const preset = resolvePreset(profile)
    const args = buildAcpArgs(profile)
    validateAcpMode(profile.acpMode)
    validateProjectTag(profile.acpProject)
    const resolved = await resolveAcpExecutable(profile)
    assertAuthorized?.()

    const { stdout, stderr } = await execFileAsync(resolved.bin, ['--version'], {
      timeout: 8_000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    }).catch((err: { killed?: boolean; code?: number | string; message?: string }) => {
      if (err.killed) throw new Error('执行 `--version` 超时。')
      throw new Error('执行 `--version` 失败：' + redactText(err.message || String(err.code ?? 'unknown')))
    })

    assertAuthorized?.()
    const version = parseVersionOutput(stdout || stderr || '')
    const sourceLabel =
      resolved.source === 'windows-localappdata'
        ? 'Windows 默认目录'
        : resolved.source === 'profile'
          ? 'Profile 指定路径'
          : 'PATH'

    return {
      available: true,
      version,
      message: `${preset === 'antigravity' ? 'Antigravity ACP' : 'Custom ACP'} 就绪（${sourceLabel}）`,
      capabilities: [...ACP_CAPABILITIES],
      diagnostics: [
        { level: 'info', message: `可执行文件：${redactText(resolved.bin)}` },
        { level: 'info', message: `启动参数数：${args.length}` },
      ],
    }
  } catch (err) {
    assertAuthorized?.()
    return {
      available: false,
      capabilities: [],
      message: redactText((err as Error).message || 'ACP 可执行文件不可用。'),
    }
  }
}

async function run(ctx: RunContext & { isReadOnly?: () => boolean }): Promise<{ text: string; sessionId?: string }> {
  if (ctx.signal.aborted) throw cancelledError()

  const preset = resolvePreset(ctx.profile)
  const explicitMode = validateAcpMode(ctx.profile.acpMode)
  const acpProject = validateProjectTag(ctx.profile.acpProject)
  const args = buildAcpArgs(ctx.profile)
  const resolved = await resolveAcpExecutable(ctx.profile)
  if (ctx.signal.aborted) throw cancelledError()

  const cwd = resolve(ctx.cwd)
  const isReadOnly = () => ctx.profile.permissionMode === 'read-only' || ctx.isReadOnly?.() === true
  // Use 'default' (not 'plan') in read-only mode so ACP servers send permission requests
  // for safe read-only inspection commands (git diff/status/node --test) instead of failing
  // all commands internally, while our permission guard hard-denies every mutating action.
  const targetMode = isReadOnly()
    ? 'default'
    : (explicitMode ?? (ctx.profile.approvalsReviewer === 'auto_review' ? 'auto' : 'default'))
  const autoApprove =
    targetMode.toLowerCase() === 'auto' || ctx.profile.approvalsReviewer === 'auto_review'

  let sessionId: string | undefined
  let canCloseSession = false
  let collectingTurnOutput = false
  let acceptingSteer = false
  let rawTurnText = ''
  let rawOutputText = ''
  let rawThoughtText = ''
  let streamingNotified = false
  const pendingApprovals = new Map<string, PendingApproval>()
  const inflightPrompts = new Set<Promise<{ stopReason?: string; text?: string }>>()
  let phase = 'initialize'
  let client: AcpClient | undefined

  const emitSafe = (
    type: 'session' | 'activity' | 'assistant' | 'diagnostic' | 'quota' | 'usage' | 'approval' | 'user_input',
    message: string,
    data?: Record<string, unknown>,
    overrideSessionId?: string,
  ) => {
    ctx.emit({
      type,
      sessionId: overrideSessionId ?? sessionId,
      message: redactText(message),
      ...(data !== undefined ? { data: redactData(data) } : {}),
    })
  }

  const emitDiagnostic = (message: string) => {
    emitSafe('diagnostic', message)
  }

  const flushThought = () => {
    const completed = rawThoughtText.trim()
    rawThoughtText = ''
    if (!completed) return
    emitSafe('activity', '思考中：' + crop(redactText(completed), 6000), { phase: 'agent_thought' })
  }

  const flushAssistantTurn = () => {
    flushThought()
    if (!rawTurnText) return
    const completedRaw = rawTurnText
    rawTurnText = ''
    streamingNotified = false
    rawOutputText += completedRaw
    emitSafe('assistant', completedRaw)
  }

  const clearPendingApprovals = (sendCancelReply: boolean) => {
    for (const [requestId, pending] of pendingApprovals) {
      pendingApprovals.delete(requestId)
      if (sendCancelReply && client) {
        try {
          client.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } })
        } catch {
          /* Transport may already be closed. */
        }
      }
      emitSafe('activity', 'ACP 权限请求已结束', { resolvedRequestId: requestId }, pending.sessionId)
    }
  }

  const handleSessionUpdate = (packet: JsonRpcPacket) => {
    if (packet.method !== 'session/update') return
    const params = packet.params ?? {}
    if (sessionId && typeof params.sessionId === 'string' && params.sessionId !== sessionId) return
    const update = params.update
    if (!update || typeof update !== 'object') return

    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    switch (kind) {
      case 'agent_message_chunk': {
        if (!collectingTurnOutput) return
        const rawChunk = extractTextFromContent(update.content ?? update.text)
        if (!rawChunk) return
        flushThought()
        rawTurnText += rawChunk
        if (!streamingNotified) {
          streamingNotified = true
          emitSafe('activity', 'ACP 正在生成回复…', { phase: 'agent_message_streaming' })
        }
        return
      }
      case 'agent_thought_chunk': {
        if (!collectingTurnOutput) return
        const rawThought = extractTextFromContent(update.content ?? update.text)
        if (!rawThought) return
        rawThoughtText += rawThought
        return
      }
      case 'tool_call': {
        if (!collectingTurnOutput) return
        flushThought()
        const title = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : '工具调用'
        const toolKind = typeof update.kind === 'string' ? update.kind : undefined
        const status = typeof update.status === 'string' ? update.status : undefined
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
        const label = `调用工具：${redactText(title)}${status ? `（${redactText(status)}）` : ''}`
        emitSafe('activity', crop(label, 220), { phase: 'tool_call', toolCallId, kind: toolKind, status })
        return
      }
      case 'tool_call_update': {
        if (!collectingTurnOutput) return
        const title = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined
        const status = typeof update.status === 'string' ? update.status : undefined
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
        const summary = title
          ? `工具更新：${redactText(title)}${status ? `（${redactText(status)}）` : ''}`
          : `工具状态更新${status ? `：${redactText(status)}` : ''}`
        emitSafe('activity', crop(summary, 220), { phase: 'tool_call_update', toolCallId, status })
        return
      }
      case 'plan': {
        if (!collectingTurnOutput) return
        const entries = Array.isArray(update.entries) ? update.entries : []
        const firstTitle = entries
          .map((item: any) => (typeof item?.content === 'string' ? item.content : typeof item?.title === 'string' ? item.title : ''))
          .find(Boolean)
        const summary = firstTitle
          ? `执行计划（${entries.length} 项）：${crop(redactText(firstTitle), 140)}`
          : `执行计划已更新（${entries.length} 项）`
        emitSafe('activity', summary, { phase: 'plan', count: entries.length })
        return
      }
      case 'current_mode_update': {
        const modeId = typeof update.currentModeId === 'string' ? update.currentModeId : typeof update.modeId === 'string' ? update.modeId : ''
        emitSafe(
          'activity',
          modeId ? `ACP 模式已切换：${redactText(modeId)}` : 'ACP 模式已更新',
          { phase: 'current_mode_update', ...(modeId ? { modeId } : {}) },
        )
        return
      }
      case 'config_option_update':
      case 'available_commands_update': {
        // Handshake/metadata noise updates are absorbed silently without spamming timeline activity.
        return
      }
      case 'usage_update': {
        if (!collectingTurnOutput) return
        const usage = extractUsageData(update as Record<string, unknown>)
        if (usage) {
          emitSafe('usage', 'ACP 用量更新', usage)
        }
        return
      }
      default:
        return
    }
  }

  const handleServerRequest = (packet: JsonRpcPacket) => {
    const rpcId = packet.id as number | string
    if (packet.method !== 'session/request_permission') {
      client?.respondError(rpcId, -32601, 'Method not found')
      return
    }

    const params = packet.params ?? {}
    if (sessionId && typeof params.sessionId === 'string' && params.sessionId !== sessionId) {
      client?.respondError(rpcId, -32602, 'Session not owned')
      return
    }

    const toolCall = params.toolCall && typeof params.toolCall === 'object' ? (params.toolCall as Record<string, unknown>) : undefined
    const options = normalizePermissionOptions(params.options)
    const rawTitle =
      typeof toolCall?.title === 'string' && toolCall.title.trim()
        ? toolCall.title.trim()
        : typeof toolCall?.kind === 'string' && toolCall.kind.trim()
          ? toolCall.kind.trim()
          : '未命名工具操作'
    const safeTitle = crop(redactText(rawTitle), 200)
    const toolKind = typeof toolCall?.kind === 'string' ? toolCall.kind.trim() : undefined
    const toolCallId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : undefined

    // 1. Read-only mode: hard fail-closed on any mutating or non-readonly tool call.
    if (isReadOnly()) {
      if (isStrictlyReadOnlyToolCall(toolCall)) {
        const allow = pickOptionByKinds(options, ['allow_once'])
        if (allow) {
          client?.respond(rpcId, { outcome: { outcome: 'selected', optionId: allow.optionId } })
          emitSafe('activity', `只读模式已放行只读工具：${safeTitle}`, {
            phase: 'permission_readonly_allow',
            toolCallId,
            kind: toolKind,
          })
          return
        }
      }
      const reject = pickOptionByKinds(options, ['reject_once', 'reject_always'])
      client?.respond(
        rpcId,
        reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } },
      )
      emitSafe('activity', `只读模式已拒绝变更类权限请求：${safeTitle}`, {
        phase: 'permission_readonly_deny',
        toolCallId,
        kind: toolKind,
      })
      return
    }

    // 2. Auto-approve mode (non-read-only + acpMode=auto or approvalsReviewer=auto_review).
    if (autoApprove) {
      const allow = pickOptionByKinds(options, ['allow_once', 'allow_always'])
      if (allow) {
        client?.respond(rpcId, { outcome: { outcome: 'selected', optionId: allow.optionId } })
        emitSafe('activity', `已自动放行 ACP 权限：${safeTitle}`, {
          phase: 'permission_auto_allow',
          toolCallId,
          kind: toolKind,
          optionId: allow.optionId,
        })
        return
      }
    }

    // 3. Human / supervisor approval via BatonOps approval event.
    const requestId = 'acp-perm-' + randomUUID().slice(0, 12)
    pendingApprovals.set(requestId, {
      rpcId,
      options,
      sessionId: sessionId ?? String(params.sessionId ?? ''),
    })

    const decisions = mapAcpOptionsToDecisions(options)
    const rawCommand = toolCall ? extractExecuteCommand(toolCall) : ''
    const commandSummary = rawCommand ? crop(redactText(rawCommand), 1200) : safeTitle
    const question = `ACP 权限审批：${safeTitle}`
    emitSafe('approval', question, {
      requestId,
      question,
      toolCallId,
      tool: toolKind || 'acp',
      toolKind,
      command: commandSummary,
      decisions,
      options: decisions,
      optionDetails: options.map(opt => ({
        optionId: opt.optionId,
        name: opt.name,
        kind: opt.kind,
      })),
    })
  }

  const onAbort = () => {
    clearPendingApprovals(true)
    if (client && sessionId) {
      try {
        client.notify('session/cancel', { sessionId })
      } catch {
        /* Ignore if already closed. */
      }
    }
    client?.fail(cancelledError())
  }

  ctx.signal.addEventListener('abort', onAbort, { once: true })

  try {
    client = new AcpClient({
      bin: resolved.bin,
      args,
      cwd,
      onNotification: handleSessionUpdate,
      onRequest: handleServerRequest,
      onDiagnostic: emitDiagnostic,
    })

    phase = 'initialize'
    const initResult = await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'BatonOps', version: '1.1.0' },
      },
      30_000,
    )

    if (ctx.signal.aborted) throw cancelledError()

    const agentCapabilities = initResult?.agentCapabilities ?? {}
    const sessionCaps = agentCapabilities.sessionCapabilities ?? {}
    const canLoadSession = agentCapabilities.loadSession === true || Boolean(sessionCaps.load)
    canCloseSession = Boolean(sessionCaps.close)

    let sessionResult: Record<string, any> | undefined
    if (ctx.sessionId) {
      if (!SAFE_SESSION_ID.test(ctx.sessionId)) {
        throw new Error('无效的 ACP 会话 ID。')
      }
      if (!canLoadSession) {
        throw new Error('当前 ACP 服务端未声明 loadSession 能力，无法续跑既有会话，已中止以避免静默新建会话。')
      }
      phase = 'session/load'
      sessionResult = await client.request(
        'session/load',
        { sessionId: ctx.sessionId, cwd, mcpServers: [] },
        30_000,
      )
      sessionId =
        typeof sessionResult?.sessionId === 'string' && sessionResult.sessionId.trim()
          ? sessionResult.sessionId.trim()
          : ctx.sessionId
    } else {
      phase = 'session/new'
      sessionResult = await client.request('session/new', { cwd, mcpServers: [] }, 30_000)
      if (typeof sessionResult?.sessionId !== 'string' || !sessionResult.sessionId.trim()) {
        throw new Error('ACP session/new 未返回有效的 sessionId。')
      }
      sessionId = sessionResult.sessionId.trim()
    }

    emitSafe('session', ctx.sessionId ? 'ACP 会话已续接' : 'ACP 会话已就绪', {
      preset,
      agentName: typeof initResult?.agentInfo?.name === 'string' ? initResult.agentInfo.name : undefined,
      agentVersion: typeof initResult?.agentInfo?.version === 'string' ? initResult.agentInfo.version : undefined,
      permissionMode: ctx.profile.permissionMode ?? 'workspace-write',
      mode: targetMode,
      ...(acpProject ? { project: acpProject } : {}),
    })

    if (ctx.signal.aborted) throw cancelledError()

    // Configure session mode (best-effort when server omits mode list, strict read-only guard always stays active).
    const modeMatch = matchMode(targetMode, sessionResult?.modes, sessionResult?.configOptions)
    const desiredModeId =
      modeMatch.modeId ??
      (!sessionResult?.modes && targetMode ? targetMode : undefined)

    if (desiredModeId) {
      phase = 'session/set_mode'
      try {
        await client.request('session/set_mode', { sessionId, modeId: desiredModeId }, 15_000)
      } catch (err) {
        const acpErr = err as AcpError
        if (acpErr.code === 'QUOTA' || acpErr.code === 'RATE_LIMIT' || ctx.signal.aborted) throw err
        if (modeMatch.configId && modeMatch.configValue) {
          phase = 'session/set_config_option'
          await client
            .request('session/set_config_option', { sessionId, configId: modeMatch.configId, value: modeMatch.configValue }, 15_000)
            .catch(fallbackErr => {
              const fe = fallbackErr as AcpError
              if (fe.code === 'QUOTA' || fe.code === 'RATE_LIMIT' || ctx.signal.aborted) throw fallbackErr
              emitDiagnostic(`切换 ACP 模式失败（已继续执行）：${fe.message}`)
            })
        } else {
          emitDiagnostic(`切换 ACP 模式 ${desiredModeId} 失败（已继续执行）：${acpErr.message}`)
        }
      }
    } else if (modeMatch.configId && modeMatch.configValue) {
      phase = 'session/set_config_option'
      await client
        .request('session/set_config_option', { sessionId, configId: modeMatch.configId, value: modeMatch.configValue }, 15_000)
        .catch(err => {
          const acpErr = err as AcpError
          if (acpErr.code === 'QUOTA' || acpErr.code === 'RATE_LIMIT' || ctx.signal.aborted) throw err
          emitDiagnostic(`切换 ACP 模式配置失败（已继续执行）：${acpErr.message}`)
        })
    } else if (isReadOnly()) {
      emitDiagnostic('当前 ACP 服务端未提供 plan 模式，将通过权限回调强制执行只读拦截。')
    }

    if (ctx.signal.aborted) throw cancelledError()

    // Configure model and thought_level / effort.
    const modelPlan = matchModelAndEffort(
      ctx.profile.model,
      ctx.profile.effort,
      sessionResult?.models,
      sessionResult?.configOptions,
    )
    if (modelPlan.strategy === 'set_model' && modelPlan.modelId) {
      phase = 'session/set_model'
      try {
        await client.request('session/set_model', { sessionId, modelId: modelPlan.modelId }, 15_000)
      } catch (err) {
        const acpErr = err as AcpError
        if (acpErr.code === 'QUOTA' || acpErr.code === 'RATE_LIMIT' || ctx.signal.aborted) throw err
        if (modelPlan.configOptions.length > 0) {
          phase = 'session/set_config_option'
          for (const opt of modelPlan.configOptions) {
            await client
              .request('session/set_config_option', { sessionId, configId: opt.configId, value: opt.value }, 15_000)
              .catch(fallbackErr => {
                const fe = fallbackErr as AcpError
                if (fe.code === 'QUOTA' || fe.code === 'RATE_LIMIT' || ctx.signal.aborted) throw fallbackErr
                emitDiagnostic(`设置 ACP 配置 ${opt.configId} 失败：${fe.message}`)
              })
          }
        } else {
          emitDiagnostic(`设置 ACP 模型 ${modelPlan.modelId} 失败：${acpErr.message}`)
        }
      }
    } else if (modelPlan.strategy === 'set_config_options') {
      phase = 'session/set_config_option'
      for (const opt of modelPlan.configOptions) {
        await client
          .request('session/set_config_option', { sessionId, configId: opt.configId, value: opt.value }, 15_000)
          .catch(err => {
            const acpErr = err as AcpError
            if (acpErr.code === 'QUOTA' || acpErr.code === 'RATE_LIMIT' || ctx.signal.aborted) throw err
            emitDiagnostic(`设置 ACP 配置 ${opt.configId} 失败：${acpErr.message}`)
          })
      }
    }

    if (ctx.signal.aborted) throw cancelledError()

    const submitPrompt = (text: string) => {
      const request = client!.request<{ stopReason?: string; text?: string; content?: unknown }>(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text }] },
        0,
      )
      // Prevent unhandledRejection when a steered prompt rejects before the drain loop awaits it.
      request.catch(() => {})
      inflightPrompts.add(request)
      return request
    }

    ctx.bind({
      async send(text: string, assertAuthorized?: () => void) {
        if (!acceptingSteer || ctx.signal.aborted || !client || !sessionId) {
          throw new Error('ACP 当前未接收追加指令。')
        }
        assertAuthorized?.()
        submitPrompt(text)
      },
      async answer(id: string, value: string, assertAuthorized?: () => void) {
        const pending = pendingApprovals.get(id)
        if (!pending || ctx.signal.aborted || !client) {
          throw new Error('ACP 权限请求已结束或编号无效。')
        }
        assertAuthorized?.()
        const outcome = parseApprovalReply(value, pending.options, isReadOnly())
        pendingApprovals.delete(id)
        client.respond(pending.rpcId, { outcome })
        emitSafe('activity', '已向 ACP 发送权限答复', { resolvedRequestId: id }, pending.sessionId)
      },
    })

    phase = 'session/prompt'
    collectingTurnOutput = true
    acceptingSteer = true

    submitPrompt(ctx.prompt)
    let lastResult: { stopReason?: string; text?: string; content?: unknown } | undefined

    // Drain initial prompt and any follow-up prompts injected via controls.send (ao steer).
    while (inflightPrompts.size > 0) {
      const batch = [...inflightPrompts]
      for (const promise of batch) {
        inflightPrompts.delete(promise)
        const result = await promise
        if (result) lastResult = result
        flushAssistantTurn()
      }
    }

    acceptingSteer = false
    if (ctx.signal.aborted || lastResult?.stopReason === 'cancelled') {
      throw cancelledError()
    }

    if (!rawOutputText) {
      const fallbackText = extractTextFromContent(lastResult?.content ?? lastResult?.text)
      if (fallbackText) {
        rawOutputText = fallbackText
        emitSafe('assistant', fallbackText)
      }
    }

    return { text: redactText(rawOutputText), sessionId }
  } catch (err) {
    if (ctx.signal.aborted) throw cancelledError()
    const acpErr = err as AcpError
    const safeMessage = redactText(acpErr.message || String(err))
    if (acpErr.code === 'QUOTA' || acpErr.code === 'RATE_LIMIT') {
      emitSafe('quota', safeMessage, { code: acpErr.code, failureKind: acpErr.failureKind })
      throw Object.assign(new Error(safeMessage), {
        code: acpErr.code,
        rpcCode: acpErr.rpcCode,
        failureKind: acpErr.failureKind,
        retryable: acpErr.retryable,
      })
    }
    if (acpErr.code === 'CANCELLED') throw acpErr
    const wrapped: AcpError = Object.assign(
      new Error(`${phase} · ${safeMessage}`),
      acpErr.code ? { code: acpErr.code } : {},
    )
    throw wrapped
  } finally {
    acceptingSteer = false
    collectingTurnOutput = false
    clearPendingApprovals(ctx.signal.aborted)
    ctx.signal.removeEventListener('abort', onAbort)
    if (client) {
      await client.close({
        sessionId,
        cancel: ctx.signal.aborted,
        closeSession: !ctx.signal.aborted && canCloseSession,
      })
    }
  }
}

async function getSessionAccess(run: SessionRun, projectRoot: string): Promise<SessionAccess> {
  void projectRoot
  const id = safeSessionId(run)
  if (!id) {
    return {
      mode: 'ACP 原生会话',
      description: '该执行没有可定位的原生 ACP 会话 ID。',
      actions: [],
    }
  }

  let presetLabel = 'ACP'
  try {
    presetLabel = resolvePreset(run.profile) === 'antigravity' ? 'Antigravity ACP' : 'Custom ACP'
  } catch {
    presetLabel = 'ACP'
  }

  return {
    mode: `${presetLabel} 原生会话`,
    description: `已关联只读原生会话 ${id}。可复制会话 ID 或续跑命令在原生终端恢复。`,
    actions: [
      { id: 'copy-id', label: '复制会话 ID' },
      { id: 'copy-resume', label: '复制续跑命令' },
    ],
  }
}

async function performSessionAction(
  run: SessionRun,
  action: string,
  projectRoot: string,
  options: SessionActionOptions = {},
): Promise<SessionActionResult> {
  void projectRoot
  const id = safeSessionId(run)
  if (!id) throw new Error('该执行没有可定位的原生 ACP 会话 ID。')
  options.assertAuthorized?.()

  if (action === 'copy-id' || action === 'copy') {
    return { kind: 'copy', text: id }
  }

  if (action === 'copy-resume') {
    const preset = resolvePreset(run.profile)
    if (preset === 'antigravity') {
      const rawDir = run.profile.acpAppDataDir
      let dir: string | undefined
      if (rawDir === undefined) {
        dir = DEFAULT_ANTIGRAVITY_APP_DATA_DIR
      } else if (typeof rawDir === 'string') {
        if (rawDir.trim().length > 0) dir = validateAppDataDir(rawDir)
      } else if (rawDir !== null) {
        throw new Error('acpAppDataDir 必须是字符串。')
      }
      const cmd = dir ? `agy -r ${id} --app-data-dir ${quoteCliArg(dir)}` : `agy -r ${id}`
      return { kind: 'copy', text: cmd }
    }
    return { kind: 'copy', text: id }
  }

  throw new Error('不支持的 ACP 会话操作：' + action)
}

const adapter: Adapter = {
  id: 'acp',
  title: 'ACP 通用适配器（Antigravity / 外部 Agent）',
  probe,
  run,
  getSessionAccess,
  performSessionAction,
}

export default adapter
