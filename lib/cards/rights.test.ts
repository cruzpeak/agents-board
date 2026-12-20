import { describe, expect, it } from 'vitest'
import { canApproveCards, canArchiveCards, canWriteCards } from './rights'

const owner = { isOwner: true, kind: 'human' as const }
const person = { isOwner: false, kind: 'human' as const }
const agent = { isOwner: false, kind: 'agent' as const }

describe('canWriteCards', () => {
  it('allows the owner and an agent, never another person', () => {
    expect(canWriteCards(owner)).toBe(true)
    expect(canWriteCards(agent)).toBe(true)
    expect(canWriteCards(person)).toBe(false)
  })
})

describe('canArchiveCards', () => {
  it('is the owner only', () => {
    expect(canArchiveCards(owner)).toBe(true)
    expect(canArchiveCards(person)).toBe(false)
    expect(canArchiveCards(agent)).toBe(false)
  })
})

describe('canApproveCards', () => {
  it('needs a person who may write and holds Approver', () => {
    expect(canApproveCards({ ...owner, isApprover: true })).toBe(true)
    expect(canApproveCards({ ...owner, isApprover: false })).toBe(false)
    expect(canApproveCards({ ...person, isApprover: true })).toBe(false)
    expect(canApproveCards({ ...agent, isApprover: true })).toBe(false)
  })
})
