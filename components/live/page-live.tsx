'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { contentChanged, deferEffect, PAGE_ANNOUNCEMENT, PAGE_DEFERRED_ANNOUNCEMENT, PAUSED_LINE, pollKey } from '@/lib/live/page-poll'
import { start, step, type PollState } from '@/lib/threads/poll'
import { actionRunning, busyIn, findAnchor, focusInOpenDisclosure, focusOnce, restoreAnchor, type Anchor } from './dom'
import { usePoller } from './use-poller'

type Props = {
  /** The stamp route of this page. */
  url: string
  /** What this page was drawn from (read before the page's own data). */
  stamp: string
  /** The header counts this page was drawn with (`forYouKey`); null when they could not be read while it rendered (the poller adopts the first answer's). */
  forYou: string | null
  /** The page's own address, for the Reload link of the no-script line. */
  reload: string
  /** The page's container: the busy rule and the submit check look inside it. */
  root: string
  /** What the scroll anchor is picked from, inside `root`: the page's list items. */
  items: string
  /** The heading focus goes to after "Show new activity". */
  heading: string
  /** The page is also busy while focus is inside an open disclosure of one of its items (the inbox: a Dismiss disclosure or an open confirm). */
  disclosures?: boolean
}

type Refreshing = { at: number; anchor: Anchor | null; focus: boolean }

// How long after our own `router.refresh()` a new stamp still counts as its result. Later than that it is some other redraw.
const REFRESH_WINDOW_MS = 15000

/**
 * Keeps the open board, Decisions page or newest inbox page up to date (specs/features/threads.md, "Pages that refresh"): the card page's
 * poller (`usePoller`) on a stamp of the page, with the header counts in the same answer. It renders the polite region ("This page was
 * updated." after a redraw it started, never after the person's own action), "Show new activity" while a redraw waits behind a form
 * that holds something typed or has focus, the stopped line, and the no-script note. It moves no focus on an automatic redraw. A change
 * of the header counts alone redraws silently, and waits silently while the page is busy.
 */
export function PageLive({ url, stamp, forYou, reload, root, items, heading, disclosures = false }: Props) {
  const router = useRouter()
  const state = useRef<PollState>(start({ stamp: pollKey(stamp, forYou), lastEntry: 0 }))
  const refreshing = useRef<Refreshing | null>(null)
  const announced = useRef(false)
  const [message, setMessage] = useState('')
  const [deferred, setDeferred] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [paused, setPaused] = useState(false)

  // The server drew the page: its stamp is the new baseline. Announced only when this poller asked for the redraw.
  useLayoutEffect(() => {
    const key = pollKey(stamp, forYou)
    const current = state.current.baseline
    if (current.stamp === key) return
    const changed = contentChanged(current.stamp, key)
    const asked = refreshing.current
    refreshing.current = null
    state.current = step(state.current, { type: 'props', stamp: { stamp: key, lastEntry: 0 } })[0]
    announced.current = false
    setDeferred(false)
    if (!asked || Date.now() - asked.at > REFRESH_WINDOW_MS) return
    if (changed) setMessage(PAGE_ANNOUNCEMENT)
    if (asked.focus) focusOnce(document.querySelector<HTMLElement>(heading))
    restoreAnchor(asked.anchor)
  }, [stamp, forYou, heading])

  const doRefresh = useCallback(
    (focus = false) => {
      refreshing.current = { at: Date.now(), anchor: findAnchor(root, items), focus }
      router.refresh()
    },
    [router, root, items],
  )

  usePoller({
    url,
    state,
    busy: () => busyIn(root) || (disclosures && focusInOpenDisclosure(root)),
    submitting: () => actionRunning(root),
    onRefresh: () => doRefresh(),
    onDefer: ({ baselineKey, answeredKey }) => {
      // Only a change of the content shows the button and says so; a change of the header counts alone waits silently.
      const effect = deferEffect(baselineKey, answeredKey, announced.current)
      if (effect.button) setDeferred(true)
      if (effect.say) {
        announced.current = true
        setMessage(PAGE_DEFERRED_ANNOUNCEMENT)
      }
    },
    onPaused: setPaused,
    onSettled: () => {
      announced.current = false
      setDeferred(false)
    },
    onStop: () => setStopped(true),
  })

  const show = useCallback(() => {
    setDeferred(false)
    doRefresh(true)
  }, [doRefresh])

  return (
    <>
      <p aria-live="polite" aria-atomic="true" className="sr-only" data-live-region="">
        {message}
      </p>
      {deferred && !stopped ? (
        <p className="ao-live">
          <button type="button" className="ao-link" onClick={show}>
            Show new activity
          </button>
        </p>
      ) : null}
      {paused && !stopped ? <p className="ao-live">{PAUSED_LINE}</p> : null}
      {stopped ? <p className="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p> : null}
      <noscript>
        <p className="ao-live">
          This page does not update by itself without JavaScript. <a href={reload} className="ao-link">Reload</a> to see changes.
        </p>
      </noscript>
    </>
  )
}
