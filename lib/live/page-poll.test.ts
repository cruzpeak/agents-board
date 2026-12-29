import { describe, expect, it } from 'vitest'
import { MAX_BACKOFF_MS, POLL_MS, start, step, type PollEvent, type PollOutcome, type PollState } from '@/lib/threads/poll'
import { adoptsCounts, cardAnnouncement, contentChanged, deferEffect, forYouKey, isPaused, nextDelay, PAUSED_AFTER_FAILURES, pollKey, readLiveBody, UNKNOWN_FOR_YOU } from './page-poll'

describe('forYouKey', () => {
  it('joins the Inbox count, a "+" when it is capped, and the Decisions count', () => {
    expect(forYouKey({ count: 0, capped: false }, 0)).toBe('0.0')
    expect(forYouKey({ count: 1, capped: false }, 0)).toBe('1.0')
    expect(forYouKey({ count: 1000, capped: true }, 0)).toBe('1000+.0')
    expect(forYouKey({ count: 3, capped: false }, 12)).toBe('3.12')
  })

  it('is only digits, an optional "+" and a dot', () => {
    for (const [inbox, decisions] of [[{ count: 0, capped: false }, 0], [{ count: 1000, capped: true }, 12]] as const) {
      expect(forYouKey(inbox, decisions)).toMatch(/^\d+\+?\.\d+$/)
    }
  })
})

describe('pollKey and contentChanged', () => {
  it('puts the stamp and the counts in one string', () => {
    expect(pollKey('abc', '2.1')).toBe('abc|2.1')
  })

  it('says the content changed only when the stamp part differs', () => {
    expect(contentChanged(pollKey('a', '1.0'), pollKey('b', '1.0'))).toBe(true) // stamp only
    expect(contentChanged(pollKey('a', '1.0'), pollKey('a', '2.0'))).toBe(false) // counts only
    expect(contentChanged(pollKey('a', '1.0'), pollKey('b', '2.0'))).toBe(true) // both
    expect(contentChanged(pollKey('a', '1.0'), pollKey('a', '1.0'))).toBe(false) // neither
  })

  it('a card stamp ("1.2.0.<hex>") with a dot in it is still compared as a whole', () => {
    expect(contentChanged(pollKey('1.2.0.ab', '1.0'), pollKey('1.2.0.cd', '1.0'))).toBe(true)
    expect(contentChanged(pollKey('1.2.0.ab', '1.0'), pollKey('1.2.0.ab', '9.9'))).toBe(false)
  })
})

describe('cardAnnouncement', () => {
  it('says what the card poller always said when the content changed', () => {
    expect(cardAnnouncement(3, 4, true)).toBe('New in the thread: m4.')
    expect(cardAnnouncement(3, 3, true)).toBe('This card was updated.')
  })

  it('says nothing when only the header counts changed', () => {
    expect(cardAnnouncement(3, 3, false)).toBe('')
    expect(cardAnnouncement(3, 4, false)).toBe('')
  })
})

describe('nextDelay (the minimum gap)', () => {
  it('waits what was asked when nothing was requested before', () => {
    expect(nextDelay(null, 1000, 0)).toBe(0)
    expect(nextDelay(null, 1000, 5000)).toBe(5000)
  })

  it('a request right after a start waits the remainder of POLL_MS', () => {
    expect(nextDelay(10_000, 12_000, 0)).toBe(POLL_MS - 2000)
    expect(nextDelay(10_000, 10_000, 0)).toBe(POLL_MS)
  })

  it('after POLL_MS has passed it asks at once', () => {
    expect(nextDelay(10_000, 10_000 + POLL_MS, 0)).toBe(0)
    expect(nextDelay(10_000, 99_000, 0)).toBe(0)
  })

  it('is never below what was wanted (a backoff stays a backoff) and never below POLL_MS since the last start', () => {
    expect(nextDelay(10_000, 10_500, 20_000)).toBe(20_000)
    for (let ago = 0; ago <= POLL_MS; ago += 250) expect(ago + nextDelay(10_000, 10_000 + ago, 0)).toBeGreaterThanOrEqual(POLL_MS)
  })
})

describe('readLiveBody', () => {
  it('reads a stamp and forYou, with or without lastEntry', () => {
    expect(readLiveBody({ stamp: 'a', forYou: '1.0' })).toEqual({ stamp: 'a', forYou: '1.0', lastEntry: 0 })
    expect(readLiveBody({ stamp: 'a', forYou: '1.0', lastEntry: 4 })).toEqual({ stamp: 'a', forYou: '1.0', lastEntry: 4 })
    expect(readLiveBody({ stamp: 'a', forYou: '1.0', lastEntry: 4 }, true)).toEqual({ stamp: 'a', forYou: '1.0', lastEntry: 4 })
  })

  it('on the card page a body without lastEntry is an error, never a 0', () => {
    expect(readLiveBody({ stamp: 'a', forYou: '1.0' }, true)).toBeNull()
    expect(readLiveBody({ stamp: 'a', forYou: '1.0', lastEntry: '4' }, true)).toBeNull()
    expect(readLiveBody({ stamp: 'a', forYou: '1.0', lastEntry: -1 }, true)).toBeNull()
    expect(readLiveBody({ stamp: 'a', forYou: '1.0', lastEntry: 1.5 }, true)).toBeNull()
    expect(readLiveBody({ stamp: 'a', forYou: '1.0', lastEntry: null }, true)).toBeNull()
  })

  it('a body of the wrong shape, or an older release\'s without forYou, is null (an error, never a change)', () => {
    expect(readLiveBody({ stamp: 'a' })).toBeNull()
    expect(readLiveBody({ forYou: '1.0' })).toBeNull()
    expect(readLiveBody({ stamp: 1, forYou: '1.0' })).toBeNull()
    expect(readLiveBody({})).toBeNull()
    expect(readLiveBody(null)).toBeNull()
    expect(readLiveBody('x')).toBeNull()
  })
})

describe('deferEffect (a change that waits because the page is busy)', () => {
  it('a content change shows the button and says so once', () => {
    expect(deferEffect(pollKey('a', '1.0'), pollKey('b', '1.0'), false)).toEqual({ button: true, say: true })
    expect(deferEffect(pollKey('a', '1.0'), pollKey('b', '1.0'), true)).toEqual({ button: true, say: false })
    expect(deferEffect(pollKey('a', '1.0'), pollKey('b', '2.0'), false)).toEqual({ button: true, say: true })
  })

  it('a change of the header counts alone waits silently: no button, no sentence', () => {
    expect(deferEffect(pollKey('a', '1.0'), pollKey('a', '2.0'), false)).toEqual({ button: false, say: false })
    expect(deferEffect(pollKey('a', '1.0'), pollKey('a', '1.1'), true)).toEqual({ button: false, say: false })
  })

  it('with no answer seen there is nothing to show', () => {
    expect(deferEffect(pollKey('a', '1.0'), null, false)).toEqual({ button: false, say: false })
  })
})

describe('adoptsCounts (a page drawn without a count)', () => {
  it('has a key with no counts that is not one forYouKey makes', () => {
    expect(pollKey('a', null)).toBe(`a|${UNKNOWN_FOR_YOU}`)
    expect(forYouKey({ count: 0, capped: false }, 0)).not.toBe(UNKNOWN_FOR_YOU)
  })

  it('adopts the first answer\'s counts when the content is the same: no redraw', () => {
    expect(adoptsCounts(pollKey('a', null), pollKey('a', '3.1'))).toBe(true)
  })

  it('does not adopt when the content changed (that is a real change), nor when the counts were known', () => {
    expect(adoptsCounts(pollKey('a', null), pollKey('b', '3.1'))).toBe(false)
    expect(adoptsCounts(pollKey('a', '0.0'), pollKey('a', '3.1'))).toBe(false)
  })
})

describe('isPaused', () => {
  it('is true from the third failed poll in a row', () => {
    expect(PAUSED_AFTER_FAILURES).toBe(3)
    expect([0, 1, 2, 3, 4].map(isPaused)).toEqual([false, false, false, true, true])
  })
})

// The sequence a page goes through, with `step` as it is (lib/threads/poll.ts is unchanged).
describe('a page poller through step', () => {
  const key = (stamp: string, forYou = '0.0') => ({ stamp: pollKey(stamp, forYou), lastEntry: 0 })
  const run = (state: PollState, events: PollEvent[]): [PollState, PollOutcome[]] => {
    const outcomes: PollOutcome[] = []
    for (const event of events) {
      const [next, outcome] = step(state, event)
      state = next
      outcomes.push(outcome)
    }
    return [state, outcomes]
  }

  it('a 503 (an error) never redraws and doubles the wait up to 60 s; a good answer resets it', () => {
    const [state, outcomes] = run(start(key('a')), Array.from({ length: 6 }, () => ({ type: 'error' }) as const))
    expect(outcomes).toEqual([
      { do: 'wait', ms: 10_000 },
      { do: 'wait', ms: 20_000 },
      { do: 'wait', ms: 40_000 },
      { do: 'wait', ms: MAX_BACKOFF_MS },
      { do: 'wait', ms: MAX_BACKOFF_MS },
      { do: 'wait', ms: MAX_BACKOFF_MS },
    ])
    expect(outcomes.some((o) => o.do === 'refresh')).toBe(false)
    const [, [answered]] = run(state, [{ type: 'answer', stamp: key('a'), busy: false }])
    expect(answered).toEqual({ do: 'wait', ms: POLL_MS })
  })

  it('a changed stamp redraws; counts alone also redraw (the page compares the whole key)', () => {
    const [, outcomes] = run(start(key('a', '0.0')), [
      { type: 'answer', stamp: key('b', '0.0'), busy: false },
    ])
    expect(outcomes[0]).toEqual({ do: 'refresh', ms: POLL_MS })
    const [, counts] = run(start(key('a', '0.0')), [{ type: 'answer', stamp: key('a', '1.0'), busy: false }])
    expect(counts[0]).toEqual({ do: 'refresh', ms: POLL_MS })
  })

  it('a 404 stops for good', () => {
    const [state, outcomes] = run(start(key('a')), [{ type: 'gone' }, { type: 'answer', stamp: key('b'), busy: false }])
    expect(outcomes).toEqual([{ do: 'stop' }, { do: 'stop' }])
    expect(state.stopped).toBe(true)
  })

  it('a busy page defers, and redraws when it is no longer busy', () => {
    const [, outcomes] = run(start(key('a')), [
      { type: 'answer', stamp: key('b'), busy: true },
      { type: 'idle', busy: true },
      { type: 'idle', busy: false },
    ])
    expect(outcomes[0]).toMatchObject({ do: 'defer', first: true })
    expect(outcomes[1]).toMatchObject({ do: 'wait' })
    expect(outcomes[2]).toMatchObject({ do: 'refresh' })
  })
})
