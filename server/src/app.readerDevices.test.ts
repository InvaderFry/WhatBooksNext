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
let server: { items: Record<string, unknown>[]; loginOk: boolean; down: boolean };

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
  return json({ error: 'Not found' }, 404);
};

const api = {
  get: (url: string) => request(made.app).get(url).set('Host', HOST),
  post: (url: string, body: object = {}) =>
    request(made.app).post(url).set('Host', HOST).send(body),
  put: (url: string, body: object) => request(made.app).put(url).set('Host', HOST).send(body),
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
    // Stage 1 changes nothing of the owner's.
    expect(
      db.prepare("SELECT COUNT(*) FROM user_item WHERE progress != 'not_started'").pluck().get(),
    ).toBe(0);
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
