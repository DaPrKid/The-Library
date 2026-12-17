// Editions: one work has many printings, and publisher, page count, ISBN and
// language only exist at that level. Editions are fetched once, cached in the
// database, and one can be pinned so refreshes stop moving the book around.
import { all, get, run, now, logEvent } from './db.js';
import { embedBookMetadata } from './embed.js';
import { isHardcoverId, hardcoverEditions } from './hardcover.js';

const TIMEOUT = Number(process.env.EDITION_TIMEOUT || 20000);
const LIMIT = 40;

// Open Library names languages by key; readers want the tag from the book file.
const LANGUAGES = {
  eng: 'en', en: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', ita: 'it',
  por: 'pt', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', pol: 'pl',
  rus: 'ru', jpn: 'ja', chi: 'zh', zho: 'zh', heb: 'he', tur: 'tr', cze: 'cs', ces: 'cs',
  gre: 'el', ell: 'el', hun: 'hu', rum: 'ro', ron: 'ro', ukr: 'uk', ara: 'ar', hin: 'hi',
};

const languageOf = (edition) => {
  const first = edition?.languages?.[0]?.key || '';
  const code = String(first).replace('/languages/', '').toLowerCase();
  return LANGUAGES[code] || code || '';
};

const isbnOf = (edition) => {
  const list = edition?.isbn_13?.length ? edition.isbn_13 : edition?.isbn_10 || [];
  return String(list[0] || '').replace(/[^0-9Xx]/g, '');
};

const yearOf = (value) => {
  const match = /\b(1[5-9]\d{2}|20\d{2})\b/.exec(String(value || ''));
  return match ? `${match[1]}-01-01` : null;
};

const coverOf = (edition) => {
  if (edition?.covers?.length && edition.covers[0] > 0) {
    return `https://covers.openlibrary.org/b/id/${edition.covers[0]}-L.jpg`;
  }
  const isbn = isbnOf(edition);
  return isbn ? `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg` : '';
};

/** The work key Shelfarr stores is already an Open Library path. */
const workKeyOf = (foreignId = '') => {
  const value = String(foreignId || '');
  if (value.startsWith('/works/')) return value;
  const match = /(OL\d+W)/.exec(value);
  return match ? `/works/${match[1]}` : '';
};

function store(bookId, edition) {
  const sourceKey = String(edition.key || '').replace('/books/', '');
  if (!sourceKey) return null;
  run(
    `INSERT INTO book_editions(book_id, source_key, title, publisher, publish_date, page_count, isbn, language, cover_url, created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(book_id, source_key) DO UPDATE SET title = excluded.title, publisher = excluded.publisher,
       publish_date = excluded.publish_date, page_count = excluded.page_count, isbn = excluded.isbn,
       language = excluded.language, cover_url = excluded.cover_url`,
    bookId, sourceKey,
    edition.title || '', edition.publishers?.[0] || '', edition.publish_date || '',
    Number(edition.number_of_pages) || null, isbnOf(edition), languageOf(edition), coverOf(edition), now()
  );
  return get('SELECT * FROM book_editions WHERE book_id = ? AND source_key = ?', bookId, sourceKey);
}

function storeHardcover(bookId, edition) {
  const sourceKey = `hc-${edition.id}`;
  if (!edition.id) return null;
  run(
    `INSERT INTO book_editions(book_id, source_key, title, publisher, publish_date, page_count, isbn, language, cover_url, created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(book_id, source_key) DO UPDATE SET title = excluded.title, publisher = excluded.publisher,
       publish_date = excluded.publish_date, page_count = excluded.page_count, isbn = excluded.isbn,
       language = excluded.language, cover_url = excluded.cover_url`,
    bookId, sourceKey, edition.title || '', edition.publisher || '', edition.publishDate || '',
    edition.pageCount || null, edition.isbn || '', edition.language || '', edition.coverUrl || '', now()
  );
  return get('SELECT * FROM book_editions WHERE book_id = ? AND source_key = ?', bookId, sourceKey);
}

/** Reads the work's editions from Hardcover or Open Library, caching whatever comes back. */
export async function fetchEditions(bookId, { refresh = false } = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) throw Object.assign(new Error('Book not found'), { status: 404 });

  const cached = all('SELECT * FROM book_editions WHERE book_id = ? ORDER BY publish_date DESC, id DESC', book.id);
  if (cached.length && !refresh) return { book, editions: cached };

  if (isHardcoverId(book.foreign_id)) {
    let rows;
    try {
      rows = await hardcoverEditions(book.foreign_id);
    } catch (err) {
      return { book, editions: cached, warning: `Could not read editions: ${err.message}` };
    }
    for (const edition of rows) storeHardcover(book.id, edition);
    const editions = all('SELECT * FROM book_editions WHERE book_id = ? ORDER BY publish_date DESC, id DESC', book.id);
    return { book, editions, warning: editions.length ? null : 'Hardcover has no editions for this work' };
  }

  const key = workKeyOf(book.foreign_id);
  if (!key) return { book, editions: cached, warning: 'This book has no metadata work to read editions from' };

  let data;
  try {
    const res = await fetch(`https://openlibrary.org${key}/editions.json?limit=${LIMIT}`, {
      headers: { 'User-Agent': 'Shelfarr/1.0' },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!res.ok) throw new Error(`Open Library responded ${res.status}`);
    data = await res.json();
  } catch (err) {
    return { book, editions: cached, warning: `Could not read editions: ${err.message}` };
  }

  for (const edition of data.entries || []) store(book.id, edition);
  const editions = all('SELECT * FROM book_editions WHERE book_id = ? ORDER BY publish_date DESC, id DESC', book.id);
  return { book, editions, warning: editions.length ? null : 'Open Library has no editions for this work' };
}

/**
 * Pins an edition: its printing details become the book's, and its language is
 * remembered so searches prefer releases in that language.
 */
export async function applyEdition(bookId, sourceKey) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) throw Object.assign(new Error('Book not found'), { status: 404 });
  const edition = get('SELECT * FROM book_editions WHERE book_id = ? AND source_key = ?', book.id, String(sourceKey || ''));
  if (!edition) throw Object.assign(new Error('Edition not found — refresh the list first'), { status: 404 });

  run(`UPDATE books SET edition_key = ?, publisher = ?, page_count = ?, isbn = ?, language = ?,
         cover_url = COALESCE(NULLIF(?, ''), cover_url) WHERE id = ?`,
    edition.source_key, edition.publisher || null, edition.page_count || null, edition.isbn || null,
    edition.language || null, edition.cover_url || '', book.id);

  logEvent('bookEdited', book.title,
    `Pinned the ${edition.publish_date || 'undated'} ${edition.publisher || 'edition'}${edition.language ? ` (${edition.language})` : ''}`,
    book.id);

  const fresh = get(`SELECT b.*, a.name AS author_name, f.path AS file_path
    FROM books b JOIN authors a ON a.id = b.author_id
    LEFT JOIN book_files f ON f.id = (SELECT id FROM book_files WHERE book_id = b.id ORDER BY id LIMIT 1)
    WHERE b.id = ?`, book.id);
  if (fresh?.file_path) await embedBookMetadata(fresh, fresh.file_path).catch(() => {});
  return { book: get('SELECT * FROM books WHERE id = ?', book.id), edition };
}

/** The language searches should prefer: the pinned edition's, else the book's. */
export function preferredLanguage(book) {
  if (book?.language) return String(book.language).slice(0, 2).toLowerCase();
  if (!book?.id) return '';
  // Callers often hold only a bare book row, so look the pinned edition up.
  const key = book.edition_key || get('SELECT edition_key FROM books WHERE id = ?', Number(book.id))?.edition_key;
  if (!key) return '';
  const edition = get('SELECT language FROM book_editions WHERE book_id = ? AND source_key = ?', Number(book.id), key);
  return edition?.language ? String(edition.language).slice(0, 2).toLowerCase() : '';
}
