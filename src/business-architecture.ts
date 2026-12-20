import { execFile } from 'node:child_process'
import path from 'node:path'

export type BusinessModuleLane = 'presentation' | 'application' | 'domain' | 'infrastructure'

export interface BusinessModuleDefinition {
  id: string
  name: string
  description?: string
  lane?: BusinessModuleLane
  category?: number
  icon?: string
  /** 仓库相对文件、目录前缀或 glob。 */
  paths: readonly string[]
  declaredDependencies?: readonly string[]
}

export interface BusinessArchitectureTask {
  id: string
  title?: string
  status?: string
  changedPaths?: readonly string[]
  moduleIds?: readonly string[]
}

/** 调用方只传入已验收记录，Git 核对提交的可达性和涉及路径。 */
export interface BusinessArchitectureAcceptance {
  sha: string
  taskIds?: readonly string[]
  moduleIds?: readonly string[]
}

type EvidenceStatus = 'verified' | 'partial' | 'unknown'
type ModuleTask = Pick<BusinessArchitectureTask, 'id' | 'title' | 'status'>
type SourceReference = {path: string; line: number; targetPath: string}
type AcceptedCommit = {sha: string; taskIds: string[]; paths: string[]; declaredModule: boolean}

export interface BusinessModuleNode {
  id: string
  name: string
  description: string
  lane?: BusinessModuleLane
  category?: number
  icon?: string
  paths: string[]
  sourcePaths: string[]
  declaredDependencies: string[]
  observedDependencies: {moduleId: string; evidence: SourceReference[]}[]
  tasks: ModuleTask[]
  acceptedCommits: AcceptedCommit[]
  evidenceStatus: EvidenceStatus
  unknownReasons: string[]
}

export interface BusinessArchitectureEdge {
  from: string
  to: string
  kind: 'declared' | 'observed'
  evidence: 'declared' | 'unknown' | SourceReference[]
  undeclared: boolean | null
  cyclic: boolean
}

export interface BusinessArchitectureGraph {
  version: 1
  root: string
  head: string | null
  generatedAt: string
  source: 'config' | 'fallback'
  modules: BusinessModuleNode[]
  edges: BusinessArchitectureEdge[]
  unmappedPaths: string[]
  summary: {
    evidenceStatus: EvidenceStatus
    unknownReasons: string[]
    moduleCount: number
    edgeCount: number
    unmappedPathCount: number
  }
}

export interface BusinessArchitectureInput {
  root: string
  config?: {version: 1; modules: readonly BusinessModuleDefinition[]}
  tasks?: readonly BusinessArchitectureTask[]
  acceptedCommits?: readonly BusinessArchitectureAcceptance[]
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const SCRIPT = /\.[cm]?[jt]s$/i
const JSX_SCRIPT = /\.[cm]?[jt]sx$/i
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|scss|sass|less|py|pyi|rb|php|go|rs|java|kt|swift|cs|fs|c|h|cc|cpp|cxx|hpp|zig|lua|sh|ps1|sql)$/i
const SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs']
const GIT_BUDGET_MS = 10_000
const GIT_OUTPUT_LIMIT = 16 * 1024 * 1024

function gitReader(root: string) {
  const deadline = performance.now() + GIT_BUDGET_MS
  const env: NodeJS.ProcessEnv = {...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'}
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[name]
  }
  return (args: string[], input?: string): Promise<Buffer | null> => {
    const timeout = Math.floor(deadline - performance.now())
    if (timeout <= 0) return Promise.resolve(null)
    return new Promise(resolve => {
      const child = execFile('git', ['--no-optional-locks', '--no-lazy-fetch', '--no-replace-objects', ...args], {
        cwd: root, env, encoding: 'buffer', windowsHide: true, timeout, maxBuffer: GIT_OUTPUT_LIMIT
      }, (error, stdout) => resolve(error ? null : stdout))
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    })
  }
}

function repositoryPath(value: string) {
  const p = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!p || p.startsWith('/') || /^[a-z]:/i.test(p) || p.includes('\0') || p.split('/').includes('..')) return null
  return p
}

function pathMatcher(patterns: readonly string[]) {
  const normalized = patterns.map(repositoryPath).filter(p => p !== null)
  return (file: string) => normalized.some(p => /[*?\[\]{}()]/.test(p)
    ? path.posix.matchesGlob(file, p)
    : p === file || file.startsWith(p + '/'))
}

function treeFiles(tree: Buffer | null) {
  const files = new Map<string, string>()
  for (const entry of tree?.toString().split('\0') ?? []) {
    const match = /^(?:100644|100755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry)
    if (match) files.set(match[2], match[1])
  }
  return files
}

function readBlobs(batch: Buffer | null) {
  const blobs = new Map<string, string>()
  if (!batch) return blobs
  let offset = 0
  while (offset < batch.length) {
    const newline = batch.indexOf(10, offset)
    if (newline < 0) break
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(batch.toString('ascii', offset, newline))
    offset = newline + 1
    if (!header) continue
    const end = offset + Number(header[2])
    if (batch[end] !== 10) break
    blobs.set(header[1], batch.toString('utf8', offset, end))
    offset = end + 1
  }
  return blobs
}

function templateEnd(source: string, offset: number) {
  const text = /\\[\s\S]|\$\{|`/g
  const expression = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[`{}]/g
  // 0 是模板文本，正数是插值表达式中尚未闭合的大括号数。
  const levels = [0]
  while (levels.length) {
    const top = levels.length - 1
    const scan = levels[top] === 0 ? text : expression
    scan.lastIndex = offset
    const token = scan.exec(source)?.[0]
    if (!token) return source.length
    offset = scan.lastIndex
    if (scan === text) {
      if (token === '`') levels.pop()
      else if (token === '${') levels.push(1)
    } else if (token === '`') levels.push(0)
    else if (token === '{') levels[top]++
    else if (token === '}' && --levels[top] === 0) levels.pop()
  }
  return offset
}

/** 轻量读取相对静态导入和再导出，保留原始源码行号。 */
function staticReferences(source: string, mayContainJsx: boolean) {
  // Transpilers also accept JSX in .js. Mark ambiguous blobs incomplete rather
  // than lexing element text or multiline JSX attributes as static imports.
  let lastJsxEnd = -1
  if (mayContainJsx) {
    for (const end of source.matchAll(/<\s*\/\s*(?:>|[\p{ID_Start}$_])|\/\s*>/gu)) lastJsxEnd = end.index
  }
  const jsxOpening = /\s*(?:>|[\p{ID_Start}$_])/uy
  const lex = /#![^\r\n]*|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|("(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*')|([\p{ID_Start}$_][\p{ID_Continue}$]*|\S)/gu
  const tokens: RegExpExecArray[] = []
  for (let token = lex.exec(source); token; token = lex.exec(source)) {
    if (token[2] === '`') {
      lex.lastIndex = templateEnd(source, lex.lastIndex)
      token[0] = source.slice(token.index, lex.lastIndex)
    }
    if (token[2] === '<' && token.index < lastJsxEnd) {
      jsxOpening.lastIndex = lex.lastIndex
      if (jsxOpening.test(source)) return null
    }
    if (token[1] || token[2]) tokens.push(token)
  }
  const word = (i: number) => tokens[i]?.[2]
  const identifier = (i: number) => /^[\p{ID_Start}$_]/u.test(word(i) ?? '')
  const references: {line: number; specifier: string}[] = []
  let line = 1
  let lastOffset = 0
  for (const [index, token] of tokens.entries()) {
    if (token[2] !== 'import' && token[2] !== 'export') continue
    const previous = tokens[index - 1]
    if (previous && previous[2] !== ';' && previous[2] !== '}' &&
        !/[\r\n]/.test(source.slice(previous.index! + previous[0].length, token.index))) continue

    const importing = token[2] === 'import'
    let next = index + 1
    if (!importing || !tokens[next]?.[1]) {
      if (word(next) === 'type' && word(next + 1) !== 'from' && word(next + 1) !== ',') next++
      if (importing && identifier(next)) {
        next++
        if (word(next) === ',') next++
      }
      if (word(next) === '{') {
        next++
        while (tokens[next] && word(next) !== '}' && word(next) !== ';' && word(next) !== '{') next++
        if (word(next++) !== '}') continue
      } else if (word(next) === '*') {
        next++
        if (word(next) === 'as' && (identifier(next + 1) || tokens[next + 1]?.[1])) next += 2
      } else if (!importing) continue
      if (word(next++) !== 'from') continue
    }
    const specifier = tokens[next]?.[1]?.slice(1, -1)
    if (!specifier || !/^\.\.?\//.test(specifier) || specifier.includes('\\')) continue
    const offset = token.index!
    line += (source.slice(lastOffset, offset).match(/\r\n?|\n/g) ?? []).length
    lastOffset = offset
    references.push({line, specifier})
  }
  return references
}

function resolveReference(source: string, specifier: string, files: Map<string, string>) {
  const target = path.posix.join(path.posix.dirname(source), specifier).replace(/\/$/, '')
  if (files.has(target)) return target
  if (path.posix.extname(target)) return null
  const candidates = SCRIPT_EXTENSIONS.flatMap(ext => [target + ext, target + '/index' + ext])
    .filter(candidate => files.has(candidate))
  return candidates.length === 1 ? candidates[0] : null
}

function markCycles(edges: BusinessArchitectureEdge[]) {
  for (const kind of ['declared', 'observed'] as const) {
    const neighbors = new Map<string, string[]>()
    const known = edges.filter(edge => edge.kind === kind && edge.evidence !== 'unknown')
    for (const edge of known) {
      if (!neighbors.has(edge.from)) neighbors.set(edge.from, [])
      neighbors.get(edge.from)!.push(edge.to)
    }
    const reachable = new Map<string, Set<string>>()
    for (const edge of known) {
      let seen = reachable.get(edge.to)
      if (!seen) {
        seen = new Set([edge.to])
        const pending = [edge.to]
        while (pending.length) {
          for (const id of neighbors.get(pending.pop()!) ?? []) {
            if (!seen.has(id)) {
              seen.add(id)
              pending.push(id)
            }
          }
        }
        reachable.set(edge.to, seen)
      }
      edge.cyclic = seen.has(edge.from)
    }
  }
}

export async function buildBusinessArchitecture(input: BusinessArchitectureInput): Promise<BusinessArchitectureGraph> {
  const root = path.resolve(input.root)
  const generatedAt = new Date().toISOString()
  const readGit = gitReader(root)
  const headInfo = await readGit(['rev-parse', '--show-prefix', '--verify', 'HEAD^{commit}'])
  const [prefix, commit] = headInfo?.toString().split(/\r?\n/) ?? []
  const head = prefix === '' && OBJECT_ID.test(commit ?? '') ? commit : null
  const tree = head ? await readGit(['ls-tree', '-r', '-z', '--full-tree', head]) : null
  const files = treeFiles(tree)
  const graphUnknown: string[] = []
  if (!head) graphUnknown.push('仓库根目录没有可读的 HEAD 提交')
  else if (!tree) graphUnknown.push('无法读取 HEAD 的源码路径')

  const definitions = new Map(input.config?.version === 1 ? input.config.modules.map(module => [module.id, module]) : [])
  if (!definitions.size) graphUnknown.push('没有已声明的业务模块')
  const matchers = new Map([...definitions].map(([id, module]) => [id, pathMatcher(module.paths)]))
  const owners = new Map([...files.keys()].map(file => [file, [...matchers]
    .filter(([, matches]) => matches(file)).map(([id]) => id)]))
  const taskIndex = new Map((input.tasks ?? []).map(task => [task.id, task]))

  const observed = new Map<string, Map<string, SourceReference[]>>()
  const incomplete = new Set<string>()
  const unscannedJsx = new Set<string>()
  const scripts = [...files].filter(([file]) => {
    const moduleIds = owners.get(file) ?? []
    // The lightweight lexer cannot distinguish JSX text from JavaScript tokens.
    // Exclude it from observation rather than reporting display text as an import.
    if (JSX_SCRIPT.test(file)) moduleIds.forEach(id => unscannedJsx.add(id))
    return SCRIPT.test(file) && moduleIds.length > 0
  })
  const objectIds = [...new Set(scripts.map(([, oid]) => oid))]
  const blobs = objectIds.length ? readBlobs(await readGit(['cat-file', '--batch'], objectIds.join('\n') + '\n')) : new Map<string, string>()
  for (const [file, oid] of scripts) {
    const moduleIds = owners.get(file)!
    const source = blobs.get(oid)
    if (source === undefined) {
      moduleIds.forEach(id => incomplete.add(id))
      continue
    }
    const references = staticReferences(source, /\.[cm]?js$/i.test(file))
    if (references === null) {
      moduleIds.forEach(id => unscannedJsx.add(id))
      continue
    }
    for (const {line, specifier} of references) {
      const targetPath = resolveReference(file, specifier, files)
      if (!targetPath) continue
      for (const from of moduleIds) {
        for (const to of owners.get(targetPath) ?? []) {
          if (from === to) continue
          if (!observed.has(from)) observed.set(from, new Map())
          const targets = observed.get(from)!
          if (!targets.has(to)) targets.set(to, [])
          targets.get(to)!.push({path: file, line, targetPath})
        }
      }
    }
  }

  const acceptances = new Map<string, {taskIds: Set<string>; moduleIds: Set<string>}>()
  for (const record of definitions.size ? input.acceptedCommits ?? [] : []) {
    if (!OBJECT_ID.test(record.sha)) {
      graphUnknown.push('存在缺少有效完整 SHA 的验收记录')
      continue
    }
    const sha = record.sha.toLowerCase()
    if (!acceptances.has(sha)) acceptances.set(sha, {taskIds: new Set(), moduleIds: new Set()})
    const accepted = acceptances.get(sha)!
    record.taskIds?.forEach(id => accepted.taskIds.add(id))
    record.moduleIds?.forEach(id => accepted.moduleIds.add(id))
  }
  const changes = new Map<string, string[]>()
  const acceptedIds = [...acceptances.keys()]
  const typeCheck = head && acceptedIds.length && await readGit(['cat-file', '--batch-check=%(objecttype)'], acceptedIds.join('\n') + '\n')
  const objectTypes = typeCheck ? typeCheck.toString().split(/\r?\n/) : []
  const recentRaw = head && acceptedIds.length ? await readGit(['rev-list', '--max-count=500', head]) : null
  const recentSet = new Set(recentRaw ? recentRaw.toString().split(/\r?\n/).filter(Boolean) : [])
  const reachableIds: string[] = []
  const needAncestorCheck: string[] = []
  for (const [index, sha] of acceptedIds.entries()) {
    if (!head || objectTypes[index] !== 'commit') {
      graphUnknown.push(`无法核实验收提交 ${sha} 在当前 HEAD 中的改动`)
    } else if (recentSet.has(sha)) {
      reachableIds.push(sha)
    } else {
      needAncestorCheck.push(sha)
    }
  }
  if (needAncestorCheck.length && head) {
    const checks = await Promise.all(needAncestorCheck.map(async sha => ({
      sha,
      ok: Boolean(await readGit(['merge-base', '--is-ancestor', sha, head]))
    })))
    for (const {sha, ok} of checks) {
      if (ok) reachableIds.push(sha)
      else graphUnknown.push(`无法核实验收提交 ${sha} 在当前 HEAD 中的改动`)
    }
  }
  if (reachableIds.length) {
    const batchDiff = await readGit(
      ['diff-tree', '--stdin', '--root', '--diff-merges=first-parent', '-r', '-z', '--no-renames', '--name-only', '--format=COMMIT:%H'],
      reachableIds.join('\n') + '\n'
    )
    if (batchDiff) {
      const tokens = batchDiff.toString('utf8').split('\0')
      let currentSha: string | null = null
      for (const raw of tokens) {
        const token = raw.replace(/^\n+/, '')
        if (!token) continue
        if (token.startsWith('COMMIT:') && OBJECT_ID.test(token.slice(7))) {
          currentSha = token.slice(7).toLowerCase()
          if (!changes.has(currentSha)) changes.set(currentSha, [])
        } else if (currentSha) {
          changes.get(currentSha)!.push(token)
        }
      }
    }
    for (const sha of reachableIds) {
      if (!changes.has(sha)) graphUnknown.push(`无法核实验收提交 ${sha} 在当前 HEAD 中的改动`)
    }
  }

  const edges: BusinessArchitectureEdge[] = []
  const modules = [...definitions].map(([id, definition]): BusinessModuleNode => {
    const matches = matchers.get(id)!
    const sourcePaths = [...owners.keys()].filter(file => owners.get(file)!.includes(id))
    const declaredDependencies = [...new Set(definition.declaredDependencies)]
    const observedDependencies = [...(observed.get(id) ?? [])].map(([moduleId, evidence]) => ({moduleId, evidence}))
    for (const to of declaredDependencies) {
      edges.push({from: id, to, kind: 'declared', evidence: definitions.has(to) ? 'declared' : 'unknown', undeclared: null, cyclic: false})
    }
    for (const {moduleId: to, evidence} of observedDependencies) {
      edges.push({from: id, to, kind: 'observed', evidence, undeclared: definition.declaredDependencies === undefined
        ? null : !declaredDependencies.includes(to), cyclic: false})
    }

    const unknownReasons: string[] = []
    if (!sourcePaths.length) unknownReasons.push('没有命中 HEAD 中的已跟踪源码路径')
    if (definition.declaredDependencies === undefined && !observedDependencies.length) unknownReasons.push('没有依赖声明或源码引用证据')
    for (const target of declaredDependencies) {
      if (!definitions.has(target)) unknownReasons.push(`声明依赖的模块 ${target} 未定义`)
    }
    if (incomplete.has(id)) unknownReasons.push('部分源码无法读取，观测依赖不完整')
    if (unscannedJsx.has(id)) unknownReasons.push('JSX/TSX 或含疑似 JSX 的 JS 源码未做静态导入扫描，观测依赖不完整；可通过声明补充')

    const linked = new Set([...taskIndex.values()].filter(task => task.moduleIds?.includes(id) ||
      task.changedPaths?.some(file => {
        const candidate = repositoryPath(file)
        return candidate !== null && matches(candidate)
      })).map(task => task.id))
    const acceptedCommits: AcceptedCommit[] = []
    for (const [sha, changedPaths] of changes) {
      const acceptance = acceptances.get(sha)!
      const paths = changedPaths.filter(matches)
      const declaredModule = acceptance.moduleIds.has(id)
      if (!paths.length && !declaredModule) continue
      const taskIds = [...acceptance.taskIds].sort()
      taskIds.forEach(taskId => linked.add(taskId))
      acceptedCommits.push({sha, taskIds, paths, declaredModule})
    }
    const tasks = [...linked].sort().map(taskId => {
      const task = taskIndex.get(taskId)
      return {id: taskId, title: task?.title, status: task?.status}
    })
    if (!tasks.length) unknownReasons.push('没有可关联的工单')
    if (!acceptedCommits.length) unknownReasons.push('没有可核实的验收提交')
    else if (acceptedCommits.some(record => !record.taskIds.length)) unknownReasons.push('部分验收提交没有关联工单证据')
    const hasEvidence = sourcePaths.length || tasks.length || acceptedCommits.length ||
      declaredDependencies.some(target => definitions.has(target))
    return {id, name: definition.name, description: definition.description ?? '',
      ...(definition.lane ? {lane: definition.lane} : {}),
      ...(Number.isInteger(definition.category) ? {category: definition.category} : {}),
      ...(definition.icon ? {icon: definition.icon} : {}),
      paths: [...definition.paths], sourcePaths,
      declaredDependencies, observedDependencies, tasks, acceptedCommits, unknownReasons,
      evidenceStatus: unknownReasons.length ? (hasEvidence ? 'partial' : 'unknown') : 'verified'}
  })
  markCycles(edges)
  const unmappedPaths = [...owners].filter(([file, ids]) => !ids.length && SOURCE.test(file)).map(([file]) => file)
  return {version: 1, root, head, generatedAt, source: definitions.size ? 'config' : 'fallback', modules, edges, unmappedPaths,
    summary: {moduleCount: modules.length, edgeCount: edges.length, unmappedPathCount: unmappedPaths.length,
      unknownReasons: [...new Set(graphUnknown)],
      evidenceStatus: modules.every(module => module.evidenceStatus === 'unknown') ? 'unknown'
        : graphUnknown.length || modules.some(module => module.evidenceStatus !== 'verified') ? 'partial' : 'verified'}}
}
