import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { CardView } from '@/components/card/card-view'
import { requireUser } from '@/lib/auth/dal'
import { doneNote as cardDoneNote, removedNote, returnedNote, savedNote } from '@/lib/cards/card-page'
import { loadCard } from '@/lib/cards/loaders'
import { loadForYou } from '@/lib/live/loaders'
import { readStamp } from '@/lib/live/read-stamp'
import { loadProject } from '@/lib/projects/loaders'
import { loadAddressees, loadCardStamp, loadOpenHolds, loadThreadEntry, loadThreadPage } from '@/lib/threads/loaders'
import { parseBefore, threadNote } from '@/lib/threads/thread-page'
import { parseNumber } from '@/lib/cards/input'

type Props = {
  params: Promise<{ slug: string; number: string }>
  searchParams: Promise<{ saved?: string | string[]; removed?: string | string[]; did?: string | string[]; v?: string | string[]; before?: string | string[]; done?: string | string[]; entry?: string | string[] }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, number } = await params
  const [project, card] = await Promise.all([loadProject(slug), loadCard(slug, number)])
  if (!project || !card.ok) return { title: 'Not found - Agents Board' }
  return { title: `#${card.value.number} ${card.value.title} - ${project.name} - Agents Board` }
}

export default async function CardPage({ params, searchParams }: Props) {
  const user = await requireUser()
  const { slug, number } = await params
  const query = await searchParams
  const { saved, removed, did, v, before, done, entry } = query
  // One key for the whole address: any parameter that can carry a note starts a new epoch for what the forms and notes show.
  const addressKey = JSON.stringify(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))
  // The stamp is read first: a write that lands between this and the reads below shows up as a different stamp on the next poll, never as a lost change.
  // A stamp that cannot be read (it ran over its bound) leaves the card drawn without a poller, with the quiet "stopped" line.
  const stamp = await readStamp('card', () => loadCardStamp(slug, number))
  const forYou = await loadForYou()
  const result = await loadCard(slug, number)
  if (!result.ok || (stamp !== null && !stamp.ok)) notFound()
  const card = result.value

  // The thread's page: the latest entries, or the ones before `before`. An address that cannot be read as an entry number
  // never makes the page fail: it shows the latest entries, like an address with none.
  const beforeEntry = parseBefore(before)
  let thread = await loadThreadPage(slug, number, beforeEntry)
  let shownBefore = beforeEntry === undefined ? null : Number(beforeEntry)
  if (!thread.ok && thread.reason === 'invalid') {
    thread = await loadThreadPage(slug, number, undefined)
    shownBefore = null
  }
  if (!thread.ok) notFound()

  // After an Answer, Withdraw, Pick or Remove text the address names `done` and `entry`; the page states only what the entry itself says.
  const entryNumber = typeof entry === 'string' ? parseNumber(entry) : null
  const threadDoneNote = typeof done === 'string' && entryNumber !== null ? threadNote(await loadThreadEntry(slug, number, entryNumber), done) : null
  const addressees = thread.canWrite ? await loadAddressees(slug) : null
  // The Waiting on sheet lists at most 20 holds with who can lift each; the card's own list of open numbers is not rendered whole.
  const holds = await loadOpenHolds(slug, number)

  // The address only names a version or a criterion number; every sentence about it states a fact read here from the card.
  return (
    <CardView
      slug={slug}
      card={card}
      holds={holds.ok ? holds.value : null}
      canManage={result.canManage}
      canApprove={result.canApprove}
      savedNote={savedNote(card, saved)}
      removedNote={removedNote(card, removed)?.message ?? null}
      doneNote={cardDoneNote(card, did, v)}
      resetKey={addressKey}
      live={stamp?.ok ? { url: `/api/web/cards/${encodeURIComponent(slug)}/${card.number}/stamp`, stamp: stamp.value.stamp, lastEntry: stamp.value.lastEntry, forYou } : null}
      returnedNote={returnedNote(card)}
      thread={{
        page: thread.value,
        before: shownBefore,
        canWrite: thread.canWrite,
        canRemove: thread.canRemove,
        canPick: thread.canPick,
        hasApproverRole: thread.hasApproverRole,
        viewerId: user.id,
        viewerIsOwner: user.isOwner,
        addressees: addressees?.ok ? addressees.value : null,
        note: threadDoneNote,
      }}
    />
  )
}
