import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// Reads (and one write: disabling a member) with plain SQL on the local stack, for the browser tests of the thread's writing box.
// A test checks what the database holds after each step, so the page cannot agree with itself by accident.

function connect() {
  assertLocalStack()
  return postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
}

export type EntryRow = {
  number: number
  kind: string
  body: string | null
  blocking: boolean
  closedHow: string | null
  /** The number of the answer that closed the question. */
  closedAnswer: number | null
  removed: boolean
  /** The handle of the member, or the key of the role, the question is for. */
  to: string | null
  /** The handles and role keys stored as tags. */
  tags: string[]
}

/** The entries of a card, in number order. */
export async function entryRows(slug: string, cardNumber: number): Promise<EntryRow[]> {
  const sql = connect()
  try {
    return await sql<EntryRow[]>`
      select e.number, e.kind, e.body, e.blocking, e.closed_how as "closedHow",
             (select a.number from public.card_entries a where a.id = e.closed_answer_entry_id) as "closedAnswer",
             e.removed_at is not null as removed,
             coalesce(u.handle, r.key) as "to",
             coalesce((
               select array_agg(coalesce(tu.handle, tr.key) order by coalesce(tu.handle, tr.key))
               from public.card_entry_tags t
               left join public.users tu on tu.id = t.tagged_user_id
               left join public.project_roles tr on tr.id = t.tagged_role_id
               where t.entry_id = e.id), '{}') as tags
      from public.card_entries e
      join public.cards c on c.id = e.card_id
      join public.projects p on p.id = c.project_id
      left join public.users u on u.id = e.addressed_user_id
      left join public.project_roles r on r.id = e.addressed_role_id
      where p.slug = ${slug} and c.number = ${cardNumber}
      order by e.number`
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** The names of a project's roles that are not archived, by position: what the "Question for" list must show first. */
export async function roleNames(slug: string): Promise<string[]> {
  const sql = connect()
  try {
    const rows = await sql<{ name: string }[]>`
      select r.name from public.project_roles r join public.projects p on p.id = r.project_id
      where p.slug = ${slug} and r.archived_at is null order by r.position, r.key`
    return rows.map((r) => r.name)
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Disables a user, as the members screen would: they stay a member and leave the list of addressees. */
export async function disableUser(handle: string): Promise<void> {
  const sql = connect()
  try {
    await sql`update public.users set disabled_at = now() where handle = ${handle}`
  } finally {
    await sql.end({ timeout: 5 })
  }
}
