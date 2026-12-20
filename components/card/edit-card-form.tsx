'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Textarea } from '@ui-sdk/react/textarea'
import Link from 'next/link'
import { useId } from 'react'
import { PRIORITY_LABELS, TYPE_LABELS } from '@/lib/cards/board'
import { CONFIRM_LABEL, MAY_RETURN_WARNING, RETURN_WARNING, type EditMode } from '@/lib/cards/card-page'
import type { EditCardState } from '@/lib/cards/form-state'
import { CARD_TYPES, LONG_TEXT_MAX, TITLE_MAX } from '@/lib/cards/limits'
import { Messages, invalid, useAnswer } from './use-answer'

type Props = {
  /** Bound to the project and the card by a Server Component: it must keep its identity (AGENTS.md). */
  action: (previous: EditCardState, formData: FormData) => Promise<EditCardState>
  /** The card as the page was loaded: what the fields start with, and the version the change is based on. */
  initial: EditCardState['values']
  version: number
  mode: EditMode
  /** The stage the card is in, in words, for the warning. */
  stageName: string
  cardHref: string
}

const TEXTS = [
  { name: 'problem', label: 'Problem', hint: 'What is wrong or missing, and for whom.' },
  { name: 'technicalApproach', label: 'Technical approach', hint: 'How it will be built.' },
  { name: 'testPlan', label: 'Test plan', hint: 'What will be tested, and how.' },
  { name: 'qaPlan', label: 'QA plan', hint: 'What a person checks by hand before it ships.' },
  { name: 'releaseNotes', label: 'Release and rollback notes', hint: 'How it goes out, and how to undo it.' },
] as const

/**
 * The edit-card form: native controls in a native form posting to a server action, so it works without
 * JavaScript. Inputs are uncontrolled (text typed before hydration stays) and a refusal keeps everything typed,
 * including the freeze rule's checkbox as it was left. The version the form was loaded with is posted back: a
 * card that changed meanwhile is refused as stale and the form stays as it is, with a link to the current card
 * in a new tab so nothing typed is lost. Design notes is always in the form; only the look hides it, when the
 * card does not touch the UI and the field is empty (`.ao-design-notes`), so a script is not needed to reveal it.
 */
export function EditCardForm({ action, initial, version, mode, stageName, cardHref }: Props) {
  const [a, formRef, messageRef] = useAnswer<EditCardState>(action, { values: initial, fields: {} })
  const { state } = a
  const v = state.values
  const typeId = useId()
  const typeErrorId = useId()
  const priorityId = useId()
  const priorityErrorId = useId()
  const confirmId = useId()
  const confirmErrorId = useId()
  const warningId = useId()
  const confirmError = a.shown('confirmReturn')

  return (
    <form ref={formRef} action={a.formAction} onInput={a.onInput} className="ao-edit-form flex flex-col gap-6">
      {/* While the form shows the values of a refused post it posts that post's version, not the card's current one: they were typed against it. */}
      <input type="hidden" name="version" value={state.version ?? version} />

      {mode !== 'free' ? (
        <div className="ao-callout ao-callout-warn">
          <div className="flex min-w-0 flex-col gap-1">
            <p className="font-semibold">{mode === 'confirm' ? `This card is in ${stageName}` : 'This card is waiting for approval'}</p>
            <p id={warningId} className="font-normal">
              {mode === 'confirm' ? `${RETURN_WARNING} Tick the box at the end of the form to confirm a change.` : MAY_RETURN_WARNING}
            </p>
          </div>
        </div>
      ) : null}

      <section className="ao-surface flex flex-col gap-4 p-5" aria-labelledby="edit-basics">
        <h3 id="edit-basics" className="text-base font-semibold">
          The card
        </h3>
        <Field name="title" invalid={invalid(a.shown('title'))}>
          <FieldLabel>Title</FieldLabel>
          <Input required dir="auto" readOnly={a.pending} maxLength={TITLE_MAX} autoComplete="off" defaultValue={v.title} />
          <FieldDescription>Up to {TITLE_MAX} characters.</FieldDescription>
          {a.shown('title') ? <FieldError match>{a.shown('title')}</FieldError> : null}
        </Field>

        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={typeId} className="text-[0.8125rem] font-semibold">
              Type
            </label>
            <select
              key={`type-${v.type}`}
              id={typeId}
              name="type"
              required
              defaultValue={v.type}
              aria-invalid={invalid(a.shown('type'))}
              aria-describedby={a.shown('type') ? typeErrorId : undefined}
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
            {a.shown('type') ? (
              <p id={typeErrorId} data-slot="field-error">
                {a.shown('type')}
              </p>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={priorityId} className="text-[0.8125rem] font-semibold">
              Priority
            </label>
            <select
              key={`priority-${v.priority}`}
              id={priorityId}
              name="priority"
              defaultValue={v.priority}
              aria-invalid={invalid(a.shown('priority'))}
              aria-describedby={a.shown('priority') ? priorityErrorId : undefined}
              className="ao-select"
            >
              <option value="">No priority</option>
              {(Object.keys(PRIORITY_LABELS) as (keyof typeof PRIORITY_LABELS)[]).map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </select>
            {a.shown('priority') ? (
              <p id={priorityErrorId} data-slot="field-error">
                {a.shown('priority')}
              </p>
            ) : null}
          </div>
        </div>

        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1 text-[0.8125rem] font-semibold">Flags</legend>
          <div className="flex flex-wrap gap-2">
            <label className="ao-role-chip">
              <input type="checkbox" name="touchesUi" defaultChecked={v.touchesUi} className="ao-check" />
              <span>Touches the UI</span>
            </label>
            <label className="ao-role-chip">
              <input type="checkbox" name="securityRelevant" defaultChecked={v.securityRelevant} className="ao-check" />
              <span>Security-relevant</span>
            </label>
          </div>
        </fieldset>
      </section>

      <section className="ao-surface flex flex-col gap-5 p-5" aria-labelledby="edit-texts">
        <h3 id="edit-texts" className="text-base font-semibold">
          What the card says
        </h3>
        <p className="text-meta text-ink-muted">
          Texts and criteria use Markdown: headings, lists, tables, quotes, code and links. HTML is shown as text.
        </p>
        {TEXTS.slice(0, 5).map((t) => (
          <TextField key={t.name} def={t} value={v[t.name]} error={a.shown(t.name)} pending={a.pending} />
        ))}
        <div className="ao-design-notes">
          <TextField
            def={{ name: 'designNotes', label: 'Design notes', hint: 'Needed when the card touches the UI: layout, states, copy.' }}
            value={v.designNotes}
            error={a.shown('designNotes')}
            pending={a.pending}
            findable
          />
        </div>
      </section>

      {mode === 'confirm' ? (
        <section className="ao-surface flex flex-col gap-1 p-4" aria-labelledby="edit-confirm">
          <h3 id="edit-confirm" className="sr-only">
            Confirm
          </h3>
          <label htmlFor={confirmId} className="ao-checkrow">
            <input
              id={confirmId}
              type="checkbox"
              name="confirmReturn"
              defaultChecked={v.confirmReturn}
              aria-invalid={invalid(confirmError)}
              aria-describedby={confirmError ? `${warningId} ${confirmErrorId}` : warningId}
              className="ao-check"
            />
            <span>{CONFIRM_LABEL}</span>
          </label>
          {confirmError ? (
            <p id={confirmErrorId} data-slot="field-error" className="ao-confirm-error">
              {confirmError}
            </p>
          ) : null}
        </section>
      ) : null}

      <Messages form={a.form} saved={a.saved} messageRef={messageRef}>
        {a.stale ? (
          <a href={cardHref} target="_blank" rel="noopener" className="ao-link ao-link-target w-fit">
            Open the current card in a new tab<span className="sr-only"> (opens in a new tab)</span>
          </a>
        ) : null}
      </Messages>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" data-variant="solid" disabled={a.pending}>
          Save changes
        </Button>
        <Link href={cardHref} className="ao-link ao-link-target">
          Cancel
        </Link>
      </div>
    </form>
  )
}

function TextField({
  def,
  value,
  error,
  pending,
  findable,
}: {
  def: { name: string; label: string; hint: string }
  value: string
  error?: string
  pending: boolean
  /** The field may be hidden by the look when it is empty, so it needs a placeholder for `:placeholder-shown` to see. */
  findable?: boolean
}) {
  return (
    <Field name={def.name} invalid={invalid(error)}>
      <FieldLabel>{def.label}</FieldLabel>
      <Textarea
        dir="auto"
        rows={5}
        readOnly={pending}
        defaultValue={value}
        placeholder={findable ? ' ' : undefined}
        className="ao-longtext"
      />
      <FieldDescription>
        {def.hint} Up to {LONG_TEXT_MAX.toLocaleString('en-US')} characters.
      </FieldDescription>
      {error ? <FieldError match>{error}</FieldError> : null}
    </Field>
  )
}
