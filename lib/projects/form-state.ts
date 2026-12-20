import type { FieldErrors } from './input'

export type ProjectFormValues = { name: string; slug: string; description: string }

/** What a project form shows after a submit. `values` keeps what was typed. */
export type ProjectFormState = {
  values: ProjectFormValues
  fields: FieldErrors
  /** An error that belongs to no field. */
  form?: string
  saved?: boolean
}

export const emptyValues: ProjectFormValues = { name: '', slug: '', description: '' }
