import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('task-filter.js', import.meta.url), 'utf8')

function createFilter() {
  const window = {}
  vm.runInNewContext(source, { window })
  return window.boardFilter.createTaskFilter()
}

const tasks = () => [
  { id: 'T-1', status: 'queued' },
  { id: 'T-2', status: 'review' },
  { id: 'T-3', status: 'review' },
  { id: 'T-4', status: 'done' }
]
const ids = list => list.map(task => task.id)

test('默认显示全部任务，计数为全部数量', () => {
  const filter = createFilter()
  const view = filter.view(tasks())
  assert.equal(filter.reviewOnly, false)
  assert.equal(view.count, 4)
  assert.deepEqual(ids(view.tasks), ['T-1', 'T-2', 'T-3', 'T-4'])
  assert.equal(view.emptyText, '还没有任务，可新建第一张工单。')
})

test('开启后只显示待验收任务，计数和提示随筛选变化', () => {
  const filter = createFilter()
  assert.equal(filter.toggle(), true)
  const view = filter.view(tasks())
  assert.equal(view.count, 2)
  assert.deepEqual(ids(view.tasks), ['T-2', 'T-3'])
  assert.match(view.emptyText, /暂无待验收任务/)
})

test('没有待验收任务时返回空列表和准确提示', () => {
  const filter = createFilter()
  filter.toggle()
  const view = filter.view(tasks().filter(task => task.status !== 'review'))
  assert.equal(view.count, 0)
  assert.deepEqual(view.tasks, [])
  assert.equal(view.emptyText, '暂无待验收任务，关闭「只看待验收」可查看全部任务。')
})

test('轮询刷新保留筛选选择，关闭后恢复全部任务', () => {
  const filter = createFilter()
  filter.toggle()
  for (const snapshot of [tasks(), tasks().slice(), [...tasks(), { id: 'T-5', status: 'review' }]]) {
    const view = filter.view(snapshot)
    assert.equal(filter.reviewOnly, true)
    assert.ok(view.tasks.every(task => task.status === 'review'))
  }
  assert.equal(filter.view(tasks()).count, 2)
  assert.equal(filter.toggle(), false)
  const all = filter.view(tasks())
  assert.equal(all.count, 4)
  assert.deepEqual(ids(all.tasks), ['T-1', 'T-2', 'T-3', 'T-4'])
})

test('筛选不修改原任务数组', () => {
  const filter = createFilter()
  const original = tasks()
  filter.toggle()
  filter.view(original)
  assert.equal(original.length, 4)
})
