import type { Express } from 'express';
import type { DB } from '../db/database.ts';
import { loadLibrary, type FolderReachability } from '../lib/library.ts';
import { recentReaderChanges, undoReaderChange } from '../lib/readerApply.ts';
import type { ReaderDevices } from '../lib/readerDevices.ts';
import {
  answerFinishes,
  answerMatches,
  readerReview,
  undoReaderBatch,
} from '../lib/readerReview.ts';
import { route } from './route.ts';

/**
 * Reading devices (docs/plans/reading-device-sync.md): Settings → Reading devices (stage 1), the
 * changes made from the devices with Undo (stage 2), and the "From your reader" page (stage 3).
 * GET requests never change anything (§6.3). The password is sent once, turned into its key at
 * once, and never returned.
 */
export function registerReaderDeviceRoutes(
  app: Express,
  d: { db: DB; readers: ReaderDevices; reach: () => Promise<FolderReachability> },
): void {
  const { db, readers } = d;
  // Stage 2: what the app moved forward on its own in the last 30 days, with Undo.
  app.get(
    '/api/reader-devices/changes',
    route(() => ({ changes: recentReaderChanges(db) })),
  );
  app.post(
    '/api/reader-devices/changes/:id/undo',
    route((req) => {
      undoReaderChange(db, String(req.params.id));
      return { changes: recentReaderChanges(db) };
    }),
  );

  // Stage 3: the "From your reader" page. The library books' own details come with it.
  app.get(
    '/api/reader-devices/review',
    route(async () => {
      const review = readerReview(db);
      const ids = [
        ...new Set([
          ...review.toConfirm.map((r) => r.itemId),
          ...review.toMatch.flatMap((r) => r.itemIds),
        ]),
      ];
      const fileName = db.prepare(
        `SELECT f.name FROM item_files x JOIN files f ON f.id = x.file_id
          WHERE x.item_id = ? ORDER BY x.is_primary DESC LIMIT 1`,
      );
      const items = Object.fromEntries(
        (ids.length ? loadLibrary(db, await d.reach(), ids).items : []).map((i) => [
          i.id,
          {
            id: i.id,
            title: i.title,
            creators: i.creators,
            kind: i.kind,
            coverFileId: i.coverFileId,
            coverItemId: i.coverItemId ?? null,
            progress: i.user.progress,
            fileName: (fileName.pluck().get(i.id) as string | undefined) ?? null,
          },
        ]),
      );
      return {
        summary: readers.summary(),
        ...review,
        items,
        changes: recentReaderChanges(db),
      };
    }),
  );
  app.post(
    '/api/reader-devices/finishes',
    route((req) => answerFinishes(db, req.body)),
  );
  app.post(
    '/api/reader-devices/matches',
    route((req) => answerMatches(db, req.body)),
  );
  app.post(
    '/api/reader-devices/batches/:id/undo',
    route((req) => undoReaderBatch(db, String(req.params.id))),
  );

  app.get(
    '/api/reader-devices',
    route(() => readers.summary()),
  );
  app.put(
    '/api/settings/reader-devices',
    route((req) => readers.connect((req.body ?? {}) as Record<string, unknown>)),
  );
  app.delete(
    '/api/settings/reader-devices',
    route(() => readers.disconnect()),
  );
  app.post(
    '/api/reader-devices/check',
    route(() => readers.check()),
  );
}
