import type { FieldErrors } from './input'

/** What the member forms keep between submits, so a refusal never loses what was typed. */
export type MemberFormValues = {
  displayName: string
  handle: string
  agentKind: string
  userId: string
  roleIds: string[]
}

export type MemberFormState = {
  values: MemberFormValues
  fields: FieldErrors
  /** An error that belongs to no field. */
  form?: string
  /** A confirmation of what was done. */
  saved?: string
}

export const emptyMemberValues: MemberFormValues = { displayName: '', handle: '', agentKind: '', userId: '', roleIds: [] }
