import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { visibleProject } from '@/lib/cards/data'
import { askQuestion, listAddressees } from '@/lib/threads/data'
import { sql, uniq } from './helpers'
import { O, agentMember, inRollback, person, world, type Tx, type World } from './threads-support'

// Who a question can be addressed to (`listAddressees`, lib/threads/data.ts), for the writing box. It shares its conditions with
// `askQuestion`'s own check, and the agreement test below is what keeps the two from drifting apart.

afterAll(async () => {
  await sql.end()
})

const list = async (tx: Tx, w: World, who = w.owner, slug = w.slug) => {
  const r = await listAddressees(tx, { id: who }, slug)
  if (!r.ok) throw new Error(`not ok: ${r.reason}`)
  return r.value
}

async function addMember(tx: Tx, w: World, displayName: string, handle: string, kind: 'human' | 'agent' = 'human') {
  // A person needs a sign-in account (a check on `users`), an agent does not.
  let id: string
  if (kind === 'human') {
    id = await person(tx)
    await tx.update(schema.users).set({ displayName, handle }).where(eq(schema.users.id, id))
  } else {
    const [u] = await tx.insert(schema.users).values({ kind, displayName, handle, agentKind: 'grok' }).returning({ id: schema.users.id })
    id = u!.id
  }
  await tx.insert(schema.projectMembers).values({ projectId: w.id, userId: id })
  return id
}

describe('listAddressees', () => {
  it('lists enabled people and agents, the asker marked, and no disabled member', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const people = (await list(tx, w)).people
      const ids = people.map((p) => p.id)
      expect(ids).toContain(w.owner) // the project's creator is a member: the asker may address themself
      expect(ids).toContain(w.reader)
      expect(ids).toContain(w.agent.id)
      expect(ids).not.toContain(w.gone.id)
      expect(ids).not.toContain(w.elsewhere.id)
      expect(ids).not.toContain(w.stranger)
      expect(people.find((p) => p.id === w.owner)).toMatchObject({ you: true, kind: 'human' })
      expect(people.find((p) => p.id === w.agent.id)).toMatchObject({ you: false, kind: 'agent', handle: w.agent.handle })
      expect(people.filter((p) => p.you)).toHaveLength(1)
      // Seen by the reader, the mark moves.
      expect((await list(tx, w, w.reader)).people.filter((p) => p.you).map((p) => p.id)).toEqual([w.reader])
    })
  })

  it('disables a member: gone from the list, and askQuestion refuses them', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const id = await addMember(tx, w, 'Ana Gomez', `ana-${uniq()}`)
      expect((await list(tx, w)).people.map((p) => p.id)).toContain(id)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, id))
      expect((await list(tx, w)).people.map((p) => p.id)).not.toContain(id)
      expect(await askQuestion(tx, O(w), w.slug, w.card, { body: 'q', toUserId: id })).toEqual({ ok: false, reason: 'bad-addressee' })
    })
  })

  it('orders people by name without regard to case, then by handle', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.update(schema.users).set({ displayName: 'Zed' }).where(eq(schema.users.id, w.owner))
      await tx.update(schema.users).set({ displayName: 'mia' }).where(eq(schema.users.id, w.reader))
      await tx.update(schema.users).set({ displayName: 'Bob' }).where(eq(schema.users.id, w.agent.id))
      const a = await addMember(tx, w, 'Alice', `b-${uniq()}`)
      const b = await addMember(tx, w, 'alice', `a-${uniq()}`)
      const names = (await list(tx, w)).people.map((p) => p.displayName)
      expect(names).toEqual(['alice', 'Alice', 'Bob', 'mia', 'Zed'])
      const two = (await list(tx, w)).people.filter((p) => p.id === a || p.id === b)
      expect(two.map((p) => p.id)).toEqual([b, a]) // equal names, ordered by handle
    })
  })

  it('lists roles that are not archived, by position', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const all = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, w.id))
      expect(all.length).toBeGreaterThan(2)
      const sorted = [...all].sort((x, y) => x.position - y.position || x.key.localeCompare(y.key))
      const archived = sorted[1]!
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, archived.id))
      const roles = (await list(tx, w)).roles
      expect(roles.map((r) => r.key)).toEqual(sorted.filter((r) => r.id !== archived.id).map((r) => r.key))
      expect(roles[0]).toEqual({ id: sorted[0]!.id, key: sorted[0]!.key, name: sorted[0]!.name })
    })
  })

  it('is not-found for an invisible or unknown project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await listAddressees(tx, { id: w.stranger }, w.slug)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listAddressees(tx, O(w), `nope-${uniq()}`)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listAddressees(tx, O(w), 'Not A Slug!')).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('every listed addressee is accepted by askQuestion and every member or role it leaves out is refused bad-addressee', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      // A world with every case: a disabled human, a member of another project, an archived role, and the other project's role.
      const disabledHuman = await addMember(tx, w, 'Off', `off-${uniq()}`)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, disabledHuman))
      const stranger2 = await person(tx)
      const archivedRole = w.roles.qa!
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, archivedRole))
      await agentMember(tx, w.id, `late-${uniq()}`)

      const listed = await list(tx, w)
      const listedUsers = new Set(listed.people.map((p) => p.id))
      const listedRoles = new Set(listed.roles.map((r) => r.id))
      const allUsers = [w.owner, w.reader, w.agent.id, w.gone.id, w.elsewhere.id, w.stranger, stranger2, disabledHuman]
      const allMemberIds = (await tx.select({ id: schema.projectMembers.userId }).from(schema.projectMembers).where(eq(schema.projectMembers.projectId, w.id))).map((r) => r.id)
      const allRoles = [
        ...(await tx.select({ id: schema.projectRoles.id }).from(schema.projectRoles).where(eq(schema.projectRoles.projectId, w.id))).map((r) => r.id),
        ...Object.values(w.other.roles),
      ]
      const everyUser = [...new Set([...allUsers, ...allMemberIds])]
      expect(listedUsers.size).toBeGreaterThan(2)
      expect(listedRoles.has(archivedRole)).toBe(false)

      for (const id of everyUser) {
        const r = await askQuestion(tx, O(w), w.slug, w.card, { body: 'q', toUserId: id })
        if (listedUsers.has(id)) expect(r, `user ${id} is listed`).toMatchObject({ ok: true })
        else expect(r, `user ${id} is not listed`).toEqual({ ok: false, reason: 'bad-addressee' })
      }
      for (const id of allRoles) {
        const r = await askQuestion(tx, O(w), w.slug, w.card, { body: 'q', toRoleId: id })
        if (listedRoles.has(id)) expect(r, `role ${id} is listed`).toMatchObject({ ok: true })
        else expect(r, `role ${id} is not listed`).toEqual({ ok: false, reason: 'bad-addressee' })
      }
    })
  })

  it('takes two queries after the project is found, however many members and roles there are', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      let n = 0
      const watched = {
        select: ((...args: Parameters<typeof tx.select>) => {
          n += 1
          return tx.select(...args)
        }) as typeof tx.select,
      } as unknown as Tx
      await visibleProject(watched, w.owner, w.slug)
      const project = n
      n = 0
      await listAddressees(watched, { id: w.owner }, w.slug)
      const small = n
      for (let i = 0; i < 5; i++) await addMember(tx, w, `Member ${i}`, `m${i}-${uniq()}`)
      n = 0
      await listAddressees(watched, { id: w.owner }, w.slug)
      expect(n).toBe(small)
      expect(small - project).toBe(2)
    })
  })
})
