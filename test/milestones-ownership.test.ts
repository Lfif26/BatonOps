import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { loadMilestones, MILESTONE_PLAN_PATH, milestoneSignature } from '../src/milestones.ts'
import { adoptMilestonePlan, initMilestonePlan, updateMilestonePlan } from '../src/milestone-ownership.ts'
import { validateMilestoneEvidence } from '../src/milestone-evidence.ts'

const token = randomUUID()
const old = [
  '## 里程碑进度', '',
  '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| M01 | 交付 | 已验收 | 原文 |  | T-a |',
  '| M02 | ' + token + ' | 进行中 | 说明 |  | T-b |', '',
].join('\r\n')

function project(t: TestContext, external = false) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'ao-plan-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  const file = path.join(root, MILESTONE_PLAN_PATH)
  if (external) {
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, old)
  }
  return {root, file, read: () => fs.readFileSync(file, 'utf8')}
}

test('零写入预检，重开、幂等、关联、优先项和旧修订', t => {
  const {root, read} = project(t)
  assert.equal(loadMilestones(root, [], {enforceOwnership: true}).ownership?.status, 'absent')
  assert.deepEqual(fs.readdirSync(root), [])
  const initial = initMilestonePlan(root)
  const change = {id: 'M01', title: 'A|B', current: true, taskIds: ['T-a'], remaining: '核对', status: '进行中'} as const
  const first = updateMilestonePlan(root, JSON.parse(JSON.stringify(initial)), {...change, taskIds: ['T-a']})
  const before = read()
  assert.deepEqual(updateMilestonePlan(root, first, {...change, taskIds: ['T-a']}), first)
  assert.equal(read(), before)
  const second = updateMilestonePlan(root, first, {id: 'M9999', title: 'B', current: true})
  const model = loadMilestones(root, [], {ownership: second})
  assert.deepEqual(model.groups?.[0].stageIds, ['M01', 'M9999'])
  assert.equal(model.currentId, 'M9999')
  assert.equal(model.stages[0].title, 'A|B')
  assert.equal(model.stages[0].remaining, '核对')
  assert.deepEqual(model.stages[0].taskIds, ['T-a'])
  assert.throws(() => updateMilestonePlan(root, second, {id: 'M01'}, first.revision))
  for (const id of ['M00', 'M1', 'M001', 'M10000']) assert.throws(() => updateMilestonePlan(root, second, {id, title: 'X'}))
  assert.throws(() => updateMilestonePlan(root, second, {id: 'M01', status: '完成' as never}))
  assert.throws(() => updateMilestonePlan(root, {...second, path: '../outside'}, {id: 'M01'}))
})

test('空表追加手写说明后仍可新增首项，同文多表歧义时拒绝追加', t => {
  const {root, file, read} = project(t)
  const initial = initMilestonePlan(root)
  const empty = read()
  fs.appendFileSync(file, '\n手写说明\n')
  const first = updateMilestonePlan(root, initial, {id: 'M01', title: '一'})
  assert.ok(read().endsWith('\n手写说明\n'))
  fs.appendFileSync(file, '\n' + empty.slice(empty.indexOf('|')))
  const before = read()
  assert.throws(() => updateMilestonePlan(root, first, {id: 'M02', title: '二'}), /冲突/)
  assert.equal(read(), before)
})

test('人工编辑仅阻塞对应行，保留手写段、混合换行和自定义说明', t => {
  const {root, file, read} = project(t)
  const a = updateMilestonePlan(root, initMilestonePlan(root), {id: 'M01', title: '一'})
  const b = updateMilestonePlan(root, a, {id: 'M02', title: '二'})
  const edited = read().replace('|二|', '|**人工**|') + '\r\n## 手写\r\n说明  \r\n'
  fs.writeFileSync(file, edited)
  const c = updateMilestonePlan(root, b, {id: 'M01', status: '待验收'})
  assert.equal(read(), edited.replace('待开始', '待验收'))
  assert.throws(() => updateMilestonePlan(root, c, {id: 'M02', remaining: '新'}), /冲突：M02/)
  assert.equal(read(), edited.replace('待开始', '待验收'))
  fs.writeFileSync(file, read().replace('验收证据 | 剩余事项', '剩余事项 | 验收证据'))
  assert.throws(() => updateMilestonePlan(root, c, {id: 'M01', remaining: '新'}), /冲突：M01/)
})

test('无记录、未知来源、仅参考和文件替换均不打开正文', t => {
  const {root, file} = project(t, true)
  const approved = adoptMilestonePlan(root, {mode: 'readonly_display'})
  fs.renameSync(file, file + '.bak')
  fs.writeFileSync(file, old)
  const open = t.mock.method(fs, 'openSync')
  const read = t.mock.method(fs, 'readFileSync')
  syncBuiltinESMExports()
  try {
    for (const ownership of [null, approved, {...approved, origin: 'unknown' as const}]) {
      const model = loadMilestones(root, [], {ownership})
      assert.deepEqual(model.ownership, {status: 'external_unapproved', message: '发现已有开发计划，需要我如何使用？'})
      assert.deepEqual([model.stages, model.groups, model.currentId], [[], [], null])
      assert.ok(!JSON.stringify(model).includes(token))
    }
    const ref = adoptMilestonePlan(root, {mode: 'reference_only'})
    assert.equal(loadMilestones(root, [], {ownership: ref}).ownership?.status, 'reference_only')
    assert.throws(() => updateMilestonePlan(root, ref, {id: 'M01'}))
    assert.throws(() => initMilestonePlan(root))
    assert.equal(open.mock.callCount(), 0)
    assert.equal(read.mock.callCount(), 0)
  } finally {
    open.mock.restore()
    read.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(fs.readFileSync(file, 'utf8'), old)
})

test('只读、限定维护、复制的读写范围独立，旧表不需版本标题', t => {
  const {root, read} = project(t, true)
  const ro = adoptMilestonePlan(root, {mode: 'readonly_display'})
  const model = loadMilestones(root, [], {ownership: ro})
  assert.deepEqual(model.groups, [])
  assert.equal(model.stages[1].title, token)
  assert.throws(() => updateMilestonePlan(root, ro, {id: 'M01'}))
  assert.equal(read(), old)
  const copy = adoptMilestonePlan(root, {mode: 'copy_to_managed', ids: ['M01']})
  const changed = updateMilestonePlan(root, copy, {id: 'M01', title: '副本'})
  assert.equal(loadMilestones(root, [], {ownership: changed}).stages[0].title, '副本')
  assert.ok(!fs.readFileSync(path.join(root, copy.path), 'utf8').includes(token))
  assert.equal(read(), old)
  const scoped = adoptMilestonePlan(root, {mode: 'managed_sections', ids: ['M01']})
  assert.ok(!JSON.stringify(loadMilestones(root, [], {ownership: scoped})).includes(token))
  assert.throws(() => updateMilestonePlan(root, scoped, {id: 'M02', title: '越界'}))
  assert.throws(() => updateMilestonePlan(root, scoped, {id: 'M01', current: true}))
  updateMilestonePlan(root, scoped, {id: 'M01', title: '新标题'})
  assert.equal(read(), old.replace(' 交付 ', '新标题'))
})

test('创建检查之后出现的文件不覆盖', t => {
  const {root, file, read} = project(t)
  const original = fs.linkSync
  const open = t.mock.method(fs, 'linkSync', (p: string, target: string) => {
    fs.writeFileSync(file, old)
    return original(p, target)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => initMilestonePlan(root), /EEXIST/) }
  finally { open.mock.restore(); syncBuiltinESMExports() }
  assert.equal(read(), old)
})

test('旧平面表复制保留多行单元格与源文件', t => {
  const {root, file, read} = project(t, true)
  const source = old.replace('原文', 'A<br>B')
  fs.writeFileSync(file, source)
  const ownership = adoptMilestonePlan(root, {mode: 'copy_to_managed', ids: ['M01']})
  assert.equal(read(), source)
  assert.equal(loadMilestones(root, [], {ownership}).stages[0].evidence, 'A\nB')
  assert.match(fs.readFileSync(path.join(root, ownership.path), 'utf8'), /A<br>B/)
})

test('创建和复制部分写入 ENOSPC 无残留且可重试', t => {
  for (const copy of [false, true]) {
    const {root, file, read} = project(t, copy)
    const create = () => copy ? adoptMilestonePlan(root, {mode: 'copy_to_managed', ids: ['M01']}) : initMilestonePlan(root)
    const original = fs.writeFileSync
    const write = t.mock.method(fs, 'writeFileSync', (fd: number) => {
      original(fd, 'partial')
      throw Object.assign(new Error('ENOSPC'), {code: 'ENOSPC'})
    })
    syncBuiltinESMExports()
    try { assert.throws(create, /ENOSPC/) }
    finally { write.mock.restore(); syncBuiltinESMExports() }
    assert.deepEqual(fs.readdirSync(path.dirname(file)), copy ? [path.basename(file)] : [])
    if (copy) assert.equal(read(), old)
    assert.equal(create().revision, 1)
  }
})

test('最终复核后移出原件时人工编辑，恢复原件且不递增修订', t => {
  const {root, file, read} = project(t)
  const state = updateMilestonePlan(root, initMilestonePlan(root), {id: 'M01', title: '旧'})
  const manual = read().replace('|旧|', '|人工|')
  const original = fs.renameSync
  const rename = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    fs.writeFileSync(file, manual)
    original(from, to)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => updateMilestonePlan(root, state, {id: 'M01', title: '新'}), /冲突：M01/) }
  finally { rename.mock.restore(); syncBuiltinESMExports() }
  assert.equal(read(), manual)
  assert.equal(state.revision, 2)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)])
})

test('原件移出后另存同名文件，排他发布保留人工内容和原件', t => {
  const {root, file, read} = project(t)
  const state = updateMilestonePlan(root, initMilestonePlan(root), {id: 'M01', title: '旧'})
  const before = read()
  const manual = before.replace('|旧|', '|人工|')
  const original = fs.linkSync
  const link = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    fs.writeFileSync(file, manual, {flag: 'wx'})
    original(from, to)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => updateMilestonePlan(root, state, {id: 'M01', title: '新'}), /冲突：M01.*previous/) }
  finally { link.mock.restore(); syncBuiltinESMExports() }
  assert.equal(read(), manual)
  const dir = path.dirname(file)
  const backups = fs.readdirSync(dir).filter(name => name.endsWith('.previous'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), before)
})

test('检查后打开暂存文件时替换父目录，项目外零写入', t => {
  for (const update of [false, true]) {
    const {root, file} = project(t)
    const outside = project(t)
    const dir = path.dirname(file)
    const state = update ? initMilestonePlan(root) : null
    const original = fs.openSync
    let attempted = false
    const open = t.mock.method(fs, 'openSync', (name: string, flags: number, mode?: number) => {
      if (String(name).endsWith('.ao.lock')) {
        attempted = true
        fs.renameSync(dir, dir + '.old')
        fs.symlinkSync(outside.root, dir, 'junction')
      }
      return original(name, flags, mode)
    })
    syncBuiltinESMExports()
    try {
      assert.throws(() => state ? updateMilestonePlan(root, state, {id: 'M01', title: '新'}) : initMilestonePlan(root))
    } finally { open.mock.restore(); syncBuiltinESMExports() }
    assert.ok(attempted)
    assert.deepEqual(fs.readdirSync(outside.root), [])
  }
})

test('暂存期间人工编辑不被覆盖，既有锁不回收', t => {
  const {root, file, read} = project(t)
  const state = updateMilestonePlan(root, initMilestonePlan(root), {id: 'M01', title: '旧'})
  const manual = read().replace('|旧|', '|人工|')
  const update = () => updateMilestonePlan(root, state, {id: 'M01', title: '新'})
  const original = fs.writeFileSync
  const write = t.mock.method(fs, 'writeFileSync', (fd: number, text: string) => {
    original(fd, text)
    original(file, manual)
  })
  syncBuiltinESMExports()
  try { assert.throws(update, /冲突：M01/) }
  finally { write.mock.restore(); syncBuiltinESMExports() }
  assert.equal(read(), manual)
  assert.equal(fs.existsSync(file + '.ao.lock'), false)
  original(file, manual.replace('|人工|', '|旧|'))
  original(file + '.ao.lock', token)
  assert.throws(update, /发布未完成/)
  assert.equal(fs.readFileSync(file + '.ao.lock', 'utf8'), token)
})

test('发布和回滚均 EIO，重开后隔离原件，禁止重新初始化', t => {
  const {root, file, read} = project(t)
  const state = initMilestonePlan(root)
  const before = read()
  const link = t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('EIO'), {code: 'EIO'})
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => updateMilestonePlan(root, state, {id: 'M01', title: '新'}), /EIO/)
    assert.equal(link.mock.callCount(), 2)
  } finally { link.mock.restore(); syncBuiltinESMExports() }
  assert.equal(loadMilestones(root, [], {ownership: state}).ownership?.status, 'recovery_required')
  assert.throws(() => initMilestonePlan(root), /发布未完成/)
  assert.equal(fs.existsSync(file), false)
  const dir = path.dirname(file)
  const names = fs.readdirSync(dir)
  assert.equal(names.length, 1)
  assert.match(names[0], /\.previous$/)
  assert.equal(fs.readFileSync(path.join(dir, names[0]), 'utf8'), before)
})

test('中断遗留的锁或备份，不论正式文件是否存在都隔离，旧入口也不打开正文', t => {
  for (const suffix of ['.interrupted.previous', '.ao.lock']) {
    for (const present of [true, false]) {
      const {root, file} = project(t)
      const ownership = initMilestonePlan(root)
      if (present) fs.writeFileSync(file + suffix, token)
      else fs.renameSync(file, file + suffix)
      const dir = path.dirname(file)
      const snapshot = () => fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name))])
      const before = snapshot()
      const open = t.mock.method(fs, 'openSync')
      const read = t.mock.method(fs, 'readFileSync')
      syncBuiltinESMExports()
      try {
        for (const options of [{ownership}, {enforceOwnership: true}, {}]) {
          const model = loadMilestones(root, [], options)
          assert.equal(model.ownership?.status, 'recovery_required')
          assert.match(model.ownership!.message!, /恢复/)
          assert.deepEqual(model.stages, [])
          assert.equal(JSON.stringify(model).includes(token), false)
        }
        assert.throws(() => initMilestonePlan(root), /发布未完成/)
        assert.throws(() => updateMilestonePlan(root, ownership, {id: 'M01', title: '新'}), /发布未完成/)
        assert.equal(open.mock.callCount(), 0)
        assert.equal(read.mock.callCount(), 0)
      } finally { open.mock.restore(); read.mock.restore(); syncBuiltinESMExports() }
      assert.deepEqual(snapshot(), before)
    }
  }
})

for (const code of ['EIO', 'EACCES']) {
  test(`恢复检查枚举失败 ${code} 时严格与旧入口均不读正文，拒绝创建和更新`, t => {
    const {root, file} = project(t)
    const ownership = initMilestonePlan(root)
    const before = fs.readFileSync(file)
    fs.writeFileSync(file + '.interrupted.previous', token)
    const list = t.mock.method(fs, 'readdirSync', () => { throw Object.assign(new Error(code), {code}) })
    const open = t.mock.method(fs, 'openSync')
    const read = t.mock.method(fs, 'readFileSync')
    syncBuiltinESMExports()
    try {
      const models = [loadMilestones(root), loadMilestones(root, [], {ownership})]
      assert.equal(open.mock.callCount(), 0)
      assert.equal(read.mock.callCount(), 0)
      for (const model of models) {
        assert.equal(model.ownership?.status, 'recovery_required')
        assert.deepEqual(model.stages, [])
        assert.deepEqual(model.groups, [])
        assert.equal(model.currentId, null)
      }
      assert.throws(() => initMilestonePlan(root), /恢复/)
      assert.throws(() => updateMilestonePlan(root, ownership, {id: 'M01', title: '新'}), /恢复/)
      assert.equal(open.mock.callCount(), 0)
      assert.equal(read.mock.callCount(), 0)
    } finally {
      list.mock.restore()
      open.mock.restore()
      read.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(fs.readFileSync(file), before)
    assert.equal(fs.readFileSync(file + '.interrupted.previous', 'utf8'), token)
  })
}

test('发布后人工修改原件，复核冲突保留修改后的备份并隔离', t => {
  const {root, file} = project(t)
  const ownership = initMilestonePlan(root)
  const dir = path.dirname(file)
  const original = fs.linkSync
  let backup = ''
  const link = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    original(from, to)
    backup = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.previous'))!)
    fs.writeFileSync(backup, token)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => updateMilestonePlan(root, ownership, {id: 'M01', title: '新'}), /冲突：M01.*previous/)
  } finally { link.mock.restore(); syncBuiltinESMExports() }
  assert.equal(fs.readFileSync(backup, 'utf8'), token)
  assert.equal(loadMilestones(root, [], {ownership}).ownership?.status, 'recovery_required')
})

test('模拟 darwin 同步绑定目录并恢复 cwd，禁止 chdir 时不写入', t => {
  const {root, file} = project(t)
  const dir = path.dirname(file)
  fs.mkdirSync(dir)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const cwd = process.cwd()
  const original = fs.openSync
  let bound = false
  const open = t.mock.method(fs, 'openSync', (name: string, flags: number, mode?: number) => {
    if (String(name).endsWith('.ao.lock')) {
      assert.equal(path.relative(dir, process.cwd()), '')
      assert.equal(name, path.basename(file) + '.ao.lock')
      bound = true
    }
    return original(name, flags, mode)
  })
  syncBuiltinESMExports()
  try {
    Object.defineProperty(process, 'platform', {value: 'darwin'})
    const ownership = initMilestonePlan(root)
    assert.ok(bound)
    assert.equal(process.cwd(), cwd)
    bound = false
    const chdir = t.mock.method(process, 'chdir', () => { throw new Error('禁止 chdir') })
    try {
      const empty = project(t)
      assert.throws(() => initMilestonePlan(empty.root), /禁止 chdir/)
      assert.deepEqual(fs.readdirSync(empty.root), [])
      assert.throws(() => updateMilestonePlan(root, ownership, {id: 'M01', title: '新'}), /禁止 chdir/)
      assert.equal(bound, false)
      assert.deepEqual(fs.readdirSync(dir), [path.basename(file)])
    } finally { chdir.mock.restore() }
  } finally {
    Object.defineProperty(process, 'platform', platform)
    open.mock.restore()
    syncBuiltinESMExports()
  }
})

test('拒绝 docs 目录链接和多链接文件', t => {
  const {root} = project(t)
  const other = project(t, true)
  fs.symlinkSync(path.dirname(other.file), path.join(root, 'docs'), 'junction')
  assert.throws(() => initMilestonePlan(root))
  assert.throws(() => adoptMilestonePlan(root, {mode: 'readonly_display'}))
  assert.equal(loadMilestones(root, [], {enforceOwnership: true}).ownership?.status, 'external_unapproved')
  fs.linkSync(other.file, other.file + '.link')
  assert.throws(() => adoptMilestonePlan(other.root, {mode: 'managed_sections', ids: ['M01']}))
})

test('真实 Git 对象：清单丢失、未完成、目标回退、登记提交自证均撤销核验', t => {
  const {root} = project(t, true)
  const ownership = adoptMilestonePlan(root, {mode: 'readonly_display'})
  const git = (args: string[], input = '') => execFileSync('git', args, {cwd: root, input, encoding: 'utf8', windowsHide: true}).trim()
  git(['init', '-b', 'main'])
  const tree = git(['mktree'])
  const object = (tree: string, parent = '') => git(['hash-object', '-w', '-t', 'commit', '--stdin'],
    'tree ' + tree + '\n' + (parent ? 'parent ' + parent + '\n' : '') +
    'author Test <t@example.org> 1700000000 +0000\ncommitter Test <t@example.org> 1700000000 +0000\n\nfixture\n')
  const base = object(tree)
  const delivered = object(tree, base)
  const blob = git(['hash-object', '-w', '--stdin'], '{}')
  const docs = git(['mktree'], '100644 blob ' + blob + '\tmilestone-acceptance.json\n')
  const recorded = object(git(['mktree'], '040000 tree ' + docs + '\tdocs\n'), delivered)
  const move = (to: string) => git(['update-ref', 'refs/heads/main', to])
  move(recorded)
  const manifest = path.join(root, 'docs/milestone-acceptance.json')
  const set = (commit: string, targetBranch = 'main') => fs.writeFileSync(manifest, JSON.stringify({
    version: 1, targetBranch, milestones: {M01: {taskIds: ['T-a'], commits: [commit]}},
  }))
  const read = (status = 'done') => loadMilestones(root, [{id: 'T-a', status}], {ownership, enforceOwnership: true, targetBranch: 'main'})
  set(delivered)
  const validate = (commit: string, status = 'done') => validateMilestoneEvidence(root, 'main',
    [{id: 'T-a', status}], {taskIds: ['T-a'], commits: [commit]})
  assert.deepEqual(validate(delivered).commits, [delivered])
  assert.throws(() => validate(delivered, 'running'))
  assert.throws(() => validate(recorded), /manifest-change/)
  const green = read()
  assert.equal(green.stages[0].status, '已验收')
  assert.equal(read('running').stages[0].status, '待验收')
  fs.unlinkSync(manifest)
  assert.equal(read().stages[0].planStatus, '已验收')
  assert.equal(read().stages[0].status, '待验收')
  assert.notEqual(milestoneSignature(green), milestoneSignature(read()))
  set(delivered)
  move(base)
  git(['update-ref', 'refs/heads/review', delivered])
  set(delivered, 'review')
  const strict = (options = {}) => loadMilestones(root, [{id: 'T-a', status: 'done'}],
    {ownership, enforceOwnership: true, ...options}).stages[0].status
  assert.equal(strict(), '待验收')
  assert.equal(strict({targetCommit: base}), '待验收')
  assert.equal(strict({targetCommit: delivered}), '已验收')
  assert.deepEqual(read().stages[0].acceptance, {source: 'evidence', result: 'target-unavailable', commits: [delivered]})
  set(delivered)
  assert.throws(() => validate(delivered), /commits-unreachable/)
  assert.equal(read().stages[0].status, '待验收')
  move(recorded)
  set(recorded)
  assert.deepEqual(read().stages[0].acceptance, {source: 'evidence', result: 'manifest-change', commits: [recorded]})
})
