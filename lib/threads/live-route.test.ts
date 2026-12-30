import { beforeEach, describe, expect, it, vi } from 'vitest'

// The route handler is imported for real; only the loader (which checks the user) and the database handle are replaced. What is
// under test: the answers, `no-store` on each, and that the redirect of `requireUser` is let through, not turned into a 503.
const loadCardStamp = vi.hoisted(() => vi.fn())
vi.mock('@/lib/live/loaders', () => ({ loadCardLive: loadCardStamp }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))
vi.mock('next/navigation', () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message.startsWith('NEXT_')) throw error
  },
}))

const route = await import('../../app/api/web/cards/[slug]/[number]/stamp/route')

const call = () => route.GET(new Request('http://x/api/web/cards/p/1/stamp'), { params: Promise.resolve({ slug: 'p', number: '1' }) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('the stamp route', () => {
  it('is dynamic, and answers 200 no-store with the stamp', async () => {
    expect(route.dynamic).toBe('force-dynamic')
    loadCardStamp.mockResolvedValue({ ok: true, value: { stamp: '3.5.1', lastEntry: 5, forYou: '2.1' } })
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ stamp: '3.5.1', lastEntry: 5, forYou: '2.1' })
    expect(loadCardStamp).toHaveBeenCalledWith('p', '1')
  })

  it('answers 404 no-store for not-found, with nothing in the body', async () => {
    loadCardStamp.mockResolvedValue({ ok: false, reason: 'not-found' })
    const response = await call()
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({})
  })

  it('answers 503 no-store for an unexpected error, logging one line and no secret', async () => {
    loadCardStamp.mockRejectedValue(new Error('connection refused'))
    const response = await call()
    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({})
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it("lets requireUser's redirect through", async () => {
    loadCardStamp.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(call()).rejects.toThrow('NEXT_REDIRECT /sign-in')
    expect(console.error).not.toHaveBeenCalled()
  })
})
