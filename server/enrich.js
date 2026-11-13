// Background fill-in for a book that was just added. The HTTP add returns as
// soon as the row exists; description, series, cover and the author biography
// arrive a moment later so the button does not sit there for a catalogue fetch.
import { get, run } from './db.js';
import { getWorkDetails, getAuthorInfo } from './metadata.js';
import { fillAuthorFromWikipedia } from './authorrefresh.js';
import { resolveCover } from './covers.js';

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
    if (work) {
      run(`UPDATE books SET
          overview = COALESCE(NULLIF(overview, ''), ?),
          cover_url = COALESCE(NULLIF(cover_url, ''), ?),
          series = COALESCE(NULLIF(series, ''), ?),
          series_index = COALESCE(NULLIF(series_index, ''), ?),
          series_ref = COALESCE(NULLIF(series_ref, ''), ?),
          series_checked = 1,
          release_date = COALESCE(release_date, ?)
        WHERE id = ?`,
      work.overview || '', work.coverUrl || '', work.series || '', work.seriesIndex || '', work.seriesRef || '',
      work.releaseDate || null, id);
    }
    if (!book.author_description && book.author_key && !String(book.author_key).startsWith('local-')) {
      const details = await authorInfo(book.author_key).catch(() => null);
      if (details?.description || details?.imageUrl) {
        run(`UPDATE authors SET description = COALESCE(NULLIF(description, ''), ?),
            image_url = COALESCE(NULLIF(image_url, ''), ?) WHERE id = ?`,
        details.description || '', details.imageUrl || '', book.author_id);
      } else {
        await wikipedia(book.author_id, book.author_name).catch(() => null);
      }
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
