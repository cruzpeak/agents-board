import { beforeEach, describe, expect, it, vi } from 'vitest'

// The pattern of lib/notifications/auth.test.ts for the combined poll loaders (task A9b): every function exported by loaders.ts asks who is
// signed in before it touches the data, and stops when that check redirects. The entry points are discovered, not named. Both data
// modules are replaced by mocks (every function of them), and "touches the data" means any of them was called.
const data = vi.hoisted(() => ({ calls: [] as unknown[][] }))
const replaceData = async (importOriginal: () => Promise<Record<string, unknown>>) => {
  const real = await importOriginal()
  return Object.fromEntries(
    Object.entries(real).map(([name, value]) => [
      name,
      typeof value === 'function'
        ? vi.fn(async (...args: unknown[]) => {
            data.calls.push(args)
            return { ok: true, value: { stamp: 's', lastEntry: 1 }, stamp: 's', count: 0, capped: false }
          })
        : value,
    ]),
  )
}
vi.mock('@/lib/threads/data', async (importOriginal) => replaceData(importOriginal as never))
vi.mock('@/lib/notifications/data', async (importOriginal) => replaceData(importOriginal as never))
const requireUser = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/dal', () => ({ requireUser }))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({ handle: 'db' }) }))
const readTimeout = vi.hoisted(() => vi.fn(async (db: unknown, _ms: number, run: (db: unknown) => Promise<unknown>) => run(db)))
vi.mock('@/lib/db/read-timeout', () => ({ withReadTimeout: readTimeout }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))
// The two header loaders of the render are the feature loaders' own (their auth test covers them); here they are plain values.
const counts = vi.hoisted(() => ({ inbox: vi.fn(async () => ({ count: 0, capped: false })), decisions: vi.fn(async () => 0) }))
vi.mock('@/lib/notifications/loaders', () => ({ loadInboxCount: counts.inbox }))
vi.mock('@/lib/threads/loaders', () => ({ loadDecisionCount: counts.decisions }))
vi.mock('next/navigation', () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message.startsWith('NEXT_')) throw error
  },
}))
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const loaders = await import('./loaders')

const NO_PARAMETERS = ['loadForYou', 'loadDecisionsLive', 'loadInboxLive']

type Entry = { name: string; run: () => Promise<unknown> }
const entries: Entry[] = Object.entries(loaders as Record<string, unknown>)
  .filter((e): e is [string, (...args: unknown[]) => Promise<unknown>] => typeof e[1] === 'function')
  .map(([name, fn]) => ({
    name,
    run: () => {
      if (fn.length === 0 && !NO_PARAMETERS.includes(name)) throw new Error(`${name} declares no parameters: give it plain ones so the test can call it`)
      return fn(...Array.from({ length: fn.length }, (_, i) => (i === 0 ? 'p' : 3)))
    },
  }))

const me = { id: '11111111-1111-4111-8111-111111111111', isOwner: true }

beforeEach(() => {
  vi.clearAllMocks()
  data.calls.length = 0
})

describe('the entry points', () => {
  it('are found, and none is skipped by accident', () => {
    expect(entries.map((e) => e.name)).toEqual(expect.arrayContaining(['loadForYou', 'loadProjectLive', 'loadDecisionsLive', 'loadInboxLive', 'loadCardLive']))
  })
})

describe('what one poll reads', () => {
  it.each(['loadProjectLive', 'loadDecisionsLive', 'loadInboxLive', 'loadCardLive'])('%s opens ONE read-only transaction with the 2 s bound, and reads the stamp and each count once', async (name) => {
    requireUser.mockResolvedValue(me)
    const entry = entries.find((e) => e.name === name)!
    await entry.run()
    expect(readTimeout).toHaveBeenCalledTimes(1)
    expect(readTimeout.mock.calls[0]![1]).toBe(2000)
    // The stamp, the Inbox count and the Decisions count: three data calls, every one with the same user and the transaction's handle.
    expect(data.calls).toHaveLength(3)
    for (const call of data.calls) {
      expect(call[0]).toEqual({ handle: 'db' })
      expect(call[1]).toBe(me)
    }
  })
})

describe.each(entries.map((e) => [e.name, e] as const))('%s', (_name, entry) => {
  it('stops at the sign-in check: when it redirects, no data function is called', async () => {
    requireUser.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(entry.run()).rejects.toThrow('NEXT_REDIRECT /sign-in')
    expect(requireUser).toHaveBeenCalledTimes(1)
    expect(data.calls).toHaveLength(0)
    expect(readTimeout).not.toHaveBeenCalled()
  })

  it('asks who is signed in once', async () => {
    requireUser.mockResolvedValue(me)
    await entry.run().catch(() => {})
    expect(requireUser).toHaveBeenCalledTimes(1)
  })
})

describe('loadForYou (the counts of a page\'s own render)', () => {
  it('is the two counts as one string', async () => {
    requireUser.mockResolvedValue(me)
    counts.inbox.mockResolvedValueOnce({ count: 4, capped: true })
    counts.decisions.mockResolvedValueOnce(2)
    await expect(loaders.loadForYou()).resolves.toBe('4+.2')
  })

  it('is null, not 0.0, when either count cannot be read (the page then has no baseline for them)', async () => {
    requireUser.mockResolvedValue(me)
    counts.inbox.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    await expect(loaders.loadForYou()).resolves.toBeNull()
    counts.decisions.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    await expect(loaders.loadForYou()).resolves.toBeNull()
  })

  it('lets a redirect through', async () => {
    requireUser.mockResolvedValue(me)
    counts.inbox.mockRejectedValueOnce(new Error('NEXT_REDIRECT /sign-in'))
    await expect(loaders.loadForYou()).rejects.toThrow('NEXT_REDIRECT /sign-in')
  })
})
