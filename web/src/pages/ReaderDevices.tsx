import { useCallback, useEffect, useState } from 'react';
import type { ReaderChange } from '../../../server/src/lib/readerApply.ts';
import type { ReaderSummary } from '../../../server/src/lib/readerDevices.ts';
import { api, formatDate, PROGRESS_LABELS, type Progress } from '../api.ts';
import { Notice } from '../components.tsx';
import { hrefFor, onLinkClick } from '../url.ts';

/**
 * Settings → Reading devices (docs/plans/reading-device-sync.md): connect to the sync server the
 * owner's e-reader and reading apps use, see how many of its books are in the library (stage 1),
 * and what the app moved forward from them, with Undo (stage 2).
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
          {s.connected && <RecentChanges reloadKey={s.lastCheckAt} />}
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
            {(c.byFilename > 0 || c.byOwner > 0) &&
              ` (${[
                `${c.byFingerprint.toLocaleString()} by the file itself`,
                c.byFilename > 0 ? `${c.byFilename.toLocaleString()} by its file name` : null,
                c.byOwner > 0 ? `${c.byOwner.toLocaleString()} you matched` : null,
              ]
                .filter(Boolean)
                .join(', ')})`}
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
            ? `Last checked ${formatDate(s.lastCheckAt)}. Checked every 15 minutes while the app is open.`
            : 'Not checked yet.'}{' '}
        A book moves forward on its own when a device is further on. It never moves back, and a
        finished book waits for you.
      </p>
      <p>
        <a href={hrefFor({ view: 'reader' })} onClick={onLinkClick({ view: 'reader' })}>
          From your reader
        </a>
        {s.waiting.toConfirm + s.waiting.toMatch > 0
          ? `: ${[
              s.waiting.toConfirm > 0
                ? plural(s.waiting.toConfirm, 'finish', 'finishes') + ' to confirm'
                : null,
              s.waiting.toMatch > 0
                ? plural(s.waiting.toMatch, 'book', 'books') + ' to match'
                : null,
            ]
              .filter(Boolean)
              .join(', ')}.`
          : ': nothing waiting.'}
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

const label = (p: string) => PROGRESS_LABELS[p as Progress] ?? p;

/** What the app moved forward on its own in the last 30 days, with Undo (stage 2). */
function RecentChanges({ reloadKey }: { reloadKey: string | null }) {
  const [changes, setChanges] = useState<ReaderChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<{ changes: ReaderChange[] }>('/api/reader-devices/changes')
      .then((r) => setChanges(r.changes))
      .catch((e: Error) => setError(e.message));
  }, [reloadKey]);
  const undo = async (id: string) => {
    setError(null);
    try {
      const r = await api.post<{ changes: ReaderChange[] }>(
        `/api/reader-devices/changes/${encodeURIComponent(id)}/undo`,
      );
      setChanges(r.changes);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!changes) return null;
  return (
    <div className="reader-changes">
      <h3>Moved forward from your devices</h3>
      <ChangesList changes={changes} onUndo={(id) => void undo(id)} />
      {error && <Notice kind="error">{error}</Notice>}
    </div>
  );
}

/** The changes from the devices, newest first, each with Undo while it still applies. */
export function ChangesList({
  changes,
  onUndo,
}: {
  changes: ReaderChange[];
  onUndo: (id: string) => void;
}) {
  if (changes.length === 0) return <p className="small muted">Nothing in the last 30 days.</p>;
  return (
    <ul className="plain-list reader-change-list">
      {changes.map((c) => (
        <li key={c.id}>
          <a
            href={hrefFor({ view: 'item', id: c.itemId })}
            onClick={onLinkClick({ view: 'item', id: c.itemId })}
          >
            {c.title}
          </a>
          : {label(c.from)} → {label(c.to)}
          <span className="small muted">
            {' '}
            ({c.kind === 'progress' ? (c.device ?? 'a device') : 'you confirmed'}
            {c.kind === 'progress' && c.percentage !== null
              ? `, ${Math.floor(c.percentage * 100)}%`
              : ''}
            {c.kind === 'progress' && c.readAt !== null
              ? `, ${formatDate(new Date(c.readAt * 1000).toISOString())}`
              : ''}
            {c.kind !== 'progress' ? `, ${formatDate(c.appliedAt)}` : ''})
          </span>{' '}
          {c.undoneAt ? (
            <span className="small muted">Undone.</span>
          ) : c.canUndo ? (
            <button type="button" className="link-button" onClick={() => onUndo(c.id)}>
              Undo
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
