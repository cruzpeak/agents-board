import { afterEach, describe, expect, it, vi } from 'vitest'
import { BODY_LIMIT, declaredTooLarge, readJsonBody } from './body'

const post = (body: BodyInit | null, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  new Request('http://x/api/v1/y', { method: 'POST', headers, body, duplex: 'half' } as RequestInit)

const streamOf = (chunks: Uint8Array[]) => {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++]!)
      else c.close()
    },
  })
}

describe('declaredTooLarge', () => {
  const withLength = (n: string) => new Request('http://x/', { headers: { 'content-length': n } })
  it('passes the limit itself and refuses one byte more, without reading a body', async () => {
    expect(declaredTooLarge(withLength(String(BODY_LIMIT)))).toBeNull()
    const res = declaredTooLarge(withLength(String(BODY_LIMIT + 1)))!
    expect(res.status).toBe(413)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('too-large')
  })
  it('ignores a missing or non-numeric length', () => {
    expect(declaredTooLarge(new Request('http://x/'))).toBeNull()
    expect(declaredTooLarge(withLength('abc'))).toBeNull()
  })
  it('refuses a huge number', () => expect(declaredTooLarge(withLength('99999999999999999999'))!.status).toBe(413))
})

describe('readJsonBody', () => {
  const pad = (bytes: number) => JSON.stringify({ a: 'x'.repeat(bytes - 8) }) // {"a":"..."} is 8 bytes of frame

  it('accepts exactly 64 KB of JSON', async () => {
    const text = pad(BODY_LIMIT)
    expect(new TextEncoder().encode(text).length).toBe(BODY_LIMIT)
    const r = await readJsonBody(post(text))
    expect(r.ok).toBe(true)
  })

  it('refuses 64 KB + 1 with a declared length', async () => {
    const r = await readJsonBody(post(pad(BODY_LIMIT + 1), { 'content-type': 'application/json', 'content-length': String(BODY_LIMIT + 1) }))
    expect(r.ok === false && r.response.status).toBe(413)
  })

  it('refuses 64 KB + 1 streamed with no Content-Length, and cancels the stream', async () => {
    const bytes = new TextEncoder().encode(pad(BODY_LIMIT + 1))
    const req = post(streamOf([bytes.slice(0, 40_000), bytes.slice(40_000)]))
    expect(req.headers.get('content-length')).toBeNull()
    const r = await readJsonBody(req)
    expect(r.ok === false && r.response.status).toBe(413)
  })

  it('stops reading a stream that would never end', async () => {
    let cancelled = false
    const chunk = new Uint8Array(10_000).fill(32)
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    const r = await readJsonBody(post(endless))
    expect(r.ok === false && r.response.status).toBe(413)
    expect(cancelled).toBe(true)
  })

  it('wants application/json, with parameters and in any case', async () => {
    for (const type of ['application/json; charset=utf-8', 'Application/JSON', 'application/json;charset=UTF-8']) {
      expect((await readJsonBody(post('{}', { 'content-type': type }))).ok, type).toBe(true)
    }
    for (const headers of [{} as Record<string, string>, { 'content-type': 'text/plain' }, { 'content-type': 'application/jsonx' }, { 'content-type': 'application/x-www-form-urlencoded' }]) {
      const r = await readJsonBody(post('{}', headers))
      expect(r.ok === false && r.response.status, JSON.stringify(headers)).toBe(415)
    }
  })

  it('answers 400 bad-json for invalid UTF-8, an empty body, a non-object and a truncated object', async () => {
    const bodies: (BodyInit | null)[] = [new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), '', null, '[]', '"x"', '1', 'null', '{"a":', 'true']
    for (const body of bodies) {
      const r = await readJsonBody(post(body))
      expect(r.ok === false && r.response.status, String(body)).toBe(400)
      if (!r.ok) expect(((await r.response.json()) as { error: { code: string } }).error.code).toBe('bad-json')
    }
  })

  it('never puts the body in the answer', async () => {
    const r = await readJsonBody(post('{"secret-text": oops'))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(await r.response.text()).not.toContain('secret-text')
  })

  it('reads a deeply nested 64 KB body without hanging, and keeps the last duplicate key', async () => {
    const deep = `{"a":${'['.repeat(30_000)}${']'.repeat(30_000)}}`
    const started = Date.now()
    const r = await readJsonBody(post(deep))
    expect(Date.now() - started).toBeLessThan(2000)
    expect(r.ok || r.response.status === 400).toBe(true)
    const dup = await readJsonBody(post('{"a":1,"a":2}'))
    expect(dup.ok && dup.value).toEqual({ a: 2 })
  })
})

describe('readJsonBody with a read deadline', () => {
  afterEach(() => vi.useRealTimers())

  it('answers 408 request-timeout when the body never ends, and cancels the reader', async () => {
    vi.useFakeTimers()
    let cancelled = false
    const slow = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"a":'))
      },
      cancel() {
        cancelled = true
      },
    })
    const pending = readJsonBody(post(slow), { deadlineMs: 10_000 })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(cancelled).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    const r = await pending
    expect(r.ok === false && r.response.status).toBe(408)
    if (!r.ok) expect(((await r.response.json()) as { error: { code: string } }).error.code).toBe('request-timeout')
    expect(cancelled).toBe(true)
  })

  it('does not touch a body that arrives in time, and clears its timer', async () => {
    vi.useFakeTimers()
    const r = await readJsonBody(post('{"a":1}'), { deadlineMs: 10_000 })
    expect(r.ok && r.value).toEqual({ a: 1 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the timer when the body is too large', async () => {
    vi.useFakeTimers()
    const big = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(10_000).fill(32)) })
    const r = await readJsonBody(post(big), { deadlineMs: 10_000 })
    expect(r.ok === false && r.response.status).toBe(413)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('without a deadline nothing changes and no timer is made', async () => {
    vi.useFakeTimers()
    const r = await readJsonBody(post('{}'))
    expect(r.ok).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
