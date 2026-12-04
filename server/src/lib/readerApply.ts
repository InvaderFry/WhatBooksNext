import { READER_FINISHED } from '../config.ts';
import type { DB } from '../db/database.ts';
import { HttpError, newId, nowIso, parseJson, todayLocal } from '../util.ts';
import { readerFilenameMd5 } from '../scan/formats/hash.ts';
import { resolveItemId } from './library.ts';
import { bucketFor, decideProgress, readerStartDate, READER_ORDER } from './readerProgress.ts';

/**
 * Reading devices, stage 2 (docs/plans/reading-device-sync.md): moves library books forward from
 * the sync server's positions (owner decision R2), keeps a log behind Undo, and records each book's
 * latest position on a device for "Still reading?". Runs after every check and every scan; it
 * makes no requests itself. Stage 3 adds the owner's own matches (R5) and the books that look
 * finished (R3), answered on the "From your reader" page (`readerReview.ts`).
 */

/** How a server book belongs to a library book. */
export type ReaderMatch =
  | { by: 'owner' | 'fingerprint' | 'filename'; itemId: string }
  | { by: 'ambiguous'; itemIds: string[] };

/** The owner's answers (stage 3), with each book's id resolved through merges. */
export function ownerAnswers(db: DB): {
  same: Map<string, string>;
  notThis: Map<string, Set<string>>;
} {
  const rows = db.prepare('SELECT document, item_id, answer FROM reader_matches').all() as {
    document: string;
    item_id: string;
    answer: 'same' | 'not_this';
  }[];
  const same = new Map<string, string>();
  const notThis = new Map<string, Set<string>>();
  for (const r of rows) {
    const id = resolveItemId(db, r.item_id);
    if (!id) continue;
    if (r.answer === 'same') same.set(r.document, id);
    else notThis.set(r.document, (notThis.get(r.document) ?? new Set()).add(id));
  }
  return { same, notThis };
}

/**
 * Which library book each server book is, worked out now (never stored, so merges and rescans
 * can't leave it stale):
 *  - `owner`: the owner said so on the "From your reader" page; that always wins;
 *  - `fingerprint`: the server's id is a library file's partial MD5 (binary matching);
 *  - `filename`: it is the MD5 of a library file's name (a device set to filename matching);
 *  - `ambiguous`: it names files in more than one book, so it's none of them until the owner says.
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
  const { same } = ownerAnswers(db);
  const out = new Map<string, ReaderMatch>();
  const docs = db.prepare('SELECT document FROM reader_documents').pluck().all() as string[];
  for (const d of docs) {
    const owner = same.get(d);
    if (owner) {
      out.set(d, { by: 'owner', itemId: owner });
      continue;
    }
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

/**
 * The user_item fields a change from the devices sets, before and after. Rows logged in stage 2
 * hold only the first five; Undo puts back the fields a row holds.
 */
export interface Fields {
  progress: string;
  progress_at: string | null;
  started_on: string | null;
  started_precision: string | null;
  updated_at: string | null;
  finished_on?: string | null;
  finished_precision?: string | null;
  dnf_reason?: string | null;
}
const FIELD_NAMES = [
  'progress',
  'progress_at',
  'started_on',
  'started_precision',
  'finished_on',
  'finished_precision',
  'dnf_reason',
] as const;

export interface DocRow {
  document: string;
  title: string | null;
  author: string | null;
  filename: string | null;
  percentage: number | null;
  read_at: number | null;
  device: string | null;
  status: string | null;
  history_only: number;
  started_at: number | null;
  start_manual: number | null;
  finished_at: number | null;
  finish_manual: number | null;
  activity_at: number | null;
}

/**
 * Per library book: the device position furthest on (ties: the newest), the newest one, and all
 * its server books. Positions only in the server's history, and ambiguous books, don't count.
 */
export function positionsByItem(db: DB, matches = readerMatches(db)) {
  const docs = db.prepare('SELECT * FROM reader_documents').all() as DocRow[];
  const furthest = new Map<string, DocRow>();
  const newest = new Map<string, DocRow>();
  const all = new Map<string, DocRow[]>();
  for (const d of docs) {
    const m = matches.get(d.document);
    if (!m || m.by === 'ambiguous' || d.history_only === 1) continue;
    all.set(m.itemId, [...(all.get(m.itemId) ?? []), d]);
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
  return { furthest, newest, all };
}

/** A book that looks finished (or given up) on a device, for the owner to confirm (R3). */
export interface FinishCandidate {
  itemId: string;
  kind: 'finished' | 'dnf';
  doc: DocRow;
  /** Newest device position of the book, Unix seconds. */
  newestReadAt: number | null;
  /** Marked finished or did-not-finish on the server, rather than worked out from 98%. */
  markedOnServer: boolean;
}

/**
 * Library books a device says are finished (98% or more, or marked so on the server) or marked
 * Did not finish on the server, which the app doesn't have as Finished or Did not finish yet.
 * "Not yet" hides a book until a device saves a newer position.
 */
export function finishCandidates(db: DB, pos = positionsByItem(db)): FinishCandidate[] {
  const progress = db.prepare('SELECT progress FROM user_item WHERE item_id = ?').pluck();
  const notYet = db.prepare('SELECT item_id, read_at FROM reader_finish_answers').all() as {
    item_id: string;
    read_at: number | null;
  }[];
  const hidden = new Map<string, number>();
  for (const r of notYet) {
    const id = resolveItemId(db, r.item_id);
    if (id) hidden.set(id, Math.max(hidden.get(id) ?? 0, r.read_at ?? 0));
  }
  const items = new Set(db.prepare('SELECT id FROM items').pluck().all() as string[]);
  const out: FinishCandidate[] = [];
  for (const [itemId, docs] of pos.all) {
    if (!items.has(itemId)) continue;
    const now = (progress.get(itemId) as string | undefined) ?? 'not_started';
    if (now === 'finished' || now === 'dnf') continue;
    const newest = pos.newest.get(itemId)!;
    if ((newest.read_at ?? 0) <= (hidden.get(itemId) ?? -1)) continue;
    // The newest word from a device decides "gave up"; any device at the end decides "finished".
    if (newest.status === 'dnf') {
      out.push({
        itemId,
        kind: 'dnf',
        doc: newest,
        newestReadAt: newest.read_at,
        markedOnServer: true,
      });
      continue;
    }
    const done = docs
      .filter(
        (d) =>
          (d.percentage !== null && d.percentage >= READER_FINISHED) || d.status === 'finished',
      )
      .sort((a, b) => (b.read_at ?? 0) - (a.read_at ?? 0))[0];
    if (done)
      out.push({
        itemId,
        kind: 'finished',
        doc: done,
        newestReadAt: newest.read_at,
        markedOnServer: done.status === 'finished' && (done.percentage ?? 0) < READER_FINISHED,
      });
  }
  return out;
}

/**
 * Server books whose dates (start, finish) are worth asking for: library books with no start date
 * in the app, and books waiting to be confirmed as finished. Each is asked once per position: again
 * only when a device has moved on since.
 */
export function documentsNeedingActivity(db: DB): string[] {
  const pos = positionsByItem(db);
  const started = db.prepare('SELECT started_on FROM user_item WHERE item_id = ?').pluck();
  const want = new Set<DocRow>();
  for (const [itemId, d] of pos.furthest)
    if (bucketFor(d.percentage) && (started.get(itemId) ?? null) === null) want.add(d);
  for (const c of finishCandidates(db, pos)) want.add(c.doc);
  return [...want]
    .filter((d) => d.activity_at === null || (d.read_at ?? 0) > d.activity_at)
    .map((d) => d.document);
}

/** Saves the server's dates; ids it said nothing for are remembered as asked at this position. */
export function saveActivity(
  db: DB,
  asked: string[],
  found: Map<
    string,
    {
      startedAt: number | null;
      startManual: boolean;
      finishedAt: number | null;
      finishManual: boolean;
    }
  >,
): void {
  const put = db.prepare(
    `UPDATE reader_documents SET started_at = ?, start_manual = ?, finished_at = ?, finish_manual = ?,
       activity_at = COALESCE(read_at, 0) WHERE document = ?`,
  );
  db.transaction(() => {
    for (const d of asked) {
      const s = found.get(d);
      put.run(
        s?.startedAt ?? null,
        s?.startManual ? 1 : 0,
        s?.finishedAt ?? null,
        s?.finishManual ? 1 : 0,
        d,
      );
    }
  })();
}

export const fieldsOf = (db: DB, itemId: string): Fields => {
  const r = db
    .prepare(
      `SELECT progress, progress_at, started_on, started_precision, finished_on, finished_precision,
         dnf_reason, updated_at FROM user_item WHERE item_id = ?`,
    )
    .get(itemId) as Fields | undefined;
  return (
    r ?? {
      progress: 'not_started',
      progress_at: null,
      started_on: null,
      started_precision: null,
      finished_on: null,
      finished_precision: null,
      dnf_reason: null,
      updated_at: null,
    }
  );
};

/** Adds one row to the change log behind Undo. */
export function logReaderChange(
  db: DB,
  c: {
    itemId: string;
    doc: Pick<DocRow, 'document' | 'device' | 'read_at' | 'percentage'>;
    before: Fields;
    after: Fields;
    kind: 'progress' | 'finished' | 'dnf';
    batchId: string | null;
    now: string;
  },
): void {
  db.prepare(
    `INSERT INTO reader_applied (id, item_id, document, device, read_at, percentage, before, after,
       applied_at, kind, batch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId(),
    c.itemId,
    c.doc.document,
    c.doc.device,
    c.doc.read_at,
    c.doc.percentage,
    JSON.stringify(c.before),
    JSON.stringify(c.after),
    c.now,
    c.kind,
    c.batchId,
  );
}

/**
 * Moves books forward where a device is further on. Returns how many changed. `batchId` groups
 * the changes a page action caused (confirming a match), so its Undo takes them back too.
 */
export function applyReaderProgress(db: DB, now = nowIso(), batchId: string | null = null): number {
  const { furthest, newest } = positionsByItem(db);
  const lastChange = db.prepare(
    `SELECT after, undone_at FROM reader_applied WHERE item_id = ? AND kind = 'progress'
      ORDER BY applied_at DESC, rowid DESC LIMIT 1`,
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
      const useStart = start !== null && start.value <= todayLocal();
      const after: Fields = {
        ...before,
        progress: target,
        // When it really happened: "last touched" and "Still reading?" go by it.
        progress_at: new Date(d.read_at! * 1000).toISOString(),
        started_on: start && useStart ? start.value : before.started_on,
        started_precision: start && useStart ? start.precision : before.started_precision,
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
      logReaderChange(db, { itemId, doc: d, before, after, kind: 'progress', batchId, now });
      changed++;
    }
  })();
  return changed;
}

export interface ReaderChange {
  id: string;
  itemId: string;
  title: string;
  kind: 'progress' | 'finished' | 'dnf';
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

/** What changed from the devices lately, newest first: Settings and the "From your reader" page. */
export function recentReaderChanges(db: DB, days = 30): ReaderChange[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT r.*, COALESCE(u.title_override, i.title) AS title, u.updated_at AS now_updated
       FROM reader_applied r JOIN items i ON i.id = r.item_id
       LEFT JOIN user_item u ON u.item_id = r.item_id
       WHERE r.applied_at >= ? ORDER BY r.applied_at DESC, r.rowid DESC LIMIT 200`,
    )
    .all(since) as {
    id: string;
    item_id: string;
    title: string;
    kind: 'progress' | 'finished' | 'dnf';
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
      kind: r.kind,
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
  const cols = FIELD_NAMES.filter((k) => k in before);
  db.transaction(() => {
    db.prepare(
      `UPDATE user_item SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @now
        WHERE item_id = @item_id`,
    ).run({
      ...Object.fromEntries(cols.map((c) => [c, before[c] ?? null])),
      now,
      item_id: r.item_id,
    });
    db.prepare('UPDATE reader_applied SET undone_at = ? WHERE id = ?').run(now, id);
  })();
}
