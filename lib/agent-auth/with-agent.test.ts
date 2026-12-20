import { beforeEach, describe, expect, it, vi } from 'vitest'
import { unauthorizedResponse, unavailableResponse } from './responses'
import type { AgentContext } from './authenticate'

const authenticateAgent = vi.fn()
vi.mock('./authenticate', () => ({ authenticateAgent: (request: Request) => authenticateAgent(request) }))

const { isAgentRoute, withAgent } = await import('./with-agent')

const context: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}

beforeEach(() => authenticateAgent.mockReset())

describe('withAgent', () => {
  it('authenticates first and calls the handler only with the context', async () => {
    authenticateAgent.mockResolvedValue({ ok: true, context })
    const handler = vi.fn(async () => new Response('hello'))
    const route = withAgent(handler)
    const request = new Request('http://x/api/v1/y')
    const params = Promise.resolve({})
    const res = await route(request, { params })
    expect(await res.text()).toBe('hello')
    expect(authenticateAgent).toHaveBeenCalledWith(request)
    expect(handler).toHaveBeenCalledWith(request, context, { params })
  })

  it('answers the 401 itself and never calls the handler when authentication fails', async () => {
    authenticateAgent.mockResolvedValue({ ok: false, response: unauthorizedResponse() })
    const handler = vi.fn(async () => new Response('secret'))
    const res = await withAgent(handler)(new Request('http://x/api/v1/y'), { params: Promise.resolve({}) })
    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('secret')
    expect(handler).not.toHaveBeenCalled()
  })

  it('answers the 503 itself and never calls the handler when the database is down', async () => {
    authenticateAgent.mockResolvedValue({ ok: false, response: unavailableResponse() })
    const handler = vi.fn(async () => new Response('secret'))
    const res = await withAgent(handler)(new Request('http://x/api/v1/y'), { params: Promise.resolve({}) })
    expect(res.status).toBe(503)
    expect(handler).not.toHaveBeenCalled()
  })

  it('recognises what it returns, and only that', () => {
    expect(isAgentRoute(withAgent(async () => new Response('x')))).toBe(true)
    expect(isAgentRoute(async () => new Response('x'))).toBe(false)
  })

  it('cannot be forged: a hand-set symbol, brand property or copy is not an agent route', () => {
    const real = withAgent(async () => new Response('x'))
    const plain = async () => new Response('x')
    const forged = Object.assign(async () => new Response('x'), {
      [Symbol.for('agents-board.agent-route')]: true,
      isAgentRoute: true,
      __agentRoute: true,
      brand: true,
    })
    expect(isAgentRoute(forged)).toBe(false)
    expect(isAgentRoute(Object.assign(plain, { ...real }))).toBe(false)
    expect(isAgentRoute({ ...real })).toBe(false)
    expect(isAgentRoute(Object.create(real))).toBe(false)
    expect(isAgentRoute(real.bind(null))).toBe(false)
    expect(isAgentRoute((...args: Parameters<typeof real>) => real(...args))).toBe(false)
    // Even the symbols the real one could carry are not what makes it one.
    expect(Object.getOwnPropertySymbols(real)).toEqual([])
  })

  describe('Cache-Control and Vary', () => {
    const call = async (response: Response) => {
      authenticateAgent.mockResolvedValue({ ok: true, context })
      return withAgent(async () => response)(new Request('http://x/api/v1/y'), { params: Promise.resolve({}) })
    }

    it('adds no-store and Vary: Authorization when the handler set neither, keeping status, body and other headers', async () => {
      const res = await call(new Response('body', { status: 201, headers: { 'X-Thing': 'a', 'Content-Type': 'text/plain' } }))
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('vary')).toBe('Authorization')
      expect(res.status).toBe(201)
      expect(res.headers.get('x-thing')).toBe('a')
      expect(await res.text()).toBe('body')
    })

    it.each([
      ['public, max-age=60'],
      ['Public'],
      ['max-age=60, public'],
      ['s-maxage=60'],
      ['max-age=5, S-MaxAge=60'],
      ['public, s-maxage=60, stale-while-revalidate=5'],
    ])('replaces a shared-cache value (%s) with private, no-store', async (value) => {
      const res = await call(new Response('x', { headers: { 'Cache-Control': value } }))
      expect(res.headers.get('cache-control')).toBe('private, no-store')
    })

    it.each([['no-cache'], ['private, max-age=5'], ['no-store'], ['private'], ['max-age=0, must-revalidate'], ['no-transform']])(
      'keeps a deliberate value (%s)',
      async (value) => {
        const res = await call(new Response('x', { headers: { 'Cache-Control': value } }))
        expect(res.headers.get('cache-control')).toBe(value)
      },
    )

    it.each([
      ['Accept-Encoding', 'Accept-Encoding, Authorization'],
      ['Accept-Encoding, Origin', 'Accept-Encoding, Origin, Authorization'],
      ['Authorization', 'Authorization'],
      ['accept-encoding, authorization', 'accept-encoding, authorization'],
      ['*', '*'],
    ])('adds Authorization to Vary without dropping one that is there (%s)', async (before, after) => {
      const res = await call(new Response('x', { headers: { Vary: before } }))
      expect(res.headers.get('vary')).toBe(after)
    })

    it('works for a response whose headers cannot be changed (a redirect) and for one with no body', async () => {
      const redirect = await call(Response.redirect('http://x/elsewhere', 302))
      expect(redirect.status).toBe(302)
      expect(redirect.headers.get('location')).toBe('http://x/elsewhere')
      expect(redirect.headers.get('cache-control')).toBe('no-store')
      expect(redirect.headers.get('vary')).toBe('Authorization')
      const empty = await call(new Response(null, { status: 204 }))
      expect(empty.status).toBe(204)
      expect(empty.headers.get('cache-control')).toBe('no-store')
    })

    it.each([
      ['401', unauthorizedResponse],
      ['503', unavailableResponse],
    ])('leaves the %s of a failed authentication byte for byte as responses.ts makes it', async (_name, make) => {
      authenticateAgent.mockResolvedValue({ ok: false, response: make() })
      const handler = vi.fn(async () => new Response('x'))
      const res = await withAgent(handler)(new Request('http://x/api/v1/y'), { params: Promise.resolve({}) })
      const bytes = async (r: Response) => JSON.stringify({ s: r.status, h: [...r.headers.entries()].sort(), b: await r.text() })
      expect(await bytes(res)).toBe(await bytes(make()))
      expect(res.headers.get('vary')).toBeNull()
      expect(handler).not.toHaveBeenCalled()
    })
  })
})
