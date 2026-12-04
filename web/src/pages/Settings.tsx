import { useCallback, useEffect, useId, useState } from 'react';
import { api, daysAgo, formatBytes, formatDate, type Folder, type ScanStatus } from '../api.ts';
import { LoadError, Notice, useNarrow } from '../components.tsx';
import { HistoryImport } from './HistoryImport.tsx';
import { CalibreImport } from './CalibreImport.tsx';
import { CsvImport, StorePurchaseImport } from './StoreBooks.tsx';
import { OnlineSettings } from './OnlineSettings.tsx';
import { ReaderDevicesSection } from './ReaderDevices.tsx';
import { TopicsSection } from './Tune.tsx';
import { hrefFor, onLinkClick } from '../url.ts';

export function Settings({
  dataVersion,
  scan,
  onScanStarted,
  onLibraryChanged,
}: {
  /** Bumped when the library changes; reloads folders without remounting (keeps messages). */
  dataVersion: number;
  scan: ScanStatus | null;
  onScanStarted: () => void;
  onLibraryChanged: () => void;
}) {
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setFolders(await api.get<Folder[]>('/api/folders'));
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, dataVersion]);

  const running = scan?.status === 'running';
  const startScan = async (folderIds?: string[]) => {
    setError(null);
    try {
      await api.post('/api/scan', folderIds ? { folderIds } : {});
      onScanStarted();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <h1>Settings</h1>
      </div>
      <nav aria-label="On this page" className="toc">
        <ul>
          {TOC.map(([id, label]) => (
            <li key={id}>
              <a href={`#${id}`}>{label}</a>
            </li>
          ))}
          <li>
            <a
              href={hrefFor({ view: 'diagnostics' })}
              onClick={onLinkClick({ view: 'diagnostics' })}
            >
              Diagnostics
            </a>
          </li>
        </ul>
      </nav>
      {error && <Notice kind="error">{error}</Notice>}
      {loadError && <LoadError message={loadError} onRetry={() => void load()} />}

      <section aria-labelledby="folders-h" className="section">
        <div className="section-head">
          <h2 id="folders-h">Library folders</h2>
          <button
            type="button"
            disabled={running || !folders?.length}
            onClick={() => void startScan()}
          >
            {running ? 'Scanning…' : 'Scan now'}
          </button>
        </div>
        <p className="hint">
          Scans only list your files — names, sizes, dates — and never change, move or download
          them. Scans run when you press the button; nothing runs on a schedule.
        </p>
        {folders?.length === 0 && <Notice>No folders yet. Add one below.</Notice>}
        <ul className="folder-list">
          {folders?.map((f) => (
            <FolderRow
              key={f.id}
              folder={f}
              running={running}
              onScan={() => void startScan([f.id])}
              onChanged={async () => {
                await load();
                onLibraryChanged();
              }}
            />
          ))}
        </ul>
        <AddFolderForm onAdded={load} />
        <AddAudiobookFolderForm onAdded={load} />
        {scan && scan.status !== 'running' && <LastScan scan={scan} />}
      </section>

      <OnlineSettings />
      <ReaderDevicesSection />
      <CsvImport />
      <StorePurchaseImport onChanged={onLibraryChanged} />
      <CalibreImport />
      <HistoryImport onChanged={onLibraryChanged} />
      <section aria-labelledby="picks-h" className="section">
        <h2 id="picks-h">Recommendations</h2>
        <p>
          <a href={hrefFor({ view: 'tune' })} onClick={onLinkClick({ view: 'tune' })}>
            Tune
          </a>{' '}
          — how much rating, time, taste, progress, Want and recently added count; taste learning
          strength; and what taste has learned.
        </p>
      </section>
      <TopicsSection />
      <BackupSection onRestored={onLibraryChanged} />
      <ExportSection />
    </div>
  );
}

/** Settings is long: links to its sections, in page order. */
const TOC: [string, string][] = [
  ['folders-h', 'Folders'],
  ['online-settings-h', 'Online lookups'],
  ['reader-devices-h', 'Reading devices'],
  ['csv-h', 'Store books'],
  ['calibre-h', 'Calibre'],
  ['history-import-h', 'Reading history'],
  ['picks-h', 'Recommendations'],
  ['topics-h', 'Topics'],
  ['backup-h', 'Backup'],
  ['export-h', 'Export and snapshots'],
];

interface FullSnapshot {
  name: string;
  path: string;
  createdAt: string;
  covers: number;
  bytes: number;
}

/** CSV export for spreadsheets and full local snapshots (PLAN.md §16). */
function ExportSection() {
  const [list, setList] = useState<{ available: boolean; snapshots: FullSnapshot[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const load = useCallback(async () => setList(await api.get('/api/snapshots/full')), []);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section aria-labelledby="export-h" className="section">
      <h2 id="export-h">Export and snapshots</h2>
      <h3>A spreadsheet of your library</h3>
      <p className="hint">
        One row per book: title, author, kind, your progress, dates, rating, notes and takeaways,
        series, where it is, and what was found online. For Excel or Google Sheets — it isn’t a
        backup, and can’t be restored.
      </p>
      <a className="button secondary" href="/api/export/csv" download>
        Download as CSV
      </a>

      <h3>Full snapshot</h3>
      <p className="hint">
        A complete copy of the app’s data — everything in a backup, plus the cover images and the
        details found online — saved in a new folder inside the app’s <code>data</code> folder. API
        keys are left out. The newest 3 are kept. Each one has a <code>README.txt</code> that says
        how to go back to it.
      </p>
      {list?.available === false ? (
        <p className="muted">Not available here: this app has no data folder.</p>
      ) : (
        <>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              setDone(null);
              try {
                const r = await api.post<{ snapshot: FullSnapshot }>('/api/snapshots/full');
                setDone(`Saved in ${r.snapshot.path}`);
                await load();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Saving…' : 'Take a full snapshot'}
          </button>
          {error && <Notice kind="error">{error}</Notice>}
          {done && <Notice kind="success">{done}</Notice>}
          {list && list.snapshots.length > 0 && (
            <ul className="snapshot-list">
              {list.snapshots.map((x) => (
                <li key={x.name}>
                  {formatDate(x.createdAt)} — {x.covers.toLocaleString()} covers,{' '}
                  {formatBytes(x.bytes)}
                  <div className="muted small folder-path">{x.path}</div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

const STORAGE_LABEL: Record<string, string> = {
  external: 'External drive',
  local: 'This PC',
  cloud: 'Cloud folder',
};

function FolderRow({
  folder: f,
  running,
  onScan,
  onChanged,
}: {
  folder: Folder;
  running: boolean;
  onScan: () => void;
  onChanged: () => Promise<void>;
}) {
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const days = daysAgo(f.lastCompleteScanAt);
  const order = ['present', 'placeholder', 'unknown', 'missing'];
  const counts = Object.entries(f.files)
    .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(
      ([k, n]) =>
        `${n.toLocaleString()} ${k === 'present' ? 'here' : k === 'placeholder' ? 'online only' : k}`,
    )
    .join(' · ');
  const id = useId();
  return (
    <li className="folder-row card">
      <div className="folder-main">
        <div className="folder-path">{f.displayPath}</div>
        <div className="small">
          {STORAGE_LABEL[f.storageKind]}
          {f.volumeLabel ? ` “${f.volumeLabel}”` : ''}
          {f.lastLetter ? ` · last seen as ${f.lastLetter}:` : ''} ·{' '}
          {f.reachable ? (
            <span className="ok">✓ Connected</span>
          ) : (
            <span className="warn">⏏ Not connected — skipped by scans, nothing is removed</span>
          )}
        </div>
        <div className="small">
          Last complete scan:{' '}
          {f.lastCompleteScanAt
            ? `${formatDate(f.lastCompleteScanAt)} (${days === 0 ? 'today' : `${days} days ago`})`
            : 'never'}
          {counts && ` · Book files: ${counts}`}
          {f.staleFiles > 0 && ` · ${f.staleFiles} not re-checked last time`}
        </div>
        {f.scanOverdue && f.lastCompleteScanAt && (
          <div className="small warn">
            Over 30 days since a complete scan.{' '}
            {f.storageKind === 'external' ? 'Plug the drive in and scan.' : 'Scan it.'}
          </div>
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={f.alsoInICloud}
            onChange={async (e) => {
              await api.patch(`/api/folders/${f.id}`, { alsoInICloud: e.target.checked });
              await onChanged();
            }}
          />
          Also in iCloud — I keep copies of these books in iCloud to read on my iPhone/iPad
        </label>
        {(f.audiobookDirs ?? []).length > 0 && (
          <ul className="plain-list small" aria-label={`Audiobook folders in ${f.displayPath}`}>
            {(f.audiobookDirs ?? []).map((dir) => (
              <li key={dir}>
                🎧 Audiobooks: {dir === '' ? 'this whole folder' : dir.replaceAll('/', '\\')}{' '}
                <button
                  type="button"
                  className="link-button"
                  disabled={running}
                  onClick={async () => {
                    if (
                      !window.confirm(
                        'Stop treating the audio files here as audiobooks?\n\nYour files are not touched. Audiobooks you have recorded progress, ratings or notes on stay in the library.',
                      )
                    )
                      return;
                    try {
                      await api.delete(
                        `/api/folders/${f.id}/audiobooks?dir=${encodeURIComponent(dir)}`,
                      );
                      await onChanged();
                    } catch (err) {
                      setError((err as Error).message);
                    }
                  }}
                >
                  Stop
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        {reconnecting && (
          <form
            className="inline-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const path = new FormData(e.currentTarget).get('path') as string;
              try {
                await api.post(`/api/folders/${f.id}/reconnect`, { path });
                setReconnecting(false);
                await onChanged();
              } catch (err) {
                setError((err as Error).message);
              }
            }}
          >
            <div className="field grow">
              <label htmlFor={`${id}-path`}>Where is this folder now?</label>
              <input id={`${id}-path`} name="path" placeholder="e.g. F:\Books" required />
            </div>
            <button type="submit">Reconnect</button>
            <button type="button" className="secondary" onClick={() => setReconnecting(false)}>
              Cancel
            </button>
          </form>
        )}
      </div>
      <div className="row-actions">
        <button
          type="button"
          className="secondary small"
          disabled={running || !f.reachable}
          onClick={onScan}
        >
          Scan this folder
        </button>
        <button type="button" className="secondary small" onClick={() => setReconnecting(true)}>
          Reconnect…
        </button>
        <button
          type="button"
          className="secondary small danger"
          disabled={running}
          onClick={async () => {
            if (
              !window.confirm(
                `Remove ${f.displayPath} from the library?\n\nYour files are not touched. Books you have recorded progress, ratings or notes on stay in the library.`,
              )
            )
              return;
            await api.delete(`/api/folders/${f.id}`);
            await onChanged();
          }}
        >
          Remove
        </button>
      </div>
    </li>
  );
}

export function AddFolderForm({
  onAdded,
  autoScan,
}: {
  onAdded: () => void | Promise<void>;
  autoScan?: boolean;
}) {
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="inline-form add-folder"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api.post('/api/folders', { path });
          setPath('');
          await onAdded();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="field grow">
        <label htmlFor="new-folder">Add a folder</label>
        <input
          id="new-folder"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="Paste a folder path, e.g. E:\Books"
          aria-describedby="new-folder-help"
          required
        />
        <span id="new-folder-help" className="hint">
          In File Explorer, right-click the folder and choose “Copy as path”, then paste it here.
        </span>
      </div>
      <button type="submit" disabled={busy}>
        {busy ? 'Adding…' : autoScan ? 'Add and scan' : 'Add folder'}
      </button>
      {error && <Notice kind="error">{error}</Notice>}
    </form>
  );
}

/**
 * "My audiobooks are here": audio files count as books only inside a folder named here, so
 * music anywhere else is never listed. The folder may be inside a library folder or somewhere new.
 */
export function AddAudiobookFolderForm({ onAdded }: { onAdded: () => void | Promise<void> }) {
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="inline-form add-folder"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        setDone(null);
        try {
          await api.post('/api/audiobook-folders', { path });
          setPath('');
          setDone('Added. Press Scan now to list the audiobooks in it.');
          await onAdded();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="field grow">
        <label htmlFor="new-audio-folder">Add a folder of audiobooks</label>
        <input
          id="new-audio-folder"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="Paste a folder path, e.g. E:\Audiobooks"
          aria-describedby="new-audio-folder-help"
          required
        />
        <span id="new-audio-folder-help" className="hint">
          Audio files (MP3, M4B and the like) count as books only inside a folder you add here, so
          your music is never listed. It can be a folder inside one above. Keep music out of it.
        </span>
      </div>
      <button type="submit" disabled={busy}>
        {busy ? 'Adding…' : 'Add audiobook folder'}
      </button>
      {error && <Notice kind="error">{error}</Notice>}
      {done && <Notice kind="success">{done}</Notice>}
    </form>
  );
}

/**
 * What a folder's scan couldn't cover, as counts (never folder names): folders that couldn't be
 * listed, shortcuts and links skipped (§9.3), and folders nested too deeply to scan.
 */
function skippedText(f: ScanStatus['folders'][number]): string {
  const n = (count: number, one: string, many: string) =>
    `${count.toLocaleString()} ${count === 1 ? one : many}`;
  return [
    f.dirErrors > 0 && n(f.dirErrors, 'folder couldn’t be read', 'folders couldn’t be read'),
    f.linksSkipped > 0 && n(f.linksSkipped, 'shortcut skipped', 'shortcuts skipped'),
    (f.dirsTooDeep ?? 0) > 0 &&
      n(
        f.dirsTooDeep!,
        'folder too deeply nested, not scanned',
        'folders too deeply nested, not scanned',
      ),
  ]
    .filter(Boolean)
    .join(' · ');
}

function LastScan({ scan }: { scan: ScanStatus }) {
  const statusText: Record<string, string> = {
    completed: 'Complete',
    partial: 'Partly listed — some folders could not be read; their files were left as they were',
    cancelled: 'Cancelled — unlisted folders were left as they were',
    unreachable: 'Not connected — skipped, nothing removed',
  };
  // Seven columns don't fit a phone: there each folder gets a card with labelled counts.
  const narrow = useNarrow();
  const ignored = (f: ScanStatus['folders'][number]) =>
    Object.entries(f.ignoredByType)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, n]) => `${n} .${k}`)
      .join(', ') || '—';
  return (
    <details className="last-scan">
      <summary>
        Last scan: {scan.status === 'completed' ? 'finished' : scan.status}{' '}
        {formatDate(scan.finishedAt)}
        {scan.grouping && ` · ${scan.grouping.itemsCreated} new items`}
        {scan.folders.some((f) => f.reparsed > 0) &&
          ` · ${scan.folders.reduce((n, f) => n + (f.reparsed ?? 0), 0).toLocaleString()} file names re-read with improved rules (your own title fixes are kept)`}
      </summary>
      {scan.error && <Notice kind="error">{scan.error}</Notice>}
      {scan.deep && (
        <p className="small">
          Read {scan.deep.read.toLocaleString()} of {scan.deep.toRead.toLocaleString()} files and
          fingerprinted {scan.deep.hashed.toLocaleString()} of {scan.deep.toHash.toLocaleString()}
          {scan.deep.failed > 0 && ` · ${scan.deep.failed} couldn’t be read (see Library health)`}
          {scan.deep.refused > 0 &&
            ` · ${scan.deep.refused} skipped because they were online-only or had changed when their turn came`}
          {scan.identity &&
            scan.identity.mergedByHash > 0 &&
            ` · ${scan.identity.mergedByHash} recognised as copies or moved files`}
          {scan.identity &&
            scan.identity.split > 0 &&
            ` · ${scan.identity.split} groups split because their files turned out to differ`}
          {scan.identity &&
            scan.identity.reviewAdded > 0 &&
            ` · ${scan.identity.reviewAdded} new questions in Needs review`}
          .
        </p>
      )}
      {narrow ? (
        <ul className="scan-cards" aria-label="Last scan by folder">
          {scan.folders.map((f) => (
            <li key={f.folderId} className="scan-card">
              <div className="folder-path">{f.displayPath}</div>
              <div>{statusText[f.status] ?? f.status}</div>
              {skippedText(f) && <div className="small muted">{skippedText(f)}</div>}
              <dl className="scan-counts">
                <div>
                  <dt>Book files</dt>
                  <dd>{f.filesSeen.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>New</dt>
                  <dd>{f.newFiles}</dd>
                </div>
                <div>
                  <dt>Missing</dt>
                  <dd>{f.missing}</dd>
                </div>
                <div>
                  <dt>Not re-checked</dt>
                  <dd>{f.stale}</dd>
                </div>
                <div className="wide">
                  <dt>Other files ignored</dt>
                  <dd>{ignored(f)}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <table className="table">
          <caption className="visually-hidden">Last scan by folder</caption>
          <thead>
            <tr>
              <th scope="col">Folder</th>
              <th scope="col">Result</th>
              <th scope="col">Book files</th>
              <th scope="col">New</th>
              <th scope="col">Missing</th>
              <th scope="col">Not re-checked</th>
              <th scope="col">Other files ignored</th>
            </tr>
          </thead>
          <tbody>
            {scan.folders.map((f) => (
              <tr key={f.folderId}>
                <td>{f.displayPath}</td>
                <td>
                  {statusText[f.status] ?? f.status}
                  {skippedText(f) && <div className="small muted">{skippedText(f)}</div>}
                </td>
                <td>{f.filesSeen.toLocaleString()}</td>
                <td>{f.newFiles}</td>
                <td>{f.missing}</td>
                <td>{f.stale}</td>
                <td>{ignored(f)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

interface Preview {
  createdAt: string;
  counts: { table: string; inBackup: number; now: number }[];
  changedSinceBackup: number;
}

const TABLE_LABELS: Record<string, string> = {
  items: 'Books and comics',
  files: 'Files',
  folders: 'Folders',
  user_item: 'Your progress, ratings and notes',
  locations: 'Store copies',
  series: 'Series',
};

function BackupSection({ onRestored }: { onRestored: () => void }) {
  const [backup, setBackup] = useState<unknown>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <section aria-labelledby="backup-h" className="section">
      <h2 id="backup-h">Backup and restore</h2>
      <p className="hint">
        A backup holds your library, progress, ratings, notes and settings as one JSON file. It does
        not include your book files, cover images or any API keys.
      </p>
      <a className="button" href="/api/backup" download>
        Download a backup
      </a>

      <div className="restore">
        <div className="field">
          <label htmlFor="restore-file">Restore from a backup file</label>
          <input
            id="restore-file"
            type="file"
            accept="application/json,.json"
            onChange={async (e) => {
              setError(null);
              setDone(null);
              setPreview(null);
              const file = e.target.files?.[0];
              if (!file) return;
              try {
                // Read in the browser and send as JSON, never as a multipart upload (§6.3).
                const parsed = JSON.parse(await file.text()) as unknown;
                setBackup(parsed);
                setPreview(await api.post<Preview>('/api/restore/preview', { backup: parsed }));
              } catch (err) {
                setError(
                  err instanceof SyntaxError
                    ? "That file isn't valid JSON."
                    : (err as Error).message,
                );
              }
            }}
          />
        </div>
        {preview && (
          <div className="card preview">
            <h3>Restoring replaces everything</h3>
            <p>
              The backup is from {formatDate(preview.createdAt)}. Everything in the app now will be
              replaced by it — nothing is merged. A safety copy of the current data is saved first.
            </p>
            {preview.changedSinceBackup > 0 && (
              <Notice kind="error">
                {preview.changedSinceBackup}{' '}
                {preview.changedSinceBackup === 1 ? 'book has' : 'books have'} progress or notes
                changed since this backup was made. Those changes will be lost.
              </Notice>
            )}
            <table className="table">
              <caption className="visually-hidden">What will be replaced</caption>
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">Now</th>
                  <th scope="col">After restoring</th>
                </tr>
              </thead>
              <tbody>
                {preview.counts
                  .filter((c) => TABLE_LABELS[c.table])
                  .map((c) => (
                    <tr key={c.table}>
                      <td>{TABLE_LABELS[c.table]}</td>
                      <td>{c.now.toLocaleString()}</td>
                      <td>{c.inBackup.toLocaleString()}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
            <div className="row-actions">
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.post('/api/restore', { backup, confirm: true });
                    setPreview(null);
                    setDone(
                      'Restored. Your drives don’t need to be connected; the next scan reconnects files.',
                    );
                    onRestored();
                  } catch (err) {
                    setError((err as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? 'Restoring…' : 'Replace everything with this backup'}
              </button>
              <button type="button" className="secondary" onClick={() => setPreview(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        {done && <Notice kind="success">{done}</Notice>}
      </div>
    </section>
  );
}
