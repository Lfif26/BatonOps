// One invocation-local Cordis plugin, mounted on the official Web profile.
export const inject = ['sessionQuery', 'agents', 'sessionPersistence', 'workspaceRegistry', 'webApp', 'webServer', 'connection']
export function apply(ctx) {
  const { id, ready } = process[Symbol.for('orchestrator.native.web')]
  ctx.on('webserver/index-inject', entries => {
    entries.push({ kind: 'global', name: '__AO_DSH_NATIVE_SESSION__', value: id })
  })
  let phase = 'loader'
  void (async () => {
    await ctx.get('loader')?.await()
    phase = 'stat'
    const stored = await ctx.sessionPersistence.stat(id)
    if (stored?.header?.id !== id || stored.header.cwd !== process.cwd()) throw Error('identity')
    // DSH's v4 directory scan skips NTFS junctions. Publish the selected
    // directory's native stat record inside this dedicated host's catalog.
    // Reads, writes, file generations and ownership stay with DSH persistence.
    const persistence = ctx.sessionPersistence
    const originalList = persistence.list
    persistence.list = async function(options) {
      const records = await originalList.call(this, options)
      if (records.some(record => record.header.id === id)) return records
      const selected = await this.stat(id, options)
      if (selected?.header.id !== id || selected.header.cwd !== process.cwd()) return records
      return [...records, selected]
    }
    ctx.effect(() => () => { persistence.list = originalList })
    phase = 'resume'
    const result = await ctx.agents.resume({ resumeSessionId: id })
    if (result.agent.session.id !== id) throw Error('resume')
    phase = 'read'
    const snapshot = await ctx.sessionQuery.readSession(id)
    phase = 'workspace'
    const workspace = await ctx.workspaceRegistry.create(process.cwd())
    await workspace.attachSession(id)
    if (!workspace.sessionIds.includes(id)) throw Error('workspace')
    const url = ctx.connection.authenticatedUrl(ctx.webApp.getAdvertisedUrl())
    phase = 'ready'
    await ready({ ctx, workspace, id, url, snapshot })
  })().catch(() => {
    if (process.connected) process.send({failed:phase}, () => process.exit(1))
    else process.exit(1)
  })
}
