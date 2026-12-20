// postgres.js against a local TLS stand-in (tests/support/pg-tls-server.ts), no database needed.
// With verification on, every failure must be a TLS failure and the server must never see a startup
// message. Certificates are made with openssl at test time and deleted afterwards.

import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startPgTlsServer, type PgTlsServer } from './support/pg-tls-server'
import { makeTestCerts, type TestCerts } from './support/test-certs'
import { buildConnectionConfig } from '../lib/db/connection'
import { runTlsCheck } from '../lib/db/tls-check'

// After a handshake the stand-in closes the socket and postgres.js retries until connect_timeout.
vi.setConfig({ testTimeout: 30_000 })

let certs: TestCerts
beforeAll(() => {
  certs = makeTestCerts()
})
afterAll(() => certs.dispose())

async function attempt(server: PgTlsServer, host: string, tlsSetting: { verify: boolean; ca?: string[] }, query = '') {
  const config = buildConnectionConfig(`postgres://user:secret-pw@${host}:${server.port}/postgres${query}`, tlsSetting)
  const sql = postgres(config.url, { ssl: config.ssl, prepare: false, max: 1, connect_timeout: 2, onnotice: () => {} })
  try {
    await sql`select 1`
    return { error: null as null | { name?: string; code?: string; message: string } }
  } catch (e) {
    return { error: e as { name?: string; code?: string; message: string } }
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {})
  }
}

const isTlsError = (e: { code?: string; message: string } | null) =>
  e !== null && /UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO|SSL_NOT_SUPPORTED|certificate/i.test(`${e.code} ${e.message}`)

describe('postgres.js with verification on', () => {
  it('fails on a certificate from another authority, and the server never sees a startup message', async () => {
    const s = await startPgTlsServer(certs.leafB)
    const r = await attempt(s, '127.0.0.1', { verify: true, ca: [certs.caA] })
    expect(isTlsError(r.error), String(r.error?.code)).toBe(true)
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })

  it('fails on a wrong host name', async () => {
    const s = await startPgTlsServer(certs.leafAWrongName)
    const r = await attempt(s, 'localhost', { verify: true, ca: [certs.caA] })
    expect(r.error?.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })

  it('fails with SSL_NOT_SUPPORTED when the server answers N, and sends nothing in plain text', async () => {
    const s = await startPgTlsServer({ ...certs.leafA, answer: 'N' })
    const r = await attempt(s, '127.0.0.1', { verify: true, ca: [certs.caA] })
    expect(r.error?.code).toBe('SSL_NOT_SUPPORTED')
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })

  it('is not turned off by PGSSLMODE or NODE_TLS_REJECT_UNAUTHORIZED', async () => {
    const saved = { m: process.env.PGSSLMODE, r: process.env.NODE_TLS_REJECT_UNAUTHORIZED, c: process.env.PGSSLROOTCERT }
    process.env.PGSSLMODE = 'disable'
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    process.env.PGSSLROOTCERT = '/dev/null'
    try {
      const s = await startPgTlsServer(certs.leafB)
      const r = await attempt(s, '127.0.0.1', { verify: true, ca: [certs.caA] })
      expect(isTlsError(r.error), String(r.error?.code)).toBe(true)
      expect(s.startupMessages()).toBe(0)
      await s.close()
    } finally {
      for (const [k, v] of [['PGSSLMODE', saved.m], ['NODE_TLS_REJECT_UNAUTHORIZED', saved.r], ['PGSSLROOTCERT', saved.c]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('is not turned off by sslmode=no-verify (or disable, sslrootcert, sslnegotiation) in the URL', async () => {
    for (const q of ['?sslmode=no-verify', '?sslmode=disable', '?sslrootcert=/dev/null', '?sslnegotiation=direct']) {
      const s = await startPgTlsServer(certs.leafB)
      const r = await attempt(s, '127.0.0.1', { verify: true, ca: [certs.caA] }, q)
      expect(isTlsError(r.error), `${q} ${String(r.error?.code)}`).toBe(true)
      expect(s.startupMessages(), q).toBe(0)
      await s.close()
    }
  })

  it('passes the handshake against a leaf from the trusted authority', async () => {
    const s = await startPgTlsServer(certs.leafA)
    const r = await attempt(s, '127.0.0.1', { verify: true, ca: [certs.caA] })
    expect(s.secure()).toBeGreaterThan(0)
    expect(isTlsError(r.error)).toBe(false)
    await s.close()
  })

  it('with the committed Supabase roots (no ca given) refuses a leaf from an unrelated authority', async () => {
    const s = await startPgTlsServer(certs.leafA)
    const r = await attempt(s, '127.0.0.1', { verify: true })
    // The default verifying object is frozen; postgres.js must accept it (a TypeError would not be a TLS error).
    expect(r.error?.name).not.toBe('TypeError')
    expect(isTlsError(r.error), String(r.error?.code)).toBe(true)
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })
})

describe('postgres.js with verification off (today)', () => {
  it('still accepts a leaf from an authority nobody trusts', async () => {
    const s = await startPgTlsServer(certs.leafB)
    const r = await attempt(s, 'localhost', { verify: false }, '?sslmode=require')
    expect(s.secure()).toBeGreaterThan(0)
    expect(isTlsError(r.error)).toBe(false)
    await s.close()
  })
})

describe('db:tls-check core', () => {
  async function run(server: PgTlsServer, ca: string[], host = '127.0.0.1') {
    const lines: string[] = []
    const code = await runTlsCheck([{ name: 'POSTGRES_URL', value: `postgres://checkuser:check-pw-9@${host}:${server.port}/postgres?sslmode=require` }], { log: (l) => lines.push(l) }, { ca })
    return { code, out: lines.join('\n') }
  }

  it('reports chain=fails for another authority, and prints no user, password, URL or port', async () => {
    const s = await startPgTlsServer(certs.leafB)
    const r = await run(s, [certs.caA])
    expect(r.code).toBe(1)
    expect(r.out).toContain('POSTGRES_URL: NOT verified: chain=fails hostname=ok')
    for (const leak of ['checkuser', 'check-pw-9', 'postgres://', String(s.port)]) expect(r.out).not.toContain(leak)
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })

  it('reports hostname=mismatch for a wrong name, with the chain fine', async () => {
    const s = await startPgTlsServer(certs.leafAWrongName)
    const r = await run(s, [certs.caA])
    expect(r.out).toContain('chain=ok hostname=mismatch')
    expect(r.out).not.toContain('check-pw-9')
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })

  it('says so when the server offers no TLS, and sends no credentials', async () => {
    const s = await startPgTlsServer({ ...certs.leafA, answer: 'N' })
    const r = await run(s, [certs.caA])
    expect(r.code).toBe(1)
    expect(r.out).toContain('does not offer TLS')
    expect(s.startupMessages()).toBe(0)
    await s.close()
  })

  it('prints how to set a variable when none is set', async () => {
    const lines: string[] = []
    expect(await runTlsCheck([{ name: 'POSTGRES_URL', value: undefined }], { log: (l) => lines.push(l) })).toBe(1)
    expect(lines.join('\n')).toContain('read -rs POSTGRES_URL')
  })
})
