import { describe, expect, it } from 'vitest'
import { goneCandidate, limitState, showsReadiness, targetFor } from './board'
import type { BoardCard, BoardStage } from './data'

const card = (number: number): BoardCard => ({
  number,
  title: `Card ${number}`,
  type: 'feature',
  priority: null,
  blocked: false,
  blockedReason: null,
  touchesUi: false,
  securityRelevant: false,
  version: 1,
  criteriaCount: 0,
  readyDone: 0,
  readyTotal: 7,
  waitingOn: null,
  openQuestions: 0,
  openDecisions: 0,
  blockingOpen: [],
})
const stage = (key: string, name: string, cards: BoardCard[]): BoardStage => ({ id: key, key, name, position: 0, wipLimit: null, cards })
const stages = [stage('backlog', 'Backlog', [card(1)]), stage('refining', 'Refining', [card(2), card(3)])]

describe('limitState', () => {
  it('compares a count with the limit', () => {
    expect(limitState(5, null)).toBe('none')
    expect(limitState(2, 3)).toBe('under')
    expect(limitState(3, 3)).toBe('at')
    expect(limitState(4, 3)).toBe('over')
    expect(limitState(0, 1)).toBe('under')
  })
})

describe('showsReadiness', () => {
  it('is true for Backlog and Refining only', () => {
    expect(['backlog', 'refining'].every(showsReadiness)).toBe(true)
    expect(['awaiting-approval', 'ready', 'in-development', 'in-review', 'qa-on-pre', 'done', 'custom'].some(showsReadiness)).toBe(false)
  })
})

describe('targetFor', () => {
  it('says where the card is, as a neutral statement', () => {
    expect(targetFor(stages, '2')).toEqual({ number: 2, stageKey: 'refining', stageName: 'Refining', message: 'Card #2 is in Refining.' })
    expect(targetFor(stages, '1')?.message).toBe('Card #1 is in Backlog.')
  })

  it('shows nothing for a card that is not on the board or for anything that is not a plain number', () => {
    for (const raw of [undefined, '', '0', '-1', '9', '1.5', '1e1', '1 ', ' 1', '01x', ['1', '2'], 'refining', '99999999999', null]) {
      expect(targetFor(stages, raw), String(raw)).toBeNull()
    }
  })

  it('shows nothing for a board with no stages', () => {
    expect(targetFor([], '1')).toBeNull()
  })
})

describe('goneCandidate', () => {
  it('names a number only when it is not on the board (the page then asks whether it is archived)', () => {
    expect(goneCandidate(stages, '9')).toBe(9)
    expect(goneCandidate(stages, '1')).toBeNull()
    expect(goneCandidate(stages, '3')).toBeNull()
  })

  it('shows nothing for anything that is not a plain number', () => {
    for (const raw of [undefined, '', '0', '-1', '1.5', 'abc', ['9'], null]) expect(goneCandidate(stages, raw), String(raw)).toBeNull()
  })
})
