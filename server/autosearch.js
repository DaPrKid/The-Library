// Automatic search: look for missing monitored books and grab the best release.
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { cleanQuery, searchAll, summarizeRejections } from './indexers.js';
import { grabRelease } from './grab.js';
import { profileAllows, profileFor, profileRank, wantsUpgrade } from './quality.js';
import { belowMinimumScore } from './customscore.js';
import { releaseProfilesFor } from './releaseprofiles.js';

const DEFAULT_INTERVAL_MIN = 60;
const DEFAULT_RETRY_HOURS = 24;
const BATCH = Math.max(1, Number(process.env.AUTO_SEARCH_BATCH || 5));
const CHECK_MS = 60_000;
const STARTUP_DELAY_MS = Number(process.env.AUTO_SEARCH_START_DELAY_MS || 60_000);

export const autoSearchState = { running: false, lastRunAt: null, lastResult: null };

/** Books whose failed download asked for a replacement search. */
export function redownloadDue(at = now()) {
  return get(
    `SELECT COUNT(*) AS n FROM books
      WHERE monitored = 1 AND redownload_at IS NOT NULL AND redownload_at <= ?`,
    at
  ).n;
}

function clearRedownloads() {
  run('UPDATE books SET redownload_at = NULL WHERE redownload_at IS NOT NULL');
}

/**
 * What the background worker should do right now.
 * A replacement search does not wait out the full interval, and it does not
 * reset that interval either. Turning automatic search off drops anything
 * still queued.
 */
export function nextAutoSearch(nowMs = Date.now()) {
  if (autoSearchState.running) return 'skip';
  const state = automationState();
  const due = redownloadDue(new Date(nowMs).toISOString());
  if (!state.enabled) {
    if (due) clearRedownloads();
    return 'skip';
  }
  const last = autoSearchState.lastRunAt ? new Date(autoSearchState.lastRunAt).getTime() : 0;
  const intervalDue = !last || nowMs - last >= state.intervalMinutes * 60_000;
  if (intervalDue) return 'full';
  if (due) return 'redownload';
  return 'skip';
}

function indexerRows() {
  return all('SELECT * FROM indexers WHERE enabled = 1 ORDER BY priority ASC, name COLLATE NOCASE');
}

const emptyResult = (extra = {}) => ({
  checked: 0, searched: 0, grabbed: 0, upgraded: 0, notFound: 0, failed: 0,
  titles: [], reasons: [], errors: [], ...extra,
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

/** The one-line answer to "why is this book still missing?", stored per book. */
function rememberReason(bookId, reason) {
  run('UPDATE books SET last_search_reason = ? WHERE id = ?', String(reason).slice(0, 400), bookId);
}

/** A search that did not answer should be tried again, including a replacement. */
function retrySearch(bookId, { redownloadOnly }) {
  if (redownloadOnly) {
    const when = new Date(Date.now() + 15_000).toISOString();
    run('UPDATE books SET last_search_at = NULL, redownload_at = ? WHERE id = ?', when, bookId);
    return;
  }
  run('UPDATE books SET last_search_at = NULL WHERE id = ?', bookId);
}

/**
 * Search up to `limit` missing monitored books and grab the best allowed release.
 * `force` lets a manual "run now" ignore the enabled setting.
 */
export async function runAutoSearch({ limit = BATCH, force = false, redownloadOnly = false } = {}) {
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
    // A replacement search looks only at books a failed download just released.
    // The ordinary pass still honours the per-book cooldown.
    const dueClause = redownloadOnly
      ? 'AND b.redownload_at IS NOT NULL AND b.redownload_at <= ?'
      : 'AND (b.last_search_at IS NULL OR b.last_search_at < ?)';
    const candidates = all(
      `SELECT b.*, a.name AS author_name, a.quality_profile_id AS author_profile_id,
              a.release_profile_id AS author_release_profile_id,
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
         ${dueClause}
       ORDER BY COALESCE(b.last_search_at, '') ASC, b.id ASC`,
      redownloadOnly ? now() : since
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
      // Clearing redownload_at here is what stops a failed replacement from
      // being searched again on the next tick unless a new failure asks for it.
      run('UPDATE books SET last_search_at = ?, redownload_at = NULL WHERE id = ?', now(), book.id);
      summary.searched += 1;
      try {
        const profile = profileFor({ book, author: { quality_profile_id: book.author_profile_id } });
        const releaseProfiles = releaseProfilesFor({
          book,
          author: { release_profile_id: book.author_release_profile_id },
        });
        const { releases, errors, rejections } = await searchAll(indexerRows(), cleanQuery(book.title), {
          profile,
          settings,
          mediaType: book.media_type || 'ebook',
          language: book.language || '',
          releaseProfiles,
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
            summary.errors.push(`${book.title}: ${errors[0].indexer} did not answer`);
            retrySearch(book.id, { redownloadOnly });
            rememberReason(book.id, `Search failed — retrying: ${errors[0].indexer}: ${errors[0].error}`);
          } else {
            summary.notFound += 1;
            const detail = summarizeRejections(rejections);
            let reason;
            if (releases.length === 0) {
              reason = detail ? `No usable release — ${detail}` : 'No releases found';
            } else if (currentRank !== null) {
              reason = 'Nothing better than the file already on disk';
            } else {
              reason = detail || 'No release passed this quality profile';
            }
            rememberReason(book.id, reason);
            summary.reasons.push(`${book.title}: ${reason}`);
          }
          continue;
        }

        const eligible = allowed.filter((release) => !belowMinimumScore(release, profile));
        if (!eligible.length) {
          summary.notFound += 1;
          const min = Number(profile?.details?.minScore) || 0;
          const reason = `Below the minimum custom format score of ${min}`;
          rememberReason(book.id, reason);
          summary.reasons.push(`${book.title}: ${reason}`);
          continue;
        }

        const best = eligible[0];
        await grabRelease(book.id, best, null);
        // A grab answers the question the stored reason was recording.
        run("UPDATE books SET last_search_reason = '' WHERE id = ?", book.id);
        summary.grabbed += 1;
        if (book.file_format) summary.upgraded += 1;
        summary.titles.push(
          `${book.title} → ${String(best.format || 'epub').toUpperCase()}${book.file_format ? ` (upgrade from ${String(book.file_format).toUpperCase()})` : ''}`
        );
      } catch (err) {
        summary.failed += 1;
        summary.errors.push(`${book.title}: ${err.message}`);
        // A transient indexer failure should not cost the book its retry window.
        retrySearch(book.id, { redownloadOnly });
      }
    }
  } finally {
    autoSearchState.running = false;
    // A one-book replacement must not push the scheduled pass back by a full interval.
    if (!redownloadOnly) autoSearchState.lastRunAt = startedAt;
    autoSearchState.lastResult = {
      ...summary,
      reasons: summary.reasons.slice(0, 5),
      errors: [...new Set(summary.errors)].slice(0, 10),
      finishedAt: now(),
    };
  }

  // Every run that actually looked at something is worth a history row: a book
  // that silently stays missing is the thing this feature exists to explain.
  if (summary.checked > 0) {
    const parts = [];
    if (summary.grabbed) {
      parts.push(`Grabbed ${summary.grabbed} of ${summary.searched} searched`);
      if (summary.upgraded) parts.push(`${summary.upgraded} upgrade${summary.upgraded === 1 ? '' : 's'}`);
    } else {
      parts.push(`Searched ${summary.searched}, grabbed nothing`);
    }
    if (summary.notFound) parts.push(`${summary.notFound} without a usable release`);
    if (summary.failed) parts.push(`${summary.failed} failed`);
    // The most common reason goes in the row itself, so History is readable
    // without opening each book.
    const firstReason = summary.reasons[0];
    if (!summary.grabbed && firstReason) parts.push(firstReason.slice(firstReason.indexOf(':') + 1).trim());
    logEvent('autoSearch', 'Automatic search', parts.join(' · '), null);
  }
  return summary;
}

export function startAutoSearchWorker() {
  const tick = () => {
    const kind = nextAutoSearch();
    if (kind === 'skip') return;
    runAutoSearch({ redownloadOnly: kind === 'redownload' })
      .catch((err) => console.error('[auto-search]', err.message));
  };

  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, STARTUP_DELAY_MS);
  kickoff.unref?.();
  return timer;
}
