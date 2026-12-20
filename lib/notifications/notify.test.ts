import { describe, expect, it } from 'vitest'
import { mergeTargets, type Reach } from './notify'

// The pure part of `notify`: which row a member gets when it is reached in several ways (specs/features/threads.md, "Notifications").
// The database half is in tests/db/notifications-*.test.ts.

const ACTOR = 'actor'
const dev = { id: 'role-dev', key: 'developer', position: 1 }
const qa = { id: 'role-qa', key: 'qa', position: 2 }
const qa2 = { id: 'role-qa2', key: 'qa-two', position: 2 }
const approver = { id: 'role-approver', key: 'approver', position: 3 }

const reach = (over: Partial<Reach> & { userId: string }): Reach => ({ cause: 'tag', kind: 'human', via: null, ...over })

describe('mergeTargets', () => {
  it('gives nothing for nothing', () => {
    expect(mergeTargets([], ACTOR)).toEqual([])
  })

  it('writes one row per member, with the role it came through', () => {
    expect(mergeTargets([reach({ userId: 'a', cause: 'handoff', via: dev }), reach({ userId: 'b', cause: 'handoff', via: dev })], ACTOR)).toEqual([
      { userId: 'a', cause: 'handoff', viaRoleId: 'role-dev' },
      { userId: 'b', cause: 'handoff', viaRoleId: 'role-dev' },
    ])
  })

  it('a question through a role beats a tag by name for one member, and is stored by name (it never hides when the role is lost)', () => {
    const rows = mergeTargets([reach({ userId: 'a', cause: 'tag' }), reach({ userId: 'a', cause: 'question', via: dev })], ACTOR)
    expect(rows).toEqual([{ userId: 'a', cause: 'question', viaRoleId: null }])
  })

  it('a question through the Approver role by a person also tagged by handle is stored by name', () => {
    const rows = mergeTargets([reach({ userId: 'p', cause: 'question', via: approver }), reach({ userId: 'p', cause: 'tag' })], ACTOR)
    expect(rows).toEqual([{ userId: 'p', cause: 'question', viaRoleId: null }])
  })

  it('a member reached only through roles keeps the role', () => {
    expect(mergeTargets([reach({ userId: 'a', cause: 'question', via: dev }), reach({ userId: 'a', cause: 'tag', via: qa })], ACTOR)).toEqual([
      { userId: 'a', cause: 'question', viaRoleId: 'role-dev' },
    ])
  })

  it('a handoff always keeps its role', () => {
    expect(mergeTargets([reach({ userId: 'a', cause: 'handoff', via: dev }), reach({ userId: 'a', cause: 'tag' })], ACTOR)).toEqual([
      { userId: 'a', cause: 'handoff', viaRoleId: 'role-dev' },
    ])
  })

  it('a withdrawn notice is one row by name for the asker, and nothing for the one who withdrew (task A8e)', () => {
    expect(mergeTargets([reach({ userId: 'a', cause: 'withdrawn', kind: 'agent' })], 'a')).toEqual([])
    expect(mergeTargets([reach({ userId: 'a', cause: 'withdrawn', kind: 'agent' })], ACTOR)).toEqual([{ userId: 'a', cause: 'withdrawn', viaRoleId: null }])
  })

  it('ranks withdrawn over question over handoff over answer over decision_picked over tag', () => {
    const order = ['withdrawn', 'question', 'handoff', 'answer', 'decision_picked', 'tag'] as const
    for (let i = 0; i < order.length - 1; i += 1) {
      const hi = order[i]!
      const lo = order[i + 1]!
      expect(mergeTargets([reach({ userId: 'a', cause: lo }), reach({ userId: 'a', cause: hi })], ACTOR)[0]!.cause).toBe(hi)
      expect(mergeTargets([reach({ userId: 'a', cause: hi }), reach({ userId: 'a', cause: lo })], ACTOR)[0]!.cause).toBe(hi)
    }
  })

  it('a path by name beats a path through a role, in either order', () => {
    expect(mergeTargets([reach({ userId: 'a', via: dev }), reach({ userId: 'a', via: null })], ACTOR)).toEqual([{ userId: 'a', cause: 'tag', viaRoleId: null }])
    expect(mergeTargets([reach({ userId: 'a', via: null }), reach({ userId: 'a', via: dev })], ACTOR)).toEqual([{ userId: 'a', cause: 'tag', viaRoleId: null }])
  })

  it('between two roles takes the lower position, then the lower key', () => {
    expect(mergeTargets([reach({ userId: 'a', via: qa }), reach({ userId: 'a', via: dev })], ACTOR)[0]!.viaRoleId).toBe('role-dev')
    expect(mergeTargets([reach({ userId: 'a', via: dev }), reach({ userId: 'a', via: qa })], ACTOR)[0]!.viaRoleId).toBe('role-dev')
    expect(mergeTargets([reach({ userId: 'a', via: qa2 }), reach({ userId: 'a', via: qa })], ACTOR)[0]!.viaRoleId).toBe('role-qa')
    expect(mergeTargets([reach({ userId: 'a', via: qa }), reach({ userId: 'a', via: qa2 })], ACTOR)[0]!.viaRoleId).toBe('role-qa')
  })

  it('drops the actor from every cause, listed however many times', () => {
    const rows = mergeTargets(
      [reach({ userId: ACTOR, cause: 'question' }), reach({ userId: ACTOR, cause: 'tag', via: dev }), reach({ userId: ACTOR, cause: 'answer' }), reach({ userId: 'b' })],
      ACTOR,
    )
    expect(rows).toEqual([{ userId: 'b', cause: 'tag', viaRoleId: null }])
  })

  it('drops an agent reached through the Approver role, and keeps a person', () => {
    const rows = mergeTargets(
      [reach({ userId: 'bot', kind: 'agent', cause: 'question', via: approver }), reach({ userId: 'owner', kind: 'human', cause: 'question', via: approver })],
      ACTOR,
    )
    expect(rows).toEqual([{ userId: 'owner', cause: 'question', viaRoleId: 'role-approver' }])
  })

  it('keeps an agent that holds Approver when it is also addressed by handle or reached through another role', () => {
    expect(
      mergeTargets([reach({ userId: 'bot', kind: 'agent', cause: 'question', via: approver }), reach({ userId: 'bot', kind: 'agent', cause: 'tag', via: null })], ACTOR),
    ).toEqual([{ userId: 'bot', cause: 'tag', viaRoleId: null }])
    expect(
      mergeTargets([reach({ userId: 'bot', kind: 'agent', cause: 'tag', via: approver }), reach({ userId: 'bot', kind: 'agent', cause: 'tag', via: dev })], ACTOR),
    ).toEqual([{ userId: 'bot', cause: 'tag', viaRoleId: 'role-dev' }])
  })

  it('recognises the Approver role by its key, never by anything else', () => {
    const renamed = { id: 'role-x', key: 'approver', position: 0 }
    const lookalike = { id: 'role-y', key: 'approvers', position: 0 }
    expect(mergeTargets([reach({ userId: 'bot', kind: 'agent', via: renamed })], ACTOR)).toEqual([])
    expect(mergeTargets([reach({ userId: 'bot', kind: 'agent', via: lookalike })], ACTOR)).toHaveLength(1)
  })

  it('keeps the order in which members first appear', () => {
    const rows = mergeTargets([reach({ userId: 'c' }), reach({ userId: 'a' }), reach({ userId: 'c', cause: 'question' }), reach({ userId: 'b' })], ACTOR)
    expect(rows.map((r) => r.userId)).toEqual(['c', 'a', 'b'])
  })
})
