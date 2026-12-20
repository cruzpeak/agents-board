-- agents-board: the `withdrawn` cause of notifications (milestone 4, task A8e; docs/product/decisions.md, decision 49).
-- Rules: specs/features/threads.md, "Notifications".
--
-- When a question or a Decision is withdrawn by someone other than its asker, the asker gets an item with cause `withdrawn`,
-- pointing at the withdrawn entry itself (a withdrawal writes no entry), by name (no role). This file only widens the check on
-- `cause` to allow it. Nothing else changes: `notifications_via_role_check` already refuses a role for any cause other than
-- question, handoff and tag, so a `withdrawn` row has no role, and the partial unique indexes concern tag and handoff only.
--
-- SAFE FOR THE PREVIOUS RELEASE. The new check is the old one plus one value, so every row the live release writes still passes,
-- and the live release never writes `withdrawn`. After a rollback the old code may read `withdrawn` rows: no release has a switch,
-- enum or parser over causes (it passes the value through), so it lists, counts and dismisses them like any item.
--
-- LOCKS. Dropping a check and adding one take an ACCESS EXCLUSIVE lock on notifications, held until this file's transaction
-- commits (the CLI runs each file in one transaction). While it waits for the lock (at most 5 seconds, lock_timeout) and while it
-- holds it, every statement on notifications waits: the inbox reads, a dismiss, and every write that notifies or closes an item
-- (a question, an answer, a comment with a tag, a move). `not valid` then `validate` keeps the steps apart as the owner asked, but
-- inside one transaction it does not shorten the lock: the validation's scan of the table runs under the lock already held. At the
-- pilot's sizes the scan takes milliseconds. If the lock is not granted within 5 seconds the file gives up and rolls back whole,
-- the Vercel build fails, the previous release keeps serving, and a redeploy tries again (docs/tech/database.md).
--
-- The constraint keeps its name, which the code and the tests use. Run a second time by hand, it does the same again (drop, add,
-- validate): harmless.

set local lock_timeout = '5s';

alter table public.notifications drop constraint notifications_cause_check;

alter table public.notifications
  add constraint notifications_cause_check
  check (cause in ('question', 'handoff', 'tag', 'answer', 'decision_picked', 'withdrawn')) not valid;

alter table public.notifications validate constraint notifications_cause_check;
