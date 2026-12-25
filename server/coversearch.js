// Cover search for the metadata editor: asks Open Library and (when a key is
// set) Google Books for jacket images, and offers the direct Open Library cover
// for a known ISBN. Nothing is saved here; the editor copies a chosen URL into
// the form.
import { searchOpenLibraryBooks } from './metadata.js';
import { googleBooksEnabled, searchGoogleBooksVolumes } from './sources.js';

const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const LIMIT = 24;

function isbn10Valid(isbn) {
  let sum = 0;
  for (let i = 0; i < 10; i += 1) sum += (isbn[i] === 'X' ? 10 : Number(isbn[i])) * (10 - i);
  return sum % 11 === 0;
}

function isbn13Valid(isbn) {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(isbn[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(isbn[12]);
}

/** A clean ISBN-10/13 when the value is a valid one, otherwise ''. */
export function normalizeCoverIsbn(value) {
  const compact = String(value || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (compact.length === 10 && isbn10Valid(compact)) return compact;
  if (compact.length === 13 && isbn13Valid(compact)) return compact;
  return '';
}

function normalizeUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const https = raw.replace(/^http:\/\//i, 'https://');
  if (!/^https:\/\//i.test(https)) return '';
  try {
    const parsed = new URL(https);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return https;
  }
}

/**
 * Finds possible covers for a book by title/author, free-text q or ISBN.
 * Returns one list with each URL once and readable per-source errors.
 */
export async function searchBookCovers({ title = '', author = '', isbn = '', q = '' } = {}) {
  const text = clean(q) || clean([clean(title), clean(author)].filter(Boolean).join(' '));
  const isbnValue = normalizeCoverIsbn(isbn) || normalizeCoverIsbn(q);
  if (!text && !isbnValue) return { query: '', results: [], errors: [] };

  const results = [];
  const seen = new Set();
  const errors = [];
  const add = (value, source, label) => {
    if (results.length >= LIMIT) return;
    const url = normalizeUrl(value);
    if (!url || seen.has(url)) return;
    seen.add(url);
    results.push({ url, source, label: clean(label) || `${source === 'google' ? 'Google Books' : 'Open Library'} cover` });
  };

  if (isbnValue) {
    add(`https://covers.openlibrary.org/b/isbn/${isbnValue}-L.jpg?default=false`, 'openlibrary', 'Open Library ISBN cover');
  }

  const searchText = text || isbnValue;
  try {
    const hits = await searchOpenLibraryBooks(searchText, { limit: 12 });
    for (const hit of hits) {
      add(hit.coverUrl, 'openlibrary', [hit.title, hit.authorName].filter(Boolean).join(' · '));
    }
  } catch (err) {
    errors.push(`Open Library: ${err.message}`);
  }

  if (googleBooksEnabled()) {
    try {
      const query = text ? text : `isbn:${isbnValue}`;
      const items = await searchGoogleBooksVolumes(query, { max: 12 });
      for (const item of items) {
        add(item.coverUrl, 'google', [item.title, item.authorName].filter(Boolean).join(' · '));
      }
    } catch (err) {
      errors.push(`Google Books: ${err.message}`);
    }
  }

  return { query: text || isbnValue, results, errors };
}
