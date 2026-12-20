'use server'

import { redirect, unstable_rethrow } from 'next/navigation'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { revalidateShell } from '@/lib/shell'
import { submitDismiss } from './commands'
import { inboxDismissedUrl, type DismissState } from './form-state'

// The owner's inbox page has one write: Dismiss. The action calls exactly one command (which checks the sign-in and the rule); the
// item's project, card and entry are bound by a Server Component and are never read from the form. A dismissal leaves the page: it
// redirects to the newest page of the inbox naming the item, and the page states what it reads about that item (`inboxDismissedNote`).

const FORBIDDEN_MESSAGE = "You can't change anything in this project."
const FAILED_MESSAGE = 'Could not dismiss. Try again.'

export async function dismissInboxItemAction(slug: string, card: number, entry: number, _previous: DismissState, _formData: FormData): Promise<DismissState> {
  let result: Awaited<ReturnType<typeof submitDismiss>>
  try {
    result = await submitDismiss(slug, card, entry)
  } catch (error) {
    unstable_rethrow(error)
    console.error(`dismiss notification failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return { message: FAILED_MESSAGE }
  }
  if (!result.ok && result.reason === 'forbidden') return { message: FORBIDDEN_MESSAGE }
  // Dismissed (or already closed) and not-found (already gone, hidden meanwhile, a made-up address) end alike: the page says what it reads.
  revalidateShell()
  redirect(inboxDismissedUrl(slug, card, entry))
}
