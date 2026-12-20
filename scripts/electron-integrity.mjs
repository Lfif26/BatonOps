import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'

export const ELECTRON_VERSION = '45.4.1'
export const ELECTRON_SHA256 = 'a547b53fbee4dd4adca1a88e215270d06f7cb1e7d333ee402fb3dd677392a87a'

function plain(file, directory = false) {
  const stat = lstatSync(file, { bigint: true })
  if (stat.isSymbolicLink() || path.relative(file, realpathSync(file)) !== '' ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
    throw Error('Electron 运行时须为独立普通目录和文件，拒绝链接：' + path.basename(file))
  }
  return stat
}

function readStable(file, read) {
  const before = plain(file)
  const check = stat => {
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].some(key => stat[key] !== before[key])) {
      throw Error('Electron 核验期间文件发生变化')
    }
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    check(fstatSync(fd, { bigint: true }))
    const result = read(fd)
    check(fstatSync(fd, { bigint: true }))
    check(plain(file))
    return result
  } finally {
    closeSync(fd)
  }
}

// Only the in-process fixture API accepts a digest; CLI and setup always use the pinned value.
export function verifyElectronDist(dir, expectedElectronSha256 = ELECTRON_SHA256) {
  if (typeof expectedElectronSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedElectronSha256)) {
    throw Error('Electron SHA-256 格式无效')
  }
  const root = path.resolve(dir)
  plain(root, true)
  const version = readStable(path.join(root, 'version'), fd => readFileSync(fd, 'utf8').trim())
  if (version !== ELECTRON_VERSION) throw Error('Electron 版本不匹配，期望 ' + ELECTRON_VERSION)
  const digest = readStable(path.join(root, 'electron.exe'), fd => {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let count
    while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count))
    return hash.digest('hex')
  })
  if (digest !== expectedElectronSha256.toLowerCase()) throw Error('Electron SHA-256 不匹配')
  return digest
}
