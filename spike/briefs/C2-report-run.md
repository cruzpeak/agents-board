Run type: spike test C2 (report_run).
Card: {{CARD_ID}}
Nonce: {{NONCE}}

Steps:
1. List which MCP tools from the `agents-office` server you can use. If none, say "MCP unavailable" and use curl as your routine prompt describes.
2. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "started", note "C2 start".
3. Call `get_messages` for card "{{CARD_ID}}" and count the rows.
4. Call `report_run` with card_id "{{CARD_ID}}", nonce "{{NONCE}}", status "done", note "C2 done, rows seen: <count>, transport: mcp or curl".
5. Stop. Do not change any file.
