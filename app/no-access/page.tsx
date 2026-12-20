import { redirect } from 'next/navigation'
import { SignOutButton } from '@/components/sign-out-button'
import { getAccess } from '@/lib/auth/dal'

export const metadata = { title: 'No access - Agents Board' }

export default async function NoAccessPage() {
  const access = await getAccess()
  if (access.status === 'signed-out') redirect('/sign-in')
  if (access.status === 'ok') redirect('/')

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-5 px-4 py-10">
      <h1 className="text-3xl font-semibold tracking-tight">No access</h1>
      <p className="text-ink-muted">This account does not have access to Agents Board.</p>
      <div>
        <SignOutButton />
      </div>
    </main>
  )
}
