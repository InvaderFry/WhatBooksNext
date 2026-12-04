import { createHash } from 'node:crypto';
import { READER_SYNC_MAX_PAGES, READER_SYNC_MIN_INTERVAL_MS, READER_SYNC_PAGE } from '../config.ts';
import { SourceClient } from './client.ts';
import { SourceError, type Fetcher } from './types.ts';

/**
 * The owner's reading-device sync server (docs/plans/reading-device-sync.md): CrossPoint Sync, or
 * any server with its `/api/v1/progress` list. KOReader, CrossPoint and Readest keep their place
 * there; the app reads it and never changes it (owner decision R4). Every request is a GET, and
 * nothing is cached: the list is the server's state now.
 *
 * Shapes follow CrossPoint Sync's docs/API.md (github.com/crosspoint-reader/crosspoint-sync, read
 * 2026-12-04): login headers `x-auth-user` and `x-auth-key` (the MD5 of the password, as KOReader
 * sends it); `GET /users/auth` answers `{"authorized": "OK"}`; `GET /api/v1/progress
 * ?include_history=1&limit=&cursor=` lists every book with `items` and `next`. Everything the
 * server says is untrusted text.
 */

export interface ReaderLogin {
  server: string;
  username: string;
  /** The MD5 of the password: what KOReader sends, and all the app keeps. */
  key: string;
}

/** One book as the server lists it. Unknown stays null. */
export interface ReaderDocument {
  document: string;
  title: string | null;
  author: string | null;
  filename: string | null;
  percentage: number | null;
  device: string | null;
  readAt: number | null;
  status: string | null;
  statusAt: number | null;
  historyOnly: boolean;
}

/** What one full list looked like, for Diagnostics: counts and field names, never titles. */
export interface ListShape {
  pages: number;
  books: number;
  /** Field names seen on the server's items, sorted. */
  fields: string[];
  withTitle: number;
  withFilename: number;
  historyOnly: number;
  /** How many books carry each status word the server used. */
  statuses: Record<string, number>;
  /** Items left out because they had no usable book id. */
  skipped: number;
}

/** The key KOReader sends for a password: its MD5, lowercase hex. */
export function readerAuthKey(password: string): string {
  return createHash('md5').update(password, 'utf8').digest('hex');
}

const PRIVATE_HOST =
  /^(localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[^.]+\.local|\[::1\])$/i;

/**
 * The server's address as typed, made plain: `https://` added when missing, no trailing slash.
 * Plain http only for a server on this PC or the home network (a self-hosted one): elsewhere the
 * login would cross the internet unprotected. Null when it isn't a usable address.
 */
export function normaliseServerUrl(raw: string): string | null {
  let t = raw.trim();
  if (!t) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = `https://${t}`;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && PRIVATE_HOST.test(u.hostname)))
    return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

const DOCUMENT_ID = /^[A-Za-z0-9._-]{1,64}$/;

const text = (v: unknown, max = 512): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null;
const seconds = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;

/** One page of `GET /api/v1/progress`, checked. Throws when it isn't that list at all. */
export function parseProgressPage(payload: unknown): {
  items: ReaderDocument[];
  next: string | null;
  fields: string[];
  skipped: number;
} {
  const p = payload as { items?: unknown; next?: unknown } | null;
  if (!p || typeof p !== 'object' || !Array.isArray(p.items))
    throw new SourceError(
      'readersync',
      'The server’s answer wasn’t a list of books. Is the address a CrossPoint Sync server?',
      false,
    );
  const fields = new Set<string>();
  const items: ReaderDocument[] = [];
  let skipped = 0;
  for (const raw of p.items) {
    if (!raw || typeof raw !== 'object') {
      skipped++;
      continue;
    }
    const r = raw as Record<string, unknown>;
    for (const k of Object.keys(r)) if (fields.size < 60) fields.add(k.slice(0, 40));
    if (typeof r.document !== 'string' || !DOCUMENT_ID.test(r.document)) {
      skipped++;
      continue;
    }
    const pct = r.percentage;
    items.push({
      // KOReader's ids are hex; compared in lowercase, as the server stores them.
      document: r.document.toLowerCase(),
      title: text(r.title),
      author: text(r.author ?? r.authors),
      filename: text(r.filename),
      percentage: typeof pct === 'number' && pct >= 0 && pct <= 1 ? pct : null,
      device: text(r.device, 64),
      readAt: seconds(r.timestamp),
      status: text(r.status, 32),
      statusAt: seconds(r.status_at),
      historyOnly: r.history_only === true,
    });
  }
  const next = typeof p.next === 'string' && p.next !== '' ? p.next.slice(0, 200) : null;
  return { items, next, fields: [...fields].sort(), skipped };
}

export class ReaderSyncClient {
  readonly client: SourceClient;

  constructor(fetcher?: Fetcher) {
    this.client = new SourceClient({
      name: 'readersync',
      minIntervalMs: READER_SYNC_MIN_INTERVAL_MS,
      fetcher,
    });
  }

  private get(login: ReaderLogin, path: string): Promise<unknown> {
    return this.client.json(
      `${login.server}${path}`,
      {
        method: 'GET',
        headers: {
          'x-auth-user': login.username,
          'x-auth-key': login.key,
          Accept: 'application/vnd.koreader.v1+json, application/json',
        },
      },
      null,
    );
  }

  /** Whether the server takes this login. A refusal is an answer (false), not an error. */
  async checkLogin(login: ReaderLogin): Promise<boolean> {
    try {
      const r = (await this.get(login, '/users/auth')) as { authorized?: unknown } | null;
      return r?.authorized === 'OK';
    } catch (e) {
      if (e instanceof SourceError && /\(401\b/.test(e.message)) return false;
      throw e;
    }
  }

  /** Start and finish dates, 50 books a request (the server's limit). */
  async activityFor(login: ReaderLogin, documents: string[]): Promise<Map<string, ReaderActivity>> {
    const out = new Map<string, ReaderActivity>();
    // Days are bucketed in the owner's time zone, as JavaScript's getTimezoneOffset gives it.
    const tz = String(new Date().getTimezoneOffset());
    for (let i = 0; i < documents.length; i += 50) {
      const q = new URLSearchParams({ documents: documents.slice(i, i + 50).join(','), tz });
      const got = parseActivity(await this.get(login, `/api/v1/stats/activity/books?${q}`));
      for (const [k, v] of got) out.set(k, v);
    }
    return out;
  }

  /** Every book on the account, page by page. */
  async listBooks(login: ReaderLogin): Promise<{ books: ReaderDocument[]; shape: ListShape }> {
    const books = new Map<string, ReaderDocument>();
    const fields = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let skipped = 0;
    do {
      const q = new URLSearchParams({ include_history: '1', limit: String(READER_SYNC_PAGE) });
      if (cursor) q.set('cursor', cursor);
      const page = parseProgressPage(await this.get(login, `/api/v1/progress?${q}`));
      pages++;
      skipped += page.skipped;
      for (const f of page.fields) fields.add(f);
      for (const b of page.items) if (!books.has(b.document)) books.set(b.document, b);
      // A cursor that doesn't move would loop for ever.
      cursor = page.next && page.next !== cursor ? page.next : null;
    } while (cursor && pages < READER_SYNC_MAX_PAGES);
    const list = [...books.values()];
    const statuses: Record<string, number> = {};
    for (const b of list) {
      // At most 20 different words: the server's text is untrusted, and this is only a tally.
      if (!b.status || (!(b.status in statuses) && Object.keys(statuses).length >= 20)) continue;
      statuses[b.status] = (statuses[b.status] ?? 0) + 1;
    }
    return {
      books: list,
      shape: {
        pages,
        books: list.length,
        fields: [...fields].sort(),
        withTitle: list.filter((b) => b.title).length,
        withFilename: list.filter((b) => b.filename).length,
        historyOnly: list.filter((b) => b.historyOnly).length,
        statuses,
        skipped,
      },
    };
  }
}

/**
 * A book's dates as the server's activity says them: when it was started and finished, and whether
 * the owner typed each on the server (else the server worked it out from the syncs).
 */
export interface ReaderActivity {
  startedAt: number | null;
  startManual: boolean;
  finishedAt: number | null;
  finishManual: boolean;
}

/**
 * `GET /api/v1/stats/activity/books?documents=…`: each book's `started_at`, `finished_at`,
 * `start_manual` and `finish_manual`,
 * keyed by every id the request named (`requested`) and by the book's own id. Anything unexpected
 * is simply no answer: a start date is a nicety, never worth failing a check for.
 */
export function parseActivity(payload: unknown): Map<string, ReaderActivity> {
  const out = new Map<string, ReaderActivity>();
  const books = (payload as { books?: unknown } | null)?.books;
  if (!Array.isArray(books)) return out;
  for (const raw of books) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    const start: ReaderActivity = {
      startedAt: seconds(b.started_at),
      startManual: b.start_manual === true,
      finishedAt: seconds(b.finished_at),
      finishManual: b.finish_manual === true,
    };
    const ids = [
      ...(typeof b.document === 'string' ? [b.document] : []),
      ...(Array.isArray(b.requested) ? b.requested.filter((x) => typeof x === 'string') : []),
    ] as string[];
    for (const id of ids) if (DOCUMENT_ID.test(id)) out.set(id.toLowerCase(), start);
  }
  return out;
}
