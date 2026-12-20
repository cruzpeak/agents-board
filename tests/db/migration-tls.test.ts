import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildConnectionConfig } from '../../lib/db/connection'
import { acquireMigrationLock, runCli, type RunOptions } from '../../lib/db/migration-runner'
import { TLS_FAILURE } from '../../lib/db/production-migrate'
import { startPgTlsServer } from '../support/pg-tls-server'
import { makeTestCerts, type TestCerts } from '../support/test-certs'
import { TEST_DATABASE_URL } from './helpers'

// Certificate checking against a local TLS stand-in in front of the local stack's Postgres. No
// production URL and no secret is involved; certificates are made at test time and deleted.

const REPO = path.resolve(import.meta.dirname, '../..')
const CA_FILE = path.join(REPO, 'lib', 'db', 'supabase-ca.crt')
const upstream = { host: '127.0.0.1', port: Number(new URL(TEST_DATABASE_URL).port) }

let certs: TestCerts
let tmp: string
beforeAll(() => {
  certs = makeTestCerts()
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-tls-cli-'))
})
afterAll(() => {
  certs.dispose()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** The local database's URL pointed at the stand-in's port. */
function viaStandIn(port: number, query = ''): string {
  const u = new URL(TEST_DATABASE_URL)
  u.hostname = '127.0.0.1'
  u.port = String(port)
  u.search = query
  return u.toString()
}

describe('the app and the helpers through a verifying connection', () => {
  it('runs select 1 through the stand-in when the leaf is signed by the trusted CA', async () => {
    const s = await startPgTlsServer({ ...certs.leafA, upstream })
    const config = buildConnectionConfig(viaStandIn(s.port), { verify: true, ca: [certs.caA] })
    const sql = postgres(config.url, { ssl: config.ssl, prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
    try {
      expect(await sql`select 1 as one`).toEqual([{ one: 1 }])
      expect(s.secure()).toBeGreaterThan(0)
    } finally {
      await sql.end({ timeout: 2 })
      await s.close()
    }
  })

  it('acquireMigrationLock with verification on and the default (Supabase) CA fails with a TLS error', async () => {
    const s = await startPgTlsServer({ ...certs.leafA, upstream })
    try {
      const error = await acquireMigrationLock(viaStandIn(s.port), 2000, true).then(
        () => null,
        (e: unknown) => e as { code?: string; message: string },
      )
      expect(error).not.toBeNull()
      expect(TLS_FAILURE.test(`${error?.code} ${error?.message}`), String(error?.code)).toBe(true)
    } finally {
      await s.close()
    }
  })

  it('acquireMigrationLock with verification off still works against the stand-in (today)', async () => {
    const s = await startPgTlsServer({ ...certs.leafB, upstream })
    try {
      const lock = await acquireMigrationLock(viaStandIn(s.port, '?sslmode=require'), 5000, false)
      await lock.release()
    } finally {
      await s.close()
    }
  })
})

describe('the Supabase CLI (pinned) with the URL the build gives it when DB_TLS_VERIFY is on', () => {
  const cliOptions = (url: string): RunOptions => ({ url, host: '127.0.0.1', port: 0, workdir: REPO, repoRoot: REPO, log: () => {} })
  const cliUrl = (port: number, caFile: string) => `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?${new URLSearchParams({ sslmode: 'verify-full', sslrootcert: caFile })}`
  const dryRun = (url: string) => runCli(cliOptions(url), ['db', 'push', '--dry-run', '--agent', 'no', '--workdir', REPO, `--remote=${url}`, '--yes'], 90_000)

  it('refuses a certificate from another authority, with a TLS error, and the server sees no startup message', async () => {
    const s = await startPgTlsServer({ ...certs.leafB, upstream })
    try {
      const r = await dryRun(cliUrl(s.port, CA_FILE))
      expect(r.code).not.toBe(0)
      expect(TLS_FAILURE.test(r.output), r.output).toBe(true)
      expect(s.startupMessages()).toBe(0)
    } finally {
      await s.close()
    }
  }, 120_000)

  it('refuses a certificate for the wrong name, even from a trusted authority', async () => {
    const bundle = path.join(tmp, 'a-and-supabase.crt')
    fs.writeFileSync(bundle, certs.caA + fs.readFileSync(CA_FILE, 'utf8'))
    const s = await startPgTlsServer({ ...certs.leafAWrongName, upstream })
    try {
      const r = await dryRun(cliUrl(s.port, bundle))
      expect(r.code).not.toBe(0)
      expect(r.output).toMatch(/Hostname\/IP does not match/)
      expect(s.startupMessages()).toBe(0)
    } finally {
      await s.close()
    }
  }, 120_000)

  it('handshakes with a certificate from a trusted authority in a bundle of several, and a URL sslmode of its own cannot weaken it', async () => {
    const bundle = path.join(tmp, 'bundle.crt')
    fs.writeFileSync(bundle, certs.caA + fs.readFileSync(CA_FILE, 'utf8'))
    const s = await startPgTlsServer({ ...certs.leafA }) // no database behind it: nothing is touched
    try {
      const r = await dryRun(cliUrl(s.port, bundle))
      expect(s.secure()).toBeGreaterThan(0)
      // It got as far as the startup message, so the failure is the stand-in hanging up, not TLS.
      expect(s.startupMessages()).toBeGreaterThan(0)
      expect(r.output).not.toMatch(/tls error/i)
    } finally {
      await s.close()
    }
  }, 120_000)
})
