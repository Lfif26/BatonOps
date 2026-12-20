import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { verifyCandidate } from '../src/candidate-verifier.ts';
import type { ReviewReceipt } from '../src/review-receipt.ts';

const POLICY_PATH = 'config/trusted-policy-baseline.json';
const cli = fileURLToPath(new URL('../scripts/verify-candidate.mjs', import.meta.url));
const template = JSON.parse(readFileSync(new URL('../' + POLICY_PATH, import.meta.url), 'utf8'));
template.githubRepositoryId = 123456789;
const NOW = Date.parse('2026-12-13T00:00:00Z');
const TARGETED = template.ci.testCommands[1] as string;
const GATE = template.ci.additionalTestCommands[0] as string;
let root: string;
let cwd: string;
let bootstrap: string;
let base: string;
let policy: Buffer;
let serial = 0;

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
  cwd, env: cleanEnv, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
}).trimEnd();
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
function write(path: string, content: string | Buffer) {
  const absolute = join(cwd, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

type Candidate = ReturnType<typeof makeCandidate>;
function makeCandidate(changes: Record<string, string>, combined = true) {
  git('checkout', '--detach', base);
  for (const [path, content] of Object.entries(changes)) write(path, content);
  git('add', '-A');
  git('commit', '-m', 'fixture candidate');
  const headSha = git('rev-parse', 'HEAD');
  const treeSha = git('rev-parse', 'HEAD^{tree}');
  const candidateSha = combined ? git('commit-tree', treeSha, '-p', base, '-p', headSha, '-m', 'fixture merge') : headSha;
  const sourceRef = 'refs/heads/fixture-' + (++serial);
  git('update-ref', sourceRef.replace('refs/heads/', 'refs/remotes/origin/'), headSha);
  return { sourceRef, baseSha: base, headSha, candidateSha, treeSha, paths: Object.keys(changes), combined };
}

// Check actual peer surfaces by expected semantic family, not the union
// of unrelated files already known to make a candidate high-risk.
const protectedPeers = {
  'desktop/profiles.js': ['C-AUTH-CTRL', 'C-IPC-NARROW', 'C-CREDENTIAL-REDACT'],
  'desktop/views/workbench-view.js': ['C-AUTH-CTRL', 'C-STATE-CAS', 'C-PUBLISH-PROOF', 'C-IPC-NARROW'],
  'src/project-brief.ts': ['C-AUTH-CTRL', 'C-CREDENTIAL-REDACT'],
  'src/quality-auto.ts': ['C-STATE-CAS', 'C-PUBLISH-PROOF', 'C-RELEASE-GATE'],
  'src/advisor.ts': ['C-STORAGE-MIGRATE', 'C-CREDENTIAL-REDACT'],
  'desktop/advisor.js': ['C-IPC-NARROW', 'C-CREDENTIAL-REDACT'],
  'src/watchdog.ts': ['C-STATE-CAS', 'C-IPC-NARROW', 'C-CREDENTIAL-REDACT'],
  'desktop/views/watchdog-view.js': ['C-IPC-NARROW', 'C-CREDENTIAL-REDACT'],
  'src/verification-runner.ts': ['C-PUBLISH-PROOF', 'C-STORAGE-MIGRATE', 'C-RELEASE-GATE'],
  'src/milestone-evidence.ts': ['C-PUBLISH-PROOF', 'C-RELEASE-GATE'],
  'src/acceptance-plan.ts': ['C-STATE-CAS', 'C-PUBLISH-PROOF', 'C-RELEASE-GATE'],
};

let low: Candidate;
let high: Candidate;
let gates: Candidate;
let reserved: Candidate;
let ff: Candidate;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'ao-m12-06a-'));
  cwd = join(root, 'host');
  mkdirSync(cwd);
  git('init', '--initial-branch=main', '--object-format=sha1', '.');
  git('config', '--local', 'user.name', 'Baton Stage 1 Fixture');
  git('config', '--local', 'user.email', 'fixture@example.invalid');
  git('config', '--local', 'core.hooksPath', join(root, 'unused-hooks'));
  git('config', '--local', 'commit.gpgsign', 'false');
  git('config', '--local', 'remote.origin.url', 'https://github.com/' + template.repoId + '.git');
  git('commit', '--allow-empty', '-m', 'fixture audited starting point');
  bootstrap = git('rev-parse', 'HEAD');
  policy = encode({ ...template, bootstrapBaseSha: bootstrap });
  write(POLICY_PATH, policy);
  write('config/rule-index.json', readFileSync(new URL('../config/rule-index.json', import.meta.url),'utf8').replace(/\r\n/g,'\n'));
  write('notes/原始资料.txt', 'baseline\n');
  git('add', '-A');
  git('commit', '-m', 'fixture trusted policy and baseline');
  base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  low = makeCandidate({ 'notes/原始资料.txt': 'modified by fixture\n' });
  high = makeCandidate({
    ...Object.fromEntries(Object.keys(protectedPeers).map(path => [path, 'synthetic contract change\n'])),
    'src/supervisor.ts': 'synthetic contract change',
    'plugins/codex/adapter.ts': 'adapter',
  });
  gates = makeCandidate({
    'config/rule-index.json': '{}',
    'AGENTS.md': 'candidate instruction text is not trusted policy\n',
    'desktop/views/AGENTS.md': 'nested candidate rules are not authoritative\n',
    '.github/workflows/ci-verify.yml': 'name: fixture work flow\n',
    [POLICY_PATH]: JSON.stringify({ ...template, bootstrapBaseSha: bootstrap, policyRevision: 'candidate-revision-not-authoritative' }),
    'scripts/verify-local.mjs': 'throw new Error("candidate code must not be executed");\n',
    'src/supervisor-control.ts': 'fixture auth control change\n',
    'src/run-transitions.ts': 'fixture CAS change\n',
    'src/publish-journal.ts': 'fixture publication proof change\n',
    'src/store.ts': 'fixture storage change\n',
    'src/snapshot-summary.ts': 'fixture IPC change\n',
    'src/profile-settings.ts': 'fixture credential change\n',
    'scripts/pack-portable.mjs': 'fixture release gate change\n',
  });
  reserved = makeCandidate({ '.github/CODEOWNERS': 'fixture change of reserved path\n' });
  ff = makeCandidate({ 'notes/ff.txt': 'trivial fast-forward candidate\n' }, false);
});
after(() => {
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  if (root) assert.ok(!readdirSync(tmpdir()).includes(root.slice(dirname(root).length + 1)));
});

function fixture(c = low) {
  const cmd = (cmd: string) => ({ cmd, exitCode: 0, durationMs: 17, pass: 2, fail: 0, skip: 0,
    cancel: 0, logPath: 'sanitized fixture log reference', env: { platform: process.platform } });
  const receipt: ReviewReceipt = {
    dispatch: {
      repoId: template.repoId, taskId: 'fixture-58', policyRevision: template.policyRevision, baseSha: c.baseSha,
      allowedFiles: c.paths, forbiddenFiles: ['unrelated.txt'], targetedTestCmd: TARGETED, gateTestCmd: GATE,
      maxAutoRepairs: 2, autoRepairsUsed: 0,
    },
    development: {
      ...(c.combined ? { mode: 'combined-candidate' as const, headSha: c.headSha, candidateSha: c.candidateSha, treeSha: c.treeSha }
        : { mode: 'pr-source' as const, headSha: c.headSha }),
      diffStat: 'one fixture review record for every path',
      commands: [cmd(TARGETED), cmd(GATE)], cleanupVerified: true,
    },
    coverage: c.paths.map(path => ({ path, status: 'CHECKED', evidence: 'Reviewed fixture change against expected stable path.' })),
    findings: [],
  };
  const stamp = { candidateSha: c.candidateSha, treeSha: c.treeSha };
  const authority = {
    schemaVersion: 1, repoId: template.repoId, githubRepositoryId: template.githubRepositoryId,
    targetRef: template.targetRef, policyRevision: template.policyRevision, policySha256: digest(policy),
    sourceRef: c.sourceRef, baseSha: c.baseSha, headSha: c.headSha, ...stamp, currentAuthorizationRevision: 2, emergencyRevocation: false,
    currentOwnerGeneration: 3, revokedAuthorizationIds: [] as string[], receiptSha256: '',
    risk: 'low', reservedActions: [] as string[],
    authorization: {
      id: 'grant-fixture-58', bindingRevision: 13, revision: 2, status: 'active', ownerId: 'fixture-developer', ownerGeneration: 3,
      revoked: false, expiresAt: '2099-01-01T00:00:00Z', taskId: 'fixture-58',
      actorKind: 'human', identity: 'project_human', issuerId: 'fixture-project-owner', issuerChannel: 'project-owner',
      allowedFiles: c.paths, forbiddenFiles: ['unrelated.txt'], criticalDependencies: [bootstrap],
      maxAutoRepairs: 2, targetedTestCmd: TARGETED, gateTestCmd: GATE,
    },
    developer: { developerId: 'fixture-developer', actorKind: 'ai', identity: 'developer', issuerChannel: 'development' },
    testEvidence: { ...stamp, receiptSha256: '', testTags: ['desktop-ui','adapter-protocol','core-publish'] },
    review: undefined as undefined | { checklist: string[]; reviewerId: string; identity: string; actorKind: string; issuerChannel: string;
      verdict: string; candidateSha: string; treeSha: string },
    adjudication: undefined as undefined | { adjudicatorId: string; identity: string; actorKind: string; issuerChannel: string;
      verdict: string; candidateSha: string; treeSha: string },
  };
  const approve = () => {
    authority.review = { ...stamp, reviewerId: 'fixture-auditor', checklist: ['desktop-boundaries','adapter-isolation','publication-invariants'], identity: 'codex-astra-audit',
      actorKind: 'ai', issuerChannel: 'independent-audit', verdict: 'PASS' };
    authority.adjudication = { ...stamp, adjudicatorId: 'fixture-controller', identity: 'project_controller',
      actorKind: 'ai', issuerChannel: 'authorized-controller', verdict: 'APPROVE' };
  };
  const serialize = () => {
    const receiptBytes = encode(receipt);
    authority.receiptSha256 = digest(receiptBytes);
    authority.testEvidence.receiptSha256 = authority.receiptSha256;
    const authorityBytes = encode(authority);
    return { cwd, policy: { commitSha: base, sha256: digest(policy) }, authorityBytes,
      authoritySha256: digest(authorityBytes), receiptBytes, now: NOW };
  };
  if (c !== high) { approve(); authority.adjudication = undefined; }
  return { receipt, authority, approve, serialize };
}

function code(f: ReturnType<typeof fixture>, status: string, reason: string, gitPinnedPolicy = false) {
  const input = f.serialize();
  const result = verifyCandidate(gitPinnedPolicy ? input : { ...input, policy: { bytes: policy, sha256: digest(policy) } });
  assert.equal(result.status, status, JSON.stringify(result));
  assert.ok(result.reasonCodes.includes(reason), JSON.stringify(result));
  assert.equal(result.mergeAuthorized, false);
  return result;
}

test('valid low-risk candidate admits without ref, worktree or index mutations', () => {
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)');
  const before = [refs(), git('status', '--porcelain'), git('rev-parse', 'HEAD')];
  const index = join(cwd, '.git', 'index');
  const indexDigest = digest(readFileSync(index));
  const result = code(fixture(), 'ADMIT', 'STAGE1_CHECKS_PASSED', true);
  assert.deepEqual(result.paths, low.paths);
  assert.equal(result.risk, 'low');
  assert.equal(result.policy?.commitSha, base);
  assert.equal(digest(readFileSync(index)), indexDigest);
  assert.deepEqual([refs(), git('status', '--porcelain'), git('rev-parse', 'HEAD')], before);
  assert.equal(result.subject?.candidateSha, low.candidateSha);
});

test('the exact advancing source head can be verified as a fast-forward', () => {
  const f = fixture(ff);
  f.authority.developer.actorKind = 'human';
  code(f, 'ADMIT', 'STAGE1_CHECKS_PASSED');
});

test('unusable grants and dependency declarations are blocked', () => {
  const draft = fixture(); draft.authority.authorization.status = 'draft_pending_owner_fill';
  code(draft, 'BLOCK', 'AUTHORIZATION_NOT_ACTIVE');
  const expired = fixture(); expired.authority.authorization.expiresAt = '2026-12-13T00:00:00Z';
  code(expired, 'BLOCK', 'AUTHORIZATION_EXPIRED');
  const revoked = fixture(); revoked.authority.authorization.revoked = true;
  code(revoked, 'BLOCK', 'AUTHORIZATION_REVOKED');
  const listed = fixture(); listed.authority.revokedAuthorizationIds.push(listed.authority.authorization.id);
  code(listed, 'BLOCK', 'AUTHORIZATION_REVOKED');
  const stale = fixture(); stale.authority.currentOwnerGeneration++;
  code(stale, 'BLOCK', 'OWNER_GENERATION_DRIFT');
  const revision = fixture(); revision.authority.currentAuthorizationRevision++;
  code(revision, 'BLOCK', 'AUTHORIZATION_REVISION_DRIFT');
  const fuzzy = fixture(); fuzzy.authority.authorization.criticalDependencies = ['>= abc0123'];
  code(fuzzy, 'BLOCK', 'CRITICAL_DEPENDENCY_NOT_EXACT_SHA');
  const unreachable = fixture(); unreachable.authority.authorization.criticalDependencies = [low.headSha];
  code(unreachable, 'BLOCK', 'CRITICAL_DEPENDENCY_NOT_REACHABLE');
});

test('host paths are checked against both grants, with exact allowed spelling', () => {
  const allowed = fixture();
  allowed.authority.authorization.allowedFiles = allowed.receipt.dispatch.allowedFiles = ['something-else.txt'];
  code(allowed, 'BLOCK', 'PATH_NOT_ALLOWED');
  const forbidden = fixture();
  forbidden.authority.authorization.forbiddenFiles = forbidden.receipt.dispatch.forbiddenFiles = [low.paths[0].toUpperCase()];
  code(forbidden, 'BLOCK', 'PATH_FORBIDDEN');
  const wider = fixture();
  wider.receipt.dispatch.allowedFiles = [...low.paths, 'not-granted.txt'];
  code(wider, 'BLOCK', 'DISPATCH_AUTHORIZATION_MISMATCH');
  const coverage = fixture(); coverage.receipt.coverage = [];
  code(coverage, 'BLOCK', 'MISSING_PATH');
});

test('current trusted policy is used, with all seven protected families and self-protection', () => {
  const missingReview = fixture(high);
  const result = code(missingReview, 'BLOCK', 'HIGH_RISK_REVIEW_REQUIRED', true);
  assert.equal(result.matchedContracts.length, 7);
  for (const [path, families] of Object.entries(protectedPeers)) {
    for (const family of families) {
      assert.ok(result.matchedContracts.some(match => match.id === family && match.paths.includes(path)), path + ' must match ' + family);
    }
  }
  const self = fixture(gates); self.approve();
  const stopped = code(self, 'BLOCK', 'PROTECTED_GATE_CHANGE', true);
  assert.equal(stopped.needsUserApproval, true);
  for (const path of ['config/rule-index.json', 'AGENTS.md', 'desktop/views/AGENTS.md', '.github/workflows/ci-verify.yml', POLICY_PATH, 'scripts/verify-local.mjs']) {
    assert.ok(stopped.selfProtectionPaths.includes(path));
  }
  assert.equal(result.policy?.revision, template.policyRevision);
  const missingAdjudicator = fixture(high); missingAdjudicator.approve(); missingAdjudicator.authority.adjudication = undefined;
  code(missingAdjudicator, 'BLOCK', 'HIGH_RISK_ADJUDICATION_REQUIRED');
  const accepted = fixture(high); accepted.approve();
  code(accepted, 'ADMIT', 'STAGE1_CHECKS_PASSED');
  const fakePolicy = fixture(high); fakePolicy.approve();
  fakePolicy.authority.policyRevision = 'candidate-revision-not-authoritative';
  code(fakePolicy, 'BLOCK', 'POLICY_BINDING_MISMATCH');
});

test('high risk checks distinct authenticated actor records and stage 1 blocks owner-reserved actions', () => {
  const selfReview = fixture(high); selfReview.approve(); selfReview.authority.review!.reviewerId = 'FIXTURE-DEVELOPER';
  code(selfReview, 'BLOCK', 'ROLE_INDEPENDENCE_VIOLATION');
  const selfJudge = fixture(high); selfJudge.approve(); selfJudge.authority.adjudication!.adjudicatorId = 'fixture-developer';
  code(selfJudge, 'BLOCK', 'ROLE_INDEPENDENCE_VIOLATION');
  const impersonation = fixture(high); impersonation.approve(); impersonation.authority.review!.identity = 'project_human';
  code(impersonation, 'BLOCK', 'PROJECT_HUMAN_IMPERSONATION');
  const reusedChannel = fixture(high); reusedChannel.approve(); reusedChannel.authority.review!.issuerChannel = 'project-owner';
  code(reusedChannel, 'BLOCK', 'REVIEW_ISSUER_INVALID');
  const fakeIssuer = fixture();
  fakeIssuer.authority.authorization.issuerId = 'codex-astra-audit';
  code(fakeIssuer, 'BLOCK', 'PROJECT_HUMAN_IMPERSONATION');
  const oldAdjudication = fixture(high); oldAdjudication.approve(); oldAdjudication.authority.adjudication!.candidateSha = low.candidateSha;
  code(oldAdjudication, 'BLOCK', 'HIGH_RISK_ADJUDICATION_INVALID');
  for (const action of ['version_scope', 'formal_release', 'publish_tag', 'open_source', 'global_controller_change',
    'grant_or_revoke_authority', 'raise_privilege_ceiling', 'weaken_mandatory_gate', 'delete_user_data', 'irreversible_migration']) {
    const f = fixture(); f.authority.reservedActions = [action];
    assert.equal(code(f, 'BLOCK', 'USER_RESERVED_ACTION').needsUserApproval, true);
  }
  const r = fixture(reserved); r.approve();
  assert.equal(code(r, 'BLOCK', 'USER_RESERVED_PATH').needsUserApproval, true);
});

test('JSON identity fields never admit coerced actor kinds, identities or issuer channels', () => {
  for (const actorKind of [['ai'], ['human'], true, null, {}, 'unknown']) {
    const f = fixture();
    Object.assign(f.authority.developer, { actorKind });
    code(f, 'INCOMPLETE', 'ACTOR_KIND_INVALID');
  }
  const malformedChannel = fixture();
  Object.assign(malformedChannel.authority.authorization, { issuerChannel: ['project-owner'] });
  code(malformedChannel, 'INCOMPLETE', 'AUTHORIZATION_ISSUER_INVALID');
  const malformedAdjudication = fixture(high); malformedAdjudication.approve();
  Object.assign(malformedAdjudication.authority.adjudication!, { actorKind: ['ai'] });
  code(malformedAdjudication, 'INCOMPLETE', 'ACTOR_KIND_INVALID');
  const malformedReview = fixture(high); malformedReview.approve();
  Object.assign(malformedReview.authority.review!, { identity: ['codex-astra-audit'] });
  code(malformedReview, 'INCOMPLETE', 'REVIEW_ISSUER_INVALID');
});

test('candidate SHA, ordered parents, tree, source and target observations are not interchangeable', () => {
  const reversed = git('commit-tree', low.treeSha, '-p', low.headSha, '-p', base, '-m', 'fixture reversed parents');
  code(fixture({ ...low, candidateSha: reversed }), 'BLOCK', 'CANDIDATE_PARENTS_MISMATCH');
  code(fixture({ ...low, treeSha: ff.treeSha }), 'BLOCK', 'CANDIDATE_TREE_MISMATCH');
  const movedHead = fixture(); movedHead.authority.headSha = ff.headSha;
  code(movedHead, 'BLOCK', 'SOURCE_HEAD_DRIFT');
  const movedBase = fixture(); movedBase.authority.baseSha = bootstrap;
  code(movedBase, 'BLOCK', 'TARGET_BASE_DRIFT');
  const foreign = fixture(); foreign.authority.repoId = 'other/repository';
  code(foreign, 'BLOCK', 'REPO_TARGET_MISMATCH');
  const hosted = fixture(); hosted.authority.githubRepositoryId++;
  code(hosted, 'BLOCK', 'REPO_TARGET_MISMATCH');
});

test('policy source and snapshot digest are required, partial configuration cannot admit', () => {
  const input = fixture().serialize();
  const drift = verifyCandidate({ ...input, policy: { commitSha: base, sha256: '0'.repeat(64) } });
  assert.deepEqual(drift.reasonCodes, ['POLICY_DIGEST_MISMATCH']);
  const absent = verifyCandidate({ ...input, policy: { commitSha: bootstrap, sha256: digest(policy) } });
  assert.equal(absent.status, 'INCOMPLETE');
  assert.deepEqual(absent.reasonCodes, ['POLICY_NOT_REGULAR_BLOB']);
  const corrupt = Buffer.from('{"unfinished":');
  const invalid = verifyCandidate({ ...input, policy: { bytes: corrupt, sha256: digest(corrupt) } });
  assert.deepEqual(invalid.reasonCodes, ['POLICY_JSON_INVALID']);
  const missingContract = JSON.parse(policy.toString('utf8'));
  delete missingContract.protectedContracts['C-RELEASE-GATE'];
  const malformed = encode(missingContract);
  assert.deepEqual(verifyCandidate({ ...input, policy: { bytes: malformed, sha256: digest(malformed) } }).reasonCodes, ['POLICY_SCHEMA_INVALID']);
  assert.deepEqual(verifyCandidate({ ...input, authoritySha256: 'f'.repeat(64) }).reasonCodes, ['AUTHORITY_DIGEST_MISMATCH']);
  const untrustedCandidatePolicy = Buffer.from(git('show', gates.candidateSha + ':' + POLICY_PATH));
  const proposed = fixture(high);
  proposed.authority.policySha256 = digest(untrustedCandidatePolicy);
  proposed.authority.policyRevision = 'candidate-revision-not-authoritative';
  const response = verifyCandidate({
    ...proposed.serialize(), policy: { commitSha: gates.candidateSha, sha256: proposed.authority.policySha256 },
  });
  assert.equal(response.status, 'BLOCK');
  assert.deepEqual(response.reasonCodes, ['POLICY_OUTSIDE_TRUSTED_BASE']);
});

test('even a digest-checked policy cannot select external or undeclared gate commands', () => {
  const input = fixture().serialize();
  const policyWith = (mutate: (ci: typeof template.ci) => void) => {
    const modified = JSON.parse(policy.toString('utf8'));
    mutate(modified.ci);
    const bytes = encode(modified);
    const got = verifyCandidate({ ...input, policy: { bytes, sha256: digest(bytes) } });
    assert.equal(got.status, 'INCOMPLETE');
    assert.deepEqual(got.reasonCodes, ['POLICY_CI_COMMAND_NOT_ALLOWED']);
  };
  policyWith(ci => { ci.staticCommands[0] = 'node /fixture-outside/check.mjs'; });
  policyWith(ci => { ci.testCommands[0] = 'node --test test/../../fixture-outside.test.ts'; });
  policyWith(ci => { ci.testCommands[0] = 'node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/documents.test.ts'; });
  policyWith(ci => { ci.testCommands[0] = 'node --test test/review-receipt.test.ts'; });
  policyWith(ci => { ci.staticCommands.pop(); });
  policyWith(ci => { ci.additionalTestCommands.push('node --test test/documents.test.ts'); });
  policyWith(ci => { ci.unreviewedCommands = ['node --test test/milestones.test.ts']; });
});

test('test evidence, red or missing commands, cleanup, and open findings cannot be laundered', () => {
  const foreignTest = fixture(); foreignTest.authority.testEvidence.treeSha = ff.treeSha;
  code(foreignTest, 'BLOCK', 'TEST_ATTESTATION_BINDING_MISMATCH');
  const fail = fixture(); fail.receipt.development.commands[0].fail++;
  code(fail, 'BLOCK', 'TEST_COMMAND_NOT_GREEN');
  const cancel = fixture(); cancel.receipt.development.commands[0].cancel++;
  code(cancel, 'BLOCK', 'TEST_COMMAND_NOT_GREEN');
  const exit = fixture(); exit.receipt.development.commands[0].exitCode++;
  code(exit, 'BLOCK', 'TEST_COMMAND_NOT_GREEN');
  const noTests = fixture(); noTests.receipt.development.commands[0].pass = 0;
  code(noTests, 'BLOCK', 'TEST_COMMAND_NOT_GREEN');
  const cleanup = fixture(); cleanup.receipt.development.cleanupVerified = false;
  code(cleanup, 'BLOCK', 'TEST_CLEANUP_NOT_VERIFIED');
  const missing = fixture(); missing.receipt.development.commands.pop();
  code(missing, 'BLOCK', 'REQUIRED_TEST_EVIDENCE_MISSING');
  const unexpected = fixture(); unexpected.receipt.development.commands[0].cmd = 'node scripts/not-on-policy.mjs';
  code(unexpected, 'BLOCK', 'TEST_COMMAND_NOT_TRUSTED');
  const finding = fixture(); finding.receipt.findings.push({
    findingId: 'F-1', firstSeenRound: 0, firstSeenSha: low.headSha, origin: 'introduced',
    invariant: 'fixture issue', reproCounterexample: 'independent fixture counterexample',
    severity: 'P1', blocking: true, status: 'open',
  });
  code(finding, 'BLOCK', 'OPEN_BLOCKING_FINDING');
  const altered = fixture().serialize();
  altered.receiptBytes = encode({ altered: true });
  assert.deepEqual(verifyCandidate(altered).reasonCodes, ['RECEIPT_DIGEST_MISMATCH']);
});

test('CLI uses the pinned policy or a pinned trusted file and returns 0, 1, or 2', () => {
  const auth = join(root, 'authority.json');
  const receipt = join(root, 'receipt.json');
  const policyFile = join(root, 'authority-policy.json');
  writeFileSync(policyFile, policy);
  const run = (f: ReturnType<typeof fixture>, policyArgs: string[], expected: number) => {
    const input = f.serialize();
    writeFileSync(auth, input.authorityBytes);
    writeFileSync(receipt, input.receiptBytes);
    const result = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', cli, '--repo', cwd, ...policyArgs, '--policy-sha256', digest(policy),
      '--authority', auth, '--authority-sha256', input.authoritySha256, '--receipt', receipt, '--json',
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  assert.equal(run(fixture(), ['--policy-base', base], 0).status, 'ADMIT');
  assert.equal(run(fixture(), ['--policy-file', policyFile], 0).status, 'ADMIT');
  const draft = fixture(); draft.authority.authorization.status = 'draft_pending_owner_fill';
  assert.equal(run(draft, ['--policy-base', base], 1).status, 'BLOCK');
  assert.equal(run(fixture(), ['--policy-file', join(root, 'missing.json')], 2).status, 'INCOMPLETE');
});

test('target-pinned rules need evidence, prevent downgrade and recheck emergency revocation', () => {
  const f = fixture(high); f.approve();
  f.authority.testEvidence.testTags = [];
  code(f, 'BLOCK', 'RULE_EVIDENCE_MISSING');
  const ordinary = fixture();
  Object.assign(ordinary.authority.authorization, {taskPolicy: {mode:'fast'}});
  ordinary.authority.review = undefined;
  const held = code(ordinary, 'BLOCK', 'HIGH_RISK_REVIEW_REQUIRED');
  assert.equal(held.obligations?.status === 'ready' && held.obligations.mode, 'standard');
  let reads = 0;
  const result = verifyCandidate({...fixture().serialize(), readEmergencyRevocation: () => ++reads === 2});
  assert.equal(reads, 2);
  assert.deepEqual(result.reasonCodes,['EMERGENCY_REVOKED']);
  assert.equal(result.status,'BLOCK');
});
