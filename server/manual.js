// Manual import: choose a file (or folder) sitting in downloads and say exactly
// which book it is. Automatic matching is good at the common case and useless
// for the file whose name is `9780441013593.epub`, which is where this comes in.
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import {
  buildImportPath, buildAudiobookDir, availablePath, hasBookExtension, isAudioFile, isInside, libraryRoot, moveFile,
  pruneEmptyDirs, sanitize,
} from './paths.js';
import { listRoots } from './roots.js';
import { titleScore, normaliseName } from './queue.js';
import { embedBookMetadata } from './embed.js';
import { notify } from './notify.js';
import { identifyFile } from './identify.js';
import { pushToCalibre } from './calibre.js';
import { getWorkDetails } from './metadata.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

// Folders that belong to Shelfarr itself or to a client's bookkeeping.
const SKIP = new Set(['_unmatched', '.shelfarr-extract']);

async function walk(root, limit = 200) {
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

/** Guesses from `Author - Title`, `Title (2019)` and the containing folder. */
export function guessFromPath(filePath, root) {
  const base = path.basename(filePath, path.extname(filePath));
  const folder = path.relative(root, path.dirname(filePath)).split(path.sep).filter(Boolean);
  let title = base;
  let author = '';

  const dashed = /^(.+?)\s+-\s+(.+)$/.exec(base);
  if (dashed) {
    author = dashed[1].trim();
    title = dashed[2].trim();
  } else if (folder.length) {
    // `Author/Title (Year)/track.mp3` and `Author - Title/file.epub` both land here.
    author = (folder[0] || '').split(' - ')[0].trim();
    if (folder.length > 1 && normaliseName(folder[folder.length - 1]) !== normaliseName(base)) {
      title = folder[folder.length - 1];
    }
  }

  title = title
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^\d{1,3}\s*[-._]\s*/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { title: title || base, author };
}

function places() {
  const settings = getSettings();
  const seen = new Set();
  const list = [];
  for (const root of listRoots()) {
    const full = path.resolve(root.path);
    if (!full || seen.has(full)) continue;
    seen.add(full);
    list.push({ path: full, mediaType: root.media_type, kind: 'library' });
  }
  const downloads = path.resolve(settings.downloadsFolder || '');
  if (downloads && !seen.has(downloads)) {
    list.push({ path: downloads, mediaType: '', kind: 'downloads' });
  }
  return list;
}

/**
 * Files on the ebook shelf, the audiobook shelf, and in downloads that no book
 * owns yet. A suggestion is included only when one book scores strictly higher
 * than the rest; a tie is left for the person to choose.
 */
export async function listCandidates() {
  const roots = places();
  const known = new Set(all('SELECT path FROM book_files').map((row) => path.resolve(row.path)));
  const books = all(`SELECT b.id, b.title, b.media_type, a.name AS author_name,
      (SELECT format FROM book_files f WHERE f.book_id = b.id ORDER BY id LIMIT 1) AS file_format
    FROM books b JOIN authors a ON a.id = b.author_id`);

  const files = [];
  for (const place of roots) {
    const onDisk = await walk(place.path);
    for (const file of onDisk) {
      if (known.has(path.resolve(file))) continue;
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat) continue;
      const guess = guessFromPath(file, place.path);
      const identity = identifyFile(file, guess);
      const shelf = place.kind === 'library'
        ? place.mediaType
        : (isAudioFile(file) ? 'audiobook' : 'ebook');
      const ranked = books
        .filter((book) => (book.media_type || 'ebook') === shelf)
        .map((book) => {
          const score = titleScore(guess.title || file, book.title)
            + (guess.author && normaliseName(book.author_name).includes(normaliseName(guess.author)) ? 2 : 0);
          return { id: book.id, title: book.title, author: book.author_name, mediaType: book.media_type, hasFile: !!book.file_format, score };
        })
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
      const ambiguous = ranked.length > 1 && ranked[0].score === ranked[1].score;
      files.push({
        path: file,
        relative: path.relative(place.path, file) || path.basename(file),
        format: path.extname(file).slice(1).toLowerCase(),
        size: stat.size,
        guess,
        identity,
        source: place.kind,
        root: place.path,
        mediaType: shelf,
        ambiguous,
        suggestions: ambiguous ? [] : ranked.slice(0, 5),
      });
    }
  }
  return { root: roots.find((place) => place.kind === 'downloads')?.path || '', places: roots, files };
}

/**
 * Moves one file into the library for the chosen book. Uses the same naming,
 * format slot and metadata embedding as a finished download.
 */
function libraryPlace(source) {
  return places().find((place) => place.kind === 'library' && isInside(place.path, source)) || null;
}

/** Records a file that is already on a shelf. The file is not moved or deleted. */
async function recordInPlace(book, source, format) {
  const size = (await fsp.stat(source)).size;
  run(
    `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(book_id, path) DO UPDATE SET size = excluded.size, format = excluded.format,
       quality = excluded.quality, added_at = excluded.added_at`,
    book.id, source, size, format, 'on-disk', now()
  );
  run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
  logEvent('scanned', book.title, `Adopted ${path.basename(source)} where it already was`, book.id);
  return { ok: true, bookId: book.id, path: source, format, replaced: false, moved: false };
}

export async function applyManualImport({ path: filePath, bookId }) {
  const settings = getSettings();
  const source = path.resolve(String(filePath || ''));
  const downloads = path.resolve(settings.downloadsFolder || '');
  const shelf = libraryPlace(source);
  if (!filePath) throw fail(400, 'Pick a file to import');
  if (!shelf && (!downloads || !isInside(downloads, source))) {
    throw fail(400, 'That file is not inside a library folder or the downloads folder');
  }

  const book = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', Number(bookId));
  if (!book) throw fail(404, 'Pick the book this file belongs to');

  const stat = await fsp.stat(source).catch(() => null);
  if (!stat || !stat.isFile()) throw fail(400, 'That file is no longer there');
  if (!hasBookExtension(source)) throw fail(400, 'That is not a book or audiobook file');

  const format = path.extname(source).slice(1).toLowerCase();
  if (shelf) {
    if ((book.media_type || 'ebook') !== shelf.mediaType) {
      throw fail(400, `That file is on the ${shelf.mediaType} shelf. Pick a ${shelf.mediaType} of this work, or add it as a new book.`);
    }
    return recordInPlace(book, source, format);
  }

  const author = { name: book.author_name };
  const multiFile = book.media_type === 'audiobook' && format !== 'm4b' && format !== 'm4a';
  const previous = multiFile ? null : get('SELECT * FROM book_files WHERE book_id = ? AND format = ?', book.id, format);
  const desired = multiFile
    ? path.join(buildAudiobookDir(book, author), sanitize(path.basename(source)))
    : buildImportPath(book, author, { format });
  const target = availablePath(desired, previous?.path);

  await moveFile(source, target);
  const size = (await fsp.stat(target)).size;
  run(
    `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(book_id, path) DO UPDATE SET size = excluded.size, format = excluded.format,
       quality = excluded.quality, added_at = excluded.added_at`,
    book.id, target, size, format, 'manual', now()
  );
  run("UPDATE books SET status = 'available', monitored = 1 WHERE id = ?", book.id);
  if (previous && path.resolve(previous.path) !== path.resolve(target)) {
    run('DELETE FROM book_files WHERE id = ?', previous.id);
    await fsp.rm(previous.path, { force: true }).catch(() => {});
  }
  await embedBookMetadata(book, target).catch(() => {});
  await pruneEmptyDirs(path.dirname(source), downloads);

  logEvent('imported', book.title, `Manually imported ${path.basename(source)}`, book.id);
  notify('imported', { title: book.title, bookId: book.id, message: `Manually imported ${path.basename(target)}` }).catch(() => {});
  return { ok: true, bookId: book.id, path: target, format, replaced: !!previous, moved: true };
}

const unknownName = (value) => !String(value || '').trim() || /^unknown(\s+author)?$/i.test(String(value).trim());

/**
 * Adds one file that is already on a shelf under a real author. A file with
 * no author stays in the import list; nothing is filed under Unknown.
 */
export async function adoptAsNew({ path: filePath, title, authorName, authorKey, foreignId, edition }) {
  const source = path.resolve(String(filePath || ''));
  const shelf = libraryPlace(source);
  if (!shelf) throw fail(400, 'Only a file already inside a library folder can be added in place');
  const stat = await fsp.stat(source).catch(() => null);
  if (!stat?.isFile()) throw fail(400, 'That file is no longer there');
  if (!hasBookExtension(source)) throw fail(400, 'That is not a book or audiobook file');
  if (get('SELECT id FROM book_files WHERE path = ?', source)) {
    throw fail(409, 'That file is already in the library');
  }

  const guessed = guessFromPath(source, shelf.path);
  const identity = identifyFile(source, guessed);
  const bookTitle = String(title || identity.title || guessed.title || path.basename(source)).trim();
  const who = String(authorName || identity.author || guessed.author || '').trim();
  if (unknownName(who)) {
    throw fail(400, 'This file has no author match yet. Pick a search result, or leave it unmatched.');
  }
  let author = get('SELECT * FROM authors WHERE lower(name) = lower(?)', who);
  if (!author) {
    const info = run(
      'INSERT INTO authors(foreign_id, name, sort_name, monitored, monitor_policy, folder, added_at) VALUES(?,?,?,0,?,?,?)',
      authorKey || `local-disk-${crypto.createHash('sha1').update(who.toLowerCase()).digest('hex').slice(0, 10)}`, who, who, 'none', shelf.path, now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
  }
  const workId = foreignId || `local-file-${crypto.createHash('sha1').update(path.relative(shelf.path, source)).digest('hex').slice(0, 12)}`;
  const existing = get(
    'SELECT id FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = ?',
    author.id, workId, shelf.mediaType
  );
  if (existing) throw fail(409, 'That file was already added');
  const info = run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type)
     VALUES(?,?,?,?,0,'available',?,?)`,
    author.id, workId, bookTitle, bookTitle.toLowerCase().replace(/^(the|a|an)\s+/, ''), now(), shelf.mediaType
  );
  const book = get('SELECT * FROM books WHERE id = ?', Number(info.lastInsertRowid));
  const format = path.extname(source).slice(1).toLowerCase();
  if (edition && typeof edition === 'object') {
    run(`UPDATE books SET edition_key = ?, publisher = ?, isbn = ?, language = ?, cover_url = COALESCE(NULLIF(?, ''), cover_url),
        page_count = ?, narrator = ? WHERE id = ?`,
    edition.sourceKey || null, edition.publisher || null, edition.isbn || null, edition.language || null,
    edition.coverUrl || '', edition.pages || null, edition.narrator || null, book.id);
  }
  if (/OL\d+W/.test(String(workId))) {
    applyCatalogueMetadata(book.id, await getWorkDetails(workId).catch(() => null), edition);
  }
  const fresh = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', book.id);
  await recordInPlace(fresh, source, format);
  await embedBookMetadata(fresh, source).catch(() => {});
  await pushToCalibre(fresh, { filePath: source }).catch(() => {});
  return { ok: true, bookId: book.id, path: source, title: fresh.title, author: who, mediaType: shelf.mediaType, moved: false, confidence: identity.confidence };
}

/** Copy the matched work and edition onto the shelf row. */
export function applyCatalogueMetadata(bookId, details, edition = null) {
  if (!details) return;
  const title = String(details.title || '').trim();
  run(`UPDATE books SET
      title = COALESCE(NULLIF(?, ''), title),
      sort_title = CASE WHEN ? != '' THEN ? ELSE sort_title END,
      overview = COALESCE(NULLIF(?, ''), overview),
      release_date = COALESCE(?, release_date),
      series = COALESCE(NULLIF(?, ''), series),
      series_index = COALESCE(NULLIF(?, ''), series_index),
      series_ref = CASE WHEN ? != '' THEN ? ELSE series_ref END,
      cover_url = COALESCE(NULLIF(?, ''), cover_url),
      isbn = COALESCE(NULLIF(isbn, ''), ?),
      publisher = COALESCE(NULLIF(publisher, ''), ?)
    WHERE id = ?`,
  title, title, title.toLowerCase().replace(/^(the|a|an)\s+/, ''),
  details.overview || '', details.releaseDate || null,
  details.series || '', details.seriesIndex || '',
  details.seriesRef || '', details.seriesRef || '',
  edition?.coverUrl || details.coverUrl || details.workCoverUrl || '',
  edition?.isbn || details.isbn || '',
  edition?.publisher || details.publisher || '',
  bookId);
}

/** Points a book at a different catalogue record and author. The file stays put. */
export async function rematchBook(bookId, { title, authorName, authorKey, foreignId, edition } = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) throw fail(404, 'Book not found');
  const who = String(authorName || '').trim();
  if (unknownName(who)) throw fail(400, 'Pick the author this book belongs to');
  let author = authorKey ? get('SELECT * FROM authors WHERE foreign_id = ?', authorKey) : null;
  if (!author) author = get('SELECT * FROM authors WHERE lower(name) = lower(?)', who);
  if (!author) {
    const info = run(
      'INSERT INTO authors(foreign_id, name, sort_name, monitored, monitor_policy, folder, added_at) VALUES(?,?,?,0,?,?,?)',
      authorKey || `local-disk-${crypto.createHash('sha1').update(who.toLowerCase()).digest('hex').slice(0, 10)}`,
      who, who, 'none', '', now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
  }
  const workId = foreignId || book.foreign_id;
  run('UPDATE books SET author_id = ?, foreign_id = ?, title = ?, sort_title = ? WHERE id = ?',
    author.id, workId, title || book.title, String(title || book.title).toLowerCase(), book.id);
  if (edition && typeof edition === 'object') {
    run(`UPDATE books SET edition_key = ?, publisher = ?, isbn = ?, language = ?, cover_url = COALESCE(NULLIF(?, ''), cover_url) WHERE id = ?`,
      edition.sourceKey || null, edition.publisher || null, edition.isbn || null, edition.language || null, edition.coverUrl || '', book.id);
  }
  if (/OL\d+W/.test(String(workId))) {
    applyCatalogueMetadata(book.id, await getWorkDetails(workId).catch(() => null), edition);
  }
  const fresh = get('SELECT b.*, a.name AS author_name, f.path AS file_path FROM books b JOIN authors a ON a.id = b.author_id LEFT JOIN book_files f ON f.book_id = b.id WHERE b.id = ?', book.id);
  if (fresh?.file_path) await embedBookMetadata(fresh, fresh.file_path).catch(() => {});
  await pushToCalibre(fresh, { filePath: fresh?.file_path }).catch(() => {});
  return fresh;
}

/** Books a person can pick from in the manual import screen. */
export function importTargets() {
  return all(`SELECT b.id, b.title, b.media_type, a.name AS author_name
    FROM books b JOIN authors a ON a.id = b.author_id
    ORDER BY a.sort_name COLLATE NOCASE, b.sort_title COLLATE NOCASE`);
}

export { libraryRoot };
