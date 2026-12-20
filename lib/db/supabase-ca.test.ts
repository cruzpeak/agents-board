import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SUPABASE_CA_CERTS, SUPABASE_CA_FINGERPRINTS } from './supabase-ca'

const DAY = 24 * 60 * 60 * 1000

// The two expected fingerprints are written here on purpose, separately from SUPABASE_CA_FINGERPRINTS:
// a test that only compares the certificates with a constant in the file being edited would pass
// after a root and its fingerprint were swapped together. Changing a root means changing this test
// on purpose, and the owner compares the new fingerprint with the Supabase dashboard
// (Project Settings, Database, SSL Configuration) before merging.
const EXPECTED_FINGERPRINTS = [
  '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA',
  '5F:9B:77:95:1A:7A:A1:30:3F:9B:58:EE:A9:BF:A8:9E:35:8C:FD:C1:5F:97:86:FF:10:D4:93:0A:72:2C:9A:E2',
]

describe('committed Supabase roots', () => {
  const certs = SUPABASE_CA_CERTS.map((pem) => new X509Certificate(pem))

  it('has the same text in the .ts constant and the .crt file, byte for byte', () => {
    const file = fs.readFileSync(path.join(import.meta.dirname, 'supabase-ca.crt'), 'utf8')
    expect(SUPABASE_CA_CERTS.join('')).toBe(file)
  })

  it('holds exactly the two production roots, each a self-signed CA with the expected fingerprint', () => {
    expect(certs).toHaveLength(2)
    expect(certs.map((c) => c.fingerprint256)).toEqual(EXPECTED_FINGERPRINTS)
    expect([...SUPABASE_CA_FINGERPRINTS]).toEqual(EXPECTED_FINGERPRINTS)
    for (const c of certs) {
      expect(c.ca).toBe(true)
      expect(c.checkIssued(c)).toBe(true)
      expect(c.verify(c.publicKey)).toBe(true)
      expect(c.subject).toContain('CN=Supabase Root 2021 CA')
      expect(c.subject).not.toMatch(/staging/i)
    }
  })

  it('does not include the staging root', () => {
    expect(SUPABASE_CA_FINGERPRINTS).not.toContain('CE:0E:FC:EA:51:5B:10:4C:22:2E:F0:F1:06:1D:73:32:39:6D:BD:78:05:64:27:CD:70:77:9B:FD:31:03:A9:6C')
    expect(fs.readFileSync(path.join(import.meta.dirname, 'supabase-ca.crt'), 'utf8')).not.toContain('PRIVATE KEY')
  })

  // Owner decision D3. Red only when the NEWEST root is within 180 days of expiry: that is the
  // moment to add the next root (docs/tech/database.md, Certificate check, "When the expiry test fires").
  // An older root is only warned about: it is removed after it expires, not before.
  const expiry = (c: X509Certificate) => new Date(c.validTo).getTime()
  const newest = certs.reduce((a, b) => (expiry(a) >= expiry(b) ? a : b))

  it('the newest root expires more than 180 days from now', () => {
    expect(expiry(newest) - Date.now(), `the newest root ${newest.fingerprint256} expires within 180 days: add the next Supabase root`).toBeGreaterThan(180 * DAY)
  })

  it('warns (does not fail) when an older root is within 180 days of expiry or expired', () => {
    for (const c of certs) {
      if (c === newest) continue
      if (expiry(c) - Date.now() <= 180 * DAY) {
        console.warn(`The older root ${c.fingerprint256} expires ${c.validTo} (or has): remove it from supabase-ca.crt, supabase-ca.ts and the fingerprint list once it has expired.`)
      }
    }
    expect(certs.length).toBeGreaterThan(1)
  })
})
