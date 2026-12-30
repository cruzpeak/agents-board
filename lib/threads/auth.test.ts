import { beforeEach, describe, expect, it, vi } from 'vitest'

// Only the sign-in check, the database handle and the data functions are replaced: the loaders are the real ones. Every entry
// point of the thread screens must ask who is signed in before it touches the data, and must stop when that check redirects.
//
// The entry points are not named here: the test takes every function exported by loaders.ts, so a new one without the sign-in
// check fails this test without anyone remembering to add it. The writing commands and the server actions of the thread are in
// `modules` too: an action reaches the data only through a command, so it must stop at the same check. Every function of data.ts is
// replaced by one mock, and "touches the data" means any of them was called.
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
// The timeout wrapper only opens a transaction around the read: here it hands the read the handle it was given, and records the bound.
const readTimeout = vi.hoisted(() => vi.fn(async (db: unknown, _ms: number, run: (db: unknown) => Promise<unknown>) => run(db)))
vi.mock('@/lib/db/read-timeout', () => ({ withReadTimeout: readTimeout }))
// The actions rethrow a redirect (what `requireUser` does when nobody is signed in) and never turn it into a form message.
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
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('react',async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const modules = {
  loaders: await import('./loaders'),
  commands: await import('./commands'),
  actions: await import('./actions'),
}

const NO_PARAMETERS = ['loaders.loadOpenDecisions', 'loaders.loadDecisionCount', 'loaders.loadDecisionCountOrZero', 'loaders.loadDecisionsStamp']

type Entry = { name: string; run: () => Promise<unknown> }
const entries: Entry[] = Object.entries(modules).flatMap(([file, mod]) =>
  Object.entries(mod as Record<string, unknown>)
    .filter((e): e is [string, (...args: unknown[]) => Promise<unknown>] => typeof e[1] === 'function')
    .map(([name, fn]) => ({
      name: `${file}.${name}`,
      // A loader takes (slug, ...numbers and input); `length` is the number of declared parameters, so the arguments can be built
      // for any new entry point. A parameter with a default or a rest parameter is not counted, so refuse it loudly.
      run: () => {
        const n = fn.length
        // The Decisions loaders are about the signed-in user alone: they take no slug and no number.
        if (n === 0 && !NO_PARAMETERS.includes(`${file}.${name}`)) throw new Error(`${file}.${name} declares no parameters: give it plain ones so the test can call it`)
        const args: unknown[] = ['p', ...Array.from({ length: n - 1 }, () => 3)]
        // A server action ends with its form data: an empty one, so it reaches its command like a post with nothing in it.
        if (file === 'actions') args[n - 1] = new FormData()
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
  it('are found, and none is skipped by accident', () => {
    // A floor, not a list: it fails if the discovery above stops finding things.
    const names = entries.map((e) => e.name)
    expect(names).toContain('loaders.loadThreadPage')
    expect(names).toEqual(expect.arrayContaining(['loaders.loadAddressees', 'loaders.loadThreadEntry', 'loaders.loadOpenDecisions', 'loaders.loadDecisionCount', 'commands.submitComment', 'commands.submitQuestion', 'commands.submitAnswer', 'commands.submitWithdraw', 'commands.submitRemoveText', 'commands.submitDecision', 'commands.submitPick', 'commands.submitWithdrawDecision']))
    expect(names).toEqual(expect.arrayContaining(['actions.postToThreadAction', 'actions.answerQuestionAction', 'actions.withdrawQuestionAction', 'actions.removeEntryTextAction', 'actions.askDecisionAction', 'actions.pickOptionAction', 'actions.withdrawDecisionAction', 'actions.pickFromInboxAction']))
  })
})

describe('the bounds of the reads (task A9b)', () => {
  it("the Decisions count and every stamp loader run inside the timeout wrapper with the 2 s bound", async () => {
    requireUser.mockResolvedValue(me)
    for (const run of [
      () => modules.loaders.loadDecisionCount(),
      () => modules.loaders.loadCardStamp('p', 1),
      () => modules.loaders.loadProjectStamp('p'),
      () => modules.loaders.loadDecisionsStamp(),
    ]) {
      readTimeout.mockClear()
      await run()
      expect(readTimeout).toHaveBeenCalledTimes(1)
      expect(readTimeout.mock.calls[0]![1]).toBe(2000)
    }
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
