// Run in the desktop Electron Node runtime so its own ASAR and YAML modules work.
const fs = require('node:fs')
const path = require('node:path')
const {parseEnv} = require('node:util')
const [archive, home, cwd] = process.argv.slice(2)
function read(file) {
  try { return fs.readFileSync(file, 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error }
}
try {
  const modules = path.join(archive, 'dsh/node_modules')
  const yaml = require(path.join(modules, 'yaml'))
  const doc = yaml.parse(read(path.join(home, '.credentials.yaml'))) || {}
  const grant = doc.records?.['deepseek-account-platform/default']
  const account = grant?.kind === 'grant' && grant.payload?.version === 1 &&
    !!grant.payload.token && grant.payload.issuer === 'https://platform.deepseek.com'
  const api = !!(doc.refs?.DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY ||
    parseEnv(read(path.join(cwd, '.env'))).DEEPSEEK_API_KEY || parseEnv(read(path.join(home, '.env'))).DEEPSEEK_API_KEY)
  const {version} = JSON.parse(read(path.join(modules, '@deepseek-ai/dsh-sdk-jsonrpc-server/package.json')))
  process.stdout.write(JSON.stringify({version, account, api}))
} catch { process.exitCode = 1 }

