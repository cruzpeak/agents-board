import { describe, expect, it } from 'vitest'
import { explainFailure, type FailureKind } from './production-migrate'

const target = { host: 'h.example.com', port: 5432 }

/** The classification as it was on main, before DB_TLS_VERIFY. */
function mainKind(output: string): FailureKind {
  return /Remote migration versions not found in local migrations directory/i.test(output)
    ? 'history-ahead'
    : /inserted before the last migration/i.test(output)
      ? 'out-of-order'
      : /password authentication failed|SQLSTATE 28P01|SQLSTATE 28000|no pg_hba\.conf|Tenant or user not found/i.test(output)
        ? 'auth'
        : /failed to connect|dial error|DbConnectError|connection refused|i\/o timeout|no such host|network is unreachable|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ENOTFOUND/i.test(output)
          ? 'connect'
          : /SQLSTATE|At statement|^ERROR:/m.test(output)
            ? 'statement'
            : 'other'
}

const CLI_TLS = 'failed to connect to postgres: failed to connect to `host=x user=postgres database=postgres`: tls error (failed to verify certificate: x509: certificate signed by unknown authority)'

const inputs: { name: string; output: string; on: FailureKind }[] = [
  { name: 'statement mentioning certificate_id', output: 'At statement: 0\ncreate index on certificates (certificate_id)\nERROR: column "certificate_id" does not exist (SQLSTATE 42703)', on: 'statement' },
  { name: 'statement for a file called certificate', output: 'Applying migration 20261201_certificate_table.sql...\nERROR: relation "certificate" already exists (SQLSTATE 42P07)\nAt statement: 1', on: 'statement' },
  { name: 'a bare certificate word', output: 'something about a certificate happened', on: 'other' },
  { name: 'CLI tls error', output: CLI_TLS, on: 'tls' },
  { name: 'CLI tls error without the word failed to connect', output: 'tls error (unable to verify the first certificate)', on: 'tls' },
  { name: 'SSL_NOT_SUPPORTED', output: 'code=SSL_NOT_SUPPORTED message=server does not support SSL connections', on: 'tls' },
  { name: 'Node altname error', output: 'ERR_TLS_CERT_ALTNAME_INVALID Hostname/IP does not match certificate\'s altnames', on: 'tls' },
  { name: 'Node leaf error', output: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE unable to verify the first certificate', on: 'tls' },
  { name: 'CLI ssl wording', output: 'There was an error establishing an SSL connection', on: 'tls' },
  { name: 'expired', output: 'CERT_HAS_EXPIRED certificate has expired', on: 'tls' },
  { name: 'plain connect failure', output: 'failed to connect to postgres: dial error (connection refused)', on: 'connect' },
  { name: 'auth failure', output: 'password authentication failed for user "postgres" (SQLSTATE 28P01)', on: 'auth' },
  { name: 'history ahead', output: 'Remote migration versions not found in local migrations directory.', on: 'history-ahead' },
]

describe('explainFailure and DB_TLS_VERIFY', () => {
  it('with verification off, kind and text equal main for every input', () => {
    for (const i of inputs) {
      const off = explainFailure(null, i.output, target, [], { verifyTls: false })
      const bare = explainFailure(null, i.output, target)
      expect(off.kind, i.name).toBe(mainKind(i.output))
      expect(off, i.name).toEqual(bare)
      expect(off.lines.join('\n'), i.name).not.toContain('DB_TLS_VERIFY')
    }
  })

  it('the three regressions found in review stay as on main with the switch off', () => {
    expect(explainFailure(null, inputs[0]!.output, target).kind).toBe('statement')
    expect(explainFailure(null, CLI_TLS, target, [], { verifyTls: false }).kind).toBe('connect')
    expect(explainFailure(null, inputs[5]!.output, target, [], { verifyTls: false }).kind).toBe('other')
  })

  it('with verification on, real TLS evidence is tls and nothing else is reclassified', () => {
    for (const i of inputs) {
      const on = explainFailure(null, i.output, target, [], { verifyTls: true })
      expect(on.kind, i.name).toBe(i.on)
    }
  })

  it('never lets a statement output become tls, even if it mentions a TLS word', () => {
    const out = 'At statement: 2\ninsert into notes values (\'tls error x509: certificate\')\nERROR: boom (SQLSTATE 22000)'
    expect(explainFailure(null, out, target, [], { verifyTls: true }).kind).toBe('statement')
  })

  it('does not claim that nothing was changed unless the caller knows', () => {
    const text = explainFailure(null, CLI_TLS, target, [], { verifyTls: true }).lines.join('\n')
    expect(text).not.toContain('Nothing was changed')
    const known = explainFailure(null, CLI_TLS, target, ['Nothing was changed: this was the dry run.'], { verifyTls: true }).lines.join('\n')
    expect(known).toContain('Nothing was changed: this was the dry run.')
  })
})
