// Author refresh: pull a bibliography from Open Library again, and do it on a
// schedule so an author you monitor does not stay frozen at the day you added
// them. New books arrive monitored, so Wanted and the calendar see them.
import { all, get, run, now, bool, getSettings, logEvent } from './db.js';
import { getAuthorInfo, normalizeDate, getWorkDetails } from './metadata.js';
import { wikipediaAuthor, wikidataCatalogue, googleBookInfo, normTitle } from './sources.js';
import { ensureAuthorSeries } from './seriesexpand.js';
import { metadataRejection, profileForBook } from './metaprofiles.js';
import { notify } from './notify.js';
import { collectBibliography } from './bibliography.js';
import { bioMatchesAuthor, liveMetadata, looseTitle, namesAgree } from './identity.js';
import { allowedLanguages, isCollection, languageOf, positionOf, workKey } from '../web/src/lib/works.js';

const CHECK_MS = Number(process.env.AUTHOR_REFRESH_CHECK_MS || 600_000);
const BATCH = Math.max(1, Number(process.env.AUTHOR_REFRESH_BATCH || 3));
const DEFAULT_INTERVAL_HOURS = 24;

/**
 * Find the author's working Open Library key. Older single-book adds stored a
 * `local-…` id that never resolves, so fall back to looking the name up.
 */
export async function resolveAuthorKey(author, bibliography = collectBibliography) {
  const known = author?.id
    ? all('SELECT title FROM books WHERE author_id = ?', author.id).map((row) => row.title)
    : [];
  const gathered = await bibliography(author?.name || '', { knownTitles: known });
  return { key: gathered.olKey || null, works: gathered.works || [] };
}

/**
 * Drop a biography or portrait that names someone else. Refresh calls this
 * before it looks the author up again, so a bad Wikidata or Wikipedia match
 * does not stick.
 */
export function scrubMismatchedAuthor(authorId) {
  const author = get('SELECT id, name, description, image_url FROM authors WHERE id = ?', authorId);
  if (!author || bioMatchesAuthor(author.name, author.description)) return false;
  run("UPDATE authors SET description = '', image_url = '' WHERE id = ?", author.id);
  return true;
}

function rememberWork(author, work, monitored) {
  const rows = all(
    "SELECT id, title, foreign_id, series, series_index FROM books WHERE author_id = ? AND (media_type IS NULL OR media_type = 'ebook')",
    author.id,
  );
  const profile = profileForBook({}, author);
  const languages = new Set(allowedLanguages(profile));
  const candidate = { ...work, series_index: work.seriesIndex || work.series_index || '' };
  if (isCollection(candidate) || !languages.has(languageOf(candidate))) return 0;
  const key = workKey(candidate);
  const position = positionOf(candidate);
  const existing = rows.find((row) => {
    if (row.foreign_id === work.foreignId) return true;
    if (!key || workKey(row) !== key) return false;
    const current = positionOf(row);
    return !position || !current || current === position;
  });
  if (existing) {
    run(`UPDATE books SET
        series = CASE WHEN series IS NULL OR series = '' THEN ? ELSE series END,
        series_index = CASE WHEN series_index IS NULL OR series_index = '' THEN ? ELSE series_index END,
        series_ref = CASE WHEN series_ref IS NULL OR series_ref = '' THEN ? ELSE series_ref END,
        overview = CASE WHEN overview IS NULL OR overview = '' THEN ? ELSE overview END,
        cover_url = CASE WHEN cover_url IS NULL OR cover_url = '' THEN ? ELSE cover_url END,
        popularity = COALESCE(popularity, ?),
        page_count = COALESCE(page_count, ?),
        release_date = COALESCE(release_date, ?),
        series_checked = CASE WHEN ? != '' THEN 1 ELSE series_checked END
      WHERE id = ?`,
    work.series || '', work.seriesIndex || '', work.seriesRef || '',
    work.overview || '', work.coverUrl || '',
    work.popularity || null, work.pageCount || null, work.releaseDate || null,
    work.series || '', existing.id);
    if (work.foreignId && work.foreignId !== existing.foreign_id) {
      run(`INSERT OR IGNORE INTO book_editions(book_id, source_key, title, publish_date, page_count, isbn, language, cover_url, created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      existing.id, work.foreignId, work.title, work.releaseDate || null, work.pageCount || null,
      work.isbn || null, null, work.coverUrl || '', now());
    }
    return 0;
  }
  const reason = metadataRejection(profile, {
    ...work,
    release_date: work.releaseDate || '',
    page_count: work.pageCount || 0,
  });
  if (reason) return 0;
  const info = run(
    `INSERT OR IGNORE INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
      monitored, status, added_at, series, series_index, series_ref, popularity, page_count, series_checked)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    author.id, work.foreignId, work.title, work.sortTitle || looseTitle(work.title), work.releaseDate || null,
    work.overview || '', work.coverUrl || '', bool(monitored), 'wanted', now(),
    work.series || '', work.seriesIndex || '', work.seriesRef || '',
    work.popularity || null, work.pageCount || null, work.series ? 1 : 0,
  );
  return Number(info.changes) > 0 ? 1 : 0;
}

/** Insert any bibliography entries the author is missing; repairs a stale author id. */
export async function importAuthorWorks(author, monitored, bibliography = collectBibliography) {
  const { key, works } = await resolveAuthorKey(author, bibliography);
  if (!works.length) return { added: 0, found: 0, key: key || null };
  if (key && key !== author.foreign_id) {
    const clash = get('SELECT id FROM authors WHERE foreign_id = ? AND id <> ?', key, author.id);
    const current = String(author.foreign_id || '');
    const replaceable = !current || /^local-/.test(current) || /^(itunes|audible)-/.test(current) || !/^OL\d+A$/.test(current);
    if (!clash && (replaceable || current !== key)) {
      run('UPDATE authors SET foreign_id = ? WHERE id = ?', key, author.id);
    }
  }
  let added = 0;
  for (const work of works) added += rememberWork(author, work, monitored);
  return { added, found: works.length, key: key || null };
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

  const catalogue = liveMetadata()
    ? await wikidataCatalogue(author.name).catch(() => ({ entries: new Map() }))
    : { entries: new Map() };
  if (catalogue.entries.size) {
    for (const book of all('SELECT id, title, series, release_date FROM books WHERE author_id = ?', authorId)) {
      const hit = catalogue.entries.get(normTitle(book.title));
      if (!hit) continue;
      if (hit.releaseDate && !book.release_date) {
        run('UPDATE books SET release_date = ? WHERE id = ?', hit.releaseDate, book.id);
      }
      if (hit.series && !book.series) {
        run('UPDATE books SET series = ?, series_index = ?, series_ref = ?, series_checked = 1 WHERE id = ?',
          hit.series, hit.seriesIndex || '', hit.seriesRef || '', book.id);
        series += 1;
        fromWikidata += 1;
      }
    }
  }

  const queue = all(
    "SELECT id, title, foreign_id FROM books WHERE author_id = ? AND series_checked = 0 AND foreign_id NOT LIKE 'local-%'",
    authorId
  );
  let checked = 0;
  const worker = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const book = queue.shift();
      if (!/^OL\d+W$/.test(String(book.foreign_id || ''))) {
        run('UPDATE books SET series_checked = 1 WHERE id = ?', book.id);
        continue;
      }
      const details = await getWorkDetails(book.foreign_id);
      if (!details) {
        run('UPDATE books SET series_checked = 1 WHERE id = ?', book.id);
        continue;
      }
      run("UPDATE books SET series_checked = 1, series = ?, series_index = ?, series_ref = ?, overview = COALESCE(NULLIF(overview, ''), ?), cover_url = COALESCE(NULLIF(cover_url, ''), ?) WHERE id = ?",
        details.series || '', details.seriesIndex || '', details.seriesRef || '',
        details.overview || '', details.coverUrl || '', book.id);
      if (!details.overview) await googleBooksFill(book, author.name);
      checked += 1;
      if (details.series) series += 1;
    }
  };
  if (queue.length) await Promise.all(Array.from({ length: 5 }, worker));

  const roster = liveMetadata()
    ? await ensureAuthorSeries(authorId, { force: true }).catch(() => ({ added: 0, fromWikidata: 0 }))
    : { added: 0, fromWikidata: 0 };
  return { checked, series: series + (roster.added || 0), pending: queue.length, fromWikidata: fromWikidata + (roster.fromWikidata || 0) };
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

/**
 * The refresh itself, without the HTTP layer: bibliography, biography, and
 * (optionally) series grouping. The route and the scheduled worker share it so a
 * manual Refresh and a background one cannot drift apart.
 */
export async function refreshAuthorRecord(authorId, { enrich = true, enrichBudgetMs, bibliography } = {}) {
  const author = get('SELECT * FROM authors WHERE id = ?', authorId);
  if (!author) return { key: null, added: 0, found: 0, seriesGrouped: 0, seriesPending: 0, author: null };
  scrubMismatchedAuthor(author.id);
  const imported = await importAuthorWorks(author, !!author.monitored, bibliography);
  if (imported.key) {
    const details = await getAuthorInfo(imported.key);
    const samePerson = !details?.name || namesAgree(details.name, author.name);
    if (details && samePerson && bioMatchesAuthor(author.name, details.description)) {
      run("UPDATE authors SET description = COALESCE(NULLIF(?, ''), description), image_url = COALESCE(NULLIF(?, ''), image_url) WHERE id = ?",
        details.description || '', details.imageUrl || '', author.id);
    }
  }
  await fillAuthorFromWikipedia(author.id, author.name);
  const grouped = enrich && imported.found ? await enrichSeries(author.id, enrichBudgetMs) : { series: 0, pending: 0 };
  return {
    key: imported.key,
    added: imported.added,
    found: imported.found,
    seriesGrouped: grouped.series || 0,
    seriesPending: grouped.pending || 0,
    author: get('SELECT * FROM authors WHERE id = ?', author.id),
  };
}

const catalogueJobs = new Map();

/** Pull the bibliography without blocking the add request. The promise is shared so a test can wait for it. */
export function scheduleAuthorCatalogue(authorId) {
  const id = Number(authorId);
  if (!id) return null;
  if (catalogueJobs.has(id)) return catalogueJobs.get(id);
  run("UPDATE authors SET enrichment_status = 'pending' WHERE id = ?", id);
  const job = refreshAuthorRecord(id).catch((err) => {
    console.error('[author-catalogue]', err.message);
    return null;
  }).finally(() => {
    run("UPDATE authors SET enrichment_status = 'ready', last_refresh_at = ? WHERE id = ?", now(), id);
    catalogueJobs.delete(id);
  });
  catalogueJobs.set(id, job);
  return job;
}

export function authorCatalogueJob(authorId) {
  return catalogueJobs.get(Number(authorId)) || null;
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
  const summary = { checked: 0, refreshed: 0, added: 0, failed: 0, authors: [], errors: [] };

  try {
    const rows = all(
      `SELECT id, name, last_refresh_at FROM authors
        WHERE monitored = 1 AND (last_refresh_at IS NULL OR last_refresh_at < ?)
        ORDER BY COALESCE(last_refresh_at, '') ASC, id ASC
        LIMIT ?`,
      since, Math.min(Math.max(Number(limit) || BATCH, 1), 25)
    );
    summary.checked = rows.length;

    for (const author of rows) {
      // Claimed before the call: a timeout must not make the same author the
      // first thing every run tries forever.
      run('UPDATE authors SET last_refresh_at = ? WHERE id = ?', now(), author.id);
      try {
        const result = await refresh(author.id, { enrich: false });
        if (!result?.key && !result?.found) {
          summary.failed += 1;
          summary.errors.push(`${author.name}: not found on Open Library`);
          continue;
        }
        summary.refreshed += 1;
        if (result.added) {
          summary.added += result.added;
          summary.authors.push(`${author.name} (+${result.added})`);
          notify('authorUpdated', {
            title: author.name,
            message: `${result.added} new book${result.added === 1 ? '' : 's'} added from Open Library`,
          }).catch(() => {});
        }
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

  if (summary.added > 0) {
    logEvent('authorRefresh', 'Author refresh',
      `Found ${summary.added} new book${summary.added === 1 ? '' : 's'} across ${summary.authors.length} author${summary.authors.length === 1 ? '' : 's'}`,
      null);
  }
  return summary;
}

/** Ask again for series on works that were stored before a series was recorded. */
export function requeueBlankSeries() {
  const current = get('SELECT value FROM settings WHERE key = ?', 'series_rule')?.value;
  if (current === 'ol-wikidata-v1') return 0;
  const result = run(`UPDATE books SET series_checked = 0
    WHERE (series IS NULL OR series = '') AND foreign_id NOT LIKE 'local-%' AND metadata_locked = 0`);
  run(`INSERT INTO settings(key, value) VALUES('series_rule', 'ol-wikidata-v1')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  return result.changes || 0;
}

export function startAuthorRefreshWorker() {
  requeueBlankSeries();
  const tick = () => {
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
