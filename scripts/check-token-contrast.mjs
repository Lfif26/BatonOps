#!/usr/bin/env node
// 调度 Design System · Token 对比度检查（docs/design-system.md 2.5 节），用法：node scripts/check-token-contrast.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const css = readFileSync(process.argv[2] || fileURLToPath(new URL('../desktop/tokens.css', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
const region = name => css.split(`/* #region ${name} */`)[1].split(`/* #endregion ${name} */`)[0]
const decls = text => Object.fromEntries([...text.matchAll(/(--ao-[\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]))
const base = { ...decls(region('primitives')), ...decls(region('foundation')) }
const light = { ...base, ...decls(region('semantic-light')), ...decls(region('domain')) }
const dark = { ...light, ...decls(region('semantic-dark')) }
const resolve = (map, v, d = 0) => { const m = /^var\((--ao-[\w-]+)\)$/.exec(v); return m && d < 10 ? resolve(map, map[m[1]], d + 1) : v }
const parse = v => {
  if (v === 'transparent') return [0, 0, 0, 0]
  let m = /^#([0-9a-f]{6})$/i.exec(v); if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)).concat(1)
  m = /^rgba?\(([^)]+)\)$/.exec(v); if (m) { const p = m[1].split(',').map(Number); return [p[0], p[1], p[2], p[3] ?? 1] }
  throw Error('bad color ' + v)
}
const over = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1)
const lum = c => { const [r, g, b] = c.slice(0, 3).map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
const col = (map, name, under) => { const c = parse(resolve(map, map[name] ?? name)); return c[3] < 1 ? over(c, under) : c }
const fails = []; let count = 0
function check(theme, map, fg, bg, min, surface = '--ao-bg-surface-1') {
  const s = col(map, surface, [255, 255, 255, 1]); const b = col(map, bg, s); const f = col(map, fg, b)
  const r = ratio(f, b); count++
  if (r < min) fails.push(`${theme}: ${fg} on ${bg} = ${r.toFixed(2)} (< ${min})`)
}
const tones = ['neutral', 'accent', 'blue', 'indigo', 'cyan', 'violet', 'amber', 'orange', 'red', 'green']
for (const [theme, map] of [['light', light], ['dark', dark]]) {
  for (const bg of ['--ao-bg-canvas', '--ao-bg-surface-1', '--ao-bg-surface-2', '--ao-bg-surface-3', '--ao-bg-sunken', '--ao-bg-selected']) {
    for (const fg of ['--ao-text-primary', '--ao-text-secondary', '--ao-text-muted', '--ao-text-link', '--ao-accent-fg']) check(theme, map, fg, bg, 4.5)
    check(theme, map, '--ao-border-input', bg, 3); check(theme, map, '--ao-focus-ring', bg, 3)
  }
  check(theme, map, '--ao-text-placeholder', '--ao-bg-surface-1', 3.5)
  for (const t of tones) {
    check(theme, map, `--ao-tone-${t}-fg`, `--ao-tone-${t}-bg`, 4.5)
    check(theme, map, `--ao-tone-${t}-fg`, '--ao-bg-surface-1', 4.5)
    check(theme, map, `--ao-tone-${t}-fg`, '--ao-bg-surface-3', 4.5, '--ao-bg-surface-3')
    check(theme, map, `--ao-tone-${t}-solid`, '--ao-bg-surface-1', 3)
    check(theme, map, `--ao-tone-${t}-solid`, '--ao-bg-canvas', 3)
  }
  for (const s of ['--ao-accent-solid', '--ao-accent-solid-hover', '--ao-accent-solid-active', '--ao-danger-solid', '--ao-danger-solid-hover']) check(theme, map, '--ao-text-on-solid', s, 4.5)
  check(theme, map, '--ao-mode-fast-fg', '--ao-mode-fast-bg', 4.5); check(theme, map, '--ao-mode-standard-fg', '--ao-bg-surface-1', 4.5); check(theme, map, '--ao-mode-standard-border', '--ao-bg-surface-1', 3)
  check(theme, map, '--ao-text-on-toast', '--ao-bg-toast', 4.5)
  for (const k of ['add', 'del']) { check(theme, map, '--ao-text-primary', `--ao-diff-${k}-bg`, 7, '--ao-diff-bg'); check(theme, map, '--ao-text-primary', `--ao-diff-${k}-word-bg`, 4.5, '--ao-diff-bg'); check(theme, map, `--ao-diff-${k}-fg`, `--ao-diff-${k}-gutter-bg`, 4.5, '--ao-diff-bg') }
  check(theme, map, '--ao-diff-hunk-fg', '--ao-diff-hunk-bg', 4.5, '--ao-diff-bg'); check(theme, map, '--ao-diff-gutter-fg', '--ao-diff-gutter-bg', 4.5)
  for (let i = 1; i <= 8; i++) { check(theme, map, `--ao-cat-${i}`, `--ao-cat-${i}-bg`, 4.5, '--ao-graph-node-bg'); check(theme, map, `--ao-cat-${i}`, '--ao-graph-node-bg', 3, '--ao-graph-node-bg') }
  for (const e of ['--ao-edge-default', '--ao-edge-pending', '--ao-edge-active', '--ao-edge-blocked', '--ao-edge-critical']) check(theme, map, e, '--ao-graph-canvas', 3, '--ao-graph-canvas')
  check(theme, map, '--ao-graph-bus-fg', '--ao-graph-bus-bg', 4.5)
}
console.log(`checked ${count} pairs; ${fails.length} failing`)
for (const f of fails) console.log(' ✗ ' + f)
process.exit(fails.length ? 1 : 0)
