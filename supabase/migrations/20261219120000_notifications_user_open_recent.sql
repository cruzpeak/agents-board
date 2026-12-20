-- agents-office: an index for the owner's inbox page, newest first across projects (milestone 4, task A9).
-- Rules: specs/features/threads.md, "Notifications"; the page: "The owner's inbox (task A9)".
--
-- ADDITIVE ONLY: one partial index on notifications. The release that is live never depends on it. CREATE INDEX (not
-- CONCURRENTLY) takes a SHARE lock on notifications for the build: it waits for transactions that wrote notification rows
-- (every cause that notifies, and a dismiss) and blocks new ones until it is done. On the pilot's sizes (hundreds of rows) the
-- build takes milliseconds. lock_timeout makes the file give up, and roll back whole, after 5 seconds of waiting; the Vercel build
-- then fails and the previous release keeps serving (docs/tech/database.md), and a redeploy tries again.
-- The file is transactional (it has no directive to run outside a transaction): CONCURRENTLY is not needed at this size and cannot
-- run in a transaction.

set local lock_timeout = '5s';

create index notifications_user_open_recent_idx on public.notifications (user_id, created_at desc, id desc)
  where closed_at is null;
