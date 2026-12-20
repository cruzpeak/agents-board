import { Button } from '@ui-sdk/react/button'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '@ui-sdk/react/password-input'
import { redirect } from 'next/navigation'
import { signIn } from '@/lib/auth/actions'
import { getAccess } from '@/lib/auth/dal'
import { safeRedirectPath } from '@/lib/auth/safe-redirect'

export const metadata = { title: 'Sign in - Agents Board' }

type SearchParams = Promise<Record<string, string | string[] | undefined>>

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

const MESSAGE = 'Sign-in failed. Check your email and password and try again.'

export default async function SignInPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams
  if ((await getAccess()).status !== 'signed-out') redirect('/')

  const next = safeRedirectPath(first(params.next))
  const invalid = first(params.error) !== undefined ? true : undefined

  // Both fields are marked invalid and each carries the same one message, so a
  // screen reader gets it on either field and nothing says which one is wrong.
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-6 px-4 py-10">
      <svg aria-hidden="true" viewBox="0 0 28 20" className="h-7 w-10">
        <circle cx="8" cy="10" r="6.5" className="fill-person" />
        <rect x="13" y="3.5" width="13" height="13" rx="3.5" className="fill-agent" />
      </svg>
      <h1 className="text-3xl font-semibold tracking-tight">Sign in</h1>
      <form action={signIn} className="ao-surface flex flex-col gap-4 p-5 sm:p-6">
        <input type="hidden" name="next" value={next} />
        <Field name="email" invalid={invalid}>
          <FieldLabel>Email</FieldLabel>
          <Input type="email" autoComplete="username" required />
          {invalid ? (
            <FieldError match className="sr-only">
              {MESSAGE}
            </FieldError>
          ) : null}
        </Field>
        <Field name="password" invalid={invalid}>
          <FieldLabel>Password</FieldLabel>
          <PasswordInput name="password" required>
            <PasswordInputControl />
            <PasswordInputToggle aria-label="Show password" />
          </PasswordInput>
          {invalid ? <FieldError match>{MESSAGE}</FieldError> : null}
        </Field>
        <div>
          <Button type="submit" data-variant="solid" className="w-full">
            Sign in
          </Button>
        </div>
      </form>
    </main>
  )
}
