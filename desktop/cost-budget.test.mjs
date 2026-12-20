import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source=await readFile(new URL('cost-budget.js',import.meta.url),'utf8')
const plain=value=>JSON.parse(JSON.stringify(value))

class FakeElement {
  constructor(tag) {
    this.tagName=String(tag).toUpperCase()
    this.children=[]
    this._text=''
    this.className=''
    this.type=''
    this.value=''
    this.onclick=null
    this.attributes=new Map()
  }
  get textContent() {return this.children.length?this.children.map(child=>child.textContent).join(''):this._text}
  set textContent(value) {this._text=String(value);this.children=[]}
  append(...nodes) {for(const node of nodes)if(node!=null)this.children.push(typeof node==='string'?{textContent:node}:node)}
  replaceChildren(...nodes) {this.children=[];this._text='';this.append(...nodes)}
  setAttribute(name,value) {this.attributes.set(String(name),String(value))}
}

function load() {
  const document={createElement:tag=>new FakeElement(tag)}
  const context={document}
  vm.runInNewContext(source,context)
  return context.boardCostBudget
}

function descendants(node,match=()=>true) {
  const found=[]
  const visit=current=>{
    if(current?.tagName&&match(current))found.push(current)
    for(const child of current?.children||[])visit(child)
  }
  visit(node)
  return found
}

const report=()=>({
  version:1,projectId:'P',revision:3,
  settings:{taskLimit:5,dailyLimit:20,currency:'CNY',timezone:'Asia/Shanghai'},enabled:true,currency:'CNY',
  task:{taskId:'T-1',currency:'CNY',spent:null,limit:5,remaining:null,reached:false,spendByCurrency:{}},
  day:{day:'2026-11-22',timezone:'Asia/Shanghai',currency:'CNY',spent:1.25,limit:20,remaining:18.75,reached:false,spendByCurrency:{CNY:1.25}},
  coverage:{runs:3,measuredRuns:1,unreportedRuns:1,unmeasuredRuns:1,activeUnmeasuredRuns:0},
  accounts:[{key:'k',source:'dsh-cost-meter',scope:'native-session',sessionId:'S-1',runId:null,currency:'CNY',
    cumulative:1.25,reportCount:3,duplicateReports:2,lastReportedAt:'2026-11-22T01:00:00.000Z',taskIds:['T-1']}],
  issues:[{id:'i',code:'currency_mismatch',severity:'blocker',message:'USD 报告不能直接并入 CNY',at:'2026-11-22T01:00:00.000Z',
    taskId:'T-1',runId:'R-1',source:'dsh-cost-meter',currency:'USD',observedAmount:2}],
  enforcement:{checkpoint:'before-dispatch',inFlight:'在途执行可能继续产生费用。'}
})

test('预算保存参数区分留空与零，并要求限额对应的币种和自然日时区', () => {
  const board=load()
  assert.deepEqual(plain(board.buildSaveParams({taskLimit:'',dailyLimit:'',currency:'cny',timezone:''},4)),
    {taskLimit:null,dailyLimit:null,currency:'CNY',timezone:'',expectedRevision:4})
  assert.deepEqual(plain(board.buildSaveParams({taskLimit:'0',dailyLimit:'12.5',currency:'usd',timezone:'UTC'},0)),
    {taskLimit:0,dailyLimit:12.5,currency:'USD',timezone:'UTC',expectedRevision:0})
  assert.throws(() => board.buildSaveParams({taskLimit:'1',currency:'',timezone:''}),/币种/)
  assert.throws(() => board.buildSaveParams({dailyLimit:'1',currency:'CNY',timezone:''}),/时区/)
  assert.throws(() => board.buildSaveParams({dailyLimit:'1',currency:'CNY',timezone:'Invalid/Zone'}),/IANA/)
  assert.throws(() => board.buildSaveParams({taskLimit:'-1',currency:'CNY'}),/非负/)
})

test('报告视图把未报告保留为未报告，并显示重复上报、币种不匹配和在途边界', () => {
  const board=load()
  const view=board.buildView(report())
  assert.ok(view.taskRows.some(([name,value]) => name==='工单累计'&&value==='未报告'))
  assert.ok(view.dayRows.some(([name,value]) => name==='当天累计'&&value==='1.25 CNY'))
  assert.match(view.coverageText,/未报告 1/)
  assert.match(view.coverageText,/无法计量 1/)
  assert.match(view.issues[0].body,/USD/)
  assert.match(view.accounts[0].body,/重复 2 次/)
  assert.match(view.enforcement,/在途执行/)
})

test('面板读取报告、保存调整值并可显式关闭全部限额', async () => {
  const board=load()
  const calls=[]
  let current=report()
  let opened=null
  const ctx={
    openDialog(title,nodes){opened={title,nodes}},
    async call(method,params){
      calls.push({method,params})
      if(method===board.STATE_METHOD)return structuredClone(current)
      if(method===board.SAVE_METHOD){
        current={...current,revision:current.revision+1,enabled:params.taskLimit!=null||params.dailyLimit!=null,
          settings:{taskLimit:params.taskLimit,dailyLimit:params.dailyLimit,currency:params.currency,timezone:params.timezone}}
        return current
      }
      throw Error('unexpected')
    },
    async refresh(){},
    notify(){}
  }
  await board.openCostBudget(ctx,{taskId:'T-1'})
  assert.equal(opened.title,'费用预算')
  assert.deepEqual(plain(calls[0]),{method:board.STATE_METHOD,params:{taskId:'T-1'}})
  const root=opened.nodes[0]
  assert.match(root.textContent,/费用限额已启用/)
  assert.match(root.textContent,/工单累计未报告/)
  const inputs=descendants(root,node=>node.tagName==='INPUT')
  assert.equal(inputs.length,4)
  inputs[0].value='12.5'
  const save=descendants(root,node=>node.tagName==='BUTTON'&&node.textContent==='保存费用预算')[0]
  await save.onclick()
  assert.deepEqual(plain(calls.at(-2)),{method:board.SAVE_METHOD,params:{taskLimit:12.5,dailyLimit:20,currency:'CNY',timezone:'Asia/Shanghai',expectedRevision:3}})
  const disable=descendants(root,node=>node.tagName==='BUTTON'&&node.textContent==='关闭全部限额')[0]
  await disable.onclick()
  assert.deepEqual(plain(calls.at(-2)),{method:board.SAVE_METHOD,params:{taskLimit:null,dailyLimit:null,currency:'CNY',timezone:'Asia/Shanghai',expectedRevision:4}})
  assert.equal(current.enabled,false)
})
