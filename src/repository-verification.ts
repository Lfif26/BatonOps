import {createHash, randomUUID} from 'node:crypto'
import {closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, realpathSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {createGitPublishAdapter, resolveCanonicalRepoId} from './git-publish-adapter.ts'
import {GitAsyncError, gitAsync} from './git-async.ts'
import {inspectProjectLease, ownsProjectLease, projectLease} from './ownership.ts'
import {redactSupervisorCredential} from './supervisor-credential.ts'
import {redactUrlUserinfo} from './snapshot-summary.ts'

const receiptName = 'ao-verification.json'
const ledgerName = 'ao-verification.sqlite'
const originName = 'ga-state-origin.json'
const storeInstanceKey = 'publication.storeInstance'
const worktreeBirthName = 'ao-worktree-birth.json'
const databaseName = 'state.sqlite'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const jsonHash = (value: unknown) => hash(JSON.stringify(value))
const info = (file: string) => lstatSync(file, {bigint: true, throwIfNoEntry: false})
const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file
type Adapter = ReturnType<typeof createGitPublishAdapter>
type Repo = ReturnType<Adapter['repositoryLocation']>
type Identity = string
type Library = {directory: string; database: Identity; dispatcher: Identity; result: 'verified'}
type Credential = {version: 1; repository: string; instance: Identity; ledger: Identity; generation: number;
  kind: 'new' | 'migrated'; libraries: Library[]; cleanWorktrees: string[]}

export type ManualVerificationBinding = {
  operationId: string; fingerprint: string; targetRef: string; oldRef: string; newRef: string; basis: string
}

export class RepositoryVerificationRequired extends Error {
  readonly code = 'needs_manual_verification'
  constructor(reason: string) {
    super('仓库发布需人工核验（needs_manual_verification） · ' + reason +
      '。请保留原库和回执，停止旧版调度及其子进程，用 ao publication-status 查看，' +
      '逐库恢复后用 ao publication-verify 提交清单并确认核验。')
  }
}

function identity(file: string, directory = false): Identity {
  const stat = info(file)
  if (!stat?.ino || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
    throw new Error('文件缺失、类型异常或无法确认身份 · ' + file)
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/')
}

function writeExclusive(file: string, content: string) {
  const fd = openSync(file, 'wx', 0o600)
  try {
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

/** Record what was present before opening SQLite, including a WAL without a main DB. */
export function openStoreDatabase(directory: string, existingOnly = false) {
  const file = path.join(directory, databaseName)
  const origin = path.join(directory, originName)
  const before = [file, file + '-wal', file + '-shm', file + '-journal'].map(name => {
    const stat = info(name)
    return stat ? {file: name, identity: identity(name), size: String(stat.size), modified: String(stat.mtimeNs)} : null
  })
  if (!before[0] && before.slice(1).some(Boolean)) throw new RepositoryVerificationRequired('旧库缺少主数据库 · ' + file)
  if (before[0] && [before[1], before[3]].some(log => log && log.size !== '0')) {
    // SQLite can replay or truncate logs on first access. Even a formerly
    // trusted path can contain an in-place legacy restore.
    const instance = existingOnly ? undefined : storeBirthId(directory, before[0].identity)
    verifyRecoverySource(directory, instance)
  }
  let instance: string | undefined
  if (!existingOnly && !info(origin)) {
    // An exclusive reservation ties the birth evidence to this exact file.
    // The "before" witness survives a crash even if initialization does not.
    if (!before[0]) {
      writeExclusive(file, '')
      instance = randomUUID()
    }
    writeExclusive(origin, JSON.stringify({version: 1, before, database: identity(file), instance}))
  }
  if (!info(file)) throw new RepositoryVerificationRequired('原数据库缺失 · ' + file)
  const database = identity(file)
  const db = new DatabaseSync(file)
  if (instance) {
    try {
      // Only the invocation that reserved an empty file may seed a birth ID.
      // A crash between the two writes leaves incomplete evidence for manual verification.
      db.exec('BEGIN IMMEDIATE; CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      db.prepare('INSERT INTO config(key,value) VALUES(?,?)').run(storeInstanceKey, JSON.stringify(instance))
      db.exec('COMMIT')
    } catch (error) {
      db.close()
      throw error
    }
  }
  return {db, database, directory: realpathSync(directory)}
}

function smallJson(file: string): unknown {
  identity(file)
  if (info(file)!.size > 2_000_000n) throw new Error('核验文件超过大小限制 · ' + file)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function ledgerPath(repo: Repo) { return path.join(repo.common, ledgerName) }
function receiptPath(repo: Repo) { return path.join(repo.common, receiptName) }
const immutable = (file: string) => new DatabaseSync(pathToFileURL(file).href + '?immutable=1', {readOnly: true})

function latest(repo: Repo) {
  const file = ledgerPath(repo)
  if (!info(file)) return null
  identity(file)
  assertNoJournal(file)
  const db = immutable(file)
  try {
    const row = db.prepare('SELECT generation,credential,digest,receipt FROM verification ORDER BY generation DESC LIMIT 1').get()
    if (!row || typeof row.credential !== 'string' || hash(row.credential) !== row.digest) throw new Error('核验审计账本损坏')
    const value = JSON.parse(row.credential) as Credential
    if (value.version !== 1 || value.repository !== repo.key || value.instance !== identity(repo.common, true) ||
      value.ledger !== identity(file) || value.generation !== row.generation ||
      !['new', 'migrated'].includes(value.kind) || !Array.isArray(value.libraries) || !Array.isArray(value.cleanWorktrees)) {
      throw new Error('凭证与当前仓库实例或核验代次不匹配')
    }
    return {value, digest: row.digest, receipt: row.receipt}
  } finally { db.close() }
}

function verifyCredential(repo: Repo) {
  const anchor = latest(repo)
  if (!anchor || !info(receiptPath(repo))) throw new Error('缺少仓库核验凭证或审计账本')
  const receipt = receiptPath(repo)
  if (identity(receipt) !== anchor.receipt || info(receipt)!.size > 2_000_000n ||
    hash(readFileSync(receipt, 'utf8')) !== anchor.digest) {
    throw new Error('凭证丢失后被替换、内容被修改或代次已回退')
  }
  return anchor.value
}

function assertNoJournal(file: string) {
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = info(file + suffix)
    if (!sidecar) continue
    identity(file + suffix)
    if (sidecar.size !== 0n) throw new Error('数据库有待恢复的 WAL 或回滚日志 · ' + file)
  }
}

function checkDatabase(db: DatabaseSync, directory: string) {
  if (db.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok')) {
    throw new Error('数据库完整性校验失败 · ' + directory)
  }
}

function inspectLibrary(directory: string) {
  const file = path.join(directory, databaseName)
  const database = identity(file)
  assertNoJournal(file)
  const db = immutable(file)
  try {
    checkDatabase(db, directory)
    // Table existence and columns are also schema checks. Older AO schemas
    // predate the publish journal, but have the same runs and events tables.
    const busy = db.prepare("SELECT id FROM runs WHERE status NOT IN ('succeeded','failed','cancelled','lost','quota_blocked') OR status IS NULL LIMIT 1").get()
    if (busy) throw new Error('旧库仍有未收口执行 · ' + directory + ' · ' + busy.id)
    const pending = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_operations'").get()
      && db.prepare("SELECT operationId FROM publish_operations WHERE stage NOT IN ('cleaned','failed_before_git') OR stage IS NULL LIMIT 1").get()
    if (pending) throw new Error('旧库仍有待恢复发布 · ' + directory + ' · ' + pending.operationId)
    db.prepare('SELECT seq FROM events LIMIT 1').get()
    const worktrees = db.prepare('SELECT DISTINCT cwd FROM runs WHERE cwd IS NOT NULL').all().map(row => String(row.cwd))
    const stat = info(file)!
    if (database !== identity(file)) throw new Error('数据库在核验期间被替换 · ' + file)
    assertNoJournal(file)
    return {database, worktrees, version: [stat.size, stat.mtimeNs, stat.ctimeNs].join('/')}
  } finally { db.close() }
}

function stopLibraryWrites(directory: string) {
  const file = path.join(directory, databaseName)
  const database = identity(file)
  assertNoJournal(file)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    if (database !== identity(file)) throw new Error('停写期间数据库身份已变化 · ' + file)
    assertNoJournal(file)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function checkedDirectory(directory: string) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('库清单须使用绝对目录')
  const resolved = realpathSync(directory)
  identity(resolved, true)
  return resolved
}

function hasDatabase(directory: string) {
  if (!info(directory)) return false
  identity(directory, true)
  const file = path.join(directory, databaseName)
  return ['', '-wal', '-shm', '-journal'].some(suffix => !!info(file + suffix))
}

function hasStoreEvidence(directory: string) {
  if (!info(directory)) return false
  if (hasDatabase(directory) || [originName, 'dispatcher.sqlite', 'ipc-key'].some(name => !!info(path.join(directory, name)))) {
    return true
  }
  const workers = path.join(directory, 'worktrees')
  if (!info(workers)) return false
  identity(workers, true)
  return readdirSync(workers).length !== 0
}

function birthFiles(file: string) {
  return ['', '-wal', '-shm', '-journal'].map(suffix => {
    const name = file + suffix
    const stat = info(name)
    if (!stat) return null
    if (suffix === '-journal' && stat.size !== 0n) throw new Error('数据库有待恢复的回滚日志 · ' + file)
    return [identity(name), stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
  })
}

// SQLite may silently stop at a bad WAL frame. Verify that recovery reached
// the end of this WAL generation, allowing recycled frames from older generations.
function copiedWalFrames(file: string) {
  const size = info(file)?.size
  if (!size) return 0
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(32)
    const frame = Buffer.alloc(24)
    const magic = readSync(fd, header, 0, header.length, 0) === header.length && header.readUInt32BE()
    const pageSize = header.readUInt32BE(8)
    const frameSize = pageSize + frame.length
    if ((magic !== 0x377f0682 && magic !== 0x377f0683) ||
      pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0 ||
      (size - BigInt(header.length)) % BigInt(frameSize) !== 0n) {
      throw new Error('工作树数据库 WAL 格式损坏')
    }
    const currentSalt = header.readUInt32BE(16)
    const currentNonce = header.readUInt32BE(20)
    const frameCount = Number((size - BigInt(header.length)) / BigInt(frameSize))
    let activeFrames = 0
    for (let index = 0; index < frameCount; index++) {
      if (readSync(fd, frame, 0, frame.length, header.length + index * frameSize) !== frame.length) {
        throw new Error('无法完整读取工作树数据库 WAL')
      }
      const salt = frame.readUInt32BE(8)
      const nonce = frame.readUInt32BE(12)
      if (salt === currentSalt && nonce === currentNonce && activeFrames === index) {
        activeFrames++
      } else if (!activeFrames || nonce === currentNonce || ((currentSalt - salt) >>> 0) >= 0x80000000 || salt === currentSalt) {
        throw new Error('工作树数据库 WAL 代次异常')
      }
    }
    if (!activeFrames) throw new Error('工作树数据库 WAL 缺少可恢复帧')
    return activeFrames
  } finally { closeSync(fd) }
}

function storeBirthId(directory: string, database: string) {
  const file = path.join(directory, originName)
  if (!info(file)) return undefined
  const origin = smallJson(file) as {version: number; before: unknown[]; database: string; instance?: string}
  if (origin?.version !== 1 || !Array.isArray(origin.before) || origin.before.length !== 4 ||
    !origin.before.every(value => value === null) || origin.database !== database ||
    typeof origin.instance !== 'string' || !origin.instance) return undefined
  return origin.instance
}

function assertSameSource(file: string, before: ReturnType<typeof birthFiles>) {
  if (jsonHash(birthFiles(file)) !== jsonHash(before)) {
    throw new Error('数据库在核验期间发生变化 · ' + file)
  }
}

function withRecoveredCopy<T>(file: string, before: ReturnType<typeof birthFiles>, inspect: (db: DatabaseSync) => T): T {
  const temporary = mkdtempSync(path.join(tmpdir(), 'ao-wal-'))
  const snapshot = path.join(temporary, databaseName)
  try {
    copyFileSync(file, snapshot)
    // SQLite rebuilds the transient SHM index from the copied WAL.
    if (before[1]) copyFileSync(file + '-wal', snapshot + '-wal')
    const expectedFrames = copiedWalFrames(snapshot + '-wal')
    const db = new DatabaseSync(snapshot)
    try {
      if (expectedFrames) {
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
        if (checkpoint?.busy !== 0 || checkpoint.log !== expectedFrames || checkpoint.checkpointed !== expectedFrames) {
          throw new Error('数据库 WAL 无法完整恢复 · ' + file)
        }
      }
      const result = inspect(db)
      assertSameSource(file, before)
      return result
    } finally { db.close() }
  } finally {
    rmSync(temporary, {recursive: true, force: true, maxRetries: 20, retryDelay: 25})
  }
}

/** Prove recovery before any SQLite access to an offline source and retain its untouched logs. */
function verifyRecoverySource(directory: string, instance?: string) {
  const file = path.join(directory, databaseName)
  try {
    const before = birthFiles(file)
    if (!before[0]) throw new Error('旧库缺少主数据库 · ' + file)
    const bornHere = withRecoveredCopy(file, before, db => {
      checkDatabase(db, directory)
      return instance !== undefined &&
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='config'").get() &&
        db.prepare('SELECT value FROM config WHERE key=?').get(storeInstanceKey)?.value === JSON.stringify(instance)
    })
    if (bornHere || !info(file + '-wal')?.size) return null
    const evidence = mkdtempSync(path.join(directory, 'publication-recovery-before-'))
    for (const [index, suffix] of ['', '-wal', '-shm', '-journal'].entries()) {
      if (!before[index]) continue
      const backup = path.join(evidence, databaseName + suffix)
      copyFileSync(file + suffix, backup)
      const fd = openSync(backup, 'r+')
      try { fsyncSync(fd) } finally { closeSync(fd) }
    }
    assertSameSource(file, before)
    return evidence
  } catch (error) {
    throw new RepositoryVerificationRequired((error as Error).message)
  }
}

function bornHere(directory: string, database: string, store?: StoreEvidence) {
  const instance = storeBirthId(directory, database)
  if (!instance) return false
  const hasBirth = (db: DatabaseSync) =>
    db.prepare('SELECT value FROM config WHERE key=?').get(storeInstanceKey)?.value === JSON.stringify(instance)
  const filePath = path.join(directory, databaseName)
  if (store && key(directory) === key(store.directory)) {
    return database === store.database && hasBirth(store.db)
  }

  const sourceBefore = birthFiles(filePath)
  if (identity(filePath) !== database) throw new Error('数据库身份已变化 · ' + filePath)
  const externalBirth = (db: DatabaseSync) => {
    checkDatabase(db, directory)
    return hasBirth(db)
  }
  let matched: boolean
  if (!sourceBefore[1] && !sourceBefore[2]) {
    const db = immutable(filePath)
    try { matched = externalBirth(db) }
    finally { db.close() }
  } else {
    return withRecoveredCopy(filePath, sourceBefore, externalBirth)
  }
  assertSameSource(filePath, sourceBefore)
  return matched
}

function assertCleanWorktree(root: string) {
  const state = path.join(root, '.ao')
  if (hasStoreEvidence(state)) {
    throw new Error('工作树具有 AO 库或旧调度痕迹，请按旧库核对 · ' + root)
  }
}

function worktreeBirth(repo: Repo) {
  return {version: 1, repository: repo.key, instance: identity(repo.common, true),
    worktree: repo.cwd, directory: identity(repo.cwd, true), gitDir: identity(repo.gitDir, true),
    link: identity(path.join(repo.cwd, '.git'))}
}

/** Only called after AO's successful fresh checkout, before handing the path to a Worker. */
export async function recordManagedWorktreeBirth(projectRoot: string, root: string) {
  const adapter = createGitPublishAdapter({repoRoot: projectRoot})
  const project = await adapter.locateRepository()
  const worktree = await adapter.locateRepository(root)
  if (worktree.key !== project.key || key(worktree.gitDir) === key(project.gitDir)) {
    throw new Error('新 Worker 工作树的 Git 身份不匹配 · ' + root)
  }
  if (info(path.join(worktree.cwd, '.ao'))) throw new Error('新 Worker 工作树含有 AO 状态目录 · ' + root)
  writeExclusive(path.join(worktree.gitDir, worktreeBirthName), JSON.stringify(worktreeBirth(worktree)))
}

function assertNoUnverifiedStore(root: string, managed = false, store?: StoreEvidence) {
  const state = path.join(root, '.ao')
  if ((managed ? info(state) : hasStoreEvidence(state)) &&
      (!hasDatabase(state) || !bornHere(state, identity(path.join(state, databaseName)), store))) {
    throw new Error('工作树出现未核验的 AO 库 · ' + root)
  }
}

async function checkWorktreeCoverage(adapter: Adapter, repo: Repo, credential: Credential, store?: StoreEvidence,
  duringCheck?: () => Promise<void> | void) {
  const worktrees = await adapter.verificationWorktrees(false, repo)
  if (duringCheck) await duringCheck()
  const libraries = new Set(credential.libraries.map(item => key(item.directory)))
  const clean = new Set(credential.cleanWorktrees.map(key))
  // A prior v1 birth credential identifies its original root via its common directory.
  if (credential.kind === 'new') clean.add(key(path.dirname(repo.common)))
  for (const {root} of worktrees) {
    if (libraries.has(key(path.join(root, '.ao')))) continue
    const managed = !clean.has(key(root))
    if (managed) {
      const linked = await adapter.locateRepository(root)
      const marker = path.join(linked.gitDir, worktreeBirthName)
      if (linked.key !== repo.key || !info(marker) || jsonHash(smallJson(marker)) !== jsonHash(worktreeBirth(linked))) {
        throw new Error('工作树不在仓库核验清单内，且无法确认由新版 AO 新建 · ' + root)
      }
    }
    assertNoUnverifiedStore(root, managed, store)
  }
}

type StoreEvidence = ReturnType<typeof openStoreDatabase>
export function withVerificationLibraries<T>(adapter: Adapter, store: StoreEvidence, lease: DatabaseSync | undefined,
  work: (recheck: () => void, recheckWorktrees: (duringCheck?: () => Promise<void> | void) => Promise<void>) => Promise<T>): Promise<T> {
  const guards = new Map<string, DatabaseSync>()
  const writers: DatabaseSync[] = []
  const release = () => {
    for (const held of writers) held.close()
    for (const held of guards.values()) held.close()
  }
  try {
    const repo = adapter.repositoryLocation()
    const credential = verifyCredential(repo)
    const directory = store.directory
    const file = path.join(directory, databaseName)
    const listed = credential.libraries.some(item => key(item.directory) === key(directory))
    for (const item of credential.libraries) {
      if (key(checkedDirectory(item.directory)) !== key(item.directory)) throw new Error('库目录已迁移 · ' + item.directory)
      if (identity(path.join(item.directory, 'dispatcher.sqlite')) !== item.dispatcher) {
        throw new Error('旧库调度所有权文件身份变化 · ' + item.directory)
      }
      const current = key(item.directory) === key(directory)
      if (!(current && lease && ownsProjectLease(lease, directory))) {
        guards.set(item.directory, projectLease(item.directory))
      }
      if (!current) writers.push(stopLibraryWrites(item.directory))
    }
    const recheck = () => {
      try {
        const live = verifyCredential(repo)
        if (live.generation !== credential.generation || live.ledger !== credential.ledger ||
          key(realpathSync(directory)) !== key(directory) || identity(file) !== store.database) {
          throw new Error('核验代次或当前库身份已变化')
        }
        if (!listed && !bornHere(directory, store.database, store)) {
          throw new Error('当前旧库未列入仓库核验清单 · ' + directory)
        }
        for (const item of live.libraries) {
          const current = key(item.directory) === key(directory)
          const owner = guards.get(item.directory) ?? lease
          if (!owner || !ownsProjectLease(owner, item.directory) ||
            identity(path.join(item.directory, 'dispatcher.sqlite')) !== item.dispatcher ||
            identity(path.join(item.directory, databaseName)) !== item.database) {
            throw new Error('旧库身份或停写租约已变化 · ' + item.directory)
          }
          if (!current) inspectLibrary(item.directory)
        }
        for (const root of live.cleanWorktrees) {
          if (key(realpathSync(root)) !== key(root)) throw new Error('已核验工作树路径改变 · ' + root)
          assertNoUnverifiedStore(root, false, store)
        }
        checkDatabase(store.db, directory)
      } catch (error) {
        throw new RepositoryVerificationRequired((error as Error).message)
      }
    }
    const recheckWorktrees = async (duringCheck?: () => Promise<void> | void) => {
      try { await checkWorktreeCoverage(adapter, repo, credential, store, duringCheck) }
      catch (error) { throw new RepositoryVerificationRequired((error as Error).message) }
      recheck()
    }
    recheck()
    return recheckWorktrees().then(() => work(recheck, recheckWorktrees)).finally(release)
  } catch (error) {
    release()
    throw error instanceof RepositoryVerificationRequired ? error : new RepositoryVerificationRequired((error as Error).message)
  }
}

function issue(repo: Repo, kind: Credential['kind'], libraries: Library[], cleanWorktrees: string[],
  generation: number, audit: unknown) {
  const file = ledgerPath(repo)
  if (!info(file)) writeExclusive(file, '')
  const credential: Credential = {version: 1, repository: repo.key, instance: identity(repo.common, true),
    ledger: identity(file), generation, kind, libraries, cleanWorktrees}
  const content = JSON.stringify(credential)
  const receipt = receiptPath(repo)
  const temporary = receipt + '.' + randomUUID() + '.tmp'
  // Commit the audit before replacing the receipt. An interrupted update
  // leaves the gate closed until a fresh offline inspection issues a new one.
  writeExclusive(temporary, content)
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS verification ('
        + 'generation INTEGER PRIMARY KEY, credential TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL, '
        + 'audit TEXT NOT NULL, at TEXT NOT NULL)')
      db.prepare('INSERT INTO verification VALUES(?,?,?,?,?,?)').run(generation, content, hash(content),
        identity(temporary), JSON.stringify(audit), new Date().toISOString())
      db.exec('COMMIT')
    } finally { db.close() }
    renameSync(temporary, receipt)
  } finally { if (info(temporary)) unlinkSync(temporary) }
  return credential
}

export async function publicationStatus(root: string) {
  try {
    const adapter = createGitPublishAdapter({repoRoot: root})
    const repo = await adapter.locateRepository()
    if (!info(receiptPath(repo)) || !info(ledgerPath(repo))) {
      let guidance: string | undefined
      try {
        const roots = await adapter.verificationWorktrees(false, repo)
        let libraries = 0
        for (const {root: directory} of roots) {
          if (await resolveCanonicalRepoId(directory) !== repo.key) throw new Error('工作树归属不明')
          if (hasDatabase(path.join(directory, '.ao'))) libraries++
        }
        guidance = '本仓登记工作树 ' + roots.length + ' 个，其中检测到本地状态库 ' + libraries +
          ' 个（不含离线归档）。请先停止调度服务及其子进程，核对全部工作树和归档库，再运行 ao publication-verify --file <清单JSON>。'
      } catch { /* An uncertain inventory is not a zero count. */ }
      return {state: 'unknown', phase: 'needs_manual_verification', reason: '缺少仓库核验凭证或审计账本',
        ...(guidance ? {guidance} : {})}
    }
    const value = verifyCredential(repo)
    // Read-only diagnosis does not claim that active owners are stopped.
    for (const item of value.libraries) {
      if (identity(path.join(item.directory, databaseName)) !== item.database ||
        identity(path.join(item.directory, 'dispatcher.sqlite')) !== item.dispatcher) throw new Error('旧库身份已变化 · ' + item.directory)
    }
    await checkWorktreeCoverage(adapter, repo, value)
    return {state: value.kind, phase: 'credential_checked', generation: value.generation, libraries: value.libraries}
  } catch (error) {
    return {state: 'unknown', phase: 'needs_manual_verification', reason: (error as Error).message}
  }
}

function assertOutsideRepository(root: string) {
  for (let parent = path.dirname(root); ; parent = path.dirname(parent)) {
    // Includes linked worktrees (.git files), bare repositories and inaccessible metadata.
    if (info(path.join(parent, '.git')) || (info(path.join(parent, 'HEAD')) &&
        info(path.join(parent, 'objects')) && info(path.join(parent, 'refs')))) {
      throw new Error('不能在已有 Git 仓库内初始化可信项目')
    }
    if (path.dirname(parent) === parent) break
  }
}

async function initialCommit(root: string, env: NodeJS.ProcessEnv) {
  const overrides: string[] = []
  for (const [name, fallback] of [['user.name', 'BatonOps Init'], ['user.email', 'init@localhost']]) {
    try {
      if ((await gitAsync(root, ['config', '--get', name], {env})).stdout.trim()) continue
    } catch (error) {
      if (!(error instanceof GitAsyncError && error.exitCode === 1)) throw error
    }
    overrides.push('-c', name + '=' + fallback)
  }
  // --only without a pathspec cannot accidentally include concurrently staged content.
  await gitAsync(root, [...overrides, 'commit', '--only', '--allow-empty', '-m', 'chore: initial baseline'], {env})
}

/** Explicit new-project creation. Adopting a pre-existing empty directory requires separate consent. */
export async function initializePublication(root: string, options: {
  allowExistingEmptyDir?: boolean; createInitialCommit?: boolean
} = {}) {
  root = path.resolve(root)
  const existing = info(root)
  if (existing && (options.allowExistingEmptyDir !== true || !existing.isDirectory() ||
    existing.isSymbolicLink() || realpathSync(root) !== root || readdirSync(root).length !== 0)) {
    throw new Error('目标目录已存在；仅可显式允许真实、严格为空的目录')
  }
  assertOutsideRepository(root)
  if (!existing) mkdirSync(root)
  const original = identity(root, true)
  const checkRoot = () => {
    if (identity(root, true) !== original || realpathSync(root) !== root) throw new Error('初始化目录身份已变化')
    assertOutsideRepository(root)
  }
  checkRoot()
  if (readdirSync(root).length) throw new Error('初始化目录不再为空')
  const dotGit = path.join(root, '.git')
  // Exclusive reservation: two initializers cannot both claim the same empty directory.
  mkdirSync(dotGit)
  const reserved = identity(dotGit, true)
  const checkReservation = () => {
    checkRoot()
    if (identity(dotGit, true) !== reserved || readdirSync(root).some(file => file !== '.git'))
      throw new Error('初始化期间目录内容已变化')
  }
  checkReservation()
  if (readdirSync(dotGit).length) throw new Error('初始化期间 Git 目录已变化')
  const env = Object.fromEntries(Object.keys(process.env).filter(name => /^GIT_/i.test(name)).map(name => [name, undefined]))
  await gitAsync(root, ['init', '-qb', 'main', '--template='], {env})
  checkReservation()
  const adapter = createGitPublishAdapter({repoRoot: root})
  return adapter.withRepositoryLock(await resolveCanonicalRepoId(root), async () => {
    const repo = adapter.repositoryLocation()
    if (info(path.join(repo.cwd, '.ao')) || info(ledgerPath(repo)) || info(receiptPath(repo)) ||
      key(repo.common) !== key(path.join(repo.cwd, '.git'))) throw new Error('不能证明 Git 仓库由本次初始化新建')
    checkReservation()
    const credential = issue(repo, 'new', [], [], 1, {action: 'initialized_new_root', existingEmpty: !!existing})
    if (options.createInitialCommit === true) await initialCommit(root, env)
    return credential
  })
}

/** Generate an offline inspection receipt, then require the human to confirm the same fingerprint. */
export async function verifyLegacyLibraries(root: string, input: {
  libraries: string[]; cleanWorktrees: string[]; authorization?: ManualVerificationBinding
}) {
  if (!Array.isArray(input?.libraries) || input.libraries.length > 256) throw new Error('请给出明确的旧库目录清单 libraries')
  if (!Array.isArray(input.cleanWorktrees) || input.cleanWorktrees.length > 1024) {
    throw new Error('请给出已检查无 AO 旧库的工作树清单 cleanWorktrees')
  }
  const adapter = createGitPublishAdapter({repoRoot: root})
  try {
    const inspect = async (repo: Repo) => {
      const prior = latest(repo)
      if (!prior && info(receiptPath(repo))) throw new Error('缺少原核验审计账本，请恢复原件')
      await adapter.assertVerificationIdle(repo)
      const directories = input.libraries.map(checkedDirectory).sort()
      const supplied = new Set(directories.map(key))
      if (supplied.size !== directories.length) throw new Error('旧库目录重复')
      const cleanWorktrees = input.cleanWorktrees.map(checkedDirectory).sort()
      const clean = new Set(cleanWorktrees.map(key))
      if (clean.size !== cleanWorktrees.length) throw new Error('无旧库工作树目录重复')
      if (prior?.value.libraries.some(item => !supplied.has(key(item.directory)))) {
        throw new Error('核验清单漏掉上一代凭证中的库，请恢复并列出原库')
      }
      const guards: DatabaseSync[] = []
      const writers: DatabaseSync[] = []
      try {
        const worktrees = await adapter.verificationWorktrees(true, repo)
        const known = new Set(worktrees.map(worktree => key(worktree.root)))
        if (cleanWorktrees.some(directory => !known.has(key(directory)))) throw new Error('无旧库清单包含其他仓库的工作树')
        for (const worktree of worktrees) {
          const directory = path.join(worktree.root, '.ao')
          const listed = supplied.has(key(directory))
          const empty = clean.has(key(worktree.root))
          if (listed === empty) throw new Error('请明确归类工作树的 AO 库 · ' + worktree.root)
          if (empty) assertCleanWorktree(worktree.root)
        }
        const checked = []
        for (const directory of directories) {
          if (!info(path.join(directory, databaseName))) throw new Error('旧库缺失 · ' + directory)
          const parent = path.dirname(directory)
          if (info(path.join(parent, '.git')) && await resolveCanonicalRepoId(parent) !== repo.key) {
            throw new Error('清单中的库位于其他 Git 仓库 · ' + directory)
          }
          const dispatcher = inspectProjectLease(directory)
          const database = inspectLibrary(directory)
          checked.push({...database, directory, dispatcher})
        }
        const accounted = new Set(checked.flatMap(item => item.worktrees).map(value => key(path.resolve(value))))
        for (const worktree of worktrees) {
          if (worktree.branch.startsWith('refs/heads/ao/') && !accounted.has(key(worktree.root))) {
            throw new Error('旧工作树未在已核验库中找到归属 · ' + worktree.root)
          }
        }
        for (const {directory} of checked) {
          const workers = path.join(directory, 'worktrees')
          if (!info(workers)) continue
          identity(workers, true)
          for (const name of readdirSync(workers).filter(name => /^A-/i.test(name))) {
            const worker = path.join(workers, name)
            if (!known.has(key(worker)) || !accounted.has(key(worker))) {
              throw new Error('旧库有未登记或无法确认归属的工作树 · ' + worker)
            }
          }
        }
        const {targetRef, head} = await adapter.verificationTarget(repo)
        await adapter.assertVerificationIdle(repo)
        const generation = (prior?.value.generation ?? 0) + 1
        const fingerprint = jsonHash([repo.key, identity(repo.common, true), prior?.digest, generation,
          targetRef, head, worktrees, cleanWorktrees,
          checked.map(({directory, database, dispatcher, version}) => [directory, database, dispatcher, version])])
        const binding = {operationId: 'ga-verify-' + fingerprint, fingerprint, targetRef, oldRef: head, newRef: head}
        if (!input.authorization) return {state: 'needs_manual_verification', generation,
          libraries: checked.map(({directory, database, dispatcher}) => ({directory, database, dispatcher})), worktrees, binding}
        const auth = input.authorization
        const basis = manualBasis(auth)
        if (Object.entries(binding).some(([field, value]) => auth[field as keyof typeof binding] !== value)) {
          throw new Error('人工确认与当前核验快照不匹配，请重新生成核验状态')
        }
        const libraries: Library[] = checked.map(({directory, database, dispatcher: previousOwner, version}) => {
          guards.push(projectLease(directory))
          writers.push(stopLibraryWrites(directory))
          const current = inspectLibrary(directory)
          const dispatcher = identity(path.join(directory, 'dispatcher.sqlite'))
          if (current.version !== version || current.database !== database || (previousOwner && dispatcher !== previousOwner)) {
            throw new Error('旧库在核验期间发生变化 · ' + directory)
          }
          return {directory, database, dispatcher, result: 'verified'}
        })
        for (const cleanRoot of cleanWorktrees) assertCleanWorktree(cleanRoot)
        const current = await adapter.verificationTarget(repo)
        if (current.targetRef !== targetRef || current.head !== head) throw new Error('目标引用在核验期间已移动')
        await adapter.assertVerificationIdle(repo)
        return issue(repo, 'migrated', libraries, cleanWorktrees, generation,
          {action: 'verify_legacy', ...binding, basis: redactUrlUserinfo(redactSupervisorCredential(basis)), worktrees})
      } finally {
        for (const writer of writers) writer.close()
        for (const guard of guards) guard.close()
      }
    }
    const repo = await adapter.locateRepository()
    return input.authorization
      ? await adapter.withRepositoryLock(repo.key, () => inspect(adapter.repositoryLocation()))
      : await inspect(repo)
  } catch (error) {
    throw new RepositoryVerificationRequired((error as Error).message)
  }
}

/** Offline checkpoint for an explicitly named archive, without initializing its schema. */
export async function recoverArchiveWal<T>(root: string, stateDirectory: string,
  recoverPublications?: (lease: DatabaseSync) => Promise<T>) {
  let lease: DatabaseSync | undefined
  try {
    const directory = checkedDirectory(stateDirectory)
    const adapter = createGitPublishAdapter({repoRoot: root})
    const wal = await adapter.withRepositoryLock(await resolveCanonicalRepoId(root), async () => {
      const parent = path.dirname(directory)
      if (info(path.join(parent, '.git')) && await resolveCanonicalRepoId(parent) !== adapter.repositoryLocation().key) {
        throw new Error('旧库位于其他 Git 仓库 · ' + directory)
      }
      const file = path.join(directory, databaseName)
      identity(file)
      lease = projectLease(directory)
      const evidence = verifyRecoverySource(directory)
      const db = new DatabaseSync(file)
      try {
        db.exec('PRAGMA busy_timeout=0')
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if (checkpoint?.busy !== 0) throw new Error('WAL 检查点尚未完成，请关闭其他连接')
        return {checkpoint, evidence}
      } finally { db.close() }
    })
    // PublicationJournal takes the same repository lease. Keep the dispatcher
    // stopped but release the repository lease before entering B3 recovery.
    return recoverPublications ? {...wal, result: await recoverPublications(lease!)} : wal
  } catch (error) {
    throw error instanceof RepositoryVerificationRequired ? error : new RepositoryVerificationRequired((error as Error).message)
  } finally { lease?.close() }
}

export function manualBasis(binding: ManualVerificationBinding) {
  if (typeof binding?.basis !== 'string' || !binding.basis.trim() || binding.basis.length > 8000 || binding.basis.includes('\0')) {
    throw new Error('需要明确的人工核验依据')
  }
  return binding.basis.trim()
}
