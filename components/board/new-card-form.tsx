'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import Link from 'next/link'
import { useActionState, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { emptyNewCardValues, type NewCardState } from '@/lib/cards/form-state'
import type { FieldName } from '@/lib/cards/input'
import { CARD_TYPES, TITLE_MAX } from '@/lib/cards/limits'
import { PRIORITY_LABELS, TYPE_LABELS } from '@/lib/cards/board'

type Props = {
  /** Bound to the project by a Server Component: it must keep its identity (AGENTS.md). */
  action: (previous: NewCardState, formData: FormData) => Promise<NewCardState>
  boardHref: string
}

const invalid = (message?: string) => (message ? true : undefined)

/**
 * A native form posting to a server action, so it also submits without JavaScript. The inputs are
 * uncontrolled (text typed before hydration stays). After a refusal focus goes to the first invalid
 * field, or to the form-level sentence; editing a field dismisses what the answer said about it.
 * A success redirects to the board, so there is no success state here.
 */
export function NewCardForm({ action, boardHref }: Props) {
  const [state, formAction, pending] = useActionState(action, { values: emptyNewCardValues, fields: {} })
  const [edited, setEdited] = useState<{ result: NewCardState; names: string[] }>({ result: state, names: [] })
  const formRef = useRef<HTMLFormElement>(null)
  const messageRef = useRef<HTMLParagraphElement>(null)
  const typeId = useId()
  const typeErrorId = useId()
  const priorityId = useId()
  const priorityErrorId = useId()

  const touched = edited.result === state ? edited.names : []
  const shown = (name: FieldName) => (touched.includes(name) ? undefined : state.fields[name])
  const formMessage = touched.length === 0 ? state.form : undefined

  useEffect(() => {
    const field = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (field) field.focus()
    else if (state.form) messageRef.current?.focus()
  }, [state])

  function onInput(event: FormEvent<HTMLFormElement>) {
    const changed = (event.target as HTMLInputElement).name
    setEdited((previous) => {
      const names = previous.result === state ? previous.names : []
      return names.includes(changed) ? previous : { result: state, names: [...names, changed] }
    })
  }

  return (
    <form ref={formRef} action={formAction} onInput={onInput} className="ao-surface flex flex-col gap-4 p-5">
      <Field name="title" invalid={invalid(shown('title'))}>
        <FieldLabel>Title</FieldLabel>
        <Input required dir="auto" readOnly={pending} maxLength={TITLE_MAX} autoComplete="off" defaultValue={state.values.title} />
        <FieldDescription>What the card is about, in a line. Up to {TITLE_MAX} characters.</FieldDescription>
        {shown('title') ? <FieldError match>{shown('title')}</FieldError> : null}
      </Field>

      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={typeId} className="text-[0.8125rem] font-semibold">
          Type
        </label>
        <select
          key={`type-${state.values.type}`}
          id={typeId}
          name="type"
          required
          defaultValue={state.values.type}
          aria-invalid={invalid(shown('type'))}
          aria-describedby={shown('type') ? typeErrorId : undefined}
          className="ao-select"
        >
          <option value="" disabled>
            Choose a type
          </option>
          {CARD_TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_LABELS[t]}
            </option>
          ))}
        </select>
        {shown('type') ? (
          <p id={typeErrorId} data-slot="field-error">
            {shown('type')}
          </p>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={priorityId} className="text-[0.8125rem] font-semibold">
          Priority (optional)
        </label>
        <select
          key={`priority-${state.values.priority}`}
          id={priorityId}
          name="priority"
          defaultValue={state.values.priority}
          aria-invalid={invalid(shown('priority'))}
          aria-describedby={shown('priority') ? priorityErrorId : undefined}
          className="ao-select"
        >
          <option value="">No priority</option>
          {(Object.keys(PRIORITY_LABELS) as (keyof typeof PRIORITY_LABELS)[]).map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABELS[p]}
            </option>
          ))}
        </select>
        {shown('priority') ? (
          <p id={priorityErrorId} data-slot="field-error">
            {shown('priority')}
          </p>
        ) : null}
      </div>

      {formMessage ? (
        <p ref={messageRef} tabIndex={-1} role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
          {formMessage}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" data-variant="solid" disabled={pending}>
          Create card
        </Button>
        <Link href={boardHref} className="ao-link">
          Cancel
        </Link>
      </div>
    </form>
  )
}
