// Open Library series records list every volume, which a single work record
// does not. Wikidata fills series Open Library has no record for, including
// books published under a pen name, and supplies a date when the volume
// number is missing.
import { all, get, run, now } from './db.js';
import { getWorkDetails, searchBooks } from './metadata.js';
import { normTitle, wikidataPenNames, wikidataSeriesRoster } from './sources.js';
import { dedupeBooks, penNameByline, pickGapVolume, withHitYears } from './seriesroster.js';

const OPEN_LIBRARY = 'https://openlibrary.org';
const done = new Set();

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Shelfarr/1.0 (series; +https://github.com/DaPrKid/The-Library)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Series lookup failed (${res.status})`);
  return res.json();
}

function sortTitle(title) {
  return String(title || '').toLowerCase().replace(/^(the|a|an)\s+/, '');
}

/** One catalogue row per work. An existing file-backed row keeps its title. */
export function upsertSeriesMember(authorId, member) {
  const rows = all('SELECT id, title, foreign_id, series, series_index, series_by, series_ref, cover_url FROM books WHERE author_id = ?', authorId);
  const titleKey = normTitle(member.title);
  const existing = rows.find((book) => book.foreign_id === member.foreignId || (titleKey && normTitle(book.title) === titleKey));
  if (existing) {
    run(`UPDATE books SET
        series = CASE WHEN series IS NULL OR series = '' THEN ? ELSE series END,
        series_index = CASE WHEN series_index IS NULL OR series_index = '' THEN ? ELSE series_index END,
        series_ref = CASE WHEN ? != '' AND (series_ref IS NULL OR series_ref = '' OR series_ref NOT LIKE 'OL%L') THEN ? ELSE series_ref END,
        series_by = CASE WHEN series_by IS NULL OR series_by = '' THEN ? ELSE series_by END,
        cover_url = CASE WHEN cover_url IS NULL OR cover_url = '' THEN ? ELSE cover_url END,
        overview = CASE WHEN overview IS NULL OR overview = '' THEN ? ELSE overview END,
        release_date = COALESCE(release_date, ?)
      WHERE id = ?`,
    member.series || '', member.seriesIndex || '', member.seriesRef || '', member.seriesRef || '', member.seriesBy || '',
    member.coverUrl || '', member.overview || '', member.releaseDate || null, existing.id);
    return false;
  }
  run(`INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at,
      series, series_index, series_ref, series_by, cover_url, overview, release_date, series_checked)
    VALUES(?,?,?,?,0,'wanted',?,?,?,?,?,?,?,?,1)`,
  authorId, member.foreignId, member.title, sortTitle(member.title), now(),
  member.series || '', member.seriesIndex || '', member.seriesRef || '', member.seriesBy || '',
  member.coverUrl || '', member.overview || '', member.releaseDate || null);
  return true;
}

async function expandSeriesRef(authorId, seriesRef, seriesName) {
  const seeds = await fetchJson(`${OPEN_LIBRARY}/series/${encodeURIComponent(seriesRef)}/seeds.json?limit=40`).catch(() => null);
  const entries = (seeds?.entries || []).filter((entry) => entry?.type === 'work').slice(0, 40);
  let added = 0;
  for (const entry of entries) {
    const foreignId = String(entry.url || '').replace(/^\/works\//, '');
    if (!/^OL\d+W$/.test(foreignId)) continue;
    const details = await getWorkDetails(foreignId).catch(() => null);
    if (!details?.title) continue;
    const created = upsertSeriesMember(authorId, {
      foreignId,
      title: details.title,
      series: details.series || seriesName || '',
      seriesIndex: details.seriesIndex || '',
      seriesRef: details.seriesRef || seriesRef,
      coverUrl: details.coverUrl || details.workCoverUrl || '',
      overview: details.overview || '',
      releaseDate: details.releaseDate || null,
    });
    if (created) added += 1;
  }
  return added;
}

/** Grow every series this author already has a pointer to. */
export async function expandOpenLibrarySeries(authorId) {
  const books = all('SELECT id, foreign_id, series, series_ref FROM books WHERE author_id = ?', authorId);
  const refs = new Map();
  for (const book of books) {
    if (/^OL\d+L$/.test(String(book.series_ref || ''))) refs.set(book.series_ref, book.series || '');
  }
  const pending = books
    .filter((book) => /^OL\d+W$/.test(String(book.foreign_id || '')) && !/^OL\d+L$/.test(String(book.series_ref || '')))
    .sort((a, b) => (b.series ? 1 : 0) - (a.series ? 1 : 0))
    .slice(0, 12);
  for (const book of pending) {
    const details = await getWorkDetails(book.foreign_id).catch(() => null);
    if (details?.seriesRef) refs.set(details.seriesRef, details.series || book.series || '');
    if (details?.series && !book.series) {
      upsertSeriesMember(authorId, {
        foreignId: book.foreign_id,
        title: details.title || book.title,
        series: details.series,
        seriesIndex: details.seriesIndex || '',
        seriesRef: details.seriesRef || '',
        coverUrl: details.coverUrl || details.workCoverUrl || '',
        overview: details.overview || '',
        releaseDate: details.releaseDate || null,
      });
    }
  }
  let added = 0;
  for (const [ref, name] of [...refs.entries()].slice(0, 8)) {
    added += await expandSeriesRef(authorId, ref, name);
  }
  return added;
}

function applyRoster(authorId, roster) {
  let added = 0;
  for (const member of roster) {
    const created = upsertSeriesMember(authorId, {
      foreignId: member.foreignId,
      title: member.title,
      series: member.series,
      seriesIndex: member.seriesIndex || '',
      seriesBy: member.seriesBy || '',
      releaseDate: member.releaseDate || null,
    });
    if (created) added += 1;
  }
  return added;
}

/** A series with no volume numbers is ordered by publication date. */
export function assignDateOrder(authorId) {
  const books = all(`SELECT id, series, series_index, release_date, title FROM books
    WHERE author_id = ? AND series IS NOT NULL AND series != ''`, authorId);
  const groups = new Map();
  for (const book of books) {
    const list = groups.get(book.series) || [];
    list.push(book);
    groups.set(book.series, list);
  }
  let updated = 0;
  for (const list of groups.values()) {
    if (list.some((book) => /^\d+(?:\.\d+)?$/.test(String(book.series_index || '').trim()))) continue;
    const dated = list.filter((book) => book.release_date);
    if (dated.length < 2) continue;
    const sorted = [...list].sort((a, b) => String(a.release_date || '9999').localeCompare(String(b.release_date || '9999'))
      || String(a.title).localeCompare(String(b.title)));
    sorted.forEach((book, index) => {
      run('UPDATE books SET series_index = ? WHERE id = ?', String(index + 1), book.id);
      updated += 1;
    });
  }
  return updated;
}

/** Put a catalogue volume into a numbered hole when its year falls between the neighbours. */
export async function fillIndexGaps(authorId) {
  const author = get('SELECT name FROM authors WHERE id = ?', authorId);
  if (!author) return 0;
  const books = all(`SELECT title, series, series_index, series_by, release_date FROM books
    WHERE author_id = ? AND series IS NOT NULL AND series != ''`, authorId);
  const groups = new Map();
  for (const book of books) {
    const list = groups.get(book.series) || [];
    list.push(book);
    groups.set(book.series, list);
  }
  let added = 0;
  for (const [series, list] of groups) {
    const indexes = list
      .map((book) => Number.parseInt(String(book.series_index || ''), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (indexes.length < 2) continue;
    const gaps = [];
    for (let n = Math.min(...indexes); n <= Math.max(...indexes); n += 1) {
      if (!indexes.includes(n)) gaps.push(n);
    }
    if (!gaps.length) continue;
    const byline = list.find((book) => book.series_by)?.series_by || '';
    const hits = [];
    for (const query of [byline, `${series} ${byline || author.name}`]) {
      if (!query) continue;
      hits.push(...await searchBooks(query, { limit: 40 }).catch(() => []));
    }
    const working = withHitYears(list, hits);
    for (const gap of gaps) {
      const pick = pickGapVolume(working, hits, gap);
      if (!pick?.title) continue;
      const created = upsertSeriesMember(authorId, {
        foreignId: pick.foreignId || `gap-${normTitle(series)}-${gap}`,
        title: pick.title,
        series,
        seriesIndex: pick.seriesIndex,
        seriesBy: byline,
        coverUrl: pick.coverUrl || '',
        releaseDate: pick.releaseDate || null,
      });
      working.push({ title: pick.title, series_index: pick.seriesIndex, release_date: pick.releaseDate, series_by: byline });
      if (created) added += 1;
    }
  }
  return added;
}

/** A series published under a pseudonym is labeled with that name. */
async function labelPenNameSeries(authorId, authorName) {
  const pens = await wikidataPenNames(authorName);
  if (!pens.length) return 0;
  const series = all(`SELECT DISTINCT series FROM books WHERE author_id = ? AND series != '' AND (series_by IS NULL OR series_by = '')`, authorId);
  let labeled = 0;
  for (const row of series) {
    const samples = all('SELECT title FROM books WHERE author_id = ? AND series = ?', authorId, row.series);
    let byline = '';
    for (const sample of samples) {
      if (byline) break;
      for (const pen of pens) {
        const hits = await searchBooks(`${sample.title} ${pen}`).catch(() => []);
        byline = penNameByline(hits, pens, sample.title);
        if (byline) break;
      }
    }
    if (!byline) continue;
    run(`UPDATE books SET series_by = ? WHERE author_id = ? AND series = ? AND (series_by IS NULL OR series_by = '')`,
      byline, authorId, row.series);
    labeled += 1;
  }
  return labeled;
}

export function collapseAuthorDuplicates(authorId) {
  const books = all('SELECT b.*, (SELECT COUNT(*) FROM book_files f WHERE f.book_id = b.id) AS files FROM books b WHERE author_id = ?', authorId);
  const kept = dedupeBooks(books.map((book) => ({ ...book, hasFile: book.files > 0 })));
  const keepIds = new Set(kept.map((book) => book.id));
  let removed = 0;
  for (const book of books) {
    if (keepIds.has(book.id) || book.files > 0) continue;
    run('DELETE FROM books WHERE id = ?', book.id);
    removed += 1;
  }
  return removed;
}

/**
 * Fill the author's series from Open Library series records and Wikidata.
 * A book page calls this once; an author refresh passes force so it runs again.
 */
export async function ensureAuthorSeries(authorId, { force = false } = {}) {
  const key = Number(authorId);
  if (!force && done.has(key)) return { cached: true, added: 0, fromWikidata: 0 };
  const author = get('SELECT name FROM authors WHERE id = ?', key);
  if (!author) return { added: 0, fromWikidata: 0 };
  const expanded = await expandOpenLibrarySeries(key).catch(() => 0);
  let fromWikidata = 0;
  try {
    const roster = await wikidataSeriesRoster(author.name);
    fromWikidata = applyRoster(key, roster);
    done.add(key);
  } catch {
    /* The next refresh tries Wikidata again. Open Library membership still stands. */
  }
  collapseAuthorDuplicates(key);
  assignDateOrder(key);
  await fillIndexGaps(key).catch(() => 0);
  await labelPenNameSeries(key, author.name).catch(() => {});
  return { expanded, added: expanded + fromWikidata, fromWikidata };
}
