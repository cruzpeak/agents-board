import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The index of the owner's inbox page (*_notifications_user_open_recent.sql, task A9). It only adds one partial index, so the release
// that is live keeps working; the file gives up whole when something holds the table (lock_timeout) and leaves no index behind.

const MIGRATION = () => listMigrations().find((f) => f.endsWith('_notifications_user_open_recent.sql'))!
const BEFORE = () => listMigrations().filter((f) => f < MIGRATION())

let box: Throwaway
let admin: postgres.Sql

beforeAll(async () => {
  box = await createThrowawayDatabase(BEFORE())
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
}, 60_000)

afterAll(async () => {
  await admin?.end()
  await box?.drop()
}, 60_000)

const indexes = () => admin<{ def: string }[]>`select indexdef as def from pg_indexes where schemaname = 'public' and indexname = 'notifications_user_open_recent_idx'`

describe('the notifications_user_open_recent migration', () => {
  it('sorts after every earlier migration and does not end in _notifications.sql', () => {
    const files = listMigrations()
    expect(MIGRATION()).toBeDefined()
    expect(files.at(-1)! >= MIGRATION()).toBe(true)
    expect(MIGRATION().endsWith('_notifications.sql')).toBe(false)
    expect(MIGRATION() > '20261218120000').toBe(true)
  })

  it('gives up whole within about six seconds when the table is held, leaving no index', async () => {
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const locked = holder.begin(async (tx) => {
      await tx`lock table public.notifications in row exclusive mode`
      await held
    })
    try {
      await new Promise((r) => setTimeout(r, 300))
      const t0 = Date.now()
      let code: string | undefined
      try {
        await applyMigration(box.url, MIGRATION())
      } catch (e) {
        code = (e as { code?: string }).code
      }
      expect(code).toBe('55P03')
      expect(Date.now() - t0).toBeLessThan(7000)
    } finally {
      release()
      await locked
      await holder.end()
    }
    expect(await indexes()).toHaveLength(0)
  }, 30_000)

  it('applies, creates the partial index with that definition, and the previous release\'s statements still work against it', async () => {
    await applyMigration(box.url, MIGRATION())
    const [row] = await indexes()
    expect(row!.def).toContain('ON public.notifications USING btree (user_id, created_at DESC, id DESC)')
    expect(row!.def).toContain('WHERE (closed_at IS NULL)')
    // Nothing else changed: the table's other indexes are all still there, and a read the older release makes still runs.
    const names = (await admin<{ n: string }[]>`select indexname as n from pg_indexes where tablename = 'notifications'`).map((r) => r.n)
    expect(names).toEqual(expect.arrayContaining(['notifications_user_open_idx', 'notifications_open_tag_key', 'notifications_open_handoff_key']))
    expect(await admin`select count(*) from public.notifications where closed_at is null`).toHaveLength(1)
  })

  it('is transactional: a local lock_timeout (never a plain set), no concurrently, one statement that creates', () => {
    const text = readFileSync(path.resolve(import.meta.dirname, '../../supabase/migrations', MIGRATION()), 'utf8')
    const code = text.split('\n').filter((l) => !l.startsWith('--')).join('\n')
    expect(code).toMatch(/set local lock_timeout = '5s';/)
    expect(code).not.toMatch(/concurrently/i)
    expect(code.match(/create\s+index/gi)).toHaveLength(1)
    expect(code).not.toMatch(/\bset\s+lock_timeout/i)
  })
})
