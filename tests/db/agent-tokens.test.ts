import { and, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import { hashToken, OneTimeSecret } from '@/lib/agent-auth/token'
import * as schema from '@/lib/db/schema'
import { createAgentToken, listAgentTokens, revokeAgentToken, TOKEN_CREATE, TOKEN_REVOKE } from '@/lib/agent-tokens/data'
import { addAgent, addExistingUser } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { addBot, board, mint, person } from './agent-tokens-support'
import { sql, uniq } from './helpers'

// Tests of the owner's token functions with real rows. Each test runs in a transaction that is rolled back, so the data
// functions' own transactions become savepoints and nothing is left behind. Tokens are throwaway values made by the
// functions under test; the assertions compare against the in-memory value and never print or snapshot it.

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

// Only rows written by this test: now() is the start of its transaction, and audit_log is append-only.
const SINCE_START = dsql`${schema.auditLog.createdAt} >= now()`
const auditRows = (tx: Tx, action: string, projectId: string) =>
  tx
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, action), eq(schema.auditLog.projectId, projectId), SINCE_START))
const tokenRows = (tx: Tx, memberId: string) => tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.memberId, memberId))

describe('createAgentToken', () => {
  it('makes a token for an agent member, stores only its hash and prefix, and audits it', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const r = await createAgentToken(tx, { id: b.owner }, b.slug, bot.memberId, { label: '  bot box  ' })
      expect(r.ok).toBe(true)
      if (!r.ok) return
      const secret = r.value.token.reveal()
      expect(r.value.token).toBeInstanceOf(OneTimeSecret)
      expect(secret).toMatch(/^aoa_[A-Za-z0-9_-]{43}$/)
      expect(r.value.prefix).toBe(secret.slice(0, 12))
      expect(r.value.label).toBe('bot box')

      const [row] = await tokenRows(tx, bot.memberId)
      expect(row).toMatchObject({
        id: r.value.tokenId,
        projectId: b.id,
        memberId: bot.memberId,
        slot: 1,
        tokenHash: hashToken(secret),
        displayPrefix: secret.slice(0, 12),
        label: 'bot box',
        createdByUserId: b.owner,
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        revokedByUserId: null,
      })

      // No column of the row and no audit row holds the token or its random part.
      const random = secret.slice(4)
      const stored = await tx.execute<{ t: string }>(dsql`select to_jsonb(t)::text as t from public.agent_tokens t where t.id = ${r.value.tokenId}`)
      expect(stored[0]!.t).not.toContain(secret)
      expect(stored[0]!.t).not.toContain(random)
      const audits = await auditRows(tx, TOKEN_CREATE, b.id)
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({
        actorUserId: b.owner,
        action: 'token.create',
        targetType: 'agent_token',
        targetId: r.value.tokenId,
        projectId: b.id,
        details: { memberId: bot.memberId, userId: bot.userId, handle: bot.handle, label: 'bot box', prefix: secret.slice(0, 12) },
      })
      expect(Object.keys(audits[0]!.details as object).sort()).toEqual(['handle', 'label', 'memberId', 'prefix', 'userId'])
      const everyAudit = await tx.execute<{ n: number }>(
        dsql`select count(*)::int as n from public.audit_log where details::text like ${'%' + random + '%'} or details::text like ${'%' + hashToken(secret) + '%'} or target_id::text like ${'%' + random + '%'}`,
      )
      expect(everyAudit[0]!.n).toBe(0)
    })
  })

  it('does not print the token when the result is serialised or logged', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const r = await mint(tx, b, bot.memberId)
      const secret = r.token.reveal()
      expect(JSON.stringify(r)).not.toContain(secret)
      expect(String(r.token)).toBe('[redacted]')
      expect(`${r.token}`).not.toContain(secret.slice(4))
    })
  })

  it('gives the second token the other place and each its own hash', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const first = await mint(tx, b, bot.memberId, 'one')
      const second = await mint(tx, b, bot.memberId, 'two')
      expect(first.token.reveal()).not.toBe(second.token.reveal())
      const rows = await tokenRows(tx, bot.memberId)
      expect(rows.map((r) => r.slot).sort()).toEqual([1, 2])
      expect(new Set(rows.map((r) => r.tokenHash)).size).toBe(2)
      expect(await auditRows(tx, TOKEN_CREATE, b.id)).toHaveLength(2)
    })
  })

  it('refuses a third token (too-many-tokens) and writes no audit row for it', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      await mint(tx, b, bot.memberId)
      await mint(tx, b, bot.memberId)
      const r = await createAgentToken(tx, { id: b.owner }, b.slug, bot.memberId, { label: 'three' })
      expect(r).toEqual({ ok: false, reason: 'too-many-tokens' })
      expect(await tokenRows(tx, bot.memberId)).toHaveLength(2)
      expect(await auditRows(tx, TOKEN_CREATE, b.id)).toHaveLength(2)
    })
  })

  it('after a revoke, a new token takes the freed place', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const first = await mint(tx, b, bot.memberId)
      await mint(tx, b, bot.memberId)
      const [firstRow] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, first.tokenId))
      expect(await revokeAgentToken(tx, { id: b.owner }, b.slug, first.tokenId)).toEqual({ ok: true, value: { changed: true } })
      const third = await mint(tx, b, bot.memberId, 'three')
      const [thirdRow] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, third.tokenId))
      expect(thirdRow!.slot).toBe(firstRow!.slot)
      const again = await createAgentToken(tx, { id: b.owner }, b.slug, bot.memberId, { label: 'four' })
      expect(again).toEqual({ ok: false, reason: 'too-many-tokens' })
    })
  })

  it('refuses a person who is not the owner (forbidden) and writes nothing', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const other = await person(tx)
      const r = await createAgentToken(tx, { id: other }, b.slug, bot.memberId, { label: 'x' })
      expect(r).toEqual({ ok: false, reason: 'forbidden' })
      expect(await tokenRows(tx, bot.memberId)).toHaveLength(0)
      expect(await auditRows(tx, TOKEN_CREATE, b.id)).toHaveLength(0)
    })
  })

  it('refuses an agent as the actor (forbidden), a disabled owner (forbidden) and a malformed or unknown actor', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      expect(await createAgentToken(tx, { id: bot.userId }, b.slug, bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await createAgentToken(tx, { id: 'nope' }, b.slug, bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await createAgentToken(tx, { id: '00000000-0000-4000-8000-000000000000' }, b.slug, bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'forbidden' })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, b.owner))
      expect(await createAgentToken(tx, { id: b.owner }, b.slug, bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await tokenRows(tx, bot.memberId)).toHaveLength(0)
    })
  })

  it('answers forbidden before not-found or invalid', async () => {
    await inRollback(async (tx) => {
      await board(tx)
      const other = await person(tx)
      expect(await createAgentToken(tx, { id: other }, 'no-such-project', 'not-an-id', { label: '' })).toEqual({ ok: false, reason: 'forbidden' })
    })
  })

  it('answers not-found for a malformed slug or member id, an unknown member, and a member of another project', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const a = { id: b.owner }
      expect(await createAgentToken(tx, a, 'Not A Slug', bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await createAgentToken(tx, a, b.slug, 'not-a-uuid', { label: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await createAgentToken(tx, a, b.slug, '00000000-0000-4000-8000-000000000000', { label: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await createAgentToken(tx, a, 'unknown-project', bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'not-found' })

      // A member of project B named with project A's slug.
      const slugB = `p${uniq()}`
      const projectB = await createProject(tx, a, { name: 'Other', slug: slugB, description: '' })
      if (!projectB.ok) throw new Error('fixture')
      const rolesB = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, projectB.value.id))
      const added = await addAgent(tx, a, slugB, { displayName: 'B bot', handle: `bb${uniq()}`, agentKind: 'grok', roleIds: [rolesB[0]!.id] })
      if (!added.ok) throw new Error('fixture')
      expect(await createAgentToken(tx, a, b.slug, added.value.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await tokenRows(tx, added.value.memberId)).toHaveLength(0)
    })
  })

  it('answers not-found for an archived project', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, b.id))
      expect(await createAgentToken(tx, { id: b.owner }, b.slug, bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await tokenRows(tx, bot.memberId)).toHaveLength(0)
    })
  })

  it('refuses a person\'s membership (not-an-agent) and a disabled agent (user-disabled)', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const a = { id: b.owner }
      expect(await createAgentToken(tx, a, b.slug, b.ownerMemberId, { label: 'x' })).toEqual({ ok: false, reason: 'not-an-agent' })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, bot.userId))
      expect(await createAgentToken(tx, a, b.slug, bot.memberId, { label: 'x' })).toEqual({ ok: false, reason: 'user-disabled' })
      expect(await tokenRows(tx, bot.memberId)).toHaveLength(0)
      expect(await tokenRows(tx, b.ownerMemberId)).toHaveLength(0)
      expect(await auditRows(tx, TOKEN_CREATE, b.id)).toHaveLength(0)
    })
  })

  it('refuses a bad label (invalid, with the field) and writes nothing', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const a = { id: b.owner }
      for (const raw of [{ label: '' }, { label: '   ' }, { label: 'x'.repeat(101) }, { label: 'a\nb' }, { label: 'a‮b' }, {}, undefined, null, 'label']) {
        const r = await createAgentToken(tx, a, b.slug, bot.memberId, raw)
        expect(r.ok, JSON.stringify(raw)).toBe(false)
        if (r.ok) continue
        expect(r.reason).toBe('invalid')
        expect(r).toMatchObject({ fields: { label: expect.any(String) } })
      }
      expect(await tokenRows(tx, bot.memberId)).toHaveLength(0)
    })
  })

  it('mints a token for the same agent in each project it belongs to, independently', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const a = { id: b.owner }
      const slugB = `p${uniq()}`
      const projectB = await createProject(tx, a, { name: 'Other', slug: slugB, description: '' })
      if (!projectB.ok) throw new Error('fixture')
      const rolesB = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, projectB.value.id))
      const joined = await addExistingUser(tx, a, slugB, bot.userId, [rolesB[0]!.id])
      if (!joined.ok) throw new Error('fixture')
      await mint(tx, b, bot.memberId)
      await mint(tx, b, bot.memberId)
      const inB = await createAgentToken(tx, a, slugB, joined.value.memberId, { label: 'b' })
      expect(inB.ok).toBe(true)
    })
  })
})

describe('listAgentTokens', () => {
  it('lists the project\'s tokens, newest first, with no hash', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const first = await mint(tx, b, bot.memberId, 'one')
      const second = await mint(tx, b, bot.memberId, 'two')
      // created_at is the transaction's now() for both, so order the rows by moving the first one back.
      await tx.execute(dsql`alter table public.agent_tokens disable trigger agent_tokens_immutable`)
      await tx.execute(dsql`update public.agent_tokens set created_at = now() - interval '1 hour' where id = ${first.tokenId}`)
      await tx.execute(dsql`alter table public.agent_tokens enable trigger agent_tokens_immutable`)
      const r = await listAgentTokens(tx, { id: b.owner }, b.slug)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.value.map((t) => t.label)).toEqual(['two', 'one'])
      expect(r.value[0]).toMatchObject({
        tokenId: second.tokenId,
        memberId: bot.memberId,
        userId: bot.userId,
        handle: bot.handle,
        displayName: 'Grok Bot',
        prefix: second.prefix,
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        active: true,
      })
      for (const t of r.value) {
        expect(Object.keys(t)).not.toContain('tokenHash')
        expect(Object.keys(t)).not.toContain('token_hash')
      }
      const text = JSON.stringify(r.value)
      for (const secret of [first.token.reveal(), second.token.reveal()]) {
        expect(text).not.toContain(secret.slice(4))
        expect(text).not.toContain(hashToken(secret))
      }
    })
  })

  it('shows active as false for a revoked token and for an expired one', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const revoked = await mint(tx, b, bot.memberId, 'revoked')
      await revokeAgentToken(tx, { id: b.owner }, b.slug, revoked.tokenId)
      const live = await mint(tx, b, bot.memberId, 'live')
      // An expired token, one for another agent, made by SQL: nothing in the app sets an expiry yet.
      const other = await addBot(tx, b)
      await tx.execute(dsql`
        insert into public.agent_tokens (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id, created_at, expires_at)
        values (${b.id}, ${other.memberId}, 1, ${hashToken(`aoa_${'x'.repeat(43)}`)}, 'aoa_xxxxxxxx', 'expired', ${b.owner}, now() - interval '2 days', now() - interval '1 day')`)
      const r = await listAgentTokens(tx, { id: b.owner }, b.slug)
      if (!r.ok) throw new Error(r.reason)
      const active = Object.fromEntries(r.value.map((t) => [t.label, t.active]))
      expect(active).toEqual({ revoked: false, live: true, expired: false })
      expect(r.value.find((t) => t.label === 'revoked')!.revokedAt).not.toBeNull()
      expect(r.value.find((t) => t.label === 'expired')!.expiresAt).not.toBeNull()
      expect(live.tokenId).toBeTruthy()
    })
  })

  it('is owner only (forbidden before not-found) and shows nothing of another project', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      await mint(tx, b, bot.memberId)
      const other = await person(tx)
      expect(await listAgentTokens(tx, { id: other }, b.slug)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listAgentTokens(tx, { id: other }, 'unknown')).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listAgentTokens(tx, { id: bot.userId }, b.slug)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listAgentTokens(tx, { id: b.owner }, 'unknown')).toEqual({ ok: false, reason: 'not-found' })
      expect(await listAgentTokens(tx, { id: b.owner }, 'Not A Slug')).toEqual({ ok: false, reason: 'not-found' })
      const slugB = `p${uniq()}`
      const projectB = await createProject(tx, { id: b.owner }, { name: 'Other', slug: slugB, description: '' })
      if (!projectB.ok) throw new Error('fixture')
      expect(await listAgentTokens(tx, { id: b.owner }, slugB)).toEqual({ ok: true, value: [] })
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, b.id))
      expect(await listAgentTokens(tx, { id: b.owner }, b.slug)).toEqual({ ok: false, reason: 'not-found' })
    })
  })
})

describe('revokeAgentToken', () => {
  it('sets both columns, writes token.revoke, and a second revoke changes nothing', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const t = await mint(tx, b, bot.memberId, 'to revoke')
      const a = { id: b.owner }
      expect(await revokeAgentToken(tx, a, b.slug, t.tokenId)).toEqual({ ok: true, value: { changed: true } })
      const [row] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, t.tokenId))
      expect(row!.revokedAt).not.toBeNull()
      expect(row!.revokedByUserId).toBe(b.owner)
      const audits = await auditRows(tx, TOKEN_REVOKE, b.id)
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({
        actorUserId: b.owner,
        action: 'token.revoke',
        targetType: 'agent_token',
        targetId: t.tokenId,
        projectId: b.id,
        details: { memberId: bot.memberId, userId: bot.userId, handle: bot.handle, label: 'to revoke', prefix: t.prefix },
      })
      expect(JSON.stringify(audits[0]!.details)).not.toContain(t.token.reveal().slice(4))

      const revokedAt = row!.revokedAt
      expect(await revokeAgentToken(tx, a, b.slug, t.tokenId)).toEqual({ ok: true, value: { changed: false } })
      expect(await auditRows(tx, TOKEN_REVOKE, b.id)).toHaveLength(1)
      const [again] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, t.tokenId))
      expect(again!.revokedAt).toEqual(revokedAt)
    })
  })

  it('works for a disabled agent\'s token', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const t = await mint(tx, b, bot.memberId)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, bot.userId))
      expect(await revokeAgentToken(tx, { id: b.owner }, b.slug, t.tokenId)).toEqual({ ok: true, value: { changed: true } })
    })
  })

  it('refuses a non-owner, an agent, and a disabled owner (forbidden) and writes nothing', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const t = await mint(tx, b, bot.memberId)
      const other = await person(tx)
      expect(await revokeAgentToken(tx, { id: other }, b.slug, t.tokenId)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await revokeAgentToken(tx, { id: bot.userId }, b.slug, t.tokenId)).toEqual({ ok: false, reason: 'forbidden' })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, b.owner))
      expect(await revokeAgentToken(tx, { id: b.owner }, b.slug, t.tokenId)).toEqual({ ok: false, reason: 'forbidden' })
      const [row] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, t.tokenId))
      expect(row!.revokedAt).toBeNull()
      expect(await auditRows(tx, TOKEN_REVOKE, b.id)).toHaveLength(0)
    })
  })

  it('answers not-found for a token of another project, a malformed or unknown id, and an archived or unknown project', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const a = { id: b.owner }
      const slugB = `p${uniq()}`
      const projectB = await createProject(tx, a, { name: 'Other', slug: slugB, description: '' })
      if (!projectB.ok) throw new Error('fixture')
      const rolesB = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, projectB.value.id))
      const added = await addAgent(tx, a, slugB, { displayName: 'B bot', handle: `bb${uniq()}`, agentKind: 'grok', roleIds: [rolesB[0]!.id] })
      if (!added.ok) throw new Error('fixture')
      const tokenB = await createAgentToken(tx, a, slugB, added.value.memberId, { label: 'b' })
      if (!tokenB.ok) throw new Error('fixture')

      // Project B's token through project A's slug.
      expect(await revokeAgentToken(tx, a, b.slug, tokenB.value.tokenId)).toEqual({ ok: false, reason: 'not-found' })
      const [row] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, tokenB.value.tokenId))
      expect(row!.revokedAt).toBeNull()
      expect(await revokeAgentToken(tx, a, b.slug, 'not-a-uuid')).toEqual({ ok: false, reason: 'not-found' })
      expect(await revokeAgentToken(tx, a, b.slug, '00000000-0000-4000-8000-000000000000')).toEqual({ ok: false, reason: 'not-found' })
      expect(await revokeAgentToken(tx, a, 'unknown', tokenB.value.tokenId)).toEqual({ ok: false, reason: 'not-found' })
      expect(await revokeAgentToken(tx, a, 'Not A Slug', tokenB.value.tokenId)).toEqual({ ok: false, reason: 'not-found' })
      const mine = await mint(tx, b, bot.memberId)
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, b.id))
      expect(await revokeAgentToken(tx, a, b.slug, mine.tokenId)).toEqual({ ok: false, reason: 'not-found' })
    })
  })
})
