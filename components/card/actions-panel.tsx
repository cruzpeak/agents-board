import {
  approveCardAction,
  archiveCardAction,
  blockCardAction,
  moveCardOnPageAction,
  sendBackCardAction,
  unarchiveCardAction,
  unblockCardAction,
} from '@/lib/cards/actions'
import type { CardDetail } from '@/lib/cards/data'
import { allowedMoves } from '@/lib/cards/workflow'
import { MoveControl } from '@/components/board/move-control'
import { ApproveForm, ArchiveForm, BlockForm, RestoreForm, SendBackForm, SendForApprovalForm, UnblockForm } from './action-forms'
import { blockingHint, entryHref, type BlockingFacts } from '@/lib/threads/thread-page'
import { AnswerScope } from './use-answer'

type Props = {
  slug: string
  card: CardDetail
  /** The write rule, decided by the data layer. When false, nothing is rendered: a reader has no controls. */
  canManage: boolean
  /** The approver right (may write, is a person, holds the enabled Approver role). Decides Approve and Send back. */
  canApprove: boolean
  /** What holds the card, from the same source as the Waiting on sheet (`blockingFacts`): the first numbers and the count, never the full list. */
  blocking: BlockingFacts
  /** The first and last entry number the thread shows, to link the entries named in the hint. */
  shown?: { first: number; last: number } | null
}

/**
 * What can be done to the card, only what applies to its stage. Every action is bound here, in a Server Component, and passed
 * down (AGENTS.md). The caller keys the panel by the address of the last success (`resetKey`), so after a change every form starts
 * again with no old refusal. It is not keyed by the card's version: a post without scripts that is refused as stale (or because the
 * card moved) is answered by a page drawn from the newer card, and a different key would drop the refusal's state with the old form.
 */
export function ActionsPanel({ slug, card, canManage, canApprove, blocking, shown = null }: Props) {
  if (!canManage) return null
  const n = card.number
  const key = card.stage.key
  const archived = card.archivedAt !== null

  if (archived) {
    return (
      <section className="ao-surface flex flex-col gap-3 p-4" aria-labelledby="actions-heading">
        <h3 id="actions-heading" className="text-base font-semibold">
          Actions
        </h3>
        <p className="ao-actions-hint">Nothing else can be changed while it is archived. Restore it to put it back on the board.</p>
        <AnswerScope>
          <RestoreForm action={unarchiveCardAction.bind(null, slug, n)} />
        </AnswerScope>
      </section>
    )
  }

  // Refining to Awaiting approval is the "Send for approval" button, not a destination to pick.
  const moves = allowedMoves(key, card.stages).filter((o) => !(key === 'refining' && o.key === 'awaiting-approval'))
  const blocked = card.blockedReason !== null
  // A hint, not a lock: the buttons stay, and a refusal names what is open (specs/features/cards.md).
  const hint = blockingHint(blocking)

  return (
    <section className="ao-surface p-4" aria-labelledby="actions-heading">
      <h3 id="actions-heading" className="mb-3 text-base font-semibold">
        Actions
      </h3>
      <AnswerScope>
        <div className="ao-actions">
          {hint ? (
            <p className="ao-actions-hint">
              {hint.lead}
              {hint.numbers.map((n, i) => (
                <span key={n}>
                  {i > 0 ? ', ' : null}
                  <a href={entryHref(slug, card.number, n, shown)} className="ao-link">m{n}</a>
                </span>
              ))}
              {hint.more}
              {hint.tail}
            </p>
          ) : null}
          {key === 'refining' ? <SendForApprovalForm action={moveCardOnPageAction.bind(null, slug, n)} from={key} number={n} /> : null}
          {key === 'awaiting-approval' ? (
            canApprove ? (
              <div className="ao-actions-group">
                <ApproveForm action={approveCardAction.bind(null, slug, n)} version={card.version} />
                <div className="ao-actions-row">
                  <SendBackForm action={sendBackCardAction.bind(null, slug, n)} version={card.version} />
                </div>
              </div>
            ) : (
              <p className="ao-actions-hint">Approving this card, or sending it back, needs the Approver role in this project.</p>
            )
          ) : null}

          {/* On a blocked card Unblock is the main thing to do: below the stage's own primary action, above the quiet row. */}
          {blocked ? <UnblockForm action={unblockCardAction.bind(null, slug, n)} /> : null}

          <div className="ao-actions-group">
            <div className="ao-actions-row">
              {moves.length > 0 ? (
                <MoveControl
                  action={moveCardOnPageAction.bind(null, slug, n)}
                  from={key}
                  number={n}
                  handoff
                  options={moves.map((o) => ({ key: o.key, name: o.name }))}
                />
              ) : null}
              {blocked ? null : <BlockForm action={blockCardAction.bind(null, slug, n)} />}
              <ArchiveForm action={archiveCardAction.bind(null, slug, n)} number={n} />
            </div>
          </div>
        </div>
      </AnswerScope>
    </section>
  )
}
