import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// A write that happens "behind the page's back" for e2e/live-pages.spec.ts, with plain SQL on the local stack behind the same local-only
// guard as the other seeders: a blocking question from the owner to an agent of the project (the card page's Waiting on names it). It
// writes the entry in the card's own numbering; it makes no item for anybody and no audit row.

/**
 * `count` open items of cause `answer` for the owner on one card, one second apart ending now (more than a page of the inbox), written by
 * the owner's own comments. Returns the items' ids, for `closeItems` (the test closes them by id, so nothing piles up in the owner's inbox).
 */
export async function seedOwnerItems(slug: string, cardNumber: number, count: number): Promise<string[]> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    return await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${cardNumber} for update of c`
      if (!card) throw new Error(`no card ${cardNumber} in ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      const rows = await tx<{ id: string }[]>`
        with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where id = ${card.id} returning id, last_entry_number as last),
        e as (
          insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
          select ${card.projectId}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${owner!.id}::uuid, 'Seeded answer ' || g from c, generate_series(1, ${count}::int) g
          returning id, card_id, number
        )
        insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
        select ${card.projectId}::uuid, ${owner!.id}::uuid, e.card_id, e.id, 'answer', now() - (e.number * interval '1 second') from e
        returning id`
      return rows.map((r) => r.id)
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Asks a blocking question on a card, addressed to the agent with this handle (a member of the project). Returns the entry's number. */
export async function askAgentBlocking(slug: string, cardNumber: number, handle: string): Promise<number> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    return await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${cardNumber} for update of c`
      if (!card) throw new Error(`no card ${cardNumber} in ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      const [agent] = await tx<{ id: string }[]>`select id from public.users where handle = ${handle} and kind = 'agent'`
      if (!agent) throw new Error(`no agent ${handle}`)
      const [counter] = await tx<{ n: number }[]>`update public.cards set last_entry_number = last_entry_number + 1 where id = ${card.id} returning last_entry_number as n`
      await tx`
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_user_id)
        values (${card.projectId}, ${card.id}, ${counter!.n}, 'question', ${owner!.id}, 'Are you there?', true, ${agent.id})`
      return counter!.n
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}
