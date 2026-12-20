import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// Items for a person's inbox and holds on a card, written with plain SQL on the local stack, behind the same local-only guard as the
// other seeders here (e2e/decisions.spec.ts, e2e/live.spec.ts), for the browser tests of the owner's inbox (e2e/inbox.spec.ts). An
// agent's write makes an entry and, in the same transaction, an item for each person it tells; so does the seeder. No audit row is written (a
// test that needs the real write path asks through the screen). The agent is one fixed user, found by its handle and reused by every run,
// so nothing piles up in `users`; only its membership is new, in the project the test made. Every test closes what it seeded in the
// owner's inbox BY ID (`closeItems`), so the owner's inbox and header count do not fill up across runs: a person made for a test takes
// their items with them when their membership is removed (the cascade of `notifications_member_fkey`).

const connect = () => postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })

/** The one agent that writes the seeded entries. */
export const INBOX_AGENT_HANDLE = 'inboxe2eagent'
export const INBOX_AGENT_NAME = 'Inbox Test Bot'

export type SeededItem = {
  /** The item's id, for `closeItems`. */
  id: string
  /** The entry's number on its card. */
  entry: number
  card: number
}

export type SeedItem = {
  /** Whose inbox: the owner (default) or a user's handle (a person made by `createPerson`). */
  for?: { handle: string }
  /** `withdrawn`: the recipient's own question (no role), withdrawn by the agent author (the entry is closed by it). */
  cause: 'question' | 'tag' | 'answer' | 'withdrawn'
  /** A question's addressee role key (default `approver`) and whether it blocks. */
  role?: string
  blocking?: boolean
  /** The card's title is not set here: the card is the test's. */
  /** An ISO time with microseconds for the item's `created_at` (default now), so the order is known. */
  at?: string
  /** The author's display name; default `INBOX_AGENT_NAME`. */
  authorName?: string
}

async function agentIn(tx: postgres.TransactionSql, projectId: string, displayName: string): Promise<string> {
  const [found] = await tx<{ id: string }[]>`select id from public.users where handle = ${INBOX_AGENT_HANDLE}`
  const id =
    found?.id ??
    (await tx<{ id: string }[]>`insert into public.users (kind, display_name, handle, agent_kind) values ('agent', ${displayName}, ${INBOX_AGENT_HANDLE}, 'grok') returning id`)[0]!.id
  await tx`update public.users set display_name = ${displayName} where id = ${id}`
  await tx`insert into public.project_members (project_id, user_id) values (${projectId}, ${id}) on conflict do nothing`
  return id
}

async function recipient(tx: postgres.TransactionSql, who: SeedItem['for']): Promise<string> {
  const rows = who
    ? await tx<{ id: string }[]>`select id from public.users where handle = ${who.handle}`
    : await tx<{ id: string }[]>`select id from public.users where is_owner`
  if (!rows[0]) throw new Error('no such recipient')
  return rows[0].id
}

/** One entry by the agent on card `card` of project `slug` and the item it makes for its recipient, in one transaction. */
export async function seedItem(slug: string, card: number, item: SeedItem): Promise<SeededItem> {
  assertLocalStack()
  const sql = connect()
  try {
    return await sql.begin(async (tx) => {
      const [c] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${card} for update of c`
      if (!c) throw new Error(`no card ${card} in ${slug}`)
      const author = await agentIn(tx, c.projectId, item.authorName ?? INBOX_AGENT_NAME)
      const userId = await recipient(tx, item.for)
      const [counter] = await tx<{ n: number }[]>`update public.cards set last_entry_number = last_entry_number + 1 where id = ${c.id} returning last_entry_number as n`
      const question = item.cause === 'question' || item.cause === 'withdrawn'
      const [role] = question
        ? await tx<{ id: string }[]>`select id from public.project_roles where project_id = ${c.projectId} and key = ${item.role ?? 'approver'}`
        : [undefined]
      if (question && !role) throw new Error('no such role')
      const [entry] = await tx<{ id: string }[]>`
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id)
        values (${c.projectId}, ${c.id}, ${counter!.n}, ${question ? 'question' : 'comment'}, ${author}, ${`Seeded ${item.cause} ${counter!.n}`}, ${question && (item.blocking ?? false)}, ${role?.id ?? null})
        returning id`
      if (item.cause === 'withdrawn') {
        await tx`update public.card_entries set closed_at = now(), closed_by_user_id = ${author}, closed_how = 'withdrawn' where id = ${entry!.id}`
      }
      const [note] = await tx<{ id: string }[]>`
        insert into public.notifications (project_id, user_id, card_id, entry_id, cause, via_role_id, created_at)
        values (${c.projectId}, ${userId}, ${c.id}, ${entry!.id}, ${item.cause}, ${item.cause === 'question' ? (role?.id ?? null) : null}, ${item.at ?? tx`now()`})
        returning id`
      return { id: note!.id, entry: counter!.n, card }
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * `count` items of cause `answer` for a person (the owner when none is named) on one card, one second apart ending now, in one statement:
 * for the paging test. Returns nothing: a person made for the test takes them away when removed.
 */
export async function seedManyItems(slug: string, card: number, count: number, who?: { handle: string }): Promise<void> {
  assertLocalStack()
  const sql = connect()
  try {
    await sql.begin(async (tx) => {
      const [c] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${card} for update of c`
      if (!c) throw new Error(`no card ${card} in ${slug}`)
      const author = await agentIn(tx, c.projectId, INBOX_AGENT_NAME)
      const userId = await recipient(tx, who)
      await tx`
        with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where id = ${c.id} returning id, last_entry_number as last),
        e as (
          insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
          select ${c.projectId}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${author}::uuid, 'Seeded answer ' || g from c, generate_series(1, ${count}::int) g
          returning id, card_id, number
        )
        insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
        select ${c.projectId}::uuid, ${userId}::uuid, e.card_id, e.id, 'answer', now() - (e.number * interval '1 second') from e`
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** `count` open blocking questions to the Approver role on a card, by the agent, with no item for anybody (a card held by many). Returns their numbers. */
export async function seedHolds(slug: string, card: number, count: number): Promise<number[]> {
  assertLocalStack()
  const sql = connect()
  try {
    return await sql.begin(async (tx) => {
      const [c] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${card} for update of c`
      if (!c) throw new Error(`no card ${card} in ${slug}`)
      const author = await agentIn(tx, c.projectId, INBOX_AGENT_NAME)
      const [role] = await tx<{ id: string }[]>`select id from public.project_roles where project_id = ${c.projectId} and key = 'approver'`
      const rows = await tx<{ number: number }[]>`
        with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where id = ${c.id} returning id, last_entry_number as last)
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id)
        select ${c.projectId}::uuid, c.id, c.last - ${count}::int + g, 'question', ${author}::uuid, 'Seeded hold ' || g, true, ${role!.id}::uuid from c, generate_series(1, ${count}::int) g
        returning number`
      return rows.map((r) => r.number).sort((a, b) => a - b)
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Makes a person (made by `createPerson`) a member of one more project, with the Developer role. They take the membership away with them when removed. */
export async function addDeveloper(slug: string, handle: string): Promise<void> {
  assertLocalStack()
  const sql = connect()
  try {
    await sql.begin(async (tx) => {
      const [project] = await tx<{ id: string }[]>`select id from public.projects where slug = ${slug}`
      const [user] = await tx<{ id: string }[]>`select id from public.users where handle = ${handle}`
      const [role] = await tx<{ id: string }[]>`select id from public.project_roles where project_id = ${project!.id} and key = 'developer'`
      const [member] = await tx<{ id: string }[]>`insert into public.project_members (project_id, user_id) values (${project!.id}, ${user!.id}) returning id`
      await tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${member!.id}, ${role!.id}, ${project!.id})`
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** The state of one seeded item, read from the database: null when open, else how it closed (`dismissed`, `acted`, `obsolete`). */
export async function itemClosedHow(id: string): Promise<string | null> {
  assertLocalStack()
  const sql = connect()
  try {
    const [row] = await sql<{ closedHow: string | null }[]>`select closed_how as "closedHow" from public.notifications where id = ${id}`
    if (!row) throw new Error('no such item')
    return row.closedHow
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * Closes the owner's items the test seeded, by id, as a dismissal would (one that is closed already is left alone). A test calls it in
 * `afterEach` with every id it was given, whatever happened in the test.
 */
export async function closeItems(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  assertLocalStack()
  const sql = connect()
  try {
    await sql`update public.notifications set closed_at = now(), closed_how = 'dismissed' where id in ${sql(ids)} and closed_at is null`
  } finally {
    await sql.end({ timeout: 5 })
  }
}
