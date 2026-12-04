// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FromYourReader } from './FromYourReader.tsx';

/** The "From your reader" page against a pretend server (reading devices plan, stage 3). */

const summary = {
  connected: true,
  server: 'https://sync.crosspointreader.com',
  username: 'reader',
  defaultServer: 'https://sync.crosspointreader.com',
  demo: false,
  lastCheckAt: '2026-12-04T10:00:00.000Z',
  lastOkAt: '2026-12-04T10:00:00.000Z',
  lastError: null,
  checking: false,
  counts: {
    onServer: 5,
    inLibrary: 3,
    byFingerprint: 3,
    byFilename: 0,
    byOwner: 0,
    ambiguous: 0,
    notInLibrary: 2,
    sameNameDifferentFile: 0,
  },
  fingerprints: { done: 10, of: 10 },
  waiting: { toConfirm: 2, toMatch: 1 },
};

const libraryBook = (id: string, title: string) => ({
  id,
  title,
  creators: [{ name: 'Ida Invented' }],
  kind: 'fiction',
  coverFileId: null,
  coverItemId: null,
  progress: 'nearly_done',
  fileName: `${title}.epub`,
});

const finishRow = (itemId: string, percentage: number, finishedOn: string) => ({
  itemId,
  kind: 'finished',
  percentage,
  device: 'CrossPoint',
  readAt: 1796313600,
  markedOnServer: false,
  finishedOn: { value: finishedOn, precision: 'approximate' },
  startedOn: null,
});

let review: Record<string, unknown>;
let sent: { method: string; url: string; body: Record<string, unknown> | null }[];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  window.history.replaceState(null, '', '/?view=reader');
  sent = [];
  review = {
    summary,
    toConfirm: [finishRow('i1', 1, '2026-12-01'), finishRow('i2', 0.985, '2026-11-28')],
    toMatch: [
      {
        book: {
          document: 'd3',
          title: 'Quiet Harbour',
          author: 'Ida Invented',
          filename: 'quiet-harbour-kobo.epub',
          percentage: 0.3,
          device: 'Readest',
          readAt: 1796313600,
        },
        itemIds: ['i3'],
        why: 'title',
      },
    ],
    notInLibrary: [
      {
        document: 'd4',
        title: 'A Borrowed Atlas',
        author: 'Noor Pretend',
        filename: null,
        percentage: 0.2,
        device: 'CrossPoint',
        readAt: 1796313600,
      },
    ],
    items: {
      i1: libraryBook('i1', 'The Lantern Orchard'),
      i2: libraryBook('i2', 'A Map of Small Rivers'),
      i3: libraryBook('i3', 'Quiet Harbour'),
    },
    changes: [],
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    sent.push({ method, url, body });
    if (url === '/api/reader-devices/review') return json(200, review);
    if (url === '/api/reader-devices/finishes' || url === '/api/reader-devices/matches') {
      if (body?.preview === false) review = { ...review, toConfirm: [], toMatch: [] };
      return json(200, { preview: {}, batchId: 'b1' });
    }
    if (url.endsWith('/undo')) return json(200, { undone: 2, kept: 0, answers: 0 });
    return json(404, { error: 'Not found' });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('From your reader', () => {
  it('marks the selected books finished after a preview, with their dates, and offers Undo', async () => {
    render(<FromYourReader />);
    expect(await screen.findByText('The Lantern Orchard')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Select all'));
    fireEvent.click(screen.getByRole('button', { name: 'Mark 2 selected as finished…' }));
    expect(screen.getByText('2 books will be marked Finished')).toBeTruthy();
    expect(sent.some((r) => r.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Mark them finished' }));
    expect(await screen.findByText('Marked 2 books as finished.')).toBeTruthy();
    const post = sent.find((r) => r.url === '/api/reader-devices/finishes')!;
    expect(post.body).toEqual({
      preview: false,
      answers: [
        {
          itemId: 'i1',
          answer: 'finished',
          finishedOn: '2026-12-01',
          finishedPrecision: 'approximate',
        },
        {
          itemId: 'i2',
          answer: 'finished',
          finishedOn: '2026-11-28',
          finishedPrecision: 'approximate',
        },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(sent.some((r) => r.url === '/api/reader-devices/batches/b1/undo')).toBe(true),
    );
  });

  it('sends a date the owner changed as exact', async () => {
    render(<FromYourReader />);
    const date = await screen.findByLabelText('Finished on (about)', {
      selector: '#fin-i1',
    });
    fireEvent.change(date, { target: { value: '2026-11-30' } });
    const row = date.closest('li')!;
    fireEvent.click([...row.querySelectorAll('button')].find((b) => b.textContent === 'Finished')!);
    await waitFor(() =>
      expect(sent.find((r) => r.url === '/api/reader-devices/finishes')?.body).toMatchObject({
        answers: [{ itemId: 'i1', finishedOn: '2026-11-30', finishedPrecision: 'exact' }],
      }),
    );
  });

  it('answers Is this your book? and lists the books not in the library', async () => {
    window.history.replaceState(null, '', '/?view=reader&tab=match');
    render(<FromYourReader />);
    expect(await screen.findByText('quiet-harbour-kobo.epub')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Same book' }));
    await waitFor(() =>
      expect(sent.find((r) => r.url === '/api/reader-devices/matches')?.body).toEqual({
        preview: false,
        answers: [{ document: 'd3', itemId: 'i3', answer: 'same' }],
      }),
    );

    cleanup();
    window.history.replaceState(null, '', '/?view=reader&tab=not-owned');
    render(<FromYourReader />);
    expect(await screen.findByText('A Borrowed Atlas')).toBeTruthy();
    expect(
      screen.getByText(/They stay out of your library, Stats and recommendations/),
    ).toBeTruthy();
  });

  it('points to Settings when no sync server is connected', async () => {
    review = { ...review, summary: { ...summary, connected: false } };
    render(<FromYourReader />);
    expect(await screen.findByText(/Connect one in Settings/)).toBeTruthy();
  });
});
