import { sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { openHolds } from '@/lib/threads/data'
import { sql } from './helpers'
import { decide } from './decisions-support'
import { nworld } from './notifications-support'
import { O, inRollback } from './threads-support'
import { ask } from './workflow-support'

// `openHolds` says whether the asker and the addressed user are disabled and the addressed role archived, from columns of the rows it
// already joins (task A9), so the card page does not tell a lie about who can act: no new query.

afterAll(async () => {
  await sql.end()
})

describe('openHolds: the kinds of all the open holds, not only of the rows read', () => {
  it('a Decision that is the 21st hold is in `kinds`, though the 20 rows are all questions', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      for (let i = 0; i < 20; i += 1) await ask(tx, w, w.card, { toUserId: w.dev.id, blocking: true })
      let r = await openHolds(tx, O(w), w.slug, w.card, { limit: 20 })
      if (!r.ok) throw new Error('holds')
      expect(r.value).toMatchObject({ count: 20, kinds: { questions: true, decisions: false } })
      await decide(tx, w, w.card, { blocking: true })
      r = await openHolds(tx, O(w), w.slug, w.card, { limit: 20 })
      if (!r.ok) throw new Error('holds')
      expect(r.value.items).toHaveLength(20)
      expect(r.value.items.every((h) => h.kind === 'question')).toBe(true)
      expect(r.value).toMatchObject({ count: 21, countCapped: false, kinds: { questions: true, decisions: true } })
    })
  })
})

describe('openHolds: who cannot act', () => {
  it('marks a disabled addressed user, a disabled asker and an archived addressed role', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const toUser = await ask(tx, w, w.card, { toUserId: w.dev.id, blocking: true })
      const toRole = await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      const read = async () => {
        const r = await openHolds(tx, O(w), w.slug, w.card, { limit: 20 })
        if (!r.ok) throw new Error('holds')
        return r.value.items
      }
      let items = await read()
      expect(items.map((h) => [h.number, h.askedByDisabled])).toEqual([[toUser, false], [toRole, false]])
      expect(items[0]!.addressee).toMatchObject({ kind: 'user', disabled: false })
      expect(items[1]!.addressee).toMatchObject({ kind: 'role', archived: false })

      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.dev.id}::uuid`)
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}::uuid`)
      items = await read()
      expect(items[0]!.addressee).toMatchObject({ kind: 'user', disabled: true })
      expect(items[1]!.addressee).toMatchObject({ kind: 'role', archived: true })

      // The asker (the owner here) disabled: the flag follows the author's row.
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.owner}::uuid`)
      const asDisabledOwner = await openHolds(tx, { id: w.reader }, w.slug, w.card, { limit: 20 })
      if (!asDisabledOwner.ok) throw new Error('holds')
      expect(asDisabledOwner.value.items.every((h) => h.askedByDisabled)).toBe(true)
    })
  })
})
