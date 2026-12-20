'use client'

import { useRouter } from 'next/navigation'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { announcement, DEFERRED_ANNOUNCEMENT, isBusy, start, step, type FieldFacts, type PollEvent, type PollOutcome, type PollState } from '@/lib/threads/poll'

type Props = {
  /** The stamp route of this card. */
  url: string
  /** What this page was drawn from (read before the card and the thread). */
  stamp: string
  lastEntry: number
  /** The card page's own address, for the Reload link of the no-script line. */
  reload: string
}

type LiveContext = { message: string; deferred: boolean; stopped: boolean; show: () => void; reload: string }
const Live = createContext<LiveContext | null>(null)

type Anchor = { element: Element; top: number }
type Refreshing = { before: number; at: number; anchor: Anchor | null; focus: boolean }

// How long after our own `router.refresh()` a new stamp still counts as its result. Later than that it is some other redraw.
const REFRESH_WINDOW_MS = 15000
const IDLE_CHECK_MS = 1000

function factsOf(el: Element): FieldFacts {
  if (el instanceof HTMLTextAreaElement) return { tag: 'textarea', value: el.value, defaultValue: el.defaultValue }
  if (el instanceof HTMLSelectElement) return { tag: 'select', optionChanged: Array.from(el.options).some((o) => o.selected !== o.defaultSelected) }
  if (el instanceof HTMLInputElement) return { tag: 'input', type: el.type, value: el.value, defaultValue: el.defaultValue, checked: el.checked, defaultChecked: el.defaultChecked }
  return { tag: 'other' }
}

/**
 * Whether redrawing the page now could cost the person something (`isBusy` in lib/threads/poll.ts): a form of the card page holds
 * a value that is not the server's, or focus is in a control they edit with. A form whose element disappears takes its typed text
 * with it, so the refresh waits (specs/features/threads.md, "Live updates").
 */
export function pageIsBusy(): boolean {
  const root = document.querySelector('.ao-cardpage')
  if (!root) return false
  const active = document.activeElement
  const focused = active && active !== document.body && root.contains(active) && active.closest('form') ? factsOf(active) : null
  return isBusy(Array.from(root.querySelectorAll('form textarea, form input, form select')).map(factsOf), focused)
}

/**
 * After a redraw the person asked for (Show new activity), focus goes to the first new entry's heading, or to the thread heading when
 * no entry is new. Only that one element is focusable, and only until focus leaves it: no entry has a standing tabindex.
 */
function focusNew(before: number, lastEntry: number) {
  const target = (lastEntry > before ? document.querySelector<HTMLElement>(`#m${before + 1} .ao-entry-head`) : null) ?? document.querySelector<HTMLElement>('#thread-heading')
  if (!target) return
  target.tabIndex = -1
  target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true })
  target.focus()
}

/** A submit is running in this page (its button is disabled while the action runs): the page is about to be redrawn by that action. */
function actionRunning(): boolean {
  return document.querySelector('.ao-cardpage form button[type="submit"][disabled], .ao-cardpage form button[type="submit"][aria-disabled="true"]') !== null
}

/** The first thing of the thread or the page whose top is at or below the window's top, and where that top is. */
function findAnchor(): Anchor | null {
  const candidates = document.querySelectorAll('.ao-cardpage .ao-entry, .ao-cardpage section[id]')
  for (const element of candidates) {
    const top = element.getBoundingClientRect().top
    if (top >= 0) return { element, top }
  }
  return null
}

/**
 * Keeps the open card page up to date (specs/features/threads.md, "Live updates"). While the tab is visible it asks the stamp route every five
 * seconds (a chain of timeouts, one request at a time) and, when the stamp is not the one this page was drawn from, redraws the
 * server parts of the page with `router.refresh()`. What the person typed, which `details` are open and where focus is survive
 * (no field is keyed by server data). While a form holds text or has focus the redraw waits behind "Show new activity". A polite
 * region says what appeared after a redraw this poller started, never after the person's own post.
 */
export function LiveUpdates({ url, stamp, lastEntry, reload, children }: Props & { children: ReactNode }) {
  const router = useRouter()
  const state = useRef<PollState>(start({ stamp, lastEntry }))
  const refreshing = useRef<Refreshing | null>(null)
  const refresh = useRef<(() => void) | null>(null)
  const [message, setMessage] = useState('')
  const [deferred, setDeferred] = useState(false)
  const [stopped, setStopped] = useState(false)

  // The server drew a page: its stamp is the new baseline. Announced only when this poller asked for it.
  useLayoutEffect(() => {
    const current = state.current.baseline
    if (current.stamp === stamp && current.lastEntry === lastEntry) return
    const asked = refreshing.current
    refreshing.current = null
    state.current = step(state.current, { type: 'props', stamp: { stamp, lastEntry } })[0]
    setDeferred(false)
    if (!asked || Date.now() - asked.at > REFRESH_WINDOW_MS) return
    setMessage(announcement(asked.before, lastEntry))
    if (asked.focus) focusNew(asked.before, lastEntry)
    // Without scroll anchoring (Safari) content moves under the reader: put the anchor back where it was.
    if (asked.anchor && asked.anchor.element.isConnected) {
      const moved = asked.anchor.element.getBoundingClientRect().top - asked.anchor.top
      if (moved !== 0) window.scrollBy(0, moved)
    }
  }, [stamp, lastEntry])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    let inFlight = false

    const clear = () => {
      clearTimeout(timer)
      timer = undefined
    }
    const schedule = (ms: number) => {
      clear()
      timer = setTimeout(poll, ms)
    }

    function doRefresh(focus = false) {
      refreshing.current = { before: state.current.baseline.lastEntry, at: Date.now(), anchor: findAnchor(), focus }
      router.refresh()
    }
    refresh.current = () => doRefresh(true)

    // While a change waits, look every second for the moment the page stops being busy; no request is made for this.
    function watchIdle() {
      if (idleTimer !== undefined) return
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        if (cancelled || !state.current.pending) return
        const [next, outcome] = step(state.current, { type: 'idle', busy: pageIsBusy() })
        state.current = next
        if (outcome.do === 'refresh') doRefresh()
        else watchIdle()
      }, IDLE_CHECK_MS)
    }

    function apply(event: PollEvent) {
      const [next, outcome]: [PollState, PollOutcome] = step(state.current, event)
      state.current = next
      switch (outcome.do) {
        case 'wait':
          schedule(outcome.ms)
          break
        case 'refresh':
          setDeferred(false)
          doRefresh()
          schedule(outcome.ms)
          break
        case 'defer':
          setDeferred(true)
          if (outcome.first) setMessage(DEFERRED_ANNOUNCEMENT)
          schedule(outcome.ms)
          watchIdle()
          break
        case 'stop':
          clear()
          setDeferred(false)
          setStopped(true)
          break
        case 'pause':
          clear()
          break
        case 'now':
          void poll()
          break
      }
    }

    async function poll() {
      clear()
      if (cancelled || inFlight || state.current.stopped) return
      if (document.hidden) return
      inFlight = true
      const before = state.current.baseline
      let event: PollEvent
      try {
        const response = await fetch(url, { cache: 'no-store', redirect: 'manual', credentials: 'same-origin' })
        if (response.type === 'opaqueredirect' || [401, 403, 404].includes(response.status)) event = { type: 'gone' }
        else if (!response.ok) event = { type: 'error' }
        else {
          const body: unknown = await response.json()
          const read = body as { stamp?: unknown; lastEntry?: unknown }
          event =
            typeof read.stamp === 'string' && typeof read.lastEntry === 'number'
              ? { type: 'answer', stamp: { stamp: read.stamp, lastEntry: read.lastEntry }, busy: pageIsBusy() }
              : { type: 'error' }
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
      if (event.type === 'answer' && (state.current.baseline !== before || actionRunning())) {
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
    if (!document.hidden) schedule(state.current.delay)

    return () => {
      cancelled = true
      clear()
      clearTimeout(idleTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      refresh.current = null
    }
  }, [url, router])

  const show = useCallback(() => {
    setDeferred(false)
    refresh.current?.()
  }, [])

  return <Live value={{ message, deferred: deferred && !stopped, stopped, show, reload }}>{children}</Live>
}

/** The polite region (one on the page), the "stopped" line and the no-script note: in the thread header. */
export function LiveStatus() {
  const live = useContext(Live)
  if (!live) return null
  return (
    <>
      <p aria-live="polite" aria-atomic="true" className="sr-only" data-live-region="">
        {live.message}
      </p>
      <ShowNewActivity />
      {live.stopped ? <p className="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p> : null}
      <noscript>
        <p className="ao-live">
          This page does not update by itself without JavaScript. <a href={live.reload} className="ao-link">Reload</a> to see new entries.
        </p>
      </noscript>
    </>
  )
}

/** The "Show new activity" control: shown in the thread header and again above the writing box, only while a redraw waits. */
export function ShowNewActivity() {
  const live = useContext(Live)
  if (!live?.deferred) return null
  return (
    <p className="ao-live">
      <button type="button" className="ao-link" onClick={live.show}>
        Show new activity
      </button>
    </p>
  )
}
