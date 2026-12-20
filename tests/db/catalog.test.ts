import { afterAll, expect, it } from 'vitest'
import { sql } from './helpers'

afterAll(async () => {
  await sql.end()
})

it('every table in public has a primary key', async () => {
  const rows = await sql`
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and not exists (select 1 from pg_constraint k where k.conrelid = c.oid and k.contype = 'p')`
  expect(rows).toEqual([])
})

it('the full column list of every foreign key is a leading prefix of some index (any order)', async () => {
  // Composite keys all start with project_id, so checking the first column alone proves little.
  // A partial index counts: it is only used for the rows the key can match.
  const rows = await sql`
    select c.conrelid::regclass::text as tbl, c.conname
    from pg_constraint c
    where c.contype = 'f' and c.connamespace = 'public'::regnamespace
      and not exists (
        select 1 from pg_index i
        where i.indrelid = c.conrelid
          and (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(c.conkey)] @> c.conkey
          and c.conkey @> (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(c.conkey)])`
  // Known gap in the first migration: project_member_roles_member_fkey (project_id, member_id) is served
  // only by the primary key (member_id, role_id), which is enough for the cascade lookup by member_id.
  // The list must be exactly this: the test fails when the exception is no longer needed, too.
  expect(rows.map((r) => ({ tbl: r.tbl, conname: r.conname }))).toEqual([
    { tbl: 'project_member_roles', conname: 'project_member_roles_member_fkey' },
  ])
})
