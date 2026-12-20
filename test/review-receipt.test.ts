import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertRepairBudgetContinues, consumeAutoRepair, normalizeReviewReceipt,
  validateFindingFamilies, verifyCoverage,
} from '../src/review-receipt.ts';
import type { CoverageInput, FindingReceipt, PathCoverage, ReviewReceipt } from '../src/review-receipt.ts';

const scratch = mkdtempSync(join(tmpdir(), 'm12-'));
const cwd = join(scratch, 'r');
const emptyHooks = join(scratch, 'h');
const cli = fileURLToPath(new URL('../scripts/verify-coverage.mjs', import.meta.url));
const oldPath = 'old/旧 文件.txt';
const renamedPath = 'new/新 文件.txt';
const editedOldPath = 'old/近似 旧文件.txt';
const editedNewPath = 'new/近似 新文件.txt';
const editedLines = Array.from({ length: 10 }, (_, index) => 'line one ' + index);
const paths = ['bin.dat', 'deleted.txt', 'kind', 'modified.txt', oldPath, renamedPath, editedOldPath, editedNewPath, 'new 文档.txt'].sort();
const nonexistent = 'f'.repeat(40);
let base: string;
let frozen: string;
let head: string;
let candidate: string;
let alternateHead: string;
let alternateCandidate: string;

function git(args: string[], input?: string): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(scratch, 'no-global-config'),
    GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
  });
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, env, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  }).trim();
}

function put(relative: string, content: string | Buffer): void {
  writeFileSync(join(cwd, relative), content);
}

before(() => {
  mkdirSync(cwd);
  mkdirSync(emptyHooks);
  git(['init', '-b', 'main', '--object-format=sha1']);
  git(['config', 'core.hooksPath', emptyHooks]);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'user.name', 'Receipt Fixture']);
  git(['config', 'user.email', 'receipt@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  mkdirSync(join(cwd, 'old'));
  mkdirSync(join(cwd, 'new'));
  put(oldPath, 'exact unchanged rename content\n');
  put(editedOldPath, editedLines.join('\n') + '\n');
  put('deleted.txt', 'must be audited on the base side\n');
  put('modified.txt', 'base version\n');
  put('kind', 'regular base file\n');
  put('bin.dat', Buffer.from([0, 9, 255, 31, 2]));
  git(['add', '--all']);
  git(['commit', '-m', 'base']);
  base = git(['rev-parse', 'HEAD']);
  renameSync(join(cwd, oldPath), join(cwd, renamedPath));
  renameSync(join(cwd, editedOldPath), join(cwd, editedNewPath));
  put(editedNewPath, [...editedLines.slice(0, -1), 'line two 9'].join('\n') + '\n');
  rmSync(join(cwd, 'deleted.txt'));
  put('modified.txt', 'modified developed version\n');
  put('new 文档.txt', 'present only in the frozen tree\n');
  put('bin.dat', Buffer.from([0, 2, 254, 8, 30]));
  git(['add', '--all']);
  const link = git(['hash-object', '-w', '--stdin'], 'modified.txt');
  // Stage a symlink mode without requiring Windows OS symlink permissions.
  git(['update-index', '--cacheinfo', '120000,' + link + ',kind']);
  frozen = git(['write-tree']);
  head = git(['commit-tree', frozen, '-p', base, '-m', 'head']);
  alternateHead = git(['commit-tree', frozen, '-p', base, '-m', 'different commit, same tree']);
  candidate = git(['commit-tree', frozen, '-p', base, '-p', head, '-m', 'candidate']);
  alternateCandidate = git(['commit-tree', frozen, '-p', base, '-p', head, '-m', 'candidate with different metadata']);
});

after(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 70 });
  assert.equal(existsSync(scratch), false, 'isolated temporary Git fixtures must be fully removed');
});

function receipts(): ReviewReceipt {
  return {
    dispatch: {
      repoId: 'local/fixture', taskId: 'M12-01', issueRef: 'owner/repo#57', policyRevision: 'p1', baseSha: base,
      allowedFiles: paths, forbiddenFiles: ['protected.ts'],
      targetedTestCmd: 'node --test test/review-receipt.test.ts', gateTestCmd: 'git diff --check',
      maxAutoRepairs: 2, autoRepairsUsed: 0,
    },
    development: {
      mode: 'local-frozen', headSha: base, frozenTree: frozen, diffStat: '7 logical changes / 9 path endpoints',
      commands: [{ cmd: 'test command as evidence only', exitCode: 0, durationMs: 123.4,
        pass: 1, fail: 0, skip: 0, cancel: 0, logPath: 'test.tap', env: { platform: process.platform } }],
      cleanupVerified: true,
    },
    coverage: paths.map(path => ({
      path, status: 'CHECKED', evidence: 'Compared both frozen sides against dispatch scope: ' + path,
    })),
    findings: [],
  };
}

function run(receipt: unknown = receipts(), override: Partial<CoverageInput> = {}) {
  return verifyCoverage({ cwd, base, tree: frozen, receipt, ...override });
}

function find(receipt: ReviewReceipt, path: string): PathCoverage {
  return receipt.coverage.find(row => row.path === path)!;
}

test('uses the frozen tree even when the worker HEAD equals the base', () => {
  assert.equal(git(['rev-parse', 'HEAD']), base);
  assert.equal(git(['diff', '--name-only', base + '..HEAD']), '');
  const result = run();
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.deepEqual(result.paths, paths);
  assert.deepEqual(result.checked, paths);
  assert.deepEqual(result.version, { repoId: 'local/fixture', baseSha: base, headSha: base, treeSha: frozen });
});

test('names both sides of a real rename with spaces and non-ASCII, and rejects either omission', () => {
  const diff = git(['diff', '--name-status', '-z', '--find-renames', base, frozen, '--']);
  assert.ok(diff.includes('R100\0' + oldPath + '\0' + renamedPath + '\0'));
  for (const missing of [oldPath, renamedPath]) {
    const receipt = receipts();
    receipt.coverage = receipt.coverage.filter(row => row.path !== missing);
    const result = run(receipt);
    assert.equal(result.status, 'FAIL');
    assert.deepEqual(result.missing, [missing]);
    assert.deepEqual(result.paths, paths);
  }
});


test('a real partially edited R090 rename covers two endpoints', () => {
  const diff = git(['diff', '--name-status', '-z', '--find-renames', base, frozen, '--']);
  assert.ok(diff.includes('R090\0' + editedOldPath + '\0' + editedNewPath + '\0'), JSON.stringify(diff));
  const complete = run();
  assert.equal(complete.status, 'PASS', JSON.stringify(complete));
  assert.ok(complete.checked.includes(editedOldPath));
  assert.ok(complete.checked.includes(editedNewPath));
  for (const missing of [editedOldPath, editedNewPath]) {
    const receipt = receipts();
    receipt.coverage = receipt.coverage.filter(row => row.path !== missing);
    const result = run(receipt);
    assert.equal(result.status, 'FAIL');
    assert.deepEqual(result.missing, [missing]);
    assert.deepEqual(result.paths, paths);
  }
});

test('rejects duplicated rows rather than counting them as other files', () => {
  const receipt = receipts();
  receipt.coverage = receipt.coverage.filter(row => row.path !== 'modified.txt');
  receipt.coverage.push(find(receipt, 'deleted.txt'));
  const result = run(receipt);
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.duplicates, ['deleted.txt']);
  assert.deepEqual(result.missing, ['modified.txt']);
  assert.ok(!result.checked.includes('deleted.txt'));
});

test('rejects misclaimed paths, without normalizing spelling or whitespace', () => {
  const receipt = receipts();
  receipt.coverage = receipt.coverage.map(row => row.path === renamedPath ? { ...row, path: renamedPath + ' ' } : row);
  const result = run(receipt);
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.missing, [renamedPath]);
  assert.deepEqual(result.redundant, [renamedPath + ' ']);
});

test('rejects blanket, empty or truncated evidence and non-path display inventories', () => {
  for (const evidence of ['', ' \t ', '全部已查。', 'all checked', 'all files reviewed', 'x\n...truncated']) {
    const receipt = receipts();
    receipt.coverage[0] = { path: paths[0], status: 'CHECKED', evidence };
    const result = run(receipt);
    assert.equal(result.status, 'FAIL', evidence);
    assert.equal(result.issues[0]?.code, 'INVALID_RECEIPT');
  }
  assert.equal(run({ ...receipts(), coverage: 'a.txt ...truncated' }).status, 'FAIL');
  const receipt = receipts();
  receipt.coverage = [];
  receipt.development.diffStat = 'only the displayed paths ...truncated';
  assert.deepEqual(run(receipt).missing, paths);
});

test('rejects version drift and never substitutes the worktree or a receipt-denominator', () => {
  const oldBase = receipts();
  oldBase.dispatch.baseSha = head;
  assert.equal(run(oldBase).issues[0]?.code, 'BASE_MISMATCH');
  const oldTree = receipts();
  Object.assign(oldTree.development, { frozenTree: git(['rev-parse', base + '^{tree}']) });
  assert.equal(run(oldTree).issues[0]?.code, 'TREE_MISMATCH');
  assert.equal(run(receipts(), { repoId: 'another/fixture' }).issues[0]?.code, 'REPO_MISMATCH');
});

test('object, version syntax and subprocess failures are INCOMPLETE and have unknown denominators', () => {
  for (const override of [{ tree: nonexistent }, { tree: 'invalid-tree' }, { base: nonexistent },
    { base: 'abc' }, { cwd: join(scratch, 'does not exist') }, { tree: '--version' }]) {
    const result = run(receipts(), override);
    assert.equal(result.status, 'INCOMPLETE');
    assert.equal(result.paths, null);
    assert.equal(result.issues[0]?.code, 'GIT_INVENTORY_UNAVAILABLE');
  }
});

test('a tree with a dangling changed blob is INCOMPLETE even when name-status succeeds', () => {
  const baseEntries = git(['ls-tree', '-z', base]);
  const missing = git(['mktree', '-z', '--missing'], baseEntries + '100644 blob ' + nonexistent + '\tghost.txt\0');
  assert.ok(git(['diff', '--name-status', '-z', '--find-renames', base, missing, '--']).includes('A\0ghost.txt\0'));
  const receipt = receipts();
  Object.assign(receipt.development, { frozenTree: missing });
  const result = run(receipt, { tree: missing });
  assert.equal(result.status, 'INCOMPLETE');
  assert.equal(result.paths, null);
});

test('keeps explicit gaps INCOMPLETE and accepts a justified exemption for deletes or binaries', () => {
  const receipt = receipts();
  receipt.coverage = receipt.coverage.map(row => row.path === 'deleted.txt'
    ? { path: row.path, status: 'NOT_APPLICABLE', reason: 'Removed fixture only; confirmed no consumers in the base tree' }
    : row.path === 'bin.dat'
      ? { path: row.path, status: 'NOT_APPLICABLE', reason: 'Binary payload reviewed by SHA; text-only rule does not apply' } : row);
  const pass = run(receipt);
  assert.equal(pass.status, 'PASS');
  assert.deepEqual(pass.exempt, ['bin.dat', 'deleted.txt']);
  receipt.coverage = receipt.coverage.map(row => row.path === 'kind'
    ? { path: row.path, status: 'INCOMPLETE', gap: 'Cannot verify consumer behavior with symlink type' } : row);
  const partial = run(receipt);
  assert.equal(partial.status, 'INCOMPLETE');
  assert.deepEqual(partial.incomplete, ['kind']);
  assert.deepEqual(partial.issues[0], {
    code: 'PATH_INCOMPLETE', path: 'kind', detail: 'Cannot verify consumer behavior with symlink type',
  });
});

test('PR source requires exact head, not just a tree shared by two revisions', () => {
  const receipt = receipts();
  receipt.development = { ...receipt.development, mode: 'pr-source', headSha: head };
  assert.equal(run(receipt, { mode: 'pr-source', tree: head }).status, 'PASS');
  assert.equal(run(receipt, { mode: 'pr-source' }).issues[0]?.code, 'HEAD_REQUIRED');
  assert.equal(run(receipt, { mode: 'pr-source', tree: alternateHead }).issues[0]?.code, 'HEAD_MISMATCH');
  assert.equal(run(receipt, { tree: head }).issues[0]?.code, 'MODE_MISMATCH');
});

test('combined candidate requires B/H/C/T and checks commit-to-tree binding', () => {
  const receipt = receipts();
  receipt.development = { ...receipt.development, mode: 'combined-candidate', headSha: head, candidateSha: candidate, treeSha: frozen };
  assert.equal(run(receipt, { mode: 'combined-candidate', tree: candidate }).status, 'PASS');
  assert.equal(run(receipt, { mode: 'combined-candidate' }).status, 'PASS');
  const other = run(receipt, { mode: 'combined-candidate', tree: alternateCandidate });
  assert.equal(other.issues[0]?.code, 'CANDIDATE_MISMATCH');
  const unbound = structuredClone(receipt);
  Object.assign(unbound.development, { candidateSha: base });
  assert.equal(run(unbound, { mode: 'combined-candidate' }).issues[0]?.code, 'CANDIDATE_TREE_MISMATCH');
  const swappedHead = structuredClone(receipt);
  Object.assign(swappedHead.development, { headSha: alternateHead });
  assert.equal(run(swappedHead, { mode: 'combined-candidate', tree: candidate }).issues[0]?.code, 'CANDIDATE_PARENTS_MISMATCH');
  for (const key of ['headSha', 'candidateSha', 'treeSha']) {
    const malformed = structuredClone(receipt);
    Reflect.deleteProperty(malformed.development, key);
    assert.equal(run(malformed, { mode: 'combined-candidate' }).issues[0]?.code, 'INVALID_RECEIPT');
  }
  Object.assign(receipt.development, { headSha: nonexistent });
  assert.equal(run(receipt, { mode: 'combined-candidate' }).status, 'INCOMPLETE');
});

test('empty real tree diff is valid, while an old receipt is not a substitute for the path list', () => {
  const tree = git(['rev-parse', base + '^{tree}']);
  const receipt = receipts();
  receipt.coverage = [];
  Object.assign(receipt.development, { frozenTree: tree });
  const result = run(receipt, { tree });
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.paths, []);
  assert.equal(run({ AO_VERDICT: 'PASS' }, { tree }).status, 'FAIL');
});

test('findings use explicit stable IDs; closure needs SHA and substantive evidence', () => {
  const open: FindingReceipt = {
    findingId: 'FROZEN-PATH-RENAME', firstSeenRound: 0, firstSeenSha: base, origin: 'r1_missed',
    invariant: 'every rename endpoint counts', reproCounterexample: 'missing old filename',
    severity: 'P1', blocking: true, status: 'open',
  };
  const linesMatch = { ...open, line: 12, fingerprint: 'same', closedBySha: candidate };
  assert.equal(validateFindingFamilies([linesMatch])[0].status, 'open');
  assert.throws(() => validateFindingFamilies([open, { ...open, line: 13 }]), /duplicate stable findingId/);
  assert.throws(() => validateFindingFamilies([{ ...open, status: 'closed', closedBySha: candidate }]),
    /requires closedBySha and resolutionEvidence/);
  assert.throws(() => validateFindingFamilies([{ ...open, status: 'closed', resolutionEvidence: 'covered both paths' }]),
    /requires closedBySha and resolutionEvidence/);
  assert.throws(() => validateFindingFamilies([{ ...open, status: 'closed', closedBySha: 'short', resolutionEvidence: 'covered both paths' }]),
    /full Git object ID/);
  const closed = { ...open, status: 'closed', closedBySha: candidate, resolutionEvidence: 'rename case now verifies both endpoints' };
  assert.deepEqual(validateFindingFamilies([closed])[0], closed);
  assert.equal(validateFindingFamilies([open, { ...linesMatch, findingId: 'DISTINCT-INVARIANT' }]).length, 2);
});

test('cumulative repair authorization survives host/model changes and cannot be reset', () => {
  const active = receipts().dispatch;
  const r1 = consumeAutoRepair(active);
  const newHost = { ...r1, model: 'another', host: 'another' };
  assertRepairBudgetContinues(r1, newHost);
  assert.throws(() => assertRepairBudgetContinues(r1, { ...newHost, autoRepairsUsed: 0 }), /cannot be reset/);
  assert.throws(() => assertRepairBudgetContinues(r1, { ...newHost, maxAutoRepairs: 3 }), /same authorization/);
  assert.throws(() => assertRepairBudgetContinues(r1, { ...newHost, allowedFiles: ['protected.ts'] }), /same authorization/);
  const r2 = consumeAutoRepair(newHost);
  assert.equal(r2.autoRepairsUsed, 2);
  assert.throws(() => consumeAutoRepair(r2), /budget exhausted/);
  assert.throws(() => normalizeReviewReceipt({ ...receipts(), dispatch: { ...r2, autoRepairsUsed: 3 } }), /budget exceeded/);
});

test('CLI checks full repository paths from a subdirectory, with no file or Git state writes', () => {
  const fixtureReceipt = join(scratch, '审查 回执.json');
  const absent = join(scratch, 'must-not-run.txt');
  const receipt = receipts();
  receipt.development.commands[0].cmd = 'node -e "require(\'node:fs\').writeFileSync(' + JSON.stringify(absent) + ',\'oops\')"';
  git(['config', 'diff.relative', 'true']);
  try {
    const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const index = join(cwd, '.git', 'index');
    const before = { ref: git(['show-ref']), index: sha256(index), status: git(['status', '--porcelain=v1']) };
    writeFileSync(fixtureReceipt, JSON.stringify(receipt));
    const args = ['--disable-warning=ExperimentalWarning', cli, '--base', base, '--tree', frozen, '--receipt', fixtureReceipt, '--json'];
    const invoke = (args: string[]) => spawnSync(process.execPath, args, { cwd: join(cwd, 'new'), encoding: 'utf8', timeout: 30_000 });
    const output = invoke(args);
    assert.equal(output.status, 0, output.stdout + output.stderr);
    assert.deepEqual(JSON.parse(output.stdout).paths, paths);
    assert.equal(existsSync(absent), false);
    const removed = { ...receipt, coverage: [] };
    writeFileSync(fixtureReceipt, JSON.stringify(removed));
    const fail = invoke(args);
    assert.equal(fail.status, 1, fail.stdout + fail.stderr);
    assert.equal(JSON.parse(fail.stdout).status, 'FAIL');
    writeFileSync(fixtureReceipt, JSON.stringify(receipt));
    const unknown = invoke(args.map(arg => arg === frozen ? nonexistent : arg));
    assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
    assert.equal(JSON.parse(unknown.stdout).status, 'INCOMPLETE');
    const plain = invoke(args.filter(arg => arg !== '--json'));
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /^PASS local-frozen/);
    assert.deepEqual({ ref: git(['show-ref']), index: sha256(index), status: git(['status', '--porcelain=v1']) }, before);
  } finally {
    git(['config', '--unset', 'diff.relative']);
  }
});

test('CLI distinguishes unparseable JSON from parsed receipts with missing fields', () => {
  const fixtureReceipt = join(scratch, 'JSON 解析回执.json');
  const args = ['--disable-warning=ExperimentalWarning', cli, '--base', base, '--tree', frozen, '--receipt', fixtureReceipt, '--json'];
  for (const [payload, exitCode, status, reason] of [
    ['{"dispatch":', 2, 'INCOMPLETE', 'RECEIPT_JSON_UNPARSEABLE'],
    ['{"dispatch":{}}', 1, 'FAIL', 'INVALID_RECEIPT'],
  ]) {
    writeFileSync(fixtureReceipt, payload);
    const response = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 30_000 });
    assert.equal(response.status, exitCode, response.stdout + response.stderr);
    const result = JSON.parse(response.stdout);
    assert.equal(result.status, status);
    assert.equal(result.paths, null);
    assert.equal(result.issues[0]?.code, reason);
  }
});
