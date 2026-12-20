import { describe, expect, it } from 'vitest'
import { FORBIDDEN_MESSAGE } from '@/lib/members/messages'
import { refusalMessage } from './messages'

describe('refusalMessage', () => {
  it('words each refusal shown at form level', () => {
    expect(refusalMessage({ ok: false, reason: 'stale', currentVersion: 4 })).toBe(
      'This card changed since you opened it. Reload the page to see the latest version, then make your change again.',
    )
    expect(refusalMessage({ ok: false, reason: 'stage-changed', from: 'awaiting-approval', fromName: 'Awaiting approval', current: 'in-review', currentName: 'In review' })).toBe(
      'This card is no longer in Awaiting approval. It is now in In review. Reload the board to see it.',
    )
    expect(refusalMessage({ ok: false, reason: 'stage-changed', from: 'ghost', fromName: null, current: 'in-review', currentName: 'In review' })).toBe(
      'This card is not where this page shows it. It is now in In review. Reload the board to see it.',
    )
    expect(refusalMessage({ ok: false, reason: 'archived' })).toBe("This card is archived, so it can't be changed.")
    expect(refusalMessage({ ok: false, reason: 'no-stage' })).toBe("This project has no Backlog stage, so a card can't be created.")
    expect(refusalMessage({ ok: false, reason: 'forbidden' })).toBe(FORBIDDEN_MESSAGE)
  })

  it('words the workflow refusals', () => {
    expect(refusalMessage({ ok: false, reason: 'refining-full', limit: 3, count: 5 })).toBe(
      'Refining holds 5 cards and its limit is 3. Move one on or back before pulling in another.',
    )
    expect(refusalMessage({ ok: false, reason: 'refining-full', limit: 3, count: 3 })).toBe(
      'Refining holds 3 cards and its limit is 3. Move one on or back before pulling in another.',
    )
    expect(refusalMessage({ ok: false, reason: 'not-ready', missing: ['problem', 'criteria', 'release-notes'] })).toBe(
      'This card is not ready for approval. Still missing: Problem, At least one acceptance criterion, Release and rollback notes.',
    )
    expect(refusalMessage({ ok: false, reason: 'not-approver' })).toBe('Only a member with the Approver role can approve a card or send it back.')
    expect(refusalMessage({ ok: false, reason: 'needs-confirmation' })).toBe(
      'This card is approved. Changing it sends it back to Refining and removes the approval. Tick the box above to save the change.',
    )
  })

  it('words not-allowed with the stage names and the specific reason', () => {
    const r = (from: string, to: string, fromName: string, toName: string) =>
      refusalMessage({ ok: false, reason: 'not-allowed', from, to, fromName, toName })
    expect(r('backlog', 'ready', 'Backlog', 'Ready')).toBe("A card can't be moved from Backlog to Ready. A card reaches Ready only by being approved.")
    expect(r('backlog', 'awaiting-approval', 'Backlog', 'Awaiting approval')).toBe(
      "A card can't be moved from Backlog to Awaiting approval. A card can be sent for approval only from Refining.",
    )
    expect(r('backlog', 'in-development', 'Backlog', 'In development')).toBe("A card can't be moved from Backlog to In development.")
    expect(r('custom', 'backlog', 'Mine', 'Backlog')).toBe("A card can't be moved from Mine to Backlog.")
  })

  it('words a refused approval and send-back', () => {
    const base = { ok: false, reason: 'not-allowed', from: 'refining', to: 'ready', fromName: 'Refining', toName: 'Ready' } as const
    expect(refusalMessage({ ...base, action: 'approve' })).toBe('Only a card that is awaiting approval can be approved.')
    expect(refusalMessage({ ...base, action: 'send_back' })).toBe('Only a card that is awaiting approval can be sent back.')
  })

  it('leaves invalid and not-found to their own places', () => {
    expect(refusalMessage({ ok: false, reason: 'not-found' })).toBeUndefined()
    expect(refusalMessage({ ok: false, reason: 'invalid', fields: { title: 'x' } })).toBeUndefined()
  })

  it('tells the card page to reload the page, and the board to reload the board', () => {
    const changed = { ok: false, reason: 'stage-changed', from: 'backlog', fromName: 'Backlog', current: 'refining', currentName: 'Refining' } as const
    expect(refusalMessage(changed, 'page')).toBe('This card is no longer in Backlog. It is now in Refining. Reload the page to see it.')
    expect(refusalMessage(changed)).toBe('This card is no longer in Backlog. It is now in Refining. Reload the board to see it.')
  })

  it('adds the next step on the card page only, and leaves the board texts alone', () => {
    const notReady = { ok: false as const, reason: 'not-ready' as const, missing: ['problem' as const] }
    expect(refusalMessage(notReady)).toBe('This card is not ready for approval. Still missing: Problem.')
    expect(refusalMessage(notReady, 'page')).toBe('This card is not ready for approval. Still missing: Problem. Fill them in, then send it for approval again.')
    expect(refusalMessage({ ok: false, reason: 'archived' }, 'page')).toBe("This card is archived, so it can't be changed. Reload the page to restore it.")
    expect(refusalMessage({ ok: false, reason: 'archived' })).toBe("This card is archived, so it can't be changed.")
    const notAllowed = { ok: false, reason: 'not-allowed', action: 'send_back', from: 'ready', to: 'refining', fromName: 'Ready', toName: 'Refining' } as const
    expect(refusalMessage(notAllowed)).toBe('Only a card that is awaiting approval can be sent back.')
    expect(refusalMessage(notAllowed, 'page')).toBe('Only a card that is awaiting approval can be sent back. Reload the page to see where it is now.')
  })
})

describe('refusalMessage: blocking questions and handoff', () => {
  const q = (...numbers: number[]) => numbers.map((number) => ({ number, kind: 'question' as const }))
  const d = (...numbers: number[]) => numbers.map((number) => ({ number, kind: 'decision' as const }))

  it('names one blocking question and says what to do with it', () => {
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: q(4) })).toBe(
      'This card has an open blocking question (m4). Answer or withdraw it before moving the card forward.',
    )
  })

  it('names several, with their numbers in order', () => {
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: q(4, 7) })).toBe(
      'This card has open blocking questions (m4, m7). Answer or withdraw them before moving the card forward.',
    )
  })

  it('words an approval', () => {
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: q(4), action: 'approve' }, 'page')).toBe(
      'This card has an open blocking question (m4). Answer or withdraw it before approving the card.',
    )
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: q(4, 7), action: 'approve' })).toBe(
      'This card has open blocking questions (m4, m7). Answer or withdraw them before approving the card.',
    )
  })

  it('reads a Decision as a Decision, and both kinds together as questions and Decisions', () => {
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: d(5) })).toBe(
      'This card has an open blocking Decision (m5). Resolve it before moving the card forward.',
    )
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: d(5, 6) })).toBe(
      'This card has open blocking Decisions (m5, m6). Resolve them before moving the card forward.',
    )
    expect(refusalMessage({ ok: false, reason: 'blocking-open', open: [...q(4), ...d(5)], action: 'approve' })).toBe(
      'This card has open blocking questions and Decisions (m4, m5). Resolve them before approving the card.',
    )
  })

  it('lists what an agent left out of its handoff', () => {
    expect(refusalMessage({ ok: false, reason: 'handoff-incomplete', missing: ['note', 'verified', 'notVerified', 'nextStep'] })).toBe(
      "An agent's move needs a handoff with a summary, what was verified, what was not verified and the next step. Missing: a summary, what was verified, what was not verified, the next step.",
    )
    expect(refusalMessage({ ok: false, reason: 'handoff-incomplete', missing: ['nextStep'] })).toBe(
      "An agent's move needs a handoff with a summary, what was verified, what was not verified and the next step. Missing: the next step.",
    )
  })
})
