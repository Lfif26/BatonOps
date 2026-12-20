import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { getSessionAccess, performSessionAction } from './native.ts'
import adapter from './adapter.ts'
import { model } from './test/model.ts'
import { installation } from './runtime.ts'

function logPath(home: string, cwd: string, id: string) {
  const key = cwd.replace(/[\\/:]+/g, '-').replace(/[^A-Za-z0-9._-]/g,
    c => '~' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')).replace(/^-+/, '')
  return join(home, 'sessions', '--' + key.slice(0, 251) + '--', id, 'session.v4.jsonl.zstd')
}

test('exact multi-frame history, privacy, identity, active and cancelled gates', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-entry-')))
  t.after(() => rm(cwd, {recursive:true,force:true,maxRetries:3}))
  const home = join(cwd, 'home')
  const id = 'session-fixture'
  const file = logPath(home, cwd, id)
  const profile = { id: 'p', name: 'DSH', adapter: 'dsh', home }
  const run = { id: 'r', status: 'cancelled', active: false, sessionId: id, profile, cwd }
  const header = { type: 'session', version: 4, id, cwd, createdAt: 5 }
  const frame = (row: object) => zstdCompressSync(JSON.stringify(row) + '\n')
  const message = (kind: string, text: string) => ({ type: 'user/message', time: 6,
    data: { source: { kind }, content: [{ type: 'text', text }] } })
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, Buffer.concat([frame(header), frame(message('runtime-context', 'private')),
    frame(message('user', '测试 \x73k-abcdefghijklmno'))]))
  const access = await getSessionAccess(run, cwd)
  assert.equal(access.transcript, '用户\n测试 [已隐藏]')
  assert.deepEqual(access.actions.map(x => x.id), ['desktop-import'])
  await assert.rejects(performSessionAction(run, 'native-web', cwd), /取消/)
  await assert.rejects(performSessionAction({ ...run, status: 'lost', active: true }, 'native-web', cwd))
  assert.deepEqual((await getSessionAccess({ ...run, sessionId: '../elsewhere' }, cwd)).actions, [])
  await writeFile(file, frame({ ...header, id: 'different' }))
  assert.deepEqual((await getSessionAccess(run, cwd)).actions, [])
})

test('native history follows the Run real working directory, not the Git worktree root', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workdir-')))
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:3}))
  const cwd = join(root, 'src')
  await mkdir(cwd)
  const home = join(root, 'home')
  const id = 'session-workdir'
  const file = logPath(home, cwd, id)
  const profile = { id: 'p', name: 'DSH', adapter: 'dsh', home }
  const run = { id: 'r', status: 'cancelled', active: false, sessionId: id, profile, cwd, worktree: root }
  const header = { type: 'session', version: 4, id, cwd, createdAt: 5 }
  const frame = (row: object) => zstdCompressSync(JSON.stringify(row) + '\n')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, Buffer.concat([frame(header), frame({ type: 'user/message', time: 6,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'recorded in src' }] } })]))
  const access = await getSessionAccess(run, root)
  assert.equal(access.transcript, '用户\nrecorded in src')
  const rootKeyView = await getSessionAccess({ ...run, cwd: root }, root)
  assert.equal(rootKeyView.transcript, undefined, 'The worktree root must not locate a subdirectory session log')
  await rename(cwd, join(root, 'moved'))
  const archived = {...run, status: 'succeeded', cwd: root, recordedCwd: cwd}
  const history = await getSessionAccess(archived, root)
  assert.equal(history.transcript, access.transcript)
  assert.deepEqual(history.actions.map(item => item.id), ['desktop-import'])
  await assert.rejects(performSessionAction(archived, 'native-web', root), /不可用/)
})

test('native Web browser sends a second turn to a loopback model on the original log and releases the lease', {
  skip: !process.env.DSH_NATIVE_PLAYWRIGHT || process.env.DSH_NATIVE_ACCEPT !== '1', timeout: 100000,
}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-native-synthetic-')))
  const home = join(cwd, 'home')
  await mkdir(home)
  execFileSync('git', ['init', '--quiet', cwd])
  const profile = { id: 'synthetic', name: 'DSH', adapter: 'dsh', home, provider: 'deepseek-official', permissionMode: 'read-only' as const }
  const calls: string[] = []
  const server = await model(body => {
    calls.push(JSON.stringify(body.messages))
    return calls.length === 1 ? 'NATIVE_FIXTURE_FIRST_REPLY' : 'NATIVE_FIXTURE_SECOND_REPLY'
  })
  const saved = { ...process.env }
  process.env.DEEPSEEK_BASE_URL = server.url
  process.env.DEEPSEEK_API_KEY = 'local-test-only'
  t.after(async () => {
    await server.close()
    for (const name of ['DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY']) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]
    }
  })
  const first = await adapter.run({ cwd, profile, prompt: 'NATIVE_FIXTURE_FIRST', signal: AbortSignal.timeout(50000),
    emit() {}, bind() {} })
  assert.equal(first.text, 'NATIVE_FIXTURE_FIRST_REPLY')
  const id = first.sessionId!
  const file = logPath(home, cwd, id)
  const key = createHash('sha256').update(resolve(home).toLowerCase() + '\0' + id.toLowerCase()).digest('hex')
  const runtime = installation()
  const helper = fileURLToPath(new URL('../dsh-native/verify.mjs', import.meta.url))
  const proc = spawn(runtime.exe, ['--expose-internals', helper, runtime.cli, dirname(file), key], {
    cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  t.after(() => proc.kill())
  let result: any
  proc.on('message', message => { result = message })
  const code = await new Promise((ok, fail) => { proc.on('exit', ok); proc.on('error', fail) })
  assert.equal(code, 0, '原生界面未通过 ' + (result?.failed ?? '启动'))
  assert.equal(result.sameId, id)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].includes('NATIVE_FIXTURE_FIRST_REPLY') && calls[1].includes('NATIVE_FIXTURE_FOLLOWUP'))
  const run = { id: 'test', cwd, profile, status: 'succeeded', sessionId: id, active: false }
  const access = await getSessionAccess(run, cwd)
  assert.match(access.transcript!, /NATIVE_FIXTURE_SECOND_REPLY/)
  const { createServer } = await import('node:net')
  const check = createServer()
  await new Promise<void>((ok, fail) => { check.once('error', fail); check.listen('\\\\.\\pipe\\orchestrator-dsh-' + key, ok) })
  await new Promise<void>(ok => check.close(() => ok()))
})
