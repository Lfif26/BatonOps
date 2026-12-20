import { ELECTRON_VERSION, verifyElectronDist } from './electron-integrity.mjs'
import { spawnSync } from 'node:child_process'
import { isAbsolute, join, relative } from 'node:path'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'

function run(args) {
  const r = spawnSync(process.execPath,args,{stdio:'inherit',windowsHide:true})
  if (r.error) throw r.error
  if (r.status !== 0) throw Error('安装 Electron 失败：'+(r.signal ?? r.status))
}

if (process.platform !== 'win32') throw Error('本桌面发行配置面向 Windows')
if (!isAbsolute(process.env.LOCALAPPDATA ?? '')) throw Error('未找到本地应用目录')
const parent = join(process.env.LOCALAPPDATA,'AgentOrchestrator')
const runtime = join(parent,'desktop-runtime')
const npm = process.env.npm_execpath || join(process.execPath,'..','node_modules','npm','bin','npm-cli.js')
const clean = dir => rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100})

mkdirSync(parent,{recursive:true})
if (relative(parent,realpathSync(parent))) throw Error('拒绝链接运行目录')
const stage = mkdtempSync(join(parent,'.electron-staging-'))
const pkg = join(stage,'node_modules','electron')
try {
  run([npm,'install','--prefix',stage,'--no-save','--no-audit','--no-fund','electron@'+ELECTRON_VERSION])
  run([join(pkg,'install.js')])
  verifyElectronDist(join(pkg,'dist'))

  // Windows cannot atomically overwrite a populated directory. Keep the old
  // installation intact until the verified sibling can be renamed into place.
  const old = lstatSync(runtime,{throwIfNoEntry:false})
  if (old && (!old.isDirectory() || old.isSymbolicLink())) throw Error('拒绝替换非普通运行目录')
  const backup = stage+'-previous'
  if (old) renameSync(runtime,backup)
  try {
    renameSync(stage,runtime)
  } catch (error) {
    if (old) renameSync(backup,runtime)
    throw error
  }
  if (old) clean(backup)
} finally {
  clean(stage)
}
console.log('桌面运行文件已就绪')
