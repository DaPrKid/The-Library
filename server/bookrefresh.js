// Refreshing one book from Hardcover (Open Library for old work ids): the logic
// behind the book page's Refresh button, and the unit the "Refresh all
// metadata" job repeats.
import { get, run } from './db.js';
import { getWorkDetails, getWorkEdition, findWorkKey, seriesFromEditions } from './metadata.js';
import { wikidataCatalogue, normTitle } from './sources.js';
import { googleBooksFill } from './authorrefresh.js';
import { embedBookMetadata } from './embed.js';
import { readEpubMetadata } from './epub.js';

const bookWithFile = `
  SELECT b.*, a.name AS author_name,
    f.path AS file_path, f.size AS file_size, f.format AS file_format, f.added_at AS file_added_at
  FROM books b JOIN authors a ON a.id = b.author_id
  LEFT JOIN book_files f ON f.id = (SELECT id FROM book_files WHERE book_id = b.id ORDER BY id LIMIT 1)`;

/**
 * Edition fields are per-printing, so they are merged in separately from the
 * work record. A locked book only ever gains missing values.
 */
export function applyEditionFields(bookId, edition, locked) {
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

/**
 * Fills in a book's description, cover, series and edition from the metadata
 * sources, then rewrites the file so the reader shows what the library shows.
 * A book edited by hand only ever gains blanks. Returns the fresh row.
 */
export async function refreshBook(bookId) {
  const book = get(`${bookWithFile} WHERE b.id = ?`, Number(bookId));
  if (!book) throw Object.assign(new Error('Book not found'), { status: 404 });

  let info = await getWorkDetails(book.foreign_id);
  if (!info) {
    const key = await findWorkKey(book.title, book.author_name).catch(() => '');
    if (key) {
      info = await getWorkDetails(key);
      // Do not re-point this row at a work another row already holds.
      const clash = get('SELECT id FROM books WHERE author_id = ? AND foreign_id = ? AND id <> ?',
        book.author_id, key, book.id);
      if (info && !clash) run('UPDATE books SET foreign_id = ? WHERE id = ?', key, book.id);
    }
  }
  if (!info) throw Object.assign(new Error('Could not read this book from the metadata sources'), { status: 502 });

  // Open Library's work record carries a series only when someone filled it in;
  // Wikidata usually knows it, which is what makes the series row appear here.
  if (!info.series) {
    const catalogue = await wikidataCatalogue(book.author_name).catch(() => null);
    const hit = catalogue?.entries?.get(normTitle(book.title));
    if (hit) {
      info.series = hit.series || '';
      info.seriesIndex = hit.seriesIndex || '';
      info.seriesRef = hit.seriesRef || '';
      info.releaseDate = info.releaseDate || hit.releaseDate || null;
    }
  }

  // The printings name the series that the work record leaves out.
  if (!info.series) {
    const printing = await seriesFromEditions(book.foreign_id).catch(() => null);
    if (printing?.series) {
      info.series = printing.series;
      info.seriesIndex = printing.seriesIndex || '';
      info.seriesRef = '';
    }
  }

  // Open Library leaves the description out of many works. The file itself
  // often carries one, so a book on the shelf is never blank while its own EPUB
  // knows what it is.
  if ((!info.overview || !info.series) && book.file_path && /\.epub$/i.test(book.file_path)) {
    try {
      const embedded = readEpubMetadata(book.file_path);
      if (!info.overview && embedded?.description) info.overview = embedded.description;
      if (!info.series && embedded?.series) {
        info.series = embedded.series;
        info.seriesIndex = embedded.seriesIndex || '';
        info.seriesRef = '';
      }
    } catch {
      // A stubborn or DRM-protected file is not a refresh failure.
    }
  }

  const edition = await getWorkEdition(book.foreign_id, { language: book.language || '' }).catch(() => null);
  // A printing's own scan beats whatever the work record listed first.
  const picked = edition?.coverUrl || info.coverUrl || '';
  if (book.metadata_locked) {
    // Edited by hand: a refresh may fill blanks, never overwrite a decision.
    run(`UPDATE books SET overview = COALESCE(NULLIF(overview, ''), ?),
           cover_url = COALESCE(NULLIF(cover_url, ''), ?), release_date = COALESCE(release_date, ?),
           series = COALESCE(NULLIF(series, ''), ?), series_index = COALESCE(NULLIF(series_index, ''), ?),
           series_checked = 1 WHERE id = ?`,
      info.overview || '', info.coverUrl || '', info.releaseDate,
      info.series || '', info.seriesIndex || '', book.id);
  } else {
    // A cover chosen by hand is kept; one Shelfarr picked follows the printing it
    // describes, so a language correction also corrects the cover.
    const byHand = book.cover_checked === 2;
    const cover = byHand ? (book.cover_url || picked) : (picked || book.cover_url || '');
    run(`UPDATE books SET overview = ?, cover_url = ?, release_date = ?, series_checked = 1, cover_checked = ?,
           cover_local = CASE WHEN cover_url = ? THEN cover_local ELSE NULL END WHERE id = ?`,
      info.overview || book.overview || '', cover, book.release_date || info.releaseDate,
      byHand ? 2 : 1, cover, book.id);
    if (info.series) {
      run('UPDATE books SET series = ?, series_index = ?, series_ref = ? WHERE id = ?',
        info.series, info.seriesIndex, info.seriesRef, book.id);
    }
  }
  applyEditionFields(book.id, edition, !!book.metadata_locked);
  if (!info.overview) await googleBooksFill(book, book.author_name);

  // Keep the file's own metadata in step with what the library just learned.
  let fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  if (fresh?.file_path) {
    await embedBookMetadata(fresh, fresh.file_path);
    fresh = get(`${bookWithFile} WHERE b.id = ?`, book.id);
  }
  if (!fresh) throw Object.assign(new Error('Book not found'), { status: 404 });
  return fresh;
}
