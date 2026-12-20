import { describe, expect, it } from 'vitest'
import { errorBody, errorResponse, unauthorizedResponse, unavailableResponse } from './responses'
import { generateToken, hashToken, tokenPrefix } from './token'

describe('unauthorizedResponse', () => {
  it('is a 401 with the challenge, no-store and a JSON envelope', async () => {
    const res = unauthorizedResponse()
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="agents-board"')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(await res.text())).toEqual({
      error: { code: 'unauthorized', message: 'Send a valid agent token as Authorization: Bearer <token>.' },
    })
  })

  it('does not name a reason: no invalid_token or error= in the challenge', () => {
    expect(unauthorizedResponse().headers.get('www-authenticate')).not.toMatch(/error|invalid_token/i)
  })

  it('has the same body and headers on every call', async () => {
    const [a, b] = [unauthorizedResponse(), unauthorizedResponse()]
    expect(await a.text()).toBe(await b.text())
    expect([...a.headers.entries()]).toEqual([...b.headers.entries()])
  })

  it('holds none of a token, its prefix or its hash', async () => {
    const token = generateToken()
    const text = JSON.stringify([...unauthorizedResponse().headers.entries()]) + (await unauthorizedResponse().text())
    for (const secret of [token, token.slice(4), tokenPrefix(token), hashToken(token)]) expect(text).not.toContain(secret)
  })
})

describe('unavailableResponse', () => {
  it('is a 503 with no-store and a JSON envelope, and no challenge (it is not a failed sign-in)', async () => {
    const res = unavailableResponse()
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('www-authenticate')).toBeNull()
    expect(JSON.parse(await res.text())).toEqual({
      error: { code: 'unavailable', message: 'The board is not reachable. Try again shortly.' },
    })
  })

  it('holds none of a token, its prefix or its hash', async () => {
    const token = generateToken()
    const text = JSON.stringify([...unavailableResponse().headers.entries()]) + (await unavailableResponse().text())
    for (const secret of [token, token.slice(4), tokenPrefix(token), hashToken(token)]) expect(text).not.toContain(secret)
  })
})

describe('errorBody and errorResponse: the one envelope', () => {
  it('builds { error: { code, message, ...details } } with no-store and JSON, and any extra header', async () => {
    const res = errorResponse(409, 'stale', 'Read it again.', { currentVersion: 4 }, { 'Retry-After': '3' })
    expect(res.status).toBe(409)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('retry-after')).toBe('3')
    expect(JSON.parse(await res.text())).toEqual({ error: { code: 'stale', message: 'Read it again.', currentVersion: 4 } })
    expect(errorBody('x', 'y')).toBe('{"error":{"code":"x","message":"y"}}')
  })

  it('never lets a detail replace the code or the message', () => {
    const body = JSON.parse(errorBody('real-code', 'real message', { code: 'fake', message: 'fake', other: 1 })) as { error: Record<string, unknown> }
    expect(body.error).toEqual({ code: 'real-code', message: 'real message', other: 1 })
    expect(Object.keys(body.error)).toEqual(['code', 'message', 'other'])
  })

  it('keeps the 401 and the 503 byte for byte what task A3 sent', async () => {
    const unauthorized = unauthorizedResponse()
    expect(await unauthorized.text()).toBe('{"error":{"code":"unauthorized","message":"Send a valid agent token as Authorization: Bearer <token>."}}')
    expect(Object.fromEntries(unauthorizedResponse().headers.entries())).toEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'www-authenticate': 'Bearer realm="agents-board"',
    })
    expect(await unavailableResponse().text()).toBe('{"error":{"code":"unavailable","message":"The board is not reachable. Try again shortly."}}')
    expect(Object.fromEntries(unavailableResponse().headers.entries())).toEqual({ 'cache-control': 'no-store', 'content-type': 'application/json' })
  })
})
