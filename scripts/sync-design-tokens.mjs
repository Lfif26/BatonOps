#!/usr/bin/env node
// 把 desktop/tokens.css 的 4 个 #region 区段同步进 docs/design-system.md 第 2.4 节（<!-- tokens:NAME --> 标记之间）
// 用法：node scripts/sync-design-tokens.mjs [--check]   --check：只检查是否一致，不一致时退出码 1
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('..', import.meta.url))
const tokens = readFileSync(root + 'desktop/tokens.css', 'utf8').replace(/\r\n/g, '\n')
const docPath = root + 'docs/design-system.md'
const doc = readFileSync(docPath, 'utf8').replace(/\r\n/g, '\n')
const region = name => { const p = tokens.split(`/* #region ${name} */`); if (p.length < 2) throw Error('tokens.css 缺少区段 ' + name); return p[1].split(`/* #endregion ${name} */`)[0].trim() }
let next = doc
for (const name of ['primitives', 'semantic-light', 'semantic-dark', 'domain']) {
  const re = new RegExp(`(<!-- tokens:${name} -->\\n)[\\s\\S]*?(\\n<!-- /tokens:${name} -->)`)
  if (!re.test(next)) throw Error('design-system.md 缺少标记 tokens:' + name)
  next = next.replace(re, (_, a, b) => `${a}\`\`\`css\n${region(name)}\n\`\`\`${b}`)
}
if (process.argv.includes('--check')) { console.log(next === doc ? '一致' : '不一致：请运行 node scripts/sync-design-tokens.mjs'); process.exit(next === doc ? 0 : 1) }
writeFileSync(docPath, next); console.log(next === doc ? '无变化' : '已同步 docs/design-system.md')
