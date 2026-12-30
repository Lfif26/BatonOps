import type { Store } from './store.ts'
import { nonempty, now } from './store.ts'
import type { Registry } from './registry.ts'
import { effectiveRole, recordProfile } from './roles.ts'
import { normalizeExecutionWorkdir } from './execution-workdir.ts'
import { normalizeProfileIsolation } from './isolation-policy.ts'
import { portableProvider } from './global-presets.ts'

const common=['id','name','adapter','bin','home','provider','model','effort','permissionMode','approvalsReviewer','timeoutMs','maxConcurrency','roleId','workdir','isolation']
const visible=['id','name','adapter','model','effort','permissionMode','approvalsReviewer','timeoutMs','maxConcurrency','roleId','workdir','isolation','revision','updatedAt']
const portable=['model','effort','permissionMode','approvalsReviewer','timeoutMs','maxConcurrency','roleId','workdir','isolation'] as const
/** Advisory only: registry validation never depends on a model catalog. */
export function modelTypoWarning(adapter: string, model: string): string | null {
  if (typeof model !== 'string') return null
  const name = model.trim()
  for (const [typo, corrected] of [['deepseel', 'deepseek'], ['gpt-6.3-atsra', 'gpt-6.3-astra'], ['claue', 'claude']]) {
    if (name.toLowerCase().startsWith(typo))
      return (adapter ? adapter + '：' : '') + '模型名可能拼写有误，是否想使用 ' + corrected + name.slice(typo.length) + '？自定义名称仍可使用。'
  }
  return null
}

const isAcpAutoMode=(mode:unknown)=>typeof mode==='string' && mode.trim().toLowerCase()==='auto'

export function publicProfile(profile:any) {
  const result=Object.fromEntries(visible.filter(key=>profile[key]!==undefined).map(key=>[key,profile[key]]))
  const provider=portableProvider(profile.provider)
  if(provider) result.provider=provider
  if(profile.adapter==='acp' && (isAcpAutoMode(profile.acpMode) || profile.approvalsReviewer==='auto_review')) {
    result.acpMode='auto'
    delete result.approvalsReviewer
  }
  return result
}

function validateProfile(profile:any,registry:Registry) {
  const fields=registry.profileFields(profile.adapter)
  profile.name=nonempty(profile.name,'配置名称')
  for(const [field,type] of Object.entries(fields)) {
    if(profile[field]!==undefined && typeof profile[field]!==type) throw Error('执行配置字段类型无效 '+field)
  }
  if(profile.permissionMode && !['read-only','workspace-write'].includes(profile.permissionMode)) throw Error('不支持的执行权限')
  if(profile.approvalsReviewer!==undefined && !['user','auto_review'].includes(profile.approvalsReviewer)) throw Error('不支持的审批方式')
  if(profile.approvalsReviewer==='auto_review' && (profile.adapter!=='codex'||profile.permissionMode==='read-only')) {
    throw Error('仅原生 Codex 的工作区修改配置支持 Codex 帮我批准')
  }
  if(profile.timeoutMs!==undefined && (!Number.isSafeInteger(profile.timeoutMs)||profile.timeoutMs<0||profile.timeoutMs>2147483647)) throw Error('执行超时须为有效的毫秒数')
  if(profile.maxConcurrency!==undefined && (!Number.isInteger(profile.maxConcurrency)||profile.maxConcurrency<1||profile.maxConcurrency>8)) throw Error('执行配置并发数须为 1 至 8')
  const provider=portableProvider(profile.provider)
  if(provider===null) throw Error('执行配置 provider 标识无效')
  if(provider) profile.provider=provider
  else delete profile.provider
  for(const k of ['model','effort','roleId']) {
    if(profile[k]!==undefined) {
      if(typeof profile[k]!=='string') throw Error('执行配置字段类型无效 '+k)
      const trimmed=profile[k].trim()
      if(trimmed) profile[k]=trimmed
      else delete profile[k]
    }
  }
  if(profile.workdir!==undefined) profile.workdir=normalizeExecutionWorkdir(profile.workdir)
  if(profile.isolation!==undefined) profile.isolation=normalizeProfileIsolation(profile.isolation)
}

// Shared presets keep only fields that can move between projects. Adapter-specific
// strings (executables, private profile names) and account/home fields are omitted.
// workdir is a portable relative subdirectory, never a machine-specific absolute path.
export function portableProfile(registry:Registry,profile:any,name:string) {
  const result:any={name,adapter:profile.adapter}
  const provider=portableProvider(profile.provider)
  if(provider===null) throw Error('执行配置 provider 标识无效')
  if(provider) result.provider=provider
  for(const key of portable) if(profile[key]!==undefined) result[key]=profile[key]
  const fields:Record<string,boolean>={}
  for(const [field,type] of Object.entries(registry.profileFields(profile.adapter))) {
    if(type==='boolean' && !common.includes(field) && !/^(apiKey|token|cookie|account)$/i.test(field) && typeof profile[field]==='boolean') fields[field]=profile[field]
  }
  if(Object.keys(fields).length) result.adapterFields=fields
  return result
}

export function standaloneProfile(registry:Registry,profile:any) {
  if(!profile || typeof profile!=='object' || Array.isArray(profile)) throw Error('执行配置无效')
  const adapter=profile.adapter
  if(typeof adapter!=='string' || !adapter || !registry.has(adapter)) throw Error('未知适配器')
  const fields=registry.profileFields(adapter), allowed=new Set([...common,...Object.keys(fields)])
  const normalized:any=Object.fromEntries(Object.entries(profile).filter(([k])=>allowed.has(k)))
  normalized.adapter=adapter
  validateProfile(normalized,registry)
  return normalized
}

export function saveExecutionProfile(s:Store,registry:Registry,p:any) {
  const id=nonempty(p.id,'配置 ID'), profiles=s.profiles(), old=profiles.find(v=>v.id===id)
  const revision=old?.revision??0
  const source=typeof p.source==='string'&&p.source.trim()?p.source.trim().slice(0,80):'项目设置'
  if(p.expectedRevision!==undefined && p.expectedRevision!==revision) throw Error('执行配置版本已变化，请刷新后重试')
  const adapter=p.adapter??old?.adapter
  if(!registry.has(adapter)) throw Error('未知适配器')
  const fields=registry.profileFields(adapter), allowed=new Set([...common,...Object.keys(fields)])
  const profile:any=Object.fromEntries(Object.entries({...old,...p,id,adapter}).filter(([k])=>allowed.has(k)))
  if(adapter==='acp' && p.approvalsReviewer==='user' && isAcpAutoMode(profile.acpMode) && !isAcpAutoMode(p.acpMode)) {
    delete profile.acpMode
  }
  validateProfile(profile,registry)
  if(profile.roleId) effectiveRole(s,profile.roleId)
  profile.revision=revision+1
  profile.updatedAt=now()
  return s.transaction(()=>{
    s.set('profiles',[...profiles.filter(v=>v.id!==id),profile])
    recordProfile(s,{id,profile,expectedRevision:revision,source})
    s.event('profile.saved',source==='共享预设'?'已选用共享预设为独立本地执行配置，后续运行生效':'已保存执行配置，后续运行生效',null,null,{id,revision:profile.revision,source})
    return profile
  })
}
