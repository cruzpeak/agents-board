import { useState } from 'react'
import { initialBase, nextBase, type FormBase } from '@/lib/cards/form-base'

/**
 * The base of a form with values the server holds (see `nextBase`): the values it shows and the version it posts. It is state of
 * the form, adopted and advanced on each render by the pure rule, so it is right whether or not the form was remounted.
 * `clean` is "nothing typed since the last answer and no refusal showing".
 * `refusedVersion` is the version a refused answer carried, when the form mounts showing that answer: it seeds the INITIAL base
 * only (`initialBase`), so the first render after a refused post does not take the card's current version for the shown values'.
 */
export function useBase<V extends Record<string, string>>(server: V, version: number, clean: boolean, refusedVersion?: number): FormBase<V> {
  const [base, setBase] = useState<FormBase<V>>(() => initialBase({ values: server, version }, refusedVersion))
  const next = nextBase(base, { values: server, version }, clean)
  // Derived during render, the way React asks for state that follows props.
  if (next !== base) setBase(next)
  return next
}
