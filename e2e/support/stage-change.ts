import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// What the seeders in this folder write for a stage change, so a seeded card has the same rows a real move would leave: the
// `card_stage_changes` row and the handoff entry of the card's thread (`recordStageChange` in lib/cards/entries.ts, in plain SQL).

type Tx = postgres.TransactionSql

export type StageChangeInput = {
  cardId: string
  projectId: string
  /** Null only for a create. */
  fromStageId: string | null
  toStageId: string
  actorId: string
  kind: 'create' | 'move' | 'approve' | 'send_back' | 'edit_return'
  note?: string | null
  verified?: string | null
  notVerified?: string | null
  changesMade?: string | null
  nextStep?: string | null
  cardVersion: number
  /** When it happened; now by default. Both rows get it. */
  createdAt?: Date
}

/**
 * Inserts a stage change and its handoff entry in the caller's transaction, as `recordStageChange` does: the roles are copied from
 * the acting role of each stage, the entry takes the card's next number (`last_entry_number + 1`) and the stage change's time.
 * Returns the number of the entry.
 */
export async function insertStageChange(tx: Tx, c: StageChangeInput): Promise<number> {
  const at = c.createdAt ?? new Date()
  const [change] = await tx<{ id: string }[]>`
    insert into public.card_stage_changes
      (card_id, project_id, from_stage_id, to_stage_id, from_role_id, to_role_id, actor_user_id, kind, note, verified, not_verified, changes_made, next_step, card_version, created_at)
    values (
      ${c.cardId}, ${c.projectId}, ${c.fromStageId}, ${c.toStageId},
      (select acting_role_id from public.project_stages where id = ${c.fromStageId}),
      (select acting_role_id from public.project_stages where id = ${c.toStageId}),
      ${c.actorId}, ${c.kind}, ${c.note ?? null}, ${c.verified ?? null}, ${c.notVerified ?? null}, ${c.changesMade ?? null}, ${c.nextStep ?? null},
      ${c.cardVersion}, ${at})
    returning id`
  const [counter] = await tx<{ n: number }[]>`
    update public.cards set last_entry_number = last_entry_number + 1 where id = ${c.cardId} returning last_entry_number as n`
  await tx`
    insert into public.card_entries (project_id, card_id, number, kind, author_user_id, stage_change_id, created_at)
    values (${c.projectId}, ${c.cardId}, ${counter!.n}, 'handoff', ${c.actorId}, ${change!.id}, ${at})`
  return counter!.n
}

/**
 * How many stage changes of a project have no handoff entry: 0 for everything the seeders here and the app write. The shared local
 * database still holds gap rows from earlier runs, so a test counts the gaps of its own project only.
 */
export async function gapRows(slug: string): Promise<number> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n
      from public.card_stage_changes h join public.projects p on p.id = h.project_id
      where p.slug = ${slug} and not exists (select 1 from public.card_entries e where e.stage_change_id = h.id)`
    return row!.n
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * Removes the text of one entry of a card's thread the way the owner's removal does (the thread's own writer is T6b): sets
 * `removed_at` and `removed_by_user_id` on the entry and clears the five texts of its stage change. For a test that needs the
 * "Text removed by" line before the screen can make it. Plain SQL on the local stack.
 */
export async function removeHandoffText(slug: string, cardNumber: number, entryNumber: number): Promise<void> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql.begin(async (tx) => {
      const [entry] = await tx<{ id: string; stageChangeId: string | null }[]>`
        select e.id, e.stage_change_id as "stageChangeId"
        from public.card_entries e join public.cards c on c.id = e.card_id join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${cardNumber} and e.number = ${entryNumber}`
      if (!entry?.stageChangeId) throw new Error(`no handoff entry m${entryNumber} on card ${cardNumber} of ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      await tx`update public.card_stage_changes set note = null, verified = null, not_verified = null, changes_made = null, next_step = null where id = ${entry.stageChangeId}`
      await tx`update public.card_entries set removed_at = now(), removed_by_user_id = ${owner!.id} where id = ${entry.id}`
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

export type StageChangeRow = { kind: string; note: string | null; verified: string | null; notVerified: string | null; changesMade: string | null; nextStep: string | null }

/** A card's stage changes (oldest first) and how many handoff entries it has, read straight from the database. */
export async function stageChangesOf(slug: string, cardNumber: number): Promise<{ changes: StageChangeRow[]; handoffEntries: number }> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const changes = await sql<StageChangeRow[]>`
      select h.kind, h.note, h.verified, h.not_verified as "notVerified", h.changes_made as "changesMade", h.next_step as "nextStep"
      from public.card_stage_changes h join public.cards c on c.id = h.card_id join public.projects p on p.id = c.project_id
      where p.slug = ${slug} and c.number = ${cardNumber} order by h.card_version, h.created_at`
    const [count] = await sql<{ n: number }[]>`
      select count(*)::int as n
      from public.card_entries e join public.cards c on c.id = e.card_id join public.projects p on p.id = c.project_id
      where p.slug = ${slug} and c.number = ${cardNumber} and e.kind = 'handoff'`
    return { changes, handoffEntries: count!.n }
  } finally {
    await sql.end({ timeout: 5 })
  }
}
