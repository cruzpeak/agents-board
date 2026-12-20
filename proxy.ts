import type { NextRequest } from 'next/server'
import { updateSession } from '@/lib/supabase/proxy'

export function proxy(request: NextRequest) {
  return updateSession(request)
}

export const config = {
  // Not guarded, and nothing else: Next's static assets and image optimizer,
  // the favicon, the health route, which must answer with no cookies and
  // even when Supabase Auth is unreachable, and the agent API: everything under
  // `/api/v1/` and exactly `/api/mcp`. The agent API takes a bearer token, never
  // the cookie session, and every route under it calls `authenticateAgent`
  // (lib/agent-auth/) first; skipping the proxy also saves a Supabase Auth call
  // on every agent request. Without this the proxy would answer 401 to every
  // `/api/*` request that has no cookie. Each is anchored exactly (matching is
  // case-sensitive: tests/proxy-matcher.test.ts compiles it the way Next does).
  // `public/` holds no files, so there is no extension rule; add an exact path
  // here if a public file is ever added.
  matcher: ['/((?!_next/static/|_next/image$|favicon\\.ico$|api/health$|api/v1/|api/mcp$).*)'],
}
