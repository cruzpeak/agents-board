import { notFound } from 'next/navigation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unauthorizedResponse } from '@/lib/agent-auth/responses'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { generateToken, hashToken } from '@/lib/agent-auth/token'

const authenticateAgent = vi.fn()
vi.mock('@/lib/agent-auth/authenticate', async (original) => ({
  ...(await original<typeof import('@/lib/agent-auth/authenticate')>()),
  authenticateAgent: (request: Request) => authenticateAgent(request),
}))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({}) }))

const { agentRoute, READS_MAY_LOG_MESSAGE } = await import('./frame')
const { isAgentRoute } = await import('@/lib/agent-auth/with-agent')

const context: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}
const params = { params: Promise.resolve({}) }
const logged: string[] = []

beforeEach(() => {
  authenticateAgent.mockReset()
  authenticateAgent.mockResolvedValue({ ok: true, context })
  logged.length = 0
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

describe('agentRoute', () => {
  it('makes a function withAgent recognises', () => {
    expect(isAgentRoute(agentRoute('me', async () => new Response('x')))).toBe(true)
  })

  it('never calls the op when authentication fails', async () => {
    authenticateAgent.mockResolvedValue({ ok: false, response: unauthorizedResponse() })
    const op = vi.fn(async () => new Response('x'))
    const res = await agentRoute('me', op)(new Request('http://x/api/v1/me'), params)
    expect(res.status).toBe(401)
    expect(op).not.toHaveBeenCalled()
  })

  it('answers 413 before the op for a declared body over 64 KB', async () => {
    const op = vi.fn(async () => new Response('x'))
    const res = await agentRoute('unknown-path', op)(new Request('http://x/api/v1/z', { method: 'POST', headers: { 'content-length': '70000' } }), params)
    expect(res.status).toBe(413)
    expect(op).not.toHaveBeenCalled()
  })

  it('passes the context, the request and the params to the op, and adds Vary and no-store', async () => {
    const op = vi.fn(async () => Response.json({ ok: 1 }))
    const route = agentRoute<{ number: string }>('get-card', op)
    const request = new Request('http://x/api/v1/cards/1')
    const res = await route(request, { params: Promise.resolve({ number: '1' }) })
    expect(op).toHaveBeenCalledWith({}, context, request, { number: '1' })
    expect(res.headers.get('vary')).toBe('Authorization')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it.each([
    ['a connection error', Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }), 503, 'unavailable'],
    ['a plain error', new Error('boom'), 500, 'internal'],
  ])('%s: the right status, a body that holds nothing of the error, and one redacted log line', async (_name, error, status, code) => {
    const token = generateToken()
    const secret = 'SuperSecretValue-abcdefghijklmnopqrstuvwxyz0123456789'
    const op = async () => {
      throw Object.assign(error, { message: `boom ${token} ${hashToken(token)} ${secret}` })
    }
    const res = await agentRoute('get-card', op)(new Request('http://x/api/v1/cards/1?q=1', { headers: { authorization: `Bearer ${token}` } }), params)
    expect(res.status).toBe(status)
    const text = await res.text()
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(code)
    for (const s of [token, hashToken(token), secret, 'boom']) expect(text).not.toContain(s)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('agent api get-card failed')
    for (const s of [token, token.slice(4), hashToken(token), secret, 'cards/1', 'q=1']) expect(logged[0]).not.toContain(s)
  })

  it("rethrows Next's own control flow instead of making it a 500", async () => {
    const op = async () => notFound()
    await expect(agentRoute('get-card', op)(new Request('http://x/api/v1/cards/1'), params)).rejects.toBeTruthy()
    expect(logged).toEqual([])
  })
})

describe('the log line of a failed operation', () => {
  const failing = () => {
    throw Object.assign(new Error('Key (title)=(PRIVATE-QUOTED-INPUT) already exists'), { code: '23505' })
  }
  const lineOf = async (name: Parameters<typeof agentRoute>[0]) => {
    logged.length = 0
    await agentRoute(name, async () => failing())(new Request('http://x/api/v1/z'), params)
    expect(logged).toHaveLength(1)
    return logged[0]!
  }

  it('lists as able to log a database message only the reads', () => {
    expect([...READS_MAY_LOG_MESSAGE].sort()).toEqual(['get-card', 'list-cards', 'list-criteria', 'list-entries', 'me', 'unknown-path'])
  })

  it('gives a read the redacted message line', async () => {
    expect(await lineOf('get-card')).toContain('PRIVATE-QUOTED-INPUT')
  })

  it.each(['create-card', 'post-comment', 'answer-question', 'withdraw-decision'] as const)('gives %s the name and code only', async (name) => {
    const line = await lineOf(name)
    expect(line).toBe(`agent api ${name} failed: name=Error code=23505`)
  })

  it('gives an operation that is added later (not in the list of reads) the short line too', async () => {
    // A name nobody has listed: the default is the safe line.
    const line = await lineOf('some-future-write' as never)
    expect(line).toBe('agent api some-future-write failed: name=Error code=23505')
    expect(line).not.toContain('PRIVATE-QUOTED-INPUT')
  })
})
