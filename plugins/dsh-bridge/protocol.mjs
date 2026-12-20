import { createHmac, timingSafeEqual } from 'node:crypto'

export const route = '/v1/inspect'
export const validSession = id => typeof id === 'string' && id.length > 0 &&
  id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id) && id.isWellFormed()
export const validToken = token => typeof token === 'string' && /^[\w-]{43,128}$/u.test(token)
export const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535

// Bind both peers to this launch even if another process wins the port race.
export function sign(token, direction, nonce, value) {
  return createHmac('sha256', token).update(JSON.stringify([direction, nonce, value])).digest('hex')
}

export function matches(signature, expected) {
  return typeof signature === 'string' && /^[a-f0-9]{64}$/u.test(signature) &&
    timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))
}
