'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { useId, useState, type ReactNode, type RefObject } from 'react'
import {
  addAgentAction,
  addExistingAction,
  disableAgentAction,
  enableAgentAction,
  setRolesAction,
} from '@/lib/members/actions'
import { emptyMemberValues } from '@/lib/members/form-state'
import { AGENT_KIND_MAX, DISPLAY_NAME_MAX } from '@/lib/members/limits'
import { isRefusal, useFeedback, type Action, type FeedbackState } from './use-feedback'

export type RoleOption = { id: string; name: string }
export type AddableAgent = { userId: string; displayName: string; handle: string; agentKind: string | null }

const invalid = (message?: string) => (message ? true : undefined)

// Each form binds its action in a parent and receives it as a prop. The action given to
// useActionState must keep its identity when the component re-renders: after a post without
// JavaScript the server render retries a component whose bound action is a new function on every
// render, forever. So never bind in the component that calls useActionState or in a hook it calls
// (specs/features/members.md).

/** Text for assistive technology that names the member a control belongs to. */
export const ForMember = ({ name }: { name: string }) => (
  <span className="sr-only" dir="auto">
    {' '}
    for {name}
  </span>
)

// Native checkboxes on purpose: UI SDK's Checkbox is a button until the page hydrates,
// so without JavaScript a role could not be chosen. These submit with no script.
function RoleChecklist({
  roles,
  checked,
  error,
  pending,
  name,
}: {
  roles: RoleOption[]
  checked: string[]
  error?: string
  pending: boolean
  /** The member the roles belong to, for the group's accessible name. */
  name?: string
}) {
  const errorId = useId()
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" aria-describedby={error ? errorId : undefined}>
      <legend className="mb-1 text-[0.8125rem] font-semibold">
        Roles{name ? <ForMember name={name} /> : null}
      </legend>
      <div className="flex flex-wrap gap-2">
        {roles.map((role) => (
          <label key={role.id} className="ao-role-chip">
            <input
              type="checkbox"
              name="roleIds"
              value={role.id}
              defaultChecked={checked.includes(role.id)}
              onClick={(event) => pending && event.preventDefault()}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              className="ao-check"
            />
            <span dir="auto" className="wrap-anywhere">{role.name}</span>
          </label>
        ))}
      </div>
      {error ? (
        <p id={errorId} role="alert" className="ao-callout ao-callout-danger">
          {error}
        </p>
      ) : null}
    </fieldset>
  )
}

// Focusable so that focus can move here after an answer.
export function Messages({
  form,
  saved,
  formRef,
  savedRef,
}: {
  form?: string
  saved?: string
  formRef: RefObject<HTMLParagraphElement | null>
  savedRef: RefObject<HTMLParagraphElement | null>
}) {
  return (
    <>
      {form ? (
        <p ref={formRef} tabIndex={-1} role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
          {form}
        </p>
      ) : null}
      {saved ? (
        <p ref={savedRef} tabIndex={-1} role="status" className="ao-callout ao-callout-success wrap-anywhere">
          {saved}
        </p>
      ) : null}
    </>
  )
}

/**
 * A native details element that stays open once it has been opened or an answer has come,
 * until the person closes it. Without JavaScript the server render of a refusal arrives open.
 * A success opens it only where that is harmless (Change roles): the Disable confirmation must
 * never open by itself, for instance when it is mounted again after the agent was enabled and
 * its state still holds the earlier "Disabled.". `states` are the states of the forms inside it
 * (the Tokens panel has two); only a state that has just changed can open it.
 */
export function Panel({
  summary,
  name,
  states,
  openOnSuccess,
  defaultOpen = false,
  summaryRef,
  children,
}: {
  summary: string
  name: string
  states: readonly FeedbackState[]
  /** Whether a success opens the panel (Change roles yes; the Disable confirmation never). */
  openOnSuccess: boolean
  /** Start open (the Tokens panel after Done). */
  defaultOpen?: boolean
  /** Lets the parent move focus to the summary. */
  summaryRef?: RefObject<HTMLElement | null>
  children: ReactNode
}) {
  const opens = (s: FeedbackState) => isRefusal(s) || (openOnSuccess && Boolean(s.saved))
  const [open, setOpen] = useState(defaultOpen || states.some(opens))
  const [seen, setSeen] = useState(states)
  if (states.some((s, i) => s !== seen[i])) {
    setSeen(states)
    if (states.some((s, i) => s !== seen[i] && opens(s))) setOpen(true)
  }
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="ao-disclosure ao-quiet-panel min-w-0">
      <summary ref={summaryRef}>
        {summary}
        <ForMember name={name} />
      </summary>
      {children}
    </details>
  )
}

export function AddAgentForm({ slug, roles }: { slug: string; roles: RoleOption[] }) {
  return <AddAgentFormBody action={addAgentAction.bind(null, slug)} roles={roles} />
}

function AddAgentFormBody({ action, roles }: { action: Action; roles: RoleOption[] }) {
  const [f, formRef, messageRef] = useFeedback(action, emptyMemberValues)
  const { values } = f.state
  return (
    <form ref={formRef} action={f.formAction} onInput={f.onInput} onSubmit={f.onSubmit} className="ao-surface flex flex-col gap-4 p-5">
      <Field name="displayName" invalid={invalid(f.shown('displayName'))}>
        <FieldLabel>Display name</FieldLabel>
        <Input required dir="auto" readOnly={f.pending} maxLength={DISPLAY_NAME_MAX} autoComplete="off" defaultValue={values.displayName} />
        {f.shown('displayName') ? <FieldError match>{f.shown('displayName')}</FieldError> : null}
      </Field>
      <Field name="handle" invalid={invalid(f.shown('handle'))}>
        <FieldLabel>Handle</FieldLabel>
        <Input
          required
          readOnly={f.pending}
          maxLength={32}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          defaultValue={values.handle}
        />
        <FieldDescription>Used to tag the agent. Stored in lowercase.</FieldDescription>
        {f.shown('handle') ? <FieldError match>{f.shown('handle')}</FieldError> : null}
      </Field>
      <Field name="agentKind" invalid={invalid(f.shown('agentKind'))}>
        <FieldLabel>Agent kind</FieldLabel>
        <Input required readOnly={f.pending} maxLength={AGENT_KIND_MAX} autoComplete="off" spellCheck={false} defaultValue={values.agentKind} />
        <FieldDescription>For example grok or claude-code.</FieldDescription>
        {f.shown('agentKind') ? <FieldError match>{f.shown('agentKind')}</FieldError> : null}
      </Field>
      <RoleChecklist roles={roles} checked={values.roleIds} error={f.shown('roleIds')} pending={f.pending} />
      <Messages form={f.form} saved={f.saved} formRef={messageRef} savedRef={messageRef} />
      <div>
        <Button type="submit" data-variant="solid" disabled={f.pending}>
          Add agent
        </Button>
      </div>
    </form>
  )
}

/**
 * The "add an existing agent" section. It stays mounted when the last addable agent has been
 * added, so that the confirmation is still shown; it renders nothing when nobody can be added
 * and there is nothing to say.
 */
export function AddExistingSection({ slug, agents, roles }: { slug: string; agents: AddableAgent[]; roles: RoleOption[] }) {
  return <AddExistingBody action={addExistingAction.bind(null, slug)} agents={agents} roles={roles} />
}

function AddExistingBody({ action, agents, roles }: { action: Action; agents: AddableAgent[]; roles: RoleOption[] }) {
  const [f, formRef, messageRef] = useFeedback(action, emptyMemberValues)
  const { values } = f.state
  const selectId = useId()
  const headingId = useId()
  if (agents.length === 0 && !f.saved && !f.form) return null
  return (
    <section className="flex flex-col gap-3" aria-labelledby={headingId}>
      <h2 id={headingId} className="text-lg font-medium">Add an existing agent</h2>
      {agents.length > 0 ? (
        <form ref={formRef} action={f.formAction} onInput={f.onInput} onSubmit={f.onSubmit} className="ao-surface flex flex-col gap-4 p-5">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={selectId} className="text-[0.8125rem] font-semibold">Agent</label>
            <select
              id={selectId}
              name="userId"
              required
              defaultValue={values.userId}
              className="ao-select"
            >
              <option value="" disabled>
                Choose an agent
              </option>
              {agents.map((agent) => (
                <option key={agent.userId} value={agent.userId}>
                  {agent.displayName} (@{agent.handle})
                </option>
              ))}
            </select>
          </div>
          <RoleChecklist roles={roles} checked={values.roleIds} error={f.shown('roleIds')} pending={f.pending} />
          <Messages form={f.form} saved={f.saved} formRef={messageRef} savedRef={messageRef} />
          <div>
            <Button type="submit" data-variant="solid" disabled={f.pending}>
              Add to project
            </Button>
          </div>
        </form>
      ) : (
        <Messages form={f.form} saved={f.saved} formRef={messageRef} savedRef={messageRef} />
      )}
    </section>
  )
}

export function ChangeRolesForm({
  slug,
  memberId,
  name,
  roles,
  held,
}: {
  slug: string
  memberId: string
  name: string
  roles: RoleOption[]
  held: string[]
}) {
  return <ChangeRolesBody action={setRolesAction.bind(null, slug, memberId)} name={name} roles={roles} held={held} />
}

function ChangeRolesBody({ action, name, roles, held }: { action: Action; name: string; roles: RoleOption[]; held: string[] }) {
  const [f, formRef, messageRef] = useFeedback(action, { ...emptyMemberValues, roleIds: held })
  return (
    <>
      <Panel summary="Change roles" name={name} states={[f.state]} openOnSuccess>
        <form ref={formRef} action={f.formAction} onInput={f.onInput} onSubmit={f.onSubmit} className="ao-disclosure-body flex flex-col gap-3">
          <RoleChecklist roles={roles} checked={f.state.values.roleIds} error={f.shown('roleIds')} pending={f.pending} name={name} />
          <div>
            <Button type="submit" data-variant="solid" disabled={f.pending}>
              Save roles
              <ForMember name={name} />
            </Button>
          </div>
        </form>
      </Panel>
      {/* Outside the panel, so an answer is never only inside a closed one. */}
      <Messages form={f.form} saved={f.saved} formRef={messageRef} savedRef={messageRef} />
    </>
  )
}

/**
 * Disable (after a confirmation) or Enable, one component for both so that the answer to
 * either stays on screen when the agent changes state: "Disabled." is shown next to Enable.
 * The confirmation is a native details element holding the real submit button, so it works
 * without JavaScript: only "Confirm disable" submits.
 */
export function AgentStateForm({ userId, name, disabled }: { userId: string; name: string; disabled: boolean }) {
  return (
    <AgentStateBody
      disableAction={disableAgentAction.bind(null, userId)}
      enableAction={enableAgentAction.bind(null, userId)}
      name={name}
      disabled={disabled}
    />
  )
}

function AgentStateBody({
  disableAction,
  enableAction,
  name,
  disabled,
}: {
  disableAction: Action
  enableAction: Action
  name: string
  disabled: boolean
}) {
  const [d, dFormRef, dMessageRef] = useFeedback(disableAction, emptyMemberValues)
  const [e, eFormRef, eMessageRef] = useFeedback(enableAction, emptyMemberValues)
  return (
    <>
      {disabled ? (
        <form ref={eFormRef} action={e.formAction} onSubmit={e.onSubmit} className="ao-member-enable">
          <p>Enabling applies in every project the agent belongs to. Its old tokens stay revoked: create a new one where it needs one.</p>
          <div>
            <Button type="submit" disabled={e.pending}>
              Enable
              <ForMember name={name} />
            </Button>
          </div>
        </form>
      ) : (
        <Panel summary="Disable" name={name} states={[d.state]} openOnSuccess={false}>
          <form ref={dFormRef} action={d.formAction} onSubmit={d.onSubmit} className="ao-disclosure-body flex flex-col gap-3">
            <p dir="auto" className="wrap-anywhere">
              Disable {name}? This applies in every project the agent belongs to: its tokens are revoked everywhere, and enabling it again does not bring them back. It cannot be added to a project while it is disabled.
            </p>
            <div>
              <Button type="submit" data-variant="destructive" disabled={d.pending}>
                Confirm disable
                <ForMember name={name} />
              </Button>
            </div>
          </form>
        </Panel>
      )}
      {disabled ? (
        <Messages form={e.form} saved={d.saved} formRef={eMessageRef} savedRef={dMessageRef} />
      ) : (
        <Messages form={d.form} saved={e.saved} formRef={dMessageRef} savedRef={eMessageRef} />
      )}
    </>
  )
}
