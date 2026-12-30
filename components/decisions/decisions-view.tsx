import { PickForm } from '@/components/card/thread-forms'
import { LiveUnavailable } from '@/components/live/live-unavailable'
import { PageLive } from '@/components/live/page-live'
import { StatusNote } from '@/components/card/status-note'
import { PageNotes, UntilSubmitted } from '@/components/card/use-answer'
import { Markdown } from '@/components/markdown'
import { MemberMark } from '@/components/member-mark'
import { formatWhen } from '@/lib/cards/card-page'
import { INBOX_LIMIT, type OpenDecision } from '@/lib/threads/data'
import { pickFromInboxAction } from '@/lib/threads/actions'
import { entryHref } from '@/lib/threads/thread-page'
import { DecisionOptions } from './decision-options'

type Props = {
  items: OpenDecision[]
  hasMore: boolean
  /** The sentence after a pick from this page, already checked against the entry (`inboxNote`). */
  note?: string | null
  /** The address's query string, used only as a key: a new address starts a new epoch for the note (never as content). */
  resetKey?: string
  /** What the poller needs: the Decisions stamp route, the stamp and header counts the page was drawn from (read before the list). */
  live?: { url: string; stamp: string; forYou: string | null; reload: string } | null
}

/**
 * The Decisions page: every open Decision of every project the viewer can see, oldest first, each with its context in full, its
 * options with their trade-offs, and, for someone who holds the Approver role of that project, the pick form. This Server
 * Component binds each pick to its project, card and Decision, so no client component binds anything (AGENTS.md); the numbers
 * are never read from a form.
 */
export function DecisionsView({ items, hasMore, note = null, resetKey = '', live }: Props) {
  return (
    <PageNotes resetKey={resetKey}>
      <div className="ao-decisions-page flex flex-col gap-4">
        {live ? <PageLive {...live} root=".ao-decisions-page" items="li.ao-decision-item" heading=".ao-decisions-page h1" /> : live === null ? <LiveUnavailable /> : null}
        <header className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Decisions</h1>
          <p className="text-ink-muted">Open Decisions in every project you can see, oldest first.</p>
        </header>
        {note ? (
          <UntilSubmitted>
            <StatusNote id="decisions-status" message={note} resultKey={note} />
          </UntilSubmitted>
        ) : null}
        {items.length === 0 ? (
          <p className="ao-empty-box">No open Decisions.</p>
        ) : (
          <ol className="ao-decisions">
            {items.map((d) => {
              const label = `m${d.entry} on #${d.card.number} in ${d.project.name}`
              return (
                <li key={`${d.project.slug}-${d.card.number}-${d.entry}`} className="ao-surface ao-decision-item" data-decision={`${d.project.slug}/${d.card.number}/${d.entry}`}>
                  <h2 className="ao-decision-title">
                    <a href={entryHref(d.project.slug, d.card.number, d.entry, null)} className="ao-link">
                      <span className="ao-entry-number">m{d.entry}</span> on <span className="ao-entry-number">#{d.card.number}</span> <span dir="auto">{d.card.title}</span>, <span dir="auto">{d.project.name}</span>
                    </a>
                  </h2>
                  <p className="ao-entry-meta">
                    <span dir="auto">{d.project.name}</span>
                    <span className="flex items-center gap-1.5">
                      <MemberMark kind={d.askedBy.kind} />
                      <span>
                        <span className="sr-only">Asked by {d.askedBy.kind === 'agent' ? 'agent ' : ''}</span>
                        <span dir="auto">{d.askedBy.displayName}</span>
                      </span>
                    </span>
                    <time dateTime={d.at.toISOString()}>{formatWhen(d.at)}</time>
                    {d.blocking ? <span className="ao-badge ao-badge-warn ao-badge-limit">Blocking</span> : null}
                  </p>
                  <Markdown text={d.context} headingLevel={3} />
                  <DecisionOptions options={d.options} />
                  {d.canPick ? (
                    <PickForm action={pickFromInboxAction.bind(null, d.project.slug, d.card.number, d.entry)} label={label} positions={d.options.map((o) => o.position)} />
                  ) : (
                    <p className="ao-entry-denied">
                      Only a person with the Approver role in <span dir="auto">{d.project.name}</span> can pick an option.
                    </p>
                  )}
                </li>
              )
            })}
          </ol>
        )}
        {hasMore ? <p className="ao-callout ao-callout-info"><span>Showing the oldest {INBOX_LIMIT}. Pick some to see the rest.</span></p> : null}
      </div>
    </PageNotes>
  )
}
