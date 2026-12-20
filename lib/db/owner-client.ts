// The owner script's database connection (scripts/create-user.ts), in lib/ so that the options it
// hands to postgres.js can be tested like the app's own pool (lib/db/client-tls.test.ts). No server-only
// import and no env access: the caller passes the URL and the validated switch.

import postgres from 'postgres'
import { buildConnectionConfig } from './connection.ts'

export function openOwnerScriptClient(url: string, verifyTls: boolean): postgres.Sql {
  const config = buildConnectionConfig(url, { verify: verifyTls })
  return postgres(config.url, { ssl: config.ssl, prepare: false, max: 1, connect_timeout: 10 })
}
