import { sweepStaleAgents } from './support/agent-api.ts'
import { sweepStalePeople } from './support/non-owner.ts'
import { ensureTestOwner, generatePassword } from './support/test-owner.ts'

// Runs once before the tests. The password is made up for this run and handed
// to the test workers through the environment. It is not printed or written to
// a file, and the tests type it in so that it appears in no report step title
// (see fillAndSubmit in sign-in.spec.ts; traces are off).
export default async function globalSetup(): Promise<void> {
  const password = generatePassword()
  await ensureTestOwner(password)
  await sweepStalePeople()
  await sweepStaleAgents()
  process.env.E2E_OWNER_PASSWORD = password
}
