import path from 'node:path'
import { ESLint } from 'eslint'
import { beforeAll, describe, expect, it } from 'vitest'

// The two kinds of sign-in stay apart (specs/features/agents.md, "Two sign-ins"): the agent API takes a bearer token and never the
// browser's cookie session, and the browser's paths never accept a token. eslint.config.mjs enforces it with
// `no-restricted-imports` (static imports) and `no-restricted-syntax` (import(), require(), cookies); this runs ESLint on small
// in-memory sources to prove each direction fails, in every spelling (alias, relative, with an extension, dynamic), and that the
// older rules (no e2e/, playwright.config or tests/ imports) still fire in every block, since a later block REPLACES an earlier
// one's options for the same rule.

const root = path.resolve(import.meta.dirname, '..')
let eslint: ESLint

beforeAll(() => {
  eslint = new ESLint({ cwd: root })
})

const RULES = new Set(['no-restricted-imports', 'no-restricted-syntax'])

/** The messages of the two boundary rules for `source` linted as the file `file`. */
async function boundary(file: string, source: string): Promise<string[]> {
  const [result] = await eslint.lintText(source, { filePath: path.join(root, file) })
  return result!.messages.filter((m) => m.ruleId !== null && RULES.has(m.ruleId)).map((m) => m.message)
}

const imp = (spec: string) => `import x from '${spec}'\nexport default x\n`

const API_FILES = [
  'app/api/v1/me/route.ts',
  'app/api/v1/cards/[number]/route.ts',
  'app/api/mcp/route.ts',
  'app/api/v1/probe2/page.tsx',
  'app/(group)/api/v1/probe/route.ts', // a route group does not change the address
  'app/(app)/api/v1/probe/route.ts', // nor does the browser's own group
  'app/(app)/api/mcp/route.ts',
  'lib/agent-auth/authenticate.ts',
  'lib/agent-api/ops.ts',
  'lib/agent-api/frame.ts',
  'lib/agent-api/handlers.ts',
  'app/api/v1/[...path]/route.ts',
  'app/api/v1/cards/[number]/entries/route.ts',
  'app/api/v1/cards/[number]/messages/route.ts',
  'app/api/v1/cards/route.ts',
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
  'lib/agent-api/cursor.ts',
  'lib/agent-api/shape.ts',
  'lib/agent-api/write-frame.ts',
  'lib/agent-api/calls.ts',
  'lib/agent-api/bodies.ts',
  'lib/agent-api/idempotency.ts',
  'lib/agent-api/limits.ts',
  // Task A10: the MCP adapter sits under lib/agent-api, so the block already covers it; these cases keep it so.
  'lib/agent-api/mcp/handle.ts',
  'lib/agent-api/mcp/server.ts',
  'lib/agent-api/mcp/read-tools.ts',
  'lib/agent-api/mcp/read-args.ts',
  'lib/agent-api/mcp/results.ts',
  'lib/agent-api/mcp/text.ts',
]
const BROWSER_FILES = [
  'app/layout.tsx',
  'app/not-found.tsx',
  'app/(app)/projects/page.tsx',
  'app/(app)/projects/[slug]/members/page.tsx',
  'app/sign-in/page.tsx',
  'app/no-access/page.tsx',
  'app/api/health/route.ts',
  'app/api/web/cards/[slug]/[number]/stamp/route.ts',
  'components/members/members-view.tsx',
  'lib/auth/actions.ts',
  'lib/members/actions.ts',
  'lib/members/loaders.ts',
  'lib/members/commands.ts',
  'lib/members/data.ts',
  'lib/projects/data.ts',
  'lib/db/client.ts',
  'lib/agent-tokens/commands.ts',
  'lib/agent-tokens/loaders.ts',
  'lib/agent-tokens/input.ts',
]
const OLD_RULES: [string, RegExp][] = [
  ['@/e2e/support/local-stack', /e2e/],
  ['../../playwright.config', /Playwright/],
  ['@/tests/support/local-stack-check', /tests/],
]

// Every way the cookie session can be reached from the agent side.
const COOKIE_IMPORTS: [string, RegExp][] = [
  ['@/lib/auth/dal', /never the cookie session/],
  ['@/lib/auth/claims', /never the cookie session/],
  ['@/lib/auth/lookup', /never the cookie session/],
  ['@/lib/auth/public-paths', /never the cookie session/],
  ['../auth/dal', /never the cookie session/],
  ['../../lib/auth/dal', /never the cookie session/],
  ['./auth/dal.ts', /never the cookie session/],
  ['@/lib/supabase/server', /Supabase cookie session/],
  ['@/lib/supabase/proxy', /Supabase cookie session/],
  ['../supabase/server', /Supabase cookie session/],
  ['@supabase/ssr', /never uses a Supabase client/],
  ['@supabase/supabase-js', /never uses a Supabase client/],
  ['next/headers', /next\/headers/],
  ['next/headers.js', /next\/headers/],
  ['next/dist/server/web/spec-extension/cookies', /Next internals/],
  ['next/dist/client/components/headers', /Next internals/],
  ['@/lib/agent-tokens/commands', /requireUser/],
  ['@/lib/agent-tokens/loaders', /requireUser/],
  ['../agent-tokens/commands', /requireUser/],
  ['../agent-tokens/loaders.ts', /requireUser/],
  ['@/lib/projects/loaders', /requireUser/],
  ['@/lib/members/commands', /requireUser/],
  ['@/lib/members/actions', /requireUser/],
  ['@/lib/cards/panel-actions', /requireUser/],
  ['../cards/content-actions', /requireUser/],
  ['./actions', /requireUser/],
]

// What the agent side may import.
const ALLOWED_FOR_API = [
  '@/lib/agent-auth/me',
  '@/lib/agent-auth/token',
  '@/lib/agent-auth/with-agent',
  '@/lib/db/client',
  '@/lib/env',
  '@/lib/audit',
  '@/lib/agent-tokens/data',
  '@/lib/members/data',
  'next/navigation',
  'drizzle-orm',
  './token',
  './responses',
  '@/lib/agent-api/errors',
  '@/lib/agent-auth/responses',
  '@/lib/agent-auth/authenticate',
  '@/lib/cards/data',
  '@/lib/cards/input',
  '@/lib/threads/data',
  '@/lib/threads/input',
  '@/lib/notifications/data',
  '@/lib/notifications/limits',
  './cursor',
  './shape',
  './ops',
  '@/lib/db/schema',
  './calls',
  './bodies',
  './idempotency',
  './write-frame',
  './limits',
]

describe('the agent API never reaches the cookie session', () => {
  for (const file of API_FILES) {
    it.each(COOKIE_IMPORTS)(`${file} refuses the static import %s`, async (spec, message) => {
      const found = await boundary(file, imp(spec))
      expect(found, spec).toHaveLength(1)
      expect(found[0]).toMatch(message)
    })

    it.each(COOKIE_IMPORTS)(`${file} refuses import('%s') and require('%s')`, async (spec, message) => {
      const dynamic = await boundary(file, `export async function f() {\n  return await import('${spec}')\n}\n`)
      expect(dynamic, `import(${spec})`).toHaveLength(1)
      expect(dynamic[0]).toMatch(message)
      const required = await boundary(file, `const m = require('${spec}')\nexport default m\n`)
      expect(required, `require(${spec})`).toHaveLength(1)
      expect(required[0]).toMatch(message)
    })

    it.each(OLD_RULES)(`${file} still refuses %s`, async (spec, message) => {
      const found = await boundary(file, imp(spec))
      expect(found, spec).toHaveLength(1)
      expect(found[0]).toMatch(message)
    })

    it(`${file} refuses a computed import() or require()`, async () => {
      expect(await boundary(file, `export async function f(name: string) {\n  return await import(name)\n}\n`)).toHaveLength(1)
      expect(await boundary(file, `declare const require: (n: string) => unknown\nexport const m = (n: string) => require(n)\n`)).toHaveLength(1)
    })

    it(`${file} refuses reading cookies`, async () => {
      for (const source of [
        `export const a = (request: Request & { cookies: { get(n: string): unknown } }) => request.cookies.get('x')\n`,
        `export const b = (request: { cookies: unknown }) => request.cookies\n`,
        `export const c = (request: Request) => request.headers.get('cookie')\n`,
        `export const d = (request: Request) => request.headers.get('Cookie')\n`,
        `export const e = (request: { cookies: unknown }) => {\n  const { cookies } = request\n  return cookies\n}\n`,
        `export const f = (request: { cookies: unknown }) => {\n  const { cookies: jar } = request\n  return jar\n}\n`,
        `export const g = (request: Record<string, unknown>) => request['cookies']\n`,
        `export const h = ({ cookies }: { cookies: unknown }) => cookies\n`,
      ]) {
        expect((await boundary(file, source)).length, source).toBeGreaterThanOrEqual(1)
      }
    })

    it(`${file} may import what the agent side needs, and read the Authorization header`, async () => {
      for (const spec of ALLOWED_FOR_API) expect(await boundary(file, imp(spec)), spec).toEqual([])
      expect(await boundary(file, `export const a = (request: Request) => request.headers.get('authorization')\n`)).toEqual([])
      expect(await boundary(file, `export async function f() {\n  return await import('./token')\n}\n`)).toEqual([])
    })
  }
})

describe("the browser's paths never accept a token", () => {
  const forbidden = ['@/lib/agent-auth/authenticate', '@/lib/agent-auth/token', '@/lib/agent-auth/with-agent', '@/lib/agent-auth', '../agent-auth/token', '../../lib/agent-auth/me']
  for (const file of BROWSER_FILES) {
    it.each(forbidden)(`${file} refuses %s`, async (spec) => {
      const found = await boundary(file, imp(spec))
      expect(found, spec).toHaveLength(1)
      expect(found[0]).toMatch(/never accept a token/)
    })

    it.each(OLD_RULES)(`${file} still refuses %s`, async (spec, message) => {
      const found = await boundary(file, imp(spec))
      expect(found, spec).toHaveLength(1)
      expect(found[0]).toMatch(message)
    })

    it(`${file} refuses import() and require() of the agent side`, async () => {
      for (const spec of ['@/lib/agent-auth/token', '../agent-auth/token', '@/lib/agent-auth']) {
        const dynamic = await boundary(file, `export async function f() {\n  return await import('${spec}')\n}\n`)
        expect(dynamic, `import(${spec})`).toHaveLength(1)
        expect(dynamic[0]).toMatch(/never accept a token/)
        const required = await boundary(file, `const m = require('${spec}')\nexport default m\n`)
        expect(required, `require(${spec})`).toHaveLength(1)
        expect(required[0]).toMatch(/never accept a token/)
      }
    })

    it(`${file} may use the cookie session`, async () => {
      for (const spec of ['@/lib/auth/dal', '@/lib/supabase/server', 'next/headers', '@/lib/agent-tokens/data']) {
        expect(await boundary(file, imp(spec)), spec).toEqual([])
      }
    })
  }
})

describe("the browser's paths refuse a computed import() or require() (a template literal or a variable)", () => {
  for (const file of BROWSER_FILES) {
    it(`${file} refuses import() and require() whose source is not a string literal`, async () => {
      for (const spec of ['@/lib/agent-api/ops', '@/lib/agent-auth/token']) {
        const template = await boundary(file, `export async function f() {\n  return await import(\`${spec}\`)\n}\n`)
        expect(template, `import(\`${spec}\`)`).toHaveLength(1)
        expect(template[0]).toMatch(/computed import\(\)/)
        const requireTemplate = await boundary(file, `declare const require: (n: string) => unknown\nexport const m = require(\`${spec}\`)\n`)
        expect(requireTemplate, `require(\`${spec}\`)`).toHaveLength(1)
        expect(requireTemplate[0]).toMatch(/computed require\(\)/)
      }
      const computed = await boundary(file, `export async function f(name: string) {\n  return await import(name)\n}\n`)
      expect(computed).toHaveLength(1)
      expect(computed[0]).toMatch(/computed import\(\)/)
      const viaConcat = await boundary(file, `export async function f() {\n  return await import('@/lib/agent-' + 'api/ops')\n}\n`)
      expect(viaConcat).toHaveLength(1)
      const computedRequire = await boundary(file, `declare const require: (n: string) => unknown\nexport const m = (n: string) => require(n)\n`)
      expect(computedRequire).toHaveLength(1)
    })

    it(`${file} still allows a string-literal import() of ordinary code`, async () => {
      expect(await boundary(file, `export async function f() {\n  return await import('@/lib/db/client')\n}\n`)).toEqual([])
    })
  }
})

describe("the browser's paths never use the agent API's code", () => {
  const forbidden = ['@/lib/agent-api/ops', '../agent-api/errors', '@/lib/agent-api', '@/lib/agent-api/frame']
  for (const file of BROWSER_FILES) {
    it.each(forbidden)(`${file} refuses %s`, async (spec) => {
      const found = await boundary(file, imp(spec))
      expect(found, spec).toHaveLength(1)
      expect(found[0]).toMatch(/never use the agent API's code/)
    })

    it(`${file} refuses import() and require() of lib/agent-api`, async () => {
      for (const spec of forbidden) {
        const dynamic = await boundary(file, `export async function f() {\n  return await import('${spec}')\n}\n`)
        expect(dynamic, `import(${spec})`).toHaveLength(1)
        expect(dynamic[0]).toMatch(/never use the agent API's code/)
        const required = await boundary(file, `const m = require('${spec}')\nexport default m\n`)
        expect(required, `require(${spec})`).toHaveLength(1)
        expect(required[0]).toMatch(/never use the agent API's code/)
      }
    })
  }

  it('lib/agent-api itself may use the agent side', async () => {
    expect(await boundary('lib/agent-api/frame.ts', imp('@/lib/agent-auth/with-agent'))).toEqual([])
    expect(await boundary('lib/agent-api/handlers.ts', imp('./ops'))).toEqual([])
    expect(await boundary('lib/agent-api/frame.ts', imp('@/lib/auth/dal'))).toHaveLength(1)
  })
})

describe('the owner side may use the agent side where it needs to', () => {
  it('lib/agent-tokens/data.ts may import lib/agent-auth/token (and the rest of the agent side)', async () => {
    expect(await boundary('lib/agent-tokens/data.ts', imp('@/lib/agent-auth/token'))).toEqual([])
    expect(await boundary('lib/agent-tokens/data.ts', imp('@/lib/agent-auth/authenticate'))).toEqual([])
  })

  it('lib/agent-tokens/data.ts still refuses test tooling', async () => {
    expect(await boundary('lib/agent-tokens/data.ts', imp('@/tests/db/helpers'))).toHaveLength(1)
  })

  it('lib/agent-auth itself may import its own files', async () => {
    expect(await boundary('lib/agent-auth/me.ts', imp('./authenticate'))).toEqual([])
    expect(await boundary('lib/agent-auth/me.ts', imp('@/lib/agent-auth/responses'))).toEqual([])
  })
})
