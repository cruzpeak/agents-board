import type { BoardStage } from './data'
import { parseNumber, type CardType } from './input'

// What the board screen needs to say about the data, as pure functions with no database: safe to
// import in the browser and easy to test.

export const TYPE_LABELS: Record<CardType, string> = { feature: 'Feature', bug: 'Bug', chore: 'Chore', content: 'Content' }
export const PRIORITY_LABELS = { high: 'High', medium: 'Medium', low: 'Low' } as const

/** The two stages where the Definition of Ready checklist is shown on a card: the ones where it is still being worked on. */
export const showsReadiness = (stageKey: string) => stageKey === 'backlog' || stageKey === 'refining'

export type LimitState = 'none' | 'under' | 'at' | 'over'

/** How full a stage is against its limit. A stage without a limit is `none`. */
export function limitState(count: number, limit: number | null): LimitState {
  if (limit === null) return 'none'
  if (count > limit) return 'over'
  return count === limit ? 'at' : 'under'
}

export type BoardTarget = { number: number; stageKey: string; stageName: string; message: string }

/**
 * The card the board was opened to show (after a create or a move), and the sentence about it. The address
 * only names a card number: the sentence is built from where that card is on the board just read, and is
 * the same neutral statement of fact whatever brought the person here (a create, a move, a reload, a
 * bookmark or a link typed by hand), so it can never claim something that did not happen. A number that is
 * not a plain number, or not on the board, shows nothing.
 */
export function targetFor(stages: readonly BoardStage[], rawCard: unknown): BoardTarget | null {
  const number = parseNumber(rawCard)
  if (number === null) return null
  for (const stage of stages) {
    if (!stage.cards.some((c) => c.number === number)) continue
    return { number, stageKey: stage.key, stageName: stage.name, message: `Card #${number} is in ${stage.name}.` }
  }
  return null
}

/**
 * The number a `?gone=` address names, when it is a plain number that is not on the board (so it is worth
 * asking the database whether that card is archived). Anything else is null and nothing is looked up.
 */
export function goneCandidate(stages: readonly BoardStage[], rawGone: unknown): number | null {
  const number = parseNumber(rawGone)
  if (number === null) return null
  return stages.some((s) => s.cards.some((c) => c.number === number)) ? null : number
}
