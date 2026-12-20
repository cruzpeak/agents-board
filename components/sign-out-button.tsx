import { Button } from '@ui-sdk/react/button'
import { signOut } from '@/lib/auth/actions'

// A POST form: signing out is never a link.
export function SignOutButton() {
  return (
    <form action={signOut}>
      <Button type="submit">Sign out</Button>
    </form>
  )
}
