// The logic of the card page's poller (specs/features/threads.md, "Live updates"), with no browser in it so it can be tested alone. The
// component (`components/card/live-updates.tsx`) feeds it what happened and does what it answers.

export const POLL_MS = 5000
export const MAX_BACKOFF_MS = 60000

export type Stamp = { stamp: string; lastEntry: number }

export type PollState = {
  /** What the page on screen was drawn from. */
  baseline: Stamp
  /** How long to wait before the next request: POLL_MS, doubled after each error up to MAX_BACKOFF_MS. */
  delay: number
  /** A 401, 403, 404 or redirect: no more requests. */
  stopped: boolean
  /** A change was seen but not shown, because the page was busy. Holds the entry number the page showed when it was seen. */
  pending: { lastEntry: number } | null
}

export type PollEvent =
  | { type: 'answer'; stamp: Stamp; busy: boolean }
  | { type: 'error' }
  | { type: 'gone' }
  | { type: 'props'; stamp: Stamp }
  | { type: 'idle'; busy: boolean }
  | { type: 'hidden' }
  | { type: 'visible' }

/** What the component must do next. `wait` says how long before the next request. `announce` only on `refresh` and `defer`. */
export type PollOutcome =
  | { do: 'wait'; ms: number }
  | { do: 'refresh'; ms: number }
  | { do: 'defer'; ms: number; first: boolean }
  | { do: 'stop' }
  /** The tab is hidden: no request until it is visible again. */
  | { do: 'pause' }
  /** The tab is visible again: ask at once, then keep the rhythm. */
  | { do: 'now' }

export const start = (baseline: Stamp): PollState => ({ baseline, delay: POLL_MS, stopped: false, pending: null })

/** One step: the new state and what to do. Pure. */
export function step(state: PollState, event: PollEvent): [PollState, PollOutcome] {
  if (state.stopped) return [state, { do: 'stop' }]
  switch (event.type) {
    case 'gone':
      return [{ ...state, stopped: true, pending: null }, { do: 'stop' }]
    case 'error': {
      const delay = Math.min(state.delay * 2, MAX_BACKOFF_MS)
      return [{ ...state, delay }, { do: 'wait', ms: delay }]
    }
    case 'hidden':
      return [state, { do: 'pause' }]
    case 'visible':
      return [state, { do: 'now' }]
    case 'props':
      // The server drew a new page (the person's own post, a redirect, a refresh): that is the new baseline, and nothing is announced.
      return [{ ...state, baseline: event.stamp, pending: null }, { do: 'wait', ms: state.delay }]
    case 'idle':
      // The page is no longer busy: a change that was deferred is shown now.
      if (state.pending && !event.busy) return [state, { do: 'refresh', ms: state.delay }]
      return [state, { do: 'wait', ms: state.delay }]
    case 'answer': {
      const next = { ...state, delay: POLL_MS }
      if (event.stamp.stamp === state.baseline.stamp && event.stamp.lastEntry === state.baseline.lastEntry) {
        // Back to the baseline (or never left it): nothing to show. A deferred change that undid itself needs no refresh.
        return [{ ...next, pending: null }, { do: 'wait', ms: POLL_MS }]
      }
      if (!event.busy) return [{ ...next, pending: null }, { do: 'refresh', ms: POLL_MS }]
      return [{ ...next, pending: { lastEntry: event.stamp.lastEntry } }, { do: 'defer', ms: POLL_MS, first: state.pending === null }]
    }
  }
}

/** What the polite region says after a refresh this poller started. Never names an author, never assumes the change came from someone else. */
export function announcement(before: number, after: number): string {
  if (after > before) return after === before + 1 ? `New in the thread: m${after}.` : `New in the thread: m${before + 1} to m${after}.`
  return 'This card was updated.'
}

export const DEFERRED_ANNOUNCEMENT = 'New activity on this card. Use Show new activity in the thread to see it.'

// ---------------------------------------------------------------- when the page is busy

/** What the busy rule needs to know about one form control; the component reads it from the DOM. */
export type FieldFacts = {
  tag: 'textarea' | 'select' | 'input' | 'other'
  /** The `type` of an input. */
  type?: string
  value?: string
  defaultValue?: string
  checked?: boolean
  defaultChecked?: boolean
  /** For a select: some option is selected that the server did not select. */
  optionChanged?: boolean
}

const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'number', 'password'])

/** A control a person types in or chooses with: a textarea, a select, a text-like input, a checkbox or a radio. A button, link or summary is not. */
export function isEditable(f: FieldFacts): boolean {
  if (f.tag === 'textarea' || f.tag === 'select') return true
  return f.tag === 'input' && (TEXT_INPUTS.has(f.type ?? '') || f.type === 'checkbox' || f.type === 'radio')
}

/** Something is typed or chosen that the server did not put there. */
export function isDirty(f: FieldFacts): boolean {
  if (f.tag === 'textarea') return f.value !== f.defaultValue
  if (f.tag === 'select') return Boolean(f.optionChanged)
  if (f.tag !== 'input') return false
  if (f.type === 'checkbox' || f.type === 'radio') return f.checked !== f.defaultChecked
  return TEXT_INPUTS.has(f.type ?? '') && f.value !== f.defaultValue
}

/**
 * The page is busy, so a redraw waits, only when redrawing could cost the person something: a form holds a value that is not the
 * server's, or focus is in a control they edit with (`focused`). A focused status note, link, button or summary with nothing typed
 * does not count, and neither does an open `details` with nothing typed.
 */
export function isBusy(fields: FieldFacts[], focused: FieldFacts | null): boolean {
  if (focused && isEditable(focused)) return true
  return fields.some(isDirty)
}
