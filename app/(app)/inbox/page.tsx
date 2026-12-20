import { InboxView } from '@/components/inbox/inbox-view'
import { requireUser } from '@/lib/auth/dal'
import { inboxBeforeParam, parseInboxBefore } from '@/lib/notifications/inbox-cursor'
import { inboxDismissedParts, parseDismissed } from '@/lib/notifications/inbox-page'
import { loadInboxItem, loadInboxPage } from '@/lib/notifications/loaders'

export const metadata = { title: 'Inbox - Agents Board' }

type Props = { searchParams: Promise<{ before?: string | string[]; dismissed?: string | string[] }> }

export default async function InboxPage({ searchParams }: Props) {
  await requireUser()
  const { before, dismissed } = await searchParams
  // An address that cannot be read as a position never makes the page fail: it shows the newest items, like an address with none.
  const position = parseInboxBefore(before)
  const page = await loadInboxPage(position ?? undefined)

  // After a dismissal the address names the item; the page states only what the item's own row says, never what the address says.
  const named = parseDismissed(dismissed)
  const note = named ? inboxDismissedParts(await loadInboxItem(named.slug, named.card, named.entry)) : null
  const last = page.items.at(-1)

  return (
    <InboxView
      items={page.items}
      openCount={page.openCount}
      openCountCapped={page.openCountCapped}
      older={position !== null}
      olderHref={page.hasMore && last ? `/inbox?before=${inboxBeforeParam(last.pageCursor)}` : null}
      note={note}
      noteKey={typeof dismissed === 'string' ? dismissed : ''}
    />
  )
}
