import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// Pure helpers for tests/agent-routes.test.ts and e2e/agent-api.spec.ts. Test tooling: app code must not import them.
//
// The agent API lives at `/api/v1/...` and exactly `/api/mcp`, and the proxy does not run for those addresses, so every file
// that can SERVE one must authenticate through `withAgent`. A file's address is its folder under `app/` with the route groups
// `(name)` and parallel-route slots `@name` removed; `[x]`, `[...x]` and `[[...x]]` are wildcards. A file under such a folder
// can serve any address the wildcards allow, so the check is "could this address be one of the agent addresses".

export type Segment =
  | { kind: 'lit'; value: string }
  | { kind: 'one' } // [x] (and an intercepting route, which is treated as anything)
  | { kind: 'many' } // [...x]: one or more segments
  | { kind: 'any' } // [[...x]]: zero or more segments

/** Files that are served by (or shape the page served at) the folder they sit in. */
const ENTRY = /^(route|page|layout|template|default|not-found|error|global-error|global-not-found|loading|sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\.(ts|tsx|js|jsx|mjs|cjs)$/

export function isEntryFile(fileName: string): boolean {
  return ENTRY.test(fileName)
}
export function isRouteFile(fileName: string): boolean {
  return /^route\.(ts|tsx|js|jsx|mjs|cjs)$/.test(fileName)
}

/** The segments of a folder path under `app/` (`(app)/api/v1/probe`), or null when the folder is private (`_name`) and never routed. */
export function addressOf(folder: string): Segment[] | null {
  const out: Segment[] = []
  for (const raw of folder.split('/').filter((s) => s !== '' && s !== '.')) {
    if (raw.startsWith('_')) return null // private folders are not routed
    if (/^\(\.{1,3}\)/.test(raw)) {
      out.push({ kind: 'one' }) // intercepting routes: treat as anything
      continue
    }
    if (/^\(.*\)$/.test(raw)) continue // route group
    if (raw.startsWith('@')) continue // parallel-route slot
    if (/^\[\[\.\.\..+\]\]$/.test(raw)) out.push({ kind: 'any' })
    else if (/^\[\.\.\..+\]$/.test(raw)) out.push({ kind: 'many' })
    else if (/^\[.+\]$/.test(raw)) out.push({ kind: 'one' })
    else out.push({ kind: 'lit', value: raw })
  }
  return out
}

// The agent addresses as patterns of tokens: `/api/v1/` and anything after it (also `/api/v1` itself, to be safe), and exactly `/api/mcp`.
type Token = { kind: 'lit'; value: string } | { kind: 'rest' }
const TARGET_PATTERNS = {
  v1: [{ kind: 'lit', value: 'api' }, { kind: 'lit', value: 'v1' }, { kind: 'rest' }],
  // Exactly `/api/v1`, with nothing after it: a required catch-all (`[...path]`) does not match it, an optional one does.
  'v1-bare': [{ kind: 'lit', value: 'api' }, { kind: 'lit', value: 'v1' }],
  mcp: [{ kind: 'lit', value: 'api' }, { kind: 'lit', value: 'mcp' }],
} as const satisfies Record<string, Token[]>
export type AgentTarget = keyof typeof TARGET_PATTERNS
const TARGETS: Token[][] = Object.values(TARGET_PATTERNS).map((t) => [...t])

/** One concrete segment of the kind `seg` read from state `j`: the states it can lead to. */
function step(target: Token[], j: number, seg: Segment): number[] {
  const t = target[j]
  if (!t) return []
  if (t.kind === 'rest') return [j] // the rest absorbs any segment
  if (seg.kind === 'lit') return seg.value === t.value ? [j + 1] : []
  return [j + 1] // a wildcard can be this literal
}

function accepts(target: Token[], states: Set<number>): boolean {
  for (const j of states) {
    if (j === target.length) return true
    if (j === target.length - 1 && target[j]!.kind === 'rest') return true
  }
  return false
}

/** True when some concrete path matching `address` is an agent address (`/api/v1/...` or `/api/mcp`). Case-sensitive, like the router. */
export function couldServeAgentAddress(address: Segment[]): boolean {
  return TARGETS.some((target) => couldMatch(address, target))
}

/** The agent addresses (`v1`: `/api/v1/...`, `mcp`: exactly `/api/mcp`) some concrete path matching `address` could be. */
export function agentTargetsOf(address: Segment[]): AgentTarget[] {
  return (Object.keys(TARGET_PATTERNS) as AgentTarget[]).filter((t) => couldMatch(address, [...TARGET_PATTERNS[t]]))
}

function couldMatch(address: Segment[], target: Token[]): boolean {
  let states = new Set<number>([0])
  for (const seg of address) {
    const next = new Set<number>()
    const once = (from: Set<number>) => {
      const out = new Set<number>()
      for (const j of from) for (const k of step(target, j, seg)) out.add(k)
      return out
    }
    if (seg.kind === 'many' || seg.kind === 'any') {
      // one or more (many) or zero or more (any) segments: iterate to a fixed point
      let frontier = seg.kind === 'any' ? new Set(states) : once(states)
      for (const j of frontier) next.add(j)
      for (let guard = 0; guard < 10; guard++) {
        const more = once(frontier)
        const added = [...more].filter((k) => !next.has(k))
        if (added.length === 0) break
        for (const k of added) next.add(k)
        frontier = new Set(added)
      }
    } else {
      for (const j of once(states)) next.add(j)
    }
    states = next
    if (states.size === 0) return false
  }
  return accepts(target, states)
}

// ---------------------------------------------------------------- precedence: a wildcard page under a more specific route

/**
 * True when `entries` hold a route that answers the whole of the agent address `target` before any wildcard page can: for `v1`
 * the catch-all `app/api/v1/[...path]/route.ts` (a route at `/api/v1/` followed by a catch-all); for `mcp` a route at exactly
 * `/api/mcp`. Next serves the most specific match first (static segments before dynamic ones before a catch-all), so a wildcard
 * page elsewhere never answers an address one of these serves. A route anywhere else does not count.
 */
export function targetIsServedByRoute(target: AgentTarget, entries: AppEntry[]): boolean {
  return entries.some((e) => {
    if (!isRouteFile(e.fileName)) return false
    const a = e.address
    const lit = (s: Segment | undefined, value: string) => s?.kind === 'lit' && s.value === value
    if (target === 'mcp') return a.length === 2 && lit(a[0], 'api') && lit(a[1], 'mcp')
    // Bare `/api/v1`: a literal route there, or an OPTIONAL catch-all (`[[...x]]`); a required `[...x]` does not match it.
    if (target === 'v1-bare') return lit(a[0], 'api') && lit(a[1], 'v1') && (a.length === 2 || (a.length === 3 && a[2]!.kind === 'any'))
    return a.length === 3 && lit(a[0], 'api') && lit(a[1], 'v1') && (a[2]!.kind === 'many' || a[2]!.kind === 'any')
  })
}

/**
 * The one file that is known to answer bare `/api/v1` and is not a route: the app's catch-all page, whose layout calls `requireUser()`
 * (a signed-out visitor is redirected to /sign-in, a signed-in one sees the not-found page, never data; `e2e/agent-api.spec.ts`
 * records it). It is named here, as the old `ALLOWED_FALLBACKS` named it, so that any other file that can match bare `/api/v1`
 * fails. It is allowed only for that address: every other agent address it could match must be served by its own route.
 */
export const NAMED_BARE_V1_FALLBACKS: readonly string[] = ['app/(app)/[...rest]/page.tsx']

/**
 * The files that can serve an agent address and are not a route, and are NOT allowed. A non-route file there (a page, a layout)
 * would serve data with no token check, so the rule is: it is allowed only when it is a wildcard page (some segment of its
 * address is `[x]`, `[...x]` or `[[...x]]`) and every agent address it could match is served by a more specific route
 * (`targetIsServedByRoute`). A page with a literal address (`app/api/mcp/page.tsx`) is never allowed: it would collide with the route.
 */
export function unshadowedOnAgentAddress(entries: AppEntry[], named: readonly string[] = []): AppEntry[] {
  return entries.filter((e) => {
    if (isRouteFile(e.fileName)) return false
    const targets = agentTargetsOf(e.address)
    if (targets.length === 0) return false
    const wildcard = e.address.some((s) => s.kind !== 'lit')
    // A named file may leave bare `/api/v1` to its own sign-in check; everything else it could match must be served by a route.
    const owed = named.includes(e.file) ? targets.filter((t) => t !== 'v1-bare') : targets
    return !(wildcard && owed.every((t) => targetIsServedByRoute(t, entries)))
  })
}

/** The address of a key of the build's app-paths manifest (`/(app)/[...rest]/page`, `/api/v1/me/route`): the folder part, as segments. */
export function addressOfManifestKey(key: string): Segment[] {
  const parts = key.split('/').filter((s) => s !== '')
  parts.pop() // `page`, `route`, ...
  return addressOf(parts.join('/')) ?? []
}

export type AppEntry = { file: string; fileName: string; address: Segment[] }

/** Every entry file (route, page, layout, ...) under `app/` with its address. A symbolic link anywhere under `app/` throws: it could hide a route. */
export function listAppEntries(root: string): AppEntry[] {
  const appDir = path.join(root, 'app')
  const entries: AppEntry[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isSymbolicLink()) throw new Error(`${path.relative(root, full)} is a symbolic link under app/: the route check cannot follow it`)
      if (e.isDirectory()) walk(full)
      else if (e.isFile() && isEntryFile(e.name)) {
        const address = addressOf(path.relative(appDir, dir).split(path.sep).join('/'))
        if (address) entries.push({ file: path.relative(root, full).split(path.sep).join('/'), fileName: e.name, address })
      }
    }
  }
  walk(appDir)
  return entries.sort((a, b) => a.file.localeCompare(b.file))
}

// ---------------------------------------------------------------- import graph

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js']

function resolveLocal(root: string, from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? path.join(root, spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(from), spec) : null
  if (base === null) return null
  for (const ext of EXTENSIONS) {
    const candidate = base + ext
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`cannot resolve '${spec}' from ${path.relative(root, from)}`)
}

/**
 * Walks the static imports, `import()` of literals, `export ... from` and `require()` of literals reachable from `entry`, and
 * returns the forbidden modules it reaches with the chain that leads there. Local modules (`@/...`, relative) are read;
 * packages are not read, only matched by name. An import that cannot be resolved throws, so the walk cannot pass by skipping.
 */
export function findReachable(root: string, entry: string, forbidden: RegExp): { module: string; chain: string[] }[] {
  const seen = new Set<string>()
  const found: { module: string; chain: string[] }[] = []
  const rel = (f: string) => path.relative(root, f).split(path.sep).join('/')
  const walk = (file: string, chain: string[]) => {
    if (seen.has(file)) return
    seen.add(file)
    const here = [...chain, rel(file)]
    if (forbidden.test(rel(file))) found.push({ module: rel(file), chain: here })
    const info = ts.preProcessFile(readFileSync(file, 'utf8'), true, true)
    for (const { fileName: spec } of info.importedFiles) {
      const local = resolveLocal(root, file, spec)
      if (local === null) {
        if (forbidden.test(spec)) found.push({ module: spec, chain: here })
      } else {
        walk(local, here)
      }
    }
  }
  walk(path.resolve(root, entry), [])
  return found
}

// ---------------------------------------------------------------- what the check cannot see, and what the sweep accepts

/** Directories that would make Next serve files this check does not read: the Pages Router, and a `src/` layout. */
export const FORBIDDEN_ROUTER_DIRECTORIES = ['pages', 'src/pages', 'src/app'] as const

/** The ones of those that exist under `root`. */
export function forbiddenRouterDirectories(root: string): string[] {
  return FORBIDDEN_ROUTER_DIRECTORIES.filter((d) => existsSync(path.join(root, d)))
}

const NEXT_OWN_PAGES = new Set(['/_app', '/_error', '/_document', '/404', '/500'])

/** The paths of a build's `pages-manifest.json` that are not Next's own entries. Empty for an App-Router-only build. */
export function pagesManifestUnexpected(manifest: Record<string, string>): string[] {
  return Object.keys(manifest).filter((p) => !NEXT_OWN_PAGES.has(p))
}

/** The names a route module exports, from its source (`export const GET`, `export async function POST`, `export { PUT }`, `export { x as DELETE }`). */
export function exportedNames(source: string): string[] {
  const file = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  for (const node of file.statements) {
    const exported = ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (exported && ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text)
    } else if (
      exported &&
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      !ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    ) {
      names.push(node.name.text)
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) names.push(el.name.text)
    }
  }
  return names
}

/**
 * Next answers 405 without an `Allow` header, so the sweep reads the route's own source: a 405 is acceptable only for a method the
 * route does not export. (`HEAD` is implied by `GET`, and Next answers `OPTIONS` itself, so neither is a 405 for an exported GET.)
 */
export function isRefusalOfUnexportedMethod(method: string, exported: string[]): boolean {
  return !exported.includes(method.toUpperCase())
}

/** The source file of a build manifest key (`/(g)/api/v1/me/route` is `app/(g)/api/v1/me/route.ts`), or null when none is found under `root`. */
export function sourceOfManifestKey(root: string, key: string): string | null {
  for (const ext of ['ts', 'tsx', 'js', 'jsx']) {
    const candidate = path.join(root, 'app', `${key.replace(/^\//, '')}.${ext}`)
    if (existsSync(candidate)) return candidate
  }
  return null
}

// ---------------------------------------------------------------- routes an agent must never have (task A7)

export type ApiRoute = { file: string; segments: Segment[]; methods: string[] }

/** What a route under `/api/v1/` exports, with its address after `api/v1`. A catch-all (`[...x]`) is left out: it answers 404, so a match by it does not count. */
export function apiRoutes(root: string, entries: AppEntry[]): ApiRoute[] {
  const out: ApiRoute[] = []
  for (const e of entries) {
    if (!isRouteFile(e.fileName)) continue
    const at = e.address.findIndex((s, i) => s.kind === 'lit' && s.value === 'api' && e.address[i + 1]?.kind === 'lit' && (e.address[i + 1] as { value: string }).value === 'v1')
    if (at !== 0) continue
    const segments = e.address.slice(2)
    const methods = exportedNames(readFileSync(path.join(root, e.file), 'utf8')).filter((n) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(n))
    out.push({ file: e.file, segments, methods })
  }
  return out
}

/** A forbidden (method, path): `*` matches one segment of any kind. Method `ANY` matches every method. */
export type Forbidden = { method: string; path: string[] }

/** True when a route could serve the forbidden path with the method: a literal must equal, `[x]` matches any one literal, `*` matches anything one segment. */
export function routeMatches(route: ApiRoute, f: Forbidden): boolean {
  if (f.method !== 'ANY' && !route.methods.includes(f.method)) return false
  if (route.segments.some((s) => s.kind === 'many' || s.kind === 'any')) return false
  if (route.segments.length !== f.path.length) return false
  return route.segments.every((s, i) => f.path[i] === '*' || s.kind === 'one' || (s.kind === 'lit' && s.value === f.path[i]))
}

/** The routes that serve something forbidden, as `METHOD address`. */
export function forbiddenServed(routes: ApiRoute[], forbidden: Forbidden[]): string[] {
  const found: string[] = []
  for (const r of routes) for (const f of forbidden) if (routeMatches(r, f)) found.push(`${f.method} ${f.path.join('/')} by ${r.file}`)
  return found
}
