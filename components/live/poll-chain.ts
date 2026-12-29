import { adoptsCounts, FETCH_TIMEOUT_MS, isPaused, nextDelay, pollKey, readLiveBody } from '@/lib/live/page-poll'
import { POLL_MS, step, type PollEvent, type PollOutcome, type PollState } from '@/lib/threads/poll'
import type { MutableRefObject } from 'react'

// The timer chain the card page and the three other live pages share (specs/features/threads.md, "Pages that refresh"): one request at a time,
// none while the tab is hidden, none sooner than POLL_MS after the last one started, a request given up after 15 s, backoff after an
// error, a quiet "paused" signal after three failed polls in a row, and a stop on a 401, 403, 404 or redirect. What a page does with the
// outcome (redraw, wait behind a button, stop) is the caller's, through the callbacks. No React in here: the tests drive it with a faked
// `fetch`, `document` and timers.

export type PollerOptions = {
  /** The stamp route of the page. */
  url: string
  /** The poller's state, owned by the caller (it needs the baseline to tell what its own redraw brought). */
  state: MutableRefObject<PollState>
  /** The card page's answer carries `lastEntry`; one without it is an error there. */
  withLastEntry?: boolean
  /** Something is typed in a form of the page, or focus is in a control the person edits with. */
  busy: () => boolean
  /** A submit is running in the page: it is about to be redrawn by its own action. */
  submitting: () => boolean
  /** The page must be redrawn now (`router.refresh()` and what goes with it). */
  onRefresh: () => void
  /** A change was seen and waits. The caller decides what shows (`deferEffect`): a change of the header counts alone shows nothing. */
  onDefer: (info: { first: boolean; baselineKey: string; answeredKey: string | null }) => void
  /** A redraw is no longer waiting (it happened, or the change undid itself). */
  onSettled: () => void
  /** The poller stopped for good. */
  onStop: () => void
  /** Three polls in a row failed (true), or one answered after that (false). Never announced. */
  onPaused?: (paused: boolean) => void
}

const IDLE_CHECK_MS = 1000

/** Starts the chain. Returns what stops it (the component's cleanup). */
export function runPollChain(getOptions: () => PollerOptions, url: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let cancelled = false
  let inFlight = false
  let lastStart: number | null = null
  let answeredKey: string | null = null
  let failures = 0
  let paused = false
  let controller: AbortController | undefined
  const o = getOptions

  const clear = () => {
    clearTimeout(timer)
    timer = undefined
  }
  // No request starts less than POLL_MS after the previous one started, whatever asked for it.
  const schedule = (ms: number) => {
    clear()
    timer = setTimeout(poll, nextDelay(lastStart, Date.now(), ms))
  }
  const setPaused = (next: boolean) => {
    if (paused === next) return
    paused = next
    o().onPaused?.(next)
  }

  // While a change waits, look every second for the moment the page stops being busy; no request is made for this.
  function watchIdle() {
    if (idleTimer !== undefined) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (cancelled || !o().state.current.pending) return
      const [next, outcome] = step(o().state.current, { type: 'idle', busy: o().busy() })
      o().state.current = next
      if (outcome.do === 'refresh') o().onRefresh()
      else watchIdle()
    }, IDLE_CHECK_MS)
  }

  function apply(event: PollEvent) {
    const [next, outcome]: [PollState, PollOutcome] = step(o().state.current, event)
    o().state.current = next
    switch (outcome.do) {
      case 'wait':
        schedule(outcome.ms)
        break
      case 'refresh':
        o().onSettled()
        o().onRefresh()
        schedule(outcome.ms)
        break
      case 'defer':
        o().onDefer({ first: outcome.first, baselineKey: next.baseline.stamp, answeredKey })
        schedule(outcome.ms)
        watchIdle()
        break
      case 'stop':
        clear()
        o().onSettled()
        o().onStop()
        break
      case 'pause':
        clear()
        break
      case 'now':
        // Visible again: ask at once, unless a request started less than POLL_MS ago (the minimum gap).
        if (nextDelay(lastStart, Date.now(), 0) === 0) void poll()
        else schedule(0)
        break
    }
  }

  async function poll() {
    clear()
    const state = o().state
    if (cancelled || inFlight || state.current.stopped) return
    if (document.hidden) return
    inFlight = true
    lastStart = Date.now()
    const before = state.current.baseline
    let event: PollEvent
    let adopt: PollEvent | null = null
    // A request that has not answered after FETCH_TIMEOUT_MS is given up: an error, like a failed fetch.
    controller = new AbortController()
    const giveUp = setTimeout(() => controller?.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(url, { cache: 'no-store', redirect: 'manual', credentials: 'same-origin', signal: controller.signal })
      if (response.type === 'opaqueredirect' || [401, 403, 404].includes(response.status)) event = { type: 'gone' }
      else if (!response.ok) event = { type: 'error' }
      else {
        // A body of the wrong shape (an older release's answer during a deploy has no `forYou`) is an error, never a change.
        const body = readLiveBody(await response.json(), o().withLastEntry === true)
        if (body) {
          answeredKey = pollKey(body.stamp, body.forYou)
          const stamp = { stamp: answeredKey, lastEntry: body.lastEntry }
          // A page drawn without its counts takes the first answer's counts as its baseline: no redraw, no loop.
          if (adoptsCounts(before.stamp, answeredKey) && before.lastEntry === stamp.lastEntry) adopt = { type: 'props', stamp }
          event = { type: 'answer', stamp, busy: o().busy() }
        } else event = { type: 'error' }
      }
    } catch {
      event = { type: 'error' }
    } finally {
      clearTimeout(giveUp)
    }
    inFlight = false
    if (cancelled) return
    // The tab was hidden while the request ran: keep what it said for the next visible poll, which asks again.
    if (document.hidden) return
    if (event.type === 'error') {
      failures += 1
      if (isPaused(failures)) setPaused(true)
    } else if (event.type === 'answer') {
      failures = 0
      setPaused(false)
    }
    // The page was redrawn (the person's own post) or a submit is running while this request was out: its answer may describe a
    // change the page is about to show, so it is dropped and the next poll decides.
    if (event.type === 'answer' && (state.current.baseline !== before || o().submitting())) {
      schedule(state.current.delay)
      return
    }
    if (adopt && event.type === 'answer') {
      state.current = { ...state.current, delay: POLL_MS }
      apply(adopt)
      return
    }
    apply(event)
  }

  const onVisibility = () => {
    if (document.hidden) apply({ type: 'hidden' })
    else apply({ type: 'visible' })
  }
  document.addEventListener('visibilitychange', onVisibility)
  // A chain that replaces another (a new url) starts with no failures: a paused line the previous chain left showing is taken away.
  o().onPaused?.(false)
  if (!document.hidden) schedule(o().state.current.delay)

  return () => {
    cancelled = true
    clear()
    clearTimeout(idleTimer)
    controller?.abort()
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
