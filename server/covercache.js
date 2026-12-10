// Local cover cache: every cover used to be a hotlink to covers.openlibrary.org,
// which made the grid a dozen third-party requests, broke when Open Library was
// slow, and told a stranger what is on the shelf. A copy under /data is served by
// the app instead; the remote URL stays on the row as the source of truth.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, paths } from './db.js';
import { backupState } from './backup.js';

const DIR = path.join(paths.data, 'covers');
const TIMEOUT = Number(process.env.COVER_FETCH_TIMEOUT || 15000);
const MAX_BYTES = Math.max(64 * 1024, Number(process.env.COVER_MAX_BYTES || 5 * 1024 * 1024));
const BATCH = Math.max(1, Number(process.env.COVER_CACHE_BATCH || 10));
const BUDGET_MS = Number(process.env.COVER_CACHE_BUDGET_MS || 60000);
const CHECK_MS = Number(process.env.COVER_CACHE_CHECK_MS || 900_000);
const START_DELAY_MS = Number(process.env.COVER_CACHE_START_DELAY_MS || 30_000);

const EXTENSIONS = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/jpeg': 'jpg' };

/** The file on disk for a book, or '' when it has no local copy. */
export function coverFilePath(book) {
  if (!book?.cover_local) return '';
  return path.join(DIR, path.basename(String(book.cover_local)));
}

/** Where the UI should ask for this book's cover. */
export const coverUrlFor = (book) => (book?.cover_local
  ? `/api/books/${book.id}/cover`
  : (book?.cover_url || ''));

/**
 * Downloads the book's cover once. Failures are recorded as an empty
 * `cover_local` so a dead link is not retried on every tick; a new cover URL
 * clears that marker (see resolveCover and the book edit endpoint).
 */
export async function cacheCover(bookId) {
  const book = get('SELECT id, cover_url, cover_local FROM books WHERE id = ?', Number(bookId));
  if (!book) return { changed: false, reason: 'missing' };
  const remote = String(book.cover_url || '');
  if (!/^https?:\/\//i.test(remote)) return { changed: false, reason: 'no remote cover' };
  const existing = coverFilePath(book);
  if (existing && fs.existsSync(existing)) return { changed: false, reason: 'cached' };
  if (book.cover_local === '') return { changed: false, reason: 'gave up earlier' };

  let res;
  try {
    res = await fetch(remote, {
      headers: { 'User-Agent': 'Shelfarr/1.0 (book manager)', Accept: 'image/*' },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (err) {
    return { changed: false, reason: err.message };
  }
  if (!res.ok) {
    run("UPDATE books SET cover_local = '' WHERE id = ?", book.id);
    return { changed: false, reason: `HTTP ${res.status}` };
  }
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const extension = EXTENSIONS[type];
  if (!extension) {
    run("UPDATE books SET cover_local = '' WHERE id = ?", book.id);
    return { changed: false, reason: `not an image (${type || 'no type'})` };
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_BYTES) {
    run("UPDATE books SET cover_local = '' WHERE id = ?", book.id);
    return { changed: false, reason: 'empty or too large' };
  }

  await fsp.mkdir(DIR, { recursive: true });
  const name = `${book.id}-${crypto.createHash('sha1').update(remote).digest('hex').slice(0, 10)}.${extension}`;
  await fsp.writeFile(path.join(DIR, name), buffer);
  if (book.cover_local && book.cover_local !== name) {
    await fsp.rm(path.join(DIR, path.basename(book.cover_local)), { force: true }).catch(() => {});
  }
  run('UPDATE books SET cover_local = ? WHERE id = ?', name, book.id);
  return { changed: true, name, size: buffer.length };
}

/** Books whose cover is remote but has no local copy yet. */
export function booksNeedingCoverFile(limit = BATCH) {
  return all(`SELECT id FROM books WHERE cover_local IS NULL AND cover_url LIKE 'http%' ORDER BY id LIMIT ?`, limit);
}

/** Works through the missing copies within a time budget. */
export async function cacheCovers({ limit = BATCH, budgetMs = BUDGET_MS, cache = cacheCover } = {}) {
  const started = Date.now();
  const summary = { checked: 0, cached: 0, failed: 0, remaining: 0 };
  const seen = new Set();
  while (Date.now() - started < budgetMs) {
    const rows = booksNeedingCoverFile(limit).filter((row) => !seen.has(row.id));
    if (!rows.length) break;
    for (const row of rows) {
      seen.add(row.id);
      const result = await cache(row.id).catch(() => null);
      summary.checked += 1;
      if (result?.changed) summary.cached += 1;
      else if (!result || !['cached', 'gave up earlier'].includes(result.reason)) summary.failed += 1;
      if (Date.now() - started >= budgetMs) break;
    }
  }
  summary.remaining = Number(get("SELECT COUNT(*) AS n FROM books WHERE cover_local IS NULL AND cover_url LIKE 'http%'")?.n || 0);
  return summary;
}

export function startCoverCacheWorker() {
  const tick = () => {
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) return;
    cacheCovers()
      .then((summary) => { if (summary.cached) console.log(`[covers] cached ${summary.cached}`); })
      .catch((err) => console.error('[covers]', err.message));
  };

  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, START_DELAY_MS);
  kickoff.unref?.();
  return timer;
}
