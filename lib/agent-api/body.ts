import { edgeResponse } from './errors'

// The size and shape of a request body (specs/features/agents.md, "Bodies"). Decision 45: a request body over 64 KB answers 413. Next puts
// no limit on a route handler's body (and the proxy, whose `proxyClientMaxBodySize` buffers bodies, does not run for `/api/v1/`),
// so the limit is the app's own. Pure: no database and no `server-only`.

export const BODY_LIMIT = 65_536

/**
 * The 413 for a request whose `Content-Length` says it is over the limit, answered before anything is read. It never reads the
 * body. A header that is not all digits is left to Node's HTTP parser, which refuses it before Next (so null here).
 */
export function declaredTooLarge(request: Request): Response | null {
  const length = request.headers.get('content-length')
  if (length === null || !/^[0-9]+$/.test(length)) return null
  return Number(length) > BODY_LIMIT ? edgeResponse('too-large') : null
}

export type JsonBody = { ok: true; value: Record<string, unknown> } | { ok: false; response: Response }

const JSON_TYPE = /^application\/json\s*(;|$)/i

/**
 * The body of a write, as a plain JSON object, or the answer to send instead (task A7; no read calls it). In order:
 * 1. `Content-Type` must be `application/json`, parameters allowed (`; charset=utf-8`), in any case: else 415.
 * 2. A declared length over the limit: 413.
 * 3. The stream is read counting bytes, and cancelled the moment the count passes the limit: 413. A chunked body declares no
 *    length, so this count, not the header, is the guard.
 * 3b. With `deadlineMs`, the whole body must arrive within that time, else the reader is cancelled and the answer is 408.
 * 4. Decoded as strict UTF-8, parsed, and it must be an object (not an array or a scalar): else 400 `bad-json`; so is an empty body.
 * Neither the body nor the parser's message (which quotes the body) ever goes into an answer or a log. A duplicate key keeps the
 * last value (what `JSON.parse` does); a key named `__proto__` becomes an own property, so a caller must not spread it into
 * another object.
 */
export async function readJsonBody(request: Request, options: { deadlineMs?: number } = {}): Promise<JsonBody> {
  const type = request.headers.get('content-type')
  if (type === null || !JSON_TYPE.test(type.trim())) return { ok: false, response: edgeResponse('unsupported-media-type') }
  const tooLarge = declaredTooLarge(request)
  if (tooLarge) return { ok: false, response: tooLarge }

  const chunks: Uint8Array[] = []
  let size = 0
  if (request.body !== null) {
    const reader = request.body.getReader()
    // A body that has not fully arrived in time is cancelled, and a pending read then ends: 408.
    let timedOut = false
    const timer =
      options.deadlineMs === undefined
        ? null
        : setTimeout(() => {
            timedOut = true
            void reader.cancel().catch(() => undefined)
          }, options.deadlineMs)
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (timedOut) return { ok: false, response: edgeResponse('request-timeout') }
        if (done) break
        size += value.byteLength
        if (size > BODY_LIMIT) {
          await reader.cancel().catch(() => undefined)
          return { ok: false, response: edgeResponse('too-large') }
        }
        chunks.push(value)
      }
    } catch {
      if (timedOut) return { ok: false, response: edgeResponse('request-timeout') }
      // The connection broke while reading: there is no body to speak of.
      return { ok: false, response: edgeResponse('bad-json') }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, response: edgeResponse('bad-json') }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, response: edgeResponse('bad-json') }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, response: edgeResponse('bad-json') }
  return { ok: true, value: parsed as Record<string, unknown> }
}
