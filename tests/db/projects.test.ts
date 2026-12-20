import { and, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { DEFAULT_STAGES, createProject, getProject, listProjects, renameProject } from '@/lib/projects/data'
import { sql, uniq } from './helpers'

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

const input = (slug = `p${uniq()}`) => ({ name: 'Shop', slug, description: 'Sells things' })

async function make(tx: Tx, owner: string, slug = `p${uniq()}`) {
  const r = await createProject(tx, { id: owner }, input(slug))
  if (!r.ok) throw new Error(`could not create fixture: ${r.reason}`)
  return r.value
}

describe('createProject', () => {
  it('creates the project, the four default roles, the creator as Approver member and the audit row', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const slug = `p${uniq()}`
      const result = await createProject(tx, { id: owner }, { name: '  Shop ', slug, description: 'Sells things' })
      expect(result.ok).toBe(true)
      const project = (await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug)))[0]!
      expect(project).toMatchObject({ name: 'Shop', description: 'Sells things', archivedAt: null })

      const roles = await tx
        .select()
        .from(schema.projectRoles)
        .where(eq(schema.projectRoles.projectId, project.id))
        .orderBy(schema.projectRoles.position)
      expect(roles.map((r) => [r.key, r.name, r.kind, r.position])).toEqual([
        ['product', 'Product', 'participant', 0],
        ['developer', 'Developer', 'participant', 1],
        ['qa', 'QA', 'participant', 2],
        ['approver', 'Approver', 'participant', 3],
      ])

      const members = await tx.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, project.id))
      expect(members.map((m) => m.userId)).toEqual([owner])
      const held = await tx
        .select({ key: schema.projectRoles.key })
        .from(schema.projectMemberRoles)
        .innerJoin(schema.projectRoles, eq(schema.projectRoles.id, schema.projectMemberRoles.roleId))
        .where(eq(schema.projectMemberRoles.memberId, members[0]!.id))
      expect(held).toEqual([{ key: 'approver' }])

      const audit = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.projectId, project.id))
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({
        actorUserId: owner,
        action: 'project.create',
        targetType: 'project',
        targetId: project.id,
        projectId: project.id,
      })
      expect(audit[0]!.details).toMatchObject({ slug, name: 'Shop' })
    })
  })

  it('creates the eight default stages in the same transaction, and lists their keys in the audit details', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const made = await make(tx, owner)
      const stages = await tx
        .select()
        .from(schema.projectStages)
        .where(eq(schema.projectStages.projectId, made.id))
        .orderBy(schema.projectStages.position)
      expect(stages.map((s) => [s.key, s.name, s.position, s.wipLimit, s.archivedAt])).toEqual([
        ['backlog', 'Backlog', 0, null, null],
        ['refining', 'Refining', 1, 3, null],
        ['awaiting-approval', 'Awaiting approval', 2, null, null],
        ['ready', 'Ready', 3, null, null],
        ['in-development', 'In development', 4, null, null],
        ['in-review', 'In review', 5, null, null],
        ['qa-on-pre', 'QA on PRE', 6, null, null],
        ['done', 'Done', 7, null, null],
      ])
      expect(stages.map((s) => s.key)).toEqual(DEFAULT_STAGES.map((s) => s.key))
      const [audit] = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.projectId, made.id))
      expect(audit!.details).toEqual({
        slug: made.slug,
        name: made.name,
        roles: ['product', 'developer', 'qa', 'approver'],
        stages: DEFAULT_STAGES.map((s) => s.key),
      })
      const [project] = await tx.select().from(schema.projects).where(eq(schema.projects.id, made.id))
      expect(project!.lastCardNumber).toBe(0)
    })
  })

  it('leaves no stages and no project behind when a stage cannot be written', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      await tx.execute(dsql.raw(`
        create function public.project_create_fail_stages() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger project_create_fail_stages before insert on public.project_stages
          for each row execute function public.project_create_fail_stages();`))
      const slug = `p${uniq()}`
      await expect(createProject(tx, { id: owner }, input(slug))).rejects.toThrow()
      expect(await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))).toHaveLength(0)
      const left = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.project_stages s join public.projects p on p.id = s.project_id where p.slug = ${slug}`)
      expect(left[0]!.n).toBe(0)
    })
  })

  it('rolls the project and its stages back when the audit row fails after the stages were written', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      await tx.execute(dsql.raw(`
        create function public.project_create_fail_audit2() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger project_create_fail_audit2 before insert on public.audit_log
          for each row execute function public.project_create_fail_audit2();`))
      const slug = `p${uniq()}`
      await expect(createProject(tx, { id: owner }, input(slug))).rejects.toThrow()
      const left = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.project_stages s join public.projects p on p.id = s.project_id where p.slug = ${slug}`)
      expect(left[0]!.n).toBe(0)
      expect(await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))).toHaveLength(0)
    })
  })

  it.each([
    ['the audit row', 'audit_log', 'project_create_fail_audit'],
    ['the membership role', 'project_member_roles', 'project_create_fail_role'],
    ['the default roles', 'project_roles', 'project_create_fail_roles'],
    ['the creator membership', 'project_members', 'project_create_fail_member'],
  ])('leaves nothing behind when %s fails', async (_label, table, name) => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      await tx.execute(dsql.raw(`
        create function public.${name}() returns trigger language plpgsql as $$
        begin raise exception 'forced failure'; end $$;
        create trigger ${name} before insert on public.${table}
          for each row execute function public.${name}();`))
      const slug = `p${uniq()}`
      await expect(createProject(tx, { id: owner }, input(slug))).rejects.toThrow()
      expect(await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))).toHaveLength(0)
      const roles = await tx.execute<{ n: number }>(
        dsql`select count(*)::int as n from public.project_roles r join public.projects p on p.id = r.project_id where p.slug = ${slug}`,
      )
      expect(roles[0]!.n).toBe(0)
      const members = await tx.execute<{ n: number }>(
        dsql`select count(*)::int as n from public.project_members m join public.users u on u.id = m.user_id where m.user_id = ${owner}`,
      )
      expect(members[0]!.n).toBe(0)
      const audit = await tx.execute<{ n: number }>(
        dsql`select count(*)::int as n from public.audit_log where actor_user_id = ${owner} and action = 'project.create'`,
      )
      expect(audit[0]!.n).toBe(0)
    })
  })

  it('does not turn a unique violation on another constraint into the slug error', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      await tx.execute(dsql.raw(`
        create function public.project_create_other_dup() returns trigger language plpgsql as $$
        begin raise exception 'duplicate' using errcode = '23505', constraint = 'project_roles_project_key_key'; end $$;
        create trigger project_create_other_dup before insert on public.project_roles
          for each row execute function public.project_create_other_dup();`))
      const slug = `p${uniq()}`
      // It must surface as an unexpected failure, never as "That slug is already taken".
      await expect(createProject(tx, { id: owner }, input(slug))).rejects.toThrow()
      expect(await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))).toHaveLength(0)
    })
  })

  it('answers a taken slug with a field error and keeps the first project', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const slug = `p${uniq()}`
      await make(tx, owner, slug)
      const again = await createProject(tx, { id: owner }, { ...input(slug), name: 'Other' })
      expect(again).toEqual({ ok: false, reason: 'invalid', fields: { slug: 'That slug is already taken' } })
      const rows = await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))
      expect(rows.map((r) => r.name)).toEqual(['Shop'])
      const audit = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.actorUserId, owner))
      expect(audit).toHaveLength(1)
    })
  })

  it('returns field errors for invalid input without writing anything', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const r = await createProject(tx, { id: owner }, { name: ' ', slug: 'Bad Slug', description: '' })
      expect(r).toMatchObject({ ok: false, reason: 'invalid', fields: { name: expect.any(String), slug: expect.any(String) } })
      expect(await tx.select().from(schema.auditLog).where(eq(schema.auditLog.actorUserId, owner))).toHaveLength(0)
    })
  })

  it('refuses a person who is not the owner and a disabled owner, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const member = await person(tx)
      const slug = `p${uniq()}`
      expect(await createProject(tx, { id: member }, input(slug))).toEqual({ ok: false, reason: 'forbidden' })
      const owner = await person(tx, { owner: true, disabled: true })
      expect(await createProject(tx, { id: owner }, input(slug))).toEqual({ ok: false, reason: 'forbidden' })
      expect(await createProject(tx, { id: '00000000-0000-4000-8000-000000000000' }, input(slug))).toEqual({
        ok: false,
        reason: 'forbidden',
      })
      expect(await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))).toHaveLength(0)
    })
  })
})

describe('renameProject', () => {
  it('changes name and description, keeps the slug, and writes the audit row', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      const r = await renameProject(tx, { id: owner }, project.slug, { name: 'Store', description: '', slug: 'ignored' })
      expect(r).toMatchObject({ ok: true, value: { slug: project.slug, name: 'Store', description: '' } })
      const row = (await tx.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0]!
      expect(row).toMatchObject({ slug: project.slug, name: 'Store', description: '' })
      const audit = await tx
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.projectId, project.id), eq(schema.auditLog.action, 'project.rename')))
      expect(audit).toHaveLength(1)
      expect(audit[0]!.details).toEqual({
        changes: { name: { from: 'Shop', to: 'Store' }, description: { from: 'Sells things', to: '' } },
      })
    })
  })

  it('writes no audit row when nothing changes', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      expect((await renameProject(tx, { id: owner }, project.slug, input())).ok).toBe(true)
      const audit = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'project.rename'))
      expect(audit.filter((a) => a.projectId === project.id)).toHaveLength(0)
    })
  })

  it('rolls the change back when the audit row cannot be written', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      await tx.execute(dsql.raw(`
        create function public.project_rename_fail() returns trigger language plpgsql as $$
        begin if new.action = 'project.rename' then raise exception 'forced failure'; end if; return new; end $$;
        create trigger project_rename_fail before insert on public.audit_log
          for each row execute function public.project_rename_fail();`))
      await expect(renameProject(tx, { id: owner }, project.slug, { name: 'Store', description: '' })).rejects.toThrow()
      const row = (await tx.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0]!
      expect(row.name).toBe('Shop')
    })
  })

  it('refuses a non-owner and a disabled owner, and an unknown or archived project', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      const other = await person(tx)
      await tx.insert(schema.projectMembers).values({ projectId: project.id, userId: other })
      expect(await renameProject(tx, { id: other }, project.slug, { name: 'Hacked', description: '' })).toEqual({
        ok: false,
        reason: 'forbidden',
      })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
      expect(await renameProject(tx, { id: owner }, project.slug, { name: 'Hacked', description: '' })).toEqual({
        ok: false,
        reason: 'forbidden',
      })
      await tx.update(schema.users).set({ disabledAt: null }).where(eq(schema.users.id, owner))
      expect(await renameProject(tx, { id: owner }, 'no-such-project', { name: 'X', description: '' })).toEqual({
        ok: false,
        reason: 'not-found',
      })
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, project.id))
      expect(await renameProject(tx, { id: owner }, project.slug, { name: 'X', description: '' })).toEqual({
        ok: false,
        reason: 'not-found',
      })
      const row = (await tx.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0]!
      expect(row.name).toBe('Shop')
    })
  })

  it('refuses an empty name with a field error', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      expect(await renameProject(tx, { id: owner }, project.slug, { name: '  ', description: '' })).toEqual({
        ok: false,
        reason: 'invalid',
        fields: { name: 'Enter a name' },
      })
    })
  })
})

describe('listProjects and getProject', () => {
  it('shows the owner every project, a member only theirs, a non-member none, a disabled user none', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const a = await make(tx, owner)
      const b = await make(tx, owner)
      const member = await person(tx)
      await tx.insert(schema.projectMembers).values({ projectId: a.id, userId: member })
      const outsider = await person(tx)
      const disabledMember = await person(tx, { disabled: true })
      await tx.insert(schema.projectMembers).values({ projectId: a.id, userId: disabledMember })

      const mine = new Set([a.slug, b.slug])
      const slugs = async (id: string) => (await listProjects(tx, { id })).map((p) => p.slug).filter((s) => mine.has(s))

      expect((await slugs(owner)).sort()).toEqual([a.slug, b.slug].sort())
      expect(await slugs(member)).toEqual([a.slug])
      expect(await slugs(outsider)).toEqual([])
      expect(await listProjects(tx, { id: disabledMember })).toEqual([])

      expect(await getProject(tx, { id: member }, a.slug)).toMatchObject({ slug: a.slug, canRename: false })
      expect(await getProject(tx, { id: member }, b.slug)).toBeNull()
      expect(await getProject(tx, { id: outsider }, a.slug)).toBeNull()
      expect(await getProject(tx, { id: disabledMember }, a.slug)).toBeNull()
      expect(await getProject(tx, { id: owner }, b.slug)).toMatchObject({ slug: b.slug, canRename: true })
      expect(await getProject(tx, { id: owner }, 'no-such-project')).toBeNull()
    })
  })

  it('gives a disabled owner nothing', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, owner))
      expect(await listProjects(tx, { id: owner })).toEqual([])
      expect(await getProject(tx, { id: owner }, project.slug)).toBeNull()
    })
  })

  it('leaves archived projects out for everyone, and never changes a slug', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const project = await make(tx, owner)
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, project.id))
      expect((await listProjects(tx, { id: owner })).map((p) => p.slug)).not.toContain(project.slug)
      expect(await getProject(tx, { id: owner }, project.slug)).toBeNull()
    })
  })
})
