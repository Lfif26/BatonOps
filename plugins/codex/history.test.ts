import test from 'node:test'
import assert from 'node:assert/strict'
import { getSessionAccess, performSessionAction } from './history.ts'

const projectRoot = 'Z:\\project-root-that-is-never-read'
const profile = { id: 'codex', name: 'Codex', adapter: 'codex' }
const run = {
  id: 'R-history',
  sessionId: '0190f5c2-7a3e-7c41-9f0e-2c3d4e5f6a7b',
  profile,
  status: 'succeeded',
  active: false
}

test('normal Codex and OpenCodex thread IDs expose the official native actions', async () => {
  const ids = ['0190f5c2-7a3e-7c41-9f0e-2c3d4e5f6a7b', 'thread-ABC-123']
  for (const adapter of ['codex', 'opencodex']) {
    for (const sessionId of ids) {
      const subject = { ...run, sessionId, profile: { ...profile, adapter } }
      assert.deepEqual(await getSessionAccess(subject, projectRoot), {
        mode: 'native',
        description: '使用 Codex 原生聊天',
        actions: [
          { id: 'open', label: '打开原生聊天' },
          { id: 'copy', label: '复制会话 ID' }
        ]
      })
      assert.deepEqual(await performSessionAction(subject, 'open', projectRoot), {
        kind: 'url',
        url: 'codex://threads/' + sessionId
      })
      assert.deepEqual(await performSessionAction(subject, 'copy', projectRoot), {
        kind: 'copy',
        text: sessionId
      })
    }
  }
})

test('the open result is exactly the official Codex thread link, never a supplied URL', async () => {
  const id = run.sessionId
  const result = await performSessionAction({
    ...run,
    // Unrelated persisted-looking fields must not override the current thread ID.
    threadId: '00000000-0000-0000-0000-000000000000',
    nativeUrl: 'https://example.com/arbitrary'
  } as typeof run, 'open', projectRoot)
  assert.deepEqual(result, { kind: 'url', url: 'codex://threads/' + id })
  const link = new URL(result.url)
  assert.equal(link.protocol, 'codex:')
  assert.equal(link.hostname, 'threads')
  assert.equal(link.pathname, '/' + id)
  assert.equal(link.search, '')
  assert.equal(link.hash, '')
})

test('URLs, paths and control characters are rejected as invalid thread IDs', async () => {
  const invalid = [
    'https://example.com/threads/0190f5c2',
    '\x63odex://threads/0190f5c2',
    'file:///C:/threads/0190f5c2',
    '..\\..\\secrets\\thread',
    '../secrets/thread',
    'C:\\threads\\0190f5c2',
    '/tmp/threads/0190f5c2',
    'threads/0190f5c2',
    'threads\\0190f5c2',
    'thread 0190f5c2',
    'thread_0190f5c2',
    'thread.0190f5c2',
    'thread?owner=other',
    'thread#fragment',
    'thread%2F0190',
    'thread\n0190',
    'thread\r0190',
    'thread\u00000190',
    'thread\u001b[31m'
  ]
  for (const sessionId of invalid) {
    const subject = { ...run, sessionId }
    const access = await getSessionAccess(subject, projectRoot)
    assert.equal(access.mode, 'native')
    assert.match(access.description, /没有可定位/)
    assert.deepEqual(access.actions, [])
    await assert.rejects(performSessionAction(subject, 'open', projectRoot), /没有可定位/)
    await assert.rejects(performSessionAction(subject, 'copy', projectRoot), /没有可定位/)
  }
})

test('an empty or missing thread ID yields no actions and cannot be copied or opened', async () => {
  const missing = [undefined, null, '', '   ', 42, {}]
  for (const sessionId of missing) {
    const subject = { ...run, sessionId } as unknown as typeof run
    assert.deepEqual(await getSessionAccess(subject, projectRoot), {
      mode: 'native',
      description: '该执行没有可定位的原生会话 ID。',
      actions: []
    })
    await assert.rejects(performSessionAction(subject, 'open', projectRoot), /没有可定位/)
    await assert.rejects(performSessionAction(subject, 'copy', projectRoot), /没有可定位/)
  }
})

test('unknown actions are rejected and never become arbitrary URLs', async () => {
  const actions = ['', 'delete', 'OPEN', 'open ', 'https://example.com/threads/' + run.sessionId,
    '\x63odex://threads/another-thread', '../open']
  for (const action of actions) {
    await assert.rejects(performSessionAction(run, action, projectRoot), /不支持的会话操作/)
  }
})
