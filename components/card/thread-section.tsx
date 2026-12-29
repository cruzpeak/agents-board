import Link from 'next/link'
import {
  answerQuestionAction,
  askDecisionAction,
  pickOptionAction,
  postToThreadAction,
  removeEntryTextAction,
  withdrawDecisionAction,
  withdrawQuestionAction,
} from '@/lib/threads/actions'
import type { Addressees, ThreadEntry, ThreadPage } from '@/lib/threads/data'
import { addresseeOptions, holdsText, threadUrl } from '@/lib/threads/thread-page'
import { LiveUnavailable } from '@/components/live/live-unavailable'
import { LiveStatus, LiveUpdates, ShowNewActivity } from './live-updates'
import { StatusNote } from './status-note'
import { AskDecisionForm, ThreadComposer } from './thread-forms'
import { ThreadEntryView, type EntryTools } from './thread-entry'
import { AnswerScope, UntilSubmitted } from './use-answer'

type Props = {
  slug: string
  cardNumber: number
  page: ThreadPage
  /** The `before` of the address when the page shows earlier entries; null for the latest. */
  before: number | null
  /** The data layer's decision: this person may write in this card's thread (a card that is not archived). */
  canWrite?: boolean
  /** The data layer's decision: this person may remove the text of an entry. */
  canRemove?: boolean
  /** The data layer's decision: this person may pick an option of an open Decision here (the Approver role, a card that is not archived). */
  canPick?: boolean
  /** Whether the project has an Approver role that is not archived: a Decision is asked of it, so without one the form says why it is not offered. */
  hasApproverRole?: boolean
  /** Who is looking: the author of a Decision may withdraw it. */
  viewerId?: string | null
  /** Who a question can be addressed to; read only when `canWrite`. */
  addressees?: Addressees | null
  /** The sentence after an Answer, Withdraw or Remove text, already checked against the entry (`threadNote`). */
  note?: string | null
  /** Changes after each success that leaves the page, so an answer given before it is not shown beside the new note. */
  resetKey?: string
  /** The stamp route, and the stamp and last entry this page was drawn from (read before the thread). */
  live?: { url: string; stamp: string; lastEntry: number; forYou: string | null; reload: string } | null
}

/**
 * The card's thread, oldest entry first: the latest hundred entries, with a link to the ones before them and, on an earlier page,
 * a link back to the latest. At the end of the latest page, the writing box for whoever may write; an earlier page links to it. Open
 * questions offer Answer and Withdraw, and the owner can remove the text of an entry that holds some (specs/features/threads.md).
 *
 * This Server Component binds every action to its card and entry, so no client component binds anything (AGENTS.md); the entry
 * numbers are bound here and never read from a form.
 */
const NO_LIVE = { url: '', stamp: '', lastEntry: 0, forYou: null, reload: '' }

export function ThreadSection({ slug, cardNumber, page, before: asked, canWrite = false, canRemove = false, canPick = false, hasApproverRole = false, viewerId = null, addressees = null, note = null, resetKey = '', live }: Props) {
  const { entries, hasEarlier, lastNumber, archived } = page
  // An address that names an entry beyond the card's last one shows the latest entries, so it is the latest page: no "Showing" line, no link back.
  const before = asked !== null && asked <= lastNumber ? asked : null
  const first = entries[0]
  const last = entries.at(-1)
  const shown = first && last ? { first: first.number, last: last.number } : null
  const post = postToThreadAction.bind(null, slug, cardNumber)
  const toolsOf = (e: ThreadEntry): EntryTools | undefined => {
    const { number } = e
    const open = e.closed === null && e.removed === null
    const question = e.kind === 'question' && open
    const decision = e.kind === 'decision' && open
    const tools: EntryTools = {
      ...(canWrite && question ? { answer: answerQuestionAction.bind(null, slug, cardNumber, number), withdraw: withdrawQuestionAction.bind(null, slug, cardNumber, number) } : {}),
      // A Decision: the Approver picks; a writer who is not one is told why there is no button; the asker or the owner may withdraw.
      ...(decision && canPick ? { pick: pickOptionAction.bind(null, slug, cardNumber, number) } : {}),
      ...(decision && canWrite && !canPick ? { pickDenied: true } : {}),
      ...(decision && !archived && (canRemove || e.author.id === viewerId) ? { withdraw: withdrawDecisionAction.bind(null, slug, cardNumber, number) } : {}),
      ...(canRemove && holdsText(e) ? { remove: removeEntryTextAction.bind(null, slug, cardNumber, number) } : {}),
    }
    return Object.keys(tools).length > 0 ? tools : undefined
  }
  const section = (
    <AnswerScope resetKey={resetKey}>
      <section id="thread" className="ao-surface ao-threadsheet" aria-labelledby="thread-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h3 id="thread-heading" className="text-base font-semibold">
            Thread
          </h3>
          <p className="text-meta text-ink-muted tabular-nums">
            {before !== null && first && last
              ? `Showing m${first.number} to m${last.number} of ${lastNumber} entries`
              : `${lastNumber} ${lastNumber === 1 ? 'entry' : 'entries'}`}
          </p>
        </div>
        {live === null ? <LiveUnavailable /> : <LiveStatus />}
        {hasEarlier && first ? (
          <p>
            <Link href={threadUrl(slug, cardNumber, first.number)} className="ao-link ao-link-target">
              Show earlier entries
            </Link>
          </p>
        ) : null}
        {entries.length === 0 ? (
          <p className="ao-empty-box">{before !== null ? `No entries before m${before}.` : 'Nothing in this thread yet.'}</p>
        ) : (
          <ol className="ao-thread">
            {entries.map((e) => (
              <ThreadEntryView
                key={e.id}
                entry={e}
                slug={slug}
                cardNumber={cardNumber}
                shown={shown}
                tools={toolsOf(e)}
              />
            ))}
          </ol>
        )}
        {before !== null ? (
          <p>
            <Link href={threadUrl(slug, cardNumber)} className="ao-link ao-link-target">
              Show the latest entries
            </Link>
          </p>
        ) : null}
        {note ? (
          <UntilSubmitted>
            <StatusNote id="thread-status" message={note} resultKey={note} />
          </UntilSubmitted>
        ) : null}
        {before === null && canWrite && addressees ? <ShowNewActivity /> : null}
        {before === null && canWrite && addressees ? <ThreadComposer action={post} options={addresseeOptions(addressees)} /> : null}
        {before === null && canWrite && addressees ? (
          <div className="ao-decision-ask">
            {hasApproverRole ? (
              <AskDecisionForm action={askDecisionAction.bind(null, slug, cardNumber)} />
            ) : (
              <p className="ao-empty-text">This project has no Approver role, so a Decision can't be asked.</p>
            )}
          </div>
        ) : null}
        {before === null && archived ? <p className="ao-empty-box">This card is archived, so nothing can be added to its thread.</p> : null}
        {before !== null && canWrite ? (
          <p>
            <Link href={threadUrl(slug, cardNumber)} className="ao-link ao-link-target">
              Write in the thread
            </Link>
          </p>
        ) : null}
      </section>
    </AnswerScope>
  )
  // `live` is null when the stamp could not be read (no poller). The wrapper stays in the tree then, switched off, so a poller that
  // comes and goes between two redraws does not remount the section (typed text, open disclosures and focus survive).
  if (live === undefined) return section
  return (
    <LiveUpdates {...(live ?? NO_LIVE)} enabled={live !== null}>
      {section}
    </LiveUpdates>
  )
}
