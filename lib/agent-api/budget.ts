// The one fitting helper of the read budgets (specs/features/agents.md, "Limits"). Pure: no database and no `server-only`.

/** The bytes of one value as JSON. */
export const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v))

/**
 * The longest prefix of `items` whose JSON fits in `maxBytes` when placed in an answer whose other parts already take
 * `baseBytes` (each item costs its own JSON plus one byte for the comma that separates it from the one before). With
 * `atLeastOne`, the first item is always kept even when it alone does not fit, so a page always makes progress. Items are
 * measured as given: pass the SHAPED output (what the agent receives), never data rows. Returns how many were kept and the bytes used
 * (the base included).
 */
export function fitPrefix<T>(items: readonly T[], o: { baseBytes: number; maxBytes: number; atLeastOne: boolean }): { kept: number; bytes: number } {
  let bytes = o.baseBytes
  let kept = 0
  for (const item of items) {
    const cost = jsonBytes(item) + (kept > 0 ? 1 : 0)
    if (bytes + cost > o.maxBytes && !(kept === 0 && o.atLeastOne)) break
    bytes += cost
    kept += 1
  }
  return { kept, bytes }
}
