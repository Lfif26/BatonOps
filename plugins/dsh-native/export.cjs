// Run inside the installed desktop Electron so we use its bundled ZIP implementation.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
async function main() {
  const [asar, target] = process.argv.slice(2)
  const fromImporter = createRequire(path.join(asar, 'dsh/node_modules/@deepseek-ai/dsh-deepseek-chat-import/package.json'))
  const { zipSync, strToU8 } = fromImporter('fflate')
  process.stdin.setEncoding('utf8')
  let input = ''
  for await (const chunk of process.stdin) input += chunk.toString('utf8')
  const { id, createdAt, messages, cancelled } = JSON.parse(input)
  const rows = []
  for (const message of messages) {
    const last = rows.at(-1)
    if (message.role === 'ASSISTANT' && !last) continue
    if (message.role === 'ASSISTANT' && last.role === 'ASSISTANT') {
      last.fragments[0].content += '\n\n' + message.text
      continue
    }
    rows.push({ id: rows.length + 1, parent_id: last?.id ?? null, role: message.role, status: 'FINISHED',
      inserted_at: new Date(message.time).toISOString(),
      fragments: [{ type: message.role === 'USER' ? 'REQUEST' : 'RESPONSE', content: message.text }] })
  }
  const inserted_at = new Date(createdAt).toISOString()
  const conversation = { id, title: (cancelled ? '已取消 · ' : '') + id, inserted_at,
    current_message_id: rows.at(-1).id, messages: rows }
  const json = value => strToU8(JSON.stringify(value))
  const data = zipSync({ 'manifest.json': json({ export_format_version: 3 }),
    'chat_session_index.json': json([{ id, inserted_at, updated_at: rows.at(-1).inserted_at }]),
    ['chat_sessions/' + id + '.json']: json(conversation) })
  fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 })
}
main().catch(() => { process.exitCode = 1 })


