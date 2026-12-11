// Indexers: Project Gutenberg (built-in, keyless), Newznab and Torznab.
import { get, getSettings, run, now } from './db.js';
import { profileFormats } from './quality.js';
import { enabledReleaseProfiles, preferredScore, releaseProfileReason } from './releaseprofiles.js';
import { blockedGuids } from './blocklist.js';
import { notify } from './notify.js';
import { searchProwlarr } from './prowlarr.js';

const TIMEOUT = Number(process.env.INDEXER_TIMEOUT || 30000);
// How many failed searches in a row before an indexer is switched off. A dead
// indexer that keeps being queried slows every search down and hides the failure.
export const QUARANTINE_THRESHOLD = Math.max(1, Number(process.env.INDEXER_FAIL_THRESHOLD || 5));

/** Turn a catalog title into something an indexer search handles well. */
export function cleanQuery(title = '') {
  let t = String(title).replace(/\([^)]*\)/g, ' ');
  const main = t.split(';')[0];
  if (main.trim().split(/\s+/).length >= 2) t = main;
  const colon = t.split(':');
  if (colon.length > 1 && colon[0].trim().split(/\s+/).length >= 2) t = colon[0];
  return t.replace(/[.,!?]+$/, '').replace(/\s+/g, ' ').trim();
}

const FORMAT_HINTS = [
  ['epub', /\.epub\b|epub/i],
  ['mobi', /\.mobi\b|mobi/i],
  ['azw3', /\.azw3\b|azw3/i],
  ['pdf', /\.pdf\b|pdf/i],
  ['cbz', /\.cbz\b|comic/i],
  // Audio last: "MP3 audiobook (EPUB also included)" should stay an EPUB.
  ['m4b', /\.m4b\b|\bm4b\b/i],
  ['mp3', /\.mp3\b/i],
  ['m4a', /\.m4a\b/i],
  ['flac', /\.flac\b/i],
  ['opus', /\.opus\b/i],
];

export const AUDIO_FORMATS = new Set(['mp3', 'm4b', 'm4a', 'flac', 'ogg', 'opus']);

export function detectFormat(text = '') {
  for (const [format, re] of FORMAT_HINTS) if (re.test(text)) return format;
  return 'epub';
}

/**
 * Rank releases by format, then by indexer priority, then by size.
 * Priority is the number in Settings and is deliberately ignored across
 * formats: an EPUB from a low-priority indexer still beats a PDF from a high
 * one. Lower priority numbers win.
 */
const QUALITY_RULES = [
  [/\b(retail|official|publisher|proper|unabridged|complete)\b/i, -2],
  [/\b(epub|ebook|digital)\b/i, -1],
  [/\b(scan|scanned|ocr|unproofed|draft|preview|sample|excerpt|abridged)\b/i, 3],
];

/**
 * A rough signal for whether a release is a clean digital edition or a scan.
 * Negative is better. Format still outranks it; this only decides between two
 * releases of the same format, which is exactly where `retail` matters.
 */
export function releaseQuality(release = {}) {
  const text = `${release.title || ''} ${release.category || ''}`;
  let score = 0;
  for (const [pattern, weight] of QUALITY_RULES) if (pattern.test(text)) score += weight;
  return score;
}

const LANGUAGE_TAGS = [
  ['eng', 'English'], ['english', 'English'], ['ger', 'German'], ['german', 'German'], ['deutsch', 'German'],
  ['fre', 'French'], ['french', 'French'], ['spa', 'Spanish'], ['spanish', 'Spanish'], ['ita', 'Italian'],
  ['italian', 'Italian'], ['rus', 'Russian'], ['russian', 'Russian'], ['dut', 'Dutch'], ['nederlands', 'Dutch'],
  ['por', 'Portuguese'], ['jpn', 'Japanese'], ['japanese', 'Japanese'], ['heb', 'Hebrew'], ['tur', 'Turkish'],
];

/** A language the title states, for the indexers that do not send one. */
export function inferLanguage(title = '') {
  const text = ` ${String(title).toLowerCase()} `;
  for (const [tag, name] of LANGUAGE_TAGS) {
    if (new RegExp(`[^a-z]${tag}[^a-z]`).test(text)) return name;
  }
  return '';
}

/** Retail or scan, when the release name says which it is. */
export function inferQuality(title = '') {
  const text = String(title).toLowerCase();
  if (/\bretail\b/.test(text)) return 'Retail';
  if (/\b(scan|scanned)\b/.test(text)) return 'Scan';
  return '';
}

export function rankReleases(releases, preferredFormat, priorities = new Map(), { language = '' } = {}) {
  const order = String(preferredFormat || '')
    .split(',').map((f) => f.trim().toLowerCase()).filter(Boolean);
  const rank = (format) => {
    const index = order.indexOf(String(format || '').toLowerCase());
    return index === -1 ? order.length + 1 : index;
  };
  const priorityOf = (release) => {
    const raw = release.indexerPriority ?? priorities.get(release.indexerId);
    const n = Number(raw);
    return Number.isFinite(n) ? n : 25;
  };
  // A book pinned to a language prefers releases in it; unknown language sits
  // between a match and a mismatch rather than being punished as one.
  const wantedLanguage = String(language || '').slice(0, 2).toLowerCase();
  const langRank = (release) => {
    if (!wantedLanguage) return 0;
    const got = String(release.language || '').slice(0, 2).toLowerCase();
    if (!got) return 1;
    return got === wantedLanguage ? 0 : 2;
  };
  return releases.sort((a, b) => {
    const ar = rank(a.format);
    const br = rank(b.format);
    if (ar !== br) return ar - br;
    const al = langRank(a);
    const bl = langRank(b);
    if (al !== bl) return al - bl;
    // Preferred words outrank the retail/scan guess: a term the person chose is
    // a stronger signal than one this file infers from the title.
    const ab = Number(a.profileScore || 0);
    const bb = Number(b.profileScore || 0);
    if (ab !== bb) return bb - ab;
    const aq = releaseQuality(a);
    const bq = releaseQuality(b);
    if (aq !== bq) return aq - bq;
    const ap = priorityOf(a);
    const bp = priorityOf(b);
    if (ap !== bp) return ap - bp;
    return (b.size || 0) - (a.size || 0);
  });
}

export function isFormatAllowed(release, preferredFormat) {
  const allowed = String(preferredFormat || '').split(',').map((f) => f.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return true;
  return allowed.includes(String(release.format || '').toLowerCase());
}

async function fetchText(url, headers = {}) {
  let lastError;
  // Public indexers rate limit aggressively; one polite retry smooths over 429/503.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Shelfarr/1.0', ...headers },
        signal: AbortSignal.timeout(TIMEOUT),
        redirect: 'follow',
      });
      if (res.status === 429 || res.status === 503) {
        lastError = new Error(`Indexer is rate limited (HTTP ${res.status}). Try again in a moment.`);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return await res.text();
    } catch (err) {
      lastError = err;
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error(`No response within ${Math.round(TIMEOUT / 1000)}s`);
      }
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 800));
    }
  }
  throw lastError;
}

const decode = (s = '') => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&amp;/g, '&')
  .trim();

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decode(m[1]) : '';
}

function attr(block, name, attribute = 'value') {
  const patterns = [
    new RegExp(`<(?:[\\w]+:)?attr[^>]*name="${name}"[^>]*${attribute}="([^"]*)"`, 'i'),
    new RegExp(`<[\\w:]*${name}[^>]*${attribute}="([^"]*)"`, 'i'),
  ];
  for (const re of patterns) {
    const m = block.match(re);
    if (m) return decode(m[1]);
  }
  return '';
}

/** Small parser for Newznab/Torznab RSS <item> blocks. */
export function parseNewznab(xml) {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
  return items.map((block) => {
    const title = tag(block, 'title');
    const link = attr(block, 'enclosure', 'url') || tag(block, 'link');
    const size = Number(attr(block, 'size') || tag(block, 'size') || 0);
    const guid = tag(block, 'guid') || link;
    const seeders = Number(attr(block, 'seeders') || attr(block, 'seed') || tag(block, 'seeders') || 0);
    const leechers = Number(attr(block, 'leechers') || attr(block, 'peers') || 0);
    const grabs = Number(attr(block, 'grabs') || tag(block, 'grabs') || 0);
    return {
      title,
      size,
      downloadUrl: link,
      guid,
      pubDate: tag(block, 'pubDate') || null,
      format: detectFormat(`${title} ${tag(block, 'category')}`),
      category: tag(block, 'category'),
      // Extended Newznab/Torznab attributes; absent on plain RSS.
      seeders: Number.isFinite(seeders) ? seeders : 0,
      leechers: Number.isFinite(leechers) ? leechers : 0,
      grabs: Number.isFinite(grabs) ? grabs : 0,
      language: attr(block, 'language').toLowerCase(),
    };
  }).filter((r) => r.title && r.downloadUrl);
}

async function searchGutenberg(indexer, query) {
  const base = (indexer.url || 'https://gutendex.com').replace(/\/+$/, '');
  const data = JSON.parse(await fetchText(`${base}/books?search=${encodeURIComponent(query)}`));
  return (data.results || []).slice(0, 15).map((book) => {
    const formats = book.formats || {};
    const epub = formats['application/epub+zip'];
    const fb2 = formats['application/x-mobipocket-ebook'];
    const pdf = formats['application/pdf'];
    const fileUrl = epub || fb2 || pdf;
    if (!fileUrl) return null;
    const author = book.authors?.[0]?.name || 'Unknown';
    const format = epub ? 'epub' : fb2 ? 'mobi' : 'pdf';
    return {
      title: `${book.title} - ${author}`,
      bookTitle: book.title,
      authorName: author,
      size: 0,
      downloadUrl: fileUrl,
      guid: `gutenberg-${book.id}-${format}`,
      pubDate: null,
      format,
      category: 'Books/Ebooks',
      indexerId: indexer.id,
      indexerName: indexer.name,
      protocol: 'direct',
      source: 'Project Gutenberg',
      language: book.languages?.[0] || '',
      downloads: book.download_count || 0,
    };
  }).filter(Boolean);
}

async function searchNewznab(indexer, query, options = {}) {
  const base = (indexer.url || '').replace(/\/+$/, '');
  if (!base) throw new Error('Indexer URL is not configured');
  // Audiobooks live in a different part of the category tree (30xx) than ebooks
  // (70xx), so the categories have to follow the media type being searched.
  const cats = options.mediaType === 'audiobook'
    ? (indexer.categories_audiobook || '3030,3000')
    : (indexer.categories || '7000,7020');
  const url = `${base}/api?t=search&extended=1&apikey=${encodeURIComponent(indexer.api_key || '')}`
    + `&q=${encodeURIComponent(query)}&cat=${encodeURIComponent(cats)}`;
  return parseNewznab(await fetchText(url)).map((r) => ({
    ...r,
    indexerId: indexer.id,
    indexerName: indexer.name,
    source: indexer.name,
    // Newznab serves NZBs and Torznab serves torrents; the grabber needs to know.
    protocol: indexer.type === 'torznab' ? 'torrent' : 'usenet',
  }));
}

export async function searchIndexer(indexer, query, options = {}) {
  if (!indexer.enabled) return [];
  if (indexer.type === 'gutenberg') return searchGutenberg(indexer, query);
  if (indexer.type === 'newznab' || indexer.type === 'torznab') return searchNewznab(indexer, query, options);
  if (indexer.type === 'prowlarr') return searchProwlarr(indexer, query);
  return [];
}

/**
 * Records the outcome of one search so Maintenance can show a broken indexer.
 * Enough failures in a row switch it off, and the failure is announced once.
 */
export function recordHealth(indexer, error) {
  if (!indexer?.id) return;
  try {
    if (!error) {
      run("UPDATE indexers SET last_ok_at = ?, last_error = '', fail_count = 0 WHERE id = ?", now(), indexer.id);
      return;
    }
    const message = String(error).slice(0, 300);
    run('UPDATE indexers SET last_failed_at = ?, last_error = ?, fail_count = fail_count + 1 WHERE id = ?',
      now(), message, indexer.id);

    const fresh = get('SELECT * FROM indexers WHERE id = ?', indexer.id);
    if (!fresh?.enabled || Number(fresh.fail_count) < QUARANTINE_THRESHOLD) return;

    const reason = `Switched off after ${fresh.fail_count} failed searches — ${message}`;
    run('UPDATE indexers SET enabled = 0, quarantined_at = ?, quarantine_reason = ? WHERE id = ?',
      now(), reason, indexer.id);
    notify('indexerDown', { title: fresh.name, message: reason }).catch(() => {});
  } catch { /* health is best-effort; it must never break a search */ }
}

/** Brings a quarantined indexer back, clearing the failure count with it. */
export function clearQuarantine(id, { reenable = true } = {}) {
  if (!id) return;
  run("UPDATE indexers SET quarantined_at = NULL, quarantine_reason = NULL, fail_count = 0, last_error = '' WHERE id = ?",
    Number(id));
  if (reenable) run('UPDATE indexers SET enabled = 1 WHERE id = ?', Number(id));
}

/**
 * Why a release is not wanted, or null when it is. Kept separate from the search
 * so the UI can say what was skipped instead of only how many.
 */
export function rejectReason(release, { formats = [], indexer = null, mediaType = 'ebook', settings = null } = {}) {
  const format = String(release.format || '').toLowerCase();
  const allowed = formats.length ? formats : String(settings?.preferredFormat || getSettings().preferredFormat)
    .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(format)) {
    return `${(format || 'Unknown').toUpperCase()} is not in this quality profile`;
  }
  if (mediaType === 'audiobook' && !AUDIO_FORMATS.has(format)) return 'Not an audiobook';
  if (mediaType !== 'audiobook' && AUDIO_FORMATS.has(format)) return 'Audiobook, not an ebook';

  if (indexer) {
    const maxSize = Number(indexer.max_size_mb) || 0;
    if (maxSize > 0 && Number(release.size) > maxSize * 1024 * 1024) return `Larger than ${maxSize} MB`;
    const minSeeders = Number(indexer.min_seeders) || 0;
    if (minSeeders > 0 && Number(release.seeders || 0) < minSeeders) return `Fewer than ${minSeeders} seeders`;
    const maxAge = Number(indexer.max_age_days) || 0;
    if (maxAge > 0 && release.pubDate) {
      const age = (Date.now() - new Date(release.pubDate).getTime()) / 86_400_000;
      if (Number.isFinite(age) && age > maxAge) return `Older than ${maxAge} days`;
    }
  }
  return null;
}

/**
 * Search every enabled indexer for a book, collecting per-indexer errors.
 * `options.profile` is the book's quality profile; without one the global
 * preferred formats decide, exactly as before profiles existed.
 */
export async function searchAll(indexers, query, options = {}) {
  const settings = options.settings || getSettings();
  const profile = options.profile || null;
  // An explicit list wins: a caller checking one profile's formats should not be
  // silently widened to the global settings.
  const formats = options.formats?.length ? options.formats : profileFormats(profile, settings);
  const mediaType = options.mediaType === 'audiobook' ? 'audiobook' : 'ebook';

  const results = await Promise.all(indexers.map(async (indexer) => {
    try {
      return { indexer, releases: await searchIndexer(indexer, query, { mediaType, language: options.language }) };
    } catch (err) {
      return { indexer, releases: [], error: err.message };
    }
  }));
  for (const result of results) recordHealth(result.indexer, result.error);

  const priorities = new Map(indexers.map((indexer) => [indexer.id, indexer.priority]));
  const blocked = blockedGuids();
  const found = results.flatMap((r) => r.releases.map((release) => ({
    ...release,
    indexerPriority: r.indexer.priority ?? 25,
    indexerRow: r.indexer,
  })));

  const profiles = options.releaseProfiles ?? enabledReleaseProfiles();
  const kept = [];
  const rejections = [];
  let blockedCount = 0;
  for (const release of found) {
    if (blocked.has(release.guid)) { blockedCount += 1; continue; }
    const profileReason = releaseProfileReason(release, profiles);
    if (profileReason) {
      rejections.push({ title: release.title, indexer: release.indexerName, reason: profileReason });
      continue;
    }
    const reason = rejectReason(release, { formats, indexer: release.indexerRow, mediaType, settings });
    if (reason) {
      rejections.push({ title: release.title, indexer: release.indexerName, reason });
      continue;
    }
    const { indexerRow, ...clean } = release;
    // The screen shows "altHUB (Prowlarr)", so the kind of indexer travels too.
    clean.indexerType = indexerRow?.type || '';
    // Usenet indexers send no language or quality, but the name often says both.
    clean.language = clean.language || inferLanguage(clean.title);
    clean.quality = clean.quality || inferQuality(clean.title);
    // The score travels with the release so ranking never needs the profiles again.
    clean.profileScore = preferredScore(release, profiles);
    kept.push(clean);
  }

  const releases = rankReleases(kept, formats.join(','), priorities, { language: options.language });
  const errors = results.filter((r) => r.error).map((r) => ({ indexer: r.indexer.name, error: r.error }));
  return { releases, errors, blocked: blockedCount, rejections };
}

/**
 * One line explaining why a set of releases was skipped, for the automatic
 * search, which has nowhere to show a per-release list.
 */
export function summarizeRejections(rejections = []) {
  const counts = new Map();
  for (const row of rejections) counts.set(row.reason, (counts.get(row.reason) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([reason, count]) => (count > 1 ? `${reason} (×${count})` : reason))
    .join('; ');
}

export async function testIndexer(indexer) {
  try {
    const releases = await searchIndexer({ ...indexer, enabled: 1 }, 'the time machine');
    return { ok: true, message: `Connected. ${releases.length} result${releases.length === 1 ? '' : 's'} for a test query.` };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}
