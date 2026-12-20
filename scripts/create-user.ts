// Creates the first owner: a Supabase Auth account plus the board user and its
// audit row. Run by hand on a trusted machine, never from a web page:
//
//   pnpm create-user
//
// Needs NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY and
// POSTGRES_URL_NON_POOLING. On a terminal, any of them missing from the
// environment is asked for with hidden input, so nothing lands in shell
// history. Everything else is asked on the terminal too; the password is
// hidden, typed twice, never taken from an argument and never printed.
// See docs/tech/sign-in.md.

import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { createClient } from '@supabase/supabase-js'
import { drizzle } from 'drizzle-orm/postgres-js'
import { createOwner, ownerExists, type AuthAdmin } from '../lib/auth/bootstrap-owner.ts'
import {
  SCRIPT_VARIABLES,
  checkOwnerField,
  checkScriptValue,
  databaseTarget,
  type OwnerField,
  type ScriptVariable,
} from '../lib/auth/owner-input.ts'
import {
  AUTH_TIMEOUT_SECONDS,
  authFailureLines,
  authFailureReason,
  databaseFailure,
  databaseFailureLines,
} from '../lib/auth/failure-reasons.ts'
import { secretsFromUrl } from '../lib/db/connection.ts'
import { openOwnerScriptClient } from '../lib/db/owner-client.ts'
import { getOwnerScriptEnv } from '../lib/env.ts'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

if (process.argv.length > 2) {
  fail('This script takes no arguments. It asks for everything on the terminal.')
}

let muted = false
const output = new Writable({
  write(chunk, encoding, callback) {
    if (!muted) process.stdout.write(chunk, encoding)
    callback()
  },
})
const rl = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) })
const lines = rl[Symbol.asyncIterator]()

async function ask(label: string, hidden = false): Promise<string> {
  process.stdout.write(`${label}: `)
  muted = hidden
  const next = await lines.next()
  muted = false
  if (hidden) process.stdout.write('\n')
  if (next.done) fail('\nInput ended before every answer was given.')
  return next.value
}

async function askField(field: OwnerField, label: string): Promise<string> {
  const answer = await ask(label, field === 'password')
  const checked = checkOwnerField(field, answer)
  if (!checked.ok) fail(`Refused: ${checked.message}.`)
  return field === 'password' ? answer : checked.value
}

const PROMPTS: Record<ScriptVariable, string> = {
  NEXT_PUBLIC_SUPABASE_URL: 'Supabase project URL (hidden)',
  SUPABASE_SECRET_KEY: 'Supabase secret key, sb_secret_... (hidden)',
  POSTGRES_URL_NON_POOLING: 'Direct database URL, postgres://... (hidden)',
}

// A value already in the environment is checked; a missing one is asked for on
// a terminal. Values are never printed, and a refusal never quotes them.
async function resolveEnvironment(): Promise<ReturnType<typeof getOwnerScriptEnv>> {
  for (const name of SCRIPT_VARIABLES) {
    let value = process.env[name]
    if (!value) {
      if (!process.stdin.isTTY) fail(`Missing environment variable: ${name}. Run this on a terminal to be asked for it.`)
      value = (await ask(PROMPTS[name], true)).trim()
      process.env[name] = value
    }
    const checked = checkScriptValue(name, value)
    if (!checked.ok) fail(`Refused (${name}): ${checked.message}.`)
  }
  try {
    return getOwnerScriptEnv()
  } catch (error) {
    fail(error instanceof Error ? error.message : 'Invalid environment')
  }
}

async function main(): Promise<void> {
  const env = await resolveEnvironment()
  console.log(`Target: Supabase ${new URL(env.NEXT_PUBLIC_SUPABASE_URL).host}, database ${databaseTarget(env.POSTGRES_URL_NON_POOLING)}`)

  // A hung connection would stay silent for minutes: give up after AUTH_TIMEOUT_SECONDS.
  let authTimedOut = false
  const fetchWithAuthTimeout: typeof fetch = async (input, init) => {
    const timeout = AbortSignal.timeout(AUTH_TIMEOUT_SECONDS * 1000)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    try {
      return await fetch(input, { ...init, signal })
    } catch (error) {
      if (timeout.aborted) authTimedOut = true
      throw error
    }
  }
  const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fetchWithAuthTimeout },
  })
  const authAdmin: AuthAdmin = {
    async createUser(email, password) {
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
      // Throw the AuthError itself: only its status, code and reason words are used, never its message.
      if (error) {
        // The library hides a timeout as a status 0 error; say what it was.
        throw authTimedOut
          ? Object.assign(new Error('timeout'), { name: 'AuthRetryableFetchError', status: 0, code: 'request_timeout' })
          : error
      }
      if (!data.user) throw new Error('create_user_returned_no_user')
      return data.user.id
    },
    async deleteUser(id) {
      const { error } = await admin.auth.admin.deleteUser(id)
      if (error) throw error
    },
  }

  const secrets = secretsFromUrl(env.POSTGRES_URL_NON_POOLING)
  const client = openOwnerScriptClient(env.POSTGRES_URL_NON_POOLING, env.DB_TLS_VERIFY)
  try {
    const db = drizzle(client)
    try {
      if (await ownerExists(db)) fail('An owner already exists. Nothing was created.')
    } catch (error) {
      fail([...databaseFailureLines('checking for an existing owner', databaseFailure(error, secrets)), 'Nothing was created.'].join('\n'))
    }

    const email = await askField('email', 'Email')
    const displayName = await askField('displayName', 'Display name')
    const handle = await askField('handle', 'Handle')
    const password = await askField('password', 'Password (at least 12 characters, hidden)')
    const again = await ask('Repeat password', true)
    if (again !== password) fail('Refused: the two passwords differ.')

    const answer = await ask('Create this owner on the target above? Type "yes"')
    if (answer.trim() !== 'yes') fail('Cancelled. Nothing was created.')

    const result = await createOwner({ admin: authAdmin, db, secrets }, { email, password, displayName, handle })
    if (result.ok) {
      console.log(`Created owner: id=${result.id} handle=${result.handle}`)
      return
    }
    if (result.stage === 'auth') {
      fail(authFailureLines(result.reason ?? authFailureReason(undefined)).join('\n'))
    }
    fail(
      [
        ...databaseFailureLines('creating the board user', result.database ?? { description: 'unknown' }),
        result.authUserRemoved
          ? 'The Auth account that was just created has been removed.'
          : 'The Auth account just created could NOT be removed. Delete it by hand in the Supabase dashboard (Authentication, Users).',
      ].join('\n'),
    )
  } finally {
    await client.end({ timeout: 5 })
  }
}

try {
  await main()
} finally {
  rl.close()
}
