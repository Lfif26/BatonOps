// Runs inside the installed DSH runtime. Its stdout/stderr are not the test protocol.
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { once } from 'node:events'

const [modules, meterDir] = process.argv.slice(2)
const input = once(process, 'message')
const local = s => new URL(s, import.meta.url)
const { boot, loadOverlayPatches } = await import(pathToFileURL(join(modules, '@deepseek-ai/dsh-app-boot/lib/index.js')))
const { version } = JSON.parse(await readFile(join(modules, '@deepseek-ai/dsh-app-boot/package.json'), 'utf8'))

if (meterDir) {
  // These files are the pinned upstream implementation; only the ledger is a fixture.
  const hashes = {
    'session-tree.js': 'f58472a6c64e6cd6319a2e92f6205ffaa4a61bdbca046888820a493426b66fd5',
    'exchange-rates.js': '1f123e095d29137c4adba43194a63f22b5f825f592aaee25e344e9a8486c7a5f',
    'currency-catalog.js': '5d70ab5f094442b20981e2d7aba72b5526b3e393c73429c6bc21bf25317cc41c',
  }
  for (const [file, expected] of Object.entries(hashes)) {
    const bytes = await readFile(join(meterDir, 'lib', file))
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Upstream source mismatch')
  }
  process.env.TEST_DSH_SESSION_TREE = pathToFileURL(join(meterDir, 'lib/session-tree.js')).href
}

process.send({ ready: true })
const [options] = await input
const checkedIn = loadOverlayPatches('dsh', fileURLToPath(local('../cordis.patch.yml')))
const generated = JSON.parse(options.overlay)
if (checkedIn[0].insert[0].name !== generated[0].insert[0].name) throw new Error('Overlay resolution mismatch')
const patches = options.withMeter ? [
  { insert: [{ id: 'fixture-meter', name: local('./fixtures/meter.mjs').href },
    { id: 'fixture-failing-plugin', name: local('./fixtures/failing.mjs').href }] }, ...generated,
] : checkedIn
const ctx = await boot('dsh', fileURLToPath(local('./fixtures/root.yml')), patches)
try {
  const direct = await ctx.get('orchestratorBridgeV1').inspect({})
  process.send({ version, health: direct.health, upstream: Boolean(meterDir) })
  await once(process, 'message')
} finally {
  await ctx.fiber.dispose()
  process.disconnect()
}
