import { and, asc, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from '@/lib/db/schema'
import { createCard } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { sql, uniq } from './helpers'

// Fixtures shared by the thread data tests (threads-data, threads-events, threads-removal). Every test builds its world inside a
// transaction that is rolled back, so a run leaves nothing behind.

export const db = drizzle(sql, { schema })
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
class Rollback extends Error {}

export async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      await fn(tx)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

export async function person(tx: Tx, opts: { owner?: boolean } = {}): Promise<string> {
  if (opts.owner) await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`}) returning id`)
  const [row] = await tx
    .insert(schema.users)
    .values({ kind: 'human', authUserId: rows[0]!.id, displayName: 'Test person', handle: `h${uniq()}`, isOwner: opts.owner ?? false })
    .returning({ id: schema.users.id })
  return row!.id
}

export async function agentMember(tx: Tx, projectId: string, handle: string, opts: { disabled?: boolean } = {}): Promise<string> {
  const [u] = await tx
    .insert(schema.users)
    .values({ kind: 'agent', displayName: `Agent ${handle}`, handle, agentKind: 'grok', disabledAt: opts.disabled ? new Date() : null })
    .returning({ id: schema.users.id })
  await tx.insert(schema.projectMembers).values({ projectId, userId: u!.id })
  return u!.id
}

export type World = {
  owner: string
  id: string
  slug: string
  /** Role key -> id, of the main project. */
  roles: Record<string, string>
  /** A member of the main project, not the owner. */
  reader: string
  /** A person who can see nothing: not the owner and not a member. */
  stranger: string
  /** An enabled agent member: handle `grok-qa`. */
  agent: { id: string; handle: string }
  /** A disabled agent member. */
  gone: { id: string; handle: string }
  /** An agent that belongs to the OTHER project only. */
  elsewhere: { id: string; handle: string }
  other: { id: string; slug: string; roles: Record<string, string> }
  /** Number of the card made in the main project. */
  card: number
}

async function rolesOf(tx: Tx, projectId: string): Promise<Record<string, string>> {
  const rows = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, projectId))
  return Object.fromEntries(rows.map((r) => [r.key, r.id]))
}

export async function world(tx: Tx): Promise<World> {
  const owner = await person(tx, { owner: true })
  const make = async (name: string) => {
    const slug = `p${uniq()}`
    const r = await createProject(tx, { id: owner }, { name, slug, description: '' })
    if (!r.ok) throw new Error('could not create project')
    return { id: r.value.id, slug }
  }
  const main = await make('Shop')
  const other = await make('Other')
  const reader = await person(tx)
  await tx.insert(schema.projectMembers).values({ projectId: main.id, userId: reader })
  const stranger = await person(tx)
  const handle = (base: string) => `${base}-${uniq()}`
  const agent = { handle: 'grok-qa', id: '' }
  agent.handle = handle('grok-qa')
  agent.id = await agentMember(tx, main.id, agent.handle)
  const gone = { handle: handle('gone'), id: '' }
  gone.id = await agentMember(tx, main.id, gone.handle, { disabled: true })
  const elsewhere = { handle: handle('away'), id: '' }
  elsewhere.id = await agentMember(tx, other.id, elsewhere.handle)
  const made = await createCard(tx, { id: owner }, main.slug, { title: 'A card', type: 'feature' })
  if (!made.ok) throw new Error('could not create card')
  return {
    owner,
    ...main,
    roles: await rolesOf(tx, main.id),
    reader,
    stranger,
    agent,
    gone,
    elsewhere,
    other: { ...other, roles: await rolesOf(tx, other.id) },
    card: made.value.number,
  }
}

export const O = (w: World) => ({ id: w.owner })

export async function cardRow(tx: Tx, w: World, number = w.card) {
  const [c] = await tx.select().from(schema.cards).where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.number, number)))
  return c!
}

/** The card's entries in number order. */
export async function entriesOf(tx: Tx, w: World, number = w.card) {
  const c = await cardRow(tx, w, number)
  return tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.cardId, c.id)).orderBy(asc(schema.cardEntries.number))
}

export async function tagsOf(tx: Tx, entryId: string) {
  return tx.select().from(schema.cardEntryTags).where(eq(schema.cardEntryTags.entryId, entryId))
}

/** The audit rows of an action, in the order they were written. Inside one transaction `created_at` is the same for all, so the entry number orders them. */
export async function auditRows(tx: Tx, w: World, action: string) {
  const rows = await tx
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.projectId, w.id), eq(schema.auditLog.action, action)))
  const key = (r: (typeof rows)[number]) => Number((r.details as { entry?: number; version?: number; question?: number }).entry ?? (r.details as { version?: number }).version ?? (r.details as { question?: number }).question ?? 0)
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || key(a) - key(b))
}

/** What a refused or empty write must leave alone: the card's entries, counter and version, the tags and the project's audit rows. */
export async function counts(tx: Tx, w: World, number = w.card) {
  const c = await cardRow(tx, w, number)
  const [e] = await tx.execute<{ entries: number; tags: number; audits: number; closed: number; removed: number }>(dsql`
    select (select count(*)::int from public.card_entries where card_id = ${c.id}) as entries,
           (select count(*)::int from public.card_entry_tags t join public.card_entries e on e.id = t.entry_id where e.card_id = ${c.id}) as tags,
           (select count(*)::int from public.audit_log where project_id = ${w.id}) as audits,
           (select count(*)::int from public.card_entries where card_id = ${c.id} and closed_at is not null) as closed,
           (select count(*)::int from public.card_entries where card_id = ${c.id} and removed_at is not null) as removed`)
  return { ...e!, counter: c.lastEntryNumber, version: c.version }
}
