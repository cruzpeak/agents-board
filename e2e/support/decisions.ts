import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// Reads and two writes with plain SQL on the local stack, for the browser tests of the Decisions (e2e/decisions.spec.ts): a test checks
// what the database holds after each step, so the page cannot agree with itself by accident.

function connect() {
  assertLocalStack()
  return postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
}

export type DecisionRow = {
  number: number
  blocking: boolean
  /** The context; null once its text was removed. */
  context: string | null
  /** The handle's role key the Decision is addressed to. */
  role: string | null
  closedHow: string | null
  /** The position of the option picked. */
  pickedPosition: number | null
  removed: boolean
  options: { position: number; label: string | null; tradeOff: string | null; recommended: boolean }[]
}

/** The Decisions of a card, in number order, with their options. */
export async function decisionRows(slug: string, cardNumber: number): Promise<DecisionRow[]> {
  const sql = connect()
  try {
    return await sql<DecisionRow[]>`
      select e.number, e.blocking, e.body as context, r.key as role, e.closed_how as "closedHow",
             (select o.position from public.card_decision_options o where o.id = e.closed_option_id) as "pickedPosition",
             e.removed_at is not null as removed,
             coalesce((
               select json_agg(json_build_object('position', o.position, 'label', o.label, 'tradeOff', o.trade_off, 'recommended', o.recommended) order by o.position)
               from public.card_decision_options o where o.entry_id = e.id), '[]'::json) as options
      from public.card_entries e
      join public.cards c on c.id = e.card_id
      join public.projects p on p.id = c.project_id
      left join public.project_roles r on r.id = e.addressed_role_id
      where p.slug = ${slug} and c.number = ${cardNumber} and e.kind = 'decision'
      order by e.number`
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Archives or restores a card behind the page's back (it writes no event entry: only the card's own column). */
export async function setCardArchived(slug: string, cardNumber: number, archived: boolean): Promise<void> {
  const sql = connect()
  try {
    await sql`
      update public.cards set archived_at = ${archived ? sql`now()` : null}
      where number = ${cardNumber} and project_id = (select id from public.projects where slug = ${slug})`
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * Withdraws every Decision still open in the given projects, so a test leaves nothing in the owner's inbox or header count (the inbox
 * shows 200 at most, oldest first). A closing is the one update an entry accepts, so this is the same row a Withdraw writes.
 */
export async function withdrawOpenDecisions(slugs: string[]): Promise<void> {
  if (slugs.length === 0) return
  const sql = connect()
  try {
    await sql`
      update public.card_entries e set closed_at = now(), closed_by_user_id = (select id from public.users where is_owner), closed_how = 'withdrawn'
      from public.projects p
      where p.id = e.project_id and p.slug in ${sql(slugs)} and e.kind = 'decision' and e.closed_at is null and e.removed_at is null`
  } finally {
    await sql.end({ timeout: 5 })
  }
}

export type SeedDecision = {
  context: string
  /** Label and trade-off of each option, in order. */
  options: [string, string][]
  /** The position, from 1, of the recommended option. */
  recommended: number
  blocking?: boolean
  /** How it ended: a position picked, or withdrawn; open when left out. */
  closed?: { picked: number } | 'withdrawn'
}

/**
 * Writes a Decision on a card with its options, in one transaction, as the owner: the entry takes the card's next number, the options
 * come with it (the shape triggers check them at commit) and a closed one is closed by a second transaction (the shape triggers check at commit that the Decision is still open and new).
 * No audit row is written (a test that needs the real write path asks through the screen). Returns the entry's number.
 */
export async function seedDecision(slug: string, cardNumber: number, d: SeedDecision): Promise<number> {
  const sql = connect()
  try {
    const number = await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${cardNumber} for update of c`
      if (!card) throw new Error(`no card ${cardNumber} in ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      const [role] = await tx<{ id: string }[]>`select id from public.project_roles where project_id = ${card.projectId} and key = 'approver'`
      const [counter] = await tx<{ n: number }[]>`update public.cards set last_entry_number = last_entry_number + 1 where id = ${card.id} returning last_entry_number as n`
      const [entry] = await tx<{ id: string }[]>`
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id)
        values (${card.projectId}, ${card.id}, ${counter!.n}, 'decision', ${owner!.id}, ${d.context}, ${d.blocking ?? false}, ${role!.id}) returning id`
      for (const [i, [label, tradeOff]] of d.options.entries()) {
        await tx`
          insert into public.card_decision_options (project_id, card_id, entry_id, position, label, trade_off, recommended)
          values (${card.projectId}, ${card.id}, ${entry!.id}, ${i + 1}, ${label}, ${tradeOff}, ${i + 1 === d.recommended})`
      }
      return counter!.n
    })
    // The closing is a second transaction: the shape triggers check at commit that the Decision is still open and new.
    if (d.closed === 'withdrawn') {
      await sql`
        update public.card_entries e set closed_at = now(), closed_by_user_id = (select id from public.users where is_owner), closed_how = 'withdrawn'
        where e.project_id = (select id from public.projects where slug = ${slug}) and e.card_id = (select c.id from public.cards c where c.project_id = e.project_id and c.number = ${cardNumber}) and e.number = ${number}`
    } else if (d.closed) {
      await sql`
        update public.card_entries e set closed_at = now(), closed_by_user_id = (select id from public.users where is_owner), closed_how = 'picked',
          closed_option_id = (select o.id from public.card_decision_options o where o.entry_id = e.id and o.position = ${d.closed.picked})
        where e.project_id = (select id from public.projects where slug = ${slug}) and e.card_id = (select c.id from public.cards c where c.project_id = e.project_id and c.number = ${cardNumber}) and e.number = ${number}`
    }
    return number
  } finally {
    await sql.end({ timeout: 5 })
  }
}
