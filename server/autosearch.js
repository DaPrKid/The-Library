// Automatic search: look for missing monitored books and grab the best release.
import { all, run, now, getSettings, logEvent } from './db.js';
import { cleanQuery, searchAll } from './indexers.js';
import { grabRelease } from './grab.js';
import { profileAllows, profileFor, profileRank, wantsUpgrade } from './quality.js';

const DEFAULT_INTERVAL_MIN = 60;
const DEFAULT_RETRY_HOURS = 24;
const BATCH = Math.max(1, Number(process.env.AUTO_SEARCH_BATCH || 5));
const CHECK_MS = 60_000;
const STARTUP_DELAY_MS = Number(process.env.AUTO_SEARCH_START_DELAY_MS || 60_000);

export const autoSearchState = { running: false, lastRunAt: null, lastResult: null };

function indexerRows() {
  return all('SELECT * FROM indexers WHERE enabled = 1 ORDER BY priority ASC, name COLLATE NOCASE');
}

const emptyResult = (extra = {}) => ({
  checked: 0, searched: 0, grabbed: 0, upgraded: 0, notFound: 0, failed: 0, titles: [], errors: [], ...extra,
});

export function automationState() {
  const settings = getSettings();
  return {
    enabled: settings.autoSearch === 'true',
    intervalMinutes: Math.max(5, Number(settings.autoSearchInterval) || DEFAULT_INTERVAL_MIN),
    retryHours: Math.max(1, Number(settings.autoSearchRetryHours) || DEFAULT_RETRY_HOURS),
    batchSize: BATCH,
    running: autoSearchState.running,
    lastRunAt: autoSearchState.lastRunAt,
    lastResult: autoSearchState.lastResult,
  };
}

/**
 * Search up to `limit` missing monitored books and grab the best allowed release.
 * `force` lets a manual "run now" ignore the enabled setting.
 */
export async function runAutoSearch({ limit = BATCH, force = false } = {}) {
  if (autoSearchState.running) return emptyResult({ skipped: 'An automatic search is already running' });

  const settings = getSettings();
  if (!force && settings.autoSearch !== 'true') {
    return emptyResult({ skipped: 'Automatic search is disabled' });
  }

  autoSearchState.running = true;
  const startedAt = now();
  const retryHours = Math.max(1, Number(settings.autoSearchRetryHours) || DEFAULT_RETRY_HOURS);
  const since = new Date(Date.now() - retryHours * 3600_000).toISOString();
  const summary = emptyResult();

  try {
    const candidates = all(
      `SELECT b.*, a.name AS author_name, a.quality_profile_id AS author_profile_id,
              a.monitor_policy AS monitor_policy,
              (SELECT format FROM book_files f WHERE f.book_id = b.id ORDER BY id LIMIT 1) AS file_format
       FROM books b
       JOIN authors a ON a.id = b.author_id
       WHERE b.monitored = 1
         AND a.monitored = 1
         AND COALESCE(a.monitor_policy, 'all') <> 'none'
         AND (NOT EXISTS (SELECT 1 FROM book_files f2 WHERE f2.book_id = b.id) OR b.status = 'available')
         AND b.status IN ('wanted', 'missing', 'available')
         AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.book_id = b.id AND q.status IN ('queued', 'downloading'))
         AND (b.last_search_at IS NULL OR b.last_search_at < ?)
       ORDER BY COALESCE(b.last_search_at, '') ASC, b.id ASC`,
      since
    );

    // A book that already has a file is only worth searching again when its own
    // quality profile still allows an upgrade — that is what makes upgrades happen.
    const books = candidates
      .filter((book) => !book.file_format
        || wantsUpgrade(book.file_format, profileFor({ book, author: { quality_profile_id: book.author_profile_id } }), settings))
      .slice(0, Math.min(Math.max(Number(limit) || BATCH, 1), 50));

    summary.checked = books.length;

    for (const book of books) {
      // Claim the attempt first so a crash never causes a tight search loop.
      run('UPDATE books SET last_search_at = ? WHERE id = ?', now(), book.id);
      summary.searched += 1;
      try {
        const profile = profileFor({ book, author: { quality_profile_id: book.author_profile_id } });
        const { releases, errors } = await searchAll(indexerRows(), cleanQuery(book.title), {
          profile,
          settings,
          mediaType: book.media_type || 'ebook',
          language: book.language || '',
        });
        for (const err of errors) summary.errors.push(`${err.indexer}: ${err.error}`);

        const currentRank = book.file_format ? profileRank(book.file_format, profile, settings) : null;
        const allowed = releases
          .filter((r) => profileAllows(r.format, profile, settings))
          .filter((r) => currentRank === null || profileRank(r.format, profile, settings) < currentRank);
        if (!allowed.length) {
          // Indexer errors mean "unknown", not "no release" — retry on the next run.
          if (errors.length && releases.length === 0) {
            summary.failed += 1;
            run('UPDATE books SET last_search_at = NULL WHERE id = ?', book.id);
          } else {
            summary.notFound += 1;
          }
          continue;
        }

        const best = allowed[0];
        await grabRelease(book.id, best, null);
        summary.grabbed += 1;
        if (book.file_format) summary.upgraded += 1;
        summary.titles.push(
          `${book.title} → ${String(best.format || 'epub').toUpperCase()}${book.file_format ? ` (upgrade from ${String(book.file_format).toUpperCase()})` : ''}`
        );
      } catch (err) {
        summary.failed += 1;
        summary.errors.push(`${book.title}: ${err.message}`);
        // A transient indexer failure should not cost the book its retry window.
        run('UPDATE books SET last_search_at = NULL WHERE id = ?', book.id);
      }
    }
  } finally {
    autoSearchState.running = false;
    autoSearchState.lastRunAt = startedAt;
    autoSearchState.lastResult = {
      ...summary,
      errors: [...new Set(summary.errors)].slice(0, 10),
      finishedAt: now(),
    };
  }

  if (summary.grabbed > 0) {
    logEvent('autoSearch', 'Automatic search',
      `Grabbed ${summary.grabbed} of ${summary.checked} searched book${summary.checked === 1 ? '' : 's'}`
      + (summary.upgraded ? `, ${summary.upgraded} upgrade${summary.upgraded === 1 ? '' : 's'}` : ''), null);
  }
  return summary;
}

export function startAutoSearchWorker() {
  const tick = () => {
    const state = automationState();
    if (!state.enabled || autoSearchState.running) return;
    const last = autoSearchState.lastRunAt ? new Date(autoSearchState.lastRunAt).getTime() : 0;
    if (Date.now() - last < state.intervalMinutes * 60_000) return;
    runAutoSearch().catch((err) => console.error('[auto-search]', err.message));
  };

  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, STARTUP_DELAY_MS);
  kickoff.unref?.();
  return timer;
}
