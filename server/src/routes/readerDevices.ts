import type { Express } from 'express';
import type { DB } from '../db/database.ts';
import { recentReaderChanges, undoReaderChange } from '../lib/readerApply.ts';
import type { ReaderDevices } from '../lib/readerDevices.ts';
import { route } from './route.ts';

/**
 * Reading devices (docs/plans/reading-device-sync.md, stage 1): Settings → Reading devices. GET
 * requests never change anything (§6.3). The password is sent once, turned into its key at once,
 * and never returned.
 */
export function registerReaderDeviceRoutes(app: Express, db: DB, readers: ReaderDevices): void {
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
