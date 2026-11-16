// Readarr-compatible /api/v1 shim.
//
// Tools that speak *arr (Prowlarr's Readarr app type, dashboards, import
// scripts) cannot talk to our own API. This router answers the handful of
// resources those tools use — system status, root folders, quality and
// metadata profiles, author, book, and the indexer list Prowlarr syncs — with
// Readarr's field names.
//
// Reads are real. The only write is the indexer sync: Shelfarr queries Prowlarr
// directly, so the synced indexers are recorded for Prowlarr's bookkeeping and
// are never searched here. Everything else that writes is refused.
//
// The router is deliberately not mounted under the session guard: Readarr
// itself has no sessions, so callers authenticate with the app API key from
// Settings → General, `API_KEY` from the environment, or an API token via
// `X-Api-Key` or `?apikey=`. A browser session is also accepted, which makes
// the shim inspectable from the UI.
import express from 'express';
import { listTags } from './tags.js';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  all, get, run, now, findApiToken, touchApiToken, paths, getSettings, setSettings,
} from './db.js';
import { currentUser, appApiKeyMatches, presentedApiKey } from './auth.js';
import { listRoots, rootFor } from './roots.js';
import { listProfiles, defaultProfile } from './quality.js';
import { searchBooks } from './metadata.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const { version: APP_VERSION } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const START_TIME = new Date().toISOString();
const BUILD_TIME = (() => {
  try {
    return fs.statSync(new URL('../package.json', import.meta.url)).mtime.toISOString();
  } catch {
    return START_TIME;
  }
})();

export const readarr = express.Router();

// Clients POST indexers as JSON. The app API parses for itself, so this router
// does too rather than depending on where it happens to be mounted.
readarr.use(express.json({ limit: '1mb' }));

// ---------------- shared shapes ----------------

// Readarr clients mostly carry the quality id around; the names are for people.
const QUALITIES = [
  { key: 'epub', id: 1, name: 'EPUB' },
  { key: 'mobi', id: 2, name: 'MOBI' },
  { key: 'azw3', id: 3, name: 'AZW3' },
  { key: 'pdf', id: 4, name: 'PDF' },
  { key: 'fb2', id: 5, name: 'FB2' },
  { key: 'cbz', id: 6, name: 'CBZ' },
  { key: 'm4b', id: 7, name: 'M4B' },
  { key: 'mp3', id: 8, name: 'MP3' },
  { key: 'flac', id: 9, name: 'FLAC' },
  { key: 'unknown', id: 10, name: 'Unknown' },
];

const unknownQuality = QUALITIES[QUALITIES.length - 1];
const qualityFor = (format) => QUALITIES.find((q) => q.key === String(format || '').toLowerCase()) || unknownQuality;
const qualityResource = (quality) => ({
  id: quality.id,
  name: quality.name,
  source: 'shelfarr',
  resolution: 0,
  modifier: 'none',
});

const slug = (value) => String(value || '')
  .toLowerCase()
  .replace(/['’]/g, '')
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '');

// Readarr dates are ISO instants; our release_date is often just a year.
const instant = (value) => {
  if (!value) return null;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return `${text}T00:00:00Z`;
  return text;
};

const emptyStats = { bookFileCount: 0, bookCount: 0, availableBookCount: 0, totalBookCount: 0, sizeOnDisk: 0, percentOfBooks: 0 };

const AUTHOR_SELECT = `
  SELECT a.*,
    (SELECT COUNT(*) FROM books b WHERE b.author_id = a.id) AS book_count,
    (SELECT COUNT(*) FROM books b WHERE b.author_id = a.id
       AND EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = b.id)) AS available_count,
    (SELECT COUNT(*) FROM book_files f JOIN books b ON b.id = f.book_id WHERE b.author_id = a.id) AS file_count,
    (SELECT COALESCE(SUM(f.size), 0) FROM book_files f JOIN books b ON b.id = f.book_id
       WHERE b.author_id = a.id) AS size_on_disk
  FROM authors a`;

const BOOK_SELECT = `
  SELECT b.*, a.name AS author_name, a.sort_name AS author_sort_name,
    a.foreign_id AS author_foreign_id, a.monitored AS author_monitored,
    a.description AS author_description, a.image_url AS author_image_url,
    a.folder AS author_folder, a.quality_profile_id AS author_quality_profile_id,
    a.root_folder_id AS author_root_folder_id, a.monitor_policy AS author_monitor_policy,
    a.added_at AS author_added_at,
    (SELECT json_group_array(json_object('id', bf.id, 'path', bf.path, 'size', bf.size,
       'format', bf.format, 'added_at', bf.added_at))
       FROM book_files bf WHERE bf.book_id = b.id) AS files_json,
    (SELECT COUNT(*) FROM book_files bf WHERE bf.book_id = b.id) AS file_count,
    (SELECT COALESCE(SUM(bf.size), 0) FROM book_files bf WHERE bf.book_id = b.id) AS size_on_disk
  FROM books b JOIN authors a ON a.id = b.author_id`;

const defaultProfileId = () => defaultProfile()?.id ?? 0;

function authorResource(row, { withBooks = false } = {}) {
  const statistics = {
    bookFileCount: row.file_count ?? 0,
    bookCount: row.book_count ?? 0,
    availableBookCount: row.available_count ?? 0,
    totalBookCount: row.book_count ?? 0,
    sizeOnDisk: row.size_on_disk ?? 0,
    percentOfBooks: row.book_count ? Math.round((100 * (row.available_count ?? 0)) / row.book_count) : 0,
  };

  const resource = {
    id: row.id,
    authorMetadataId: row.id,
    status: 'continuing',
    ended: false,
    authorName: row.name,
    authorNameLastFirst: row.sort_name,
    sortName: row.sort_name,
    // Older clients read `name`; current Readarr uses authorName.
    name: row.name,
    foreignAuthorId: row.foreign_id,
    titleSlug: slug(row.name),
    overview: row.description || '',
    links: [],
    images: row.image_url ? [{ coverType: 'poster', url: row.image_url }] : [],
    path: row.folder || '',
    monitored: !!row.monitored,
    monitorNewItems: 'all',
    rootFolderPath: rootFor({ author: row }).path || '',
    qualityProfileId: row.quality_profile_id || defaultProfileId(),
    metadataProfileId: 1,
    added: instant(row.added_at),
    addOptions: {
      monitor: row.monitor_policy === 'none' ? 'none' : 'all',
      monitorNewItems: 'all',
      searchForMissingBooks: false,
    },
    statistics,
  };

  if (withBooks) {
    // Readarr embeds the author in each book here too; leaving it out makes some
    // clients show the author as blank when they only fetch the author resource.
    resource.books = all(`${BOOK_SELECT} WHERE b.author_id = ? ORDER BY COALESCE(b.release_date, '9999') ASC, b.sort_title`, row.id)
      .map((book) => bookResource(book));
  }

  return resource;
}

function bookResource(row, { nestedAuthor = true } = {}) {
  // Every format on the shelf, not just the first one: a client that syncs files
  // must see the MOBI beside the EPUB.
  let storedFiles = [];
  try {
    storedFiles = JSON.parse(row.files_json || '[]');
  } catch {
    storedFiles = [];
  }
  const files = storedFiles.map((file) => ({
    id: file.id,
    bookId: row.id,
    path: file.path,
    size: file.size || 0,
    quality: qualityResource(qualityFor(file.format)),
    qualityWeight: 0,
    dateAdded: instant(file.added_at),
  }));

  const resource = {
    id: row.id,
    title: row.title,
    titleSlug: slug(row.title),
    description: row.overview || '',
    releaseDate: instant(row.release_date),
    links: [],
    genres: row.series ? [row.series] : [],
    tags: [],
    added: instant(row.added_at),
    addOptions: { addType: 'automatic', searchForNewBook: false },
    remoteCover: row.cover_url || '',
    images: row.cover_url ? [{ coverType: 'cover', url: row.cover_url }] : [],
    foreignBookId: row.foreign_id,
    foreignEditionId: row.isbn || row.foreign_id,
    monitored: !!row.monitored,
    anyEditionOk: true,
    editions: [],
    authorId: row.author_id,
    authorTitle: row.author_name,
    bookFiles: files,
    statistics: {
      bookFileCount: row.file_count ?? files.length,
      totalBookCount: 1,
      sizeOnDisk: row.size_on_disk ?? 0,
      percentOfBooks: files.length ? 100 : 0,
    },
  };

  if (row.series) {
    resource.series = row.series;
    resource.seriesIndex = row.series_index || null;
  }

  if (nestedAuthor && row.author_name) {
    resource.author = authorResource({
      id: row.author_id,
      name: row.author_name,
      sort_name: row.author_sort_name,
      foreign_id: row.author_foreign_id,
      monitored: row.author_monitored,
      description: row.author_description,
      image_url: row.author_image_url,
      folder: row.author_folder,
      quality_profile_id: row.author_quality_profile_id,
      root_folder_id: row.author_root_folder_id,
      monitor_policy: row.author_monitor_policy,
      added_at: row.author_added_at,
      book_count: row.author_book_count,
      available_count: row.author_available_count,
      file_count: row.author_file_count,
      size_on_disk: row.author_size_on_disk,
    });
  }

  return resource;
}

function lookupResource(result) {
  return {
    id: 0,
    title: result.title,
    titleSlug: slug(result.title),
    description: result.overview || '',
    releaseDate: instant(result.releaseDate),
    links: [],
    genres: [],
    tags: [],
    added: null,
    addOptions: { addType: 'automatic', searchForNewBook: false },
    remoteCover: result.coverUrl || '',
    images: result.coverUrl ? [{ coverType: 'cover', url: result.coverUrl }] : [],
    foreignBookId: result.foreignId,
    foreignEditionId: result.foreignId,
    monitored: false,
    anyEditionOk: true,
    editions: [],
    authorId: 0,
    authorTitle: result.authorName || '',
    bookFiles: [],
    statistics: { bookFileCount: 0, totalBookCount: 1, sizeOnDisk: 0, percentOfBooks: 0 },
    author: {
      id: 0,
      authorMetadataId: 0,
      status: 'continuing',
      ended: false,
      authorName: result.authorName || '',
      authorNameLastFirst: result.authorName || '',
      foreignAuthorId: result.authorKey || '',
      titleSlug: slug(result.authorName),
      overview: '',
      links: [],
      images: [],
      path: '',
      monitored: false,
      monitorNewItems: 'all',
      qualityProfileId: defaultProfileId(),
      metadataProfileId: 1,
      added: null,
      addOptions: { monitor: 'none', monitorNewItems: 'all', searchForMissingBooks: false },
      statistics: { ...emptyStats },
    },
  };
}

function freeSpaceOf(folder) {
  try {
    const stats = fs.statfsSync(folder);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

// `?page=1&pageSize=50` is how Readarr pages lists; no pageSize means everything.
function paginate(req, rows) {
  const pageSize = Number(req.query.pageSize);
  if (!Number.isInteger(pageSize) || pageSize <= 0) return rows;
  const page = Number(req.query.page);
  const start = (Number.isInteger(page) && page > 0 ? page - 1 : 0) * pageSize;
  return rows.slice(start, start + pageSize);
}

// ---------------- api key ----------------

readarr.use((req, res, next) => {
  if (currentUser(req)) return next();

  const token = presentedApiKey(req);
  if (appApiKeyMatches(token)) return next();

  const row = token ? findApiToken(token) : null;
  if (!row) {
    const message = 'A valid API key is required. Send it as X-Api-Key: either the container\'s '
      + 'API_KEY or one created under Settings → Maintenance → API tokens.';
    return res.status(401).json({ message, description: message, error: message });
  }

  // The indexer sync is the only write here, and it needs a full-scope token so
  // a read-only token stays read-only.
  if (row.scope !== 'full' && !['GET', 'HEAD'].includes(req.method)) {
    const message = `This API token is read-only, so ${req.method} ${req.baseUrl}${req.path} is not allowed.`;
    return res.status(403).json({ message, description: message, error: message });
  }

  const seen = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (Date.now() - seen > 60_000) touchApiToken(row.id);
  next();
});

// ---------------- system ----------------

readarr.get('/system/status', (_req, res) => {
  res.json({
    appName: 'Readarr',
    instanceName: 'Shelfarr',
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    isDebug: false,
    isProduction: true,
    isAdmin: true,
    isUserInteractive: false,
    startupPath: __dirname,
    appData: paths.data,
    osName: process.platform,
    osVersion: os.release(),
    isNetCore: false,
    isLinux: process.platform === 'linux',
    isOsx: process.platform === 'darwin',
    isWindows: process.platform === 'win32',
    isDocker: fs.existsSync('/.dockerenv'),
    mode: 'console',
    branch: 'main',
    authentication: 'external',
    sqliteVersion: '3',
    migrationVersion: 1,
    urlBase: '',
    runtimeVersion: process.version,
    runtimeName: 'node',
    startTime: START_TIME,
    packageVersion: APP_VERSION,
    packageAuthor: 'Shelfarr',
    packageUpdateMechanism: 'docker',
    // Not Readarr fields, but they save a second request for a health check.
    bookCount: get('SELECT COUNT(*) AS n FROM books').n,
    authorCount: get('SELECT COUNT(*) AS n FROM authors').n,
    rootFolder: paths.library,
  });
});

// ---------------- root folders ----------------

readarr.get('/rootfolder', (_req, res) => {
  res.json(listRoots().map((root) => ({
    id: root.id,
    path: root.path,
    accessible: fs.existsSync(root.path),
    freeSpace: freeSpaceOf(root.path),
    unmappedFolder: null,
  })));
});

// ---------------- profiles ----------------

readarr.get('/qualityprofile', (_req, res) => {
  res.json(listProfiles().map((profile) => {
    const items = (profile.formats?.length ? profile.formats : ['epub']).map((format) => ({
      quality: qualityResource(qualityFor(format)),
      items: [],
      allowed: true,
    }));
    return {
      id: profile.id,
      name: profile.name,
      upgradeAllowed: !!profile.upgrade_allowed,
      cutoff: qualityFor(profile.cutoff).id,
      minFormatScore: 0,
      cutoffFormatScore: 0,
      minUpgradeFormatScore: 1,
      items,
      formatItems: [],
      language: { id: 1, name: 'English' },
    };
  }));
});

readarr.get('/metadataprofile', (_req, res) => {
  // Shelfarr has no metadata profiles: everything comes from Open Library with
  // a manual override on top, so one permissive profile describes it truthfully.
  res.json([{
    id: 1,
    name: 'Standard',
    minPopularity: 0,
    skipMissingDate: false,
    skipMissingIsbn: false,
    skipPartBooksAndEditions: false,
    skipSeriesSecondary: false,
    allowedLanguages: 'English',
    minPages: 0,
    ignored: [],
  }]);
});

// ---------------- lookup ----------------

readarr.get('/book/lookup', async (req, res) => {
  const term = String(req.query.term || req.query.q || '').trim();
  if (!term) return res.json([]);

  try {
    const results = await searchBooks(term);
    res.json(results.map(lookupResource));
  } catch (err) {
    const message = `The Open Library lookup failed: ${err.message}`;
    res.status(502).json({ message, description: message });
  }
});

// ---------------- authors ----------------

readarr.get('/author', (req, res) => {
  const rows = all(`${AUTHOR_SELECT} ORDER BY a.sort_name COLLATE NOCASE`);
  const filtered = String(req.query.monitored) === 'true' ? rows.filter((row) => row.monitored) : rows;
  const page = paginate(req, filtered);
  if (page !== filtered) res.set('X-Total-Count', String(filtered.length));
  res.json(page.map((row) => authorResource(row)));
});

readarr.get('/author/:id', (req, res) => {
  const row = get(`${AUTHOR_SELECT} WHERE a.id = ?`, req.params.id);
  if (!row) {
    const message = `Author ${req.params.id} was not found`;
    return res.status(404).json({ message, description: message });
  }
  res.json(authorResource(row, { withBooks: true }));
});

// ---------------- books ----------------

readarr.get('/book', (req, res) => {
  const authorId = Number(req.query.authorId);
  const rows = Number.isInteger(authorId) && authorId > 0
    ? all(`${BOOK_SELECT} WHERE b.author_id = ? ORDER BY COALESCE(b.release_date, '9999') ASC, b.sort_title`, authorId)
    : all(`${BOOK_SELECT} ORDER BY a.sort_name COLLATE NOCASE, COALESCE(b.release_date, '9999') ASC, b.sort_title`);

  const page = paginate(req, rows);
  if (page !== rows) res.set('X-Total-Count', String(rows.length));
  res.json(page.map((row) => bookResource(row)));
});

readarr.get('/book/:id', (req, res) => {
  const row = get(`${BOOK_SELECT} WHERE b.id = ?`, req.params.id);
  if (!row) {
    const message = `Book ${req.params.id} was not found`;
    return res.status(404).json({ message, description: message });
  }
  res.json(bookResource(row));
});

// ---------------- indexers ----------------

// Prowlarr's Readarr app type pushes its indexer list into whatever it is
// pointed at. Shelfarr reads Prowlarr directly (Settings → Prowlarr), so these
// resources are bookkeeping: recording them lets Prowlarr's sync recognise what
// it sent last time instead of re-adding it every pass. They are never searched.
const INDEXER_SCHEMA_FIELDS = [
  ['baseUrl', 'textbox', ''],
  ['apiPath', 'textbox', '/api'],
  ['apiKey', 'textbox', ''],
  ['categories', 'indexerCategories', []],
  ['additionalParameters', 'textbox', ''],
  ['minimumSeeders', 'number', 1],
  ['seedCriteria.seedRatio', 'number', null],
  ['seedCriteria.seedTime', 'number', null],
  ['seedCriteria.discographySeedTime', 'number', null],
  ['rejectBlocklistedTorrentHashesWhileGrabbing', 'checkbox', false],
];

// Prowlarr copies these names out of the schema and fills them in itself, so
// every one has to be present or the fields it sets are dropped.
function indexerSchema(implementation, protocol) {
  return {
    id: 0,
    name: implementation,
    implementationName: implementation,
    implementation,
    configContract: `${implementation}Settings`,
    infoLink: `https://wiki.servarr.com/readarr/supported#${implementation.toLowerCase()}`,
    message: { message: '', type: 'info' },
    tags: [],
    presets: [],
    enableRss: true,
    enableAutomaticSearch: true,
    enableInteractiveSearch: true,
    supportsRss: true,
    supportsSearch: true,
    protocol,
    priority: 25,
    downloadClientId: 0,
    fields: INDEXER_SCHEMA_FIELDS.map(([name, type, value], order) => ({
      order,
      name,
      label: name,
      value: Array.isArray(value) ? [...value] : value,
      type,
      advanced: order > 3,
      section: 'General',
      hidden: 'hidden',
    })),
  };
}

function storedIndexers() {
  try {
    const parsed = JSON.parse(getSettings().readarrIndexers || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveIndexers(list) {
  setSettings({ readarrIndexers: JSON.stringify(list) });
}

function fieldValue(body, name) {
  const fields = Array.isArray(body?.fields) ? body.fields : [];
  const found = fields.find((field) => field?.name === name);
  return found ? found.value : body?.[name];
}

/** Prowlarr's pushed indexer becomes a real searchable row, marked with its sync id. */
export function mirrorProwlarrIndexer(body) {
  const id = Number(body?.id);
  if (!id) return null;
  const implementation = String(body.implementation || body.name || '').toLowerCase();
  const type = implementation.includes('torznab') || body.protocol === 'torrent' ? 'torznab' : 'newznab';
  const url = String(fieldValue(body, 'baseUrl') || '').trim();
  const apiKey = String(fieldValue(body, 'apiKey') || '').trim();
  const rawCategories = fieldValue(body, 'categories');
  const categories = Array.isArray(rawCategories)
    ? rawCategories.map((item) => item?.id ?? item).filter(Boolean).join(',')
    : String(rawCategories || '7000,7020,3030');
  const enabled = body.enable === false ? 0 : 1;
  const existing = get('SELECT id FROM indexers WHERE prowlarr_id = ?', id);
  if (existing) {
    run('UPDATE indexers SET name = ?, type = ?, url = ?, api_key = ?, categories = ?, enabled = ?, priority = ? WHERE id = ?',
      body.name || 'Prowlarr', type, url, apiKey, categories, enabled, Number(body.priority) || 25, existing.id);
    return existing.id;
  }
  const info = run(
    `INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at, prowlarr_id)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    body.name || 'Prowlarr', type, url, apiKey, categories, enabled, Number(body.priority) || 25, now(), id
  );
  return Number(info.lastInsertRowid);
}

readarr.get('/tag', (_req, res) => {
  res.json(listTags().map((tag) => ({ id: tag.id, label: tag.name })));
});

readarr.get('/tag/detail', (_req, res) => {
  res.json(listTags().map((tag) => ({ id: tag.id, label: tag.name })));
});

readarr.get('/indexer/schema', (_req, res) => {
  // Prowlarr picks Newznab for usenet and Torznab for torrents and throws if
  // either is missing, so both are always offered.
  res.json([indexerSchema('Newznab', 'usenet'), indexerSchema('Torznab', 'torrent')]);
});

readarr.get('/indexer', (_req, res) => {
  res.json(storedIndexers());
});

// The Test button posts a throwaway indexer here. Prowlarr only looks at the
// status code, and Shelfarr has no indexer of its own to validate, so accept it
// rather than reporting a failure that has nothing behind it.
readarr.post('/indexer/test', (_req, res) => {
  res.json({});
});

readarr.get('/indexer/:id', (req, res) => {
  const indexer = storedIndexers().find((row) => Number(row.id) === Number(req.params.id));
  if (!indexer) {
    const message = `Indexer ${req.params.id} was not found`;
    return res.status(404).json({ message, description: message });
  }
  res.json(indexer);
});

readarr.post('/indexer', (req, res) => {
  const list = storedIndexers();
  const nextId = list.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
  const indexer = { ...(req.body || {}), id: nextId };
  list.push(indexer);
  saveIndexers(list);
  mirrorProwlarrIndexer(indexer);
  res.status(201).json(indexer);
});

readarr.put('/indexer/:id', (req, res) => {
  const list = storedIndexers();
  const index = list.findIndex((row) => Number(row.id) === Number(req.params.id));
  if (index < 0) {
    const message = `Indexer ${req.params.id} was not found`;
    return res.status(404).json({ message, description: message });
  }
  list[index] = { ...list[index], ...(req.body || {}), id: list[index].id };
  saveIndexers(list);
  mirrorProwlarrIndexer(list[index]);
  res.json(list[index]);
});

readarr.delete('/indexer/:id', (req, res) => {
  const id = Number(req.params.id);
  saveIndexers(storedIndexers().filter((row) => Number(row.id) !== id));
  run('DELETE FROM indexers WHERE prowlarr_id = ?', id);
  res.json({});
});

// ---------------- unsupported ----------------

// Anything else is a write, or a resource this shim does not model. Say so
// plainly instead of letting it fall through to the session-guarded API and
// come back as a confusing 401.
readarr.use((req, res) => {
  const message = `${req.method} ${req.baseUrl}${req.path} is not implemented. `
    + 'The Shelfarr Readarr shim answers system/status, rootfolder, qualityprofile, '
    + 'metadataprofile, tag, author, book and indexer over GET, and accepts the indexer '
    + 'sync that Prowlarr pushes.';
  res.status(req.method === 'GET' ? 404 : 501).json({ message, description: message });
});

export default readarr;
