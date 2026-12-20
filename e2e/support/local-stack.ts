import { checkDatabaseUrl, LOCAL_HOSTS, readLocalPorts, readStackPorts, type StackPorts } from '../../tests/support/local-stack-check.ts'

export { readStackPorts }

// Settings for the browser tests, and the guard that keeps them on this
// project's local Supabase stack. Browser tests create and change Auth
// accounts, so they must never run against a hosted project or another
// product's local stack. See docs/tech/browser-tests.md.

export const E2E_PORT = 3226
export const E2E_ORIGIN = `http://127.0.0.1:${E2E_PORT}`

export const TEST_OWNER = {
  // `.test` is a reserved top-level domain: this address can never be real.
  email: 'e2e-owner@example.test',
  displayName: 'E2E Owner',
  handle: 'e2e-owner',
} as const

export const REQUIRED_VARIABLES = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SECRET_KEY',
  'POSTGRES_URL',
  'POSTGRES_URL_NON_POOLING',
] as const

export type { StackPorts }

function checkApiUrl(name: string, value: string, ports: StackPorts): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} is not a valid URL`)
  }
  const plain = url.protocol === 'http:' && !url.username && !url.password && !url.search && !url.hash
  if (!plain || !LOCAL_HOSTS.has(url.hostname) || url.port !== String(ports.api) || url.pathname !== '/') {
    throw new Error(
      `${name} must be http://127.0.0.1:${ports.api} (this project's local API). Browser tests only run against it.`,
    )
  }
}


/**
 * Pure part of the guard. Throws unless every variable is set, the API URL is
 * this project's local API, and both database URLs reach this project's local
 * database. Messages name variables, never values.
 */
export function checkLocalStack(env: NodeJS.ProcessEnv, ports: StackPorts): void {
  const missing = REQUIRED_VARIABLES.filter((name) => !env[name])
  if (missing.length > 0) {
    throw new Error(
      `Browser tests need ${missing.join(', ')}. Start the local stack and copy its values into .env.local (docs/tech/browser-tests.md).`,
    )
  }
  checkApiUrl('NEXT_PUBLIC_SUPABASE_URL', env.NEXT_PUBLIC_SUPABASE_URL as string, ports)
  checkDatabaseUrl('POSTGRES_URL', env.POSTGRES_URL as string, ports, 'Browser tests')
  checkDatabaseUrl('POSTGRES_URL_NON_POOLING', env.POSTGRES_URL_NON_POOLING as string, ports, 'Browser tests')
}

export function assertLocalStack(env: NodeJS.ProcessEnv = process.env): void {
  checkLocalStack(env, readLocalPorts())
}
