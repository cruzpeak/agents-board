import { describe, expect, it } from 'vitest'
import {
  allowedMoves,
  APPROVED_STAGES,
  isForward,
  isStageKey,
  missingHandoffFields,
  MOVE_RULES,
  moveRule,
  OPEN_ITEM_KINDS,
  STAGE_KEYS,
  waitingOn,
  waitsOnMe,
  type WaitingOn,
  type WaitingTarget,
} from './workflow'

const stages = STAGE_KEYS.map((key) => ({ key, name: key }))
const approved = (k: string) => (APPROVED_STAGES as readonly string[]).includes(k)

describe('the move table', () => {
  it('has a rule for each of the 64 pairs', () => {
    for (const from of STAGE_KEYS) for (const to of STAGE_KEYS) expect(MOVE_RULES[from][to]).toBeDefined()
  })

  it('pulls from Backlog into Refining under the limit and sends to approval only from Refining, with the checklist', () => {
    expect(MOVE_RULES.backlog.refining).toEqual({ kind: 'limit' })
    expect(MOVE_RULES.refining['awaiting-approval']).toEqual({ kind: 'checklist' })
  })

  it('reaches Ready only from the approved stages', () => {
    for (const from of STAGE_KEYS) {
      if (from === 'ready') continue
      const rule = MOVE_RULES[from].ready
      if (approved(from)) expect(rule).toEqual({ kind: 'free', clearsApproval: false })
      else expect(rule).toEqual({ kind: 'refused', why: 'ready-by-approval' })
    }
  })

  it('allows awaiting-approval only from Refining', () => {
    for (const from of STAGE_KEYS) {
      if (from === 'awaiting-approval' || from === 'refining') continue
      expect(MOVE_RULES[from]['awaiting-approval']).toEqual({ kind: 'refused', why: 'awaiting-from-refining' })
    }
  })

  it('lets approved stages move among themselves', () => {
    for (const a of APPROVED_STAGES) for (const b of APPROVED_STAGES) if (a !== b) expect(MOVE_RULES[a][b]).toEqual({ kind: 'free', clearsApproval: false })
  })

  it('lets any stage go back to Refining or Backlog, clearing the approval only when leaving an approved stage', () => {
    for (const from of STAGE_KEYS) {
      for (const to of ['refining', 'backlog'] as const) {
        if (from === to || (from === 'backlog' && to === 'refining')) continue
        expect(MOVE_RULES[from][to]).toEqual({ kind: 'free', clearsApproval: approved(from) })
      }
    }
  })

  it('refuses the rest, such as Backlog or Refining straight to development', () => {
    expect(MOVE_RULES.backlog['in-development']).toEqual({ kind: 'refused', why: 'other' })
    expect(MOVE_RULES.refining['in-development']).toEqual({ kind: 'refused', why: 'other' })
    expect(MOVE_RULES['awaiting-approval']['in-development']).toEqual({ kind: 'refused', why: 'other' })
  })

  it('has no rule for a key that is not one of the eight', () => {
    expect(moveRule('custom', 'backlog')).toBeNull()
    expect(moveRule('backlog', 'custom')).toBeNull()
    expect(isStageKey('custom')).toBe(false)
  })
})

describe('allowedMoves', () => {
  it('marks Backlog to Refining as depending on the limit', () => {
    expect(allowedMoves('backlog', stages)).toEqual([{ key: 'refining', name: 'refining', depends: 'limit' }])
  })

  it('marks Refining to Awaiting approval as depending on the checklist', () => {
    expect(allowedMoves('refining', stages)).toEqual([
      { key: 'backlog', name: 'backlog', depends: null },
      { key: 'awaiting-approval', name: 'awaiting-approval', depends: 'checklist' },
    ])
  })

  it('lists only the stages the project has, in the order given', () => {
    expect(allowedMoves('done', [stages[7]!, stages[3]!, { key: 'custom', name: 'Custom' }, stages[1]!]).map((o) => o.key)).toEqual(['ready', 'refining'])
  })

  it('gives nothing for a stage that is not one of the eight', () => {
    expect(allowedMoves('custom', stages)).toEqual([])
  })
})

describe('missingHandoffFields', () => {
  const full = { note: 'done', verified: 'tests', notVerified: 'staging', nextStep: 'review' }

  it('asks a person for nothing', () => {
    expect(missingHandoffFields('human', {})).toEqual([])
    expect(missingHandoffFields('human', { note: null })).toEqual([])
  })

  it('asks an agent for the summary, verified, not verified and the next step, in that order', () => {
    expect(missingHandoffFields('agent', {})).toEqual(['note', 'verified', 'notVerified', 'nextStep'])
    expect(missingHandoffFields('agent', full)).toEqual([])
    expect(missingHandoffFields('agent', { ...full, verified: null, nextStep: undefined })).toEqual(['verified', 'nextStep'])
  })

  it('counts a text of only white space as missing, and leaves "changes made" optional', () => {
    expect(missingHandoffFields('agent', { ...full, note: '  \n ' })).toEqual(['note'])
    expect(missingHandoffFields('agent', { ...full, changesMade: null } as never)).toEqual([])
  })
})

describe('invisible handoff text', () => {
  const full = { note: 'done', verified: 'tests', notVerified: 'staging', nextStep: 'review' }
  for (const [name, ch] of [['U+200B', '\u200B'], ['U+2060', '\u2060'], ['U+2800', '\u2800'], ['U+3164', '\u3164'], ['U+200E', '\u200E']] as const) {
    for (const field of ['note', 'verified', 'notVerified', 'nextStep'] as const) {
      it(`${name} alone in ${field} counts as missing for an agent and is ignored for a person`, () => {
        expect(missingHandoffFields('agent', { ...full, [field]: ` ${ch}${ch}` })).toEqual([field])
        expect(missingHandoffFields('human', { ...full, [field]: ch })).toEqual([])
      })
    }
  }
  it('a visible character among invisible ones is enough', () => {
    expect(missingHandoffFields('agent', { ...full, note: '\u200Bok\u2800' })).toEqual([])
  })
})

describe('isForward', () => {
  it('is true only for a strictly higher position', () => {
    expect(isForward(2, 3)).toBe(true)
    expect(isForward(2, 2)).toBe(false)
    expect(isForward(3, 2)).toBe(false)
    expect(isForward(0, 40)).toBe(true)
  })
})

describe('waitingOn', () => {
  const user: WaitingTarget = { kind: 'user', id: 'u1', displayName: 'Ana', handle: 'ana', userKind: 'human', inactive: false }
  const role = { id: 'r1', key: 'qa', name: 'QA' }

  it('is the addressee of the oldest open question when there is one', () => {
    expect(waitingOn({ number: 4, kind: 'question', target: user }, role, false)).toEqual({ because: 'question', kind: 'question', entry: 4, target: user })
    expect(waitingOn({ number: 5, kind: 'decision', target: user }, role, false)?.kind).toBe('decision')
  })

  it('is the acting role of the stage with no open question', () => {
    expect(waitingOn(null, role, false)).toEqual({ because: 'stage', kind: null, entry: null, target: { kind: 'role', ...role, inactive: false } })
  })

  it('falls back to the stage role when the open item has no addressee, and is null with neither', () => {
    expect(waitingOn({ number: 4, kind: 'question', target: null }, role, false)?.because).toBe('stage')
    expect(waitingOn(null, null, false)).toBeNull()
    expect(waitingOn({ number: 4, kind: 'question', target: null }, null, false)).toBeNull()
  })

  it('is null for an archived card', () => {
    expect(waitingOn({ number: 4, kind: 'question', target: user }, role, true)).toBeNull()
  })

  it('counts questions and Decisions as open items', () => {
    expect([...OPEN_ITEM_KINDS]).toEqual(['question', 'decision'])
  })
})

describe('waitsOnMe', () => {
  const me = 'user-me'
  const held = new Set(['role-qa'])
  const user = (id: string, inactive = false): WaitingOn => ({ because: 'question', kind: 'question', entry: 2, target: { kind: 'user', id, displayName: 'X', handle: 'x', userKind: 'agent', inactive } })
  const roleW = (id: string, over: Partial<WaitingOn> = {}, inactive = false): WaitingOn => ({ because: 'question', kind: 'question', entry: 2, target: { kind: 'role', id, key: 'qa', name: 'QA', inactive }, ...over })

  it.each([
    ['a user target that is me', user(me), true],
    ['a user target that is someone else', user('other'), false],
    ['an inactive user target that is me', user(me, true), false],
    ['a role target I hold', roleW('role-qa'), true],
    ['a role target I do not hold', roleW('role-dev'), false],
    ['an inactive role target I hold', roleW('role-qa', {}, true), false],
    ['a Decision to a role I hold', roleW('role-qa', { kind: 'decision' }), false],
    ['a Decision to me', { ...user(me), kind: 'decision' } as WaitingOn, false],
    ['the stage acting role I hold', roleW('role-qa', { because: 'stage', kind: null, entry: null }), true],
    ['nothing', null, false],
  ])('%s', (_name, w, expected) => {
    expect(waitsOnMe(w, me, held)).toBe(expected)
  })
})

describe('waitsOnMe: the inactive check on its own', () => {
  const held = new Set(['role-qa'])
  const target = (inactive: boolean): WaitingOn => ({ because: 'question', kind: 'question', entry: 2, target: { kind: 'role', id: 'role-qa', key: 'qa', name: 'QA', inactive } })
  it('does not wait when the addressed role id is held but the target is inactive', () => {
    expect(waitsOnMe(target(true), 'user-me', held)).toBe(false)
  })
  it('waits when the same role id is held and the target is active', () => {
    expect(waitsOnMe(target(false), 'user-me', held)).toBe(true)
  })
})
