import { randomUUID } from 'node:crypto'
import { and, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { addAgent, addExistingUser, disableUser, enabledApprovers, enabledPersonApprovers, enableUser, listAddableUsers, listMembers, listRoles, setMemberRoles } from '@/lib/members/data'
import { handleMatchesAnyRoleKey, roleKeyMatchesAnyHandle } from '@/lib/members/handles'
import { RESERVED_HANDLES } from '@/lib/members/limits'
import { createProject, getProject, listProjects } from '@/lib/projects/data'
import { generateToken, hashToken } from '@/lib/agent-auth/token'
import { sql, uniq } from './helpers'
import { addBot, board as tokenBoard, mint, type Board } from './agent-tokens-support'

afterAll(async () => {
  await sql.end()
})

// The data functions get a transaction that is rolled back at the end, so
// their own transaction becomes a savepoint and a run leaves nothing behind.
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

async function person(tx: Tx, opts: { owner?: boolean; disabled?: boolean } = {}): Promise<string> {
  if (opts.owner) await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`})
    returning id`)
  const [row] = await tx
    .insert(schema.users)
    .values({
      kind: 'human',
      authUserId: rows[0]!.id,
      displayName: 'Test person',
      handle: `h${uniq()}`,
      isOwner: opts.owner ?? false,
      disabledAt: opts.disabled ? new Date() : null,
    })
    .returning({ id: schema.users.id })
  return row!.id
}

async function agentRow(tx: Tx, opts: { handle?: string; disabled?: boolean } = {}): Promise<string> {
  const [row] = await tx
    .insert(schema.users)
    .values({
      kind: 'agent',
      displayName: 'Old agent',
      handle: opts.handle ?? `a${uniq()}`,
      agentKind: 'grok',
      disabledAt: opts.disabled ? new Date() : null,
    })
    .returning({ id: schema.users.id })
  return row!.id
}

type Fixture = { id: string; slug: string; roles: Record<string, string>; ownerMemberId: string }

async function make(tx: Tx, owner: string): Promise<Fixture> {
  const slug = `p${uniq()}`
  const r = await createProject(tx, { id: owner }, { name: 'Shop', slug, description: '' })
  if (!r.ok) throw new Error(`could not create fixture: ${r.reason}`)
  const roles = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, r.value.id))
  const [m] = await tx.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, r.value.id))
  return { id: r.value.id, slug, roles: Object.fromEntries(roles.map((x) => [x.key, x.id])), ownerMemberId: m!.id }
}

const agentInput = (roleIds: string[], handle = `bot${uniq()}`) => ({
  displayName: 'Grok Bot',
  handle,
  agentKind: 'grok',
  roleIds,
})

async function add(tx: Tx, owner: string, p: Fixture, roleKeys: string[], handle?: string) {
  const r = await addAgent(tx, { id: owner }, p.slug, agentInput(roleKeys.map((k) => p.roles[k]!), handle))
  if (!r.ok) throw new Error(`could not add agent: ${r.reason}`)
  return r.value
}

async function heldKeys(tx: Tx, memberId: string): Promise<string[]> {
  const rows = await tx
    .select({ key: schema.projectRoles.key })
    .from(schema.projectMemberRoles)
    .innerJoin(schema.projectRoles, eq(schema.projectRoles.id, schema.projectMemberRoles.roleId))
    .where(eq(schema.projectMemberRoles.memberId, memberId))
  return rows.map((r) => r.key).sort()
}

async function count(tx: Tx, query: ReturnType<typeof dsql>): Promise<number> {
  const rows = await tx.execute<{ n: number }>(query)
  return rows[0]!.n
}

// Only rows written by this test: now() is the start of its transaction, and audit_log is append-only,
// so rows left by earlier runs (the browser tests write some) are older.
const SINCE_START = dsql`${schema.auditLog.createdAt} >= now()`

const auditRows = (tx: Tx, action: string, projectId?: string) =>
  tx
    .select()
    .from(schema.auditLog)
    .where(
      projectId
        ? and(eq(schema.auditLog.action, action), eq(schema.auditLog.projectId, projectId), SINCE_START)
        : and(eq(schema.auditLog.action, action), SINCE_START),
    )

const randomId = () => randomUUID()

describe('listMembers and listRoles', () => {
  it('lists members with their roles in a stable order, and the active roles by position', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      await add(tx, owner, p, ['developer', 'qa'], 'zed')
      await add(tx, owner, p, ['product'], 'amy')
      const r = await listMembers(tx, { id: owner }, p.slug)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      // Same display name for the agents, so the handle decides; the person is "Test person".
      expect(r.value.map((m) => m.handle)).toEqual(expect.arrayContaining(['amy', 'zed']))
      const order = r.value.map((m) => m.handle)
      expect(order.indexOf('amy')).toBeLessThan(order.indexOf('zed'))
      const zed = r.value.find((m) => m.handle === 'zed')!
      expect(zed).toMatchObject({ displayName: 'Grok Bot', kind: 'agent', agentKind: 'grok', disabled: false })
      expect(zed.roles.map((x) => [x.key, x.name, x.position, x.archived])).toEqual([
        ['developer', 'Developer', 1, false],
        ['qa', 'QA', 2, false],
      ])
      expect(zed.roles[0]!.id).toBe(p.roles.developer)
      const ownerRow = r.value.find((m) => m.userId === owner)!
      expect(ownerRow).toMatchObject({ kind: 'human', agentKind: null, disabled: false })
      expect(ownerRow.roles.map((x) => x.key)).toEqual(['approver'])

      const roles = await listRoles(tx, { id: owner }, p.slug)
      expect(roles).toEqual({
        ok: true,
        value: ['product', 'developer', 'qa', 'approver'].map((key, position) => ({
          id: p.roles[key],
          key,
          name: { product: 'Product', developer: 'Developer', qa: 'QA', approver: 'Approver' }[key],
          position,
        })),
      })
    })
  })

  it('shows a disabled member as disabled, and leaves archived roles out of listRoles but not out of what a member holds', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer', 'qa'])
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, a.userId))
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, p.roles.qa!))
      const r = await listMembers(tx, { id: owner }, p.slug)
      const m = r.ok ? r.value.find((x) => x.userId === a.userId)! : null
      expect(m?.disabled).toBe(true)
      expect(m?.roles.map((x) => [x.key, x.archived])).toEqual([
        ['developer', false],
        ['qa', true],
      ])
      const roles = await listRoles(tx, { id: owner }, p.slug)
      expect(roles.ok && roles.value.map((x) => x.key)).toEqual(['product', 'developer', 'approver'])
    })
  })

  it('answers an empty list for a visible project with no members', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const [proj] = await tx.insert(schema.projects).values({ slug: `p${uniq()}`, name: 'Empty' }).returning()
      expect(await listMembers(tx, { id: owner }, proj!.slug)).toEqual({ ok: true, value: [], canManage: true })
      expect(await listRoles(tx, { id: owner }, proj!.slug)).toEqual({ ok: true, value: [] })
    })
  })

  it('returns canManage: true for the owner and false for a member who is not the owner', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const memberUser = await person(tx)
      await tx.insert(schema.projectMembers).values({ projectId: p.id, userId: memberUser })
      const asOwner = await listMembers(tx, { id: owner }, p.slug)
      const asMember = await listMembers(tx, { id: memberUser }, p.slug)
      expect(asOwner.ok && asOwner.canManage).toBe(true)
      expect(asMember.ok && asMember.canManage).toBe(false)
      expect(asMember.ok && asMember.value.length).toBe(2)
    })
  })

  it('lets the owner see every project and a member only their own; refuses a non-member, a disabled user, unknown, archived and malformed', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const other = await make(tx, owner)
      const memberUser = await person(tx)
      const r = await addExistingUser(tx, { id: owner }, p.slug, memberUser, [p.roles.developer])
      expect(r.ok).toBe(true)
      const outsider = await person(tx)
      const disabledMember = await person(tx, { disabled: true })
      await tx.insert(schema.projectMembers).values({ projectId: p.id, userId: disabledMember })

      const ok = (u: string, slug: string) => listMembers(tx, { id: u }, slug).then((x) => x.ok)
      expect(await ok(owner, p.slug)).toBe(true)
      expect(await ok(owner, other.slug)).toBe(true)
      expect(await ok(memberUser, p.slug)).toBe(true)
      expect(await ok(memberUser, other.slug)).toBe(false)
      expect(await ok(outsider, p.slug)).toBe(false)
      expect(await ok(disabledMember, p.slug)).toBe(false)
      expect(await ok(randomId(), p.slug)).toBe(false)
      expect(await ok(owner, 'no-such-project')).toBe(false)
      expect(await ok(owner, "x'; drop table users;--")).toBe(false)
      for (const u of [outsider, disabledMember]) {
        expect(await listRoles(tx, { id: u }, p.slug)).toEqual({ ok: false, reason: 'not-found' })
      }
      expect((await listRoles(tx, { id: memberUser }, p.slug)).ok).toBe(true)

      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, p.id))
      expect(await listMembers(tx, { id: owner }, p.slug)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listMembers(tx, { id: memberUser }, p.slug)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listRoles(tx, { id: owner }, p.slug)).toEqual({ ok: false, reason: 'not-found' })
    })
  })
})

describe('addAgent', () => {
  it('creates the agent, its membership, its roles and both audit rows', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const result = await addAgent(tx, { id: owner }, p.slug, {
        displayName: '  Grok Bot ',
        handle: ' Grok-Bot ',
        agentKind: ' grok ',
        roleIds: [p.roles.developer, p.roles.qa, p.roles.developer],
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const { userId, memberId } = result.value

      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId))
      expect(user).toMatchObject({
        kind: 'agent',
        authUserId: null,
        displayName: 'Grok Bot',
        handle: 'grok-bot',
        agentKind: 'grok',
        isOwner: false,
        disabledAt: null,
      })
      const [member] = await tx.select().from(schema.projectMembers).where(eq(schema.projectMembers.id, memberId))
      expect(member).toMatchObject({ projectId: p.id, userId })
      expect(await heldKeys(tx, memberId)).toEqual(['developer', 'qa'])

      const created = await auditRows(tx, 'user.create_agent', p.id)
      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({
        actorUserId: owner,
        targetType: 'user',
        targetId: userId,
        projectId: p.id,
      })
      expect(created[0]!.details).toEqual({ handle: 'grok-bot', displayName: 'Grok Bot', agentKind: 'grok' })
      const added = await auditRows(tx, 'member.add', p.id)
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({
        actorUserId: owner,
        targetType: 'member',
        targetId: memberId,
        projectId: p.id,
      })
      expect(added[0]!.details).toEqual({ userId, handle: 'grok-bot', roles: ['developer', 'qa'] })
      expect(result.value.handle).toBe('grok-bot')
    })
  })

  it.each([
    ['the users row', 'users', undefined],
    ['the membership', 'project_members', undefined],
    ['the member roles', 'project_member_roles', undefined],
    ['the first audit row', 'audit_log', undefined],
    ['the second audit row', 'audit_log', 'member.add'],
  ])('leaves nothing behind when %s fails', async (_label, table, onlyAction) => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const name = `members_fail_${uniq()}`
      const when = onlyAction ? `when (new.action = '${onlyAction}')` : table === 'users' ? `when (new.kind = 'agent')` : ''
      await tx.execute(
        dsql.raw(`
        create function public.${name}() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger ${name} before insert on public.${table}
          for each row ${when} execute function public.${name}();`),
      )
      const handle = `bot${uniq()}`
      await expect(addAgent(tx, { id: owner }, p.slug, agentInput([p.roles.developer!], handle))).rejects.toThrow()
      expect(await tx.select().from(schema.users).where(eq(schema.users.handle, handle))).toHaveLength(0)
      expect(await count(tx, dsql`select count(*)::int as n from public.project_members where project_id = ${p.id}`)).toBe(1)
      expect(await count(tx, dsql`select count(*)::int as n from public.project_member_roles where project_id = ${p.id}`)).toBe(1)
      expect(
        await count(
          tx,
          dsql`select count(*)::int as n from public.audit_log where action in ('user.create_agent', 'member.add') and created_at >= now()`,
        ),
      ).toBe(0)
    })
  })

  describe('refuses', () => {
    it('a non-owner, a disabled owner and a missing user, before looking at anything else', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const member = await person(tx)
        await tx.insert(schema.projectMembers).values({ projectId: p.id, userId: member })
        const input = agentInput([p.roles.developer!])
        for (const who of [member, randomId()]) {
          expect(await addAgent(tx, { id: who }, p.slug, input)).toEqual({ ok: false, reason: 'forbidden' })
          // Unknown project and malformed input answer the same, so nothing leaks.
          expect(await addAgent(tx, { id: who }, 'no-such', input)).toEqual({ ok: false, reason: 'forbidden' })
          expect(await addAgent(tx, { id: who }, 'no-such', {})).toEqual({ ok: false, reason: 'forbidden' })
        }
        await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
        expect(await addAgent(tx, { id: owner }, p.slug, input)).toEqual({ ok: false, reason: 'forbidden' })
        expect(await tx.select().from(schema.users).where(eq(schema.users.handle, input.handle))).toHaveLength(0)
      })
    })

    it('an unknown, archived or malformed project as not found', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const input = agentInput([p.roles.developer!])
        for (const slug of ['no-such-project', 'Bad Slug', '', "x';--"]) {
          expect(await addAgent(tx, { id: owner }, slug, input)).toEqual({ ok: false, reason: 'not-found' })
        }
        await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, p.id))
        expect(await addAgent(tx, { id: owner }, p.slug, input)).toEqual({ ok: false, reason: 'not-found' })
      })
    })

    it('a duplicate handle, also in a different case, as a field error', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        await add(tx, owner, p, ['developer'], 'taken-one')
        for (const handle of ['taken-one', 'TAKEN-One']) {
          expect(await addAgent(tx, { id: owner }, p.slug, agentInput([p.roles.qa!], handle))).toEqual({
            ok: false,
            reason: 'invalid',
            fields: { handle: 'That handle is already taken' },
          })
        }
        expect(await count(tx, dsql`select count(*)::int as n from public.project_members where project_id = ${p.id}`)).toBe(2)
      })
    })

    it.each(RESERVED_HANDLES)('the reserved handle %s', async (handle) => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        expect(await addAgent(tx, { id: owner }, p.slug, agentInput([p.roles.qa!], handle))).toEqual({
          ok: false,
          reason: 'invalid',
          fields: { handle: 'That handle is reserved' },
        })
      })
    })

    it('a handle equal to the key of a role in any project (also an archived one)', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const other = await make(tx, owner)
        await tx.insert(schema.projectRoles).values({ projectId: other.id, key: 'tech-reviewer', name: 'Reviewer', kind: 'reviewer' })
        await tx
          .insert(schema.projectRoles)
          .values({ projectId: other.id, key: 'old-role', name: 'Old', kind: 'participant', archivedAt: new Date() })
        for (const handle of ['tech-reviewer', 'old-role']) {
          expect(await addAgent(tx, { id: owner }, p.slug, agentInput([p.roles.qa!], handle))).toEqual({
            ok: false,
            reason: 'invalid',
            fields: { handle: 'That handle is the key of a role, so a tag would be ambiguous' },
          })
        }
        expect(await handleMatchesAnyRoleKey(tx, 'tech-reviewer')).toBe(true)
        expect(await handleMatchesAnyRoleKey(tx, 'nobody-has-this')).toBe(false)
      })
    })

    it('the mirror check finds an existing handle', async () => {
      await inRollback(async (tx) => {
        await agentRow(tx, { handle: 'bot-mirror' })
        expect(await roleKeyMatchesAnyHandle(tx, 'bot-mirror')).toBe(true)
        expect(await roleKeyMatchesAnyHandle(tx, 'free-key')).toBe(false)
      })
    })

    it('no roles, as a field error', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        expect(await addAgent(tx, { id: owner }, p.slug, agentInput([]))).toEqual({
          ok: false,
          reason: 'invalid',
          fields: { roleIds: 'Choose at least one role' },
        })
      })
    })

    it('a role of another project, an archived role and an unknown role id, as a field error', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const other = await make(tx, owner)
        await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, p.roles.qa!))
        const refused = {
          ok: false,
          reason: 'invalid',
          fields: { roleIds: 'Choose roles of this project that are not archived' },
        }
        for (const ids of [[other.roles.developer!], [p.roles.qa!], [randomId()], [p.roles.developer!, other.roles.developer!]]) {
          expect(await addAgent(tx, { id: owner }, p.slug, agentInput(ids))).toEqual(refused)
        }
        expect(await count(tx, dsql`select count(*)::int as n from public.project_members where project_id = ${p.id}`)).toBe(1)
      })
    })

    it('malformed role ids as not found, and bad fields as field errors', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        for (const roleIds of ['nope', ['nope'], [p.roles.developer, 7], null, Array(51).fill(p.roles.developer)]) {
          expect(await addAgent(tx, { id: owner }, p.slug, { ...agentInput([]), roleIds })).toEqual({
            ok: false,
            reason: 'not-found',
          })
        }
        const r = await addAgent(tx, { id: owner }, p.slug, { displayName: ' ', handle: 'A', agentKind: '', roleIds: [p.roles.qa] })
        expect(r).toMatchObject({ ok: false, reason: 'invalid', fields: { displayName: 'Enter a name' } })
        expect(r.ok === false && r.reason === 'invalid' && Object.keys(r.fields).sort()).toEqual(['agentKind', 'displayName', 'handle'])
      })
    })
  })
})

describe('addExistingUser', () => {
  it('adds an agent from another project with roles and writes member.add', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const a = await make(tx, owner)
      const b = await make(tx, owner)
      const agent = await add(tx, owner, a, ['developer'], 'shared-bot')
      const r = await addExistingUser(tx, { id: owner }, b.slug, agent.userId, [b.roles.qa, b.roles.developer])
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(await heldKeys(tx, r.value.memberId)).toEqual(['developer', 'qa'])
      const rows = await auditRows(tx, 'member.add', b.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        actorUserId: owner,
        targetType: 'member',
        targetId: r.value.memberId,
      })
      expect(rows[0]!.details).toEqual({ userId: agent.userId, handle: 'shared-bot', roles: ['developer', 'qa'] })
      // No second users row was made.
      expect(await tx.select().from(schema.users).where(eq(schema.users.handle, 'shared-bot'))).toHaveLength(1)
    })
  })

  it('refuses a user who is already a member, a disabled user, an unknown or malformed user', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer'])
      const disabled = await agentRow(tx, { disabled: true })
      const roles = [p.roles.qa!]
      const call = (userId: string, ids: unknown = roles) => addExistingUser(tx, { id: owner }, p.slug, userId, ids)
      expect(await call(a.userId)).toEqual({ ok: false, reason: 'already-member' })
      expect(await call(owner)).toEqual({ ok: false, reason: 'already-member' })
      expect(await call(disabled)).toEqual({ ok: false, reason: 'user-disabled' })
      expect(await call(randomId())).toEqual({ ok: false, reason: 'not-found' })
      expect(await call('not-a-uuid')).toEqual({ ok: false, reason: 'not-found' })
      expect(await call(await agentRow(tx), [])).toEqual({ ok: false, reason: 'invalid', fields: { roleIds: 'Choose at least one role' } })
      expect(await call(await agentRow(tx), ['x'])).toEqual({ ok: false, reason: 'not-found' })
      expect(await call(await agentRow(tx), [randomId()])).toMatchObject({ ok: false, reason: 'invalid' })
      expect(await count(tx, dsql`select count(*)::int as n from public.project_members where project_id = ${p.id}`)).toBe(2)
    })
  })

  it('refuses a role of another project, an archived role, a non-owner, a disabled owner, an unknown and an archived project', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const other = await make(tx, owner)
      const agent = await agentRow(tx)
      const notAllowed = { ok: false, reason: 'invalid', fields: { roleIds: 'Choose roles of this project that are not archived' } }
      expect(await addExistingUser(tx, { id: owner }, p.slug, agent, [other.roles.qa])).toEqual(notAllowed)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, p.roles.qa!))
      expect(await addExistingUser(tx, { id: owner }, p.slug, agent, [p.roles.qa])).toEqual(notAllowed)

      const member = await person(tx)
      await tx.insert(schema.projectMembers).values({ projectId: p.id, userId: member })
      for (const slug of [p.slug, 'no-such']) {
        expect(await addExistingUser(tx, { id: member }, slug, agent, [p.roles.qa])).toEqual({ ok: false, reason: 'forbidden' })
      }
      expect(await addExistingUser(tx, { id: owner }, 'no-such', agent, [p.roles.developer])).toEqual({ ok: false, reason: 'not-found' })
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, other.id))
      expect(await addExistingUser(tx, { id: owner }, other.slug, agent, [other.roles.developer])).toEqual({ ok: false, reason: 'not-found' })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
      expect(await addExistingUser(tx, { id: owner }, p.slug, agent, [p.roles.developer])).toEqual({ ok: false, reason: 'forbidden' })
      expect(await count(tx, dsql`select count(*)::int as n from public.audit_log where action = 'member.add' and created_at >= now()`)).toBe(0)
    })
  })

  it('leaves nothing behind when the roles insert fails', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const agent = await agentRow(tx)
      await tx.execute(
        dsql.raw(`
        create function public.members_fail_existing() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger members_fail_existing before insert on public.project_member_roles
          for each row execute function public.members_fail_existing();`),
      )
      await expect(addExistingUser(tx, { id: owner }, p.slug, agent, [p.roles.qa])).rejects.toThrow()
      expect(await count(tx, dsql`select count(*)::int as n from public.project_members where user_id = ${agent}`)).toBe(0)
      expect(await count(tx, dsql`select count(*)::int as n from public.audit_log where action = 'member.add' and created_at >= now()`)).toBe(0)
    })
  })
})

describe('setMemberRoles', () => {
  it('replaces the roles and records before and after', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer', 'qa'])
      const r = await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [p.roles.qa, p.roles.product])
      expect(r).toEqual({ ok: true, value: { memberId: a.memberId, changed: true } })
      expect(await heldKeys(tx, a.memberId)).toEqual(['product', 'qa'])
      const rows = await auditRows(tx, 'member.set_roles', p.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        actorUserId: owner,
        targetType: 'member',
        targetId: a.memberId,
        projectId: p.id,
      })
      expect(rows[0]!.details).toEqual({ userId: a.userId, before: ['developer', 'qa'], after: ['product', 'qa'] })
    })
  })

  it('writes nothing, and no audit row, for an unchanged set (any order, with duplicates)', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer', 'qa'])
      const before = await tx.select().from(schema.projectMemberRoles).where(eq(schema.projectMemberRoles.memberId, a.memberId))
      const r = await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [p.roles.qa, p.roles.developer, p.roles.qa])
      expect(r).toEqual({ ok: true, value: { memberId: a.memberId, changed: false } })
      const after = await tx.select().from(schema.projectMemberRoles).where(eq(schema.projectMemberRoles.memberId, a.memberId))
      expect(after.map((x) => x.createdAt.getTime()).sort()).toEqual(before.map((x) => x.createdAt.getTime()).sort())
      expect(await auditRows(tx, 'member.set_roles')).toHaveLength(0)
    })
  })

  it('leaves the old roles when the audit write fails', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer'])
      await tx.execute(
        dsql.raw(`
        create function public.members_fail_set() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger members_fail_set before insert on public.audit_log
          for each row when (new.action = 'member.set_roles') execute function public.members_fail_set();`),
      )
      await expect(setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [p.roles.qa])).rejects.toThrow()
      expect(await heldKeys(tx, a.memberId)).toEqual(['developer'])
    })
  })

  describe('refuses', () => {
    it('a non-owner and a disabled owner (forbidden before not found)', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const a = await add(tx, owner, p, ['developer'])
        const member = await person(tx)
        await tx.insert(schema.projectMembers).values({ projectId: p.id, userId: member })
        expect(await setMemberRoles(tx, { id: member }, p.slug, a.memberId, [p.roles.qa])).toEqual({ ok: false, reason: 'forbidden' })
        expect(await setMemberRoles(tx, { id: member }, 'no-such', randomId(), [])).toEqual({ ok: false, reason: 'forbidden' })
        await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
        expect(await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [p.roles.qa])).toEqual({ ok: false, reason: 'forbidden' })
        expect(await heldKeys(tx, a.memberId)).toEqual(['developer'])
      })
    })

    it('an unknown or archived project, a malformed id and a member of another project', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const other = await make(tx, owner)
        const a = await add(tx, owner, p, ['developer'])
        const b = await add(tx, owner, other, ['developer'])
        const notFound = { ok: false, reason: 'not-found' }
        const roles = [p.roles.qa]
        expect(await setMemberRoles(tx, { id: owner }, 'no-such', a.memberId, roles)).toEqual(notFound)
        expect(await setMemberRoles(tx, { id: owner }, p.slug, b.memberId, roles)).toEqual(notFound)
        expect(await setMemberRoles(tx, { id: owner }, p.slug, randomId(), roles)).toEqual(notFound)
        expect(await setMemberRoles(tx, { id: owner }, p.slug, 'nope', roles)).toEqual(notFound)
        expect(await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, 'nope')).toEqual(notFound)
        expect(await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, ['nope'])).toEqual(notFound)
        expect(await heldKeys(tx, b.memberId)).toEqual(['developer'])
        await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, p.id))
        expect(await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, roles)).toEqual(notFound)
      })
    })

    it('no roles, a role of another project, an archived role and an unknown role', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const other = await make(tx, owner)
        const a = await add(tx, owner, p, ['developer'])
        await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, p.roles.qa!))
        expect(await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [])).toEqual({
          ok: false,
          reason: 'invalid',
          fields: { roleIds: 'Choose at least one role' },
        })
        for (const ids of [[other.roles.developer], [p.roles.qa], [randomId()]]) {
          expect(await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, ids)).toEqual({
            ok: false,
            reason: 'invalid',
            fields: { roleIds: 'Choose roles of this project that are not archived' },
          })
        }
        expect(await heldKeys(tx, a.memberId)).toEqual(['developer'])
        expect(await auditRows(tx, 'member.set_roles')).toHaveLength(0)
      })
    })

    it('removing the approver role from the last enabled PERSON approver is refused; agents never count (decision 33)', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const last = { ok: false, reason: 'last-approver', projects: [p.slug] }
        const bot = await add(tx, owner, p, ['approver'])
        // The owner is the only person holding Approver; the enabled agent holding it does not count.
        expect(await setMemberRoles(tx, { id: owner }, p.slug, p.ownerMemberId, [p.roles.developer])).toEqual(last)
        expect(await heldKeys(tx, p.ownerMemberId)).toEqual(['approver'])

        // A second enabled person holding Approver: the owner may step down, then that person may not, whatever the agent holds.
        const second = await person(tx)
        const added = await addExistingUser(tx, { id: owner }, p.slug, second, [p.roles.approver])
        if (!added.ok) throw new Error('could not add')
        expect((await setMemberRoles(tx, { id: owner }, p.slug, p.ownerMemberId, [p.roles.developer])).ok).toBe(true)
        expect(await setMemberRoles(tx, { id: owner }, p.slug, added.value.memberId, [p.roles.qa])).toEqual(last)
        expect(await heldKeys(tx, bot.memberId)).toEqual(['approver'])

        // A disabled person does not count (disabled by SQL: the app cannot disable a person).
        await setMemberRoles(tx, { id: owner }, p.slug, p.ownerMemberId, [p.roles.approver])
        await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, second))
        expect(await setMemberRoles(tx, { id: owner }, p.slug, p.ownerMemberId, [p.roles.developer])).toEqual(last)
        await tx.update(schema.users).set({ disabledAt: null }).where(eq(schema.users.id, second))

        // Keeping the role while adding others is fine.
        expect((await setMemberRoles(tx, { id: owner }, p.slug, p.ownerMemberId, [p.roles.approver, p.roles.qa])).ok).toBe(true)
      })
    })

    it('an agent never counted: its Approver role can be removed even when it is the only holder', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        const bot = await add(tx, owner, p, ['approver'])
        await tx.execute(dsql`delete from public.project_member_roles where member_id = ${p.ownerMemberId} and role_id = ${p.roles.approver}`)
        expect((await setMemberRoles(tx, { id: owner }, p.slug, bot.memberId, [p.roles.qa])).ok).toBe(true)
        expect(await heldKeys(tx, bot.memberId)).toEqual(['qa'])
      })
    })

    it('enabledPersonApprovers and enabledApprovers agree for people and differ by exactly the agents', async () => {
      await inRollback(async (tx) => {
        const owner = await person(tx, { owner: true })
        const p = await make(tx, owner)
        expect((await enabledPersonApprovers(tx, p.id)).sort()).toEqual((await enabledApprovers(tx, p.id)).sort())
        const bot = await add(tx, owner, p, ['approver'])
        const all = await enabledApprovers(tx, p.id)
        const people = await enabledPersonApprovers(tx, p.id)
        expect(people).toEqual([owner])
        expect(all.sort()).toEqual([owner, bot.userId].sort())
      })
    })
  })
})

describe('disableUser and enableUser', () => {
  it('disables and enables an agent globally, with an audit row each, and writes nothing when nothing changes', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const a = await make(tx, owner)
      const b = await make(tx, owner)
      const agent = await add(tx, owner, a, ['developer'], 'global-bot')
      await addExistingUser(tx, { id: owner }, b.slug, agent.userId, [b.roles.qa])

      expect(await disableUser(tx, { id: owner }, agent.userId)).toEqual({ ok: true, value: { changed: true } })
      const [row] = await tx.select().from(schema.users).where(eq(schema.users.id, agent.userId))
      expect(row!.disabledAt).not.toBeNull()
      // Global: the same user is disabled in both projects.
      for (const p of [a, b]) {
        const list = await listMembers(tx, { id: owner }, p.slug)
        expect(list.ok && list.value.find((m) => m.userId === agent.userId)?.disabled).toBe(true)
      }
      const off = await auditRows(tx, 'user.disable')
      expect(off).toHaveLength(1)
      expect(off[0]).toMatchObject({
        actorUserId: owner,
        targetType: 'user',
        targetId: agent.userId,
        projectId: null,
      })
      expect(off[0]!.details).toEqual({ handle: 'global-bot' })
      expect(await disableUser(tx, { id: owner }, agent.userId)).toEqual({ ok: true, value: { changed: false } })
      expect(await auditRows(tx, 'user.disable')).toHaveLength(1)

      expect(await enableUser(tx, { id: owner }, agent.userId)).toEqual({ ok: true, value: { changed: true } })
      const [again] = await tx.select().from(schema.users).where(eq(schema.users.id, agent.userId))
      expect(again!.disabledAt).toBeNull()
      const on = await auditRows(tx, 'user.enable')
      expect(on).toHaveLength(1)
      expect(on[0]).toMatchObject({ targetType: 'user', targetId: agent.userId, projectId: null })
      expect(on[0]!.details).toEqual({ handle: 'global-bot' })
      expect(await enableUser(tx, { id: owner }, agent.userId)).toEqual({ ok: true, value: { changed: false } })
      expect(await auditRows(tx, 'user.enable')).toHaveLength(1)
    })
  })

  it('leaves the user enabled when the audit write fails', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const agent = await agentRow(tx)
      await tx.execute(
        dsql.raw(`
        create function public.members_fail_disable() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger members_fail_disable before insert on public.audit_log
          for each row when (new.action = 'user.disable') execute function public.members_fail_disable();`),
      )
      await expect(disableUser(tx, { id: owner }, agent)).rejects.toThrow()
      const [row] = await tx.select().from(schema.users).where(eq(schema.users.id, agent))
      expect(row!.disabledAt).toBeNull()
    })
  })

  it('refuses a person, the owner, a non-owner, a disabled owner, an unknown and a malformed id', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const human = await person(tx)
      const agent = await agentRow(tx)
      for (const fn of [disableUser, enableUser]) {
        expect(await fn(tx, { id: owner }, human)).toEqual({ ok: false, reason: 'not-an-agent' })
        expect(await fn(tx, { id: owner }, owner)).toEqual({ ok: false, reason: 'not-an-agent' })
        expect(await fn(tx, { id: owner }, randomId())).toEqual({ ok: false, reason: 'not-found' })
        expect(await fn(tx, { id: owner }, 'nope')).toEqual({ ok: false, reason: 'not-found' })
        expect(await fn(tx, { id: human }, agent)).toEqual({ ok: false, reason: 'forbidden' })
        expect(await fn(tx, { id: human }, randomId())).toEqual({ ok: false, reason: 'forbidden' })
      }
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
      expect(await disableUser(tx, { id: owner }, agent)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await enableUser(tx, { id: owner }, agent)).toEqual({ ok: false, reason: 'forbidden' })
      const [ownerRow] = await tx.select().from(schema.users).where(eq(schema.users.id, human))
      expect(ownerRow!.disabledAt).toBeNull()
      expect(await auditRows(tx, 'user.disable')).toHaveLength(0)
      expect(await auditRows(tx, 'user.enable')).toHaveLength(0)
    })
  })

  it('an agent never counts as an approver, so disabling one is never refused as the last approver', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const a = await make(tx, owner)
      const b = await make(tx, owner)
      const agent = await add(tx, owner, a, ['approver'])
      await addExistingUser(tx, { id: owner }, b.slug, agent.userId, [b.roles.approver])
      // The owner holds Approver too: fine.
      expect(await disableUser(tx, { id: owner }, agent.userId)).toEqual({ ok: true, value: { changed: true } })
      await enableUser(tx, { id: owner }, agent.userId)

      // The owner's role is removed by SQL in both projects: the agent is the only holder, and it may still be disabled.
      for (const p of [a, b]) {
        await tx.execute(dsql`delete from public.project_member_roles where member_id = ${p.ownerMemberId} and role_id = ${p.roles.approver}`)
      }
      expect(await disableUser(tx, { id: owner }, agent.userId)).toEqual({ ok: true, value: { changed: true } })
      const [row] = await tx.select().from(schema.users).where(eq(schema.users.id, agent.userId))
      expect(row!.disabledAt).not.toBeNull()
    })
  })
})

/** A token row made by SQL (no function of the app makes an expired one or one revoked by someone else): its secret, hash and id. */
async function rawToken(
  tx: Tx,
  b: Board,
  memberId: string,
  slot: 1 | 2,
  o: { expired?: boolean; revokedBy?: string } = {},
): Promise<{ token: string; hash: string; id: string }> {
  const token = generateToken()
  const hash = hashToken(token)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into public.agent_tokens
      (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id, created_at, expires_at, revoked_at, revoked_by_user_id)
    values (${b.id}, ${memberId}, ${slot}, ${hash}, ${token.slice(0, 12)}, ${`raw ${slot}`}, ${b.owner},
      ${o.expired || o.revokedBy ? dsql`now() - interval '3 days'` : dsql`now()`},
      ${o.expired ? dsql`now() - interval '1 day'` : null},
      ${o.revokedBy ? dsql`now() - interval '2 days'` : null}, ${o.revokedBy ?? null})
    returning id`)
  return { token, hash, id: rows[0]!.id }
}

const tokenRow = async (tx: Tx, id: string) => {
  const [r] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, id))
  return r!
}

describe('disableUser revokes the agent\'s tokens (decision 56)', () => {
  /** An agent in P (two live tokens, one of them expired, and one revoked earlier by somebody else) and in Q (one token, Q archived), and another agent's token in P. */
  async function world(tx: Tx) {
    const owner = await person(tx, { owner: true })
    const P = await tokenBoard(tx, owner)
    const Q = await tokenBoard(tx, owner)
    const bot = await addBot(tx, P, 'tok-bot')
    const added = await addExistingUser(tx, { id: owner }, Q.slug, bot.userId, [Q.roles.developer!])
    if (!added.ok) throw new Error('could not add to Q')
    const other = await addBot(tx, P, 'other-bot')
    const earlier = await person(tx)
    const old = await rawToken(tx, P, bot.memberId, 1, { revokedBy: earlier })
    const live = await rawToken(tx, P, bot.memberId, 1)
    const expired = await rawToken(tx, P, bot.memberId, 2, { expired: true })
    const inQ = await rawToken(tx, Q, added.value.memberId, 1)
    const others = await rawToken(tx, P, other.memberId, 1)
    await tx.execute(dsql`update public.projects set archived_at = now() where id = ${Q.id}`)
    return { owner, P, Q, bot, other, earlier, old, live, expired, inQ, others, qMemberId: added.value.memberId }
  }

  it('revokes every unrevoked token of the agent in every project, archived projects and expired tokens included, and touches nothing else', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const before = await tokenRow(tx, w.old.id)
      expect(await disableUser(tx, { id: w.owner }, w.bot.userId)).toEqual({ ok: true, value: { changed: true } })
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, w.bot.userId))
      for (const t of [w.live, w.expired, w.inQ]) {
        const r = await tokenRow(tx, t.id)
        expect(r.revokedAt, 'revoked_at is the disable\'s time').toEqual(user!.disabledAt)
        expect(r.revokedByUserId).toBe(w.owner)
      }
      // The one revoked earlier keeps its own time and person.
      const after = await tokenRow(tx, w.old.id)
      expect(after.revokedAt).toEqual(before.revokedAt)
      expect(after.revokedByUserId).toBe(w.earlier)
      // Another agent's token is untouched.
      const o = await tokenRow(tx, w.others.id)
      expect(o.revokedAt).toBeNull()
      expect(o.revokedByUserId).toBeNull()
    })
  })

  it('writes user.disable, then one token.revoke per revoked token with its project and via, and no secret', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await disableUser(tx, { id: w.owner }, w.bot.userId)).toMatchObject({ ok: true })
      const all = await tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.actorUserId, w.owner), SINCE_START))
      const disables = all.filter((r) => r.action === 'user.disable')
      expect(disables).toHaveLength(1)
      expect(disables[0]).toMatchObject({ targetType: 'user', targetId: w.bot.userId, projectId: null, details: { handle: 'tok-bot' } })
      expect(disables[0]!.details).toEqual({ handle: 'tok-bot' })
      // Created at the same instant (one transaction), so no insert order can be read back: compare sorted by project id, then token id.
      const revokes = all.filter((r) => r.action === 'token.revoke').sort((a, b) => (a.projectId! + a.targetId!).localeCompare(b.projectId! + b.targetId!))
      const expected = [
        { t: w.live, p: w.P, member: w.bot.memberId },
        { t: w.expired, p: w.P, member: w.bot.memberId },
        { t: w.inQ, p: w.Q, member: w.qMemberId },
      ]
        .map((e) => ({
          action: 'token.revoke',
          actorUserId: w.owner,
          targetType: 'agent_token',
          targetId: e.t.id,
          projectId: e.p.id,
          details: { memberId: e.member, userId: w.bot.userId, handle: 'tok-bot', label: e.t === w.inQ ? 'raw 1' : e.t === w.live ? 'raw 1' : 'raw 2', prefix: e.t.token.slice(0, 12), via: 'user.disable' },
        }))
        .sort((a, b) => (a.projectId + a.targetId).localeCompare(b.projectId + b.targetId))
      expect(revokes.map(({ action, actorUserId, targetType, targetId, projectId, details }) => ({ action, actorUserId, targetType, targetId, projectId, details }))).toEqual(expected)
      // Nothing for the one already revoked or for the other agent's.
      expect(revokes.map((r) => r.targetId)).not.toContain(w.old.id)
      expect(revokes.map((r) => r.targetId)).not.toContain(w.others.id)
      // No audit row holds a token or its hash.
      const text = JSON.stringify(all)
      for (const t of [w.live, w.expired, w.inQ, w.old, w.others]) {
        expect(text).not.toContain(t.token)
        expect(text).not.toContain(t.hash)
      }
    })
  })

  it('enabling brings nothing back: every token stays revoked and user.enable is the only new audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await disableUser(tx, { id: w.owner }, w.bot.userId)
      const revoked = [w.live, w.expired, w.inQ, w.old]
      const snapshot = await Promise.all(revoked.map((t) => tokenRow(tx, t.id)))
      const auditBefore = (await tx.select().from(schema.auditLog).where(SINCE_START)).length
      expect(await enableUser(tx, { id: w.owner }, w.bot.userId)).toEqual({ ok: true, value: { changed: true } })
      expect(await Promise.all(revoked.map((t) => tokenRow(tx, t.id)))).toEqual(snapshot)
      for (const r of snapshot) expect(r.revokedAt).not.toBeNull()
      const auditAfter = await tx.select().from(schema.auditLog).where(SINCE_START)
      expect(auditAfter).toHaveLength(auditBefore + 1)
      expect(auditAfter.filter((r) => r.action === 'user.enable')).toHaveLength(1)
    })
  })

  it('enableUser revokes any token the agent still holds (disabled by SQL, one in an archived project), one token.revoke per token with via user.enable (decision 56)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.bot.userId}`)
      const before = await tokenRow(tx, w.old.id)
      expect(await enableUser(tx, { id: w.owner }, w.bot.userId)).toEqual({ ok: true, value: { changed: true } })
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, w.bot.userId))
      expect(user!.disabledAt).toBeNull()
      for (const t of [w.live, w.expired, w.inQ]) {
        const r = await tokenRow(tx, t.id)
        expect(r.revokedAt).not.toBeNull()
        expect(r.revokedByUserId).toBe(w.owner)
      }
      expect(await tokenRow(tx, w.old.id)).toEqual(before)
      expect((await tokenRow(tx, w.others.id)).revokedAt).toBeNull()
      const all = await tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.actorUserId, w.owner), SINCE_START))
      expect(all.filter((r) => r.action === 'user.enable')).toHaveLength(1)
      const revokes = all.filter((r) => r.action === 'token.revoke').sort((a, b) => (a.projectId! + a.targetId!).localeCompare(b.projectId! + b.targetId!))
      expect(revokes.map((r) => ({ targetId: r.targetId, projectId: r.projectId, via: (r.details as { via?: string }).via }))).toEqual(
        [
          { targetId: w.live.id, projectId: w.P.id, via: 'user.enable' },
          { targetId: w.expired.id, projectId: w.P.id, via: 'user.enable' },
          { targetId: w.inQ.id, projectId: w.Q.id, via: 'user.enable' },
        ].sort((a, b) => (a.projectId + a.targetId).localeCompare(b.projectId + b.targetId)),
      )
      const text = JSON.stringify(all)
      for (const t of [w.live, w.expired, w.inQ]) {
        expect(text).not.toContain(t.token)
        expect(text).not.toContain(t.hash)
      }
    })
  })

  it('enableUser on an agent with no leftover token writes only user.enable; on a person it is not-an-agent and writes nothing', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const P = await tokenBoard(tx, owner)
      const bot = await addBot(tx, P)
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${bot.userId}`)
      expect(await enableUser(tx, { id: owner }, bot.userId)).toEqual({ ok: true, value: { changed: true } })
      expect(await auditRows(tx, 'user.enable')).toHaveLength(1)
      expect(await auditRows(tx, 'token.revoke')).toHaveLength(0)
      expect(await enableUser(tx, { id: owner }, owner)).toEqual({ ok: false, reason: 'not-an-agent' })
      expect(await auditRows(tx, 'user.enable')).toHaveLength(1)
    })
  })

  it('an agent already disabled: changed false, no audit row, and a token row left from before this release stays as it was', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const P = await tokenBoard(tx, owner)
      const bot = await addBot(tx, P)
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${bot.userId}`)
      const left = await rawToken(tx, P, bot.memberId, 1)
      expect(await disableUser(tx, { id: owner }, bot.userId)).toEqual({ ok: true, value: { changed: false } })
      expect((await tokenRow(tx, left.id)).revokedAt).toBeNull()
      expect(await auditRows(tx, 'user.disable')).toHaveLength(0)
      expect(await auditRows(tx, 'token.revoke')).toHaveLength(0)
    })
  })

  it('a person (the owner) is not-an-agent and nothing is written', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      expect(await disableUser(tx, { id: owner }, owner)).toEqual({ ok: false, reason: 'not-an-agent' })
      expect(await auditRows(tx, 'user.disable')).toHaveLength(0)
      expect(await auditRows(tx, 'token.revoke')).toHaveLength(0)
    })
  })

  it('an agent with no token: only user.disable is written', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const P = await tokenBoard(tx, owner)
      const bot = await addBot(tx, P)
      expect(await disableUser(tx, { id: owner }, bot.userId)).toEqual({ ok: true, value: { changed: true } })
      expect(await auditRows(tx, 'user.disable')).toHaveLength(1)
      expect(await auditRows(tx, 'token.revoke')).toHaveLength(0)
    })
  })

  it('a token.revoke audit row that fails leaves the agent enabled, every token unrevoked and no audit row', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const P = await tokenBoard(tx, owner)
      const bot = await addBot(tx, P)
      const t = await mint(tx, P, bot.memberId)
      await tx.execute(
        dsql.raw(`
        create function public.members_fail_revoke() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger members_fail_revoke before insert on public.audit_log
          for each row when (new.action = 'token.revoke') execute function public.members_fail_revoke();`),
      )
      // The failing statement sits in a savepoint, so the test's own transaction can go on and look at what the failure left.
      await expect(tx.transaction((inner) => disableUser(inner, { id: owner }, bot.userId))).rejects.toThrow()
      const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, bot.userId))
      expect(u!.disabledAt).toBeNull()
      expect((await tokenRow(tx, t.tokenId)).revokedAt).toBeNull()
      expect(await auditRows(tx, 'user.disable')).toHaveLength(0)
      expect(await auditRows(tx, 'token.revoke')).toHaveLength(0)
    })
  })
})

describe('the handle rules match the database', () => {
  it('lists the same reserved names as users_handle_reserved_check', async () => {
    const rows = await sql<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'users_handle_reserved_check'`
    const inSql = [...rows[0]!.def.matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort()
    expect(inSql).toEqual([...RESERVED_HANDLES].sort())
  })
})

describe('archived roles', () => {
  it('leaves an archived role a member holds alone, and does not count it as a change', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer', 'qa'])
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, p.roles.qa!))
      // Same visible set: nothing to do, nothing written.
      const same = await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [p.roles.developer])
      expect(same).toEqual({ ok: true, value: { memberId: a.memberId, changed: false } })
      expect(await auditRows(tx, 'member.set_roles')).toHaveLength(0)
      expect(await heldKeys(tx, a.memberId)).toEqual(['developer', 'qa'])
      // A real change keeps the archived role and records only the roles that can be chosen.
      const changed = await setMemberRoles(tx, { id: owner }, p.slug, a.memberId, [p.roles.product])
      expect(changed.ok && changed.value.changed).toBe(true)
      expect(await heldKeys(tx, a.memberId)).toEqual(['product', 'qa'])
      const rows = await auditRows(tx, 'member.set_roles')
      expect(rows[0]!.details).toEqual({ userId: a.userId, before: ['developer'], after: ['product'] })
    })
  })

  it('counts only an approver role that is not archived', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['approver'])
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, p.roles.approver!))
      // The role is archived: nobody holds a counted approver role, so nothing is protected.
      expect(await disableUser(tx, { id: owner }, a.userId)).toEqual({ ok: true, value: { changed: true } })
      await enableUser(tx, { id: owner }, a.userId)
      expect((await setMemberRoles(tx, { id: owner }, p.slug, p.ownerMemberId, [p.roles.developer])).ok).toBe(true)
    })
  })
})

describe('listAddableUsers', () => {
  it('lists active agents that are not members yet, by name, and no people', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const other = await make(tx, owner)
      const inP = await add(tx, owner, p, ['developer'], 'in-project')
      const elsewhere = await add(tx, owner, other, ['developer'], 'elsewhere')
      const disabled = await agentRow(tx, { disabled: true })
      await person(tx) // another person: left out
      const r = await listAddableUsers(tx, { id: owner }, p.slug)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      const ids = r.value.map((u) => u.userId)
      expect(ids).toContain(elsewhere.userId)
      expect(ids).not.toContain(inP.userId)
      expect(ids).not.toContain(disabled)
      expect(ids).not.toContain(owner)
      expect(r.value.find((u) => u.userId === elsewhere.userId)).toEqual({
        userId: elsewhere.userId,
        displayName: 'Grok Bot',
        handle: 'elsewhere',
        agentKind: 'grok',
      })
      expect(r.value.every((u) => u.agentKind !== null)).toBe(true)
    })
  })

  it('refuses a non-owner and a disabled owner (forbidden first), an unknown, archived or malformed project', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const member = await person(tx)
      await tx.insert(schema.projectMembers).values({ projectId: p.id, userId: member })
      expect(await listAddableUsers(tx, { id: member }, p.slug)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listAddableUsers(tx, { id: member }, 'no-such')).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listAddableUsers(tx, { id: owner }, 'no-such')).toEqual({ ok: false, reason: 'not-found' })
      expect(await listAddableUsers(tx, { id: owner }, "x';--")).toEqual({ ok: false, reason: 'not-found' })
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, p.id))
      expect(await listAddableUsers(tx, { id: owner }, p.slug)).toEqual({ ok: false, reason: 'not-found' })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
      expect(await listAddableUsers(tx, { id: owner }, p.slug)).toEqual({ ok: false, reason: 'forbidden' })
    })
  })
})

describe('a malformed actor id', () => {
  it('is answered like an unknown user, never a database error', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer'])
      const bad = { id: "not-a-uuid'; --" }
      expect(await listMembers(tx, bad, p.slug)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listRoles(tx, bad, p.slug)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listAddableUsers(tx, bad, p.slug)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await addAgent(tx, bad, p.slug, agentInput([p.roles.qa!]))).toEqual({ ok: false, reason: 'forbidden' })
      expect(await addExistingUser(tx, bad, p.slug, a.userId, [p.roles.qa])).toEqual({ ok: false, reason: 'forbidden' })
      expect(await setMemberRoles(tx, bad, p.slug, a.memberId, [p.roles.qa])).toEqual({ ok: false, reason: 'forbidden' })
      expect(await disableUser(tx, bad, a.userId)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await enableUser(tx, bad, a.userId)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listProjects(tx, bad)).toEqual([])
      expect(await getProject(tx, bad, p.slug)).toBeNull()
      expect(await createProject(tx, bad, { name: 'X', slug: 'x-x', description: '' })).toEqual({ ok: false, reason: 'forbidden' })
    })
  })
})

describe('the actor re-check inside the transaction', () => {
  it('refuses every write when the owner is disabled between the first check and the transaction, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const p = await make(tx, owner)
      const a = await add(tx, owner, p, ['developer'], 'recheck-bot')
      const spare = await agentRow(tx)
      const actor = { id: owner }
      const attempts: [string, (d: typeof tx) => Promise<unknown>][] = [
        ['addAgent', (d) => addAgent(d, actor, p.slug, agentInput([p.roles.qa!]))],
        ['addExistingUser', (d) => addExistingUser(d, actor, p.slug, spare, [p.roles.qa])],
        ['setMemberRoles', (d) => setMemberRoles(d, actor, p.slug, a.memberId, [p.roles.qa])],
        ['disableUser', (d) => disableUser(d, actor, a.userId)],
        ['enableUser', (d) => enableUser(d, actor, a.userId)],
      ]
      const totals = (t: Tx) =>
        count(
          t,
          dsql`select (select count(*) from public.audit_log) + (select count(*) from public.project_members)
                 + (select count(*) from public.users) + (select count(*) from public.project_member_roles) as n`.mapWith(Number),
        )
      for (const [name, call] of attempts) {
        let result: unknown
        let written = -1
        try {
          await tx.transaction(async (outer) => {
            const before = await totals(outer)
            // The first check sees an active owner; the transaction body starts after the owner is disabled.
            const racing = {
              select: outer.select.bind(outer),
              transaction: (body: Parameters<typeof outer.transaction>[0]) =>
                outer.transaction(async (inner) => {
                  await inner.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
                  return body(inner)
                }),
            } as unknown as typeof tx
            result = await call(racing)
            written = (await totals(outer)) - before
            throw new Rollback()
          })
        } catch (e) {
          if (!(e instanceof Rollback)) throw e
        }
        expect({ name, result, written }).toEqual({ name, result: { ok: false, reason: 'forbidden' }, written: 0 })
      }
    })
  })
})
