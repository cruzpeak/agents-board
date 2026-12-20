import { createHash } from 'node:crypto'
import { Console } from 'node:console'
import { Writable } from 'node:stream'
import { format, inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { AUTHORIZATION_MAX_LENGTH, generateToken, hashToken, OneTimeSecret, parseBearer, TOKEN_PATTERN, tokenPrefix } from './token'

// Every token here is made by generateToken() for this run and kept in memory. None is a real token, and none is printed:
// the assertions compare against the in-memory value and never snapshot it.

describe('generateToken', () => {
  it('has the format aoa_ and 43 base64url characters, 47 in all', () => {
    const token = generateToken()
    expect(token).toMatch(TOKEN_PATTERN)
    expect(token).toMatch(/^aoa_[A-Za-z0-9_-]{43}$/)
    expect(token).toHaveLength(47)
  })

  it('makes 1,000 distinct tokens', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 1000; i++) seen.add(generateToken())
    expect(seen.size).toBe(1000)
  })
})

describe('tokenPrefix and hashToken', () => {
  it('the prefix is the first 12 characters', () => {
    const token = generateToken()
    expect(tokenPrefix(token)).toBe(token.slice(0, 12))
    expect(tokenPrefix(token)).toMatch(/^aoa_[A-Za-z0-9_-]{8}$/)
  })

  it('the hash is 64 lowercase hex characters and equals a hand computation', () => {
    const token = generateToken()
    const hash = hashToken(token)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).toBe(createHash('sha256').update(token, 'utf8').digest('hex'))
  })

  it('hashes the whole string, so the same random part with another prefix hashes differently', () => {
    const token = generateToken()
    expect(hashToken(token)).not.toBe(hashToken(`aob_${token.slice(4)}`))
    expect(hashToken(token)).not.toBe(hashToken(token.slice(4)))
  })
})

describe('parseBearer', () => {
  const token = generateToken()
  const other = generateToken()

  it('accepts Bearer and bearer (the scheme is case-insensitive) with exactly one space', () => {
    expect(parseBearer(`Bearer ${token}`)).toBe(token)
    expect(parseBearer(`bearer ${token}`)).toBe(token)
    expect(parseBearer(`BEARER ${token}`)).toBe(token)
  })

  const refused: [string, string | null | undefined][] = [
    ['null', null],
    ['undefined', undefined],
    ['empty', ''],
    ['Bearer alone', 'Bearer'],
    ['Bearer and a space only', 'Bearer '],
    ['the token with no scheme', token],
    ['Basic', `Basic ${token}`],
    ['Token scheme', `Token ${token}`],
    ['two spaces', `Bearer  ${token}`],
    ['a tab', `Bearer\t${token}`],
    ['a leading space', ` Bearer ${token}`],
    ['a trailing space', `Bearer ${token} `],
    ['a trailing newline', `Bearer ${token}\n`],
    ['a trailing carriage return', `Bearer ${token}\r`],
    ['a comma-joined repeat', `Bearer ${token}, Bearer ${other}`],
    ['two tokens', `Bearer ${token} ${other}`],
    ['the wrong prefix aob_', `Bearer aob_${token.slice(4)}`],
    ['no prefix', `Bearer ${token.slice(4)}`],
    ['one character short', `Bearer ${token.slice(0, -1)}`],
    ['one character long', `Bearer ${token}A`],
    ['a character outside base64url', `Bearer ${token.slice(0, -1)}+`],
    ['a padded base64 value', `Bearer ${token.slice(0, -1)}=`],
    ['a dot in the token', `Bearer ${token.slice(0, -1)}.`],
    ['a 10 KB header', `Bearer ${'A'.repeat(10_000)}`],
    ['a header one character over the limit', `Bearer aoa_${'A'.repeat(AUTHORIZATION_MAX_LENGTH)}`],
  ]
  it.each(refused)('refuses %s', (_name, header) => {
    expect(parseBearer(header)).toBeNull()
  })

  it('refuses a header over the length cap before any pattern runs, and runs the patterns for one at the cap', () => {
    // The result alone cannot show the cap (a long header fails the token pattern anyway), so count the regex executions:
    // RegExp.prototype.exec is what `exec` and `test` both end in.
    const spy = vi.spyOn(RegExp.prototype, 'exec')
    try {
      spy.mockClear()
      expect(parseBearer(`Bearer ${token}`)).toBe(token)
      expect(spy.mock.calls.length, 'a valid header runs the patterns').toBeGreaterThan(0)

      for (const header of ['x'.repeat(AUTHORIZATION_MAX_LENGTH + 1), `Bearer ${'A'.repeat(10_000)}`, `Bearer ${token}${' '.repeat(AUTHORIZATION_MAX_LENGTH)}`]) {
        spy.mockClear()
        expect(parseBearer(header)).toBeNull()
        expect(spy.mock.calls.length, `no pattern for a ${header.length}-character header`).toBe(0)
      }

      spy.mockClear()
      expect(parseBearer('x'.repeat(AUTHORIZATION_MAX_LENGTH))).toBeNull()
      expect(spy.mock.calls.length, 'at the cap the patterns still run').toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('has at least 15 refused shapes', () => {
    expect(refused.length).toBeGreaterThanOrEqual(15)
  })
})

describe('OneTimeSecret', () => {
  const value = generateToken()
  const random = value.slice(4)
  const secret = new OneTimeSecret(value)
  const shows = (text: string) => text.includes(value) || text.includes(random)

  it('gives the value through reveal() only', () => {
    expect(secret.reveal()).toBe(value)
  })

  it('shows [redacted] when turned into text', () => {
    expect(String(secret)).toBe('[redacted]')
    expect(`${secret}`).toBe('[redacted]')
    expect(secret + '').toBe('[redacted]')
    expect(JSON.stringify(secret)).toBe('"[redacted]"')
    expect(JSON.stringify({ result: { token: secret, list: [secret] } })).toBe('{"result":{"token":"[redacted]","list":["[redacted]"]}}')
    expect(inspect(secret)).toBe('[redacted]')
    expect(inspect({ nested: { secret } }, { depth: 5 })).not.toContain(value)
    expect(format('%s %o %O %j', secret, secret, secret, secret)).not.toContain(random)
  })

  it('has no enumerable or own property that holds the value', () => {
    expect(Object.keys(secret)).toEqual([])
    expect(Object.getOwnPropertyNames(secret)).toEqual([])
    expect(shows(JSON.stringify(Object.entries(secret)))).toBe(false)
    expect(shows(inspect(secret, { showHidden: true, depth: 10 }))).toBe(false)
  })

  it('never reaches a console, whichever method prints it', () => {
    let out = ''
    const sink = new Writable({
      write(chunk, _enc, done) {
        out += String(chunk)
        done()
      },
    })
    const console2 = new Console({ stdout: sink, stderr: sink })
    console2.log(secret)
    console2.log({ deep: { secret } })
    console2.error('x', secret)
    console2.info(`${secret}`)
    console2.dir(secret, { depth: 10, showHidden: true })
    console2.table([{ secret }])
    expect(out).toContain('[redacted]')
    expect(shows(out)).toBe(false)
  })
})
