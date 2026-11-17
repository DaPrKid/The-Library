// Background fill-in for a book that was just added. The HTTP add returns as
// soon as the row exists; description, series, cover and the author biography
// arrive a moment later so the button does not sit there for a catalogue fetch.
import { get, run } from './db.js';
import { getWorkDetails, getAuthorInfo } from './metadata.js';
import { fillAuthorFromWikipedia } from './authorrefresh.js';
import { resolveCover } from './covers.js';
import { lookupBookFacts } from './bibliography.js';
import { bioMatchesAuthor, namesAgree } from './identity.js';

const running = new Set();

export async function enrichBook(bookId, {
  workDetails = getWorkDetails,
  authorInfo = getAuthorInfo,
  wikipedia = fillAuthorFromWikipedia,
  cover = resolveCover,
} = {}) {
  const id = Number(bookId);
  const book = get(`SELECT b.*, a.name AS author_name, a.foreign_id AS author_key, a.description AS author_description
    FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?`, id);
  if (!book) return { ok: false, reason: 'missing' };
  run("UPDATE books SET enrichment_status = 'pending' WHERE id = ?", id);
  try {
    const work = await workDetails(book.foreign_id).catch(() => null);
    const facts = await lookupBookFacts({
      title: book.title, authorName: book.author_name, foreignId: book.foreign_id,
    }).catch(() => null);
    const overview = work?.overview || facts?.overview || '';
    const coverUrl = work?.coverUrl || facts?.coverUrl || '';
    const series = work?.series || facts?.series || '';
    const seriesIndex = work?.seriesIndex || facts?.seriesIndex || '';
    const seriesRef = work?.seriesRef || facts?.seriesRef || '';
    const releaseDate = work?.releaseDate || facts?.releaseDate || null;
    if (work || facts) {
      run(`UPDATE books SET
          overview = COALESCE(NULLIF(overview, ''), ?),
          cover_url = COALESCE(NULLIF(cover_url, ''), ?),
          series = COALESCE(NULLIF(series, ''), ?),
          series_index = COALESCE(NULLIF(series_index, ''), ?),
          series_ref = COALESCE(NULLIF(series_ref, ''), ?),
          series_checked = CASE WHEN ? != '' THEN 1 ELSE series_checked END,
          release_date = COALESCE(release_date, ?),
          page_count = COALESCE(page_count, ?),
          popularity = COALESCE(popularity, ?),
          isbn = COALESCE(NULLIF(isbn, ''), ?)
        WHERE id = ?`,
      overview, coverUrl, series, seriesIndex, seriesRef, series,
      releaseDate, facts?.pageCount || work?.pageCount || null, facts?.popularity || null, facts?.isbn || '',
      id);
    }
    if (!book.author_description && book.author_key && !String(book.author_key).startsWith('local-') && /^OL\d+A$/.test(String(book.author_key))) {
      const details = await authorInfo(book.author_key).catch(() => null);
      const samePerson = !details?.name || namesAgree(details.name, book.author_name);
      if (samePerson && details && bioMatchesAuthor(book.author_name, details.description) && (details.description || details.imageUrl)) {
        run(`UPDATE authors SET description = COALESCE(NULLIF(description, ''), ?),
            image_url = COALESCE(NULLIF(image_url, ''), ?) WHERE id = ?`,
        details.description || '', details.imageUrl || '', book.author_id);
      } else if (!details?.description) {
        await wikipedia(book.author_id, book.author_name).catch(() => null);
      }
    } else if (!book.author_description) {
      await wikipedia(book.author_id, book.author_name).catch(() => null);
    }
    await cover(id).catch(() => {});
    run("UPDATE books SET enrichment_status = 'ready' WHERE id = ?", id);
    return { ok: true };
  } catch (err) {
    run("UPDATE books SET enrichment_status = 'failed' WHERE id = ?", id);
    return { ok: false, reason: err.message };
  }
}

/** Starts the fill-in without making the caller wait for Open Library. */
export function scheduleEnrichment(bookId, deps) {
  const id = Number(bookId);
  if (!id || running.has(id)) return;
  running.add(id);
  setTimeout(() => {
    enrichBook(id, deps).finally(() => running.delete(id));
  }, 0);
}
