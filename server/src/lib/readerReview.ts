import type { DB } from '../db/database.ts';
import { HttpError, newId, nowIso, todayLocal } from '../util.ts';
import { applyUserPatch, validatePatch } from './progress.ts';
import {
  applyReaderProgress,
  fieldsOf,
  finishCandidates,
  logReaderChange,
  ownerAnswers,
  positionsByItem,
  readerMatches,
  undoReaderChange,
  type DocRow,
  type FinishCandidate,
  type ReaderMatch,
} from './readerApply.ts';
import { readerStartDate } from './readerProgress.ts';
import { itemsWithTitle, titleIndex } from './store.ts';
import { resolveItemId } from './library.ts';

/**
 * Reading devices, stage 3 (docs/plans/reading-device-sync.md): the "From your reader" page.
 *  - To confirm (R3): library books a device says are finished or given up, answered Finished,
 *    Not yet or Did not finish, many at once, with a preview and one Undo for the selection.
 *  - Is this your book? (R5): server books not found by their file whose title and author look like
 *    a library book (or whose file is in two books). Same book / Not this book, remembered.
 *  - Not in your library (R6): everything else on the server. Listed and left alone: it never
 *    becomes a library book, and stays out of Stats, taste and recommendations.
 * Everything here is worked out from the stored list; nothing asks the server.
 */

/** A book as the server lists it (its text is the server's, shown as is). */
export interface ServerBook {
  document: string;
  title: string | null;
  author: string | null;
  filename: string | null;
  percentage: number | null;
  device: string | null;
  readAt: number | null;
}

export interface FinishRow {
  itemId: string;
  kind: 'finished' | 'dnf';
  percentage: number | null;
  device: string | null;
  /** The newest position of the book on any device, Unix seconds. */
  readAt: number | null;
  /** Marked on the server, rather than worked out from 98%. */
  markedOnServer: boolean;
  /** The finish date to suggest: typed on the server (exact), else from the syncs (approximate). */
  finishedOn: { value: string; precision: 'exact' | 'approximate' } | null;
  /** The start date the app has, else the server's. */
  startedOn: string | null;
}

export interface MatchRow {
  book: ServerBook;
  /** Library books it may be, best first: at most three. */
  itemIds: string[];
  /** Why they're offered: same title (and author), or the same file in more than one book. */
  why: 'title' | 'file';
}

export interface ReaderReview {
  toConfirm: FinishRow[];
  toMatch: MatchRow[];
  notInLibrary: ServerBook[];
}

const serverBook = (d: DocRow): ServerBook => ({
  document: d.document,
  title: d.title,
  author: d.author,
  filename: d.filename,
  percentage: d.percentage,
  device: d.device,
  readAt: d.read_at,
});

const day = (unix: number) => todayLocal(new Date(unix * 1000));

function finishRow(db: DB, c: FinishCandidate): FinishRow {
  const today = todayLocal();
  const d = c.doc;
  let finishedOn: FinishRow['finishedOn'] = null;
  if (c.kind === 'finished') {
    if (d.finished_at) {
      finishedOn = {
        value: day(d.finished_at),
        precision: d.finish_manual ? 'exact' : 'approximate',
      };
    } else if (d.read_at) {
      // The sync that saw it at the end: the finish was then or a little before.
      finishedOn = { value: day(d.read_at), precision: 'approximate' };
    }
    if (finishedOn && finishedOn.value > today)
      finishedOn = { value: today, precision: 'approximate' };
  }
  const started =
    (db.prepare('SELECT started_on FROM user_item WHERE item_id = ?').pluck().get(c.itemId) as
      string | null | undefined) ?? null;
  return {
    itemId: c.itemId,
    kind: c.kind,
    percentage: d.percentage,
    device: d.device,
    readAt: c.newestReadAt,
    markedOnServer: c.markedOnServer,
    finishedOn,
    startedOn: started ?? readerStartDate(d.started_at, d.start_manual === 1)?.value ?? null,
  };
}

const newestFirst = (a: { readAt: number | null }, b: { readAt: number | null }) =>
  (b.readAt ?? 0) - (a.readAt ?? 0);

/** Server books not in the library: the ones worth asking about, and the rest. */
function unmatched(db: DB, matches: Map<string, ReaderMatch>) {
  const { notThis } = ownerAnswers(db);
  const index = titleIndex(db);
  const items = new Set(db.prepare('SELECT id FROM items').pluck().all() as string[]);
  const docs = db.prepare('SELECT * FROM reader_documents').all() as DocRow[];
  const toMatch: MatchRow[] = [];
  const notInLibrary: ServerBook[] = [];
  for (const d of docs) {
    const m = matches.get(d.document);
    if (m && m.by !== 'ambiguous') continue;
    const no = notThis.get(d.document) ?? new Set<string>();
    const [why, ids] =
      m?.by === 'ambiguous'
        ? (['file', m.itemIds] as const)
        : d.title
          ? (['title', itemsWithTitle(index, d.title, d.author)] as const)
          : (['title', []] as const);
    const offered = [...new Set(ids)].filter((id) => items.has(id) && !no.has(id)).slice(0, 3);
    if (offered.length) toMatch.push({ book: serverBook(d), itemIds: offered, why });
    else notInLibrary.push(serverBook(d));
  }
  toMatch.sort((a, b) => newestFirst(a.book, b.book));
  notInLibrary.sort(newestFirst);
  return { toMatch, notInLibrary };
}

export function readerReview(db: DB): ReaderReview {
  const matches = readerMatches(db);
  const toConfirm = finishCandidates(db, positionsByItem(db, matches))
    .map((c) => finishRow(db, c))
    .sort(newestFirst);
  return { toConfirm, ...unmatched(db, matches) };
}

/** The counts for the menu and Settings. */
export function readerWaiting(db: DB, matches = readerMatches(db)) {
  return {
    toConfirm: finishCandidates(db, positionsByItem(db, matches)).length,
    toMatch: unmatched(db, matches).toMatch.length,
  };
}

const MAX_ANSWERS = 2000;

function answerList(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, 'Choose at least one book.');
  if (v.length > MAX_ANSWERS) throw new HttpError(400, 'At most 2,000 books at once.');
  return v.map((x) => {
    if (!x || typeof x !== 'object') throw new HttpError(400, 'Each answer must be an object.');
    return x as Record<string, unknown>;
  });
}

const titleOf = (db: DB, itemId: string) =>
  db
    .prepare(
      `SELECT COALESCE(u.title_override, i.title) FROM items i
        LEFT JOIN user_item u ON u.item_id = i.id WHERE i.id = ?`,
    )
    .pluck()
    .get(itemId) as string;

export interface FinishAnswer {
  itemId: string;
  answer: 'finished' | 'not_yet' | 'dnf';
  finishedOn: string | null;
  finishedPrecision: 'exact' | 'approximate' | null;
  dnfReason: string | null;
}

/**
 * The owner's answers to "To confirm". With `preview`, says what would happen and changes nothing.
 * Otherwise applies them all in one transaction (one bad answer changes nothing) and returns the
 * batch id behind the page's Undo.
 */
export function answerFinishes(db: DB, body: unknown, now = nowIso()) {
  const b = (body ?? {}) as Record<string, unknown>;
  const waiting = new Map(finishCandidates(db).map((c) => [c.itemId, c]));
  const answers: (FinishAnswer & { title: string; candidate: FinishCandidate })[] = answerList(
    b.answers,
  ).map((a) => {
    const itemId = resolveItemId(db, String(a.itemId ?? ''));
    const candidate = itemId ? waiting.get(itemId) : undefined;
    if (!itemId || !candidate)
      throw new HttpError(409, 'A book on the list isn’t waiting any more. Reload the page.');
    if (a.answer !== 'finished' && a.answer !== 'not_yet' && a.answer !== 'dnf')
      throw new HttpError(400, 'answer must be finished, not_yet or dnf.');
    // Dates and the reason are checked as the book page's own answers are.
    const patch = validatePatch({
      ...(a.answer === 'finished'
        ? {
            finishedOn: a.finishedOn ?? null,
            finishedPrecision: a.finishedOn ? (a.finishedPrecision ?? 'approximate') : 'unknown',
          }
        : {}),
      ...(a.answer === 'dnf' ? { progress: 'dnf', dnfReason: a.dnfReason ?? null } : {}),
    });
    return {
      itemId,
      answer: a.answer,
      finishedOn: (patch.finishedOn as string | null | undefined) ?? null,
      finishedPrecision:
        patch.finishedPrecision === 'exact' || patch.finishedPrecision === 'approximate'
          ? patch.finishedPrecision
          : null,
      dnfReason: (patch.dnfReason as string | null | undefined) ?? null,
      title: titleOf(db, itemId),
      candidate,
    };
  });
  if (new Set(answers.map((a) => a.itemId)).size !== answers.length)
    throw new HttpError(400, 'Each book can be answered once.');
  const preview = {
    finished: answers.filter((a) => a.answer === 'finished').length,
    dnf: answers.filter((a) => a.answer === 'dnf').length,
    notYet: answers.filter((a) => a.answer === 'not_yet').length,
    rows: answers.map((a) => ({
      itemId: a.itemId,
      title: a.title,
      answer: a.answer,
      finishedOn: a.finishedOn,
      finishedPrecision: a.finishedPrecision,
    })),
  };
  if (b.preview !== false) return { preview };

  const batchId = newId();
  db.transaction(() => {
    for (const a of answers) {
      const d = a.candidate.doc;
      if (a.answer === 'not_yet') {
        db.prepare(
          `INSERT OR REPLACE INTO reader_finish_answers (item_id, answer, read_at, answered_at, batch_id)
           VALUES (?, 'not_yet', ?, ?, ?)`,
        ).run(a.itemId, a.candidate.newestReadAt, now, batchId);
        continue;
      }
      const before = fieldsOf(db, a.itemId);
      const start =
        before.started_on === null ? readerStartDate(d.started_at, d.start_manual === 1) : null;
      // The server's start comes along only when it's before the finish and not in the future.
      const startFits =
        start !== null &&
        start.value <= todayLocal() &&
        (a.answer !== 'finished' || !a.finishedOn || start.value <= a.finishedOn);
      try {
        applyUserPatch(db, a.itemId, {
          progress: a.answer,
          ...(a.answer === 'finished'
            ? {
                finishedOn: a.finishedOn,
                finishedPrecision: a.finishedOn ? a.finishedPrecision : 'unknown',
              }
            : { dnfReason: a.dnfReason }),
          ...(start && startFits
            ? { startedOn: start.value, startedPrecision: start.precision }
            : {}),
        });
      } catch (e) {
        if (e instanceof HttpError) throw new HttpError(e.status, `“${a.title}”: ${e.message}`);
        throw e;
      }
      logReaderChange(db, {
        itemId: a.itemId,
        doc: d,
        before,
        after: fieldsOf(db, a.itemId),
        kind: a.answer,
        batchId,
        now,
      });
    }
  })();
  return { preview, batchId };
}

/**
 * The owner's answers to "Is this your book?" (and "It's in my library…", which is the same answer
 * for a book the app had no guess for). `same` is used from then on, and that book's progress is
 * brought forward at once; `not_this` stops the suggestion.
 */
export function answerMatches(db: DB, body: unknown, now = nowIso()) {
  const b = (body ?? {}) as Record<string, unknown>;
  const { same } = ownerAnswers(db);
  const known = db.prepare('SELECT title, filename FROM reader_documents WHERE document = ?');
  const answers = answerList(b.answers).map((a) => {
    const document = String(a.document ?? '').toLowerCase();
    const doc = known.get(document) as
      { title: string | null; filename: string | null } | undefined;
    if (!doc) throw new HttpError(409, 'A book on the list isn’t on the server any more. Reload.');
    const itemId = resolveItemId(db, String(a.itemId ?? ''));
    if (!itemId) throw new HttpError(404, 'That library book isn’t in the library any more.');
    if (a.answer !== 'same' && a.answer !== 'not_this')
      throw new HttpError(400, 'answer must be same or not_this.');
    if (a.answer === 'same' && same.has(document))
      throw new HttpError(409, 'That book is already matched to a library book.');
    return {
      document,
      itemId,
      answer: a.answer as 'same' | 'not_this',
      serverTitle: doc.title ?? doc.filename,
      title: titleOf(db, itemId),
    };
  });
  const sameDocs = answers.filter((a) => a.answer === 'same').map((a) => a.document);
  if (new Set(sameDocs).size !== sameDocs.length)
    throw new HttpError(400, 'A server book can be the same as one library book only.');
  const preview = {
    same: sameDocs.length,
    notThis: answers.length - sameDocs.length,
    rows: answers.map(({ document, itemId, answer, serverTitle, title }) => ({
      document,
      itemId,
      answer,
      serverTitle,
      title,
    })),
  };
  if (b.preview !== false) return { preview };

  const batchId = newId();
  db.transaction(() => {
    const put = db.prepare(
      `INSERT OR REPLACE INTO reader_matches (document, item_id, answer, answered_at, batch_id)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const a of answers) put.run(a.document, a.itemId, a.answer, now, batchId);
  })();
  // The matched books' positions apply now, as part of this answer (and its Undo).
  if (sameDocs.length) applyReaderProgress(db, now, batchId);
  return { preview, batchId };
}

/**
 * Takes back a page action: its progress and finish changes (each only while the book is as the
 * change left it, as merge and split undo do) and its answers. Says how many changes couldn't be
 * undone because the book was edited since.
 */
export function undoReaderBatch(db: DB, batchId: string, now = nowIso()) {
  const changes = db
    .prepare(
      `SELECT id FROM reader_applied WHERE batch_id = ? AND undone_at IS NULL
        ORDER BY applied_at DESC, rowid DESC`,
    )
    .pluck()
    .all(batchId) as string[];
  const answers =
    (db
      .prepare('SELECT COUNT(*) FROM reader_matches WHERE batch_id = ?')
      .pluck()
      .get(batchId) as number) +
    (db
      .prepare('SELECT COUNT(*) FROM reader_finish_answers WHERE batch_id = ?')
      .pluck()
      .get(batchId) as number);
  if (!changes.length && !answers) throw new HttpError(404, 'That can no longer be undone.');
  let undone = 0;
  let kept = 0;
  db.transaction(() => {
    for (const id of changes) {
      try {
        undoReaderChange(db, id, now);
        undone++;
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        kept++;
      }
    }
    db.prepare('DELETE FROM reader_matches WHERE batch_id = ?').run(batchId);
    db.prepare('DELETE FROM reader_finish_answers WHERE batch_id = ?').run(batchId);
  })();
  // A match taken back no longer brings a device's position: the "last read" record follows.
  applyReaderProgress(db, now);
  return { undone, kept, answers };
}
