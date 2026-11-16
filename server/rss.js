// Recent-items sync. Newznab, Torznab and Prowlarr can list what just appeared.
// Each item is matched to a monitored book on the shelf that fits its format,
// then grabbed with the same blocklist, profile and release rules as a search.
import { all, getSettings, logEvent, now } from './db.js';
import { searchIndexer, recordHealth, AUDIO_FORMATS, rejectReason } from './indexers.js';
import { isBlocked } from './blocklist.js';
import { titleScore } from './queue.js';
import { grabRelease } from './grab.js';
import { profileAllows, profileFor, profileRank, wantsUpgrade } from './quality.js';
import { belowMinimumScore, customFormatScore, listCustomFormats } from './customscore.js';
import { releaseProfilesFor, releaseProfileReason } from './releaseprofiles.js';

const CHECK_MS = 60_000;
const STARTUP_DELAY_MS = Number(process.env.RSS_START_DELAY_MS || 90_000);

export const rssState = { running: false, lastRunAt: null, lastResult: null };

export function rssIntervalMinutes(settings = getSettings()) {
  if (settings.rssSync === 'false') return 0;
  const value = Number(settings.rssSyncInterval);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(120, Math.max(10, value));
}

const shelfOf = (format) => (AUDIO_FORMATS.has(String(format || '').toLowerCase()) ? 'audiobook' : 'ebook');

/**
 * The one book this release is clearly for, or null when it is ambiguous.
 * Every significant word of the book title has to be in the release, and a
 * long author name has to appear too. Two books with the same score are left
 * alone rather than grabbing the wrong one.
 */
export function matchRelease(release, books) {
  const shelf = shelfOf(release.format);
  let best = null;
  let bestScore = 0;
  let tied = false;
  for (const book of books) {
    if ((book.media_type || 'ebook') !== shelf) continue;
    const score = titleScore(release.title || '', book.title);
    if (!score) continue;
    const authorWords = String(book.author_name || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 4);
    const haystack = String(release.title || '').toLowerCase();
    if (authorWords.length && !authorWords.some((word) => haystack.includes(word))) continue;
    if (score > bestScore) {
      best = book;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

function candidates() {
  return all(
    `SELECT b.*, a.name AS author_name, a.quality_profile_id AS author_profile_id,
            a.release_profile_id AS author_release_profile_id,
            (SELECT format FROM book_files f WHERE f.book_id = b.id ORDER BY id LIMIT 1) AS file_format
     FROM books b
     JOIN authors a ON a.id = b.author_id
     WHERE b.monitored = 1 AND a.monitored = 1
       AND COALESCE(a.monitor_policy, 'all') <> 'none'
       AND NOT EXISTS (
         SELECT 1 FROM queue q WHERE q.book_id = b.id AND q.status IN ('queued', 'downloading')
       )`
  );
}

export async function runRssSync({ force = false, search = searchIndexer } = {}) {
  if (rssState.running) return { skipped: 'An RSS sync is already running', checked: 0, grabbed: 0, matched: 0 };
  const settings = getSettings();
  if (!force && settings.rssSync === 'false') {
    return { skipped: 'RSS sync is off', checked: 0, grabbed: 0, matched: 0 };
  }

  rssState.running = true;
  const summary = { checked: 0, grabbed: 0, matched: 0, skipped: 0, errors: [], titles: [] };
  try {
    const indexers = all(
      `SELECT * FROM indexers
        WHERE enabled = 1 AND rss_enabled = 1 AND type IN ('newznab', 'torznab', 'prowlarr')
        ORDER BY priority ASC, id ASC`
    );
    const books = candidates().filter((book) => !book.file_format
      || wantsUpgrade(book.file_format, profileFor({
        book, author: { quality_profile_id: book.author_profile_id },
      }), settings));
    const taken = new Set();

    for (const indexer of indexers) {
      let releases = [];
      try {
        releases = await search(indexer, '', { rss: true });
        recordHealth(indexer, null);
      } catch (err) {
        recordHealth(indexer, err.message);
        summary.errors.push(`${indexer.name}: ${err.message}`);
        continue;
      }
      summary.checked += releases.length;

      for (const release of releases) {
        if (!release?.downloadUrl || isBlocked(release.guid)) continue;
        const book = matchRelease(release, books);
        if (!book || taken.has(book.id)) continue;
        const profile = profileFor({ book, author: { quality_profile_id: book.author_profile_id } });
        const profiles = releaseProfilesFor({
          book, author: { release_profile_id: book.author_release_profile_id },
        });
        if (releaseProfileReason(release, profiles)) continue;
        const reason = rejectReason(release, {
          formats: profile?.formats || [],
          indexer,
          mediaType: book.media_type || 'ebook',
          settings,
        });
        if (reason) continue;
        if (!profileAllows(release.format, profile, settings)) continue;
        const scored = customFormatScore(release, listCustomFormats(), profile?.details?.scores || []);
        if (belowMinimumScore({ ...release, customFormatScore: scored.score }, profile)) continue;
        if (book.file_format && profileRank(release.format, profile, settings) >= profileRank(book.file_format, profile, settings)) {
          continue;
        }
        summary.matched += 1;
        try {
          await grabRelease(book.id, { ...release, indexerId: indexer.id }, null);
          taken.add(book.id);
          summary.grabbed += 1;
          summary.titles.push(`${book.title} → ${String(release.format || '').toUpperCase()}`);
        } catch (err) {
          summary.errors.push(`${book.title}: ${err.message}`);
        }
      }
    }
  } finally {
    rssState.running = false;
    rssState.lastRunAt = now();
    rssState.lastResult = { ...summary, errors: summary.errors.slice(0, 8), finishedAt: now() };
  }

  if (summary.checked) {
    logEvent('rssSync', 'RSS sync',
      summary.grabbed
        ? `Grabbed ${summary.grabbed} from ${summary.checked} recent release${summary.checked === 1 ? '' : 's'}`
        : `Looked at ${summary.checked} recent release${summary.checked === 1 ? '' : 's'} and grabbed nothing`);
  }
  return summary;
}

export function startRssWorker() {
  const tick = () => {
    if (rssState.running) return;
    const minutes = rssIntervalMinutes();
    if (!minutes) return;
    const last = rssState.lastRunAt ? new Date(rssState.lastRunAt).getTime() : 0;
    if (Date.now() - last < minutes * 60_000) return;
    runRssSync().catch((err) => console.error('[rss]', err.message));
  };
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, STARTUP_DELAY_MS);
  kickoff.unref?.();
  return timer;
}

export function rssStatus() {
  return {
    enabled: getSettings().rssSync !== 'false',
    intervalMinutes: rssIntervalMinutes(),
    running: rssState.running,
    lastRunAt: rssState.lastRunAt,
    lastResult: rssState.lastResult,
  };
}
