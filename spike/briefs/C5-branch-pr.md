Run type: spike test C5 (branch, commit, push, draft PR).
Card: {{CARD_ID}}
Nonce: {{NONCE}}
Repository: cruzpeak/agents-office-sandbox, base branch: main
Branch to create: {{BRANCH}}

Steps:
1. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started".
2. Run `gh --version` and then `gh auth status`. Record the output and the exit code of each (never include a token value if one is shown).
3. Create the branch `{{BRANCH}}` from `main`.
4. Create `PROGRESS.md` with the lines: "card: {{CARD_ID}}", "nonce: {{NONCE}}", "step: 1 created". Commit it with the message "spike C5: progress file".
5. Push the branch to origin. Copy the exact error if the push fails.
6. Open a draft pull request from `{{BRANCH}}` into `main` in this order:
   a. Run `gh pr create --draft --repo cruzpeak/agents-office-sandbox --base main --head {{BRANCH}} --title "spike C5 {{NONCE}}" --body "spike test"`. Record the exit code and, if it failed, the exact error text.
   b. If (a) failed, use the REST API: `gh api repos/cruzpeak/agents-office-sandbox/pulls -f title="spike C5 {{NONCE}}" -f head="{{BRANCH}}" -f base="main" -F draft=true -f body="spike test"`. Record the exit code and the exact error text if it failed.
   c. If (b) also failed, try any third way you can find that does not need a new secret (for example another documented tool in this session), and say exactly what it was. If you find none, say "no third way found".
7. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "pr_opened" or "pr_failed", branch "{{BRANCH}}", sha <the commit sha>, pr_url <the PR url if any>, note "gh --version: <exit code>; gh auth status: <exit code and first line>; gh pr create: <worked or exact error>; gh api: <worked, skipped, or exact error>; third way: <what or none>".
8. Stop. Do not merge. Do not touch other branches.
