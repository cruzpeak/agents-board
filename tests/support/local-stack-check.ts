import { readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'

// The pure checks that keep test tooling on this project's own local Supabase stack.
// Shared by the browser tests (e2e/support/local-stack.ts) and the database tests
// (tests/db/helpers.ts). Test tooling only: app code must not import it.

export const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost'])

export type StackPorts = { api: number; db: number }

/** Reads this project's API and database ports from the text of supabase/config.toml. */
export function readStackPorts(toml: string): StackPorts {
  const port = (section: string): number => {
    const body = new RegExp(`^\\[${section}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(toml)?.[1] ?? ''
    const value = /^port\s*=\s*(\d+)\s*$/m.exec(body)?.[1]
    if (!value) throw new Error(`supabase/config.toml has no port in [${section}]`)
    return Number(value)
  }
  return { api: port('api'), db: port('db') }
}

/** This project's ports, read from supabase/config.toml at the repository root (the working directory of every test runner). */
export function readLocalPorts(): StackPorts {
  return readStackPorts(readFileSync(path.resolve(process.cwd(), 'supabase/config.toml'), 'utf8'))
}

/** Throws unless `value` reaches this project's local database (and nothing else). The message never shows the value. */
export function checkDatabaseUrl(name: string, value: string, ports: StackPorts, what = 'Tests'): void {
  const refuse = () => {
    throw new Error(
      `${name} must look like postgresql://user:password@127.0.0.1:${ports.db}/postgres, with no query string, fragment or second host. ${what} only run against this project's local stack.`,
    )
  }
  // postgres.js reads `?host=`, `?port=` and a second host from the URL, so those
  // shapes are refused outright instead of being reasoned about.
  if (/[?#]/.test(value) || value.split('@').length > 2 || value.includes(',')) refuse()
  // Then check what postgres.js itself would connect to (parsing opens no connection).
  let options: { host: string[]; port: number[]; path: string | false }
  try {
    options = postgres(value, { max: 1 }).options as unknown as typeof options
  } catch {
    return refuse()
  }
  const { host, port, path: socket } = options
  if (
    socket ||
    host.length !== 1 ||
    !LOCAL_HOSTS.has(host[0] as string) ||
    port.length !== 1 ||
    port[0] !== ports.db
  ) {
    refuse()
  }
}


/**
 * The URL the database tests use: `override` (the TEST_DATABASE_URL variable) when given,
 * else this project's default local database. Throws unless it passes `checkDatabaseUrl`.
 */
export function resolveTestDatabaseUrl(override: string | undefined, ports: StackPorts): string {
  const url = override ?? `postgresql://postgres:postgres@127.0.0.1:${ports.db}/postgres`
  checkDatabaseUrl('TEST_DATABASE_URL', url, ports, 'Database tests')
  return url
}

/** The same URL pointing at another database of the same server (used for the throwaway database). */
export function withDatabaseName(url: string, name: string): string {
  const u = new URL(url)
  u.pathname = `/${name}`
  return u.toString()
}
