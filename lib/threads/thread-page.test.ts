import { describe, expect, it } from 'vitest'
import type { WaitingOn } from '@/lib/cards/workflow'
import type { ThreadEntry } from './data'
import {
  addresseeOptions,
  blockingFacts,
  blockingHint,
  blockingSummary,
  boardWaitingLine,
  holdsMoreLine,
  shortNumbers,
  shortNumbersText,
  decisionHeading,
  decisionState,
  inboxNote,
  waitingLine,
  entryHref,
  eventHeading,
  handoffHeading,
  handoffRoles,
  handoffRows,
  HANDOFF_ROWS,
  holdsText,
  parseBefore,
  questionHeading,
  questionState,
  taggedLine,
  threadNote,
  threadUrl,
} from './thread-page'

const stage = (name: string) => ({ key: name.toLowerCase(), name })
const role = (name: string) => ({ id: name, key: name.toLowerCase(), name })

describe('handoffHeading', () => {
  it('names each kind with the stages as stored', () => {
    expect(handoffHeading({ kind: 'create', fromStage: null, toStage: stage('Backlog') })).toBe('Created in Backlog')
    expect(handoffHeading({ kind: 'move', fromStage: stage('Backlog'), toStage: stage('Refining') })).toBe('Moved from Backlog to Refining')
    expect(handoffHeading({ kind: 'approve', fromStage: stage('Awaiting approval'), toStage: stage('Ready') })).toBe('Approved and moved from Awaiting approval to Ready')
    expect(handoffHeading({ kind: 'send_back', fromStage: stage('Awaiting approval'), toStage: stage('Refining') })).toBe('Sent back from Awaiting approval to Refining')
    expect(handoffHeading({ kind: 'edit_return', fromStage: stage('Ready'), toStage: stage('Refining') })).toBe('Returned by an edit from Ready to Refining')
  })
})

describe('handoffRoles', () => {
  it('says both roles, the to-role only, the from-role only, or nothing', () => {
    expect(handoffRoles({ fromRole: role('Product'), toRole: role('Approver') })).toBe('Handoff from Product to Approver')
    expect(handoffRoles({ fromRole: null, toRole: role('Product') })).toBe('Handoff to Product')
    expect(handoffRoles({ fromRole: role('Product'), toRole: null })).toBe('Handoff from Product')
    expect(handoffRoles({ fromRole: null, toRole: null })).toBeNull()
  })
})

describe('handoffRows', () => {
  const texts = { note: 'n', verified: 'v', notVerified: 'nv', changesMade: 'c', nextStep: 's' }

  it('lists the five fields in order, with their labels', () => {
    expect(HANDOFF_ROWS.map((r) => r.label)).toEqual(['Summary', 'What was verified', 'What was not verified', 'What was changed', 'Next step'])
    expect(handoffRows({ kind: 'move', ...texts }).map((r) => [r.label, r.text])).toEqual([
      ['Summary', 'n'],
      ['What was verified', 'v'],
      ['What was not verified', 'nv'],
      ['What was changed', 'c'],
      ['Next step', 's'],
    ])
  })

  it('calls the summary of a send-back Reason, and shows only the fields that have text', () => {
    expect(handoffRows({ kind: 'send_back', ...texts, verified: null, notVerified: null, changesMade: null, nextStep: null })).toEqual([{ field: 'note', label: 'Reason', text: 'n' }])
    expect(handoffRows({ kind: 'move', note: null, verified: null, notVerified: null, changesMade: null, nextStep: null })).toEqual([])
  })
})

describe('eventHeading', () => {
  it('names each event', () => {
    expect(eventHeading({ type: 'blocked', version: null })).toBe('Blocked')
    expect(eventHeading({ type: 'unblocked', version: null })).toBe('Unblocked')
    expect(eventHeading({ type: 'archived', version: null })).toBe('Archived')
    expect(eventHeading({ type: 'restored', version: null })).toBe('Restored')
    expect(eventHeading({ type: 'card_changed', version: 7 })).toBe('Card changed (version 7)')
  })
})

describe('parseBefore', () => {
  it('accepts one digit string that is an entry number', () => {
    expect(parseBefore('5')).toBe('5')
    for (const bad of ['0', '-1', '1e3', 'abc', '', ' 5', '5.5', ['5'], ['5', '6'], undefined, 5, null]) expect(parseBefore(bad), String(bad)).toBeUndefined()
  })
})

describe('threadUrl', () => {
  it('points at the thread, with or without a page', () => {
    expect(threadUrl('p', 3)).toBe('/projects/p/cards/3#thread')
    expect(threadUrl('p', 3, 6)).toBe('/projects/p/cards/3?before=6#thread')
    expect(threadUrl('a b', 3)).toBe('/projects/a%20b/cards/3#thread')
  })
})

const ana = { id: 'u1', displayName: 'Ana Gomez', handle: 'ana', kind: 'human' as const }
const bot = { id: 'u2', displayName: 'Bot', handle: 'bot', kind: 'agent' as const }
const at = new Date('2026-12-08T10:00:00Z')
const base = (over: Partial<ThreadEntry> = {}): ThreadEntry => ({
  id: 'e',
  number: 5,
  kind: 'question',
  at,
  author: ana,
  body: 'text',
  removed: null,
  addressee: null,
  blocking: false,
  closed: null,
  answersNumber: null,
  decision: null,
  handoff: null,
  event: null,
  tags: { users: [], roles: [] },
  ...over,
})

describe('questionHeading', () => {
  it('names the role or the person the question is for', () => {
    expect(questionHeading({ addressee: { kind: 'role', role: role('Approver') } })).toBe('Question to Approver')
    expect(questionHeading({ addressee: { kind: 'user', user: ana } })).toBe('Question to Ana Gomez')
    expect(questionHeading({ addressee: null })).toBe('Question')
  })
})

describe('questionState', () => {
  it('is open, with or without Blocking', () => {
    expect(questionState(base())).toEqual({ open: true, blocking: false })
    expect(questionState(base({ blocking: true }))).toEqual({ open: true, blocking: true })
  })

  it('is answered with the answer, who and when; it remembers that it was blocking', () => {
    const closed = { at, by: bot, how: 'answered' as const, answerNumber: 14, optionPosition: null }
    expect(questionState(base({ closed }))).toEqual({ open: false, how: 'answered', answerNumber: 14, by: bot, at, wasBlocking: false })
    expect(questionState(base({ closed, blocking: true }))).toMatchObject({ how: 'answered', wasBlocking: true })
  })

  it('is withdrawn with who and when', () => {
    expect(questionState(base({ blocking: true, closed: { at, by: ana, how: 'withdrawn', answerNumber: null, optionPosition: null } }))).toEqual({ open: false, how: 'withdrawn', by: ana, at, wasBlocking: true })
  })
})

describe('holdsText', () => {
  const handoffWith = (over: Partial<NonNullable<ThreadEntry['handoff']>>) => ({
    kind: 'move' as const,
    fromStage: null,
    toStage: stage('Refining'),
    fromRole: null,
    toRole: null,
    note: null,
    verified: null,
    notVerified: null,
    changesMade: null,
    nextStep: null,
    cardVersion: 2,
    ...over,
  })

  it('is true for a comment, a question and an answer with a body, and for an event with one (a block reason)', () => {
    for (const kind of ['comment', 'question', 'answer', 'decision'] as const) expect(holdsText(base({ kind, body: 'x' }))).toBe(true)
    expect(holdsText(base({ kind: 'event', body: 'Waiting' }))).toBe(true)
  })

  it('is false for an event with no text and for an entry that was removed', () => {
    expect(holdsText(base({ kind: 'event', body: null }))).toBe(false)
    expect(holdsText(base({ body: null, removed: { at, by: ana } }))).toBe(false)
    expect(holdsText(base({ kind: 'handoff', handoff: handoffWith({ note: 'x' }), removed: { at, by: ana } }))).toBe(false)
  })

  it('is true for a handoff with at least one of its five texts, false for one with none', () => {
    for (const field of ['note', 'verified', 'notVerified', 'changesMade', 'nextStep'] as const) {
      expect(holdsText(base({ kind: 'handoff', body: null, handoff: handoffWith({ [field]: 'x' }) }))).toBe(true)
    }
    expect(holdsText(base({ kind: 'handoff', body: null, handoff: handoffWith({}) }))).toBe(false)
  })
})

describe('entryHref', () => {
  it('is a hash when the entry is on the shown page, and the page that contains it otherwise', () => {
    expect(entryHref('p', 3, 5, { first: 1, last: 8 })).toBe('#m5')
    expect(entryHref('p', 3, 1, { first: 1, last: 8 })).toBe('#m1')
    expect(entryHref('p', 3, 8, { first: 1, last: 8 })).toBe('#m8')
    expect(entryHref('p', 3, 5, { first: 6, last: 9 })).toBe('/projects/p/cards/3?before=6#m5')
    expect(entryHref('p', 3, 12, { first: 6, last: 9 })).toBe('/projects/p/cards/3?before=13#m12')
    expect(entryHref('p', 3, 5, null)).toBe('/projects/p/cards/3?before=6#m5')
  })
})

describe('taggedLine', () => {
  it('lists people and roles, or is null', () => {
    expect(taggedLine({ tags: { users: [ana], roles: [role('QA')] } })).toBe('Tagged: Ana Gomez (@ana), QA (role)')
    expect(taggedLine({ tags: { users: [], roles: [role('QA')] } })).toBe('Tagged: QA (role)')
    expect(taggedLine({ tags: { users: [], roles: [] } })).toBeNull()
  })
})

describe('threadNote', () => {
  const answered = base({ closed: { at, by: ana, how: 'answered', answerNumber: 14, optionPosition: null } })
  const withdrawn = base({ closed: { at, by: ana, how: 'withdrawn', answerNumber: null, optionPosition: null } })
  const removed = base({ kind: 'comment', number: 7, body: null, removed: { at, by: ana } })

  it('states each fact the entry itself shows', () => {
    expect(threadNote(answered, 'answered')).toBe('m5 is answered by m14.')
    expect(threadNote(withdrawn, 'withdrawn')).toBe('m5 is withdrawn.')
    expect(threadNote(removed, 'removed')).toBe('The text of m7 is removed.')
  })

  it('says nothing for a wrong kind, an open question, a missing entry, an entry that was not removed, or an unknown done', () => {
    expect(threadNote(base({ kind: 'comment', closed: null }), 'answered')).toBeNull()
    expect(threadNote(base(), 'answered')).toBeNull()
    expect(threadNote(base(), 'withdrawn')).toBeNull()
    expect(threadNote(withdrawn, 'answered')).toBeNull()
    expect(threadNote(answered, 'withdrawn')).toBeNull()
    expect(threadNote(null, 'answered')).toBeNull()
    expect(threadNote(base({ kind: 'comment' }), 'removed')).toBeNull()
    expect(threadNote(removed, 'archived')).toBeNull()
    expect(threadNote(removed, undefined)).toBeNull()
    expect(threadNote(removed, ['removed', 'removed'])).toBeNull()
    expect(threadNote(removed, 'Removed')).toBeNull()
  })

  it('does not say answered when the answer is not known', () => {
    expect(threadNote(base({ closed: { at, by: ana, how: 'answered', answerNumber: null, optionPosition: null } }), 'answered')).toBeNull()
  })
})

describe('addresseeOptions', () => {
  it('labels roles by name and people by name and handle, with agent and (you)', () => {
    const options = addresseeOptions({
      roles: [{ id: 'r1', key: 'qa', name: 'QA' }],
      people: [
        { ...ana, you: true },
        { ...bot, you: false },
      ],
    })
    expect(options.roles).toEqual([{ value: 'role:r1', label: 'QA' }])
    expect(options.people).toEqual([
      { value: 'user:u1', label: 'Ana Gomez (@ana) (you)' },
      { value: 'user:u2', label: 'Bot (@bot), agent' },
    ])
  })
})

describe('waitingLine', () => {
  const person: WaitingOn = { because: 'question', kind: 'question', entry: 5, target: { kind: 'user', id: 'u', displayName: 'Ana Gomez', handle: 'ana', userKind: 'human', inactive: false } }
  it('names a person and the question they are asked to answer', () => {
    expect(waitingLine(person, 'Refining')).toEqual({ who: { kind: 'user', name: 'Ana Gomez', handle: 'ana', agent: false }, lead: ' to answer ', entry: 5, after: '.' })
  })
  it('marks an agent', () => {
    const w: WaitingOn = { ...person, target: { kind: 'user', id: 'u', displayName: 'Bot', handle: 'bot', userKind: 'agent', inactive: false } }
    expect(waitingLine(w, 'Refining').who).toEqual({ kind: 'user', name: 'Bot', handle: 'bot', agent: true })
  })
  it('names a role asked a question', () => {
    const w: WaitingOn = { because: 'question', kind: 'question', entry: 7, target: { kind: 'role', id: 'r', key: 'qa', name: 'QA', inactive: false } }
    expect(waitingLine(w, 'Refining')).toEqual({ who: { kind: 'role', name: 'QA' }, lead: ' to answer ', entry: 7, after: '.' })
  })
  it("names the stage's role when no question is open, with no entry", () => {
    const w: WaitingOn = { because: 'stage', kind: null, entry: null, target: { kind: 'role', id: 'r', key: 'dev', name: 'Developer', inactive: false } }
    expect(waitingLine(w, 'In development')).toEqual({ who: { kind: 'role', name: 'Developer' }, lead: ', the role that acts in In development.', entry: null, after: '' })
  })
})

const q = (number: number) => ({ number, kind: 'question' as const })
const d = (number: number) => ({ number, kind: 'decision' as const })
const many = (n: number) => Array.from({ length: n }, (_, i) => q(i + 1))

/** `blockingSummary` takes the kinds of ALL the open holds; here they are those of the list given. */
const summary = (open: { count: number; capped: boolean }, list: { number: number; kind: 'question' | 'decision' }[]) =>
  blockingSummary(open, { questions: list.some((o) => o.kind === 'question'), decisions: list.some((o) => o.kind === 'decision') })

describe('blockingSummary', () => {
  it('names the kinds of all the open holds, not only of the rows shown: a Decision past the 20th makes it "picked" too', () => {
    const rows = many(20)
    expect(blockingSummary({ count: 21, capped: false }, { questions: true, decisions: true })).toContain('answered, picked or withdrawn')
    expect(blockingFacts({ items: rows, count: 21, countCapped: false, kinds: { questions: true, decisions: true } }, []).kinds).toEqual({ questions: true, decisions: true })
    // Without the kinds a caller has only the rows: theirs.
    expect(blockingFacts({ items: rows, count: 21, countCapped: false }, []).kinds).toEqual({ questions: true, decisions: false })
  })
  it('says nothing when nothing blocks', () => {
    expect(summary({ count: 0, capped: false }, [])).toBeNull()
  })
  it('counts the open items and names what ends them', () => {
    expect(summary({ count: 1, capped: false }, [q(5)])).toBe('Blocking: 1 open item stops Moving forward, Send for approval and Approve until it is answered or withdrawn.')
    expect(summary({ count: 3, capped: false }, [q(5), q(7), q(9)])).toBe('Blocking: 3 open items stop Moving forward, Send for approval and Approve until they are answered or withdrawn.')
    expect(summary({ count: 25, capped: false }, [q(1), d(2)])).toBe('Blocking: 25 open items stop Moving forward, Send for approval and Approve until they are answered, picked or withdrawn.')
    expect(summary({ count: 1, capped: false }, [d(9)])).toBe('Blocking: 1 open item stops Moving forward, Send for approval and Approve until it is picked or withdrawn.')
  })
  it('says more than 1,000 when the count is capped', () => {
    expect(summary({ count: 1000, capped: true }, [q(1)])).toBe('Blocking: more than 1,000 open items stop Moving forward, Send for approval and Approve until they are answered or withdrawn.')
  })
})

describe('holdsMoreLine', () => {
  it('is null when every hold is listed, and counts the rest otherwise', () => {
    expect(holdsMoreLine(3, { count: 3, capped: false })).toBeNull()
    expect(holdsMoreLine(20, { count: 20, capped: false })).toBeNull()
    expect(holdsMoreLine(20, { count: 25, capped: false })).toBe('and 5 more. The thread lists every entry.')
    expect(holdsMoreLine(20, { count: 3000, capped: false })).toBe('and 2,980 more. The thread lists every entry.')
    expect(holdsMoreLine(20, { count: 1000, capped: true })).toBe('and many more. The thread lists every entry.')
  })
})

describe('shortNumbers and blockingHint', () => {
  it('shortNumbers keeps the first numbers and counts the rest', () => {
    expect(shortNumbers([], 3)).toEqual({ shown: [], more: 0 })
    expect(shortNumbers([5], 3)).toEqual({ shown: [5], more: 0 })
    expect(shortNumbers([5, 7, 9], 3)).toEqual({ shown: [5, 7, 9], more: 0 })
    expect(shortNumbers([5, 7, 9, 11], 3)).toEqual({ shown: [5, 7, 9], more: 1 })
    expect(shortNumbers(many(2000).map((o) => o.number), 3).more).toBe(1997)
  })
  it('shortNumbersText is the board badge text', () => {
    expect(shortNumbersText([5, 7], 3)).toBe('m5, m7')
    expect(shortNumbersText(many(20).map((o) => o.number), 3)).toBe('m1, m2, m3 and 17 more')
  })
  const facts = (open: { number: number; kind: 'question' | 'decision' }[], count = open.length, capped = false) => blockingFacts({ items: open.slice(0, 20), count, countCapped: capped }, [])
  it('the hint says nothing when nothing blocks', () => {
    expect(blockingHint(facts([]))).toBeNull()
  })
  it('the hint is today\'s text for three numbers or fewer', () => {
    expect(blockingHint(facts([q(5)]))).toEqual({ lead: 'Blocked by ', numbers: [5], more: '', tail: ': see Waiting on.' })
    expect(blockingHint(facts([q(5), q(7), d(9)]))).toEqual({ lead: 'Blocked by ', numbers: [5, 7, 9], more: '', tail: ': see Waiting on.' })
  })
  it('the hint names three numbers and counts the rest, from the count of the holds, not from the list it was given', () => {
    expect(blockingHint(facts(many(20)))).toEqual({ lead: 'Blocked by ', numbers: [1, 2, 3], more: ' and 17 more', tail: ': see Waiting on.' })
    expect(blockingHint(facts(many(25)))?.more).toBe(' and 22 more')
    expect(blockingHint(facts(many(25), 3000))?.more).toBe(' and 2,997 more')
  })
  it('a capped count says "many more", the same word the sheet uses', () => {
    expect(blockingHint(facts(many(25), 1000, true))?.more).toBe(' and many more')
  })
  it('without the holds, the card\'s own list stands in cut to 20 and 1,000, so nothing larger is ever rendered', () => {
    const f = blockingFacts(null, many(3000))
    expect(f.numbers).toHaveLength(20)
    expect(f.kinds).toEqual({ questions: true, decisions: false })
    expect(f).toMatchObject({ count: 1000, capped: true })
    expect(blockingFacts(null, many(2))).toMatchObject({ count: 2, capped: false })
  })
})

describe('boardWaitingLine', () => {
  const q: WaitingOn = { because: 'question', kind: 'question', entry: 5, target: { kind: 'user', id: 'u', displayName: 'Ana Gomez', handle: 'ana', userKind: 'human', inactive: false } }
  const d: WaitingOn = { because: 'question', kind: 'decision', entry: 9, target: { kind: 'role', id: 'r', key: 'approver', name: 'Approver', inactive: false } }
  const stage: WaitingOn = { because: 'stage', kind: null, entry: null, target: { kind: 'role', id: 'r', key: 'dev', name: 'Developer', inactive: false } }
  const open = (questions: number, decisions = 0) => ({ questions, decisions })
  it('says nothing without an open question or Decision, even when the card waits on its stage role', () => {
    expect(boardWaitingLine(open(0), stage)).toBeNull()
    expect(boardWaitingLine(open(0), null)).toBeNull()
  })
  it('names the addressee of the oldest question, and counts them', () => {
    expect(boardWaitingLine(open(1), q)).toBe('1 open question, waiting on Ana Gomez')
    expect(boardWaitingLine(open(3), q)).toBe('3 open questions, waiting on Ana Gomez')
  })
  it('does not name the stage role when the open question has no addressee', () => {
    expect(boardWaitingLine(open(2), stage)).toBe('2 open questions')
  })
  it('counts questions and Decisions apart', () => {
    expect(boardWaitingLine(open(0, 1), d)).toBe('1 open Decision, waiting on Approver')
    expect(boardWaitingLine(open(0, 2), d)).toBe('2 open Decisions, waiting on Approver')
    expect(boardWaitingLine(open(1, 1), q)).toBe('1 open question · 1 open Decision, waiting on Ana Gomez')
    expect(boardWaitingLine(open(2, 3), stage)).toBe('2 open questions · 3 open Decisions')
  })
})

describe('Decisions', () => {
  const approver = role('Approver')
  const options = [
    { position: 1, label: 'Queue', tradeOff: 'Slower', recommended: true },
    { position: 2, label: 'Direct call', tradeOff: 'Coupled', recommended: false },
  ]
  const open = base({ kind: 'decision', number: 9, addressee: { kind: 'role', role: approver }, blocking: true, decision: { options } })
  const picked = base({ ...open, closed: { at, by: ana, how: 'picked', answerNumber: null, optionPosition: 2 } })
  const withdrawn = base({ ...open, closed: { at, by: ana, how: 'withdrawn', answerNumber: null, optionPosition: null } })

  it('decisionHeading names the role, or the person, or nobody', () => {
    expect(decisionHeading(open)).toBe('Decision for Approver')
    expect(decisionHeading({ addressee: { kind: 'user', user: ana } })).toBe('Decision for Ana Gomez')
    expect(decisionHeading({ addressee: null })).toBe('Decision')
  })

  it('decisionState: open (blocking or not), picked with the option and its label, withdrawn', () => {
    expect(decisionState(open)).toEqual({ open: true, blocking: true })
    expect(decisionState({ ...open, blocking: false })).toEqual({ open: true, blocking: false })
    expect(decisionState(picked)).toEqual({ open: false, how: 'picked', option: 2, label: 'Direct call', by: ana, at, wasBlocking: true })
    expect(decisionState(withdrawn)).toEqual({ open: false, how: 'withdrawn', by: ana, at, wasBlocking: true })
  })

  it('decisionState has no label once the options lost their text', () => {
    const gone = base({ ...picked, decision: { options: options.map((o) => ({ ...o, label: null, tradeOff: null })) } })
    expect(decisionState(gone)).toMatchObject({ how: 'picked', option: 2, label: null })
  })

  it('threadNote states a pick with its option and label, a withdrawal, and nothing the entry does not show', () => {
    expect(threadNote(picked, 'picked')).toBe('m9 is decided: option 2, Direct call.')
    expect(threadNote(withdrawn, 'withdrawn')).toBe('m9 is withdrawn.')
    expect(threadNote(open, 'picked')).toBeNull()
    expect(threadNote(withdrawn, 'picked')).toBeNull()
    expect(threadNote(picked, 'withdrawn')).toBeNull()
    expect(threadNote(base({ kind: 'question', number: 9, closed: { at, by: ana, how: 'withdrawn', answerNumber: null, optionPosition: null } }), 'picked')).toBeNull()
  })

  it('inboxNote says the same fact with the card, and nothing for anything else', () => {
    expect(inboxNote(picked, 12, 'Alpha <b>')).toBe('m9 on #12 in Alpha <b> is decided: option 2.')
    expect(inboxNote(open, 12, 'Alpha')).toBeNull()
    expect(inboxNote(withdrawn, 12, 'Alpha')).toBeNull()
    expect(inboxNote(null, 12, 'Alpha')).toBeNull()
    expect(inboxNote(base({ kind: 'question', number: 9, closed: { at, by: ana, how: 'answered', answerNumber: 10, optionPosition: null } }), 12, 'Alpha')).toBeNull()
    // A project the viewer cannot see has no name to read, so nothing is stated.
    expect(inboxNote(picked, 12, null)).toBeNull()
  })

  it('holdsText counts an option with a label, and no option once the text is removed', () => {
    expect(holdsText({ removed: null, body: null, handoff: null, decision: { options } })).toBe(true)
    expect(holdsText({ removed: null, body: 'context', handoff: null, decision: { options } })).toBe(true)
    expect(holdsText({ removed: { at, by: ana }, body: null, handoff: null, decision: { options } })).toBe(false)
    expect(holdsText({ removed: null, body: null, handoff: null, decision: { options: options.map((o) => ({ ...o, label: null, tradeOff: null })) } })).toBe(false)
  })
})

describe('waitingLine for a Decision and for a target that cannot answer', () => {
  const approver: WaitingOn = { because: 'question', kind: 'decision', entry: 9, target: { kind: 'role', id: 'r', key: 'approver', name: 'Approver', inactive: false } }
  it('asks the Approver to pick an option in the Decision', () => {
    expect(waitingLine(approver, 'Refining')).toEqual({ who: { kind: 'role', name: 'Approver' }, lead: ' to pick an option in ', entry: 9, after: '.' })
  })
  it('marks an archived role and a disabled person, and still names them', () => {
    const archived: WaitingOn = { ...approver, target: { kind: 'role', id: 'r', key: 'approver', name: 'Approver', inactive: true } }
    expect(waitingLine(archived, 'Refining').lead).toBe(' (archived role) to pick an option in ')
    const disabled: WaitingOn = { because: 'question', kind: 'question', entry: 5, target: { kind: 'user', id: 'u', displayName: 'Ana Gomez', handle: 'ana', userKind: 'human', inactive: true } }
    expect(waitingLine(disabled, 'Refining')).toEqual({ who: { kind: 'user', name: 'Ana Gomez', handle: 'ana', agent: false }, lead: ', who is disabled, to answer ', entry: 5, after: '.' })
  })
})
