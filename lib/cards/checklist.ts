// The Definition of Ready checklist: a pure function, no database. An item is done when its field is
// filled; nothing is ticked by hand. Safe to import in the browser.

export type ChecklistKey =
  | 'problem'
  | 'criteria'
  | 'technical-approach'
  | 'test-plan'
  | 'qa-plan'
  | 'release-notes'
  | 'priority'
  | 'design-notes'

export type ChecklistItem = { key: ChecklistKey; label: string; done: boolean }

/** The fields of a card the checklist reads. */
export type ChecklistFields = {
  problem: string
  technicalApproach: string
  testPlan: string
  qaPlan: string
  releaseNotes: string
  designNotes: string
  priority: string | null
  touchesUi: boolean
}

export const CHECKLIST_LABELS: Record<ChecklistKey, string> = {
  problem: 'Problem',
  criteria: 'At least one acceptance criterion',
  'technical-approach': 'Technical approach',
  'test-plan': 'Test plan',
  'qa-plan': 'QA plan',
  'release-notes': 'Release and rollback notes',
  priority: 'Priority',
  'design-notes': 'Design notes',
}

const filled = (v: string) => v.trim().length > 0

/** The items for a card, in a fixed order. `design-notes` is in the list only when the card touches the UI. */
export function checklistFor(card: ChecklistFields, criteriaCount: number): ChecklistItem[] {
  const item = (key: ChecklistKey, done: boolean): ChecklistItem => ({ key, label: CHECKLIST_LABELS[key], done })
  const items = [
    item('problem', filled(card.problem)),
    item('criteria', criteriaCount >= 1),
    item('technical-approach', filled(card.technicalApproach)),
    item('test-plan', filled(card.testPlan)),
    item('qa-plan', filled(card.qaPlan)),
    item('release-notes', filled(card.releaseNotes)),
    item('priority', card.priority !== null),
  ]
  if (card.touchesUi) items.push(item('design-notes', filled(card.designNotes)))
  return items
}

export const missingKeys = (items: ChecklistItem[]): ChecklistKey[] => items.filter((i) => !i.done).map((i) => i.key)
export const isComplete = (items: ChecklistItem[]) => items.every((i) => i.done)
export const doneCount = (items: ChecklistItem[]) => items.filter((i) => i.done).length
