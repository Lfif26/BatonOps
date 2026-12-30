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

  setAttribute(name,value){this[name]=value}
  focus(){this.ownerDocument.activeElement=this}
  contains(node){return this===node || this.children.some(child=>child?.contains?.(node))}
  replaceChildren(...nodes){
    if(this.contains(this.ownerDocument.activeElement))this.ownerDocument.activeElement=null
    this.children=[];this.append(...nodes)
  }
  replaceWith(node){const i=this.parent.children.indexOf(this);this.parent.children[i]=node;node.parent=this.parent}
  append(...nodes) {
    for (const node of nodes) if (node != null) {this.children.push(node);if(typeof node==="object")node.parent=this}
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
  const doc={activeElement:null,createElement(tag){
    return Object.assign(new FakeElement(tag),{ownerDocument:doc})
  }}
  return doc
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

test('复核分页、保留项、精确确认、重验回显和旧回执隔离',async()=>{
  const doc=documentFixture(),calls=[]
  let live=true,resolveLate,late=false
  const id='wt-'+'a'.repeat(64),fingerprint='b'.repeat(64), row={id,fingerprint,path:'only-candidate',taskId:'T-42',delivery:'merged'}
  const host=board.openWorktrees({doc,cleanupCurrent:()=>live,call:async(m,p)=>{
    calls.push([m,JSON.parse(JSON.stringify(p))])
    if(m==='worktree.inventory')return inventory
    if(m==='worktree.cleanup.execute')return [{id,status:'skipped',reasons:['ownership-changed']}]
    if(late)return new Promise(resolve=>{resolveLate=resolve})
    return {ok:true,candidates:p.offset?[]:[row],protected:[{id:'keep',path:'protected-item',reasons:['dirty']}],page:{nextOffset:p.offset?null:25}}
  }},inventory)
  const button=name=>host.querySelectorAll('button').find(b=>b.textContent===name)
  await button('检查可复核清理').onclick()
  assert.match(host.textContent,/protected-item.*dirty/)
  assert.equal(host.querySelectorAll('input').length,1)
  assert.equal(button('清理选中工作树').disabled,true)
  await button('下一页').onclick()
  assert.equal(calls.at(-1)[1].offset,25)
  await button('上一页').onclick();button('全选本页候选').onclick()
  await button('试运行').onclick();assert.deepEqual(calls.at(-1)[1],{confirmations:[{id,fingerprint}],dryRun:true})
  button('清理选中工作树').onclick()
  assert.equal(doc.activeElement,button('返回复核'))
  button('返回复核').onclick()
  assert.equal(doc.activeElement,button('清理选中工作树'))
  doc.activeElement.onclick()
  assert.equal(calls.filter(([m,p])=>m.endsWith('execute')&&!p.dryRun).length,0)
  await button('确认清理以上工作树').onclick()
  assert.deepEqual(calls.slice(-3).map(([m])=>m),['worktree.cleanup.execute','worktree.inventory','worktree.cleanup.plan'])
  assert.deepEqual(calls.at(-3)[1],{confirmations:[{id,fingerprint}],dryRun:false})
  assert.match(host.textContent,/已跳过.*ownership-changed/)
  late=true
  const loading=button('检查可复核清理').onclick()
  live=false;resolveLate({ok:false,error:'late result'});await loading
  assert.doesNotMatch(host.textContent,/late result/)
})

test('执行过程中不可重复发送，关闭或切项目后不给旧回执刷新清单',async()=>{
  const doc=documentFixture(),calls=[]
  let active=true,finish
  const id='wt-'+'c'.repeat(64),fingerprint='d'.repeat(64)
  const host=board.openWorktrees({doc,cleanupCurrent:()=>active,call:async(m,p)=>{
    calls.push([m,p])
    if(m.endsWith('execute'))return new Promise(resolve=>{finish=resolve})
    return {ok:true,protected:[],candidates:[{id,fingerprint,path:'fixture',taskId:'T',delivery:'archived'}]}
  }},inventory)
  const find=name=>host.querySelectorAll('button').find(b=>b.textContent===name)
  await find('检查可复核清理').onclick()
  find('全选本页候选').onclick()
  find('清理选中工作树').onclick()
  const confirm=find('确认清理以上工作树')
  const inflight=confirm.onclick();confirm.onclick()
  active=false
  finish([{id,status:'removed',reasons:[]}]);await inflight
  assert.equal(calls.length,2)
  assert.doesNotMatch(host.textContent,/已移除/)
})

test('保留项只补当前只读清单精确路径的已知关联工单，歧义、路径别名或其他项目不猜测',async()=>{
  const root='E:\\project', prefix='E:/project/.ao/worktrees/'
  const owner=(name,id,title,more={})=>entry({
    path:root+'\\.ao\\worktrees\\'+name,displayPath:'.ao/worktrees/'+name,
    task:{id,title,status:'done'},...more
  })
  const rows=['A-known','A-unknown','A-duplicate','A-wrongCase','A-ambiguous-run','A-ambiguous-task','A-external','A-collision']
    .map(name=>({id:name,path:prefix+name,reasons:[name==='A-ambiguous-run'?'owner-unknown-or-ambiguous':
      name==='A-ambiguous-task'?'owner-task-unknown-or-ambiguous':'locked-or-prunable']}))
  rows.push({id:'other',path:'E:/other/.ao/worktrees/A-known',reasons:['outside-owned-A-worktrees']})
  const fresh={ok:true,root,entries:[
    owner('A-known','T-42','<b>保留的历史交付</b>'),owner('A-not-exact','NOT-ALIAS','basename',{displayPath:prefix+'A-unknown'}),
    owner('A-duplicate','NOT-A','任务A'),owner('A-duplicate','NOT-B','任务B'),
    owner('A-WrongCase','NOT-CASE','大小写不同'),
    owner('A-ambiguous-run','NOT-LATEST','清单最新不等于唯一归属'),
    owner('A-ambiguous-task','NOT-TASK','同任务ID歧义'),
    owner('A-external','NOT-EXTERNAL','不属当前项目',{kind:'external',insideProject:false}),
    owner('A-collision','NOT-DISPLAY','同名但异路径',{path:'E:\\other\\.ao\\worktrees\\A-collision'})
  ]}
  const calls=[]
  let currentInventory=fresh
  const host=board.openWorktrees({doc:documentFixture(),cleanupCurrent:()=>true,call:async m=>{
    calls.push(m)
    return m==='worktree.inventory'?currentInventory:{ok:true,root,candidates:[],protected:rows}
  }},{ok:true,root,entries:[owner('A-known','PREVIOUS','过期清单')]})
  const check=()=>host.querySelectorAll('button').find(b=>b.textContent==='检查可复核清理').onclick()
  const kept=()=>host.querySelectorAll('p').filter(p=>p.textContent.startsWith('E:/') && p.textContent.includes(' · '))
  await check()
  assert.deepEqual(calls,['worktree.cleanup.plan','worktree.inventory'])
  assert.equal(host.querySelectorAll('input').length,0)
  assert.equal(kept().length,rows.length)
  assert.match(kept()[0].textContent,/清单关联工单：T-42 · <b>保留的历史交付<\/b> · locked-or-prunable/)
  assert.equal(host.querySelectorAll('b').length,0)
  for(const line of kept().slice(1))assert.match(line.textContent,/未提供工单/)
  currentInventory={...fresh,root:'E:\\other'}
  await check()
  assert.match(kept()[0].textContent,/未提供工单/)
  assert.doesNotMatch(kept()[0].textContent,/T-42|PREVIOUS/)
  currentInventory={ok:false,error:'当前清单不可读'}
  await check()
  assert.match(kept()[0].textContent,/未提供工单/)
})

test('切换项目后忽略为保留行发起的迟到只读清单',async()=>{
  const root='E:\\old', path='E:\\old\\.ao\\worktrees\\A-1'
  let resolveInventory, inventoryStarted, live=true
  const started=new Promise(resolve=>{inventoryStarted=resolve})
  const host=board.openWorktrees({doc:documentFixture(),cleanupCurrent:()=>live,call:async m=>{
    if(m==='worktree.inventory')return new Promise(resolve=>{resolveInventory=resolve;inventoryStarted()})
    return {ok:true,root,candidates:[],protected:[{id:'p',path,reasons:['locked-or-prunable']}]}
  }},{ok:true,root,entries:[]})
  const inflight=host.querySelectorAll('button').find(b=>b.textContent==='检查可复核清理').onclick()
  await started
  live=false
  resolveInventory({ok:true,root,entries:[entry({path,task:{id:'T-STALE',title:'旧项目的工单'}})]})
  await inflight
  assert.doesNotMatch(host.textContent,/旧项目的工单|locked-or-prunable/)
})
