import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/auth/dal'

export default async function HomePage() {
  await requireUser()
  redirect('/projects')
}
