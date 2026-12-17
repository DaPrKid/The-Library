// Author refresh: pull a bibliography from Hardcover again (Open Library for
// old author ids), and do it on a schedule so an author you monitor does not
// stay frozen at the day you added them. New books arrive monitored, so Wanted
// and the calendar see them.
import { all, get, run, now, bool, getSettings, logEvent } from './db.js';
import {
  getAuthorWorks, getAuthorInfo, sortName, normalizeDate, getWorkDetails, seriesFromEditions,
} from './metadata.js';
import { wikipediaAuthor, wikidataCatalogue, googleBookInfo, googleBooksAuthorWorks, normTitle } from './sources.js';
import { notify } from './notify.js';
import { backupState } from './backup.js';

const CHECK_MS = Number(process.env.AUTHOR_REFRESH_CHECK_MS || 600_000);
const SERIES_REVISIT_DAYS = Math.max(1, Number(process.env.SERIES_REVISIT_DAYS || 30));
const BATCH = Math.max(1, Number(process.env.AUTHOR_REFRESH_BATCH || 3));
// Series and missing covers are filled on a scheduled pass too, but only for a
// short while, so one huge bibliography never holds the worker for minutes.
const SCHEDULED_ENRICH_MS = Math.max(1000, Number(process.env.SCHEDULED_ENRICH_MS || 20_000));
const DEFAULT_INTERVAL_HOURS = 24;

/**
 * Find the author's working metadata key. Older single-book adds stored a
 * `local-…` id that never resolves, so fall back to looking the name up.
 */
export async function resolveAuthorKey(author) {
  const stored = String(author.foreign_id || '').replace(/^\/authors\//, '');
  const candidates = [];
  if (stored && !/^local-/.test(stored)) candidates.push(stored);
  const byName = await findAuthorKeyLoose(author.name);
  if (byName && !candidates.includes(byName)) candidates.push(byName);
  for (const key of candidates) {
    try {
      const works = await getAuthorWorks(key);
      if (works.length) return { key, works };
    } catch { /* try the next candidate */ }
  }
  return { key: null, works: [] };
}

// findAuthorKey lives in metadata.js; kept behind a small wrapper so a failed
// lookup never makes the whole refresh throw before it has tried the stored id.
async function findAuthorKeyLoose(name) {
  try {
    const { findAuthorKey } = await import('./metadata.js');
    return await findAuthorKey(name);
  } catch { return ''; }
}

/**
 * Open Library's list plus every title Google Books holds for the author, one
 * row per title. Open Library stays first: it carries the work keys that the
 * rest of the app looks up.
 */
export async function mergeGoogleWorks(works, authorName) {
  const merged = [];
  const seen = new Set();
  for (const work of works || []) {
    const title = normTitle(work.title);
    if (title && seen.has(title)) continue;
    if (title) seen.add(title);
    merged.push(work);
  }
  const google = await googleBooksAuthorWorks(authorName).catch(() => []);
  for (const work of google) {
    const title = normTitle(work.title);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    // Marked so the new row starts unmonitored: a Google title is a lead to
    // check, not a book the reader already asked Shelfarr to find.
    merged.push({ ...work, fromGoogle: true });
  }
  return merged;
}

/** Insert any bibliography entries the author is missing; repairs a stale author id. */
export async function importAuthorWorks(author, monitored) {
  const { key, works } = await resolveAuthorKey(author);
  if (!key) return { added: 0, found: 0, key: null };
  // Google Books fills in the volumes the main source does not list at all.
  const complete = await mergeGoogleWorks(works, author.name);
  if (key !== author.foreign_id) run('UPDATE authors SET foreign_id = ? WHERE id = ?', key, author.id);
  const insert = 'INSERT OR IGNORE INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)';
  // One novel can be several Open Library works, so a refresh used to add the
  // same title again. A title the author already holds is skipped, but its blank
  // fields are filled from the fresh record: a refresh updates books too.
  const held = new Map(
    all('SELECT id, title, cover_url, release_date, overview FROM books WHERE author_id = ?', author.id)
      .map((row) => [normTitle(row.title), row])
  );
  let added = 0;
  let duplicates = 0;
  for (const work of complete) {
    const title = normTitle(work.title);
    const known = title ? held.get(title) : null;
    if (known) {
      duplicates += 1;
      // COALESCE keeps anything already set, so an edited title or cover stays.
      run(`UPDATE books SET cover_url = COALESCE(NULLIF(cover_url, ''), ?),
             release_date = COALESCE(release_date, ?),
             overview = COALESCE(NULLIF(overview, ''), ?)
           WHERE id = ?`,
        work.coverUrl || '', normalizeDate(work.releaseDate), work.overview || '', known.id);
      continue;
    }
    // A title only Google Books listed is added unmonitored, so a refresh does
    // not start a search for every book it found.
    const info = run(insert, author.id, work.foreignId, work.title, work.sortTitle, work.releaseDate,
      work.overview || '', work.coverUrl || '', bool(monitored && !work.fromGoogle), 'wanted', now());
    if (Number(info.changes) > 0) {
      added += 1;
      if (title) held.set(title, { id: Number(info.lastInsertRowid) });
    }
  }
  return { added, found: complete.length, key, duplicates };
}

/**
 * Fill in series and sparse metadata. Wikidata answers for a whole author in a
 * single query, so it runs first and usually settles most of the catalogue;
 * Open Library's per-work records then cover whatever Wikidata does not know,
 * inside a time budget so a huge bibliography never turns one refresh into
 * hundreds of requests.
 */
export async function enrichSeries(authorId, budgetMs = Number(process.env.SERIES_BUDGET_MS || 45000)) {
  const author = get('SELECT id, name FROM authors WHERE id = ?', authorId);
  if (!author) return { checked: 0, series: 0, pending: 0, fromWikidata: 0 };
  const started = Date.now();
  let series = 0;
  let fromWikidata = 0;

  const catalogue = await wikidataCatalogue(author.name).catch(() => ({ entries: new Map() }));
  if (catalogue.entries.size) {
    for (const book of all('SELECT id, title, series, release_date FROM books WHERE author_id = ?', authorId)) {
      const hit = catalogue.entries.get(normTitle(book.title));
      if (!hit) continue;
      if (hit.releaseDate && !book.release_date) {
        run('UPDATE books SET release_date = ? WHERE id = ?', hit.releaseDate, book.id);
      }
      if (hit.series && !book.series) {
        run('UPDATE books SET series = ?, series_index = ?, series_ref = ?, series_checked = 1, series_checked_at = ? WHERE id = ?',
          hit.series, hit.seriesIndex || '', hit.seriesRef || '', now(), book.id);
        series += 1;
        fromWikidata += 1;
      }
      // Wikidata giving no series is not an answer: Open Library's printings
      // often name one, so the book stays in line below.
    }
  }

  // A book with no series is asked about again after a month: a series that was
  // missing upstream last time may be there now.
  const cutoff = new Date(Date.now() - SERIES_REVISIT_DAYS * 86_400_000).toISOString();
  const queue = all(
    `SELECT id, title, foreign_id FROM books
      WHERE author_id = ? AND metadata_locked = 0 AND foreign_id NOT LIKE 'local-%'
        AND (series_checked = 0
          OR (TRIM(COALESCE(series, '')) = '' AND (series_checked_at IS NULL OR series_checked_at < ?)))
      ORDER BY series_checked ASC, id ASC`,
    authorId, cutoff
  );
  let checked = 0;
  const worker = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const book = queue.shift();
      const details = await getWorkDetails(book.foreign_id);
      if (!details) {
        // Nothing upstream answered, so the book is parked until the monthly
        // revisit; it still counts as work done, or the pass would stop here.
        run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE id = ?', now(), book.id);
        checked += 1;
        continue;
      }
      // The work record has the series once someone filled it in; when it does
      // not, one of the printings usually names it.
      let seriesName = details.series || '';
      let seriesIndex = details.seriesIndex || '';
      let seriesRef = details.seriesRef || '';
      if (!seriesName) {
        const printing = await seriesFromEditions(book.foreign_id).catch(() => null);
        if (printing?.series) {
          seriesName = printing.series;
          seriesIndex = printing.seriesIndex || '';
          seriesRef = '';
        }
      }
      run(`UPDATE books SET series_checked = 1, series_checked_at = ?, series = ?, series_index = ?, series_ref = ?,
             overview = COALESCE(NULLIF(overview, ''), ?), cover_url = COALESCE(NULLIF(cover_url, ''), ?) WHERE id = ?`,
        now(), seriesName, seriesIndex, seriesRef, details.overview || '', details.coverUrl || '', book.id);
      if (!details.overview) await googleBooksFill(book, author.name);
      checked += 1;
      if (seriesName) series += 1;
    }
  };
  if (queue.length) await Promise.all(Array.from({ length: 5 }, worker));
  return { checked, series, pending: queue.length, fromWikidata };
}

/** Optional Google Books description/cover, only ever called when a key is set. */
export async function googleBooksFill(book, authorName) {
  const extra = await googleBookInfo(book.title, authorName).catch(() => null);
  if (!extra) return false;
  run("UPDATE books SET overview = COALESCE(NULLIF(overview, ''), ?), cover_url = COALESCE(NULLIF(cover_url, ''), ?), release_date = COALESCE(release_date, ?) WHERE id = ?",
    extra.overview || '', extra.coverUrl || '', normalizeDate(extra.releaseDate), book.id);
  return true;
}

/** Wikipedia carries biographies Open Library lacks, so it fills author gaps. */
export async function fillAuthorFromWikipedia(authorId, name) {
  const author = get('SELECT id, name, description, image_url FROM authors WHERE id = ?', authorId);
  if (!author || (author.description && author.image_url)) return null;
  const wiki = await wikipediaAuthor(name || author.name).catch(() => null);
  if (!wiki) return null;
  run("UPDATE authors SET description = COALESCE(NULLIF(description, ''), ?), image_url = COALESCE(NULLIF(image_url, ''), ?) WHERE id = ?",
    wiki.overview || '', wiki.imageUrl || '', author.id);
  return wiki;
}

const SERIES_FILL_LIMIT = Math.max(1, Number(process.env.SERIES_FILL_LIMIT || 5));
const SERIES_FILL_BUDGET_MS = Math.max(1000, Number(process.env.SERIES_FILL_BUDGET_MS || 45000));

/**
 * Every series the author has books in, asked for as a whole, so the author page
 * lists all volumes and not only the ones that reached the library. Bounded: a
 * few series per refresh, inside a time budget.
 */
export async function fillAuthorSeries(authorId) {
  const author = get('SELECT id, name FROM authors WHERE id = ?', Number(authorId));
  const summary = { series: 0, added: 0 };
  if (!author) return summary;
  const names = all(
    `SELECT TRIM(series) AS name FROM books
      WHERE author_id = ? AND TRIM(COALESCE(series, '')) <> ''
      GROUP BY TRIM(series) ORDER BY COUNT(*) DESC, name ASC LIMIT ?`,
    author.id, SERIES_FILL_LIMIT
  );
  if (!names.length) return summary;
  // Imported here, not at the top: series.js already imports this module.
  const { importSeriesWorks } = await import('./series.js');
  const started = Date.now();
  for (const { name } of names) {
    if (Date.now() - started >= SERIES_FILL_BUDGET_MS) break;
    try {
      const result = await importSeriesWorks(name, author.name);
      summary.series += 1;
      summary.added += result.added || 0;
    } catch {
      // A series the catalogues cannot answer is tried again on the next refresh.
    }
  }
  return summary;
}

/**
 * The refresh itself, without the HTTP layer: bibliography, biography, and
 * (optionally) series grouping. The route and the scheduled worker share it so a
 * manual Refresh and a background one cannot drift apart.
 */
export async function refreshAuthorRecord(authorId, { enrich = true, enrichBudgetMs } = {}) {
  const author = get('SELECT * FROM authors WHERE id = ?', authorId);
  if (!author) return { key: null, added: 0, seriesGrouped: 0, seriesPending: 0, author: null };
  const imported = await importAuthorWorks(author, !!author.monitored);
  if (!imported.key) return { key: null, added: 0, seriesGrouped: 0, seriesPending: 0, author };
  const details = await getAuthorInfo(imported.key);
  if (details) {
    run('UPDATE authors SET description = COALESCE(NULLIF(?, \'\'), description), image_url = COALESCE(NULLIF(?, \'\'), image_url) WHERE id = ?',
      details.description || '', details.imageUrl || '', author.id);
  }
  await fillAuthorFromWikipedia(author.id, author.name);
  const grouped = enrich ? await enrichSeries(author.id, enrichBudgetMs) : { series: 0, pending: 0 };
  return {
    key: imported.key,
    added: imported.added,
    seriesGrouped: grouped.series || 0,
    seriesPending: grouped.pending || 0,
    author: get('SELECT * FROM authors WHERE id = ?', author.id),
  };
}

/** 0 means the schedule is off; anything else is the number of hours between runs. */
export function refreshIntervalHours(settings = getSettings()) {
  const raw = settings.refreshIntervalHours;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_INTERVAL_HOURS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_INTERVAL_HOURS;
  return Math.floor(value);
}

export const authorRefreshRun = { running: false, lastRunAt: null, lastResult: null };

export function authorRefreshStatus() {
  const settings = getSettings();
  return {
    enabled: refreshIntervalHours(settings) > 0,
    intervalHours: refreshIntervalHours(settings),
    batchSize: BATCH,
    running: authorRefreshRun.running,
    lastRunAt: authorRefreshRun.lastRunAt,
    lastResult: authorRefreshRun.lastResult,
  };
}

/**
 * Refresh the authors that are due, oldest first. `refresh` is injectable so the
 * due-selection and bookkeeping can be tested without Open Library.
 */
export async function refreshStaleAuthors({ limit = BATCH, force = false, refresh = refreshAuthorRecord } = {}) {
  if (authorRefreshRun.running) {
    return { skipped: 'An author refresh is already running', checked: 0, refreshed: 0, added: 0, failed: 0, authors: [], errors: [] };
  }
  const settings = getSettings();
  const hours = refreshIntervalHours(settings);
  if (!force && hours <= 0) {
    return { skipped: 'Scheduled author refresh is off', checked: 0, refreshed: 0, added: 0, failed: 0, authors: [], errors: [] };
  }

  authorRefreshRun.running = true;
  const startedAt = now();
  const since = new Date(Date.now() - Math.max(hours, 1) * 3600_000).toISOString();
  const summary = { checked: 0, refreshed: 0, added: 0, failed: 0, seriesFilled: 0, seriesAdded: 0, authors: [], errors: [] };

  try {
    // Every author in the library is checked, not only the monitored ones: an
    // unmonitored author still needs a current catalogue. New books stay
    // unmonitored for such an author, and monitored authors are served first.
    const rows = all(
      `SELECT id, name, last_refresh_at, monitored FROM authors
        WHERE last_refresh_at IS NULL OR last_refresh_at < ?
        ORDER BY monitored DESC, COALESCE(last_refresh_at, '') ASC, id ASC
        LIMIT ?`,
      since, Math.min(Math.max(Number(limit) || BATCH, 1), 25)
    );
    summary.checked = rows.length;

    for (const author of rows) {
      // Claimed before the call: a timeout must not make the same author the
      // first thing every run tries forever.
      run('UPDATE authors SET last_refresh_at = ? WHERE id = ?', now(), author.id);
      try {
        // Series names and blank covers are filled on the same pass, inside a
        // small budget, so a refresh updates the books and not only the counts.
        const result = await refresh(author.id, { enrich: true, enrichBudgetMs: SCHEDULED_ENRICH_MS });
        if (!result?.key) {
          summary.failed += 1;
          summary.errors.push(`${author.name}: not found in Hardcover or Open Library`);
          continue;
        }
        summary.refreshed += 1;
        if (result.added) {
          summary.added += result.added;
          summary.authors.push(`${author.name} (+${result.added})`);
          notify('authorUpdated', {
            title: author.name,
            message: `${result.added} new book${result.added === 1 ? '' : 's'} added from the metadata source`,
          }).catch(() => {});
        }
        // The whole series, not only the volumes that reached the library, so
        // the author page lists every volume the catalogues know.
        const filled = await fillAuthorSeries(author.id);
        summary.seriesFilled += filled.series;
        summary.seriesAdded += filled.added;
      } catch (err) {
        summary.failed += 1;
        summary.errors.push(`${author.name}: ${err.message}`);
      }
    }
  } finally {
    authorRefreshRun.running = false;
    authorRefreshRun.lastRunAt = startedAt;
    authorRefreshRun.lastResult = { ...summary, errors: [...new Set(summary.errors)].slice(0, 10), finishedAt: now() };
  }

  if (summary.added > 0 || summary.seriesAdded > 0) {
    logEvent('authorRefresh', 'Author refresh',
      `Found ${summary.added} new book${summary.added === 1 ? '' : 's'} across ${summary.authors.length} author${summary.authors.length === 1 ? '' : 's'}${summary.seriesAdded ? `, ${summary.seriesAdded} series volume${summary.seriesAdded === 1 ? '' : 's'}` : ''}`,
      null);
  }
  return summary;
}

export function startAuthorRefreshWorker() {
  const tick = () => {
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) return;
    const state = authorRefreshStatus();
    if (!state.enabled || authorRefreshRun.running) return;
    const last = authorRefreshRun.lastRunAt ? new Date(authorRefreshRun.lastRunAt).getTime() : 0;
    // The per-author interval decides what is due; this is only how often the
    // worker looks, so a daily schedule still checks cheaply.
    if (Date.now() - last < Math.min(state.intervalHours * 3600_000, 3600_000)) return;
    refreshStaleAuthors().catch((err) => console.error('[author-refresh]', err.message));
  };

  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, Number(process.env.AUTHOR_REFRESH_START_DELAY_MS || 120_000));
  kickoff.unref?.();
  return timer;
}
