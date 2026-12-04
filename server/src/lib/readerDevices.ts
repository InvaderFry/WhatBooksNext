import {
  READER_SYNC_CHECK_MS,
  READER_SYNC_FIRST_CHECK_MS,
  READER_SYNC_LIST_HOURS,
} from '../config.ts';
import type { DB } from '../db/database.ts';
import { readerFilenameMd5 } from '../scan/formats/hash.ts';
import { getSecret, setSecret } from '../sources/index.ts';
import {
  normaliseServerUrl,
  readerAuthKey,
  ReaderSyncClient,
  type ListShape,
  type ReaderDocument,
  type ReaderLogin,
} from '../sources/readerSync.ts';
import { SourceError, type Fetcher } from '../sources/types.ts';
import { HttpError, nowIso, parseJson } from '../util.ts';

/**
 * Reading devices, stage 1 (docs/plans/reading-device-sync.md): connect to the owner's sync
 * server, download its list of books, and say how many of them are library books. Nothing in the
 * library or the owner's records changes in this stage.
 *
 * Where things live: the server's address and username in `settings` (they're not secret, and a
 * restored backup keeps them); the password's MD5 key in `secrets` only (never in backups,
 * exports or Diagnostics, §6.3); the server's list in `reader_documents` (server data, left out of
 * backups); the last check's result in the setting `readerDevicesStatus`.
 */

function getSetting<T>(db: DB, key: string, fallback: T): T {
  const v = db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(key) as
    string | undefined;
  return parseJson<T>(v, fallback);
}
function setSetting(db: DB, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), nowIso());
}

const SETTINGS = 'readerDevices';
const STATUS = 'readerDevicesStatus';
const KEY = 'reader_sync_key';

export const DEFAULT_READER_SERVER = 'https://sync.crosspointreader.com';

interface Saved {
  server: string;
  username: string;
}

export interface ReaderStatus {
  lastCheckAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  shape: ListShape | null;
}

const blankStatus: ReaderStatus = {
  lastCheckAt: null,
  lastOkAt: null,
  lastError: null,
  shape: null,
};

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

export interface ReaderSummary {
  connected: boolean;
  server: string | null;
  username: string | null;
  defaultServer: string;
  demo: boolean;
  lastCheckAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  checking: boolean;
  counts: {
    onServer: number;
    inLibrary: number;
    byFingerprint: number;
    byFilename: number;
    ambiguous: number;
    notInLibrary: number;
    /**
     * Server books not found by fingerprint whose file name (as a device sent it) is a library
     * file's name: most likely a copy that differs from the one on the drive.
     */
    sameNameDifferentFile: number;
  };
  /** Library files with a fingerprint, out of those that can have one (not audio). */
  fingerprints: { done: number; of: number };
}

export function readerSummary(db: DB, o: { demo: boolean; checking: boolean }): ReaderSummary {
  const saved = getSetting<Saved | null>(db, SETTINGS, null);
  const status = getSetting<ReaderStatus>(db, STATUS, blankStatus);
  const matches = readerMatches(db);
  const all = [...matches.values()];
  const onServer = db.prepare('SELECT COUNT(*) FROM reader_documents').pluck().get() as number;
  const byFingerprint = all.filter((m) => m.by === 'fingerprint').length;
  const byFilename = all.filter((m) => m.by === 'filename').length;
  const ambiguous = all.filter((m) => m.by === 'ambiguous').length;
  const names = new Set(
    db
      .prepare("SELECT lower(name) FROM files WHERE excluded = 0 AND format != 'audio'")
      .pluck()
      .all() as string[],
  );
  const unmatched = db
    .prepare('SELECT document, filename FROM reader_documents')
    .all()
    .filter((r) => !matches.has((r as { document: string }).document)) as {
    document: string;
    filename: string | null;
  }[];
  const fp = db
    .prepare(
      `SELECT COUNT(*) AS of, COALESCE(SUM(reader_md5 IS NOT NULL), 0) AS done FROM files
        WHERE excluded = 0 AND format != 'audio'`,
    )
    .get() as { of: number; done: number };
  return {
    connected: Boolean(saved && getSecret(db, KEY)),
    server: saved?.server ?? null,
    username: saved?.username ?? null,
    defaultServer: DEFAULT_READER_SERVER,
    demo: o.demo,
    lastCheckAt: status.lastCheckAt,
    lastOkAt: status.lastOkAt,
    lastError: status.lastError,
    checking: o.checking,
    counts: {
      onServer,
      inLibrary: byFingerprint + byFilename,
      byFingerprint,
      byFilename,
      ambiguous,
      notInLibrary: onServer - byFingerprint - byFilename,
      sameNameDifferentFile: unmatched.filter(
        (r) => r.filename && names.has(baseName(r.filename).toLowerCase()),
      ).length,
    },
    fingerprints: { done: fp.done, of: fp.of },
  };
}

/** A device may send a path; only the file's own name is compared. */
const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Replaces the stored list with the server's, in one transaction. */
export function saveReaderList(db: DB, books: ReaderDocument[], at = nowIso()): void {
  const put = db.prepare(
    `INSERT INTO reader_documents (document, title, author, filename, percentage, device, read_at,
       status, status_at, history_only, seen_at)
     VALUES (@document, @title, @author, @filename, @percentage, @device, @readAt, @status,
       @statusAt, @historyOnly, @at)
     ON CONFLICT (document) DO UPDATE SET title = excluded.title, author = excluded.author,
       filename = excluded.filename, percentage = excluded.percentage, device = excluded.device,
       read_at = excluded.read_at, status = excluded.status, status_at = excluded.status_at,
       history_only = excluded.history_only, seen_at = excluded.seen_at`,
  );
  db.transaction(() => {
    for (const b of books) put.run({ ...b, historyOnly: b.historyOnly ? 1 : 0, at });
    // Books the server no longer lists (deleted there) go: the list is the server's state.
    db.prepare('DELETE FROM reader_documents WHERE seen_at != ?').run(at);
  })();
}

/**
 * The connection and its checks. One check at a time; the app's own timer downloads the list
 * once a day, and the owner's Check now any time.
 */
export class ReaderDevices {
  private readonly db: DB;
  private readonly demo: boolean;
  readonly sync: ReaderSyncClient;
  private running: Promise<ReaderSummary> | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private closed = false;

  constructor(db: DB, o: { demo?: boolean; fetcher?: Fetcher } = {}) {
    this.db = db;
    this.demo = Boolean(o.demo);
    this.sync = new ReaderSyncClient(o.fetcher);
  }

  summary(): ReaderSummary {
    return readerSummary(this.db, { demo: this.demo, checking: this.running !== null });
  }

  private login(): ReaderLogin | null {
    const saved = getSetting<Saved | null>(this.db, SETTINGS, null);
    const key = getSecret(this.db, KEY);
    return saved && key ? { ...saved, key } : null;
  }

  /** Checks the login with the server, saves it, then downloads the list. */
  async connect(input: { server?: unknown; username?: unknown; password?: unknown }) {
    if (this.demo) throw new HttpError(400, 'The demo never goes online.');
    const server = normaliseServerUrl(
      typeof input.server === 'string' && input.server.trim()
        ? input.server
        : DEFAULT_READER_SERVER,
    );
    if (!server)
      throw new HttpError(
        400,
        'That address can’t be used. Type it as it is in your reader’s settings, starting https://.',
      );
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    if (!/^[A-Za-z0-9._@+-]{1,64}$/.test(username))
      throw new HttpError(400, 'Enter your sync username, as your reader shows it.');
    const password = typeof input.password === 'string' ? input.password : '';
    if (!password) throw new HttpError(400, 'Enter your sync password.');
    if (password.length > 1000) throw new HttpError(400, 'That password is too long.');
    const login = { server, username, key: readerAuthKey(password) };
    this.sync.client.resetBreaker();
    let ok: boolean;
    try {
      ok = await this.sync.checkLogin(login);
    } catch (e) {
      throw new HttpError(400, `Couldn’t reach the server: ${(e as Error).message}`);
    }
    if (!ok)
      throw new HttpError(400, 'The server didn’t accept that username and password. Check them.');
    setSetting(this.db, SETTINGS, { server, username } satisfies Saved);
    setSecret(this.db, KEY, login.key);
    return this.check();
  }

  /** Forgets the login and the downloaded list. Nothing of the owner's is touched. */
  disconnect(): ReaderSummary {
    this.db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(SETTINGS, STATUS);
    setSecret(this.db, KEY, null);
    this.db.prepare('DELETE FROM reader_documents').run();
    return this.summary();
  }

  /** Downloads the server's list now (or joins the check already running). */
  check(): Promise<ReaderSummary> {
    if (this.running) return this.running;
    const login = this.login();
    if (!login) return Promise.reject(new HttpError(400, 'Connect to your sync server first.'));
    this.running = (async () => {
      const at = nowIso();
      const prev = getSetting<ReaderStatus>(this.db, STATUS, blankStatus);
      try {
        const { books, shape } = await this.sync.listBooks(login);
        saveReaderList(this.db, books, at);
        setSetting(this.db, STATUS, { lastCheckAt: at, lastOkAt: at, lastError: null, shape });
      } catch (e) {
        const msg =
          e instanceof SourceError && /\(401\b/.test(e.message)
            ? 'The server no longer accepts the saved username and password. Connect again.'
            : (e as Error).message;
        // A failure keeps the last list: it's still the best we know.
        setSetting(this.db, STATUS, { ...prev, lastCheckAt: at, lastError: msg });
      }
    })()
      // Cleared before the summary is made, so the answer doesn't say it is still checking.
      .finally(() => {
        this.running = null;
      })
      .then(() => this.summary());
    return this.running;
  }

  /** Whether the daily list is due (connected, and the last good one is old enough). */
  isDue(now = Date.now()): boolean {
    if (this.demo || !this.login()) return false;
    const s = getSetting<ReaderStatus>(this.db, STATUS, blankStatus);
    // Counted from the last attempt, so a server that is down is tried once an hour, not again
    // and again.
    const last = Date.parse(s.lastCheckAt ?? '');
    return !Number.isFinite(last) || now - last >= READER_SYNC_LIST_HOURS * 3_600_000;
  }

  /** The app's daily check; tests call check() themselves. */
  startTimers(): void {
    if (this.demo || this.closed) return;
    const tick = () => {
      if (this.isDue()) this.check().catch((err) => console.error(err));
    };
    const first = setTimeout(() => {
      tick();
      const every = setInterval(tick, READER_SYNC_CHECK_MS);
      every.unref?.();
      this.timers.push(every);
    }, READER_SYNC_FIRST_CHECK_MS);
    first.unref?.();
    this.timers.push(first);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    await this.running?.catch(() => undefined);
  }
}

/** Diagnostics: counts and the list's shape, never titles, the address's path or the username. */
export function readerDiagnostics(s: ReaderSummary, status: ReaderStatus | null) {
  return {
    connected: s.connected,
    server: s.server ? new URL(s.server).host : null,
    lastCheckAt: s.lastCheckAt,
    lastOkAt: s.lastOkAt,
    lastError: s.lastError,
    counts: s.counts,
    fingerprints: s.fingerprints,
    shape: status?.shape ?? null,
  };
}

export const readerStatus = (db: DB) => getSetting<ReaderStatus>(db, STATUS, blankStatus);
