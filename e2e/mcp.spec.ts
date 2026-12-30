import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect, test } from '@playwright/test'
import { createAgentWithToken, type TestAgent } from './support/agent-api.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'

// The MCP route's read tools (task A10-1) through the SDK's own client, against a production build and the local stack, in the
// 2026-07-28 revision and in the 2025 era's. The token is a throwaway made for each test, sent in a header by a custom `fetch`
// and never printed. What the route must not do is looked at on every answer: no session id, no stream, no CORS header.

let agent: TestAgent

test.beforeEach(async () => {
  agent = await createAgentWithToken()
})
test.afterEach(async () => {
  await agent.remove()
})

type Seen = { method: string; status: number; contentType: string | null; session: string | null; cors: string | null }

function connect(mode: 'legacy' | 'auto' | { pin: '2026-07-28' }, token: string) {
  const seen: Seen[] = []
  const client = new Client({ name: 'e2e', version: '1' }, { versionNegotiation: { mode } })
  const transport = new StreamableHTTPClientTransport(new URL(`${E2E_ORIGIN}/api/mcp`), {
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set('authorization', `Bearer ${token}`)
      const res = await fetch(url, { ...init, headers })
      seen.push({
        method: init?.method ?? 'GET',
        status: res.status,
        contentType: res.headers.get('content-type'),
        session: res.headers.get('mcp-session-id'),
        cors: res.headers.get('access-control-allow-origin'),
      })
      return res
    },
  })
  return { client, transport, seen }
}

for (const [label, mode] of [['2026-07-28', { pin: '2026-07-28' as const }], ['auto', 'auto' as const], ['2025 era (legacy)', 'legacy' as const]] as const) {
  test(`the SDK client in ${label} mode lists the seven read tools, calls whoami and inbox, and meets no session, stream or CORS header`, async () => {
    const { client, transport, seen } = connect(mode, agent.token)
    try {
      await client.connect(transport)
      const listed = await client.listTools()
      expect(listed.tools.map((t) => t.name)).toEqual(['whoami', 'inbox', 'list_cards', 'get_card', 'get_card_text', 'get_criteria', 'get_messages'])
      const me = await client.callTool({ name: 'whoami', arguments: {} })
      const blocks = me.content as { type: string; text: string }[]
      expect(blocks).toHaveLength(2)
      expect(JSON.parse(blocks[1]!.text).agent.handle).toBe(agent.handle)
      expect(me.structuredContent).toBeUndefined()
      const inbox = await client.callTool({ name: 'inbox', arguments: {} })
      expect(inbox.isError).toBeFalsy()
      const unknown = await client.callTool({ name: 'delete_everything', arguments: {} }).then(
        () => 'answered',
        (e: Error) => e.message,
      )
      expect(unknown).not.toBe('answered')
      expect(unknown).not.toContain('delete_everything')
    } finally {
      await client.close().catch(() => undefined)
    }
    expect(seen.length).toBeGreaterThan(0)
    for (const s of seen.filter((x) => x.method === 'POST')) {
      expect(s.session).toBeNull()
      expect(s.cors).toBeNull()
      // An answer with a body is JSON; a notification is a 202 with no body and no type.
      if (s.status === 202) continue
      expect(s.status).toBe(200)
      expect(s.contentType ?? '').toContain('application/json')
    }
    // A boolean with a fixed message: a failure must not print the token (CI logs of this repository are public).
    expect(JSON.stringify(seen).includes(agent.token), 'the token appears in what the client saw').toBe(false)
  })
}

test('a bad argument is a tool error the model can read, and an argument the schema does not list is refused', async () => {
  const { client, transport } = connect({ pin: '2026-07-28' }, agent.token)
  try {
    await client.connect(transport)
    const bad = await client.callTool({ name: 'get_card', arguments: { card: 'one' } })
    expect(bad.isError).toBe(true)
    const extra = await client.callTool({ name: 'list_cards', arguments: { project: 'someone-elses' } })
    expect(extra.isError).toBe(true)
    const code = (r: { content: unknown }) => (JSON.parse((r.content as { text: string }[])[0]!.text) as { error: { code: string } }).error.code
    expect(code(extra)).toBe('invalid')
    const missing = await client.callTool({ name: 'get_card', arguments: { card: 999999 } })
    expect(missing.isError).toBe(true)
    expect(code(missing)).toBe('not-found')
  } finally {
    await client.close().catch(() => undefined)
  }
})

test('subscriptions/listen is refused at once, with no stream held open', async ({ request }) => {
  const started = Date.now()
  const res = await request.post('/api/mcp', {
    headers: {
      Authorization: `Bearer ${agent.token}`,
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'subscriptions/listen',
      Accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'subscriptions/listen',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        notifications: { toolsListChanged: true },
      },
    },
    timeout: 10_000,
  })
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(res.headers()['content-type'] ?? '').not.toContain('text/event-stream')
  expect(res.headers()['content-type'] ?? '').toContain('application/json')
  expect(res.headers()['mcp-session-id']).toBeUndefined()
  const body = await res.json()
  expect(body.error).toBeTruthy()
})

test('a request with an Origin never reaches a tool, even with a valid token', async ({ request }) => {
  const res = await request.post('/api/mcp', {
    headers: { Authorization: `Bearer ${agent.token}`, Origin: 'http://127.0.0.1:3226', 'Content-Type': 'application/json' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })
  expect(res.status()).toBe(403)
  expect((await res.json()).error.code).toBe('forbidden-origin')
})
