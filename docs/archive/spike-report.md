---
type: milestone
status: archived
owner: product
updated: 2026-11-24
---

# Milestone 0 spike report

Written 2026-11-24. Reviewed by the supervisor. C8 was added and verified afterwards on 2026-11-24. Evidence is the board's event log (`/api/spike/log` on the spike deployment, row ids below; a copy exported on 2026-11-24 is kept in `docs/archive/spike-events.json`, so the row ids stay checkable after the spike deployment is removed), GitHub, and the notes of the people who ran the tests. Where a statement rests on one sample, on the documentation only, or on something I did not see myself, it says so.

## 1. Result

The design in `specs/SPEC.md` holds. A server can fire a Claude Code routine; the cloud session reaches the board through the MCP server declared in the repo; and a Grok bot is woken by a webhook and answers by REST with its own token. The full loop, from the fire to the session quoting a bot's answer, ran in 79 seconds with nobody relaying. What has to change: waiting for a reply needs a per-server timeout (or repeated short waits), draft PRs must be opened with the GitHub REST API, the GitHub account connected on claude.ai must be an account whose credential can reach the repo, and the MCP route held a Vercel function open for 5 minutes per session; fixed in the spike: the server now refuses the stream at once (verified directly), and one cloud session (C8) ran with no 5-minute hold.

## 2. All tests

| ID | What it tested | Result | Key number | Evidence |
|---|---|---|---|---|
| C1 | Fire the routine from a script | Passed | HTTP 200 in about 1 s (0.9 to 1.1 s over 10 fires) | Fire script output only (no board row); sessions listed in the findings |
| C2 | Session calls `report_run` through MCP | Passed (second fire; the first fire never started, see 3.5) | First board row 10.7 s after the fire | Rows 39 and 40; session `cse_01KhT3T8XGwnYH6fhcRfd6kM`; note says transport mcp |
| C3 | Session asks, waits in repeated calls, I answer about 90 s later | Passed | Answer posted 91.2 s after the question; session quoted it 3.2 s later; 2 wait calls | Rows 41 to 45; session `cse_01KhT3T8DmipA2ZSHexLpCFd` |
| C4 | One 240 s wait, default client settings | Failed | The client gave up at 60 s: `MCP server "agents-office" tool "wait_for_reply" timed out after 60s` | Rows 53 to 55; session `cse_01KhT3T5iBgvWCWq5HoCNWiG` |
| C4b | Same wait after adding `"timeout": 280000` to `.mcp.json` | Passed after change | Server held 239,832 ms; client elapsed 247 s; no error | Rows 84 to 86; session `cse_01KhT3T62yJ2goaEMEKtbzR2`; sandbox commit `7c5bce3` |
| C5 | Branch, commit, push, draft PR | Passed | Draft PR opened with `gh api` (REST) | Rows 46, 47; PR #1; branch `spike/c5-c5-1795514695`; commit `397fa9a`; session `cse_01KhT3T8iEzSvR4fJUG4ZvUz` |
| C6 | Second fire continues on the same branch | Passed | New commit `f5da6fc`; the PR now has 2 commits (the branch shows 3 counting the base commit) | Rows 48, 49; `PROGRESS.md` line 4 quotes line 3; session `cse_01KhT3T7AVFpQRUg2afv6pC6` |
| C7 | Consult run, no code change | Passed | Branch names with head shas and open PR list identical before and after | Rows 50 to 52; session `cse_01KhT3T73VpgVHqHew6E2P8b` |
| G1 | Wake the bot three times | Passed | Reply 26.0, 28.7 and 56.4 s after the wake | Wake rows 56, 58, 60; replies 57, 59, 61 |
| G2 | Bot catches up with `GET /events?since=` | Passed | Bot said count 9, last id 70; log shows 9 rows with ids 62 to 70 | Rows 62 to 72 |
| G3 | Bot uploads a file of about 300 KB | Passed | Size 307,200 bytes; hash quoted by the bot equals the stored one | Rows 73 to 76 |
| E1 | Session asks the bot, bot answers, session quotes | Passed | 79.2 s from fire to the session's quote | Rows 77 to 83; session `cse_01KhT3T6ErR8Q6p1ttGrtZE8` |
| C8 | No long-lived stream after `maxSubscriptions: 0` | Passed (one sample) | First board row 8.8 s after the fire; no 5-minute hold | Rows 97 and 98; session `cse_01KhT3T6KavieupxnkSpRbnK`; commit `a06e7ba`, deployed 10:43:52 UTC |

Each cell above comes from a board row, a GitHub read or a command output, except where the finding below says otherwise.

## 3. Findings that change the spec

### 3.1 Firing works
A fire returns HTTP 200 in about 1 second with a session id and URL. The first board row arrives 7.9 to 12.5 s after the fire (the supervisor's upper-bound method gives 8.9 to 11.2 s). This covers the 9 sessions that started, not all 10 fires; the first fire never started. The brief arrives in the session and the session follows its steps. Single sessions, ten fires.

### 3.2 MCP from the repo works, with the token from the environment
The `.mcp.json` in the repo, with the token read from the cloud environment's variable, gave the session working tools in every run that reached the board. This held although the routine's allowed-tools list has no `mcp__` entries. The supervisor believes the repo's `.claude/settings.json` (it enables the server and allows its tools) made that work. No test isolated that: I never ran without the file. Treat it as likely, not proven. Keep `.claude/settings.json` in the repo template either way.

### 3.3 Waiting for answers
- For HTTP MCP servers, Claude Code gives up on a request that gets no first response byte within a timer. The timer is the largest of 60 s, the server's `timeout` in `.mcp.json`, and `MCP_TIMEOUT` (docs; C4 failed at 60 s with the error above).
- A `"timeout"` in milliseconds on the server's entry in `.mcp.json` raises that. With 280000, a 240 s hold completed (C4b).
- Repeated waits of 50 s or less need no change. C3 (2 calls) and E1 (2 calls) worked this way. Two full-length 50 s waits ran (the first call in C3 and the first in E1, about 51 s by the request log), which leaves about 10 s of margin under 60 s.
- An idle timeout of 5 minutes also applies, raised to at least the per-server `timeout` (docs). On our side Vercel's `maxDuration` of 300 s caps any hold. The per-server `timeout` is documented at https://code.claude.com/docs/en/mcp. One sample per case.
- What to do: the product should keep the default wait at 50 s and repeat. Put the `timeout` in the repo template as a safety margin.

### 3.4 GitHub
- `gh pr create` fails: `HTTP 403: GitHub GraphQL is not available from Claude Code sessions; use the REST API (gh api repos/{owner}/{repo}/...)`. `gh api` with REST worked and opened the draft PR (C5). The session said a third way was not needed. One sample.
- `gh auth status` exits 1 with `The token in GH_TOKEN is invalid`, yet `gh api` calls worked. Do not use `gh auth status` as a health check.
- The branch name had no `claude/` prefix and the push worked. The routine's configured outcome branch is `claude/great-noether` (as read by the coordinator); that did not restrict the push.
- The PR author is `cruzpeak`, the GitHub account connected on claude.ai. The commit author is `Claude <noreply@anthropic.com>` with a `Claude-Session:` trailer. Both read from GitHub.
- CodeRabbit (bot `coderabbitai[bot]`) left one issue comment on the PR; it was a skip notice on a draft. Any review app installed on the account will comment like this. The installation itself was not checked.

### 3.5 GitHub identity on claude.ai
There is one GitHub connection per claude.ai account, and it serves every cloud session. This is from the coordinator's diagnosis and run logs, not from a test of mine.
- The 09:16 fire (`cse_01KhT3T8XYZHL5SpjdFsb8mi`) never started its task. It failed at clone: "The repository cruzpeak/agents-office-sandbox could not be found". My polling saw no board row for 11 minutes.
- Manual runs at 09:27, 09:31 and 09:33 failed the same way after about 30 s. A temporary one-off routine on the Default environment at 09:37 failed the same way, which ruled out the environment.
- After the account the bot account was invited to the repo (accepted about 09:47), manual runs at 09:47 and 09:49 failed in under 1 s with "Authentication failed while accessing the repository ... verify the integration is authorized for it".
- How we know which account was in use: Sanistay PRs 454 to 457 from `claude/` branches were opened by the bot account, and the error changed the moment that account got access. Whether the connection was the browser app link or a synced `gh` token was never established.
- The "Check repository status" page on claude.ai showed "Claude Code cloud sessions can work in cruzpeak/agents-office-sandbox" in a screenshot taken while runs were failing.
- It was fixed by reconnecting GitHub as `cruzpeak`, an account with access. After that a check run cloned in about 1 second.
- Consequence: the single GitHub connection was the bot account and is now `cruzpeak`. Sanistay cloud sessions therefore now probably act as `cruzpeak` (access and PR author). This is inferred from "one connection serves every session", which was not tested. Juan chose this knowingly on 2026-11-24 after the coordinator listed the risks (Sanistay main and preview are protected including for admins; no approving review is required). Conflict with Sanistay's own rules: they say cloud (Mode C) sessions push as the bot GitHub account and never with Juan's admin account ("never Juan's admin token in the cloud environment" in Sanistay `docs/roles/developer.md`; "Mode C pushes as the bot account (never Juan's admin token)" in `docs/roles/security.md`). Since the reconnect on 2026-11-24, Sanistay cloud sessions probably push as `cruzpeak`, which those rules forbid. The coordinator recommended the switch after checking only branch protection and references to the bot's name, and missed these rules. Juan has to choose: go back to the bot account and give it access to each project's repos, or keep his account and change the Sanistay rule. The spike's results do not depend on the choice; only the PR author changes.
- What to do: project setup must do a real clone check, for example by firing a no-payload run and confirming it starts. The status page is not enough. A run that produces no rows should be diagnosed from its log before it is called failed.

### 3.6 Follow-up and consult runs
- A second fire (C6) continued on the same branch. The session read `PROGRESS.md` first (its new line quotes the old last line) and added a commit.
- Each fire is a new session. Nothing in the tests continued an existing session, so the idea in section 9 of messaging an existing session was not tested.
- A consult run (C7) changed nothing: branch names with their head shas and the open PR list were identical before and after.

### 3.7 Grok bot
- The webhook returned 200 in about 0.5 s every time (6 wakes: 512 to 548 ms recorded as `duration_ms`).
- The bot replied after the wake in 26.0, 28.7, 40.9, 44.0, 56.4 and 63.2 s. Minimum 26.0 s, median 42.5 s, maximum 63.2 s. These are six samples from one bot (three plain wakes in G1, one each in G2, G3 and E1). Each is the time from the wake row's send time to the bot's first row.
- The bot read its inbox and answered with its own token. Events catch-up and a 300 KB upload both worked. All replies carried the nonce; replies to questions carried an integer `reply_to`. The G1 wake replies had none, by design.
- No approval prompt appeared. Juan said during G1 that none had shown. For the later wakes this is inferred from the delays, since I did not see the bot's own interface.
- The reply delays include the bot's own work. In G1 the bot's inbox read came 17 to 38 s after each wake.
- After answering a question the bot twice posted a second acknowledgement message (G2 row 72, E1 row 83); not in G1 or G3. It never confused the session in E1, because the session matches the answer by `reply_to`. Clients must do the same.

### 3.8 End to end
E1: fire at 10:14:23.4; question row 78 and wake row 79 (200) at 10:14:36; the bot's answer row 80 at 10:15:39; the session quoted it in row 81 at 10:15:42.6. That is 79.2 s from fire to quote. The answer holds a random string and a clock time that only the bot generated. One sample.

### 3.9 Vercel
- Before the fix there were 13 "Task timed out after 300 seconds" errors: the 11 the supervisor counted between 10:05 and 10:22 UTC, plus 10:24:29 and 10:26:48. The last was C4b's reopened stream after its session had finished. So one session could hold a function for up to about 600 s. In the E1 window I confirmed one such line myself: the session's second request (10:14:28) timed out at 10:19:28.
- The change is one option in `spike/app/api/mcp/route.ts`: `maxSubscriptions: 0`. The route builds a handler per request, so the open-stream count always starts at 0 and the default limit of 1024 was never reached. With 0 the SDK refuses every listen request. The option is not in the `mcp-handler` README; it is in the `@modelcontextprotocol/server` types and passed through by `mcp-handler`.
- Verified directly on the live server by the supervisor: a real `subscriptions/listen` on protocol 2026-07-28 returns HTTP 200 `application/json` with error -32603 "Subscription limit reached" in 65 and 142 ms. Tools still list on the same connection. No row is written.
- C8: 9 POSTs to `/api/mcp`, all 200, and no runtime error lines from 10:30 to 10:53:44 UTC. A hold would have timed out by about 10:49:25. The logs do not record durations or the JSON-RPC method, so "no hold" rests on the absence of timeout lines. C8 made 4 POSTs while connecting where E1 made 3, which may be one retried listen; this cannot be determined.
- Local check before deploy: before the change the same raw request held the stream open (still open at my 20 s limit); after, it returned the error in 0.08 s.
- The database host is confirmed in eu-central-1. Per the supervisor, sessions reach the server through iad1 (US east); I did not measure this. The spike put functions in `fra1`.

### 3.10 Limits from documentation, or seen only once
- 30 runs per hour per routine, shared between fires and manual runs (docs table; 100 API fires per hour per account also applies). The coordinator counted 7 runs on this routine plus 1 on a temporary routine in the hour before the test fires. Not tested to the limit.
- A fire has no idempotency key (docs; not tested).
- Payload limit 65,536 characters (docs; the briefs were 573 to 1,859 characters).
- No completion webhook. Run logs are readable from a signed-in Claude Code (that is how the clone failure was diagnosed), but no status call was found for a server holding only the routine token. The board learns that a run ended only from `report_run` or from silence. The first fire failing at clone produced total silence and no error anywhere on our side.
- In a test run with no payload, the session called a notification tool on its own (the coordinator's observation). No test session did anything outside its brief.

## 4. What was not tested, and why

- The sandbox `.claude/settings.json` effect on tool access (3.2): needs a run without the file.
- The `maxSubscriptions: 0` fix and the iad1 versus fra1 effect (3.9): needs a deploy.
- A message to an existing session (SPEC section 9, point 3): needs a signed-in CLI.
- The hourly limit and the missing idempotency key: taken from the docs.
- More than one bot, more than one project, and token rotation or revocation.
- Concurrent runs on one card.
- A Claude session being woken by an answer after it had stopped: the follow-up fire is the only mechanism seen (C6, a manually written brief).
- Rate limits on the board API.
- Whether a branch with the `claude/` prefix behaves differently.
- Idle-session pausing, holds near 300 s, and streaming progress to beat the 60 s timer.
- How Claude Code retries a refused listen (the docs say up to 3 times per connection).
- Whether other Claude Code versions behave the same as the one seen (`2.1.331`).
- That losing the stream's list-changed notifications is harmless.

## 5. Changes to `specs/SPEC.md`

These edits have been made by the coordinator (SPEC.md draft 2, commits `c9a8b5a`, `38a5fcd` and `2f1a7c5`). I did not edit SPEC.md. The list shows what the results called for. The spec now lists the GitHub account question as open decision 8 (not settled). Decision 7 was reworded: a GitHub App can be scoped narrower than a collaborator. Section 4 now says how required reviews are enforced: a flag in version 1, with a commit status required by branch protection as a later option. Two further changes came from Juan during the spike and not from a test: required technical and security reviews in the "In review" stage, and the decision that Claude sessions use his own GitHub account while reviewer bots keep a separate bot account.

- Section 8, setup: add "check that the GitHub connection on claude.ai is an account whose credential can reach the repo, with a real clone, not the status page".
- Section 8, limits table: the row on `gh pr create` stays; add that `gh auth status` is unreliable. Change the PR author note: PRs are authored by the connected GitHub account, commits by Claude with a session trailer. Add that review apps on the account comment on the PRs. Add "a run that never starts leaves no trace on our side, so mark a run stale on silence".
- Section 8, step 3: state the timings seen: fire 1 s, first report 7.9 to 12.5 s.
- Section 9, point 1: waits of up to 50 s repeated work. A 240 s hold worked with `timeout: 280000`; the ceiling is Vercel's 300 s `maxDuration`. Replace "an HTTP MCP call with no response for 5 minutes is aborted" with the two timers: the per-request timer (largest of 60 s, the server `timeout` and `MCP_TIMEOUT`) and the 5-minute idle timer raised to at least the `timeout`.
- Section 9, point 2: follow-up fires are confirmed as the working way (C6). Point 3 stays "not tested".
- Section 11: replace "(from memory; delay not measured)" in the webhook row with the measured values (200 in 0.5 s; reply 26 to 63 s over six wakes). Note that after answering a question the bot twice posted a second acknowledgement message (not in G1 or G3). REST with a per-bot token, events catch-up and attachments were tested.
- Section 11, rules: clients match an answer by `reply_to` and by the addressed actor, as the spike does.
- Section 12 and milestone 4: the `maxSubscriptions: 0` fix is now stated as tested in the spike (live refusal verified; one cloud session, C8, with no hold). The untested parts are listed in §4. The handler is already stateless.
- Section 13, decision 5: the session opens the draft PR with the REST API; settled by C5. Add a new decision: whether to give the board its own GitHub identity for PRs.
- Section 14, milestone 0: mark done with this report. Add to milestone 1 or 4 the `maxSubscriptions: 0` test and a setup check that does a real clone. Pick the function region by measurement: sessions arrive through iad1 and the database is in eu-central-1.

## 6. What exists now and needs a decision (keep or delete)

| Item | Note |
|---|---|
| Vercel project `agents-office-spike` | Production host `agents-office-spike.vercel.app`; the `-cruz-peak` alias is behind Vercel sign-in |
| Supabase database attached to that project | Holds the spike events (98 rows after C8, plus local test rows written afterwards) |
| GitHub connection on claude.ai | Now `cruzpeak`, was the bot account. Sanistay cloud sessions probably act as `cruzpeak` now (inferred, not tested). Conflicts with Sanistay's rule that cloud sessions push as the bot account, never as Juan's admin account. Juan must choose: back to the bot account with access to each project's repos, or keep his account and change that rule. The spike's results do not depend on the choice |
| Sandbox repo `cruzpeak/agents-office-sandbox` | Deleted 2026-12-20. Its main branch matched [`spike/sandbox-template/`](../../spike/sandbox-template/), timeout change included; PR #1 (spike C5) was closed |
| The routine "agents-office spike" and its API token | The token lives in `spike/.env.local` and in claude.ai |
| Cloud environment `agents-office-spike` | Holds the `AGENTS_OFFICE_TOKEN` variable |
| Temporary clone-check routine (disabled) | Made by the coordinator |
| The bot's webhook routine "agents-office spike wake" and its board token secret | On the Grok side |
| The three board tokens | In `spike/.env.local` and on the Vercel project; they act as the claude session, the bot and the admin |

Nothing was deleted. The tokens should be rotated or removed if the spike deployment is kept.

## 7. Cost used

- Claude sessions: I fired 10 (the failed first C2, then C2, C3, C5, C6, C7, C4, E1, C4b and C8). The coordinator ran 7 diagnostic sessions (six manual runs plus one temporary routine). That is 17 in total. 7 of the 17 died at clone (09:16, 09:27, 09:31, 09:33, 09:37, 09:47, 09:49).
- Bot wakes: 6 by the board (3 in G1, 1 each in G2, G3 and E1), all HTTP 200. The log has no other wake rows.
- Board events: 98 rows after C8.

## Glossary

- **MCP**: Model Context Protocol, the way Claude Code calls tools on a server.
- **nonce**: a unique label put on each test so its rows can be found.
- **sha / sha256**: a fingerprint of a file or commit; equal fingerprints mean equal content.
- **`reply_to`**: the id of the question a message answers.
- **REST**: plain web calls to fixed addresses, used by the bot and by `gh api`.
- **GraphQL**: GitHub's other API; it is blocked inside cloud sessions, so `gh pr create` fails.
- **`maxDuration`**: the longest time Vercel lets one function run (300 s here).
- **idle timeout**: Claude Code aborts a tool call that sends nothing for 5 minutes (raised to at least the server's `timeout`).
- **iad1 and fra1**: Vercel regions: US east and Frankfurt.
- **mcp-handler**: the package that serves the MCP route.
- **`maxSubscriptions`**: its setting that limits long-lived streams; 0 refuses them.
- **fire**: a call that starts a routine run.
- **outcome branch**: the branch name a routine is set up to push to.
- **`sent_at`**: the time the board sent a wake request to the bot.
