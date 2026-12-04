import type { DB } from '../db/database.ts';
import { HttpError, newId, nowIso, parseJson, todayLocal } from '../util.ts';
import { readerFilenameMd5 } from '../scan/formats/hash.ts';
import { bucketFor, decideProgress, readerStartDate, READER_ORDER } from './readerProgress.ts';

/**
 * Reading devices, stage 2 (docs/plans/reading-device-sync.md): moves library books forward from
 * the sync server's positions (owner decision R2), keeps a log behind Undo, and records each book's
 * latest position on a device for "Still reading?". Runs after every check and every scan; it
 * makes no requests itself.
 */

/** How a server book belongs to a library book. */
export type ReaderMatch =
  { by: 'fingerprint' | 'filename'; itemId: string } | { by: 'ambiguous'; itemIds: string[] };

/**
 * Which library book each server book is, worked out now from the files' fingerprints (never
 * stored, so merges and rescans can't leave it stale):
 *  - `fingerprint`: the server's id is a library file's partial MD5 (binary matching);
 *  - `filename`: it is the MD5 of a library file's name (a device set to filename matching);
 *  - `ambiguous`: it names files in more than one book, so it's none of them for now.
 * Audio and files left out of the library don't count.
 */
export function readerMatches(db: DB): Map<string, ReaderMatch> {
  const files = db
    .prepare(
      `SELECT f.name, f.reader_md5, x.item_id FROM files f JOIN item_files x ON x.file_id = f.id
        WHERE f.excluded = 0 AND f.format != 'audio'`,
    )
    .all() as { name: string; reader_md5: string | null; item_id: string }[];
  const byMd5 = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, item: string) => {
    const s = m.get(k) ?? new Set<string>();
    s.add(item);
    m.set(k, s);
  };
  for (const f of files) {
    if (f.reader_md5) add(byMd5, f.reader_md5, f.item_id);
    add(byName, readerFilenameMd5(f.name), f.item_id);
  }
  const out = new Map<string, ReaderMatch>();
  const docs = db.prepare('SELECT document FROM reader_documents').pluck().all() as string[];
  for (const d of docs) {
    const hit = byMd5.get(d) ?? byName.get(d);
    if (!hit) continue;
    const by = byMd5.has(d) ? 'fingerprint' : 'filename';
    out.set(
      d,
      hit.size === 1 ? { by, itemId: [...hit][0]! } : { by: 'ambiguous', itemIds: [...hit] },
    );
  }
  return out;
}

/** The user_item fields an automatic change sets, before and after. */
interface Fields {
  progress: string;
  progress_at: string | null;
  started_on: string | null;
  started_precision: string | null;
  updated_at: string | null;
}

interface DocRow {
  document: string;
  percentage: number | null;
  read_at: number | null;
  device: string | null;
  history_only: number;
  started_at: number | null;
  start_manual: number | null;
}

/** Per library book: the device position furthest on (ties: the newest), and the newest one. */
function positionsByItem(db: DB) {
  const matches = readerMatches(db);
  const docs = db.prepare('SELECT * FROM reader_documents').all() as DocRow[];
  const furthest = new Map<string, DocRow>();
  const newest = new Map<string, DocRow>();
  for (const d of docs) {
    const m = matches.get(d.document);
    if (!m || m.by === 'ambiguous' || d.history_only === 1) continue;
    if (d.percentage !== null) {
      const cur = furthest.get(m.itemId);
      if (
        !cur ||
        d.percentage > cur.percentage! ||
        (d.percentage === cur.percentage && (d.read_at ?? 0) > (cur.read_at ?? 0))
      )
        furthest.set(m.itemId, d);
    }
    const n = newest.get(m.itemId);
    if (!n || (d.read_at ?? 0) > (n.read_at ?? 0)) newest.set(m.itemId, d);
  }
  return { furthest, newest };
}

/**
 * Library books a device has read into but whose start date is unknown in the app, with the
 * server ids whose start the server hasn't been asked for yet. A server that answered "no start"
 * is remembered as 0 and not asked again.
 */
export function documentsNeedingStart(db: DB): string[] {
  const { furthest } = positionsByItem(db);
  const noStart = db.prepare('SELECT started_on FROM user_item WHERE item_id = ?').pluck();
  const out: string[] = [];
  for (const [itemId, d] of furthest) {
    if (d.started_at !== null || !bucketFor(d.percentage)) continue;
    if ((noStart.get(itemId) ?? null) === null) out.push(d.document);
  }
  return out;
}

/** Saves the server's start dates; ids it gave none for are marked asked (0). */
export function saveStarts(
  db: DB,
  asked: string[],
  starts: Map<string, { startedAt: number | null; manual: boolean }>,
): void {
  const put = db.prepare(
    'UPDATE reader_documents SET started_at = ?, start_manual = ? WHERE document = ?',
  );
  db.transaction(() => {
    for (const d of asked) {
      const s = starts.get(d);
      put.run(s?.startedAt ?? 0, s?.manual ? 1 : 0, d);
    }
  })();
}

const fieldsOf = (db: DB, itemId: string): Fields =>
  (db
    .prepare(
      'SELECT progress, progress_at, started_on, started_precision, updated_at FROM user_item WHERE item_id = ?',
    )
    .get(itemId) as Fields | undefined) ?? {
    progress: 'not_started',
    progress_at: null,
    started_on: null,
    started_precision: null,
    updated_at: null,
  };

/** Moves books forward where a device is further on. Returns how many changed. */
export function applyReaderProgress(db: DB, now = nowIso()): number {
  const { furthest, newest } = positionsByItem(db);
  const lastChange = db.prepare(
    'SELECT after, undone_at FROM reader_applied WHERE item_id = ? ORDER BY applied_at DESC, rowid DESC LIMIT 1',
  );
  const items = new Set(db.prepare('SELECT id FROM items').pluck().all() as string[]);
  let changed = 0;
  db.transaction(() => {
    // The latest device position per book, for "Still reading?": rebuilt each time.
    db.prepare('DELETE FROM reader_item_activity').run();
    const activity = db.prepare(
      'INSERT INTO reader_item_activity (item_id, document, percentage, read_at, device) VALUES (?, ?, ?, ?, ?)',
    );
    for (const [itemId, d] of newest)
      if (items.has(itemId)) activity.run(itemId, d.document, d.percentage, d.read_at, d.device);

    for (const [itemId, d] of furthest) {
      if (!items.has(itemId)) continue;
      const before = fieldsOf(db, itemId);
      const last = lastChange.get(itemId) as
        { after: string; undone_at: string | null } | undefined;
      const target = decideProgress({
        progress: before.progress,
        progressAt: before.progress_at,
        percentage: d.percentage,
        readAt: d.read_at,
        undoneTo: last?.undone_at
          ? (parseJson<Fields | null>(last.after, null)?.progress ?? null)
          : null,
      });
      if (!target) continue;
      const start =
        before.started_on === null ? readerStartDate(d.started_at, d.start_manual === 1) : null;
      const after: Fields = {
        progress: target,
        // When it really happened: "last touched" and "Still reading?" go by it.
        progress_at: new Date(d.read_at! * 1000).toISOString(),
        started_on: start && start.value <= todayLocal() ? start.value : before.started_on,
        started_precision:
          start && start.value <= todayLocal() ? start.precision : before.started_precision,
        updated_at: now,
      };
      db.prepare('INSERT OR IGNORE INTO user_item (item_id, updated_at) VALUES (?, ?)').run(
        itemId,
        now,
      );
      db.prepare(
        `UPDATE user_item SET progress = @progress, progress_at = @progress_at, started_on = @started_on,
           started_precision = @started_precision, updated_at = @updated_at WHERE item_id = @item_id`,
      ).run({ ...after, item_id: itemId });
      db.prepare(
        `INSERT INTO reader_applied (id, item_id, document, device, read_at, percentage, before, after, applied_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        itemId,
        d.document,
        d.device,
        d.read_at,
        d.percentage,
        JSON.stringify(before),
        JSON.stringify(after),
        now,
      );
      changed++;
    }
  })();
  return changed;
}

export interface ReaderChange {
  id: string;
  itemId: string;
  title: string;
  from: string;
  to: string;
  device: string | null;
  percentage: number | null;
  readAt: number | null;
  appliedAt: string;
  undoneAt: string | null;
  /** Undo still works: the book is as this change left it. */
  canUndo: boolean;
}

/** What the app changed on its own lately, newest first, for Settings → Reading devices. */
export function recentReaderChanges(db: DB, days = 30): ReaderChange[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT r.*, COALESCE(u.title_override, i.title) AS title, u.progress AS now_progress,
         u.updated_at AS now_updated
       FROM reader_applied r JOIN items i ON i.id = r.item_id
       LEFT JOIN user_item u ON u.item_id = r.item_id
       WHERE r.applied_at >= ? ORDER BY r.applied_at DESC, r.rowid DESC LIMIT 200`,
    )
    .all(since) as {
    id: string;
    item_id: string;
    title: string;
    device: string | null;
    percentage: number | null;
    read_at: number | null;
    before: string;
    after: string;
    applied_at: string;
    undone_at: string | null;
    now_updated: string | null;
  }[];
  return rows.map((r) => {
    const before = parseJson<Fields | null>(r.before, null);
    const after = parseJson<Fields | null>(r.after, null);
    return {
      id: r.id,
      itemId: r.item_id,
      title: r.title,
      from: before?.progress ?? 'not_started',
      to: after?.progress ?? 'not_started',
      device: r.device,
      percentage: r.percentage,
      readAt: r.read_at,
      appliedAt: r.applied_at,
      undoneAt: r.undone_at,
      canUndo: r.undone_at === null && after !== null && r.now_updated === after.updated_at,
    };
  });
}

/**
 * Puts the book back as it was before the change, when nothing has changed it since (as merge and
 * split undo do). The position isn't applied again; a further one is.
 */
export function undoReaderChange(db: DB, id: string, now = nowIso()): void {
  const r = db.prepare('SELECT * FROM reader_applied WHERE id = ?').get(id) as
    { item_id: string; before: string; after: string; undone_at: string | null } | undefined;
  if (!r) throw new HttpError(404, 'No such change.');
  if (r.undone_at) throw new HttpError(409, 'That change was already undone.');
  const before = parseJson<Fields | null>(r.before, null);
  const after = parseJson<Fields | null>(r.after, null);
  const current = fieldsOf(db, r.item_id);
  if (!before || !after || current.updated_at !== after.updated_at)
    throw new HttpError(
      409,
      'The book has changed since, so this can’t be undone. Set its progress on the book’s page.',
    );
  if (!READER_ORDER.includes(before.progress as (typeof READER_ORDER)[number]))
    throw new HttpError(409, 'That change can’t be undone.');
  db.transaction(() => {
    db.prepare(
      `UPDATE user_item SET progress = ?, progress_at = ?, started_on = ?, started_precision = ?,
         updated_at = ? WHERE item_id = ?`,
    ).run(
      before.progress,
      before.progress_at,
      before.started_on,
      before.started_precision,
      now,
      r.item_id,
    );
    db.prepare('UPDATE reader_applied SET undone_at = ? WHERE id = ?').run(now, id);
  })();
}
