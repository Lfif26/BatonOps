import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const prefix = 'ao_sup_'
const credentialShape = /^ao_sup_[0-9a-f]{64}$/
export const supervisorCredentialInText = /ao_sup_[0-9a-f]{64}/
const redactPattern = new RegExp(supervisorCredentialInText.source,'g')
export const redactSupervisorCredential = (text: string) => text.replace(redactPattern,'[已隐藏]')

export const credentialDigest = (parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export const newSupervisorCredential = () => prefix + randomBytes(32).toString('hex')

export function matchesSupervisorCredential(value: unknown, scope: unknown[], saved: unknown) {
  return typeof value === 'string' && credentialShape.test(value) &&
    typeof saved === 'string' && /^[0-9a-f]{64}$/.test(saved) &&
    timingSafeEqual(Buffer.from(saved, 'hex'), Buffer.from(credentialDigest([...scope, value]), 'hex'))
}
