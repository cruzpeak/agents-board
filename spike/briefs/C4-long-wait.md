Run type: spike test C4 (one long wait_for_reply).
Card: {{CARD_ID}}
Nonce: {{NONCE}}

Steps:
1. Run `date -u +%s` in the shell and remember the number as T0.
2. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started", note "T0=<T0>".
3. Call `ask` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", to "admin", question "C4 long wait, nobody will answer". Note the question_id.
4. Call `wait_for_reply` exactly once with that question_id and max_wait_seconds 240. Do not repeat the call, even if it returns early. Copy from its result the fields status, waited_ms, cap_seconds, requested_seconds and capped.
5. Run `date -u +%s` again as T1. If the call failed, copy the exact error text.
6. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "waited" if cap_seconds was 240 and the call returned normally. Use status "cap_was_50" if cap_seconds was 50 (the long wait was not enabled), and status "wait_failed" if the call errored. Note: "elapsed=<T1-T0>s waited_ms=<n> cap_seconds=<n> capped=<bool> result=<status or exact error>".
7. Stop. Do not change any file.
