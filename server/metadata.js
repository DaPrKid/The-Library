// Metadata lookups backed by the Open Library API (no key required).
import { cleanProse } from './prose.js';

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

export async function searchBooks(query, { limit = 15 } = {}) {
  const url = `${OPEN_LIBRARY}/search.json?q=${encodeURIComponent(query)}&limit=${Math.min(40, Math.max(1, limit))}&fields=key,title,author_name,author_key,first_publish_year,cover_i,language,subject,edition_count`;
  const data = await fetchJson(url);
  return (data.docs || []).map((d) => ({
    foreignId: (d.key || '').replace(/^\/works\//, ''),
    title: clean(d.title),
    authorKey: d.author_key?.[0] || '',
    authorName: clean(d.author_name?.[0] || ''),      releaseDate: d.first_publish_year ? `${d.first_publish_year}-01-01` : null,
    coverUrl: d.cover_i ? `${COVERS}/b/id/${d.cover_i}-L.jpg` : '',
    language: Array.isArray(d.language) ? d.language : [],
    overview: '',
  })).filter((b) => b.foreignId && b.title);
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
  if (!key || /^local-/.test(key)) throw new Error('No Open Library author id');
  const works = [];
  for (let offset = 0; offset < max; offset += pageSize) {
    const limit = Math.min(pageSize, max - offset);
    const data = await fetchJson(`${OPEN_LIBRARY}/authors/${key}/works.json?limit=${limit}&offset=${offset}`);
    const entries = data.entries || [];
    for (const w of entries) {
      const foreignId = (w.key || '').replace(/^\/works\//, '');
      const title = clean(w.title);
      if (!foreignId || !title) continue;
      works.push({
        foreignId,
        title,
        sortTitle: title.toLowerCase().replace(/^(the|a|an)\s+/, ''),
        releaseDate: normalizeDate(clean(w.first_publish_date || '') || null),
        overview: cleanProse(typeof w.description === 'string' ? w.description : (w.description?.value || '')),
        // The works list only has upload-order scans, often a photograph of the
        // boards. The cover is filled later from the work's designated edition.
        coverUrl: '',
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
  const url = `${OPEN_LIBRARY}/search/authors.json?q=${encodeURIComponent(name)}&limit=10`;
  const data = await fetchJson(url);
  const exact = (data.docs || [])
    .filter((d) => d.key && d.name && normName(d.name) === wanted)
    .sort((a, b) => (b.work_count || 0) - (a.work_count || 0));
  return exact[0] ? String(exact[0].key).replace(/^\/authors\//, '') : '';
}

/** Find a work key from a title (and author), for books stored without a usable key. */
export async function findWorkKey(title, authorName = '') {
  const q = authorName ? `${title} ${authorName}` : String(title || '');
  if (!q.trim()) return '';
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
  if (!key) return null;
  try {
    const data = await fetchJson(`${OPEN_LIBRARY}/authors/${key}.json`);
    const description = typeof data.bio === 'string' ? data.bio : (data.bio?.value || '');
    const photoId = Array.isArray(data.photos) ? data.photos.find((p) => p > 0) : null;
    return {
      name: clean(data.name || ''),
      description: cleanProse(description),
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
  // `covers` is upload order. The first id on a classic is often a photograph
  // of the binding. The edition the work itself names is the cover we show
  // until someone pins a printing. With no designated edition, we leave the
  // cover blank rather than guess.
  const designated = await designatedEdition(data.cover_edition);
  return {
    title: clean(data.title || ''),
    overview: cleanProse(description),
    releaseDate: normalizeDate(clean(data.first_publish_date || '')),
    coverUrl: designated.coverUrl,
    workCoverUrl: workCoverFrom(data),
    publisher: designated.publisher,
    pageCount: designated.pageCount,
    isbn: designated.isbn,
    language: designated.language,
    publishDate: designated.publishDate,
    series: seriesRef ? await getSeriesName(seriesRef) : '',
    seriesIndex: entry?.position ? clean(String(entry.position)) : '',
    seriesRef,
  };
}

function workCoverFrom(data) {
  const coverId = Array.isArray(data?.covers) ? data.covers.find((id) => Number(id) > 0) : null;
  return coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '';
}

/** The printing a work record points at with `cover_edition`, if it has a scan. */
async function designatedEdition(coverEdition) {
  const empty = { coverUrl: '', publisher: '', pageCount: null, isbn: '', language: '', publishDate: null };
  const key = String(coverEdition?.key || '').replace(/^\//, '');
  if (!key.startsWith('books/')) return empty;
  let edition;
  try {
    edition = await fetchJson(`${OPEN_LIBRARY}/${key}.json`);
  } catch {
    return empty;
  }
  const coverId = Array.isArray(edition.covers) ? edition.covers.find((c) => Number(c) > 0) : null;
  const isbn = edition.isbn_13?.[0] || edition.isbn_10?.[0] || '';
  const languageKey = String(edition.languages?.[0]?.key || '').replace(/^\/languages\//, '');
  return {
    coverUrl: coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '',
    publisher: clean(edition.publishers?.[0] || ''),
    pageCount: Number(edition.number_of_pages) || null,
    isbn: clean(String(isbn)),
    language: LANGUAGE_CODES[languageKey] || clean(languageKey).slice(0, 2),
    publishDate: normalizeDate(clean(edition.publish_date || '')),
  };
}

export async function getWorkInfo(workKey) {
  return getWorkDetails(workKey);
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
const looseTitle = (value) => String(value || '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();

export function bestCoveredEdition(editions = [], language = '', title = '') {
  const want = String(language || '').trim().slice(0, 2).toLowerCase() || 'en';
  const wantedTitle = looseTitle(title);
  const ranked = [];
  for (const edition of editions) {
    const coverId = editionCoverId(edition);
    if (!coverId) continue;
    const lang = editionLanguage(edition);
    const named = looseTitle(edition.title);
    ranked.push({
      edition,
      // A printing with no language recorded is a guess, and one known to be in
      // another language is worse than no guess at all.
      language: !lang ? 1 : (lang === want ? 2 : 0),
      // "Dia da Ceifa" must not beat "Threshing Day" when the book is the English title.
      title: wantedTitle && (named === wantedTitle || named.startsWith(`${wantedTitle} `)) ? 1 : 0,
      complete: (edition.isbn_13?.length || edition.isbn_10?.length ? 1 : 0)
        + (edition.publishers?.length ? 1 : 0)
        + (edition.number_of_pages ? 1 : 0),
      year: Number(String(edition.publish_date || '').match(/\d{4}/)?.[0]) || 0,
    });
  }
  ranked.sort((a, b) => b.language - a.language || b.title - a.title || b.complete - a.complete
    || b.year - a.year || editionCoverId(a.edition) - editionCoverId(b.edition));
  const best = ranked[0];
  if (!best) return null;
  // A known foreign jacket loses when any printing in the requested language has a scan.
  if (best.language === 0 && ranked.some((item) => item.language === 2)) return ranked.find((item) => item.language === 2).edition;
  return best.edition;
}

/** That printing's cover, at Open Library's large size; '' when it has none. */
export function pickEditionCover(editions = [], language = '', title = '') {
  const edition = bestCoveredEdition(editions, language, title);
  const coverId = edition ? editionCoverId(edition) : null;
  return coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '';
}

/**
 * Edition-level facts a work record does not carry: who printed it, how long it
 * is, its ISBN and language. Open Library keeps these on `/editions`, so the
 * best-covered printing is picked and merged, and its scan becomes the cover.
 */
export async function getWorkEdition(workKey, { language = '', title = '' } = {}) {
  const key = String(workKey || '').replace(/^\/works\//, '');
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
  const best = bestCoveredEdition(editions, language, title)
    || [...editions].sort((a, b) => score(b) - score(a))[0];

  const isbn = best.isbn_13?.[0] || best.isbn_10?.[0] || '';
  const languageKey = String(best.languages?.[0]?.key || '').replace(/^\/languages\//, '');
  return {
    publisher: clean(best.publishers?.[0] || ''),
    pageCount: Number(best.number_of_pages) || null,
    isbn: clean(String(isbn)),
    language: LANGUAGE_CODES[languageKey] || clean(languageKey).slice(0, 2),
    publishDate: normalizeDate(clean(best.publish_date || '')),
    coverUrl: pickEditionCover(editions, language, title),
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
