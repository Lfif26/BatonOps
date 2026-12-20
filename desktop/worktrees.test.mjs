import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('worktrees.js', import.meta.url), 'utf8')

function load() {
  const window = {}
  vm.runInNewContext(source, {window})
  return window.boardWorktrees
}

const board = load()

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this._text = ''
    this.className = ''
    this.dataset = {}
  }

  get textContent() {
    return this.children.length
      ? this.children.map(child => typeof child === 'string' ? child : child.textContent).join('')
      : this._text
  }

  set textContent(value) {
    this._text = String(value)
    this.children = []
  }

  append(...nodes) {
    for (const node of nodes) if (node != null) this.children.push(node)
  }

  querySelectorAll(tag) {
    const wanted = String(tag).toUpperCase()
    const result = []
    const visit = node => {
      for (const child of node.children || []) {
        if (typeof child === 'string') continue
        if (child.tagName === wanted) result.push(child)
        visit(child)
      }
    }
    visit(this)
    return result
  }
}

function documentFixture() {
  return {createElement(tag) { return new FakeElement(tag) }}
}

function entry(overrides) {
  return {
    kind: 'own',
    path: 'E:/项目 根/.ao/worktrees/A-测试 树',
    displayPath: '.ao/worktrees/A-测试 树',
    insideProject: true,
    head: '2222222222222222222222222222222222222222',
    branch: 'refs/heads/ao/a-test',
    branchName: 'ao/a-test',
    detached: false,
    bare: false,
    locked: false,
    lockReason: '',
    prunable: false,
    pruneReason: '',
    present: true,
    missing: false,
    managed: true,
    dirty: 'clean',
    changedFiles: 0,
    task: null,
    run: null,
    active: false,
    historical: true,
    protected: false,
    reviewRequired: true,
    reviewReasons: ['没有关联的当前执行，属于历史项'],
    note: '本项目 A-* 工单工作树；仅只读核对，不删除、不 prune。',
    error: '',
    ...overrides
  }
}

const inventory = {
  version: 1,
  ok: true,
  error: '',
  root: 'E:/项目 根',
  generatedAt: '2026-11-22T08:30:00.000Z',
  summary: {
    total: 3, main: 1, own: 1, external: 1, locked: 1, missing: 1, prunable: 1,
    dirty: 1, unscanned: 1, active: 1, historical: 2, reviewRequired: 3
  },
  entries: [
    entry({
      kind: 'main', path: 'E:/项目 根', displayPath: '.', branchName: 'main',
      head: '1111111111111111111111111111111111111111', dirty: 'clean',
      historical: false, reviewRequired: false, reviewReasons: [], managed: false,
      note: '主仓不纳入工作树回收。'
    }),
    entry({
      locked: true, lockReason: '保留 复核', dirty: 'dirty', changedFiles: 2,
      task: {id: 'T-1', title: '关联 工单', status: 'running'},
      run: {id: 'R-1', taskId: 'T-1', status: 'running', updatedAt: '2026-11-22T08:00:00.000Z'},
      active: true, historical: false, protected: true, reviewRequired: true,
      reviewReasons: ['Git 已锁定：保留 复核', '有未提交改动，清理前需人工复核']
    }),
    entry({
      kind: 'external', path: 'C:/外部 路径/工作 树', displayPath: 'C:/外部 路径/工作 树',
      insideProject: false, head: '3333333333333333333333333333333333333333',
      branch: null, branchName: null, detached: true, locked: false,
      missing: true, present: false, prunable: true, pruneReason: '目录缺失',
      dirty: 'unknown', changedFiles: null, task: null, run: null,
      active: false, historical: true, protected: true, reviewRequired: true,
      reviewReasons: ['工作树目录缺失', '外部或未归类工作树，只显示 Git 登记信息'],
      note: '外部或未归类工作树；未执行 status，未读取目录内容。'
    })
  ]
}

test('分组、标题、徽标和事实覆盖主仓、工单树与外部缺失项', () => {
  const groups = board.groupEntries(inventory.entries)
  assert.equal(JSON.stringify(groups.map(group => [group.id, group.items.length])),
    JSON.stringify([['main', 1], ['own', 1], ['external', 1]]))
  assert.equal(board.entryTitle(inventory.entries[0]), '主仓')
  assert.equal(board.entryTitle(inventory.entries[1]), '关联 工单')
  assert.equal(board.entryTitle(inventory.entries[2]), '工作 树')

  const ownBadges = board.entryBadges(inventory.entries[1]).map(badge => badge.label)
  assert.ok(ownBadges.includes('工单工作树'))
  assert.ok(ownBadges.includes('Git 锁定'))
  assert.ok(ownBadges.includes('有未提交改动'))
  assert.ok(ownBadges.includes('运行中'))
  assert.ok(ownBadges.includes('需人工复核'))
  assert.equal(ownBadges.includes('历史项'), false)

  const externalBadges = board.entryBadges(inventory.entries[2]).map(badge => badge.label)
  assert.ok(externalBadges.includes('目录缺失'))
  assert.ok(externalBadges.includes('可清理（未执行）'))
  assert.ok(externalBadges.includes('历史项'))

  const facts = board.entryFacts(inventory.entries[1])
  assert.ok(facts.some(([name, value]) => name === '路径' && value.includes('A-测试 树')))
  assert.ok(facts.some(([name, value]) => name === '关联工单' && value.includes('关联 工单')))
  assert.ok(facts.some(([name, value]) => name === '关联 Run' && value.includes('R-1')))
  assert.ok(facts.some(([name, value]) => name === '未提交' && value.includes('有未提交改动')))
  assert.ok(facts.some(([name, value]) => name === '复核原因' && value.includes('Git 已锁定')))
  assert.equal(board.formatHead('abcdef1234567890'), 'abcdef123456')
  assert.equal(board.formatHead(''), '未记录')
  assert.equal(board.statusLabel('waiting_user'), '等待用户')
})

test('摘要写明只读、外部不扫描、需复核数量，且界面没有删除或 prune 按钮', () => {
  const summary = board.summaryText(inventory)
  assert.match(summary, /共 3 个/)
  assert.match(summary, /锁定 1/)
  assert.match(summary, /缺失 1/)
  assert.match(summary, /需复核 3/)

  const doc = documentFixture()
  let dialog = null
  const container = board.openWorktrees({
    doc,
    openDialog(title, nodes) { dialog = {title, nodes} }
  }, inventory)
  assert.ok(container)
  assert.equal(dialog.title, '工作树清单')
  assert.equal(dialog.nodes[0], container)
  const text = container.textContent
  assert.match(text, /只读工作树清单/)
  assert.match(text, /主仓/)
  assert.match(text, /工单工作树/)
  assert.match(text, /外部\/未归类/)
  assert.match(text, /A-测试 树/)
  assert.match(text, /C:\/外部 路径\/工作 树/)
  assert.match(text, /不删除、不 prune/)
  assert.match(text, /不执行 status、不读取目录内容/)
  assert.equal(container.querySelectorAll('button').length, 0)
})

test('读取失败和缺少文档对象有明确降级', () => {
  const failed = {version: 1, ok: false, error: '不是 Git 工作树', root: '', generatedAt: '', entries: [], summary: {}}
  assert.match(board.summaryText(failed), /不是 Git 工作树/)
  const doc = documentFixture()
  const container = board.renderInventory(doc, failed)
  assert.match(container.textContent, /没有读取到可核对的工作树/)
  assert.equal(board.openWorktrees({}, inventory), null)
})

test('模块只提供只读视图，不暴露删除、prune 或写操作', () => {
  for (const name of ['remove', 'prune', 'delete', 'deleteEntry', 'cleanup', 'write', 'repair']) {
    assert.equal(typeof board[name], 'undefined', name)
  }
})
