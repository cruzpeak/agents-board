import 'server-only'
import { ProtocolError, ProtocolErrorCode, Server, type Tool } from '@modelcontextprotocol/server'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import type { Db } from '@/lib/db/types'
import { describeHead } from '../frame'
import { READ_TOOLS, type ToolDefinition } from './read-tools'
import { WRITE_TOOLS } from './write-tools'
import { SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from './text'

// One MCP server instance per request (the SDK's factory contract: nothing is kept between two requests). It is built for ONE
// authenticated agent, which the tools close over: the agent's ids reach a tool through that closure and nowhere else (never the
// SDK's `authInfo`, whose type asks for a token), and no tool takes a project, a user or a token as an argument. The low-level
// `Server` is used, not `McpServer.registerTool`, so the SDK hands a tool the raw `arguments` and does not validate them with a zod
// message of its own: `read-args.ts` checks them with REST's rules and answers with REST's envelope.

/** The tools in the order `tools/list` shows them: the reads, then the writes. `wait_for_reply` (task A10-3) joins this list. */
export const TOOLS: readonly ToolDefinition[] = Object.freeze([...READ_TOOLS, ...WRITE_TOOLS])

const byName: ReadonlyMap<string, ToolDefinition> = new Map(TOOLS.map((tool) => [tool.name, tool]))

/** The `tools/list` answer: constants only, a fresh object each time, identical for every token. */
export function listedTools(): Tool[] {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    // A copy through JSON: the schemas are plain data, and what a caller does to the answer never reaches the constant.
    inputSchema: JSON.parse(JSON.stringify(tool.inputSchema)) as Tool['inputSchema'],
    annotations: { ...tool.annotations },
  }))
}

/** What the SDK reports out of band (a rejected request, a failure serving one): the error's name and code, never its message, which can quote the request. */
export const logProtocolError = (error: unknown): void => {
  console.error(`agent mcp protocol error: ${describeHead(error)}`)
}

export function buildMcpServer(db: Db, agent: AgentContext): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS })
  server.onerror = logProtocolError
  server.setRequestHandler('tools/list', () => ({ tools: listedTools() }))
  server.setRequestHandler('tools/call', (request) => {
    const tool = typeof request.params.name === 'string' ? byName.get(request.params.name) : undefined
    // The answer for a name that is not a tool (-32602): this handler does not echo the name. That holds for this path only: the SDK's own
    // protocol errors, which come before any handler, quote the caller's `Mcp-Method`, `MCP-Protocol-Version`, `Mcp-Name`/`params.name`
    // and claimed revision back to the same authenticated caller as JSON. Accepted (specs/features/agents.md, "What the SDK says back
    // about a request"); nothing stored and no token is in those answers, and `logProtocolError` logs the error's name and code only.
    if (tool === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown tool.')
    return tool.run(db, agent, request.params.arguments)
  })
  return server
}
