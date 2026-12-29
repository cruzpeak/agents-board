import { isBusy, type FieldFacts } from '@/lib/threads/poll'

// What the live pages read from the DOM (browser only). `lib/threads/poll.ts` decides from these facts and knows nothing of the DOM.

export function factsOf(el: Element): FieldFacts {
  if (el instanceof HTMLTextAreaElement) return { tag: 'textarea', value: el.value, defaultValue: el.defaultValue }
  if (el instanceof HTMLSelectElement) return { tag: 'select', optionChanged: Array.from(el.options).some((o) => o.selected !== o.defaultSelected) }
  if (el instanceof HTMLInputElement) return { tag: 'input', type: el.type, value: el.value, defaultValue: el.defaultValue, checked: el.checked, defaultChecked: el.defaultChecked }
  return { tag: 'other' }
}

/**
 * Whether redrawing the page now could cost the person something (`isBusy` in lib/threads/poll.ts): a form inside `rootSelector` holds
 * a value that is not the server's, or focus is in a control they edit with. A form whose element disappears takes its typed text
 * with it, so the refresh waits (specs/features/threads.md, "Live updates").
 */
export function busyIn(rootSelector: string): boolean {
  const root = document.querySelector(rootSelector)
  if (!root) return false
  const active = document.activeElement
  const focused = active && active !== document.body && root.contains(active) && active.closest('form') ? factsOf(active) : null
  return isBusy(Array.from(root.querySelectorAll('form textarea, form input, form select')).map(factsOf), focused)
}

/**
 * Focus is inside an open disclosure (`details[open]`, its summary included) of the page. On the inbox that is a Dismiss disclosure
 * or an open, focused confirm: a redraw could take the item, and the confirm with it, from under the person's hands.
 */
export function focusInOpenDisclosure(rootSelector: string): boolean {
  const active = document.activeElement
  if (!active || active === document.body) return false
  return active.closest(`${rootSelector} details[open]`) !== null
}

/** A submit is running in this page (its button is disabled while the action runs): the page is about to be redrawn by that action. */
export function actionRunning(rootSelector: string): boolean {
  return document.querySelector(`${rootSelector} form button[type="submit"][disabled], ${rootSelector} form button[type="submit"][aria-disabled="true"]`) !== null
}

export type Anchor = { element: Element; top: number }

/** The first thing of the page (`itemSelector`, inside `rootSelector`) whose top is at or below the window's top, and where that top is. */
export function findAnchor(rootSelector: string, itemSelector: string): Anchor | null {
  const candidates = document.querySelectorAll(
    itemSelector
      .split(',')
      .map((s) => `${rootSelector} ${s.trim()}`)
      .join(', '),
  )
  for (const element of candidates) {
    const top = element.getBoundingClientRect().top
    if (top >= 0) return { element, top }
  }
  return null
}

/** Without scroll anchoring (Safari) content moves under the reader: puts the anchor back where it was. */
export function restoreAnchor(anchor: Anchor | null): void {
  if (!anchor || !anchor.element.isConnected) return
  const moved = anchor.element.getBoundingClientRect().top - anchor.top
  if (moved !== 0) window.scrollBy(0, moved)
}

/** Focus goes to `target`, made focusable only until it loses focus (no standing tabindex). */
export function focusOnce(target: HTMLElement | null): void {
  if (!target) return
  target.tabIndex = -1
  target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true })
  target.focus()
}
