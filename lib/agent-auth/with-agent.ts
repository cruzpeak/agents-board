import 'server-only'
import { authenticateAgent, type AgentContext } from './authenticate'

// The only way to write a route handler that serves `/api/v1/` or `/api/mcp`: the wrapper calls `authenticateAgent(request)`
// FIRST, answers 401 or 503 itself when that fails, and calls the handler only with the authenticated context and makes its response safe for a cache (`safeForTokens`). The handler never
// sees an unauthenticated request. The proxy does not run for these paths, so this is the only check.
//
// Every function `withAgent` returns is recorded in a module-private WeakSet (`isAgentRoute`), which nothing outside this module
// can add to (a property or a `Symbol.for` brand could be set by hand). `tests/agent-routes.test.ts` imports every file under
// `app/` that can serve an agent address and fails when an exported method handler is not in the set.

const agentRoutes = new WeakSet<object>()

type RouteContext<P> = { params: Promise<P> }

export type AgentHandler<P> = (request: Request, agent: AgentContext, route: RouteContext<P>) => Response | Promise<Response>

/**
 * What the handler's response says about caching and variation, made safe for a response that depends on the token:
 * - no `Cache-Control`: `no-store`;
 * - one that allows a shared cache (`public`, `s-maxage`): replaced by `private, no-store`, since a shared cache is keyed by URL,
 *   not by token, and would hand one agent's answer to another;
 * - any other value the handler chose on purpose (`no-cache`, `private, max-age=5`, `no-store`) is kept;
 * - `Vary: Authorization` is always there, added to an existing `Vary` (or kept if it already names `Authorization` or is `*`).
 * The answers of a failed authentication do not pass through here: they stay as `responses.ts` makes them.
 */
function safeForTokens(response: Response): Response {
  // A new Response: the headers of one made by `fetch` or `Response.redirect` are immutable.
  const headers = new Headers(response.headers)
  const cache = headers.get('cache-control')
  if (cache === null) headers.set('Cache-Control', 'no-store')
  else if (/(^|[\s,])(public|s-maxage)\b/i.test(cache)) headers.set('Cache-Control', 'private, no-store')
  const vary = headers.get('vary')
  if (vary === null || vary.trim() === '') headers.set('Vary', 'Authorization')
  else if (!vary.split(',').some((v) => ['*', 'authorization'].includes(v.trim().toLowerCase()))) headers.set('Vary', `${vary}, Authorization`)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export function withAgent<P = Record<string, never>>(handler: AgentHandler<P>) {
  const route = async (request: Request, routeContext: RouteContext<P>): Promise<Response> => {
    const auth = await authenticateAgent(request)
    if (!auth.ok) return auth.response
    return safeForTokens(await handler(request, auth.context, routeContext))
  }
  agentRoutes.add(route)
  return route
}

/** True for a function made by `withAgent` in this module instance. */
export function isAgentRoute(value: unknown): boolean {
  return typeof value === 'function' && agentRoutes.has(value)
}
