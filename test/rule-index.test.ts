import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {freezeRules, recheckRevocation, resolveLayeredPolicy} from '../src/rule-index.ts'

const read = (name: string) => readFileSync(new URL('../config/' + name + '.json',import.meta.url),'utf8').replace(/\r\n/g,'\n')
const {policyRevision,ruleIndexSha256} = JSON.parse(read('trusted-policy-baseline'))
const source = {bytes:Buffer.from(read('rule-index')),sha256:ruleIndexSha256,policyRevision}
const context = {bindingRevision:13}
function revised(mutate: (index:any) => void) {
  const index = JSON.parse(source.bytes.toString())
  mutate(index)
  const bytes = Buffer.from(JSON.stringify(index))
  return {...source,bytes,sha256:createHash('sha256').update(bytes).digest('hex')}
}

test('four layers only narrow permissions and retain every required check', () => {
  const policy = resolveLayeredPolicy({...context,policyRevision,
    core:{permissions:['verify','preview'],requiredChecks:['core']},
    project:{mode:'strict',permissions:['verify'],requiredChecks:['project']},
    task:{mode:'fast',permissions:['verify','preview'],requiredChecks:['task']},
    local:{mode:'fast',permissions:['verify','autoMerge'],requiredChecks:['local']}})
  assert.equal(policy.status,'ready')
  assert.equal(policy.mode,'strict')
  assert.deepEqual(policy.permissions,['verify'])
  assert.deepEqual(policy.requiredChecks,['coverage','test-evidence','core','project','task','local','independent-review','adjudication'])
  assert.equal(policy.bindingRevision,13)
  assert.equal(policy.policyRevision,policyRevision)
  assert.equal(policy.mergeAuthorized,false)
  const fast = resolveLayeredPolicy({...context,policyRevision,project:{mode:'fast'}})
  assert.equal(fast.status,'ready')
  assert.deepEqual(fast.requiredChecks,['coverage','test-evidence'])
})

test('diff triggers precise domains with or without supervisor; no filesystem search', () => {
  for (const paths of [['desktop/views/x.js'],['plugins/dsh/adapter.ts'],['src/publish-index.ts'],['config/settings.json']]) {
    const frozen = freezeRules(source,paths,context)
    assert.equal(frozen.status,'ready')
    assert.deepEqual(frozen.rules,[({'desktop':'desktop-ui','plugins':'adapters-plugins','src':'core-publish','config':'governance-config'} as Record<string,string>)[paths[0].split('/')[0]]])
    assert.equal(frozen.review.length,1)
    assert.equal(frozen.tests.length,1)
    assert.deepEqual(freezeRules(source,paths,{...context,task:{}}),frozen)
  }
  const both = freezeRules(source,['src/core.ts','Desktop/a.js','desktop/b.js'],context)
  assert.equal(both.status,'ready')
  assert.deepEqual(both.tests,['core-publish','desktop-ui'])
  assert.ok(Object.isFrozen(both.tests))
})

test('protected governance, absent rules, malformed schemas, paths and drift hold', () => {
  for (const path of ['AGENTS.md','a/AGENTS.md','config/rule-index.json','config/trusted-policy-baseline.json',
    'src/rule-index.ts','../invalid','C:/temp/name','/absolute']) {
    assert.equal(freezeRules(source,[path],context).status,'hold')
  }
  for (const invalid of [undefined, {...source,sha256:'0'.repeat(64)}, {...source,policyRevision:'other'},
    revised(v=>v.schemaVersion++),revised(v=>v.rules.pop()),revised(v=>v.rules[0].tests=[]),
    revised(v=>v.rules[0].patterns=['../bad']),revised(v=>v.rules[1].patterns=['/absolute']),
    {bytes:Buffer.from('{'),policyRevision,sha256:createHash('sha256').update('{').digest('hex')}]) {
    assert.equal(freezeRules(invalid as typeof source,['docs/a'],context).status,'hold')
  }
})

test('frozen checks survive retries; revocation or unavailable state stops every checkpoint', () => {
  const frozen = freezeRules(source,['desktop/a.js'],context)
  assert.equal(frozen.status,'ready')
  let revoked = false
  for (const stage of ['retry','auto-accept','final-write']) {
    revoked = stage !== 'retry'
    assert.equal(recheckRevocation(frozen,()=>revoked).status,revoked ? 'hold':'ready')
  }
  assert.equal(recheckRevocation(frozen,()=>{throw Error('unavailable')}).status,'hold')
  assert.equal(freezeRules(revised(v=>v.emergencyRevocation=true),['docs/a'],context).status,'hold')
  assert.deepEqual(frozen.tests,['desktop-ui'])
})
