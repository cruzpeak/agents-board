import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { afterAll, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { sql } from './helpers'

afterAll(async () => {
  await sql.end()
})

type Column = { type: string; nullable: boolean; hasDefault: boolean }

function fromDrizzle(): Record<string, Record<string, Column>> {
  const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable))
  const out: Record<string, Record<string, Column>> = {}
  for (const table of tables) {
    const config = getTableConfig(table)
    out[config.name] = Object.fromEntries(
      config.columns.map((c) => [c.name, { type: c.getSQLType(), nullable: !c.notNull, hasDefault: c.hasDefault }]),
    )
  }
  return out
}

async function fromDatabase(): Promise<Record<string, Record<string, Column>>> {
  // format_type keeps varchar(n), arrays and timestamp precision. Defaults are
  // compared only as present or absent: their text differs between Drizzle
  // (defaultRandom, defaultNow) and Postgres (gen_random_uuid(), now()), and
  // comparing text would be brittle.
  const rows = await sql<{ table_name: string; column_name: string; data_type: string; nullable: boolean; has_default: boolean }[]>`
    select c.relname as table_name, a.attname as column_name,
           format_type(a.atttypid, a.atttypmod) as data_type,
           not a.attnotnull as nullable, a.atthasdef as has_default
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`
  const out: Record<string, Record<string, Column>> = {}
  for (const r of rows) {
    ;(out[r.table_name] ??= {})[r.column_name] = { type: r.data_type, nullable: r.nullable, hasDefault: r.has_default }
  }
  return out
}

it('the Drizzle schema has the same tables, columns, types, nullability and default presence as the database', async () => {
  expect(fromDrizzle()).toEqual(await fromDatabase())
})
