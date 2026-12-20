import { afterEach, describe, expect, it, vi } from 'vitest'
import { getSupabaseAuthEnv } from './env'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('getSupabaseAuthEnv', () => {
  it('refuses a legacy anon key, names the variable and never echoes the value', () => {
    const legacy = 'eyJhbGciOiJIUzI1NiJ9.legacy-anon-key-payload.signature-part'
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:55321')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', legacy)
    let message = ''
    try {
      getSupabaseAuthEnv()
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY')
    expect(message).toContain('sb_publishable_')
    expect(message).toContain('legacy anon key is not accepted')
    expect(message).not.toContain(legacy)
  })

  it('refuses a missing key and a missing URL by name', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', '')
    expect(() => getSupabaseAuthEnv()).toThrow(/NEXT_PUBLIC_SUPABASE_URL.*NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY|NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY.*NEXT_PUBLIC_SUPABASE_URL/)
  })

  it('accepts a publishable key', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:55321')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_abcdefghijklmnop')
    expect(getSupabaseAuthEnv().NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY).toBe('sb_publishable_abcdefghijklmnop')
  })
})
