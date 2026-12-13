// Root folders: one shelf per media type, and optionally per author or book.
//
// Several roots exist because an ebook library and an audiobook library usually
// live on different shares (or different disks) and must never be mixed. The
// setting `rootFolder` stays as the fallback so an upgrade in place keeps working.
import { all, get, run, now, bool, getSettings } from './db.js';
import { isGoogleBookId } from './sources.js';

export const MEDIA_TYPES = ['ebook', 'audiobook'];
const mediaType = (value) => (String(value) === 'audiobook' ? 'audiobook' : 'ebook');

const shape = (row) => (row ? { ...row, is_default: !!row.is_default, media_type: mediaType(row.media_type) } : null);

const fail = (status, message) => Object.assign(new Error(message), { status });

export function listRoots() {
  return all('SELECT * FROM root_folders ORDER BY media_type ASC, is_default DESC, id ASC').map(shape);
}

export function findRoot(id) {
  const number = Number(id);
  if (!Number.isInteger(number) || number <= 0) return null;
  return shape(get('SELECT * FROM root_folders WHERE id = ?', number));
}

/** The root a book belongs in, after its own and its author's overrides. */
export function rootFor({ book = null, author = null } = {}) {
  const direct = findRoot(book?.root_folder_id) || findRoot(author?.root_folder_id);
  if (direct) return direct;

  const wanted = mediaType(book?.media_type);
  const roots = listRoots();
  return roots.find((row) => row.media_type === wanted && row.is_default)
    || roots.find((row) => row.media_type === wanted)
    || roots[0]
    || { path: getSettings().rootFolder, media_type: wanted, is_default: true };
}

export function rootPathFor(book, author) {
  return rootFor({ book, author }).path;
}

export function listRootPaths() {
  const paths = new Set(listRoots().map((row) => row.path).filter(Boolean));
  const configured = getSettings().rootFolder;
  if (configured) paths.add(configured);
  return [...paths];
}

export function createRoot({ path, mediaType: type = 'ebook', isDefault = false }) {
  const clean = String(path || '').trim();
  if (!clean) throw fail(400, 'A root folder needs a path');
  if (!clean.startsWith('/')) throw fail(400, 'Use an absolute path, for example /books');
  if (get('SELECT id FROM root_folders WHERE path = ?', clean)) throw fail(409, 'That folder is already a root folder');

  if (isDefault) run('UPDATE root_folders SET is_default = 0 WHERE media_type = ?', mediaType(type));
  const info = run('INSERT INTO root_folders(path, media_type, is_default, created_at) VALUES(?,?,?,?)',
    clean, mediaType(type), isDefault ? 1 : 0, now());
  return findRoot(Number(info.lastInsertRowid));
}

export function updateRoot(id, patch = {}) {
  const root = findRoot(id);
  if (!root) throw fail(404, 'Root folder not found');
  const path = String(patch.path ?? root.path).trim();
  if (!path.startsWith('/')) throw fail(400, 'Use an absolute path, for example /books');
  const type = patch.mediaType === undefined ? root.media_type : mediaType(patch.mediaType);
  const isDefault = patch.isDefault === undefined ? root.is_default : !!patch.isDefault;
  if (isDefault) run('UPDATE root_folders SET is_default = 0 WHERE media_type = ? AND id <> ?', type, root.id);
  run('UPDATE root_folders SET path = ?, media_type = ?, is_default = ? WHERE id = ?', path, type, isDefault ? 1 : 0, root.id);
  return findRoot(root.id);
}

/** Removing a root frees its books and authors; nothing on disk is deleted. */
export function deleteRoot(id) {
  const root = findRoot(id);
  if (!root) throw fail(404, 'Root folder not found');
  if (listRoots().length === 1) throw fail(400, 'Keep at least one root folder');
  run('UPDATE books SET root_folder_id = NULL WHERE root_folder_id = ?', root.id);
  run('UPDATE authors SET root_folder_id = NULL WHERE root_folder_id = ?', root.id);
  run('DELETE FROM root_folders WHERE id = ?', root.id);
  if (root.is_default) {
    const next = get('SELECT id FROM root_folders WHERE media_type = ? ORDER BY id LIMIT 1', root.media_type);
    if (next) run('UPDATE root_folders SET is_default = 1 WHERE id = ?', next.id);
  }
  return { ok: true };
}

/**
 * What a monitor policy means for the books already on the shelf.
 * - all: everything watched (the old behaviour)
 * - future: only books that are not out yet
 * - missing: only books without a file
 * - none: nothing watched
 */
export function booksForPolicy(authorId, policy) {
  const books = all('SELECT id, release_date, (SELECT COUNT(*) FROM book_files f WHERE f.book_id = books.id) AS files FROM books WHERE author_id = ?', authorId);
  const today = new Date().toISOString().slice(0, 10);
  return books.filter((book) => {
    switch (policy) {
      case 'none': return false;
      case 'future': return String(book.release_date || '') > today;
      case 'missing': return Number(book.files) === 0;
      default: return true;
    }
  }).map((book) => book.id);
}

/** Every book under an author, so the Google-only leads can be left out. */
const booksOf = (authorId) => all('SELECT id, foreign_id FROM books WHERE author_id = ?', Number(authorId));

export function applyMonitorPolicy(authorId, policy = get('SELECT monitor_policy FROM authors WHERE id = ?', Number(authorId))?.monitor_policy || 'all') {
  const wanted = new Set(booksForPolicy(Number(authorId), policy));
  let watched = 0;
  for (const book of booksOf(authorId)) {
    // A lead from Google Books is outside the rule: it keeps the switch the
    // reader gave it, so a rule can never start a search for one.
    if (isGoogleBookId(book.foreign_id)) continue;
    const on = wanted.has(book.id) ? 1 : 0;
    run('UPDATE books SET monitored = ? WHERE id = ?', on, book.id);
    watched += on;
  }
  return watched;
}

/** The "monitor all books" switch on an author. Google-only leads stay as they are. */
export function monitorAllBooks(authorId, monitored) {
  for (const book of booksOf(authorId)) {
    if (!isGoogleBookId(book.foreign_id)) run('UPDATE books SET monitored = ? WHERE id = ?', bool(monitored), book.id);
  }
}
