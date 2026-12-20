import { describe, expect, it } from 'vitest'
import { doneNote, safeHref } from './card-page'
import type { StageChange } from './data'

const at = new Date('2026-11-30T14:05:00Z')
const row = (kind: StageChange['kind'], cardVersion: number, from: string | null, fromKey: string | null, to: string): StageChange => ({
  kind,
  fromStage: from,
  fromStageKey: fromKey,
  toStage: to,
  actor: 'Ana',
  actorKind: 'human',
  note: null,
  cardVersion,
  at,
})

describe('doneNote', () => {
  const base = { number: 7, version: 9, stage: { key: 'refining', name: 'Refining' }, blockedReason: null, archivedAt: null }

  it('says where a move ended, from the history row written at the card current version', () => {
    const card = {
      ...base,
      stage: { key: 'awaiting-approval', name: 'Awaiting approval' },
      history: [row('move', 9, 'Refining', 'refining', 'Awaiting approval')],
    }
    expect(doneNote(card, 'stage', '9')).toBe('Card #7 moved from Refining to Awaiting approval.')
  })

  it('mentions the approval being removed only when the card left an approved stage for Refining or Backlog', () => {
    const back = { ...base, history: [row('move', 9, 'Ready', 'ready', 'Refining')] }
    expect(doneNote(back, 'stage', '9')).toBe('Card #7 moved from Ready to Refining. Its approval was removed.')
    const fromAwaiting = { ...base, history: [row('move', 9, 'Awaiting approval', 'awaiting-approval', 'Refining')] }
    expect(doneNote(fromAwaiting, 'stage', '9')).not.toContain('approval was removed')
    const forward = { ...base, stage: { key: 'done', name: 'Done' }, history: [row('move', 9, 'QA on PRE', 'qa-on-pre', 'Done')] }
    expect(doneNote(forward, 'stage', '9')).not.toContain('approval was removed')
  })

  it('words an approval and a send back', () => {
    const approved = { ...base, stage: { key: 'ready', name: 'Ready' }, history: [row('approve', 9, 'Awaiting approval', 'awaiting-approval', 'Ready')] }
    expect(doneNote(approved, 'stage', '9')).toBe('Card #7 was approved and moved from Awaiting approval to Ready.')
    const sent = { ...base, history: [row('send_back', 9, 'Awaiting approval', 'awaiting-approval', 'Refining')] }
    expect(doneNote(sent, 'stage', '9')).toBe('Card #7 was sent back from Awaiting approval to Refining.')
  })

  it('says nothing when the history does not show a stage change at this version', () => {
    expect(doneNote({ ...base, history: [row('move', 8, 'Refining', 'refining', 'Awaiting approval')] }, 'stage', '9')).toBeNull()
    expect(doneNote({ ...base, history: [row('edit_return', 9, 'Ready', 'ready', 'Refining')] }, 'stage', '9')).toBeNull()
    expect(doneNote({ ...base, history: [] }, 'stage', '9')).toBeNull()
  })

  it('states block, unblock, archive and restore only when the card is in that state', () => {
    const none = { ...base, history: [] }
    expect(doneNote({ ...none, blockedReason: 'x' }, 'blocked', '9')).toBe('Card #7 is blocked.')
    expect(doneNote(none, 'blocked', '9')).toBeNull()
    expect(doneNote(none, 'unblocked', '9')).toBe('Card #7 is not blocked.')
    expect(doneNote({ ...none, blockedReason: 'x' }, 'unblocked', '9')).toBeNull()
    expect(doneNote({ ...none, archivedAt: at }, 'archived', '9')).toBe('Card #7 is archived.')
    expect(doneNote(none, 'archived', '9')).toBeNull()
    expect(doneNote(none, 'restored', '9')).toBe('Card #7 is on the board in Refining.')
    expect(doneNote({ ...none, archivedAt: at }, 'restored', '9')).toBeNull()
  })

  it('shows nothing for a tampered address', () => {
    const card = { ...base, blockedReason: 'x', history: [] }
    for (const v of ['8', '10', 'abc', '', '9.5', '99999999999999999999', undefined, ['9', '9']]) expect(doneNote(card, 'blocked', v), String(v)).toBeNull()
    for (const did of ['hack', '', undefined, ['blocked', 'blocked'], '__proto__', 'constructor']) expect(doneNote(card, did, '9'), String(did)).toBeNull()
    expect(doneNote(card, 'blocked', '9')).toBe('Card #7 is blocked.')
  })
})

describe('safeHref', () => {
  it('makes a link only of an http or https address', () => {
    expect(safeHref('https://example.com/pr/1')).toBe('https://example.com/pr/1')
    expect(safeHref('http://example.com')).toBe('http://example.com/')
  })

  it('is null for anything else', () => {
    const others = ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html,hi', 'ftp://x.test', 'file:///etc/passwd', 'feature/branch', 'not a url', '', '//example.com', 'vbscript:x']
    for (const v of others) expect(safeHref(v), v).toBeNull()
  })
})
