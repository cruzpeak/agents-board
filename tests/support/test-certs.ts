// Throwaway certificates for the TLS tests, made at test time with the openssl CLI in a temp
// directory that `dispose` deletes. Nothing here is committed: no key, no certificate.
// Fails loudly (never skips) when openssl is missing.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type Leaf = { key: string; cert: string }
export type TestCerts = {
  /** CA "A": its certificate is what the client trusts. */
  caA: string
  /** CA "B": another authority. */
  caB: string
  /** localhost / 127.0.0.1, signed by A. */
  leafA: Leaf
  /** localhost / 127.0.0.1, signed by B. */
  leafB: Leaf
  /** Signed by A, but for another name. */
  leafAWrongName: Leaf
  dispose: () => void
}

function openssl(args: string[], cwd: string): void {
  try {
    execFileSync('openssl', args, { cwd, stdio: 'pipe' })
  } catch (error) {
    const e = error as { code?: string; stderr?: Buffer }
    if (e.code === 'ENOENT') throw new Error('The TLS tests need the openssl command line tool, and it was not found on PATH.')
    throw new Error(`openssl ${args[0]} failed: ${e.stderr?.toString() ?? String(error)}`)
  }
}

export function makeTestCerts(): TestCerts {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-tls-'))
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8')
  const makeCa = (name: string) => {
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.crt`, '-days', '2', '-subj', `/CN=Test CA ${name}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], dir)
  }
  const makeLeaf = (ca: string, name: string, san: string): Leaf => {
    fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\n`)
    openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', '/CN=test leaf'], dir)
    openssl(['x509', '-req', '-in', `${name}.csr`, '-CA', `${ca}.crt`, '-CAkey', `${ca}.key`, '-CAcreateserial', '-out', `${name}.crt`, '-days', '2', '-extfile', `${name}.ext`], dir)
    return { key: read(`${name}.key`), cert: read(`${name}.crt`) }
  }
  try {
    makeCa('A')
    makeCa('B')
    const leafA = makeLeaf('A', 'leafA', 'DNS:localhost,IP:127.0.0.1')
    const leafB = makeLeaf('B', 'leafB', 'DNS:localhost,IP:127.0.0.1')
    const leafAWrongName = makeLeaf('A', 'leafAWrong', 'DNS:other.example.com')
    return { caA: read('A.crt'), caB: read('B.crt'), leafA, leafB, leafAWrongName, dispose: () => fs.rmSync(dir, { recursive: true, force: true }) }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
