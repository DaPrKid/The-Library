// Series repair: the series panel is only useful if the books on the shelf know
// which series they belong to. A book is told on add, on an author refresh and on
// a manual Refresh, but a library that predates the panel has none of that — so a
// budgeted worker works through `series_checked = 0` in the background, exactly
// like the cover resolver does.
import { all, get, run, now, logEvent } from './db.js';
import { backupState } from './backup.js';
import { getWorkDetails, seriesFromEditions } from './metadata.js';
import { normTitle, wikidataCatalogue } from './sources.js';
import { enrichSeries } from './authorrefresh.js';
import { fetchSeriesWorks } from './seriescatalogue.js';
import { queueMetadata } from './metafill.js';

const BATCH = Math.max(1, Number(process.env.SERIES_BATCH || 5));
const BUDGET_MS = Number(process.env.SERIES_BUDGET_MS || 60000);
// A book whose series is still unknown is asked about again after this long, so
// a new record upstream is found without the library staying frozen.
const REVISIT_DAYS = Math.max(1, Number(process.env.SERIES_REVISIT_DAYS || 30));
const revisitCutoff = () => new Date(Date.now() - REVISIT_DAYS * 86_400_000).toISOString();
const CHECK_MS = Number(process.env.SERIES_CHECK_MS || 1_800_000);
const START_DELAY_MS = Number(process.env.SERIES_START_DELAY_MS || 90_000);

const workKeyOf = (foreignId = '') => {
  const value = String(foreignId || '');
  if (value.startsWith('hc-')) return value;
  const match = /(OL\d+W)/.exec(value);
  return match ? match[1] : '';
};

/**
 * Finds and stores the series this book belongs to. The work record (Hardcover
 * or Open Library) is asked first; Wikidata fills in the many commercial books
 * where nobody filled the series in upstream. `series_checked` records that the
 * question was answered, so a standalone novel is not asked about on every pass.
 */
export async function resolveSeries(bookId, {
  workDetails = getWorkDetails,
  catalogue = wikidataCatalogue,
  printingSeries = seriesFromEditions,
} = {}) {
  const book = get('SELECT * FROM books WHERE id = ?', Number(bookId));
  if (!book) return { changed: false, reason: 'missing' };
  if (book.metadata_locked) return { changed: false, reason: 'locked' };
  if (String(book.series || '').trim()) {
    run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE id = ?', now(), book.id);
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
    // The work record often has no series while its printings name one.
    if (!series) {
      const printing = await printingSeries(book.foreign_id).catch(() => null);
      if (printing?.series) {
        answered = true;
        series = printing.series;
        seriesIndex = printing.seriesIndex || '';
      }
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
    run('UPDATE books SET series = ?, series_index = ?, series_ref = ?, series_checked = 1, series_checked_at = ? WHERE id = ?',
      series, seriesIndex, seriesRef, now(), book.id);
    return { changed: true, series, seriesIndex, reason: 'updated' };
  }
  run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE id = ?', now(), book.id);
  return { changed: false, reason: 'no series' };
}

/**
 * Adds the volumes of a series that the library does not have yet, so the panel
 * can list the whole series. New rows start unmonitored: the reader decides what
 * to watch. Open Library and Google Books are both asked; see seriescatalogue.
 */
export async function importSeriesWorks(seriesName, authorName = '') {
  const name = String(seriesName || '').trim();
  if (!name) throw Object.assign(new Error('Which series?'), { status: 400 });
  const authors = all('SELECT id, name FROM authors');
  const author = authors.find((row) => normTitle(row.name) === normTitle(authorName));
  if (!author) throw Object.assign(new Error('Author not found'), { status: 404 });

  const works = await fetchSeriesWorks(name, author.name);
  // The author's bibliography usually holds the volume already, without a
  // series: that row is sorted into the series instead of being added twice.
  const existing = new Map(all('SELECT id, title, series FROM books WHERE author_id = ?', author.id)
    .map((row) => [normTitle(row.title), row]));
  const known = new Set(existing.keys());
  const added = [];
  let updated = 0;

  for (const work of works) {
    const key = normTitle(work.title);
    if (!key) continue;
    const book = existing.get(key);
    if (book) {
      if (!String(book.series || '').trim()) {
        run('UPDATE books SET series = ?, series_index = ?, series_checked = 1, series_checked_at = ? WHERE id = ?',
          name, work.index || '', now(), book.id);
        updated += 1;
      }
      continue;
    }
    const foreignId = work.workKey
      ? work.workKey.replace(/^\/works\//, '')
      : `series-${key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}`;
    const releaseDate = work.year ? `${work.year}-01-01` : null;
    try {
      const info = run(
        `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored,
           status, added_at, series, series_index, series_checked, series_checked_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        author.id, foreignId, work.title,
        work.title.toLowerCase().replace(/^(the|a|an)\s+/, '').trim(),
        releaseDate, '', '', 0, 'wanted', now(), name, work.index || '', 1, now()
      );
      known.add(key);
      added.push(Number(info.lastInsertRowid));
    } catch {
      // A foreign id already used by this author means the volume is in already.
      known.add(key);
    }
  }

  if (added.length) queueMetadata(added);
  logEvent('seriesFilled', name,
    `Found ${works.length} volume${works.length === 1 ? '' : 's'}, added ${added.length}, sorted ${updated}`);
  return { series: name, author: author.name, found: works.length, added: added.length, updated, ids: added };
}

/** The condition that marks a book whose series is unknown or stale. */
const needingSeries = `metadata_locked = 0 AND (series_checked = 0
  OR (TRIM(COALESCE(series, '')) = '' AND (series_checked_at IS NULL OR series_checked_at < ?)))`;

/** Books whose series was never resolved, or was not found last month. */
export function booksNeedingSeries(limit = BATCH) {
  return all(`SELECT id FROM books WHERE ${needingSeries} ORDER BY series_checked ASC, id ASC LIMIT ?`,
    revisitCutoff(), limit);
}

/**
 * Authors that still hold a book without a series. A whole author is one
 * Wikidata query plus a bounded number of Open Library lookups, which is far
 * cheaper than asking about each book on its own.
 */
export function authorsNeedingSeries(limit = 3) {
  return all(`SELECT a.id, a.name FROM authors a
    WHERE EXISTS (SELECT 1 FROM books b WHERE b.author_id = a.id AND b.metadata_locked = 0
      AND (b.series_checked = 0
        OR (TRIM(COALESCE(b.series, '')) = '' AND (b.series_checked_at IS NULL OR b.series_checked_at < ?))))
    ORDER BY COALESCE((SELECT MAX(b2.series_checked_at) FROM books b2 WHERE b2.author_id = a.id), '') ASC, a.id ASC
    LIMIT ?`, revisitCutoff(), Math.max(1, Number(limit) || 3));
}

/** How many books still wait for a first series answer. */
export function seriesPendingCount(authorId = null) {
  const row = authorId
    ? get("SELECT COUNT(*) AS n FROM books WHERE author_id = ? AND series_checked = 0 AND metadata_locked = 0", Number(authorId))
    : get('SELECT COUNT(*) AS n FROM books WHERE series_checked = 0 AND metadata_locked = 0');
  return Number(row?.n || 0);
}

const seriesRun = { running: false, startedAt: 0, lastRunAt: null };
// A network call that never answers must not block every later pass.
const RUN_LIMIT_MS = Math.max(60_000, Number(process.env.SERIES_RUN_LIMIT_MS || 300_000));
const passing = () => seriesRun.running && Date.now() - seriesRun.startedAt < RUN_LIMIT_MS;

/**
 * One author's whole catalogue: Wikidata answers for most books in a single
 * request, and the printings answer for the rest. Runs in the background, so a
 * page never waits for it.
 */
export async function repairSeriesForAuthor(authorId, { budgetMs = BUDGET_MS } = {}) {
  const id = Number(authorId);
  if (!id) return { skipped: 'No author' };
  if (passing()) return { skipped: 'A series pass is already running' };
  seriesRun.running = true;
  seriesRun.startedAt = Date.now();
  try {
    const result = await enrichSeries(id, budgetMs);
    return { ...result, pending: seriesPendingCount(id) };
  } finally {
    seriesRun.running = false;
    seriesRun.lastRunAt = now();
  }
}

/** Ask about one author now, without making the caller wait. */
export function queueSeriesForAuthor(authorId) {
  repairSeriesForAuthor(authorId).catch(() => {});
}

/** Every author that needs it, oldest gap first, inside one time budget. */
export async function repairSeriesForAuthors({ limit = 3, budgetMs = BUDGET_MS, enrich = enrichSeries } = {}) {
  if (passing()) return { skipped: 'A series pass is already running', authors: 0, series: 0, pending: seriesPendingCount() };
  seriesRun.running = true;
  seriesRun.startedAt = Date.now();
  const started = Date.now();
  const summary = { authors: 0, series: 0, checked: 0, failed: 0, pending: 0 };
  try {
    for (const author of authorsNeedingSeries(limit)) {
      if (Date.now() - started >= budgetMs) break;
      try {
        const result = await enrich(author.id, Math.max(5000, budgetMs - (Date.now() - started)));
        summary.authors += 1;
        summary.series += result?.series || 0;
        summary.checked += result?.checked || 0;
      } catch { summary.failed += 1; }
    }
  } finally {
    seriesRun.running = false;
    seriesRun.lastRunAt = now();
  }
  summary.pending = seriesPendingCount();
  return summary;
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
        summary.remaining = seriesPendingCount();
        return summary;
      }
      summary.checked += 1;
      if (result.changed) summary.updated += 1;
      if (Date.now() - started >= budgetMs) break;
    }
  }
  summary.remaining = seriesPendingCount();
  return summary;
}

/**
 * Runs shortly after startup, then keeps going while there is work left: a
 * library of a few hundred unsorted books drains in minutes instead of waiting
 * half an hour between small passes.
 */
export function startSeriesWorker() {
  const NEXT_MS = Number(process.env.SERIES_NEXT_MS || 15000);
  let timer;

  const tick = async () => {
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) {
      timer = setTimeout(tick, CHECK_MS);
      timer.unref?.();
      return;
    }
    const summary = await repairSeriesForAuthors().catch((err) => {
      console.error('[series]', err.message);
      return null;
    });
    if (summary?.series) console.log(`[series] filled in ${summary.series}`);
    const more = summary && !summary.skipped && summary.checked > 0 && summary.pending > 0;
    timer = setTimeout(tick, more ? NEXT_MS : CHECK_MS);
    timer.unref?.();
  };

  timer = setTimeout(tick, START_DELAY_MS);
  timer.unref?.();
  return timer;
}
