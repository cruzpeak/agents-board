import { describe, expect, it } from 'vitest'
import { safeRedirectPath } from './safe-redirect'

describe('safeRedirectPath', () => {
  it('accepts absolute paths inside the app', () => {
    for (const ok of ['/', '/projects', '/projects/abc?tab=1#top', '/a/b/c', '/%E2%9C%93', '/@name', '/a:b']) {
      expect(safeRedirectPath(ok)).toBe(ok)
    }
  })

  it('falls back for empty and non-string values', () => {
    for (const bad of [undefined, null, '', 42, {}, ['/a'], false]) {
      expect(safeRedirectPath(bad)).toBe('/')
    }
    expect(safeRedirectPath(null, '/home')).toBe('/home')
  })

  it('refuses protocol-relative and absolute URLs', () => {
    for (const bad of [
      '//evil.example',
      '///evil.example',
      'https://evil.example',
      'http://evil.example/x',
      'javascript:alert(1)',
      'data:text/html,x',
      'evil.example',
      'projects',
      ' /projects',
    ]) {
      expect(safeRedirectPath(bad)).toBe('/')
    }
  })

  it('refuses backslashes, raw and encoded', () => {
    for (const bad of ['/\\evil.example', '\\\\evil.example', '/a\\b', '/%5Cevil.example', '/%5cevil.example', '/%255Cevil.example']) {
      expect(safeRedirectPath(bad)).toBe('/')
    }
  })

  it('refuses control characters, raw and encoded', () => {
    for (const bad of [
      '/\t/evil.example',
      '/\n/evil.example',
      '/\r/evil.example',
      '/%09/evil.example',
      '/%0a/evil.example',
      '/%0D/evil.example',
      '/a\u0000b',
      '/a%00b',
      '/a\u007fb',
      '/a\u0085b',
      '/a b',
    ]) {
      expect(safeRedirectPath(bad)).toBe('/')
    }
  })

  it('refuses encoded slashes that decode to a host', () => {
    for (const bad of ['/%2Fevil.example', '/%2fevil.example', '%2F%2Fevil.example', '/%252Fevil.example']) {
      expect(safeRedirectPath(bad)).toBe('/')
    }
  })

  it('refuses paths that resolve to a host once dot segments are applied', () => {
    for (const bad of ['/..//evil.example', '/.//evil.example', '/a/..//evil.example', '/%2E%2E//evil.example', '/%2e//evil.example', '/./..//evil.example']) {
      expect(safeRedirectPath(bad)).toBe('/')
    }
    expect(safeRedirectPath('/a/../b')).toBe('/a/../b')
  })

  it('refuses malformed or endlessly nested encoding', () => {
    expect(safeRedirectPath('/%E0%A4%A')).toBe('/')
    expect(safeRedirectPath('/%25252525252F')).toBe('/')
  })

  it('refuses anything overly long', () => {
    expect(safeRedirectPath(`/${'a'.repeat(511)}`)).toBe(`/${'a'.repeat(511)}`)
    expect(safeRedirectPath(`/${'a'.repeat(512)}`)).toBe('/')
    expect(safeRedirectPath(`/${'a'.repeat(5000)}`, '/home')).toBe('/home')
  })
})
