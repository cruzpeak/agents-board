import { readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql } from './helpers'
import { createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The CLI applies a migration file in one transaction. The board migration starts with
// `set local lock_timeout`, which must end with that transaction; a plain `set` would stay
// on the connection (and on a pooled one, leak into the app's queries).

let box: Throwaway

beforeAll(async () => {
  box = await createThrowawayDatabase([listMigrations()[0]!])
})

afterAll(async () => {
  await box?.drop()
  await sql.end()
})

it('the board migration leaves no lock_timeout behind on the connection that applied it', async () => {
  const file = listMigrations()[1]!
  const text = readFileSync(path.resolve(import.meta.dirname, '../../supabase/migrations', file), 'utf8')
  const one = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  try {
    const [before] = await one`show lock_timeout`
    expect(before!.lock_timeout).toBe('0')
    await one.begin(async (tx) => {
      await tx.unsafe(text)
      const [inside] = await tx`show lock_timeout`
      expect(inside!.lock_timeout).toBe('5s')
    })
    const [after] = await one`show lock_timeout`
    expect(after!.lock_timeout).toBe('0')
  } finally {
    await one.end()
  }
})
