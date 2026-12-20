import { describe, expect, it } from 'vitest'
import { canRemoveEntryText } from './data'

describe('canRemoveEntryText', () => {
  it('is the owner and nobody else', () => {
    expect(canRemoveEntryText({ isOwner: true })).toBe(true)
    expect(canRemoveEntryText({ isOwner: false })).toBe(false)
  })
})
