export const packageName = value => typeof value === 'string' && value.length <= 214 &&
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(value)

export function warning(plugin, code) {
  return { plugin, code, message: `插件 ${plugin} ${code === 'read_failed' ? '读取费用时报错' : '加载失败'}，请更新或手动关闭该插件。` }
}

// Accept only the package-name list in DSH's own settled loader diagnostic.
export function bootWarnings(diagnostic) {
  const names = new Set()
  if (typeof diagnostic === 'string') {
    for (const match of diagnostic.matchAll(/plugin\(s\) failed to load: ([^;\r\n]+); Cordis startup failed/g)) {
      for (const name of match[1].split(', ')) if (packageName(name)) names.add(name)
    }
  }
  return [...names].map(name => warning(name, 'plugin_failed'))
}

export function failedPlugins(ctx) {
  const entries = ctx.get('loader')?.entries?.()
  if (!entries) return { observed: false, warnings: [] }
  const names = new Set()
  for (const entry of entries) {
    // Cordis FiberState.FAILED = 3. PENDING, disabled and still importing are ordinary states.
    try { if (entry.disabled || entry.fiber?.state !== 3) continue }
    catch { /* DSH also treats a throwing disabled expression as a real failure. */ }
    const name = [entry.options?.name, entry.options?.id].find(packageName)
    if (name) names.add(name)
  }
  return { observed: true, warnings: [...names].sort().map(name => warning(name, 'plugin_failed')) }
}
