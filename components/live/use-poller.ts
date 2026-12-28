'use client'

import { useEffect, useRef, type MutableRefObject } from 'react'
import { contentChanged, nextDelay, pollKey, readLiveBody } from '@/lib/live/page-poll'
import { step, type PollEvent, type PollOutcome, type PollState } from '@/lib/threads/poll'

// The timer chain the card page and the three other live pages share (specs/features/threads.md, "Pages that refresh"): one request at a time,
// none while the tab is hidden, none sooner than POLL_MS after the last one started, backoff after an error, and a stop on a 401, 403,
// 404 or redirect. What a page does with the outcome (redraw, wait behind a button, stop) is the caller's, through the callbacks.

export type PollerOptions = {
  /** The stamp route of the page. */
  url: string
  /** The poller's state, owned by the caller (it needs the baseline to tell what its own redraw brought). */
  state: MutableRefObject<PollState>
  /** Something is typed in a form of the page, or focus is in a control the person edits with. */
  busy: () => boolean
  /** A submit is running in the page: it is about to be redrawn by its own action. */
  submitting: () => boolean
  /** The page must be redrawn now (`router.refresh()` and what goes with it). */
  onRefresh: () => void
  /** A change was seen and waits. `changed` is false when only the header counts differ: then nothing is shown or said. */
  onDefer: (info: { first: boolean; changed: boolean }) => void
  /** A redraw is no longer waiting (it happened, or the change undid itself). */
  onSettled: () => void
  /** The poller stopped for good. */
  onStop: () => void
}

const IDLE_CHECK_MS = 1000

/** Starts the chain while the component is mounted. Returns nothing: the caller's `onRefresh` is also what a "Show new activity" press calls. */
export function usePoller(options: PollerOptions): void {
  const latest = useRef(options)
  useEffect(() => {
    latest.current = options
  })
  const { url } = options

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    let inFlight = false
    let lastStart: number | null = null
    let answered: string | null = null
    const o = () => latest.current

    const clear = () => {
      clearTimeout(timer)
      timer = undefined
    }
    // No request starts less than POLL_MS after the previous one started, whatever asked for it.
    const schedule = (ms: number) => {
      clear()
      timer = setTimeout(poll, nextDelay(lastStart, Date.now(), ms))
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
        case 'defer': {
          const changed = answered !== null && contentChanged(next.baseline.stamp, answered)
          o().onDefer({ first: outcome.first, changed })
          schedule(outcome.ms)
          watchIdle()
          break
        }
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
      try {
        const response = await fetch(url, { cache: 'no-store', redirect: 'manual', credentials: 'same-origin' })
        if (response.type === 'opaqueredirect' || [401, 403, 404].includes(response.status)) event = { type: 'gone' }
        else if (!response.ok) event = { type: 'error' }
        else {
          // A body of the wrong shape (an older release's answer during a deploy has no `forYou`) is an error, never a change.
          const body = readLiveBody(await response.json())
          if (body) {
            answered = pollKey(body.stamp, body.forYou)
            event = { type: 'answer', stamp: { stamp: answered, lastEntry: body.lastEntry ?? 0 }, busy: o().busy() }
          } else event = { type: 'error' }
        }
      } catch {
        event = { type: 'error' }
      }
      inFlight = false
      if (cancelled) return
      // The tab was hidden while the request ran: keep what it said for the next visible poll, which asks again.
      if (document.hidden) return
      // The page was redrawn (the person's own post) or a submit is running while this request was out: its answer may describe a
      // change the page is about to show, so it is dropped and the next poll decides.
      if (event.type === 'answer' && (state.current.baseline !== before || o().submitting())) {
        schedule(state.current.delay)
        return
      }
      apply(event)
    }

    const onVisibility = () => {
      if (document.hidden) apply({ type: 'hidden' })
      else apply({ type: 'visible' })
    }
    document.addEventListener('visibilitychange', onVisibility)
    if (!document.hidden) schedule(o().state.current.delay)

    return () => {
      cancelled = true
      clear()
      clearTimeout(idleTimer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [url])
}
