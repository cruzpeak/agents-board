import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The shape of `app/api/web/` (task A9b; the A9 security review, requirement 4): the browser's own reads with the cookie session. Every route
// exports only `GET` (and `dynamic`), imports a loader (which calls `requireUser()`) and no data module, no database client and nothing of
// the agent API. A static read of the import specifiers, in the style of tests/agent-routes.test.ts.

const root = path.resolve(import.meta.dirname, '..')

function routes(dir: string): string[] {
  return readdirSync(path.join(root, dir)).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(path.join(root, full)).isDirectory()) return routes(full)
    return name === 'route.ts' ? [full] : []
  })
}

const files = routes('app/api/web')
const text = (file: string) => readFileSync(path.join(root, file), 'utf8')
const importsOf = (file: string) => [...text(file).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!)

describe('app/api/web/**/route.ts', () => {
  it('finds the four stamp routes', () => {
    expect(files.sort()).toEqual([
      'app/api/web/cards/[slug]/[number]/stamp/route.ts',
      'app/api/web/decisions/stamp/route.ts',
      'app/api/web/inbox/stamp/route.ts',
      'app/api/web/projects/[slug]/stamp/route.ts',
    ])
  })

  it.each(files)('%s exports only GET and dynamic', (file) => {
    const exported = [...text(file).matchAll(/^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+(\w+)/gm)].map((m) => m[1]!)
    expect(exported.sort()).toEqual(['GET', 'dynamic'])
    expect(text(file)).not.toMatch(/^export\s*\{/m)
    expect(text(file)).not.toMatch(/^export\s+default/m)
  })

  it.each(files)('%s imports a loaders module, and no data module, database client or agent module', (file) => {
    const specs = importsOf(file)
    expect(specs.filter((s) => /^@\/lib\/[a-z-]+\/loaders$/.test(s)), 'a loaders module').not.toEqual([])
    for (const spec of specs) {
      expect(spec, file).not.toMatch(/\/data$/)
      expect(spec, file).not.toMatch(/^@\/lib\/db\//)
      expect(spec, file).not.toMatch(/lib\/agent-/)
      expect(spec, file).not.toMatch(/\/(actions|commands)$/)
    }
  })

  it.each(files)('%s has no token or CORS logic', (file) => {
    expect(text(file)).not.toMatch(/Access-Control|Authorization|cookies\(|headers\(\)/i)
  })
})

describe('lib/live/', () => {
  it('imports no route and no UI; its loaders start with requireUser()', () => {
    const loaders = text('lib/live/loaders.ts')
    for (const name of ['loadProjectLive', 'loadDecisionsLive', 'loadInboxLive', 'loadCardLive']) {
      const start = loaders.indexOf(`export async function ${name}`)
      expect(start, name).toBeGreaterThan(-1)
      expect(loaders.slice(start, start + 400), name).toMatch(/await requireUser\(\)[\s\S]*withReadTimeout/)
    }
  })
})
