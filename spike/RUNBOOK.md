# Spike runbook (operator commands)

All commands run from `spike/`. Config comes from `spike/.env.local` (never printed). Set `SPIKE_BASE_URL` there to the deployed URL first; `check.mjs` and `answer.mjs` read it. To use tokens in curl: `set -a; . ./.env.local; set +a`.

## Setup
`SPIKE_HOST` is already replaced with `agents-office-spike.vercel.app` in `grok-wake-prompt.md` and `sandbox-template/.mcp.json`. `SPIKE_BASE_URL` in `.env.local` is `https://agents-office-spike.vercel.app`. Never use the `-cruz-peak` alias: it is behind Vercel sign-in.

Conventions: `N=<nonce>` is any unique string (for example `c2-$(date +%s)`); `--card` defaults to `spike-<nonce>`. The first column printed by `check.mjs` is the row id; question rows have kind `question`.

## C1 fire the routine
```
N=c2-$(date +%s); node scripts/fire.mjs briefs/C2-report-run.md --nonce $N
```
Pass: `status=200`, a `claude_code_session_id` and URL, `response_ms` recorded. C1 and C2 share this fire. Preview without sending: add `--dry-run`.

## C2 report_run
```
node scripts/check.mjs $N --expect report_run
```
`check.mjs` prints `report_run form: ...` and accepts both forms for `--expect report_run`. Pass: a `report_run` row from `claude-session` with the nonce (form `mcp`). If the session had to use the curl fallback, the run writes `message` rows whose body starts with `report_run:`, not rows of kind `report_run`; the check prints `rest-fallback` and still exits 0. Record that as "MCP failed, REST worked", not as a failure. A run with neither form is a failure.

## C3 question, wait, answer about 90 s later
```
N=c3-$(date +%s); node scripts/fire.mjs briefs/C3-ask-wait.md --nonce $N
node scripts/check.mjs $N          # repeat until a row of kind "question" appears; its first column is the QUESTION_ID
sleep 90; WORD=$(openssl rand -hex 4); echo "word=$WORD"
node scripts/answer.mjs spike-$N <QUESTION_ID> "$WORD" --as admin --nonce $N
node scripts/check.mjs $N --expect report_run,question,message
```
Pass: the session's `message` row quotes `$WORD`, which only the operator knows. The question is addressed to `admin`, so only an admin answer counts.

## C4 one 240 s wait
The deployment needs `SPIKE_ALLOW_LONG_WAIT=1` on production (set in Vercel env, then redeployed). Risk: one capped call was measured at 71.9 s on the client against 48.8 s on the server, so a 240 s hold may run close to the 300 s `maxDuration` and the 5-minute MCP abort. Record both times: the client time (`elapsed` in the report note, from `date`) and the server time (`waited_ms` from the tool result), and note any error verbatim.
```
N=c4-$(date +%s); node scripts/fire.mjs briefs/C4-long-wait.md --nonce $N
# wait about 5 minutes
node scripts/check.mjs $N --expect report_run
```
Pass: last `report_run` status `waited` with `cap_seconds=240` and `elapsed` about 240 s. Status `cap_was_50` is a failure (long wait not enabled); `wait_failed` records the error.

## C5 branch and draft PR
```
N=c5-$(date +%s); B=spike/c5-$N; C=spike-$N
node scripts/fire.mjs briefs/C5-branch-pr.md --nonce $N --card $C --branch $B
node scripts/check.mjs $N --expect report_run
gh api repos/cruzpeak/agents-office-sandbox/branches/$B --jq .commit.sha
gh pr list --repo cruzpeak/agents-office-sandbox --head $B --state open --json number,isDraft,url
```
Keep `$N`, `$C` and `$B`: C6 needs them. Pass: branch and draft PR exist; the report note says which command opened the PR.

## C6 follow-up on the same branch
Before the run record the branch head and commit count (evidence for "a new commit"):
```
gh api "repos/cruzpeak/agents-office-sandbox/commits?sha=$B&per_page=100" --jq '{count: length, head: .[0].sha}'
M=c6-$(date +%s)
node scripts/fire.mjs briefs/C6-continue.md --nonce $M --card $C --branch $B
node scripts/check.mjs $M --expect report_run
gh api "repos/cruzpeak/agents-office-sandbox/commits?sha=$B&per_page=100" --jq '{count: length, head: .[0].sha}'
gh api "repos/cruzpeak/agents-office-sandbox/contents/PROGRESS.md?ref=$B" --jq .content | base64 -d
```
`fire.mjs` refuses the C6 brief without `--card` and `--branch`. Pass: the count is one higher and the head sha differs; `PROGRESS.md` from the branch has the original three lines plus a second-step line that quotes the previous last line (proof it read the file first); the `report_run` row carries the new sha.

## C7 consult, no changes
```
R=repos/cruzpeak/agents-office-sandbox
gh api $R/branches --paginate --jq '.[] | "\(.name) \(.commit.sha)"' | sort > /tmp/c7-before.txt
gh pr list --repo cruzpeak/agents-office-sandbox --state open --json number,headRefName,headRefOid > /tmp/c7-prs-before.json
N=c7-$(date +%s); node scripts/fire.mjs briefs/C7-consult.md --nonce $N
node scripts/check.mjs $N --expect report_run,message
gh api $R/branches --paginate --jq '.[] | "\(.name) \(.commit.sha)"' | sort > /tmp/c7-after.txt
gh pr list --repo cruzpeak/agents-office-sandbox --state open --json number,headRefName,headRefOid > /tmp/c7-prs-after.json
diff /tmp/c7-before.txt /tmp/c7-after.txt && diff /tmp/c7-prs-before.json /tmp/c7-prs-after.json && echo UNCHANGED
```
Pass only if both diffs are empty (every branch name with its head sha, and the open PR list, identical).

## C8 no long-lived stream (after the `maxSubscriptions: 0` deploy)
Checks that a session no longer holds a Vercel function open for 300 s. The C2 brief is suitable as it is (it ends in about 5 s; a held stream would outlive the session).
```
N=c8-$(date +%s); node scripts/fire.mjs briefs/C2-report-run.md --nonce $N
node scripts/check.mjs $N --expect report_run
```
Pass:
1. `check.mjs` shows the usual `report_run` rows (started, done) with transport mcp. Tools still work, so a refused listen request did not break the connection.
2. Wait 6 minutes after the fire, then in the Vercel runtime logs for the production project filter `/api/mcp` over the window from the fire time. No request from that session runs to 300 s and there is no "Task timed out after 300 seconds" line. Compare with before the change: 11 such lines between 10:05 and 10:22 UTC on 2026-11-24.
3. If listen requests still appear, their duration should be well under 1 s and they return the in-response error `-32603` "Subscription limit reached" (HTTP 200).
Local check done before deploy: `POST /api/mcp` with `subscriptions/listen` returned the `-32603` error in 0.08 s (it held the stream, with keepalives, before the change). Claude Code is documented to retry such a refusal up to 3 times per connection and then stop; that is untested here.

## G1 wake the bot three times
Needs `GROK_WEBHOOK_URL`, `GROK_WEBHOOK_KEY` and `GROK_WEBHOOK_KEY_HEADER` set on the deployment, and the bot routine using `grok-wake-prompt.md`.
```
set -a; . ./.env.local; set +a
for i in 1 2 3; do N=g1-$i-$(date +%s); curl -s -X POST $SPIKE_BASE_URL/api/spike/wake -H "Authorization: Bearer $TOKEN_ADMIN" -H 'content-type: application/json' -d "{\"card_id\":\"g1-card\",\"nonce\":\"$N\"}"; echo; sleep 120; node scripts/check.mjs $N; done
```
Delay per run = the bot's message `at` minus the wake row's `sent_at`, from `check.mjs`. Record min, median, max.

## G2 events catch-up
Needs the webhook and the bot routine (`grok-wake-prompt.md`). One ask only, so there is one bot run and one reading moment.
```
set -a; . ./.env.local; set +a
S=$(curl -s "$SPIKE_BASE_URL/api/spike/log?order=desc&limit=1" -H "Authorization: Bearer $TOKEN_ADMIN" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).rows[0]?.id ?? 0))')   # starting id
echo "S=$S"
for i in 1 2 3 4 5; do curl -s -o /dev/null -X POST $SPIKE_BASE_URL/api/v1/cards/g2-card/messages -H "Authorization: Bearer $TOKEN_ADMIN" -H 'content-type: application/json' -d "{\"body\":\"filler $i\",\"nonce\":\"g2-filler\"}"; done   # filler rows, no wake
node scripts/ask.mjs g2-card grok-developer "Read GET /api/v1/events?since=$S with your token and report both the count and the last_id you saw, and whether has_more was true." --nonce g2-$S
```
Wait for the bot's reply. The true count is the number of rows with `id > S` and `id <= last_id` (the bot's reported `last_id`), read from the log:
```
curl -s "$SPIKE_BASE_URL/api/spike/log?since=$S&limit=1000" -H "Authorization: Bearer $TOKEN_ADMIN" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const L=Number(process.argv[1]);console.log(JSON.parse(d).rows.filter(r=>r.id<=L).length)})' <bot's last_id>
```
Pass: the count the bot reports equals that number, and its `last_id` is an id that exists. `has_more` must be false (page size 500).

## G3 attachment of about 300 KB
```
node scripts/ask.mjs g3-card grok-developer "Create a file of about 300 KB of random data on your machine, upload it as described in your instructions, and quote filename, size and sha256." --nonce g3-$$
node scripts/check.mjs g3-$$
```
Pass: a row of kind `attachment` from `grok-developer` with `size` about 300 KB and a `sha256` equal to the one the bot quotes (and to `shasum -a 256` of the file on the bot's side).

## E1 end to end
Needs the webhook configured and the bot routine using `grok-wake-prompt.md`.
```
N=e1-$(date +%s); node scripts/fire.mjs briefs/E1-end-to-end.md --nonce $N --wait-rounds 6
node scripts/check.mjs $N --expect report_run,question,wake,message
```
`--wait-rounds` is how many 50 s waits the session makes (default 6, so 300 s). Set it from the maximum delay measured in G1: rounds = ceil(max delay / 50) + 2.
Pass: the session's final message quotes the bot's answer, which contains a random string and a time that only the bot generated; the `message` row from `grok-developer` holds the same values. Total time = first row to last row (printed by `check.mjs`).

## Local checks
Known defect, fixed: `mcp-smoke.mjs --mode` used to do nothing, because the mode was passed to `connect()` while it only takes effect in the `Client` constructor (`versionNegotiation`). The script always ran the 2025-11-25 protocol. Now `--mode legacy` and `--mode auto` are passed through and the script prints `negotiated protocol`. Against this server `--mode auto` still negotiates 2025-11-25 (it falls back unless the evidence for the modern protocol is definitive), so to test the 2026-07-28 protocol use a pin: `--mode 2026-07-28`. Every run also sends a raw `subscriptions/listen` and checks that it is refused at once with -32603.
`node scripts/mcp-smoke.mjs <url>` asserts the store is `supabase` for any non-local URL; `--expect-store` overrides.
