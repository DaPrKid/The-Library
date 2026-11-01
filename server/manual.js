// Manual import: choose a file (or folder) sitting in downloads and say exactly
// which book it is. Automatic matching is good at the common case and useless
// for the file whose name is `9780441013593.epub`, which is where this comes in.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import {
  buildImportPath, buildAudiobookDir, availablePath, hasBookExtension, isInside, libraryRoot, moveFile,
  pruneEmptyDirs, sanitize,
} from './paths.js';
import { titleScore, normaliseName } from './queue.js';
import { embedBookMetadata } from './embed.js';
import { notify } from './notify.js';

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

/**
 * Every file in downloads the library does not already own, with the books whose
 * titles fit it best. Suggestions come from the whole library, best match first,
 * so a file can be assigned even when the book already has another format.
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
    });
  }

  return { root, files };
}

/**
 * Moves one file into the library for the chosen book. Uses the same naming,
 * format slot and metadata embedding as a finished download.
 */
export async function applyManualImport({ path: filePath, bookId }) {
  const settings = getSettings();
  const source = path.resolve(String(filePath || ''));
  const downloads = path.resolve(settings.downloadsFolder || '');
  if (!filePath) throw fail(400, 'Pick a file to import');
  if (!downloads || !isInside(downloads, source)) {
    throw fail(400, 'Only files inside the downloads folder can be imported');
  }

  const book = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', Number(bookId));
  if (!book) throw fail(404, 'Pick the book this file belongs to');

  const stat = await fsp.stat(source).catch(() => null);
  if (!stat || !stat.isFile()) throw fail(400, 'That file is no longer in downloads');
  if (!hasBookExtension(source)) throw fail(400, 'That is not a book or audiobook file');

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
