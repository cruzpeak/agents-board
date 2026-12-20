import { OPEN_COUNT_CAP } from './limits'

// The words of the header's Inbox link. Pure and browser-safe (the link is a client component for `aria-current`), so it imports nothing heavy.

export const THOUSANDS = OPEN_COUNT_CAP.toLocaleString('en-US')

/** The badge text (`1000+` when capped) and the link's accessible name; null with nothing open (no badge, nothing extra read). */
export function inboxLinkParts(c: { count: number; capped: boolean }): { badge: string; label: string } | null {
  if (c.capped) return { badge: `${OPEN_COUNT_CAP}+`, label: `Inbox, more than ${THOUSANDS} open items` }
  if (c.count <= 0) return null
  return { badge: String(c.count), label: `Inbox, ${c.count} open ${c.count === 1 ? 'item' : 'items'}` }
}
