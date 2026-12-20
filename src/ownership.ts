import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'

const owners = new WeakMap<DatabaseSync, {file: string; identity: string}>()

function identity(file: string) {
  const info=lstatSync(file,{throwIfNoEntry:false,bigint:true})
  if(!info)return null
  if(!info.isFile()||info.nlink!==1n||!info.ino)throw new Error('调度所有权文件身份无法核实')
  return [info.dev,info.ino,info.birthtimeNs].join('/')
}

export function ownsProjectLease(lease: DatabaseSync, stateDirectory: string) {
  const owner=owners.get(lease)
  if(!owner||!lease.isOpen||!lease.isTransaction)return false
  const file=path.join(realpathSync(stateDirectory),'dispatcher.sqlite')
  return owner.file===file&&owner.identity===identity(file)
}

/** Probe the old dispatcher lock without creating a dispatcher database. */
export function inspectProjectLease(stateDirectory: string) {
  const file=path.join(stateDirectory,'dispatcher.sqlite')
  const existing=identity(file)
  if(!existing)return null
  const db=new DatabaseSync(file,{readOnly:true})
  try {
    db.exec('PRAGMA busy_timeout=0')
    db.prepare('SELECT name FROM sqlite_master LIMIT 1').get()
    return existing
  } catch {
    throw new Error('此项目已有调度实例持有执行权，或所有权库不能读取 · '+stateDirectory)
  } finally {db.close()}
}

// SQLite holds an OS file lock across Windows logon sessions and releases it on process exit.
// A losing dispatcher must never run recovery against another live dispatcher's workers.
export function projectLease(stateDirectory:string) {
  const file=path.join(realpathSync(stateDirectory),'dispatcher.sqlite')
  const before=identity(file)
  const db=new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    const after=identity(file)
    if(!after||(before&&before!==after))throw new Error('调度所有权文件身份已变化')
    owners.set(db,{file,identity:after})
    return db
  } catch {
    db.close()
    throw new Error('此项目已有调度实例持有执行权，请使用已有窗口或相同运行身份连接')
  }
}
