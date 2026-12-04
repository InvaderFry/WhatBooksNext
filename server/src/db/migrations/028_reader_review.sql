-- Reading devices, stage 3 (docs/plans/reading-device-sync.md): the "From your reader" page.
--
-- The owner's answers about which library book a server book is (R5). `same`: this server book is
-- that library book, used from then on; `not_this`: don't suggest that library book for it again.
-- item_id is resolved through id_aliases when read, so a merge doesn't lose an answer. `batch_id`
-- names the page action that made the answer, for its Undo. Owner data: backed up.
CREATE TABLE reader_matches (
  document TEXT NOT NULL,           -- the sync server's id for the book
  item_id TEXT NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('same', 'not_this')),
  answered_at TEXT NOT NULL,
  batch_id TEXT,
  PRIMARY KEY (document, item_id)
);

-- "Not yet" on a book a device says is finished (R3): it stays at Nearly done and leaves the page
-- until a device reports a position newer than `read_at`. Owner data: backed up.
CREATE TABLE reader_finish_answers (
  item_id TEXT PRIMARY KEY,
  answer TEXT NOT NULL CHECK (answer IN ('not_yet')),
  read_at INTEGER,                  -- the newest device position when answered, Unix seconds
  answered_at TEXT NOT NULL,
  batch_id TEXT
);

-- The change log now also holds the owner's confirmations from the page (finished, did not
-- finish), grouped by `batch_id` so one Undo takes back a whole selection.
ALTER TABLE reader_applied ADD COLUMN kind TEXT NOT NULL DEFAULT 'progress'
  CHECK (kind IN ('progress', 'finished', 'dnf'));
ALTER TABLE reader_applied ADD COLUMN batch_id TEXT;
CREATE INDEX reader_applied_batch ON reader_applied (batch_id);

-- The server's finish date for a book (stats/activity), and the position it was asked at: a book
-- is asked again only when a device has moved on since (`activity_at` < `read_at`).
ALTER TABLE reader_documents ADD COLUMN finished_at INTEGER;
ALTER TABLE reader_documents ADD COLUMN finish_manual INTEGER;
ALTER TABLE reader_documents ADD COLUMN activity_at INTEGER;
-- Stage 2 marked "asked, no start" with 0: that is now activity_at.
UPDATE reader_documents SET activity_at = COALESCE(read_at, 0) WHERE started_at IS NOT NULL;
UPDATE reader_documents SET started_at = NULL WHERE started_at = 0;
