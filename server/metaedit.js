// Metadata editor: Calibre-style lookup across every configured source, with
// every field the library can hold: title, author, series, publisher, date,
// pages, language, ISBN, tags and comments. Searching changes nothing; the UI
// copies the fields a person ticks and saves them through the book editor.
import {
  searchOpenLibraryBooks, getWorkDetails, getWorkEdition, normalizeDate,
} from './metadata.js';
import {
  searchHardcoverBooks, getHardcoverWorkDetails, getHardcoverWorkEdition, hardcoverEnabled,
  hardcoverBookIdsByIsbn, hardcoverBookIdsByAsin, hardcoverBookIdsByGoodreads,
} from './hardcover.js';
import { googleBooksEnabled, searchGoogleBooksVolumes } from './sources.js';

const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

const ISBN10_SHAPE = /^\d{9}[\dX]$/;
const ISBN13_SHAPE = /^(?:978|979)\d{10}$/;
const ASIN_SHAPE = /^[A-Z0-9]{10}$/;
const GOODREADS_SHAPE = /^\d{1,12}$/;
const IDENTIFIER_LABELS = {
  isbn13: 'ISBN-13',
  isbn10: 'ISBN-10',
  asin: 'ASIN',
  goodreads: 'Goodreads ID',
};

function validIsbn10(value) {
  if (!ISBN10_SHAPE.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i += 1) sum += (value[i] === 'X' ? 10 : Number(value[i])) * (10 - i);
  return sum % 11 === 0;
}

const makeIdentifier = (type, value) => ({ type, value, label: IDENTIFIER_LABELS[type] });

/**
 * Recognises an identifier a metadata search can carry: ISBN-10, ISBN-13,
 * Amazon ASIN or Goodreads book id. Accepts prefixes (`isbn:`, `asin:`,
 * `goodreads:`), common links, and bare values. A 10-digit number is an ISBN-10
 * only when its check digit is valid; otherwise it is treated as a Goodreads id.
 */
export function parseBookIdentifier(value) {
  const raw = clean(value);
  if (!raw) return null;

  // Links copied from a browser.
  const goodreadsUrl = /^(?:https?:\/\/)?(?:[\w-]+\.)*goodreads\.com\/(?:(?:book|books)\/show\/)?(\d+)/i.exec(raw);
  if (goodreadsUrl) return makeIdentifier('goodreads', goodreadsUrl[1]);
  const amazonUrl = /^(?:https?:\/\/)?(?:[\w-]+\.)*amazon\.[a-z.]+\/(?:[^?#]*\/)?(?:dp|gp\/product|gp\/aw\/d|asin)\/([A-Z0-9]{10})(?:[/?#]|$)/i.exec(raw);
  if (amazonUrl) return makeIdentifier('asin', amazonUrl[1].toUpperCase());

  // Labelled values.
  const isbnPrefixed = /^isbn(?:-?(?:10|13))?(?:\s*[:=]\s*|\s+)(.+)$/i.exec(raw);
  if (isbnPrefixed) {
    const isbn = isbnPrefixed[1].replace(/[^0-9Xx]/g, '').toUpperCase();
    if (ISBN13_SHAPE.test(isbn)) return makeIdentifier('isbn13', isbn);
    if (ISBN10_SHAPE.test(isbn)) return makeIdentifier('isbn10', isbn);
    return null;
  }
  const asinPrefixed = /^(?:asin|amazon)(?:\s*[:=]\s*|\s+)(.+)$/i.exec(raw);
  if (asinPrefixed) {
    const asin = asinPrefixed[1].replace(/[\s-]+/g, '').toUpperCase();
    return ASIN_SHAPE.test(asin) ? makeIdentifier('asin', asin) : null;
  }
  const goodreadsPrefixed = /^(?:goodreads|gr)(?:\s*[:=]\s*|\s+)#?(\d+)$/i.exec(raw);
  if (goodreadsPrefixed) return makeIdentifier('goodreads', goodreadsPrefixed[1]);

  // Bare values.
  const compact = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (ISBN13_SHAPE.test(compact)) return makeIdentifier('isbn13', compact);
  if (ISBN10_SHAPE.test(compact) && (compact.includes('X') || validIsbn10(compact))) {
    return makeIdentifier('isbn10', compact);
  }
  if (ASIN_SHAPE.test(compact) && /[A-Z]/.test(compact)) return makeIdentifier('asin', compact);
  if (GOODREADS_SHAPE.test(compact)) return makeIdentifier('goodreads', compact);
  return null;
}

function forcedIdentifier(value, type) {
  const raw = clean(value);
  if (!raw) return null;
  if (type === 'asin') {
    const asin = raw.replace(/[\s-]+/g, '').toUpperCase();
    return ASIN_SHAPE.test(asin) ? makeIdentifier('asin', asin) : null;
  }
  if (type === 'goodreads') {
    const parsed = parseBookIdentifier(raw);
    if (parsed?.type === 'goodreads') return parsed;
    const digits = raw.replace(/\D+/g, '');
    return GOODREADS_SHAPE.test(digits) ? makeIdentifier('goodreads', digits) : null;
  }
  return parseBookIdentifier(raw);
}

/** Turns a tag list — array, JSON or comma-separated text — into clean names. */
export function normalizeTags(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[,\n]/);
  const seen = new Set();
  const tags = [];
  for (const raw of list) {
    const tag = clean(String(raw ?? '').replace(/^#/, ''));
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags.slice(0, 50);
}

/** Tags as the library stores them and the UI reads them. */
export function splitTags(value) {
  if (Array.isArray(value)) return normalizeTags(value);
  const text = String(value ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return normalizeTags(parsed);
    } catch { /* not JSON: treat it as a comma list */ }
  }
  return normalizeTags(text.split(','));
}

const OPEN_LIBRARY_LIMIT = 5;
const HARDCOVER_LIMIT = 4;
const GOOGLE_LIMIT = 6;

async function openLibraryResults(terms) {
  const queries = [];
  if (terms.q) queries.push(terms.q);
  else if (terms.title || terms.author) queries.push([terms.title, terms.author].filter(Boolean).join(' '));
  if (terms.isbn) queries.push(`isbn:${terms.isbn}`);
  if (terms.asin) queries.push(`id_amazon:${terms.asin}`);
  if (terms.goodreadsId) queries.push(`id_goodreads:${terms.goodreadsId}`);
  if (!queries.length) return [];

  let hits = [];
  for (const query of queries) {
    hits = await searchOpenLibraryBooks(query, { limit: 8 });
    if (hits.length) break;
  }
  return Promise.all(hits.slice(0, OPEN_LIBRARY_LIMIT).map(async (hit) => {
    const [details, edition] = await Promise.all([
      getWorkDetails(hit.foreignId).catch(() => null),
      getWorkEdition(hit.foreignId, { language: terms.language }).catch(() => null),
    ]);
    return {
      foreignId: hit.foreignId,
      title: details?.title || hit.title,
      authorName: hit.authorName || '',
      authorKey: hit.authorKey || '',
      releaseDate: details?.releaseDate || edition?.publishDate || hit.releaseDate || null,
      coverUrl: edition?.coverUrl || details?.coverUrl || hit.coverUrl || '',
      overview: details?.overview || hit.overview || '',
      series: details?.series || '',
      seriesIndex: details?.seriesIndex || '',
      publisher: edition?.publisher || '',
      pageCount: edition?.pageCount ?? null,
      isbn: edition?.isbn || '',
      language: edition?.language || '',
      tags: normalizeTags(hit.tags || []),
    };
  }));
}

async function hardcoverKeysFromIdentifiers(terms) {
  const keys = [];
  const add = (key) => { if (key && !keys.includes(key)) keys.push(key); };
  if (terms.isbn) {
    const byIsbn = await hardcoverBookIdsByIsbn([terms.isbn]);
    for (const key of byIsbn.values()) add(key);
  }
  if (terms.asin) {
    const byAsin = await hardcoverBookIdsByAsin([terms.asin]);
    for (const key of byAsin.values()) add(key);
  }
  if (terms.goodreadsId) {
    const byGoodreads = await hardcoverBookIdsByGoodreads([terms.goodreadsId]);
    for (const key of byGoodreads.values()) add(key);
  }
  return keys;
}

async function hardcoverResults(terms) {
  let hits = [];
  const textQuery = terms.q || [terms.title, terms.author].filter(Boolean).join(' ');
  if (textQuery) hits = await searchHardcoverBooks(textQuery, { limit: 10 });
  if (!hits.length) {
    const keys = await hardcoverKeysFromIdentifiers(terms);
    if (keys.length) hits = keys.map((foreignId) => ({ foreignId }));
  }
  if (!hits.length && terms.isbn && textQuery !== terms.isbn) {
    hits = await searchHardcoverBooks(terms.isbn, { limit: 10 });
  }
  return Promise.all(hits.slice(0, HARDCOVER_LIMIT).map(async (hit) => {
    const details = await getHardcoverWorkDetails(hit.foreignId).catch(() => null);
    const edition = await getHardcoverWorkEdition(hit.foreignId, { language: terms.language }).catch(() => null);
    return {
      foreignId: hit.foreignId,
      title: details?.title || hit.title,
      authorName: hit.authorName || '',
      authorKey: hit.authorKey || '',
      releaseDate: details?.releaseDate || edition?.publishDate || hit.releaseDate || null,
      coverUrl: edition?.coverUrl || details?.coverUrl || hit.coverUrl || '',
      overview: details?.overview || hit.overview || '',
      series: details?.series || '',
      seriesIndex: details?.seriesIndex || '',
      publisher: edition?.publisher || '',
      pageCount: edition?.pageCount ?? null,
      isbn: edition?.isbn || '',
      language: edition?.language || '',
      tags: [],
    };
  }));
}

async function googleResults(terms) {
  const queries = [];
  if (terms.q) queries.push(terms.q);
  else if (terms.title || terms.author) queries.push([terms.title, terms.author].filter(Boolean).join(' '));
  if (terms.isbn) queries.push(`isbn:${terms.isbn}`);
  if (!queries.length) return [];

  let items = [];
  for (const query of queries) {
    items = await searchGoogleBooksVolumes(query, { max: 8 });
    if (items.length) break;
  }
  return items.slice(0, GOOGLE_LIMIT).map((item) => ({
    foreignId: item.foreignId,
    title: item.title,
    authorName: item.authorName || '',
    authorKey: '',
    releaseDate: normalizeDate(item.publishedDate) || item.publishedDate || null,
    coverUrl: item.coverUrl || '',
    overview: item.overview || '',
    series: '',
    seriesIndex: '',
    publisher: item.publisher || '',
    pageCount: item.pageCount ?? null,
    isbn: item.isbn || '',
    language: item.language || '',
    tags: normalizeTags(item.tags || []),
  }));
}

const ALL_IDENTIFIERS = ['isbn10', 'isbn13', 'asin', 'goodreads'];
const ISBN_IDENTIFIERS = ['isbn10', 'isbn13'];

const SOURCES = [
  {
    id: 'hardcover', label: 'Hardcover', run: hardcoverResults, identifiers: ALL_IDENTIFIERS,
    enabled: () => hardcoverEnabled(),
    hint: 'Set a Hardcover token in Settings → General.',
  },
  {
    id: 'openlibrary', label: 'Open Library', run: openLibraryResults, identifiers: ALL_IDENTIFIERS,
    enabled: () => true, hint: '',
  },
  {
    id: 'google', label: 'Google Books', run: googleResults, identifiers: ISBN_IDENTIFIERS,
    enabled: () => googleBooksEnabled(),
    hint: 'Set a Google Books key in Settings → General.',
  },
];

/** Which sources exist, which have the key they need, and what ids they accept. */
export function metadataSources() {
  return SOURCES.map((source) => {
    const enabled = !!source.enabled();
    return {
      id: source.id, label: source.label, enabled, hint: enabled ? '' : source.hint,
      identifiers: [...source.identifiers],
    };
  });
}

function supportsIdentifier(source, type) {
  if (type === 'isbn10' || type === 'isbn13') {
    return source.identifiers.includes('isbn10') || source.identifiers.includes('isbn13');
  }
  return source.identifiers.includes(type);
}

function sourceHandlesTerms(source, terms) {
  if (terms.q || terms.title || terms.author) return true;
  if (terms.isbn && supportsIdentifier(source, 'isbn13')) return true;
  if (terms.asin && supportsIdentifier(source, 'asin')) return true;
  if (terms.goodreadsId && supportsIdentifier(source, 'goodreads')) return true;
  return false;
}

function listWords(items) {
  if (items.length <= 1) return items[0] || '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Searches the selected sources for one book. `params` holds title, author,
 * an identifier (`identifier`, or `isbn`, `asin`, `goodreads_id`) and optional
 * free-text q; `sources` narrows the search. Each source is asked in parallel
 * and its failure is reported without hiding the others. A source that cannot
 * use the identifier is listed in `skipped` instead of being called.
 */
export async function searchBookMetadata(book, params = {}) {
  const sources = metadataSources();
  const wanted = Array.isArray(params.sources) && params.sources.length ? new Set(params.sources) : null;
  const parsed = [
    parseBookIdentifier(params.identifier),
    parseBookIdentifier(params.isbn),
    forcedIdentifier(params.asin, 'asin'),
    forcedIdentifier(params.goodreads_id ?? params.goodreads, 'goodreads'),
  ].filter(Boolean);
  const primaryIdentifier = parsed[0] || null;
  const isbnEntry = parsed.find((entry) => entry.type === 'isbn13' || entry.type === 'isbn10');
  const asinEntry = parsed.find((entry) => entry.type === 'asin');
  const goodreadsEntry = parsed.find((entry) => entry.type === 'goodreads');
  const terms = {
    q: clean(params.q),
    title: clean(params.title),
    author: clean(params.author),
    isbn: isbnEntry?.value || '',
    asin: asinEntry?.value || '',
    goodreadsId: goodreadsEntry?.value || '',
    language: clean(params.language || book?.language || '').slice(0, 2).toLowerCase(),
  };
  const hasIdentifier = !!(terms.isbn || terms.asin || terms.goodreadsId);
  const hasQuery = !!(terms.q || terms.title || terms.author || hasIdentifier);
  const identifierQuery = terms.isbn ? `isbn:${terms.isbn}`
    : terms.asin ? `asin:${terms.asin}`
      : terms.goodreadsId ? `goodreads:${terms.goodreadsId}` : '';
  const query = terms.q
    || [terms.title, terms.author].filter(Boolean).join(' ')
    || identifierQuery;
  const payload = {
    query,
    terms: { title: terms.title, author: terms.author, isbn: terms.isbn, asin: terms.asin, goodreadsId: terms.goodreadsId },
    identifier: primaryIdentifier,
    sources,
    skipped: [],
    results: [],
    errors: [],
  };
  if (!hasQuery) return payload;

  const active = [];
  for (const source of SOURCES) {
    const info = sources.find((entry) => entry.id === source.id);
    if (!info?.enabled || (wanted && !wanted.has(source.id))) continue;
    if (!sourceHandlesTerms(source, terms)) {
      if (!terms.q && !terms.title && !terms.author) {
        const labels = source.identifiers.map((type) => IDENTIFIER_LABELS[type]);
        payload.skipped.push({
          source: source.id, label: source.label,
          reason: `it supports ${listWords(labels)} only.`,
        });
      }
      continue;
    }
    active.push(source);
  }
  const order = new Map(SOURCES.map((source, index) => [source.id, index]));
  const settled = await Promise.all(active.map(async (source) => {
    try {
      return { source, results: await source.run(terms) };
    } catch (err) {
      return { source, error: err?.message || 'Lookup failed' };
    }
  }));
  settled.sort((a, b) => (order.get(a.source.id) ?? 0) - (order.get(b.source.id) ?? 0));

  for (const entry of settled) {
    if (entry.error) {
      payload.errors.push({ source: entry.source.id, label: entry.source.label, error: entry.error });
      continue;
    }
    for (const row of entry.results || []) {
      payload.results.push({
        ...row,
        source: entry.source.id,
        sourceLabel: entry.source.label,
        current: !!book?.foreign_id && row.foreignId === book.foreign_id,
      });
    }
  }
  return payload;
}
