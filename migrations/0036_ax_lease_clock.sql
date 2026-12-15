-- 0036: durable monotonic high-water mark for the storage lease clock.
--
-- Additive only. One row holds the greatest storage-clock ISO instant this database has observed.
-- Every lease decision reads the storage clock and advances this row in one UPSERT. A later read
-- that returns an instant earlier than the stored high-water is a clock rollback and fails closed.
-- A forward clock jump only advances the high-water; it can expire a lease sooner, never extend it.
--
-- Rollback (safe, additive-only):
--   DROP TABLE IF EXISTS habitat_ax_lease_clock;
-- Dropping the row removes rollback detection until it is recreated. No task, delivery, mission or
-- gateway row is touched.
CREATE TABLE IF NOT EXISTS habitat_ax_lease_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  high_water TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
