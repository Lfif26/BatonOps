/**
 * Pure delivery decisions. Facts come from the project service, not a Worker or
 * a Harness approval. Nothing here performs Git/SQLite I/O or grants publication.
 */
export const DELIVERY_POLICY_VERSION = 1 as const
export type DeliveryMode = 'fast' | 'standard' | 'strict'
export type PolicySource = 'project_default' | 'task_override' | 'escalated' | 'locked_existing_flow'

export interface DeliverySteps {
  readonly isolatedWorktree: 'required'
  readonly workerDev: true
  readonly targetedTests: 'required'
  readonly llmCodeReview: 'optional_skip' | 'required'
  readonly gitAgent: 'optional_skip' | 'risk_triggered'
  readonly programmaticGitCheck: 'required'
  readonly humanConfirmation: 'by_policy' | 'required_for_major'
  readonly astraAudit: 'none' | 'on_demand' | 'key_milestones'
}

function stepsFor(mode: DeliveryMode): DeliverySteps {
  return Object.freeze({
    isolatedWorktree: 'required', workerDev: true, targetedTests: 'required',
    llmCodeReview: mode === 'fast' ? 'optional_skip' : 'required',
    gitAgent: mode === 'fast' ? 'optional_skip' : 'risk_triggered',
    programmaticGitCheck: 'required',
    humanConfirmation: mode === 'strict' ? 'required_for_major' : 'by_policy',
    astraAudit: mode === 'fast' ? 'none' : mode === 'standard' ? 'on_demand' : 'key_milestones'
  })
}

export interface PolicySnapshot {
  readonly blocked?: true
  readonly version: 1
  readonly policyVersion: typeof DELIVERY_POLICY_VERSION
  readonly projectPolicyRevision: number
  readonly requestedMode: DeliveryMode
  readonly mode: DeliveryMode
  readonly source: PolicySource
  readonly steps: DeliverySteps
  readonly escalationReasons: readonly string[]
}

export interface ResolveInput {
  readonly emergencyRevocation?: boolean
  readonly projectDefault?: DeliveryMode | null
  readonly taskOverride?: DeliveryMode | null
  readonly projectPolicyRevision?: number
  /** Existing role steps and repair flows retain their snapshotted semantics. */
  readonly existingFlow?: {
    readonly hasRoleSteps?: boolean
    readonly inRework?: boolean
    readonly frozenPolicy?: PolicySnapshot
  }
}

const severity: Readonly<Record<DeliveryMode, number>> = Object.freeze({fast: 0, standard: 1, strict: 2})
const stronger = (a: DeliveryMode, b: DeliveryMode): DeliveryMode => severity[a] >= severity[b] ? a : b
const isMode = (value: unknown): value is DeliveryMode => value === 'fast' || value === 'standard' || value === 'strict'
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const textValue = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const objectId = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) && !/^0+$/.test(value)
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) && !/^0+$/.test(value)

function isSnapshot(value: PolicySnapshot | undefined): value is PolicySnapshot {
  return !!value && value.version === 1 && value.policyVersion === DELIVERY_POLICY_VERSION &&
    count(value.projectPolicyRevision) && isMode(value.requestedMode) && isMode(value.mode) &&
    severity[value.mode] >= severity[value.requestedMode] &&
    ['project_default', 'task_override', 'escalated', 'locked_existing_flow'].includes(value.source) &&
    Array.isArray(value.escalationReasons) && value.escalationReasons.every(reason => typeof reason === 'string')
}

function snapshot(
  requestedMode: DeliveryMode,
  mode: DeliveryMode,
  source: PolicySource,
  projectPolicyRevision: number,
  reasons: readonly string[] = []
): PolicySnapshot {
  return Object.freeze({
    version: 1, policyVersion: DELIVERY_POLICY_VERSION, projectPolicyRevision,
    requestedMode, mode, source, steps: stepsFor(mode), escalationReasons: Object.freeze([...reasons])
  })
}

export function resolveEffectiveDeliveryPolicy(input: ResolveInput = {}): PolicySnapshot {
  if (input.emergencyRevocation || input.existingFlow?.frozenPolicy?.blocked) {
    const prior = resolveEffectiveDeliveryPolicy({...input, emergencyRevocation: false,
      existingFlow: input.existingFlow?.frozenPolicy ? {...input.existingFlow,
        frozenPolicy: {...input.existingFlow.frozenPolicy, blocked: undefined}} : input.existingFlow})
    return Object.freeze({...snapshot(prior.requestedMode, 'strict', 'escalated', prior.projectPolicyRevision,
      [...new Set([...prior.escalationReasons, 'emergency_revocation'])]), blocked: true})
  }
  const projectMode = isMode(input.projectDefault) ? input.projectDefault : 'standard'
  const override = isMode(input.taskOverride) ? input.taskOverride : null
  const requested = override ?? projectMode
  const revision = count(input.projectPolicyRevision) ? input.projectPolicyRevision : 0
  const prior = input.existingFlow?.frozenPolicy
  const active = input.existingFlow?.hasRoleSteps === true || input.existingFlow?.inRework === true
  if (prior != null || active) {
    // No old snapshot means no proof that fewer roles were authorized.
    if (!isSnapshot(prior)) {
      return snapshot(requested, stronger(requested, stronger(projectMode, 'standard')),
        'locked_existing_flow', revision, ['existing_flow_policy_unverified'])
    }
    // A previous Run supplies a floor, not a ceiling. Retain its provenance
    // unless the current project/task raises the obligation on this new Run.
    // The gateway only consumes a frozen snapshot and a revision. Omission
    // of both mode inputs is not an instruction to apply a new standard floor.
    const current = input.projectDefault == null && input.taskOverride == null
      ? prior : resolveEffectiveDeliveryPolicy({...input, existingFlow: undefined})
    const floor = stronger(prior.mode, current.mode)
    const mode = active ? stronger(floor, 'standard') : floor
    const raised = floor !== prior.mode
    return snapshot(raised ? current.requestedMode : prior.requestedMode, mode, 'locked_existing_flow',
      raised && input.projectPolicyRevision !== undefined ? revision : prior.projectPolicyRevision,
      [...new Set([...prior.escalationReasons, ...current.escalationReasons, 'existing_flow_locked',
        ...(raised ? ['current_policy_raised'] : [])])])
  }
  const invalid = (input.projectDefault != null && !isMode(input.projectDefault)) ||
    (input.taskOverride != null && !override) ||
    (input.projectPolicyRevision !== undefined && !count(input.projectPolicyRevision))
  return invalid
    ? snapshot(requested, stronger(requested, stronger(projectMode, 'standard')), 'escalated', revision, ['invalid_policy_config'])
    : stronger(projectMode, requested) !== requested
      ? snapshot(requested, projectMode, 'escalated', revision, ['project_mandatory_floor'])
      : snapshot(requested, requested, override ? 'task_override' : 'project_default', revision)
}

/** Publication consumes frozen obligations, never today's scheduling preferences.
 * A missing or inconsistent snapshot is not evidence of a fast delivery. */
export function publicationReviewRequired(policy: PolicySnapshot | null): boolean {
  if (!policy || !isSnapshot(policy) || policy.blocked !== undefined ||
      policy.escalationReasons.some(reason => ['invalid_policy_config', 'existing_flow_policy_unverified',
        'emergency_revocation'].includes(reason))) throw Error('冻结交付策略不可核实或已撤销，拒绝发布')
  const expected = stepsFor(policy.mode)
  if (!policy.steps || Object.keys(policy.steps).length !== Object.keys(expected).length ||
      (Object.keys(expected) as (keyof DeliverySteps)[]).some(k => policy.steps[k] !== expected[k]) ||
      Object.keys(policy).some(k => !['version','policyVersion','projectPolicyRevision','requestedMode',
        'mode','source','steps','escalationReasons'].includes(k))) throw Error('冻结交付策略义务无效，拒绝发布')
  // Standard still schedules review and enforces every existing plan/step.
  // Only strict mandates a new independent verdict for a manual publication.
  return policy.mode === 'strict'
}

export interface GitRouteFacts {
  readonly mode: DeliveryMode
  readonly targetCount: number
  readonly targetIdentityVerified: boolean
  readonly targetWorktreeClean: boolean
  readonly sourceTree: string
  readonly deliveryTree: string
  readonly expectedTargetHead: string
  readonly observedTargetHead: string
  readonly mergeBase: string
  readonly mergeTree: 'clean' | 'conflict' | 'unknown'
  readonly mergedTree?: string
  readonly unsettledPublication: boolean
  readonly protectedChanges: boolean
  readonly complexDependencies: boolean
  readonly supervisorRequested: boolean
}

type GitBlocker = 'target_identity_unknown' | 'target_worktree_not_clean' | 'delivery_tree_unverified' |
  'git_preflight_unverified' | 'publication_unsettled' | 'risk_facts_unverified'
type GitTrigger = 'merge_conflict' | 'target_head_drift' | 'multiple_targets' |
  'protected_changes' | 'complex_dependencies' | 'supervisor_requested'

export interface GitRouteDecision {
  readonly route: 'blocked' | 'git_agent' | 'programmatic_merge'
  readonly programmaticGitCheck: 'required'
  readonly invokeGitAgent: boolean
  readonly blockers: readonly GitBlocker[]
  readonly triggers: readonly GitTrigger[]
}

/** Routes work; even programmatic_merge still requires a current project-service grant. */
export function evaluateGitIntegrationRoute(facts: GitRouteFacts): GitRouteDecision {
  const blockers: GitBlocker[] = []
  if (!count(facts.targetCount) || facts.targetCount < 1 || facts.targetIdentityVerified !== true ||
      !objectId(facts.expectedTargetHead) || !objectId(facts.observedTargetHead)) blockers.push('target_identity_unknown')
  if (facts.targetWorktreeClean !== true) blockers.push('target_worktree_not_clean')
  if (!objectId(facts.sourceTree) || !objectId(facts.deliveryTree) || facts.sourceTree !== facts.deliveryTree) {
    blockers.push('delivery_tree_unverified')
  }
  // mergedTree is the result of the preview, and need not equal the delivery tree.
  if (!objectId(facts.mergeBase) ||
      !(facts.mergeTree === 'conflict' || (facts.mergeTree === 'clean' && objectId(facts.mergedTree)))) {
    blockers.push('git_preflight_unverified')
  }
  if (facts.unsettledPublication !== false) blockers.push('publication_unsettled')
  if (!isMode(facts.mode) || typeof facts.protectedChanges !== 'boolean' ||
      typeof facts.complexDependencies !== 'boolean' || typeof facts.supervisorRequested !== 'boolean') {
    blockers.push('risk_facts_unverified')
  }
  const triggers: GitTrigger[] = []
  if (!blockers.length) {
    if (facts.mergeTree === 'conflict') triggers.push('merge_conflict')
    if (facts.expectedTargetHead !== facts.observedTargetHead) triggers.push('target_head_drift')
    if (facts.targetCount > 1) triggers.push('multiple_targets')
    if (facts.protectedChanges) triggers.push('protected_changes')
    if (facts.complexDependencies) triggers.push('complex_dependencies')
    if (facts.supervisorRequested) triggers.push('supervisor_requested')
  }
  return Object.freeze({
    route: blockers.length ? 'blocked' : triggers.length ? 'git_agent' : 'programmatic_merge',
    programmaticGitCheck: 'required', invokeGitAgent: triggers.length > 0,
    blockers: Object.freeze(blockers), triggers: Object.freeze(triggers)
  })
}

export interface GrantFingerprint {
  readonly projectId: string
  readonly taskId: string
  readonly taskRevision: number
  readonly runId: string
  readonly sourceHead: string
  readonly sourceTree: string
  readonly base: string
  readonly targetBranch: string
  readonly targetHead: string
  readonly bindingRevision: number
  readonly requestId: string
}

export interface GrantObservation {
  readonly current: GrantFingerprint
  /** Supplied only by a trusted lookup of a completed receipt for this request. */
  readonly recorded?: {readonly fingerprint: GrantFingerprint; readonly receiptId: string}
}

type GrantField = keyof GrantFingerprint
const grantValidators: Readonly<Record<GrantField, (value: unknown) => boolean>> = {
  projectId: textValue, taskId: textValue, taskRevision: count, runId: textValue,
  sourceHead: objectId, sourceTree: objectId, base: objectId, targetBranch: textValue, targetHead: objectId,
  bindingRevision: count, requestId: textValue
}
const grantFields = Object.keys(grantValidators) as GrantField[]
type RejectedGrant = 'stale' | 'drift' | 'mismatch'

export type GrantCheck =
  | {readonly decision: 'valid'}
  | {readonly decision: 'replay'; readonly receiptId: string}
  | {readonly decision: RejectedGrant; readonly differences: readonly (GrantField | 'receiptId')[]}

export function validateConditionalMergeGrant(expected: GrantFingerprint, actual: GrantObservation): GrantCheck {
  const observed = actual.recorded ? actual.recorded.fingerprint : actual.current
  const invalid = grantFields.filter(field =>
    !grantValidators[field](expected?.[field]) || !grantValidators[field](observed?.[field]))
  const differences: (GrantField | 'receiptId')[] = grantFields.filter(field =>
    invalid.includes(field) || expected?.[field] !== observed?.[field])
  if (actual.recorded && !textValue(actual.recorded.receiptId)) differences.push('receiptId')
  if (!differences.length) {
    // Replay returns only the committed receipt, never another write authorization.
    return actual.recorded ? Object.freeze({decision: 'replay', receiptId: actual.recorded.receiptId})
      : Object.freeze({decision: 'valid'})
  }
  const identity = differences.some(field => field === 'projectId' || field === 'taskId' || field === 'requestId')
  const revision = differences.some(field => field === 'taskRevision' || field === 'runId' || field === 'bindingRevision')
  return Object.freeze({
    decision: actual.recorded || invalid.length || identity ? 'mismatch' : revision ? 'stale' : 'drift',
    differences: Object.freeze(differences)
  })
}

export interface DeliveryRevision {
  readonly head: string
  readonly tree: string
  readonly base: string
}

export interface TestEnvironment {
  readonly platform: string
  readonly node: string
  readonly arch: string
  /** Includes all execution-affecting settings, not just the host OS. */
  readonly fingerprint: string
}

export interface DeliveryIdentity {
  readonly projectId: string
  readonly taskId: string
  readonly taskRevision: number
  readonly runId: string
}

export interface ExecutedTestReceipt extends DeliveryIdentity {
  readonly revision: DeliveryRevision
  readonly command: string
  readonly acceptanceHash: string
  readonly dependencyHash: string
  readonly environment: TestEnvironment
  readonly kind: 'machine' | 'manual'
  readonly outcome: 'passed' | 'failed' | 'error'
  readonly exitCode: number | null
  readonly sequence: number
  readonly receiptId: string
  readonly evidenceHash: string
  /** Independent digest of the located original receipt, supplied by the service. */
  readonly verifiedEvidenceHash: string
}

export interface RequiredTests {
  readonly revision: DeliveryRevision
  readonly acceptanceHash: string
  readonly dependencyHash: string
  readonly environment: TestEnvironment
  readonly commands: readonly string[]
  /** All relevant receipts, including newer failures. Never supply only a green result. */
  readonly attempts: readonly ExecutedTestReceipt[]
}

export interface ChangedDeliveryFile {
  readonly path: string
  readonly previousPath?: string | null
  readonly status: string
  /** Derived from Git object kinds/modes and numstat; not Worker annotations. */
  readonly kind: 'text' | 'binary' | 'special' | 'mode_change' | 'unknown'
  readonly added: number | null
  readonly removed: number | null
}

export interface FastScope {
  readonly maxFiles?: number
  readonly maxChangedLines?: number
  /** Exact paths or repository-relative directory prefixes with a trailing slash. */
  readonly allowedPaths?: readonly string[]
  readonly protectedPaths?: readonly string[]
}

export interface FastGateFacts {
  readonly policy: PolicySnapshot
  readonly identity: DeliveryIdentity
  readonly worker: {
    readonly kind: string
    readonly isolation: string
    readonly independentlyOwned: boolean
    readonly writable: boolean
    readonly derived: boolean
  }
  readonly changedFiles: readonly ChangedDeliveryFile[]
  readonly fileCount: number
  readonly filesTruncated: boolean
  readonly scope?: FastScope
  readonly tests: RequiredTests
  readonly git: GitRouteFacts
  /** Project-service confirmation policy only; never a native harness's auto_review. */
  readonly projectConfirmation: 'satisfied' | 'not_required' | 'pending'
}

type GateReasonCode =
  | 'policy_unverified' | 'not_ordinary_isolated_worker' | 'change_inventory_unverified'
  | 'scope_config_invalid' | 'invalid_path' | 'protected_path' | 'unclassified_path' | 'project_scope_excluded'
  | 'unclassified_change' | 'change_volume_exceeded' | 'evidence_missing' | 'evidence_stale' | 'evidence_failed'
  | 'git_check_blocked' | 'git_risk_review'

export interface GateReason {
  readonly code: GateReasonCode
  readonly path?: string
  readonly rule?: string
  readonly fields?: readonly string[]
}

export interface FastGateDecision {
  readonly status: 'not_applicable' | 'eligible' | 'awaiting_confirmation' | 'escalated'
  /** Eligibility to omit independent LLM review, not authorization to write a Git ref. */
  readonly allowFast: boolean
  readonly mode: DeliveryMode
  readonly policy: PolicySnapshot
  readonly reasons: readonly GateReason[]
  readonly evidenceReceiptIds: readonly string[]
  readonly supervisorBrief: string
}

const MAX_FAST_FILES = 8
const MAX_FAST_CHANGED_LINES = 250

/** Use conservative Windows semantics even when evaluating on another host. */
function repoPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 1024 ||
      /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069:*?"<>|]/u.test(raw)) return null
  const components = raw.replace(/\\/g, '/').split('/')
  if (components.some(part => !part || part === '.' || part === '..' || /^\s|[.\s]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) return null
  return components.map(part => part.normalize('NFC')).join('/')
}

// Protect both the case-folded path and a word-boundary view. Scope and identity still
// use the case-folded Git spelling, not the classifier's synthetic separators.
function pathWords(path: string): string {
  return path
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1-$2')
    .replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, '$1-$2')
    .toLowerCase()
}

const hardPathRules: readonly (readonly [string, RegExp])[] = [
  ['authority', /(?:^|[\/_.-])(?:auth(?:entication|ori[sz]ation)?|credentials?|permissions?|secrets?|tokens?|ownership|supervisor[^/]*|transition-control)(?:[\/_.-]|$)/u],
  ['git_rules', /(?:^|[\/_.-])(?:git|work[-_.]?trees?|merge|checkout|publish|pre-commit|post-commit|hooks?)(?:[\/_.-]|$)|^src\/(?:git[^/]*|workflow-git|isolation-policy|worktree-[^/]+)\./u],
  ['approval_state_schema', /(?:^|[\/_.-])(?:approvals?|schema|migrations?|core|store|run-transitions|workflow-runner|assurance|delivery-policy)(?:[\/_.-]|$)/u],
  ['desktop_ipc', /(?:^|[\/_.-])ipc(?:[\/_.-]|$)|^(?:desktop\/(?:main|preload|bridge|ipc)|src\/(?:transport|server)\b)/u]
]
function hardPathRule(path: string, variants: readonly string[]) {
  return hardPathRules.find(([, rule]) => rule.test(path) || variants.some(words => rule.test(words)))
}

/** Complete, unquoted Git path inventory; renames must supply both sides.
 * Unlike fast eligibility, mandatory review also applies to standard Runs. */
export function publicationPathsRequireReview(paths: readonly string[]): boolean {
  let required = false
  for (const raw of paths) {
    const path = repoPath(raw)
    if (!path || path.includes('\uFFFD')) throw Error('无法核实发布变更路径，拒绝发布')
    if (hardPathRule(path.toLowerCase(), [pathWords(path)])) required = true
  }
  return required
}

// A generic utilities directory is not a positive low-risk classification.
const systemScope = /^(?:docs\/.+\.(?:md|rst|txt)|desktop\/(?:styles\/)?[^/]+\.css|src\/utils\/format[-_]?date\.(?:ts|js|mjs))$/u

function scopeRules(values: readonly string[] | undefined): {valid: boolean; patterns: string[]} {
  if (values === undefined) return {valid: true, patterns: []}
  if (!Array.isArray(values)) return {valid: false, patterns: []}
  const patterns: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') return {valid: false, patterns: []}
    const prefix = value.endsWith('/') || value.endsWith('\\')
    const normalized = repoPath(prefix ? value.slice(0, -1) : value)
    if (!normalized) return {valid: false, patterns: []}
    patterns.push(normalized.toLowerCase() + (prefix ? '/' : ''))
  }
  return {valid: true, patterns}
}
const matchesScope = (path: string, pattern: string): boolean =>
  pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern

function checkChanges(facts: FastGateFacts, reasons: GateReason[]): number | null {
  const files = facts.changedFiles
  if (!Array.isArray(files) || facts.filesTruncated !== false || !count(facts.fileCount) ||
      facts.fileCount !== files.length || !files.length) {
    reasons.push({code: 'change_inventory_unverified'})
    return null
  }
  const scope = facts.scope
  const allowed = scopeRules(scope?.allowedPaths)
  const protectedPaths = scopeRules(scope?.protectedPaths)
  const limitFiles = scope?.maxFiles ?? MAX_FAST_FILES
  const limitLines = scope?.maxChangedLines ?? MAX_FAST_CHANGED_LINES
  if (!allowed.valid || !protectedPaths.valid || !count(limitFiles) || !count(limitLines)) {
    reasons.push({code: 'scope_config_invalid'})
  }
  let lines = 0
  let validLines = true
  const changedNames = new Set<string>()
  const destinations = new Set<string>()
  for (const [index, file] of files.entries()) {
    const current = repoPath(file?.path)
    const prior = file?.previousPath != null ? repoPath(file.previousPath) : null
    const isRenameOrCopy = typeof file?.status === 'string' && /^[RC]\d{1,3}$/u.test(file.status) && Number(file.status.slice(1)) <= 100
    if (!current || (file.previousPath != null && !prior) || isRenameOrCopy !== (prior !== null)) {
      reasons.push({code: 'invalid_path', path: current?.toLowerCase(), fields: Object.freeze(['changedFiles.' + index])})
    }
    if (current) {
      const key = current.toLowerCase()
      if (destinations.has(key)) reasons.push({code: 'change_inventory_unverified', path: key})
      destinations.add(key)
    }
    const paths = new Map<string, string[]>()
    for (const spelling of [current, prior]) {
      if (!spelling) continue
      const key = spelling.toLowerCase()
      const words = pathWords(spelling)
      const variants = paths.get(key)
      if (variants) variants.push(words)
      else paths.set(key, [words])
    }
    for (const [path, variants] of paths) {
      changedNames.add(path)
      const hard = hardPathRule(path, variants)
      if (hard) reasons.push({code: 'protected_path', path, rule: hard[0]})
      else if (!systemScope.test(path)) {
        reasons.push({code: 'unclassified_path', path, rule: 'system_allowlist'})
      } else if (protectedPaths.patterns.some(rule => matchesScope(path, rule))) {
        reasons.push({code: 'protected_path', path, rule: 'project_protected_path'})
      } else if (scope?.allowedPaths !== undefined && !allowed.patterns.some(rule => matchesScope(path, rule))) {
        reasons.push({code: 'project_scope_excluded', path, rule: 'project_allowlist'})
      }
    }
    if (file?.kind !== 'text' || !(isRenameOrCopy || /^[AMD]$/u.test(file?.status ?? '')) ||
        !count(file?.added) || !count(file?.removed)) {
      reasons.push({code: 'unclassified_change', path: current?.toLowerCase()})
      validLines = false
    } else lines += file.added + file.removed
  }
  if (Math.max(files.length, changedNames.size) > Math.min(limitFiles, MAX_FAST_FILES) ||
      lines > Math.min(limitLines, MAX_FAST_CHANGED_LINES)) {
    reasons.push({code: 'change_volume_exceeded'})
  }
  return validLines && count(lines) ? lines : null
}

const environmentFields = ['platform', 'node', 'arch', 'fingerprint'] as const
const revisionFields = ['head', 'tree', 'base'] as const
const testIdentityFields = ['projectId', 'taskId', 'taskRevision', 'runId'] as const

function checkTests(input: FastGateFacts, reasons: GateReason[]): string[] {
  const {tests, identity} = input
  const invalidFields: string[] = []
  for (const field of revisionFields) if (!objectId(tests?.revision?.[field])) invalidFields.push('revision.' + field)
  for (const field of ['acceptanceHash', 'dependencyHash'] as const) if (!digest(tests?.[field])) invalidFields.push(field)
  for (const field of environmentFields) {
    const value = tests?.environment?.[field]
    if (!(field === 'fingerprint' ? digest(value) : textValue(value))) invalidFields.push('environment.' + field)
  }
  if (invalidFields.length) {
    reasons.push({code: 'evidence_stale', fields: Object.freeze(invalidFields)})
    return []
  }
  if (!Array.isArray(tests.commands) || !tests.commands.length || !tests.commands.every(textValue) ||
      new Set(tests.commands).size !== tests.commands.length || !Array.isArray(tests.attempts) || !tests.attempts.length) {
    reasons.push({code: 'evidence_missing'})
    return []
  }
  const matched: string[] = []
  for (const command of tests.commands) {
    const attempts = tests.attempts.filter(attempt => attempt?.command === command)
    if (!attempts.length) {
      reasons.push({code: 'evidence_stale', fields: Object.freeze(['command'])})
      continue
    }
    if (attempts.some(attempt => !count(attempt.sequence) || attempt.sequence < 1) ||
        new Set(attempts.map(attempt => attempt.sequence)).size !== attempts.length) {
      reasons.push({code: 'evidence_stale', fields: Object.freeze(['sequence'])})
      continue
    }
    const latest = attempts.reduce((best, entry) => entry.sequence > best.sequence ? entry : best)
    const fields: string[] = []
    for (const field of testIdentityFields) if (latest[field] !== identity?.[field]) fields.push(field)
    for (const field of revisionFields) if (latest.revision?.[field] !== tests.revision[field]) fields.push('revision.' + field)
    for (const field of ['acceptanceHash', 'dependencyHash'] as const) {
      if (latest[field] !== tests[field]) fields.push(field)
    }
    for (const field of environmentFields) {
      if (latest.environment?.[field] !== tests.environment[field]) fields.push('environment.' + field)
    }
    if (latest.kind !== 'machine') fields.push('kind')
    if (!textValue(latest.receiptId)) fields.push('receiptId')
    if (!digest(latest.evidenceHash) || latest.evidenceHash !== latest.verifiedEvidenceHash) fields.push('evidenceHash')
    if (fields.length) reasons.push({code: 'evidence_stale', fields: Object.freeze(fields)})
    else if (latest.exitCode !== 0 || latest.outcome !== 'passed') reasons.push({code: 'evidence_failed', fields: Object.freeze(['exitCode', 'outcome'])})
    else if (matched.includes(latest.receiptId)) reasons.push({code: 'evidence_stale', fields: Object.freeze(['receiptId'])})
    else matched.push(latest.receiptId)
  }
  return matched
}

/** Evaluate frozen intention against actual same-version delivery facts, without changing the frozen Run. */
export function evaluateFastModeGate(input: FastGateFacts): FastGateDecision {
  const reasons: GateReason[] = []
  const identity = input.identity
  const validPolicy = isSnapshot(input.policy)
  let policy = validPolicy ? input.policy : resolveEffectiveDeliveryPolicy({
    projectDefault: input.policy?.mode === 'strict' ? 'strict' : 'standard'
  })
  const applicable = validPolicy && !policy.blocked && policy.mode === 'fast'
  let lines: number | null = null
  let receiptIds: string[] = []
  let git: GitRouteDecision | undefined
  if (!validPolicy) reasons.push({code: 'policy_unverified'})
  if (applicable) {
    if (!textValue(identity?.projectId) || !textValue(identity?.taskId) ||
        !textValue(identity?.runId) || !count(identity?.taskRevision)) reasons.push({code: 'policy_unverified'})
    const worker = input.worker
    if (worker?.kind !== 'worker' || worker.isolation !== 'worktree' || worker.independentlyOwned !== true ||
        worker.writable !== true || worker.derived !== false) {
      reasons.push({code: 'not_ordinary_isolated_worker'})
    }
    lines = checkChanges(input, reasons)
    receiptIds = checkTests(input, reasons)
    git = input.git && evaluateGitIntegrationRoute(input.git)
    const gitFields: string[] = git ? [...git.blockers] : ['git']
    if (input.git?.mode !== policy.mode) gitFields.push('mode')
    if (input.git?.sourceTree !== input.tests?.revision?.tree) gitFields.push('revision.tree')
    if (input.git?.mergeBase !== input.tests?.revision?.base) gitFields.push('revision.base')
    if (!git || gitFields.length) {
      reasons.push({code: 'git_check_blocked', fields: Object.freeze(gitFields)})
    } else if (git.route === 'git_agent') {
      reasons.push({code: 'git_risk_review', fields: git.triggers})
    }
  }
  const needsConfirmation = input.projectConfirmation !== 'satisfied' && input.projectConfirmation !== 'not_required'
  const status = reasons.length ? 'escalated' : !applicable ? 'not_applicable' :
    needsConfirmation ? 'awaiting_confirmation' : 'eligible'
  if (status === 'escalated') {
    const floor = reasons.some(reason => reason.code === 'protected_path') ? 'strict' : 'standard'
    policy = snapshot(policy.requestedMode, stronger(policy.mode, floor), 'escalated', policy.projectPolicyRevision,
      [...new Set([...policy.escalationReasons, ...reasons.map(reason => reason.code)])])
  } else if (!policy.blocked) {
    policy = snapshot(policy.requestedMode, policy.mode, policy.source, policy.projectPolicyRevision, policy.escalationReasons)
  }
  // Brief only contains program-generated diagnostics/counts, no diff, raw command, receipt, or credential text.
  const gitState = reasons.some(reason => reason.code === 'git_check_blocked') ? 'blocked' : git?.route ?? 'not_checked'
  const abbreviated = (value: unknown): string => objectId(value) ? value.slice(0, 12) : '未知'
  const brief = [
    '交付模式：' + policy.requestedMode + ' → ' + policy.mode + '；' + status,
    '工单修订：' + (count(identity?.taskRevision) ? identity.taskRevision : '未知'),
    '独立可写普通 Worker：' + (!applicable ? '未检查' : reasons.some(reason => reason.code === 'not_ordinary_isolated_worker') ? '否' : '是'),
    '变更：' + (count(input.fileCount) ? input.fileCount : '未知') + ' 文件；' + (lines ?? '未知') + ' 行',
    '同版机器实测：' + receiptIds.length + ' 项匹配',
    '程序化 Git 检查：' + gitState + (applicable ? '；源树 ' + abbreviated(input.git?.sourceTree) +
      '；目标 ' + abbreviated(input.git?.observedTargetHead) : ''),
    '独立质量审查：' + policy.steps.llmCodeReview + '；项目确认：' + (needsConfirmation ? '待确认' : '已满足策略'),
    '下一步：' + (reasons.length ? [...new Set(reasons.map(reason => reason.code))].join('、') :
      status === 'eligible' ? '按项目服务的同版授权流程处理' : status === 'awaiting_confirmation' ? '等待项目确认' : '沿用既有交付策略')
  ].join('\n')
  return Object.freeze({
    status, allowFast: status === 'eligible', mode: policy.mode, policy,
    reasons: Object.freeze(reasons.map(reason => Object.freeze(reason))),
    evidenceReceiptIds: Object.freeze(receiptIds), supervisorBrief: brief
  })
}
