'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Textarea } from '@ui-sdk/react/textarea'
import { useActionState, useEffect, useRef, useState, type ReactNode } from 'react'
import { emptyMoveState, emptyPanelState, type LinksState, type MoveState, type PanelState } from '@/lib/cards/form-state'
import { BLOCK_REASON_MAX, BRANCH_MAX, COMMIT_SHA_MAX, COMMIT_SHA_MIN, URL_MAX } from '@/lib/cards/limits'
import { HandoffFields } from './handoff-fields'
import { Messages, invalid, useAnswer } from './use-answer'
import { useBase } from './use-base'

// The forms of the actions panel and of the links section. Each is a native form posting to a server action, so it works
// without JavaScript; fields are uncontrolled. Every `action` is a prop bound by a Server Component (AGENTS.md: an action bound
// here would be a new function on every render, and a post without JavaScript would make the server render retry forever).
// After an answer, focus goes to the first invalid field or to the message; a success that leaves the page (a move, an
// approval, a block) redirects, and the card page states the fact and takes focus there (`doneNote`).

type PanelAction = (previous: PanelState, formData: FormData) => Promise<PanelState>
const reasonHint = `(up to ${BLOCK_REASON_MAX.toLocaleString('en-US')} characters)`

/**
 * A native details element in the quiet look of the criteria's tools: closed until asked for, open once its form has
 * answered, until the person closes it. Without JavaScript the server render of an answer arrives open.
 */
export function Panel({ summary, hidden, answered, answer, children }: { summary: string; hidden?: ReactNode; answered: boolean; answer: unknown; children: ReactNode }) {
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
        {hidden ? <span className="sr-only"> {hidden}</span> : null}
      </summary>
      <div className="ao-crit-body">{children}</div>
    </details>
  )
}

/** Send for approval: the move Refining to Awaiting approval, always enabled; a refusal lists what the checklist is missing. */
export function SendForApprovalForm({ action, from, number }: { action: (previous: MoveState, formData: FormData) => Promise<MoveState>; from: string; number: number }) {
  const [state, formAction, pending] = useActionState(action, emptyMoveState)
  const messageRef = useRef<HTMLParagraphElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  useEffect(() => {
    // A refused handoff text takes focus at its field; any other refusal takes it at the message.
    const field = formRef.current?.querySelector<HTMLElement>('textarea[aria-invalid="true"]')
    if (field) field.focus()
    else if (state.form) messageRef.current?.focus()
  }, [state])
  return (
    <form ref={formRef} action={formAction} data-form="send-for-approval" className="ao-actions-group">
      <input type="hidden" name="from" value={from} />
      <input type="hidden" name="to" value="awaiting-approval" />
      <HandoffFields number={number} values={state.values} fields={state.fields} pending={pending} />
      {state.form ? (
        <div role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
          <p ref={messageRef} tabIndex={-1}>
            {state.form}
          </p>
        </div>
      ) : null}
      <div>
        <Button type="submit" data-variant="solid" disabled={pending}>
          Send for approval
        </Button>
      </div>
    </form>
  )
}

export function ApproveForm({ action, version }: { action: PanelAction; version: number }) {
  const [a, formRef, messageRef] = useAnswer<PanelState>(action, emptyPanelState)
  return (
    <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} data-form="approve" className="ao-actions-group">
      <input type="hidden" name="baseVersion" value={version} />
      <Messages form={a.form} messageRef={messageRef} />
      <div>
        <Button type="submit" data-variant="solid" disabled={a.pending}>
          Approve
        </Button>
      </div>
    </form>
  )
}

/** A form with one required reason: Send back and Block. */
function ReasonForm({
  name,
  action,
  version,
  summary,
  hidden,
  label,
  submit,
  solid,
}: {
  name: string
  action: PanelAction
  /** Posted as `baseVersion` when the write is based on one (send back); null when it is not (block). */
  version: number | null
  summary: string
  hidden?: string
  label: string
  submit: string
  /** The submit is the solid primary button. Not when the form sits beside another primary one (Send back beside Approve). */
  solid: boolean
}) {
  const [a, formRef, messageRef] = useAnswer<PanelState>(action, emptyPanelState)
  return (
    <Panel summary={summary} hidden={hidden} answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} data-form={name} className="flex min-w-0 flex-col gap-3">
        {version !== null ? <input type="hidden" name="baseVersion" value={version} /> : null}
        <Field name="reason" invalid={invalid(a.shown('reason'))}>
          <FieldLabel>
            {label} <span className="font-normal text-ink-muted">{reasonHint}</span>
          </FieldLabel>
          <Textarea
            key={a.state.values.reason}
            required
            dir="auto"
            rows={3}
            readOnly={a.pending}
            defaultValue={a.state.values.reason}
            className="ao-longtext"
          />
          {a.shown('reason') ? <FieldError match>{a.shown('reason')}</FieldError> : null}
        </Field>
        <Messages form={a.form} messageRef={messageRef} />
        <div>
          <Button type="submit" data-variant={solid ? 'solid' : undefined} disabled={a.pending}>
            {submit}
          </Button>
        </div>
      </form>
    </Panel>
  )
}

export const SendBackForm = (props: { action: PanelAction; version: number }) => (
  <ReasonForm
    name="send-back"
    action={props.action}
    version={props.version}
    summary="Send back"
    hidden="to Refining, with a reason"
    label="Why is it sent back?"
    submit="Send back to Refining"
    solid={false}
  />
)

export const BlockForm = (props: { action: PanelAction }) => (
  <ReasonForm name="block" action={props.action} version={null} summary="Block" hidden="this card, with a reason" label="Why is it blocked?" submit="Block card" solid />
)

/** A form with a button and nothing else: Unblock and Restore. */
function ButtonForm({ name, action, text, variant }: { name: string; action: PanelAction; text: string; variant?: 'solid' }) {
  const [a, formRef, messageRef] = useAnswer<PanelState>(action, emptyPanelState)
  return (
    <form ref={formRef} action={a.formAction} onSubmit={a.onSubmit} data-form={name} className="ao-actions-group">
      <Messages form={a.form} messageRef={messageRef} />
      <div>
        <Button type="submit" data-variant={variant} disabled={a.pending}>
          {text}
        </Button>
      </div>
    </form>
  )
}

export const UnblockForm = (props: { action: PanelAction }) => <ButtonForm name="unblock" action={props.action} text="Unblock" />
export const RestoreForm = (props: { action: PanelAction }) => <ButtonForm name="restore" action={props.action} text="Restore card" variant="solid" />

/** Archive: two steps without JavaScript, a disclosure holding the question and the confirming (destructive) button. */
export function ArchiveForm({ action, number }: { action: PanelAction; number: number }) {
  const [a, formRef, messageRef] = useAnswer<PanelState>(action, emptyPanelState)
  return (
    <Panel summary="Archive" hidden={`card #${number}`} answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onSubmit={a.onSubmit} data-form="archive" className="flex min-w-0 flex-col gap-3">
        <p>Archive card #{number}? It leaves the board and can no longer be changed. You can restore it from its page.</p>
        <Messages form={a.form} messageRef={messageRef} />
        <div>
          <Button type="submit" data-variant="destructive" disabled={a.pending}>
            Yes, archive card #{number}
          </Button>
        </div>
      </form>
    </Panel>
  )
}

const LINK_FIELDS = [
  { name: 'branch', label: 'Branch', hint: `Up to ${BRANCH_MAX} characters, no spaces.` },
  { name: 'prUrl', label: 'Pull request', hint: 'A web address that starts with http:// or https://.' },
  { name: 'commitSha', label: 'Commit', hint: `${COMMIT_SHA_MIN} to ${COMMIT_SHA_MAX} letters a to f and numbers.` },
  { name: 'stagingUrl', label: 'Staging URL', hint: `A web address that starts with http:// or https://, up to ${URL_MAX.toLocaleString('en-US')} characters.` },
] as const

/**
 * Edit the four links: a disclosure with the fields. The answer stays here (the form stays on the page), so a success is a status.
 * `initial` is the server's current links and `version` the card's: the form shows and posts its BASE (`useBase`): the links it
 * last adopted and their version, so a save made on out-of-date links is refused as stale and never overwrites another change.
 */
export function LinksForm({ action, version, initial, cardHref }: { action: (previous: LinksState, formData: FormData) => Promise<LinksState>; version: number; initial: LinksState['values']; cardHref: string }) {
  const [a, formRef, messageRef] = useAnswer<LinksState>(action, { values: initial, fields: {} })
  // Mounted showing a refused post (no script, or posted before hydration): the base starts at that post's version, not the card's.
  const base = useBase<LinksState['values']>(initial, version, a.clean, a.state.version)
  // A refusal keeps what was typed; otherwise the form shows the values it adopted from the server. The fields are remounted (the
  // key) only when what they should show changes: adopted values, or a refusal. An advance of the base version is not a change,
  // so another form's success does not throw away what is typed here.
  const v = a.refusing || !base.values ? a.state.values : base.values
  return (
    <Panel summary="Edit links" answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} data-form="links" className="ao-linkform">
        <input type="hidden" name="baseVersion" value={base.version} />
        {LINK_FIELDS.map((f) => (
          <Field key={f.name} name={f.name} invalid={invalid(a.shown(f.name))}>
            <FieldLabel>{f.label}</FieldLabel>
            <Input key={`${a.refusing ? 'refused' : 'base'}|${v[f.name]}`} dir="ltr" readOnly={a.pending} autoComplete="off" spellCheck={false} defaultValue={v[f.name]} />
            <p className="text-meta text-ink-muted">{f.hint}</p>
            {a.shown(f.name) ? <FieldError match>{a.shown(f.name)}</FieldError> : null}
          </Field>
        ))}
        <Messages form={a.form} saved={a.saved} messageRef={messageRef}>
          {a.stale ? (
            <a href={cardHref} target="_blank" rel="noopener" className="ao-link ao-link-target w-fit">
              Open the current card in a new tab<span className="sr-only"> (opens in a new tab)</span>
            </a>
          ) : null}
        </Messages>
        <div>
          <Button type="submit" data-variant="solid" disabled={a.pending}>
            Save links
          </Button>
        </div>
      </form>
    </Panel>
  )
}
