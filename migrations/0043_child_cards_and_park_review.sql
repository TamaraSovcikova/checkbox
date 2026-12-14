-- 1. Child cards are tasks like any other.
--
-- Every view carried `parent_task_id IS NULL`, so a card created under another
-- card appeared on no screen: 22 of them went past their due dates unseen. The
-- condition is gone from the queries, and so it has to go from the partial
-- index they search with, or they would fall back to reading every task.
DROP INDEX IF EXISTS idx_tasks_open;
CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks(user_id)
  WHERE status != 'done' AND parked_at IS NULL;

-- A task shows the cards under it, so that lookup needs an index too.
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id)
  WHERE parent_task_id IS NOT NULL;

-- 2. A parked task carries a day to look at it again.
--
-- Parking had no way back: nothing returned a parked task, so tasks sat
-- forgotten for months. NULL on rows parked before this migration, which read as
-- 30 days after they were parked (see shared/park).
ALTER TABLE tasks ADD COLUMN park_review_on TEXT;

CREATE TRIGGER IF NOT EXISTS tasks_park_review_shape_insert
BEFORE INSERT ON tasks
FOR EACH ROW WHEN
  NEW.park_review_on IS NOT NULL AND NEW.park_review_on NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
BEGIN
  SELECT RAISE(ABORT, 'task date must be YYYY-MM-DD or NULL');
END;

CREATE TRIGGER IF NOT EXISTS tasks_park_review_shape_update
BEFORE UPDATE ON tasks
FOR EACH ROW WHEN
  NEW.park_review_on IS NOT NULL AND NEW.park_review_on NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
BEGIN
  SELECT RAISE(ABORT, 'task date must be YYYY-MM-DD or NULL');
END;
