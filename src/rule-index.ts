import { createHash } from 'node:crypto'
import { resolveEffectiveDeliveryPolicy, type DeliveryMode } from './delivery-policy.ts'

export const RULE_PATH = 'config/rule-index.json'
interface PolicyLayer {
  mode?: DeliveryMode
  permissions?: readonly string[]
  requiredChecks?: readonly string[]
}
interface LayerInput {
  core?: PolicyLayer
  project: PolicyLayer
  task?: PolicyLayer
  local?: PolicyLayer
  policyRevision: string
  bindingRevision: number
  emergencyRevocation?: boolean
}
const freezeSet = (values: readonly string[]) => Object.freeze([...new Set(values)])
const label = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(v)
const list = (v: unknown): v is string[] => Array.isArray(v) && Array.from(v).every(label) && new Set(v).size === v.length
function layer(v: unknown): v is PolicyLayer {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const p = v as PolicyLayer
  return Object.keys(p).every(k => ['mode','permissions','requiredChecks'].includes(k)) &&
    (p.mode === undefined || ['fast','standard','strict'].some(m => m === p.mode)) &&
    (p.permissions === undefined || list(p.permissions)) && (p.requiredChecks === undefined || list(p.requiredChecks))
}

const hold = (reason: string) => Object.freeze({status: 'hold' as const, reason, mergeAuthorized: false as const})

/** These capabilities describe local checks only. No layer can mint a write grant. */
export function resolveLayeredPolicy(input: LayerInput) {
  if (!input || !label(input.policyRevision) || !Number.isSafeInteger(input.bindingRevision) || input.bindingRevision < 0 ||
      !layer(input.project) || !input.project.mode || (input.emergencyRevocation !== undefined && input.emergencyRevocation !== false))
    return hold(input?.emergencyRevocation === true ? 'EMERGENCY_REVOKED' : 'POLICY_UNVERIFIED')
  const layers = [input.core, input.project, input.task, input.local].filter(v => v !== undefined)
  if (!layers.every(layer)) return hold('POLICY_UNVERIFIED')
  let mode: DeliveryMode = 'fast'
  let permissions = ['verify', 'preview']
  const checks = ['coverage', 'test-evidence']
  for (const current of layers) {
    mode = resolveEffectiveDeliveryPolicy({projectDefault: mode, taskOverride: current.mode}).mode
    if (current.permissions) permissions = permissions.filter(p => current.permissions!.includes(p))
    checks.push(...(current.requiredChecks ?? []))
  }
  if (mode !== 'fast') checks.push('independent-review')
  if (mode === 'strict') checks.push('adjudication')
  return Object.freeze({status: 'ready' as const, mode, permissions: freezeSet(permissions),
    requiredChecks: freezeSet(checks), policyRevision: input.policyRevision, bindingRevision: input.bindingRevision,
    mergeAuthorized: false as const})
}

interface Rule {
  id: string
  patterns: string[]
  review: string[]
  tests: string[]
}
interface Index {
  schemaVersion: 1
  policyRevision: string
  emergencyRevocation: boolean
  project: PolicyLayer
  rules: Rule[]
}
interface TrustedBaseline {
  bytes: Uint8Array
  sha256: string
  policyRevision: string
}

// Restrict patterns to one star per component, or one outer ** prefix / suffix.
function valid(path: unknown, glob: boolean): path is string {
  if (typeof path !== 'string' || !path || /[\\:\x00-\x1f\x7f?"<>|\[\]{}]/u.test(path)) return false
  const parts = path.split('/')
  return parts.filter(p => p === '**').length <= 1 && parts.every((part,i) =>
    !!part && !/^\s|[.\s]$|^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) &&
    (!part.includes('*') || (glob && (part === '**' ? parts.length > 1 && (i === 0 || i === parts.length-1)
      : part.split('*').length === 2))))
}

function matches(pattern: string, path: string): boolean {
  const parts = pattern.toLowerCase().split('/')
  let names = path.toLowerCase().split('/')
  if (parts[0] === '**') {
    parts.shift()
    names = names.slice(-parts.length)
  } else if (parts.at(-1) === '**') {
    parts.pop()
    if (names.length <= parts.length) return false
    names = names.slice(0, parts.length)
  }
  return parts.length === names.length && parts.every((part,i) => {
    const [prefix, suffix] = part.split('*')
    return suffix === undefined ? names[i] === part :
      names[i].length >= prefix.length + suffix.length && names[i].startsWith(prefix) && names[i].endsWith(suffix)
  })
}

const domains = ['core-publish', 'desktop-ui', 'adapters-plugins', 'governance-config']
const protectedGates = ['**/AGENTS.md', RULE_PATH, 'config/trusted-policy-baseline.json', 'src/rule-index.ts',
  'src/delivery-policy.ts', 'src/candidate-verifier.ts']

/** No filesystem fallback. Bytes and digest must come from independent trusted host inputs. */
export function freezeRules(trustedBaseline: TrustedBaseline, paths: readonly string[],
  context: Pick<LayerInput,'bindingRevision'|'core'|'task'|'local'|'emergencyRevocation'>) {
  try {
    const {bytes, sha256, policyRevision} = trustedBaseline
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 1024 * 1024 ||
        createHash('sha256').update(bytes).digest('hex') !== sha256) return hold('RULE_INDEX_DIGEST_MISMATCH')
    const index: Index = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes))
    if (index.schemaVersion !== 1 || index.policyRevision !== policyRevision || typeof index.emergencyRevocation !== 'boolean' ||
        !layer(index.project) || !index.project.mode || !list(index.project.permissions) || !list(index.project.requiredChecks) ||
        !Array.isArray(index.rules) || !domains.every(id => index.rules.some(r => r.id === id)) ||
        !list(index.rules.map(r => r.id)) || !index.rules.every(r => Array.isArray(r.patterns) && r.patterns.length &&
          r.patterns.every(p => valid(p,true)) && list(r.review) && r.review.length && list(r.tests) && r.tests.length))
      return hold('RULE_INDEX_INVALID')
    if (index.emergencyRevocation) return hold('EMERGENCY_REVOKED')
    if (!Array.isArray(paths) || !paths.length || !Array.from(paths).every(p => valid(p,false))) return hold('RULE_PATH_INVALID')
    if (paths.some(p => protectedGates.some(g => matches(g,p)))) return hold('PROTECTED_GATE_CHANGE')
    const hits = index.rules.filter(r => paths.some(path => r.patterns.some(p => matches(p,path))))
    const policy = resolveLayeredPolicy({...context, policyRevision, project: index.project})
    if (policy.status === 'hold') return policy
    if (!policy.permissions.includes('verify')) return hold('VERIFICATION_DENIED')
    return Object.freeze({...policy, sha256, rules: freezeSet(hits.map(r => r.id)),
      review: freezeSet(hits.flatMap(r => r.review)), tests: freezeSet(hits.flatMap(r => r.tests))})
  } catch {
    return hold('RULE_INDEX_INVALID')
  }
}

/** Keep frozen obligations; only a fresh, explicit negative can clear each checkpoint. */
export function recheckRevocation(frozen: ReturnType<typeof freezeRules>, read: () => boolean) {
  if (frozen.status === 'hold') return frozen
  try {
    const revoked = read()
    if (revoked === false) return frozen
    if (revoked === true) return hold('EMERGENCY_REVOKED')
  } catch { /* unavailable is not a negative */ }
  return hold('REVOCATION_UNVERIFIED')
}
