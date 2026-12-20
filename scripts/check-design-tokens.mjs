#!/usr/bin/env node
// 调度 Design System · Token 合规检查（docs/design-system.md 第 8 章第 2 条）
// 用法：node scripts/check-design-tokens.mjs [文件或目录 ...]
// 默认只扫描新分层样式（base/layout/components/graphs/views）与 docs/design-system/reference，旧样式（ao.legacy 层）不在范围内。
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const defaults = ['desktop/base.css', 'desktop/layout.css', 'desktop/components.css', 'desktop/graphs.css', 'desktop/views', 'docs/design-system/reference']
const targets = (process.argv.slice(2).length ? process.argv.slice(2) : defaults).map(p => join(root, p)).filter(existsSync)
const files = []
const walk = p => statSync(p).isDirectory() ? readdirSync(p).forEach(n => walk(join(p, n))) : /\.css$/.test(p) && basename(p) !== 'tokens.css' && files.push(p)
targets.forEach(walk)

const rules = [
  { id: 'hex-color', re: /#[0-9a-fA-F]{3,8}\b/g, msg: '十六进制颜色，请改用 --ao-* Token' },
  { id: 'func-color', re: /\b(?:rgba?|hsla?|oklch|lab|lch)\(/g, msg: '颜色函数，请改用 --ao-* Token' },
  { id: 'named-color', re: /(?<![\w-])(?:white|black|red|green|blue|gray|grey|orange|yellow|purple)(?![\w-])/g, msg: '命名颜色，请改用 --ao-* Token' },
  { id: 'raw-px', re: /(?<![\w.-])(?!0px)\d*\.?\d+px\b/g, msg: '裸 px，请改用 --ao-space-* / --ao-*-h / --ao-radius-* 等 Token' },
  { id: 'raw-ms', re: /(?<![\w.-])\d*\.?\d+m?s\b/g, msg: '裸时长，请改用 --ao-dur-* Token' },
  { id: 'raw-z', re: /z-index\s*:\s*-?\d+/g, msg: '裸 z-index，请改用 --ao-z-* Token' },
  { id: 'primitive', re: /var\(--ao-p-[\w-]+\)/g, msg: '组件禁止引用 Primitive（--ao-p-*）' },
]

let violations = 0
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  let inComment = false
  lines.forEach((raw, i) => {
    let line = raw
    if (inComment) { const end = line.indexOf('*/'); if (end < 0) return; line = line.slice(end + 2); inComment = false }
    line = line.replace(/\/\*.*?\*\//g, '')
    const start = line.indexOf('/*'); if (start >= 0) { line = line.slice(0, start); inComment = true }
    line = line.replace(/"[^"]*"|'[^']*'/g, '""')                 // 属性选择器值、content 字符串不算违规（如 [data-tone="red"]）
    if (/^\s*@(media|container)\b/.test(line)) return            // 断点允许写 px（只在 layout.css 内使用）
    if (/^\s*@keyframes\b/.test(line)) return
    for (const rule of rules) {
      for (const m of line.matchAll(rule.re)) {
        if (rule.id === 'raw-ms' && /^\d*\.?\d+s$/.test(m[0]) && !/(transition|animation|delay)/.test(line)) continue
        violations++
        console.log(`${relative(root, file)}:${i + 1}:${m.index + 1}  [${rule.id}] ${m[0]} — ${rule.msg}`)
      }
    }
  })
}
console.log(`\n扫描 ${files.length} 个文件，${violations} 处违规`)
process.exit(violations ? 1 : 0)
