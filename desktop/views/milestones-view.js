import { statusKey, statusLabel } from '../status-map.js'

import '../milestones.js'
const {ownershipOf, mayDisplay, ownershipNotice, appendTemplateCopy, validReceipt, planState, manifestChange} = globalThis.boardMilestones

const unknown = '未知'
const labels = Object.freeze({ accepted:'已验收', active:'进行中', pending:'待开始', review:'待验收', unknown })
const planProgressStates = new Map([['进行中','active'],['待开始','pending'],['待验收','review']])
const verification = new Map([
  ['verified','目标分支提交已核验'],
  ['manifest-change',manifestChange],
  ['tasks-not-done','关联工单尚未全部完成'],
  ['invalid-record','验收记录缺失或无效'],
  ['target-unavailable','目标分支暂不可核验'],
  ['git-unavailable','Git 暂不可核验'],
  ['commits-unreachable','登记提交未通过可达性核验'],
])
const shaPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const list = value => Array.isArray(value) ? value : []
const text = value => typeof value === 'string' ? value.trim() : ''
let nextViewId = 0

// The validated backend receipt matters independently of the plan's stage label.
function readStage(row, snapshotTasks) {
  if (!/^M\d{2,4}$/.test(text(row?.id))) return null
  const receipt = row.acceptance?.source === 'evidence' ? row.acceptance : null
  const declaredCommits = Array.from(list(receipt?.commits))
  const validCommits = declaredCommits.filter(sha => typeof sha === 'string' && shaPattern.test(sha))
  const commits = [...new Set(validCommits)]
  const verified = validReceipt(receipt)
  const planStatus = text(planState(row)) || unknown
  const planClaimsAcceptance = !verified && planStatus === labels.accepted
  const state = receipt
    ? verified ? 'accepted' : receipt.result === 'tasks-not-done' ? 'review' : 'unknown'
    : planProgressStates.get(row.status) ?? 'unknown'
  const refs = new Map([...list(row.linkedTasks),...list(row.tasks)].filter(task => text(task?.id)).map(task => [task.id, task]))
  const ids = [...new Set([...list(row.taskIds).filter(id => text(id)), ...refs.keys()])]
  const tasks = ids.map(id => {
    const ref = refs.get(id), snapshot = snapshotTasks.get(id)
    const raw = text(snapshot?.status) || text(ref?.status)
    return {id, title:text(snapshot?.title) || text(ref?.title), raw, status:statusKey(raw),
      real:!!snapshot || !!raw || !!text(ref?.title)}
  })
  const display = text(row.displayId)
  const caption = display && display !== row.id ? display + '（' + row.id + '）' : row.id
  return {id:row.id, displayId:display || row.id, caption, version:text(row.versionGroup), title:text(row.title), planStatus, state, verified, commits, receipt, planClaimsAcceptance,
    evidence:text(row.evidence), remaining:text(row.remaining), tasks}
}

export function createMilestonesView({ container, call, onSelectTask, onCopyText }) {
  const doc = container.ownerDocument
  const id = 'ao-ms-' + ++nextViewId
  const el = (tag, cls, content) => {
    const node = doc.createElement(tag)
    if (cls) node.className = cls
    if (content != null) node.textContent = content
    return node
  }
  const icon = (name, fallback, size = 'xs') => {
    const node = globalThis.AOBatonIcons?.icon(name, size) || el('span','ao-icon',fallback)
    node.setAttribute('aria-hidden','true')
    return node
  }
  const tag = (label, tone) => {
    const node = el('span','ao-tag',label)
    node.dataset.font = 'sans'
    if (tone) node.dataset.tone = tone
    return node
  }
  const pill = (state,label) => {
    const node = el('span','ao-status')
    node.dataset.status = statusKey(state)
    node.append(el('span','ao-status__dot'),el('span',null,label))
    return node
  }
  function btn(cls, content, action) {
    const node = el('button',cls,content)
    node.type = 'button'
    node.addEventListener('click', action)
    return node
  }
  const root = el('section','ao-governance-mq gov-window--milestones')
  const body = el('div','gov-page-body gov-ms-page')
  root.append(body)
  container.append(root)
  let model = null, selected = null, flight = null, revision = 0, destroyed = false, error = ''
  let snapshotTasks = new Map()
  let project, epoch, seq
  const collapsed = new Map()
  let renderVersion = 0
  let disclosure = null
  const detailControls = new Map()
  const detailKeys = new WeakMap()
  function bindDetailControl(key,node) {
    detailControls.set(key,node)
    detailKeys.set(node,key)
  }
  const statesByPill = {accepted:'done',active:'running',review:'review',pending:'queued',unknown:'unknown'}

  function emptyPlan() {
    const guide = el('section','ao-plan-guide')
    guide.append(evidenceRow('unknown','未知 · 暂无可核验的里程碑计划',
      error || '在项目的 docs/开发计划.md 中添加「## 里程碑进度」，按以下六列填表，保存后刷新。请保留原有计划内容。'))
    if (error || !model) return guide
    const version = renderVersion
    appendTemplateCopy(doc,guide,onCopyText,() => !destroyed && version === renderVersion)
    return guide
  }

  function copyButton(sha, chip = false) {
    const node = btn(chip ? 'gov-sha-chip' : 'ao-btn ao-btn--ghost', null, async () => {
      try {
        await onCopyText(sha)
        if (!destroyed) {
          live.textContent = '已复制完整 SHA'
        }
      } catch {
        if (!destroyed) live.textContent = '复制失败，请重试'
      }
    })
    node.dataset.size = 'xs'
    node.title = '复制完整 SHA：' + sha
    node.setAttribute('aria-label',node.title)
    node.disabled = typeof onCopyText !== 'function'
    bindDetailControl((chip ? 'sha:' : 'lock:') + sha,node)
    if (chip) node.append(icon('git-commit','·'),el('span',null,sha.slice(0,7)),icon('copy','⧉'))
    else node.append(icon('copy','⧉'),'复制')
    return node
  }

  function fact(label,value,note) {
    const node = el('div','gov-ms-fact')
    const content = el('div','gov-ms-fact__val')
    if (value == null) {
      node.dataset.unknown = 'true'
      content.append(icon('help-circle','?'),unknown)
    } else if (typeof value === 'string') content.textContent = value
    else content.append(...value)
    node.append(el('span','gov-ms-fact__label',label),content)
    if (note) node.append(el('span','ao-text-meta',note))
    return node
  }

  function evidenceRow(state,title,detail) {
    const row = el('div','gov-evidence-row')
    row.dataset.evidenceState = state
    const copy = el('div','gov-evidence-row__copy')
    const top = el('div','gov-evidence-row__top')
    top.append(el('strong','ao-text-card',title),tag(
      state === 'verified' ? '已核验' : state === 'partial' ? '计划记载' : unknown,
      state === 'verified' ? 'accent' : undefined))
    copy.append(top,el('p','ao-text-meta',detail))
    row.append(icon(state === 'verified' ? 'check-circle' : state === 'partial' ? 'clock' : 'help-circle',
      state === 'verified' ? '✓' : state === 'partial' ? '◷' : '?','sm'),copy)
    return row
  }

  // Keep declared links navigable without counting unresolved IDs as real work.
  function workButton(task) {
    const row = btn('gov-ms-task milestone-task',null,() => onSelectTask?.(task.id))
    row.dataset.taskId = task.id
    bindDetailControl('task:' + task.id,row)
    row.disabled = typeof onSelectTask !== 'function'
    const left = el('span','gov-ms-task__left')
    left.append(el('code',null,task.id),el('span','gov-ms-task__title',task.title || '未取得工单详情'))
    const label = task.status === 'review' ? '去验收' : '打开'
    row.append(left,pill(task.status,statusLabel(task.status)),el('span',null,label))
    return row
  }

  function workSummary(stage) {
    const line = el('div','gov-ms-work-summary')
    const real = stage.tasks.filter(task => task.real)
    if (!real.length) {
      line.textContent = stage.tasks.length ? '关联工单详情尚未取得（不估算进度）' : '尚未关联工单（不估算进度）'
      return line
    }
    const done = real.filter(task => task.raw === 'done').length
    const counts = states => real.filter(task => states.includes(task.status)).length
    const meter = el('progress')
    meter.max = real.length
    meter.value = done
    meter.setAttribute('aria-label','按关联工单计数，未经核验')
    line.append(el('strong',null,'工单进度：'+done+'/'+real.length+' 已完成（按关联工单计数，未经核验）'),meter,
      el('span',null,counts(['running'])+' 运行 · '+counts(['review'])+' 待验收 · '+counts(['blocked','failed','rework'])+' 受阻'))
    if (stage.tasks.length > real.length) line.append(el('span',null,'另有 '+(stage.tasks.length-real.length)+' 个登记 ID 未取得详情，未计入'))
    return line
  }

  function businessGrid(stage) {
    const state = disclosure
    const grid = el('div','gov-ms-business')
    function section(name) {
      const node = el('section','gov-ms-section')
      node.append(el('h4','ao-text-card',name)); grid.append(node)
      return node
    }
    const split = value => value.split(/[;；\r\n]+/).map(item => item.trim()).filter(item => item && item !== '—')
    const checked = /^(?:[-*]\s*)?\[x\]\s*/i
    function rows(node, items, empty, limit) {
      if (!items.length) { node.append(el('p',null,empty)); return }
      const ul = el('ul','gov-ms-lines')
      const entries = items.map((item,index) => {
        const li = el('li',null,item)
        li.hidden = limit != null && index >= limit && !state.remaining
        ul.append(li); return li
      })
      node.append(ul)
      if (limit == null || items.length <= limit) return
      const toggle = btn('ao-btn ao-btn--ghost',state.remaining ? '收起' : '展开全部',() => {
        const open = toggle.getAttribute('aria-expanded') !== 'true'
        state.remaining = open
        entries.slice(limit).forEach(li => { li.hidden = !open })
        toggle.setAttribute('aria-expanded',String(open)); toggle.textContent = open ? '收起' : '展开全部'
      })
      toggle.setAttribute('aria-expanded',String(!!state.remaining))
      bindDetailControl('remaining',toggle)
      node.append(toggle)
    }
    const goals = split(stage.evidence), remaining = split(stage.remaining)
    rows(section('目标与验收条件'),goals,'计划暂未填写验收依据')
    rows(section('剩余事项 / 下一步'),remaining.filter(item => !checked.test(item)),'计划中无未结剩余事项',3)
    const completed = section('已完成')
    const done = stage.tasks.filter(t => t.real && t.raw === 'done')
    for (const task of done) completed.append(workButton(task))
    const recorded = [...new Set([...goals,...remaining].filter(item => checked.test(item)).map(item => item.replace(checked,'')).filter(Boolean))]
    if (recorded.length || !done.length) rows(completed,recorded,'暂无已完成记录')
    const active = section('在途工单')
    const others = stage.tasks.filter(t => t.raw !== 'done')
    const live = others.filter(t => t.real && !['done','cancelled','unknown'].includes(t.status))
    for (const task of live) active.append(workButton(task))
    if (others.length > live.length) {
      const extra = el('details')
      const toggle = el('summary',null,'其他关联记录（不计为在途）')
      extra.open = !!state.other
      // An initial toggle is asynchronous; ignore events from no-longer-mounted details.
      extra.addEventListener('toggle',() => { if (extra.isConnected) state.other = extra.open })
      bindDetailControl('other',toggle)
      extra.append(toggle)
      for (const task of others.filter(t => !live.includes(t))) extra.append(workButton(task))
      active.append(extra)
    }
    if (!live.length) active.append(el('p',null,!stage.tasks.length ? '尚未登记关联工单' : others.some(t => !t.real || t.status === 'unknown') ? '在途状态待确认' : '当前无在途工单'))
    return grid
  }

  function detail(stage, currentId) {
    const card = el('article','gov-ms-detail milestone-stage')
    card.id = id + '-detail'
    card.setAttribute('role','tabpanel')
    card.setAttribute('aria-labelledby',id + '-' + stage.id)
    card.setAttribute('aria-live','polite')
    const head = el('header','gov-ms-detail__head')
    const titleBox = el('div','gov-ms-detail__title')
    titleBox.append(tag([stage.version,stage.caption].filter(Boolean).join(' · ')),el('h3','ao-text-page',stage.title || unknown),
      pill(statesByPill[stage.state], labels[stage.state]))
    titleBox.append(tag('计划状态 · ' + stage.planStatus))
    if (stage.id === currentId) titleBox.append(tag('当前优先阶段','amber'))
    if (stage.planClaimsAcceptance) titleBox.append(tag('计划标示：已验收 · 待结构化回执核验','amber'))
    const result = stage.receipt?.result
    const checked = stage.verified ? verification.get('verified') :
      '未知 · ' + (verification.get(result === 'verified' ? 'invalid-record' : result) ??
        '缺少结构化验收证据；计划状态不等于实测核验')
    head.append(titleBox)
    const countsKnown = stage.verified && stage.tasks.length > 0 &&
      stage.tasks.every(task => task.status !== 'unknown')
    const facts = el('div','gov-ms-facts')
    // No distinct locked baseline or target-branch name is present in MilestoneModel.
    // A single verified acceptance commit is shown as such, not inferred from chronology.
    const single = stage.verified && stage.commits.length === 1 ? stage.commits[0] : null
    facts.append(
      fact('基线 / 锁定提交 SHA', single ? [el('code',null,single.slice(0,7)),copyButton(single)] : null,
        single ? '唯一已核验的登记提交；独立基线未上报' :
          stage.verified ? '以下列出已核验提交；未单列锁定基线' : '尚无已核验的锁定提交'),
      fact('关联工单通过项 / 总数',countsKnown ? stage.tasks.filter(task => task.status === 'done').length + ' / ' + stage.tasks.length : null,
        countsKnown ? '按已登记工单状态统计' : '缺少完整结构化验收证据，不估算完成度'),
      fact('目标分支提交核验',stage.verified ? stage.commits.length + ' / ' + stage.commits.length + ' 可达' : null,
        stage.verified ? '服务已核验；目标分支名未上报' : checked),

    )

    const evidence = el('section','gov-ms-section')
    const entries = el('div','gov-evidence-list')
    entries.append(evidenceRow(stage.verified ? 'verified' : 'unknown','Git 目标分支提交核验',checked))
    if (stage.evidence) entries.append(evidenceRow('partial','计划中的验收依据',stage.evidence))
    else entries.append(evidenceRow('unknown','实测／审计回执','未知 · 未登记独立实测或审计依据'))
    evidence.append(el('h4','ao-text-card','实测与审计证据条目'),entries)
    if (stage.commits.length) {
      const commits = el('div','gov-sha-list')
      for (const sha of stage.commits) commits.append(copyButton(sha,true))
      evidence.append(el('h4','ao-text-card',stage.verified ? '已登记的可达提交' : '登记提交（尚未核验）'),commits)
    }
    const verificationBox = el('section','gov-ms-verification')
    const content = el('div','gov-ms-verification__body')
    content.id = id + '-proof-' + stage.id
    content.append(facts,evidence)
    const badge = el('div','gov-ms-verification__bar')
    const warning = stage.planClaimsAcceptance
    if (warning) badge.dataset.warning = 'true'
    const n = stage.receipt ? 1 : 0
    const caption = warning ? '计划已标完成，但尚无通过的机器核验' :
      stage.verified ? '已核验' : n ? '尚未通过' : '尚未开始'
    badge.append(el('strong',null,'机器核验：'+caption),el('span',null,'证据 '+Number(stage.verified)+'/'+n+
      ' · SHA '+(stage.commits[0]?.slice(0,7) || '—')+' · 分支 —'))
    // A newly arriving pass/failure/plan mismatch needs its own initial disclosure.
    const proof = JSON.stringify([!!stage.receipt,stage.planClaimsAcceptance,stage.verified,result,stage.commits])
    if (disclosure.proof !== proof) {
      disclosure.proof = proof
      disclosure.verify = undefined
    }
    const state = disclosure
    const toggle = btn('ao-btn ao-btn--ghost',null,() => {
      state.verify = content.hidden
      expand(state.verify)
    })
    function expand(open) {
      content.hidden = !open
      toggle.setAttribute('aria-expanded',String(open))
      toggle.textContent = open ? '收起核验详情 ▴' : '核验详情 ▾'
    }
    toggle.setAttribute('aria-controls',content.id)
    bindDetailControl('verify',toggle)
    expand(disclosure.verify ?? (!!stage.receipt || stage.planStatus === labels.accepted))
    badge.append(toggle); verificationBox.append(badge,content)
    card.append(head,workSummary(stage),businessGrid(stage),verificationBox)
    return card
  }

  const live = el('p','gov-sr-status')
  live.setAttribute('role','status')
  function render(moveFocus = false, focusVersion = null, scopeChanged = false) {
    if (destroyed) return
    ++renderVersion
    const previousDisclosure = disclosure
    const focusDetail = previousDisclosure && detailKeys.get(doc.activeElement)
    const focusId = !scopeChanged && doc.activeElement?.dataset?.msId
    const focusedVersion = !scopeChanged && doc.activeElement?.dataset?.msVersion
    detailControls.clear()
    const owner = ownershipOf(model)
    const header = el('header','gov-mq-head')
    const heading = el('div','gov-mq-head__copy')
    heading.append(el('h2','ao-text-page','里程碑与验收台账'))
    const actions = el('div','gov-mq-actions')
    const refreshBtn = btn('ao-btn ao-btn--ghost','刷新',refresh)
    refreshBtn.dataset.size = 'sm'
    header.append(heading,actions)
    if (!mayDisplay(owner)) {
      selected = null
      collapsed.clear()
      disclosure = null
      live.textContent = ''
      actions.append(refreshBtn)
      body.replaceChildren(header,ownershipNotice(doc,owner))
      if (owner.status === 'absent') body.append(emptyPlan())
      else if (error) body.append(el('p','ao-text-meta',error))
      return
    }
    if (owner && !Array.isArray(model.stages)) {
      selected = null
      collapsed.clear()
      disclosure = null
      live.textContent = ''
      actions.append(refreshBtn)
      body.replaceChildren(header,ownershipNotice(doc,owner),el('p','ao-text-meta',
        error || '未收到获准范围的阶段数据，不展示此前结果。'))
      return
    }
    const stages = [...new Map(list(model?.stages).map(row => readStage(row,snapshotTasks)).filter(Boolean).map(stage => [stage.id,stage])).values()]
    const byId = new Map(stages.map(item => [item.id,item]))
    const sections = []
    for (const group of list(model?.groups)) {
      if (!text(group?.id)) continue
      const members = []
      for (const key of list(group.stageIds)) {
        if (byId.has(key)) members.push(byId.get(key))
        byId.delete(key)
      }
      if (members.length) sections.push({group,members,closed:collapsed.get(group.id) ?? group.defaultCollapsed === true})
    }
    if (byId.size) sections.push({members:[...byId.values()]})
    const visible = sections.flatMap(section => section.closed ? [] : section.members)
    if (!visible.some(item => item.id === selected)) {
      selected = visible.find(item => item.id === model?.currentId)?.id ?? visible[0]?.id ?? null
    }
    const stage = stages.find(item => item.id === selected)
    if (disclosure?.id !== stage?.id || disclosure?.owner !== owner?.status) {
      disclosure = stage ? {id:stage.id,owner:owner?.status} : null
    }
    const priority = stages.find(item => item.id === model?.currentId)
    const activeId = priority?.id
    const counts = Object.fromEntries(Object.keys(labels).map(state => [state,stages.filter(item => item.state === state).length]))
    const progress = stages.length ? counts.accepted + ' / ' + stages.length + ' 已验收（已核验）' +
      (counts.unknown ? ' · ' + counts.unknown + ' 项待核验' : '') : '验收进度未知'
    if (stages.length) {
      const missing = stages.filter(item => item.planStatus === unknown).length
      heading.append(el('p','ao-text-meta','计划已验收 ' + stages.filter(item => item.planStatus === labels.accepted).length +
        '/' + stages.length + (missing ? ' · ' + missing + ' 项计划状态未上报' : '')))
    }
    actions.append(pill(counts.accepted === stages.length && stages.length ? 'done' : 'unknown',progress),refreshBtn)
    const overview = el('div','gov-ms-overview')
    if (sections.some(section => section.group)) overview.dataset.versioned = 'true'
    const overHead = el('div','gov-ms-overview__head')
    const overTitle = el('div')
    overTitle.append(el('h3','ao-text-section',activeId ? '当前优先 ' +
        [priority.version,priority.caption].filter(Boolean).join(' · ')
        : '里程碑验收进度'))
    const legend = el('div','gov-ms-legend')
    legend.setAttribute('aria-label','阶段状态图例')
    if (stages.length) {
      for (const state of ['accepted','active','review','pending','unknown']) {
        if (!counts[state] && (state === 'review' || state === 'unknown')) continue
        const node = el('span','gov-legend-chip')
        node.dataset.msState = state
        node.append(el('span','gov-legend-swatch'),labels[state]+'（'+counts[state]+'）')
        legend.append(node)
      }
    }
    overHead.append(overTitle,legend)
    const tabs = visible.map((item,index) => {
      const active = item.id === selected
      const choose = target => { selected = visible[target].id; render(true) }
      const tab = btn('gov-phase-seg',null,() => choose(index))
      tab.id = id + '-' + item.id
      tab.dataset.msId = item.id
      tab.dataset.msState = item.state
      tab.title = item.caption + ' · ' + (item.title || unknown) + ' · ' + labels[item.state]
      tab.setAttribute('role','tab')
      tab.setAttribute('aria-selected',String(active))
      tab.setAttribute('aria-controls',id + '-detail')
      tab.tabIndex = active ? 0 : -1
      tab.addEventListener('keydown', event => {
        const positions = {ArrowLeft:(index + visible.length - 1) % visible.length,
          ArrowRight:(index + 1) % visible.length,Home:0,End:visible.length-1}
        if (!Object.hasOwn(positions,event.key)) return
        event.preventDefault()
        choose(positions[event.key])
      })
      const head = el('span','gov-phase-seg__head')
      const mark = el('span','gov-phase-seg__icon')
      const glyphs = {accepted:['check-circle','✓'],active:['play','▹'],review:['clock','◷'],pending:['circle-dashed','◌'],unknown:['help-circle','?']}
      mark.append(icon(...glyphs[item.state]))
      head.append(el('span','gov-phase-seg__id',item.caption),mark)
      tab.append(head,el('span','gov-phase-seg__state',item.state === 'active' && item.id === activeId ? '进行中 · 优先' : labels[item.state]))
      return tab
    })
    overview.append(overHead)
    const toggles = new Map()
    let offset = 0
    for (const {group,members,closed} of sections) {
      if (group) {
        const toggle = btn('gov-ms-version',null,() => {
          collapsed.set(group.id,!closed)
          render(false,group.id)
        })
        const first = members[0], last = members.at(-1)
        const range = first.displayId + (members.length > 1 ? '–' + last.displayId : '')
        const verified = members.filter(item => item.verified).length
        toggle.dataset.msVersion = group.id
        toggle.setAttribute('aria-expanded',String(!closed))
        toggle.title = (text(group.label) || group.id) + ' · ' + members.map(item => item.id).join('、')
        toggle.append(icon(closed ? 'chevron-right' : 'chevron-down',closed ? '▸' : '▾','sm'),
          el('strong',null,group.id + ' · ' + range),
          el('span','ao-text-meta','计划已验收 ' + (group.counts?.accepted ?? unknown) + '/' + members.length +
            ' · 证据已核验 ' + verified + '/' + members.length))
        if (group.hasCurrent) toggle.append(tag('当前版本','accent'))
        overview.append(toggle)
        toggles.set(group.id,toggle)
      }
      if (closed) continue
      const strip = el('div','gov-phase-strip')
      strip.setAttribute('role','tablist')
      strip.setAttribute('aria-label',(group ? group.id + ' ' : '') + '里程碑阶段选择')
      if (group) strip.dataset.grouped = 'true'
      strip.append(...tabs.slice(offset,offset + members.length))
      offset += members.length
      overview.append(strip)
    }
    const source = el('footer','gov-mq-foot ao-text-meta')
    source.append('计划来源 ',el('code',null,text(model?.path) || 'docs/开发计划.md'),
      ' · 核验清单 ',el('code',null,'docs/milestone-acceptance.json'))
    body.replaceChildren(...(error && stage ? [evidenceRow('unknown','里程碑刷新失败',error)] : []),
      header,...(owner ? [ownershipNotice(doc,owner)] : []),overview,stage ? detail(stage,activeId) : stages.length ?
      el('p','ao-text-meta','所有版本均已折叠，展开版本查看阶段详情。') :
      owner ? el('p','ao-text-meta',error || '获准范围内暂无可展示的里程碑。') : emptyPlan(),
      source,live)
    if (focusVersion) toggles.get(focusVersion)?.focus()
    else if (moveFocus) tabs.find(tab => tab.dataset.msId === selected)?.focus()
    else if (focusedVersion) toggles.get(focusedVersion)?.focus({preventScroll:true})
    else if (focusId) tabs.find(tab => tab.dataset.msId === focusId)?.focus({preventScroll:true})
    else if (focusDetail && disclosure === previousDisclosure) {
      const target = detailControls.get(focusDetail)
      if (target && !target.closest?.('[hidden]')) target.focus({preventScroll:true})
      else detailControls.get('verify')?.focus({preventScroll:true})
    }
  }

  function setSummary(summary) {
    if (destroyed || !summary || typeof summary !== 'object') return
    const nextProject = text(summary.project?.path) || text(summary.project?.id)
    const nextEpoch = text(summary.epoch)
    const nextSeq = summary.highWaterSeq
    if (project === nextProject && epoch === nextEpoch && Number.isSafeInteger(seq) && Number.isSafeInteger(nextSeq) && nextSeq < seq) return
    const scopeChanged = project != null && (nextProject !== project || nextEpoch !== epoch)
    if (scopeChanged) {
      selected = null
      collapsed.clear()
      disclosure = null
    }
    project = nextProject; epoch = nextEpoch; seq = nextSeq
    ++revision
    snapshotTasks = new Map(list(summary.tasks).filter(t => text(t?.id)).map(t => [t.id,t]))
    model = summary.milestones ?? null
    error = ''
    render(false,null,scopeChanged)
  }

  function refresh() {
    if (destroyed) return Promise.resolve()
    if (flight?.version === revision) return flight.promise
    const version = revision
    const promise = Promise.resolve().then(async () => {
      try {
        const response = await call('milestones.state',{})
        if (destroyed || version !== revision) return
        // An explicit ownership boundary is authoritative even with no stage payload.
        // Only a transport error or an unclassified invalid legacy reply retains stale data.
        if (!ownershipOf(response) && !Array.isArray(response?.stages)) throw Error('invalid milestone response')
        snapshotTasks.clear()
        model = response; error = ''
      } catch {
        if (destroyed || version !== revision) return
        error = model ? '暂时无法读取，保留上次结果。' : '暂时无法读取，核验状态未知。'
      }
      render()
    }).finally(() => { if (flight?.promise === promise) flight = null })
    flight = {version,promise}
    return promise
  }

  render()
  return {ready:refresh(),refresh,setSummary,destroy() {destroyed = true; root.remove()}}
}
