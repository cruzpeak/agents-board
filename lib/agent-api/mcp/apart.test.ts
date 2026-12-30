import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import type { Db } from '@/lib/db/types'
import { REST_READ_BUDGET, MCP_READ_BUDGET } from '../read-limits'

// Two guards that the route's other tests cannot see, with the data layer replaced (no database here):
//   1. nothing of one request's agent reaches the next request (on both protocol legs);
//   2. every read tool passes `MCP_READ_BUDGET` to its operation, never the REST budget.

const budgets: Record<string, unknown[]> = {}
const refused = { ok: false, refusal: { ok: false, reason: 'not-found' } }

vi.mock('../ops', async (importOriginal) => {
  const original = await importOriginal<typeof import('../ops')>()
  const spy = (name: string) =>
    vi.fn(async (...args: unknown[]) => {
      ;(budgets[name] ??= []).push(args[args.length - 1])
      return refused
    })
  return { ...original, getCardOp: spy('getCardOp'), inboxOp: spy('inboxOp'), listCardsOp: spy('listCardsOp'), listCriteriaOp: spy('listCriteriaOp'), listEntriesOp: spy('listEntriesOp') }
})
vi.mock('../frame', async (importOriginal) => {
  const original = await importOriginal<typeof import('../frame')>()
  // The read transaction is the handle itself: no database, and the operations are the mocks above.
  return { ...original, inReadTransaction: async (db: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(db) }
})
vi.mock('@/lib/agent-auth/me', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/agent-auth/me')>()
  return {
    ...original,
    describeAgent: async (_tx: unknown, agent: AgentContext) => {
      if (describeFails) throw describeFails
      return { agent: { handle: `handle-of-${agent.slug}` }, project: { slug: agent.slug } }
    },
  }
})
let describeFails: unknown = null

const { handleMcp } = await import('./handle')
const { READ_TOOLS } = await import('./read-tools')

const agent = (slug: string): AgentContext => ({ actor: { id: `u-${slug}` }, projectId: `p-${slug}`, slug, tokenId: `t-${slug}`, memberId: `m-${slug}` })
const db = {} as Db

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

function callTool(leg: 'modern' | 'legacy', name: string, args: Record<string, unknown> = {}): Request {
  if (leg === 'legacy') return new Request('http://x/api/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
  return new Request('http://x/api/mcp', {
    method: 'POST',
    headers: { ...HEADERS, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name, arguments: args } }),
  })
}

beforeEach(() => {
  describeFails = null
  for (const key of Object.keys(budgets)) delete budgets[key]
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

describe('one request\'s agent never reaches another request', () => {
  for (const leg of ['modern', 'legacy'] as const) {
    it(`${leg} leg: whoami as one agent, then as another, then as the first again, each sees only its own`, async () => {
      const seen: string[] = []
      for (const slug of ['shop-a', 'shop-b', 'shop-a', 'shop-c']) {
        const res = await handleMcp(db, agent(slug), callTool(leg, 'whoami'))
        expect(res.status).toBe(200)
        const text = await res.text()
        seen.push(JSON.parse(text).result.content[1].text as string)
        expect(text).toContain(`handle-of-${slug}`)
        for (const other of ['shop-a', 'shop-b', 'shop-c'].filter((s) => s !== slug)) expect(text, `${leg} ${slug} saw ${other}`).not.toContain(other)
      }
      expect(seen[0]).toBe(seen[2])
      expect(seen[0]).not.toBe(seen[1])
    })
  }
})

describe('whoami fails as GET /api/v1/me does', () => {
  it('answers unavailable (503 in REST) for any failure of its read, a timeout or not, and logs the name and code only', async () => {
    const logged: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
    for (const code of ['23505', '57014', 'ECONNREFUSED', undefined]) {
      describeFails = Object.assign(new Error('secret message'), code ? { code } : {})
      const result = await READ_TOOLS.find((t) => t.name === 'whoami')!.run(db, agent('shop-a'), {})
      expect(result.isError, String(code)).toBe(true)
      expect(JSON.parse(result.content[0]!.text).error.code, String(code)).toBe('unavailable')
    }
    expect(logged.join('\n')).not.toContain('secret message')
  })
})

describe('every read tool passes the MCP budget to its operation', () => {
  const calls: [string, string, Record<string, unknown>][] = [
    ['inbox', 'inboxOp', {}],
    ['list_cards', 'listCardsOp', {}],
    ['get_card', 'getCardOp', { card: 1 }],
    ['get_card_text', 'getCardOp', { card: 1, field: 'problem' }],
    ['get_criteria', 'listCriteriaOp', { card: 1 }],
    ['get_messages', 'listEntriesOp', { card: 1 }],
  ]

  it('covers every tool that reads through an operation with a budget', () => {
    expect(calls.map(([tool]) => tool).sort()).toEqual(READ_TOOLS.map((t) => t.name).filter((n) => n !== 'whoami').sort())
  })

  for (const [tool, op, args] of calls) {
    it(`${tool} passes MCP_READ_BUDGET to ${op}, not the REST budget`, async () => {
      const result = await READ_TOOLS.find((t) => t.name === tool)!.run(db, agent('shop-a'), args)
      expect(result.content.length).toBeGreaterThan(0)
      const passed = budgets[op] ?? []
      expect(passed.length, `${op} was not called`).toBeGreaterThan(0)
      for (const budget of passed) {
        expect(budget).toEqual(MCP_READ_BUDGET)
        expect(budget).not.toEqual(REST_READ_BUDGET)
      }
    })
  }
})
