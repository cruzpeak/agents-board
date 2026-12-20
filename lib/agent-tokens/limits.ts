// Limits of agent tokens that the screen needs in the browser. This file has no imports, so a client component can read it:
// data.ts is `server-only` and input.ts brings in zod.

/** An agent has up to this many active (not revoked) tokens, so a rotation can overlap (decision 35). */
export const MAX_ACTIVE_TOKENS = 2

/** agent_tokens_label_check: 1 to 100 characters. */
export const LABEL_MAX = 100
