'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { inboxLinkParts } from '@/lib/notifications/inbox-link'

/**
 * The header's link to the owner's inbox, with how many open items it holds (1000+ when there are more than a thousand). The count is
 * a word in a real border (a badge) and a screen reader hears "Inbox, 3 open items" (the link's name; the badge is hidden from it);
 * with none there is no badge and nothing extra is read. Read on the server when the shell renders, so it is as fresh as the last load
 * or an action of this page.
 */
export function InboxLink({ count, capped, className = '' }: { count: number; capped: boolean; className?: string }) {
  const current = usePathname() === '/inbox'
  const parts = inboxLinkParts({ count, capped })
  return (
    <Link href="/inbox" className={`ao-link ao-link-target ao-decisions-link ${className}`} aria-current={current ? 'page' : undefined} aria-label={parts?.label}>
      Inbox
      {parts ? (
        <span className="ao-badge ao-badge-stage tabular-nums" aria-hidden="true">
          {parts.badge}
        </span>
      ) : null}
    </Link>
  )
}
