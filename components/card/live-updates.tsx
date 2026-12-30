'use client'

import { useRouter } from 'next/navigation'
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { actionRunning, busyIn, findAnchor, focusOnce, restoreAnchor, type Anchor } from '@/components/live/dom'
import { usePoller } from '@/components/live/use-poller'
import { cardAnnouncement, contentChanged, deferEffect, PAUSED_LINE, pollKey } from '@/lib/live/page-poll'
import { DEFERRED_ANNOUNCEMENT, start, step, type PollState } from '@/lib/threads/poll'

type Props = {
  /** The stamp route of this card. */
  url: string
  /** What this page was drawn from (read before the card and the thread). */
  stamp: string
  lastEntry: number
  /** The header counts this page was drawn with (`forYouKey`); a change of them alone redraws the page silently. */
  forYou: string | null
  /** The card page's own address, for the Reload link of the no-script line. */
  reload: string
}

type LiveContext = { message: string; deferred: boolean; stopped: boolean; paused: boolean; show: () => void; reload: string }
const Live = createContext<LiveContext | null>(null)

type Refreshing = { before: number; at: number; anchor: Anchor | null; focus: boolean }

// How long after our own `router.refresh()` a new stamp still counts as its result. Later than that it is some other redraw.
const REFRESH_WINDOW_MS = 15000

const ROOT = '.ao-cardpage'

/**
 * Whether redrawing the page now could cost the person something (`isBusy` in lib/threads/poll.ts): a form of the card page holds
 * a value that is not the server's, or focus is in a control they edit with. A form whose element disappears takes its typed text
 * with it, so the refresh waits (specs/features/threads.md, "Live updates").
 */
export function pageIsBusy(): boolean {
  return busyIn(ROOT)
}

/**
 * After a redraw the person asked for (Show new activity), focus goes to the first new entry's heading, or to the thread heading when
 * no entry is new. Only that one element is focusable, and only until focus leaves it: no entry has a standing tabindex.
 */
function focusNew(before: number, lastEntry: number) {
  focusOnce((lastEntry > before ? document.querySelector<HTMLElement>(`#m${before + 1} .ao-entry-head`) : null) ?? document.querySelector<HTMLElement>('#thread-heading'))
}

/**
 * Keeps the open card page up to date (specs/features/threads.md, "Live updates"). While the tab is visible it asks the stamp route every five
 * seconds (a chain of timeouts, one request at a time, never sooner than five seconds after the last one started) and, when the stamp
 * is not the one this page was drawn from, redraws the server parts of the page with `router.refresh()`. What the person typed, which
 * `details` are open and where focus is survive (no field is keyed by server data). While a form holds text or has focus the redraw waits
 * behind "Show new activity". A polite region says what appeared after a redraw this poller started, never after the person's own post.
 * A change of the header counts alone redraws the page silently: no sentence and no button.
 */
export function LiveUpdates({ url, stamp, lastEntry, forYou, reload, enabled = true, children }: Props & { enabled?: boolean; children: ReactNode }) {
  const router = useRouter()
  const state = useRef<PollState>(start({ stamp: pollKey(stamp, forYou), lastEntry }))
  const refreshing = useRef<Refreshing | null>(null)
  const announced = useRef(false)
  const [message, setMessage] = useState('')
  const [deferred, setDeferred] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [paused, setPaused] = useState(false)

  // The server drew a page: its stamp is the new baseline. Announced only when this poller asked for it.
  useLayoutEffect(() => {
    const key = pollKey(stamp, forYou)
    const current = state.current.baseline
    if (current.stamp === key && current.lastEntry === lastEntry) return
    const changed = contentChanged(current.stamp, key)
    const asked = refreshing.current
    refreshing.current = null
    state.current = step(state.current, { type: 'props', stamp: { stamp: key, lastEntry } })[0]
    announced.current = false
    setDeferred(false)
    if (!asked || Date.now() - asked.at > REFRESH_WINDOW_MS) return
    const said = cardAnnouncement(asked.before, lastEntry, changed)
    if (said) setMessage(said)
    if (asked.focus) focusNew(asked.before, lastEntry)
    restoreAnchor(asked.anchor)
  }, [stamp, lastEntry, forYou])

  const doRefresh = useCallback(
    (focus = false) => {
      refreshing.current = { before: state.current.baseline.lastEntry, at: Date.now(), anchor: findAnchor(ROOT, '.ao-entry, section[id]'), focus }
      router.refresh()
    },
    [router],
  )

  usePoller({
    url,
    state,
    busy: pageIsBusy,
    submitting: () => actionRunning(ROOT),
    onRefresh: () => doRefresh(),
    withLastEntry: true,
    onDefer: ({ baselineKey, answeredKey }) => {
      // Only a change of the content shows the button and says so; a change of the header counts alone waits silently.
      const effect = deferEffect(baselineKey, answeredKey, announced.current)
      if (effect.button) setDeferred(true)
      if (effect.say) {
        announced.current = true
        setMessage(DEFERRED_ANNOUNCEMENT)
      }
    },
    onPaused: setPaused,
    onSettled: () => {
      announced.current = false
      setDeferred(false)
    },
    onStop: () => setStopped(true),
  }, enabled)

  const show = useCallback(() => {
    setDeferred(false)
    doRefresh(true)
  }, [doRefresh])

  return <Live value={{ message, deferred: deferred && !stopped, stopped, paused: paused && !stopped, show, reload }}>{children}</Live>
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
      {live.paused ? <p className="ao-live">{PAUSED_LINE}</p> : null}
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
