// Queue worker: polls download clients, imports completed releases into the library.
//
// Importing is a move, not a copy: once a download completes the file leaves the
// downloads folder and appears under the naming template. The source folder is
// only tidied up when it is left empty, so a shared client category can never be
// wiped by a successful import.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { getClientImpl } from './clients.js';
import { embedBookMetadata } from './embed.js';
import { buildImportPath, hasBookExtension, isInside, moveFile, pruneEmptyDirs } from './paths.js';
import { notify } from './notify.js';

const TICK_MS = Number(process.env.QUEUE_TICK_MS || 3000);
const MAX_ATTEMPTS = Math.max(1, Number(process.env.QUEUE_MAX_ATTEMPTS || 3));
const RETRY_BASE_MS = Number(process.env.QUEUE_RETRY_MS || 60_000);

// Import and organise share one definition of where a book belongs.
export { buildImportPath };

/** Retry delays grow so a flaky indexer or client is not hammered. */
export function retryDelayMs(attempt) {
  return Math.min(30 * 60_000, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

async function findBookFile(root) {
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
      else if (hasBookExtension(entry.name)) return full;
    }
  }
  return null;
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
 * Some indexers hand over a zip rather than a book. Only book files are taken
 * out of it, flattened into a scratch folder next to the archive so a malformed
 * entry can never write outside it.
 */
async function extractArchive(archive) {
  const dir = path.join(path.dirname(archive), `.shelfarr-extract-${Date.now()}`);
  await fsp.mkdir(dir, { recursive: true });
  const entries = unzipSync(new Uint8Array(await fsp.readFile(archive)));
  for (const [name, data] of Object.entries(entries)) {
    const base = path.basename(name);
    if (!hasBookExtension(base)) continue;
    await fsp.writeFile(path.join(dir, base), data);
  }
  const file = await findBookFile(dir);
  return { file, cleanup: [dir, archive], archive };
}

/** Turns whatever the client reported into one book file plus scratch paths to remove. */
async function resolveSource(sourcePath) {
  if (!sourcePath) return { file: null, cleanup: [] };
  let stat;
  try {
    stat = await fsp.stat(sourcePath);
  } catch {
    return { file: null, cleanup: [] };
  }

  if (stat.isFile()) {
    if (hasBookExtension(sourcePath)) return { file: sourcePath, cleanup: [] };
    if (/\.zip$/i.test(sourcePath)) return extractArchive(sourcePath);
    return { file: null, cleanup: [] };
  }
  if (!stat.isDirectory()) return { file: null, cleanup: [] };

  const direct = await findBookFile(sourcePath);
  if (direct) return { file: direct, cleanup: [] };
  const archive = await findArchive(sourcePath);
  if (archive) return extractArchive(archive);
  return { file: null, cleanup: [] };
}

export async function importRelease(queueRow, sourcePath, formatHint) {
  const book = get('SELECT * FROM books WHERE id = ?', queueRow.book_id);
  if (!book) throw new Error('Book no longer exists in the library');
  const author = get('SELECT * FROM authors WHERE id = ?', book.author_id);

  const { file: source, cleanup } = await resolveSource(sourcePath);
  // A zip says nothing about its contents; fall back to the queue hint, then epub.
  const guessed = source ? path.extname(source).slice(1).toLowerCase() : '';
  const release = { format: (guessed || formatHint || 'epub').toLowerCase() };
  const targetPath = buildImportPath(book, author, release);

  const previous = get('SELECT * FROM book_files WHERE book_id = ?', book.id);
  let size = 0;

  try {
    if (source) {
      // Move: rename when possible, copy+unlink across mounts. Never leaves the
      // download behind, which is what used to make the folder grow forever.
      await moveFile(source, targetPath);
      size = (await fsp.stat(targetPath)).size;
    } else {
      await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    }
  } finally {
    for (const dir of cleanup) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const stamp = now();
  run(
    `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(book_id) DO UPDATE SET path = excluded.path, size = excluded.size,
       format = excluded.format, quality = excluded.quality, added_at = excluded.added_at`,
    book.id, targetPath, size, release.format, 'default', stamp
  );
  run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
  run("UPDATE queue SET status = 'imported', progress = 100, download_path = ?, attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
    targetPath, stamp, queueRow.id);
  logEvent('imported', book.title,
    `Imported ${path.basename(targetPath)} (${formatBytes(size)})${source ? '' : ' — no file found in the download'}`, book.id);

  // An upgrade replaces the old edition; leaving it behind would double the
  // shelf and keep a worse file around forever.
  if (previous && path.resolve(previous.path) !== path.resolve(targetPath)) {
    await fsp.rm(previous.path, { force: true }).catch(() => {});
    await pruneEmptyDirs(path.dirname(previous.path), getSettings().rootFolder);
  }

  // The file should describe itself the way the library does, not the way the
  // uploader left it. Failures are reported but never undo a good import.
  await embedBookMetadata(
    { ...book, author_name: author?.name, author_sort: author?.sort_name },
    targetPath
  );

  const event = previous ? 'upgraded' : 'imported';
  notify(event, {
    title: book.title,
    bookId: book.id,
    message: `Imported ${path.basename(targetPath)}${previous ? ' (upgrade)' : ''}`,
  }).catch(() => {});

  // Housekeeping: remove the folders the download lived in once they are empty.
  // Anything else in them — other downloads, a client's category folder — stays.
  await tidyDownloads(sourcePath, source);
}

/**
 * Prunes empty folders between the imported file and the downloads root. It never
 * deletes a folder that still has contents, and never goes above the root, so a
 * shared `/downloads/complete` category cannot be removed.
 */
async function tidyDownloads(sourcePath, source) {
  const configured = getSettings().downloadsFolder;
  if (!configured) return;
  const downloadsRoot = path.resolve(configured);
  const dirs = new Set();
  if (source) dirs.add(path.dirname(path.resolve(source)));
  if (sourcePath) dirs.add(path.dirname(path.resolve(sourcePath)));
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

function markFailed(row, error) {
  run("UPDATE queue SET status = 'failed', error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
    error, now(), row.id);
  run("UPDATE books SET status = 'wanted' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_files WHERE book_id = ?)",
    row.book_id, row.book_id);
  logEvent('downloadFailed', row.book_title, error, row.book_id);
  notify('downloadFailed', { title: row.book_title, message: error, bookId: row.book_id }).catch(() => {});
}

let ticking = false;

export async function tickQueue() {
  if (ticking) return;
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

      if (result.failed) { markFailed(row, result.error || 'Download failed'); continue; }
      if (result.downloadId && result.downloadId !== row.download_id) {
        run('UPDATE queue SET download_id = ? WHERE id = ?', result.downloadId, row.id);
      }

      if (result.complete) {
        try {
          await importRelease(row, result.sourcePath || row.download_path, row.format);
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
