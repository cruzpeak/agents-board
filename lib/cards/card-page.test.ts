import { describe, expect, it } from 'vitest'
import { approverName, editMode, formatWhen, priorityWord, removedNote, returnedNote, savedNote } from './card-page'

const at = new Date('2026-11-30T14:05:00Z')
const change = (kind: 'create' | 'move' | 'approve' | 'send_back' | 'edit_return', cardVersion: number, fromStage: string | null = 'Ready', actor = 'Ana', fromStageKey: string | null = fromStage === 'Ready' ? 'ready' : null) => ({
  kind,
  fromStage,
  fromStageKey,
  toStage: 'Refining',
  actor,
  actorKind: 'human' as const,
  note: null,
  cardVersion,
  at,
})

describe('priorityWord', () => {
  it('says the priority in words, and says when there is none', () => {
    expect(priorityWord('high')).toBe('High')
    expect(priorityWord(null)).toBe('No priority')
  })
})

describe('formatWhen', () => {
  it('prints the same thing everywhere: UTC, no locale of the machine', () => {
    expect(formatWhen(at)).toBe('30 Nov 2026, 14:05 UTC')
  })
})

describe('approverName', () => {
  it('is the actor of the latest approval, and null when the card is not approved', () => {
    const history = [change('approve', 3, 'Awaiting approval', 'Ana'), change('edit_return', 4), change('approve', 6, 'Awaiting approval', 'Bo')]
    expect(approverName({ approvedByUserId: 'u', history })).toBe('Bo')
    expect(approverName({ approvedByUserId: null, history })).toBeNull()
    expect(approverName({ approvedByUserId: 'u', history: [] })).toBeNull()
  })
})

describe('savedNote', () => {
  const card = { number: 7, version: 5 }
  it('states a fact only when the address names the version the card is at', () => {
    expect(savedNote(card, '5')).toBe('Card #7 is at version 5.')
    expect(savedNote(card, '4')).toBeNull()
    expect(savedNote(card, '6')).toBeNull()
  })
  it('ignores anything that is not a plain number', () => {
    for (const raw of [undefined, '', '5x', '-5', '5.0', ['5', '5'], '5 ', '0x5', '１']) expect(savedNote(card, raw), String(raw)).toBeNull()
  })
})

describe('removedNote', () => {
  const card = { criteria: [{ number: 1, text: 'a', position: 0 }, { number: 3, text: 'c', position: 1 }] }
  it('says a criterion is not on the card only when it is not', () => {
    expect(removedNote(card, '2')?.message).toBe('AC2 is not on this card.')
    expect(removedNote(card, '1')).toBeNull()
    expect(removedNote(card, '3')).toBeNull()
  })
  it('ignores anything that is not a plain number', () => {
    for (const raw of [undefined, 'x', '', ['2'], '2e1', '-2']) expect(removedNote(card, raw), String(raw)).toBeNull()
  })
})

describe('returnedNote', () => {
  const refining = { key: 'refining', name: 'Refining' }
  it('reads the last history row: a return written at the current version', () => {
    expect(returnedNote({ version: 4, stage: refining, history: [change('create', 1, null), change('edit_return', 4)] })).toBe(
      'The last change sent this card back to Refining from Ready and removed its approval.',
    )
  })
  it('does not claim an approval was removed when the card came from Awaiting approval, which has none', () => {
    expect(
      returnedNote({ version: 4, stage: refining, history: [change('edit_return', 4, 'Awaiting approval', 'Ana', 'awaiting-approval')] }),
    ).toBe('The last change sent this card back to Refining from Awaiting approval because the checklist was no longer complete.')
  })
  it('says nothing when the return is older than the card, or the card has moved on', () => {
    expect(returnedNote({ version: 5, stage: refining, history: [change('edit_return', 4)] })).toBeNull()
    expect(returnedNote({ version: 4, stage: { key: 'ready', name: 'Ready' }, history: [change('edit_return', 4)] })).toBeNull()
    expect(returnedNote({ version: 4, stage: refining, history: [change('send_back', 4)] })).toBeNull()
    expect(returnedNote({ version: 1, stage: refining, history: [] })).toBeNull()
  })
})

describe('editMode', () => {
  it('follows the freeze rule', () => {
    expect(editMode('backlog')).toBe('free')
    expect(editMode('refining')).toBe('free')
    expect(editMode('awaiting-approval')).toBe('may-return')
    for (const key of ['ready', 'in-development', 'in-review', 'qa-on-pre', 'done']) expect(editMode(key), key).toBe('confirm')
  })
})
