import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { isAsymmetricHeader, readVerifiedClaims, resetRefusalLogLimit } from '@/lib/auth/claims'

// Reproduces an attack on the local stack: a token signed with the project's
// legacy JWT secret (HS256). Auth's getUser() accepts such a token, so
// getClaims() alone would too. The legacy secret is read from `supabase status`
// into a variable here and is never printed or written anywhere.

type Status = { API_URL: string; PUBLISHABLE_KEY: string; SECRET_KEY: string; JWT_SECRET: string }

function readStatus(): Status {
  const { SUPABASE_ACCESS_TOKEN: _unused, ...env } = process.env
  const out = execFileSync('pnpm', ['exec', 'supabase', 'status', '-o', 'json'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return JSON.parse(out.slice(out.indexOf('{'))) as Status
}

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')

function forge(secret: string, header: object, claims: object): string {
  const input = `${b64(header)}.${b64(claims)}`
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`
}

let status: Status
let client: SupabaseClient
let counted: SupabaseClient
let authCalls = 0
let admin: SupabaseClient
let userId: string
let realToken: string
let realClaims: Record<string, unknown>

beforeAll(async () => {
  status = readStatus()
  const opts = { auth: { persistSession: false, autoRefreshToken: false } }
  client = createClient(status.API_URL, status.PUBLISHABLE_KEY, opts)
  admin = createClient(status.API_URL, status.SECRET_KEY, opts)
  // Same project, but every request it makes is counted.
  counted = createClient(status.API_URL, status.PUBLISHABLE_KEY, {
    ...opts,
    global: {
      fetch: (input, init) => {
        authCalls += 1
        return fetch(input, init)
      },
    },
  })
  const email = `attack-${Date.now()}@example.test`
  const password = `Attack-test-${Date.now()}-pw`
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error || !created.data.user) throw new Error('could not create the test account')
  userId = created.data.user.id
  const signedIn = await client.auth.signInWithPassword({ email, password })
  if (signedIn.error || !signedIn.data.session) throw new Error('could not sign the test account in')
  realToken = signedIn.data.session.access_token
  const decoded = await client.auth.getClaims(realToken)
  realClaims = decoded.data!.claims as unknown as Record<string, unknown>
})

beforeEach(() => {
  resetRefusalLogLimit()
})

afterAll(async () => {
  if (userId) await admin.auth.admin.deleteUser(userId)
})

describe('isAsymmetricHeader', () => {
  it('needs an asymmetric algorithm and a kid', () => {
    expect(isAsymmetricHeader({ alg: 'ES256', kid: 'abc' })).toBe(true)
    expect(isAsymmetricHeader({ alg: 'RS256', kid: 'abc' })).toBe(true)
    for (const h of [{ alg: 'HS256', kid: 'abc' }, { alg: 'ES256' }, { alg: 'ES256', kid: '' }, { alg: 'none', kid: 'a' }, { kid: 'a' }, {}, null, undefined]) {
      expect(isAsymmetricHeader(h as never)).toBe(false)
    }
  })
})

describe('forged legacy-secret token against the local stack', () => {
  const forged = () =>
    forge(status.JWT_SECRET, { alg: 'HS256', typ: 'JWT' }, { ...realClaims, exp: Math.floor(Date.now() / 1000) + 600 })

  it('is accepted by getClaims() alone (the attack is real), and refused by readVerifiedClaims', async () => {
    const raw = await client.auth.getClaims(forged())
    expect(raw.error).toBeNull()
    expect(raw.data?.claims.sub).toBe(userId)
    expect(raw.data?.header.alg).toBe('HS256')

    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readVerifiedClaims(client, forged())).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('refused session: token not signed with an asymmetric key')
    log.mockRestore()
  })

  it('is refused when the forged token has a kid too', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const token = forge(status.JWT_SECRET, { alg: 'HS256', typ: 'JWT', kid: 'anything' }, { ...realClaims, exp: Math.floor(Date.now() / 1000) + 600 })
    expect(await readVerifiedClaims(client, token)).toBeNull()
    log.mockRestore()
  })

  it('does not log the token or the secret', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const token = forged()
    await readVerifiedClaims(client, token)
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).not.toContain(token)
    expect(logged).not.toContain(status.JWT_SECRET)
    log.mockRestore()
  })

  it('refuses a token with a wrong signature or none at all', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readVerifiedClaims(client, forge('not-the-secret-not-the-secret-123456', { alg: 'HS256', typ: 'JWT' }, realClaims))).toBeNull()
    expect(await readVerifiedClaims(client, 'garbage')).toBeNull()
    log.mockRestore()
  })
})

describe('early refusal', () => {
  const claims = () => ({ ...realClaims, exp: Math.floor(Date.now() / 1000) + 600 })

  it('refuses forged and kid-less tokens without any request reaching Auth', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const tokens = [
      forge(status.JWT_SECRET, { alg: 'HS256', typ: 'JWT' }, claims()),
      forge(status.JWT_SECRET, { alg: 'HS256', typ: 'JWT', kid: 'anything' }, claims()),
      forge(status.JWT_SECRET, { alg: 'none', typ: 'JWT' }, claims()),
      // An asymmetric algorithm name but no kid.
      `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64(claims())}.AAAA`,
      'garbage',
    ]
    authCalls = 0
    for (const t of tokens) expect(await readVerifiedClaims(counted, t)).toBeNull()
    expect(authCalls).toBe(0)
    log.mockRestore()
  })

  it('logs at most one line per 10 seconds, however many tokens are refused', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const token = forge(status.JWT_SECRET, { alg: 'HS256', typ: 'JWT' }, claims())
    for (let i = 0; i < 50; i++) await readVerifiedClaims(counted, token)
    expect(log).toHaveBeenCalledTimes(1)
    log.mockRestore()
  })

  it('reads the session through the library when no token is given', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { data } = await createClient(status.API_URL, status.PUBLISHABLE_KEY, { auth: { persistSession: false } }).auth.getSession()
    expect(data.session).toBeNull()
    const empty = createClient(status.API_URL, status.PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    expect(await readVerifiedClaims(empty)).toBeNull()
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })
})

describe('a normal session', () => {
  it('still works: asymmetric header with a kid, claims for the right user', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const claims = await readVerifiedClaims(client, realToken)
    expect(claims?.sub).toBe(userId)
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
    const raw = await client.auth.getClaims(realToken)
    expect(raw.data?.header.alg).toBe('ES256')
    expect(typeof raw.data?.header.kid).toBe('string')
  })
})
