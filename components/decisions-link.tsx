'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

/**
 * The header's link to the Decisions page, with how many open Decisions this person can pick. The count is a word in a real
 * border (a badge) and a screen reader hears "Decisions, 2 for you to pick" (the link's name; the badge is hidden from it); with none there is no badge and nothing extra is read.
 * It is read on the server when the shell renders, so it is as fresh as the last load, a Decision action or the card page's poll.
 */
export function DecisionsLink({ count, className = '' }: { count: number; className?: string }) {
  const current = usePathname() === '/decisions'
  return (
    <Link
      href="/decisions"
      className={`ao-link ao-link-target ao-decisions-link ${className}`}
      aria-current={current ? 'page' : undefined}
      aria-label={count > 0 ? `Decisions, ${count} for you to pick` : undefined}
    >
      Decisions
      {count > 0 ? (
        <span className="ao-badge ao-badge-stage tabular-nums" aria-hidden="true">
          {count}
        </span>
      ) : null}
    </Link>
  )
}
