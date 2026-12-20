import { Button } from '@ui-sdk/react/button'
import Link from 'next/link'
import { addCriterionAction, editCriterionAction, removeCriterionAction } from '@/lib/cards/actions'
import { TYPE_LABELS } from '@/lib/cards/board'
import {
  approverName,
  editMode,
  formatWhen,
  MAY_RETURN_WARNING,
  priorityWord,
  RETURN_WARNING,
} from '@/lib/cards/card-page'
import type { CardDetail } from '@/lib/cards/data'
import type { Addressees, ThreadPage } from '@/lib/threads/data'
import { blockingLine, entryHref, waitingLine } from '@/lib/threads/thread-page'
import { boardUrl, cardUrl, editCardUrl } from '@/lib/cards/form-state'
import { Markdown } from '@/components/markdown'
import { ActionsPanel } from './actions-panel'
import { LinksSection } from './links-section'
import { AnswerScope, PageNotes, UntilSubmitted } from './use-answer'
import { AddCriterionForm, EditCriterionForm, RemoveCriterionForm } from './criterion-forms'
import { StatusNote } from './status-note'
import { ThreadSection } from './thread-section'

type Props = {
  slug: string
  card: CardDetail
  /** The one decision about controls, made by the data layer (the write rule). When false, no edit control is rendered at all. */
  canManage: boolean
  /** The approver right, decided by the data layer: Approve and Send back are offered only with it. */
  canApprove?: boolean
  /** Sentences the page states after a write, each already checked against the card (`savedNote`, `removedNote`). */
  savedNote?: string | null
  removedNote?: string | null
  /** What an action of the actions panel just did (`doneNote`), checked against the card. */
  doneNote?: string | null
  /** Changes after each success of the actions panel or of a thread action that leaves the page (the address's `did`, `v`, `done` and `entry`, used only as a React key, never as content). */
  resetKey?: string
  /** A fact from the card's history: the last change sent it back to Refining. */
  returnedNote?: string | null
  /** What the poller starts from: the stamp route, and the stamp and last entry read before the card and its thread. */
  live?: { url: string; stamp: string; lastEntry: number }
  /** The card's thread as read for this page, and the `before` of the address when it shows earlier entries (null for the latest). */
  thread: {
    page: ThreadPage
    before: number | null
    /** The data layer's decisions about the thread: who may write in it and who may remove the text of an entry. */
    canWrite?: boolean
    canRemove?: boolean
    /** Whether this person may pick an option of an open Decision here, whether the project has an Approver role, and who is looking (the asker may withdraw). */
    canPick?: boolean
    hasApproverRole?: boolean
    viewerId?: string | null
    /** Who a question can be addressed to (read only for a writer). */
    addressees?: Addressees | null
    /** The sentence after an Answer, Withdraw or Remove text, checked against the entry (`threadNote`). */
    note?: string | null
  }
}

const yesNo = (v: boolean) => (v ? 'Yes' : 'No')

function Text({ title, value }: { title: string; value: string }) {
  const id = `text-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`
  return (
    <section className="flex min-w-0 flex-col gap-1.5" aria-labelledby={id}>
      <h3 id={id} className="ao-cardpage-h3">
        {title}
      </h3>
      {value.trim() === '' ? <p className="ao-empty-text">Not written yet</p> : <Markdown text={value} headingLevel={4} />}
    </section>
  )
}

/** Who and why the card waits (specs/features/threads.md, "Waiting on on the page"), and the open blocking items that stop a forward move. */
function WaitingOnSheet({ slug, card, shown }: { slug: string; card: CardDetail; shown: { first: number; last: number } | null }) {
  const waiting = card.waitingOn
  const blocking = blockingLine(card.openBlocking)
  if (!waiting) return null
  const line = waitingLine(waiting, card.stage.name)
  const link = (n: number) => (
    <a key={n} href={entryHref(slug, card.number, n, shown)} className="ao-link">
      m{n}
    </a>
  )
  return (
    <section className="ao-surface flex flex-col gap-2 p-4" aria-labelledby="waiting-heading">
      <h3 id="waiting-heading" className="text-base font-semibold">
        Waiting on
      </h3>
      <p className="wrap-anywhere">
        {line.who.kind === 'user' ? (
          <>
            <span className="sr-only">{line.who.agent ? 'Agent ' : 'Person '}</span>
            <strong dir="auto" className="font-semibold">{line.who.name}</strong> <code>(@{line.who.handle})</code>
          </>
        ) : (
          <>
            <span className="sr-only">Role </span>
            <strong dir="auto" className="font-semibold">{line.who.name}</strong>
          </>
        )}
        {line.lead}
        {line.entry !== null ? link(line.entry) : null}
        {line.after}
      </p>
      {blocking ? (
        <p className="ao-callout ao-callout-warn">
          <span className="wrap-anywhere">
            {blocking.lead}
            {blocking.numbers.map((n, i) => (
              <span key={n}>
                {i > 0 ? ', ' : null}
                {link(n)}
              </span>
            ))}
            {blocking.tail}
          </span>
        </p>
      ) : null}
    </section>
  )
}

function Checklist({ card }: { card: CardDetail }) {
  const done = card.checklist.filter((i) => i.done).length
  const total = card.checklist.length
  const complete = done === total
  return (
    <section className="ao-surface flex flex-col gap-3 p-4" aria-labelledby="checklist-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 id="checklist-heading" className="text-base font-semibold">
          Definition of Ready
        </h3>
        <p className="ao-ready text-meta tabular-nums" data-complete={complete || undefined}>
          {done} of {total} done
        </p>
      </div>
      <span className="ao-meter ao-meter-wide" aria-hidden="true">
        <span style={{ width: `${Math.round((done / total) * 100)}%` }} />
      </span>
      <ul className="ao-checklist">
        {card.checklist.map((item) => (
          <li key={item.key} data-done={item.done || undefined}>
            <span className="ao-checklist-label">{item.label}</span>
            <span className="ao-checklist-state">{item.done ? 'Done' : 'Missing'}</span>
          </li>
        ))}
      </ul>
      <p className="text-meta text-ink-muted">
        {complete ? 'Nothing is missing.' : 'Items marked Missing are needed before this card can be sent for approval.'}
      </p>
    </section>
  )
}

export function CardView({ slug, card, canManage, canApprove = false, savedNote = null, removedNote = null, doneNote = null, resetKey = '', returnedNote = null, live, thread }: Props) {
  const archived = card.archivedAt !== null
  const canEdit = canManage && !archived
  const mode = editMode(card.stage.key)
  const approver = approverName(card)
  const approved = card.approvedAt !== null
  const cardHref = cardUrl(slug, card.number)
  // One page-level answer after a write: where the person's focus lands.
  const note = savedNote ?? doneNote ?? removedNote
  const noteId = savedNote ?? doneNote ? 'card-status' : 'criteria-status'
  const showDesign = card.touchesUi || card.designNotes.trim() !== ''
  const entries = thread.page.entries
  const shown = entries.length > 0 ? { first: entries[0]!.number, last: entries.at(-1)!.number } : null
  const common = { version: card.version, confirm: mode === 'confirm', stageKey: card.stage.key, cardHref }

  return (
    <PageNotes resetKey={resetKey}>
    <article className="ao-cardpage" aria-labelledby="card-title">
      <header className="ao-cardpage-head">
        <p className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <Link href={boardUrl(slug)} className="ao-link ao-link-target text-sm">
            <span aria-hidden="true">&larr;</span>Back to the board
          </Link>
          <a href="#thread" className="ao-link ao-link-target text-sm">
            Jump to thread
          </a>
        </p>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-1 basis-80 flex-col gap-2">
            <p className="ao-cardpage-meta">
              <span className="ao-card-number">#{card.number}</span>
              <span>{TYPE_LABELS[card.type]}</span>
              <span data-priority={card.priority ?? undefined}>{priorityWord(card.priority)}</span>
            </p>
            <h2 id="card-title" dir="auto" className="ao-cardpage-title">
              {card.title}
            </h2>
            <p className="flex flex-wrap items-center gap-2">
              <span className="ao-badge ao-badge-stage">
                <span className="sr-only">Stage: </span>
                {card.stage.name}
              </span>
              {card.blockedReason !== null ? <span className="ao-badge ao-badge-warn ao-badge-blocked">Blocked</span> : null}
              {archived ? <span className="ao-badge ao-badge-archived">Archived</span> : null}
            </p>
          </div>
          {canEdit ? (
            <Button render={<Link href={editCardUrl(slug, card.number)} />}>
              Edit card<span className="sr-only"> #{card.number}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {note || returnedNote || card.blockedReason !== null || archived ? (
        <div className="ao-cardpage-notices">
          {note ? (
            <UntilSubmitted>
              <StatusNote id={noteId} message={note} resultKey={note} />
            </UntilSubmitted>
          ) : null}
          {returnedNote ? <p className="ao-callout ao-callout-info wrap-anywhere">{returnedNote}</p> : null}
          {card.blockedReason !== null ? (
            <div className="ao-callout ao-callout-warn">
              <div className="flex min-w-0 flex-col gap-1">
                <p className="font-semibold">
                  Blocked{card.blockedAt ? <span className="font-normal"> since <time dateTime={card.blockedAt.toISOString()}>{formatWhen(card.blockedAt)}</time></span> : null}
                </p>
                <p dir="auto" className="ao-prose font-normal">
                  {card.blockedReason}
                </p>
              </div>
            </div>
          ) : null}
          {archived ? (
            <p className="ao-callout ao-callout-info wrap-anywhere">
              <span>
                This card is archived{card.archivedAt ? <> since <time dateTime={card.archivedAt.toISOString()}>{formatWhen(card.archivedAt)}</time></> : null}. You can read it, but not change it.
              </span>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="ao-cardgrid">
        <aside className="ao-cardaside" aria-label="Status and checklist" tabIndex={canManage ? undefined : 0}>
          <ActionsPanel key={resetKey} slug={slug} card={card} canManage={canManage} canApprove={canApprove} shown={shown} />
          <WaitingOnSheet slug={slug} card={card} shown={shown} />
          {approved ? (
            <section className="ao-surface flex flex-col gap-1 p-4" aria-labelledby="approval-heading">
              <h3 id="approval-heading" className="text-base font-semibold">
                Approval
              </h3>
              <p>
                Approved{approver ? <> by <strong dir="auto" className="font-semibold wrap-anywhere">{approver}</strong></> : null}
                {card.approvedAt ? <> on <time dateTime={card.approvedAt.toISOString()}>{formatWhen(card.approvedAt)}</time></> : null}.
              </p>
              {card.approvedVersion !== null ? <p className="text-meta text-ink-muted">Content approved: version {card.approvedVersion}.</p> : null}
            </section>
          ) : null}

          <Checklist card={card} />

          <section className="ao-surface p-4" aria-labelledby="flags-heading">
            <h3 id="flags-heading" className="mb-2 text-base font-semibold">
              Flags
            </h3>
            <dl className="ao-facts">
              <div>
                <dt>Touches the UI</dt>
                <dd>{yesNo(card.touchesUi)}</dd>
              </div>
              <div>
                <dt>Security-relevant</dt>
                <dd>{yesNo(card.securityRelevant)}</dd>
              </div>
            </dl>
          </section>

          <p className="ao-cardpage-quiet">
            Version {card.version}. Created by <span dir="auto" className="wrap-anywhere">{card.createdBy.displayName}</span> on{' '}
            <time dateTime={card.createdAt.toISOString()}>{formatWhen(card.createdAt)}</time>.
          </p>
        </aside>

        <div className="ao-cardmain">
          <section className="ao-surface ao-cardtexts" aria-label="What the card says">
            <Text title="Problem" value={card.problem} />
            <Text title="Technical approach" value={card.technicalApproach} />
            <Text title="Test plan" value={card.testPlan} />
            <Text title="QA plan" value={card.qaPlan} />
            <Text title="Release and rollback notes" value={card.releaseNotes} />
            {showDesign ? <Text title="Design notes" value={card.designNotes} /> : null}
          </section>

          {/* `resetKey` hides an in-place answer ("AC1 added.", "Links saved.") that predates the last success of the actions panel. The forms are not remounted (`useBase` keeps them right on its own). */}
          <AnswerScope resetKey={resetKey}>
          <section className="ao-surface ao-cardcriteria" aria-labelledby="criteria-heading">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <h3 id="criteria-heading" className="text-base font-semibold">
                Acceptance criteria
              </h3>
              <p className="text-meta text-ink-muted tabular-nums">
                {card.criteria.length === 0 ? 'None yet' : `${card.criteria.length} ${card.criteria.length === 1 ? 'criterion' : 'criteria'}`}
              </p>
            </div>

            {canEdit && mode !== 'free' ? (
              <p className="ao-callout ao-callout-warn">
                <span>
                  {mode === 'confirm'
                    ? `${RETURN_WARNING} Each change below asks you to confirm.`
                    : MAY_RETURN_WARNING}
                </span>
              </p>
            ) : null}

            {card.criteria.length === 0 ? (
              <p className="ao-empty-box">
                No acceptance criteria yet. The checklist asks for at least one before this card can be sent for approval.
              </p>
            ) : (
              <ol className="ao-criteria">
                {card.criteria.map((c) => {
                  const id = `AC${c.number}`
                  return (
                    <li key={c.number} id={`criterion-${c.number}`} data-criterion={c.number}>
                      <span className="ao-ac-id">{id}</span>
                      <div className="ao-ac-body">
                        <Markdown text={c.text} headingLevel={4} />
                      </div>
                      {canEdit ? (
                        <div className="ao-ac-tools">
                          <EditCriterionForm
                            id={id}
                            text={c.text}
                            action={editCriterionAction.bind(null, slug, card.number, c.number)}
                            {...common}
                          />
                          <RemoveCriterionForm id={id} text={c.text} action={removeCriterionAction.bind(null, slug, card.number, c.number)} {...common} />
                        </div>
                      ) : null}
                    </li>
                  )
                })}
              </ol>
            )}

            {canEdit ? (
              <div className="ao-addcriterion">
                <AddCriterionForm action={addCriterionAction.bind(null, slug, card.number)} {...common} />
              </div>
            ) : null}
          </section>
          </AnswerScope>
          <AnswerScope resetKey={resetKey}>
            <LinksSection slug={slug} card={card} canEdit={canEdit} />
          </AnswerScope>
          <ThreadSection
            slug={slug}
            cardNumber={card.number}
            page={thread.page}
            before={thread.before}
            canWrite={thread.canWrite}
            canRemove={thread.canRemove}
            canPick={thread.canPick}
            hasApproverRole={thread.hasApproverRole}
            viewerId={thread.viewerId}
            addressees={thread.addressees}
            note={thread.note}
            resetKey={resetKey}
            live={live ? { ...live, reload: cardHref } : undefined}
          />
        </div>
      </div>
    </article>
    </PageNotes>
  )
}
