// Moves existing Open Library authors and books to Hardcover. Run it after the
// Hardcover token is set:
//   node server/migrate-hardcover.js [--dry-run] [--duplicates-only]
// Each run is safe to repeat: authors already on hc- ids are used as they are,
// and books already on hc- ids are left alone. Books Hardcover does not list
// stay on their Open Library id so nothing disappears from the shelf.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, get, run, now } from './db.js';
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

// Colon or spaced dash can separate a subtitle. Keep it out of compound
// words like "Middle-earth" or "Spider-Man".
const SUBTITLE_SEPARATOR = /\s*:\s*|\s+[–—-]\s+/;

const subtitleParts = (value) => String(value || '')
  .split(SUBTITLE_SEPARATOR).map((part) => part.trim()).filter(Boolean);

/** Full title with subtitle separators turned into spaces, e.g. "Title - Sub". */
const spacedTitle = (value) => subtitleParts(value).join(' ');

function titleKeys(value) {
  const raw = String(value || '');
  const keys = new Set();
  const addText = (text) => {
    // Try the full title first so "Obsidian - Schattendunkel" prefers
    // "Obsidian 1: Obsidian. Schattendunkel" over a shorter "Obsidian" work.
    for (const candidate of [spacedTitle(text), text]) {
      const exact = normTitle(candidate);
      if (exact) keys.add(exact);
      const loose = looseTitle(candidate);
      if (loose) keys.add(loose);
    }
  };
  addText(raw);
  // "A Series of Unfortunate Events #7: The Vile Village" also asks for the
  // title after the colon, which is how Hardcover names the work.
  const parts = subtitleParts(raw);
  for (let index = 1; index < parts.length; index += 1) addText(parts.slice(index).join(': '));
  return [...keys];
}

const cleanIsbn = (value) => String(value || '').replace(/[^0-9Xx]/g, '').toUpperCase();

/** Exact title key for duplicate checks: keeps numbers, brackets and subtitles. */
const strictTitle = (value) => String(value || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/^\s*(the|a|an)\s+/, '')
  .replace(/['’]/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const GUIDE_NOISE = /\b(sparknotes|study guide|literature guide|cliffsnotes|summary|analysis|quiz|companion|adaptation|dramatized|coloring|colouring|calendar|boxed set|box set|omnibus|encyclopedia)\b/i;

function titleVariants(value) {
  const text = String(value || '');
  const variants = new Set();
  const add = (part) => {
    const key = strictTitle(part);
    if (key) variants.add(key);
  };
  add(text);
  add(text.replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
  const parts = subtitleParts(text);
  if (parts.length > 1) {
    const suffix = parts.slice(1).join(' ');
    add(suffix);
    if (/(?:series|trilogy|saga|novel|book\s*\d+|#\d+|vol(?:ume)?\.?\s*\d+|part\s*\d+)/i.test(suffix)) add(parts[0]);
  }
  return variants;
}

function partSignature(value) {
  const text = String(value || '');
  const parts = [];
  for (const match of text.matchAll(/\[\s*(\d+)\s*\/\s*(\d+)\s*\]/g)) parts.push(`set:${match[1]}/${match[2]}`);
  for (const match of text.matchAll(/\bpart\s+(\d+)(?:\s+of\s+(\d+))?\b/ig)) {
    parts.push(`part:${match[1]}${match[2] ? `/${match[2]}` : ''}`);
  }
  return parts.sort().join(',');
}

function volumeSignature(value) {
  const text = String(value || '');
  const parts = [];
  for (const match of text.matchAll(/\b(?:vol(?:ume)?\.?|book)\s*(\d+)\b/ig)) parts.push(`vol:${match[1]}`);
  for (const match of text.matchAll(/#\s*(\d+)\b/g)) parts.push(`vol:${match[1]}`);
  return [...new Set(parts)].sort().join(',');
}

/** Decides whether a row is the same work as its Hardcover row, not just a loose match. */
function duplicateEquivalent(duplicate, canonical, work) {
  const dupTitle = clean(duplicate.title);
  if (!dupTitle) return false;
  const otherTitles = [clean(canonical.title), clean(work?.title || '')].filter(Boolean);
  const dupStrict = strictTitle(dupTitle);
  if (otherTitles.some((title) => strictTitle(title) === dupStrict)) return true;
  if (GUIDE_NOISE.test([dupTitle, ...otherTitles].join(' '))) return false;
  const dupPart = partSignature(dupTitle);
  const canPart = partSignature(canonical.title);
  const workPart = partSignature(work?.title);
  if (dupPart !== canPart || (workPart && workPart !== dupPart)) return false;
  const dupVol = volumeSignature(dupTitle);
  const canVol = volumeSignature(canonical.title);
  const workVol = volumeSignature(work?.title);
  if ((dupVol && canVol && dupVol !== canVol)
    || (dupVol && workVol && dupVol !== workVol)) return false;
  const targetVariants = new Set();
  for (const title of otherTitles) for (const variant of titleVariants(title)) targetVariants.add(variant);
  return [...titleVariants(dupTitle)].some((variant) => targetVariants.has(variant));
}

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
  const duplicateMatches = [];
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
      duplicateMatches.push({ book, work, canonicalId: claimed.get(work.foreignId), isbnMatch });
      continue;
    }
    claimed.set(work.foreignId, book.id);
    if (isbnMatch) byIsbn += 1;
    matches.push({ book, work });
  }
  return { matches, already, duplicates, duplicateMatches, unmatched, byIsbn };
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

function filesOnBook(bookId) {
  return Number(get('SELECT COUNT(*) AS n FROM book_files WHERE book_id = ?', bookId)?.n || 0);
}

/** Copy the already-Hardcover canonical row's metadata onto another duplicate row. */
function copyMetadataFromCanonical(canonical, duplicate) {
  const cover = clean(canonical.cover_url || '');
  run(`UPDATE books SET overview = ?, cover_url = ?, release_date = ?,
         series = ?, series_index = ?, series_ref = ?, series_checked = 1, series_checked_at = ?,
         cover_checked = ?, cover_local = CASE WHEN cover_url = ? THEN cover_local ELSE NULL END,
         publisher = ?, page_count = ?, isbn = ?, language = ?
       WHERE id = ?`,
    canonical.overview || '', cover, canonical.release_date || null,
    canonical.series || '', canonical.series_index || '', canonical.series_ref || '', now(),
    Number(canonical.cover_checked) === 2 ? 2 : 1, cover,
    canonical.publisher || '', canonical.page_count ?? null, canonical.isbn || '',
    canonical.language || duplicate.language || '', duplicate.id);
}

/** Fold a duplicate row into its canonical Hardcover row, keeping files and links. */
function mergeDuplicateRow(canonical, duplicate, duplicateFiles) {
  for (const table of ['book_files', 'queue', 'history', 'blocklist']) {
    run(`UPDATE ${table} SET book_id = ? WHERE book_id = ?`, canonical.id, duplicate.id);
  }
  const monitored = (canonical.monitored || duplicate.monitored) ? 1 : 0;
  const status = duplicateFiles > 0 ? duplicate.status : canonical.status;
  const addedAt = [canonical.added_at, duplicate.added_at].filter(Boolean).sort()[0] || canonical.added_at;
  run('UPDATE books SET monitored = ?, status = ?, added_at = ? WHERE id = ?',
    monitored, status, addedAt, canonical.id);
  run('DELETE FROM books WHERE id = ?', duplicate.id);
}

function processDuplicateRows(entries, { dryRun }) {
  const result = {
    total: 0, merged: 0, updated: 0, skippedLocked: 0, skippedLoose: 0,
    failed: 0, looseSamples: [], warnings: [],
  };
  const handled = new Set();
  for (const entry of entries) {
    const duplicateId = Number(entry.book.id);
    const canonicalId = Number(entry.canonicalId);
    if (handled.has(duplicateId)) continue;
    handled.add(duplicateId);
    result.total += 1;
    const duplicate = get('SELECT * FROM books WHERE id = ?', duplicateId);
    const canonical = get('SELECT * FROM books WHERE id = ?', canonicalId);
    if (!duplicate || !canonical || duplicate.id === canonical.id || isHardcoverId(duplicate.foreign_id)) continue;
    if (duplicate.metadata_locked) { result.skippedLocked += 1; continue; }

    const dupIsbn = cleanIsbn(duplicate.isbn);
    const canIsbn = cleanIsbn(canonical.isbn);
    const sameIsbn = !!dupIsbn && (dupIsbn === canIsbn || entry.isbnMatch === true);
    const sameTitle = duplicateEquivalent(duplicate, canonical, entry.work);
    if (!sameIsbn && !sameTitle) {
      result.skippedLoose += 1;
      if (result.looseSamples.length < 12) {
        result.looseSamples.push({ duplicate: duplicate.title, canonical: canonical.title });
      }
      continue;
    }

    const dupLang = clean(duplicate.language).toLowerCase();
    const canLang = clean(canonical.language).toLowerCase();
    const sameLanguage = !dupLang || !canLang || dupLang === canLang;
    const duplicateFiles = filesOnBook(duplicate.id);
    const canonicalFiles = filesOnBook(canonical.id);
    const canMerge = sameLanguage && (duplicateFiles === 0 || canonicalFiles === 0);
    try {
      if (canMerge) {
        if (!dryRun) mergeDuplicateRow(canonical, duplicate, duplicateFiles);
        result.merged += 1;
      } else {
        if (!dryRun) copyMetadataFromCanonical(canonical, duplicate);
        result.updated += 1;
      }
    } catch (err) {
      result.failed += 1;
      result.warnings.push(`${duplicate.title}: ${err.message}`);
    }
  }
  return result;
}

/**
 * Migrates all authors that Hardcover knows, and every matching book under
 * them. Returns a summary and logs one readable line per author when `log` is
 * given.
 */
export async function migrateLibraryToHardcover({ dryRun = false, duplicatesOnly = false, log = () => {} } = {}) {
  if (!hardcoverEnabled()) throw new Error('Hardcover API token is not set');
  if (!dryRun) {
    const backup = await runBackup({ reason: 'hardcover-migration' });
    log(`Backup: ${backup.file} (${backup.books} books)`);
  }

  const authors = all('SELECT * FROM authors ORDER BY id ASC');
  const summary = {
    dryRun,
    duplicatesOnly,
    authors: { total: authors.length, migrated: 0, already: 0, unmatched: 0 },
    books: { total: 0, migrated: 0, already: 0, unmatched: 0, duplicates: 0 },
    duplicates: { total: 0, merged: 0, updated: 0, skippedLocked: 0, skippedLoose: 0, failed: 0 },
    looseSamples: [],
    warnings: [],
    details: [],
  };
  log(`${dryRun ? 'DRY RUN — no changes will be written' : duplicatesOnly ? 'Handling duplicate books' : 'Migrating library to Hardcover'}`);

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

    let { matches, already, duplicates, duplicateMatches, unmatched } = hcKey
      ? matchBooks(books, works)
      : { matches: [], already: books.filter((b) => isHardcoverId(b.foreign_id)).length, duplicates: 0, duplicateMatches: [], unmatched: [], byIsbn: 0 };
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
            duplicateMatches = next.duplicateMatches;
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
    if (matches.length && !duplicatesOnly) {
      const languages = {};
      for (const match of matches) languages[match.work.foreignId] = match.book.language || '';
      try {
        extras = await getHardcoverBooksData(matches.map((match) => match.work.foreignId), { languages });
      } catch (err) {
        summary.warnings.push(`${author.name}: Hardcover detail batch failed: ${err.message}`);
      }
    }

    if (!duplicatesOnly) {
      for (const match of matches) {
        try {
          applyWork(match.book, match.work, extras.get(match.work.foreignId), { dryRun });
          summary.books.migrated += 1;
        } catch (err) {
          summary.warnings.push(`${author.name} / ${match.book.title}: write failed: ${err.message}`);
        }
      }
    }

    if (duplicateMatches.length) {
      const handled = processDuplicateRows(duplicateMatches, { dryRun });
      summary.duplicates.total += handled.total;
      summary.duplicates.merged += handled.merged;
      summary.duplicates.updated += handled.updated;
      summary.duplicates.skippedLocked += handled.skippedLocked;
      summary.duplicates.skippedLoose += handled.skippedLoose;
      summary.duplicates.failed += handled.failed;
      if (summary.looseSamples.length < 20) {
        summary.looseSamples.push(...handled.looseSamples.slice(0, 20 - summary.looseSamples.length));
      }
      if (handled.warnings.length) summary.warnings.push(...handled.warnings.map((w) => `${author.name}: ${w}`));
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
      + `${already ? `, ${already} already on Hardcover` : ''}${duplicates ? `, ${duplicates} duplicate rows` : ''}`);
  }

  log(`Authors: ${summary.authors.migrated} moved, ${summary.authors.already} already on Hardcover, ${summary.authors.unmatched} kept on Open Library`);
  log(`Books: ${summary.books.migrated} moved, ${summary.books.already} already on Hardcover, ${summary.books.unmatched} kept on Open Library${summary.books.duplicates ? ` (${summary.books.duplicates} duplicate rows)` : ''}`);
  log(`Duplicates: ${summary.duplicates.total} checked, ${summary.duplicates.merged} merged, ${summary.duplicates.updated} metadata moved, ${summary.duplicates.skippedLocked} locked skipped, ${summary.duplicates.skippedLoose} not exact duplicates skipped${summary.duplicates.failed ? `, ${summary.duplicates.failed} failed` : ''}`);
  if (summary.dryRun && summary.looseSamples.length) {
    for (const sample of summary.looseSamples.slice(0, 8)) {
      log(`  Not exact: "${sample.duplicate}" <> "${sample.canonical}"`);
    }
  }
  if (summary.warnings.length) log(`Warnings: ${summary.warnings.length} (${summary.warnings.slice(0, 3).join('; ')})`);
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  const duplicatesOnly = process.argv.includes('--duplicates-only');
  try {
    const result = await migrateLibraryToHardcover({ dryRun, duplicatesOnly, log: (line) => console.log(line) });
    console.log(`DONE ${JSON.stringify({
      dryRun: result.dryRun, duplicatesOnly: result.duplicatesOnly,
      authors: result.authors, books: result.books, duplicates: result.duplicates,
      warnings: result.warnings,
    })}`);
  } catch (err) {
    console.error(`FAILED ${err.message}`);
    process.exitCode = 1;
  }
}
