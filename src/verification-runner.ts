import {spawn} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat, mkdtemp, readFile, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import type {DatabaseSync} from 'node:sqlite'
import {StringDecoder} from 'node:string_decoder'
import type {DeliveryIdentity, DeliveryRevision, ExecutedTestReceipt, TestEnvironment} from './delivery-policy.ts'
import {redactSupervisorCredential} from './supervisor-credential.ts'

export interface VerificationCommand {
  readonly executable: string
  readonly args: readonly string[]
}

/** 'allow-process-group' opts into best-effort POSIX control: independently detached descendants may survive. */
export type ProcessTreeControl = 'require-kernel' | 'allow-process-group'

export interface DirectedVerificationOptions {
  readonly store: DatabaseSync
  /** The trusted service binds an isolated, frozen execution checkout to revision and guards it until return. */
  readonly cwd: string
  readonly identity: DeliveryIdentity
  readonly revision: DeliveryRevision
  readonly acceptance: string
  readonly dependencyFiles?: readonly string[]
  /** This is a trusted service configuration, never a Worker-supplied suggestion. */
  readonly command: VerificationCommand
  /** Absolute programs the trusted service explicitly enables, in addition to this Node executable. */
  readonly allowedExecutables?: readonly string[]
  readonly runtimeLabel?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Defaults to requiring OS-enforced tree control before any process starts. */
  readonly processTreeControl?: ProcessTreeControl
  /** Limit per stream; truncated partial lines are omitted, not returned with a clipped secret. */
  readonly maxOutputBytes?: number
}

type ReceiptFacts = Omit<ExecutedTestReceipt, 'evidenceHash' | 'verifiedEvidenceHash'>
type Failure = 'spawn_failed' | 'process_terminated' | 'timeout' | 'aborted' | 'dependencies_changed' |
  'process_tree_control_unavailable'
type ExecutionFacts = {
  readonly startedAt: string
  readonly finishedAt: string
  readonly exitCode: number | null
  readonly outcome: ExecutedTestReceipt['outcome']
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly failure: Failure | null
}
export type VerificationReceiptBody = ReceiptFacts & ExecutionFacts & {readonly version: 1}
export type VerificationReceiptQuery = DeliveryIdentity & {readonly command?: string}

const WINDOWS = process.platform === 'win32'
const processGroupStdioGraceMs = 250
const outputDefault = 16 * 1024
const maxDependencyBytes = 16 * 1024 * 1024
const defaultDependencies = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json',
  'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
const identityFields = ['projectId', 'taskId', 'taskRevision', 'runId'] as const
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const sha256 = (text: Buffer | string) => createHash('sha256').update(text).digest('hex')
export const hashAcceptance = (acceptance: string): string => sha256(acceptance)
const codeIs = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code

// Do not inherit service credentials, NODE_OPTIONS, or interpreter startup hooks.
const inheritedKeys = ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP',
  'TMPDIR', 'CI', 'LANG', 'LC_ALL', 'TZ']
function executionEnvironment() {
  const values = new Map<string, string>()
  for (const [name, value] of Object.entries(process.env)) {
    const key = WINDOWS ? name.toUpperCase() : name
    if (inheritedKeys.includes(key) && value !== undefined && !values.has(key)) values.set(key, value)
  }
  return Object.fromEntries([...values].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

type EnvironmentOverrides = Partial<Pick<TestEnvironment, 'platform' | 'node' | 'arch'>> & {
  readonly label?: string
  readonly processTreeControl?: ProcessTreeControl
}
function testEnvironment(env: ReturnType<typeof executionEnvironment>, overrides: EnvironmentOverrides): TestEnvironment {
  const platform = overrides.platform ?? process.platform
  const node = overrides.node ?? process.version
  const arch = overrides.arch ?? process.arch
  // A successful best-effort run must not substitute for required kernel control.
  return {platform, node, arch, fingerprint: sha256(JSON.stringify([2, platform, node, arch,
    process.execPath, env, overrides.label ?? '', overrides.processTreeControl ?? 'require-kernel']))}
}

export const currentTestEnvironment = (overrides: EnvironmentOverrides = {}): TestEnvironment =>
  testEnvironment(executionEnvironment(), overrides)

export async function hashDependencies(cwd: string, files: readonly string[] = defaultDependencies): Promise<string> {
  if (files.length > 64) throw new Error('Too many dependency fingerprints.')
  const root = await realpath(cwd)
  const names = [...new Set(files.map(file => {
    const name = file.replace(/\\/g, '/')
    if (name.split('/').some(part => !part || part === '.' || part === '..' || /[\0:*?"<>|]|[. ]$/.test(part))) {
      throw new Error('Dependency paths must be relative files inside the verification checkout.')
    }
    return name
  }))].sort()
  const contents = await Promise.all(names.map(async name => {
    const parts = name.split('/')
    let location = root
    try {
      for (let index = 0; index < parts.length; index++) {
        location = path.join(location, parts[index])
        const info = await lstat(location)
        if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
          throw new Error('Dependency path must not traverse links or non-regular files.')
        }
      }
      const hash = createHash('sha256')
      let bytes = 0
      for await (const part of createReadStream(location)) {
        bytes += part.length
        if (bytes > maxDependencyBytes) throw new Error('Dependency file exceeds verification limit.')
        hash.update(part)
      }
      return [name, 'present', hash.digest('hex')]
    } catch (error) {
      if (codeIs(error, 'ENOENT')) return [name, 'missing']
      throw error
    }
  }))
  return sha256(JSON.stringify([1, contents]))
}

function redact(text: string): string {
  // Strip terminal decoration before matching; a coloured token is still a token.
  return redactSupervisorCredential(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|$)/g, ''))
    .replace(/((?:^|[^a-z0-9_])(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key|api-key)["']?[ \t]*:)[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gim, '$1 [redacted]')
    .replace(/(\bAO_SUPERVISOR_CREDENTIAL\b["']?[ \t]*[:=])[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi, '$1 [redacted]')
    .replace(/\bBearer[ \t]+[^\s"'\\;<>]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[a-z0-9_-]+/gi, '[redacted]')
    .replace(/\bao_sup_[a-z0-9_-]+/gi, '[redacted]')
}

const sameExecutable = (a: string, b: string) => WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b
const nodeAlias = (exe: string) => exe === 'node' || (WINDOWS && exe.toLowerCase() === 'node.exe') ||
  sameExecutable(path.normalize(exe), path.normalize(process.execPath))
const displayWord = (value: string) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : JSON.stringify(value)

export function formatVerificationCommand(command: VerificationCommand): string {
  if (!command || typeof command.executable !== 'string' || !command.executable || !Array.isArray(command.args) ||
      command.args.some(arg => typeof arg !== 'string')) throw new Error('Invalid structured verification command.')
  const parts = [command.executable, ...command.args]
  if (parts.length > 256 || parts.reduce((sum, item) => sum + item.length + 3, 0) > 12_000 ||
      parts.some(value => value.includes('\0') || redact(value) !== value)) {
    throw new Error('Invalid, oversized, or sensitive verification arguments; use an approved fixture instead.')
  }
  return [nodeAlias(command.executable) ? 'node' : command.executable, ...command.args].map(displayWord).join(' ')
}

async function resolveExecutable(executable: string, allowedExecutables: readonly string[]) {
  if (nodeAlias(executable)) return process.execPath
  // No cwd-relative and PATH-resolved programs; the trusted allowlist uses physical files.
  if (!path.isAbsolute(executable) || allowedExecutables.length > 32 ||
      allowedExecutables.some(file => !path.isAbsolute(file))) throw new Error('Verification executable is not approved.')
  const physical = await realpath(executable)
  for (const approved of allowedExecutables) {
    if (sameExecutable(await realpath(approved), physical)) return physical
  }
  throw new Error('Verification executable is not approved.')
}

type StoredReceipt = {
  sequence: number
  receipt_id: string
  project_id: string
  task_id: string
  task_revision: number
  run_id: string
  command: string
  original_payload: string | null
  evidence_hash: string | null
}

export function initializeVerificationReceiptStore(store: DatabaseSync): void {
  store.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;')
  store.exec('CREATE TABLE IF NOT EXISTS verification_receipts (' +
    'sequence INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE, ' +
    'project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_revision INTEGER NOT NULL, run_id TEXT NOT NULL, ' +
    'command TEXT NOT NULL, original_payload TEXT, evidence_hash TEXT, ' +
    'CHECK((original_payload IS NULL) = (evidence_hash IS NULL)))')
  store.exec('CREATE INDEX IF NOT EXISTS verification_receipts_task ' +
    'ON verification_receipts(project_id, task_id, task_revision, run_id, sequence)')
}

function reservedFacts(row: StoredReceipt): Pick<ReceiptFacts, 'receiptId' | 'sequence' | 'command' | keyof DeliveryIdentity> {
  return {receiptId: row.receipt_id, sequence: row.sequence, command: row.command, projectId: row.project_id,
    taskId: row.task_id, taskRevision: row.task_revision, runId: row.run_id}
}

// This detects corruption of original bytes against the independently stored digest,
// not an actor with permission to rewrite both the project store and its trust anchors.
function interpretedRow(row: StoredReceipt) {
  const hash = typeof row.original_payload === 'string' ? sha256(row.original_payload) : ''
  let body: VerificationReceiptBody | undefined
  try {
    const candidate = JSON.parse(row.original_payload ?? 'null') as VerificationReceiptBody | null
    if (candidate && candidate.version === 1 &&
        Object.entries(reservedFacts(row)).every(([key, value]) => candidate[key as keyof ReceiptFacts] === value)) body = candidate
  } catch {
    // Keep malformed latest entries in history as blockers, never fall back to an older green row.
  }
  const authentic = !!body && hash === row.evidence_hash
  return {body, authentic, hash}
}

function projectReceipt(row: StoredReceipt): ExecutedTestReceipt {
  const {body, authentic, hash} = interpretedRow(row)
  // Never return tampered body fields. The stable search envelope makes even truncated JSON a blocker.
  return Object.freeze({
    ...reservedFacts(row), kind: 'machine',
    revision: authentic ? body!.revision : {head: '', tree: '', base: ''},
    acceptanceHash: authentic ? body!.acceptanceHash : '',
    dependencyHash: authentic ? body!.dependencyHash : '',
    environment: authentic ? body!.environment : {platform: '', arch: '', node: '', fingerprint: ''},
    outcome: authentic ? body!.outcome : 'error', exitCode: authentic ? body!.exitCode : null,
    evidenceHash: row.evidence_hash ?? '', verifiedEvidenceHash: (body || hash !== row.evidence_hash) ? hash : ''
  })
}

export function listVerificationReceipts(store: DatabaseSync, query: VerificationReceiptQuery): ExecutedTestReceipt[] {
  // Match the full task/run envelope, not green status, revision, runtime, or evidence validity.
  const {projectId, taskId, taskRevision, runId, command} = query
  const args = [projectId, taskId, taskRevision, runId]
  const rows = store.prepare('SELECT * FROM verification_receipts WHERE project_id = ? AND task_id = ? ' +
    'AND task_revision = ? AND run_id = ?' + (command === undefined ? '' : ' AND command = ?') +
    ' ORDER BY sequence').all(...args, ...(command === undefined ? [] : [command])) as unknown as StoredReceipt[]
  return rows.map(projectReceipt)
}

export function readVerificationReceiptBody(store: DatabaseSync, receiptId: string): VerificationReceiptBody | null {
  const row = store.prepare('SELECT * FROM verification_receipts WHERE receipt_id = ?').get(receiptId) as StoredReceipt | undefined
  if (!row || row.original_payload === null) return null
  const {body, authentic} = interpretedRow(row)
  if (!authentic) throw new Error('Verification receipt failed its integrity check.')
  return body!
}

function capture(limit: number) {
  const chunks: Buffer[] = []
  let size = 0
  let truncated = false
  return {
    add(bytes: Buffer) {
      const take = Math.min(limit - size, bytes.length)
      if (take) { chunks.push(Buffer.from(bytes.subarray(0, take))); size += take }
      if (take < bytes.length) truncated = true
    },
    result() {
      const decoded = new StringDecoder('utf8').write(Buffer.concat(chunks, size))
      // Remove the incomplete line and its header continuation, if any, before persisting a prefix.
      let complete = truncated ? decoded.slice(0, decoded.lastIndexOf('\n') + 1) : decoded
      if (truncated && /^[ \t]/.test(decoded.slice(complete.length))) {
        complete = complete.replace(/(?:^|[\r\n])[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*\r?\n$/, '')
      }
      return {text: redact(complete), truncated}
    }
  }
}

// On Windows the helper first puts itself in a kernel Job; descendants inherit the
// Job and cannot leave it. Closing its handle at exit (normal or killed) cleans
// descendants even after an intermediate process exits. Script is fixed; all test
// arguments travel as JSON on a pipe and enter a shell-free ProcessStartInfo.
const windowsHelper = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
try {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class AoVerificationJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long a,b; public uint flags; public UIntPtr c,d; public uint e;
    public UIntPtr f; public uint g,h;
  }
  [StructLayout(LayoutKind.Sequential)] struct Io {
    public ulong a,b,c,d,e,f;
  }
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public Basic basic; public Io io; public UIntPtr a,b,c,d;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a, IntPtr b);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int n, ref Limits p, int len);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static void Enter() {
    IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    Limits limits = new Limits(); limits.basic.flags = 0x2000;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))) ||
        !AssignProcessToJobObject(job, GetCurrentProcess()))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    // Retain the private, non-inheritable handle until this helper exits.
  }
  public static string Quote(string value) {
    var result = new StringBuilder().Append('"'); int backslashes = 0;
    foreach (char c in value) {
      if (c == '\\') { backslashes++; continue; }
      result.Append('\\', c == '"' ? 2 * backslashes + 1 : backslashes).Append(c);
      backslashes = 0;
    }
    return result.Append('\\', 2 * backslashes).Append('"').ToString();
  }
}
'@
  [AoVerificationJob]::Enter()
  $json = [Console]::In.ReadToEnd()
  $spec = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($json)) | ConvertFrom-Json
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $spec.executable
  $info.Arguments = ($spec.args | ForEach-Object { [AoVerificationJob]::Quote([string]$_) }) -join ' '
  $info.WorkingDirectory = $spec.cwd
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $p = [Diagnostics.Process]::Start($info)
  try {
    $p.StandardInput.Close()
    $p.WaitForExit()
    [IO.File]::WriteAllText($spec.resultPath, $p.ExitCode.ToString([Globalization.CultureInfo]::InvariantCulture))
  } finally { $p.Dispose() }
  exit 0
} catch { exit 254 }
`

function bounded(value: number, minimum: number, maximum: number, label: string) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('Invalid ' + label + '.')
  return value
}

async function execute(cwd: string, executable: string, args: string[], env: NodeJS.ProcessEnv,
    timeoutMs: number, limit: number, treeControl: ProcessTreeControl, signal?: AbortSignal): Promise<ExecutionFacts> {
  const startedAt = new Date().toISOString()
  const stdout = capture(limit), stderr = capture(limit)
  let failure: Failure | null = null, exitCode: number | null = null
  let scratch: string | undefined
  try {
    if (WINDOWS && !signal?.aborted) scratch = await mkdtemp(path.join(tmpdir(), 'aov-'))
    if (signal?.aborted) failure = 'aborted'
    else if (!WINDOWS && treeControl === 'require-kernel') failure = 'process_tree_control_unavailable'
    else {
      const helper = path.join(env.SYSTEMROOT ?? env.WINDIR ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const resultPath = scratch ? path.join(scratch, 'status') : ''
      const encoded = Buffer.from(windowsHelper, 'utf16le').toString('base64')
      const code = await new Promise<number | null>((resolve) => {
        const child = spawn(WINDOWS ? helper : executable,
          WINDOWS ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded] : args,
          {cwd, env, shell: false, detached: !WINDOWS, windowsHide: true, stdio: [WINDOWS ? 'pipe' : 'ignore', 'pipe', 'pipe']})
        let grace: ReturnType<typeof setTimeout> | undefined
        let settled = false
        const finish = (code: number | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearTimeout(grace)
          signal?.removeEventListener('abort', onAbort)
          resolve(code)
        }
        const stop = (why: 'aborted' | 'timeout') => {
          if (failure) return
          failure = why
          if (!WINDOWS) {
            // This branch is only possible with explicit best-effort permission. A
            // descendant outside the original group can retain a pipe indefinitely.
            // Don't let that reader/writer prolong the failed receipt or prevent exit.
            grace = setTimeout(() => {
              child.stdout?.destroy()
              child.stderr?.destroy()
              child.unref()
              finish(null)
            }, processGroupStdioGraceMs)
          }
          if (!child.pid) return
          if (WINDOWS) child.kill('SIGKILL')
          else {
            try { process.kill(-child.pid, 'SIGKILL') }
            catch (error) { if (!codeIs(error, 'ESRCH')) child.kill('SIGKILL') }
          }
        }
        const onAbort = () => stop('aborted')
        const timer = setTimeout(() => stop('timeout'), timeoutMs)
        signal?.addEventListener('abort', onAbort, {once: true})
        child.on('error', () => { failure ??= 'spawn_failed' })
        child.stdout?.on('data', (bytes: Buffer) => stdout.add(bytes))
        child.stderr?.on('data', (bytes: Buffer) => stderr.add(bytes))
        child.once('close', finish)
        if (signal?.aborted) onAbort()
        if (WINDOWS) {
          child.stdin?.on('error', () => { /* helper may exit before reading its input */ })
          child.stdin?.end(Buffer.from(JSON.stringify({cwd, executable, args, resultPath}), 'utf8').toString('base64'))
        }
      })
      if (!failure && WINDOWS) {
        if (code !== 0) failure = 'spawn_failed'
        else {
          const status = await readFile(resultPath, 'utf8')
          if (!/^-?\d+$/.test(status) || !Number.isSafeInteger(Number(status))) failure = 'spawn_failed'
          else exitCode = Number(status)
        }
      } else if (!failure) {
        if (code === null) failure = 'process_terminated'
        else exitCode = code
      }
    }
  } catch {
    failure ??= 'spawn_failed'
  } finally {
    if (scratch) await rm(scratch, {recursive: true, force: true, maxRetries: 8, retryDelay: 30})
  }
  const out = stdout.result(), err = stderr.result()
  return {
    startedAt, finishedAt: new Date().toISOString(), exitCode, timedOut: failure === 'timeout',
    aborted: failure === 'aborted', outcome: failure ? 'error' : exitCode === 0 ? 'passed' : 'failed',
    stdout: out.text, stderr: err.text, stdoutTruncated: out.truncated, stderrTruncated: err.truncated, failure
  }
}

export async function runDirectedVerification(options: DirectedVerificationOptions): Promise<ExecutedTestReceipt> {
  const {store, acceptance, runtimeLabel, signal} = options
  const identity = Object.fromEntries(identityFields.map(field => [field, options.identity[field]])) as unknown as DeliveryIdentity
  const {base, head, tree} = options.revision
  const revision = {base, head, tree}
  if (Object.values(revision).some(id => typeof id !== 'string' || !objectId.test(id) || /^0+$/.test(id)) ||
      [identity.projectId, identity.taskId, identity.runId].some(id => typeof id !== 'string' || !id.trim() || id.length > 256 || redact(id) !== id) ||
      !Number.isSafeInteger(identity.taskRevision) || identity.taskRevision < 0 || typeof acceptance !== 'string') {
    throw new Error('Invalid verification identity or revision.')
  }
  const command = formatVerificationCommand(options.command)
  const executableName = options.command.executable
  const args = [...options.command.args]
  const allowedExecutables = [...(options.allowedExecutables ?? [])]
  const timeout = bounded(options.timeoutMs ?? 60_000, 1, 2_147_483_647, 'verification timeout')
  const limit = bounded(options.maxOutputBytes ?? outputDefault, 1, 1024 * 1024, 'verification output limit')
  const treeControl = options.processTreeControl ?? 'require-kernel'
  if (treeControl !== 'require-kernel' && treeControl !== 'allow-process-group') {
    throw new Error('Invalid verification process tree control.')
  }
  const files = options.dependencyFiles === undefined ? defaultDependencies : [...options.dependencyFiles]
  const env = executionEnvironment()
  const environment = testEnvironment(env, {label: runtimeLabel, processTreeControl: treeControl})
  const cwd = await realpath(options.cwd)
  const executable = await resolveExecutable(executableName, allowedExecutables)
  const dependencyHash = await hashDependencies(cwd, files)
  const acceptanceHash = hashAcceptance(acceptance)

  // Reserve before spawn so a newer failed execution cannot be masked by an older
  // in-flight green result. An interrupted reservation remains a blocker.
  initializeVerificationReceiptStore(store)
  const receiptId = randomUUID()
  const insert = store.prepare('INSERT INTO verification_receipts ' +
    '(receipt_id, project_id, task_id, task_revision, run_id, command) VALUES (?, ?, ?, ?, ?, ?)').run(
      receiptId, identity.projectId, identity.taskId, identity.taskRevision, identity.runId, command)
  const sequence = Number(insert.lastInsertRowid)
  let result = await execute(cwd, executable, args, env, timeout, limit, treeControl, signal)
  try {
    if (result.outcome === 'passed' && await hashDependencies(cwd, files) !== dependencyHash) {
      result = {...result, outcome: 'error', failure: 'dependencies_changed'}
    }
  } catch {
    result = {...result, outcome: 'error', failure: 'dependencies_changed'}
  }
  const body: VerificationReceiptBody = {version: 1, ...identity, revision, command, acceptanceHash,
    dependencyHash, environment, receiptId, sequence, kind: 'machine', ...result}
  const raw = JSON.stringify(body)
  const completed = store.prepare('UPDATE verification_receipts SET original_payload = ?, evidence_hash = ? ' +
    'WHERE sequence = ? AND receipt_id = ? AND original_payload IS NULL AND evidence_hash IS NULL')
    .run(raw, sha256(raw), sequence, receiptId)
  if (Number(completed.changes) !== 1) throw new Error('Verification receipt reservation was modified.')
  const saved = store.prepare('SELECT * FROM verification_receipts WHERE receipt_id = ?').get(receiptId) as StoredReceipt
  return projectReceipt(saved)
}
