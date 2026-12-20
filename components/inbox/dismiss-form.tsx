'use client'

import { Button } from '@ui-sdk/react/button'
import { useActionState, useEffect, useRef } from 'react'
import { Panel } from '@/components/card/action-forms'
import { useMarkSubmitted } from '@/components/card/use-answer'
import { emptyDismissState, type DismissState } from '@/lib/notifications/form-state'
import type { Segments } from '@/lib/notifications/inbox-page'
import { Sentence } from './segments'

type DismissAction = (previous: DismissState, formData: FormData) => Promise<DismissState>

/**
 * Dismiss on one inbox item. A tag, an answer or a picked Decision is dismissed with one press. A question or a handed-over card is
 * dismissed in two steps (`confirm` is its sentence and the button's words): the disclosure says what stays true, so a blocking
 * question is never dismissed by mistake and then forgotten. The `action` is bound by a Server Component (item, card and entry are
 * never read from the form) and must keep its identity (AGENTS.md); a native form, so it works without scripts. `name` is "m41" and
 * `where` is " on #12 in CruzPeak", read only by a screen reader, so the page's buttons all have different names.
 */
export function DismissForm({ action, name, card, project, confirm }: { action: DismissAction; name: string; card: number; project: string; confirm: { parts: Segments; button: string } | null }) {
  // " on #12 in CruzPeak" for a screen reader; the project's name is written by a person, so it is isolated in a `bdi`.
  const where = (
    <>
      {' '}
      on #{card} in <bdi dir="auto">{project}</bdi>
    </>
  )
  const [state, formAction, pending] = useActionState(action, emptyDismissState)
  // A later submit of this form hides the page's note about the earlier dismissal (as the Decisions page's notes go).
  const markSubmitted = useMarkSubmitted()
  const messageRef = useRef<HTMLParagraphElement>(null)
  const answered = state !== emptyDismissState
  useEffect(() => {
    if (state.message) messageRef.current?.focus()
  }, [state])
  const message = state.message ? (
    <div role="alert" className="ao-callout ao-callout-danger wrap-anywhere">
      <p ref={messageRef} tabIndex={-1}>
        {state.message}
      </p>
    </div>
  ) : null

  if (confirm === null) {
    return (
      <form action={formAction} onSubmit={markSubmitted} data-form={`dismiss-${name}`} className="ao-inbox-dismiss">
        {message}
        <div>
          {/* The plain button of the SDK (it has only solid and destructive), set quiet by our class: regular weight and muted ink, like the closed disclosure beside it. */}
          <Button type="submit" className="ao-dismiss" disabled={pending}>
            Dismiss<span className="sr-only"> {name}{where}</span>
          </Button>
        </div>
      </form>
    )
  }
  return (
    <Panel summary="Dismiss" hidden={<>{name}{where}</>} answered={answered} answer={state}>
      <form action={formAction} onSubmit={markSubmitted} data-form={`dismiss-${name}`} className="flex min-w-0 flex-col gap-3">
        <p>
          <Sentence parts={confirm.parts} />
        </p>
        {message}
        <div>
          <Button type="submit" disabled={pending}>
            {confirm.button}
            <span className="sr-only">{where}</span>
          </Button>
        </div>
      </form>
    </Panel>
  )
}
