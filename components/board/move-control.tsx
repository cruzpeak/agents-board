'use client'

import { Button } from '@ui-sdk/react/button'
import { useActionState, useEffect, useId, useRef, useState } from 'react'
import { HandoffFields } from '@/components/card/handoff-fields'
import { emptyMoveState, type MoveState } from '@/lib/cards/form-state'

export type MoveOption = { key: string; name: string }
type Action = (previous: MoveState, formData: FormData) => Promise<MoveState>

type Props = {
  /** The key of the stage the card was in when the page was drawn: sent with the move, so a stale board is refused. */
  from: string
  /** Bound to the project and the card by a Server Component: it must keep its identity (AGENTS.md). */
  action: Action
  number: number
  options: MoveOption[]
  /** The card page's control carries the five handoff texts; the board's stays compact and has none. */
  handoff?: boolean
}

/**
 * Move a card: a native disclosure holding a native form with a select and a button, so it works
 * with the mouse, the keyboard and without JavaScript. Nothing is submitted on change. A move that
 * works redirects to the board (the page then says where the card is and moves focus to it); a
 * refusal comes back here as a sentence under the select, the disclosure stays open and the choice
 * is kept. Every name says which card it is for.
 */
export function MoveControl({ action, from, number, options, handoff = false }: Props) {
  const [state, formAction, pending] = useActionState(action, emptyMoveState)
  const refused = (s: MoveState) => Boolean(s.form) || Object.keys(s.fields ?? {}).length > 0
  const [open, setOpen] = useState(refused(state))
  const [seen, setSeen] = useState(state)
  const messageRef = useRef<HTMLParagraphElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const selectId = useId()
  const messageId = useId()

  // A refusal opens the panel (it stays open until the person closes it) and takes focus, because
  // the button that was pressed was disabled while the request ran.
  if (state !== seen) {
    setSeen(state)
    if (refused(state)) setOpen(true)
  }
  useEffect(() => {
    // A refused handoff text takes focus at its field; any other refusal takes it at the message.
    const field = formRef.current?.querySelector<HTMLElement>('textarea[aria-invalid="true"]')
    if (field) field.focus()
    else if (state.form) messageRef.current?.focus()
  }, [state])

  const only = options.length === 1 ? options[0]?.key : undefined
  const chosen = state.to || only || ''

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="ao-disclosure ao-move">
      <summary>
        Move
        <span className="sr-only"> card #{number} to another stage</span>
      </summary>
      <form ref={formRef} action={formAction} className="ao-move-body">
        <input type="hidden" name="from" value={from} />
        <label htmlFor={selectId} className="text-meta font-semibold">
          Move to<span className="sr-only"> stage, card #{number}</span>
        </label>
        <select
          // Keyed by the choice: a form reset after the action puts a select back to the option that was selected
          // when it was created, so a kept choice needs a select created with it.
          key={state.to}
          id={selectId}
          name="to"
          required
          defaultValue={chosen}
          aria-invalid={state.form ? true : undefined}
          aria-describedby={state.form ? messageId : undefined}
          className="ao-select"
        >
          <option value="" disabled>
            Choose a stage
          </option>
          {options.map((o) => (
            <option key={o.key} value={o.key}>
              {o.name}
            </option>
          ))}
        </select>
        {handoff ? <HandoffFields number={number} values={state.values} fields={state.fields} pending={pending} /> : null}
        {state.form ? (
          <p id={messageId} ref={messageRef} tabIndex={-1} role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
            {state.form}
          </p>
        ) : null}
        <div>
          <Button type="submit" data-variant="solid" disabled={pending}>
            Move card<span className="sr-only"> #{number}</span>
          </Button>
        </div>
      </form>
    </details>
  )
}
