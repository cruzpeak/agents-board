import 'server-only'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { answerQuestion, askQuestion, openDecision, pickOption, postComment, removeEntryText, withdrawDecision, withdrawQuestion } from './data'

// Thin wrappers for the thread's writing functions: sign-in check first, then the pure function, which enforces
// the write rule itself (specs/features/threads.md). The thread's server actions call these and turn the result into form state.

export async function submitComment(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return postComment(getDb(), user, slug, number, raw)
}

export async function submitQuestion(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return askQuestion(getDb(), user, slug, number, raw)
}

export async function submitAnswer(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return answerQuestion(getDb(), user, slug, number, raw)
}

export async function submitWithdraw(slug: string, number: unknown, question: unknown) {
  const user = await requireUser()
  return withdrawQuestion(getDb(), user, slug, number, question)
}

export async function submitRemoveText(slug: string, number: unknown, entry: unknown) {
  const user = await requireUser()
  return removeEntryText(getDb(), user, slug, number, entry)
}

export async function submitDecision(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return openDecision(getDb(), user, slug, number, raw)
}

export async function submitPick(slug: string, number: unknown, raw: unknown) {
  const user = await requireUser()
  return pickOption(getDb(), user, slug, number, raw)
}

export async function submitWithdrawDecision(slug: string, number: unknown, decision: unknown) {
  const user = await requireUser()
  return withdrawDecision(getDb(), user, slug, number, decision)
}
