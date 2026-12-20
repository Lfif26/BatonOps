import { existsSync } from 'node:fs'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AdapterEvent, RunContext } from '../../src/contracts.ts'
import type { BridgeSnapshot } from '../dsh-bridge/index.ts'

const bridgeModule = new URL('../dsh-bridge/index.ts', import.meta.url)
export const bridgePresent = () => existsSync(bridgeModule)
type Warning = {plugin:string;code:string;message:string}
export function namedWarning(ctx: RunContext, sessionId:string, warning:Warning, source:string) {
  const {plugin,code,message} = warning
  ctx.emit({type:'diagnostic',sessionId,message,data:{source,plugin,code}})
}

/** A snapshot may carry a session charge and an account balance. They stay separate:
 *  usage.amount is spent money, quota.balance is available money. */
export function bridgeEvents(sessionId:string, result:Pick<BridgeSnapshot,'cost'|'balance'>):AdapterEvent[] {
  const events:AdapterEvent[] = []
  if (result.cost && Number.isFinite(result.cost.amount)) {
    const {amount,currency,source} = result.cost
    events.push({type:'usage',message:'DSH 会话费用',sessionId,data:{amount,currency,source}})
  }
  if (result.balance && Number.isFinite(result.balance.amount)) {
    const {amount,currency,fetchedAt,source} = result.balance
    events.push({type:'quota',message:'DSH 账户可用余额',sessionId,data:{balance:amount,currency,source,fetchedAt}})
  }
  return events
}

export async function prepareBridge(ctx: RunContext, sessionId:string) {
  const warn = (message:string) => ctx.emit({type:'diagnostic',sessionId,message,data:{source:'dsh-bridge',bridge:{health:'unavailable',message}}})
  if (!bridgePresent()) {
    warn('DSH 费用桥尚未就绪，核心 SDK 可继续使用。')
    return
  }
  let cleanup = async () => {}
  try {
    const {createBridgeLaunch, inspectBridge, inspectBridgeBootFailure} = await import(bridgeModule.href)
    const launch = await createBridgeLaunch()
    const directory = await mkdtemp(join(tmpdir(), 'orchestrator-dsh-overlay-'))
    const patch = join(directory,'bridge.yml')
    cleanup = async () => {
      await unlink(patch).catch(e=>{if(e.code!=='ENOENT') throw e})
      await rmdir(directory)
    }
    await writeFile(patch,launch.overlay,{flag:'wx',mode:0o600})
    const seen = new Set<string>()
    return {patch, env:launch.env, cleanup, boot(line:string) {
      for (const warning of inspectBridgeBootFailure(line) as Warning[]) {
        if (seen.has(warning.plugin)) continue
        seen.add(warning.plugin)
        namedWarning(ctx,sessionId,warning,'dsh-loader')
      }
    }, async snapshot() {
      try {
        const result = await inspectBridge({...launch.connection,sessionId})
        const suffix = result.health === 'missing_service' ? '（非阻塞，不影响任务执行，仅无法采集费用与余额）' : ''
        ctx.emit({type:'diagnostic',sessionId,message:'DSH 费用桥 · '+result.health+suffix,data:{source:'dsh-bridge',bridge:result}})
        for (const event of bridgeEvents(sessionId,result)) ctx.emit(event)
        for (const warning of result.warnings) namedWarning(ctx,sessionId,warning,'dsh-bridge')
      } catch { warn('DSH 费用桥连接不可用，本轮费用未测。') }
    }}
  } catch {
    await cleanup().catch(()=>warn('无法清理临时桥接 overlay。'))
    warn('DSH 费用桥准备失败，已使用核心 SDK。')
  }
}
