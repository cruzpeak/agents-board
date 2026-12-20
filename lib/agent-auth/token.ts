import { createHash, randomBytes } from 'node:crypto'
import { inspect } from 'node:util'

// The agent's bearer token: format, generation, hashing and header parsing. Pure: no database, no server-only
// import, so it is unit tested. Rules: specs/features/agents.md, "Tokens".

/** "aoa_" and 32 random bytes in base64url without padding (43 characters). 47 characters in all. */
export const TOKEN_PATTERN = /^aoa_[A-Za-z0-9_-]{43}$/
export const TOKEN_PREFIX_LENGTH = 12
/** A longer Authorization value is refused before any pattern runs. A token header is 7 + 47 = 54 characters. */
export const AUTHORIZATION_MAX_LENGTH = 200

/** A new token from the system's random source. Nothing inside it means anything (it is not a JWT). */
export function generateToken(): string {
  return `aoa_${randomBytes(32).toString('base64url')}`
}

/**
 * Lowercase hex SHA-256 of the whole token (UTF-8, "aoa_" included). A slow hash is not needed: the secret has 256
 * random bits. No pepper either: it would be one more server secret to lose and protects nothing extra.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** The first 12 characters ("aoa_" and 8 random ones): what a list and an audit row show. 48 of the 256 bits. */
export function tokenPrefix(token: string): string {
  return token.slice(0, TOKEN_PREFIX_LENGTH)
}

const BEARER = /^bearer ([A-Za-z0-9_-]+)$/i

/**
 * The token in an `Authorization` header, or null when the value is not exactly `Bearer <token>`: the scheme in any case
 * (RFC 7235), ONE space, then a string shaped like a token, and nothing else (no second space, no trailing blank or
 * newline, no comma-joined repeat). Anything else is null, which callers answer without a database query.
 */
export function parseBearer(header: string | null | undefined): string | null {
  if (typeof header !== 'string' || header.length > AUTHORIZATION_MAX_LENGTH) return null
  const credential = BEARER.exec(header)?.[1]
  return credential !== undefined && TOKEN_PATTERN.test(credential) ? credential : null
}

const REDACTED = '[redacted]'

/**
 * A secret that is shown once. It keeps the value in a private field, and every way a value is turned into text (`String()`,
 * a template, `JSON.stringify`, `util.inspect`, `console.log`) gives `[redacted]`, so logging or serialising a result that holds
 * one never prints it. The only way to read it is `reveal()`, which the one place that shows it to the owner calls.
 */
export class OneTimeSecret {
  readonly #value: string

  constructor(value: string) {
    this.#value = value
  }

  reveal(): string {
    return this.#value
  }

  toString(): string {
    return REDACTED
  }

  toJSON(): string {
    return REDACTED
  }

  [inspect.custom](): string {
    return REDACTED
  }
}
