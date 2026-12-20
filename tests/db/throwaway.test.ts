import { afterAll, describe, expect, it } from 'vitest'
import { sql } from './helpers'
import { dropLeftoverThrowawayDatabases, isStaleThrowawayName, STALE_AFTER_MS } from './throwaway'

afterAll(async () => {
  await sql.end()
})

const NOW = parseInt('mwxo8jlj', 36)
const aged = (ms: number) => `agents_board_race_123_${(NOW - ms).toString(36)}`

describe('the leftover sweep', () => {
  it('is stale only for our own names older than the limit', () => {
    expect(isStaleThrowawayName(aged(STALE_AFTER_MS + 1000), NOW)).toBe(true)
    expect(isStaleThrowawayName(aged(1000), NOW)).toBe(false)
    for (const other of ['postgres', 'agents-board-race-probe', 'agentsXboardXraceXprobe', 'agents_board_race_', 'agents_board_race_x_1']) {
      expect(isStaleThrowawayName(other, NOW)).toBe(false)
    }
  })

  it('drops old throwaway databases, and leaves recent ones and look-alike names alone', async () => {
    const old = aged(STALE_AFTER_MS + 60_000)
    const recent = aged(5_000)
    const lookalikes = ['agents-board-race-probe', 'agentsXboardXraceXprobe']
    const names = [old, recent, ...lookalikes]
    const exists = async () =>
      (await sql<{ datname: string }[]>`select datname from pg_database where datname in ${sql(names)}`)
        .map((r) => r.datname)
        .sort()
    try {
      for (const n of names) await sql.unsafe(`create database "${n}"`)
      const dropped = await dropLeftoverThrowawayDatabases(sql, NOW)
      expect(dropped).toEqual([old])
      expect(await exists()).toEqual([recent, ...lookalikes].sort())
    } finally {
      for (const n of names) await sql.unsafe(`drop database if exists "${n}" with (force)`)
    }
  })
})
