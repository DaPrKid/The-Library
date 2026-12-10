// Series repair: the series panel is only useful if the books on the shelf know
// which series they belong to. A book is told on add, on an author refresh and on
// a manual Refresh, but a library that predates the panel has none of that — so a
// budgeted worker works through `series_checked = 0` in the background, exactly
// like the cover resolver does.
import { all, get, run } from './db.js';
import { backupState } from './backup.js';
import { getWorkDetails } from './metadata.js';
import { normTitle, wikidataCatalogue } from './sources.js';

const BATCH = Math.max(1, Number(process.env.SERIES_BATCH || 5));
const BUDGET_MS = Number(process.env.SERIES_BUDGET_MS || 60000);
const CHECK_MS = Number(process.env.SERIES_CHECK_MS || 1_800_000);
const START_DELAY_MS = Number(process.env.SERIES_START_DELAY_MS || 90_000);

const workKeyOf = (foreignId = '') => {
  const match = /(OL\d+W)/.exec(String(foreignId || ''));
  return match ? match[1] : '';
};

/**
 * Finds and stores the series this book belongs to. Open Library's work record is
 * asked first; Wikidata fills in the many commercial books where nobody filled
 * the series in upstream. `series_checked` records that the question was
 * answered, so a standalone novel is not asked about on every pass.
 */
export async function resolveSeries(bookId, {
  workDetails = getWorkDetails,
  catalogue = wikidataCatalogue,
} = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) return { changed: false, reason: 'missing' };
  if (book.metadata_locked) return { changed: false, reason: 'locked' };
  if (String(book.series || '').trim()) {
    run('UPDATE books SET series_checked = 1 WHERE id = ?', book.id);
    return { changed: false, reason: 'already known' };
  }
  // Answered before, and the answer was "no series".
  if (Number(book.series_checked) === 1) return { changed: false, reason: 'already checked' };

  let series = '';
  let seriesIndex = '';
  let seriesRef = '';
  let answered = false;

  if (workKeyOf(book.foreign_id)) {
    const details = await workDetails(book.foreign_id).catch(() => null);
    if (details) {
      answered = true;
      series = details.series || '';
      seriesIndex = details.seriesIndex || '';
      seriesRef = details.seriesRef || '';
    }
  }

  const authorName = get('SELECT name FROM authors WHERE id = ?', book.author_id)?.name || '';
  if (!series && authorName) {
    const known = await catalogue(authorName).catch(() => null);
    if (known) {
      answered = true;
      const hit = known.entries?.get(normTitle(book.title));
      if (hit?.series) {
        series = hit.series;
        seriesIndex = hit.seriesIndex || '';
        seriesRef = hit.seriesRef || '';
      }
    }
  }

  // A lookup that failed is not an answer: leave the book queued for a later pass.
  if (!answered) return { changed: false, reason: 'lookup failed' };

  if (series) {
    run('UPDATE books SET series = ?, series_index = ?, series_ref = ?, series_checked = 1 WHERE id = ?',
      series, seriesIndex, seriesRef, book.id);
    return { changed: true, series, seriesIndex, reason: 'updated' };
  }
  run('UPDATE books SET series_checked = 1 WHERE id = ?', book.id);
  return { changed: false, reason: 'no series' };
}

/** Books whose series was never resolved, oldest first. Locked books are skipped. */
export function booksNeedingSeries(limit = BATCH) {
  return all('SELECT id FROM books WHERE series_checked = 0 AND metadata_locked = 0 ORDER BY id LIMIT ?', limit);
}

/**
 * Works through the unresolved books within a time budget. A failed lookup stops
 * the pass, so a flaky network cannot burn the whole budget on the same book.
 */
export async function repairSeries({ limit = BATCH, budgetMs = BUDGET_MS, resolve = resolveSeries } = {}) {
  const started = Date.now();
  const summary = { checked: 0, updated: 0, failed: 0, remaining: 0 };
  const seen = new Set();
  while (Date.now() - started < budgetMs) {
    const rows = booksNeedingSeries(limit).filter((row) => !seen.has(row.id));
    if (!rows.length) break;
    for (const row of rows) {
      seen.add(row.id);
      const result = await resolve(row.id).catch(() => null);
      if (!result || result.reason === 'lookup failed') {
        summary.failed += 1;
        summary.remaining = Number(get('SELECT COUNT(*) AS n FROM books WHERE series_checked = 0 AND metadata_locked = 0')?.n || 0);
        return summary;
      }
      summary.checked += 1;
      if (result.changed) summary.updated += 1;
      if (Date.now() - started >= budgetMs) break;
    }
  }
  summary.remaining = Number(get('SELECT COUNT(*) AS n FROM books WHERE series_checked = 0 AND metadata_locked = 0')?.n || 0);
  return summary;
}

/** Runs shortly after startup and then on a slow tick. */
export function startSeriesWorker() {
  const tick = () => {
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) return;
    repairSeries()
      .then((summary) => { if (summary.updated) console.log(`[series] filled in ${summary.updated}`); })
      .catch((err) => console.error('[series]', err.message));
  };

  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, START_DELAY_MS);
  kickoff.unref?.();
  return timer;
}
