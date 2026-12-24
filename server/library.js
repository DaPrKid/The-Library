// Library management: adopt files already on disk, rename them to the naming
// template, and re-write the metadata of everything that is already there.
//
// Long jobs are recorded in the `jobs` table so progress survives a refresh or a
// container restart, can be cancelled between files, and cannot overlap with a
// rename that is moving the same files.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import {
  BOOK_EXTENSIONS, buildImportPath, availablePath, hasBookExtension, isInside, libraryRoot, pruneEmptyDirs, sanitize,
} from './paths.js';
import { listRootPaths } from './roots.js';
import { normTitle } from './sources.js';
import { isSeriesVolume } from './seriescatalogue.js';
import { embedBookMetadata } from './embed.js';
import { canReadMetadata, readEmbeddedMetadata, WRITABLE_FORMATS } from './formats.js';
import { normalizeDate } from './metadata.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

const MIME_BY_FORMAT = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  cbz: 'application/vnd.comicbook+zip',
  fb2: 'application/x-fictionbook+xml',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  mp3: 'audio/mpeg',
  m4b: 'audio/mp4',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
};

// ---------- one library job at a time ----------
// Scan, rename and backfill all walk the same tree. Running two at once is how
// files end up moved twice, so a second job is refused rather than raced.
let activeJob = null;

function acquire(label) {
  if (activeJob) {
    throw fail(409, `${activeJob} is already running — wait for it to finish`);
  }
  activeJob = label;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeJob = null;
  };
}

export const libraryBusy = () => activeJob;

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

/** ISBNs arrive hyphenated, spaced and with an `urn:` prefix; compare digits only. */
const normaliseIsbn = (value = '') => String(value).replace(/^urn:isbn:/i, '').replace(/[^0-9Xx]/g, '').toUpperCase();

// Reading an EPUB's package document means unzipping it. That is worth doing for
// a file the library does not know yet, but not for thousands of them in a row.
const OPF_LIMIT = Math.max(0, Number(process.env.SCAN_OPF_LIMIT || 300));

/**
 * Some files carry a placeholder title (`X`, `Unknown`, `Untitled`). Those are
 * worse than the folder name, so the scan keeps its own guess for them.
 */
const usableTitle = (value = '') => {
  const text = String(value).trim();
  return text.length >= 2 && !/^(unknown|untitled|title|book|document|ebook)$/i.test(text);
};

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
  const release = acquire('A library scan');
  try {
    const settings = getSettings();
    // Every root folder is scanned, so an audiobook shelf is adopted too.
    const roots = listRootPaths().map((value) => path.resolve(value)).filter((value) => fs.existsSync(value));
    if (!roots.length) {
      throw fail(400, `Library folder ${path.resolve(settings.rootFolder)} does not exist in this container`);
    }

    const files = [];
    for (const root of roots) files.push(...await walk(root));
    const known = new Set(all('SELECT path FROM book_files').map((r) => path.resolve(r.path)));
    const books = all(`SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id`);
    const byTitle = new Map();
    const byIsbn = new Map();
    for (const book of books) {
      const key = normTitle(book.title);
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(book);
      if (book.isbn) byIsbn.set(normaliseIsbn(book.isbn), book);
    }

    const result = { scanned: files.length, adopted: 0, created: 0, skipped: 0, unmatched: [], createdBooks: [] };
    let opfReads = 0;

    for (const filePath of files) {
      const resolved = path.resolve(filePath);
      if (known.has(resolved)) { result.skipped += 1; continue; }

      const root = roots.find((candidate) => isInside(candidate, filePath)) || roots[0];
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
        // A book may hold several formats; only the same format counts as a skip.
        const existing = get('SELECT * FROM book_files WHERE book_id = ? AND format = ?', book.id, parsed.format);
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

      // A file carries its own answer: an EPUB has title, author, series and ISBN
      // inside it. Reading that is what lets a flat Calibre-style folder arrive
      // with real metadata instead of a filename guess.
      let embedded = null;
      if (!book && canReadMetadata(parsed.format) && opfReads < OPF_LIMIT) {
        opfReads += 1;
        // A corrupt or DRM-protected file is not a scan failure; it just has no
        // metadata to offer.
        try { embedded = readEmbeddedMetadata(filePath); } catch { embedded = null; }
                  if (embedded) {
            if (embedded.isbn) book = byIsbn.get(normaliseIsbn(embedded.isbn)) || null;
            if (!book && usableTitle(embedded.title)) {
            const byMetaTitle = byTitle.get(normTitle(embedded.title)) || [];
            book = byMetaTitle.length === 1
              ? byMetaTitle[0]
              : byMetaTitle.find((row) => normTitle(row.author_name) === normTitle(embedded.author)) || null;
          }
          if (book) {
            const existing = get('SELECT * FROM book_files WHERE book_id = ? AND format = ?', book.id, parsed.format);
            if (existing) { result.skipped += 1; continue; }
            run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
              book.id, resolved, stat.size, parsed.format, 'scanned', now());
            run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
            logEvent('scanned', book.title, `Adopted ${parsed.relative} from its embedded metadata`, book.id);
            known.add(resolved);
            result.adopted += 1;
            continue;
          }
        }
      }

      if (!createMissing) {
        result.unmatched.push({
          path: parsed.relative,
          reason: usableTitle(embedded?.title)
            ? `The file says it is “${embedded.title}” by ${embedded.author || 'an unknown author'}, which is not in the library`
            : 'No book in the library has this title',
        });
        continue;
      }

      const title = (usableTitle(embedded?.title) ? embedded.title : parsed.title).trim();
      const authorName = (embedded?.author || parsed.authorFolder || 'Unknown Author').trim() || 'Unknown Author';
      let author = get('SELECT * FROM authors WHERE lower(name) = lower(?)', authorName);
      if (!author) {
        const info = run(
          'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
          `local-scan-${crypto.createHash('sha1').update(authorName.toLowerCase()).digest('hex').slice(0, 10)}`,
          authorName, authorName, '', '', 0, path.join(root, sanitize(authorName)), now()
        );
        author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
      }

      // An ISBN identifies the book no matter what the file is called; without
      // one the path is the identity, which is what an older scan recorded.
      const identity = embedded?.isbn ? `isbn-${normaliseIsbn(embedded.isbn)}` : parsed.relative;
      const foreignId = `local-file-${crypto.createHash('sha1').update(identity).digest('hex').slice(0, 12)}`;
      if (get('SELECT id FROM books WHERE author_id = ? AND foreign_id = ?', author.id, foreignId)) {
        result.skipped += 1;
        continue;
      }
      const releaseDate = embedded?.date ? normalizeDate(embedded.date) : (parsed.year ? `${parsed.year}-01-01` : null);
      const info = run(
        `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored,
           status, added_at, media_type, series, series_index, isbn, language, publisher)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        author.id, foreignId, title,
        title.toLowerCase().replace(/^(the|a|an)\s+/, '').trim(),
        releaseDate, embedded?.description || '', '', 0, 'available', now(),
        ['mp3', 'm4b', 'm4a', 'flac', 'ogg', 'opus'].includes(parsed.format) ? 'audiobook' : 'ebook',
        embedded?.series || null, embedded?.seriesIndex || null, embedded?.isbn || null,
        embedded?.language || null, embedded?.publisher || null
      );
      const bookId = Number(info.lastInsertRowid);
      run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
        bookId, resolved, stat.size, parsed.format, 'scanned', now());
      logEvent('scanned', title, `Added ${parsed.relative} from disk (unmonitored)`, bookId);
      known.add(resolved);
      result.created += 1;
      result.createdBooks.push({ id: bookId, title, author: authorName, series: embedded?.series || '', isbn: embedded?.isbn || '' });
    }

    if (result.adopted || result.created) {
      logEvent('scan', 'Library scan',
        `Adopted ${result.adopted} file${result.adopted === 1 ? '' : 's'}, created ${result.created} book${result.created === 1 ? '' : 's'} from ${result.scanned} on disk`);
    }
    return result;
  } finally {
    release();
  }
}

export const mimeForFormat = (format) => MIME_BY_FORMAT[String(format || '').toLowerCase()] || 'application/octet-stream';

/**
 * Moves a book's file to the path the naming template asks for. Returns
 * { moved, from, to, dryRun } and never touches a file outside the library root.
 */
export async function organizeBook(bookId, { dryRun = false } = {}) {
  const settings = getSettings();
  const row = get(
    `SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?`,
    bookId
  );
  if (!row) throw fail(404, 'Book not found');
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', row.id);
  if (!files.length) throw fail(400, 'Book has no file to organise');

  const author = { name: row.author_name };
  const root = path.resolve(libraryRoot(row, author));
  const moved = [];
  for (const file of files) {
    if (!fs.existsSync(file.path)) continue;
    if (!isInside(root, file.path)) {
      throw fail(400, `Refusing to move ${file.path}: it is outside the library folder`);
    }

    const format = (file.format || path.extname(file.path).slice(1) || 'epub').toLowerCase();
    const desired = buildImportPath(row, author, { format });
    if (!isInside(root, desired)) throw fail(400, 'The naming template points outside the library folder');
    const target = availablePath(desired, file.path);
    if (path.resolve(target) === path.resolve(file.path)) continue;
    if (dryRun) {
      moved.push({ from: file.path, to: target, dryRun: true });
      continue;
    }

    await fsp.mkdir(path.dirname(target), { recursive: true });
    try {
      await fsp.rename(file.path, target);
    } catch {
      await fsp.copyFile(file.path, target);
      await fsp.rm(file.path, { force: true });
    }
    const size = (await fsp.stat(target)).size;
    run('UPDATE book_files SET path = ?, size = ?, format = ? WHERE id = ?', target, size, format, file.id);
    await pruneEmptyDirs(path.dirname(file.path), root);
    logEvent('organized', row.title, `Moved ${path.basename(file.path)} → ${path.relative(root, target)}`, row.id);
    moved.push({ from: file.path, to: target });
  }

  if (!moved.length) {
    return { moved: false, from: files[0].path, to: files[0].path, files: files.length };
  }
  return {
    moved: !dryRun,
    dryRun: dryRun || undefined,
    from: moved[0].from,
    to: moved[moved.length - 1].to,
    files: moved.length,
  };
}

/** Applies the template to every book that has a file. */
export async function organizeAll() {
  const release = acquire('Renaming files');
  try {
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
  } finally {
    release();
  }
}

// ---------- metadata backfill ----------
//
// The job row is the source of truth. `done` doubles as a resume offset, so a
// restart during a long run continues where it stopped instead of starting over
// and re-writing thousands of files.

const BACKFILL = 'backfill';
const EMPTY_STATE = {
  running: false, state: 'idle', total: 0, done: 0, embedded: 0, failed: 0,
  startedAt: null, finishedAt: null, lastError: null, cancelRequested: false,
};

function backfillQuery() {
  return all(
    `SELECT b.*, a.name AS author_name, a.sort_name AS author_sort, f.path AS file_path
     FROM books b JOIN authors a ON a.id = b.author_id JOIN book_files f ON f.book_id = b.id
     WHERE f.format IN (${WRITABLE_FORMATS.map(() => '?').join(', ')})
     ORDER BY f.book_id ASC, f.id ASC`,
    ...WRITABLE_FORMATS
  );
}

export function backfillStatus() {
  const row = get('SELECT * FROM jobs WHERE id = ?', BACKFILL);
  if (!row) return { ...EMPTY_STATE };
  return {
    running: row.state === 'running',
    state: row.state,
    total: row.total,
    done: row.done,
    embedded: row.embedded,
    failed: row.failed,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastError: row.last_error || null,
    cancelRequested: !!row.cancel_requested,
  };
}

// Kept as a getter so anything still importing `backfillState` sees live data.
export const backfillState = new Proxy({}, {
  get: (_target, key) => backfillStatus()[key],
  has: (_target, key) => key in backfillStatus(),
  ownKeys: () => Object.keys(backfillStatus()),
  getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
});

function saveJob(patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  run(`UPDATE jobs SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
    ...keys.map((key) => patch[key]), BACKFILL);
}

/** Flips the cancel flag; the worker stops before the next file. */
export function cancelBackfill() {
  const row = get('SELECT * FROM jobs WHERE id = ?', BACKFILL);
  if (!row || row.state !== 'running') return backfillStatus();
  saveJob({ cancel_requested: 1 });
  logEvent('metadata', 'Library', 'Metadata rewrite cancelled');
  return backfillStatus();
}

/**
 * Rewrites the embedded metadata of every supported book file already in the
 * library, in the background. `resume` continues an interrupted run from its
 * saved offset.
 */
export function startBackfill({ resume = false } = {}) {
  const existing = get('SELECT * FROM jobs WHERE id = ?', BACKFILL);
  if (existing?.state === 'running') return backfillStatus();

  const release = acquire('A metadata rewrite');
  let rows;
  try {
    rows = backfillQuery();
  } catch (err) {
    // The worker never started, so the lock must not outlive the failure.
    release();
    throw err;
  }
  const offset = resume ? Math.min(Number(existing?.done) || 0, rows.length) : 0;

  if (existing) {
    saveJob({
      state: 'running', total: rows.length, done: offset,
      embedded: resume ? existing.embedded : 0, failed: resume ? existing.failed : 0,
      last_error: null, cancel_requested: 0, started_at: existing.started_at || now(), finished_at: null,
    });
  } else {
    run('INSERT INTO jobs(id, state, total, done, embedded, failed, cancel_requested, started_at) VALUES(?,?,?,?,?,?,?,?)',
      BACKFILL, 'running', rows.length, offset, 0, 0, 0, now());
  }

  (async () => {
    try {
      for (let index = offset; index < rows.length; index += 1) {
        const row = rows[index];
        // Read the flag each time: the API can cancel from another request.
        if (get('SELECT cancel_requested FROM jobs WHERE id = ?', BACKFILL)?.cancel_requested) {
          saveJob({ state: 'cancelled', finished_at: now(), cancel_requested: 0 });
          logEvent('metadata', 'Library',
            `Metadata rewrite cancelled after ${backfillStatus().done} of ${rows.length} file${rows.length === 1 ? '' : 's'}`);
          return;
        }
        let embedded = 0;
        let failed = 0;
        let error = null;
        try {
          const result = await embedBookMetadata(row, row.file_path, { log: false });
          embedded = result.embedded ? 1 : 0;
          if (!result.embedded && result.reason) error = result.reason;
        } catch (err) {
          failed = 1;
          error = err.message;
        }
        const current = backfillStatus();
        saveJob({
          done: index + 1,
          embedded: current.embedded + embedded,
          failed: current.failed + failed,
          last_error: error,
        });
      }
      saveJob({ state: 'done', finished_at: now(), last_error: backfillStatus().lastError });
      const final = backfillStatus();
      logEvent('metadata', 'Library',
        `Rewrote metadata in ${final.embedded} of ${final.total} file${final.total === 1 ? '' : 's'}`);
    } catch (err) {
      saveJob({ state: 'failed', finished_at: now(), last_error: err.message });
      logEvent('metadataFailed', 'Library', `Metadata rewrite failed: ${err.message}`);
    } finally {
      release();
    }
  })().catch(() => {});

  return backfillStatus();
}

/** Called at boot: a job left `running` was interrupted, so it continues. */
export function resumeInterruptedJobs() {
  const row = get('SELECT * FROM jobs WHERE id = ?', BACKFILL);
  if (row?.state !== 'running') return null;
  logEvent('metadata', 'Library', 'Resuming the metadata rewrite that was interrupted');
  return startBackfill({ resume: true });
}

// ---------- duplicates and series gaps ----------

const indexNumber = (value) => {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (match) return match[2] ? Number(`${match[1]}.${match[2]}`) : Number(match[1]);
  return null;
};

/**
 * Two rows for the same book, or two rows pointing at one file, are the usual
 * result of adding a book twice. Reported with the id that has the file so the
 * duplicate can be removed without losing it.
 */
export function findDuplicates() {
  const rows = all(
    `SELECT b.id, b.title, b.foreign_id, b.status, a.id AS author_id, a.name AS author_name,
            f.path AS file_path, f.format AS file_format
     FROM books b JOIN authors a ON a.id = b.author_id
     LEFT JOIN book_files f ON f.id = (SELECT id FROM book_files WHERE book_id = b.id ORDER BY id LIMIT 1)`
  );

  const groups = new Map();
  for (const row of rows) {
    const key = `${normTitle(row.title)}|${normTitle(row.author_name)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const result = [];
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => Number(!!b.file_path) - Number(!!a.file_path));
    result.push({
      key,
      title: sorted[0].title,
      author: sorted[0].author_name,
      keepId: sorted[0].id,
      books: sorted.map((book) => ({
        id: book.id, status: book.status, foreignId: book.foreign_id,
        hasFile: !!book.file_path, path: book.file_path || null, format: book.file_format || null,
      })),
    });
  }

  // Two different books cannot legally share a path (book_files is unique per
  // book), but a scan can still record the same file under two rows if the
  // title differs, so report those too.
  const byPath = new Map();
  for (const row of rows) {
    if (!row.file_path) continue;
    const key = path.resolve(row.file_path);
    if (!byPath.has(key)) byPath.set(key, []);
    byPath.get(key).push(row);
  }
  for (const [filePath, group] of byPath) {
    if (group.length < 2) continue;
    result.push({
      key: `path:${filePath}`,
      title: path.basename(filePath),
      author: group.map((row) => row.author_name).join(', '),
      keepId: group[0].id,
      fileOnly: true,
      books: group.map((book) => ({
        id: book.id, status: book.status, foreignId: book.foreign_id,
        hasFile: true, path: book.file_path, format: book.file_format,
      })),
    });
  }

  return result;
}

const SERIES_NOISE = new Set([
  'the', 'a', 'an', 'series', 'cycle', 'saga', 'trilogy', 'quartet', 'novels', 'novel',
  'book', 'books', 'chronicles', 'collection',
]);

/** A series name without the words that do not name it, so variants group together. */
function seriesKey(name = '') {
  const flat = String(name)
    .replace(/(?:,\s*#\d+(?:\.\d+)?)+\s*$/, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const words = flat.split(' ').filter((word) => word && !SERIES_NOISE.has(word));
  return words.join(' ') || flat;
}

/** A title without case, punctuation or a leading article, to spot one novel twice. */
function titleKeyOf(title = '') {
  return String(title)
    .replace(/\[.*?\]|\(.*?\)/g, ' ')
    // "Pure: The Second Covenant Novel" and "Obsidian - Schattendunkel" are
    // keyed by their main title, not their subtitle.
    .split(/\s*:\s*|\s+[–—-]\s+/)[0]
    .replace(/['’]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    .replace(/^(a|an|the) /, '');
}

/** Prefer a copy with a file, then a Hardcover row, for one volume. */
function betterSeriesCopy(candidate, current) {
  if (candidate.hasFile !== current.hasFile) return candidate.hasFile;
  return String(candidate.foreignId || '').startsWith('hc-')
    && !String(current.foreignId || '').startsWith('hc-');
}

/**
 * One copy per volume. Numbered copies merge by number, never by base title,
 * so "Dune: Messiah" #1 and "Dune: Children of Dune" #2 stay separate.
 */
function uniqueSeriesBooks(books) {
  const numbers = books.map((book) => indexNumber(book.index));
  const clusters = new Map();

  // Numbered rows make one cluster per volume number.
  books.forEach((book, index) => {
    const number = numbers[index];
    if (number === null) return;
    const key = `volume:${number}`;
    if (!clusters.has(key)) clusters.set(key, { number, books: [] });
    clusters.get(key).books.push(book);
  });

  // A title points at a numbered volume only when exactly one volume uses it.
  const titleOwners = new Map();
  for (const cluster of clusters.values()) {
    for (const book of cluster.books) {
      const key = titleKeyOf(book.title);
      if (!key) continue;
      const owners = titleOwners.get(key) || [];
      if (!owners.includes(cluster)) owners.push(cluster);
      titleOwners.set(key, owners);
    }
  }

  // Unnumbered rows fill in their numbered volume when that match is clear.
  // Other unnumbered rows group by title, or stand alone without a title.
  books.forEach((book, index) => {
    if (numbers[index] !== null) return;
    const title = titleKeyOf(book.title);
    const owners = title ? titleOwners.get(title) : null;
    if (owners?.length > 1) return;
    let cluster = owners?.[0];
    if (!cluster) {
      const key = title ? `title:${title}` : `book:${index}`;
      if (!clusters.has(key)) clusters.set(key, { number: null, books: [] });
      cluster = clusters.get(key);
    }
    cluster.books.push(book);
  });

  return [...clusters.values()].map(({ number, books: copies }) => {
    let kept = copies[0];
    for (const copy of copies.slice(1)) {
      if (betterSeriesCopy(copy, kept)) kept = copy;
    }
    const index = number === null || indexNumber(kept.index) !== null
      ? kept.index : String(number);
    return { ...kept, index };
  });
}

/** Series with the volume numbers that are on the shelf, and the ones that are not. */
export function seriesOverview(authorId = null) {
  const rows = all(
    `SELECT b.id, b.title, b.foreign_id, b.series, b.series_index, b.monitored, b.status,
            a.name AS author_name, f.id AS file_id
     FROM books b JOIN authors a ON a.id = b.author_id
     LEFT JOIN book_files f ON f.id = (SELECT id FROM book_files WHERE book_id = b.id ORDER BY id LIMIT 1)
     WHERE b.series IS NOT NULL AND TRIM(b.series) <> ''
       ${authorId === null ? '' : 'AND b.author_id = ?'}
     ORDER BY b.id ASC`,
    ...(authorId === null ? [] : [authorId])
  );

  const groups = new Map();
  for (const row of rows) {
    // Box sets, omnibuses and special editions are not series volumes.
    if (!isSeriesVolume(row.title)) continue;
    const key = `${seriesKey(row.series)}|${normTitle(row.author_name)}`;
    if (!groups.has(key)) {
      groups.set(key, { name: row.series, author: row.author_name, books: [] });
    }
    groups.get(key).books.push({
      id: row.id, title: row.title, index: row.series_index || '',
      foreignId: row.foreign_id || '',
      hasFile: !!row.file_id, monitored: !!row.monitored, status: row.status,
    });
  }

  return [...groups.values()].map((group) => {
    const copies = uniqueSeriesBooks(group.books);
    // A numbered series shows its numbered volumes only. Unnumbered rows are
    // usually imported noise, companions or boxed extras, not real volumes.
    const numbered = copies.filter((book) => indexNumber(book.index) !== null);
    const books = numbered.length ? numbered : copies;
    const numbers = new Set(books.map((book) => indexNumber(book.index)).filter((n) => n !== null));
    const highest = numbers.size ? Math.max(...numbers) : 0;
    const missing = [];
    for (let n = 1; n <= Math.min(highest, 200); n += 1) {
      if (!numbers.has(n)) missing.push(n);
    }
    return {
      name: group.name,
      author: group.author,
      total: books.length,
      owned: books.filter((book) => book.hasFile).length,
      missing,
      books: books
        .sort((a, b) => (indexNumber(a.index) ?? 999) - (indexNumber(b.index) ?? 999))
        .map((book) => ({
          id: book.id, title: book.title, index: book.index,
          hasFile: book.hasFile, monitored: book.monitored, status: book.status,
        })),
    };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.author.localeCompare(b.author));
}

export { BOOK_EXTENSIONS };
