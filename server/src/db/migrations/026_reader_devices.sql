-- Reading devices (docs/plans/reading-device-sync.md, stage 1): the book id a sync server knows a
-- file by, and the server's own list of books.
--
-- files.reader_md5 is KOReader's partial MD5 of the file (binary document matching), filled by the
-- deep pass's `reader_md5` stage. A fact about the file, like partial_hash.
ALTER TABLE files ADD COLUMN reader_md5 TEXT;
CREATE INDEX files_reader_md5 ON files (reader_md5) WHERE reader_md5 IS NOT NULL;

-- One row per book on the owner's sync server, as its last full list described it. Server data,
-- not owner data: downloaded again on the next check, so it stays out of backups. Which library
-- book a row belongs to is worked out when needed (lib/readerDevices.ts), never stored, so a merge,
-- split or rescan can't leave it pointing at the wrong book.
CREATE TABLE reader_documents (
  document TEXT PRIMARY KEY,        -- the server's id for the book (a fingerprint)
  title TEXT,                       -- as a device sent it; null until a device sends metadata
  author TEXT,
  filename TEXT,
  percentage REAL,                  -- 0..1; null for a book with history only
  device TEXT,
  read_at INTEGER,                  -- the position's time, Unix seconds
  status TEXT,                      -- the server's: reading, paused, finished, dnf, or another word
  status_at INTEGER,
  history_only INTEGER NOT NULL DEFAULT 0,
  seen_at TEXT NOT NULL             -- the check that last listed it
);
