// Downloads watcher: a file can arrive from a client Shelfarr did not grab, or
// from a person copying something in. A settled file whose name clearly points
// at one book is filed on its own; anything less certain waits in a review
// queue, so nothing is guessed at silently.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { backupState } from './backup.js';
import { hasBookExtension } from './paths.js';
import { guessFromPath, listCandidates, applyManualImportBatch } from './manual.js';

const SKIP = new Set(['_unmatched', '.shelfarr-extract']);
// A file is settled once its name and size have stopped changing. The watcher
// looks every few seconds, so a finished download moves to the library right
// away instead of waiting minutes.
const MIN_AGE_MS = Math.max(0, Number(process.env.REVIEW_MIN_AGE_MS || 5_000));
const CHECK_MS = Math.max(2_000, Number(process.env.REVIEW_CHECK_MS || 5_000));
const LIMIT = Math.max(1, Number(process.env.REVIEW_LIMIT || 500));
const AUTO_IMPORT_LIMIT = Math.max(1, Number(process.env.AUTO_IMPORT_LIMIT || 25));

async function walk(root, limit = LIMIT) {
  const files = [];
  const stack = [root];
  while (stack.length && files.length < limit) {
    const dir = stack.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && hasBookExtension(full)) files.push(full);
    }
  }
  return files;
}

// The signature (total size and newest write time) of every candidate at the
// last look. A file that changed since then is still arriving and stays put.
const lastSignature = new Map();

/**
 * The size and newest write time of a candidate. An audiobook folder is one
 * candidate, so every track counts: a track still being written changes the
 * total and keeps the book in downloads for one more look.
 */
async function inspectCandidate(file) {
  let size = 0;
  let mtimeMs = 0;
  let seen = false;
  for (const entry of file.paths?.length ? file.paths : [file.path]) {
    const stat = await fsp.stat(entry).catch(() => null);
    if (!stat) continue;
    size += stat.size;
    mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
    seen = true;
  }
  // A path that is gone is still handed to the importer, which reports why.
  if (!seen) return { size: Number(file.size || 0), mtimeMs: Number(file.mtimeMs || 0) };
  return { size, mtimeMs };
}

/**
 * Files a person would file without thinking: the name points at exactly one
 * book the library holds, or at one work the metadata sources know. Those are
 * imported. The rest still wait for a person. One setting turns this off.
 */
export async function autoImportDownloads({
  minAgeMs = MIN_AGE_MS, list = listCandidates, apply = applyManualImportBatch,
} = {}) {
  const settings = getSettings();
  if (String(settings.autoImportDownloads ?? 'true') !== 'true') return { imported: 0, failed: 0, results: [] };
  if (!settings.downloadsFolder) return { imported: 0, failed: 0, results: [] };

  const listed = await list();
  const present = new Set((listed.files || []).map((file) => path.resolve(file.path)));
  const items = [];
  for (const file of listed.files || []) {
    // Only a file the candidate scan was sure about; a doubt means review.
    if (!file.confident || !file.target) continue;
    const key = path.resolve(file.path);
    const { size, mtimeMs } = await inspectCandidate(file);
    const signature = `${size}:${Math.round(mtimeMs)}`;
    const before = lastSignature.get(key);
    lastSignature.set(key, signature);
    // A file that grew or was written since the last look is still arriving.
    // Two looks must see the same file before it moves.
    if (before !== undefined && before !== signature) continue;
    if (Date.now() - mtimeMs < minAgeMs) continue;
    // A file already on the review list is still imported. Only a dismissal is
    // a person's answer, and that one is kept.
    if (get('SELECT dismissed_at FROM review_queue WHERE path = ?', key)?.dismissed_at) continue;
    items.push({ path: file.path, paths: file.paths, bookId: file.target.bookId, work: file.target.work });
    if (items.length >= AUTO_IMPORT_LIMIT) break;
  }
  // Files that have left downloads do not need a remembered size.
  for (const key of [...lastSignature.keys()]) if (!present.has(key)) lastSignature.delete(key);
  if (!items.length) return { imported: 0, failed: 0, results: [] };

  const batch = await apply(items);
  for (const result of batch.results) {
    if (!result.ok) {
      // The file stays on the review list with the reason, so the cause can be
      // fixed without reading the container log.
      console.error('[autoimport]', result.path, result.error);
      const stat = await fsp.stat(result.path).catch(() => null);
      run(`INSERT INTO review_queue(path, size, format, discovered_at, auto_error) VALUES(?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET auto_error = excluded.auto_error`,
        path.resolve(result.path), stat?.size || 0, path.extname(result.path).slice(1).toLowerCase(), now(),
        String(result.error || 'Automatic import failed'));
      continue;
    }
    // Mark the download handled, so a kept copy (hardlink or copy mode) and a
    // file that was already waiting are not offered again.
    run(`INSERT INTO review_queue(path, size, format, discovered_at, dismissed_at, auto_error) VALUES(?,?,?,?,?,NULL)
      ON CONFLICT(path) DO UPDATE SET dismissed_at = excluded.dismissed_at, auto_error = NULL`,
      path.resolve(result.path), 0, path.extname(result.path).slice(1).toLowerCase(), now(), now());
  }
  if (batch.imported) {
    logEvent('imported', 'Downloads',
      `${batch.imported} finished download${batch.imported === 1 ? '' : 's'} filed automatically`);
  }
  return { imported: batch.imported, failed: batch.failed, results: batch.results };
}

/**
 * Notices files in downloads that no book owns and that nobody has touched for a
 * while. Rows disappear when the file is imported or removed; a dismissed row is
 * kept so the same file is not offered again.
 */
export async function scanDownloadsForReview({ minAgeMs = MIN_AGE_MS } = {}) {
  const root = getSettings().downloadsFolder;
  if (!root) return { found: 0, added: 0, removed: 0 };

  const onDisk = await walk(root);
  const present = new Set(onDisk.map((file) => path.resolve(file)));
  const known = new Set(all('SELECT path FROM book_files').map((row) => path.resolve(row.path)));
  const queued = new Map(all('SELECT * FROM review_queue').map((row) => [path.resolve(row.path), row]));

  let added = 0;
  let removed = 0;
  for (const file of onDisk) {
    const resolved = path.resolve(file);
    if (known.has(resolved)) continue;
    if (queued.has(resolved)) continue;
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat) continue;
    if (Date.now() - stat.mtimeMs < minAgeMs) continue;
    run('INSERT OR IGNORE INTO review_queue(path, size, format, discovered_at) VALUES(?,?,?,?)',
      resolved, stat.size, path.extname(file).slice(1).toLowerCase(), now());
    added += 1;
  }

  // Imported or deleted files leave the queue; a dismissed file that is still
  // there keeps its dismissal.
  for (const [resolved, row] of queued) {
    if (present.has(resolved) && !known.has(resolved)) continue;
    run('DELETE FROM review_queue WHERE id = ?', row.id);
    removed += 1;
  }

  if (added) logEvent('review', 'Downloads', `${added} new file${added === 1 ? '' : 's'} waiting for review`);
  return { found: onDisk.length, added, removed };
}

/** Files waiting for a person, newest last, with the guess the import screen uses. */
export function pendingReview() {
  const root = getSettings().downloadsFolder || '';
  return all('SELECT * FROM review_queue WHERE dismissed_at IS NULL ORDER BY discovered_at ASC')
    .map((row) => ({
      ...row,
      relative: root ? path.relative(root, row.path) : row.path,
      guess: root ? guessFromPath(row.path, root) : { title: path.basename(row.path), author: '' },
    }));
}

/** Stops offering one file. The row stays so the watcher does not add it back. */
export function dismissReview(id) {
  const row = get('SELECT * FROM review_queue WHERE id = ?', Number(id));
  if (!row) return false;
  run('UPDATE review_queue SET dismissed_at = ? WHERE id = ?', now(), row.id);
  return true;
}

export function startReviewWorker() {
  const tick = async () => {
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) return;
    try {
      // File what is certain first; the rest of the walk becomes the queue.
      await autoImportDownloads();
      await scanDownloadsForReview();
    } catch (err) {
      console.error('[review]', err.message);
    }
  };
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, Number(process.env.REVIEW_START_DELAY_MS || 10_000));
  kickoff.unref?.();
  return timer;
}
