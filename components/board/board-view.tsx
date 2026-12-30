import { Button } from '@ui-sdk/react/button'
import Link from 'next/link'
import { LiveUnavailable } from '@/components/live/live-unavailable'
import { PageLive } from '@/components/live/page-live'
import { moveCardAction } from '@/lib/cards/actions'
import { limitState, PRIORITY_LABELS, showsReadiness, TYPE_LABELS, type BoardTarget } from '@/lib/cards/board'
import type { BoardCard, BoardStage } from '@/lib/cards/data'
import { allowedMoves } from '@/lib/cards/workflow'
import { HINT_NUMBERS } from '@/lib/threads/limits'
import { boardWaitingLine, shortNumbersText } from '@/lib/threads/thread-page'
import { BoardFeedback } from './board-feedback'
import { MoveControl } from './move-control'

type Props = {
  slug: string
  stages: BoardStage[]
  /**
   * The one decision about controls, made on the server by the data layer (the write rule).
   * When false, no form, no Move control and no New card is rendered at all.
   */
  canManage: boolean
  /** The card a create or a move just ended on, with the sentence about it. */
  target: BoardTarget | null
  /** A card a move was refused for because it is no longer on the board. */
  gone?: number | null
  /** What the poller needs: the project's stamp route, the stamp and header counts the page was drawn from (read before the board's data). */
  live?: LiveProps | null
}

/** `forYou` is null when the header counts could not be read while the page rendered; the poller then adopts the first answer's. */
type LiveProps = { url: string; stamp: string; forYou: string | null; reload: string }

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function CardView({ slug, card, stage, stages, canManage, isTarget, epoch }: {
  slug: string
  card: BoardCard
  stage: BoardStage
  stages: BoardStage[]
  canManage: boolean
  isTarget: boolean
  /** Changes after every create or move, so a Move control starts again, closed and with no old refusal. */
  epoch: string
}) {
  const options = canManage ? allowedMoves(stage.key, stages) : []
  const priority = card.priority ? PRIORITY_LABELS[card.priority] : null
  const readiness = showsReadiness(stage.key) && card.readyTotal > 0
  const complete = readiness && card.readyDone === card.readyTotal
  const waitingLine = boardWaitingLine({ questions: card.openQuestions, decisions: card.openDecisions }, card.waitingOn)
  return (
    <li
      id={`card-${card.number}`}
      tabIndex={-1}
      data-card={card.number}
      data-blocked={card.blocked || undefined}
      data-target={isTarget || undefined}
      className="ao-card"
    >
      <p className="ao-card-meta">
        <span className="ao-card-number">#{card.number}</span>
        <span>{TYPE_LABELS[card.type]}</span>
        {priority ? (
          <span data-priority={card.priority}>
            {priority}
            <span className="sr-only"> priority</span>
          </span>
        ) : null}
      </p>
      <h4 dir="auto" className="ao-card-title">
        <Link href={`/projects/${encodeURIComponent(slug)}/cards/${card.number}`}>{card.title}</Link>
      </h4>
      {card.blocked || readiness || card.blockingOpen.length > 0 ? (
        <p className="ao-card-state">
          {card.blocked ? <span className="ao-badge ao-badge-warn ao-badge-blocked">Blocked</span> : null}
          {card.blockingOpen.length > 0 ? (
            <span className="ao-badge ao-badge-warn ao-badge-limit">
              Blocking<span className="sr-only">: {shortNumbersText(card.blockingOpen, HINT_NUMBERS)}</span>
            </span>
          ) : null}
          {readiness ? (
            <span className="ao-ready" data-complete={complete || undefined}>
              <span className="ao-meter" aria-hidden="true">
                <span style={{ width: `${Math.round((card.readyDone / card.readyTotal) * 100)}%` }} />
              </span>
              {card.readyDone} of {card.readyTotal} ready
            </span>
          ) : null}
        </p>
      ) : null}
      {card.blocked && card.blockedReason ? (
        <p className="ao-card-reason">
          <span className="sr-only">Blocked because: </span>
          {card.blockedReason}
        </p>
      ) : null}
      {waitingLine ? <p className="ao-card-waiting">{waitingLine}</p> : null}
      {options.length > 0 ? (
        <MoveControl key={epoch} action={moveCardAction.bind(null, slug, card.number)} from={stage.key} number={card.number} options={options.map((o) => ({ key: o.key, name: o.name }))} />
      ) : null}
    </li>
  )
}

export function BoardView({ slug, stages, canManage, target, gone = null, live }: Props) {
  const total = stages.reduce((sum, s) => sum + s.cards.length, 0)
  return (
    <div className="ao-board-page flex min-w-0 flex-col gap-4">
      {live ? <PageLive {...live} root=".ao-board-page" items="li.ao-card" heading="#board-heading" /> : live === null ? <LiveUnavailable /> : null}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id="board-heading" className="text-lg font-semibold tracking-tight">
            Board
          </h2>
          {stages.length > 0 ? (
            <p className="text-meta text-ink-muted tabular-nums">
              {plural(total, 'card')} in {plural(stages.length, 'stage')}
              {canManage ? '' : '. Only the owner can add or move cards.'}
            </p>
          ) : null}
        </div>
        {canManage && stages.length > 0 ? (
          <Button data-variant="solid" render={<Link href={`/projects/${slug}/cards/new`} />}>
            New card
          </Button>
        ) : null}
      </div>

      <BoardFeedback gone={gone ?? undefined} message={target?.message} cardNumber={target?.number} resultKey={target ? `${target.number}-${target.stageKey}-${target.message}` : undefined} />

      {stages.length === 0 ? (
        <section className="ao-surface flex flex-col gap-2 p-5" aria-label="No stages">
          <h3 className="text-base font-semibold">This project has no stages yet</h3>
          <p className="text-ink-muted">
            A board is made of stages, one column each, and this project has none, so there is nowhere to show or create cards. It
            happens to a project that was created before boards existed. Nothing you did caused it.
          </p>
        </section>
      ) : (
        <>
          {total === 0 ? (
            <section className="ao-surface flex flex-col gap-1 p-4" aria-label="No cards yet">
              <h3 className="text-base font-semibold">No cards yet</h3>
              <p className="text-ink-muted">
                {canManage
                  ? 'Choose New card to add the first one. It starts in Backlog, and you move it along from there.'
                  : 'When the owner adds one, it starts in Backlog.'}
              </p>
            </section>
          ) : null}
          <section role="region" aria-label="Board columns" tabIndex={0} className="ao-board">
            <ol className="ao-board-columns">
              {stages.map((stage) => {
                const state = limitState(stage.cards.length, stage.wipLimit)
                return (
                  <li key={stage.id} data-stage={stage.key} data-limit={state} className="ao-column">
                    <div className="ao-column-head">
                      <h3 dir="auto" className="ao-column-title">
                        {stage.name}
                      </h3>
                      <p className="ao-column-count tabular-nums">
                        <span className="sr-only">Cards: </span>
                        {stage.wipLimit !== null ? `${stage.cards.length} of ${stage.wipLimit}` : stage.cards.length}
                        {stage.wipLimit !== null ? <span className="sr-only"> allowed</span> : null}
                        {state === 'at' ? <span className="ao-badge ao-badge-warn ao-badge-limit">At limit</span> : null}
                        {state === 'over' ? <span className="ao-badge ao-badge-danger ao-badge-limit">Over limit</span> : null}
                      </p>
                    </div>
                    {stage.cards.length === 0 ? (
                      // On a board with no cards at all the one panel above says it; the notes would repeat it eight times.
                      total === 0 ? null : <p className="ao-column-empty">No cards</p>
                    ) : (
                      // Each column's cards scroll inside the column, under its head. Someone who can manage cards reaches
                      // the cards through their Move controls, which scroll the list when they take focus. A reader has
                      // nothing to focus, so the list itself is a stop (and the group names it) to scroll it by keyboard.
                      <div className="ao-column-scroll" role="group" aria-label={`${stage.name} cards`} tabIndex={canManage ? undefined : 0}>
                      <ul className="ao-column-cards">
                        {stage.cards.map((card) => (
                          <CardView
                            key={card.number}
                            slug={slug}
                            card={card}
                            stage={stage}
                            stages={stages}
                            canManage={canManage}
                            isTarget={target?.number === card.number}
                            epoch={target ? `${target.number}-${target.stageKey}` : 'start'}
                          />
                        ))}
                      </ul>
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
          </section>
        </>
      )}
    </div>
  )
}
