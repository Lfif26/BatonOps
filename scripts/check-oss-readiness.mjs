import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ELECTRON_VERSION, ELECTRON_SHA256 } from './electron-integrity.mjs'
import { RELEASE_APP_FILES, LITE_ONLY_RELEASE_APP_FILES, OPTIONAL_RELEASE_APP_FILES } from './pack-portable.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const required = [...RELEASE_APP_FILES, ...LITE_ONLY_RELEASE_APP_FILES]
const textFile = /\.(?:md|mdx|markdown|txt|[mc]?[tj]sx?|jsonc?|html?|css|ya?ml|cmd|ps1|sh|svg|toml|xml)$/i
const personal = /(?:[A-Z]:[\\/]+(?:Users|AgentWorks)[\\/]+|\/Users\/)(?!<|%|\$|\{)[^\\/\s"'<>]+/i
const token = /\b(?:sk-[\w-]{12,}|ghp_[\w]{12,}|github_pat_[\w]{12,}|ao_sup_[\w-]{12,})/
const session = /codex:\/\/threads\/(?!example\b|placeholder\b|00000000-0000-0000-0000-000000000000\b)[a-z0-9_-]{8,}/i
const rules = [
  ['personal-path', personal], ['possible-token', token],
  ['private-key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['private-session', session]
]

// Only reviewed, complete mock literals in their original tests. Remove these
// exact matches for classification only; any other match on the line still blocks.
const fixtureLiterals = new Map([
  ['desktop/bridge.test.mjs', [
    "'bound:codex:sk-" + "fixture-identifier'",
    ...['target-key', 'run-id', 'session-id'].map(id => "'sk-" + "fixture-" + id + "'"),
    ...mockThreads('archived', 'history-session')
  ]],
  ['desktop/m11-workspace.test.mjs', [
    "'-----BEGIN OPENSSH " + "PRIVATE KEY-----\\nfixture-pem\\n-----END OPENSSH PRIVATE KEY-----'"
  ]],
  ['desktop/renderer.test.mjs', mockThreads('window-target-a', 'thread-123', 'relay-session',
    'quota-session', 'wrong-session', 'good-history', 'old-external')],
  ['plugins/codex/history.test.ts', mockThreads('0190f5c2', 'another-thread')],
  ['plugins/dsh/native.test.ts', ["'测试 sk-" + "abcdefghijklmno'"]]
])

function mockThreads(...ids) {
  return ids.map(id => "'codex://threads/" + id + "'")
}

function syntheticOnly(file, line, pattern) {
  const literals = fixtureLiterals.get(file)
  if (!literals) return false
  for (const literal of literals) line = line.replaceAll(literal, ' ')
  return !pattern.test(line)
}

// Do not follow a directory link even to check a Markdown target's existence.
function inspect(root, rel) {
  let current = root, stat
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..' || /[:\\\0]/.test(part)) return null
    current = path.join(current, part)
    stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || path.relative(current, realpathSync(current)) !== '') return null
    if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) return null
  }
  return stat
}

function broken(root, file, href) {
  if (!href || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(href)) return false
  try {
    const value = decodeURIComponent(href.split(/[?#]/)[0]).replaceAll('\\', '/')
    if (!value) return false
    const rel = path.posix.normalize(value.startsWith('/') ? value.slice(1) :
      path.posix.join(path.posix.dirname(file), value)).replace(/\/$/, '')
    return rel !== '.' && rel !== '' && !inspect(root, rel)
  } catch { return true }
}

// Load only the project's bundled lexer, never a module supplied by a scanned fixture.
// Check the path before import so a missing/redirected dependency remains a diagnostic.
const marked = inspect(path.resolve(ROOT), 'vendor/marked/marked.esm.js')?.isFile()
  ? (await import('../vendor/marked/marked.esm.js')).marked : null

function checkMarkdown(root, file, source, report) {
  if (!marked) return // the required-file check reports the missing dependency
  const markdown = source.replace(/\r\n?/g, '\n')
  let offset = 0, firstLine = 1
  for (const block of marked.lexer(markdown)) {
    const start = markdown.indexOf(block.raw, offset)
    if (start >= 0) {
      firstLine += markdown.slice(offset, start).split('\n').length - 1
      offset = start
    }
    // Only lexer-produced links and images count. References resolve at their use site.
    let cursor = 0
    marked.walkTokens([block], token => {
      const pos = block.raw.indexOf(token.raw, cursor)
      if (pos >= 0 && ['code', 'codespan', 'html', 'escape', 'link', 'image'].includes(token.type)) {
        cursor = pos + token.raw.length
      }
      if (token.type !== 'link' && token.type !== 'image') return
      if (!broken(root, file, token.href)) return
      const line = firstLine + block.raw.slice(0, Math.max(0, pos)).split('\n').length - 1
      report(file, line, 'broken-link')
    })
    if (start >= 0) {
      offset += block.raw.length
      firstLine += block.raw.split('\n').length - 1
    }
  }
}

// Never embed private repository identifiers or hashes in the published scanner.
// When run inside a private repo whose trusted baseline defines githubRepositoryId,
// read that numeric ID dynamically; the public repo leaves it null.
function configuredPrivateRepoId() {
  try {
    const raw = JSON.parse(readFileSync(path.join(ROOT, 'config', 'trusted-policy-baseline.json'), 'utf8'))
    return Number.isSafeInteger(raw?.githubRepositoryId) && raw.githubRepositoryId > 0 ? String(raw.githubRepositoryId) : null
  } catch { return null }
}
const dshHistoricSession = /\bsession-(?!00000000-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
const codexHistoricUuid = /\b01a[0-9a-f]{5}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i
const privatePath = /(?:[a-z]:[\\/]+AgentWorks\b|\/home\/(?!<|%|\$|\{)[\w.-]+)/i
const privateArtifact = /(?:^|\/)(?:\.ao|\.env(?:\..*)?|[^/]+\.(?:log|jsonl|sqlite(?:3)?(?:-wal|-shm)?|pem|key|p12|pfx))(?:\/|$)/i
function buildStrictRules(privateRepoId) {
  const idPattern = privateRepoId && /^\d{6,}$/.test(String(privateRepoId))
    ? new RegExp('\\b' + String(privateRepoId) + '\\b') : null
  const privateIdentity = value => /ao[_]private|codex-62[-]astra-audit/i.test(value) || Boolean(idPattern?.test(value))
  return [
    ['personal-path', personal], ['possible-token', token],
    ['private-key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
    ['private-session', {test: value => session.test(value) || dshHistoricSession.test(value) || codexHistoricUuid.test(value)}],
    ['private-identity', {test: privateIdentity}], ['private-path', privatePath],
    ['credential', /\bBearer\s+[\w.~+-]{12,}|\b(?:api[_-]?key|access[_-]?token|password|secret)["']?\s*[:=]\s*["']?[a-z0-9._-]{16,}\b/i]
  ]
}

// Only public trees have empty architecture histories. Inspect JSON strings
// before key deduplication so escapes and shadowed properties cannot hide an ID.
function hasPrivateArchitecture(source) {
  try {
    const doc = JSON.parse(source)
    if (!Array.isArray(doc?.acceptedCommits) || doc.acceptedCommits.length) return true
    for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
      const value = JSON.parse(token[0])
      if (/[a-f0-9]{40}|T-[a-f0-9]{8}-[a-f0-9]{3}/i.test(value)) return true
      if (value === 'acceptedCommits') {
        const rest = source.slice(token.index + token[0].length)
        if (/^\s*:/.test(rest) && !/^\s*:\s*\[\s*\]/.test(rest)) return true
      }
    }
    return false
  } catch { return true }
}

export function scanOssReadiness(root = ROOT, { strictAll = false, privateRepoId = configuredPrivateRepoId() } = {}) {
  root = path.resolve(root)
  if (!lstatSync(root).isDirectory() || path.relative(root, realpathSync(root)) !== '') throw Error('Invalid root')
  if (strictAll && !marked) throw Error('Markdown lexer unavailable')
  const activeRules = strictAll ? buildStrictRules(privateRepoId) : rules
  const files = new Set(required)
  const findings = []
  const counts = { blocker: 0, info: 0 }
  const byRule = {}
  const report = (file, line, rule) => {
    const severity = !strictAll && (file.startsWith('docs/archive/') || rule === 'synthetic-test-fixture') ? 'info' : 'blocker'
    const safePath = activeRules.some(([, re]) => re.test(file)) ? '[redacted]' : file
    findings.push({ file: safePath, line, rule, severity })
    counts[severity]++
    byRule[rule] = (byRule[rule] ?? 0) + 1
  }
  function walk(rel) {
    if (rel && !inspect(root, rel)?.isDirectory()) {
      if (lstatSync(path.join(root, rel), { throwIfNoEntry: false })) report(rel, 0, 'unsafe-entry')
      return
    }
    for (const name of readdirSync(path.join(root, rel)).sort()) {
      if (!strictAll && (name.startsWith('.') || ['node_modules', 'dist', 'coverage'].includes(name))) continue
      const file = rel ? rel + '/' + name : name
      const stat = inspect(root, file)
      // Only Git's own checkout metadata is outside the public tree.
      if (strictAll && file === '.git' && stat?.isDirectory() && inspect(root, '.git/HEAD')?.isFile()) continue
      if (strictAll && (privateArtifact.test(file) || activeRules.some(([,re]) => re.test(file)))) report(file, 0, 'private-entry')
      if (!stat) report(file, 0, 'unsafe-entry')
      else if (stat.isDirectory()) walk(file)
      else if (strictAll || textFile.test(name)) files.add(file)
    }
  }
  if (strictAll) walk('')
  else for (const folder of ['docs', 'src', 'desktop', 'plugins', 'scripts']) walk(folder)
  for (const file of OPTIONAL_RELEASE_APP_FILES) if (inspect(root, file)) files.add(file)

  let scanned = 0
  for (const file of [...files].sort()) {
    if (!inspect(root, file)?.isFile()) {
      report(file, 0, 'missing-or-unsafe-release-file')
      continue
    }
    const bytes = readFileSync(path.join(root, file))
    let source
    try {
      source = strictAll ? new TextDecoder('utf-8', {fatal: true}).decode(bytes) : bytes.toString('utf8')
      if (strictAll && source.includes('\0')) throw Error('binary')
    } catch { report(file, 0, 'unverified-content'); continue }
    scanned++
    if (strictAll && /^docs\/business-architecture(?:\.example)?\.json$/i.test(file) &&
        hasPrivateArchitecture(source)) report(file, 0, 'private-architecture-history')
    if (strictAll && /^scripts\/dot-dispatch\.mjs$/i.test(file)) report(file, 0, 'private-entry')
    if (file === 'THIRD_PARTY_NOTICES.md' &&
        !['vendor/marked/LICENSE.md', '15.0.12', 'MIT', 'Electron', ELECTRON_VERSION, ELECTRON_SHA256,
          'win32-x64', 'electron.exe', 'Node.js', 'Git', 'Codex', 'DSH'].every(item => source.includes(item))) {
      report(file, 0, 'third-party-notices')
    }
    if (file === 'vendor/marked/LICENSE.md' && !(/Marked/i.test(source) && /Permission is hereby granted/i.test(source))) {
      report(file, 0, 'marked-license')
    }
    if (file === 'vendor/marked/marked.esm.js' && !/https:\/\/github\.com\/markedjs\/marked\b/.test(source)) {
      report(file, 0, 'marked-source')
    }
    if (file === 'scripts/electron-integrity.mjs' &&
        (ELECTRON_VERSION !== '45.4.1' || ELECTRON_SHA256 !== 'a547b53fbee4dd4adca1a88e215270d06f7cb1e7d333ee402fb3dd677392a87a' ||
         !source.includes("export const ELECTRON_VERSION = '" + ELECTRON_VERSION + "'") ||
         !source.includes("export const ELECTRON_SHA256 = '" + ELECTRON_SHA256 + "'"))) {
      report(file, 0, 'electron-registration')
    }
    for (const [index, line] of source.split(/\r?\n/).entries()) {
      for (const [rule, pattern] of activeRules) if (pattern.test(line)) {
        const synthetic = !strictAll && rule !== 'personal-path' && syntheticOnly(file, line, pattern)
        report(file, index + 1, synthetic ? 'synthetic-test-fixture' : rule)
      }
    }
    if (/\.(?:md|mdx|markdown)$/i.test(file)) checkMarkdown(root, file, source, report)
  }
  return { scanned, counts, byRule, findings }
}

if (process.argv[1] && path.relative(fileURLToPath(import.meta.url), path.resolve(process.argv[1])) === '') {
  try {
    const args = process.argv.slice(2)
    let root
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--json' || args[i] === '--strict-all') continue
      if (args[i] !== '--root' || root || !args[i+1] || args[i+1].startsWith('-')) throw Error('Invalid arguments')
      root = args[++i]
    }
    const result = scanOssReadiness(root, {strictAll: args.includes('--strict-all')})
    if (process.argv.includes('--json')) console.log(JSON.stringify(result))
    else {
      for (const { file, line, rule, severity } of result.findings) console.log(severity, rule, file + ':' + line)
      console.log('扫描', result.scanned, '阻塞', result.counts.blocker, '提示', result.counts.info)
    }
    if (result.counts.blocker) process.exitCode = 1
  } catch {
    console.error('开源合规扫描未完成，请检查文件与目录可读性')
    process.exitCode = 2
  }
}
