Run type: spike test C3 (question, wait, resume).
Card: {{CARD_ID}}
Nonce: {{NONCE}}

Steps:
1. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started".
2. Call `ask` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", to "admin", question "What is the code word for this run?", context "C3 test; the answer is a short code word". Note the returned question_id.
3. Call `wait_for_reply` with that question_id. Each call returns after at most 50 seconds. If it returns status "no_reply_yet", call it again. Repeat up to 8 times in total.
4. If an answer arrives (status "answered"), call `post_message` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", body "Got answer: <the answer text, quoted exactly>", reply_to <question_id>.
5. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "answered" (or "no_answer" after 8 empty waits) and a note with the number of wait_for_reply calls you made.
6. Stop. Do not change any file.
