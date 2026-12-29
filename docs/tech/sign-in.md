---
type: architecture
status: active
owner: tech-lead
updated: 2026-12-29
---

# Sign-in

Supabase Auth, email and password, through `@supabase/ssr` (0.12.7) and `@supabase/supabase-js` (2.119.2), both pinned. There is a server client only: no Supabase client runs in the browser, and the Supabase client is used for Auth, never for data (`.from()`). Public sign-up is off. For now only the owner (a person) can sign in; agents have no Auth account.

## How it works

1. `proxy.ts` (Next 16's name for middleware) calls `updateSession` in `lib/supabase/proxy.ts` on every request except `/_next/static/`, `/_next/image`, `/favicon.ico`, `/api/health`, `/api/v1/` and exactly `/api/mcp` (the agent API, `specs/features/agents.md`). Each is matched exactly, except `/_next/static/` and `/api/v1/`, which are prefixes: everything under them skips the proxy (`public/` is empty, so there is no file-extension rule; `tests/proxy-matcher.test.ts` lists look-alike paths that must stay guarded). It runs `getClaims()`, which refreshes an expiring session, and writes refreshed cookies onto the request (so the page render sees them) and the response, together with the cache headers the library hands to `setAll`. A signed-out request for a protected page is redirected to `/sign-in?next=<path>`; for `/api/*` it answers 401. Public paths: `/sign-in`, `/no-access`, `/api/health`, and the agent API (`/api/v1/...`, `/api/mcp`). If Auth is unreachable the proxy treats the visitor as signed out; the health route never touches Auth.
2. `/sign-in` is a native form posting to the `signIn` server action (`lib/auth/actions.ts`). Input is checked with zod. Every failure (bad input, wrong email, wrong password, Auth down) redirects to the same `/sign-in?error=1` and the same message, so the form never shows whether an email exists. Timing does not either: Auth only hashes a password when the account exists, which made a wrong password take 60 to 100 ms against about 10 ms for an unknown email. The action therefore waits until at least 500 ms have passed since it started before answering any failure (`MIN_FAILURE_MS` in `lib/auth/actions.ts`). Measured locally, 10 attempts each: wrong password 507 to 523 ms, unknown email 506 to 525 ms, empty password 506 to 516 ms. This holds while Auth's slowest answer stays under 500 ms; a failure that takes longer (Auth timing out after 5 s) is slower than that. On success the person goes to `next`, which `safeRedirectPath` (`lib/auth/safe-redirect.ts`) reduces to a path inside this app, or `/`. A signed-in visitor to `/sign-in` is sent to `/`.
3. `lib/auth/dal.ts` is the real control. `getAccess()` (cached per request) calls `getClaims()`, never `getSession()`, and then looks up the app's own `users` row by `auth_user_id` (`lib/auth/lookup.ts`). `getCurrentUser()` returns `{ id, displayName, handle, isOwner }` or null; `requireUser()` sends signed-out visitors to `/sign-in` and accounts with no `users` row, or with `disabled_at` set, to `/no-access`. The Auth user object never leaves the DAL.
4. **Every page, server action and data function calls `requireUser()` itself.** The proxy is a convenience. The only actions that do not are `signIn` and `signOut` (a signed-out person must be able to sign in, and an account with no access must be able to sign out).
5. Sign-out is the `signOut` server action behind a POST form (`components/sign-out-button.tsx`). It ends the session at Auth (`scope: 'local'`, this session only) and expires the `sb-` cookies with the same attributes they were set with (`Max-Age=0` through `hardenCookie`), even if Auth could not be reached. Calls to Auth give up after 5 seconds (`lib/supabase/fetch.ts`); the health route does not call Auth.
6. Auth cookies are set `HttpOnly`, `SameSite=Lax`, and `Secure` in production (`lib/supabase/cookie-options.ts`), because only the server reads them.

### What `getClaims()` costs

With the new asymmetric signing keys (the local stack uses ES256; hosted projects with the new keys do too) `getClaims()` verifies the token's signature in the app from the project's cached JWKS: no Auth call per request. Measured locally: ten page requests with a valid session made zero requests to the Auth container, and each took about 20 ms in total including the database lookup. The JWKS is cached in memory and refetched every 10 minutes (`JWKS_TTL` in the pinned `@supabase/auth-js`) and whenever a token carries a `kid` that is not in the cache. Disabling a person is immediate, because `disabled_at` is read from the database on every request. See "Known limits" for what a copied token can do after sign-out.

### The legacy JWT secret

For a token signed with HS256 (a shared secret), or one without a `kid`, `getClaims()` does not verify locally: it asks the Auth server (`getUser`), and Auth accepts any token signed with the project's legacy JWT secret. Whoever holds that secret can therefore forge a session for any user id. This was reproduced against the local stack. So `readVerifiedClaims` (`lib/auth/claims.ts`) accepts a session only when the header `getClaims()` returns shows an asymmetric algorithm (ES/RS/PS/EdDSA) and a `kid`. Anything else counts as signed out, and the server logs one line, `refused session: token not signed with an asymmetric key`, never the token. `tests/db/session-attack.test.ts` signs a token with the local legacy secret (read from `supabase status` inside the test, never printed) and checks that bare `getClaims()` accepts it and the app refuses it, and that a normal session still works. If a hosted project still signs sessions with HS256, nobody can sign in and that log line is the clue.

The token is also looked at before `getClaims()` runs, only to refuse early: a header with no `kid` or a non-asymmetric `alg` is refused without any request to Auth, so a forged token cannot make each request wait on Auth (up to 5 seconds when Auth hangs) or flood the log (the line is written at most once per 10 seconds per server instance). That early look can never accept a session; acceptance comes only from the header `getClaims()` returns after verifying. The token is read through the library's own `getSession()`, not by parsing cookies. `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` must start with `sb_publishable_` (`lib/env.ts`); a legacy anon key makes the app refuse to start the request, with an error that names the variable and never shows the value.

## Files

| File | Purpose |
| --- | --- |
| `proxy.ts`, `lib/supabase/proxy.ts` | Route guard and session refresh |
| `lib/supabase/server.ts` | Per-request server client (`getAll` / `setAll`) |
| `lib/auth/dal.ts`, `lib/auth/lookup.ts` | `getCurrentUser`, `requireUser`, `users` lookup |
| `lib/auth/actions.ts` | `signIn`, `signOut` |
| `lib/auth/safe-redirect.ts` | Validates `next` |
| `app/sign-in`, `app/no-access` | Pages |
| `scripts/create-user.ts` | Creates the first owner |
| `lib/agent-auth/` | The agent's sign-in: bearer token, `authenticateAgent` (never the cookie; `specs/features/agents.md`) |
| `lib/agent-tokens/` | The owner's functions to create, list and revoke agent tokens (browser sign-in; `specs/features/agents.md`) |

`/api/web/` is the prefix for the browser's own reads with the cookie session (today `GET /api/web/cards/<slug>/<number>/stamp`, `specs/features/threads.md`, "Live updates"). The proxy guards it like every path except `/api/health`, `/api/v1/` and exactly `/api/mcp` (a signed-out request gets a `401` JSON answer, `tests/proxy-matcher.test.ts`), and the route handler calls a loader that calls `requireUser()`. It has no token logic and sends no CORS headers.

**The agent API is the second sign-in.** `/api/v1/` (everything under it) and exactly `/api/mcp` skip the proxy: the matcher in `proxy.ts` leaves them out and `isPublicPath` lets them through (no empty, `.` or `..` segment, no `%`, case-sensitive; `/api/mcp/` and `/api/mcpx` stay guarded). Without that the proxy would answer 401 to every agent call, since an agent has no cookie, and would spend a Supabase Auth call on each. Every route there calls `authenticateAgent(request)` first, which reads the `Authorization: Bearer` header and nothing else; the browser's paths never accept a token and the agent paths never read a cookie. `eslint.config.mjs` keeps the two apart (`tests/lint-boundaries.test.ts`). Details, the matcher's case-sensitivity and what an address with no route does are in `specs/features/agents.md`, "Two sign-ins, kept apart".

The cookie handling follows the documentation shipped with the pinned package: `node_modules/@supabase/ssr/README.md` and the `setAll(cookiesToSet, headers)` contract in `dist/main/types.d.ts` (set the cookies, copy the headers onto the response, create a new client per request, call `getClaims()` before the response is made).

## Local settings

`supabase/config.toml`: `enable_signup = false`, `minimum_password_length = 12`. Restart the stack (`pnpm exec supabase stop`, then `start`) after changing it.

Create the first owner on the local stack (needs `.env.local` with the five variables in `.env.example`, filled from `pnpm exec supabase status -o env`):

```
pnpm create-user:local
```

It asks for email, display name, handle and password (hidden, typed twice, at least 12 characters). Values missing from the environment are asked for with hidden input as well. It refuses if an owner already exists, creates the Auth account with the secret key (email already confirmed), then inserts the `users` row and the `user.bootstrap_owner` audit row in one statement (see `docs/tech/database.md`). If the database step fails it deletes the Auth account it just created. It prints only the new user's id and handle. Nothing is taken from command-line arguments.

## Tests

- `pnpm test:unit`: safe-redirect, input validation, public paths, the proxy matcher, owner input and script prompts' validation, the log redaction.
- `pnpm test:db`: the `users` lookup (active, disabled, missing), the owner script's database step, and the forged legacy-secret token (`session-attack.test.ts`, which also runs `supabase status` and creates and deletes one Auth account), against the local stack.

## Production setup, done by Juan

Do the three groups in this order. Every statement about the hosted Supabase dashboard, and about what the Vercel integration sets, comes from documentation or from how the integration usually behaves, not from a dashboard I could open: each is marked "to be confirmed" and should be checked as you go.

### Before the first sign-in

1. **Supabase Auth settings** (Authentication in the dashboard; menu names to be confirmed). Sign-up off ("Allow new users to sign up"). Anonymous sign-ins off. Minimum password length 12. Site URL set to the production URL, and no extra redirect URLs (nothing here uses redirect flows).
2. **Confirm the project's current signing key is asymmetric** (ECC P-256 or RSA): Project Settings, JWT Keys / JWT Signing Keys, the "current key" (to be confirmed in the dashboard). If it is the legacy HS256 shared secret, rotate to an asymmetric key first. Otherwise the app refuses every session: sign-in appears to work and then sends you back to `/sign-in`, and the server log shows `refused session: token not signed with an asymmetric key` (once per 10 seconds at most).
3. **Confirm the app's variables exist in Vercel for Production** (to be confirmed: which ones the Supabase integration sets for you): `POSTGRES_URL`, `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Check that `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` starts with `sb_publishable_`; the name and those first characters are safe to look at, and the rest is not to be copied anywhere. A legacy anon key (a long `eyJ...` string) is refused by the app, with an error that names the variable and never shows the value. The app does not read `SUPABASE_SECRET_KEY` or `POSTGRES_URL_NON_POOLING`; the owner script asks for them (step 5).
4. **Apply the migration**, as described under Production in `docs/tech/database.md`. The script in step 5 needs the `users` table.
5. **Create the owner.** Run `pnpm create-user` on your own machine. Nothing is exported and nothing goes into shell history; `pnpm create-user` does not load `.env.local`. For each of the three values missing from the environment it asks with hidden input, and you paste it: the project URL (`https://<project-ref>.supabase.co`), the secret key (`sb_secret_...`, Project Settings, API Keys), and the direct database URL (`postgres://...`, port 5432; the transaction pooler on 6543 is refused). It checks the shape of each and never prints any of them. Then it prints only `Target: Supabase <host>, database <host>:<port>`. **Check both hosts are the production ones before you answer `yes`.** If a direct connection is not reachable from your network (hosted direct connections can be IPv6 only), use the session pooler URL from the dashboard (port 5432). Do not paste these values into chat, issues or pull requests, and do not commit them.
   **If it fails**, the script says what failed using only safe facts (never the email, password, keys or URL). It prints a redacted one-line database reason, or the Auth status, code and error type, plus a hint. A secret key or project URL copied wrongly is refused before anything is sent (the dashboard shows the key masked as dots: use its copy button; paste the bare project URL, with no path or query).

   - `code=42P01`: the migration has not been applied (step 4; see `docs/tech/database.md`).
   - `code=28P01`: the database password in the URL is wrong. A URL copied from the Supabase Connect dialog contains a placeholder instead of the password.
   - `CONNECT_TIMEOUT`, `ENOTFOUND`, `ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`, `ETIMEDOUT` or `EAI_AGAIN`: the database host cannot be reached. Check the URL and your network. `EHOSTUNREACH` is typical of an IPv6-only direct connection: use the session pooler URL (port 5432).
   - Auth status 401 or 403, or code `bad_jwt` / `not_admin`: the secret key was refused. Use the copy button for the key; the dashboard shows it masked, so selecting the text copies dots.
   - Auth code `email_exists`: an account with that email already exists (Authentication, Users).
   - Auth code `weak_password`: the Auth password policy refused the password; the script lists the policy reasons (words such as `length` or `characters`).
   - Status 429 or code `over_request_rate_limit`: Auth is rate limiting; wait a minute and try again.
   - "Auth did not answer" (no connection, or no answer within 15 seconds), "Auth answered with a server error" (5xx), or "Auth gave no status or code": the account may have been created before the answer was lost. Check Authentication, Users in the dashboard and delete the account if it is there, before running the script again.
   - "Auth gave an unexpected answer ... possibly a wrong project URL": the answer was not JSON; check the project URL.
   - Any other code is printed as is, with its status, and the script says nothing was created.
   - "The Auth account just created could NOT be removed": the database step failed and the cleanup failed too. Delete that account by hand (Authentication, Users).

   If the database step fails after the Auth account was created, the script removes that account and says so.

6. **Sign in on production** at the production URL (the Vercel project's production domain) and confirm it works: you land on `/projects` (`/` redirects there) and see your display name and a Sign out button in the header. If you land back on `/sign-in`, check step 2 and the server log.

### Right after the first successful sign-in

7. **Turn off the legacy `anon` and `service_role` API keys** (Project Settings, API Keys, the legacy tab; to be confirmed in the dashboard). The app uses only the publishable and secret keys.
8. **Revoke the legacy JWT secret** (Project Settings, JWT Keys; to be confirmed in the dashboard). Until it is revoked, anyone holding it can forge a token Auth itself accepts (the app refuses such a token, but other users of the project would not). The dashboard may require steps 7 and 8 in the other order; do them in whichever order it allows.
9. **Remove the Vercel variables the app does not use**, if the integration lets you: `SUPABASE_JWT_SECRET`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (to be confirmed: whether the integration added them, and whether it lets you delete them). If the integration re-adds them, leave them and note it in the pull request that deploys this. Once the legacy secret is revoked they are dead values; the app never reads them.

### Can wait

Leaked-password protection ("Prevent use of leaked passwords", needs a paid plan; to be confirmed for the plan in use), session time limits, a firewall rate-limit rule, and the check against `auth.sessions` after sign-out. The last three are described under "Known limits".

## Known limits

- **A copied session token keeps working until it expires after sign-out** (`jwt_expiry`, 3600 seconds by default). Sign-out clears the cookie and revokes the refresh token, so the session cannot be renewed, but `getClaims()` verifies the signature locally and does not see the revocation. Checked locally: a cookie copied before sign-out still got a 200. The planned fix is a check against `auth.sessions` in a later task. Disabling a person is not affected: it is checked in the database on every request.
- **No rate limit in the app.** Supabase's hosted rate limits on sign-in are per IP address, and every sign-in from this app arrives from Vercel's addresses, so one visitor can use up the budget for all. Planned before more people can sign in: a Vercel firewall rule or an in-app limit. The 500 ms floor on failures slows guessing a little; it is not a limit.
- **Long-lived sessions.** The session cookie lives 400 days and refresh tokens do not expire by default. Session time limits (time-box, inactivity timeout) are a Supabase setting for the project; whether the plan in use offers them is to be confirmed in the dashboard. Since task A9b an open and visible board, Decisions, inbox or card tab asks the server every 5 seconds, and every request goes through the proxy, which refreshes the session: such a tab never times out from inactivity (an inactivity timeout would not fire while it is open), and a time-box limit is the only one that would end it.
