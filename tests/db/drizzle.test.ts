import { eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { sql, uniq } from './helpers'

afterAll(async () => {
  await sql.end()
})

const db = drizzle(sql, { schema })

class Done extends Error {}

it('round-trips through Drizzle: insert, select, relational query, jsonb, timestamptz', async () => {
  const slug = `rt${uniq()}`
  try {
    await db.transaction(async (tx) => {
      const [project] = await tx.insert(schema.projects).values({ slug, name: 'Round trip' }).returning()
      const [bot] = await tx
        .insert(schema.users)
        .values({ kind: 'agent', displayName: 'Bot', handle: `rt${uniq()}`, agentKind: 'grok' })
        .returning()
      const [m] = await tx.insert(schema.projectMembers).values({ projectId: project!.id, userId: bot!.id }).returning()
      const [r] = await tx
        .insert(schema.projectRoles)
        .values({ projectId: project!.id, key: 'dev', name: 'Developer', kind: 'participant' })
        .returning()
      await tx.insert(schema.projectMemberRoles).values({ memberId: m!.id, roleId: r!.id, projectId: project!.id })
      await tx.insert(schema.auditLog).values({
        actorUserId: bot!.id,
        action: 'project.create',
        targetType: 'project',
        targetId: project!.id,
        projectId: project!.id,
        details: { nested: { n: 1 }, list: ['a'] },
      })

      // select + Date
      const [row] = await tx.select().from(schema.projects).where(eq(schema.projects.slug, slug))
      expect(row?.createdAt).toBeInstanceOf(Date)
      expect(row?.archivedAt).toBeNull()

      // jsonb comes back as an object, not a string
      const [audit] = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.projectId, project!.id))
      expect(audit?.details).toEqual({ nested: { n: 1 }, list: ['a'] })
      expect(audit?.createdAt).toBeInstanceOf(Date)

      const [stage] = await tx
        .insert(schema.projectStages)
        .values({ projectId: project!.id, key: 'backlog', name: 'Backlog' })
        .returning()

      // relational query, two levels deep
      const found = await tx.query.projects.findFirst({
        where: eq(schema.projects.slug, slug),
        with: { members: { with: { user: true, roles: { with: { role: true } } } }, roles: true, stages: true },
      })
      expect(found?.stages.map((s) => s.id)).toEqual([stage!.id])
      const stageOwner = await tx.query.projectStages.findFirst({
        where: eq(schema.projectStages.id, stage!.id),
        with: { project: true },
      })
      expect(stageOwner?.project.id).toBe(project!.id)
      expect(found?.members).toHaveLength(1)
      expect(found?.members[0]?.user.handle).toBe(bot!.handle)
      expect(found?.members[0]?.roles[0]?.role.key).toBe('dev')
      expect(found?.roles).toHaveLength(1)

      // A Date inside a raw sql template crashes the driver (ERR_INVALID_ARG_TYPE);
      // an ISO string with a cast works, and so does a Drizzle operator.
      const iso = new Date('2020-01-02T03:04:05Z').toISOString()
      const viaIso = await tx.execute(dsql`select ${iso}::timestamptz as t`)
      expect(new Date(viaIso[0]!.t as string).toISOString()).toBe(iso)

      throw new Done()
    })
  } catch (e) {
    if (!(e instanceof Done)) throw e
  }
  const left = await db.select().from(schema.projects).where(eq(schema.projects.slug, slug))
  expect(left).toHaveLength(0)
})
