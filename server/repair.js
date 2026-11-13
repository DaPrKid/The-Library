// A filename that was accepted as a title, or a matched book that never
// received a description, date or cover, should be looked up again.
import { normTitle } from './sources.js';

export function catalogueRepairNeeded(book) {
  if (!book) return false;
  if (/OL\d+W/.test(String(book.foreign_id || ''))) return false;
  if (/[_]| - /.test(String(book.title || ''))) return true;
  return !book.overview && !book.cover_url && !book.release_date;
}

/** The search hit that is actually this book, not the first loose result. */
export function pickSearchHit(book, hits = []) {
  const cleaned = String(book?.title || '').replace(/_/g, ' ');
  const wanted = normTitle(cleaned.split(/\s+-\s+/)[0]);
  const authors = new Set([book?.author_name || book?.author || '', book?.series_by || ''].map(normTitle).filter(Boolean));
  return (hits || []).find((hit) => {
    const title = normTitle(hit?.title || '');
    if (!title || !wanted) return false;
    if (authors.size && hit.authorName && !authors.has(normTitle(hit.authorName))) return false;
    return title === wanted || wanted.startsWith(title) || title.startsWith(wanted);
  }) || null;
}
