import { describe, expect, it } from 'vitest'
import { checklistFor, doneCount, isComplete, missingKeys, type ChecklistFields } from './checklist'

const full: ChecklistFields = {
  problem: 'p',
  technicalApproach: 't',
  testPlan: 'tp',
  qaPlan: 'qa',
  releaseNotes: 'r',
  designNotes: '',
  priority: 'low',
  touchesUi: false,
}

describe('checklistFor', () => {
  it('lists the seven items in order, with labels, when the card does not touch the UI', () => {
    expect(checklistFor(full, 1)).toEqual([
      { key: 'problem', label: 'Problem', done: true },
      { key: 'criteria', label: 'At least one acceptance criterion', done: true },
      { key: 'technical-approach', label: 'Technical approach', done: true },
      { key: 'test-plan', label: 'Test plan', done: true },
      { key: 'qa-plan', label: 'QA plan', done: true },
      { key: 'release-notes', label: 'Release and rollback notes', done: true },
      { key: 'priority', label: 'Priority', done: true },
    ])
  })

  it('adds design notes only when the card touches the UI', () => {
    expect(checklistFor({ ...full, touchesUi: true }, 1).map((i) => [i.key, i.done])).toContainEqual(['design-notes', false])
    expect(checklistFor({ ...full, touchesUi: true, designNotes: 'd' }, 1).find((i) => i.key === 'design-notes')?.done).toBe(true)
    expect(checklistFor({ ...full, designNotes: 'ignored' }, 1).some((i) => i.key === 'design-notes')).toBe(false)
  })

  it('ticks each item exactly when its own field is filled', () => {
    const empty: ChecklistFields = { ...full, problem: '', technicalApproach: '', testPlan: '', qaPlan: '', releaseNotes: '', priority: null }
    expect(missingKeys(checklistFor(empty, 0))).toEqual(['problem', 'criteria', 'technical-approach', 'test-plan', 'qa-plan', 'release-notes', 'priority'])
    for (const [field, key] of [
      ['problem', 'problem'],
      ['technicalApproach', 'technical-approach'],
      ['testPlan', 'test-plan'],
      ['qaPlan', 'qa-plan'],
      ['releaseNotes', 'release-notes'],
    ] as const) {
      const missing = missingKeys(checklistFor({ ...empty, [field]: 'x' }, 0))
      expect(missing).not.toContain(key)
      expect(missing).toHaveLength(6)
    }
    expect(missingKeys(checklistFor({ ...empty, priority: 'medium' }, 0))).not.toContain('priority')
    expect(missingKeys(checklistFor(empty, 1))).not.toContain('criteria')
  })

  it('counts whitespace only as empty', () => {
    expect(missingKeys(checklistFor({ ...full, problem: ' \n\t' }, 1))).toEqual(['problem'])
  })

  it('counts done items and completeness', () => {
    const items = checklistFor({ ...full, qaPlan: '' }, 0)
    expect(doneCount(items)).toBe(5)
    expect(items).toHaveLength(7)
    expect(isComplete(items)).toBe(false)
    expect(isComplete(checklistFor(full, 3))).toBe(true)
  })
})
