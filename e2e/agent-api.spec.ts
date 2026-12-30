import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { NAMED_BARE_V1_FALLBACKS, addressOfManifestKey, couldServeAgentAddress, exportedNames, isRefusalOfUnexportedMethod, listAppEntries, pagesManifestUnexpected, sourceOfManifestKey, unshadowedOnAgentAddress } from '../tests/support/agent-routes.ts'
import { createAgentWithToken, type TestAgent } from './support/agent-api.ts'
import { signInAsOwner } from './support/session.ts'

// Browser-free tests of the agent API (`/api/v1/`), against a production build and the local stack: a bearer token and nothing
// else. The token is a throwaway made for each test by e2e/support/agent-api.ts; it is only ever sent in a header and never
// printed. The page is used once, to show the owner's cookie session is not accepted.

let agent: TestAgent

test.beforeEach(async () => {
  agent = await createAgentWithToken()
})
test.afterEach(async () => {
  await agent.remove()
})

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })

test('GET /api/v1/me with no header is a 401 with the JSON envelope, the challenge and no-store', async ({ request }) => {
  const res = await request.get('/api/v1/me')
  expect(res.status()).toBe(401)
  expect(res.headers()['www-authenticate']).toBe('Bearer realm="agents-board"')
  expect(res.headers()['cache-control']).toBe('no-store')
  expect(res.headers()['content-type']).toContain('application/json')
  expect(await res.json()).toEqual({
    error: { code: 'unauthorized', message: 'Send a valid agent token as Authorization: Bearer <token>.' },
  })
})

test('GET /api/v1/me with the token says who it is, and nothing about ids or the hash', async ({ request }) => {
  const res = await request.get('/api/v1/me', { headers: bearer(agent.token) })
  expect(res.status()).toBe(200)
  expect(res.headers()['cache-control']).toBe('no-store')
  expect(res.headers()['access-control-allow-origin']).toBeUndefined()
  const text = await res.text()
  expect(JSON.parse(text)).toEqual({
    agent: { handle: agent.handle, displayName: agent.displayName, agentKind: 'grok' },
    project: { slug: agent.slug, name: agent.projectName },
    roles: ['developer', 'qa'],
    token: { prefix: agent.prefix, label: agent.label },
  })
  expect(text).not.toContain(agent.token)
  expect(text).not.toContain(agent.token.slice(4))
})

test('a wrong token, the token in the wrong place, and another scheme all give the same 401', async ({ request }) => {
  const expected = await (await request.get('/api/v1/me')).text()
  const wrongPlace: [string, () => ReturnType<typeof request.get>][] = [
    ['one character changed', () => request.get('/api/v1/me', { headers: bearer(`${agent.token.slice(0, -1)}${agent.token.endsWith('A') ? 'B' : 'A'}`) })],
    ['Basic', () => request.get('/api/v1/me', { headers: { Authorization: `Basic ${agent.token}` } })],
    ['a query string', () => request.get(`/api/v1/me?access_token=${agent.token}`)],
    ['a cookie', () => request.get('/api/v1/me', { headers: { Cookie: `access_token=${agent.token}` } })],
    ['X-Api-Key', () => request.get('/api/v1/me', { headers: { 'X-Api-Key': agent.token } })],
  ]
  for (const [name, call] of wrongPlace) {
    const res = await call()
    expect(res.status(), name).toBe(401)
    expect(await res.text(), name).toBe(expected)
  }
})

test("the owner's cookie session is never accepted by the agent API", async ({ page }) => {
  await page.goto('/sign-in')
  await signInAsOwner(page)
  await expect(page).not.toHaveURL(/\/sign-in/)
  // page.request carries the session cookies of the page.
  const cookies = await page.context().cookies()
  expect(cookies.length).toBeGreaterThan(0)
  const res = await page.request.get('/api/v1/me')
  expect(res.status()).toBe(401)
  expect((await res.json()).error.code).toBe('unauthorized')
  expect(res.headers()['www-authenticate']).toBe('Bearer realm="agents-board"')
})

test('the route guard still protects the app and the browser\'s own API', async ({ request }) => {
  const page = await request.get('/projects', { maxRedirects: 0 })
  expect(page.status()).toBe(307)
  expect(new URL(page.headers()['location']!, 'http://x').pathname).toBe('/sign-in')

  const stamp = await request.get('/api/web/cards/x/1/stamp', { maxRedirects: 0 })
  expect(stamp.status()).toBe(401)
  expect(await stamp.json()).toEqual({ error: 'unauthorized' })

  // The guard is case-sensitive: a different case of the agent path is not skipped by the proxy (Next compiles the matcher
  // without the case-insensitive flag, tests/proxy-matcher.test.ts), so with no session the proxy answers it, even with a valid
  // token. The proxy's 401 is for paths that start with a lowercase `/api/`; any other is sent to /sign-in like a page.
  for (const path of ['/API/V1/me', '/API/v1/me']) {
    const res = await request.get(path, { headers: bearer(agent.token), maxRedirects: 0 })
    expect(res.status(), path).toBe(307)
    expect(new URL(res.headers()['location']!, 'http://x').pathname, path).toBe('/sign-in')
  }
  for (const path of ['/api/V1/me', '/api/v1x/me', '/api/mcpx', '/api/mcp/x']) {
    const res = await request.get(path, { headers: bearer(agent.token), maxRedirects: 0 })
    expect(res.status(), path).toBe(401)
    expect(await res.json(), path).toEqual({ error: 'unauthorized' })
  }
})

test('POST /api/v1/me is a 405', async ({ request }) => {
  const res = await request.post('/api/v1/me', { headers: bearer(agent.token), data: {} })
  expect(res.status()).toBe(405)
})

// `/api/mcp` is the MCP route (task A10), which exports POST only; the proxy does not run for it. Every other method is Next's own
// 405 (OPTIONS its 204 with no `Access-Control-*`), with or without a token, and a POST with no token is the exact 401 envelope.
test('/api/mcp: POST with no token is the exact 401; GET, HEAD and DELETE are 405; OPTIONS is 204 without CORS headers', async ({ request }) => {
  const post = await request.post('/api/mcp', { data: {}, maxRedirects: 0 })
  expect(post.status()).toBe(401)
  expect(await post.json()).toEqual({ error: { code: 'unauthorized', message: 'Send a valid agent token as Authorization: Bearer <token>.' } })
  for (const method of ['GET', 'HEAD', 'DELETE']) {
    for (const headers of [{}, bearer(agent.token)]) {
      const res = await request.fetch('/api/mcp', { method, headers, maxRedirects: 0 })
      expect(res.status(), method).toBe(405)
    }
  }
  const options = await request.fetch('/api/mcp', { method: 'OPTIONS', maxRedirects: 0 })
  expect(options.status()).toBe(204)
  expect(Object.keys(options.headers()).filter((h) => h.startsWith('access-control-'))).toEqual([])
})

test('POST /api/mcp with a valid token and an Origin is a 403 forbidden-origin with no CORS headers', async ({ request }) => {
  const res = await request.post('/api/mcp', { headers: { ...bearer(agent.token), Origin: 'https://evil.example' }, data: {}, maxRedirects: 0 })
  expect(res.status()).toBe(403)
  expect((await res.json()).error.code).toBe('forbidden-origin')
  expect(res.headers()['access-control-allow-origin']).toBeUndefined()
  expect(res.headers()['cache-control']).toBe('no-store')
})

test('/api/mcp/ with a trailing slash is a 308 to /api/mcp', async ({ request }) => {
  const slash = await request.get('/api/mcp/', { maxRedirects: 0 })
  expect(slash.status()).toBe(308)
  expect(new URL(slash.headers()['location']!, 'http://x').pathname).toBe('/api/mcp')
})

// Task A6: every path under `/api/v1/` that no route serves reaches the catch-all `app/api/v1/[...path]`: the 401 first (so the
// set of paths is not learned without a token), then a JSON 404. The real routes win over it.
test('unknown /api/v1/ paths are a 401, then a JSON 404, and the real routes win over the catch-all', async ({ request }) => {
  const unauthorized = JSON.stringify({ error: { code: 'unauthorized', message: 'Send a valid agent token as Authorization: Bearer <token>.' } })
  const none = await request.get('/api/v1/no-such-route', { maxRedirects: 0 })
  expect(none.status()).toBe(401)
  expect(await none.text()).toBe(unauthorized)

  const unknown = JSON.stringify({ error: { code: 'unknown-path', message: 'This API has no such path.' } })
  for (const path of ['/api/v1/no-such-route', '/api/v1/me/extra', '/api/v1/cards/1/x', '/api/v1/cards/1/entries/2']) {
    const res = await request.get(path, { headers: bearer(agent.token), maxRedirects: 0 })
    expect(res.status(), path).toBe(404)
    expect(await res.text(), path).toBe(unknown)
    expect(res.headers()['cache-control'], path).toBe('no-store')
    expect(res.headers()['access-control-allow-origin'], path).toBeUndefined()
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await request.fetch('/api/v1/no-such-route', { method, headers: bearer(agent.token), maxRedirects: 0 })
    expect(res.status(), method).toBe(404)
    const bare = await request.fetch('/api/v1/no-such-route', { method, maxRedirects: 0 })
    expect(bare.status(), method).toBe(401)
  }
  // A declared body over 64 KB answers 413 before anything else (the catch-all never reads a body).
  const big = await request.post('/api/v1/no-such-route', { headers: bearer(agent.token), data: 'x'.repeat(70_000) })
  expect(big.status()).toBe(413)
  expect((await big.json()).error.code).toBe('too-large')

  // The real routes.
  const list = await request.get('/api/v1/cards', { headers: bearer(agent.token) })
  expect(list.status()).toBe(200)
  expect(await list.json()).toEqual({ stages: [], cards: [], next: null })
  expect(list.headers()['cache-control']).toBe('no-store')
  // Paged since task A8d: a limit is taken, and a project with no card ends at once.
  const paged = await request.get('/api/v1/cards?limit=1', { headers: bearer(agent.token) })
  expect(paged.status()).toBe(200)
  expect(await paged.json()).toEqual({ stages: [], cards: [], next: null })
  const criteria = await request.get('/api/v1/cards/1/criteria', { headers: bearer(agent.token) })
  expect(criteria.status()).toBe(404)
  expect((await criteria.json()).error).toEqual({ code: 'not-found', message: 'There is no such card in this project.' })
  const one = await request.get('/api/v1/cards/1', { headers: bearer(agent.token) })
  expect(one.status()).toBe(404)
  expect((await one.json()).error.code).toBe('not-found')
  const entries = await request.get('/api/v1/cards/1/entries', { headers: bearer(agent.token) })
  expect(entries.status()).toBe(404)
  const typo = await request.get('/api/v1/cards?waitng=me', { headers: bearer(agent.token) })
  expect(typo.status()).toBe(400)

  // HEAD runs GET without a body; OPTIONS is Next's own 204 with no CORS header; a method a real route does not export is Next's 405.
  const head = await request.fetch('/api/v1/cards', { method: 'HEAD', headers: bearer(agent.token) })
  expect(head.status()).toBe(200)
  expect(await head.text()).toBe('')
  const options = await request.fetch('/api/v1/cards', { method: 'OPTIONS' })
  expect(options.status()).toBe(204)
  expect(options.headers()['access-control-allow-origin']).toBeUndefined()
  // POST is served since task A7 (see the write test below); PUT is not exported.
  const put = await request.put('/api/v1/cards', { headers: bearer(agent.token), data: {} })
  expect(put.status()).toBe(405)

  // `/api/v1` itself stays with the proxy: with no session, its 401.
  const bare = await request.get('/api/v1', { maxRedirects: 0 })
  expect(bare.status()).toBe(401)
  expect(await bare.json()).toEqual({ error: 'unauthorized' })
})

// A write through the production build: the header and the streamed body reach the route through Next. The shared e2e project has no
// stages, so a valid create is a 422 `no-stage`, which is stored with its key and replayed.
test('a write through the production build: key, replay, reuse', async ({ request }) => {
  const key = crypto.randomUUID()
  const send = (data: unknown, headers: Record<string, string> = {}) =>
    request.post('/api/v1/cards', { headers: { ...bearer(agent.token), 'Idempotency-Key': key, ...headers }, data })
  const body = { title: 'From the browser tests', type: 'chore' }

  const first = await send(body)
  expect(first.status()).toBe(422)
  expect((await first.json()).error.code).toBe('no-stage')
  expect(first.headers()['idempotent-replayed']).toBeUndefined()
  expect(first.headers()['cache-control']).toBe('no-store')
  expect(first.headers()['vary']).toContain('Authorization')

  const again = await send(body)
  expect(again.status()).toBe(422)
  expect(again.headers()['idempotent-replayed']).toBe('true')
  expect((await again.json()).error.code).toBe('no-stage')

  const reused = await send({ ...body, title: 'Another title' })
  expect(reused.status()).toBe(422)
  expect((await reused.json()).error.code).toBe('idempotency-key-reused')

  const noKey = await request.post('/api/v1/cards', { headers: bearer(agent.token), data: body })
  expect(noKey.status()).toBe(400)
  expect((await noKey.json()).error.fields.idempotencyKey).toContain('Idempotency-Key')

  const text = await request.post('/api/v1/cards', {
    headers: { ...bearer(agent.token), 'Idempotency-Key': crypto.randomUUID(), 'Content-Type': 'text/plain' },
    data: 'hello',
  })
  expect(text.status()).toBe(415)
})

// The card writes of task A7b1 reach their routes through the production build, each with the method it is made for. The shared e2e
// project has no card, so each data call answers 404 `not-found`, which is stored with its key and proves the body was read (not a 405
// for the method, not a 415 for the body, not the catch-all's `unknown-path`). The criterion `DELETE` is the one that matters: it
// proves a `DELETE` body reaches the route through Next's production server.
test('the A7b1 card writes reach their routes through the production build', async ({ request }) => {
  const send = (method: string, path: string, data?: unknown) =>
    request.fetch(`/api/v1${path}`, {
      method,
      headers: { ...bearer(agent.token), 'Idempotency-Key': crypto.randomUUID(), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
      data: data === undefined ? undefined : JSON.stringify(data),
    })

  const patch = await send('PATCH', '/cards/1', { baseVersion: 1, title: 'x' })
  expect(patch.status()).toBe(404)
  expect((await patch.json()).error.code).toBe('not-found')

  const links = await send('PUT', '/cards/1/links', { baseVersion: 1, branch: null, prUrl: null, stagingUrl: null, commitSha: null })
  expect(links.status()).toBe(404)
  expect((await links.json()).error.code).toBe('not-found')

  const removed = await send('DELETE', '/cards/1/criteria/1', { baseVersion: 1 })
  expect(removed.status()).toBe(404)
  const body = (await removed.json()) as { error: { code: string; message: string } }
  expect(body.error.code).toBe('not-found')
  expect(body.error.message).toContain('no such criterion')

  // The same `DELETE` without a body is refused before anything is read: no Content-Type is a 415.
  const bare = await send('DELETE', '/cards/1/criteria/1')
  expect(bare.status()).toBe(415)

  // The other routes answer their own methods only: a GET of a write path is Next's 405, never the catch-all. (The criteria route
  // has answered GET since task A8d, as the list of the rest of a card's criteria: its 404 is asserted in the test of the reads above.)
  for (const path of ['/cards/1/links', '/cards/1/move', '/cards/1/block', '/cards/1/unblock']) {
    expect((await request.get(`/api/v1${path}`, { headers: bearer(agent.token) })).status(), path).toBe(405)
  }
})

// The question and Decision writes of task A7b2 reach their routes through the production build. Request-only: the shared e2e project
// has no card, so a data call answers 404 `not-found` (stored with its key), which proves the body was read.
test('the A7b2 question and Decision writes reach their routes through the production build', async ({ request }) => {
  const post = (path: string, data?: unknown) =>
    request.fetch(`/api/v1${path}`, {
      method: 'POST',
      headers: { ...bearer(agent.token), 'Idempotency-Key': crypto.randomUUID(), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
      data: data === undefined ? undefined : JSON.stringify(data),
    })

  // A malformed {m} is the data layer's 422, before the body: no Content-Type needed.
  const malformed = await post('/cards/1/questions/0/answer')
  expect(malformed.status()).toBe(422)
  expect((await malformed.json()).error.code).toBe('not-a-question')
  const malformedDecision = await post('/cards/1/decisions/07/withdraw')
  expect(malformedDecision.status()).toBe(422)
  expect((await malformedDecision.json()).error.code).toBe('not-a-decision')

  for (const [path, data] of [
    ['/cards/1/questions', { body: 'Is this ready?', to: { role: 'qa' } }],
    ['/cards/1/questions/1/answer', { body: 'Yes' }],
    ['/cards/1/questions/1/withdraw', {}],
    ['/cards/1/decisions', { context: 'Which?', options: [{ label: 'A', tradeOff: 'a' }, { label: 'B', tradeOff: 'b' }], recommended: 1 }],
    ['/cards/1/decisions/1/withdraw', {}],
  ] as const) {
    const res = await post(path, data)
    expect(res.status(), path).toBe(404)
    expect((await res.json()).error.code, path).toBe('not-found')
  }

  // The bodies are strict: a field that is not part of the route is refused before anything is stored.
  const extra = await post('/cards/1/questions', { body: 'x', to: { role: 'qa' }, replyTo: 3 })
  expect(extra.status()).toBe(400)
  const badTo = await post('/cards/1/questions', { body: 'x', to: { user: 'Grok' } })
  expect(badTo.status()).toBe(400)
  expect(Object.keys((await badTo.json()).error.fields)).toEqual(['to'])

  // Only POST is served on these paths.
  for (const path of ['/cards/1/questions', '/cards/1/questions/1/answer', '/cards/1/decisions', '/cards/1/decisions/1/withdraw']) {
    expect((await request.get(`/api/v1${path}`, { headers: bearer(agent.token) })).status(), path).toBe(405)
  }
})

test('the A8b inbox routes reach their handlers through the production build', async ({ request }) => {
  // The shared e2e project has no cards, so the inbox is empty.
  const inbox = await request.get('/api/v1/inbox', { headers: bearer(agent.token) })
  expect(inbox.status()).toBe(200)
  expect(inbox.headers()['cache-control']).toBe('no-store')
  expect(await inbox.json()).toEqual({ items: [], openCount: 0, openCountCapped: false, next: null })
  const bad = await request.get('/api/v1/inbox?after=not-a-cursor', { headers: bearer(agent.token) })
  expect(bad.status()).toBe(400)
  expect(Object.keys((await bad.json()).error.fields)).toEqual(['after'])
  expect((await request.post('/api/v1/inbox', { headers: bearer(agent.token) })).status()).toBe(405)

  // The dismiss reads its body and its key (not a 415 and not a 405): the item does not exist, so the answer is the one 404.
  const dismiss = await request.fetch('/api/v1/inbox/1/1/dismiss', {
    method: 'POST',
    headers: { ...bearer(agent.token), 'Idempotency-Key': crypto.randomUUID(), 'Content-Type': 'application/json' },
    data: '{}',
  })
  expect(dismiss.status()).toBe(404)
  expect((await dismiss.json()).error).toEqual({ code: 'not-found', message: 'There is no such item in your inbox.' })
  // A malformed number answers the same bytes without a body or a key.
  const malformed = await request.fetch('/api/v1/inbox/007/1/dismiss', { method: 'POST', headers: bearer(agent.token) })
  expect(malformed.status()).toBe(404)
  expect((await malformed.json()).error.message).toBe('There is no such item in your inbox.')
  // Only POST is served there, and nothing without a token.
  expect((await request.get('/api/v1/inbox/1/1/dismiss', { headers: bearer(agent.token) })).status()).toBe(405)
  expect((await request.post('/api/v1/inbox/1/1/dismiss', { maxRedirects: 0 })).status()).toBe(401)
})

// Next decodes the path before it picks a route, so an undecodable path never reaches the catch-all: no handler runs. The status
// recorded here is what the production build gives (specs/features/agents.md says the same); the body must hold neither the token nor JSON.
test('an undecodable path never reaches a handler: the status is recorded and nothing is echoed', async ({ request }) => {
  const seen: Record<string, number> = {}
  for (const path of ['/api/v1/%', '/api/v1/cards/%zz']) {
    const res = await request.get(path, { headers: bearer(agent.token), maxRedirects: 0 })
    seen[path] = res.status()
    // Pinned on purpose: Next answers 500 here today. If a Next upgrade changes this, the test must fail so specs/features/agents.md is updated.
    expect(res.status(), path).toBe(500)
    const text = await res.text()
    expect(text, path).not.toContain(agent.token)
    expect(text, path).not.toContain('{"')
  }
  console.info(`undecodable path statuses: ${JSON.stringify(seen)}`)
})

// Every address the build can serve under `/api/v1/` or exactly `/api/mcp` answers the exact 401 envelope with no token, for each
// method the route exports. The list comes from the build's own manifest of app paths, so a route or page placed anywhere under
// `app/` (a route group, a wildcard folder) is found and tried, not only the ones in `app/api/v1`. `tests/agent-routes.test.ts`
// checks the same from the source; this checks the built result.
test('every built route that can serve an agent address answers the 401 envelope with no token', async ({ request }) => {
  const manifest = JSON.parse(readFileSync('.next/server/app-paths-manifest.json', 'utf8')) as Record<string, string>
  const expected = JSON.stringify({
    error: { code: 'unauthorized', message: 'Send a valid agent token as Authorization: Bearer <token>.' },
  })
  // The Pages Router is not used (a test fails when pages/ exists), so a build with a Pages Router entry would serve addresses this
  // sweep cannot see from the app manifest: fail on any page in the build other than Next's own.
  if (existsSync('.next/server/pages-manifest.json')) {
    const pages = JSON.parse(readFileSync('.next/server/pages-manifest.json', 'utf8')) as Record<string, string>
    expect(pagesManifestUnexpected(pages), 'the build lists Pages Router paths').toEqual([])
  }
  const keys = Object.keys(manifest).filter((key) => couldServeAgentAddress(addressOfManifestKey(key)))
  expect(keys, 'the agent route is in the manifest').toContain('/api/v1/me/route')
  expect(keys, 'the catch-all is in the manifest').toContain('/api/v1/[...path]/route')
  expect(keys, 'the MCP route is in the manifest').toContain('/api/mcp/route')
  // The app's catch-all page can match `/api/mcp` and `/api/v1/...` by its wildcard, but a route on the address wins over it (Next's
  // own precedence: the more specific address). So a page is skipped only when the source check finds that every agent address it
  // could match is served by its own route; any other page or file on an agent address fails here.
  const unshadowed = unshadowedOnAgentAddress(listAppEntries(process.cwd()), NAMED_BARE_V1_FALLBACKS).map((e) => e.file)
  expect(unshadowed, 'a page or file on an agent address that no route shadows').toEqual([])
  // The BUILT manifest is judged as well, not only the source: a key that is not a route on an agent address fails unless it is the
  // one named page (whose answer is the sign-in redirect or the not-found page, never data; the sweep below does not probe it).
  const notRoutes = keys.filter((key) => !key.endsWith('/route'))
  for (const key of notRoutes) {
    const source = sourceOfManifestKey(process.cwd(), key)
    const rel = source === null ? null : path.relative(process.cwd(), source).split(path.sep).join('/')
    expect(rel !== null && NAMED_BARE_V1_FALLBACKS.includes(rel), `${key} is a page or another file on an agent address, not a route and not the named fallback`).toBe(true)
  }
  for (const key of keys) {
    if (!key.endsWith('/route')) continue
    // A concrete address: groups and slots dropped, every wildcard segment becomes `x`.
    const url =
      '/' +
      key
        .split('/')
        .slice(1, -1)
        .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith('@'))
        .map((s) => (s.startsWith('[') ? 'x' : s))
        .join('/')
    const sourceFile = sourceOfManifestKey(process.cwd(), key)
    expect(sourceFile, `the source of ${key}`).not.toBeNull()
    const exported = exportedNames(readFileSync(sourceFile as string, 'utf8'))
    let answered = 0
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      const res = await request.fetch(url, { method, maxRedirects: 0 })
      const status = res.status()
      if (status === 401) {
        answered++
        if (method !== 'HEAD') expect(await res.text(), `${method} ${url}`).toBe(expected)
        expect(res.headers()['cache-control'], `${method} ${url}`).toBe('no-store')
      } else if (status === 405) {
        // Only for a method the route does not export (Next sends no Allow header, so read the route's own source).
        expect(isRefusalOfUnexportedMethod(method, exported), `${method} ${url} answered 405 but ${key} exports ${exported.join(', ')}`).toBe(true)
      } else if (method === 'OPTIONS' && status === 204) {
        // Next's own answer for OPTIONS when the route does not export it: no body, no data.
        expect(await res.text(), `${method} ${url}`).toBe('')
      } else {
        throw new Error(`${method} ${url} answered ${status} with no token (key ${key})`)
      }
    }
    expect(answered, `${url} answers 401 to at least one method`).toBeGreaterThan(0)
  }
})

test('after the token is revoked, the same token gives the 401', async ({ request }) => {
  const ok = await request.get('/api/v1/me', { headers: bearer(agent.token) })
  expect(ok.status()).toBe(200)
  await agent.revoke()
  const res = await request.get('/api/v1/me', { headers: bearer(agent.token) })
  expect(res.status()).toBe(401)
  expect(await res.text()).toBe(await (await request.get('/api/v1/me')).text())
})
