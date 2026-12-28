import { describe, expect, it } from 'vitest'
import { MAX_ACTIVE_TOKENS } from './limits'
import { DISABLED_SENTENCE, LIMIT_SENTENCE, SHOWING_SENTENCE, tokenRefusalMessage } from './messages'

describe('tokenRefusalMessage', () => {
  it('has a sentence for each refusal shown at form level', () => {
    expect(tokenRefusalMessage({ ok: false, reason: 'forbidden' })).toBe('Only the owner can do this.')
    expect(tokenRefusalMessage({ ok: false, reason: 'too-many-tokens' })).toBe(
      'This agent already has two active tokens, the most allowed. Revoke one to create another.',
    )
    expect(tokenRefusalMessage({ ok: false, reason: 'user-disabled' })).toBe(
      'This agent is disabled, so it cannot get a new token. Enable it first.',
    )
    expect(tokenRefusalMessage({ ok: false, reason: 'not-an-agent' })).toBe('Tokens are for agents only.')
  })

  it('leaves invalid and not-found to their own places', () => {
    expect(tokenRefusalMessage({ ok: false, reason: 'not-found' })).toBeUndefined()
    expect(tokenRefusalMessage({ ok: false, reason: 'invalid', fields: { label: 'x' } })).toBeUndefined()
  })

  it('the sentences that replace the form say why and what to do', () => {
    expect(MAX_ACTIVE_TOKENS).toBe(2)
    expect(LIMIT_SENTENCE).toBe('This agent has two active tokens, the most allowed. Revoke one to create another.')
    expect(DISABLED_SENTENCE).toBe(
      'This agent is disabled, so it cannot get a new token. Disabling revoked its tokens, and enabling it does not bring them back. Enable it, then create a new one.',
    )
    expect(SHOWING_SENTENCE).toContain('choose Done')
  })
})
