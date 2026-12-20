'use strict'

// 浏览器轮询只替换 snapshot，不重建筛选对象，因此用户的选择会保留。
;(function (root) {
  const ALL_EMPTY = '还没有任务，可新建第一张工单。'
  const REVIEW_EMPTY = '暂无待验收任务，关闭「只看待验收」可查看全部任务。'

  function createTaskFilter() {
    let reviewOnly = false
    return {
      get reviewOnly() { return reviewOnly },
      toggle() { reviewOnly = !reviewOnly; return reviewOnly },
      view(tasks) {
        const visible = reviewOnly ? tasks.filter(task => task.status === 'review') : tasks.slice()
        return {
          tasks: visible,
          count: visible.length,
          emptyText: reviewOnly ? REVIEW_EMPTY : ALL_EMPTY
        }
      }
    }
  }

  root.boardFilter = {createTaskFilter}
})(typeof window === 'undefined' ? globalThis : window)
