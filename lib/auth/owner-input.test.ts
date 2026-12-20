import { describe, expect, it } from 'vitest'
import { checkOwnerField, checkScriptValue, databaseTarget } from './owner-input'

describe('checkScriptValue', () => {
  it('accepts a Supabase URL and refuses other shapes', () => {
    expect(checkScriptValue('NEXT_PUBLIC_SUPABASE_URL', 'https://abcd.supabase.co').ok).toBe(true)
    expect(checkScriptValue('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:55321').ok).toBe(true)
    for (const bad of ['', 'abcd.supabase.co', 'ftp://abcd.supabase.co', 'postgres://u:p@h/db']) {
      expect(checkScriptValue('NEXT_PUBLIC_SUPABASE_URL', bad).ok, bad).toBe(false)
    }
  })

  it('accepts only the new secret key format, and never echoes the value', () => {
    expect(checkScriptValue('SUPABASE_SECRET_KEY', 'sb_secret_abcdefghijklmnopqrstuv').ok).toBe(true)
    for (const bad of ['', 'sb_publishable_abcdefghijklmnopqrstuv', 'eyJhbGciOiJIUzI1NiJ9.legacy.service-role-key', 'sb_secret_x']) {
      const r = checkScriptValue('SUPABASE_SECRET_KEY', bad)
      expect(r.ok, bad).toBe(false)
      if (!r.ok && bad) expect(r.message).not.toContain(bad)
    }
  })

  it('refuses a masked copy of the secret key, without echoing it', () => {
    const masked = ['sb_secret_\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022', 'sb_secret_**************', 'sb_secret_abcdef ghijklmnopqrstuv', 'sb_secret_abcdefghijklmnopqrstuv\n']
    for (const bad of masked) {
      const r = checkScriptValue('SUPABASE_SECRET_KEY', bad)
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.message).toMatch(/masked copy.*copy button/)
        expect(r.message).not.toContain(bad)
      }
    }
  })

  it('accepts only a bare project URL', () => {
    for (const good of ['https://abcd.supabase.co', 'https://abcd.supabase.co/', 'http://localhost:55321', 'http://127.0.0.1:55321/']) {
      expect(checkScriptValue('NEXT_PUBLIC_SUPABASE_URL', good).ok, good).toBe(true)
    }
    for (const bad of [
      'https://abcd.supabase.co/rest/v1/',
      'https://abcd.supabase.co/auth/v1',
      'https://abcd.supabase.co?apikey=topsecret',
      'https://abcd.supabase.co/?x=1',
      'https://abcd.supabase.co/#frag',
      ' https://abcd.supabase.co',
      'https://abcd.supabase.co ',
    ]) {
      const r = checkScriptValue('NEXT_PUBLIC_SUPABASE_URL', bad)
      expect(r.ok, bad).toBe(false)
      if (!r.ok) {
        expect(r.message).toMatch(/bare project URL/)
        expect(r.message).not.toContain('topsecret')
      }
    }
    for (const bad of ['http://abcd.supabase.co', 'http://localhost', 'https://user:pw@abcd.supabase.co', 'https://abc d.supabase.co', 'https://**********.supabase.co']) {
      expect(checkScriptValue('NEXT_PUBLIC_SUPABASE_URL', bad).ok, bad).toBe(false)
    }
  })

  it('accepts a postgres URL and refuses the transaction pooler port', () => {
    expect(checkScriptValue('POSTGRES_URL_NON_POOLING', 'postgres://u:pw@db.example.com:5432/postgres').ok).toBe(true)
    expect(checkScriptValue('POSTGRES_URL_NON_POOLING', 'postgresql://u:pw@db.example.com/postgres').ok).toBe(true)
    const pooler = checkScriptValue('POSTGRES_URL_NON_POOLING', 'postgres://u:topsecret@pooler.example.com:6543/postgres')
    expect(pooler.ok).toBe(false)
    if (!pooler.ok) expect(pooler.message).not.toContain('topsecret')
    for (const bad of ['', 'https://db.example.com', 'not a url']) {
      expect(checkScriptValue('POSTGRES_URL_NON_POOLING', bad).ok, bad).toBe(false)
    }
  })

  it('shows only host and port of a database URL', () => {
    expect(databaseTarget('postgres://u:topsecret@db.example.com:5432/postgres?x=1')).toBe('db.example.com:5432')
    expect(databaseTarget('postgres://u:topsecret@db.example.com/postgres')).toBe('db.example.com:5432')
  })
})

describe('checkOwnerField', () => {
  it('cleans an email', () => {
    expect(checkOwnerField('email', ' Owner@Example.test ')).toEqual({ ok: true, value: 'owner@example.test' })
    expect(checkOwnerField('email', 'nope').ok).toBe(false)
  })

  it('refuses a password shorter than 12 characters, and says so without echoing it', () => {
    const short = checkOwnerField('password', 'elevenchars')
    expect(short.ok).toBe(false)
    if (!short.ok) {
      expect(short.message).toContain('12')
      expect(short.message).not.toContain('elevenchars')
    }
    expect(checkOwnerField('password', 'twelve-chars').ok).toBe(true)
  })

  it('refuses a password over 72 bytes', () => {
    expect(checkOwnerField('password', 'a'.repeat(72)).ok).toBe(true)
    expect(checkOwnerField('password', 'a'.repeat(73)).ok).toBe(false)
    expect(checkOwnerField('password', 'é'.repeat(37)).ok).toBe(false)
  })

  it('follows the database rules for handles', () => {
    for (const ok of ['juan', 'a1', 'j-c_p', 'a'.repeat(32)]) expect(checkOwnerField('handle', ok).ok).toBe(true)
    for (const bad of ['', 'a', 'Juan', '-ab', 'ab-', 'a b', 'a'.repeat(33), 'admin', 'owner', 'me']) {
      expect(checkOwnerField('handle', bad).ok).toBe(false)
    }
  })

  it('needs a display name of 1 to 100 characters', () => {
    expect(checkOwnerField('displayName', '  Juan  ')).toEqual({ ok: true, value: 'Juan' })
    expect(checkOwnerField('displayName', '   ').ok).toBe(false)
    expect(checkOwnerField('displayName', 'x'.repeat(101)).ok).toBe(false)
  })
})
