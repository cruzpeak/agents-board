'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Textarea } from '@ui-sdk/react/textarea'
import { useId, useState, type ReactNode } from 'react'
import { CONFIRM_LABEL } from '@/lib/cards/card-page'
import { emptyCriterionState, type CriterionState } from '@/lib/cards/form-state'
import { CRITERION_TEXT_MAX } from '@/lib/cards/limits'
import { Messages, invalid, useAnswer } from './use-answer'
import { useBase } from './use-base'

type Action = (previous: CriterionState, formData: FormData) => Promise<CriterionState>

type Common = {
  /** Bound to the project, the card (and the criterion) by a Server Component: it must keep its identity (AGENTS.md). */
  action: Action
  /** The card's version when the page was drawn: posted with the change, so a card that changed meanwhile is refused. */
  version: number
  /** Ready and later: a change needs the confirmation that it sends the card back to Refining. */
  confirm: boolean
  /** The key of the stage the card was in when the page was drawn: posted so the answer to a change that sends the card back can say whether an approval was removed. */
  stageKey: string
  cardHref: string
}

/** The freeze rule's checkbox, at the form it belongs to. The refusal is shown beside it. */
function ConfirmReturn({ checked, error, pending }: { checked: boolean; error?: string; pending: boolean }) {
  const id = useId()
  const errorId = useId()
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="ao-checkrow">
        <input
          id={id}
          type="checkbox"
          name="confirmReturn"
          defaultChecked={checked}
          aria-invalid={invalid(error)}
          aria-describedby={error ? errorId : undefined}
          onClick={(event) => pending && event.preventDefault()}
          className="ao-check"
        />
        <span>{CONFIRM_LABEL}</span>
      </label>
      {error ? (
        <p id={errorId} data-slot="field-error" className="ao-confirm-error">
          {error}
        </p>
      ) : null}
    </div>
  )
}

const StaleLink = ({ href }: { href: string }) => (
  <a href={href} target="_blank" rel="noopener" className="ao-link ao-link-target w-fit">
    Open the current card in a new tab<span className="sr-only"> (opens in a new tab)</span>
  </a>
)

/**
 * A native details element: closed until asked for, and open once its form has answered (a refusal, or "AC1 saved."),
 * until the person closes it. Without JavaScript the server render of an answer arrives open, so the sentence is
 * on the page. `answer` is the form's state: a new answer opens it again.
 */
function Disclosure({
  summary,
  hidden,
  answered,
  answer,
  children,
}: {
  summary: string
  hidden: string
  answered: boolean
  answer: unknown
  children: ReactNode
}) {
  const [open, setOpen] = useState(answered)
  const [seen, setSeen] = useState(answer)
  if (answer !== seen) {
    setSeen(answer)
    if (answered) setOpen(true)
  }
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="ao-disclosure ao-quiet-panel">
      <summary>
        {summary}
        <span className="sr-only"> {hidden}</span>
      </summary>
      <div className="ao-crit-body">{children}</div>
    </details>
  )
}

/** Native form for the text of a criterion (add or edit), optionally inside a disclosure. */
function TextForm({
  name,
  label,
  submit,
  initialText,
  rows,
  common,
  panel,
}: {
  name: string
  label: { visible?: string; hidden: string }
  submit: { text: string; hidden?: string }
  initialText: string
  rows: number
  common: Common
  /** The disclosure the form sits in, when it is not always on the page. */
  panel?: { summary: string; hidden: string }
}) {
  const [a, formRef, messageRef] = useAnswer<CriterionState>(common.action, { ...emptyCriterionState, values: { text: initialText, confirmReturn: false } })
  // `initialText` is the server's text for this criterion (empty for the add form) and `common.version` the card's: the form shows and
  // posts its BASE, the text it last adopted and that text's version (`useBase`), so a save made on an out-of-date text is refused
  // as stale and never overwrites another change. Another form's success in this tab only advances the version.
  const track = panel !== undefined // the edit form (in a disclosure)
  // Only the edit form shows server values; the add form shows none, so it never needs the refused version (`track`). The edit form,
  // mounted while it shows a refused post, starts at that post's version, not the card's (`initialBase`).
  const base = useBase<{ text: string }>({ text: initialText }, common.version, a.clean, track ? a.state.version : undefined)
  const v = a.refusing || !base.values ? a.state.values : { ...a.state.values, text: base.values.text }
  const form = (
    <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} className="flex min-w-0 flex-col gap-3" data-form={name}>
      <input type="hidden" name="version" value={base.version} />
      <input type="hidden" name="stage" value={common.stageKey} />
      <Field name="text" invalid={invalid(a.shown('text'))}>
        <FieldLabel className={label.visible ? undefined : 'sr-only'}>
          {label.visible ?? label.hidden}
          {label.visible ? <span className="sr-only"> {label.hidden}</span> : null}
        </FieldLabel>
        <Textarea
          // A kept answer (a refusal, or the text after a success) must reach the field the form reset left as it was.
          key={`${a.state.saved ?? ''}|${a.refusing ? 'refused' : 'base'}|${v.text}`}
          required
          dir="auto"
          rows={rows}
          readOnly={a.pending}
          defaultValue={v.text}
          className="ao-longtext"
        />
        {a.shown('text') ? <FieldError match>{a.shown('text')}</FieldError> : null}
      </Field>
      {common.confirm ? <ConfirmReturn checked={v.confirmReturn} error={a.shown('confirmReturn')} pending={a.pending} /> : null}
      <Messages form={a.form} saved={a.saved} messageRef={messageRef}>
        {a.stale ? <StaleLink href={common.cardHref} /> : null}
      </Messages>
      <div>
        <Button type="submit" data-variant="solid" disabled={a.pending}>
          {submit.text}
          {submit.hidden ? <span className="sr-only"> {submit.hidden}</span> : null}
        </Button>
      </div>
    </form>
  )
  return panel ? (
    <Disclosure summary={panel.summary} hidden={panel.hidden} answered={a.answered} answer={a.state}>
      {form}
    </Disclosure>
  ) : (
    form
  )
}

/** The form under the list: the first thing the checklist asks for when there are none. */
export function AddCriterionForm(common: Common) {
  return (
    <TextForm
      name="add-criterion"
      label={{ visible: 'New criterion', hidden: `(up to ${CRITERION_TEXT_MAX.toLocaleString('en-US')} characters)` }}
      submit={{ text: 'Add criterion' }}
      initialText=""
      rows={3}
      common={common}
    />
  )
}

/** Edit one criterion: a disclosure with the text, the confirmation where the freeze rule needs it, and Save. */
export function EditCriterionForm({ id, text, ...common }: Common & { id: string; text: string }) {
  return (
    <TextForm
      name={`edit-${id}`}
      panel={{ summary: 'Edit', hidden: id }}
      label={{ hidden: `Text of ${id}` }}
      submit={{ text: 'Save', hidden: id }}
      initialText={text}
      rows={3}
      common={common}
    />
  )
}

/**
 * Remove one criterion: a disclosure that holds the question and the confirming button, so removing is two
 * deliberate steps with or without JavaScript. A refusal comes back here and the panel is open. A success
 * redirects to the card (the row, and this form with it, are gone), so there is no success state here.
 */
export function RemoveCriterionForm({ id, text, ...common }: Common & { id: string; text: string }) {
  const [a, formRef, messageRef] = useAnswer<CriterionState>(common.action, emptyCriterionState)
  // A removal is decided on the text the person saw, so that text is this form's value for the version rule (`useBase`): unchanged
  // text lets the version advance; text changed elsewhere, or unknown after a refused post on the first render, keeps the old
  // version and the removal is refused as stale.
  const base = useBase<{ text: string }>({ text }, common.version, a.clean, a.state.version)
  const v = a.state.values
  return (
    <Disclosure summary="Remove" hidden={id} answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} className="flex min-w-0 flex-col gap-3" data-form={`remove-${id}`}>
        <input type="hidden" name="version" value={base.version} />
      <input type="hidden" name="stage" value={common.stageKey} />
        <p>
          Remove <strong>{id}</strong> from this card? Its number is not given to another criterion.
        </p>
        {common.confirm ? <ConfirmReturn checked={v.confirmReturn} error={a.shown('confirmReturn')} pending={a.pending} /> : null}
        <Messages form={a.form} messageRef={messageRef}>
          {a.stale ? <StaleLink href={common.cardHref} /> : null}
        </Messages>
        <div>
          <Button type="submit" data-variant="destructive" disabled={a.pending}>
            Yes, remove {id}
          </Button>
        </div>
      </form>
    </Disclosure>
  )
}
