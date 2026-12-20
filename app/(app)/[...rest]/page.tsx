import { notFound } from 'next/navigation'
import { requireUser } from '@/lib/auth/dal'

// Any other address, so a signed-in person gets the not-found page inside the shell.
// The sign-in check comes first: a signed-out visitor is sent to /sign-in and learns nothing.
export const metadata = { title: 'Not found - Agents Board' }

export default async function UnmatchedPage() {
  await requireUser()
  notFound()
}
