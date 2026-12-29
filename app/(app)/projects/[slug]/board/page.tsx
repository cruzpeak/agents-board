import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { BoardView } from '@/components/board/board-view'
import { requireUser } from '@/lib/auth/dal'
import { goneCandidate, targetFor } from '@/lib/cards/board'
import { loadBoard, loadCardArchived } from '@/lib/cards/loaders'
import { loadForYou } from '@/lib/live/loaders'
import { readStamp } from '@/lib/live/read-stamp'
import { loadProject } from '@/lib/projects/loaders'
import { loadProjectStamp } from '@/lib/threads/loaders'

type Props = {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ card?: string | string[]; gone?: string | string[] }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const project = await loadProject(slug)
  return { title: `Board - ${project ? project.name : 'Not found'} - Agents Board` }
}

export default async function BoardPage({ params, searchParams }: Props) {
  await requireUser()
  const { slug } = await params
  const { card, gone } = await searchParams
  // The stamp is read first: a write that lands between this and the board's own reads shows up as a different stamp on the next poll,
  // never as a lost change. The header counts come from the same cached loaders the shell reads.
  // A stamp that cannot be read (it ran over its bound) leaves the board drawn without a poller, with the quiet "stopped" line.
  const stamp = await readStamp('board', () => loadProjectStamp(slug))
  const forYou = await loadForYou()
  const board = await loadBoard(slug)
  if (!board.ok || (stamp !== null && !stamp.ok)) notFound()

  // The address only names a card; every sentence about it states a fact read here: where the card is on the board, or
  // (only when `gone` names a number that is not on it) that the card is archived, asked of the data layer for this viewer.
  const candidate = goneCandidate(board.value, gone)
  const archived = candidate !== null && (await loadCardArchived(slug, candidate))
  const live = stamp?.ok ? { url: `/api/web/projects/${encodeURIComponent(slug)}/stamp`, stamp: stamp.value.stamp, forYou, reload: `/projects/${encodeURIComponent(slug)}/board` } : null
  return <BoardView slug={slug} stages={board.value} canManage={board.canManage} target={targetFor(board.value, card)} gone={archived ? candidate : null} live={live} />
}
