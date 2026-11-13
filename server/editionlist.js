// A short list of printings for the add dialog. The person picks one, and that
// printing's publisher, year, pages, language, ISBN and cover become the book.
const OPEN_LIBRARY = process.env.OPEN_LIBRARY_URL || 'https://openlibrary.org';
const COVERS = 'https://covers.openlibrary.org';
const GOOGLE_BOOKS = 'https://www.googleapis.com/books/v1/volumes';

const LANGUAGES = { eng: 'en', en: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es' };

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Shelfarr/1.0' } });
  if (!res.ok) throw new Error(`Open Library responded ${res.status}`);
  return res.json();
}

const yearOf = (value) => (String(value || '').match(/\d{4}/) || [])[0] || '';

export function summariseEdition(edition = {}) {
  const coverId = Array.isArray(edition.covers) ? edition.covers.find((id) => Number(id) > 0) : null;
  const langKey = String(edition.languages?.[0]?.key || '').replace(/^\/languages\//, '');
  const isbn = edition.isbn_13?.[0] || edition.isbn_10?.[0] || '';
  return {
    sourceKey: String(edition.key || '').replace(/^\/books\//, ''),
    title: edition.title || '',
    publisher: edition.publishers?.[0] || '',
    year: yearOf(edition.publish_date),
    publishDate: edition.publish_date || '',
    pages: Number(edition.number_of_pages) || null,
    language: LANGUAGES[langKey] || langKey.slice(0, 2),
    isbn: String(isbn),
    coverUrl: coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '',
    // edition = this printing's own scan. isbn and work are filled in later.
    coverSource: coverId ? 'edition' : '',
    format: edition.physical_format || '',
    narrator: edition.contributors?.find?.((person) => /narrat/i.test(person.role || ''))?.name || '',
    duration: '',
  };
}

const AUDIO = /audio|audiobook|mp3|m4b|spoken|cd\b|cassette/i;

/** English (or the requested language) and the chosen shelf come first, then
 * the printing with the most useful fields. A blank language is a guess and
 * sorts behind a known match, ahead of a known other language. */
export function rankEditions(editions = [], { language = 'en', mediaType = 'ebook' } = {}) {
  const want = String(language || 'en').toLowerCase();
  const audioWanted = mediaType === 'audiobook';
  const score = (edition) => {
    const lang = String(edition.language || '').toLowerCase();
    const languageRank = !lang ? 1 : (lang === want ? 2 : 0);
    const isAudio = AUDIO.test(`${edition.format || ''} ${edition.title || ''}`);
    const formatRank = audioWanted ? (isAudio ? 2 : 0) : (isAudio ? 0 : 1);
    const coverRank = edition.coverSource === 'edition' || edition.coverSource === 'isbn' ? 2
      : edition.coverSource === 'work' ? 1
      : (edition.coverUrl ? 1 : 0);
    const complete = (edition.isbn ? 2 : 0) + (edition.publisher ? 1 : 0)
      + (edition.pages ? 1 : 0) + (edition.year ? 1 : 0);
    // Language, then format, then a real cover, then how complete the record is.
    return languageRank * 1000 + formatRank * 100 + coverRank * 10 + complete;
  };
  return [...editions].sort((a, b) => score(b) - score(a) || String(a.title).localeCompare(String(b.title)));
}

/** The printing to select. A foreign language is never the default when a
 * language was requested, even if it is the only row. */
export function pickEdition(editions = [], options = {}) {
  const want = String(options.language || 'en').toLowerCase();
  const ranked = rankEditions(editions, { ...options, language: want });
  if (options.language === 'all') return ranked[0] || null;
  return ranked.find((edition) => !edition.language || String(edition.language).toLowerCase() === want) || null;
}

const cleanIsbn = (isbn) => String(isbn || '').replace(/[^0-9Xx]/g, '');

/** Open Library's ISBN cover, only when a real image is there. */
export async function openLibraryIsbnCover(isbn) {
  const clean = cleanIsbn(isbn);
  if (clean.length < 10) return '';
  const url = `${COVERS}/b/isbn/${clean}-L.jpg?default=false`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Shelfarr/1.0' } });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.startsWith('image/')) return '';
    const length = Number(res.headers.get('content-length') || 0);
    if (length && length < 1000) return '';
    return `${COVERS}/b/isbn/${clean}-L.jpg`;
  } catch {
    return '';
  }
}

/** Google Books thumbnail for the same ISBN. */
export async function googleIsbnCover(isbn) {
  const clean = cleanIsbn(isbn);
  if (clean.length < 10) return '';
  try {
    const res = await fetch(`${GOOGLE_BOOKS}?q=isbn:${clean}&maxResults=1`, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Shelfarr/1.0' },
    });
    if (!res.ok) return '';
    const data = await res.json();
    const links = data.items?.[0]?.volumeInfo?.imageLinks || {};
    const thumb = links.thumbnail || links.smallThumbnail || '';
    return String(thumb).replace(/^http:/, 'https:').replace('&edge=curl', '');
  } catch {
    return '';
  }
}

async function lookupIsbnCover(isbn) {
  return (await openLibraryIsbnCover(isbn)) || (await googleIsbnCover(isbn));
}

/**
 * A printing with no scan of its own tries the ISBN image, then the work's
 * cover. `coverSource` says which one landed so the dialog can label a work cover.
 */
export async function fillEditionCover(edition, { workCover = '', lookupIsbn = lookupIsbnCover } = {}) {
  if (edition.coverUrl && edition.coverSource !== 'work') {
    return { ...edition, coverSource: edition.coverSource || 'edition' };
  }
  if (edition.isbn) {
    const found = await lookupIsbn(edition.isbn);
    if (found) return { ...edition, coverUrl: found, coverSource: 'isbn' };
  }
  if (workCover) return { ...edition, coverUrl: workCover, coverSource: 'work' };
  return { ...edition, coverUrl: '', coverSource: '' };
}

async function workCoverUrl(work) {
  const designated = String(work?.cover_edition?.key || '').replace(/^\//, '');
  if (designated.startsWith('books/')) {
    const edition = await fetchJson(`${OPEN_LIBRARY}/${designated}.json`).catch(() => null);
    const coverId = Array.isArray(edition?.covers) ? edition.covers.find((id) => Number(id) > 0) : null;
    if (coverId) return `${COVERS}/b/id/${coverId}-L.jpg`;
  }
  const coverId = Array.isArray(work?.covers) ? work.covers.find((id) => Number(id) > 0) : null;
  return coverId ? `${COVERS}/b/id/${coverId}-L.jpg` : '';
}

export async function listWorkEditions(workKey) {
  const key = String(workKey || '').replace(/^\/works\//, '');
  if (!key || key.startsWith('local-')) return [];
  const [data, work] = await Promise.all([
    fetchJson(`${OPEN_LIBRARY}/works/${key}/editions.json?limit=30`).catch(() => null),
    fetchJson(`${OPEN_LIBRARY}/works/${key}.json`).catch(() => null),
  ]);
  const entries = data?.entries || [];
  const workCover = await workCoverUrl(work);
  const summarised = entries.map(summariseEdition).filter((edition) => edition.sourceKey);
  const filled = new Array(summarised.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(6, summarised.length) }, async () => {
    while (next < summarised.length) {
      const index = next;
      next += 1;
      filled[index] = await fillEditionCover(summarised[index], { workCover });
    }
  });
  await Promise.all(workers);
  return filled;
}
