// Paths the route guard lets through without a session. The guard is a
// convenience: every server action and data function checks the user itself.
const PUBLIC = ['/sign-in', '/no-access', '/api/health']

// The agent API. These are never reached with the browser's cookie session: every route under them calls
// `authenticateAgent` (lib/agent-auth/) first. `/api/mcp` is exactly that path (no trailing slash, nothing after it).
const MCP = '/api/mcp'
const API_V1 = '/api/v1/'

/** `/api/v1/` followed by at least one segment, none of them empty, `.` or `..`, and no percent-encoding. Case-sensitive. */
function isAgentApiPath(pathname: string): boolean {
  if (!pathname.startsWith(API_V1)) return false
  const rest = pathname.slice(API_V1.length)
  if (rest.includes('%')) return false
  return rest.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

export function isPublicPath(pathname: string): boolean {
  return PUBLIC.some((p) => pathname === p || pathname === `${p}/`) || pathname === MCP || isAgentApiPath(pathname)
}
