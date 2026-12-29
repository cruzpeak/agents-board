import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { countInboxAll, inboxStamp } from '@/lib/notifications/data'
import { createProject } from '@/lib/projects/data'
import { countDecisionsToPick, decisionsStamp, projectStamp } from '@/lib/threads/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The cost of the stamps at size (task A9b; the A9 security review, requirement 3), in a throwaway database with fresh statistics (`analyze`),
// hidden rows mixed in: the board's stamp with 3,000 cards and 100,000 entries in one project (and a second large one), the Decisions stamp
// and count with 100,000 open Decisions across projects, the inbox stamp and count with 100,000 visible and 100,000, then 600,000, hidden
// items in front of the newest page. The assertions are on the SHAPE of each plan (no sequential scan of `card_entries` or `notifications`,
// the named index); the medians (20 runs each) and the rows read are written to the file named by A9B_MEASURES (when set) and to the log,
// for the docs. No assertion on time. Bulk rows are written with the triggers off (`session_replication_role = replica`): the shapes
// they would check (a Decision's options, a notification's writer) are not what is measured.

type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: PlanNode[] }
const walk = (n: PlanNode, out: PlanNode[] = []): PlanNode[] => {
  out.push(n)
  for (const c of n.Plans ?? []) walk(c, out)
  return out
}

let box: Throwaway
let sql: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let apr = ''
let agent = ''
const projects: Record<string, { id: string; slug: string }> = {}

const log = (line: string) => {
  console.log(`MEASURE ${line}`)
  if (process.env.A9B_MEASURES) appendFileSync(process.env.A9B_MEASURES, `${line}\n`)
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

/** Runs `run` with the driver's logger on and returns the statements (with their parameters) it sent. */
async function captured(run: () => Promise<unknown>): Promise<{ query: string; params: unknown[] }[]> {
  const out: { query: string; params: unknown[] }[] = []
  const session = (db as unknown as { session: { logger: unknown } }).session
  const original = session.logger
  session.logger = { logQuery: (query: string, params: unknown[]) => out.push({ query, params }) }
  try {
    await run()
  } finally {
    session.logger = original
  }
  return out
}

/** Plans each statement `run` sends (explain analyze), checks the shape, times 20 runs, reports. Returns the plan nodes. */
async function measure(label: string, run: () => Promise<unknown>, forbidSeqScanOn: string[], ceilingMs = 1000): Promise<PlanNode[]> {
  for (const table of ['cards', 'card_entries', 'notifications', 'project_members', 'project_member_roles']) await sql.unsafe(`analyze public.${table}`)
  await run() // warm the cache
  const statements = await captured(run)
  const all: PlanNode[] = []
  for (const s of statements) {
    const rows = await sql.unsafe<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>('explain (analyze, format json) ' + s.query, s.params as never[])
    all.push(...walk(rows[0]!['QUERY PLAN'][0]!.Plan))
  }
  const times: number[] = []
  for (let i = 0; i < 20; i += 1) {
    const t = performance.now()
    await run()
    times.push(performance.now() - t)
  }
  const scans = all.filter((n) => n['Relation Name'] || n['Index Name'])
  const read = scans.map((n) => `${n['Node Type']} ${n['Index Name'] ?? n['Relation Name']} rows=${n['Actual Rows'] * n['Actual Loops']}`)
  log(`${label}: median ${median(times).toFixed(1)} ms (min ${Math.min(...times).toFixed(1)}, max ${Math.max(...times).toFixed(1)}); ${read.join('; ')}`)
  // A generous ceiling, never a tight timing (machines vary): the numbers are for the docs, the plan's shape is the assertion.
  expect(median(times), `${label}: median over the ceiling`).toBeLessThan(ceilingMs)
  for (const table of forbidSeqScanOn) {
    expect(
      all.filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === table).map((n) => `${n['Relation Name']} rows=${n['Actual Rows']}`),
      `${label}: a sequential scan of ${table}`,
    ).toEqual([])
  }
  return all
}

async function bulkProject(p: { id: string }, cardCount: number, perCard: number, role: string) {
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`
    await tx`
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, last_entry_number, archived_at)
      select ${p.id}::uuid, g, 'Card ' || g, 'feature', (select id from public.project_stages where project_id = ${p.id}::uuid and key = 'backlog'), ${owner}::uuid, ${perCard}::int,
        case when g % 20 = 0 then now() else null end
      from generate_series(1, ${cardCount}::int) g`
    await tx`update public.projects set last_card_number = ${cardCount}::int where id = ${p.id}::uuid`
    // 60% comments; 10% open questions; 5% open blocking questions; 10% withdrawn questions; 5% removed comments (the rest comments).
    await tx`
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id, closed_at, closed_by_user_id, closed_how, removed_at, removed_by_user_id)
      select ${p.id}::uuid, c.id, e,
        case when e % 20 in (12, 13, 14, 15, 16) then 'question' else 'comment' end,
        ${agent}::uuid,
        case when e % 20 = 17 then null else 'bulk' end,
        e % 20 = 14,
        case when e % 20 in (12, 13, 14, 15, 16) then ${role}::uuid else null end,
        case when e % 20 in (15, 16) then now() else null end,
        case when e % 20 in (15, 16) then ${owner}::uuid else null end,
        case when e % 20 in (15, 16) then 'withdrawn' else null end,
        case when e % 20 = 17 then now() else null end,
        case when e % 20 = 17 then ${owner}::uuid else null end
      from public.cards c, generate_series(1, ${perCard}::int) e where c.project_id = ${p.id}::uuid`
  })
}

async function bulkDecisions(p: { id: string }, cardCount: number, perCard: number, role: string) {
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`
    await tx`
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, last_entry_number, archived_at)
      select ${p.id}::uuid, g, 'Card ' || g, 'feature', (select id from public.project_stages where project_id = ${p.id}::uuid and key = 'backlog'), ${owner}::uuid, ${perCard}::int,
        case when g % 20 = 0 then now() else null end
      from generate_series(1, ${cardCount}::int) g`
    await tx`update public.projects set last_card_number = ${cardCount}::int where id = ${p.id}::uuid`
    await tx`
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id, created_at)
      select ${p.id}::uuid, c.id, e, 'decision', ${agent}::uuid, 'bulk', false, ${role}::uuid, now() - (random() * interval '60 days')
      from public.cards c, generate_series(1, ${perCard}::int) e where c.project_id = ${p.id}::uuid`
  })
}

/** `count` open items for the owner on an archived (hidden) card, newer than every visible one. */
async function bulkHidden(cardId: string, projectId: string, count: number, userId = owner) {
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`
    await tx`
      with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where id = ${cardId}::uuid returning id, last_entry_number as last),
      e as (insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
        select ${projectId}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${agent}::uuid, 'bulk' from c, generate_series(1, ${count}::int) g returning id, card_id)
      insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
      select ${projectId}::uuid, ${userId}::uuid, e.card_id, e.id, 'answer', now() + (random() * interval '1 hour') from e`
  })
}

/** `count` open `question` items (each addressed to a role: an open tag is unique per card) for `userId` on a visible card, each through `roleId`, a role `userId` does not hold: hidden by a lost role. */
async function bulkLostRole(cardId: string, projectId: string, roleId: string, count: number, userId: string) {
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`
    await tx`
      with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where id = ${cardId}::uuid returning id, last_entry_number as last),
      e as (insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
        select ${projectId}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${agent}::uuid, 'bulk' from c, generate_series(1, ${count}::int) g returning id, card_id)
      insert into public.notifications (project_id, user_id, card_id, entry_id, cause, via_role_id, created_at)
      select ${projectId}::uuid, ${userId}::uuid, e.card_id, e.id, 'question', ${roleId}::uuid, now() + (random() * interval '1 hour') from e`
  })
}

const roleOf = async (projectId: string, key: string) => (await sql<{ id: string }[]>`select id from public.project_roles where project_id = ${projectId}::uuid and key = ${key}`)[0]!.id

beforeAll(async () => {
  box = await createThrowawayDatabase()
  sql = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  db = drizzle(sql, { schema })
  const person = async (name: string, isOwner: boolean) => {
    const auth = randomUUID()
    await sql`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', ${`${name}@example.test`})`
    const [u] = await sql<{ id: string }[]>`insert into public.users (kind, auth_user_id, display_name, handle, is_owner) values ('human', ${auth}, ${name}, ${name}, ${isOwner}) returning id`
    return u!.id
  }
  owner = await person('plan-owner', true)
  apr = await person('plan-apr', false)
  const [a] = await sql<{ id: string }[]>`insert into public.users (kind, display_name, handle, agent_kind) values ('agent', 'Agent', 'plan-agent', 'grok') returning id`
  agent = a!.id
  for (const name of ['p1', 'p2', 'd1', 'd2', 'd3']) {
    const made = await createProject(db, { id: owner }, { name, slug: `plan-${name}`, description: '' })
    if (!made.ok) throw new Error('project')
    projects[name] = { id: made.value.id, slug: `plan-${name}` }
    await sql`insert into public.project_members (project_id, user_id) values (${made.value.id}, ${agent})`
  }
  // The Decisions actor: a person who is a member of d1 and d3 (holding Approver there) and of nothing else.
  for (const name of ['d1', 'd3']) {
    const p = projects[name]!
    const [m] = await sql<{ id: string }[]>`insert into public.project_members (project_id, user_id) values (${p.id}, ${apr}) returning id`
    await sql`insert into public.project_member_roles (project_id, member_id, role_id) values (${p.id}, ${m!.id}, ${await roleOf(p.id, 'approver')})`
  }
  // The board: two large projects, each 3,000 cards and 102,000 entries.
  for (const name of ['p1', 'p2']) await bulkProject(projects[name]!, 3000, 34, await roleOf(projects[name]!.id, 'approver'))
  // The Decisions: 70,000 in d1 (the actor's), 30,000 in d2 (the actor is no member), 10,000 in d3 (archived below), 5% on archived cards.
  await bulkDecisions(projects.d1!, 2000, 35, await roleOf(projects.d1!.id, 'approver'))
  await bulkDecisions(projects.d2!, 1000, 30, await roleOf(projects.d2!.id, 'approver'))
  await bulkDecisions(projects.d3!, 500, 20, await roleOf(projects.d3!.id, 'approver'))
  await sql`update public.projects set archived_at = now() where id = ${projects.d3!.id}::uuid`
}, 600_000)

afterAll(async () => {
  await sql?.end()
  await box?.drop()
}, 60_000)

describe('the board\'s stamp', () => {
  it('with 3,000 cards and 102,000 entries in a project (and a second one as large): no sequential scan of card_entries', async () => {
    const p = projects.p1!
    const plan = await measure('projectStamp p1 (3,000 cards, 102,000 entries, second project of the same size)', () => projectStamp(db, { id: owner }, p.slug), ['card_entries'], 250)
    expect(plan.some((n) => n['Index Name'] === 'card_entries_project_card_idx' || n['Relation Name'] === 'card_entries')).toBe(true)
    const stamp = await projectStamp(db, { id: owner }, p.slug)
    expect(stamp).toMatchObject({ ok: true })
    // A card archived changes nothing the plan cares about; the stamp is a single hex string.
    if (stamp.ok) expect(stamp.value.stamp).toMatch(/^[0-9a-f]{32}$/)
  }, 300_000)

  it('does the cards read through an index too (reported; a sequential scan of cards is reported, not asserted: the project is half the table)', async () => {
    const plan = await measure('projectStamp p2', () => projectStamp(db, { id: owner }, projects.p2!.slug), [])
    const cardScans = plan.filter((n) => n['Relation Name'] === 'cards').map((n) => `${n['Node Type']} ${n['Index Name'] ?? ''}`.trim())
    log(`projectStamp p2: scans of cards: ${cardScans.join(', ') || 'none'}`)
  }, 300_000)
})

describe('the Decisions page\'s stamp and count', () => {
  it('with 100,000 open Decisions across projects (some on archived cards, in an archived project, in a project the actor is not in): no sequential scan of card_entries', async () => {
    await measure('decisionsStamp (100,000 open Decisions, actor holds Approver in two of three projects)', () => decisionsStamp(db, { id: apr }), ['card_entries'])
    // Only the owner can pick (canApproveCards), so the count is the owner's; a member holding Approver reads the same rows and counts 0.
    await measure('countDecisionsToPick as the owner (the same rows)', () => countDecisionsToPick(db, { id: owner }), ['card_entries'])
    await measure('countDecisionsToPick as a member holding Approver (reads the rows, counts 0)', () => countDecisionsToPick(db, { id: apr }), ['card_entries'])
    await measure('decisionsStamp as the owner (sees every project)', () => decisionsStamp(db, { id: owner }), ['card_entries'])
    expect(await countDecisionsToPick(db, { id: owner })).toBeGreaterThan(0)
  }, 300_000)
})

describe('the inbox\'s stamp and count', () => {
  let hidden: { cardId: string; projectId: string }

  beforeAll(async () => {
    // 100,000 visible open items for the owner (cards of p1 that are not archived), their times 1 to 60 days back.
    const p = projects.p1!
    const cardRows = await sql<{ id: string; number: number }[]>`select id, number from public.cards where project_id = ${p.id}::uuid and archived_at is null order by number limit 3`
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`
      for (const c of cardRows) {
        await tx`
          with u as (update public.cards set last_entry_number = last_entry_number + 33400 where id = ${c.id}::uuid returning id, last_entry_number as last),
          e as (insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
            select ${p.id}::uuid, u.id, u.last - 33400 + g, 'comment', ${agent}::uuid, 'bulk' from u, generate_series(1, 33400) g returning id, card_id)
          insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
          select ${p.id}::uuid, ${owner}::uuid, e.card_id, e.id, 'answer', now() - interval '1 day' - (random() * interval '59 days') from e`
      }
    })
    const [h] = await sql<{ id: string }[]>`select id from public.cards where project_id = ${p.id}::uuid and archived_at is not null order by number limit 1`
    hidden = { cardId: h!.id, projectId: p.id }
    await bulkHidden(hidden.cardId, hidden.projectId, 100_000)
  }, 600_000)

  it('with 100,000 visible and 100,000 hidden items in front of the newest page: an index range under a Limit, no Sort over the rows', async () => {
    const plan = await measure('inboxStamp (100,000 visible, 100,000 hidden in front)', () => inboxStamp(db, { id: owner }), ['notifications'])
    expect(plan.some((n) => n['Node Type'] === 'Sort' && n['Actual Rows'] > 100), 'a Sort over many rows').toBe(false)
    expect(plan.some((n) => n['Index Name'] === 'notifications_user_open_recent_idx')).toBe(true)
    await measure('countInboxAll (100,000 visible, 100,000 hidden in front)', () => countInboxAll(db, { id: owner }), [])
  }, 300_000)

  it('with 600,000 hidden items in front of the newest page: the same shape; the time is what the hidden rows cost', async () => {
    await bulkHidden(hidden.cardId, hidden.projectId, 500_000)
    const plan = await measure('inboxStamp (100,000 visible, 600,000 hidden in front)', () => inboxStamp(db, { id: owner }), ['notifications'], 2000)
    expect(plan.some((n) => n['Index Name'] === 'notifications_user_open_recent_idx')).toBe(true)
    await measure('countInboxAll (100,000 visible, 600,000 hidden in front)', () => countInboxAll(db, { id: owner }), [], 2000)
  }, 900_000)

  it('a member whose 100,000 open items are ALL hidden (an archived card): the count and the stamp, reported', async () => {
    const auth = randomUUID()
    await sql`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'hidden@example.test')`
    const [m] = await sql<{ id: string }[]>`insert into public.users (kind, auth_user_id, display_name, handle) values ('human', ${auth}, 'Hidden holder', 'plan-hidden') returning id`
    await sql`insert into public.project_members (project_id, user_id) values (${hidden.projectId}, ${m!.id})`
    await bulkHidden(hidden.cardId, hidden.projectId, 100_000, m!.id)
    await measure('countInboxAll (every one of 100,000 open rows hidden)', () => countInboxAll(db, { id: m!.id }), [], 2000)
    await measure('inboxStamp (every one of 100,000 open rows hidden)', () => inboxStamp(db, { id: m!.id }), [], 2000)
  }, 600_000)

  it('a member whose 100,000 hidden rows are half archived-card and half lost-role (a share of each kind): the count and the stamp, reported', async () => {
    const auth = randomUUID()
    await sql`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'mixed@example.test')`
    const [m] = await sql<{ id: string }[]>`insert into public.users (kind, auth_user_id, display_name, handle) values ('human', ${auth}, 'Mixed holder', 'plan-mixed') returning id`
    await sql`insert into public.project_members (project_id, user_id) values (${hidden.projectId}, ${m!.id})`
    const [visible] = await sql<{ id: string }[]>`select id from public.cards where project_id = ${hidden.projectId}::uuid and archived_at is null order by number desc limit 1`
    await bulkHidden(hidden.cardId, hidden.projectId, 50_000, m!.id)
    await bulkLostRole(visible!.id, hidden.projectId, await roleOf(hidden.projectId, 'approver'), 50_000, m!.id)
    // Two kinds of hidden rows interleave by time: the member holds no role, so both kinds are hidden and the page is empty.
    expect(await countInboxAll(db, { id: m!.id })).toMatchObject({ count: 0 })
    await measure('countInboxAll (100,000 open rows hidden: half archived-card, half lost-role)', () => countInboxAll(db, { id: m!.id }), [], 2000)
    await measure('inboxStamp (100,000 open rows hidden: half archived-card, half lost-role)', () => inboxStamp(db, { id: m!.id }), [], 2000)
  }, 600_000)

  it('a card made now still reads (the first page of the world is not broken by the bulk)', async () => {
    const made = await createCard(db, { id: owner }, projects.d1!.slug, { title: 'After the bulk', type: 'feature' })
    expect(made.ok).toBe(true)
  })
})
