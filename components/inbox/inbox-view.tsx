import Link from 'next/link'
import { StatusNote } from '@/components/card/status-note'
import { LiveUnavailable } from '@/components/live/live-unavailable'
import { PageLive } from '@/components/live/page-live'
import { MemberMark } from '@/components/member-mark'
import { formatWhen } from '@/lib/cards/card-page'
import type { OwnerInboxItem } from '@/lib/notifications/data'
import { dismissInboxItemAction } from '@/lib/notifications/actions'
import { inboxCanParts, inboxCauseParts, inboxConfirm, inboxCountLine, plain, type Segments } from '@/lib/notifications/inbox-page'
import { entryHref } from '@/lib/threads/thread-page'
import { PageNotes, UntilSubmitted } from '@/components/card/use-answer'
import { DismissForm } from './dismiss-form'
import { Sentence } from './segments'

type Props = {
  items: OwnerInboxItem[]
  openCount: number
  openCountCapped: boolean
  /** The address of the next page of older items, or null when there is none. */
  olderHref: string | null
  /** True on an older page (the address had a `before`): the way back to the newest, and "No older items." when it is empty. */
  older: boolean
  /** The sentence after a dismissal, already checked against the item (`inboxDismissedParts`), in parts so names are drawn in their own `bdi`. */
  note?: Segments | null
  /** The address's `dismissed` value, used only as a key so a new dismissal takes focus again (never as content). */
  noteKey?: string
  /** What the poller needs on the newest page: the inbox stamp route, the stamp and header counts the page was drawn from (read before the page). Never given on an older page. */
  live?: { url: string; stamp: string; forYou: string | null; reload: string } | null
}

/**
 * The owner's inbox: what needs him in every project he can see, newest first. This Server Component binds each Dismiss to its
 * project, card and entry, so no client component binds anything (AGENTS.md). Titles, names and project names are plain text, never
 * HTML; no message text is shown (the heading links to the entry, where the Markdown renderer shows it).
 */
export function InboxView({ items, openCount, openCountCapped, olderHref, older, note = null, noteKey = '', live }: Props) {
  const countLine = inboxCountLine({ count: openCount, capped: openCountCapped })
  return (
    <PageNotes resetKey={noteKey}>
    <div className="ao-inbox-page flex flex-col gap-4">
      {/* Only the newest page refreshes itself (decision 53): an older page is a fixed place in a list that moves, and says so. */}
      {older ? (
        <p className="ao-live">This page does not update by itself. Show the newest items to see new ones.</p>
      ) : live ? (
        <PageLive {...live} root=".ao-inbox-page" items="li.ao-inbox-item" heading=".ao-inbox-page h1" disclosures />
      ) : live === null ? (
        <LiveUnavailable />
      ) : null}
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Inbox</h1>
        <p className="text-ink-muted">
          What needs you in every project you can see, newest first. Questions leave by themselves when they are answered or withdrawn, and handoffs when the card moves on. Dismiss the rest when you are done with them.
        </p>
        <p className="text-ink-muted">
          Decisions waiting for you are on the{' '}
          <Link href="/decisions" className="ao-link">
            Decisions page
          </Link>
          .
        </p>
      </header>
      {note ? (
        <UntilSubmitted>
          <StatusNote id="inbox-status" message={plain(note)} resultKey={`${noteKey}|${plain(note)}`}>
            <Sentence parts={note} />
          </StatusNote>
        </UntilSubmitted>
      ) : null}
      {older ? (
        <p>
          <Link href="/inbox" className="ao-link ao-link-target">
            Show the newest items
          </Link>
        </p>
      ) : null}
      {countLine !== null ? <p className="text-meta">{countLine}</p> : older ? null : <p className="ao-empty-box">Nothing in your inbox.</p>}
      {older && items.length === 0 ? <p className="ao-empty-box">No older items.</p> : null}
      {items.length > 0 ? (
        <ol className="ao-inbox">
          {items.map((item) => {
            const m = `m${item.entry.number}`
            const can = inboxCanParts(item)
            const authorWord = item.entry.author.kind === 'agent' ? 'Agent' : 'Person'
            return (
              <li key={item.pageCursor.id} className="ao-surface ao-inbox-item" data-item={`${item.project.slug}/${item.card.number}/${item.entry.number}`}>
                <h2 className="ao-inbox-title">
                  <a href={entryHref(item.project.slug, item.card.number, item.entry.number, null)} className="ao-link">
                    <span className="ao-entry-number">{m}</span> on <span className="ao-entry-number">#{item.card.number}</span> <span dir="auto">{item.card.title}</span>,{' '}
                    <span dir="auto">{item.project.name}</span>
                  </a>
                </h2>
                <p className="ao-inbox-cause">
                  <span>
                    <Sentence parts={inboxCauseParts(item)} />
                  </span>
                  {item.cause === 'question' && item.entry.blocking ? <span className="ao-badge ao-badge-warn ao-badge-limit">Blocking</span> : null}
                  {item.cause === 'handoff' ? (
                    <span className="ao-badge ao-badge-stage">
                      <span className="sr-only">Stage: </span>
                      <span dir="auto">{item.card.stage.name}</span>
                    </span>
                  ) : null}
                </p>
                <p className="ao-entry-meta">
                  <span className="flex items-center gap-1.5">
                    <MemberMark kind={item.entry.author.kind} />
                    <span>
                      <span className="sr-only">{authorWord} </span>
                      <span dir="auto">{item.entry.author.displayName}</span>
                    </span>
                  </span>
                  <time dateTime={item.at.toISOString()}>{formatWhen(item.at)}</time>
                  <span dir="auto">{item.project.name}</span>
                  <span dir="auto">{item.card.stage.name}</span>
                </p>
                {can ? (
                  <p className="ao-inbox-can">
                    <Sentence parts={can} />
                  </p>
                ) : null}
                <DismissForm action={dismissInboxItemAction.bind(null, item.project.slug, item.card.number, item.entry.number)} name={m} card={item.card.number} project={item.project.name} confirm={inboxConfirm(item)} />
              </li>
            )
          })}
        </ol>
      ) : null}
      {olderHref ? (
        <p>
          <Link href={olderHref} className="ao-link ao-link-target">
            Show older items
          </Link>
        </p>
      ) : null}
    </div>
    </PageNotes>
  )
}
