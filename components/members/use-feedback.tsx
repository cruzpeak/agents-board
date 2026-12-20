'use client'

import { createContext, useActionState, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { MemberFormState } from '@/lib/members/form-state'

export type Action = (previous: MemberFormState, formData: FormData) => Promise<MemberFormState>

/** What every form's state has in common: field errors, a form-level error and a confirmation. */
export type FeedbackState = { fields: { [name: string]: string | undefined }; form?: string; saved?: string }

/** An answer that says the change was not made (a refusal or a field error), as opposed to a success. */
export const isRefusal = (state: FeedbackState) => Boolean(state.form || Object.keys(state.fields).length > 0)

export const hasResult = (state: FeedbackState) =>
  Boolean(state.form || state.saved || Object.keys(state.fields).length > 0)

const AnswerScopeContext = createContext<{ active: string | null; setActive: (id: string) => void } | null>(null)

/**
 * Forms inside one scope (a member's row, or the add forms) show only the latest answer: when
 * one of them is submitted, the answers of the others are hidden.
 */
export function AnswerScope({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<string | null>(null)
  return <AnswerScopeContext value={{ active, setActive }}>{children}</AnswerScopeContext>
}

/**
 * The shared behaviour of the member forms, as in the project form: the server's answer
 * comes back as state, editing a field dismisses what that answer said about it, and after
 * each answer focus goes to the first invalid field or, failing that, to the message (the
 * submit button was disabled while the request ran, so focus would otherwise be on the page).
 *
 * `action` must be a prop of the component that calls this hook, bound by a parent: an action
 * bound here would be a new function on every render (specs/features/members.md).
 *
 * Returns the feedback, the ref of the form and the ref to put on the message element.
 * The refs come back beside the rest so the rest is not treated as a ref by the lint rule.
 */
export function useFeedback(action: Action, initial: MemberFormState['values']) {
  return useFormFeedback(action, { values: initial, fields: {} } satisfies MemberFormState)
}

/**
 * `useFeedback` for any state shape with `fields`, `form` and `saved` (the token forms use it too). `initial` is the whole
 * initial state; pass a constant or something stable.
 */
export function useFormFeedback<S extends FeedbackState>(action: (previous: S, formData: FormData) => Promise<S>, initial: S) {
  // `Awaited<S>` cannot be resolved for a generic S, so the call is typed through unknown; the result is exactly S.
  const [state, formAction, pending] = useActionState(
    action as unknown as (previous: unknown, formData: FormData) => Promise<unknown>,
    initial as unknown,
  ) as unknown as [S, (formData: FormData) => void, boolean]
  const [edited, setEdited] = useState<{ result: S; names: string[] }>({ result: state, names: [] })
  const formRef = useRef<HTMLFormElement>(null)
  const messageRef = useRef<HTMLParagraphElement>(null)
  const wantsFocus = useRef(false)
  const scope = useContext(AnswerScopeContext)
  const id = useId()
  const current = !scope || scope.active === null || scope.active === id

  const touched = edited.result === state ? edited.names : []
  const shown = (name: string) => (touched.includes(name) ? undefined : state.fields[name])

  useEffect(() => {
    if (!hasResult(state)) return
    const field = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (field) field.focus()
    else wantsFocus.current = Boolean(state.form || state.saved)
  }, [state])

  // The message may only appear in the render after the answer (a refreshed page), so try each render.
  useEffect(() => {
    if (wantsFocus.current && messageRef.current) {
      wantsFocus.current = false
      messageRef.current.focus()
    }
  })

  function onInput(event: FormEvent<HTMLFormElement>) {
    const changed = (event.target as HTMLInputElement).name
    setEdited((previous) => {
      const names = previous.result === state ? previous.names : []
      return names.includes(changed) ? previous : { result: state, names: [...names, changed] }
    })
  }

  return [
    {
      state,
      formAction,
      pending,
      onInput,
      onSubmit: () => scope?.setActive(id),
      shown,
      /** The form-level message and the confirmation, until something is edited. */
      form: touched.length === 0 && current ? state.form : undefined,
      saved: touched.length === 0 && current ? state.saved : undefined,
    },
    formRef,
    messageRef,
  ] as const
}
