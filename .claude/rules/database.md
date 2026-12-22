---
paths:
  - "supabase/**"
  - "lib/db/**"
  - "scripts/**"
  - "tests/db/**"
---

# Database

Details: `docs/tech/database.md`.

- Migrations are plain SQL files in `supabase/migrations`. The Drizzle schema (`lib/db/schema.ts`) is kept by hand; change both together (a test compares them).
- Write every migration so the previous release still works against it: add first, remove in a later one. It runs on production before the new release is live.
- A new table: row-level security on, no policies, no rights for the API roles.
- The Supabase client is for Auth only, never `.from()`. The browser never reaches the database.
