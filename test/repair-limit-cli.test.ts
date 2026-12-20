import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { git } from '../src/git.ts'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

test('CLI assurance limit 可读取和保存项目连续退回上限', {timeout: 120000}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-repair-cli-'))
  git(root, ['init', '-b', 'main'])
  const run = (...args: string[]) => execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, ...args, '--project', root],
    {encoding: 'utf8', timeout: 60000})
  try {
    const saved = JSON.parse(run('assurance', 'limit', '--max-repair-rounds', '4'))
    assert.equal(saved.maxRepairRounds, 4)
    const read = JSON.parse(run('assurance', 'limit'))
    assert.equal(read.maxRepairRounds, 4)
    assert.throws(() => run('assurance', 'limit', '--max-repair-rounds', '0'), /1 至 50/)
  } finally {
    try { run('shutdown', 'stop') } catch {}
    await new Promise(resolve => setTimeout(resolve, 600))
    rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100})
  }
})
