export const name = 'fixture-cost-meter'

export async function apply(ctx) {
  const implementation = process.env.TEST_DSH_SESSION_TREE
  const ledger = { config: {}, days: { '2026-11-18': { sessions: [
    { id: 'measured', cost: 1, costCny: 7, apiCostCny: 7, costEur: 0.9, apiCostEur: 0.9 },
    { id: 'usd-only', cost: 0.25 }, { id: 'zero', cost: 0 },
  ] } } }
  const upstream = implementation ? await import(implementation) : null
  // Account-wide state used only by the bridge. The extra fields prove the bridge
  // does not forward the full upstream state to AO.
  const localState = () => ({ balance: {
    status: 'ok', message: 'controlled balance diagnostic', fetchedAt: Date.now(), currency: 'CNY',
    totalBalance: 12.5, grantedBalance: 2.5, toppedUpBalance: 10,
  }, config: { token: 'controlled-private-token' }, account: { label: 'controlled-private-account' } })
  ctx.provide('costMeter', {
    async getSessionListCosts(query) {
      if (query.sessionIds[0] === 'fail') throw new Error('controlled read failure')
      if (upstream) return upstream.getSessionListCosts(ledger, ctx, query)
      return query.sessionIds.map(id => {
        const row = ledger.days['2026-11-18'].sessions.find(row => row.id === id)
        return row ? { ...row, found: true } : { id, found: false, cost: 0 }
      })
    },
    async getLocalState() { return localState() },
    async getState() { return localState() },
  })
}
