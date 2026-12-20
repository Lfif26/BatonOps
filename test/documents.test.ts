import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  MAX_DOCUMENT_BYTES,
  createDocumentService,
  documentSourceFromSnapshot,
  listDocuments,
  isApprovedDocumentTarget,
  makeDocumentTask,
  normaliseDocumentPath,
  readDocument,
} from '../src/documents.ts'

const fixtures = new Set<string>()
const tempParent = path.resolve(tmpdir())

function fixtureRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tempParent, prefix))
  fixtures.add(root)
  return root
}

function clearFixture(root: string): void {
  assert.equal(path.dirname(path.resolve(root)), tempParent)
  assert.match(path.basename(root), /^ao-documents-/)
  rmSync(root, {recursive: true, force: true})
}

after(() => {
  for (const root of fixtures) clearFixture(root)
})

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', '-C', cwd, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(String(result.stderr || result.stdout || result.error?.message || 'git failed'))
  }
  return String(result.stdout ?? '').trimEnd()
}

function repository(files: Record<string, string> = {}, commit = true): string {
  const root = fixtureRoot('ao-documents-')
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Docs Fixture'])
  git(root, ['config', 'user.email', 'docs@localhost'])
  write(root, files)
  if (commit) {
    git(root, ['add', '-A'])
    git(root, ['commit', '-m', '初始化项目文档'])
  }
  return root
}

function write(root: string, files: Record<string, string>) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

test('列出真实 Git 仓库中的 Markdown，保留中文和大小写扩展名并过滤运行目录', () => {
  const root = repository({
    'README.md': '# 项目\n',
    'docs/使用说明.MD': '# 使用说明\n',
    'docs/Guide.Markdown': '# Guide\n',
    'docs/notes.txt': 'not markdown\n',
    'assets/diagram.png': 'png\n',
    '.gitignore': 'node_modules/\n',
    '.ao/worktrees/A/task.md': '# 运行数据\n',
    'node_modules/pkg/readme.md': '# dependency\n',
  })
  git(root, ['add', '-f', '.ao/worktrees/A/task.md', 'node_modules/pkg/readme.md'])
  git(root, ['commit', '-m', '加入需要过滤的文件'])

  const files = listDocuments(root)
  const paths = new Set(files.map(file => file.path))
  assert.equal(files.length, 3)
  assert.ok(paths.has('README.md'))
  assert.ok(paths.has('docs/使用说明.MD'))
  assert.ok(paths.has('docs/Guide.Markdown'))
  assert.ok(!paths.has('docs/notes.txt'))
  assert.ok(!paths.has('assets/diagram.png'))
  assert.ok(!paths.has('.ao/worktrees/A/task.md'))
  assert.ok(!paths.has('node_modules/pkg/readme.md'))

  for (const file of files) {
    assert.deepEqual(Object.keys(file).sort(), ['path', 'updatedAt'])
    assert.ok(!Number.isNaN(Date.parse(file.updatedAt)))
  }
  const committed = git(root, ['log', '-1', '--format=%cI', '--', 'README.md'])
  assert.equal(files.find(file => file.path === 'README.md')?.updatedAt, committed)
})

test('空 Git 仓库返回空列表，未跟踪文档可列且读取时给出无差异缺省', () => {
  const root = repository({}, false)
  assert.deepEqual(listDocuments(root), [])

  write(root, {'新建说明.md': '# 未提交\n内容\n'})
  assert.deepEqual(listDocuments(root), [])
  const files = listDocuments(root, {includeUntracked: true})
  assert.deepEqual(files.map(file => file.path), ['新建说明.md'])
  assert.ok(files[0].updatedAt)

  const read = readDocument(root, '新建说明.md')
  assert.equal(read.text, '# 未提交\n内容\n')
  assert.equal(read.tracked, false)
  assert.equal(read.diffKind, 'untracked')
  assert.equal(read.diff, '')
  assert.deepEqual(read.history, [])
  assert.equal(read.commit, null)
  assert.equal(read.truncated, false)
})

test('项目根目录位于 Git 子目录时，路径仍相对项目根返回', () => {
  const root = repository({'README.md': '# root\n', 'sub/a.md': '# a\n', 'sub/nested/b.MD': '# b\n'})
  const project = path.join(root, 'sub')
  assert.deepEqual(listDocuments(project).map(file => file.path), ['a.md', 'nested/b.MD'])
  const read = readDocument(project, 'nested/b.MD')
  assert.equal(read.text, '# b\n')
  assert.equal(read.tracked, true)
})

test('非 Git 目录退化为受限文件遍历，仍过滤依赖目录', () => {
  const root = fixtureRoot('ao-documents-plain-')
  write(root, {
    'README.md': '# plain\n',
    'docs/说明.MD': '# 说明\n',
    'node_modules/pkg/readme.md': '# dep\n',
    '.ao/worktrees/A/task.md': '# state\n',
  })
  assert.deepEqual(new Set(listDocuments(root).map(file => file.path)), new Set())
  assert.deepEqual(new Set(listDocuments(root, {includeUntracked: true}).map(file => file.path)),
    new Set(['README.md', 'docs/说明.MD']))
  const read = readDocument(root, 'README.md')
  assert.equal(read.tracked, false)
  assert.equal(read.history.length, 0)
})

test('读取已跟踪文档时返回提交历史、实际差异和字节上限', () => {
  const root = repository({'docs/guide.md': '# 指南\n第一行\n'})
  const initial = readDocument(root, 'docs/guide.md')
  assert.equal(initial.text, '# 指南\n第一行\n')
  assert.equal(initial.tracked, true)
  assert.equal(initial.diffKind, 'commit')
  assert.match(initial.diff, /\+# 指南/)
  assert.equal(initial.commit?.length, 40)
  assert.equal(initial.history[0]?.subject, '初始化项目文档')
  assert.ok(initial.updatedAt)
  assert.equal(initial.size, Buffer.byteLength(initial.text))

  write(root, {'docs/guide.md': '# 指南\n第一行\n新增内容\n'})
  const working = readDocument(root, 'docs/guide.md')
  assert.equal(working.diffKind, 'working')
  assert.match(working.diff, /\+新增内容/)
  assert.match(working.text, /新增内容/)

  git(root, ['add', 'docs/guide.md'])
  git(root, ['commit', '-m', '补充新增内容'])
  const committed = readDocument(root, 'docs/guide.md')
  assert.equal(committed.diffKind, 'commit')
  assert.match(committed.diff, /\+新增内容/)
  assert.equal(committed.history.length, 2)
  assert.equal(committed.commit, git(root, ['rev-parse', 'HEAD']))

  const large = '一二三四五六七八九十'
  write(root, {'docs/large.md': large})
  const clipped = readDocument(root, 'docs/large.md', {maxBytes: 10})
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.maxBytes, 10)
  assert.equal(clipped.size, Buffer.byteLength(large))
  assert.equal(clipped.text, '一二三')
  assert.ok(Buffer.byteLength(clipped.text, 'utf8') <= 10)
  assert.ok(!clipped.text.includes('\uFFFD'))
  assert.equal(MAX_DOCUMENT_BYTES, 512 * 1024)
})

test('HEAD 只改其他文件时显示文档最近一次提交，工作区改动仍优先', () => {
  const root = repository({'README.md': '# 项目\n旧内容\n'})
  write(root, {'README.md': '# 项目\n新说明\n新增内容\n'})
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', '补充 README 说明'])
  const documentCommit = git(root, ['rev-parse', 'HEAD'])

  write(root, {'src/other.ts': 'export const other = true\n'})
  git(root, ['add', '-A'])
  git(root, ['commit', '-m', '修改无关文件'])
  const head = git(root, ['rev-parse', 'HEAD'])
  assert.notEqual(documentCommit, head)

  const committed = readDocument(root, 'README.md')
  assert.equal(committed.commit, documentCommit)
  assert.equal(committed.diffKind, 'commit')
  assert.match(committed.diff, /-旧内容/)
  assert.match(committed.diff, /\+新增内容/)
  assert.doesNotMatch(committed.diff, /other/)

  write(root, {'README.md': '# 项目\n新说明\n新增内容\n工作区改动\n'})
  const working = readDocument(root, 'README.md')
  assert.equal(working.diffKind, 'working')
  assert.match(working.diff, /\+工作区改动/)

  git(root, ['add', 'README.md'])
  const staged = readDocument(root, 'README.md')
  assert.equal(staged.diffKind, 'working')
  assert.match(staged.diff, /\+工作区改动/)

  git(root, ['commit', '-m', '记录工作区改动'])
  const latest = readDocument(root, 'README.md')
  assert.equal(latest.commit, git(root, ['rev-parse', 'HEAD']))
  assert.equal(latest.diffKind, 'commit')
  assert.match(latest.diff, /\+工作区改动/)
})

test('已提交的 LF 文档与 Windows CRLF 工作副本不会被误报成工作区变更', () => {
  const root = repository({'docs/eol.md': '# example\nnext line\n'})
  git(root, ['config', 'core.autocrlf', 'true'])
  write(root, {'docs/eol.md': '# example\r\nnext line\r\n'})
  const unchanged = readDocument(root, 'docs/eol.md')
  assert.equal(unchanged.text, '# example\r\nnext line\r\n')
  assert.equal(unchanged.diffKind, 'commit')
  write(root, {'docs/eol.md': '# example\r\nnext line\r\nnew line\r\n'})
  const changed = readDocument(root, 'docs/eol.md')
  assert.equal(changed.diffKind, 'working')
  assert.match(changed.diff, /\+new line/)
  assert.doesNotMatch(changed.diff, /^-next line$/m)
})

test('已跟踪 Markdown 的暂存执行位变化仍显示为工作区差异', () => {
  const root = repository({'docs/tool.md': '# plain documentation\n'})
  git(root, ['config', 'core.filemode', 'false'])
  git(root, ['update-index', '--chmod=+x', '--', 'docs/tool.md'])
  const gitDiff = git(root, ['diff', 'HEAD', '--', 'docs/tool.md'])
  assert.match(gitDiff, /^old mode 100644$/m)
  assert.match(gitDiff, /^new mode 100755$/m)
  const read = readDocument(root, 'docs/tool.md')
  assert.equal(read.diffKind, 'working')
  assert.equal(read.diff.trimEnd(), gitDiff)
  assert.equal(read.text, '# plain documentation\n')
})

test('Git ident 的正常检出不产生工作区差异，普通编辑仍可见', () => {
  const root = repository({'.gitattributes': 'docs/id.md ident\n', 'docs/id.md': '$Id$\nOriginal line\n'})
  assert.equal(git(root, ['check-attr', 'ident', '--', 'docs/id.md']), 'docs/id.md: ident: set')
  unlinkSync(path.join(root, 'docs', 'id.md'))
  git(root, ['checkout-index', '--', 'docs/id.md'])
  assert.equal(git(root, ['diff', 'HEAD', '--', 'docs/id.md']), '')
  const unchanged = readDocument(root, 'docs/id.md')
  assert.match(unchanged.text, /^\$Id: [0-9a-f]+ \$/m)
  assert.equal(unchanged.diffKind, 'commit')
  write(root, {'docs/id.md': unchanged.text + 'New visible line\n'})
  const changed = readDocument(root, 'docs/id.md')
  assert.equal(changed.diffKind, 'working')
  assert.match(changed.diff, /^\+New visible line$/m)
  assert.doesNotMatch(changed.diff, /^[+-]\$Id/m)
})

test('路径校验拒绝绝对路径、目录穿越、运行目录和非 Markdown', () => {
  const root = repository({'README.md': '# ok\n', '.ao/state.md': '# hidden\n'})
  assert.throws(() => readDocument(root, '../README.md'), /越出项目目录|相对文档路径/)
  assert.throws(() => readDocument(root, path.join(root, 'README.md')), /相对文档路径/)
  assert.throws(() => readDocument(root, '.ao/state.md'), /运行数据|依赖目录/)
  assert.throws(() => readDocument(root, 'missing.md'), /不存在|越出/)
  assert.throws(() => readDocument(root, 'README.txt'), /Markdown/)
  assert.throws(() => normaliseDocumentPath('docs/../../secret.md'), /越出项目目录/)
  assert.equal(normaliseDocumentPath('.\\docs\\使用.md'), 'docs/使用.md')
})

test('最终文档目标策略只允许项目中的普通 Markdown 路径', () => {
  // 纯路径判断，不在磁盘上构造链接或任何受限目标。
  const root = path.resolve(tmpdir(), 'policy-example', 'project')
  const cases: Array<[string[], boolean]> = [
    [['docs', 'guide.md'], true],
    [['docs', '中文说明.MARKDOWN'], true],
    [['docs', 'notes.txt'], false],
    [['docs', 'no-extension'], false],
    [['.ao', 'metadata.md'], false],
    [['deep', '.GIT', 'notes.md'], false],
    [['deep', 'Node_Modules', 'notes.md'], false],
    [['..', 'neighbor', 'guide.md'], false],
    [[], false],
  ]
  for (const [parts, expected] of cases) {
    assert.equal(isApprovedDocumentTarget(root, path.join(root, ...parts)), expected, parts.join('/'))
  }
})

test('服务列表与读取使用相同的普通文档类型和文件范围', () => {
  const root = repository({
    'docs/guide.MD': '# 手册\n',
    'docs/settings.txt': 'ordinary text fixture\n',
  })
  mkdirSync(path.join(root, 'folder.md'))
  const service = createDocumentService({root})
  assert.deepEqual(service.handle('docs.list').files.map((file: {path: string}) => file.path), ['docs/guide.MD'])
  assert.equal(service.handle('docs.read', {path: 'docs/guide.MD'}).text, '# 手册\n')
  assert.throws(() => service.handle('docs.read', {path: 'docs/settings.txt'}), /Markdown/)
  assert.throws(() => service.handle('docs.read', {path: 'folder.md'}), /不存在|越出/)
})

test('越界符号链接不会出现在列表或读取结果中', t => {
  const outside = fixtureRoot('ao-documents-outside-')
  writeFileSync(path.join(outside, 'secret.md'), '# secret\n', 'utf8')
  const root = repository({'README.md': '# ok\n'})
  t.after(() => {
    clearFixture(root)
    clearFixture(outside)
  })
  let escape = 'escape.md'
  try {
    symlinkSync(path.join(outside, 'secret.md'), path.join(root, escape), 'file')
    git(root, ['add', escape])
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || !['EPERM','EACCES','UNKNOWN'].includes(code ?? '')) throw error
    // A junction exercises the same real-path boundary without the file symlink privilege.
    escape = 'linked/secret.md'
    write(root,{[escape]:'# tracked fixture\n'})
    git(root,['add',escape])
    unlinkSync(path.join(root,escape))
    rmdirSync(path.join(root,'linked'))
    symlinkSync(outside,path.join(root,'linked'),'junction')
  }
  assert.deepEqual(listDocuments(root).map(file => file.path), ['README.md'])
  assert.throws(() => readDocument(root, escape), /不存在|越出/)
})

test('文档工单按来源去重、关联依赖并限定只改有关文档', () => {
  const input = {
    module: {id: 'documents', title: '文档 Agent', instructions: '保持现有架构图引用'},
    source: {id: 'T-100', title: '接入文档面板', result: '新增 docs.list 与 docs.read', commit: 'abcdef1234567890'},
    style: 'microsoft',
    docs: [{path: 'README.md', updatedAt: '2026-11-21T08:00:00.000Z'}, {path: 'docs/开发计划.md'}],
    profileId: 'dsh',
  }
  const spec = makeDocumentTask(input)
  assert.equal(spec.title, '更新项目文档 · 接入文档面板')
  assert.deepEqual(spec.dependencies, ['T-100'])
  assert.equal(spec.requestId, 'doc:documents:T-100:abcdef123456:microsoft')
  assert.equal(spec.profileId, 'dsh')
  assert.equal(spec.priority, 0)
  assert.match(spec.prompt, /T-100/)
  assert.match(spec.prompt, /接入文档面板/)
  assert.match(spec.prompt, /abcdef1234567890/)
  assert.match(spec.prompt, /README\.md/)
  assert.match(spec.prompt, /docs\/开发计划\.md/)
  assert.match(spec.prompt, /只修改与本次变化直接相关的文件/)
  assert.match(spec.prompt, /不要编造/)
  assert.match(spec.prompt, /独立 Git 工作树/)
  assert.match(spec.prompt, /Microsoft 风格/)
  assert.match(spec.acceptance, /未涉及的文档保持原样/)
  assert.match(spec.acceptance, /独立工作树/)

  assert.equal(makeDocumentTask(input).requestId, spec.requestId)
  assert.notEqual(makeDocumentTask({...input, style: 'google'}).requestId, spec.requestId)
  assert.equal(makeDocumentTask({...input, requestId: 'manual-1'}).requestId, 'manual-1')
})

test('文档工单支持空来源、自定义模板和 Google 风格，并拒绝无效输入', () => {
  const sourceFree = makeDocumentTask({module: 'documents', source: null, style: 'markdown'})
  assert.equal(sourceFree.title, '更新项目文档')
  assert.deepEqual(sourceFree.dependencies, [])
  assert.equal(sourceFree.requestId, undefined)
  assert.match(sourceFree.prompt, /没有指定里程碑来源/)
  assert.match(sourceFree.prompt, /不要固定生成一整套文档/)

  const google = makeDocumentTask({module: 'documents', style: 'google'})
  assert.match(google.prompt, /Google 风格/)
  assert.doesNotMatch(google.prompt, /Microsoft 风格/)

  assert.throws(() => makeDocumentTask({module: 'documents', style: 'custom'}), /模板/)
  const custom = makeDocumentTask({module: 'documents', style: 'custom', template: '## 背景\n## 决策\n## 验证'})
  assert.match(custom.prompt, /## 背景/)
  assert.match(custom.prompt, /自定义模板/)
  assert.throws(() => makeDocumentTask({module: 'documents', style: 'unknown'}), /不支持的文档风格/)
  assert.throws(() => makeDocumentTask({module: 'documents', source: {id: ''}}), /来源任务需要 ID/)
  assert.throws(() => makeDocumentTask({module: 'documents', docs: [{path: '../escape.md'}]}), /越出项目目录/)
})

test('文档服务返回文件、关联任务和设置，并能用里程碑来源创建任务', () => {
  const root = repository({'README.md': '# 项目\n', 'docs/开发计划.md': '# 计划\n'})
  const snapshot = {
    tasks: [
      {id: 'T-old', title: '旧任务', status: 'done', updatedAt: '2026-11-20T08:00:00.000Z'},
      {id: 'T-new', title: '完善 README.md', status: 'done', updatedAt: '2026-11-21T08:00:00.000Z'},
      {id: 'T-review', title: '等待验收', status: 'review', updatedAt: '2026-11-21T09:00:00.000Z'},
    ],
    runs: [
      {id: 'R-old', taskId: 'T-old', status: 'succeeded', commitHash: '1111111111111111111111111111111111111111',
        updatedAt: '2026-11-20T08:00:00.000Z', result: '旧结果'},
      {id: 'R-new', taskId: 'T-new', status: 'succeeded', commitHash: '2222222222222222222222222222222222222222',
        updatedAt: '2026-11-21T08:00:00.000Z', result: 'README.md 已补充使用说明'},
    ],
  }
  const settings = new Map<string, any>()
  let created: any = null
  const service = createDocumentService({
    root,
    store: {get: (key, fallback) => settings.has(key) ? settings.get(key) : fallback,
      set: (key, value) => settings.set(key, value)},
    snapshot: () => snapshot,
    createTask: spec => ({id: 'T-doc', ...spec}),
  })

  const listed = service.handle('docs.list', {})
  assert.equal(listed.files.length, 2)
  assert.equal(listed.settings.style, 'markdown')
  const readmeLink = listed.links.find((link: any) => link.path === 'README.md')
  assert.ok(readmeLink.tasks.some((task: any) => task.id === 'T-new'))
  assert.ok(!readmeLink.tasks.some((task: any) => task.id === 'T-old'))

  const saved = service.handle('docs.settings', {style: 'google', template: ''})
  assert.deepEqual(saved, {style: 'google', template: ''})
  assert.equal(settings.get('documents.settings').style, 'google')
  assert.throws(() => service.handle('docs.settings', {style: 'custom', template: '   '}), /模板/)

  const task = service.handle('docs.request', {requestId: 'manual-test'})
  assert.equal(task.id, 'T-doc')
  assert.equal(task.requestId, 'manual-test')
  assert.deepEqual(task.dependencies, ['T-new'])
  assert.match(task.prompt, /README\.md/)
  assert.match(task.prompt, /T-new/)
  assert.match(task.prompt, /Google 风格/)

  const source = documentSourceFromSnapshot(snapshot)
  assert.deepEqual(source, {
    id: 'T-new',
    title: '完善 README.md',
    result: 'README.md 已补充使用说明',
    commit: '2222222222222222222222222222222222222222',
  })
})
