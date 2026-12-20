import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'
import { insertStageChange } from './stage-change.ts'

// Seeders for the card actions spec (e2e/card-actions.spec.ts): plain SQL on the local stack, behind the same local-only
// guard as the other seeders in this folder. No audit rows are written; every stage change they write has its handoff entry.

const connect = () => postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })

/**
 * Gives or takes away the Approver role of the test owner in a project. A project made through the screen gives its creator
 * the role, so a test that needs a writer who may not approve takes it away. The membership stays.
 */
export async function setOwnerApprover(slug: string, enabled: boolean): Promise<void> {
  assertLocalStack()
  const sql = connect()
  try {
    const [project] = await sql<{ id: string }[]>`select id from public.projects where slug = ${slug}`
    const [owner] = await sql<{ id: string }[]>`select id from public.users where is_owner`
    if (!project || !owner) throw new Error(`no project ${slug} or no owner`)
    const [member] = await sql<{ id: string }[]>`select id from public.project_members where project_id = ${project.id} and user_id = ${owner.id}`
    const [role] = await sql<{ id: string }[]>`select id from public.project_roles where project_id = ${project.id} and key = 'approver'`
    if (!member || !role) throw new Error(`the owner is not a member of ${slug}, or it has no approver role`)
    if (enabled) {
      await sql`
        insert into public.project_member_roles (member_id, role_id, project_id) values (${member.id}, ${role.id}, ${project.id})
        on conflict do nothing`
    } else {
      await sql`delete from public.project_member_roles where member_id = ${member.id} and role_id = ${role.id}`
    }
  } finally {
    await sql.end({ timeout: 5 })
  }
}

export type SeedChange = {
  kind: 'create' | 'move' | 'approve' | 'send_back' | 'edit_return'
  /** A stage key; null for a create. */
  from: string | null
  to: string
  note?: string
  verified?: string
  notVerified?: string
  changesMade?: string
  nextStep?: string
}

/**
 * Writes stage-change rows for a card, oldest first, as the owner, each with its handoff entry: for a page that needs a long
 * thread (eight rows, a long note, 105 entries) without making the moves one by one. Versions follow the card's last history row, or start at 1. Times follow the card's latest entry, so they always grow with the entry numbers.
 */
export async function seedHistory(slug: string, number: number, rows: SeedChange[]): Promise<void> {
  assertLocalStack()
  const sql = connect()
  try {
    await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${number}`
      if (!card) throw new Error(`no card ${number} in ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      const stages = await tx<{ id: string; key: string }[]>`select id, key from public.project_stages where project_id = ${card.projectId}`
      const idOf = (key: string) => {
        const stage = stages.find((s) => s.key === key)
        if (!stage) throw new Error(`no stage ${key}`)
        return stage.id
      }
      const [last] = await tx<{ v: number }[]>`select coalesce(max(card_version), 0)::int as v from public.card_stage_changes where card_id = ${card.id}`
      let version = last!.v
      // On a card that already has entries the seeded rows come after the latest of them, so their times grow with their numbers.
      const [latest] = await tx<{ at: Date | null }[]>`select max(created_at) as at from public.card_entries where card_id = ${card.id}`
      const after = latest?.at ?? null
      for (const [i, row] of rows.entries()) {
        version += 1
        // A new card: five minutes apart, the last one now. A card with entries: one second apart, after its latest entry. Either way the order by time is the order given.
        const at = after ? new Date(after.getTime() + (i + 1) * 1000) : new Date(Date.now() - (rows.length - 1 - i) * 5 * 60_000)
        await insertStageChange(tx, {
          cardId: card.id,
          projectId: card.projectId,
          fromStageId: row.from === null ? null : idOf(row.from),
          toStageId: idOf(row.to),
          actorId: owner!.id,
          kind: row.kind,
          note: row.note,
          verified: row.verified,
          notVerified: row.notVerified,
          changesMade: row.changesMade,
          nextStep: row.nextStep,
          cardVersion: version,
          createdAt: at,
        })
      }
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

export type CardRow = {
  stage: string
  version: number
  blocked: boolean
  archived: boolean
  approved: boolean
  branch: string | null
  prUrl: string | null
  stagingUrl: string | null
  commitSha: string | null
}

/** A card as the database holds it, for tests that check a write really happened (or really did not). */
export async function cardRow(slug: string, number: number): Promise<CardRow> {
  assertLocalStack()
  const sql = connect()
  try {
    const [row] = await sql<CardRow[]>`
      select s.key as stage, c.version, c.blocked_reason is not null as blocked, c.archived_at is not null as archived,
        c.approved_by_user_id is not null as approved, c.branch, c.pr_url as "prUrl", c.staging_url as "stagingUrl", c.commit_sha as "commitSha"
      from public.cards c join public.projects p on p.id = c.project_id
      join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
      where p.slug = ${slug} and c.number = ${number}`
    if (!row) throw new Error(`no card ${number} in ${slug}`)
    return row
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** The number of stage-change rows of a card, and the kinds in order, read straight from the database. */
export async function historyKinds(slug: string, number: number): Promise<string[]> {
  assertLocalStack()
  const sql = connect()
  try {
    const rows = await sql<{ kind: string }[]>`
      select h.kind from public.card_stage_changes h join public.cards c on c.id = h.card_id join public.projects p on p.id = c.project_id
      where p.slug = ${slug} and c.number = ${number} order by h.created_at, h.card_version`
    return rows.map((r) => r.kind)
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * Changes what a card says behind a page's back (it writes no stage change, so no handoff entry: it is not a move), as another tab or an agent would: the pull request link and/or the text of a
 * criterion, bumping the card's version as a real write does. Plain SQL on the local stack. Returns the new version.
 */
export async function changeContentElsewhere(
  slug: string,
  number: number,
  change: { prUrl?: string; branch?: string; criterion?: { number: number; text: string } },
): Promise<number> {
  assertLocalStack()
  const sql = connect()
  try {
    return await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string }[]>`
        select c.id from public.cards c join public.projects p on p.id = c.project_id where p.slug = ${slug} and c.number = ${number}`
      if (!card) throw new Error(`no card ${number} in ${slug}`)
      if (change.criterion) {
        await tx`update public.card_acceptance_criteria set text = ${change.criterion.text} where card_id = ${card.id} and number = ${change.criterion.number}`
      }
      const [row] = await tx<{ version: number }[]>`
        update public.cards set
          pr_url = coalesce(${change.prUrl ?? null}::text, pr_url),
          branch = coalesce(${change.branch ?? null}::text, branch),
          version = version + 1
        where id = ${card.id} returning version`
      return row!.version
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** The texts of a card's criteria by number, read straight from the database. */
export async function criterionTexts(slug: string, number: number): Promise<Record<number, string>> {
  assertLocalStack()
  const sql = connect()
  try {
    const rows = await sql<{ number: number; text: string }[]>`
      select a.number, a.text from public.card_acceptance_criteria a join public.cards c on c.id = a.card_id join public.projects p on p.id = c.project_id
      where p.slug = ${slug} and c.number = ${number} order by a.number`
    return Object.fromEntries(rows.map((r) => [r.number, r.text]))
  } finally {
    await sql.end({ timeout: 5 })
  }
}
