import { describe, expect, it } from 'vitest'
import type { TokenSummary } from './data'
import { tokensByMember } from './view'

const base: TokenSummary = {
  tokenId: 't1',
  memberId: 'm1',
  userId: 'u1',
  handle: 'bot',
  displayName: 'Bot',
  label: 'bot box',
  prefix: 'aoa_AbCdEfGh',
  createdAt: new Date('2026-12-10T14:03:00Z'),
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
  active: true,
}
const now = new Date('2026-12-11T00:00:00Z')

describe('tokensByMember', () => {
  it('groups by membership, drops revoked tokens and passes only what the screen shows', () => {
    const grouped = tokensByMember(
      [
        base,
        { ...base, tokenId: 't2', memberId: 'm2', lastUsedAt: new Date('2026-12-10T15:00:00Z') },
        { ...base, tokenId: 't3', revokedAt: new Date('2026-12-10T16:00:00Z'), active: false },
        { ...base, tokenId: 't4' },
      ],
      now,
    )
    expect(Object.keys(grouped).sort()).toEqual(['m1', 'm2'])
    expect(grouped.m1?.map((t) => t.tokenId)).toEqual(['t1', 't4'])
    expect(grouped.m2?.[0]).toEqual({
      tokenId: 't2',
      label: 'bot box',
      prefix: 'aoa_AbCdEfGh',
      created: '10 Dec 2026, 14:03 UTC',
      lastUsed: '10 Dec 2026, 15:00 UTC',
      expired: false,
    })
    expect(grouped.m1?.[0]?.lastUsed).toBeNull()
    expect(JSON.stringify(grouped).includes('u1')).toBe(false)
  })

  it('marks an expired token (it still counts, so it is still listed) and not one that expires later', () => {
    const grouped = tokensByMember(
      [
        { ...base, tokenId: 'old', expiresAt: new Date('2026-12-10T00:00:00Z'), active: false },
        { ...base, tokenId: 'new', expiresAt: new Date('2026-12-12T00:00:00Z') },
      ],
      now,
    )
    expect(grouped.m1?.map((t) => [t.tokenId, t.expired])).toEqual([['old', true], ['new', false]])
  })
})
