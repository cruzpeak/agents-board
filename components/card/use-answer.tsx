'use client'

import { createContext, useActionState, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'

/** What every card form's state has in common: field errors (by field name: the card's, or the thread's), a form-level sentence, and what an action said it did. */
export type Answer = { fields: Partial<Record<string, string>>; form?: string; stale?: boolean; saved?: string }

const AnswerScopeContext = createContext<{ active: string | null; setActive: (id: string) => void; epoch: string } | null>(null)

/**
 * Forms inside one scope (the criteria of a card: every row's Edit and Remove, and the Add form) show only the latest
 * answer: when one of them is submitted, the answers of the others are hidden, so "AC2 saved." does not hang on
 * the page after AC1 was removed.
 *
 * `resetKey` changes after each success of the actions panel (a redirect to the same page). An answer given before that
 * is not shown any more ("AC1 added.", "Links saved." or a stale refusal that is no longer true must not sit next to the new
 * note). The forms are not remounted for this: what they hold (typed text, their base version) is not touched.
 */
export function AnswerScope({ children, resetKey = '' }: { children: ReactNode; resetKey?: string }) {
  const [active, setActive] = useState<string | null>(null)
  return <AnswerScopeContext value={{ active, setActive, epoch: resetKey }}>{children}</AnswerScopeContext>
}

const PageNotesContext = createContext<{ submitted: boolean; mark: () => void } | null>(null)

/**
 * Wraps the card page. A sentence the page states about the last thing that left it ("Card #1 moved...", "m5 is answered by m14.")
 * is shown with `UntilSubmitted`: once any in-place form of the page (`useAnswer`) is submitted in the same epoch (`resetKey`: the
 * whole query string of the address, so every note an address can carry starts a new epoch), it is not shown any more, so the page never holds two statuses, the old fact beside the new answer.
 */
export function PageNotes({ resetKey = '', children }: { resetKey?: string; children: ReactNode }) {
  const [at, setAt] = useState<string | null>(null)
  return <PageNotesContext value={{ submitted: at === resetKey, mark: () => setAt(resetKey) }}>{children}</PageNotesContext>
}

/** For a form that does not use `useAnswer` (the inbox's Dismiss): the function to call on submit, so the page's note is not shown beside the form's own answer. */
export function useMarkSubmitted(): () => void {
  const page = useContext(PageNotesContext)
  return () => page?.mark()
}

/** Shows its children until an in-place form is submitted in the current epoch (see `PageNotes`). */
export function UntilSubmitted({ children }: { children: ReactNode }) {
  const page = useContext(PageNotesContext)
  return page?.submitted ? null : children
}

/**
 * The shared behaviour of the card forms, as in the members screen: the server's answer comes back as state,
 * editing a field dismisses what that answer said about it, and after each answer focus goes to the first invalid
 * field or, failing that, to the message (the submit button was disabled while the request ran, so focus would
 * otherwise fall back to the page).
 *
 * `action` must be a prop of the component that calls this hook, bound by a parent: an action bound here would be
 * a new function on every render, and a post without JavaScript would make the server render retry forever (AGENTS.md).
 */
export function useAnswer<S extends Answer>(action: (previous: S, formData: FormData) => Promise<S>, initial: S) {
  // The form's first state, kept: callers build `initial` inline, and `answered` compares against it.
  const [first] = useState(initial)
  // React's types ask for `Awaited<S>` of a generic S, which TypeScript cannot reduce; S is a plain object here.
  const [state, formAction, pending] = useActionState<Answer, FormData>(action as never, first) as unknown as [S, (payload: FormData) => void, boolean]
  const [edited, setEdited] = useState<{ result: S; names: string[] }>({ result: state, names: [] })
  const formRef = useRef<HTMLFormElement>(null)
  const messageRef = useRef<HTMLParagraphElement>(null)
  const wantsFocus = useRef(false)
  const scope = useContext(AnswerScopeContext)
  const pageNotes = useContext(PageNotesContext)
  const id = useId()
  // The answer is shown only if it was given in the current epoch of the scope (see `AnswerScope`).
  const epoch = scope?.epoch
  const [stamp, setStamp] = useState<{ state: S; epoch: string | undefined }>({ state, epoch })
  if (stamp.state !== state) setStamp({ state, epoch })
  const fresh = stamp.epoch === epoch
  const current = fresh && (!scope || scope.active === null || scope.active === id)

  const touched = edited.result === state ? edited.names : []
  const shown = (name: string) => (touched.includes(name) || !fresh ? undefined : state.fields[name])
  const answered = state !== first
  // A refusal is showing (a sentence or a field error). Not tied to the epoch: the epoch only decides what is SHOWN, never whether the form may adopt server values: what the form shows belongs to the version it posts, and is not for the page to replace.
  const refusing = Boolean(state.form) || Object.keys(state.fields).length > 0

  useEffect(() => {
    if (state === first) return
    const field = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (field) field.focus()
    else wantsFocus.current = Boolean(state.form || state.saved)
  }, [state, first])

  // The message may only appear in the render after the answer (a refreshed page), so try on each render.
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

  // The refs come back beside the rest, so the rest is not treated as a ref by the lint rule (as in the members hook).
  return [
    {
    state,
    formAction,
    pending,
    onInput,
    shown,
    answered,
    refusing,
    /** Nothing typed since the last answer and no refusal showing: the form may adopt newer server values (`useBase`). */
    clean: touched.length === 0 && !refusing,
    /** The form-level sentence and what the action said, until something is edited. */
    // Also tells the page: a sentence it stated about an earlier success is not shown beside this form's answer (`PageNotes`).
    onSubmit: () => {
      scope?.setActive(id)
      pageNotes?.mark()
    },
    form: touched.length === 0 && current ? state.form : undefined,
    saved: touched.length === 0 && current ? state.saved : undefined,
    stale: touched.length === 0 && current ? state.stale : undefined,
    },
    formRef,
    messageRef,
  ] as const
}

export const invalid = (message?: string) => (message ? true : undefined)

/** The form's own sentence: an alert for a refusal, a status for what the action did. Focusable so focus can move here. */
export function Messages({
  form,
  saved,
  messageRef,
  children,
}: {
  form?: string
  saved?: ReactNode
  messageRef: React.RefObject<HTMLParagraphElement | null>
  /** After the sentence, in the same alert (the stale refusal's link). */
  children?: React.ReactNode
}) {
  if (form) {
    return (
      <div role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
        <div className="flex min-w-0 flex-col gap-1">
          <p ref={messageRef} tabIndex={-1}>
            {form}
          </p>
          {children}
        </div>
      </div>
    )
  }
  if (saved) {
    return (
      <p ref={messageRef} tabIndex={-1} role="status" className="ao-callout ao-callout-success wrap-anywhere">
        {saved}
      </p>
    )
  }
  return null
}
