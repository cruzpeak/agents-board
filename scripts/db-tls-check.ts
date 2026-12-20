// `pnpm db:tls-check`: tells the owner whether the database server certificates verify against the
// Supabase roots committed in lib/db/supabase-ca.ts, and if not, why (chain or host name). Run it
// in your own shell with your own URLs; never paste a production URL into an agent session.
//
//   read -rs POSTGRES_URL; export POSTGRES_URL
//   read -rs POSTGRES_URL_NON_POOLING; export POSTGRES_URL_NON_POOLING
//   pnpm db:tls-check
//
// It takes no arguments (a URL on the command line would land in shell history) and never prints a
// URL, user, password, host or port. It always verifies, whatever DB_TLS_VERIFY says.

import { peekTlsCheckEnv } from '../lib/env.ts'
import { runTlsCheck } from '../lib/db/tls-check.ts'

if (process.argv.length > 2) {
  console.error('Refused: this command takes no arguments. Set POSTGRES_URL and/or POSTGRES_URL_NON_POOLING in the environment instead (read -rs VAR; export VAR).')
  process.exit(1)
}

const env = peekTlsCheckEnv()
const code = await runTlsCheck(
  [
    { name: 'POSTGRES_URL', value: env.POSTGRES_URL },
    { name: 'POSTGRES_URL_NON_POOLING', value: env.POSTGRES_URL_NON_POOLING },
  ],
  { log: (line) => console.log(line) },
)
process.exit(code)
