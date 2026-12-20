import type { ReactNode } from 'react'
import { DecisionOptions } from '@/components/decisions/decision-options'
import { Markdown } from '@/components/markdown'
import { MemberMark } from '@/components/member-mark'
import { formatWhen } from '@/lib/cards/card-page'
import type { ThreadEntry } from '@/lib/threads/data'
import {
  decisionHeading,
  decisionState,
  entryHref,
  eventHeading,
  FALLBACK_HEADINGS,
  handoffHeading,
  handoffRoles,
  handoffRows,
  holdsText,
  questionHeading,
  questionState,
  taggedLine,
} from '@/lib/threads/thread-page'
import { AnswerForm, PickForm, RemoveTextForm, WithdrawForm, type EntryAction, type PickAction } from './thread-forms'

/** The forms an entry offers, each already bound by the Server Component that draws the list. A missing one is not drawn. */
export type EntryTools = { answer?: EntryAction; withdraw?: EntryAction; remove?: EntryAction; pick?: PickAction; pickDenied?: boolean }

type Props = {
  entry: ThreadEntry
  slug: string
  cardNumber: number
  /** The first and last entry number on this page: links to an entry on it are plain hashes. */
  shown: { first: number; last: number } | null
  tools?: EntryTools
}

function heading(entry: ThreadEntry, link: (target: number) => string): ReactNode {
  if (entry.kind === 'handoff' && entry.handoff) return handoffHeading(entry.handoff)
  if (entry.kind === 'event' && entry.event) return eventHeading(entry.event)
  if (entry.kind === 'handoff') return 'Handoff'
  if (entry.kind === 'event') return 'Event'
  if (entry.kind === 'comment') return 'Comment'
  if (entry.kind === 'question') {
    const text = questionHeading(entry)
    const prefix = entry.addressee ? 'Question to ' : 'Question'
    return (
      <>
        {prefix}
        {entry.addressee ? <span dir="auto">{text.slice(prefix.length)}</span> : null}
      </>
    )
  }
  if (entry.kind === 'decision') {
    const text = decisionHeading(entry)
    const prefix = entry.addressee ? 'Decision for ' : 'Decision'
    return (
      <>
        {prefix}
        {entry.addressee ? <span dir="auto">{text.slice(prefix.length)}</span> : null}
      </>
    )
  }
  if (entry.kind === 'answer') {
    return entry.answersNumber === null ? (
      'Answer'
    ) : (
      <>
        Answer to{' '}
        <a href={link(entry.answersNumber)} className="ao-link">
          m{entry.answersNumber}
        </a>
      </>
    )
  }
  return FALLBACK_HEADINGS[entry.kind]
}

/** Where a question stands, in words and a real border: Open, Blocking, Answered in m14 by Ana on a date, Withdrawn by Ana on a date. */
function QuestionStatus({ entry, link }: { entry: ThreadEntry; link: (target: number) => string }) {
  const state = questionState(entry)
  if (state.open) {
    return (
      <p className="ao-entry-state">
        <span className="ao-badge ao-badge-stage">Open</span>
        {state.blocking ? <span className="ao-badge ao-badge-warn ao-badge-limit">Blocking</span> : null}
      </p>
    )
  }
  return (
    <p className="ao-entry-state">
      <span>
        {state.how === 'answered' ? (
          <>
            Answered{state.answerNumber !== null ? <> in <a href={link(state.answerNumber)} className="ao-link">m{state.answerNumber}</a></> : null}
          </>
        ) : (
          'Withdrawn'
        )}{' '}
        by <span dir="auto">{state.by.displayName}</span> on <time dateTime={state.at.toISOString()}>{formatWhen(state.at)}</time>.
      </span>
      {state.wasBlocking ? <span>Was blocking.</span> : null}
    </p>
  )
}

/** Where a Decision stands, in words and a real border: Open, Blocking, "Decided by Ana on a date: option 2.", "Withdrawn by Ana on a date." */
function DecisionStatus({ entry }: { entry: ThreadEntry }) {
  const state = decisionState(entry)
  if (state.open) {
    return (
      <p className="ao-entry-state">
        <span className="ao-badge ao-badge-stage">Open</span>
        {state.blocking ? <span className="ao-badge ao-badge-warn ao-badge-limit">Blocking</span> : null}
      </p>
    )
  }
  return (
    <p className="ao-entry-state">
      <span>
        {state.how === 'picked' ? 'Decided' : 'Withdrawn'} by <span dir="auto">{state.by.displayName}</span> on <time dateTime={state.at.toISOString()}>{formatWhen(state.at)}</time>
        {state.how === 'picked' && state.option !== null ? `: option ${state.option}.` : '.'}
      </span>
      {state.wasBlocking ? <span>Was blocking.</span> : null}
    </p>
  )
}

/**
 * One entry of a card's thread: the author's mark, a heading that names the entry (`m3 Moved from Backlog to Refining`), who and
 * when, and the body of its kind. A handoff shows its roles and the texts it has, as Markdown; a block reason stays plain text
 * (docs/tech/markdown.md). A comment, question or answer shows its text as Markdown and the tags it stored; a question also says where
 * it stands, and an open one offers Answer and Withdraw. An entry whose text was removed says so, and nothing else of its text.
 */
export function ThreadEntryView({ entry, slug, cardNumber, shown, tools }: Props) {
  const handoff = entry.kind === 'handoff' ? entry.handoff : null
  const roles = handoff ? handoffRoles(handoff) : null
  const rows = handoff && !entry.removed ? handoffRows(handoff) : []
  const link = (target: number) => entryHref(slug, cardNumber, target, shown)
  const tags = taggedLine(entry)
  const hasTools = Boolean(tools && (tools.answer || tools.withdraw || tools.remove || tools.pick || tools.pickDenied))
  return (
    <li id={`m${entry.number}`} className="ao-entry" data-kind={entry.kind}>
      <MemberMark kind={entry.author.kind} />
      <div className="ao-entry-body">
        <h4 className="ao-entry-head">
          <span className="ao-entry-number">m{entry.number}</span> {heading(entry, link)}
        </h4>
        <p className="ao-entry-meta">
          <span>
            <span className="sr-only">{entry.author.kind === 'agent' ? 'Agent ' : 'Person '}</span>
            <span dir="auto">{entry.author.displayName}</span>
          </span>
          <time dateTime={entry.at.toISOString()}>{formatWhen(entry.at)}</time>
          {handoff ? <span>version {handoff.cardVersion}</span> : null}
        </p>
        {roles ? <p className="ao-entry-roles">{roles}</p> : null}
        {entry.kind === 'question' ? <QuestionStatus entry={entry} link={link} /> : null}
        {entry.kind === 'decision' ? <DecisionStatus entry={entry} /> : null}
        {entry.removed ? (
          <p className="ao-entry-removed">
            Text removed by <span dir="auto">{entry.removed.by.displayName}</span> on{' '}
            <time dateTime={entry.removed.at.toISOString()}>{formatWhen(entry.removed.at)}</time>.
          </p>
        ) : handoff ? (
          rows.length > 0 ? (
            <dl className="ao-handoff">
              {rows.map((r) => (
                <div key={r.field}>
                  <dt>{r.label}</dt>
                  <dd>
                    <Markdown text={r.text} headingLevel={5} />
                  </dd>
                </div>
              ))}
            </dl>
          ) : null
        ) : entry.kind === 'event' ? (
          entry.event?.type === 'blocked' && entry.body ? (
            <p dir="auto" className="ao-prose">
              {entry.body}
            </p>
          ) : null
        ) : entry.body !== null ? (
          <Markdown text={entry.body} headingLevel={5} />
        ) : null}
        {entry.kind === 'decision' && !entry.removed && entry.decision ? (
          <DecisionOptions options={entry.decision.options} picked={entry.closed?.how === 'picked' ? entry.closed.optionPosition : null} />
        ) : null}
        {tags ? (
          <p dir="auto" className="ao-entry-tags">
            {tags}
          </p>
        ) : null}
        {hasTools ? (
          <div className="ao-entry-tools">
            {tools?.answer ? <AnswerForm action={tools.answer} number={entry.number} /> : null}
            {tools?.pick ? <PickForm action={tools.pick} label={`m${entry.number}`} positions={(entry.decision?.options ?? []).map((o) => o.position)} /> : null}
            {tools?.pickDenied ? <p className="ao-entry-denied">Picking an option needs the Approver role in this project.</p> : null}
            {tools?.withdraw ? <WithdrawForm action={tools.withdraw} number={entry.number} blocking={entry.blocking} decision={entry.kind === 'decision'} /> : null}
            {tools?.remove ? (
              <RemoveTextForm
                action={tools.remove}
                number={entry.number}
                openQuestion={entry.kind === 'question' && entry.closed === null}
                openDecision={entry.kind === 'decision' && entry.closed === null}
                handoff={handoff !== null && holdsText(entry)}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  )
}
