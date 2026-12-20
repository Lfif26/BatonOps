import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('task-management.js', import.meta.url), 'utf8')

class FakeNode {
  children = []
  textContent = ''

  add(node) { this.append(node) }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = nodes }
  setAttribute() {}
  addEventListener(type, listener) { this[type] = listener }
}

function visibleText(node) {
  if (node.hidden) return ''
  return node.textContent + node.children.map(visibleText).join('')
}

test('工单编辑器收到过期暂停回执时保留窗口、草稿及其保存版本', async () => {
  const context = vm.createContext({})
  vm.runInContext(source, context)
  const task = {id: 'T', title: '工单', prompt: '任务说明', acceptance: '验收条件',
    profileId: 'p', status: 'blocked', revision: 3, dependencies: []}
  const current = {...task, revision: 4, title: '其他窗口更新的标题'}
  const calls = []
  const notices = []
  const dialog = {open: false, close() { this.open = false }}
  const ctx = {
    document: {createElement: () => new FakeNode(), getElementById: () => dialog},
    snapshot: {tasks: [task], runs: [{id: 'R1', taskId: 'T'}], profiles: [{id: 'p'}]},
    async call(method, params) {
      calls.push([method, {...params}])
      if (method === 'task.details') return {workflow: [], parentId: null, priority: 0}
      return {outcome: 'stale', stale: true}
    },
    async refresh() {
      calls.push(['snapshot'])
      this.snapshot.tasks = [current]
    },
    openDialog(_title, nodes) {
      dialog.open = true
      dialog.nodes = nodes
    },
    notify(message) { notices.push(message) }
  }
  const model = await context.boardTaskManagement.openEditor(ctx, task)
  const editor = dialog.nodes[0]
  model.refs.title.value = '尚未保存的草稿'
  ctx.snapshot.runs = [{id: 'R2', taskId: 'T'}, ...ctx.snapshot.runs]
  await model.refs.actions.children.find(node => node.textContent === '暂停派发').click()

  assert.deepEqual(calls, [['task.details', {id: 'T'}],
    ['task.pause', {id: 'T', expectedRunId: 'R1', expectedRevision: 3}], ['snapshot']])
  assert.equal(dialog.open, true)
  assert.equal(dialog.nodes[0], editor)
  assert.equal(model.state.status, 'blocked')
  assert.equal(model.refs.title.value, '尚未保存的草稿')
  assert.equal(notices.includes('已暂停派发'), false)
  assert.match(visibleText(dialog.nodes[0]), /未执行.*工单已变化/)
  assert.equal(model.payload().expectedRevision, 3)
})
