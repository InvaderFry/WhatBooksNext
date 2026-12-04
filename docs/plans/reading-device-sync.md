# Reading progress from the owner's reading devices (CrossPoint Sync)

The owner asked for this on 2026-12-04. They read on an Xteink X4 (CrossPoint firmware), in
KOReader and in Readest (iPhone/iPad), and all of them keep their place on one sync server,
**CrossPoint Sync** at `https://sync.crosspointreader.com/`. whatBooksNext should pick up that
progress so the owner stops entering it twice. Read `CLAUDE.md` and `PLAN.md` first; their rules
apply here (invented names in tests, read-only on the library, unknown is unknown, owner
corrections win, never call the network in tests).

## Owner decisions (2026-12-04)

| #   | Question                                                       | Answer                                                                                                                                                                                                                                                          |
| --- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Which server?                                                  | CrossPoint Sync, `https://sync.crosspointreader.com/`. Every device uses **binary** document matching.                                                                                                                                                          |
| R2  | How does reader progress change the app's progress?            | **Automatically, forward only.** A book moves up the buckets (Sampled → Into it → Halfway → Nearly done) on its own. Never backward, never out of Finished or Did not finish, never over something the owner set by hand after the reader's position was saved. |
| R3  | A book the server calls finished (≥ 98%, or marked finished)   | **Ask first.** It waits on a review page built for answering many at once (design below).                                                                                                                                                                       |
| R4  | Does the app write anything back to the server?                | **No. Read only.** The devices and the CrossPoint Sync app stay in charge of the server.                                                                                                                                                                        |
| R5  | A server book not found in the library by its file fingerprint | **Suggest a match to confirm** when title and author look like a library book; otherwise just list it.                                                                                                                                                          |
| R6  | Books the owner reads but doesn't own (library loans, others)  | These will come through. **They are not library books**: never added to the library, Stats, taste or recommendations, never confused with the app's own records. They sit in their own list.                                                                    |

R2 is a deliberate exception to "scans and lookups never overwrite `user_item` data": the owner
chose it, it only ever moves forward, it yields to any later hand edit, and every change it makes
can be undone (see "Applying progress").

## What the server offers (read from its public docs and source, 2026-12-04)

CrossPoint Sync is open source (`github.com/crosspoint-reader/crosspoint-sync`, `docs/API.md`).
It speaks two APIs with the same login headers (`x-auth-user`, and `x-auth-key` = the lowercase
MD5 of the password):

- **The KOReader sync API**, as every KOReader sync server has: `GET /syncs/progress/{document}`
  gives the newest position for one book. There is no list of books in it.
- **Its own API under `/api/v1`**, which is what makes this easy:
  - `GET /api/v1/progress?include_history=1&limit=500&cursor=` lists **every** book on the
    account: `document` (the book's fingerprint), `filename`, `title`, `author`, `percentage`,
    `device`, `timestamp` (Unix seconds), `status` (`reading` / `paused` / `finished` / `dnf`;
    `finished` is derived at ≥ 98% unless set by hand) and `status_at`. Title, author and filename
    are `null` until a device sends them ("send metadata" on the device).
  - `GET /api/v1/progress/changes?since=<cursor>` is a "what changed since last time" feed, one
    entry per changed book, with `aliases` (other fingerprints merged into that book).
  - `GET /api/v1/stats/activity/books?documents=a,b,…&tz=` (at most 50 per request) gives each
    book's `started_at`, `finished_at`, `last_at`, `completed` and `requested` (which of our
    fingerprints name it). `GET /api/v1/stats/books/{document}/activity` adds `start_manual` /
    `finish_manual`, so we know when a date was typed by the owner on the server.
- **Document identity:** with binary matching, `document` is KOReader's **partial MD5** of the
  file: MD5 over 1 KiB read at offsets 0, 1 KiB, 4 KiB, 16 KiB, … (1024 × 4ⁱ for i = 0…10),
  stopping at the end of the file. Readest keys books the same way (the server's Readest
  connector says so). The server can also hold a book under the MD5 of its **filename** (another
  device setting) and merges the two when it sees both, listing the extras in `aliases`.

Everything above is from the documentation. **Stage 1 starts by confirming the shapes on the
owner's account** (counts and field names only), before anything relies on them.

## How a server book finds its library book

1. **By fingerprint (automatic).** The scan's deep pass computes each ebook file's partial MD5 and
   stores it (`files.reader_md5`, new migration; a new stage in `STAGE_VERSIONS`, so the next
   scan fills it). It reads 12 KiB at most per file through `scan/guard.ts`, so a file is only
   read when a fresh attribute check says it's present. Audio files are skipped. The filename MD5
   needs no read and is worked out when matching. A server book whose `document` or any `aliases`
   equals one of a file's fingerprints belongs to that file's item. This only works when the copy
   on the device is **byte for byte** the copy on the drive; Stage 1 measures how often that holds.
2. **By the owner (confirmed once).** A server book with no fingerprint match, but whose title and
   author look like a library book (the same comparison the history import uses: `titleCompareKey`
   and `samePerson`), is offered as **"Is this your book?"**. The owner says Same book or Not this
   book; the answer is remembered and never asked again for that fingerprint. Fuzzy titles never
   attach progress on their own (PLAN.md: "Fuzzy titles never reattach progress").
3. **Otherwise it's "Not in your library".** Listed and left alone (R6).

## Applying progress (R2)

A pure function in `server/src/lib/readerProgress.ts` decides, from the book's current
`user_item` row and the server's answer, what (if anything) changes. Tested on its own.

- **Percentage to bucket.** Thresholds in `config.ts` with their reasons (and a row in PLAN.md
  §20): below 1% nothing (opened, not read); 1–10% Sampled; 10–40% Into it; 40–75% Halfway;
  75–98% Nearly done; 98% and above (or `status` = `finished`) goes to the review page instead
  (R3). These numbers are assumptions; the owner's review will tune them.
- **Forward only.** It applies only when the reader's bucket is above the app's, the app's bucket
  is Not started up to Nearly done, and the reader's `timestamp` is **newer** than
  `user_item.progress_at`. A hand edit made after the last sync always wins.
- **Never touched:** Finished, Did not finish, rating, note, triage, shortlist. A finished book read
  again on the device stays Finished (re-reads can be a later question).
- **Started date.** Filled only when the app has none: the server's manual start date is `exact`;
  a start worked out from the first sync is `approximate`, because CrossPoint syncs when the owner
  asks it to, not every page. Never today's date as a stand-in.
- **Recently read.** The newest device timestamp is kept as its own fact. "Still reading?" uses
  the later of it and `progress_at`, so a book read on the X4 last week isn't flagged as untouched.
- **Undo.** Every automatic change is written to a log (`reader_applied`: item, before, after,
  when, which server book). The review page shows the last 30 days with Undo per change. Undo puts
  the old values back if the book hasn't been edited since (as merge/split undo does), and that
  server position isn't applied again; a later, further position is.
- **Comics** follow the same rule for their own progress. "Next issue to read" and "Last completed
  issue" aren't touched (a percentage in one issue says nothing about the run).
- After applying changes, nothing else needs rebuilding: progress doesn't feed `syncSeries`.

## The review page: "From your reader" (R3, R5, R6)

A page of its own in the navigation, **From your reader**, with a count of what's waiting (the
same style as Needs review). It's where the owner answers many questions quickly. Four tabs, each
with its count:

### 1. To confirm (finished and did-not-finish)

Books the server says are finished (≥ 98% or marked finished) and books marked Did not finish in
the CrossPoint Sync app, for books in the library.

Each row is one line, so 20 fit on a screen:

```
[ ] [cover] Title — Author        ███████████▉ 99%   X4 · last read 2 Dec   Finished on [2 Dec 2026] (about)   [Finished] [Not yet] [Did not finish]
```

- **Finished on** is prefilled from the server (exact if typed there, else "about") and can be
  changed in place before confirming. Started date shown when known.
- **Answer many at once:** a checkbox on every row, **Select all**, and a bar at the top:
  **Mark 12 selected as finished**. It opens a short preview ("12 books will be marked Finished,
  with these dates") before anything changes, then shows **Undo** for the whole batch, as
  bulk triage does.
- **Not yet** keeps the book at Nearly done and hides it until the server reports a newer
  position. **Did not finish** opens the usual reason choice.
- Filter chips: **All · 100% · 98–99% · Marked on the server**; sorted by last read, newest first.
- Keyboard: Tab moves through rows, Space ticks, and the bar's button works with Enter. Phone
  layout stacks each row in two lines, with the buttons underneath.

### 2. Is this your book?

Server book on the left (title, author, filename, last read), suggested library book on the right
(title, author, its file name, cover). Buttons: **Same book** · **Not this book** · **Choose
another…** (the usual book search). Same select-and-confirm bar for answering several at once
("Confirm 5 selected matches", with a preview). A confirmed match is used from then on and its
progress is applied by the forward-only rule.

### 3. Not in your library

Every server book with no match: library loans and other books the owner doesn't own (R6). A plain
list (title, author, percentage, device, last read) with one action, **It's in my library…**, which
opens the book search to attach it. The page says plainly: _"These books aren't in your library.
They stay out of your library, Stats and recommendations."_ Nothing here is ever added to the
library.

### 4. Recent changes

What the app moved forward on its own in the last 30 days: "Halfway → Nearly done, from your X4,
3 Dec", with **Undo** on each.

The header shows **Last checked 10 min ago · Check now**, and any connection problem in plain words.

## Settings: "Reading devices"

A card in Settings:

- **Server address** (prefilled `https://sync.crosspointreader.com`), **Username**, **Password**,
  **Test and save**. The password is turned into its MD5 key at once and only the key is kept, in
  the `secrets` table (never settings, backups or Diagnostics). The plain password is never stored.
- Once connected: _"312 books on your sync server · 140 found in your library · 2 to confirm ·
  170 not in your library."_ **Check now**, **Turn off** (forgets the key and the downloaded
  server data; the owner's answers and applied changes stay).
- A line saying the app only reads from the server and never changes it.

## How often it asks the server

One polite client in `server/src/sources/` (rate limit, cache, circuit breaker, as the other
sources), with these numbers in `config.ts`:

- **Full list** every 15 minutes while the app is running, on connect and on Check now (built in
  stage 2 instead of the changes feed: at this size the full list is one or two requests and
  never misses anything).
- **Dates** (`stats/activity/books`) only for matched books with no start date, once each, 50 per
  request.
- **Only GET requests.** A test checks the client can't send anything else (R4). The server's key
  could delete data, so this matters.

## Storage

- `files.reader_md5` (fingerprint), filled by the deep pass.
- `reader_documents`: the server's answer per fingerprint (aliases, title, author, filename,
  percentage, device, timestamp, status, dates with manual flags, last seen). **Server data, not
  owner data:** it's on the backup's exclusion list, because it can be downloaded again.
- `reader_matches`: the owner's answers (fingerprint → item, or "not this book" / "not in my
  library"). **Owner data: backed up** and given a row in the restore regression test.
- `reader_applied`: the change log behind Undo and Recent changes. Backed up.
- Sync state (cursor, last full list, last error) in `settings`.

The export, the full snapshot and Diagnostics follow the existing rules. Diagnostics shows counts
only: books on the server, matched by fingerprint / by the owner, not in the library, waiting to
confirm, applied in 30 days, last check and its result. Never titles.

## Stages

### Stage 1: connect and measure (no progress changes yet)

Migration, fingerprints in the deep pass, the client, the Settings card, the full list download,
fingerprint matching, and the counts in Settings and Diagnostics. Tests replay invented
`fixtures/sources/crosspoint/` answers built from the documented shapes, plus files with known
partial MD5s worked out in the test. **Owner check R-A1** below: connect, then report the counts.
If few books match by fingerprint, the copies on the devices differ from the drive's, and the plan
leans on owner-confirmed matches; that's decided from the numbers, not guessed now.

#### Built (2026-12-04)

- **Fingerprints:** `readerMd5` / `readerFilenameMd5` in `scan/formats/hash.ts`. The deep pass has
  a new stage `reader_md5` (version 1) for every non-audio file: a file whose details are read gets
  it from that same read; others (light formats such as MOBI, files read before this stage
  existed) get a 12 KiB read through the guard. A damaged file still gets one (a reader may open
  it). A changed file loses it in the light pass, like its other hashes. Migration 026 adds
  `files.reader_md5` and `reader_documents`.
- **Client:** `sources/readerSync.ts`, on the shared polite client (`ClientName` adds
  `readersync`; it is never a lookup source). Only GETs, never cached; `x-auth-user` and the MD5
  key. `normaliseServerUrl` adds https and refuses plain http except to this PC or the home
  network. Shapes are from CrossPoint Sync's docs; fixtures `fixtures/sources/readersync-*.json`
  are invented.
- **Matching and counts:** `lib/readerDevices.ts`. `readerMatches` works matches out when asked
  (fingerprint, else filename MD5; a fingerprint in two books counts for neither); nothing about a
  match is stored. Counts include "same file name, different file", the sign that the device's copy
  differs from the drive's. The list is replaced on each good check; a failed check keeps the last
  one and says why. Downloaded on connect, on Check now and once a day while the app runs.
- **Settings → Reading devices** (`web/src/pages/ReaderDevices.tsx`) and a Diagnostics card and
  report lines (host, counts, the list's field names and status words; never titles or the
  username). The password is turned into its MD5 key at once; only the key is kept, in `secrets`.
- **Checked on the owner's account (R-A1, 2026-12-04), on Windows:** connected to CrossPoint
  Sync; after a full scan (3,987 files fingerprinted), the server listed 1 book and it was **found
  in the library by fingerprint** (binary matching; the device's copy is byte-identical to the
  drive's). Before the scan the same book showed as "same file name, different file", as expected
  with no fingerprints yet. One book is a small sample: Stage 2 keeps the counts visible so more
  books can confirm it. Also found: Settings kept saying "Checking now…" after a check (fixed in
  0.8.1).

### Stage 2: forward-only progress

The pure rules (with sentence tests covering every rule above), start dates, "recently read" for
Still reading?, the change log and Undo.

#### Built (2026-12-04)

- **Rules:** `lib/readerProgress.ts` (pure): `bucketFor` (`READER_BUCKETS` in `config.ts`),
  `decideProgress`, `readerStartDate`. 98% and above stops at Nearly done (the finish waits for
  the owner, R3, and for the stage 3 page).
- **Applying:** `lib/readerApply.ts`. `applyReaderProgress` runs after every check and every scan,
  one transaction: the furthest position per library book (ties: the newest), positions in the
  server's history only are skipped, a book matched to two library books is skipped. It also
  rebuilds `reader_item_activity` (the newest position per book: derived, not backed up), which
  the book page ("On your reading device…") and Still reading? read. `readerMatches` moved here.
- **Start dates:** `stats/activity/books` is asked, 50 ids a request, only for matched books with
  no start date in the app, once each (an id the server said nothing for is remembered as asked).
  A failure there is logged and never fails the check.
- **Log and Undo:** migration 027, `reader_applied` (backed up, a row in the restore regression).
  Settings → Reading devices lists the last 30 days with **Undo**; it works while the book is as
  the change left it (`updated_at` unchanged), else a plain 409. An undone position isn't applied
  again; a further one is. Turn off keeps the progress already moved and the log.
- **How often:** the full list every 15 minutes while the app runs (checked every 5), on connect
  and on Check now. Not the changes feed: one list of a few hundred books is one or two requests,
  and it can't miss anything, so the cursor isn't worth its state.
- **Checked on the owner's account (R-A2, 2026-12-04), on Windows:** a book read on the X4 and
  synced moved forward after Check now. The owner noticed the server keeps showing the furthest
  point reached, never an earlier one; whether that is CrossPoint Sync's rule or a device setting
  isn't known. It doesn't matter here: the app takes the furthest position anyway and never moves
  a book back.

### Stage 3: the "From your reader" page

The four tabs, select-and-confirm with preview and Undo, the phone layout, and `npm run
screenshots` pages (light and dark, desktop and phone) with demo data.

#### Built (2026-12-04)

- **Page:** `web/src/pages/FromYourReader.tsx`, in the menu (with its count) only while a sync
  server is connected (`/api/state` `readerWaiting`, null otherwise). Tabs by `?tab=`: To confirm,
  Is this your book?, Not in your library, Recent changes. "Last checked · Check now" at the top.
- **To confirm:** `finishCandidates` in `lib/readerApply.ts`: matched library books, not Finished or
  Did not finish in the app, where a device is at `READER_FINISHED` (98%, config) or the server
  says `finished`; or whose newest server status is `dnf`. Finish date: the server's `finished_at`
  (exact if typed there), else the day of the sync that saw it at the end (approximate); the owner
  can change it in place (then exact); no date stays unknown. Chips: All, 100%, 98–99%, Marked on
  the server. Select all and "Mark N selected as finished…" with a preview; each row also answers
  on its own: Finished, Not yet (`reader_finish_answers`: hidden until a newer position), Did not
  finish… (the usual reasons, or none). Answers go through `validatePatch`/`applyUserPatch`, in
  one transaction: one bad answer changes nothing; a book no longer waiting is a 409.
- **Is this your book?:** `lib/readerReview.ts`. Unmatched server books whose title (and author,
  when both name one) match library books (`itemsWithTitle`, as the history and store imports
  do), and server books whose file is in more than one book; at most three suggestions, the
  library book's file name shown. Same book / Not this book / None of these / Choose another…
  (the book search), and "Confirm N selected matches…" with a preview. Answers live in
  `reader_matches` (migration 028, backed up; item ids resolved through `id_aliases`, so a merge
  keeps them). An owner match wins over a fingerprint and counts as `byOwner`; its progress is
  applied at once, as part of the same Undo.
- **Not in your library:** every other server book, with "It's in my library…" (book search).
  Nothing here becomes a library book (R6).
- **Undo:** every page action is one batch (`reader_applied.batch_id`, `kind` progress / finished /
  dnf; `reader_matches.batch_id`; `reader_finish_answers.batch_id`). `POST
/api/reader-devices/batches/:id/undo` takes back what still applies and says how many books were
  edited since and left alone.
- **Dates:** `documentsNeedingActivity` now asks for books with no start date and books waiting to
  be confirmed, once per position (`reader_documents.activity_at`), and keeps `finished_at` and
  `finish_manual` too.
- **Settings and Diagnostics** show matches made by the owner and what's waiting.
- **Not checked on the owner's account yet:** R-A2b below.

### Later, only if asked

A plain KOReader sync server (one request per book, by fingerprint) if the owner ever leaves
CrossPoint Sync. Reading time from the server's stats. Highlights. Re-reads of finished books.

## Owner checks

- **R-A1 (after Stage 1):** In Settings → Reading devices, enter the server address, username and
  password, press **Test and save**, then run a scan with the E: drive plugged in. Tell me the
  numbers the card shows (books on the server, found in your library, not in your library). No
  titles needed.
- **R-A2 (after Stage 2):** Read a little on the X4 and sync it, press **Check now**, and see the
  book move forward (Settings → Reading devices lists it; its page says where the device is). Undo
  it, check again, and see it stay put.
- **R-A2b (after Stage 3):** Confirm one finished book on the "From your reader" page, then Undo
  it. If a book you own shows under "Is this your book?" or "Not in your library", match it.
- **R-A3:** The Windows checks with the other open ones in `docs/owner-checklist.md`.
