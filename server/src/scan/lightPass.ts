import path from 'node:path';
import { EXTENSION_FORMATS, MAX_SCAN_DEPTH } from '../config.ts';
import type { DB } from '../db/database.ts';
import { audioBooksInDirectory, inAudiobookDirs, isAudioExt } from '../identify/audiobook.ts';
import { PARSER_VERSION, parseFilename } from '../identify/filename.ts';
import { availabilityFromAttributes, type Platform } from '../platform/types.ts';
import { newId, nowIso, parseJson } from '../util.ts';
import { audiobookDirsOf, resolveFolderRoot, type FolderRow } from './folders.ts';

/**
 * The light pass (PLAN.md §9.2): lists every reachable folder and records names, paths, sizes,
 * dates and availability without reading file contents. The filename parser runs here.
 *
 * Missing files (§9.3): a file becomes `missing` only if its own directory was completely
 * listed in this scan and the file wasn't there — or an ancestor was completely listed and the
 * directory itself is gone. Anything in a directory that wasn't listed (access error, drive
 * unplugged mid-scan, cancel) is left exactly as it was and flagged `stale`.
 */

export interface CancelToken {
  cancelled: boolean;
}

export interface FolderScanSummary {
  folderId: string;
  status: 'completed' | 'partial' | 'cancelled' | 'unreachable';
  dirsListed: number;
  dirErrors: number;
  linksSkipped: number;
  /** Folders nested past MAX_SCAN_DEPTH, so not scanned. A count only, never their names. */
  dirsTooDeep: number;
  filesSeen: number;
  newFiles: number;
  missing: number;
  stale: number;
  returned: number;
  /** Files whose names were read again because the parser improved. */
  reparsed: number;
  ignoredByType: Record<string, number>;
}

export interface FoundFile {
  relPath: string;
  relDir: string;
  name: string;
  ext: string;
  format: string;
  size: number;
  modifiedMs: number | null;
  createdMs: number | null;
  attributes: number | null;
  availability: 'present' | 'placeholder' | 'unknown';
  /** An audio file: the book it is a part of (its name is parsed, not the file's). */
  bookName?: string;
  bookDir?: string;
}

interface ExistingFile {
  id: string;
  rel_path: string;
  rel_dir: string;
  size: number;
  modified_ms: number | null;
  availability: string;
  stale: number;
  name: string;
  stages: string;
  compare_key: string;
  book_dir: string | null;
}

/**
 * A file's format from its name. Audio counts only where the owner said audiobooks are
 * (`audio`), so music in other folders is never listed.
 */
export function formatForName(name: string, audio = false): { ext: string; format: string } | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  const format = EXTENSION_FORMATS[ext] ?? (audio && isAudioExt(ext) ? 'audio' : undefined);
  return format ? { ext, format } : null;
}

/** Says which book each audio file is a part of, directory by directory. */
export function nameAudiobooks(found: FoundFile[], rootName: string): void {
  const byDir = new Map<string, FoundFile[]>();
  for (const f of found) {
    if (f.format !== 'audio') continue;
    if (!byDir.has(f.relDir)) byDir.set(f.relDir, []);
    byDir.get(f.relDir)!.push(f);
  }
  for (const [dir, files] of byDir) {
    const books = audioBooksInDirectory(
      dir,
      files.map((f) => f.name),
      rootName,
    );
    for (const f of files) {
      const b = books.get(f.name)!;
      f.bookName = b.bookName;
      f.bookDir = b.bookDir;
    }
  }
}

/** What the filename parser reads: the file's name, or for audio the book's. */
const parsedNameOf = (f: FoundFile) => (f.bookName ? `${f.bookName}.${f.ext}` : f.name);

function parentDir(rel: string): string | null {
  if (rel === '') return null;
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i);
}

export async function lightScanFolder(
  db: DB,
  platform: Platform,
  folder: FolderRow,
  cancel: CancelToken,
  onProgress?: (s: FolderScanSummary) => void,
): Promise<FolderScanSummary & { reparsedFileIds?: string[] }> {
  const summary: FolderScanSummary = {
    folderId: folder.id,
    status: 'completed',
    dirsListed: 0,
    dirErrors: 0,
    linksSkipped: 0,
    dirsTooDeep: 0,
    filesSeen: 0,
    newFiles: 0,
    missing: 0,
    stale: 0,
    returned: 0,
    reparsed: 0,
    ignoredByType: {},
  };

  const root = await resolveFolderRoot(db, platform, folder);
  if (!root) {
    summary.status = 'unreachable';
    return summary;
  }

  const audioDirs = audiobookDirsOf(folder);
  const found: FoundFile[] = [];
  const completeDirs = new Set<string>();
  /** directory -> lowercase names of its child directories, as listed */
  const childDirs = new Map<string, Set<string>>();
  const stack: { abs: string; rel: string; depth: number }[] = [{ abs: root, rel: '', depth: 0 }];

  while (stack.length > 0) {
    if (cancel.cancelled) {
      summary.status = 'cancelled';
      break;
    }
    const { abs, rel, depth } = stack.pop()!;
    let entries;
    try {
      entries = await platform.listDirectory(abs);
    } catch {
      summary.dirErrors++;
      continue; // not completely listed: its files stay as they were
    }
    completeDirs.add(rel);
    summary.dirsListed++;
    const children = new Set<string>();
    childDirs.set(rel, children);
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) {
        children.add(e.name.toLowerCase());
        if (e.isLink) {
          summary.linksSkipped++;
          continue;
        }
        if (depth + 1 > MAX_SCAN_DEPTH) {
          summary.dirsTooDeep++;
          continue;
        }
        stack.push({ abs: path.join(abs, e.name), rel: childRel, depth: depth + 1 });
        continue;
      }
      if (e.isLink) continue;
      const fmt = formatForName(e.name, inAudiobookDirs(rel, audioDirs));
      if (!fmt) {
        const dot = e.name.lastIndexOf('.');
        const ext = dot > 0 ? e.name.slice(dot + 1).toLowerCase() : '(none)';
        summary.ignoredByType[ext] = (summary.ignoredByType[ext] ?? 0) + 1;
        continue;
      }
      found.push({
        relPath: childRel,
        relDir: rel,
        name: e.name,
        ext: fmt.ext,
        format: fmt.format,
        size: e.size,
        modifiedMs: e.modifiedMs,
        createdMs: e.createdMs,
        attributes: e.attributes,
        availability: platform.supportsPlaceholders
          ? availabilityFromAttributes(e.attributes)
          : 'present',
      });
    }
    summary.filesSeen = found.length;
    onProgress?.(summary);
  }
  if (summary.status !== 'cancelled' && summary.dirErrors > 0) summary.status = 'partial';

  nameAudiobooks(found, path.basename(folder.display_path) || 'Audiobooks');
  const reparsedFileIds = applyFolderListing(db, folder, found, completeDirs, childDirs, summary);
  return { ...summary, reparsedFileIds };
}

/** Writes one folder's listing to the database in a single transaction. */
export function applyFolderListing(
  db: DB,
  folder: FolderRow,
  found: FoundFile[],
  completeDirs: Set<string>,
  childDirs: Map<string, Set<string>>,
  summary: FolderScanSummary,
): string[] {
  const now = nowIso();
  const reparsedFileIds: string[] = [];
  // Windows paths ignore case, so coverage is checked case-insensitively too: a folder renamed
  // from "CaseFolder" to "casefolder" is the same folder, completely listed.
  const completeLower = new Set([...completeDirs].map((d) => d.toLowerCase()));
  const childLower = new Map([...childDirs].map(([d, c]) => [d.toLowerCase(), c]));
  const existing = db
    .prepare(
      'SELECT id, rel_path, rel_dir, size, modified_ms, availability, stale, name, stages, compare_key, book_dir FROM files WHERE folder_id = ?',
    )
    .all(folder.id) as ExistingFile[];
  // Windows paths are case-insensitive; a rename that only changes case is the same file.
  const byPath = new Map(existing.map((f) => [f.rel_path.toLowerCase(), f]));
  const seen = new Set<string>();

  const insert = db.prepare(
    `INSERT INTO files (id, folder_id, rel_path, rel_dir, name, ext, format, size, created_ms, modified_ms,
       availability, stale, attributes, parsed, compare_key, quality_tag, edition_number, edition_note,
       stages, book_dir, first_seen_at, last_seen_at)
     VALUES (@id, @folder_id, @rel_path, @rel_dir, @name, @ext, @format, @size, @created_ms, @modified_ms,
       @availability, 0, @attributes, @parsed, @compare_key, @quality_tag, @edition_number, @edition_note,
       @stages, @book_dir, @now, @now)`,
  );
  const update = db.prepare(
    `UPDATE files SET rel_path = @rel_path, rel_dir = @rel_dir, name = @name, size = @size,
       created_ms = @created_ms, modified_ms = @modified_ms, availability = @availability, stale = 0,
       attributes = @attributes, last_seen_at = @now,
       stages = @stages,
       partial_hash = CASE WHEN @changed THEN NULL ELSE partial_hash END,
       full_hash = CASE WHEN @changed THEN NULL ELSE full_hash END,
       reader_md5 = CASE WHEN @changed THEN NULL ELSE reader_md5 END,
       -- A changed file is read afresh: what the old contents said no longer holds.
       metadata = CASE WHEN @changed THEN NULL ELSE metadata END,
       pdf_type = CASE WHEN @changed THEN NULL ELSE pdf_type END,
       pdf_type_evidence = CASE WHEN @changed THEN NULL ELSE pdf_type_evidence END,
       word_count = CASE WHEN @changed THEN NULL ELSE word_count END,
       page_count = CASE WHEN @changed THEN NULL ELSE page_count END,
       duration_seconds = CASE WHEN @changed THEN NULL ELSE duration_seconds END,
       problem = CASE WHEN @changed THEN NULL ELSE problem END,
       problem_detail = CASE WHEN @changed THEN NULL ELSE problem_detail END,
       excluded = CASE WHEN @changed THEN 0 ELSE excluded END
     WHERE id = @id`,
  );
  // The filename parser improved since this file was read: read its name again (§9.2 "Refresh").
  const reparse = db.prepare(
    `UPDATE files SET parsed = @parsed, compare_key = @compare_key, quality_tag = @quality_tag,
       edition_number = @edition_number, edition_note = @edition_note, book_dir = @book_dir
     WHERE id = @id`,
  );
  const markMissing = db.prepare(
    "UPDATE files SET availability = 'missing', stale = 0 WHERE id = ?",
  );
  const markStale = db.prepare('UPDATE files SET stale = 1 WHERE id = ?');
  const dirScan = db.prepare(
    'INSERT INTO directory_scans (folder_id, rel_dir, listed_at) VALUES (?, ?, ?) ON CONFLICT (folder_id, rel_dir) DO UPDATE SET listed_at = excluded.listed_at',
  );

  db.transaction(() => {
    for (const f of found) {
      const key = f.relPath.toLowerCase();
      seen.add(key);
      const old = byPath.get(key);
      if (old) {
        const changed = old.size !== f.size || old.modified_ms !== f.modifiedMs;
        // A placeholder that has been downloaded gets a deep pass even if size/date are the same (§9.2).
        const becamePresent = old.availability !== 'present' && f.availability === 'present';
        if (old.availability === 'missing') summary.returned++;
        update.run({
          id: old.id,
          rel_path: f.relPath,
          rel_dir: f.relDir,
          name: f.name,
          size: f.size,
          created_ms: f.createdMs,
          modified_ms: f.modifiedMs,
          availability: f.availability,
          attributes: f.attributes,
          now,
          stages: JSON.stringify({
            ...(changed || becamePresent ? {} : parseJson<Record<string, number>>(old.stages, {})),
            parse: PARSER_VERSION,
          }),
          changed: changed ? 1 : 0,
        });
        const oldParse = parseJson<Record<string, number>>(old.stages, {}).parse;
        // An audio file's book can change when files arrive beside it, so it is always checked.
        const parsed =
          oldParse !== PARSER_VERSION || old.name !== f.name || f.format === 'audio'
            ? parseFilename(parsedNameOf(f))
            : null;
        if (
          parsed &&
          (f.format !== 'audio' ||
            oldParse !== PARSER_VERSION ||
            old.compare_key !== parsed.compareKey ||
            (old.book_dir ?? '') !== (f.bookDir ?? ''))
        ) {
          reparse.run({
            id: old.id,
            parsed: JSON.stringify(parsed),
            compare_key: parsed.compareKey,
            quality_tag: parsed.quality ?? null,
            edition_number: parsed.editionNumber ?? null,
            edition_note: parsed.editionNote ?? null,
            book_dir: f.format === 'audio' ? (f.bookDir ?? '') : null,
          });
          reparsedFileIds.push(old.id);
        }
      } else {
        const parsed = parseFilename(parsedNameOf(f));
        insert.run({
          id: newId(),
          folder_id: folder.id,
          rel_path: f.relPath,
          rel_dir: f.relDir,
          name: f.name,
          ext: f.ext,
          format: f.format,
          size: f.size,
          created_ms: f.createdMs,
          modified_ms: f.modifiedMs,
          availability: f.availability,
          attributes: f.attributes,
          parsed: JSON.stringify(parsed),
          stages: JSON.stringify({ parse: PARSER_VERSION }),
          compare_key: parsed.compareKey,
          quality_tag: parsed.quality ?? null,
          edition_number: parsed.editionNumber ?? null,
          edition_note: parsed.editionNote ?? null,
          book_dir: f.format === 'audio' ? (f.bookDir ?? '') : null,
          now,
        });
        summary.newFiles++;
      }
    }

    for (const old of existing) {
      if (seen.has(old.rel_path.toLowerCase())) continue;
      if (isKnownAbsent(old.rel_dir.toLowerCase(), completeLower, childLower)) {
        if (old.availability !== 'missing') {
          markMissing.run(old.id);
          summary.missing++;
        } else if (old.stale) markMissing.run(old.id);
      } else {
        markStale.run(old.id);
        summary.stale++;
      }
    }

    for (const d of completeDirs) dirScan.run(folder.id, d, now);
    const complete = summary.status === 'completed';
    db.prepare(
      `UPDATE folders SET last_seen_at = ?, updated_at = ?,
         last_complete_scan_at = CASE WHEN ? THEN ? ELSE last_complete_scan_at END,
         first_complete_scan_at = CASE WHEN ? THEN COALESCE(first_complete_scan_at, ?)
           ELSE first_complete_scan_at END
       WHERE id = ?`,
    ).run(now, now, complete ? 1 : 0, now, complete ? 1 : 0, now, folder.id);
  })();
  summary.reparsed = reparsedFileIds.length;
  return reparsedFileIds;
}

/**
 * Is a file in `relDir` known to be gone? Yes if `relDir` itself was completely listed, or if
 * the nearest completely-listed ancestor no longer contains the next directory on the path.
 * All arguments are lowercase (paths compare case-insensitively); child names already are.
 */
export function isKnownAbsent(
  relDir: string,
  completeDirs: Set<string>,
  childDirs: Map<string, Set<string>>,
): boolean {
  if (completeDirs.has(relDir)) return true;
  let child = relDir;
  let parent = parentDir(relDir);
  while (parent !== null) {
    if (completeDirs.has(parent)) {
      const name = (parent === '' ? child : child.slice(parent.length + 1))
        .split('/')[0]!
        .toLowerCase();
      return !childDirs.get(parent)!.has(name);
    }
    child = parent;
    parent = parentDir(parent);
  }
  return false;
}
