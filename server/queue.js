// Queue worker: polls download clients, imports completed releases into the library.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { getClientImpl } from './clients.js';
import { embedBookMetadata } from './embed.js';

const TICK_MS = Number(process.env.QUEUE_TICK_MS || 3000);
const ACTIVE = ['queued', 'downloading'];

const sanitize = (value = '') => String(value)
  .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
  .replace(/\.+$/, '')
  .replace(/\s+/g, ' ')
  .trim();

export function buildImportPath(book, author, release) {
  const settings = getSettings();
  const year = (book.release_date || '').slice(0, 4) || 'Unknown Year';
  const format = release.format || 'epub';
  const tokens = {
    '{Author}': sanitize(author?.name || 'Unknown Author'),
    '{Title}': sanitize(book.title),
    '{Year}': year,
    '{Format}': format,
  };
  let relative = sanitizePathTemplate(settings.namingTemplate || '{Author}/{Title} ({Year})');
  for (const [token, value] of Object.entries(tokens)) relative = relative.split(token).join(value);
  return path.join(settings.rootFolder, `${relative.replace(/\/{2,}/g, '/')}.${format}`);
}

function sanitizePathTemplate(template) {
  return String(template)
    .split('/')
    .map((segment) => sanitize(segment))
    .filter(Boolean)
    .join('/');
}

async function findSourceFile(sourcePath) {
  if (!sourcePath) return null;
  try {
    const stat = await fsp.stat(sourcePath);
    if (stat.isFile()) return sourcePath;
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }
  const stack = [sourcePath];
  while (stack.length) {
    const dir = stack.pop();
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.(epub|mobi|azw3|pdf|cbz)$/i.test(entry.name)) return full;
    }
  }
  return null;
}

export async function importRelease(queueRow, sourcePath, formatHint) {
  const book = get('SELECT * FROM books WHERE id = ?', queueRow.book_id);
  if (!book) throw new Error('Book no longer exists in the library');
  const author = get('SELECT * FROM authors WHERE id = ?', book.author_id);
  const release = { format: (formatHint || 'epub').toLowerCase() };
  const targetPath = buildImportPath(book, author, release);
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });

  const source = await findSourceFile(sourcePath);
  let size = 0;
  if (source) {
    if (path.resolve(source) !== path.resolve(targetPath)) {
      try {
        await fsp.rename(source, targetPath);
      } catch {
        await fsp.copyFile(source, targetPath);
        await fsp.rm(source, { force: true });
      }
    }
    size = (await fsp.stat(targetPath)).size;
  }

  const stamp = now();
  run(
    `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(book_id) DO UPDATE SET path = excluded.path, size = excluded.size,
       format = excluded.format, quality = excluded.quality, added_at = excluded.added_at`,
    book.id, targetPath, size, release.format, 'default', stamp
  );
  run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
  run("UPDATE queue SET status = 'imported', progress = 100, download_path = ?, updated_at = ? WHERE id = ?",
    source ? targetPath : '', stamp, queueRow.id);
  logEvent('imported', book.title,
    `Imported ${path.basename(targetPath)} (${formatBytes(size)})`, book.id);

  // The file should describe itself the way the library does, not the way the
  // uploader left it. Failures are reported but never undo a good import.
  await embedBookMetadata(
    { ...book, author_name: author?.name, author_sort: author?.sort_name },
    targetPath
  );

  // Housekeeping: drop the now-empty download folder for this release.
  if (source && path.dirname(source) !== path.resolve(getSettings().downloadsFolder)) {
    await fsp.rm(path.dirname(source), { recursive: true, force: true }).catch(() => {});
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function markFailed(row, error) {
  run("UPDATE queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", error, now(), row.id);
  run("UPDATE books SET status = 'wanted' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_files WHERE book_id = ?)",
    row.book_id, row.book_id);
  logEvent('downloadFailed', row.book_title, error, row.book_id);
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
       ORDER BY q.id ASC`
    );

    for (const row of rows) {
      if (!row.client_type) { markFailed(row, 'Download client no longer exists'); continue; }
      const impl = getClientImpl(row.client_type);
      if (!impl) { markFailed(row, `Unsupported client: ${row.client_type}`); continue; }

      let result;
      try {
        result = await impl.poll(row, row);
      } catch (err) {
        run('UPDATE queue SET error = ?, updated_at = ? WHERE id = ?', err.message, now(), row.id);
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
          "UPDATE queue SET status = 'downloading', progress = ?, updated_at = ? WHERE id = ?",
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
