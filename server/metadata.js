// Metadata lookups backed by the Open Library API (no key required).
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

export async function searchBooks(query) {
  const url = `${OPEN_LIBRARY}/search.json?q=${encodeURIComponent(query)}&limit=15&fields=key,title,author_name,author_key,first_publish_year,cover_i,subject,edition_count`;
  const data = await fetchJson(url);
  return (data.docs || []).map((d) => ({
    foreignId: (d.key || '').replace(/^\/works\//, ''),
    title: clean(d.title),
    authorKey: d.author_key?.[0] || '',
    authorName: clean(d.author_name?.[0] || ''),      releaseDate: d.first_publish_year ? `${d.first_publish_year}-01-01` : null,
    coverUrl: d.cover_i ? `${COVERS}/b/id/${d.cover_i}-L.jpg` : '',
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

const LANGUAGE_CODES = {
  eng: 'en', en: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', ita: 'it',
  por: 'pt', rus: 'ru', dut: 'nl', nld: 'nl', jpn: 'ja', chi: 'zh', zho: 'zh', lat: 'la',
  swe: 'sv', nor: 'no', dan: 'da', pol: 'pl', cze: 'cs', ces: 'cs', gre: 'el', ell: 'el',
};

/**
 * Edition-level facts a work record does not carry: who printed it, how long it
 * is, its ISBN and language. Open Library keeps these on `/editions`, so the
 * best-covered printing is picked and merged.
 */
export async function getWorkEdition(workKey) {
  const key = String(workKey || '').replace(/^\/works\//, '');
  if (!key || /^local-/.test(key)) return null;
  const data = await fetchJson(`${OPEN_LIBRARY}/works/${key}/editions.json?limit=25`).catch(() => null);
  const editions = data?.entries || [];
  if (!editions.length) return null;

  const score = (edition) =>
    (edition.publishers?.length ? 2 : 0)
    + (edition.number_of_pages ? 2 : 0)
    + ((edition.isbn_13?.length || edition.isbn_10?.length) ? 2 : 0)
    + (edition.languages?.length ? 1 : 0)
    + (edition.publish_date ? 1 : 0);
  const best = [...editions].sort((a, b) => score(b) - score(a))[0];

  const isbn = best.isbn_13?.[0] || best.isbn_10?.[0] || '';
  const languageKey = String(best.languages?.[0]?.key || '').replace(/^\/languages\//, '');
  return {
    publisher: clean(best.publishers?.[0] || ''),
    pageCount: Number(best.number_of_pages) || null,
    isbn: clean(String(isbn)),
    language: LANGUAGE_CODES[languageKey] || clean(languageKey).slice(0, 2),
    publishDate: normalizeDate(clean(best.publish_date || '')),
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
