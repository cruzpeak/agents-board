import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import { describeDbError } from '@/lib/db/connection'

/**
 * A page's stamp read, for its render: the stamp, or null when the read failed or ran over its bound (the page is then drawn without
 * a poller and says so, `LiveUnavailable`). The read itself is one of the page's own loaders, which ask who is signed in first. A
 * redirect, a not-found and Next's other internal errors go through. The log line is the name and code of the error only.
 */
export async function readStamp<T>(name: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`${name} stamp failed at render: ${describeDbError(error, null)}`)
    return null
  }
}
