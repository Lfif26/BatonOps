import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'
import { call } from '../src/transport.mjs'
import {
  PROJECT_BRIEF_LIMITS,
  WORKER_SUBAGENT_POLICY,
  WORKER_TEST_POLICY,
  WORKER_WINDOWS_SERIAL_POLICY,
  briefCommand,
  buildProjectBrief,
  buildWorkerPrompt,
  formatProjectBrief,
  relatedTaskBriefs,
} from '../src/project-brief.ts'

const app = fileURLToPath(new URL('..', import.meta.url))
const cliEntry = path.join(app, 'src', 'cli.ts')

function shellQuote(value: string, platform = process.platform) {
  return platform === 'win32'
    ? "'" + value.replace(/['‘’‚‛]/g, character => character + character) + "'"
    : "'" + value.replaceAll("'", "'\\''") + "'"
}

function briefCommandFor(projectRoot: string, json = false, platform = process.platform) {
  const root = realpathSync(projectRoot)
  const command = 'node --disable-warning=ExperimentalWarning ' + shellQuote(cliEntry, platform) +
    ' brief --project ' + shellQuote(root, platform)
  return json ? command + ' --json' : command
}

function currentPlatformShell(command: string, cwd: string) {
  return process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
      {cwd, encoding: 'utf8', windowsHide: true, timeout: 30000})
    : execFileSync('sh', ['-c', command], {cwd, encoding: 'utf8', timeout: 30000})
}

function posixShell(): string | null {
  if (process.platform !== 'win32') return 'sh'
  const gitRoot = path.resolve(git(process.cwd(), ['--exec-path']), '..', '..', '..')
  for (const candidate of [path.join(gitRoot, 'bin', 'bash.exe'), path.join(gitRoot, 'usr', 'bin', 'bash.exe')]) {
    if (existsSync(candidate)) return candidate
  }
  try {
    execFileSync('bash', ['-c', 'exit 0'], {windowsHide: true, stdio: 'ignore'})
    return 'bash'
  } catch {
    return null
  }
}

function queryCommands(prompt: string) {
  const guidance = prompt.split('\n').find(line => line.startsWith('按需查询'))
  assert.ok(guidance, '派单提示缺少按需查询指引')
  const plainStart = guidance.indexOf('需要时运行 ') + '需要时运行 '.length
  const plainEnd = guidance.indexOf(' 查询（', plainStart)
  const jsonStart = plainEnd + ' 查询（'.length
  const jsonEnd = guidance.indexOf(' 输出结构化结果）', jsonStart)
  assert.ok(plainEnd > plainStart && jsonEnd > jsonStart, guidance)
  return {
    guidance,
    plainCommand: guidance.slice(plainStart, plainEnd),
    jsonCommand: guidance.slice(jsonStart, jsonEnd),
  }
}

function repository() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-project-brief-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'AO Fixture'])
  git(dir, ['config', 'user.email', 'fixture@localhost'])
  return dir
}

function put(root: string, file: string, text: string) {
  const target = path.join(root, ...file.split('/'))
  mkdirSync(path.dirname(target), {recursive: true})
  writeFileSync(target, text)
}

function commit(root: string, message: string) {
  git(root, ['add', '-A'])
  git(root, ['commit', '-m', message])
  return git(root, ['rev-parse', 'HEAD'])
}

async function waitFor(check: () => boolean, label: string, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    if (check()) return
    await delay(10)
  }
  throw new Error(label)
}

function reviewSettled(core: Core, taskId: string) {
  return core.store.task(taskId).status === 'review' &&
    ![...core.live.values()].some(run => run.taskId === taskId)
}

async function closeCore(core: Core) {
  if (!core.store.db.isOpen) return
  let idle = false
  core.onIdleClose = () => { idle = true }
  await core.request('shutdown', {mode: 'stop'})
  await waitFor(() => idle, '测试 Core 未完成收尾', 1500)
  core.store.db.close()
}

function removeFixture(root: string) {
  return rm(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 100})
}

test('项目导览按真实工作树基线复用有界索引，只补真实增量与相关工单', () => {
  const root = repository()
  const worktree = path.join(path.dirname(root), path.basename(root) + '-task')
  put(root, 'README.md', 'fixture\n')
  put(root, 'docs/开发计划.md', '# plan\n')
  put(root, 'package.json', '{}\n')
  put(root, 'src/index.ts', 'export const value = 1\n')
  put(root, 'src/core.ts', 'export const core = true\n')
  put(root, 'test/sample.test.ts', '// fixture\n')
  put(root, '.ao/worktrees/A-other/private.md', 'other session\n')
  const firstHead = commit(root, 'first baseline')
  git(root, ['worktree', 'add', '-b', 'task-worktree', worktree, firstHead])

  const tasks = [
    {id: 'T-current', title: '开发导览', status: 'running', prompt: '本单内部说明', acceptance: '通过',
      dependencies: ['T-dep'], parentId: 'T-parent'},
    {id: 'T-parent', title: '父级计划', status: 'done', prompt: '父级私密提示', result: '父级私密结果'},
    {id: 'T-dep', title: '前置接口', status: 'done', prompt: '依赖私密提示'},
    {id: 'T-child', title: '返工子单', status: 'queued', sourceTaskId: 'T-current', prompt: '子单私密提示'},
    {id: 'T-other', title: '其他会话', status: 'running', prompt: '其他会话私密资料', result: '不可见结果'},
  ]
  const related = relatedTaskBriefs(tasks, 'T-current')
  assert.deepEqual(related.map(task => task.id), ['T-parent', 'T-dep', 'T-child'])
  assert.ok(related.every(task => !('prompt' in task) && !('result' in task)))

  const first = buildProjectBrief({cwd: worktree, projectRoot: root, relatedTasks: related})
  assert.equal(first.baseline.head, firstHead)
  assert.equal(first.worktree, path.resolve(worktree))
  assert.deepEqual(first.index.entries.slice(0, 3), ['README.md', 'docs/开发计划.md', 'package.json'])
  assert.ok(first.index.entries.includes('src/index.ts'))
  assert.ok(first.index.entries.includes('test/sample.test.ts'))
  assert.ok(first.index.entries.length <= first.limits.entries)
  assert.ok(first.index.entries.every(file => !file.includes('.ao/')))
  assert.match(first.changes.reason, /首轮/)

  const reused = buildProjectBrief({cwd: worktree, projectRoot: root, relatedTasks: related})
  assert.equal(reused.index.reused, true, '同基线应复用有界入口索引')

  put(root, 'src/index.ts', 'export const value = 2\n')
  put(root, 'src/new.ts', 'export const added = true\n')
  const secondHead = commit(root, 'second baseline')
  put(root, 'src/local.ts', 'local only\n')
  put(root, '.env', 'TOKEN=do-not-list\n')
  put(root, '.ao/worktrees/A-private/private.md', 'private\n')
  const next = buildProjectBrief({cwd: root, projectRoot: root, previousRef: firstHead, relatedTasks: related})
  assert.equal(next.baseline.head, secondHead)
  assert.equal(next.changes.from, firstHead)
  assert.ok(next.changes.changes.some(change => change.path === 'src/index.ts' && change.status.startsWith('M')))
  assert.ok(next.changes.changes.some(change => change.path === 'src/new.ts' && change.status.startsWith('A')))
  assert.ok(next.changes.changes.some(change => change.path === 'src/local.ts' && change.source === 'working-tree'))
  assert.ok(next.changes.changes.every(change => change.path !== '.env' && !change.path.startsWith('.ao/')))

  const task = {id: 'T-current', title: '开发导览', prompt: '完成程序化导览', acceptance: '导览和增量可复核'}
  const freshPrompt = buildWorkerPrompt({mode: 'new', rolePrompt: '角色说明', task, cwd: root, brief: next,
    extra: '补充说明', previousResult: '本单上次结果'})
  assert.match(freshPrompt, /项目导览/)
  assert.match(freshPrompt, /前置接口/)
  assert.ok(freshPrompt.includes(briefCommandFor(root)))
  assert.ok(freshPrompt.includes(WORKER_TEST_POLICY))
  assert.ok(!freshPrompt.includes('- README.md'))
  assert.ok(!freshPrompt.includes('- package.json'))
  assert.ok(!freshPrompt.includes('- test/sample.test.ts'))
  assert.ok(!freshPrompt.includes('其他会话私密资料'))
  assert.ok(!freshPrompt.includes('不可见结果'))
  assert.ok(!freshPrompt.includes('.ao/'))

  const resumed = buildWorkerPrompt({mode: 'resume', task, cwd: root, brief: next, extra: '继续当前会话',
    hasResumableSession: true})
  assert.match(resumed, /同树恢复 · 增量上下文/)
  assert.match(resumed, /src\/new\.ts/)
  assert.match(resumed, /^沿用工单  T-current  开发导览$/m)
  assert.match(resumed, /上一基线  /)
  assert.ok(!resumed.includes('任务原文'))
  assert.ok(!resumed.includes(task.prompt))
  assert.ok(!resumed.includes(task.acceptance))
  assert.ok(resumed.includes('工作目录\n' + path.resolve(root)))
  assert.ok(resumed.includes(briefCommandFor(root)))
  assert.ok(resumed.includes(briefCommandFor(root, true)))
  assert.ok(!resumed.includes('入口索引'))
  assert.ok(!resumed.includes('- README.md'))
  assert.ok(!resumed.includes('- package.json'))
  assert.ok(!resumed.includes('- test/sample.test.ts'))
  assert.ok(!resumed.includes(WORKER_TEST_POLICY))
  assert.ok(!resumed.includes(WORKER_SUBAGENT_POLICY))
  const explicit = formatProjectBrief(next)
  assert.match(explicit, /相关工单/)
  assert.match(explicit, /入口索引/)
  assert.ok(explicit.includes('- README.md'))
  assert.ok(explicit.includes('- package.json'))
  const serialized = JSON.parse(JSON.stringify(next))
  assert.deepEqual(serialized.index.entries.slice(0, 3), ['README.md', 'docs/开发计划.md', 'package.json'])
  assert.equal(serialized.index.total, next.index?.total)

  const dispatchBrief = buildProjectBrief({cwd: root, projectRoot: root, previousRef: firstHead,
    relatedTasks: related, includeIndex: false})
  assert.equal(dispatchBrief.index, undefined)
  const dispatchPrompt = buildWorkerPrompt({mode: 'new', task, cwd: root, brief: dispatchBrief})
  assert.ok(dispatchPrompt.includes(briefCommandFor(root)))
  assert.ok(!dispatchPrompt.includes('- README.md'))
})

test('Worker 派单区分同会话续聊和无历史的新会话，并按实际路由给出护栏', () => {
  const root = path.join(tmpdir(), 'ao-brief-prompt-only')
  const cwd = path.join(root, 'src')
  const head = 'a'.repeat(40)
  const brief = {
    version: 1 as const, generatedAt: '2026-01-01T00:00:00Z', projectName: '提示夹具',
    projectRoot: root, worktree: root,
    baseline: {available: true, root, head, short: head.slice(0, 12), reason: ''},
    changes: {available: true, from: head, to: head, reason: '', changes: [], total: 0, truncated: false},
    relatedTasks: [],
    limits: PROJECT_BRIEF_LIMITS,
  }
  const task = {id: 'T-prompt', title: '任务标题\n第二行', prompt: '仅原工单的完整任务正文', acceptance: '仅原工单的具体验收正文'}
  const base = {task, cwd, worktree: root, brief}
  const concise = buildWorkerPrompt({...base, mode: 'resume', hasResumableSession: true})
  assert.match(concise, /^请继续办理当前工单。\n/)
  assert.match(concise, /^沿用工单  T-prompt  任务标题 第二行$/m)
  assert.ok(concise.includes('工作目录\n' + cwd + '\nGit 工作树\n' + root))
  for (const omitted of [task.prompt, task.acceptance, WORKER_TEST_POLICY, WORKER_SUBAGENT_POLICY, 'git commit']) {
    assert.ok(!concise.includes(omitted), '同会话不重发: ' + omitted)
  }
  assert.doesNotMatch(concise, /^增量  /m)
  const nextHead = 'b'.repeat(40)
  const changed = buildWorkerPrompt({...base, mode: 'resume', hasResumableSession: true, extra: '继续做测试',
    brief: {...brief, baseline: {...brief.baseline, head: nextHead, short: nextHead.slice(0, 12)},
      changes: {...brief.changes, to: nextHead}}})
  assert.match(changed, /^继续做测试\n/)
  assert.match(changed, /^上一基线  a{12}$/m)
  assert.match(changed, /^当前基线  b{12}$/m)

  for (const fresh of [
    buildWorkerPrompt({...base, mode: 'new'}),
    buildWorkerPrompt({...base, mode: 'resume', hasResumableSession: false}),
    buildWorkerPrompt({...base, mode: 'resume'}),
    buildWorkerPrompt({...base, mode: 'new', adapter: 'codex', model: 'gpt-6.2-astra'}),
    buildWorkerPrompt({...base, mode: 'resume', hasResumableSession: false, adapter: 'opencodex'}),
  ]) {
    assert.ok(fresh.includes(task.prompt))
    assert.ok(fresh.includes('验收条件\n' + task.acceptance))
    assert.ok(fresh.includes(WORKER_TEST_POLICY))
    assert.ok(fresh.includes(WORKER_SUBAGENT_POLICY))
    assert.match(fresh, /不要在工作树内手工执行.*git commit/)
    assert.match(fresh, /改动保持未提交状态/)
  }

  const readonly = buildWorkerPrompt({...base, mode: 'new', isolation: 'shared-readonly', cwd: root})
  assert.match(readonly, /共享只读/)
  assert.doesNotMatch(readonly, /git commit|改动保持未提交状态/)
  for (const route of [{adapter: 'dsh'}, {model: 'deepseek-v4'}, {adapter: 'opencodex', profileId: 'codex-ds-xhigh'}]) {
    for (const mode of ['new', 'resume'] as const) {
      const ds = buildWorkerPrompt({...base, ...route, mode, hasResumableSession: false})
      assert.ok(!ds.includes(WORKER_SUBAGENT_POLICY))
      assert.ok(ds.includes(WORKER_TEST_POLICY))
    }
  }
})

test('只有 git init 的仓库可显式 brief，且不创建提交或切换分支', {timeout: 60000}, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-project-brief-zero-'))
  git(root, ['init', '-b', 'main'])
  put(root, 'README.md', 'empty fixture\n')
  const cli = path.join(fileURLToPath(new URL('..', import.meta.url)), 'src', 'cli.ts')
  const run = (...args: string[]) => execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'brief', '--project', root, ...args],
    {cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000})

  const brief = JSON.parse(run('--json'))
  assert.equal(brief.baseline.available, false)
  assert.equal(brief.baseline.head, null)
  assert.deepEqual(brief.index.entries, ['README.md'])
  assert.match(brief.baseline.reason, /尚无 Git 提交/)
  assert.match(brief.index.reason, /没有可用提交/)
  assert.match(run(), /暂无可用提交/)
  assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.throws(() => git(root, ['rev-parse', '--verify', 'HEAD']), /single revision|unknown revision/)
  assert.equal(git(root, ['status', '--porcelain']), '?? README.md')
})

test('只有 git init 的仓库可派单，旧基线失效时降级为当前状态', async t => {
  const empty = mkdtempSync(path.join(tmpdir(), 'ao-project-brief-empty-'))
  git(empty, ['init', '-b', 'main'])
  put(empty, 'README.md', 'empty fixture\n')
  put(empty, 'staged.txt', 'staged fixture\n')
  git(empty, ['add', 'staged.txt'])
  assert.throws(() => git(empty, ['rev-parse', '--verify', 'HEAD']), /single revision|unknown revision/)
  const prompts: string[] = []
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh',
    title: 'Empty Fixture',
    probe: async () => ({available: true, capabilities: []}),
    run: async ctx => {
      prompts.push(ctx.prompt)
      return {text: '完成', sessionId: 'empty-session'}
    },
  })
  const core = new Core(empty, registry)
  t.after(() => core.store.db.close())
  const task = await core.request('task.create', {
    title: '空基线派单', prompt: '核对 README.md', acceptance: '仍可派发', profileId: 'dsh',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => ['review', 'failed'].includes(core.store.task(task.id).status), '零提交派单未结束')
  const firstRun = core.store.latest(task.id)
  assert.equal(firstRun.status, 'succeeded', firstRun.error)
  assert.equal(prompts.length, 1)
  assert.equal(firstRun.branch, 'ao/' + firstRun.attemptId.toLowerCase())
  assert.equal(firstRun.target, 'main')
  assert.equal(git(firstRun.cwd, ['rev-parse', 'HEAD']), firstRun.base)
  assert.equal(git(firstRun.cwd, ['ls-tree', '--name-only', 'HEAD']), '')
  assert.ok(!existsSync(path.join(firstRun.cwd, 'README.md')))
  assert.ok(!existsSync(path.join(firstRun.cwd, 'staged.txt')))
  assert.equal(git(empty, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.throws(() => git(empty, ['rev-parse', '--verify', 'HEAD']), /single revision|unknown revision/)
  assert.equal(git(empty, ['status', '--porcelain']).replaceAll('\r\n', '\n'), 'A  staged.txt\n?? README.md')
  const {revision} = await core.request('task.review', {id: task.id})
  assert.equal(revision, firstRun.base + '/' + git(firstRun.cwd, ['rev-parse', 'HEAD^{tree}']))
  assert.ok(prompts[0].includes('Git 基线  ' + firstRun.base.slice(0, 12)))
  assert.ok(prompts[0].includes(firstRun.workdir))
  assert.ok(prompts[0].includes('核对 README.md\n\n验收条件\n仍可派发'))
  assert.ok(prompts[0].includes(briefCommandFor(empty)))
  assert.ok(!prompts[0].includes('- README.md'))

  const root = repository()
  put(root, 'README.md', 'fixture\n')
  commit(root, 'baseline')
  const stale = buildProjectBrief({cwd: root, previousRef: 'f'.repeat(40)})
  assert.equal(stale.changes.available, true)
  assert.equal(stale.changes.from, null)
  assert.match(stale.changes.reason, /旧基线提交已失效/)
  assert.ok(existsSync(path.join(root, 'README.md')))
})

test('Core 新工单带项目导览和测试边界，同会话恢复不重发', async t => {
  const root = repository()
  put(root, 'README.md', 'fixture\n')
  put(root, 'src/index.ts', 'export const value = 1\n')
  commit(root, 'baseline')
  const prompts: string[] = []
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh',
    title: 'Fixture',
    probe: async () => ({available: true, capabilities: []}),
    run: async ctx => {
      prompts.push(ctx.prompt)
      return {text: '完成', sessionId: 'native-project-brief'}
    },
  })
  const core = new Core(root, registry)
  t.after(async () => {
    await closeCore(core)
    await removeFixture(root)
  })

  const dependency = await core.request('task.create', {
    title: '前置接口', prompt: '依赖说明', acceptance: '接口可用', profileId: 'dsh',
  })
  core.store.markTask(dependency.id, 'done')
  const task = await core.request('task.create', {
    title: '开发导览', prompt: '当前工单说明', acceptance: '导览可复核', profileId: 'dsh',
    dependencies: [dependency.id],
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => prompts.length === 1 && reviewSettled(core, task.id), '首轮执行未完成')
  assert.match(prompts[0], /项目导览/)
  assert.match(prompts[0], /前置接口/)
  assert.ok(prompts[0].includes(WORKER_TEST_POLICY))

  const firstRun = core.store.latest(task.id)
  await core.request('task.resume', {id: task.id, text: '接续当前会话', fromRunId: firstRun.id})
  await waitFor(() => prompts.length === 2 && reviewSettled(core, task.id), '同树恢复未完成')
  assert.match(prompts[1], /同树恢复 · 增量上下文/)
  assert.ok(prompts[1].includes('接续当前会话'))
  assert.ok(prompts[1].includes('沿用工单  ' + task.id + '  ' + task.title))
  assert.ok(!prompts[1].includes('当前工单说明'))
  assert.ok(!prompts[1].includes('导览可复核'))
  assert.ok(prompts[1].includes('工作目录\n' + firstRun.cwd))
  assert.ok(prompts[1].includes(briefCommandFor(root)))
  assert.ok(!prompts[1].includes('入口索引'))
  assert.ok(!prompts[1].includes('- README.md'))
  assert.ok(!prompts[1].includes('- src/index.ts'))
  assert.ok(!prompts[1].includes(WORKER_TEST_POLICY))
  assert.ok(!prompts[1].includes(WORKER_SUBAGENT_POLICY))
  assert.doesNotMatch(prompts[1], /^增量  /m)
  assert.equal(core.store.latest(task.id).cwd, firstRun.cwd)
})

test('显式 ao brief 保留有界入口索引和 JSON', () => {
  const root = repository()
  put(root, 'README.md', 'fixture\n')
  put(root, 'package.json', '{}\n')
  put(root, 'docs/开发计划.md', '# plan\n')
  put(root, '.env', 'TOKEN=do-not-list\n')
  commit(root, 'baseline')
  const app = fileURLToPath(new URL('..', import.meta.url))
  const cli = path.join(app, 'src', 'cli.ts')
  const run = (...args: string[]) => execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, 'brief', '--project', root, ...args],
    {cwd: app, encoding: 'utf8', windowsHide: true})

  const brief = JSON.parse(run('--json'))
  assert.equal(brief.projectRoot, path.resolve(root))
  assert.equal(brief.index.total, 3)
  assert.deepEqual(brief.index.entries, ['README.md', 'docs/开发计划.md', 'package.json'])
  assert.equal(brief.limits.entries, 120)
  assert.ok(!brief.index.entries.some((file: string) => file === '.env'))

  const text = run()
  assert.match(text, /入口索引  3\/3/)
  assert.ok(text.includes('- README.md'))
  assert.ok(!text.includes('- .env'))
})

test('Worker 查询指引支持含空格、单引号和 $release 的路径', {timeout: 120000}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), "ao brief path with space ' $release "))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  put(root, 'README.md', 'fixture\n')
  put(root, 'docs/开发计划.md', '# plan\n')
  put(root, 'src/index.ts', 'export const value = 1\n')
  const head = commit(root, 'baseline')

  const calls: Array<{prompt: string, cwd: string, worktree: string}> = []
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh',
    title: 'Space Path Fixture',
    probe: async () => ({available: true, capabilities: []}),
    run: async ctx => {
      calls.push({prompt: ctx.prompt, cwd: ctx.cwd, worktree: ctx.worktree})
      return {text: '完成', sessionId: 'space-path-session'}
    },
  })
  const core = new Core(root, registry)
  let service: ChildProcess | null = null
  t.after(async () => {
    await closeCore(core)
    const child = service
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = () => child.exitCode !== null || child.signalCode !== null
      try {
        await call(root, 'shutdown', {mode: 'stop'}, 3000)
        await waitFor(exited, '临时项目服务未正常退出', 500)
      } finally {
        if (!exited()) {
          child.kill('SIGKILL')
          await waitFor(exited, '临时项目服务仍未退出', 500)
        }
        await removeFixture(root)
      }
    } else {
      await removeFixture(root)
    }
  })

  const task = await core.request('task.create', {
    title: '空间路径查询', prompt: '核对 README.md 与 src/index.ts',
    acceptance: '任务查询命中主项目和本工单', profileId: 'dsh',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => calls.length === 1 && reviewSettled(core, task.id), '空间路径派单未完成')
  const worker = calls[0]
  const guidance = worker.prompt.split('\n').find(line => line.startsWith('按需查询'))
  assert.ok(guidance, '派单提示缺少按需查询指引')
  const rootPath = realpathSync(root)
  assert.ok(guidance.includes(briefCommandFor(root)))
  assert.ok(guidance.includes(briefCommandFor(root, true)))
  assert.ok(guidance.includes('--project'), guidance)
  assert.ok(!guidance.includes('"'), guidance)
  assert.ok(guidance.includes(shellQuote(rootPath)), guidance)
  assert.ok(guidance.includes('$release'), guidance)
  assert.ok(guidance.includes("''"), guidance)
  assert.ok(!worker.prompt.includes('- README.md'))
  assert.ok(!worker.prompt.includes('- src/index.ts'))
  assert.ok(!worker.prompt.includes('- docs/开发计划.md'))

  const cli = path.join(app, 'src', 'cli.ts')
  const plainStart = guidance.indexOf('需要时运行 ') + '需要时运行 '.length
  const plainEnd = guidance.indexOf(' 查询（', plainStart)
  const jsonStart = plainEnd + ' 查询（'.length
  const jsonEnd = guidance.indexOf(' 输出结构化结果）', jsonStart)
  const plainCommand = guidance.slice(plainStart, plainEnd)
  const jsonCommand = guidance.slice(jsonStart, jsonEnd)
  assert.equal(plainCommand, briefCommandFor(root))
  assert.equal(jsonCommand, briefCommandFor(root, true))
  // 目标仓库的 src 只有业务文件；提示命令直接调用调度自己的 cli.ts。
  const plain = currentPlatformShell(plainCommand, path.join(root, 'src'))
  assert.match(plain, /入口索引  3\/3/)
  assert.ok(plain.includes('工作树  ' + rootPath), plain)
  assert.ok(plain.includes('$release'), plain)
  const local = JSON.parse(currentPlatformShell(jsonCommand, path.join(root, 'src')))
  assert.equal(local.projectRoot, rootPath)
  assert.ok(local.projectRoot.includes('$release'))
  assert.deepEqual(local.index.entries, ['README.md', 'docs/开发计划.md', 'src/index.ts'])

  // POSIX 分支同样直接调用 node，不依赖全局 ao；Windows 本机有 Git Bash 时实跑生成的命令。
  const posixPlain = briefCommand(root, false, 'linux')
  const posixJson = briefCommand(root, true, 'linux')
  assert.equal(posixPlain, briefCommandFor(root, false, 'linux'))
  assert.equal(posixJson, briefCommandFor(root, true, 'linux'))
  assert.ok(posixPlain.startsWith('node --disable-warning=ExperimentalWarning '), posixPlain)
  assert.ok(!posixPlain.startsWith('ao '), posixPlain)
  const sh = posixShell()
  if (!sh) {
    t.diagnostic('未找到 Git Bash，跳过 POSIX 分支实跑')
  } else {
    t.diagnostic('POSIX 分支实跑：' + sh)
    const runPosix = (command: string) => execFileSync(sh, ['-c', command],
      {cwd: path.join(root, 'src'), encoding: 'utf8', windowsHide: true, timeout: 30000})
    const shPlain = runPosix(posixPlain)
    assert.match(shPlain, /入口索引  3\/3/)
    assert.ok(shPlain.includes('工作树  ' + rootPath), shPlain)
    assert.ok(shPlain.includes('$release'), shPlain)
    const shJson = JSON.parse(runPosix(posixJson))
    assert.equal(shJson.projectRoot, rootPath)
    assert.ok(shJson.projectRoot.includes('$release'))
    assert.deepEqual(shJson.index.entries, ['README.md', 'docs/开发计划.md', 'src/index.ts'])
  }

  const run = (...args: string[]) => execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, ...args],
    {cwd: worker.cwd, encoding: 'utf8', windowsHide: true, timeout: 30000})
  const explicit = JSON.parse(run('brief', '--project', root, '--json'))
  assert.equal(explicit.projectRoot, realpathSync(root))
  assert.equal(explicit.worktree, realpathSync(root))
  assert.deepEqual(explicit.index.entries, ['README.md', 'docs/开发计划.md', 'src/index.ts'])

  await closeCore(core)
  service = spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/server.ts', import.meta.url)), root],
    {cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']})
  const errors: string[] = []
  service.stderr?.on('data', chunk => errors.push(String(chunk)))
  let online = false
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (service.exitCode !== null) throw new Error('临时项目服务提前退出：' + errors.join('').slice(-2000))
    try { await call(root, 'ping', {}, 800); online = true; break } catch { await delay(50) }
  }
  assert.equal(online, true, '临时项目服务未启动')

  const text = run('brief', task.id, '--project', root)
  assert.ok(text.startsWith('任务  ' + task.id + '  ' + task.title), text.slice(0, 300))
  assert.ok(text.includes('入口索引  3/3'))
  assert.ok(text.includes('- README.md'))

  const brief = JSON.parse(run('brief', task.id, '--project', root, '--json'))
  assert.equal(brief.projectRoot, realpathSync(root))
  assert.equal(brief.worktree, realpathSync(worker.cwd))
  assert.equal(brief.baseline.head, head)
  assert.deepEqual(brief.index.entries, ['README.md', 'docs/开发计划.md', 'src/index.ts'])
  assert.equal(brief.limits.entries, 120)
})

test('Core 派单不为新单、角色工单与同会话恢复附带全局入口索引', async t => {
  const root = repository()
  put(root, 'README.md', 'fixture\n')
  put(root, 'docs/开发计划.md', '# plan\n')
  put(root, 'src/index.ts', 'export const value = 1\n')
  const head = commit(root, 'baseline')
  const prompts: Array<{role: string, prompt: string, cwd: string, sessionId?: string}> = []
  const registry = new Registry()
  registry.modules.set('dsh', {
    id: 'dsh',
    title: 'Fixture',
    probe: async () => ({available: true, capabilities: []}),
    run: async ctx => {
      const role = ctx.profile.role?.id ?? 'worker'
      prompts.push({role, prompt: ctx.prompt, cwd: ctx.cwd, sessionId: ctx.sessionId})
      if (role === 'worker') {
        if (!existsSync(path.join(ctx.cwd, 'feature.txt'))) writeFileSync(path.join(ctx.cwd, 'feature.txt'), 'feature\n')
        return {text: '完成', sessionId: 'worker-session'}
      }
      const line = ctx.prompt.replaceAll('\r\n', '\n').trimEnd().split('\n')
        .map(item => item.trim()).findLast(item => item.startsWith('AO_VERDICT '))
      assert.ok(line, '角色提示必须保留结论模板')
      const template = JSON.parse(line.slice('AO_VERDICT '.length))
      return {
        text: '复核完成\nAO_VERDICT ' + JSON.stringify({
          decision: 'pass', revision: template.revision, evidence: ['读取真实工作树与任务说明'],
        }),
        sessionId: 'review-session',
      }
    },
  })
  const core = new Core(root, registry)
  t.after(async () => {
    await closeCore(core)
    await removeFixture(root)
  })
  await core.request('module.save', {id: 'review', enabled: true, profileId: 'dsh'})
  await core.request('policy.save', {autoQualityReview: false, manualAcceptance: true})

  const task = await core.request('task.create', {
    title: '入口索引去重',
    prompt: '修改 src/project-brief.ts 与 src/core.ts',
    acceptance: '派单提示不含全局路径清单',
    profileId: 'dsh',
  })
  await core.request('task.dispatch', {id: task.id})
  await waitFor(() => prompts.length === 1 && reviewSettled(core, task.id), '新单未完成')
  const firstRun = core.store.latest(task.id)
  const fresh = prompts[0]
  assert.equal(fresh.role, 'worker')
  assert.ok(fresh.prompt.includes(task.prompt))
  assert.ok(fresh.prompt.includes('验收条件\n' + task.acceptance))
  assert.equal(firstRun.base, head)
  assert.ok(fresh.prompt.includes('Git 基线  ' + head.slice(0, 12)))
  assert.equal(fresh.cwd, firstRun.workdir)
  assert.ok(fresh.prompt.includes('工作目录\n' + fresh.cwd))
  assert.ok(fresh.prompt.includes(briefCommandFor(root)))
  assert.ok(!fresh.prompt.includes('- README.md'))
  assert.ok(!fresh.prompt.includes('- docs/开发计划.md'))
  assert.ok(!fresh.prompt.includes('- src/index.ts'))

  const followup = '接续当前会话，复核 src/core.ts 和 feature.txt 的交付证据'
  await core.request('task.resume', {id: task.id, text: followup, fromRunId: firstRun.id})
  await waitFor(() => prompts.length === 2 && reviewSettled(core, task.id), '同会话恢复未完成')
  const resumed = prompts[1]
  assert.equal(resumed.sessionId, 'worker-session')
  assert.equal(resumed.cwd, fresh.cwd)
  assert.match(resumed.prompt, /同树恢复 · 增量上下文/)
  assert.ok(resumed.prompt.includes('沿用工单  ' + task.id + '  ' + task.title))
  assert.ok(!resumed.prompt.includes(task.prompt))
  assert.ok(!resumed.prompt.includes(task.acceptance))
  assert.ok(resumed.prompt.includes(followup))
  assert.ok(resumed.prompt.includes('工作目录\n' + fresh.cwd))
  assert.ok(resumed.prompt.includes('当前基线  ' + head.slice(0, 12)))
  assert.match(resumed.prompt, /^- \?\? feature\.txt（当前工作树）$/m)
  assert.ok(resumed.prompt.includes(briefCommandFor(root)))
  assert.ok(!/^入口索引  \d+\/\d+/m.test(resumed.prompt))
  assert.ok(!resumed.prompt.includes('- README.md'))
  assert.ok(!resumed.prompt.includes('- docs/开发计划.md'))
  assert.ok(!resumed.prompt.includes('- src/index.ts'))
  const resumedRun = core.store.latest(task.id)
  assert.equal(resumedRun.cwd, firstRun.cwd)
  assert.equal(resumedRun.resumedFrom, firstRun.id)

  const {revision} = await core.request('task.review', {id: task.id})
  const evidence = '已在交付工作树核对 feature.txt 的新增内容'
  await core.request('task.verify', {id: task.id, revision, summary: evidence, passed: false})

  await core.request('assurance.request', {
    id: task.id,
    expectedRevision: core.store.task(task.id).revision,
    mode: 'quality',
    requestId: 'quality-without-index',
  })
  await waitFor(() => prompts.length === 3, '质量角色未派发')
  const role = prompts[2]
  assert.equal(role.role, 'review')
  assert.match(role.prompt, /质量审查要求/)
  assert.ok(role.prompt.includes(briefCommandFor(root)))
  assert.ok(role.prompt.includes(task.prompt))
  assert.ok(role.prompt.includes('验收条件\n' + task.acceptance))
  assert.ok(role.prompt.includes('工作目录\n' + role.cwd))
  assert.ok(role.prompt.includes('待审版本 ' + revision))
  assert.ok(role.prompt.includes(evidence))
  assert.ok(!role.prompt.includes('- README.md'))
  assert.ok(!role.prompt.includes('- docs/开发计划.md'))
  assert.ok(!role.prompt.includes('- src/index.ts'))
})

test('PowerShell 原样执行含单引号、弯单引号和 %TEMP% 的路径',
  {timeout: 60000, skip: process.platform !== 'win32'}, t => {
  const root = mkdtempSync(path.join(tmpdir(), "ao brief ' ’ %TEMP% "))
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100}))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  put(root, 'README.md', 'fixture\n')
  put(root, 'src/index.ts', 'export const value = 1\n')
  commit(root, 'baseline')

  const task = {id: 'T-path', title: '弯引号路径', prompt: '核对 README.md', acceptance: '命令原样执行'}
  const brief = buildProjectBrief({cwd: root, projectRoot: root, includeIndex: false})
  const prompt = buildWorkerPrompt({mode: 'new', task, cwd: root, brief})
  const {plainCommand, jsonCommand} = queryCommands(prompt)
  const rootPath = realpathSync(root)
  assert.ok(plainCommand.includes('’'))
  assert.ok(plainCommand.includes('%TEMP%'))
  assert.ok(plainCommand.includes("''"))
  assert.ok(plainCommand.includes('’’'))
  assert.equal(plainCommand, briefCommandFor(root))
  assert.equal(jsonCommand, briefCommandFor(root, true))

  const runPowerShell = (command: string) => execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    {cwd: path.join(root, 'src'), encoding: 'utf8', windowsHide: true, timeout: 30000})
  const plain = runPowerShell(plainCommand)
  assert.match(plain, /入口索引  2\/2/)
  assert.ok(plain.includes('工作树  ' + rootPath), plain)
  assert.ok(plain.includes('%TEMP%'), plain)
  const local = JSON.parse(runPowerShell(jsonCommand))
  assert.equal(local.projectRoot, rootPath)
  assert.ok(local.projectRoot.includes('’'))
  assert.ok(local.projectRoot.includes('%TEMP%'))
  assert.deepEqual(local.index.entries, ['README.md', 'src/index.ts'])
})

test('80 条长增量裁剪时保留完整按需查询命令', () => {
  const root = repository()
  put(root, 'README.md', 'fixture\n')
  commit(root, 'baseline')
  const brief = buildProjectBrief({cwd: root, projectRoot: root, includeIndex: false})
  const longPath = (index: number) => 'src/' + 'a'.repeat(116) + String(index).padStart(3, '0') + '.ts'
  brief.changes = {
    available: true,
    from: null,
    to: brief.baseline.head,
    reason: '首轮增量',
    changes: Array.from({length: 80}, (_, index) => ({
      status: 'M',
      path: longPath(index),
      source: 'working-tree' as const,
    })),
    total: 80,
    truncated: false,
  }
  assert.equal(brief.changes.changes[0].path.length, 126)

  const task = {id: 'T-long', title: '长增量', prompt: '检查裁剪', acceptance: '查询命令完整'}
  const fresh = buildWorkerPrompt({mode: 'new', task, cwd: root, brief})
  const freshQuery = queryCommands(fresh)
  assert.equal(freshQuery.plainCommand, briefCommandFor(root))
  assert.equal(freshQuery.jsonCommand, briefCommandFor(root, true))
  assert.match(fresh, /其余 \d+ 条已省略/)

  const resumed = buildWorkerPrompt({mode: 'resume', task, cwd: root, brief, hasResumableSession: true})
  const resumedQuery = queryCommands(resumed)
  assert.equal(resumedQuery.plainCommand, briefCommandFor(root))
  assert.equal(resumedQuery.jsonCommand, briefCommandFor(root, true))
  assert.match(resumed, /其余 \d+ 条已省略/)
  assert.ok(resumed.includes('沿用工单  T-long  长增量'))
  assert.ok(!resumed.includes('任务原文'))
})

test('Windows 派单提示注入串行工具约束，非 Windows 平台保持省略', () => {
  const root = repository()
  put(root, 'README.md', 'fixture\n')
  commit(root, 'baseline')
  const brief = buildProjectBrief({cwd: root, projectRoot: root, includeIndex: false})
  const task = {id: 'T-win', title: 'Windows 串行', prompt: '检查执行', acceptance: '不死锁'}
  const winPrompt = buildWorkerPrompt({mode: 'new', task, cwd: root, brief, platform: 'win32'})
  const linuxPrompt = buildWorkerPrompt({mode: 'new', task, cwd: root, brief, platform: 'linux'})
  assert.ok(winPrompt.includes(WORKER_WINDOWS_SERIAL_POLICY))
  assert.ok(!linuxPrompt.includes(WORKER_WINDOWS_SERIAL_POLICY))
})
