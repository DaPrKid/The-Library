// Secondary metadata sources. Open Library stays the backbone because it is the
// only one with a full bibliography per author, but it is thin on series and
// biographies. These fill the gaps:
//   * Wikidata  — series membership, volume order and first publication dates
//                 for an entire author in a single query (no key needed).
//   * Wikipedia — author biographies and portraits (no key needed).
//   * Google      Books — descriptions and covers, only when an API key is set
//                 (the anonymous quota is not usable any more).
import { getSettings } from './db.js';

const UA = 'Shelfarr/1.3 (+https://github.com/DaPrKid/The-Library)';
const TIMEOUT = Number(process.env.SOURCE_TIMEOUT || 15000);
const WIKIDATA = 'https://www.wikidata.org';
// The query service is a separate host from the entity API; using the wrong one
// answers 404 HTML, which looks like "this author has no works".
const WIKIDATA_QUERY = process.env.WIKIDATA_SPARQL_URL || 'https://query.wikidata.org/sparql';
const WIKIPEDIA = 'https://en.wikipedia.org';
const GOOGLE_BOOKS = 'https://www.googleapis.com/books/v1/volumes';
const GOOGLE_AUTHOR_PAGES = 4;

/**
 * The id prefix for a title that only Google Books listed. It is a lead to
 * check, not a confirmed work, so the rest of the app can tell the two apart.
 */
export const GOOGLE_BOOK_ID_PREFIX = 'gb-';
export const isGoogleBookId = (foreignId) => String(foreignId || '').startsWith(GOOGLE_BOOK_ID_PREFIX);

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

/**
 * Loose title key for cross-source matching: case, articles, punctuation and
 * subtitles are dropped so "A Game of Thrones: Book One" and "A Game of
 * Thrones" are the same book. Parentheticals are kept on purpose — that is how
 * study guides and spin-offs ("… (SparkNotes Literature Guide)") stay out of
 * the novel's series.
 */
export const normTitle = (s) => String(s || '')
  .toLowerCase()
  .replace(/[:–—-].*$/, ' ')
  .replace(/["'’.,!?]/g, '')
  .replace(/^(the|a|an)\s+/, '')
  .replace(/\s+/g, ' ')
  .trim();

async function getJson(url, { headers = {}, timeout = TIMEOUT } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  return res.json();
}

// ---------------- Wikipedia: author biographies ----------------

/** Biography and portrait for an author, or null when Wikipedia has no match. */
export async function wikipediaAuthor(name) {
  const wanted = clean(name);
  if (!wanted) return null;
  const searchUrl = `${WIKIPEDIA}/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(`${wanted} author`)}`;
  const search = await getJson(searchUrl).catch(() => null);
  const hits = search?.query?.search || [];
  if (!hits.length) return null;
  const tokens = normTitle(wanted).split(' ').filter((t) => t.length > 1);
  const pick = hits.find((h) => tokens.length && tokens.every((t) => normTitle(h.title).includes(t))) || hits[0];
  const summary = await getJson(
    `${WIKIPEDIA}/api/rest_v1/page/summary/${encodeURIComponent(String(pick.title).replace(/ /g, '_'))}`
  ).catch(() => null);
  if (!summary || summary.type === 'disambiguation' || !summary.extract) return null;
  return {
    title: clean(summary.title || pick.title),
    overview: clean(summary.extract),
    imageUrl: summary.originalimage?.source || summary.thumbnail?.source || '',
  };
}

// ---------------- Wikidata: the whole author's catalogue ----------------

const qidCache = new Map();
const PERSON_HINT = /writer|author|novelist|poet|journalist|screenwriter|essayist|editor|critic/i;

async function wikidataIdFor(name) {
  const wanted = clean(name);
  if (!wanted) return '';
  if (qidCache.has(wanted)) return qidCache.get(wanted);
  const url = `${WIKIDATA}/w/api.php?action=wbsearchentities&type=item&language=en&format=json&limit=10&search=${encodeURIComponent(wanted)}`;
  const data = await getJson(url);
  const tokens = normTitle(wanted).split(' ').filter((t) => t.length > 1);
  const hits = (data.search || []).filter((h) => h.id
    && (!tokens.length || tokens.every((t) => normTitle(h.label || '').includes(t))));
  const pick = hits.find((h) => PERSON_HINT.test(h.description || '')) || hits[0];
  const id = pick ? pick.id : '';
  qidCache.set(wanted, id);
  return id;
}

const catalogueQuery = (qid) => `SELECT ?work ?title (SAMPLE(?seriesItem) AS ?seriesRef) (SAMPLE(?seriesName) AS ?series) (SAMPLE(?pos) AS ?ordinal) (MIN(?pubdate) AS ?first) WHERE {
  ?work wdt:P50 wd:${qid} .
  OPTIONAL {
    ?work p:P179 ?st . ?st ps:P179 ?seriesItem .
    OPTIONAL { ?st pq:P1545 ?qual }
    ?seriesItem rdfs:label ?seriesName . FILTER(LANG(?seriesName) = "en")
  }
  OPTIONAL { ?work wdt:P1545 ?direct }
  BIND(COALESCE(?qual, ?direct) AS ?pos)
  OPTIONAL { ?work wdt:P577 ?pubdate }
  ?work rdfs:label ?title . FILTER(LANG(?title) = "en")
}
GROUP BY ?work ?title
LIMIT 2000`;

/**
 * Every work Wikidata attributes to this author, keyed by loose title, with the
 * series it belongs to. One request covers a whole bibliography.
 */
export async function wikidataCatalogue(authorName) {
  const qid = await wikidataIdFor(authorName);
  const empty = { qid: '', entries: new Map() };
  if (!/^Q\d+$/.test(qid)) return empty;
  const url = `${WIKIDATA_QUERY}?format=json&query=${encodeURIComponent(catalogueQuery(qid))}`;
  const data = await getJson(url, { headers: { Accept: 'application/sparql-results+json' } }).catch(() => null);
  const rows = data?.results?.bindings || [];
  const entries = new Map();
  for (const row of rows) {
    const title = normTitle(row.title?.value || '');
    if (!title || entries.has(title)) continue;
    // Publication dates occasionally carry junk ("http://…"); keep only ISO ones.
    const date = (row.first?.value || '').match(/^\d{4}-\d{2}-\d{2}/)?.[0] || '';
    entries.set(title, {
      series: clean(row.series?.value || ''),
      seriesIndex: clean(row.ordinal?.value || ''),
      seriesRef: clean(row.seriesRef?.value || '').replace(/^.*\/entity\//, ''),
      releaseDate: date,
    });
  }
  return { qid, entries };
}

// ---------------- Google Books: descriptions and covers (optional) ----------------

/**
 * The Google Books key. The Settings field wins, so the key survives a container
 * recreate; the environment variable stays as a fallback for older installs.
 */
export function googleBooksApiKey() {
  const stored = String(getSettings().googleBooksKey || '').trim();
  return stored || String(process.env.GOOGLE_BOOKS_KEY || '').trim();
}

/** True when a Google Books key is configured; without one the API is useless. */
export const googleBooksEnabled = () => !!googleBooksApiKey();

/** Description and cover for a title, or null (also null when no key is set). */
export async function googleBookInfo(title, authorName = '') {
  const key = googleBooksApiKey();
  if (!key || !clean(title)) return null;
  const q = `intitle:${clean(title)}${authorName ? ` inauthor:${clean(authorName)}` : ''}`;
  const url = `${GOOGLE_BOOKS}?q=${encodeURIComponent(q)}&maxResults=5&key=${encodeURIComponent(key)}`;
  const data = await getJson(url).catch(() => null);
  const items = data?.items || [];
  const wanted = normTitle(title);
  const item = items.find((i) => normTitle(i.volumeInfo?.title || '') === wanted) || items[0];
  const info = item?.volumeInfo;
  if (!info) return null;
  return {
    overview: clean(info.description || ''),
    coverUrl: (info.imageLinks?.thumbnail || '').replace(/^http:/, 'https:'),
    releaseDate: clean(info.publishedDate || ''),
  };
}

/**
 * Google Books search with every field the metadata editor can copy: title,
 * authors, publisher, pages, ISBN, language, categories as tags and a cover.
 * Empty without a key, like the other Google calls.
 */
export async function searchGoogleBooksVolumes(query, { max = 8 } = {}) {
  const apiKey = googleBooksApiKey();
  const q = clean(query);
  if (!apiKey || !q) return [];
  const limit = Math.min(Math.max(Number(max) || 8, 1), 20);
  const url = `${GOOGLE_BOOKS}?q=${encodeURIComponent(q)}&maxResults=${limit}&key=${encodeURIComponent(apiKey)}`;
  const data = await getJson(url).catch(() => null);
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.map((item) => {
    const info = item?.volumeInfo || {};
    const title = clean(info.title);
    if (!title) return null;
    const identifiers = Array.isArray(info.industryIdentifiers) ? info.industryIdentifiers : [];
    const isbn = clean(
      identifiers.find((row) => row?.type === 'ISBN_13')?.identifier
      || identifiers.find((row) => row?.type === 'ISBN_10')?.identifier
      || ''
    );
    return {
      foreignId: `${GOOGLE_BOOK_ID_PREFIX}${item.id || title.toLowerCase().replace(/\s+/g, '-')}`,
      title,
      authorName: (Array.isArray(info.authors) ? info.authors : []).map(clean).filter(Boolean).join(', '),
      publishedDate: clean(info.publishedDate || ''),
      overview: clean(info.description || ''),
      coverUrl: (info.imageLinks?.thumbnail || info.imageLinks?.smallThumbnail || '').replace(/^http:/, 'https:'),
      publisher: clean(info.publisher || ''),
      pageCount: Number(info.pageCount) || null,
      isbn,
      language: clean(info.language || '').slice(0, 2).toLowerCase(),
      tags: (Array.isArray(info.categories) ? info.categories : []).map(clean).filter(Boolean).slice(0, 12),
    };
  }).filter(Boolean);
}

/**
 * The author's bibliography from Google Books, for the titles Open Library does
 * not hold. Google answers 40 editions per page, so the pages are walked and one
 * title is kept once. Empty without a key, like the other Google calls.
 */
export async function googleBooksAuthorWorks(authorName) {
  const apiKey = googleBooksApiKey();
  const name = clean(authorName);
  if (!apiKey || !name) return [];
  const wanted = normTitle(name);
  const found = new Map();
  for (let page = 0; page < GOOGLE_AUTHOR_PAGES; page += 1) {
    const url = `${GOOGLE_BOOKS}?q=${encodeURIComponent(`inauthor:"${name}"`)}&maxResults=40&startIndex=${page * 40}&key=${encodeURIComponent(apiKey)}`;
    const data = await getJson(url).catch(() => null);
    const items = data?.items || [];
    if (!items.length) break;
    for (const item of items) {
      const info = item?.volumeInfo || {};
      const title = clean(info.title);
      if (!title) continue;
      // A study guide or an anthology names the author but is not their book.
      const writers = (info.authors || []).map(normTitle);
      if (writers.length && !writers.some((w) => w.includes(wanted) || wanted.includes(w))) continue;
      // A box set is every volume again, not a volume of its own.
      if (/\bbox(ed)? set\b/i.test(title)) continue;
      const titleKey = normTitle(title);
      if (!titleKey || found.has(titleKey)) continue;
      found.set(titleKey, {
        foreignId: `${GOOGLE_BOOK_ID_PREFIX}${item.id || titleKey.replace(/\s+/g, '-')}`,
        title,
        sortTitle: title.toLowerCase().replace(/^(the|a|an)\s+/, ''),
        releaseDate: clean(info.publishedDate || ''),
        overview: clean(info.description || ''),
        coverUrl: (info.imageLinks?.thumbnail || '').replace(/^http:/, 'https:'),
      });
    }
    if (items.length < 40) break;
  }
  return [...found.values()];
}
