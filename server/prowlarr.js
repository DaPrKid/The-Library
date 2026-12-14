// Prowlarr: one place to manage indexers, and one API to search them.
//
// Shelfarr keeps a local row per Prowlarr indexer so priority, health and
// quarantine stay per indexer, but every query is proxied through Prowlarr.
// That is what makes indexers with their own login, cookies or rate limits work
// without Shelfarr re-implementing each one.
import { all, get, run, now, getSettings } from './db.js';

const TIMEOUT = Number(process.env.PROWLARR_TIMEOUT || 30000);

// Categories that hold books; a synced indexer only asks Prowlarr for these.
const BOOK_CATEGORIES = new Set([7000, 7001, 7002, 7020, 7021, 7022, 3030, 3032, 8010, 8011]);

const FORMATS = [
  ['epub', /\.epub\b/i],
  ['mobi', /\.mobi\b/i],
  ['azw3', /\.azw3\b/i],
  ['pdf', /\.pdf\b/i],
  ['cbz', /\.cbz\b/i],
];

/** Same rules as the RSS indexers, kept local so the two modules stay independent. */
function formatOf(text = '') {
  for (const [format, pattern] of FORMATS) if (pattern.test(text)) return format;
  return 'epub';
}

export function prowlarrConfig() {
  const settings = getSettings();
  return {
    url: String(settings.prowlarrUrl || '').trim().replace(/\/+$/, ''),
    apiKey: String(settings.prowlarrApiKey || '').trim(),
  };
}

export function prowlarrStatus() {
  const { url, apiKey } = prowlarrConfig();
  const local = all("SELECT id, name, enabled FROM indexers WHERE type = 'prowlarr'");
  return {
    configured: Boolean(url && apiKey),
    url,
    hasKey: Boolean(apiKey),
    synced: local.length,
    enabled: local.filter((indexer) => indexer.enabled).length,
  };
}

/**
 * Prowlarr's docs describe `categories=7000,7020`, but its API model binder
 * validates each value as an int and rejects the comma list with HTTP 400
 * ("The value '7000,7020' is not valid"). The form that works is one parameter
 * per value, so a comma-separated string is split before it is sent.
 */
function appendParam(target, key, value) {
  if (value === undefined || value === null || value === '') return;
  if (Array.isArray(value)) {
    for (const item of value) appendParam(target, key, item);
    return;
  }
  const text = String(value);
  if (text.includes(',') && /^\s*\d+(\s*,\s*\d+)*\s*$/.test(text)) {
    for (const part of text.split(',')) appendParam(target, key, part.trim());
    return;
  }
  target.searchParams.append(key, text);
}

/** Prowlarr's error body says which parameter or indexer it rejected. */
async function errorDetail(res) {
  const text = await res.text().catch(() => '');
  if (!text) return '';
  try {
    const body = JSON.parse(text);
    const parts = [];
    if (body.message) parts.push(String(body.message));
    for (const [field, messages] of Object.entries(body.errors || {})) {
      const list = Array.isArray(messages) ? messages : [messages];
      parts.push(`${field}: ${list.filter(Boolean).join(' ')}`);
    }
    if (!parts.length && body.title) parts.push(String(body.title));
    if (parts.length) return parts.join(' — ').slice(0, 300);
  } catch { /* not JSON: the raw body is still useful */ }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

async function prowlarrJson(pathname, params = {}) {
  const { url, apiKey } = prowlarrConfig();
  if (!url || !apiKey) throw Object.assign(new Error('Set the Prowlarr URL and API key first'), { status: 400 });

  const target = new URL(`${url}${pathname}`);
  for (const [key, value] of Object.entries(params)) appendParam(target, key, value);

  let res;
  try {
    res = await fetch(target, {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json', 'User-Agent': 'Shelfarr/1.0' },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new Error(`Prowlarr did not answer within ${Math.round(TIMEOUT / 1000)}s`);
    }
    throw new Error(`Cannot reach Prowlarr at ${url}: ${err.message}`);
  }

  if (!res.ok) {
    const detail = await errorDetail(res);
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Prowlarr rejected the API key${detail ? ` — ${detail}` : ''}`);
    }
    throw new Error(`Prowlarr returned HTTP ${res.status}${detail ? ` — ${detail}` : ''}`);
  }
  return res.json();
}

/**
 * A Prowlarr download link is a Prowlarr route that needs the API key, and a
 * download client fetching it has no way to send one. The key goes in the query
 * string so qBittorrent, NZBGet and the built-in downloader all work unchanged.
 */
function authenticated(url, base) {
  if (!url) return '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!/^https?:$/.test(parsed.protocol)) return url;
  let baseHost = '';
  try {
    baseHost = new URL(base).host;
  } catch {
    baseHost = '';
  }
  if (!baseHost || parsed.host !== baseHost) return url;
  if (!parsed.searchParams.has('apikey')) parsed.searchParams.set('apikey', prowlarrConfig().apiKey);
  return parsed.toString();
}

const bookCategories = (indexer) => {
  const ids = new Set();
  for (const category of indexer?.capabilities?.categories || []) {
    if (BOOK_CATEGORIES.has(Number(category.id))) ids.add(Number(category.id));
    for (const child of category.subCategories || []) {
      if (BOOK_CATEGORIES.has(Number(child.id))) ids.add(Number(child.id));
    }
  }
  return [...ids].join(',');
};

/** Pull the indexer list from Prowlarr and mirror it into local rows. */
export async function syncProwlarr() {
  const remote = await prowlarrJson('/api/v1/indexer');
  const list = Array.isArray(remote) ? remote.filter((indexer) => indexer?.id) : [];
  if (!list.length) throw new Error('Prowlarr returned no indexers');

  let created = 0;
  let updated = 0;
  let disabled = 0;
  const seen = new Set();

  for (const indexer of list) {
    const remoteId = Number(indexer.id);
    seen.add(remoteId);
    const local = get("SELECT * FROM indexers WHERE type = 'prowlarr' AND prowlarr_id = ?", remoteId);
    const remoteOn = indexer.enable !== false;
    // A sync turns an indexer off when Prowlarr does, but it must not turn one
    // back on that was switched off here or quarantined after failures.
    const offHere = !!local && !local.enabled && local.last_error !== 'Disabled in Prowlarr';
    const enabled = remoteOn && !offHere ? 1 : 0;
    const lastError = remoteOn ? (offHere ? local.last_error : '') : 'Disabled in Prowlarr';
    const categories = bookCategories(indexer);

    if (!local) {
      run(
        `INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at, prowlarr_id)
         VALUES(?,?,?,?,?,?,?,?,?)`,
        indexer.name || `Prowlarr ${remoteId}`, 'prowlarr', '', '', categories, enabled, 25, now(), remoteId
      );
      created += 1;
      continue;
    }

    run('UPDATE indexers SET name = ?, enabled = ?, categories = ?, last_error = ? WHERE id = ?',
      indexer.name || local.name, enabled, categories || local.categories, lastError, local.id);
    updated += 1;
  }

  // An indexer deleted from Prowlarr must stop answering searches here.
  for (const local of all("SELECT * FROM indexers WHERE type = 'prowlarr'")) {
    if (seen.has(Number(local.prowlarr_id)) || !local.enabled) continue;
    run("UPDATE indexers SET enabled = 0, last_error = 'Removed from Prowlarr' WHERE id = ?", local.id);
    disabled += 1;
  }

  return { found: list.length, created, updated, disabled };
}

export async function searchProwlarr(indexer, query) {
  const { url } = prowlarrConfig();
  const results = await prowlarrJson('/api/v1/search', {
    query,
    indexerIds: indexer.prowlarr_id || undefined,
    type: 'search',
    categories: indexer.categories || undefined,
  });

  return (Array.isArray(results) ? results : []).map((item) => {
    const downloadUrl = authenticated(item.downloadUrl || item.magnetUrl || '', url);
    if (!downloadUrl) return null;
    const category = (item.categories || []).map((entry) => entry?.name).filter(Boolean).join(', ');
    return {
      title: item.title || '',
      size: Number(item.size) || 0,
      downloadUrl,
      guid: item.guid || downloadUrl,
      pubDate: item.publishDate || null,
      format: formatOf(`${item.title || ''} ${category}`),
      category,
      protocol: item.protocol === 'usenet' ? 'usenet' : item.protocol === 'torrent' ? 'torrent' : '',
      // The list shows these the way Prowlarr itself does: peers, language, quality.
      seeders: Number(item.seeders) || 0,
      leechers: Number(item.leechers) || 0,
      // A usenet indexer has no peers but does count how often a release was
      // taken, which answers the same question as seeders do.
      grabs: Number(item.grabs) || 0,
      language: Array.isArray(item.languages)
        ? item.languages.map((entry) => entry?.name || entry).filter(Boolean).join(', ')
        : (item.language || ''),
      quality: item.quality?.quality?.name || item.quality?.name || '',
      magnetUrl: item.magnetUrl || '',
      infoUrl: item.infoUrl || '',
      indexerId: indexer.id,
      indexerName: indexer.name,
      source: indexer.name,
    };
  }).filter(Boolean);
}
