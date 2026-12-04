import { describe, expect, it } from 'vitest';
import { bucketFor, decideProgress, readerStartDate } from './readerProgress.ts';

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const base = {
  progress: 'not_started',
  progressAt: null,
  percentage: 0.5,
  readAt: at('2026-12-01T10:00:00Z'),
  undoneTo: null,
};

describe('what a reading device’s position does to a book', () => {
  it('puts a percentage in a bucket, and says nothing under 1%', () => {
    expect(bucketFor(null)).toBeNull();
    expect(bucketFor(0.005)).toBeNull();
    expect(bucketFor(0.01)).toBe('sampled');
    expect(bucketFor(0.1)).toBe('into_it');
    expect(bucketFor(0.4)).toBe('halfway');
    expect(bucketFor(0.75)).toBe('nearly_done');
  });

  it('never goes past Nearly done, even at 100%: finishes are the owner’s to confirm', () => {
    expect(bucketFor(1)).toBe('nearly_done');
    expect(decideProgress({ ...base, percentage: 1 })).toBe('nearly_done');
  });

  it('moves forward only', () => {
    expect(decideProgress(base)).toBe('halfway');
    expect(decideProgress({ ...base, progress: 'halfway' })).toBeNull();
    expect(decideProgress({ ...base, progress: 'nearly_done' })).toBeNull();
  });

  it('leaves Finished and Did not finish alone', () => {
    expect(decideProgress({ ...base, progress: 'finished', percentage: 0.9 })).toBeNull();
    expect(decideProgress({ ...base, progress: 'dnf', percentage: 0.9 })).toBeNull();
  });

  it('yields to a hand edit made after the position was saved', () => {
    expect(decideProgress({ ...base, progressAt: '2026-12-02T00:00:00Z' })).toBeNull();
    expect(decideProgress({ ...base, progressAt: '2026-11-30T00:00:00Z' })).toBe('halfway');
  });

  it('does nothing when the position’s time is unknown', () => {
    expect(decideProgress({ ...base, readAt: null })).toBeNull();
  });

  it('doesn’t redo an undone change, but follows a position further on', () => {
    expect(decideProgress({ ...base, undoneTo: 'halfway' })).toBeNull();
    expect(decideProgress({ ...base, percentage: 0.8, undoneTo: 'halfway' })).toBe('nearly_done');
  });

  it('takes a typed start date as exact, a worked-out one as approximate, and none as unknown', () => {
    expect(readerStartDate(at('2026-11-20T12:00:00Z'), true)?.precision).toBe('exact');
    expect(readerStartDate(at('2026-11-20T12:00:00Z'), false)).toMatchObject({
      value: expect.stringMatching(/^2026-11-2[01]$/),
      precision: 'approximate',
    });
    expect(readerStartDate(null, false)).toBeNull();
    expect(readerStartDate(0, false)).toBeNull();
  });
});
