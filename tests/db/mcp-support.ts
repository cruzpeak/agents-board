import { handleMcpWith } from '@/lib/agent-api/mcp/handle'
import type { Db } from '@/lib/db/types'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import type { Tx } from './threads-support'

// Helpers for the MCP route's database tests: a request of the 2026-07-28 revision (or of the 2025 era) run through the route's own
// steps with the transaction as the database (`handleMcpWith`, which shares every step with the route), and the reading of a tool
// answer. Tokens are throwaway values made by the code under test, kept in memory and never printed.

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'db-test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}
const ACCEPT = 'application/json, text/event-stream'

export type McpInit = { token?: string; headers?: Record<string, string>; era?: 'modern' | 'legacy' }

/** A POST to /api/mcp: one JSON-RPC request, the 2026-07-28 envelope by default. */
export function mcpRequest(method: string, params: Record<string, unknown> | undefined, init: McpInit = {}, id: number = 1): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: ACCEPT, ...(init.headers ?? {}) }
  if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`
  let body: Record<string, unknown>
  if (init.era === 'legacy') {
    body = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }
  } else {
    headers['mcp-protocol-version'] = '2026-07-28'
    headers['mcp-method'] = method
    if (typeof params?.name === 'string') headers['mcp-name'] = params.name
    body = { jsonrpc: '2.0', id, method, params: { _meta: META, ...(params ?? {}) } }
  }
  return new Request('http://x/api/mcp', { method: 'POST', headers, body: JSON.stringify(body) })
}

/** Runs the route the way it runs: authentication, then the origin check, the body and the SDK. */
export const mcpCall = (tx: Tx, method: string, params: Record<string, unknown> | undefined, init: McpInit = {}) =>
  handleMcpWith(tx as unknown as AuthDb & Db, mcpRequest(method, params, init))

/** `tools/call` of one tool. */
export const callTool = (tx: Tx, token: string | undefined, name: string, args: Record<string, unknown> = {}, init: McpInit = {}) =>
  mcpCall(tx, 'tools/call', { name, arguments: args }, { ...init, token })

export type ToolAnswer = { isError: boolean; blocks: string[]; data: Record<string, any> | null; error: { code: string; message: string; [k: string]: unknown } | null } // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * A tool answer read apart: the text blocks, the JSON of the second block of a read (after the data sentence) or the only block of a
 * write, or the envelope of the first block of a failure.
 */
export async function answer(res: Response): Promise<ToolAnswer> {
  const body = (await res.json()) as { result?: { content: { type: string; text: string }[]; isError?: boolean } }
  const content = body.result?.content ?? []
  const blocks = content.map((c) => c.text)
  const isError = body.result?.isError === true
  if (isError) return { isError, blocks, data: null, error: JSON.parse(blocks[0]!).error }
  return { isError, blocks, data: JSON.parse(blocks[blocks.length - 1]!), error: null }
}
