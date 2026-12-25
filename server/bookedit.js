// Shared book editor logic: one place that applies a person's metadata changes,
// saves an undo snapshot, syncs the author row and rewrites the book's files.
// The single-book editor, batch editing and tests all use it.
import { all, get, run, logEvent, bool } from './db.js';
import { normalizeDate, sortName } from './metadata.js';
import { splitTags, normalizeTags } from './metaedit.js';
import { embedBookMetadata } from './embed.js';
import { createRevision, REVISION_FIELD_LABELS } from './bookhistory.js';

const AUTHOR_BOOK_SQL = `
  SELECT b.*, a.name AS author_name, a.sort_name AS author_sort
  FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?`;

const cleanText = (value) => (value === null || value === undefined || String(value).trim() === ''
  ? null : String(value).trim());
const titleSort = (title) => String(title).toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/\s+/g, ' ').trim();
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Everything the editor needs to know about the book's current row. */
export function freshBook(bookId) {
  return get(AUTHOR_BOOK_SQL, Number(bookId));
}

/** Rewrites the embedded metadata of every file this book holds. */
export async function rewriteBookFiles(bookId) {
  const book = freshBook(bookId);
  if (!book) throw fail(404, 'Book not found');
  const results = [];
  for (const file of all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id)) {
    const result = await embedBookMetadata(book, file.path);
    results.push({ fileId: file.id, path: file.path, ...result });
  }
  return results;
}

/**
 * Applies a metadata patch to one book. Returns the fresh joined row, the
 * semantic list of changes, the undo revision id and file write results.
 */
export async function applyBookChanges(bookId, body = {}, {
  source = 'hand',
  rewrite = true,
  backupFiles = rewrite,
  revisionSummary = '',
} = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) throw fail(404, 'Book not found');

  const changes = {};

  if (body.title !== undefined) {
    const title = cleanText(body.title);
    if (!title) throw fail(400, 'Title cannot be empty');
    changes.title = title;
    changes.sort_title = titleSort(title);
  }
  if (body.sort_title !== undefined) {
    const sortTitle = cleanText(body.sort_title);
    if (sortTitle) changes.sort_title = sortTitle;
  }

  // The author is its own row, so a new name finds or makes one after the snapshot.
  let requestedAuthor;
  if (body.author_name !== undefined) requestedAuthor = cleanText(body.author_name);
  else if (body.authorName !== undefined) requestedAuthor = cleanText(body.authorName);
  if (requestedAuthor === null) throw fail(400, 'Author cannot be empty');
  const currentAuthor = get('SELECT name FROM authors WHERE id = ?', book.author_id);
  const authorChanged = requestedAuthor !== undefined && requestedAuthor !== (currentAuthor?.name || '');

  if (body.series !== undefined) changes.series = cleanText(body.series);
  if (body.series_index !== undefined) changes.series_index = cleanText(body.series_index);
  if (body.release_date !== undefined) changes.release_date = normalizeDate(cleanText(body.release_date));
  if (body.overview !== undefined) changes.overview = cleanText(body.overview) || '';
  if (body.publisher !== undefined) changes.publisher = cleanText(body.publisher);
  if (body.language !== undefined) changes.language = cleanText(body.language);
  if (body.isbn !== undefined) changes.isbn = cleanText(body.isbn);
  if (body.tags !== undefined) {
    const tags = normalizeTags(body.tags);
    changes.tags = tags.length ? tags.join(', ') : null;
  }
  if (body.page_count !== undefined) {
    const pages = Number(body.page_count);
    changes.page_count = Number.isFinite(pages) && pages > 0 ? Math.round(pages) : null;
  }
  if (body.read_status !== undefined) {
    const status = String(body.read_status || 'unread').trim().toLowerCase();
    if (!['unread', 'reading', 'read'].includes(status)) {
      throw fail(400, 'Reading status must be unread, reading or read');
    }
    changes.read_status = status;
  }
  if (body.rating !== undefined) {
    if (body.rating === null || body.rating === '') {
      changes.rating = null;
    } else {
      const value = Number(body.rating);
      if (!Number.isFinite(value) || value < 0 || value > 5) {
        throw fail(400, 'Rating must be between 1 and 5');
      }
      changes.rating = value > 0 ? Math.round(value) : null;
    }
  }
  if (body.notes !== undefined) changes.notes = cleanText(body.notes) || '';
  if (body.cover_url !== undefined) {
    const raw = cleanText(body.cover_url) || '';
    // The editor shows the local cover proxy URL. Keeping it is not a change.
    const isLocalCover = new RegExp(`^/api/books/${book.id}/cover(?:[?#].*)?$`).test(raw);
    if (!isLocalCover) {
      changes.cover_url = raw;
      // Chosen by hand: refreshes leave it alone; the cache refills from the URL.
      changes.cover_checked = 2;
      changes.cover_local = null;
    }
  }

  // These do not change embedded metadata, so they never trigger a file rewrite.
  if (body.monitored !== undefined) {
    run('UPDATE books SET monitored = ? WHERE id = ?', bool(body.monitored), book.id);
  }
  if (body.quality_profile_id !== undefined) {
    run('UPDATE books SET quality_profile_id = ? WHERE id = ?',
      body.quality_profile_id ? Number(body.quality_profile_id) : null, book.id);
  }
  if (body.root_folder_id !== undefined) {
    run('UPDATE books SET root_folder_id = ? WHERE id = ?',
      body.root_folder_id ? Number(body.root_folder_id) : null, book.id);
  }
  if (body.release_profile_id !== undefined) {
    run('UPDATE books SET release_profile_id = ? WHERE id = ?',
      body.release_profile_id ? Number(body.release_profile_id) : null, book.id);
  }
  if (body.media_type !== undefined) {
    run('UPDATE books SET media_type = ? WHERE id = ?',
      body.media_type === 'audiobook' ? 'audiobook' : 'ebook', book.id);
  }

  const hasMetadataChange = Object.keys(changes).length > 0 || authorChanged;
  const changedKeys = [...Object.keys(changes), ...(authorChanged ? ['author_name'] : [])];
  let revision = null;

  if (hasMetadataChange) {
    const labelKeys = Object.keys(changes)
      .filter((key) => !(key === 'sort_title' && 'title' in changes))
      .concat(authorChanged ? ['author_name'] : []);
    const human = [...new Set(labelKeys.map((key) => REVISION_FIELD_LABELS[key] || key))];
    const summary = revisionSummary || `Edited ${human.join(', ')}`;
    // The snapshot is taken before ANY change, so undo also restores the lock
    // and the old file bytes exactly as they were.
    revision = createRevision(book.id, {
      summary,
      kind: source === 'hand' || source === 'restore' ? 'edit' : source,
      backupFiles,
    });

    if (authorChanged) {
      let author = get('SELECT id FROM authors WHERE name = ? COLLATE NOCASE', requestedAuthor);
      if (!author) {
        const info = run(
          'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
          `local-${Date.now()}-${Math.floor(Math.random() * 10000)}`, requestedAuthor, sortName(requestedAuthor), '', '', 0, '', new Date().toISOString()
        );
        author = { id: Number(info.lastInsertRowid) };
      }
      changes.author_id = author.id;
    }

    const entries = Object.entries(changes);
    if (entries.length) {
      run(`UPDATE books SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`,
        ...entries.map(([, value]) => value), book.id);
    }
    const message = source === 'hand' ? `Edited ${human.join(', ')} by hand` : summary;
    logEvent('bookEdited', changes.title || book.title, message, book.id, revision.id);
  }

  // The lock is saved after the snapshot, so undo restores the old lock too.
  if (body.metadata_locked !== undefined) {
    run('UPDATE books SET metadata_locked = ? WHERE id = ?', bool(body.metadata_locked), book.id);
  }

  let fresh = freshBook(book.id);
  const embedded = [];
  if (rewrite && hasMetadataChange && fresh) {
    for (const file of all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id)) {
      embedded.push({ fileId: file.id, path: file.path, ...(await embedBookMetadata(fresh, file.path)) });
    }
  }
  return {
    book: fresh,
    changed: changedKeys,
    revisionId: revision?.id ?? null,
    embedded,
  };
}

/** Current values used for autocomplete in the editor. */
export function metadataOptions() {
  const authors = all('SELECT DISTINCT name FROM authors ORDER BY name COLLATE NOCASE')
    .map((row) => row.name).filter(Boolean);
  const series = all("SELECT DISTINCT TRIM(series) AS name FROM books WHERE series IS NOT NULL AND TRIM(series) <> '' ORDER BY name COLLATE NOCASE")
    .map((row) => row.name).filter(Boolean);
  const publishers = all("SELECT DISTINCT TRIM(publisher) AS name FROM books WHERE publisher IS NOT NULL AND TRIM(publisher) <> '' ORDER BY name COLLATE NOCASE")
    .map((row) => row.name).filter(Boolean);
  const languages = all("SELECT DISTINCT TRIM(language) AS name FROM books WHERE language IS NOT NULL AND TRIM(language) <> '' ORDER BY name COLLATE NOCASE")
    .map((row) => row.name).filter(Boolean);
  const tagSet = new Map();
  for (const row of all("SELECT tags FROM books WHERE tags IS NOT NULL AND TRIM(tags) <> ''")) {
    for (const tag of splitTags(row.tags)) {
      const key = tag.toLowerCase();
      if (!tagSet.has(key)) tagSet.set(key, tag);
    }
  }
  const tags = [...tagSet.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  const cap = (list) => list.slice(0, 1000);
  return { authors: cap(authors), series: cap(series), tags: cap(tags), publishers: cap(publishers), languages: cap(languages) };
}
