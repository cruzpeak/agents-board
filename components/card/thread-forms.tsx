'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Textarea } from '@ui-sdk/react/textarea'
import { useId } from 'react'
import { DECISION_CONTEXT_MAX, ENTRY_BODY_MAX, OPTION_LABEL_MAX, OPTION_TRADE_OFF_MAX } from '@/lib/cards/limits'
import { emptyComposerState, emptyDecisionState, emptyEntryFormState, emptyPickState, type ComposerState, type DecisionState, type EntryFormState, type PickState } from '@/lib/threads/form-state'
import type { AddresseeOptions } from '@/lib/threads/thread-page'
import { Panel } from './action-forms'
import { Messages, invalid, useAnswer } from './use-answer'

// The forms of the thread: the writing box, and Answer, Withdraw and Remove text on an entry. Each is a native form posting to
// a server action, so it works without JavaScript; fields are uncontrolled. Every `action` is a prop bound by a Server Component
// (AGENTS.md): nothing here binds. After an answer, focus goes to the first invalid field or to the message.

export type ComposerAction = (previous: ComposerState, formData: FormData) => Promise<ComposerState>
export type EntryAction = (previous: EntryFormState, formData: FormData) => Promise<EntryFormState>

const bodyHint = `(up to ${ENTRY_BODY_MAX} characters; Markdown works; tag with @handle or @Role)`

/** "Posted as m14." with the entry number a link to the entry, then whatever follows (the tags). */
export function PostedSentence({ text, entry }: { text: string; entry: number | undefined }) {
  const lead = entry === undefined ? null : `Posted as m${entry}.`
  if (lead === null || !text.startsWith(lead)) return <>{text}</>
  return (
    <span>
      Posted as <a href={`#m${entry}`} className="ao-link">m{entry}</a>.{text.slice(lead.length)}
    </span>
  )
}

/** The writing box at the end of the thread: a comment, or a question for a role or a member, optionally blocking. */
export function ThreadComposer({ action, options }: { action: ComposerAction; options: AddresseeOptions }) {
  const [a, formRef, messageRef] = useAnswer<ComposerState>(action, emptyComposerState)
  const headingId = useId()
  const toId = useId()
  const toErrorId = useId()
  const blockingId = useId()
  const v = a.state.values
  // A kept answer (a refusal, or the emptied box after a success) must reach fields the form reset left as they were.
  const stamp = `${a.state.saved ?? ''}|${a.refusing ? 'refused' : 'base'}`
  const toError = a.shown('to')
  return (
    <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} className="ao-composer" aria-labelledby={headingId} data-form="thread-composer">
      <h4 id={headingId} className="ao-entry-head">
        Write in the thread
      </h4>
      <fieldset key={`kind-${stamp}-${v.kind}`} className="ao-composer-kind">
        <legend>Kind</legend>
        <div className="ao-composer-radios">
          <label className="ao-checkrow">
            <input type="radio" name="kind" value="comment" defaultChecked={v.kind === 'comment'} />
            <span>Comment</span>
          </label>
          <label className="ao-checkrow">
            <input type="radio" name="kind" value="question" defaultChecked={v.kind === 'question'} />
            <span>Question</span>
          </label>
        </div>
      </fieldset>
      <Field name="body" invalid={invalid(a.shown('body'))}>
        <FieldLabel>
          Message <span className="font-normal text-ink-muted">{bodyHint}</span>
        </FieldLabel>
        <Textarea key={`body-${stamp}-${v.body}`} required rows={4} dir="auto" readOnly={a.pending} defaultValue={v.body} className="ao-longtext" />
        {a.shown('body') ? <FieldError match>{a.shown('body')}</FieldError> : null}
      </Field>
      <div className="ao-composer-question">
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={toId} className="text-[0.8125rem] font-semibold">
            Question for
          </label>
          <select
            key={`to-${stamp}-${v.to}`}
            id={toId}
            name="to"
            defaultValue={v.to}
            aria-invalid={invalid(toError)}
            aria-describedby={toError ? toErrorId : undefined}
            className="ao-select"
          >
            <option value="">Choose who it is for</option>
            {options.roles.length > 0 ? (
              <optgroup label="Roles">
                {options.roles.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {options.people.length > 0 ? (
              <optgroup label="People and agents">
                {options.people.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
          {toError ? (
            <p id={toErrorId} data-slot="field-error">
              {toError}
            </p>
          ) : null}
        </div>
        <label htmlFor={blockingId} className="ao-checkrow">
          <input
            key={`blocking-${stamp}-${v.blocking}`}
            id={blockingId}
            type="checkbox"
            name="blocking"
            defaultChecked={v.blocking}
            aria-invalid={invalid(a.shown('blocking'))}
            onClick={(event) => a.pending && event.preventDefault()}
            className="ao-check"
          />
          <span>Blocking: moves forward, Send for approval and Approve are refused until it is answered or withdrawn</span>
        </label>
        {a.shown('blocking') ? <p data-slot="field-error">{a.shown('blocking')}</p> : null}
      </div>
      <Messages form={a.form} saved={a.saved ? <PostedSentence text={a.saved} entry={a.state.posted} /> : undefined} messageRef={messageRef} />
      <div>
        <Button type="submit" data-variant="solid" disabled={a.pending}>
          Post
        </Button>
      </div>
    </form>
  )
}

/** Answer an open question: a disclosure with the text and the button. A refusal comes back here, open, with the text kept. */
export function AnswerForm({ action, number }: { action: EntryAction; number: number }) {
  const [a, formRef, messageRef] = useAnswer<EntryFormState>(action, emptyEntryFormState)
  return (
    <Panel summary="Answer" hidden={`m${number}`} answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} data-form={`answer-m${number}`} className="flex min-w-0 flex-col gap-3">
        <Field name="body" invalid={invalid(a.shown('body'))}>
          <FieldLabel>
            Answer to m{number} <span className="font-normal text-ink-muted">{bodyHint}</span>
          </FieldLabel>
          <Textarea key={`${a.refusing ? 'refused' : 'base'}|${a.state.values.body}`} required rows={4} dir="auto" readOnly={a.pending} defaultValue={a.state.values.body} className="ao-longtext" />
          {a.shown('body') ? <FieldError match>{a.shown('body')}</FieldError> : null}
        </Field>
        <Messages form={a.form} messageRef={messageRef} />
        <div>
          <Button type="submit" disabled={a.pending}>
            Post answer<span className="sr-only"> to m{number}</span>
          </Button>
        </div>
      </form>
    </Panel>
  )
}

/** Withdraw an open question or Decision, in two steps: the disclosure holds the sentence and the confirming button. */
export function WithdrawForm({ action, number, blocking, decision = false }: { action: EntryAction; number: number; blocking: boolean; decision?: boolean }) {
  const [a, formRef, messageRef] = useAnswer<EntryFormState>(action, emptyEntryFormState)
  return (
    <Panel summary="Withdraw" hidden={`m${number}`} answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onSubmit={a.onSubmit} data-form={`withdraw-m${number}`} className="flex min-w-0 flex-col gap-3">
        <p>
          Withdraw m{number}? It stays in the thread, marked withdrawn.{decision ? ' No option is picked.' : ''}{blocking ? ' It no longer stops moves forward.' : ''}
        </p>
        <Messages form={a.form} messageRef={messageRef} />
        <div>
          <Button type="submit" disabled={a.pending}>
            Yes, withdraw m{number}
          </Button>
        </div>
      </form>
    </Panel>
  )
}

/** Remove the text of an entry (the owner), in two steps. The sentence says what else the removal does. */
export function RemoveTextForm({ action, number, openQuestion, openDecision = false, handoff }: { action: EntryAction; number: number; openQuestion: boolean; openDecision?: boolean; handoff: boolean }) {
  const [a, formRef, messageRef] = useAnswer<EntryFormState>(action, emptyEntryFormState)
  return (
    <Panel summary="Remove text" hidden={`of m${number}`} answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onSubmit={a.onSubmit} data-form={`remove-text-m${number}`} className="flex min-w-0 flex-col gap-3">
        <p>
          Remove the text of m{number}? The entry stays and says who removed its text and when. This cannot be undone.
          {openQuestion ? ' It also withdraws the question.' : ''}
          {openDecision ? ' It also withdraws the Decision.' : ''}
          {handoff ? ' All its handoff texts are removed.' : ''}
        </p>
        <Messages form={a.form} messageRef={messageRef} />
        <div>
          <Button type="submit" data-variant="destructive" disabled={a.pending}>
            Yes, remove the text of m{number}
          </Button>
        </div>
      </form>
    </Panel>
  )
}

// ---------------------------------------------------------------- Decisions

export type DecisionAction = (previous: DecisionState, formData: FormData) => Promise<DecisionState>
export type PickAction = (previous: PickState, formData: FormData) => Promise<PickState>

const ROW_NUMBERS = [1, 2, 3, 4] as const

/** "Asked as m9." with the entry number a link to the entry. */
function AskedSentence({ text, entry }: { text: string; entry: number | undefined }) {
  const lead = entry === undefined ? null : `Asked as m${entry}.`
  if (lead === null || text !== lead) return <>{text}</>
  return (
    <span>
      Asked as <a href={`#m${entry}`} className="ao-link">m{entry}</a>.
    </span>
  )
}

/**
 * Ask the project's Approver role for a Decision: a quiet disclosure below the writing box. The context, four option rows (the
 * third and fourth may stay empty), the radio for the recommended one, and whether it blocks. Everything typed is kept after a
 * refusal and focus goes to the first invalid field; a success empties the form and says "Asked as m9." with focus on that status.
 * The disclosure is open in the server render of an answer, so it works without JavaScript.
 */
export function AskDecisionForm({ action }: { action: DecisionAction }) {
  const [a, formRef, messageRef] = useAnswer<DecisionState>(action, emptyDecisionState)
  const blockingId = useId()
  const v = a.state.values
  const stamp = `${a.state.saved ?? ''}|${a.refusing ? 'refused' : 'base'}`
  const recommendedError = a.shown('recommended')
  const optionsError = a.shown('options')
  return (
    <Panel summary="Ask for a Decision" answered={a.answered} answer={a.state}>
      <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} data-form="ask-decision" className="ao-decision-form">
        <Field name="context" invalid={invalid(a.shown('context'))}>
          <FieldLabel>
            Context <span className="font-normal text-ink-muted">{`(up to ${DECISION_CONTEXT_MAX} characters; Markdown works)`}</span>
          </FieldLabel>
          <Textarea key={`context-${stamp}-${v.context}`} required rows={4} dir="auto" readOnly={a.pending} defaultValue={v.context} className="ao-longtext" />
          {a.shown('context') ? <FieldError match>{a.shown('context')}</FieldError> : null}
        </Field>
        <fieldset className="ao-decision-rows" aria-describedby={optionsError ? 'decision-options-error' : undefined}>
          <legend>Options (2 to 4)</legend>
          {optionsError ? (
            <p id="decision-options-error" data-slot="field-error">
              {optionsError}
            </p>
          ) : null}
          {ROW_NUMBERS.map((n) => {
            const label = `option${n}` as const
            const tradeOff = `option${n}TradeOff` as const
            return (
              <div key={n} className="ao-decision-row">
                <Field name={label} invalid={invalid(a.shown(label))}>
                  <FieldLabel>
                    Option {n} <span className="font-normal text-ink-muted">(one line, up to {OPTION_LABEL_MAX})</span>
                  </FieldLabel>
                  <Input key={`${label}-${stamp}-${v[label]}`} dir="auto" readOnly={a.pending} autoComplete="off" defaultValue={v[label]} />
                  {a.shown(label) ? <FieldError match>{a.shown(label)}</FieldError> : null}
                </Field>
                <Field name={tradeOff} invalid={invalid(a.shown(tradeOff))}>
                  <FieldLabel>
                    Trade-off of option {n} <span className="font-normal text-ink-muted">(one line, up to {OPTION_TRADE_OFF_MAX})</span>
                  </FieldLabel>
                  <Input key={`${tradeOff}-${stamp}-${v[tradeOff]}`} dir="auto" readOnly={a.pending} autoComplete="off" defaultValue={v[tradeOff]} />
                  {a.shown(tradeOff) ? <FieldError match>{a.shown(tradeOff)}</FieldError> : null}
                </Field>
                <label className="ao-checkrow">
                  <input
                    key={`recommended-${n}-${stamp}-${v.recommended}`}
                    type="radio"
                    name="recommended"
                    value={n}
                    defaultChecked={v.recommended === String(n)}
                    aria-invalid={n === 1 ? invalid(recommendedError) : undefined}
                    aria-describedby={n === 1 && recommendedError ? 'decision-recommended-error' : undefined}
                    className="ao-radio"
                  />
                  <span>
                    Recommended<span className="sr-only"> option {n}</span>
                  </span>
                </label>
              </div>
            )
          })}
          {recommendedError ? (
            <p id="decision-recommended-error" data-slot="field-error">
              {recommendedError}
            </p>
          ) : null}
        </fieldset>
        <label htmlFor={blockingId} className="ao-checkrow">
          <input
            key={`blocking-${stamp}-${v.blocking}`}
            id={blockingId}
            type="checkbox"
            name="blocking"
            defaultChecked={v.blocking}
            aria-invalid={invalid(a.shown('blocking'))}
            onClick={(event) => a.pending && event.preventDefault()}
            className="ao-check"
          />
          <span>Blocking: moves forward, Send for approval and Approve are refused until an option is picked or the Decision is withdrawn</span>
        </label>
        {a.shown('blocking') ? <p data-slot="field-error">{a.shown('blocking')}</p> : null}
        <Messages form={a.form} saved={a.saved ? <AskedSentence text={a.saved} entry={a.state.posted} /> : undefined} messageRef={messageRef} />
        <div>
          <Button type="submit" data-variant="solid" disabled={a.pending}>
            Ask for a Decision
          </Button>
        </div>
      </form>
    </Panel>
  )
}

/**
 * Pick one option of an open Decision: native radios with none chosen, and one button. Choosing an option is the confirmation
 * (like Approve), so there is no second step. `label` names the Decision ("m9", or "m9 on #12" on the Decisions page) in the
 * group's legend and in the button's name, so each is unique on a page with several.
 */
export function PickForm({ action, label, positions }: { action: PickAction; label: string; positions: number[] }) {
  const [a, formRef, messageRef] = useAnswer<PickState>(action, emptyPickState)
  const error = a.shown('option')
  const errorId = useId()
  const stamp = a.refusing ? 'refused' : 'base'
  return (
    <form ref={formRef} action={a.formAction} onInput={a.onInput} onSubmit={a.onSubmit} data-form={`pick-${label.replace(/\W+/g, '-')}`} className="ao-pick">
      <fieldset className="ao-pick-options" aria-describedby={error ? errorId : undefined}>
        <legend>Pick an option for {label}</legend>
        <div className="ao-composer-radios">
          {positions.map((n, i) => (
            <label key={`${n}-${stamp}-${a.state.values.option}`} className="ao-checkrow">
              <input
                type="radio"
                name="option"
                value={n}
                defaultChecked={a.state.values.option === String(n)}
                aria-invalid={i === 0 ? invalid(error) : undefined}
                className="ao-radio"
              />
              <span>Option {n}</span>
            </label>
          ))}
        </div>
        {error ? (
          <p id={errorId} data-slot="field-error">
            {error}
          </p>
        ) : null}
      </fieldset>
      <Messages form={a.form} messageRef={messageRef} />
      <div>
        <Button type="submit" data-variant="solid" disabled={a.pending}>
          Pick option<span className="sr-only"> for {label}</span>
        </Button>
      </div>
    </form>
  )
}
