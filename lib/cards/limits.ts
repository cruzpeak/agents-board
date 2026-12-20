// The limits the database enforces on cards (cards_*_check and card_acceptance_criteria_*_check
// in the board migration). Counted in characters (code points), the way Postgres counts them.
// tests/db/cards.test.ts proves each boundary on both sides. Safe to import in the browser.
export const TITLE_MAX = 200
/** problem, technical approach, test plan, QA plan, release notes, design notes: each at most this. */
export const LONG_TEXT_MAX = 10000
export const CRITERION_TEXT_MAX = 2000
export const BLOCK_REASON_MAX = 2000
/** A handoff's verified, not verified, changed and next-step texts (card_stage_changes_*_check): each at most this. */
export const HANDOFF_TEXT_MAX = 5000
/** A thread entry's body (card_entries_body_check). */
export const ENTRY_BODY_MAX = 10000
/** A Decision's context (card_entries_decision_body_check). */
export const DECISION_CONTEXT_MAX = 2000
/** An option's label and its trade-off (card_decision_options_label_check and card_decision_options_trade_off_check). */
export const OPTION_LABEL_MAX = 200
export const OPTION_TRADE_OFF_MAX = 300
export const OPTIONS_MIN = 2
export const OPTIONS_MAX = 4
export const BRANCH_MAX = 255
export const URL_MAX = 2000
export const COMMIT_SHA_MIN = 7
export const COMMIT_SHA_MAX = 40
/** `listCards` with `waitingOnMe` looks at most this many cards per call (the agent API's `GET /cards?waiting=me`, task A8d). */
export const CARDS_SCAN_MAX = 500
/** cards.version is an integer column. */
export const VERSION_MAX = 2147483647

export const CARD_TYPES = ['feature', 'bug', 'chore', 'content'] as const
export const PRIORITIES = ['high', 'medium', 'low', 'none'] as const
