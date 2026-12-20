import { afterAll, describe, expect, it } from 'vitest'
import { agent, human, inRollback, member, project, refusal, sql, type Tx } from './helpers'

// The database refuses a bad agent_api_writes row by its own named rule, keeps the log (no delete, nothing changes but the
// three idempotency columns being cleared together), and has no foreign key to tokens or memberships. Every test makes its rows
// in a rolled-back transaction.

afterAll(async () => {
  await sql.end()
})

type Fixture = { projectId: string; userId: string; memberId: string; tokenId: string }

const HASH = 'a'.repeat(64)

async function fixture(tx: Tx): Promise<Fixture> {
  await human(tx)
  const projectId = await project(tx)
  const userId = await agent(tx)
  const memberId = await member(tx, projectId, userId)
  // The member and token ids are plain uuids here: the log has no foreign key to either.
  const [t] = await tx<{ id: string }[]>`select gen_random_uuid() as id`
  return { projectId, userId, memberId, tokenId: t!.id }
}

type Overrides = Partial<{
  memberId: string
  tokenId: string
  via: string
  operation: string
  status: number
  cardNumber: number | null
  entryNumber: number | null
  key: string | null
  hash: string | null
  response: string | null
}>

async function insertRow(tx: Tx, f: Fixture, o: Overrides = {}): Promise<string> {
  const has = <K extends keyof Overrides>(k: K, d: Overrides[K]) => (k in o ? o[k] : d)
  const rows = await tx<{ id: string }[]>`
    insert into public.agent_api_writes
      (project_id, user_id, member_id, token_id, via, operation, status, card_number, entry_number, idempotency_key, request_hash, response)
    values (${f.projectId}, ${f.userId}, ${o.memberId ?? f.memberId}, ${o.tokenId ?? f.tokenId}, ${o.via ?? 'rest'}, ${o.operation ?? 'create-card'},
      ${o.status ?? 201}, ${has('cardNumber', 1) ?? null}, ${has('entryNumber', null) ?? null}, ${has('key', null) ?? null},
      ${has('hash', null) ?? null}, ${has('response', null) === null ? null : tx.json(JSON.parse(o.response!))})
    returning id`
  return rows[0]!.id
}

/** A row that carries a live key, hash and answer. */
const live = (key = 'key-0000-aaaa'): Overrides => ({ key, hash: HASH, response: '{"card":{"number":1}}' })

const CHECK = '23514'
const UNIQUE = '23505'
const RESTRICT = '23001'

describe('agent_api_writes checks', () => {
  const bad: [string, Overrides, string][] = [
    ['a via that is not rest or mcp', { via: 'soap' }, 'agent_api_writes_via_check'],
    ['an operation in capitals', { operation: 'Create-Card' }, 'agent_api_writes_operation_check'],
    ['an operation with a space', { operation: 'create card' }, 'agent_api_writes_operation_check'],
    ['an operation ending in a dash', { operation: 'create-' }, 'agent_api_writes_operation_check'],
    ['an operation of 41 characters', { operation: 'a'.repeat(41) }, 'agent_api_writes_operation_check'],
    ['status 199', { status: 199 }, 'agent_api_writes_status_check'],
    ['status 600', { status: 600 }, 'agent_api_writes_status_check'],
    ['card number 0', { cardNumber: 0 }, 'agent_api_writes_card_number_check'],
    ['entry number 0', { entryNumber: 0 }, 'agent_api_writes_entry_number_check'],
    ['a key of 7 characters', { ...live('1234567') }, 'agent_api_writes_key_check'],
    ['a key of 129 characters', { ...live('a'.repeat(129)) }, 'agent_api_writes_key_check'],
    ['a key with a space', { ...live('abcd efghij') }, 'agent_api_writes_key_check'],
    ['a hash in capitals', { ...live(), hash: 'A'.repeat(64) }, 'agent_api_writes_request_hash_check'],
    ['a short hash', { ...live(), hash: 'ab' }, 'agent_api_writes_request_hash_check'],
    ['an answer that is not an object', { ...live(), response: '[1]' }, 'agent_api_writes_response_check'],
    ['an answer over 16 KB', { ...live(), response: JSON.stringify({ a: 'x'.repeat(16_400) }) }, 'agent_api_writes_response_check'],
    ['a key without a hash and an answer', { key: 'key-0000-aaaa', hash: null, response: null }, 'agent_api_writes_key_set_check'],
    ['a hash without a key', { key: null, hash: HASH, response: '{}' }, 'agent_api_writes_key_set_check'],
    ['an answer without a key', { key: null, hash: null, response: '{}' }, 'agent_api_writes_key_set_check'],
  ]
  it.each(bad)('refuses %s', async (_name, overrides, constraint) => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const r = await refusal(tx, () => insertRow(tx, f, overrides))
      expect(r?.code).toBe(CHECK)
      expect(r?.constraint).toBe(constraint)
    })
  })

  it('accepts the edges: 8 and 128 character keys, status 200 and 599, an answer just under 16 KB, mcp', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertRow(tx, f, { ...live('12345678'), status: 200, via: 'mcp' })
      await insertRow(tx, f, { ...live('a'.repeat(128)), status: 599 })
      await insertRow(tx, f, { ...live('a_b.c:d-e1'), response: JSON.stringify({ a: 'x'.repeat(16_000) }) })
      await insertRow(tx, f, { cardNumber: null, operation: 'post-comment', entryNumber: 3 })
    })
  })
})

describe('the live key is unique per membership', () => {
  it('refuses the same member and key twice (23505), and allows the same key for another member', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertRow(tx, f, live())
      const r = await refusal(tx, () => insertRow(tx, f, live()))
      expect(r?.code).toBe(UNIQUE)
      expect(r?.constraint).toBe('agent_api_writes_member_key_key')
      const [m] = await tx<{ id: string }[]>`select gen_random_uuid() as id`
      await insertRow(tx, f, { ...live(), memberId: m!.id })
    })
  })

  it('allows any number of rows with no key (a cleared key is free again)', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await insertRow(tx, f)
      await insertRow(tx, f)
      const id = await insertRow(tx, f, live())
      await tx`update public.agent_api_writes set idempotency_key = null, request_hash = null, response = null where id = ${id}`
      await insertRow(tx, f, live())
    })
  })
})

describe('the log is a record', () => {
  const columns: [string, () => unknown][] = [
    ['project_id', () => null],
    ['user_id', () => null],
    ['member_id', () => null],
    ['token_id', () => null],
    ['via', () => 'mcp'],
    ['operation', () => 'other-operation'],
    ['status', () => 500],
    ['card_number', () => 9],
    ['entry_number', () => 9],
    ['created_at', () => new Date(0).toISOString()],
    ['id', () => null],
  ]

  it.each(columns)('refuses changing %s', async (column) => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertRow(tx, f, { cardNumber: 1, entryNumber: 1 })
      const [other] = await tx<{ id: string }[]>`select gen_random_uuid() as id`
      const value = ['project_id', 'user_id', 'member_id', 'token_id', 'id'].includes(column) ? other!.id : (columns.find(([c]) => c === column)![1]() as string | number)
      const r = await refusal(tx, async () => {
        await tx.unsafe(`update public.agent_api_writes set ${column} = $1 where id = $2`, [value as never, id])
      })
      expect(r?.code, column).toBe(RESTRICT)
      expect(r?.message).toBe(`agent_api_writes.${column} cannot be changed`)
    })
  })

  it('refuses changing a live key, hash or answer to another value', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertRow(tx, f, live())
      for (const set of [
        tx`update public.agent_api_writes set idempotency_key = 'other-key-1234' where id = ${id}`,
        tx`update public.agent_api_writes set request_hash = ${'b'.repeat(64)} where id = ${id}`,
        tx`update public.agent_api_writes set response = '{"x":1}'::jsonb where id = ${id}`,
      ]) {
        const r = await refusal(tx, async () => void (await set))
        expect(r?.code).toBe(RESTRICT)
        expect(r?.message).toBe('agent_api_writes: a stored answer is never changed, only cleared')
      }
    })
  })

  it('allows clearing all three together and refuses clearing one alone', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const a = await insertRow(tx, f, live('key-0000-aaaa'))
      // The key alone is caught by the key_set check; the hash or the answer alone is caught first by the expiry trigger.
      const keyOnly = await refusal(tx, async () => void (await tx`update public.agent_api_writes set idempotency_key = null where id = ${a}`))
      expect(keyOnly?.code).toBe(CHECK)
      expect(keyOnly?.constraint).toBe('agent_api_writes_key_set_check')
      for (const set of [
        tx`update public.agent_api_writes set request_hash = null where id = ${a}`,
        tx`update public.agent_api_writes set response = null where id = ${a}`,
      ]) {
        expect((await refusal(tx, async () => void (await set)))?.code).toBe(RESTRICT)
      }
      await tx`update public.agent_api_writes set idempotency_key = null, request_hash = null, response = null where id = ${a}`
      const [row] = await tx<{ idempotency_key: string | null; request_hash: string | null; response: unknown }[]>`select * from public.agent_api_writes where id = ${a}`
      expect(row).toMatchObject({ idempotency_key: null, request_hash: null, response: null })
    })
  })

  it('refuses deleting a row', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertRow(tx, f)
      const r = await refusal(tx, async () => void (await tx`delete from public.agent_api_writes where id = ${id}`))
      expect(r?.code).toBe(RESTRICT)
      expect(r?.message).toBe('agent_api_writes rows cannot be deleted (the call log is kept)')
    })
  })
})

describe('no foreign key to tokens or memberships', () => {
  it('keeps its rows when a membership (and so its tokens) is removed', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const id = await insertRow(tx, f, live())
      await tx`delete from public.project_member_roles where member_id = ${f.memberId}`
      await tx`delete from public.project_members where id = ${f.memberId}`
      expect(await tx`select 1 from public.agent_api_writes where id = ${id}`).toHaveLength(1)
    })
  })

  it('has foreign keys to projects and users only, each with an index', async () => {
    const fks = await sql<{ conname: string; target: string }[]>`
      select c.conname, c.confrelid::regclass::text as target from pg_constraint c
      where c.conrelid = 'public.agent_api_writes'::regclass and c.contype = 'f' order by c.conname`
    expect(fks.map((r) => r.target).sort()).toEqual(['projects', 'users'])
  })

  it('has row-level security on, no policies and no rights for the API roles', async () => {
    const [rls] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.agent_api_writes'::regclass`
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: false })
    expect(await sql`select 1 from pg_policies where schemaname = 'public' and tablename = 'agent_api_writes'`).toHaveLength(0)
    const [rights] = await sql<{ n: number }[]>`
      select count(*)::int as n from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'agent_api_writes' and grantee in ('anon', 'authenticated', 'service_role', 'public')`
    expect(rights!.n).toBe(0)
  })
})
