import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { normalizeReviewReceipt, verifyCoverage } from './review-receipt.ts';

import { freezeRules, recheckRevocation, RULE_PATH } from './rule-index.ts';

const POLICY_PATH = 'config/trusted-policy-baseline.json';
const HEX40 = /^[0-9a-f]{40}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;
const MAX_INPUT = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const contracts = [
  'C-AUTH-CTRL', 'C-STATE-CAS', 'C-PUBLISH-PROOF', 'C-STORAGE-MIGRATE',
  'C-IPC-NARROW', 'C-CREDENTIAL-REDACT', 'C-RELEASE-GATE',
] as const;
const mandatorySelfProtection = [
  POLICY_PATH, RULE_PATH, "src/rule-index.ts", "src/delivery-policy.ts", "AGENTS.md", '**/AGENTS.md', '.github/**', 'scripts/verify-*.mjs',
  'src/candidate-verifier.ts', 'src/review-receipt.ts', 'test/candidate-verifier.test.ts',
];
// Stage 1 admits only these reviewed command identities. The pinned policy
// selects the same groups; replacing a path, option or group requires a
// trusted verifier revision. Nothing from the manifest is executed here.
const stage1Ci = {
  staticCommands: [
    'node scripts/check-design-tokens.mjs',
    'node scripts/check-token-contrast.mjs',
    'node scripts/sync-design-tokens.mjs --check',
  ],
  testCommands: [
    'node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/review-receipt.test.ts',
    'node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/candidate-verifier.test.ts',
    'node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/milestones.test.ts',
  ],
  additionalTestCommands: [
    'node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/candidate-verifier.test.ts test/review-receipt.test.ts',
  ],
} as const;
const reservedRights = [
  'version_scope', 'formal_release', 'publish_tag', 'open_source', 'global_controller_change',
  'grant_or_revoke_authority', 'raise_privilege_ceiling', 'weaken_mandatory_gate', 'delete_user_data',
  'irreversible_migration',
] as const;

type PolicySource = { commitSha: string; sha256: string } | { bytes: Uint8Array; sha256: string };
type Dict = Record<string, unknown>;
type CandidateStatus = 'ADMIT' | 'BLOCK' | 'INCOMPLETE';

export interface CandidateInput {
  // Invoke trusted verifier code against a host-owned, already populated clone.
  // Remote-tracking refs must be reconciled by the operator before taking the
  // snapshot. This verifier never fetches or proves remote write authorization.
  cwd: string;
  policy: PolicySource;
  // Created by the trusted host from separately authenticated governance and
  // receipt records. The digest is supplied out of band, never by the receipt
  // or candidate. A digest establishes byte identity, not signer identity.
  authorityBytes: Uint8Array;
  authoritySha256: string;
  receiptBytes: Uint8Array;
  now?: number;
  /** Fresh host observation at each checkpoint; never sourced from candidate files. */
  readEmergencyRevocation?: () => boolean;
}

export interface CandidateResult {
  status: CandidateStatus;
  stage: 'read-only';
  mergeAuthorized: false;
  reasonCodes: string[];
  policy: { repoId: string; targetRef: string; revision: string; sha256: string; commitSha: string | null } | null;
  subject: { sourceRef: string; baseSha: string; headSha: string; candidateSha: string; treeSha: string } | null;
  paths: string[] | null;
  matchedContracts: Array<{ id: typeof contracts[number]; paths: string[] }>;
  selfProtectionPaths: string[];
  obligations?: ReturnType<typeof freezeRules>;
  risk: 'low' | 'high' | null;
  needsUserApproval: boolean;
}

class Stop extends Error {
  readonly status: Exclude<CandidateStatus, 'ADMIT'>;
  readonly code: string;
  constructor(status: Exclude<CandidateStatus, 'ADMIT'>, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function incomplete(code: string): never { throw new Stop('INCOMPLETE', code); }
function block(code: string): never { throw new Stop('BLOCK', code); }

function dict(value: unknown, code: string): Dict {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) incomplete(code);
  return value as Dict;
}

function string(value: unknown, code: string): string {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.includes('\0')) incomplete(code);
  return value;
}

function integer(value: unknown, code: string, min = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) incomplete(code);
  return value;
}

function sha(value: unknown, code: string): string {
  if (typeof value !== 'string' || !HEX40.test(value)) incomplete(code);
  return value.toLowerCase();
}

function sha256(value: unknown, code: string): string {
  if (typeof value !== 'string' || !HEX64.test(value)) incomplete(code);
  return value.toLowerCase();
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkedBytes(bytes: Uint8Array, code: string): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_INPUT) incomplete(code);
  return bytes;
}

function json(bytes: Uint8Array, code: string): Dict {
  let data: unknown;
  try { data = JSON.parse(utf8.decode(bytes)); } catch { incomplete(code); }
  return dict(data, code);
}

function strings(value: unknown, code: string): string[] {
  if (!Array.isArray(value)) incomplete(code);
  const result = value.map(x => string(x, code));
  if (new Set(result).size !== result.length) incomplete(code);
  return result;
}

// Policy patterns are repository-relative, with '*' inside a component and
// '**' only as a complete leading or trailing component. No escaping or glob I/O.
function validPath(path: string, pattern = false): boolean {
  if (pattern && path.split('/').filter(part => part === '**').length > 1) return false;
  return !/[\\:\u0000-\u001F\u007F]/u.test(path) && path.split('/').every((part, index, parts) =>
    part.length > 0 && !/[. ]$/.test(part) && !/^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    && (pattern ? !/[?[\]{}]/u.test(part) && (!part.includes('**') || (part === '**' && parts.length > 1 && (index === 0 || index === parts.length - 1)))
      : !part.includes('*') && !/[?"<>|]/u.test(part)));
}

function paths(value: unknown, code: string, pattern = false): string[] {
  const result = strings(value, code);
  if (result.some(path => !validPath(path, pattern))) incomplete(code);
  return result;
}

function matches(pattern: string, filename: string): boolean {
  const rule = pattern.split('/');
  let path = filename.split('/');
  const suffix = rule[0] === '**';
  const prefix = rule[rule.length - 1] === '**';
  if (suffix) rule.shift();
  if (prefix) rule.pop();
  if (prefix && suffix) return false;
  if (prefix || suffix ? path.length < rule.length : path.length !== rule.length) return false;
  if (suffix) path = path.slice(-rule.length);
  return rule.every((part, i) => {
    const expression = part.split('*').map(p => p.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('[^/]*');
    return new RegExp('^' + expression + '$', 'iu').test(path[i]);
  });
}

function gitReader(cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' });
  return (args: string[]): Buffer => execFileSync('git', [
    '--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args,
  ], { cwd, env, timeout: 30_000, maxBuffer: MAX_INPUT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

type Git = ReturnType<typeof gitReader>;

function gitRead(git: Git, args: string[], code: string, allowAbsent = false): string | null {
  try { return utf8.decode(git(args)).trimEnd(); } catch (err) {
    if (allowAbsent && (err as { status?: number })?.status === 1) return null;
    incomplete(code);
  }
}

function isAncestor(git: Git, older: string, newer: string, code: string): boolean {
  return gitRead(git, ['merge-base', '--is-ancestor', older, newer], code, true) !== null;
}

function requireCommit(git: Git, oid: string, code: string) {
  const type = gitRead(git, ['cat-file', '-t', oid], code);
  if (type !== 'commit') block('GIT_OBJECT_NOT_COMMIT');
}

function requireBranchRef(value: unknown, git: Git, code: string): string {
  const ref = string(value, code);
  if (!ref.startsWith('refs/heads/') || ref === 'refs/heads/') incomplete(code);
  gitRead(git, ['check-ref-format', ref], code);
  return ref;
}

function observedOid(git: Git, ref: string, code: string) {
  return sha(gitRead(git, ['show-ref', '--verify', '--hash', 'refs/remotes/origin/' + ref.slice('refs/heads/'.length)], code), code);
}

function readPolicy(source: PolicySource, git: Git) {
  const digest = sha256(source?.sha256, 'POLICY_DIGEST_REQUIRED');
  let bytes: Uint8Array;
  let commitSha: string | null = null;
  if ('commitSha' in source) {
    commitSha = sha(source.commitSha, 'INVALID_POLICY_COMMIT');
    requireCommit(git, commitSha, 'POLICY_COMMIT_UNAVAILABLE');
    try {
      const entry = utf8.decode(git(['ls-tree', '-z', commitSha, '--', POLICY_PATH]));
      if (!entry.startsWith('100644 blob ') && !entry.startsWith('100755 blob ')) incomplete('POLICY_NOT_REGULAR_BLOB');
      bytes = git(['show', commitSha + ':' + POLICY_PATH]);
    } catch (err) {
      if (err instanceof Stop) throw err;
      incomplete('POLICY_UNAVAILABLE');
    }
  } else bytes = source.bytes;
  bytes = checkedBytes(bytes, 'POLICY_UNAVAILABLE');
  if (hash(bytes) !== digest) incomplete('POLICY_DIGEST_MISMATCH');
  const p = json(bytes, 'POLICY_JSON_INVALID');
  const bad = 'POLICY_SCHEMA_INVALID';
  if (p.schemaVersion !== 1) incomplete(bad);
  const repoId = string(p.repoId, bad);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoId)) incomplete(bad);
  const githubRepositoryId = integer(p.githubRepositoryId, bad);
  const targetRef = requireBranchRef(p.targetRef, git, bad);
  const revision = string(p.policyRevision, bad);
  const bootstrapBaseSha = sha(p.bootstrapBaseSha, bad);
  const ruleIndexSha256 = sha256(p.ruleIndexSha256, bad);
  const protectedContracts = dict(p.protectedContracts, bad);
  if (Object.keys(protectedContracts).length !== contracts.length) incomplete(bad);
  const contractPaths = contracts.map(id => {
    const rules = paths(protectedContracts[id], bad, true);
    if ((id === 'C-AUTH-CTRL' || id === 'C-PUBLISH-PROOF') &&
        ![RULE_PATH, 'src/rule-index.ts'].every(path => rules.includes(path))) incomplete(bad);
    if (!rules.length) incomplete(bad);
    return { id, rules };
  });
  const selfProtectionPaths = paths(p.selfProtectionPaths, bad, true);
  if (mandatorySelfProtection.some(rule => !selfProtectionPaths.includes(rule))) incomplete(bad);
  const userReservedPaths = paths(p.userReservedPaths, bad, true);
  if (!userReservedPaths.length) incomplete(bad);
  const issuer = dict(p.issuerChannels, bad);
  const issuerChannels = {
    authorization: string(issuer.authorization, bad), review: string(issuer.review, bad),
    adjudication: string(issuer.adjudication, bad),
  };
  if (new Set(['development', ...Object.values(issuerChannels).map(x => x.toLowerCase())]).size !== 4) incomplete(bad);
  const ci = dict(p.ci, bad);
  const keys = Object.keys(stage1Ci) as Array<keyof typeof stage1Ci>;
  if (!sameSet(Object.keys(ci), keys)) incomplete('POLICY_CI_COMMAND_NOT_ALLOWED');
  const groups = keys.map(key => {
    const commands = strings(ci[key], bad);
    if (!sameSet(commands, stage1Ci[key])) incomplete('POLICY_CI_COMMAND_NOT_ALLOWED');
    return commands;
  });
  const [staticCommands, ...testGroups] = groups;
  const testCommands = testGroups.flat();
  return { repoId, targetRef, revision, sha256: digest, commitSha, githubRepositoryId, bootstrapBaseSha,
    ruleIndexSha256, contractPaths, selfProtectionPaths, userReservedPaths, issuerChannels, staticCommands, testCommands };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every(value => b.includes(value));
}

function actor(record: Dict, idKey: string, channel: string, identity: string, kind: 'ai' | 'human' | 'either', bad: string): string {
  const id = string(record[idKey], bad);
  const actualIdentity = string(record.identity, bad);
  const actualChannel = string(record.issuerChannel, bad);
  const actualKind = record.actorKind;
  if (actualKind !== 'ai' && actualKind !== 'human') incomplete('ACTOR_KIND_INVALID');
  if (actualIdentity === 'project_human' && (actualKind !== 'human' || id.toLowerCase() === 'codex-astra-audit')) block('PROJECT_HUMAN_IMPERSONATION');
  if (actualChannel !== channel || actualIdentity !== identity || (kind !== 'either' && actualKind !== kind)) block(bad);
  if (!/^[A-Za-z0-9_.:@/-]+$/.test(id)) block(bad);
  return id.toLowerCase();
}

function approvalBound(record: Dict, candidateSha: string, treeSha: string): boolean {
  return record.candidateSha === candidateSha && record.treeSha === treeSha;
}

function exactTime(value: unknown, code: string): number {
  const source = string(value, code);
  // Require an explicit UTC expiry, and reject dates JS would silently roll
  // forward (e.g. February 30). Snapshot issuers serialize via toISOString().
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(source)) incomplete(code);
  const ms = Date.parse(source);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== source.replace(/(?<!\.\d{3})Z$/, '.000Z')) incomplete(code);
  return ms;
}

export function candidateError(code: string): CandidateResult {
  return {
    status: 'INCOMPLETE', stage: 'read-only', mergeAuthorized: false, reasonCodes: [code],
    policy: null, subject: null, paths: null, matchedContracts: [], selfProtectionPaths: [],
    risk: null, needsUserApproval: false,
  };
}

export function verifyCandidate(input: CandidateInput): CandidateResult {
  const result = candidateError('INTERNAL_VERIFIER_ERROR');
  try {
    const git = gitReader(string(input.cwd, 'HOST_REPOSITORY_REQUIRED'));
    const policy = readPolicy(input.policy, git);
    const { repoId, targetRef, revision, sha256: digest, commitSha } = policy;
    result.policy = { repoId, targetRef, revision, sha256: digest, commitSha };

    const authBytes = checkedBytes(input.authorityBytes, 'AUTHORITY_UNAVAILABLE');
    if (hash(authBytes) !== sha256(input.authoritySha256, 'AUTHORITY_DIGEST_REQUIRED')) incomplete('AUTHORITY_DIGEST_MISMATCH');
    const a = json(authBytes, 'AUTHORITY_JSON_INVALID');
    if (a.schemaVersion !== 1) incomplete('AUTHORITY_SCHEMA_INVALID');
    if (a.repoId !== repoId || a.githubRepositoryId !== policy.githubRepositoryId || a.targetRef !== targetRef) block('REPO_TARGET_MISMATCH');
    if (a.policyRevision !== revision || a.policySha256 !== digest) block('POLICY_BINDING_MISMATCH');
    const origin = gitRead(git, ['config', '--local', '--no-includes', '--get-all', 'remote.origin.url'], 'HOST_ORIGIN_UNAVAILABLE');
    const canonical = repoId.toLowerCase();
    if (!origin || !['https://github.com/', 'git@github.com:', 'ssh://git@github.com/']
      .some(prefix => [canonical, canonical + '.git'].some(repo => origin.toLowerCase() === prefix + repo))) block('HOST_ORIGIN_MISMATCH');

    const sourceRef = requireBranchRef(a.sourceRef, git, 'SOURCE_REF_INVALID');
    if (sourceRef === targetRef) block('SOURCE_EQUALS_TARGET');
    const baseSha = sha(a.baseSha, 'BASE_SHA_INVALID');
    const headSha = sha(a.headSha, 'HEAD_SHA_INVALID');
    const candidateSha = sha(a.candidateSha, 'CANDIDATE_SHA_INVALID');
    const treeSha = sha(a.treeSha, 'TREE_SHA_INVALID');
    result.subject = { sourceRef, baseSha, headSha, candidateSha, treeSha };
    const card = dict(a.authorization, 'AUTHORIZATION_MISSING');
    if (card.status !== 'active') block('AUTHORIZATION_NOT_ACTIVE');
    if (typeof card.revoked !== 'boolean') incomplete('AUTHORIZATION_REVOCATION_UNVERIFIED');
    const authorizationId = string(card.id, 'AUTHORIZATION_ID_INVALID');
    if (card.revoked || strings(a.revokedAuthorizationIds, 'AUTHORIZATION_REVOCATION_UNVERIFIED').includes(authorizationId)) block('AUTHORIZATION_REVOKED');
    const now = input.now ?? Date.now();
    if (!Number.isFinite(now)) incomplete('CLOCK_INVALID');
    const expiresAt = exactTime(card.expiresAt, 'AUTHORIZATION_EXPIRY_INVALID');
    if (expiresAt <= now) block('AUTHORIZATION_EXPIRED');
    if (integer(card.revision, 'AUTHORIZATION_REVISION_INVALID') !== integer(a.currentAuthorizationRevision, 'AUTHORIZATION_REVISION_UNVERIFIED')) block('AUTHORIZATION_REVISION_DRIFT');
    if (integer(card.ownerGeneration, 'OWNER_GENERATION_INVALID') !== integer(a.currentOwnerGeneration, 'OWNER_GENERATION_UNVERIFIED')) block('OWNER_GENERATION_DRIFT');
    const issuer = actor(card, 'issuerId', policy.issuerChannels.authorization, 'project_human', 'human', 'AUTHORIZATION_ISSUER_INVALID');
    const developerId = actor(dict(a.developer, 'DEVELOPER_IDENTITY_MISSING'), 'developerId',
      'development', 'developer', 'either', 'DEVELOPER_IDENTITY_INVALID');
    if (developerId !== string(card.ownerId, 'AUTHORIZATION_OWNER_INVALID').toLowerCase() || developerId === issuer) block('DEVELOPER_OWNER_OR_ISSUER_MISMATCH');
    const dependencies = strings(card.criticalDependencies, 'CRITICAL_DEPENDENCIES_INVALID');
    if (dependencies.some(dependency => !HEX40.test(dependency))) block('CRITICAL_DEPENDENCY_NOT_EXACT_SHA');

    // Semantic classifications come from the pinned authority, not candidate
    // descriptions. Path rules independently escalate known authority surfaces.
    if (a.risk !== 'low' && a.risk !== 'high') incomplete('RISK_UNCLASSIFIED');
    const claimedReserved = strings(a.reservedActions, 'RESERVED_ACTIONS_UNCLASSIFIED');
    if (claimedReserved.length) {
      result.needsUserApproval = true;
      block(claimedReserved.every(x => reservedRights.includes(x as typeof reservedRights[number]))
        ? 'USER_RESERVED_ACTION' : 'USER_RESERVED_OR_UNKNOWN_ACTION');
    }
    if (observedOid(git, targetRef, 'TARGET_REF_UNAVAILABLE') !== baseSha) block('TARGET_BASE_DRIFT');
    if (observedOid(git, sourceRef, 'SOURCE_REF_UNAVAILABLE') !== headSha) block('SOURCE_HEAD_DRIFT');
    requireCommit(git, baseSha, 'BASE_COMMIT_UNAVAILABLE');
    requireCommit(git, headSha, 'HEAD_COMMIT_UNAVAILABLE');
    requireCommit(git, candidateSha, 'CANDIDATE_COMMIT_UNAVAILABLE');
    if (!isAncestor(git, policy.bootstrapBaseSha, baseSha, 'POLICY_BASE_UNAVAILABLE') ||
        (commitSha && !isAncestor(git, commitSha, baseSha, 'POLICY_BASE_UNAVAILABLE'))) block('POLICY_OUTSIDE_TRUSTED_BASE');
    if (gitRead(git, ['rev-parse', '--verify', '--end-of-options', candidateSha + '^{tree}'], 'CANDIDATE_TREE_UNAVAILABLE') !== treeSha) block('CANDIDATE_TREE_MISMATCH');

    for (const dependency of dependencies.map(sha => sha.toLowerCase())) {
      if (dependency === baseSha) continue;
      requireCommit(git, dependency, 'CRITICAL_DEPENDENCY_UNAVAILABLE');
      if (!isAncestor(git, dependency, baseSha, 'CRITICAL_DEPENDENCY_UNAVAILABLE')) block('CRITICAL_DEPENDENCY_NOT_REACHABLE');
    }

    const receiptBytes = checkedBytes(input.receiptBytes, 'RECEIPT_UNAVAILABLE');
    if (hash(receiptBytes) !== sha256(a.receiptSha256, 'RECEIPT_DIGEST_REQUIRED')) block('RECEIPT_DIGEST_MISMATCH');
    const raw = json(receiptBytes, 'RECEIPT_JSON_INVALID');
    let receipt: ReturnType<typeof normalizeReviewReceipt>;
    try { receipt = normalizeReviewReceipt(raw); } catch { block('INVALID_REVIEW_RECEIPT'); }
    const { dispatch, development, findings } = receipt;
    if (dispatch.policyRevision !== revision || (dispatch.taskId ?? null) !== (card.taskId ?? null) ||
        (dispatch.issueRef ?? null) !== (card.issueRef ?? null)) block('DISPATCH_AUTHORIZATION_MISMATCH');
    const allowed = paths(card.allowedFiles, 'ALLOWED_FILES_INVALID');
    const forbidden = paths(card.forbiddenFiles, 'FORBIDDEN_FILES_INVALID');
    if (!allowed.length || !sameSet(allowed, dispatch.allowedFiles) || !sameSet(forbidden, dispatch.forbiddenFiles) ||
        card.maxAutoRepairs !== dispatch.maxAutoRepairs || dispatch.maxAutoRepairs > 2 ||
        card.targetedTestCmd !== dispatch.targetedTestCmd || card.gateTestCmd !== dispatch.gateTestCmd) block('DISPATCH_AUTHORIZATION_MISMATCH');
    if (development.mode === 'combined-candidate') {
      if (headSha === baseSha || development.headSha !== headSha || development.candidateSha !== candidateSha || development.treeSha !== treeSha) block('CANDIDATE_RECEIPT_BINDING_MISMATCH');
    } else if (development.mode === 'pr-source') {
      // Only an exact existing head can be verified as a fast-forward. An
      // arbitrary one-parent derived commit needs another provenance contract.
      if (candidateSha !== headSha || candidateSha !== development.headSha || candidateSha === baseSha ||
          !isAncestor(git, baseSha, headSha, 'FAST_FORWARD_ANCESTRY_UNAVAILABLE')) block('FAST_FORWARD_BINDING_MISMATCH');
      const parents = gitRead(git, ['cat-file', 'commit', candidateSha], 'CANDIDATE_COMMIT_UNAVAILABLE')
        ?.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/).filter(line => line.startsWith('parent '));
      if (parents?.length !== 1) block('COMBINED_RECEIPT_REQUIRED');
    } else block('IMMUTABLE_PR_CANDIDATE_REQUIRED');

    const coverage = verifyCoverage({ cwd: input.cwd, repoId, base: baseSha, tree: candidateSha, mode: development.mode, receipt });
    result.paths = coverage.paths;
    if (coverage.paths?.some(path => !validPath(path))) block('AMBIGUOUS_GIT_PATH');
    if (coverage.paths) {
      result.matchedContracts = policy.contractPaths.map(({ id, rules }) => ({
        id, paths: coverage.paths!.filter(path => rules.some(rule => matches(rule, path))),
      })).filter(hit => hit.paths.length > 0);
      result.selfProtectionPaths = coverage.paths.filter(path => policy.selfProtectionPaths.some(rule => matches(rule, path)));
      result.risk = a.risk === 'high' || result.matchedContracts.length || result.selfProtectionPaths.length ? 'high' : 'low';
      if (coverage.paths.some(path => policy.userReservedPaths.some(rule => matches(rule, path)))) {
        result.needsUserApproval = true;
        block('USER_RESERVED_PATH');
      }
      if (coverage.paths.some(path => !allowed.includes(path))) block('PATH_NOT_ALLOWED');
      // Deny even case-variants on Windows; allow still requires exact spelling.
      if (coverage.paths.some(path => forbidden.some(rule => rule.toLowerCase() === path.toLowerCase()))) block('PATH_FORBIDDEN');
    }
    if (coverage.status !== 'PASS') {
      result.status = coverage.status === 'FAIL' ? 'BLOCK' : 'INCOMPLETE';
      result.reasonCodes = ['COVERAGE_' + coverage.status, ...new Set(coverage.issues.map(issue => issue.code))];
      return result;
    }
    if (!coverage.paths?.length) block('EMPTY_CANDIDATE');

    // Read only an immutable, reconciled target blob with the separately pinned digest.
    // A stale policy cannot select old rules after a target-side revocation.
    if (result.selfProtectionPaths.length) {
      result.needsUserApproval = true;
      block('PROTECTED_GATE_CHANGE');
    }
    const entry = utf8.decode(git(['ls-tree', '-z', baseSha, '--', RULE_PATH]));
    if (!/^100(644|755) blob /.test(entry)) incomplete('RULE_INDEX_UNAVAILABLE');
    const frozen = freezeRules({ bytes: git(['show', baseSha + ':' + RULE_PATH]),
      sha256: policy.ruleIndexSha256, policyRevision: revision }, coverage.paths, {
      bindingRevision: integer(card.bindingRevision, 'TASK_BINDING_REVISION_REQUIRED', 0),
      task: card.taskPolicy as Parameters<typeof freezeRules>[2]['task'],
      local: a.localPreferences as Parameters<typeof freezeRules>[2]['local'],
    });
    result.obligations = frozen;
    if (frozen.status === 'hold') {
      if (frozen.reason === 'EMERGENCY_REVOKED' || frozen.reason === 'VERIFICATION_DENIED') block(frozen.reason);
      incomplete(frozen.reason);
    }
    if (typeof a.emergencyRevocation !== 'boolean') incomplete('REVOCATION_UNVERIFIED');
    const checkRevocation = () => {
      const checked = recheckRevocation(frozen, input.readEmergencyRevocation ?? (() => a.emergencyRevocation === true));
      if (checked.status === 'hold') {
        if (checked.reason === 'EMERGENCY_REVOKED') block(checked.reason);
        incomplete(checked.reason);
      }
    };
    if (a.emergencyRevocation === true) block('EMERGENCY_REVOKED');
    checkRevocation();

    // The pinned snapshot binds the exact receipt bytes and test attestation to
    // C/T. No test commands, log paths, or environment strings are executed.
    const testEvidence = dict(a.testEvidence, 'TEST_ATTESTATION_MISSING');
    if (!approvalBound(testEvidence, candidateSha, treeSha) || testEvidence.receiptSha256 !== a.receiptSha256) block('TEST_ATTESTATION_BINDING_MISMATCH');
    if (!policy.testCommands.includes(dispatch.gateTestCmd) ||
        ![...policy.testCommands, ...policy.staticCommands].includes(dispatch.targetedTestCmd)) block('TEST_COMMAND_NOT_TRUSTED');
    if (!development.cleanupVerified) block('TEST_CLEANUP_NOT_VERIFIED');
    if (development.commands.some(c => ![...policy.testCommands, ...policy.staticCommands].includes(c.cmd))) block('TEST_COMMAND_NOT_TRUSTED');
    if (development.commands.some(c => c.exitCode !== 0 || c.fail !== 0 || c.cancel !== 0 ||
        (policy.testCommands.includes(c.cmd) && (c.pass === 0 || c.skip !== 0)))) block('TEST_COMMAND_NOT_GREEN');
    if ([dispatch.targetedTestCmd, dispatch.gateTestCmd].some(cmd => !development.commands.some(c => c.cmd === cmd))) block('REQUIRED_TEST_EVIDENCE_MISSING');
    if (findings.some(f => f.blocking && f.status !== 'closed')) block('OPEN_BLOCKING_FINDING');
    for (const f of findings.filter(f => f.blocking)) {
      if (f.closedBySha !== candidateSha && f.closedBySha !== headSha &&
          (!f.closedBySha || !HEX40.test(f.closedBySha) || !isAncestor(git, f.closedBySha, candidateSha, 'FINDING_CLOSURE_UNAVAILABLE'))) block('FINDING_CLOSURE_NOT_REACHABLE');
    }

    // Check provided records even if the changed paths were low risk so a
    // contradictory or impersonating role record can never be silently ignored.
    if ((result.risk === 'high' || frozen.requiredChecks.includes('independent-review') || frozen.review.length) && a.review === undefined) block('HIGH_RISK_REVIEW_REQUIRED');
    if ((result.risk === 'high' || frozen.requiredChecks.includes('adjudication')) && a.adjudication === undefined) block('HIGH_RISK_ADJUDICATION_REQUIRED');
    const actors = [developerId, issuer];
    if (a.review !== undefined) {
      const review = dict(a.review, 'HIGH_RISK_REVIEW_INVALID');
      actors.push(actor(review, 'reviewerId', policy.issuerChannels.review, 'codex-astra-audit', 'ai', 'REVIEW_ISSUER_INVALID'));
      if (review.verdict !== 'PASS' || !approvalBound(review, candidateSha, treeSha)) block('HIGH_RISK_REVIEW_INVALID');
    }
    if (a.adjudication !== undefined) {
      const adjudication = dict(a.adjudication, 'HIGH_RISK_ADJUDICATION_INVALID');
      actors.push(actor(adjudication, 'adjudicatorId', policy.issuerChannels.adjudication, 'project_controller', 'either', 'ADJUDICATION_ISSUER_INVALID'));
      if (adjudication.verdict !== 'APPROVE' || !approvalBound(adjudication, candidateSha, treeSha)) block('HIGH_RISK_ADJUDICATION_INVALID');
    }
    if (new Set(actors).size !== actors.length) block('ROLE_INDEPENDENCE_VIOLATION');
    // Extra tags must be attested by the authenticated host on this same C/T.
    const additional = frozen.requiredChecks.filter(c => !['coverage', 'test-evidence', 'independent-review', 'adjudication'].includes(c));
    const covers = (required: readonly string[], observed: unknown) =>
      !required.length || required.every(tag => strings(observed, 'RULE_EVIDENCE_INVALID').includes(tag));
    if (!covers(frozen.tests, testEvidence.testTags) || !covers(additional, testEvidence.checks) ||
        !covers(frozen.review, (a.review as Dict | undefined)?.checklist)) block('RULE_EVIDENCE_MISSING');
    // Recheck before returning an observation. This is not a lock or a
    // substitute for a future write-time compare-and-swap.
    if (observedOid(git, targetRef, 'TARGET_REF_UNAVAILABLE') !== baseSha) block('TARGET_BASE_DRIFT');
    if (observedOid(git, sourceRef, 'SOURCE_REF_UNAVAILABLE') !== headSha) block('SOURCE_HEAD_DRIFT');
    if (expiresAt <= (input.now ?? Date.now())) block('AUTHORIZATION_EXPIRED');
    checkRevocation();
    result.status = 'ADMIT';
    result.reasonCodes = ['STAGE1_CHECKS_PASSED'];
  } catch (err) {
    if (err instanceof Stop) {
      result.status = err.status;
      result.reasonCodes = [err.code];
    }
  }
  return result;
}
