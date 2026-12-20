import { execFileSync } from 'node:child_process';
import { TextDecoder } from 'node:util';

export const deliveryModes = ['local-frozen', 'pr-source', 'combined-candidate'] as const;
export type DeliveryMode = typeof deliveryModes[number];
export type CoverageStatus = 'PASS' | 'INCOMPLETE' | 'FAIL';

export interface DispatchReceipt {
  repoId: string;
  taskId?: string;
  issueRef?: string;
  policyRevision: string | number;
  baseSha: string;
  allowedFiles: string[];
  forbiddenFiles: string[];
  targetedTestCmd: string;
  gateTestCmd: string;
  maxAutoRepairs: number;
  autoRepairsUsed: number;
}

export interface CommandReceipt {
  cmd: string;
  exitCode: number;
  durationMs: number;
  pass: number;
  fail: number;
  skip: number;
  cancel: number;
  logPath: string;
  env: Record<string, string>;
}

type DeliveryVersion =
  | { mode: 'local-frozen'; frozenTree: string; headSha?: string }
  | { mode: 'pr-source'; headSha: string }
  | { mode: 'combined-candidate'; headSha: string; candidateSha: string; treeSha: string };

export type DevelopmentReceipt = DeliveryVersion & {
  diffStat: string;
  commands: CommandReceipt[];
  cleanupVerified: boolean;
};

export const findingOrigins = ['introduced', 'r1_missed', 'rework_regression', 'integration_only', 'unknown'] as const;

export interface FindingReceipt {
  findingId: string;
  firstSeenRound: number;
  firstSeenSha: string;
  origin: typeof findingOrigins[number];
  invariant: string;
  reproCounterexample: string;
  severity: string;
  blocking: boolean;
  status: 'open' | 'closed';
  closedBySha?: string;
  resolutionEvidence?: string;
}

export type PathCoverage =
  | { path: string; status: 'CHECKED'; evidence: string }
  | { path: string; status: 'NOT_APPLICABLE'; reason: string }
  | { path: string; status: 'INCOMPLETE'; gap: string };

// Input coverage is a set of claims, not a trusted denominator or a stored PASS.
export interface ReviewReceipt {
  dispatch: DispatchReceipt;
  development: DevelopmentReceipt;
  coverage: PathCoverage[];
  findings: FindingReceipt[];
}

export interface CoverageIssue {
  code: string;
  detail: string;
  path?: string;
}

export interface CoverageResult {
  status: CoverageStatus;
  mode: DeliveryMode;
  version?: { repoId: string; baseSha: string; treeSha: string; headSha?: string; candidateSha?: string };
  paths: string[] | null; // null = the real denominator has not been established
  checked: string[];
  exempt: string[];
  missing: string[];
  incomplete: string[];
  redundant: string[];
  duplicates: string[];
  issues: CoverageIssue[];
}

export interface CoverageInput {
  cwd?: string;
  base: string;
  tree: string;
  receipt: unknown;
  mode?: DeliveryMode;
  // Callers with a trusted repository identity can require that exact receipt value.
  repoId?: string;
}

type ObjectRecord = Record<string, unknown>;
class InvalidReceipt extends Error {}

function reject(field: string, requirement: string): never {
  throw new InvalidReceipt(field + ': ' + requirement);
}

function record(value: unknown, field: string): ObjectRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    reject(field, 'expected a plain object');
  }
  return value as ObjectRecord;
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    reject(field, 'expected a nonempty string');
  }
  return value.trim();
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') reject(field, 'expected a boolean');
  return value;
}

function integer(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    reject(field, 'expected a safe integer >= ' + min);
  }
  return value;
}

function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) reject(field, 'expected an array');
  return Array.from(value);
}

function choice<T extends string>(value: unknown, field: string, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    reject(field, 'expected one of ' + values.join(', '));
  }
  return value as T;
}

const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
function sha(value: unknown, field: string): string {
  if (typeof value !== 'string' || !shaPattern.test(value)) reject(field, 'expected a full Git object ID');
  return value.toLowerCase();
}

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : string(value, field);
}

function path(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.includes('\0')
      || value.split('/').some(part => !part || part === '.' || part === '..')) {
    reject(field, 'expected an exact repository-relative Git path');
  }
  return value; // no trimming, unescaping, case folding, or Unicode normalization
}

function normalizeCommand(value: unknown, field: string): CommandReceipt {
  const c = record(value, field);
  const env = Object.fromEntries(Object.entries(record(c.env, field + '.env')).map(([key, value]) => {
    if (!key.trim() || typeof value !== 'string') reject(field + '.env', 'expected string values with nonempty keys');
    return [key, value];
  }));
  if (typeof c.durationMs !== 'number' || !Number.isFinite(c.durationMs) || c.durationMs < 0) {
    reject(field + '.durationMs', 'expected a finite nonnegative number');
  }
  return {
    cmd: string(c.cmd, field + '.cmd'),
    exitCode: integer(c.exitCode, field + '.exitCode', Number.MIN_SAFE_INTEGER),
    durationMs: c.durationMs,
    pass: integer(c.pass, field + '.pass'),
    fail: integer(c.fail, field + '.fail'),
    skip: integer(c.skip, field + '.skip'),
    cancel: integer(c.cancel, field + '.cancel'),
    logPath: string(c.logPath, field + '.logPath'),
    env,
  };
}

function normalizeDispatch(value: unknown): DispatchReceipt {
  const a = record(value, 'dispatch');
  const taskId = optionalString(a.taskId, 'dispatch.taskId');
  const issueRef = optionalString(a.issueRef, 'dispatch.issueRef');
  if (!taskId && !issueRef) reject('dispatch', 'taskId or issueRef is required');
  const maxAutoRepairs = integer(a.maxAutoRepairs, 'dispatch.maxAutoRepairs');
  const autoRepairsUsed = integer(a.autoRepairsUsed, 'dispatch.autoRepairsUsed');
  if (autoRepairsUsed > maxAutoRepairs) reject('dispatch.autoRepairsUsed', 'authorized repair budget exceeded');
  return {
    repoId: string(a.repoId, 'dispatch.repoId'), taskId, issueRef,
    policyRevision: typeof a.policyRevision === 'number'
      ? integer(a.policyRevision, 'dispatch.policyRevision') : string(a.policyRevision, 'dispatch.policyRevision'),
    baseSha: sha(a.baseSha, 'dispatch.baseSha'),
    allowedFiles: array(a.allowedFiles, 'dispatch.allowedFiles').map(v => path(v, 'dispatch.allowedFiles[]')),
    forbiddenFiles: array(a.forbiddenFiles, 'dispatch.forbiddenFiles').map(v => path(v, 'dispatch.forbiddenFiles[]')),
    targetedTestCmd: string(a.targetedTestCmd, 'dispatch.targetedTestCmd'),
    gateTestCmd: string(a.gateTestCmd, 'dispatch.gateTestCmd'),
    maxAutoRepairs, autoRepairsUsed,
  };
}

// Persist this on the existing dispatch; model/host changes are not new grants.
export function consumeAutoRepair(dispatch: DispatchReceipt): DispatchReceipt {
  const checked = normalizeDispatch(dispatch);
  if (checked.autoRepairsUsed === checked.maxAutoRepairs) reject('dispatch.autoRepairsUsed', 'authorized repair budget exhausted');
  return { ...checked, autoRepairsUsed: checked.autoRepairsUsed + 1 };
}

export function assertRepairBudgetContinues(previous: DispatchReceipt, next: DispatchReceipt): void {
  const a = normalizeDispatch(previous);
  const b = normalizeDispatch(next);
  if (a.repoId !== b.repoId || a.taskId !== b.taskId || a.issueRef !== b.issueRef
      || a.policyRevision !== b.policyRevision || a.maxAutoRepairs !== b.maxAutoRepairs
      || a.baseSha !== b.baseSha || a.targetedTestCmd !== b.targetedTestCmd || a.gateTestCmd !== b.gateTestCmd
      || JSON.stringify([...a.allowedFiles].sort()) !== JSON.stringify([...b.allowedFiles].sort())
      || JSON.stringify([...a.forbiddenFiles].sort()) !== JSON.stringify([...b.forbiddenFiles].sort())) {
    reject('dispatch', 'repair handoff must keep the same authorization');
  }
  if (b.autoRepairsUsed < a.autoRepairsUsed) reject('dispatch.autoRepairsUsed', 'repair count cannot be reset');
}

const placeholder = /^(?:(?:全部|所有)(?:已查|已核对|已检查|已审查|通过)|(?:all|everything)(?: (?:files|paths))? (?:checked|reviewed|done|verified)|ok|pass|done|checked|reviewed|已查|已检查|无|n\/a)[.!。！\s]*$/iu;
const truncated = /(?:\.{3}|…)\s*truncat(?:ed|ion)\b|\b\[(?:diff )?truncated\]/iu;

function concrete(value: unknown, field: string): string {
  const detail = string(value, field);
  if (placeholder.test(detail) || truncated.test(detail)) reject(field, 'expected concrete evidence, not a blanket assertion or truncated diff');
  return detail;
}

function normalizeCoverage(value: unknown, index: number): PathCoverage {
  const field = 'coverage[' + index + ']';
  const row = record(value, field);
  const filename = path(row.path, field + '.path');
  const status = choice(row.status, field + '.status', ['CHECKED', 'NOT_APPLICABLE', 'INCOMPLETE']);
  if (status === 'CHECKED') return { path: filename, status, evidence: concrete(row.evidence, field + '.evidence') };
  if (status === 'NOT_APPLICABLE') return { path: filename, status, reason: concrete(row.reason, field + '.reason') };
  return { path: filename, status, gap: string(row.gap, field + '.gap') };
}

// Only explicit, evidenced closure is valid. Fingerprints/line numbers cannot
// change status; the caller may suggest a duplicate, but keeps the stable ID.
export function validateFindingFamilies(value: unknown): FindingReceipt[] {
  const ids = new Set<string>();
  return array(value, 'findings').map(v => {
    const f = record(v, 'findings[]');
    const findingId = string(f.findingId, 'findings[].findingId');
    if (ids.has(findingId)) reject('findings[].findingId', 'duplicate stable findingId: ' + findingId);
    ids.add(findingId);
    const status = choice(f.status, 'findings[].status', ['open', 'closed']);
    const closedBySha = f.closedBySha === undefined ? undefined : sha(f.closedBySha, 'findings[].closedBySha');
    const resolutionEvidence = f.resolutionEvidence === undefined ? undefined
      : concrete(f.resolutionEvidence, 'findings[].resolutionEvidence');
    if (status === 'closed' && (!closedBySha || !resolutionEvidence)) {
      reject('findings[]', 'closed finding requires closedBySha and resolutionEvidence');
    }
    return {
      findingId, status, closedBySha, resolutionEvidence,
      firstSeenRound: integer(f.firstSeenRound, 'findings[].firstSeenRound'),
      firstSeenSha: sha(f.firstSeenSha, 'findings[].firstSeenSha'),
      origin: choice(f.origin, 'findings[].origin', findingOrigins),
      invariant: string(f.invariant, 'findings[].invariant'),
      reproCounterexample: string(f.reproCounterexample, 'findings[].reproCounterexample'),
      severity: string(f.severity, 'findings[].severity'),
      blocking: bool(f.blocking, 'findings[].blocking'),
    };
  });
}

export function normalizeReviewReceipt(value: unknown): ReviewReceipt {
  const r = record(value, 'receipt');
  const d = record(r.development, 'development');
  const mode = choice(d.mode, 'development.mode', deliveryModes);
  let version: DeliveryVersion;
  if (mode === 'local-frozen') {
    version = { mode, frozenTree: sha(d.frozenTree, 'development.frozenTree'),
      ...(d.headSha === undefined ? {} : { headSha: sha(d.headSha, 'development.headSha') }) };
  } else if (mode === 'pr-source') {
    version = { mode, headSha: sha(d.headSha, 'development.headSha') };
  } else {
    version = { mode, headSha: sha(d.headSha, 'development.headSha'),
      candidateSha: sha(d.candidateSha, 'development.candidateSha'), treeSha: sha(d.treeSha, 'development.treeSha') };
  }
  return {
    dispatch: normalizeDispatch(r.dispatch),
    development: { ...version, diffStat: string(d.diffStat, 'development.diffStat'),
      commands: array(d.commands, 'development.commands').map((v, i) => normalizeCommand(v, 'development.commands[' + i + ']')),
      cleanupVerified: bool(d.cleanupVerified, 'development.cleanupVerified') },
    coverage: array(r.coverage, 'coverage').map(normalizeCoverage),
    findings: validateFindingFamilies(r.findings),
  };
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_GIT_BYTES = 16 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

function gitReader(cwd: string | undefined) {
  // Treat the caller's repository directory as the host authority. Do not let
  // inherited alternate indexes/object stores, replace refs, config overrides,
  // traces, or partial clone lazy fetching silently change the operation.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' });
  return (args: string[], input?: string): Buffer => execFileSync('git', [
    '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args,
  ], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_GIT_BYTES, windowsHide: true, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
}

function readObject(git: ReturnType<typeof gitReader>, ref: string) {
  if (!ref || ref.includes('\0')) throw new Error('missing or invalid revision');
  const oid = sha(decoder.decode(git(['rev-parse', '--verify', '--end-of-options', ref])).trim(), 'Git object ID');
  const type = decoder.decode(git(['cat-file', '-t', oid])).trim();
  if (type !== 'commit' && type !== 'tree') throw new Error('expected a tree or commit object');
  return { oid, type };
}

function requireCommit(git: ReturnType<typeof gitReader>, oid: string): void {
  if (readObject(git, oid).type !== 'commit') throw new Error('expected a commit object');
}

function candidateParents(git: ReturnType<typeof gitReader>, oid: string): string[] {
  const object = git(['cat-file', 'commit', oid]);
  const headerEnd = object.indexOf('\n\n');
  if (headerEnd < 0) throw new Error('invalid commit headers');
  return object.subarray(0, headerEnd).toString('ascii').split('\n')
    .filter(line => line.startsWith('parent ')).map(line => sha(line.slice(7), 'candidate parent'));
}

function treeOfCommit(git: ReturnType<typeof gitReader>, oid: string): string {
  const tree = readObject(git, oid + '^{tree}');
  if (tree.type !== 'tree') throw new Error('expected a resolved commit tree object');
  return tree.oid;
}

// --name-status -z has one NUL-delimited status and one path (two for
// rename/copy). Never parse human-readable quoting or display diff output.
function parseNameStatus(bytes: Buffer): string[] {
  if (!bytes.length) return [];
  const text = decoder.decode(bytes);
  if (!text.endsWith('\0')) throw new Error('Git path inventory is truncated');
  const fields = text.slice(0, -1).split('\0');
  const paths = new Set<string>();
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    // Git pads scores to three digits, e.g. R090 for a 90% similar rename.
    const pair = /^[RC](?:0[0-9]{2}|100)$/.test(status);
    if (!pair && !/^(?:[ADT]|M(?:0[0-9]{2}|100)?)$/.test(status)) {
      throw new Error('unexpected Git name-status record');
    }
    paths.add(path(fields[i++], 'Git path'));
    if (pair) paths.add(path(fields[i++], 'Git rename/copy second path'));
  }
  return [...paths].sort();
}

// A name-only diff can succeed even if a referenced changed blob is absent.
// Check the object IDs of both sides without loading blob content or resolving
// gitlinks in a different repository. Git does not need candidate filters.
function requireChangedObjects(git: ReturnType<typeof gitReader>, base: string, tree: string): void {
  const raw = decoder.decode(git([
    'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff',
    '--no-textconv', '--no-color', '--no-relative', '--ignore-submodules=none', base, tree, '--',
  ]));
  if (!raw) return;
  if (!raw.endsWith('\0')) throw new Error('Git raw inventory is truncated');
  const fields = raw.slice(0, -1).split('\0');
  if (fields.length % 2) throw new Error('invalid raw inventory');
  const objects = new Set<string>();
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) [ADMT]$/.exec(fields[i]);
    if (!match) throw new Error('unexpected Git raw inventory record');
    path(fields[i + 1], 'Git raw path');
    for (const [mode, oid] of [[match[1], match[3]], [match[2], match[4]]]) {
      const hash = sha(oid, 'raw object ID');
      if (mode !== '000000' && mode !== '160000') objects.add(hash);
    }
  }
  if (!objects.size) return;
  const ids = [...objects];
  const reply = decoder.decode(git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], ids.join('\n') + '\n'));
  const expected = ids.map(oid => oid + ' blob\n').join('');
  // Git for Windows may return CRLF on stdout in formatted batch output.
  if (reply.replace(/\r\n/g, '\n') !== expected) throw new Error('changed blob missing or invalid');
}

export function verifyCoverage(input: CoverageInput): CoverageResult {
  const mode = input.mode ?? 'local-frozen';
  const findings: CoverageResult = {
    mode, status: 'INCOMPLETE', paths: null,
    checked: [], exempt: [], missing: [], incomplete: [], redundant: [], duplicates: [], issues: [],
  };
  const stop = (status: CoverageStatus, code: string, detail: string): CoverageResult => {
    findings.status = status;
    findings.issues.push({ code, detail });
    return findings;
  };
  let receipt: ReviewReceipt;
  try {
    choice(mode, 'mode', deliveryModes);
    receipt = normalizeReviewReceipt(input.receipt);
  } catch (err) {
    return stop('FAIL', 'INVALID_RECEIPT', err instanceof InvalidReceipt ? err.message : 'could not normalize receipt');
  }

  const { dispatch, development: version, coverage } = receipt;
  if (version.mode !== mode) return stop('FAIL', 'MODE_MISMATCH', 'receipt mode does not match requested mode');
  if (input.repoId !== undefined && dispatch.repoId !== input.repoId) {
    return stop('FAIL', 'REPO_MISMATCH', 'receipt repository does not match trusted repository identity');
  }
  const git = gitReader(input.cwd);
  try {
    const base = sha(input.base, '--base');
    requireCommit(git, base);
    const target = readObject(git, input.tree);
    const tree = target.type === 'tree' ? target.oid : treeOfCommit(git, target.oid);
    if (dispatch.baseSha !== base) return stop('FAIL', 'BASE_MISMATCH', 'receipt is for another base revision');
    if (version.mode === 'local-frozen') {
      if (version.frozenTree !== tree) return stop('FAIL', 'TREE_MISMATCH', 'receipt is for another frozen tree');
      if (version.headSha) requireCommit(git, version.headSha);
    } else if (version.mode === 'pr-source') {
      if (target.type !== 'commit') return stop('INCOMPLETE', 'HEAD_REQUIRED', 'PR source mode requires the exact head commit or ref');
      if (version.headSha !== target.oid) return stop('FAIL', 'HEAD_MISMATCH', 'receipt is for another PR head');
    } else {
      if (tree !== version.treeSha) return stop('FAIL', 'TREE_MISMATCH', 'receipt is for another candidate tree');
      if (target.type === 'commit' && version.candidateSha !== target.oid) {
        return stop('FAIL', 'CANDIDATE_MISMATCH', 'receipt is for another candidate commit');
      }
      requireCommit(git, version.headSha);
      requireCommit(git, version.candidateSha);
      if (treeOfCommit(git, version.candidateSha) !== tree) {
        return stop('FAIL', 'CANDIDATE_TREE_MISMATCH', 'candidate commit does not contain the stated tree');
      }
      const parents = candidateParents(git, version.candidateSha);
      if (parents.length !== 2 || parents[0] !== base || parents[1] !== version.headSha) {
        return stop('FAIL', 'CANDIDATE_PARENTS_MISMATCH', 'candidate commit is not bound to the base and source head, in that order');
      }
    }
    findings.version = { repoId: dispatch.repoId, baseSha: base, treeSha: tree,
      ...(version.headSha === undefined ? {} : { headSha: version.headSha }),
      ...(version.mode === 'combined-candidate' ? { candidateSha: version.candidateSha } : {}) };
    const paths = parseNameStatus(git([
      '-c', 'diff.renameLimit=0', 'diff', '--name-status', '-z', '--find-renames',
      '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--ignore-submodules=none', base, tree, '--',
    ]));
    requireChangedObjects(git, base, tree);
    findings.paths = paths;
  } catch (err) {
    const errorCode = (err as NodeJS.ErrnoException | null)?.code;
    const reason = typeof errorCode === 'string' && /^[A-Z0-9_]+$/.test(errorCode) ? ' (' + errorCode + ')' : '';
    return stop('INCOMPLETE', 'GIT_INVENTORY_UNAVAILABLE', 'could not verify Git objects or read the complete UTF-8 path inventory' + reason);
  }

  const group = new Map<string, PathCoverage[]>();
  for (const row of coverage) {
    const rows = group.get(row.path) ?? [];
    rows.push(row);
    group.set(row.path, rows);
  }
  const denominator = new Set(findings.paths);
  for (const filename of [...group.keys()].sort()) {
    if (group.get(filename)!.length > 1) {
      findings.duplicates.push(filename);
      findings.issues.push({ code: 'DUPLICATE_PATH', path: filename, detail: 'path has multiple coverage records' });
    }
    if (!denominator.has(filename)) {
      findings.redundant.push(filename);
      findings.issues.push({ code: 'REDUNDANT_PATH', path: filename, detail: 'path not in the Git denominator' });
    }
  }
  for (const filename of findings.paths) {
    const rows = group.get(filename);
    if (!rows) {
      findings.missing.push(filename);
      findings.issues.push({ code: 'MISSING_PATH', path: filename, detail: 'no coverage record for Git path' });
    } else if (rows.length === 1) {
      const [row] = rows;
      if (row.status === 'CHECKED') findings.checked.push(filename);
      else if (row.status === 'NOT_APPLICABLE') findings.exempt.push(filename);
      else {
        findings.incomplete.push(filename);
        findings.issues.push({ code: 'PATH_INCOMPLETE', path: filename, detail: row.gap });
      }
    }
  }
  findings.status = findings.missing.length || findings.duplicates.length || findings.redundant.length
    ? 'FAIL' : findings.incomplete.length ? 'INCOMPLETE' : 'PASS';
  return findings;
}
