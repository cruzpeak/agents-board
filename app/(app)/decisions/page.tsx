import { DecisionsView } from '@/components/decisions/decisions-view'
import { requireUser } from '@/lib/auth/dal'
import { parseNumber } from '@/lib/cards/input'
import { loadForYou } from '@/lib/live/loaders'
import { readStamp } from '@/lib/live/read-stamp'
import { loadDecisionsStamp, loadOpenDecisions, loadThreadEntry } from '@/lib/threads/loaders'
import { loadProject } from '@/lib/projects/loaders'
import { inboxNote } from '@/lib/threads/thread-page'

export const metadata = { title: 'Decisions - Agents Board' }

type Props = { searchParams: Promise<{ project?: string | string[]; card?: string | string[]; entry?: string | string[] }> }

export default async function DecisionsPage({ searchParams }: Props) {
  await requireUser()
  const query = await searchParams
  const { project, card, entry } = query
  // The stamp is read before the list: a write that lands between them shows up as a different stamp on the next poll.
  // A stamp that cannot be read (it ran over its bound) leaves the page drawn without a poller, with the quiet "stopped" line.
  const stamp = await readStamp('decisions', loadDecisionsStamp)
  const forYou = await loadForYou()
  const { items, hasMore } = await loadOpenDecisions()

  // After a pick from this page the address names the project, the card and the Decision; the page states only what the entry
  // itself says (a picked Decision of that card), never what the address says.
  const cardNumber = typeof card === 'string' ? parseNumber(card) : null
  const entryNumber = typeof entry === 'string' ? parseNumber(entry) : null
  // The project's name is read with the viewer's access: a project they cannot see (or a made-up one) has none, and the page says nothing.
  const named = typeof project === 'string' && cardNumber !== null && entryNumber !== null ? await loadProject(project) : null
  const note =
    typeof project === 'string' && cardNumber !== null && entryNumber !== null && named
      ? inboxNote(await loadThreadEntry(project, cardNumber, entryNumber), cardNumber, named.name)
      : null
  const resetKey = JSON.stringify(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))

  return <DecisionsView items={items} hasMore={hasMore} note={note} resetKey={resetKey} live={stamp ? { url: '/api/web/decisions/stamp', stamp: stamp.stamp, forYou, reload: '/decisions' } : null} />
}
