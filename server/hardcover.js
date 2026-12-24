// Hardcover API: the primary metadata source when a token is configured.
// Open Library stays in metadata.js as the fallback for old ids and outages.
import { getSettings } from './db.js';

const ENDPOINT = process.env.HARDCOVER_API_URL || 'https://api.hardcover.app/v1/graphql';
const TIMEOUT = Number(process.env.HARDCOVER_TIMEOUT || 15000);
const CACHE_MS = Math.max(0, Number(process.env.HARDCOVER_CACHE_MS || 300_000));

export const HARDCOVER_ID_PREFIX = 'hc-';
export const isHardcoverId = (value) => String(value || '').startsWith(HARDCOVER_ID_PREFIX);

const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function positiveId(value) {
  const text = String(value ?? '').replace(/^hc-/, '').trim();
  if (!/^\d+$/.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** The stored Settings field wins; the environment variable is the fallback. */
export function hardcoverApiKey() {
  const stored = String(getSettings().hardcoverApiKey || '').trim();
  const raw = stored || String(process.env.HARDCOVER_API_TOKEN || process.env.HARDCOVER_API_KEY || '').trim();
  return raw.replace(/^Bearer\s+/i, '').trim();
}

export const hardcoverEnabled = () => !!hardcoverApiKey();

function normalizeDate(value) {
  if (!value) return null;
  const text = String(value).trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const yearMonth = text.match(/^(\d{4})-(\d{2})$/);
  if (yearMonth) return `${yearMonth[1]}-${yearMonth[2]}-01`;
  const year = text.match(/^(\d{4})$/);
  if (year) return `${year[1]}-01-01`;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

const dateOf = (row) => normalizeDate(row?.release_date)
  || (row?.release_year ? `${row.release_year}-01-01` : null);

function imageUrl(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    const text = value.trim();
    return /^https?:\/\//i.test(text) ? text : '';
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const url = imageUrl(item);
      if (url) return url;
    }
    return '';
  }
  if (typeof value === 'object') return imageUrl(value.url) || imageUrl(value.image_url);
  return '';
}

function sortName(name = '') {
  const parts = clean(name).split(/\s+/);
  if (parts.length < 2) return clean(name);
  const last = parts.pop();
  return `${last}, ${parts.join(' ')}`;
}

const normName = (value) => String(value || '').toLowerCase()
  .replace(/[.,'’]/g, '').replace(/\s+/g, ' ').trim();

function positionText(value) {
  if (value === null || value === undefined || value === '') return '';
  const number = Number(value);
  if (!Number.isFinite(number)) return clean(String(value)).slice(0, 20);
  return Number.isInteger(number) ? String(number) : String(number);
}

const PRIMARY_ROLES = new Set(['', 'author', 'writer', 'co-author', 'coauthor']);
const isPrimaryRole = (value) => PRIMARY_ROLES.has(clean(value).toLowerCase());

function authorsFromContributions(contributions) {
  const list = Array.isArray(contributions) ? contributions : [];
  const chosen = list.filter((entry) => isPrimaryRole(entry?.contribution));
  return (chosen.length ? chosen : list)
    .map((entry) => entry?.author)
    .filter((author) => author && clean(author.name));
}

function pickSeries(row) {
  const candidates = [];
  const featured = row?.featured_book_series;
  if (Array.isArray(featured)) candidates.push(...featured);
  else if (featured) candidates.push(featured);
  if (Array.isArray(row?.book_series)) candidates.push(...row.book_series);
  for (const entry of candidates) {
    const name = clean(entry?.series?.name);
    if (!name) continue;
    const id = positiveId(entry.series.id);
    return { id, name, index: positionText(entry.position) };
  }
  return null;
}

const MAX_RETRIES = Math.max(0, Number(process.env.HARDCOVER_MAX_RETRIES ?? 4));
const MAX_RETRY_WAIT_MS = Math.max(0, Number(process.env.HARDCOVER_MAX_RETRY_WAIT_MS || 120_000));
const RETRY_BASE_MS = Math.max(0, Number(process.env.HARDCOVER_RETRY_MS || 250));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// All Hardcover calls share one queue. The API allows a short burst and then
// 60 requests a minute, so pace from its RateLimit headers and retry a 429
// after the Retry-After wait instead of treating it as a failed lookup.
let requestChain = Promise.resolve();
let lastRequestAt = 0;
let minIntervalMs = 0;
let nextSlotAt = 0;

function enqueueRequest(task) {
  const next = requestChain.then(async () => {
    const wait = Math.max(0, lastRequestAt + minIntervalMs - Date.now(), nextSlotAt - Date.now());
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    return task();
  });
  requestChain = next.catch(() => {});
  return next;
}

function readRateLimit(res) {
  const headers = res?.headers;
  if (!headers || typeof headers.get !== 'function') return;
  const raw = headers.get('ratelimit') || '';
  const policy = headers.get('ratelimit-policy') || '';
  if (!raw && !policy) return;
  const minutePolicy = policy.split(',').map((part) => part.trim())
    .find((part) => part && !/daily/i.test(part)) || policy;
  const quota = /q=(\d+)/.exec(minutePolicy);
  if (quota && Number(quota[1]) > 0) {
    minIntervalMs = Math.max(minIntervalMs, Math.ceil((60_000 / Number(quota[1])) * 1.05));
  } else if (!minIntervalMs) {
    minIntervalMs = 1050;
  }
  const minute = raw.split(',').map((part) => part.trim())
    .find((part) => part && !/daily/i.test(part)) || '';
  const wait = /t=(\d+)/.exec(minute);
  if (wait && Number(wait[1]) > 0) {
    nextSlotAt = Math.max(nextSlotAt, Date.now() + Number(wait[1]) * 1000 + 25);
  }
}

function retryDelayMs(res, attempt) {
  const header = res?.headers?.get?.('retry-after');
  if (header !== null && header !== undefined && String(header).trim() !== '') {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(100, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(100, date - Date.now());
  }
  if (!RETRY_BASE_MS) return 100;
  return Math.min(RETRY_BASE_MS * (2 ** attempt), 30_000);
}

async function graphql(query, variables = {}) {
  const key = hardcoverApiKey();
  if (!key) throw new Error('Hardcover API token is not set');
  for (let attempt = 0; ; attempt += 1) {
    const res = await enqueueRequest(() => fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'User-Agent': 'Shelfarr/1.0 (book manager)',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(TIMEOUT),
    }));
    readRateLimit(res);
    if (res.status === 429) {
      const waitMs = retryDelayMs(res, attempt);
      if (attempt >= MAX_RETRIES || waitMs > MAX_RETRY_WAIT_MS) {
        throw new Error('Hardcover responded 429');
      }
      nextSlotAt = Math.max(nextSlotAt, Date.now() + waitMs + 50);
      continue;
    }
    if (!res.ok) throw new Error(`Hardcover responded ${res.status}`);
    const body = await res.json();
    if (Array.isArray(body?.errors) && body.errors.length) {
      throw new Error(`Hardcover error: ${clean(body.errors[0]?.message) || 'query failed'}`);
    }
    if (!body?.data) throw new Error('Hardcover returned no data');
    return body.data;
  }
}

const SEARCH_QUERY = `
  query ShelfarrSearch($query: String!, $queryType: String!, $perPage: Int!) {
    search(query: $query, query_type: $queryType, per_page: $perPage, page: 1) {
      ids
      results
      error
    }
  }
`;

function searchDocuments(search) {
  if (!search) return [];
  if (clean(search.error)) throw new Error(`Hardcover search error: ${clean(search.error)}`);
  let results = search.results;
  if (typeof results === 'string') {
    try { results = JSON.parse(results); } catch { return []; }
  }
  const hits = Array.isArray(results?.hits) ? results.hits
    : Array.isArray(results) ? results : [];
  return hits.map((hit) => (hit && typeof hit === 'object' && hit.document && typeof hit.document === 'object'
    ? hit.document : hit)).filter((doc) => doc && typeof doc === 'object');
}

async function searchHardcover(query, queryType, limit) {
  const q = clean(query).slice(0, 200);
  if (!q || !hardcoverEnabled()) return [];
  const data = await graphql(SEARCH_QUERY, { query: q, queryType, perPage: limit });
  return searchDocuments(data?.search);
}

/** Book search hits, shaped like the Open Library results the rest of the app uses. */
export async function searchHardcoverBooks(query, { limit = 15 } = {}) {
  const docs = await searchHardcover(query, 'Book', limit);
  return docs.map((doc) => {
    const id = positiveId(doc.id);
    const title = clean(doc.title);
    if (!id || !title) return null;
    const names = (Array.isArray(doc.author_names) ? doc.author_names : [])
      .map((name) => clean(name)).filter(Boolean);
    const contributors = authorsFromContributions(doc.contributions);
    const authorNames = names.length ? names : contributors.map((author) => clean(author.name));
    const authorId = positiveId(Array.isArray(doc.author_ids) ? doc.author_ids[0] : null)
      || positiveId(contributors[0]?.id);
    return {
      foreignId: `${HARDCOVER_ID_PREFIX}${id}`,
      title,
      authorKey: authorId ? `${HARDCOVER_ID_PREFIX}${authorId}` : '',
      authorName: authorNames[0] || clean(doc.author) || '',
      releaseDate: dateOf(doc),
      coverUrl: imageUrl(doc.image) || imageUrl(doc.image_url) || imageUrl(doc.cached_image),
      overview: clean(doc.description),
    };
  }).filter(Boolean).slice(0, limit);
}

/** Author search hits, shaped like the Open Library results the rest of the app uses. */
export async function searchHardcoverAuthors(query, { limit = 10 } = {}) {
  const docs = await searchHardcover(query, 'Author', limit);
  return docs.map((doc) => {
    const id = positiveId(doc.id);
    const name = clean(doc.name) || clean(Array.isArray(doc.author_names) ? doc.author_names[0] : '');
    if (!id || !name) return null;
    const topWork = clean(doc.top_work)
      || clean(Array.isArray(doc.books) ? doc.books[0] : '');
    return {
      foreignId: `${HARDCOVER_ID_PREFIX}${id}`,
      name,
      sortName: sortName(name),
      description: clean(doc.bio) || clean(doc.description)
        || (topWork ? `Known for "${topWork}".` : ''),
      workCount: Number(doc.books_count) || Number(doc.works_count) || 0,
      topWork,
      birthDate: clean(doc.born_date) || clean(doc.birth_date),
      deathDate: clean(doc.death_date),
      imageUrl: imageUrl(doc.image) || imageUrl(doc.image_url) || imageUrl(doc.cached_image),
    };
  }).filter(Boolean).slice(0, limit);
}

/** Find an author's Hardcover key from their name; '' when there is no good match. */
export async function findHardcoverAuthorKey(name) {
  const wanted = normName(name);
  if (!wanted || !hardcoverEnabled()) return '';
  const results = await searchHardcoverAuthors(name, { limit: 10 });
  const exact = results.find((row) => normName(row.name) === wanted);
  return (exact || results[0])?.foreignId || '';
}

const AUTHOR_FIELDS = `
  id
  name
  bio
  slug
  books_count
  born_date
  death_date
  image { url width height }
  cached_image
`;

const AUTHOR_QUERY = `
  query ShelfarrAuthor($id: Int!) {
    authors(where: { id: { _eq: $id } }, limit: 1) {
      ${AUTHOR_FIELDS}
    }
  }
`;

/** Author record (biography and portrait) for an hc- author id. */
export async function getHardcoverAuthorInfo(authorKey) {
  const id = positiveId(authorKey);
  if (!id) return null;
  try {
    const data = await graphql(AUTHOR_QUERY, { id });
    const row = data?.authors?.[0];
    if (!row) return null;
    return {
      name: clean(row.name),
      description: clean(row.bio),
      imageUrl: imageUrl(row.image) || imageUrl(row.cached_image),
    };
  } catch {
    return null;
  }
}

const AUTHOR_WORKS_QUERY = `
  query ShelfarrAuthorWorks($id: Int!, $limit: Int!, $offset: Int!) {
    contributions(
      where: {
        author_id: { _eq: $id }
        contributable_type: { _eq: "Book" }
      }
      order_by: [{ book: { release_date: desc_nulls_last } }, { id: desc }]
      limit: $limit
      offset: $offset
    ) {
      contribution
      book {
        id
        title
        description
        release_date
        release_year
        canonical_id
        is_partial_book
        image { url width height }
        cached_image
        featured_book_series { position series { id name } }
        book_series(limit: 5) { position series { id name } }
      }
    }
  }
`;

/**
 * The author's bibliography from Hardcover, one title per book. Hardcover
 * returns 100 contributions per page, so a long catalogue is paged up to `max`.
 */
export async function getHardcoverAuthorWorks(authorKey, { pageSize = 100, max = 1000 } = {}) {
  const id = positiveId(authorKey);
  if (!id) throw new Error('No Hardcover author id');
  const works = [];
  const seen = new Set();
  for (let offset = 0; offset < max; offset += pageSize) {
    const limit = Math.min(pageSize, max - offset);
    const data = await graphql(AUTHOR_WORKS_QUERY, { id, limit, offset });
    const rows = Array.isArray(data?.contributions) ? data.contributions : [];
    for (const row of rows) {
      if (!isPrimaryRole(row?.contribution)) continue;
      const book = row?.book;
      const bookId = positiveId(book?.id);
      const title = clean(book?.title);
      if (!bookId || !title) continue;
      if (book.canonical_id != null || book.is_partial_book === true) continue;
      if (seen.has(bookId)) continue;
      seen.add(bookId);
      const series = pickSeries(book);
      works.push({
        foreignId: `${HARDCOVER_ID_PREFIX}${bookId}`,
        title,
        sortTitle: title.toLowerCase().replace(/^(the|a|an)\s+/, ''),
        releaseDate: dateOf(book),
        overview: clean(book.description),
        coverUrl: imageUrl(book.image) || imageUrl(book.cached_image),
        series: series?.name || '',
        seriesIndex: series?.index || '',
        seriesRef: series?.id ? `${HARDCOVER_ID_PREFIX}${series.id}` : '',
      });
    }
    if (rows.length < limit) break;
  }
  return works.slice(0, max);
}

const BOOK_QUERY = `
  query ShelfarrBook($id: Int!) {
    books(where: { id: { _eq: $id } }, limit: 1) {
      id
      title
      slug
      description
      release_date
      release_year
      pages
      image { url width height }
      cached_image
      featured_book_series { position series { id name } }
      book_series(limit: 10) { position series { id name } }
      contributions(where: { contributable_type: { _eq: "Book" } }, limit: 20) {
        contribution
        author { id name slug }
      }
      editions(limit: 100) {
        id
        title
        subtitle
        pages
        release_date
        release_year
        isbn_10
        isbn_13
        edition_format
        reading_format_id
        audio_seconds
        publisher { name }
        language { code2 language }
        image { url width height }
        cached_image
      }
    }
  }
`;

const bookCache = new Map();

export function clearHardcoverCache() {
  bookCache.clear();
}

async function getHardcoverBookRow(workKey) {
  const id = positiveId(workKey);
  if (!id) return null;
  const cached = bookCache.get(id);
  if (cached && cached.expires > Date.now()) return cached.row;
  const data = await graphql(BOOK_QUERY, { id });
  const row = data?.books?.[0] || null;
  if (row) rememberBookRow(row);
  return row;
}

const isAudiobook = (edition) => Number(edition?.reading_format_id) === 2
  || Number(edition?.audio_seconds) > 0;

function editionImage(edition) {
  return imageUrl(edition?.image) || imageUrl(edition?.cached_image);
}

function rankEditions(editions, language) {
  const want = String(language || '').trim().slice(0, 2).toLowerCase();
  const score = (edition) => [
    want ? (clean(edition?.language?.code2).toLowerCase() === want ? 2
      : clean(edition?.language?.code2) ? 0 : 1) : 1,
    editionImage(edition) ? 1 : 0,
    (edition?.isbn_13 || edition?.isbn_10) ? 1 : 0,
    Number(edition?.pages) > 0 ? 1 : 0,
    clean(edition?.publisher?.name) ? 1 : 0,
    isAudiobook(edition) ? 0 : 1,
    Number(edition?.release_year) || Number(String(edition?.release_date || '').slice(0, 4)) || 0,
  ];
  return [...editions].sort((a, b) => {
    const left = score(a);
    const right = score(b);
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return right[i] - left[i];
    }
    return 0;
  });
}

function detailsFromRow(row) {
  if (!row) return null;
  const title = clean(row.title);
  if (!title) return null;
  const series = pickSeries(row);
  const editions = Array.isArray(row.editions) ? row.editions : [];
  const coverUrl = imageUrl(row.image) || imageUrl(row.cached_image)
    || editions.map(editionImage).find(Boolean) || '';
  return {
    title,
    overview: clean(row.description),
    releaseDate: dateOf(row),
    coverUrl,
    series: series?.name || '',
    seriesIndex: series?.index || '',
    seriesRef: series?.id ? `${HARDCOVER_ID_PREFIX}${series.id}` : '',
  };
}

function editionFromRow(row, { language = '' } = {}) {
  if (!row) return null;
  const editions = (Array.isArray(row.editions) ? row.editions : [])
    .filter((edition) => edition && edition.id);
  const bookCover = imageUrl(row.image) || imageUrl(row.cached_image) || '';
  if (!editions.length) {
    return {
      publisher: '',
      pageCount: Number(row.pages) || null,
      isbn: '',
      language: '',
      publishDate: dateOf(row),
      coverUrl: bookCover,
    };
  }
  const best = rankEditions(editions, language)[0];
  const languageCode = clean(best.language?.code2).toLowerCase();
  return {
    publisher: clean(best.publisher?.name),
    pageCount: isAudiobook(best) ? null : (Number(best.pages) || Number(row.pages) || null),
    isbn: clean(best.isbn_13 || best.isbn_10),
    language: languageCode,
    publishDate: dateOf(best) || dateOf(row),
    coverUrl: editionImage(best) || editions.map(editionImage).find(Boolean) || bookCover,
  };
}

function rememberBookRow(row) {
  const id = positiveId(row?.id);
  if (!id) return;
  if (bookCache.size >= 200 && !bookCache.has(id)) bookCache.delete(bookCache.keys().next().value);
  bookCache.set(id, { row, expires: Date.now() + CACHE_MS });
}

/** Work-level description, date, cover and series for an hc- book id. */
export async function getHardcoverWorkDetails(workKey) {
  let row;
  try {
    row = await getHardcoverBookRow(workKey);
  } catch {
    return null;
  }
  return detailsFromRow(row);
}

/** Best printing for an hc- book: publisher, pages, ISBN, language and cover. */
export async function getHardcoverWorkEdition(workKey, { language = '' } = {}) {
  let row;
  try {
    row = await getHardcoverBookRow(workKey);
  } catch {
    return null;
  }
  return editionFromRow(row, { language });
}

const EDITIONS_BY_ISBN_QUERY = `
  query ShelfarrEditionsByIsbn($isbns: [String!]!) {
    editions(
      where: { _or: [
        { isbn_10: { _in: $isbns } },
        { isbn_13: { _in: $isbns } }
      ] }
      limit: 5000
    ) {
      book_id
      isbn_10
      isbn_13
    }
  }
`;

const cleanIsbn = (value) => String(value || '').replace(/[^0-9Xx]/g, '').toUpperCase();

/** Map ISBN-10/ISBN-13 values to their Hardcover book (work) id. */
export async function hardcoverBookIdsByIsbn(isbns, { batchSize = 100 } = {}) {
  const cleaned = [...new Set((Array.isArray(isbns) ? isbns : []).map(cleanIsbn)
    .filter((value) => value.length === 10 || value.length === 13))];
  const result = new Map();
  if (!cleaned.length || !hardcoverEnabled()) return result;
  const size = Math.max(1, Number(batchSize) || 100);
  for (let offset = 0; offset < cleaned.length; offset += size) {
    const chunk = cleaned.slice(offset, offset + size);
    const data = await graphql(EDITIONS_BY_ISBN_QUERY, { isbns: chunk });
    for (const row of (Array.isArray(data?.editions) ? data.editions : [])) {
      const bookId = positiveId(row?.book_id);
      if (!bookId) continue;
      const workId = `${HARDCOVER_ID_PREFIX}${bookId}`;
      for (const isbn of [row.isbn_10, row.isbn_13]) {
        const key = cleanIsbn(isbn);
        if (key && !result.has(key)) result.set(key, workId);
      }
    }
  }
  return result;
}

const EDITIONS_BY_ASIN_QUERY = `
  query ShelfarrEditionsByAsin($asins: [String!]!) {
    editions(where: { asin: { _in: $asins } }, limit: 20) {
      book_id
      asin
    }
  }
`;

const cleanAsin = (value) => String(value || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();

/** Map ASIN values to their Hardcover book (work) id. */
export async function hardcoverBookIdsByAsin(asins) {
  const cleaned = [...new Set((Array.isArray(asins) ? asins : [asins])
    .map(cleanAsin).filter((value) => value.length === 10))];
  const result = new Map();
  if (!cleaned.length || !hardcoverEnabled()) return result;
  const data = await graphql(EDITIONS_BY_ASIN_QUERY, { asins: cleaned });
  for (const row of (Array.isArray(data?.editions) ? data.editions : [])) {
    const bookId = positiveId(row?.book_id);
    if (!bookId) continue;
    const workId = `${HARDCOVER_ID_PREFIX}${bookId}`;
    const key = cleanAsin(row?.asin);
    if (key && !result.has(key)) result.set(key, workId);
  }
  return result;
}

// Hardcover's platform catalogue numbers Goodreads as 1 (see the official SDK Platform enum).
const GOODREADS_PLATFORM_ID = 1;
const BOOK_MAPPINGS_QUERY = `
  query ShelfarrBookMappings($platformId: Int!, $externalIds: [String!]!) {
    book_mappings(
      where: {
        platform_id: { _eq: $platformId }
        external_id: { _in: $externalIds }
        book: { book_status_id: { _eq: 1 } }
      }
      order_by: { id: asc }
    ) {
      book_id
      external_id
    }
  }
`;

/** Map external book ids (Goodreads by default) to their Hardcover book (work) id. */
export async function hardcoverBookIdsByExternalId(ids, { platformId = GOODREADS_PLATFORM_ID } = {}) {
  const cleaned = [...new Set((Array.isArray(ids) ? ids : [ids])
    .map((value) => String(value ?? '').trim()).filter((value) => /^\d+$/.test(value)))].slice(0, 100);
  const result = new Map();
  if (!cleaned.length || !hardcoverEnabled()) return result;
  const data = await graphql(BOOK_MAPPINGS_QUERY, { platformId, externalIds: cleaned });
  for (const row of (Array.isArray(data?.book_mappings) ? data.book_mappings : [])) {
    const bookId = positiveId(row?.book_id);
    const externalId = String(row?.external_id ?? '').trim();
    if (!bookId || !externalId) continue;
    if (!result.has(externalId)) result.set(externalId, `${HARDCOVER_ID_PREFIX}${bookId}`);
  }
  return result;
}

/** Map Goodreads book ids to their Hardcover book (work) id. */
export const hardcoverBookIdsByGoodreads = (ids) => hardcoverBookIdsByExternalId(ids);

const BOOKS_QUERY = `
  query ShelfarrBooks($ids: [Int!]!) {
    books(where: { id: { _in: $ids } }) {
      id
      title
      slug
      description
      release_date
      release_year
      pages
      image { url width height }
      cached_image
      featured_book_series { position series { id name } }
      book_series(limit: 10) { position series { id name } }
      editions(limit: 100) {
        id
        title
        subtitle
        pages
        release_date
        release_year
        isbn_10
        isbn_13
        edition_format
        reading_format_id
        audio_seconds
        publisher { name }
        language { code2 language }
        image { url width height }
        cached_image
      }
    }
  }
`;

/**
 * Details and best edition for many hc- book ids. Each top-level GraphQL
 * field costs one rate-limit token, so one books query returns a whole batch.
 */
export async function getHardcoverBooksData(workKeys, { languages = {}, batchSize = 25 } = {}) {
  const ids = [...new Set((Array.isArray(workKeys) ? workKeys : []).map(positiveId).filter(Boolean))];
  const result = new Map();
  const size = Math.max(1, Number(batchSize) || 25);
  for (let offset = 0; offset < ids.length; offset += size) {
    const chunk = ids.slice(offset, offset + size);
    const data = await graphql(BOOKS_QUERY, { ids: chunk });
    for (const row of (Array.isArray(data?.books) ? data.books : [])) {
      const id = positiveId(row?.id);
      if (!id) continue;
      rememberBookRow(row);
      const key = `${HARDCOVER_ID_PREFIX}${id}`;
      const details = detailsFromRow(row);
      if (!details) continue;
      const language = languages[key] || languages[id] || '';
      result.set(key, { details, edition: editionFromRow(row, { language }) });
    }
  }
  return result;
}

/** Series fallback, matching Open Library's printing-series answer. */
export async function hardcoverSeriesFromEditions(workKey) {
  const details = await getHardcoverWorkDetails(workKey).catch(() => null);
  if (!details?.series) return null;
  return { series: details.series, seriesIndex: details.seriesIndex || '' };
}

/** All printings of an hc- book, for the editions panel. */
export async function hardcoverEditions(workKey) {
  const row = await getHardcoverBookRow(workKey);
  if (!row) return [];
  return (Array.isArray(row.editions) ? row.editions : [])
    .filter((edition) => edition && positiveId(edition.id))
    .map((edition) => ({
      id: positiveId(edition.id),
      title: clean(edition.title || row.title),
      publisher: clean(edition.publisher?.name),
      publishDate: clean(edition.release_date) || (edition.release_year ? String(edition.release_year) : ''),
      pageCount: isAudiobook(edition) ? null : (Number(edition.pages) || null),
      isbn: clean(edition.isbn_13 || edition.isbn_10),
      language: clean(edition.language?.code2).toLowerCase(),
      coverUrl: editionImage(edition),
    }));
}
