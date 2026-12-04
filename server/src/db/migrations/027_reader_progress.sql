-- Reading devices, stage 2 (docs/plans/reading-device-sync.md): progress moves forward from the
-- owner's reading devices (owner decision R2), with a log behind Undo.
--
-- One row per automatic change. `before` and `after` hold the user_item fields the change set
-- (progress, progress_at, started_on, started_precision, updated_at) as JSON. Undo puts `before`
-- back when the book is as `after` left it. An undone change keeps its row (undone_at set): the
-- same position isn't applied again, a further one is. Owner history: backed up.
CREATE TABLE reader_applied (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  document TEXT NOT NULL,           -- the sync server's id for the book
  device TEXT,                      -- as the server named it ("CrossPoint", "Readest")
  read_at INTEGER,                  -- the position's time, Unix seconds
  percentage REAL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX reader_applied_item ON reader_applied (item_id, applied_at);

-- Each library book's latest position on a device, worked out from reader_documents and the
-- files' fingerprints after every check and scan. Derived, rebuilt each time: not backed up.
-- "Still reading?" counts a book read on a device as touched.
CREATE TABLE reader_item_activity (
  item_id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  percentage REAL,
  read_at INTEGER,                  -- Unix seconds
  device TEXT
);

-- The book's start date from the server (stats/activity), when it said one.
ALTER TABLE reader_documents ADD COLUMN started_at INTEGER;
ALTER TABLE reader_documents ADD COLUMN start_manual INTEGER;
