import { readFileSync } from 'node:fs'
import postgres from 'postgres'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { DEFAULT_STAGES } from '@/lib/projects/data'
import { sql } from './helpers'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The migration seeds the default stages of projects that already exist; createProject seeds
// new ones from DEFAULT_STAGES. This proves the two agree, on a database that has the first
// migration only, with a project made before the second one is applied.

let box: Throwaway
let db: postgres.Sql

type Row = { key: string; name: string; position: number; wip_limit: number | null; archived_at: Date | null }
const expected = DEFAULT_STAGES.map((s, position) => ({ key: s.key, name: s.name, position, wip_limit: s.wipLimit, archived_at: null }))

beforeAll(async () => {
  const [first, second] = listMigrations() // later migrations: tests/db/threads-migration.test.ts
  box = await createThrowawayDatabase([first!])
  db = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  await db`insert into public.projects (slug, name) values ('old-one', 'Old one'), ('old-two', 'Old two')`
  await applyMigration(box.url, second!)
})

afterAll(async () => {
  await db?.end()
  await box?.drop()
  await sql.end()
})

it('gives a project that existed before the migration the same stages as DEFAULT_STAGES, field by field', async () => {
  for (const slug of ['old-one', 'old-two']) {
    const rows = await db<Row[]>`
      select s.key, s.name, s.position, s.wip_limit, s.archived_at
      from public.project_stages s join public.projects p on p.id = s.project_id
      where p.slug = ${slug} order by s.position`
    expect(rows.map((r) => ({ ...r }))).toEqual(expected)
  }
})

it('the backfill is idempotent: running it again changes nothing', async () => {
  const before = (await db<{ count: number }[]>`select count(*)::int as count from public.project_stages`)[0]!.count
  const file = listMigrations()[1]!
  const insertOnly = readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8').split(
    '-- 10. Default stages',
  )[1]!
  await db.unsafe(insertOnly.slice(insertOnly.indexOf('insert into')))
  const after = (await db<{ count: number }[]>`select count(*)::int as count from public.project_stages`)[0]!.count
  expect(after).toBe(before)
  expect(before).toBe(2 * DEFAULT_STAGES.length)
})

it('the old project rows keep working: last_card_number is 0 for projects that existed', async () => {
  const rows = await db<{ last_card_number: number }[]>`select last_card_number from public.projects`
  expect(rows.map((r) => r.last_card_number)).toEqual([0, 0])
})

it("the copy of the backfill statement in docs/tech/database.md is the migration's", () => {
  const file = listMigrations()[1]!
  const migration = readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8')
  const fromMigration = migration.slice(migration.indexOf('insert into public.project_stages (project_id, key')).trim()
  const doc = readFileSync(new URL('../../docs/tech/database.md', import.meta.url), 'utf8')
  const block = /```sql\n(insert into public\.project_stages[\s\S]*?)```/.exec(doc)?.[1]?.trim()
  expect(block).toBe(fromMigration)
})
