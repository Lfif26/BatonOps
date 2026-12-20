export const name = 'fixture-failing-plugin'
export function apply() { throw new Error('controlled plugin startup failure') }
