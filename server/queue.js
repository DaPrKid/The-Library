// Queue worker: polls download clients, imports completed releases into the library.
//
// Importing is a move, not a copy: once a download completes the file leaves the
// downloads folder and appears under the naming template. The source folder is
// only tidied up when it is left empty, so a shared client category can never be
// wiped by a successful import.
//
// A release is not always one book. An archive can hold several, so every book
// file found is matched against the queue row's book first and then against the
// books the library is still waiting for. Files nobody claims are kept rather
// than deleted: they belong to a book that is not in the library yet.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { getClientImpl } from './clients.js';
import { embedBookMetadata } from './embed.js';
import {
  buildImportPath, buildAudiobookDir, availablePath, hasBookExtension, isInside, libraryRoot, moveFile,
  placeFile, pruneEmptyDirs, sanitize,
} from './paths.js';
import { notify } from './notify.js';
import { backupState } from './backup.js';
import { translatePath } from './remotepaths.js';
import { queueMetadata } from './metafill.js';

const TICK_MS = Number(process.env.QUEUE_TICK_MS || 3000);
const MAX_ATTEMPTS = Math.max(1, Number(process.env.QUEUE_MAX_ATTEMPTS || 3));
const RETRY_BASE_MS = Number(process.env.QUEUE_RETRY_MS || 60_000);
// An archive with more than this many books is almost certainly not a release.
const MAX_IMPORT_FILES = Math.max(1, Number(process.env.QUEUE_MAX_ARCHIVE_BOOKS || 50));
// A zip is unpacked in memory, so its size and the size of each file inside it
// are capped: a large archive, or a zip bomb, must not end the process.
const MAX_ARCHIVE_MB = Math.max(1, Number(process.env.QUEUE_MAX_ARCHIVE_MB || 1024));
const MAX_ARCHIVE_BYTES = MAX_ARCHIVE_MB * 1024 * 1024;
const MAX_ENTRY_MB = Math.max(1, Number(process.env.QUEUE_MAX_ENTRY_MB || 512));
const MAX_ENTRY_BYTES = MAX_ENTRY_MB * 1024 * 1024;

// Import and organise share one definition of where a book belongs.
export { buildImportPath };

/** Retry delays grow so a flaky indexer or client is not hammered. */
export function retryDelayMs(attempt) {
  return Math.min(30 * 60_000, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

/** Every book file below `root`, breadth-first so top-level files win. */
async function collectBookFiles(root, limit = MAX_IMPORT_FILES) {
  const found = [];
  const stack = [root];
  while (stack.length && found.length < limit) {
    const dir = stack.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (found.length >= limit) break;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (hasBookExtension(entry.name)) found.push(full);
    }
  }
  return found;
}

async function findArchive(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.zip$/i.test(entry.name)) return full;
    }
  }
  return null;
}

/**
 * Some indexers hand over a zip rather than a book. Every book in it is taken
 * out and flattened into a scratch folder next to the archive, so a malformed
 * entry can never write outside it.
 */
async function extractArchive(archive) {
  const info = await fsp.stat(archive);
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`Archive is ${Math.round(info.size / 1048576)} MB; the limit is ${MAX_ARCHIVE_MB} MB (set QUEUE_MAX_ARCHIVE_MB to change it)`);
  }
  const dir = path.join(path.dirname(archive), `.shelfarr-extract-${Date.now()}`);
  await fsp.mkdir(dir, { recursive: true });
  const entries = unzipSync(new Uint8Array(await fsp.readFile(archive)), {
    // Only book files below the per-file cap are inflated at all.
    filter: (file) => file.originalSize <= MAX_ENTRY_BYTES && hasBookExtension(path.basename(file.name)),
  });
  let written = 0;
  for (const name of Object.keys(entries).sort()) {
    if (written >= MAX_IMPORT_FILES) break;
    const base = path.basename(name);
    if (!hasBookExtension(base)) continue;
    // Two folders in one archive can hold the same filename; keep both.
    let target = path.join(dir, base);
    for (let n = 2; fs.existsSync(target) && n < 1000; n += 1) {
      target = path.join(dir, `${path.parse(base).name} (${n})${path.extname(base)}`);
    }
    await fsp.writeFile(target, entries[name]);
    written += 1;
  }
  return { files: await collectBookFiles(dir), cleanup: [dir], archive };
}

/** Turns whatever the client reported into every book file it contains. */
async function resolveSources(sourcePath) {
  if (!sourcePath) return { files: [], cleanup: [], archive: null };
  let stat;
  try {
    stat = await fsp.stat(sourcePath);
  } catch {
    return { files: [], cleanup: [], archive: null };
  }

  if (stat.isFile()) {
    if (hasBookExtension(sourcePath)) return { files: [sourcePath], cleanup: [], archive: null };
    if (/\.zip$/i.test(sourcePath)) return extractArchive(sourcePath);
    return { files: [], cleanup: [], archive: null };
  }
  if (!stat.isDirectory()) return { files: [], cleanup: [], archive: null };

  const direct = await collectBookFiles(sourcePath);
  if (direct.length) return { files: direct, cleanup: [], archive: null };
  const archive = await findArchive(sourcePath);
  if (archive) return extractArchive(archive);
  return { files: [], cleanup: [], archive: null };
}

/** Lowercase, punctuation-free form used to compare filenames with titles. */
export function normaliseName(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * How strongly a filename suggests a title: every significant word of the title
 * must appear, and longer titles score higher because they are less ambiguous.
 */
export function titleScore(fileName, title) {
  const name = normaliseName(fileName);
  const words = normaliseName(title).split(' ').filter((word) => word.length >= 4);
  if (!words.length) return 0;
  const hits = words.filter((word) => name.includes(word)).length;
  return hits === words.length ? words.length : 0;
}

/** Moves files nobody claimed somewhere visible instead of deleting them. */
async function keepUnmatched(files, queueRow) {
  const root = getSettings().downloadsFolder;
  if (!root) return [];
  // In hardlink and copy modes the download stays where the client can seed it,
  // so an unmatched file is left beside its release instead of being moved.
  if ((getSettings().importMode || 'move') !== 'move') return files.map((file) => path.basename(file));
  const label = sanitize(queueRow.title || 'release').slice(0, 60) || 'release';
  const box = path.join(root, '_unmatched', `${Date.now()}-${label}`);
  const kept = [];
  for (const file of files) {
    try {
      const target = availablePath(path.join(box, path.basename(file)));
      await moveFile(file, target);
      kept.push(path.basename(target));
    } catch { /* leaving the file where it is beats losing it */ }
  }
  return kept;
}

/**
 * Where a file should end up. A multi-file audiobook becomes a folder named by
 * the template with its tracks inside; everything else is one file.
 */
function importTarget(book, author, { format, fileName, multiFile }) {
  if (book.media_type !== 'audiobook' || !multiFile) return buildImportPath(book, author, { format });
  return path.join(buildAudiobookDir(book, author), sanitize(fileName || `track.${format}`));
}

function recordImport(book, targetPath, size, format, previous) {
  const stamp = now();
  // One row per file: a new EPUB replaces the old EPUB but never the MOBI next to
  // it, and every track of an audiobook is its own row.
  run(
    `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(book_id, path) DO UPDATE SET size = excluded.size, format = excluded.format,
       quality = excluded.quality, added_at = excluded.added_at`,
    book.id, targetPath, size, format, 'default', stamp
  );
  if (previous && path.resolve(previous.path) !== path.resolve(targetPath)) {
    run('DELETE FROM book_files WHERE id = ?', previous.id);
  }
  run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
  logEvent('imported', book.title, `Imported ${path.basename(targetPath)} (${formatBytes(size)})`, book.id);
  return previous;
}

export async function importRelease(queueRow, sourcePath, formatHint) {
  const primary = get('SELECT * FROM books WHERE id = ?', queueRow.book_id);
  if (!primary) throw new Error('Book no longer exists in the library');

  const { files, cleanup, archive } = await resolveSources(sourcePath);
  const candidates = files.slice(0, MAX_IMPORT_FILES);
  if (!candidates.length) {
    for (const dir of cleanup) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error('The download finished but contained no book file');
  }

  // Books the shelf is still waiting for can be filled from the same archive.
  const pending = all(
    `SELECT b.*, a.name AS author_name, a.sort_name AS author_sort
       FROM books b JOIN authors a ON a.id = b.author_id
      WHERE b.id <> ? AND NOT EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = b.id)`,
    primary.id
  );

  // The release was grabbed for the primary book, so its best-scoring file goes
  // there first; everything else is matched against the waiting books.
  const plan = candidates
    .map((file) => ({ file, score: titleScore(file, primary.title) }))
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  const assignments = [];
  const used = new Set();
  const takenFormats = new Set();
  for (const { file, score } of plan) {
    const format = (path.extname(file).slice(1) || formatHint || 'epub').toLowerCase();
    // The primary book takes every matching format: an EPUB and a MOBI belong to
    // this book, and every track of an audiobook shares the mp3 format.
    if (score > 0 && (primary.media_type === 'audiobook' || !takenFormats.has(format))) {
      takenFormats.add(format);
      used.add(primary.id);
      assignments.push({ file, book: primary });
      continue;
    }
    let best = null;
    let bestScore = 0;
    for (const book of pending) {
      if (used.has(book.id)) continue;
      const value = titleScore(file, book.title);
      if (value > bestScore) { best = book; bestScore = value; }
    }
    if (best) {
      used.add(best.id);
      assignments.push({ file, book: best });
    } else {
      assignments.push({ file, book: null });
    }
  }
  // One file with a name nothing recognises is still this release's book.
  if (candidates.length === 1 && !used.has(primary.id)) {
    assignments[0] = { file: candidates[0], book: primary };
    used.add(primary.id);
  }

  const imported = [];
  const unmatched = [];
  let kept = [];
  let primaryTarget = null;

  try {
    for (const { file, book } of assignments) {
      if (!book) {
        unmatched.push(file);
        continue;
      }
      const author = get('SELECT * FROM authors WHERE id = ?', book.author_id);
      const format = (path.extname(file).slice(1) || formatHint || 'epub').toLowerCase();
      const multiFile = book.media_type === 'audiobook' && candidates.length > 1;
      // A multi-track audiobook has no single previous file to replace.
      const previous = multiFile ? null : get('SELECT * FROM book_files WHERE book_id = ? AND format = ?', book.id, format);
      const targetPath = availablePath(
        importTarget(book, author, { format, fileName: path.basename(file), multiFile }),
        previous?.path
      );
      // move by default; a hardlink keeps a torrent seeding, a copy keeps the
      // download entirely. Both leave the source where it is, so the tidy-up
      // below only removes folders that really are empty.
      const placed = await placeFile(file, targetPath, getSettings().importMode || 'move');
      if (placed.method === 'hardlink') {
        logEvent('imported', book.title, `Linked ${path.basename(targetPath)} to the download (hardlink)`, book.id);
      }
      const size = (await fsp.stat(targetPath)).size;

      recordImport(book, targetPath, size, format, previous);
      // Only the copy of this format is replaced; other formats stay on the shelf.
      if (previous && path.resolve(previous.path) !== path.resolve(targetPath)) {
        await fsp.rm(previous.path, { force: true }).catch(() => {});
        await pruneEmptyDirs(path.dirname(previous.path), libraryRoot(book, author));
      }
      // The file should describe itself the way the library does. A failure here
      // is reported but never undoes a good import.
      await embedBookMetadata(
        { ...book, author_name: author?.name, author_sort: author?.sort_name },
        targetPath
      );

      imported.push({ book, targetPath, previous: !!previous });
      if (book.id === primary.id) primaryTarget = targetPath;
    }

    if (unmatched.length) kept = await keepUnmatched(unmatched, queueRow);
    // A downloaded file brings a title and nothing else. The description, cover
    // and series are filled in behind the screen, not by hand.
    queueMetadata(imported.map((entry) => entry.book.id));
  } finally {
    for (const dir of cleanup) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    // Only a move removes the download. A kept archive lets a torrent seed it.
    if (archive && (getSettings().importMode || 'move') === 'move') {
      await fsp.rm(archive, { force: true }).catch(() => {});
    }
  }

  const stamp = now();
  if (primaryTarget) {
    run("UPDATE queue SET status = 'imported', progress = 100, download_path = ?, attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
      primaryTarget, stamp, queueRow.id);
  } else if (imported.length) {
    run("UPDATE queue SET status = 'imported', progress = 100, download_path = ?, attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
      imported[0].targetPath, stamp, queueRow.id);
  } else {
    const keptIn = (getSettings().importMode || 'move') === 'move' ? 'downloads/_unmatched' : 'downloads';
    markFailed(queueRow, kept.length
      ? `No book in this release matched “${primary.title}”. ${kept.length} file${kept.length === 1 ? '' : 's'} kept in ${keptIn}.`
      : `No book in this release matched “${primary.title}”.`);
  }

  if (imported.length === 1) {
    const only = imported[0];
    notify(only.previous ? 'upgraded' : 'imported', {
      title: only.book.title,
      bookId: only.book.id,
      message: `Imported ${path.basename(only.targetPath)}${only.previous ? ' (upgrade)' : ''}`,
    }).catch(() => {});
  } else if (imported.length > 1) {
    const titles = imported.slice(0, 5).map((entry) => entry.book.title).join(', ');
    notify('imported', {
      title: `${imported.length} books`,
      message: `Imported ${titles}${imported.length > 5 ? ` and ${imported.length - 5} more` : ''}`,
    }).catch(() => {});
  }

  // Housekeeping: remove the folders the download lived in once they are empty.
  // Anything else in them — other downloads, a client's category folder — stays.
  await tidyDownloads([sourcePath, ...candidates], getSettings().downloadsFolder);
}

/**
 * Prunes empty folders between the imported files and the downloads root. It
 * never deletes a folder that still has contents, and never goes above the root,
 * so a shared `/downloads/complete` category cannot be removed.
 */
async function tidyDownloads(sources, configured) {
  if (!configured) return;
  const downloadsRoot = path.resolve(configured);
  const dirs = new Set(
    sources.filter(Boolean).map((value) => path.dirname(path.resolve(value)))
  );
  for (const dir of dirs) {
    if (dir === downloadsRoot || !isInside(downloadsRoot, dir)) continue;
    await pruneEmptyDirs(dir, downloadsRoot);
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function markFailed(row, error, { retrySoon = false } = {}) {
  run("UPDATE queue SET status = 'failed', error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
    error, now(), row.id);
  run("UPDATE books SET status = 'wanted' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_files WHERE book_id = ?)",
    row.book_id, row.book_id);
  // A restart is not the release's fault: clear the search claim so the next
  // automatic pass looks again, instead of waiting out the retry window.
  if (retrySoon && row.book_id) {
    run('UPDATE books SET last_search_at = NULL WHERE id = ?', row.book_id);
  }
  logEvent('downloadFailed', row.book_title, error, row.book_id);
  notify('downloadFailed', { title: row.book_title, message: error, bookId: row.book_id }).catch(() => {});
}

let ticking = false;

export async function tickQueue() {
  // An import moved files and writes rows; a restore is replacing the database.
  // They must never overlap.
  if (ticking || backupState.running) return;
  ticking = true;
  try {
    const rows = all(
      `SELECT q.*, c.type AS client_type, c.host, c.port, c.username, c.password,
              c.category, c.url_base, b.title AS book_name, b.release_date
       FROM queue q
       LEFT JOIN clients c ON c.id = q.client_id
       LEFT JOIN books b ON b.id = q.book_id
       WHERE q.status IN ('queued','downloading')
         AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= ?)
       ORDER BY q.id ASC`,
      now()
    );

    for (const row of rows) {
      if (!row.client_type) { markFailed(row, 'Download client no longer exists'); continue; }
      const impl = getClientImpl(row.client_type);
      if (!impl) { markFailed(row, `Unsupported client: ${row.client_type}`); continue; }

      let result;
      try {
        result = await impl.poll(row, row);
      } catch (err) {
        // A thrown poll is a transport problem. Retry a few times with a growing
        // delay before declaring the release dead.
        const attempts = Number(row.attempts || 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          markFailed(row, `${err.message} (gave up after ${attempts} attempts)`);
        } else {
          const nextAt = new Date(Date.now() + retryDelayMs(attempts)).toISOString();
          run('UPDATE queue SET attempts = ?, error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?',
            attempts, `${err.message} — retrying (attempt ${attempts + 1} of ${MAX_ATTEMPTS})`, nextAt, now(), row.id);
        }
        continue;
      }

      if (result.failed) {
        markFailed(row, result.error || 'Download failed', { retrySoon: !!result.retrySoon });
        continue;
      }
      if (result.downloadId && result.downloadId !== row.download_id) {
        run('UPDATE queue SET download_id = ? WHERE id = ?', result.downloadId, row.id);
      }

      if (result.complete) {
        try {
          const reported = result.sourcePath || row.download_path;
          // A client in another container reports its own filesystem, so the
          // path may have to be translated before anything can be moved.
          const source = translatePath(row.client_id, reported);
          if (source !== reported) {
            logEvent('pathMapping', row.book_title, `Client path ${reported} → ${source}`, row.book_id);
          }
          await importRelease(row, source, row.format);
        } catch (err) {
          markFailed(row, `Import failed: ${err.message}`);
        }
      } else {
        run(
          "UPDATE queue SET status = 'downloading', progress = ?, attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
          Number(result.progress || 0), now(), row.id
        );
      }
    }

    // Simulated/unknown states should never stick at 100% without importing.
    const stale = all("SELECT * FROM queue WHERE status = 'downloading' AND progress >= 100 AND updated_at < ?",
      new Date(Date.now() - 60_000).toISOString());
    for (const row of stale) markFailed(row, 'Download stalled at 100% without an importable file');
  } finally {
    ticking = false;
  }
}

export function startQueueWorker() {
  tickQueue().catch((err) => console.error('[queue]', err.message));
  const timer = setInterval(() => tickQueue().catch((err) => console.error('[queue]', err.message)), TICK_MS);
  timer.unref?.();
  return timer;
}

export async function pruneFinishedQueue() {
  const rows = all("SELECT * FROM queue WHERE status = 'imported'");
  run('DELETE FROM queue WHERE status = ?', 'imported');
  return rows.length;
}
