import { and, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { format } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authenticateToken, authenticateWith, describeAuthFailure, touchLastUsed, type AuthDb } from '@/lib/agent-auth/authenticate'
import { handleMe } from '@/lib/agent-auth/me'
import { unauthorizedResponse, unavailableResponse } from '@/lib/agent-auth/responses'
import { generateToken, hashToken } from '@/lib/agent-auth/token'
import * as schema from '@/lib/db/schema'
import { createAgentToken, revokeAgentToken } from '@/lib/agent-tokens/data'
import { addExistingUser, disableUser, enableUser } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { addBot, board, mint } from './agent-tokens-support'
import { sql, uniq } from './helpers'

// Authentication of an agent's request, against real rows. Each test runs in a transaction that is rolled back. Every token
// is a throwaway made by the code under test (or by generateToken) and kept in memory; assertions look for its absence in
// answers and logs and never print or snapshot it.

afterAll(async () => {
  await sql.end()
})

const db = drizzle(sql, { schema })
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class Rollback extends Error {}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      await fn(tx)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

// ---- what was logged: every console call of every test in this file, as the text it would print.
const logged: string[] = []
const used: string[] = [] // every token this file made or tried: none may appear in `logged`
const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => ({ m, spy: undefined as unknown as ReturnType<typeof vi.spyOn> }))
beforeEach(() => {
  for (const s of spies) s.spy = vi.spyOn(console, s.m).mockImplementation((...args: unknown[]) => void logged.push(format(...args)))
})
afterEach(() => {
  for (const s of spies) s.spy.mockRestore()
})

const track = (token: string) => {
  used.push(token)
  return token
}
const bearer = (token: string) => `Bearer ${token}`
const request = (headers: Record<string, string> = {}, init: RequestInit = {}, url = 'http://localhost/api/v1/me') =>
  new Request(url, { headers, ...init })

/** The 401 as bytes: status, every header and the body text. */
async function bytesOf(res: Response): Promise<string> {
  return JSON.stringify({ status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() })
}
const UNAUTHORIZED_BYTES = bytesOf(unauthorizedResponse())

async function expectUnauthorized(tx: Tx, req: Request, what: string) {
  const result = await authenticateToken(tx, req.headers.get('authorization'))
  expect(result, what).toEqual({ ok: false, reason: 'unauthorized' })
  const res = await handleMe(tx, req)
  expect(await bytesOf(res), what).toBe(await UNAUTHORIZED_BYTES)
}

describe('authenticateToken: a valid token', () => {
  it('gives the context and sets last_used_at, at most once a minute', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const t = await mint(tx, b, bot.memberId)
      const header = bearer(track(t.token.reveal()))
      const last = async () => (await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, t.tokenId)))[0]!.lastUsedAt

      expect(await last()).toBeNull()
      const first = await authenticateToken(tx, header)
      expect(first).toEqual({
        ok: true,
        context: { actor: { id: bot.userId }, projectId: b.id, slug: b.slug, tokenId: t.tokenId, memberId: bot.memberId },
      })
      const setAt = await last()
      expect(setAt).not.toBeNull()

      // Within a minute: not written again. Move it two minutes back with SQL: the next call moves it.
      expect((await authenticateToken(tx, header)).ok).toBe(true)
      expect(await last()).toEqual(setAt)
      await tx.execute(dsql`update public.agent_tokens set last_used_at = now() - interval '2 minutes' where id = ${t.tokenId}`)
      const old = await last()
      expect((await authenticateToken(tx, header)).ok).toBe(true)
      const moved = await last()
      expect(moved!.getTime()).toBeGreaterThan(old!.getTime())
      // Not audited.
      const audits = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.audit_log where action like 'token.%' and created_at >= now() and project_id = ${b.id}`)
      expect(audits[0]!.n).toBe(1) // only token.create
    })
  })

  it('touchLastUsed leaves a revoked token alone', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const fresh = await mint(tx, b, bot.memberId)
      const old = await mint(tx, b, bot.memberId)
      await tx.execute(dsql`update public.agent_tokens set last_used_at = now() - interval '2 hours' where id = ${old.tokenId}`)
      const lastOf = async (id: string) => (await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, id)))[0]!.lastUsedAt
      const oldBefore = await lastOf(old.tokenId)
      for (const t of [fresh, old]) {
        const r = await revokeAgentToken(tx, { id: b.owner }, b.slug, t.tokenId)
        expect(r.ok && r.value.changed, 'the token is revoked').toBe(true)
      }

      await touchLastUsed(tx, fresh.tokenId)
      await touchLastUsed(tx, old.tokenId)

      expect((await lastOf(fresh.tokenId)) === null, 'a revoked token that was never used stays unused').toBe(true)
      expect((await lastOf(old.tokenId))?.getTime() === oldBefore?.getTime(), 'a revoked token keeps its old time').toBe(true)
    })
  })

  it('touchLastUsed moves an unrevoked token\'s time at most once a minute', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const t = await mint(tx, b, bot.memberId)
      const lastOf = async () => (await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, t.tokenId)))[0]!.lastUsedAt

      await touchLastUsed(tx, t.tokenId)
      const first = await lastOf()
      expect(first !== null, 'the first touch sets the time').toBe(true)
      await touchLastUsed(tx, t.tokenId)
      expect((await lastOf())?.getTime() === first?.getTime(), 'a second touch within a minute changes nothing').toBe(true)
      await tx.execute(dsql`update public.agent_tokens set last_used_at = now() - interval '2 minutes' where id = ${t.tokenId}`)
      const old = await lastOf()
      await touchLastUsed(tx, t.tokenId)
      expect((await lastOf())!.getTime() > old!.getTime(), 'a touch after a minute moves the time').toBe(true)
    })
  })

  it('accepts the scheme in any case', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      expect((await authenticateToken(tx, `bearer ${token}`)).ok).toBe(true)
      expect((await authenticateToken(tx, `BEARER ${token}`)).ok).toBe(true)
    })
  })

  it('is not changed by what the context carries: nothing about rights', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b, undefined, ['approver'])
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      const r = await authenticateToken(tx, bearer(token))
      if (!r.ok) throw new Error('unauthorized')
      expect(Object.keys(r.context).sort()).toEqual(['actor', 'memberId', 'projectId', 'slug', 'tokenId'])
      expect(Object.keys(r.context.actor)).toEqual(['id'])
    })
  })
})

describe('authenticateToken: every failure is the same 401', () => {
  it('a well-formed unknown token', async () => {
    await inRollback(async (tx) => {
      await expectUnauthorized(tx, request({ authorization: bearer(track(generateToken())) }), 'unknown')
    })
  })

  it('the right token with one character changed, or its case changed', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      const last = token.at(-1)!
      const changed = token.slice(0, -1) + (last === 'A' ? 'B' : 'A')
      await expectUnauthorized(tx, request({ authorization: bearer(track(changed)) }), 'one character changed')
      const random = token.slice(4)
      for (const swapped of [random.toLowerCase(), random.toUpperCase()]) {
        if (swapped === random) continue // a random part with no letter of that case cannot change
        await expectUnauthorized(tx, request({ authorization: bearer(track(`aoa_${swapped}`)) }), 'case changed')
      }
      // The scheme's case is not the token's case: this one still works.
      expect((await authenticateToken(tx, `bearer ${token}`)).ok).toBe(true)
    })
  })

  it('a revoked token', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const t = await mint(tx, b, bot.memberId)
      const token = track(t.token.reveal())
      expect((await authenticateToken(tx, bearer(token))).ok).toBe(true)
      await tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${b.owner} where id = ${t.tokenId}`)
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'revoked')
    })
  })

  it('an expired token', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track(generateToken())
      await tx.execute(dsql`
        insert into public.agent_tokens (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id, created_at, expires_at)
        values (${b.id}, ${bot.memberId}, 1, ${hashToken(token)}, ${token.slice(0, 12)}, 'expired', ${b.owner}, now() - interval '2 days', now() - interval '1 day')`)
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'expired')
      // The same row with an expiry in the future works.
      const live = track(generateToken())
      await tx.execute(dsql`
        insert into public.agent_tokens (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id, expires_at)
        values (${b.id}, ${bot.memberId}, 2, ${hashToken(live)}, ${live.slice(0, 12)}, 'live', ${b.owner}, now() + interval '1 day')`)
      expect((await authenticateToken(tx, bearer(live))).ok).toBe(true)
    })
  })

  it('a disabled user row is refused and the authentication does not revoke by itself: the same token works once the row is enabled (set by SQL)', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, bot.userId))
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'disabled agent')
      await tx.update(schema.users).set({ disabledAt: null }).where(eq(schema.users.id, bot.userId))
      expect((await authenticateToken(tx, bearer(token))).ok).toBe(true)
    })
  })

  it('disableUser then enableUser: the token stays refused, because disabling revoked it (decision 56)', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      expect((await authenticateToken(tx, bearer(token))).ok).toBe(true)
      expect(await disableUser(tx, { id: b.owner }, bot.userId)).toEqual({ ok: true, value: { changed: true } })
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'disabled agent, token revoked')
      expect(await enableUser(tx, { id: b.owner }, bot.userId)).toEqual({ ok: true, value: { changed: true } })
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'enabled again, the token is still revoked')
      // A token made after the enable works.
      const fresh = track((await mint(tx, b, bot.memberId)).token.reveal())
      expect((await authenticateToken(tx, bearer(fresh))).ok).toBe(true)
    })
  })

  it('an agent disabled by SQL with a live token: enableUser revokes the token, so it is refused after the enable (decision 56)', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, bot.userId))
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'disabled by SQL')
      expect(await enableUser(tx, { id: b.owner }, bot.userId)).toEqual({ ok: true, value: { changed: true } })
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'enabled, the leftover token was revoked')
    })
  })

  it('a removed membership', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      expect((await authenticateToken(tx, bearer(token))).ok).toBe(true)
      await tx.delete(schema.projectMembers).where(eq(schema.projectMembers.id, bot.memberId))
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'removed membership')
    })
  })

  it('an archived project', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, b.id))
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'archived project')
    })
  })

  it('a token row on a person\'s membership (the trigger skipped, so the query\'s own kind check is what refuses)', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const token = track(generateToken())
      // The insert the trigger would refuse. session_replication_role = replica skips ordinary triggers and foreign-key
      // triggers, for this transaction only; it is put back at once.
      await tx.execute(dsql`set local session_replication_role = replica`)
      await tx.execute(dsql`
        insert into public.agent_tokens (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id)
        values (${b.id}, ${b.ownerMemberId}, 1, ${hashToken(token)}, ${token.slice(0, 12)}, 'person', ${b.owner})`)
      await tx.execute(dsql`set local session_replication_role = origin`)
      const stored = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.agent_tokens where member_id = ${b.ownerMemberId}`)
      expect(stored[0]!.n).toBe(1) // the row exists, so only the query's `u.kind = 'agent'` keeps it out
      await expectUnauthorized(tx, request({ authorization: bearer(token) }), 'a person\'s membership')
    })
  })

  it('a malformed header, no header, and another scheme', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      const noQuery: AuthDb = { select: () => { throw new Error('queried') }, update: () => { throw new Error('queried') } } as unknown as AuthDb
      for (const header of [null, '', 'Bearer', 'Bearer ', token, `Basic ${token}`, `Bearer  ${token}`, `Bearer ${token} `, `Bearer ${token}, Bearer ${token}`, `Bearer aob_${token.slice(4)}`, `Bearer ${'x'.repeat(10_000)}`]) {
        // No database query at all for these: a handle that throws on any use is enough.
        expect(await authenticateToken(noQuery, header), String(header).slice(0, 20)).toEqual({ ok: false, reason: 'unauthorized' })
        const req = header === null ? request() : request({ authorization: header })
        // Headers trims blanks around a value (a trailing space), so what arrives through a Request is then a well-formed
        // header: only the direct check above applies to those.
        if (req.headers.get('authorization') !== header) continue
        await expectUnauthorized(tx, req, `header ${String(header).slice(0, 20)}`)
      }
    })
  })

  it('the token sent anywhere but the Authorization header: a query string, a cookie, X-Api-Key, a POST body', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = track((await mint(tx, b, bot.memberId)).token.reveal())
      await expectUnauthorized(tx, request({}, {}, `http://localhost/api/v1/me?access_token=${token}`), 'query string')
      await expectUnauthorized(tx, request({ cookie: `access_token=${token}; token=${token}; session=${token}` }), 'cookie')
      await expectUnauthorized(tx, request({ 'x-api-key': token }), 'x-api-key')
      await expectUnauthorized(tx, request({ 'x-api-key': bearer(token), 'x-authorization': bearer(token), 'proxy-authorization': bearer(token) }), 'other headers')
      await expectUnauthorized(tx, request({ 'content-type': 'application/json' }, { method: 'POST', body: JSON.stringify({ token, access_token: token, authorization: bearer(token) }) }), 'body')
      await expectUnauthorized(tx, request({ 'content-type': 'application/x-www-form-urlencoded' }, { method: 'POST', body: `access_token=${token}` }), 'form body')
      // And the header alone does work, so the cases above are refused for the right reason.
      expect((await handleMe(tx, request({ authorization: bearer(token) }))).status).toBe(200)
    })
  })
})

describe('authenticateToken: scope', () => {
  it('a token of project A gives project A and A\'s roles only, for an agent that is in A and in B', async () => {
    await inRollback(async (tx) => {
      const a = await board(tx)
      const bot = await addBot(tx, a, undefined, ['product', 'qa'])
      const slugB = `p${uniq()}`
      const projectB = await createProject(tx, { id: a.owner }, { name: 'Other shop', slug: slugB, description: '' })
      if (!projectB.ok) throw new Error('fixture')
      const rolesB = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, projectB.value.id))
      const approverB = rolesB.find((r) => r.key === 'approver')!
      const joined = await addExistingUser(tx, { id: a.owner }, slugB, bot.userId, [approverB.id])
      if (!joined.ok) throw new Error('fixture')

      const tokenA = await mint(tx, a, bot.memberId, 'for a')
      const tokenB = await createAgentToken(tx, { id: a.owner }, slugB, joined.value.memberId, { label: 'for b' })
      if (!tokenB.ok) throw new Error('fixture')
      const secretA = track(tokenA.token.reveal())
      const secretB = track(tokenB.value.token.reveal())

      const ra = await authenticateToken(tx, bearer(secretA))
      const rb = await authenticateToken(tx, bearer(secretB))
      if (!ra.ok || !rb.ok) throw new Error('unauthorized')
      expect(ra.context).toMatchObject({ slug: a.slug, projectId: a.id, memberId: bot.memberId, actor: { id: bot.userId } })
      expect(rb.context).toMatchObject({ slug: slugB, projectId: projectB.value.id, memberId: joined.value.memberId, actor: { id: bot.userId } })

      const meA = await (await handleMe(tx, request({ authorization: bearer(secretA) }))).json()
      const meB = await (await handleMe(tx, request({ authorization: bearer(secretB) }))).json()
      expect(meA.project.slug).toBe(a.slug)
      expect(meA.roles).toEqual(['product', 'qa'])
      expect(meB.project.slug).toBe(slugB)
      expect(meB.roles).toEqual(['approver'])
      expect(meA.token.label).toBe('for a')
      expect(meB.token.label).toBe('for b')
    })
  })
})

describe('GET /api/v1/me (handleMe)', () => {
  it('answers 200 with the agent, the project, the roles in order and the token\'s prefix and label, and nothing else', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      // Roles are listed in the project's role order (product, developer, qa, approver), whatever order they were given.
      const bot = await addBot(tx, b, `bot${uniq()}`, ['qa', 'product'])
      const t = await mint(tx, b, bot.memberId, 'bot box')
      const secret = track(t.token.reveal())
      const res = await handleMe(tx, request({ authorization: bearer(secret) }))
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      const text = await res.text()
      expect(JSON.parse(text)).toEqual({
        agent: { handle: bot.handle, displayName: 'Grok Bot', agentKind: 'grok' },
        project: { slug: b.slug, name: 'Shop' },
        roles: ['product', 'qa'],
        token: { prefix: secret.slice(0, 12), label: 'bot box' },
      })
      // No id, no hash, no token.
      for (const id of [bot.userId, bot.memberId, b.id, t.tokenId]) expect(text).not.toContain(id)
      expect(text).not.toContain(hashToken(secret))
      expect(text).not.toContain(secret.slice(4))
    })
  })

  it('leaves out an archived role the member still holds', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b, undefined, ['product', 'qa'])
      const secret = track((await mint(tx, b, bot.memberId)).token.reveal())
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(and(eq(schema.projectRoles.projectId, b.id), eq(schema.projectRoles.key, 'qa')))
      const body = await (await handleMe(tx, request({ authorization: bearer(secret) }))).json()
      expect(body.roles).toEqual(['product'])
    })
  })
})

// ---- a handle whose queries return the rows given (or throw), to reach branches the real tables cannot.
function fakeDb(outcome: { rows?: unknown[]; throws?: Error; updateThrows?: Error }): AuthDb {
  const chain: unknown = new Proxy(function () {}, {
    get: (_t, prop) => {
      if (prop === 'then') {
        if (outcome.throws) return (_res: unknown, rej: (e: unknown) => void) => rej(outcome.throws)
        return (res: (v: unknown) => void) => res(outcome.rows ?? [])
      }
      return () => chain
    },
    apply: () => chain,
  })
  const updateChain: unknown = new Proxy(function () {}, {
    get: (_t, prop) => {
      if (prop === 'then') {
        if (outcome.updateThrows) return (_res: unknown, rej: (e: unknown) => void) => rej(outcome.updateThrows)
        return (res: (v: unknown) => void) => res([])
      }
      return () => updateChain
    },
    apply: () => updateChain,
  })
  return { select: () => chain, update: () => updateChain } as unknown as AuthDb
}

describe('authenticateToken: the constant-time comparison', () => {
  const row = (hash: string) => ({
    tokenId: '11111111-1111-4111-8111-111111111111',
    tokenHash: hash,
    lastUsedAt: new Date(),
    memberId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    projectId: '44444444-4444-4444-8444-444444444444',
    slug: 'shop',
  })

  it('accepts the row whose stored hash equals the computed one', async () => {
    const token = track(generateToken())
    const r = await authenticateToken(fakeDb({ rows: [row(hashToken(token))] }), bearer(token))
    expect(r.ok).toBe(true)
  })

  it('refuses a row whose stored hash differs, or has another length (cannot happen; the branch exists)', async () => {
    const token = track(generateToken())
    expect(await authenticateToken(fakeDb({ rows: [row(hashToken(generateToken()))] }), bearer(token))).toEqual({ ok: false, reason: 'unauthorized' })
    expect(await authenticateToken(fakeDb({ rows: [row('ab')] }), bearer(token))).toEqual({ ok: false, reason: 'unauthorized' })
  })
})

describe('logs and errors never hold a token', () => {
  const FAILURES = (token: string, hash: string) => [
    new Error(`connection broke while checking ${token}`),
    new Error(`Failed query: select ... where "token_hash" = $1 params: ${hash}`),
    Object.assign(new Error(`${token} ${hash}`), { code: '08006' }),
    new Error(`long ${'q'.repeat(150)} ${token}`),
  ]

  it('a database error is a 503 through the wrapper, with nothing about the token logged', async () => {
    const token = track(generateToken())
    const hash = hashToken(token)
    for (const failure of FAILURES(token, hash)) {
      const result = await authenticateWith(fakeDb({ throws: failure }), request({ authorization: bearer(token) }))
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.response.status).toBe(503)
      expect(await bytesOf(result.response)).toBe(await bytesOf(unavailableResponse()))
    }
    expect(logged.some((l) => l.startsWith('agent auth failed: '))).toBe(true)
    // Through handleMe, the same.
    const res = await handleMe(fakeDb({ throws: new Error(`x ${token}`) }), request({ authorization: bearer(token) }))
    expect(res.status).toBe(503)
  })

  it('a failed last-used update is logged redacted and does not fail the request', async () => {
    const token = track(generateToken())
    const hash = hashToken(token)
    const stale = { tokenId: 'a', tokenHash: hash, lastUsedAt: null, memberId: 'b', userId: 'c', projectId: 'd', slug: 'shop' }
    const r = await authenticateToken(fakeDb({ rows: [stale], updateThrows: new Error(`update failed for ${token} ${hash}`) }), bearer(token))
    expect(r.ok).toBe(true)
    expect(logged.some((l) => l.startsWith('agent token last-used update failed: '))).toBe(true)
  })

  it('describeAuthFailure removes the credential and its hash even where the message is cut', async () => {
    const token = track(generateToken())
    const hash = hashToken(token)
    // A token that straddles the 200-character cut of the shared formatter is removed before it is cut.
    const padded = `${'p'.repeat(170)}${token}${hash}`
    const line = describeAuthFailure(new Error(padded), bearer(token))
    for (const secret of [token, token.slice(4), token.slice(4, 30), hash, hash.slice(0, 20)]) expect(line).not.toContain(secret)
    // With no usable header the shape rules still remove token- and hash-shaped text.
    const line2 = describeAuthFailure(new Error(`${token} ${hash}`), null)
    for (const secret of [token, token.slice(4), hash]) expect(line2).not.toContain(secret)
  })

  it('every line any test in this file logged is free of every token it used', async () => {
    // This test runs last in the file: `logged` holds everything the spies caught so far.
    expect(logged.length).toBeGreaterThan(0)
    for (const line of logged) {
      for (const token of used) {
        expect(line).not.toContain(token)
        expect(line).not.toContain(token.slice(4))
        expect(line).not.toContain(hashToken(token))
      }
    }
  })
})
