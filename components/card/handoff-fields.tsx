'use client'

import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Textarea } from '@ui-sdk/react/textarea'
import { useState } from 'react'
import { HANDOFF_FIELDS, type HandoffValues, type MoveState } from '@/lib/cards/form-state'
import { HANDOFF_TEXT_MAX, BLOCK_REASON_MAX } from '@/lib/cards/limits'

const limit = (n: number) => `(optional, up to ${n}${n === BLOCK_REASON_MAX ? ' characters' : ''})`

/** The five fields of a handoff, in the order the thread shows them, each with its label and what the limit is. */
const FIELDS: Record<(typeof HANDOFF_FIELDS)[number], { label: string; hint: string }> = {
  note: { label: 'Summary', hint: limit(BLOCK_REASON_MAX) },
  verified: { label: 'What was verified, and how', hint: limit(HANDOFF_TEXT_MAX) },
  notVerified: { label: 'What was not verified', hint: limit(HANDOFF_TEXT_MAX) },
  changesMade: { label: 'What was changed (code, data, settings)', hint: limit(HANDOFF_TEXT_MAX) },
  nextStep: { label: 'Next step for whoever takes the card', hint: limit(HANDOFF_TEXT_MAX) },
}

const EMPTY: HandoffValues = { note: '', verified: '', notVerified: '', changesMade: '', nextStep: '' }

type Props = {
  number: number
  /** What was typed, as the last refusal kept it. */
  values?: MoveState['values']
  /** The refusal of a field, shown under it. */
  fields?: MoveState['fields']
  pending: boolean
}

/**
 * The handoff of a move: a native disclosure holding five optional texts that the card's thread shows with the move. Closed
 * and empty at first; open whenever something was typed or a field was refused, so a refusal never hides what it is about.
 * The fields are uncontrolled and keyed by the typed value, so a form reset after the action shows the kept text. Nothing here
 * decides a limit: the server enforces them.
 */
export function HandoffFields({ number, values, fields, pending }: Props) {
  const v = values ?? EMPTY
  const needsOpen = HANDOFF_FIELDS.some((f) => v[f] !== '' || Boolean(fields?.[f]))
  const [open, setOpen] = useState(needsOpen)
  const [seen, setSeen] = useState<{ values: Props['values']; fields: Props['fields'] }>({ values, fields })
  // A new answer that holds text or an error opens the panel (it stays open until the person closes it).
  if (seen.values !== values || seen.fields !== fields) {
    setSeen({ values, fields })
    if (needsOpen) setOpen(true)
  }
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="ao-disclosure ao-quiet-panel ao-handoff-fields">
      <summary>
        Add a handoff note<span className="sr-only"> for card #{number}</span>
      </summary>
      <div className="ao-crit-body flex min-w-0 flex-col gap-3">
        <p className="text-meta text-ink-muted">Shown in the card&apos;s thread. Markdown works.</p>
        {HANDOFF_FIELDS.map((name) => (
          <Field key={name} name={name} invalid={fields?.[name] ? true : undefined}>
            <FieldLabel>
              {FIELDS[name].label} <span className="font-normal text-ink-muted">{FIELDS[name].hint}</span>
            </FieldLabel>
            <Textarea key={v[name]} dir="auto" rows={2} readOnly={pending} defaultValue={v[name]} className="ao-longtext" />
            {fields?.[name] ? <FieldError match>{fields[name]}</FieldError> : null}
          </Field>
        ))}
      </div>
    </details>
  )
}
