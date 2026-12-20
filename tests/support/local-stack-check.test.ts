import { describe, expect, it } from 'vitest'
import { readLocalPorts, resolveTestDatabaseUrl, withDatabaseName } from './local-stack-check'

// The guard of the database tests (tests/db/helpers.ts). No database is touched.

const ports = { api: 55321, db: 55322 }
const refused = (url: string) => expect(() => resolveTestDatabaseUrl(url, ports)).toThrow(/Database tests only run/)

describe('resolveTestDatabaseUrl', () => {
  it('reads this project database port from supabase/config.toml', () => {
    expect(readLocalPorts()).toEqual(ports)
  })

  it('defaults to this project local database', () => {
    expect(resolveTestDatabaseUrl(undefined, ports)).toBe('postgresql://postgres:postgres@127.0.0.1:55322/postgres')
  })

  it('accepts 127.0.0.1 and localhost on this project port', () => {
    expect(resolveTestDatabaseUrl('postgresql://u:p@localhost:55322/postgres', ports)).toContain('localhost')
  })

  it.each([
    ['?host= to another server', 'postgresql://u:p@127.0.0.1:55322/postgres?host=db.example.invalid'],
    ['?port=', 'postgresql://u:p@127.0.0.1:55322/postgres?port=5432'],
    ['a socket path', 'postgresql://u:p@127.0.0.1:55322/postgres?host=/tmp'],
    ['a fragment', 'postgresql://u:p@127.0.0.1:55322/postgres#x'],
    ['another product stack on 54322', 'postgresql://u:p@127.0.0.1:54322/postgres'],
    ['the plain Postgres port', 'postgresql://u:p@127.0.0.1:5432/postgres'],
    ['a hosted host', 'postgresql://u:p@db.abcd.supabase.co:55322/postgres'],
    ['a look-alike host', 'postgresql://u:p@127.0.0.1.example.com:55322/postgres'],
    ['a second host', 'postgresql://u:p@127.0.0.1:55322,db.example.com:5432/postgres'],
    ['a second @', 'postgresql://u:p@evil.example.com@127.0.0.1:55322/postgres'],
    ['0.0.0.0', 'postgresql://u:p@0.0.0.0:55322/postgres'],
    ['no port', 'postgresql://u:p@127.0.0.1/postgres'],
    ['not a URL', 'nonsense'],
  ])('refuses %s', (_label, url) => {
    refused(url)
  })

  it('never puts the URL in the message', () => {
    try {
      resolveTestDatabaseUrl('postgresql://user:secretpw@db.example.com:5432/postgres', ports)
    } catch (e) {
      expect(String(e)).not.toContain('secretpw')
    }
  })
})

describe('withDatabaseName', () => {
  it('changes only the database name', () => {
    expect(withDatabaseName('postgresql://postgres:postgres@127.0.0.1:55322/postgres', 'race_1')).toBe(
      'postgresql://postgres:postgres@127.0.0.1:55322/race_1',
    )
  })
})
