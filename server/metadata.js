// Metadata lookups. Hardcover is the primary source when a token is set;
// Open Library stays as the fallback for old ids and when Hardcover is off.
import {
  isHardcoverId, hardcoverEnabled, searchHardcoverBooks, searchHardcoverAuthors,
  findHardcoverAuthorKey, getHardcoverAuthorWorks, getHardcoverAuthorInfo,
  getHardcoverWorkDetails, getHardcoverWorkEdition, hardcoverSeriesFromEditions,
} from './hardcover.js';

const OPEN_LIBRARY = process.env.OPEN_LIBRARY_URL || 'https://openlibrary.org';
const COVERS = 'https://covers.openlibrary.org';
const TIMEOUT = Number(process.env.METADATA_TIMEOUT || 12000);

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Shelfarr/1.0 (book manager)' },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`Open Library responded ${res.status}`);
  return res.json();
}

export function sortName(name = '') {
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return name.trim();
  const last = parts.pop();
  return `${last}, ${parts.join(' ')}`;
}

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

export async function searchAuthors(query) {
  if (hardcoverEnabled()) {
    try {
      const results = await searchHardcoverAuthors(query);
      if (results.length) return results;
    } catch { /* fall back to Open Library */ }
  }
  const url = `${OPEN_LIBRARY}/search/authors.json?q=${encodeURIComponent(query)}&limit=10`;
  const data = await fetchJson(url);
  return (data.docs || []).map((d) => {
    const key = (d.key || '').replace(/^\/authors\//, '');
    return {
      foreignId: key,
      name: clean(d.name),
      sortName: sortName(clean(d.name)),
      description: clean(d.top_work ? `Known for "${d.top_work}".` : ''),
      workCount: d.work_count || 0,
      topWork: clean(d.top_work),
      birthDate: d.birth_date || '',
      deathDate: d.death_date || '',
      imageUrl: '',
    };
  }).filter((a) => a.foreignId && a.name);
}

// Shop and edition notes that do not tell one book from another. Open Library
// treats them as words to match, so a title that carries one finds nothing.
const SEARCH_NOISE = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'not', 'but', 'all', 'one',
  'revised', 'updated', 'edition', 'expanded', 'anniversary', 'book', 'books', 'novel',
]);

/**
 * The same query without the notes a shop puts around a title: a bracketed note
 * such as "(Revised and Updated)", and the subtitle after a colon. Open Library
 * drops both the book and its author as soon as the note is in the query, so a
 * search that finds nothing useful is asked again with the shorter title.
 */
export function simplerSearchTerms(query) {
  const raw = clean(query);
  if (!raw) return [];
  const noNotes = clean(raw.replace(/[([][^)\]]*[)\]]/g, ' ')).replace(/\s*:\s*/g, ': ').trim();
  const main = clean(noNotes.split(':')[0]);
  return [...new Set([noNotes.replace(/:\s*$/, ''), main])].filter((term) => term && term !== raw);
}

/** True when at least one result shares a meaningful word with the query. */
function findsQuery(query, results) {
  if (!results.length) return false;
  const wanted = [...new Set(clean(query).toLowerCase().split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !SEARCH_NOISE.has(word)))];
  if (!wanted.length) return true;
  return results.some((row) => {
    const text = `${row.title} ${row.authorName}`.toLowerCase();
    return wanted.some((word) => text.includes(word));
  });
}

/** Open Library search on its own, with subjects as tags, for the metadata editor. */
export async function searchOpenLibraryBooks(query, { limit = 15 } = {}) {
  const url = `${OPEN_LIBRARY}/search.json?q=${encodeURIComponent(query)}&limit=${limit}&fields=key,title,author_name,author_key,first_publish_year,cover_i,subject,edition_count`;
  const data = await fetchJson(url);
  return (data.docs || []).map((d) => ({
    foreignId: (d.key || '').replace(/^\/works\//, ''),
    title: clean(d.title),
    authorKey: d.author_key?.[0] || '',
    authorName: clean(d.author_name?.[0] || ''),
    releaseDate: d.first_publish_year ? `${d.first_publish_year}-01-01` : null,
    coverUrl: d.cover_i ? `${COVERS}/b/id/${d.cover_i}-L.jpg` : '',
    overview: '',
    tags: (Array.isArray(d.subject) ? d.subject : []).map(clean).filter(Boolean).slice(0, 20),
  })).filter((b) => b.foreignId && b.title);
}

const searchOpenLibrary = (query) => searchOpenLibraryBooks(query);

export async function searchBooks(query) {
  if (hardcoverEnabled()) {
    try {
      const results = await searchHardcoverBooks(query);
      if (results.length) return results;
    } catch { /* fall back to Open Library */ }
  }
  const first = await searchOpenLibrary(query);
  if (findsQuery(query, first)) return first;
  // The full query found nothing that looks like the book: ask again without
  // the shop notes, then with the main title only.
  for (const term of simplerSearchTerms(query)) {
    let results;
    try {
      results = await searchOpenLibrary(term);
    } catch {
      continue;
    }
    if (findsQuery(term, results)) return results;
  }
  return first;
}

const WORKS_PAGE = 100;
const WORKS_MAX = 1000;

/**
 * The author's whole bibliography. Open Library pages it 100 at a time, so a
 * prolific author needs several requests; `max` stops one page load from
 * turning into hundreds of calls.
 */
export async function getAuthorWorks(authorKey, { pageSize = WORKS_PAGE, max = WORKS_MAX } = {}) {
  const key = String(authorKey || '').replace(/^\/authors\//, '');
  if (isHardcoverId(key)) return getHardcoverAuthorWorks(key, { pageSize, max });
  if (!key || /^local-/.test(key)) throw new Error('No author id');
  const works = [];
  for (let offset = 0; offset < max; offset += pageSize) {
    const limit = Math.min(pageSize, max - offset);
    const data = await fetchJson(`${OPEN_LIBRARY}/authors/${key}/works.json?limit=${limit}&offset=${offset}`);
    const entries = data.entries || [];
    for (const w of entries) {
      const foreignId = (w.key || '').replace(/^\/works\//, '');
      const title = clean(w.title);
      if (!foreignId || !title) continue;
      const coverId = Array.isArray(w.covers) ? w.covers.find((c) => c > 0) : null;
      works.push({
        foreignId,
        title,
        sortTitle: title.toLowerCase().replace(/^(the|a|an)\s+/, ''),
        releaseDate: normalizeDate(clean(w.first_publish_date || '') || null),
        overview: typeof w.description === 'string' ? clean(w.description) : (w.description?.value || ''),
        coverUrl: coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '',
      });
    }
    if (entries.length < limit) break;
    if (Number.isFinite(data.size) && offset + entries.length >= data.size) break;
  }
  return works;
}

const normName = (s) => String(s || '').toLowerCase().replace(/[.,'’]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Find an author's Open Library key from their name. Used to repair authors that
 * were stored without a key (an old single-book add saved a `local-…` id).
 */
export async function findAuthorKey(name) {
  const wanted = normName(name);
  if (!wanted) return '';
  if (hardcoverEnabled()) {
    try {
      const key = await findHardcoverAuthorKey(name);
      if (key) return key;
    } catch { /* fall back to Open Library */ }
  }
  const url = `${OPEN_LIBRARY}/search/authors.json?q=${encodeURIComponent(name)}&limit=10`;
  const data = await fetchJson(url);
  const docs = (data.docs || []).filter((d) => d.key && d.name);
  const exact = docs.find((d) => normName(d.name) === wanted);
  const pick = exact || docs[0];
  return pick ? String(pick.key).replace(/^\/authors\//, '') : '';
}

/** Find a work key from a title (and author), for books stored without a usable key. */
export async function findWorkKey(title, authorName = '') {
  const q = authorName ? `${title} ${authorName}` : String(title || '');
  if (!q.trim()) return '';
  if (hardcoverEnabled()) {
    try {
      const docs = await searchHardcoverBooks(q, { limit: 5 });
      const wantedTitle = normName(title);
      const wantedAuthor = normName(authorName);
      const pick = docs.find((row) => normName(row.title) === wantedTitle
        && (!wantedAuthor || normName(row.authorName) === wantedAuthor))
        || docs.find((row) => normName(row.title) === wantedTitle)
        || docs[0];
      if (pick?.foreignId) return pick.foreignId;
    } catch { /* fall back to Open Library */ }
  }
  const url = `${OPEN_LIBRARY}/search.json?q=${encodeURIComponent(q)}&limit=5&fields=key,title,author_name`;
  const data = await fetchJson(url);
  const docs = (data.docs || []).filter((d) => d.key && d.title);
  const wantedTitle = normName(title);
  const wantedAuthor = normName(authorName);
  const pick = docs.find((d) => normName(d.title) === wantedTitle
    && (!wantedAuthor || normName((d.author_name || [])[0]) === wantedAuthor))
    || docs.find((d) => normName(d.title) === wantedTitle)
    || docs[0];
  return pick ? String(pick.key).replace(/^\/works\//, '') : '';
}

/** Author record: biography and photo, for authors created by a single-book add. */
export async function getAuthorInfo(authorKey) {
  const key = String(authorKey || '').replace(/^\/authors\//, '');
  if (isHardcoverId(key)) return getHardcoverAuthorInfo(key);
  if (!key) return null;
  try {
    const data = await fetchJson(`${OPEN_LIBRARY}/authors/${key}.json`);
    const description = typeof data.bio === 'string' ? data.bio : (data.bio?.value || '');
    const photoId = Array.isArray(data.photos) ? data.photos.find((p) => p > 0) : null;
    return {
      name: clean(data.name || ''),
      description: clean(description),
      imageUrl: photoId ? `${COVERS}/a/id/${photoId}-L.jpg` : '',
    };
  } catch {
    return null;
  }
}

/** Series names are small read-only records; caching them keeps enrichment cheap. */
const seriesNames = new Map();

async function getSeriesName(seriesKey) {
  const key = String(seriesKey || '').replace(/^\/series\//, '');
  if (!key) return '';
  if (seriesNames.has(key)) return seriesNames.get(key);
  let name = '';
  try {
    name = clean((await fetchJson(`${OPEN_LIBRARY}/series/${key}.json`)).name || '');
  } catch { name = ''; }
  seriesNames.set(key, name);
  return name;
}

/**
 * Everything a work record carries: description, cover, date and — unlike the
 * bibliography list and the search API — the series it belongs to.
 */
export async function getWorkDetails(workKey) {
  const key = String(workKey || '').replace(/^\/works\//, '');
  if (isHardcoverId(key)) return getHardcoverWorkDetails(key);
  if (!key || /^local-/.test(key)) return null;
  let data;
  try {
    data = await fetchJson(`${OPEN_LIBRARY}/works/${key}.json`);
  } catch {
    return null;
  }
  const entry = Array.isArray(data.series) ? data.series.find((s) => s?.series?.key) : null;
  const seriesRef = entry ? String(entry.series.key).replace(/^\/series\//, '') : '';
  const description = typeof data.description === 'string' ? data.description : (data.description?.value || '');
  const coverId = Array.isArray(data.covers) ? data.covers.find((c) => c > 0) : null;
  return {
    title: clean(data.title || ''),
    overview: clean(description),
    releaseDate: normalizeDate(clean(data.first_publish_date || '')),
    coverUrl: coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '',
    series: seriesRef ? await getSeriesName(seriesRef) : '',
    seriesIndex: entry?.position ? clean(String(entry.position)) : '',
    seriesRef,
  };
}

export async function getWorkInfo(workKey) {
  return getWorkDetails(workKey);
}

/** "Book 2", "#3" and "Vol. 4" in a printing's title. */
function numberInTitle(title) {
  const match = /(?:#|book\s+|vol\.?\s*)(\d+(?:\.\d+)?)/i.exec(clean(title));
  return match ? match[1] : '';
}

/**
 * One printing's series line, tidied. Printings write the same series as
 * "Covenant", "Covenant series" and "Covenant / Jennifer L. Armentrout", and a
 * stray "#Jennifer" is a tag, not a series. A tidy name keeps one group.
 */
export function cleanSeriesName(value) {
  let text = clean(value);
  if (!text || text.startsWith('#')) return '';
  text = text.replace(/\s*\/\s.*$/, '');           // "Covenant / Jennifer L. Armentrout"
  text = text.replace(/[\s,;:.]+$/, '');           // "The Harbinger,"
  text = text.replace(/\s+(?:series|novels?|books?)$/i, ''); // "Covenant series"
  // "A de Vincent" is the series "de Vincent"; a capitalised word after the
  // article is part of the name ("A Song of Ice and Fire").
  if (/^(?:A|An|a|an)\s+[a-z]/.test(text)) text = text.replace(/^(?:A|An|a|an)\s+/, '');
  return clean(text);
}

// Printings sometimes write an imprint or a format where a series belongs.
const IMPRINT = /\b(book club|paperback|hardcover|library binding|large print|edition)\b/i;
const IMPRINT_NAMES = new Set([
  'ace', 'ballantine', 'del rey', 'tor', 'orbit', 'penguin', 'bantam', 'pocket', 'avon', 'berkley',
  'daw', 'harper', 'gollancz', 'vintage', 'scribner', 'montlake', 'sourcebooks', 'sfbc',
]);
const imprintKey = (name) => name.toLowerCase()
  .replace(/\b(books?|publishing|paperbacks?)\b/g, ' ')
  .replace(/[^a-z ]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * One printing's series line: `Argonauta -- 276` is a name and a volume, while
 * `An Ace book` is the publisher and belongs to no series.
 */
function parseSeriesString(value) {
  let text = clean(value);
  if (!text) return null;
  const numbered = /^(.*?)\s*(?:--|;|,|\s#)\s*(\d+(?:\.\d+)?)$/.exec(text)
    // "Dark Elements, Band 1" and "Earthsea Vol. 2" carry the volume in words.
    || /^(.*?)[,\s]+(?:band|bd\.?|vol\.?|volume|book|tome|tomo|libro|part|teil)\.?\s*(\d+(?:\.\d+)?)$/i.exec(text);
  let seriesIndex = '';
  if (numbered) {
    text = numbered[1];
    seriesIndex = numbered[2];
  }
  text = cleanSeriesName(text);
  if (!text || IMPRINT.test(text)) return null;
  // "A … book", "An Ace book" and "Del Rey" name a printing, not a story.
  if (/^(a|an)\s+\S+\s+books?$/i.test(text)) return null;
  if (IMPRINT_NAMES.has(imprintKey(text))) return null;
  return { series: text, seriesIndex };
}

/**
 * A printing writes its series where the work record does not: Open Library
 * shows `series: ["Wicked Trilogy"]` on the edition of a book whose work has
 * none. Most commercial series are only known to us this way.
 */
function seriesOfEdition(edition) {
  const list = (Array.isArray(edition?.series) ? edition.series : [])
    .map((value) => clean(value)).filter(Boolean);
  if (!list.length) return null;
  const parsed = parseSeriesString(list[0]);
  if (!parsed) return null;
  const numbered = list.slice(1).find((value) => /^\d+(?:\.\d+)?$/.test(value)) || '';
  return {
    series: parsed.series,
    seriesIndex: numbered || parsed.seriesIndex || numberInTitle(edition?.title),
  };
}

/** Answers already found in the printings, keyed by work id. */
const editionSeriesCache = new Map();

/** The series any printing of this work names, or null when none does. */
export async function seriesFromEditions(workKey) {
  const key = String(workKey || '').replace(/^\/works\//, '');
  if (isHardcoverId(key)) return hardcoverSeriesFromEditions(key);
  if (!key || /^local-/.test(key)) return null;
  if (editionSeriesCache.has(key)) return editionSeriesCache.get(key);
  let found = null;
  let answered = false;
  try {
    const data = await fetchJson(`${OPEN_LIBRARY}/works/${key}/editions.json?limit=50`);
    answered = true;
    for (const edition of data.entries || []) {
      const hit = seriesOfEdition(edition);
      if (!hit) continue;
      // A printing that names the volume as well as the series is the best one.
      if (!found || (hit.seriesIndex && !found.seriesIndex)) found = hit;
      if (found.seriesIndex) break;
    }
  } catch { answered = false; }
  // A failed request is not an answer: leaving it out of the cache asks again.
  if (answered) editionSeriesCache.set(key, found);
  return found;
}

const LANGUAGE_CODES = {
  eng: 'en', en: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', ita: 'it',
  por: 'pt', rus: 'ru', dut: 'nl', nld: 'nl', jpn: 'ja', chi: 'zh', zho: 'zh', lat: 'la',
  swe: 'sv', nor: 'no', dan: 'da', pol: 'pl', cze: 'cs', ces: 'cs', gre: 'el', ell: 'el',
};

/** The cover ids an edition carries; Open Library writes 0 and -1 for "no scan". */
const editionCoverId = (edition) => (Array.isArray(edition?.covers)
  ? edition.covers.find((c) => Number(c) > 0)
  : null);

/** Edition languages are three-letter keys; the library stores two-letter codes. */
const editionLanguage = (edition) => {
  const key = String(edition?.languages?.[0]?.key || '').replace(/^\/languages\//, '').toLowerCase();
  return LANGUAGE_CODES[key] || key;
};

/**
 * The printing a book should show. A work's `covers` list is in upload order, so
 * a classic often comes back as a jacketless photograph of the cloth boards;
 * ranking the printings instead — the book's own language first, then the
 * fullest record, then the newest — lands on a scan of an actual printed cover.
 * `language` defaults to English because most libraries here are, and a book
 * with no language yet is one Shelfarr has not placed. Returns null when no
 * printing has a scan.
 */
export function bestCoveredEdition(editions = [], language = '') {
  const want = String(language || '').trim().slice(0, 2).toLowerCase() || 'en';
  const ranked = [];
  for (const edition of editions) {
    const coverId = editionCoverId(edition);
    if (!coverId) continue;
    const lang = editionLanguage(edition);
    ranked.push({
      edition,
      // A printing with no language recorded is a guess, and one known to be in
      // another language is worse than no guess at all.
      language: !lang ? 1 : (lang === want ? 2 : 0),
      complete: (edition.isbn_13?.length || edition.isbn_10?.length ? 1 : 0)
        + (edition.publishers?.length ? 1 : 0)
        + (edition.number_of_pages ? 1 : 0),
      year: Number(String(edition.publish_date || '').match(/\d{4}/)?.[0]) || 0,
    });
  }
  ranked.sort((a, b) => b.language - a.language || b.complete - a.complete
    || b.year - a.year || editionCoverId(a.edition) - editionCoverId(b.edition));
  return ranked[0]?.edition || null;
}

/** That printing's cover, at Open Library's large size; '' when it has none. */
export function pickEditionCover(editions = [], language = '') {
  const edition = bestCoveredEdition(editions, language);
  const coverId = edition ? editionCoverId(edition) : null;
  return coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '';
}

/**
 * Edition-level facts a work record does not carry: who printed it, how long it
 * is, its ISBN and language. Open Library keeps these on `/editions`, so the
 * best-covered printing is picked and merged, and its scan becomes the cover.
 */
export async function getWorkEdition(workKey, { language = '' } = {}) {
  const key = String(workKey || '').replace(/^\/works\//, '');
  if (isHardcoverId(key)) return getHardcoverWorkEdition(key, { language });
  if (!key || /^local-/.test(key)) return null;
  const data = await fetchJson(`${OPEN_LIBRARY}/works/${key}/editions.json?limit=100`).catch(() => null);
  const editions = data?.entries || [];
  if (!editions.length) return null;

  // The printing whose scan the book shows describes it too, so the cover and
  // the ISBN on the page belong to the same edition. Printings with no scan fall
  // back to the fullest record, which is the older rule.
  const score = (edition) =>
    (edition.publishers?.length ? 2 : 0)
    + (edition.number_of_pages ? 2 : 0)
    + ((edition.isbn_13?.length || edition.isbn_10?.length) ? 2 : 0)
    + (edition.languages?.length ? 1 : 0)
    + (edition.publish_date ? 1 : 0);
  const best = bestCoveredEdition(editions, language)
    || [...editions].sort((a, b) => score(b) - score(a))[0];

  const isbn = best.isbn_13?.[0] || best.isbn_10?.[0] || '';
  const languageKey = String(best.languages?.[0]?.key || '').replace(/^\/languages\//, '');
  return {
    publisher: clean(best.publishers?.[0] || ''),
    pageCount: Number(best.number_of_pages) || null,
    isbn: clean(String(isbn)),
    language: LANGUAGE_CODES[languageKey] || clean(languageKey).slice(0, 2),
    publishDate: normalizeDate(clean(best.publish_date || '')),
    coverUrl: pickEditionCover(editions, language),
  };
}

export function normalizeDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const yearMonth = s.match(/^(\d{4})-(\d{2})$/);
  if (yearMonth) return `${yearMonth[1]}-${yearMonth[2]}-01`;
  const year = s.match(/^(\d{4})$/);
  if (year) return `${year[1]}-01-01`;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}
