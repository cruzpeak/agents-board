import 'server-only'
import { revalidatePath } from 'next/cache'

/**
 * Re-renders the signed-in shell (the header's Inbox and Decisions counts) on the next render of any page. Every action that can close,
 * hide or bring back one of the owner's inbox items calls it after its write: an answer, a withdrawal, a removed text, a move or an
 * approval (handoff items close), an archive or a restore, a dismiss. Without it the Inbox count would stay as of the last load
 * (specs/features/threads.md, "The owner's inbox"). The page-level calls stay beside it.
 */
export function revalidateShell(): void {
  revalidatePath('/', 'layout')
}
