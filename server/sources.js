import { cleanProse } from './prose.js';

// Secondary metadata sources. Open Library stays the backbone because it is the
// only one with a full bibliography per author, but it is thin on series and
// biographies. These fill the gaps:
//   * Wikidata  — series membership, volume order and first publication dates
//                 for an entire author in a single query (no key needed).
//   * Wikipedia — author biographies and portraits (no key needed).
//   * Google      Books — descriptions and covers, only when an API key is set
//                 (the anonymous quota is not usable any more).
const UA = 'Shelfarr/1.3 (+https://github.com/DaPrKid/The-Library)';
const TIMEOUT = Number(process.env.SOURCE_TIMEOUT || 15000);
const WIKIDATA = 'https://www.wikidata.org';
// The query service is a separate host from the entity API; using the wrong one
// answers 404 HTML, which looks like "this author has no works".
const WIKIDATA_QUERY = process.env.WIKIDATA_SPARQL_URL || 'https://query.wikidata.org/sparql';

const WIKIPEDIA = 'https://en.wikipedia.org';
const GOOGLE_BOOKS = 'https://www.googleapis.com/books/v1/volumes';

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
  // The first hit is often a different person. "Anna Zaires" returns Zelda
  // Fitzgerald. Only a page titled as this author is acceptable.
  const { titleIsPerson, bioMatchesAuthor } = await import('./identity.js');
  const pick = hits.find((hit) => titleIsPerson(wanted, hit.title));
  if (!pick) return null;
  const summary = await getJson(
    `${WIKIPEDIA}/api/rest_v1/page/summary/${encodeURIComponent(String(pick.title).replace(/ /g, '_'))}`
  ).catch(() => null);
  if (!summary || summary.type === 'disambiguation' || !summary.extract) return null;
  const overview = cleanProse(summary.extract);
  if (!bioMatchesAuthor(wanted, overview)) return null;
  return {
    title: clean(summary.title || pick.title),
    overview,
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
  const hits = (data.search || []).filter((h) => h.id && normTitle(h.label || '') === normTitle(wanted));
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

const rosterQuery = (qid) => `SELECT ?work ?title ?seriesLabel ?ordinal ?writerLabel ?stated ?named ?seriesAuthorLabel ?published WHERE {
  {
    ?work wdt:P50 wd:${qid} .
  } UNION {
    wd:${qid} wdt:P742 ?pen .
    ?work wdt:P50 ?pen .
  }
  ?work rdfs:label ?title . FILTER(LANG(?title) = "en")
  ?work p:P179 ?st .
  ?st ps:P179 ?series .
  OPTIONAL { ?st pq:P1545 ?ordinal }
  ?series rdfs:label ?seriesLabel . FILTER(LANG(?seriesLabel) = "en")
  OPTIONAL { ?work wdt:P50 ?writer . ?writer rdfs:label ?writerLabel . FILTER(LANG(?writerLabel) = "en") }
  OPTIONAL { ?work p:P50 ?authorStmt . ?authorStmt pq:P1932 ?stated }
  OPTIONAL { ?work wdt:P2093 ?named }
  OPTIONAL { ?series wdt:P50 ?seriesAuthor . ?seriesAuthor rdfs:label ?seriesAuthorLabel . FILTER(LANG(?seriesAuthorLabel) = "en") }
  OPTIONAL { ?work wdt:P577 ?published }
} LIMIT 1500`;

/** Names this person publishes under, other than the name on their Wikidata item. */
export async function wikidataPenNames(authorName) {
  const qid = await wikidataIdFor(authorName);
  if (!/^Q\d+$/.test(qid)) return [];
  // P742 is a string ("Robert Galbraith"), not a link to another item.
  const query = `SELECT ?pen WHERE { wd:${qid} wdt:P742 ?pen }`;
  const url = `${WIKIDATA_QUERY}?format=json&query=${encodeURIComponent(query)}`;
  const data = await getJson(url, { headers: { Accept: 'application/sparql-results+json' } }).catch(() => null);
  return (data?.results?.bindings || [])
    .map((row) => clean(row.pen?.value || ''))
    .filter((name) => name && normTitle(name) !== normTitle(authorName));
}

/**
 * Every series volume Wikidata attributes to this person, including books
 * published under a pen name (P742). This is the roster Open Library does not
 * return as a single list.
 */
export async function wikidataSeriesRoster(authorName) {
  const qid = await wikidataIdFor(authorName);
  if (!/^Q\d+$/.test(qid)) return [];
  const url = `${WIKIDATA_QUERY}?format=json&query=${encodeURIComponent(rosterQuery(qid))}`;
  const data = await getJson(url, { headers: { Accept: 'application/sparql-results+json' } }).catch(() => null);
  const rows = data?.results?.bindings || [];
  const grouped = new Map();
  for (const row of rows) {
    const title = clean(row.title?.value || '');
    const series = clean(row.seriesLabel?.value || '');
    const foreignId = `wd-${String(row.work?.value || '').split('/').pop()}`;
    if (!title || !series || foreignId === 'wd-') continue;
    const key = `${foreignId}|${normTitle(series)}|${normTitle(title)}`;
    const date = (row.published?.value || '').match(/^\d{4}-\d{2}-\d{2}/)?.[0] || '';
    const pen = [row.stated?.value, row.named?.value, row.seriesAuthorLabel?.value, row.writerLabel?.value]
      .map((value) => clean(value || ''))
      .find((name) => name && normTitle(name) !== normTitle(authorName));
    const current = grouped.get(key);
    grouped.set(key, {
      title,
      series,
      seriesIndex: current?.seriesIndex || clean(row.ordinal?.value || ''),
      seriesBy: current?.seriesBy || pen || '',
      foreignId,
      releaseDate: current?.releaseDate || date,
    });
  }
  return [...grouped.values()];
}

// ---------------- Google Books: descriptions and covers (optional) ----------------

/** True when a Google Books key is configured; without one the API is useless. */
export const googleBooksEnabled = () => !!process.env.GOOGLE_BOOKS_KEY;

/** Description and cover for a title, or null (also null when no key is set). */
export async function googleBookInfo(title, authorName = '') {
  const key = process.env.GOOGLE_BOOKS_KEY;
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
    overview: cleanProse(info.description || ''),
    coverUrl: (info.imageLinks?.thumbnail || '').replace(/^http:/, 'https:'),
    releaseDate: clean(info.publishedDate || ''),
  };
}
