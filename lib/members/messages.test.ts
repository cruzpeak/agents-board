import { describe, expect, it } from 'vitest'
import { refusalMessage } from './messages'

describe('refusalMessage', () => {
  it('has a message for each refusal shown at form level', () => {
    for (const reason of ['forbidden', 'already-member', 'user-disabled', 'not-an-agent'] as const) {
      expect(refusalMessage({ ok: false, reason })).toMatch(/\S/)
    }
  })

  it('busy says nothing was changed and to try again', () => {
    expect(refusalMessage({ ok: false, reason: 'busy' })).toBe(
      'The agent is in the middle of a write. Nothing was changed. Try again in a few seconds.',
    )
  })

  it('names the projects of a last-approver refusal, falling back to the slug', () => {
    const one = refusalMessage({ ok: false, reason: 'last-approver', projects: ['a'] }, { a: 'Alpha' })
    expect(one).toContain('at least one enabled Approver')
    expect(one).toContain('leave Alpha without one')
    expect(one).toContain('An agent with the Approver role does not count.')
    const many = refusalMessage({ ok: false, reason: 'last-approver', projects: ['a', 'b', 'c'] }, { a: 'Alpha', b: 'Beta' })
    expect(many).toContain('Alpha, Beta and c without one')
  })

  it('leaves invalid and not-found to their own places', () => {
    expect(refusalMessage({ ok: false, reason: 'not-found' })).toBeUndefined()
    expect(refusalMessage({ ok: false, reason: 'invalid', fields: { handle: 'x' } })).toBeUndefined()
  })
})
