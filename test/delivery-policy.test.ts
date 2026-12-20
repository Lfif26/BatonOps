import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DELIVERY_POLICY_VERSION, publicationPathsRequireReview, evaluateFastModeGate, evaluateGitIntegrationRoute, resolveEffectiveDeliveryPolicy,
  validateConditionalMergeGrant, type ChangedDeliveryFile, type DeliveryMode, type ExecutedTestReceipt,
  type FastGateFacts, type GitRouteFacts, type GrantFingerprint, type RequiredTests
} from '../src/delivery-policy.ts'

const head = 'a'.repeat(40)
const tree = 'b'.repeat(40)
const base = 'c'.repeat(40)
const target = 'd'.repeat(40)
const merged = 'e'.repeat(40)
const other = 'f'.repeat(40)
const acceptanceHash = '1'.repeat(64)
const dependencyHash = '2'.repeat(64)
const evidenceHash = '3'.repeat(64)
const command = 'node --test test/example.test.ts'
const environment = {platform: 'win32', node: '22.23.2', arch: 'x64', fingerprint: '4'.repeat(64)}
const identity = {projectId: 'test-project', taskId: 'task-1', taskRevision: 5, runId: 'run-2'}
const revision = {head, tree, base}

function receipt(overrides: Partial<ExecutedTestReceipt> = {}): ExecutedTestReceipt {
  return {
    ...identity, revision, command, acceptanceHash, dependencyHash, environment,
    kind: 'machine', outcome: 'passed', exitCode: 0, sequence: 14,
    receiptId: 'test-receipt-1', evidenceHash, verifiedEvidenceHash: evidenceHash, ...overrides
  }
}

function gitFacts(overrides: Partial<GitRouteFacts> = {}): GitRouteFacts {
  return {
    mode: 'fast', targetCount: 1, targetIdentityVerified: true, targetWorktreeClean: true,
    sourceTree: tree, deliveryTree: tree, expectedTargetHead: target, observedTargetHead: target,
    mergeBase: base, mergeTree: 'clean', mergedTree: merged, unsettledPublication: false,
    protectedChanges: false, complexDependencies: false, supervisorRequested: false, ...overrides
  }
}

function changed(path = 'docs/design/overview.md', overrides: Partial<ChangedDeliveryFile> = {}): ChangedDeliveryFile {
  return {path, status: 'M', kind: 'text', added: 12, removed: 3, ...overrides}
}

function gate(overrides: Partial<FastGateFacts> = {}): FastGateFacts {
  return {
    policy: resolveEffectiveDeliveryPolicy({projectDefault: 'fast'}),
    identity,
    worker: {kind: 'worker', isolation: 'worktree', independentlyOwned: true, writable: true, derived: false},
    changedFiles: [changed()], fileCount: 1, filesTruncated: false,
    tests: {revision, acceptanceHash, dependencyHash, environment, commands: [command], attempts: [receipt()]},
    git: gitFacts(), projectConfirmation: 'satisfied', ...overrides
  }
}

function grant(): GrantFingerprint {
  return {
    ...identity, sourceHead: head, sourceTree: tree, base, targetBranch: 'main', targetHead: target,
    bindingRevision: 9, requestId: 'request-3'
  }
}

test('default/override and the exact eight-step delivery matrix', () => {
  assert.equal(DELIVERY_POLICY_VERSION, 1)
  const standard = resolveEffectiveDeliveryPolicy()
  assert.equal(standard.source, 'project_default')
  assert.equal(standard.mode, 'standard')
  const common = {
    isolatedWorktree: 'required', workerDev: true, targetedTests: 'required', programmaticGitCheck: 'required'
  }
  assert.deepEqual(standard.steps, {
    ...common, llmCodeReview: 'required', gitAgent: 'risk_triggered', humanConfirmation: 'by_policy', astraAudit: 'on_demand'
  })
  const fast = resolveEffectiveDeliveryPolicy({projectDefault: 'fast', taskOverride: 'fast', projectPolicyRevision: 7})
  assert.equal(fast.source, 'task_override')
  assert.equal(fast.projectPolicyRevision, 7)
  assert.equal(fast.policyVersion, DELIVERY_POLICY_VERSION)
  assert.deepEqual(fast.steps, {
    ...common, llmCodeReview: 'optional_skip', gitAgent: 'optional_skip', humanConfirmation: 'by_policy', astraAudit: 'none'
  })
  const strict = resolveEffectiveDeliveryPolicy({projectDefault: 'strict'})
  assert.deepEqual(strict.steps, {
    ...common, llmCodeReview: 'required', gitAgent: 'risk_triggered', humanConfirmation: 'required_for_major', astraAudit: 'key_milestones'
  })
  for (const snapshot of [standard, fast, strict]) {
    assert.ok(Object.isFrozen(snapshot))
    assert.ok(Object.isFrozen(snapshot.steps))
    assert.ok(Object.isFrozen(snapshot.escalationReasons))
  }
})

test('active role work or repair keeps the prior stricter policy and its revision', () => {
  const prior = resolveEffectiveDeliveryPolicy({taskOverride: 'strict', projectPolicyRevision: 7})
  for (const existingFlow of [{hasRoleSteps: true, frozenPolicy: prior}, {inRework: true, frozenPolicy: prior}]) {
    const next = resolveEffectiveDeliveryPolicy({taskOverride: 'fast', projectPolicyRevision: 8, existingFlow})
    assert.equal(next.mode, 'strict')
    assert.equal(next.source, 'locked_existing_flow')
    assert.equal(next.projectPolicyRevision, 7)
    assert.deepEqual(next.steps, prior.steps)
  }
  const legacy = resolveEffectiveDeliveryPolicy({taskOverride: 'fast', existingFlow: {hasRoleSteps: true}})
  assert.equal(legacy.mode, 'standard')
  assert.equal(legacy.steps.llmCodeReview, 'required')
  const existingFast = resolveEffectiveDeliveryPolicy({
    taskOverride: 'fast', existingFlow: {inRework: true, frozenPolicy: resolveEffectiveDeliveryPolicy({projectDefault: 'fast'})}
  })
  assert.equal(existingFast.mode, 'standard')
  assert.equal(resolveEffectiveDeliveryPolicy({projectDefault: 'invalid' as DeliveryMode, taskOverride: 'fast'}).mode, 'standard')
})

test('P1-02 R2: the current project/task floor and existing Run obligations are monotone', () => {
  const modes = ['fast', 'standard', 'strict'] as const
  for (const prior of modes) for (const projectDefault of modes) for (const taskOverride of modes) {
    const frozenPolicy = resolveEffectiveDeliveryPolicy({projectDefault: prior, projectPolicyRevision: 1})
    const actual = resolveEffectiveDeliveryPolicy({projectDefault, taskOverride, projectPolicyRevision: 2,
      existingFlow: {frozenPolicy}})
    const expected = modes[Math.max(...[prior, projectDefault, taskOverride].map(mode => modes.indexOf(mode)))]
    assert.equal(actual.mode, expected)
    assert.equal(actual.projectPolicyRevision, prior === expected ? 1 : 2)
    assert.equal(actual.source, 'locked_existing_flow')
    assert.deepEqual(actual.steps, resolveEffectiveDeliveryPolicy({projectDefault: expected}).steps)
    assert.equal(frozenPolicy.mode, prior)
  }
})

test('DG-FAST: consuming a frozen policy does not invent a new project floor', () => {
  const frozenPolicy = resolveEffectiveDeliveryPolicy({projectDefault: 'fast', projectPolicyRevision: 5})
  const input = {projectPolicyRevision: 6, existingFlow: {frozenPolicy}}
  const consumed = resolveEffectiveDeliveryPolicy(input)
  assert.equal(consumed.mode, 'fast')
  assert.equal(consumed.projectPolicyRevision, 5)
  assert.deepEqual(consumed.steps, frozenPolicy.steps)
  for (const projectDefault of ['standard', 'strict'] as const) {
    const raised = resolveEffectiveDeliveryPolicy({...input, projectDefault})
    assert.equal(raised.mode, projectDefault)
    assert.equal(raised.projectPolicyRevision, 6)
  }
  assert.equal(resolveEffectiveDeliveryPolicy({...input, taskOverride: 'strict'}).mode, 'strict')
  for (const lock of [{inRework: true}, {hasRoleSteps: true}]) {
    assert.equal(resolveEffectiveDeliveryPolicy({...input, existingFlow: {frozenPolicy, ...lock}}).mode, 'standard')
  }
})

test('P1-02 R2: publication uses the fast gate hard rules across the complete inventory', () => {
  assert.equal(publicationPathsRequireReview([]), false)
  assert.equal(publicationPathsRequireReview(['README.md', 'docs/说明.md']), false)
  for (const path of ['SRC/Core.ts', 'src\\core.ts', 'lib/requirePermission.js', 'desktop/bridge.mjs', 'git/hooks/a']) {
    assert.equal(publicationPathsRequireReview(['ordinary.txt', path]), true, path)
  }
  for (const invalid of ['', '../core.ts', 'file\0name', '\uFFFD']) {
    assert.throws(() => publicationPathsRequireReview(['src/core.ts', invalid]), /无法核实/)
  }
})

test('fast admits actual same-version machine evidence and a clean programmatic check', () => {
  const input = gate({
    changedFiles: [
      changed('docs/design/overview.md'), changed('desktop/styles/colors.css'), changed('src/utils/formatDate.ts')
    ],
    fileCount: 3
  })
  const result = evaluateFastModeGate(input)
  assert.equal(result.status, 'eligible')
  assert.equal(result.allowFast, true)
  assert.equal(result.mode, 'fast')
  assert.equal(result.policy.steps.llmCodeReview, 'optional_skip')
  assert.equal(result.policy.steps.programmaticGitCheck, 'required')
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.evidenceReceiptIds, ['test-receipt-1'])
  assert.ok(result.supervisorBrief.split('\n').length <= 8)
  assert.match(result.supervisorBrief, /程序化 Git 检查：programmatic_merge/)
  assert.doesNotMatch(result.supervisorBrief, /overview\.md|--test|test-receipt-1/)
  assert.ok(Object.isFrozen(result.policy.steps))
  assert.equal(input.policy.mode, 'fast')
})

test('fast is held for project confirmation; strict does not revert to standard', () => {
  const pending = evaluateFastModeGate(gate({projectConfirmation: 'pending'}))
  assert.equal(pending.mode, 'fast')
  assert.equal(pending.status, 'awaiting_confirmation')
  assert.equal(pending.allowFast, false)
  assert.equal(evaluateFastModeGate(gate({projectConfirmation: 'not_required'})).allowFast, true)
  const strict = resolveEffectiveDeliveryPolicy({taskOverride: 'strict'})
  const result = evaluateFastModeGate(gate({policy: strict, changedFiles: []}))
  assert.equal(result.mode, 'strict')
  assert.equal(result.status, 'not_applicable')
  const spoofed = evaluateFastModeGate(gate({policy: {...strict, mode: 'fast'}}))
  assert.equal(spoofed.allowFast, false)
  assert.equal(spoofed.status, 'escalated')
})

test('changes to HEAD, tree, command, criteria, dependencies, or runtime invalidate evidence', () => {
  const tests = gate().tests
  const cases: Array<[Partial<RequiredTests>, string]> = [
    [{revision: {...revision, head: other}}, 'revision.head'],
    [{revision: {...revision, tree: other}}, 'revision.tree'],
    [{revision: {...revision, base: other}}, 'revision.base'],
    [{commands: [command + ' --changed']}, 'command'],
    [{acceptanceHash: '5'.repeat(64)}, 'acceptanceHash'],
    [{dependencyHash: '6'.repeat(64)}, 'dependencyHash'],
    [{environment: {...environment, platform: 'linux'}}, 'environment.platform'],
    [{environment: {...environment, node: '24.1.0'}}, 'environment.node'],
    [{environment: {...environment, arch: 'arm64'}}, 'environment.arch'],
    [{environment: {...environment, fingerprint: '7'.repeat(64)}}, 'environment.fingerprint']
  ]
  for (const [overrides, field] of cases) {
    const result = evaluateFastModeGate(gate({tests: {...tests, ...overrides}}))
    assert.equal(result.mode, 'standard', field)
    assert.equal(result.policy.source, 'escalated', field)
    assert.equal(result.policy.steps.llmCodeReview, 'required', field)
    assert.ok(result.reasons.some(reason => reason.code === 'evidence_stale' && reason.fields?.includes(field)), field)
  }
})

test('the newest relevant receipt must be measured, scoped, successful and verified', () => {
  const tests = gate().tests
  for (const [bad, field] of [
    [receipt({projectId: 'other-project'}), 'projectId'],
    [receipt({taskId: 'other-task'}), 'taskId'],
    [receipt({taskRevision: 4}), 'taskRevision'],
    [receipt({runId: 'old-run'}), 'runId'],
    [receipt({kind: 'manual'}), 'kind'],
    [receipt({receiptId: ''}), 'receiptId'],
    [receipt({verifiedEvidenceHash: '8'.repeat(64)}), 'evidenceHash'],
    [receipt({sequence: 0}), 'sequence']
  ] as const) {
    const result = evaluateFastModeGate(gate({tests: {...tests, attempts: [bad]}}))
    assert.equal(result.allowFast, false, field)
    assert.ok(result.reasons.some(reason => reason.code === 'evidence_stale' && reason.fields?.includes(field)), field)
  }
  const failed = receipt({outcome: 'failed', exitCode: 1, sequence: 15, receiptId: 'newer-failure'})
  const result = evaluateFastModeGate(gate({tests: {...tests, attempts: [failed, receipt()]}}))
  assert.equal(result.mode, 'standard')
  assert.ok(result.reasons.some(reason => reason.code === 'evidence_failed'))
  assert.deepEqual(result.evidenceReceiptIds, [])
  const missing = evaluateFastModeGate(gate({tests: {...tests, attempts: []}}))
  assert.ok(missing.reasons.some(reason => reason.code === 'evidence_missing'))
})

test('all required commands need distinct verified receipts; brief does not echo commands', () => {
  const tests = gate().tests
  const second = 'node --test test/other.test.ts --opaque-sensitive-marker'
  const partial = evaluateFastModeGate(gate({tests: {...tests, commands: [command, second]}}))
  assert.equal(partial.allowFast, false)
  const complete = evaluateFastModeGate(gate({
    tests: {...tests, commands: [command, second],
      attempts: [receipt(), receipt({command: second, sequence: 15, receiptId: 'test-receipt-2', evidenceHash: '9'.repeat(64), verifiedEvidenceHash: '9'.repeat(64)})]}
  }))
  assert.equal(complete.allowFast, true)
  assert.deepEqual(complete.evidenceReceiptIds, ['test-receipt-1', 'test-receipt-2'])
  assert.doesNotMatch(complete.supervisorBrief, /opaque-sensitive-marker/)
})

test('fast requires actual isolated ordinary writable and non-derived Worker facts', () => {
  const worker = gate().worker
  for (const overrides of [
    {isolation: 'shared-readonly'}, {independentlyOwned: false}, {writable: false}, {derived: true}, {kind: 'review'}
  ]) {
    const result = evaluateFastModeGate(gate({worker: {...worker, ...overrides}}))
    assert.equal(result.mode, 'standard')
    assert.equal(result.allowFast, false)
    assert.ok(result.reasons.some(reason => reason.code === 'not_ordinary_isolated_worker'))
  }
})

test('system protections, canonical Windows paths and both sides of renames/copies', () => {
  const paths = [
    ['Src\\Supervisor-Control.ts', 'src/supervisor-control.ts', 'authority'],
    ['src/transition-control.ts', 'src/transition-control.ts', 'authority'],
    ['src/ownership.ts', 'src/ownership.ts', 'authority'],
    ['docs/credentials.md', 'docs/credentials.md', 'authority'],
    ['src/git-delivery.ts', 'src/git-delivery.ts', 'git_rules'],
    ['src/workflow-git.ts', 'src/workflow-git.ts', 'git_rules'],
    ['src/worktree-inventory.ts', 'src/worktree-inventory.ts', 'git_rules'],
    ['scripts/tools/git-publish.ts', 'scripts/tools/git-publish.ts', 'git_rules'],
    ['src/assurance.ts', 'src/assurance.ts', 'approval_state_schema'],
    ['src/run-transitions.ts', 'src/run-transitions.ts', 'approval_state_schema'],
    ['src/store.ts', 'src/store.ts', 'approval_state_schema'],
    ['src/core.ts', 'src/core.ts', 'approval_state_schema'],
    ['migrations/001.sql', 'migrations/001.sql', 'approval_state_schema'],
    ['desktop/preload.cjs', 'desktop/preload.cjs', 'desktop_ipc'],
    ['desktop/main/window.ts', 'desktop/main/window.ts', 'desktop_ipc'],
    ['desktop/bridge.ts', 'desktop/bridge.ts', 'desktop_ipc'],
    ['src/transport.mjs', 'src/transport.mjs', 'desktop_ipc']
  ]
  for (const [raw, normalized, rule] of paths) {
    const result = evaluateFastModeGate(gate({changedFiles: [changed(raw)], scope: {allowedPaths: [raw]}}))
    assert.equal(result.mode, 'strict', raw)
    assert.deepEqual(result.reasons.find(reason => reason.code === 'protected_path'), {
      code: 'protected_path', path: normalized, rule
    })
  }
  for (const status of ['R100', 'C094']) {
    const result = evaluateFastModeGate(gate({
      changedFiles: [changed('docs/moved.md', {previousPath: 'SRC\\STORE.TS', status})]
    }))
    assert.equal(result.mode, 'strict')
    assert.ok(result.reasons.some(reason => reason.path === 'src/store.ts'))
  }
  for (const path of ['../docs/overview.md', 'docs/../docs/overview.md', 'C:\\docs\\x.md', 'docs/CON.md', 'docs/foo. /file.md', 'docs/foo.md:alt']) {
    const result = evaluateFastModeGate(gate({changedFiles: [changed(path)]}))
    assert.equal(result.allowFast, false)
    assert.ok(result.reasons.some(reason => reason.code === 'invalid_path'), path)
  }
})

test('hard protection classifies camel case, acronyms and separated names consistently', () => {
  const cases = [
    ['src/utils/credentialHelper.ts', 'authority'],
    ['src/utils/credential-helper.ts', 'authority'],
    ['src/utils/AuthToken.ts', 'authority'],
    ['src/utils/auth_token.ts', 'authority'],
    ['src/lib/permissionGuard.ts', 'authority'],
    ['src/utils/PermissionGuard.ts', 'authority'],
    ['scripts/tools/gitPublish.ts', 'git_rules'],
    ['src/utils/dbMigration.ts', 'approval_state_schema'],
    ['src/utils/parseIPCMessage.ts', 'desktop_ipc'],
    ['src/utils/parse-ipc-message.ts', 'desktop_ipc']
  ] as const
  for (const [path, rule] of cases) {
    const result = evaluateFastModeGate(gate({
      changedFiles: [changed(path)], scope: {allowedPaths: [path.toLowerCase()]}
    }))
    assert.equal(result.mode, 'strict', path)
    assert.equal(result.allowFast, false, path)
    assert.ok(result.reasons.some(reason => reason.code === 'protected_path' && reason.rule === rule), path)
  }

  // One case-insensitive identity may have two spellings in a rename; inspect both.
  const renamed = evaluateFastModeGate(gate({
    changedFiles: [changed('src/utils/credentialhelper.ts', {
      previousPath: 'src/utils/credentialHelper.ts', status: 'R100'
    })]
  }))
  assert.ok(renamed.reasons.some(reason => reason.code === 'protected_path' && reason.rule === 'authority'))
})

test('only explicitly classified low-risk utilities can use fast mode', () => {
  const formatting = evaluateFastModeGate(gate({changedFiles: [changed('src/utils/formatDate.ts')]}))
  assert.equal(formatting.allowFast, true)
  for (const path of ['src/utils/helper.ts', 'scripts/tools/helper.ts']) {
    const result = evaluateFastModeGate(gate({changedFiles: [changed(path)], scope: {allowedPaths: [path]}}))
    assert.equal(result.mode, 'standard', path)
    assert.ok(result.reasons.some(reason => reason.code === 'unclassified_path'), path)
  }
})

test('project restrictions only narrow the built-in allowlist and volume limits', () => {
  const uncertain = evaluateFastModeGate(gate({
    changedFiles: [changed('src/unclassified.ts')], scope: {allowedPaths: ['src/']}
  }))
  assert.equal(uncertain.mode, 'standard')
  assert.ok(uncertain.reasons.some(reason => reason.code === 'unclassified_path'))
  assert.ok(evaluateFastModeGate(gate({scope: {allowedPaths: ['Docs\\Design\\']}})).allowFast)
  const narrowed = evaluateFastModeGate(gate({scope: {allowedPaths: ['docs/other/']}}))
  assert.ok(narrowed.reasons.some(reason => reason.code === 'project_scope_excluded'))
  const protectedByProject = evaluateFastModeGate(gate({
    scope: {allowedPaths: ['docs/'], protectedPaths: ['docs/design/']}
  }))
  assert.ok(protectedByProject.reasons.some(reason => reason.rule === 'project_protected_path'))
  for (const [files, scope] of [
    [[changed(undefined, {added: 251})], {maxChangedLines: 1000}],
    [[changed()], {maxChangedLines: 14}],
    [[changed(), changed('docs/two.md')], {maxFiles: 1}],
    [Array.from({length: 9}, (_, i) => changed('docs/' + i + '.md', {added: 1, removed: 0})), {maxFiles: 100}]
  ] as const) {
    const result = evaluateFastModeGate(gate({changedFiles: files, fileCount: files.length, scope}))
    assert.ok(result.reasons.some(reason => reason.code === 'change_volume_exceeded'))
  }
})

test('incomplete, binary, non-regular or otherwise unknown changes cannot pass', () => {
  for (const partial of [
    {changedFiles: [], fileCount: 0}, {filesTruncated: true}, {fileCount: 2},
    {changedFiles: [changed(undefined, {kind: 'binary', added: null, removed: null})]},
    {changedFiles: [changed(undefined, {kind: 'special'})]},
    {changedFiles: [changed(undefined, {kind: 'mode_change'})]},
    {changedFiles: [changed(undefined, {status: 'T'})]},
    {changedFiles: [changed(undefined, {status: 'R100'})]},
    {changedFiles: [changed(undefined, {added: Number.NaN})]},
    {scope: {maxFiles: -1}}
  ] as const) {
    assert.equal(evaluateFastModeGate(gate(partial)).allowFast, false)
  }
})

test('fast gate does not treat optional Git Agent as optional programmatic checks', () => {
  for (const git of [
    gitFacts({targetIdentityVerified: false}), gitFacts({mergeTree: 'conflict'}),
    gitFacts({observedTargetHead: other}), gitFacts({targetWorktreeClean: false}),
    gitFacts({sourceTree: other, deliveryTree: other}), gitFacts({mergeBase: other})
  ]) {
    const result = evaluateFastModeGate(gate({git}))
    assert.equal(result.allowFast, false)
    assert.equal(result.mode, 'standard')
    assert.ok(result.reasons.some(reason => reason.code === 'git_check_blocked' || reason.code === 'git_risk_review'))
  }
})

test('same-version conditional authorization fingerprints and completed-receipt replay are separate', () => {
  const expected = grant()
  assert.deepEqual(validateConditionalMergeGrant(expected, {current: grant()}), {decision: 'valid'})
  assert.deepEqual(validateConditionalMergeGrant(expected, {
    current: {...expected, targetHead: other, taskRevision: 6},
    recorded: {fingerprint: grant(), receiptId: 'completed-receipt'}
  }), {decision: 'replay', receiptId: 'completed-receipt'})
  assert.deepEqual(validateConditionalMergeGrant({...expected, sourceTree: other}, {
    current: expected, recorded: {fingerprint: grant(), receiptId: 'completed-receipt'}
  }), {decision: 'mismatch', differences: ['sourceTree']})
  const variants = {
    projectId: ['other-project', 'mismatch'], taskId: ['other-task', 'mismatch'],
    taskRevision: [6, 'stale'], runId: ['old-run', 'stale'], bindingRevision: [10, 'stale'],
    sourceHead: [other, 'drift'], sourceTree: [other, 'drift'], base: [other, 'drift'],
    targetBranch: ['another-branch-at-same-SHA', 'drift'], targetHead: [other, 'drift'],
    requestId: ['other-request', 'mismatch']
  } as const
  for (const [field, [value, decision]] of Object.entries(variants)) {
    assert.deepEqual(validateConditionalMergeGrant(expected, {current: {...expected, [field]: value}}),
      {decision, differences: [field]})
  }
  const invalid = {...expected, sourceTree: '', requestId: ''}
  assert.deepEqual(validateConditionalMergeGrant(invalid, {current: invalid}),
    {decision: 'mismatch', differences: ['sourceTree', 'requestId']})
})

test('ordinary clean integration skips the model in every mode but preserves programmatic checks', () => {
  for (const mode of ['fast', 'standard', 'strict'] as const) {
    const result = evaluateGitIntegrationRoute(gitFacts({mode}))
    assert.deepEqual(result, {
      route: 'programmatic_merge', programmaticGitCheck: 'required', invokeGitAgent: false, blockers: [], triggers: []
    })
  }
  assert.notEqual(tree, merged)
})

test('actual Git risks trigger review, with hard blockers taking priority', () => {
  const risks: Array<[Partial<GitRouteFacts>, string]> = [
    [{mergeTree: 'conflict', mergedTree: undefined}, 'merge_conflict'],
    [{observedTargetHead: other}, 'target_head_drift'],
    [{targetCount: 2}, 'multiple_targets'],
    [{protectedChanges: true}, 'protected_changes'],
    [{complexDependencies: true}, 'complex_dependencies'],
    [{supervisorRequested: true}, 'supervisor_requested']
  ]
  for (const [overrides, trigger] of risks) {
    const result = evaluateGitIntegrationRoute(gitFacts(overrides))
    assert.equal(result.route, 'git_agent')
    assert.equal(result.invokeGitAgent, true)
    assert.equal(result.programmaticGitCheck, 'required')
    assert.deepEqual(result.triggers, [trigger])
  }
  const blockers: Array<[Partial<GitRouteFacts>, string]> = [
    [{targetWorktreeClean: false}, 'target_worktree_not_clean'],
    [{deliveryTree: other}, 'delivery_tree_unverified'],
    [{deliveryTree: ''}, 'delivery_tree_unverified'],
    [{targetCount: 0}, 'target_identity_unknown'],
    [{targetIdentityVerified: false}, 'target_identity_unknown'],
    [{mergeTree: 'unknown'}, 'git_preflight_unverified'],
    [{mergedTree: undefined}, 'git_preflight_unverified'],
    [{mergeBase: ''}, 'git_preflight_unverified'],
    [{unsettledPublication: true}, 'publication_unsettled']
  ]
  for (const [overrides, blocker] of blockers) {
    const result = evaluateGitIntegrationRoute(gitFacts({supervisorRequested: true, ...overrides}))
    assert.equal(result.route, 'blocked')
    assert.equal(result.invokeGitAgent, false)
    assert.equal(result.programmaticGitCheck, 'required')
    assert.deepEqual(result.blockers, [blocker])
  }
})

test('task overrides cannot relax project obligations and a revoked run cannot fast-track', () => {
  for (const taskOverride of ['fast', 'standard'] as const) {
    const strict = resolveEffectiveDeliveryPolicy({projectDefault: 'strict', taskOverride})
    assert.equal(strict.mode, 'strict')
    assert.equal(strict.requestedMode, taskOverride)
    assert.deepEqual(strict.escalationReasons, ['project_mandatory_floor'])
  }
  assert.equal(resolveEffectiveDeliveryPolicy({projectDefault: 'standard', taskOverride: 'fast'}).mode, 'standard')
  const frozenPolicy = resolveEffectiveDeliveryPolicy({projectDefault: 'fast', projectPolicyRevision: 12})
  const revoked = resolveEffectiveDeliveryPolicy({existingFlow: {frozenPolicy}, emergencyRevocation: true})
  assert.equal(revoked.blocked, true)
  assert.equal(revoked.projectPolicyRevision, 12)
  assert.equal(evaluateFastModeGate(gate({policy: revoked})).allowFast, false)
  assert.equal(resolveEffectiveDeliveryPolicy({existingFlow: {frozenPolicy: revoked}}).blocked, true)
})
