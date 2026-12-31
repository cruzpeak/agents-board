import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { generateToken } from '@/lib/agent-auth/token'
import type { Db } from '@/lib/db/types'

// The write tools through the route's own steps (`handleMcp`), on both protocol eras, with the write frame's entry replaced by a
// spy: what reaches `executeWrite` (the agent of THIS request, `via: 'mcp'`, the operation and the numbers), what a refused request
// never reaches it with, and what a thrown error leaves in the answer and the log. The frame itself is tested in write-frame.test.ts
// and against real rows in tests/db/mcp-writes.test.ts. No assertion here prints a token, a key or request text when it fails.

const executeWrite = vi.fn()
vi.mock('../write-frame', async (original) => ({
  ...(await original<typeof import('../write-frame')>()),
  executeWrite: (...a: unknown[]) => executeWrite(...a),
}))

const { handleMcp } = await import('./handle')

const agentA: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}
const agentB: AgentContext = {
  actor: { id: '66666666-6666-4666-8666-666666666666' },
  projectId: '55555555-5555-4555-8555-555555555555',
  slug: 'other',
  tokenId: '77777777-7777-4777-8777-777777777777',
  memberId: '88888888-8888-4888-8888-888888888888',
}
const db = { transaction: async () => Promise.reject(new Error('a write tool must not reach the database here')) } as unknown as Db
const KEY = '0f9a2c1e-8d7b-4a6f-9e5d-3c2b1a0f9e8d'

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}
const ACCEPT = 'application/json, text/event-stream'
type Era = 'modern' | 'legacy'
const ERAS: Era[] = ['modern', 'legacy']

function toolCall(era: Era, name: string, args: unknown, headers: Record<string, string> = {}): Request {
  const base = { 'content-type': 'application/json', accept: ACCEPT, ...headers }
  if (era === 'legacy') {
    return new Request('http://x/api/mcp', {
      method: 'POST',
      headers: { ...base, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
  }
  return new Request('http://x/api/mcp', {
    method: 'POST',
    headers: { ...base, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name, arguments: args } }),
  })
}

type Result = { isError?: boolean; content: { type: string; text: string }[] }
async function resultOf(res: Response): Promise<{ status: number; body: Record<string, any>; result: Result; text: string }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = await res.text()
  const body = JSON.parse(text) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  return { status: res.status, body, result: body.result as Result, text }
}

const logged: string[] = []
const elsewhere: string[] = []
beforeEach(() => {
  executeWrite.mockReset()
  executeWrite.mockResolvedValue({ status: 201, body: { entry: { number: 7 }, tagged: { users: [], roles: [] } }, replayed: false })
  logged.length = 0
  elsewhere.length = 0
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
  for (const level of ['log', 'warn', 'info', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void elsewhere.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

describe.each(ERAS)('a write tool call on the %s revision', (era) => {
  it('enters the frame once with the request\'s own agent, via mcp, the operation, the numbers and the key, and answers the REST body as one text block', async () => {
    const res = await handleMcp(db, agentA, toolCall(era, 'post_message', { card: 3, body: 'hi', idempotencyKey: KEY }))
    const { status, result } = await resultOf(res)
    expect(status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('mcp-session-id')).toBeNull()
    expect(result.isError).toBeUndefined()
    expect(result.content).toHaveLength(1)
    expect(JSON.parse(result.content[0]!.text)).toEqual({ entry: { number: 7 }, tagged: { users: [], roles: [] } })
    expect(executeWrite).toHaveBeenCalledTimes(1)
    const [givenDb, givenAgent, prepared] = executeWrite.mock.calls[0]!
    expect(givenDb).toBe(db)
    expect(givenAgent).toBe(agentA)
    expect(prepared.spec).toMatchObject({ op: 'post-comment', via: 'mcp', card: 3 })
    expect(prepared.key === KEY).toBe(true)
    expect(prepared.body).toEqual({ body: 'hi' })
  })

  it('gives each request its own agent: A then B then A, never the one before', async () => {
    for (const agent of [agentA, agentB, agentA, agentB]) {
      executeWrite.mockClear()
      await handleMcp(db, agent, toolCall(era, 'block', { card: 3, reason: 'r', idempotencyKey: KEY }))
      expect(executeWrite).toHaveBeenCalledTimes(1)
      expect(executeWrite.mock.calls[0]![1] === agent, `the agent of the request ${agent.slug}`).toBe(true)
    }
  })

  it('maps the frame\'s answers: a replay, a refusal and a rate limit, each as the tool result and never a protocol error', async () => {
    executeWrite.mockResolvedValueOnce({ status: 201, body: { entry: { number: 7 } }, replayed: true })
    const replay = await resultOf(await handleMcp(db, agentA, toolCall(era, 'post_message', { card: 3, body: 'hi', idempotencyKey: KEY })))
    expect(JSON.parse(replay.result.content[0]!.text)).toEqual({ entry: { number: 7 }, replayed: true })
    executeWrite.mockResolvedValueOnce({ status: 422, body: { error: { code: 'archived', message: 'm' } }, replayed: false })
    const refused = await resultOf(await handleMcp(db, agentA, toolCall(era, 'post_message', { card: 3, body: 'hi', idempotencyKey: KEY })))
    expect(refused.result.isError).toBe(true)
    expect(JSON.parse(refused.result.content[0]!.text).error.code).toBe('archived')
    executeWrite.mockResolvedValueOnce({ status: 429, body: { error: { code: 'rate-limited', message: 'm' } }, replayed: false, retryAfter: 12, edge: 'rate-limited' })
    const limited = await resultOf(await handleMcp(db, agentA, toolCall(era, 'post_message', { card: 3, body: 'hi', idempotencyKey: KEY })))
    expect(limited.body.error).toBeUndefined()
    expect(JSON.parse(limited.result.content[0]!.text).error.retryAfter).toBe(12)
  })

  it('never reaches the frame for arguments REST would refuse: a malformed number, a missing key, an unknown field, a body not valid', async () => {
    const refused: [string, unknown, string][] = [
      ['post_message', { card: '3', body: 'hi', idempotencyKey: KEY }, 'not-found'],
      ['answer', { card: 3, question: 0, body: 'x', idempotencyKey: KEY }, 'not-a-question'],
      ['withdraw_decision', { card: 3, decision: 'x', idempotencyKey: KEY }, 'not-a-decision'],
      ['post_message', { card: 3, body: 'hi' }, 'invalid'],
      ['create_card', { title: 'T', type: 'bug', project: 'other', idempotencyKey: KEY }, 'invalid'],
      ['create_card', { title: 5, type: 'bug', idempotencyKey: KEY }, 'invalid'],
    ]
    for (const [name, args, code] of refused) {
      const { result } = await resultOf(await handleMcp(db, agentA, toolCall(era, name, args)))
      expect(result.isError, name).toBe(true)
      expect(JSON.parse(result.content[0]!.text).error.code, name).toBe(code)
    }
    expect(executeWrite).not.toHaveBeenCalled()
  })

  it('refuses an own __proto__, constructor or prototype argument at the route, as the tool error invalid, before the SDK and the frame', async () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const args = `{"card":3,"body":"x","idempotencyKey":"${KEY}","${key}":{"admin":true}}`
      const request = toolCall(era, 'post_message', {})
      const text = (await request.text()).replace('"arguments":{}', `"arguments":${args}`)
      const hostile = new Request(request.url, { method: 'POST', headers: request.headers, body: text })
      const { result } = await resultOf(await handleMcp(db, agentA, hostile))
      expect(result.isError, key).toBe(true)
      expect(JSON.parse(result.content[0]!.text).error.code, key).toBe('invalid')
    }
    expect(executeWrite).not.toHaveBeenCalled()
  })

  it('refuses any Origin before the body and the frame', async () => {
    const res = await handleMcp(db, agentA, toolCall(era, 'post_message', { card: 3, body: 'hi', idempotencyKey: KEY }, { origin: 'https://evil.example' }))
    expect(res.status).toBe(403)
    expect(executeWrite).not.toHaveBeenCalled()
  })

  it('has no tool for what an agent may not do: each name is an unknown tool (-32602) and reaches nothing', async () => {
    for (const name of ['approve', 'approve_card', 'send_back', 'pick', 'pick_option', 'archive_card', 'restore_card', 'remove_text', 'add_member', 'create_token', 'update_settings', 'create_project']) {
      const { body } = await resultOf(await handleMcp(db, agentA, toolCall(era, name, { card: 3, idempotencyKey: KEY })))
      expect(body.error?.code, name).toBe(-32602)
    }
    expect(executeWrite).not.toHaveBeenCalled()
  })

  it('answers a thrown error as `internal`, logs the tool, the error\'s name and code and nothing else, and says nothing of it', async () => {
    const token = generateToken()
    const text = 'PRIVATE-REQUEST-TEXT-0123456789'
    executeWrite.mockRejectedValue(Object.assign(new Error(`boom ${token} ${KEY} ${text} select * from cards`), { code: 'XX000' }))
    const { result, text: wire } = await resultOf(await handleMcp(db, agentA, toolCall(era, 'post_message', { card: 3, body: text, idempotencyKey: KEY })))
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0]!.text).error.code).toBe('internal')
    // The secrets first, as booleans with fixed messages: when a log line is wrong, the failures below must not print a token.
    const shown = wire + logged.join('\n') + elsewhere.join('\n')
    for (const [what, secret] of [['token', token], ['token body', token.slice(4)], ['key', KEY], ['text', text], ['statement', 'select * from']] as const) {
      expect(shown.includes(secret), `the ${what} appears in the answer or the log`).toBe(false)
    }
    expect(logged).toEqual(['agent mcp post_message failed: name=Error code=XX000'])
    expect(elsewhere).toEqual([])
  })

  it('answers a thrown connection error as unavailable', async () => {
    executeWrite.mockRejectedValue(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))
    const { result } = await resultOf(await handleMcp(db, agentA, toolCall(era, 'block', { card: 3, reason: 'r', idempotencyKey: KEY })))
    expect(JSON.parse(result.content[0]!.text).error.code).toBe('unavailable')
  })
})
