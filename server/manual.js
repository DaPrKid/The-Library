// Manual import: choose a file (or folder) sitting in downloads and say exactly
// which book it is. Automatic matching is good at the common case and useless
// for the file whose name is `9780441013593.epub`, which is where this comes in.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import {
  buildImportPath, buildAudiobookDir, availablePath, hasBookExtension, isAudioFile, isInside, libraryRoot,
  moveFile, pruneEmptyDirs, sanitize,
} from './paths.js';
import { titleScore, normaliseName } from './queue.js';
import { embedBookMetadata } from './embed.js';
import { notify } from './notify.js';
import { getWorkDetails, getWorkEdition, searchBooks, sortName } from './metadata.js';
import { resolveCover } from './covers.js';
import { normTitle, wikidataCatalogue } from './sources.js';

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

const NAME_STOPWORDS = /\b(of|the|and|in|a|an|to|for|with|from|at|by|on)\b/i;

/** `Jennifer L Armentrout` and `J.R.R. Tolkien` read as people; titles do not. */
const looksLikeName = (value) => {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  if (NAME_STOPWORDS.test(value)) return false;
  return words.every((word) => /^[A-Z][\p{L}.'’-]*$/u.test(word));
};

/** Guesses from `Author - Title`, `Title - Author`, `Title (2019)` and the folder. */
export function guessFromPath(filePath, root) {
  const base = path.basename(filePath, path.extname(filePath));
  const folder = path.relative(root, path.dirname(filePath)).split(path.sep).filter(Boolean);
  let title = base;
  let author = '';

  // Both `Author - Title` and `Title - Author` are common, so the side that
  // reads like a person's name is taken as the author and the rest as the title.
  // That also handles `Title - Series - Author`, which release groups produce.
  const parts = base.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1 && looksLikeName(parts[parts.length - 1])) {
    author = parts.pop();
    title = parts.join(' - ');
  } else if (parts.length > 1 && looksLikeName(parts[0])) {
    author = parts.shift();
    title = parts.join(' - ');
  }

  if (!author && folder.length) {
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

const sortTitle = (title) => String(title).toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/\s+/g, ' ').trim();

// One lookup per distinct guess, kept for the life of the process: reopening the
// import screen should not re-ask Open Library about the same filenames.
const metadataCache = new Map();
const METADATA_LOOKUPS = 12;

/** Share of the guessed title's words that the candidate title contains. */
const overlapScore = (candidate, wanted) => {
  const words = normaliseName(wanted).split(' ').filter((word) => word.length >= 3);
  if (!words.length) return 0;
  const text = normaliseName(candidate);
  return words.filter((word) => text.includes(word)).length / words.length;
};

/**
 * What Open Library says this file is. The library can only suggest books it
 * already has, which is useless for a file nobody has added yet, so a guess is
 * searched upstream and the best-fitting works come back as import targets.
 */
export async function lookupWork(guess) {
  const title = String(guess?.title || '').trim();
  if (!title) return [];
  const cacheKey = `${normaliseName(title)}|${normaliseName(guess.author || '')}`;
  if (metadataCache.has(cacheKey)) return metadataCache.get(cacheKey);

  let found = [];
  try {
    found = await searchBooks([title, guess.author].filter(Boolean).join(' '));
  } catch { found = []; }

  const matches = found.map((entry) => ({
    foreignId: entry.foreignId,
    title: entry.title,
    author: entry.authorName,
    authorKey: entry.authorKey,
    year: entry.releaseDate ? String(entry.releaseDate).slice(0, 4) : '',
    coverUrl: entry.coverUrl,
    score: Math.round(overlapScore(entry.title, title) * 10)
      + (guess.author && normaliseName(entry.authorName).includes(normaliseName(guess.author)) ? 5 : 0),
  }))
    .filter((match) => match.score >= 6)
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, 4);

  metadataCache.set(cacheKey, matches);
  return matches;
}

/**
 * Every file in downloads the library does not already own, with the books whose
 * titles fit it best and the Open Library works that fit the filename. Library
 * suggestions come first: an existing book is always the safer import target.
 */
export async function listCandidates() {
  const settings = getSettings();
  const root = settings.downloadsFolder;
  if (!root) return { root, files: [] };

  const onDisk = await walk(root);
  const known = new Set(all('SELECT path FROM book_files').map((row) => path.resolve(row.path)));
  const books = all(`SELECT b.id, b.title, b.media_type, a.name AS author_name,
      (SELECT format FROM book_files f WHERE f.book_id = b.id ORDER BY id LIMIT 1) AS file_format
    FROM books b JOIN authors a ON a.id = b.author_id`);

  const files = [];
  for (const file of onDisk) {
    if (known.has(path.resolve(file))) continue;
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat) continue;

    const guess = guessFromPath(file, root);
    const suggestions = books
      .map((book) => {
        const score = titleScore(file, book.title) + (guess.title ? titleScore(guess.title, book.title) : 0)
          + (guess.author && normaliseName(book.author_name).includes(normaliseName(guess.author)) ? 1 : 0);
        return { id: book.id, title: book.title, author: book.author_name, mediaType: book.media_type, hasFile: !!book.file_format, score };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, 5);

    files.push({
      path: file,
      relative: path.relative(root, file),
      format: path.extname(file).slice(1).toLowerCase(),
      size: stat.size,
      guess,
      suggestions,
      matches: [],
    });
  }

  // Files nothing in the library fits are exactly the ones worth asking about.
  const pending = [...new Set(files
    .filter((file) => !file.suggestions.length && file.guess.title)
    .map((file) => JSON.stringify({ title: file.guess.title, author: file.guess.author })))]
    .slice(0, METADATA_LOOKUPS);
  await Promise.all(pending.map((entry) => lookupWork(JSON.parse(entry))));

  for (const file of files) file.matches = await lookupWork(file.guess);

  return { root, files };
}

/**
 * The book a file describes, created on the spot when Open Library knows it and
 * the library does not. A work already in the library is reused, so importing a
 * second format lands on the book that exists instead of a duplicate.
 */
async function bookFromWork(work, source) {
  const foreignId = String(work?.foreignId || '').trim();
  if (!foreignId || /^local-/.test(foreignId)) return null;

  const existing = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.foreign_id = ?', foreignId);
  if (existing) return existing;

  const details = await getWorkDetails(foreignId).catch(() => null);
  const title = String(work.title || details?.title || '').trim();
  const authorName = String(work.author || '').trim();
  if (!title || !authorName) return null;

  const authorKey = String(work.authorKey || '').trim();
  let author = authorKey ? get('SELECT * FROM authors WHERE foreign_id = ?', authorKey) : null;
  if (!author) author = get('SELECT * FROM authors WHERE name = ? COLLATE NOCASE', authorName);
  if (!author) {
    const created = run(
      'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
      authorKey || `local-${Date.now()}`, authorName, sortName(authorName), '', '', 1,
      path.join(getSettings().rootFolder, sanitize(authorName)), now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(created.lastInsertRowid));
  }

  // The work record carries the description and the series; the printings carry
  // a jacket, which resolveCover picks below.
  const edition = await getWorkEdition(foreignId).catch(() => null);
  let releaseDate = details?.releaseDate || (work.year ? `${String(work.year).slice(0, 4)}-01-01` : null);
  let series = details?.series || '';
  let seriesIndex = details?.seriesIndex || '';
  let seriesRef = details?.seriesRef || '';
  if (!series) {
    // Open Library only carries a series when someone filled it in on the work;
    // Wikidata knows the series and the volume number for most commercial books.
    const catalogue = await wikidataCatalogue(authorName).catch(() => null);
    const hit = catalogue?.entries?.get(normTitle(title));
    if (hit?.series) {
      series = hit.series;
      seriesIndex = hit.seriesIndex || '';
      seriesRef = hit.seriesRef || '';
      releaseDate = releaseDate || hit.releaseDate || null;
    }
  }
  const created = run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored,
       status, added_at, media_type, publisher, page_count, isbn, language, series, series_index, series_ref,
       series_checked, cover_checked)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    author.id, foreignId, title, sortTitle(title), releaseDate,
    details?.overview || '', details?.coverUrl || '', 1, 'wanted', now(),
    isAudioFile(source) ? 'audiobook' : 'ebook',
    edition?.publisher || null, edition?.pageCount || null, edition?.isbn || null, edition?.language || null,
    series, seriesIndex, seriesRef, 1, 1
  );
  const bookId = Number(created.lastInsertRowid);
  await resolveCover(bookId).catch(() => {});
  logEvent('bookAdded', title, `Added from a manual import (${authorName})`, bookId);
  return get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', bookId);
}

/**
 * Moves one file into the library for the chosen book — an existing one, or the
 * Open Library work picked for it. Uses the same naming, format slot and
 * metadata embedding as a finished download.
 */
export async function applyManualImport({ path: filePath, bookId, work }) {
  const settings = getSettings();
  const source = path.resolve(String(filePath || ''));
  const downloads = path.resolve(settings.downloadsFolder || '');
  if (!filePath) throw fail(400, 'Pick a file to import');
  if (!downloads || !isInside(downloads, source)) {
    throw fail(400, 'Only files inside the downloads folder can be imported');
  }

  const stat = await fsp.stat(source).catch(() => null);
  if (!stat || !stat.isFile()) throw fail(400, 'That file is no longer in downloads');
  if (!hasBookExtension(source)) throw fail(400, 'That is not a book or audiobook file');

  const book = bookId
    ? get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', Number(bookId))
    : await bookFromWork(work, source);
  if (!book) throw fail(404, 'Pick the book this file belongs to');

  const author = { name: book.author_name };
  const format = path.extname(source).slice(1).toLowerCase();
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
  return { ok: true, bookId: book.id, path: target, format, replaced: !!previous };
}

/** Books a person can pick from in the manual import screen. */
export function importTargets() {
  return all(`SELECT b.id, b.title, b.media_type, a.name AS author_name
    FROM books b JOIN authors a ON a.id = b.author_id
    ORDER BY a.sort_name COLLATE NOCASE, b.sort_title COLLATE NOCASE`);
}

export { libraryRoot };
