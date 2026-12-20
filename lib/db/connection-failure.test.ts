import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HISTORY_UNREADABLE_AFTER_PUSH, NOTHING_CHANGED_BEFORE_CLI, runMigrations } from './migration-runner'

// runMigrations with a stand-in CLI (exit 0, no output) and a stand-in database client whose
// failures are scripted. What the failure says about "was anything changed" must be true at each
// call site: before the CLI ran, yes; after `db push` finished, unknown.

type Script = { serverTime: 'ok' | 'fail'; history: ('ok' | 'fail')[] }
let script: Script
let historyCalls = 0

vi.mock('postgres', () => ({
  default: () => {
    const sql = (strings: TemplateStringsArray) => {
      const text = strings.join('?')
      if (/clock_timestamp/.test(text)) {
        return script.serverTime === 'ok' ? Promise.resolve([{ now: '2026-01-01T00:00:00.000000Z' }]) : Promise.reject(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
      }
      if (/schema_migrations/.test(text)) {
        const step = script.history[historyCalls++] ?? 'ok'
        return step === 'ok' ? Promise.resolve([]) : Promise.reject(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
      }
      return Promise.resolve([])
    }
    sql.end = async () => {}
    return sql
  },
}))

let repo: string
beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-fake-run-'))
  fs.mkdirSync(path.join(repo, 'node_modules', 'supabase', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'node_modules', 'supabase', 'dist', 'supabase.js'), 'process.exit(0)\n')
  fs.mkdirSync(path.join(repo, 'supabase', 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'supabase', 'migrations', '20260101000000_a.sql'), 'select 1;\n')
})
afterAll(() => fs.rmSync(repo, { recursive: true, force: true }))
beforeEach(() => {
  historyCalls = 0
})

const options = () => ({
  url: 'postgresql://u:pw-secret@h.example.com:5432/postgres?sslmode=require',
  host: 'h.example.com',
  port: 5432,
  workdir: repo,
  repoRoot: repo,
  log: () => {},
  settleMs: 0,
})

describe('what a failed connection says about the database', () => {
  it('before the CLI ran: says nothing was changed', async () => {
    script = { serverTime: 'fail', history: [] }
    const r = await runMigrations(options())
    expect(r.ok).toBe(false)
    const text = r.ok ? '' : r.failure.lines.join('\n')
    expect(text).toContain(NOTHING_CHANGED_BEFORE_CLI)
    expect(text).not.toContain('pw-secret')
  })

  it('after db push finished and the history cannot be read: does NOT say nothing was changed, says it is unknown and to check the history', async () => {
    script = { serverTime: 'ok', history: ['ok', 'fail'] }
    const r = await runMigrations(options())
    expect(r.ok).toBe(false)
    const text = r.ok ? '' : r.failure.lines.join('\n')
    expect(text).not.toContain('Nothing was changed')
    expect(text).toContain(HISTORY_UNREADABLE_AFTER_PUSH)
    expect(text).toContain('unknown')
    expect(text).toContain('supabase_migrations.schema_migrations')
  })
})
