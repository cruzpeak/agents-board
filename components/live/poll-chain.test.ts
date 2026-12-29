import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FETCH_TIMEOUT_MS, pollKey } from '@/lib/live/page-poll'
import { MAX_BACKOFF_MS, POLL_MS, start, type PollState } from '@/lib/threads/poll'
import { runPollChain, type PollerOptions } from './poll-chain'

// The chain with a faked `fetch`, `document` and timers: what a 503, a request that never answers, three failures in a row, a body of the
// wrong shape, a page drawn without its counts and a tab that comes back soon after a request each do.

type Listener = () => void
const doc = { hidden: false, listeners: [] as Listener[], addEventListener: (_: string, l: Listener) => void doc.listeners.push(l), removeEventListener: (_: string, l: Listener) => void (doc.listeners = doc.listeners.filter((x) => x !== l)) }
const setHidden = (hidden: boolean) => {
  doc.hidden = hidden
  for (const l of doc.listeners) l()
}

const answer = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, type: 'basic', json: async () => body })
const hang = (_url: string, init: RequestInit) =>
  new Promise<never>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError'))))

let fetchMock: ReturnType<typeof vi.fn>
let stop: (() => void) | undefined

function chain(baseline: string, { busy = false, ...over }: Partial<Omit<PollerOptions, 'busy'>> & { busy?: boolean } = {}) {
  const state = { current: start({ stamp: baseline, lastEntry: 0 }) as PollState }
  const calls = { refresh: vi.fn(), defer: vi.fn(), settled: vi.fn(), stop: vi.fn(), paused: vi.fn() }
  const options: PollerOptions = {
    url: '/api/web/x/stamp',
    state,
    busy: () => busy,
    submitting: () => false,
    onRefresh: calls.refresh,
    onDefer: calls.defer,
    onSettled: calls.settled,
    onStop: calls.stop,
    onPaused: calls.paused,
    ...over,
  }
  stop = runPollChain(() => options, options.url)
  return { state, calls }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-29T10:00:00Z'))
  doc.hidden = false
  doc.listeners = []
  fetchMock = vi.fn()
  vi.stubGlobal('document', doc)
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  stop?.()
  stop = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a poll that fails', () => {
  it('a 503 is not a change: no redraw, the wait doubles, and the next answer resets it', async () => {
    const { state, calls } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValueOnce(answer({}, 503))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(calls.refresh).not.toHaveBeenCalled()
    expect(state.current.delay).toBe(2 * POLL_MS)
    fetchMock.mockResolvedValueOnce(answer({ stamp: 'a', forYou: '0.0' }))
    await vi.advanceTimersByTimeAsync(2 * POLL_MS)
    expect(state.current.delay).toBe(POLL_MS)
    expect(calls.refresh).not.toHaveBeenCalled()
  })

  it('a request that never answers is given up after 15 s: an error, and the wait doubles', async () => {
    const { state, calls } = chain(pollKey('a', '0.0'))
    fetchMock.mockImplementation(hang)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1)
    expect(state.current.delay).toBe(POLL_MS) // still waiting for the answer
    await vi.advanceTimersByTimeAsync(1)
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal?.aborted).toBe(true)
    expect(state.current.delay).toBe(2 * POLL_MS)
    expect(calls.refresh).not.toHaveBeenCalled()
  })

  it('backs off to 60 s and no further', async () => {
    const { state } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValue(answer({}, 503))
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS)
    expect(state.current.delay).toBe(MAX_BACKOFF_MS)
  })

  it('the third failed poll in a row says updates are paused, once; the next answer takes the line away; none of it redraws', async () => {
    const { calls } = chain(pollKey('a', '0.0'))
    calls.paused.mockClear() // the start's own "not paused"
    fetchMock.mockResolvedValue(answer({}, 503))
    await vi.advanceTimersByTimeAsync(POLL_MS) // 1st failure
    await vi.advanceTimersByTimeAsync(2 * POLL_MS) // 2nd
    expect(calls.paused).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4 * POLL_MS) // 3rd
    expect(calls.paused).toHaveBeenCalledTimes(1)
    expect(calls.paused).toHaveBeenLastCalledWith(true)
    await vi.advanceTimersByTimeAsync(8 * POLL_MS) // 4th: still one call
    expect(calls.paused).toHaveBeenCalledTimes(1)
    fetchMock.mockResolvedValue(answer({ stamp: 'a', forYou: '0.0' }))
    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS)
    expect(calls.paused).toHaveBeenCalledTimes(2)
    expect(calls.paused).toHaveBeenLastCalledWith(false)
    expect(calls.refresh).not.toHaveBeenCalled()
  })

  it('two failures and an answer in between never pause', async () => {
    const { calls } = chain(pollKey('a', '0.0'))
    calls.paused.mockClear() // the start's own "not paused"
    const ok = answer({ stamp: 'a', forYou: '0.0' })
    const bad = answer({}, 503)
    fetchMock.mockResolvedValueOnce(bad).mockResolvedValueOnce(bad).mockResolvedValueOnce(ok).mockResolvedValueOnce(bad).mockResolvedValueOnce(bad).mockResolvedValue(ok)
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS)
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(6)
    expect(calls.paused).not.toHaveBeenCalled()
  })

  it('a body of the wrong shape (an older release\'s, with no forYou) is an error, not a change', async () => {
    const { state, calls } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValueOnce(answer({ stamp: 'b' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).not.toHaveBeenCalled()
    expect(state.current.delay).toBe(2 * POLL_MS)
  })

  it('a 404 stops for good; no further request', async () => {
    const { calls } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValue(answer({}, 404))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.stop).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * MAX_BACKOFF_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('a chain that starts', () => {
  it('reports "not paused" once, so a paused line the chain before it left showing is taken away', () => {
    const { calls } = chain('k|-')
    expect(calls.paused).toHaveBeenCalledTimes(1)
    expect(calls.paused).toHaveBeenCalledWith(false)
  })
})

describe('what an answer does', () => {
  it('a new stamp redraws', async () => {
    const { calls } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValueOnce(answer({ stamp: 'b', forYou: '0.0' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).toHaveBeenCalledTimes(1)
  })

  it('a change of the counts alone on a busy page defers with both keys (the page decides: nothing is shown)', async () => {
    const { calls, state } = chain(pollKey('a', '0.0'), { busy: true })
    fetchMock.mockResolvedValueOnce(answer({ stamp: 'a', forYou: '1.0' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).not.toHaveBeenCalled()
    expect(calls.defer).toHaveBeenCalledWith({ first: true, baselineKey: pollKey('a', '0.0'), answeredKey: pollKey('a', '1.0') })
    expect(state.current.pending).not.toBeNull()
  })

  it('a page drawn without its counts adopts the first answer\'s: no redraw, now or after', async () => {
    const { state, calls } = chain(pollKey('a', null))
    fetchMock.mockResolvedValue(answer({ stamp: 'a', forYou: '3.1' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).not.toHaveBeenCalled()
    expect(state.current.baseline.stamp).toBe(pollKey('a', '3.1'))
    await vi.advanceTimersByTimeAsync(3 * POLL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(calls.refresh).not.toHaveBeenCalled()
  })

  it('a page drawn without its counts still redraws when the content changed', async () => {
    const { calls } = chain(pollKey('a', null))
    fetchMock.mockResolvedValueOnce(answer({ stamp: 'b', forYou: '3.1' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).toHaveBeenCalledTimes(1)
  })

  it('a page drawn with its counts does not adopt: a change of them redraws', async () => {
    const { calls } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValueOnce(answer({ stamp: 'a', forYou: '3.1' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('the card page (withLastEntry)', () => {
  it('an answer without lastEntry is an error, never a 0: no redraw, the wait doubles', async () => {
    const { state, calls } = chain(pollKey('1.0.0.x', '0.0'), { withLastEntry: true })
    fetchMock.mockResolvedValueOnce(answer({ stamp: '1.0.0.x', forYou: '0.0' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).not.toHaveBeenCalled()
    expect(state.current.delay).toBe(2 * POLL_MS)
  })

  it('an answer with lastEntry is read', async () => {
    const { calls } = chain(pollKey('1.0.0.x', '0.0'), { withLastEntry: true })
    fetchMock.mockResolvedValueOnce(answer({ stamp: '1.0.0.x', forYou: '0.0', lastEntry: 2 }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(calls.refresh).toHaveBeenCalledTimes(1) // the baseline's lastEntry was 0
  })
})

describe('the minimum gap and the hidden tab', () => {
  it('a tab that becomes visible within 5 s of the last request waits for the rest of the gap', async () => {
    chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValue(answer({ stamp: 'a', forYou: '0.0' }))
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    setHidden(true)
    await vi.advanceTimersByTimeAsync(1000)
    setHidden(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(POLL_MS - 2000 - 1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a hidden tab makes no request', async () => {
    chain(pollKey('a', '0.0'))
    setHidden(true)
    await vi.advanceTimersByTimeAsync(10 * POLL_MS)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a tab shown again polls after the 5 s gap even when the backoff was longer', async () => {
    const { state } = chain(pollKey('a', '0.0'))
    fetchMock.mockResolvedValueOnce(answer({}, 503)).mockResolvedValueOnce(answer({}, 503)).mockResolvedValue(answer({ stamp: 'a', forYou: '0.0' }))
    await vi.advanceTimersByTimeAsync(POLL_MS) // fails; wait now 10 s
    await vi.advanceTimersByTimeAsync(2 * POLL_MS) // fails; wait now 20 s
    expect(state.current.delay).toBe(4 * POLL_MS)
    setHidden(true)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    setHidden(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(3) // at once: more than 5 s since the last start
  })
})
