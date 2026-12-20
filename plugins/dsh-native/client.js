// Classic browser artifact consumed by the official DSH client module loader.
window.__ModuleLoader__.load({
  id: '@agent-orchestrator/dsh-native',
  factory() {
    return {
      inject: ['sessions', 'workspaces', 'layout', 'uiWorkspace'],
      apply(ctx) {
        const id = globalThis.__AO_DSH_NATIVE_SESSION__
        if (typeof id !== 'string') return
        ctx.effect(() => {
          let opened = false
          function openWhenListed() {
            if (opened) return
            const sessions = ctx.sessions.list.getSnapshot()
            const workspaces = ctx.workspaces.list.getSnapshot()
            if (sessions.phase !== 'ready' || workspaces.phase !== 'ready'
              || !sessions.byId[id] || !workspaces.items.some(w => w.sessionIds.includes(id))) return
            opened = true
            // Cancel the native startup's concurrent switch to a blank composer.
            ctx.layout.beginNavigation()
            ctx.uiWorkspace.openSession(id)
          }
          const stopSessions = ctx.sessions.list.subscribe(openWhenListed)
          const stopWorkspaces = ctx.workspaces.list.subscribe(openWhenListed)
          openWhenListed()
          return () => { stopSessions(); stopWorkspaces() }
        })
      },
    }
  },
})
