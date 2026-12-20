import { beforeEach, describe, expect, it, vi } from 'vitest'

// Only the sign-in check, the database handle and the data functions are replaced: the actions, the
// commands and the loaders are the real ones. Every entry point of the card screens must ask who is
// signed in before it touches the data, and must stop when that check redirects.
//
// The entry points are not named here: the test takes every function exported by loaders.ts, commands.ts and
// actions.ts, so a new one without the sign-in check fails this test without anyone remembering to add it.
// Every function of data.ts is replaced by one mock, and "touches the data" means any of them was called.
const data = vi.hoisted(() => ({ calls: [] as unknown[][] }))
vi.mock('./data', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(real).map(([name, value]) => [
      name,
      typeof value === 'function'
        ? vi.fn(async (...args: unknown[]) => {
            data.calls.push(args)
            return { ok: false, reason: 'forbidden' }
          })
        : value,
    ]),
  )
})
const requireUser = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/dal', () => ({ requireUser }))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({ handle: 'db' }) }))
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`)
  },
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message.startsWith('NEXT_')) throw error
  },
}))
vi.mock('@/lib/db/connection', () => ({ describeDbError: () => 'redacted', secretsFromUrl: () => [] }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))

const modules = {
  loaders: await import('./loaders'),
  commands: await import('./commands'),
  actions: await import('./actions'),
}

/**
 * A value that serves as the form data and as the previous state of an action, whatever position the function
 * takes it in: it is a FormData (so `.get` works) and carries the empty form state's keys.
 */
const formLike = () => Object.assign(new FormData(), { values: {}, fields: {} })

type Entry = { name: string; run: () => Promise<unknown> }
const entries: Entry[] = Object.entries(modules).flatMap(([file, mod]) =>
  Object.entries(mod)
    .filter((e): e is [string, (...args: unknown[]) => Promise<unknown>] => typeof e[1] === 'function')
    .map(([name, fn]) => ({
      name: `${file}.${name}`,
      // A server action takes (slug, ...bound numbers, previous, formData); a loader or command takes (slug, ...numbers and input).
      // `length` is the number of declared parameters, so the arguments can be built for any new entry point.
      run: () => {
        const n = fn.length
        // `length` ignores parameters with a default and rest parameters: an entry point written that way would get too few
        // arguments and could fail for the wrong reason, so refuse it loudly.
        if (n === 0) throw new Error(`${file}.${name} declares no parameters: give it plain ones so the test can call it`)
        const args: unknown[] = ['p']
        for (let i = 1; i < n; i++) args.push(file === 'actions' && i >= n - 2 ? formLike() : 3)
        return fn(...args)
      },
    })),
)

const me = { id: '11111111-1111-4111-8111-111111111111', isOwner: true }

beforeEach(() => {
  vi.clearAllMocks()
  data.calls.length = 0
})

describe('the entry points', () => {
  it('are found in all three files, and none is skipped by accident', () => {
    // A floor, not a list: it fails if the discovery above stops finding things.
    expect(entries.length).toBeGreaterThanOrEqual(14)
    for (const file of Object.keys(modules)) expect(entries.some((e) => e.name.startsWith(`${file}.`)), file).toBe(true)
    expect(entries.map((e) => e.name)).toContain('loaders.loadCardArchived')
  })
})

describe.each(entries.map((e) => [e.name, e] as const))('%s', (_name, entry) => {
  it('stops at the sign-in check: when it redirects, no data function is called', async () => {
    requireUser.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(entry.run()).rejects.toThrow('NEXT_REDIRECT /sign-in')
    expect(requireUser).toHaveBeenCalledTimes(1)
    expect(data.calls).toHaveLength(0)
  })

  it('asks who is signed in and hands that user, not anyone else, to the data function', async () => {
    requireUser.mockResolvedValue(me)
    await entry.run().catch(() => {})
    expect(requireUser).toHaveBeenCalledTimes(1)
    expect(data.calls.length).toBeGreaterThanOrEqual(1)
    for (const call of data.calls) expect(call[1]).toBe(me)
  })
})
