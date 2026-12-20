import { beforeEach, describe, expect, it, vi } from 'vitest'

// The card page's holds read is bounded at the source: the loader asks `openHolds` for at most `HOLDS_SHOWN` rows (the page never
// receives more, whatever the card has). The data function and the sign-in check are replaced; the loader is the real one.
const openHolds = vi.hoisted(() => vi.fn(async () => ({ ok: true, value: { items: [], count: 0, countCapped: false } })))
vi.mock('./data', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), openHolds }))
const requireUser = vi.hoisted(() => vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111', isOwner: true })))
vi.mock('@/lib/auth/dal', () => ({ requireUser }))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({ handle: 'db' }) }))
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const { loadOpenHolds } = await import('./loaders')
const { HOLDS_SHOWN } = await import('./limits')

beforeEach(() => {
  vi.clearAllMocks()
})

describe('loadOpenHolds', () => {
  it('asks for at most HOLDS_SHOWN (20) holds, for the signed-in user', async () => {
    await loadOpenHolds('p', 3)
    expect(openHolds).toHaveBeenCalledTimes(1)
    const call = openHolds.mock.calls[0] as unknown as unknown[]
    expect(call[3]).toBe(3)
    expect(call[4]).toEqual({ limit: HOLDS_SHOWN })
    expect(HOLDS_SHOWN).toBe(20)
  })
})
