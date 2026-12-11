// Automatic search: look for missing monitored books and grab the best release.
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { backupState } from './backup.js';
import { cleanQuery, searchAll, summarizeRejections } from './indexers.js';
import { grabRelease, availableProtocols } from './grab.js';
import { profileAllows, profileFor, profileRank, wantsUpgrade } from './quality.js';
import { releaseProfilesFor } from './releaseprofiles.js';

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
  checked: 0, searched: 0, grabbed: 0, upgraded: 0, notFound: 0, failed: 0,
  titles: [], reasons: [], errors: [], ...extra,
});

/** A book with the author settings the search needs, for one row or a list. */
const BOOK_ROW = `SELECT b.*, a.name AS author_name, a.quality_profile_id AS author_profile_id,
              a.release_profile_id AS author_release_profile_id,
              a.monitor_policy AS monitor_policy,
              (SELECT format FROM book_files f WHERE f.book_id = b.id ORDER BY id LIMIT 1) AS file_format
       FROM books b
       JOIN authors a ON a.id = b.author_id`;

/**
 * Search one book and grab the best allowed release. The automatic pass and a
 * manual retry share this, so both make the same decision.
 */
async function searchOne(book, summary, settings) {
  // Claim the attempt first so a crash never causes a tight search loop.
  run('UPDATE books SET last_search_at = ? WHERE id = ?', now(), book.id);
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

    // A torrent indexer and a client that only speaks NZB cannot work together.
    // Picking the NZB anyway failed the whole book with a client error, every run.
    const protocols = availableProtocols();
    const reachable = protocols.size
      ? releases.filter((release) => !release.protocol || protocols.has(String(release.protocol).toLowerCase()))
      : releases;
    if (!reachable.length && releases.length) {
      const only = [...new Set(releases.map((release) => release.protocol).filter(Boolean))].join(', ');
      rememberReason(book.id, `No download client for ${only || 'these'} releases`);
      summary.reasons.push(`${book.title}: no download client for ${only || 'these'} releases`);
      summary.notFound += 1;
      return;
    }

    const currentRank = book.file_format ? profileRank(book.file_format, profile, settings) : null;
    const allowed = reachable
      .filter((r) => profileAllows(r.format, profile, settings))
      .filter((r) => currentRank === null || profileRank(r.format, profile, settings) < currentRank);
    if (!allowed.length) {
      // Indexer errors mean "unknown", not "no release" — retry on the next run.
      if (errors.length && releases.length === 0) {
        summary.failed += 1;
        summary.errors.push(`${book.title}: ${errors[0].indexer} did not answer`);
        run('UPDATE books SET last_search_at = NULL WHERE id = ?', book.id);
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
      return;
    }

    const best = allowed[0];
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
    run('UPDATE books SET last_search_at = NULL WHERE id = ?', book.id);
  }
}

/** Search one book now, for a retry from the queue. */
export async function searchBookNow(bookId) {
  const book = get(`${BOOK_ROW} WHERE b.id = ?`, Number(bookId));
  if (!book) throw Object.assign(new Error('Book not found'), { status: 404 });
  const summary = emptyResult();
  await searchOne(book, summary, getSettings());
  return summary;
}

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

/**
 * Search up to `limit` missing monitored books and grab the best allowed release.
 * `force` lets a manual "run now" ignore the enabled setting.
 */
export async function runAutoSearch({ limit = BATCH, force = false, authorId = null } = {}) {
  if (autoSearchState.running) return emptyResult({ skipped: 'An automatic search is already running' });

  const settings = getSettings();
  if (!force && settings.autoSearch !== 'true') {
    return emptyResult({ skipped: 'Automatic search is disabled' });
  }

  autoSearchState.running = true;
  const startedAt = now();
  const retryHours = Math.max(1, Number(settings.autoSearchRetryHours) || DEFAULT_RETRY_HOURS);
  const since = new Date(Date.now() - retryHours * 3600_000).toISOString();
  // One author's books are asked for on purpose, so the retry window that keeps
  // the scheduler patient does not apply to them.
  const author = Number(authorId) > 0 ? Number(authorId) : null;
  const summary = emptyResult();

  try {
    const candidates = all(
      `${BOOK_ROW}
       WHERE b.monitored = 1
         AND a.monitored = 1
         AND COALESCE(a.monitor_policy, 'all') <> 'none'
         AND (NOT EXISTS (SELECT 1 FROM book_files f2 WHERE f2.book_id = b.id) OR b.status = 'available')
         AND b.status IN ('wanted', 'missing', 'available')
         AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.book_id = b.id AND q.status IN ('queued', 'downloading'))
         ${author ? 'AND b.author_id = ?' : 'AND (b.last_search_at IS NULL OR b.last_search_at < ?)'}
       ORDER BY COALESCE(b.last_search_at, '') ASC, b.id ASC`,
      ...(author ? [author] : [since])
    );

    // A book that already has a file is only worth searching again when its own
    // quality profile still allows an upgrade — that is what makes upgrades happen.
    const books = candidates
      .filter((book) => !book.file_format
        || wantsUpgrade(book.file_format, profileFor({ book, author: { quality_profile_id: book.author_profile_id } }), settings))
      .slice(0, Math.min(Math.max(Number(limit) || BATCH, 1), 50));

    summary.checked = books.length;

    for (const book of books) {
      await searchOne(book, summary, settings);
    }
  } finally {
    autoSearchState.running = false;
    autoSearchState.lastRunAt = startedAt;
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
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) return;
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
