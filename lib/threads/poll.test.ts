import { describe, expect, it } from 'vitest'
import { announcement, isBusy, isDirty, isEditable, MAX_BACKOFF_MS, POLL_MS, start, step, type FieldFacts, type PollEvent, type PollState } from './poll'

const base = { stamp: '3.5.1', lastEntry: 5 }
const newer = { stamp: '3.6.1', lastEntry: 6 }

const run = (state: PollState, ...events: PollEvent[]) => {
  let current = state
  const outcomes = []
  for (const e of events) {
    const [next, outcome] = step(current, e)
    current = next
    outcomes.push(outcome)
  }
  return { state: current, outcomes }
}

describe('step', () => {
  it('an equal stamp waits', () => {
    const [, outcome] = step(start(base), { type: 'answer', stamp: { ...base }, busy: false })
    expect(outcome).toEqual({ do: 'wait', ms: POLL_MS })
    // Busy or not makes no difference when nothing changed.
    expect(step(start(base), { type: 'answer', stamp: { ...base }, busy: true })[1]).toEqual({ do: 'wait', ms: POLL_MS })
  })

  it('a new stamp refreshes when the page is not busy and defers when it is', () => {
    expect(step(start(base), { type: 'answer', stamp: newer, busy: false })[1]).toEqual({ do: 'refresh', ms: POLL_MS })
    const [state, outcome] = step(start(base), { type: 'answer', stamp: newer, busy: true })
    expect(outcome).toEqual({ do: 'defer', ms: POLL_MS, first: true })
    expect(state.pending).toEqual({ lastEntry: 6 })
    // The second time it is deferred, it is not "first": the page says it once.
    expect(step(state, { type: 'answer', stamp: newer, busy: true })[1]).toEqual({ do: 'defer', ms: POLL_MS, first: false })
  })

  it('a deferred refresh runs once the page is no longer busy', () => {
    const deferred = step(start(base), { type: 'answer', stamp: newer, busy: true })[0]
    expect(step(deferred, { type: 'idle', busy: true })[1].do).toBe('wait')
    expect(step(deferred, { type: 'idle', busy: false })[1].do).toBe('refresh')
    // Or at the next poll, when it answers while the page is quiet.
    expect(step(deferred, { type: 'answer', stamp: newer, busy: false })[1].do).toBe('refresh')
    // Nothing deferred, nothing to run.
    expect(step(start(base), { type: 'idle', busy: false })[1].do).toBe('wait')
  })

  it('errors back off 5, 10, 20, 40, 60 s and reset on success', () => {
    const waits: number[] = []
    let state = start(base)
    expect(state.delay).toBe(POLL_MS)
    for (let i = 0; i < 6; i++) {
      const [next, outcome] = step(state, { type: 'error' })
      state = next
      if (outcome.do === 'wait') waits.push(outcome.ms)
    }
    expect(waits).toEqual([10000, 20000, 40000, 60000, 60000, 60000])
    expect(waits.at(-1)).toBe(MAX_BACKOFF_MS)
    const [after, outcome] = step(state, { type: 'answer', stamp: { ...base }, busy: false })
    expect(after.delay).toBe(POLL_MS)
    expect(outcome).toEqual({ do: 'wait', ms: POLL_MS })
  })

  it('401, 403, 404 and a redirect stop polling, for good', () => {
    // The component maps all of them to `gone`.
    const { state, outcomes } = run(start(base), { type: 'gone' }, { type: 'answer', stamp: newer, busy: false }, { type: 'visible' })
    expect(state.stopped).toBe(true)
    expect(outcomes.map((o) => o.do)).toEqual(['stop', 'stop', 'stop'])
  })

  it("new props from the page's own post update the baseline and announce nothing", () => {
    const deferred = step(start(base), { type: 'answer', stamp: newer, busy: true })[0]
    const [state, outcome] = step(deferred, { type: 'props', stamp: newer })
    expect(state.baseline).toEqual(newer)
    expect(state.pending).toBeNull()
    expect(outcome.do).toBe('wait')
    // The poll that follows finds the page current.
    expect(step(state, { type: 'answer', stamp: newer, busy: false })[1].do).toBe('wait')
  })

  it('hidden pauses; visible polls at once', () => {
    expect(step(start(base), { type: 'hidden' })[1]).toEqual({ do: 'pause' })
    expect(step(start(base), { type: 'visible' })[1]).toEqual({ do: 'now' })
  })
})

describe('announcement', () => {
  it('names the new entry numbers', () => {
    expect(announcement(14, 15)).toBe('New in the thread: m15.')
    expect(announcement(14, 17)).toBe('New in the thread: m15 to m17.')
  })

  it('says only that the card was updated when no entry is new, and never names an author', () => {
    expect(announcement(5, 5)).toBe('This card was updated.')
    for (const text of [announcement(1, 2), announcement(1, 9), announcement(3, 3)]) expect(text).not.toMatch(/\b(by|from|someone|you|else)\b/i)
  })
})

describe('the busy rule', () => {
  const area = (value: string, defaultValue = ''): FieldFacts => ({ tag: 'textarea', value, defaultValue })
  const input = (type: string, over: Partial<FieldFacts> = {}): FieldFacts => ({ tag: 'input', type, value: '', defaultValue: '', checked: false, defaultChecked: false, ...over })

  it('is busy when a form holds something the server did not put there', () => {
    expect(isBusy([area('typed')], null)).toBe(true)
    expect(isBusy([input('text', { value: 'x' })], null)).toBe(true)
    expect(isBusy([input('checkbox', { checked: true })], null)).toBe(true)
    expect(isBusy([input('radio', { checked: false, defaultChecked: true })], null)).toBe(true)
    expect(isBusy([{ tag: 'select', optionChanged: true }], null)).toBe(true)
  })

  it('is not busy when every field holds what the server put there', () => {
    expect(isBusy([area('same', 'same'), input('text'), input('checkbox'), { tag: 'select', optionChanged: false }, input('hidden', { value: 'v' })], null)).toBe(false)
  })

  it('is busy when focus is in a control that is edited: textarea, select, text-like input, checkbox, radio', () => {
    for (const focused of [area(''), { tag: 'select' } as FieldFacts, input('text'), input('email'), input('checkbox'), input('radio')]) expect(isBusy([], focused)).toBe(true)
  })

  it('is not busy when focus is on a status note, link, button or summary with nothing typed, or nowhere', () => {
    expect(isBusy([], { tag: 'other' })).toBe(false)
    expect(isBusy([], input('submit'))).toBe(false)
    expect(isBusy([], input('button'))).toBe(false)
    expect(isBusy([], null)).toBe(false)
  })

  it('has one rule for dirty and for editable', () => {
    expect(isDirty(input('hidden', { value: 'x' }))).toBe(false)
    expect(isEditable(input('hidden'))).toBe(false)
    expect(isEditable(input('file'))).toBe(false)
  })
})
