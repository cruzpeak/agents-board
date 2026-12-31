import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import type { Db } from '@/lib/db/types'
import { handleMcp } from './handle'
import { SERVER_INSTRUCTIONS } from './text'

// The protocol layer of the MCP route, with no database: the order of a request (Origin, size, body, then the SDK), both protocol
// eras, a refused `subscriptions/listen`, an unknown tool, and what a thrown error leaves in the log. The tools' own answers
// against real data are in tests/db/mcp-*.test.ts.

const agentA: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}
const agentB: AgentContext = { ...agentA, slug: 'other', projectId: '55555555-5555-4555-8555-555555555555' }

const TOKEN_LIKE = 'aoa_SECRETSECRETSECRETSECRETSECRETSECRET1234'

// The exact tool list, written out here and not derived from the code: a tool added or dropped fails this file.
const READS = ['whoami', 'inbox', 'list_cards', 'get_card', 'get_card_text', 'get_criteria', 'get_messages']
const WRITES = [
  'dismiss',
  'create_card',
  'post_message',
  'update_card',
  'set_links',
  'add_criterion',
  'edit_criterion',
  'remove_criterion',
  'handoff',
  'block',
  'unblock',
  'ask',
  'answer',
  'withdraw_question',
  'ask_decision',
  'withdraw_decision',
]
const LISTED = [...READS, ...WRITES]

let transactions = 0
let failWith: unknown = new Error(`password=hunter2 ${TOKEN_LIKE}`)
const db = {
  transaction: async () => {
    transactions++
    throw failWith
  },
} as unknown as Db

const logged: string[] = []
const everythingElse: string[] = []

beforeEach(() => {
  transactions = 0
  logged.length = 0
  everythingElse.length = 0
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
  for (const level of ['log', 'warn', 'info', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void everythingElse.push(`${level}: ${a.map(String).join(' ')}`))
})
afterEach(() => vi.restoreAllMocks())

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}
const ACCEPT = 'application/json, text/event-stream'

function post(body: unknown, headers: Record<string, string> = {}, raw?: string): Request {
  return new Request('http://x/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: ACCEPT, ...headers },
    body: raw ?? JSON.stringify(body),
  })
}

/** A request of the 2026-07-28 revision: the version, the method and the name in headers and the envelope in `_meta`. */
function modern(method: string, params: Record<string, unknown> = {}, id: number | string = 1, extra: Record<string, string> = {}): Request {
  const name = typeof params.name === 'string' ? params.name : undefined
  return post(
    { jsonrpc: '2.0', id, method, params: { _meta: META, ...params } },
    { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}), ...extra },
  )
}

/** A request of the 2025 era: no envelope. */
function legacy(method: string, params: Record<string, unknown> | undefined, id: number | string = 1, headers: Record<string, string> = {}): Request {
  return post({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }, headers)
}

const INIT = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } }

async function json(res: Response): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return JSON.parse(await res.text()) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** What every answer of this route must not have: a session, a stream, a CORS header. */
function expectPlain(res: Response) {
  expect(res.headers.get('mcp-session-id')).toBeNull()
  expect(res.headers.get('access-control-allow-origin')).toBeNull()
  expect(res.headers.get('content-type') ?? '').not.toContain('text/event-stream')
}

describe('the order of a request after authentication', () => {
  it('refuses any Origin with 403 forbidden-origin before anything is read', async () => {
    for (const origin of ['https://evil.example', 'null', '', 'http://127.0.0.1:3220']) {
      const res = await handleMcp(db, agentA, modern('tools/list', {}, 1, { origin }))
      expect(res.status, JSON.stringify(origin)).toBe(403)
      expect(await res.text()).toBe('{"error":{"code":"forbidden-origin","message":"This endpoint does not take requests from a web page."}}')
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('does not read the body for a request with an Origin', async () => {
    const request = post({ a: 1 }, { origin: 'https://evil.example' })
    const res = await handleMcp(db, agentA, request)
    expect(res.status).toBe(403)
    expect(request.bodyUsed).toBe(false)
  })

  it('refuses a body type that is not application/json (a browser form post) with 415', async () => {
    const request = new Request('http://x/api/mcp', { method: 'POST', headers: { 'content-type': 'text/plain', accept: ACCEPT }, body: '{}' })
    expect((await handleMcp(db, agentA, request)).status).toBe(415)
    const noType = new Request('http://x/api/mcp', { method: 'POST', headers: { accept: ACCEPT }, body: '{}' })
    expect((await handleMcp(db, agentA, noType)).status).toBe(415)
  })

  it('refuses a declared body over 64 KB with 413 before reading it', async () => {
    const request = post({}, { 'content-length': '65537' })
    const res = await handleMcp(db, agentA, request)
    expect(res.status).toBe(413)
    expect(request.bodyUsed).toBe(false)
  })

  it('refuses a streamed body over 64 KB with 413 and a body in several chunks that stays under with 200', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(65_536) })
    expect((await handleMcp(db, agentA, post(null, {}, big))).status).toBe(413)
    const chunks = [new TextEncoder().encode('{"jsonrpc":"2.0",'), new TextEncoder().encode('"id":1,"method":"tools/list","params":{}}')]
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(c)
        controller.close()
      },
    })
    const chunked = new Request('http://x/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT }, body: stream, duplex: 'half' } as RequestInit)
    expect((await handleMcp(db, agentA, chunked)).status).toBe(200)
  })

  it('refuses a batch (an array), a scalar, an empty body and invalid UTF-8 with 400 bad-json, with the same bytes', async () => {
    const answers = new Set<string>()
    for (const raw of ['[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]', '3', '"x"', 'null', '', '{"a":']) {
      const res = await handleMcp(db, agentA, post(null, {}, raw))
      expect(res.status, raw).toBe(400)
      answers.add(await res.text())
    }
    expect(answers.size).toBe(1)
    const invalid = new Request('http://x/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT }, body: new Uint8Array([0x7b, 0xff, 0x7d]) })
    expect((await handleMcp(db, agentA, invalid)).status).toBe(400)
  })

  it('leaves the SDK its own answers for protocol mistakes: a missing version header, a mismatched method, an Accept without both types', async () => {
    // (`modern()` always sets the version header, so the missing-header case is built by hand.)
    const missing = post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: META } }, { 'mcp-method': 'tools/list' })
    const a = await handleMcp(db, agentA, missing)
    expect(a.status).toBe(400)
    expect((await json(a)).error.code).toBe(-32020)
    const mismatch = post({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: META } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' })
    const b = await handleMcp(db, agentA, mismatch)
    expect(b.status).toBe(400)
    expect((await json(b)).error.code).toBe(-32020)
    const nameMismatch = modern('tools/call', { name: 'whoami', arguments: {} }, 4, { 'mcp-name': 'inbox' })
    expect((await handleMcp(db, agentA, nameMismatch)).status).toBe(400)
  })
})

describe('the 2026-07-28 revision', () => {
  it('answers tools/list with the read and write tools as JSON, no session and no stream', async () => {
    const res = await handleMcp(db, agentA, modern('tools/list'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expectPlain(res)
    const body = await json(res)
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual(LISTED)
    expect(body.result.resultType).toBe('complete')
    for (const tool of body.result.tools) {
      if (READS.includes(tool.name)) expect(tool.annotations, tool.name).toEqual({ readOnlyHint: true, openWorldHint: false })
      else {
        const onlyAdds = ['create_card', 'post_message', 'ask', 'ask_decision'].includes(tool.name)
        expect(tool.annotations, tool.name).toEqual({ readOnlyHint: false, destructiveHint: !onlyAdds, idempotentHint: true, openWorldHint: false })
      }
    }
    expect(transactions).toBe(0)
  })

  it('answers server/discover with the instructions and the one supported revision, and the same bytes for two projects', async () => {
    const a = await handleMcp(db, agentA, modern('server/discover'))
    const b = await handleMcp(db, agentB, modern('server/discover'))
    const [ta, tb] = [await a.text(), await b.text()]
    expect(ta).toBe(tb)
    const body = JSON.parse(ta)
    expect(body.result.supportedVersions).toEqual(['2026-07-28'])
    expect(body.result.instructions).toBe(SERVER_INSTRUCTIONS)
    expect(body.result.capabilities).toEqual({ tools: {} })
    expect(ta).not.toContain('shop')
    expect(ta).not.toContain('other')
  })

  it('answers tools/list with identical bytes for two tokens in two projects', async () => {
    const a = await (await handleMcp(db, agentA, modern('tools/list'))).text()
    const b = await (await handleMcp(db, agentB, modern('tools/list'))).text()
    expect(a).toBe(b)
  })

  it('refuses subscriptions/listen at once with a JSON-RPC error and never opens a stream', async () => {
    const started = Date.now()
    const res = await handleMcp(db, agentA, modern('subscriptions/listen', { notifications: { toolsListChanged: true } }))
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(res.headers.get('content-type')).toContain('application/json')
    expectPlain(res)
    expect(JSON.parse(text).error).toBeTruthy()
    expect(JSON.parse(text).result).toBeUndefined()
  })

  it('does not know the events stream, resources, prompts or ping', async () => {
    for (const method of ['events/stream', 'resources/list', 'prompts/list', 'resources/read', 'completion/complete', 'ping']) {
      const res = await handleMcp(db, agentA, modern(method))
      expect(res.headers.get('content-type'), method).toContain('application/json')
      expect((await json(res)).error, method).toBeTruthy()
    }
  })

  it('says what ping answers on each leg: method not found on the 2026-07-28 leg, an empty result on the 2025 leg', async () => {
    const newer = await handleMcp(db, agentA, modern('ping'))
    expect((await json(newer)).error.code).toBe(-32601)
    const older = await handleMcp(db, agentA, legacy('ping', undefined))
    expect(older.status).toBe(200)
    expect((await json(older)).result).toEqual({})
  })

  it('answers an unknown tool with the SDK error -32602 and does not echo the name', async () => {
    const res = await handleMcp(db, agentA, modern('tools/call', { name: 'delete_everything', arguments: {} }))
    const text = await res.text()
    expect(JSON.parse(text).error.code).toBe(-32602)
    expect(text).not.toContain('delete_everything')
  })

  it('answers arguments that are not an object with the SDK error and no echo of them', async () => {
    const res = await handleMcp(db, agentA, modern('tools/call', { name: 'whoami', arguments: 'TOP-SECRET-ARGUMENT' }))
    const text = await res.text()
    expect(JSON.parse(text).error.code).toBe(-32602)
    expect(text).not.toContain('TOP-SECRET-ARGUMENT')
  })

  it('takes a notification with 202 and no body', async () => {
    const res = await handleMcp(db, agentA, post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { _meta: META, requestId: 1 } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'notifications/cancelled' }))
    expect(res.status).toBe(202)
    expect(await res.text()).toBe('')
  })
})

describe('the 2025 revision and earlier (served without a session, and without a stream)', () => {
  it('answers initialize with the server, the instructions and no Mcp-Session-Id', async () => {
    const res = await handleMcp(db, agentA, legacy('initialize', INIT))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expectPlain(res)
    const body = await json(res)
    expect(body.result.instructions).toBe(SERVER_INSTRUCTIONS)
    expect(body.result.serverInfo.name).toBe('agents-board')
    expect(body.result.capabilities).toEqual({ tools: {} })
  })

  it('takes notifications/initialized with 202, then lists and calls tools with no _meta and no session', async () => {
    const note = await handleMcp(db, agentA, post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-11-25' }))
    expect(note.status).toBe(202)
    expectPlain(note)
    const list = await handleMcp(db, agentA, legacy('tools/list', undefined, 2, { 'mcp-protocol-version': '2025-11-25' }))
    expect(list.status).toBe(200)
    expect(list.headers.get('content-type')).toContain('application/json')
    expectPlain(list)
    expect((await json(list)).result.tools.map((t: { name: string }) => t.name)).toEqual(LISTED)
    // A call whose card is not a number never reaches the database.
    const call = await handleMcp(db, agentA, legacy('tools/call', { name: 'get_card', arguments: { card: '12' } }, 3, { 'mcp-protocol-version': '2025-11-25' }))
    expect(call.status).toBe(200)
    expectPlain(call)
    expect((await json(call)).result.isError).toBe(true)
    expect(transactions).toBe(0)
  })

  it('answers tools/list for a legacy client with the same tools as for a modern one', async () => {
    const old = (await json(await handleMcp(db, agentA, legacy('tools/list', undefined, 1, { 'mcp-protocol-version': '2025-11-25' })))).result.tools
    const current = (await json(await handleMcp(db, agentA, modern('tools/list')))).result.tools
    expect(old).toEqual(current)
  })

  it('answers an unknown tool with -32602', async () => {
    const res = await handleMcp(db, agentA, legacy('tools/call', { name: 'nope', arguments: {} }, 5, { 'mcp-protocol-version': '2025-11-25' }))
    expect((await json(res)).error.code).toBe(-32602)
  })

  it('keeps Accept as the SDK checks it: both types, else 406', async () => {
    const res = await handleMcp(db, agentA, legacy('initialize', INIT, 1, { accept: 'application/json' }))
    expect(res.status).toBe(406)
  })

  it('logs one transport error once, not once for the transport and once for the server', async () => {
    logged.length = 0
    await handleMcp(db, agentA, legacy('initialize', INIT, 1, { accept: 'application/json' }))
    // The SDK chains the transport's errors to the server's `onerror`: setting both would log the same error twice.
    expect(logged.length).toBeLessThanOrEqual(1)
    const again = new Set(logged)
    expect(again.size).toBe(logged.length)
  })
})

describe('the arguments of a read tool', () => {
  const call = async (name: string, args: unknown, version: 'modern' | 'legacy' = 'modern') => {
    const request = version === 'modern' ? modern('tools/call', { name, arguments: args }) : legacy('tools/call', { name, arguments: args }, 1, { 'mcp-protocol-version': '2025-11-25' })
    const res = await handleMcp(db, agentA, request)
    expect(res.status).toBe(200)
    expectPlain(res)
    return (await json(res)).result as { isError?: boolean; content: { type: string; text: string }[] }
  }
  const envelope = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text).error as { code: string; message: string; fields?: Record<string, string> }

  it('refuses a card that is not a number with the same answer as a card that does not exist, before any database read', async () => {
    const answers = new Set<string>()
    for (const card of ['12', 12.5, 0, -1, 2147483648, 1e21, null, true, [1], { a: 1 }, undefined]) {
      const r = await call('get_card', card === undefined ? {} : { card })
      expect(r.isError, String(card)).toBe(true)
      expect(envelope(r).code, String(card)).toBe('not-found')
      answers.add(r.content[0]!.text)
    }
    expect(answers.size).toBe(1)
    expect([...answers][0]).toContain('There is no such card in this project.')
    expect(transactions).toBe(0)
  })

  it.each([
    ['get_card', { card: 1, project: 'other' }],
    ['get_card', { card: 1, slug: 'other' }],
    ['whoami', { user: 'x' }],
    ['inbox', { __proto__x: 1 }],
    ['list_cards', { waiting: 'me' }],
    ['get_messages', { card: 1, token: 'x' }],
  ])('refuses an argument nobody declared on %s: %j', async (name, args) => {
    const r = await call(name, args)
    expect(r.isError).toBe(true)
    expect(envelope(r).code).toBe('invalid')
    expect(envelope(r).fields!.query).toMatch(/^(Unknown argument|This tool takes no arguments)/)
    expect(transactions).toBe(0)
  })

  it('gives the list arguments the same refusals as the REST query, all together', async () => {
    const r = await call('list_cards', { stage: 'Not A Key', waitingOnMe: 'yes', after: 'garbage', limit: 0 })
    expect(r.isError).toBe(true)
    const e = envelope(r)
    expect(e.code).toBe('invalid')
    expect(Object.keys(e.fields!).sort()).toEqual(['after', 'limit', 'stage', 'waitingOnMe'])
    expect(e.fields!.limit).toBe('Give a number from 1 to 100.')
    expect(e.fields!.after).toBe('Give the next value of an earlier answer, unchanged.')
    expect(transactions).toBe(0)
  })

  it.each([
    ['inbox', { limit: 101 }],
    ['inbox', { limit: 1.5 }],
    ['inbox', { limit: '5' }],
    ['inbox', { limit: null }],
    ['inbox', { after: 5 }],
    ['get_messages', { card: 1, since: -1 }],
    ['get_messages', { card: 1, since: 2147483648 }],
    ['get_messages', { card: 1, since: '1' }],
    ['get_criteria', { card: 1, after: 'bm90LWEtY3Vyc29y' }],
  ])('refuses %s %j as invalid before the database', async (name, args) => {
    const r = await call(name, args)
    expect(r.isError).toBe(true)
    expect(envelope(r).code).toBe('invalid')
    expect(transactions).toBe(0)
  })

  it('refuses a field that is not one of the six texts', async () => {
    for (const field of ['title', 'Problem', '', 3, undefined]) {
      const r = await call('get_card_text', field === undefined ? { card: 1 } : { card: 1, field })
      expect(envelope(r).code).toBe('invalid')
      expect(envelope(r).fields!.field).toContain('technicalApproach')
    }
    expect(transactions).toBe(0)
  })

  it('answers both eras the same', async () => {
    const a = await call('get_card', { card: '1' }, 'modern')
    const b = await call('get_card', { card: '1' }, 'legacy')
    // The envelope around the result differs by revision (`resultType`, `_meta`); the content and `isError` do not.
    expect({ content: a.content, isError: a.isError }).toEqual({ content: b.content, isError: b.isError })
  })
})

describe('a failure inside a tool', () => {
  const call = async (name: string, args: unknown) => {
    const res = await handleMcp(db, agentA, modern('tools/call', { name, arguments: args }))
    return { status: res.status, text: await res.text() }
  }

  it('answers internal with no word of the cause, and logs the tool, the error name and its code only', async () => {
    failWith = new Error(`password=hunter2 ${TOKEN_LIKE} select * from agent_tokens`)
    const { status, text } = await call('inbox', { limit: 5 })
    expect(status).toBe(200)
    const result = JSON.parse(text).result
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0].text).error.code).toBe('internal')
    expect(logged).toEqual(['agent mcp inbox failed: name=Error code=none'])
    for (const line of [...logged, text]) {
      expect(line).not.toContain('hunter2')
      expect(line).not.toContain(TOKEN_LIKE)
      expect(line).not.toContain('agent_tokens')
    }
    expect(everythingElse).toEqual([])
  })

  it('answers unavailable for a statement the database gave up on, and for a connection that could not be reached', async () => {
    for (const code of ['57014', '55P03', 'ECONNREFUSED', 'CONNECTION_CLOSED', '08006']) {
      logged.length = 0
      failWith = Object.assign(new Error(`secret ${TOKEN_LIKE}`), { code })
      const { text } = await call('list_cards', {})
      expect(JSON.parse(JSON.parse(text).result.content[0].text).error.code, code).toBe('unavailable')
      expect(logged, code).toEqual([`agent mcp list_cards failed: name=Error code=${code}`])
    }
  })

  it('finds the code through a cause, as the REST frame does', async () => {
    failWith = new Error('wrapped', { cause: Object.assign(new Error(`x ${TOKEN_LIKE}`), { code: '57014' }) })
    const { text } = await call('get_messages', { card: 3 })
    expect(JSON.parse(JSON.parse(text).result.content[0].text).error.code).toBe('unavailable')
    expect(logged.join('\n')).not.toContain(TOKEN_LIKE)
  })
})

describe('an argument named __proto__, constructor or prototype', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    for (const era of ['modern', 'legacy'] as const) {
      it(`is refused as invalid before the SDK sees it: ${key}, ${era} leg, no database read`, async () => {
        // JSON.parse makes `__proto__` an own property, as a real request body does.
        const raw = `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":${era === 'modern' ? `{"_meta":${JSON.stringify(META)},` : '{'}"name":"list_cards","arguments":{"${key}":{"slug":"other"}}}}`
        const headers: Record<string, string> = era === 'modern' ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'list_cards' } : {}
        const res = await handleMcp(db, agentA, post(null, headers, raw))
        expect(res.status).toBe(200)
        const body = await json(res)
        expect(body.id).toBe(7)
        expect(body.result.isError).toBe(true)
        expect(JSON.parse(body.result.content[0].text).error.code).toBe('invalid')
        expect(transactions).toBe(0)
        expectPlain(res)
      })
    }
  }

  it('does not refuse the same words as values, or as keys of an ordinary call', async () => {
    failWith = new Error('stop here')
    const res = await handleMcp(db, agentA, modern('tools/call', { name: 'list_cards', arguments: { stage: 'constructor' } }))
    expect(res.status).toBe(200)
    expect(transactions).toBe(1) // it reached the tool, which reached the database
  })
})

describe('what the SDK says back about a request (accepted, decision 61)', () => {
  // The SDK's own protocol errors quote what the caller sent, to that caller, as JSON: the Mcp-Method header and the method it
  // mismatches, MCP-Protocol-Version and the revision claimed in `_meta`, Mcp-Name and `params.name`. Nothing stored and no token is in
  // those answers, and the log line holds the error's name and code only.
  const MARK = (what: string) => `MARKER${what}Z9`
  const modernHeaders = (over: Record<string, string>) => ({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list', ...over })
  const listBody = (meta: Record<string, unknown> = META) => ({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } })

  it('echoes a header value that disagrees with the body, and a claimed revision, in the answer to that request only', async () => {
    const cases: [string, Request][] = [
      ['METHOD', post(listBody(), modernHeaders({ 'mcp-method': MARK('METHOD') }))],
      ['VERSION', post(listBody(), modernHeaders({ 'mcp-protocol-version': MARK('VERSION') }))],
      ['CLAIM', post(listBody({ ...META, 'io.modelcontextprotocol/protocolVersion': MARK('CLAIM') }), modernHeaders({ 'mcp-protocol-version': MARK('CLAIM') }))],
      ['NAME', post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name: 'whoami', arguments: {} } }, modernHeaders({ 'mcp-method': 'tools/call', 'mcp-name': MARK('NAME') }))],
    ]
    for (const [what, request] of cases) {
      const res = await handleMcp(db, agentA, request)
      expect(res.status, what).toBe(400)
      const text = await res.text()
      expect(text, what).toContain(MARK(what))
      for (const [other] of cases.filter(([o]) => o !== what)) expect(text, `${what} carries ${other}`).not.toContain(MARK(other))
      expect(text).not.toContain(TOKEN_LIKE)
      expect(text).not.toContain(agentA.slug)
    }
    // A later request does not see an earlier one's words.
    const later = await (await handleMcp(db, agentA, modern('tools/list'))).text()
    for (const what of ['METHOD', 'VERSION', 'CLAIM', 'NAME']) expect(later).not.toContain(MARK(what))
  })

  it('never echoes an unknown method or an unknown tool, and logs name and code only', async () => {
    for (const request of [
      modern('MARKERUNKNOWNMETHOD'),
      modern('tools/call', { name: 'MARKERUNKNOWNTOOL', arguments: {} }),
      legacy('MARKERUNKNOWNMETHOD', undefined),
      legacy('tools/call', { name: 'MARKERUNKNOWNTOOL', arguments: {} }),
    ]) {
      const text = await (await handleMcp(db, agentA, request)).text()
      expect(text).not.toContain('MARKERUNKNOWN')
    }
    expect([...logged, ...everythingElse].join('\n')).not.toContain('MARKER')
    for (const line of logged) expect(line).toMatch(/^agent mcp [a-z_ ]*failed: name=\w+ code=\S+$|^agent mcp protocol error: name=\w+ code=\S+$/)
  })
})
