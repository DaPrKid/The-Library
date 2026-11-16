import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  all, get, run, now, bool, db, getSettings, setSettings, logEvent, paths, createUser, findUserById,
  updateUserPassword, createApiToken, listApiTokens, deleteApiToken, appApiKey, rotateAppApiKey,
} from './db.js';
import { searchAuthors, getAuthorWorks, getAuthorInfo, getWorkDetails, searchBooks, sortName, findAuthorKey, findWorkKey, normalizeDate } from './metadata.js';
import { searchCatalogue } from './catalogue.js';
import { resolveCover, coverChoice } from './covers.js';
import { readCachedCover, storeCover } from './covercache.js';
import { keepMetadata } from './keep.js';
import { ensureAuthorSeries } from './seriesexpand.js';
import { catalogueRepairNeeded, pickSearchHit } from './repair.js';
import { scheduleEnrichment } from './enrich.js';
import { listWorkEditions } from './editionlist.js';
import { listTags, createTag, deleteTag, tagsFor, setTags, tagIdsForBook, indexersForTags } from './tags.js';
import { listMetadataProfiles, createMetadataProfile, updateMetadataProfile, deleteMetadataProfile, metadataRejection, profileForBook } from './metaprofiles.js';
import { testCalibre, calibreConfig } from './calibre.js';
import { cleanProse } from './prose.js';
import { wikipediaAuthor, wikidataCatalogue, googleBookInfo, normTitle } from './sources.js';
import { searchAll, testIndexer, isFormatAllowed, cleanQuery, clearQuarantine } from './indexers.js';
import { testClient, clientTypes } from './clients.js';
import { prowlarrStatus, syncProwlarr } from './prowlarr.js';
import { listProfiles, createProfile, updateProfile, deleteProfile, profileFor } from './quality.js';
import { belowMinimumScore } from './customscore.js';
import { listRoots, createRoot, updateRoot, deleteRoot, applyMonitorPolicy } from './roots.js';
import { listMappings, createMapping, updateMapping, deleteMapping } from './remotepaths.js';
import { listTargets, createTarget, updateTarget, deleteTarget, testTargets, notificationTypes } from './notifications.js';
import {
  listReleaseProfiles, createReleaseProfile, updateReleaseProfile, deleteReleaseProfile, releaseProfilesFor,
} from './releaseprofiles.js';
import {
  importAuthorWorks, enrichSeries, googleBooksFill, fillAuthorFromWikipedia,
  refreshStaleAuthors, authorRefreshStatus,
} from './authorrefresh.js';
import {
  parseImportList, previewImportList, applyImportList, existingLibrary,
  listImportSources, createImportSource, deleteImportSource, syncImportSource,
} from './importlists.js';
import { listCandidates, applyManualImport, adoptAsNew, importTargets, rematchBook } from './manual.js';
import { proposeMatch } from './propose.js';
import { readEpubCover } from './epub.js';
import { fetchEditions, applyEdition as pinEdition, preferredLanguage } from './editions.js';
import { grabRelease } from './grab.js';
import { persistenceReport } from './persistence.js';
import { healthIssues, noteClient } from './health.js';
import { runRssSync, rssStatus } from './rss.js';
import { runAutoSearch, automationState } from './autosearch.js';
import { embedBookMetadata } from './embed.js';
import { listBlocked, blockRelease, unblock } from './blocklist.js';
import {
  scanLibrary, organizeBook, organizeAll, startBackfill, backfillStatus, cancelBackfill,
  findDuplicates, seriesOverview, libraryBusy,
} from './library.js';
import { sendBookToKindle, sendTestNotification } from './notify.js';
import { runBackup, backupReport, verifyBackup, restoreBackup } from './backup.js';
import { pruneEmptyDirs } from './paths.js';

export const api = express.Router();
api.use(express.json({ limit: '1mb' }));

// The version comes from package.json so the UI never drifts from the release.
const { version: APP_VERSION } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const asInt = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const sanitizeFolder = (name) => String(name).replace(/[<>:"/\\|?*]/g, '').trim();
const sortTitleOf = (title) => String(title).toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/\s+/g, ' ').trim();
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  console.error(`[api] ${req.method} ${req.path}:`, err.message);
  if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
});

const adminOnly = (req, res, next) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Only an administrator can do that' });
  next();
};

const authorWithCounts = `
  SELECT a.*,
    (SELECT COUNT(*) FROM books b WHERE b.author_id = a.id) AS book_count,
    (SELECT COUNT(*) FROM book_files f JOIN books b ON b.id = f.book_id WHERE b.author_id = a.id) AS file_count
  FROM authors a`;

function bookRow(book) {
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id);
  // `file` stays the primary file so older screens keep working; `files` is every
  // format on the shelf, which is what an upgraded library actually holds.
  return {
    ...book,
    overview: cleanProse(book.overview || ''),
    monitored: !!book.monitored,
    file: files[0] || null,
    files,
    hasFile: files.length > 0,
    enrichment_status: book.enrichment_status || 'ready',
    tags: tagsFor('book', book.id),
  };
}

/** Books on the shelf: a file is in the library, or the book is monitored. Catalogue-only rows are not included. */
export function shelfBookCount() {
  return Number(get(`SELECT COUNT(*) AS n FROM books b
    WHERE b.monitored = 1 OR EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = b.id)`).n || 0);
}

export function catalogueBookCount() {
  return Number(get(`SELECT COUNT(*) AS n FROM books b
    WHERE b.monitored = 0 AND NOT EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = b.id)`).n || 0);
}

const bookWithFile = `
  SELECT b.*, a.name AS author_name,
    f.path AS file_path, f.size AS file_size, f.format AS file_format, f.added_at AS file_added_at
  FROM books b JOIN authors a ON a.id = b.author_id
  LEFT JOIN book_files f ON f.id = (SELECT id FROM book_files WHERE book_id = b.id ORDER BY id LIMIT 1)`;

// ---------------- status ----------------
api.get('/health', (_req, res) => {
  res.json({
    name: 'Shelfarr',
    version: APP_VERSION,
    time: new Date().toISOString(),
    persistence: persistenceReport(),
    counts: {
      authors: get('SELECT COUNT(*) AS n FROM authors').n,
      books: shelfBookCount(),
      catalogue: catalogueBookCount(),
      files: get('SELECT COUNT(*) AS n FROM book_files').n,
      queued: get("SELECT COUNT(*) AS n FROM queue WHERE status IN ('queued','downloading')").n,
    },
  });
});

// ---------------- authors ----------------
api.get('/authors', (_req, res) => {
  const authors = all(`${authorWithCounts} ORDER BY a.sort_name COLLATE NOCASE`);
  res.json(authors.map((a) => ({ ...a, monitored: !!a.monitored })));
});

api.get('/authors/lookup', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  const results = await searchAuthors(q);
  const existing = new Set(all('SELECT foreign_id FROM authors').map((r) => r.foreign_id));
  res.json(results.map((r) => ({ ...r, alreadyAdded: existing.has(r.foreignId) })));
}));

api.get('/authors/:id', (req, res) => {
  const author = get(`${authorWithCounts} WHERE a.id = ?`, req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const books = all(`${bookWithFile} WHERE b.author_id = ? ORDER BY COALESCE(b.release_date, '9999') ASC, b.sort_title`, req.params.id);
  res.json({
    ...author,
    description: cleanProse(author.description || ''),
    monitored: !!author.monitored,
    books: books.map(bookRow),
  });
});

api.post('/authors', adminOnly, wrap(async (req, res) => {
  const {
    foreignId, name, monitored = true,
    qualityProfileId = null, rootFolderId = null, monitorPolicy = 'all',
  } = req.body || {};
  if (!foreignId || !name) return res.status(400).json({ error: 'foreignId and name are required' });
  if (get('SELECT id FROM authors WHERE foreign_id = ?', foreignId)) {
    return res.status(409).json({ error: 'Author is already in the library' });
  }

  let works = [];
  let warning = null;
  try {
    works = await getAuthorWorks(foreignId);
  } catch (err) {
    warning = `Author added, but fetching their bibliography failed: ${err.message}`;
  }

  const policy = ['all', 'future', 'missing', 'none'].includes(monitorPolicy) ? monitorPolicy : 'all';
  const info = run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at, quality_profile_id, root_folder_id, monitor_policy) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    foreignId, name, sortName(name), req.body.description || '', req.body.imageUrl || '',
    bool(monitored), path.join(getSettings().rootFolder, name.replace(/[<>:"/\\|?*]/g, '')),
    now(), qualityProfileId ? Number(qualityProfileId) : null,
    rootFolderId ? Number(rootFolderId) : null, policy
  );
  const authorId = Number(info.lastInsertRowid);
  const insertBook = 'INSERT OR IGNORE INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)';
  for (const work of works) {
    run(insertBook, authorId, work.foreignId, work.title, work.sortTitle, work.releaseDate,
      work.overview || '', work.coverUrl || '', bool(monitored), 'wanted', now());
  }
  // A policy other than `all` decides which of those books are actually wanted.
  if (policy !== 'all') applyMonitorPolicy(authorId, policy);
  logEvent('authorAdded', name, `Added author with ${works.length} book${works.length === 1 ? '' : 's'}`, null);
  await fillAuthorFromWikipedia(authorId, name);
  res.status(201).json({ id: authorId, booksAdded: works.length, warning });
}));

api.put('/authors/:id', adminOnly, (req, res) => {
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const monitored = req.body.monitored === undefined ? !!author.monitored : !!req.body.monitored;
  run('UPDATE authors SET monitored = ? WHERE id = ?', bool(monitored), author.id);
  if (req.body.monitorBooks) run('UPDATE books SET monitored = ? WHERE author_id = ?', bool(monitored), author.id);
  if (req.body.qualityProfileId !== undefined) {
    run('UPDATE authors SET quality_profile_id = ? WHERE id = ?',
      req.body.qualityProfileId ? Number(req.body.qualityProfileId) : null, author.id);
  }
  if (req.body.rootFolderId !== undefined) {
    run('UPDATE authors SET root_folder_id = ? WHERE id = ?',
      req.body.rootFolderId ? Number(req.body.rootFolderId) : null, author.id);
  }
  if (req.body.releaseProfileId !== undefined) {
    run('UPDATE authors SET release_profile_id = ? WHERE id = ?',
      req.body.releaseProfileId ? Number(req.body.releaseProfileId) : null, author.id);
  }
  if (req.body.monitorPolicy !== undefined) {
    const policy = ['all', 'future', 'missing', 'none'].includes(req.body.monitorPolicy) ? req.body.monitorPolicy : 'all';
    run('UPDATE authors SET monitor_policy = ? WHERE id = ?', policy, author.id);
    applyMonitorPolicy(author.id, policy);
  }
  const row = get(`${authorWithCounts} WHERE a.id = ?`, author.id);
  res.json({ ...row, monitored: !!row.monitored });
});

api.delete('/authors/:id', adminOnly, (req, res) => {
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  if (req.query.deleteFiles === 'true') {
    for (const file of all('SELECT f.path FROM book_files f JOIN books b ON b.id = f.book_id WHERE b.author_id = ?', author.id)) {
      try { fs.rmSync(file.path, { force: true }); } catch { /* ignore */ }
    }
    const folder = path.join(getSettings().rootFolder, author.folder || author.name);
    if (folder.startsWith(getSettings().rootFolder) && fs.existsSync(folder)) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }
  run('DELETE FROM authors WHERE id = ?', author.id);
  logEvent('authorDeleted', author.name, 'Removed author from the library');
  res.json({ ok: true });
});

/** Pull the author's current bibliography and biography from Open Library. */
api.post('/authors/:id/refresh', adminOnly, wrap(async (req, res) => {
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const imported = await importAuthorWorks(author, !!author.monitored);
  if (!imported.key) {
    return res.status(502).json({ error: `Could not find ${author.name} on Open Library — check the name` });
  }
  const details = await getAuthorInfo(imported.key);
  if (details) {
    run('UPDATE authors SET description = COALESCE(NULLIF(?, \'\'), description), image_url = COALESCE(NULLIF(?, \'\'), image_url) WHERE id = ?',
      details.description || '', details.imageUrl || '', author.id);
  }
  await fillAuthorFromWikipedia(author.id, author.name);

  const grouped = await enrichSeries(author.id);
  const added = imported.added;
  logEvent('authorUpdated', author.name, `Refreshed bibliography: ${added} new book${added === 1 ? '' : 's'}${grouped.series ? `, ${grouped.series} in series` : ''}`);
  res.json({
    ok: true, added, key: imported.key,
    seriesGrouped: grouped.series, seriesPending: grouped.pending,
    author: get(`${authorWithCounts} WHERE a.id = ?`, author.id),
  });
}));

/** Search the monitored books of one author that still have no file. */
api.post('/authors/:id/search', adminOnly, wrap(async (req, res) => {
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const books = all(
    `${bookWithFile} WHERE b.author_id = ? AND b.monitored = 1 AND f.path IS NULL LIMIT 8`,
    author.id
  );
  let grabbed = 0;
  const errors = [];
  for (const book of books) {
    try {
      const profile = profileFor({ book, author });
      const { releases, errors: searchErrors } = await searchAll(indexerRows(), cleanQuery(book.title), {
        profile,
        settings: getSettings(),
        mediaType: book.media_type || 'ebook',
        language: preferredLanguage(book),
        releaseProfiles: releaseProfilesFor({ book, author }),
      });
      const eligible = releases.filter((release) => !belowMinimumScore(release, profile));
      if (eligible[0]) {
        await grabRelease(book.id, eligible[0], null);
        grabbed += 1;
      }
      for (const err of searchErrors) errors.push(`${book.title}: ${err.error}`);
    } catch (err) {
      errors.push(`${book.title}: ${err.message}`);
    }
  }
  res.json({ checked: books.length, grabbed, errors: errors.slice(0, 5) });
}));

// ---------------- books ----------------
api.get('/books', (req, res) => {
  const { filter = 'all', authorId } = req.query;
  const clauses = [];
  const params = [];
  if (authorId) { clauses.push('b.author_id = ?'); params.push(authorId); }
  if (filter === 'wanted') {
    clauses.push("(b.monitored = 1 AND f.id IS NULL AND b.status IN ('wanted','missing'))");
  } else if (filter === 'available') {
    clauses.push('f.id IS NOT NULL');
  } else if (filter === 'downloading') {
    clauses.push("b.status = 'downloading'");
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = all(`${bookWithFile} ${where} ORDER BY COALESCE(b.release_date,'9999') ASC`, ...params);
  res.json(rows.map(bookRow));
});

api.get('/books/editions', wrap(async (req, res) => {
  const work = String(req.query.work || '').trim();
  if (!work) return res.json([]);
  res.json(await listWorkEditions(work));
}));

api.get('/books/lookup', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  const results = await searchCatalogue(q);
  const have = new Map();
  for (const row of all('SELECT foreign_id, media_type FROM books')) {
    if (!have.has(row.foreign_id)) have.set(row.foreign_id, new Set());
    have.get(row.foreign_id).add(row.media_type || 'ebook');
  }
  res.json(results.map((r) => ({
    ...r,
    alreadyAdded: have.get(r.foreignId)?.has('ebook') || false,
    audiobookAdded: have.get(r.foreignId)?.has('audiobook') || false,
  })));
}));

/** Add a single book; its author is created on the way if needed. */
api.post('/books', adminOnly, wrap(async (req, res) => {
  const {
    foreignId, title, authorKey, authorName, releaseDate = null,
    coverUrl = '', overview = '', monitored = true, searchNow = false,
    mediaType = 'ebook', qualityProfileId = null, rootFolderId = null,
    edition = null,
  } = req.body || {};
  if (!foreignId || !title) return res.status(400).json({ error: 'foreignId and title are required' });

  let author = authorKey ? get('SELECT * FROM authors WHERE foreign_id = ?', authorKey) : null;
  let authorCreated = false;
  if (!author) {
    const name = String(authorName || '').trim();
    if (!name) return res.status(400).json({ error: 'authorName is required when the author is new' });
    const info = run(
      'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
      authorKey || `local-${Date.now()}`, name, sortName(name), '', '',
      0, path.join(getSettings().rootFolder, sanitizeFolder(name)), now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
    authorCreated = true;
    logEvent('authorAdded', name, 'Added author with a single book');
  }

  const shelf = mediaType === 'audiobook' ? 'audiobook' : 'ebook';
  const duplicate = get(
    'SELECT * FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = ?',
    author.id, foreignId, shelf
  );
  if (duplicate) {
    return res.status(409).json({ error: `“${duplicate.title}” is already in the library`, bookId: duplicate.id });
  }

  const info = run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at, media_type, quality_profile_id, root_folder_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    author.id, foreignId, title, sortTitleOf(title), releaseDate, overview, coverUrl, bool(monitored), 'wanted', now(),
    shelf,
    qualityProfileId ? Number(qualityProfileId) : null,
    rootFolderId ? Number(rootFolderId) : null
  );
  const bookId = Number(info.lastInsertRowid);
  logEvent('bookAdded', title, `Added to ${author.name}`, bookId);

  // The printing chosen in the add dialog is applied now. Description, series
  // and the author biography are filled in after this response.
  const chosen = edition && typeof edition === 'object' ? edition : null;
  if (chosen) {
    run(`UPDATE books SET edition_key = ?, publisher = ?, page_count = ?, isbn = ?, language = ?,
        cover_url = COALESCE(NULLIF(?, ''), cover_url), narrator = ?, duration = ?,
        release_date = COALESCE(?, release_date), cover_checked = 1 WHERE id = ?`,
    chosen.sourceKey || null, chosen.publisher || null, chosen.pages || chosen.pageCount || null,
    chosen.isbn || null, chosen.language || null, chosen.coverUrl || '',
    chosen.narrator || null, chosen.duration || null, chosen.publishDate || chosen.year || null, bookId);
  }
  run("UPDATE books SET enrichment_status = 'pending' WHERE id = ?", bookId);

  if (authorCreated) {
    run("UPDATE authors SET monitored = 0, monitor_policy = 'none' WHERE id = ?", author.id);
  }
  scheduleEnrichment(bookId);
  if (searchNow) {
    setTimeout(() => {
      searchBookNow(bookId).catch((err) => console.error('[add]', err.message));
    }, 0);
  }

  res.status(201).json({
    id: bookId, authorId: author.id, authorCreated, booksAdded: 0,
    monitored: !!monitored, queued: null, warning: null, pending: true,
  });
}));

async function searchBookNow(bookId) {
  const created = get(`${bookWithFile} WHERE b.id = ?`, bookId);
  if (!created) return;
  const author = get('SELECT * FROM authors WHERE id = ?', created.author_id);
  const meta = profileForBook(created, author);
  const reason = metadataRejection(meta, created);
  if (reason) {
    run('UPDATE books SET last_search_reason = ? WHERE id = ?', reason, bookId);
    return;
  }
  const settings = getSettings();
  const tagged = indexersForTags(indexerRows().map((row) => ({ ...row, tagIds: tagsFor('indexer', row.id).map((tag) => tag.id) })), tagIdsForBook(created));
  const { releases, errors } = await searchAll(tagged, cleanQuery(created.title), {
    profile: profileFor({ book: created }),
    settings,
    mediaType: created.media_type || 'ebook',
    releaseProfiles: releaseProfilesFor({ book: created, author }),
  });
  const profile = profileFor({ book: created });
  const eligible = releases.filter((release) => !belowMinimumScore(release, profile));
  if (eligible.length) await grabRelease(bookId, eligible[0], null);
  else if (releases.length) {
    run('UPDATE books SET last_search_reason = ? WHERE id = ?',
      `Below the minimum custom format score of ${Number(profile?.details?.minScore) || 0}`, bookId);
  } else if (errors.length) run('UPDATE books SET last_search_reason = ? WHERE id = ?', errors[0].error, bookId);
}

api.get('/books/:id/series', wrap(async (req, res) => {
  const book = get('SELECT * FROM books WHERE id = ?', req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  await ensureAuthorSeries(book.author_id).catch(() => {});
  const fresh = get('SELECT * FROM books WHERE id = ?', book.id);
  const name = String(fresh?.series || book.series || '').trim();
  if (!name) return res.json({ series: '', books: [] });
  const rows = all(`${bookWithFile} WHERE b.author_id = ? AND b.series = ? ORDER BY b.title`, book.author_id, name);
  res.json({
    series: name,
    seriesBy: rows.find((row) => row.series_by)?.series_by || '',
    books: rows.map(bookRow),
  });
}));

api.post('/books/:id/rematch', adminOnly, wrap(async (req, res) => {
  const updated = await rematchBook(req.params.id, req.body || {});
  res.json(bookRow(get(`${bookWithFile} WHERE b.id = ?`, updated.id)));
}));

api.get('/books/:id', wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  // The first look at a book whose cover was never chosen (or was queued again
  // after the designated-edition rule) resolves it before the page draws.
  // Stored fields are returned immediately. A cover that still needs a lookup
  // is fetched afterwards, so a slow VPN cannot blank the page.
  if (book.enrichment_status !== 'pending' && !book.metadata_locked && book.cover_checked !== 2 && book.cover_checked !== 1) {
    setTimeout(() => resolveCover(book.id).catch(() => {}), 0);
  }
  res.json(bookRow(book));
}));

/** Fill in a book's description and cover from its Open Library work record. */
api.post('/books/:id/refresh', adminOnly, wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const repair = catalogueRepairNeeded(book);
  if (repair) {
    const found = await searchBooks(`${book.author_name} ${book.title.replace(/_/g, ' ')}`).catch(() => []);
    const hit = pickSearchHit(book, found);
    if (hit?.foreignId) {
      const clash = get(
        'SELECT id FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = ? AND id <> ?',
        book.author_id, hit.foreignId, book.media_type || 'ebook', book.id
      );
      if (!clash) run('UPDATE books SET foreign_id = ?, title = ?, sort_title = ? WHERE id = ?',
        hit.foreignId, hit.title, hit.title.toLowerCase().replace(/^(the|a|an)\s+/, ''), book.id);
    }
  }
  let info = await getWorkDetails(get('SELECT foreign_id FROM books WHERE id = ?', book.id)?.foreign_id);
  if (!info) {
    const key = await findWorkKey(book.title, book.author_name).catch(() => '');
    if (key) {
      info = await getWorkDetails(key);
      // Do not re-point this row at a work another row already holds.
      const clash = get(
        'SELECT id FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = ? AND id <> ?',
        book.author_id, key, book.media_type || 'ebook', book.id
      );
      if (info && !clash) run('UPDATE books SET foreign_id = ? WHERE id = ?', key, book.id);
    }
  }
  if (!info) {
    const stored = get(`${bookWithFile} WHERE b.id = ?`, book.id);
    return res.json({ ...bookRow(stored), refreshWarning: 'The catalogue did not answer. Stored details were kept.' });
  }
  const kept = keepMetadata(book, info, { locked: !!book.metadata_locked });

  const pinnedCover = book.edition_key
    ? (get('SELECT cover_url FROM book_editions WHERE book_id = ? AND source_key = ?', book.id, book.edition_key)?.cover_url || '')
    : '';
  // The designated edition's scan, or the printing that was pinned. Not the
  // first image someone uploaded to the work.
  const picked = coverChoice({
    byHand: book.cover_checked === 2,
    pinnedCover,
    designatedCover: info.coverUrl || '',
    current: book.cover_url || '',
  });
  const byHand = book.cover_checked === 2 || book.metadata_locked;
  const cover = byHand ? keepMetadata(book, {}).cover_url : (picked || kept.cover_url);
  run(`UPDATE books SET overview = ?, cover_url = ?, release_date = ?, series = ?, series_index = ?,
      series_ref = ?, publisher = ?, isbn = ?, series_checked = 1, cover_checked = ? WHERE id = ?`,
    kept.overview, cover, kept.release_date, kept.series, kept.series_index, kept.series_ref,
    kept.publisher, kept.isbn,
    byHand ? 2 : (cover ? 1 : book.cover_checked || 0), book.id);
  if (repair && info.title) {
    run('UPDATE books SET title = ?, sort_title = ? WHERE id = ?',
      kept.title, kept.title.toLowerCase().replace(/^(the|a|an)\s+/, ''), book.id);
  }
  // A pinned printing already recorded its publisher and ISBN. Filling those
  // from a different edition would undo the pin. With no pin, the designated
  // edition (the same one as the cover) supplies them.
  if (!book.edition_key) {
    applyEdition(book.id, {
      publisher: info.publisher,
      pageCount: info.pageCount,
      isbn: info.isbn,
      language: info.language,
      publishDate: info.publishDate,
    }, !!book.metadata_locked);
  }
  if (!info.overview) await googleBooksFill(book, book.author_name);
  if (!book.metadata_locked && book.cover_checked !== 2) {
    const current = get('SELECT cover_url FROM books WHERE id = ?', book.id)?.cover_url || '';
    if (!current || repair) await resolveCover(book.id).catch(() => {});
  }
  await ensureAuthorSeries(book.author_id).catch(() => {});

  // Keep the file's own metadata in step with what the library just learned.
  let fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  if (fresh?.file_path) {
    await embedBookMetadata(fresh, fresh.file_path);
    fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  }
  res.json(bookRow(fresh));
}));

/**
 * Edition fields are per-printing, so they are merged in separately from the
 * work record. A locked book only ever gains missing values.
 */
function applyEdition(bookId, edition, locked) {
  if (!edition) return;
  if (locked) {
    run(`UPDATE books SET publisher = COALESCE(NULLIF(publisher, ''), ?), page_count = COALESCE(page_count, ?),
           isbn = COALESCE(NULLIF(isbn, ''), ?), language = COALESCE(NULLIF(language, ''), ?) WHERE id = ?`,
      edition.publisher || '', edition.pageCount ?? null, edition.isbn || '', edition.language || '', bookId);
    return;
  }
  run(`UPDATE books SET publisher = COALESCE(NULLIF(?, ''), publisher), page_count = COALESCE(?, page_count),
         isbn = COALESCE(NULLIF(?, ''), isbn), language = COALESCE(NULLIF(?, ''), language),
         release_date = COALESCE(release_date, ?) WHERE id = ?`,
    edition.publisher || '', edition.pageCount ?? null, edition.isbn || '', edition.language || '',
    edition.publishDate || null, bookId);
}

/** Write the book's metadata into the file it already has. */
api.post('/books/:id/embed', adminOnly, wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book?.file_path) return res.status(404).json({ error: 'This book has no file' });
  res.json(await embedBookMetadata(book, book.file_path));
}));

/** Any field a person can fix by hand, plus the lock that protects those fixes. */
api.put('/books/:id', adminOnly, wrap(async (req, res) => {
  const book = get('SELECT * FROM books WHERE id = ?', req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const body = req.body || {};
  const text = (value) => (value === null || value === undefined || String(value).trim() === '' ? null : String(value).trim());

  if (body.monitored !== undefined) run('UPDATE books SET monitored = ? WHERE id = ?', bool(body.monitored), book.id);
  if (body.metadata_locked !== undefined) run('UPDATE books SET metadata_locked = ? WHERE id = ?', bool(body.metadata_locked), book.id);
  // Per-book overrides: the profile to hunt in, the shelf it lives on, and
  // whether it is an ebook or an audiobook.
  if (body.quality_profile_id !== undefined) {
    run('UPDATE books SET quality_profile_id = ? WHERE id = ?',
      body.quality_profile_id ? Number(body.quality_profile_id) : null, book.id);
  }
  if (body.root_folder_id !== undefined) {
    run('UPDATE books SET root_folder_id = ? WHERE id = ?',
      body.root_folder_id ? Number(body.root_folder_id) : null, book.id);
  }
  if (body.release_profile_id !== undefined) {
    run('UPDATE books SET release_profile_id = ? WHERE id = ?',
      body.release_profile_id ? Number(body.release_profile_id) : null, book.id);
  }
  if (body.media_type !== undefined) {
    const nextShelf = body.media_type === 'audiobook' ? 'audiobook' : 'ebook';
    const clash = get(
      'SELECT id FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = ? AND id <> ?',
      book.author_id, book.foreign_id, nextShelf, book.id
    );
    if (clash) return res.status(409).json({ error: 'This work is already on the shelf in that format' });
    run('UPDATE books SET media_type = ? WHERE id = ?', nextShelf, book.id);
  }

  const changes = {};
  if (body.title !== undefined) {
    const title = text(body.title);
    if (!title) return res.status(400).json({ error: 'Title cannot be empty' });
    changes.title = title;
    changes.sort_title = sortTitleOf(title);
  }
  if (body.series !== undefined) changes.series = text(body.series);
  if (body.series_index !== undefined) changes.series_index = text(body.series_index);
  if (body.release_date !== undefined) changes.release_date = normalizeDate(text(body.release_date));
  if (body.overview !== undefined) changes.overview = text(body.overview) || '';
  if (body.cover_url !== undefined) {
    changes.cover_url = text(body.cover_url) || '';
    // Chosen by hand, so the cover resolver must leave it alone.
    changes.cover_checked = 2;
  }
  if (body.publisher !== undefined) changes.publisher = text(body.publisher);
  if (body.language !== undefined) changes.language = text(body.language);
  if (body.isbn !== undefined) changes.isbn = text(body.isbn);
  if (body.page_count !== undefined) {
    const pages = Number(body.page_count);
    changes.page_count = Number.isFinite(pages) && pages > 0 ? Math.round(pages) : null;
  }

  if (Object.keys(changes).length) {
    const assignments = Object.keys(changes).map((key) => `${key} = ?`).join(', ');
    run(`UPDATE books SET ${assignments} WHERE id = ?`, ...Object.values(changes), book.id);
    logEvent('bookEdited', changes.title || book.title, `Edited ${Object.keys(changes).join(', ')} by hand`, book.id);
  }

  // The file should match the corrected record, not the other way round.
  let fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  if (fresh?.file_path && Object.keys(changes).length) {
    await embedBookMetadata(fresh, fresh.file_path);
    fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  }
  res.json(bookRow(fresh));
}));

/** Monitor or unmonitor a whole series without one request per book. */
api.post('/books/monitor', adminOnly, (req, res) => {
  const ids = Array.isArray(req.body.ids)
    ? req.body.ids.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    : [];
  if (!ids.length) return res.status(400).json({ error: 'No books selected' });
  const monitored = req.body.monitored !== false;
  run(`UPDATE books SET monitored = ? WHERE id IN (${ids.map(() => '?').join(', ')})`,
    bool(monitored), ...ids);
  res.json({ ids, monitored, updated: ids.length });
});

api.delete('/books/:id', adminOnly, wrap(async (req, res) => {
  const book = get('SELECT * FROM books WHERE id = ?', req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const file = get('SELECT * FROM book_files WHERE book_id = ?', book.id);
  run('DELETE FROM books WHERE id = ?', book.id);
  if (file && req.query.deleteFiles === 'true') {
    try { fs.rmSync(file.path, { force: true }); } catch { /* already gone */ }
    await pruneEmptyDirs(path.dirname(file.path), getSettings().rootFolder);
  }
  res.json({ ok: true });
}));

api.delete('/books/:id/file', adminOnly, (req, res) => {
  const file = get('SELECT * FROM book_files WHERE book_id = ?', req.params.id);
  if (!file) return res.status(404).json({ error: 'Book has no file' });
  try { fs.rmSync(file.path, { force: true }); } catch { /* ignore */ }
  run('DELETE FROM book_files WHERE id = ?', file.id);
  run("UPDATE books SET status = 'wanted' WHERE id = ?", req.params.id);
  logEvent('fileDeleted', null, `Deleted ${path.basename(file.path)}`, Number(req.params.id));
  res.json({ ok: true });
});

api.get('/books/:id/cover', wrap(async (req, res) => {
  const book = get('SELECT * FROM books WHERE id = ?', req.params.id);
  if (!book) return res.status(404).end();
  const send = (bytes, type) => {
    res.setHeader('content-type', type);
    res.setHeader('cache-control', 'private, max-age=86400');
    res.end(bytes);
  };
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id', book.id);
  for (const file of files) {
    if (String(file.format).toLowerCase() !== 'epub' || !fs.existsSync(file.path)) continue;
    const cover = readEpubCover(file.path);
    if (!cover) continue;
    return send(cover.bytes, cover.mime);
  }
  const remote = String(book.cover_url || '');
  if (!/^https?:\/\//i.test(remote)) return res.status(404).end();
  const cached = readCachedCover(remote);
  if (cached) return send(cached.bytes, cached.type);
  try {
    const stored = await storeCover(remote);
    return send(stored.bytes, stored.type);
  } catch {
    return res.status(404).end();
  }
}));

api.get('/books/:id/file', (req, res) => {
  // A book can hold several formats now, so a specific one can be asked for.
  const file = req.query.fileId
    ? get('SELECT * FROM book_files WHERE id = ? AND book_id = ?', Number(req.query.fileId), Number(req.params.id))
    : get('SELECT * FROM book_files WHERE book_id = ? ORDER BY id LIMIT 1', req.params.id);
  if (!file || !fs.existsSync(file.path)) return res.status(404).json({ error: 'File not found on disk' });
  res.download(file.path, path.basename(file.path));
});

// ---------------- search + grab ----------------
function indexerRows() {
  return all('SELECT * FROM indexers WHERE enabled = 1 ORDER BY priority ASC, name COLLATE NOCASE');
}

api.get('/books/:id/releases', wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const settings = getSettings();
  const author = get('SELECT * FROM authors WHERE id = ?', book.author_id);
  const profile = profileFor({ book, author });
  const query = String(req.query.q || '').trim() || cleanQuery(book.title);
  const releaseProfiles = releaseProfilesFor({ book, author });
  const { releases, errors, rejections } = await searchAll(indexerRows(), query, {
    profile,
    settings,
    mediaType: book.media_type || 'ebook',
    language: preferredLanguage(book),
    releaseProfiles,
  });
  res.json({
    book: { id: book.id, title: book.title, author: book.author_name },
    query,
    releases,
    // Rejections say why a release was skipped instead of only how many were.
    rejected: rejections.length,
    rejections,
    releaseProfiles: releaseProfiles.map((row) => ({ id: row.id, name: row.name })),
    profile: profile ? { id: profile.id, name: profile.name } : null,
    errors,
  });
}));

api.post('/releases/grab', adminOnly, wrap(async (req, res) => {
  try {
    const row = await grabRelease(req.body?.bookId, req.body?.release, req.body?.clientId);
    res.status(201).json(row);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, queueId: err.queueId });
    throw err;
  }
}));

// ---------------- queue ----------------
api.get('/queue', (_req, res) => {
  const rows = all(`
    SELECT q.*, c.name AS client_name, c.type AS client_type, b.cover_url
    FROM queue q
    LEFT JOIN clients c ON c.id = q.client_id
    LEFT JOIN books b ON b.id = q.book_id
    WHERE q.status IN ('queued','downloading','failed')
    ORDER BY q.id DESC`);
  res.json(rows);
});

api.delete('/queue/:id', adminOnly, wrap(async (req, res) => {
  const row = get('SELECT * FROM queue WHERE id = ?', req.params.id);
  if (!row) return res.status(404).json({ error: 'Queue item not found' });
  const client = row.client_id ? get('SELECT * FROM clients WHERE id = ?', row.client_id) : null;
  if (client && row.status !== 'imported') {
    const { removeFromClient } = await import('./clients.js');
    await removeFromClient(row, client);
  }
  // Blocking has to mean something: the guid goes on a list that every grab and
  // every search result is checked against, so the release cannot come back.
  if (req.query.blocklist === 'true') {
    blockRelease({
      guid: row.guid || row.download_url || `queue-${row.id}`,
      title: row.title, bookId: row.book_id, bookTitle: row.book_title,
    });
  }
  run('DELETE FROM queue WHERE id = ?', row.id);
  if (row.book_id) {
    run("UPDATE books SET status = 'wanted' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_files WHERE book_id = ?)", row.book_id, row.book_id);
  }
  logEvent('queueRemoved', row.book_title, `Removed ${row.title} from the queue`, row.book_id);
  res.json({ ok: true });
}));

api.post('/queue/:id/import', adminOnly, wrap(async (req, res) => {
  const row = get('SELECT * FROM queue WHERE id = ?', req.params.id);
  if (!row) return res.status(404).json({ error: 'Queue item not found' });
  if (!row.download_path) return res.status(400).json({ error: 'Download has no local path yet' });
  const { tickQueue } = await import('./queue.js');
  run("UPDATE queue SET status = 'downloading', progress = 99, updated_at = ? WHERE id = ?", now(), row.id);
  await tickQueue();
  res.json(get('SELECT * FROM queue WHERE id = ?', row.id));
}));

// ---------------- history ----------------
api.get('/history', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  res.json(all('SELECT * FROM history ORDER BY created_at DESC LIMIT ?', limit));
});

// ---------------- calendar ----------------
api.get('/calendar', (req, res) => {
  const start = String(req.query.start || new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10));
  const end = String(req.query.end || new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10));
  const rows = all(`${bookWithFile} WHERE b.release_date IS NOT NULL AND b.release_date >= ? AND b.release_date <= ?
    ORDER BY b.release_date ASC`, start, end);
  const grouped = {};
  for (const row of rows.map(bookRow)) {
    const key = row.release_date.slice(0, 10);
    (grouped[key] ||= []).push(row);
  }
  res.json({ start, end, days: Object.entries(grouped).map(([date, books]) => ({ date, books })) });
});

// ---------------- indexers ----------------
api.get('/indexers', (_req, res) => {
  res.json(all('SELECT * FROM indexers ORDER BY priority ASC, name COLLATE NOCASE').map((i) => ({ ...i, enabled: !!i.enabled })));
});

api.post('/indexers', adminOnly, (req, res) => {
  const {
    name, type = 'newznab', url = '', apiKey = '', categories = '7000,7020',
    categoriesAudiobook = '', enabled = true, priority = 25,
    minSeeders = 0, maxAgeDays = 0, maxSizeMb = 0, clientId = null, rssEnabled, rss_enabled,
  } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const rss = rssEnabled !== undefined ? rssEnabled : rss_enabled;
  const info = run(`INSERT INTO indexers(name, type, url, api_key, categories, categories_audiobook,
      enabled, priority, min_seeders, max_age_days, max_size_mb, client_id, rss_enabled, added_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    name, type, url, apiKey, categories, categoriesAudiobook, bool(enabled), asInt(priority) || 25,
    Math.max(0, asInt(minSeeders) || 0), Math.max(0, asInt(maxAgeDays) || 0),
    Math.max(0, asInt(maxSizeMb) || 0), clientId ? Number(clientId) : null,
    rss === undefined ? 1 : bool(rss), now());
  res.status(201).json(get('SELECT * FROM indexers WHERE id = ?', Number(info.lastInsertRowid)));
});

api.put('/indexers/:id', adminOnly, (req, res) => {
  const indexer = get('SELECT * FROM indexers WHERE id = ?', req.params.id);
  if (!indexer) return res.status(404).json({ error: 'Indexer not found' });
  run(`UPDATE indexers SET name = ?, type = ?, url = ?, api_key = ?, categories = ?, enabled = ?, priority = ?,
         categories_audiobook = ?, min_seeders = ?, max_age_days = ?, max_size_mb = ?, client_id = ? WHERE id = ?`,
    req.body.name ?? indexer.name, req.body.type ?? indexer.type, req.body.url ?? indexer.url,
    req.body.apiKey ?? indexer.api_key, req.body.categories ?? indexer.categories,
    req.body.enabled === undefined ? indexer.enabled : bool(req.body.enabled),
    asInt(req.body.priority) ?? indexer.priority,
    req.body.categoriesAudiobook ?? indexer.categories_audiobook ?? '',
    Math.max(0, asInt(req.body.minSeeders) ?? indexer.min_seeders ?? 0),
    Math.max(0, asInt(req.body.maxAgeDays) ?? indexer.max_age_days ?? 0),
    Math.max(0, asInt(req.body.maxSizeMb) ?? indexer.max_size_mb ?? 0),
    req.body.clientId === undefined ? indexer.client_id : (req.body.clientId ? Number(req.body.clientId) : null),
    indexer.id);
  if (req.body.rssEnabled !== undefined || req.body.rss_enabled !== undefined) {
    const rss = req.body.rssEnabled !== undefined ? req.body.rssEnabled : req.body.rss_enabled;
    run('UPDATE indexers SET rss_enabled = ? WHERE id = ?', bool(rss), indexer.id);
  }
  // Turning an indexer back on is the user's decision; the failure count that
  // quarantined it should not immediately do it again.
  if (req.body.enabled === true || req.body.enabled === 1) clearQuarantine(indexer.id);
  res.json(get('SELECT * FROM indexers WHERE id = ?', indexer.id));
});

api.delete('/indexers/:id', adminOnly, (req, res) => {
  run('DELETE FROM indexers WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

api.post('/indexers/test', wrap(async (req, res) => {
  const existing = req.body.id ? get('SELECT * FROM indexers WHERE id = ?', req.body.id) : null;
  const candidate = {
    id: existing?.id || 0,
    name: req.body.name || existing?.name || 'Test',
    type: req.body.type || existing?.type || 'newznab',
    url: req.body.url ?? existing?.url ?? '',
    api_key: req.body.apiKey ?? existing?.api_key ?? '',
    categories: req.body.categories ?? existing?.categories ?? '7000,7020',
    enabled: 1,
  };
  const result = await testIndexer(candidate);
  // A working test proves the indexer is back, so lift its quarantine.
  if (result.ok && existing) clearQuarantine(existing.id);
  res.json(result);
}));

// ---------------- Prowlarr ----------------
api.get('/prowlarr', (_req, res) => {
  res.json(prowlarrStatus());
});

api.post('/prowlarr/sync', adminOnly, wrap(async (_req, res) => {
  res.json(await syncProwlarr());
}));

// ---------------- download clients ----------------
api.get('/clients', (_req, res) => {
  res.json(all('SELECT * FROM clients ORDER BY id').map((c) => ({ ...c, enabled: !!c.enabled, password: c.password ? '********' : '' })));
});

api.get('/client-types', (_req, res) => {
  res.json(Object.entries(clientTypes).map(([type, cfg]) => ({ type, label: cfg.label, protocol: cfg.protocol })));
});

api.post('/clients', adminOnly, (req, res) => {
  const { name, type = 'qbittorrent', host = '', port = 0, username = '', password = '', category = 'shelfarr', urlBase = '', enabled = true } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!clientTypes[type]) return res.status(400).json({ error: 'Unknown client type' });
  const info = run('INSERT INTO clients(name, type, host, port, username, password, category, url_base, enabled, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    name, type, host, asInt(port) || 0, username, password, category, urlBase, bool(enabled), now());
  res.status(201).json(get('SELECT id, name, type, host, port, username, category, url_base, enabled, added_at FROM clients WHERE id = ?', Number(info.lastInsertRowid)));
});

api.put('/clients/:id', adminOnly, (req, res) => {
  const client = get('SELECT * FROM clients WHERE id = ?', req.params.id);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const password = req.body.password && req.body.password !== '********' ? req.body.password : client.password;
  run('UPDATE clients SET name = ?, type = ?, host = ?, port = ?, username = ?, password = ?, category = ?, url_base = ?, enabled = ? WHERE id = ?',
    req.body.name ?? client.name, req.body.type ?? client.type, req.body.host ?? client.host,
    asInt(req.body.port) ?? client.port, req.body.username ?? client.username, password,
    req.body.category ?? client.category, req.body.urlBase ?? client.url_base,
    req.body.enabled === undefined ? client.enabled : bool(req.body.enabled), client.id);
  res.json(get('SELECT * FROM clients WHERE id = ?', client.id));
});

api.delete('/clients/:id', adminOnly, (req, res) => {
  run('DELETE FROM clients WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

api.post('/clients/test', wrap(async (req, res) => {
  const existing = req.body.id ? get('SELECT * FROM clients WHERE id = ?', req.body.id) : null;
  const candidate = {
    type: req.body.type || existing?.type,
    host: req.body.host ?? existing?.host ?? '',
    port: asInt(req.body.port) ?? existing?.port ?? 0,
    username: req.body.username ?? existing?.username ?? '',
    password: (!req.body.password || req.body.password === '********') ? existing?.password ?? '' : req.body.password,
    category: req.body.category ?? existing?.category ?? 'shelfarr',
    url_base: req.body.urlBase ?? existing?.url_base ?? '',
  };
  const result = await testClient(candidate);
  if (existing?.id) noteClient(existing.id, result.ok ? null : result.message);
  res.json(result);
}));

// ---------------- quality profiles ----------------
api.get('/custom-formats', (_req, res) => {
  res.json(all('SELECT * FROM custom_formats ORDER BY name COLLATE NOCASE').map((row) => ({
    ...row,
    conditions: JSON.parse(row.conditions || '[]'),
  })));
});

api.post('/custom-formats', adminOnly, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name the custom format' });
  const info = run(
    'INSERT INTO custom_formats(name, media_type, conditions, created_at) VALUES(?,?,?,?)',
    name, req.body?.mediaType === 'audiobook' ? 'audiobook' : 'ebook',
    JSON.stringify(req.body?.conditions || []), now()
  );
  res.status(201).json({ id: Number(info.lastInsertRowid), name });
});

api.put('/custom-formats/:id', adminOnly, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name the custom format' });
  run(
    'UPDATE custom_formats SET name = ?, media_type = ?, conditions = ? WHERE id = ?',
    name, req.body?.mediaType === 'audiobook' ? 'audiobook' : 'ebook',
    JSON.stringify(req.body?.conditions || []), req.params.id
  );
  res.json({ id: Number(req.params.id), name });
});

api.delete('/custom-formats/:id', adminOnly, (req, res) => {
  run('DELETE FROM custom_formats WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

api.get('/quality-profiles', (_req, res) => {
  res.json(listProfiles());
});

api.post('/quality-profiles', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createProfile(req.body || {}));
}));

api.put('/quality-profiles/:id', adminOnly, wrap(async (req, res) => {
  res.json(updateProfile(req.params.id, req.body || {}));
}));

api.delete('/quality-profiles/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteProfile(req.params.id));
}));

// ---------------- release profiles ----------------
api.get('/release-profiles', (_req, res) => {
  res.json(listReleaseProfiles());
});

api.post('/release-profiles', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createReleaseProfile(req.body || {}));
}));

api.put('/release-profiles/:id', adminOnly, wrap(async (req, res) => {
  res.json(updateReleaseProfile(req.params.id, req.body || {}));
}));

api.delete('/release-profiles/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteReleaseProfile(req.params.id));
}));

// ---------------- root folders ----------------
api.get('/root-folders', (_req, res) => {
  res.json(listRoots());
});

api.post('/root-folders', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createRoot(req.body || {}));
}));

api.put('/root-folders/:id', adminOnly, wrap(async (req, res) => {
  res.json(updateRoot(req.params.id, req.body || {}));
}));

api.delete('/root-folders/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteRoot(req.params.id));
}));

// ---------------- remote path mappings ----------------
api.get('/path-mappings', (req, res) => {
  res.json(listMappings(req.query.clientId ?? null));
});

api.post('/path-mappings', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createMapping(req.body || {}));
}));

api.put('/path-mappings/:id', adminOnly, wrap(async (req, res) => {
  res.json(updateMapping(req.params.id, req.body || {}));
}));

api.delete('/path-mappings/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteMapping(req.params.id));
}));

// ---------------- notification targets ----------------
api.get('/notification-types', (_req, res) => {
  res.json(Object.entries(notificationTypes).map(([type, cfg]) => ({
    type, label: cfg.label, fields: cfg.fields, hint: cfg.hint,
  })));
});

api.get('/notification-targets', (_req, res) => {
  // Tokens are as sensitive as a password: the UI only needs to know one exists.
  res.json(listTargets().map((target) => ({ ...target, token: target.token ? '********' : '' })));
});

api.post('/notification-targets', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createTarget(req.body || {}));
}));

api.put('/notification-targets/:id', adminOnly, wrap(async (req, res) => {
  res.json(updateTarget(req.params.id, req.body || {}));
}));

api.delete('/notification-targets/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteTarget(req.params.id));
}));

api.post('/notification-targets/test', adminOnly, wrap(async (req, res) => {
  res.json(await testTargets(req.body?.id));
}));

// ---------------- manual import ----------------
api.get('/manual-import', wrap(async (_req, res) => {
  const { root, files } = await listCandidates();
  const proposed = await Promise.all(files.map(async (file) => {
    const proposal = await proposeMatch(file.identity || file.guess, { mediaType: file.mediaType }).catch(() => null);
    return { ...file, proposal };
  }));
  res.json({ root, files: proposed, books: importTargets() });
}));

api.get('/tags/:entity/:id', (req, res) => {
  res.json(tagsFor(req.params.entity, req.params.id));
});

api.post('/manual-import', adminOnly, wrap(async (req, res) => {
  res.json(await applyManualImport({ path: req.body?.path, bookId: req.body?.bookId }));
}));

api.post('/books/:id/tags', adminOnly, wrap(async (req, res) => {
  res.json(setTags('book', req.params.id, req.body?.tagIds || []));
}));

api.get('/tags', (_req, res) => res.json(listTags()));
api.post('/tags', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createTag(req.body?.name));
}));
api.delete('/tags/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteTag(req.params.id));
}));
api.put('/tags/:entity/:id', adminOnly, wrap(async (req, res) => {
  res.json(setTags(req.params.entity, req.params.id, req.body?.tagIds || []));
}));

api.get('/metadata-profiles', (_req, res) => res.json(listMetadataProfiles()));
api.post('/metadata-profiles', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createMetadataProfile(req.body || {}));
}));
api.put('/metadata-profiles/:id', adminOnly, wrap(async (req, res) => {
  res.json(updateMetadataProfile(req.params.id, req.body || {}));
}));
api.delete('/metadata-profiles/:id', adminOnly, wrap(async (req, res) => {
  res.json(deleteMetadataProfile(req.params.id));
}));

api.post('/calibre/test', adminOnly, wrap(async (_req, res) => {
  res.json(await testCalibre());
}));

api.post('/manual-import/new', adminOnly, wrap(async (req, res) => {
  res.status(201).json(await adoptAsNew({
    path: req.body?.path, title: req.body?.title, authorName: req.body?.authorName,
  }));
}));

// ---------------- import lists ----------------
/** Reads a Goodreads/StoryGraph CSV and says what is new without writing anything. */
api.post('/import-lists/preview', adminOnly, (req, res) => {
  const parsed = parseImportList(req.body?.csv);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  res.json({ source: parsed.source, ...previewImportList(parsed.records, existingLibrary()) });
});

/** Adds the rows a preview listed; each one is resolved through Open Library. */
api.get('/import-lists', (_req, res) => {
  res.json(listImportSources());
});

api.post('/import-lists', adminOnly, wrap(async (req, res) => {
  res.status(201).json(createImportSource(req.body || {}));
}));

api.delete('/import-lists/:id', adminOnly, (req, res) => {
  if (!deleteImportSource(req.params.id)) return res.status(404).json({ error: 'That list does not exist' });
  res.json({ ok: true });
});

api.post('/import-lists/:id/sync', adminOnly, wrap(async (req, res) => {
  res.json(await syncImportSource(req.params.id));
}));

api.post('/import-lists/apply', adminOnly, wrap(async (req, res) => {
  const records = Array.isArray(req.body?.records) && req.body.records.length
    ? req.body.records
    : parseImportList(req.body?.csv).records;
  if (!records.length) return res.status(400).json({ error: 'Nothing to import' });
  res.json(await applyImportList(records, {
    monitor: req.body?.monitor !== false,
    limit: Math.min(Math.max(asInt(req.body?.limit) || 100, 1), 250),
  }));
}));

// ---------------- editions ----------------
api.get('/books/:id/editions', wrap(async (req, res) => {
  res.json(await fetchEditions(req.params.id, { refresh: req.query.refresh === '1' }));
}));

api.post('/books/:id/edition', adminOnly, wrap(async (req, res) => {
  res.json(await pinEdition(req.params.id, req.body?.sourceKey));
}));

// ---------------- settings ----------------
/** Settings as the UI may see them: the SMTP password is masked, never sent. */
function getSettingsView() {
  const settings = getSettings();
  return {
    ...settings,
    smtpPass: settings.smtpPass ? '********' : '',
    prowlarrApiKey: settings.prowlarrApiKey ? '********' : '',
    calibrePassword: settings.calibrePassword ? '********' : '',
    calibre: { ...calibreConfig(settings), password: settings.calibrePassword ? '********' : '' },
    dataFolder: paths.data,
  };
}

api.get('/settings', (_req, res) => {
  res.json(getSettingsView());
});

api.put('/settings', adminOnly, (req, res) => {
  const allowed = ['rootFolder', 'downloadsFolder', 'namingTemplate', 'importMode', 'preferredFormat', 'autoSearch',
    'autoSearchInterval', 'autoSearchRetryHours', 'refreshIntervalHours', 'cutoffFormat',
    'failedDownloadBlocklist', 'failedDownloadRedownload', 'failedDownloadLimit',
    'rssSync', 'rssSyncInterval',
    'notifyWebhook', 'notifyEmail',
    'smtpHost', 'smtpPort', 'smtpUser', 'smtpPass', 'smtpFrom', 'kindleEmail',
    'notifyOnGrab', 'notifyOnImport', 'notifyOnFailure', 'notifyOnUpgrade',
    'backupFolder', 'backupKeep', 'backupIntervalHours', 'prowlarrUrl', 'prowlarrApiKey',
    'calibreEnabled', 'calibreUrl', 'calibreUser', 'calibrePassword', 'calibreLibrary',
    'writeMetadata', 'pathNoticeSeen', 'matchMode', 'matchFilenameFallback'];
  const patch = {};
  for (const key of allowed) if (req.body[key] !== undefined) patch[key] = req.body[key];
  // The masked values the UI sends back must not replace the stored secrets.
  if (patch.smtpPass === '********') delete patch.smtpPass;
  if (patch.prowlarrApiKey === '********') delete patch.prowlarrApiKey;
  if (patch.calibrePassword === '********') delete patch.calibrePassword;
  setSettings(patch);
  res.json(getSettingsView());
});

// ---------------- automation ----------------
api.get('/automation', (_req, res) => {
  res.json({ ...automationState(), authorRefresh: authorRefreshStatus(), rss: rssStatus() });
});

/** Runs one batch of the scheduled author refresh now, ignoring the interval. */
api.post('/automation/refresh-authors', adminOnly, wrap(async (_req, res) => {
  res.json(await refreshStaleAuthors({ force: true }));
}));

api.post('/automation/rss', adminOnly, wrap(async (_req, res) => {
  res.json(await runRssSync({ force: true }));
}));

api.post('/automation/search', adminOnly, wrap(async (req, res) => {
  const limit = Math.min(Math.max(asInt(req.body?.limit) || 5, 1), 50);
  res.json(await runAutoSearch({ limit, force: true }));
}));

// ---------------- system ----------------
api.post('/system/prune', adminOnly, (_req, res) => {
  const removed = run("DELETE FROM queue WHERE status = 'imported'");
  res.json({ removed: Number(removed.changes) });
});

api.get('/system/path-check', (req, res) => {
  const target = String(req.query.path || '');
  try {
    res.json({ path: target, exists: fs.existsSync(target), writable: fs.existsSync(target) && fs.accessSync(target, fs.constants.W_OK) === undefined });
  } catch {
    res.json({ path: target, exists: fs.existsSync(target), writable: false });
  }
});

/** Everything the Maintenance tab needs to tell whether the box is healthy. */
api.get('/system/status', (_req, res) => {
  const settings = getSettings();
  const dbFile = path.join(paths.data, 'shelfarr.db');
  let disk = null;
  try {
    const stat = fs.statfsSync(settings.rootFolder);
    disk = { free: stat.bavail * stat.bsize, total: stat.blocks * stat.bsize };
  } catch { /* not every filesystem reports it */ }

  const queueCounts = all('SELECT status, COUNT(*) AS n FROM queue GROUP BY status');
  const counts = Object.fromEntries(queueCounts.map((row) => [row.status, row.n]));
  res.json({
    version: APP_VERSION,
    database: { path: dbFile, size: fs.existsSync(dbFile) ? fs.statSync(dbFile).size : 0 },
    disk,
    library: {
      authors: get('SELECT COUNT(*) AS n FROM authors').n,
      books: shelfBookCount(),
      catalogue: catalogueBookCount(),
      files: get('SELECT COUNT(*) AS n FROM book_files').n,
      blocklisted: get('SELECT COUNT(*) AS n FROM blocklist').n,
    },
    queue: {
      active: (counts.queued || 0) + (counts.downloading || 0),
      failed: counts.failed || 0,
      stuck: all("SELECT id, book_title, updated_at FROM queue WHERE status IN ('queued','downloading') AND updated_at < ?",
        new Date(Date.now() - 6 * 3600_000).toISOString()).length,
    },
    recentProblems: all("SELECT event_type, title, message, created_at FROM history WHERE event_type IN ('downloadFailed','metadataFailed','notificationFailed') ORDER BY created_at DESC LIMIT 5"),
    backfill: backfillStatus(),
    busy: libraryBusy(),
    lastBackupAt: settings.lastBackupAt || null,
    opds: { enabled: !!settings.opdsToken },
    cutoffFormat: settings.cutoffFormat || 'epub',
    persistence: persistenceReport(),
    issues: healthIssues(),
  });
});

/** Scheduled backups: where they land, how many are kept, and what exists now. */
api.get('/system/backups', wrap(async (_req, res) => {
  res.json(await backupReport());
}));

api.post('/system/backups/run', adminOnly, wrap(async (_req, res) => {
  res.json(await runBackup({ reason: 'manual' }));
}));

/** Opens one copy read-only and reports whether it is usable. */
api.post('/system/backups/verify', adminOnly, wrap(async (req, res) => {
  res.json(verifyBackup(req.body?.file));
}));

/** Swaps a verified copy in, keeping the current database as a safety copy. */
api.post('/system/backups/restore', adminOnly, wrap(async (req, res) => {
  // A running job holds book ids in memory and would keep writing after the
  // database underneath it has been replaced.
  if (libraryBusy()) {
    return res.status(409).json({ error: 'Finish or cancel the running library job before restoring' });
  }
  res.json(await restoreBackup(req.body?.file));
}));

api.post('/system/notify-test', adminOnly, wrap(async (_req, res) => {
  const legacy = await sendTestNotification();
  const targets = await testTargets();
  res.json({ ...legacy, targets });
}));

/** A consistent copy of the database, downloaded and then removed from disk. */
api.get('/system/backup', adminOnly, (req, res) => {
  const name = `shelfarr-backup-${new Date().toISOString().slice(0, 10)}.db`;
  const temp = path.join(paths.data, `.backup-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
  } catch (err) {
    return res.status(500).json({ error: `Could not write the backup: ${err.message}` });
  }
  const data = fs.readFileSync(temp);
  fs.rmSync(temp, { force: true });
  res.set('Content-Type', 'application/x-sqlite3');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(data);
});

/** Generates (or clears) the token e-readers use to reach the OPDS catalogue. */
api.post('/system/opds-token', adminOnly, (req, res) => {
  const token = req.body?.clear ? '' : randomBytes(18).toString('base64url');
  setSettings({ opdsToken: token });
  logEvent('opds', 'OPDS', token ? 'Enabled OPDS with a new access token' : 'Disabled OPDS access');
  res.json({ token });
});

/** The key General settings shows; generated on first read. */
api.get('/system/api-key', adminOnly, (_req, res) => {
  res.json({ key: appApiKey(), envKey: Boolean(process.env.API_KEY) });
});

/** Replaces the key; the previous one stops working immediately. */
api.post('/system/api-key', adminOnly, (_req, res) => {
  const key = rotateAppApiKey();
  logEvent('apiKey', 'API key', 'Generated a new API key');
  res.json({ key, envKey: Boolean(process.env.API_KEY) });
});

// ---------------- blocklist ----------------
api.get('/blocklist', (_req, res) => {
  res.json(listBlocked());
});

api.delete('/blocklist/:id', adminOnly, (req, res) => {
  if (!unblock(req.params.id)) return res.status(404).json({ error: 'That release is not blocked' });
  res.json({ ok: true });
});

// ---------------- library maintenance ----------------
api.post('/library/scan', adminOnly, wrap(async (req, res) => {
  res.json(await scanLibrary({ createMissing: !!req.body?.createMissing }));
}));

api.post('/library/organize', adminOnly, wrap(async (_req, res) => {
  res.json(await organizeAll());
}));

api.post('/books/:id/organize', adminOnly, wrap(async (req, res) => {
  res.json(await organizeBook(Number(req.params.id), { dryRun: !!req.body?.dryRun }));
}));

/** Rewrites embedded metadata for every EPUB already on the shelf. */
api.post('/library/backfill', adminOnly, wrap(async (_req, res) => {
  res.json(startBackfill());
}));

api.post('/library/backfill/cancel', adminOnly, (_req, res) => {
  res.json(cancelBackfill());
});

api.get('/library/backfill', (_req, res) => {
  res.json(backfillStatus());
});

/** Books that exist twice — usually a double add or a re-scan under a new title. */
api.get('/library/duplicates', (_req, res) => {
  res.json(findDuplicates());
});

/** Series on the shelf, with the volume numbers missing between what is owned. */
api.get('/library/series', (_req, res) => {
  res.json(seriesOverview());
});

/** Search the missing wanted books of one series, capped so one click stays quick. */
api.post('/library/series/search', adminOnly, wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const author = String(req.body?.author || '').trim();
  if (!name) return res.status(400).json({ error: 'Which series?' });
  const settings = getSettings();
  const books = all(
    `SELECT b.*, a.name AS author_name, f.id AS file_id
     FROM books b JOIN authors a ON a.id = b.author_id
     LEFT JOIN book_files f ON f.book_id = b.id
     WHERE b.monitored = 1 AND b.status IN ('wanted','missing') AND f.id IS NULL
       AND b.series IS NOT NULL AND TRIM(b.series) <> ''`
  ).filter((book) => normTitle(book.series) === normTitle(name)
    && (!author || normTitle(book.author_name) === normTitle(author)))
    .slice(0, 10);

  const summary = { series: name, checked: books.length, grabbed: 0, notFound: 0, errors: [] };
  for (const book of books) {
    try {
      const author = get('SELECT * FROM authors WHERE id = ?', book.author_id);
      const { releases, errors } = await searchAll(indexerRows(), cleanQuery(book.title), {
        profile: profileFor({ book, author }),
        settings,
        mediaType: book.media_type || 'ebook',
        language: preferredLanguage(book),
        releaseProfiles: releaseProfilesFor({ book, author }),
      });
      for (const err of errors) summary.errors.push(`${err.indexer}: ${err.error}`);
      const profile = profileFor({ book, author });
      const allowed = releases.filter((release) => !belowMinimumScore(release, profile));
      if (!allowed.length) { summary.notFound += 1; continue; }
      await grabRelease(book.id, allowed[0], null);
      summary.grabbed += 1;
    } catch (err) {
      summary.errors.push(`${book.title}: ${err.message}`);
    }
  }
  logEvent('seriesSearch', name, `Searched ${summary.checked} missing book${summary.checked === 1 ? '' : 's'}, grabbed ${summary.grabbed}`);
  res.json(summary);
}));

/** Candidates for correcting a wrong automatic match. */
api.get('/books/:id/matches', wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const query = String(req.query.q || '').trim() || `${book.title} ${book.author_name}`;
  const results = await searchBooks(query);
  res.json(results.map((candidate) => ({
    ...candidate,
    current: candidate.foreignId === book.foreign_id,
  })));
}));

/** Re-points a book at the edition a person picked, then rewrites its file. */
api.post('/books/:id/match', adminOnly, wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const foreignId = String(req.body?.foreignId || '').trim();
  if (!foreignId || /^local-/.test(foreignId)) {
    return res.status(400).json({ error: 'Pick a book from the search results' });
  }
  const clash = get(
    'SELECT id, title FROM books WHERE author_id = ? AND foreign_id = ? AND media_type = ? AND id <> ?',
    book.author_id, foreignId, book.media_type || 'ebook', book.id
  );
  if (clash) {
    return res.status(409).json({ error: `“${clash.title}” in the library already uses that record` });
  }

  const info = await getWorkDetails(foreignId);
  if (!info) return res.status(502).json({ error: 'Open Library did not return that work' });

  const kept = keepMetadata(book, info);
  run(`UPDATE books SET foreign_id = ?, title = ?, sort_title = ?, overview = ?, cover_url = ?,
         release_date = ?, series = ?, series_index = ?, series_ref = ?, series_checked = 1,
         cover_checked = ?, edition_key = NULL WHERE id = ?`,
    foreignId, kept.title, sortTitleOf(kept.title),
    kept.overview, kept.cover_url,
    kept.release_date, kept.series, kept.series_index, kept.series_ref,
    kept.cover_url ? 1 : 0, book.id);
  applyEdition(book.id, {
    publisher: info.publisher,
    pageCount: info.pageCount,
    isbn: info.isbn,
    language: info.language,
    publishDate: info.publishDate,
  }, false);
  logEvent('bookMatched', info.title || book.title, `Matched to Open Library work ${foreignId}`, book.id);

  let fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  if (fresh?.file_path) {
    await embedBookMetadata(fresh, fresh.file_path).catch(() => {});
    fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  }
  res.json(bookRow(fresh));
}));

// ---------------- send to Kindle ----------------
api.post('/books/:id/send-to-kindle', adminOnly, wrap(async (req, res) => {
  res.json(await sendBookToKindle(req.params.id));
}));

// ---------------- API tokens ----------------
api.get('/system/tokens', adminOnly, (_req, res) => {
  res.json(listApiTokens());
});

api.post('/system/tokens', adminOnly, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (name.length < 2) return res.status(400).json({ error: 'Give the token a name so you can recognise it later' });
  const scope = req.body?.scope === 'full' ? 'full' : 'read';
  const token = createApiToken({ name, scope, createdBy: req.user?.id || null });
  logEvent('apiToken', name, `Created a ${scope === 'full' ? 'read/write' : 'read-only'} API token`);
  // The secret is returned once and never stored in recoverable form.
  res.status(201).json({ token, name, scope });
});

api.delete('/system/tokens/:id', adminOnly, (req, res) => {
  if (!deleteApiToken(req.params.id)) return res.status(404).json({ error: 'That token no longer exists' });
  res.json({ ok: true });
});

// ---------------- users ----------------
api.get('/users', adminOnly, (_req, res) => {
  res.json(all('SELECT id, email, username, role, created_at FROM users ORDER BY id'));
});

api.post('/users', adminOnly, (req, res) => {
  const { email, username, password, role = 'user' } = req.body || {};
  if (!email || !username) return res.status(400).json({ error: 'Email and username are required' });
  if (String(password ?? '').length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const user = createUser({ email, username, password, role: role === 'admin' ? 'admin' : 'user' });
    logEvent('userAdded', user.username, `Added ${user.role} account ${user.email}`);
    res.status(201).json({ id: user.id, email: user.email, username: user.username, role: user.role });
  } catch (err) {
    const conflict = /UNIQUE/i.test(err.message);
    res.status(conflict ? 409 : 400).json({ error: conflict ? 'That email or username is already taken' : err.message });
  }
});

api.put('/users/:id/password', adminOnly, (req, res) => {
  const user = findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const password = String(req.body?.password ?? '');
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  updateUserPassword(user.id, password);
  logEvent('userPassword', user.username, 'Password reset by an administrator');
  res.json({ ok: true });
});

api.delete('/users/:id', adminOnly, (req, res) => {
  const user = findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.id === req.user.id) return res.status(400).json({ error: 'You cannot delete the account you are signed in with' });
  if (user.role === 'admin' && get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n <= 1) {
    return res.status(400).json({ error: 'Keep at least one administrator' });
  }
  run('DELETE FROM users WHERE id = ?', user.id);
  logEvent('userDeleted', user.username, `Removed the account ${user.email}`);
  res.json({ ok: true });
});
