import assert from 'node:assert/strict'
import test from 'node:test'
import {runBenchmark} from '../scripts/m10-benchmark.mjs'

const full = process.env.AO_B8_FULL_STRESS === '1'
const durationMs = full ? 45_000 : 3_000

test('B8: stock publication and assurance remain responsive during independent real Git holds',
  {timeout: full ? 360_000 : 210_000}, async t => {
  const result = await runBenchmark({durationMs,inventory:false})
  assert.equal(result.durationMs,durationMs)
  assert.equal(result.gitOnly.route,'assurance.request')
  assert.equal(result.publish.route,'task.accept')
  for (const phase of [result.gitOnly,result.publish]) {
    assert.ok(phase.holdMs>=durationMs)
    assert.equal(phase.ackBeforeRelease,phase.overall.n)
    assert.equal(phase.cancelledStarts,0)
    assert.equal(phase.adjacentRunCompleted,true)
    assert.ok(phase.overall.p95<=2000)
    assert.equal(phase.overall.timeout,0)
    assert.equal(phase.overall.error,0)
    assert.equal(phase.byMethod['run.answer'].n,4)
    assert.equal(phase.byMethod['task.cancel'].n,4)
    assert.deepEqual(Object.keys(phase.phases),['start','25%','50%','75%'])
    for (const route of ['run.answer','task.cancel','snapshot.summary','snapshot.delta','ping'])
      assert.ok(phase.byMethod[route].n>0,route)
  }
  assert.equal(result.publish.publication.headBranch,'main')
  assert.equal(result.publish.publication.fileIncluded,true)
  assert.equal(result.publish.publication.worktreeClean,true)
  assert.equal(result.publish.publication.residualReceiptRefs,0)
  assert.ok(result.normal.byMethod['run.answer'].n>0)
  assert.ok(result.normal.byMethod['task.cancel'].n>0)
  assert.ok(result.sqlite.holdMs>0)
  assert.ok(result.write.sqliteRowReduction>0)
  assert.deepEqual(result.write.raw.critical,result.write.coalesced.critical)
  assert.deepEqual(result.cleanup,{remainingEntries:0,rootRemoved:true})
  t.diagnostic(JSON.stringify(result))
})
