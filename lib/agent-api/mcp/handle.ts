import 'server-only'
import { WebStandardStreamableHTTPServerTransport, createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server'
import { unstable_rethrow } from 'next/navigation'
import { authenticateWith, type AgentContext, type AuthDb } from '@/lib/agent-auth/authenticate'
import type { Db } from '@/lib/db/types'
import { declaredTooLarge, readJsonBody } from '../body'
import { edgeResponse } from '../errors'
import { describeHead } from '../frame'
import { BODY_READ_MS } from '../limits'
import { invalidResult } from './results'
import { buildMcpServer, logProtocolError } from './server'

// The MCP route's request, after `withAgent` has authenticated it (specs/features/agents.md, "The MCP server"). The order is fixed:
//   1. authentication (`withAgent`, before this function): 401 or 503;
//   2. `Origin`: any request that carries the header is a web page, and none is a caller of this endpoint: 403 (decision 62);
//   3. the declared size (413), then the whole body, read here and not by the SDK: `application/json` (415), at most 64 KB (413),
//      within 10 s (408), a strict UTF-8 JSON object (400, a batch included). These are the REST envelope: they happen before any
//      MCP processing and are the same code REST uses;
//   4. the SDK, handed the parsed body: protocol checks (`Accept`, `MCP-Protocol-Version`, `Mcp-Method`), then the tool.
// Stateless, JSON only, no stream: a modern (2026-07-28) request goes to `createMcpHandler` with `responseMode: 'json'`, and
// `maxSubscriptions: 0` makes `subscriptions/listen` answer at once with a JSON-RPC error instead of opening a stream. A 2025-era
// request (no `_meta` envelope) goes to a one-request transport with `enableJsonResponse`: no `Mcp-Session-Id` is issued and no
// event stream is opened. The entry's own `legacy: 'stateless'` leg answers in a single-event SSE body; this leg exists to avoid it.

/** Nothing the SDK says about itself is logged (its messages can quote a request): omitted methods discard (`SdkLogger`). */
const SILENT = {}

async function modernServe(db: Db, agent: AgentContext, request: Request, parsedBody: unknown): Promise<Response> {
  const handler = createMcpHandler(() => buildMcpServer(db, agent), {
    responseMode: 'json',
    legacy: 'reject',
    maxSubscriptions: 0,
    logger: SILENT,
    onerror: logProtocolError,
  })
  return handler.fetch(request, { parsedBody })
}

async function legacyServe(db: Db, agent: AgentContext, request: Request, parsedBody: unknown): Promise<Response> {
  const server = buildMcpServer(db, agent)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  // No `transport.onerror` of ours: `connect` chains the transport's errors to `server.onerror` (set in `buildMcpServer`), and
  // setting both logged one error twice.
  await server.connect(transport)
  try {
    return await transport.handleRequest(request, { parsedBody })
  } finally {
    await transport.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  }
}

const PROTO_KEYS = ['__proto__', 'constructor', 'prototype']

/**
 * A `tools/call` whose `arguments` has an own key `__proto__`, `constructor` or `prototype` is refused here, as the tool error
 * `invalid` that a tool gives for an undeclared argument. The SDK would drop `__proto__` before a tool saw it, which is harmless
 * (no tool takes a project or a user) but hides the attempt; refusing it says so. Every other mistake is the SDK's or the tool's.
 */
function refuseProtoKey(parsed: unknown): Response | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const message = parsed as { id?: unknown; method?: unknown; params?: unknown }
  if (message.method !== 'tools/call' || typeof message.params !== 'object' || message.params === null) return null
  const args = (message.params as { arguments?: unknown }).arguments
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null
  if (!PROTO_KEYS.some((key) => Object.prototype.hasOwnProperty.call(args, key))) return null
  if (typeof message.id !== 'string' && typeof message.id !== 'number') return null
  const result = invalidResult({ query: 'Unknown argument.' })
  return Response.json({ jsonrpc: '2.0', id: message.id, result }, { headers: { 'cache-control': 'no-store' } })
}

/** Steps 2 to 4 for an authenticated agent. */
export async function handleMcp(db: Db, agent: AgentContext, request: Request): Promise<Response> {
  if (request.headers.has('origin')) return edgeResponse('forbidden-origin')
  const tooLarge = declaredTooLarge(request)
  if (tooLarge) return tooLarge
  const body = await readJsonBody(request, { deadlineMs: BODY_READ_MS })
  if (!body.ok) return body.response
  const refused = refuseProtoKey(body.value)
  if (refused) return refused
  try {
    return (await isLegacyRequest(request, body.value))
      ? await legacyServe(db, agent, request, body.value)
      : await modernServe(db, agent, request, body.value)
  } catch (error) {
    unstable_rethrow(error)
    console.error(`agent mcp failed: ${describeHead(error)}`)
    return edgeResponse('internal')
  }
}

/** The same steps with the database handle passed in and `authenticateWith`: how `tests/db/` runs the route (as `handleWith` does for REST). */
export async function handleMcpWith(db: AuthDb & Db, request: Request): Promise<Response> {
  const auth = await authenticateWith(db, request)
  if (!auth.ok) return auth.response
  return handleMcp(db, auth.context, request)
}
