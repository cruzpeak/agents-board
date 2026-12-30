import { describe, expect, it } from 'vitest'
import { INBOX_BYTES_MAX } from '@/lib/notifications/limits'
import { OPEN_LIST_MAX, TAGGED_MAX, WRITE_STATEMENT_TIMEOUT_MS } from './limits'
import {
  BLOCKING_LIST_MAX,
  CARDS_SCAN_MAX,
  CARD_CRITERIA_BYTES_MAX,
  CARD_CRITERIA_MAX,
  CARD_THREAD_BYTES_MAX,
  ENTRY_TAGS_MAX,
  MCP_CARD_CORE_BYTES,
  MCP_READ_BUDGET,
  READ_PAGE_BYTES_MAX,
  READ_PAGE_DEFAULT,
  READ_PAGE_MAX,
  READ_STATEMENT_TIMEOUT_MS,
  REST_READ_BUDGET,
} from './read-limits'

describe('the read limits', () => {
  it('restate the numbers they are the same as', () => {
    expect(ENTRY_TAGS_MAX).toBe(TAGGED_MAX)
    expect(BLOCKING_LIST_MAX).toBe(OPEN_LIST_MAX)
    expect(READ_PAGE_BYTES_MAX).toBe(INBOX_BYTES_MAX)
  })

  it('are the numbers the docs state', () => {
    expect([READ_PAGE_DEFAULT, READ_PAGE_MAX, CARD_CRITERIA_MAX, CARDS_SCAN_MAX]).toEqual([100, 100, 100, 500])
    expect([READ_PAGE_BYTES_MAX, CARD_CRITERIA_BYTES_MAX, CARD_THREAD_BYTES_MAX]).toEqual([131_072, 65_536, 131_072])
  })

  it('give the REST routes one frozen budget', () => {
    expect(REST_READ_BUDGET).toEqual({ pageBytes: READ_PAGE_BYTES_MAX, cardCriteriaBytes: CARD_CRITERIA_BYTES_MAX, cardThreadBytes: CARD_THREAD_BYTES_MAX })
    expect(Object.isFrozen(REST_READ_BUDGET)).toBe(true)
  })

  it('give the MCP tools one frozen, smaller budget and the threshold above which get_card omits the long texts (decision 61)', () => {
    expect(MCP_READ_BUDGET).toEqual({ pageBytes: 32_768, cardCriteriaBytes: 8_192, cardThreadBytes: 24_576 })
    expect(Object.isFrozen(MCP_READ_BUDGET)).toBe(true)
    expect(MCP_CARD_CORE_BYTES).toBe(24_576)
  })

  it('bound a read statement shorter than a write statement and far below the 30 s of the routes', () => {
    expect(READ_STATEMENT_TIMEOUT_MS).toBeLessThan(WRITE_STATEMENT_TIMEOUT_MS)
    expect(READ_STATEMENT_TIMEOUT_MS * 10).toBeLessThanOrEqual(30_000)
  })
})
