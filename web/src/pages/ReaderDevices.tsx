import { useCallback, useEffect, useState } from 'react';
import type { ReaderSummary } from '../../../server/src/lib/readerDevices.ts';
import { api, formatDate } from '../api.ts';
import { Notice } from '../components.tsx';

/**
 * Settings → Reading devices (docs/plans/reading-device-sync.md, stage 1): connect to the sync
 * server the owner's e-reader and reading apps use, and see how many of its books are in the
 * library. Nothing changes in the library yet.
 */
export function ReaderDevicesSection() {
  const [s, setS] = useState<ReaderSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const load = useCallback(async () => {
    try {
      setS(await api.get<ReaderSummary>('/api/reader-devices'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<ReaderSummary>, done: string) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const next = await fn();
      setS(next);
      setMessage(next.lastError ? null : done);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
      setConfirmOff(false);
    }
  };

  return (
    <section aria-labelledby="reader-devices-h" className="section">
      <h2 id="reader-devices-h">Reading devices</h2>
      <p className="hint">
        Your e-reader and reading apps (KOReader, CrossPoint, Readest) keep your place on a sync
        server. whatBooksNext can read it to see what you’re reading. It only reads: it never
        changes anything on the server or on your devices.
      </p>
      {s?.demo && <p className="small muted">The demo never goes online.</p>}
      {s && !s.demo && (
        <div className="card reader-devices">
          {s.connected ? (
            <Connected
              s={s}
              busy={busy}
              confirmOff={confirmOff}
              onCheck={() =>
                void act(() => api.post<ReaderSummary>('/api/reader-devices/check'), 'Checked.')
              }
              onOff={() =>
                confirmOff
                  ? void act(
                      () => api.delete<ReaderSummary>('/api/settings/reader-devices'),
                      'Turned off. Your own records are unchanged.',
                    )
                  : setConfirmOff(true)
              }
              onCancelOff={() => setConfirmOff(false)}
            />
          ) : (
            <p className="small">Not connected.</p>
          )}
          <LoginForm
            s={s}
            busy={busy}
            onSave={(body) =>
              act(
                () => api.put<ReaderSummary>('/api/settings/reader-devices', body),
                'Connected, and the server’s list is downloaded.',
              )
            }
          />
        </div>
      )}
      <div className="live" aria-live="polite">
        {message && <span className="saved">✓ {message}</span>}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
    </section>
  );
}

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

function Connected({
  s,
  busy,
  confirmOff,
  onCheck,
  onOff,
  onCancelOff,
}: {
  s: ReaderSummary;
  busy: boolean;
  confirmOff: boolean;
  onCheck: () => void;
  onOff: () => void;
  onCancelOff: () => void;
}) {
  const c = s.counts;
  const host = s.server ? new URL(s.server).host : '';
  return (
    <>
      <p>
        Connected to <strong>{host}</strong> as <strong>{s.username}</strong>.
      </p>
      {s.lastError && (
        <Notice kind="error">
          The last check didn’t work: {s.lastError}{' '}
          {s.lastOkAt ? 'The numbers below are from the last check that did.' : ''}
        </Notice>
      )}
      {s.lastOkAt && (
        <ul className="reader-counts">
          <li>{plural(c.onServer, 'book on your sync server', 'books on your sync server')}</li>
          <li>
            <strong>{c.inLibrary.toLocaleString()} found in your library</strong>
            {c.byFilename > 0 &&
              ` (${c.byFingerprint.toLocaleString()} by the file itself, ${c.byFilename.toLocaleString()} by its file name)`}
          </li>
          <li>
            {c.notInLibrary.toLocaleString()} not in your library: books you don’t have on your
            drive, such as library loans. They stay out of your library.
          </li>
          {c.sameNameDifferentFile > 0 && (
            <li>
              {plural(c.sameNameDifferentFile, 'of those has', 'of those have')} the same file name
              as a book on your drive, but a different file: most likely the copy was changed on its
              way to the device (by Calibre, for example).
            </li>
          )}
          {c.ambiguous > 0 && (
            <li>
              {plural(c.ambiguous, 'book matches', 'books match')} files in more than one of your
              books, so it isn’t counted as either.
            </li>
          )}
        </ul>
      )}
      {s.fingerprints.done < s.fingerprints.of && (
        <p className="small">
          Your books checked so far: {s.fingerprints.done.toLocaleString()} of{' '}
          {s.fingerprints.of.toLocaleString()}. Run a scan with your drive plugged in to finish:
          books are recognised by their files.
        </p>
      )}
      <p className="small muted">
        {s.checking
          ? 'Checking now…'
          : s.lastCheckAt
            ? `Last checked ${formatDate(s.lastCheckAt)}. Checked again once a day while the app is open.`
            : 'Not checked yet.'}{' '}
        For now this only counts: your progress in whatBooksNext isn’t changed.
      </p>
      <div className="row-actions wrap">
        <button type="button" disabled={busy || s.checking} onClick={onCheck}>
          {busy || s.checking ? 'Checking…' : 'Check now'}
        </button>
        <button type="button" className="secondary danger" disabled={busy} onClick={onOff}>
          {confirmOff ? 'Yes, turn off' : 'Turn off'}
        </button>
        {confirmOff && (
          <>
            <button type="button" className="secondary" onClick={onCancelOff}>
              Cancel
            </button>
            <span className="small">
              Forgets the login and the server’s list. Nothing of yours is removed.
            </span>
          </>
        )}
      </div>
    </>
  );
}

function LoginForm({
  s,
  busy,
  onSave,
}: {
  s: ReaderSummary;
  busy: boolean;
  onSave: (body: { server: string; username: string; password: string }) => Promise<boolean>;
}) {
  const [server, setServer] = useState(s.server ?? s.defaultServer);
  const [username, setUsername] = useState(s.username ?? '');
  const [password, setPassword] = useState('');
  const form = (
    <form
      className="stack-form"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave({ server, username, password }).then((ok) => {
          if (ok) setPassword('');
        });
      }}
    >
      <p className="small">
        Use the same details as your reader’s KOReader Sync settings (on CrossPoint: Settings →
        System → KOReader Sync).
      </p>
      <label htmlFor="rd-server">Server address</label>
      <input
        id="rd-server"
        type="url"
        autoComplete="off"
        spellCheck={false}
        value={server}
        onChange={(e) => setServer(e.target.value)}
      />
      <label htmlFor="rd-user">Username</label>
      <input
        id="rd-user"
        autoComplete="off"
        spellCheck={false}
        value={username}
        onChange={(e) => setUsername(e.target.value)}
      />
      <label htmlFor="rd-password">Password</label>
      <input
        id="rd-password"
        type="password"
        autoComplete="off"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <p className="small muted">
        The password itself isn’t kept. Only the key your reader sends in its place is stored, on
        this PC, and never in backups.
      </p>
      <div className="row-actions">
        <button type="submit" disabled={busy || !username.trim() || !password}>
          {busy ? 'Checking…' : 'Test and save'}
        </button>
      </div>
    </form>
  );
  return s.connected ? (
    <details>
      <summary>Change the server or login</summary>
      {form}
    </details>
  ) : (
    form
  );
}
