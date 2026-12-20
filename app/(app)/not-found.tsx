import Link from 'next/link'

export const metadata = { title: 'Not found - Agents Board' }

export default function AppNotFound() {
  return (
    <div className="ao-surface flex max-w-xl flex-col gap-4 p-6">
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p>This page could not be found.</p>
      <p>
        <Link href="/projects" className="ao-link">
          Back to projects
        </Link>
      </p>
    </div>
  )
}
