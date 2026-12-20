import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { archiveCard, createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { inboxPageQuery, listInboxAll } from '@/lib/notifications/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The owner's newest-first page with 100,000 visible open items for one user, hidden items mixed in (an archived card, a role the
// owner lost), the statistics fresh, in a throwaway database (task A9): the plan of the first page and of cursor pages is an index
// range under a Limit with no Sort over the rows, every time. The shared database cannot hold this many rows for a test.

type PlanNode = { 'Node Type': string; 'Index Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: PlanNode[] }
const walk = (n: PlanNode, out: PlanNode[] = []): PlanNode[] => {
  out.push(n)
  for (const c of n.Plans ?? []) walk(c, out)
  return out
}

let box: Throwaway
let sql: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let owner = ''

const VISIBLE = 100_000

beforeAll(async () => {
  box = await createThrowawayDatabase()
  sql = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  db = drizzle(sql, { schema })
  const auth = randomUUID()
  await sql`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'o@example.test')`
  const [o] = await sql<{ id: string }[]>`insert into public.users (kind, auth_user_id, display_name, handle, is_owner) values ('human', ${auth}, 'Owner', 'plan-owner', true) returning id`
  owner = o!.id
  const [agent] = await sql<{ id: string }[]>`insert into public.users (kind, display_name, handle, agent_kind) values ('agent', 'Agent', 'plan-agent', 'grok') returning id`
  const cards: { project: string; slug: string; card: number }[] = []
  for (const name of ['One', 'Two']) {
    const slug = `plan-${name.toLowerCase()}`
    const p = await createProject(db, { id: owner }, { name, slug, description: '' })
    if (!p.ok) throw new Error('project')
    await sql`insert into public.project_members (project_id, user_id) values (${p.value.id}, ${agent!.id})`
    for (let i = 0; i < 2; i++) {
      const c = await createCard(db, { id: owner }, slug, { title: `Card ${i}`, type: 'feature' })
      if (!c.ok) throw new Error('card')
      cards.push({ project: p.value.id, slug, card: c.value.number })
    }
  }
  // Items on a card, their times spread over 60 days; `via` makes them reach the owner through a role he does not hold.
  const bulk = async (project: string, card: number, count: number, via = false) => {
    await sql`
      with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where project_id = ${project}::uuid and number = ${card}::int returning id, last_entry_number as last),
      e as (insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body) select ${project}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${agent!.id}::uuid, 'bulk' from c, generate_series(1, ${count}::int) g returning id, card_id)
      insert into public.notifications (project_id, user_id, card_id, entry_id, cause, via_role_id, created_at)
      select ${project}::uuid, ${owner}::uuid, e.card_id, e.id, ${via ? 'question' : 'answer'},
        ${via ? sql`(select id from public.project_roles where project_id = ${project}::uuid and key = 'developer')` : null}, now() - (random() * interval '60 days') from e`
  }
  // The owner holds no Developer role here: what reaches him through it is hidden.
  await sql`delete from public.project_member_roles where role_id in (select id from public.project_roles where key = 'developer') and member_id in (select id from public.project_members where user_id = ${owner}::uuid)`
  for (const c of cards.slice(0, 3)) await bulk(c.project, c.card, Math.floor(VISIBLE / 3) + 1)
  await bulk(cards[0]!.project, cards[0]!.card, 20_000, true)
  await bulk(cards[3]!.project, cards[3]!.card, 20_000)
  const archived = await archiveCard(db, { id: owner }, cards[3]!.slug, cards[3]!.card)
  if (!archived.ok) throw new Error('archive')
}, 300_000)

afterAll(async () => {
  await sql?.end()
  await box?.drop()
}, 60_000)

describe('the newest-first page with 100,000 visible open items for one user', () => {
  it('is an index range under a Limit with no Sort, for the first page and for cursor pages, with fresh statistics, every time', async () => {
    for (let round = 0; round < 3; round += 1) {
      for (const table of ['notifications', 'card_entries', 'cards']) await sql.unsafe(`analyze public.${table}`)
      const cursors: ({ at: string; id: string } | undefined)[] = [undefined]
      for (const skip of [49, 1000, 20_000, 60_000, 95_000]) {
        const [r] = await sql<{ at: string; id: string }[]>`
          select to_char(n.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at, n.id
          from public.notifications n join public.cards c on c.id = n.card_id
          where n.user_id = ${owner}::uuid and n.closed_at is null and c.archived_at is null and n.via_role_id is null
          order by n.created_at desc, n.id desc offset ${skip} limit 1`
        cursors.push({ at: r!.at, id: r!.id })
      }
      for (const [k, before] of cursors.entries()) {
        const q = inboxPageQuery(db, { id: owner }, { before, limit: 50 }).toSQL()
        const rows = await sql.unsafe<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>('explain (analyze, format json) ' + q.sql, q.params as never[])
        const nodes = walk(rows[0]!['QUERY PLAN'][0]!.Plan)
        const label = `round ${round}, ${k === 0 ? 'first page' : `cursor ${k}`}`
        expect(nodes.some((n) => n['Node Type'] === 'Sort'), `${label}: a Sort`).toBe(false)
        expect(nodes.some((n) => n['Node Type'] === 'Limit'), `${label}: no Limit`).toBe(true)
        const scan = nodes.find((n) => n['Index Name'] === 'notifications_user_open_recent_idx')
        expect(scan, `${label}: the index is not used`).toBeDefined()
        // About a page of rows, plus the hidden ones in front of it, never the 100,000.
        expect(scan!['Actual Rows'] * scan!['Actual Loops'], `${label}: rows read from the index`).toBeLessThan(40_000)
      }
    }
  }, 300_000)

  it('lists the page and counts, whatever the plan', async () => {
    const page = await listInboxAll(db, { id: owner }, { limit: 50 })
    expect(page.items).toHaveLength(50)
    expect(page).toMatchObject({ hasMore: true, openCount: 1000, openCountCapped: true })
  })
})
