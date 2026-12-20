'use client'

import { useEffect, useRef } from 'react'

/**
 * What happened to a card, after a create or a move, for all four ways of using the page.
 *
 * The sentence is a neutral statement of where the card is ("Card #7 is in Backlog."), the same after a create,
 * a move, a reload or a link typed by hand, so it never claims something that did not just happen.
 *
 * - Sighted: the sentence at the top of the board, and the card itself is marked (`data-target`,
 *   set by the board) and scrolled into view.
 * - Keyboard: the pressed button is gone after the redirect, so focus would fall to the top of the
 *   document. It moves to the card instead (a `tabindex="-1"` list item), which is where the person
 *   wants to be, and a screen reader reads the card.
 * - Screen reader: the sentence is in a polite status region that is always in the page (even when
 *   empty). After a move the same node gets new text, which is announced. After a create the page is
 *   mounted with the sentence already in it, which many screen readers do not announce; focus on the
 *   card carries the meaning there. The region is not focused, so nothing is read twice.
 * - No JavaScript: the redirect lands on the same server-rendered sentence and marked card.
 *
 * The sentence comes from the server, built from where the card really is, never from the address.
 * The focus step is a separate component with a `key` so it runs once for each new result and never
 * on an unrelated re-render; the status container itself stays mounted.
 */
export function BoardFeedback({
  message,
  cardNumber,
  resultKey,
  gone,
}: {
  message?: string
  cardNumber?: number
  resultKey?: string
  /** A card that is archived, which a move was refused for. */
  gone?: number
}) {
  return (
    <>
      <div role="status" className={message ? 'ao-callout ao-callout-info wrap-anywhere' : 'sr-only'}>
        {message}
      </div>
      {gone !== undefined ? (
        <GoneAlert number={gone} />
      ) : null}
      {cardNumber !== undefined ? <FocusCard key={resultKey} cardNumber={cardNumber} /> : null}
    </>
  )
}

/**
 * A move was refused because the card is archived (the address says which, and the page checked). Like the other
 * refusals it takes focus. Without scripts the address ends in `#board-refusal`, which scrolls here and starts the
 * next Tab from here.
 */
function GoneAlert({ number }: { number: number }) {
  const ref = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [number])
  return (
    <p id="board-refusal" ref={ref} tabIndex={-1} role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
      Card #{number} is archived, so it is not on this board and can&apos;t be moved.
    </p>
  )
}

function FocusCard({ cardNumber }: { cardNumber: number }) {
  useEffect(() => {
    const card = document.getElementById(`card-${cardNumber}`)
    card?.focus()
  }, [cardNumber])
  return null
}
