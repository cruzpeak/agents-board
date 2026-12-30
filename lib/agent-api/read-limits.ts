// The bounds of the agent API's reads (specs/features/agents.md, "Limits"). Pure: no database and no `server-only`.

/** The byte budget of one page of a list read (GET /cards, /cards/{n}/criteria, /cards/{n}/entries). Same as `INBOX_BYTES_MAX`. */
export const READ_PAGE_BYTES_MAX = 131_072
/** The card read: its criteria part and its thread part each have their own budget; the card's own fields are always whole. */
export const CARD_CRITERIA_BYTES_MAX = 65_536
export const CARD_THREAD_BYTES_MAX = 131_072
/** At most this many criteria in the card read (the rest through GET /cards/{n}/criteria). */
export const CARD_CRITERIA_MAX = 100
/** Page sizes: GET /cards, /criteria and /entries take `limit` 1 to 100, default 100. */
export const READ_PAGE_DEFAULT = 100
export const READ_PAGE_MAX = 100
/** GET /cards?waiting=me looks at most this many cards per request (the data layer's `CARDS_SCAN_MAX`, restated here for the docs and tests). */
export { CARDS_SCAN_MAX } from '@/lib/cards/limits'
/** Tags of an entry in any read: at most this many users and this many roles (`truncated: true` when cut). Same as `TAGGED_MAX`. */
export const ENTRY_TAGS_MAX = 50
/** At most this many entry numbers in a list card's `blockingOpen`. Same as `OPEN_LIST_MAX`. */
export const BLOCKING_LIST_MAX = 20

/**
 * Set local to the transaction of every read (`inReadTransaction`, `frame.ts`): a statement or a lock wait that runs longer is
 * cancelled and the read answers 503 `unavailable`. Three seconds: a read statement is an index lookup or a bounded scan (the
 * slowest measured at stress sizes, the inbox page over 200,000 open items before its query was rewritten, took 0.15 s), so 3 s
 * is twenty times that; it is shorter than the write frame's 10 s
 * (`WRITE_STATEMENT_TIMEOUT_MS`) because a read holds no lock and a retry costs nothing, and far below the routes' `maxDuration`
 * of 30 s, so a runaway statement is cancelled by the database long before the platform would cut the request.
 */
export const READ_STATEMENT_TIMEOUT_MS = 3_000

/**
 * Also set local to a read's transaction: how long it may sit open between two statements (the shaping of the answer and the network
 * run there). A read does milliseconds of work between statements, so 10 s is generous; it is below the write frame's 15 s
 * (`WRITE_IDLE_IN_TRANSACTION_MS`, which also covers a stalled client holding the project lock) and a third of `maxDuration`, so a
 * connection abandoned mid-read is released by the database well before the platform would cut the request.
 */
export const READ_IDLE_IN_TRANSACTION_MS = 10_000

/** The budgets a read operation applies; the REST routes pass `REST_READ_BUDGET`, the MCP tools `MCP_READ_BUDGET` (decision 61). */
export type ReadBudget = { pageBytes: number; cardCriteriaBytes: number; cardThreadBytes: number }
export const REST_READ_BUDGET: ReadBudget = Object.freeze({
  pageBytes: READ_PAGE_BYTES_MAX,
  cardCriteriaBytes: CARD_CRITERIA_BYTES_MAX,
  cardThreadBytes: CARD_THREAD_BYTES_MAX,
})

/**
 * What the MCP read tools pass (decision 61). A tool answer lands in a model's context: Claude Code warns over 10,000 tokens, caps
 * an answer at 25,000 tokens and saves text over 50,000 characters to a file. These keep a list answer to a page of about 32 KB
 * of JSON (the shaping counts the bytes of what it sends; it always keeps at least one entry, so one entry larger than the
 * budget is still sent whole). Paging, `next`, `hasMore` and `hasEarlier` work at any budget, so a smaller one only means more pages.
 */
export const MCP_READ_BUDGET: ReadBudget = Object.freeze({
  pageBytes: 32_768,
  cardCriteriaBytes: 8_192,
  cardThreadBytes: 24_576,
})

/**
 * `get_card` answers the card's own fields whole while the card without its criteria and thread serializes to at most this many
 * bytes. Above it, each of the six long texts is replaced by `{ omitted: true, chars }` and `get_card_text` returns one whole
 * (decision 61). The card's own fields are never cut: they reach 290,909 bytes at their limits.
 */
export const MCP_CARD_CORE_BYTES = 24_576

/**
 * The target for the whole `get_card` result (both text blocks, the data sentence included). The card's own fields are shaped
 * first; the criteria part and the thread part then take what is left of this, never more than their `MCP_READ_BUDGET` limits, and
 * fewer items (down to none of the thread, and one criterion) when little is left, with the cursor to read on with `get_criteria`
 * and `get_messages`. A card whose own fields alone pass it is the residual case: it is measured, not cut (decision 61).
 */
export const MCP_GET_CARD_BYTES = 45_000
