import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unauthorizedResponse } from '@/lib/agent-auth/responses'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { generateToken } from '@/lib/agent-auth/token'

// The order of a write request, with a mocked database (`./calls` is replaced, the transaction runs its callback at once). The real
// locks, the replay and the rate limit are tested against the database in tests/db/agent-api-writes*.test.ts.

const authenticateAgent = vi.fn()
vi.mock('@/lib/agent-auth/authenticate', async (original) => ({
  ...(await original<typeof import('@/lib/agent-auth/authenticate')>()),
  authenticateAgent: (request: Request) => authenticateAgent(request),
}))

const execute = vi.fn(async () => [])
const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute }))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({ transaction: (fn: (tx: unknown) => Promise<unknown>) => transaction(fn) }) }))

const calls = {
  rateWindow: vi.fn(async () => ({ ok: true })),
  findCall: vi.fn(async () => null),
  lockForWrite: vi.fn(async () => true),
  expireKeys: vi.fn(async () => undefined),
  recordCall: vi.fn(async (_tx: unknown, c: { response: Record<string, unknown> }) => c.response),
}
vi.mock('./calls', async (original) => ({ ...(await original<typeof import('./calls')>()), ...calls }))

const readJsonBody = vi.fn()
vi.mock('./body', async (original) => {
  const real = await original<typeof import('./body')>()
  return {
    ...real,
    readJsonBody: (request: Request, options?: { deadlineMs?: number }) => {
      readJsonBody(options)
      return real.readJsonBody(request, options)
    },
  }
})

const createCard = vi.fn()
const postComment = vi.fn()
vi.mock('@/lib/cards/data', async (original) => ({ ...(await original<typeof import('@/lib/cards/data')>()), createCard: (...a: unknown[]) => createCard(...a) }))
vi.mock('@/lib/threads/data', async (original) => ({ ...(await original<typeof import('@/lib/threads/data')>()), postComment: (...a: unknown[]) => postComment(...a) }))

const { agentRoute } = await import('./frame')
const { cardsPost, messagesPost } = await import('./handlers')
const { BODY_READ_MS } = await import('./limits')
const wf = await import('./write-frame')
const { parseCommentBody } = await import('./bodies')
const { requestHash } = await import('./idempotency')
const { edgeResponse } = await import('./errors')

const context: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}

const KEY = '0f9a2c1e-8d7b-4a6f-9e5d-3c2b1a0f9e8d'
const logged: string[] = []
const comment = agentRoute<{ number: string }>('post-comment', messagesPost)
const create = agentRoute('create-card', cardsPost)

/** A body stream that fails the test when anything reads it. */
function unreadable() {
  let read = false
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        read = true
        throw new Error('the body was read')
      },
    },
    { highWaterMark: 0 },
  )
  return { stream, wasRead: () => read }
}

const post = (url: string, body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request(`http://x/api/v1${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': KEY, ...headers },
    body,
    duplex: 'half',
  } as RequestInit)

const withN = (n: string) => ({ params: Promise.resolve({ number: n }) })
const none = { params: Promise.resolve({}) }

beforeEach(() => {
  authenticateAgent.mockReset()
  authenticateAgent.mockResolvedValue({ ok: true, context })
  for (const f of [transaction, readJsonBody, createCard, postComment, ...Object.values(calls)]) f.mockClear()
  calls.rateWindow.mockResolvedValue({ ok: true })
  calls.findCall.mockResolvedValue(null)
  calls.lockForWrite.mockResolvedValue(true)
  logged.length = 0
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

describe('the order of a write request', () => {
  it('answers 401 for no token and never reads the body, the query or the key', async () => {
    authenticateAgent.mockResolvedValue({ ok: false, response: unauthorizedResponse() })
    const { stream, wasRead } = unreadable()
    const res = await comment(post('/cards/1/messages?x=1', stream, { 'idempotency-key': 'x' }), withN('1'))
    expect(res.status).toBe(401)
    expect(wasRead()).toBe(false)
    expect(readJsonBody).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
  })

  it('answers 413 for a declared body over 64 KB before anything else, without reading it', async () => {
    const { stream, wasRead } = unreadable()
    const res = await comment(post('/cards/1/messages', stream, { 'content-length': '70000' }), withN('1'))
    expect(res.status).toBe(413)
    expect(wasRead()).toBe(false)
  })

  it('answers 400 for a query string before the key and the body', async () => {
    const { stream, wasRead } = unreadable()
    const res = await comment(post('/cards/1/messages?project=other', stream, { 'idempotency-key': 'x' }), withN('1'))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { fields: Record<string, string> } }).error.fields.query).toContain('This path takes no parameters')
    expect(wasRead()).toBe(false)
    expect(transaction).not.toHaveBeenCalled()
  })

  it.each(['0', '007', '-1', '1.0', '%2F', '..', 'abc', '99999999999'])('answers 404 for the card number %s before the key check and the body', async (n) => {
    const { stream, wasRead } = unreadable()
    const res = await comment(post('/cards/x/messages', stream, { 'idempotency-key': 'short' }), withN(n))
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not-found')
    expect(wasRead()).toBe(false)
    expect(transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too short', '1234567'],
    ['too long', 'a'.repeat(129)],
    ['with a comma and a space', 'abcdefgh, abcdefgh'],
    ['with a space', 'abcd efgh'],
  ])('answers 400 for a key that is %s, before the body is read', async (_name, key) => {
    const { stream, wasRead } = unreadable()
    const headers: Record<string, string> = {}
    const request = post('/cards/1/messages', stream, headers)
    if (key === undefined) request.headers.delete('idempotency-key')
    else request.headers.set('idempotency-key', key)
    const res = await comment(request, withN('1'))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string; fields: Record<string, string> } }
    expect(body.error.code).toBe('invalid')
    expect(body.error.fields.idempotencyKey).toBe('Send an Idempotency-Key header: 8 to 128 characters from A-Z a-z 0-9 _ . : -, new for each request.')
    expect(wasRead()).toBe(false)
    expect(readJsonBody).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
  })

  it('answers 415 before the transaction, for a body that is not JSON', async () => {
    const res = await create(post('/cards', '{}', { 'content-type': 'text/plain' }), none)
    expect(res.status).toBe(415)
    expect(transaction).not.toHaveBeenCalled()
  })

  it('answers 400 bad-json and invalid before the transaction', async () => {
    expect((await create(post('/cards', '[]'), none)).status).toBe(400)
    const res = await create(post('/cards', JSON.stringify({ title: 't', type: 'bug', project: 'other' })), none)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { fields: Record<string, string> } }).error.fields.body).toContain('Unknown field "project"')
    expect(transaction).not.toHaveBeenCalled()
    expect(calls.rateWindow).not.toHaveBeenCalled()
  })

  it('reads the body with the 10 second deadline', async () => {
    await create(post('/cards', '{}'), none)
    expect(readJsonBody).toHaveBeenCalledWith({ deadlineMs: BODY_READ_MS })
    expect(BODY_READ_MS).toBe(10_000)
  })

  it('checks the rate outside the transaction first, and answers 429 with Retry-After before opening one', async () => {
    calls.rateWindow.mockResolvedValue({ ok: false, retryAfter: 17 } as never)
    const res = await create(post('/cards', JSON.stringify({ title: 't', type: 'bug' })), none)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('17')
    expect(transaction).not.toHaveBeenCalled()
    expect(createCard).not.toHaveBeenCalled()
  })

  it('lets a call whose key has a live answer past the pre-check, so a replay is answered over the limit', async () => {
    calls.rateWindow.mockResolvedValue({ ok: false, retryAfter: 17 } as never)
    calls.findCall.mockResolvedValue({ status: 201, requestHash: 'x', response: {} } as never)
    await create(post('/cards', JSON.stringify({ title: 't', type: 'bug' })), none)
    expect(transaction).toHaveBeenCalledTimes(1)
  })

  it('answers the 401 of a failed re-check, runs nothing and records nothing', async () => {
    calls.lockForWrite.mockResolvedValue(false)
    const res = await create(post('/cards', JSON.stringify({ title: 't', type: 'bug' })), none)
    expect(res.status).toBe(401)
    expect(createCard).not.toHaveBeenCalled()
    expect(calls.recordCall).not.toHaveBeenCalled()
  })

  it('builds the data input field by field from the token, never from the body', async () => {
    createCard.mockResolvedValue({ ok: true, value: { number: 4, version: 1, changed: true, entry: 1 } })
    const res = await create(post('/cards', JSON.stringify({ title: 'T', type: 'bug', priority: null, touchesUi: true })), none)
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ card: { number: 4, version: 1 }, entry: { number: 1 } })
    const [, actor, slug, input] = createCard.mock.calls[0]!
    expect(actor).toEqual({ id: context.actor.id })
    expect(slug).toBe('shop')
    expect(input).toEqual({
      title: 'T', type: 'bug', priority: '', problem: '', technicalApproach: '', testPlan: '', qaPlan: '', releaseNotes: '', designNotes: '', touchesUi: true, securityRelevant: false,
    })
    expect(calls.recordCall).toHaveBeenCalledTimes(1)
  })

  it('stores a data refusal with its status and answers it', async () => {
    postComment.mockResolvedValue({ ok: false, reason: 'archived' })
    const res = await comment(post('/cards/3/messages', JSON.stringify({ body: 'hi' })), withN('3'))
    expect(res.status).toBe(422)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('archived')
    expect(calls.recordCall.mock.calls[0]![1]).toMatchObject({ operation: 'post-comment', status: 422, cardNumber: 3, entryNumber: null })
  })

  it('stores and sends an answer over 8 KB without its details, keeps its code, and logs one line naming only the operation', async () => {
    const text = `PRIVATE-${'x'.repeat(20_000)}`
    createCard.mockResolvedValue({ ok: false, reason: 'invalid', fields: { title: text } })
    const res = await create(post('/cards', JSON.stringify({ title: 'T', type: 'bug' })), none)
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: Record<string, unknown> }
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message'])
    expect(body.error.code).toBe('invalid')
    const stored = calls.recordCall.mock.calls[0]![1] as { response: Record<string, unknown>; status: number }
    expect(stored.status).toBe(400)
    expect(JSON.stringify(stored.response)).not.toContain('PRIVATE')
    expect(logged).toEqual(['agent api create-card answer trimmed'])
  })

  it('stores a small answer as it is and logs nothing', async () => {
    createCard.mockResolvedValue({ ok: false, reason: 'invalid', fields: { title: 'short' } })
    const res = await create(post('/cards', JSON.stringify({ title: 'T', type: 'bug' })), none)
    expect(((await res.json()) as { error: { fields: unknown } }).error.fields).toEqual({ title: 'short' })
    expect(logged).toEqual([])
  })

  it('sets the three timeouts local to the transaction before the re-check, and passes via rest to the log', async () => {
    createCard.mockResolvedValue({ ok: true, value: { number: 4, version: 1, changed: true } })
    const order: string[] = []
    execute.mockImplementationOnce(async () => (order.push('timeouts'), []))
    calls.lockForWrite.mockImplementationOnce(async () => (order.push('lock'), true))
    await create(post('/cards', JSON.stringify({ title: 'T', type: 'bug' })), none)
    expect(order).toEqual(['timeouts', 'lock'])
    expect(calls.recordCall.mock.calls[0]![1]).toMatchObject({ via: 'rest', operation: 'create-card' })
  })

  it('has the agreed timeouts, which fit inside the 10 second body deadline and the 30 second maxDuration', async () => {
    const limits = await import('./limits')
    expect([limits.WRITE_LOCK_TIMEOUT_MS, limits.WRITE_STATEMENT_TIMEOUT_MS, limits.WRITE_IDLE_IN_TRANSACTION_MS]).toEqual([5_000, 10_000, 15_000])
    // The body is read first (10 s at most), then the three statements of the re-check can each wait for a lock (3 x 5 s).
    expect(limits.BODY_READ_MS + 3 * limits.WRITE_LOCK_TIMEOUT_MS).toBeLessThanOrEqual(30_000)
  })

  it.each(['55P03', '57014'])('answers 503 unavailable for the database timeout %s, records nothing and logs nothing', async (code) => {
    createCard.mockRejectedValue(Object.assign(new Error('canceling statement due to lock timeout'), { code }))
    const res = await create(post('/cards', JSON.stringify({ title: 'T', type: 'bug' })), none)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unavailable')
    expect(calls.recordCall).not.toHaveBeenCalled()
    expect(logged).toEqual([])
  })

  it('a thrown error inside the transaction answers 500 and logs one line without the token, key or body text', async () => {
    const token = generateToken()
    const text = 'PRIVATE-REQUEST-TEXT-0123456789'
    postComment.mockRejectedValue(Object.assign(new Error(`boom ${token} ${KEY} ${text}`), { code: 'XX000' }))
    const res = await comment(post('/cards/3/messages', JSON.stringify({ body: text }), { authorization: `Bearer ${token}` }), withN('3'))
    expect(res.status).toBe(500)
    const body = await res.text()
    expect(calls.recordCall).not.toHaveBeenCalled()
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('agent api post-comment failed')
    // Booleans with fixed messages: `token` is made at run time, and a failed `not.toContain` would print it into a public CI log.
    for (const s of [token, token.slice(4), KEY, text]) {
      expect(body.includes(s), 'the answer holds the token, the key or the body text').toBe(false)
      expect(logged[0]!.includes(s), 'the log line holds the token, the key or the body text').toBe(false)
    }
  })
})

describe('the frame without HTTP: prepareWrite, executeWrite and resultResponse (task A10-2)', () => {
  const { executeWrite, prepareWrite, resultResponse } = wf
  const db = { transaction: (fn: (tx: unknown) => Promise<unknown>) => transaction(fn) } as never
  const spec = (over: Partial<Parameters<typeof prepareWrite>[0]> = {}) =>
    ({
      op: 'post-comment',
      via: 'mcp',
      card: 3,
      parse: parseCommentBody,
      run: async () => ({ status: 201, body: { entry: { number: 7 } }, cardNumber: 3, entryNumber: 7 }),
      ...over,
    }) as Parameters<typeof prepareWrite>[0]
  const prepared = (body: Record<string, unknown> = { body: 'hi' }, over = {}) => {
    const p = prepareWrite(spec(over), KEY, body)
    if (!p.ok) throw new Error('not prepared')
    return p.prepared
  }

  it('prepareWrite parses with the spec and hashes with the operation, the numbers and the parsed body, as REST does', () => {
    const p = prepared({ body: 'hi' })
    expect(p.hash).toBe(requestHash({ op: 'post-comment', card: 3, body: { body: 'hi' } }))
    expect(p.key).toBe(KEY)
    expect(p.body).toEqual({ body: 'hi' })
    expect(prepared({ body: 'hi' }, { criterion: 4 }).hash).not.toBe(p.hash)
    expect(prepared({ body: 'hi' }, { entry: 4 }).hash).not.toBe(p.hash)
    expect(prepared({ body: 'hi' }, { card: 4 }).hash).not.toBe(p.hash)
  })

  it('prepareWrite answers the parse function\'s fields for an invalid body and prepares nothing', () => {
    const r = prepareWrite(spec(), KEY, { body: 5 })
    expect(r).toEqual({ ok: false, fields: { body: 'Give the text as a string.' } })
  })

  it('executeWrite runs the whole frame for a prepared write and gives a result, never a Response', async () => {
    const r = await executeWrite(db, context, prepared())
    expect(r).toEqual({ status: 201, body: { entry: { number: 7 } }, replayed: false })
    expect(calls.rateWindow).toHaveBeenCalled()
    expect(calls.recordCall.mock.calls[0]![1]).toMatchObject({ via: 'mcp', operation: 'post-comment', cardNumber: 3, key: KEY })
  })

  it('executeWrite answers an edge failure with the body edgeResponse builds and the code that built it', async () => {
    calls.rateWindow.mockResolvedValue({ ok: false, retryAfter: 17.2 } as never)
    const r = await executeWrite(db, context, prepared())
    expect(r).toMatchObject({ status: 429, edge: 'rate-limited', retryAfter: 18, replayed: false })
    expect(r.body).toEqual(await edgeResponse('rate-limited', { retryAfter: 17.2 }).json())
    calls.rateWindow.mockResolvedValue({ ok: true })
    calls.lockForWrite.mockResolvedValue(false)
    expect(await executeWrite(db, context, prepared())).toMatchObject({ status: 401, edge: 'unauthorized' })
    calls.lockForWrite.mockResolvedValue(true)
    calls.findCall.mockResolvedValue({ status: 201, requestHash: 'other', response: {} } as never)
    expect(await executeWrite(db, context, prepared())).toMatchObject({ status: 422, edge: 'idempotency-key-reused' })
  })

  it('executeWrite counts the rate again inside the transaction: ok before it, over the limit under the lock is 429, and nothing runs or is recorded', async () => {
    const run = vi.fn(async () => ({ status: 201, body: { entry: { number: 7 } }, cardNumber: 3, entryNumber: 7 }))
    calls.rateWindow.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, retryAfter: 9 } as never)
    const r = await executeWrite(db, context, prepared({ body: 'hi' }, { run }))
    expect(r).toMatchObject({ status: 429, edge: 'rate-limited', retryAfter: 9, replayed: false })
    expect(calls.rateWindow).toHaveBeenCalledTimes(2)
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(run, 'the data function ran past the rate limit').not.toHaveBeenCalled()
    expect(calls.recordCall, 'a row was recorded past the rate limit').not.toHaveBeenCalled()
  })

  it('executeWrite retries a key race once and answers a timeout as unavailable, as REST does', async () => {
    transaction.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '23505', constraint_name: 'agent_api_writes_member_key_key' }))
    expect(await executeWrite(db, context, prepared())).toEqual({ status: 201, body: { entry: { number: 7 } }, replayed: false })
    expect(transaction).toHaveBeenCalledTimes(2)
    transaction.mockRejectedValueOnce(Object.assign(new Error('canceling statement'), { code: '57014' }))
    expect(await executeWrite(db, context, prepared())).toMatchObject({ status: 503, edge: 'unavailable' })
  })

  it('resultResponse gives REST the bytes it always sent: the body, no-store, Idempotent-Replayed on a replay', async () => {
    const plain = resultResponse({ status: 201, body: { a: 1 }, replayed: false })
    expect(plain.status).toBe(201)
    expect(await plain.text()).toBe('{"a":1}')
    expect(plain.headers.get('content-type')).toBe('application/json')
    expect(plain.headers.get('cache-control')).toBe('no-store')
    expect(plain.headers.get('idempotent-replayed')).toBeNull()
    expect(resultResponse({ status: 201, body: {}, replayed: true }).headers.get('idempotent-replayed')).toBe('true')
  })

  it('resultResponse rebuilds an edge failure through edgeResponse, headers included (WWW-Authenticate, Retry-After)', async () => {
    const same = async (a: Response, b: Response) => {
      expect(a.status).toBe(b.status)
      expect(await a.text()).toBe(await b.text())
      expect([...a.headers].sort()).toEqual([...b.headers].sort())
    }
    await same(resultResponse({ status: 401, body: {}, replayed: false, edge: 'unauthorized' }), unauthorizedResponse())
    await same(resultResponse({ status: 429, body: {}, replayed: false, edge: 'rate-limited', retryAfter: 18 }), edgeResponse('rate-limited', { retryAfter: 18 }))
    await same(resultResponse({ status: 422, body: {}, replayed: false, edge: 'idempotency-key-reused' }), edgeResponse('idempotency-key-reused'))
    await same(resultResponse({ status: 503, body: {}, replayed: false, edge: 'unavailable' }), edgeResponse('unavailable'))
  })
})
