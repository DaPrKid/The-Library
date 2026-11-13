// A short list of printings for the add dialog. The person picks one, and that
// printing's publisher, year, pages, language, ISBN and cover become the book.
const OPEN_LIBRARY = process.env.OPEN_LIBRARY_URL || 'https://openlibrary.org';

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
    coverUrl: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : '',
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
    const complete = (edition.isbn ? 2 : 0) + (edition.publisher ? 1 : 0)
      + (edition.pages ? 1 : 0) + (edition.coverUrl ? 1 : 0) + (edition.year ? 1 : 0);
    return languageRank * 100 + formatRank * 10 + complete;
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

export async function listWorkEditions(workKey) {
  const key = String(workKey || '').replace(/^\/works\//, '');
  if (!key || key.startsWith('local-')) return [];
  const data = await fetchJson(`${OPEN_LIBRARY}/works/${key}/editions.json?limit=30`).catch(() => null);
  const entries = data?.entries || [];
  return entries.map(summariseEdition).filter((edition) => edition.sourceKey);
}
