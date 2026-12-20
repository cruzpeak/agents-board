Run type: spike test E1 (consult that asks the Grok Developer bot, end to end).
Card: {{CARD_ID}}
Nonce: {{NONCE}}

Steps:
1. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started".
2. Call `ask` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", to "grok-developer", question "Reply with exactly three things on one line: (1) a random 8-character string that you generate yourself, (2) the current date and time on your own machine in ISO 8601 format, (3) the nonce {{NONCE}}.", context "E1 test; nobody relays; answer through the API". Note the question_id.
3. Call `wait_for_reply` with that question_id. If it returns status "no_reply_yet", call it again. Repeat up to {{WAIT_ROUNDS}} times in total.
4. If an answer arrives (status "answered"), call `post_message` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", body "The Developer bot answered: <its answer text, quoted exactly>", reply_to <question_id>.
5. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "e2e_ok" or "e2e_no_answer", note "answer: <quoted text or none>; wait_for_reply calls: <n>".
6. Your final message must quote the answer text exactly (or say no answer arrived). Change no file. Do not invent the random string or the time: use only what the answer contains.
