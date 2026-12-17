// A series panel is only useful when it lists every volume, not just the ones
// that already reached the library. Wikidata and Open Library know a book's
// series one book at a time; this module asks for the whole series at once and
// merges two sources, because each one misses volumes the other has:
//   * Google Books numbers the commercial volumes ("#3: The Wide Window"), so
//     it gives the order and the exact set. Paging is needed: one page of the
//     results holds only a few of the volumes.
//   * Open Library files works under the series too, and supplies the work key
//     and first year that an imported book needs.
import { googleBooksApiKey, normTitle } from './sources.js';

const UA = 'Shelfarr/1.3 (+https://github.com/DaPrKid/The-Library)';
const TIMEOUT = Number(process.env.SOURCE_TIMEOUT || 15000);
const GOOGLE_BOOKS = 'https://www.googleapis.com/books/v1/volumes';
const OPEN_LIBRARY = 'https://openlibrary.org/search.json';
const GOOGLE_PAGES = 5;

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Companions, not volumes: box sets, calendars, journals and special editions.
const NOT_A_VOLUME = /\b((?:box(?:ed)?|books?) set|set of|collection|omnibus|compendium|pack|calendar|journal|notebook|postcards?|posters?|puzzles?|behind the scenes|blank book|complete|tie-?in|audiobook|audio (?:cd|edition)|cd|e-?book|kindle|hardcover|paperback|library binding|shrink wrapped|(?:special|deluxe|collector'?s|anniversary|illustrated|revised|expanded|definitive|ultimate|limited) edition)\b/i;
const BOOK_RANGE = /\b(?:books?|vol(?:ume)?\.?)\s*#?\s*\d+\s*[-–]\s*\d+\b/i;

/** False for box sets, omnibuses, special editions and other non-volume rows. */
export const isSeriesVolume = (title = '') => {
  const name = clean(title);
  return !!name && !NOT_A_VOLUME.test(name) && !BOOK_RANGE.test(name);
};

async function getJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Reads a printed title into a plain title and a position.
 * "A Series of Unfortunate Events #3: The Wide Window" → "The Wide Window", 3
 * "The Bad Beginning (A Series of Unfortunate Events)" → "The Bad Beginning", —
 */
export function splitSeriesTitle(raw, seriesName) {
  const series = clean(seriesName);
  let title = clean(raw);
  let index = '';
  if (!title) return { title: '', index };

  const numbered = new RegExp(`(?:^|\\b)${escapeRe(series)}\\s*#\\s*(\\d+(?:\\.\\d+)?)`, 'i');
  const named = title.match(numbered);
  if (named) {
    index = named[1];
    title = title.slice(named.index + named[0].length);
  } else {
    const hash = title.match(/#\s*(\d+(?:\.\d+)?)/);
    if (hash) {
      index = hash[1];
      title = title.slice(0, hash.index) + title.slice(hash.index + hash[0].length);
    }
  }

  if (series) {
    title = title.replace(new RegExp(`\\s*\\(\\s*${escapeRe(series)}\\s*\\)\\s*`, 'i'), ' ');
  }
  if (!index) {
    const book = title.match(/\bbook\s+(\d+)\b/i);
    if (book) index = book[1];
  }
  // "The Bad Beginning [Netflix Tie-In Edition]", "The Austere Academy CD".
  title = title
    .replace(/\s*\[[^\]]*\]\s*$/, ' ')
    .replace(/\s*[(,]\s*[^)]*tie-?in[^)]*\)?\s*$/i, ' ')
    .replace(/\s*[(,]?\s*(audio\s*)?cd\s*\)?\s*$/i, ' ')
    .replace(/\s{2,}/g, ' ');
  title = clean(title.replace(/^[:\-–—]\s*/, ''));
  // Google Books prints "#1: the Bad Beginning" in lower case.
  if (/^[a-z]/.test(title) && /[A-Z]/.test(title.slice(1))) {
    title = title.charAt(0).toUpperCase() + title.slice(1);
  }
  return { title, index };
}

/** Every work Open Library files under this series. */
export async function openLibrarySeries(seriesName) {
  const name = clean(seriesName);
  if (!name) return [];
  const url = `${OPEN_LIBRARY}?q=${encodeURIComponent(`series:"${name}"`)}&fields=key,title,first_publish_year,author_name&limit=100`;
  const data = await getJson(url).catch(() => null);
  return (data?.docs || [])
    .filter((doc) => clean(doc.title))
    .map((doc) => {
      const { title, index } = splitSeriesTitle(doc.title, name);
      return { title, index, year: doc.first_publish_year || null, workKey: String(doc.key || '') };
    })
    .filter((work) => work.title);
}

/**
 * The numbered commercial volumes. The API returns 40 items per page and the
 * series is spread over several pages, so it pages until it has enough.
 */
export async function googleBooksSeries(seriesName) {
  const name = clean(seriesName);
  const key = googleBooksApiKey();
  if (!name || !key) return [];
  const found = new Map();
  for (let page = 0; page < GOOGLE_PAGES; page += 1) {
    const url = `${GOOGLE_BOOKS}?q=${encodeURIComponent(`"${name}"`)}&maxResults=40&startIndex=${page * 40}&key=${encodeURIComponent(key)}`;
    const data = await getJson(url).catch(() => null);
    const items = data?.items || [];
    if (!items.length) break;
    for (const item of items) {
      const info = item?.volumeInfo || {};
      const raw = [info.title, info.subtitle].filter(Boolean).join(': ');
      if (!raw) continue;
      const { title, index } = splitSeriesTitle(raw, name);
      if (!title || !index) continue;
      const position = String(Number.parseFloat(index));
      // Two editions of one volume: keep the shorter, cleaner title.
      const kept = found.get(position);
      if (!kept || title.length < kept.title.length) found.set(position, { title, index: position, year: null, workKey: '' });
    }
  }
  return [...found.values()];
}

/**
 * Both sources, merged. Google Books gives the ordered set of volumes, Open
 * Library gives each one a work key and a first year.
 */
export async function fetchSeriesWorks(seriesName, authorName = '') {
  const [openLibrary, google] = await Promise.all([
    openLibrarySeries(seriesName).catch(() => []),
    googleBooksSeries(seriesName).catch(() => []),
  ]);

  const usable = (work) => isSeriesVolume(work.title);
  const openByTitle = new Map();
  for (const work of openLibrary) {
    const key = normTitle(work.title);
    if (key && usable(work)) openByTitle.set(key, work);
  }

  const number = (value) => {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? n : 9999;
  };

  const volumes = google.filter((work) => work.index && usable(work));
  if (volumes.length >= 2) {
    return volumes.map((work) => {
      const match = openByTitle.get(normTitle(work.title));
      return {
        title: work.title,
        index: work.index,
        year: match?.year || null,
        workKey: match?.workKey || '',
      };
    }).sort((a, b) => number(a.index) - number(b.index));
  }

  // No numbered source answered, so the works filed under the series are used.
  const merged = new Map();
  for (const work of openByTitle.values()) {
    merged.set(normTitle(work.title), { ...work });
  }
  return [...merged.values()].sort((a, b) => number(a.index) - number(b.index)
    || Number(a.year || 9999) - Number(b.year || 9999)
    || a.title.localeCompare(b.title));
}
