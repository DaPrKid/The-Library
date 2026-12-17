// Moves existing Open Library authors and books to Hardcover. Run it after the
// Hardcover token is set:
//   node server/migrate-hardcover.js [--dry-run]
// Each run is safe to repeat: authors already on hc- ids are used as they are,
// and books already on hc- ids are left alone. Books Hardcover does not list
// stay on their Open Library id so nothing disappears from the shelf.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, run, now, getSettings } from './db.js';
import {
  hardcoverEnabled, isHardcoverId, searchHardcoverAuthors, getHardcoverAuthorInfo,
  getHardcoverAuthorWorks, getHardcoverBooksData, hardcoverBookIdsByIsbn,
} from './hardcover.js';
import { normTitle } from './sources.js';
import { runBackup } from './backup.js';

const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const normName = (value) => String(value || '').toLowerCase()
  .replace(/[.,'’]/g, '').replace(/\s+/g, ' ').trim();

/** Extra title key for matching: drop accents, bracketed notes and volume tags. */
function looseTitle(value) {
  return normTitle(String(value || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+(?:book|vol\.?|volume)\s*\d+(?:\.\d+)?$/i, ' '));
}

function titleKeys(value) {
  const raw = String(value || '');
  const texts = new Set([raw]);
  // "A Series of Unfortunate Events #7: The Vile Village" also asks for the
  // title after the colon, which is how Hardcover names the work.
  const parts = raw.split(/\s*:\s*/).filter(Boolean);
  for (let index = 1; index < parts.length; index += 1) texts.add(parts.slice(index).join(': '));
  const keys = new Set();
  for (const text of texts) {
    const exact = normTitle(text);
    if (exact) keys.add(exact);
    const loose = looseTitle(text);
    if (loose) keys.add(loose);
  }
  return [...keys];
}

const cleanIsbn = (value) => String(value || '').replace(/[^0-9Xx]/g, '').toUpperCase();

function pickWork(book, candidates) {
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0];
  const year = String(book.release_date || '').slice(0, 4);
  return (year && candidates.find((work) => String(work.releaseDate || '').slice(0, 4) === year))
    || candidates[0];
}

function rankedAuthorCandidates(rows, author, books) {
  const wanted = normName(author.name);
  const exact = rows.filter((row) => normName(row.name) === wanted);
  const titles = new Set();
  for (const book of books) for (const key of titleKeys(book.title)) titles.add(key);
  const topMatch = (row) => {
    const top = normTitle(row.topWork || '');
    return !!top && titles.has(top);
  };
  const pool = exact.length ? exact : rows.filter(topMatch);
  return pool
    .map((row, index) => ({ row, index, exact: exact.includes(row), top: topMatch(row) }))
    .sort((a, b) => Number(b.exact) - Number(a.exact)
      || Number(b.top) - Number(a.top)
      || a.index - b.index)
    .map((entry) => entry.row);
}

function authorWorksMap(works) {
  const map = new Map();
  for (const work of works) {
    for (const key of titleKeys(work.title)) {
      const list = map.get(key) || [];
      if (!list.some((row) => row.foreignId === work.foreignId)) list.push(work);
      map.set(key, list);
    }
  }
  return map;
}

function matchBooks(books, works, isbnWorks = new Map()) {
  const map = authorWorksMap(works);
  const byId = new Map(works.map((work) => [work.foreignId, work]));
  const claimed = new Map();
  for (const book of books) {
    if (isHardcoverId(book.foreign_id)) claimed.set(book.foreign_id, book.id);
  }
  const matches = [];
  const unmatched = [];
  let already = 0;
  let duplicates = 0;
  let byIsbn = 0;
  for (const book of books) {
    if (isHardcoverId(book.foreign_id)) {
      already += 1;
      continue;
    }
    let candidates = null;
    for (const key of titleKeys(book.title)) {
      if (map.has(key)) { candidates = map.get(key); break; }
    }
    let work = pickWork(book, candidates);
    let isbnMatch = false;
    if (!work && book.isbn) {
      const hcId = isbnWorks.get(cleanIsbn(book.isbn));
      if (hcId) {
        work = byId.get(hcId) || null;
        isbnMatch = !!work;
      }
    }
    if (!work) { unmatched.push(book); continue; }
    if (claimed.has(work.foreignId) && claimed.get(work.foreignId) !== book.id) {
      duplicates += 1;
      continue;
    }
    claimed.set(work.foreignId, book.id);
    if (isbnMatch) byIsbn += 1;
    matches.push({ book, work });
  }
  return { matches, already, duplicates, unmatched, byIsbn };
}

function applyWork(book, work, extra, { dryRun }) {
  const details = extra?.details || {};
  const edition = extra?.edition || null;
  const overview = clean(details.overview || work.overview || '');
  const releaseDate = details.releaseDate || work.releaseDate || null;
  const workCover = clean(details.coverUrl || work.coverUrl || '');
  const coverUrl = clean(edition?.coverUrl || workCover);
  const series = clean(details.series || work.series || '');
  const seriesIndex = series ? clean(details.seriesIndex || work.seriesIndex || '') : clean(book.series_index || '');
  const seriesRef = series ? clean(details.seriesRef || work.seriesRef || '') : clean(book.series_ref || '');
  const publisher = clean(edition?.publisher || '');
  const pageCount = edition?.pageCount ?? null;
  const isbn = clean(edition?.isbn || '');
  const language = clean(edition?.language || '');

  if (dryRun) return;

  if (book.metadata_locked) {
    run(`UPDATE books SET foreign_id = ?,
           overview = COALESCE(NULLIF(overview, ''), ?),
           cover_url = COALESCE(NULLIF(cover_url, ''), ?),
           release_date = COALESCE(release_date, ?),
           series = COALESCE(NULLIF(series, ''), ?),
           series_index = COALESCE(NULLIF(series_index, ''), ?),
           series_ref = COALESCE(NULLIF(series_ref, ''), ?),
           series_checked = 1, series_checked_at = ?,
           publisher = COALESCE(NULLIF(publisher, ''), ?),
           page_count = COALESCE(page_count, ?),
           isbn = COALESCE(NULLIF(isbn, ''), ?),
           language = COALESCE(NULLIF(language, ''), ?)
         WHERE id = ?`,
      work.foreignId, overview, coverUrl, releaseDate, series, seriesIndex, seriesRef, now(),
      publisher, pageCount ?? null, isbn, language, book.id);
    return;
  }

  const byHand = Number(book.cover_checked) === 2;
  const nextCover = byHand ? (book.cover_url || coverUrl) : (coverUrl || book.cover_url || '');
  const nextOverview = overview || book.overview || '';
  const nextRelease = releaseDate || book.release_date || null;
  const nextSeries = series || book.series || '';
  const nextSeriesIndex = series ? seriesIndex : (book.series_index || '');
  const nextSeriesRef = series ? seriesRef : (book.series_ref || '');
  const nextPublisher = publisher || book.publisher || '';
  const nextPageCount = pageCount ?? book.page_count ?? null;
  const nextIsbn = isbn || book.isbn || '';
  const nextLanguage = language || book.language || '';
  const stamp = now();
  run(`UPDATE books SET foreign_id = ?, overview = ?, cover_url = ?, release_date = ?,
         series = ?, series_index = ?, series_ref = ?, series_checked = 1, series_checked_at = ?,
         cover_checked = ?, cover_local = CASE WHEN cover_url = ? THEN cover_local ELSE NULL END,
         publisher = ?, page_count = ?, isbn = ?, language = ?
       WHERE id = ?`,
    work.foreignId, nextOverview, nextCover, nextRelease, nextSeries, nextSeriesIndex, nextSeriesRef,
    stamp, byHand ? 2 : 1, nextCover, nextPublisher, nextPageCount, nextIsbn, nextLanguage, book.id);
}

/**
 * Migrates all authors that Hardcover knows, and every matching book under
 * them. Returns a summary and logs one readable line per author when `log` is
 * given.
 */
export async function migrateLibraryToHardcover({ dryRun = false, log = () => {} } = {}) {
  if (!hardcoverEnabled()) throw new Error('Hardcover API token is not set');
  if (!dryRun) {
    const backup = await runBackup({ reason: 'hardcover-migration' });
    log(`Backup: ${backup.file} (${backup.books} books)`);
  }

  const authors = all('SELECT * FROM authors ORDER BY id ASC');
  const summary = {
    dryRun,
    authors: { total: authors.length, migrated: 0, already: 0, unmatched: 0 },
    books: { total: 0, migrated: 0, already: 0, unmatched: 0, duplicates: 0 },
    warnings: [],
    details: [],
  };
  log(`${dryRun ? 'DRY RUN — no changes will be written' : 'Migrating library to Hardcover'}`);

  for (const author of authors) {
    const books = all('SELECT * FROM books WHERE author_id = ? ORDER BY id ASC', author.id);
    summary.books.total += books.length;
    const before = { migrated: summary.books.migrated, already: summary.books.already, unmatched: summary.books.unmatched };

    let hcKey = isHardcoverId(author.foreign_id) ? author.foreign_id : '';
    let works = [];
    let selected = null;
    if (hcKey) {
      try { works = await getHardcoverAuthorWorks(hcKey); } catch (err) {
        summary.warnings.push(`${author.name}: Hardcover works failed: ${err.message}`);
      }
    } else {
      let candidates = [];
      try {
        const rows = await searchHardcoverAuthors(author.name, { limit: 10 });
        candidates = rankedAuthorCandidates(rows, author, books);
      } catch (err) {
        summary.warnings.push(`${author.name}: Hardcover author search failed: ${err.message}`);
      }
      for (const candidate of candidates.slice(0, 3)) {
        let found = [];
        try {
          found = await getHardcoverAuthorWorks(candidate.foreignId);
        } catch (err) {
          summary.warnings.push(`${author.name}: ${candidate.foreignId} works failed: ${err.message}`);
          continue;
        }
        const attempt = matchBooks(books, found);
        if (!selected || attempt.matches.length > selected.matches.length) {
          selected = { candidate, works: found, matched: attempt.matches.length };
        }
        if (attempt.matches.length > 0) break;
      }
      if (selected?.candidate) {
        hcKey = selected.candidate.foreignId;
        works = selected.works;
      }
    }

    let { matches, already, duplicates, unmatched } = hcKey
      ? matchBooks(books, works)
      : { matches: [], already: books.filter((b) => isHardcoverId(b.foreign_id)).length, duplicates: 0, unmatched: [], byIsbn: 0 };
    if (hcKey && unmatched.length) {
      const isbns = unmatched.map((book) => cleanIsbn(book.isbn))
        .filter((isbn) => isbn.length === 10 || isbn.length === 13);
      if (isbns.length) {
        try {
          const found = await hardcoverBookIdsByIsbn(isbns);
          const workIds = new Set(works.map((work) => work.foreignId));
          const isbnWorks = new Map();
          for (const [isbn, hcId] of found) {
            if (workIds.has(hcId)) isbnWorks.set(isbn, hcId);
          }
          if (isbnWorks.size) {
            const next = matchBooks(books, works, isbnWorks);
            matches = next.matches;
            already = next.already;
            duplicates = next.duplicates;
            unmatched = next.unmatched;
          }
        } catch (err) {
          summary.warnings.push(`${author.name}: Hardcover ISBN lookup failed: ${err.message}`);
        }
      }
    }

    if (!hcKey) {
      summary.authors.unmatched += 1;
      if (isHardcoverId(author.foreign_id)) summary.authors.already += 1;
      summary.books.already += already;
      summary.books.unmatched += books.length - already;
      const line = `${author.name}: no Hardcover match — kept ${books.length} Open Library books`;
      log(`  ${line}`);
      summary.details.push({ id: author.id, name: author.name, key: '', status: 'unmatched', books: books.length });
      continue;
    }

    if (isHardcoverId(author.foreign_id)) {
      summary.authors.already += 1;
    } else {
      const clash = all('SELECT id FROM authors WHERE foreign_id = ? AND id <> ?', hcKey, author.id);
      if (clash.length) {
        summary.authors.unmatched += 1;
        summary.books.already += already;
        summary.books.unmatched += books.length - already;
        summary.warnings.push(`${author.name}: ${hcKey} is already held by another author`);
        log(`  ${author.name}: skipped — ${hcKey} belongs to another author`);
        continue;
      }
      summary.authors.migrated += 1;
      if (!dryRun) {
        let info = null;
        try { info = await getHardcoverAuthorInfo(hcKey); } catch { /* keep old bio */ }
        const description = clean(info?.description || '');
        const imageUrl = clean(info?.imageUrl || '');
        run(`UPDATE authors SET foreign_id = ?,
               description = CASE WHEN ? <> '' THEN ? ELSE description END,
               image_url = CASE WHEN ? <> '' THEN ? ELSE image_url END
             WHERE id = ?`,
          hcKey, description, description, imageUrl, imageUrl, author.id);
      }
    }

    let extras = new Map();
    if (matches.length) {
      const languages = {};
      for (const match of matches) languages[match.work.foreignId] = match.book.language || '';
      try {
        extras = await getHardcoverBooksData(matches.map((match) => match.work.foreignId), { languages });
      } catch (err) {
        summary.warnings.push(`${author.name}: Hardcover detail batch failed: ${err.message}`);
      }
    }

    for (const match of matches) {
      try {
        applyWork(match.book, match.work, extras.get(match.work.foreignId), { dryRun });
        summary.books.migrated += 1;
      } catch (err) {
        summary.warnings.push(`${author.name} / ${match.book.title}: write failed: ${err.message}`);
      }
    }
    summary.books.already += already;
    summary.books.duplicates += duplicates;
    summary.books.unmatched += books.length - already - matches.length - duplicates;
    const status = isHardcoverId(author.foreign_id) ? 'already' : 'migrated';
    summary.details.push({
      id: author.id, name: author.name, key: hcKey, status,
      works: works.length, books: books.length, matched: matches.length,
      migrated: summary.books.migrated - before.migrated,
      already, duplicates,
    });
    log(`  ${author.name}: ${hcKey} — ${works.length} works, ${matches.length}/${books.length} books matched`
      + `${already ? `, ${already} already on Hardcover` : ''}${duplicates ? `, ${duplicates} duplicate titles kept on Open Library` : ''}`);
  }

  log(`Authors: ${summary.authors.migrated} moved, ${summary.authors.already} already on Hardcover, ${summary.authors.unmatched} kept on Open Library`);
  log(`Books: ${summary.books.migrated} moved, ${summary.books.already} already on Hardcover, ${summary.books.unmatched} kept on Open Library${summary.books.duplicates ? ` (${summary.books.duplicates} duplicate titles)` : ''}`);
  if (summary.warnings.length) log(`Warnings: ${summary.warnings.length} (${summary.warnings.slice(0, 3).join('; ')})`);
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  try {
    const result = await migrateLibraryToHardcover({ dryRun, log: (line) => console.log(line) });
    console.log(`DONE ${JSON.stringify({
      dryRun: result.dryRun, authors: result.authors, books: result.books,
      warnings: result.warnings,
    })}`);
  } catch (err) {
    console.error(`FAILED ${err.message}`);
    process.exitCode = 1;
  }
}
