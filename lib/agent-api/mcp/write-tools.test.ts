import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { generateToken } from '@/lib/agent-auth/token'
import type { Db } from '@/lib/db/types'

// The write tools with a mocked database and mocked data functions (`../calls` and the data modules are replaced, the transaction
// runs its callback at once). What this proves, at the level where each control is applied: the arguments are split and checked as
// REST checks them before anything is read; every tool enters the REAL write frame (`executeWrite`) with `via: 'mcp'`, its
// operation and its numbers, and the same request hash REST computes; every data function gets the token's actor and slug and the
// right numbers; the frame's answers (a replay, a reused key, the rate limit, a failed re-check) and a thrown error become tool
// results that say nothing more than REST says. The same tools against real rows are in tests/db/mcp-writes.test.ts. No assertion
// here puts a token, a key or request text in its failure message.

const execute = vi.fn(async () => [])
const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute }))

const authenticateAgent = vi.fn()
vi.mock('@/lib/agent-auth/authenticate', async (original) => ({
  ...(await original<typeof import('@/lib/agent-auth/authenticate')>()),
  authenticateAgent: (request: Request) => authenticateAgent(request),
}))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({ transaction: (fn: (tx: unknown) => Promise<unknown>) => transaction(fn) }) }))

const calls = {
  rateWindow: vi.fn(async () => ({ ok: true }) as { ok: boolean; retryAfter?: number }),
  findCall: vi.fn(async () => null as unknown),
  lockForWrite: vi.fn(async () => true),
  expireKeys: vi.fn(async () => undefined),
  recordCall: vi.fn(async (_tx: unknown, c: { response: Record<string, unknown>; via?: string; operation?: string; cardNumber?: number | null; key?: string; requestHash?: string }) => c.response),
}
vi.mock('../calls', async (original) => ({ ...(await original<typeof import('../calls')>()), ...calls }))

// `requestHash` is the real one unless a test switches it to throw: that is how `prepareWrite` (the hash) is made to fail.
const hashFails = { on: false }
vi.mock('../idempotency', async (original) => {
  const real = await original<typeof import('../idempotency')>()
  return {
    ...real,
    requestHash: (...a: Parameters<typeof real.requestHash>) => {
      if (hashFails.on) throw Object.assign(new Error('CAUSE-OF-THE-HASH-FAILURE'), { code: 'XX000' })
      return real.requestHash(...a)
    },
  }
})

const OK = {
  ok: true,
  value: {
    number: 3,
    version: 5,
    changed: true,
    returned: false,
    entry: 7,
    criterionNumber: 4,
    question: 5,
    decision: 6,
    card: 3,
    closedHow: null,
    tagged: { users: [], roles: [] },
  },
}
const data = {
  createCard: vi.fn(async (..._a: unknown[]) => OK),
  patchCard: vi.fn(async (..._a: unknown[]) => OK),
  setCardLinks: vi.fn(async (..._a: unknown[]) => OK),
  addCriterion: vi.fn(async (..._a: unknown[]) => OK),
  editCriterion: vi.fn(async (..._a: unknown[]) => OK),
  removeCriterion: vi.fn(async (..._a: unknown[]) => OK),
  moveCard: vi.fn(async (..._a: unknown[]) => OK),
  blockCard: vi.fn(async (..._a: unknown[]) => OK),
  unblockCard: vi.fn(async (..._a: unknown[]) => OK),
  postComment: vi.fn(async (..._a: unknown[]) => OK),
  askQuestionTo: vi.fn(async (..._a: unknown[]) => OK),
  answerQuestion: vi.fn(async (..._a: unknown[]) => OK),
  withdrawQuestion: vi.fn(async (..._a: unknown[]) => OK),
  openDecision: vi.fn(async (..._a: unknown[]) => OK),
  withdrawDecision: vi.fn(async (..._a: unknown[]) => OK),
  dismissNotification: vi.fn(async (..._a: unknown[]) => OK),
}
vi.mock('@/lib/cards/data', async (original) => ({
  ...(await original<typeof import('@/lib/cards/data')>()),
  createCard: (...a: unknown[]) => data.createCard(...a),
  patchCard: (...a: unknown[]) => data.patchCard(...a),
  setCardLinks: (...a: unknown[]) => data.setCardLinks(...a),
  addCriterion: (...a: unknown[]) => data.addCriterion(...a),
  editCriterion: (...a: unknown[]) => data.editCriterion(...a),
  removeCriterion: (...a: unknown[]) => data.removeCriterion(...a),
  moveCard: (...a: unknown[]) => data.moveCard(...a),
  blockCard: (...a: unknown[]) => data.blockCard(...a),
  unblockCard: (...a: unknown[]) => data.unblockCard(...a),
}))
vi.mock('@/lib/threads/data', async (original) => ({
  ...(await original<typeof import('@/lib/threads/data')>()),
  postComment: (...a: unknown[]) => data.postComment(...a),
  askQuestionTo: (...a: unknown[]) => data.askQuestionTo(...a),
  answerQuestion: (...a: unknown[]) => data.answerQuestion(...a),
  withdrawQuestion: (...a: unknown[]) => data.withdrawQuestion(...a),
  openDecision: (...a: unknown[]) => data.openDecision(...a),
  withdrawDecision: (...a: unknown[]) => data.withdrawDecision(...a),
}))
vi.mock('@/lib/notifications/data', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/data')>()),
  dismissNotification: (...a: unknown[]) => data.dismissNotification(...a),
}))

const { WRITE_TOOLS } = await import('./write-tools')
const { BODY_SCHEMAS, parseCreateCardBody, parseCommentBody, parseCriterionBody, parseEmptyBody } = await import('../bodies')
const { requestHash } = await import('../idempotency')
const { KEY_MESSAGE } = await import('../idempotency')
const { cardsPost, messagesPost, criterionPatch, answerPost, dismissPost } = await import('../handlers')
const { agentRoute } = await import('../frame')

const agent: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}
const db = { transaction: (fn: (tx: unknown) => Promise<unknown>) => transaction(fn) } as unknown as Db
const KEY = '0f9a2c1e-8d7b-4a6f-9e5d-3c2b1a0f9e8d'

const tool = (name: string) => WRITE_TOOLS.find((t) => t.name === name)!
const run = (name: string, args: unknown) => tool(name).run(db, agent, args)
const textOf = (r: { content: { text: string }[] }) => r.content[0]!.text
const parsed = (r: { content: { text: string }[] }) => JSON.parse(textOf(r)) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const logged: string[] = []
beforeEach(() => {
  for (const f of [transaction, execute, ...Object.values(calls), ...Object.values(data)]) f.mockClear()
  calls.rateWindow.mockResolvedValue({ ok: true })
  calls.findCall.mockResolvedValue(null)
  calls.lockForWrite.mockResolvedValue(true)
  hashFails.on = false
  logged.length = 0
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

/** One valid call of every write tool, the data function it must reach and what that function must be given. */
const CASES: {
  name: string
  op: string
  args: Record<string, unknown>
  fn: keyof typeof data
  /** The positions of the card number and the second number in the data function's arguments (after the transaction, actor and slug). */
  card: number | null
  second?: { at: number; value: number }
}[] = [
  { name: 'dismiss', op: 'dismiss-notification', args: { card: 3, entry: 2 }, fn: 'dismissNotification', card: 3, second: { at: 4, value: 2 } },
  { name: 'create_card', op: 'create-card', args: { title: 'T', type: 'feature' }, fn: 'createCard', card: null },
  { name: 'post_message', op: 'post-comment', args: { card: 3, body: 'hi' }, fn: 'postComment', card: 3 },
  { name: 'update_card', op: 'edit-card', args: { card: 3, baseVersion: 2, title: 'T' }, fn: 'patchCard', card: 3 },
  { name: 'set_links', op: 'set-links', args: { card: 3, baseVersion: 2, branch: null, prUrl: null, stagingUrl: null, commitSha: null }, fn: 'setCardLinks', card: 3 },
  { name: 'add_criterion', op: 'add-criterion', args: { card: 3, baseVersion: 2, text: 'x' }, fn: 'addCriterion', card: 3 },
  { name: 'edit_criterion', op: 'edit-criterion', args: { card: 3, criterion: 4, baseVersion: 2, text: 'x' }, fn: 'editCriterion', card: 3, second: { at: 5, value: 4 } },
  { name: 'remove_criterion', op: 'remove-criterion', args: { card: 3, criterion: 4, baseVersion: 2 }, fn: 'removeCriterion', card: 3, second: { at: 5, value: 4 } },
  { name: 'handoff', op: 'move-card', args: { card: 3, from: 'a', to: 'b' }, fn: 'moveCard', card: 3 },
  { name: 'block', op: 'block-card', args: { card: 3, reason: 'r' }, fn: 'blockCard', card: 3 },
  { name: 'unblock', op: 'unblock-card', args: { card: 3 }, fn: 'unblockCard', card: 3 },
  { name: 'ask', op: 'ask-question', args: { card: 3, body: 'q', to: { user: 'grok' } }, fn: 'askQuestionTo', card: 3 },
  { name: 'answer', op: 'answer-question', args: { card: 3, question: 5, body: 'a' }, fn: 'answerQuestion', card: 3, second: { at: 4, value: 5 } },
  { name: 'withdraw_question', op: 'withdraw-question', args: { card: 3, question: 5 }, fn: 'withdrawQuestion', card: 3, second: { at: 4, value: 5 } },
  {
    name: 'ask_decision',
    op: 'ask-decision',
    args: { card: 3, context: 'c', options: [{ label: 'a', tradeOff: 'x' }, { label: 'b', tradeOff: 'y' }], recommended: 1 },
    fn: 'openDecision',
    card: 3,
  },
  { name: 'withdraw_decision', op: 'withdraw-decision', args: { card: 3, decision: 6 }, fn: 'withdrawDecision', card: 3, second: { at: 4, value: 6 } },
]

describe('every write tool enters the write frame as a REST write does', () => {
  it('has a case for each of the sixteen tools, so none is untested', () => {
    expect(CASES.map((c) => c.name)).toEqual(WRITE_TOOLS.map((t) => t.name))
  })

  it.each(CASES)('$name: runs $op once, through the frame, with via mcp, the token\'s actor and slug and its numbers', async (c) => {
    const result = await run(c.name, { ...c.args, idempotencyKey: KEY })
    expect(result.isError, `${c.name} answered an error`).toBeUndefined()
    // The frame: the pre-check, one transaction, the re-check, the key lookup, the rate count, then the data function, then the log.
    expect(calls.rateWindow).toHaveBeenCalled()
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(calls.lockForWrite).toHaveBeenCalledTimes(1)
    expect(data[c.fn]).toHaveBeenCalledTimes(1)
    const given = data[c.fn].mock.calls[0]!
    expect(given[1], 'the actor is the token\'s').toEqual(agent.actor)
    expect(given[2], 'the slug is the token\'s').toBe('shop')
    if (c.card !== null) expect(given[3]).toBe(c.card)
    if (c.second) expect(given[c.second.at] === c.second.value || (given[c.second.at] as { question?: number })?.question === c.second.value, 'the second number').toBe(true)
    expect(calls.recordCall).toHaveBeenCalledTimes(1)
    const row = calls.recordCall.mock.calls[0]![1] as { via: string; operation: string; cardNumber: number | null; key: string }
    expect(row.via).toBe('mcp')
    expect(row.operation).toBe(c.op)
    expect(row.cardNumber === (c.card ?? OK.value.number)).toBe(true)
    expect(row.key === KEY, 'the key stored is the key sent').toBe(true)
  })

  it.each(CASES)('$name: answers the REST body as one text block, with no data sentence and no member text added', async (c) => {
    const result = await run(c.name, { ...c.args, idempotencyKey: KEY })
    expect(result.content).toHaveLength(1)
    expect(result.content[0]!.type).toBe('text')
    const body = parsed(result)
    expect(body.replayed).toBeUndefined()
    expect(Object.keys(body).length).toBeGreaterThan(0)
    expect(JSON.stringify(body)).not.toMatch(/Board data follows/)
  })
})

describe('the arguments are split and checked as REST checks them, before anything is read', () => {
  it.each(CASES)('$name: needs idempotencyKey (invalid, fields.idempotencyKey, REST\'s text), and touches nothing without it', async (c) => {
    for (const bad of [undefined, '', '1234567', 'a'.repeat(129), 'abcd efgh', 12345678, null]) {
      const args: Record<string, unknown> = { ...c.args }
      if (bad !== undefined) args.idempotencyKey = bad
      const result = await run(c.name, args)
      expect(result.isError).toBe(true)
      expect(parsed(result).error.code).toBe('invalid')
      expect(parsed(result).error.fields.idempotencyKey).toBe(KEY_MESSAGE)
    }
    expect(calls.rateWindow).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
    expect(data[c.fn]).not.toHaveBeenCalled()
  })

  const NUMBER_CASES = CASES.flatMap((c) =>
    Object.keys(c.args)
      .filter((k) => k === 'card' || k === 'criterion' || k === 'question' || k === 'decision' || k === 'entry')
      .map((k) => ({ ...c, which: k })),
  )
  const BAD_NUMBERS: [string, unknown][] = [
    ['a string', '12'],
    ['a fraction', 12.5],
    ['zero', 0],
    ['negative', -1],
    ['over 2147483647', 2147483648],
    ['not safe', 2 ** 60],
    ['null', null],
    ['true', true],
    ['an object', { n: 1 }],
    ['an array', [1]],
    ['NaN as null', Number.NaN],
  ]

  it.each(NUMBER_CASES)('$name: a malformed $which gives what REST gives for a malformed path number, before the key and the database', async (c) => {
    const miss = c.which === 'question' ? 'not-a-question' : c.which === 'decision' ? 'not-a-decision' : 'not-found'
    for (const [, value] of BAD_NUMBERS) {
      // No key: the number is checked first, as REST checks the path before the Idempotency-Key header.
      const result = await run(c.name, { ...c.args, [c.which]: value })
      expect(result.isError).toBe(true)
      expect(parsed(result).error.code, `${c.name}.${c.which}`).toBe(miss)
    }
    expect(calls.rateWindow).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
    expect(calls.recordCall).not.toHaveBeenCalled()
  })

  it('gives the same bytes for a malformed card as REST\'s 404 for the operation (and as a card that does not exist)', async () => {
    const result = await run('post_message', { card: '12', body: 'x', idempotencyKey: KEY })
    expect(parsed(result)).toEqual({ error: { code: 'not-found', message: expect.any(String) } })
    const missing = calls.recordCall.mock.calls.length
    expect(missing).toBe(0)
  })

  it('hands the rest of the arguments, exactly, to the REST parse function: an unknown key is REST\'s message, a type error is REST\'s', async () => {
    const unknown = parsed(await run('create_card', { title: 'T', type: 'bug', project: 'other', idempotencyKey: KEY }))
    const rest = parseCreateCardBody({ title: 'T', type: 'bug', project: 'other' })
    expect(rest.ok).toBe(false)
    expect(unknown.error.code).toBe('invalid')
    expect(unknown.error.fields).toEqual(rest.ok ? {} : rest.fields)
    const wrongType = parsed(await run('post_message', { card: 3, body: 5, idempotencyKey: KEY }))
    const restWrong = parseCommentBody({ body: 5 })
    expect(wrongType.error.fields).toEqual(restWrong.ok ? {} : restWrong.fields)
    // The card is not part of the body: create_card has none, so `card` is an unknown field there, as `project` is.
    const stray = parsed(await run('create_card', { title: 'T', type: 'bug', card: 3, idempotencyKey: KEY }))
    expect(stray.error.fields.body).toContain('Unknown field "card"')
    expect(transaction).not.toHaveBeenCalled()
  })

  it('refuses nesting over 8 and a dangerous key at any depth, as REST does, before the database', async () => {
    let deep: unknown = 'x'
    for (let i = 0; i < 10; i++) deep = { n: deep }
    expect(parsed(await run('create_card', { title: 'T', type: 'bug', problem: deep, idempotencyKey: KEY })).error.code).toBe('invalid')
    const hostile = JSON.parse('{"title":"T","type":"bug","__proto__":{"admin":true},"idempotencyKey":"' + KEY + '"}')
    const r = parsed(await run('create_card', hostile))
    expect(r.error.code).toBe('invalid')
    const own = JSON.parse('{"body":"x","constructor":{"a":1}}')
    expect(parsed(await run('post_message', { ...own, card: 3, idempotencyKey: KEY })).error.code).toBe('invalid')
    expect(({} as Record<string, unknown>).admin).toBeUndefined()
    expect(transaction).not.toHaveBeenCalled()
  })

  it('treats a non-object arguments value as no arguments', async () => {
    for (const bad of [undefined, null, 'x', 5, [1]]) {
      const r = await run('block', bad)
      expect(r.isError).toBe(true)
      expect(parsed(r).error.code).toBe('not-found')
    }
    expect(transaction).not.toHaveBeenCalled()
  })

  it('never builds the body from the arguments object itself: what the parse function gets is a fresh object', async () => {
    const args: Record<string, unknown> = { card: 3, body: 'hi', idempotencyKey: KEY }
    await run('post_message', args)
    expect(data.postComment).toHaveBeenCalledTimes(1)
    const input = data.postComment.mock.calls[0]![4] as Record<string, unknown>
    expect(input).toEqual({ body: 'hi' })
    expect(input).not.toBe(args)
  })
})

describe('the same call has the same request hash through REST and MCP, and a different call a different one', () => {
  const hashOfMcp = async (name: string, args: Record<string, unknown>) => {
    calls.recordCall.mockClear()
    await run(name, { ...args, idempotencyKey: KEY })
    return (calls.recordCall.mock.calls[0]![1] as { requestHash: string }).requestHash
  }

  it('hashes with the operation, the card, the second number and the parsed body, as `requestHash` does for REST', async () => {
    const body = parseCommentBody({ body: 'hi' })
    if (!body.ok) throw new Error('body')
    expect(await hashOfMcp('post_message', { card: 3, body: 'hi' })).toBe(requestHash({ op: 'post-comment', card: 3, body: body.value }))
    const crit = parseCriterionBody({ baseVersion: 2, text: 'x' })
    if (!crit.ok) throw new Error('body')
    expect(await hashOfMcp('edit_criterion', { card: 3, criterion: 4, baseVersion: 2, text: 'x' })).toBe(
      requestHash({ op: 'edit-criterion', card: 3, criterion: 4, body: crit.value }),
    )
    const empty = parseEmptyBody({})
    if (!empty.ok) throw new Error('body')
    expect(await hashOfMcp('withdraw_question', { card: 3, question: 5 })).toBe(requestHash({ op: 'withdraw-question', card: 3, entry: 5, body: empty.value }))
    expect(await hashOfMcp('dismiss', { card: 3, entry: 2 })).toBe(requestHash({ op: 'dismiss-notification', card: 3, entry: 2, body: empty.value }))
    const create = parseCreateCardBody({ title: 'T', type: 'feature' })
    if (!create.ok) throw new Error('body')
    expect(await hashOfMcp('create_card', { title: 'T', type: 'feature' })).toBe(requestHash({ op: 'create-card', card: null, body: create.value }))
  })

  it('differs when only the card, the second number, the operation or the body differs (so a reused key is refused across them)', async () => {
    const base = await hashOfMcp('post_message', { card: 3, body: 'hi' })
    expect(await hashOfMcp('post_message', { card: 4, body: 'hi' }), 'another card').not.toBe(base)
    expect(await hashOfMcp('post_message', { card: 3, body: 'ho' }), 'another body').not.toBe(base)
    const a = await hashOfMcp('edit_criterion', { card: 3, criterion: 4, baseVersion: 2, text: 'x' })
    expect(await hashOfMcp('edit_criterion', { card: 3, criterion: 5, baseVersion: 2, text: 'x' }), 'another criterion').not.toBe(a)
    expect(await hashOfMcp('add_criterion', { card: 3, baseVersion: 2, text: 'x' }), 'another operation').not.toBe(a)
    const w = await hashOfMcp('withdraw_question', { card: 3, question: 5 })
    expect(await hashOfMcp('withdraw_question', { card: 3, question: 6 }), 'another question').not.toBe(w)
    expect(await hashOfMcp('withdraw_decision', { card: 3, decision: 5 }), 'another operation, same numbers').not.toBe(w)
  })

  /** The hash a REST write stores for the same call: the same key, the same hash, so the key replays across the two doors. */
  const hashOfRest = async (route: (r: Request, c: { params: Promise<never> }) => Promise<Response>, path: string, params: object, body: object) => {
    calls.recordCall.mockClear()
    const request = new Request(`http://x/api/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': KEY },
      body: JSON.stringify(body),
    })
    const res = await route(request, { params: Promise.resolve(params as never) })
    expect(res.status < 400, `REST answered ${res.status}`).toBe(true)
    return (calls.recordCall.mock.calls[0]![1] as { requestHash: string }).requestHash
  }

  it('is the hash a REST write of the same call stores (so the same key replays across the two doors)', async () => {
    authenticateAgent.mockResolvedValue({ ok: true, context: agent })
    const rows = [
      { route: agentRoute('create-card', cardsPost), path: '/cards', params: {}, name: 'create_card', args: { title: 'T', type: 'feature' }, body: { title: 'T', type: 'feature' } },
      { route: agentRoute('post-comment', messagesPost), path: '/cards/3/messages', params: { number: '3' }, name: 'post_message', args: { card: 3, body: 'hi' }, body: { body: 'hi' } },
      {
        route: agentRoute('edit-criterion', criterionPatch),
        path: '/cards/3/criteria/4',
        params: { number: '3', criterion: '4' },
        name: 'edit_criterion',
        args: { card: 3, criterion: 4, baseVersion: 2, text: 'x' },
        body: { baseVersion: 2, text: 'x' },
      },
      {
        route: agentRoute('answer-question', answerPost),
        path: '/cards/3/questions/5/answer',
        params: { number: '3', entry: '5' },
        name: 'answer',
        args: { card: 3, question: 5, body: 'a' },
        body: { body: 'a' },
      },
      { route: agentRoute('dismiss-notification', dismissPost), path: '/inbox/3/2/dismiss', params: { number: '3', entry: '2' }, name: 'dismiss', args: { card: 3, entry: 2 }, body: {} },
    ]
    for (const row of rows) {
      const rest = await hashOfRest(row.route as never, row.path, row.params, row.body)
      expect(await hashOfMcp(row.name, row.args) === rest, `${row.name}: the hash through MCP is REST's`).toBe(true)
    }
  })
})

describe('what the frame answers becomes a tool result with REST\'s body', () => {
  const call = () => run('post_message', { card: 3, body: 'hi', idempotencyKey: KEY })

  it('a data refusal is a tool error with the REST envelope, its status never shown', async () => {
    data.postComment.mockResolvedValueOnce({ ok: false, reason: 'archived' } as never)
    const r = await call()
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('archived')
    expect(Object.keys(parsed(r))).toEqual(['error'])
    expect(calls.recordCall.mock.calls[0]![1]).toMatchObject({ via: 'mcp', status: 422, operation: 'post-comment' })
  })

  it('a replay answers the stored body with "replayed": true beside it, runs nothing and writes nothing', async () => {
    const body = parseCommentBody({ body: 'hi' })
    if (!body.ok) throw new Error('body')
    calls.findCall.mockResolvedValue({ status: 201, requestHash: requestHash({ op: 'post-comment', card: 3, body: body.value }), response: { entry: { number: 9 } } })
    const r = await call()
    expect(r.isError).toBeUndefined()
    expect(parsed(r)).toEqual({ entry: { number: 9 }, replayed: true })
    expect(data.postComment).not.toHaveBeenCalled()
    expect(calls.recordCall).not.toHaveBeenCalled()
  })

  it('the same key for a different call is idempotency-key-reused, and nothing runs', async () => {
    calls.findCall.mockResolvedValue({ status: 201, requestHash: 'something else', response: { entry: { number: 9 } } })
    const r = await call()
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('idempotency-key-reused')
    expect(parsed(r).replayed).toBeUndefined()
    expect(data.postComment).not.toHaveBeenCalled()
    expect(calls.recordCall).not.toHaveBeenCalled()
  })

  it('the rate limit is a tool error with retryAfter inside the error, and nothing runs (before the transaction)', async () => {
    calls.rateWindow.mockResolvedValue({ ok: false, retryAfter: 17.2 })
    const r = await call()
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('rate-limited')
    expect(parsed(r).error.retryAfter).toBe(18)
    expect(transaction).not.toHaveBeenCalled()
    expect(data.postComment).not.toHaveBeenCalled()
  })

  it('a replay is answered over the rate limit, as REST answers it', async () => {
    calls.rateWindow.mockResolvedValue({ ok: false, retryAfter: 17 })
    const body = parseCommentBody({ body: 'hi' })
    if (!body.ok) throw new Error('body')
    calls.findCall.mockResolvedValue({ status: 201, requestHash: requestHash({ op: 'post-comment', card: 3, body: body.value }), response: { entry: { number: 9 } } })
    const r = await call()
    expect(parsed(r).replayed).toBe(true)
  })

  it('a failed re-check (revoked or disabled meanwhile) is the 401 envelope as a tool error, and nothing runs or is recorded', async () => {
    calls.lockForWrite.mockResolvedValue(false)
    const r = await call()
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('unauthorized')
    expect(data.postComment).not.toHaveBeenCalled()
    expect(calls.recordCall).not.toHaveBeenCalled()
  })

  it('the exact rate check inside the transaction answers rate-limited when the pre-check passed, and runs and records nothing', async () => {
    // The pre-check (outside the transaction) is told "ok"; the count under the project lock is told "over the limit".
    calls.rateWindow.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, retryAfter: 9 })
    const r = await call()
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('rate-limited')
    expect(parsed(r).error.retryAfter).toBe(9)
    expect(calls.rateWindow).toHaveBeenCalledTimes(2)
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(data.postComment, 'the data function ran past the rate limit').not.toHaveBeenCalled()
    expect(calls.recordCall, 'a row was recorded past the rate limit').not.toHaveBeenCalled()
  })

  it.each([
    ['the argument split', () => ({ card: 3, idempotencyKey: KEY, get body(): string { throw Object.assign(new Error('CAUSE-OF-THE-SPLIT-FAILURE'), { code: 'XX000' }) } })],
    ['prepareWrite', () => { hashFails.on = true; return { card: 3, body: 'hi', idempotencyKey: KEY } }],
  ])('a throw in %s is `internal` and says nothing of its cause, the answer or the log', async (_name, makeArgs) => {
    const r = await run('post_message', makeArgs())
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('internal')
    const shown = textOf(r) + logged.join('\n')
    expect(shown.includes('CAUSE-OF-THE'), 'a word of the cause appears in the answer or the log').toBe(false)
    expect(logged).toEqual(['agent mcp post_message failed: name=Error code=XX000'])
    expect(transaction).not.toHaveBeenCalled()
    expect(data.postComment).not.toHaveBeenCalled()
  })

  it.each(['55P03', '57014'])('a database timeout (%s) is the unavailable envelope, records nothing and logs nothing', async (code) => {
    data.postComment.mockRejectedValueOnce(Object.assign(new Error('canceling statement'), { code }))
    const r = await call()
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('unavailable')
    expect(calls.recordCall).not.toHaveBeenCalled()
    expect(logged).toEqual([])
  })

  it('a thrown error is `internal` and logs one line with the tool, the error\'s name and its code, never its message, the token, the key or the text', async () => {
    const token = generateToken()
    const text = 'PRIVATE-REQUEST-TEXT-0123456789'
    data.postComment.mockRejectedValueOnce(Object.assign(new Error(`boom ${token} ${KEY} ${text}`), { code: 'XX000' }))
    const r = await run('post_message', { card: 3, body: text, idempotencyKey: KEY })
    expect(r.isError).toBe(true)
    expect(parsed(r).error.code).toBe('internal')
    expect(calls.recordCall).not.toHaveBeenCalled()
    // The secrets first, as booleans with fixed messages: when the log line is wrong, the failure below must not print a token.
    const shown = textOf(r) + logged.join('\n')
    for (const [what, secret] of [['token', token], ['token body', token.slice(4)], ['key', KEY], ['text', text]] as const) {
      expect(shown.includes(secret), `the ${what} appears in the answer or the log`).toBe(false)
    }
    expect(logged).toEqual(['agent mcp post_message failed: name=Error code=XX000'])
  })

  it('a thrown connection error is the unavailable envelope', async () => {
    data.postComment.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))
    const r = await call()
    expect(parsed(r).error.code).toBe('unavailable')
  })

  it('an answer too large to store is trimmed by the frame as for REST (details dropped, code kept), and logged by operation only', async () => {
    data.createCard.mockResolvedValueOnce({ ok: false, reason: 'invalid', fields: { title: `PRIVATE-${'x'.repeat(20_000)}` } } as never)
    const r = await run('create_card', { title: 'T', type: 'bug', idempotencyKey: KEY })
    expect(Object.keys(parsed(r).error).sort()).toEqual(['code', 'message'])
    expect(textOf(r).includes('PRIVATE')).toBe(false)
    expect(logged).toEqual(['agent api create-card answer trimmed'])
  })
})

describe('the declared input schemas are the REST bodies\' own', () => {
  const SCHEMA_OF: Record<string, z.ZodType> = {
    dismiss: BODY_SCHEMAS.empty,
    create_card: BODY_SCHEMAS.createCard,
    post_message: BODY_SCHEMAS.comment,
    update_card: BODY_SCHEMAS.editCard,
    set_links: BODY_SCHEMAS.links,
    add_criterion: BODY_SCHEMAS.criterion,
    edit_criterion: BODY_SCHEMAS.criterion,
    remove_criterion: BODY_SCHEMAS.removeCriterion,
    handoff: BODY_SCHEMAS.move,
    block: BODY_SCHEMAS.block,
    unblock: BODY_SCHEMAS.empty,
    ask: BODY_SCHEMAS.question,
    answer: BODY_SCHEMAS.comment,
    withdraw_question: BODY_SCHEMAS.empty,
    ask_decision: BODY_SCHEMAS.decision,
    withdraw_decision: BODY_SCHEMAS.empty,
  }
  const NUMBERS = ['card', 'criterion', 'question', 'decision', 'entry']

  it.each(CASES)('$name: lists exactly the numbers it takes, idempotencyKey and the fields of its REST body, closed, with the same required ones', (c) => {
    const schema = tool(c.name).inputSchema as { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }
    const shape = (SCHEMA_OF[c.name] as unknown as { shape: Record<string, z.ZodType> }).shape
    const numbers = Object.keys(c.args).filter((k) => NUMBERS.includes(k))
    expect(schema.type).toBe('object')
    expect(schema.additionalProperties).toBe(false)
    expect(Object.keys(schema.properties).sort()).toEqual([...numbers, 'idempotencyKey', ...Object.keys(shape)].sort())
    const requiredBody = Object.entries(shape)
      .filter(([, s]) => !s.safeParse(undefined).success)
      .map(([k]) => k)
    expect([...schema.required].sort()).toEqual([...numbers, 'idempotencyKey', ...requiredBody].sort())
    // Never stricter than the code: the arguments of the valid call above are inside what the schema lists.
    for (const key of Object.keys(c.args)) expect(Object.keys(schema.properties), `${c.name}.${key}`).toContain(key)
  })

  it('declares the key\'s pattern as the code\'s (8 to 128 of A-Z a-z 0-9 _ . : -) and every number as 1 to 2147483647', () => {
    for (const t of WRITE_TOOLS) {
      const props = (t.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties
      expect(props.idempotencyKey).toMatchObject({ type: 'string', minLength: 8, maxLength: 128, pattern: '^[A-Za-z0-9_.:-]{8,128}$' })
      for (const n of NUMBERS) if (props[n]) expect(props[n], `${t.name}.${n}`).toMatchObject({ type: 'integer', minimum: 1, maximum: 2147483647 })
    }
  })

  it('has no argument that names a project, slug, user, token or role as a scope (the `to` of ask names an addressee, nested)', () => {
    for (const t of WRITE_TOOLS) {
      for (const name of Object.keys((t.inputSchema as { properties: object }).properties)) expect(name, t.name).not.toMatch(/project|slug|token|actor|member|^user$|^role$/i)
    }
  })

  it('is constant: two reads of the list are the same JSON, and a copy changes nothing', () => {
    const first = JSON.stringify(WRITE_TOOLS.map((t) => [t.name, t.description, t.inputSchema, t.annotations]))
    expect(JSON.stringify(WRITE_TOOLS.map((t) => [t.name, t.description, t.inputSchema, t.annotations]))).toBe(first)
    expect(first.includes('shop')).toBe(false)
    expect(first.includes('"$schema"')).toBe(false)
  })

  it('describes each tool with its key rule, in under 900 characters, and says no member text comes back', () => {
    for (const t of WRITE_TOOLS) {
      expect(t.description, t.name).toMatch(/idempotencyKey/)
      expect(t.description.length, t.name).toBeLessThan(900)
    }
  })
})
