// Design System v1.0 §5.2. A fresh task takes precedence over stale terminal runs.
const labels = Object.freeze({
  queued:'待派单', waiting:'等待依赖', running:'运行中', external:'原生会话跟进中',
  approval:'待审批', review:'待验收', done:'已完成', failed:'失败', blocked:'受阻',
  quota:'额度受限', rework:'已要求返工', paused:'已暂停', cancelled:'已取消', lost:'已失联', unknown:'未知'
})
const mapped = Object.freeze({waiting_user:'approval',waiting_input:'approval',changes_requested:'rework',
  superseded:'cancelled',starting:'running',stopping:'running',succeeded:'done',completed:'done',accepted:'done',
  stopped:'cancelled',interrupted:'cancelled',quota_blocked:'quota'})
export function statusKey(task, latestRun) {
  const state = typeof task==='string' ? task : task?.status
  const run = typeof latestRun==='string' ? latestRun : latestRun?.status
  const key = state==='blocked' && run==='quota_blocked' ? 'quota' :
    state==='running' && ['waiting_user','waiting_input','lost'].includes(run) ? (Object.hasOwn(mapped,run)?mapped[run]:run):
      state ?? run ?? 'unknown'
  return Object.hasOwn(mapped,key)?mapped[key]:Object.hasOwn(labels,key)?key:'unknown'
}
export function statusLabel(key) {return Object.hasOwn(labels,key)?labels[key]:labels.unknown}
