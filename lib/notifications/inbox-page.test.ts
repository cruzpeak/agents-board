import { describe, expect, it } from 'vitest'
import type { NotificationCause } from '@/lib/db/schema'
import { inboxLinkParts } from './inbox-link'
import { inboxCanLine, inboxCanParts, inboxCauseLine, inboxCauseParts, inboxConfirm, inboxCountLine, inboxDismissedNote, inboxDismissedParts, parseDismissed, UNKNOWN_CAUSE_LINE } from './inbox-page'

const via = { key: 'approver', name: 'Approver' }

describe('inboxCauseLine', () => {
  it('says why an item is there, by name', () => {
    expect(inboxCauseLine({ cause: 'question', via: null })).toBe('Question to you')
    expect(inboxCauseLine({ cause: 'handoff', via: null })).toBe('Handed to you')
    expect(inboxCauseLine({ cause: 'tag', via: null })).toBe('You were tagged')
    expect(inboxCauseLine({ cause: 'answer', via: null })).toBe('Your question was answered')
    expect(inboxCauseLine({ cause: 'decision_picked', via: null })).toBe('Your Decision was decided')
  })
  it('says a withdrawal by name, for a question and for a Decision, and without the name when it is missing', () => {
    const by = { id: 'u', displayName: 'Ana', handle: 'ana', kind: 'human' as const }
    expect(inboxCauseLine({ cause: 'withdrawn', via: null, withdrawnBy: by, entry: { kind: 'question' } })).toBe('Your question was withdrawn by Ana')
    expect(inboxCauseLine({ cause: 'withdrawn', via: null, withdrawnBy: by, entry: { kind: 'decision' } })).toBe('Your Decision was withdrawn by Ana')
    expect(inboxCauseLine({ cause: 'withdrawn', via: null, withdrawnBy: null, entry: { kind: 'question' } })).toBe('Your question was withdrawn')
    expect(inboxCauseParts({ cause: 'withdrawn', via: null, withdrawnBy: by, entry: { kind: 'question' } })).toEqual(['Your question was withdrawn', ' by ', { name: 'Ana' }])
  })
  it('says it through a role, with the role as stored', () => {
    expect(inboxCauseLine({ cause: 'question', via })).toBe('Question to Approver, your role')
    expect(inboxCauseLine({ cause: 'handoff', via })).toBe('Handed to Approver, your role')
    expect(inboxCauseLine({ cause: 'tag', via })).toBe('Approver, your role, was tagged')
    expect(inboxCauseLine({ cause: 'question', via: { key: 'x', name: '<b>QA</b>' } })).toBe('Question to <b>QA</b>, your role')
  })
  it('never throws on a cause it does not know (a release rolled back past one that added it): a neutral sentence', () => {
    for (const cause of ['', 'QUESTION', 'toString', '__proto__']) {
      expect(inboxCauseLine({ cause: cause as NotificationCause, via })).toBe('Something about this entry changed.')
    }
    expect(UNKNOWN_CAUSE_LINE).toBe('Something about this entry changed.')
  })
  it('is an exhaustive switch: a new cause fails the type check until it has its sentence', () => {
    // A cause missing from the switch makes `item.cause` not `never` in the default, which TypeScript refuses; this is the compile-time half.
    const all: Record<NotificationCause, true> = { question: true, handoff: true, tag: true, answer: true, decision_picked: true, withdrawn: true }
    for (const cause of Object.keys(all) as NotificationCause[]) expect(inboxCauseLine({ cause, via: null })).not.toBe(UNKNOWN_CAUSE_LINE)
  })
})

describe('inboxCanLine', () => {
  const user = { kind: 'user' as const, user: { id: 'u', displayName: 'Claude Dev', handle: 'dev', kind: 'agent' as const } }
  const role = { kind: 'role' as const, role: { key: 'qa', name: 'QA' } }
  it('says what the viewer can do about a question', () => {
    expect(inboxCanLine({ youCan: { answer: true, withdraw: true }, addressee: role })).toBe('You can answer it or withdraw it on the card.')
    expect(inboxCanLine({ youCan: { answer: true, withdraw: false }, addressee: role })).toBe('You can answer it on the card.')
    expect(inboxCanLine({ youCan: { answer: false, withdraw: true }, addressee: role })).toBe('You can withdraw it on the card.')
  })
  it('names who can answer when the viewer cannot', () => {
    expect(inboxCanLine({ youCan: { answer: false, withdraw: false }, addressee: user })).toBe('Only Claude Dev can answer it.')
    expect(inboxCanLine({ youCan: { answer: false, withdraw: false }, addressee: role })).toBe('Only QA can answer it.')
    expect(inboxCanLine({ youCan: { answer: false, withdraw: false }, addressee: null })).toBe('Only the person it is addressed to can answer it.')
  })
  it('says nothing for an item that is not a question', () => {
    expect(inboxCanLine({ youCan: null, addressee: null })).toBeNull()
  })
})

describe('inboxCountLine and the header link', () => {
  it('counts', () => {
    expect(inboxCountLine({ count: 0, capped: false })).toBeNull()
    expect(inboxCountLine({ count: 1, capped: false })).toBe('1 open item.')
    expect(inboxCountLine({ count: 2, capped: false })).toBe('2 open items.')
    expect(inboxCountLine({ count: 999, capped: false })).toBe('999 open items.')
    expect(inboxCountLine({ count: 1000, capped: true })).toBe('More than 1,000 open items.')
  })
  it('the link has a name and a badge only with something open', () => {
    expect(inboxLinkParts({ count: 0, capped: false })).toBeNull()
    expect(inboxLinkParts({ count: 1, capped: false })).toEqual({ badge: '1', label: 'Inbox, 1 open item' })
    expect(inboxLinkParts({ count: 3, capped: false })).toEqual({ badge: '3', label: 'Inbox, 3 open items' })
    expect(inboxLinkParts({ count: 1000, capped: true })).toEqual({ badge: '1000+', label: 'Inbox, more than 1,000 open items' })
  })
})

describe('inboxConfirm', () => {
  const entry = (blocking: boolean) => ({ number: 41, blocking })
  const card = { number: 12, stage: { name: 'Awaiting approval' } }
  it('asks first for a question, and says it stays open (and still holds when it blocks)', () => {
    expect(inboxConfirm({ cause: 'question', entry: entry(true), card })).toMatchObject({
      sentence: 'Dismiss m41 without answering? It leaves your inbox, but the question stays open on the card and still holds it.',
      button: 'Yes, dismiss m41',
    })
    expect(inboxConfirm({ cause: 'question', entry: entry(false), card })?.sentence).toBe('Dismiss m41 without answering? It leaves your inbox, but the question stays open on the card.')
  })
  it('asks first for a handoff, naming the stage the card stays in', () => {
    expect(inboxConfirm({ cause: 'handoff', entry: entry(false), card })).toMatchObject({ sentence: 'Dismiss m41? The card stays in Awaiting approval until someone moves it.', button: 'Yes, dismiss m41' })
  })
  it('keeps every name written by a person apart from the words around it, so a right-to-left override cannot reorder the sentence', () => {
    const rlo = '\u202Eevil stage\u202C'
    const confirm = inboxConfirm({ cause: 'handoff', entry: entry(false), card: { stage: { name: rlo } } })!
    expect(confirm.parts).toEqual(['Dismiss m41? The card stays in ', { name: rlo }, ' until someone moves it.'])
    expect(confirm.sentence).toContain(rlo)
    // The role in the cause line, the addressee in the can line and the project in the note are parts of their own too.
    expect(inboxCauseParts({ cause: 'question', via: { key: 'x', name: rlo } })).toEqual(['Question to ', { name: rlo }, ', your role'])
    expect(inboxCanParts({ youCan: { answer: false, withdraw: false }, addressee: { kind: 'role', role: { key: 'x', name: rlo } } })).toEqual(['Only ', { name: rlo }, ' can answer it.'])
    expect(inboxDismissedParts({ project: { name: rlo }, card: 12, entry: 41, closedHow: 'dismissed' })).toEqual(['Dismissed ', 'm41 on #12 in ', { name: rlo }, '.'])
  })
  it('does not ask for a tag, an answer or a picked Decision', () => {
    for (const cause of ['tag', 'answer', 'decision_picked'] as const) expect(inboxConfirm({ cause, entry: entry(false), card })).toBeNull()
  })
})

describe('parseDismissed', () => {
  it('accepts exactly slug.card.entry', () => {
    expect(parseDismissed('alpha.12.41')).toEqual({ slug: 'alpha', card: 12, entry: 41 })
    expect(parseDismissed('a-b-1.1.1')).toEqual({ slug: 'a-b-1', card: 1, entry: 1 })
    expect(parseDismissed('alpha.2147483647.2147483647')).toEqual({ slug: 'alpha', card: 2147483647, entry: 2147483647 })
  })
  it('refuses everything else', () => {
    const bad: unknown[] = [undefined, null, '', [], ['alpha.1.1'], ['alpha.1.1', 'alpha.1.1'], 'alpha', 'alpha.1', 'alpha.1.1.1', 'alpha.0.1', 'alpha.1.0', 'alpha.01.1', 'alpha.1.01', 'alpha.+1.1', 'alpha.1.-1', 'alpha.2147483648.1', 'Alpha.1.1', 'al pha.1.1', '.1.1', '..', '../x.1.1', '%2e.1.1', 'alpha.1e3.1', `${'a'.repeat(200)}.1.1`, 'alpha.1.1 ', ' alpha.1.1', 'alpha.１.1']
    for (const value of bad) expect(parseDismissed(value), String(value)).toBeNull()
  })
})

describe('inboxDismissedNote', () => {
  const state = (closedHow: 'acted' | 'dismissed' | 'obsolete' | null) => ({ project: { name: 'CruzPeak' }, card: 12, entry: 41, closedHow })
  it('states a dismissal, or that the item had already left', () => {
    expect(inboxDismissedNote(state('dismissed'))).toBe('Dismissed m41 on #12 in CruzPeak.')
    // No reason is given: acted and obsolete come from several causes (answered, withdrawn, text removed, card moved, a tag replaced).
    expect(inboxDismissedNote(state('acted'))).toBe('m41 on #12 in CruzPeak already left your inbox.')
    expect(inboxDismissedNote(state('obsolete'))).toBe('m41 on #12 in CruzPeak already left your inbox.')
    for (const how of ['acted', 'obsolete'] as const) expect(inboxDismissedNote(state(how))).not.toMatch(/answered|moved|withdrawn/)
  })
  it('says nothing for an item that is still open, missing, hidden or not the viewer\'s', () => {
    expect(inboxDismissedNote(state(null))).toBeNull()
    expect(inboxDismissedNote(null)).toBeNull()
  })
})
