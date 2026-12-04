import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import type { DB } from './db/database.ts';
import { readerFilenameMd5, readerMd5 } from './scan/formats/hash.ts';
import {
  normaliseServerUrl,
  parseProgressPage,
  readerAuthKey,
  ReaderSyncClient,
} from './sources/readerSync.ts';
import type { Fetcher } from './sources/types.ts';
import { makeEpub } from './testing/fixtures.ts';
import { fakePlatformWithDrives, memoryDb, tempDir, writeFiles } from './testing/helpers.ts';

/** Reading devices, stage 1 (docs/plans/reading-device-sync.md). Invented books throughout. */

const FIXTURES = path.join(import.meta.dirname, '..', '..', 'fixtures', 'sources');
const fixture = (name: string): unknown =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8')) as unknown;

const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');
/** Bytes that differ from place to place, so a sample read at the wrong offset changes the hash. */
const varied = (n: number) =>
  Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8)) % 256));

describe('the fingerprint reading devices sync books under', () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir('wbn-readermd5-');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('hashes 1 KiB at 0, 1 KiB, 4 KiB and 16 KiB of a 20 KB file, as KOReader does', () => {
    const b = varied(20_000);
    const file = path.join(dir, 'book.epub');
    fs.writeFileSync(file, b);
    const expected = md5(
      Buffer.concat([
        b.subarray(0, 1024),
        b.subarray(1024, 2048),
        b.subarray(4096, 5120),
        b.subarray(16384, 17408),
      ]),
    );
    expect(readerMd5(file)).toBe(expected);
  });

  it('takes a short last sample, and the whole of a file under 1 KiB', () => {
    const b = varied(4500);
    const file = path.join(dir, 'short.pdf');
    fs.writeFileSync(file, b);
    expect(readerMd5(file)).toBe(
      md5(Buffer.concat([b.subarray(0, 1024), b.subarray(1024, 2048), b.subarray(4096, 4500)])),
    );
    const tiny = varied(700);
    fs.writeFileSync(file, tiny);
    expect(readerMd5(file)).toBe(md5(tiny));
  });

  it('gives the filename id as the MD5 of the file’s own name', () => {
    expect(readerFilenameMd5('Invented Book.epub')).toBe(md5('Invented Book.epub'));
  });
});

describe('talking to the sync server', () => {
  it('turns a password into the key KOReader sends: its MD5', () => {
    expect(readerAuthKey('password')).toBe('5f4dcc3b5aa765d61d8327deb882cf99');
  });

  it('takes the server address as typed, and refuses plain http across the internet', () => {
    expect(normaliseServerUrl('sync.crosspointreader.com/')).toBe(
      'https://sync.crosspointreader.com',
    );
    expect(normaliseServerUrl(' https://example.org/reading/ ')).toBe(
      'https://example.org/reading',
    );
    expect(normaliseServerUrl('http://192.168.1.20:8080')).toBe('http://192.168.1.20:8080');
    expect(normaliseServerUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(normaliseServerUrl('http://sync.example.org')).toBeNull();
    expect(normaliseServerUrl('https://me:secret@sync.example.org')).toBeNull();
    expect(normaliseServerUrl('https://sync.example.org/?x=1')).toBeNull();
    expect(normaliseServerUrl('ftp://sync.example.org')).toBeNull();
    expect(normaliseServerUrl('   ')).toBeNull();
  });

  it('reads the list’s books, leaving out rows without a usable id', () => {
    const page = parseProgressPage(fixture('readersync-progress-page1.json'));
    expect(page.items.map((b) => b.document)).toEqual([
      '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
      'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    ]);
    expect(page.skipped).toBe(1);
    expect(page.items[0]).toMatchObject({
      title: 'The Lantern Orchard',
      author: 'Invented Author',
      percentage: 0.4867,
      device: 'CrossPoint',
      readAt: 1796313600,
      status: 'reading',
      statusAt: null,
      historyOnly: false,
    });
    // Unknown stays unknown.
    expect(page.items[1]).toMatchObject({
      title: null,
      author: null,
      filename: null,
      percentage: 1,
    });
    expect(page.next).toBe('1796227200:a1b2c3d4e5f60718293a4b5c6d7e8f90');
    expect(() => parseProgressPage({ error: 'nope' })).toThrow(/wasn’t a list of books/);
  });

  it('follows the list page by page, sending only GETs with the login headers', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher: Fetcher = async (url, init) => {
      calls.push({ url, init });
      const page = url.includes('cursor=') ? 'page2' : 'page1';
      return new Response(JSON.stringify(fixture(`readersync-progress-${page}.json`)), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const c = new ReaderSyncClient(fetcher);
    const got = await c.listBooks({
      server: 'https://sync.example.org',
      username: 'reader',
      key: readerAuthKey('pw'),
    });
    expect(got.books).toHaveLength(3);
    expect(got.shape).toMatchObject({
      pages: 2,
      books: 3,
      withTitle: 2,
      historyOnly: 1,
      statuses: { reading: 1, finished: 2 },
      skipped: 1,
    });
    expect(got.shape.fields).toContain('document');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      'https://sync.example.org/api/v1/progress?include_history=1&limit=500',
    );
    expect(calls[1]!.url).toContain(
      `cursor=${encodeURIComponent('1796227200:a1b2c3d4e5f60718293a4b5c6d7e8f90')}`,
    );
    for (const { init } of calls) {
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(init.headers).toMatchObject({ 'x-auth-user': 'reader', 'x-auth-key': md5('pw') });
    }
  });

  it('stops when the server repeats the same cursor', async () => {
    const fetcher: Fetcher = async () =>
      new Response(JSON.stringify({ items: [], next: 'same' }), {
        headers: { 'content-type': 'application/json' },
      });
    const got = await new ReaderSyncClient(fetcher).listBooks({
      server: 'https://sync.example.org',
      username: 'reader',
      key: md5('pw'),
    });
    expect(got.shape.pages).toBe(2);
  });
});

// ---- The app: Settings → Reading devices ----------------------------------------------------

const PORT = 4823;
const HOST = `localhost:${PORT}`;
const PASSWORD = 'invented-password-123';

let db: DB;
let drive: string;
let dataDir: string;
let made: ReturnType<typeof createApp>;
let calls: { url: string; init: RequestInit }[];
/** What the pretend server answers: its books, and whether it takes the login. */
let server: {
  items: Record<string, unknown>[];
  loginOk: boolean;
  down: boolean;
  /** Activity answers: start (Unix seconds) and whether it was typed, per server id. */
  starts?: Record<string, { started_at: number; start_manual: boolean }>;
};

const fetcher: Fetcher = async (url, init) => {
  calls.push({ url, init });
  const h = init.headers as Record<string, string>;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (server.down) return json({ error: 'down' }, 503);
  if (!server.loginOk || h['x-auth-key'] !== md5(PASSWORD))
    return json({ code: 2001, message: 'Unauthorized' }, 401);
  if (url.endsWith('/users/auth')) return json({ authorized: 'OK' });
  if (url.includes('/api/v1/progress?')) return json({ items: server.items, next: null });
  if (url.includes('/api/v1/stats/activity/books?')) {
    const docs = (new URL(url).searchParams.get('documents') ?? '').split(',');
    return json({
      books: docs
        .filter((d) => server.starts?.[d])
        .map((d) => ({ document: d, ...server.starts![d], requested: [d] })),
    });
  }
  return json({ error: 'Not found' }, 404);
};

const api = {
  get: (url: string) => request(made.app).get(url).set('Host', HOST),
  post: (url: string, body: object = {}) =>
    request(made.app).post(url).set('Host', HOST).send(body),
  put: (url: string, body: object) => request(made.app).put(url).set('Host', HOST).send(body),
  patch: (url: string, body: object) => request(made.app).patch(url).set('Host', HOST).send(body),
  delete: (url: string) => request(made.app).delete(url).set('Host', HOST).send({}),
};

const book = (document: string, over: Record<string, unknown> = {}) => ({
  document,
  title: null,
  author: null,
  filename: null,
  percentage: 0.3,
  device: 'CrossPoint',
  timestamp: 1796313600,
  status: 'reading',
  ...over,
});

beforeEach(async () => {
  drive = tempDir('wbn-readers-drive-');
  dataDir = tempDir('wbn-readers-data-');
  db = await memoryDb();
  calls = [];
  server = { items: [], loginOk: true, down: false };
  made = createApp({
    db,
    platform: fakePlatformWithDrives({ drive }),
    port: PORT,
    dataDir,
    snapshotDir: null,
    autoLookups: false,
    fetcher,
  });
});

afterEach(async () => {
  await made.close();
  fs.rmSync(drive, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function scanLibrary(files: Record<string, Buffer | number>) {
  writeFiles(drive, files);
  expect((await api.post('/api/folders', { path: drive })).status).toBe(200);
  await api.post('/api/scan', {});
  await made.scans.wait();
}

const fingerprintOf = (name: string) =>
  db.prepare('SELECT reader_md5 FROM files WHERE name = ?').pluck().get(name) as string | null;

const connect = (password = PASSWORD) =>
  api.put('/api/settings/reader-devices', {
    server: 'https://sync.example.org',
    username: 'reader',
    password,
  });

describe('fingerprints in the scan', () => {
  it('fingerprints every ebook, including formats whose details aren’t read and damaged files', async () => {
    const epub = makeEpub({ title: 'The Lantern Orchard', creators: ['Invented Author'] });
    await scanLibrary({
      'The Lantern Orchard.epub': epub,
      'Quiet Harbour.mobi': 30_000,
      'Broken Clock.epub': 9_000, // not a real EPUB: its details can't be read
    });
    expect(fingerprintOf('The Lantern Orchard.epub')).toBe(
      readerMd5(path.join(drive, 'The Lantern Orchard.epub')),
    );
    expect(fingerprintOf('Quiet Harbour.mobi')).toBe(
      readerMd5(path.join(drive, 'Quiet Harbour.mobi')),
    );
    expect(fingerprintOf('Broken Clock.epub')).toBe(
      readerMd5(path.join(drive, 'Broken Clock.epub')),
    );
    // Nothing goes to the sync server during a scan.
    expect(calls).toHaveLength(0);
  });

  it('works out a fingerprint again when the file changes', async () => {
    await scanLibrary({ 'Quiet Harbour.mobi': 30_000 });
    const before = fingerprintOf('Quiet Harbour.mobi');
    fs.writeFileSync(path.join(drive, 'Quiet Harbour.mobi'), varied(31_000));
    await api.post('/api/scan', {});
    await made.scans.wait();
    const after = fingerprintOf('Quiet Harbour.mobi');
    expect(after).not.toBe(before);
    expect(after).toBe(readerMd5(path.join(drive, 'Quiet Harbour.mobi')));
  });
});

describe('Settings → Reading devices', () => {
  it('connects, downloads the list, and counts the books found in the library', async () => {
    await scanLibrary({
      'The Lantern Orchard.epub': makeEpub({ title: 'The Lantern Orchard' }),
      'Quiet Harbour.mobi': 30_000,
      'Salt Roads.epub': makeEpub({ title: 'Salt Roads' }),
    });
    server.items = [
      // Binary matching: the file's own fingerprint.
      book(fingerprintOf('The Lantern Orchard.epub')!),
      // A device set to filename matching.
      book(readerFilenameMd5('Quiet Harbour.mobi')),
      // A copy that differs from the drive's: same name, other bytes.
      book(md5('another copy'), { filename: 'Salt Roads.epub' }),
      // A library loan: not in the library.
      book(md5('loan'), { title: 'A Library Loan Story', filename: 'loan.epub' }),
    ];
    const res = await connect();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      connected: true,
      // The answer comes once the check is over: it mustn't still say "Checking now".
      checking: false,
      server: 'https://sync.example.org',
      username: 'reader',
      lastError: null,
      counts: {
        onServer: 4,
        inLibrary: 2,
        byFingerprint: 1,
        byFilename: 1,
        ambiguous: 0,
        notInLibrary: 2,
        sameNameDifferentFile: 1,
      },
      fingerprints: { done: 3, of: 3 },
    });
    // The two matched books were 30% in on a device: stage 2 moves them to Into it.
    expect(
      db.prepare("SELECT COUNT(*) FROM user_item WHERE progress = 'into_it'").pluck().get(),
    ).toBe(2);
    expect((await api.get('/api/reader-devices')).body.counts.onServer).toBe(4);
  });

  it('keeps the password nowhere and sends the server only GETs with its MD5 key', async () => {
    server.items = [book(md5('x'))];
    expect((await connect()).status).toBe(200);
    expect((await api.post('/api/reader-devices/check')).status).toBe(200);
    for (const { init, url } of calls) {
      expect(init.method).toBe('GET');
      expect(url).not.toContain(PASSWORD);
      expect(JSON.stringify(init.headers)).not.toContain(PASSWORD);
    }
    expect(
      db.prepare("SELECT value FROM secrets WHERE name = 'reader_sync_key'").pluck().get(),
    ).toBe(md5(PASSWORD));
    const everything = JSON.stringify(db.prepare('SELECT * FROM settings').all());
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain(md5(PASSWORD));
    const backup = JSON.stringify((await api.get('/api/backup')).body);
    expect(backup).not.toContain(md5(PASSWORD));
    expect(backup).not.toContain('reader_documents');
    const summary = JSON.stringify((await api.get('/api/reader-devices')).body);
    expect(summary).not.toContain(md5(PASSWORD));
  });

  it('refuses a login the server doesn’t accept, and saves nothing', async () => {
    server.loginOk = false;
    const res = await connect('wrong');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/didn’t accept that username and password/);
    expect((await api.get('/api/reader-devices')).body.connected).toBe(false);
    expect(db.prepare('SELECT COUNT(*) FROM secrets').pluck().get()).toBe(0);
  });

  it('refuses an address that would send the login unprotected', async () => {
    const res = await api.put('/api/settings/reader-devices', {
      server: 'http://sync.example.org',
      username: 'reader',
      password: PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('keeps the last list when a check fails, and says why', async () => {
    server.items = [book(md5('one')), book(md5('two'))];
    await connect();
    server.down = true;
    const res = await api.post('/api/reader-devices/check');
    expect(res.status).toBe(200);
    expect(res.body.lastError).toMatch(/503/);
    expect(res.body.counts.onServer).toBe(2);
    server.down = false;
    server.loginOk = false;
    const again = await api.post('/api/reader-devices/check');
    expect(again.body.lastError).toMatch(/no longer accepts the saved username and password/);
  });

  it('drops books the server no longer lists', async () => {
    server.items = [book(md5('one')), book(md5('two'))];
    await connect();
    server.items = [book(md5('two'))];
    const res = await api.post('/api/reader-devices/check');
    expect(res.body.counts.onServer).toBe(1);
    expect(res.body.checking).toBe(false);
  });

  it('forgets the login and the list on Turn off', async () => {
    server.items = [book(md5('one'))];
    await connect();
    const res = await api.delete('/api/settings/reader-devices');
    expect(res.body).toMatchObject({ connected: false, server: null, counts: { onServer: 0 } });
    expect(db.prepare('SELECT COUNT(*) FROM secrets').pluck().get()).toBe(0);
    expect((await api.post('/api/reader-devices/check')).status).toBe(400);
  });

  it('is due once a day, counted from the last attempt', async () => {
    expect(made.readers.isDue()).toBe(false); // not connected
    await connect();
    const now = Date.now();
    expect(made.readers.isDue(now)).toBe(false);
    expect(made.readers.isDue(now + 25 * 3_600_000)).toBe(true);
  });

  it('shows Diagnostics the server’s host and counts, never the username or titles', async () => {
    server.items = [book(md5('one'), { title: 'The Lantern Orchard' })];
    await connect();
    const d = (await api.get('/api/diagnostics')).body.readerDevices;
    expect(d).toMatchObject({
      connected: true,
      server: 'sync.example.org',
      counts: { onServer: 1 },
    });
    expect(d.shape).toMatchObject({ books: 1, withTitle: 1 });
    const text = JSON.stringify(d);
    expect(text).not.toContain('reader"');
    expect(text).not.toContain('Lantern');
  });
});

describe('the demo', () => {
  it('never connects to a sync server', async () => {
    const demoApp = createApp({
      db: await memoryDb(),
      platform: fakePlatformWithDrives({ drive }),
      port: PORT,
      dataDir: null,
      snapshotDir: null,
      demo: true,
      autoLookups: false,
      fetcher,
    });
    try {
      const res = await request(demoApp.app)
        .put('/api/settings/reader-devices')
        .set('Host', HOST)
        .send({ username: 'reader', password: PASSWORD });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    } finally {
      await demoApp.close();
    }
  });
});

// ---- Stage 2: progress moves forward from the devices --------------------------------------

const progressOf = (name: string) =>
  db
    .prepare(
      `SELECT u.progress, u.progress_at, u.started_on, u.started_precision FROM files f
         JOIN item_files x ON x.file_id = f.id LEFT JOIN user_item u ON u.item_id = x.item_id
        WHERE f.name = ?`,
    )
    .get(name) as {
    progress: string | null;
    progress_at: string | null;
    started_on: string | null;
    started_precision: string | null;
  };
const itemOf = (name: string) =>
  db
    .prepare('SELECT x.item_id FROM item_files x JOIN files f ON f.id = x.file_id WHERE f.name = ?')
    .pluck()
    .get(name) as string;
/** A Unix time some days ago. */
const daysAgo = (n: number) => Math.floor(Date.now() / 1000) - n * 86_400;

describe('stage 2: progress from reading devices', () => {
  async function libraryWithOneBook() {
    await scanLibrary({ 'The Lantern Orchard.epub': makeEpub({ title: 'The Lantern Orchard' }) });
    return fingerprintOf('The Lantern Orchard.epub')!;
  }

  it('moves a book forward, dated when the device saved it, with its start date', async () => {
    const doc = await libraryWithOneBook();
    const started = daysAgo(10);
    const readAt = daysAgo(1);
    server.items = [book(doc, { percentage: 0.52, timestamp: readAt })];
    server.starts = { [doc]: { started_at: started, start_manual: false } };
    await connect();
    const p = progressOf('The Lantern Orchard.epub');
    expect(p.progress).toBe('halfway');
    expect(p.progress_at).toBe(new Date(readAt * 1000).toISOString());
    // Worked out from the first sync: approximate, never today's date as a stand-in.
    expect(p.started_precision).toBe('approximate');
    expect(p.started_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const changes = (await api.get('/api/reader-devices/changes')).body.changes;
    expect(changes).toMatchObject([
      { title: 'The Lantern Orchard', from: 'not_started', to: 'halfway', canUndo: true },
    ]);
    // The book page says where the device was.
    const page = (await api.get(`/api/items/${itemOf('The Lantern Orchard.epub')}`)).body;
    expect(page.readerPosition).toMatchObject({ percentage: 0.52, device: 'CrossPoint' });
  });

  it('takes a start date typed on the server as exact, and leaves an unknown one unknown', async () => {
    await scanLibrary({
      'The Lantern Orchard.epub': makeEpub({ title: 'The Lantern Orchard' }),
      'Quiet Harbour.mobi': 30_000,
    });
    const typed = fingerprintOf('The Lantern Orchard.epub')!;
    const unknown = fingerprintOf('Quiet Harbour.mobi')!;
    server.items = [
      book(typed, { percentage: 0.2, timestamp: daysAgo(1) }),
      book(unknown, { percentage: 0.2, timestamp: daysAgo(1) }),
    ];
    server.starts = { [typed]: { started_at: daysAgo(5), start_manual: true } };
    await connect();
    expect(progressOf('The Lantern Orchard.epub').started_precision).toBe('exact');
    expect(progressOf('Quiet Harbour.mobi')).toMatchObject({
      progress: 'into_it',
      started_on: null,
    });
    // The server said nothing for it: it isn't asked again on every check.
    const asked = calls.filter((c) => c.url.includes('/stats/activity/')).length;
    await api.post('/api/reader-devices/check');
    expect(calls.filter((c) => c.url.includes('/stats/activity/')).length).toBe(asked);
  });

  it('never moves a book backward, nor out of Finished or Did not finish', async () => {
    const doc = await libraryWithOneBook();
    const id = itemOf('The Lantern Orchard.epub');
    for (const progress of ['nearly_done', 'finished', 'dnf']) {
      // The owner's edit, long before the device's position.
      expect((await api.patch(`/api/items/${id}`, { progress })).status).toBe(200);
      db.prepare('UPDATE user_item SET progress_at = ? WHERE item_id = ?').run(
        new Date(daysAgo(30) * 1000).toISOString(),
        id,
      );
      server.items = [book(doc, { percentage: 0.45, timestamp: daysAgo(1) })];
      await connect();
      expect(progressOf('The Lantern Orchard.epub').progress).toBe(progress);
    }
  });

  it('stops at Nearly done when a device says 99%: the owner confirms finishes', async () => {
    const doc = await libraryWithOneBook();
    server.items = [book(doc, { percentage: 0.99, status: 'finished', timestamp: daysAgo(1) })];
    await connect();
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('nearly_done');
  });

  it('leaves alone a book the owner set by hand after the device saved its place', async () => {
    const doc = await libraryWithOneBook();
    const id = itemOf('The Lantern Orchard.epub');
    server.items = [book(doc, { percentage: 0.6, timestamp: daysAgo(3) })];
    // Set by hand today, after the device's position of three days ago.
    expect((await api.patch(`/api/items/${id}`, { progress: 'sampled' })).status).toBe(200);
    await connect();
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('sampled');
    // Reading on: a newer position moves it again.
    server.items = [book(doc, { percentage: 0.6, timestamp: Math.floor(Date.now() / 1000) + 5 })];
    await api.post('/api/reader-devices/check');
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('halfway');
  });

  it('ignores positions under 1%, books only in the server’s history, and unknown times', async () => {
    const doc = await libraryWithOneBook();
    server.items = [book(doc, { percentage: 0.005, timestamp: daysAgo(1) })];
    await connect();
    expect(progressOf('The Lantern Orchard.epub').progress ?? 'not_started').toBe('not_started');
    server.items = [book(doc, { percentage: 0.5, timestamp: null })];
    await api.post('/api/reader-devices/check');
    expect(progressOf('The Lantern Orchard.epub').progress ?? 'not_started').toBe('not_started');
    server.items = [book(doc, { percentage: null, history_only: true })];
    await api.post('/api/reader-devices/check');
    expect(progressOf('The Lantern Orchard.epub').progress ?? 'not_started').toBe('not_started');
  });

  it('undoes a change, doesn’t make it again, but follows a position further on', async () => {
    const doc = await libraryWithOneBook();
    server.items = [book(doc, { percentage: 0.2, timestamp: daysAgo(2) })];
    await connect();
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('into_it');
    const [change] = (await api.get('/api/reader-devices/changes')).body.changes;
    const res = await api.post(`/api/reader-devices/changes/${change.id}/undo`);
    expect(res.status).toBe(200);
    expect(progressOf('The Lantern Orchard.epub')).toMatchObject({
      progress: 'not_started',
      started_on: null,
    });
    expect(res.body.changes[0]).toMatchObject({ undoneAt: expect.any(String), canUndo: false });
    await api.post('/api/reader-devices/check');
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('not_started');
    server.items = [book(doc, { percentage: 0.5, timestamp: daysAgo(1) })];
    await api.post('/api/reader-devices/check');
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('halfway');
  });

  it('won’t undo a change once the book has been edited since', async () => {
    const doc = await libraryWithOneBook();
    server.items = [book(doc, { percentage: 0.2, timestamp: daysAgo(2) })];
    await connect();
    const [change] = (await api.get('/api/reader-devices/changes')).body.changes;
    await api.patch(`/api/items/${itemOf('The Lantern Orchard.epub')}`, { rating: 8 });
    expect((await api.get('/api/reader-devices/changes')).body.changes[0].canUndo).toBe(false);
    const res = await api.post(`/api/reader-devices/changes/${change.id}/undo`);
    expect(res.status).toBe(409);
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('into_it');
  });

  it('applies after a scan finds a book the server already had', async () => {
    writeFiles(drive, { 'Quiet Harbour.mobi': 30_000 });
    const doc = readerMd5(path.join(drive, 'Quiet Harbour.mobi'));
    server.items = [book(doc, { percentage: 0.8, timestamp: daysAgo(1) })];
    await connect(); // nothing in the library yet
    expect(db.prepare('SELECT COUNT(*) FROM reader_applied').pluck().get()).toBe(0);
    expect((await api.post('/api/folders', { path: drive })).status).toBe(200);
    await api.post('/api/scan', {});
    await made.scans.wait();
    expect(progressOf('Quiet Harbour.mobi').progress).toBe('nearly_done');
    // Still only GETs, ever.
    for (const { init } of calls) expect(init.method).toBe('GET');
  });

  it('keeps the change log in backups, and Turn off keeps the progress it moved', async () => {
    const doc = await libraryWithOneBook();
    server.items = [book(doc, { percentage: 0.2, timestamp: daysAgo(2) })];
    await connect();
    const backup = (await api.get('/api/backup')).body;
    expect(backup.tables.reader_applied).toHaveLength(1);
    expect(backup.tables.reader_item_activity).toBeUndefined();
    await api.delete('/api/settings/reader-devices');
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('into_it');
  });
});

// ---- Stage 3: the "From your reader" page ------------------------------------------------------

const review = async () => (await api.get('/api/reader-devices/review')).body;
const waitingInMenu = async () => (await api.get('/api/state')).body.readerWaiting;

describe('stage 3: To confirm', () => {
  async function finishedOnDevice(over: Record<string, unknown> = {}) {
    await scanLibrary({ 'The Lantern Orchard.epub': makeEpub({ title: 'The Lantern Orchard' }) });
    const doc = fingerprintOf('The Lantern Orchard.epub')!;
    server.items = [book(doc, { percentage: 0.99, timestamp: daysAgo(1), ...over })];
    return doc;
  }

  it('waits for the owner, with the finish date from the server, and Undo takes it back', async () => {
    const doc = await finishedOnDevice();
    server.starts = {
      [doc]: { started_at: daysAgo(12), start_manual: false },
    };
    // finish_manual comes with the same answer
    (server.starts[doc] as Record<string, unknown>).finished_at = daysAgo(2);
    (server.starts[doc] as Record<string, unknown>).finish_manual = true;
    expect(await waitingInMenu()).toBeNull(); // not connected: no page in the menu
    await connect();
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('nearly_done');
    expect(await waitingInMenu()).toBe(1);
    const r = await review();
    expect(r.toConfirm).toMatchObject([
      {
        kind: 'finished',
        percentage: 0.99,
        finishedOn: { precision: 'exact' },
        markedOnServer: false,
      },
    ]);
    const itemId = r.toConfirm[0].itemId;
    expect(r.items[itemId]).toMatchObject({ title: 'The Lantern Orchard' });
    const finishedOn = r.toConfirm[0].finishedOn.value;

    // The preview changes nothing.
    const answers = [{ itemId, answer: 'finished', finishedOn, finishedPrecision: 'exact' }];
    const p = await api.post('/api/reader-devices/finishes', { answers });
    expect(p.body.preview).toMatchObject({ finished: 1, dnf: 0, notYet: 0 });
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('nearly_done');

    const done = await api.post('/api/reader-devices/finishes', { answers, preview: false });
    expect(done.status).toBe(200);
    expect(
      db.prepare('SELECT progress, finished_on, finished_precision FROM user_item').get(),
    ).toEqual({ progress: 'finished', finished_on: finishedOn, finished_precision: 'exact' });
    expect((await review()).toConfirm).toEqual([]);
    expect(await waitingInMenu()).toBe(0);
    // Later checks leave a finished book alone.
    await api.post('/api/reader-devices/check');
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('finished');

    const undo = await api.post(`/api/reader-devices/batches/${done.body.batchId}/undo`);
    expect(undo.body).toMatchObject({ undone: 1, kept: 0 });
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('nearly_done');
    expect((await review()).toConfirm).toHaveLength(1);
  });

  it('confirms many at once, and one bad answer changes none of them', async () => {
    await scanLibrary({
      'The Lantern Orchard.epub': makeEpub({ title: 'The Lantern Orchard' }),
      'Quiet Harbour.mobi': 30_000,
    });
    server.items = [
      book(fingerprintOf('The Lantern Orchard.epub')!, { percentage: 1, timestamp: daysAgo(1) }),
      book(fingerprintOf('Quiet Harbour.mobi')!, { percentage: 0.985, timestamp: daysAgo(3) }),
    ];
    await connect();
    const rows = (await review()).toConfirm as { itemId: string }[];
    expect(rows).toHaveLength(2);
    const bad = await api.post('/api/reader-devices/finishes', {
      preview: false,
      answers: rows.map((r, i) => ({
        itemId: r.itemId,
        answer: 'finished',
        finishedOn: i === 0 ? '2026-12-01' : '2999-01-01',
        finishedPrecision: 'exact',
      })),
    });
    expect(bad.status).toBe(400);
    expect(
      db.prepare("SELECT COUNT(*) FROM user_item WHERE progress = 'finished'").pluck().get(),
    ).toBe(0);
    const ok = await api.post('/api/reader-devices/finishes', {
      preview: false,
      answers: rows.map((r) => ({ itemId: r.itemId, answer: 'finished', finishedOn: null })),
    });
    expect(ok.status).toBe(200);
    // No date given: the date stays unknown, never today's as a stand-in.
    expect(
      db
        .prepare(
          "SELECT finished_on, finished_precision FROM user_item WHERE progress = 'finished'",
        )
        .all(),
    ).toEqual([
      { finished_on: null, finished_precision: 'unknown' },
      { finished_on: null, finished_precision: 'unknown' },
    ]);
  });

  it('hides a book answered Not yet until a device saves a newer position', async () => {
    const doc = await finishedOnDevice();
    await connect();
    const [row] = (await review()).toConfirm;
    await api.post('/api/reader-devices/finishes', {
      preview: false,
      answers: [{ itemId: row.itemId, answer: 'not_yet' }],
    });
    expect((await review()).toConfirm).toEqual([]);
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('nearly_done');
    await api.post('/api/reader-devices/check');
    expect((await review()).toConfirm).toEqual([]);
    server.items = [book(doc, { percentage: 1, timestamp: daysAgo(0) })];
    await api.post('/api/reader-devices/check');
    expect((await review()).toConfirm).toHaveLength(1);
  });

  it('offers Did not finish for a book given up on the server, with a reason', async () => {
    await finishedOnDevice({ percentage: 0.35, status: 'dnf' });
    await connect();
    const [row] = (await review()).toConfirm;
    expect(row).toMatchObject({ kind: 'dnf', markedOnServer: true, finishedOn: null });
    await api.post('/api/reader-devices/finishes', {
      preview: false,
      answers: [{ itemId: row.itemId, answer: 'dnf', dnfReason: 'not_now' }],
    });
    expect(db.prepare('SELECT progress, dnf_reason FROM user_item').get()).toEqual({
      progress: 'dnf',
      dnf_reason: 'not_now',
    });
  });

  it('counts a book marked finished on the server below 98%, and refuses stale answers', async () => {
    await finishedOnDevice({ percentage: 0.9, status: 'finished' });
    await connect();
    const [row] = (await review()).toConfirm;
    expect(row).toMatchObject({ kind: 'finished', markedOnServer: true });
    // Finished by hand on the book's page first: the page's answer is now stale.
    await api.patch(`/api/items/${row.itemId}`, { progress: 'finished' });
    const stale = await api.post('/api/reader-devices/finishes', {
      preview: false,
      answers: [{ itemId: row.itemId, answer: 'dnf' }],
    });
    expect(stale.status).toBe(409);
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('finished');
  });
});

describe('stage 3: Is this your book? and Not in your library', () => {
  async function libraryAndLoan() {
    await scanLibrary({
      'The Lantern Orchard.epub': makeEpub({
        title: 'The Lantern Orchard',
        creators: ['Ida Invented'],
      }),
    });
    server.items = [
      // The same book, but the device's copy isn't the drive's file.
      book('0123456789abcdef0123456789abcdef', {
        title: 'The Lantern Orchard',
        author: 'Ida Invented',
        filename: 'lantern-orchard-kobo.epub',
        percentage: 0.45,
        timestamp: daysAgo(1),
      }),
      // A library loan: not in the library at all.
      book('fedcba9876543210fedcba9876543210', {
        title: 'A Borrowed Atlas',
        author: 'Noor Pretend',
        percentage: 0.2,
        timestamp: daysAgo(2),
      }),
    ];
    await connect();
  }

  it('suggests a match by title and author, and Same book brings its progress', async () => {
    await libraryAndLoan();
    expect(progressOf('The Lantern Orchard.epub').progress ?? 'not_started').toBe('not_started');
    const r = await review();
    expect(r.toMatch).toHaveLength(1);
    expect(r.toMatch[0]).toMatchObject({
      book: { title: 'The Lantern Orchard', filename: 'lantern-orchard-kobo.epub' },
      why: 'title',
    });
    expect(r.items[r.toMatch[0].itemIds[0]]).toMatchObject({
      fileName: 'The Lantern Orchard.epub',
    });
    expect(r.notInLibrary.map((b: { title: string }) => b.title)).toEqual(['A Borrowed Atlas']);
    expect(await waitingInMenu()).toBe(1);

    const answers = [
      { document: r.toMatch[0].book.document, itemId: r.toMatch[0].itemIds[0], answer: 'same' },
    ];
    const preview = await api.post('/api/reader-devices/matches', { answers });
    expect(preview.body.preview).toMatchObject({ same: 1, notThis: 0 });
    expect(db.prepare('SELECT COUNT(*) FROM reader_matches').pluck().get()).toBe(0);
    const done = await api.post('/api/reader-devices/matches', { answers, preview: false });
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('halfway');
    expect((await api.get('/api/reader-devices')).body.counts).toMatchObject({
      inLibrary: 1,
      byOwner: 1,
      notInLibrary: 1,
    });
    expect((await review()).toMatch).toEqual([]);

    // Undo takes back the answer and the progress it brought.
    await api.post(`/api/reader-devices/batches/${done.body.batchId}/undo`);
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('not_started');
    expect((await review()).toMatch).toHaveLength(1);
  });

  it('remembers Not this book, and never adds a server book to the library', async () => {
    await libraryAndLoan();
    const items = db.prepare('SELECT COUNT(*) FROM items').pluck().get();
    const [m] = (await review()).toMatch;
    await api.post('/api/reader-devices/matches', {
      preview: false,
      answers: [{ document: m.book.document, itemId: m.itemIds[0], answer: 'not_this' }],
    });
    await api.post('/api/reader-devices/check');
    const r = await review();
    expect(r.toMatch).toEqual([]);
    expect(r.notInLibrary).toHaveLength(2);
    expect(db.prepare('SELECT COUNT(*) FROM items').pluck().get()).toBe(items);
    expect(progressOf('The Lantern Orchard.epub').progress ?? 'not_started').toBe('not_started');
  });

  it('attaches a book from Not in your library to the library book the owner picks', async () => {
    await libraryAndLoan();
    const itemId = itemOf('The Lantern Orchard.epub');
    const res = await api.post('/api/reader-devices/matches', {
      preview: false,
      answers: [{ document: 'fedcba9876543210fedcba9876543210', itemId, answer: 'same' }],
    });
    expect(res.status).toBe(200);
    expect(progressOf('The Lantern Orchard.epub').progress).toBe('into_it');
    // A second "same" for a book already matched is refused.
    const again = await api.post('/api/reader-devices/matches', {
      preview: false,
      answers: [{ document: 'fedcba9876543210fedcba9876543210', itemId, answer: 'same' }],
    });
    expect(again.status).toBe(409);
    const backup = (await api.get('/api/backup')).body;
    expect(backup.tables.reader_matches).toHaveLength(1);
  });

  it('keeps an owner’s match after the library book is merged into another', async () => {
    await scanLibrary({
      'The Lantern Orchard.epub': makeEpub({ title: 'The Lantern Orchard' }),
      'Quiet Harbour.mobi': 30_000,
    });
    server.items = [
      book('fedcba9876543210fedcba9876543210', { percentage: 0.5, timestamp: daysAgo(1) }),
    ];
    await connect();
    const lantern = itemOf('The Lantern Orchard.epub');
    const harbour = itemOf('Quiet Harbour.mobi');
    await api.post('/api/reader-devices/matches', {
      preview: false,
      answers: [{ document: 'fedcba9876543210fedcba9876543210', itemId: harbour, answer: 'same' }],
    });
    const merged = await api.post('/api/merge', { keepId: lantern, otherId: harbour, choices: {} });
    expect(merged.status).toBe(200);
    expect((await api.get('/api/reader-devices')).body.counts.byOwner).toBe(1);
    expect((await review()).notInLibrary).toEqual([]);
  });
});
