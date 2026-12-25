// Metadata edit history and undo. Every manual metadata save keeps the old field
// values and a copy of each book file it is about to rewrite, so a bad save can
// be rolled back from the book menu or the History list.
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, now, paths, logEvent } from './db.js';
import { canWriteMetadata } from './formats.js';
import { sortName } from './metadata.js';
import { embedBookMetadata } from './embed.js';

const MAX_REVISIONS = 15;
const HISTORY_DIR = path.join(paths.data, 'book-history');

// Fields a person can change in the editor (and that undo puts back).
const SNAPSHOT_FIELDS = [
  'title', 'sort_title', 'author_id', 'series', 'series_index', 'release_date', 'overview',
  'cover_url', 'cover_checked', 'cover_local', 'publisher', 'page_count', 'isbn', 'language',
  'tags', 'metadata_locked', 'read_status', 'rating', 'notes',
];

export const REVISION_FIELD_LABELS = {
  title: 'Title', sort_title: 'Title sort', author_id: 'Author', author_name: 'Author',
  series: 'Series', series_index: 'Series index', release_date: 'Published',
  overview: 'Comments', cover_url: 'Cover', cover_checked: 'Cover', cover_local: 'Cover',
  publisher: 'Publisher', page_count: 'Pages', isbn: 'ISBN', language: 'Language',
  tags: 'Tags', metadata_locked: 'Edit lock', read_status: 'Reading status',
  rating: 'Rating', notes: 'Notes',
};

export const historyDirectory = (bookId) => path.join(HISTORY_DIR, String(bookId));

function snapshotOf(book) {
  const author = get('SELECT name FROM authors WHERE id = ?', book.author_id);
  const snapshot = { author_name: author?.name || '' };
  for (const key of SNAPSHOT_FIELDS) snapshot[key] = book[key] ?? null;
  return snapshot;
}

/** Removes the oldest snapshots and their file copies beyond the kept limit. */
function pruneRevisions(bookId) {
  const rows = all('SELECT id FROM book_revisions WHERE book_id = ? ORDER BY id DESC', bookId);
  const extra = rows.slice(MAX_REVISIONS);
  if (!extra.length) return;
  const dir = historyDirectory(bookId);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* no backups yet */ }
  for (const row of extra) {
    for (const name of names) {
      if (name.startsWith(`${row.id}-`)) {
        try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* already gone */ }
      }
    }
    run('DELETE FROM book_revisions WHERE id = ?', row.id);
  }
}

/**
 * Saves the book's current values (and, when asked, copies of the files that
 * will be rewritten) before the caller changes the row.
 */
export function createRevision(bookId, { summary = '', kind = 'edit', backupFiles = true } = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) throw Object.assign(new Error('Book not found'), { status: 404 });
  const snapshot = snapshotOf(book);
  const info = run(
    'INSERT INTO book_revisions(book_id, created_at, summary, kind, snapshot, files) VALUES(?,?,?,?,?,?)',
    book.id, now(), summary, kind, JSON.stringify(snapshot), '[]'
  );
  const id = Number(info.lastInsertRowid);
  const files = [];
  if (backupFiles) {
    const dir = historyDirectory(book.id);
    for (const file of all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id)) {
      const format = String(file.format || path.extname(file.path).slice(1)).toLowerCase();
      if (!canWriteMetadata(format) || !fs.existsSync(file.path)) continue;
      try { if (fs.statSync(file.path).nlink > 1) continue; } catch { continue; }
      try {
        fs.mkdirSync(dir, { recursive: true });
        const backup = `${id}-${file.id}-${path.basename(file.path)}`;
        const backupPath = path.join(dir, backup);
        fs.copyFileSync(file.path, backupPath);
        files.push({ fileId: file.id, path: file.path, backup, size: fs.statSync(backupPath).size });
      } catch (err) {
        files.push({ fileId: file.id, path: file.path, backup: null, error: err.message });
      }
    }
  }
  if (files.length) run('UPDATE book_revisions SET files = ? WHERE id = ?', JSON.stringify(files), id);
  pruneRevisions(book.id);
  return { id, bookId: book.id, summary, kind, files };
}

/** Recent edits for one book, newest first, with what restoring it would change. */
export function listRevisions(bookId, limit = 20) {
  const id = Number(bookId);
  const book = get('SELECT * FROM books WHERE id = ?', id);
  const current = book ? snapshotOf(book) : null;
  const rows = all('SELECT * FROM book_revisions WHERE book_id = ? ORDER BY id DESC LIMIT ?',
    id, Math.min(Math.max(Number(limit) || 20, 1), 50));
  return rows.map((row) => {
    let snapshot = {};
    let files = [];
    try { snapshot = JSON.parse(row.snapshot || '{}'); } catch { snapshot = {}; }
    try { files = JSON.parse(row.files || '[]'); } catch { files = []; }
    const changed = current
      ? SNAPSHOT_FIELDS.filter((key) => String(snapshot[key] ?? '') !== String(current[key] ?? ''))
        .map((key) => REVISION_FIELD_LABELS[key] || key)
      : [];
    if (current && snapshot.author_id !== current.author_id && !changed.includes('Author')) changed.unshift('Author');
    return {
      id: row.id,
      bookId: row.book_id,
      createdAt: row.created_at,
      summary: row.summary || '',
      kind: row.kind || 'edit',
      changed: [...new Set(changed)],
      files: files.length,
      canRestore: true,
    };
  });
}

/**
 * Puts a book back to the values and files of one earlier revision. The state
 * before the undo is saved first as a new revision, so the undo can be undone.
 */
export async function restoreRevision(bookId, revisionId) {
  const id = Number(bookId);
  const rev = get('SELECT * FROM book_revisions WHERE id = ? AND book_id = ?', Number(revisionId), id);
  if (!rev) throw Object.assign(new Error('That edit was not found'), { status: 404 });
  const book = get('SELECT * FROM books WHERE id = ?', id);
  if (!book) throw Object.assign(new Error('Book not found'), { status: 404 });

  let snapshot = {};
  let files = [];
  try { snapshot = JSON.parse(rev.snapshot || '{}'); } catch { snapshot = {}; }
  try { files = JSON.parse(rev.files || '[]'); } catch { files = []; }

  // Keep the current state so the restore itself can be reversed.
  const undoRevision = createRevision(id, {
    summary: `Before undoing: ${rev.summary || 'metadata edit'}`,
    kind: 'undo',
    backupFiles: true,
  });

  // The old author row may still exist; otherwise find or make one by name.
  let authorId = Number(snapshot.author_id) || book.author_id;
  if (!get('SELECT id FROM authors WHERE id = ?', authorId)) {
    const oldName = String(snapshot.author_name || '').trim();
    let author = oldName ? get('SELECT id FROM authors WHERE name = ? COLLATE NOCASE', oldName) : null;
    if (!author && oldName) {
      const info = run(
        'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
        `local-${Date.now()}-${Math.floor(Math.random() * 10000)}`, oldName, sortName(oldName), '', '', 0, '', now()
      );
      author = { id: Number(info.lastInsertRowid) };
    }
    authorId = author?.id || book.author_id;
  }

  // A cached cover file may be gone; then the remote cover URL refills it.
  let coverLocal = snapshot.cover_local ?? null;
  if (coverLocal) {
    const coverPath = path.join(paths.data, 'covers', path.basename(String(coverLocal)));
    if (!fs.existsSync(coverPath)) coverLocal = null;
  }

  const title = String(snapshot.title || book.title);
  const values = {
    title,
    sort_title: String(snapshot.sort_title || title.toLowerCase().replace(/^(the|a|an)\s+/, '').trim()),
    author_id: authorId,
    series: snapshot.series ?? null,
    series_index: snapshot.series_index ?? null,
    release_date: snapshot.release_date ?? null,
    overview: snapshot.overview ?? '',
    cover_url: snapshot.cover_url ?? '',
    cover_checked: snapshot.cover_checked ?? 0,
    cover_local: coverLocal,
    publisher: snapshot.publisher ?? null,
    page_count: snapshot.page_count ?? null,
    isbn: snapshot.isbn ?? null,
    language: snapshot.language ?? null,
    tags: snapshot.tags ?? null,
    metadata_locked: Number(snapshot.metadata_locked) ? 1 : 0,
    read_status: ['unread', 'reading', 'read'].includes(snapshot.read_status) ? snapshot.read_status : 'unread',
    rating: snapshot.rating ?? null,
    notes: snapshot.notes ?? null,
  };
  const keys = Object.keys(values);
  run(`UPDATE books SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
    ...keys.map((key) => values[key]), id);

  // Put the old file bytes back where the revision recorded them.
  const restored = new Set();
  const dir = historyDirectory(id);
  for (const entry of files) {
    if (!entry.backup || !entry.path) continue;
    const backupPath = path.join(dir, path.basename(String(entry.backup)));
    if (!fs.existsSync(backupPath)) continue;
    try {
      fs.mkdirSync(path.dirname(entry.path), { recursive: true });
      fs.copyFileSync(backupPath, entry.path);
      const row = entry.fileId
        ? get('SELECT id FROM book_files WHERE id = ? AND book_id = ?', entry.fileId, id)
        : null;
      if (row) {
        const clash = get('SELECT id FROM book_files WHERE book_id = ? AND path = ? AND id <> ?',
          id, entry.path, row.id);
        if (!clash) {
          run('UPDATE book_files SET path = ?, size = ? WHERE id = ?',
            entry.path, fs.statSync(entry.path).size, row.id);
        }
        restored.add(row.id);
      } else {
        const exists = get('SELECT id FROM book_files WHERE book_id = ? AND path = ?', id, entry.path);
        if (!exists) {
          const info = run(
            'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
            id, entry.path, fs.statSync(entry.path).size,
            path.extname(entry.path).slice(1).toLowerCase(), null, now()
          );
          restored.add(Number(info.lastInsertRowid));
        }
      }
    } catch { /* leave the current file in place when a copy fails */ }
  }

  // A file without a backup copy still needs to match the restored row.
  const fresh = get(
    `SELECT b.*, a.name AS author_name, a.sort_name AS author_sort
     FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?`, id);
  for (const file of all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', id)) {
    if (restored.has(file.id)) continue;
    if (fresh) await embedBookMetadata(fresh, file.path, { log: false }).catch(() => {});
  }

  logEvent('metadataRestored', fresh?.title || title,
    `Restored metadata from ${String(rev.created_at).slice(0, 10)}${rev.summary ? ` (${rev.summary})` : ''}`,
    id, undoRevision.id);
  return { ok: true, bookId: id, restoredFrom: rev.id, undoRevisionId: undoRevision.id };
}
