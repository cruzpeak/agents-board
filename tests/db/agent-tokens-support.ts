import { eq, sql as dsql } from 'drizzle-orm'
import { createAgentToken } from '@/lib/agent-tokens/data'
import * as schema from '@/lib/db/schema'
import type { Tx } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { uniq } from './helpers'

// Fixtures for the agent-token database tests. Every function takes a Drizzle transaction (a test's, rolled back at the
// end, or one on a throwaway database). Tokens are throwaway values made by the code under test, never printed.

export async function person(tx: Tx, opts: { owner?: boolean } = {}): Promise<string> {
  if (opts.owner) await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`})
    returning id`)
  const [row] = await tx
    .insert(schema.users)
    .values({ kind: 'human', authUserId: rows[0]!.id, displayName: 'Test person', handle: `h${uniq()}`, isOwner: opts.owner ?? false })
    .returning({ id: schema.users.id })
  return row!.id
}

export type Board = { owner: string; id: string; slug: string; roles: Record<string, string>; ownerMemberId: string }

/** A project with the default roles, made by a new owner (who becomes the only owner of the database for the test). */
export async function board(tx: Tx, owner?: string): Promise<Board> {
  const ownerId = owner ?? (await person(tx, { owner: true }))
  const slug = `p${uniq()}`
  const r = await createProject(tx, { id: ownerId }, { name: 'Shop', slug, description: '' })
  if (!r.ok) throw new Error(`could not create fixture: ${r.reason}`)
  const roles = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, r.value.id))
  const [m] = await tx.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, r.value.id))
  return { owner: ownerId, id: r.value.id, slug, roles: Object.fromEntries(roles.map((x) => [x.key, x.id])), ownerMemberId: m!.id }
}

export async function addBot(tx: Tx, b: Board, handle = `bot${uniq()}`, roleKeys: string[] = ['developer']) {
  const r = await addAgent(tx, { id: b.owner }, b.slug, {
    displayName: 'Grok Bot',
    handle,
    agentKind: 'grok',
    roleIds: roleKeys.map((k) => b.roles[k]!),
  })
  if (!r.ok) throw new Error(`could not add agent: ${r.reason}`)
  return r.value
}

/** A created token (secret included), made through the owner's function. Throws when the call was refused. */
export async function mint(tx: Tx, b: Board, memberId: string, label = 'bot box') {
  const r = await createAgentToken(tx, { id: b.owner }, b.slug, memberId, { label })
  if (!r.ok) throw new Error(`could not create token: ${r.reason}`)
  return r.value
}
