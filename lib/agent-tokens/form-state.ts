// What the token forms keep between submits. No import here (it is read in the browser).

export type CreateTokenState = {
  /** What was typed, so a refusal never loses it. */
  values: { label: string }
  fields: { label?: string }
  /** An error that belongs to no field. */
  form?: string
  /** The sentence that says the token was made. */
  saved?: string
  /**
   * The new token, ONLY on the answer to a create that worked: the one time it is shown (specs/features/agents.md, "The owner's
   * screen"). Every other answer, and the initial state, has none. The create form is not rendered while this is set,
   * because `useActionState` posts the previous state back to the server with the next submit.
   */
  created?: { token: string; prefix: string; label: string }
}

export type RevokeTokenState = {
  fields: Record<string, never>
  form?: string
  saved?: string
}

export const emptyCreateState: CreateTokenState = { values: { label: '' }, fields: {} }
export const emptyRevokeState: RevokeTokenState = { fields: {} }
