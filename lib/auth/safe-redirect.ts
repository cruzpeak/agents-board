// Decides whether a `next` address may be followed after sign-in. Pure, so it
// can be tested without a server. Pattern adapted from another project's
// safe-redirect helper; the checks run on the raw value and on its fully
// percent-decoded form, so `%255C` cannot hide a backslash.

const MAX_LENGTH = 512
const MAX_DECODE_PASSES = 3

// Backslash (browsers read it as a slash), C0 and C1 control characters
// (browsers drop tab, CR and LF inside a URL, so `/<TAB>/evil` becomes `//evil`),
// and the line and paragraph separators.
const FORBIDDEN = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/

function fullyDecode(raw: string): string | null {
  let current = raw
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      return null
    }
    if (next === current) return current
    current = next
  }
  return null
}

function isInsideApp(candidate: string): boolean {
  if (candidate.length > MAX_LENGTH) return false
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return false
  return !FORBIDDEN.test(candidate)
}

/**
 * Returns `raw` when it is an absolute path inside this app, otherwise `fallback`.
 * Refuses anything with a host or scheme (`//host`, `/\host`, `https://host`),
 * backslashes, control characters, encoded forms of those, and long values.
 */
export function safeRedirectPath(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_LENGTH) return fallback
  const decoded = fullyDecode(raw)
  if (decoded === null) return fallback
  if (!isInsideApp(raw) || !isInsideApp(decoded)) return fallback
  // Last line of defence: the URL parser must keep it on this origin, and the
  // path it resolves to (dot segments applied) must not start with `//`, which a
  // browser would read as a host (`/..//evil.example`, `/.//evil.example`).
  try {
    for (const candidate of [raw, decoded]) {
      const url = new URL(candidate, 'http://app.invalid')
      if (url.origin !== 'http://app.invalid' || url.pathname.startsWith('//')) return fallback
    }
  } catch {
    return fallback
  }
  return raw
}
