// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReaderSummary } from '../../../server/src/lib/readerDevices.ts';
import type { ReaderChange } from '../../../server/src/lib/readerApply.ts';
import { ReaderDevicesSection } from './ReaderDevices.tsx';

/** Settings → Reading devices against a pretend server (reading devices plan, stage 1). */

const blank: ReaderSummary = {
  connected: false,
  server: null,
  username: null,
  defaultServer: 'https://sync.crosspointreader.com',
  demo: false,
  lastCheckAt: null,
  lastOkAt: null,
  lastError: null,
  checking: false,
  counts: {
    onServer: 0,
    inLibrary: 0,
    byFingerprint: 0,
    byFilename: 0,
    byOwner: 0,
    ambiguous: 0,
    notInLibrary: 0,
    sameNameDifferentFile: 0,
  },
  fingerprints: { done: 40, of: 40 },
  waiting: { toConfirm: 0, toMatch: 0 },
};

const connected: ReaderSummary = {
  ...blank,
  connected: true,
  server: 'https://sync.crosspointreader.com',
  username: 'reader',
  lastCheckAt: '2026-12-04T10:00:00.000Z',
  lastOkAt: '2026-12-04T10:00:00.000Z',
  counts: {
    onServer: 12,
    inLibrary: 9,
    byFingerprint: 9,
    byFilename: 0,
    byOwner: 0,
    ambiguous: 0,
    notInLibrary: 3,
    sameNameDifferentFile: 1,
  },
};

let state: ReaderSummary;
let sent: { method: string; url: string; body: unknown }[];
let changes: ReaderChange[];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  state = blank;
  sent = [];
  changes = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === '/api/settings/reader-devices' && method === 'PUT') {
      const b = JSON.parse(String(init!.body)) as { password: string };
      if (b.password !== 'right') return json(400, { error: 'The server didn’t accept that.' });
      state = connected;
    }
    if (url === '/api/settings/reader-devices' && method === 'DELETE') state = blank;
    if (url === '/api/reader-devices/changes') return json(200, { changes });
    if (url.endsWith('/undo') && method === 'POST') {
      changes = changes.map((c) => ({
        ...c,
        undoneAt: '2026-12-04T11:00:00.000Z',
        canUndo: false,
      }));
      return json(200, { changes });
    }
    return json(200, state);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings → Reading devices', () => {
  it('connects with the details typed, then shows how many books it found', async () => {
    render(<ReaderDevicesSection />);
    const address = await screen.findByLabelText('Server address');
    expect((address as HTMLInputElement).value).toBe('https://sync.crosspointreader.com');
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'reader' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
    expect(await screen.findByText('The server didn’t accept that.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
    expect(await screen.findByText('9 found in your library')).toBeTruthy();
    expect(screen.getByText(/12 books on your sync server/)).toBeTruthy();
    expect(screen.getByText(/3 not in your library/)).toBeTruthy();
    expect(screen.getByText(/1 of those has the same file name/)).toBeTruthy();
    expect(sent.find((r) => r.method === 'PUT')?.body).toMatchObject({
      server: 'https://sync.crosspointreader.com',
      username: 'reader',
    });
  });

  it('asks before turning off, then forgets the connection', async () => {
    state = connected;
    render(<ReaderDevicesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    expect(sent.some((r) => r.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, turn off' }));
    await waitFor(() => expect(screen.getByText('Not connected.')).toBeTruthy());
    expect(sent.some((r) => r.method === 'DELETE')).toBe(true);
  });

  it('says plainly when the last check failed', async () => {
    state = { ...connected, lastError: 'The source answered 503.' };
    render(<ReaderDevicesSection />);
    expect(
      await screen.findByText(/The last check didn’t work: The source answered 503/),
    ).toBeTruthy();
  });

  it('lists what moved forward on its own, and undoes one', async () => {
    state = connected;
    changes = [
      {
        id: 'c1',
        itemId: 'i1',
        title: 'The Lantern Orchard',
        kind: 'progress',
        from: 'not_started',
        to: 'halfway',
        device: 'CrossPoint',
        percentage: 0.52,
        readAt: 1796313600,
        appliedAt: '2026-12-04T10:00:00.000Z',
        undoneAt: null,
        canUndo: true,
      },
    ];
    render(<ReaderDevicesSection />);
    expect(await screen.findByText('The Lantern Orchard')).toBeTruthy();
    expect(screen.getByText(/CrossPoint, 52%/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undone.')).toBeTruthy();
    expect(sent.some((r) => r.method === 'POST' && r.url.endsWith('/c1/undo'))).toBe(true);
  });
});
