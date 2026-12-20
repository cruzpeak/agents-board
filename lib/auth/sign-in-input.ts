import { z } from 'zod'

// Sign-in checks only that the form is well formed. The length rule for new
// passwords is enforced where passwords are created (the owner script and the
// Auth settings), not here: an existing password must still be accepted.
export const signInSchema = z.object({
  email: z.string().max(254).trim().toLowerCase().pipe(z.email()),
  password: z.string().min(1).max(256),
})

export type SignInInput = z.infer<typeof signInSchema>
