// Import lists: a Goodreads or StoryGraph CSV export becomes books in the
// library. Parsing is deliberately column-name based rather than format
// specific, because both sites ship a CSV with a header row and the useful
// columns are named almost the same thing.
import { all, get, run, now, bool } from './db.js';
import { searchBooks, sortName } from './metadata.js';

const norm = (value = '') => String(value)
  .toLowerCase()
  .replace(/[’']/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

/** RFC4180-ish CSV: quoted fields, escaped quotes, CRLF, and a BOM. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const source = String(text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; }
        else quoted = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => String(cell).trim() !== ''));
}

const COLUMNS = {
  title: ['title', 'book title'],
  author: ['author', 'authors', 'author name'],
  // ISBN13 before ISBN: a Goodreads row has both, and the 13-digit column is
  // the one that is actually filled in for modern editions.
  isbn: ['isbn13', 'isbn', 'isbn/uid', 'isbn13/uid'],
  shelf: ['exclusive shelf', 'read status', 'shelf', 'bookshelves'],
};

export function detectColumns(header = []) {
  const lower = header.map((cell) => String(cell).trim().toLowerCase());
  const pick = (names) => {
    for (const name of names) {
      const index = lower.indexOf(name);
      if (index >= 0) return index;
    }
    return -1;
  };
  return { title: pick(COLUMNS.title), author: pick(COLUMNS.author), isbn: pick(COLUMNS.isbn), shelf: pick(COLUMNS.shelf) };
}

export function detectSource(header = []) {
  const lower = header.map((cell) => String(cell).trim().toLowerCase());
  if (lower.includes('exclusive shelf')) return 'goodreads';
  if (lower.includes('read status')) return 'storygraph';
  return 'csv';
}

/**
 * Parse a pasted export into records. Rows without a title are dropped, and a
 * book that appears twice (two shelves, two printings) is only kept once.
 */
export function parseImportList(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { source: 'unknown', records: [], error: 'Paste a CSV export with a header row and at least one book' };
  const columns = detectColumns(rows[0]);
  if (columns.title < 0) {
    return { source: 'unknown', records: [], error: 'No title column found — export the shelf as CSV from Goodreads or StoryGraph' };
  }

  const seen = new Set();
  const records = [];
  rows.slice(1).forEach((cells, index) => {
    const title = String(cells[columns.title] || '').trim();
    if (!title) return;
    const author = columns.author >= 0 ? String(cells[columns.author] || '').trim() : '';
    const isbn = columns.isbn >= 0 ? String(cells[columns.isbn] || '').replace(/[^0-9Xx]/g, '') : '';
    const shelf = columns.shelf >= 0 ? String(cells[columns.shelf] || '').trim() : '';
    const key = `${norm(title)}|${norm(author)}`;
    if (seen.has(key)) return;
    seen.add(key);
    records.push({ line: index + 2, title, author, isbn, shelf });
  });
  return { source: detectSource(rows[0]), columns, records };
}

/** Which rows the library already has, keyed by title and author. */
export function previewImportList(records = [], existing = []) {
  const byPair = new Map();
  const byTitle = new Map();
  for (const book of existing) {
    byPair.set(`${norm(book.title)}|${norm(book.author_name)}`, book);
    const key = norm(book.title);
    if (!byTitle.has(key)) byTitle.set(key, book);
  }

  const items = records.map((record) => {
    const hit = byPair.get(`${norm(record.title)}|${norm(record.author)}`) || byTitle.get(norm(record.title));
    if (!hit) return { ...record, status: 'new' };
    return { ...record, status: 'in-library', bookId: hit.id, matchedTitle: hit.title };
  });

  return {
    items,
    summary: {
      rows: items.length,
      inLibrary: items.filter((item) => item.status === 'in-library').length,
      newBooks: items.filter((item) => item.status === 'new').length,
    },
  };
}

/** One Open Library lookup per row: ISBN first, then title and author. */
export async function resolveRecord(record) {
  const queries = [];
  if (record.isbn) queries.push(`isbn:${record.isbn}`);
  queries.push([record.title, record.author].filter(Boolean).join(' '));

  for (const query of queries) {
    let results = [];
    try { results = await searchBooks(query); } catch { results = []; }
    const wanted = norm(record.title);
    const hit = results.find((row) => norm(row.title) === wanted) || results[0];
    if (hit?.foreignId) return hit;
  }
  return null;
}

function insertBook(match, record, monitored) {
  const authorName = String(match.authorName || record.author || 'Unknown author').trim();
  let author = get('SELECT * FROM authors WHERE lower(name) = lower(?)', authorName);
  if (!author) {
    const info = run(
      'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
      match.authorKey || `local-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      authorName, sortName(authorName), '', '', 1, '', now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
  }

  const existing = get(
    "SELECT id, title FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = 'ebook'",
    author.id, match.foreignId
  );
  if (existing) return { id: existing.id, created: false };
  const clash = get(
    "SELECT id, title FROM books WHERE author_id = ? AND lower(title) = lower(?) AND media_type = 'ebook'",
    author.id, match.title
  );
  if (clash) return { id: clash.id, created: false };

  const info = run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    author.id, match.foreignId, match.title || record.title,
    String(match.title || record.title).toLowerCase().replace(/^(the|a|an)\s+/, ''),
    match.releaseDate || null, match.overview || '', match.coverUrl || '', bool(monitored), 'wanted', now()
  );
  return { id: Number(info.lastInsertRowid), created: true };
}

/**
 * Apply records one at a time so one bad row cannot lose the rest. `resolve` is
 * injectable: the HTTP route uses Open Library, the tests use a stub.
 */
export async function applyImportList(records = [], {
  resolve = resolveRecord,
  monitor = true,
  limit = 100,
} = {}) {
  const items = [];
  let added = 0;
  let skipped = 0;
  let failed = 0;
  const batch = records.slice(0, Math.max(1, limit));

  for (const record of batch) {
    try {
      const existing = get('SELECT id, title FROM books WHERE lower(title) = lower(?)',
        (record.author ? `${record.title}` : record.title).trim());
      if (existing) {
        skipped += 1;
        items.push({ ...record, status: 'in-library', bookId: existing.id, matchedTitle: existing.title });
        continue;
      }
      const match = await resolve(record);
      if (!match?.foreignId) {
        failed += 1;
        items.push({ ...record, status: 'unmatched' });
        continue;
      }
      const book = insertBook(match, record, monitor);
      if (book.created) added += 1; else skipped += 1;
      items.push({
        ...record,
        status: book.created ? 'added' : 'in-library',
        bookId: book.id,
        matchedTitle: match.title || record.title,
      });
    } catch (err) {
      failed += 1;
      items.push({ ...record, status: 'failed', error: err.message });
    }
  }

  return { added, skipped, failed, items, truncated: records.length > batch.length };
}

/** The books an import is compared against, shaped for previewImportList. */
export function existingLibrary() {
  return all('SELECT b.id, b.title, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id');
}
