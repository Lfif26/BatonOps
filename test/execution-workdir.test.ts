import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core } from '../src/core.ts'
import { Registry } from '../src/registry.ts'
import { git } from '../src/git.ts'
import { normalizeExecutionWorkdir, portableWorkdir, resolveExecutionWorkdir,
  resolveRecordedExecutionWorkdir } from '../src/execution-workdir.ts'
import { normalizePreset } from '../src/global-presets.ts'
import type { RunContext } from '../src/contracts.ts'

function project(prefix = 'ao-workdir') {
  const root = mkdtempSync(path.join(tmpdir(), prefix + '-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Workdir'])
  git(root, ['config', 'user.email', 'workdir@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'workdir\n')
  mkdirSync(path.join(root, 'src'), {recursive: true})
  writeFileSync(path.join(root, 'src', 'app.ts'), 'export const app = true\n')
  mkdirSync(path.join(root, 'docs'), {recursive: true})
  writeFileSync(path.join(root, 'docs', 'guide.md'), '# guide\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function registry(plugin: any) {
  const plugins = new Registry()
  plugins.modules.set('dsh', {id: 'dsh', title: 'Workdir fixture', probe: async () => ({available: true, capabilities: []}), ...plugin})
  return plugins
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await delay(25)
  }
  throw new Error('等待 ' + label + ' 超时')
}

test('相对工作目录拒绝绝对、越界、元数据目录和指向外部的目录联接', t => {
  assert.equal(normalizeExecutionWorkdir(undefined), '')
  assert.equal(normalizeExecutionWorkdir(''), '')
  assert.equal(normalizeExecutionWorkdir('.'), '')
  assert.equal(normalizeExecutionWorkdir('./src'), 'src')
  assert.equal(normalizeExecutionWorkdir('src\\app'), 'src/app')
  assert.equal(normalizeExecutionWorkdir('packages/app/'), 'packages/app')
  for (const value of ['C:/outside', 'C:\\outside', '/outside', '////', '\\\\\\\\', '\\\\server\\share',
    '..\\outside', 'src/../../outside', '.ao', '.ao/worktrees/A-1', '.git', '.git/config',
    'src//app', 'src/./app', 'src/../docs']) {
    assert.throws(() => normalizeExecutionWorkdir(value), /相对|越出|元数据|规范化|绝对/, value)
  }
  assert.equal(portableWorkdir('C:/outside'), '')
  assert.equal(portableWorkdir('src'), 'src')

  const root = mkdtempSync(path.join(tmpdir(), 'ao-workdir-roots-'))
  const outside = mkdtempSync(path.join(tmpdir(), 'ao-workdir-outside-'))
  mkdirSync(path.join(root, 'src'))
  mkdirSync(path.join(root, '.ao'))
  const resolved = resolveExecutionWorkdir(root, 'src')
  assert.equal(resolved, realpathSync(path.join(root, 'src')))
  assert.equal(resolveExecutionWorkdir(root, ''), realpathSync(root))
  assert.throws(() => resolveExecutionWorkdir(root, 'missing'), /不存在|不是目录/)
  assert.throws(() => resolveExecutionWorkdir(root, 'C:/outside'), /绝对路径/)

  let junctions = true
  try {
    symlinkSync(outside, path.join(root, 'outside-link'), 'junction')
    symlinkSync(path.join(root, '.ao'), path.join(root, 'metadata-link'), 'junction')
  } catch {
    junctions = false
    t.diagnostic('当前环境不能创建目录联接，跳过联接用例')
  }
  if (junctions) {
    assert.throws(() => resolveExecutionWorkdir(root, 'outside-link'), /联接|之外/)
    assert.throws(() => resolveExecutionWorkdir(root, 'metadata-link'), /元数据/)
  }

  assert.equal(resolveRecordedExecutionWorkdir(root, path.join(root, 'src')), realpathSync(path.join(root, 'src')))
  assert.equal(resolveRecordedExecutionWorkdir(root, null), realpathSync(root))
  assert.throws(() => resolveRecordedExecutionWorkdir(root, 'src'), /无效/)
  if (junctions) {
    assert.throws(() => resolveRecordedExecutionWorkdir(root, path.join(root, 'outside-link')), /联接|之外/)
  }
})

async function closeCore(core: Core) {
  let idle = false
  core.onIdleClose = () => { idle = true }
  await core.request('shutdown', {mode: 'stop'})
  await waitFor(() => idle, 'Core 收尾完成')
  core.store.db.close()
}

test('正常派发使用 src 实际执行目录，恢复与历史沿用同一 Run 快照；Git 交付根仍为工作树根', async t => {
  const seen: Array<{cwd: string; worktree?: string; prompt: string; sessionId?: string}> = []
  const history: Array<{cwd: string; worktree?: string}> = []
  let calls = 0
  const core = new Core(project(), registry({
    async run(ctx: RunContext) {
      calls += 1
      seen.push({cwd: ctx.cwd, worktree: ctx.worktree, prompt: ctx.prompt, sessionId: ctx.sessionId})
      writeFileSync(path.join(ctx.cwd, 'worker-note.txt'), 'worker ' + calls + '\n')
      ctx.emit({type: 'session', sessionId: 'session-workdir', message: 'ready'})
      return {text: '完成 ' + calls, sessionId: 'session-workdir'}
    },
    async getSessionAccess(run: any) {
      history.push({cwd: run.cwd, worktree: run.worktree})
      return {mode: 'fixture', description: 'fixture', actions: []}
    },
  }))
  t.after(() => closeCore(core))
  await core.request('policy.save', {manualAcceptance: true})

  await core.request('profile.save', {id: 'dsh', workdir: './src'})
  assert.equal(core.store.profiles().find(profile => profile.id === 'dsh')?.workdir, 'src')
  assert.equal((await core.request('profiles.state', {})).profiles.find((profile: any) => profile.id === 'dsh')?.workdir, 'src')

  const task = await core.request('task.create', {
    title: '子目录执行', prompt: '在 src 内工作', acceptance: '核对目录', profileId: 'dsh',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => seen.length === 1 && core.store.task(task.id).status === 'review', '首次执行完成')
  await waitFor(() => core.live.size === 0, '首次执行收尾')

  const first = core.store.latest(task.id)
  const expectedRoot = realpathSync(first.cwd)
  const expectedWorkdir = realpathSync(path.join(first.cwd, 'src'))
  assert.ok(first.cwd.includes(path.join('.ao', 'worktrees', 'A-')), 'Git 交付根应为独立工作树')
  assert.equal(seen[0].worktree, first.cwd)
  assert.equal(seen[0].cwd, expectedWorkdir)
  assert.equal(first.workdir, expectedWorkdir)
  assert.equal(first.profile.workdir, 'src')
  assert.match(seen[0].prompt, new RegExp('工作目录\\n' + expectedWorkdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(seen[0].prompt, new RegExp('Git 工作树\\n' + expectedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(realpathSync(git(first.cwd, ['rev-parse', '--show-toplevel'])), expectedRoot)
  assert.equal(core.snapshot().runs.find((run: any) => run.id === first.id)?.workdir, expectedWorkdir)

  // 质量/Git 角色读取的仍是独立工作树根上的已审文件树。
  const reviewed = await core.request('task.review', {id: task.id})
  assert.match(reviewed.stat, /src[\\/]worker-note\.txt/)

  await core.request('profile.save', {id: 'dsh', workdir: 'docs'})
  assert.equal(core.store.profiles().find(profile => profile.id === 'dsh')?.workdir, 'docs')
  await core.request('task.resume', {id: task.id, fromRunId: first.id, text: '继续原会话'})
  await waitFor(() => seen.length === 2 && core.store.latest(task.id).id !== first.id &&
    core.store.latest(task.id).status === 'succeeded', '恢复执行完成')

  const resumed = core.store.latest(task.id)
  assert.equal(seen[1].sessionId, 'session-workdir')
  assert.equal(seen[1].cwd, expectedWorkdir, '恢复应沿用 Run 记录的实际执行目录')
  assert.equal(seen[1].worktree, first.cwd)
  assert.equal(resumed.workdir, expectedWorkdir)
  assert.equal(resumed.cwd, first.cwd)
  assert.equal(resumed.profile.workdir, 'src', '恢复使用该 Run 的执行配置快照')

  await core.request('run.history', {id: first.id})
  await core.request('run.history', {id: resumed.id})
  assert.equal(history.length, 2)
  for (const entry of history) {
    assert.equal(entry.cwd, expectedWorkdir)
    assert.equal(entry.worktree, first.cwd)
  }
})

test('默认配置与旧 Run 仍从独立工作树根启动，历史也回到原目录', async t => {
  const seen: Array<{cwd: string; worktree?: string}> = []
  const history: Array<{cwd: string; worktree?: string}> = []
  const core = new Core(project(), registry({
    async run(ctx: RunContext) {
      seen.push({cwd: ctx.cwd, worktree: ctx.worktree})
      return {text: 'ok', sessionId: 'session-default'}
    },
    async getSessionAccess(run: any) {
      history.push({cwd: run.cwd, worktree: run.worktree})
      return {mode: 'fixture', description: 'fixture', actions: []}
    },
  }))
  t.after(() => closeCore(core))
  await core.request('policy.save', {manualAcceptance: true})

  const task = await core.request('task.create', {
    title: '默认目录', prompt: '默认执行', acceptance: '核对', profileId: 'dsh',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => seen.length === 1 && core.store.task(task.id).status === 'review', '默认执行完成')
  await waitFor(() => core.live.size === 0, '默认执行收尾')
  const first = core.store.latest(task.id)
  assert.equal(seen[0].cwd, realpathSync(first.cwd))
  assert.equal(seen[0].worktree, first.cwd)
  assert.equal(first.workdir, realpathSync(first.cwd))

  // 模拟旧 Run：没有 workdir 字段时续聊仍使用原 cwd（独立工作树根）。
  core.store.db.prepare('UPDATE runs SET workdir=NULL WHERE id=?').run(first.id)
  await core.request('task.resume', {id: task.id, fromRunId: first.id, text: '旧记录恢复'})
  await waitFor(() => seen.length === 2 && core.store.latest(task.id).status === 'succeeded', '旧 Run 恢复完成')
  const resumed = core.store.latest(task.id)
  assert.equal(seen[1].cwd, realpathSync(first.cwd))
  assert.equal(seen[1].worktree, first.cwd)
  assert.equal(resumed.workdir, realpathSync(first.cwd))
  assert.equal(resumed.cwd, first.cwd)

  await core.request('run.history', {id: first.id})
  assert.equal(history[0].cwd, first.cwd)
  assert.equal(history[0].worktree, first.cwd)
})

test('无效目录不会启动 Worker，配置与共享预设拒绝不可移植目录', async t => {
  let calls = 0
  const core = new Core(project(), registry({
    async run() {
      calls += 1
      return {text: 'should not run'}
    },
  }))
  t.after(() => { try { core.store.db.close() } catch {} })

  for (const workdir of ['C:/outside', '/outside', '../outside', '.ao', '.git']) {
    await assert.rejects(core.request('profile.save', {id: 'dsh', workdir}), /相对|越出|元数据|绝对/)
  }
  await core.request('profile.save', {id: 'dsh', workdir: 'missing'})
  const task = await core.request('task.create', {
    title: '无效目录', prompt: '不应启动', acceptance: '核对', profileId: 'dsh',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => core.store.task(task.id).status === 'failed', '无效目录执行失败')
  assert.equal(calls, 0, '无效工作目录不能调用 Harness')
  assert.match(core.store.latest(task.id).error, /工作目录|不存在|不是目录/)
  assert.equal(core.store.latest(task.id).status, 'failed')

  const portable = normalizePreset({id: 'p', name: 'P', adapter: 'dsh', revision: 1, workdir: 'C:\\outside'})
  assert.ok(portable)
  assert.equal(portable?.workdir, undefined, '共享预设不能携带本机绝对目录')
  const relative = normalizePreset({id: 'p', name: 'P', adapter: 'dsh', revision: 1, workdir: './src\\app'})
  assert.equal(relative?.workdir, 'src/app')
})

test('旧数据库打开时补齐 runs.workdir，旧 Run 记录保留为空', async t => {
  const root = project('ao-workdir-legacy')
  const first = new Core(root, registry({async run() { return {text: 'ok', sessionId: 'session-legacy'} }}))
  await first.request('profile.save', {id: 'dsh', workdir: 'src'})
  const task = await first.request('task.create', {title: '旧库', prompt: '旧库', acceptance: '核对', profileId: 'dsh'})
  await first.request('task.dispatch', {id: task.id})
  await waitFor(() => first.store.task(task.id).status === 'review', '旧库执行完成')
  first.store.db.close()

  const {DatabaseSync} = await import('node:sqlite')
  const db = new DatabaseSync(path.join(root, '.ao', 'state.sqlite'))
  db.exec('ALTER TABLE runs DROP COLUMN workdir')
  db.close()

  const reopened = new Core(root, registry({async run() { return {text: 'ok'} }}))
  t.after(() => { try { reopened.store.db.close() } catch {} })
  const columns = reopened.store.db.prepare('PRAGMA table_info(runs)').all().map((column: any) => String(column.name))
  assert.ok(columns.includes('workdir'))
  assert.equal(reopened.store.latest(task.id).workdir, null)
  assert.ok(existsSync(reopened.store.latest(task.id).cwd))
})
