import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isReadOp } from '@/lib/agent-api/frame'
import { isWriteRoute } from '@/lib/agent-api/write-frame'
import { isAgentRoute } from '@/lib/agent-auth/with-agent'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import {
  addressOf,
  apiRoutes,
  couldServeAgentAddress,
  exportedNames,
  findReachable,
  forbiddenServed,
  routeMatches,
  type ApiRoute,
  type Forbidden,
  forbiddenRouterDirectories,
  isRefusalOfUnexportedMethod,
  isRouteFile,
  listAppEntries,
  NAMED_BARE_V1_FALLBACKS,
  pagesManifestUnexpected,
  sourceOfManifestKey,
  unshadowedOnAgentAddress,
} from './support/agent-routes'

// Every file that can serve an agent address (`/api/v1/...`, exactly `/api/mcp`) must authenticate through `withAgent`
// (lib/agent-auth/with-agent.ts), because the proxy does not run for those addresses (specs/features/agents.md). The address of a file
// is its folder under `app/` without route groups and slots, with `[x]` as a wildcard, so a route in `app/(group)/api/v1/` or
// `app/api/[version]/` is checked as well as one in `app/api/v1/`. Every such file must be a `route`, and every method it exports
// must be a function made by `withAgent`; nothing reachable from it may import the cookie session. This looks at the exports and
// the import graph, not at the source text.

const root = path.resolve(import.meta.dirname, '..')
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

/** The MCP route (task A10). It is the one route on an agent address that is not made by `writeRoute` and not a REST catch-all: its
 * POST reads a JSON-RPC envelope, so it is made by `withAgent` and is not a `writeRoute`. */
const MCP_ROUTE = 'app/api/mcp/route.ts'

// A non-route file on an agent address is judged by precedence (`unshadowedOnAgentAddress`): a wildcard page may match an agent
// address only when a more specific route serves every address it could match: `app/api/v1/[...path]/route.ts` for `/api/v1/...`
// and `app/api/mcp/route.ts` for `/api/mcp`. A required catch-all route does NOT serve bare `/api/v1` (nothing after it), and the
// one file that answers it today, the app's catch-all page `app/(app)/[...rest]/page.tsx` (its layout calls requireUser(): a
// signed-out visitor is redirected to /sign-in, a signed-in one sees the not-found page, never data), is NAMED
// (`NAMED_BARE_V1_FALLBACKS`) for that one address. Any other page that can match bare `/api/v1` fails.

const entries = listAppEntries(root)
const served = entries.filter((e) => couldServeAgentAddress(e.address))
const routes = served.filter((e) => isRouteFile(e.fileName))

describe('which files can serve an agent address', () => {
  const addr = (folder: string) => couldServeAgentAddress(addressOf(folder) ?? [])
  it.each([
    ['api/v1', true],
    ['api/v1/me', true],
    ['api/v1/cards/[number]', true],
    ['api/mcp', true],
    ['(group)/api/v1/probe', true], // a route group does not change the address
    ['(a)/(b)/api/(c)/mcp', true],
    ['api/@slot/v1/x', true], // nor does a parallel-route slot
    ['api/v1/@slot/x', true],
    ['api/[version]/me', true], // a wildcard can be v1
    ['api/[version]', true], // and can be mcp
    ['[section]/v1/me', true],
    ['[a]/[b]/x', true],
    ['api/[...rest]', true],
    ['[...rest]', true],
    ['[[...all]]', true],
    ['api/[[...all]]', true],
    ['(app)/[...rest]', true],
    ['api/v1/probe2', true], // a page under api/v1 is the same address as a route there
    ['(.)api/v1/x', true], // an intercepting route can be anywhere
    ['api/web/cards/[slug]/[number]/stamp', false],
    ['api/health', false],
    ['api/V1/me', false], // the router is case-sensitive
    ['API/v1/me', false],
    ['api/v2/me', false],
    ['api/v1x/me', false],
    ['api/mcpx', false],
    ['api/mcp/x', false], // not exactly /api/mcp (the proxy guards it)
    ['api', false],
    ['', false],
    ['projects/[slug]', false],
    ['(app)/projects/[slug]/members', false],
    ['(app)', false],
    ['sign-in', false],
    ['x/api/v1/me', false],
  ])('app/%s: %s', (folder, expected) => {
    expect(addr(folder)).toBe(expected)
  })

  it('does not route private folders', () => {
    expect(addressOf('_private/api/v1')).toBeNull()
    expect(addressOf('api/_lib/v1')).toBeNull()
  })

  it('reads the real tree: the agent route is found, and so is the wildcard page the routes shadow', () => {
    for (const f of [
      'app/api/mcp/route.ts',
      'app/api/v1/me/route.ts',
      'app/api/v1/cards/route.ts',
      'app/api/v1/cards/[number]/route.ts',
      'app/api/v1/cards/[number]/entries/route.ts',
      'app/api/v1/cards/[number]/messages/route.ts',
      'app/api/v1/cards/[number]/links/route.ts',
      'app/api/v1/cards/[number]/criteria/route.ts',
      'app/api/v1/cards/[number]/criteria/[criterion]/route.ts',
      'app/api/v1/cards/[number]/move/route.ts',
      'app/api/v1/cards/[number]/block/route.ts',
      'app/api/v1/cards/[number]/unblock/route.ts',
      'app/api/v1/cards/[number]/questions/route.ts',
      'app/api/v1/cards/[number]/questions/[entry]/answer/route.ts',
      'app/api/v1/cards/[number]/questions/[entry]/withdraw/route.ts',
      'app/api/v1/cards/[number]/decisions/route.ts',
      'app/api/v1/cards/[number]/decisions/[entry]/withdraw/route.ts',
      'app/api/v1/inbox/route.ts',
      'app/api/v1/inbox/[number]/[entry]/dismiss/route.ts',
      'app/api/v1/[...path]/route.ts',
      'app/(app)/[...rest]/page.tsx',
    ]) {
      expect(served.map((e) => e.file)).toContain(f)
    }
    expect(entries.length).toBeGreaterThan(10)
    // Other addresses are not mistaken for agent ones.
    expect(served.map((e) => e.file)).not.toContain('app/api/health/route.ts')
    expect(served.map((e) => e.file)).not.toContain('app/api/web/cards/[slug]/[number]/stamp/route.ts')
  })
})

describe('the write routes', () => {
  // The rule, not a list: every POST, PUT, PATCH and DELETE that any route on an agent address exports, outside the catch-all (which
  // answers every unknown path 404 and never reads a body), must be a `writeRoute` handler (lib/agent-api/write-frame.ts): the key,
  // the re-check, the rate limit and the call log. A route that reads a body and writes in a transaction of its own fails here.
  const CATCH_ALL = 'app/api/v1/[...path]/route.ts'
  const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const
  const writeRoutes = routes.filter((e) => e.file !== CATCH_ALL && e.file !== MCP_ROUTE)

  it('finds write routes (so the rule cannot pass by finding none)', async () => {
    const found: string[] = []
    for (const e of writeRoutes) {
      const mod = (await import(/* @vite-ignore */ path.join(root, e.file))) as Record<string, unknown>
      if (WRITE_METHODS.some((m) => m in mod)) found.push(e.file)
    }
    expect(found).toContain('app/api/v1/cards/route.ts')
    expect(found).toContain('app/api/v1/cards/[number]/messages/route.ts')
  })

  it.each(writeRoutes.map((e) => e.file))('%s: every POST, PUT, PATCH and DELETE it exports is a writeRoute handler', async (file) => {
    const mod = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>
    for (const method of WRITE_METHODS.filter((m) => m in mod)) {
      expect(isWriteRoute(mod[method]), `${file} ${method} is not made by writeRoute (it must go through the write frame)`).toBe(true)
      expect(isAgentRoute(mod[method]), `${file} ${method} is not made by withAgent`).toBe(true)
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS'].filter((m) => m in mod)) {
      expect(isWriteRoute(mod[method]), `${file} ${method} must not be a write route`).toBe(false)
    }
  })

  it('serves exactly GET and POST at /api/v1/cards and POST alone at /api/v1/cards/{n}/messages', async () => {
    const cards = (await import(/* @vite-ignore */ path.join(root, 'app/api/v1/cards/route.ts'))) as Record<string, unknown>
    expect(METHODS.filter((m) => m in cards)).toEqual(['GET', 'POST'])
    const messages = (await import(/* @vite-ignore */ path.join(root, 'app/api/v1/cards/[number]/messages/route.ts'))) as Record<string, unknown>
    expect(METHODS.filter((m) => m in messages)).toEqual(['POST'])
  })

  it('serves exactly the methods of task A7b1 at each card write route, each made by writeRoute (reads by agentRoute)', async () => {
    const expected: Record<string, string[]> = {
      'app/api/v1/cards/[number]/route.ts': ['GET', 'PATCH'],
      'app/api/v1/cards/[number]/links/route.ts': ['PUT'],
      'app/api/v1/cards/[number]/criteria/route.ts': ['GET', 'POST'],
      'app/api/v1/cards/[number]/criteria/[criterion]/route.ts': ['PATCH', 'DELETE'],
      'app/api/v1/cards/[number]/move/route.ts': ['POST'],
      'app/api/v1/cards/[number]/block/route.ts': ['POST'],
      'app/api/v1/cards/[number]/unblock/route.ts': ['POST'],
    }
    for (const [file, methods] of Object.entries(expected)) {
      expect(routes.map((e) => e.file), file).toContain(file)
      const mod = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>
      expect(METHODS.filter((m) => m in mod), file).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => methods.includes(m)))
      for (const m of methods) expect(isWriteRoute(mod[m]), `${file} ${m}`).toBe(m !== 'GET')
      expect(mod.maxDuration, file).toBe(30)
    }
  })

  it('serves exactly POST at each question and Decision write route of task A7b2, each made by writeRoute, and nothing else under decisions', async () => {
    const expected = [
      'app/api/v1/cards/[number]/questions/route.ts',
      'app/api/v1/cards/[number]/questions/[entry]/answer/route.ts',
      'app/api/v1/cards/[number]/questions/[entry]/withdraw/route.ts',
      'app/api/v1/cards/[number]/decisions/route.ts',
      'app/api/v1/cards/[number]/decisions/[entry]/withdraw/route.ts',
    ]
    for (const file of expected) {
      expect(routes.map((e) => e.file), file).toContain(file)
      const mod = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>
      expect(METHODS.filter((m) => m in mod), file).toEqual(['POST'])
      expect(isWriteRoute(mod.POST), file).toBe(true)
      expect(mod.maxDuration, file).toBe(30)
    }
    // No other file under `decisions/` or `questions/`: nothing to pick, remove or archive an option or a question with.
    const under = routes.map((e) => e.file).filter((f) => /\/(decisions|questions)\//.test(f))
    expect(under.sort()).toEqual(expected.slice().sort())
  })

  it('serves GET alone at /api/v1/inbox (an agentRoute, no write) and POST alone at the dismiss route (a writeRoute), each with maxDuration 30', async () => {
    const inbox = (await import(/* @vite-ignore */ path.join(root, 'app/api/v1/inbox/route.ts'))) as Record<string, unknown>
    expect(METHODS.filter((m) => m in inbox)).toEqual(['GET'])
    expect(isAgentRoute(inbox.GET)).toBe(true)
    expect(isWriteRoute(inbox.GET)).toBe(false)
    expect(inbox.maxDuration).toBe(30)
    expect(inbox.dynamic).toBe('force-dynamic')
    const file = 'app/api/v1/inbox/[number]/[entry]/dismiss/route.ts'
    const dismiss = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>
    expect(METHODS.filter((m) => m in dismiss)).toEqual(['POST'])
    expect(isWriteRoute(dismiss.POST)).toBe(true)
    expect(dismiss.maxDuration).toBe(30)
    expect(dismiss.dynamic).toBe('force-dynamic')
    // Nothing else under inbox/: no batch route, no other item route.
    expect(routes.map((e) => e.file).filter((f) => f.startsWith('app/api/v1/inbox/')).sort()).toEqual(['app/api/v1/inbox/[number]/[entry]/dismiss/route.ts', 'app/api/v1/inbox/route.ts'])
  })

  it('has maxDuration 30 on each route that exports a write method, and nothing else exported but the methods and the route config', async () => {
    for (const e of writeRoutes) {
      const mod = (await import(/* @vite-ignore */ path.join(root, e.file))) as Record<string, unknown>
      if (!WRITE_METHODS.some((m) => m in mod)) continue
      const names = exportedNames(readFileSync(path.join(root, e.file), 'utf8'))
      expect(names.filter((n) => !(METHODS as readonly string[]).includes(n)).sort(), e.file).toEqual(['dynamic', 'maxDuration'])
      expect(mod.maxDuration, e.file).toBe(30)
    }
  })

  it('refuses to make a write route from anything but a writeOp adapter, and recognises only what writeRoute made', async () => {
    const { writeRoute } = await import('@/lib/agent-api/write-frame')
    const { agentRoute } = await import('@/lib/agent-api/frame')
    const ownOp = async () => new Response('x')
    expect(() => writeRoute('create-card', ownOp)).toThrow(/writeOp/)
    expect(isWriteRoute(agentRoute('create-card', ownOp))).toBe(false)
    expect(isWriteRoute(async () => new Response('x'))).toBe(false)
    expect(isWriteRoute(undefined)).toBe(false)
  })
})

describe('the MCP route (task A10)', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8')

  it('is found, and exports exactly POST, dynamic and maxDuration', () => {
    expect(routes.map((e) => e.file)).toContain(MCP_ROUTE)
    expect(exportedNames(read(MCP_ROUTE)).sort()).toEqual(['POST', 'dynamic', 'maxDuration'])
  })

  it('makes POST with withAgent, as no write route, with maxDuration 60 and force-dynamic', async () => {
    const mod = (await import(/* @vite-ignore */ path.join(root, MCP_ROUTE))) as Record<string, unknown>
    expect(METHODS.filter((m) => m in mod)).toEqual(['POST'])
    expect(isAgentRoute(mod.POST)).toBe(true)
    expect(isWriteRoute(mod.POST)).toBe(false)
    expect(mod.maxDuration).toBe(60)
    expect(mod.dynamic).toBe('force-dynamic')
  })

  it('serves nothing else under /api/mcp: no sub-route, no other file', () => {
    expect(served.filter((e) => e.file.startsWith('app/api/mcp/')).map((e) => e.file)).toEqual([MCP_ROUTE])
  })

  it('reads no cookie and imports no cookie session, with the whole of lib/agent-api/mcp in the walk', () => {
    const FORBIDDEN = /^(lib\/auth\/|lib\/supabase\/|next\/headers(\.js)?$|@supabase\/)/
    expect(findReachable(root, MCP_ROUTE, FORBIDDEN)).toEqual([])
    const files = readdirSync(path.join(root, 'lib/agent-api/mcp')).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f))
    expect(files.length).toBeGreaterThan(4)
    for (const f of files) expect(findReachable(root, `lib/agent-api/mcp/${f}`, FORBIDDEN), f).toEqual([])
  })

  it('calls no data function and no database handle of its own: every tool goes through an operation of ops.ts or describeAgent', () => {
    const files = readdirSync(path.join(root, 'lib/agent-api/mcp')).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f))
    for (const f of files) {
      const source = read(`lib/agent-api/mcp/${f}`)
      expect(source, `${f} imports a data module`).not.toMatch(/@\/lib\/(?:cards|threads|members|notifications|projects)\/data|@\/lib\/db\/client|\bgetDb\b/)
      expect(source, `${f} reads the environment`).not.toMatch(/process\.env|lib\/env/)
      expect(source, `${f} reads a cookie or a header of the browser`).not.toMatch(/\bcookies\b|\bheaders\(\)/)
    }
  })

  it('has seven read tools, which write nothing, and sixteen write tools, every one made by writeTool (so every one goes through the write frame)', async () => {
    const { TOOLS } = await import('@/lib/agent-api/mcp/server')
    const { isWriteTool, WRITE_TOOLS } = await import('@/lib/agent-api/mcp/write-tools')
    expect(TOOLS.length).toBe(23)
    expect(WRITE_TOOLS.length).toBe(16)
    for (const tool of TOOLS) {
      if (tool.annotations.readOnlyHint) expect(isWriteTool(tool), `${tool.name} is a read tool made by writeTool`).toBe(false)
      else expect(isWriteTool(tool), `${tool.name} is a write tool that was not made by writeTool`).toBe(true)
    }
    expect(TOOLS.filter((t) => t.annotations.readOnlyHint)).toHaveLength(7)
  })

  it('refuses as a write tool what writeTool did not make: a look-alike object, a copy of a tool, a function', async () => {
    const { isWriteTool, WRITE_TOOLS } = await import('@/lib/agent-api/mcp/write-tools')
    const first = WRITE_TOOLS[0]!
    expect(isWriteTool({ ...first })).toBe(false)
    expect(isWriteTool({ name: 'create_card', run: async () => ({ content: [] }) })).toBe(false)
    expect(isWriteTool(async () => undefined)).toBe(false)
    expect(isWriteTool(undefined)).toBe(false)
    expect(isWriteTool(null)).toBe(false)
  })
})

describe('every file that can serve an agent address is an agent route', () => {
  it('has nothing but routes (and wildcard pages that a more specific route shadows) on an agent address: no page, layout, template or metadata file', () => {
    const others = unshadowedOnAgentAddress(entries, NAMED_BARE_V1_FALLBACKS).map((e) => e.file)
    expect(others, 'files on an agent address that are not a route (a page there is served with no token and no check)').toEqual([])
  })

  it('finds the wildcard page that is shadowed today (so the precedence rule is not passing by finding none)', () => {
    const pages = served.filter((e) => !isRouteFile(e.fileName)).map((e) => e.file)
    expect(pages).toContain('app/(app)/[...rest]/page.tsx')
  })

  describe('the precedence rule, on made-up trees', () => {
    /** Builds `app/` with the given files and lists what the rule refuses. */
    function refused(files: string[], named: readonly string[] = NAMED_BARE_V1_FALLBACKS): string[] {
      const dir = mkdtempSync(path.join(tmpdir(), 'agent-precedence-'))
      try {
        for (const f of files) {
          mkdirSync(path.dirname(path.join(dir, 'app', f)), { recursive: true })
          writeFileSync(path.join(dir, 'app', f), 'export {}\n')
        }
        return unshadowedOnAgentAddress(listAppEntries(dir), named).map((e) => e.file)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const V1 = 'api/v1/[...path]/route.ts'
    const MCP = 'api/mcp/route.ts'
    const PAGE = '(app)/[...rest]/page.tsx'

    it('allows the wildcard page when both agent addresses are served by their own routes', () => {
      expect(refused([V1, MCP, PAGE])).toEqual([])
    })

    it('refuses a wildcard page with no route shadowing it at all', () => {
      expect(refused([PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
    })

    it('refuses it when only /api/v1 is shadowed (the state before the MCP route existed)', () => {
      expect(refused([V1, PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
    })

    it('refuses it when only /api/mcp is shadowed', () => {
      expect(refused([MCP, PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
    })

    it('refuses it when the MCP route sits at an address that is not exactly /api/mcp', () => {
      expect(refused([V1, 'api/mcp/x/route.ts', PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
      expect(refused([V1, 'api/[name]/route.ts', PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
    })

    it('refuses a page or a layout at a literal agent address, whatever shadows it', () => {
      expect(refused([V1, MCP, 'api/mcp/page.tsx'])).toEqual(['app/api/mcp/page.tsx'])
      expect(refused([V1, MCP, 'api/v1/status/page.tsx'])).toEqual(['app/api/v1/status/page.tsx'])
      expect(refused([V1, MCP, 'api/v1/layout.tsx'])).toEqual(['app/api/v1/layout.tsx'])
    })

    it('refuses a wildcard page that can match bare /api/v1 when a required catch-all route is all that serves it', () => {
      // `api/[x]/page.tsx` matches `/api/v1` with nothing after it, which `api/v1/[...path]` does not serve.
      expect(refused([V1, MCP, 'api/[x]/page.tsx'])).toEqual(['app/api/[x]/page.tsx'])
      expect(refused([V1, MCP, '[a]/[b]/page.tsx'])).toEqual(['app/[a]/[b]/page.tsx'])
    })

    it('allows such a page when an optional catch-all route or a literal /api/v1 route serves bare /api/v1', () => {
      expect(refused(['api/v1/[[...path]]/route.ts', MCP, 'api/[x]/page.tsx'])).toEqual([])
      expect(refused([V1, 'api/v1/route.ts', MCP, 'api/[x]/page.tsx'])).toEqual([])
    })

    it('names the one fallback by file, for bare /api/v1 only', () => {
      expect(refused([V1, MCP, PAGE])).toEqual([])
      expect(refused([V1, MCP, PAGE], [])).toEqual(['app/(app)/[...rest]/page.tsx'])
      // Named, it is still judged for every other agent address.
      expect(refused([V1, PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
      expect(refused([MCP, PAGE])).toEqual(['app/(app)/[...rest]/page.tsx'])
      expect(NAMED_BARE_V1_FALLBACKS).toEqual(['app/(app)/[...rest]/page.tsx'])
    })

    it('does not mind a page that cannot match an agent address', () => {
      expect(refused([V1, MCP, 'projects/[slug]/page.tsx', 'sign-in/page.tsx', 'layout.tsx'])).toEqual([])
      expect(refused(['projects/[slug]/page.tsx'])).toEqual([])
    })
  })

  it('finds route files (so the check cannot pass by finding none)', () => {
    expect(routes.map((e) => e.file)).toContain('app/api/v1/me/route.ts')
  })

  it('has a catch-all under /api/v1/ that exports exactly GET, POST, PUT, PATCH and DELETE, each made by withAgent', async () => {
    const file = 'app/api/v1/[...path]/route.ts'
    expect(routes.map((e) => e.file)).toContain(file)
    const mod = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>
    expect(METHODS.filter((m) => m in mod)).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) expect(isAgentRoute(mod[m]), m).toBe(true)
  })

  it.each(routes.map((e) => e.file))('%s exports only methods made by withAgent', async (file) => {
    const mod = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>
    const methods = METHODS.filter((m) => m in mod)
    expect(methods.length, `${file} exports no method`).toBeGreaterThan(0)
    for (const method of methods) {
      expect(isAgentRoute(mod[method]), `${file} ${method} is not made by withAgent`).toBe(true)
    }
    // A function under another name is not a route method for Next, but one hidden there is a mistake worth failing on.
    for (const name of Object.keys(mod)) {
      if (typeof mod[name] === 'function' && !(METHODS as readonly string[]).includes(name)) {
        expect(isAgentRoute(mod[name]), `${file} exports the function ${name}, which is not a route method`).toBe(true)
      }
    }
  })

  it('refuses an unwrapped function', () => {
    expect(isAgentRoute(async () => new Response('x'))).toBe(false)
    expect(isAgentRoute(undefined)).toBe(false)
    expect(isAgentRoute({ GET: true })).toBe(false)
  })
})

describe('nothing an agent route imports reaches the cookie session', () => {
  // lib/auth (requireUser, the Supabase claims, the sign-in actions), lib/supabase, next/headers and the Supabase packages.
  const FORBIDDEN = /^(lib\/auth\/|lib\/supabase\/|next\/headers(\.js)?$|next\/dist\/|@supabase\/)/

  it.each(routes.map((e) => e.file))('%s', (file) => {
    expect(findReachable(root, file, FORBIDDEN)).toEqual([])
  })

  it('also covers the authentication code itself', () => {
    expect(findReachable(root, 'lib/agent-auth/with-agent.ts', FORBIDDEN)).toEqual([])
    expect(findReachable(root, 'lib/agent-auth/me.ts', FORBIDDEN)).toEqual([])
    for (const f of ['frame', 'ops', 'handlers']) expect(findReachable(root, `lib/agent-api/${f}.ts`, FORBIDDEN), f).toEqual([])
  })

  it('finds a forbidden module reached through other files, with the chain (the walker works)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-graph-'))
    try {
      mkdirSync(path.join(dir, 'lib/auth'), { recursive: true })
      mkdirSync(path.join(dir, 'lib/x'), { recursive: true })
      writeFileSync(path.join(dir, 'route.ts'), `import { a } from '@/lib/x/a'\nexport const GET = a\n`)
      writeFileSync(path.join(dir, 'lib/x/a.ts'), `export { b } from './b'\nexport const a = 1\n`)
      writeFileSync(path.join(dir, 'lib/x/b.ts'), `export const b = async () => (await import('../auth/dal')).requireUser\n`)
      writeFileSync(path.join(dir, 'lib/auth/dal.ts'), `import { cookies } from 'next/headers'\nexport const requireUser = cookies\n`)
      const found = findReachable(dir, 'route.ts', FORBIDDEN)
      expect(found.map((f) => f.module).sort()).toEqual(['lib/auth/dal.ts', 'next/headers'])
      expect(found.find((f) => f.module === 'lib/auth/dal.ts')!.chain).toEqual(['route.ts', 'lib/x/a.ts', 'lib/x/b.ts', 'lib/auth/dal.ts'])
      // require() and an unresolvable import are not skipped.
      writeFileSync(path.join(dir, 'r2.ts'), `const m = require('@supabase/ssr')\nexport default m\n`)
      expect(findReachable(dir, 'r2.ts', FORBIDDEN).map((f) => f.module)).toEqual(['@supabase/ssr'])
      writeFileSync(path.join(dir, 'r3.ts'), `import x from './missing'\nexport default x\n`)
      expect(() => findReachable(dir, 'r3.ts', FORBIDDEN)).toThrow(/cannot resolve/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('this check only reads app/, so nothing else may serve a route', () => {
  it('has no pages/, src/pages or src/app directory (the Pages Router or a src layout would serve addresses this test never reads)', () => {
    expect(
      forbiddenRouterDirectories(root),
      'The agent addresses (/api/v1/..., /api/mcp) are only checked under app/. A file in pages/api/v1/ (Pages Router) or in src/app/ would be served with no token and no check. This project uses the App Router in app/ only: put the route in app/ and wrap it in withAgent.',
    ).toEqual([])
  })

  it('sees such a directory when it exists (the check works)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-dirs-'))
    try {
      expect(forbiddenRouterDirectories(dir)).toEqual([])
      mkdirSync(path.join(dir, 'pages/api/v1'), { recursive: true })
      mkdirSync(path.join(dir, 'src/app'), { recursive: true })
      expect(forbiddenRouterDirectories(dir)).toEqual(['pages', 'src/app'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("lists what a Pages Router build would add to pages-manifest.json, ignoring Next's own entries", () => {
    expect(pagesManifestUnexpected({ '/_app': 'a', '/_error': 'b', '/_document': 'c', '/404': 'd', '/500': 'e' })).toEqual([])
    expect(pagesManifestUnexpected({ '/_app': 'a', '/api/v1/probe3': 'x', '/api/other': 'y', '/about': 'z' })).toEqual(['/api/v1/probe3', '/api/other', '/about'])
  })

  it('reads the methods a route exports from its source', () => {
    expect(exportedNames("export const dynamic = 'force-dynamic'\nexport const GET = withAgent(() => new Response())\n")).toEqual(['dynamic', 'GET'])
    expect(exportedNames('export async function POST() {}\nexport function DELETE() {}\nfunction PUT() {}\n')).toEqual(['POST', 'DELETE'])
    expect(exportedNames('const a = 1\nexport { a as PATCH, b }\n')).toEqual(['PATCH', 'b'])
    expect(exportedNames('export default function f() {}\n')).toEqual([])
  })

  it('finds the source of a manifest key', () => {
    expect(sourceOfManifestKey(root, '/api/v1/me/route')).toBe(path.join(root, 'app/api/v1/me/route.ts'))
    expect(sourceOfManifestKey(root, '/api/v1/nothing/route')).toBeNull()
  })

  it('accepts a 405 only for a method the route does not export', () => {
    expect(isRefusalOfUnexportedMethod('POST', ['GET', 'dynamic'])).toBe(true)
    expect(isRefusalOfUnexportedMethod('post', ['GET'])).toBe(true)
    expect(isRefusalOfUnexportedMethod('GET', ['GET', 'dynamic'])).toBe(false) // a 405 for an exported method fails the sweep
    expect(isRefusalOfUnexportedMethod('get', ['GET'])).toBe(false)
    expect(isRefusalOfUnexportedMethod('DELETE', [])).toBe(true)
  })
})

describe('the tree walk', () => {
  it('fails on a symbolic link under app/ instead of following it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-tree-'))
    try {
      mkdirSync(path.join(dir, 'app/api'), { recursive: true })
      mkdirSync(path.join(dir, 'elsewhere/v1'), { recursive: true })
      writeFileSync(path.join(dir, 'elsewhere/v1/route.ts'), 'export const GET = () => new Response()\n')
      symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'app/api/linked'))
      expect(() => listAppEntries(dir)).toThrow(/symbolic link/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lists entries with their addresses in a made-up tree', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-tree-'))
    try {
      for (const f of ['app/(g)/api/v1/probe/route.ts', 'app/api/v1/probe2/page.tsx', 'app/api/[v]/x/route.ts', 'app/a/b/components/panel.tsx', 'app/_p/api/v1/route.ts']) {
        mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
        writeFileSync(path.join(dir, f), 'export {}\n')
      }
      const list = listAppEntries(dir)
      expect(list.map((e) => e.file)).toEqual(['app/(g)/api/v1/probe/route.ts', 'app/api/[v]/x/route.ts', 'app/api/v1/probe2/page.tsx'])
      expect(list.filter((e) => couldServeAgentAddress(e.address)).map((e) => e.file)).toEqual([
        'app/(g)/api/v1/probe/route.ts',
        'app/api/[v]/x/route.ts',
        'app/api/v1/probe2/page.tsx',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a read cannot write', () => {
  // A rule, not a hand list of writers: a function of `ops.ts` that takes a plain `Db` (a read; a write takes the frame's `WriteTx`)
  // may use only these data functions, so a new data function is refused until someone lists it here as a read. The read handlers
  // call no data function at all (they call an op), and `me` imports none.
  // Task A8: the notifications modules are watched too; `listInbox` and `countInbox` are the only reads there (A8b adds `openHolds`
  // in the thread module). `dismissNotification`, `notify` and the `close*` functions write, so they are not listed.
  // Task A8d adds `listCriteria` (the rest of a card's criteria).
  const READ_ALLOWED = new Set(['listCards', 'getCard', 'listCriteria', 'loadThread', 'entriesSince', 'THREAD_PAGE_SIZE', 'listInbox', 'countInbox', 'openHolds'])
  const DATA_MODULES = /^@\/lib\/(?:(?:cards|threads|members|notifications)\/data|notifications\/notify)$/

  /** The names imported from the three data modules, with the value (non-type) imports only. */
  function dataImports(source: string): Set<string> {
    const names = new Set<string>()
    for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
      if (!DATA_MODULES.test(m[2]!)) continue
      for (const part of m[1]!.split(',')) {
        const name = part.trim()
        if (name && !name.startsWith('type ')) names.add(name.split(/\s+as\s+/)[0]!.trim())
      }
    }
    return names
  }

  /**
   * What `dataImports` cannot see, so a write cannot hide from the name check: a namespace import (`import * as t from`), an aliased
   * specifier (`import { x as y }`), and a dynamic `import()` or `require()` of one of the data modules (or of anything that is not a
   * plain string, which could be one). The three files named below may do none of them.
   */
  function hiddenDataImports(source: string): string[] {
    const found: string[] = []
    for (const m of source.matchAll(/import\s*\*\s*as\s+\w+\s+from\s*'([^']+)'/g)) {
      if (DATA_MODULES.test(m[1]!)) found.push(`namespace import of ${m[1]}`)
    }
    for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
      if (!DATA_MODULES.test(m[2]!)) continue
      for (const part of m[1]!.split(',')) {
        const name = part.trim()
        if (name && !name.startsWith('type ') && /\sas\s/.test(name)) found.push(`aliased import "${name}" from ${m[2]}`)
      }
    }
    for (const m of source.matchAll(/\b(?:import|require)\s*\(\s*([^)]*)\)/g)) {
      const arg = m[1]!.trim()
      const literal = /^(['"`])([^'"`]*)\1$/.exec(arg)
      if (!literal || DATA_MODULES.test(literal[2]!)) found.push(`dynamic import or require of ${arg}`)
    }
    return found
  }

  /** The text of every exported function whose first parameter is `db: Db`, by name. */
  function plainDbFunctions(source: string): Map<string, string> {
    const out = new Map<string, string>()
    const heads = [...source.matchAll(/^export (?:async )?function (\w+)\(\s*db: Db\b/gm)]
    for (const h of heads) {
      const end = source.indexOf('\nexport ', h.index! + 1)
      out.set(h[1]!, source.slice(h.index!, end === -1 ? undefined : end))
    }
    return out
  }

  const mentions = (text: string, name: string) => new RegExp(`\\b${name}\\b`).test(text)

  it('finds the read ops (so the rule cannot pass by finding none)', () => {
    const fns = plainDbFunctions(readFileSync(path.join(root, 'lib/agent-api/ops.ts'), 'utf8'))
    expect([...fns.keys()].sort()).toEqual(['getCardOp', 'inboxOp', 'listCardsOp', 'listCriteriaOp', 'listEntriesOp'])
  })

  it('every op of ops.ts that takes a plain Db uses only the listed read functions of the data modules', () => {
    const source = readFileSync(path.join(root, 'lib/agent-api/ops.ts'), 'utf8')
    const imported = dataImports(source)
    expect(imported.size).toBeGreaterThan(5)
    for (const [fn, text] of plainDbFunctions(source)) {
      const used = [...imported].filter((name) => mentions(text, name))
      const forbidden = used.filter((name) => !READ_ALLOWED.has(name))
      expect(forbidden, `${fn} uses data functions that are not listed as reads`).toEqual([])
    }
  })

  it('every GET handler of handlers.ts is made by readOp (a read-only transaction with a statement timeout, and no database before its checks)', async () => {
    const handlers = (await import('@/lib/agent-api/handlers')) as Record<string, unknown>
    const gets = Object.keys(handlers).filter((k) => /Get$/.test(k))
    expect(gets.sort()).toEqual(['cardGet', 'cardsGet', 'criteriaGet', 'entriesGet', 'inboxGet', 'meGet'])
    for (const name of gets) expect(isReadOp(handlers[name]), `${name} is not made by readOp`).toBe(true)
    // And no write handler is: a write goes through the write frame.
    for (const name of Object.keys(handlers).filter((k) => /Post$|Put$|Patch$|Delete$/.test(k))) expect(isReadOp(handlers[name]), name).toBe(false)
  })

  it('the read handlers (me, cards, card, criteria, entries, inbox) and the me module use no data function', () => {
    const handlers = readFileSync(path.join(root, 'lib/agent-api/handlers.ts'), 'utf8')
    expect(dataImports(handlers).size).toBe(0)
    expect(dataImports(readFileSync(path.join(root, 'lib/agent-auth/me.ts'), 'utf8')).size).toBe(0)
  })

  it('ops.ts, handlers.ts and me.ts import the data modules by plain name only: no namespace, no alias, no dynamic import or require', () => {
    for (const file of ['lib/agent-api/ops.ts', 'lib/agent-api/handlers.ts', 'lib/agent-auth/me.ts']) {
      expect(hiddenDataImports(readFileSync(path.join(root, file), 'utf8')), file).toEqual([])
    }
  })

  it('sees a namespace import, an alias, and a dynamic import or require of a data module (the rule works)', () => {
    expect(hiddenDataImports(`import * as threads from '@/lib/threads/data'`)).toHaveLength(1)
    expect(hiddenDataImports(`import { getCard, withdrawDecision as wd } from '@/lib/cards/data'`)).toHaveLength(1)
    expect(hiddenDataImports(`import {\n  type Written,\n  unblockCard as u,\n} from '@/lib/cards/data'`)).toHaveLength(1)
    expect(hiddenDataImports(`const m = await import('@/lib/members/data')`)).toHaveLength(1)
    expect(hiddenDataImports(`const m = require('@/lib/cards/data')`)).toHaveLength(1)
    expect(hiddenDataImports(`const m = await import(name)`)).toHaveLength(1)
    // What is fine: plain names, a type alias, another module.
    expect(hiddenDataImports(`import { getCard, type Written as W } from '@/lib/cards/data'\nimport * as z from 'zod'\nawait import('node:crypto')`)).toEqual([])
  })

  it('catches a write named inside a read op (the rule works)', () => {
    const bad = `import { getCard, unblockCard } from '@/lib/cards/data'\nexport async function getCardOp(db: Db) {\n  await unblockCard(db)\n  return getCard(db)\n}\nexport async function other(tx: WriteTx) {}\n`
    const fns = plainDbFunctions(bad)
    expect([...fns.keys()]).toEqual(['getCardOp'])
    const used = [...dataImports(bad)].filter((n) => mentions(fns.get('getCardOp')!, n))
    expect(used.filter((n) => !READ_ALLOWED.has(n))).toEqual(['unblockCard'])
  })

  it('catches a notification write named inside a read op, and lets the two inbox reads through (the rule works)', () => {
    for (const [module, name] of [
      ['data', 'dismissNotification'],
      ['notify', 'notify'],
      ['notify', 'closeHandoffItems'],
      ['notify', 'closeQuestionItems'],
      ['notify', 'closeEntryItems'],
    ] as const) {
      const bad = `import { listInbox, ${name} } from '@/lib/notifications/${module}'\nexport async function inboxOp(db: Db) {\n  await ${name}(db)\n  return listInbox(db)\n}\n`
      const fns = plainDbFunctions(bad)
      const used = [...dataImports(bad)].filter((n) => mentions(fns.get('inboxOp')!, n))
      expect(used.filter((n) => !READ_ALLOWED.has(n)), name).toEqual([name])
    }
    const fine = `import { listInbox, countInbox } from '@/lib/notifications/data'\nexport async function inboxOp(db: Db) {\n  return [listInbox(db), countInbox(db)]\n}\n`
    const fns = plainDbFunctions(fine)
    expect([...dataImports(fine)].filter((n) => mentions(fns.get('inboxOp')!, n)).filter((n) => !READ_ALLOWED.has(n))).toEqual([])
    expect(hiddenDataImports(`import * as n from '@/lib/notifications/data'`)).toHaveLength(1)
    expect(hiddenDataImports(`import { notify as x } from '@/lib/notifications/notify'`)).toHaveLength(1)
  })
})

describe('no route for what an agent may never do', () => {
  const FORBIDDEN: Forbidden[] = [
    ...['approve', 'send-back', 'archive', 'restore', 'unarchive'].map((a) => ({ method: 'POST', path: ['cards', '*', a] })),
    { method: 'DELETE', path: ['cards', '*'] },
    { method: 'POST', path: ['cards', '*', 'decisions', '*', 'pick'] },
    { method: 'POST', path: ['cards', '*', 'decisions', '*', 'options', '*'] },
    { method: 'DELETE', path: ['cards', '*', 'entries', '*'] },
    { method: 'POST', path: ['cards', '*', 'entries', '*', 'remove'] },
    { method: 'PATCH', path: ['cards', '*', 'entries', '*'] },
  ]
  const FORBIDDEN_FIRST = ['members', 'roles', 'projects', 'tokens', 'settings']
  const FORBIDDEN_LAST = ['approve', 'send-back', 'archive', 'restore', 'unarchive', 'pick', 'remove']
  const real = apiRoutes(root, entries)

  it('finds the real routes (so the check cannot pass by finding none)', () => {
    expect(real.map((r) => r.file)).toContain('app/api/v1/cards/[number]/messages/route.ts')
    expect(real.length).toBeGreaterThanOrEqual(5)
  })

  it('serves none of the forbidden methods and paths', () => {
    expect(forbiddenServed(real, FORBIDDEN)).toEqual([])
  })

  it('serves a criterion delete only as DELETE cards/{n}/criteria/{k}, never as a remove path, and PATCH only at cards/{n} and the criterion', () => {
    const lit = (value: string) => ({ kind: 'lit' as const, value })
    const route = (segments: ApiRoute['segments'], methods: string[]): ApiRoute => ({ file: 'x', segments, methods })
    // The check sees a `.../criteria/{k}/remove` route (a POST on a last segment named remove) and refuses it.
    const removePath = route([lit('cards'), { kind: 'one' }, lit('criteria'), { kind: 'one' }, lit('remove')], ['POST'])
    const last = removePath.segments[removePath.segments.length - 1]
    expect(last?.kind === 'lit' && FORBIDDEN_LAST.includes(last.value)).toBe(true)
    const card = real.find((r) => r.file === 'app/api/v1/cards/[number]/route.ts')
    expect(card?.methods.sort()).toEqual(['GET', 'PATCH'])
    for (const r of real) {
      if (r.file.includes('[...path]')) continue // the catch-all answers every unknown path 404
      if (r.methods.includes('DELETE')) expect(r.file, 'only the criterion route deletes').toBe('app/api/v1/cards/[number]/criteria/[criterion]/route.ts')
    }
  })

  it('has nothing under members, roles, projects, tokens or settings, and no route whose last segment names a forbidden action', () => {
    for (const r of real) {
      const first = r.segments[0]
      expect(first?.kind === 'lit' && FORBIDDEN_FIRST.includes(first.value), `${r.file} is under a forbidden prefix`).toBe(false)
      const last = r.segments[r.segments.length - 1]
      expect(last?.kind === 'lit' && FORBIDDEN_LAST.includes(last.value), `${r.file} ends in a forbidden action`).toBe(false)
    }
  })

  it('catches a route that would serve one (the check works), by a literal folder or a dynamic one, and ignores a catch-all', () => {
    const lit = (value: string) => ({ kind: 'lit' as const, value })
    const route = (segments: ApiRoute['segments'], methods: string[]): ApiRoute => ({ file: 'x', segments, methods })
    const approve = route([lit('cards'), { kind: 'one' }, lit('approve')], ['POST'])
    expect(forbiddenServed([approve], FORBIDDEN)).toHaveLength(1)
    expect(forbiddenServed([route([lit('cards'), { kind: 'one' }, { kind: 'one' }], ['POST'])], FORBIDDEN).length).toBeGreaterThan(1) // [action] serves all of them
    expect(forbiddenServed([route([lit('cards'), { kind: 'one' }], ['DELETE'])], FORBIDDEN)).toHaveLength(1)
    expect(forbiddenServed([route([lit('cards'), { kind: 'one' }], ['GET', 'PATCH'])], FORBIDDEN)).toEqual([])
    expect(forbiddenServed([route([{ kind: 'many' }], ['POST', 'DELETE'])], FORBIDDEN)).toEqual([])
    expect(routeMatches(approve, { method: 'POST', path: ['cards', '*', 'archive'] })).toBe(false)
  })

  it('has no file in lib/agent-api or app/api/v1 that names a data function an agent may never call, or imports members, project writers or tokens', () => {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(full)
      }
    }
    walk(path.join(root, 'lib/agent-api'))
    walk(path.join(root, 'app/api/v1'))
    expect(files.length).toBeGreaterThan(8)
    const NAMES = /\b(approveCard|sendBackCard|pickOption|archiveCard|unarchiveCard|removeEntryText)\b/
    // The one named exception: `@/lib/members/limits` holds constants only (no import, no function), so the handle pattern is read
    // from there directly and the guard sees what is imported.
    const IMPORTS = /['"](@\/lib\/members(?!\/limits['"])|@\/lib\/projects\/data|@\/lib\/agent-tokens)(\/[^'"]*)?['"]/
    expect(`import { x } from '@/lib/members/data'`).toMatch(IMPORTS)
    expect(`import { x } from '@/lib/members'`).toMatch(IMPORTS)
    expect(`import { x } from '@/lib/members/limits'`).not.toMatch(IMPORTS)
    expect(`import { x } from '@/lib/members/limits2'`).toMatch(IMPORTS)
    // A parsed body is never spread into another object or into the data layer's input: each input is built field by field.
    const SPREAD = /\.\.\.(body|parsed|input|b|value)([^A-Za-z0-9_]|$)/
    expect('x({ ...b, y })').toMatch(SPREAD)
    // Nor copied whole by another route into a data input: `Object.assign(` and `structuredClone(` have no use in the agent side.
    const COPY = /\b(Object\.assign|structuredClone)\s*\(/
    expect('x(Object.assign({}, b))').toMatch(COPY)
    expect('x(structuredClone(body))').toMatch(COPY)
    for (const f of files) {
      const text = readFileSync(f, 'utf8')
      expect(text, `${path.relative(root, f)} spreads a parsed body`).not.toMatch(SPREAD)
      expect(text, `${path.relative(root, f)} copies a body with Object.assign or structuredClone`).not.toMatch(COPY)
      expect(text, `${path.relative(root, f)} names a forbidden data function`).not.toMatch(NAMES)
      expect(text, `${path.relative(root, f)} imports a module an agent route must not use`).not.toMatch(IMPORTS)
    }
  })
})
