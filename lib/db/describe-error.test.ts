import { describe, expect, it } from 'vitest'
import { describeDbError, secretsFromUrl } from './connection'

const secrets = secretsFromUrl('postgres://appuser:hunter2@aws-0-eu-west-1.pooler.supabase.com:6543/postgres')

describe('describeDbError and the port of a removed host', () => {
  it('removes the port that follows the host, in several shapes', () => {
    const e = new Error('connect ETIMEDOUT to aws-0-eu-west-1.pooler.supabase.com:6543 and again aws-0-eu-west-1.pooler.supabase.com:51154 then 10.1.2.3:5432')
    const line = describeDbError(e, secrets)
    for (const leak of ['6543', '51154', '5432', 'pooler.supabase.com', '10.1.2.3']) expect(line).not.toContain(leak)
  })
})

describe('describeDbError and Node advice to trust system authorities', () => {
  it('drops the --use-system-ca clause', () => {
    // Node 24's real message, captured from a handshake against a leaf from an untrusted authority.
    const real = 'unable to verify the first certificate; if the root CA is installed locally, try running Node.js with --use-system-ca'
    const e = Object.assign(new Error(real), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
    const line = describeDbError(e, secrets)
    expect(line).toBe('name=Error code=UNABLE_TO_VERIFY_LEAF_SIGNATURE message=unable to verify the first certificate')
    expect(line).not.toContain('use-system-ca')
    expect(line).not.toContain('root CA is installed')
    // The older wording is dropped too.
    const old = describeDbError(Object.assign(new Error('unable to verify the first certificate, try running Node.js with --use-system-ca to trust your system CAs'), { code: 'X' }), secrets)
    expect(old).not.toContain('use-system-ca')
  })
})
