// Integration probe in the bundled Electron Node runtime. Its caller supplies
// a private COPY of one exact session and two single-conversation ZIPs.
import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { serve } from './web.mjs'
const [cli, dir, key, ...archives] = process.argv.slice(2)
let phase = 'boot'
process.on('exit', code => { if (code && phase !== 'boot') process.send?.({ failed: phase }) })
await serve(cli, dir, key, 'read-only', async ({ ctx, url, workspace, snapshot, id }) => {
  phase = 'lease'
  const other = createServer()
  await new Promise((ok, fail) => {
    other.once('error', err => err.code === 'EADDRINUSE' ? ok() : fail(err))
    other.listen('\\\\.\\pipe\\orchestrator-dsh-' + key, () => { other.close(); fail(Error('lock')) })
  })
  phase = 'same-file'
  const stat = await ctx.sessionPersistence.stat(id)
  assert.equal(await realpath(stat.location.path), await realpath(join(dir, 'session.v4.jsonl.zstd')))
  phase = 'frontend'
  const login = await fetch(url, { redirect: 'manual' })
  const cookie = login.headers.getSetCookie().map(v => v.split(';')[0]).join('; ')
  assert.ok(cookie)
  const base = new URL('/', url)
  const page = await fetch(base, { headers: { cookie } })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<html/i)
  const markdown = await fetch(new URL('api/session.markdown?sessionId=' + id, base), { headers: { cookie } })
  assert.equal(markdown.status, 200)
  assert.ok((await markdown.text()).length)
  if (process.env.DSH_NATIVE_PLAYWRIGHT) {
    phase = 'browser'
    const { chromium } = createRequire(import.meta.url)(process.env.DSH_NATIVE_PLAYWRIGHT)
    const browser = await chromium.launchPersistentContext(join(process.env.DSH_HOME, 'browser-test'), {
      executablePath: process.env.DSH_NATIVE_CHROME, headless: false,
      args: ['--no-first-run', '--no-default-browser-check', '--app=' + url],
    })
    try {
      phase = 'native navigation'
      let tab
      for (let i=0; i<150 && !tab; i++) {
        tab = browser.pages().find(p => p.url().startsWith(base.origin + '/'))
        if (!tab) await new Promise(done => setTimeout(done,100))
      }
      assert.ok(tab)
      await tab.waitForFunction(() => typeof globalThis.__AO_DSH_NATIVE_SESSION__ === 'string', null, { timeout: 20000 })
      assert.equal(await tab.evaluate(() => globalThis.__AO_DSH_NATIVE_SESSION__), id)
      const message = snapshot.events.findLast(e => e.type === 'user/message' && e.data.source.kind === 'user')
      const marker = message.data.content.find(b => b.type === 'text').text.trim().split('\n')[0].slice(0, 28)
      phase = 'automatically selected original transcript'
      // No sidebar click: the native entry must land directly on this conversation.
      const original = tab.getByText(marker, { exact: false }).first()
      await original.waitFor({ timeout: 20000 })
      phase = 'original transcript after startup restoration'
      await tab.waitForTimeout(3500)
      assert.ok(await original.isVisible())
      await tab.reload({waitUntil:'domcontentloaded'})
      await original.waitFor({timeout:15000})
      // Only the generated fixture may submit a prompt, exclusively to its
      // loopback model. Historic acceptance exercises the read surface only.
      if (!archives.length) {
        assert.equal(new URL(process.env.DEEPSEEK_BASE_URL).hostname, '127.0.0.1')
        assert.equal(message.data.content[0].text, 'NATIVE_FIXTURE_FIRST')
        phase = 'synthetic input'
        const input = tab.locator('textarea:visible, [contenteditable="true"]:visible').last()
        await input.fill('NATIVE_FIXTURE_FOLLOWUP')
        phase = 'press synthetic submit'
        await input.press('Enter')
        await tab.waitForTimeout(1000)
        phase = 'synthetic response'
        await tab.getByText('NATIVE_FIXTURE_SECOND_REPLY', { exact: true }).first().waitFor({ timeout: 10000 })
      }
    } finally { await browser.close() }
  }
  const counts = []
  for (const archive of archives) {
    phase = 'import'
    const route = new URL('api/deepseek-chat-import/archive', base)
    route.searchParams.set('workspaceId', workspace.id)
    const result = await fetch(route, { method: 'POST', headers: { cookie, origin: base.origin,
      'content-type': 'application/octet-stream' }, body: await readFile(archive) })
    assert.equal(result.status, 200)
    const outcome = (await result.text()).trim().split('\n').map(JSON.parse).at(-1).outcome
    assert.equal(outcome.ok, true)
    assert.equal(outcome.value.sessionIds.length, 1)
    const [newId] = outcome.value.sessionIds
    assert.notEqual(newId, basename(archive, '.zip').replace(/^deepseek_data-/, ''))
    const imported = await ctx.sessionQuery.readSession(newId)
    assert.equal(imported.session.id, newId)
    counts.push({ newId, users: imported.events.filter(e => e.type === 'user/message').length })
  }
  process.send({ passed: true, sameId: id, events: snapshot.events.length, imports: counts })
  await ctx.root.fiber.dispose()
  process.exit(0)
}, [{ insert: [{ id: 'deepseek-chat-import', name: '@deepseek-ai/dsh-deepseek-chat-import' }] }])
