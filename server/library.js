// Library management: adopt files already on disk, rename them to the naming
// template, and re-write the metadata of everything that is already there.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import {
  BOOK_EXTENSIONS, buildImportPath, availablePath, hasBookExtension, isInside, pruneEmptyDirs, sanitize,
} from './paths.js';
import { normTitle } from './sources.js';
import { embedBookMetadata } from './embed.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

const MIME_BY_FORMAT = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  cbz: 'application/vnd.comicbook+zip',
};

/** Recursively lists every book file below `root`, skipping hidden folders. */
async function walk(root) {
  const found = [];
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
      else if (entry.isFile() && hasBookExtension(entry.name)) found.push(full);
    }
  }
  return found;
}

const authoredKey = (title, author) => `${normTitle(title)}|${normTitle(author)}`;

/**
 * Reads `Author/Title (Year).epub` — the layout Shelfarr itself writes. A file
 * dropped straight into the root still works; the author then comes from the
 * one matching book in the database.
 */
export function parseLibraryPath(root, filePath) {
  const relative = path.relative(root, filePath);
  const segments = relative.split(path.sep);
  const base = path.basename(filePath, path.extname(filePath));
  const folder = segments.length > 1 ? segments[0] : '';
  const match = /^(.*?)\s*\((\d{4})\)\s*$/.exec(base);
  return {
    relative,
    authorFolder: folder,
    title: (match ? match[1] : base).trim(),
    year: match ? match[2] : '',
    format: path.extname(filePath).slice(1).toLowerCase(),
  };
}

/**
 * Adopts files that are already in the library folder but unknown to the
 * database. Matches on title + author, and — with `createMissing` — creates a
 * book row (unmonitored, so a scan never starts a download) for anything left.
 */
export async function scanLibrary({ createMissing = false } = {}) {
  const settings = getSettings();
  const root = path.resolve(settings.rootFolder);
  if (!fs.existsSync(root)) throw fail(400, `Library folder ${root} does not exist in this container`);

  const files = await walk(root);
  const known = new Set(all('SELECT path FROM book_files').map((r) => path.resolve(r.path)));
  const books = all(`SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id`);
  const byTitle = new Map();
  for (const book of books) {
    const key = normTitle(book.title);
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key).push(book);
  }

  const result = { scanned: files.length, adopted: 0, created: 0, skipped: 0, unmatched: [], createdBooks: [] };

  for (const filePath of files) {
    const resolved = path.resolve(filePath);
    if (known.has(resolved)) { result.skipped += 1; continue; }

    const parsed = parseLibraryPath(root, filePath);
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat) continue;

    const candidates = byTitle.get(normTitle(parsed.title)) || [];
    let book = null;
    if (candidates.length === 1) {
      book = candidates[0];
    } else if (candidates.length > 1) {
      book = candidates.find((c) => authoredKey(c.title, c.author_name) === authoredKey(parsed.title, parsed.authorFolder))
        || candidates.find((c) => normTitle(c.author_name) === normTitle(parsed.authorFolder))
        || null;
    }

    if (book) {
      const existing = get('SELECT * FROM book_files WHERE book_id = ?', book.id);
      if (existing) {
        result.skipped += 1;
        continue;
      }
      run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
        book.id, resolved, stat.size, parsed.format, 'scanned', now());
      run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
      logEvent('scanned', book.title, `Adopted ${parsed.relative} from disk`, book.id);
      known.add(resolved);
      result.adopted += 1;
      continue;
    }

    if (!createMissing) {
      result.unmatched.push({ path: parsed.relative, reason: 'No book in the library has this title' });
      continue;
    }

    const authorName = parsed.authorFolder || 'Unknown Author';
    let author = get('SELECT * FROM authors WHERE lower(name) = lower(?)', authorName);
    if (!author) {
      const info = run(
        'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
        `local-scan-${crypto.createHash('sha1').update(authorName.toLowerCase()).digest('hex').slice(0, 10)}`,
        authorName, authorName, '', '', 0, path.join(root, sanitize(authorName)), now()
      );
      author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
    }

    const foreignId = `local-file-${crypto.createHash('sha1').update(parsed.relative).digest('hex').slice(0, 12)}`;
    if (get('SELECT id FROM books WHERE author_id = ? AND foreign_id = ?', author.id, foreignId)) {
      result.skipped += 1;
      continue;
    }
    const info = run(
      'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      author.id, foreignId, parsed.title,
      parsed.title.toLowerCase().replace(/^(the|a|an)\s+/, '').trim(),
      parsed.year ? `${parsed.year}-01-01` : null, '', '', 0, 'available', now()
    );
    const bookId = Number(info.lastInsertRowid);
    run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
      bookId, resolved, stat.size, parsed.format, 'scanned', now());
    logEvent('scanned', parsed.title, `Added ${parsed.relative} from disk (unmonitored)`, bookId);
    known.add(resolved);
    result.created += 1;
    result.createdBooks.push({ id: bookId, title: parsed.title, author: authorName });
  }

  if (result.adopted || result.created) {
    logEvent('scan', 'Library scan',
      `Adopted ${result.adopted} file${result.adopted === 1 ? '' : 's'}, created ${result.created} book${result.created === 1 ? '' : 's'} from ${result.scanned} on disk`);
  }
  return result;
}

export const mimeForFormat = (format) => MIME_BY_FORMAT[String(format || '').toLowerCase()] || 'application/octet-stream';

/**
 * Moves a book's file to the path the naming template asks for. Returns
 * { moved, from, to, dryRun } and never touches a file outside the library root.
 */
export async function organizeBook(bookId, { dryRun = false } = {}) {
  const settings = getSettings();
  const row = get(
    `SELECT b.*, a.name AS author_name, f.id AS file_id, f.path AS file_path, f.format AS file_format
     FROM books b JOIN authors a ON a.id = b.author_id
     LEFT JOIN book_files f ON f.book_id = b.id WHERE b.id = ?`,
    bookId
  );
  if (!row) throw fail(404, 'Book not found');
  if (!row.file_path) throw fail(400, 'Book has no file to organise');
  if (!fs.existsSync(row.file_path)) throw fail(400, 'The file is missing on disk');

  const root = path.resolve(settings.rootFolder);
  if (!isInside(root, row.file_path)) {
    throw fail(400, `Refusing to move ${row.file_path}: it is outside the library folder`);
  }

  const format = (row.file_format || path.extname(row.file_path).slice(1) || 'epub').toLowerCase();
  const desired = buildImportPath(row, { name: row.author_name }, { format });
  if (!isInside(root, desired)) throw fail(400, 'The naming template points outside the library folder');
  const target = availablePath(desired, row.file_path);

  if (path.resolve(target) === path.resolve(row.file_path)) {
    return { moved: false, from: row.file_path, to: row.file_path };
  }
  if (dryRun) return { moved: false, dryRun: true, from: row.file_path, to: target };

  await fsp.mkdir(path.dirname(target), { recursive: true });
  try {
    await fsp.rename(row.file_path, target);
  } catch {
    await fsp.copyFile(row.file_path, target);
    await fsp.rm(row.file_path, { force: true });
  }
  const size = (await fsp.stat(target)).size;
  run('UPDATE book_files SET path = ?, size = ?, format = ? WHERE id = ?', target, size, format, row.file_id);
  await pruneEmptyDirs(path.dirname(row.file_path), root);
  logEvent('organized', row.title, `Moved ${path.basename(row.file_path)} → ${path.relative(root, target)}`, row.id);
  return { moved: true, from: row.file_path, to: target };
}

/** Applies the template to every book that has a file. */
export async function organizeAll() {
  const rows = all('SELECT book_id FROM book_files ORDER BY book_id');
  const summary = { checked: rows.length, moved: 0, failed: [] };
  for (const row of rows) {
    try {
      const result = await organizeBook(row.book_id);
      if (result.moved) summary.moved += 1;
    } catch (err) {
      summary.failed.push({ bookId: row.book_id, error: err.message });
    }
  }
  logEvent('organized', 'Library', `Renamed ${summary.moved} of ${summary.checked} file${summary.checked === 1 ? '' : 's'}`);
  return summary;
}

// ---------- metadata backfill ----------
export const backfillState = {
  running: false, total: 0, done: 0, embedded: 0, failed: 0,
  startedAt: null, finishedAt: null, lastError: null,
};

/**
 * Rewrites the embedded metadata of every EPUB already in the library, in the
 * background. New imports are handled at import time; this is for the shelf you
 * had before, or after fixing a title by hand.
 */
export function startBackfill() {
  if (backfillState.running) return backfillState;
  const rows = all(
    `SELECT b.*, a.name AS author_name, a.sort_name AS author_sort, f.path AS file_path
     FROM books b JOIN authors a ON a.id = b.author_id JOIN book_files f ON f.book_id = b.id
     WHERE lower(f.path) LIKE '%.epub'`
  );
  Object.assign(backfillState, {
    running: true, total: rows.length, done: 0, embedded: 0, failed: 0,
    startedAt: now(), finishedAt: null, lastError: null,
  });

  (async () => {
    for (const row of rows) {
      try {
        const result = await embedBookMetadata(row, row.file_path, { log: false });
        if (result.embedded) backfillState.embedded += 1;
        else if (result.reason) backfillState.lastError = result.reason;
      } catch (err) {
        backfillState.failed += 1;
        backfillState.lastError = err.message;
      }
      backfillState.done += 1;
    }
    Object.assign(backfillState, { running: false, finishedAt: now() });
    logEvent('metadata', 'Library',
      `Rewrote metadata in ${backfillState.embedded} of ${backfillState.total} EPUB file${backfillState.total === 1 ? '' : 's'}`);
  })().catch((err) => {
    Object.assign(backfillState, { running: false, finishedAt: now(), lastError: err.message });
  });

  return backfillState;
}

export { BOOK_EXTENSIONS };
