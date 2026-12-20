import type { DecisionValues, OptionRowName } from './form-state'
import type { ThreadFieldErrors } from './input'

// The two rules that belong to the "Ask for a Decision" form and to nothing else (pure, so they are tested without a server):
// which of its four rows are sent, and which row the recommended radio points at once the empty ones are gone. Every other rule
// is `parseDecisionInput`; this file only reshapes what the form typed into what that function takes, and its errors back.

export const ROWS = [1, 2, 3, 4] as const
export type Row = (typeof ROWS)[number]

export const rowFields = (n: Row): [OptionRowName, OptionRowName] => [`option${n}`, `option${n}TradeOff`]

/**
 * A third or fourth row left fully empty is dropped; every other row is sent as typed, so a row with only one of its two fields
 * gets the data layer's own error on the empty one. The radio holds a row number: it becomes the position among the rows kept,
 * and a radio on a dropped row or on none is no choice at all (`null`, which the data layer refuses as "Choose the recommended
 * option").
 */
export function decisionRows(values: DecisionValues): { kept: Row[]; options: { label: string; tradeOff: string }[]; recommended: number | null } {
  const kept = ROWS.filter((n) => {
    if (n <= 2) return true
    const [label, tradeOff] = rowFields(n)
    return values[label].trim() !== '' || values[tradeOff].trim() !== ''
  })
  const options = kept.map((n) => {
    const [label, tradeOff] = rowFields(n)
    return { label: values[label], tradeOff: values[tradeOff] }
  })
  const chosen = /^[1-4]$/.test(values.recommended) ? Number(values.recommended) : 0
  const at = kept.findIndex((n) => n === chosen)
  return { kept, options, recommended: at === -1 ? null : at + 1 }
}

/** The data layer's errors, keyed by position among the rows kept, turned back into the form's rows. Anything the form has no field for is dropped. */
export function decisionFieldErrors(kept: Row[], fields: ThreadFieldErrors): ThreadFieldErrors {
  const out: ThreadFieldErrors = {}
  for (const [name, message] of Object.entries(fields)) {
    const m = /^option([1-4])(TradeOff)?$/.exec(name)
    if (m) {
      const row = kept[Number(m[1]) - 1]
      if (row) out[`option${row}${m[2] ?? ''}` as OptionRowName] = message
    } else if (name === 'context' || name === 'blocking' || name === 'recommended' || name === 'options') {
      out[name] = message
    }
  }
  return out
}
