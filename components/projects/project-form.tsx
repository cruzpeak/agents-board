'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Textarea } from '@ui-sdk/react/textarea'
import { useActionState, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { emptyValues, type ProjectFormState } from '@/lib/projects/form-state'
import { DESCRIPTION_MAX, NAME_MAX, SLUG_MAX } from '@/lib/projects/limits'
import { suggestSlug } from '@/lib/projects/slug'

type Props = {
  action: (previous: ProjectFormState, formData: FormData) => Promise<ProjectFormState>
  initial?: ProjectFormState['values']
  /** `create`: the slug is typed here. `rename`: the slug is shown and never sent. */
  mode: 'create' | 'rename'
  submitLabel: string
}

// While a submit is in flight the fields are read-only (a disabled field would not be submitted) so
// nothing typed then is lost when the action finishes and React resets the fields.
// A native form posting to a server action: it also submits without JavaScript.
// The inputs are uncontrolled, so text typed before React has hydrated the page stays.
// The slug suggestion reads the name field's current value and applies only until the
// person types in the slug field themselves. Without JavaScript the suggestion is not
// shown; an empty slug is filled in from the name on the server.
export function ProjectForm({ action, initial = emptyValues, mode, submitLabel }: Props) {
  const [state, formAction, pending] = useActionState(action, { values: initial, fields: {} })
  // Errors and "Saved." belong to one result. Editing a field dismisses what that result said about it.
  const [edited, setEdited] = useState<{ result: ProjectFormState; names: string[] }>({ result: state, names: [] })
  const formRef = useRef<HTMLFormElement>(null)
  const slugEdited = useRef(false)
  const suggesting = useRef(false)

  const touched = edited.result === state ? edited.names : []
  const shown = (name: 'name' | 'slug' | 'description') => (touched.includes(name) ? undefined : state.fields[name])

  const field = useCallback(
    (name: string) => formRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`) ?? null,
    [],
  )

  // Sets the slug as if typed (so the field's own listeners see it), without counting as an edit.
  const suggest = useCallback((value: string) => {
    const slug = field('slug')
    if (!slug || slug.value === value) return
    suggesting.current = true
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(slug, value)
    slug.dispatchEvent(new Event('input', { bubbles: true }))
    suggesting.current = false
  }, [field])

  // Text typed before hydration: suggest once if there is a name and no slug; a slug already there counts as edited.
  useEffect(() => {
    if (mode !== 'create') return
    const name = field('name')
    const slug = field('slug')
    if (!name || !slug) return
    if (slug.value !== '') slugEdited.current = true
    else if (name.value !== '') suggest(suggestSlug(name.value))
  }, [mode, field, suggest])

  useEffect(() => {
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [state])

  function onInput(event: FormEvent<HTMLFormElement>) {
    const target = event.target as HTMLInputElement
    const changed = target.name
    if (changed === 'slug' && !suggesting.current) slugEdited.current = target.value !== ''
    if (changed === 'name' && mode === 'create' && !slugEdited.current) suggest(suggestSlug(target.value))
    setEdited((previous) => {
      const names = previous.result === state ? previous.names : []
      return names.includes(changed) ? previous : { result: state, names: [...names, changed] }
    })
  }

  const invalid = (message?: string) => (message ? true : undefined)

  return (
    <form ref={formRef} action={formAction} onInput={onInput} className="ao-surface flex flex-col gap-4 p-5">
      <Field name="name" invalid={invalid(shown('name'))}>
        <FieldLabel>Name</FieldLabel>
        <Input required dir="auto" readOnly={pending} maxLength={NAME_MAX} autoComplete="off" defaultValue={state.values.name} />
        {shown('name') ? <FieldError match>{shown('name')}</FieldError> : null}
      </Field>

      {mode === 'create' ? (
        <Field name="slug" invalid={invalid(shown('slug'))}>
          <FieldLabel>Slug</FieldLabel>
          <Input readOnly={pending} maxLength={SLUG_MAX} autoComplete="off" spellCheck={false} defaultValue={state.values.slug} />
          <FieldDescription>
            Used in the address. Lowercase letters, numbers and hyphens. It cannot be changed after the project is created.
          </FieldDescription>
          {shown('slug') ? <FieldError match>{shown('slug')}</FieldError> : null}
        </Field>
      ) : (
        <p className="text-sm wrap-anywhere">
          <span className="text-ink-muted">Slug </span>
          <code>{state.values.slug}</code>
          <span className="text-ink-muted"> (cannot be changed)</span>
        </p>
      )}

      <Field name="description" invalid={invalid(shown('description'))}>
        <FieldLabel>Description (optional)</FieldLabel>
        <Textarea dir="auto" readOnly={pending} rows={4} maxLength={DESCRIPTION_MAX} defaultValue={state.values.description} />
        {shown('description') ? <FieldError match>{shown('description')}</FieldError> : null}
      </Field>

      {state.form && touched.length === 0 ? <p role="alert" className="ao-callout ao-callout-danger">{state.form}</p> : null}
      {state.saved && touched.length === 0 ? <p role="status" className="ao-callout ao-callout-success">Saved.</p> : null}

      <div>
        <Button type="submit" data-variant="solid" disabled={pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  )
}
