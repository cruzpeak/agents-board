import 'server-only'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { dismissNotification } from './data'

// The one writing function of the owner's inbox page: sign-in check first, then the pure function, which enforces the rule itself.

export async function submitDismiss(slug: string, card: unknown, entry: unknown) {
  const user = await requireUser()
  return dismissNotification(getDb(), user, slug, card, entry)
}
