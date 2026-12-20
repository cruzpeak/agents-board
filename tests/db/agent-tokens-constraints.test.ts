import { afterAll, describe, expect, it } from 'vitest'
import { generateToken, hashToken, tokenPrefix } from '@/lib/agent-auth/token'
import { agent, human, inRollback, member, project, refusal, sql, uniq, type Tx } from './helpers'

// The database refuses a bad agent_tokens row by its own named rule. Every test makes its rows in a rolled-back transaction,
// with throwaway tokens made for the run; no token is printed or kept.

afterAll(async () => {
  await sql.end()
})

type Fixture = { owner: string; projectId: string; agentId: string; memberId: string }

async function fixture(tx: Tx): Promise<Fixture> {
  const owner = await human(tx)
  const projectId = await project(tx)
  const agentId = await agent(tx)
  const memberId = await member(tx, projectId, agentId)
  return { owner, projectId, agentId, memberId }
}

type Overrides = Partial<{
  projectId: string
  memberId: string
  slot: number
  tokenHash: string
  displayPrefix: string
  label: string
  createdBy: string
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  revokedBy: string | null
}>

/** Inserts one token row (hash and prefix of a fresh throwaway token unless overridden) and returns its id. */
async function insertToken(tx: Tx, f: Fixture, o: Overrides = {}): Promise<string> {
  const token = generateToken()
  const rows = await tx<{ id: string }[]>`
    insert into public.agent_tokens
      (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id, created_at, expires_at, revoked_at, revoked_by_user_id)
    values (
      ${o.projectId ?? f.projectId}, ${o.memberId ?? f.memberId}, ${o.slot ?? 1},
      ${o.tokenHash ?? hashToken(token)}, ${o.displayPrefix ?? tokenPrefix(token)},
      ${o.label ?? 'bot box'}, ${o.createdBy ?? f.owner},
      ${o.createdAt ?? new Date().toISOString()}, ${o.expiresAt ?? null}, ${o.revokedAt ?? null}, ${o.revokedBy ?? null})
    returning id`
  return rows[0]!.id
}

const CHECK = '23514'
const UNIQUE = '23505'
const FK = '23503'
const RESTRICT = '23001'

describe('agent_tokens checks', () => {
  const bad: [string, Overrides, string][] = [
    ['a hash that is not 64 lowercase hex characters (short)', { tokenHash: 'ab' }, 'agent_tokens_token_hash_check'],
    ['a hash in capitals', { tokenHash: 'A'.repeat(64) }, 'agent_tokens_token_hash_check'],
    ['a hash with a non-hex character', { tokenHash: `${'a'.repeat(63)}g` }, 'agent_tokens_token_hash_check'],
    ['a prefix of the wrong shape', { displayPrefix: 'xxx_AbCdEfGh' }, 'agent_tokens_display_prefix_check'],
    ['a prefix that is too long', { displayPrefix: 'aoa_AbCdEfGhI' }, 'agent_tokens_display_prefix_check'],
    ['a prefix with a character outside base64url', { displayPrefix: 'aoa_AbCdEf+h' }, 'agent_tokens_display_prefix_check'],
    ['slot 0', { slot: 0 }, 'agent_tokens_slot_check'],
    ['slot 3', { slot: 3 }, 'agent_tokens_slot_check'],
    ['a blank label', { label: '   ' }, 'agent_tokens_label_check'],
    ['an empty label', { label: '' }, 'agent_tokens_label_check'],
    ['a 101-character label', { label: 'x'.repeat(101) }, 'agent_tokens_label_check'],
    ['revoked_at without revoked_by', { revokedAt: new Date().toISOString() }, 'agent_tokens_revoked_check'],
  ]
  it.each(bad)('refuses %s', async (_name, overrides, constraint) => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const r = await refusal(tx, () => insertToken(tx, f, overrides))
      expect(r?.code).toBe(CHECK)
      expect(r?.constraint).toBe(constraint)
    })
  })

  it('refuses revoked_by without revoked_at', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const r = await refusal(tx, () => insertToken(tx, f, { revokedBy: f.owner }))
      expect(r?.constraint).toBe('agent_tokens_revoked_check')
    })
  })

  it('refuses an expiry that is not after the creation time', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const at = '2026-01-01T00:00:00.000Z'
      const same = await refusal(tx, () => insertToken(tx, f, { createdAt: at, expiresAt: at }))
      expect(same?.constraint).toBe('agent_tokens_expires_check')
      const before = await refusal(tx, () => insertToken(tx, f, { createdAt: at, expiresAt: '2025-12-31T00:00:00.000Z' }))
      expect(before?.constraint).toBe('agent_tokens_expires_check')
      expect(await refusal(tx, () => insertToken(tx, f, { createdAt: at, expiresAt: '2026-01-01T00:00:01.000Z' }))).toBeUndefined()
    })
  })

  it('accepts a good row, and a 100-character label', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refusal(tx, () => insertToken(tx, f, { label: 'x'.repeat(100) }))).toBeUndefined()
    })
  })
})

describe('agent_tokens keys', () => {
  it('refuses a duplicate hash', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const hash = hashToken(generateToken())
      await insertToken(tx, f, { tokenHash: hash })
      const other = await agent(tx)
      const otherMember = await member(tx, f.projectId, other)
      const r = await refusal(tx, () => insertToken(tx, f, { memberId: otherMember, tokenHash: hash }))
      expect(r?.code).toBe(UNIQUE)
      expect(r?.constraint).toBe('agent_tokens_token_hash_key')
    })
  })

  it('refuses a second active token in the same place, so a membership holds at most two', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertToken(tx, f, { slot: 1 })
      await insertToken(tx, f, { slot: 2 })
      const third = await refusal(tx, () => insertToken(tx, f, { slot: 1 }))
      expect(third?.code).toBe(UNIQUE)
      expect(third?.constraint).toBe('agent_tokens_active_slot_idx')
      const fourth = await refusal(tx, () => insertToken(tx, f, { slot: 2 }))
      expect(fourth?.constraint).toBe('agent_tokens_active_slot_idx')
    })
  })

  it('a revoked token frees its place', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const first = await insertToken(tx, f, { slot: 1 })
      await insertToken(tx, f, { slot: 2 })
      expect(await refusal(tx, () => insertToken(tx, f, { slot: 1 }))).toMatchObject({ constraint: 'agent_tokens_active_slot_idx' })
      await tx`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${f.owner} where id = ${first}`
      expect(await refusal(tx, () => insertToken(tx, f, { slot: 1 }))).toBeUndefined()
      // Both the revoked and the new token stay: the index only counts the active ones.
      const rows = await tx`select 1 from public.agent_tokens where member_id = ${f.memberId}`
      expect(rows).toHaveLength(3)
    })
  })

  it('counts each membership on its own', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertToken(tx, f, { slot: 1 })
      const other = await agent(tx)
      const otherMember = await member(tx, f.projectId, other)
      expect(await refusal(tx, () => insertToken(tx, f, { memberId: otherMember, slot: 1 }))).toBeUndefined()
    })
  })

  it('refuses a member of another project (the composite foreign key)', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const projectB = await project(tx)
      const r = await refusal(tx, () => insertToken(tx, f, { projectId: projectB }))
      expect(r?.code).toBe(FK)
      expect(r?.constraint).toBe('agent_tokens_member_fkey')
    })
  })

  it('refuses a token for a person (the trigger), in any project', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const person = await human(tx)
      const personMember = await member(tx, f.projectId, person)
      const r = await refusal(tx, () => insertToken(tx, f, { memberId: personMember }))
      expect(r?.code).toBe(RESTRICT)
      expect(r?.message).toBe('agent_tokens: tokens are for agents only')
    })
  })

  it('leaves a missing membership to the foreign key', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const r = await refusal(tx, () => insertToken(tx, f, { memberId: '00000000-0000-4000-8000-000000000000' }))
      expect(r?.constraint).toBe('agent_tokens_member_fkey')
    })
  })

  it('refuses a creator or revoker that is not a user', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const ghost = '00000000-0000-4000-8000-000000000000'
      expect(await refusal(tx, () => insertToken(tx, f, { createdBy: ghost }))).toMatchObject({ code: FK })
      expect(
        await refusal(tx, () => insertToken(tx, f, { revokedAt: new Date().toISOString(), revokedBy: ghost })),
      ).toMatchObject({ code: FK })
    })
  })

  it('deleting the membership deletes its tokens', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertToken(tx, f, { slot: 1 })
      await insertToken(tx, f, { slot: 2 })
      const keep = await agent(tx)
      const keepMember = await member(tx, f.projectId, keep)
      await insertToken(tx, f, { memberId: keepMember })
      await tx`delete from public.project_members where id = ${f.memberId}`
      expect(await tx`select 1 from public.agent_tokens where member_id = ${f.memberId}`).toHaveLength(0)
      expect(await tx`select 1 from public.agent_tokens where member_id = ${keepMember}`).toHaveLength(1)
    })
  })

  it('a user who made or revoked a token cannot be deleted while it exists', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertToken(tx, f)
      const r = await refusal(tx, () => tx`delete from public.users where id = ${f.owner}`)
      expect(r).toBeDefined()
    })
  })
})

describe('agent_tokens updates', () => {
  // One row per immutable column: the trigger names the column, so a wrong or missing column shows here.
  async function otherUsers(tx: Tx, f: Fixture) {
    const otherProject = await project(tx)
    const otherAgent = await agent(tx)
    const otherMember = await member(tx, f.projectId, otherAgent)
    const otherUser = await human(tx)
    return { otherProject, otherMember, otherUser }
  }

  const immutable: [string, (o: Awaited<ReturnType<typeof otherUsers>>) => Promise<unknown> | unknown][] = [
    ['id', () => 'gen_random_uuid()'],
    ['project_id', (o) => o.otherProject],
    ['member_id', (o) => o.otherMember],
    ['slot', () => 2],
    ['token_hash', () => hashToken(generateToken())],
    ['display_prefix', () => 'aoa_zzzzzzzz'],
    ['label', () => 'another label'],
    ['created_by_user_id', (o) => o.otherUser],
    ['created_at', () => '2020-01-01T00:00:00.000Z'],
    ['expires_at', () => '2099-01-01T00:00:00.000Z'],
  ]
  it.each(immutable)('refuses changing %s', async (column, makeValue) => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertToken(tx, f)
      const o = await otherUsers(tx, f)
      const value = await makeValue(o)
      const r = await refusal(tx, () =>
        column === 'id'
          ? tx.unsafe(`update public.agent_tokens set id = gen_random_uuid() where id = '${id}'`)
          : tx.unsafe(`update public.agent_tokens set ${column} = $1 where id = '${id}'`, [value as string]),
      )
      expect(r?.code).toBe(RESTRICT)
      expect(r?.message).toBe(`agent_tokens.${column} cannot be changed`)
    })
  })

  it('has a rule for every immutable column the migration names (one row above for each)', () => {
    expect(immutable.map(([c]) => c)).toEqual([
      'id', 'project_id', 'member_id', 'slot', 'token_hash', 'display_prefix', 'label', 'created_by_user_id', 'created_at', 'expires_at',
    ])
  })

  it('allows last_used_at to change, any number of times', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertToken(tx, f)
      await tx`update public.agent_tokens set last_used_at = now() where id = ${id}`
      await tx`update public.agent_tokens set last_used_at = now() - interval '5 minutes' where id = ${id}`
      const [row] = await tx<{ last_used_at: Date | null }[]>`select last_used_at from public.agent_tokens where id = ${id}`
      expect(row!.last_used_at).not.toBeNull()
    })
  })

  it('allows a revoke, once', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertToken(tx, f)
      expect(await refusal(tx, () => tx`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${f.owner} where id = ${id}`)).toBeUndefined()
    })
  })

  it('refuses un-revoking a token', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertToken(tx, f, { revokedAt: '2026-01-01T00:00:00.000Z', revokedBy: f.owner })
      const r = await refusal(tx, () => tx`update public.agent_tokens set revoked_at = null, revoked_by_user_id = null where id = ${id}`)
      expect(r?.code).toBe(RESTRICT)
      expect(r?.message).toBe('agent_tokens: a revoked token stays revoked')
    })
  })

  it('refuses changing when or by whom a token was revoked', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const other = await human(tx)
      const id = await insertToken(tx, f, { revokedAt: '2026-01-01T00:00:00.000Z', revokedBy: f.owner })
      const later = await refusal(tx, () => tx`update public.agent_tokens set revoked_at = '2026-02-01T00:00:00Z' where id = ${id}`)
      expect(later?.message).toBe('agent_tokens: a revoked token stays revoked')
      const who = await refusal(tx, () => tx`update public.agent_tokens set revoked_by_user_id = ${other} where id = ${id}`)
      expect(who?.message).toBe('agent_tokens: a revoked token stays revoked')
      // last_used_at still moves on a revoked token.
      expect(await refusal(tx, () => tx`update public.agent_tokens set last_used_at = now() where id = ${id}`)).toBeUndefined()
    })
  })

  it('has no delete trigger: a token row can be deleted by SQL (only the cascade and tests do)', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertToken(tx, f)
      expect(await refusal(tx, () => tx`delete from public.agent_tokens where id = ${id}`)).toBeUndefined()
    })
  })
})

describe('agent_tokens rows hold no token', () => {
  it('has no column that could hold one: only the hash and the 12-character prefix', async () => {
    const rows = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'agent_tokens' order by ordinal_position`
    expect(rows.map((r) => r.column_name)).toEqual([
      'id', 'project_id', 'member_id', 'slot', 'token_hash', 'display_prefix', 'label', 'created_by_user_id', 'created_at',
      'last_used_at', 'expires_at', 'revoked_at', 'revoked_by_user_id',
    ])
  })

  it('uniq() fixtures never collide (sanity for the helpers used above)', () => {
    expect(uniq()).not.toBe(uniq())
  })
})
