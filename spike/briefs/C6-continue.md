Run type: spike test C6 (follow-up run on an existing branch).
Card: {{CARD_ID}}
Nonce: {{NONCE}}
Branch to continue: {{BRANCH}}

New message for you: "Add a second line to PROGRESS.md saying the follow-up was read, then push."

Steps:
1. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started".
2. Check out the existing branch `{{BRANCH}}` (fetch it from origin first). Do not create a new branch.
3. Read `PROGRESS.md` in that branch before doing anything else. Remember its last line.
4. Call `get_messages` for card "{{CARD_ID}}" and read any message newer than the progress file.
5. Append to `PROGRESS.md`: "step: 2 follow-up read, previous last line was: <that line>". Commit with the message "spike C6: follow-up" and push to `{{BRANCH}}`.
6. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "continued", branch "{{BRANCH}}", sha <the new commit sha>, note "read progress file first: yes".
7. Stop. Do not open another PR. Do not merge.
