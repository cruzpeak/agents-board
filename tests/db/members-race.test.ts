import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { HANDLE_ROLE_KEY_LOCK } from '@/lib/members/handles'
import { addAgent, addExistingUser, disableUser, setMemberRoles } from '@/lib/members/data'
import { createAgentToken, revokeAgentToken } from '@/lib/agent-tokens/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races between real connections. These commit, so they run in a throwaway database made
// for this run (tests/db/throwaway.ts); the main local database is never touched. Each race
// is made deterministic with a trigger that sleeps in the audit insert, which happens after
// the checks and before the commit, so the window the locks must close is wide open.

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: ReturnType<typeof drizzle<typeof schema>>[] = []
let adminDb: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 5 }, open)
  dbs = pools.map((p) => drizzle(p, { schema }))
  adminDb = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'race-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

type P = { id: string; slug: string; roles: Record<string, string>; ownerMember: string }

async function proj(): Promise<P> {
  const slug = `r${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const roles = await admin<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${r.value.id}`
  const [m] = await admin<{ id: string }[]>`select id from public.project_members where project_id = ${r.value.id}`
  return { id: r.value.id, slug, roles: Object.fromEntries(roles.map((x) => [x.key, x.id])), ownerMember: m!.id }
}

async function agentIn(p: P, keys: string[]) {
  const r = await addAgent(adminDb, { id: owner }, p.slug, {
    displayName: 'Bot',
    handle: `b${uid()}`,
    agentKind: 'grok',
    roleIds: keys.map((k) => p.roles[k]),
  })
  if (!r.ok) throw new Error(`agent ${JSON.stringify(r)}`)
  return r.value
}

async function join(p: P, userId: string, keys: string[]) {
  const r = await addExistingUser(adminDb, { id: owner }, p.slug, userId, keys.map((k) => p.roles[k]))
  if (!r.ok) throw new Error(`join ${JSON.stringify(r)}`)
  return r.value.memberId
}

/** A new enabled person (a `kind = 'human'` user with an auth row) who joins the project with these roles. */
async function personIn(p: P, keys: string[]) {
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', ${`p${uid()}@example.test`})`
  const [u] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Person', ${`pp${uid()}`}, false) returning id`
  return { userId: u!.id, memberId: await join(p, u!.id, keys) }
}

/** The owner steps down as approver, so the others are the project's only approvers (the caller adds a person first). */
async function ownerOff(p: P) {
  const r = await setMemberRoles(adminDb, { id: owner }, p.slug, p.ownerMember, [p.roles.developer])
  if (!r.ok) throw new Error(`owner off ${JSON.stringify(r)}`)
}

async function enabledPersonApprovers(projectId: string): Promise<number> {
  const [r] = await admin<{ n: number }[]>`
    select count(distinct u.id)::int as n from public.project_member_roles mr
    join public.project_roles r on r.id = mr.role_id and r.key = 'approver' and r.archived_at is null
    join public.project_members m on m.id = mr.member_id
    join public.users u on u.id = m.user_id and u.disabled_at is null and u.kind = 'human'
    where mr.project_id = ${projectId}`
  return r!.n
}

/** Waits for every call and names each outcome: `ok`, the refusal reason, or `ERR:<sqlstate>`. */
async function outcomes(calls: Promise<unknown>[]): Promise<string[]> {
  const settled = await Promise.allSettled(calls)
  return settled.map((s) => {
    if (s.status === 'rejected') return `ERR:${(s.reason as { code?: string }).code ?? (s.reason as Error).message}`
    const v = s.value as { ok: boolean; reason?: string }
    return v.ok ? 'ok' : v.reason!
  })
}

/** A trigger that sleeps in the audit insert for rows matching `when`. Returns the function that removes it. */
async function slowAudit(when: string, seconds: number) {
  const name = `race_slow_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (${when}) execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

describe('races between real connections', () => {
  it('two setMemberRoles that would each remove one of the last two PERSON approvers: exactly one succeeds, an agent approver does not count', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const x = await personIn(p, ['approver'])
      const y = await personIn(p, ['approver'])
      await agentIn(p, ['approver']) // z: an agent holding Approver, never counted
      await ownerOff(p)
      const drop = await slowAudit(`new.action = 'member.set_roles' and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await outcomes([
          setMemberRoles(dbs[0]!, { id: owner }, p.slug, x.memberId, [p.roles.qa]),
          setMemberRoles(dbs[1]!, { id: owner }, p.slug, y.memberId, [p.roles.qa]),
        ])
        expect(r.sort()).toEqual(['last-approver', 'ok'])
      } finally {
        await drop()
      }
      expect(await enabledPersonApprovers(p.id)).toBe(1)
    }
  })

  it('two disableUser calls at once on the only two agent approvers of a project whose person approver is the owner: both succeed, no deadlock', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const x = await agentIn(p, ['approver'])
      const y = await agentIn(p, ['approver'])
      const drop = await slowAudit(`new.action = 'user.disable'`, 0.4)
      try {
        const r = await outcomes([disableUser(dbs[0]!, { id: owner }, x.userId), disableUser(dbs[1]!, { id: owner }, y.userId)])
        expect(r).toEqual(['ok', 'ok'])
      } finally {
        await drop()
      }
      expect(await enabledPersonApprovers(p.id)).toBe(1)
    }
  })

  it('disabling an agent while it is made approver of a project cannot make a person approver disappear: A never counts', async () => {
    for (let i = 0; i < 3; i++) {
      const home = await proj()
      const a = await agentIn(home, ['approver'])
      // In P, A is a plain member and the person Q is the only person approver.
      const p = await proj()
      const aInP = await join(p, a.userId, ['developer'])
      const q = await personIn(p, ['approver'])
      await ownerOff(p)
      const drop = await slowAudit(`new.action = 'user.disable' and new.target_id = '${a.userId}'`, 1)
      try {
        const t1 = disableUser(dbs[0]!, { id: owner }, a.userId)
        await sleep(300) // t1 has the agent locked, has updated it, and sleeps before its commit
        const t3 = setMemberRoles(dbs[1]!, { id: owner }, p.slug, aInP, [p.roles.approver])
        await sleep(100)
        const t4 = setMemberRoles(dbs[2]!, { id: owner }, p.slug, q.memberId, [p.roles.qa])
        const [r1, r3, r4] = await outcomes([t1, t3, t4])
        expect(r1).toBe('ok')
        expect(r3).toBe('ok')
        // A holds Approver in P now, but an agent does not count: Q is the last person approver and must stay.
        expect(r4).toBe('last-approver')
      } finally {
        await drop()
      }
      expect(await enabledPersonApprovers(p.id)).toBe(1)
    }
  })

  it('a disableUser waiting for a project held by a slow write, with a role grant and a removal behind it: no deadlock, and Q stays the last person approver', async () => {
    for (let i = 0; i < 3; i++) {
      const home = await proj()
      const a = await agentIn(home, ['approver'])
      const p = await proj()
      const aInP = await join(p, a.userId, ['developer'])
      const q = await personIn(p, ['approver'])
      await ownerOff(p)
      const drop = await slowAudit(`new.action = 'member.set_roles' and new.project_id = '${home.id}'`, 1.2)
      try {
        // A slow write holds `home`, so disableUser(A) waits for that lock before it updates anything, and the
        // grant and the removal queue behind it. With the people-only count this shows no deadlock and that Q stays
        // the last person approver; it no longer shows what the agent's row lock protects (an agent never counts).
        const hold = setMemberRoles(dbs[0]!, { id: owner }, home.slug, home.ownerMember, [home.roles.approver, home.roles.qa])
        await sleep(200)
        const t1 = disableUser(dbs[1]!, { id: owner }, a.userId)
        await sleep(300)
        const t3 = setMemberRoles(dbs[2]!, { id: owner }, p.slug, aInP, [p.roles.approver])
        await sleep(100)
        const t4 = setMemberRoles(dbs[3]!, { id: owner }, p.slug, q.memberId, [p.roles.qa])
        const [rHold, r1, r3, r4] = await outcomes([hold, t1, t3, t4])
        expect([rHold, r1, r3]).toEqual(['ok', 'ok', 'ok'])
        expect(r4).toBe('last-approver')
      } finally {
        await drop()
      }
      expect(await enabledPersonApprovers(p.id)).toBe(1)
    }
  })

  it('an enabled agent made Approver while a person approver is being removed does not make that removal allowed', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const q = await personIn(p, ['approver'])
      const bot = await agentIn(p, ['developer'])
      await ownerOff(p)
      const drop = await slowAudit(`new.action = 'member.set_roles' and new.project_id = '${p.id}' and new.target_id = '${bot.memberId}'`, 0.8)
      try {
        const t1 = setMemberRoles(dbs[0]!, { id: owner }, p.slug, bot.memberId, [p.roles.approver]) // holds the project, sleeps
        await sleep(250)
        const t2 = setMemberRoles(dbs[1]!, { id: owner }, p.slug, q.memberId, [p.roles.qa]) // waits, then must count people only
        expect(await outcomes([t1, t2])).toEqual(['ok', 'last-approver'])
      } finally {
        await drop()
      }
      expect(await enabledPersonApprovers(p.id)).toBe(1)
    }
  })

  it('addAgent holds the handle/role-key advisory lock while it is in flight', async () => {
    const p = await proj()
    const drop = await slowAudit(`new.action = 'user.create_agent'`, 0.8)
    try {
      const call = addAgent(dbs[0]!, { id: owner }, p.slug, {
        displayName: 'Bot',
        handle: `lk${uid()}`,
        agentKind: 'grok',
        roleIds: [p.roles.qa],
      })
      await sleep(300)
      // pg_advisory_xact_lock(bigint): classid is the high 32 bits, objid the low 32 bits.
      const held = await admin<{ granted: boolean }[]>`
        select granted from pg_locks
        where locktype = 'advisory' and classid = 0 and objid = ${HANDLE_ROLE_KEY_LOCK} and objsubid = 1`
      expect(held).toEqual([{ granted: true }])
      expect((await outcomes([call]))[0]).toBe('ok')
    } finally {
      await drop()
    }
    const after = await admin`select 1 from pg_locks where locktype = 'advisory' and objid = ${HANDLE_ROLE_KEY_LOCK}`
    expect(after).toHaveLength(0)
  })

  it('addExistingUser on the owner racing with another write in the project does not deadlock', async () => {
    for (let i = 0; i < 2; i++) {
      const p = await proj()
      const a = await agentIn(p, ['developer'])
      const drop = await slowAudit(`new.action = 'member.set_roles' and new.project_id = '${p.id}'`, 0.6)
      try {
        const t1 = setMemberRoles(dbs[0]!, { id: owner }, p.slug, a.memberId, [p.roles.qa]) // holds the project, sleeps
        await sleep(150)
        const t2 = addExistingUser(dbs[1]!, { id: owner }, p.slug, owner, [p.roles.qa]) // locks the owner's row
        const r = await outcomes([t1, t2])
        expect(r).toEqual(['ok', 'already-member'])
      } finally {
        await drop()
      }
    }
  })

  it('addExistingUser waits for a disable that is in flight and then refuses the disabled user', async () => {
    const home = await proj()
    const target = await proj()
    const a = await agentIn(home, ['developer'])
    const drop = await slowAudit(`new.action = 'user.disable' and new.target_id = '${a.userId}'`, 0.8)
    try {
      const t1 = disableUser(dbs[0]!, { id: owner }, a.userId)
      await sleep(250)
      const t2 = addExistingUser(dbs[1]!, { id: owner }, target.slug, a.userId, [target.roles.qa])
      expect(await outcomes([t1, t2])).toEqual(['ok', 'user-disabled'])
    } finally {
      await drop()
    }
    const [row] = await admin<{ n: number }[]>`select count(*)::int as n from public.project_members where project_id = ${target.id} and user_id = ${a.userId}`
    expect(row!.n).toBe(0)
  })

  it('disableUser against createAgentToken for the same agent, both orders: no unrevoked token survives; a token made first is revoked by the disable (decision 56, 10 rounds)', async () => {
    const seen = { createFirst: 0, disableFirst: 0 }
    const drop = await slowAudit(`new.action in ('user.disable', 'token.create')`, 0.05)
    try {
      for (let round = 0; round < 10; round++) {
        const p = await proj()
        const a = await agentIn(p, ['developer'])
        const memberId = a.memberId
        const first = round % 2 === 0
        const create = () => createAgentToken(dbs[1]!, { id: owner }, p.slug, memberId, { label: `r${round}` })
        const disable = () => disableUser(dbs[0]!, { id: owner }, a.userId)
        const [d, c] = await Promise.all([first ? disable() : sleep(25).then(disable), first ? sleep(25).then(create) : create()])
        expect(JSON.stringify([d, c.ok ? 'created' : c]), `round ${round}`).not.toMatch(/40P01|23505/)
        expect(d).toMatchObject({ ok: true })
        const unrevoked = await admin<{ n: number }[]>`select count(*)::int as n from public.agent_tokens where member_id = ${memberId} and revoked_at is null`
        expect(unrevoked[0]!.n, `round ${round}: a token survived the disable`).toBe(0)
        const made = c.ok
        const revokes = await admin<{ details: Record<string, unknown> }[]>`select details from public.audit_log where action = 'token.revoke' and project_id = ${p.id}`
        if (made) {
          // The create committed first: the disable revoked the new token, with a row that says so.
          seen.createFirst += 1
          expect(revokes.map((r) => r.details.via)).toEqual(['user.disable'])
        } else {
          seen.disableFirst += 1
          expect(c).toMatchObject({ ok: false, reason: 'user-disabled' })
          expect(revokes).toHaveLength(0)
        }
      }
    } finally {
      await drop()
    }
    process.stdout.write(`disable against create over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.createFirst).toBeGreaterThan(0)
    expect(seen.disableFirst).toBeGreaterThan(0)
  }, 120_000)

  it('disableUser against revokeAgentToken of the same token, both orders: exactly one token.revoke row, its via and revoker match the winner (10 rounds)', async () => {
    const seen = { revokeFirst: 0, disableFirst: 0 }
    // Only the token.revoke row sleeps: in the disable it comes after the token UPDATE, so the disable holds the token row through the sleep.
    const drop = await slowAudit(`new.action = 'token.revoke'`, 0.05)
    try {
      for (let round = 0; round < 10; round++) {
        const p = await proj()
        // An approver agent (the owner stays the person approver, so the last-approver rule allows the disable): `disableUser` then locks the
        // project, so a wrong order (tokens before projects) would deadlock against `revokeAgentToken` (project, then token).
        const a = await agentIn(p, ['developer', 'approver'])
        const t = await createAgentToken(adminDb, { id: owner }, p.slug, a.memberId, { label: 'race' })
        if (!t.ok) throw new Error('token')
        const tokenId = t.value.tokenId
        const revoke = () => revokeAgentToken(dbs[1]!, { id: owner }, p.slug, tokenId)
        const disable = () => disableUser(dbs[0]!, { id: owner }, a.userId)
        const first = round % 2 === 0
        const [d, r] = await Promise.all([first ? disable() : sleep(25).then(disable), first ? sleep(25).then(revoke) : revoke()])
        expect(JSON.stringify([d, r]), `round ${round}`).not.toMatch(/40P01|23505/)
        expect(d).toEqual({ ok: true, value: { changed: true } })
        if (!r.ok) throw new Error(`revoke refused: ${r.reason}`)
        const rows = await admin<{ details: Record<string, unknown>; actor_user_id: string }[]>`select details, actor_user_id from public.audit_log where action = 'token.revoke' and target_id = ${tokenId}`
        expect(rows, `round ${round}`).toHaveLength(1)
        const [tok] = await admin<{ revoked_by_user_id: string }[]>`select revoked_by_user_id from public.agent_tokens where id = ${tokenId}`
        expect(tok!.revoked_by_user_id).toBe(rows[0]!.actor_user_id)
        const disabledWon = 'via' in rows[0]!.details
        if (disabledWon) {
          seen.disableFirst += 1
          expect(rows[0]!.details.via).toBe('user.disable')
          // The revoke that came second found it revoked.
          expect(r.value.changed).toBe(false)
        } else {
          seen.revokeFirst += 1
          expect(r.value.changed).toBe(true)
        }
      }
    } finally {
      await drop()
    }
    process.stdout.write(`disable against revoke over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.revokeFirst).toBeGreaterThan(0)
    expect(seen.disableFirst).toBeGreaterThan(0)
  }, 120_000)

  it('two addAgent calls with the same handle: one succeeds, the other gets the handle error', async () => {
    const p = await proj()
    const handle = `same${uid()}`
    const input = { displayName: 'Bot', handle, agentKind: 'grok', roleIds: [p.roles.qa] }
    const r = await outcomes([addAgent(dbs[0]!, { id: owner }, p.slug, input), addAgent(dbs[1]!, { id: owner }, p.slug, input)])
    expect(r.sort()).toEqual(['invalid', 'ok'])
  })
})
