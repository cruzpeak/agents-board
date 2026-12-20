import 'server-only'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import {
  addCriterion,
  approveCard,
  archiveCard,
  blockCard,
  createCard,
  editCard,
  editCriterion,
  moveCard,
  removeCriterion,
  sendBackCard,
  setCardLinks,
  unarchiveCard,
  unblockCard,
} from './data'

// Thin wrappers for the writing functions the board screen uses: sign-in check first, then the
// pure function, which enforces the write rule itself (`canWriteCards`). The board's server
// actions call these and turn the result into form state.

export async function submitCreateCard(slug: string, raw: unknown) {
  const user = await requireUser()
  return createCard(getDb(), user, slug, raw)
}

export async function submitMoveCard(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return moveCard(getDb(), user, slug, number, raw)
}

export async function submitEditCard(slug: string, number: unknown, baseVersion: unknown, raw: unknown) {
  const user = await requireUser()
  return editCard(getDb(), user, slug, number, baseVersion, raw)
}

export async function submitAddCriterion(slug: string, number: unknown, baseVersion: unknown, raw: unknown) {
  const user = await requireUser()
  return addCriterion(getDb(), user, slug, number, baseVersion, raw)
}

export async function submitEditCriterion(slug: string, number: unknown, baseVersion: unknown, criterionNumber: unknown, raw: unknown) {
  const user = await requireUser()
  return editCriterion(getDb(), user, slug, number, baseVersion, criterionNumber, raw)
}

export async function submitRemoveCriterion(slug: string, number: unknown, baseVersion: unknown, criterionNumber: unknown, raw: unknown) {
  const user = await requireUser()
  return removeCriterion(getDb(), user, slug, number, baseVersion, criterionNumber, raw)
}

export async function submitSetCardLinks(slug: string, number: unknown, baseVersion: unknown, raw: unknown) {
  const user = await requireUser()
  return setCardLinks(getDb(), user, slug, number, baseVersion, raw)
}

export async function submitBlockCard(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return blockCard(getDb(), user, slug, number, raw)
}

export async function submitUnblockCard(slug: string, number: unknown) {
  const user = await requireUser()
  return unblockCard(getDb(), user, slug, number)
}

export async function submitArchiveCard(slug: string, number: unknown) {
  const user = await requireUser()
  return archiveCard(getDb(), user, slug, number)
}

export async function submitUnarchiveCard(slug: string, number: unknown) {
  const user = await requireUser()
  return unarchiveCard(getDb(), user, slug, number)
}

export async function submitApproveCard(slug: string, number: unknown, baseVersion: unknown) {
  const user = await requireUser()
  return approveCard(getDb(), user, slug, number, baseVersion)
}

export async function submitSendBackCard(slug: string, number: unknown, baseVersion: unknown, raw: unknown) {
  const user = await requireUser()
  return sendBackCard(getDb(), user, slug, number, baseVersion, raw)
}
