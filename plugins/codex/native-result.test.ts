import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCompletedNativeTurn, selectCompletedTurn } from './native-result.ts'

const SESSION = '00000000-0000-7000-8000-000000000001'
const ROOT = 'C:\\Work\\Project'
const TREE = 'C:\\Work\\Project\\.ao\\worktrees\\A-1'
const START = '2026-01-15T04:00:00.000Z'
const END = '2026-01-15T04:10:00.000Z'

const at = (value: string) => Date.parse(value)
const seconds = (value: string) => at(value) / 1000

let sequence = 0
function uuid7(iso: string) {
  const stamp = at(iso).toString(16).padStart(12, '0')
  const tail = (++sequence).toString(16).padStart(18, '0').slice(-18)
  return stamp.slice(0, 8) + '-' + stamp.slice(8, 12) + '-7' + tail.slice(0, 3)
    + '-8' + tail.slice(3, 6) + '-' + tail.slice(6, 18)
}

const originalId = uuid7('2026-01-15T04:00:00.000Z')
const continuationId = uuid7('2026-01-15T04:20:00.000Z')

function userMessage(text = '继续') {
  return { type: 'userMessage', id: 'u-' + (++sequence), content: [{ type: 'text', text }] }
}

function agentMessage(text: string, phase?: string) {
  return { type: 'agentMessage', id: 'a-' + (++sequence), text, ...(phase ? { phase } : {}) }
}

function originalTurn(overrides: Record<string, any> = {}) {
  return {
    id: originalId,
    status: 'failed',
    startedAt: seconds('2026-01-15T04:00:00.000Z'),
    completedAt: seconds('2026-01-15T04:05:00.000Z'),
    items: [userMessage('原始任务'), agentMessage('原始失败', 'final_answer')],
    ...overrides
  }
}

function continuationTurn(overrides: Record<string, any> = {}) {
  return {
    id: continuationId,
    status: 'completed',
    startedAt: seconds('2026-01-15T04:20:00.000Z'),
    completedAt: seconds('2026-01-15T04:21:00.000Z'),
    items: [userMessage('继续'), agentMessage('处理中', 'commentary'), agentMessage('最终结果', 'final_answer')],
    ...overrides
  }
}

function threadFixture(turns: any[], overrides: Record<string, any> = {}) {
  return { id: SESSION, cwd: TREE, turns, ...overrides }
}

function runFixture(overrides: Record<string, any> = {}) {
  return {
    id: 'R-1',
    sessionId: SESSION,
    cwd: TREE,
    profile: { id: 'codex', name: 'Codex', adapter: 'codex' },
    startedAt: START,
    updatedAt: END,
    ...overrides
  }
}

// Synthetic fixture modeling a failed turn ending in the same second as the
// recorded run, followed by a manual continuation carrying no userMessage.
function realFailedTurn(status = 'failed') {
  return {
    id: uuid7('2026-01-14T22:47:36.000Z'),
    status,
    completedAt: seconds('2026-01-14T22:47:36.000Z'),
    items: [userMessage('原始任务'), agentMessage('原始失败', 'final_answer')]
  }
}

function realContinuationTurn() {
  return {
    id: uuid7('2026-01-15T04:11:19.000Z'),
    status: 'completed',
    startedAt: seconds('2026-01-15T04:11:19.000Z'),
    itemsView: 'full',
    items: [agentMessage('真实继续结果', 'final_answer')]
  }
}

test('selects the newest completed manual continuation', () => {
  const result = selectCompletedTurn(
    threadFixture([originalTurn(), continuationTurn()], { cwd: 'C:/WORK/PROJECT/.AO/WORKTREES/A-1/' }),
    runFixture({ cwd: 'c:\\work\\project\\.ao\\worktrees\\a-1' }),
    'C:/Work/Project/'
  )
  assert.deepEqual(result, {
    turnId: continuationId,
    text: '最终结果',
    completedAt: '2026-01-15T04:21:00.000Z'
  })
})

test('rejects a later failed turn instead of returning an older answer', () => {
  const earlier = continuationTurn({
    id: uuid7('2026-01-15T04:20:00.000Z'),
    items: [userMessage('继续'), agentMessage('旧结果', 'final_answer')]
  })
  const later = continuationTurn({
    id: uuid7('2026-01-15T04:30:00.000Z'),
    status: 'failed',
    startedAt: seconds('2026-01-15T04:30:00.000Z'),
    completedAt: seconds('2026-01-15T04:31:00.000Z'),
    items: [userMessage('再试'), agentMessage('部分', 'partial_answer')]
  })
  assert.throws(
    () => selectCompletedTurn(threadFixture([originalTurn(), earlier, later]), runFixture(), ROOT),
    /最新回合尚未完成/
  )
})

test('rejects the first turn as a manual continuation', () => {
  assert.throws(
    () => selectCompletedTurn(threadFixture([continuationTurn()]), runFixture(), ROOT),
    /没有新的完成回合/
  )
})

test('rejects a completed result that predates the original run end', () => {
  const old = continuationTurn({
    id: uuid7('2026-01-15T04:05:00.000Z'),
    startedAt: seconds('2026-01-15T04:05:00.000Z'),
    completedAt: seconds('2026-01-15T04:06:00.000Z')
  })
  assert.throws(
    () => selectCompletedTurn(threadFixture([originalTurn(), old]), runFixture(), ROOT),
    /结果早于本次执行/
  )

  const oldByUuid = continuationTurn({
    id: uuid7('2026-01-15T04:05:00.000Z'),
    startedAt: undefined,
    completedAt: undefined
  })
  assert.throws(
    () => selectCompletedTurn(threadFixture([originalTurn(), oldByUuid]), runFixture(), ROOT),
    /结果早于本次执行/
  )
})

test('rejects a different thread, worktree, or project', () => {
  assert.throws(
    () => selectCompletedTurn(threadFixture([originalTurn(), continuationTurn()], { id: 'other' }), runFixture(), ROOT),
    /会话 ID/
  )
  assert.throws(
    () => selectCompletedTurn(threadFixture([originalTurn(), continuationTurn()], { cwd: 'C:\\Other' }), runFixture(), ROOT),
    /工作目录/
  )
  assert.throws(
    () => selectCompletedTurn(
      threadFixture([originalTurn(), continuationTurn()], { cwd: 'C:\\Elsewhere\\Tree' }),
      runFixture({ cwd: 'C:\\Elsewhere\\Tree' }),
      ROOT
    ),
    /当前项目/
  )
})

test('requires a terminal agent message and evidence of continuation', () => {
  assert.throws(
    () => selectCompletedTurn(threadFixture([
      originalTurn(),
      continuationTurn({ items: [agentMessage('结果', 'final_answer')] })
    ]), runFixture(), ROOT),
    /无法确认后续回合/
  )
  assert.throws(
    () => selectCompletedTurn(threadFixture([
      originalTurn(),
      continuationTurn({ items: [userMessage(), agentMessage('进度', 'commentary')] })
    ]), runFixture(), ROOT),
    /最终回复/
  )
  assert.throws(
    () => selectCompletedTurn(threadFixture([
      originalTurn(),
      continuationTurn({ items: [userMessage(), agentMessage('部分', 'partial_answer')] })
    ]), runFixture(), ROOT),
    /最终回复/
  )
})

test('rejects a turn whose items were not fully loaded', () => {
  assert.throws(
    () => selectCompletedTurn(threadFixture([
      originalTurn(),
      continuationTurn({ itemsView: 'summary' })
    ]), runFixture(), ROOT),
    /内容不完整/
  )
})

test('accepts legacy messages without a phase and reads item completion time', () => {
  const legacy = continuationTurn({
    completedAt: undefined,
    items: [userMessage(), agentMessage('旧格式结果')]
  })
  const first = selectCompletedTurn(threadFixture([originalTurn(), legacy]), runFixture(), ROOT)
  assert.equal(first.text, '旧格式结果')
  assert.equal(first.completedAt, undefined)

  const timed = continuationTurn({
    completedAt: undefined,
    items: [
      userMessage(),
      { ...agentMessage('带时间的结果', 'final_answer'), completedAtMs: at('2026-01-15T04:21:30.000Z') }
    ]
  })
  assert.equal(
    selectCompletedTurn(threadFixture([originalTurn(), timed]), runFixture(), ROOT).completedAt,
    '2026-01-15T04:21:30.000Z'
  )
})

test('falls back to a UUIDv7 start time when the turn has no timestamps', () => {
  const untimed = continuationTurn({ startedAt: undefined, completedAt: undefined })
  assert.equal(
    selectCompletedTurn(threadFixture([originalTurn(), untimed]), runFixture(), ROOT).turnId,
    continuationId
  )
})

test('accepts a real continuation with no user message when the failed turn ends near the run', () => {
  const realFailed = realFailedTurn()
  const realContinuation = realContinuationTurn()
  const run = runFixture({ updatedAt: '2026-01-14T22:47:36.833Z' })

  const result = selectCompletedTurn(threadFixture([realFailed, realContinuation]), run, ROOT)
  assert.equal(result.turnId, realContinuation.id)
  assert.equal(result.text, '真实继续结果')
  assert.equal(result.completedAt, undefined)

  const interrupted = realFailedTurn('interrupted')
  assert.equal(
    selectCompletedTurn(threadFixture([interrupted, realContinuation]), run, ROOT).turnId,
    realContinuation.id
  )

  const farFailed = { ...realFailed, completedAt: seconds('2026-01-14T21:26:40.000Z') }
  assert.throws(
    () => selectCompletedTurn(threadFixture([farFailed, realContinuation]), run, ROOT),
    /无法确认后续回合/
  )

  const early = { ...realContinuation, startedAt: seconds('2026-01-14T22:46:40.000Z') }
  assert.throws(
    () => selectCompletedTurn(threadFixture([realFailed, early]), run, ROOT),
    /结果早于本次执行/
  )
})

test('accepts the OpenCodex adapter on the same native thread', () => {
  const result = selectCompletedTurn(
    threadFixture([originalTurn(), continuationTurn()]),
    runFixture({ profile: { id: 'opencodex', name: 'OpenCodex', adapter: 'opencodex' } }),
    ROOT
  )
  assert.equal(result.turnId, continuationId)
  assert.equal(result.text, '最终结果')
})

test('uses a recorded native turn ID to anchor the original turn', () => {
  const anchored = continuationTurn({
    id: 'turn-later',
    startedAt: undefined,
    completedAt: undefined,
    items: [agentMessage('锚定结果', 'final_answer')]
  })
  const result = selectCompletedTurn(
    threadFixture([originalTurn(), anchored]),
    runFixture({ nativeTurnId: originalId }),
    ROOT
  )
  assert.equal(result.turnId, 'turn-later')
  assert.equal(result.text, '锚定结果')
  assert.equal(result.completedAt, undefined)

  assert.throws(
    () => selectCompletedTurn(threadFixture([originalTurn(), anchored]), runFixture({ nativeTurnId: 'missing' }), ROOT),
    /找不到原执行回合/
  )

  const noLater = originalTurn({ status: 'completed' })
  assert.throws(
    () => selectCompletedTurn(
      threadFixture([
        continuationTurn({ id: uuid7('2026-01-15T03:50:00.000Z'), startedAt: seconds('2026-01-15T03:50:00.000Z') }),
        noLater
      ]),
      runFixture({ nativeTurnId: originalId }),
      ROOT
    ),
    /没有后续回合/
  )

  const anchoredOld = continuationTurn({
    id: uuid7('2026-01-15T04:05:00.000Z'),
    startedAt: undefined,
    completedAt: undefined
  })
  assert.throws(
    () => selectCompletedTurn(
      threadFixture([originalTurn(), anchoredOld]),
      runFixture({ nativeTurnId: originalId }),
      ROOT
    ),
    /结果早于本次执行/
  )
})

test('rejects an invalid original run time or a non-native profile', () => {
  assert.throws(
    () => selectCompletedTurn(
      threadFixture([originalTurn(), continuationTurn()]),
      runFixture({ updatedAt: 'not-a-time' }),
      ROOT
    ),
    /原运行时间无效/
  )
  assert.throws(
    () => selectCompletedTurn(
      threadFixture([originalTurn(), continuationTurn()]),
      runFixture({ profile: { id: 'dsh', name: 'DSH', adapter: 'dsh' } }),
      ROOT
    ),
    /执行配置不匹配/
  )
})

function fakeServer(fixture: unknown) {
  return `const fs = require('node:fs')
const readline = require('node:readline')
const fixture = ${JSON.stringify(fixture)}
const log = process.env.NATIVE_RESULT_TEST_LOG
function record(value) {
  if (log) fs.appendFileSync(log, JSON.stringify(value) + '\\n')
}
record({ event: 'start', pid: process.pid })
function reply(id, result) {
  process.stdout.write(JSON.stringify({ id, result }) + '\\n')
}
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  let packet
  try { packet = JSON.parse(line) } catch { return }
  if (!packet.method) return
  record({ event: 'request', method: packet.method, params: packet.params ?? null })
  if (packet.method === 'initialize') reply(packet.id, { userAgent: 'fixture', codexHome: process.env.CODEX_HOME ?? null })
  else if (packet.method === 'thread/read') reply(packet.id, fixture)
  else if (packet.id !== undefined) process.stdout.write(JSON.stringify({ id: packet.id, error: { code: -32601, message: 'unsupported' } }) + '\\n')
})
`
}

async function logEntries(file: string) {
  try {
    const source = await readFile(file, 'utf8')
    return source.trim() ? source.trim().split(/\r?\n/).map(line => JSON.parse(line)) : []
  } catch {
    return []
  }
}

async function waitForExit(pid: number) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail('原生服务没有关闭')
}

async function startFake(t: any, build: (work: string) => unknown, patch: Record<string, any> = {}, adapter = 'codex') {
  const root = await mkdtemp(join(tmpdir(), 'native-result-'))
  const work = join(root, 'work')
  await mkdir(work)
  await writeFile(join(work, 'package.json'), '{"type":"commonjs"}')
  await writeFile(join(work, 'app-server'), fakeServer(build(work)))
  const logFile = join(root, 'rpc.log')
  const run = {
    id: 'R-1',
    sessionId: SESSION,
    cwd: work,
    profile: { id: adapter, name: adapter === 'codex' ? 'Codex' : 'OpenCodex', adapter, bin: process.execPath },
    startedAt: START,
    updatedAt: END,
    ...patch
  }
  const previous = process.env.NATIVE_RESULT_TEST_LOG
  process.env.NATIVE_RESULT_TEST_LOG = logFile
  t.after(() => {
    if (previous === undefined) delete process.env.NATIVE_RESULT_TEST_LOG
    else process.env.NATIVE_RESULT_TEST_LOG = previous
  })
  t.after(async () => {
    const pid = (await logEntries(logFile)).find(entry => entry.event === 'start')?.pid
    if (!pid) return
    try { process.kill(pid) } catch { /* The reader should already have closed it. */ }
  })
  return { root, work, logFile, run }
}

for (const adapter of ['codex', 'opencodex']) {
  test('reads only the recorded native thread and closes the app server (' + adapter + ')', async t => {
    const original = originalTurn()
    const continuation = continuationTurn({
      items: [userMessage('继续'), agentMessage('原生继续结果', 'final_answer')]
    })
    const { root, run, logFile } = await startFake(t, work => ({
      thread: { id: SESSION, cwd: work, turns: [original, continuation] }
    }), {}, adapter)

    const result = await readCompletedNativeTurn(run, root)
    assert.deepEqual(result, {
      turnId: continuationId,
      text: '原生继续结果',
      completedAt: '2026-01-15T04:21:00.000Z'
    })

    const entries = await logEntries(logFile)
    const read = entries.find(entry => entry.event === 'request' && entry.method === 'thread/read')
    assert.ok(read, 'thread/read was called')
    assert.equal(read.params.threadId, SESSION)
    assert.equal(read.params.includeTurns, true)
    assert.ok(!entries.some(entry => ['thread/start', 'thread/resume', 'turn/start', 'thread/turns/list'].includes(entry.method)))

    const pid = entries.find(entry => entry.event === 'start')?.pid
    assert.ok(pid)
    await waitForExit(pid)
  })
}

test('reads a real no-user-message continuation through OpenCodex', async t => {
  const failed = realFailedTurn()
  const continuation = realContinuationTurn()
  const { root, run, logFile } = await startFake(t, work => ({
    thread: { id: SESSION, cwd: work, turns: [failed, continuation] }
  }), { updatedAt: '2026-01-14T22:47:36.833Z' }, 'opencodex')

  const result = await readCompletedNativeTurn(run, root)
  assert.equal(result.turnId, continuation.id)
  assert.equal(result.text, '真实继续结果')
  assert.equal(result.completedAt, undefined)

  const entries = await logEntries(logFile)
  assert.ok(entries.some(entry => entry.event === 'request' && entry.method === 'thread/read'))
  const pid = entries.find(entry => entry.event === 'start')?.pid
  assert.ok(pid)
  await waitForExit(pid)
})

test('closes the app server when validation rejects the turn', async t => {
  const { root, run, logFile } = await startFake(t, work => ({
    thread: { id: SESSION, cwd: work, turns: [originalTurn()] }
  }))

  await assert.rejects(readCompletedNativeTurn(run, root), /没有新的完成回合/)
  const pid = (await logEntries(logFile)).find(entry => entry.event === 'start')?.pid
  assert.ok(pid)
  await waitForExit(pid)
})
