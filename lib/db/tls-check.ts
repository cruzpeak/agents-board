// The core of `pnpm db:tls-check` (scripts/db-tls-check.ts): why a database server's certificate
// would or would not verify. Run by the owner in his own shell with his own URLs; no agent holds
// them. No environment access here, so it is tested against a local stand-in server.
//
// Two steps for each URL:
//  1. Look at the certificate. Open TCP, send only the 8-byte SSLRequest, expect "S", start TLS
//     with verification off ONLY to read the presented chain, then close. No startup message, no
//     user name, no password ever goes over that socket.
//  2. The real connection: the app's own code path (buildConnectionConfig with verify on), `select 1`.
// Output never holds the URL, user, password, host or port.

import { X509Certificate, type X509Certificate as Cert } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import postgres from 'postgres'
import { buildConnectionConfig, describeDbError, secretsFromUrl } from './connection.ts'
import { SUPABASE_CA_CERTS } from './supabase-ca.ts'

const SSL_REQUEST = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f])

export type Presented =
  | { tls: false; reason: string }
  | { tls: true; chain: Cert[]; peer: tls.PeerCertificate }

/** Reads the chain the server presents. Sends the SSLRequest only; never a startup message. */
export function presentedChain(host: string, port: number, timeoutMs = 10_000): Promise<Presented> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('timed out while reading the certificate'))
    }, timeoutMs)
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      fn()
    }
    socket.once('error', (e) => finish(() => reject(e)))
    socket.once('connect', () => socket.write(SSL_REQUEST))
    socket.once('data', (buf) => {
      if (buf[0] !== 0x53 /* S */) {
        socket.destroy()
        return finish(() => resolve({ tls: false, reason: 'the server does not offer TLS' }))
      }
      // Verification is off here and only here: this socket is used to read the certificate and is closed.
      const secure = tls.connect({ socket, ...(net.isIP(host) === 0 ? { servername: host } : {}), rejectUnauthorized: false })
      secure.once('error', (e) => {
        socket.destroy()
        finish(() => reject(e))
      })
      secure.once('secureConnect', () => {
        const peer = secure.getPeerCertificate(true)
        const chain: Cert[] = []
        const seen = new Set<string>()
        let cur: tls.DetailedPeerCertificate | undefined = peer
        while (cur && cur.raw && !seen.has(cur.fingerprint256)) {
          seen.add(cur.fingerprint256)
          chain.push(new X509Certificate(cur.raw))
          cur = cur.issuerCertificate
        }
        secure.destroy()
        socket.destroy()
        finish(() => resolve({ tls: true, chain, peer }))
      })
    })
  })
}

/** Which root (index into `roots`) the presented chain verifies against, or null. Checks signatures and dates. */
export function chainRoot(chain: Cert[], roots: readonly string[], now = new Date()): number | null {
  const rootCerts = roots.map((r) => new X509Certificate(r))
  for (let r = 0; r < rootCerts.length; r++) {
    const root = rootCerts[r]!
    for (let i = 0; i < chain.length; i++) {
      const c = chain[i]!
      const linked = chain.slice(0, i + 1).every((x, j) => {
        const next = chain[j + 1]
        if (j === i) return true
        return next !== undefined && x.checkIssued(next) && x.verify(next.publicKey)
      })
      if (!linked) continue
      const anchored = c.fingerprint256 === root.fingerprint256 || (c.checkIssued(root) && c.verify(root.publicKey))
      if (!anchored) continue
      const dates = [...chain.slice(0, i + 1), root].every((x) => new Date(x.validFrom) <= now && now <= new Date(x.validTo))
      if (dates) return r
    }
  }
  return null
}

export type TlsCheckIo = { log: (line: string) => void }

export type CheckOptions = {
  /** Tests only: the authorities for the real connection and the chain check. Production never passes it. */
  ca?: readonly string[]
}

const cn = (subject: string) => /CN=([^\n]+)/.exec(subject)?.[1] ?? 'none'

/** Checks one named URL; prints its lines; returns true only when the real, verified connection worked. */
export async function checkOne(label: string, rawUrl: string, io: TlsCheckIo, opts: CheckOptions = {}): Promise<boolean> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    io.log(`${label}: NOT verified: the value is not a valid URL`)
    return false
  }
  const secrets = secretsFromUrl(rawUrl)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port === '' ? 5432 : Number(url.port)
  const roots = opts.ca ?? SUPABASE_CA_CERTS
  let chain: 'ok' | 'fails' | 'unknown' = 'unknown'
  let hostname: 'ok' | 'mismatch' | 'unknown' = 'unknown'
  try {
    const seen = await presentedChain(host, port)
    if (!seen.tls) {
      io.log(`${label}: ${seen.reason}`)
      chain = 'fails'
    } else {
      const leaf = seen.chain[0]!
      const top = seen.chain[seen.chain.length - 1]!
      const root = chainRoot(seen.chain, roots)
      chain = root === null ? 'fails' : 'ok'
      hostname = tls.checkServerIdentity(host, seen.peer) === undefined ? 'ok' : 'mismatch'
      io.log(`${label}: certificate subject CN=${cn(leaf.subject)}`)
      io.log(`${label}: names ${(leaf.subjectAltName ?? 'none').replace(/\n/g, ', ')}`)
      io.log(`${label}: issuer CN=${cn(leaf.issuer)}, valid to ${leaf.validTo}, top of chain issued by CN=${cn(top.issuer)} (top certificate SHA-256 ${top.fingerprint256})`)
      io.log(`${label}: chain verifies against ${root === null ? 'none of the committed roots' : `committed root ${root + 1} of ${roots.length}`}`)
    }
  } catch (error) {
    io.log(`${label}: could not read the certificate: ${describeDbError(error, secrets)}`)
  }

  const config = buildConnectionConfig(rawUrl, opts.ca ? { verify: true, ca: opts.ca } : { verify: true })
  const sql = postgres(config.url, { ssl: config.ssl, prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql`select 1`
    io.log(`${label}: verified`)
    return true
  } catch (error) {
    io.log(`${label}: NOT verified: chain=${chain} hostname=${hostname} error=${describeDbError(error, secrets)}`)
    io.log(`${label}: Bring this output back to the team. Do not change the check or switch to a weaker mode on your own.`)
    return false
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {})
  }
}

/** Runs the check for every variable that is set. Returns the exit code: 0 only if all verified. */
export async function runTlsCheck(vars: { name: string; value: string | undefined }[], io: TlsCheckIo, opts: CheckOptions = {}): Promise<number> {
  const set = vars.filter((v) => v.value !== undefined && v.value.trim() !== '')
  if (set.length === 0) {
    io.log('Neither POSTGRES_URL nor POSTGRES_URL_NON_POOLING is set. Set one without echoing it, then run the check again:')
    io.log('  read -rs POSTGRES_URL; export POSTGRES_URL')
    io.log('  pnpm db:tls-check')
    return 1
  }
  let ok = true
  for (const v of set) {
    if (!(await checkOne(v.name, v.value!.trim(), io, opts))) ok = false
  }
  return ok ? 0 : 1
}
