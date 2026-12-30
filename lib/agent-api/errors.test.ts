import { describe, expect, it } from 'vitest'
import { STATUS, detailsOf, edgeResponse, failureStatus, invalidResponse, messageFor, refusalResponse, type ApiReason, type ApiRefusal, type Operation } from './errors'

const UUID = '3f2b8c1e-5a4d-4e6f-9a1b-2c3d4e5f6a7b'

/** Every operation that is a write route (A7a and A7b1) or a message of one of the thread writes named ahead of its route. */
const WRITE_OPS: Operation[] = [
  'create-card', 'post-comment', 'edit-card', 'set-links', 'add-criterion', 'edit-criterion', 'remove-criterion', 'move-card',
  'block-card', 'unblock-card', 'ask-question', 'answer-question', 'withdraw-question', 'ask-decision', 'withdraw-decision',
  'dismiss-notification',
]

describe('STATUS', () => {
  it.each(Object.entries(STATUS) as [ApiReason, number][])('%s is %i', (reason, status) => {
    const table: Record<string, number> = {
      unauthorized: 401, unavailable: 503, internal: 500, 'unknown-path': 404, 'not-found': 404, invalid: 400, 'bad-json': 400,
      'too-large': 413, 'unsupported-media-type': 415, 'request-timeout': 408, 'idempotency-key-reused': 422, 'rate-limited': 429, 'forbidden-origin': 403, forbidden: 403, 'not-approver': 403, stale: 409,
      'stage-changed': 409, 'already-closed': 409, 'already-removed': 409, archived: 422, 'needs-confirmation': 422,
      'handoff-incomplete': 422, 'blocking-open': 422, 'not-ready': 422, 'refining-full': 422, 'not-allowed': 422, 'no-stage': 422,
      'bad-addressee': 422, 'not-a-question': 422, 'not-a-decision': 422, 'no-approver-role': 422, 'nothing-to-remove': 422,
    }
    expect(status).toBe(table[reason])
  })
})

const refusals: ApiRefusal[] = [
  { ok: false, reason: 'forbidden' },
  { ok: false, reason: 'not-found' },
  { ok: false, reason: 'archived' },
  { ok: false, reason: 'no-stage' },
  { ok: false, reason: 'not-approver' },
  { ok: false, reason: 'needs-confirmation' },
  { ok: false, reason: 'stale', currentVersion: 4 },
  { ok: false, reason: 'invalid', fields: { stage: 'bad' } },
  { ok: false, reason: 'stage-changed', from: 'a', fromName: 'A', current: 'b', currentName: 'B' },
  { ok: false, reason: 'refining-full', limit: 3, count: 4 },
  { ok: false, reason: 'not-ready', missing: ['problem', 'criteria'] },
  { ok: false, reason: 'handoff-incomplete', missing: ['note', 'nextStep'] },
  { ok: false, reason: 'blocking-open', open: [{ number: 4, kind: 'question' }, { number: 7, kind: 'decision' }] },
  { ok: false, reason: 'not-allowed', from: 'backlog', to: 'ready', fromName: 'Backlog', toName: 'Ready' },
  { ok: false, reason: 'bad-addressee' },
  { ok: false, reason: 'not-a-question' },
  { ok: false, reason: 'not-a-decision' },
  { ok: false, reason: 'no-approver-role' },
  { ok: false, reason: 'already-removed' },
  { ok: false, reason: 'nothing-to-remove' },
  { ok: false, reason: 'already-closed', what: 'question', how: 'answered' },
]

describe('refusalResponse', () => {
  it.each(refusals.map((r) => [r.reason, r] as const))('%s: status from the table, JSON, no-store, no CORS', async (reason, refusal) => {
    const res = refusalResponse('get-card', refusal)
    expect(res.status).toBe(STATUS[reason])
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect([...res.headers.keys()].some((k) => k.startsWith('access-control'))).toBe(false)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe(reason)
    expect(body.error.message).not.toMatch(/page|reload|tick|box/i)
  })

  it('drops everything a refusal carries beyond its picked details, ids included', () => {
    for (const r of refusals) {
      const dirty = { ...r, id: UUID, userId: UUID, extra: 'x' } as unknown as ApiRefusal
      expect(detailsOf(dirty)).toEqual(detailsOf(r))
      expect(JSON.stringify(detailsOf(dirty))).not.toContain(UUID)
    }
  })

  it('picks exactly the documented details', () => {
    expect(detailsOf({ ok: false, reason: 'stale', currentVersion: 4 })).toEqual({ currentVersion: 4 })
    expect(detailsOf({ ok: false, reason: 'stage-changed', from: 'a', fromName: 'A', current: 'b', currentName: 'B' })).toEqual({ from: 'a', fromName: 'A', current: 'b', currentName: 'B' })
    expect(detailsOf({ ok: false, reason: 'already-closed', what: 'decision', how: 'picked' })).toEqual({ what: 'decision', how: 'picked' })
    expect(detailsOf({ ok: false, reason: 'handoff-incomplete', missing: ['note'] })).toEqual({ missing: ['note'] })
    expect(detailsOf({ ok: false, reason: 'blocking-open', open: [{ number: 4, kind: 'question' }], action: 'approve' })).toEqual({ open: [{ number: 4, kind: 'question' }], openCount: 1, action: 'approve' })
    expect(detailsOf({ ok: false, reason: 'blocking-open', open: [] })).toEqual({ open: [], openCount: 0 })
    expect(detailsOf({ ok: false, reason: 'not-ready', missing: ['problem'] })).toEqual({ missing: ['problem'] })
    expect(detailsOf({ ok: false, reason: 'refining-full', limit: 3, count: 4 })).toEqual({ limit: 3, count: 4 })
    expect(detailsOf({ ok: false, reason: 'not-allowed', from: 'a', to: 'b', fromName: 'A', toName: 'B', action: 'approve' })).toEqual({ from: 'a', to: 'b', fromName: 'A', toName: 'B', action: 'approve' })
    expect(detailsOf({ ok: false, reason: 'invalid', fields: { stage: 'm' } })).toEqual({ fields: { stage: 'm' } })
    expect(detailsOf({ ok: false, reason: 'not-found' })).toEqual({})
    expect(detailsOf({ ok: false, reason: 'forbidden' })).toEqual({})
  })

  it('words forbidden by operation', () => {
    const f: ApiRefusal = { ok: false, reason: 'forbidden' }
    const ops: Operation[] = ['answer-question', 'withdraw-question', 'withdraw-decision', 'get-card']
    const messages = ops.map((op) => messageFor(op, f))
    expect(new Set(messages).size).toBe(4)
    expect(messageFor('get-card', f)).toBe('This agent may not do this. The owner can.')
    expect(messageFor('answer-question', f)).toMatch(/addressed to/)
  })

  it('words not-found by operation, never with the number', () => {
    const n: ApiRefusal = { ok: false, reason: 'not-found' }
    expect(messageFor('get-card', n)).toBe('There is no such card in this project.')
    expect(messageFor('list-entries', n)).toBe('There is no such card in this project.')
    expect(messageFor('list-criteria', n)).toBe('There is no such card in this project.')
    expect(messageFor('list-cards', n)).toBe('This project is not available to this token.')
    expect(messageFor('me', n)).toBe('This project is not available to this token.')
  })

  it('words the closed, blocking and not-ready refusals', () => {
    expect(messageFor('get-card', { ok: false, reason: 'already-closed', what: 'question', how: 'answered' })).toBe('That question was already answered.')
    expect(messageFor('get-card', { ok: false, reason: 'already-closed', what: 'decision', how: 'picked' })).toBe('That Decision was already decided.')
    expect(messageFor('get-card', { ok: false, reason: 'already-closed', what: 'decision', how: null })).toBe('That Decision is already closed.')
    expect(messageFor('get-card', refusals.find((r) => r.reason === 'blocking-open')!)).toContain('(m4, m7)')
    expect(messageFor('get-card', refusals.find((r) => r.reason === 'not-ready')!)).toContain('Problem, At least one acceptance criterion')
  })
})

describe('edgeResponse', () => {
  it.each([
    ['unauthorized', 401],
    ['unavailable', 503],
    ['internal', 500],
    ['unknown-path', 404],
    ['bad-json', 400],
    ['too-large', 413],
    ['unsupported-media-type', 415],
    ['request-timeout', 408],
    ['idempotency-key-reused', 422],
    ['rate-limited', 429],
    ['forbidden-origin', 403],
  ] as const)('%s is %i with JSON and no-store and no CORS', async (code, status) => {
    const res = edgeResponse(code, code === 'rate-limited' ? { retryAfter: 5 } : {})
    expect(res.status).toBe(status)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect([...res.headers.keys()].some((k) => k.startsWith('access-control'))).toBe(false)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code)
  })

  it('gives rate-limited a Retry-After in whole seconds, at least 1', () => {
    expect(edgeResponse('rate-limited', { retryAfter: 2.2 }).headers.get('retry-after')).toBe('3')
    expect(edgeResponse('rate-limited', { retryAfter: 0 }).headers.get('retry-after')).toBe('1')
    expect(edgeResponse('rate-limited', { retryAfter: 0.2 }).headers.get('retry-after')).toBe('1')
    expect(edgeResponse('rate-limited', { retryAfter: 59.1 }).headers.get('retry-after')).toBe('60')
  })

  it('refuses to make a rate-limited answer without Retry-After (a programming error)', () => {
    expect(() => edgeResponse('rate-limited')).toThrow()
    expect(() => edgeResponse('rate-limited', {})).toThrow()
    expect(() => edgeResponse('rate-limited', { retryAfter: Number.NaN })).toThrow()
  })

  it('puts no Retry-After on the other new answers', () => {
    expect(edgeResponse('request-timeout').headers.get('retry-after')).toBeNull()
    expect(edgeResponse('idempotency-key-reused').headers.get('retry-after')).toBeNull()
  })

  it('says the reused key and the slow body in the agreed words, with no details', async () => {
    expect(await edgeResponse('idempotency-key-reused').json()).toEqual({
      error: {
        code: 'idempotency-key-reused',
        message: 'This Idempotency-Key was already used, within the last 24 hours, for a different request. Send a new key for a new request.',
      },
    })
    expect(await edgeResponse('request-timeout').json()).toEqual({
      error: { code: 'request-timeout', message: 'The request body did not arrive in time. Send it again with the same Idempotency-Key.' },
    })
  })

  it('says forbidden-origin in the agreed words, with no details and no Retry-After (decision 63)', async () => {
    const res = edgeResponse('forbidden-origin')
    expect(res.headers.get('retry-after')).toBeNull()
    expect(await res.text()).toBe('{"error":{"code":"forbidden-origin","message":"This endpoint does not take requests from a web page."}}')
  })

  it('invalidResponse carries the fields', async () => {
    const res = invalidResponse({ stage: 'x' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: { code: 'invalid', message: 'Some values are not valid. See fields.', fields: { stage: 'x' } } })
  })
})

describe('failureStatus', () => {
  const coded = (code: string) => Object.assign(new Error('x'), { code })
  it.each(['08006', '08001', '53300', '57P01', '57P02', '57P03', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED'])('%s is 503, also wrapped twice', (code) => {
    expect(failureStatus(coded(code))).toBe(503)
    expect(failureStatus(new Error('wrap', { cause: new Error('wrap2', { cause: coded(code) }) }))).toBe(503)
  })
  it('is 500 for a plain error, a rule of the database and a bug', () => {
    expect(failureStatus(new Error('x'))).toBe(500)
    expect(failureStatus(coded('23505'))).toBe(500)
    expect(failureStatus(new TypeError('x'))).toBe(500)
    expect(failureStatus(null)).toBe(500)
    expect(failureStatus('ECONNREFUSED')).toBe(500)
  })
})

describe('messages of the write operations', () => {
  it('names a missing card for post-comment, and the project for create-card', () => {
    expect(messageFor('post-comment', { ok: false, reason: 'not-found' })).toBe('There is no such card in this project.')
    expect(messageFor('create-card', { ok: false, reason: 'not-found' })).toBe('This project is not available to this token.')
  })
  it('keeps the generic forbidden message for both', () => {
    for (const op of ['create-card', 'post-comment'] as const) expect(messageFor(op, { ok: false, reason: 'forbidden' })).toBe('This agent may not do this. The owner can.')
  })
  it('has no browser words in any message of any write operation', () => {
    for (const op of WRITE_OPS) {
      for (const r of refusals) expect(messageFor(op, r), `${op} ${r.reason}`).not.toMatch(/\b(page|Reload|Tick|box|click)\b/i)
    }
  })

  it('names a missing card for every card write of task A7b1, and a missing card or criterion for the three criterion writes', () => {
    for (const op of ['edit-card', 'set-links', 'move-card', 'block-card', 'unblock-card'] as const) {
      expect(messageFor(op, { ok: false, reason: 'not-found' })).toBe('There is no such card in this project.')
    }
    for (const op of ['add-criterion', 'edit-criterion', 'remove-criterion'] as const) {
      expect(messageFor(op, { ok: false, reason: 'not-found' })).toBe('There is no such card in this project, or no such criterion on it.')
    }
  })

  it('names a missing card for every thread write of task A7b2, and words forbidden for the three that have their own', () => {
    for (const op of ['ask-question', 'answer-question', 'withdraw-question', 'ask-decision', 'withdraw-decision'] as const) {
      expect(messageFor(op, { ok: false, reason: 'not-found' })).toBe('There is no such card in this project.')
    }
    for (const op of ['ask-question', 'ask-decision'] as const) {
      expect(messageFor(op, { ok: false, reason: 'forbidden' })).toBe('This agent may not do this. The owner can.')
    }
    expect(messageFor('withdraw-question', { ok: false, reason: 'forbidden' })).toBe('Only whoever asked this question, or the owner, can withdraw it.')
    expect(messageFor('answer-question', { ok: false, reason: 'forbidden' })).toBe('Only the member or role the question is addressed to, or the owner, can answer it.')
    expect(messageFor('withdraw-decision', { ok: false, reason: 'forbidden' })).toBe('Only whoever asked this Decision, or the owner, can withdraw it.')
  })

  it('words every miss on a dismiss with one message, and the inbox read as the other reads', () => {
    expect(messageFor('dismiss-notification', { ok: false, reason: 'not-found' })).toBe('There is no such item in your inbox.')
    expect(messageFor('inbox', { ok: false, reason: 'not-found' })).toBe('This project is not available to this token.')
    expect(messageFor('dismiss-notification', { ok: false, reason: 'not-found' })).not.toMatch(/\b(card|project|member|archived|role)\b/i)
  })

  it('keeps the generic forbidden message for the new card writes', () => {
    for (const op of WRITE_OPS) if (!op.includes('question') && !op.includes('decision')) expect(messageFor(op, { ok: false, reason: 'forbidden' })).toBe('This agent may not do this. The owner can.')
  })
})

describe('blocking-open is bounded', () => {
  const open = (n: number) => Array.from({ length: n }, (_, i) => ({ number: n - i, kind: 'question' as const })) // newest first
  it('lists the 20 lowest numbers and the total when there are 25', () => {
    const refusal = { ok: false, reason: 'blocking-open', open: open(25) } as const
    const d = detailsOf(refusal) as { open: { number: number }[]; openCount: number }
    expect(d.openCount).toBe(25)
    expect(d.open).toHaveLength(20)
    expect(d.open.map((o) => o.number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    const message = messageFor('move-card', refusal)
    expect(message.match(/m\d+/g)).toHaveLength(20)
    expect(message).toContain('and 5 more')
  })
  it('lists all three and says nothing about more when there are three', () => {
    const refusal = { ok: false, reason: 'blocking-open', open: open(3) } as const
    expect((detailsOf(refusal) as { open: unknown[] }).open).toHaveLength(3)
    expect(messageFor('move-card', refusal)).not.toContain('more')
    expect(messageFor('move-card', refusal)).toContain('m1, m2, m3')
  })
  it('lists exactly 20 without "more"', () => {
    expect(messageFor('move-card', { ok: false, reason: 'blocking-open', open: open(20) })).not.toContain('more')
  })
})
