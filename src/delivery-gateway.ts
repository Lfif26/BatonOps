import {createHash} from 'node:crypto'
import path from 'node:path'
import {
  evaluateFastModeGate, evaluateGitIntegrationRoute, resolveEffectiveDeliveryPolicy,
  validateConditionalMergeGrant, type DeliveryMode, type FastGateFacts, type GitRouteFacts,
  type GrantFingerprint, type PolicySnapshot, type RequiredTests,
} from './delivery-policy.ts'
import {collectTrustedVerificationEvidence, type TrustedVerificationInput} from './quality-preflight.ts'
import {assertRoleReviews, RoleReviewBlockedError, type AssuranceRoleId} from './assurance.ts'
import type {PublishRequest} from './publish-orchestrator.ts'
import {runtimePolicy} from './runtime-policy.ts'
import {readTaskWorkflow} from './task-management.ts'
import type {Store} from './store.ts'

/**
 * Project-service API, not transport input. The service supplies current Git facts
 * from a frozen source and fresh preflight, and obtains authority independently
 * of Worker/native approvals. The same API is used for all delivery entry points.
 *
 * Return values never dispatch a model or write Git. Send the exact publishRequest
 * to PublishOrchestrator, which owns locking, final binding checks, semantic
 * merged-tree evidence, Git CAS and recovery. Recheck authorization at the
 * orchestrator's trusted readBinding boundary, not by caching "authorized".
 */
export interface DeliveryCandidate extends PublishRequest {
  readonly projectId: string
  /** Current service policy revision; earlier Runs can still retain a frozen mode/role plan. */
  readonly policyRevision: number
}

export interface DeliveryPublishFingerprint extends DeliveryCandidate {
  readonly mode: DeliveryMode
  readonly mergedTree: string
}

export interface ConditionalMergeGrant {
  readonly issuer: 'project_human' | 'project_supervisor'
  readonly fingerprint: DeliveryPublishFingerprint
}

export interface DeliveryRoleHistory {
  /** Absent = legacy plans; explicit [] = a frozen role-free plan, not missing metadata. */
  readonly frozenRoles?: readonly AssuranceRoleId[]
  readonly existingRoles?: readonly AssuranceRoleId[]
  readonly inRework?: boolean
  /** Compatibility for an already-started legacy integrate plan. */
  readonly legacyIntegrate?: boolean
}

type Route = 'read_only' | 'blocked' | 'fast_ready' | 'programmatic_merge' | 'git_agent'

export function deriveRequiredWorkflowRoles(input: DeliveryRoleHistory & {
  readonly policy: PolicySnapshot
  readonly route: Route
}) {
  const plan = input.frozenRoles === undefined ? 'legacy' : 'frozen'
  const roles: AssuranceRoleId[] = []
  // These routes never create new role work. In particular, don't use a
  // role-free blocked/read-only result as proof of permission to publish.
  if (input.route !== 'blocked' && input.route !== 'read_only') {
    const known = [...(input.frozenRoles ?? []), ...(input.existingRoles ?? [])]
    if (input.policy.mode !== 'fast' || input.route !== 'fast_ready' ||
        input.inRework || input.legacyIntegrate || known.length) roles.push('review')
    if (known.includes('git') || input.route === 'git_agent' ||
        input.legacyIntegrate) roles.push('git')
  }
  return {plan, requiredRoles: Object.freeze(roles)} as const
}

type VerificationSource = Omit<TrustedVerificationInput, 'store' | 'identity' | 'revision'>
export interface DeliveryReadinessInput {
  readonly store: Store
  /** Observability only; never used to relax a gate on any entry point. */
  readonly entrypoint?: 'automatic' | 'manual' | 'cli' | 'recovery'
  readonly current: DeliveryCandidate
  readonly policy?: PolicySnapshot | null
  readonly history?: DeliveryRoleHistory
  readonly worker: FastGateFacts['worker'] & {readonly permissionMode?: string}
  readonly changedFiles: FastGateFacts['changedFiles']
  readonly fileCount: number
  readonly filesTruncated: boolean
  readonly scope?: FastGateFacts['scope']
  readonly git?: Omit<GitRouteFacts, 'mode'> & {readonly observedTargetBranch: string}
  readonly verification?: VerificationSource
  readonly strict?: {
    readonly majorChange: boolean
    readonly keyMilestone: boolean
    /** Only the trusted service's same-fingerprint independent audit, not a Worker claim. */
    readonly passedAudit?: DeliveryPublishFingerprint
  }
}

type ReadinessReason = 'evidence_stale' | 'fast_escalated' | 'git_blocked' | 'invalid_candidate' |
  'invalid_history' | 'read_only_has_changes' | 'worker_ineligible'

const oid = (v: unknown): v is string => typeof v === 'string' &&
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v) && !/^0+$/.test(v)
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const id = (v: unknown): v is string => typeof v === 'string' && v.trim() === v &&
  v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v)
const branch = (v: unknown): v is string => id(v) && v !== 'HEAD' && !v.startsWith('-') &&
  !v.startsWith('refs/') && !v.includes('..') && !v.includes('@{') && !v.endsWith('.') &&
  !/[\x00-\x20\x7f~^:?*\[\\]/.test(v) && !v.split('/').some(part =>
    !part || part.startsWith('.') || part.toLowerCase().endsWith('.lock'))
const modeValue = (v: unknown): v is DeliveryMode => v === 'fast' || v === 'standard' || v === 'strict'
const validCandidate = (v: DeliveryCandidate) => !!v &&
  [v.projectId, v.taskId, v.runId, v.requestId].every(id) &&
  [v.taskRevision, v.bindingRevision, v.policyRevision].every(integer) &&
  [v.sourceHead, v.sourceTree, v.base, v.expectedTargetHead].every(oid) && branch(v.targetBranch)
const validFingerprint = (v: DeliveryPublishFingerprint) =>
  validCandidate(v) && modeValue(v.mode) && oid(v.mergedTree)

const toGrant = (c: DeliveryCandidate): GrantFingerprint => ({
  projectId: c.projectId, taskId: c.taskId, taskRevision: c.taskRevision, runId: c.runId,
  sourceHead: c.sourceHead, sourceTree: c.sourceTree, base: c.base, targetBranch: c.targetBranch,
  targetHead: c.expectedTargetHead, bindingRevision: c.bindingRevision, requestId: c.requestId,
})

function sameAuthorityVersion(a: DeliveryPublishFingerprint, b: DeliveryPublishFingerprint): boolean {
  return validFingerprint(a) && validFingerprint(b) &&
    a.policyRevision === b.policyRevision && a.mode === b.mode && a.mergedTree === b.mergedTree &&
    validateConditionalMergeGrant(toGrant(a), {current: toGrant(b)}).decision === 'valid'
}

function validHistory(history: DeliveryRoleHistory) {
  return [history.frozenRoles, history.existingRoles].every(roles => roles === undefined ||
    (Array.isArray(roles) && roles.every(role => role === 'review' || role === 'git'))) &&
    [history.inRework, history.legacyIntegrate].every(v => v === undefined || typeof v === 'boolean')
}

function readiness(input: DeliveryReadinessInput, policy: PolicySnapshot, route: Route, reason?: ReadinessReason,
  git?: ReturnType<typeof evaluateGitIntegrationRoute>, fast?: ReturnType<typeof evaluateFastModeGate>) {
  return Object.freeze({
    ...deriveRequiredWorkflowRoles({...input.history, policy, route}),
    mode: policy.mode, route, reason: reason ?? null,
    triggers: git?.triggers ?? Object.freeze([]),
    blockers: git?.blockers ?? Object.freeze([]),
    invokeGitAgent: route === 'git_agent',
    supervisorBrief: route === 'fast_ready' ? fast?.supervisorBrief ?? null : null,
    evidenceReceiptIds: route === 'fast_ready' ? fast?.evidenceReceiptIds ?? [] : [],
    requiresHumanConfirmation: policy.mode === 'strict' && input.strict?.majorChange !== false,
    requiresIndependentAudit: policy.mode === 'strict' && input.strict?.keyMilestone !== false,
  })
}

/**
 * Decides workflow/routing only. "evidence_stale" is surfaced even though the
 * resulting route is the conservative standard/strict chain, not a new lane.
 */
export async function evaluateDeliveryReadiness(input: DeliveryReadinessInput) {
  const {current, worker, changedFiles, fileCount, filesTruncated, verification, scope} = input
  const history = input.history ?? {}
  const policy = resolveEffectiveDeliveryPolicy({projectPolicyRevision: current?.policyRevision,
    existingFlow: {frozenPolicy: input.policy ?? undefined,
      hasRoleSteps: Boolean(history.frozenRoles?.length || history.existingRoles?.length || history.legacyIntegrate),
      inRework: history.inRework}})
  if (!validHistory(history)) return readiness(input, policy, 'blocked', 'invalid_history')
  const readOnly = worker?.permissionMode === 'read-only' || worker?.isolation === 'shared-readonly'
  if (readOnly) {
    return filesTruncated === false && fileCount === 0 && Array.isArray(changedFiles) && changedFiles.length === 0
      ? readiness(input, policy, 'read_only')
      : readiness(input, policy, 'blocked', 'read_only_has_changes')
  }
  if (!worker || worker.kind !== 'worker' || worker.writable !== true || worker.isolation !== 'worktree' ||
      worker.independentlyOwned !== true) return readiness(input, policy, 'blocked', 'worker_ineligible')
  if (!validCandidate(current)) return readiness(input, policy, 'blocked', 'invalid_candidate')

  const git = input.git
  if (!git || git.observedTargetBranch !== current.targetBranch || git.expectedTargetHead !== current.expectedTargetHead ||
      git.sourceTree !== current.sourceTree || git.mergeBase !== current.base) {
    return readiness(input, policy, 'blocked', 'git_blocked')
  }
  let route = evaluateGitIntegrationRoute({...git, mode: policy.mode})
  if (route.route === 'blocked') return readiness(input, policy, 'blocked', 'git_blocked', route)
  if (policy.mode !== 'fast') return readiness(input, policy, route.route, undefined, route)

  const identity = {projectId: current.projectId, taskId: current.taskId, taskRevision: current.taskRevision,
    runId: current.runId}
  const revision = {head: current.sourceHead, tree: current.sourceTree, base: current.base}
  let tests: RequiredTests = {revision, commands: [], attempts: [], environment: {platform: '', node: '', arch: '', fingerprint: ''},
    acceptanceHash: '', dependencyHash: ''}
  try {
    if (verification && !input.store.db.isTransaction) {
      // The collector re-hashes original receipts and does not initialize or mutate the store.
      const collected = await collectTrustedVerificationEvidence({...verification, store: input.store, identity, revision})
      tests = collected.tests
    }
  } catch {
    // Unsafe/missing dependency files or unavailable receipt store are not proof.
  }
  const fast = evaluateFastModeGate({policy, identity, worker, changedFiles, fileCount, filesTruncated, scope, tests,
    git: {...git, mode: policy.mode}, projectConfirmation: 'pending'})
  // A text-clean merge of untested target changes is not same-tree verification.
  if (fast.status === 'awaiting_confirmation' && git.mergedTree === current.sourceTree) {
    return readiness(input, policy, 'fast_ready', undefined, route, fast)
  }
  const stale = fast.reasons.some(reason => /^evidence_/.test(reason.code)) ||
    (git.mergeTree === 'clean' && git.mergedTree !== current.sourceTree)
  const protectedPath = fast.reasons.some(reason => reason.code === 'protected_path')
  const fallback = fast.mode === 'fast'
    ? resolveEffectiveDeliveryPolicy({taskOverride: 'standard', projectPolicyRevision: policy.projectPolicyRevision})
    : fast.policy
  route = evaluateGitIntegrationRoute({...git, mode: fallback.mode, protectedChanges: git.protectedChanges || protectedPath})
  return readiness(input, fallback, route.route, stale ? 'evidence_stale' : 'fast_escalated', route)
}

const key = (requestId: string) => 'delivery.gateway.grant.' + createHash('sha256').update(requestId).digest('hex')
const hasJournal = (store: Store) => Boolean(store.db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='publish_requests'").get())

function journalRequest(store: Store, requestId: string) {
  return hasJournal(store) ? store.db.prepare('SELECT requestId FROM publish_requests WHERE requestId=?').get(requestId) : null
}

/**
 * Call only from the authenticated project-service approval path. The callback
 * is supplied by that service, not by a caller, and must check current human
 * or supervisor authority for the exact immutable fingerprint synchronously.
 * A request ID cannot be rebound, even across process restarts or before Git.
 */
export function recordConditionalMergeGrant(store: Store, fingerprint: DeliveryPublishFingerprint,
  verifyAuthority: (fingerprint: Readonly<DeliveryPublishFingerprint>) => ConditionalMergeGrant['issuer'] | null) {
  if (!validFingerprint(fingerprint)) return false
  const {targetHead: _targetHead, ...withoutTarget} = toGrant(fingerprint)
  const exact = Object.freeze({...withoutTarget, expectedTargetHead: fingerprint.expectedTargetHead,
    policyRevision: fingerprint.policyRevision, mode: fingerprint.mode, mergedTree: fingerprint.mergedTree})
  return store.transaction(() => {
    const issuer = verifyAuthority(exact)
    if (issuer !== 'project_human' && issuer !== 'project_supervisor') return false
    const prior: ConditionalMergeGrant | null = store.get(key(exact.requestId))
    if (prior) return prior.issuer === issuer && sameAuthorityVersion(prior.fingerprint, exact)
    if (journalRequest(store, exact.requestId)) return false // never reinterpret an older journal receipt
    store.set(key(exact.requestId), {issuer, fingerprint: exact} satisfies ConditionalMergeGrant)
    return true
  })
}

function completedReceipt(store: Store, expected: DeliveryPublishFingerprint): string | null | undefined {
  if (!hasJournal(store)) return undefined
  const op = store.db.prepare("SELECT o.* FROM publish_operations o JOIN publish_requests r ON r.operationId=o.operationId "
    + "WHERE r.requestId=? AND o.stage='cleaned'").get(expected.requestId)
  if (!op) return undefined
  if (!id(op.operationId) || typeof op.gitProof !== 'string') return null
  try {
    if (JSON.parse(op.gitProof)?.mergedTree !== expected.mergedTree) return null
  } catch { return null }
  const observed = {...op, requestId: expected.requestId} as unknown as DeliveryCandidate
  const match = validateConditionalMergeGrant(toGrant(expected), {current: toGrant(expected),
    recorded: {fingerprint: toGrant(observed), receiptId: op.operationId}})
  return match.decision === 'replay' ? match.receiptId : null
}

const deny = (reason: string) => ({decision: 'denied', reason} as const)

/** Re-derive validated facts. Neither a preview decision nor a client-supplied role list is authority. */
export async function authorizeDeliveryPublish(input: DeliveryReadinessInput & {readonly request: DeliveryPublishFingerprint}) {
  const request = {...input.request}
  const {store, ...facts} = input
  if (!validFingerprint(request) || store.db.isTransaction) return deny('invalid_request')
  const grant: ConditionalMergeGrant | null = store.get(key(request.requestId))
  if (!grant || (grant.issuer !== 'project_human' && grant.issuer !== 'project_supervisor')) return deny('grant_required')
  if (!sameAuthorityVersion(grant.fingerprint, request)) return deny('request_mismatch')
  // Returning a proved old receipt is intentionally not a fresh write permission.
  if (!id(input.current?.projectId) || input.current.projectId !== request.projectId) return deny('project_mismatch')
  const receiptId = completedReceipt(store, request)
  if (receiptId === null) return deny('receipt_mismatch')
  if (receiptId) return {decision: 'replay', receiptId} as const
  const bound = {...structuredClone(facts), store}
  const decision = await evaluateDeliveryReadiness(bound)
  if (decision.route === 'blocked' || decision.route === 'read_only') return deny(decision.reason ?? 'read_only')
  const current = {...bound.current, mode: decision.mode, mergedTree: bound.git?.mergedTree ?? ''}
  if (!sameAuthorityVersion(request, current)) return deny(decision.reason ?? 'authorization_stale')
  if (decision.triggers.some(trigger =>
    trigger === 'merge_conflict' || trigger === 'target_head_drift' || trigger === 'multiple_targets')) {
    return deny('git_replan_required')
  }
  if (decision.mode === 'strict') {
    if (typeof bound.strict?.majorChange !== 'boolean' || typeof bound.strict.keyMilestone !== 'boolean') {
      return deny('strict_controls_unverified')
    }
    if (decision.requiresHumanConfirmation && grant.issuer !== 'project_human') return deny('human_confirmation_required')
    if (decision.requiresIndependentAudit &&
        (!bound.strict.passedAudit || !sameAuthorityVersion(bound.strict.passedAudit, current))) return deny('audit_required')
  }
  const task = store.db.prepare('SELECT status,revision,kind,acceptance,workflow FROM tasks WHERE id=?').get(current.taskId)
  const latest = store.db.prepare('SELECT id,status,isolation,cwd,profile,deliveryPolicy FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(current.taskId)
  if (task?.status !== 'review' || task.kind !== 'worker' || task.revision !== current.taskRevision ||
      latest?.id !== current.runId || latest.status !== 'succeeded' || latest.isolation === 'shared-readonly' ||
      JSON.parse(String(latest.profile)).permissionMode === 'read-only' || store.get('permissionMode') === 'read-only' ||
      runtimePolicy(store).revision !== current.policyRevision) return deny('authorization_stale')
  const persistedRoles = readTaskWorkflow(task.workflow).map(step => step.moduleId)
  if (persistedRoles.some(role => (role === 'review' || role === 'git') && !decision.requiredRoles.includes(role))) {
    return deny('role_reviews_required')
  }
  const frozen = latest.deliveryPolicy ? JSON.parse(String(latest.deliveryPolicy)) : null
  if (frozen?.mode === 'strict' && decision.mode !== 'strict') return deny('authorization_stale')
  if (decision.mode === 'fast') {
    const cwdKey = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
    if (frozen?.mode !== 'fast' || !bound.verification || task.acceptance !== bound.verification.acceptance ||
        typeof latest.cwd !== 'string' || !path.isAbsolute(latest.cwd) || !path.isAbsolute(bound.verification.cwd) ||
        cwdKey(latest.cwd) !== cwdKey(bound.verification.cwd) ||
        store.hasDeliveryFlowHistory(current.taskId)) return deny('authorization_stale')
  }
  if (decision.requiredRoles.length) {
    try {
      const reviews = assertRoleReviews(store, {requiredRoles: [...decision.requiredRoles],
        taskId: current.taskId, runId: current.runId, targetHead: current.expectedTargetHead,
        revision: current.sourceHead + '/' + current.sourceTree})
      if (reviews.roles.some(entry => entry.review.base !== current.base)) return deny('role_reviews_required')
    } catch (error) {
      if (!(error instanceof RoleReviewBlockedError)) throw error
      return deny('role_reviews_required')
    }
  }
  const {requestId, taskId, taskRevision, runId, sourceHead, sourceTree, base, targetBranch, expectedTargetHead, bindingRevision} = current
  const publishRequest: PublishRequest = {requestId, taskId, taskRevision, runId, sourceHead, sourceTree, base,
    targetBranch, expectedTargetHead, bindingRevision}
  return {decision: 'authorized', publishRequest: Object.freeze(publishRequest)} as const
}
