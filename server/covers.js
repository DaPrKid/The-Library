// Covers: Open Library's `covers` array is upload order, so a classic often
// arrives as a photograph of the binding. The cover is the scan on the edition
// the work names (`cover_edition`), or the printing someone pinned. A guessed
// "best" edition is not used. A book with no designated edition keeps whatever
// cover it already has and is not assigned a new one.
import { all, get, run } from './db.js';
import { getWorkDetails, getWorkEdition, searchBooks } from './metadata.js';
import { openLibraryIsbnCover, googleIsbnCover } from './editionlist.js';
import { pickSearchHit } from './repair.js';

const COVER_RULE = 'cover-lookup-v2';

const BATCH = Math.max(1, Number(process.env.COVER_BATCH || 5));
const BUDGET_MS = Number(process.env.COVER_BUDGET_MS || 60000);
const CHECK_MS = Number(process.env.COVER_CHECK_MS || 1_800_000);
const START_DELAY_MS = Number(process.env.COVER_START_DELAY_MS || 60000);

/** A jacket in another language is not used when this shelf asked for a language. */
export function coverForLanguage(coverUrl, language, want = 'en') {
  if (!coverUrl) return '';
  const lang = String(language || '').trim().toLowerCase().slice(0, 2);
  const preferred = String(want || 'en').trim().toLowerCase().slice(0, 2) || 'en';
  if (lang && lang !== preferred) return '';
  return coverUrl;
}

async function searchCover(title, author, seriesBy = '', language = 'en') {
  const wanted = String(title || '').trim();
  if (!wanted) return '';
  const want = language || 'en';
  const hits = await searchBooks(`${wanted} ${author || ''}`.trim()).catch(() => []);
  const hit = pickSearchHit({ title: wanted, author_name: author, series_by: seriesBy }, hits);
  if (hit?.foreignId) {
    const edition = await getWorkEdition(hit.foreignId, { language: want, title: wanted }).catch(() => null);
    const chosen = coverForLanguage(edition?.coverUrl, edition?.language, want);
    if (chosen) return chosen;
  }
  try {
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`intitle:${wanted}${author ? ` inauthor:${author}` : ''}`)}&langRestrict=${encodeURIComponent(want)}&maxResults=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Shelfarr/1.0' } });
    if (!res.ok) return '';
    const data = await res.json();
    const info = data.items?.[0]?.volumeInfo;
    const bookLanguage = String(info?.language || '').toLowerCase().slice(0, 2);
    const thumb = info?.imageLinks?.thumbnail || '';
    return coverForLanguage(String(thumb).replace(/^http:/, 'https:'), bookLanguage, want);
  } catch {
    return '';
  }
}

const workKeyOf = (foreignId = '') => {
  const match = /(OL\d+W)/.exec(String(foreignId || ''));
  return match ? `/works/${match[1]}` : '';
};

/**
 * Which URL the book should show. A hand-chosen cover stays. A pinned printing
 * wins next. Otherwise the work's designated edition replaces an older
 * upload-order scan. With neither, the current URL is left as it is.
 */
export function coverChoice({ byHand = false, pinnedCover = '', designatedCover = '', current = '' } = {}) {
  if (byHand) return current || '';
  if (pinnedCover) return pinnedCover;
  if (designatedCover) return designatedCover;
  return current || '';
}

/**
 * Picks and stores the cover this book should show. A book edited by hand is
 * never touched. `cover_checked` records that the question was answered, so a
 * work with no designated edition is not asked about on every pass.
 */
export async function resolveCover(bookId, { workDetails = getWorkDetails, findCover = searchCover } = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) return { changed: false, reason: 'missing' };
  if (book.metadata_locked) return { changed: false, reason: 'locked' };
  if (book.cover_checked === 2) return { changed: false, reason: 'by hand' };

  const authorName = get('SELECT name FROM authors WHERE id = ?', book.author_id)?.name || '';
  const previous = book.cover_url || '';
  const isbnCover = async () => {
    if (!book.isbn) return '';
    return (await openLibraryIsbnCover(book.isbn)) || (await googleIsbnCover(book.isbn)) || '';
  };

  // A file matched by hand has no Open Library work. ISBN, then a title search.
  // A cover already stored is left in place; a failed lookup must not clear it.
  if (!workKeyOf(book.foreign_id)) {
    if (previous) {
      run('UPDATE books SET cover_checked = 1 WHERE id = ?', book.id);
      return { changed: false, coverUrl: previous, previous, reason: 'kept' };
    }
    const coverUrl = (await isbnCover()) || (await findCover(book.title, authorName, book.series_by, book.language || 'en')) || '';
    if (coverUrl) {
      run('UPDATE books SET cover_url = ?, cover_checked = 1 WHERE id = ?', coverUrl, book.id);
      return { changed: coverUrl !== previous, coverUrl, previous, reason: 'updated' };
    }
    run('UPDATE books SET cover_checked = 1 WHERE id = ?', book.id);
    return { changed: false, reason: 'no work' };
  }

  const pinned = book.edition_key
    ? (get('SELECT cover_url FROM book_editions WHERE book_id = ? AND source_key = ?', book.id, book.edition_key)?.cover_url || '')
    : '';
  const details = pinned ? null : await workDetails(book.foreign_id).catch(() => null);
  if (!pinned && !details) return { changed: false, reason: 'lookup failed' };

  // Edition scan, then ISBN, then a title search, then the work's own image.
  // An image the book already has is kept when the edition has nothing better.
  let coverUrl = coverChoice({
    pinnedCover: pinned,
    designatedCover: details?.coverUrl || '',
    current: previous,
  });
  if (!coverUrl) {
    coverUrl = (await isbnCover())
      || (await findCover(book.title, authorName, book.series_by, book.language || 'en'))
      || coverForLanguage(details?.workCoverUrl, '', book.language || 'en')
      || '';
  }
  const changed = !!coverUrl && coverUrl !== previous;
  if (coverUrl) run('UPDATE books SET cover_url = ?, cover_checked = 1 WHERE id = ?', coverUrl, book.id);
  else run('UPDATE books SET cover_checked = 1 WHERE id = ?', book.id);
  return { changed, coverUrl: coverUrl || previous, previous, reason: changed ? 'updated' : 'kept' };
}

/**
 * Once per database, ask again for covers that were chosen automatically under
 * the old upload-order rule. Hand-picked and locked covers stay. Rows are not
 * deleted.
 */
export function requeueDesignatedCovers() {
  const current = get('SELECT value FROM settings WHERE key = ?', 'cover_rule')?.value;
  if (current === COVER_RULE) return 0;
  const result = run(`UPDATE books SET cover_checked = 0
    WHERE metadata_locked = 0 AND cover_checked <> 2 AND (cover_url IS NULL OR cover_url = '')`);
  run(`INSERT INTO settings(key, value) VALUES('cover_rule', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`, COVER_RULE);
  return result.changes || 0;
}

/** Books whose cover was never resolved from a printing, oldest first. */
export function booksNeedingCover(limit = BATCH) {
  return all('SELECT id FROM books WHERE cover_checked = 0 AND metadata_locked = 0 ORDER BY id LIMIT ?', limit);
}

/**
 * Works through the unresolved covers. A lookup that fails stops the pass, so a
 * flaky network cannot burn the whole budget on the same book.
 */
export async function repairCovers({ limit = BATCH, budgetMs = BUDGET_MS, resolve = resolveCover } = {}) {
  const started = Date.now();
  const summary = { checked: 0, updated: 0, failed: 0, remaining: 0 };
  const seen = new Set();
  while (Date.now() - started < budgetMs) {
    const rows = booksNeedingCover(limit).filter((row) => !seen.has(row.id));
    if (!rows.length) break;
    for (const row of rows) {
      seen.add(row.id);
      const result = await resolve(row.id).catch(() => null);
      if (!result || result.reason === 'lookup failed') {
        summary.failed += 1;
        summary.remaining = Number(get('SELECT COUNT(*) AS n FROM books WHERE cover_checked = 0 AND metadata_locked = 0')?.n || 0);
        return summary;
      }
      summary.checked += 1;
      if (result.changed) summary.updated += 1;
      if (Date.now() - started >= budgetMs) break;
    }
  }
  summary.remaining = Number(get('SELECT COUNT(*) AS n FROM books WHERE cover_checked = 0 AND metadata_locked = 0')?.n || 0);
  return summary;
}

/**
 * Runs shortly after startup and then on a slow tick, so a library that predates
 * the printing-aware rule fixes its own covers, and a book added while the
 * server runs still ends up with a jacket nobody asked for by hand.
 */
export function startCoverWorker() {
  requeueDesignatedCovers();
  const tick = () => repairCovers()
    .then((summary) => { if (summary.updated) console.log(`[covers] updated ${summary.updated}`); })
    .catch((err) => console.error('[covers]', err.message));

  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, START_DELAY_MS);
  kickoff.unref?.();
  return timer;
}
