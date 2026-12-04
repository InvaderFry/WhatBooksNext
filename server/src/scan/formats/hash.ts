import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { PARTIAL_HASH_CHUNK } from '../../config.ts';

/**
 * Fingerprints (PLAN.md §20): the partial hash is SHA-256 over the size and the first and last
 * 64 KB — cheap. The full hash is SHA-256 of the whole file, read as a stream so memory stays
 * flat however large the file is.
 */
export function partialHash(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const h = createHash('sha256');
    h.update(`size:${size}\n`);
    const head = Buffer.alloc(Math.min(PARTIAL_HASH_CHUNK, size));
    fs.readSync(fd, head, 0, head.length, 0);
    h.update(head);
    if (size > PARTIAL_HASH_CHUNK) {
      const tailLen = Math.min(PARTIAL_HASH_CHUNK, size - PARTIAL_HASH_CHUNK);
      const tail = Buffer.alloc(tailLen);
      fs.readSync(fd, tail, 0, tailLen, size - tailLen);
      h.update(tail);
    }
    return h.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function fullHash(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

/**
 * KOReader's "partial MD5" (frontend/util.lua `partialMD5`), the book id that KOReader, CrossPoint
 * and Readest send to a sync server when document matching is "binary" (reading devices plan):
 * MD5 over 1 KiB read at offset 0, then at 1024 × 4^i for i = 0…10, stopping at the end of the
 * file. (KOReader's loop starts at i = -1; LuaJIT's lshift(1024, -2) wraps to 0, hence offset 0.)
 * The last sample may be short. At most 12 KiB is read, whatever the file's size.
 */
export function readerMd5(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const h = createHash('md5');
    for (const at of READER_MD5_OFFSETS) {
      if (at >= size) break;
      const sample = Buffer.alloc(Math.min(1024, size - at));
      fs.readSync(fd, sample, 0, sample.length, at);
      h.update(sample);
    }
    return h.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/** The most a fingerprint reads: twelve 1 KiB samples. */
export const READER_MD5_MAX_BYTES = 12 * 1024;

export const READER_MD5_OFFSETS = [0, ...Array.from({ length: 11 }, (_, i) => 1024 * 4 ** i)];

/** The id a device sends when its document matching is "filename": MD5 of the file's name. */
export function readerFilenameMd5(name: string): string {
  return createHash('md5').update(name, 'utf8').digest('hex');
}
