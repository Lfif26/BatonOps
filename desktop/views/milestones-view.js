import { statusKey, statusLabel } from '../status-map.js'

const unknown = '未知'
const planHeader = '| 编号 | 里程碑 | 状态 | 验收证据 | 剩余事项 | 关联工单 |'
const planTemplate = [
  '## 里程碑进度', '', planHeader,
  '| --- | --- | --- | --- | --- | --- |',
  '| M01 | 第一个里程碑 | 待开始 | 暂无 | 明确验收条件 | 暂无 |', '',
].join('\n')
const labels = Object.freeze({ accepted:'已验收', active:'进行中', pending:'待开始', review:'待验收', unknown })
const planProgressStates = new Map([['进行中','active'],['待开始','pending'],['待验收','review']])
const verification = new Map([
  ['verified','目标分支提交已核验'],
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
function readStage(row) {
  if (!/^M\d{2,4}$/.test(text(row?.id))) return null
  const receipt = row.acceptance?.source === 'evidence' ? row.acceptance : null
  const declaredCommits = Array.from(list(receipt?.commits))
  const validCommits = declaredCommits.filter(sha => typeof sha === 'string' && shaPattern.test(sha))
  const commits = [...new Set(validCommits)]
  const verified = receipt?.result === 'verified' && commits.length > 0 && validCommits.length === declaredCommits.length
  const planClaimsAcceptance = !receipt && text(row.status) === labels.accepted
  const state = receipt
    ? verified ? 'accepted' : receipt.result === 'tasks-not-done' ? 'review' : 'unknown'
    : planProgressStates.get(row.status) ?? 'unknown'
  const refs = new Map(list(row.tasks).filter(task => text(task?.id)).map(task => [task.id, task]))
  const ids = [...new Set([...list(row.taskIds).filter(id => text(id)), ...refs.keys()])]
  const tasks = ids.map(id => ({id, title:text(refs.get(id)?.title), status:statusKey(refs.get(id)?.status)}))
  const display = text(row.displayId)
  const caption = display && display !== row.id ? display + '（' + row.id + '）' : row.id
  return {id:row.id, displayId:display || row.id, caption, version:text(row.versionGroup), title:text(row.title), state, verified, commits, receipt, planClaimsAcceptance,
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
  const body = el('div','gov-page-body')
  root.append(body)
  container.append(root)
  let model = null, selected = null, flight = null, revision = 0, destroyed = false, error = ''
  let project, epoch, seq
  const collapsed = new Map()
  const statesByPill = {accepted:'done',active:'running',review:'review',pending:'queued',unknown:'unknown'}

  function emptyPlan() {
    const guide = el('section','ao-plan-guide')
    guide.append(evidenceRow('unknown','未知 · 暂无可核验的里程碑计划',
      error || '在项目的 docs/开发计划.md 中添加「## 里程碑进度」，按以下六列填表，保存后刷新。请保留原有计划内容。'))
    if (error || !model) return guide
    const result = el('span','ao-text-meta')
    result.setAttribute('role','status')
    const copy = btn('ao-btn ao-btn--primary','一键复制里程碑 Markdown 模板',async () => {
      if (destroyed || copy.disabled) return
      try {
        await onCopyText(planTemplate)
        result.textContent = '模板已复制，请粘贴到 docs/开发计划.md 并替换示例行。'
      } catch {
        result.textContent = '复制失败，请重试。'
      }
    })
    copy.disabled = typeof onCopyText !== 'function'
    if (copy.disabled) result.textContent = '剪贴板不可用，请按上方格式手动填写。'
    guide.append(el('code',null,planHeader),copy,result)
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
    if (stage.id === currentId) titleBox.append(tag('当前优先阶段','amber'))
    if (stage.planClaimsAcceptance) titleBox.append(tag('计划标示：已验收 · 待结构化回执核验','amber'))
    const result = stage.receipt?.result
    const checked = stage.verified ? verification.get('verified') :
      '未知 · ' + (verification.get(result === 'verified' ? 'invalid-record' : result) ??
        '缺少结构化验收证据；计划状态不等于实测核验')
    head.append(titleBox,tag(checked,stage.verified ? 'accent' : 'amber'))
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
      fact('剩余事项 / 下一步',stage.remaining || null,stage.remaining ? '计划记载' : '计划未登记'),
    )
    const grid = el('div','gov-ms-evidence-grid')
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
    const links = el('section','gov-ms-section')
    links.append(el('h4','ao-text-card','关联工单（' + (stage.tasks.length || '未登记') + '）'))
    const taskList = el('div','gov-task-chips')
    for (const task of stage.tasks) {
      const row = btn('gov-ms-task milestone-task',null,() => onSelectTask?.(task.id))
      row.dataset.taskId = task.id
      row.disabled = typeof onSelectTask !== 'function'
      const left = el('span','gov-ms-task__left')
      left.append(el('code',null,task.id),el('span','gov-ms-task__title',task.title || unknown))
      row.append(left,pill(task.status,statusLabel(task.status)))
      taskList.append(row)
    }
    if (!stage.tasks.length) taskList.append(evidenceRow('unknown','未知 · 尚未登记关联工单','未检测到归属该阶段的正式工单。'))
    links.append(taskList)
    grid.append(evidence,links)
    card.append(head,facts,grid)
    return card
  }

  const live = el('p','gov-sr-status')
  live.setAttribute('role','status')
  function render(moveFocus = false, focusVersion = null) {
    if (destroyed) return
    const focusId = doc.activeElement?.dataset?.msId
    const stages = [...new Map(list(model?.stages).map(readStage).filter(Boolean).map(stage => [stage.id,stage])).values()]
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
    const priority = stages.find(item => item.id === model?.currentId)
    const activeId = priority?.id
    const counts = Object.fromEntries(Object.keys(labels).map(state => [state,stages.filter(item => item.state === state).length]))
    const progress = stages.length ? counts.accepted + ' / ' + stages.length + ' 已验收（已核验）' +
      (counts.unknown ? ' · ' + counts.unknown + ' 项待核验' : '') : '验收进度未知'
    const header = el('header','gov-mq-head')
    const heading = el('div','gov-mq-head__copy')
    heading.append(tag('交付 · 里程碑验收台账','accent'),el('h2','ao-text-page','里程碑阶段推进条与验收台账'))
    const actions = el('div','gov-mq-actions')
    const refreshBtn = btn('ao-btn ao-btn--ghost','刷新',refresh)
    refreshBtn.dataset.size = 'sm'
    actions.append(pill(counts.accepted ? 'done' : 'unknown',progress),refreshBtn)
    header.append(heading,actions)
    const overview = el('div','gov-ms-overview')
    const overHead = el('div','gov-ms-overview__head')
    const overTitle = el('div')
    overTitle.append(el('span','gov-eyebrow',stages.length ? 'MILESTONE PHASE STRIP · ' +
      (stages.length === 1 ? stages[0].id : stages[0].id + '–' + stages.at(-1).id) : 'MILESTONE PHASE STRIP'),
      el('h3','ao-text-section',activeId ? '当前优先 ' +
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
    body.replaceChildren(header,overview,stage ? detail(stage,activeId) : stages.length ?
      el('p','ao-text-meta','所有版本均已折叠，展开版本查看阶段详情。') :
      emptyPlan(),
      source,live)
    if (error && stage) body.prepend(evidenceRow('unknown','里程碑刷新失败',error))
    if (focusVersion) toggles.get(focusVersion)?.focus()
    else if (moveFocus || focusId) tabs.find(tab => tab.dataset.msId === (moveFocus ? selected : focusId))?.focus()
  }

  function setSummary(summary) {
    if (destroyed || !summary || typeof summary !== 'object') return
    const nextProject = text(summary.project?.path) || text(summary.project?.id)
    const nextEpoch = text(summary.epoch)
    const nextSeq = summary.highWaterSeq
    if (project === nextProject && epoch === nextEpoch && Number.isSafeInteger(seq) && Number.isSafeInteger(nextSeq) && nextSeq < seq) return
    if (project != null && nextProject !== project) { selected = null; collapsed.clear() }
    project = nextProject; epoch = nextEpoch; seq = nextSeq
    ++revision
    model = summary.milestones ?? null
    error = ''
    render()
  }

  function refresh() {
    if (destroyed) return Promise.resolve()
    if (flight?.version === revision) return flight.promise
    const version = revision
    const promise = Promise.resolve().then(async () => {
      try {
        const response = await call('milestones.state',{})
        if (destroyed || version !== revision) return
        if (!Array.isArray(response?.stages)) throw Error('invalid milestone response')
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
