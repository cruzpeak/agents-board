import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/proxy', () => ({ updateSession: vi.fn() }))

const { config } = await import('../proxy')

// A matcher source is path-to-regexp: `/(group)` is a slash then a regex group.
const matcher = new RegExp(`^${config.matcher[0]}$`)
const guarded = (path: string) => matcher.test(path)

const NOT_GUARDED = [
  '/_next/static/chunks/a.js',
  '/_next/static/css/b.css',
  '/_next/image',
  '/favicon.ico',
  '/api/health',
  // The agent API: a bearer token, never the cookie session. Every route under it authenticates itself.
  '/api/v1/me',
  '/api/v1/cards/12',
  '/api/mcp',
]

const GUARDED = [
  '/',
  '/projects',
  '/sign-in',
  '/no-access',
  '/api/healthz',
  '/api/health/extra',
  '/api/health-admin',
  '/sign-in.txt',
  '/favicon.icox',
  '/favicon.ico/x',
  '/_next/staticx',
  '/_next/static',
  '/_next/imagex',
  '/_next/image/x',
  '/x;.png',
  '/projects/a.txt',
  '/projects/a.png',
  '/robots.xml',
  '/font.woff',
  '/api/other',
  '/api/web/cards/a/1/stamp',
  // The stamp routes of the pages that refresh (task A9b): the browser's own reads, guarded like the card's, in every spelling.
  '/api/web/projects/a/stamp',
  '/api/web/decisions/stamp',
  '/api/web/inbox/stamp',
  '/api/web/projects/a/stamp/',
  '/api/web/decisions/stamp/',
  '/api/web/inbox/stamp/',
  '/API/web/inbox/stamp',
  '/api/WEB/decisions/stamp',
  '/api/web//decisions/stamp',
  '/api/web/projects/a/../v1/me',
  // Encoded look-alikes of the new paths: a dot, a slash or the slash before `web` written as %XX stay guarded, and none reaches a public path.
  '/api/web/projects/a/%2e%2e/v1/me',
  '/api/web/projects/a/%2E%2E/v1/me',
  '/api/web/projects/%2e%2e/%2e%2e/v1/me',
  '/api/web/projects/a%2Fstamp',
  '/api/web%2Fdecisions/stamp',
  '/api/web%2Fprojects/a/stamp',
  '/api%2Fweb/decisions/stamp',
  '/api%2Fweb%2Fdecisions%2Fstamp',
  '/api%2fweb/inbox/stamp',
  '/api/web/decisions%2Fstamp',
  '/api/web/inbox/stamp%2F',
  '/api/web/%2e%2e/v1/me',
  '/api/web/%2e%2e/mcp',
  '/api/web/decisions/stamp%00',
  // Look-alikes of the agent API paths, and a different case: matching is case-sensitive (decision 40).
  '/api/v1',
  '/api/v1x',
  '/api/v1x/me',
  '/api/v2/me',
  '/xapi/v1/me',
  '/api/mcp/',
  '/api/mcp/x',
  '/api/mcpx',
  '/API/v1/me',
  '/api/V1/me',
  '/API/V1/me',
  '/api/MCP',
]

describe('proxy matcher', () => {
  it('skips only the exact internals, the public routes and the agent API', () => {
    for (const p of NOT_GUARDED) expect(guarded(p), p).toBe(false)
  })

  it('guards look-alikes and everything else', () => {
    for (const p of GUARDED) expect(guarded(p), p).toBe(true)
  })
})

// The check above builds its own regular expression. Next builds the real one from the same source with path-to-regexp
// (build/analysis/get-page-static-info.js, `getMiddlewareMatchers`) and applies it as `new RegExp(matcher.regexp)`
// (shared/lib/router/utils/middleware-route-matcher.js). path-to-regexp's default is case-insensitive, but only the
// `source` of its result is kept and the flags are dropped, so the matching is case-sensitive. This runs the real
// compiler, so it breaks if a Next upgrade changes that.
describe('proxy matcher as Next compiles it', () => {
  const require = createRequire(import.meta.url)
  const { getMiddlewareMatchers } = require('next/dist/build/analysis/get-page-static-info') as {
    getMiddlewareMatchers: (matcher: string[], nextConfig: object) => { regexp: string }[]
  }
  const compiled = getMiddlewareMatchers(config.matcher, {})
  const runs = (path: string) => compiled.some((m) => new RegExp(m.regexp).exec(path) !== null)

  it('has no flags, so it is case-sensitive', () => {
    expect(compiled).toHaveLength(1)
    expect(compiled[0]!.regexp).toBeTypeOf('string')
    expect(new RegExp(compiled[0]!.regexp).flags).toBe('')
  })

  it('skips the same paths and guards the same paths', () => {
    for (const p of NOT_GUARDED) expect(runs(p), p).toBe(false)
    for (const p of GUARDED) expect(runs(p), p).toBe(true)
  })

  it('guards a path made to look like a different case of a skipped one', () => {
    for (const p of ['/API/V1/me', '/Api/Mcp', '/API/HEALTH', '/FAVICON.ICO', '/_NEXT/static/a.js']) expect(runs(p), p).toBe(true)
  })
})
