Run type: spike test C7 (consult: answer a question about the repo, change nothing).
Card: {{CARD_ID}}
Nonce: {{NONCE}}

Question for you: "What files does this repository contain, and what is each one for? Answer in at most 6 lines."

Steps:
1. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started".
2. Read the repository (read only). Do not create, edit or delete files. Do not create branches, commits or pull requests.
3. Call `post_message` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", body <your answer>.
4. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "consulted", note "no changes made".
5. Stop.
