import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { ReaderChange } from '../../../server/src/lib/readerApply.ts';
import type { ReaderSummary } from '../../../server/src/lib/readerDevices.ts';
import type { FinishRow, MatchRow, ServerBook } from '../../../server/src/lib/readerReview.ts';
import {
  api,
  DNF_LABELS,
  formatDate,
  type DnfReason,
  type ItemSummary,
  type Progress,
  PROGRESS_LABELS,
} from '../api.ts';
import { Cover, creatorsText, LoadError, Notice } from '../components.tsx';
import { hrefFor, onLinkClick, updateParams, useParams } from '../url.ts';
import { ChangesList } from './ReaderDevices.tsx';

/**
 * "From your reader" (docs/plans/reading-device-sync.md, stage 3): where the owner answers, many at
 * once, what the reading devices can't decide alone. Finishes are confirmed here (R3), possible
 * matches are answered (R5), and books not in the library are listed and left alone (R6).
 */

interface LibraryBook {
  id: string;
  title: string;
  creators: { name: string; role?: string }[];
  kind: string | null;
  coverFileId: string | null;
  coverItemId: string | null;
  progress: Progress;
  fileName: string | null;
}

interface Review {
  summary: ReaderSummary;
  toConfirm: FinishRow[];
  toMatch: MatchRow[];
  notInLibrary: ServerBook[];
  items: Record<string, LibraryBook>;
  changes: ReaderChange[];
}

/** What the last page action did, with its Undo. */
interface Done {
  text: string;
  batchId: string;
}

const TABS = [
  ['confirm', 'To confirm'],
  ['match', 'Is this your book?'],
  ['not-owned', 'Not in your library'],
  ['changes', 'Recent changes'],
] as const;
type Tab = (typeof TABS)[number][0];

/** A calendar day ("2026-12-02") in the owner's own words, without time-zone slips. */
export function dayText(value: string): string {
  const [y, m, d] = value.split('-').map(Number);
  if (!y) return value;
  if (!m) return String(y);
  const date = new Date(y, m - 1, d ?? 1);
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    ...(d ? { day: 'numeric' } : {}),
  });
}

const localToday = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const unixDay = (s: number | null) => (s ? formatDate(new Date(s * 1000).toISOString()) : null);
const pct = (p: number | null) => (p === null ? null : `${Math.floor(p * 100)}%`);
const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function FromYourReader({ onChanged }: { onChanged?: () => void }) {
  const params = useParams();
  const tab: Tab = TABS.some(([id]) => id === params.tab) ? (params.tab as Tab) : 'confirm';
  const [data, setData] = useState<Review | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get<Review>('/api/reader-devices/review'));
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  /** Runs a page action, then reloads the lists and the menu's count. */
  const act = async (fn: () => Promise<Done | null>) => {
    setError(null);
    try {
      const d = await fn();
      if (d) setDone(d);
      await load();
      onChanged?.();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };

  const undo = (batchId: string) =>
    act(async () => {
      const r = await api.post<{ undone: number; kept: number }>(
        `/api/reader-devices/batches/${encodeURIComponent(batchId)}/undo`,
      );
      setDone(null);
      if (r.kept > 0)
        setError(
          `${plural(r.kept, 'book was', 'books were')} changed since, so ${r.kept === 1 ? 'it was' : 'they were'} left as ${r.kept === 1 ? 'it is' : 'they are'}.`,
        );
      return null;
    });

  if (loadError)
    return (
      <div className="page">
        <h1>From your reader</h1>
        <LoadError message={loadError} onRetry={() => void load()} />
      </div>
    );
  if (!data) return <div className="page" aria-busy="true" />;
  const s = data.summary;

  const counts: Record<Tab, number | null> = {
    confirm: data.toConfirm.length,
    match: data.toMatch.length,
    'not-owned': data.notInLibrary.length,
    changes: null,
  };

  return (
    <div className="page reader-page">
      <div className="page-head">
        <h1>From your reader</h1>
        {s.connected && (
          <p className="small muted">
            {checking || s.checking
              ? 'Checking now…'
              : s.lastCheckAt
                ? `Last checked ${formatDate(s.lastCheckAt)}.`
                : 'Not checked yet.'}{' '}
            <button
              type="button"
              className="link-button"
              disabled={checking || s.checking}
              onClick={async () => {
                setChecking(true);
                await act(async () => {
                  await api.post('/api/reader-devices/check');
                  return null;
                });
                setChecking(false);
              }}
            >
              Check now
            </button>
          </p>
        )}
      </div>
      {!s.connected ? (
        <Notice>
          No sync server is connected.{' '}
          <a href={hrefFor({ view: 'settings' })} onClick={onLinkClick({ view: 'settings' })}>
            Connect one in Settings → Reading devices
          </a>
          .
        </Notice>
      ) : (
        <>
          {s.lastError && <Notice kind="error">The last check didn’t work: {s.lastError}</Notice>}
          <nav className="reader-tabs" aria-label="From your reader">
            <ul>
              {TABS.map(([id, label]) => (
                <li key={id}>
                  <a
                    href={hrefFor({ view: 'reader', tab: id })}
                    aria-current={tab === id ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      setDone(null);
                      setError(null);
                      updateParams({ tab: id });
                    }}
                  >
                    {label}
                    {counts[id] !== null && <span className="count"> ({counts[id]})</span>}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="live" aria-live="polite">
            {done && (
              <p className="reader-done">
                <span aria-hidden="true">✓ </span>
                {done.text}{' '}
                <button
                  type="button"
                  className="link-button"
                  onClick={() => void undo(done.batchId)}
                >
                  Undo
                </button>
              </p>
            )}
          </div>
          {error && <Notice kind="error">{error}</Notice>}
          {tab === 'confirm' && <ToConfirm rows={data.toConfirm} items={data.items} act={act} />}
          {tab === 'match' && <ToMatch rows={data.toMatch} items={data.items} act={act} />}
          {tab === 'not-owned' && <NotInLibrary rows={data.notInLibrary} act={act} />}
          {tab === 'changes' && (
            <section aria-label="Recent changes">
              <p className="hint">
                What changed from your devices in the last 30 days: books moved forward on their
                own, and the finishes you confirmed here.
              </p>
              <ChangesList
                changes={data.changes}
                onUndo={(id) =>
                  void act(async () => {
                    await api.post(`/api/reader-devices/changes/${encodeURIComponent(id)}/undo`);
                    return null;
                  })
                }
              />
            </section>
          )}
        </>
      )}
    </div>
  );
}

type Act = (fn: () => Promise<Done | null>) => Promise<boolean>;

function BookLine({ book, extra }: { book: LibraryBook | undefined; extra?: string | null }) {
  if (!book) return <span className="muted">(not in the library any more)</span>;
  return (
    <span className="reader-book">
      <Cover fileId={book.coverFileId} itemId={book.coverItemId} kind={book.kind} />
      <span>
        <a
          href={hrefFor({ view: 'item', id: book.id })}
          onClick={onLinkClick({ view: 'item', id: book.id })}
        >
          {book.title}
        </a>
        {book.creators.length > 0 && (
          <span className="muted"> — {creatorsText(book.creators)}</span>
        )}
        {extra && <span className="small muted reader-file"> {extra}</span>}
      </span>
    </span>
  );
}

/** "CrossPoint · 99% · last read 2 Dec 2026" */
function DeviceLine({
  device,
  percentage,
  readAt,
}: {
  device: string | null;
  percentage: number | null;
  readAt: number | null;
}) {
  const parts = [
    device,
    pct(percentage),
    unixDay(readAt) ? `last read ${unixDay(readAt)}` : null,
  ].filter(Boolean);
  return <span className="small muted">{parts.join(' · ')}</span>;
}

// ---- 1. To confirm ------------------------------------------------------------------------------

type FinishFilter = 'all' | 'full' | 'nearly' | 'server';

interface Draft {
  finishedOn: string;
  /** Typed by the owner (exact), or the suggestion as it came. */
  precision: 'exact' | 'approximate' | null;
}

function ToConfirm({
  rows,
  items,
  act,
}: {
  rows: FinishRow[];
  items: Record<string, LibraryBook>;
  act: Act;
}) {
  const [filter, setFilter] = useState<FinishFilter>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [preview, setPreview] = useState<FinishRow[] | null>(null);
  const [dnfFor, setDnfFor] = useState<string | null>(null);

  const shown = useMemo(
    () =>
      rows.filter((r) =>
        filter === 'full'
          ? (r.percentage ?? 0) >= 1
          : filter === 'nearly'
            ? (r.percentage ?? 0) < 1 && !r.markedOnServer
            : filter === 'server'
              ? r.markedOnServer
              : true,
      ),
    [rows, filter],
  );
  const draftOf = (r: FinishRow): Draft =>
    drafts[r.itemId] ?? {
      finishedOn: r.finishedOn?.value ?? '',
      precision: r.finishedOn?.precision ?? null,
    };
  const finishAnswer = (r: FinishRow) => {
    const d = draftOf(r);
    return {
      itemId: r.itemId,
      answer: 'finished',
      finishedOn: d.finishedOn || null,
      finishedPrecision: d.finishedOn ? d.precision : null,
    };
  };
  const finishable = shown.filter((r) => r.kind === 'finished');
  const chosen = rows.filter((r) => selected.has(r.itemId) && r.kind === 'finished');

  const send = (answers: object[], text: string) =>
    act(async () => {
      const r = await api.post<{ batchId: string }>('/api/reader-devices/finishes', {
        answers,
        preview: false,
      });
      setSelected(new Set());
      setPreview(null);
      setDnfFor(null);
      return { text, batchId: r.batchId };
    });

  if (rows.length === 0)
    return (
      <p className="hint">
        Nothing to confirm. When a device gets to the end of a library book (98% or more), or a book
        is marked finished or given up on the server, it waits here for you.
      </p>
    );

  return (
    <section aria-label="To confirm">
      <p className="hint">
        These library books look finished on your devices. Nothing changes until you say. The finish
        date comes from the server: “about” means it was worked out from your syncs.
      </p>
      <fieldset className="segmented reader-filter">
        <legend>Show</legend>
        {(
          [
            ['all', `All (${rows.length})`],
            ['full', `100% (${rows.filter((r) => (r.percentage ?? 0) >= 1).length})`],
            [
              'nearly',
              `98–99% (${rows.filter((r) => (r.percentage ?? 0) < 1 && !r.markedOnServer).length})`,
            ],
            ['server', `Marked on the server (${rows.filter((r) => r.markedOnServer).length})`],
          ] as const
        ).map(([id, label]) => (
          <label key={id} className={filter === id ? 'on' : ''}>
            <input
              type="radio"
              name="reader-filter"
              checked={filter === id}
              onChange={() => setFilter(id)}
            />
            {label}
          </label>
        ))}
      </fieldset>

      <div className="bulk-bar row-actions wrap">
        <label className="check">
          <input
            type="checkbox"
            checked={finishable.length > 0 && finishable.every((r) => selected.has(r.itemId))}
            onChange={(e) =>
              setSelected(
                new Set(
                  e.target.checked
                    ? [...selected, ...finishable.map((r) => r.itemId)]
                    : [...selected].filter((id) => !finishable.some((r) => r.itemId === id)),
                ),
              )
            }
          />{' '}
          Select all
        </label>
        <button type="button" disabled={chosen.length === 0} onClick={() => setPreview(chosen)}>
          {chosen.length
            ? `Mark ${chosen.length} selected as finished…`
            : 'Mark selected as finished…'}
        </button>
      </div>

      {preview && (
        <div className="card reader-preview" role="region" aria-label="Before marking finished">
          <p>
            <strong>{plural(preview.length, 'book', 'books')} will be marked Finished</strong>, with
            these dates:
          </p>
          <ul className="bulk-list">
            {preview.map((r) => {
              const d = draftOf(r);
              return (
                <li key={r.itemId}>
                  {items[r.itemId]?.title ?? 'A book'}:{' '}
                  {d.finishedOn
                    ? `${d.precision === 'approximate' ? 'about ' : ''}${dayText(d.finishedOn)}`
                    : 'date unknown'}
                </li>
              );
            })}
          </ul>
          <div className="row-actions">
            <button
              type="button"
              onClick={() =>
                void send(
                  preview.map(finishAnswer),
                  `Marked ${plural(preview.length, 'book', 'books')} as finished.`,
                )
              }
            >
              Mark them finished
            </button>
            <button type="button" className="secondary" onClick={() => setPreview(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <ul className="reader-rows">
        {shown.map((r) => {
          const book = items[r.itemId];
          const d = draftOf(r);
          const title = book?.title ?? 'this book';
          return (
            <li key={r.itemId} className="reader-row">
              <span className="reader-select">
                {r.kind === 'finished' && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${title}`}
                    checked={selected.has(r.itemId)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(r.itemId);
                      else next.delete(r.itemId);
                      setSelected(next);
                    }}
                  />
                )}
              </span>
              <span className="reader-main">
                <BookLine book={book} />
                <span className="reader-where">
                  <meter min={0} max={1} value={r.percentage ?? 0} aria-hidden="true" />{' '}
                  <DeviceLine device={r.device} percentage={r.percentage} readAt={r.readAt} />
                  {r.markedOnServer && (
                    <span className="small">
                      {' '}
                      · marked {r.kind === 'dnf' ? 'Did not finish' : 'finished'} on the server
                    </span>
                  )}
                  {r.startedOn && (
                    <span className="small muted"> · started {dayText(r.startedOn)}</span>
                  )}
                </span>
              </span>
              <span className="reader-answer">
                {r.kind === 'finished' && (
                  <span className="reader-date">
                    <label htmlFor={`fin-${r.itemId}`} className="small">
                      Finished on{d.precision === 'approximate' && d.finishedOn ? ' (about)' : ''}
                    </label>
                    <input
                      id={`fin-${r.itemId}`}
                      type="date"
                      value={d.finishedOn}
                      max={localToday()}
                      onChange={(e) =>
                        setDrafts({
                          ...drafts,
                          [r.itemId]: { finishedOn: e.target.value, precision: 'exact' },
                        })
                      }
                    />
                  </span>
                )}
                <span className="row-actions wrap">
                  <button
                    type="button"
                    className={r.kind === 'dnf' ? 'small secondary' : 'small'}
                    onClick={() => void send([finishAnswer(r)], `“${title}” marked as finished.`)}
                  >
                    Finished
                  </button>
                  <button
                    type="button"
                    className="small secondary"
                    onClick={() =>
                      void send(
                        [{ itemId: r.itemId, answer: 'not_yet' }],
                        `“${title}” stays at ${PROGRESS_LABELS[book?.progress ?? 'nearly_done']}. It comes back when a device moves on.`,
                      )
                    }
                  >
                    Not yet
                  </button>
                  <button
                    type="button"
                    // Given up on the server: that answer comes first.
                    className={r.kind === 'dnf' ? 'small reader-first' : 'small secondary'}
                    aria-expanded={dnfFor === r.itemId}
                    onClick={() => setDnfFor(dnfFor === r.itemId ? null : r.itemId)}
                  >
                    Did not finish…
                  </button>
                </span>
                {dnfFor === r.itemId && (
                  <DnfChoice
                    onChoose={(reason) =>
                      void send(
                        [{ itemId: r.itemId, answer: 'dnf', dnfReason: reason }],
                        `“${title}” marked Did not finish.`,
                      )
                    }
                  />
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DnfChoice({ onChoose }: { onChoose: (reason: DnfReason | null) => void }) {
  return (
    <span className="reader-dnf row-actions wrap" role="group" aria-label="Why did you stop?">
      <span className="small">Why?</span>
      {(Object.keys(DNF_LABELS) as DnfReason[]).map((k) => (
        <button key={k} type="button" className="small secondary" onClick={() => onChoose(k)}>
          {DNF_LABELS[k]}
        </button>
      ))}
      <button type="button" className="small secondary" onClick={() => onChoose(null)}>
        No reason
      </button>
    </span>
  );
}

// ---- 2. Is this your book? ----------------------------------------------------------------------

function ServerLine({ book }: { book: ServerBook }) {
  return (
    <span className="reader-server-book">
      <strong>{book.title ?? book.filename ?? 'A book with no title'}</strong>
      {book.author && <span className="muted"> — {book.author}</span>}
      {book.title && book.filename && (
        <span className="small muted reader-file"> {book.filename}</span>
      )}
      <span className="reader-device">
        <DeviceLine device={book.device} percentage={book.percentage} readAt={book.readAt} />
      </span>
    </span>
  );
}

function ToMatch({
  rows,
  items,
  act,
}: {
  rows: MatchRow[];
  items: Record<string, LibraryBook>;
  act: Act;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<MatchRow[] | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const single = rows.filter((r) => r.itemIds.length === 1);
  const chosen = single.filter((r) => selected.has(r.book.document));

  const send = (
    answers: { document: string; itemId: string; answer: 'same' | 'not_this' }[],
    text: string,
  ) =>
    act(async () => {
      const r = await api.post<{ batchId: string }>('/api/reader-devices/matches', {
        answers,
        preview: false,
      });
      setSelected(new Set());
      setPreview(null);
      setChoosing(null);
      return { text, batchId: r.batchId };
    });

  if (rows.length === 0)
    return (
      <p className="hint">
        Nothing to ask. When a book on the server isn’t found by its file but its title and author
        look like a library book’s, it’s offered here.
      </p>
    );

  return (
    <section aria-label="Is this your book?">
      <p className="hint">
        Your devices have these books, but not as the same file as your drive’s copy. Say which ones
        are the same book: the answer is remembered, and its progress counts from then on.
      </p>
      <div className="bulk-bar row-actions wrap">
        <label className="check">
          <input
            type="checkbox"
            checked={single.length > 0 && single.every((r) => selected.has(r.book.document))}
            onChange={(e) =>
              setSelected(new Set(e.target.checked ? single.map((r) => r.book.document) : []))
            }
          />{' '}
          Select all
        </label>
        <button type="button" disabled={chosen.length === 0} onClick={() => setPreview(chosen)}>
          {chosen.length
            ? `Confirm ${chosen.length} selected ${chosen.length === 1 ? 'match' : 'matches'}…`
            : 'Confirm selected matches…'}
        </button>
      </div>
      {preview && (
        <div className="card reader-preview" role="region" aria-label="Before confirming">
          <p>
            <strong>{plural(preview.length, 'book', 'books')}</strong> on your devices will count as
            these library books:
          </p>
          <ul className="bulk-list">
            {preview.map((r) => (
              <li key={r.book.document}>
                {r.book.title ?? r.book.filename} → {items[r.itemIds[0]!]?.title}
              </li>
            ))}
          </ul>
          <div className="row-actions">
            <button
              type="button"
              onClick={() =>
                void send(
                  preview.map((r) => ({
                    document: r.book.document,
                    itemId: r.itemIds[0]!,
                    answer: 'same',
                  })),
                  `Confirmed ${plural(preview.length, 'match', 'matches')}.`,
                )
              }
            >
              Confirm them
            </button>
            <button type="button" className="secondary" onClick={() => setPreview(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <ul className="reader-rows">
        {rows.map((r) => {
          const name = r.book.title ?? r.book.filename ?? 'this book';
          return (
            <li key={r.book.document} className="reader-row reader-match">
              <span className="reader-select">
                {r.itemIds.length === 1 && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${name}`}
                    checked={selected.has(r.book.document)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(r.book.document);
                      else next.delete(r.book.document);
                      setSelected(next);
                    }}
                  />
                )}
              </span>
              <span className="reader-main">
                <span className="small muted">On your devices</span>
                <ServerLine book={r.book} />
              </span>
              <span className="reader-main">
                <span className="small muted">
                  {r.why === 'file'
                    ? 'The same file is in each of these'
                    : r.itemIds.length === 1
                      ? 'In your library'
                      : 'In your library, one of these?'}
                </span>
                {r.itemIds.map((id) => (
                  <span key={id} className="reader-candidate">
                    <BookLine book={items[id]} extra={items[id]?.fileName} />
                    <button
                      type="button"
                      className="small"
                      onClick={() =>
                        void send(
                          [{ document: r.book.document, itemId: id, answer: 'same' }],
                          `“${name}” is now “${items[id]?.title ?? 'that book'}”.`,
                        )
                      }
                    >
                      Same book
                    </button>
                  </span>
                ))}
                <span className="row-actions wrap">
                  <button
                    type="button"
                    className="small secondary"
                    onClick={() =>
                      void send(
                        r.itemIds.map((id) => ({
                          document: r.book.document,
                          itemId: id,
                          answer: 'not_this',
                        })),
                        `Won’t suggest ${r.itemIds.length === 1 ? 'that book' : 'those books'} for “${name}” again.`,
                      )
                    }
                  >
                    {r.itemIds.length === 1 ? 'Not this book' : 'None of these'}
                  </button>
                  <button
                    type="button"
                    className="small secondary"
                    aria-expanded={choosing === r.book.document}
                    onClick={() =>
                      setChoosing(choosing === r.book.document ? null : r.book.document)
                    }
                  >
                    Choose another…
                  </button>
                </span>
                {choosing === r.book.document && (
                  <BookSearch
                    initial={r.book.title ?? ''}
                    onPick={(item) =>
                      void send(
                        [{ document: r.book.document, itemId: item.id, answer: 'same' }],
                        `“${name}” is now “${item.title}”.`,
                      )
                    }
                  />
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Find a library book by title or author, and pick it. */
function BookSearch({ initial, onPick }: { initial: string; onPick: (item: ItemSummary) => void }) {
  const [q, setQ] = useState(initial);
  const [found, setFound] = useState<ItemSummary[] | null>(null);
  const id = useId();
  return (
    <div className="reader-search">
      <form
        className="inline-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await api.get<{ items: ItemSummary[] }>(
            `/api/items?q=${encodeURIComponent(q.trim())}&limit=8&hidden=1`,
          );
          setFound(r.items);
        }}
      >
        <label htmlFor={id}>Find the library book</label>
        <input id={id} type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="submit" className="small" disabled={!q.trim()}>
          Search
        </button>
      </form>
      {found && found.length === 0 && <p className="small muted">No library book found.</p>}
      {found && found.length > 0 && (
        <ul className="plain-list">
          {found.map((i) => (
            <li key={i.id}>
              <button type="button" className="link-button" onClick={() => onPick(i)}>
                {i.title}
              </button>
              {i.creators.length > 0 && (
                <span className="small muted"> — {creatorsText(i.creators)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---- 3. Not in your library ---------------------------------------------------------------------

function NotInLibrary({ rows, act }: { rows: ServerBook[]; act: Act }) {
  const [choosing, setChoosing] = useState<string | null>(null);
  return (
    <section aria-label="Not in your library">
      <p className="hint">
        These books aren’t in your library: library loans, and books you read but don’t keep on your
        drive. They stay out of your library, Stats and recommendations.
      </p>
      {rows.length === 0 ? (
        <p className="small muted">None.</p>
      ) : (
        <ul className="reader-rows">
          {rows.map((b) => (
            <li key={b.document} className="reader-row reader-plain">
              <span className="reader-main">
                <ServerLine book={b} />
              </span>
              <span className="reader-answer">
                <button
                  type="button"
                  className="small secondary"
                  aria-expanded={choosing === b.document}
                  onClick={() => setChoosing(choosing === b.document ? null : b.document)}
                >
                  It’s in my library…
                </button>
                {choosing === b.document && (
                  <BookSearch
                    initial={b.title ?? ''}
                    onPick={(item) =>
                      void act(async () => {
                        const r = await api.post<{ batchId: string }>(
                          '/api/reader-devices/matches',
                          {
                            answers: [{ document: b.document, itemId: item.id, answer: 'same' }],
                            preview: false,
                          },
                        );
                        setChoosing(null);
                        return {
                          text: `“${b.title ?? b.filename ?? 'That book'}” is now “${item.title}”.`,
                          batchId: r.batchId,
                        };
                      })
                    }
                  />
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
