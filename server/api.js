import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  all, get, run, now, bool, db, getSettings, setSettings, logEvent, paths, createUser, findUserById,
  updateUserPassword, updateUserRole, deleteOtherSessions, createApiToken, listApiTokens, deleteApiToken,
  updateApiTokenScope, TOKEN_SCOPES, scopeLabel, appApiKey, rotateAppApiKey,
} from './db.js';
import { sessionToken } from './auth.js';
import { searchAuthors, getAuthorWorks, getAuthorInfo, getWorkDetails, getWorkEdition, searchBooks, sortName, findAuthorKey, normalizeDate } from './metadata.js';
import { resolveCover } from './covers.js';
import { wikipediaAuthor, googleBookInfo, normTitle } from './sources.js';
import { searchAll, testIndexer, isFormatAllowed, cleanQuery, clearQuarantine } from './indexers.js';
import { testClient, clientTypes } from './clients.js';
import { prowlarrStatus, syncProwlarr } from './prowlarr.js';
import { listProfiles, createProfile, updateProfile, deleteProfile, profileFor } from './quality.js';
import { listRoots, createRoot, updateRoot, deleteRoot, applyMonitorPolicy, monitorAllBooks } from './roots.js';
import { listMappings, createMapping, updateMapping, deleteMapping } from './remotepaths.js';
import { listTargets, createTarget, updateTarget, deleteTarget, testTargets, notificationTypes } from './notifications.js';
import {
  listReleaseProfiles, createReleaseProfile, updateReleaseProfile, deleteReleaseProfile, releaseProfilesFor,
} from './releaseprofiles.js';
import {
  importAuthorWorks, enrichSeries, fillAuthorFromWikipedia, mergeGoogleWorks, fillAuthorSeries,
  refreshStaleAuthors, authorRefreshStatus,
} from './authorrefresh.js';
import { parseImportList, previewImportList, applyImportList, existingLibrary } from './importlists.js';
import { listCandidates, lookupWork, applyManualImport, applyManualImportBatch, importTargets } from './manual.js';
import { repairSeriesForAuthors, queueSeriesForAuthor, seriesPendingCount, importSeriesWorks } from './series.js';
import { queueMetadata, queueOwnedMetadata, booksNeedingMetadata, metadataStatus } from './metafill.js';
import { refreshBook, applyEditionFields } from './bookrefresh.js';
import { startRefreshAll, cancelRefreshAll, refreshAllStatus } from './refreshall.js';
import { pendingReview, dismissReview, scanDownloadsForReview, autoImportDownloads } from './review.js';
import { coverFilePath, coverUrlFor } from './covercache.js';
import { fetchEditions, applyEdition as pinEdition, preferredLanguage } from './editions.js';
import { grabRelease } from './grab.js';
import { runAutoSearch, automationState } from './autosearch.js';
import { embedBookMetadata } from './embed.js';
import { convertBookFile, conversionTargets, conversionOverview } from './convert.js';
import { searchBookMetadata, splitTags, normalizeTags } from './metaedit.js';
import { listBlocked, blockRelease, unblock } from './blocklist.js';
import {
  scanLibrary, organizeBook, organizeAll, startBackfill, backfillStatus, cancelBackfill,
  findDuplicates, seriesOverview, libraryBusy,
} from './library.js';
import { sendBookToKindle, sendTestNotification } from './notify.js';
import { runBackup, backupReport, verifyBackup, restoreBackup } from './backup.js';
import { isInside, pruneEmptyDirs } from './paths.js';
import { persistenceReport } from './persistence.js';

export const api = express.Router();

/** How long adding a book or author waits for upstream metadata before answering. */
const ADD_WAIT_MS = Math.max(0, Number(process.env.ADD_WAIT_MS || 6000));

/** Resolves with the promise's value, or null once `ms` has passed. */
function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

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

/**
 * An administrator, or an API token that was given `requests:write`. Such a
 * token may ask for a book and monitor one; every other write stays admin-only.
 */
const requesterOrAdmin = (req, res, next) => {
  const permits = req.apiToken?.permissions?.includes('requests:write');
  if (req.user?.role !== 'admin' && !permits) {
    return res.status(403).json({ error: 'Only an administrator can do that' });
  }
  next();
};

const authorWithCounts = `
  SELECT a.*,
    (SELECT COUNT(*) FROM books b WHERE b.author_id = a.id) AS book_count,
    (SELECT COUNT(*) FROM book_files f JOIN books b ON b.id = f.book_id WHERE b.author_id = a.id) AS file_count,
    (SELECT COUNT(*) FROM books b WHERE b.author_id = a.id AND b.monitored = 1
       AND NOT EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = b.id)) AS missing_count
  FROM authors a`;

function bookRow(book) {
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id);
  // `file` stays the primary file so older screens keep working; `files` is every
  // format on the shelf, which is what an upgraded library actually holds.
  return {
    ...book,
    tags: splitTags(book.tags),
    monitored: !!book.monitored,
    // The UI shows the local copy when there is one; the remote URL stays on the
    // row as `cover_source_url` so editing never saves the proxy path.
    cover_source_url: book.cover_url || '',
    cover_url: coverUrlFor(book),
    file: files[0] || null,
    files,
    hasFile: files.length > 0,
  };
}

/**
 * The same shape as `bookRow`, for a list, with one query for every file instead
 * of one per book. A library page is hundreds of rows, so the per-row version
 * turned a page load into hundreds of SQLite round trips.
 */
function booksWithFiles(rows) {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const files = all(
    `SELECT * FROM book_files WHERE book_id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`,
    ...ids
  );
  const byBook = new Map();
  for (const file of files) {
    const list = byBook.get(file.book_id);
    if (list) list.push(file);
    else byBook.set(file.book_id, [file]);
  }
  return rows.map((book) => {
    const list = byBook.get(book.id) || [];
    return {
      ...book,
      tags: splitTags(book.tags),
      monitored: !!book.monitored,
      cover_source_url: book.cover_url || '',
      cover_url: coverUrlFor(book),
      file: list[0] || null,
      files: list,
      hasFile: list.length > 0,
    };
  });
}

/**
 * Optional paging for list endpoints. `?limit=` and `?offset=` are honoured when
 * present and the full count is sent as `X-Total-Count`, so a client can page
 * without a second request. Without them the response is what it always was.
 */
function pageOf(req, rows) {
  const limit = Math.min(Math.max(Number(req.query.limit) || 0, 0), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  return { total: rows.length, page: limit ? rows.slice(offset, offset + limit) : rows };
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
    counts: {
      authors: get('SELECT COUNT(*) AS n FROM authors').n,
      books: get('SELECT COUNT(*) AS n FROM books').n,
      // The sidebar counts what is on the shelf, not what the authors wrote: a
      // book counts once a file is filed under it.
      owned: get('SELECT COUNT(DISTINCT b.id) AS n FROM books b JOIN book_files f ON f.book_id = b.id').n,
      audiobooks: get("SELECT COUNT(DISTINCT b.id) AS n FROM books b JOIN book_files f ON f.book_id = b.id WHERE b.media_type = 'audiobook'").n,
      files: get('SELECT COUNT(*) AS n FROM book_files').n,
      queued: get("SELECT COUNT(*) AS n FROM queue WHERE status IN ('queued','downloading')").n,
    },
    // A container that answers but cannot write its volumes is not healthy: a
    // missing mount is how a library "disappears" on the next recreate.
    storage: persistenceReport(),
  });
});

/** How many books still wait for a description, cover or series lookup. */
api.get('/metadata/status', (_req, res) => {
  res.json({ ...metadataStatus(), seriesPending: seriesPendingCount() });
});

// ---------------- authors ----------------
api.get('/authors', (req, res) => {
  const authors = all(`${authorWithCounts} ORDER BY a.sort_name COLLATE NOCASE`);
  const { total, page } = pageOf(req, authors);
  res.set('X-Total-Count', String(total));
  res.json(page.map((a) => ({ ...a, monitored: !!a.monitored })));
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
  const { total, page } = pageOf(req, books);
  res.set('X-Total-Count', String(total));
  res.json({
    ...author, monitored: !!author.monitored, books: booksWithFiles(page),
    series: seriesOverview(author.id),
  });
});

api.post('/authors', adminOnly, wrap(async (req, res) => {
  const {
    foreignId, name, monitored = true,
    qualityProfileId = null, rootFolderId = null, releaseProfileId = null, monitorPolicy = 'all',
  } = req.body || {};
  if (!foreignId || !name) return res.status(400).json({ error: 'foreignId and name are required' });
  if (get('SELECT id FROM authors WHERE foreign_id = ?', foreignId)) {
    return res.status(409).json({ error: 'Author is already in the library' });
  }

  const policy = ['all', 'future', 'missing', 'none'].includes(monitorPolicy) ? monitorPolicy : 'all';
  const info = run(
    `INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at,
       quality_profile_id, root_folder_id, release_profile_id, monitor_policy)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    foreignId, name, sortName(name), req.body.description || '', req.body.imageUrl || '',
    bool(monitored), path.join(getSettings().rootFolder, name.replace(/[<>:"/\\|?*]/g, '')),
    now(), qualityProfileId ? Number(qualityProfileId) : null,
    rootFolderId ? Number(rootFolderId) : null,
    releaseProfileId ? Number(releaseProfileId) : null, policy
  );
  const authorId = Number(info.lastInsertRowid);

  // A bibliography is a paged crawl through the metadata source — dozens of
  // requests for a prolific author — plus a Wikipedia lookup. The author row is
  // committed first and that work runs behind the response, bounded like adding
  // a book, so the dialog never sits on "Adding…" waiting for upstream.
  const finish = (async () => {
    let works = [];
    let warning = null;
    try {
      works = await getAuthorWorks(foreignId);
    } catch (err) {
      warning = `Author added, but fetching their bibliography failed: ${err.message}`;
    }
    // Both catalogues: Open Library's list plus the titles only Google Books has.
    works = await mergeGoogleWorks(works, name);
    const insertBook = 'INSERT OR IGNORE INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)';
    // Two Open Library works can be the same novel, so a title is added once.
    const seen = new Set();
    let inserted = 0;
    for (const work of works) {
      const title = normTitle(work.title);
      if (title && seen.has(title)) continue;
      if (title) seen.add(title);
      // A title only Google Books listed stays unmonitored, so adding an author
      // never starts a search for books Open Library does not confirm.
      const info = run(insertBook, authorId, work.foreignId, work.title, work.sortTitle, work.releaseDate,
        work.overview || '', work.coverUrl || '', bool(monitored && !work.fromGoogle), 'wanted', now());
      if (Number(info.changes) > 0) inserted += 1;
    }
    // A policy other than `all` decides which of those books are actually wanted.
    if (policy !== 'all') applyMonitorPolicy(authorId, policy);
    // The bibliography lists titles and dates only: the description, the cover
    // and the series come from one lookup per book, queued now.
    queueMetadata(booksNeedingMetadata(authorId));
    // The series comes from the whole catalogue, so it is asked for by author.
    queueSeriesForAuthor(authorId);
    logEvent('authorAdded', name, `Added author with ${inserted} book${inserted === 1 ? '' : 's'}`, null);
    await fillAuthorFromWikipedia(authorId, name);
    return { booksAdded: inserted, warning };
  })().catch((err) => {
    logEvent('metadataFailed', name, `Importing the bibliography failed: ${err.message}`, null);
    return { booksAdded: 0, warning: `Author added, but importing the bibliography failed: ${err.message}` };
  });

  const done = await settleWithin(finish, ADD_WAIT_MS);
  res.status(201).json({
    id: authorId,
    booksAdded: done?.booksAdded || 0,
    warning: done?.warning || null,
    pending: !done,
  });
}));

api.put('/authors/:id', adminOnly, (req, res) => {
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const monitored = req.body.monitored === undefined ? !!author.monitored : !!req.body.monitored;
  run('UPDATE authors SET monitored = ? WHERE id = ?', bool(monitored), author.id);
  if (req.body.monitorBooks) monitorAllBooks(author.id, monitored);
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
    const root = path.resolve(getSettings().rootFolder);
    for (const file of all('SELECT f.path FROM book_files f JOIN books b ON b.id = f.book_id WHERE b.author_id = ?', author.id)) {
      // Only a file below the library root is this app's to remove.
      if (!isInside(root, file.path)) continue;
      try { fs.rmSync(file.path, { force: true }); } catch { /* ignore */ }
    }
    const folder = path.join(root, author.folder || author.name);
    // A prefix test accepted `/books-old` for `/books`; isInside compares the
    // whole path, and the root itself is never removed.
    if (folder !== root && isInside(root, folder) && fs.existsSync(folder)) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }
  run('DELETE FROM authors WHERE id = ?', author.id);
  logEvent('authorDeleted', author.name, 'Removed author from the library');
  res.json({ ok: true });
});

/** Pull the author's current bibliography and biography from both catalogues. */
api.post('/authors/:id/refresh', adminOnly, wrap(async (req, res) => {
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const imported = await importAuthorWorks(author, !!author.monitored);
  queueMetadata(booksNeedingMetadata(author.id));
  if (!imported.key) {
    return res.status(502).json({ error: `Could not find ${author.name} in Hardcover or Open Library — check the name` });
  }
  const details = await getAuthorInfo(imported.key);
  if (details) {
    run('UPDATE authors SET description = COALESCE(NULLIF(?, \'\'), description), image_url = COALESCE(NULLIF(?, \'\'), image_url) WHERE id = ?',
      details.description || '', details.imageUrl || '', author.id);
  }
  await fillAuthorFromWikipedia(author.id, author.name);

  const grouped = await enrichSeries(author.id);
  // A series is only complete when every volume is asked for by name. That is
  // several lookups per series, so it runs behind the response and the page
  // shows the new volumes as they arrive.
  fillAuthorSeries(author.id).catch(() => {});
  const added = imported.added;
  logEvent('authorUpdated', author.name,
    `Refreshed bibliography: ${added} new book${added === 1 ? '' : 's'}${grouped.series ? `, ${grouped.series} in series` : ''}`);
  res.json({
    ok: true, added, key: imported.key,
    seriesGrouped: grouped.series, seriesPending: grouped.pending,
    author: get(`${authorWithCounts} WHERE a.id = ?`, author.id),
  });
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
  const { total, page } = pageOf(req, rows);
  res.set('X-Total-Count', String(total));
  res.json(booksWithFiles(page));
});

api.get('/books/lookup', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  const results = await searchBooks(q);
  const existing = new Set(all('SELECT foreign_id FROM books').map((r) => r.foreign_id));
  res.json(results.map((r) => ({ ...r, alreadyAdded: existing.has(r.foreignId) })));
}));

/** Add a single book; its author is created on the way if needed. */
api.post('/books', requesterOrAdmin, wrap(async (req, res) => {
  const {
    foreignId, title, authorKey, authorName, releaseDate = null,
    coverUrl = '', overview = '', monitored = true, searchNow = false,
    mediaType = 'ebook', qualityProfileId = null, rootFolderId = null, releaseProfileId = null,
  } = req.body || {};
  if (!foreignId || !title) return res.status(400).json({ error: 'foreignId and title are required' });

  const name = String(authorName || '').trim();
  let author = authorKey ? get('SELECT * FROM authors WHERE foreign_id = ?', authorKey) : null;
  if (!author && name) author = get('SELECT * FROM authors WHERE name = ? COLLATE NOCASE', name);
  let resolvedAuthorKey = authorKey || author?.foreign_id || '';
  if (!author && name && !resolvedAuthorKey) {
    // Hardcover search hits carry no author id, so look the name up before
    // creating a local author. The id is what links the bibliography later.
    resolvedAuthorKey = await findAuthorKey(name).catch(() => '');
    if (resolvedAuthorKey) author = get('SELECT * FROM authors WHERE foreign_id = ?', resolvedAuthorKey);
  }
  let authorCreated = false;
  if (!author) {
    if (!name) return res.status(400).json({ error: 'authorName is required when the author is new' });
    // A book add monitors that book only. The author starts unmonitored, so the
    // bibliography that comes with the add is not wanted too.
    const info = run(
      'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
      resolvedAuthorKey || `local-${Date.now()}`, name, sortName(name), '', '',
      bool(false), path.join(getSettings().rootFolder, sanitizeFolder(name)), now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(info.lastInsertRowid));
    authorCreated = true;
    logEvent('authorAdded', name, 'Added author with a single book');
  }

  const duplicate = get('SELECT * FROM books WHERE author_id = ? AND foreign_id = ?', author.id, foreignId);
  if (duplicate) {
    return res.status(409).json({ error: `“${duplicate.title}” is already in the library`, bookId: duplicate.id });
  }

  const info = run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored,
       status, added_at, media_type, quality_profile_id, root_folder_id, release_profile_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    author.id, foreignId, title, sortTitleOf(title), releaseDate, overview, coverUrl, bool(monitored), 'wanted', now(),
    mediaType === 'audiobook' ? 'audiobook' : 'ebook',
    qualityProfileId ? Number(qualityProfileId) : null,
    rootFolderId ? Number(rootFolderId) : null,
    releaseProfileId ? Number(releaseProfileId) : null
  );
  const bookId = Number(info.lastInsertRowid);
  logEvent('bookAdded', title, `Added to ${author.name}`, bookId);

  // A single-book add has gaps: the search result carries no description, an
  // author created on the way has no bibliography, and the cover is work-level.
  // All of that is upstream work, so it is bounded rather than awaited forever:
  // the row is already committed, and a slow indexer must not hold the dialog on
  // "Adding…". Whatever does not finish in time is reported as `pending`.
  const finish = (async () => {
    let booksAdded = 0;
    const work = await getWorkDetails(foreignId);
    if (work) {
      if (work.overview && !overview) run('UPDATE books SET overview = ? WHERE id = ?', work.overview, bookId);
      if (work.coverUrl && !coverUrl) run('UPDATE books SET cover_url = ? WHERE id = ?', work.coverUrl, bookId);
      run('UPDATE books SET series = ?, series_index = ?, series_ref = ?, series_checked = ?, series_checked_at = ? WHERE id = ?',
        work.series, work.seriesIndex, work.seriesRef, work.series ? 1 : 0, now(), bookId);
    }

    // A search result carries the work-level cover; ask the printings for a real
    // jacket before the book reaches the shelf.
    await resolveCover(bookId).catch(() => {});
    queueMetadata([bookId]);
    if (!work?.series) queueSeriesForAuthor(author.id);
    if (authorCreated) {
      // The rest of the bibliography arrives unmonitored: only the book that was
      // added is watched.
      const imported = await importAuthorWorks(author, false);
      booksAdded = imported.added;
      const details = await getAuthorInfo(imported.key || author.foreign_id);
      if (details) {
        run("UPDATE authors SET description = COALESCE(NULLIF(?, ''), description), image_url = COALESCE(NULLIF(?, ''), image_url) WHERE id = ?",
          details.description || '', details.imageUrl || '', author.id);
      }
      await fillAuthorFromWikipedia(author.id, author.name);
    }

    // The book is committed before any search so a failed grab never loses the add.
    let queued = null;
    let warning = null;
    if (searchNow) {
      try {
        const settings = getSettings();
        const created = get('SELECT * FROM books WHERE id = ?', bookId);
        const { releases, errors } = await searchAll(indexerRows(), cleanQuery(title), {
          profile: profileFor({ book: created }),
          settings,
          mediaType: created?.media_type || 'ebook',
          releaseProfiles: releaseProfilesFor({ book: created, author }),
        });
        if (releases.length) queued = await grabRelease(bookId, releases[0], null);
        else if (errors.length) warning = `Book added, but the search failed: ${errors[0].indexer}: ${errors[0].error}`;
        else warning = 'Book added, but no releases were found yet — it is in Wanted.';
      } catch (err) {
        warning = `Book added, but the release search failed: ${err.message}`;
      }
    }
    return { queued, warning, booksAdded };
  })().catch((err) => {
    logEvent('metadataFailed', title, `Finishing the add failed: ${err.message}`, bookId);
    return { queued: null, warning: null, booksAdded: 0 };
  });

  const done = await settleWithin(finish, ADD_WAIT_MS);
  res.status(201).json({
    id: bookId, authorId: author.id, authorCreated, monitored: !!monitored,
    booksAdded: done?.booksAdded || 0,
    queued: done?.queued || null,
    warning: done?.warning || null,
    pending: !done,
  });
}));

api.get('/books/:id', (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  res.json(bookRow(book));
});

/** Fill in a book's description, cover, series and edition from the metadata sources. */
api.post('/books/:id/refresh', adminOnly, wrap(async (req, res) => {
  res.json(bookRow(await refreshBook(Number(req.params.id))));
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
    run('UPDATE books SET media_type = ? WHERE id = ?',
      body.media_type === 'audiobook' ? 'audiobook' : 'ebook', book.id);
  }

  const changes = {};
  if (body.title !== undefined) {
    const title = text(body.title);
    if (!title) return res.status(400).json({ error: 'Title cannot be empty' });
    changes.title = title;
    changes.sort_title = sortTitleOf(title);
  }
  if (body.sort_title !== undefined) {
    const sortTitle = text(body.sort_title);
    if (sortTitle) changes.sort_title = sortTitle;
  }
  // The author is a row of its own, so a new name finds or makes one first.
  const requestedAuthor = body.author_name !== undefined
    ? text(body.author_name)
    : (body.authorName !== undefined ? text(body.authorName) : undefined);
  if (requestedAuthor !== undefined) {
    if (!requestedAuthor) return res.status(400).json({ error: 'Author cannot be empty' });
    const currentAuthor = get('SELECT name FROM authors WHERE id = ?', book.author_id);
    if (!currentAuthor || currentAuthor.name !== requestedAuthor) {
      let author = get('SELECT id FROM authors WHERE name = ? COLLATE NOCASE', requestedAuthor);
      if (!author) {
        const info = run(
          'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
          `local-${Date.now()}-${Math.floor(Math.random() * 10000)}`, requestedAuthor, sortName(requestedAuthor), '', '', 0, '', now()
        );
        author = { id: Number(info.lastInsertRowid) };
      }
      changes.author_id = author.id;
    }
  }
  if (body.series !== undefined) changes.series = text(body.series);
  if (body.series_index !== undefined) changes.series_index = text(body.series_index);
  if (body.release_date !== undefined) changes.release_date = normalizeDate(text(body.release_date));
  if (body.overview !== undefined) changes.overview = text(body.overview) || '';
  if (body.cover_url !== undefined) {
    changes.cover_url = text(body.cover_url) || '';
    // Chosen by hand, so the cover resolver must leave it alone — and the local
    // copy belongs to the old jacket.
    changes.cover_checked = 2;
    changes.cover_local = null;
  }
  if (body.publisher !== undefined) changes.publisher = text(body.publisher);
  if (body.language !== undefined) changes.language = text(body.language);
  if (body.isbn !== undefined) changes.isbn = text(body.isbn);
  if (body.tags !== undefined) {
    const tags = normalizeTags(body.tags);
    changes.tags = tags.length ? tags.join(', ') : null;
  }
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

/**
 * Calibre-style metadata search for the editor: every configured source can be
 * asked by title, author, ISBN or free text. Nothing is saved here.
 */
api.get('/books/:id/metadata-search', adminOnly, wrap(async (req, res) => {
  const book = get(`${bookWithFile} WHERE b.id = ?`, req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const sources = req.query.source
    ? String(req.query.source).split(',').map((value) => value.trim()).filter(Boolean)
    : null;
  res.json(await searchBookMetadata(book, {
    title: req.query.title, author: req.query.author,
    identifier: req.query.identifier, isbn: req.query.isbn,
    asin: req.query.asin, goodreads_id: req.query.goodreads_id ?? req.query.goodreads,
    q: req.query.q, sources,
  }));
}));

/** Monitor or unmonitor a whole series without one request per book. */
api.post('/books/monitor', requesterOrAdmin, (req, res) => {
  const ids = Array.isArray(req.body.ids)
    ? req.body.ids.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    : [];
  if (!ids.length) return res.status(400).json({ error: 'No books selected' });
  const monitored = req.body.monitored !== false;
  run(`UPDATE books SET monitored = ? WHERE id IN (${ids.map(() => '?').join(', ')})`,
    bool(monitored), ...ids);
  res.json({ ids, monitored, updated: ids.length });
});

/** Remove many books in one request; their files only when asked. */
api.post('/books/remove', adminOnly, wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    : [];
  if (!ids.length) return res.status(400).json({ error: 'No books selected' });
  const deleteFiles = req.body?.deleteFiles === true;
  const root = getSettings().rootFolder;
  let removed = 0;
  for (const id of ids) {
    const book = get('SELECT * FROM books WHERE id = ?', id);
    if (!book) continue;
    const files = all('SELECT * FROM book_files WHERE book_id = ?', book.id);
    run('DELETE FROM books WHERE id = ?', book.id);
    removed += 1;
    if (!deleteFiles) continue;
    for (const file of files) {
      try { fs.rmSync(file.path, { force: true }); } catch { /* already gone */ }
      await pruneEmptyDirs(path.dirname(file.path), root);
    }
  }
  logEvent('booksRemoved', null, `Removed ${removed} book${removed === 1 ? '' : 's'} in bulk`, null);
  res.json({ ok: true, removed });
}));

api.delete('/books/:id', adminOnly, wrap(async (req, res) => {
  const book = get('SELECT * FROM books WHERE id = ?', req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id', book.id);
  run('DELETE FROM books WHERE id = ?', book.id);
  if (files.length && req.query.deleteFiles === 'true') {
    const root = getSettings().rootFolder;
    for (const file of files) {
      try { fs.rmSync(file.path, { force: true }); } catch { /* already gone */ }
      await pruneEmptyDirs(path.dirname(file.path), root);
    }
  }
  res.json({ ok: true });
}));

api.delete('/books/:id/file', adminOnly, wrap(async (req, res) => {
  const book = get('SELECT * FROM books WHERE id = ?', req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  // A book can hold one file per format. `fileId` picks one; without it the
  // oldest file goes, so the answer is the same on every call.
  const file = req.query.fileId
    ? get('SELECT * FROM book_files WHERE id = ? AND book_id = ?', Number(req.query.fileId), book.id)
    : get('SELECT * FROM book_files WHERE book_id = ? ORDER BY id LIMIT 1', book.id);
  if (!file) return res.status(404).json({ error: 'Book has no file' });
  try { fs.rmSync(file.path, { force: true }); } catch { /* ignore */ }
  run('DELETE FROM book_files WHERE id = ?', file.id);
  await pruneEmptyDirs(path.dirname(file.path), getSettings().rootFolder);
  const left = get('SELECT COUNT(*) AS n FROM book_files WHERE book_id = ?', book.id).n;
  // The status is about wanting the book: an unmonitored one is not wanted again
  // just because its last file went.
  if (!left) run("UPDATE books SET status = ? WHERE id = ?", book.monitored ? 'wanted' : 'missing', book.id);
  logEvent('fileDeleted', null, `Deleted ${path.basename(file.path)}`, Number(book.id));
  res.json({ ok: true, remaining: left });
}));

api.get('/books/:id/file', (req, res) => {
  // A book can hold several formats now, so a specific one can be asked for.
  const file = req.query.fileId
    ? get('SELECT * FROM book_files WHERE id = ? AND book_id = ?', Number(req.query.fileId), Number(req.params.id))
    : get('SELECT * FROM book_files WHERE book_id = ? ORDER BY id LIMIT 1', req.params.id);
  if (!file || !fs.existsSync(file.path)) return res.status(404).json({ error: 'File not found on disk' });
  res.download(file.path, path.basename(file.path));
});

/**
 * The book's jacket. A locally cached copy is served from /data; a book whose
 * copy has not been fetched yet redirects to Open Library, so a cover always
 * shows while the cache catches up.
 */
api.get('/books/:id/cover', (req, res) => {
  const book = get('SELECT id, cover_url, cover_local FROM books WHERE id = ?', Number(req.params.id));
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const cached = coverFilePath(book);
  if (cached && fs.existsSync(cached)) {
    res.set('Cache-Control', 'private, max-age=604800');
    return res.sendFile(cached);
  }
  if (/^https?:\/\//i.test(book.cover_url || '')) return res.redirect(302, book.cover_url);
  res.status(404).json({ error: 'No cover for this book' });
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

/** Retry a failed release: drop it, then search the book again now. */
api.post('/queue/:id/retry', adminOnly, wrap(async (req, res) => {
  const row = get('SELECT * FROM queue WHERE id = ?', req.params.id);
  if (!row) return res.status(404).json({ error: 'Queue item not found' });
  const client = row.client_id ? get('SELECT * FROM clients WHERE id = ?', row.client_id) : null;
  if (client) {
    const { removeFromClient } = await import('./clients.js');
    await removeFromClient(row, client).catch(() => {});
  }
  run('DELETE FROM queue WHERE id = ?', row.id);
  if (row.book_id) {
    // The retry must not wait out the search cooldown the failure started.
    run("UPDATE books SET status = 'wanted', last_search_at = NULL WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_files WHERE book_id = ?)",
      row.book_id, row.book_id);
  }
  logEvent('queueRemoved', row.book_title, `Removed ${row.title} — searching again`, row.book_id);
  const { searchBookNow } = await import('./autosearch.js');
  const result = row.book_id ? await searchBookNow(row.book_id) : null;
  res.json({ ok: true, result });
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
  for (const row of booksWithFiles(rows)) {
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
    minSeeders = 0, maxAgeDays = 0, maxSizeMb = 0, clientId = null,
  } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const info = run(`INSERT INTO indexers(name, type, url, api_key, categories, categories_audiobook,
      enabled, priority, min_seeders, max_age_days, max_size_mb, client_id, added_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    name, type, url, apiKey, categories, categoriesAudiobook, bool(enabled), asInt(priority) || 25,
    Math.max(0, asInt(minSeeders) || 0), Math.max(0, asInt(maxAgeDays) || 0),
    Math.max(0, asInt(maxSizeMb) || 0), clientId ? Number(clientId) : null, now());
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
  // Turning an indexer back on is the user's decision; the failure count that
  // quarantined it should not immediately do it again.
  if (req.body.enabled === true || req.body.enabled === 1) clearQuarantine(indexer.id);
  res.json(get('SELECT * FROM indexers WHERE id = ?', indexer.id));
});

api.delete('/indexers/:id', adminOnly, (req, res) => {
  run('DELETE FROM indexers WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

api.post('/indexers/test', adminOnly, wrap(async (req, res) => {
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

api.post('/clients/test', adminOnly, wrap(async (req, res) => {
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
  res.json(await testClient(candidate));
}));

// ---------------- quality profiles ----------------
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
  const { root, files, truncated, lookupLimited } = await listCandidates();
  res.json({ root, files, truncated, lookupLimited, books: importTargets() });
}));

/**
 * One filename, looked up when its row is opened. The screen only asks about a
 * few guesses up front, so a big downloads folder stays quick and the rest are
 * resolved on demand rather than all at once.
 */
api.get('/manual-import/lookup', wrap(async (req, res) => {
  const guess = {
    title: String(req.query.title || '').trim(),
    author: String(req.query.author || '').trim(),
    isbn: String(req.query.isbn || '').trim(),
  };
  if (!guess.title && !guess.isbn) return res.json({ matches: [], error: null });
  res.json(await lookupWork(guess));
}));

api.post('/manual-import', adminOnly, wrap(async (req, res) => {
  const result = await applyManualImport({
    path: req.body?.path, paths: req.body?.paths,
    bookId: req.body?.bookId, work: req.body?.work,
  });
  // A file brings its own title, so the rest of the metadata is still missing.
  if (result?.bookId) {
    queueMetadata([result.bookId]);
    // The import knows the book but not its series: ask the author's catalogue.
    queueSeriesForAuthor(get('SELECT author_id FROM books WHERE id = ?', result.bookId)?.author_id);
  }
  res.json(result);
}));

/** Imports the rows the screen already showed, in one request. */
api.post('/manual-import/bulk', adminOnly, wrap(async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: 'Nothing to import' });
  const result = await applyManualImportBatch(items);
  // Every author that gained a book is asked about, once.
  const authors = new Set(all("SELECT DISTINCT author_id FROM books WHERE series_checked = 0").map((row) => row.author_id));
  for (const id of authors) queueSeriesForAuthor(id);
  // A file brings its own title, so the rest of the metadata is still missing.
  queueMetadata((result.results || []).filter((row) => row.ok && row.bookId).map((row) => row.bookId));
  res.json(result);
}));


// ---------------- import lists ----------------
/** Reads a Goodreads/StoryGraph CSV and says what is new without writing anything. */
api.post('/import-lists/preview', adminOnly, (req, res) => {
  const parsed = parseImportList(req.body?.csv);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  res.json({ source: parsed.source, ...previewImportList(parsed.records, existingLibrary()) });
});

/** Adds the rows a preview listed; each one is resolved through Open Library. */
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
    googleBooksKey: settings.googleBooksKey ? '********' : '',
    hardcoverApiKey: settings.hardcoverApiKey ? '********' : '',
    dataFolder: paths.data,
  };
}

api.get('/settings', (_req, res) => {
  res.json(getSettingsView());
});

api.put('/settings', adminOnly, (req, res) => {
  const allowed = ['rootFolder', 'downloadsFolder', 'namingTemplate', 'importMode', 'autoImportDownloads', 'preferredFormat', 'autoSearch',
    'autoSearchInterval', 'autoSearchRetryHours', 'refreshIntervalHours', 'cutoffFormat', 'notifyWebhook', 'notifyEmail',
    'smtpHost', 'smtpPort', 'smtpUser', 'smtpPass', 'smtpFrom', 'kindleEmail',
    'notifyOnGrab', 'notifyOnImport', 'notifyOnFailure', 'notifyOnUpgrade',
    'backupFolder', 'backupKeep', 'backupIntervalHours', 'prowlarrUrl', 'prowlarrApiKey', 'googleBooksKey', 'hardcoverApiKey'];
  const patch = {};
  for (const key of allowed) if (req.body[key] !== undefined) patch[key] = req.body[key];
  // The masked values the UI sends back must not replace the stored secrets.
  if (patch.smtpPass === '********') delete patch.smtpPass;
  if (patch.prowlarrApiKey === '********') delete patch.prowlarrApiKey;
  if (patch.googleBooksKey === '********') delete patch.googleBooksKey;
  if (patch.hardcoverApiKey === '********') delete patch.hardcoverApiKey;
  setSettings(patch);
  res.json(getSettingsView());
});

// ---------------- automation ----------------
api.get('/automation', (_req, res) => {
  res.json({ ...automationState(), authorRefresh: authorRefreshStatus() });
});

/** Runs one batch of the scheduled author refresh now, ignoring the interval. */
api.post('/automation/refresh-authors', adminOnly, wrap(async (_req, res) => {
  res.json(await refreshStaleAuthors({ force: true }));
}));

api.post('/automation/search', adminOnly, wrap(async (req, res) => {
  const limit = Math.min(Math.max(asInt(req.body?.limit) || 5, 1), 50);
  res.json(await runAutoSearch({ limit, force: true }));
}));

/** Search every monitored, missing book of one author, on demand. */
api.post('/authors/:id/search', adminOnly, wrap(async (req, res) => {
  const author = get('SELECT id, name FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).json({ error: 'Author not found' });
  const limit = Math.min(Math.max(asInt(req.body?.limit) || 50, 1), 50);
  res.json(await runAutoSearch({ limit, force: true, authorId: author.id }));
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
      books: get('SELECT COUNT(*) AS n FROM books').n,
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
  const result = await scanLibrary({ createMissing: !!req.body?.createMissing });
  // Files found on disk arrive with a title only; fill the rest in the background.
  queueOwnedMetadata();
  res.json(result);
}));

api.post('/library/organize', adminOnly, wrap(async (_req, res) => {
  res.json(await organizeAll());
}));

api.post('/books/:id/organize', adminOnly, wrap(async (req, res) => {
  res.json(await organizeBook(Number(req.params.id)));
}));

/** Which files of this book can be converted, and to which formats. */
api.get('/books/:id/convert', wrap(async (req, res) => {
  const book = get('SELECT id FROM books WHERE id = ?', Number(req.params.id));
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id);
  const present = new Set(files.map((file) => String(file.format || path.extname(file.path).slice(1)).toLowerCase()));
  res.json(files.map((file) => ({
    fileId: file.id,
    format: file.format,
    targets: conversionTargets(file.format || path.extname(file.path).slice(1)).filter((target) => !present.has(target)),
  })));
}));

/** Converts one file of a book into another format and adds it beside the original. */
api.post('/books/:id/convert', adminOnly, wrap(async (req, res) => {
  const result = await convertBookFile(Number(req.params.id), {
    fileId: req.body?.fileId === undefined || req.body?.fileId === null ? null : Number(req.body.fileId),
    target: String(req.body?.format || ''),
  });
  res.json(result);
}));

/** Files that can still be converted, format counts and recent conversion and metadata activity. */
api.get('/library/conversions', (_req, res) => {
  res.json(conversionOverview());
});

/** Rewrites embedded metadata for every supported book file on the shelf. */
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
      const allowed = releases;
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

/** Fills in the volumes a series has that the library does not have yet. */
api.post('/library/series/import', adminOnly, wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const author = String(req.body?.author || '').trim();
  if (!name) return res.status(400).json({ error: 'Which series?' });
  res.json(await importSeriesWorks(name, author));
}));

/** Finds the series for every author that still has a book without one. */
api.post('/library/series/repair', adminOnly, wrap(async (_req, res) => {
  const result = await repairSeriesForAuthors();
  res.json({
    skipped: result.skipped,
    authors: result.authors,
    checked: result.checked,
    updated: result.series,
    failed: result.failed,
    remaining: result.pending,
  });
}));

// ---------------- metadata refresh ----------------
/** Re-runs the book refresh for the whole shelf, as a resumable job. */
api.post('/library/refresh-all', adminOnly, (req, res) => {
  res.json(startRefreshAll({ resume: req.body?.resume === true }));
});

api.post('/library/refresh-all/cancel', adminOnly, (_req, res) => {
  res.json(cancelRefreshAll());
});

api.get('/library/refresh-all', (_req, res) => {
  res.json(refreshAllStatus());
});

// ---------------- downloads review queue ----------------
/** Files that appeared in downloads without Shelfarr grabbing them. */
api.get('/review-queue', (_req, res) => {
  const files = pendingReview();
  res.json({ files, count: files.length });
});

api.post('/review-queue/scan', adminOnly, wrap(async (_req, res) => {
  const auto = await autoImportDownloads();
  res.json({
    ...await scanDownloadsForReview(),
    autoImported: auto.imported, autoFailed: auto.failed, count: pendingReview().length,
  });
}));

api.delete('/review-queue/:id', adminOnly, (req, res) => {
  if (!dismissReview(req.params.id)) return res.status(404).json({ error: 'That file is not in the queue' });
  res.json({ ok: true });
});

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
  const clash = get('SELECT id, title FROM books WHERE author_id = ? AND foreign_id = ? AND id <> ?',
    book.author_id, foreignId, book.id);
  if (clash) {
    return res.status(409).json({ error: `“${clash.title}” in the library already uses that record` });
  }

  const info = await getWorkDetails(foreignId);
  if (!info) return res.status(502).json({ error: 'The metadata source did not return that work' });
  const edition = await getWorkEdition(foreignId, { language: book.language || '' }).catch(() => null);

  run(`UPDATE books SET foreign_id = ?, title = ?, sort_title = ?, overview = ?, cover_url = ?,
         release_date = ?, series = ?, series_index = ?, series_ref = ?, series_checked = 1, cover_checked = 1 WHERE id = ?`,
    foreignId, info.title || book.title, sortTitleOf(info.title || book.title),
    info.overview || book.overview || '', edition?.coverUrl || info.coverUrl || book.cover_url || '',
    info.releaseDate || book.release_date, info.series || '', info.seriesIndex || '', info.seriesRef || '', book.id);
  applyEditionFields(book.id, edition, false);
  logEvent('bookMatched', info.title || book.title, `Matched to metadata record ${foreignId}`, book.id);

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
  const requested = req.body?.scope === undefined ? 'read' : String(req.body.scope);
  if (!TOKEN_SCOPES.includes(requested)) {
    return res.status(400).json({ error: `Scope must be one of ${TOKEN_SCOPES.join(', ')}` });
  }
  const token = createApiToken({ name, scope: requested, createdBy: req.user?.id || null });
  logEvent('apiToken', name, `Created a ${scopeLabel(requested)} API key`);
  res.status(201).json({ token, name, scope: requested, label: scopeLabel(requested) });
});

/** Changes a token's scope in place, so a script keeps the token it already has. */
api.put('/system/tokens/:id', adminOnly, (req, res) => {
  const requested = req.body?.scope === undefined ? '' : String(req.body.scope);
  if (!TOKEN_SCOPES.includes(requested)) {
    return res.status(400).json({ error: `Scope must be one of ${TOKEN_SCOPES.join(', ')}` });
  }
  const token = listApiTokens().find((row) => row.id === Number(req.params.id));
  if (!token) return res.status(404).json({ error: 'That token no longer exists' });
  updateApiTokenScope(token.id, requested);
  logEvent('apiToken', token.name, `Changed the token scope to ${scopeLabel(requested)}`);
  res.json({ ok: true, id: token.id, scope: requested, label: scopeLabel(requested) });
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

/**
 * Changes an account's role. The role was fixed when the account was made, so
 * the only way to correct a wrong one was to delete the account and start over.
 */
api.put('/users/:id', adminOnly, (req, res) => {
  const user = findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const role = req.body?.role;
  if (role !== 'admin' && role !== 'user') {
    return res.status(400).json({ error: 'Role must be admin or user' });
  }
  const reply = { id: user.id, email: user.email, username: user.username, role };
  if (role === user.role) return res.json(reply);
  // Demoting the last administrator would leave nobody who can change settings.
  if (role === 'user' && user.role === 'admin'
    && get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n <= 1) {
    return res.status(400).json({ error: 'Keep at least one administrator' });
  }
  updateUserRole(user.id, role);
  logEvent('userRole', user.username,
    role === 'admin' ? 'Made an administrator' : 'Changed to a viewer');
  res.json(reply);
});

api.put('/users/:id/password', adminOnly, (req, res) => {
  const user = findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const password = String(req.body?.password ?? '');
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  updateUserPassword(user.id, password);
  // A new password ends the old sessions: whoever knew the old one is signed out.
  // The administrator who made the change keeps their own session.
  const kept = user.id === req.user?.id ? sessionToken(req) : null;
  const ended = deleteOtherSessions(user.id, kept || '');
  logEvent('userPassword', user.username,
    `Password reset by an administrator${ended ? `; ${ended} other sign-in${ended === 1 ? '' : 's'} ended` : ''}`);
  res.json({ ok: true, endedSessions: ended });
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
