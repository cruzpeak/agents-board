import { beforeEach, describe, expect, it, vi } from 'vitest'

// The four stamp routes are imported for real; only the loaders (which check the user) and the database handle are replaced.
// What is under test: the answers (exact keys), one 404 body and header set for every miss, a 503 with one redacted line for an error
// and for a cancelled statement, the redirect of `requireUser` let through, `no-store` on everything, `GET` as the only method.
const loaders = vi.hoisted(() => ({ loadProjectLive: vi.fn(), loadDecisionsLive: vi.fn(), loadInboxLive: vi.fn(), loadCardLive: vi.fn() }))
vi.mock('@/lib/live/loaders', () => loaders)
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))
vi.mock('next/navigation', () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message.startsWith('NEXT_')) throw error
  },
}))

const modules = {
  project: await import('../../app/api/web/projects/[slug]/stamp/route'),
  decisions: await import('../../app/api/web/decisions/stamp/route'),
  inbox: await import('../../app/api/web/inbox/stamp/route'),
  card: await import('../../app/api/web/cards/[slug]/[number]/stamp/route'),
}

type Case = { name: keyof typeof modules; loader: ReturnType<typeof vi.fn>; keys: string[]; call: () => Promise<Response> }
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as never
const cases: Case[] = [
  { name: 'project', loader: loaders.loadProjectLive, keys: ['forYou', 'stamp'], call: () => modules.project.GET(new Request('http://x/api/web/projects/p/stamp'), ctx({ slug: 'p' })) },
  { name: 'decisions', loader: loaders.loadDecisionsLive, keys: ['forYou', 'stamp'], call: () => modules.decisions.GET() },
  { name: 'inbox', loader: loaders.loadInboxLive, keys: ['forYou', 'stamp'], call: () => modules.inbox.GET() },
  { name: 'card', loader: loaders.loadCardLive, keys: ['forYou', 'lastEntry', 'stamp'], call: () => modules.card.GET(new Request('http://x/api/web/cards/p/1/stamp'), ctx({ slug: 'p', number: '1' })) },
]

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe.each(cases)('the $name stamp route', ({ name, loader, keys, call }) => {
  it('is dynamic and exports only GET', () => {
    const mod = modules[name] as Record<string, unknown>
    expect(mod.dynamic).toBe('force-dynamic')
    expect(Object.keys(mod).sort()).toEqual(['GET', 'dynamic'])
  })

  it('answers 200 no-store with exactly the documented keys', async () => {
    const value = { stamp: '0123abcd.45', forYou: '2.1', ...(name === 'card' ? { lastEntry: 5 } : {}) }
    loader.mockResolvedValue({ ok: true, value })
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = (await response.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(keys)
    expect(String(body.stamp)).toMatch(/^[0-9a-f.]+$/)
    expect(String(body.forYou)).toMatch(/^\d+\+?\.\d+$/)
  })

  it('answers 404 {} no-store for a miss, with the same bytes and headers whatever the reason', async () => {
    const seen: { body: string; headers: [string, string][]; status: number }[] = []
    for (const reason of ['not-found', 'invisible', 'archived', 'malformed', 'disabled']) {
      loader.mockResolvedValue({ ok: false, reason })
      const response = await call()
      seen.push({ status: response.status, body: await response.text(), headers: [...response.headers.entries()].sort() })
    }
    expect(seen[0]!.status).toBe(404)
    expect(seen[0]!.body).toBe('{}')
    expect(seen[0]!.headers).toContainEqual(['cache-control', 'no-store'])
    for (const s of seen) expect(s).toEqual(seen[0])
  })

  it('answers 503 {} no-store for an error, logging one redacted line', async () => {
    loader.mockRejectedValue(new Error('connection refused to postgres://user:secret@host/db'))
    const response = await call()
    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({})
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(String((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0])).not.toContain('secret')
  })

  it('answers 503 for a statement the database cancelled at the bound (57014)', async () => {
    loader.mockRejectedValue(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))
    const response = await call()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({})
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it("lets requireUser's redirect through, as a rejection (a 307 for the framework), and logs nothing", async () => {
    loader.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(call()).rejects.toThrow('NEXT_REDIRECT /sign-in')
    expect(console.error).not.toHaveBeenCalled()
  })
})
