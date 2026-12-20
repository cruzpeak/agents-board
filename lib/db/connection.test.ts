import { describe, expect, it } from 'vitest'
import { buildConnectionConfig, describeDbError, secretsFromUrl } from './connection'

describe('buildConnectionConfig', () => {
  it('drops unknown query parameters, which postgres.js would send to the server', () => {
    const { url } = buildConnectionConfig(
      'postgres://u:p@aws-0-eu.pooler.supabase.com:6543/postgres?sslmode=require&supa=base-pooler.x',
      { verify: false },
    )
    expect(url).toBe('postgres://u:p@aws-0-eu.pooler.supabase.com:6543/postgres')
    expect(url).not.toContain('?')
  })

  it('requires TLS for a remote host, whatever sslmode says', () => {
    for (const q of ['', '?sslmode=require', '?sslmode=disable', '?sslmode=prefer']) {
      expect(buildConnectionConfig(`postgres://u:p@db.example.com:5432/postgres${q}`, { verify: false }).ssl).toBe('require')
    }
  })

  it('keeps TLS off for localhost unless asked', () => {
    expect(buildConnectionConfig('postgres://u:p@127.0.0.1:55322/postgres', { verify: false }).ssl).toBe(false)
    expect(buildConnectionConfig('postgres://u:p@localhost:5432/postgres?sslmode=disable', { verify: false }).ssl).toBe(false)
    expect(buildConnectionConfig('postgres://u:p@localhost:5432/postgres?sslmode=require', { verify: false }).ssl).toBe('require')
  })

  it('keeps an encoded password intact', () => {
    expect(buildConnectionConfig('postgres://u:p%40ss@h.example.com/db?x=1', { verify: false }).url).toBe(
      'postgres://u:p%40ss@h.example.com/db',
    )
  })
})

describe('describeDbError', () => {
  const secrets = secretsFromUrl('postgres://appuser:hunter2@db.example.com:5432/postgres')

  it('describes the innermost cause and removes host, user, password and addresses', () => {
    const root = Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432 to db.example.com as appuser hunter2'), {
      code: 'ECONNREFUSED',
    })
    const wrapped = Object.assign(new Error('Failed query: select 1 params: '), { cause: root })
    const line = describeDbError(wrapped, secrets)
    expect(line).toContain('code=ECONNREFUSED')
    expect(line).toContain('name=Error')
    for (const leak of ['10.1.2.3', 'db.example.com', 'appuser', 'hunter2', 'Failed query']) {
      expect(line).not.toContain(leak)
    }
  })

  it('copes with a value that is not an error', () => {
    expect(describeDbError('boom', [])).toBe('name=unknown code=none message=boom')
  })

  it('also removes the percent-encoded user and password', () => {
    const encoded = secretsFromUrl('postgres://app%40user:p%40ss%2Fw%3Ard@db.example.com:5432/postgres')
    const err = new Error('auth failed for app%40user with p%40ss%2Fw%3Ard (decoded: app@user p@ss/w:rd)')
    const line = describeDbError(err, encoded)
    for (const leak of ['app%40user', 'p%40ss%2Fw%3Ard', 'app@user', 'p@ss/w:rd']) {
      expect(line).not.toContain(leak)
    }
  })

  it('logs only name and code when the URL cannot be parsed', () => {
    expect(secretsFromUrl('not a url with secret-pw')).toBeNull()
    const err = Object.assign(new Error('could not connect with secret-pw'), { code: 'ECONNREFUSED' })
    const line = describeDbError(err, secretsFromUrl('not a url with secret-pw'))
    expect(line).toBe('name=Error code=ECONNREFUSED')
    expect(line).not.toContain('message')
  })

  it('does not replace a secret shorter than 4 characters', () => {
    const secrets = secretsFromUrl('postgres://u:pw@db.example.com/postgres')
    const line = describeDbError(new Error('permission denied for user u (pw wrong) at db.example.com'), secrets)
    expect(line).toContain('permission denied for user u (pw wrong)')
    expect(line).not.toContain('db.example.com')
  })

  it('treats an unset URL as nothing to hide', () => {
    expect(secretsFromUrl(undefined)).toEqual([])
  })
})
