import { READER_BUCKETS } from '../config.ts';
import { todayLocal } from '../util.ts';

/**
 * Reading devices, stage 2 (docs/plans/reading-device-sync.md): what a device's position does to
 * a book's progress. Pure. Owner decision R2: automatic and forward only. Never backward, never
 * out of Finished or Did not finish, never over a hand edit made after the position was saved,
 * and never to Finished (R3: the owner confirms finishes).
 */

export const READER_ORDER = [
  'not_started',
  'sampled',
  'into_it',
  'halfway',
  'nearly_done',
] as const;
export type ReaderBucket = (typeof READER_ORDER)[number];

const rank = (p: string) => READER_ORDER.indexOf(p as ReaderBucket);

/** The bucket a percentage (0..1) reaches, or null for "nothing to say" (unknown, or under 1%). */
export function bucketFor(percentage: number | null): Exclude<ReaderBucket, 'not_started'> | null {
  if (percentage === null || !Number.isFinite(percentage)) return null;
  if (percentage >= READER_BUCKETS.nearly_done) return 'nearly_done';
  if (percentage >= READER_BUCKETS.halfway) return 'halfway';
  if (percentage >= READER_BUCKETS.into_it) return 'into_it';
  if (percentage >= READER_BUCKETS.sampled) return 'sampled';
  return null;
}

export interface ReaderDecisionInput {
  /** The book's progress in the app now. */
  progress: string;
  /** When the app's progress last changed (ISO), or null. */
  progressAt: string | null;
  /** The device's position. */
  percentage: number | null;
  /** When the device saved it, Unix seconds. */
  readAt: number | null;
  /** The bucket of the book's last automatic change, when the owner undid it. */
  undoneTo: string | null;
}

/** The bucket to move the book to, or null to leave it. */
export function decideProgress(i: ReaderDecisionInput): ReaderBucket | null {
  const target = bucketFor(i.percentage);
  if (!target) return null;
  const now = rank(i.progress);
  // Finished, Did not finish and anything unknown are left alone.
  if (now < 0 || rank(target) <= now) return null;
  // Without a time we can't tell the position from a hand edit made after it.
  if (i.readAt === null) return null;
  if (i.progressAt !== null) {
    const edited = Date.parse(i.progressAt);
    if (Number.isFinite(edited) && i.readAt * 1000 <= edited) return null;
  }
  // An undone change isn't made again; a position further on is.
  if (i.undoneTo !== null && rank(target) <= rank(i.undoneTo)) return null;
  return target;
}

/**
 * A start date from the server: the day, in the owner's calendar. Typed on the server: exact.
 * Worked out from the first sync: approximate, because a device syncs when asked, not on every
 * page. Unknown stays unknown.
 */
export function readerStartDate(
  startedAt: number | null,
  manual: boolean,
): { value: string; precision: 'exact' | 'approximate' } | null {
  if (startedAt === null || startedAt <= 0) return null;
  return {
    value: todayLocal(new Date(startedAt * 1000)),
    precision: manual ? 'exact' : 'approximate',
  };
}
